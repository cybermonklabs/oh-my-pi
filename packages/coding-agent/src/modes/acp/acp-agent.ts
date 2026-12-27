import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AgentBusyError, type AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { stripRawHttpRequestDiagnostics } from "@oh-my-pi/pi-ai/utils/http-inspector";
import { getAgentDir, getBlobsDir, isEnoent, logger, type postmortem, toError, VERSION } from "@oh-my-pi/pi-utils";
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
import { disableProvider, enableProvider } from "../../capability";
import { Settings } from "../../config/settings";
import { clearPluginRootsAndCaches, resolveActiveProjectRegistryPath } from "../../discovery/helpers";
import {
	type ExtensionUIContext,
	type ExtensionUIDialogOptions,
	getExtensionUISelectOptionLabel,
	timedOutAskDialogResult,
} from "../../extensibility/extensions";
import { runExtensionCompact } from "../../extensibility/extensions/compact-handler";
import { getSessionSlashCommands } from "../../extensibility/extensions/get-commands-handler";
import { parseSkillInvocation } from "../../extensibility/skills";
import { PYTHON_KERNEL_CANCEL_BUDGET_MS } from "../../eval/py/kernel";
import { MCPManager } from "../../mcp/manager";
import { reconnectMcpManagerServer } from "../../mcp/oauth-reauth";
import type { MCPServerConfig } from "../../mcp/types";
import { loadAllExtensions } from "../../modes/components/extensions/state-manager";
import { theme } from "@oh-my-pi/pi-tui/theme";
import { normalizePlanTitle, type PlanApprovalDetails, resolveApprovedPlan } from "../../plan-mode/approved-plan";
import { autosaveApprovedPlan } from "../../plan-mode/plan-autosave";
import { type AgentSession, type AgentSessionEvent, SessionModelUnavailableError } from "../../session/agent-session";
import { ASYNC_RESULT_MESSAGE_TYPE } from "../../session/async-job-delivery";
import { BlobStore, resolveImageDataSync } from "../../session/blob-store";
import { isSilentAbort, SKILL_PROMPT_MESSAGE_TYPE, USER_INTERRUPT_LABEL } from "../../session/messages";
import type { UsageStatistics } from "../../session/session-entries";
import { findSessionFiles, type SessionInfo as StoredSessionInfo } from "../../session/session-listing";
import { readSessionHeaderId } from "../../session/session-loader";
import { CANONICAL_SESSION_ID_RE } from "../../session/session-id-format";
import { SessionManager } from "../../session/session-manager";
import { executeAcpBuiltinSlashCommand } from "../../slash-commands/acp-builtins";
import { buildAvailableSlashCommands, toAcpAvailableCommands } from "../../slash-commands/available-commands";
import { DEFAULT_STT_MODEL_KEY, STT_MODELS } from "../../stt/models";
import { refreshAgentDiscovery } from "../../task";
import { AUTO_THINKING, parseConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import {
	choiceValue,
	defaultFormData,
	fieldQuestions,
	type HtmlFormData,
	type HtmlFormValue,
	isArrayChoice,
	OTHER_LABEL,
	textValue,
} from "@oh-my-pi/pi-tui/html-form/data";
import { type ChoiceField, type HtmlForm, parseHtmlForm, spansText } from "@oh-my-pi/pi-tui/html-form/parse";
import { resolvePlanFilePath } from "../../plan-mode/plan-files";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import {
	DEFAULT_TTS_SPEED,
	DEFAULT_TTS_VOICE,
	TTS_LOCAL_MODELS,
	TTS_LOCAL_VOICE_OPTIONS,
	TTS_SPEED_MAX,
	TTS_SPEED_MIN,
	TTS_SPEED_OPTIONS,
} from "../../tts/models";
import { canonicalizeMessage } from "@oh-my-pi/pi-tui/chat/thinking-display";
import { createAcpClientBridge } from "./acp-client-bridge";
import type { AcpSessionRequest } from "./acp-mode";
import {
	boundSessionUpdate,
	extractAssistantMessageText,
	headOf,
	mapAgentSessionEventToAcpSessionUpdates,
	normalizeReplayToolArguments,
} from "./acp-event-mapper";
import { ACP_TERMINAL_AUTH_FLAG } from "./terminal-auth";

import { cfgDisabledExtensions, cfgExtensions } from "../../extensibility/settings";
import { cfgPlanEnabled } from "../../plan-mode/settings";

const ACP_DEFAULT_MODE_ID = "default";
const ACP_PLAN_MODE_ID = "plan";
const DEFAULT_PLAN_FILE_URL = "local://PLAN.md";
const APPROVE_OPTION = "Approve and execute";
const REFINE_OPTION = "Refine plan";
/** Title of the free-text property each `askDialog` question gets beside its options. */
const OTHER_OPTION = "Other (type your own)";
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
 * What the client asked for in `initialize` under `clientCapabilities._meta.omp`, as granted. With
 * neither flag the agent behaves as it does for any ACP client.
 */
type OmpCapabilities = {
	/** Send `_omp/turn/start` and `_omp/turn/end`, and the typed error of a turn that failed. */
	turnReports: boolean;
	/** Run the turns the agent starts itself, and send their session updates. */
	agentTurns: boolean;
};

/**
 * Grant the `_meta.omp` flags a client asked for. `agentTurns` needs `turnReports`: ACP has no update
 * that says a turn began without a prompt, so the client could not tell such a turn is running.
 */
function negotiateOmpCapabilities(requested: unknown): OmpCapabilities {
	const flags = typeof requested === "object" && requested !== null ? requested : {};
	const turnReports = "turnReports" in flags && flags.turnReports === true;
	const agentTurns = "agentTurns" in flags && flags.agentTurns === true;
	if (agentTurns && !turnReports) {
		throw RequestError.invalidParams(
			{ capability: "_meta.omp.agentTurns" },
			"_meta.omp.agentTurns requires _meta.omp.turnReports",
		);
	}
	return { turnReports, agentTurns };
}

/** `_meta.omp.model` of a load or a resume: the `provider/id` to reopen under, in place of the saved model. */
function requestedModelId(meta: LoadSessionRequest["_meta"]): string | undefined {
	const omp = meta?.omp;
	const model = typeof omp === "object" && omp !== null && "model" in omp ? omp.model : undefined;
	if (model === undefined || model === null) return undefined;
	if (typeof model !== "string") {
		throw RequestError.invalidParams({ param: "_meta.omp.model" }, "_meta.omp.model must be a provider/id string");
	}
	return model;
}

/**
 * The answer for a stored session that did not open. Only a file that cannot be read makes it unreadable: a
 * client gives such a session up. One whose saved model is gone is whole, and opens under `_meta.omp.model`.
 */
async function reopenRefusal(sessionId: string, file: string, error: unknown): Promise<RequestError> {
	const { message } = toError(error);
	if (error instanceof SessionModelUnavailableError) {
		return RequestError.internalError(
			{ uri: sessionId, reason: "model_unavailable", model: error.selector },
			`${message}; name another one in _meta.omp.model`,
		);
	}
	const damage = await sessionFileDamage(file);
	return damage
		? sessionUnreadable(sessionId, damage)
		: RequestError.internalError({ uri: sessionId }, `session ${sessionId} did not open: ${message}`);
}

/** The most characters of an error text in a turn report: a provider can answer with megabytes. */
const TURN_ERROR_MESSAGE_LIMIT = 8 * 1024;

function turnErrorMessage(text: string): string {
	return text.length > TURN_ERROR_MESSAGE_LIMIT ? `${headOf(text, TURN_ERROR_MESSAGE_LIMIT)}…` : text;
}

/** The refusal of a new session under an ID that a session of this machine already has. */
function sessionExists(sessionId: string): RequestError {
	return RequestError.invalidParams(
		{ uri: sessionId, reason: "session_exists" },
		`session ${sessionId} exists; open it with session/resume or session/load`,
	);
}

/** `_meta.omp.sessionId` of `session/new`: the ID the client chose for the session. */
function requestedSessionId(meta: NewSessionRequest["_meta"]): string | undefined {
	const omp = meta?.omp;
	const sessionId = typeof omp === "object" && omp !== null && "sessionId" in omp ? omp.sessionId : undefined;
	if (sessionId === undefined) return undefined;
	if (typeof sessionId !== "string" || !CANONICAL_SESSION_ID_RE.test(sessionId)) {
		throw RequestError.invalidParams(
			{ param: "_meta.omp.sessionId" },
			"_meta.omp.sessionId must be a lowercase UUID",
		);
	}
	return sessionId;
}

/** The answer for a session the agent does not hold: not open, or, to a request that opens a stored one, not stored. */
function unknownSession(sessionId: string): RequestError {
	return RequestError.resourceNotFound(sessionId, { reason: "unknown_session" });
}

/**
 * The answer for a session that is stored but does not open. Its ID is taken, so it must not read as a
 * session the agent does not hold (`unknown_session`), which a client may answer with a new one.
 */
function sessionUnreadable(sessionId: string, cause: string): RequestError {
	return RequestError.internalError(
		{ uri: sessionId, reason: "session_unreadable" },
		`session ${sessionId} is stored but cannot be opened: ${cause}`,
	);
}

/**
 * Why the session listing leaves out the file named after `sessionId`: it skips a file whose header it
 * cannot read. Undefined when there is no such file, or when its header names another session.
 */
async function storedSessionDamage(sessionId: string): Promise<string | undefined> {
	const file = (await findSessionFiles(sessionId)).find(candidate => candidate.endsWith(`_${sessionId}.jsonl`));
	return file ? await sessionFileDamage(file) : undefined;
}

/** Why the session in `file` cannot be read; undefined when its header is whole. */
async function sessionFileDamage(file: string): Promise<string | undefined> {
	try {
		if ((await readSessionHeaderId(file)) !== undefined) return undefined;
	} catch (error) {
		return `${file}: ${toError(error).message}`;
	}
	return `${file}: the session header is missing or malformed`;
}

type AgentEndEvent = Extract<AgentSessionEvent, { type: "agent_end" }>;

/** Why a turn did not end cleanly: `_omp/turn/end.error`, and `_meta.omp.error` of the prompt answer. */
type TurnError = {
	kind: "provider" | "refusal" | "aborted" | "length" | "internal";
	message: string;
	/** HTTP status the provider answered with. */
	status?: number;
	provider?: string;
	model?: string;
	/** The same request may succeed later. */
	retryable?: boolean;
};

type TurnCause = "prompt" | "message" | "asyncJob" | "sessionStop" | "wake";

/** A model that answered in a turn, and how many of the turn's replies it gave. */
type TurnModelCalls = { provider: string; id: string; calls: number };

/** A turn as the client is told of it, from its `_omp/turn/start` to its `_omp/turn/end`. */
type TurnReport = {
	readonly id: string;
	readonly origin: "client" | "agent";
	readonly startedAt: number;
	startSent: boolean;
	/** The latest `agent_start` has no `agent_end` yet. */
	running: boolean;
	/** The promise of the agent turn's run, which tells it from a later one. */
	run: Promise<void> | undefined;
	/** The latest run's end; a prompt can span several runs. */
	lastEnd: AgentEndEvent | undefined;
	/** Calls per model over the whole turn, keyed `provider/id`. */
	readonly models: Map<string, TurnModelCalls>;
	/** The model of the turn's last reply that was not an error: the one that answered. */
	answeredBy: { provider: string; id: string } | undefined;
	/** See {@link PromptTurnState.errorTextDelivery}. */
	errorTextDelivery: Promise<boolean> | undefined;
};

function createTurnReport(origin: TurnReport["origin"]): TurnReport {
	return {
		id: crypto.randomUUID(),
		origin,
		startedAt: Date.now(),
		startSent: false,
		running: false,
		run: undefined,
		lastEnd: undefined,
		models: new Map(),
		answeredBy: undefined,
		errorTextDelivery: undefined,
	};
}

/**
 * Count one reply towards its turn. A reply that names no model, or that ended in an error, is no call
 * of a model: none answered.
 */
function countTurnReply(turn: TurnReport, message: AssistantMessage): void {
	const { provider, model } = message;
	if (!provider || !model || message.stopReason === "error") return;
	const seen = turn.models.get(`${provider}/${model}`);
	if (seen) seen.calls += 1;
	else turn.models.set(`${provider}/${model}`, { provider, id: model, calls: 1 });
	turn.answeredBy = { provider, id: model };
}

/** What started an agent run, read from the message it opens with; undefined when that does not say. */
function agentTurnCause(event: AgentSessionEvent): TurnCause | undefined {
	if (event.type !== "message_start") return undefined;
	const { message } = event;
	if (message.role === "user") return "message";
	if (message.role !== "custom") return undefined;
	switch (message.customType) {
		case ASYNC_RESULT_MESSAGE_TYPE:
			return "asyncJob";
		case "session-stop-continuation":
			return "sessionStop";
		case "irc:incoming":
			return "wake";
		default:
			return "message";
	}
}

function lastAssistantMessage(event: AgentEndEvent | undefined): AssistantMessage | undefined {
	return event?.messages.findLast(message => message.role === "assistant");
}

type PromptTurnState = {
	/** Opened by the prompt's first run when the client reads turn reports; a local command has none. */
	report: TurnReport | undefined;
	abortController: AbortController;
	cancelRequested: boolean;
	settled: boolean;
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
	usageBaseline: UsageStatistics;
	resolve: (value: PromptResponse) => void;
	reject: (reason?: unknown) => void;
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

/** The answer to `_omp/session/compact`: `ok` only when the conversation was shortened. */
type CompactAnswer = {
	ok: boolean;
	/** Context tokens before and after the request; absent when the session's model has no known window. */
	tokensBefore?: number;
	tokensAfter?: number;
	/** The conversation is too short, or was only just compacted. */
	skipped?: boolean;
	error?: { reason: "session_busy" | "cancelled" | "nothing_to_compact" | "failed"; message: string };
};

type AcpCompactionNotification = {
	method: "_omp/compaction/start" | "_omp/compaction/end";
	params: Record<string, unknown>;
};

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
	promptTurn: PromptTurnState | undefined;
	/** The open turn that no client prompt waits for; its events are not the prompt's. */
	agentTurn: TurnReport | undefined;
	/**
	 * Turn events that must wait their turn on the wire: until the client knows the session, and while
	 * an agent turn's closing updates are being delivered. Undefined when events go out as they come.
	 */
	heldTurnEvents: Array<() => void> | undefined;
	promptQueue: PromptQueueState;
	// Cancellation carriers for client prompts accepted on the wire whose
	// turn slot does not exist yet (queued behind another prompt or still
	// inside the dispatch window). Marked by cancel(); consumed at slot
	// creation so a stop never leaves a prompt streaming behind the client's back.
	pendingPromptDispatches: Array<PromptDispatchCancellation>;
	/** The client's compaction or hand-off is running; no turn owns it, so a cancel looks for it here. */
	shortening: boolean;
	liveMessageId: string | undefined;
	liveMessageProgress: { textEmitted: boolean; thoughtEmitted: boolean } | undefined;
	toolArgsById: Map<string, unknown>;
	extensionsConfigured: boolean;
	// Capture at registration, independently of prompt turns. Delivery opens
	// after the bootstrap guard or a client prompt proves the session is known.
	lifetimeUnsubscribe: (() => void) | undefined;
	commandMetadataUnsubscribe: (() => void) | undefined;
	lifetimeUpdatesReady: boolean;
	pendingCompactionNotifications: AcpCompactionNotification[] | undefined;
	closedError: RequestError | undefined;
	promptEventHandlers: Set<Promise<void>>;
	extensionUserMessageTasks: Set<Promise<void>>;
};

type ReplayableMessage = {
	role: string;
	content?: unknown;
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

type CreateAcpSession = (cwd: string, options?: AcpSessionRequest) => Promise<AgentSession | AcpSessionHandle>;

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
 */
async function elicitFormFromAcpClient(
	connection: AgentSideConnection,
	sessionId: string,
	method: string,
	message: string,
	properties: Record<string, ElicitationPropertySchema>,
	required: string[] | undefined,
	dialogOptions: ExtensionUIDialogOptions | undefined,
): Promise<Record<string, ElicitationContentValue> | undefined> {
	const signal = dialogOptions?.signal;
	if (signal?.aborted) {
		return undefined;
	}
	const { promise, resolve } = Promise.withResolvers<CreateElicitationResponse | undefined>();
	let settled = false;
	let timeoutId: NodeJS.Timeout | undefined;
	const finish = (value: CreateElicitationResponse | undefined) => {
		if (settled) return;
		settled = true;
		clearTimeout(timeoutId);
		signal?.removeEventListener("abort", onAbort);
		resolve(value);
	};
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
			finish(undefined);
		});
	const response = await promise;
	if (!isAcceptedElicitation(response) || !response.content) {
		return undefined;
	}
	return response.content;
}

