import type {
	Agent,
	AgentMessage,
	AgentTool,
	AgentToolContext,
	StreamFn,
	ThinkingLevel,
} from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	Context,
	Effort,
	ImageContent,
	Message,
	MessageAttribution,
	Model,
	OAuthAccountSummary,
	ServiceTierByFamily,
	SimpleStreamOptions,
	ToolChoice,
} from "@oh-my-pi/pi-ai";
import type { postmortem } from "@oh-my-pi/pi-utils";
import type { AdvisorConfig } from "@oh-my-pi/pi-tui/overlays/advisor-config";
import type { AsyncJob, AsyncJobDeliveryState, AsyncJobManager, AsyncJobManagerApi } from "../async";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { AgentDefinition } from "../task/types";
import type { AgentRegistryApi } from "../registry/agent-registry";
import type { SessionAccountPoolScope } from "../config/account-pools";
import type { ModelRegistry } from "../config/model-registry";
import type { PromptTemplate } from "../config/prompt-templates";
import type { AnySetting } from "../config/registry";
import type { Settings } from "../config/settings";
import type { SkillsSettings } from "../extensibility/settings";
import type { CursorMcpResourceAdapter } from "../cursor";
import type { RawSseDebugBuffer } from "@oh-my-pi/pi-tui/apps/debug/raw-sse-buffer";
import type { EvalPreludeDefinition } from "../eval/preludes";
import type { TtsrManager } from "../export/ttsr";
import type { LoadedCustomCommand } from "../extensibility/custom-commands";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { ExtensionPathEntry, ExtensionRunner, PreparedExtension } from "../extensibility/extensions";
import type { AgentSession } from "./agent-session";
import type { CacheWarmer } from "./cache-warmer";
import type { DateCwdReminderInjector } from "./date-cwd-reminder";
import type { FailuresAfterCommit } from "./failures-after-commit";
import type { ContextUsage } from "../extensibility/extensions/types";
import type { SkillDescriptionCatalog } from "../extensibility/skill-descriptions";
import type { Skill, SkillWarning } from "../extensibility/skills";
import type { FileSlashCommand } from "../extensibility/slash-commands";
import type { SecretObfuscator } from "../secrets/obfuscator";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import type { JobWidgetView } from "@oh-my-pi/pi-tui/tools/job-widget";
import type { ToolSession } from "../tools";
import type { XdevState } from "../tools/xdev";
import type { SnapshotPublication } from "../utils/published-snapshot";
import type { CodexAutoRedeemCoordinator } from "./codex-auto-reset";
import type { LivePromptBuild } from "./session-entries";
import type { SettingsGatedToolDelta, SystemPromptRebuilder } from "./session-tools";
import type { CostGateApi } from "./cost-gate";
import type { SessionManager } from "./session-manager";
import type { CustomMessage } from "./messages";
import type { ModelCandidates } from "./retry-fallback-chains";

/** Maximum time the interactive shutdown path waits for Mnemopi consolidation. */
export const SHUTDOWN_CONSOLIDATE_BUDGET_MS = 1_500;

/**
 * How a dispose ends the jobs the session owns (its eval `agent()` handles, its workpool
 * batches), whose subagents read the kind from the abort reason: `"stop"` stops them, so
 * their subagents end with the session and `omp --restore` leaves them; `"shutdown"` cuts
 * them off with the job manager's shutdown reason, so the task executor parks their
 * subagents and `omp --restore` goes on with them.
 */
export type OwnedJobsEnd = "stop" | "shutdown";

/** Options controlling session disposal. */
export interface AgentSessionDisposeOptions {
	mnemopiConsolidateTimeoutMs?: number;
	/**
	 * Deadline for the settle/drain wait before the terminal memory release
	 * (default 5s). The bounded-teardown paths (signal handlers, tests) may
	 * shorten it; late event handlers are still finalized after they settle.
	 */
	drainTimeoutMs?: number;
	/**
	 * Postmortem reason that triggered this dispose (signal/fatal teardown
	 * paths). When set, the persisted `session_exit` diagnostic records it
	 * instead of the generic `"dispose"` used for normal programmatic disposal
	 * (`/quit`, test teardown, subagent completion). Every reason but `MANUAL`
	 * and `SIGINT` (the process exit, a subagent cut off by its owner's
	 * shutdown, a SIGTERM, a fatal error) also records a turn still in flight as
	 * interrupted, so `omp --restore` goes on with it. `SIGINT` (Ctrl+C in print
	 * or JSON mode) stops the turn, as Esc does, and `omp --restore` leaves it.
	 */
	reason?: postmortem.Reason;
	/**
	 * How this dispose ends what the session still runs: its turn, also one waiting to retry,
	 * and the jobs it owns ({@link OwnedJobsEnd}). Only the process exit cuts them off: every
	 * dispose while the process goes on says `"stop"`, and a dispose that names none cuts them
	 * off, as `"shutdown"` does. A top-level session's dispose passes its kind on to every job
	 * left on the job manager it owns. At the process exit (a session that binds process state
	 * and does not say `"stop"`) it passes it on to the agents the lifecycle teardown releases;
	 * any other end releases the agents under the session once its turn and jobs have stopped,
	 * and stops them unless it says `"shutdown"`.
	 * Apart from {@link reason}, so the process teardown cuts off an idle subagent's jobs
	 * while its `session_exit` record stays a plain dispose.
	 */
	ownedJobsEnd?: OwnedJobsEnd;
	/**
	 * When the final close fails, keep the conversation in memory (the agent's messages and the session
	 * manager's entries) instead of releasing it, also after the send of a close the store refused for an
	 * outage lands or ends (the session manager is sealed with `keepEntries`). The interactive mode sets
	 * it: after a failed teardown it stays open, so its user can still `/export` or `/dump` the session the
	 * store did not take. Every other caller releases it, as after a close that lands.
	 */
	keepTranscriptAfterFailedClose?: boolean;
	/**
	 * Called with the session's usage once the active run and its event handlers drained, before the dispose releases
	 * the entries that usage folds: the run's final spend. Not called when the drain hit its deadline (work may still
	 * be unwinding). A session bridged from another thread does not send the callback: its worker calls its own and
	 * returns the usage in the dispose's reply, and the bridge calls this one with it.
	 */
	onFinalUsage?: (usage: SessionFinalUsage) => void;
}

