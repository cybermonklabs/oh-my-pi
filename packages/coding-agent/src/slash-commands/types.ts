import type { AutocompleteItem } from "../autocomplete/autocomplete";
import type { Settings } from "../config/settings";
import type { ExtensionReloadResult } from "../extensibility/extensions/runner";
import type { SlashCommandIconName } from "../modes/view-model/theme/symbols";
import type { InteractiveModeContext, SubmittedUserInput } from "../modes/types";
import type { ShowStatusOptions } from "../modes/view-model/chrome/status-notice";
import type { ConversationPosition } from "../modes/utils/conversation-position";
import type { MCPManager } from "../mcp/manager";
import type { MCPServerConfig } from "../mcp/types";
import type { AgentSession } from "../session/agent-session";
import type { InputOrigin } from "../session/agent-session-types";
import type { SessionManager } from "../session/session-manager";

/** Declarative subcommand definition for commands like /mcp. */
export interface SubcommandDef {
	name: string;
	description: string;
	/** Usage hint shown as dim ghost text, e.g. "<name> [--scope project|user]". */
	usage?: string;
	/** The exact name, without any further arguments, is a reviewed mid-draft action. */
	inline?: true;
}

/** Declarative builtin slash command metadata used by autocomplete and help UI. */
export interface BuiltinSlashCommand {
	name: string;
	aliases?: string[];
	description: string;
	/** Autocomplete type-indicator icon. Defaults to "action" (generic terminal glyph). */
	icon?: SlashCommandIconName;
	/** Whether the command consumes text after the command name; the dispatcher refuses arguments otherwise. */
	allowArgs?: boolean;
	/** Set false when arguments are not file paths and must not fall back to file completion. */
	allowFileArgs?: boolean;
	/** The argument is one model selector (`/model opus:high:fast`), completed by the model mention palette. */
	modelArgument?: boolean;
	/** Subcommands for dropdown completion (e.g. /mcp add, /mcp list). */
	subcommands?: SubcommandDef[];
	/**
	 * The bare command is a complete invocation (`/fork`): subcommand completion waits for a typed
	 * prefix, so Enter on `/name ` submits the bare command instead of accepting the first subcommand.
	 */
	subcommandOptional?: boolean;
	/** Static inline hint when command takes a simple argument (no subcommands). */
	inlineHint?: string;
	/** TUI-only dynamic status text for command-name autocomplete. Static `description` remains canonical for ACP/help. */
	getTuiAutocompleteDescription?: (runtime: TuiSlashCommandRuntime) => string | undefined;
}

/** Parsed slash-command text after stripping the leading "/". */
export interface ParsedSlashCommand {
	name: string;
	args: string;
	text: string;
}

/**
 * Result returned by a slash-command handler: `undefined` (or a plain `return`) and
 * `{ consumed: true }` mean handled; `{ prompt }` passes `prompt` on as the new user input.
 */
export type SlashCommandResult =
	| undefined
	| { consumed: true; agentInvoked?: boolean; failed?: boolean; error?: unknown }
	| { prompt: string };