async function elicitFromAcpClient(
	connection: AgentSideConnection,
	sessionId: string,
	method: "select" | "confirm" | "input" | "editor",
	message: string,
	property: ElicitationPropertySchema,
	dialogOptions: ExtensionUIDialogOptions | undefined,
): Promise<ElicitationContentValue | undefined> {
	const content = await elicitFormFromAcpClient(
		connection,
		sessionId,
		method,
		message,
		{ value: property },
		["value"],
		dialogOptions,
	);
	return content?.value;
}

/**
 * The elicitation message for an HTML form: its section titles and context
 * blocks (paragraphs, lists, preformatted text, tables) as plain text, the
 * fields themselves being schema properties.
 */
function formElicitationMessage(form: HtmlForm): string {
	const parts: string[] = [];
	for (const section of form.sections) {
		const title = spansText(section.title).trim();
		if (title) parts.push(title);
		for (const block of section.blocks) {
			if (block.kind === "text") parts.push(spansText(block.spans));
			else if (block.kind === "pre") parts.push(block.text);
			else if (block.kind === "list") {
				parts.push(
					block.items
						.map((item, index) => `${block.ordered ? `${index + 1}.` : "-"} ${spansText(item)}`)
						.join("\n"),
				);
			} else if (block.kind === "table") {
				parts.push(block.rows.map(cells => cells.map(cell => spansText(cell)).join(" | ")).join("\n"));
			}
		}
	}
	return parts.filter(part => part.trim()).join("\n\n") || "Fill in the form";
}

/**
 * Property holding each "Other" choice field's free-text answer:
 * `<name>_other`, with more underscores while another control already uses it.
 */