/** A session's usage once its run drained ({@link AgentSessionDisposeOptions.onFinalUsage}). */
export interface SessionFinalUsage {
	/** Total cost of the session's own replies and the task results it folds. */
	cost: number;
	/** The part of `cost` that task results bill. */
	subagentCost: number;
}

/** Listener notified when command metadata changes. */
export type CommandMetadataChangedListener = () => void | Promise<void>;
/** Public summary of an asynchronous job. */
export type AsyncJobSnapshotItem = Pick<
	AsyncJob,
	"id" | "type" | "status" | "label" | "intent" | "startTime" | "endTime" | "agentId" | "ownerId"
> & {
	/** Full command line of a job that runs a process; `label` is cut to 120 characters. */
	command?: string;
	/** One line on what the command does and when it ends, while widgets are on (`JobWidgetRegistry.caption`). */
	caption?: string;
};

/** One async job as a job inspector (the jobs sheet) shows it beyond its snapshot row. */
export interface AsyncJobInspection {
	/** Full command line of a job that runs a process. */
	command?: string;
	/** Directory that command started in. */
	cwd?: string;
	/** Live pids the job's command spawned. */
	pids: readonly number[];
	/** Exit status of a settled command. */
	exitCode?: number;
	/** Output tail while running; the final result or error text once settled. */
	output?: string;
	/** Artifact holding the full output when `output` is cut. */
	artifactId?: string;
	/** The job's live widget (frozen once it settles). */
	widget?: JobWidgetView;
}

/** Snapshot of running, recent, and pending-delivery asynchronous jobs. */
export interface AsyncJobSnapshot {
	running: AsyncJobSnapshotItem[];
	recent: AsyncJobSnapshotItem[];
	delivery: AsyncJobDeliveryState;
}

/** Jobs of an agent and every subagent below it, with the lineage that nests them (see `AgentSession.getAsyncJobTree`). */
export interface AsyncJobTree {
	running: AsyncJobSnapshotItem[];
	recent: AsyncJobSnapshotItem[];
	/** The agent the tree is for; its own jobs are the top level. */
	rootId?: string;
	/** Subagents owning listed jobs, with the ancestors linking them to the root. */
	agents: { id: string; parentId?: string }[];
}

export type { ShakeMode, ShakeResult } from "./shake-types";

/**
 * Prewalk switches an active session one-way from its starting model to a
 * fast/cheap target after implementation begins.
 */
export interface Prewalk {
	target: Model;
	thinkingLevel?: ConfiguredThinkingLevel;
}

/**
 * PlanYolo starts in read-only plan mode, auto-approves the proposal, then
 * switches to a target model for implementation.
 */
export interface PlanYolo {
	target: Model;
	thinkingLevel?: ConfiguredThinkingLevel;
}

/** Details shown when confirming a usage-reserve-triggered model fallback. */
export interface UsageFallbackConfirmation {
	from: string;
	to: string;
	remainingPercent: number | undefined;
}

/**
 * Confirms whether a reserve-triggered model fallback may proceed.
 *
 * Interactive callers use the confirmation details to present the pending
 * route change; aborting `signal` cancels that pending confirmation.
 */
export type UsageFallbackConfirmer = (confirmation: UsageFallbackConfirmation, signal: AbortSignal) => Promise<boolean>;

/** Identifies a retry fallback chain already entered during startup model resolution. */
export interface InitialRetryFallbackState {
	/** Role whose configured primary was unavailable. */
	role: string;
	/** Configured primary selector retained for restoration when it becomes available. */
	originalSelector: string;
	/** Thinking selector configured for the unavailable primary. */
	originalThinkingLevel: ConfiguredThinkingLevel | undefined;
	/**
	 * Picks the primary's level once restoration finds it, for a primary that
	 * was not in the catalog at startup: session creation's own precedence for
	 * a fresh spawn (task effort, `:level`, agent default, the model's own
	 * default level, settings default) on that model, never the level a revived
	 * session persisted while the fallback served.
	 * Replaces `originalThinkingLevel` when set.
	 */
	resolveOriginalThinkingLevel?: (primary: Model) => ConfiguredThinkingLevel | undefined;
	/** Prevent cooldown restoration when startup selected this fallback from live usage health. */
	pinned?: boolean;
}

