import { AsyncLocalStorage } from "node:async_hooks";
import { setOwnField } from "./cold-entries";
import {
	type Agent,
	type AgentMessage,
	type AgentTool,
	type AgentToolContext,
	type PreparedModelCall,
	latestToolDeclaration,
} from "@oh-my-pi/pi-agent-core";
import type { Model, Tool } from "@oh-my-pi/pi-ai";
import { isAppendOnlyModel } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { getLeftOutTurns } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import {
	isRecord,
	isStringList,
	logger,
	once,
	prompt,
	stringProperty,
	structuredCloneJSON,
	untilAborted,
} from "@oh-my-pi/pi-utils";
import { reset as resetCapabilities } from "../capability";
import type { EffectiveExtensionRoots } from "../capability/types";
import { shouldInlineToolDescriptors } from "../config/inline-tool-descriptors-mode";
import type { ModelRegistry } from "../config/model-registry";
import { formatModelString } from "../config/model-resolver";
import {
	all as allSettings,
	type AnySetting,
	lookup as lookupSetting,
	type SettingChange,
	settingValuesEqual,
	trackSettingsReads,
} from "../config/registry";
import type { Settings } from "../config/settings";
import { realpathIfExists } from "../discovery/contained-path";
import { compareSkillOrder } from "../discovery/helpers";
import type { CustomTool, CustomToolContext } from "../extensibility/custom-tools/types";
import { clearPluginRootsAndCaches } from "../discovery/helpers";
import { CustomToolAdapter } from "../extensibility/custom-tools/wrapper";
import type { ExtensionRunner, SourceInfo, ToolInfo } from "../extensibility/extensions";
import { type EvalPreludeDefinition, evalPreludeSummary } from "../eval/preludes";
import { isEvalBridgeToolCallable } from "../eval/tool-bridge-policy";
import { ExtensionToolWrapper } from "../extensibility/extensions/wrapper";
import {
	getActiveSkills,
	type LoadSkillsResult,
	loadSkills,
	loadSkillsFromDir,
	type Skill,
	type SkillWarning,
	setActiveSkills,
} from "../extensibility/skills";
import { type LocalProtocolOptions } from "../internal-urls";
import { stripXdUrlPrefix, XD_URL_PREFIX } from "@oh-my-pi/pi-tui/tools/xd-url";
import { sameItems } from "@oh-my-pi/pi-tui/native/memo";
import { deduplicateMCPToolsByName, resolveMCPToolAlias } from "../mcp/tool-bridge";
import {
	type AdvisorMemoryBuild,
	isPublishedMemoryCurrent,
	type MemoryPublicationStamp,
	memoryPublicationStamp,
	refuseMemoryRequest,
} from "../memory-backend/publication";
import {
	appendRecallBlock,
	type ConversationRecall,
	recallBranchEntry,
	recallReducer,
	recallStateReader,
	type RecallState,
	type RecallChangesReport,
} from "../memory-backend/recall-entry";
import { resolveMemoryBackend } from "../memory-backend/resolve";
import { MEMORY_BACKEND_TOOL_NAMES } from "../memory-backend/tool-names";
import { invalidateToolSchemaMetadata } from "@oh-my-pi/pi-tui/status-line/context-usage";
import type { MemoryBackendStartOptions, MemoryPromptPreparation } from "../memory-backend/types";
import { publishedAgentDiscovery } from "../task/discovery-snapshots";
import { getPerCallModelAdvertisement, type PerCallModelAdvertisement } from "../task/model-approval";
import { cfgTaskDisabledAgents, perCallModelEnabled } from "../task/settings";
import { resolveSpawnPolicy, spawnableAgents } from "../task/spawn-policy";
import type { AgentDefinition } from "../task/types";
import type { BlockedKind } from "../utils/run-status";
import evalPreludeNoticePrompt from "../prompts/system/eval-prelude-notice.md" with { type: "text" };
import instructionSectionNoticePrompt from "../prompts/system/instruction-section-notice.md" with { type: "text" };
import perCallModelNoticePrompt from "../prompts/system/per-call-model-notice.md" with { type: "text" };
import sessionAgentNoticePrompt from "../prompts/system/session-agent-notice.md" with { type: "text" };
import heldToolRefusalPrompt from "../prompts/system/settings-held-tool-refusal.md" with { type: "text" };
import settingsNoticePrompt from "../prompts/system/settings-notice.md" with { type: "text" };
import skillNoticePrompt from "../prompts/system/skill-notice.md" with { type: "text" };
import taskAgentNoticePrompt from "../prompts/system/task-agent-notice.md" with { type: "text" };
import toolRosterNoticePrompt from "../prompts/system/tool-roster-notice.md" with { type: "text" };
import xdevMountNoticePrompt from "../prompts/system/xdev-mount-notice.md" with { type: "text" };
import { isMCPToolName, normalizeToolNames } from "../tools/builtin-names";
import {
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
import { ToolAbortError } from "../tools/tool-errors";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import {
	isMountableUnderXdev,
	listXdevTools,
	planXdevPromptDocs,
	type XdevState,
	xdevDocsFor,
	xdevEntries,
} from "../tools/xdev";
import type { EditModeSetting } from "../edit/settings";
import { resolveEditMode } from "../utils/edit-mode";
import { declaredTools, TOOL_DECLARATION_KEYS } from "../utils/tool-declarations";
import {
	extractPermissionLocations,
	getPermissionIntent,
	PERMISSION_OPTIONS,
	PERMISSION_OPTIONS_BY_ID,
	PERMISSION_REQUIRED_TOOLS,
} from "./acp-permission-gate";
import type { ClientBridge, ClientBridgePermissionOutcome } from "./client-bridge";
import { cfgSystemPromptInputs, toolReadsSkillUris } from "../system-prompt";
import { plainTurnAbortReason } from "./exit-diagnostics";
import { messageAfterLeftOutTurns } from "./messages";

import {
	AppendOnlySystemPrompt,
	SYSTEM_PROMPT_CUSTOM_TYPE,
	SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE,
	systemPromptDigest,
} from "./append-only-system-prompt";
import type { CustomMessage } from "./messages";
import {
	changedSections,
	isPromptSectionKind,
	type PromptSectionChange,
	type PromptSectionRef,
	type PromptSectionSpan,
	promptSectionKey,
	promptSections,
	SKILLS_SECTION,
} from "./prompt-sections";
import { SESSION_AGENT_NOTICE_TYPE } from "./queued-messages";
import type { HeldChangeBase, LivePromptBuild, ResumeRecord, SessionEntry } from "./session-entries";
import { storedSessionLine, type StoredSessionLine } from "./session-entry-ranges";
import {
	decodeReducerState,
	encodeReducerState,
	pastReducerBound,
	unmatchedReducerBody,
	type SessionEntryReader,
	type SessionReducer,
	type SessionReducerWindowPlan,
} from "./session-reducers";
import type { SessionManager, SessionReducerBranchSnapshot } from "./session-manager";
import { SessionHistoryNotLoadedError } from "./session-history-error";
import {
	type HeldSettingRecord,
	isHeldSettingRecords,
	isListedSkill,
	isPromptRestoringModel,
	type StoredSystemPrompt,
	storedPromptDigestOf,
	storedPromptOfEntry,
} from "./stored-system-prompt";

import { cfgDisabledExtensions, cfgSkills, type SkillsSettings } from "../extensibility/settings";
import { cfgExternalThinking, cfgIncludeModelInPrompt, cfgInlineToolDescriptors, cfgSkillful } from "./settings";
import { cfgStartupQuiet } from "../modes/settings";
import {
	cfgToolsApproval,
	cfgToolsApprovalMode,
	cfgToolsXdevDocs,
	cfgToolsXdevInlineDevices,
	cfgToolsXdevNotices,
} from "../tools/settings";

/** Snapshot of the active turn-prompt override state for rolling back a withdrawn queued batch. */
export interface TurnSystemPromptSnapshot {
	override: string[] | undefined;
	lastOverride: { prompt: string[]; base: string[] } | undefined;
	memoryPublication: MemoryPublicationStamp | undefined;
	prepared: boolean;
	agentPrompt: string[];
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
	isStreaming(): boolean;
	/**
	 * Aborts once per user steering-message arrival; the ACP permission gate
	 * races it against its elicit so a steer supersedes an open dialog.
	 */
	steeringArrivalSignal(): AbortSignal;
	/**
	 * Monotonic count of steering arrivals fired so far. The permission gate
	 * snapshots it when it parks, so its read of
	 * {@link steeringArrivalAdmitted} covers exactly the arrivals inside its
	 * own wait window — never a group that fired before the dialog opened.
	 */
	steeringArrivalSeq(): number;
	/**
	 * The user-message groups admitted by the steering arrivals after `since`
	 * (a snapshot from {@link steeringArrivalSeq}), flattened in admission
	 * order — first post-park arrival first — or `undefined` when none. The
	 * permission gate promotes exactly these messages: an agent-authored
	 * steer enqueued in the same window never fired the signal and must not
	 * ride the promotion ahead of the user's superseding message, and an
	 * earlier pre-dialog steer must not be re-promoted by a later dialog.
	 */
	steeringArrivalAdmitted(since?: number): readonly AgentMessage[] | undefined;
	/**
	 * Release a park snapshot taken by {@link steeringArrivalSeq} once its
	 * dialog ends without superseding (the read in
	 * {@link steeringArrivalAdmitted} releases it on the supersede path).
	 * Without this, sessions that steer often but rarely supersede a dialog
	 * would pin every arrival group since that stale snapshot forever.
	 */
	steeringArrivalRelease(seq: number): void;
	queuedMessageCount(): number;
	planModeEnabled(): boolean;
	/** The session's spawn policy (`spawns`): which agents it may spawn. */
	sessionSpawns(): string;
	model(): Model | undefined;
	memoryBackendSession(): MemoryBackendStartOptions["session"];
	clearInheritedProviderPromptCacheKey(): void;
	/**
	 * Whether the next request, sent with the base prompt `promptDigest` names, reads the prompt cache entry the
	 * branch's newest cached reply left: the entry has not lapsed, and the request asks for it on the same model and
	 * retention with no compaction since. The tool definitions are not compared: tools that register late may not be
	 * in yet, and the first request compares them (the entry it reads counts as lapsed when they differ).
	 */
	transcriptPromptCacheLive(promptDigest: string): boolean;
	/**
	 * Digest of the tool definitions the next primary request declares, as the wire carries them, comparable with the
	 * {@link TOOL_DEFINITIONS_DIGEST_CUSTOM_TYPE} records on the branch; with `tools`, what it would declare with them
	 * in place of the active tools; with `model`, what a request on it declares instead of one on the session's model.
	 */
	toolDefinitionsDigest(tools?: AgentTool[], model?: Model): string;
	clearMemoryPromotionSnapshot(): void;
	captureMemoryPromotionSnapshot(prompt: string[]): void;
	/**
	 * Sets the memory block the session's advisors read from then on: what a build carried ({@link
	 * SystemPromptRebuilder}) once a commit made that build the base prompt.
	 */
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
	waitForUser<T>(
		dialog: () => Promise<T>,
		prompt: string,
		options?: { kind?: BlockedKind; toolCallId?: string },
	): Promise<T>;
}

/** Registry delta applied by the SDK's settings-gated tool reconcile. */
export interface SettingsGatedToolDelta {
	/** Newly registered names: `builtIn` marks built-in factory provenance, `activate` joins the enabled set. */
	readonly added: readonly { readonly name: string; readonly builtIn: boolean; readonly activate: boolean }[];
	/** Names whose registry entries were removed. */
	readonly removed: readonly string[];
	/** `xd://` state after following `tools.xdev`; undefined while mounting is off. */
	readonly xdev: XdevState | undefined;
	/**
	 * Each setting the gate of an added or removed tool read when the reconcile decided it, with the value it read
	 * (`trackSettingsReads`), by tool name: on a bound prompt the change that started the reconcile holds only the
	 * settings among them (`SessionTools.reconcileBuiltinTools`). A reconcile that gives none holds every setting.
	 */
	readonly gates?: ReadonlyMap<string, ReadonlyMap<AnySetting, unknown>>;
}

/** Options of a rebuild a settings change may start. */
export interface SettingsChangeOptions {
	/** The changed settings that started the rebuild, which holds it on a bound prompt. */
	settingsChange?: readonly SettingChange[];
}

/** Options for {@link SessionTools.refreshSkills}. */
export interface RefreshSkillsOptions extends SettingsChangeOptions {
	/**
	 * Re-emit `resources_discover` (reason `"reload"`) so extensions can contribute
	 * changed directories: `/reload-plugins`, a plugin enable/disable, and every
	 * `refreshSkillsAndCommands` (cwd change, extension-source edit).
	 */
	rediscover?: boolean;
}

/** Options of a base prompt rebuild ({@link SessionTools.refreshBaseSystemPrompt}). */
export interface BasePromptRebuildOptions extends SettingsChangeOptions {
	/**
	 * The rebuild finishes work a settings change, or this process's startup, started in the background (the
	 * mental-model load of a memory backend state the change or the startup installed): while a settings rebuild is
	 * held, or the restored transcript prompt is kept in place of this process's own build, it joins that change and
	 * goes out with it.
	 * If prompt restoration is pending, `joinsHeldChange` stays with the rendered deferred commit and is applied after
	 * restoration.
	 */
	joinsHeldChange?: boolean;
	/** A tentative model rebuild must not take in an unrelated pending settings change. */
	preserveHeldSettings?: boolean;
	/**
	 * Called synchronously at the end of the commit that makes this rebuild's render the base prompt, the commit that
	 * also publishes the advisor memory the render carried, including when the render gives the base's own array again
	 * (a caller's fixed prompt); never for a rebuild that commits nothing, keeps a base in place of its render, or
	 * carries forward a base another rebuild published. With it, the rebuild commits its render or nothing.
	 */
	onPublished?: () => void;
	/**
	 * A clear repair must publish its render, including an unchanged empty prompt; a session that builds no prompt
	 * publishes the live clear generation.
	 */
	memoryRepair?: boolean;
	/**
	 * With `memoryRepair`: records the repair's refusal of an override it cannot rebase onto the new base, made by the
	 * rebase itself, before the rebase throws it (the record of the request the repair admits).
	 */
	onMemoryRefusal?: (error: unknown) => void;
}

/**
 * Renders the base prompt for an active tool set. `xdev` is the `xd://` state
 * to render: the live state, or a frozen prefix's committed roster when a
 * rebuild re-renders it. `skills` are the skills the prompt lists, the
 * session's prompt skills (`SessionTools.promptSkills`) unless given: a build
 * under a held settings rebuild lists the skills that rebuild brings. Supplied
 * by `sdk.ts`; called on every prompt rebuild.
 * `settingsRead` holds each setting the render read from the session's own
 * settings, with the value it read (`trackSettingsReads`): a bound prompt holds
 * a change of one of them that moves the prompt. A setting the prompt renders
 * from its value alone is read through the tool call's settings frame
 * (`ToolSession.settings`), so a render inside a frame with it set back shows
 * whether the prompt moves with it, and reports only the settings that reach
 * the prompt through state no frame sets back (`SessionTools.#buildMovers`).
 */
export type SystemPromptRebuilder = (
	toolNames: string[],
	tools: Map<string, AgentTool>,
	xdev: XdevState | undefined,
	skills?: readonly Skill[],
) => Promise<{
	systemPrompt: string[];
	xdevCatalogNames?: readonly string[];
	settingsRead?: ReadonlyMap<AnySetting, unknown>;
	/**
	 * The memory block advisors read, rendered with this build; absent from a builder that renders none for them. A
	 * commit that makes this build the base prompt publishes it to the advisors, so a build whose commit is refused, or
	 * that keeps another base in place of it, never reaches them.
	 */
	advisorMemory?: AdvisorMemoryBuild;
}>;

interface SessionToolsOptions {
	autoApprove?: boolean;
	toolRegistry?: Map<string, AgentTool>;
	createVibeTools?: () => AgentTool[];
	/** Creates the private `think` scratchpad tool for runtime setting changes. */
	createThinkTool?: () => Promise<AgentTool | null>;
	builtInToolNames?: Iterable<string>;
	presentationPinnedToolNames?: ReadonlySet<string>;
	/** MCP tool names whose current registry entries came from the manager snapshot. */
	mcpManagerToolNames?: Iterable<string>;
	ensureWriteRegistered?: () => Promise<boolean>;
	isDeviceOnlyWrite?: () => boolean;
	setDeviceOnlyWrite?: (enabled: boolean) => void;
	setPendingFullWriteDescription?: (enabled: boolean) => void;
	/** Registers the hidden `goal` tool when goal mode is enabled at runtime. */
	ensureGoalRegistered?: () => Promise<boolean>;
	/**
	 * Re-resolves settings-gated tools against live settings, mutating the shared
	 * registry; `isBuiltIn` reports this session's built-in provenance.
	 */
	reconcileSettingsGatedTools?: (isBuiltIn: (name: string) => boolean) => Promise<SettingsGatedToolDelta>;
	rebuildSystemPrompt?: SystemPromptRebuilder;
	getMcpServerInstructions?: () => Map<string, string> | undefined;
	xdev?: XdevState;
	setActiveToolNames?: (names: Iterable<string>) => void;
	baseSystemPrompt: string[];
	memoryPublication?: MemoryPublicationStamp;
	/** Each setting the build of {@link baseSystemPrompt} read, with the value it read ({@link SystemPromptRebuilder}). */
	baseSettingsRead?: ReadonlyMap<AnySetting, unknown>;
	/**
	 * Digest of the prompt inputs the operator gives explicitly (custom prompt, template, appended text), or
	 * undefined when they cannot be compared. A resumed transcript's stored prompt is sent again only under the
	 * digest it was stored with, or under the {@link operatorFrameDigest} it was stored with (see
	 * `SessionTools.#restoreTranscriptPrompt`).
	 */
	operatorPromptDigest?: string;
	/**
	 * Digest of the operator's prompt inputs but the appended text, or undefined when they cannot be compared. A
	 * resumed transcript's stored prompt built under the same one is sent again though the appended text changed:
	 * the model is told of each changed section at the request's tail ({@link INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE}).
	 */
	operatorFrameDigest?: string;
	/**
	 * The operator digest a stored prompt of the transcript the session starts on must carry for it to be sent again;
	 * {@link operatorPromptDigest} unless given. A `/tan` clone's fixed prompt is its parent's build, so the clone
	 * compares its parent's (`AgentSession`'s `tanParent`), and no frame digest.
	 */
	storedPromptOperatorDigest?: string;
	/**
	 * A `/tan` clone's parent's live build ({@link SessionTools.livePromptBuild}): the clone's fixed prompt is a copy of
	 * what its parent sends, so while the clone's base has the bytes of the parent's base, its instruction sections'
	 * live texts are that build's, not the copy's.
	 */
	livePromptBuild?: LivePromptBuild;
	skills?: readonly Skill[];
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
}

export interface PreparedMemoryRecall {
	hiddenRecall: string | undefined;
	recallChanges: readonly RecallChangesReport[];
}

export interface SystemPromptPreparation {
	systemPrompt: string[];
	/** Each setting the render read, with the value it read; undefined for a preparation that keeps the base. */
	settingsRead?: ReadonlyMap<AnySetting, unknown>;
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

/**
 * No settings: {@link SessionTools.#promptSettingsRead} of a prompt whose build reported none, and
 * {@link SessionTools.#promptUnreadChanges} while no setting that build did not read has changed.
 */
const NO_SETTINGS: ReadonlyMap<AnySetting, unknown> = new Map();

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

export interface MCPXdevGuidanceMapping extends MountedMCPToolRoute {
	readonly label: string;
	readonly path: string;
}

export interface MCPXdevGuidanceProjection {
	readonly mappings: readonly MCPXdevGuidanceMapping[];
	readonly hasOmittedMappings: boolean;
}

const MAX_MCP_XDEV_GUIDANCE_MAPPING_DATA_LENGTH = 4000;
const MAX_MCP_XDEV_GUIDANCE_MAPPINGS = 64;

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

function formatMCPXdevGuidanceLabel(label: string): string {
	return (JSON.stringify(label) ?? '""')
		.replaceAll("`", "\\u0060")
		.replaceAll("\u2028", "\\u2028")
		.replaceAll("\u2029", "\\u2029");
}

/**
 * Project exact live MCP routes into the bounded, Markdown-safe mapping data
 * rendered by the static MCP guidance prompt.
 */
export function projectMountedMCPXdevGuidance(routes: Iterable<MountedMCPToolRoute>): MCPXdevGuidanceProjection {
	const mappings: MCPXdevGuidanceMapping[] = [];
	let remainingMappingDataLength = MAX_MCP_XDEV_GUIDANCE_MAPPING_DATA_LENGTH;
	let hasOmittedMappings = false;
	for (const route of routes) {
		const rawMappingDataLength = route.mcpToolName.length + XD_URL_PREFIX.length + route.name.length;
		if (mappings.length >= MAX_MCP_XDEV_GUIDANCE_MAPPINGS || rawMappingDataLength > remainingMappingDataLength) {
			hasOmittedMappings = true;
			continue;
		}
		const label = formatMCPXdevGuidanceLabel(route.mcpToolName);
		const path = `${XD_URL_PREFIX}${route.name}`;
		const mappingDataLength = label.length + path.length;
		if (mappingDataLength > remainingMappingDataLength) {
			hasOmittedMappings = true;
			continue;
		}
		mappings.push({ ...route, label, path });
		remainingMappingDataLength -= mappingDataLength;
	}
	return { mappings, hasOmittedMappings };
}

const TOOL_ROSTER_NOTICE_MESSAGE_TYPE = "tool-roster-notice";
const XDEV_MOUNT_NOTICE_MESSAGE_TYPE = "xdev-mount-notice";
const EVAL_PRELUDE_NOTICE_MESSAGE_TYPE = "eval-prelude-notice";
const SKILL_NOTICE_MESSAGE_TYPE = "skill-notice";
const TASK_AGENT_NOTICE_MESSAGE_TYPE = "task-agent-notice";
const PER_CALL_MODEL_NOTICE_MESSAGE_TYPE = "per-call-model-notice";
const SETTINGS_NOTICE_MESSAGE_TYPE = "settings-notice";
/**
 * Hidden notice of an instruction section (a section of the appended text, a context file, the skills list, a rules
 * block) whose live text differs from what the request's system prompt and the newest notice of that section in its
 * context give: one message per section, at the request's tail ({@link SessionTools.missingContextNotices}).
 */
const INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE = "instruction-section-notice";

/**
 * Custom entry holding the digest of the tool definitions the branch's primary model calls declare, as the wire
 * carries them: the part of the cached prefix that comes before the system prompt.
 */
const TOOL_DEFINITIONS_DIGEST_CUSTOM_TYPE = "tool-definitions-digest";

/**
 * Custom entry holding wire definitions ({@link Tool} fields only) of tools the branch's primary model calls declared,
 * each stored once per change: where the branch stores none for its name, or another one. A resumed process
 * re-declares a tool the conversation's declaration keeps that it does not have active in the bytes the transcript's
 * requests sent it in.
 */
const TOOL_DEFINITIONS_CUSTOM_TYPE = "tool-definitions";

/** What a primary model call was sent with, as the branch records it before the call's reply. */
interface ModelCallDigests {
	/** Digest of its base prompt ({@link SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE}). */
	readonly prompt: string;
	/** Digest of its tool definitions ({@link TOOL_DEFINITIONS_DIGEST_CUSTOM_TYPE}). */
	readonly tools: string;
}

/**
 * Custom entry recording that the base prompt a {@link SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE} record names withholds a
 * change from the model, and since when: a settings rebuild held on it, or a resumed process's own build it was
 * restored in place of. A resumed process that restores that prompt keeps the change waiting no longer than the
 * process that recorded it would have ({@link WITHHELD_CHANGE_MAX_AGE_MS}), whichever branch of the session holds
 * the record, until a {@link SYSTEM_PROMPT_HOLD_END_CUSTOM_TYPE} record ends it.
 */
const SYSTEM_PROMPT_HOLD_CUSTOM_TYPE = "system-prompt-hold";

/** Data of a {@link SYSTEM_PROMPT_HOLD_CUSTOM_TYPE} entry. */
interface SystemPromptHold {
	/** Digest of the base prompt that withholds the change, as {@link SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE} records it. */
	digest: string;
	/** When the change was made (Unix milliseconds), by the clock of the process that recorded it. */
	since: number;
	/**
	 * The change is told in full ({@link WithheldChange.toldInFull}): a resumed process that restores the prompt keeps
	 * it past {@link WITHHELD_CHANGE_MAX_AGE_MS}. Absent otherwise.
	 */
	toldInFull?: true;
}

/**
 * Custom entry recording that the base prompt a {@link SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE} record names withholds
 * nothing any longer although it keeps its bytes: the change each {@link SYSTEM_PROMPT_HOLD_CUSTOM_TYPE} record before
 * it names went out in the tool definitions alone, or nothing of it was left to withhold. A resumed process that
 * restores that prompt dates what it withholds from a later hold record, or from the restore.
 */
const SYSTEM_PROMPT_HOLD_END_CUSTOM_TYPE = "system-prompt-hold-end";

/** Data of a {@link SYSTEM_PROMPT_HOLD_END_CUSTOM_TYPE} entry. */
interface SystemPromptHoldEnd {
	/** Digest of the base prompt whose holds end, as {@link SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE} records it. */
	digest: string;
}

/**
 * Custom entry naming the settings a change the base prompt a {@link SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE} record names
 * withholds holds ({@link SYSTEM_PROMPT_HOLD_CUSTOM_TYPE}), each with the value that prompt was built with, and the
 * change ({@link SettingsNoticeDetails.hold}): what a resumed process that restores that prompt tells the model of
 * where the settings notices in its context did not ({@link SessionTools.takeSettingsNotice}). Each names the
 * settings no such record of the same change names since the branch last recorded another prompt or ended a hold on
 * this one.
 */
const SYSTEM_PROMPT_HELD_SETTINGS_CUSTOM_TYPE = "system-prompt-held-settings";

/** Data of a {@link SYSTEM_PROMPT_HELD_SETTINGS_CUSTOM_TYPE} entry. */
interface SystemPromptHeldSettings {
	/** Digest of the base prompt that withholds the change, as {@link SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE} records it. */
	digest: string;
	/** The {@link HeldSettings.id} of the change. */
	hold: string;
	/** Each setting the change holds, with the value the prompt was built with. */
	settings: HeldSettingRecord[];
}

/** What the session records of a change the base prompt a digest names withholds, on any branch. */
interface RecordedHold {
	/**
	 * When the change was made: the earliest {@link SYSTEM_PROMPT_HOLD_CUSTOM_TYPE} record's time, of those not told
	 * in full where there are any.
	 */
	since: number;
	/** Each setting a {@link SYSTEM_PROMPT_HELD_SETTINGS_CUSTOM_TYPE} record names, by id: the earliest record of it. */
	settings: ReadonlyMap<string, HeldSettingRecord>;
	/**
	 * The {@link SystemPromptHeldSettings.hold} of each of those records: the holds of this one change, whose
	 * settings notices gave the time it goes out.
	 */
	holds: ReadonlySet<string>;
	/** Every hold record carries {@link SystemPromptHold.toldInFull}, and none of the settings records names a setting. */
	toldInFull: boolean;
}

/**
 * Longest a change the system prompt withholds to keep the cached prefix waits: the first request made this long after
 * the change carries it, however warm the cache stays, unless a lapse or a cut that rewrites every message sent it
 * earlier ({@link withheldChangeDue}).
 */
const WITHHELD_CHANGE_MAX_AGE_MS = 5 * 60_000;

/**
 * A change the base prompt withholds from the model to keep the cached prefix: a settings rebuild held on a bound
 * prompt, or this process's own build behind a restored transcript prompt.
 */
interface WithheldChange {
	/** Digest of the base prompt that withholds the change, as {@link SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE} records it. */
	readonly digest: string;
	/**
	 * When the change was made (Unix milliseconds), never later than the clock: {@link withheldChangeDue} moves a
	 * time the clock has not reached (a clock set back since, a record a clock running fast wrote) to the clock's.
	 */
	since: number;
	/** A move to another transcript ended the reason to withhold it, or a rebuild that failed is tried again. */
	due: boolean;
	/**
	 * The session holds a {@link SYSTEM_PROMPT_HOLD_CUSTOM_TYPE} record of the change that no
	 * {@link SYSTEM_PROMPT_HOLD_END_CUSTOM_TYPE} record ended, so ending the change ends the record too.
	 */
	recorded: boolean;
	/**
	 * The session whose transcript the prompt withholds the change from: its records are written to that session's
	 * file alone, never to one the session switched to since; a copy of the transcript the conversation goes on in
	 * takes its place ({@link SessionTools.followTranscriptCopy}).
	 */
	sessionId: string;
	/**
	 * The model is told of the change in full while it is withheld: a kept restored transcript prompt that holds no
	 * setting, whose changed instruction sections the instruction-section notices tell
	 * ({@link INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE}). It waits past {@link WITHHELD_CHANGE_MAX_AGE_MS}, until a lapse
	 * (a compaction's and a change of the model's included) or a move to another transcript sends it.
	 */
	readonly toldInFull: boolean;
}

/**
 * Whether `change` goes out at the next request: the prompt cache entry it keeps has `lapsed` (or the next request
 * cannot read it), the reason to withhold it ended ({@link WithheldChange.due}), or it is
 * {@link WITHHELD_CHANGE_MAX_AGE_MS} old, whatever requests kept the entry warm meanwhile, unless it is told in full
 * ({@link WithheldChange.toldInFull}). A change dated after the clock is dated at the clock first, so it waits at most
 * that long by this clock.
 */
function withheldChangeDue(change: WithheldChange, lapsed: boolean, now = Date.now()): boolean {
	if (change.since > now) {
		change.since = now;
	}
	return lapsed || change.due || (!change.toldInFull && now - change.since >= WITHHELD_CHANGE_MAX_AGE_MS);
}

/** When `change` goes out at the latest, as the settings notice and the held-tool refusal give it (ISO 8601). */
function withheldChangeDeadline(change: WithheldChange): string {
	return new Date(change.since + WITHHELD_CHANGE_MAX_AGE_MS).toISOString();
}

/**
 * Least time between two rediscoveries started by `skill://` names no loaded skill owns, so a typo
 * read in a loop (a shell resolving one URL per spawned command) costs one pass per interval
 * rather than one per read, while a skill installed after a miss is found once it has passed.
 */
const UNKNOWN_SKILL_REDISCOVERY_INTERVAL_MS = 2_000;

/**
 * Removes a `<repo-rules>` block left with no `<file>` section after {@link sectionFrame} dropped context files the
 * compared prompt lacks, along with the auto-loaded context-file line that follows it directly (not when `<dir-context>`
 * keeps that line after itself) and the blank lines that parted it from its neighbours.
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
	return [...lines.slice(0, start), ...lines.slice(after)].join("\n");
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
 * before the list and the `Read relevant skills first` bullet around it, and it turns on the skills hint of `bash`'s
 * description; a refresh that renders it commits as without the section rule
 * ({@link SessionTools.refreshBaseSystemPrompt}).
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

/** The members of a tool that shape what a request declares for it besides its name; getters may render them. */
type ToolDeclarationFields = Pick<AgentTool, Exclude<keyof Tool, "name"> | "intent">;

/** The keys of {@link ToolDeclarationFields}: every {@link Tool} field but its name, and the tool's `intent`. */
const TOOL_DECLARATION_FIELD_KEYS: readonly (keyof ToolDeclarationFields)[] = [
	...TOOL_DECLARATION_KEYS.filter((key): key is Exclude<keyof Tool, "name"> => key !== "name"),
	"intent",
];

/** What a request declares for `tool`: its names and each of its {@link ToolDeclarationFields}. */
function toolDeclaration(tool: Pick<AgentTool, "name" | "label"> & ToolDeclarationFields): string {
	return JSON.stringify([tool.name, tool.label, ...TOOL_DECLARATION_FIELD_KEYS.map(key => tool[key])]);
}

/** Each kept declaration's {@link keptDeclaration} string, with the names it was rendered under. */
const keptDeclarations = new WeakMap<
	ToolDeclarationFields,
	Pick<AgentTool, "name" | "label"> & { declaration: string }
>();

/**
 * What a request declares for `own` under the kept declaration `fields`: `own`'s names with `fields`. Kept fields are
 * a snapshot that never changes, so the string is rendered once for them and the names they go with.
 */
function keptDeclaration(own: Pick<AgentTool, "name" | "label">, fields: ToolDeclarationFields): string {
	const { name, label } = own;
	const kept = keptDeclarations.get(fields);
	if (kept?.name === name && kept.label === label) return kept.declaration;
	const declaration = toolDeclaration({ ...fields, name, label });
	keptDeclarations.set(fields, { name, label, declaration });
	return declaration;
}

/** `tool`'s {@link ToolDeclarationFields} as they read now. */
function toolDeclarationFields(tool: AgentTool | Tool): ToolDeclarationFields {
	const fields: Partial<Record<keyof ToolDeclarationFields, unknown>> = {};
	for (const key of TOOL_DECLARATION_FIELD_KEYS) {
		fields[key] = key === "intent" ? ("intent" in tool ? tool.intent : undefined) : tool[key];
	}
	return fields as ToolDeclarationFields;
}

/**
 * `target` with each own member of `overrides` read in its place (a getter of `overrides` runs on each read). Every
 * other member is the target's own, read through `run` when given; a method runs on the target itself, through
 * `run` when given, so a target that keeps private state still works. Each method is wrapped once.
 */
function forwardingProxy<T extends object>(target: T, overrides: object, run?: <R>(use: () => R) => R): T {
	const methods = new Map<PropertyKey, unknown>();
	return new Proxy(target, {
		get(object, property) {
			if (Object.hasOwn(overrides, property)) return Reflect.get(overrides, property);
			const value: unknown = run
				? run(() => Reflect.get(object, property, object))
				: Reflect.get(object, property, object);
			if (typeof value !== "function") return value;
			let method = methods.get(property);
			if (method === undefined) {
				method = run ? (...args: unknown[]) => run(() => value.apply(object, args)) : value.bind(object);
				methods.set(property, method);
			}
			return method;
		},
	});
}

/** The digest a branch entry records, `undefined` for a malformed record, or `null` when it is not a record. */
export function promptDigestOfEntry(entry: SessionEntry): string | undefined | null {
	if (entry.type !== "custom" || entry.customType !== SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE) return null;
	return typeof entry.data === "string" ? entry.data : undefined;
}

/** The tools digest a branch entry records, `undefined` for a malformed record, or `null` when it is not a record. */
export function toolsDigestOfEntry(entry: SessionEntry): string | undefined | null {
	if (entry.type !== "custom" || entry.customType !== TOOL_DEFINITIONS_DIGEST_CUSTOM_TYPE) return null;
	return typeof entry.data === "string" ? entry.data : undefined;
}

/** Whether `value` is a tool definition as a {@link TOOL_DEFINITIONS_CUSTOM_TYPE} entry stores one. */
function isStoredToolDefinition(value: unknown): value is Tool {
	return (
		isRecord(value) &&
		typeof value.name === "string" &&
		typeof value.description === "string" &&
		isRecord(value.parameters)
	);
}

/** The tool definitions a branch entry stores, or `undefined` when it is no such record or a malformed one. */
function toolDefinitionsOfEntry(entry: SessionEntry): readonly Tool[] | undefined {
	if (entry.type !== "custom" || entry.customType !== TOOL_DEFINITIONS_CUSTOM_TYPE || !Array.isArray(entry.data)) {
		return undefined;
	}
	return entry.data.every(isStoredToolDefinition) ? entry.data : undefined;
}
/**
 * Applies a roster or `xd://` mount notice's `details` to the names the model was told of: adds each name they list
 * as `added`, then drops each they list as `removed`. False, leaving `known` as it is, when they carry no such lists.
 */
function applyNameNotice(known: Set<string>, details: unknown): boolean {
	if (!isRecord(details) || !isStringList(details.added) || !isStringList(details.removed)) return false;
	for (const name of details.added) known.add(name);
	for (const name of details.removed) known.delete(name);
	return true;
}

/**
 * Applies the tool lists of a settings notice's `details` ({@link SettingsNoticeDetails}) to what the notices before it
 * told, `disabled` (calls refused) and `enabled` (available after the rebuild), so the newest notice that names a tool
 * decides its state: a tool it gives as disabled leaves `enabled`, one it gives as enabled leaves `disabled`, one that
 * runs again leaves `disabled`, and one no longer enabled leaves `enabled`. A list that is not one of names changes
 * nothing.
 */
function applyNoticeToolLists(disabled: Set<string>, enabled: Set<string>, details: Record<string, unknown>): void {
	if (isStringList(details.disabledTools)) {
		for (const name of details.disabledTools) {
			disabled.add(name);
			enabled.delete(name);
		}
	}
	if (isStringList(details.reenabledTools)) for (const name of details.reenabledTools) disabled.delete(name);
	if (isStringList(details.enabledTools)) {
		for (const name of details.enabledTools) {
			enabled.add(name);
			disabled.delete(name);
		}
	}
	if (isStringList(details.noLongerEnabledTools)) {
		for (const name of details.noLongerEnabledTools) enabled.delete(name);
	}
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

/** The change a branch entry records as withheld, or `undefined` when it is no such record or a malformed one. */
function promptHoldOfEntry(entry: SessionEntry): SystemPromptHold | undefined {
	if (entry.type !== "custom" || entry.customType !== SYSTEM_PROMPT_HOLD_CUSTOM_TYPE || !isRecord(entry.data)) {
		return undefined;
	}
	const { digest, since, toldInFull } = entry.data;
	if (typeof digest !== "string" || typeof since !== "number") return undefined;
	return toldInFull === true ? { digest, since, toldInFull } : { digest, since };
}

/** The digest of the prompt whose holds a branch entry ends, or `undefined` when it is no such record. */
function promptHoldEndOfEntry(entry: SessionEntry): string | undefined {
	if (entry.type !== "custom" || entry.customType !== SYSTEM_PROMPT_HOLD_END_CUSTOM_TYPE || !isRecord(entry.data)) {
		return undefined;
	}
	const { digest } = entry.data;
	return typeof digest === "string" ? digest : undefined;
}

/** The held settings a branch entry names, or `undefined` when it is no such record or a malformed one. */
function heldSettingsOfEntry(entry: SessionEntry): SystemPromptHeldSettings | undefined {
	if (
		entry.type !== "custom" ||
		entry.customType !== SYSTEM_PROMPT_HELD_SETTINGS_CUSTOM_TYPE ||
		!isRecord(entry.data)
	) {
		return undefined;
	}
	const { digest, hold, settings } = entry.data;
	if (typeof digest !== "string" || typeof hold !== "string" || !isHeldSettingRecords(settings)) return undefined;
	return { digest, hold, settings };
}

/** What {@link promptRecordsReducer} holds of the holds of one prompt digest, from where `#recordedHold` reads them. */
interface HoldFold {
	since?: number;
	boundSince?: number;
	settings: HeldSettingRecord[];
	holds: string[];
}

/** A stored prompt's identity and physical JSONL range. Prompt bodies never enter bounded reducer state. */
export interface StoredPromptRecord {
	readonly digest: string;
	/** Digest of the actual stored (possibly masked) blocks, independent of the live prompt lookup identity. */
	readonly storedDigest?: string;
	readonly id: string;
	readonly line?: StoredSessionLine;
}

/** A live fold retains the entry, not its blocks, so cold prompt bodies remain collectible. Never serialized. */
const storedPromptEntries = new WeakMap<StoredPromptRecord, SessionEntry>();

/** The fields a bounded {@link StoredPromptRecord} may hold: a copied prompt body is none of them. */
const STORED_PROMPT_RECORD_FIELDS: Record<string, true> = { digest: true, storedDigest: true, id: true, line: true };

function promptOfRecord(record: StoredPromptRecord, history?: SessionEntryReader): StoredSystemPrompt | undefined {
	const resident = storedPromptEntries.get(record);
	if (resident) return storedPromptOfEntry(resident);
	if (!history) throw pastReducerBound(promptRecordsReducer, `a stored prompt before the cut (${record.digest})`);
	const entry = history([record.id])[0];
	const stored = entry && storedPromptOfEntry(entry);
	if (
		!entry ||
		entry.id !== record.id ||
		!stored ||
		stored.digest !== record.digest ||
		systemPromptDigest(stored.blocks) !== record.storedDigest
	) {
		throw unmatchedReducerBody(promptRecordsReducer, "a stored prompt whose id, shape or digest disagrees");
	}
	return stored;
}

function isBoundedPromptRecord(value: unknown): value is StoredPromptRecord {
	if (!isRecord(value) || typeof value.digest !== "string" || typeof value.id !== "string") return false;
	if (Object.keys(value).some(key => !Object.hasOwn(STORED_PROMPT_RECORD_FIELDS, key))) return false;
	if (value.storedDigest !== undefined && typeof value.storedDigest !== "string") return false;
	const line = value.line;
	return (
		line === undefined ||
		(isRecord(line) &&
			Number.isSafeInteger(line.start) &&
			(line.start as number) >= 0 &&
			Number.isSafeInteger(line.bytes) &&
			(line.bytes as number) > 0 &&
			Number.isSafeInteger((line.start as number) + (line.bytes as number)))
	);
}

/**
 * State of {@link promptRecordsReducer}: the prompts the branch stores, by digest, in the order written; the newest
 * prompt and tool definitions digest records on the branch; by prompt digest, the holds `#recordedHold` folds since
 * the branch last recorded another prompt.
 */
export interface PromptRecordsState {
	stored: StoredPromptRecord[];
	promptDigest?: { value: string | undefined };
	toolsDigest?: { value: string | undefined };
	holds: Record<string, HoldFold>;
}

/** A digest reads its prompt and holds; `{ record }` reads only identity/range metadata and holds, without body I/O. */
export type PromptRecordsQuery = string | undefined | { readonly record: string };

/** What the prompt record readers give, for the prompt digest a read names. */
export interface PromptRecordsAnswer {
	/** `SessionTools.recordedPromptDigest`. */
	recordedPromptDigest: string | undefined;
	/** `SessionTools.recordedToolsDigest`. */
	recordedToolsDigest: string | undefined;
	/** The selected stored prompt; undefined for a `{ record }` read. */
	storedPrompt: StoredSystemPrompt | undefined;
	/** For a `{ record }` read only: the record that stores the digest's prompt (`SessionTools.#storedPromptRecord`). */
	storedPromptRecord?: StoredPromptRecord;
	/** `SessionTools.#recordedHold` of the digest. */
	hold: RecordedHold | undefined;
}

/** Prompt identities and holds over the branch, with exact stored ranges instead of copied prompt bodies. */
export const promptRecordsReducer: SessionReducer<PromptRecordsState, PromptRecordsAnswer, PromptRecordsQuery> = {
	id: "core.prompt-records",
	version: 4,
	scope: "file",
	retains:
		"the newest prompt and tool definitions digests, the digest, record id and exact stored line range of every " +
		"prompt, and the holds of the prompts since the branch last recorded another prompt",
	init: () => ({ stored: [], holds: {} }),
	step(state, entry, { onPath }) {
		if (onPath) {
			const storedDigest = storedPromptDigestOf(entry);
			if (storedDigest !== undefined) {
				const at = state.stored.findIndex(record => record.digest === storedDigest);
				if (at !== -1) state.stored.splice(at, 1);
				const record: StoredPromptRecord = { digest: storedDigest, id: entry.id, line: storedSessionLine(entry) };
				storedPromptEntries.set(record, entry);
				state.stored.push(record);
			}
			const digest = promptDigestOfEntry(entry);
			if (digest !== null) {
				state.promptDigest = { value: digest };
				for (const held of Object.keys(state.holds)) if (held !== digest) delete state.holds[held];
			}
			const tools = toolsDigestOfEntry(entry);
			if (tools !== null) state.toolsDigest = { value: tools };
		}
		const ended = promptHoldEndOfEntry(entry);
		if (ended !== undefined) {
			delete state.holds[ended];
			return;
		}
		const withheld = promptHoldOfEntry(entry);
		const named = heldSettingsOfEntry(entry);
		const digest = withheld?.digest ?? named?.digest;
		if (digest === undefined) return;
		if (!Object.hasOwn(state.holds, digest)) {
			setOwnField(state.holds, digest, { settings: [], holds: [] });
		}
		const fold = state.holds[digest]!;
		if (withheld) {
			fold.since = Math.min(withheld.since, fold.since ?? withheld.since);
			if (!withheld.toldInFull) fold.boundSince = Math.min(withheld.since, fold.boundSince ?? withheld.since);
		}
		if (named) {
			if (!fold.holds.includes(named.hold)) fold.holds.push(named.hold);
			for (const record of named.settings) {
				if (!fold.settings.some(held => held.id === record.id)) fold.settings.push(record);
			}
		}
	},
	bound(state) {
		return {
			...state,
			stored: state.stored.map(record => {
				const entry = storedPromptEntries.get(record);
				// Resume construction folds the writer's masked copies, not live pre-mask blocks. Hash only there;
				// composition already has this identity and reads no old prompt body.
				const prompt = record.storedDigest === undefined && entry ? storedPromptOfEntry(entry) : undefined;
				return {
					digest: record.digest,
					storedDigest: record.storedDigest ?? (prompt && systemPromptDigest(prompt.blocks)),
					id: record.id,
					line: (entry && storedSessionLine(entry)) ?? record.line,
				};
			}),
		};
	},
	read(state, _now, query, history) {
		const digest = typeof query === "object" ? query.record : query;
		let record: StoredPromptRecord | undefined;
		let hold: RecordedHold | undefined;
		if (digest !== undefined) {
			record = state.stored.find(stored => stored.digest === digest);
			const fold = Object.hasOwn(state.holds, digest) ? state.holds[digest] : undefined;
			if (fold?.since !== undefined) {
				const settings = new Map(fold.settings.map(held => [held.id, held]));
				hold = {
					since: fold.boundSince ?? fold.since,
					settings,
					holds: new Set(fold.holds),
					toldInFull: fold.boundSince === undefined && settings.size === 0,
				};
			}
		}
		const recordedPromptDigest = state.promptDigest?.value;
		const recordedToolsDigest = state.toolsDigest?.value;
		if (typeof query === "object") {
			return {
				recordedPromptDigest,
				recordedToolsDigest,
				storedPrompt: undefined,
				storedPromptRecord: record,
				hold,
			};
		}
		return {
			recordedPromptDigest,
			recordedToolsDigest,
			storedPrompt: record && promptOfRecord(record, history),
			hold,
		};
	},
	validate: (state): state is PromptRecordsState =>
		isRecord(state) &&
		Array.isArray(state.stored) &&
		state.stored.every(isBoundedPromptRecord) &&
		isRecord(state.holds),
};

/** The single prompt range plan; the shared window reader owns parsing, clamping and integrity fallback. */
export function storedPromptWindow(state: PromptRecordsState, query: PromptRecordsQuery): SessionReducerWindowPlan {
	const digest = typeof query === "object" ? undefined : query;
	const record = state.stored.find(item => item.digest === digest);
	return {
		entries: record ? [{ id: record.id, line: record.line }] : [],
		coalesceGap: 0,
		byteLimit: record?.line?.bytes ?? 0,
	};
}

/** Read just the stored prompt selected by this operation, never loading it into the manager's history. */
export async function readStoredPrompt(
	manager: SessionManager,
	digest: string,
	label = "stored prompt",
): Promise<StoredSystemPrompt | undefined> {
	return (
		await manager.readReducerWindow(promptRecordsReducer, digest, storedPromptWindow, undefined, undefined, label)
	).storedPrompt;
}

/** Reseal prompt provenance from the writer's actual layout, including stable full rewrites. */
export function sealStoredPromptRanges(
	record: ResumeRecord,
	lineOf: (id: string) => StoredSessionLine | undefined,
	complete: boolean,
): ResumeRecord | undefined {
	if (!Object.hasOwn(record.reducers.states, promptRecordsReducer.id)) return record;
	let state: unknown;
	try {
		state = decodeReducerState(record.reducers, promptRecordsReducer.id);
	} catch {
		return undefined;
	}
	if (!promptRecordsReducer.validate(state)) return undefined;
	const cut = lineOf(record.cutEntryId);
	if (!cut) return undefined;
	let changed = false;
	const stored: StoredPromptRecord[] = [];
	for (const item of state.stored) {
		const line = lineOf(item.id) ?? (complete ? undefined : item.line);
		if (!item.storedDigest || !line || line.bytes <= 0 || line.start < 0 || line.start + line.bytes > cut.start) {
			logger.warn("Compaction written without its resume record: a named prompt line has no stored provenance", {
				entryId: item.id,
				cutEntryId: record.cutEntryId,
			});
			return undefined;
		}
		stored.push({ digest: item.digest, storedDigest: item.storedDigest, id: item.id, line });
		if (line.start !== item.line?.start || line.bytes !== item.line?.bytes) changed = true;
	}
	if (!changed) return record;
	return {
		...record,
		reducers: {
			...record.reducers,
			states: { ...record.reducers.states, [promptRecordsReducer.id]: encodeReducerState({ ...state, stored }) },
		},
	};
}

/** Reject incompatible or unsealed prompt states before a partial open can adopt them. */
export function hasStoredPromptRanges(record: ResumeRecord): boolean {
	try {
		const state = decodeReducerState(record.reducers, promptRecordsReducer.id);
		return (
			promptRecordsReducer.validate(state) &&
			state.stored.every(item => item.line !== undefined && typeof item.storedDigest === "string")
		);
	} catch {
		return false;
	}
}

/** `setting` with `value`, as a {@link HeldSettingRecord} gives it. */
function heldSettingRecord(setting: AnySetting, value: unknown): HeldSettingRecord {
	return setting.isCredential || value === undefined ? { id: setting.id } : { id: setting.id, value };
}

interface PromptHoldWritesState {
	holds: Record<string, { dates: string[]; settings: Record<string, string[]> }>;
}

/** The path-only records that suppress duplicate hold writes, separate from the file-wide hold reader. */
export const promptHoldWritesReducer: SessionReducer<
	PromptHoldWritesState,
	{ dated: boolean; named: readonly string[] },
	{ digest: string; since: number; toldInFull: boolean; hold: string }
> = {
	id: "core.prompt-hold-writes",
	version: 1,
	scope: "path",
	retains: "the dates and named setting ids of each hold since the branch last recorded another prompt or ended it",
	init: () => ({ holds: {} }),
	step(state, entry) {
		const recorded = promptDigestOfEntry(entry);
		if (recorded !== null) {
			for (const digest of Object.keys(state.holds)) if (digest !== recorded) delete state.holds[digest];
		}
		const ended = promptHoldEndOfEntry(entry);
		if (ended !== undefined) {
			delete state.holds[ended];
			return;
		}
		const withheld = promptHoldOfEntry(entry);
		const named = heldSettingsOfEntry(entry);
		const digest = withheld?.digest ?? named?.digest;
		if (digest === undefined) return;
		if (!Object.hasOwn(state.holds, digest)) {
			setOwnField(state.holds, digest, { dates: [], settings: Object.create(null) });
		}
		const hold = state.holds[digest]!;
		if (withheld) {
			const date = `${withheld.since}:${withheld.toldInFull === true}`;
			if (!hold.dates.includes(date)) hold.dates.push(date);
		}
		if (named) {
			if (!Object.hasOwn(hold.settings, named.hold)) {
				setOwnField(hold.settings, named.hold, []);
			}
			const ids = hold.settings[named.hold]!;
			for (const setting of named.settings) if (!ids.includes(setting.id)) ids.push(setting.id);
		}
	},
	read(state, _now, query) {
		const hold = Object.hasOwn(state.holds, query.digest) ? state.holds[query.digest] : undefined;
		return {
			dated: hold?.dates.includes(`${query.since}:${query.toldInFull}`) ?? false,
			named: hold && Object.hasOwn(hold.settings, query.hold) ? [...hold.settings[query.hold]!] : [],
		};
	},
	validate: (state): state is PromptHoldWritesState =>
		isRecord(state) &&
		isRecord(state.holds) &&
		Object.values(state.holds).every(
			hold =>
				isRecord(hold) &&
				Array.isArray(hold.dates) &&
				hold.dates.every(date => typeof date === "string") &&
				isRecord(hold.settings) &&
				Object.values(hold.settings).every(ids => Array.isArray(ids) && ids.every(id => typeof id === "string")),
		),
};

/** State of {@link toolDefinitionsReducer}: the newest definition the branch stores for each tool name. */
interface ToolDefinitionsState {
	/** Each name in the place its first definition took, holding its newest definition. */
	tools: Tool[];
}

/**
 * `SessionTools.#storedToolDefinitions` as a fold: the newest definition the branch stores for each tool name
 * ({@link TOOL_DEFINITIONS_CUSTOM_TYPE}).
 */
export const toolDefinitionsReducer: SessionReducer<ToolDefinitionsState, ReadonlyMap<string, Tool>> = {
	id: "core.tool-definitions",
	version: 1,
	scope: "path",
	retains: "the newest definition the branch stores for each tool name",
	init: () => ({ tools: [] }),
	step(state, entry) {
		for (const tool of toolDefinitionsOfEntry(entry) ?? []) {
			const at = state.tools.findIndex(held => held.name === tool.name);
			if (at === -1) state.tools.push(tool);
			else state.tools[at] = tool;
		}
	},
	read: state => new Map(state.tools.map(tool => [tool.name, tool])),
	validate: (state): state is ToolDefinitionsState =>
		isRecord(state) && Array.isArray(state.tools) && state.tools.every(isStoredToolDefinition),
};

/** Tools one hidden {@link TOOL_ROSTER_NOTICE_MESSAGE_TYPE} message announced or withdrew. */
interface ToolRosterNoticeDetails {
	added: string[];
	removed: string[];
}

/**
 * Structured payload persisted on each {@link XDEV_MOUNT_NOTICE_MESSAGE_TYPE}
 * custom message: the devices it announced and withdrew. Lets a request's
 * context tell which dynamic devices the model has already been told about, so
 * a reconnecting host does not re-announce (and splice a redundant developer
 * message).
 */
interface XdevMountNoticeDetails {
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

/** Skills one hidden {@link SKILL_NOTICE_MESSAGE_TYPE} message announced or withdrew. */
interface SkillNoticeDetails {
	announced: Array<{ name: string; description: string }>;
	removed: string[];
}

/**
 * Data of an {@link INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE} message: the section of the base prompt it puts right, and
 * what it tells of it.
 */
interface InstructionSectionNoticeDetails extends PromptSectionRef {
	/** Digest of the base prompt whose section the notice puts right, as {@link SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE} records it. */
	digest: string;
	/**
	 * What the notice tells: the section's live text is new (`added`) or replaces the prompt's (`changed`), the section
	 * no longer applies (`removed`), or the prompt's text applies again in place of what an earlier notice gave
	 * (`reverted`: the live text is the prompt's own once more).
	 */
	change: PromptSectionChange["change"] | "reverted";
	/** The section's text the notice gives; absent for a removed or reverted section. */
	text?: string;
}

/** An instruction-section notice's details, or undefined for a malformed one. */
function instructionSectionNoticeDetails(message: CustomMessage): InstructionSectionNoticeDetails | undefined {
	const { details } = message;
	if (!isRecord(details)) return undefined;
	const { digest, kind, name, ordinal, change, text } = details;
	if (typeof digest !== "string" || !isPromptSectionKind(kind) || typeof name !== "string") return undefined;
	if (typeof ordinal !== "number" || (text !== undefined && typeof text !== "string")) return undefined;
	if (change !== "added" && change !== "changed" && change !== "removed" && change !== "reverted") return undefined;
	return text === undefined ? { digest, kind, name, ordinal, change } : { digest, kind, name, ordinal, change, text };
}

/** No instruction sections changed: what a base that is this process's own build differs in from itself. */
const NO_SECTION_CHANGES: ReadonlyMap<string, PromptSectionChange> = new Map();

/** An instruction-section notice in a context, with its details. */
interface ToldSection {
	readonly message: CustomMessage;
	readonly details: InstructionSectionNoticeDetails;
}

/**
 * The newest instruction-section notice of each section of the prompt `digest` names among `messages`, by
 * {@link promptSectionKey}: what the model was last told of that section.
 */
function toldSections(messages: readonly AgentMessage[], digest: string): Map<string, ToldSection> {
	const told = new Map<string, ToldSection>();
	for (const message of messages) {
		if (message.role !== "custom" || message.customType !== INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE) continue;
		const details = instructionSectionNoticeDetails(message);
		if (details?.digest === digest) told.set(promptSectionKey(details), { message, details });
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

/** The hidden notice telling `change` of `section` of the base prompt `digest`, with the section's `text`. */
function instructionSectionNotice(
	digest: string,
	section: PromptSectionRef,
	change: InstructionSectionNoticeDetails["change"],
	text: string | undefined,
): CustomMessage<InstructionSectionNoticeDetails> {
	const { kind, name, ordinal } = section;
	const details: InstructionSectionNoticeDetails = { digest, kind, name, ordinal, change };
	if (text !== undefined) details.text = text;
	return {
		role: "custom",
		customType: INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE,
		content: prompt.render(instructionSectionNoticePrompt, {
			heading: kind === "heading" ? name : undefined,
			ordinal: ordinal > 1 ? ordinal : undefined,
			file: kind === "file" ? name : undefined,
			skills: kind === "skills",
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
 * The settings a change the base prompt withholds holds, as its settings notices tell the model of them
 * ({@link SessionTools.takeSettingsNotice}): a held settings rebuild's, or a restored transcript prompt's, which the
 * session's records name ({@link SYSTEM_PROMPT_HELD_SETTINGS_CUSTOM_TYPE}).
 */
interface HeldSettings {
	/** Identifies the change's settings notices on any branch ({@link SettingsNoticeDetails.hold}). */
	readonly id: string;
	/** Each changed setting's value the withholding prompt was built with. */
	readonly before: Map<AnySetting, unknown>;
	/** What the change's settings notices told the model, each with the ones before it on its branch, by number. */
	readonly notices: SettingsNoticeState[];
}

/**
 * A rebuild that a settings change started while the prompt was bound, held until it is due
 * ({@link withheldChangeDue}: five minutes after the change at the latest; see
 * {@link SessionTools.absorbHeldSettingsRebuild}). Its {@link HeldSettings.before} holds each changed setting's value
 * when the hold began, and a restored transcript prompt's settings when it began on one.
 */
interface HeldSettingsRebuild extends WithheldChange, HeldSettings {
	/**
	 * Enabled tools a held tool-set step unregistered, each with the settings that gate it: the ones its gate read
	 * when the step was decided, with the values it read, or every setting of the step's change where the step does
	 * not tell its tools' gates ({@link SessionTools.#holdRosterChange}). Calls are refused.
	 */
	readonly disabledTools: Map<string, ReadonlyMap<AnySetting, unknown>>;
	/** Tools a held tool-set step registered for the enabled set, each with its gates as above; the rebuild activates them. */
	readonly enabledTools: Map<string, ReadonlyMap<AnySetting, unknown>>;
	/** A tool reconcile is held: the rebuild reapplies the enabled set. */
	reconcile: boolean;
	/** A skill rediscovery is held: the rebuild lists the registry's skills in the prompt. */
	skills: boolean;
	/**
	 * What the last request before the hold declared for each tool, by name, with the digests it was sent with: the
	 * tools keep declaring it until the rebuild, as the prompt keeps its bytes. Undefined when that request did not
	 * carry the held prompt, or when neither this process's requests nor the branch's record shows what it declared (a
	 * resumed or switched-in transcript whose tools render otherwise under the earlier settings): the tools then
	 * declare what they render. A later change that shows it fills it in ({@link SessionTools.#keptDeclarations}), and
	 * a move to a branch whose newest request declared other tool definitions takes that branch's own
	 * ({@link SessionTools.followBranchDeclarations}).
	 */
	declarations: SentDeclarations | undefined;
	/** Each tool the hold declares with {@link declarations}, wrapped once for each it keeps ({@link forwardingProxy}). */
	declared: WeakMap<AgentTool, AgentTool>;
	/**
	 * The settings a tool the hold keeps declared as sent was declared under: each changed setting reads its value
	 * from before the change while the hold lasts ({@link SessionTools.toolCallSettings}).
	 */
	readonly toolSettings: Settings;
}

/** What a settings notice and the notices before it on its branch told the model under one change. */
interface SettingsNoticeState {
	/** The value given for each setting. */
	readonly values: ReadonlyMap<AnySetting, unknown>;
	/** The tools given as disabled, their calls refused. */
	readonly disabledTools: readonly string[];
	/** The tools given as enabled, available after the rebuild. */
	readonly enabledTools: readonly string[];
}

/**
 * What the settings notices in a context told the model of every change but the one the base withholds, if any: an
 * earlier process's change of a restored prompt, and a change whose hold ended (released, or spent across a restart),
 * whether or not a notice of its last state went out. As {@link SettingsNoticeState}, with each setting by id.
 */
interface EarlierNoticesTold {
	/** The value the newest of them gave each setting it names, by id. */
	readonly values: ReadonlyMap<string, unknown>;
	/** The change ({@link SettingsNoticeDetails.hold}) of the notice that gave each of those values, by setting id. */
	readonly givenBy: ReadonlyMap<string, string>;
	/** The tools given as disabled, their calls refused. */
	readonly disabledTools: readonly string[];
	/** The tools given as enabled, available after the rebuild. */
	readonly enabledTools: readonly string[];
	/** The change of the newest notice that gave each tool as disabled or as enabled, by tool name. */
	readonly toolsGivenBy: ReadonlyMap<string, string>;
	/** The change the newest of them describes, and how many of them describe it; undefined without them. */
	readonly newest: { readonly hold: string; readonly notices: number } | undefined;
}

/** No hold ids: the earlier holds a change continues when it goes on from no earlier change's records. */
const NO_HOLDS: ReadonlySet<string> = new Set();

/**
 * Where each setting a settings notice may name starts, as the model was told of it before the notices of the change
 * the base withholds, if any, which holds each setting of `before` with the value the withholding prompt was built
 * with: each setting it holds at the value the newest notice of another change in the context gave it (`earlier`),
 * while `toldStands` (always, unless given) says that value still stands for the model, given the setting, the value
 * and the change whose notice gave it, else at the value the prompt was built with; then each other setting those
 * notices gave a value, at that value, but a credential, whose value no notice records, and a setting this process
 * does not know. The settings notice and the held-tool refusal name each change from here, so both give a setting
 * the same value before the change.
 */
function noticedSettingStarts(
	before: ReadonlyMap<AnySetting, unknown>,
	earlier: EarlierNoticesTold,
	toldStands: (setting: AnySetting, told: unknown, hold: string | undefined) => boolean = () => true,
): Map<AnySetting, unknown> {
	const starts = new Map<AnySetting, unknown>();
	for (const [setting, value] of before) {
		const told = earlier.values.get(setting.id);
		const stands = earlier.values.has(setting.id) && toldStands(setting, told, earlier.givenBy.get(setting.id));
		starts.set(setting, stands ? told : value);
	}
	for (const [id, value] of earlier.values) {
		const setting = lookupSetting(id);
		if (setting && !setting.isCredential && !starts.has(setting)) starts.set(setting, value);
	}
	return starts;
}

/**
 * A resumed transcript's stored prompt, restored in place of this process's own build, which it withholds from the
 * model ({@link SessionTools.replaceRestoredPromptIfDue}), with the settings the session's records name as held from
 * it ({@link SessionTools.#restoreTranscriptPrompt}).
 */
interface RestoredPrompt extends WithheldChange, HeldSettings {
	/** The stored blocks, restored as the base; {@link WithheldChange.digest} is theirs. */
	readonly base: readonly string[];
}

/**
 * What this process's live build differs in from the base prompt in its instruction sections
 * ({@link SessionTools.#liveBuild}), with the skills the process's prompt renders: the live texts the
 * instruction-section notices compare against ({@link SessionTools.#liveSections}). Read from that base and that
 * build, and read again once either is replaced.
 */
interface LiveSections {
	/** The base prompt they were read for. */
	readonly base: readonly string[];
	/** The build they were read from. */
	readonly build: readonly string[];
	/** Each section the build adds, changes or removes ({@link changedSections}), by {@link promptSectionKey}. */
	readonly changes: ReadonlyMap<string, PromptSectionChange>;
	/** The skills the build lists, each with its description: what the `<skills>` section's notice tells. */
	readonly skills: ReadonlyMap<string, string>;
}

/**
 * Data of a {@link SETTINGS_NOTICE_MESSAGE_TYPE} message: setting ids, tool names and its change, never a credential's
 * value.
 */
interface SettingsNoticeDetails {
	settings: string[];
	/** Each setting it names but a credential, with the value it gives now: what a resumed process counts as told. */
	values: HeldSettingRecord[];
	/**
	 * Tools it gives as disabled that no notice before it on its branch did; in a notice that the change is no longer
	 * held, tools a notice before it gave so that are gone now: the prompt does not list them, no request declares them.
	 */
	disabledTools: string[];
	/** Tools a notice before it on its branch gave as disabled that run again. */
	reenabledTools: string[];
	/**
	 * Tools it gives as enabled after the rebuild that no notice before it on its branch did; in a notice that the
	 * change is no longer held, tools a notice before it gave so that are available now.
	 */
	enabledTools: string[];
	/** Tools a notice before it on its branch gave as enabled after the rebuild that no longer are. */
	noLongerEnabledTools: string[];
	/** The {@link HeldSettings.id} of the change the notice describes. */
	hold: string;
	/** The notice's index in that change's {@link HeldSettings.notices}. */
	notice: number;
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

/** The tool lists of a settings notice ({@link SettingsNoticeDetails}). */
type SettingsNoticeTools = Pick<
	SettingsNoticeDetails,
	"disabledTools" | "reenabledTools" | "enabledTools" | "noLongerEnabledTools"
>;

/**
 * What the notice of a held change gives beside the changes it holds: when the rebuild comes at the latest, each setting
 * it puts right that a change which ended left as it is now, which the request's prompt and tools follow already
 * (`releasedChanges`), and each tool it disables that the request lists nowhere (`unlistedTools`).
 */
interface HeldNoticeParts {
	rebuildBy: string;
	releasedChanges: SettingChangeView[];
	unlistedTools: readonly string[];
}

/**
 * The hidden settings notice giving `changes` and `tools`, recording `given` as the values it gives, as notice
 * `notice` of the change `hold`: a held change's, with its other `parts`, or without them the notice that the change
 * it puts right was released.
 */
function settingsNoticeMessage(
	changes: SettingChangeView[],
	given: HeldSettingRecord[],
	tools: SettingsNoticeTools,
	hold: string,
	notice: number,
	parts: HeldNoticeParts | undefined,
): CustomMessage<SettingsNoticeDetails> {
	const releasedChanges = parts?.releasedChanges ?? [];
	const unlisted = parts?.unlistedTools ?? [];
	return {
		role: "custom",
		customType: SETTINGS_NOTICE_MESSAGE_TYPE,
		content: prompt.render(settingsNoticePrompt, {
			changes,
			releasedChanges,
			...tools,
			disabledTools: tools.disabledTools.filter(name => !unlisted.includes(name)),
			unlistedDisabledTools: tools.disabledTools.filter(name => unlisted.includes(name)),
			rebuildBy: parts?.rebuildBy,
			released: parts === undefined,
		}),
		details: {
			settings: [...changes, ...releasedChanges].map(change => change.id),
			values: given,
			...tools,
			hold,
			notice,
		},
		attribution: "agent",
		display: false,
		timestamp: Date.now(),
	};
}

/**
 * Prompt-affecting state frozen at each base rebuild. Tools render their
 * provider-visible text from this snapshot instead of live settings, so
 * mid-session toggles leave the cached prefix byte-stable and ride hidden
 * notices until the next rebuild absorbs them.
 */
interface PromptSurface {
	/** Skill-URI hints in `bash`/`read` (mid-session `/skillful` toggles). */
	skillHintVisible: boolean;
	/** Eval preludes in the system prompt and eval description. */
	evalPreludes: readonly EvalPreludeDefinition[];
	/** User-tagged model agents listed in the task description. */
	sessionAgents: readonly AgentDefinition[];
	/** Tool names the eval description lists as callable from cells. */
	evalToolNames: readonly string[];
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
 * Tool roster a committed base prompt rendered, captured for prefix-bound
 * models. While a roster change is held out of that prompt, a forced rebuild
 * re-renders this roster first (see `SessionTools.#prepareHeldRosterPrompt`).
 */
interface PromptRoster {
	/** Active tool names the render listed. */
	readonly toolNames: string[];
	/** Registry entries the render could read. */
	readonly tools: Map<string, AgentTool>;
	/** `xd://` state over {@link tools} with the mounts the render listed. */
	readonly xdev: XdevState | undefined;
}

/** A {@link PromptRoster} with the skills a build lists; undefined lists the session's prompt skills. */
interface ListedPromptRoster extends PromptRoster {
	readonly skills?: readonly Skill[];
}

/** A mount notice previewed for pre-prompt context maintenance ({@link SessionTools.peekXdevMountNotice}). */
interface XdevMountNoticePreview {
	notice: CustomMessage<XdevMountNoticeDetails> | undefined;
	/**
	 * Exact rendered content included in the context estimate. Re-projecting and
	 * comparing this key after maintenance catches every semantically relevant
	 * change — mount membership, base-catalog suppression, summaries, and schemas
	 * — without false-invalidating a byte-identical notice after a hidden rebuild.
	 */
	contentKey: string;
	/** The history the notice was derived from; maintenance that replaces it (a compaction) re-derives it. */
	history: readonly AgentMessage[];
}

/**
 * The top-level tools, `xd://` devices and skills a system prompt tells the model of
 * ({@link SessionTools.#promptListing}).
 */
interface PromptListing {
	readonly toolNames: readonly string[];
	readonly xdevNames: ReadonlySet<string>;
	/**
	 * The skills a prompt whose bytes the branch stores lists, each with the
	 * description it gives. Undefined for one it does not store, which lists {@link SessionTools.promptSkills}.
	 */
	readonly skills?: ReadonlyMap<string, string>;
}

/** What the stored prompt `stored` lists: the roster, devices and skills its record names. */
function storedPromptListing(stored: StoredSystemPrompt): PromptListing {
	return {
		toolNames: stored.toolNames,
		xdevNames: new Set(stored.xdevNames),
		skills: new Map(stored.skills.map(({ name, description }) => [name, description])),
	};
}

/** The skills of `skills` a system prompt lists: the ones not hidden. */
function listedSkills(skills: readonly Skill[]): Skill[] {
	return skills.filter(skill => skill.hide !== true);
}

/** The skills of `skills` a system prompt lists ({@link listedSkills}), by name, with the description it gives each. */
function listedSkillDescriptions(skills: readonly Skill[]): Map<string, string> {
	return new Map<string, string>(listedSkills(skills).map(skill => [skill.name, skill.description]));
}

/** A withheld change with the members a move to another transcript or a rebuild changes in place. */
interface WithheldChangeState<T extends WithheldChange> {
	readonly change: T;
	readonly due: boolean;
	readonly recorded: boolean;
}

/** `change`, if any, with the members {@link WithheldChangeState} keeps as they are now. */
function withheldChangeState<T extends WithheldChange>(change: T | undefined): WithheldChangeState<T> | undefined {
	return change && { change, due: change.due, recorded: change.recorded };
}

/** The change `state` names with the members it kept put back; undefined without one. */
function restoreWithheldChange<T extends WithheldChange>(state: WithheldChangeState<T> | undefined): T | undefined {
	if (!state) return undefined;
	const { change } = state;
	change.due = state.due;
	change.recorded = state.recorded;
	return change;
}

/** A base prompt kept in place of a build of this process's ({@link SessionTools.#baseStandIn}). */
interface BaseStandIn {
	readonly base: readonly string[];
	readonly build: readonly string[];
	/** Each setting the build read, with the value it read. */
	readonly settingsRead: ReadonlyMap<AnySetting, unknown>;
}

/**
 * This process's own build the base keeps other bytes in place of: after a release that kept the stored bytes, or a
 * rebuild on a bound prompt that changed instruction texts alone ({@link SessionTools.#releasedBuild}).
 */
interface ReleasedBuild {
	/** The bytes kept as the base: the stored prompt's, or the bound prompt's. */
	readonly base: readonly string[];
	readonly build: readonly string[];
}

/**
 * What a request declared for each tool, by name, with the digest of the base prompt it was sent with and the digest
 * of its tool definitions as the wire carried them ({@link TOOL_DEFINITIONS_DIGEST_CUSTOM_TYPE}).
 */
interface SentDeclarations {
	readonly promptDigest: string;
	readonly toolsDigest: string;
	readonly tools: ReadonlyMap<string, ToolDeclarationFields>;
}

/**
 * The newest assistant reply restored with a transcript, and the recorded digest of the prompt that transcript was
 * sent with (undefined when it records none).
 */
interface RestoredTranscript {
	readonly reply: AgentMessage;
	readonly promptDigest: string | undefined;
	/**
	 * That prompt holds a change the session records whose time has not come, and this process does not keep it: the
	 * prompt was built from other operator inputs (a `/tan` clone that declares other tools than its parent, which
	 * sends its own build from its first request). Set until the next settings notice tells the model the change its
	 * notices describe is no longer held ({@link SessionTools.#releasedSettingsNotice}).
	 */
	readonly unkeptHold?: boolean;
}

/** The deferred restore's frozen recall bound refusal, counted in SessionManager.historyFallbacks. */
export const DEFERRED_PROMPT_RECALL_PAST_BOUND = "a deferred prompt restore's frozen recall from before the cut";

/** Only the frozen recall read may request the deferred restore's planned whole read. */
class FrozenPromptRecallPastBound extends Error {}

/** Open-time decisions retained without reading a pre-cut prompt body. */
interface PromptRestoreInputs {
	readonly now: number;
	readonly model: Model | undefined;
	readonly cacheLive: boolean;
	readonly recall: ConversationRecall | undefined;
	readonly recallState: RecallState | undefined;
	readonly branch: SessionReducerBranchSnapshot;
	readonly hold: RecordedHold | undefined;
	readonly settings: ReadonlyMap<AnySetting, unknown>;
}

type StoredPromptDeclineReason =
	| "missing-stored-prompt"
	| "operator-inputs-changed"
	| "stored-blocks-digest-mismatch"
	| "cache-not-live"
	| "recall-mismatch"
	| "recall-unreadable"
	| "untellable-held-setting"
	| "withheld-change-due"
	| "non-restoring-model"
	| "missing-context"
	| "no-held-settings";

type PendingPromptCommit = (disposing?: () => boolean) => void | Promise<void>;

interface PromptApplyPlan {
	/** Rekeying in place keeps the in-flight apply and its callers attached to the same plan. */
	sessionId: string;
	readonly restore: PromptRestoreInputs | undefined;
	readonly commits: PendingPromptCommit[];
	restored: boolean;
	signature?: string;
}

/**
 * The Model line a retry-fallback hop keeps ({@link SessionTools.keepModelLineForHop}): `line` names the model the
 * prompt was rendered for while the requests go to `requests`, the model the hop moved them to.
 */
interface KeptModelLine {
	readonly line: string;
	readonly requests: Model;
}

/**
 * The committed base prompt with what a commit records beside it ({@link SessionTools.basePromptState}): what it
 * lists, the roster it rendered and whether a roster change is held out of it, the surface the tool definitions render
 * from, the tool signature it was applied for, the model key and inline-descriptor decision it was rendered with, the
 * Model line a retry-fallback hop keeps in it (a move to another transcript ends it), the settings its build read, and
 * the ones it did not read that changed since; what the base keeps in place of a rebuild: the restored transcript's
 * stored prompt with the build it stands in for (a move to another transcript ends it), the build a release kept the
 * stored bytes in place of, the held settings rebuild and the skill list the prompt renders (a rebuild that renders
 * the live state ends the hold and takes the registry's skills), and a spent hold not yet ended; and what the
 * transcript's last request declared for each tool, which a move to another transcript leaves behind.
 */
export interface SessionToolsSnapshot {
	readonly systemPrompt: string[];
	readonly memoryPublication: MemoryPublicationStamp | undefined;
	readonly listing: PromptListing;
	readonly roster: PromptRoster | undefined;
	readonly rosterHeld: boolean;
	readonly surface: PromptSurface;
	readonly appliedToolSignature: string | undefined;
	readonly modelKey: string | undefined;
	readonly modelLine: KeptModelLine | undefined;
	readonly inlineDescriptors: boolean | undefined;
	readonly appendOnly: boolean;
	readonly settingsRead: ReadonlyMap<AnySetting, unknown>;
	readonly unreadChanges: ReadonlyMap<AnySetting, unknown>;
	readonly restoredTranscript: RestoredTranscript | undefined;
	readonly basePromptRestored: boolean;
	readonly releasedBuild: ReleasedBuild | undefined;
	readonly restoredPrompt: WithheldChangeState<RestoredPrompt> | undefined;
	readonly standIn: BaseStandIn | undefined;
	readonly heldSettingsRebuild: WithheldChangeState<HeldSettingsRebuild> | undefined;
	readonly promptSkills: readonly Skill[];
	readonly spentHold: WithheldChangeState<WithheldChange> | undefined;
	readonly sentDeclarations: SentDeclarations | undefined;
	readonly promptApplyPlan: PromptApplyPlan | undefined;
	readonly promptApplied: boolean;
	readonly resolvedPromptListings: ReadonlyMap<string, { id: string; listing: PromptListing | undefined }>;
	/**
	 * The tool set the prompt goes with: the enabled names, the `xd://` mounts, the registry and the built-in names
	 * (a rebuild that ends a held reconcile applies the reconciled set).
	 */
	readonly toolSet: {
		readonly enabled: ReadonlySet<string>;
		readonly mounted: readonly string[] | undefined;
		readonly registry: ReadonlyMap<string, AgentTool>;
		readonly builtIn: ReadonlySet<string>;
	};
}

/** Owns tool registration, presentation, prompt rebuilding, skills, and permissions. */
export class SessionTools {
	/**
	 * Stored-prompt range reads whose restore then declined to install the stored prompt, by fixed reason.
	 * Never retains prompt text, paths, or setting values.
	 */
	static readonly storedPromptRestoreDeclines: Record<string, number> = {};

	readonly #host: SessionToolsHost;
	#autoApprove: boolean;
	#toolRegistry: Map<string, AgentTool>;
	#createVibeTools: (() => AgentTool[]) | undefined;
	#createThinkTool: SessionToolsOptions["createThinkTool"];
	#installedVibeToolNames = new Set<string>();
	/** An MCP refresh landed while vibe narrowed the active set; vibe exit activates its manager tools. */
	#vibeDeferredMcpRefresh = false;
	#builtInToolNames: Set<string>;
	#rpcHostToolNames = new Set<string>();
	#mcpManagerToolNames = new Set<string>();
	#extensionMcpTools = new Map<string, AgentTool>();
	#xdev: XdevState | undefined;
	/**
	 * Newest assistant reply restored with the transcript this session was created with, and the recorded digest of
	 * the prompt that transcript was sent with (undefined when it records none), until this session's first primary
	 * model call; see {@link #implicitRebuildBinding}.
	 */
	#restoredTranscript: RestoredTranscript | undefined;
	#promptApplyPlan: PromptApplyPlan | undefined;
	#promptApplied = false;
	#applyingPromptPlan: PromptApplyPlan | undefined;
	#promptApplyCall: { plan: PromptApplyPlan; disposing: boolean; promise: Promise<void> } | undefined;
	/** Body-free answers only: a distinct pre-cut digest's recorded listing is read once per session life. */
	#resolvedPromptListings = new Map<string, { id: string; listing: PromptListing | undefined }>();
	/**
	 * The last primary model call, until its reply ends: its digests, the active tools when it captured them, the model
	 * it went to, and whether its transport put the request on the wire ({@link markPrimaryCallDispatched}).
	 */
	#capturedCall:
		| { digests: ModelCallDigests; activeTools: AgentTool[]; model: Model | undefined; dispatched: boolean }
		| { digests: ModelCallDigests; recountTools: () => string; dispatched: boolean }
		| undefined;
	/** Digests of the call each primary reply (with output, or stopped after dispatch) was produced by. */
	readonly #replyCalls = new WeakMap<AgentMessage, ModelCallDigests>();
	/** {@link currentPromptDigest} for the base prompt array it hashed. */
	#currentPromptDigest: { base: readonly string[]; digest: string } | undefined;
	/** {@link SessionToolsOptions.operatorPromptDigest}. */
	readonly #operatorPromptDigest: string | undefined;
	/** {@link SessionToolsOptions.storedPromptOperatorDigest}, else {@link #operatorPromptDigest}. */
	readonly #storedPromptOperatorDigest: string | undefined;
	/** {@link SessionToolsOptions.operatorFrameDigest}: what this process stores beside a prompt. */
	readonly #operatorFrameDigest: string | undefined;
	/**
	 * The frame digest a stored prompt of the transcript the session starts on may carry instead of
	 * {@link #storedPromptOperatorDigest} for it to be sent again: {@link #operatorFrameDigest}, but none for a `/tan`
	 * clone, whose gate compares its parent's operator digest alone.
	 */
	readonly #storedPromptOperatorFrameDigest: string | undefined;
	/**
	 * The session started from the restored transcript's stored prompt ({@link #restoreTranscriptPrompt}), which
	 * counts as committed; false again once the session moves to another transcript ({@link leaveRestoredTranscript}).
	 */
	#basePromptRestored = false;
	/**
	 * This process's own build that the base keeps other bytes in place of: the build a release kept the stored
	 * prompt's bytes in place of, the stored prompt's held settings all set back ({@link replaceRestoredPromptIfDue}),
	 * where the stand-in ends and the stored bytes stay the base, which differs from this build only in what the build
	 * changed since they were stored, the instruction texts among it; or the render of a rebuild on a bound prompt that
	 * differs from it in the texts of instruction sections alone (a context file edited in the middle of the session,
	 * {@link #prepareBaseSystemPrompt}), where the prompt the requests sent stays the base. The instruction-section
	 * notices tell its live texts. Spent once a rebuild replaces its `base`; a lapse of the cache entry, a compaction
	 * included, rebuilds the base from the live texts ({@link keepsStoredPromptBytes}).
	 */
	#releasedBuild: ReleasedBuild | undefined;
	/** {@link SessionToolsOptions.livePromptBuild}. */
	readonly #tanLiveBuild: LivePromptBuild | undefined;
	/**
	 * What the live build differs in from the base in its instruction sections, as last read ({@link #liveSections}),
	 * read again whenever the base or the build is another. At each request the model was last told of a section its
	 * text in the system prompt the request sends, overlaid by the newest instruction-section notice of it in the
	 * request's context; where that differs from the section's live text, the live build's ({@link #liveBuild}), the
	 * request's tail tells the live text, or tells the section reverted where the live text is the prompt's own
	 * ({@link #instructionSectionNotices}). That reads only the state the request goes out with, so no release,
	 * rebuild, set back, restart, `/tree` move or `/tan` clone needs a mark of its own.
	 */
	#liveSectionsRead: LiveSections | undefined;
	/**
	 * The restored transcript's stored prompt while it is kept in place of this process's own build; kept only while
	 * its `base` is the base. See {@link replaceRestoredPromptIfDue}.
	 */
	#restoredPrompt: RestoredPrompt | undefined;
	/**
	 * A change the session records a hold on ({@link SYSTEM_PROMPT_HOLD_CUSTOM_TYPE}) whose prompt withholds nothing
	 * here although this process sends its bytes: the resumed transcript's prompt, which this process's own build
	 * reproduced at startup or later ({@link #settleRestoredPrompt}). Ended at the first reply under that prompt, or
	 * before a new hold on it is recorded; dropped at a reply under another prompt, which records that prompt.
	 */
	#spentHold: WithheldChange | undefined;
	/**
	 * A base prompt that keeps its bytes in place of a prompt this process built for itself: a restored
	 * transcript's stored prompt in place of this process's own startup build ({@link #restoreTranscriptPrompt}),
	 * or a bound prompt in place of the build a held settings rebuild would commit
	 * ({@link #recordHeldSettingsBuild}). `build` follows the newest such build, with the settings it read. While
	 * `base` is the base, a rebuild that renders `build` again changes nothing of its own and keeps `base`
	 * ({@link #prepareBaseSystemPrompt}).
	 */
	#baseStandIn: BaseStandIn | undefined;
	/**
	 * What the session's startup prompt listed: the top-level tools and `xd://` devices it was constructed with. A
	 * per-turn `before_agent_start` override stands in for that prompt ({@link #promptListing}).
	 */
	readonly #startupListing: PromptListing;
	/**
	 * The mount notice a prompt's pre-prompt maintenance budgeted changed before the request (a mount or a
	 * same-named tool's new docs): no request adds one until the next prompt budgets it ({@link takeXdevMountNotice}).
	 */
	#xdevMountNoticeDeferred = false;
	#presentationPinnedToolNames: ReadonlySet<string> | undefined;
	#runtimeSelectedToolNames: ReadonlySet<string> | undefined;
	#baseSystemPrompt: string[];
	#memoryPublication: MemoryPublicationStamp | undefined;
	#turnMemoryPublication: MemoryPublicationStamp | undefined;
	/**
	 * Each setting the build of {@link #baseSystemPrompt} read, with the value it read: the startup build's for the
	 * prompt the session was created with or restored, then each committed rebuild's. A bound prompt holds a change of
	 * any of them ({@link #promptMovers}).
	 */
	#promptSettingsRead: ReadonlyMap<AnySetting, unknown>;
	/**
	 * Each setting the build of {@link #baseSystemPrompt} did not read that changed since, with its value before the
	 * first such change: the value that build was rendered under ({@link holdToolDeclarationChange} records them). A
	 * held rebuild whose build reads one at another value sends its change too ({@link #holdEarlierChanges}).
	 */
	#promptUnreadChanges = NO_SETTINGS;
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
	 * Whether a run preparation committed the system prompt of the turn in progress, as an override
	 * ({@link setTurnSystemPromptOverride}) or as the base ({@link setTurnBasePrompt}). The turn's end unsets it with the
	 * override ({@link clearTurnSystemPromptOverride}).
	 */
	#turnPromptPrepared = false;
	#lastAppliedToolSignature: string | undefined;
	/** Roster {@link #baseSystemPrompt} rendered; captured only for prefix-bound models. */
	#basePromptRoster: PromptRoster | undefined;
	/** A frozen roster change is held out of {@link #baseSystemPrompt}, riding notices instead. */
	#promptRosterHeld = false;
	/** The rebuild a settings change started on a bound prompt, held; see {@link #holdSettingsRebuild}. */
	#heldSettingsRebuild: HeldSettingsRebuild | undefined;
	/**
	 * What the last primary request on a prefix-bound model declared for each tool, by name, a tool taken off the
	 * roster that the request still declared included, with the digests of the base prompt and the tool definitions
	 * it was sent with ({@link recordPrimaryModelCall}). In a transcript this process has sent nothing on (resumed,
	 * or switched to), or on a branch whose newest request declared other definitions (`/tree`), the active tools'
	 * declarations once a settings change shows they are what the branch records its last request declared
	 * ({@link #transcriptDeclarations}). A hold that begins on that prompt and branch keeps the declarations
	 * ({@link HeldSettingsRebuild.declarations}); one on a prompt rebuilt since has none to keep.
	 */
	#sentDeclarations: SentDeclarations | undefined;
	/** Each tool a hold declares as sent ({@link #declaredAs}), to the tool it wraps. */
	readonly #declaredOwners = new WeakMap<AgentTool, AgentTool>();
	/** Frame of a call to a tool whose held declaration the change altered: its {@link HeldSettingsRebuild.toolSettings}. */
	readonly #toolCallSettingsScope = new AsyncLocalStorage<Settings>();
	/** Full enabled set, including tools demoted from the model-visible surface. */
	#enabledToolNames = new Set<string>();
	/**
	 * What the current base system prompt lists ({@link #promptListing}): the
	 * top-level tools it rendered, and the `xd://` devices its catalog renders (the
	 * last rebuild's {@link BuildSystemPromptResult.xdevCatalogNames}; none when the
	 * prompt carries no catalog, such as a custom prompt that omits the section)
	 * with the mounted MCP devices whose route line, with its catalog summary, it
	 * renders. The startup prompt's ({@link #startupListing}) until a rebuild
	 * commits; a restored transcript prompt lists the tools it was stored with. A
	 * request carrying the base needs no notice for any of them; a device mounted
	 * since needs one even when the live route projection lists it: a frozen prompt
	 * never shipped it.
	 */
	#basePromptListing: PromptListing;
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
	#promptModelKey: string | undefined;
	/**
	 * The Model line the base prompt keeps while a retry-fallback hop sends the requests to another model than it
	 * names ({@link promptModelString}); undefined while the line names the model the requests go to.
	 */
	#keptModelLine: KeptModelLine | undefined;
	/** The model switch in progress, settled; see {@link settleModelSwitch}. */
	#modelSwitch: Promise<void> | undefined;
	/** Inline-descriptor decision of the model the base prompt was rendered for. */
	#promptInlineDescriptors: boolean | undefined;
	/** Whether the model the base prompt was rendered for uses the append-only Responses prompt layout. */
	#promptAppendOnly = false;
	#rebuildSystemPrompt: SessionToolsOptions["rebuildSystemPrompt"];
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
			this.#host.agent.abort(plainTurnAbortReason("stop"));
		},
		settings: this.#host.settings,
		localProtocolOptions: this.#host.localProtocolOptions(),
	});
	#setActiveToolNames: SessionToolsOptions["setActiveToolNames"];
	#ensureWriteRegistered: SessionToolsOptions["ensureWriteRegistered"];
	#isDeviceOnlyWrite: SessionToolsOptions["isDeviceOnlyWrite"];
	#setDeviceOnlyWrite: SessionToolsOptions["setDeviceOnlyWrite"];
	#setPendingFullWriteDescription: SessionToolsOptions["setPendingFullWriteDescription"];
	/**
	 * The session originated with an xd:// transport grant. Unlike the live
	 * device-only flag, this survives temporary full-write upgrades.
	 */
	readonly #deviceOnlyWriteTransportAvailable: boolean;
	#ensureGoalRegistered: SessionToolsOptions["ensureGoalRegistered"];
	#reconcileSettingsGatedTools: SessionToolsOptions["reconcileSettingsGatedTools"];
	#skills: readonly Skill[];
	#promptSkills: readonly Skill[];
	#skillWarnings: SkillWarning[];
	#skillsSettings: SkillsSettings | undefined;
	#skillsReloadable: boolean;
	/** The skill rediscovery in flight, shared by concurrent misses (see {@link shareSkillRediscovery}). */
	#skillsRediscovery: Promise<readonly Skill[]> | undefined;
	/** Earliest time (ms since epoch) a name no loaded skill owns may start another rediscovery. */
	#nextUnknownSkillRediscovery = 0;
	/**
	 * Prompt surface committed by the last system-prompt rebuild. The
	 * provider-visible system prompt is deliberately byte-stable across
	 * mid-session `/skillful` and eval-prelude toggles (a notice rides the next
	 * turn instead), so the provider-side text in `BashTool.description`,
	 * `ReadTool.parameters`, and `EvalTool.description` must freeze to the same
	 * state — reading live settings per request would mutate the provider tool
	 * prefix without the intended prompt refresh. The refresh lifecycle updates it.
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

	readonly appendOnlyPrompt: AppendOnlySystemPrompt;

	constructor(host: SessionToolsHost, options: SessionToolsOptions) {
		this.appendOnlyPrompt = new AppendOnlySystemPrompt(host.sessionManager);
		this.#host = host;
		this.#promptApplied = host.sessionManager.isHistoryLoaded();
		this.#autoApprove = options.autoApprove === true;
		this.#toolRegistry = options.toolRegistry ?? new Map();
		this.#createVibeTools = options.createVibeTools;
		this.#createThinkTool = options.createThinkTool;
		this.#builtInToolNames = new Set(options.builtInToolNames ?? []);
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
		this.#ensureWriteRegistered = options.ensureWriteRegistered;
		this.#isDeviceOnlyWrite = options.isDeviceOnlyWrite;
		this.#deviceOnlyWriteTransportAvailable = this.#isDeviceOnlyWrite?.() === true;
		this.#setDeviceOnlyWrite = options.setDeviceOnlyWrite;
		this.#setPendingFullWriteDescription = options.setPendingFullWriteDescription;
		this.#ensureGoalRegistered = options.ensureGoalRegistered;
		this.#reconcileSettingsGatedTools = options.reconcileSettingsGatedTools;
		this.#rebuildSystemPrompt = options.rebuildSystemPrompt;
		this.#getMcpServerInstructions = options.getMcpServerInstructions;
		this.#xdev = options.xdev;
		if (this.#xdev && this.#xdev.tools !== this.#toolRegistry) {
			throw new Error("xd:// state must reference the canonical session tool map");
		}
		if (this.#xdev) this.#xdev.decorateExecution = tool => this.#callableAsDeclared(tool);
		this.#setActiveToolNames = options.setActiveToolNames;
		this.#baseSystemPrompt = options.baseSystemPrompt;
		this.#memoryPublication = options.memoryPublication ?? { generation: 0 };
		this.#promptSettingsRead = options.baseSettingsRead ?? NO_SETTINGS;
		this.#operatorPromptDigest = options.operatorPromptDigest;
		this.#storedPromptOperatorDigest = options.storedPromptOperatorDigest ?? options.operatorPromptDigest;
		this.#operatorFrameDigest = options.operatorFrameDigest;
		this.#storedPromptOperatorFrameDigest =
			options.storedPromptOperatorDigest === undefined ? options.operatorFrameDigest : undefined;
		this.#tanLiveBuild = options.livePromptBuild;
		// The startup prompt was built from the construction slate, so it lists these tools and devices.
		this.#startupListing = {
			toolNames: host.agent.state.tools.map(tool => tool.name),
			xdevNames: new Set(this.#xdev?.mountedNames),
		};
		this.#basePromptListing = this.#startupListing;
		// A reply binds the startup prompt as it binds a rebuilt one ({@link #implicitRebuildBinding}): a roster change
		// held out of it re-renders against the roster it was built from.
		this.#recordPromptRoster(this.#startupListing.toolNames);
		this.#skills = options.skills ?? [];
		this.#promptSkills = this.#skills;
		this.#skillWarnings = options.skillWarnings ?? [];
		this.#skillsSettings = options.skillsSettings;
		this.#skillsReloadable = options.skillsReloadable ?? true;
		// Seed from the construction slate (top-level tools plus xd:// mounts).
		// Left empty, getEnabledToolNames() falls back to live agent.state.tools,
		// so an early reconcile (think after the startup model resolution)
		// landing while the live set is transiently narrow
		// commits that narrow set as the sticky slate — the session keeps almost
		// no tools and the prompt rebuild without `read` empties the skill list.
		for (const tool of host.agent.state.tools) this.#enabledToolNames.add(tool.name);
		for (const name of this.#xdev?.mountedNames ?? []) this.#enabledToolNames.add(name);
		this.#mergeDiscoveredSkillPaths = options.mergeDiscoveredSkillPaths === true;
		this.#promptSurface = this.#derivePromptSurface();
		this.#restoreSentToolDefinitions();
		// After the surface: a restored transcript prompt puts the eval tool names its record lists in it.
		const restoredReply = this.#latestReply();
		this.#restoredTranscript = restoredReply && { reply: restoredReply, promptDigest: this.recordedPromptDigest() };
		// A transcript prompt before a partial open's cut is applied at the first operation that sends or writes the
		// prompt; until then rebuilds render, and their commits wait for it.
		this.#promptApplyPlan = this.#pendingPromptPlan();
		if (!this.#promptApplyPlan?.restore) this.#restoreTranscriptPrompt();
		this.#recordPromptModel(this.#host.model());
	}

	/** Mutable registry shared with controller hosts that inspect available tools. */
	get registry(): Map<string, AgentTool> {
		return this.#toolRegistry;
	}

	/** Current stable base system prompt. */
	get baseSystemPrompt(): string[] {
		return this.#baseSystemPrompt;
	}

	get memoryPublication(): MemoryPublicationStamp | undefined {
		return this.#memoryPublication;
	}

	/** An installed override must belong to the same live memory generation as the canonical base. */
	get requestMemoryPublication(): MemoryPublicationStamp | undefined {
		if (this.#turnSystemPromptOverride && !isPublishedMemoryCurrent(this.#host, this.#turnMemoryPublication)) return;
		return this.#memoryPublication;
	}

	/** Replaces the controller-owned base prompt without applying it to the agent. */
	setBaseSystemPrompt(prompt: string[]): void {
		this.#baseSystemPrompt = prompt;
	}

	/** The committed base prompt and what a commit records beside it, for a caller that may have to put them back. */
	get basePromptState(): SessionToolsSnapshot {
		return {
			systemPrompt: this.#baseSystemPrompt,
			memoryPublication: this.#memoryPublication,
			listing: this.#basePromptListing,
			roster: this.#basePromptRoster,
			rosterHeld: this.#promptRosterHeld,
			surface: this.#promptSurface,
			appliedToolSignature: this.#lastAppliedToolSignature,
			modelKey: this.#promptModelKey,
			modelLine: this.#keptModelLine,
			inlineDescriptors: this.#promptInlineDescriptors,
			appendOnly: this.#promptAppendOnly,
			settingsRead: this.#promptSettingsRead,
			unreadChanges: this.#promptUnreadChanges,
			restoredTranscript: this.#restoredTranscript,
			basePromptRestored: this.#basePromptRestored,
			releasedBuild: this.#releasedBuild,
			restoredPrompt: withheldChangeState(this.#restoredPrompt),
			standIn: this.#baseStandIn,
			heldSettingsRebuild: withheldChangeState(this.#heldSettingsRebuild),
			promptSkills: this.#promptSkills,
			spentHold: withheldChangeState(this.#spentHold),
			sentDeclarations: this.#sentDeclarations,
			promptApplyPlan: this.#promptApplyPlan && {
				...this.#promptApplyPlan,
				commits: [...this.#promptApplyPlan.commits],
			},
			promptApplied: this.#promptApplied,
			resolvedPromptListings: new Map(this.#resolvedPromptListings),
			toolSet: {
				enabled: new Set(this.#enabledToolNames),
				mounted: this.#xdev ? [...this.#xdev.mountedNames] : undefined,
				registry: new Map(this.#toolRegistry),
				builtIn: new Set(this.#builtInToolNames),
			},
		};
	}

	/**
	 * Puts back a base prompt with what its commit recorded ({@link basePromptState}), without applying it to the
	 * agent: a rolled-back session switch restores the prompt a rebuild replaced, and the roster and mount notices then
	 * compare against what that prompt lists, not the rebuild's. A restored transcript prompt the switch left comes
	 * back as the base it was, still kept for the transcript's cache entry, and a held settings change a rebuild sent
	 * is held again, with what the transcript's last request declared, so the next request continues the prompt and
	 * the tool definitions the transcript's last one sent.
	 */
	restoreBasePromptState(state: SessionToolsSnapshot): void {
		this.#baseSystemPrompt = state.systemPrompt;
		this.#memoryPublication = state.memoryPublication;
		this.#basePromptListing = state.listing;
		this.#basePromptRoster = state.roster;
		this.#promptRosterHeld = state.rosterHeld;
		this.#promptSurface = state.surface;
		this.#lastAppliedToolSignature = state.appliedToolSignature;
		this.#promptModelKey = state.modelKey;
		this.#keptModelLine = state.modelLine;
		this.#promptInlineDescriptors = state.inlineDescriptors;
		this.#promptAppendOnly = state.appendOnly;
		this.#promptSettingsRead = state.settingsRead;
		this.#promptUnreadChanges = state.unreadChanges;
		this.#restoredTranscript = state.restoredTranscript;
		this.#basePromptRestored = state.basePromptRestored;
		this.#releasedBuild = state.releasedBuild;
		this.#restoredPrompt = restoreWithheldChange(state.restoredPrompt);
		this.#baseStandIn = state.standIn;
		this.#heldSettingsRebuild = restoreWithheldChange(state.heldSettingsRebuild);
		this.#promptSkills = state.promptSkills;
		this.#spentHold = restoreWithheldChange(state.spentHold);
		this.#sentDeclarations = state.sentDeclarations;
		this.#promptApplyPlan = state.promptApplyPlan && {
			...state.promptApplyPlan,
			commits: [...state.promptApplyPlan.commits],
		};
		this.#promptApplied = state.promptApplied;
		this.#resolvedPromptListings = new Map(state.resolvedPromptListings);
		const { toolSet } = state;
		this.#enabledToolNames = new Set(toolSet.enabled);
		if (toolSet.mounted) this.#setMountedNames(toolSet.mounted);
		// The registry is shared with the `xd://` state: refilled in place.
		this.#toolRegistry.clear();
		for (const [name, tool] of toolSet.registry) this.#toolRegistry.set(name, tool);
		this.#builtInToolNames = new Set(toolSet.builtIn);
		// The caller gave the agent its previous tools back.
		this.#setActiveToolNames?.(this.getActiveToolNames());
	}

	/**
	 * Pushes `base` to the agent as the effective system prompt, unless an active
	 * per-turn {@link #turnSystemPromptOverride} takes precedence. Every base
	 * rebuild applies its result through here so a mid-turn rebuild preserves the
	 * override; a release of the kept restored transcript prompt, a lapse
	 * rebuild, or a held settings rebuild going out rebases it afterwards
	 * ({@link #rebaseTurnOverride}).
	 */
	#applyAgentSystemPrompt(base: string[]): void {
		this.#host.agent.setSystemPrompt(this.#turnSystemPromptOverride ?? base);
	}

	/**
	 * Registers the per-turn `before_agent_start` system-prompt override and
	 * applies it to the agent. Base rebuilds during the turn preserve it until
	 * {@link clearTurnSystemPromptOverride}, but for a release, a lapse rebuild or
	 * a held settings rebuild that replaces the base it was built from
	 * ({@link #rebaseTurnOverride}).
	 */
	setTurnSystemPromptOverride(prompt: string[], base: string[]): void {
		this.#turnSystemPromptOverride = prompt;
		this.#turnMemoryPublication = this.#memoryPublication;
		this.#lastTurnSystemPromptOverride = { prompt, base };
		this.#turnPromptPrepared = true;
		this.#host.agent.setSystemPrompt(prompt);
	}

	/**
	 * Commits the base prompt as the turn's system prompt, for a preparation whose hooks returned none: base rebuilds
	 * during the turn apply theirs.
	 */
	setTurnBasePrompt(): void {
		this.#turnSystemPromptOverride = undefined;
		this.#turnPromptPrepared = true;
		this.#host.agent.setSystemPrompt(this.#baseSystemPrompt);
	}

	/** Whether a run preparation committed the system prompt of the turn in progress ({@link #turnPromptPrepared}). */
	get turnPromptPrepared(): boolean {
		return this.#turnPromptPrepared;
	}

	/**
	 * Rebases the active per-turn override onto the base that replaced `replaced`, the base its hook was given
	 * ({@link #lastTurnSystemPromptOverride}): a release of the kept restored transcript prompt, a lapse rebuild
	 * ({@link replaceRestoredPromptIfDue}), or a held settings rebuild going out at a lapse or when due
	 * ({@link absorbHeldSettingsRebuild}), puts this process's own build in its place at a request after the run's
	 * preparation built the override, and that request must carry the new base. Where the override holds the blocks
	 * of `replaced` as exactly one contiguous run (a hook that adds blocks before or after the base), that run gives
	 * way to the new base's blocks. Ordinary rebuilds leave opaque overrides as the extension returned them until
	 * the next run's preparation. A dirty-memory repair supplies a new base with `strict: true` and refuses an
	 * override it cannot safely rebase, recording the refusal with `onRefusal` before it throws it. Handlers are not
	 * run again here, which would change their contract.
	 */
	#rebaseTurnOverride(
		replaced: readonly string[] | undefined,
		options?: { base?: string[]; strict?: boolean; onRefusal?: (error: unknown) => void },
	): void {
		const override = this.#turnSystemPromptOverride;
		const last = this.#lastTurnSystemPromptOverride;
		const base = options?.base ?? this.#baseSystemPrompt;
		if (!override) return;
		if (!last || last.prompt !== override || !replaced || !sameItems(last.base, replaced)) {
			if (options?.strict) throw refuseMemoryRequest(options.onRefusal);
			return;
		}
		if (sameItems(base, replaced)) return;
		const start = blockRunIndex(override, replaced);
		if (start < 0 || blockRunIndex(override, replaced, start + 1) >= 0) {
			if (options?.strict) throw refuseMemoryRequest(options.onRefusal);
			return;
		}
		this.setTurnSystemPromptOverride(
			[...override.slice(0, start), ...base, ...override.slice(start + replaced.length)],
			base,
		);
	}

	/**
	 * The base prompt a system prompt the agent sent was built from: the hook's input when it is a
	 * per-turn override, else the prompt itself, since every other prompt applied to the agent is a base.
	 */
	baseOfSystemPrompt(prompt: string[]): string[] {
		return prompt === this.#lastTurnSystemPromptOverride?.prompt ? this.#lastTurnSystemPromptOverride.base : prompt;
	}

	clearTurnSystemPromptOverride(): void {
		this.#turnSystemPromptOverride = undefined;
		this.#turnPromptPrepared = false;
	}

	/** Captures the active turn-prompt state so a withdrawn queued-batch commit can roll it back cleanly. */
	snapshotTurnSystemPrompt(): TurnSystemPromptSnapshot {
		return {
			override: this.#turnSystemPromptOverride,
			lastOverride: this.#lastTurnSystemPromptOverride,
			memoryPublication: this.#turnMemoryPublication,
			prepared: this.#turnPromptPrepared,
			agentPrompt: this.#host.agent.state.systemPrompt,
		};
	}

	/** Restores turn-prompt state captured by {@link snapshotTurnSystemPrompt}. */
	restoreTurnSystemPrompt(snapshot: TurnSystemPromptSnapshot): void {
		this.#turnSystemPromptOverride = snapshot.override;
		this.#lastTurnSystemPromptOverride = snapshot.lastOverride;
		this.#turnMemoryPublication = snapshot.memoryPublication;
		this.#turnPromptPrepared = snapshot.prepared;
		this.#host.agent.setSystemPrompt(snapshot.agentPrompt);
	}

	/** The live skill registry: what `skill://` and `/skill:` resolve. */
	get skills(): readonly Skill[] {
		return this.#skills;
	}

	/** Skills the system prompt renders; behind {@link skills} after {@link reloadSkills}. */
	get promptSkills(): readonly Skill[] {
		return this.#promptSkills;
	}

	/** Whether {@link refreshSkills} rediscovers the list; false when it was fixed at creation (a subagent's). */
	get skillsReloadable(): boolean {
		return this.#skillsReloadable;
	}

	/**
	 * Stores a re-pointed fixed skill list (see `rediscoverSkills`) and refreshes prompt metadata.
	 * The inherited base a discovery merge rebuilds from follows the same re-pointing, so a later
	 * `/reload-plugins` does not bring back an entry whose file is gone. Runs in the registry-mutation
	 * queue, so it cannot land between a reload merge's read of the base and its write of the list.
	 */
	replaceSkills(skills: readonly Skill[]): Promise<void> {
		return this.runToolRegistryMutation(async () => {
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
			this.#promptSkills = this.#skills;
			if (this.#host.agentKind() === "main") {
				setActiveSkills(this.#skills);
			}
			await this.refreshBaseSystemPrompt();
			this.#host.notifyCommandMetadataChanged();
		});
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
	 * list, the prompt and the process snapshot stay as they were. The process snapshot follows only
	 * while it is this session's list, so another session's stays published.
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
			const published = getActiveSkills() === this.#skills;
			this.#skills = discovered.skills;
			this.#skillWarnings = discovered.warnings;
			this.#skillsSettings = skillsSettings;
			if (published) setActiveSkills(this.#skills);
			await this.refreshBaseSystemPrompt();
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
		return { discovered, skillsSettings };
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
	 * Derives the candidate surface from live state without publishing it. Discovered agents fall back to the
	 * committed list while no scan is published under the current cwd and extension roots, so a scan a subagent
	 * publishes there later reaches the model by {@link takeTaskAgentNotice} instead of the task description. The
	 * skill hints follow `skills`, the skills the prompt lists: the session's prompt skills unless given.
	 */
	#derivePromptSurface(skills: readonly Skill[] = this.#promptSkills): PromptSurface {
		return {
			skillHintVisible: cfgSkillful.get(this.#host.settings) === true && skills.length > 0,
			evalPreludes: this.#host.evalPreludes(),
			sessionAgents: this.#host.sessionAgents(),
			evalToolNames: this.getEvalBridgeToolNames(),
			discoveredAgents:
				publishedAgentDiscovery(this.#host.sessionManager.getCwd(), this.#host.effectiveExtensionRoots()) ??
				// Unset while the constructor derives the first surface.
				this.#promptSurface?.discoveredAgents,
			perCallModels: this.#perCallModelsAdvertised()
				? getPerCallModelAdvertisement(this.#host.settings, this.#host.model(), this.#host.modelRegistry)
				: undefined,
		};
	}

	/**
	 * Whether the task or eval description lists the per-call models it approves. Given the session's enabled
	 * `tools`, only the description of a tool among them counts. Each tool's settings are `settingsOf` it: the
	 * session's own unless given.
	 */
	#perCallModelsAdvertised(
		tools?: readonly string[],
		settingsOf: (tool: string) => Settings = () => this.#host.settings,
	): boolean {
		return (["task", "eval"] as const).some(
			tool => (!tools || tools.includes(tool)) && perCallModelEnabled(settingsOf(tool), tool),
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
		this.#setAgentTools(activeTools);
	}

	#getActiveNonMCPToolNames(): string[] {
		return this.getEnabledToolNames().filter(name => !isMCPToolName(name) && this.#toolRegistry.has(name));
	}

	/** Names of tools currently exposed at the top level. */
	getActiveToolNames(): string[] {
		return this.#host.agent.state.tools.map(t => t.name);
	}
	/** Enabled top-level and `xd://` tool names. */
	getEnabledToolNames(): string[] {
		// Union live xd:// mounts so devices mounted out-of-band (plugins writing
		// to xdev state directly) survive the next apply.
		const mountedNames = this.#xdev?.mountedNames;
		const base = this.#enabledToolNames.size > 0 ? [...this.#enabledToolNames] : this.getActiveToolNames();
		if (!mountedNames || mountedNames.size === 0) return base;
		return [...new Set([...base, ...mountedNames])];
	}

	/** Names currently presented as `xd://` devices. */
	getMountedXdevToolNames(): string[] {
		return [...(this.#xdev?.mountedNames ?? [])];
	}

	/** Whether the edit tool is registered. */
	get hasEditTool(): boolean {
		return this.#toolRegistry.has("edit");
	}

	/**
	 * Looks up a registered tool by its canonical name or `xd://` alias.
	 *
	 * An unmatched `mcp__` name is retried under its canonical registry keys: the
	 * identity prompt primes the Claude Code spelling `mcp__<server>__<tool>`
	 * while `createMCPToolName` mints a single separator, so the doubled form is
	 * a dead end for a tool the session does expose. That retry goes through the
	 * shared {@link resolveMCPToolAlias}, so an alias two registered tools both
	 * answer resolves to nothing here exactly as it does at dispatch — this
	 * method is public and also picks transcript renderers, so a first-match
	 * shortcut could render or return the wrong tool. While a held settings
	 * rebuild keeps the tool declared as sent, it is the tool as declared
	 * ({@link #declaredAs}), whose members run as that declaration says.
	 */
	getToolByName(name: string): AgentTool | undefined {
		const bareName = stripXdUrlPrefix(name);
		const tool =
			this.#toolRegistry.get(name) ??
			this.#toolRegistry.get(bareName) ??
			resolveMCPToolAlias(bareName, candidate => this.#toolRegistry.get(candidate));
		return tool && this.#declaredAs(tool);
	}

	/**
	 * Looks up an enabled tool through the same ACP permission gate as direct calls, declared as the agent holds
	 * it ({@link #callableAsDeclared}).
	 *
	 * Accepts the spellings direct dispatch accepts: an `xd://` prefix and the
	 * Claude Code `mcp__<server>__<tool>` alias. The alias resolves in one
	 * {@link resolveMCPToolAlias} pass over every enabled tool (top-level plus
	 * mounted devices), so an alias two enabled tools answer resolves to nothing.
	 */
	getToolForEvalBridge(name: string): AgentTool | undefined {
		const bareName = stripXdUrlPrefix(name);
		const enabled = new Set(this.getEnabledToolNames());
		const named = this.#resolveToolWireName(bareName);
		// A registered name never falls through to an alias guess, even when disabled.
		if (named) return enabled.has(named.name) ? this.#callableAsDeclared(named) : undefined;
		const alias = resolveMCPToolAlias(bareName, candidate =>
			enabled.has(candidate) ? this.#toolRegistry.get(candidate) : undefined,
		);
		return alias && this.#callableAsDeclared(alias);
	}

	/**
	 * `tool` as a caller outside the agent loop runs it (an eval cell, an `xd://` device write): behind the ACP
	 * permission gate, and while a held settings rebuild keeps it declared as sent, declared so
	 * ({@link #declaredAs}), so a call shaped by that declaration is checked and runs as it says.
	 */
	#callableAsDeclared(tool: AgentTool): AgentTool {
		return this.#declaredAs(this.#wrapToolForAcpPermission(tool));
	}

	/** Canonical and unambiguous wire names accepted by the eval bridge. */
	getEvalBridgeToolNames(): string[] {
		return this.#evalBridgeNames(this.getEnabledToolNames().filter(name => this.#toolRegistry.has(name)));
	}

	/**
	 * `names` in the form the eval bridge accepts them ({@link getEvalBridgeToolNames}): each one a cell may call, in
	 * order, with the wire name its registered tool answers to after it. A name the registry lacks stays as it is.
	 */
	#evalBridgeNames(names: Iterable<string>): string[] {
		const bridged = new Set<string>();
		for (const name of names) {
			const tool = this.#toolRegistry.get(name);
			if (!isEvalBridgeToolCallable(tool ?? { name })) continue;
			bridged.add(name);
			if (tool?.customWireName && this.#resolveToolWireName(tool.customWireName) === tool) {
				bridged.add(tool.customWireName);
			}
		}
		return [...bridged];
	}

	/** Exact registry names shadow wire aliases, including when the exact tool is disabled. */
	#resolveToolWireName(name: string): AgentTool | undefined {
		const exact = this.#toolRegistry.get(name);
		if (exact) return exact;
		let resolved: AgentTool | undefined;
		for (const tool of this.#toolRegistry.values()) {
			if (tool.customWireName !== name) continue;
			if (resolved) return undefined;
			resolved = tool;
		}
		return resolved;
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
		const tool = this.#resolveToolWireName(name);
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
			const info: ToolInfo = { name, description: tool.description, parameters: tool.parameters, sourceInfo };
			// MCP-backed tools (MCPTool, DeferredMCPTool and their adapters) carry the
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

	/** Resolves the edit mode for the active model and settings; `"none"` when the edit tool is disabled. */
	resolveActiveEditMode(): EditModeSetting {
		return this.#editModeFor(this.#host.model());
	}

	/** The edit mode `model` resolves to under the session's settings; `"none"` when the edit tool is disabled. */
	#editModeFor(model: Model | undefined): EditModeSetting {
		return resolveEditMode({
			settings: this.#host.settings,
			getActiveModelString: () => (model ? formatModelString(model) : undefined),
		});
	}

	/** Whether `model` inlines tool descriptors into the prompt and prunes them from the provider schemas. */
	#inlineDescriptorsFor(model: Model | undefined): boolean | undefined {
		if (!model) return undefined;
		return shouldInlineToolDescriptors(cfgInlineToolDescriptors.get(this.#host.settings), model.id);
	}

	/** The key of what a render for `model` selects by model: its Model line or policy, and its edit mode. */
	#promptModelKeyFor(model: Model | undefined): string | undefined {
		if (!model) return undefined;
		// Track what was rendered, not just the outgoing model's policy: an
		// explicit selection can replace a provisional fallback of the same model.
		const modelKey = cfgIncludeModelInPrompt.get(this.#host.settings)
			? formatModelString(model)
			: `delegation-bias:${resolveDelegationBias(model)}|inline-descriptors:${this.#inlineDescriptorsFor(model)}`;
		return this.#host.agent.state.tools.some(tool => tool.name === "edit")
			? `${modelKey}|edit-mode:${this.#editModeFor(model)}`
			: modelKey;
	}

	/**
	 * Records, beside a committed base prompt, the model it was rendered for: its prompt key, inline-descriptor
	 * decision and append-only layout. `model` is the model the committed render started on, not the one serving at
	 * the commit: a render that read the model before a switch and commits after it is recorded for the model it
	 * read, so the switch's {@link syncAfterModelChange} compares the new model with that one and rebuilds what
	 * differs.
	 */
	#recordPromptModel(model: Model | undefined): void {
		this.#promptModelKey = this.#promptModelKeyFor(model);
		this.#promptInlineDescriptors = this.#inlineDescriptorsFor(model);
		this.#promptAppendOnly = isAppendOnlyModel(model);
	}

	/**
	 * The model the system prompt's Model line names: the model the requests go to, unless a retry-fallback hop that
	 * keeps the cached prefix moved them while keeping the line ({@link keepModelLineForHop}). A rebuild while they stay
	 * on the hop's model renders the line the prompt already has, so the provider reads the cached conversation on; once
	 * they move to another model, the line names that model.
	 */
	get promptModelString(): string | undefined {
		return this.#modelLineFor(this.#host.model());
	}

	/** The model the Model line names while the requests go to `model` ({@link promptModelString}). */
	#modelLineFor(model: Model | undefined): string | undefined {
		const kept = this.#keptModelLine;
		if (kept && modelsAreEqual(model, kept.requests)) return kept.line;
		return model && formatModelString(model);
	}

	/**
	 * Records the Model line a retry-fallback hop from `previousModel`, the model the requests went to, keeps while the
	 * requests go to the hop's model ({@link promptModelString}). The hop's caller runs it right after the model write,
	 * before its first await, so a rebuild still in flight in the tool-registry queue renders that line whether it
	 * finishes before or after the hop's {@link syncAfterModelChange}. A hop that keeps the cached prefix keeps the line
	 * the prompt names for `previousModel`: re-rendering it changed the prompt's bytes, and the provider then wrote the
	 * whole cached conversation again on every hop. A hop across the append-only Responses layout shares no cached
	 * prefix with the route it left, so it keeps no line: the prompt names the model the requests go to.
	 */
	keepModelLineForHop(previousModel: Model | undefined): void {
		const currentModel = this.#host.model();
		const line = this.#modelLineFor(previousModel);
		const keepsPrefix = isAppendOnlyModel(previousModel) === isAppendOnlyModel(currentModel);
		this.#keptModelLine =
			keepsPrefix && line !== undefined && currentModel ? { line, requests: currentModel } : undefined;
	}

	/**
	 * Rebuilds model-dependent tool prompts after a model change from `previousModel`, the model the requests went to.
	 *
	 * `retryFallback` marks a hop down the retry fallback chain, whose Model line {@link keepModelLineForHop} recorded
	 * at the hop's model write. The hop keeps the prompt it was rendered with, its Delegation wording and any kept Model
	 * line: re-rendering them changed the prompt's bytes, and the provider then wrote the whole cached conversation
	 * again on every hop. It still rebuilds when the hop changes what the request must carry for the new model: the
	 * edit-mode policy (#11983), or the inline-descriptor decision, which also turns provider-side description pruning
	 * on or off (#14200), or the append-only Responses layout, which has no shared cached prefix with a non-append-only
	 * model: that hop keeps no line, so its rebuild names the model the requests go to. The kept key makes a later
	 * switch back to the rendered model a no-op.
	 * A deliberate switch (`/model`, `setModel`, a context promotion) that moves the requests to another
	 * model ends the kept line, and re-renders when the prompt describes another model. A switch to the
	 * model a hop already sends to moves nothing: it keeps the prompt and its line, since re-rendering
	 * them would change the Model line while the requests' model stays the same, and the provider would
	 * write the whole cached conversation again. The check runs inside the tool-registry mutation queue
	 * so any prompt refresh in flight settles on the serving route first.
	 */
	async syncAfterModelChange(
		previousEditMode: EditModeSetting,
		previousModel: Model | undefined,
		options?: { retryFallback?: boolean; isCurrent?: () => boolean; preserveHeldSettings?: boolean },
	): Promise<void> {
		await this.runToolRegistryMutation(async () => {
			const currentEditMode = this.resolveActiveEditMode();
			const currentModel = this.#host.model();
			if (options?.retryFallback) {
				const inlineDescriptorsChanged = this.#inlineDescriptorsFor(currentModel) !== this.#promptInlineDescriptors;
				const appendOnlyChanged = isAppendOnlyModel(currentModel) !== this.#promptAppendOnly;
				if (previousEditMode !== currentEditMode || inlineDescriptorsChanged || appendOnlyChanged) {
					await this.refreshBaseSystemPrompt(options.isCurrent, options);
				}
				return;
			}
			const editModeChanged = previousEditMode !== currentEditMode && this.getActiveToolNames().includes("edit");
			const requestsMoved = !modelsAreEqual(previousModel, currentModel);
			if (requestsMoved) this.#keptModelLine = undefined;
			// The system prompt selects model-specific policy even when it does not display the model id.
			const modelChanged = requestsMoved && this.#promptModelKeyFor(currentModel) !== this.#promptModelKey;
			if (editModeChanged || modelChanged) {
				await this.refreshBaseSystemPrompt(options?.isCurrent);
			}
		});
	}

	/**
	 * Runs `modelSwitch`, a model selection from the agent's switch to the new model through its
	 * {@link syncAfterModelChange}, as one step that main requests wait for ({@link settleModelSwitch}).
	 */
	async trackModelSwitch<T>(modelSwitch: () => Promise<T>): Promise<T> {
		const switching = modelSwitch();
		const settled = switching.then(
			() => undefined,
			() => undefined,
		);
		this.#modelSwitch = settled;
		try {
			return await switching;
		} finally {
			if (this.#modelSwitch === settled) this.#modelSwitch = undefined;
		}
	}

	/**
	 * Resolves once the model switch in progress ({@link trackModelSwitch}) has ended, at once when none runs. The agent
	 * takes the new model before its prompt is rebuilt, so a request sent between the two goes out on the new model with
	 * the old prompt, and the rebuilt one then rewrites the whole cached conversation a second time at the next request.
	 * Awaited before each main request; a request made inside a registry mutation does not wait, since the switch's
	 * rebuild runs after that mutation.
	 */
	settleModelSwitch(): Promise<void> {
		const modelSwitch = this.#modelSwitch;
		if (!modelSwitch || this.#toolRegistryMutationScope.getStore()) return Promise.resolve();
		return modelSwitch;
	}

	/** Enabled MCP tools in their current presentation partition. */
	getSelectedMCPToolNames(): string[] {
		// Every connected MCP tool is enabled; presentation (top-level vs xd://) is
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
					const restrictions = approvalRestrictions(this.#host.settings, this.#host.sessionManager.getCwd());
					// A restricted call is approved per call: a remembered ACP answer never covers it.
					let cacheable = restrictedFolderReason(target, args, restrictions) === undefined;
					if (target.name === "bash") {
						const explicitAutoApprove = this.#isExplicitAutoApproveMode();
						const { approvalMode, userPolicies } = resolveApprovalFromContext({
							autoApprove: this.#autoApprove,
							settings: this.#host.settings,
						});
						const mode = approvalMode === "yolo" && !explicitAutoApprove ? "always-ask" : approvalMode;
						const resolved = resolveApproval(
							target,
							args,
							mode,
							userPolicies,
							getApprovalGrants(this.#host.settings.getAgentDir(), this.#host.sessionManager.getSessionId()),
							restrictions,
							ctx,
						);
						if (resolved.policy === "deny") throw denyError(resolved, target.name);
						if (resolved.policy === "allow") {
							return await target.execute(toolCallId, args as never, signal, onUpdate, ctx as never);
						}
						// A prompt forced by a critical command or an explicit pattern
						// remains per-call, even after the client selects Always allow.
						cacheable = !resolved.override;
					}
					const permissionIntent = getPermissionIntent(target.name, args);
					if (!permissionIntent) {
						return await target.execute(toolCallId, args as never, signal, onUpdate, ctx as never);
					}
					// Preserve the exact arguments authorized by a selected or
					// persisted ACP grant; inner handlers may mutate `args` in place.
					// Copied as `structuredClone` copies (an in-process caller's `Date` stays one, so the copy
					// still equals the call), as deep as a transcript line holds; a member it refuses (a
					// function) is left out, as the comparison's own JSON reading of the call leaves it out.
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
					if (persisted === "allow_always") {
						return await target.execute(toolCallId, args as never, signal, onUpdate, approvedCtx);
					}
					if (persisted === "reject_always") {
						throw new ToolError(`Tool call rejected by user (preference)`);
					}
					if (signal?.aborted) {
						throw new ToolAbortError("Permission request cancelled");
					}
					type PermissionRaceResult =
						| { kind: "permission"; outcome: ClientBridgePermissionOutcome }
						| { kind: "aborted" }
						| { kind: "steered" };
					const { promise: abortPromise, resolve: resolveAbort } = Promise.withResolvers<PermissionRaceResult>();
					const onAbort = () => resolveAbort({ kind: "aborted" });
					signal?.addEventListener("abort", onAbort, { once: true });
					// The tool call's loop-owned steer signal: aborted when a
					// queued steer is detected while this batch runs, gated on
					// `interruptMode` ("wait" spares side-effecting work — the
					// dialog then simply waits, and the message injects at the
					// next boundary). Racing it instead of a session-level third
					// signal keeps the gate on the loop's own policy. Direct
					// executors without a loop context (e.g. the Cursor bridge)
					// fall back to the session's steering-arrival signal.
					const steeringSignal = ctx?.toolCall?.steeringSignal ?? this.#host.steeringArrivalSignal();
					// Park marker: only arrivals fired after this snapshot
					// belong to this dialog's supersede window — a steer
					// that fired before the dialog opened must keep its
					// natural queue position, not ride this promotion.
					const arrivalParkSeq = this.#host.steeringArrivalSeq();
					// The message that supersedes this dialog delivers at the
					// next batch boundary ahead of older queued steers, so the
					// agent reads the question that stopped the call first —
					// the same "denying steer first" semantics as the TUI
					// approval dialog (agent.prioritizeSteering, #15642).
					// Promote exactly the group whose admission fired the
					// session arrival signal — never whatever else appeared on
					// the queue in the same window: an agent-authored steer
					// enqueued after the dialog opened does not fire it, and
					// promoting it along would deliver it first under the
					// one-at-a-time boundary, making the user's superseding
					// message wait another boundary. Identity-based promotion:
					// text matching could hit an older equal-looking steer.
					const { promise: steerPromise, resolve: resolveSteer } = Promise.withResolvers<PermissionRaceResult>();
					// Only user steering may supersede the dialog. The
					// loop-owned signal aborts — once per run — for ANY queued
					// steering source (agent-authored asides, IRC interrupts
					// included), none of which the user asked to preempt
					// their own dialog, so re-check the arrival channel at
					// the loop abort and only then classify the dialog as
					// superseded. The loop's own interruptMode policy is
					// untouched: a queued non-user steer still injects at
					// the next batch boundary once the call this dialog
					// guards finishes normally.
					const userSteering = new AbortController();
					let superseded = false;
					const finishSteer = (arrived: readonly AgentMessage[]): void => {
						const queued = new Set(this.#host.agent.peekSteeringQueue());
						const promotable = arrived.filter(message => queued.has(message));
						if (promotable.length > 0) {
							this.#host.agent.prioritizeSteering(promotable);
						}
						userSteering.abort();
						resolveSteer({ kind: "steered" });
						superseded = true;
					};
					const onLoopSteer = () => {
						if (superseded) return;
						const arrived = this.#host.steeringArrivalAdmitted(arrivalParkSeq) ?? [];
						// Empty window: agent-authored or IRC steering. Keep
						// waiting — the arrival listener below still catches a
						// user steer admitted later.
						if (arrived.length === 0) {
							return;
						}
						finishSteer(arrived);
					};
					// The arrival channel re-arms on every user-steering
					// admission, so it also covers the case where an
					// agent-authored steer already spent the loop's single
					// soft abort: the loop signal being aborted is the proof
					// the interruptMode policy allowed an interrupt this
					// batch, so a user steer admitted afterwards still
					// supersedes. In "wait" mode the loop signal never
					// aborts and this listener stays inert, preserving the
					// policy.
					const arrivalSignal = this.#host.steeringArrivalSignal();
					const onArrival = () => {
						if (superseded) return;
						if (!steeringSignal.aborted) return;
						const arrived = this.#host.steeringArrivalAdmitted(arrivalParkSeq) ?? [];
						if (arrived.length === 0) return;
						finishSteer(arrived);
					};
					if (steeringSignal.aborted) {
						onLoopSteer();
					} else {
						steeringSignal.addEventListener("abort", onLoopSteer);
					}
					if (arrivalSignal.aborted) {
						onArrival();
					} else {
						arrivalSignal.addEventListener("abort", onArrival);
					}
					// A person deciding is no part of the call's execution: the loop's deadline clock for
					// this call stops until the dialog ends, whichever way it ends.
					const resumeDeadline = ctx?.toolCall?.holdDeadline?.();
					let raced: PermissionRaceResult;
					try {
						raced = await this.#host.waitForUser(
							() => {
								const permissionPromise = bridge.requestPermission!(
									{
										toolCallId,
										toolName: target.name,
										title: permissionIntent.title,
										...(target.name === "bash" ? { kind: "execute" } : {}),
										status: "pending",
										rawInput: args,
										...(commandContent ? { content: commandContent } : {}),
										locations: extractPermissionLocations(
											args,
											this.#host.sessionManager.getCwd(),
											permissionIntent.paths,
										),
									},
									PERMISSION_OPTIONS,
									signal,
									// The bridge cancels its pending wire dialog when the
									// steer wins; the gate's own race above classifies the
									// outcome either way. The derived signal keeps the wire
									// cancel on user steering only — an agent-authored or
									// IRC steer that aborted the loop signal leaves the
									// client's dialog open.
									userSteering.signal,
								).then(outcome => ({ kind: "permission" as const, outcome }));
								return Promise.race([permissionPromise, abortPromise, steerPromise]);
							},
							`permission for ${target.name}`,
							{ kind: "permission", toolCallId },
						);
					} finally {
						resumeDeadline?.();
						signal?.removeEventListener("abort", onAbort);
						steeringSignal.removeEventListener("abort", onLoopSteer);
						arrivalSignal.removeEventListener("abort", onArrival);
						// The dialog is over; its park window can no longer
						// read. Idempotent when a supersede's drain already
						// released it.
						this.#host.steeringArrivalRelease(arrivalParkSeq);
					}
					if (raced.kind === "steered") {
						throw new ToolAbortError("Permission request superseded by user steering");
					}
					if (raced.kind === "aborted" || signal?.aborted) {
						throw new ToolAbortError("Permission request cancelled");
					}
					const outcome = raced.outcome;
					if (outcome.outcome === "cancelled") {
						throw new ToolAbortError("Permission request cancelled");
					}
					const selectedOption = PERMISSION_OPTIONS_BY_ID.get(outcome.optionId);
					if (!selectedOption) {
						throw new ToolError(`Tool permission response used unknown option ID: ${outcome.optionId}`);
					}
					if (cacheable && selectedOption.kind === "allow_always") {
						this.#acpPermissionDecisions.set(permissionIntent.cacheKey, "allow_always");
					} else if (cacheable && selectedOption.kind === "reject_always") {
						this.#acpPermissionDecisions.set(permissionIntent.cacheKey, "reject_always");
					}
					if (selectedOption.kind === "reject_once" || selectedOption.kind === "reject_always") {
						throw new ToolError(`Tool call rejected by user (${target.name})`);
					}
					return await target.execute(toolCallId, args as never, signal, onUpdate, approvedCtx);
				};
			},
		}) as T;
	}

	#isExplicitAutoApproveMode(): boolean {
		return (
			this.#autoApprove ||
			(cfgToolsApprovalMode.isConfigured(this.#host.settings) &&
				cfgToolsApprovalMode.get(this.#host.settings) === "yolo")
		);
	}

	/** Applies an enabled tool set and reconciles its `xd://` partition. */
	applyActiveToolsByName(toolNames: string[], forcePromptRefresh = false, signal?: AbortSignal): Promise<void> {
		return this.runToolRegistryMutation(
			() => this.#applyActiveToolsByName(toolNames, forcePromptRefresh, signal),
			signal,
		);
	}

	/**
	 * A forced rebuild commits the live state, so it ends a held settings rebuild ({@link #applyHeldToolSet}) or a kept
	 * restored transcript prompt, unless it changes nothing of its own ({@link #takeUnchangedHeldToolSet}).
	 */
	async #applyActiveToolsByName(toolNames: string[], forcePromptRefresh = false, signal?: AbortSignal): Promise<void> {
		const held = forcePromptRefresh ? this.#heldSettingsRebuild : undefined;
		if (forcePromptRefresh && this.withholdsPromptChange && (await this.#takeUnchangedHeldToolSet(toolNames))) return;
		if (!held) return this.#applyToolSet(toolNames, forcePromptRefresh, signal);
		await this.#applyHeldToolSet(held, toolNames, signal);
	}

	/**
	 * Applies `toolNames` with a forced rebuild that ends `held`: the tools that rebuild enables join `toolNames` and
	 * the prompt lists the registry's skills when it held a rediscovery.
	 */
	#applyHeldToolSet(held: HeldSettingsRebuild, toolNames: string[], signal?: AbortSignal): Promise<void> {
		return this.#runReleasingHold(held, () =>
			this.#applyToolSet([...toolNames, ...held.enabledTools.keys()], true, signal),
		);
	}

	/**
	 * Runs `rebuild` with `held` ended: the hold is cleared, the prompt lists the registry's skills when it held a
	 * rediscovery, and the tools declare what they render now. A `rebuild` that throws restores the skills, and the
	 * hold unless another one began meanwhile. A rebuild that leaves the base with the held prompt's bytes sends
	 * the change in the tool definitions alone, so the held prompt withholds nothing any more
	 * ({@link #endWithheldChange}).
	 */
	async #runReleasingHold(held: HeldSettingsRebuild, rebuild: () => Promise<void>): Promise<void> {
		this.#heldSettingsRebuild = undefined;
		const promptSkills = this.#promptSkills;
		if (held.skills) this.#promptSkills = this.#skills;
		try {
			await rebuild();
		} catch (error) {
			this.#promptSkills = promptSkills;
			this.#heldSettingsRebuild ??= held;
			throw error;
		} finally {
			this.#setAgentTools(this.#host.agent.state.tools);
		}
		this.#endWithheldChangeIfBaseKept(held);
	}

	/**
	 * `tool` as the agent holds it: under a held settings rebuild, declared as the last request before the hold
	 * declared it ({@link HeldSettingsRebuild.declarations}), whatever its members render now; otherwise itself.
	 * While the change alters what the tool would declare, its other members (a call, its approval, its parser) run
	 * under the settings it was declared under ({@link HeldSettingsRebuild.toolSettings}), so a call the model shapes
	 * by the kept declaration runs as that declaration says until the rebuild.
	 */
	#declaredAs(tool: AgentTool): AgentTool {
		const own = this.#declaredOwners.get(tool) ?? tool;
		const held = this.#heldSettingsRebuild;
		const fields = held?.declarations?.tools.get(own.name);
		if (!held || !fields) return own;
		let declared = held.declared.get(own);
		if (!declared) {
			let checkedRevision: number | undefined;
			let altered = false;
			// Requests, argument checks and token counts read `fields`; every other member is the tool's own, read and
			// called through the scope below, and its methods run on the tool itself, so a tool that keeps private state
			// still runs.
			declared = forwardingProxy(own, fields, use => {
				if (this.#heldSettingsRebuild !== held) return use();
				const revision = this.#host.settings.revision;
				if (revision !== checkedRevision) {
					checkedRevision = revision;
					altered = this.#declaresOtherwise(own, fields);
				}
				return altered ? this.#toolCallSettingsScope.run(held.toolSettings, use) : use();
			});
			held.declared.set(own, declared);
			this.#declaredOwners.set(declared, own);
		}
		return declared;
	}

	/**
	 * The settings a tool reads now: inside a call to a tool whose held declaration the change altered, the ones it
	 * was declared under ({@link #declaredAs}); otherwise undefined, for the session's own.
	 */
	get toolCallSettings(): Settings | undefined {
		return this.#toolCallSettingsScope.getStore();
	}

	/**
	 * The settings a call to the tool `name` runs under, for work done on the call outside the tool, such as the
	 * transform of its arguments: while a held settings change keeps the tool declared as sent and alters what it
	 * would declare, the ones it was declared under ({@link #declaredAs}); otherwise undefined, for the session's own.
	 */
	toolCallSettingsFor(name: string): Settings | undefined {
		const held = this.#heldSettingsRebuild;
		const fields = held?.declarations?.tools.get(name);
		const tool = fields && this.#host.agent.state.tools.find(candidate => candidate.name === name);
		if (!held || !fields || !tool) return undefined;
		return this.#declaresOtherwise(this.#declaredOwners.get(tool) ?? tool, fields) ? held.toolSettings : undefined;
	}

	/** Whether `own` declares otherwise under the session's settings than its kept declaration `fields`. */
	#declaresOtherwise(own: AgentTool, fields: ToolDeclarationFields): boolean {
		return this.#toolCallSettingsScope.exit(() => toolDeclaration(own)) !== keptDeclaration(own, fields);
	}

	/**
	 * The settings a request reads where it is shaped beside the system prompt and the tool declarations (the intent
	 * field the agent loop injects, description pruning, the tool-call dialect): under a held settings rebuild, each
	 * setting the change moved reads the value the bound prompt and the kept declarations were sent with
	 * ({@link HeldSettingsRebuild.toolSettings}) until the rebuild; otherwise the session's own.
	 */
	get requestSettings(): Settings {
		return this.#heldSettingsRebuild?.toolSettings ?? this.#host.settings;
	}

	/**
	 * The session's settings with each setting of `values` reading its value there while `applies()`, and the live
	 * one otherwise: a hold's {@link HeldSettingsRebuild.toolSettings} reads each setting the held change moved from
	 * before the change while that hold lasts, and the live one once it ends (a job a call started outlives it).
	 * Writes, listeners, overlays and every other member are the session settings' own.
	 */
	#settingsWith(values: ReadonlyMap<AnySetting, unknown>, applies: () => boolean): Settings {
		const settings = this.#host.settings;
		return forwardingProxy(settings, {
			rawValue: (setting: AnySetting): unknown =>
				applies() && values.has(setting) ? values.get(setting) : settings.rawValue(setting),
			// Values derived from these never reach the session settings' memo.
			get valueCache() {
				return [];
			},
		});
	}

	/** Gives the agent `tools`, each {@link #declaredAs} the agent holds it; nothing when that changes nothing. */
	#setAgentTools(tools: readonly AgentTool[]): void {
		const declared = tools.map(tool => this.#declaredAs(tool));
		if (sameItems(this.#host.agent.state.tools, declared)) return;
		this.#host.agent.setTools(declared);
	}

	/**
	 * Under a held settings rebuild or a kept restored transcript prompt, takes a forced tool-set apply that changes
	 * nothing of its own, such as an extension registering a tool again with the same definition: the same tools in
	 * the same places, each declared as now, and a system prompt that renders the build the base stands in for again.
	 * Only the tools' current implementations are taken; the prompt, the declarations and the withheld change stay.
	 * False when the apply changes something, or when this cannot tell (a tool that could move under or out of
	 * `xd://`).
	 */
	async #takeUnchangedHeldToolSet(toolNames: string[]): Promise<boolean> {
		const names = normalizeToolNames(toolNames);
		const enabled = normalizeToolNames(this.getEnabledToolNames());
		if (names.length !== enabled.length || names.some((name, index) => name !== enabled[index])) return false;
		const declared = this.#host.agent.state.tools.map(tool => this.#declaredOwners.get(tool) ?? tool);
		const mayMove = (tool: AgentTool): boolean =>
			!this.#isPresentationPinned(tool.name) && isMountableUnderXdev(tool);
		if (
			this.#xdev &&
			([...this.#xdev.mountedNames].some(name => this.#isPresentationPinned(name)) || declared.some(mayMove))
		) {
			return false;
		}
		const current = declared.map(tool => this.#toolRegistry.get(tool.name) ?? tool);
		if (current.some((tool, index) => toolDeclaration(tool) !== toolDeclaration(declared[index]))) return false;
		const base = this.#baseSystemPrompt;
		const prepared = await this.#prepareBaseSystemPrompt();
		if (prepared?.systemPrompt !== base || this.#baseSystemPrompt !== base) return false;
		this.#setAgentTools(this.#withCurrentImplementations(declared, current));
		return true;
	}

	/**
	 * `declared`, the agent's tools by their declared owners, each replaced by the registry's entry for it where that
	 * is another tool (`current`, index-aligned, looked up now unless given), wrapped for ACP permission.
	 */
	#withCurrentImplementations(
		declared: readonly AgentTool[],
		current: readonly AgentTool[] = declared.map(tool => this.#toolRegistry.get(tool.name) ?? tool),
	): AgentTool[] {
		return declared.map((tool, index) =>
			current[index] === tool ? tool : this.#wrapToolForAcpPermission(current[index]),
		);
	}

	/** Whether a presentation pins the tool `name` to the top level: the host's pinned tools or the runtime selection. */
	#isPresentationPinned(name: string): boolean {
		return (
			this.#presentationPinnedToolNames?.has(name) === true || this.#runtimeSelectedToolNames?.has(name) === true
		);
	}

	/** The tools of `names` the registry has, each with its name, in the order of `names`. */
	#registeredTools(names: readonly string[]): { name: string; tool: AgentTool }[] {
		return names.flatMap(name => {
			const tool = this.#toolRegistry.get(name);
			return tool ? [{ name, tool }] : [];
		});
	}

	/**
	 * The tools of `selected`, an apply's tool set as the registry gives it, that the apply mounts under `xd://`: with
	 * the `xd://` state on, a built-in `read` among them and a `write` transport (`builtInWriteAvailable`, with `write`
	 * among them or the device-only transport), each one that may live there and that no presentation pins to the top
	 * level ({@link #applyToolSet}).
	 */
	#xdevMountNames(
		selected: readonly { readonly name: string; readonly tool: AgentTool }[],
		builtInWriteAvailable: boolean,
	): Set<string> {
		const xdevReadAvailable = this.#builtInToolNames.has("read") && selected.some(({ name }) => name === "read");
		const xdevWriteAvailable =
			builtInWriteAvailable &&
			(selected.some(({ name }) => name === "write") || this.#deviceOnlyWriteTransportAvailable);
		if (this.#xdev === undefined || !xdevReadAvailable || !xdevWriteAvailable) return new Set();
		return new Set(
			selected.flatMap(({ name, tool }) =>
				!this.#isPresentationPinned(name) && isMountableUnderXdev(tool) ? [name] : [],
			),
		);
	}

	async #applyToolSet(
		toolNames: string[],
		forcePromptRefresh: boolean,
		signal?: AbortSignal,
		isCurrent?: () => boolean,
	): Promise<void> {
		signal?.throwIfAborted();
		toolNames = normalizeToolNames(toolNames);
		let builtInWriteAvailable = this.#builtInToolNames.has("write");
		const fullWriteSelected = toolNames.includes("write") && this.#isPresentationPinned("write");
		if (fullWriteSelected) {
			const writeRegistration = this.#ensureWriteRegistered?.();
			if (writeRegistration) {
				builtInWriteAvailable = (await untilAborted(signal, writeRegistration)) === true;
				if (builtInWriteAvailable) this.#builtInToolNames.add("write");
			}
		}
		const upgradeDeviceOnlyWrite =
			fullWriteSelected &&
			builtInWriteAvailable &&
			this.#isDeviceOnlyWrite?.() === true &&
			this.#setDeviceOnlyWrite !== undefined &&
			this.#setPendingFullWriteDescription !== undefined;
		// Goal mode may have been enabled after session creation, leaving the
		// registry without `goal`. Register it before resolving the selection so
		// `#enterGoalMode`'s `[...tools, "goal"]` request is honored instead of
		// silently dropped (issue #9444).
		if (toolNames.includes("goal") && !this.#toolRegistry.has("goal")) {
			const goalRegistration = this.#ensureGoalRegistered?.();
			if (goalRegistration) await untilAborted(signal, goalRegistration);
		}
		const selectedTools = this.#registeredTools(toolNames);
		const mountNames = this.#xdevMountNames(selectedTools, builtInWriteAvailable);
		const tools: AgentTool[] = [];
		const validToolNames: string[] = [];
		for (const { name, tool } of selectedTools) {
			if (mountNames.has(name)) continue;
			tools.push(this.#wrapToolForAcpPermission(tool));
			validToolNames.push(name);
		}

		const pinnedWrite = this.#isPresentationPinned("write");
		const activeDeferrableTool = tools.some(tool => tool.deferrable === true);
		const transportNeeded = mountNames.size > 0 || activeDeferrableTool || this.#host.planModeEnabled();
		if (transportNeeded && !builtInWriteAvailable) {
			const writeRegistration = this.#ensureWriteRegistered?.();
			builtInWriteAvailable = writeRegistration ? (await untilAborted(signal, writeRegistration)) === true : false;
			if (builtInWriteAvailable) this.#builtInToolNames.add("write");
		}
		if (transportNeeded && builtInWriteAvailable) {
			const write = this.#toolRegistry.get("write");
			if (write && !validToolNames.includes("write")) {
				tools.push(this.#wrapToolForAcpPermission(write));
				validToolNames.push("write");
			}
		} else if (
			!pinnedWrite &&
			(this.#presentationPinnedToolNames !== undefined || this.#runtimeSelectedToolNames !== undefined)
		) {
			const writeNameIndex = validToolNames.indexOf("write");
			if (writeNameIndex >= 0 && this.#builtInToolNames.has("write")) validToolNames.splice(writeNameIndex, 1);
			const writeToolIndex = tools.findIndex(tool => tool.name === "write" && this.#builtInToolNames.has("write"));
			if (writeToolIndex >= 0) tools.splice(writeToolIndex, 1);
		}

		const restrictDeviceOnlyWrite =
			validToolNames.includes("write") &&
			!fullWriteSelected &&
			(this.#presentationPinnedToolNames !== undefined || this.#runtimeSelectedToolNames !== undefined) &&
			builtInWriteAvailable &&
			this.#isDeviceOnlyWrite?.() !== true &&
			this.#setDeviceOnlyWrite !== undefined;
		const restoreDormantDeviceOnlyWrite =
			!validToolNames.includes("write") &&
			this.#deviceOnlyWriteTransportAvailable &&
			this.#isDeviceOnlyWrite?.() !== true &&
			this.#setDeviceOnlyWrite !== undefined;
		const deactivateDeviceOnlyWrite =
			!validToolNames.includes("write") &&
			!this.#deviceOnlyWriteTransportAvailable &&
			this.#isDeviceOnlyWrite?.() === true &&
			this.#setDeviceOnlyWrite !== undefined;
		const previousMounted = new Set(this.#xdev?.mountedNames ?? []);
		const previousActiveToolNames = this.getActiveToolNames();
		const previousEnabledToolNames = this.#enabledToolNames;
		this.#enabledToolNames = new Set([...validToolNames, ...mountNames]);
		this.#setMountedNames(mountNames);
		this.#setActiveToolNames?.(validToolNames);

		let rebuiltSystemPrompt: string[] | undefined;
		let rebuiltSignature: string | undefined;
		let frozenSignature: string | undefined;
		// Trigger of an implicit (non-forced) rebuild, rechecked at commit.
		let implicitRebuildSignature: string | undefined;
		let rebuiltXdevCatalogNames: readonly string[] | undefined;
		let rebuiltSettingsRead: ReadonlyMap<AnySetting, unknown> | undefined;
		let rebuiltAdvisorMemory: AdvisorMemoryBuild | undefined;
		let rebuiltMemoryStamp: MemoryPublicationStamp | undefined;
		let candidateSurface: PromptSurface | undefined;
		// The model the render started on, which the commit records the prompt as rendered for.
		let renderedFor: Model | undefined;
		try {
			if (restrictDeviceOnlyWrite) this.#setDeviceOnlyWrite?.(true);
			if (upgradeDeviceOnlyWrite) this.#setPendingFullWriteDescription?.(true);
			if (this.#rebuildSystemPrompt) {
				// Local alias: closures below cannot observe the field narrowing.
				const rebuildSystemPrompt = this.#rebuildSystemPrompt;
				const mountedSignatureTools = [...mountNames].flatMap(name => {
					const tool = this.#toolRegistry.get(name);
					return tool ? [tool] : [];
				});
				// Derive the candidate surface and run both the signature
				// computation and the awaited render inside its scope: the tool
				// getters read the candidate, so prompt, signature and provider
				// schemas describe the same state. Nothing publishes outside this
				// frame until the commit below.
				const candidate = this.#derivePromptSurface();
				const computeSignature = (surface: PromptSurface): string =>
					this.#promptSurfaceScope.run(surface, () =>
						this.#computeAppliedToolSignature(validToolNames, tools, mountedSignatureTools),
					);
				// Eval-prelude, eval tool-name, model-mention, discovered-agent and
				// per-call model changes alone never trigger a rebuild: they ride
				// their hidden notices. The trigger keeps the committed sets; a
				// rebuild caused by anything else absorbs the live ones.
				const triggerSignature = computeSignature({
					...candidate,
					evalPreludes: this.#promptSurface.evalPreludes,
					sessionAgents: this.#promptSurface.sessionAgents,
					evalToolNames: this.#promptSurface.evalToolNames,
					discoveredAgents: this.#promptSurface.discoveredAgents,
					perCallModels: this.#promptSurface.perCallModels,
				});
				const appliedSignature = this.#promptApplyPlan?.signature ?? this.#lastAppliedToolSignature;
				// A base that stands in for a build of this process's (a held settings rebuild, a kept restored
				// transcript prompt) renders the frozen change too: that build takes it in, so a later rebuild that
				// renders it again changes nothing of its own.
				const freezeImplicitPromptRefresh =
					!forcePromptRefresh &&
					triggerSignature !== appliedSignature &&
					this.#implicitRebuildBinding() === "frozen" &&
					this.#baseStandIn?.base !== this.#baseSystemPrompt;
				if (freezeImplicitPromptRefresh) {
					frozenSignature = triggerSignature;
				} else if (forcePromptRefresh || triggerSignature !== appliedSignature) {
					const signature = computeSignature(candidate);
					renderedFor = this.#host.model();
					const { built, memoryStamp } = await untilAborted(
						signal,
						this.#renderStampedBasePrompt(
							rebuildSystemPrompt,
							{ toolNames: validToolNames, tools: this.#toolRegistry, xdev: this.#xdev },
							candidate,
						),
					);
					rebuiltSystemPrompt = built.systemPrompt;
					if (!forcePromptRefresh) implicitRebuildSignature = triggerSignature;
					rebuiltSignature = signature;
					rebuiltXdevCatalogNames = built.xdevCatalogNames;
					rebuiltSettingsRead = built.settingsRead;
					rebuiltAdvisorMemory = built.advisorMemory;
					rebuiltMemoryStamp = memoryStamp;
					candidateSurface = candidate;
				}
			}
			signal?.throwIfAborted();
		} catch (error) {
			if (restrictDeviceOnlyWrite) this.#setDeviceOnlyWrite?.(false);
			if (upgradeDeviceOnlyWrite) this.#setPendingFullWriteDescription?.(false);
			this.#setMountedNames(previousMounted);
			this.#setActiveToolNames?.(previousActiveToolNames);
			this.#enabledToolNames = previousEnabledToolNames;
			throw error;
		}

		if (this.#host.isDisposed() || isCurrent?.() === false) {
			if (restrictDeviceOnlyWrite) this.#setDeviceOnlyWrite?.(false);
			if (upgradeDeviceOnlyWrite) this.#setPendingFullWriteDescription?.(false);
			this.#setMountedNames(previousMounted);
			this.#setActiveToolNames?.(previousActiveToolNames);
			this.#enabledToolNames = previousEnabledToolNames;
			return;
		}

		try {
			this.#emitXdevMountChange(previousMounted);
			this.#setAgentTools(tools);
			// The first primary model call can capture the prompt while the rebuild
			// awaits; that prompt is bound from then on, so an implicit rebuild ends
			// exactly as if it had frozen up front. Before that call, a resumed
			// transcript binds the prompt it was sent with: only a rebuild that
			// reproduces it commits.
			const commitPrompt: PendingPromptCommit = async disposing => {
				if ((!disposing?.() && this.#host.isDisposed()) || isCurrent?.() === false) return;
				let restoresTranscriptPrompt = false;
				if (rebuiltSystemPrompt && implicitRebuildSignature !== undefined) {
					const binding = this.#implicitRebuildBinding();
					restoresTranscriptPrompt =
						typeof binding === "object" && systemPromptDigest(rebuiltSystemPrompt) === binding.promptDigest;
					if (binding !== "free" && !restoresTranscriptPrompt) {
						const standIn = this.#baseStandIn;
						if (standIn?.base === this.#baseSystemPrompt) {
							// A stand-in keeps this process's newest own build.
							this.#baseStandIn = {
								base: standIn.base,
								build: rebuiltSystemPrompt,
								settingsRead: rebuiltSettingsRead ?? NO_SETTINGS,
							};
						}
						rebuiltSystemPrompt = undefined;
						frozenSignature = implicitRebuildSignature;
					}
				}
				if (rebuiltMemoryStamp && !isPublishedMemoryCurrent(this.#host, rebuiltMemoryStamp)) {
					rebuiltSystemPrompt = undefined;
					this.#host.setAdvisorMemoryPrompt?.(undefined);
				}
				// The render's stamp is set with its prompt.
				if (rebuiltSystemPrompt && rebuiltSignature && rebuiltMemoryStamp) {
					const listing = await this.#readPromptListing(
						systemPromptDigest(rebuiltSystemPrompt),
						"stored prompt post-apply commit",
					);
					if ((!disposing?.() && this.#host.isDisposed()) || isCurrent?.() === false) return;
					// A clear during the read leaves the render's memory stale: it never becomes the base prompt.
					if (!isPublishedMemoryCurrent(this.#host, rebuiltMemoryStamp)) {
						this.#host.setAdvisorMemoryPrompt?.(undefined);
						return;
					}
					const committed = this.#lastAppliedToolSignature !== undefined || this.#basePromptRestored;
					// Replacing the restored transcript prompt drops its inherited cache key unless it restores that prompt.
					if (committed && !restoresTranscriptPrompt) this.#host.clearInheritedProviderPromptCacheKey();
					this.#baseSystemPrompt = this.#committedBase(rebuiltSystemPrompt, rebuiltSettingsRead);
					this.#publishBuild(rebuiltSystemPrompt, rebuiltAdvisorMemory, rebuiltMemoryStamp);
					this.#promptSettingsRead = rebuiltSettingsRead ?? NO_SETTINGS;
					this.#promptUnreadChanges = NO_SETTINGS;
					this.#host.clearMemoryPromotionSnapshot();
					this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
					invalidateToolSchemaMetadata(this.#host.agent.state.tools);
					this.#lastAppliedToolSignature = rebuiltSignature;
					this.#recordBasePromptListing(validToolNames, rebuiltXdevCatalogNames, listing);
					this.#recordPromptModel(renderedFor);
					// Commit the exact rendered surface, not one re-derived from mutable live settings.
					this.#promptSurface = this.#committedSurface(candidateSurface ?? this.#promptSurface);
				} else if (frozenSignature) {
					this.#lastAppliedToolSignature = frozenSignature;
					this.#promptRosterHeld = true;
				}
			};
			if (rebuiltSystemPrompt) this.#deferStoredPromptCommit(rebuiltSystemPrompt);
			const pending = this.#promptApplyPlan;
			if (pending && pending !== this.#applyingPromptPlan) {
				pending.commits.push(commitPrompt);
				pending.signature = rebuiltSignature ?? frozenSignature ?? pending.signature;
			} else {
				await commitPrompt();
			}
			if (restoreDormantDeviceOnlyWrite) {
				this.#setDeviceOnlyWrite?.(true);
			} else if (upgradeDeviceOnlyWrite || deactivateDeviceOnlyWrite) {
				this.#setDeviceOnlyWrite?.(false);
			}
		} finally {
			if (upgradeDeviceOnlyWrite) this.#setPendingFullWriteDescription?.(false);
		}
	}

	/**
	 * Publishes the memory a build read, `stamp`, and the advisor memory block it carried ({@link SystemPromptRebuilder})
	 * once a commit made that build, `systemPrompt`, the base, and tells whether it did: not when the commit kept another
	 * base ({@link #committedBase}). The build's array is what counts, not a change of the base: a render that gives the
	 * base's own array again (a caller's fixed prompt) is published as any other. A stamp a clear made stale since the
	 * render publishes no memory.
	 */
	#publishBuild(
		systemPrompt: string[],
		advisorMemory: AdvisorMemoryBuild | undefined,
		stamp: MemoryPublicationStamp,
	): boolean {
		if (this.#baseSystemPrompt !== systemPrompt) return false;
		const current = isPublishedMemoryCurrent(this.#host, stamp);
		if (current) this.#memoryPublication = stamp;
		if (advisorMemory) this.#host.setAdvisorMemoryPrompt?.(current ? advisorMemory.prompt : undefined);
		return true;
	}

	#setMountedNames(names: Iterable<string>): void {
		const mountedNames = this.#xdev?.mountedNames;
		if (!mountedNames) return;
		mountedNames.clear();
		for (const name of names) mountedNames.add(name);
	}

	/**
	 * Records what a just-committed base prompt lists ({@link #basePromptListing}): `toolNames`, the roster it
	 * rendered, and the devices its catalog renders (`xdevCatalogNames`) with the routed MCP devices. A base whose
	 * bytes the branch stores (one this session's transcript, or the transcript it was copied
	 * from, recorded when a request carried them) lists what that record names, its skills included, whichever build
	 * reproduced them (a `/tan` clone's copy of its parent's prompt, a revived task's stored one, whose first block no
	 * longer matches a fresh render). Ends any roster hold ({@link #recordPromptRoster}).
	 */
	#recordBasePromptListing(
		toolNames: readonly string[],
		xdevCatalogNames: readonly string[] | undefined,
		storedListing: PromptListing | undefined,
	): void {
		this.#basePromptListing = storedListing ?? {
			toolNames: [...toolNames],
			xdevNames: new Set([...(xdevCatalogNames ?? []), ...this.#routedSummaryXdevNames()]),
		};
		this.#recordPromptRoster(this.#basePromptListing.toolNames);
	}

	/** Mounted MCP devices the live route projection lists with their catalog summary. */
	#routedSummaryXdevNames(): ReadonlySet<string> {
		if (!this.#xdev) return new Set();
		const docsPlan = planXdevPromptDocs(
			this.#xdev,
			cfgToolsXdevDocs.get(this.#host.settings),
			cfgToolsXdevInlineDevices.get(this.#host.settings),
		);
		return new Set(
			projectMountedMCPXdevGuidance(collectMountedMCPToolRoutes(listXdevTools(this.#xdev)))
				.mappings.filter(mapping => docsPlan.catalog.has(mapping.name))
				.map(mapping => mapping.name),
		);
	}

	#latestReply(): AgentMessage | undefined {
		const messages = this.#host.agent.state.messages;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			const leftOut = getLeftOutTurns(message);
			if (leftOut?.length && messageAfterLeftOutTurns(messages, index)?.role !== "assistant") {
				for (let turn = leftOut.length - 1; turn >= 0; turn--) {
					const candidate = leftOut[turn];
					if (candidate?.role === "assistant") return candidate;
				}
			}
			if (message?.role === "assistant") return message;
		}
		return undefined;
	}

	/**
	 * Whether the prompt is bound: a prefix-bound model has answered under it, or a primary call in flight on one was
	 * sent with it, whose reply binds it ({@link #holdSettingsRebuild}).
	 */
	get #promptBound(): boolean {
		return this.#host.model()?.thinking?.prefixBinding === true && !this.#promptUnanswered;
	}

	get #holdsSettings(): boolean {
		return this.#promptBound && !isAppendOnlyModel(this.#host.model());
	}

	/**
	 * Whether nothing binds the prompt yet, on any model: the transcript holds no reply, and no primary model call has
	 * captured the prompt ({@link #rebuildUnboundPrompt}).
	 */
	get #promptUnanswered(): boolean {
		return this.#latestReply() === undefined && this.#capturedCall === undefined;
	}

	/**
	 * Whether nothing binds the prompt yet, on any model ({@link #promptUnanswered}): a rebuild in the background that
	 * must not change a prompt a request was built from commits only while this holds.
	 */
	promptUnanswered(): boolean {
		return this.#promptUnanswered;
	}

	/** Digest of the base prompt the current branch's newest reply with provider output was produced under. */
	recordedPromptDigest(): string | undefined {
		return this.#host.sessionManager.readReducer(promptRecordsReducer, undefined).recordedPromptDigest;
	}

	/** Digest of the tool definitions the current branch's newest reply with provider output was produced under. */
	recordedToolsDigest(): string | undefined {
		return this.#host.sessionManager.readReducer(promptRecordsReducer, undefined).recordedToolsDigest;
	}

	/** Digest of the agent's current base prompt, comparable with the digests recorded on the branch. */
	currentPromptDigest(): string {
		const base = this.baseOfSystemPrompt(this.#host.agent.state.systemPrompt);
		const memo = this.#currentPromptDigest;
		if (memo?.base === base) return memo.digest;
		const digest = systemPromptDigest(base);
		this.#currentPromptDigest = { base, digest };
		return digest;
	}

	/**
	 * Called with the prompt a primary model call captures, before the request is
	 * sent. From then on the transcript's signed thinking may be bound to that
	 * prompt, whatever later history edits (`/tree`, fork, recovery) leave as the
	 * newest reply, so the restored transcript is dropped for good. The capture,
	 * with the digest of the tool definitions the call declares, is not recorded
	 * yet: the call may still stop before it is sent; see
	 * {@link bindReplyToCapturedPrompt}. Side requests (`runEphemeralTurn`) do
	 * not count. On a prefix-bound model, what the call declares for each tool
	 * is kept too, for a settings change held on that prompt
	 * ({@link HeldSettingsRebuild.declarations}), a tool taken off the roster
	 * that the request still declares included; a held call declares what the
	 * hold keeps.
	 */
	recordPrimaryModelCall(prompt: string[]): void {
		this.#restoredTranscript = undefined;
		// What the previous request declared, while the conversation continues from it.
		const previous = this.#sentDeclarations;
		const continued = previous?.toolsDigest === this.#boundToolsDigest() ? previous : undefined;
		const promptDigest = systemPromptDigest(this.baseOfSystemPrompt(prompt));
		const toolsDigest = this.#host.toolDefinitionsDigest();
		this.#capturedCall = {
			digests: { prompt: promptDigest, tools: toolsDigest },
			activeTools: this.#host.agent.state.tools,
			model: this.#host.model(),
			dispatched: false,
		};
		if (this.#heldSettingsRebuild) return;
		if (this.#host.model()?.thinking?.prefixBinding !== true) {
			this.#sentDeclarations = undefined;
			return;
		}
		// A provider that keeps a withdrawn tool declared (Anthropic) declares it as it was last sent.
		const stillDeclared = new Set(latestToolDeclaration(this.#host.agent.state.messages)?.declared);
		const tools = new Map([...(continued?.tools ?? [])].filter(([name]) => stillDeclared.has(name)));
		for (const tool of this.#host.agent.state.tools) tools.set(tool.name, toolDeclarationFields(tool));
		this.#sentDeclarations = { promptDigest, toolsDigest, tools };
	}

	/** Marks the captured primary model call as sent by its transport (`DispatchHold.onDispatch`). */
	markPrimaryCallDispatched(): void {
		if (this.#capturedCall) this.#capturedCall.dispatched = true;
	}

	/** Read the draft's declarations and base without changing the session until they are accepted. */
	capturePrimaryModelCall(base: string[], draft: PreparedModelCall): () => void {
		const promptDigest = systemPromptDigest(base);
		const toolsDigest = draft.recountTools();
		let declarations: SentDeclarations | undefined;
		if (draft.model.thinking?.prefixBinding) {
			const previous = this.#sentDeclarations;
			const continued = previous?.toolsDigest === this.#boundToolsDigest() ? previous : undefined;
			const sources = new Map(draft.sourceTools?.map(tool => [tool.name, tool]));
			const tools = new Map<string, ToolDeclarationFields>();
			for (const tool of draft.tools ?? []) {
				const source = sources.get(tool.name);
				const fields = source ? toolDeclarationFields(source) : continued?.tools.get(tool.name);
				tools.set(tool.name, fields ?? toolDeclarationFields(tool));
			}
			declarations = { promptDigest, toolsDigest, tools };
		}
		return () => {
			this.#restoredTranscript = undefined;
			this.#capturedCall = {
				digests: { prompt: promptDigest, tools: toolsDigest },
				recountTools: draft.recountTools,
				dispatched: false,
			};
			if (!this.#heldSettingsRebuild) this.#sentDeclarations = declarations;
		};
	}
	/**
	 * Digest of the tool definitions the conversation's newest request declared, which the next request declares to
	 * read the cache entry it left: the call in flight's, else that of the call the newest reply was produced by, as
	 * this process captured it or the current branch records it.
	 */
	#boundToolsDigest(): string | undefined {
		if (this.#capturedCall) return this.#capturedCall.digests.tools;
		const reply = this.#latestReply();
		return (reply && this.#replyCalls.get(reply)?.tools) ?? this.recordedToolsDigest();
	}

	/**
	 * Called each time a provider turns a fallback on in the session's provider state. Only the strict-tools fallback
	 * changes the digest: the endpoint rejected strict tools, so the call in flight retries sending its tools without
	 * `strict`. The digest of its tool definitions is taken again for the tools it captured, on the model it went to
	 * (a model switch since does not change what it sends), now that the fallback counts in it, and so are the
	 * declarations kept with that digest (what the call declares, what a held rebuild keeps declaring), so its reply
	 * records the definitions the retry sent. A call the fallback does not reach, and any other fallback, keeps its
	 * digest. Gives whether a call in flight now counts other tool definitions.
	 */
	recountCapturedCallTools(): boolean {
		const call = this.#capturedCall;
		if (!call) return false;
		const { digests } = call;
		const recounted =
			"recountTools" in call ? call.recountTools() : this.#host.toolDefinitionsDigest(call.activeTools, call.model);
		if (recounted === digests.tools) return false;
		this.#capturedCall = { ...call, digests: { prompt: digests.prompt, tools: recounted } };
		const sent = this.#sentDeclarations;
		if (sent?.toolsDigest === digests.tools) this.#sentDeclarations = { ...sent, toolsDigest: recounted };
		const held = this.#heldSettingsRebuild;
		const kept = held?.declarations;
		if (held && kept?.toolsDigest === digests.tools) held.declarations = { ...kept, toolsDigest: recounted };
		return true;
	}

	/**
	 * Called synchronously when a primary reply ends. A reply carrying provider
	 * output, or stopped after the request reached the provider (`dispatched`,
	 * not a provider error such as 429 which caches nothing), binds the last
	 * captured call so its prompt blocks and digests are recorded with it. A
	 * call stopped before dispatch (a before-model-call gate, a failed
	 * credential lookup) binds nothing, so earlier replies keep their prompt.
	 */
	bindReplyToCapturedPrompt(reply: AgentMessage): void {
		const call = this.#capturedCall;
		this.#capturedCall = undefined;
		if (call === undefined || reply.role !== "assistant") return;
		const hasOutput = reply.content.some(block => block.type !== "text" || block.text.length > 0);
		if (hasOutput || (call.dispatched && reply.stopReason !== "error")) {
			this.#replyCalls.set(reply, call.digests);
		}
	}

	/**
	 * Called just before a primary reply is appended to the branch: records the
	 * digests of the prompt and the tool definitions it was produced under where
	 * they differ from the branch's, ahead of the reply so every path to the
	 * reply carries them, with the definitions of the tools it declared where
	 * the branch stores none or other ones ({@link #storeSentToolDefinitions}).
	 * An unbound reply (e.g. an empty error turn) records no prompt digest,
	 * but the definitions its request declared are stored all the same: the
	 * agent keeps them as sent, and the live context keeps the reply's
	 * declaration until a retry drops it.
	 * A reply under a prompt that withholds a change (a kept
	 * restored transcript prompt, a held settings rebuild) also records when the
	 * change was made, unless the branch records it already: a branch `/tree`
	 * moved to, or one copied into another session file, then carries it as the
	 * branch the change began on does. A reply under the prompt of a spent hold
	 * ({@link #spentHold}) ends the session's record of it.
	 */
	recordReplyPrompt(reply: AgentMessage): void {
		const call = this.#replyCalls.get(reply);
		if (call === undefined) {
			this.#storeSentToolDefinitions(reply, true);
			return;
		}
		this.recordPromptDigest(call.prompt);
		const toolsChanged = call.tools !== this.recordedToolsDigest();
		this.recordToolsDigest(call.tools);
		this.#storeSentToolDefinitions(reply, toolsChanged);
		this.#settleRestoredPrompt();
		this.#endSpentHold(call.prompt);
		// A reply under another prompt records it, which ends the spent hold's record on this branch.
		this.#spentHold = undefined;
		const restored = this.#restoredPrompt;
		if (restored?.digest === call.prompt) this.#recordWithheldChange(restored);
		const held = this.#heldSettingsRebuild;
		if (held?.digest === call.prompt) this.#recordWithheldChange(held);
	}

	/**
	 * Drops the restored transcript prompt once the base replaced it with the same bytes (this process's own build
	 * reproduced it; one that holds settings keeps its base instead, {@link #committedBase}): it withholds nothing any
	 * more, so a hold the session records on it is spent ({@link #spentHold}).
	 */
	#settleRestoredPrompt(): void {
		const restored = this.#restoredPrompt;
		if (!restored || restored.base === this.#baseSystemPrompt || !sameItems(restored.base, this.#baseSystemPrompt)) {
			return;
		}
		this.#restoredPrompt = undefined;
		if (this.#baseStandIn?.base === restored.base) this.#baseStandIn = undefined;
		if (restored.recorded) this.#spentHold = restored;
	}

	/** Ends the session's record of the spent hold ({@link #spentHold}) when it is on the prompt `digest` names. */
	#endSpentHold(digest: string): void {
		const spent = this.#spentHold;
		if (spent?.digest !== digest) return;
		this.#spentHold = undefined;
		this.#endWithheldChange(spent);
	}

	/**
	 * Records `digest` on the current branch unless it is already the branch's
	 * newest record, and stores the blocks it names (see {@link #storePromptBlocks}).
	 */
	recordPromptDigest(digest: string | undefined): void {
		if (digest === undefined) return;
		if (digest !== this.recordedPromptDigest()) {
			this.#host.sessionManager.appendCustomEntry(SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE, digest);
		}
		this.#storePromptBlocks(digest);
	}

	/** Records `digest` on the current branch unless it is already the branch's newest tool-definitions record. */
	recordToolsDigest(digest: string | undefined): void {
		if (digest === undefined || digest === this.recordedToolsDigest()) return;
		this.#host.sessionManager.appendCustomEntry(TOOL_DEFINITIONS_DIGEST_CUSTOM_TYPE, digest);
	}

	/**
	 * Stores on the current branch, ahead of `reply`, the definition its call sent for each tool its request declared
	 * (`requestControls.tools`) where the branch stores none for the name, or, when the call's tool definitions differ
	 * from those of the branch's newest record (`toolsChanged`), another one. Each definition is stored once per change,
	 * so the entries grow with the changes, not with the requests.
	 */
	#storeSentToolDefinitions(reply: AgentMessage, toolsChanged: boolean): void {
		const declared = reply.role === "assistant" ? reply.requestControls?.tools?.declared : undefined;
		if (!declared?.length) return;
		const stored = this.#storedToolDefinitions();
		if (!toolsChanged && declared.every(name => stored.has(name))) return;
		const sent: Tool[] = [];
		for (const name of declared) {
			const tool = this.#host.agent.sentToolDefinition(name);
			if (tool) sent.push(tool);
		}
		const changed = structuredCloneJSON(declaredTools(sent) ?? []).filter(tool => {
			const previous = stored.get(tool.name);
			return previous === undefined || JSON.stringify(previous) !== JSON.stringify(tool);
		});
		if (changed.length > 0) this.#host.sessionManager.appendCustomEntry(TOOL_DEFINITIONS_CUSTOM_TYPE, changed);
	}

	/** The newest definition the current branch stores for each tool name ({@link TOOL_DEFINITIONS_CUSTOM_TYPE}). */
	#storedToolDefinitions(): ReadonlyMap<string, Tool> {
		return this.#host.sessionManager.readReducer(toolDefinitionsReducer);
	}

	/**
	 * Gives the agent the definitions the current branch stores as ones it sent: a tool the transcript's newest
	 * declaration keeps that this process does not have active (withdrawn before a restart, or an MCP server's not
	 * registered yet) goes out in the bytes the transcript's requests sent it in, not dropped from the declaration.
	 */
	#restoreSentToolDefinitions(): void {
		const stored = this.#storedToolDefinitions();
		if (stored.size > 0) this.#host.agent.restoreSentToolDefinitions([...stored.values()]);
	}

	/**
	 * The skills the base prompt lists, by name, with the description it gives each, in the order it lists them: those
	 * of a prompt whose bytes the branch stores ({@link PromptListing.skills}), else the ones this process's prompt
	 * renders.
	 */
	#basePromptSkills(): ReadonlyMap<string, string> {
		return this.#basePromptListing.skills ?? listedSkillDescriptions(this.#promptSkills);
	}

	/**
	 * Stores the base prompt blocks `digest` names on the current branch, once
	 * per digest, for a resumed process to send again (see
	 * {@link #restoreTranscriptPrompt}), with the operator digests of the
	 * inputs they were built from and the settings their build read
	 * ({@link #promptSettingsRead}; a credential by id only). Only the current
	 * base is at hand: a reply produced under an older one (a forced rebuild
	 * committed while it streamed) leaves its digest without blocks. Nothing
	 * reads them for a model that does not bind its prefix, or when the operator
	 * inputs cannot be compared, so nothing is stored then.
	 */
	#storePromptBlocks(digest: string): void {
		const operatorDigest = this.#operatorPromptDigest;
		if (operatorDigest === undefined || !isPromptRestoringModel(this.#host.model())) return;
		if (this.#storedPromptRecord(digest) !== undefined || digest !== this.currentPromptDigest()) return;
		const stored: StoredSystemPrompt = {
			digest,
			blocks: [...this.baseOfSystemPrompt(this.#host.agent.state.systemPrompt)],
			toolNames: [...this.#basePromptListing.toolNames],
			xdevNames: [...this.#basePromptListing.xdevNames],
			skills: [...this.#basePromptSkills()].map(([name, description]) => ({ name, description })),
			operatorDigest,
			settingsRead: [...this.#promptSettingsRead].map(([setting, value]) => heldSettingRecord(setting, value)),
		};
		if (this.#operatorFrameDigest !== undefined) stored.operatorFrameDigest = this.#operatorFrameDigest;
		this.#host.sessionManager.appendCustomEntry(SYSTEM_PROMPT_CUSTOM_TYPE, stored);
	}

	/** The prompt body only when its entry is resident (or loaded on a full open); never a synchronous pre-cut read. */
	#residentStoredPrompt(digest: string, record = this.#storedPromptRecord(digest)): StoredSystemPrompt | undefined {
		if (!record) return undefined;
		const entry = storedPromptEntries.get(record);
		if (entry) return storedPromptOfEntry(entry);
		const manager = this.#host.sessionManager;
		const held = manager.isHistoryLoaded() ? manager.getEntry(record.id) : undefined;
		return held ? storedPromptOfEntry(held) : undefined;
	}

	async #readPromptListing(digest: string, label: string): Promise<PromptListing | undefined> {
		const record = this.#storedPromptRecord(digest);
		if (!record) return undefined;
		const sessionId = this.#host.sessionManager.getSessionId();
		const key = `${sessionId}:${digest}`;
		const resident = this.#residentStoredPrompt(digest, record);
		const cached = this.#resolvedPromptListings.get(key);
		if (!resident && cached?.id === record.id) return cached.listing;
		const stored = resident ?? (await readStoredPrompt(this.#host.sessionManager, digest, label));
		const listing = stored && storedPromptListing(stored);
		if (this.#host.sessionManager.getSessionId() === sessionId) {
			this.#resolvedPromptListings.set(key, { id: record.id, listing });
		}
		return listing;
	}

	/**
	 * The apply a partial open leaves pending when the transcript's prompt is stored before its cut: whether a rebuild
	 * reproduces it, and what it lists, needs its body, which neither open nor SDK construction reads.
	 */
	#pendingPromptPlan(): PromptApplyPlan | undefined {
		const manager = this.#host.sessionManager;
		const digest = this.#restoredTranscript?.promptDigest;
		if (manager.isHistoryLoaded() || !digest) return undefined;
		const record = this.#storedPromptRecord(digest);
		if (!record || storedPromptEntries.has(record)) return undefined;
		return { sessionId: manager.getSessionId(), restore: this.#restoreInputs(digest), commits: [], restored: false };
	}

	/**
	 * What the resume's prompt restore decides by, captured at open, when that decision needs the stored prompt's body
	 * ({@link #restoreTranscriptPrompt}); undefined when the restore runs at construction without one. The clock, model,
	 * cache liveness, recall, holds and settings are the open's, so a later apply decides as a restore at construction
	 * does.
	 */
	#restoreInputs(digest: string): PromptRestoreInputs | undefined {
		const manager = this.#host.sessionManager;
		const model = this.#host.model();
		if (!isPromptRestoringModel(model)) return undefined;
		if (this.#operatorPromptDigest === undefined || this.#storedPromptOperatorDigest === undefined) return undefined;
		const now = Date.now();
		const hold = this.#recordedHold(digest);
		const cacheLive = this.#host.transcriptPromptCacheLive(digest);
		// The cases in which the restore reads the stored prompt: to send it, or to tell a hold it does not keep.
		const needsBody =
			systemPromptDigest(this.#baseSystemPrompt) === digest
				? cacheLive && hold !== undefined && hold.settings.size > 0
				: cacheLive || (hold !== undefined && !hold.toldInFull && now < hold.since + WITHHELD_CHANGE_MAX_AGE_MS);
		if (!needsBody) return undefined;
		return {
			now,
			model,
			cacheLive,
			recall: this.#host.memoryRecall(),
			recallState: manager.readReducer(recallStateReader, { scope: undefined }, now),
			branch: manager.captureReducerBranch(recallBranchEntry),
			hold,
			settings: new Map(allSettings().map(setting => [setting, setting.get(this.#host.settings)])),
		};
	}

	/** The candidate cache identity is known at open; its body and final keep decision remain unapplied. */
	get pendingTranscriptPromptDigest(): string | undefined {
		return this.#promptApplyPlan?.restore?.cacheLive ? this.#restoredTranscript?.promptDigest : undefined;
	}

	/** A startup rebuild can reproduce an older prompt even when the newest digest itself was not stored. */
	#deferStoredPromptCommit(blocks: readonly string[]): void {
		const manager = this.#host.sessionManager;
		if (this.#promptApplied || this.#promptApplyPlan || manager.isHistoryLoaded()) return;
		const digest = systemPromptDigest(blocks);
		const record = this.#storedPromptRecord(digest);
		if (!record || storedPromptEntries.has(record)) return;
		this.#promptApplyPlan = {
			sessionId: manager.getSessionId(),
			restore: undefined,
			commits: [],
			restored: true,
		};
	}

	/**
	 * Whether the current session still needs prompt application. Synchronous, so a caller that finds none adds
	 * no await; a departing transcript's plan stays untouched until its switch commits. Event delivery and the fork,
	 * branch and `/btw` copy paths check it.
	 */
	get hasPendingPromptApply(): boolean {
		const plan = this.#promptApplyPlan;
		return plan ? plan.sessionId === this.#host.sessionManager.getSessionId() : !this.#promptApplied;
	}

	/**
	 * Applies the restore captured at open and the rebuild commits rendered since, once, before any startup event
	 * handler or an operation that sends or writes the prompt. `label` names that operation in a range read's logs.
	 * Disposal passes `disposing`: it marks the session disposed before it awaits this, and its parked prompt needs the applied state.
	 */
	applyPendingPrompt(label: string, disposing = false): Promise<void> {
		const plan = this.#promptApplyPlan;
		if (!plan) {
			this.#promptApplied = true;
			return Promise.resolve();
		}
		const inMutation = this.#toolRegistryMutationScope.getStore() === true;
		const call = this.#promptApplyCall;
		if (call?.plan === plan && (!inMutation || this.#applyingPromptPlan === plan)) {
			call.disposing ||= disposing;
			return call.promise;
		}
		// An apply queued behind this mutation cannot serve it; apply in place without waiting on that queue.
		const promise = inMutation
			? this.#applyPromptPlan(plan, label, disposing)
			: this.runToolRegistryMutation(() => this.#applyPromptPlan(plan, label, disposing));
		this.#promptApplyCall = { plan, disposing, promise };
		void promise
			.finally(() => {
				if (this.#promptApplyCall?.promise === promise) this.#promptApplyCall = undefined;
			})
			.catch(() => {});
		return promise;
	}

	async #applyPromptPlan(plan: PromptApplyPlan, label: string, disposing: boolean): Promise<void> {
		const isDisposing = () => disposing || (this.#promptApplyCall?.plan === plan && this.#promptApplyCall.disposing);
		if (this.#promptApplyPlan !== plan || (!isDisposing() && this.#host.isDisposed())) return;
		this.#applyingPromptPlan = plan;
		try {
			if (!plan.restored) {
				const digest = this.#restoredTranscript?.promptDigest;
				if (digest && plan.restore) {
					const wasPartial = !this.#host.sessionManager.isHistoryLoaded();
					const stored = await readStoredPrompt(this.#host.sessionManager, digest, label);
					if (this.#promptApplyPlan !== plan) return;
					const record = this.#storedPromptRecord(digest);
					if (record) {
						this.#resolvedPromptListings.set(`${plan.sessionId}:${digest}`, {
							id: record.id,
							listing: stored && storedPromptListing(stored),
						});
					}
					let decline: StoredPromptDeclineReason | undefined;
					try {
						decline = this.#restoreTranscriptPrompt(plan.restore, stored);
					} catch (error) {
						if (!(error instanceof FrozenPromptRecallPastBound)) throw error;
						const recallState = await this.#readOpenRecallState(plan.restore, label);
						if (this.#promptApplyPlan !== plan) return;
						decline = this.#restoreTranscriptPrompt({ ...plan.restore, recallState }, stored);
					}
					if (wasPartial && decline !== undefined) {
						SessionTools.storedPromptRestoreDeclines[decline] =
							(SessionTools.storedPromptRestoreDeclines[decline] ?? 0) + 1;
						logger.info("Stored prompt restore declined after range read", { reason: decline, label });
					}
				}
				plan.restored = true;
			}
			while (plan.commits.length > 0) {
				if (this.#promptApplyPlan !== plan) return;
				await plan.commits[0]!(isDisposing);
				plan.commits.shift();
			}
			if (this.#promptApplyPlan === plan) {
				this.#promptApplyPlan = undefined;
				this.#promptApplied = true;
			}
		} finally {
			if (this.#applyingPromptPlan === plan) this.#applyingPromptPlan = undefined;
		}
	}

	/** Read failure declines this restore, not the stored-prompt range read, whose failure still leaves apply pending. */
	async #readOpenRecallState(inputs: PromptRestoreInputs, label: string): Promise<RecallState | undefined> {
		try {
			return await this.#host.sessionManager.readReducerBranchFallback(
				recallStateReader,
				{ scope: undefined },
				inputs.branch,
				inputs.now,
				pastReducerBound(recallReducer, DEFERRED_PROMPT_RECALL_PAST_BOUND),
				label,
			);
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
			logger.warn("Stored prompt restore recall transcript unavailable", {
				reason: "recall-unreadable",
				label,
				error: error.message,
			});
			return undefined;
		}
	}

	/**
	 * The record of the newest valid prompt the current branch stores for `digest` ({@link promptRecordsReducer}), read
	 * without its prompt, so no record comes back from the store.
	 */
	#storedPromptRecord(digest: string): StoredPromptRecord | undefined {
		const manager = this.#host.sessionManager;
		const record = manager.readReducer(promptRecordsReducer, { record: digest }).storedPromptRecord;
		const resolved = this.#resolvedPromptListings.get(`${manager.getSessionId()}:${digest}`);
		// A full-read integrity answer can establish that the named prompt no longer exists. Do not let stale
		// membership suppress the prompt append that a complete manager would make.
		return resolved && resolved.id === record?.id && resolved.listing === undefined ? undefined : record;
	}

	/**
	 * Records on the current branch that the base prompt `change` names withholds
	 * a change made at its `since`, for a resumed process that restores that
	 * prompt ({@link #recordedHold}), unless the branch records that time
	 * since it last recorded another prompt or ended a hold on this one, and the
	 * settings it holds with the values that prompt was built with
	 * ({@link SYSTEM_PROMPT_HELD_SETTINGS_CUSTOM_TYPE}), each the branch does not
	 * name since then. A change told in full ({@link WithheldChange.toldInFull}) carries that mark in its record. A
	 * spent hold on the same prompt ({@link #spentHold}) is ended first, so the records follow the end. Nothing reads
	 * them when the operator inputs cannot be compared, so nothing is recorded then.
	 */
	#recordWithheldChange(change: WithheldChange & HeldSettings): void {
		if (!this.#writesHoldRecords(change)) return;
		this.#settleRestoredPrompt();
		this.#endSpentHold(change.digest);
		const recorded = this.#host.sessionManager.readReducer(promptHoldWritesReducer, {
			digest: change.digest,
			since: change.since,
			toldInFull: change.toldInFull,
			hold: change.id,
		});
		change.recorded = true;
		const dated = recorded.dated;
		const unnamed = new Map(change.before);
		for (const setting of unnamed.keys()) {
			if (recorded.named.includes(setting.id)) unnamed.delete(setting);
		}
		if (dated && unnamed.size === 0) return;
		if (!dated) {
			const record: SystemPromptHold = change.toldInFull
				? { digest: change.digest, since: change.since, toldInFull: true }
				: { digest: change.digest, since: change.since };
			this.#host.sessionManager.appendCustomEntry(SYSTEM_PROMPT_HOLD_CUSTOM_TYPE, record);
		}
		if (unnamed.size === 0) return;
		const record: SystemPromptHeldSettings = {
			digest: change.digest,
			hold: change.id,
			settings: [...unnamed].map(([setting, value]) => heldSettingRecord(setting, value)),
		};
		this.#host.sessionManager.appendCustomEntry(SYSTEM_PROMPT_HELD_SETTINGS_CUSTOM_TYPE, record);
	}

	/**
	 * Records that the base prompt `change` names withholds nothing any more while it keeps its bytes
	 * ({@link SYSTEM_PROMPT_HOLD_END_CUSTOM_TYPE}): a resumed process that restores that prompt then dates what it
	 * withholds from a later hold record, or from the restore. Only a change the session records is ended.
	 */
	#endWithheldChange(change: WithheldChange): void {
		if (!change.recorded || !this.#writesHoldRecords(change)) return;
		change.recorded = false;
		const record: SystemPromptHoldEnd = { digest: change.digest };
		this.#host.sessionManager.appendCustomEntry(SYSTEM_PROMPT_HOLD_END_CUSTOM_TYPE, record);
	}

	/**
	 * Ends `change` ({@link #endWithheldChange}) when a rebuild left the base prompt with the bytes that withhold it:
	 * the change went out in the tool definitions alone, or nothing of it was left to withhold.
	 */
	#endWithheldChangeIfBaseKept(change: WithheldChange): void {
		if (!this.#host.isDisposed() && systemPromptDigest(this.#baseSystemPrompt) === change.digest) {
			this.#endWithheldChange(change);
		}
	}

	/**
	 * Whether hold records of `change` are written: a resumed process can compare the operator inputs, so it reads
	 * them, and the session is the one whose transcript the prompt withholds the change from.
	 */
	#writesHoldRecords(change: WithheldChange): boolean {
		return this.#operatorPromptDigest !== undefined && change.sessionId === this.#host.sessionManager.getSessionId();
	}

	/**
	 * A change the base prompt `digest` names has withheld from this session's transcript since `since`: not due, on
	 * no branch view yet, `recorded` when the session holds a hold record of it that no end record ended, and
	 * `toldInFull` ({@link WithheldChange.toldInFull}).
	 */
	#withheldChange(digest: string, since: number, recorded: boolean, toldInFull = false): WithheldChange {
		return {
			digest,
			since,
			due: false,
			recorded,
			sessionId: this.#host.sessionManager.getSessionId(),
			toldInFull,
		};
	}

	/**
	 * What the session records of a change the base prompt `digest` names
	 * withholds: when it began, the earliest {@link SYSTEM_PROMPT_HOLD_CUSTOM_TYPE}
	 * record naming it written after the current branch last recorded another
	 * prompt, on any branch, and after the last
	 * {@link SYSTEM_PROMPT_HOLD_END_CUSTOM_TYPE} record naming it, on any branch;
	 * and the settings each {@link SYSTEM_PROMPT_HELD_SETTINGS_CUSTOM_TYPE} record
	 * naming it in that span names, with the holds those records belong to.
	 * Undefined when no hold record is there. Records told in full
	 * ({@link SystemPromptHold.toldInFull}) date the change only where no other
	 * record does: what they withheld was told, so it bounds nothing.
	 * The change was made to the process, not to a branch: `/tree` onto a branch
	 * that holds no record of it, before a restart, leaves it no less old, and a
	 * change that went out on another branch went out of the process.
	 */
	#recordedHold(digest: string): RecordedHold | undefined {
		// Read without the stored prompt, so no prompt record comes back from the store for it.
		return this.#host.sessionManager.readReducer(promptRecordsReducer, { record: digest }).hold;
	}

	/**
	 * Each setting `records` name, with the value the prompt they name was built with; undefined when one cannot be
	 * told to the model: a credential, whose value is never recorded, or a setting this process does not know.
	 */
	#heldSettingValues(records: ReadonlyMap<string, HeldSettingRecord>): Map<AnySetting, unknown> | undefined {
		const values = new Map<AnySetting, unknown>();
		for (const [id, record] of records) {
			const setting = lookupSetting(id);
			if (!setting || setting.isCredential) return undefined;
			values.set(setting, record.value);
		}
		return values;
	}

	/**
	 * Starts a resumed transcript from the prompt its newest reply was sent
	 * with, when the branch stores it, this process built another one from
	 * the same operator inputs, or from the same ones but the appended text
	 * (the frame digest, {@link #builtFromOperatorInputs}), and the next
	 * request reads the transcript's
	 * live cache entry. The rest of a startup build is raced against
	 * deadlines or read from caches another process filled (skill descriptions,
	 * context files, the workspace tree, tools that register late), and a changed
	 * prompt makes a prefix-bound model write the whole cached conversation
	 * again and drop its replayed thinking. What this build would change then
	 * waits, as it does mid-session, on the frozen prompt's notices or a rebuild
	 * that changes the prompt anyway; a rebuild that only renders this process's
	 * own build again (a startup step such as extension skill discovery or a
	 * memory backend refreshing the prompt) keeps the stored one. The stored
	 * prompt keeps nothing but that entry's prefix: with the entry lapsed,
	 * written for another model or retention, or followed by a compaction, the
	 * request writes the whole prompt anyway, so this process's own build goes
	 * out. So it does when the first request declares other tool definitions
	 * than the transcript's last one (they come first in cache order): tools
	 * may still register here, so that request finds the entry unreadable and
	 * releases the stored prompt first ({@link replaceRestoredPromptIfDue}). It
	 * goes out too once the change the stored prompt withholds is
	 * {@link WITHHELD_CHANGE_MAX_AGE_MS} old by the session's record, on
	 * whichever branch ({@link #recordedHold}), a record dated after the
	 * clock counting from now; a restored prompt is released as soon as that or
	 * any other reason to keep it ends ({@link replaceRestoredPromptIfDue}).
	 * A stored prompt for which no setting is held or changed since its build
	 * (the record names the settings that build read, each at its live value)
	 * withholds only what its own build changes in the instruction texts, and
	 * each changed instruction section (of the appended text, a context file,
	 * the skills list, a rules block) reaches the model as an
	 * instruction-section notice at the first request's tail
	 * ({@link missingContextNotices}): the change is told in full
	 * ({@link WithheldChange.toldInFull}), so no age releases it,
	 * and the stored prompt is kept until a lapse, a compaction, a change of
	 * the model or a move to another transcript, a later restart's included
	 * (its hold record carries the mark), through a prompt rebuild that
	 * changes the instruction sections alone too (a skill an extension's
	 * startup `resources_discover` adds, {@link refreshBaseSystemPrompt}), whose
	 * render the notices tell from then on. A setting held, or changed while no
	 * process ran, is told by nothing, so it keeps the five-minute bound.
	 * The settings a held change the session records holds go into the
	 * settings notice ({@link takeSettingsNotice}), each with the value the
	 * stored prompt was built with, so the model learns of a change held
	 * after the transcript's last request too; one it cannot be told of (a
	 * credential, a setting this process does not know) sends this process's
	 * own build instead. When this process's own build is the transcript's
	 * prompt, a hold the session records on it withholds nothing from the
	 * prompt, but the notices of one that holds settings may tell the model
	 * what is no longer so (a setting set back before the restart, a tool
	 * they called refused that runs again): the stored prompt is restored all
	 * the same, so the settings notice puts them right; a hold that holds no
	 * setting, or one on a prompt that is not restored, is spent
	 * ({@link #spentHold}). A stored prompt built from other operator inputs
	 * (a `/tan` clone that declares other tools than its parent) is not
	 * restored: when the session records a hold on it whose time has not
	 * come, this process's own build goes out with that change from the first
	 * request, so the next settings notice tells the model the change is no
	 * longer held ({@link RestoredTranscript.unkeptHold}). Models that do not
	 * bind their prefix keep the fresh build: they rebuild freely mid-session
	 * as well.
	 */
	#restoreTranscriptPrompt(
		inputs?: PromptRestoreInputs,
		stored?: StoredSystemPrompt,
	): StoredPromptDeclineReason | undefined {
		// A model that binds no prefix keeps the fresh build, and append-only requests read their leading items from the
		// branch without replacing the live build.
		if (!isPromptRestoringModel(inputs?.model ?? this.#host.model())) return "non-restoring-model";
		const restored = this.#restoredTranscript;
		const promptDigest = restored?.promptDigest;
		// The operator inputs the stored prompt must have been built from: this process's own, or a `/tan` clone's
		// parent's, whose build the clone's fixed prompt is. A prompt function cannot be compared, so it restores none.
		const operatorDigest = this.#storedPromptOperatorDigest;
		if (!restored || !promptDigest || this.#operatorPromptDigest === undefined || operatorDigest === undefined) {
			return "missing-context";
		}
		if (systemPromptDigest(this.#baseSystemPrompt) !== promptDigest) {
			const decline = this.#restoreStoredPrompt(promptDigest, operatorDigest, inputs?.hold, inputs, stored);
			if (decline === undefined) return undefined;
			const recorded =
				decline === "operator-inputs-changed"
					? inputs
						? inputs.hold
						: this.#recordedHold(promptDigest)
					: undefined;
			// A change told in full held nothing back whose release the settings notice must tell.
			const now = inputs?.now ?? Date.now();
			if (recorded && !recorded.toldInFull && now < recorded.since + WITHHELD_CHANGE_MAX_AGE_MS) {
				this.#restoredTranscript = { ...restored, unkeptHold: true };
			}
			return decline;
		}
		const recorded = inputs ? inputs.hold : this.#recordedHold(promptDigest);
		if (!recorded) return "no-held-settings";
		const decline =
			recorded.settings.size > 0
				? this.#restoreStoredPrompt(promptDigest, operatorDigest, recorded, inputs, stored)
				: "no-held-settings";
		if (decline === undefined) return undefined;
		this.#spentHold = this.#withheldChange(promptDigest, recorded.since, true);
		return decline;
	}

	/**
	 * Whether `stored` was built from operator inputs a resumed process sends it again under: the ones
	 * `operatorDigest` names, or the same ones but the appended text ({@link #storedPromptOperatorFrameDigest}), whose
	 * changed sections the instruction-section notices tell. A record written before the frame digest was stored
	 * matches on `operatorDigest` alone.
	 */
	#builtFromOperatorInputs(stored: StoredSystemPrompt, operatorDigest: string): boolean {
		const frame = this.#storedPromptOperatorFrameDigest;
		return stored.operatorDigest === operatorDigest || (frame !== undefined && stored.operatorFrameDigest === frame);
	}

	/**
	 * Restores the prompt the branch stores for `promptDigest` as the base, in place of this process's own build, when
	 * {@link #restoreTranscriptPrompt} keeps it, and returns a fixed reason if declined. `recorded` is the session's record
	 * of the change it withholds ({@link #recordedHold}), read here when not given. `eval`'s tool names come from the record's
	 * `toolNames` and `xdevNames`, which give the names the transcript's requests listed where the prompt renders the
	 * `xd://` catalog section. A custom system prompt, or one whose render has no such section, records only the
	 * routed MCP devices once a rebuild commits it ({@link #recordBasePromptListing}): the restored names can then
	 * miss a mounted device the transcript's requests listed, so the first request declares other tool definitions
	 * than the transcript's last one and releases the restored prompt ({@link replaceRestoredPromptIfDue}), as before
	 * the names were restored.
	 */
	#restoreStoredPrompt(
		promptDigest: string,
		operatorDigest: string,
		recorded?: RecordedHold,
		inputs?: PromptRestoreInputs,
		stored = this.#residentStoredPrompt(promptDigest),
	): StoredPromptDeclineReason | undefined {
		if (!stored) return "missing-stored-prompt";
		if (!this.#builtFromOperatorInputs(stored, operatorDigest)) return "operator-inputs-changed";
		if (systemPromptDigest(stored.blocks) !== stored.digest) return "stored-blocks-digest-mismatch";
		if (!(inputs?.cacheLive ?? this.#host.transcriptPromptCacheLive(promptDigest))) return "cache-not-live";
		// The stored prompt ends with a recall the conversation does not carry as its block (another backend's, bank's
		// or server's, which the operator digest does not cover): that recall never goes out again, and this process's
		// own build does.
		const lastBlock = stored.blocks.at(-1);
		const recall = inputs ? inputs.recall : this.#host.memoryRecall();
		if (lastBlock !== undefined && (recall?.hidden !== false || recall.text !== lastBlock)) {
			if (inputs && inputs.recallState === undefined) return "recall-unreadable";
			if (this.#storedBlockIsRecall(lastBlock, inputs)) return "recall-mismatch";
		}
		recorded ??= inputs ? inputs.hold : this.#recordedHold(promptDigest);
		const before = recorded ? this.#heldSettingValues(recorded.settings) : new Map<AnySetting, unknown>();
		// The session records a held change of a setting the model cannot be told of: this process's own build goes out.
		if (!before) return "untellable-held-setting";
		// The values a change's notice and records name as the ones the prompt was built with are the stored build's.
		const storedRead = stored.settingsRead && this.#storedSettingsRead(stored.settingsRead);
		// What the stored prompt withholds is told in full when no setting is held or changed since its build: the
		// instruction-section notices tell only the instruction texts. A record that does not name its build's reads
		// cannot show that no setting changed.
		// The settings as the restore decision found them: at open, for an apply that runs later.
		const decidedSettings = inputs?.settings;
		const settingsUnchanged =
			storedRead !== undefined &&
			![...storedRead.keys()].some(
				setting =>
					!settingValuesEqual(
						storedRead.get(setting),
						decidedSettings ? decidedSettings.get(setting) : setting.get(this.#host.settings),
					),
			);
		const toldInFull = before.size === 0 && settingsUnchanged && (recorded?.toldInFull ?? true);
		const restoredPrompt: RestoredPrompt = {
			base: stored.blocks,
			// The earliest the session records, else the restore. Records of a change told in full bound nothing, so a
			// change that is not (a setting changed since) dates from the restore.
			...this.#withheldChange(
				promptDigest,
				recorded && (toldInFull || !recorded.toldInFull) ? recorded.since : (inputs?.now ?? Date.now()),
				recorded !== undefined,
				toldInFull,
			),
			id: crypto.randomUUID(),
			before,
			notices: [],
		};
		// The change the stored prompt would withhold is due already: this process's own build goes out.
		if (withheldChangeDue(restoredPrompt, false, inputs?.now)) return "withheld-change-due";
		this.#baseStandIn = {
			base: stored.blocks,
			build: this.#baseSystemPrompt,
			settingsRead: this.#promptSettingsRead,
		};
		this.#baseSystemPrompt = stored.blocks;
		if (storedRead) this.#promptSettingsRead = storedRead;
		this.#basePromptRestored = true;
		this.#restoredPrompt = restoredPrompt;
		this.#applyAgentSystemPrompt(stored.blocks);
		// The transcript's requests carried the stored roster, devices and skills: a request's roster, mount and skill
		// notices tell what differs now.
		this.#basePromptListing = storedPromptListing(stored);
		// So `eval`'s description lists the tools the record names, as those requests' did: tools that register or turn
		// on later (an extension's `session_start`) leave the tool definitions as the transcript's last request declared
		// them, and a listed one this process lacks is told gone by those notices. Without `xd://` state no device is
		// enabled, and no mount notice could tell one gone.
		this.#promptSurface = {
			...this.#promptSurface,
			evalToolNames: this.#evalBridgeNames([...stored.toolNames, ...(this.#xdev ? stored.xdevNames : [])]),
		};
		invalidateToolSchemaMetadata(this.#host.agent.state.tools);
		return undefined;
	}

	/** Keep the catch at the frozen recall read: no other bound error authorizes this whole-read exception. */
	#storedBlockIsRecall(text: string, inputs?: PromptRestoreInputs): boolean {
		const query = { scope: undefined, texts: [text] };
		if (!inputs) {
			return this.#host.sessionManager.readReducer(recallReducer, query).recorded[0] === true;
		}
		if (!inputs.recallState) return false;
		try {
			return recallReducer.read(inputs.recallState, inputs.now, query).recorded[0] === true;
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError) || !error.pastBound) throw error;
			throw new FrozenPromptRecallPastBound(error.message, { cause: error });
		}
	}

	/**
	 * The settings a stored prompt's build read, `records`, each with the value it read: a credential, whose value is
	 * never stored, with the value this process's own build read, if it read it; a setting this process does not
	 * know is left out.
	 */
	#storedSettingsRead(records: readonly HeldSettingRecord[]): Map<AnySetting, unknown> {
		const own = this.#promptSettingsRead;
		const read = new Map<AnySetting, unknown>();
		for (const record of records) {
			const setting = lookupSetting(record.id);
			if (!setting) continue;
			if (!setting.isCredential) read.set(setting, record.value);
			else if (own.has(setting)) read.set(setting, own.get(setting));
		}
		return read;
	}

	/** {@link #restoredPrompt} while it is the base. */
	#keptRestoredPrompt(): RestoredPrompt | undefined {
		const restored = this.#restoredPrompt;
		return restored?.base === this.#baseSystemPrompt ? restored : undefined;
	}

	/**
	 * The base a rebuild that rendered `built`, which read `settingsRead`, commits: `built`, or the kept restored
	 * transcript prompt when `built` has its bytes while it holds settings. This process's own build then reproduces
	 * the transcript's prompt, which withholds nothing from it any more, but the restored prompt stays kept until it is
	 * released, so the settings notice still puts right what the notices of the change it holds told
	 * ({@link #restoreTranscriptPrompt}); the render is this process's own build from then on
	 * ({@link #recordOwnBuild}).
	 */
	#committedBase(built: string[], settingsRead: ReadonlyMap<AnySetting, unknown> | undefined): string[] {
		const restored = this.#keptRestoredPrompt();
		if (!restored || restored.before.size === 0 || !sameItems(built, restored.base)) return built;
		this.#recordOwnBuild(built, settingsRead);
		return this.#baseSystemPrompt;
	}

	/**
	 * The surface a commit that rendered `candidate` publishes: `candidate`, but while the kept restored transcript
	 * prompt is still the base after the commit, with `eval`'s tool names as committed, the ones its record lists
	 * ({@link #restoreStoredPrompt}). Only a commit of another base takes in this process's; until then a tool-set
	 * change rides the roster and mount notices, as it does mid-session.
	 */
	#committedSurface(candidate: PromptSurface): PromptSurface {
		if (!this.#keptRestoredPrompt()) return candidate;
		return { ...candidate, evalToolNames: this.#promptSurface.evalToolNames };
	}

	/**
	 * Records `build`, which read `settingsRead`, a render of this process's own build that leaves the base its bytes
	 * (it has them, a held roster keeps them, or it differs from the base in told instruction sections alone,
	 * {@link #prepareBaseSystemPrompt}), as the live build the base keeps its bytes in place of
	 * ({@link #liveBuild}), so the instruction texts are told as the render gives them: the build the kept restored
	 * transcript prompt stands in for ({@link #baseStandIn}), or, while no restored transcript prompt is kept or after a
	 * release that kept the stored bytes, the build beside the base ({@link #releasedBuild}), which a render of the base's
	 * own bytes ends.
	 */
	#recordOwnBuild(build: string[], settingsRead: ReadonlyMap<AnySetting, unknown> | undefined): void {
		const base = this.#baseSystemPrompt;
		const restored = this.#keptRestoredPrompt();
		if (restored && this.#baseStandIn?.base === base) {
			this.#baseStandIn = { base, build, settingsRead: settingsRead ?? NO_SETTINGS };
		} else if (!restored || this.#releasedBuild?.base === base) {
			this.#releasedBuild = sameItems(build, base) ? undefined : { base, build };
		}
	}

	/**
	 * Whether the base prompt withholds a change from the model to keep the cached prefix: a settings rebuild is
	 * held ({@link #holdSettingsRebuild}), or the restored transcript prompt is kept ({@link #restoreTranscriptPrompt}).
	 */
	get withholdsPromptChange(): boolean {
		return this.#heldSettingsRebuild !== undefined || this.#keptRestoredPrompt() !== undefined;
	}

	/**
	 * Whether the base keeps bytes for the cached prefix that a lapse of the prompt cache entry gives up (a compaction,
	 * another model included): it withholds a change ({@link withholdsPromptChange}), or it keeps its bytes in place of
	 * this process's own build after a release or a rebuild on a bound prompt ({@link #releasedBuild}). The first
	 * request after such a lapse rebuilds it from the live state ({@link replaceRestoredPromptIfDue}).
	 */
	get keepsStoredPromptBytes(): boolean {
		if (isAppendOnlyModel(this.#host.model())) return false;
		return this.withholdsPromptChange || this.#keepsReleasedBuild();
	}

	/**
	 * While the base withholds a change ({@link withholdsPromptChange}), the base prompt that goes out with it: the
	 * build the base stands in for ({@link #baseStandIn}), which under a held settings rebuild lists the tools and the
	 * skills that rebuild brings ({@link #basePromptListed}), else the base itself (a change only the tool definitions
	 * move with, or a kept restored transcript prompt whose held settings were all set back, which is its own build:
	 * {@link #restoredSettingsSetBack}). Undefined while the base withholds nothing. A copy, so nothing a caller does
	 * to it reaches the session.
	 */
	get withheldPromptBuild(): string[] | undefined {
		if (!this.withholdsPromptChange) return undefined;
		const standIn = this.#baseStandIn;
		const restored = this.#keptRestoredPrompt();
		const built = standIn?.base === this.#baseSystemPrompt && !(restored && this.#restoredSettingsSetBack(restored));
		return [...(built ? standIn.build : this.#baseSystemPrompt)];
	}

	/**
	 * While the base withholds a change of settings from the build that goes out with it ({@link withheldPromptBuild}
	 * differs from the base), the base with each setting the change holds at the value the base was built with: a held
	 * settings rebuild's, else a kept restored transcript prompt's. A session that parks stores it beside that build,
	 * and a cold revive sends the base instead once each of those settings has that value again (a sync set the change
	 * back while the session was parked). Undefined otherwise, and for a change of a credential, whose value is never
	 * recorded. A copy.
	 */
	get withheldSettingsBase(): HeldChangeBase | undefined {
		const build = this.withheldPromptBuild;
		if (!build || sameItems(build, this.#baseSystemPrompt)) return undefined;
		const held = this.#heldSettingsRebuild ?? this.#keptRestoredPrompt();
		if (!held || held.before.size === 0) return undefined;
		const settings: HeldChangeBase["settings"] = [];
		for (const [setting, value] of held.before) {
			if (setting.isCredential) return undefined;
			settings.push(heldSettingRecord(setting, value));
		}
		return { systemPrompt: [...this.#baseSystemPrompt], settings };
	}

	/**
	 * The tools the session has once the change its base withholds goes out: under a held settings rebuild that
	 * reapplies the enabled set, the ones that rebuild enables, each at the top level (`active`) or under `xd://`
	 * (`mounted`) as its apply places it ({@link #basePromptListed}); otherwise the session's own. `enabled` holds
	 * both. A copy of the session that holds no change (a `/tan` clone) starts with them: the tools the build it sends
	 * lists ({@link withheldPromptBuild}).
	 */
	toolSetAfterHold(): { enabled: string[]; active: string[]; mounted: string[] } {
		if (!this.#heldSettingsRebuild?.reconcile) {
			return {
				enabled: this.getEnabledToolNames(),
				active: this.getActiveToolNames(),
				mounted: this.getMountedXdevToolNames(),
			};
		}
		const { toolNames, xdev } = this.#basePromptListed();
		const mounted = [...(xdev?.mountedNames ?? [])];
		return { enabled: [...toolNames, ...mounted], active: toolNames, mounted };
	}

	/** {@link SessionToolsOptions.operatorPromptDigest}: what a `/tan` clone compares a stored prompt against. */
	get operatorPromptDigest(): string | undefined {
		return this.#operatorPromptDigest;
	}

	/** Whether the kept restored transcript prompt is due for release ({@link replaceRestoredPromptIfDue}). */
	#restoredPromptDue(lapsed: boolean): boolean {
		const restored = this.#keptRestoredPrompt();
		return restored !== undefined && withheldChangeDue(restored, lapsed);
	}

	/**
	 * Whether `restored`, the restored transcript prompt, withholds no setting any more: it holds settings, no settings
	 * rebuild is held, and each setting it holds has the value that prompt was built with again (a sync set it back).
	 * The stored prompt is then the build that goes out with it ({@link withheldPromptBuild}), and its release keeps
	 * it ({@link replaceRestoredPromptIfDue}).
	 */
	#restoredSettingsSetBack(restored: RestoredPrompt): boolean {
		if (this.#heldSettingsRebuild || restored.before.size === 0) return false;
		for (const setting of restored.before.keys()) if (this.#readAtOtherValue(restored.before, setting)) return false;
		return true;
	}

	/**
	 * Replaces the kept restored transcript prompt with this process's own build once keeping it buys nothing or the
	 * change it withholds has waited long enough: `lapsed` (the prompt cache entry the next request reads has lapsed
	 * or cannot be read, a compaction's and another model's included, so no cached prefix is left to keep), a move to
	 * another transcript ({@link leaveRestoredTranscript}), or
	 * {@link WITHHELD_CHANGE_MAX_AGE_MS} after the change. The rebuild renders the live settings, so a held settings
	 * rebuild runs with it. A restored prompt whose held settings were all set back ({@link #restoredSettingsSetBack})
	 * withholds no setting any more, only what this process's own build changed since it was stored (the instruction
	 * texts, whose notices tell them): the release keeps its bytes as the base and the change it withheld ends, and
	 * this process's own build stays beside them ({@link #releasedBuild}), which the instruction-section notices tell
	 * the live texts of. At a lapse, whether the release falls at it or came before it, no cached prefix is left to
	 * keep, so such a base takes this process's own build in the same call. A run's `before_agent_start` override
	 * built on the replaced base is rebased onto the new one ({@link #rebaseTurnOverride}).
	 */
	replaceRestoredPromptIfDue(lapsed: boolean): Promise<void> {
		// Nothing runs: no wait behind the registry mutations in flight.
		if (!this.#restoredPromptDue(lapsed) && !(lapsed && this.#keepsReleasedBuild())) return Promise.resolve();
		return this.runToolRegistryMutation(async () => {
			if (this.#host.isDisposed()) return;
			const replaced = this.#baseSystemPrompt;
			try {
				const restored = this.#restoredPrompt;
				if (restored && this.#restoredPromptDue(lapsed)) {
					const standIn = this.#baseStandIn?.base === restored.base ? this.#baseStandIn : undefined;
					const setBack = this.#restoredSettingsSetBack(restored);
					this.#restoredPrompt = undefined;
					if (standIn) this.#baseStandIn = undefined;
					try {
						if (this.#heldSettingsRebuild) {
							await this.#absorbHeldSettingsRebuild();
						} else if (!setBack) {
							const prepared = await this.#prepareBaseSystemPrompt();
							prepared?.commit?.();
						} else if (standIn && !sameItems(standIn.build, restored.base)) {
							// The stored bytes are this process's own build but for what that build changed since they
							// were stored.
							this.#releasedBuild = { base: restored.base, build: standIn.build };
						}
					} catch (error) {
						// Still due: the next request tries again.
						this.#restoredPrompt ??= { ...restored, due: true };
						throw error;
					}
					// This process's own build came out with the stored bytes: they withhold nothing any more.
					this.#endWithheldChangeIfBaseKept(restored);
				}
				if (lapsed && this.#keepsReleasedBuild() && (await this.#prepareBaseSystemPrompt())?.commit?.()) {
					this.#releasedBuild = undefined;
				}
			} finally {
				this.#rebaseTurnOverride(replaced);
			}
		});
	}

	/** Whether the base keeps its bytes in place of this process's own build ({@link #releasedBuild}). */
	#keepsReleasedBuild(): boolean {
		return this.#releasedBuild?.base === this.#baseSystemPrompt;
	}

	/**
	 * The session moved to another transcript (`/new`, `/clear`, a switch to another session). A restored transcript
	 * prompt was kept for the restored transcript's cache entry, which the next request does not read: it stops
	 * standing in for this process's own build, so the rebuild that follows the move commits that build, and is due
	 * at the next request should that rebuild fail. So does a Model line a retry-fallback hop kept for the left
	 * transcript's cache entry ({@link promptModelString}): the rebuild names the model the requests go to. What the left
	 * transcript's last request declared stays with it: the new transcript's record says what its own last request
	 * declared ({@link #transcriptDeclarations}), and a withdrawn tool that declaration keeps goes out as the new
	 * transcript stores it ({@link #restoreSentToolDefinitions}).
	 */
	leaveRestoredTranscript(): void {
		this.#restoredTranscript = undefined;
		this.#promptApplyPlan = undefined;
		this.#promptApplied = this.#host.sessionManager.isHistoryLoaded();
		this.#resolvedPromptListings.clear();
		this.#basePromptRestored = false;
		this.#keptModelLine = undefined;
		// The left transcript's hold records stay as they are in its session file.
		this.#spentHold = undefined;
		this.#sentDeclarations = undefined;
		this.#restoreSentToolDefinitions();
		const restored = this.#restoredPrompt;
		if (!restored) return;
		restored.due = true;
		restored.recorded = false;
		if (this.#baseStandIn?.base === restored.base) this.#baseStandIn = undefined;
	}

	/**
	 * The session's transcript was copied into another session file under a new id, and the conversation goes on in
	 * the copy: a whole-session fork, a fork or branch at an entry, a `/btw` branch, a move off a file another process
	 * writes. A withheld change of the session `fromSessionId` names (a held settings rebuild, the restored transcript
	 * prompt, a spent hold) records itself in the copy from now on, and a recorded one records itself there at once,
	 * since a copy cut at an earlier entry lacks the records written after it. So does the end of one: a copy that
	 * records a hold on the base prompt, which a bound process holds no change for, lacks the end record written after
	 * the copy point, so the hold ends there too ({@link #endWithheldChange}); without it, a process that resumes the
	 * copy dates the change from that hold and sends its own build once it is due. A switch to another session, or
	 * `/new`, copies nothing: the change keeps the session it began in.
	 */
	followTranscriptCopy(fromSessionId: string): void {
		const sessionId = this.#host.sessionManager.getSessionId();
		if (sessionId === fromSessionId) return;
		const pending = this.#promptApplyPlan;
		if (pending?.sessionId === fromSessionId) pending.sessionId = sessionId;
		for (const [key, listing] of this.#resolvedPromptListings) {
			if (key.startsWith(`${fromSessionId}:`)) {
				this.#resolvedPromptListings.delete(key);
				this.#resolvedPromptListings.set(`${sessionId}:${key.slice(fromSessionId.length + 1)}`, listing);
			}
		}
		const changes = [this.#heldSettingsRebuild, this.#restoredPrompt, this.#spentHold];
		for (const change of changes) {
			if (change?.sessionId !== fromSessionId) continue;
			change.sessionId = sessionId;
		}
		const held = this.#heldSettingsRebuild;
		if (held?.sessionId === sessionId) this.#recordWithheldChange(held);
		const restored = this.#keptRestoredPrompt();
		if (restored?.recorded && restored.sessionId === sessionId) this.#recordWithheldChange(restored);
		// A bound process takes in every hold on its base prompt when it restores the transcript, and holds each one it
		// begins until it ends: one it holds nothing for withholds nothing from the base any more.
		if (this.#host.model()?.thinking?.prefixBinding !== true) return;
		const digest = systemPromptDigest(this.#baseSystemPrompt);
		if (changes.some(change => change?.digest === digest)) return;
		const recorded = this.#recordedHold(digest);
		if (recorded) this.#endWithheldChange(this.#withheldChange(digest, recorded.since, true));
	}

	/** Drops retained transcript references when the session is disposed. */
	releaseRestoredTranscript(): void {
		this.#restoredTranscript = undefined;
		this.#promptApplyPlan = undefined;
		this.#promptApplied = true;
		this.#resolvedPromptListings.clear();
		this.appendOnlyPrompt.clear();
	}

	/**
	 * What an implicit prompt rebuild must keep when the model binds signed
	 * thinking to its prompt prefix. `"free"`: the model does not bind, the
	 * transcript holds no reply and no primary model call is in flight, or its
	 * newest reply is one this session was created with whose prompt the
	 * transcript does not record, while no prompt is committed yet: that reply was
	 * not produced under the startup prompt, so the startup build may still take
	 * its place. `"frozen"`: the transcript may be bound to the current prompt, the
	 * one the session was created with included: as for a held settings rebuild
	 * ({@link #promptBound}), a reply produced under it, or a call in flight that
	 * was sent with it (the session's first included), binds it whether or not a
	 * rebuild ever committed one. Otherwise the newest reply is the restored one
	 * and no primary model call has run: a resumed process builds its base prompt
	 * before tools that register late (extension tools, MCP servers), so a rebuild
	 * may commit only when it reproduces the prompt the transcript was sent with.
	 * A transcript restored without a recorded digest, once a prompt is committed,
	 * or switched in later, stays frozen.
	 */
	#implicitRebuildBinding(): "free" | "frozen" | { promptDigest: string } {
		if (!isPromptRestoringModel(this.#host.model()) || this.#promptUnanswered) return "free";
		const latest = this.#latestReply();
		const restored = this.#restoredTranscript;
		// No reply yet: the call in flight binds the prompt it was sent with.
		if (latest === undefined || latest !== restored?.reply) return "frozen";
		if (restored.promptDigest) return { promptDigest: restored.promptDigest };
		return this.#lastAppliedToolSignature !== undefined || this.#basePromptRestored ? "frozen" : "free";
	}

	/**
	 * Records the roster a just-committed base prompt rendered and ends any hold.
	 * Only prefix-bound models hold roster changes, so others skip the copy.
	 */
	#recordPromptRoster(toolNames: readonly string[]): void {
		this.#promptRosterHeld = false;
		if (this.#host.model()?.thinking?.prefixBinding !== true) {
			this.#basePromptRoster = undefined;
			return;
		}
		const tools = new Map(this.#toolRegistry);
		const xdev = this.#xdev;
		this.#basePromptRoster = {
			toolNames: [...toolNames],
			tools,
			xdev: xdev && {
				tools,
				mountedNames: new Set(xdev.mountedNames),
				builtInNames: xdev.builtInNames,
				isActive: xdev.isActive,
			},
		};
	}

	/**
	 * Shows the user a mid-session `xd://` mount change. Non-MCP mount churn
	 * leaves the system prompt and provider cache prefix byte-stable; mounted MCP
	 * route changes additionally rebuild the global route guidance through the
	 * applied-tool signature. The model learns of the change from the mount notice
	 * of the next request whose context does not tell it ({@link #xdevMountNotice}),
	 * never from a steered message: one landing at a run's stop boundary (or while
	 * the session is idle) would force an unsolicited extra assistant turn. Docs +
	 * schema stay one `read xd://<tool>` away; full docs join the system prompt
	 * opportunistically on a rebuild.
	 */
	#emitXdevMountChange(previousMounted: ReadonlySet<string>): void {
		const current = this.#xdev?.mountedNames;
		if (!current || cfgStartupQuiet.get(this.#host.settings) || !cfgToolsXdevNotices.get(this.#host.settings)) {
			return;
		}
		const addedNames = [...current].filter(name => !previousMounted.has(name));
		const removedNames = [...previousMounted].filter(name => !current.has(name));
		if (addedNames.length === 0 && removedNames.length === 0) return;
		const parts: string[] = [];
		if (addedNames.length > 0) parts.push(`mounted ${addedNames.join(", ")}`);
		if (removedNames.length > 0) parts.push(`unmounted ${removedNames.join(", ")}`);
		this.#host.emitNotice("info", `xd://: ${parts.join("; ")}`, "xdev");
	}

	/**
	 * What `systemPrompt`, a request's, tells the model of: the roster and `xd://` devices the base prompt lists
	 * ({@link #basePromptListing}). A turn override that still contains the base its hook was given lists what that
	 * base lists where the base keeps other bytes than this process's live tools would render: the restored transcript
	 * prompt it keeps, the bytes a release kept, or a bound prompt that holds a tool change out
	 * ({@link #promptRosterHeld}), such as the `write` plan-yolo turns on, which the startup listing may already name.
	 * A replacement override otherwise stands in for the session's startup prompt ({@link #startupListing}), and each
	 * change since reaches the model as a notice (issue #7139).
	 */
	#promptListing(systemPrompt: readonly string[], overrideBase?: readonly string[]): PromptListing {
		const override = this.#lastTurnSystemPromptOverride;
		const base = this.#baseSystemPrompt;
		const overridden = overrideBase ?? (systemPrompt === override?.prompt ? override.base : undefined);
		if (systemPrompt !== base && overridden) {
			const containsKeptBase =
				(this.#promptRosterHeld || this.#keptRestoredPrompt() !== undefined || this.#keepsReleasedBuild()) &&
				sameItems(overridden, base) &&
				blockRunIndex(systemPrompt, base) >= 0;
			if (!containsKeptBase) return this.#startupListing;
		}
		return this.#basePromptListing;
	}

	/**
	 * Builds the hidden notice reconciling the top-level tools the model was told of with the live ones: the roster
	 * the request's system prompt lists ({@link #promptListing}), then every roster notice still in `messages`
	 * (the agent's own unless given), applied in order. A roster change a bound prompt keeps out of its bytes, or one
	 * since the stored prompt a resumed process restored, leaves the prompt listing an older roster, and this notice
	 * tells the model the difference; a rebuild that absorbs the change leaves nothing to tell, so a request never
	 * carries both a rebuilt roster and a contradicting notice. Derived from the context, it reaches every request
	 * that lacks it: `/tree` to a branch without the notice and a compaction that summarized it each get it again,
	 * once. It is a short tool-name list, so it is never budgeted or deferred: it ships with the tool list it
	 * describes. A session that does not build its prompt (no `rebuildSystemPrompt`) has no roster it lists, and
	 * the model knows the tools from their definitions alone, so it gets none.
	 */
	takeToolRosterNotice(
		messages: readonly AgentMessage[] = this.#host.agent.state.messages,
		systemPrompt: readonly string[] = this.#host.agent.state.systemPrompt,
		overrideBase?: readonly string[],
	): CustomMessage<ToolRosterNoticeDetails> | undefined {
		if (!this.#rebuildSystemPrompt) return undefined;
		const known = new Set(this.#promptListing(systemPrompt, overrideBase).toolNames);
		for (const message of messages) {
			if (message.role !== "custom" || message.customType !== TOOL_ROSTER_NOTICE_MESSAGE_TYPE) continue;
			applyNameNotice(known, message.details);
		}
		const live = this.getActiveToolNames();
		const liveNames = new Set(live);
		const added = live.filter(name => !known.has(name));
		const removed = [...known].filter(name => !liveNames.has(name));
		if (added.length === 0 && removed.length === 0) return undefined;
		return {
			role: "custom",
			customType: TOOL_ROSTER_NOTICE_MESSAGE_TYPE,
			content: prompt.render(toolRosterNoticePrompt, {
				added: added.length > 0 ? added.join(", ") : undefined,
				removed: removed.length > 0 ? removed.join(", ") : undefined,
			}),
			details: { added, removed },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * The notices derived from the context that a request lacks, given its custom messages `byType`, its
	 * `systemPrompt` and the enabled tool names: {@link #xdevMountNotice} (unless a prompt deferred it, see
	 * {@link takeXdevMountNotice}), {@link takeToolRosterNotice}, the instruction-section notices of each section whose
	 * live text the system prompt and the notices in the context do not give ({@link #instructionSectionNotices}), and
	 * the {@link historyNotices}, each built from the messages of its own kind. The prompt carries them before its
	 * message; a request whose context lost one since (a compaction between tool calls) or that a change since leaves
	 * untold gets it here.
	 */
	missingContextNotices(
		byType: CustomMessagesByType,
		systemPrompt: readonly string[],
		enabledToolNames: readonly string[],
		overrideBase?: readonly string[],
	): AgentMessage[] {
		return [
			this.#xdevMountNoticeDeferred
				? undefined
				: this.#xdevMountNotice(
						customMessagesOf(byType, XDEV_MOUNT_NOTICE_MESSAGE_TYPE),
						systemPrompt,
						overrideBase,
					),
			this.takeToolRosterNotice(
				customMessagesOf(byType, TOOL_ROSTER_NOTICE_MESSAGE_TYPE),
				systemPrompt,
				overrideBase,
			),
			...(isAppendOnlyModel(this.#host.model())
				? []
				: this.#instructionSectionNotices(customMessagesOf(byType, INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE))),
			...this.historyNotices(byType, enabledToolNames, systemPrompt),
		].filter(notice => notice !== undefined);
	}

	/**
	 * This process's live build of the base prompt where the base keeps other bytes in place of it: the build a release,
	 * or a rebuild on a bound prompt, kept the base's bytes in place of ({@link #releasedBuild}); in a `/tan` clone
	 * whose base has the bytes of its parent's, the parent's live build ({@link SessionToolsOptions.livePromptBuild}),
	 * since the clone's fixed prompt is a copy of what the parent sends; while the restored transcript prompt is kept,
	 * the build it stands in for ({@link #baseStandIn}, which a rebuild that renders this process's own build moves to
	 * its render, and one that renders the base's bytes again records, {@link #recordOwnBuild}). Undefined where the
	 * base is this process's own build.
	 */
	#liveBuild(): readonly string[] | undefined {
		const base = this.#baseSystemPrompt;
		const released = this.#releasedBuild;
		if (released?.base === base) return released.build;
		const parent = this.#tanLiveBuild;
		if (parent && parent.promptDigest === this.currentPromptDigest()) return parent.build;
		const standIn = this.#baseStandIn;
		return this.#keptRestoredPrompt() && standIn?.base === base ? standIn.build : undefined;
	}

	/**
	 * This session's live build of its base prompt where the base keeps other bytes in place of it ({@link #liveBuild}),
	 * with the base's digest; undefined where the base is that build. A `/tan` clone gets it beside its fixed prompt, a
	 * copy of what this session sends, and reads its instruction sections' live texts from it. A copy.
	 */
	get livePromptBuild(): LivePromptBuild | undefined {
		const build = this.#liveBuild();
		if (!build || sameItems(build, this.#baseSystemPrompt)) return undefined;
		return { promptDigest: this.currentPromptDigest(), build: [...build] };
	}

	/**
	 * What the live build differs in from the base prompt in its instruction sections ({@link changedSections}), with
	 * the skills this process's prompt renders, read from the base and the build as they are now ({@link #liveBuild})
	 * and read again once either is replaced ({@link #liveSectionsRead}). Undefined where the base is this process's
	 * own build, whose texts are the live ones.
	 */
	#liveSections(): LiveSections | undefined {
		const build = this.#liveBuild();
		if (!build) return undefined;
		const base = this.#baseSystemPrompt;
		const read = this.#liveSectionsRead;
		if (read?.base === base && read.build === build) return read;
		const sections: LiveSections = {
			base,
			build,
			changes: new Map(changedSections(base, build).map(change => [promptSectionKey(change), change])),
			skills: listedSkillDescriptions(this.#promptSkills),
		};
		this.#liveSectionsRead = sections;
		return sections;
	}

	/**
	 * The instruction-section notices a request lacks, given those its context holds (`told`). For each instruction
	 * section (a section of the appended text, a context file, the `<skills>` list, a rules block), the model was last
	 * told its text in the system prompt the request sends, overlaid by the newest notice of that section in the
	 * context, of that prompt's digest (a request leaves out the others, {@link withoutReleasedSectionNotices}). Where
	 * that differs from the section's live text ({@link #liveSections}, else the base's own), one notice gives the live
	 * text (`changed`, `added`, `removed`), or tells the section `reverted` where the live text is the prompt's own;
	 * where it is the same, none. Only that state counts: no release (its bytes kept or not), rebuild, set back,
	 * restart, `/tree` move or `/tan` clone (which reads its parent's live build) leaves a mark the rule reads, and each
	 * request gets the notices its context lacks, at the tail, which keeps the prefix.
	 */
	#instructionSectionNotices(told: readonly AgentMessage[]): CustomMessage<InstructionSectionNoticeDetails>[] {
		const live = this.#liveSections();
		if (!live && told.length === 0) return [];
		const digest = this.currentPromptDigest();
		const changes = live?.changes ?? NO_SECTION_CHANGES;
		const given = toldSections(told, digest);
		const notices: CustomMessage<InstructionSectionNoticeDetails>[] = [];
		for (const [key, change] of changes) {
			const newest = given.get(key);
			if (newest && tellsSectionAsDue(newest.details, change)) continue;
			notices.push(instructionSectionNotice(digest, change, change.change, change.text));
		}
		for (const [key, newest] of given) {
			if (changes.has(key) || tellsSectionAsDue(newest.details, undefined)) continue;
			notices.push(instructionSectionNotice(digest, newest.details, "reverted", undefined));
		}
		return notices;
	}

	/**
	 * The instruction-section notices a side request (`/btw`, handoff, remote compaction) lacks, given the messages in
	 * its snapshot: the same live texts {@link #instructionSectionNotices} tells the main loop when the base keeps
	 * other bytes in place of this process's own build. Empty on append-only models, which carry prompt changes on
	 * their own path ({@link appendOnlyPrompt}).
	 */
	missingInstructionSectionNotices(messages: readonly AgentMessage[]): CustomMessage[] {
		if (isAppendOnlyModel(this.#host.model())) return [];
		const told: CustomMessage[] = [];
		for (const message of messages) {
			if (message.role === "custom" && message.customType === INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE) {
				told.push(message);
			}
		}
		return this.#instructionSectionNotices(told);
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
	 * The skills the model was told of by the base's `<skills>` section as {@link #instructionSectionNotices} reads it:
	 * where a notice of that section is or was due, the list its live text gives (this process's own build's; none once
	 * the section is gone; the prompt's own where the live text is the prompt's again), and since when the context
	 * tells it: the time of the newest such notice among `messages` that tells the section as due, else after every
	 * message there (the notice is due at this request). Undefined when no notice of the section is or was due: the
	 * prompt's own list stands.
	 */
	#toldSkillList(
		messages: readonly AgentMessage[],
	): { skills: ReadonlyMap<string, string>; since: number } | undefined {
		const live = this.#liveSections();
		const key = promptSectionKey(SKILLS_SECTION);
		const change = live?.changes.get(key);
		const newest = toldSections(messages, this.currentPromptDigest()).get(key);
		if (!change && !newest) return undefined;
		let skills: ReadonlyMap<string, string> = this.#basePromptSkills();
		if (live && change) skills = change.change === "removed" ? new Map() : live.skills;
		const current = newest !== undefined && tellsSectionAsDue(newest.details, change);
		return { skills, since: current ? newest.message.timestamp : Number.POSITIVE_INFINITY };
	}

	/**
	 * `messages`, a request's context, without the instruction-section notices of a prompt that is not the base: the
	 * restored transcript prompt they told the sections of was released (at a compaction, a lapse of the cache entry,
	 * a change of the model, a move to another transcript), so the system prompt carries the current texts, and the
	 * request writes the whole prompt anyway, so leaving them out costs no cache write. While that prompt is the base
	 * (kept, or kept as its own build) they stay. The transcript keeps them; `messages` itself is not changed, and is
	 * returned as it is when it holds no such notice.
	 */
	withoutReleasedSectionNotices(messages: AgentMessage[]): AgentMessage[] {
		const model = this.#host.model();
		if (model && isAppendOnlyModel(model)) return this.appendOnlyPrompt.filter(messages, model);
		let digest: string | undefined;
		let sent: AgentMessage[] | undefined;
		for (let index = 0; index < messages.length; index++) {
			const message = messages[index];
			if (message.role === "custom" && message.customType === INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE) {
				digest ??= this.currentPromptDigest();
				if (instructionSectionNoticeDetails(message)?.digest !== digest) {
					sent ??= messages.slice(0, index);
					continue;
				}
			}
			sent?.push(message);
		}
		return sent ?? messages;
	}

	/**
	 * The notices of what changed since the prompt the model holds in the eval preludes
	 * ({@link takeEvalPreludeNotice}), the session's and the discovered agents ({@link takeSessionAgentNotice},
	 * {@link takeTaskAgentNotice}), the per-call models ({@link takePerCallModelNotice}), the skills
	 * ({@link takeSkillNotice}) and a held settings change ({@link takeSettingsNotice}), each built from the messages
	 * of its own kind in `byType` (the agent's context unless given), the enabled tool names, and the request's
	 * `systemPrompt`.
	 */
	historyNotices(
		byType: CustomMessagesByType = customMessagesByType(this.#host.agent.state.messages),
		enabledToolNames: readonly string[] = this.getEnabledToolNames(),
		systemPrompt: readonly string[] = this.#host.agent.state.systemPrompt,
	): AgentMessage[] {
		return [
			this.takeEvalPreludeNotice(customMessagesOf(byType, EVAL_PRELUDE_NOTICE_MESSAGE_TYPE)),
			this.takeSessionAgentNotice(customMessagesOf(byType, SESSION_AGENT_NOTICE_TYPE)),
			this.takeTaskAgentNotice(customMessagesOf(byType, TASK_AGENT_NOTICE_MESSAGE_TYPE), enabledToolNames),
			this.takePerCallModelNotice(customMessagesOf(byType, PER_CALL_MODEL_NOTICE_MESSAGE_TYPE), enabledToolNames),
			this.takeSkillNotice(
				customMessagesOf(byType, SKILL_NOTICE_MESSAGE_TYPE),
				enabledToolNames,
				customMessagesOf(byType, INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE),
			),
			this.takeSettingsNotice(
				customMessagesOf(byType, SETTINGS_NOTICE_MESSAGE_TYPE),
				customMessagesOf(byType, XDEV_MOUNT_NOTICE_MESSAGE_TYPE),
				systemPrompt,
			),
		].filter(notice => notice !== undefined);
	}

	/**
	 * Builds the hidden notice reconciling the eval preludes the model knows with
	 * the live set. Delivered with the next user prompt instead of rebuilding the
	 * system prompt, so a mid-session toggle (`/computer on`) keeps the provider
	 * cache prefix intact.
	 *
	 * Known preludes are the committed base snapshot, then every prelude notice
	 * still in context (`messages`, the agent's own unless given), applied in order.
	 * Deriving this from the transcript rather than tracked state stays truthful
	 * across base rebuilds (which absorb the live set), compaction (which drops old
	 * notices), and resume.
	 */
	takeEvalPreludeNotice(
		messages: readonly AgentMessage[] = this.#host.agent.state.messages,
	): CustomMessage<EvalPreludeNoticeDetails> | undefined {
		const known = new Set(this.#promptSurface.evalPreludes.map(definition => definition.name));
		for (const message of messages) {
			if (message.role !== "custom" || message.customType !== EVAL_PRELUDE_NOTICE_MESSAGE_TYPE) continue;
			const details = message.details;
			if (!isRecord(details) || !Array.isArray(details.added) || !Array.isArray(details.removed)) continue;
			for (const name of details.added) if (typeof name === "string") known.add(name);
			for (const name of details.removed) if (typeof name === "string") known.delete(name);
		}
		const live = this.#host.evalPreludes();
		const liveNames = new Set(live.map(definition => definition.name));
		const added = live.filter(definition => !known.has(definition.name));
		const removed = [...known].filter(name => !liveNames.has(name));
		if (added.length === 0 && removed.length === 0) return undefined;
		// Topic docs are served through `read`; sessions without it get them inline,
		// matching the eval description's `inlineTopics` fallback.
		const canRead = this.getActiveToolNames().includes("read");
		return {
			role: "custom",
			customType: EVAL_PRELUDE_NOTICE_MESSAGE_TYPE,
			content: prompt.render(evalPreludeNoticePrompt, {
				added: added.map(definition => ({ name: definition.name, summary: evalPreludeSummary(definition) })),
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
	 * Builds the hidden notice reconciling the user-tagged model agents the task
	 * description advertises with the live set. Delivered with the next user
	 * prompt instead of rewriting the task description, so tagging a model
	 * mid-session keeps the provider cache prefix intact.
	 *
	 * Known agents are the committed base snapshot, then every agent notice still
	 * in context, applied in order ({@link #agentRosterNotice}) — mirroring {@link takeEvalPreludeNotice}.
	 */
	takeSessionAgentNotice(
		messages: readonly AgentMessage[] = this.#host.agent.state.messages,
	): CustomMessage<AgentNoticeDetails> | undefined {
		return this.#agentRosterNotice(
			SESSION_AGENT_NOTICE_TYPE,
			sessionAgentNoticePrompt,
			this.#promptSurface.sessionAgents,
			this.#host.sessionAgents(),
			messages,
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
		if (!enabledToolNames.includes("task")) return undefined;
		const committed = this.#promptSurface.discoveredAgents;
		const live = publishedAgentDiscovery(this.#host.sessionManager.getCwd(), this.#host.effectiveExtensionRoots());
		// Without a committed scan the description lists the latest one itself.
		if (!committed || !live) return undefined;
		return this.#agentRosterNotice(TASK_AGENT_NOTICE_MESSAGE_TYPE, taskAgentNoticePrompt, committed, live, messages);
	}

	/**
	 * The hidden `customType` notice of what `live` changes in the agents the model knows: `committed`, then what
	 * every `customType` notice in `messages` listed and withdrew, in order. Both sides keep only the agents the
	 * session may spawn now ({@link spawnableAgents}), as the task description lists them and as a call of the `task`
	 * tool reads its settings (a held change that alters the description keeps the earlier ones,
	 * {@link toolCallSettingsFor}), so an agent the settings disable is never announced. An agent whose description
	 * changed is listed again with the new one, since the model picks agents by it. `template` renders the notice.
	 */
	#agentRosterNotice(
		customType: string,
		template: string,
		committed: readonly AgentDefinition[],
		live: readonly AgentDefinition[],
		messages: readonly AgentMessage[],
	): CustomMessage<AgentNoticeDetails> | undefined {
		const disabledAgents = cfgTaskDisabledAgents.get(this.#callSettings().of("task"));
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
		const { added, updated, removed } = listingDelta(known, spawnableAgents(live, disabledAgents, policy));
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
	 * A session with no task or eval tool that lists them gets none. The approvals
	 * are read as a call of the tool reads them: under the settings its
	 * description was written for while a held change alters it
	 * ({@link toolCallSettingsFor}).
	 */
	takePerCallModelNotice(
		messages: readonly AgentMessage[] = this.#host.agent.state.messages,
		enabledToolNames: readonly string[] = this.getEnabledToolNames(),
	): CustomMessage<PerCallModelAdvertisement> | undefined {
		const callSettings = this.#callSettings();
		let known = this.#promptSurface.perCallModels;
		// Without a committed snapshot the descriptions list the live approvals themselves.
		if (!known || !this.#perCallModelsAdvertised(enabledToolNames, callSettings.of)) return undefined;
		for (const message of messages) {
			if (message.role !== "custom" || message.customType !== PER_CALL_MODEL_NOTICE_MESSAGE_TYPE) continue;
			if (isPerCallModelAdvertisement(message.details)) known = message.details;
		}
		const settings = callSettings.held("task") ?? callSettings.of("eval");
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
	 * The settings calls to each tool read, each tool's resolved once for the caller (under a hold, resolving one reads
	 * the tool's declaration): `held`, the ones a held settings change keeps the tool declared under
	 * ({@link toolCallSettingsFor}); `of`, those or the session's own.
	 */
	#callSettings(): { held: (tool: string) => Settings | undefined; of: (tool: string) => Settings } {
		const resolved = new Map<string, Settings | undefined>();
		const held = (tool: string): Settings | undefined => {
			if (!resolved.has(tool)) resolved.set(tool, this.toolCallSettingsFor(tool));
			return resolved.get(tool);
		};
		return { held, of: tool => held(tool) ?? this.#host.settings };
	}

	/**
	 * Builds the hidden notice of skills the live registry has gained, changed or lost since the system
	 * prompt and the notices still in context listed them: the skills a prompt whose bytes the branch stores lists
	 * ({@link PromptListing.skills}), else the ones this process's prompt renders. Where the base's `<skills>` section
	 * is or was due an instruction-section notice by the rule those notices follow ({@link #toldSkillList}: the
	 * section's live text differs from the prompt's, or a notice of it in `sectionNotices`, the agent's context unless
	 * given, gave it a text), whether a restored prompt is kept or released, the list the section's live text gives
	 * stands in for the prompt's, and only the skill notices after the newest section notice that tells it count: the
	 * section notice tells that change, and this notice none of it. A changed description is announced again because
	 * the model routes on it. Gated like the prompt's skill list: `skillful` on and an enabled tool, top-level or
	 * `xd://`-mounted, that reads `skill://`.
	 */
	takeSkillNotice(
		messages: readonly AgentMessage[] = this.#host.agent.state.messages,
		enabledToolNames: readonly string[] = this.getEnabledToolNames(),
		sectionNotices: readonly AgentMessage[] = messages,
	): CustomMessage<SkillNoticeDetails> | undefined {
		if (isAppendOnlyModel(this.#host.model())) return undefined;
		if (!this.#listsSkills(enabledToolNames)) return undefined;
		const told = this.#toldSkillList(sectionNotices);
		const known = new Map(told?.skills ?? this.#basePromptSkills());
		for (const message of messages) {
			if (message.role !== "custom" || message.customType !== SKILL_NOTICE_MESSAGE_TYPE) continue;
			if (told && message.timestamp < told.since) continue;
			const details = message.details;
			if (!isRecord(details) || !Array.isArray(details.announced) || !Array.isArray(details.removed)) continue;
			for (const entry of details.announced) {
				if (isListedSkill(entry)) known.set(entry.name, entry.description);
			}
			for (const name of details.removed) if (typeof name === "string") known.delete(name);
		}
		const { added, updated, removed } = listingDelta(known, listedSkills(this.#skills));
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

	/**
	 * Previews, for a prompt's pre-prompt context maintenance, the hidden `xd://` mount notice its request needs: the
	 * only hidden notice that can carry substantial inline docs (up to XDEV_DOCS_TOTAL_BUDGET).
	 */
	peekXdevMountNotice(): XdevMountNoticePreview {
		this.#xdevMountNoticeDeferred = false;
		const history = this.#host.agent.state.messages;
		const notice = this.#xdevMountNotice(history, this.#host.agent.state.systemPrompt);
		return { notice, contentKey: this.#xdevNoticeContentKey(notice), history };
	}

	/**
	 * The mount notice a prompt's request carries once its pre-prompt maintenance ran with `preview` in its estimate.
	 * A hidden base rebuild can leave it byte-identical: the exact content was budgeted, so it goes out. Maintenance
	 * that replaced the history (a compaction) made room for what the context it left lacks.
	 * If only previewed removals remain, they still fit. Defer other changes, including new or changed device docs,
	 * until the next prompt budgets them.
	 */
	takeXdevMountNotice(preview: XdevMountNoticePreview): CustomMessage<XdevMountNoticeDetails> | undefined {
		const history = this.#host.agent.state.messages;
		const notice = this.#xdevMountNotice(history, this.#host.agent.state.systemPrompt);
		if (history !== preview.history || this.#xdevNoticeContentKey(notice) === preview.contentKey) {
			return notice;
		}
		const estimatedRemovals = preview.notice?.details?.removed;
		const details = notice?.details;
		if (
			details &&
			details.added.length === 0 &&
			estimatedRemovals &&
			details.removed.every(name => estimatedRemovals.includes(name))
		) {
			return notice;
		}
		this.#xdevMountNoticeDeferred = true;
		return undefined;
	}

	/** Stable fingerprint of a mount notice's rendered text, ignoring its timestamp. */
	#xdevNoticeContentKey(notice: CustomMessage<XdevMountNoticeDetails> | undefined): string {
		if (!notice) return "";
		const { content } = notice;
		if (typeof content === "string") return content;
		return content.map(part => (part.type === "text" ? part.text : "")).join("\u0000");
	}

	/**
	 * The `xd://` devices the model was told of in a request: the devices its `systemPrompt` lists
	 * ({@link #promptListing}), then every mount notice in its `messages`, applied in order.
	 */
	#toldXdevNames(
		messages: readonly AgentMessage[],
		systemPrompt: readonly string[],
		overrideBase?: readonly string[],
	): Set<string> {
		const known = new Set(this.#promptListing(systemPrompt, overrideBase).xdevNames);
		for (const message of messages) {
			if (message.role !== "custom" || message.customType !== XDEV_MOUNT_NOTICE_MESSAGE_TYPE) continue;
			if (applyNameNotice(known, message.details)) continue;
			// A notice an older release saved without structured details: replay what its text lists.
			for (const [section, name] of legacyMountNoticeLines(message)) {
				if (section === "added") known.add(name);
				else known.delete(name);
			}
		}
		return known;
	}

	/**
	 * The `xd://` devices a request about to go out lists, given the mount notices in its context and its
	 * `systemPrompt`: the mounted devices, which its mount notice reconciles the model's list with, or while a prompt
	 * put that notice off ({@link takeXdevMountNotice}), the ones the prompt and those notices told
	 * ({@link #toldXdevNames}).
	 */
	#nextRequestXdevNames(xdevNotices: readonly AgentMessage[], systemPrompt: readonly string[]): ReadonlySet<string> {
		const xdev = this.#xdev;
		if (!xdev) return new Set();
		return this.#xdevMountNoticeDeferred ? this.#toldXdevNames(xdevNotices, systemPrompt) : xdev.mountedNames;
	}

	/**
	 * Where a request lists `name` for the model to call: `"tools"` when its tool list declares it, `"devices"` when its
	 * `xd://` listing, `xdevNames`, names it; undefined when neither does.
	 */
	#requestListing(name: string, xdevNames: ReadonlySet<string>): "tools" | "devices" | undefined {
		if (this.#host.agent.state.tools.some(tool => tool.name === name)) return "tools";
		return xdevNames.has(name) ? "devices" : undefined;
	}

	/**
	 * Builds the hidden notice reconciling the `xd://` devices the model was told of with the mounted ones: the
	 * devices the request's system prompt lists ({@link #promptListing}), then every mount notice still in `messages`,
	 * applied in order ({@link #toldXdevNames}). A device the base prompt lists in its catalog, or in a route line with
	 * its catalog summary (deferred MCP discovery mounts devices whose routes a rebuild renders), needs no notice line;
	 * one the bounded route projection omits, one whose docs the prompt inlines (its route line has no summary; the
	 * notice delivers them) and one mounted after a bound base was committed each get one. Only a net change is
	 * announced: a device a resume or host reconnect mounts again that the context already announced, and an unmount
	 * of a device the model was never told of, add nothing, keeping the provider prompt cache prefix byte-stable across
	 * resumes. Derived from the context, it reaches every request that lacks it: `/tree` to a branch without the
	 * notice, a replaced transcript (`/new`) and a compaction that summarized it each get it again.
	 */
	#xdevMountNotice(
		messages: readonly AgentMessage[],
		systemPrompt: readonly string[],
		overrideBase?: readonly string[],
	): CustomMessage<XdevMountNoticeDetails> | undefined {
		const xdev = this.#xdev;
		if (!xdev) return undefined;
		const known = this.#toldXdevNames(messages, systemPrompt, overrideBase);
		const mounted = xdev.mountedNames;
		const addedNames = [...mounted].filter(name => !known.has(name));
		const removedNames = [...known].filter(name => !mounted.has(name));
		if (addedNames.length === 0 && removedNames.length === 0) return undefined;
		const summaries = new Map(xdevEntries(xdev).map(entry => [entry.name, entry.summary]));
		const added = addedNames.map(name => ({ name, summary: summaries.get(name) ?? "" }));
		const removed = removedNames.map(name => ({ name }));
		const docs = xdevDocsFor(
			xdev,
			new Set(addedNames),
			cfgToolsXdevDocs.get(this.#host.settings),
			cfgToolsXdevInlineDevices.get(this.#host.settings),
		);
		return {
			role: "custom",
			customType: XDEV_MOUNT_NOTICE_MESSAGE_TYPE,
			content: prompt.render(xdevMountNoticePrompt, { added, removed, docs }),
			details: { added: addedNames, removed: removedNames },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/** Reruns skill discovery with the given extension-contributed directories and refreshes prompt metadata. */
	async #applyDiscoveredSkills(extensionDirectories: string[] | undefined): Promise<void> {
		const skillsSettings = cfgSkills.get(this.#host.settings);
		const discovered = await loadSkills({
			...skillsSettings,
			cwd: this.#host.sessionManager.getCwd(),
			disabledExtensions: cfgDisabledExtensions.get(this.#host.settings),
			extensionRoots: this.#host.effectiveExtensionRoots(),
			extensionDirectories,
		});
		this.#skills = discovered.skills;
		this.#skillWarnings = discovered.warnings;
		this.#skillsSettings = skillsSettings;

		if (this.#host.agentKind() === "main") {
			setActiveSkills(this.#skills);
		}
	}

	/**
	 * Scans extension-contributed directories and appends non-colliding
	 * skills to an already-fixed snapshot (a subagent's inherited baseline)
	 * instead of discarding it for a full rescan. A name already present in
	 * the snapshot wins — it was already curated by the parent. Honors the
	 * same disablement gates as the full-rescan path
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
	 * Rediscovers reloadable skills and rebuilds the system prompt's skill list.
	 *
	 * With `rediscover` (`/reload-plugins`, a plugin toggle, and every
	 * `refreshSkillsAndCommands`: cwd change, extension-source edit), mirrors the startup
	 * contract: the `resources_discover` event (reason `"reload"`) always fires
	 * when a runner exists, even for a fixed skill snapshot, so non-skill side
	 * effects still run on reload; only the skill rescan is skipped for those
	 * sessions. A plain rescan (`manage_skill`, `/skills install`/`update`) reuses the
	 * directories the last discovery round returned instead of re-running every
	 * extension's reload handler (PR #9379 review). A settings reload rediscovers: with its
	 * `settingsChange` on a bound prompt only the registry follows now; the prompt's list waits
	 * for the held rebuild ({@link #holdSettingsRebuild}) and {@link takeSkillNotice} tells the model,
	 * unless the rediscovery moves nothing the next rebuild lists ({@link #applySkillsToPrompt}).
	 */
	refreshSkills(options?: RefreshSkillsOptions): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			// The skills the registry listed before this rediscovery: one that finds them again moves nothing.
			const listedBefore = listedSkillDescriptions(this.#skills);
			resetCapabilities();
			const runner = this.#host.extensionRunner();
			if (!options?.rediscover || !runner) {
				if (this.#skillsReloadable) await this.#applyDiscoveredSkills(this.#extensionSkillDirectories);
				this.#promptSkills = this.#skills;
				await this.refreshBaseSystemPrompt();
				this.#host.notifyCommandMetadataChanged();
				return;
			}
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
					await this.#applyDiscoveredSkills(extensionDirectories);
				} else if (this.#mergeDiscoveredSkillPaths) {
					// A subagent's inherited snapshot is fixed for perf, not frozen:
					// mirror `discoverStartupSkillPaths` so `/reload-plugins` in a task,
					// eval, or vibe child still folds new or changed extension skill
					// directories into the snapshot instead of silently discarding them.
					// An EMPTY result reconciles too — previously contributed skills
					// whose directory is no longer returned must drop back out.
					await this.#mergeDiscoveredSkillDirectories(extensionDirectories);
				}
				await this.#applySkillsToPrompt(options?.settingsChange, listedBefore);
				this.#host.notifyCommandMetadataChanged();
			});
		});
	}

	/**
	 * Whether the registry lists other skills than `known` names, or gives one another description: the skills the
	 * base prompt lists unless given.
	 */
	#skillListMoved(known: ReadonlyMap<string, string> = this.#basePromptSkills()): boolean {
		const { added, updated, removed } = listingDelta(known, listedSkills(this.#skills));
		return added.length > 0 || updated.length > 0 || removed.length > 0;
	}

	/**
	 * Whether a prompt built for `enabledToolNames` lists skills, and the skill notice reconciles the list: `skillful`
	 * on and one of those tools, top-level or `xd://`-mounted, that reads `skill://`.
	 */
	#listsSkills(enabledToolNames: Iterable<string>): boolean {
		if (cfgSkillful.get(this.#host.settings) !== true) return false;
		for (const name of enabledToolNames) if (toolReadsSkillUris(this.getToolByName(name))) return true;
		return false;
	}

	/**
	 * Puts the rediscovered skills in the prompt's list and rebuilds it, or, for a settings change on a
	 * bound prompt, leaves the list to the held rebuild ({@link #holdSettingsRebuild}). The change is held only when
	 * its rediscovery moves the skills the next rebuild lists:
	 * - a prompt that lists no skills ({@link #listsSkills}: `skillful` off, or no tool that reads `skill://`) moves
	 *   with no skill, and one that lists the registry's skills, each with the description it gives, has nothing to
	 *   take: either holds nothing and rebuilds nothing, and the session's own builds take the registry's list from
	 *   then on (a kept restored transcript prompt's among them);
	 * - a rediscovery that finds the skills the registry listed before it (`listedBefore`) moves nothing either,
	 *   though the registry lists other skills than the prompt: a change held earlier brings them with its rebuild
	 *   already, or a skill a tool wrote since waits for a rebuild of its own ({@link reloadSkills}). The prompt's list
	 *   stays as it is.
	 *
	 * The change itself is held only where it moves the prompt or a declaration ({@link holdToolDeclarationChange}).
	 */
	async #applySkillsToPrompt(
		settingsChange: readonly SettingChange[] | undefined,
		listedBefore: ReadonlyMap<string, string>,
	): Promise<void> {
		if (settingsChange && this.#promptApplyPlan) {
			await this.applyPendingPrompt("stored prompt settings-change skills hold");
		}
		if (settingsChange && this.#holdsSettings) {
			const listed = this.#listsSkills(this.#enabledAfterHold(this.#heldSettingsRebuild));
			if (!listed || !this.#skillListMoved()) {
				this.#promptSkills = this.#skills;
				return;
			}
			if (!this.#skillListMoved(listedBefore)) return;
		}
		const held = this.#holdSettingsRebuild(settingsChange);
		if (held) {
			held.skills = true;
			await this.#recordHeldSettingsBuild();
			return;
		}
		this.#promptSkills = this.#skills;
		await this.refreshBaseSystemPrompt();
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
	async discoverStartupSkillPaths(): Promise<void> {
		const runner = this.#host.extensionRunner();
		if (!runner) return;
		const discoveredResources = await runner.emitResourcesDiscover(this.#host.sessionManager.getCwd(), "startup");
		const extensionDirectories = discoveredResources.skillPaths.map(entry => entry.path);
		this.#extensionSkillDirectories = extensionDirectories;
		if (extensionDirectories.length === 0) return;
		if (this.#skillsReloadable) {
			resetCapabilities();
			await this.#applyDiscoveredSkills(extensionDirectories);
		} else {
			if (!this.#mergeDiscoveredSkillPaths) return;
			if (!(await this.#mergeDiscoveredSkillDirectories(extensionDirectories))) return;
		}
		this.#promptSkills = this.#skills;
		await this.refreshBaseSystemPrompt();
		this.#host.notifyCommandMetadataChanged();
	}

	/**
	 * Rediscovers skills for the registry only, after a tool wrote or deleted one. The system prompt keeps
	 * its list so the provider cache prefix survives; {@link takeSkillNotice} tells the model instead.
	 */
	reloadSkills(): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			await this.#rediscoverSkills();
			if (isAppendOnlyModel(this.#host.model()) && this.#skillListMoved()) {
				this.#promptSkills = this.#skills;
				await this.refreshBaseSystemPrompt();
			}
			this.#host.notifyCommandMetadataChanged();
		});
	}

	async #rediscoverSkills(): Promise<void> {
		resetCapabilities();
		if (!this.#skillsReloadable) return;
		const { discovered, skillsSettings } = await this.#discoverSkills();
		// Discovery builds new skill objects on every pass. Keep the list when they equal its skills, in order:
		// subagents spawned from it share the one frozen copy `spawnedSubagentSkills` keeps for this list, and a new
		// list would give each later spawn, and each parked child it leaves, a copy of its own.
		const skills = discovered.skills;
		if (
			skills.length !== this.#skills.length ||
			!skills.every((skill, index) => Bun.deepEquals(skill, this.#skills[index], true))
		) {
			this.#skills = skills;
		}
		this.#skillWarnings = discovered.warnings;
		this.#skillsSettings = skillsSettings;
		if (this.#host.agentKind() === "main") {
			setActiveSkills(this.#skills);
		}
	}

	/** Selects enabled tools, ignoring names absent from the registry. */
	setActiveToolsByName(toolNames: string[]): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const normalized = normalizeToolNames(toolNames);
			// Transport-write eligibility keys off the *current* active set: an ordinary
			// selection change should not demote `write` unless it is already active.
			await this.#applyToolPresentation(
				normalized,
				this.#xdev?.mountedNames ?? new Set(),
				this.getActiveToolNames().includes("write"),
			);
		});
	}

	/**
	 * Restore an enabled tool set with its exact top-level versus `xd://` partition.
	 *
	 * Both inputs are required because {@link setActiveToolsByName} only receives the
	 * enabled name list and classifies mounts from the current presentation set.
	 * Rollback/restore callers must pass the snapshotted mounted subset so names that
	 * were top-level stay pinned (`#runtimeSelectedToolNames`) and names that were under
	 * `xd://` remain mount-eligible, even when the live mount set has drifted.
	 *
	 * Names outside `mountedToolNames` are pinned top-level for this application;
	 * names in the mounted subset remain eligible for xdev mounting. Set
	 * `forcePromptRefresh` when an enabled tool's schema or prompt-visible metadata
	 * changed without changing its name or presentation.
	 *
	 * With `settingsChange` on a bound prompt (an extension-sources edit suspended an extension, taking its tool off
	 * the registry or bringing back the built-in it replaced) the selection follows, but the reapply is held
	 * ({@link #holdToolSetChange}).
	 *
	 * Delegates the actual apply through {@link applyActiveToolsByName} and restores
	 * the prior runtime selection if that apply throws.
	 */
	setActiveToolPresentation(
		toolNames: string[],
		mountedToolNames: string[],
		forcePromptRefresh = false,
		signal?: AbortSignal,
		{ settingsChange }: SettingsChangeOptions = {},
	): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const normalized = normalizeToolNames(toolNames);
			// Restoration targets a snapshot, so write eligibility comes from the
			// *target* set rather than whatever happens to be active mid-rollback.
			await this.#applyToolPresentation(
				normalized,
				new Set(normalizeToolNames(mountedToolNames)),
				normalized.includes("write"),
				{ forcePromptRefresh, signal, settingsChange },
			);
		}, signal);
	}

	/** Restores a non-MCP presentation snapshot plus the MCP selection and non-built-in tools registered after it. */
	restoreNonMCPToolPresentation(
		nonMCPToolNames: string[],
		nonMCPMountedToolNames: string[],
		registeredToolNames: readonly string[],
	): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const registered = new Set(registeredToolNames);
			const isLateNonBuiltIn = (name: string) =>
				!isMCPToolName(name) && !this.hasBuiltInTool(name) && !registered.has(name);
			const currentMCPToolNames = this.getSelectedMCPToolNames();
			const currentMountedMCPToolNames = this.getMountedXdevToolNames().filter(isMCPToolName);
			await this.setActiveToolPresentation(
				[...nonMCPToolNames, ...currentMCPToolNames, ...this.getEnabledToolNames().filter(isLateNonBuiltIn)],
				[
					...nonMCPMountedToolNames,
					...currentMountedMCPToolNames,
					...this.getMountedXdevToolNames().filter(isLateNonBuiltIn),
				],
			);
		});
	}

	/**
	 * Shared body for {@link setActiveToolsByName} and {@link setActiveToolPresentation}:
	 * pins non-mounted names as the runtime selection (holding `write` back when it is
	 * transport-only) and applies the set, or holds its reapply when `settingsChange` started
	 * it on a bound prompt ({@link #holdToolSetChange}), rolling the selection back if apply throws.
	 */
	async #applyToolPresentation(
		normalized: string[],
		mounted: ReadonlySet<string>,
		writeSelected: boolean,
		{
			forcePromptRefresh = false,
			signal,
			settingsChange,
		}: { forcePromptRefresh?: boolean; signal?: AbortSignal } & SettingsChangeOptions = {},
	): Promise<void> {
		const retainedMountedDevice = [...mounted].some(name => normalized.includes(name));
		const retainedDeferrableTool = normalized.some(name => this.#toolRegistry.get(name)?.deferrable === true);
		const deviceOnlyWriteActive = this.#isDeviceOnlyWrite?.() === true;
		const transportWriteActive =
			normalized.includes("write") &&
			this.#builtInToolNames.has("write") &&
			!this.#isPresentationPinned("write") &&
			((this.#host.planModeEnabled() && (!writeSelected || deviceOnlyWriteActive)) ||
				(writeSelected && deviceOnlyWriteActive && (retainedMountedDevice || retainedDeferrableTool)));
		const previousRuntimeSelectedToolNames = this.#runtimeSelectedToolNames;
		this.#runtimeSelectedToolNames = new Set(
			normalized.filter(name => !mounted.has(name) && !(name === "write" && transportWriteActive)),
		);
		try {
			// A held reapply runs with the held rebuild, under the selection pinned here.
			if (settingsChange && (await this.#holdToolSetChange(normalized, settingsChange))) return;
			await this.#applyActiveToolsByName(normalized, forcePromptRefresh, signal);
		} catch (error) {
			this.#runtimeSelectedToolNames = previousRuntimeSelectedToolNames;
			throw error;
		}
	}

	/**
	 * Holds a tool-set apply that `settingsChange` started on a bound prompt, as {@link #holdRosterChange} holds a
	 * reconcile's: an extension-sources edit that suspends an extension, which takes its tools off the registry or
	 * brings back the built-in one it replaced, or resumes one. Each caller builds `toolNames` from the enabled set,
	 * which a hold leaves as it is, so the tools it moves against that set are the step's own: each tool `toolNames`
	 * leaves stays declared and its calls are refused, each it adds waits for the rebuild, and each that stays runs the
	 * registry's current entry (the built-in brought back) under the declaration the hold keeps for it
	 * ({@link #declaredAs}). A tool an earlier step moved stays moved unless the registry moved it back: one the hold
	 * disables that is registered again (its extension resumed) runs again, and one it brings with the rebuild that left
	 * the registry (its extension suspended again) no longer comes. False when nothing is held and the caller applies
	 * the set now.
	 */
	async #holdToolSetChange(toolNames: readonly string[], settingsChange: readonly SettingChange[]): Promise<boolean> {
		const held = this.#heldSettingsRebuild;
		const enabled = new Set(this.getEnabledToolNames());
		const names = new Set(toolNames);
		const removed = [...enabled].filter(name => !names.has(name) && !held?.disabledTools.has(name));
		for (const name of held?.enabledTools.keys() ?? []) {
			if (!names.has(name) && !this.#toolRegistry.has(name)) removed.push(name);
		}
		const added = toolNames
			.filter(name => !enabled.has(name) || (held?.disabledTools.has(name) && this.#toolRegistry.has(name)))
			.map(name => ({ name, activate: true }));
		if (!(await this.#holdRosterChange(settingsChange, enabled, removed, added))) return false;
		this.#setAgentTools(
			this.#withCurrentImplementations(
				this.#host.agent.state.tools.map(tool => this.#declaredOwners.get(tool) ?? tool),
			),
		);
		return true;
	}

	/**
	 * The tools enabled once `held` rebuilds: the `enabled` tools (the session's, unless given) but the ones it
	 * disables, then the ones it enables; the `enabled` tools without a hold.
	 */
	#enabledAfterHold(
		held: HeldSettingsRebuild | undefined,
		enabled: Iterable<string> = this.getEnabledToolNames(),
	): Set<string> {
		const after = new Set<string>();
		for (const name of enabled) if (!held?.disabledTools.has(name)) after.add(name);
		for (const name of held?.enabledTools.keys() ?? []) after.add(name);
		return after;
	}

	/**
	 * Replaces memory-backend tools while preserving unrelated selections. With `settingsChange` on a bound prompt (a
	 * memory setting switched or reconfigured the backend) the registry follows the backend, but the reapply is held
	 * as {@link reconcileBuiltinTools} holds one ({@link #holdSettingsRebuild}) when it moves the enabled tools
	 * ({@link #rosterMoves}): a memory tool the backend no longer offers stays declared and its calls are refused, a new
	 * one waits for the rebuild. A tool created again with the name and the definition the one it replaces declares (a
	 * backend re-applied for an edit of its own settings) is neither taken away nor brought: it runs at once, keeps the
	 * enabled state it had, and holds nothing.
	 */
	replaceMemoryTools(tools: AgentTool[], options?: SettingsChangeOptions): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const wasEnabled = new Set(this.getEnabledToolNames());
			const removed = new Set<string>(MEMORY_BACKEND_TOOL_NAMES.filter(name => this.#builtInToolNames.has(name)));
			// What each tool the apply replaces declares, to tell one created again as it was from a changed one.
			const declarations = new Map<string, string>();
			for (const name of removed) {
				const tool = this.#toolRegistry.get(name);
				if (tool) declarations.set(name, toolDeclaration(tool));
				this.#toolRegistry.delete(name);
				this.#builtInToolNames.delete(name);
			}

			const added: string[] = [];
			for (const tool of tools) {
				if (!MEMORY_BACKEND_TOOL_NAMES.some(name => name === tool.name) || this.#toolRegistry.has(tool.name)) {
					continue;
				}
				const wrapped = this.#wrapRuntimeTool(tool);
				this.#toolRegistry.set(wrapped.name, wrapped);
				this.#builtInToolNames.add(wrapped.name);
				if (declarations.get(wrapped.name) === toolDeclaration(wrapped)) removed.delete(wrapped.name);
				else added.push(wrapped.name);
			}
			const nextActive = [...wasEnabled].filter(name => !removed.has(name));
			const step = added.map(name => ({ name, activate: true }));
			const held =
				this.#rosterMoves(wasEnabled, removed, step) &&
				(await this.#holdRosterChange(options?.settingsChange, wasEnabled, removed, step));
			if (held) return;
			await this.#applyActiveToolsByName([...new Set([...nextActive, ...added])]);
		});
	}

	/**
	 * Holds the reapply of a tool-set step that `settingsChange` started when the prompt is bound
	 * ({@link #holdSettingsRebuild}): each of the `removed` tools that was enabled (in `wasEnabled`) stays declared and
	 * its calls are refused, each of the `added` ones that `activate` waits for the rebuild. Of `settingsChange` it
	 * holds only the settings that gate a tool the step moves: the ones the tool's gate read when the step was
	 * decided, with the values it read (`gates`, by tool name, as the reconcile reports them). A setting changed in
	 * the same reload whose tool did not move holds nothing, so no settings notice names it, and a refusal names the
	 * settings that gate the refused tool ({@link heldToolRefusal}). Each moved tool keeps its gate's reads: the step
	 * may come from another listener of the reload than the gate's own (the model roles' reconcile finds a tool
	 * gone that `todo.enabled` took away), whose change is held when it arrives ({@link #holdToolGates}). A step that
	 * does not tell its tools' gates (a memory backend apply, an extension-sources edit) holds every setting of its
	 * change, and each of its tools keeps them all. Returns false when nothing is held and the caller reapplies the
	 * enabled set now.
	 */
	async #holdRosterChange(
		settingsChange: readonly SettingChange[] | undefined,
		wasEnabled: ReadonlySet<string>,
		removed: Iterable<string>,
		added: Iterable<{ readonly name: string; readonly activate: boolean }>,
		gates?: ReadonlyMap<string, ReadonlyMap<AnySetting, unknown>>,
	): Promise<boolean> {
		if (!settingsChange) return false;
		if (this.#promptApplyPlan) await this.applyPendingPrompt("stored prompt settings-change roster hold");
		const settings = this.#host.settings;
		const whole = new Map(settingsChange.map(({ setting }) => [setting, setting.get(settings)] as const));
		const gateOf = (name: string): ReadonlyMap<AnySetting, unknown> => {
			const read = gates?.get(name);
			return read && read.size > 0 ? read : whole;
		};
		// The tools the step moves: one it takes off the enabled set or the pending list, one it brings or brings back.
		const pending = this.#heldSettingsRebuild;
		const leaving = [...removed].filter(name => pending?.enabledTools.has(name) === true || wasEnabled.has(name));
		const coming = [...added].filter(({ name, activate }) => pending?.disabledTools.has(name) === true || activate);
		const moved = new Set([...leaving, ...coming.map(({ name }) => name)].flatMap(name => [...gateOf(name).keys()]));
		const held = this.#holdSettingsRebuild(settingsChange.filter(({ setting }) => moved.has(setting)));
		if (!held) return false;
		held.reconcile = true;
		for (const name of leaving) {
			// A tool registered under this hold was never active: it just leaves the pending list.
			if (!held.enabledTools.delete(name)) held.disabledTools.set(name, gateOf(name));
		}
		for (const { name } of coming) {
			// A tool disabled under this hold is still declared: registered again, its calls run again.
			if (!held.disabledTools.delete(name)) held.enabledTools.set(name, gateOf(name));
		}
		await this.#recordHeldSettingsBuild();
		return true;
	}

	/**
	 * Holds each change of `settingsChange` to a setting that gates a tool the held rebuild keeps moved, when its
	 * reconcile moved no tool itself: the tool's gate read the setting at the value it has now, so the change is the
	 * one that moved the tool, and another listener of the same reload reconciled first ({@link #holdRosterChange}).
	 * A later change of such a setting that leaves the tool as it is holds nothing.
	 */
	#holdToolGates(settingsChange: readonly SettingChange[]): void {
		const held = this.#heldSettingsRebuild;
		if (!held) return;
		const settings = this.#host.settings;
		const gates = [...held.disabledTools.values(), ...held.enabledTools.values()];
		this.#holdMoreSettings(
			held,
			settingsChange.filter(({ setting }) =>
				gates.some(read => read.has(setting) && settingValuesEqual(read.get(setting), setting.get(settings))),
			),
		);
	}

	/**
	 * Whether a tool-set step moves the tools enabled once the hold rebuilds ({@link #enabledAfterHold}, counted from
	 * `wasEnabled`, the tools enabled before the step): one of the `removed` tools that would be enabled after the
	 * rebuild; or one of the `added` tools the hold disables, whose calls run again, or one that `activate`s and would
	 * not be enabled after it. A step that moves none changes no tool a request declares or the prompt lists: a gated
	 * tool the session's explicit list leaves out, or a tool registered inactive.
	 */
	#rosterMoves(
		wasEnabled: ReadonlySet<string>,
		removed: Iterable<string>,
		added: Iterable<{ readonly name: string; readonly activate: boolean }>,
	): boolean {
		const held = this.#heldSettingsRebuild;
		const after = this.#enabledAfterHold(held, wasEnabled);
		for (const name of removed) {
			if (after.has(name)) return true;
		}
		for (const { name, activate } of added) {
			if (held?.disabledTools.has(name) || (activate && !after.has(name))) return true;
		}
		return false;
	}

	/**
	 * Reconciles the private `think` scratchpad with the `externalThinking`
	 * setting and the active model. Enabling constructs the tool once;
	 * disabling removes it from the active set but keeps its registry entry.
	 *
	 * @returns false when enabling was requested but this session cannot build the tool.
	 */
	reconcileThinkTool(isCurrent?: () => boolean): Promise<boolean> {
		return this.#setThinkToolActive(
			cfgExternalThinking.get(this.#host.settings) && supportsExternalThinking(this.#host.model()),
			isCurrent,
		);
	}

	#setThinkToolActive(enabled: boolean, isCurrent?: () => boolean): Promise<boolean> {
		return this.runToolRegistryMutation(async () => {
			if (isCurrent?.() === false) return true;
			const active = this.getEnabledToolNames();
			if (enabled && !this.#toolRegistry.has("think")) {
				const tool = await this.#createThinkTool?.();
				if (isCurrent?.() === false) return true;
				if (tool?.name !== "think") return false;
				const wrapped = this.#wrapRuntimeTool(tool);
				this.#toolRegistry.set(wrapped.name, wrapped);
				this.#builtInToolNames.add(wrapped.name);
			}
			if (enabled !== active.includes("think")) {
				await this.#applyToolSet(
					enabled ? [...active, "think"] : active.filter(name => name !== "think"),
					false,
					undefined,
					isCurrent,
				);
			}
			return true;
		});
	}

	/**
	 * Re-resolves settings-gated tools (built-in factories, image/speech generation,
	 * `xd://` mounting) against live settings: registers newly allowed tools,
	 * unregisters disallowed ones, and reapplies the enabled set with one forced
	 * prompt rebuild — unconditionally unless `refreshPrompt` is false, then only
	 * when the tool set changed. Unrelated selections and MCP/extension tools are
	 * preserved. With `settingsChange` on a bound prompt the registry still follows
	 * the settings, but the reapply is held ({@link #holdSettingsRebuild}) when it
	 * moves the enabled tools ({@link #rosterMoves}): an unregistered tool stays
	 * declared and its calls are refused, a registered one waits for the rebuild.
	 * The hold takes only the settings of the change that gate a tool it moves
	 * ({@link #holdRosterChange}): a change that moves none (a gate of a tool the
	 * session's explicit list leaves out, a recursion limit the session's depth
	 * stays within), alone or beside one that does, holds nothing and reapplies
	 * nothing, so no settings notice names it and the bound prompt keeps its
	 * bytes, unless it gates a tool another listener's reconcile of the same
	 * reload moved ({@link #holdToolGates}); a change of a prompt input among its
	 * settings is held by its own listener or {@link holdToolDeclarationChange}.
	 * A change of the `xd://` state is never held.
	 */
	reconcileBuiltinTools({
		refreshPrompt = true,
		settingsChange,
	}: { refreshPrompt?: boolean } & SettingsChangeOptions = {}): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const reconcile = this.#reconcileSettingsGatedTools;
			if (!reconcile || this.#host.isDisposed()) return;
			// Sampled before the delta: it still carries names mounted under the
			// `xd://` state the reconcile may release.
			const wasEnabled = new Set(this.getEnabledToolNames());
			const enabled = new Set(wasEnabled);
			const delta = await reconcile(name => this.#builtInToolNames.has(name));
			for (const name of delta.removed) {
				enabled.delete(name);
				this.#builtInToolNames.delete(name);
			}
			for (const { name, builtIn, activate } of delta.added) {
				this.setToolBuiltIn(name, builtIn);
				if (activate) enabled.add(name);
			}
			const xdevChanged = delta.xdev !== this.#xdev;
			if (xdevChanged) {
				this.#xdev = delta.xdev;
				if (delta.xdev) delta.xdev.decorateExecution = tool => this.#callableAsDeclared(tool);
			}
			if (!xdevChanged && settingsChange && this.#holdsSettings) {
				if (this.#rosterMoves(wasEnabled, delta.removed, delta.added)) {
					await this.#holdRosterChange(settingsChange, wasEnabled, delta.removed, delta.added, delta.gates);
				} else {
					this.#holdToolGates(settingsChange);
				}
				return;
			}
			if (!refreshPrompt && !xdevChanged && delta.added.length === 0 && delta.removed.length === 0) return;
			await this.#applyActiveToolsByName([...enabled], true);
		});
	}

	/**
	 * Rebuilds the stable base prompt for the current tools and model.
	 * `commitIf` lets asynchronous producers discard a stale rebuild atomically
	 * after its inputs have been superseded. With `settingsChange` on a bound
	 * prompt the rebuild commits nothing: the changes the prompt or a tool's
	 * declaration moves with are held ({@link #holdMovingChanges}), a change
	 * that moves neither holds nothing, and a render that gives the kept
	 * restored transcript prompt's bytes settles that prompt, which then
	 * withholds nothing ({@link #settleKeptRestoredPrompt}). With
	 * `joinsHeldChange` while the base withholds a change (a settings rebuild
	 * is held, or the restored transcript prompt is kept in place of this
	 * process's own build), the rebuild is part of that change: its render
	 * becomes the build the base stands in for ({@link #recordHeldSettingsBuild})
	 * and goes out with the change, at the held rebuild or when the restored
	 * prompt is released, or settles a kept restored prompt it reproduces. Any
	 * other rebuild renders the live settings anyway, so one that changes the
	 * prompt runs a held one with it; one that changes nothing of its own (it
	 * renders the build the base stands in for again, {@link #baseStandIn})
	 * keeps the base and the hold, and so does one whose render differs from
	 * the kept restored transcript prompt in instruction sections alone while
	 * that prompt's change is told in full, or from a bound prompt that
	 * withholds no change (a context file edited in the middle of the
	 * session): the render is the build the instruction-section notices tell
	 * from then on (a skill an extension's startup `resources_discover` adds,
	 * {@link #prepareBaseSystemPrompt}), and a bound prompt's goes out at the
	 * first request after a lapse of the cache entry, a compaction's included.
	 * With `onPublished` the rebuild keeps no base in place of its render: it
	 * commits that render, which `onPublished` hears of, or nothing, so no
	 * render of it stays beside the base as a build the callback never heard of.
	 */
	refreshBaseSystemPrompt(commitIf?: () => boolean, options?: BasePromptRebuildOptions): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			if (commitIf?.() === false) return;
			const settingsChange = options?.settingsChange;
			if (settingsChange && this.#promptApplyPlan) {
				await this.applyPendingPrompt("stored prompt settings-change prompt hold");
			}
			// A repair publishes before the request it admits; a pending apply would defer its commit past that request.
			if (options?.memoryRepair && this.#promptApplyPlan) {
				await this.applyPendingPrompt("stored prompt memory repair");
			}
			if (settingsChange && this.#holdsSettings && !this.#heldSettingsRebuild && this.#keptRestoredPrompt()) {
				if (this.#settleKeptRestoredPrompt(await this.#prepareBaseSystemPrompt(commitIf))) return;
			}
			if (settingsChange && this.#holdsSettings) {
				await this.#holdMovingChanges(settingsChange, true);
				return;
			}
			if (options?.joinsHeldChange && this.withholdsPromptChange) {
				const render = await this.#prepareBaseSystemPrompt(commitIf);
				if (!render || commitIf?.() === false || this.#settleKeptRestoredPrompt(render)) return;
				await this.#recordHeldSettingsBuild(render);
				return;
			}
			const base = this.#baseSystemPrompt;
			const preserveHeldSettings = options?.preserveHeldSettings;
			const onPublished = options?.onPublished;
			let prepared = await this.#prepareBaseSystemPrompt(commitIf, {
				keepsToldSections: onPublished === undefined,
				joinsHeldChange: options?.joinsHeldChange,
				preserveHeldSettings,
				onPublished,
				memoryRepair: options?.memoryRepair,
				onMemoryRefusal: options?.onMemoryRefusal,
			});
			if (commitIf?.() === false) return;
			if (
				!preserveHeldSettings &&
				this.#heldSettingsRebuild &&
				prepared &&
				!sameItems(prepared.systemPrompt, base)
			) {
				await this.#absorbHeldSettingsRebuild(commitIf);
				prepared = await this.#prepareBaseSystemPrompt(commitIf, {
					onPublished,
					memoryRepair: options?.memoryRepair,
					onMemoryRefusal: options?.onMemoryRefusal,
				});
			}
			if (commitIf && !commitIf()) return;
			prepared?.commit?.();
		});
	}

	/**
	 * Holds `settingsChange` when the prompt is bound (a prefix-bound model has answered under it, or a call in flight
	 * was sent with it): changes the prompt or a tool's declaration moves with ({@link #holdMovingChanges}), or the
	 * settings that started a tool-set or skill-list step that moves what a request carries. The system prompt keeps
	 * its bytes and each tool keeps the declaration the last request before the change sent ({@link #declaredAs}),
	 * {@link takeSettingsNotice} tells the model what changed and when it goes out, and
	 * {@link absorbHeldSettingsRebuild} runs the rebuild once it is due: once the prompt cache entry lapses or cannot
	 * be read (a compaction leaves it unreadable), or five minutes after the change, whichever comes first. A new hold is recorded on the branch
	 * with its start, as on each branch a reply under it goes to ({@link recordReplyPrompt}), and so is each setting
	 * it holds, so a resumed process that restores the bound prompt keeps the change waiting no longer and tells the
	 * model of it ({@link #restoreTranscriptPrompt}). A hold on a restored transcript prompt holds the settings the
	 * session records as held from it too, with the values that prompt was built with, and goes on from the notices that
	 * told the model of them; it goes out when that prompt does ({@link replaceRestoredPromptIfDue}), so it is dated
	 * from the change that prompt withholds, and its notice and its refusals give that time; a prompt whose change is
	 * told in full ({@link WithheldChange.toldInFull}) bounds nothing, so the settings change dates the hold then.
	 * Returns the hold to extend,
	 * or undefined when the rebuild runs now: no settings change started it, or nothing is bound. Unlike
	 * {@link #implicitRebuildBinding}, the prompt the session was created with binds as soon as a reply was produced
	 * under it or a call sent with it, before any rebuild committed.
	 */
	#holdSettingsRebuild(settingsChange: readonly SettingChange[] | undefined): HeldSettingsRebuild | undefined {
		if (!settingsChange || !this.#holdsSettings) return undefined;
		let held = this.#heldSettingsRebuild;
		if (!held) {
			const restored = this.#keptRestoredPrompt();
			const before = new Map(restored?.before);
			held = {
				id: restored?.id ?? crypto.randomUUID(),
				// A kept restored prompt goes out with the change: it is as old as the change that prompt withholds,
				// unless that change is told in full, which bounds nothing: then the settings change dates the hold.
				...this.#withheldChange(
					this.currentPromptDigest(),
					restored && !restored.toldInFull ? restored.since : Date.now(),
					false,
				),
				before,
				notices: restored?.notices ?? [],
				disabledTools: new Map(),
				enabledTools: new Map(),
				reconcile: false,
				skills: false,
				declarations: undefined,
				declared: new WeakMap(),
				toolSettings: this.#settingsWith(before, () => this.#heldSettingsRebuild?.before === before),
			};
			// Not the session's hold yet, so nothing is recorded; the declarations it keeps read every setting it holds.
			this.#holdMoreSettings(held, settingsChange);
			held.declarations = this.#keptDeclarations(before);
			this.#heldSettingsRebuild = held;
			this.#recordWithheldChange(held);
			this.#setAgentTools(this.#host.agent.state.tools);
			return held;
		}
		this.#holdMoreSettings(held, settingsChange);
		return held;
	}

	/**
	 * Adds to `held` each setting of `changes` it does not hold yet, with the value the prompt was built with
	 * ({@link #builtValue}), and when one was added and `held` is the session's hold, records the settings it holds
	 * that its records on the current branch do not name yet.
	 */
	#holdMoreSettings(held: HeldSettingsRebuild, changes: readonly SettingChange[]): void {
		let grown = false;
		for (const { setting, previous } of changes) {
			if (held.before.has(setting)) continue;
			held.before.set(setting, this.#builtValue(setting, previous));
			grown = true;
		}
		if (!grown || this.#heldSettingsRebuild !== held) return;
		// The branch's records may name fewer settings than the hold holds now.
		this.#recordWithheldChange(held);
	}

	/**
	 * The value `setting` had when the base prompt was built: the one its build read ({@link #promptSettingsRead}; a
	 * restored transcript prompt's, as its stored record gives it), else `previous`, its value before the change.
	 */
	#builtValue(setting: AnySetting, previous: unknown): unknown {
		const read = this.#promptSettingsRead;
		return read.has(setting) ? read.get(setting) : previous;
	}

	/**
	 * Holds a settings change on a bound prompt that alters what an active tool declares or what the system prompt
	 * renders, whatever setting it is ({@link #holdMovingChanges}): the prompt and the declarations stay as sent, the
	 * settings notice names the change, it goes out within five minutes, and calls run as declared. A setting a tool
	 * definition renders (`tools.maxTimeout` in the `bash` and `eval` descriptions, `task.enableEffort` in the `task`
	 * schema), or one only the prompt renders (`task.maxConcurrency`), starts no rebuild of its own, so without this
	 * the next request would send the new definition, or the next rebuild that changes nothing else would send the new
	 * prompt. A change of a setting the base's build did not read is recorded first, for a later hold whose build
	 * renders it ({@link #recordUnreadChanges}). Before anything binds the prompt, a change of a setting its build read
	 * rebuilds it at once instead ({@link #rebuildUnboundPrompt}).
	 */
	async holdToolDeclarationChange(settingsChange: readonly SettingChange[]): Promise<void> {
		if (this.#promptApplyPlan) {
			await this.#toolCallSettingsScope.exit(() =>
				this.applyPendingPrompt("stored prompt settings-change declaration hold"),
			);
		}
		this.#recordUnreadChanges(settingsChange);
		if (this.#promptUnanswered) return this.#rebuildUnboundPrompt(settingsChange);
		// Nothing to hold: no wait behind the registry mutations in flight.
		if (!this.#holdsSettings) return Promise.resolve();
		// A change a call made reaches here in that call's settings frame; the declarations are the session's own.
		return this.#toolCallSettingsScope.exit(() =>
			this.runToolRegistryMutation(async () => {
				if (!this.#host.isDisposed()) await this.#holdMovingChanges(settingsChange, false);
			}),
		);
	}

	/**
	 * The one rule every settings change that starts or extends a hold on the bound prompt goes by: it holds the
	 * changes of `settingsChange` the declarations move with ({@link #declarationMovers}) and those the system prompt
	 * moves with ({@link #promptMovers}), each a change that moves what the next request would carry, as the
	 * declarations and a build of the prompt with the change's settings set back show beside the ones the settings
	 * give now. A change that moves neither holds nothing, so no settings notice names it: one the prompt does not
	 * render (a subagent's prompt renders no personality; a headless session's leaves the reaction guidance out), one
	 * whose render gives what the base stands for, or one made while the prompt the settings give differs from the
	 * base for another reason (a context file edited since). With none held, a render of the change that reproduces
	 * the kept restored transcript prompt settles it
	 * ({@link #settleKeptRestoredPrompt}). `rebuilds`: a prompt input's listener started a rebuild for the change, so
	 * the prompt is rendered even when the base's build read none of its settings, and while a change is held that
	 * render is the build the base stands in for ({@link #recordHeldSettingsBuild}), whether or not this change moved
	 * anything. A hold that takes a change renders again under the settings it keeps: the render that found the change
	 * ran before the hold took it, so the request switches a build sets (description pruning, the intent field)
	 * followed the new value.
	 */
	async #holdMovingChanges(settingsChange: readonly SettingChange[], rebuilds: boolean): Promise<void> {
		const declarations = this.#declarationMovers(settingsChange);
		// A hold that had no declarations to keep takes the ones the change shows, and its tools declare them from then on.
		const held = this.#heldSettingsRebuild;
		if (held && !held.declarations && declarations.kept) this.#keepDeclarations(held, declarations.kept);
		const prompt = await this.#promptMovers(
			settingsChange.filter(change => !declarations.movers.includes(change)),
			rebuilds,
		);
		const movers = [...declarations.movers, ...prompt.movers];
		if (movers.length > 0) {
			if (this.#holdSettingsRebuild(movers)) await this.#recordHeldSettingsBuild(undefined, prompt.surfaceRead);
			return;
		}
		this.#settleKeptRestoredPrompt(prompt.render);
		if (rebuilds && this.#heldSettingsRebuild) await this.#recordHeldSettingsBuild(prompt.render, prompt.surfaceRead);
	}

	/**
	 * Records each change of `settingsChange` to a setting the base prompt's build did not read, unless one is recorded
	 * already, with its value before the change: the value the build was rendered under ({@link #promptUnreadChanges}).
	 * A setting the build read keeps that value in {@link #promptSettingsRead}.
	 */
	#recordUnreadChanges(settingsChange: readonly SettingChange[]): void {
		let recorded: Map<AnySetting, unknown> | undefined;
		for (const { setting, previous } of settingsChange) {
			if (this.#promptSettingsRead.has(setting) || this.#promptUnreadChanges.has(setting)) continue;
			recorded ??= new Map(this.#promptUnreadChanges);
			recorded.set(setting, previous);
		}
		if (recorded) this.#promptUnreadChanges = recorded;
	}

	/**
	 * Rebuilds the base prompt for a change of a setting its build read at another value, while no reply and no call
	 * has bound the prompt: nothing is cached yet, so the change goes in now, and no rebuild after the prompt binds
	 * sends it in place of a held change.
	 */
	#rebuildUnboundPrompt(settingsChange: readonly SettingChange[]): Promise<void> {
		const stale = (): boolean => {
			const read = this.#promptSettingsRead;
			return settingsChange.some(({ setting }) => this.#readAtOtherValue(read, setting));
		};
		// Nothing to rebuild: no wait behind the registry mutations in flight.
		if (!stale()) return Promise.resolve();
		return this.#toolCallSettingsScope.exit(() =>
			this.runToolRegistryMutation(async () => {
				// A rebuild queued before this one (a prompt input's) may have taken the change in already.
				if (!this.#host.isDisposed() && this.#promptUnanswered && stale()) await this.refreshBaseSystemPrompt();
			}),
		);
	}

	/** Whether `read`, a build's settings reads, holds `setting` at another value than the session's settings now. */
	#readAtOtherValue(read: ReadonlyMap<AnySetting, unknown>, setting: AnySetting): boolean {
		return read.has(setting) && !settingValuesEqual(read.get(setting), setting.get(this.#host.settings));
	}

	/**
	 * What a hold keeps the bound prompt's tools declaring on the current branch: what the last request declared
	 * ({@link #sentDeclarations}) when the conversation continues from it (the current prompt, and the tool
	 * definitions the branch's newest request declared: {@link #boundToolsDigest}), else what the branch records its
	 * last request declared, when the active tools declare that under `before` (each held or changed setting at its
	 * earlier value; {@link #transcriptDeclarations}): a resumed or switched-in transcript, or a `/tree` move to a
	 * reply whose request declared other definitions. Undefined when nothing shows them.
	 */
	#keptDeclarations(before: ReadonlyMap<AnySetting, unknown>): SentDeclarations | undefined {
		const sent = this.#sentDeclarations;
		return sent?.promptDigest === this.currentPromptDigest() && sent.toolsDigest === this.#boundToolsDigest()
			? sent
			: this.#transcriptDeclarations(before);
	}

	/** Gives `held` the declarations its tools keep from now on, or none, and the agent its tools declared so. */
	#keepDeclarations(held: HeldSettingsRebuild, declarations: SentDeclarations | undefined): void {
		held.declarations = declarations;
		held.declared = new WeakMap();
		this.#setAgentTools(this.#host.agent.state.tools);
	}

	/**
	 * Follows a move to another branch (`/tree`, a rewind, a branch or fork into a new session file, a session
	 * switch): a held settings rebuild whose tools keep what a request declared with other tool definitions than the
	 * ones the branch's newest request declared ({@link #boundToolsDigest}) keeps what that request declared instead
	 * ({@link #keptDeclarations}), or nothing when nothing shows it, and its tools then declare what they render. The
	 * next request declares what the request it continues from declared, so it reads the cache entry that request's
	 * reply left.
	 */
	followBranchDeclarations(): void {
		const held = this.#heldSettingsRebuild;
		if (!held || held.declarations?.toolsDigest === this.#boundToolsDigest()) return;
		this.#keepDeclarations(held, this.#keptDeclarations(held.before));
	}

	/**
	 * What the current branch's last request declared for each tool, where this process's last request does not show
	 * it (a resumed or switched-in transcript, a branch `/tree` moved to whose newest request declared other
	 * definitions): the active tools' declarations under `before`, when the branch records that its newest reply was
	 * produced under the current prompt with tool definitions of their digest. They are then the declarations sent
	 * ({@link #sentDeclarations}). Undefined when the branch records neither, or the tools declare otherwise (a tool
	 * registered since, a withdrawn one only an earlier process could declare).
	 */
	#transcriptDeclarations(before: ReadonlyMap<AnySetting, unknown>): SentDeclarations | undefined {
		const promptDigest = this.currentPromptDigest();
		const toolsDigest = this.recordedToolsDigest();
		if (toolsDigest === undefined || this.recordedPromptDigest() !== promptDigest) return undefined;
		const tools = this.#host.agent.state.tools.map(tool => this.#declaredOwners.get(tool) ?? tool);
		const fields = this.#toolCallSettingsScope.run(
			this.#settingsWith(before, () => true),
			() => tools.map(tool => toolDeclarationFields(tool)),
		);
		const declared = tools.map((tool, index) => forwardingProxy(tool, fields[index]));
		if (this.#host.toolDefinitionsDigest(declared) !== toolsDigest) return undefined;
		const declarations: SentDeclarations = {
			promptDigest,
			toolsDigest,
			tools: new Map(tools.map((tool, index) => [tool.name, fields[index]] as const)),
		};
		this.#sentDeclarations = declarations;
		return declarations;
	}

	/**
	 * The changes of `settingsChange` an active tool's declaration moves with, among the tools that now declare
	 * otherwise than the bound prompt's kept declarations (the hold's, else {@link #keptDeclarations}): each change
	 * that gives one of those tools another declaration when set back to its earlier value alone, or when it alone
	 * keeps its new value while every held or changed setting is set back. The second catches a setting a declaration
	 * renders only beside another changed one (`tools.maxTimeout`, which `bash` states only while `async.enabled` is
	 * on), so a kept declaration runs under every setting it was rendered under. Empty when nothing shows what the
	 * bound prompt's request declared, no tool declares otherwise, or the hold keeps each changed setting. Gives the
	 * kept declarations too, which a hold that had none takes ({@link holdToolDeclarationChange}); undefined when the
	 * hold keeps each changed setting or nothing shows them.
	 */
	#declarationMovers(settingsChange: readonly SettingChange[]): {
		movers: SettingChange[];
		kept: SentDeclarations | undefined;
	} {
		const held = this.#heldSettingsRebuild;
		const changes = settingsChange.filter(({ setting }) => !held?.before.has(setting));
		if (changes.length === 0) return { movers: [], kept: undefined };
		// The settings the kept declarations were rendered under: each changed one at the value the prompt was built
		// with ({@link #builtValue}).
		const before = new Map(held?.before);
		for (const { setting, previous } of changes) before.set(setting, this.#builtValue(setting, previous));
		const kept = held?.declarations ?? this.#keptDeclarations(before);
		if (!kept) return { movers: [], kept };
		// Each tool that declares otherwise now, with what it declares under the session's settings.
		const altered = this.#host.agent.state.tools.flatMap(tool => {
			const own = this.#declaredOwners.get(tool) ?? tool;
			const fields = kept.tools.get(own.name);
			if (!fields) return [];
			const declaration = this.#toolCallSettingsScope.exit(() => toolDeclaration(own));
			return declaration === keptDeclaration(own, fields) ? [] : [{ own, declaration }];
		});
		if (altered.length === 0) return { movers: [], kept };
		const declarationsUnder = (values: ReadonlyMap<AnySetting, unknown>): string[] =>
			this.#toolCallSettingsScope.run(
				this.#settingsWith(values, () => true),
				() => altered.map(({ own }) => toolDeclaration(own)),
			);
		const live = altered.map(({ declaration }) => declaration);
		let declared: string[] | undefined;
		const movers = changes.filter(({ setting }) => {
			if (!sameItems(declarationsUnder(new Map([[setting, before.get(setting)]])), live)) return true;
			const others = new Map(before);
			others.delete(setting);
			declared ??= declarationsUnder(before);
			return !sameItems(declarationsUnder(others), declared);
		});
		return { movers, kept };
	}

	/**
	 * The changes of `settingsChange` the bound system prompt moves with, whatever setting it is. A prompt the settings
	 * give now that renders what the base stands for moves with none. One that renders otherwise may do so for
	 * another reason than the change (a context file edited, a repository checked out under the cwd, a tool-set step:
	 * state the change did not set), so each change is judged by what it moves itself ({@link #buildMovers}), from the
	 * value its setting had when the base was built: the one the base's build read ({@link #promptSettingsRead}), else
	 * the one it had when that build was made ({@link #promptUnreadChanges}), though an earlier reload changed it too.
	 * A setting at that value again moves nothing. A setting the prompt surface reads (the eval preludes' gates, the
	 * per-call models, `skillful`) is left out: its change rides the surface's own notices and goes into the prompt
	 * with the next rebuild ({@link #promptSurface}). With `rebuilds` (a listener rebuilds for the change), a render
	 * that moved while no setting a build reads moved it moved through state that listener set before it asked for
	 * the rebuild (a memory recall a Hindsight edit withdrew): each changed setting no build reads moved it, except a
	 * setting the system prompt renders from ({@link cfgSystemPromptInputs}): its listener sets no state that a build
	 * does not read the setting for, so if no build reads it, it moved nothing. Without `rebuilds`, nothing is rendered
	 * unless a setting the base's build read, or the build the base stands in for read ({@link #baseStandIn}),
	 * changed. Gives the render too, undefined when nothing was rendered, and the settings the prompt surface reads,
	 * undefined when they were not derived.
	 */
	async #promptMovers(
		settingsChange: readonly SettingChange[],
		rebuilds: boolean,
	): Promise<{
		movers: SettingChange[];
		render: SystemPromptPreparation | undefined;
		surfaceRead: ReadonlyMap<AnySetting, unknown> | undefined;
	}> {
		const held = this.#heldSettingsRebuild;
		const read = this.#promptSettingsRead;
		const standIn = this.#baseStandIn?.base === this.#baseSystemPrompt ? this.#baseStandIn.settingsRead : undefined;
		const changes = settingsChange.filter(({ setting }) => !held?.before.has(setting));
		// The changes of a setting a build of the base read: without `rebuilds`, only one of them starts a render.
		const candidates = changes.filter(({ setting }) =>
			read.has(setting) ? this.#readAtOtherValue(read, setting) : standIn?.has(setting) === true,
		);
		if (candidates.length === 0 && !rebuilds) return { movers: [], render: undefined, surfaceRead: undefined };
		const surfaceRead = await this.#promptSurfaceReads();
		if (!rebuilds && candidates.every(({ setting }) => surfaceRead.has(setting))) {
			return { movers: [], render: undefined, surfaceRead };
		}
		const rendered = changes.filter(({ setting }) => !surfaceRead.has(setting));
		const base = this.#baseSystemPrompt;
		const render = await this.#prepareBaseSystemPrompt();
		// The prompt the settings give now renders what the base stands for: nothing of it moved.
		if (!render || sameItems(render.systemPrompt, base)) return { movers: [], render, surfaceRead };
		const unread = this.#promptUnreadChanges;
		const built = rendered.map(({ setting, previous }): SettingChange => {
			if (read.has(setting)) return { setting, previous: read.get(setting) };
			return { setting, previous: unread.has(setting) ? unread.get(setting) : previous };
		});
		const movers = await this.#buildMovers(built, render.systemPrompt, render.settingsRead);
		if (movers.length > 0 || !rebuilds) return { movers, render, surfaceRead };
		const liveRead = render.settingsRead ?? NO_SETTINGS;
		const inputs = cfgSystemPromptInputs.sources;
		const stateMovers = built.filter(
			({ setting }) =>
				!read.has(setting) && !standIn?.has(setting) && !liveRead.has(setting) && !inputs.includes(setting),
		);
		return { movers: stateMovers, render, surfaceRead };
	}

	/**
	 * The changes of `changes`, each with its setting's value when the base was built, that the prompt moves with,
	 * given `live`, the prompt a build under the settings now gives, and `liveRead`, the settings that build read
	 * (undefined when its reads were not tracked). A build with the changes set back to those values
	 * ({@link #renderBasePrompt}) tells two kinds of setting apart:
	 * - one the build still reads from the session's own settings, at another value than the base was built with,
	 *   reaches the prompt through state the session keeps in step with it (the workspace roots, the memory backend
	 *   and its recall, the obfuscator, the rules a build registers), which no build sets back: it moves the prompt
	 *   `live` gives;
	 * - any other moves the prompt only where a build with it set back renders otherwise than `live`: alone, or, for
	 *   a setting the prompt renders only beside another changed one, when it alone keeps its value now while the
	 *   others are set back, as {@link #declarationMovers} tells the declarations' movers. A setting the build does
	 *   not read, or reads and renders nothing of (`task.maxConcurrency` without the `task` tool), moves nothing,
	 *   whatever else makes `live` differ from the base. A setting `liveRead` lacks is not set back alone: that build
	 *   reads every other setting at its value now, so it takes the live build's path, never reads it, and gives `live`.
	 */
	async #buildMovers(
		changes: readonly SettingChange[],
		live: readonly string[],
		liveRead: ReadonlyMap<AnySetting, unknown> | undefined,
	): Promise<SettingChange[]> {
		const moving = changes.filter(
			({ setting, previous }) => !settingValuesEqual(previous, setting.get(this.#host.settings)),
		);
		if (moving.length === 0) return [];
		const before = new Map(moving.map(({ setting, previous }) => [setting, previous] as const));
		const setBack = await this.#renderSetBack(before);
		if (!setBack) return [];
		const followed = setBack.settingsRead ?? NO_SETTINGS;
		const rendered = moving.filter(({ setting }) => !followed.has(setting));
		const movers = new Set(moving.filter(({ setting }) => followed.has(setting)));
		if (rendered.length === 1) {
			// The one setting the build renders from its value: the build with every change set back is its own.
			if (!sameItems(setBack.systemPrompt, live)) movers.add(rendered[0]);
		} else if (!sameItems(setBack.systemPrompt, live)) {
			for (const change of rendered) {
				if (liveRead === undefined || liveRead.has(change.setting)) {
					const alone = await this.#renderSetBack(new Map([[change.setting, change.previous]]));
					if (!alone) return [];
					if (!sameItems(alone.systemPrompt, live)) {
						movers.add(change);
						continue;
					}
				}
				const others = new Map(before);
				others.delete(change.setting);
				const kept = await this.#renderSetBack(others);
				if (!kept) return [];
				if (!sameItems(kept.systemPrompt, setBack.systemPrompt)) movers.add(change);
			}
		}
		return moving.filter(change => movers.has(change));
	}

	/** The settings {@link #derivePromptSurface} reads: their changes ride the surface's own notices. */
	async #promptSurfaceReads(): Promise<ReadonlyMap<AnySetting, unknown>> {
		const { read } = await trackSettingsReads(this.#host.settings, async () => this.#derivePromptSurface());
		return read;
	}

	/**
	 * Renders the base prompt a rebuild would give now under a held settings rebuild (the live settings, with the
	 * tools and skill list the held rebuild lists, the prompt's own where the hold moves neither), or takes `render`,
	 * one made for the change just now or one that joins the change the base withholds
	 * ({@link refreshBaseSystemPrompt}), and records it as the build the bound base, or the kept restored transcript
	 * prompt, stands in for ({@link #baseStandIn}). A later rebuild that only renders it again, such as a skill
	 * rediscovery that leaves the prompt's list as it is, then leaves the base and the hold in place. A build that
	 * changes the prompt holds the earlier changes it renders too ({@link #holdEarlierChanges}), told the prompt
	 * surface's reads by `surfaceRead` where the change just now derived them.
	 */
	async #recordHeldSettingsBuild(
		render?: SystemPromptPreparation,
		surfaceRead?: ReadonlyMap<AnySetting, unknown>,
	): Promise<void> {
		const base = this.#baseSystemPrompt;
		const prepared = render ?? (await this.#prepareBaseSystemPrompt());
		if (!prepared || prepared.systemPrompt === base || this.#baseSystemPrompt !== base) return;
		const settingsRead = prepared.settingsRead ?? NO_SETTINGS;
		this.#baseStandIn = { base, build: prepared.systemPrompt, settingsRead };
		if (!sameItems(prepared.systemPrompt, base)) {
			await this.#holdEarlierChanges(prepared.systemPrompt, settingsRead, surfaceRead);
		}
	}

	/**
	 * Commits `render`, a build of this process's, when it has the bytes of the kept restored transcript prompt while
	 * no settings rebuild is held, and returns whether it did. This process's own build then reproduces that prompt,
	 * which withholds nothing from it, so the change that rendered it holds nothing and no notice names a value the
	 * prompt was not written under: the commit settles the restored prompt, or keeps it while it holds settings the
	 * settings notice still puts right ({@link #committedBase}, {@link #settleRestoredPrompt}). A render that keeps the
	 * base ({@link #keptBasePreparation}) renders the build the base stands in for again, so it reproduces nothing.
	 */
	#settleKeptRestoredPrompt(render: SystemPromptPreparation | undefined): boolean {
		const restored = this.#keptRestoredPrompt();
		if (!render || !restored || this.#heldSettingsRebuild || render.systemPrompt === restored.base) return false;
		return sameItems(render.systemPrompt, restored.base) && render.commit?.() === true;
	}

	/**
	 * Adds to the held settings rebuild each earlier change that `build`, its build, which read `read`, moves with
	 * ({@link #buildMovers}) and the hold does not hold yet: a setting the base's build read at another value than it
	 * has now ({@link #promptSettingsRead}), or one that build did not read that changed since
	 * ({@link #promptUnreadChanges}), each with the value the base was built under. Such a change moved nothing alone
	 * (a setting the prompt renders only beside another one, changed in a later reload), and the rebuild sends it with
	 * the held change, so the settings notice names it as well ({@link takeSettingsNotice}), and so do the session's
	 * records of the hold ({@link #recordWithheldChange}). An earlier change the build reads and renders nothing of
	 * still moves nothing, and stays unnamed. A setting the prompt surface reads (`surfaceRead`, derived here when not
	 * given) is left out, as {@link #promptMovers} leaves it.
	 */
	async #holdEarlierChanges(
		build: readonly string[],
		read: ReadonlyMap<AnySetting, unknown>,
		surfaceRead?: ReadonlyMap<AnySetting, unknown>,
	): Promise<void> {
		const held = this.#heldSettingsRebuild;
		if (!held) return;
		const builtWith = this.#promptSettingsRead;
		const unread = this.#promptUnreadChanges;
		const earlier: SettingChange[] = [];
		for (const setting of read.keys()) {
			if (held.before.has(setting)) continue;
			const builtUnder = builtWith.has(setting) ? builtWith : unread;
			if (this.#readAtOtherValue(builtUnder, setting)) earlier.push({ setting, previous: builtUnder.get(setting) });
		}
		if (earlier.length === 0) return;
		const surface = surfaceRead ?? (await this.#promptSurfaceReads());
		const movers = await this.#buildMovers(
			earlier.filter(({ setting }) => !surface.has(setting)),
			build,
			read,
		);
		if (this.#heldSettingsRebuild === held) this.#holdMoreSettings(held, movers);
	}

	/** Whether the held settings rebuild runs now ({@link absorbHeldSettingsRebuild}). */
	#heldSettingsRebuildDue(lapsed: boolean): boolean {
		const held = this.#heldSettingsRebuild;
		return held !== undefined && (withheldChangeDue(held, lapsed) || !this.#promptBound);
	}

	/**
	 * Runs the held settings rebuild once it is due ({@link withheldChangeDue}): the prompt cache entry the next
	 * request reads has `lapsed` or cannot be read (a compaction under the hold leaves it unreadable), or the change
	 * is five minutes old, however warm the entry stayed. Runs it too when the prompt
	 * is no longer bound ({@link #holdSettingsRebuild}). A run's `before_agent_start` override built on the held base
	 * is rebased onto the rebuilt one ({@link #rebaseTurnOverride}).
	 */
	absorbHeldSettingsRebuild(lapsed: boolean): Promise<void> {
		// Nothing runs: no wait behind the registry mutations in flight.
		if (!this.#heldSettingsRebuildDue(lapsed)) return Promise.resolve();
		return this.runToolRegistryMutation(async () => {
			if (this.#host.isDisposed() || !this.#heldSettingsRebuildDue(lapsed)) return;
			const replaced = this.#baseSystemPrompt;
			try {
				await this.#absorbHeldSettingsRebuild();
			} finally {
				this.#rebaseTurnOverride(replaced);
			}
		});
	}

	/** Runs a held settings rebuild: the live settings, tool set and skills go into the prompt. */
	async #absorbHeldSettingsRebuild(isCurrent?: () => boolean): Promise<void> {
		const held = this.#heldSettingsRebuild;
		if (!held || isCurrent?.() === false) return;
		const toolNames = held.reconcile ? [...this.#enabledAfterHold(held)] : undefined;
		// The rebuild commits the live state, whatever the base stood in for.
		const standIn = this.#baseStandIn;
		this.#baseStandIn = undefined;
		try {
			await this.#runReleasingHold(held, async () => {
				if (toolNames) {
					// The forced apply ends the hold and activates the tools it enables.
					await this.#applyToolSet(toolNames, true, undefined, isCurrent);
				} else {
					const prepared = await this.#prepareBaseSystemPrompt(isCurrent);
					prepared?.commit?.();
				}
				if (isCurrent?.() === false) throw new DOMException("Model selection superseded", "AbortError");
			});
		} catch (error) {
			if (isCurrent?.() !== false) throw error;
			this.#baseStandIn ??= standIn;
		}
	}

	/**
	 * Builds the hidden notice of a held settings change: each changed setting with the value the model was told of
	 * it and the value now set (a credential's values withheld), the tools the change disabled, whose calls are
	 * refused, with whether the request still lists them, the tools it enables at the rebuild, and when the rebuild
	 * comes at the latest. Gives only what changed since the change's last notice on the current branch, both ways: a
	 * tool that notice gave as disabled that runs again, and one it gave as enabled that the rebuild no longer brings;
	 * a branch the change's notices are not on (`/tree` to an earlier reply, a switch to another session) gets the
	 * whole change. The change is a held settings rebuild's, else the settings a kept restored transcript prompt
	 * withholds ({@link #restoreTranscriptPrompt}). What the notices of every other change in `messages` gave counts as
	 * told ({@link #heldSettingStarts}): a setting at the value the newest of them gave it, and the tools they gave
	 * as disabled or as available after the rebuild. So the change's first notice also puts right what they told that
	 * is no longer so, as {@link #releasedSettingsNotice} does while no change is withheld: a setting whose value
	 * differs now (one set back before a restart, or after a hold that ended before a notice of its last state went
	 * out), a tool they gave as disabled that runs here, and one they gave as available after the rebuild that is not
	 * here. Such a setting is named apart from the held ones, as in effect, unless the base prompt was built with
	 * another value of it: the request's prompt and tools follow it already. A setting the change holds whose value now
	 * a notice of a change that ended gave is named too, from the value the prompt was built with: that notice gave
	 * another change's time, and this change gives its own. Whether the request lists a disabled tool is read from its
	 * tool list, and from the `xd://` listing its `systemPrompt` and the mount notices among `xdevNotices` give it
	 * ({@link #nextRequestXdevNames}).
	 */
	takeSettingsNotice(
		messages: readonly AgentMessage[] = this.#host.agent.state.messages,
		xdevNotices: readonly AgentMessage[] = messages,
		systemPrompt: readonly string[] = this.#host.agent.state.systemPrompt,
	): CustomMessage<SettingsNoticeDetails> | undefined {
		if (isAppendOnlyModel(this.#host.model())) return undefined;
		const rebuild = this.#heldSettingsRebuild;
		const held = rebuild ?? this.#keptRestoredPrompt();
		const earlier = this.#earlierNoticesTold(messages, held?.id);
		if (!held) return this.#releasedSettingsNotice(earlier);
		const told = this.#settingsNoticeTold(held, messages);
		const values = new Map(told?.values);
		// A setting the base was built with at another value than it has now goes out with the rebuild, whether the
		// change holds it or not; the prompt and tools the request carries follow every other one already, a setting the
		// change holds that was set back to the value the base was built with among them.
		const read = this.#promptSettingsRead;
		const waiting: [AnySetting, unknown][] = [];
		const settled: [AnySetting, unknown][] = [];
		// The holds the change goes on from ({@link #continuedHolds}), read at most once for the notice.
		const continued = once(() => this.#continuedHolds(held));
		for (const start of this.#heldSettingStarts(held, earlier, continued)) {
			const [setting] = start;
			const builtOtherwise = this.#readAtOtherValue(held.before.has(setting) ? held.before : read, setting);
			if (builtOtherwise) waiting.push(start);
			else settled.push(start);
		}
		const heldChanges = this.#settingChanges(waiting, values);
		const releasedChanges = this.#settingChanges(settled, values);
		// Without a notice of its own on the branch, the change goes on from what the other changes' notices told, but
		// for a tool the held rebuild disables or brings again that the notice of a change that ended gave so: that
		// notice gave that change's time, and this change gives its own. A notice of the change it goes on from, whose
		// time it keeps, stays told ({@link #continuedHolds}).
		const toolToldStands = (name: string, again: boolean | undefined): boolean => {
			if (!again) return true;
			const hold = earlier.toolsGivenBy.get(name);
			return hold !== undefined && continued().has(hold);
		};
		const toldDisabled =
			told?.disabledTools ??
			earlier.disabledTools.filter(name => toolToldStands(name, rebuild?.disabledTools.has(name)));
		const toldEnabled =
			told?.enabledTools ??
			earlier.enabledTools.filter(name => toolToldStands(name, rebuild?.enabledTools.has(name)));
		let disabledTools: readonly string[];
		let enabledTools: readonly string[];
		if (rebuild) {
			// What the notices told that the rebuild still does stays told (a hold without a notice of its own goes on
			// from what the other changes' notices told): a tool given as disabled it does not bring back, and one given
			// as available after the rebuild that it brings.
			const after = this.#enabledAfterHold(rebuild);
			disabledTools = [
				...new Set([...rebuild.disabledTools.keys(), ...toldDisabled.filter(name => !after.has(name))]),
			];
			enabledTools = [...new Set([...rebuild.enabledTools.keys(), ...toldEnabled.filter(name => after.has(name))])];
		} else {
			// A kept restored prompt refuses no call and holds no tool back: a tool given as disabled runs again once it
			// is enabled here, and one given as available after the rebuild comes only if it is.
			const enabled = new Set(this.getEnabledToolNames());
			disabledTools = toldDisabled.filter(name => !enabled.has(name));
			enabledTools = toldEnabled.filter(name => enabled.has(name));
		}
		const tools = {
			disabledTools: disabledTools.filter(name => !toldDisabled.includes(name)),
			reenabledTools: toldDisabled.filter(name => !disabledTools.includes(name)),
			enabledTools: enabledTools.filter(name => !toldEnabled.includes(name)),
			noLongerEnabledTools: toldEnabled.filter(name => !enabledTools.includes(name)),
		};
		if (
			heldChanges.changes.length === 0 &&
			releasedChanges.changes.length === 0 &&
			Object.values(tools).every(names => names.length === 0)
		) {
			return undefined;
		}
		held.notices.push({ values, disabledTools, enabledTools });
		const xdevNames =
			tools.disabledTools.length > 0 ? this.#nextRequestXdevNames(xdevNotices, systemPrompt) : undefined;
		const given = [...heldChanges.given, ...releasedChanges.given];
		return settingsNoticeMessage(heldChanges.changes, given, tools, held.id, held.notices.length - 1, {
			rebuildBy: withheldChangeDeadline(held),
			releasedChanges: releasedChanges.changes,
			unlistedTools: xdevNames ? tools.disabledTools.filter(name => !this.#requestListing(name, xdevNames)) : [],
		});
	}

	/** What `held`'s newest settings notice in `messages` told the model; undefined when none is there. */
	#settingsNoticeTold(held: HeldSettings, messages: readonly AgentMessage[]): SettingsNoticeState | undefined {
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (message.role !== "custom" || message.customType !== SETTINGS_NOTICE_MESSAGE_TYPE) continue;
			const details = message.details;
			if (isRecord(details) && details.hold === held.id && typeof details.notice === "number") {
				return held.notices[details.notice];
			}
		}
		return undefined;
	}

	/**
	 * Where each setting a settings notice or a refusal of `held`, the change the base withholds, names starts
	 * ({@link noticedSettingStarts}). A value a notice of another change (`earlier`) gave a setting `held` holds stands
	 * while the setting has another value now, so the change is named from it, or while that notice is one of the
	 * change `held` goes on from ({@link #continuedHolds}), whose time that prompt keeps. Otherwise that notice's change
	 * ended, and the value it gave, which the setting has now, went out by that change's time as far as the model
	 * knows; but `held`'s prompt is written without it, and it goes out by `held`'s time. So the setting starts at the
	 * value that prompt was built with, and the notice names it with `held`'s time. `continued` gives the holds of the
	 * change `held` goes on from, which a caller that reads them as well passes, read once.
	 */
	#heldSettingStarts(
		held: WithheldChange & HeldSettings,
		earlier: EarlierNoticesTold,
		continued: () => ReadonlySet<string> = once(() => this.#continuedHolds(held)),
	): Map<AnySetting, unknown> {
		return noticedSettingStarts(
			held.before,
			earlier,
			(setting, told, hold) =>
				!settingValuesEqual(told, setting.get(this.#host.settings)) ||
				(hold !== undefined && continued().has(hold)),
		);
	}

	/**
	 * The holds ({@link SettingsNoticeDetails.hold}) of the change `held` goes on from, whose notices gave its time: an
	 * earlier process's change, whose records the kept restored transcript prompt `held` withholds holds
	 * ({@link RecordedHold.holds}). None for a change of this process's own.
	 */
	#continuedHolds(held: WithheldChange & HeldSettings): ReadonlySet<string> {
		return this.#keptRestoredPrompt()?.id === held.id
			? (this.#recordedHold(held.digest)?.holds ?? NO_HOLDS)
			: NO_HOLDS;
	}

	/**
	 * Each setting of `starts` whose value differs now from the one the model was told of it, as a settings notice
	 * and the held-tool refusal name it: from the value `told` gives it, else from its start
	 * ({@link #heldSettingStarts}). Gives each but a credential with its value now too, as the notice records it,
	 * and sets that value in `told`.
	 */
	#settingChanges(
		starts: Iterable<readonly [AnySetting, unknown]>,
		told: Map<AnySetting, unknown>,
	): { changes: SettingChangeView[]; given: HeldSettingRecord[] } {
		const changes: SettingChangeView[] = [];
		const given: HeldSettingRecord[] = [];
		for (const [setting, start] of starts) {
			const known = told.has(setting) ? told.get(setting) : start;
			const value = setting.get(this.#host.settings);
			if (settingValuesEqual(value, known)) continue;
			changes.push(settingChangeView(setting, known, value));
			if (!setting.isCredential) given.push(heldSettingRecord(setting, value));
			told.set(setting, value);
		}
		return { changes, given };
	}

	/**
	 * The hidden notice of what the settings notices in the context told the model that no longer holds, while no
	 * change is withheld (`earlier`, the notices of every change): a change they described ended before a notice of
	 * its last state went out (it was set back, then its held rebuild came due before the next request, or a resumed
	 * process did not keep the transcript's prompt). It names each setting they gave a value the live setting no longer
	 * has, each tool they gave as disabled that is enabled now, and each tool they gave as available after the rebuild
	 * that is not, under the newest notice's change, so the next request counts it as told. Undefined when nothing
	 * they told is contradicted; a credential, whose value no notice records, and a setting this process does not know
	 * are left out ({@link noticedSettingStarts}). A process that does not keep the transcript's prompt, which holds a
	 * change whose time has not come, sends that change from its first request ({@link RestoredTranscript.unkeptHold}):
	 * its first notice says so whether or not anything else is contradicted, names each tool they gave as available
	 * after the rebuild that is enabled as available now, and each they gave as disabled, listed until the rebuild,
	 * that is not enabled as gone now: this process's own build does not list it, and its requests do not declare it.
	 */
	#releasedSettingsNotice(earlier: EarlierNoticesTold): CustomMessage<SettingsNoticeDetails> | undefined {
		const { newest } = earlier;
		if (!newest) return undefined;
		const { changes, given } = this.#settingChanges(noticedSettingStarts(NO_SETTINGS, earlier), new Map());
		const enabled = new Set(this.getEnabledToolNames());
		const restored = this.#restoredTranscript;
		const unkept = restored?.unkeptHold === true;
		const tools = {
			disabledTools: unkept ? earlier.disabledTools.filter(name => !enabled.has(name)) : [],
			reenabledTools: earlier.disabledTools.filter(name => enabled.has(name)),
			enabledTools: unkept ? earlier.enabledTools.filter(name => enabled.has(name)) : [],
			noLongerEnabledTools: earlier.enabledTools.filter(name => !enabled.has(name)),
		};
		if (!unkept && changes.length === 0 && Object.values(tools).every(names => names.length === 0)) return undefined;
		if (restored && unkept) this.#restoredTranscript = { ...restored, unkeptHold: undefined };
		return settingsNoticeMessage(changes, given, tools, newest.hold, newest.notices, undefined);
	}

	/**
	 * What the settings notices in `messages` of every change but `except` told the model, each notice giving what
	 * changed since the one before it ({@link SettingsNoticeDetails}): the value the newest gave each setting it names,
	 * by id, the tools left given as disabled and as available after the rebuild, the newest notice that names a tool
	 * deciding which ({@link applyNoticeToolLists}), the change of each value's and each tool's notice, and the change
	 * the newest notice describes.
	 */
	#earlierNoticesTold(messages: readonly AgentMessage[], except?: string): EarlierNoticesTold {
		const values = new Map<string, unknown>();
		const givenBy = new Map<string, string>();
		const disabledTools = new Set<string>();
		const enabledTools = new Set<string>();
		const toolsGivenBy = new Map<string, string>();
		const counts = new Map<string, number>();
		let hold: string | undefined;
		let notices = 0;
		for (const message of messages) {
			if (message.role !== "custom" || message.customType !== SETTINGS_NOTICE_MESSAGE_TYPE) continue;
			const details = message.details;
			if (!isRecord(details) || typeof details.hold !== "string" || details.hold === except) continue;
			hold = details.hold;
			notices = (counts.get(hold) ?? 0) + 1;
			counts.set(hold, notices);
			if (!isHeldSettingRecords(details.values)) continue;
			for (const { id, value } of details.values) {
				values.set(id, value);
				givenBy.set(id, hold);
			}
			applyNoticeToolLists(disabledTools, enabledTools, details);
			for (const list of [details.disabledTools, details.enabledTools]) {
				if (isStringList(list)) for (const name of list) toolsGivenBy.set(name, hold);
			}
		}
		return {
			values,
			givenBy,
			disabledTools: [...disabledTools],
			enabledTools: [...enabledTools],
			toolsGivenBy,
			newest: hold === undefined ? undefined : { hold, notices },
		};
	}

	/**
	 * Why a call to `name`, bare or `xd://`-prefixed, is refused: a held settings rebuild unregistered it. It names
	 * each setting the change holds that gates the tool (the settings its gate read when the tool was taken away,
	 * {@link #holdRosterChange}) as the settings notice names the change, from the value the model was told of it
	 * before the change's notices ({@link #heldSettingStarts}), and only while its value differs from that one; no
	 * setting of the change that moved another tool, or none. With more than one, each moved a gate the tool needs,
	 * so it says the tool is disabled by one of them. It says where the tool stays listed until the
	 * rebuild in what the request the call answers carries (its tool list, or the `xd://` listing its system prompt and
	 * mount notices give), and nowhere when neither lists it; and gives the time the rebuild comes at the latest.
	 * Undefined for every other tool.
	 */
	heldToolRefusal(name: string): string | undefined {
		const bareName = stripXdUrlPrefix(name);
		const held = this.#heldSettingsRebuild;
		const gates = held?.disabledTools.get(bareName);
		if (!held || !gates) return undefined;
		const { messages, systemPrompt } = this.#host.agent.state;
		const starts = this.#heldSettingStarts(held, this.#earlierNoticesTold(messages, held.id));
		const { changes } = this.#settingChanges(
			[...gates.keys()]
				.filter(setting => held.before.has(setting))
				.map(setting => [setting, starts.get(setting)] as const),
			new Map(),
		);
		const listing = this.#requestListing(bareName, this.#toldXdevNames(messages, systemPrompt));
		return prompt.render(heldToolRefusalPrompt, {
			tool: bareName,
			changes,
			inToolList: listing === "tools",
			inDeviceListing: listing === "devices",
			rebuildBy: withheldChangeDeadline(held),
		});
	}

	/**
	 * Renders the base prompt for `roster`, its tools and the skills it lists, under `candidate`, the prompt surface
	 * its tool getters read. The render reads the session's settings, whatever tool call's settings frame the rebuild
	 * was started in. With `setBack`, each setting there reads its value there where the render reads it through the
	 * frame (a setting the prompt renders from its value alone, a tool description's among them): a build with a
	 * change's settings set back, which shows what the prompt moves with ({@link #buildMovers}). Such a build still
	 * reads from the session's own settings each setting that reaches the prompt through state the session keeps in
	 * step with it, and its `settingsRead` holds those reads alone.
	 */
	#renderBasePrompt(
		rebuildSystemPrompt: SystemPromptRebuilder,
		{ toolNames, tools, xdev, skills }: ListedPromptRoster,
		candidate: PromptSurface,
		setBack?: ReadonlyMap<AnySetting, unknown>,
	) {
		const render = () =>
			this.#promptSurfaceScope.run(candidate, () => rebuildSystemPrompt(toolNames, tools, xdev, skills));
		return setBack
			? this.#toolCallSettingsScope.run(
					this.#settingsWith(setBack, () => true),
					render,
				)
			: this.#toolCallSettingsScope.exit(render);
	}

	/**
	 * A build of the base prompt ({@link #renderBasePrompt}) and the memory publication it renders under: the stamp of
	 * its memory read, else, for a builder that stamps none, the generation read before the render starts.
	 */
	async #renderStampedBasePrompt(
		rebuildSystemPrompt: SystemPromptRebuilder,
		listed: ListedPromptRoster,
		candidate: PromptSurface,
		setBack?: ReadonlyMap<AnySetting, unknown>,
	) {
		const renderStamp = memoryPublicationStamp(this.#host);
		const built = await this.#renderBasePrompt(rebuildSystemPrompt, listed, candidate, setBack);
		return { built, memoryStamp: built.advisorMemory?.stamp ?? renderStamp };
	}

	/**
	 * What a build of the base prompt lists: the active tools, the `xd://` state and the session's prompt skills, or
	 * under a held settings rebuild what that rebuild lists ({@link #absorbHeldSettingsRebuild}): the registry's skills
	 * where it holds a rediscovery, and where it reapplies the enabled set, the tools enabled after it
	 * ({@link #enabledAfterHold}) that the registry has, each at the top level or under `xd://` as that apply places
	 * it ({@link #xdevMountNames}). A build under the hold is so the build the rebuild commits, the prompt that goes out
	 * with the change, which a copy of the session sends ({@link withheldPromptBuild}).
	 */
	#basePromptListed(): ListedPromptRoster {
		const held = this.#heldSettingsRebuild;
		const skills = held?.skills ? this.#skills : undefined;
		const xdev = this.#xdev;
		if (!held?.reconcile) return { toolNames: this.getActiveToolNames(), tools: this.#toolRegistry, xdev, skills };
		const selected = this.#registeredTools(normalizeToolNames(this.#enabledAfterHold(held)));
		const mounted = this.#xdevMountNames(selected, this.#builtInToolNames.has("write"));
		return {
			toolNames: selected.flatMap(({ name }) => (mounted.has(name) ? [] : [name])),
			tools: this.#toolRegistry,
			xdev: xdev && !sameItems([...xdev.mountedNames], [...mounted]) ? { ...xdev, mountedNames: mounted } : xdev,
			skills,
		};
	}

	/**
	 * A build of the base prompt for what it lists ({@link #basePromptListed}) with each setting of `setBack` at its
	 * value there ({@link #renderBasePrompt}); undefined when the session builds no prompt.
	 */
	async #renderSetBack(setBack: ReadonlyMap<AnySetting, unknown>) {
		const rebuildSystemPrompt = this.#rebuildSystemPrompt;
		if (this.#host.isDisposed() || !rebuildSystemPrompt) return undefined;
		const listed = this.#basePromptListed();
		return this.#renderBasePrompt(rebuildSystemPrompt, listed, this.#derivePromptSurface(listed.skills), setBack);
	}

	/**
	 * Renders the base prompt for the current tools, skills and settings; the commit publishes the render with what it
	 * read. With `keepsToldSections`, while the kept restored transcript prompt's change is told in full
	 * ({@link WithheldChange.toldInFull}), a render that differs from the base in the texts of instruction sections
	 * alone ({@link differsInSectionsAlone}) keeps the base: the commit records the render as this process's own build
	 * ({@link #recordOwnBuild}), whose changed sections the instruction-section notices tell, as they tell the build the
	 * restore kept the stored prompt in place of. So does such a render on a bound prompt that withholds no change (a
	 * context file edited in the middle of the session): the prompt the requests sent stays the base, the render is the
	 * build beside it ({@link #releasedBuild}), and the first request after a lapse of the cache entry, a compaction's
	 * included, sends the render ({@link replaceRestoredPromptIfDue}). A render that differs anywhere else commits as
	 * without it. `onPublished` is called at the end of a commit that made the render the base prompt, never from a
	 * commit that keeps a base or carries one forward.
	 */
	async #prepareBaseSystemPrompt(
		isCurrent?: () => boolean,
		{
			keepsToldSections: keepsToldSectionsOption = false,
			joinsHeldChange = false,
			preserveHeldSettings = false,
			onPublished,
			memoryRepair = false,
			onMemoryRefusal,
		}: {
			keepsToldSections?: boolean;
			joinsHeldChange?: boolean;
			preserveHeldSettings?: boolean;
			onPublished?: () => void;
			memoryRepair?: boolean;
			onMemoryRefusal?: (error: unknown) => void;
		} = {},
	): Promise<SystemPromptPreparation | undefined> {
		if (this.#host.isDisposed() || isCurrent?.() === false) return;
		if (!this.#rebuildSystemPrompt) {
			// A session that builds no prompt renders no memory into it: a repair publishes the live clear generation.
			if (!memoryRepair) return;
			const base = this.#baseSystemPrompt;
			const liveStamp = memoryPublicationStamp(this.#host);
			return {
				systemPrompt: base,
				commit: () => {
					if (this.#host.isDisposed() || isCurrent?.() === false) return false;
					if (this.#baseSystemPrompt !== base) return true;
					if (!isPublishedMemoryCurrent(this.#host, liveStamp)) return false;
					this.#rebaseTurnOverride(this.#lastTurnSystemPromptOverride?.base, {
						base,
						strict: true,
						onRefusal: onMemoryRefusal,
					});
					this.#memoryPublication = liveStamp;
					this.#turnMemoryPublication = liveStamp;
					return true;
				},
			};
		}
		// Local alias: closures below cannot observe the field narrowing.
		const rebuildSystemPrompt = this.#rebuildSystemPrompt;
		const activeToolNames = this.getActiveToolNames();
		this.#setActiveToolNames?.(activeToolNames);
		const renderBase = this.#baseSystemPrompt;
		// A kept transcript prompt and its hold share the identity of the base.
		// Leave both in place until the model selection is accepted.
		if (preserveHeldSettings && this.#keptRestoredPrompt()) return;
		const held = preserveHeldSettings ? this.#heldSettingsRebuild : undefined;
		const heldRoster =
			this.#promptRosterHeld && this.#implicitRebuildBinding() !== "free" ? this.#basePromptRoster : undefined;
		if (heldRoster && !held && !memoryRepair) {
			const kept = await this.#prepareHeldRosterPrompt(heldRoster, rebuildSystemPrompt, isCurrent);
			if (kept) return kept;
		}
		// Derive the candidate and run the awaited render inside its scope: the
		// tool getters read the candidate while the prompt renders, so the built
		// prompt and the captured signature describe the same state. Nothing is
		// published to {@link #promptSurface} here — an abandoned, stale or
		// throwing preparation leaves the committed snapshot untouched, and the
		// scope frame (not a rollback write) guarantees no clobbering of a newer
		// winner. Under a held settings rebuild the render lists what that rebuild
		// lists, so it is the build that rebuild commits ({@link #basePromptListed}).
		const listed: ListedPromptRoster = held
			? (this.#basePromptRoster ?? { toolNames: activeToolNames, tools: this.#toolRegistry, xdev: this.#xdev })
			: this.#basePromptListed();
		const candidate = this.#derivePromptSurface(listed.skills);
		// Re-render if the serving route changed while the async build was in flight. The commit records the model
		// the committed render started on ({@link #recordPromptModel}): a switch after the last check, before the
		// commit, leaves the record naming the model the prompt was rendered for, and the switch's sync rebuilds.
		let renderModel = this.#host.model();
		let renderModelKey = this.#promptModelKeyFor(renderModel);
		let rendered = await this.#renderStampedBasePrompt(rebuildSystemPrompt, listed, candidate, held?.before);
		for (let retries = 0; retries < 2; retries++) {
			const liveModel = this.#host.model();
			const liveModelKey = this.#promptModelKeyFor(liveModel);
			if (liveModelKey === renderModelKey || this.#host.isDisposed() || isCurrent?.() === false) break;
			renderModel = liveModel;
			renderModelKey = liveModelKey;
			rendered = await this.#renderStampedBasePrompt(rebuildSystemPrompt, listed, candidate, held?.before);
		}
		const { built, memoryStamp } = rendered;
		const promptTools = activeToolNames
			.map(name => this.#toolRegistry.get(name))
			.filter((tool): tool is AgentTool => tool != null);
		const mountedSignatureTools = [...(this.#xdev?.mountedNames ?? [])].flatMap(name => {
			const tool = this.#toolRegistry.get(name);
			return tool ? [tool] : [];
		});
		const signature = this.#promptSurfaceScope.run(candidate, () =>
			this.#computeAppliedToolSignature(activeToolNames, promptTools, mountedSignatureTools),
		);
		// The keep-or-commit decision against `previousBaseSystemPrompt`, the base the commit replaces: at once, or after
		// a pending prompt apply, whose restore can replace the base this render started from.
		const decide = async (
			previousBaseSystemPrompt: string[],
			disposing?: () => boolean,
		): Promise<SystemPromptPreparation | undefined> => {
			if (preserveHeldSettings && this.#keptRestoredPrompt()) return undefined;
			// Joining a restored hold uses the same preparation as the immediate joining path, not an ordinary
			// rebuild's instruction-section-only keep policy.
			const keepsToldSections = keepsToldSectionsOption && !(joinsHeldChange && this.withholdsPromptChange);
			// A rebuild that renders the build the base stands in for again changes nothing of its own: the base keeps
			// its bytes. Under a held settings rebuild the tool definitions keep theirs too; otherwise they follow this
			// process's state, as its own build's would, but for `eval`'s tool names while the base is the kept restored
			// transcript prompt ({@link #committedSurface}).
			const standIn = this.#baseStandIn;
			if (
				!memoryRepair &&
				standIn?.base === previousBaseSystemPrompt &&
				this.#host.model()?.thinking?.prefixBinding === true
			) {
				if (sameItems(built.systemPrompt, standIn.build)) {
					if (this.#heldSettingsRebuild) {
						return {
							systemPrompt: previousBaseSystemPrompt,
							commit: () => (disposing?.() || !this.#host.isDisposed()) && isCurrent?.() !== false,
						};
					}
					return this.#keptBasePreparation(
						previousBaseSystemPrompt,
						candidate,
						renderModel,
						isCurrent,
						undefined,
						disposing,
					);
				}
				if (
					keepsToldSections &&
					!this.#heldSettingsRebuild &&
					this.#keptRestoredPrompt()?.toldInFull === true &&
					!sameItems(built.systemPrompt, previousBaseSystemPrompt) &&
					differsInSectionsAlone(previousBaseSystemPrompt, built.systemPrompt)
				) {
					return this.#keptBasePreparation(
						previousBaseSystemPrompt,
						candidate,
						renderModel,
						isCurrent,
						built,
						disposing,
					);
				}
			}
			if (
				keepsToldSections &&
				!memoryRepair &&
				this.#promptBound &&
				!isAppendOnlyModel(this.#host.model()) &&
				!this.withholdsPromptChange &&
				!sameItems(built.systemPrompt, previousBaseSystemPrompt) &&
				differsInSectionsAlone(previousBaseSystemPrompt, built.systemPrompt)
			) {
				return this.#keptBasePreparation(
					previousBaseSystemPrompt,
					candidate,
					renderModel,
					isCurrent,
					built,
					disposing,
				);
			}
			// The commit lists what the branch stores for these bytes ({@link #recordBasePromptListing}).
			const listing = held
				? undefined
				: await this.#readPromptListing(systemPromptDigest(built.systemPrompt), "stored prompt post-apply commit");
			return {
				systemPrompt: built.systemPrompt,
				settingsRead: built.settingsRead,
				commit: () => {
					// Publish only to a live, current session whose base this
					// preparation still owns.
					if ((!disposing?.() && this.#host.isDisposed()) || isCurrent?.() === false) return false;
					// A handler may have rebuilt policy while this preparation was
					// awaiting its final commit: its own lifecycle published its own
					// snapshot, so only carry the prompt forward.
					if (this.#baseSystemPrompt !== previousBaseSystemPrompt) return true;
					if (!isPublishedMemoryCurrent(this.#host, memoryStamp)) {
						this.#host.setAdvisorMemoryPrompt?.(undefined);
						return false;
					}
					if (memoryRepair) {
						this.#rebaseTurnOverride(this.#lastTurnSystemPromptOverride?.base, {
							base: built.systemPrompt,
							strict: true,
							onRefusal: onMemoryRefusal,
						});
					}
					this.#baseSystemPrompt = memoryRepair
						? built.systemPrompt
						: this.#committedBase(built.systemPrompt, built.settingsRead);
					const published = this.#publishBuild(built.systemPrompt, built.advisorMemory, memoryStamp);
					if (memoryRepair) this.#turnMemoryPublication = this.#memoryPublication;
					if (held && standIn?.base === previousBaseSystemPrompt) {
						this.#baseStandIn = { ...standIn, base: this.#baseSystemPrompt };
					}
					if (!held) {
						this.#promptSettingsRead = built.settingsRead ?? NO_SETTINGS;
						this.#promptUnreadChanges = NO_SETTINGS;
					}
					this.#promptSurface = this.#committedSurface(candidate);
					this.#host.clearMemoryPromotionSnapshot();
					if (!sameItems(previousBaseSystemPrompt, this.#baseSystemPrompt)) {
						this.#host.clearInheritedProviderPromptCacheKey();
					}
					this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
					invalidateToolSchemaMetadata(this.#host.agent.state.tools);
					this.#recordPromptModel(renderModel);
					this.#lastAppliedToolSignature = signature;
					if (!held) this.#recordBasePromptListing(activeToolNames, built.xdevCatalogNames, listing);
					if (published) onPublished?.();
					return true;
				},
			};
		};
		this.#deferStoredPromptCommit(built.systemPrompt);
		const pending = this.#promptApplyPlan;
		if (!pending || pending === this.#applyingPromptPlan) return decide(renderBase);
		// Rendered now; the decision waits for the apply, against the base it leaves.
		return {
			systemPrompt: built.systemPrompt,
			settingsRead: built.settingsRead,
			commit: () => {
				if (this.#host.isDisposed() || isCurrent?.() === false || this.#promptApplyPlan !== pending) return false;
				pending.commits.push(async disposing => {
					const joinsHold = joinsHeldChange && this.withholdsPromptChange;
					const render = await decide(this.#baseSystemPrompt, disposing);
					if (joinsHold) {
						if (
							!render ||
							(!disposing?.() && this.#host.isDisposed()) ||
							isCurrent?.() === false ||
							this.#settleKeptRestoredPrompt(render)
						) {
							return;
						}
						await this.#recordHeldSettingsBuild(render);
					} else {
						render?.commit?.();
					}
				});
				pending.signature = signature;
				return true;
			},
		};
	}

	/**
	 * Re-renders a frozen prefix's base prompt against the roster it was
	 * committed with, so a forced rebuild that changes nothing else (a body-only
	 * skill update, an unchanged memory refresh) keeps the held roster change
	 * out of the bound prefix — eval description included — and leaves it to its
	 * notices. Returns `undefined` when the rebuild changes the prompt anyway:
	 * the prefix breaks regardless, so the caller absorbs the live roster. The
	 * render that keeps the base is this process's own build, as the commit records.
	 */
	async #prepareHeldRosterPrompt(
		roster: PromptRoster,
		rebuildSystemPrompt: SystemPromptRebuilder,
		isCurrent: (() => boolean) | undefined,
	): Promise<SystemPromptPreparation | undefined> {
		const previousBaseSystemPrompt = this.#baseSystemPrompt;
		const candidate: PromptSurface = {
			...this.#derivePromptSurface(),
			evalToolNames: this.#promptSurface.evalToolNames,
		};
		const renderModel = this.#host.model();
		const built = await this.#renderBasePrompt(rebuildSystemPrompt, roster, candidate);
		if (!sameItems(built.systemPrompt, previousBaseSystemPrompt)) return undefined;
		return this.#keptBasePreparation(previousBaseSystemPrompt, candidate, renderModel, isCurrent, built);
	}

	/**
	 * A rebuild that keeps `base`, the base prompt it was prepared against: the commit publishes `candidate`, the
	 * surface the tool definitions render from, and what a commit records beside it, `renderModel` (the model the
	 * render started on) included, and leaves the base's bytes. With `render`, a render of this process's own build
	 * that leaves the base its bytes (it has them, or differs from the base in told instruction sections alone), the
	 * commit records it as that build ({@link #recordOwnBuild}).
	 */
	#keptBasePreparation(
		base: string[],
		candidate: PromptSurface,
		renderModel: Model | undefined,
		isCurrent: (() => boolean) | undefined,
		render?: { systemPrompt: string[]; settingsRead?: ReadonlyMap<AnySetting, unknown> },
		disposing?: () => boolean,
	): SystemPromptPreparation {
		return {
			systemPrompt: base,
			commit: () => {
				if ((!disposing?.() && this.#host.isDisposed()) || isCurrent?.() === false) return false;
				if (this.#baseSystemPrompt !== base) return true;
				if (render) this.#recordOwnBuild(render.systemPrompt, render.settingsRead);
				this.#promptSurface = this.#committedSurface(candidate);
				this.#host.clearMemoryPromotionSnapshot();
				this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
				invalidateToolSchemaMetadata(this.#host.agent.state.tools);
				this.#recordPromptModel(renderModel);
				return true;
			},
		};
	}

	/** Stages memory prompt injection; the owning turn commits it together with extension policy. */
	async buildSystemPromptForAgentStart(
		promptText: string,
		isCurrent: () => boolean,
		signal?: AbortSignal,
		staged = false,
	): Promise<SystemPromptPreparation> {
		const turnIsCurrent = isCurrent;
		const memoryStamp = memoryPublicationStamp(this.#host);
		isCurrent = () => turnIsCurrent() && isPublishedMemoryCurrent(this.#host, memoryStamp);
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
			if (staged && memory) return this.#stageMemoryRecall(memory, isCurrent, backend.id);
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
			// message (`adoptMemoryRecall`): a reused one the branch delivered that way, even on resume, and a fresh
			// one after a prefix-bound model answered a prompt sent without it (or while a call sent with that prompt is
			// in flight), where a new block would have the provider write the whole conversation to its cache again
			// and drop its replayed thinking. Each request sends it where its context lacks it, and a prompt rebuild
			// leaves it out of the memory instructions (`recallDelivered`).
			const hidden = memory.reused
				? this.#host.sessionManager.readReducer(recallReducer, { scope: this.#host.memoryRecallScope() })
						.delivered !== undefined
				: this.#promptBound;
			if (hidden) {
				return {
					systemPrompt: this.#baseSystemPrompt,
					memoryNotice: memory.notice,
					commit: () => {
						if (!isCurrent() || !memory.commit()) return false;
						this.#adoptMemoryRecall(memory, { text: injected, hidden: true });
						return true;
					},
				};
			}
			// A reused recall the branch delivered as a system block is in the kept restored transcript prompt already:
			// that prompt goes out as stored, held changes stay held, and the recall is adopted as the block the prompt
			// carries, which every build appends after the memory instructions from now on, as the transcript's first
			// request sent it (the session adopts it from the transcript at startup, so the builds already carry it). The
			// build the restored prompt stands in for takes it in: it goes out with that build, or settles the kept
			// prompt it reproduces ({@link refreshBaseSystemPrompt} with `joinsHeldChange`).
			if (memory.reused && this.#keptRestoredPrompt()) {
				return {
					systemPrompt: this.#baseSystemPrompt,
					memoryNotice: memory.notice,
					commit: () => {
						if (!isCurrent() || !memory.commit()) return false;
						this.#adoptMemoryRecall(memory, { text: injected, hidden: false });
						void this.refreshBaseSystemPrompt(undefined, { joinsHeldChange: true }).catch(error => {
							logger.debug("Prompt rebuild after a reused recall failed", {
								backend: backend.id,
								error: String(error),
							});
						});
						return true;
					},
				};
			}

			let refreshed: SystemPromptPreparation | undefined;
			try {
				// This rebuild renders the live settings, so a held settings rebuild runs first.
				refreshed = await this.runToolRegistryMutation(async () => {
					await this.#absorbHeldSettingsRebuild();
					return this.#prepareBaseSystemPrompt(isCurrent);
				});
			} catch (refreshErr) {
				logger.debug("Memory backend prompt refresh after beforeAgentStartPrompt failed", {
					backend: backend.id,
					error: String(refreshErr),
				});
			}
			if (!isCurrent()) return { systemPrompt: this.#baseSystemPrompt };

			// The recall goes out as the prompt's own last block, which every build appends once it is adopted: a build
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
					this.#host.captureMemoryPromotionSnapshot(currentBase);
					this.#baseSystemPrompt =
						currentBase === preparedBase ? stablePrompt : appendRecallBlock(currentBase, injected);
					this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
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

	#stageMemoryRecall(
		memory: MemoryPromptPreparation,
		isCurrent: () => boolean,
		backendId: string,
	): SystemPromptPreparation {
		const base = this.#baseSystemPrompt;
		const wasBound = this.#promptBound;
		const injected = memory.context;
		const hidden =
			!!injected &&
			(memory.reused
				? this.#host.sessionManager.readReducer(recallReducer, { scope: this.#host.memoryRecallScope() })
						.delivered !== undefined
				: wasBound);
		// A speculative recall cannot release a held tool/settings rebuild. The independent
		// before-model hook still releases due holds.
		const keepRestored = !!(injected && memory.reused && this.#keptRestoredPrompt());
		const systemPrompt = injected && !hidden && !keepRestored ? appendRecallBlock(base, injected) : base;
		const changes = this.#memoryRecallChanges(memory);
		const ownsRecall = () => isCurrent() && memory.canCommit?.() !== false;
		const canCommit = () => ownsRecall() && (!injected || memory.reused === true || wasBound === this.#promptBound);
		return {
			systemPrompt,
			sourceBase: base,
			memoryNotice: memory.notice,
			recall: { hiddenRecall: hidden ? injected : undefined, recallChanges: changes },
			rerender: () => (ownsRecall() ? this.#stageMemoryRecall(memory, isCurrent, backendId) : undefined),
			canCommit,
			commit: () => {
				if (!canCommit() || !memory.commit()) return false;
				this.#host.adoptMemoryRecall(injected ? { text: injected, hidden } : undefined, changes);
				if (systemPrompt !== base) {
					this.#host.captureMemoryPromotionSnapshot(this.#baseSystemPrompt);
					this.#baseSystemPrompt = systemPrompt;
					this.#applyAgentSystemPrompt(systemPrompt);
				}
				if (keepRestored && !hidden) {
					void this.refreshBaseSystemPrompt(isCurrent, { joinsHeldChange: true }).catch(error => {
						logger.debug("Prompt rebuild after a reused recall failed", {
							backend: backendId,
							error: String(error),
						});
					});
				}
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
		const changes = this.#host.sessionManager.readReducer(recallReducer, {
			scope: this.#host.memoryRecallScope(),
		}).changes;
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
	 *      actual `xd://` paths, and the omission flag in catalog order. These are
	 *      the exact values rendered by the global transport guidance; catalog
	 *      churn wholly behind the fallback does not change the prompt.
	 *   4. MCP server instructions text (per server), since `rebuildSystemPrompt`
	 *      embeds these in the appended prompt under "## MCP Server Instructions".
	 *      A server upgrade can change instructions while keeping tools identical.
	 *   5. Sorted names of mounted xd:// skill readers: mounting, unmounting,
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
	 * Inputs NOT covered: tool input schemas; memory instructions read from disk;
	 * and SDK-init-time closure constants in `sdk.ts` (`inlineToolDescriptors`,
	 * `eagerTasks`, `intentField`, `mcpDiscoveryEnabled`). The
	 * closure-captured ones cannot change at runtime regardless of skip behavior.
	 * For everything else, callers must explicitly call {@link refreshBaseSystemPrompt}
	 * after side-effecting changes; see the memory hooks and {@link syncAfterModelChange}.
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
		const mountedMCPProjection = projectMountedMCPXdevGuidance(
			collectMountedMCPToolRoutes(this.#xdev ? listXdevTools(this.#xdev) : []),
		);
		const mountedMCPRouteSegment =
			JSON.stringify({
				mappings: mountedMCPProjection.mappings.map(mapping => [mapping.label, mapping.path] as const),
				hasOmittedMappings: mountedMCPProjection.hasOmittedMappings,
			}) ?? "{}";
		const serverInstructions = this.#getMcpServerInstructions?.();
		let instructionsSegment = "";
		if (serverInstructions && serverInstructions.size > 0) {
			// Sort by server name so transport flap order does not perturb the signature.
			const entries: string[] = [];
			for (const [server, instructions] of serverInstructions) {
				entries.push(`${server}=${instructions}`);
			}
			entries.sort();
			instructionsSegment = entries.join("\u0006");
		}
		// The non-MCP remainder of the xd:// inventory is deliberately NOT part
		// of the signature: its mount/unmount announces itself through the
		// mount notice (`#xdevMountNotice`) rather than rewriting the system prompt, keeping
		// the provider cache prefix byte-stable. Mounted MCP routes are the narrow
		// exception above, bounded to the exact projection rendered in the global
		// route guidance so churn wholly behind its fallback does not rebuild.
		// Mounted xd:// readers stay out of the direct inventory, but a mounted
		// skill reader still drives catalog/URI guidance: hash only the sorted
		// names of mounted readers so their mount/unmount/flip rebuilds, while
		// mount churn of capability-less tools keeps the prompt byte-stable.
		const mountedReaderSegment = mountedTools
			.filter(tool => toolReadsSkillUris(tool))
			.map(tool => tool.name)
			.sort()
			.join("\u0002");
		return `${nameSegment}\u0003${descriptionSegment}\u0007${instructionsSegment}\u0008${mountedMCPRouteSegment}\u0009${mountedReaderSegment}`;
	}

	/**
	 * Replace MCP tools in the registry and enable them immediately. Refreshes
	 * are serialized so an older asynchronous prompt rebuild cannot commit
	 * after a newer catalog snapshot. Every connected MCP tool becomes available
	 * (mounted under `xd://` when that transport is active, else top-level);
	 * while vibe mode is active, activation waits for vibe exit.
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
		const previousActiveMcpToolNames = this.getEnabledToolNames().filter(isMCPToolName);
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

		// Connected manager tools become active immediately, except while vibe
		// narrows the active set to the director's tools: then every MCP tool keeps
		// its prior selection and vibe exit activates the manager set. Extension-owned
		// MCP tools always retain their prior selection while both share one registry.
		const vibeActive = this.#installedVibeToolNames.size > 0;
		const retainedActiveMcpToolNames = previousActiveMcpToolNames.filter(
			name => (vibeActive || this.#extensionMcpTools.has(name)) && this.#toolRegistry.has(name),
		);
		const nextActive = [
			...new Set([
				...this.#getActiveNonMCPToolNames(),
				...(vibeActive ? [] : this.#mcpManagerToolNames),
				...retainedActiveMcpToolNames,
			]),
		];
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