function otherProperties(form: HtmlForm): Map<ChoiceField, string> {
	const taken = new Set([...form.fields.map(field => field.name), ...form.hidden.map(([name]) => name)]);
	const properties = new Map<ChoiceField, string>();
	for (const field of form.fields) {
		if (field.kind !== "choice" || !field.other || !field.name) continue;
		let property = `${field.name}_other`;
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
 * text are the properties' defaults.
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
				properties[`${key}__other`] = { type: "string", title: OTHER_OPTION };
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
			if (!content) return undefined;

			return {
				kind: "submit",
				results: questions.map((question, index) => {
					const key = `q${index}`;
					const otherKey = `${key}__other`;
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
		formDialog: async (html, dialogOptions) => {
			if (!supportsForm) return undefined;
			const form = parseHtmlForm(html);
			const { properties, required } = formElicitationSchema(form);
			let timedOut = false;
			const content = await elicitFormFromAcpClient(
				connection,
				getSessionId(),
				"formDialog",
				formElicitationMessage(form),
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
			if (!content) return undefined;
			return { data: formDataFromElicitation(form, content) };
		},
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
		setEditorComponent: () => {},
		getEditorComponent: () => undefined,
		get theme() {
			return theme;
		},
		getAllThemes: async () => [],
		getTheme: async () => undefined,
		setTheme: async () => ({ success: false, error: "Theme changes are unavailable in ACP mode" }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};
}

export class AcpAgent implements Agent {
	#connection: AgentSideConnection;
	#initialSession: AgentSession | undefined;
	#createSession: CreateAcpSession;
	#sessions = new Map<string, ManagedSessionRecord>();
	/** Serializes writes of the handle map ({@link readAcpSessionHandles}). */
	#handleWrites: Promise<void> = Promise.resolve();
	#disposePromise: Promise<void> | undefined;
	#cleanupRegistered = false;
	#clientCapabilities: ClientCapabilities | undefined;
	#ompCapabilities: OmpCapabilities = { turnReports: false, agentTurns: false };
	/** IDs that a `session/new` in progress is opening: they are not stored yet. */
	readonly #sessionIdsBeingOpened = new Set<string>();
	#cancelCleanupTimeoutMs = ACP_CANCEL_CLEANUP_TIMEOUT_MS;
	#blobs = new BlobStore(getBlobsDir());

	constructor(connection: AgentSideConnection, createSession: CreateAcpSession, initialSession?: AgentSession) {
		this.#connection = connection;
		this.#initialSession = initialSession;
		this.#createSession = createSession;
	}

	setCancelCleanupTimeoutForTesting(timeoutMs: number): void {
		this.#cancelCleanupTimeoutMs = Math.max(1, timeoutMs);
	}

	async initialize(params: InitializeRequest): Promise<InitializeResponse> {
		this.#registerConnectionCleanup();
		const requestedOmp = params.clientCapabilities?._meta?.omp;
		this.#ompCapabilities = negotiateOmpCapabilities(requestedOmp);
		this.#clientCapabilities = params.clientCapabilities;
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
				loadSession: true,
				mcpCapabilities: {
					http: true,
					sse: true,
				},
				promptCapabilities: {
					embeddedContext: true,
					image: true,
				},
				sessionCapabilities: {
					list: {},
					fork: {},
					resume: {},
					close: {},
				},
			},
			// Top-level `_meta` (sibling of `agentCapabilities`) is where
			// claude-agent-acp and codex-acp advertise steering; clients such as
			// agent-shell gate `_session/steering` on it.
			_meta: {
				steering: { supported: true },
				...(requestedOmp === undefined ? {} : { omp: this.#ompCapabilities }),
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
		const sessionId = requestedSessionId(params._meta);
		const record = await this.#createNewSessionRecord(params.cwd, params.mcpServers, sessionId);
		const response: NewSessionResponse = {
			sessionId: record.protocolSessionId,
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record.protocolSessionId);
		return response;
	}

	async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
		this.#assertAbsoluteCwd(params.cwd);
		const record = await this.#reopenSession(params);
		await this.#replaySessionHistory(record);
		const response: LoadSessionResponse = {
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record.protocolSessionId);
		return response;
	}

	async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
		if (params.cwd) {
			this.#assertAbsoluteCwd(params.cwd);
		}
		for (const record of this.#sessions.values()) {
			await record.session.sessionManager.flush();
		}
		const sessions = await this.#listStoredSessions(params.cwd ?? undefined);
		const offset = this.#parseCursor(params.cursor ?? undefined);
		const paged = sessions.slice(offset, offset + SESSION_PAGE_SIZE);
		const nextOffset = offset + paged.length;
		return {
			sessions: paged.map(session => this.#toSessionInfo(session)),
			nextCursor: nextOffset < sessions.length ? String(nextOffset) : undefined,
		};
	}

	async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
		this.#assertAbsoluteCwd(params.cwd);
		const record = await this.#reopenSession(params);
		const response: ResumeSessionResponse = {
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record.protocolSessionId);
		return response;
	}

	async unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
		this.#assertAbsoluteCwd(params.cwd);
		const record = await this.#forkManagedSession(params);
		const response: ForkSessionResponse = {
			sessionId: record.protocolSessionId,
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record.protocolSessionId);
		return response;
	}

	async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
		const record = this.#sessions.get(params.sessionId);
		if (!record) {
			return {};
		}
		await this.#closeManagedSession(params.sessionId, record);
		return {};
	}

	async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
		const record = this.#getSessionRecord(params.sessionId);
		this.#applyModeChange(record, params.modeId);
		await this.#sendUpdate({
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
				this.#applyModeChange(record, params.value);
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
			await this.#sendUpdate({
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
		if (activeTurn && !activeTurn.settled && record.session.isStreaming) {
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
				const previousTurn = record.promptTurn;
				if (previousTurn) {
					// Wait for any prompt that's still settling or whose cancel cleanup is
					// still in flight. We deliberately swallow the prompt rejection (the
					// owning caller already received it) but let cleanup rejections
					// propagate — a timed-out cancel must fail this queued prompt instead
					// of letting it run on a session that is about to be closed.
					await previousTurn.promise.catch(() => undefined);
					await previousTurn.cleanup;
				}
				this.#throwIfRecordClosed(record);

				const converted = this.#convertPromptBlocks(params.prompt);
				const pendingPrompt = Promise.withResolvers<PromptResponse>();
				record.promptTurn = {
					report: undefined,
					abortController: new AbortController(),
					cancelRequested: false,
					settled: false,
					errorTextDelivery: undefined,
					cleanup: undefined,
					usageBaseline: this.#cloneUsageStatistics(record.session.sessionManager.getUsageStatistics()),
					resolve: pendingPrompt.resolve,
					reject: pendingPrompt.reject,
					promise: pendingPrompt.promise,
				};

				// Cancelled before the turn ever started (dispatch window or
				// queued behind a cancelled predecessor): settle the wire
				// response cancelled instead of starting a run the client
				// has already stopped.
				if (cancellation.cancelled) {
					const cleanup = this.#beginCancelCleanup(record, record.promptTurn);
					// The wire response already says cancelled, but the cleanup
					// barrier must still be observed: an abort that hangs past
					// the timeout closes the managed session here instead of
					// surfacing an unhandled rejection (mirrors cancel() and
					// the implicit-cancel guard above).
					cleanup.catch(async (error: unknown) => {
						logger.warn("ACP cancel cleanup timed out; closing session", {
							sessionId: record.protocolSessionId,
							error,
						});
						await this.#closeManagedSession(record.protocolSessionId, record);
					});
					return await pendingPrompt.promise;
				}

				// Autonomous turns stream without an owning promptTurn, so the implicit-cancel
				// guard above cannot fire and a client prompt lands on AgentSession's busy
				// guard. Type that failure for the wire instead of letting transport.ts wrap
				// it as a generic -32603 internal error.
				this.#runPromptOrCommand(record, converted.text, converted.images).catch((error: unknown) => {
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

				return await pendingPrompt.promise;
			});
		} finally {
			const index = record.pendingPromptDispatches.indexOf(cancellation);
			if (index >= 0) {
				record.pendingPromptDispatches.splice(index, 1);
			}
		}
	}

	async #queuePrompt(record: ManagedSessionRecord, run: () => Promise<PromptResponse>): Promise<PromptResponse> {
		const nextQueue = Promise.withResolvers<void>();
		const releaseQueue = nextQueue.resolve;
		const previousQueue = record.promptQueue;
		record.promptQueue = {
			promise: nextQueue.promise,
			release: releaseQueue,
		};
		await previousQueue.promise;
		this.#throwIfRecordClosed(record);
		try {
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
		const handling = this.#handlePromptEvent(record, event).catch((error: unknown) => {
			logger.warn("ACP prompt event handler failed", { error });
		});
		record.promptEventHandlers.add(handling);
		void handling.finally(() => {
			record.promptEventHandlers.delete(handling);
		});
	}

	/**
	 * Give a session event to the turn it belongs to: the open agent turn until its run ends, else the
	 * client's prompt. An `agent_start` that neither owns opens an agent turn.
	 */
	#routeTurnEvent(record: ManagedSessionRecord, event: AgentSessionEvent): void {
		if (event.type === "agent_start" && !record.agentTurn && this.#startsAgentTurn(record)) {
			record.agentTurn = createTurnReport("agent");
		}
		const turn = record.agentTurn;
		if (turn && event.type === "agent_start") turn.run = record.session.agent.waitForIdle();
		if (!turn) {
			if (record.promptTurn) this.#inTurnOrder(record, () => this.#trackPromptEvent(record, event));
			return;
		}
		if (event.type === "agent_end") {
			record.agentTurn = undefined;
			const endedAt = Date.now();
			this.#inTurnOrder(record, () => {
				this.#noteTurnEvent(record, turn, event);
				// Closing takes several sends: the next turn's events wait until the end is on the wire.
				record.heldTurnEvents = [];
				const closing = this.#closeAgentTurn(record, turn, event, endedAt);
				this.#trackLifetimeDelivery(
					record,
					"_omp/turn/end",
					closing.finally(() => this.#releaseTurnEvents(record)),
				);
			});
			return;
		}
		this.#inTurnOrder(record, () => {
			this.#noteTurnEvent(record, turn, event);
			if (this.#ompCapabilities.agentTurns) {
				this.#trackLifetimeDelivery(record, event.type, this.#deliverTurnEvent(record, turn, event));
			}
		});
	}

	#startsAgentTurn(record: ManagedSessionRecord): boolean {
		if (!this.#ompCapabilities.turnReports) return false;
		const { promptTurn } = record;
		if (!promptTurn) return true;
		// A cancelled prompt keeps its slot while the abort unwinds. Its own run can still open in that
		// window, already aborted; any other run there is new, such as a queued message the abort resumes.
		return promptTurn.cancelRequested && !record.session.isAborting;
	}

	#inTurnOrder(record: ManagedSessionRecord, handle: () => void): void {
		if (record.heldTurnEvents) record.heldTurnEvents.push(handle);
		else handle();
	}

	#releaseTurnEvents(record: ManagedSessionRecord): void {
		const held = record.heldTurnEvents;
		record.heldTurnEvents = undefined;
		// A released turn end holds the events behind it again.
		for (const handle of held ?? []) this.#inTurnOrder(record, handle);
	}

	/** Follow a run through `turn`, and report the turn's start with the first run that belongs to it. */
	#noteTurnEvent(record: ManagedSessionRecord, turn: TurnReport, event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
				turn.running = true;
				// An agent turn's start waits for the message that says what caused it, which every run
				// opens with before it produces output.
				if (turn.origin === "client") this.#sendTurnStart(record, turn, "prompt");
				break;
			case "message_start":
			case "tool_execution_start":
				this.#sendTurnStart(record, turn, agentTurnCause(event));
				break;
			case "message_end":
				// Counted as each reply ends: a turn can span several runs, and an `agent_end` holds only its own.
				if (event.message.role === "assistant") countTurnReply(turn, event.message);
				break;
			case "agent_end":
				turn.running = false;
				turn.lastEnd = event;
				this.#sendTurnStart(record, turn, undefined);
				break;
		}
	}

	#sendTurnStart(record: ManagedSessionRecord, turn: TurnReport, cause: TurnCause | undefined): void {
		if (turn.startSent) return;
		turn.startSent = true;
		const { model } = record.session;
		this.#trackLifetimeDelivery(
			record,
			"_omp/turn/start",
			this.#connection.extNotification("_omp/turn/start", {
				sessionId: record.protocolSessionId,
				turnId: turn.id,
				origin: turn.origin,
				startedAt: turn.startedAt,
				cause,
				model: model ? { provider: model.provider, id: model.id, name: model.name } : undefined,
			}),
		);
	}

	/**
	 * The end of a turn is a summary, never the run itself. A run's messages have no bound below the
	 * 64 MiB that `MAX_RPC_REASSEMBLED_BYTES` allows, which RPC reaches by splitting a frame into
	 * chunks; ACP has no such split, so a client reading one line would have to hold all of it,
	 * and a client that bounds its reader would lose the agent at the end of its longest turns. What
	 * a host needs of the run — which model answered, how many calls each model took, how it ended,
	 * and whether more work is owed — is small and fixed, and the whole conversation stays readable
	 * in the session file.
	 */
	#sendTurnEnd(
		record: ManagedSessionRecord,
		turn: TurnReport,
		outcome: { stopReason: PromptResponse["stopReason"]; error: TurnError | undefined; endedAt: number },
	): Promise<void> {
		const { lastEnd } = turn;
		const willContinue = lastEnd?.isTerminal === false;
		// Undefined members drop out of the JSON-RPC payload.
		return this.#connection.extNotification("_omp/turn/end", {
			sessionId: record.protocolSessionId,
			turnId: turn.id,
			origin: turn.origin,
			endedAt: outcome.endedAt,
			stopReason: outcome.stopReason,
			willContinue: willContinue || undefined,
			awaitingAsyncWork: (willContinue && lastEnd.awaitingAsyncWork) || undefined,
			error: outcome.error,
			answeredBy: turn.answeredBy,
			models: turn.models.size > 0 ? [...turn.models.values()] : undefined,
		});
	}

	/** Deliver what an agent turn still owes, then its end: the counterpart of a prompt's answer. */
	async #closeAgentTurn(
		record: ManagedSessionRecord,
		turn: TurnReport,
		event: AgentEndEvent,
		endedAt: number,
	): Promise<void> {
		try {
			if (this.#ompCapabilities.agentTurns) {
				await this.#flushMissedFinalAssistantText(record, event);
				await this.#flushUnreportedTurnError(record, turn, event);
				await this.#emitEndOfTurnUpdates(record);
			}
		} finally {
			record.liveMessageId = undefined;
			record.liveMessageProgress = undefined;
			const reply = lastAssistantMessage(event);
			const stopReason = this.#resolveStopReason(reply, false);
			await this.#sendTurnEnd(record, turn, { stopReason, error: this.#turnError(stopReason, reply), endedAt });
		}
	}

	/**
	 * End the open agent turn whose run is over but publishes no `agent_end`: a session change or a manual
	 * compaction detached it, or a client prompt took the session first and its own end replaces the
	 * unpublished one. A run that still streams publishes its own end, so its turn stays open.
	 *
	 * An extension can start another run while the session changes, when no event is published. That run gets
	 * its start here.
	 */
	#abandonAgentTurn(record: ManagedSessionRecord, reply?: AssistantMessage): void {
		const turn = record.agentTurn;
		if (!turn) return;
		const { agent } = record.session;
		const streams = agent.state.isStreaming;
		if (streams && agent.waitForIdle() === turn.run) return;
		record.agentTurn = undefined;
		const stopReason = reply ? this.#resolveStopReason(reply, false) : "cancelled";
		const error = this.#turnError(stopReason, reply);
		const endedAt = Date.now();
		this.#inTurnOrder(record, () => {
			this.#sendTurnStart(record, turn, undefined);
			this.#trackLifetimeDelivery(
				record,
				"_omp/turn/end",
				this.#sendTurnEnd(record, turn, { stopReason, error, endedAt }),
			);
		});
		if (streams) this.#routeTurnEvent(record, { type: "agent_start" });
	}

	/** Prompt options that end the agent turn a client prompt found unpublished when it took the session. */
	#promptAdmission(record: ManagedSessionRecord): { onPromptAdmitted?: () => void } {
		if (!this.#ompCapabilities.turnReports) return {};
		return {
			onPromptAdmitted: () => this.#abandonAgentTurn(record, record.session.getLastAssistantMessage()),
		};
	}

	async #waitForPromptEventHandlers(record: ManagedSessionRecord): Promise<void> {
		while (record.promptEventHandlers.size > 0) {
			await Promise.allSettled(Array.from(record.promptEventHandlers));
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

	async #runPromptOrCommand(record: ManagedSessionRecord, text: string, images: AgentImageContent[]): Promise<void> {
		const promptTurn = record.promptTurn;
		const skillResult = await this.#tryRunSkillCommand(record, text);
		if (skillResult || promptTurn?.cancelRequested) {
			return;
		}

		const builtinResult = await executeAcpBuiltinSlashCommand(text, {
			session: record.session,
			sessionManager: record.session.sessionManager,
			settings: record.session.settings,
			cwd: record.session.sessionManager.getCwd(),
			signal: promptTurn?.abortController.signal,
			output: output => this.#emitCommandOutput(record, output),
			refreshCommands: () => this.#emitAvailableCommandsUpdate(record),
			reloadPlugins: () => this.#reloadPluginState(record),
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
			keepTurnOpenUntilIdle: async () => {
				await record.session.waitForIdle();
				// `AgentSession.#emit()` does not await listeners, so the retried
				// turn's `agent_end` handler — which emits the trailing chunks and
				// end-of-turn updates — can still be in flight once the session is
				// idle. Drain the tracked handlers too, or the prompt response can
				// overtake its own updates. Same pairing as the `!agentInvoked`
				// path below.
				await this.#waitForPromptEventHandlers(record);
			},
			notifyTitleChanged: async () => {
				await this.#sendUpdate({
					sessionId: record.protocolSessionId,
					update: {
						sessionUpdate: "session_info_update",
						title: record.session.sessionName,
						updatedAt: new Date().toISOString(),
					},
				});
			},
			notifyConfigChanged: async options => {
				// Once lifetime delivery is ready, model/thinking events already
				// push the config update. Keep the pre-bootstrap explicit path.
				if (options?.handledBySessionEvent && record.lifetimeUpdatesReady) {
					await this.#waitForPromptEventHandlers(record);
					return;
				}
				await this.#pushConfigOptionUpdate(record);
			},
		});
		if (promptTurn?.cancelRequested) return;
		if (builtinResult !== false) {
			if ("prompt" in builtinResult) {
				const residualBaseline = new Set(record.extensionUserMessageTasks);
				const residualAgentInvoked = await record.session.prompt(builtinResult.prompt, {
					images,
					...this.#promptAdmission(record),
				});
				// A residual prompt can itself resolve locally (extension command,
				// custom-TS command, file prompt template). No agent turn means no
				// `agent_end`, so the prompt turn must be settled here — same pairing
				// as the plain-prompt `!agentInvoked` path below — or the ACP
				// `session/prompt` request never resolves (#9206).
				if (!residualAgentInvoked) {
					await this.#waitForExtensionUserMessages(record, residualBaseline);
					await this.#waitForPromptEventHandlers(record);
					this.#finishPrompt(record, { stopReason: "end_turn" });
				}
				return;
			}
			this.#finishPrompt(record, {
				stopReason: "end_turn",
				usage: this.#buildTurnUsage(
					promptTurn?.usageBaseline ??
						this.#cloneUsageStatistics(record.session.sessionManager.getUsageStatistics()),
					record.session.sessionManager.getUsageStatistics(),
				),
			});
			return;
		}

		const extensionPromptBaseline = new Set(record.extensionUserMessageTasks);
		const agentInvoked = await record.session.prompt(text, { images, ...this.#promptAdmission(record) });
		// Extension and custom-TS commands are handled locally inside session.prompt().
		// An ACP extension command can still call pi.sendUserMessage(), which starts
		// an async nested prompt through the extension runtime. Keep the ACP turn
		// subscribed until those scheduled prompts and their event handlers drain;
		// only then is `false` proof that the slash command was purely local.
		if (!agentInvoked) {
			await this.#waitForExtensionUserMessages(record, extensionPromptBaseline);
			await this.#waitForPromptEventHandlers(record);
			this.#finishPrompt(record, { stopReason: "end_turn" });
		}
	}

	async #tryRunSkillCommand(record: ManagedSessionRecord, text: string): Promise<boolean> {
		if (!record.session.skillsSettings?.enableSkillCommands) {
			return false;
		}
		const parsed = parseSkillInvocation(text);
		if (!parsed) {
			return false;
		}
		const skill = record.session.skills.find(candidate => candidate.name === parsed.name);
		if (!skill) {
			return false;
		}
		const built = await record.session.buildUserSkillPrompt(skill, parsed);
		await record.session.promptCustomMessage(
			{
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: built.message,
				display: true,
				details: built.details,
				attribution: "user",
			},
			// Steered into an agent turn, the prompt would have no run of its own to answer it: refuse it as
			// busy there, like any other prompt.
			{ ...(record.agentTurn ? {} : { streamingBehavior: "steer" }), ...this.#promptAdmission(record) },
		);
		return true;
	}

	async cancel(params: { sessionId: string }): Promise<void> {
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
		if (!record.session.isStreaming && !record.shortening) {
			return;
		}
		// Autonomous run (steer-triggered follow-up, IRC wake, scheduler turn), or
		// a compaction or hand-off the client asked for:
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
			await Promise.race([record.session.abort({ reason: USER_INTERRUPT_LABEL }), timeoutGate.promise]);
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
	 * Transition a still-running turn into cancellation: mark intent, drop the live-event
	 * subscription, start the bounded `abort()` race, and resolve the ACP prompt response
	 * with `stopReason: "cancelled"` so the client sees acceptance immediately. The
	 * returned promise is the cleanup barrier — it resolves when `abort()` completes and
	 * rejects when the timeout fires. Idempotent: a second call returns the same barrier.
	 */
	#beginCancelCleanup(record: ManagedSessionRecord, promptTurn: PromptTurnState): Promise<void> {
		if (promptTurn.cleanup) {
			return promptTurn.cleanup;
		}
		promptTurn.cancelRequested = true;
		promptTurn.abortController.abort();
		const cleanup = this.#runCancelCleanup(record, promptTurn);
		promptTurn.cleanup = cleanup;
		this.#finishPrompt(record, {
			stopReason: "cancelled",
			usage: this.#buildTurnUsage(promptTurn.usageBaseline, record.session.sessionManager.getUsageStatistics()),
		});
		return cleanup;
	}

	async #runCancelCleanup(record: ManagedSessionRecord, promptTurn: PromptTurnState): Promise<void> {
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(unknownSession(record.protocolSessionId)), this.#cancelCleanupTimeoutMs);
		});
		try {
			await Promise.race([record.session.abort({ reason: USER_INTERRUPT_LABEL }), timeout]);
		} finally {
			if (timer) clearTimeout(timer);
			// Order matters: clear `cleanup` before evicting the slot so the slot-eviction
			// branch matches what `#finishPrompt` saw if it ran first.
			promptTurn.cleanup = undefined;
			if (promptTurn.settled && record.promptTurn === promptTurn) {
				record.promptTurn = undefined;
			}
		}
	}

	async extMethod(method: string, params: { [key: string]: unknown }): Promise<{ [key: string]: unknown }> {
		switch (method) {
			case SPEECH_MODELS_LIST_METHOD:
				return buildAcpSpeechModelsCatalog();
			case "_omp/sessions/listAll": {
				const limit = typeof params.limit === "number" ? Math.max(1, Math.min(5000, params.limit as number)) : 1000;
				const sessions = await SessionManager.listAll();
				const sorted = sessions.sort((l, r) => r.modified.getTime() - l.modified.getTime()).slice(0, limit);
				return {
					sessions: sorted.map(s => this.#toSessionInfo(s)),
					total: sessions.length,
				};
			}
			case "_omp/projects/list": {
				const sessions = await SessionManager.listAll();
				const buckets = new Map<
					string,
					{ cwd: string; sessionCount: number; lastActivityAt: number; lastTitle: string }
				>();
				for (const s of sessions) {
					if (!s.cwd) continue;
					const ts = s.modified.getTime();
					const existing = buckets.get(s.cwd);
					if (existing) {
						existing.sessionCount += 1;
						if (ts > existing.lastActivityAt) {
							existing.lastActivityAt = ts;
							existing.lastTitle = s.title ?? "";
						}
					} else {
						buckets.set(s.cwd, {
							cwd: s.cwd,
							sessionCount: 1,
							lastActivityAt: ts,
							lastTitle: s.title ?? "",
						});
					}
				}
				const projects = Array.from(buckets.values()).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
				return { projects, totalSessions: sessions.length };
			}
			case "_omp/chats/byCwd": {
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
				const reports = await target.fetchUsageReports();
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
			case "_omp/session/compact":
				return await this.#compactSession(this.#shortenRequest(method, params));
			case "_omp/session/handoff":
				return await this.#handOffSession(this.#shortenRequest(method, params));
			case SESSION_STEERING_METHOD:
				return await this.#handleSessionSteering(params);
			default:
				throw new Error(`Unknown ACP ext method: ${method}`);
		}
	}

	#shortenRequest(
		method: string,
		params: { [key: string]: unknown },
	): { record: ManagedSessionRecord; instructions: string | undefined } {
		// The transport hands extension params through unvalidated, null included.
		const { sessionId, instructions } = params ?? {};
		if (typeof sessionId !== "string" || sessionId.length === 0) {
			throw RequestError.invalidParams({ method }, "sessionId required");
		}
		if (instructions !== undefined && instructions !== null && typeof instructions !== "string") {
			throw RequestError.invalidParams({ method }, "instructions must be a string");
		}
		return { record: this.#getSessionRecord(sessionId), instructions: instructions ?? undefined };
	}

	/**
	 * Why the session cannot be shortened now. Compaction aborts the run it finds, and a client prompt
	 * cut off that way is never answered; a hand-off would work from half a turn.
	 */
	#shortenBlocker(record: ManagedSessionRecord): string | undefined {
		if (record.session.isCompacting) return "A compaction or hand-off is already in progress";
		return record.session.isStreaming ||
			record.pendingPromptDispatches.length > 0 ||
			isPromptTurnInFlight(record.promptTurn)
			? "A turn is in progress"
			: undefined;
	}

	async #compactSession(request: {
		record: ManagedSessionRecord;
		instructions: string | undefined;
	}): Promise<CompactAnswer> {
		const { record, instructions } = request;
		const { session } = record;
		const tokensBefore = session.getContextUsage()?.tokens;
		const blocker = this.#shortenBlocker(record);
		if (blocker) {
			return {
				ok: false,
				tokensBefore,
				tokensAfter: tokensBefore,
				error: { reason: "session_busy", message: blocker },
			};
		}
		// The error alone does not say whether there was nothing to do or something stopped it.
		let end: Extract<AgentSessionEvent, { type: "manual_compaction_end" }> | undefined;
		const unsubscribe = session.subscribe(event => {
			if (event.type === "manual_compaction_end") end = event;
		});
		record.shortening = true;
		try {
			await session.compact(instructions);
			return { ok: true, tokensBefore, tokensAfter: session.getContextUsage()?.tokens };
		} catch (error) {
			return {
				ok: false,
				tokensBefore,
				tokensAfter: session.getContextUsage()?.tokens,
				skipped: end?.skipped,
				error: {
					reason: end?.skipped ? "nothing_to_compact" : end?.aborted ? "cancelled" : "failed",
					message: toError(error).message,
				},
			};
		} finally {
			record.shortening = false;
			unsubscribe();
		}
	}

	async #handOffSession(request: {
		record: ManagedSessionRecord;
		instructions: string | undefined;
	}): Promise<{ document: string }> {
		const { record, instructions } = request;
		const blocker = this.#shortenBlocker(record);
		if (blocker) throw RequestError.sessionBusy(blocker, { reason: "session_busy" });
		record.shortening = true;
		try {
			const result = await record.session.handoff(instructions);
			if (!result) throw new Error("Handoff generation produced no content");
			return { document: result.document };
		} catch (error) {
			const { message } = toError(error);
			// A stopped hand-off is told apart only by its message: the reason of the abort, or this default.
			if (message === USER_INTERRUPT_LABEL || message === "Handoff cancelled") {
				throw RequestError.requestCancelled({ reason: "cancelled" }, message);
			}
			throw RequestError.internalError({ reason: "handoff_failed" }, message);
		} finally {
			record.shortening = false;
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
	 *   dispatching) owns delivery — its agent loop polls the queue at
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

		try {
			const admitted = await record.session.joinActiveTurn(converted.text, converted.images, { queue });
			if (!admitted) {
				// Not admitted only when no client prompt owns the turn:
				// idle (nothing to inject into — the host resubmits
				// through `session/prompt` as a fresh turn), an autonomous
				// IRC wake streaming with no client forwarder (a steered
				// answer would be invisible — the host keeps its content),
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
		}
		return { outcome: "injected", queue };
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

	/** Create the storage of a new session under the ID its client chose, or say why the ID is not free. */
	async #createSessionManager(
		cwd: string,
		sessionDir: string | undefined,
		sessionId: string,
	): Promise<SessionManager> {
		// A session stored there is found by no ACP request, so the ID could be neither checked nor resumed.
		if (sessionDir !== undefined) {
			throw RequestError.invalidParams(
				{ param: "_meta.omp.sessionId" },
				"_meta.omp.sessionId cannot be used while --session-dir or PI_CODING_AGENT_SESSION_DIR is set",
			);
		}
		// The ownership lease keeps other processes out, not a second request to this one.
		if (this.#sessionIdsBeingOpened.has(sessionId)) throw sessionExists(sessionId);
		this.#sessionIdsBeingOpened.add(sessionId);
		try {
			return await this.#createSessionManagerWithFreeId(cwd, sessionId);
		} finally {
			this.#sessionIdsBeingOpened.delete(sessionId);
		}
	}

	async #createSessionManagerWithFreeId(cwd: string, sessionId: string): Promise<SessionManager> {
		// The listing skips a damaged file, so its ID would look free here and never be found again.
		const damage = await storedSessionDamage(sessionId);
		if (damage) throw sessionUnreadable(sessionId, damage);
		const creation = await SessionManager.createWithSessionId(
			cwd,
			undefined,
			sessionId,
			async () => (await this.#findStoredSession(sessionId, cwd)) !== undefined,
		);
		switch (creation.status) {
			case "created":
				return creation.manager;
			case "held":
				throw sessionExists(sessionId);
			case "owned-elsewhere":
				throw RequestError.internalError(
					{ uri: sessionId, reason: "session_open_elsewhere" },
					`session ${sessionId} is open in another running omp process`,
				);
		}
	}

	async #createNewSessionRecord(
		cwd: string,
		mcpServers: McpServer[],
		sessionId: string | undefined,
	): Promise<ManagedSessionRecord> {
		const directory = path.resolve(cwd);
		const { session, setToolUIContext } = normalizeCreatedAcpSession(
			await this.#createSession(directory, {
				interactivePrompts: this.#clientCapabilities?.elicitation?.form != null,
				...(sessionId === undefined
					? {}
					: { createSessionManager: dir => this.#createSessionManager(directory, dir, sessionId) }),
			}),
		);
		try {
			await session.sessionManager.ensureOnDisk();
		} catch (error) {
			await this.#disposeStandaloneSession(session);
			throw error;
		}
		return await this.#registerPreparedSession(session, mcpServers, setToolUIContext);
	}

	/** Open the session a load or a resume names, in the directory and under the model it names. */
	async #reopenSession(params: LoadSessionRequest | ResumeSessionRequest): Promise<ManagedSessionRecord> {
		const { sessionId, cwd } = params;
		const modelId = requestedModelId(params._meta);
		const existing = this.#sessions.get(sessionId);
		if (!existing) {
			const stored = await this.#findHandleSession(sessionId, cwd);
			return await this.#openStoredSession(stored.path, params, modelId);
		}
		this.#assertMatchingCwd(existing.session, cwd);
		const model = await this.#resolveRequestedModel(existing.session, modelId);
		await this.#configureMcpServers(existing, params.mcpServers ?? []);
		if (model) await existing.session.setModel(model);
		return existing;
	}

	async #resolveRequestedModel(session: AgentSession, modelId: string | undefined): Promise<Model | undefined> {
		if (modelId === undefined) return undefined;
		const model = await session.resolveSessionModel([modelId]);
		if (!model || this.#toModelId(model) !== modelId) {
			throw RequestError.invalidParams({ model: modelId }, `unknown model: ${modelId}`);
		}
		return model;
	}

	/** The stored session behind `handle`: the session an extension moved it to, else the handle's own. */
	async #findHandleSession(handle: string, cwd: string): Promise<StoredSessionInfo> {
		await this.#handleWrites;
		const moved = (await readAcpSessionHandles())[handle];
		for (const id of moved ? [moved, handle] : [handle]) {
			const stored = await this.#findStoredSession(id, cwd);
			if (stored) return stored;
			const damage = await storedSessionDamage(id);
			if (damage) throw sessionUnreadable(handle, damage);
		}
		throw unknownSession(handle);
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
		const sourcePath = await this.#resolveForkSourceSessionPath(params.sessionId);
		const { session, setToolUIContext } = normalizeCreatedAcpSession(
			await this.#createSession(path.resolve(params.cwd), {
				interactivePrompts: this.#clientCapabilities?.elicitation?.form != null,
			}),
		);
		try {
			const success = await session.switchSession(sourcePath);
			if (!success) {
				throw new Error(`ACP session fork was cancelled: ${params.sessionId}`);
			}
			const forked = await session.fork();
			if (!forked) {
				throw new Error(`ACP session fork failed: ${params.sessionId}`);
			}
		} catch (error) {
			await this.#disposeStandaloneSession(session);
			throw error;
		}
		return await this.#registerPreparedSession(session, params.mcpServers ?? [], setToolUIContext);
	}

	async #openStoredSession(
		sessionPath: string,
		params: LoadSessionRequest | ResumeSessionRequest,
		modelId: string | undefined,
	): Promise<ManagedSessionRecord> {
		const { session, setToolUIContext } = normalizeCreatedAcpSession(
			await this.#createSession(path.resolve(params.cwd), {
				interactivePrompts: this.#clientCapabilities?.elicitation?.form != null,
			}),
		);
		try {
			const model = await this.#resolveRequestedModel(session, modelId);
			// The extensions start in `#registerPreparedSession`, in the session opened here. With no
			// event sent and no directory adopted, nothing can cancel the switch.
			await session
				.switchSession(sessionPath, { keepCwd: true, notifyExtensions: false, model })
				.catch(async (error: unknown) => {
					throw await reopenRefusal(params.sessionId, sessionPath, error);
				});
		} catch (error) {
			await this.#disposeStandaloneSession(session);
			throw error;
		}
		return await this.#registerPreparedSession(session, params.mcpServers ?? [], setToolUIContext, params.sessionId);
	}

	async #registerPreparedSession(
		session: AgentSession,
		mcpServers: McpServer[],
		setToolUIContext: ((uiContext: ExtensionUIContext, hasUI: boolean) => void) | undefined,
		protocolSessionId = session.sessionId,
	): Promise<ManagedSessionRecord> {
		const record = this.#createManagedSessionRecord(session, setToolUIContext, protocolSessionId);
		// Registered before extensions start: a `session_start` handler can already replace the durable session.
		session.registerSessionChangeCallback(() => {
			this.#rememberHandleSession(record);
			this.#abandonAgentTurn(record);
		});
		const { agentTurns } = this.#ompCapabilities;
		const bridge = createAcpClientBridge(
			this.#connection,
			record.protocolSessionId,
			this.#clientCapabilities,
			agentTurns,
		);
		session.setClientBridge(
			agentTurns
				? bridge
				: {
						...bridge,
						get deferAgentInitiatedTurns() {
							const promptTurn = record.promptTurn;
							return !promptTurn || promptTurn.settled || promptTurn.cancelRequested;
						},
					},
		);
		// Client-declared servers live in `record.mcpManager`, not the session's
		// own (ACP sessions run with `enableMCP: false`); read it live so every
		// reconfiguration's `refreshMCPTools` rebuild renders its instructions.
		session.setMcpServerInstructionsSource(() => record.mcpManager?.getServerInstructions());
		try {
			const unsubscribeEvents = session.subscribe(event => {
				this.#handleLifetimeEvent(record, event);
				this.#routeTurnEvent(record, event);
			});
			record.lifetimeUnsubscribe = unsubscribeEvents;
			await this.#configureExtensions(record);
			await this.#configureMcpServers(record, mcpServers);
			this.#sessions.set(record.protocolSessionId, record);
			return record;
		} catch (error) {
			await this.#disposeSessionRecord(record);
			throw error;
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
			promptTurn: undefined,
			agentTurn: undefined,
			heldTurnEvents: this.#ompCapabilities.turnReports ? [] : undefined,
			promptQueue: { promise: Promise.resolve(), release: undefined },
			liveMessageId: undefined,
			liveMessageProgress: undefined,
			toolArgsById: new Map(),
			extensionsConfigured: false,
			closedError: undefined,
			promptEventHandlers: new Set(),
			pendingPromptDispatches: [],
			shortening: false,
			extensionUserMessageTasks: new Set(),
			lifetimeUnsubscribe: undefined,
			commandMetadataUnsubscribe: undefined,
			lifetimeUpdatesReady: false,
			pendingCompactionNotifications: undefined,
		};
	}

	#handleLifetimeEvent(record: ManagedSessionRecord, event: AgentSessionEvent): void {
		const sessionId = record.protocolSessionId;
		let notification: AcpCompactionNotification;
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
		} else {
			// The compaction aborted the live run while it was detached from the session's events.
			if (event.type === "manual_compaction_start") this.#abandonAgentTurn(record);
			if (
				record.lifetimeUpdatesReady &&
				(event.type === "thinking_level_changed" || event.type === "model_changed")
			) {
				this.#trackLifetimeDelivery(record, event.type, this.#pushConfigOptionUpdate(record));
			}
			return;
		}
		// Compaction transitions cannot be rebuilt from a snapshot, so buffer them until delivery opens.
		if (record.lifetimeUpdatesReady) this.#deliverCompactionNotification(record, notification);
		else (record.pendingCompactionNotifications ??= []).push(notification);
	}

	#deliverCompactionNotification(record: ManagedSessionRecord, notification: AcpCompactionNotification): void {
		this.#trackLifetimeDelivery(
			record,
			notification.method,
			this.#connection.extNotification(notification.method, notification.params),
		);
	}

	#activateLifetimeUpdates(record: ManagedSessionRecord): void {
		if (record.lifetimeUpdatesReady) return;
		record.lifetimeUpdatesReady = true;
		const pending = record.pendingCompactionNotifications;
		record.pendingCompactionNotifications = undefined;
		for (const notification of pending ?? []) this.#deliverCompactionNotification(record, notification);
		this.#releaseTurnEvents(record);
	}

	#trackLifetimeDelivery(record: ManagedSessionRecord, eventType: string, delivery: Promise<void>): void {
		record.promptEventHandlers.add(delivery);
		void delivery.then(
			() => {
				record.promptEventHandlers.delete(delivery);
			},
			error => {
				record.promptEventHandlers.delete(delivery);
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
			throw unknownSession(sessionId);
		}
		return record;
	}

	#assertMatchingCwd(session: AgentSession, cwd: string): void {
		const expected = path.resolve(cwd);
		const actual = path.resolve(session.sessionManager.getCwd());
		if (actual !== expected) {
			throw new Error(`ACP session ${session.sessionId} is already loaded for ${actual}, not ${expected}`);
		}
	}

	async #resolveForkSourceSessionPath(sessionId: string): Promise<string> {
		const loaded = this.#sessions.get(sessionId);
		if (loaded) {
			if (isPromptTurnInFlight(loaded.promptTurn)) {
				throw new Error(`ACP session fork is unavailable while a prompt is in progress: ${sessionId}`);
			}
			await loaded.session.sessionManager.flush();
			const sessionPath = loaded.session.sessionManager.getSessionFile();
			if (!sessionPath) {
				throw new Error(`ACP session cannot be forked before it is persisted: ${sessionId}`);
			}
			return sessionPath;
		}

		const storedSession = await this.#findStoredSessionById(sessionId);
		if (storedSession) return storedSession.path;
		const damage = await storedSessionDamage(sessionId);
		throw damage ? sessionUnreadable(sessionId, damage) : unknownSession(sessionId);
	}

	async #handlePromptEvent(record: ManagedSessionRecord, event: AgentSessionEvent): Promise<void> {
		const promptTurn = record.promptTurn;
		if (!promptTurn || promptTurn.settled || promptTurn.cancelRequested) {
			return;
		}
		if (this.#ompCapabilities.turnReports) {
			if (event.type === "agent_start") promptTurn.report ??= createTurnReport("client");
			if (promptTurn.report) this.#noteTurnEvent(record, promptTurn.report, event);
		}
		if (event.type !== "agent_end") {
			await this.#deliverTurnEvent(record, promptTurn, event);
			return;
		}

		await this.#flushMissedFinalAssistantText(record, event);
		await this.#flushUnreportedTurnError(record, promptTurn, event);
		await this.#emitEndOfTurnUpdates(record);
		await this.#waitForAcpPromptIdle(record);
		record.liveMessageId = undefined;
		record.liveMessageProgress = undefined;
		// Runs that followed inside this prompt supersede this one's outcome in a turn report.
		const reply = lastAssistantMessage(promptTurn.report?.lastEnd ?? event);
		this.#finishPrompt(record, {
			stopReason: this.#resolveStopReason(reply, promptTurn.cancelRequested),
			usage: this.#buildTurnUsage(promptTurn.usageBaseline, record.session.sessionManager.getUsageStatistics()),
		});
	}

	/** Send one session update to the client, within the line length a client can read. */
	#sendUpdate(notification: SessionNotification): Promise<void> {
		const pieces = boundSessionUpdate(notification);
		// The usual single update adds no step of its own: the order of a turn's end depends on when it is sent.
		if (pieces.length === 1) return this.#connection.sessionUpdate(pieces[0]);
		// Every piece is queued before the first await, so no other update lands between them.
		return Promise.all(pieces.map(piece => this.#connection.sessionUpdate(piece))).then(() => undefined);
	}

	/** Send the session updates an event maps to, for a client prompt's turn and an agent turn alike. */
	async #deliverTurnEvent(
		record: ManagedSessionRecord,
		turn: Pick<TurnReport, "errorTextDelivery">,
		event: AgentSessionEvent,
	): Promise<void> {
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
		})) {
			const delivery = this.#sendUpdate(notification);
			if (streamedAssistantError) {
				// Resolves true only once the error chunk actually reached the
				// client — a failed delivery keeps the agent_end fallback armed.
				const outcome = delivery.then(
					() => true,
					() => false,
				);
				const prior = turn.errorTextDelivery;
				turn.errorTextDelivery = prior ? Promise.all([prior, outcome]).then(([a, b]) => a || b) : outcome;
			}
			await delivery;
		}
		if (event.type === "tool_execution_end") {
			record.toolArgsById.delete(event.toolCallId);
		}
		this.#clearLiveAssistantMessageAfterEvent(record, event);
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
	async #flushMissedFinalAssistantText(
		record: ManagedSessionRecord,
		event: Extract<AgentSessionEvent, { type: "agent_end" }>,
	): Promise<void> {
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
		await this.#sendUpdate({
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
		turn: Pick<TurnReport, "errorTextDelivery">,
		event: AgentEndEvent,
	): Promise<void> {
		const streamedDelivery = turn.errorTextDelivery;
		if (streamedDelivery && (await streamedDelivery)) {
			return;
		}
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
		await this.#sendUpdate({
			sessionId: record.protocolSessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: errorMessage },
				messageId: record.liveMessageId ?? crypto.randomUUID(),
			},
		});
	}

	async #waitForAcpPromptIdle(record: ManagedSessionRecord): Promise<void> {
		for (let pass = 0; pass < ACP_ASYNC_DELIVERY_DRAIN_MAX_PASSES; pass++) {
			await record.session.waitForIdle();
			const delivered = await record.session.drainAsyncJobDeliveriesForAcp({
				timeoutMs: ACP_ASYNC_DELIVERY_DRAIN_TIMEOUT_MS,
			});
			if (!delivered) {
				return;
			}
		}

		await record.session.waitForIdle();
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
		// Keep the slot occupied until cancel cleanup finishes — `#runCancelCleanup`
		// evicts the slot in its finally block once both flags say it's safe.
		if (!promptTurn.cleanup && record.promptTurn === promptTurn) {
			record.promptTurn = undefined;
		}
		const answer = response ?? { stopReason: "end_turn" };
		if (this.#ompCapabilities.turnReports) {
			const turnError = this.#reportPromptEnd(record, promptTurn, answer.stopReason, error);
			if (turnError) answer._meta = { ...answer._meta, omp: { error: turnError } };
		}
		if (error !== undefined) {
			promptTurn.reject(error);
			return;
		}
		promptTurn.resolve(answer);
	}

	/** Report the end of a settling prompt's turn, and return why it did not end cleanly. */
	#reportPromptEnd(
		record: ManagedSessionRecord,
		promptTurn: PromptTurnState,
		stopReason: PromptResponse["stopReason"],
		failure: unknown,
	): TurnError | undefined {
		const { report } = promptTurn;
		const error: TurnError | undefined =
			failure === undefined
				? this.#turnError(stopReason, lastAssistantMessage(report?.lastEnd))
				: {
						kind: "internal",
						message: turnErrorMessage(failure instanceof Error ? failure.message : String(failure)),
					};
		if (!report) return error;
		if (report.running && !promptTurn.cancelRequested && record.session.isStreaming) {
			// A command can answer before the run it started ends. That turn goes on without the prompt.
			record.agentTurn = report;
			report.run = record.session.agent.waitForIdle();
			return error;
		}
		this.#trackLifetimeDelivery(
			record,
			"_omp/turn/end",
			this.#sendTurnEnd(record, report, { stopReason, error, endedAt: Date.now() }),
		);
		return error;
	}

	/** Why a turn that ended with `stopReason` did not end cleanly; undefined for a clean end. */
	#turnError(stopReason: PromptResponse["stopReason"], reply: AssistantMessage | undefined): TurnError | undefined {
		if (stopReason === "cancelled") {
			const message =
				reply?.stopReason === "aborted" && !isSilentAbort(reply) ? reply.errorMessage : USER_INTERRUPT_LABEL;
			return { kind: "aborted", message: turnErrorMessage(message ?? USER_INTERRUPT_LABEL) };
		}
		if (stopReason === "max_tokens") {
			return {
				kind: "length",
				message: turnErrorMessage(reply?.errorMessage ?? "The reply reached its output token limit"),
			};
		}
		if (reply?.stopReason !== "error") return undefined;
		// Classified on a copy: the classifier writes its result back.
		const errorId = AIError.classifyMessage({ ...reply });
		return {
			kind: stopReason === "refusal" ? "refusal" : "provider",
			message: turnErrorMessage(
				reply.errorMessage ? stripRawHttpRequestDiagnostics(reply.errorMessage) : "Provider request failed",
			),
			status: reply.errorStatus,
			provider: reply.provider,
			model: reply.model,
			retryable: AIError.is(errorId, AIError.Flag.Transient),
		};
	}

	#resolveStopReason(
		lastAssistant: AssistantMessage | undefined,
		cancelRequested: boolean,
	): PromptResponse["stopReason"] {
		if (cancelRequested) {
			return "cancelled";
		}
		switch (lastAssistant?.stopReason) {
			case "aborted":
				return "cancelled";
			case "length":
				return "max_tokens";
			case "error": {
				// A client may drop the prompt on a refusal, so only the provider's own marker, or a text that
				// can mean nothing else, makes one. A bare "refused" does not: a refused connection reads the
				// same. Upstream's `#resolvePromptOutcome` differs in that point: it takes a bare "refused" for
				// a refusal unless the error is transient, which a 400 "connection refused" is not.
				const { errorMessage = "", stopDetails } = lastAssistant;
				return stopDetails?.type === "refusal" ||
					stopDetails?.type === "sensitive" ||
					/content[_ ]?filter|\brefusal\b/i.test(errorMessage)
					? "refusal"
					: "end_turn";
			}
			default:
				return "end_turn";
		}
	}

	async #emitCommandOutput(record: ManagedSessionRecord, text: string): Promise<void> {
		if (!text) {
			return;
		}
		await this.#sendUpdate({
			sessionId: record.protocolSessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text },
				messageId: crypto.randomUUID(),
			},
		});
	}

	#assertAbsoluteCwd(cwd: string): void {
		if (!path.isAbsolute(cwd)) {
			throw new Error(`ACP cwd must be absolute: ${cwd}`);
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
		await this.#sendUpdate({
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
		const currentModel = session.model;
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
				session.model?.reasoning ? this.#getConfiguredThinkingLevel(session) : undefined,
			),
			options: this.#buildThinkingOptions(session),
		});
		return configOptions;
	}

	#buildThinkingOptions(session: AgentSession): Array<{ value: string; name: string; description?: string }> {
		return [
			{ value: THINKING_OFF, name: "Off" },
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
		if (cfgPlanEnabled.get(session.settings)) {
			modes.push({
				id: ACP_PLAN_MODE_ID,
				name: "Plan",
				description: "Read-only planning mode that drafts a plan to a markdown file before any code changes",
			});
		}
		void session;
		return modes;
	}

	#getCurrentModeId(session: AgentSession): string {
		return session.getPlanModeState()?.enabled ? ACP_PLAN_MODE_ID : ACP_DEFAULT_MODE_ID;
	}

	#applyModeChange(record: ManagedSessionRecord, modeId: string): void {
		const session = record.session;
		const availableModes = this.#getAvailableModes(session);
		if (!availableModes.some(mode => mode.id === modeId)) {
			throw new Error(`Unsupported ACP mode: ${modeId}`);
		}
		if (modeId === ACP_PLAN_MODE_ID) {
			const previous = session.getPlanModeState();
			session.setPlanModeState({
				enabled: true,
				planFilePath: previous?.planFilePath ?? DEFAULT_PLAN_FILE_URL,
				workflow: previous?.workflow ?? "parallel",
				reentry: previous !== undefined,
			});
			// Mirror `InteractiveMode.#enterPlanMode`: register the plan-proposal
			// handler that consumes `xd://propose` writes from plan mode. Without
			// this, proposal dispatch falls through and plan mode has no approval
			// path (issue #1869).
			session.setPlanProposalHandler?.(title => this.#handleAcpPlanProposal(record, title));
		} else {
			session.setPlanProposalHandler?.(null);
			session.setPlanModeState(undefined);
		}
	}

	/**
	 * Plan-proposal handler installed while ACP plan mode is active. The agent
	 * submits the finalized plan by writing its `<slug>`/title to
	 * `xd://propose`; this handler validates the plan file, normalizes the
	 * title, asks the ACP client to confirm (via `unstable_createElicitation`
	 * when supported), and on approval keeps the chosen plan path, exits plan
	 * mode, and notifies the client so the agent regains full tools.
	 *
	 * Mirrors `InteractiveMode.#handlePlanProposal` for the parts the agent sees
	 * (same `PlanApprovalDetails` shape). Clients without form-mode elicitation
	 * get an auto-approve so plan mode is never stranded — the agent always has
	 * a way out.
	 */
	async #handleAcpPlanProposal(record: ManagedSessionRecord, title: string): Promise<AgentToolResult<unknown>> {
		const session = record.session;
		const state = session.getPlanModeState();
		if (!state?.enabled) {
			throw new ToolError("Plan mode is not active.");
		}
		const {
			planFilePath,
			planContent,
			title: resolvedTitle,
		} = await resolveApprovedPlan({
			suppliedTitle: title,
			statePlanFilePath: state.planFilePath,
			readPlan: url => this.#readAcpPlanFile(session, url),
			listPlanFiles: () => this.#listAcpLocalPlanFiles(session),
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
			if (state.planFilePath !== planFilePath) {
				session.setPlanModeState({ ...state, planFilePath });
			}
			const normalizedTitle = normalizePlanTitle(resolvedTitle).title;
			return {
				content: [
					{
						type: "text" as const,
						text: `Plan refinement requested. Update the plan file, then write ${normalizedTitle} to xd://propose again when ready.`,
					},
				],
				details,
			};
		}
		// Approved. Set the plan reference so the next turn injects the plan
		// content as context (the file keeps its agent-chosen name — no rename),
		session.setPlanReferencePath(planFilePath);
		session.setPlanProposalHandler?.(null);
		session.setPlanModeState(undefined);
		session.sessionManager.appendModeChange("none", { approvedPlanFilePath: planFilePath });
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
			await this.#sendUpdate({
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

	#resolveAcpPlanFilePath(session: AgentSession, planFilePath: string): string {
		return resolvePlanFilePath(planFilePath, {
			localProtocolOptions: {
				getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
				getSessionId: () => session.sessionManager.getSessionId(),
			},
			cwd: session.sessionManager.getCwd(),
		});
	}

	async #readAcpPlanFile(session: AgentSession, planFilePath: string): Promise<string | null> {
		const resolvedPath = this.#resolveAcpPlanFilePath(session, planFilePath);
		try {
			return await Bun.file(resolvedPath).text();
		} catch (error) {
			if (isEnoent(error)) {
				return null;
			}
			throw error;
		}
	}

	/** `local://` URLs of plan files in the session-local root, newest first —
	 *  the `resolveApprovedPlan` fallback for a dropped `extra.title`. */
	async #listAcpLocalPlanFiles(session: AgentSession): Promise<string[]> {
		const localRoot = this.#resolveAcpPlanFilePath(session, "local://");
		try {
			const entries = await fs.readdir(localRoot, { withFileTypes: true });
			const plans = await Promise.all(
				entries
					.filter(entry => entry.isFile() && /plan\.md$/i.test(entry.name))
					.map(async entry => {
						const stat = await fs.stat(path.join(localRoot, entry.name)).catch(() => null);
						return { url: `local://${entry.name}`, mtime: stat?.mtimeMs ?? 0 };
					}),
			);
			return plans.sort((a, b) => b.mtime - a.mtime).map(plan => plan.url);
		} catch {
			return [];
		}
	}

	/**
	 * Ask the ACP client to confirm plan approval. Returns `true` only on an
	 * explicit `APPROVE_OPTION` selection. Refine, dismissal (`undefined`), or
	 * any unrecognized value falls through to refine semantics — the caller
	 * keeps plan mode active and surfaces guidance text to the agent. Clients
	 * without `elicitation.form` support auto-approve because there is no
	 * confirmation surface available; without that, plan mode would strand
	 * the agent (the bug this method exists to fix).
	 */
	async #requestAcpPlanApprovalChoice(sessionId: string, title: string, planContent: string): Promise<boolean> {
		const supportsForm = this.#clientCapabilities?.elicitation?.form != null;
		if (!supportsForm) return true;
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
		return toAcpAvailableCommands(await buildAvailableSlashCommands(session));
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

	#scheduleBootstrapUpdates(sessionId: string): void {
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
		// this guard are represented in the response's snapshot; compaction
		// transitions are buffered because no snapshot can reconstruct them.
		// A prompt can open delivery sooner: it proves the client knows the id.
		setTimeout(() => {
			if (this.#connection.signal.aborted) {
				return;
			}
			const record = this.#sessions.get(sessionId);
			if (!record) {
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
			void this.#emitBootstrapUpdates(sessionId, record);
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
			await this.#sendUpdate({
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
		await this.#sendUpdate({
			sessionId,
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: await this.#buildAvailableCommands(record.session),
			},
		});
		await this.#sendUpdate({
			sessionId,
			update: {
				sessionUpdate: "session_info_update",
				title: record.session.sessionName,
				updatedAt: record.session.sessionManager.getHeader()?.timestamp,
			},
		});
	}

	async #emitAvailableCommandsUpdate(record: ManagedSessionRecord): Promise<void> {
		await this.#sendUpdate({
			sessionId: record.protocolSessionId,
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: await this.#buildAvailableCommands(record.session),
			},
		});
	}

	/**
	 * Reload plugin/registry state for an ACP session. Mirrors the interactive
	 * `/reload-plugins` and `/move` flows: invalidates the plugin-roots cache,
	 * refreshes task agents, resets the capability cache, refreshes the
	 * session's slash-command state, then re-advertises commands so the client
	 * sees newly installed/disabled plugins.
	 */
	async #reloadPluginState(record: ManagedSessionRecord): Promise<void> {
		const cwd = record.session.sessionManager.getCwd();
		const projectPath = await resolveActiveProjectRegistryPath(cwd);
		clearPluginRootsAndCaches(projectPath ? [projectPath] : undefined);
		await refreshAgentDiscovery(cwd, record.session.effectiveExtensionRoots);
		await record.session.refreshSkillsAndCommands();
		await this.#emitAvailableCommandsUpdate(record);
	}

	async #emitEndOfTurnUpdates(record: ManagedSessionRecord): Promise<void> {
		const sessionId = record.protocolSessionId;

		const contextUsage = record.session.getContextUsage();
		if (contextUsage) {
			const usageStats = record.session.sessionManager.getUsageStatistics();
			await this.#sendUpdate({
				sessionId,
				update: {
					sessionUpdate: "usage_update",
					size: contextUsage.contextWindow,
					used: contextUsage.tokens ?? 0,
					cost: usageStats.cost > 0 ? { amount: usageStats.cost, currency: "USD" } : undefined,
				},
			});
		}

		await this.#sendUpdate({
			sessionId,
			update: {
				sessionUpdate: "session_info_update",
				title: record.session.sessionName,
				updatedAt: new Date().toISOString(),
			},
		});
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

	async #listStoredSessions(cwd?: string): Promise<StoredSessionInfo[]> {
		const sessions = cwd ? await SessionManager.list(cwd) : await SessionManager.listAll();
		return sessions.sort((left, right) => right.modified.getTime() - left.modified.getTime());
	}

	async #findStoredSession(sessionId: string, cwd: string): Promise<StoredSessionInfo | undefined> {
		const sessions = await this.#listStoredSessions(cwd);
		const scoped = sessions.find(session => session.id === sessionId);
		if (scoped) {
			return scoped;
		}
		// The cwd-derived directory only covers sessions stored under the current
		// naming scheme. Sessions written under a legacy/hashed project directory
		// (the 17.2.5+ scheme reverted in #7656) live elsewhere, so fall back to a
		// global by-id scan: the session id is globally unique, and
		// #openStoredSession reopens the file with the request cwd. See #7779.
		return this.#findStoredSessionById(sessionId);
	}

	async #findStoredSessionById(sessionId: string): Promise<StoredSessionInfo | undefined> {
		const sessions = await this.#listStoredSessions();
		return sessions.find(session => session.id === sessionId);
	}

	#parseCursor(cursor: string | undefined): number {
		if (!cursor) {
			return 0;
		}
		const parsed = Number.parseInt(cursor, 10);
		if (!Number.isFinite(parsed) || parsed < 0) {
			throw new Error(`Invalid ACP session cursor: ${cursor}`);
		}
		return parsed;
	}

	async #replaySessionHistory(record: ManagedSessionRecord): Promise<void> {
		const cwd = record.session.sessionManager.getCwd();
		const replayedToolCallIds = new Set<string>();
		const replayedToolCallArgs = new Map<string, unknown>();
		for (const message of record.session.sessionManager.buildSessionContext().messages as ReplayableMessage[]) {
			for (const notification of this.#messageToReplayNotifications(
				record.protocolSessionId,
				message,
				cwd,
				replayedToolCallIds,
				replayedToolCallArgs,
			)) {
				await this.#sendUpdate(notification);
			}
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
		if (
			message.role === "user" ||
			message.role === "developer" ||
			message.role === "custom" ||
			message.role === "hookMessage"
		) {
			return this.#wrapReplayContent(
				sessionId,
				this.#extractReplayContent(message.content, undefined),
				"user_message_chunk",
				crypto.randomUUID(),
			);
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
			return this.#wrapReplayContent(
				sessionId,
				this.#extractReplayContent(message.content, undefined),
				"user_message_chunk",
				crypto.randomUUID(),
			);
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

	#wrapReplayContent(
		sessionId: string,
		content: PromptRequest["prompt"],
		kind: "agent_message_chunk" | "user_message_chunk",
		messageId: string,
	): SessionNotification[] {
		return content.map(block => ({
			sessionId,
			update: {
				sessionUpdate: kind,
				content: block,
				messageId,
			},
		}));
	}

	#extractReplayContent(content: unknown, errorMessage: string | undefined): PromptRequest["prompt"] {
		const replay: PromptRequest["prompt"] = [];
		if (Array.isArray(content)) {
			for (const item of content) {
				if (typeof item !== "object" || item === null || !("type" in item)) {
					continue;
				}
				if (item.type === "text" && "text" in item && typeof item.text === "string" && item.text.length > 0) {
					replay.push({ type: "text", text: item.text });
					continue;
				}
				if (
					item.type === "image" &&
					"data" in item &&
					"mimeType" in item &&
					typeof item.data === "string" &&
					typeof item.mimeType === "string"
				) {
					replay.push({ type: "image", data: item.data, mimeType: item.mimeType });
				}
			}
		}
		if (replay.length === 0 && errorMessage) {
			replay.push({ type: "text", text: errorMessage });
		}
		return replay;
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

		extensionRunner.initialize(
			{
				sendMessage: (message, options) => {
					record.session.sendCustomMessage(message, options).catch((error: unknown) => {
						logger.warn("ACP extension sendMessage failed", { error });
					});
				},
				sendUserMessage: (content, options) => {
					const task = record.session.sendUserMessage(content, options);
					this.#trackExtensionUserMessage(record, task);
					return task;
				},
				appendEntry: (customType, data) => {
					record.session.sessionManager.appendCustomEntry(customType, data);
				},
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
				abort: () => record.session.abort({ reason: USER_INTERRUPT_LABEL }),
				hasPendingMessages: () => record.session.queuedMessageCount > 0,
				shutdown: () => {},
				getContextUsage: () => record.session.getContextUsage(),
				getSystemPrompt: () => record.session.systemPrompt,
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
					return { cancelled: result.cancelled };
				},
				// Both stop a run without an `agent_end`, also when they fail or keep the session's ID, so the
				// session change callback does not end the agent's turn.
				switchSession: async sessionPath => {
					try {
						const success = await record.session.switchSession(sessionPath);
						return { cancelled: !success };
					} finally {
						this.#abandonAgentTurn(record);
					}
				},
				reload: async () => {
					try {
						await record.session.reload();
					} finally {
						this.#abandonAgentTurn(record);
					}
				},
				compact: instructionsOrOptions => runExtensionCompact(record.session, instructionsOrOptions),
			},
			uiContext,
			"rpc",
		);
		// ACP has no message for a plugin's error, so it goes where the host reads this process's log.
		extensionRunner.onError(({ extensionPath, event, error }) => {
			process.stderr.write(`Extension error (${extensionPath}) in ${event}: ${error}\n`);
		});
		await extensionRunner.emit({ type: "session_start" });
		record.extensionsConfigured = true;
	}

	async #configureMcpServers(record: ManagedSessionRecord, servers: McpServer[]): Promise<void> {
		if (record.mcpManager) {
			await record.mcpManager.disconnectAll();
		}
		// Drain any in-flight refresh queued by a previous configuration: a refresh
		// that already passed its manager guard could otherwise finish applying a
		// stale tool set after this reconfiguration installs the new one.
		await record.mcpRefreshChain;
		record.mcpRefreshChain = undefined;
		if (servers.length === 0) {
			record.mcpManager = undefined;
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
		const configs: MCPConfigMap = {};
		const sources: MCPSourceMap = {};
		for (const server of servers) {
			configs[server.name] = this.#toMcpConfig(server);
			sources[server.name] = {
				provider: "acp",
				providerName: "ACP Client",
				path: `acp://${server.name}`,
				level: "project",
			};
		}

		const result = await manager.connectServers(configs, sources);
		// A client-declared server whose initial connect fails (e.g. an expired
		// client-owned bearer answering 401 inside the startup window) must not
		// abort session creation: the record keeps the manager with the failed
		// definition, `/mcp reauth <name>` resolves it from the manager and the
		// reconnect hook retries with the fresh credential. The client is told
		// through a chunk instead of the session refusing to load.
		record.mcpManager = manager;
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

	async #closeManagedSession(sessionId: string, record: ManagedSessionRecord): Promise<void> {
		record.closedError ??= unknownSession(sessionId);
		this.#sessions.delete(sessionId);
		await this.#cancelPromptForClose(record);
		await this.#disposeSessionRecord(record);
	}

	async #cancelPromptForClose(record: ManagedSessionRecord): Promise<void> {
		const promptTurn = record.promptTurn;
		if (!isPromptTurnInFlight(promptTurn)) {
			return;
		}
		const cleanup = promptTurn.cleanup ?? this.#beginCancelCleanup(record, promptTurn);
		try {
			await cleanup;
		} catch (error) {
			logger.warn("Failed to abort ACP prompt during session close", { error });
		}
	}

	async #disposeSessionRecord(record: ManagedSessionRecord, reason?: postmortem.Reason): Promise<void> {
		record.lifetimeUnsubscribe?.();
		record.commandMetadataUnsubscribe?.();
		record.pendingCompactionNotifications = undefined;
		if (record.mcpManager) {
			try {
				await record.mcpManager.disconnectAll();
			} catch (error) {
				logger.warn("Failed to disconnect ACP MCP servers", { error });
			}
			record.mcpManager = undefined;
		}
		try {
			await record.session.dispose({ reason });
		} catch (error) {
			logger.warn("Failed to dispose ACP session", { error });
		}
		// Its events stopped above, so the run that the disposal aborted reports no end here.
		if (!this.#connection.signal.aborted) this.#abandonAgentTurn(record);
	}

	async #disposeStandaloneSession(session: AgentSession, reason?: postmortem.Reason): Promise<void> {
		try {
			await session.dispose({ reason });
		} catch (error) {
			logger.warn("Failed to dispose ACP session", { error });
		}
	}

	/** Dispose every session owned by this ACP connection and await persisted teardown. */
	async dispose(reason?: postmortem.Reason): Promise<void> {
		if (this.#disposePromise) {
			await this.#disposePromise;
			return;
		}

		this.#disposePromise = (async () => {
			const records = Array.from(this.#sessions.entries());
			this.#sessions.clear();
			await Promise.all(
				records.map(async ([sessionId, record]) => {
					try {
						record.closedError ??= unknownSession(sessionId);
						await this.#cancelPromptForClose(record);
						await this.#disposeSessionRecord(record, reason);
					} catch (error) {
						logger.warn("Failed to clean up ACP session", { acpSessionId: sessionId, error });
					}
				}),
			);

			const initialSession = this.#initialSession;
			this.#initialSession = undefined;
			if (initialSession) {
				await this.#disposeStandaloneSession(initialSession, reason);
			}
		})();

		await this.#disposePromise;
	}
}