/** Dependencies and initial state used to construct an AgentSession. */
export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	/**
	 * Live extension-root policy inherited from the owning session. Subagents use
	 * this provider so explicit roots, discovery mode, configured roots, and
	 * provenance survive recursive task discovery.
	 */
	extensionRoots?: () => EffectiveExtensionRoots;
	/**
	 * Parent-imported extension factories rebound to this session's own
	 * ExtensionAPI. Forwarded by session forks (e.g. `/tan`) so the child
	 * re-registers the parent's runtime providers before the SDK's
	 * `syncExtensionSources` prune runs against the shared model registry.
	 */
	preparedExtensions?: readonly PreparedExtension[];
	/**
	 * Source paths of the parent's loaded extensions, each with its scope. Forwarded alongside
	 * {@link preparedExtensions} as the fallback the child rebinds from when a
	 * parent construction path produced no prepared factories (mirrors the task
	 * subagent forward) — keeps the child from building an empty extension set.
	 */
	extensionPaths?: readonly ExtensionPathEntry[];
	/** Raw SDK `additionalExtensionPaths`; used when no inherited root provider exists. */
	additionalExtensionPaths?: readonly string[];
	/** Mirror of `disableExtensionDiscovery`; used when no inherited root provider exists. */
	disableExtensionDiscovery?: boolean;
	/** Cost gate of the session tree; refuses this session's model requests at `session.maxCost`. */
	costGate?: CostGateApi;
	/** The session's spawn policy (an agent's `spawns` frontmatter): which agents it may spawn. Defaults to `*`, any. */
	spawns?: string;
	/** Whether the caller explicitly requested yolo/auto-approve behavior for this session. */
	autoApprove?: boolean;
	/** User-authorized model agents inherited from the parent session for nested delegation. */
	inheritedSessionAgents?: readonly AgentDefinition[];
	/** Models to cycle through with Ctrl+P (from --models flag). */
	scopedModels?: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	/** Initial session thinking selector. */
	thinkingLevel?: ConfiguredThinkingLevel;
	/** Hard ceiling on the session's thinking effort (e.g. a task spawn's `task.maxEffort`-capped hint); every later change, including retry-fallback recovery, is re-clamped to it. */
	thinkingLevelCeiling?: Effort;
	/**
	 * Disable retry fallback, context promotion and usage-aware fallback: the turn retries on, or fails
	 * with, its own model instead. Startup model selection, and the return to the primary after a
	 * startup fallback, are not affected.
	 */
	disableModelFallback?: boolean;
	/** Disable a provider's optional server-side model fallback. */
	disableServerSideFallback?: boolean;
	/**
	 * The one `retry.fallbackChains` key the session's own model walks; no other chain applies to it,
	 * and context promotion is off. A hinted role (the advisor's) keeps its own chain.
	 */
	exclusiveRetryFallbackRole?: string;
	/**
	 * The candidates a list gave the requested model (its role, the list's later models and the tail after the
	 * model's own chain: a spawn's default chain, then the parent's model a task spawn or cold revive names), as
	 * `TurnRecovery.routeCandidates` reads them. They are this session's alone, never read from a shared `Settings`.
	 */
	modelCandidates?: ModelCandidates;
	/** Skip retry.fallbackChains validation at construction; the host calls `validateRetryFallbackChains()` later. */
	deferRetryFallbackValidation?: boolean;
	/**
	 * Override for the unexpected-stop judge verdict budget. Test seam so the
	 * slow-verdict boundary runs in milliseconds; production never sets it.
	 */
	unexpectedStopJudgeTimeoutMs?: number;
	/** Prewalk from the starting model to a fast/cheap target after implementation begins. */
	prewalk?: Prewalk;
	/** Keep `prewalk.auto` away from this session until `/new` (`--no-prewalk`). */
	suppressAutoPrewalk?: boolean;
	/**
	 * Created to run an assignment its owner prompts once setup finishes (task executor spawns).
	 * Until the first prompt, IRC messages never wake a turn the assignment would miss; see
	 * `AgentSession.#wakeForIrc`.
	 */
	awaitingAssignment?: boolean;
	/** Force read-only plan mode at start, auto-approve, then switch to the target. */
	planYolo?: PlanYolo;
	/** Initial per-family service tiers for the live session. */
	serviceTierByFamily?: ServiceTierByFamily;
	/** Prompt templates for expansion. */
	promptTemplates?: PromptTemplate[];
	/** File-based slash commands for expansion. */
	slashCommands?: FileSlashCommand[];
	/** Extension runner created with wrapped tools. */
	extensionRunner?: ExtensionRunner;
	/**
	 * Prompt-cache warmer owned by the main agent loop. The session arms it per
	 * main-loop request, settles it when the agent run finishes, and invalidates
	 * it when the context changes; side-channel requests never arm it.
	 */
	cacheWarmer?: CacheWarmer;
	/** Returns the current enabled eval prelude definitions. */
	getEvalPreludes?: () => readonly EvalPreludeDefinition[];
	/** Tool bridge context used by user-initiated Python cells to project enabled eval preludes. */
	evalToolSession?: ToolSession;
	/** Loaded skills already discovered by the SDK. */
	skills?: readonly Skill[];
	/** Frozen routing hints shared with the system prompt and later skillful notices. */
	skillDescriptions?: SkillDescriptionCatalog;
	/** Skill loading warnings already captured by the SDK. */
	skillWarnings?: SkillWarning[];
	/** Whether runtime reloads may rediscover disk-backed skills. */
	skillsReloadable?: boolean;
	/**
	 * The skill snapshot publication of the startup that made this top-level session (`publishActiveSkills`): the
	 * session publishes each later skill list through it, so a list it publishes before that startup fails goes with
	 * it, and one it publishes while another startup's publication is on top shows once that one fails. Without it, a
	 * top-level session replaces the snapshot outright.
	 */
	skillsPublication?: SnapshotPublication<readonly Skill[]>;
	/**
	 * A fixed `skills` snapshot was forwarded for perf (subagent inheriting
	 * its parent's discovery), not to freeze the set: `discoverStartupSkillPaths`
	 * still merges directories the subagent's own `resources_discover`
	 * handlers contribute at its own startup into the inherited snapshot.
	 */
	mergeDiscoveredSkillPaths?: boolean;
	/** Custom TypeScript slash commands. */
	customCommands?: LoadedCustomCommand[];
	skillsSettings?: SkillsSettings;
	/** Whether this session may start memory backends. Defaults to true. */
	memoryEnabled?: boolean;
	/** Agent directory used when changing memory backends in a live session. */
	memoryAgentDir?: string;
	/** Recursion depth used to suppress live backend replacement in subagents. */
	memoryTaskDepth?: number;
	/** Creates built-in memory tools for the current backend. */
	createMemoryTools?: () => Promise<AgentTool[]>;
	/** Creates the private `think` scratchpad tool for runtime setting changes. */
	createThinkTool?: () => Promise<AgentTool | null>;
	/** Model registry for API key resolution and model discovery. */
	modelRegistry: ModelRegistry;
	/**
	 * Whether `switchSession` may open a session whose saved models cannot be
	 * restored, keeping the current model and warning, instead of throwing
	 * `Could not restore model <provider/id>`. `retry.modelFallback: false`
	 * still forbids it. `createAgentSession` sets this from `hasUI` and its
	 * `allowSessionModelFallback` option. Default: false.
	 */
	allowSessionModelFallback?: boolean;
	/**
	 * `false` when the extension UI context cannot reach a human: ACP installs one
	 * for every client, but without form elicitation its prompts resolve empty.
	 * Saved-reset consent then takes its no-prompt-UI path. `createAgentSession`
	 * passes its `interactivePrompts` option. Default: true.
	 */
	interactivePrompts?: boolean;
	/** Whether the startup model may be replaced by refreshed same-selector registry metadata. */
	rebindModelAfterDiscovery?: boolean;
	/** Tool registry for LSP and settings. */
	toolRegistry?: Map<string, AgentTool>;
	/** Creates tools registered only while vibe mode is active. */
	createVibeTools?: () => AgentTool[];
	/** Names whose current registry entry is the built-in implementation. */
	builtInToolNames?: Iterable<string>;
	/** MCP names whose initial registry entries came from the manager snapshot. */
	mcpManagerToolNames?: Iterable<string>;
	/** Reconcile browser MCP connections after browser prelude availability changes. */
	reconcileBrowserMcpFilter?: (enabled: boolean) => Promise<CustomTool[]>;
	/** Updates tool-session predicates from the live active tool set. */
	setActiveToolNames?: (names: Iterable<string>) => void;
	/** Registers the built-in write transport when it is needed at runtime. */
	ensureWriteRegistered?: () => Promise<boolean>;
	/** Reports whether the registered write tool is currently transport-only. */
	isDeviceOnlyWrite?: () => boolean;
	/** Switches the registered write tool between transport-only and full access. */
	setDeviceOnlyWrite?: (enabled: boolean) => void;
	/** Previews the full-write description without changing execution access. */
	setPendingFullWriteDescription?: (enabled: boolean) => void;
	/** Registers the hidden `goal` tool when goal mode is enabled at runtime. */
	ensureGoalRegistered?: () => Promise<boolean>;
	/** Re-resolves settings-gated tools against live settings; driven by `SessionTools.reconcileBuiltinTools`. */
	reconcileSettingsGatedTools?: (isBuiltIn: (name: string) => boolean) => Promise<SettingsGatedToolDelta>;
	/** Current session pre-LLM message transform pipeline. */
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => AgentMessage[] | Promise<AgentMessage[]>;
	/** Provider request transform applied after message conversion. */
	transformProviderContext?: (context: Context, model: Model) => Context | Promise<Context>;
	/**
	 * Builds one advisor's provider request transform. Each advisor is its own
	 * conversation, so it gets its own transform state (the date/cwd reminder).
	 * Without it, advisors share {@link transformProviderContext}.
	 */
	createAdvisorTransformProviderContext?: () => (context: Context, model: Model) => Context | Promise<Context>;
	/**
	 * The date/cwd reminder injector {@link transformProviderContext} applies. A
	 * compaction tells it which turns the history still holds, so it keeps nothing
	 * for the turns the compaction cut.
	 */
	dateCwdReminder?: DateCwdReminderInjector;
	/** Stream wrapper for side-channel requests. */
	sideStreamFn?: StreamFn;
	/** Stream wrapper for advisor requests. */
	advisorStreamFn?: StreamFn;
	/** Shared saved-reset coordinator; defaults process-wide so concurrent Codex/Claude sessions cannot double-spend. Inject a fresh one in tests. */
	codexResetCoordinator?: CodexAutoRedeemCoordinator;
	/** Provider payload hook used by the active session request path. */
	onPayload?: SimpleStreamOptions["onPayload"];
	/** Provider response hook used by the active session request path. */
	onResponse?: SimpleStreamOptions["onResponse"];
	/** Raw SSE hook used by the active session request path. */
	onSseEvent?: SimpleStreamOptions["onSseEvent"];
	/** Per-session raw SSE diagnostic buffer. */
	rawSseDebugBuffer?: RawSseDebugBuffer;
	/**
	 * Current session message-to-LLM conversion pipeline, for a request to `model` (a side request's route; by
	 * default the agent's model): its images go out as that model reads them.
	 */
	convertToLlm?: (messages: AgentMessage[], model?: Model) => Message[] | Promise<Message[]>;
	/** System prompt builder that can consider tool availability. */
	rebuildSystemPrompt?: SystemPromptRebuilder;
	/** Each setting the startup system prompt's build read, with the value it read: a bound prompt holds their changes. */
	baseSettingsRead?: ReadonlyMap<AnySetting, unknown>;
	/**
	 * Digest of the prompt inputs the operator gives explicitly, or undefined when they cannot be compared; a
	 * resumed transcript's stored prompt is sent again only while it is unchanged, or while {@link operatorFrameDigest}
	 * is.
	 */
	operatorPromptDigest?: string;
	/**
	 * Digest of the operator's prompt inputs but the appended text (the system prompt, the custom system prompt and
	 * the template), or undefined when they cannot be compared: a resumed transcript's stored prompt is sent again
	 * while it is unchanged, the appended text's changed sections told to the model at the request's tail.
	 */
	operatorFrameDigest?: string;
	/**
	 * The session a `/tan` clone forks while that session withholds a change (`TanCommandController`): the clone's
	 * fixed system prompt is that session's build, so a prompt the copied transcript stores is restored under that
	 * session's operator inputs, not the clone's.
	 */
	tanParent?: AgentSession;
	/**
	 * A `/tan` clone's parent's live build ({@link AgentSession.livePromptBuild}), beside the clone's fixed system
	 * prompt: the live texts of the instruction sections the clone's notices tell while its base has the bytes of the
	 * parent's.
	 */
	livePromptBuild?: LivePromptBuild;
	/** Tools mounted under `xd://`, for `/tools` display. */
	getXdevToolEntries?: () => Array<{ name: string; summary: string }>;
	/** `xd://` presentation state backed by the canonical tool map. */
	xdev?: XdevState;
	/** Names pinned top-level during runtime repartitioning. */
	presentationPinnedToolNames?: ReadonlySet<string>;
	/** Accessor for live MCP server instructions. */
	getMcpServerInstructions?: () => Map<string, string> | undefined;
	/** Installs a host-owned MCP instructions source; see {@link AgentSession.setMcpServerInstructionsSource}. */
	setMcpServerInstructionsSource?: (source: (() => Map<string, string> | undefined) | undefined) => void;
	/** Time-traveling stream-rule manager. */
	ttsrManager?: TtsrManager;
	/** Secret obfuscator for provider and edit content. */
	obfuscator?: SecretObfuscator;
	/** Logical owner for retained eval kernels created by this session. */
	evalKernelOwnerId?: string;
	/** Async job manager owned and disposed by this session. */
	ownedAsyncJobManager?: AsyncJobManager;
	/** Async job manager visible to this session. */
	asyncJobManager?: AsyncJobManagerApi;
	/** Registry identity used for IRC routing. */
	agentId?: string;
	/**
	 * Session-instance id the session starts with (`session/session-instance.ts`): the one its registry
	 * record was pre-registered with, which a revive of that exact parked record carries over. Omitted, the
	 * session mints one.
	 */
	instanceId?: string;
	/** Whether this is a top-level or subagent session. */
	agentKind?: "main" | "sub";
	/** Registry whose awaits table records this agent blocked on the user while a dialog waits for their answer. */
	agentRegistry?: AgentRegistryApi;
	/** Provider-facing session ID override. */
	providerSessionId?: string;
	/** OAuth account pools enforced on the session's key lookups; the session lifts them on dispose. */
	accountPoolScope?: SessionAccountPoolScope;
	/** Whether the provider prompt-cache key was explicit or fork-inherited. */
	providerPromptCacheKeySource?: "explicit" | "fork";
	/** Full advisor toolset built against an advisor-scoped tool session. */
	advisorTools?: AgentTool[];
	/**
	 * Build a `grep` honoring a Cursor `pi_grep` frame's own context width and
	 * match cap, against the advisor-scoped tool session. Without it an advisor
	 * running on Cursor silently drops both fields.
	 */
	advisorCreateGrepTool?(options: { context?: number; totalMatchLimit?: number }): AgentTool | undefined;
	/**
	 * Build the `replace`-mode `edit` a Cursor `pi_edit` frame needs, against the
	 * advisor-scoped tool session. The advisor's ordinary instance follows the
	 * configured `edit.mode` and rejects the frame's `old_string`/`new_string` args.
	 */
	advisorCreateEditTool?(): AgentTool | undefined;
	/**
	 * The execute-time context the advisor's bridge tools resolve approval from.
	 *
	 * `ExtensionToolWrapper` reads `tools.approvalMode`, per-tool
	 * `tools.approval.<tool>` policies and `autoApprove` only from this context;
	 * with none it fails closed to `always-ask` with empty policies (no user
	 * grant), so a bridge tool that needs a prompt cannot run unattended.
	 */
	advisorGetToolContext?: () => AgentToolContext | undefined;
	/**
	 * The live MCP connections the advisor's Cursor resource frames answer from.
	 *
	 * Advisors share the session's connections and may be granted tools from
	 * those same servers; without this their `list_mcp_resources` reports an
	 * empty catalog and every `read_mcp_resource` a `not_found`.
	 */
	advisorMcpResources?: CursorMcpResourceAdapter;
	/** Preloaded watchdog prompt content for the advisor. */
	advisorWatchdogPrompt?: string;
	/** Shared advisor instructions loaded from WATCHDOG.yml. */
	advisorSharedInstructions?: string;
	/** Shared non-blocker budget from top-level WATCHDOG.yml maxNotesPerUpdate. */
	advisorSharedMaxNotesPerUpdate?: number;
	/** Project context rendered for advisor sessions. */
	advisorContextPrompt?: string;
	/** Memory backend developer instructions rendered for advisor sessions. */
	advisorMemoryPrompt?: string;
	/** Advisors discovered from WATCHDOG.yml. */
	advisorConfigs?: AdvisorConfig[];
	/** Config problems collected during WATCHDOG.yml discovery. */
	advisorConfigWarnings?: string[];
	/** Disconnect the MCP manager owned by this session during disposal. */
	disconnectOwnedMcpManager?: () => Promise<void>;
	/** System prompt used by automatic session-title generation. */
	titleSystemPrompt?: string;
	/**
	 * Name the unnamed session from the operator's messages, once each reply
	 * begins (see `title.generator`). Only the interactive TUI sets this; print,
	 * RPC, ACP, SDK and subagent sessions stay unnamed. Default: false.
	 */
	autoTitle?: boolean;
}