/** Runtime for text/ACP-mode handlers; implementations MUST NOT depend on TUI-only state. */
export interface SlashCommandRuntime {
	session: AgentSession;
	sessionManager: SessionManager;
	settings: Settings;
	cwd: string;
	/** Cancellation of the host prompt/request, when supported. */
	signal?: AbortSignal;
	/** Emit text to the operator. Only the TUI uses the status presentation options. */
	output: (text: string, options?: ShowStatusOptions) => Promise<void> | void;
	/** Display a rejected command without a success indicator. Text-only hosts use `output`. */
	warn?: (text: string) => void;
	/** Show a titled read-only listing; absent where the host has no report surface (callers then use `output`). */
	report?: (title: string, text: string) => void;
	/**
	 * `"outside"` when a client or a person typed the command over RPC, ACP or print, or when an extension
	 * relays a person's command through `sendUserInput` with that origin; commands that send the history to
	 * a model (`/compact`, `/handoff`) pass it on. The TUI's `handle` adapter leaves it unset: the TUI's
	 * `/compact` and `/handoff` run their `handleTui` handlers, which pass the origin themselves. Unset when
	 * the session or an extension runs a command of its own.
	 */
	origin?: InputOrigin;
	/** Re-advertise the available command list (no-op outside ACP). */
	refreshCommands: () => Promise<void> | void;
	/** Refresh plugin state. `/reload` also restarts extension instances; marketplace changes leave them running. */
	reloadPlugins: (restartExtensions?: boolean) => Promise<ExtensionReloadResult | null | void>;
	/**
	 * Keep the host's prompt turn open until the session goes idle. ACP only: its prompt turn owns
	 * the event subscription, so work a command merely schedules (`/retry`) would otherwise stream
	 * into a closed turn. RPC and TUI observe it through their own subscription, and blocking RPC's
	 * serialized queue would keep a client from aborting the turn it waits on.
	 */
	keepTurnOpenUntilIdle?: () => Promise<void>;
	/** Start a command operation without holding the host's prompt response (RPC: its prompt API returns immediately). */
	runCommandInBackground?: (task: () => Promise<void>) => void;
	/**
	 * Reconnect one live-manager MCP server after its credentials changed (`/mcp reauth`) and report
	 * its state; `undefined` when the host keeps no live manager for it. `selected` is the refreshed
	 * definition, matched against the manager entry so a name collision never reconnects another server.
	 */
	reconnectMcpServer?: (
		name: string,
		selected: MCPServerConfig,
	) => Promise<"connected" | "connecting" | "disconnected" | undefined>;
	/** The host's live MCP manager (ACP keeps one for client-declared servers that live in no config file). */
	mcpManager?: MCPManager | undefined;
	notifyTitleChanged?: () => Promise<void> | void;
	notifySessionPinChanged?: (sessionId: string, pinned: boolean) => Promise<void> | void;
	/**
	 * Push the host's view of the session config (model, thinking level, mode).
	 * `handledBySessionEvent` marks changes an `AgentSession` event already reports; ACP skips the
	 * push once subscribed to them, hosts without such a subscription (RPC) always push.
	 */
	notifyConfigChanged?: (options?: { handledBySessionEvent?: boolean }) => Promise<void> | void;
<<<<<<< HEAD
	/** Enter or leave the host's plan mode; absent where the host has no plan mode. */
	setPlanMode?: (enabled: boolean) => Promise<void>;
	/** Run `/loop` with its raw arguments; absent where the host runs no loops. */
	runLoopCommand?: (args: string) => LoopCommandResult;
	/** Run `/goal` with its raw arguments; absent where the host has no goal controller. Refusals throw. */
	runGoalCommand?: (args: string) => Promise<GoalCommandResult>;
	/** Start the `/guided-goal` interview; absent where the host has no goal controller. Resolves to the kickoff prompt. */
	startGuidedGoal?: (initial: string) => Promise<string>;
||||||| 571236a1085b
=======
	/**
	 * The host's live voice call, which `/live on|off|status` drives. RPC mode provides it (its
	 * `RpcLiveBridge`); hosts without one (ACP, print mode, subagents) answer `/live` as not available.
	 */
	live?: SlashCommandLiveHost;
	/** Run `/goal` through the host's goal controller. Refusals reject the command. */
	runGoalCommand?: (args: string, options?: GoalCommandOptions) => Promise<GoalCommandResult>;
	/** Count of host aborts. Input read before a wait passes it back, so an abort during the wait refuses `/goal`. */
	goalAbortGeneration?: () => number;
>>>>>>> 899836acd5f0
}

<<<<<<< HEAD
/** Outcome of `/loop` in a host that runs loops: a refusal, or a status line and/or the prompt that starts the loop. */
export type LoopCommandResult = { error: string } | { message?: string; prompt?: string };
/** Outcome of `/goal` in a host with a goal controller: a status line and/or the prompt that starts the goal's first turn. */
export type GoalCommandResult = { message?: string; prompt?: string };
||||||| 571236a1085b
=======
export interface GoalCommandOptions {
	queued?: boolean;
	/** {@link SlashCommandRuntime.goalAbortGeneration} when the host received the command. Default: when it runs. */
	abortGeneration?: number;
	assertCurrent?: () => void;
	/** Marks the tagged command taken after journal append, before notifying extensions; storage remains lazy. */
	onGoalCommitted?: () => void;
	/** The host retains this reservation and scope guard until the objective is admitted or fails. */
	onFirstTurnReserved?: (release: () => void, assertCurrent: () => void) => void;
}

export interface GoalCommandResult {
	message?: string;
	prompt?: string;
}

