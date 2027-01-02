import * as os from "node:os";
import * as path from "node:path";
import { AgentBusyError, type AgentMessage, type AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { stripRawHttpRequestDiagnostics } from "@oh-my-pi/pi-ai/utils/http-inspector";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import {
	getAgentDir,
	getBlobsDir,
	isEnoent,
	logger,
	normalizePathForComparison,
	type postmortem,
	prompt,
	VERSION,
} from "@oh-my-pi/pi-utils";
import {
	type Agent,
	type AgentSideConnection,
	type AuthenticateRequest,
	type AuthenticateResponse,
	type AuthMethod,
	type AvailableCommand,
	type ClientCapabilities,
	type CloseSessionRequest,
	type CloseSessionResponse,
	type CreateElicitationResponse,
	type ElicitationContentValue,
	type ElicitationPropertySchema,
	type ForkSessionRequest,
	type ForkSessionResponse,
	type InitializeRequest,
	type InitializeResponse,
	type ListSessionsRequest,
	type ListSessionsResponse,
	type LoadSessionRequest,
	type LoadSessionResponse,
	type McpServer,
	type NewSessionRequest,
	type NewSessionResponse,
	PROTOCOL_VERSION,
	type PromptRequest,
	type PromptResponse,
	RequestError,
	type ResumeSessionRequest,
	type ResumeSessionResponse,
	type SessionConfigOption,
	type SessionInfo,
	type SessionModeState,
	type SessionNotification,
	type SessionUpdate,
	type SetSessionConfigOptionRequest,
	type SetSessionConfigOptionResponse,
	type SetSessionModeRequest,
	type SetSessionModeResponse,
	type Usage,
} from "@oh-my-pi/pi-utils/acp";
import { SQL } from "bun";
import { PostgresError as PostgresJsError } from "postgres";
import type { AsyncJob } from "../../async";
import { disableProvider, enableProvider } from "../../capability";
import acpPlanNotApprovedPrompt from "../../prompts/system/acp-plan-not-approved.md" with { type: "text" };
import { formatModelStringWithRouting, resolveExactModelIdentity } from "../../config/model-resolver";
import { Settings } from "../../config/settings";
import {
	type ExtensionFormDialogResult,
	type ExtensionFormDismissal,
	type ExtensionUIContext,
	type ExtensionUIDialogOptions,
	getExtensionUISelectOptionLabel,
	timedOutAskDialogResult,
} from "../../extensibility/extensions";
import { createExtensionAgentActions } from "../../extensibility/extensions/agents-handler";
import { runExtensionCompact } from "../../extensibility/extensions/compact-handler";
import { getSessionSlashCommands } from "../../extensibility/extensions/get-commands-handler";
import { dispatchSessionMessage } from "../../extensibility/extensions/send-message-handler";
import { sendSessionUserInput } from "../../extensibility/extensions/send-user-input-handler";
import { parseSkillInvocation } from "../../extensibility/skills";
import { PYTHON_KERNEL_CANCEL_BUDGET_MS } from "../../eval/py/kernel";
import { loadAllMCPConfigs } from "../../mcp/config";
import { MCPManager } from "../../mcp/manager";
import { reconnectMcpManagerServer } from "../../mcp/oauth-reauth";
import type { MCPServerConfig } from "../../mcp/types";
import { loadAllExtensions } from "../../modes/components/extensions/state-manager";
import { normalizePlanTitle, type PlanApprovalDetails, resolveApprovedPlan } from "../../plan-mode/approved-plan";
import { prePlanJournalData, readPrePlanJournalData } from "../../plan-mode/journal";
import { resolvePlanModelTransition } from "../../plan-mode/model-transition";
import { autosaveApprovedPlan } from "../../plan-mode/plan-autosave";
import { closeSession, runProcessExitTeardown } from "../../registry/session-close";
import { type AgentSession, type AgentSessionEvent, cutsTurnOff, SessionBusyError } from "../../session/agent-session";
import { INTERRUPTED_TURN_ERROR } from "../../session/exit-diagnostics";
import { computeSessionContextBreakdownWithSavings } from "../../session/context-usage-runtime";
import { requestUsageReports } from "../../slash-commands/helpers/usage-report";
import { routeStopError } from "../rpc/rpc-prompt-results";
import { BlobStore, resolveImageDataSync } from "../../session/blob-store";
import { isSilentAbort, USER_INTERRUPT_LABEL } from "../../session/messages";
import { createSkillPromptMessage } from "../skill-command";
import { queuedInputTag } from "../../session/queued-messages";
import type { UsageStatistics } from "../../session/session-entries";
import {
	findSessionByIdTable,
	listProjectsByCwd,
	listSessionPage,
	newestSessionCopy,
	type SessionPageCursor,
	type SessionInfo as StoredSessionInfo,
} from "../../session/session-listing";
import {
	SessionEntryEditConflictError,
	SessionExclusiveStopError,
	SessionManager,
	SessionPersistenceIndeterminateError,
} from "../../session/session-manager";
import { loadPinnedSessionIds } from "../../session/session-pins";
import {
	defaultSessionStorage,
	isStoreRefusedCode,
	SessionFileMissingError,
	SessionLeaseFenceTimeoutError,
	SessionLeaseLostError,
	SessionLockError,
	SessionReadConflictError,
	SessionWriteConflictError,
} from "../../session/session-storage";
import { serverSqlState } from "../../session/session-storage-config";
import { executeAcpBuiltinSlashCommand } from "../../slash-commands/acp-builtins";
import { buildAvailableSlashCommands, toAcpAvailableCommands } from "../../slash-commands/available-commands";
import type { SlashCommandHost, SlashCommandHostFeature } from "../../slash-commands/types";
import { DEFAULT_STT_MODEL_KEY, STT_MODELS } from "../../stt/models";
import { AUTO_THINKING, canTurnThinkingOff, parseConfiguredThinkingLevel } from "../../thinking/levels";
import {
	cardContext,
	cardQuestion,
	choiceValue,
	defaultFormData,
	fieldQuestions,
	formContext,
	type HtmlFormData,
	type HtmlFormValue,
	isArrayChoice,
	OTHER_LABEL,
	textValue,
} from "../../tools/html-form/data";
import { type ChoiceField, type HtmlForm, parseHtmlForm, spansText } from "../../tools/html-form/parse";
import { listPlanFiles, readPlanFile } from "../../plan-mode/plan-files";
import { ToolError } from "../../tools/tool-errors";
import {
	DEFAULT_TTS_SPEED,
	DEFAULT_TTS_VOICE,
	TTS_LOCAL_MODELS,
	TTS_LOCAL_VOICE_OPTIONS,
	TTS_SPEED_MAX,
	TTS_SPEED_MIN,
	TTS_SPEED_OPTIONS,
} from "../../tts/models";
import type { ConfiguredThinkingLevel } from "../../utils/render-utils";
import { canonicalizeMessage } from "../../session/transcript/thinking-display";
import { transcriptEntryMessage } from "../../session/transcript/transcript-entry";
import { AcpAsides, asksForAside } from "./acp-asides";
import { createAcpClientBridge } from "./acp-client-bridge";
import { formatPersistenceFailure, formatPersistenceNotice } from "../persistence-failure";
import {
	cursorEntry,
	cursorUpdate,
	REWIND_ENTRY_TYPE,
	replayedCursorRows,
	SESSION_REWIND_METHOD,
	type SessionRewindResult,
	startsUserTurn,
	unreadRows,
} from "./acp-cursors";
import { AcpDisplayTerminals } from "./acp-display-terminals";
import {
	buildUserMessageChunks,
	displayedNoteContent,
	extractAssistantMessageText,
	mapAgentSessionEventToAcpSessionUpdates,
	normalizeReplayToolArguments,
	noticeMessageText,
} from "./acp-event-mapper";
import { replyOutcome } from "./acp-reply-outcome";
import { ACP_TERMINAL_AUTH_FLAG } from "./terminal-auth";
import { cfgDisabledExtensions, cfgExtensions } from "../../extensibility/settings";
import {
	cfgMcpAcpServers,
	cfgMcpAllowedServers,
	cfgMcpEnableProjectConfig,
	cfgMcpStartupTimeoutMs,
} from "../../mcp/settings";
import { cfgPlanEnabled } from "../../plan-mode/settings";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { extensionTheme } from "../../ui/extensions/render-output";

const ACP_DEFAULT_MODE_ID = "default";
const ACP_PLAN_MODE_ID = "plan";
/** `/plan` drives the session mode; ACP runs no loop, goal controller or live call. */
const ACP_HOST_FEATURES: Record<SlashCommandHostFeature, boolean> = {
	plan: true,
	loop: false,
	goal: false,
	live: false,
};
const DEFAULT_PLAN_FILE_URL = "local://PLAN.md";
const APPROVE_OPTION = "Approve and execute";
const REFINE_OPTION = "Refine plan";
/** Title of the free-text property each `askDialog` question gets beside its options. */
const OTHER_OPTION = "Other (type your own)";
/**
 * Suffix of the free-text "Other" property beside a choice property, shared by
 * `askDialog` and HTML forms; clients such as Orca merge `<key>__other` into
 * the `<key>` choice instead of rendering it as a separate question.
 */
const OTHER_SUFFIX = "__other";
const MODE_CONFIG_ID = "mode";
const MODEL_CONFIG_ID = "model";
const THINKING_CONFIG_ID = "thinking";
const THINKING_OFF = "off";
const SESSION_PAGE_SIZE = 50;
const SPEECH_MODELS_LIST_METHOD = "speech.models.list";
/**
 * `_session/steering` — the steering extension method from claude-agent-acp /
 * codex-acp (spec proposal: ACP `session/inject`,
 * agentclientprotocol/agent-client-protocol#1261, still open). Advertised via
 * top-level `_meta.steering.supported` in the `initialize` response; params
 * carry `{ sessionId, prompt: ContentBlock[] }`. The omp extension
 * `_meta.steering.queue: "followUp"` routes to the native follow-up queue
 * instead of the steering queue. Idle sessions are never consumed or started:
 * the response is always `promptRequired`, so the host submits the prompt
 * itself and keeps owning the turn.
 */
const SESSION_STEERING_METHOD = "_session/steering";
/**
 * Delay between `session/new` (or `session/load` / `session/resume` /
 * `unstable_session/fork`) returning and the agent firing the first
 * notifications against the new session id. Mitigates Zed's
 * `Received session notification for unknown session` race — see
 * `#scheduleBootstrapUpdates`. Exported so the ACP test harness can
 * wait past this guard without hard-coding the literal.
 */
export const ACP_BOOTSTRAP_RACE_GUARD_MS = 50;
const ACP_CANCEL_CLEANUP_TIMEOUT_MS = PYTHON_KERNEL_CANCEL_BUDGET_MS + 1_000;
const ACP_ASYNC_DELIVERY_DRAIN_TIMEOUT_MS = 250;
const ACP_ASYNC_DELIVERY_DRAIN_MAX_PASSES = 3;

/** The error of a request that could not tell whether a stored session exists: the store's listing failed. */
function storedSessionsUnlisted(cause: unknown): Error {
	const reason = cause instanceof Error ? cause.message : String(cause);
	return new Error(`ACP could not list the stored sessions: ${reason}`, { cause });
}

/**
 * `<agentDir>/acp-session-handles.json` maps ACP handles whose durable session an
 * extension replaced (`ctx.newSession`) to the session id now behind them, so
 * `session/load` and `session/resume` by the handle reopen the conversation that
 * continued under it after the agent restarts.
 */
const ACP_SESSION_HANDLES_FILE = "acp-session-handles.json";

async function readAcpSessionHandles(): Promise<Record<string, string>> {
	try {
		return await Bun.file(path.join(getAgentDir(), ACP_SESSION_HANDLES_FILE)).json();
	} catch (error) {
		if (!isEnoent(error)) logger.warn("Ignoring unreadable ACP session handle map", { error: String(error) });
		return {};
	}
}

type AgentImageContent = {
	type: "image";
	data: string;
	mimeType: string;
};

type PromptQueueState = {
	promise: Promise<void>;
	release: (() => void) | undefined;
};
/**
 * Cancellation carrier for a client prompt accepted on the wire whose turn has
 * not started yet — still queued behind another prompt, or inside the dispatch
 * window before its `PromptTurnState` slot exists. `session/request_cancel`
 * marks every live carrier so a stop can never race past a prompt that is
 * about to stream; the queue callback consumes the mark when the slot is
 * created and resolves the wire response `cancelled` without starting the run.
 */
type PromptDispatchCancellation = { cancelled: boolean };

/**
 * A turn that no `session/prompt` owns, as a client that asked for `_meta.omp.agentTurns` is told of it:
 * `_omp/turn/start`, the turn's session updates, then `_omp/turn/end`.
 */
type AgentTurnReport = {
	readonly id: string;
	/** `prompt` when a client prompt started the run and was answered before the run ended. */
	readonly cause: "agent" | "prompt";
	startSent: boolean;
	/** Its `_omp/turn/end` is on the wire; until then the turn keeps its slot. */
	endSent: boolean;
	/** The model stopped while outside work that can start the next turn is still running. */
	moreWorkOwed: boolean;
};

/**
 * Whether work that the paused run of `session` waits for holds it. A shell job without a deadline can run for as
 * long as the session: the client is not told to wait for it, although its result starts a turn as any other does.
 */
function holdsRun({ wakeSources, asyncJobManager }: AgentSession): boolean {
	if (!wakeSources || wakeSources.queued || wakeSources.agents.length > 0) return true;
	return wakeSources.jobs.some(id => asyncJobManager?.getJob(id)?.noDeadline !== true);
}

/** One background job of the agent, as `_omp/jobs` names it; `startedAt` is in Unix milliseconds. */
type BackgroundJobReport = Pick<AsyncJob, "id" | "type" | "label"> & { startedAt: number };

/** A session event that ends a turn: the run's end, or its pause until outside work resumes it. */
type TurnEndEvent = Extract<AgentSessionEvent, { type: "agent_end" | "agent_pause" }>;

/** Held in place of an event: the session was replaced, so a run held before it publishes no end. */
const SESSION_REPLACED = Symbol("session replaced");
type HeldTurnEvent = AgentSessionEvent | typeof SESSION_REPLACED;

type PromptTurnState = {
	/** Set for a turn the agent started itself; a client prompt's turn has none. */
	agentTurn: AgentTurnReport | undefined;
	/**
	 * The turn's end came: later session events belong to the next turn. Set at an agent turn's end, and
	 * at a client prompt's pause for outside work when the client takes agent turns.
	 */
	closing: boolean;
	abortController: AbortController;
	cancelRequested: boolean;
	settled: boolean;
	settlementHandler: Promise<void> | undefined;
	latestTerminalOutcome: PromptResponse["stopReason"] | RequestError | undefined;
	promptEventHandlers: Set<Promise<void>>;
	/**
	 * Delivery of streamed assistant `error` chunks this turn (the mapper
	 * surfaces them as `agent_message_chunk`s). Resolves `true` once at least
	 * one error chunk reached the client — the `agent_end` error fallback in
	 * {@link AcpAgent##flushUnreportedTurnError} awaits it and stays silent on
	 * success, so a fallback racing an in-flight delivery can neither duplicate
	 * the error nor drop it when delivery fails.
	 */
	errorTextDelivery: Promise<boolean> | undefined;
	/**
	 * `abort()` is in-flight (or its bounded-timeout race). `undefined` while the turn is
	 * running normally and after cleanup completes. The turn occupies `record.promptTurn`
	 * for as long as either `!settled` or `cleanup` is set — that combined window is the
	 * "turn in flight" predicate (`isPromptTurnInFlight`) every consumer gates on.
	 */
	cleanup: Promise<void> | undefined;
	publishedToolCalls: Map<string, { name: string; delivered: Promise<void> }>;
	usageBaseline: UsageStatistics;
	unsubscribe: (() => void) | undefined;
	resolve: (value: PromptResponse) => void;
	reject: (reason?: unknown) => void;
	/** Tag of the client's message this turn is for, until its saved row has given the client the turn's rewind cursor. */
	cursorTag: string | undefined;
	promise: Promise<PromptResponse>;
};

/**
 * A turn is "in flight" from the moment `prompt()` reserves the slot until `settled` is
 * true AND any cancel cleanup has completed. Fork/queue/event gating all depend on this
 * combined window — a settled-but-still-aborting turn is not safe to fork from, queue
 * onto, or forward late events for.
 */
function isPromptTurnInFlight(turn: PromptTurnState | undefined): turn is PromptTurnState {
	return turn !== undefined && (!turn.settled || turn.cleanup !== undefined);
}

/**
 * `_session/steering` prompt param: the same `ContentBlock[]` shape as
 * `session/prompt`. Blocks are validated here rather than trusted, because
 * `#convertPromptBlocks` dereferences their fields (`block.text`, image
 * `data`/`mimeType`, `block.resource`) — a null block would surface as a
 * TypeError (generic internal error) and an image without `data` would queue
 * an image with undefined fields. A bare string is accepted defensively for
 * slightly off-spec clients.
 */
function toSteeringPromptBlocks(prompt: unknown): PromptRequest["prompt"] {
	if (typeof prompt === "string") {
		return [{ type: "text", text: prompt }];
	}
	if (!Array.isArray(prompt)) {
		throw RequestError.invalidParams({ method: SESSION_STEERING_METHOD }, "prompt must be content blocks");
	}
	for (const block of prompt) {
		if (typeof block !== "object" || block === null || Array.isArray(block)) {
			throw RequestError.invalidParams({ method: SESSION_STEERING_METHOD }, "prompt blocks must be objects");
		}
		const record = block as Record<string, unknown>;
		if (typeof record.type !== "string") {
			throw RequestError.invalidParams({ method: SESSION_STEERING_METHOD }, "prompt block requires a string type");
		}
		// Own-key lookup: inherited names (`constructor`, `toString`, …) would
		// index inherited prototype values, and the `for…of` below would then
		// throw a TypeError that surfaces as a generic -32603 internal error.
		if (!Object.hasOwn(STEERING_BLOCK_STRING_FIELDS, record.type)) {
			throw RequestError.invalidParams(
				{ method: SESSION_STEERING_METHOD },
				`unsupported prompt block type: ${record.type}`,
			);
		}
		const required = STEERING_BLOCK_STRING_FIELDS[record.type];
		for (const field of required) {
			if (typeof record[field] !== "string") {
				throw RequestError.invalidParams(
					{ method: SESSION_STEERING_METHOD },
					`prompt block ${record.type} requires string ${field}`,
				);
			}
		}
		if (record.type === "resource") {
			const resource = record.resource;
			if (
				typeof resource !== "object" ||
				resource === null ||
				typeof (resource as Record<string, unknown>).uri !== "string"
			) {
				throw RequestError.invalidParams(
					{ method: SESSION_STEERING_METHOD },
					"resource block requires a resource object with a string uri",
				);
			}
			const resourceFields = resource as Record<string, unknown>;
			// `#convertPromptBlocks` selects the text arm whenever the key
			// exists and the image arm only for a string blob: require the
			// arm that would be selected to be a string, so a mixed shape
			// (e.g. a string blob plus a non-string text) cannot pass here
			// and then silently replace the image with the raw field value
			// in model input. A resource with neither arm keeps the same
			// rejection as before.
			if (Object.hasOwn(resourceFields, "text")) {
				if (typeof resourceFields.text !== "string") {
					throw RequestError.invalidParams(
						{ method: SESSION_STEERING_METHOD },
						"resource block with a text arm requires string text",
					);
				}
			} else if (Object.hasOwn(resourceFields, "blob")) {
				if (typeof resourceFields.blob !== "string") {
					throw RequestError.invalidParams(
						{ method: SESSION_STEERING_METHOD },
						"resource block with a blob arm requires string blob",
					);
				}
			} else {
				throw RequestError.invalidParams(
					{ method: SESSION_STEERING_METHOD },
					"resource block requires string text or string blob",
				);
			}
			// The embedded-resource schema types `mimeType` as an optional
			// string (never null): reject a present non-string value instead
			// of letting it slip into the converter's image arm.
			if (Object.hasOwn(resourceFields, "mimeType") && typeof resourceFields.mimeType !== "string") {
				throw RequestError.invalidParams(
					{ method: SESSION_STEERING_METHOD },
					"resource block mimeType must be a string when present",
				);
			}
		}
		if (record.type === "resource_link") {
			for (const field of ["title", "name", "mimeType", "description"] as const) {
				// `null` is a legal value (the ACP schema types these
				// `string | null`): treat it exactly like an absent field —
				// the converter's `title ?? name ?? uri` fallback already
				// does.
				if (record[field] !== undefined && record[field] !== null && typeof record[field] !== "string") {
					throw RequestError.invalidParams(
						{ method: SESSION_STEERING_METHOD },
						`resource_link ${field} must be a string or null when present`,
					);
				}
			}
			if (record.size !== undefined && record.size !== null && typeof record.size !== "number") {
				throw RequestError.invalidParams(
					{ method: SESSION_STEERING_METHOD },
					"resource_link size must be a number or null when present",
				);
			}
		}
	}
	return prompt as PromptRequest["prompt"];
}

/** Required top-level string fields per accepted prompt block type. */
const STEERING_BLOCK_STRING_FIELDS: Record<string, string[]> = {
	text: ["text"],
	image: ["data", "mimeType"],
	audio: ["data", "mimeType"],
	resource_link: ["uri"],
	resource: [],
};

const MESSAGE_ID_KEY = "dev.theorem.legion/messageId";

/** The client's own ID of a message, which its saved row keeps as `tag`. */
function messageIdOf(meta: unknown): string | undefined {
	const id = (meta as { [key: string]: unknown } | null | undefined)?.[MESSAGE_ID_KEY];
	return typeof id === "string" ? id : undefined;
}

/**
 * `_meta.steering.queue` of a `_session/steering` request — the omp-specific
 * opt-in routing the message to the native follow-up queue instead of the
 * steering queue. Everything else (including `idleBehavior`) is unused: idle
 * sessions always answer `promptRequired`, so the host keeps owning the turn.
 */
function steeringQueueFromMeta(meta: unknown): "steering" | "followUp" {
	if (typeof meta === "object" && meta !== null) {
		const steering = (meta as Record<string, unknown>).steering;
		if (typeof steering === "object" && steering !== null) {
			return (steering as Record<string, unknown>).queue === "followUp" ? "followUp" : "steering";
		}
	}
	return "steering";
}

/** The errors a client may be told by their class, each by a fixed name: a store's own, not a `name` an error sets. */
const WIRE_ERROR_CLASSES: ReadonlyArray<readonly [abstract new (...args: never[]) => Error, string]> = [
	[SessionWriteConflictError, "SessionWriteConflictError"],
	[SessionFileMissingError, "SessionFileMissingError"],
	[SessionReadConflictError, "SessionReadConflictError"],
	[SessionLockError, "SessionLockError"],
	[SessionLeaseLostError, "SessionLeaseLostError"],
	[SessionLeaseFenceTimeoutError, "SessionLeaseFenceTimeoutError"],
	[SessionExclusiveStopError, "SessionExclusiveStopError"],
	[SQL.PostgresError, "PostgresError"],
	[PostgresJsError, "PostgresError"],
	[SQL.MySQLError, "MySQLError"],
	[SQL.SQLiteError, "SQLiteError"],
];

/**
 * A code `error` can be told by: an operating system's error code (`ENOSPC`), the SQLSTATE a database server sent, as
 * the PostgreSQL and MySQL clients read it from the server's answer, or a code the session store takes as a refusal
 * (`ERR_POSTGRES_CONNECTION_CLOSED`, `SQLITE_FULL`), each from a fixed list. Any other `code`, `errno` or `sqlState`
 * can be anything a store's adapter put there, a credential among them. Each client gives a server's answer one code
 * (`ERR_POSTGRES_SERVER_ERROR`, `ERR_MYSQL_SERVER_ERROR`): a SQLSTATE on any other error of the client is no server's.
 */
function wireCode(error: Error): string | undefined {
	const code: unknown = "code" in error ? error.code : undefined;
	if (typeof code !== "string") return undefined;
	const postgresAnswer =
		(error instanceof SQL.PostgresError || error instanceof PostgresJsError) && code === "ERR_POSTGRES_SERVER_ERROR";
	const mysqlAnswer = error instanceof SQL.MySQLError && code === "ERR_MYSQL_SERVER_ERROR";
	if (postgresAnswer || mysqlAnswer) return serverSqlState(error);
	return Object.hasOwn(os.constants.errno, code) || isStoreRefusedCode(code) ? code : undefined;
}

/**
 * What a client hears of a write the store refused: the store's code (`ENOSPC`, a server's SQLSTATE), else the class
 * of a store's error, else `Error`. Never its message: a database client can put its connection string there, a file
 * store a path. An indeterminate failure is named by the write that started it, else by what its repair met.
 */
function persistenceErrorCode(error: Error): string {
	const met =
		error instanceof SessionPersistenceIndeterminateError ? [error.operationError, ...error.recoveryErrors] : [error];
	const causes = met.flatMap(cause => (cause.cause instanceof Error ? [cause, cause.cause] : [cause]));
	for (const cause of causes) {
		const code = wireCode(cause);
		if (code) return code;
	}
	for (const cause of causes) {
		const named = WIRE_ERROR_CLASSES.find(([errorClass]) => cause instanceof errorClass);
		if (named) return named[1];
	}
	return "Error";
}

type AcpLifetimeNotification = {
	method:
		| "_omp/compaction/start"
		| "_omp/compaction/end"
		| "_omp/retry/start"
		| "_omp/retry/end"
		| "_omp/session/persistence";
	params: Record<string, unknown>;
};

/**
 * What `_omp/session/persistence` says of the store: a failure, with its code and the start and number of its
 * episode (see `SessionManager.onPersistenceError`), or its end.
 */
type PersistenceState = { failed: true; error: string; since: number; episode: number } | { failed: false };

/** What the store of a session being opened did before the session had a record, and the end of that observing. */
type OpeningPersistence = { heard: PersistenceState[]; stop: () => void };

type ManagedSessionRecord = {
	/** Stable ACP handle, independent of the underlying durable session. */
	readonly protocolSessionId: string;
	session: AgentSession;
	setToolUIContext: ((uiContext: ExtensionUIContext, hasUI: boolean) => void) | undefined;
	mcpManager: MCPManager | undefined;
	// Ordered queue of MCP tool refreshes for this record. Rebuilt per
	// `#configureMcpServers` call; drained on reconfigure so a stale in-flight
	// refresh can never land after a newer configuration's tools.
	mcpRefreshChain: Promise<void> | undefined;
	// MCP startup failures recorded during `#registerPreparedSession` (before
	// the newSession/loadSession response has told the client the session id).
	// Drained by `#emitBootstrapUpdates` behind the bootstrap race guard so
	// clients (Zed) cannot drop them as notifications for an unknown session.
	// `oauthCapable` marks http/sse servers, the only ones `/mcp reauth` can repair.
	pendingMcpStartupChunks: Array<{ name: string; message: string; oauthCapable: boolean }>;
	prePlanModel: { model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined } | undefined;
	planModelSync: Promise<void> | undefined;
	promptTurn: PromptTurnState | undefined;
	/**
	 * Session events that wait for their turn on the wire, for a client that takes agent turns: until
	 * the client can know the session, and while the turn before them closes. Undefined when events go
	 * out as they come.
	 */
	heldTurnEvents: HeldTurnEvent[] | undefined;
	/** The background jobs the client was last told of; see `#sendBackgroundJobs`. */
	sentJobs: BackgroundJobReport[];
	promptQueue: PromptQueueState;
	// Cancellation carriers for client prompts accepted on the wire whose
	// turn slot does not exist yet (queued behind another prompt or still
	// inside the dispatch window). Marked by cancel(); consumed at slot
	// creation so a stop never leaves a prompt streaming behind the client's back.
	pendingPromptDispatches: Array<PromptDispatchCancellation>;
	liveMessageId: string | undefined;
	liveMessageProgress: { textEmitted: boolean; thoughtEmitted: boolean } | undefined;
	toolArgsById: Map<string, unknown>;
	openToolCallIds: Set<string>;
	/** Live terminal cards of bash calls; absent when the client cannot draw them. */
	displayTerminals: AcpDisplayTerminals | undefined;
	extensionsConfigured: boolean;
	// Capture at registration, independently of prompt turns. Delivery opens
	// after the bootstrap guard or a client prompt proves the session is known.
	lifetimeUnsubscribe: (() => void) | undefined;
	commandMetadataUnsubscribe: (() => void) | undefined;
	lifetimeUpdatesReady: boolean;
	pendingLifetimeNotifications: AcpLifetimeNotification[] | undefined;
	/** Stops observing the store's failures and recoveries: subscribed at registration, held through the close. */
	persistenceUnsubscribe: (() => void) | undefined;
	/** The state the client was last sent or will be sent in `_omp/session/persistence`: each change goes out once. */
	persistenceFailed: boolean;
	/** The failure episode last sent: a failure of a later one is news, sent too. */
	persistenceEpisode: number | undefined;
	/** A close began: the client named the session, so `_omp/session/persistence` goes out at once. */
	persistenceOpen: boolean;
	/** The answer of the request that opened the session went out: the client knows its handle. */
	answered: boolean;
	/** The last `_omp/session/persistence` sent, which the answer to a close waits for. */
	persistenceDelivery: Promise<void> | undefined;
	/** Errors and warnings the session reported outside a prompt turn before delivery opened (see #deliverSessionNotice). */
	pendingSessionNotices: string[] | undefined;
	/**
	 * The deliveries of those messages still in flight, each with its text and whether standard error already has it:
	 * a close answers after them, and the exit's report writes the text of each one still unsettled (see
	 * reportUnstoredResults).
	 */
	noticeDeliveries: Map<Promise<void>, { text: string; written: boolean }>;
	/**
	 * Forwards the session journal's write failures to the client as a message, beside the state in
	 * `_omp/session/persistence` (see #observeStore); ends once the session's disposal settles.
	 */
	persistenceErrorUnsubscribe: (() => void) | undefined;
	/** Forwards the store's notices (a move to another journal, an incomplete archive recovery); ends with the disposal. */
	persistenceNoticeUnsubscribe: (() => void) | undefined;
	/** The session is being disposed: of its lifetime events, only its error and warning notices still go to the client. */
	disposing: boolean;
	closedError: RequestError | undefined;
	extensionUserMessageTasks: Set<Promise<void>>;
	/**
	 * Messages the client steered into a run that no run has taken yet, by tag, each with the tags of the prompts sent
	 * after it. They leave with the turn they were sent to: a rewind to one of those prompts leaves them waiting.
	 */
	waitingSteers: Map<string, Set<string>>;
};

type ReplayableMessage = {
	role: string;
	content?: unknown;
	display?: boolean;
	errorMessage?: string;
	toolCallId?: string;
	toolName?: string;
	details?: unknown;
	isError?: boolean;
};

type ReplayableToolItem = {
	type?: unknown;
	id?: unknown;
	name?: unknown;
	arguments?: unknown;
	input?: unknown;
	intent?: unknown;
};

type MCPConfigMap = {
	[name: string]: MCPServerConfig;
};

type MCPSource = {
	provider: string;
	providerName: string;
	path: string;
	level: "project";
};

type MCPSourceMap = {
	[name: string]: MCPSource;
};

type AcpSessionHandle = {
	session: AgentSession;
	setToolUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
};

type CreateAcpSession = (
	cwd: string,
	options?: { interactivePrompts?: boolean; agentTurns?: boolean },
) => Promise<AgentSession | AcpSessionHandle>;

function normalizeCreatedAcpSession(created: AgentSession | AcpSessionHandle): {
	session: AgentSession;
	setToolUIContext: AcpSessionHandle["setToolUIContext"] | undefined;
} {
	return "session" in created ? created : { session: created, setToolUIContext: undefined };
}

type AcpSpeechOption = {
	value: string;
	label: string;
	description?: string;
};

type AcpSpeechVoiceOption = {
	value: string;
	label: string;
};

type AcpSpeechTtsModelOption = AcpSpeechOption & {
	voices: AcpSpeechVoiceOption[];
};

function buildAcpSpeechModelsCatalog(): Record<string, unknown> {
	const localSelector = (modelId: string) => `local/${modelId}`;
	const defaultSpeechModel = localSelector(TTS_LOCAL_MODELS[0].key);
	const defaultDictationModel = localSelector(DEFAULT_STT_MODEL_KEY);
	const voices = TTS_LOCAL_VOICE_OPTIONS.map(({ value, label }) => ({ value, label }));
	// Speed settings are numeric, so presets are advertised as numbers clients can write back as-is.
	const speeds = TTS_SPEED_OPTIONS.map(({ value, label }) => ({ value: Number(value), label }));
	return {
		settings: {
			speechToTextModel: "modelRoles.dictation",
			textToSpeechModel: "modelRoles.speech",
			textToSpeechVoice: "tts.localVoice",
			speechVoice: "speech.voice",
			textToSpeechSpeed: "tts.localSpeed",
			speechSpeed: "speech.speed",
		},
		defaults: {
			speechToTextModel: defaultDictationModel,
			textToSpeechModel: defaultSpeechModel,
			voice: DEFAULT_TTS_VOICE,
			speed: DEFAULT_TTS_SPEED,
		},
		speechToText: {
			setting: "modelRoles.dictation",
			defaultValue: defaultDictationModel,
			models: STT_MODELS.map(({ key, label, description }) => ({
				value: localSelector(key),
				label,
				description,
			})),
		},
		textToSpeech: {
			modelSetting: "modelRoles.speech",
			voiceSetting: "tts.localVoice",
			speechVoiceSetting: "speech.voice",
			speedSetting: "tts.localSpeed",
			speechSpeedSetting: "speech.speed",
			defaultModel: defaultSpeechModel,
			defaultVoice: DEFAULT_TTS_VOICE,
			defaultSpeed: DEFAULT_TTS_SPEED,
			speedRange: { min: TTS_SPEED_MIN, max: TTS_SPEED_MAX },
			models: TTS_LOCAL_MODELS.map(({ key, label, description, voices: modelVoices }): AcpSpeechTtsModelOption => ({
				value: localSelector(key),
				label,
				description,
				voices: modelVoices.map(({ id, label: voiceLabel }) => ({ value: id, label: voiceLabel })),
			})),
			voices,
			speeds,
		},
	};
}

/**
 * Bridge an ExtensionUIContext form to ACP `unstable_createElicitation`.
 *
 * `dialogOptions.signal` short-circuits the elicitation if it is already
 * aborted and races the in-flight request against the abort event. The SDK
 * exposes no `cancel_elicitation` surface for form-mode elicitations
 * (`unstable_completeElicitation` is URL-mode only), so the ACP request itself
 * keeps running on the client side until the user dismisses it — but
 * resolving the local promise unblocks the caller (matches the RPC mode
 * pattern in `requestRpcEditor`). The abort listener is removed once the
 * elicitation settles so that callers which reuse the same signal across many
 * elicitations don't accumulate listeners and trip Node's `MaxListeners`
 * warning.
 *
 * `dialogOptions.timeout` mirrors `RpcExtensionUIContext.#createDialogPromise`:
 * when the timer fires before the client responds, `onTimeout` is invoked and
 * the caller's promise resolves to the stub fallback. Late SDK responses that
 * arrive after abort/timeout — both rejections and successful `accept`s —
 * are dropped silently (no `logger.warn`) to keep operator logs clean.
 *
 * A client that rejects the request (JSON-RPC error, unrenderable schema,
 * closed transport) rejects the returned promise with that error as `cause`:
 * `undefined` means the user dismissed the form, and a failed request is not
 * a user decision.
 */
async function elicitFormFromAcpClient(
	connection: AgentSideConnection,
	sessionId: string,
	method: string,
	message: string,
	properties: Record<string, ElicitationPropertySchema>,
	required: string[] | undefined,
	dialogOptions: ExtensionUIDialogOptions | undefined,
): Promise<Record<string, ElicitationContentValue> | ExtensionFormDismissal | undefined> {
	const signal = dialogOptions?.signal;
	if (signal?.aborted) {
		return undefined;
	}
	const { promise, resolve, reject } = Promise.withResolvers<CreateElicitationResponse | undefined>();
	let settled = false;
	let timeoutId: NodeJS.Timeout | undefined;
	const settle = (done: () => void) => {
		if (settled) return;
		settled = true;
		clearTimeout(timeoutId);
		signal?.removeEventListener("abort", onAbort);
		done();
	};
	const finish = (value: CreateElicitationResponse | undefined) => settle(() => resolve(value));
	const onAbort = () => finish(undefined);
	signal?.addEventListener("abort", onAbort, { once: true });
	if (dialogOptions?.timeout !== undefined) {
		timeoutId = setTimeout(() => {
			if (settled) return;
			try {
				dialogOptions.onTimeout?.();
			} catch (error) {
				// A throwing `onTimeout` must not leave the elicitation promise
				// pending — settle it via `finish` below regardless.
				logger.warn("ACP elicitation onTimeout threw", { acpSessionId: sessionId, method, error });
			}
			finish(undefined);
		}, dialogOptions.timeout);
		// A long pending timeout alone shouldn't keep the event loop alive when
		// the rest of the agent has shut down — matches `job-manager.ts` /
		// `executor.ts` timer hygiene. Connection + session lifetimes keep the
		// loop alive on the happy path.
		timeoutId.unref();
	}
	connection
		.unstable_createElicitation({
			mode: "form",
			sessionId,
			message,
			requestedSchema: {
				type: "object",
				properties,
				required,
			},
		})
		.then(finish, error => {
			// Caller may already have moved on via abort/timeout; suppress noise.
			if (settled) return;
			logger.warn("ACP elicitation failed", { acpSessionId: sessionId, method, error });
			const reason = error instanceof Error ? error.message : String(error);
			settle(() => reject(new Error(`ACP client failed the ${method} elicitation: ${reason}`, { cause: error })));
		});
	const response = await promise;
	if (!response) return undefined;
	if (isAcceptedElicitation(response) && response.content) return response.content;
	return response.action === "decline" ? "decline" : "cancel";
}

/**
 * Single-value elicitation for `select`/`confirm`/`input`/`editor` and plan
 * approval. A failed client request reads as no answer: these callers already
 * fail closed on `undefined` (deny, keep plan mode, skip input).
 */
async function elicitFromAcpClient(
	connection: AgentSideConnection,
	sessionId: string,
	method: "select" | "confirm" | "input" | "editor",
	message: string,
	property: ElicitationPropertySchema,
	dialogOptions: ExtensionUIDialogOptions | undefined,
): Promise<ElicitationContentValue | undefined> {
	try {
		const content = await elicitFormFromAcpClient(
			connection,
			sessionId,
			method,
			message,
			{ value: property },
			["value"],
			dialogOptions,
		);
		return typeof content === "object" ? content.value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Property holding each "Other" choice field's free-text answer:
 * `<name>__other` ({@link OTHER_SUFFIX}), with more underscores while another
 * control already uses it.
 */
function otherProperties(form: HtmlForm): Map<ChoiceField, string> {
	const taken = new Set([...form.fields.map(field => field.name), ...form.hidden.map(([name]) => name)]);
	const properties = new Map<ChoiceField, string>();
	for (const field of form.fields) {
		if (field.kind !== "choice" || !field.other || !field.name) continue;
		let property = `${field.name}${OTHER_SUFFIX}`;
		while (taken.has(property)) property += "_";
		taken.add(property);
		properties.set(field, property);
	}
	return properties;
}

/**
 * An elicitation schema with one property per named field: radios and single
 * selects as a string enum, a lone checkbox as a boolean, checkbox groups and
 * multi-selects as an array, number inputs as numbers, other text as strings.
 * Radio and checkbox groups get an extra optional string for their free-text
 * "Other" answer ({@link otherProperties}). Preselected options and prefilled
 * text are the properties' defaults. Each `<booldeck>` card is an optional
 * boolean without a default (left unanswered, a card is skipped).
 */
function formElicitationSchema(form: HtmlForm): {
	properties: Record<string, ElicitationPropertySchema>;
	required: string[];
} {
	const questions = fieldQuestions(form);
	const others = otherProperties(form);
	const properties: Record<string, ElicitationPropertySchema> = {};
	const required: string[] = [];
	for (const field of form.fields) {
		if (!field.name) continue;
		const title = questions.get(field) ?? field.name;
		if (field.required) required.push(field.name);
		if (field.kind === "choice") {
			const options = field.options.filter(option => !option.disabled);
			const entries = options.map(option => ({
				const: option.value,
				title: spansText(option.label) || option.value,
			}));
			const checked = options.filter(option => option.checked).map(option => option.value);
			if (isArrayChoice(field)) {
				properties[field.name] = { type: "array", title, items: { anyOf: entries }, default: checked };
			} else if (field.multi) {
				// A lone checkbox renders as one box: its own label says what checking it means.
				const boxLabel = entries[0]?.title;
				properties[field.name] = {
					type: "boolean",
					title: boxLabel ?? title,
					...(boxLabel !== undefined && title !== field.name && title !== boxLabel ? { description: title } : {}),
					default: checked.length > 0,
				};
			} else {
				properties[field.name] = {
					type: "string",
					title,
					oneOf: entries,
					...(checked[0] !== undefined ? { default: checked[0] } : {}),
				};
			}
			const other = others.get(field);
			if (other !== undefined) {
				properties[other] = {
					type: "string",
					title: `${title} — ${OTHER_LABEL}`,
					description: field.multi ? "Another answer, added to those checked" : "Your own answer instead",
				};
			}
			continue;
		}
		const description = field.placeholder.trim() ? { description: field.placeholder } : {};
		if (field.type === "number" || field.type === "range") {
			const value = textValue(field, field.value);
			properties[field.name] = {
				type: "number",
				title,
				...description,
				...(field.min !== undefined ? { minimum: field.min } : {}),
				...(field.max !== undefined ? { maximum: field.max } : {}),
				...(typeof value === "number" ? { default: value } : {}),
			};
			continue;
		}
		properties[field.name] = {
			type: "string",
			title,
			...description,
			...(field.minLength !== undefined ? { minLength: field.minLength } : {}),
			...(field.maxLength !== undefined ? { maxLength: field.maxLength } : {}),
			...(field.value ? { default: field.value } : {}),
		};
	}
	for (const card of form.cards) {
		if (!card.name) continue;
		const context = cardContext(card);
		properties[card.name] = {
			type: "boolean",
			title: cardQuestion(card),
			...(context ? { description: context } : {}),
		};
	}
	return { properties, required };
}

/** Form data from an accepted elicitation of {@link formElicitationSchema}, keeping only values the form offers. */
function formDataFromElicitation(form: HtmlForm, content: Record<string, ElicitationContentValue>): HtmlFormData {
	const others = otherProperties(form);
	const data: HtmlFormData = {};
	for (const [name, value] of form.hidden) data[name] = value;
	for (const field of form.fields) {
		if (!field.name) continue;
		const value = content[field.name];
		let formValue: HtmlFormValue | undefined;
		if (field.kind === "choice") {
			const picked = new Set(
				field.options.flatMap((option, index) => {
					const chosen = Array.isArray(value)
						? value.includes(option.value)
						: typeof value === "boolean"
							? value
							: value === option.value;
					return chosen ? [index] : [];
				}),
			);
			const other = others.get(field);
			const typed = other === undefined ? undefined : content[other];
			formValue = choiceValue(field, picked, typeof typed === "string" ? typed : undefined);
		} else {
			formValue = textValue(field, value === undefined || Array.isArray(value) ? "" : String(value));
		}
		if (formValue !== undefined) data[field.name] = formValue;
	}
	for (const card of form.cards) {
		const value = card.name ? content[card.name] : undefined;
		if (typeof value === "boolean") data[card.name] = value;
	}
	return data;
}

/** Narrows a `CreateElicitationResponse` to the accepted-with-content branch; the SDK's `action: string` catch-all arm otherwise defeats literal narrowing on `action !== "accept"`. */
function isAcceptedElicitation(
	response: CreateElicitationResponse | undefined,
): response is Extract<CreateElicitationResponse, { action: "accept" }> {
	return response?.action === "accept";
}

/**
 * Build an {@link ExtensionUIContext} that translates skill/extension UI
 * requests into ACP elicitations against `connection` for the session
 * returned by `getSessionId()`. Hosts supply the stable protocol handle,
 * even when an extension changes the underlying durable session.
 *
 * The non-elicitation surface (custom components, theming, terminal
 * input) remains stubbed — ACP clients render those themselves or not
 * at all. Capability gating respects the client's `initialize`
 * advertisement.
 */
export function createAcpExtensionUiContext(
	connection: AgentSideConnection,
	getSessionId: () => string,
	clientCapabilities: ClientCapabilities | undefined,
): ExtensionUIContext {
	const supportsForm = clientCapabilities?.elicitation?.form != null;
	/** An HTML form as one ACP form elicitation: its data, the client's explicit decline or cancel, or `undefined` once aborted. */
	const formFromAcpClient = async (
		html: string,
		dialogOptions: ExtensionUIDialogOptions | undefined,
	): Promise<ExtensionFormDialogResult | ExtensionFormDismissal | undefined> => {
		const form = parseHtmlForm(html);
		const { properties, required } = formElicitationSchema(form);
		let timedOut = false;
		const content = await elicitFormFromAcpClient(
			connection,
			getSessionId(),
			"formDialog",
			// Section titles and captions already title the field properties ({@link formContext}).
			formContext(form).join("\n\n") || "Fill in the form",
			properties,
			required.length > 0 ? required : undefined,
			{
				...dialogOptions,
				onTimeout: () => {
					timedOut = true;
					dialogOptions?.onTimeout?.();
				},
			},
		);
		if (timedOut) return { data: defaultFormData(form), timedOut: true };
		if (typeof content !== "object") return content;
		return { data: formDataFromElicitation(form, content) };
	};
	return {
		supportsEditor: false,
		select: async (title, options, dialogOptions) => {
			if (!supportsForm) return undefined;
			const value = await elicitFromAcpClient(
				connection,
				getSessionId(),
				"select",
				title,
				{ type: "string", enum: options.map(getExtensionUISelectOptionLabel) },
				dialogOptions,
			);
			return typeof value === "string" ? value : undefined;
		},
		confirm: async (title, message, dialogOptions) => {
			if (!supportsForm) return false;
			const value = await elicitFromAcpClient(
				connection,
				getSessionId(),
				"confirm",
				message.trim().length > 0 ? `${title}\n\n${message}` : title,
				{ type: "boolean" },
				dialogOptions,
			);
			return typeof value === "boolean" ? value : false;
		},
		input: async (title, placeholder, dialogOptions) => {
			// ACP form-mode elicitation has no masked/password field and the ACP spec
			// forbids falling back to form mode for secrets or credentials.
			if (!supportsForm || dialogOptions?.secret) return undefined;
			const value = await elicitFromAcpClient(
				connection,
				getSessionId(),
				"input",
				title,
				// ACP's `StringPropertySchema` has no `placeholder` field, so we
				// surface the placeholder text as `description` — the closest
				// semantic field a client can render alongside the input.
				// Empty / whitespace-only placeholders are treated as absent.
				{ type: "string", ...(placeholder?.trim() ? { description: placeholder } : {}) },
				dialogOptions,
			);
			return typeof value === "string" ? value : undefined;
		},
		askDialog: async (questions, dialogOptions) => {
			if (!supportsForm) return undefined;
			const properties: Record<string, ElicitationPropertySchema> = {};
			for (const [index, question] of questions.entries()) {
				const key = `q${index}`;
				const entries = question.options.map(option => ({
					const: option.label,
					title: option.label,
					...(option.description?.trim() ? { description: option.description.trim() } : {}),
				}));
				const description = question.header?.trim();
				if (entries.length > 0) {
					if (question.multi === true) {
						properties[key] = {
							type: "array",
							title: question.question,
							...(description ? { description } : {}),
							items: { anyOf: entries },
						};
					} else {
						const recommended = question.recommended;
						properties[key] = {
							type: "string",
							title: question.question,
							...(description ? { description } : {}),
							oneOf: entries,
							...(recommended !== undefined && recommended >= 0 && recommended < question.options.length
								? { default: question.options[recommended].label }
								: {}),
						};
					}
				}
				properties[`${key}${OTHER_SUFFIX}`] = { type: "string", title: OTHER_OPTION };
			}

			let timedOut = false;
			const content = await elicitFormFromAcpClient(
				connection,
				getSessionId(),
				"askDialog",
				questions.length === 1 ? questions[0].question : `Answer ${questions.length} questions`,
				properties,
				undefined,
				{
					...dialogOptions,
					onTimeout: () => {
						timedOut = true;
						dialogOptions?.onTimeout?.();
					},
				},
			);
			if (timedOut) return timedOutAskDialogResult(questions);
			if (typeof content !== "object") return undefined;

			return {
				kind: "submit",
				results: questions.map((question, index) => {
					const key = `q${index}`;
					const otherKey = `${key}${OTHER_SUFFIX}`;
					const labels = question.options.map(option => option.label);
					const otherValue = content[otherKey];
					const customInput = typeof otherValue === "string" && otherValue.trim() ? otherValue.trim() : undefined;
					const value = content[key];
					const selectedOptions =
						question.multi === true
							? Array.isArray(value)
								? value.filter(candidate => typeof candidate === "string" && labels.includes(candidate))
								: []
							: customInput === undefined && typeof value === "string" && labels.includes(value)
								? [value]
								: [];
					return {
						id: question.id,
						question: question.question,
						options: labels,
						multi: question.multi ?? false,
						selectedOptions,
						customInput,
					};
				}),
			};
		},
		formDialog: supportsForm
			? async (html, dialogOptions) => {
					const answer = await formFromAcpClient(html, dialogOptions);
					return typeof answer === "string" ? undefined : answer;
				}
			: undefined,
		declinableFormDialog: supportsForm
			? async (html, dialogOptions) => (await formFromAcpClient(html, dialogOptions)) ?? "cancel"
			: undefined,
		notify: (message, type) => {
			logger.debug("ACP extension notification", { message, type });
		},
		onTerminalInput: () => () => {},
		rerenderMessage: () => {},
		refreshTranscript: () => {},
		getLinkClicksAvailable: () => false,
		setStatus: () => {},
		setWorkingMessage: () => {},
		setWidget: () => {},
		setFooter: () => {},
		setHeader: () => {},
		setTitle: () => {},
		custom: async () => undefined as never,
		pasteToEditor: () => {},
		setEditorText: () => {},
		getEditorText: () => "",
		editor: async (title, prefill, dialogOptions) => {
			if (!supportsForm) return undefined;
			const value = await elicitFromAcpClient(
				connection,
				getSessionId(),
				"editor",
				title,
				{ type: "string", ...(prefill ? { default: prefill } : {}) },
				dialogOptions,
			);
			return typeof value === "string" ? value : undefined;
		},
		addAutocompleteProvider: () => {},
		get theme() {
			return extensionTheme(currentTheme());
		},
		getAllThemes: async () => [],
		getTheme: async () => undefined,
		setTheme: async () => ({ success: false, error: "Theme changes are unavailable in ACP mode" }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};
}

/** How an {@link AcpAgent} serves its client. */
export interface AcpAgentOptions {
	/**
	 * Whether this run keeps its sessions in the session store; false under `--no-session`. Without it the agent
	 * neither advertises nor serves `session/list`, `session/load`, `session/resume` and `session/fork`, nor serves
	 * `_omp/sessions/listAll`, `_omp/projects/list` and `_omp/chats/byCwd`: it refuses each before it reads the
	 * store, also for a session of this run. Defaults to true.
	 */
	persistSessions?: boolean;
	/** Where this run keeps its sessions (`--session-dir`), in place of a directory for each cwd. */
	sessionDir?: string;
}

export class AcpAgent implements Agent {
	#connection: AgentSideConnection;
	#initialSession: AgentSession | undefined;
	#createSession: CreateAcpSession;
	#sessions = new Map<string, ManagedSessionRecord>();
	/** Side questions beside these sessions (`session/fork` with `_meta.omp.aside`), by the ID the client got. */
	readonly #asides: AcpAsides;
	/** Serializes writes of the handle map ({@link readAcpSessionHandles}). */
	#handleWrites: Promise<void> = Promise.resolve();
	/**
	 * The close in flight for each session id, which has left {@link #sessions}: a session/close, a cancel whose
	 * cleanup timed out, or this agent's dispose. A later close or cancel of that session waits for it and answers as
	 * it does (see {@link #closeManagedSession}), and a session/load, session/resume or session/fork of that id waits
	 * for it first. The agent holds at most one record of an id (see {@link #openingSessions}), so one entry per id
	 * holds every close of it.
	 */
	readonly #closingSessions = new Map<string, { record: ManagedSessionRecord; close: Promise<void> }>();
	/**
	 * The session/load or session/resume opening each session id. Another load or resume of that id joins it and
	 * answers with the record it opens, so the agent never holds two records of one id: a record the agent no longer
	 * held would be closed by nobody, and a close of one record would not be waited for by a request of the other.
	 */
	readonly #openingSessions = new Map<string, Promise<ManagedSessionRecord>>();
	#disposePromise: Promise<void> | undefined;
	/**
	 * Closes of this connection's sessions still running, `session/new`/load/fork calls of its factory (which
	 * closes a session that fails its checks), and each of those opens until it registered its session or disposed the
	 * one it made (an open the dispose refuses disposes it). A close leaves the process-wide state up once it settles,
	 * so the connection's teardown waits for them before it runs the process exit's ({@link runProcessExitTeardown}),
	 * and no session an open made outlives the teardown.
	 */
	readonly #closesInFlight = new Set<Promise<unknown>>();
	/**
	 * The connection's factory, held in {@link #closesInFlight}: a call closes the session it made when it fails. Once
	 * the dispose began it makes no session: one made then would be refused at its registration anyway.
	 */
	readonly #openSession: CreateAcpSession = (cwd, options) =>
		this.#disposePromise
			? Promise.reject(new Error("ACP agent is shutting down"))
			: this.#trackClose(this.#createSession(cwd, options));
	/**
	 * The records of sessions still opening: registered with the session's observers, not yet in {@link #sessions}.
	 * A notice one of them holds is named by the exit's report ({@link reportUnstoredResults}).
	 */
	readonly #preparingRecords = new Set<ManagedSessionRecord>();
	#cleanupRegistered = false;
	#clientCapabilities: ClientCapabilities | undefined;
	/**
	 * The client asked in `initialize` (`clientCapabilities._meta.omp.agentTurns`) to take the turns the
	 * agent starts itself. Without it such turns wait for the next prompt, as for any ACP client.
	 */
	#agentTurns = false;
	/**
	 * The client asked in `initialize` (`clientCapabilities._meta.omp.agentMessageCalls`) to be told of a call that
	 * messages another agent, without its text. Without it such a call stays off the stream.
	 */
	#agentMessageCalls = false;
	/** The client asked in `initialize` (`clientCapabilities.session.cursors`) for the cursors `_session/rewind` takes. */
	#sessionCursors = false;
	#cancelCleanupTimeoutMs = ACP_CANCEL_CLEANUP_TIMEOUT_MS;
	#blobs = new BlobStore(getBlobsDir());
	readonly #persistSessions: boolean;
	readonly #sessionDir: string | undefined;

	constructor(
		connection: AgentSideConnection,
		createSession: CreateAcpSession,
		initialSession?: AgentSession,
		options: AcpAgentOptions = {},
	) {
		this.#connection = connection;
		this.#asides = new AcpAsides(notification => connection.sessionUpdate(notification));
		this.#initialSession = initialSession;
		this.#createSession = createSession;
		this.#persistSessions = options.persistSessions ?? true;
		this.#sessionDir = options.sessionDir;
	}

	setCancelCleanupTimeoutForTesting(timeoutMs: number): void {
		this.#cancelCleanupTimeoutMs = Math.max(1, timeoutMs);
	}

	async initialize(params: InitializeRequest): Promise<InitializeResponse> {
		this.#registerConnectionCleanup();
		this.#clientCapabilities = params.clientCapabilities;
		const requestedOmp: unknown = params.clientCapabilities?._meta?.omp;
		this.#agentTurns =
			typeof requestedOmp === "object" &&
			requestedOmp !== null &&
			"agentTurns" in requestedOmp &&
			requestedOmp.agentTurns === true;
		this.#agentMessageCalls =
			typeof requestedOmp === "object" &&
			requestedOmp !== null &&
			"agentMessageCalls" in requestedOmp &&
			requestedOmp.agentMessageCalls === true;
		const requestedCursors: unknown = params.clientCapabilities?.session?.cursors;
		this.#sessionCursors = typeof requestedCursors === "object" && requestedCursors !== null;
		const authMethods: AuthMethod[] = [
			{
				id: "agent",
				name: "Use existing local credentials",
				description: "Authenticate via the provider keys/OAuth state already configured under ~/.omp.",
			},
		];
		if (params.clientCapabilities?.auth?.terminal === true) {
			authMethods.push({
				type: "terminal",
				id: "terminal",
				name: "Set up omp in terminal",
				description: "Launch the omp TUI to add provider keys and select models.",
				args: [ACP_TERMINAL_AUTH_FLAG],
			});
		}
		return {
			protocolVersion: PROTOCOL_VERSION,
			agentInfo: {
				name: "omp",
				title: "omp",
				version: VERSION,
			},
			authMethods,
			agentCapabilities: {
				loadSession: this.#persistSessions,
				mcpCapabilities: {
					http: true,
					sse: true,
				},
				promptCapabilities: {
					embeddedContext: true,
					image: true,
				},
				sessionCapabilities: this.#persistSessions
					? { list: {}, fork: { _meta: { omp: { aside: true } } }, resume: {}, close: {} }
					: { close: {} },
			},
			// Top-level `_meta` (sibling of `agentCapabilities`) is where
			// claude-agent-acp and codex-acp advertise steering; clients such as
			// agent-shell gate `_session/steering` on it.
			_meta: {
				steering: { supported: true },
				// The agent keeps a client's ID of a message in the saved row, so only a stored session has it.
				...(this.#persistSessions ? { [MESSAGE_ID_KEY]: true } : {}),
				// Granted flags only, so a client never relies on one the agent does not honor.
				...(requestedOmp === undefined
					? {}
					: {
							omp: {
								agentTurns: this.#agentTurns,
								...(this.#agentMessageCalls ? { agentMessageCalls: true } : {}),
							},
						}),
			},
		};
	}

	async authenticate(params: AuthenticateRequest): Promise<AuthenticateResponse> {
		// ACP spec: `methodId` must be one of the methods advertised by `initialize`.
		// Reject anything else so malformed clients fail fast rather than appearing
		// authenticated and surfacing a downstream model failure later.
		const supportsTerminalAuth = this.#clientCapabilities?.auth?.terminal === true;
		const validMethods = supportsTerminalAuth ? ["agent", "terminal"] : ["agent"];
		if (!validMethods.includes(params.methodId)) {
			throw new Error(`Unknown ACP auth method: ${params.methodId}`);
		}
		return {};
	}

	async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
		this.#assertAbsoluteCwd(params.cwd);
		const record = await this.#trackClose(this.#createNewSessionRecord(params.cwd, params.mcpServers));
		await record.session.modelRegistry.awaitBackgroundRefresh();
		const response: NewSessionResponse = {
			sessionId: record.protocolSessionId,
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record);
		return response;
	}

	async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
		this.#assertPersistedSessions("session/load");
		this.#assertAbsoluteCwd(params.cwd);
		const record = await this.#openManagedSession(params.sessionId, params.cwd, params.mcpServers);
		await this.#replaySessionHistory(record);
		await record.session.modelRegistry.awaitBackgroundRefresh();
		const response: LoadSessionResponse = {
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record);
		return response;
	}

	async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
		this.#assertPersistedSessions("session/list");
		if (params.cwd) {
			this.#assertAbsoluteCwd(params.cwd);
		}
		for (const record of this.#sessions.values()) {
			await record.session.sessionManager.flush();
		}
		const page = await listSessionPage(defaultSessionStorage(), {
			sessionDir: params.cwd ? await SessionManager.getDefaultSessionDirAsync(params.cwd) : undefined,
			cursor: this.#parseCursor(params.cursor ?? undefined),
			limit: SESSION_PAGE_SIZE,
			pinnedIds: await loadPinnedSessionIds(),
			// An unprompted session/new stub is not history; load by id still finds it.
			withoutEmpty: true,
		});
		return {
			sessions: page.sessions.map(session => this.#toSessionInfo(session)),
			nextCursor: page.next ? `${page.next.file}.${page.next.skip}` : undefined,
		};
	}

	async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
		this.#assertPersistedSessions("session/resume");
		this.#assertAbsoluteCwd(params.cwd);
		const record = await this.#openManagedSession(params.sessionId, params.cwd, params.mcpServers ?? []);
		await record.session.modelRegistry.awaitBackgroundRefresh();
		const response: ResumeSessionResponse = {
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record);
		return response;
	}

	async unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
		this.#assertPersistedSessions("session/fork");
		this.#assertAbsoluteCwd(params.cwd);
		if (asksForAside(params._meta)) {
			const sessionId = this.#asides.open(this.#getSessionRecord(params.sessionId));
			return { sessionId, _meta: { omp: { aside: true } } };
		}
		const record = await this.#trackClose(this.#forkManagedSession(params));
		await record.session.modelRegistry.awaitBackgroundRefresh();
		const response: ForkSessionResponse = {
			sessionId: record.protocolSessionId,
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record);
		return response;
	}

	async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
		if (this.#asides.end(params.sessionId)) return {};
		const held = this.#sessions.get(params.sessionId);
		// A close already under way (a session/close that came first, a cancel whose cleanup timed out, or this agent's
		// dispose) answers this one too: the client may drop the connection on the first answer, so none comes before
		// the close has ended.
		const record = held ?? this.#closingSessions.get(params.sessionId)?.record;
		// A session this agent does not hold, and no close of it in flight: nothing is left to wait for.
		if (!record) return {};
		// The client named the session, so it knows it: what its teardown reports needs no bootstrap guard.
		this.#activateLifetimeUpdates(record);
		// The client discarded this thread: a never-prompted stub goes with it. Connection
		// teardown keeps it, since clients restore their last open thread id on restart.
		if (held) record.session.sessionManager.dropOnCloseIfEmpty();
		await this.#closeManagedSession(params.sessionId, record);
		// A close that joined one in flight sent, at its activation above, what the store did before: the close in flight
		// may have read the last `_omp/session/persistence` send before that one, so the answer waits for it here too.
		await record.persistenceDelivery?.catch(() => {});
		return {};
	}

	async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
		const record = this.#getSessionRecord(params.sessionId);
		await this.#applyModeChange(record, params.modeId);
		await this.#connection.sessionUpdate({
			sessionId: record.protocolSessionId,
			update: this.#buildCurrentModeUpdate(record.session),
		});
		await this.#pushConfigOptionUpdate(record);
		return {};
	}

	async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
		const record = this.#getSessionRecord(params.sessionId);
		if (typeof params.value === "boolean") {
			throw new Error(`Unsupported boolean ACP config option: ${params.configId}`);
		}

		switch (params.configId) {
			case MODE_CONFIG_ID:
				await this.#applyModeChange(record, params.value);
				break;
			case MODEL_CONFIG_ID:
				await this.#setModelById(record.session, params.value);
				break;
			case THINKING_CONFIG_ID:
				this.#setThinkingLevelById(record.session, params.value);
				break;
			default:
				throw new Error(`Unknown ACP config option: ${params.configId}`);
		}

		// When mode is changed via the generic config-option API, mirror the
		// `current_mode_update` notification that `setSessionMode` emits so
		// ACP clients tracking session-mode state see a consistent transition.
		if (params.configId === MODE_CONFIG_ID) {
			await this.#connection.sessionUpdate({
				sessionId: record.protocolSessionId,
				update: this.#buildCurrentModeUpdate(record.session),
			});
		}

		// Before lifetime delivery is ready, explicit client requests still
		// receive their config update here. Once ready, the model/thinking
		// event supplies that update without a duplicate push.
		const handledBySubscription =
			(params.configId === THINKING_CONFIG_ID || params.configId === MODEL_CONFIG_ID) && record.lifetimeUpdatesReady;
		if (!handledBySubscription) {
			await this.#pushConfigOptionUpdate(record);
		}
		return { configOptions: this.#buildConfigOptions(record.session) };
	}

	async prompt(params: PromptRequest): Promise<PromptResponse> {
		if (this.#asides.has(params.sessionId)) {
			const { text, images } = this.#convertPromptBlocks(params.prompt);
			return await this.#asides.prompt(params.sessionId, text, images);
		}
		const record = this.#getSessionRecord(params.sessionId);
		this.#activateLifetimeUpdates(record);
		const activeTurn = record.promptTurn;
		// A `_session/steering` refusal (`promptRequired`) now only ever
		// happens while no client prompt owns the turn (idle, or an
		// autonomous wake with no client forwarder) or during abort: the
		// mid-dispatch window parks instead (see #handleSessionSteering), so
		// a steer resubmitted through `session/prompt` can only arrive as an
		// idle new turn (queued normally) or inside the abort window — where
		// the implicit cancel below matches the user's stop intent. No
		// resubmission bookkeeping is needed here anymore.
		// An agent turn is not the client's to stop by prompting, nor is the run after a closing turn: the
		// prompt waits for that turn's end below.
		if (
			activeTurn &&
			!activeTurn.agentTurn &&
			!activeTurn.closing &&
			!activeTurn.settled &&
			record.session.isStreaming
		) {
			// New prompt arrived while the previous turn is still in-flight (e.g. the
			// client sent a message immediately after pressing stop, before or without
			// a preceding session/cancel notification). Implicitly cancel the running
			// turn so the new prompt can queue behind the abort cleanup — identical to
			// what cancel() does when called explicitly. #beginCancelCleanup is
			// idempotent, so a concurrent session/cancel notification is harmless.
			// Mirror cancel()'s timeout handling: if abort() hangs past the cleanup
			// timeout, close the managed session instead of leaving it registered
			// with a still-streaming AgentSession. The queued prompt below observes
			// the same cleanup rejection and fails accordingly.
			this.#beginCancelCleanup(record, activeTurn).catch(async (error: unknown) => {
				logger.warn("ACP cancel cleanup timed out; closing session", {
					acpSessionId: record.protocolSessionId,
					error,
				});
				await this.#closeManagedSession(params.sessionId, record);
			});
		}
		// A cancel that lands between this prompt's wire acceptance and its
		// turn slot creation must still stop it (the client believes it stopped
		// the session). The carrier is marked by cancel() and consumed below.
		const cancellation: PromptDispatchCancellation = { cancelled: false };
		record.pendingPromptDispatches.push(cancellation);
		try {
			return await this.#queuePrompt(record, async () => {
				let waitedOut: PromptTurnState | undefined;
				// The agent can start a turn of its own during each wait: look again after it, so that nothing
				// comes between the last look and this prompt's turn.
				for (;;) {
					const previousTurn = record.promptTurn;
					if (previousTurn && previousTurn !== waitedOut) {
						// Wait for any prompt that's still settling or whose cancel cleanup is
						// still in flight. We deliberately swallow the prompt rejection (the
						// owning caller already received it) but let cleanup rejections
						// propagate — a timed-out cancel must fail this queued prompt instead
						// of letting it run on a session that is about to be closed.
						await previousTurn.promise.catch(() => undefined);
						await previousTurn.cleanup;
						waitedOut = previousTurn;
					} else if (record.planModelSync) {
						await record.planModelSync;
					} else {
						break;
					}
				}
				this.#throwIfRecordClosed(record);

				const converted = this.#convertPromptBlocks(params.prompt);
				const promptTurn = this.#createTurnState(record, undefined);
				record.promptTurn = promptTurn;
				promptTurn.unsubscribe = record.session.subscribe(event => {
					this.#trackPromptEvent(record, event);
				});

				// Cancelled before the turn ever started (dispatch window or
				// queued behind a cancelled predecessor): settle the wire
				// response cancelled instead of starting a run the client
				// has already stopped.
				if (cancellation.cancelled) {
					const cleanup = this.#beginCancelCleanup(record, record.promptTurn);
					// Observe the cleanup barrier: an abort that hangs past the timeout
					// closes the managed session instead of surfacing an unhandled rejection
					// (mirrors cancel() and the implicit-cancel guard above).
					cleanup.catch(async (error: unknown) => {
						logger.warn("ACP cancel cleanup timed out; closing session", {
							sessionId: record.protocolSessionId,
							error,
						});
						await this.#closeManagedSession(record.protocolSessionId, record);
					});
					return await promptTurn.promise;
				}

				// A prompt waits out autonomous turns (the implicit-cancel guard above leaves them
				// alone), but another client's prompt in
				// flight on the session still lands on AgentSession's busy guard. Type that
				// failure for the wire instead of letting transport.ts wrap it as a generic
				// -32603 internal error.
				const owningTurn = record.promptTurn;
				const tag = this.#messageTag(params._meta);
				if (this.#sessionCursors) promptTurn.cursorTag = tag;
				if (tag !== undefined) for (const later of record.waitingSteers.values()) later.add(tag);
				this.#runPromptOrCommand(record, converted.text, converted.images, tag).catch((error: unknown) => {
					if (!this.#ownsSettlement(record, owningTurn)) {
						logger.debug("ACP prompt run rejected after cancel/supersede", { error });
						return;
					}
					this.#finishPrompt(
						record,
						undefined,
						error instanceof AgentBusyError
							? RequestError.sessionBusy(error.message, {
									reason: "session_busy",
									hint: "steer|followUp|wait",
								})
							: error,
					);
				});

				return await promptTurn.promise;
			});
		} finally {
			const index = record.pendingPromptDispatches.indexOf(cancellation);
			if (index >= 0) {
				record.pendingPromptDispatches.splice(index, 1);
			}
		}
	}

	/** The client's ID of a message, or one of ours when a rewind has to find the message again. */
	#messageTag(meta: unknown): string | undefined {
		return messageIdOf(meta) ?? (this.#sessionCursors ? crypto.randomUUID() : undefined);
	}

	async #queuePrompt<T>(record: ManagedSessionRecord, run: () => Promise<T>): Promise<T> {
		const nextQueue = Promise.withResolvers<void>();
		const releaseQueue = nextQueue.resolve;
		const previousQueue = record.promptQueue;
		record.promptQueue = {
			promise: nextQueue.promise,
			release: releaseQueue,
		};
		await previousQueue.promise;
		try {
			this.#throwIfRecordClosed(record);
			return await run();
		} finally {
			releaseQueue();
			if (record.promptQueue.release === releaseQueue) {
				record.promptQueue.release = undefined;
			}
		}
	}

	#throwIfRecordClosed(record: ManagedSessionRecord): void {
		if (record.closedError) {
			throw record.closedError;
		}
	}

	#trackPromptEvent(record: ManagedSessionRecord, event: AgentSessionEvent): void {
		const turn = record.promptTurn;
		// What follows a turn's end belongs to the next turn: `#routeAgentTurnEvent` holds it.
		if (!turn || turn.closing) return;
		const turnEnd = this.#isTurnEnd(event);
		if (turnEnd) {
			// A client prompt that ends at agent_end keeps taking the results that arrive while it settles. A
			// pause for outside work ends it now: the work's result starts a turn of its own.
			if (turn.agentTurn || event.type === "agent_pause") {
				turn.closing = true;
				if (turn.agentTurn) turn.agentTurn.moreWorkOwed = event.type === "agent_pause" && holdsRun(record.session);
			}
			turn.latestTerminalOutcome = this.#resolvePromptOutcome(event, turn.cancelRequested);
		}
		// Only one terminal handler settles the prompt; it drains the others without waiting on itself.
		const owner = turnEnd && turn.settlementHandler === undefined;
		const handling = this.#handlePromptEvent(record, turn, event, owner).catch((error: unknown) => {
			logger.warn("ACP prompt event handler failed", { error });
		});
		if (owner) turn.settlementHandler = handling;
		turn.promptEventHandlers.add(handling);
		void handling.finally(() => turn.promptEventHandlers.delete(handling));
	}

	/**
	 * Whether `event` ends the turn it belongs to. For a client that takes agent turns, so does a pause
	 * that only outside work can resume: that work starts a turn of its own when it is done.
	 */
	#isTurnEnd(event: AgentSessionEvent): event is TurnEndEvent {
		return event.type === "agent_end" || (this.#agentTurns && event.type === "agent_pause" && event.awaiting);
	}

	#createTurnState(record: ManagedSessionRecord, agentTurn: AgentTurnReport | undefined): PromptTurnState {
		const settlement = Promise.withResolvers<PromptResponse>();
		return {
			agentTurn,
			closing: false,
			abortController: new AbortController(),
			cancelRequested: false,
			settled: false,
			settlementHandler: undefined,
			latestTerminalOutcome: undefined,
			promptEventHandlers: new Set(),
			errorTextDelivery: undefined,
			cleanup: undefined,
			publishedToolCalls: new Map(),
			usageBaseline: this.#cloneUsageStatistics(record.session.sessionManager.getUsageStatistics()),
			unsubscribe: undefined,
			resolve: settlement.resolve,
			reject: settlement.reject,
			promise: settlement.promise,
			cursorTag: undefined,
		};
	}

	/** Open the turn of a run that no client prompt owns: the agent started it, or its prompt was answered. */
	#openAgentTurn(record: ManagedSessionRecord, cause: AgentTurnReport["cause"]): PromptTurnState {
		const turn = this.#createTurnState(record, {
			id: crypto.randomUUID(),
			cause,
			startSent: false,
			endSent: false,
			moreWorkOwed: false,
		});
		record.promptTurn = turn;
		return turn;
	}

	/**
	 * Give a session event to the agent turn it belongs to, for a client that takes agent turns. A
	 * client prompt's turn has its own subscription; a run that no turn owns opens an agent turn.
	 */
	#routeAgentTurnEvent(record: ManagedSessionRecord, event: AgentSessionEvent): void {
		if (!this.#agentTurns) return;
		// A notice goes once: the turn that maps it now takes it (a client prompt's through its own subscription), and
		// the lifetime subscription sends any other ({@link #handleLifetimeEvent}); none is held for a later turn.
		if (event.type === "notice") {
			if (record.promptTurn?.agentTurn && this.#turnMapsNotice(record)) this.#trackPromptEvent(record, event);
			return;
		}
		if (record.heldTurnEvents) {
			record.heldTurnEvents.push(event);
			return;
		}
		const turn = record.promptTurn;
		if (turn && !turn.settled) {
			// Two turns never mix: what follows a turn's end waits until that end is on the wire.
			if (turn.closing) {
				record.heldTurnEvents = [event];
				return;
			}
			// A cancelled turn settles only once its accepted updates are out (`#finishCancelledAfterHandlers`).
			// The rest of its own run is not reported; a new run waits for that settlement to open its turn.
			if (turn.cancelRequested) {
				if (event.type === "agent_start" && !(turn.cleanup && record.session.isAborting)) {
					record.heldTurnEvents = [event];
				}
				return;
			}
			// A client prompt's own subscription carries its run.
			if (turn.agentTurn) this.#trackPromptEvent(record, event);
			return;
		}
		// Outside a run there is no turn to report. A cancelled turn's own run can still open while its
		// abort unwinds; any other run there is new, such as one a queued message starts.
		if (event.type !== "agent_start" || (turn?.cleanup && record.session.isAborting)) return;
		this.#openAgentTurn(record, "agent");
		this.#trackPromptEvent(record, event);
	}

	/** Route the events held back, in order; a turn's end among them holds the rest again. */
	#releaseTurnEvents(record: ManagedSessionRecord): void {
		const held = record.heldTurnEvents;
		record.heldTurnEvents = undefined;
		for (const event of held ?? []) {
			if (event === SESSION_REPLACED) this.#abandonAgentTurn(record);
			else this.#routeAgentTurnEvent(record, event);
		}
	}

	/** Tell the client an agent turn started, once, with what opened it when `firstEvent` says so. */
	#sendAgentTurnStart(record: ManagedSessionRecord, turn: PromptTurnState, firstEvent?: AgentSessionEvent): void {
		const report = turn.agentTurn;
		if (!report || report.startSent) return;
		report.startSent = true;
		const message = firstEvent?.type === "message_start" ? firstEvent.message : undefined;
		const detail =
			message?.role === "user"
				? "message"
				: message && "customType" in message && typeof message.customType === "string"
					? message.customType
					: undefined;
		this.#trackLifetimeDelivery(
			record,
			"_omp/turn/start",
			this.#connection.extNotification("_omp/turn/start", {
				sessionId: record.protocolSessionId,
				turnId: report.id,
				cause: report.cause,
				...(detail === undefined ? {} : { detail }),
			}),
		);
	}

	/**
	 * Send a settled agent turn's end, the counterpart of a prompt's answer. The turn keeps its slot
	 * until the end is on the wire, so events that follow and a client prompt queued behind it wait.
	 */
	#endAgentTurn(
		record: ManagedSessionRecord,
		turn: PromptTurnState,
		report: AgentTurnReport,
		stopReason: PromptResponse["stopReason"],
		error: unknown,
	): void {
		this.#sendAgentTurnStart(record, turn);
		record.heldTurnEvents ??= [];
		const protocolError =
			error === undefined
				? undefined
				: error instanceof RequestError
					? error
					: RequestError.internalError({ details: error instanceof Error ? error.message : String(error) });
		const end = {
			sessionId: record.protocolSessionId,
			turnId: report.id,
			stopReason,
			// A stopped run starts no turn for the work it leaves behind.
			moreWorkOwed: report.moreWorkOwed && stopReason !== "cancelled",
			...(protocolError ? { error: protocolError.toErrorResponse() } : {}),
		};
		const deliverEnd = async (): Promise<void> => {
			// Nothing of the turn may follow its end, and a client can read the turn's stored rows once it has the end.
			await this.#waitForPromptEventHandlers(turn);
			await record.session.sessionManager.flush().catch((flushError: unknown) => {
				logger.warn("ACP turn ends before its rows are stored", {
					acpSessionId: record.protocolSessionId,
					error: flushError,
				});
			});
			await this.#connection.extNotification("_omp/turn/end", end);
		};
		void deliverEnd()
			.catch((deliveryError: unknown) => {
				logger.warn("ACP turn end delivery failed", { acpSessionId: record.protocolSessionId, deliveryError });
			})
			.finally(() => {
				report.endSent = true;
				this.#evictSettledTurn(record, turn);
				turn.resolve({ stopReason });
			});
	}

	/**
	 * End the open agent turn whose run publishes no end of its own: a plugin replaced the session
	 * it ran in, and the replaced session's run emits no `agent_end`.
	 */
	#abandonAgentTurn(record: ManagedSessionRecord): void {
		// A run held back (the client cannot know the session yet, or the turn before it is closing)
		// opens its turn only when released: end that turn there.
		if (record.heldTurnEvents) {
			record.heldTurnEvents.push(SESSION_REPLACED);
			return;
		}
		const turn = record.promptTurn;
		if (!turn?.agentTurn || turn.settled) return;
		turn.cancelRequested = true;
		turn.abortController.abort();
		this.#finishPrompt(record, { stopReason: "cancelled" });
	}

	/**
	 * Free a settled turn's slot once nothing of it is in flight: its cancel cleanup and, for an agent
	 * turn, its end on the wire. What waited behind the turn then runs as a turn of its own.
	 *
	 * @param continues A client prompt was answered while its run goes on (a command can answer before
	 *   the run it started ends): the rest of that run is reported as a turn.
	 */
	#evictSettledTurn(record: ManagedSessionRecord, turn: PromptTurnState, continues = false): void {
		if (!turn.settled || turn.cleanup || record.promptTurn !== turn) return;
		if (turn.agentTurn && !turn.agentTurn.endSent) return;
		record.promptTurn = undefined;
		if (!this.#agentTurns) return;
		// A closed session starts no more turns: the client has had the answer to its close.
		if (record.closedError) {
			record.heldTurnEvents = undefined;
			return;
		}
		const heldRun = record.heldTurnEvents?.some(event => event !== SESSION_REPLACED && event.type === "agent_start");
		if (turn.agentTurn || (!continues && !heldRun)) {
			this.#releaseTurnEvents(record);
			return;
		}
		// The transport writes a prompt's answer once its request handler returns: the next turn takes the
		// slot now, so a new prompt waits for it, and goes on the wire a task later, after the answer.
		const next = this.#openAgentTurn(record, continues ? "prompt" : "agent");
		record.heldTurnEvents ??= [];
		setImmediate(() => {
			if (continues) this.#sendAgentTurnStart(record, next);
			this.#releaseTurnEvents(record);
		});
	}

	/** Whether a turn can still send a subsequent ACP update. */
	#canDeliver(record: ManagedSessionRecord, turn: PromptTurnState): boolean {
		return record.promptTurn === turn && !turn.settled;
	}

	/** Whether this active turn can settle normally rather than through cancellation. */
	#ownsSettlement(record: ManagedSessionRecord, turn: PromptTurnState | undefined): turn is PromptTurnState {
		return turn !== undefined && record.promptTurn === turn && !turn.cancelRequested && !turn.settled;
	}

	async #waitForPromptEventHandlers(turn: PromptTurnState, exclude?: Promise<void>): Promise<void> {
		for (;;) {
			const pending: Promise<void>[] = [];
			for (const handler of turn.promptEventHandlers) if (handler !== exclude) pending.push(handler);
			if (pending.length === 0) return;
			await Promise.allSettled(pending);
		}
	}

	#trackExtensionUserMessage(record: ManagedSessionRecord, task: Promise<void>): void {
		const tracked = task.catch((error: unknown) => {
			logger.warn("ACP extension sendUserMessage failed", { error });
		});
		record.extensionUserMessageTasks.add(tracked);
		void tracked.finally(() => {
			record.extensionUserMessageTasks.delete(tracked);
		});
	}

	async #waitForExtensionUserMessages(
		record: ManagedSessionRecord,
		baseline: ReadonlySet<Promise<void>>,
	): Promise<void> {
		while (true) {
			const pending = Array.from(record.extensionUserMessageTasks).filter(task => !baseline.has(task));
			if (pending.length === 0) {
				return;
			}
			await Promise.allSettled(pending);
		}
	}

	/**
	 * What a built-in reports to the ACP client and the MCP manager `/mcp` works on, for a prompted
	 * command and for an extension's `sendUserInput` alike; the prompt turn adds its own `signal` and
	 * `keepTurnOpenUntilIdle`.
	 *
	 * With a `turn` (a prompted command) every report belongs to that turn: a cancelled turn's command
	 * says nothing more, and the turn waits for deliveries in flight. Without one (an extension's
	 * input) reports go out once the client knows the session: `session_start` runs inside
	 * `newSession`, before the client has the session id, so until the bootstrap guard opens lifetime
	 * delivery the host reports nothing. The response carries the config `session_start` left,
	 * `#emitBootstrapUpdates` the title and commands, and the extension still gets the output in its
	 * result.
	 */
	#slashCommandHost(record: ManagedSessionRecord, turn?: PromptTurnState): SlashCommandHost {
		const deliver = async (send: () => Promise<void>): Promise<void> => {
			if (turn) await this.#trackCommandDelivery(turn, send);
			else if (record.lifetimeUpdatesReady) await send();
		};
		const refreshCommands = () => deliver(() => this.#emitAvailableCommandsUpdate(record));
		return {
			output: async output => {
				if (!output || (turn && !this.#ownsSettlement(record, turn))) return;
				await deliver(() => this.#sendCommandOutput(record, output));
			},
			refreshCommands,
			reloadPlugins: restartExtensions =>
				record.session.reloadSources(restartExtensions && record.extensionsConfigured, { refreshCommands }),
			// `/mcp reauth` writes config-file credentials: reconnect the live
			// manager's entry (with its client-supplied auth surface cleared, a
			// pending automatic attempt superseded, and a name-collision with a
			// config file entry left alone) via the shared engine helper.
			reconnectMcpServer: async (name, selected) => {
				const state = await reconnectMcpManagerServer(record.mcpManager, name, selected);
				// The tools-changed callback that fired during the reconnect only
				// *enqueued* the session refresh onto `record.mcpRefreshChain` —
				// resolving here without awaiting it would let the reauth prompt
				// report success (and the client's next prompt start) while the
				// recovered tools are still unbound, and a refresh failure would
				// surface only in the log behind the success message. The chain's
				// own catch logs such a failure; here it just orders completion.
				if (state) await record.mcpRefreshChain;
				return state;
			},
			// ACP-declared servers (`session/new` `mcpServers`) live in this
			// manager, in no writable config file; `/mcp` lookups must consult it.
			mcpManager: record.mcpManager,
			// `/plan` switches the same session mode the client's mode selector does.
			setPlanMode: async enabled => {
				await this.setSessionMode({
					sessionId: record.protocolSessionId,
					modeId: enabled ? ACP_PLAN_MODE_ID : ACP_DEFAULT_MODE_ID,
				});
			},
			notifyTitleChanged: async () => {
				await deliver(() =>
					this.#connection.sessionUpdate({
						sessionId: record.protocolSessionId,
						update: {
							sessionUpdate: "session_info_update",
							title: record.session.sessionName,
							updatedAt: new Date().toISOString(),
						},
					}),
				);
			},
			notifyConfigChanged: async options => {
				// Once lifetime delivery is ready, model/thinking events already
				// push the config update. Keep the pre-bootstrap explicit path.
				if (options?.handledBySessionEvent && record.lifetimeUpdatesReady) {
					if (turn) await this.#waitForPromptEventHandlers(turn);
					return;
				}
				await deliver(() => this.#pushConfigOptionUpdate(record));
			},
		};
	}

	async #runPromptOrCommand(
		record: ManagedSessionRecord,
		text: string,
		images: AgentImageContent[],
		tag?: string,
	): Promise<void> {
		const promptTurn = record.promptTurn;
		const skillResult = await this.#tryRunSkillCommand(record, text, images, tag);
		if (skillResult || !this.#ownsSettlement(record, promptTurn)) {
			return;
		}

		const builtinResult = await executeAcpBuiltinSlashCommand(text, {
			session: record.session,
			sessionManager: record.session.sessionManager,
			settings: record.session.settings,
			cwd: record.session.sessionManager.getCwd(),
			signal: promptTurn.abortController.signal,
			...this.#slashCommandHost(record, promptTurn),
			// The origin belongs to the client's command, not the shared runtime callbacks.
			origin: "outside",
			keepTurnOpenUntilIdle: async () => {
				await record.session.waitForIdle();
				// `AgentSession.#emit()` does not await listeners, so the retried
				// turn's `agent_end` handler — which emits the trailing chunks and
				// end-of-turn updates — can still be in flight once the session is
				// idle. Drain the tracked handlers too, or the prompt response can
				// overtake its own updates. Same pairing as the `!agentInvoked`
				// path below.
				await this.#waitForPromptEventHandlers(promptTurn);
			},
		});
		if (!this.#ownsSettlement(record, promptTurn)) return;
		if (builtinResult !== false) {
			if ("prompt" in builtinResult) {
				const residualBaseline = new Set(record.extensionUserMessageTasks);
				// A dropped prompt starts no turn and so ends with no `agent_end`: `throwOnDrop` makes it reject, which
				// fails this `session/prompt` request (the caller's catch) instead of leaving it waiting.
				const residualAgentInvoked = await record.session.prompt(builtinResult.prompt, {
					images,
					origin: "outside",
					throwOnDrop: true,
					tag,
				});
				// A residual prompt can itself resolve locally (extension command,
				// custom-TS command, file prompt template). No agent turn means no
				// `agent_end`, so the prompt turn must be settled here — same pairing
				// as the plain-prompt `!agentInvoked` path below — or the ACP
				// `session/prompt` request never resolves (#9206).
				if (!residualAgentInvoked) {
					await this.#waitForExtensionUserMessages(record, residualBaseline);
					await this.#waitForPromptEventHandlers(promptTurn);
					if (!this.#ownsSettlement(record, promptTurn)) return;
					this.#finishPrompt(record, { stopReason: "end_turn" });
				}
				return;
			}
			this.#finishPrompt(record, {
				stopReason: "end_turn",
				usage: this.#buildTurnUsage(promptTurn.usageBaseline, record.session.sessionManager.getUsageStatistics()),
			});
			return;
		}

		const extensionPromptBaseline = new Set(record.extensionUserMessageTasks);
		// A dropped prompt rejects, as above.
		const agentInvoked = await record.session.prompt(text, { images, origin: "outside", throwOnDrop: true, tag });
		// Extension and custom-TS commands are handled locally inside session.prompt().
		// An ACP extension command can still call pi.sendUserMessage(), which starts
		// an async nested prompt through the extension runtime. Keep the ACP turn
		// subscribed until those scheduled prompts and their event handlers drain;
		// only then is `false` proof that the slash command was purely local.
		if (!agentInvoked) {
			await this.#waitForExtensionUserMessages(record, extensionPromptBaseline);
			await this.#waitForPromptEventHandlers(promptTurn);
			if (!this.#ownsSettlement(record, promptTurn)) return;
			this.#finishPrompt(record, { stopReason: "end_turn" });
		}
	}

	async #tryRunSkillCommand(
		record: ManagedSessionRecord,
		text: string,
		images: AgentImageContent[],
		tag?: string,
	): Promise<boolean> {
		if (!record.session.skillsSettings?.enableSkillCommands) {
			return false;
		}
		const parsed = parseSkillInvocation(text, [text]);
		if (!parsed) {
			return false;
		}
		const skill = record.session.skills.find(candidate => candidate.name === parsed.name);
		if (!skill) {
			return false;
		}
		const built = await record.session.buildUserSkillPrompt(skill, parsed);
		// A dropped skill message starts no turn: it rejects, as a dropped prompt does.
		await record.session.promptCustomMessage(
			{ ...createSkillPromptMessage(built, images), tag },
			{ streamingBehavior: "steer", origin: "outside", throwOnDrop: true },
		);
		return true;
	}

	async cancel(params: { sessionId: string }): Promise<void> {
		if (this.#asides.cancel(params.sessionId)) return;
		// A session that is closing (a session/close, a cancel whose cleanup timed out, or this agent's dispose) stops
		// with that close: this cancel ends when the close has, as a close of the session would. The client named the
		// session, so what the close reports needs no bootstrap guard.
		const closing = this.#sessions.has(params.sessionId) ? undefined : this.#closingSessions.get(params.sessionId);
		if (closing) {
			this.#activateLifetimeUpdates(closing.record);
			await closing.close;
			// As for a session/close that joins a close in flight: what the activation above sent goes out before the end.
			await closing.record.persistenceDelivery?.catch(() => {});
			return;
		}
		const record = this.#getSessionRecord(params.sessionId);
		// Stop means stop everything accepted on this session: prompts still
		// inside the dispatch window or queued behind the running turn must not
		// stream after the client believes it stopped the session.
		for (const cancellation of record.pendingPromptDispatches) {
			cancellation.cancelled = true;
		}
		const promptTurn = record.promptTurn;
		// A turn whose cancel cleanup is still unwinding counts as in
		// flight: a repeated cancel notification must reuse that barrier
		// (#beginCancelCleanup is idempotent) instead of falling through to
		// the autonomous-run branch below — a second, uncoalesced
		// AgentSession.abort() there can reset or interrupt a replacement
		// prompt that started after the first cleanup.
		if (promptTurn && (!promptTurn.settled || promptTurn.cleanup)) {
			const cleanup = this.#beginCancelCleanup(record, promptTurn);
			try {
				await cleanup;
			} catch (error: unknown) {
				logger.warn("ACP cancel cleanup timed out; closing session", {
					sessionId: record.protocolSessionId,
					error,
				});
				await this.#closeManagedSession(record.protocolSessionId, record);
			}
			return;
		}
		if (!record.session.isStreaming) {
			// Nothing runs yet, but what already waits (a peer message in its delivery window) must not start a run now.
			record.session.holdWaitingInput();
			return;
		}
		// Autonomous run (steer-triggered follow-up, IRC wake, scheduler turn):
		// no client promptTurn owns it, so #beginCancelCleanup has nothing to
		// settle — but the client's stop is still an explicit interrupt. Abort
		// the run with the same bound as cancel cleanup instead of silently
		// dropping it.
		const timeoutGate = Promise.withResolvers<never>();
		const timer = setTimeout(
			() => timeoutGate.reject(new Error("ACP cancel cleanup timed out")),
			this.#cancelCleanupTimeoutMs,
		);
		try {
			await Promise.race([
				record.session.abort({ reason: USER_INTERRUPT_LABEL, holdQueuedMessages: true }),
				timeoutGate.promise,
			]);
		} catch (error: unknown) {
			logger.warn("ACP cancel cleanup timed out; closing session", {
				acpSessionId: record.protocolSessionId,
				error,
			});
			await this.#closeManagedSession(record.protocolSessionId, record);
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Mark the turn canceled, stop event delivery and begin bounded abort cleanup.
	 * The reason labels the aborted turn. Client cancels keep the user-interrupt label.
	 */
	#beginCancelCleanup(
		record: ManagedSessionRecord,
		promptTurn: PromptTurnState,
		reason: string = USER_INTERRUPT_LABEL,
	): Promise<void> {
		if (promptTurn.cleanup) {
			return promptTurn.cleanup;
		}
		// The abort may have finished while an accepted client update is still draining.
		// A second cancel or close must not start another abort in that window; it resolves
		// before the turn settles, so a close may dispose the session while those updates
		// finish, bounded by the `#finishCancelledAfterHandlers` deadline.
		if (promptTurn.cancelRequested) return Promise.resolve();
		promptTurn.cancelRequested = true;
		promptTurn.abortController.abort();
		promptTurn.unsubscribe?.();
		const openToolCallIds = [...record.openToolCallIds];
		record.openToolCallIds.clear();
		record.toolArgsById.clear();
		const notifyOpenTools = Promise.allSettled(
			openToolCallIds.map(toolCallId =>
				this.#connection.sessionUpdate({
					sessionId: record.protocolSessionId,
					update: {
						sessionUpdate: "tool_call_update",
						toolCallId,
						status: "failed",
					},
				}),
			),
		).then(results => {
			for (const result of results) {
				if (result.status === "rejected") {
					logger.warn("ACP cancel tool_call_update failed", { error: result.reason });
				}
			}
		});
		record.displayTerminals?.closeAll();
		const cleanup = this.#runCancelCleanup(record, promptTurn, reason, notifyOpenTools);
		promptTurn.cleanup = cleanup;
		void this.#finishCancelledAfterHandlers(record, promptTurn);
		return cleanup;
	}

	/**
	 * Wait only for updates already accepted before unsubscribe, with the cancel cleanup bound. A turn stopped before its
	 * request opened saves its message as the run unwinds: its cursor then goes out before the answer too.
	 */
	async #finishCancelledAfterHandlers(record: ManagedSessionRecord, promptTurn: PromptTurnState): Promise<void> {
		const { promptEventHandlers, cleanup } = promptTurn;
		const handled = Promise.allSettled([...promptEventHandlers]).then(async () => {
			if (promptTurn.cursorTag === undefined) return;
			await Promise.allSettled([cleanup]);
			await Promise.allSettled([...promptEventHandlers]);
		});
		const deadline = Promise.withResolvers<void>();
		const timer = setTimeout(deadline.resolve, this.#cancelCleanupTimeoutMs);
		try {
			// Past the deadline, `#finishPrompt` settles the turn and `#canDeliver` stops its stale handlers.
			await Promise.race([handled, deadline.promise]);
		} finally {
			clearTimeout(timer);
		}
		if (record.promptTurn !== promptTurn || promptTurn.settled) return;
		this.#finishPrompt(record, {
			stopReason: "cancelled",
			usage: this.#buildTurnUsage(promptTurn.usageBaseline, record.session.sessionManager.getUsageStatistics()),
		});
	}

	async #runCancelCleanup(
		record: ManagedSessionRecord,
		promptTurn: PromptTurnState,
		reason: string,
		notifyOpenTools: Promise<unknown>,
	): Promise<void> {
		const { promise: timeout, reject } = Promise.withResolvers<never>();
		const timer = setTimeout(
			() => reject(RequestError.resourceNotFound(record.protocolSessionId)),
			this.#cancelCleanupTimeoutMs,
		);
		try {
			await Promise.all([
				Promise.race([record.session.abort({ reason, holdQueuedMessages: true }), timeout]),
				Promise.race([notifyOpenTools, timeout]).catch(() => {}),
			]);
		} finally {
			clearTimeout(timer);
			// Order matters: clear `cleanup` before evicting the slot so the slot-eviction
			// branch matches what `#finishPrompt` saw if it ran first.
			promptTurn.cleanup = undefined;
			this.#evictSettledTurn(record, promptTurn);
		}
	}

	async extMethod(method: string, params: { [key: string]: unknown }): Promise<{ [key: string]: unknown }> {
		switch (method) {
			case SPEECH_MODELS_LIST_METHOD:
				return buildAcpSpeechModelsCatalog();
			case "_omp/sessions/listAll": {
				this.#assertPersistedSessions(method);
				const limit = typeof params.limit === "number" ? Math.max(1, Math.min(5000, params.limit as number)) : 1000;
				// `total` counts files: telling which of them read as sessions would read every one.
				const page = await listSessionPage(defaultSessionStorage(), {
					limit,
					pinnedIds: await loadPinnedSessionIds(),
				});
				return {
					sessions: page.sessions.map(s => this.#toSessionInfo(s)),
					total: page.files,
				};
			}
			case "_omp/projects/list": {
				this.#assertPersistedSessions(method);
				const { projects, sessions } = await listProjectsByCwd(
					defaultSessionStorage(),
					await loadPinnedSessionIds(),
				);
				return { projects, totalSessions: sessions };
			}
			case "_omp/chats/byCwd": {
				this.#assertPersistedSessions(method);
				const cwd = typeof params.cwd === "string" ? (params.cwd as string) : undefined;
				if (!cwd) throw new Error("cwd required");
				const limit = typeof params.limit === "number" ? Math.max(1, Math.min(500, params.limit as number)) : 100;
				const sessions = await SessionManager.list(cwd);
				const sorted = sessions.sort((l, r) => r.modified.getTime() - l.modified.getTime()).slice(0, limit);
				return { sessions: sorted.map(s => this.#toSessionInfo(s)) };
			}
			case "_omp/usage": {
				const [firstRecord] = this.#sessions.values();
				const target = firstRecord?.session ?? this.#initialSession;
				if (!target) {
					return { reports: [] };
				}
				const reports = await requestUsageReports(target);
				return { reports: reports ?? [] };
			}
			case "_omp/extensions": {
				const cwd = typeof params.cwd === "string" ? (params.cwd as string) : undefined;
				const sm = cwd ? await Settings.loadReadOnly({ cwd }) : await Settings.init();
				const disabledIds = cfgDisabledExtensions.get(sm);
				const extensions = await loadAllExtensions(cwd, disabledIds, {
					explicit: [],
					mode: "merge",
					configured: cfgExtensions.get(sm),
					configuredLevel: sm.extensionsSourceLevel(),
				});
				return { extensions: extensions as unknown as Array<{ [key: string]: unknown }> };
			}
			case "_omp/extensions/toggle": {
				const providerId = params.providerId;
				if (typeof providerId !== "string") throw new Error("providerId required");
				if (params.enabled === false) {
					disableProvider(providerId);
					return { enabled: false };
				}
				enableProvider(providerId);
				return { enabled: true };
			}
			case SESSION_STEERING_METHOD:
				return await this.#handleSessionSteering(params);
			case SESSION_REWIND_METHOD:
				return await this.#handleSessionRewind(params);
			default:
				throw new Error(`Unknown ACP ext method: ${method}`);
		}
	}

	/**
	 * `_session/steering` — the steering extension method implemented by
	 * claude-agent-acp and codex-acp (spec proposal: ACP `session/inject`,
	 * agentclientprotocol/agent-client-protocol#1261). Admission goes through
	 * `AgentSession.joinActiveTurn()`, which atomically classifies the target
	 * run and enqueues onto its native steering/follow-up queue:
	 *
	 * - a live run (streaming, or a `session/prompt` turn reserved but still
	 *   dispatching; for a client that takes agent turns, also a run the agent
	 *   started) owns delivery — its agent loop polls the queue at
	 *   tool-batch and model-call boundaries — and the outcome is
	 *   `injected`;
	 * - a run that settles while the steer is being admitted (image
	 *   preprocessing awaits real time) classifies as not-admitted, the
	 *   message never reaches the queue, and no autonomous continuation can
	 *   claim it — the outcome is `promptRequired`;
	 * - an idle session is never started or consumed here: the response is
	 *   always `promptRequired`, so the host submits the content through
	 *   `session/prompt` and keeps owning the turn.
	 *
	 * omp deliberately never returns `startedNewTurn` (claude-agent-acp's
	 * behavior without the `idleBehavior` opt-in) because a detached turn has
	 * no `session/prompt` response to carry a failed start, so a rejection
	 * would be invisible to the client (claude-agent-acp#903). `queue` is
	 * `followUp` when the request opts into the omp-specific
	 * `_meta.steering.queue: "followUp"` routing.
	 */
	async #handleSessionSteering(params: { [key: string]: unknown }): Promise<{ [key: string]: unknown }> {
		// A malformed request can carry null/non-object params (the transport hands
		// extension requests through unvalidated): reading `sessionId` below would
		// throw a TypeError surfaced as -32603. Map to the method's invalid-params
		// contract instead.
		if (typeof params !== "object" || params === null) {
			throw RequestError.invalidParams({ method: SESSION_STEERING_METHOD }, "params must be an object");
		}
		const sessionId = params.sessionId;
		if (typeof sessionId !== "string" || sessionId.length === 0) {
			throw RequestError.invalidParams({ method: SESSION_STEERING_METHOD }, "sessionId required");
		}
		let record: ManagedSessionRecord;
		try {
			record = this.#getSessionRecord(sessionId);
		} catch {
			throw RequestError.invalidParams({ method: SESSION_STEERING_METHOD }, `unknown session: ${sessionId}`);
		}
		this.#throwIfRecordClosed(record);

		const promptBlocks = toSteeringPromptBlocks(params.prompt);
		const converted = this.#convertPromptBlocks(promptBlocks);
		if (converted.text.length === 0 && converted.images.length === 0) {
			throw RequestError.invalidParams({ method: SESSION_STEERING_METHOD }, "prompt is empty");
		}
		const queue = steeringQueueFromMeta(params._meta);

		const tag = this.#messageTag(params._meta);
		if (tag !== undefined) record.waitingSteers.set(tag, new Set());
		let admitted = false;
		try {
			// A client that takes agent turns sees every run, so its steer can join one it did not prompt.
			admitted = await record.session.joinActiveTurn(converted.text, converted.images, {
				queue,
				agentRuns: this.#agentTurns,
				tag,
			});
			if (!admitted) {
				// Not admitted only when no client prompt owns the turn:
				// idle (nothing to inject into — the host resubmits
				// through `session/prompt` as a fresh turn), an autonomous
				// IRC wake streaming with no client forwarder for a client
				// that does not take agent turns (a steered answer would be
				// invisible — the host keeps its content),
				// or the abort window (a resubmitted prompt there matches
				// the user's stop intent). A steer that lands mid-dispatch
				// parks inside `joinActiveTurn` until the owning prompt
				// goes live and admits it, so it is never refused back.
				return { outcome: "promptRequired", queue };
			}
		} catch (error: unknown) {
			return {
				outcome: "failed",
				reason: error instanceof Error ? error.message : String(error),
			};
		} finally {
			if (!admitted && tag !== undefined) record.waitingSteers.delete(tag);
		}
		return { outcome: "injected", queue };
	}

	/**
	 * `_session/rewind`: takes the client's message before which the cursor stands, and all after it, out of the
	 * conversation. It answers `rewound: true` once the shorter conversation is saved. Files on disk stay as they are.
	 */
	async #handleSessionRewind(params: { [key: string]: unknown }): Promise<SessionRewindResult> {
		const invalid = (message: string) => RequestError.invalidParams({ method: SESSION_REWIND_METHOD }, message);
		if (typeof params !== "object" || params === null) throw invalid("params must be an object");
		const { sessionId, cursorId } = params;
		if (typeof sessionId !== "string" || sessionId.length === 0) throw invalid("sessionId required");
		if (typeof cursorId !== "string" || cursorId.length === 0) throw invalid("cursorId required");
		const record = this.#sessions.get(sessionId);
		if (!record) throw invalid(`unknown session: ${sessionId}`);
		this.#throwIfRecordClosed(record);
		if ((record.promptTurn && !record.promptTurn.settled) || record.pendingPromptDispatches.length > 0) {
			return { rewound: false, reason: "busy" };
		}
		// A prompt that comes during the move waits for it, and runs on the shorter conversation.
		return await this.#queuePrompt<SessionRewindResult>(record, async () => {
			// The client has the answer to a cancelled prompt while its run still unwinds.
			await record.promptTurn?.cleanup;
			const { session } = record;
			if (session.isBusyForSnapshot) return { rewound: false, reason: "busy" };
			if (session.hasBackgroundWork()) return { rewound: false, reason: "backgroundWork" };
			const entry = cursorEntry(session.sessionManager.getBranch(), cursorId);
			if (!entry) throw invalid(`unknown cursor: ${cursorId}`);
			const entryId = entry.id;
			const message = transcriptEntryMessage(entry);
			const tag = message && queuedInputTag(message);
			try {
				const { cancelled } = await session.navigateTree(entryId, {
					origin: "outside",
					requireIdle: true,
					onMoved: leftLeafId => {
						// A steer that a stop left waiting was sent to a turn that goes, unless this message came after it.
						const going = [...record.waitingSteers].flatMap(([steer, later]) =>
							tag !== undefined && later.has(tag) ? [] : [steer],
						);
						session.withdrawQueued(going);
						for (const steer of going) record.waitingSteers.delete(steer);
						const left = leftLeafId ? session.sessionManager.getBranch(leftLeafId) : [];
						session.sessionManager.appendEntryCopies(unreadRows(left, entry));
						session.sessionManager.appendCustomEntry(REWIND_ENTRY_TYPE, { entryId });
					},
				});
				if (cancelled) throw RequestError.internalError({ cursorId }, "an extension refused the rewind");
			} catch (error) {
				// A run that started during the move's awaits; nothing has moved.
				if (error instanceof SessionBusyError) return { rewound: false, reason: "busy" };
				throw error;
			}
			await session.sessionManager.flush();
			return { rewound: true };
		});
	}

	/** A client's message reached the conversation: as a steer it waits no longer, and a turn's own message gets its cursor. */
	#trackClientMessage(record: ManagedSessionRecord, event: AgentSessionEvent): void {
		if (event.type !== "message_end") return;
		const tag = queuedInputTag(event.message);
		if (tag === undefined) return;
		record.waitingSteers.delete(tag);
		const turn = record.promptTurn;
		if (turn?.cursorTag !== tag) return;
		turn.cursorTag = undefined;
		this.#trackLifetimeDelivery(record, "cursor_update", this.#sendTurnCursor(record, turn, event.message));
	}

	/** The cursor goes out within its turn or not at all: without an anchor, the client takes it for the running turn's message. */
	async #sendTurnCursor(record: ManagedSessionRecord, turn: PromptTurnState, message: AgentMessage): Promise<void> {
		const entryId = await record.session.savedInputEntryId(message);
		if (entryId === undefined || !this.#canDeliver(record, turn)) return;
		const entry = record.session.sessionManager.getEntry(entryId);
		if (!entry || !startsUserTurn(entry)) return;
		await this.#connection.sessionUpdate(cursorUpdate(record.protocolSessionId, entryId));
	}

	async extNotification(_method: string, _params: { [key: string]: unknown }): Promise<void> {}

	get signal(): AbortSignal {
		return this.#connection.signal;
	}

	get closed(): Promise<void> {
		return this.#connection.closed;
	}

	#registerConnectionCleanup(): void {
		if (this.#cleanupRegistered) {
			return;
		}
		this.#cleanupRegistered = true;
		this.#connection.signal.addEventListener(
			"abort",
			() => {
				void this.dispose();
			},
			{ once: true },
		);
	}

	async #createNewSessionRecord(cwd: string, mcpServers: McpServer[]): Promise<ManagedSessionRecord> {
		const { session, setToolUIContext } = normalizeCreatedAcpSession(
			await this.#openSession(path.resolve(cwd), {
				interactivePrompts: this.#clientCapabilities?.elicitation?.form != null,
				agentTurns: this.#agentTurns,
			}),
		);
		const opening = this.#observeOpening(session);
		try {
			await session.sessionManager.ensureOnDisk();
		} catch (error) {
			opening.stop();
			await this.#disposeStandaloneSession(session);
			throw error;
		}
		return await this.#registerPreparedSession(session, mcpServers, setToolUIContext, undefined, opening);
	}

	/**
	 * The record a session/load or session/resume of `sessionId` answers with. A load or resume of an id that is
	 * already opening joins that open (see {@link #openingSessions}): the agent holds at most one record of an id.
	 */
	async #openManagedSession(sessionId: string, cwd: string, mcpServers: McpServer[]): Promise<ManagedSessionRecord> {
		const opening = this.#openingSessions.get(sessionId);
		if (opening) {
			const record = await opening;
			this.#assertMatchingCwd(record.session, cwd);
			await this.#configureMcpServers(record, mcpServers);
			return record;
		}
		// Held in #closesInFlight from its start: the dispose waits for an open still looking its id up too.
		const open = this.#trackClose(
			(async () => {
				await this.#waitForClose(sessionId);
				const existing = this.#sessions.get(sessionId);
				if (existing) {
					this.#assertMatchingCwd(existing.session, cwd);
					await this.#configureMcpServers(existing, mcpServers);
					return existing;
				}
				const storedSession = await this.#findHandleSession(sessionId, cwd);
				return await this.#openStoredSession(storedSession.path, cwd, mcpServers, sessionId);
			})(),
		);
		this.#openingSessions.set(sessionId, open);
		try {
			return await open;
		} finally {
			if (this.#openingSessions.get(sessionId) === open) this.#openingSessions.delete(sessionId);
		}
	}

	/**
	 * Waits until no close of `sessionId` is in flight. A session/load or session/resume of a session that is closing
	 * opens its journal only once that close has written it, and the close settles with the record it closed: the
	 * load makes no second record of the id while the first one still closes.
	 */
	async #waitForClose(sessionId: string): Promise<void> {
		for (
			let closing = this.#closingSessions.get(sessionId);
			closing;
			closing = this.#closingSessions.get(sessionId)
		) {
			await closing.close.catch(() => undefined);
		}
	}

	/**
	 * Waits until no close in flight still writes the journal at `sessionPath`. One journal can stand behind two
	 * session ids (a handle an extension moved, {@link readAcpSessionHandles}, and the session's own id), so a request
	 * of one id also waits for a close of the other before it reads the journal.
	 */
	async #waitForJournalClose(sessionPath: string): Promise<void> {
		const journal = path.resolve(sessionPath);
		const writing = (): Promise<void> | undefined => {
			for (const { record, close } of this.#closingSessions.values()) {
				const file = record.session.sessionManager.getSessionFile();
				if (file && path.resolve(file) === journal) return close;
			}
			return undefined;
		};
		for (let close = writing(); close; close = writing()) await close.catch(() => undefined);
	}

	/** The stored session behind `handle`: the session an extension moved it to, else the handle's own. */
	async #findHandleSession(handle: string, cwd: string): Promise<StoredSessionInfo> {
		await this.#handleWrites;
		const moved = (await readAcpSessionHandles())[handle];
		const stored =
			(moved ? await this.#findStoredSession(moved, cwd) : undefined) ??
			(await this.#findStoredSession(handle, cwd));
		if (!stored) throw new Error(`ACP session not found: ${handle}`);
		return stored;
	}

	/** Persist which durable session `record`'s handle now stands for. */
	#rememberHandleSession(record: ManagedSessionRecord): void {
		const handle = record.protocolSessionId;
		const sessionId = record.session.sessionId;
		this.#handleWrites = this.#handleWrites
			.then(async () => {
				const handles = await readAcpSessionHandles();
				if (sessionId === handle ? !(handle in handles) : handles[handle] === sessionId) return;
				if (sessionId === handle) delete handles[handle];
				else handles[handle] = sessionId;
				await Bun.write(path.join(getAgentDir(), ACP_SESSION_HANDLES_FILE), JSON.stringify(handles));
			})
			.catch(error => logger.warn("Failed to record ACP session handle", { handle, sessionId, error }));
	}

	async #forkManagedSession(params: ForkSessionRequest): Promise<ManagedSessionRecord> {
		const sourcePath = await this.#resolveForkSourceSessionPath(params.sessionId, params.cwd);
		const { session, setToolUIContext } = normalizeCreatedAcpSession(
			await this.#openSession(path.resolve(params.cwd), {
				interactivePrompts: this.#clientCapabilities?.elicitation?.form != null,
				agentTurns: this.#agentTurns,
			}),
		);
		const opening = this.#observeOpening(session);
		try {
			const success = await session.switchSession(sourcePath, { keepCwd: true });
			if (!success) {
				throw new Error(`ACP session fork was cancelled: ${params.sessionId}`);
			}
			const forked = await session.fork();
			if (!forked) {
				throw new Error(`ACP session fork failed: ${params.sessionId}`);
			}
			await this.#leaveJournaledPlanMode(session);
		} catch (error) {
			opening.stop();
			await this.#disposeStandaloneSession(session);
			throw error;
		}
		return await this.#registerPreparedSession(
			session,
			params.mcpServers ?? [],
			setToolUIContext,
			undefined,
			opening,
		);
	}

	async #openStoredSession(
		sessionPath: string,
		cwd: string,
		mcpServers: McpServer[],
		protocolSessionId: string,
	): Promise<ManagedSessionRecord> {
		// The journal is read once no close of another id behind it still writes it.
		await this.#waitForJournalClose(sessionPath);
		const { session, setToolUIContext } = normalizeCreatedAcpSession(
			await this.#openSession(path.resolve(cwd), {
				interactivePrompts: this.#clientCapabilities?.elicitation?.form != null,
				agentTurns: this.#agentTurns,
			}),
		);
		const opening = this.#observeOpening(session);
		try {
			const success = await session.switchSession(sessionPath, { keepCwd: true });
			if (!success) {
				throw new Error(`ACP session load was cancelled: ${protocolSessionId}`);
			}
			await this.#leaveJournaledPlanMode(session);
		} catch (error) {
			opening.stop();
			await this.#disposeStandaloneSession(session);
			throw error;
		}
		return await this.#registerPreparedSession(session, mcpServers, setToolUIContext, protocolSessionId, opening);
	}

	/** Holds `work` in {@link #closesInFlight} until it settles. */
	#trackClose<T>(work: Promise<T>): Promise<T> {
		this.#closesInFlight.add(work);
		const settled = (): void => {
			this.#closesInFlight.delete(work);
		};
		work.then(settled, settled);
		return work;
	}

	async #registerPreparedSession(
		session: AgentSession,
		mcpServers: McpServer[],
		setToolUIContext: ((uiContext: ExtensionUIContext, hasUI: boolean) => void) | undefined,
		protocolSessionId = session.sessionId,
		opening?: OpeningPersistence,
	): Promise<ManagedSessionRecord> {
		const record = this.#createManagedSessionRecord(session, setToolUIContext, protocolSessionId);
		// Registered before extensions start: a `session_start` handler can already replace the durable session.
		session.registerSessionChangeCallback(() => {
			this.#rememberHandleSession(record);
			this.#abandonAgentTurn(record);
		});
		const agentTurns = this.#agentTurns;
		record.displayTerminals = AcpDisplayTerminals.create(this.#clientCapabilities, update => {
			this.#connection.sessionUpdate({ sessionId: record.protocolSessionId, update }).catch((error: unknown) => {
				logger.warn("ACP terminal output update failed", { toolCallId: update.toolCallId, error });
			});
		});
		session.setClientBridge({
			...createAcpClientBridge(this.#connection, record.protocolSessionId, this.#clientCapabilities, () =>
				record.session.sessionManager.getCwd(),
			),
			openToolOutput: toolCallId => record.displayTerminals?.openOutput(toolCallId),
			isToolCallPublished(toolCallId, toolName, customWireName, emittedName) {
				const entry = record.promptTurn?.publishedToolCalls.get(toolCallId);
				return entry && (entry.name === toolName || entry.name === customWireName || entry.name === emittedName)
					? entry.delivered.then(
							() => true,
							() => false,
						)
					: false;
			},
			// A client that takes agent turns sees every run; any other sees only the runs it prompted.
			get deferAgentInitiatedTurns() {
				if (agentTurns) return false;
				const promptTurn = record.promptTurn;
				return !promptTurn || promptTurn.settled || promptTurn.cancelRequested;
			},
		});
		// Client-declared servers live in `record.mcpManager`, not the session's
		// own (ACP sessions run with `enableMCP: false`); read it live so every
		// reconfiguration's `refreshMCPTools` rebuild renders its instructions.
		session.setMcpServerInstructionsSource(() => record.mcpManager?.getServerInstructions());
		this.#preparingRecords.add(record);
		try {
			const unsubscribeEvents = session.subscribe(event => {
				this.#handleLifetimeEvent(record, event);
				this.#trackClientMessage(record, event);
				this.#routeAgentTurnEvent(record, event);
			});
			const unsubscribeJobs = agentTurns
				? session.subscribeWakeState(() => this.#sendBackgroundJobs(record))
				: undefined;
			record.lifetimeUnsubscribe = () => {
				unsubscribeEvents();
				unsubscribeJobs?.();
			};
			// The terminal and an RPC client hear the journal's write failures from the same observer. This message is for
			// the person at the client, beside the store's state for the client in `_omp/session/persistence` below. It
			// subscribes first: the store gives an edit conflict that no observer heard to the next observer that
			// subscribes and to no other, and the state observer skips edit conflicts.
			record.persistenceErrorUnsubscribe = session.sessionManager.onPersistenceError(error => {
				this.#deliverSessionNotice(record, formatPersistenceFailure(error.message));
			});
			// What the store did while the session opened goes first; nothing runs between the two observers.
			for (const state of opening?.heard ?? []) this.#sendPersistence(record, state);
			opening?.stop();
			record.persistenceUnsubscribe = this.#observeStore(session, state => this.#sendPersistence(record, state));
			// And the store's notices: the session moved off a journal another writer holds and saves in another, an
			// archive recovery is incomplete, or older entries need a replacement file or compressed memory. Held until
			// the client knows the session.
			record.persistenceNoticeUnsubscribe = session.sessionManager.onPersistenceNotice(
				notice => {
					this.#deliverSessionNotice(record, `Warning: ${formatPersistenceNotice(notice)}`);
				},
				{ includeArchive: true, includeColdStore: true },
			);
			await this.#configureExtensions(record);
			await this.#configureMcpServers(record, mcpServers);
			// The dispose closes only the sessions it found: one registered after it began would be closed by nobody.
			// The request is refused instead, and the catch below disposes the session it opened.
			if (this.#disposePromise) throw new Error("ACP agent is shutting down");
			this.#sessions.set(record.protocolSessionId, record);
			return record;
		} catch (error) {
			opening?.stop();
			await this.#disposeSessionRecord(record);
			throw error;
		} finally {
			this.#preparingRecords.delete(record);
		}
	}

	#createManagedSessionRecord(
		session: AgentSession,
		setToolUIContext: ((uiContext: ExtensionUIContext, hasUI: boolean) => void) | undefined = undefined,
		protocolSessionId = session.sessionId,
	): ManagedSessionRecord {
		return {
			protocolSessionId,
			session,
			setToolUIContext,
			mcpManager: undefined,
			mcpRefreshChain: undefined,
			pendingMcpStartupChunks: [],
			prePlanModel: undefined,
			planModelSync: undefined,
			promptTurn: undefined,
			// Released once the client can know the session (`#activateLifetimeUpdates`).
			heldTurnEvents: this.#agentTurns ? [] : undefined,
			sentJobs: [],
			promptQueue: { promise: Promise.resolve(), release: undefined },
			liveMessageId: undefined,
			liveMessageProgress: undefined,
			toolArgsById: new Map(),
			openToolCallIds: new Set(),
			displayTerminals: undefined,
			extensionsConfigured: false,
			closedError: undefined,
			pendingPromptDispatches: [],
			extensionUserMessageTasks: new Set(),
			waitingSteers: new Map(),
			lifetimeUnsubscribe: undefined,
			commandMetadataUnsubscribe: undefined,
			lifetimeUpdatesReady: false,
			pendingLifetimeNotifications: undefined,
			persistenceUnsubscribe: undefined,
			persistenceFailed: false,
			persistenceEpisode: undefined,
			persistenceOpen: false,
			answered: false,
			persistenceDelivery: undefined,
			pendingSessionNotices: undefined,
			noticeDeliveries: new Map(),
			persistenceErrorUnsubscribe: undefined,
			persistenceNoticeUnsubscribe: undefined,
			disposing: false,
		};
	}

	/**
	 * Whether the prompt turn maps a notice the session emits now (see the event mapper's notice arm): a turn that is
	 * live, not cancelled and not closing (a closing turn maps no more events, see {@link #trackPromptEvent}). An agent
	 * turn maps none while events are held for the next turn ({@link #routeAgentTurnEvent}). The lifetime subscription
	 * sends every other notice itself and the turn router holds no notice, so each is sent once, whatever turns follow.
	 */
	#turnMapsNotice(record: ManagedSessionRecord): boolean {
		const turn = record.promptTurn;
		if (!turn || turn.settled || turn.cancelRequested || turn.closing) return false;
		return !(turn.agentTurn && record.heldTurnEvents);
	}

	#handleLifetimeEvent(record: ManagedSessionRecord, event: AgentSessionEvent): void {
		if (event.type === "notice") {
			// A warning or error the session reported (a Bash result it could not save, among others). While a prompt
			// turn maps it, its own subscription does; outside one, and at the session's close, only this subscription
			// is left to tell the client, by the same rule and text.
			const text = noticeMessageText(event);
			if (text !== undefined && !this.#turnMapsNotice(record)) this.#deliverSessionNotice(record, text);
			return;
		}
		if (record.disposing) return;
		const sessionId = record.protocolSessionId;
		let notification: AcpLifetimeNotification;
		if (event.type === "auto_compaction_start") {
			notification = {
				method: "_omp/compaction/start",
				params: { sessionId, reason: event.reason, action: event.action },
			};
		} else if (event.type === "auto_compaction_end") {
			// Undefined members drop out of the JSON-RPC payload.
			notification = {
				method: "_omp/compaction/end",
				params: {
					sessionId,
					action: event.action,
					aborted: event.aborted,
					willRetry: event.willRetry,
					skipped: event.skipped,
					errorMessage: event.errorMessage,
					tokensBefore: event.result?.tokensBefore,
				},
			};
		} else if (event.type === "auto_retry_start") {
			notification = {
				method: "_omp/retry/start",
				params: {
					sessionId,
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					delayMs: event.delayMs,
					errorMessage: stripRawHttpRequestDiagnostics(event.errorMessage),
				},
			};
		} else if (event.type === "auto_retry_end") {
			notification = {
				method: "_omp/retry/end",
				params: {
					sessionId,
					attempt: event.attempt,
					success: event.success,
					finalError:
						event.finalError === undefined ? undefined : stripRawHttpRequestDiagnostics(event.finalError),
				},
			};
		} else {
			if (
				record.lifetimeUpdatesReady &&
				(event.type === "thinking_level_changed" || event.type === "model_changed")
			) {
				this.#trackLifetimeDelivery(record, event.type, this.#pushConfigOptionUpdate(record));
			}
			return;
		}
		if (record.lifetimeUpdatesReady) this.#deliverLifetimeNotification(record, notification);
		else (record.pendingLifetimeNotifications ??= []).push(notification);
	}

	#deliverLifetimeNotification(record: ManagedSessionRecord, notification: AcpLifetimeNotification): void {
		const delivery = this.#connection.extNotification(notification.method, notification.params);
		if (notification.method === "_omp/session/persistence") record.persistenceDelivery = delivery;
		this.#trackLifetimeDelivery(record, notification.method, delivery);
	}

	/**
	 * Hear each failure of `session`'s store, with its code and the start and number of its episode, and each end. An
	 * in-place edit another writer's change refused is no failure: the session and the store keep the same value.
	 */
	#observeStore(session: AgentSession, hear: (state: PersistenceState) => void): () => void {
		const manager = session.sessionManager;
		const unsubscribeFailures = manager.onPersistenceError((error, since, episode) => {
			if (error instanceof SessionEntryEditConflictError) return;
			hear({ failed: true, error: persistenceErrorCode(error), since, episode });
		});
		const unsubscribeRecoveries = manager.onPersistenceRecovered(() => hear({ failed: false }));
		return () => {
			unsubscribeFailures();
			unsubscribeRecoveries();
		};
	}

	/**
	 * Observe the store of a session being opened, before it has a record: the open can write (a new session's file, a
	 * load, a fork). {@link #registerPreparedSession} hands what it heard to the record.
	 */
	#observeOpening(session: AgentSession): OpeningPersistence {
		const heard: PersistenceState[] = [];
		return { heard, stop: this.#observeStore(session, state => heard.push(state)) };
	}

	/**
	 * Send a change of the store's state once: a failure of the episode last sent is no news, one of a later episode
	 * (another file's, once the session left a failed one) is.
	 */
	#sendPersistence(record: ManagedSessionRecord, state: PersistenceState): void {
		const known = state.failed
			? record.persistenceFailed && record.persistenceEpisode === state.episode
			: !record.persistenceFailed;
		if (known) return;
		record.persistenceFailed = state.failed;
		record.persistenceEpisode = state.failed ? state.episode : undefined;
		const sessionId = record.protocolSessionId;
		const notification: AcpLifetimeNotification = {
			method: "_omp/session/persistence",
			params: state.failed
				? { sessionId, failed: true, error: state.error, since: state.since }
				: { sessionId, failed: false },
		};
		const open = record.lifetimeUpdatesReady || record.persistenceOpen;
		if (open) this.#deliverLifetimeNotification(record, notification);
		else (record.pendingLifetimeNotifications ??= []).push(notification);
	}

	/** The client closes the session, so it knows it: send what the store did before the lifetime updates opened. */
	#openPersistence(record: ManagedSessionRecord): void {
		record.persistenceOpen = true;
		const pending = record.pendingLifetimeNotifications;
		if (record.lifetimeUpdatesReady || !pending) return;
		const persistence = pending.filter(notification => notification.method === "_omp/session/persistence");
		record.pendingLifetimeNotifications = pending.filter(notification => !persistence.includes(notification));
		for (const notification of persistence) this.#deliverLifetimeNotification(record, notification);
	}

	#activateLifetimeUpdates(record: ManagedSessionRecord): void {
		if (record.lifetimeUpdatesReady) return;
		record.lifetimeUpdatesReady = true;
		// `_omp/session/persistence` queued before now goes out with the other pending updates below.
		const pending = record.pendingLifetimeNotifications;
		record.pendingLifetimeNotifications = undefined;
		for (const notification of pending ?? []) this.#deliverLifetimeNotification(record, notification);
		const notices = record.pendingSessionNotices;
		record.pendingSessionNotices = undefined;
		for (const text of notices ?? []) this.#deliverSessionNotice(record, text);
		if (this.#agentTurns) this.#sendBackgroundJobs(record);
		this.#releaseTurnEvents(record);
	}

	/**
	 * Tell a client that takes agent turns which background jobs the agent has, after each change: those that
	 * run, and those whose result is not in the conversation yet. When this process dies, no one else knows them.
	 */
	#sendBackgroundJobs(record: ManagedSessionRecord): void {
		if (!record.lifetimeUpdatesReady) return;
		const manager = record.session.asyncJobManager;
		const ownerId = record.session.getAgentId();
		if (!manager || ownerId === undefined) return;
		const jobs = manager
			.getRunningJobs({ ownerId })
			.map(({ id, type, label, startTime }) => ({ id, type, label, startedAt: startTime }));
		for (const jobId of new Set(manager.getDeliveryState({ ownerId }).pendingJobIds)) {
			// The manager can drop an ended job's row while its result still waits for a busy agent.
			const row = manager.getJob(jobId);
			const job = row
				? { id: row.id, type: row.type, label: row.label, startedAt: row.startTime }
				: record.sentJobs.find(sent => sent.id === jobId);
			if (job && row?.status !== "running") jobs.push(job);
		}
		if (Bun.deepEquals(jobs, record.sentJobs)) return;
		record.sentJobs = jobs;
		this.#trackLifetimeDelivery(
			record,
			"_omp/jobs",
			this.#connection.extNotification("_omp/jobs", { sessionId: record.protocolSessionId, jobs }),
		);
	}

	/**
	 * Sends `text`, an error or warning the session reported outside a prompt turn, to the client as a message of its
	 * own: a Bash result it could not save, or a write its journal failed, among others. Held until the client knows
	 * the session (see {@link #activateLifetimeUpdates}). When the connection is gone, or its transport refuses the
	 * send, standard error gets it instead (see {@link #writeUndeliverableNotice}).
	 */
	#deliverSessionNotice(record: ManagedSessionRecord, text: string): void {
		if (this.#connection.signal.aborted) {
			this.#writeUndeliverableNotice(text);
			return;
		}
		if (!record.lifetimeUpdatesReady) {
			(record.pendingSessionNotices ??= []).push(text);
			return;
		}
		const delivery = this.#connection.sessionUpdate({
			sessionId: record.protocolSessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text },
				messageId: crypto.randomUUID(),
			},
		});
		this.#trackLifetimeDelivery(record, "notice", delivery);
		// A send the transport refuses once it began (the client went away and the write fails with EPIPE while the
		// connection's signal is still open) reached nobody: standard error gets the notice, beside the log's warning,
		// unless the exit's report already wrote it there (see reportUnstoredResults).
		const notice = { text, written: false };
		const settled = delivery.catch(() => {
			if (notice.written) return;
			notice.written = true;
			this.#writeUndeliverableNotice(text);
		});
		record.noticeDeliveries.set(settled, notice);
		void settled.then(() => record.noticeDeliveries.delete(settled));
	}

	/**
	 * A session notice the client can no longer get (its connection is gone, its transport refused the send, or the
	 * session's disposal ended while the notice was still held for the bootstrap guard) goes to standard error, as a
	 * session with no listener left writes a lost Bash result there.
	 */
	#writeUndeliverableNotice(text: string): void {
		process.stderr.write(`${text}\n`);
	}

	#trackLifetimeDelivery(record: ManagedSessionRecord, eventType: string, delivery: Promise<void>): void {
		const turn = record.promptTurn;
		turn?.promptEventHandlers.add(delivery);
		void delivery.then(
			() => {
				turn?.promptEventHandlers.delete(delivery);
			},
			error => {
				turn?.promptEventHandlers.delete(delivery);
				logger.warn("Failed to deliver ACP lifetime update", {
					acpSessionId: record.protocolSessionId,
					eventType,
					error,
				});
			},
		);
	}

	#getSessionRecord(sessionId: string): ManagedSessionRecord {
		const record = this.#sessions.get(sessionId);
		if (!record) {
			throw RequestError.resourceNotFound(sessionId);
		}
		return record;
	}

	#assertMatchingCwd(session: AgentSession, cwd: string): void {
		const actual = session.sessionManager.getCwd();
		// A symlink spelling of the loaded cwd is the same directory (#23311).
		if (normalizePathForComparison(actual) === normalizePathForComparison(cwd)) return;
		throw new Error(
			`ACP session ${session.sessionId} is already loaded for ${path.resolve(actual)}, not ${path.resolve(cwd)}`,
		);
	}

	async #resolveForkSourceSessionPath(sessionId: string, cwd: string): Promise<string> {
		// A fork of a session that is closing reads its journal once the close has written it.
		await this.#waitForClose(sessionId);
		const loaded = this.#sessions.get(sessionId);
		if (loaded) {
			if (isPromptTurnInFlight(loaded.promptTurn)) {
				throw new Error(`ACP session fork is unavailable while a prompt is in progress: ${sessionId}`);
			}
			// The fork is read from the session file: every write queued on it, a later one too, lands first.
			await loaded.session.sessionManager.flush({ untilIdle: true });
			const sessionPath = loaded.session.sessionManager.getSessionFile();
			if (!sessionPath) {
				throw new Error(`ACP session cannot be forked before it is persisted: ${sessionId}`);
			}
			return sessionPath;
		}

		const storedSession = await this.#findStoredSession(sessionId, cwd);
		if (!storedSession) {
			throw new Error(`ACP session not found: ${sessionId}`);
		}
		await this.#waitForJournalClose(storedSession.path);
		return storedSession.path;
	}

	async #handlePromptEvent(
		record: ManagedSessionRecord,
		promptTurn: PromptTurnState,
		event: AgentSessionEvent,
		settlementOwner: boolean,
	): Promise<void> {
		if (record.promptTurn !== promptTurn || promptTurn.settled || promptTurn.cancelRequested) {
			return;
		}
		// The start goes out before the turn's first update, named by the message the run opens with.
		if (event.type !== "agent_start" && event.type !== "turn_start") {
			this.#sendAgentTurnStart(record, promptTurn, event);
		}

		// Starts can be suppressed by the mapper, and providers can reuse IDs in later steps.
		// Invalidate synchronously, before any delivery awaits, so an older end cannot erase a newer start.
		if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
			promptTurn.publishedToolCalls.delete(event.toolCallId);
		}
		if (event.type === "tool_execution_start" || event.type === "tool_execution_update") {
			record.toolArgsById.set(event.toolCallId, event.args);
		}

		this.#prepareLiveAssistantMessage(record, event);
		const imageDataCache = new Map<string, string>();
		const resolveImageDataForAcp = (data: string, mimeType: string | undefined): string => {
			const key = `${mimeType ?? ""}\u0000${data}`;
			const cached = imageDataCache.get(key);
			if (cached !== undefined) return cached;
			const resolved = resolveImageDataSync(this.#blobs, data);
			imageDataCache.set(key, resolved);
			return resolved;
		};
		// A notice the transport refuses reached nobody: standard error gets its text, as outside a turn
		// ({@link #deliverSessionNotice}), and the failure still ends this event's handling.
		const noticeText = event.type === "notice" ? noticeMessageText(event) : undefined;
		const streamedAssistantError =
			event.type === "message_update" &&
			event.message.role === "assistant" &&
			event.assistantMessageEvent.type === "error";
		for (const notification of mapAgentSessionEventToAcpSessionUpdates(event, record.protocolSessionId, {
			getMessageId: message => this.#getLiveMessageId(record, message),
			getMessageProgress: message => this.#getLiveMessageProgress(record, message),
			getToolArgs: toolCallId => record.toolArgsById.get(toolCallId),
			cwd: record.session.sessionManager.getCwd(),
			resolveImageData: resolveImageDataForAcp,
			agentMessageCalls: this.#agentMessageCalls,
		})) {
			if (!this.#canDeliver(record, promptTurn)) return;
			if (notification.update.sessionUpdate === "tool_call") {
				record.openToolCallIds.add(notification.update.toolCallId);
			} else if (
				notification.update.sessionUpdate === "tool_call_update" &&
				(notification.update.status === "completed" || notification.update.status === "failed")
			) {
				record.openToolCallIds.delete(notification.update.toolCallId);
			}
			record.displayTerminals?.apply(event, notification.update, record.session.sessionManager.getCwd());
			const delivery = this.#connection.sessionUpdate(notification);
			if (notification.update.sessionUpdate === "tool_call" && event.type === "tool_execution_start") {
				record.displayTerminals?.announced(event.toolCallId);
				// Bounded by in-flight calls: every start/end above removes its entry.
				promptTurn.publishedToolCalls.set(event.toolCallId, {
					name: event.toolName,
					delivered: delivery,
				});
			}
			if (streamedAssistantError) {
				// Resolves true only once the error chunk actually reached the
				// client — a failed delivery keeps the agent_end fallback armed.
				const outcome = delivery.then(
					() => true,
					() => false,
				);
				const prior = promptTurn.errorTextDelivery;
				promptTurn.errorTextDelivery = prior ? Promise.all([prior, outcome]).then(([a, b]) => a || b) : outcome;
			}
			await delivery.catch(error => {
				if (noticeText !== undefined) this.#writeUndeliverableNotice(noticeText);
				throw error;
			});
		}
		if (!this.#canDeliver(record, promptTurn)) return;
		if (event.type === "tool_execution_end") {
			record.toolArgsById.delete(event.toolCallId);
		}
		this.#clearLiveAssistantMessageAfterEvent(record, event);

		if (this.#isTurnEnd(event)) {
			await this.#flushMissedFinalAssistantText(record, event);
			await this.#flushUnreportedTurnError(record, promptTurn, event);
			await this.#emitEndOfTurnUpdates(record, promptTurn);
			if (!settlementOwner) return;
			// A prompt's answer waits until the session is idle, folding in the job results that arrive
			// meanwhile. A closing turn (an agent turn, or a prompt paused for outside work) ends now: work
			// that starts after it is a turn of its own, and waiting for it would hold that turn's updates
			// back until it is over.
			if (!promptTurn.closing) await this.#waitForAcpPromptIdle(record, promptTurn);
			if (promptTurn.cancelRequested) return;
			await this.#waitForPromptEventHandlers(promptTurn, promptTurn.settlementHandler);
			// Cancellation may have settled this prompt while the owner was waiting.
			// Never reset or settle a subsequent prompt's state.
			if (!this.#ownsSettlement(record, promptTurn)) return;
			record.liveMessageId = undefined;
			record.liveMessageProgress = undefined;
			const outcome =
				promptTurn.latestTerminalOutcome ?? this.#resolvePromptOutcome(event, promptTurn.cancelRequested);
			if (outcome instanceof RequestError) {
				this.#finishPrompt(record, undefined, outcome);
				return;
			}
			this.#finishPrompt(record, {
				stopReason: outcome,
				usage: this.#buildTurnUsage(promptTurn.usageBaseline, record.session.sessionManager.getUsageStatistics()),
			});
		}
	}

	/**
	 * Deliver the final visible answer when the assistant `message_end` never
	 * reached this prompt turn's subscription. Session event handlers are
	 * fire-and-forget (`Agent#emit` does not await async listeners), and
	 * `agent_end` is flushed through the session's `#endInFlight` path while the
	 * assistant `message_end` fan-out can still be parked on extension delivery —
	 * so `agent_end` can overtake `message_end`. Once the turn finishes,
	 * `#finishPrompt` unsubscribes and the fallback text emission in
	 * `mapAssistantMessageEnd` is lost for good: a client that only received
	 * `agent_thought_chunk`s stays stuck on the thinking block (#4902). The live
	 * message progress records whether visible text ever reached the client; if
	 * it has not, emit the last assistant message's text before the prompt
	 * resolves. A `message_end` that lands during the end-of-turn waits still
	 * takes the normal mapper path and sees `textEmitted` already set, so the
	 * answer is delivered exactly once.
	 */
	async #flushMissedFinalAssistantText(record: ManagedSessionRecord, event: TurnEndEvent): Promise<void> {
		const progress = record.liveMessageProgress;
		if (!progress || progress.textEmitted) {
			return;
		}
		const lastAssistant = [...event.messages]
			.reverse()
			.find((message): message is AssistantMessage => message.role === "assistant");
		if (!lastAssistant) {
			return;
		}
		const text = extractAssistantMessageText(lastAssistant);
		if (text.length === 0) {
			return;
		}
		progress.textEmitted = true;
		await this.#connection.sessionUpdate({
			sessionId: record.protocolSessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text },
				messageId: record.liveMessageId,
			},
		});
	}

	/**
	 * Surface a turn-fatal provider error that never reached the client. A
	 * request that fails before streaming any assistant events — e.g. GitHub
	 * Copilot's `HTTP 400 model_not_supported` — emits only
	 * `agent_end` with an empty assistant message carrying `errorMessage`
	 * (`Agent#runLoop`'s catch), so no `message_update`/`message_end` ever maps
	 * to a session update and the client sees the turn end silently. Errors
	 * that did stream are tracked via {@link PromptTurnState.errorTextDelivery};
	 * the fallback awaits that delivery and re-sends only when it failed.
	 */
	async #flushUnreportedTurnError(
		record: ManagedSessionRecord,
		promptTurn: PromptTurnState,
		event: TurnEndEvent,
	): Promise<void> {
		const streamedDelivery = promptTurn.errorTextDelivery;
		if (streamedDelivery && (await streamedDelivery)) {
			return;
		}
		if (!this.#canDeliver(record, promptTurn)) return;
		const lastAssistant = [...event.messages]
			.reverse()
			.find((message): message is AssistantMessage => message.role === "assistant");
		if (lastAssistant?.stopReason !== "error") {
			return;
		}
		const errorMessage = lastAssistant.errorMessage;
		if (!errorMessage || isSilentAbort(lastAssistant)) {
			return;
		}
		await this.#connection.sessionUpdate({
			sessionId: record.protocolSessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: errorMessage },
				messageId: record.liveMessageId ?? crypto.randomUUID(),
			},
		});
	}

	async #waitForAcpPromptIdle(record: ManagedSessionRecord, promptTurn: PromptTurnState): Promise<void> {
		// A turn that closes meanwhile (a pause for outside work, for a client that takes agent turns) ends then.
		for (let pass = 0; pass < ACP_ASYNC_DELIVERY_DRAIN_MAX_PASSES; pass++) {
			if (promptTurn.settled || promptTurn.cancelRequested || promptTurn.closing) return;
			await record.session.waitForIdle();
			if (promptTurn.settled || promptTurn.cancelRequested || promptTurn.closing) return;
			const delivered = await record.session.drainAsyncJobDeliveriesForAcp({
				timeoutMs: ACP_ASYNC_DELIVERY_DRAIN_TIMEOUT_MS,
			});
			if (!delivered) {
				return;
			}
		}

		if (!promptTurn.settled && !promptTurn.cancelRequested && !promptTurn.closing) await record.session.waitForIdle();
	}

	#prepareLiveAssistantMessage(record: ManagedSessionRecord, event: AgentSessionEvent): void {
		if (
			(event.type === "message_start" || event.type === "message_update" || event.type === "message_end") &&
			event.message.role === "assistant" &&
			(event.type === "message_start" || !record.liveMessageId || !record.liveMessageProgress)
		) {
			record.liveMessageId = crypto.randomUUID();
			record.liveMessageProgress = { textEmitted: false, thoughtEmitted: false };
		}
	}

	/**
	 * Reset live-message tracking once the assistant `message_end` is handled.
	 * The `agent_end` reset happens inside the `agent_end` branch of
	 * `#handlePromptEvent` — after `#flushMissedFinalAssistantText` — so a
	 * `message_end` that arrives during the end-of-turn waits maps against the
	 * real progress instead of resurrecting a fresh one (which would double-emit
	 * the final answer).
	 */
	#clearLiveAssistantMessageAfterEvent(record: ManagedSessionRecord, event: AgentSessionEvent): void {
		if (event.type === "message_end" && event.message.role === "assistant") {
			record.liveMessageId = undefined;
			record.liveMessageProgress = undefined;
		}
	}

	#getLiveMessageId(record: ManagedSessionRecord, message: unknown): string | undefined {
		if (typeof message !== "object" || message === null) {
			return undefined;
		}
		record.liveMessageId ??= crypto.randomUUID();
		return record.liveMessageId;
	}

	#getLiveMessageProgress(
		record: ManagedSessionRecord,
		message: unknown,
	): { textEmitted: boolean; thoughtEmitted: boolean } | undefined {
		if (typeof message !== "object" || message === null) {
			return undefined;
		}
		record.liveMessageProgress ??= { textEmitted: false, thoughtEmitted: false };
		return record.liveMessageProgress;
	}

	#finishPrompt(record: ManagedSessionRecord, response?: PromptResponse, error?: unknown): void {
		const promptTurn = record.promptTurn;
		if (!promptTurn || promptTurn.settled) {
			return;
		}
		promptTurn.settled = true;
		promptTurn.unsubscribe?.();
		record.displayTerminals?.closeAll();
		record.openToolCallIds.clear();
		record.toolArgsById.clear();
		if (promptTurn.agentTurn) {
			this.#endAgentTurn(record, promptTurn, promptTurn.agentTurn, response?.stopReason ?? "end_turn", error);
			return;
		}
		// The slot stays taken until cancel cleanup finishes: `#runCancelCleanup` evicts it then. For a client
		// that takes agent turns, a run that goes on after the answer (a command that starts a turn) is its own turn.
		// After a pause for outside work it is not: a run there is held, and starts an agent turn.
		this.#evictSettledTurn(
			record,
			promptTurn,
			this.#agentTurns &&
				error === undefined &&
				!promptTurn.cancelRequested &&
				!promptTurn.closing &&
				record.session.agent.state.isStreaming,
		);
		if (error !== undefined) promptTurn.reject(error);
		else promptTurn.resolve(response ?? { stopReason: "end_turn" });
	}

	#resolvePromptOutcome(event: TurnEndEvent, cancelRequested: boolean): PromptResponse["stopReason"] | RequestError {
		if (cancelRequested) {
			return "cancelled";
		}
		if (event.stop) return RequestError.internalError(routeStopError(event.stop), event.stop.reason);
		return replyOutcome(event.messages.findLast(message => message.role === "assistant"));
	}

	/** Track command deliveries already in flight when cancellation begins. */
	async #trackCommandDelivery(turn: PromptTurnState, send: () => Promise<void>): Promise<void> {
		const delivery = send();
		turn.promptEventHandlers.add(delivery);
		try {
			await delivery;
		} finally {
			turn.promptEventHandlers.delete(delivery);
		}
	}

	#sendCommandOutput(record: ManagedSessionRecord, text: string): Promise<void> {
		return this.#connection.sessionUpdate({
			sessionId: record.protocolSessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text },
				messageId: crypto.randomUUID(),
			},
		});
	}

	/** Refuses `method` as not available when this run keeps no sessions ({@link AcpAgentOptions.persistSessions}). */
	#assertPersistedSessions(method: string): void {
		if (this.#persistSessions) return;
		throw new RequestError(-32601, `${method} requires session persistence; omp was started with --no-session`, {
			method,
		});
	}

	#assertAbsoluteCwd(cwd: string): void {
		if (!path.isAbsolute(cwd)) {
			// The other platform's absolute path: the editor runs on another machine than omp.
			const foreign = path.win32.isAbsolute(cwd) || path.posix.isAbsolute(cwd);
			throw new Error(
				foreign
					? `${cwd} is a folder on your editor's machine, but omp runs on another one (${os.hostname()}). Open the folder there as a remote project in your editor and start omp from that project.`
					: `ACP cwd must be absolute: ${cwd}`,
			);
		}
	}

	#convertPromptBlocks(blocks: PromptRequest["prompt"]): { text: string; images: AgentImageContent[] } {
		const textParts: string[] = [];
		const images: AgentImageContent[] = [];
		for (const block of blocks) {
			switch (block.type) {
				case "text":
					textParts.push(block.text);
					break;
				case "image":
					images.push({ type: "image", data: block.data, mimeType: block.mimeType });
					break;
				case "resource":
					// Select arms by *type*, not key presence: `session/prompt`
					// blocks reach here without the `_session/steering`
					// validation, and a mixed shape (a string blob plus a
					// non-string text key) would otherwise inject the raw
					// field value as text instead of the image. The `in`
					// checks narrow the union; the typeof checks keep a
					// malformed arm from winning it.
					if ("text" in block.resource && typeof block.resource.text === "string") {
						textParts.push(block.resource.text);
					} else if (
						"blob" in block.resource &&
						typeof block.resource.blob === "string" &&
						typeof block.resource.mimeType === "string" &&
						block.resource.mimeType.startsWith("image/")
					) {
						// `embeddedContext: true` covers both text and blob resources, but
						// blobs aren't directly consumable by the LLM. Route image blobs
						// to the images array so the user's intent survives; everything
						// else falls back to the URI placeholder below.
						images.push({ type: "image", data: block.resource.blob, mimeType: block.resource.mimeType });
					} else {
						textParts.push(`[embedded resource: ${block.resource.uri}]`);
					}
					break;
				case "resource_link":
					textParts.push(block.title ?? block.name ?? block.uri);
					break;
				case "audio":
					textParts.push("[audio omitted]");
					break;
			}
		}
		return {
			text: textParts.join("\n\n").trim(),
			images,
		};
	}

	async #pushConfigOptionUpdate(record: ManagedSessionRecord): Promise<void> {
		await this.#connection.sessionUpdate({
			sessionId: record.protocolSessionId,
			update: {
				sessionUpdate: "config_option_update",
				configOptions: this.#buildConfigOptions(record.session),
			},
		});
	}

	#buildConfigOptions(session: AgentSession): SessionConfigOption[] {
		const currentModeId = this.#getCurrentModeId(session);
		const modeOptions = this.#getAvailableModes(session).map(mode => ({
			value: mode.id,
			name: mode.name,
			description: mode.description,
		}));
		const configOptions: SessionConfigOption[] = [
			{
				id: MODE_CONFIG_ID,
				name: "Mode",
				category: "mode",
				type: "select",
				currentValue: currentModeId,
				options: modeOptions,
			},
		];

		const models = session.getAvailableModels();
		const currentModel = session.requestedModel ?? session.model;
		if (models.length > 0) {
			configOptions.push({
				id: MODEL_CONFIG_ID,
				name: "Model",
				category: "model",
				type: "select",
				currentValue: currentModel ? this.#toModelId(currentModel) : this.#toModelId(models[0]),
				options: models.map(model => ({
					value: this.#toModelId(model),
					name: model.name,
					description: `${model.provider}/${model.id}`,
				})),
			});
		}

		configOptions.push({
			id: THINKING_CONFIG_ID,
			name: "Thinking",
			category: "thought_level",
			type: "select",
			currentValue: this.#toThinkingConfigValue(
				currentModel?.reasoning ? this.#getConfiguredThinkingLevel(session) : undefined,
			),
			options: this.#buildThinkingOptions(session),
		});
		return configOptions;
	}

	#buildThinkingOptions(session: AgentSession): Array<{ value: string; name: string; description?: string }> {
		return [
			...(canTurnThinkingOff(session.model) ? [{ value: THINKING_OFF, name: "Off" }] : []),
			{ value: AUTO_THINKING, name: "Auto", description: "Auto-detect per prompt" },
			...session.getAvailableThinkingLevels().map(level => ({
				value: level,
				name: level,
			})),
		];
	}
	#getConfiguredThinkingLevel(session: AgentSession): string | undefined {
		const configuredThinkingLevel = (session as { configuredThinkingLevel?: () => string | undefined })
			.configuredThinkingLevel;
		return typeof configuredThinkingLevel === "function"
			? configuredThinkingLevel.call(session)
			: session.thinkingLevel;
	}

	#toThinkingConfigValue(value: string | undefined): string {
		return value && value !== "inherit" ? value : THINKING_OFF;
	}

	async #setModelById(session: AgentSession, modelId: string): Promise<void> {
		await session.modelRegistry.awaitBackgroundRefresh();
		const model = session.getAvailableModels().find(candidate => this.#toModelId(candidate) === modelId);
		if (!model) {
			throw new Error(`Unknown ACP model: ${modelId}`);
		}
		await session.setModel(model);
	}

	#setThinkingLevelById(session: AgentSession, value: string): void {
		const thinkingLevel = parseConfiguredThinkingLevel(value);
		if (!thinkingLevel) {
			throw new Error(`Unknown ACP thinking level: ${value}`);
		}
		session.setThinkingLevel(thinkingLevel);
	}

	#toModelId(model: Model): string {
		return `${model.provider}/${model.id}`;
	}

	#getAvailableModes(session: AgentSession): Array<{ id: string; name: string; description: string }> {
		const modes = [{ id: ACP_DEFAULT_MODE_ID, name: "Default", description: "Standard ACP headless mode" }];
		// Plan mode ends by `propose`, which a --no-tools session does not register.
		if (cfgPlanEnabled.get(session.settings) && !session.restrictToolNames) {
			modes.push({
				id: ACP_PLAN_MODE_ID,
				name: "Plan",
				description: "Read-only planning mode that drafts a plan to a markdown file before any code changes",
			});
		}
		return modes;
	}

	#getCurrentModeId(session: AgentSession): string {
		return session.getPlanModeState()?.enabled ? ACP_PLAN_MODE_ID : ACP_DEFAULT_MODE_ID;
	}

	async #applyModeChange(record: ManagedSessionRecord, modeId: string, approvedPlanFilePath?: string): Promise<void> {
		const session = record.session;
		const availableModes = this.#getAvailableModes(session);
		if (!availableModes.some(mode => mode.id === modeId)) {
			throw new Error(`Unsupported ACP mode: ${modeId}`);
		}
		if (modeId === ACP_PLAN_MODE_ID) {
			const previous = session.getPlanModeState();
			const planFilePath = previous?.planFilePath ?? DEFAULT_PLAN_FILE_URL;
			session.setPlanModeState({
				enabled: true,
				planFilePath,
				workflow: previous?.workflow ?? "parallel",
				reentry: previous !== undefined,
			});
			// Mirror `InteractiveMode.#enterPlanMode`: register the plan-proposal
			// handler that consumes `propose` submissions from plan mode. Without
			// this, proposal dispatch falls through and plan mode has no approval
			// path (issue #1869).
			session.setPlanProposalHandler?.(title => this.#handleAcpPlanProposal(record, title));
			if (previous?.enabled) return;
			session.sessionManager.appendModeChange("plan", this.#planJournalData(record, planFilePath));
			await this.#syncPlanModel(record);
		} else {
			const wasPlanning = session.getPlanModeState()?.enabled === true;
			session.setPlanProposalHandler?.(null);
			session.setPlanModeState(undefined);
			if (wasPlanning || approvedPlanFilePath) {
				// Keep the pre-plan selection journaled until #applyPlanModel restores it: a deferred restore
				// is dropped when the session closes first, and the next load restores it from this entry.
				session.sessionManager.appendModeChange("none", {
					...(approvedPlanFilePath ? { approvedPlanFilePath } : {}),
					...this.#prePlanJournalData(record),
				});
			}
			await this.#syncPlanModel(record);
		}
	}

	/** The plan journal entry: the plan path plus the pre-plan selection once the plan switch has captured it. */
	#planJournalData(record: ManagedSessionRecord, planFilePath: string): Record<string, unknown> {
		return { planFilePath, ...this.#prePlanJournalData(record) };
	}

	#prePlanJournalData(record: ManagedSessionRecord): Record<string, unknown> {
		const prePlan = record.prePlanModel;
		return prePlanJournalData(
			prePlan && { identity: formatModelStringWithRouting(prePlan.model), thinkingLevel: prePlan.thinkingLevel },
		);
	}

	/**
	 * ACP reopens every session in Default mode. A session journaled in plan mode, or one that left plan mode
	 * before its deferred restore landed, would otherwise come back on the plan model with nothing left to
	 * return from, so restore the journaled pre-plan selection and record the exit.
	 */
	async #leaveJournaledPlanMode(session: AgentSession): Promise<void> {
		const entry = session.sessionManager.getBranchView().findLast(candidate => candidate.type === "mode_change");
		if (entry?.type !== "mode_change") return;
		const prePlan = readPrePlanJournalData(entry.data);
		if (entry.mode !== "plan" && !(entry.mode === "none" && prePlan)) return;
		if (prePlan) {
			const { identity, thinkingLevel } = prePlan;
			// Background discovery may not have listed the pre-plan model yet.
			await session.modelRegistry.awaitBackgroundRefresh();
			const model = resolveExactModelIdentity(identity, session.modelRegistry);
			try {
				if (!model) logger.warn("ACP could not find the pre-plan model of a reopened session", { identity });
				else if (routedModelsAreEqual(session.requestedModel ?? session.model, model)) {
					session.setThinkingLevel(thinkingLevel);
				} else await session.setModelTemporary(model, thinkingLevel);
			} catch (error) {
				// Keep the session loadable when the pre-plan model lost its credentials.
				logger.warn("ACP could not restore the pre-plan model of a reopened session", { identity, error });
			}
		}
		session.sessionManager.appendModeChange("none");
	}

	#syncPlanModel(record: ManagedSessionRecord): Promise<void> | undefined {
		const { session } = record;
		if (!record.planModelSync && !record.prePlanModel && !session.settings.getModelRole("plan")) return;

		// Approval can run inside the current turn. Wait for idle without blocking
		// the tool result, and reconcile the latest mode rather than a stale switch.
		const deferred = session.isStreaming;
		const sync = Promise.resolve(record.planModelSync)
			.then(async () => {
				if (record.closedError) return;
				if (session.isStreaming) await session.waitForIdle();
				if (record.closedError) return;
				await this.#applyPlanModel(record);
				if (deferred && !record.lifetimeUpdatesReady && !record.closedError) {
					await this.#pushConfigOptionUpdate(record);
				}
			})
			.catch(error => {
				logger.warn("Failed to reconcile ACP plan model", { acpSessionId: record.protocolSessionId, error });
			})
			.finally(() => {
				if (record.planModelSync === sync) record.planModelSync = undefined;
			});
		record.planModelSync = sync;
		return deferred ? undefined : sync;
	}

	async #applyPlanModel(record: ManagedSessionRecord): Promise<void> {
		const { session } = record;
		const state = session.getPlanModeState();
		if (state?.enabled) {
			const current = session.requestedModel ?? session.model;
			const resolved = session.resolveRoleModelWithThinking("plan");
			if (!resolved.model) return;
			if (current && !record.prePlanModel) {
				record.prePlanModel = { model: current, thinkingLevel: session.configuredThinkingLevel() };
				// Journal the selection only once captured: a switch that never ran has nothing to restore.
				session.sessionManager.appendModeChange("plan", this.#planJournalData(record, state.planFilePath));
			}
			const transition = resolvePlanModelTransition(current, resolved, false);
			if (transition.kind === "thinking") {
				session.setThinkingLevel(transition.thinkingLevel);
			} else if (transition.kind === "apply") {
				await session.setModelTemporary(transition.model, transition.thinkingLevel);
			}
		} else if (record.prePlanModel) {
			const { model, thinkingLevel } = record.prePlanModel;
			if (routedModelsAreEqual(session.requestedModel ?? session.model, model)) {
				session.setThinkingLevel(thinkingLevel);
			} else {
				await session.setModelTemporary(model, thinkingLevel);
			}
			record.prePlanModel = undefined;
			// Restored: a later load must not restore this selection over the user's next choice.
			session.sessionManager.appendModeChange("none");
		}
	}

	/**
	 * Plan-proposal handler installed while ACP plan mode is active. The agent
	 * submits the finalized plan by passing its `<slug>`/title to `propose`;
	 * this handler validates the plan file, normalizes the title, asks the ACP
	 * client to confirm (via `unstable_createElicitation` when supported), and
	 * on approval keeps the chosen plan path, exits plan mode, and notifies the
	 * client so the agent regains full tools.
	 *
	 * Mirrors `InteractiveMode.#handlePlanProposal` for the parts the agent sees
	 * (same `PlanApprovalDetails` shape). Clients without form-mode elicitation
	 * cannot approve, so the plan is refused and plan mode stays on (#11686).
	 */
	async #handleAcpPlanProposal(record: ManagedSessionRecord, title: string): Promise<AgentToolResult<unknown>> {
		const session = record.session;
		const state = session.getPlanModeState();
		if (!state?.enabled) {
			throw new ToolError("Plan mode is not active.");
		}
		const planFileOptions = {
			localProtocolOptions: {
				getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
				getSessionId: () => session.sessionManager.getSessionId(),
			},
			cwd: session.sessionManager.getCwd(),
		};
		const {
			planFilePath,
			planContent,
			title: resolvedTitle,
		} = await resolveApprovedPlan({
			suppliedTitle: title,
			statePlanFilePath: state.planFilePath,
			readPlan: url => readPlanFile(url, planFileOptions),
			listPlanFiles: () => listPlanFiles(planFileOptions),
		});
		const approved = await this.#requestAcpPlanApprovalChoice(record.protocolSessionId, resolvedTitle, planContent);
		const details: PlanApprovalDetails = {
			planFilePath,
			title: resolvedTitle,
			planExists: true,
		};
		if (!approved) {
			// Rejection keeps plan mode active for another planning turn. Promote the
			// reviewed path into plan-mode state so the next `#buildPlanModeMessage()`
			// targets the plan just reviewed, not the stale state path.
			// Re-read the state: a Default switch during the awaited plan read clears it, and
			// writing back the stale snapshot would re-enable plan mode.
			const current = session.getPlanModeState();
			if (current?.enabled && current.planFilePath !== planFilePath) {
				session.setPlanModeState({ ...current, planFilePath });
				// Like the TUI, journal the promoted path so a resumed session plans against it.
				session.sessionManager.appendModeChange("plan", this.#planJournalData(record, planFilePath));
			}
			// Without elicitation.form a retried propose hits the same refusal; a Default mode switch
			// (#applyModeChange) is the way out, and it may already have cleared plan mode.
			const text = prompt.render(acpPlanNotApprovedPrompt, {
				noForm: this.#clientCapabilities?.elicitation?.form == null,
				stillPlanning: current?.enabled === true,
				title: normalizePlanTitle(resolvedTitle).title,
			});
			return { content: [{ type: "text" as const, text }], details };
		}
		// Approved. Set the plan reference so the next turn injects the plan
		// content as context (the file keeps its agent-chosen name — no rename),
		session.setPlanReferencePath(planFilePath);
		await this.#applyModeChange(record, ACP_DEFAULT_MODE_ID, planFilePath);
		let autosaveFailed = false;
		try {
			await autosaveApprovedPlan({
				settings: session.settings,
				cwd: session.sessionManager.getCwd(),
				title: resolvedTitle,
				planContent,
			});
		} catch (error) {
			logger.warn("Failed to autosave approved plan", {
				acpSessionId: record.protocolSessionId,
				error,
			});
			autosaveFailed = true;
		}
		try {
			await this.#connection.sessionUpdate({
				sessionId: record.protocolSessionId,
				update: this.#buildCurrentModeUpdate(session),
			});
			await this.#pushConfigOptionUpdate(record);
		} catch (error) {
			logger.warn("Failed to emit mode updates after plan approval", {
				acpSessionId: record.protocolSessionId,
				error,
			});
		}
		return {
			content: [
				{
					type: "text" as const,
					text: autosaveFailed
						? `Plan approved at ${planFilePath}. Plan mode exited; proceed with the implementation. (Plan autosave failed; continuing.)`
						: `Plan approved at ${planFilePath}. Plan mode exited; proceed with the implementation.`,
				},
			],
			details,
		};
	}

	/**
	 * Ask the ACP client to confirm plan approval. Returns `true` only on an
	 * explicit `APPROVE_OPTION` selection. Refine, dismissal (`undefined`), or
	 * any unrecognized value falls through to refine semantics — the caller
	 * keeps plan mode active and surfaces guidance text to the agent. Clients
	 * without `elicitation.form` support get `false` without a prompt, since no
	 * confirmation surface exists and silence must never read as approval (#11686);
	 * the caller tells the agent how to proceed.
	 */
	async #requestAcpPlanApprovalChoice(sessionId: string, title: string, planContent: string): Promise<boolean> {
		const supportsForm = this.#clientCapabilities?.elicitation?.form != null;
		if (!supportsForm) return false;
		// Include a short preview of the plan so the user has context in the
		// dialog. Keep the body bounded — Zed renders elicitation messages
		// inline and a multi-thousand-line plan blows out the dialog.
		const previewLines = planContent.split("\n").slice(0, 12).join("\n");
		const ellipsis = planContent.split("\n").length > 12 ? "\n…" : "";
		const message = `Approve plan "${title}" and start implementation?\n\n${previewLines}${ellipsis}`;
		const value = await elicitFromAcpClient(
			this.#connection,
			sessionId,
			"select",
			message,
			{ type: "string", enum: [APPROVE_OPTION, REFINE_OPTION] },
			undefined,
		);
		// Approve ONLY on the explicit approve selection. Dismissal, cancel,
		// timeout, or any other non-approve response falls through to refine
		// semantics so closing the dialog can never grant write access.
		return value === APPROVE_OPTION;
	}

	#buildModeState(session: AgentSession): SessionModeState {
		return {
			availableModes: this.#getAvailableModes(session),
			currentModeId: this.#getCurrentModeId(session),
		};
	}

	#buildCurrentModeUpdate(session: AgentSession): SessionUpdate {
		return {
			sessionUpdate: "current_mode_update",
			currentModeId: this.#getCurrentModeId(session),
		};
	}

	async #buildAvailableCommands(session: AgentSession): Promise<AvailableCommand[]> {
		return toAcpAvailableCommands(await buildAvailableSlashCommands(session, ACP_HOST_FEATURES));
	}

	#toSessionInfo(session: StoredSessionInfo): SessionInfo {
		return {
			sessionId: session.id,
			cwd: session.cwd,
			title: session.title,
			updatedAt: session.modified.toISOString(),
			_meta: {
				messageCount: session.messageCount,
				size: session.size,
			},
		};
	}

	#scheduleBootstrapUpdates(record: ManagedSessionRecord): void {
		// Called as the open's answer goes out.
		record.answered = true;
		const sessionId = record.protocolSessionId;
		// Defer first notifications until the response has reached the client.
		// Zed's agent-client-protocol reader dispatches responses and
		// notifications to different async tasks; sending the first
		// `available_commands_update` from `setTimeout(0)` reliably loses the
		// race against the response handler and Zed logs `Received session
		// notification for unknown session` then drops the update — leaving
		// the slash-command palette empty (#1015 follow-up; see
		// zed-industries/zed#55965 for the same race biting other ACP agents).
		// `ACP_BOOTSTRAP_RACE_GUARD_MS` is invisible to the operator and large
		// enough that the response future has scheduled before our timer fires
		// on stdio-only transports.
		//
		// Lifetime events are captured at registration. Config changes before
		// this guard are represented in the response's snapshot. Buffer compaction
		// and retry transitions so the client can observe them once it knows the session.
		// A prompt can open delivery sooner: it proves the client knows the id.
		// The timer opens delivery for this record only: once it is closed, a record a later load opened under the same
		// id has an answer of its own, and its updates wait for that answer.
		setTimeout(() => {
			if (this.#connection.signal.aborted) {
				return;
			}
			if (this.#sessions.get(sessionId) !== record) {
				return;
			}
			this.#activateLifetimeUpdates(record);
			if (!record.commandMetadataUnsubscribe) {
				record.commandMetadataUnsubscribe = record.session.subscribeCommandMetadataChanged(() => {
					void this.#emitAvailableCommandsUpdate(record).catch(error => {
						logger.warn("Failed to emit ACP available commands update", { error: String(error) });
					});
				});
			}
			// The client may already be gone (it closed right after `session/new`): a failed write is not a crash.
			void this.#emitBootstrapUpdates(sessionId, record).catch(error => {
				logger.warn("Failed to emit ACP bootstrap updates", { error: String(error) });
			});
		}, ACP_BOOTSTRAP_RACE_GUARD_MS);
	}

	async #emitBootstrapUpdates(sessionId: string, record: ManagedSessionRecord): Promise<void> {
		if (this.#sessions.get(sessionId) !== record) {
			return;
		}
		// MCP startup failures queued by `#configureMcpServers` flush here,
		// behind the bootstrap race guard, so the client can finally attribute
		// them to a session it knows.
		for (const { name, message, oauthCapable } of record.pendingMcpStartupChunks.splice(0)) {
			const recovery = oauthCapable
				? `until it is reauthorized (/mcp reauth ${name}) or the client restarts the session`
				: "until the client restarts the session";
			await this.#connection.sessionUpdate({
				sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: `MCP server "${name}" failed to connect: ${message}. Its tools are unavailable ${recovery}.`,
					},
				},
			});
		}
		await this.#connection.sessionUpdate({
			sessionId,
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: await this.#buildAvailableCommands(record.session),
			},
		});
		await this.#connection.sessionUpdate({
			sessionId,
			update: {
				sessionUpdate: "session_info_update",
				title: record.session.sessionName,
				updatedAt: record.session.sessionManager.getHeader()?.timestamp,
			},
		});
	}

	async #emitAvailableCommandsUpdate(record: ManagedSessionRecord): Promise<void> {
		await this.#connection.sessionUpdate({
			sessionId: record.protocolSessionId,
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: await this.#buildAvailableCommands(record.session),
			},
		});
	}

	async #emitEndOfTurnUpdates(record: ManagedSessionRecord, promptTurn: PromptTurnState): Promise<void> {
		const sessionId = record.protocolSessionId;

		const contextUsage = record.session.getContextUsage();
		if (contextUsage) {
			const cost = await this.#sessionTreeCost(record);
			if (!this.#canDeliver(record, promptTurn)) return;
			await this.#connection.sessionUpdate({
				sessionId,
				update: {
					sessionUpdate: "usage_update",
					size: contextUsage.contextWindow,
					used: contextUsage.tokens ?? 0,
					cost: cost > 0 ? { amount: cost, currency: "USD" } : undefined,
				},
			});
		}

		if (!this.#canDeliver(record, promptTurn)) return;
		await this.#connection.sessionUpdate({
			sessionId,
			update: {
				sessionUpdate: "session_info_update",
				title: record.session.sessionName,
				updatedAt: new Date().toISOString(),
			},
		});
	}

	/**
	 * The session's own spend plus its subagent tree, totalled as the TUI status
	 * line does. `task` results carry only blocking children's spend, so the tree
	 * cost adds background children; the task-result sum stays its floor.
	 */
	async #sessionTreeCost(record: ManagedSessionRecord): Promise<number> {
		// Persisted subagents first, so background spend from before a restart counts after `session/load`.
		await record.session.hydratePersistedSubagents();
		const usage = record.session.sessionManager.getUsageStatistics();
		const treeCost = record.session.getSubagentTreeSpend().cost;
		return Math.max(0, usage.cost - usage.subagentCost) + Math.max(treeCost, usage.subagentCost);
	}

	#cloneUsageStatistics(usage: UsageStatistics): UsageStatistics {
		return {
			input: usage.input,
			output: usage.output,
			cacheRead: usage.cacheRead,
			cacheWrite: usage.cacheWrite,
			totalTokens: usage.totalTokens,
			orchestrationInput: usage.orchestrationInput,
			orchestrationOutput: usage.orchestrationOutput,
			orchestrationCacheRead: usage.orchestrationCacheRead,
			premiumRequests: usage.premiumRequests,
			cost: usage.cost,
			subagentCost: usage.subagentCost,
			aiuNano: usage.aiuNano,
			aiuUnknownCalls: usage.aiuUnknownCalls,
		};
	}

	#buildTurnUsage(previous: UsageStatistics, current: UsageStatistics): Usage | undefined {
		const inputTokens = Math.max(0, current.input - previous.input);
		const outputTokens = Math.max(0, current.output - previous.output);
		const cachedReadTokens = Math.max(0, current.cacheRead - previous.cacheRead);
		const cachedWriteTokens = Math.max(0, current.cacheWrite - previous.cacheWrite);
		const totalTokens = Math.max(0, current.totalTokens - previous.totalTokens);

		if (totalTokens === 0) {
			return undefined;
		}

		const usage: Usage = {
			inputTokens,
			outputTokens,
			totalTokens,
		};
		if (cachedReadTokens > 0) {
			usage.cachedReadTokens = cachedReadTokens;
		}
		if (cachedWriteTokens > 0) {
			usage.cachedWriteTokens = cachedWriteTokens;
		}
		return usage;
	}

	/**
	 * The stored sessions, newest first. A store that cannot be listed fails the request with what it failed with:
	 * an empty listing would answer a session that exists as never stored (-32002). A listing goes on past a session
	 * file it cannot read, and the listing of every project past a project directory it cannot read; `onUnreadable`
	 * hears each.
	 */
	async #listStoredSessions(
		cwd?: string,
		onUnreadable?: (path: string, error: unknown) => void,
	): Promise<StoredSessionInfo[]> {
		let sessions: StoredSessionInfo[];
		try {
			sessions = cwd
				? await SessionManager.list(cwd, this.#sessionDir, undefined, {
						throwOnError: true,
						onUnreadableFile: onUnreadable,
					})
				: await SessionManager.listAll(undefined, {
						throwOnError: true,
						onUnreadableDir: onUnreadable,
						onUnreadableFile: onUnreadable,
					});
		} catch (error) {
			throw storedSessionsUnlisted(error);
		}
		return sessions.sort((left, right) => right.modified.getTime() - left.modified.getTime());
	}

	/**
	 * The session `sessionId` names, found first in `cwd`'s directory, then in every project's; of the copies a
	 * shared store holds of it, the newest ({@link newestSessionCopy}). A listing reads every session it lists, so
	 * a store with an id table is asked by id before. When it is in no listing and the id lookup or a listing skipped
	 * a directory or a session file it could not read, the request fails with that error: the session may be in it.
	 */
	async #findStoredSession(sessionId: string, cwd: string): Promise<StoredSessionInfo | undefined> {
		const sessionDir = this.#sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(cwd));
		const lookup = await findSessionByIdTable(sessionId, sessionDir);
		if (lookup.session !== undefined) return lookup.session;
		let unreadable: unknown = lookup.unreadable;
		if (!lookup.allowListingFallback) {
			if (unreadable !== undefined) throw storedSessionsUnlisted(unreadable);
			return undefined;
		}
		const onUnreadable = (_path: string, error: unknown): void => {
			unreadable ??= error;
		};
		let found = (await this.#listStoredSessions(cwd, onUnreadable)).find(session => session.id === sessionId);
		// The cwd-derived directory only covers sessions stored under the current
		// naming scheme. Sessions written under a legacy/hashed project directory
		// (the 17.2.5+ scheme reverted in #7656) live elsewhere, so fall back to a
		// global by-id scan: the session id is globally unique, and
		// #openStoredSession reopens the file with the request cwd. See #7779.
		if (!found) {
			const all = await this.#listStoredSessions(undefined, onUnreadable);
			found = all.find(session => session.id === sessionId);
			if (!found && unreadable !== undefined) throw storedSessionsUnlisted(unreadable);
		}
		return found ? (await newestSessionCopy(found)).session : undefined;
	}

	/**
	 * A `session/list` cursor: `<file>.<skip>` as `nextCursor` gives it (see {@link SessionPageCursor}), or a plain
	 * count of the sessions before the page, which starts after that many sessions.
	 */
	#parseCursor(cursor: string | undefined): SessionPageCursor {
		if (!cursor) {
			return { file: 0, skip: 0 };
		}
		const page = /^(\d+)\.(\d+)$/.exec(cursor);
		if (page) {
			return { file: Number(page[1]), skip: Number(page[2]) };
		}
		const parsed = Number.parseInt(cursor, 10);
		if (!Number.isFinite(parsed) || parsed < 0) {
			throw new Error(`Invalid ACP session cursor: ${cursor}`);
		}
		return { file: 0, skip: parsed };
	}

	async #replaySessionHistory(record: ManagedSessionRecord): Promise<void> {
		const cwd = record.session.sessionManager.getCwd();
		const replayedToolCallIds = new Set<string>();
		const replayedToolCallArgs = new Map<string, unknown>();
		const { sessionManager } = record.session;
		const cursorRows = this.#sessionCursors ? replayedCursorRows(sessionManager.getBranch()) : undefined;
		for (const message of sessionManager.buildSessionContext().messages) {
			const notifications = this.#messageToReplayNotifications(
				record.protocolSessionId,
				message as ReplayableMessage,
				cwd,
				replayedToolCallIds,
				replayedToolCallArgs,
			);
			const row = cursorRows?.(message);
			const shown = row === undefined ? undefined : notifications.at(-1)?.update;
			if (row !== undefined && shown?.sessionUpdate === "user_message_chunk" && shown.messageId !== undefined) {
				notifications.push(cursorUpdate(record.protocolSessionId, row, shown.messageId));
			}
			for (const notification of notifications) await this.#connection.sessionUpdate(notification);
		}
	}

	#messageToReplayNotifications(
		sessionId: string,
		message: ReplayableMessage,
		cwd: string,
		replayedToolCallIds: Set<string>,
		replayedToolCallArgs: Map<string, unknown>,
	): SessionNotification[] {
		if (message.role === "assistant") {
			return this.#replayAssistantMessage(sessionId, message, cwd, replayedToolCallIds, replayedToolCallArgs);
		}
		// Keep model-only instructions out of the replay without changing the loaded context.
		if (message.role === "user") return buildUserMessageChunks(sessionId, message.content);
		if ((message.role === "custom" || message.role === "hookMessage") && message.display === true) {
			return buildUserMessageChunks(sessionId, displayedNoteContent(message));
		}
		if (
			message.role === "toolResult" &&
			typeof message.toolCallId === "string" &&
			typeof message.toolName === "string"
		) {
			return this.#replayToolResult(
				sessionId,
				cwd,
				{
					...message,
					toolCallId: message.toolCallId,
					toolName: message.toolName,
				},
				{
					includeStart: !replayedToolCallIds.has(message.toolCallId),
					toolArgs: replayedToolCallArgs.get(message.toolCallId),
				},
			);
		}
		if (
			message.role === "bashExecution" ||
			message.role === "pythonExecution" ||
			message.role === "compactionSummary"
		) {
			return buildUserMessageChunks(sessionId, message.content);
		}
		return [];
	}

	#replayAssistantMessage(
		sessionId: string,
		message: ReplayableMessage,
		cwd: string,
		replayedToolCallIds: Set<string>,
		replayedToolCallArgs: Map<string, unknown>,
	): SessionNotification[] {
		const notifications: SessionNotification[] = [];
		const messageId = crypto.randomUUID();
		if (Array.isArray(message.content)) {
			for (const item of message.content) {
				if (typeof item !== "object" || item === null || !("type" in item)) {
					continue;
				}
				if (item.type === "text" && "text" in item && typeof item.text === "string" && item.text.length > 0) {
					notifications.push({
						sessionId,
						update: {
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: item.text },
							messageId,
						},
					});
					continue;
				}
				if (
					item.type === "image" &&
					"data" in item &&
					typeof item.data === "string" &&
					"mimeType" in item &&
					typeof item.mimeType === "string"
				) {
					notifications.push({
						sessionId,
						update: {
							sessionUpdate: "agent_message_chunk",
							content: { type: "image", data: item.data, mimeType: item.mimeType },
							messageId,
						},
					});
					continue;
				}
				if (item.type === "thinking" && "thinking" in item && typeof item.thinking === "string") {
					const thinking = canonicalizeMessage(item.thinking);
					if (thinking.length === 0) continue;
					notifications.push({
						sessionId,
						update: {
							sessionUpdate: item.narration ? "agent_message_chunk" : "agent_thought_chunk",
							content: { type: "text", text: thinking },
							messageId,
						},
					});
					continue;
				}
				const toolItem = item as ReplayableToolItem;
				if (
					(toolItem.type === "toolCall" || toolItem.type === "tool_use") &&
					typeof toolItem.id === "string" &&
					typeof toolItem.name === "string"
				) {
					const args = this.#buildReplayAssistantToolArgs(toolItem);
					notifications.push(
						...mapAgentSessionEventToAcpSessionUpdates(
							{
								type: "tool_execution_start",
								toolCallId: toolItem.id,
								toolName: toolItem.name,
								args,
								intent: typeof toolItem.intent === "string" ? toolItem.intent : undefined,
							},
							sessionId,
							{ cwd },
						),
					);
					replayedToolCallIds.add(toolItem.id);
					replayedToolCallArgs.set(toolItem.id, args);
				}
			}
		}
		if (notifications.length === 0 && message.errorMessage && !isSilentAbort(message)) {
			notifications.push({
				sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: message.errorMessage },
					messageId,
				},
			});
		}
		return notifications;
	}

	#buildReplayAssistantToolArgs(item: ReplayableToolItem): unknown {
		if ("arguments" in item) {
			return normalizeReplayToolArguments(item.arguments).args;
		}
		if (item.type === "tool_use" && "input" in item) {
			return item.input;
		}
		return {};
	}

	#replayToolResult(
		sessionId: string,
		cwd: string,
		message: Required<Pick<ReplayableMessage, "toolCallId" | "toolName">> & ReplayableMessage,
		options: { includeStart?: boolean; toolArgs?: unknown } = {},
	): SessionNotification[] {
		const args = this.#buildReplayToolArgs(message.details);
		const startEvent: AgentSessionEvent = {
			type: "tool_execution_start",
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			args,
		};
		const endEvent: AgentSessionEvent = {
			type: "tool_execution_end",
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			isError: message.isError === true,
			result: {
				content: message.content,
				details: message.details,
				errorMessage: message.errorMessage,
			},
		};
		const notifications = mapAgentSessionEventToAcpSessionUpdates(endEvent, sessionId, {
			cwd,
			getToolArgs: toolCallId => (toolCallId === message.toolCallId ? options.toolArgs : undefined),
			resolveImageData: (data, _mimeType) => resolveImageDataSync(this.#blobs, data),
		});
		if (options.includeStart === false) {
			return notifications;
		}
		return [...mapAgentSessionEventToAcpSessionUpdates(startEvent, sessionId, { cwd }), ...notifications];
	}

	#buildReplayToolArgs(details: unknown): { path?: string } {
		if (typeof details !== "object" || details === null || !("path" in details)) {
			return {};
		}
		const value = (details as { path?: unknown }).path;
		return typeof value === "string" && value.length > 0 ? { path: value } : {};
	}

	async #configureExtensions(record: ManagedSessionRecord): Promise<void> {
		if (record.extensionsConfigured) {
			return;
		}

		const uiContext = createAcpExtensionUiContext(
			this.#connection,
			() => record.protocolSessionId,
			this.#clientCapabilities,
		);
		if (this.#clientCapabilities?.elicitation?.form != null) {
			record.setToolUIContext?.(uiContext, true);
			record.session.setUsageFallbackConfirmer((confirmation, signal) => {
				const reserve =
					confirmation.remainingPercent === undefined
						? "inside the configured reserve margin"
						: `${confirmation.remainingPercent.toFixed(1)}% remaining`;
				return uiContext.confirm(
					"Coding-plan reserve reached",
					`${confirmation.from} has ${reserve}. Switch to ${confirmation.to}? Choose No to keep using the current plan.`,
					{ signal },
				);
			});
		}

		const extensionRunner = record.session.extensionRunner;
		if (!extensionRunner) {
			record.extensionsConfigured = true;
			return;
		}

		// A `session_start` or `resources_discover` handler can call these sends: the runner holds them until
		// the startup round below has given the session its skills.
		extensionRunner.initialize(
			{
				sendMessage: (message, options) => {
					const held = extensionRunner.sends.holding;
					const task = dispatchSessionMessage(
						record.session,
						extensionRunner.sends,
						message,
						options,
						sessionOptions => record.session.sendCustomMessage(message, sessionOptions),
					);
					task.catch((error: unknown) => {
						logger.warn("ACP extension sendMessage failed", { error });
					});
					return held ? Promise.resolve() : task.then(() => {});
				},
				sendUserMessage: (content, options) => {
					const task = extensionRunner.sends.dispatch(() => record.session.sendUserMessage(content, options));
					this.#trackExtensionUserMessage(record, task);
					return task;
				},
				sendUserInput: (text, options) => {
					const inputTask = sendSessionUserInput(record.session, text, options, this.#slashCommandHost(record));
					this.#trackExtensionUserMessage(
						record,
						inputTask.then(() => {}),
					);
					return inputTask;
				},
				appendEntry: (customType, data) => {
					record.session.sessionManager.appendCustomEntry(customType, data);
				},
				...createExtensionAgentActions(record.session),
				setLabel: (targetId, label) => {
					record.session.sessionManager.appendLabelChange(targetId, label);
				},
				getActiveTools: () => record.session.getEnabledToolNames(),
				getAllTools: () => record.session.getAllToolInfos(),
				setActiveTools: toolNames => record.session.setActiveToolsByName(toolNames),
				getCommands: () => getSessionSlashCommands(record.session),
				setModel: async model => {
					const apiKey = await record.session.modelRegistry.getApiKey(model);
					if (!apiKey) {
						return false;
					}
					await record.session.setModel(model);
					return true;
				},
				getThinkingLevel: () => record.session.thinkingLevel,
				setThinkingLevel: level => record.session.setThinkingLevel(level),
				getServiceTiers: () => record.session.serviceTierByFamily,
				setServiceTier: (family, tier) => record.session.setServiceTierFamily(family, tier),
				getSessionName: () => record.session.sessionManager.getSessionName(),
				setSessionName: async name => {
					await record.session.sessionManager.setSessionName(name, "user");
				},
			},
			{
				getModel: () => record.session.model,
				isIdle: () => !record.session.isStreaming,
				abort: () => {
					void record.session.abort({ reason: USER_INTERRUPT_LABEL });
				},
				hasPendingMessages: () => record.session.hasPendingMessages,
				hasQueuedMessages: () => record.session.queuedMessageCount > 0,
				withdrawQueued: (tags, options) => record.session.withdrawQueued(tags, options),
				shutdown: () => {},
				getContextUsage: () => record.session.getContextUsage(),
				getSystemPrompt: () => record.session.systemPrompt,
				getSkills: () => record.session.skills,
				setSkillHidden: (name, hidden) => record.session.setSkillHidden(name, hidden),
				getContextBreakdown: () => computeSessionContextBreakdownWithSavings(record.session),
				runEphemeralTurn: args => record.session.runEphemeralTurn(args),
				compact: instructionsOrOptions => runExtensionCompact(record.session, instructionsOrOptions),
			},
			{
				getContextUsage: () => record.session.getContextUsage(),
				waitForIdle: () => record.session.agent.waitForIdle(),
				newSession: async options => {
					const success = await record.session.newSession({ parentSession: options?.parentSession });
					if (success && options?.setup) {
						await options.setup(record.session.sessionManager);
					}
					return { cancelled: !success };
				},
				branch: async entryId => {
					const result = await record.session.branch(entryId);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, options) => {
					const result = await record.session.navigateTree(targetId, { summarize: options?.summarize });
					return { cancelled: result.cancelled, lostBashResult: result.lostBashResult };
				},
				switchSession: async sessionPath => {
					const success = await record.session.switchSession(sessionPath);
					return { cancelled: !success };
				},
				reload: async () => {
					await record.session.reload();
				},
				compact: instructionsOrOptions => runExtensionCompact(record.session, instructionsOrOptions),
			},
			uiContext,
			"rpc",
		);
		// Session creation does not wait for a turn those sends start: the client gets its session id at once.
		await extensionRunner.sends.withHeld(async () => {
			await extensionRunner.emit({ type: "session_start" });
			await record.session.discoverStartupSkillPaths();
		});
		record.extensionsConfigured = true;
	}

	async #configureMcpServers(record: ManagedSessionRecord, servers: McpServer[]): Promise<void> {
		if (record.mcpManager) {
			const previous = record.mcpManager;
			record.mcpManager = undefined;
			record.session.setHostMcpManager(undefined);
			await previous.disconnectAll();
		}
		// Drain any in-flight refresh queued by a previous configuration: a refresh
		// that already passed its manager guard could otherwise finish applying a
		// stale tool set after this reconfiguration installs the new one.
		await record.mcpRefreshChain;
		record.mcpRefreshChain = undefined;
		const configs: MCPConfigMap = {};
		const sources: MCPSourceMap = {};
		// `mcp.acpServers` opts named on-disk servers into ACP sessions for hosts that cannot pass
		// them (#16783). Normal discovery resolves them, so `enabled: false`, `disabledServers` and
		// `mcp.enableProjectConfig` still apply; a client-declared server of the same name wins below.
		// The session's own allow-list (`mcp.allowedServers`, `--only-mcp`) still bounds them.
		const allowed = cfgMcpAllowedServers.get(record.session.settings);
		const acpServerNames = cfgMcpAcpServers
			.get(record.session.settings)
			.filter(name => allowed.length === 0 || allowed.includes(name));
		if (acpServerNames.length > 0) {
			const discovered = await loadAllMCPConfigs(record.session.sessionManager.getCwd(), {
				enableProjectConfig: cfgMcpEnableProjectConfig.get(record.session.settings),
				allowedServers: acpServerNames,
				// A server named here is wanted as MCP: never swap it for the native Exa integration.
				filterExa: false,
			});
			Object.assign(configs, discovered.configs);
			Object.assign(sources, discovered.sources);
		}
		for (const server of servers) {
			configs[server.name] = this.#toMcpConfig(server);
			sources[server.name] = {
				provider: "acp",
				providerName: "ACP Client",
				path: `acp://${server.name}`,
				level: "project",
			};
		}
		if (Object.keys(configs).length === 0) {
			record.mcpManager = undefined;
			record.session.setHostMcpManager(undefined);
			await record.session.refreshMCPTools([]);
			return;
		}

		const manager = new MCPManager(record.session.sessionManager.getCwd());
		// `/mcp reauth` writes url-keyed credential rows; without the session's
		// auth storage the manager cannot resolve them on reconnect and a
		// successful reauthorization would leave the live server disconnected.
		manager.setAuthStorage(record.session.modelRegistry.authStorage);
		// MCP servers connect and reconnect independently, so `onToolsChanged` can fire
		// several times back to back. Each firing is chained onto `record.mcpRefreshChain`
		// so refreshes apply in order, and each one re-reads `manager.getTools()` at the
		// time it actually runs rather than the snapshot from when it was queued — so a
		// refresh can never apply a stale, smaller tool set after a newer one already landed.
		// The returned promise propagates failures (a session-level
		// `refreshMCPTools` rejection still fails setup); the stored chain
		// swallows them after logging so background firings only warn and the
		// chain never rejects. Connection failures do NOT fail setup — see
		// below: the record keeps the manager so `/mcp reauth` can recover.
		const enqueueMcpToolsRefresh = (): Promise<void> => {
			const run = (record.mcpRefreshChain ?? Promise.resolve()).then(async () => {
				if (record.mcpManager !== manager) return;
				await record.session.refreshMCPTools(manager.getTools());
			});
			record.mcpRefreshChain = run.catch(error => {
				logger.warn("ACP MCP tool refresh failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
			return run;
		};
		manager.setOnToolsChanged(() => {
			// Failures are logged once via the stored chain's catch above.
			enqueueMcpToolsRefresh().catch(() => {});
		});
		// Honor the user's startup window like the interactive path does
		// (`sdk.ts`); `OMP_MCP_STARTUP_TIMEOUT_MS` still takes precedence.
		const result = await manager.connectServers(
			configs,
			sources,
			undefined,
			cfgMcpStartupTimeoutMs.get(record.session.settings),
		);
		// A client-declared server whose initial connect fails (e.g. an expired
		// client-owned bearer answering 401 inside the startup window) must not
		// abort session creation: the record keeps the manager with the failed
		// definition, `/mcp reauth <name>` resolves it from the manager and the
		// reconnect hook retries with the fresh credential. The client is told
		// through a chunk instead of the session refusing to load.
		record.mcpManager = manager;
		record.session.setHostMcpManager(manager);
		await enqueueMcpToolsRefresh();
		// The failure chunk is queued, not sent: `#configureMcpServers` runs
		// inside `#registerPreparedSession`, before the newSession/loadSession
		// response has given the client this session id — a notification now
		// would be dropped as "unknown session" by clients like Zed (the same
		// race `#scheduleBootstrapUpdates` guards). `#emitBootstrapUpdates`
		// drains the queue behind that guard.
		for (const [name, message] of result.errors) {
			const type = configs[name]?.type;
			record.pendingMcpStartupChunks.push({ name, message, oauthCapable: type === "http" || type === "sse" });
		}
	}

	#toMcpConfig(server: McpServer): MCPServerConfig {
		if ("command" in server) {
			return {
				type: "stdio",
				command: server.command,
				args: server.args,
				env: this.#toNameValueMap(server.env),
			};
		}
		if (server.type === "http") {
			return {
				type: "http",
				url: server.url,
				headers: this.#toNameValueMap(server.headers),
			};
		}
		if (server.type === "sse") {
			return {
				type: "sse",
				url: server.url,
				headers: this.#toNameValueMap(server.headers),
			};
		}
		// The experimental ACP-channel transport (`type: "acp"`) is not advertised in
		// `mcpCapabilities`, so a spec-compliant client never sends it; reject defensively.
		throw new Error(`Unsupported MCP server transport: ${server.type}`);
	}

	#toNameValueMap(values: Array<{ name: string; value: string }>): { [name: string]: string } {
		const mapped: { [name: string]: string } = {};
		for (const value of values) {
			mapped[value.name] = value.value;
		}
		return mapped;
	}

	/**
	 * Closes `record`, once: a close of it already in flight (a session/close, a cancel whose cleanup timed out, or
	 * this agent's dispose) is the one this answers with. The dispose passes its teardown and its prompt abort reason.
	 */
	#closeManagedSession(
		sessionId: string,
		record: ManagedSessionRecord,
		teardown?: { reason?: postmortem.Reason },
		abortReason?: string,
	): Promise<void> {
		const inFlight = this.#closingSessions.get(sessionId);
		if (inFlight?.record === record) return inFlight.close;
		const close = (async () => {
			record.closedError ??= RequestError.resourceNotFound(sessionId);
			this.#sessions.delete(sessionId);
			// A client that asks for the close names the session, so what the store did goes out now. No client asks for
			// the dispose's close (it passes its teardown): it tells only a session whose open the client got an answer to,
			// since a session the client does not know yet is told nothing.
			if (!teardown || record.answered) this.#openPersistence(record);
			this.#asides.endAllOf(record);
			await this.#cancelPromptForClose(record, abortReason);
			await this.#disposeSessionRecord(record, teardown);
			// The close's answer follows what the store did during the close: a client that reads it as the end knows
			// whether the last entries were stored. The dispose does not wait for a client that left.
			const delivered = record.persistenceDelivery?.catch(() => {});
			await (teardown ? Promise.race([delivered, this.#connection.closed]) : delivered);
		})();
		this.#closingSessions.set(sessionId, { record, close });
		const settled = () => {
			if (this.#closingSessions.get(sessionId)?.close === close) this.#closingSessions.delete(sessionId);
		};
		void close.then(settled, settled);
		return close;
	}

	async #cancelPromptForClose(record: ManagedSessionRecord, reason: string = USER_INTERRUPT_LABEL): Promise<void> {
		const promptTurn = record.promptTurn;
		if (!isPromptTurnInFlight(promptTurn)) {
			return;
		}
		const cleanup = promptTurn.cleanup ?? this.#beginCancelCleanup(record, promptTurn, reason);
		try {
			await cleanup;
		} catch (error) {
			logger.warn("Failed to abort ACP prompt during session close", { error });
		}
	}

	/**
	 * Ends a session of this connection. Without `teardown` (a `session/close`, a session that failed to open) the
	 * server goes on serving its other sessions, so the session is closed ({@link closeSession}): only its own agents
	 * end, and the global agent lifecycle and the process-wide model clients stay. The connection's teardown passes its
	 * reason, and disposes each session as the process exit; so does a session that ends once that teardown has begun.
	 */
	async #disposeSessionRecord(record: ManagedSessionRecord, teardown?: { reason?: postmortem.Reason }): Promise<void> {
		// The disposal can still name a Bash result it could not save, or a write its journal failed: the lifetime
		// subscription and the journal's failure observers stay until it settles, and the close answers after what
		// they sent reached the client. Every other lifetime event stops here.
		record.disposing = true;
		record.commandMetadataUnsubscribe?.();
		// Of the updates held for the bootstrap guard, only the store's state stays held: a session/close or a cancel
		// that joins this close names the session and sends it (see #activateLifetimeUpdates). The others are dropped.
		record.pendingLifetimeNotifications = record.pendingLifetimeNotifications?.filter(
			notification => notification.method === "_omp/session/persistence",
		);
		if (record.mcpManager) {
			const previous = record.mcpManager;
			record.mcpManager = undefined;
			record.session.setHostMcpManager(undefined);
			try {
				await previous.disconnectAll();
			} catch (error) {
				logger.warn("Failed to disconnect ACP MCP servers", { error });
			}
		}
		try {
			await this.#endSession(record.session, teardown);
		} catch (error) {
			logger.warn("Failed to dispose ACP session", { error });
		} finally {
			record.lifetimeUnsubscribe?.();
			record.persistenceErrorUnsubscribe?.();
			record.persistenceNoticeUnsubscribe?.();
			// Held until the session ended: its close stores the last entries, or the store refuses them.
			record.persistenceUnsubscribe?.();
			record.persistenceUnsubscribe = undefined;
			// What is still held was never sent: delivery to the client never opened, and nothing opens it now.
			for (const text of record.pendingSessionNotices?.splice(0) ?? []) this.#writeUndeliverableNotice(text);
			await Promise.all(record.noticeDeliveries.keys());
		}
	}

	/**
	 * Ends a session that has no record (one still opening, the connection's initial session), as
	 * {@link #disposeSessionRecord} does.
	 */
	async #disposeStandaloneSession(session: AgentSession, teardown?: { reason?: postmortem.Reason }): Promise<void> {
		try {
			await this.#endSession(session, teardown);
		} catch (error) {
			logger.warn("Failed to dispose ACP session", { error });
		}
	}

	#endSession(session: AgentSession, teardown: { reason?: postmortem.Reason } | undefined): Promise<void> {
		// A close or failed open that ends once the teardown began ends as the exit: the teardown runs the process
		// exit's teardown only after the closes it found running, and this close would make it due again.
		if (teardown || this.#disposePromise) return session.dispose(teardown);
		return this.#trackClose(closeSession(session));
	}

	/**
	 * Dispose every session owned by this ACP connection and await persisted teardown. The connection's end is the
	 * process exit: once the closes still running settle, it runs the process exit's teardown if no session's dispose
	 * did, as when the last session was closed before it ({@link runProcessExitTeardown}).
	 */
	async dispose(reason?: postmortem.Reason): Promise<void> {
		if (this.#disposePromise) {
			await this.#disposePromise;
			return;
		}

		this.#disposePromise = (async () => {
			const abortReason = cutsTurnOff(reason) ? INTERRUPTED_TURN_ERROR : USER_INTERRUPT_LABEL;
			// Each session closes through the same per-session close as a session/close: a close or a cancel of it that
			// arrives during this teardown waits for that close and answers as it does. (Each close takes its session
			// out of the map, so the map is copied first.)
			const closes = [...this.#sessions].map(([sessionId, record]) =>
				this.#closeManagedSession(sessionId, record, { reason }, abortReason).catch((error: unknown) => {
					logger.warn("Failed to clean up ACP session", { acpSessionId: sessionId, error });
				}),
			);
			this.#sessions.clear();
			// Every close already in flight is part of this teardown too (one per session id: see #closingSessions),
			// and so is one that starts while it waits. A session a request opens from now on is refused (see
			// #registerPreparedSession).
			while (this.#closingSessions.size > 0) {
				await Promise.all(Array.from(this.#closingSessions.values(), ({ close }) => close.catch(() => undefined)));
			}
			await Promise.all(closes);

			const initialSession = this.#initialSession;
			this.#initialSession = undefined;
			if (initialSession) {
				await this.#disposeStandaloneSession(initialSession, { reason });
			}
			// A close still running, or a factory call that may close the session it makes, leaves the process-wide
			// state up once it settles, also after a session's exit dispose above tore it down.
			while (this.#closesInFlight.size > 0) await Promise.allSettled(this.#closesInFlight);
			try {
				await runProcessExitTeardown();
			} catch (error) {
				logger.warn("Failed to tear down ACP process state", { error });
			}
		})();

		await this.#disposePromise;
	}

	/**
	 * Names on standard error what a session of this agent has not stored or told yet: each Bash result it has not
	 * stored (see `AgentSession.unstoredBashCommands`), and each notice the client has not taken (one still held for
	 * the bootstrap guard, or still in a send the client does not read). It reads the sessions still open, the ones
	 * still opening (see {@link #preparingRecords}), and the ones a close or the dispose is ending. For the process's
	 * teardown (see `runAcpMode`), shortly before its deadline ends the dispose: an exit drops what is not stored, and
	 * the client can no longer be told.
	 */
	reportUnstoredResults(): void {
		const records = new Set([...this.#sessions.values(), ...this.#preparingRecords]);
		for (const { record } of this.#closingSessions.values()) records.add(record);
		for (const record of records) {
			for (const text of record.pendingSessionNotices?.splice(0) ?? []) this.#writeUndeliverableNotice(text);
			for (const notice of record.noticeDeliveries.values()) {
				if (notice.written) continue;
				notice.written = true;
				this.#writeUndeliverableNotice(notice.text);
			}
			for (const command of record.session.unstoredBashCommands) {
				this.#writeUndeliverableNotice(
					`Warning: ACP is shutting down, and the Bash result of \`${command}\` is not saved to session ${record.protocolSessionId} yet: an exit before the close saves it loses it.`,
				);
			}
		}
	}
}