/**
 * Where a piece of input came from, set only where it crosses the session's outer boundary.
 * `"outside"`: a person, or the harness or an RPC client on their behalf (typed input, an RPC
 * prompt, steer, follow-up or skill command, the CLI's initial message, the `.`/`c` continue, an
 * extension relaying a person's turn). Anything else, unset included, came from inside the session:
 * its extensions, loops, job results, queued drains, other agents. No input of either kind ends a
 * route's cooldown: it ends at its deadline.
 */
export type InputOrigin = "outside" | "inside";

/** Lifetime of a tagged extension input until it opens a run or enters a queue. */
export interface QueuedInputAdmission {
	readonly withdrawn: boolean;
	readonly signal: AbortSignal;
	/** Make this input withdrawable once it is preparing for a queue. */
	track(): void;
	/** Allow withdrawal during an idle skill's read only behind a competing run. The returned function ends the read. */
	trackSkillRead(): () => void;
	/** Stop tracking admission. Transfer staged effects only if the input entered the queue. */
	finish(admitted?: boolean): void;
}

/** Options for AgentSession.prompt(). */
export interface PromptOptions {
	/** Where this prompt came from; see {@link InputOrigin}. Default: inside. */
	origin?: InputOrigin;
	/** Whether to expand file-based prompt templates (default: true). */
	expandPromptTemplates?: boolean;
	/**
	 * Whether a leading `/` may run an extension or custom TypeScript command
	 * locally instead of prompting the agent (default: true). Headless task
	 * drivers disable it so an assignment is always delivered to the model.
	 */
	runCommands?: boolean;
	/**
	 * Reject with `PromptDroppedError` when `prompt()` or `promptCustomMessage()`
	 * drops the prompt before reaching the agent (default: false).
	 */
	throwOnDrop?: boolean;
	/** Image attachments. */
	images?: ImageContent[];
	/** Queue behavior while streaming. `"aside"` is non-interrupting — it does not steer/follow-up
	 *  an in-flight tool batch, injecting at the next step boundary instead (see
	 *  AgentSession.sendUserMessage's `deliverAs: "aside"`). */
	streamingBehavior?: "steer" | "followUp" | "aside";
	/**
	 * With `streamingBehavior: "steer"`: a session that is not streaming where this prompt
	 * would start a turn (at its entry, or at a later re-check before dispatch) starts none.
	 * It holds the message as a next-run steer, as
	 * `steer(text, images, { holdUntilNextRun: true, queueId, onTaken })` queues it, calls
	 * `onHeld`, and resolves. Held at entry, the message is handled as `steer` handles it
	 * (prompt templates expand, an extension command is refused); held at a re-check, it keeps
	 * what this prompt already did to it. A streaming session queues the message into its
	 * running turn as without this option, and `onHeld` is not called. Not for use with
	 * {@link followUps}.
	 */
	idleSteer?: IdleSteerOptions;
	/** Optional tool choice override for the next LLM call. */
	toolChoice?: ToolChoice;
	/** Send as a developer/system message instead of user. */
	synthetic?: boolean;
	/** Whether this prompt is a deliberate user action. */
	userInitiated?: boolean;
	/** Explicit billing/initiator attribution. */
	attribution?: MessageAttribution;
	/** Caller correlation id recorded as `tag` on the user message this prompt submits (see `sendUserInput`). */
	tag?: string;
	/** Internal admission shared with the extension input handler. */
	inputAdmission?: QueuedInputAdmission;
	/** Prepare a tagged input's effects and track it immediately if it is queue-bound. */
	prepareInput?: (queueBound: boolean) => QueuedInputAdmission;
	/** Skip pre-send compaction checks for this prompt. */
	skipCompactionCheck?: boolean;
	/** Delegator's open-endedness description (task tool `solutionSpace`); replaces the prompt as `auto` thinking classification input. */
	solutionSpace?: string;
	/**
	 * Called synchronously once this prompt is admitted: idle, at the start of
	 * #promptWithMessage's own turn setup (before preflight, image
	 * normalization, or provider dispatch); while streaming, once the message
	 * is pushed onto its steer/follow-up/aside queue (after image
	 * normalization and vision-description preprocessing for that prompt); or
	 * is routed to an extension command, before its handler runs. Admission is
	 * not proof that a model call will occur. A prompt dropped, cancelled, or
	 * failed before admission still only settles through the returned promise.
	 */
	onPromptAdmitted?: () => void;
	/**
	 * Called synchronously when this prompt is pushed onto the steer or
	 * follow-up queue, just before {@link onPromptAdmitted}, with the messages it
	 * pushed (its hidden companions, then the prompt), so a caller can tell them
	 * from other queued work. Not called when the prompt starts its own turn or
	 * is queued as an aside.
	 */
	onPromptQueued?: (queued: readonly AgentMessage[]) => void;
	/**
	 * Text prompts that must run after this one, in order. The session holds them off the
	 * queue until this prompt reaches the agent (its run goes live, it lands on a queue, or an
	 * extension or custom command finishes handling it), then queues them right behind it, so
	 * no drain or other run can deliver them first. If this prompt never gets there (dropped,
	 * refused, its setup throws, or its extension command fails), they are reported with it in
	 * {@link DroppedPrompt.followUps}. An extension command among them rejects the whole
	 * prompt before anything is sent.
	 */
	followUps?: readonly string[];
	/**
	 * The maintenance record whose release admits this prompt (the terminal's release walk, R5.3): while that release
	 * runs, the prompt skips the record's barrier, and a prompt that lands on a queue is staged ahead of input queued
	 * during the pass. Any other record (a stale token) gets no exception: the prompt waits for the barrier as usual.
	 */
	releasedBy?: ManualPass;
	/**
	 * An opaque caller value copied, by identity, into {@link DroppedPrompt.dropKey} when this prompt is handed back
	 * as dropped, so the caller can tell its own drop from another prompt with the same text. Never persisted.
	 */
	dropKey?: object;
}