/** State of a host's live voice call, as `/live status` reports it. */
export type LiveCallStatus =
	| { state: "off" }
	| {
			state: "starting" | "open";
			/** Where the call goes: `codex`, `openai` (GPT-Live), or the `live.endpoint` server's base URL. */
			provider: string;
			/** The voice in use; none on GPT-Live's API (`live.provider: openai`), which gets none from omp. */
			voice?: string;
			/** When the call was asked for. */
			since: Date;
			muted: boolean;
	  };

/** One live voice call at a time on the host's audio (microphone and speaker). */
export interface SlashCommandLiveHost {
	/** Starts a call; resolves once it records, rejects with the reason it cannot start. */
	start(): Promise<{ voice?: string }>;
	/** Ends the call, if one is open; resolves once it has ended. */
	stop(): Promise<void>;
	status(): LiveCallStatus;
}

/**
 * Host hooks shared by typed built-ins and extension `sendUserInput`, including the host's live voice call.
 * Request-scoped cancellation and turn ownership stay with the request.
 */
export type SlashCommandHost = Pick<
	SlashCommandRuntime,
	| "output"
	| "report"
	| "refreshCommands"
	| "reloadPlugins"
	| "notifyTitleChanged"
	| "notifySessionPinChanged"
	| "notifyConfigChanged"
	| "mcpManager"
	| "reconnectMcpServer"
	| "live"
	| "runGoalCommand"
	| "goalAbortGeneration"
>;
>>>>>>> 899836acd5f0

/**
 * Runtime for TUI-only handlers (`handleTui`). The TUI dispatcher synthesizes a
 * `SlashCommandRuntime` from `ctx` when a spec has only `handle`.
 */
export interface TuiSlashCommandRuntime {
	ctx: InteractiveModeContext;
	/** Post-extension-hook attachments belonging to the submitted slash draft. */
	input?: Pick<SubmittedUserInput, "richText" | "images" | "imageLinks">;
	/** An autocomplete action: no submitted draft, text or attachments to clear or restore. */
	inline?: true;
	/** The editor snapshot was cleared before asynchronous input hooks ran. */
	draftDetached?: boolean;
	/** Submitted with the follow-up key from this conversation position: queue behind the active run. */
	followUp?: ConversationPosition;
}

// Handlers are unions of a result-returning and a void-returning function type so a bare
// `return` typechecks under TS 5.x, which does not coerce `() => void` to `() => T | undefined`.
type SlashCommandHandler<Runtime> =
	| ((command: ParsedSlashCommand, runtime: Runtime) => SlashCommandResult | Promise<SlashCommandResult>)
	| ((command: ParsedSlashCommand, runtime: Runtime) => void | Promise<void>);

/** Unified slash-command spec consumed by both TUI and ACP dispatchers. */
export interface SlashCommandSpec extends BuiltinSlashCommand {
	/** Bare invocation is useful within a draft and neither consumes nor replaces it. */
	inline?: true;
	/** Inline choices not supplied by `subcommands[].inline` (e.g. live reasoning levels). */
	inlineArgumentCompleter?: (runtime: TuiSlashCommandRuntime) => (prefix: string) => AutocompleteItem[] | null;
	/** ACP-specific override for `description` in `available_commands_update`. */
	acpDescription?: string;
	/** ACP-specific override for the advertised input hint. */
	acpInputHint?: string;
	/**
	 * Not offered to ACP clients (`available_commands_update`), though ACP still runs `handle` when the
	 * command is typed: the command needs what no ACP host has (`/live` drives the host's live call, which
	 * only RPC mode and the terminal run), so ACP answers it as not available. RPC mode still lists it.
	 */
	acpHidden?: boolean;
	/** Text/ACP-mode handler; the TUI adapts it when no `handleTui` is provided. */
	handle?: SlashCommandHandler<SlashCommandRuntime>;
	/**
	 * Host feature `handle` needs. A host without it does not advertise the command; a direct
	 * invocation still reaches `handle`, which reports the command unavailable.
	 */
	hostFeature?: SlashCommandHostFeature;
	/** TUI-only handler that supersedes `handle` (selectors, wizards, dashboards). */
	handleTui?: SlashCommandHandler<TuiSlashCommandRuntime>;
}

/** Text-mode host features a builtin can depend on (see {@link SlashCommandSpec.hostFeature}). */
export type SlashCommandHostFeature = "plan" | "loop" | "goal";

/** Result returned by `executeAcpBuiltinSlashCommand`. */
export type AcpBuiltinSlashCommandResult =
	| false
	| { consumed: true; agentInvoked?: boolean; failed?: boolean; error?: unknown }
	| { prompt: string };