/** {@link PromptOptions.idleSteer}: how a steer that finds its session idle waits for the next run. */
export interface IdleSteerOptions {
	/** {@link SteerOptions.queueId} of the held message. */
	queueId: string;
	/** {@link SteerOptions.onTaken} of the held message. */
	onTaken: () => void;
	/** Called synchronously once the message is held on the steering queue for the next run. */
	onHeld: () => void;
}

/** Payload for {@link AgentSession.setPromptDropped}: a user prompt cancelled
 *  before it reached the agent (an abort or usage preflight denial raced turn
 *  setup), so it was never persisted to the session. A prompt carrying
 *  {@link PromptOptions.followUps} is also reported when its setup throws or the
 *  extension command it ran fails, so the follow-ups are never lost with it. */
export interface DroppedPrompt {
	/** The prompt exactly as typed, before template/command expansion. */
	text: string;
	/** Image attachments submitted with the prompt. */
	images?: ImageContent[];
	/** Why the session refused it (e.g. the cost cap), for hosts to show beside the restored text; absent for an abort. */
	reason?: string;
	/** {@link PromptOptions.followUps} that were never sent, in order. */
	followUps?: string[];
	/** The dropped prompt's {@link PromptOptions.dropKey}, the same object, when it gave one. */
	dropKey?: object;
}

/** Options for AgentSession.followUp(). */
export interface FollowUpOptions {
	/** Where this follow-up came from; see {@link InputOrigin}. Default: inside. */
	origin?: InputOrigin;
	/** Enqueue as a hidden developer message instead of a user follow-up. */
	synthetic?: boolean;
	/** Whether to expand file-based prompt templates (default: true). */
	expandPromptTemplates?: boolean;
	/** Explicit billing/initiator attribution. */
	attribution?: MessageAttribution;
	/** Called synchronously with the messages pushed onto the follow-up queue. See {@link PromptOptions.onPromptQueued}. */
	onPromptQueued?: PromptOptions["onPromptQueued"];
	/** See {@link PromptOptions.releasedBy}: the follow-up is staged on the record's hold while its release runs. */
	releasedBy?: ManualPass;
}

/** Options for AgentSession.steer(). */
export interface SteerOptions {
	/** Where this steer came from; see {@link InputOrigin}. Default: inside. */
	origin?: InputOrigin;
	/** Explicit billing/initiator attribution. */
	attribution?: MessageAttribution;
	/** Called synchronously with the messages pushed onto the steering queue. See {@link PromptOptions.onPromptQueued}. */
	onPromptQueued?: PromptOptions["onPromptQueued"];
	/** See {@link PromptOptions.releasedBy}: the steer is staged on the record's hold while its release runs. */
	releasedBy?: ManualPass;
	/**
	 * Queue the message as a next-run steer: it starts no run of its own and waits on
	 * the steering queue until a run's steering poll takes it. An idle session's next
	 * run injects it before its first model call, and a streaming run at its next step
	 * boundary. No queued-message drain (on queueing, when the session settles, after
	 * an abort, a compaction or a frame rescue) starts a turn for it alone, so it never
	 * races the prompt of whoever drives the session (the task executor for a subagent).
	 */
	holdUntilNextRun?: boolean;
	/**
	 * A name for the queued message, unique within the session: the take-back
	 * `removeQueuedMessage({ queueId }, "steering")` removes exactly this message,
	 * whatever else is queued with the same text. A name rather than the message
	 * object, so it survives the copies a session homed on another thread hands across.
	 */
	queueId?: string;
	/**
	 * Called once, when a run takes exactly this queued message into its context
	 * (the session emits its `message_end`); never for another message with the
	 * same text, and not at all if the message is taken back first.
	 */
	onTaken?: () => void;
}

/**
 * The queued message a take-back removes: the first whose submitted text (or
 * queued chip text) is the string, or exactly the message a steer named with
 * {@link SteerOptions.queueId}.
 */
export type QueuedMessageTarget = string | { readonly queueId: string };

/** Options for AgentSession.sendUserMessage(). */
export interface SendUserMessageOptions {
	/** Queue behavior; omitted starts a turn when idle and steers while streaming. */
	deliverAs?: "steer" | "followUp" | "aside";
	/** Explicit billing/initiator attribution. */
	attribution?: MessageAttribution;
	/** Where this message came from; see {@link InputOrigin}. Default: inside. */
	origin?: InputOrigin;
}

/** Result from a handoff operation. */
export interface HandoffResult {
	document: string;
	savedPath?: string;
	/** Whether the live history includes the handoff, when the handoff was committed. */
	liveContextMatches?: boolean;
}

/**
 * Options controlling handoff generation. A handoff commits when its compaction is published, with the conversation it
 * leaves built first; the failures of the steps after that go where {@link SessionTransitionReporting} says.
 */
export interface SessionHandoffOptions extends SessionTransitionReporting {
	autoTriggered?: boolean;
	signal?: AbortSignal;
	/** `"outside"` when a person or an RPC client asked for this handoff; see {@link InputOrigin}. */
	origin?: InputOrigin;
}

/** What a manual maintenance record is for. */
export type ManualPassKind = "compact" | "handoff";

/**
 * The surface that took a manual maintenance record. Plan approval, a model switch and a yield `/compact` are
 * "terminal"; `session.compact`/`session.handoff` called without a record take one as "sdk".
 */
export type ManualPassInitiator = "terminal" | "extension" | "rpc" | "rpc-slash" | "acp-slash" | "print" | "sdk";

/**
 * How a manual pass ended: its entry was appended, it was cancelled (a release revoked by a cancel included), it
 * failed, or it found nothing to do.
 */
export type ManualPassOutcome = "committed" | "cancelled" | "failed" | "no-op";

/** A manual pass refused because another maintenance pass holds the session; the message names the pass. */
export class MaintenanceBusyError extends Error {
	override readonly name = "MaintenanceBusyError";
}

/** A manual pass refused because the session no longer takes one: "Session disposed". */
export class MaintenanceRefusedError extends Error {
	override readonly name = "MaintenanceRefusedError";
}

/**
 * A manual compaction or handoff that found nothing to do ("Nothing to hand off ...", "Nothing to compact ...",
 * "Already compacted"); its record settles "no-op".
 */
export class ManualPassNoOpError extends Error {
	override readonly name: string = "ManualPassNoOpError";
}

/** What a terminal-owned record's release walk is given (see {@link ManualPass.release}). */
export interface ManualPassReleaseContext {
	/** Aborted when the release is revoked (cancel, Esc, /new, dispose): stop walking, admit nothing more. */
	readonly signal: AbortSignal;
	/** Stage an agent message ahead of input queued during the pass (A.stage on the record's hold). */
	stage(queue: "steering" | "followUp", message: AgentMessage): void;
	/**
	 * A queued /compact or /handoff: settle this record and install the successor in one synchronous span; the
	 * successor takes over the hold, the barrier and the rest of the batch (R6.3).
	 */
	transferTo(kind: ManualPassKind, initiator: ManualPassInitiator): ManualPass;
}

/**
 * The session's record of one manual compaction or handoff, taken synchronously when the pass is dispatched
 * (`AgentSession.beginManualPass`). While it is held (any phase before "settled") it is the session's prompt barrier,
 * `isCompacting` is true, automatic maintenance does not start, and queued input is held back from the agent. Every
 * cancel of the pass goes through it; its queued input is released once, in order, by its release owner.
 */
export interface ManualPass {
	readonly id: number;
	readonly kind: ManualPassKind;
	readonly initiator: ManualPassInitiator;
	/**
	 * "terminal": the body stops at "awaiting-release" and the terminal calls {@link release}; "record": it settles
	 * itself.
	 */
	readonly releaseOwner: "terminal" | "record";
	/** The record's cancel signal. */
	readonly signal: AbortSignal;
	readonly phase: "reserved" | "writing" | "awaiting-release" | "settled";
	readonly settled: Promise<ManualPassOutcome>;
	readonly outcome: ManualPassOutcome | undefined;
	/** Caller's safety net: settle a record the session body never claimed (removes the caller-signal link). */
	abandonIfUnclaimed(outcome?: "cancelled" | "no-op"): void;
	/**
	 * Terminal-owned only, once: run `walk` (the terminal's batch walk); prompts it admits pass `{ releasedBy: pass }`
	 * to skip this record's barrier (checked by id, R5.3). When `walk` returns or throws, staging completes and the
	 * record settles (R9.1); a revoked release settles without delivering. No-op after settle or revoke.
	 */
	release(walk: (context: ManualPassReleaseContext) => Promise<void>): Promise<void>;
}

/** Result from cycleModel(). */
export interface ModelCycleResult {
	model: Model;
	thinkingLevel: ThinkingLevel | undefined;
	/** Whether cycling through scoped models or all available models. */
	isScoped: boolean;
}

/** Result from cycleRoleModels(). */
export interface RoleModelCycleResult {
	model: Model;
	thinkingLevel: ThinkingLevel | undefined;
	role: string;
}

import type { ResolvedRoleModel } from "@oh-my-pi/pi-tui/overlays/model-picker";
export type { ResolvedRoleModel } from "@oh-my-pi/pi-tui/overlays/model-picker";

/** Resolvable role models and the currently active index. */
export interface RoleModelCycle {
	models: ResolvedRoleModel[];
	currentIndex: number;
}

/** Token breakdown for the current provider context. */
export interface ContextUsageBreakdown {
	contextWindow: number;
	anchored: boolean;
	usedTokens: number;
	systemPromptTokens: number;
	systemToolsTokens: number;
	systemContextTokens: number;
	skillsTokens: number;
	messagesTokens: number;
}

/** Session statistics for the `/session` command. */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		reasoning: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	premiumRequests: number;
	cost: number;
	credits?: {
		cost: number;
		committedCost: number;
		acuCost: number;
	};
	/** Concrete provider-routed model ids with finalized turn counts. */
	routedModels?: Record<string, number>;
	/** Failed edits by the engine's `errorKind`. */
	editRejections?: Record<string, number>;
	contextUsage?: ContextUsage;
}

/** Stored OAuth accounts available to the current model provider. */
export interface SessionOAuthAccountList {
	provider: string;
	accounts: OAuthAccountSummary[];
}

/** IDs for a newly created session and the session it replaced. */
export interface FreshSessionResult {
	previousSessionId: string;
	sessionId: string;
	closedProviderSessions: number;
}

/** Outcome of an in-place `/clear` conversation-context reset. */
export interface ResetSessionContextResult {
	/** Number of live messages dropped from the model's context. */
	droppedCount: number;
}

/**
 * The caller's side of a session transition's commit: a switch, reload, new session, branch, fork, `/btw` promotion,
 * context reset, tree navigation, move or handoff commits at one step (a handoff at the append of its compaction), and
 * the session stays where it took it. A transition that rejects did not commit: the session, its journal and its
 * conversation are where they were. A step after the commit that fails does not undo it and does not reject: the
 * transition resolves as committed and reports the failure once every step ran (see {@link FailuresAfterCommit} for
 * who shows it).
 */
export interface SessionTransitionReporting {
	/**
	 * Takes the failures of the steps after the commit, instead of an `error` notice each. The caller that passes it
	 * shows them, once, after its own work for the transition; a host that re-renders the transcript passes one, since
	 * the re-render would clear a notice.
	 */
	failuresAfterCommit?: FailuresAfterCommit;
}

/** Queued user content restored to the editor. */
export type RestoredQueuedMessage = { text: string; images?: ImageContent[] };

/** Options for the same ephemeral side turn used by /btw. */
export interface EphemeralTurnOptions {
	promptText: string;
	/** Images sent with `promptText`, normalized for the model like a prompt's attachments. */
	promptImages?: ImageContent[];
	/** Detached prior side-turn messages to prepend to this request. They are copied and never appended to the session history. */
	history?: readonly Message[];
	/** Opaque provider-lineage key for a series of related side turns. Rotate it after cancellation or failure before retrying. */
	conversationKey?: string;
	/**
	 * The keyed conversation's topic (a `/btw` record id), which outlives the rotations of `conversationKey`: the
	 * instruction-section notices its turns sent are kept by topic, so a follow-up after a failed or cancelled turn
	 * places them as the turns before it did. Defaults to `conversationKey`.
	 */
	topicId?: string;
	/**
	 * The notices the topic's earlier turns sent ({@link EphemeralTurnResult.notices}), as saved with the topic. Read
	 * when this session keeps none for the topic (a reopened session): each is replayed before its turn while the main
	 * conversation's base is the one they were computed against.
	 */
	notices?: SideConversationNotices;
	/** Omit tool definitions and request no tool calls. Rejects before inference on transports with mandatory native tools (Cursor). Tool calls are never executed, even when this option is omitted. */
	tools?: false;
	/** Optional positive safe-integer output-token cap. Transports that omit or overwrite caller output limits reject this option before inference. On budget-thinking models a cap disables optional thinking (models that require it reject the cap). */
	maxTokens?: number;
	/** Run at the model's lowest effort where the provider carries the change as a per-message control that keeps the prompt cache (Anthropic per-message effort, OpenAI `configuration_update`) and the session thinks. Elsewhere the session's reasoning applies, since changing request-level reasoning forfeits the cache. */
	minimizeEffort?: boolean;
	/** Positive safe-integer UTF-8 byte cap. Reject before inference when the serialized post-transform, secret-obfuscated provider context exceeds it. Measured before `before_provider_request` hooks; payload replacements are not re-measured. */
	maxContextBytes?: number;
	/** Awaited in order; a delivery failure rejects the side turn and aborts the request. */
	onTextDelta?: (delta: string) => void | Promise<void>;
	/**
	 * Receives the provider's message for every side turn it billed, as soon as the
	 * provider settles it (including an error event that never returns a reply), so
	 * off-transcript callers can journal the spend. A throw is logged, never surfaced.
	 */
	onUsage?: (message: AssistantMessage) => void;
	signal?: AbortSignal;
	dedupeReply?: boolean;
	/**
	 * Send only on the route serving the session (`AgentSession.model`), whose prompt cache the caller judged
	 * (`AgentSession.promptCacheExpiresAt`): when the router chooses another route for the turn, it rejects before
	 * anything is built and sends nothing.
	 */
	servingRouteOnly?: boolean;
	/** UTF-8 byte cap of the deduped reply (default 4 KiB); `Infinity` keeps a long answer whole. */
	replyMaxBytes?: number;
}

/** A side-turn response that is not appended to session history. */
export interface EphemeralTurnResult {
	replyText: string;
	assistantMessage: AssistantMessage;
	/**
	 * For a keyed conversation (`conversationKey`): the notices the topic's turns sent up to this one, this turn's
	 * included, against the base this request read. Save them with the topic and pass them back as
	 * {@link EphemeralTurnOptions.notices}, so a follow-up in a later process sends the same bytes.
	 */
	notices?: SideConversationNotices;
}

/**
 * The instruction-section notices a keyed side conversation (a `/btw` topic) sent, each with the side turn it came
 * before, and the main conversation they were computed against. A follow-up on the same base replays each notice right
 * before its turn, so it sends the bytes the earlier requests sent and reads their cached prefix; on another base they
 * are dropped, and what is due is told after the replayed turns.
 *
 * A `/btw` topic keeps this as JSON in `entry-<id>.notices`, beside its record `entry-<id>.json`, in the session's
 * `btw-history/` directory (`BtwHistoryStore`), so a reopened session places them too. The record's own format does
 * not change: a build that predates the file reads every record and ignores the file.
 */
export interface SideConversationNotices {
	/** Digest of the base system prompt the notices were computed against (`currentPromptDigest`). */
	promptDigest: string;
	/** How many messages of the main conversation the side requests carried before their own. */
	baseLength: number;
	/**
	 * The id of the main conversation's newest conversation entry then, on its branch (`null` when it had none): what a
	 * reopened session compares in place of the live last message. Entries that hold no message (the exit marker a
	 * closing process appends) do not move it. Absent when the base ended with a reply still streaming, which no entry
	 * holds: no later request can tell it reads the same base.
	 */
	baseEntryId?: string | null;
	/** Each notice as it went out, in the order sent. */
	notices: SideConversationNotice[];
}

/** One instruction-section notice a side conversation sent. */
export interface SideConversationNotice {
	/** The side turn it came right before: 0 for the topic's first question, n for its n-th follow-up. */
	turn: number;
	/** The notice as sent: its full text (`content`) and the section it tells (`details`). */
	message: CustomMessage;
}
