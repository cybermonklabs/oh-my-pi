import { createSyntheticToolResultMessage, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON } from "../async/job-manager";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionReducer } from "./session-reducers";

export const TOOL_EXECUTION_START_CUSTOM_TYPE = "tool_execution_start";
export const SESSION_EXIT_CUSTOM_TYPE = "session_exit";
/** Persisted boundary between activations of a top-level session: a process start, or a switch to the session. */
export const SESSION_ACTIVATION_CUSTOM_TYPE = "session_activation";

/**
 * Records that a persisted root session became active, before it starts new work: `omp --restore`
 * goes on only with subagents active since the activation before its own (`task/restore.ts`).
 */
export function recordSessionActivation(manager: SessionManager): void {
	if (manager.getSessionFile()) manager.appendCustomEntry(SESSION_ACTIVATION_CUSTOM_TYPE);
}

/**
 * Compact projection of tool-call arguments persisted with the start marker.
 * The assistant message already carries the full arguments; this exists only
 * so `formatPendingToolCall` can name the command/path in resume warnings
 * without duplicating whole argument payloads into the session JSONL.
 */
export interface ToolArgumentSummary {
	command?: string;
	path?: string;
}

/** Persisted marker written before a tool implementation starts running. */
export interface ToolExecutionStartData {
	toolCallId: string;
	toolName: string;
	args?: ToolArgumentSummary;
	intent?: string;
	startedAt: string;
}

/** Tool call left without a matching toolResult at the end of a branch. */
export interface PendingToolCallDiagnostic {
	toolCallId?: string;
	toolName: string;
	args?: unknown;
	intent?: string;
	assistantTimestamp?: number;
	startedAt?: string;
}

/** Session shutdown marker written during normal and fatal process teardown. */
export interface SessionExitData {
	reason: string;
	kind: "normal" | "signal" | "fatal" | "process_exit";
	recordedAt: string;
	pendingToolCalls?: PendingToolCallDiagnostic[];
}

interface PendingToolCallRecord extends PendingToolCallDiagnostic {
	key: string;
}

interface ToolCallContent {
	type: "toolCall";
	id?: string;
	name?: string;
	arguments?: unknown;
}

export interface AssistantModelMetadata {
	api: AssistantMessage["api"];
	provider: string;
	model: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object") return false;
	return value !== null;
}
function isPendingToolCallDiagnostic(value: unknown): value is PendingToolCallDiagnostic {
	if (!isObject(value) || typeof value.toolName !== "string") return false;
	if ("toolCallId" in value && typeof value.toolCallId !== "string") return false;
	if ("intent" in value && typeof value.intent !== "string") return false;
	if ("assistantTimestamp" in value && typeof value.assistantTimestamp !== "number") return false;
	if ("startedAt" in value && typeof value.startedAt !== "string") return false;
	return true;
}

function readPendingToolCalls(value: unknown): PendingToolCallDiagnostic[] | undefined {
	if (!Array.isArray(value) || !value.every(isPendingToolCallDiagnostic)) return undefined;
	return value;
}

/** The `session_exit` record `entry` carries, or undefined when it is none or malformed. */
export function readSessionExit(entry: SessionEntry): SessionExitData | undefined {
	if (entry.type !== "custom" || entry.customType !== SESSION_EXIT_CUSTOM_TYPE || !isObject(entry.data)) {
		return undefined;
	}
	const { reason, kind, recordedAt } = entry.data;
	if (
		typeof reason !== "string" ||
		(kind !== "normal" && kind !== "signal" && kind !== "fatal" && kind !== "process_exit") ||
		typeof recordedAt !== "string"
	) {
		return undefined;
	}
	return {
		reason,
		kind,
		recordedAt,
		pendingToolCalls: readPendingToolCalls(entry.data.pendingToolCalls),
	};
}

/** Why an interrupted-turn abort record ends a turn its process never finished. */
export const INTERRUPTED_TURN_ERROR = "Previous OMP process exited before completing the turn.";

/** How exit recovery reads a branch whose last process may have died without recording its exit. */
export interface InterruptedTurnOptions {
	/**
	 * The branch's writer is gone even without a `session_exit` after its tail (a
	 * crash, SIGKILL or power loss records none): `omp --restore` says so.
	 */
	assumeExit?: boolean;
	/** The read's time (Unix ms): the time of an assumed exit. The clock's by default. */
	now?: number;
}

/** A turn its process left unfinished: the branch's last message and when the process ended. */
interface UnfinishedTurn {
	tail: AgentMessage;
	previousAssistant: AssistantMessage | undefined;
	recordedAt: string;
}

/**
 * The branch's last message and its index, after its last `/clear`
 * (`reset_boundary`): `/clear` ends the conversation before it. Undefined without one.
 */
export function conversationTail(
	entries: readonly SessionEntry[],
): { index: number; message: AgentMessage } | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type === "reset_boundary") return undefined;
		if (entry.type === "message") return { index, message: entry.message };
	}
	return undefined;
}

/**
 * The turn a branch's last process left unfinished: a non-terminal message tail
 * (a prompt or tool results the model never answered, tool calls without results)
 * followed by a process exit, recorded or (with `assumeExit`) assumed. A recorded
 * normal exit with nothing pending, a terminal assistant tail, and tool results that
 * close an aborted or failed turn leave nothing unfinished.
 */
function findUnfinishedTurn(
	entries: readonly SessionEntry[],
	options?: InterruptedTurnOptions,
): UnfinishedTurn | undefined {
	let exitIndex = -1;
	let exit: SessionExitData | undefined;
	for (let index = entries.length - 1; index >= 0; index--) {
		const candidate = readSessionExit(entries[index]!);
		if (!candidate) continue;
		exitIndex = index;
		exit = candidate;
		break;
	}

	// Nothing behind a `/clear` is unfinished.
	const last = conversationTail(entries);
	if (!last) return undefined;
	const { index: tailIndex, message: tail } = last;
	if (!exit || tailIndex > exitIndex) {
		if (!options?.assumeExit) return undefined;
		exit = {
			reason: "restore",
			kind: "process_exit",
			recordedAt: new Date(options?.now ?? Date.now()).toISOString(),
		};
	} else if (exit.kind === "normal" && !exit.pendingToolCalls?.length) {
		return undefined;
	}
	if (tail.role === "assistant" && !tail.content.some(isToolCallContent)) return undefined;

	let previousAssistant: AssistantMessage | undefined;
	for (let index = tailIndex; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		previousAssistant = entry.message;
		break;
	}
	if (
		tail.role === "toolResult" &&
		(previousAssistant?.stopReason === "error" || previousAssistant?.stopReason === "aborted")
	) {
		return undefined;
	}
	return { tail, previousAssistant, recordedAt: exit.recordedAt };
}

/** Whether `message` is the record exit recovery closed an unfinished turn with. */
export function isInterruptedTurnAbort(message: AgentMessage): boolean {
	return (
		message.role === "assistant" &&
		message.stopReason === "aborted" &&
		message.errorMessage === INTERRUPTED_TURN_ERROR
	);
}

/**
 * Whether `message` ended its turn because no request could resolve the
 * provider's key (`credentialUnavailable`), even after the turn's retries.
 * Nothing was sent and nobody chose to stop, so the turn stays unfinished. A
 * turn the provider refused or that failed otherwise does not carry the field.
 */
function isCredentialUnavailableTurn(message: AgentMessage): boolean {
	return message.role === "assistant" && message.stopReason === "error" && message.credentialUnavailable === true;
}

/**
 * Whether the branch's last turn ended because no request could resolve its
 * provider's key ({@link isCredentialUnavailableTurn}): its last message, after its
 * last `/clear`, is that marked error.
 */
export function endsOnCredentialUnavailableTurn(entries: readonly SessionEntry[]): boolean {
	const tail = conversationTail(entries);
	return tail !== undefined && isCredentialUnavailableTurn(tail.message);
}

/**
 * Whether `omp --restore` has a turn to go on with on this branch: one its last
 * process left unfinished ({@link findUnfinishedTurn}, the exit assumed), one exit
 * recovery already closed that nothing followed, not even a normal exit, or one
 * that ended because its key could not be resolved, whatever exit followed: a
 * worker exits normally on that turn, and nothing else would resume it. A turn
 * behind a `/clear` is never one: the user ended that conversation. Nor is one
 * the user stopped while it waited to retry: an aborted record follows its
 * failed attempt and ends it.
 */
export function hasRestorableTurn(entries: readonly SessionEntry[]): boolean {
	if (endsOnCredentialUnavailableTurn(entries)) return true;
	let normalExit = false;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type === "reset_boundary") return false;
		if (readSessionExit(entry)?.kind === "normal") normalExit = true;
		if (entry.type !== "message") continue;
		if (normalExit) return false;
		if (isInterruptedTurnAbort(entry.message)) return true;
		break;
	}
	return findUnfinishedTurn(entries, { assumeExit: true }) !== undefined;
}

/**
 * createInterruptedTurnAbortMessage returns a terminal assistant record when
 * the latest persisted process exit follows a non-terminal conversation tail
 * ({@link findUnfinishedTurn}; with `assumeExit`, also when no exit was recorded).
 */
export function createInterruptedTurnAbortMessage(
	entries: readonly SessionEntry[],
	fallbackModel?: AssistantModelMetadata,
	options?: InterruptedTurnOptions,
): AssistantMessage | undefined {
	const turn = findUnfinishedTurn(entries, options);
	if (!turn) return undefined;
	const model = turn.previousAssistant ?? fallbackModel;
	if (!model) return undefined;

	const recordedAt = Date.parse(turn.recordedAt);
	return createTurnAbortRecord(
		model,
		INTERRUPTED_TURN_ERROR,
		Number.isFinite(recordedAt) ? recordedAt : (options?.now ?? Date.now()),
	);
}

/**
 * State of {@link restorableTurnReducer}: the branch's last message after its last `/clear` as the recovery readers
 * read it, the newest assistant reply's model and stop reason, the newest exit record, and whether an exit, and a
 * normal one, follows that last message.
 */
export interface RestorableTurnState {
	tail?: {
		role: AgentMessage["role"];
		hasToolCalls: boolean;
		credentialUnavailable: boolean;
		interrupted: boolean;
	};
	assistant?: AssistantModelMetadata & { stopReason: AssistantMessage["stopReason"] };
	exit?: { kind: SessionExitData["kind"]; recordedAt: string; pending: boolean };
	exitAfterTail: boolean;
	normalAfterTail: boolean;
}

/**
 * What the recovery readers give: {@link hasRestorableTurn}, the model of the abort record
 * {@link createInterruptedTurnAbortMessage} writes, and its time after a recorded exit and with `assumeExit`.
 */
export interface RestorableTurnAnswer {
	restorable: boolean;
	model?: AssistantModelMetadata;
	recordedAbortAt?: number;
	assumedAbortAt?: number;
}

/** {@link hasRestorableTurn} and {@link createInterruptedTurnAbortMessage} as a fold over the branch. */
export const restorableTurnReducer: SessionReducer<RestorableTurnState, RestorableTurnAnswer> = {
	id: "core.restorable-turn",
	version: 1,
	scope: "path",
	retains: "the last message's role and flags, the newest reply's model and the newest exit record",
	init: () => ({ exitAfterTail: false, normalAfterTail: false }),
	step(state, entry) {
		if (entry.type === "reset_boundary") {
			delete state.tail;
			state.exitAfterTail = false;
			state.normalAfterTail = false;
		} else if (entry.type === "message") {
			const message = entry.message;
			state.tail = {
				role: message.role,
				hasToolCalls: message.role === "assistant" && message.content.some(isToolCallContent),
				credentialUnavailable: isCredentialUnavailableTurn(message),
				interrupted: isInterruptedTurnAbort(message),
			};
			if (message.role === "assistant") {
				state.assistant = {
					api: message.api,
					provider: message.provider,
					model: message.model,
					stopReason: message.stopReason,
				};
			}
			state.exitAfterTail = false;
			state.normalAfterTail = false;
		} else {
			const exit = readSessionExit(entry);
			if (!exit) return;
			state.exit = { kind: exit.kind, recordedAt: exit.recordedAt, pending: Boolean(exit.pendingToolCalls?.length) };
			state.exitAfterTail = state.tail !== undefined;
			if (exit.kind === "normal") state.normalAfterTail = true;
		}
	},
	read(state, now) {
		const { tail, assistant, exit } = state;
		const answer: RestorableTurnAnswer = { restorable: false };
		if (assistant) answer.model = { api: assistant.api, provider: assistant.provider, model: assistant.model };
		if (!tail) return answer;
		const unfinished =
			!(tail.role === "assistant" && !tail.hasToolCalls) &&
			!(tail.role === "toolResult" && (assistant?.stopReason === "error" || assistant?.stopReason === "aborted")) &&
			!(state.exitAfterTail && exit?.kind === "normal" && !exit.pending);
		if (unfinished) {
			const stamp = state.exitAfterTail && exit ? Date.parse(exit.recordedAt) : now;
			answer.assumedAbortAt = Number.isFinite(stamp) ? stamp : now;
			if (state.exitAfterTail) answer.recordedAbortAt = answer.assumedAbortAt;
		}
		answer.restorable = tail.credentialUnavailable || (!state.normalAfterTail && (tail.interrupted || unfinished));
		return answer;
	},
	validate: (state): state is RestorableTurnState =>
		isRecord(state) && typeof state.exitAfterTail === "boolean" && typeof state.normalAfterTail === "boolean",
};

/** The abort record {@link createInterruptedTurnAbortMessage} gives, from {@link restorableTurnReducer}'s answer. */
export function interruptedTurnAbortOf(
	answer: RestorableTurnAnswer,
	fallbackModel?: AssistantModelMetadata,
	options?: InterruptedTurnOptions,
): AssistantMessage | undefined {
	const timestamp = options?.assumeExit ? answer.assumedAbortAt : answer.recordedAbortAt;
	const model = answer.model ?? fallbackModel;
	return timestamp === undefined || !model
		? undefined
		: createTurnAbortRecord(model, INTERRUPTED_TURN_ERROR, timestamp);
}

/**
 * The assistant record that ends a turn as aborted: no content, no usage, written
 * under `model`'s identity, with `errorMessage` saying why the turn ended. Exit
 * recovery closes an interrupted turn with one; a retry the user stops closes its
 * turn with one too.
 */
export function createTurnAbortRecord(
	model: AssistantModelMetadata,
	errorMessage: string,
	timestamp: number,
): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.model,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "aborted",
		errorMessage,
		timestamp,
	};
}

/**
 * Whether an abort stops a turn or cuts it off (its process is going away), as the
 * reason the session's agent aborts with carries it to what runs under the turn: a
 * sync subagent's run follows its parent's turn.
 */
export type TurnAbortKind = "stop" | "cutOff";

/**
 * The field that marks the platform's own abort reason with its kind
 * ({@link plainTurnAbortReason}). The thread RPC carries an error's own fields,
 * enumerable or not, and rebuilds a `DOMException` named `AbortError` as one, so the
 * marked reason crosses a worker thread with its mark.
 */
const TURN_ABORT_KIND_FIELD = "turnAbortKind";

/**
 * The reason for an abort that gives none of its own: the platform's own abort
 * reason (a `DOMException` named `AbortError`, which every abort label reads as a
 * plain abort), marked with `kind`.
 */
export function plainTurnAbortReason(kind: TurnAbortKind): DOMException {
	const controller = new AbortController();
	controller.abort();
	const reason: DOMException = controller.signal.reason;
	Object.defineProperty(reason, TURN_ABORT_KIND_FIELD, { value: kind, configurable: true });
	return reason;
}

/**
 * The reason the jobs a session owns abort with as it ends, whose kind a subagent of
 * each job reads: a stop or a cut-off marks the platform's own abort reason with it
 * ({@link plainTurnAbortReason}); a shutdown, and an end that names no kind, give the
 * job manager's shutdown reason, which cuts them off, so the task executor parks their
 * subagents and `omp --restore` goes on with them.
 */
export function ownedJobsAbortReason(end: "shutdown" | TurnAbortKind | undefined): unknown {
	return end === "stop" || end === "cutOff" ? plainTurnAbortReason(end) : ASYNC_JOB_MANAGER_SHUTDOWN_REASON;
}

/**
 * The kind of abort a reason gives a turn. The interrupted-turn reason cuts the
 * turn off. Any other reason that carries its own text or identity stops it: other
 * text, a symbol, an error, a plain object. The platform's own abort reason (a
 * `DOMException` named `AbortError`) says its kind when it is marked
 * ({@link plainTurnAbortReason}); unmarked, like no reason at all, it cuts the turn
 * off: nothing tells it apart from a process going away.
 */
export function turnAbortKind(reason: unknown): TurnAbortKind {
	if (typeof reason === "string") return reason === INTERRUPTED_TURN_ERROR ? "cutOff" : "stop";
	if (typeof reason === "symbol") return "stop";
	if (typeof reason !== "object" || reason === null) return "cutOff";
	if (!(reason instanceof DOMException) || reason.name !== "AbortError") return "stop";
	return Reflect.get(reason, TURN_ABORT_KIND_FIELD) === "stop" ? "stop" : "cutOff";
}

/**
 * Whether a persisted process exit follows the branch's last message: the
 * branch's writer is gone, so resume recovery owns its interrupted tail.
 */
export function sessionExitFollowsLastMessage(entries: readonly SessionEntry[]): boolean {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type === "message") return false;
		if (readSessionExit(entry)) return true;
	}
	return false;
}

/**
 * The calls of a restored turn's cut-off batch that `omp --restore` does not run again, each with
 * the subagents it started: those restore relaunched now (`relaunched`), and those an earlier
 * restore already relaunched for it that are not running now (`ran`: the call's result on the
 * branch is that restore's skip, {@link isRestoreSkippedCallResult}).
 */
export interface RestoreSkippedCalls {
	relaunched?: Readonly<Record<string, readonly string[]>>;
	ran?: Readonly<Record<string, readonly string[]>>;
}

/** How every skip result {@link restoreSkippedCallReason} writes begins. */
const RESTORE_SKIPPED_CALL_PREFIX = "This call was cut off when the previous process ended and is not run again:";

/**
 * The flag a skip result's `details` carry (`{ [RESTORE_SKIPPED_CALL_DETAIL]: true }`): the session
 * sets it on the result of a call it did not run again, and {@link isRestoreSkippedCallResult}
 * reads only it, so no result text, which a tool or the model can write, reads as a skip.
 */
export const RESTORE_SKIPPED_CALL_DETAIL = "restoreSkippedCall";

/**
 * The result text of a cut-off call `omp --restore` does not run again because it started
 * subagents: those restore relaunched (`relaunched`), whose results arrive when they are done, and
 * those that ran before (`ran`), whose results did not reach the session. The call's other work
 * did not run: a call that started any subagent is not run again, so work it had not started yet
 * (a later item, the rest of a cell) is the model's to start again.
 */
export function restoreSkippedCallReason(relaunched: readonly string[], ran: readonly string[] = []): string {
	const parts: string[] = [];
	if (relaunched.length === 1) {
		parts.push(
			`Subagent ${relaunched[0]} it started was relaunched by --restore and goes on with its work. Its result arrives when it is done (as its own follow-up turn unless a \`wait\` takes it).`,
		);
	} else if (relaunched.length > 1) {
		parts.push(
			`Subagents ${relaunched.join(", ")} it started were relaunched by --restore and go on with their work. Each result arrives when it is done (as its own follow-up turn unless a \`wait\` takes it).`,
		);
	}
	if (ran.length === 1) {
		parts.push(
			`Subagent ${ran[0]} it started is not running: it ran before the previous process ended, and its result did not reach this session; read it with \`read agent://${ran[0]}\`.`,
		);
	} else if (ran.length > 1) {
		parts.push(
			`Subagents ${ran.join(", ")} it started are not running: they ran before the previous process ended, and their results did not reach this session; read each with \`read agent://<id>\`.`,
		);
	}
	return `${RESTORE_SKIPPED_CALL_PREFIX} ${parts.join(" ")} Do not start that work again. Any of this call's work that had not started when it was cut off did not run either: start that again if it is still needed.`;
}

/**
 * Whether `message` is the result a call `omp --restore` did not run again got: an error tool
 * result whose `details` carry {@link RESTORE_SKIPPED_CALL_DETAIL}. Its text
 * ({@link restoreSkippedCallReason}) is for the model and is not read.
 */
export function isRestoreSkippedCallResult(message: AgentMessage): boolean {
	if (message.role !== "toolResult" || !message.isError) return false;
	const { details } = message;
	return (
		typeof details === "object" &&
		details !== null &&
		(details as Record<string, unknown>)[RESTORE_SKIPPED_CALL_DETAIL] === true
	);
}

/** Pairs unresolved calls at the end of an interrupted turn with result messages. */
export function createInterruptedToolResults(
	entries: readonly SessionEntry[],
	context: "process-exit" | "fork" = "process-exit",
	now = Date.now(),
): ToolResultMessage[] {
	let tail: AgentMessage | undefined;
	let assistant: AssistantMessage | undefined;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type !== "message") continue;
		tail ??= entry.message;
		if (entry.message.role === "assistant") {
			assistant = entry.message;
			break;
		}
	}
	return interruptedToolResults(tail?.role, assistant, collectPendingToolCalls(entries), context, now);
}

/**
 * The results {@link createInterruptedToolResults} pairs with the calls of the newest assistant reply `assistant` that
 * are still `pending`, the newest message being of role `tailRole`, each stamped `now`.
 */
function interruptedToolResults(
	tailRole: AgentMessage["role"] | undefined,
	assistant: Pick<AssistantMessage, "content" | "stopReason"> | undefined,
	pending: readonly PendingToolCallDiagnostic[],
	context: "process-exit" | "fork",
	now: number,
): ToolResultMessage[] {
	if (!assistant || (context !== "fork" && tailRole !== "assistant" && tailRole !== "toolResult")) return [];
	const pendingById = new Map<string, PendingToolCallDiagnostic>();
	for (const call of pending) {
		if (call.toolCallId) pendingById.set(call.toolCallId, call);
	}
	const results: ToolResultMessage[] = [];
	for (const call of assistant.content) {
		if (call.type !== "toolCall" || !pendingById.has(call.id)) continue;
		const diagnostic = pendingById.get(call.id);
		if (context === "fork" && assistant.stopReason === "length" && diagnostic?.startedAt === undefined) {
			// A length stop retains its never-executed guard only without
			// persisted evidence that the parent entered tool execution.
			results.push(createSyntheticToolResultMessage(call, "length"));
			continue;
		}
		results.push({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [
				{
					type: "text",
					text:
						context === "fork"
							? "The parent session may still be running this tool; its outcome is unknown."
							: INTERRUPTED_TOOL_RESULT_TEXT,
				},
			],
			isError: true,
			timestamp: now,
		});
	}
	return results;
}

/** The text of each result exit recovery gives a call that its process left without one. */
const INTERRUPTED_TOOL_RESULT_TEXT = "Previous OMP process exited before this tool returned; its outcome is unknown.";

/**
 * Whether `message` is a result exit recovery wrote for a call its process left without one
 * ({@link createInterruptedToolResults}): a record of a cut-off turn, written when a later process
 * opened the session, not a turn the session took.
 */
export function isInterruptedToolResult(message: AgentMessage): boolean {
	if (message.role !== "toolResult" || message.isError !== true || message.content.length !== 1) return false;
	const [part] = message.content;
	return part?.type === "text" && part.text === INTERRUPTED_TOOL_RESULT_TEXT;
}

function isToolCallContent(value: unknown): value is ToolCallContent {
	if (!isObject(value)) return false;
	return value.type === "toolCall" && (typeof value.name === "string" || typeof value.id === "string");
}

/** Character cap for each summarized argument field. */
const ARGUMENT_SUMMARY_MAX_CHARS = 200;

function truncateSummaryField(value: string): string {
	return value.length > ARGUMENT_SUMMARY_MAX_CHARS ? `${value.slice(0, ARGUMENT_SUMMARY_MAX_CHARS)}…` : value;
}

/**
 * Project full tool-call arguments down to the fields the pending-tool-call
 * resume warning actually renders (`command`/`path`), truncated. Returns
 * `undefined` when the arguments carry neither, so callers can omit `args`
 * entirely instead of persisting an empty object.
 */
export function summarizeToolArguments(args: unknown): ToolArgumentSummary | undefined {
	if (!isObject(args)) return undefined;
	const summary: ToolArgumentSummary = {};
	if (typeof args.command === "string" && args.command.length > 0) {
		summary.command = truncateSummaryField(args.command);
	}
	if (typeof args.path === "string" && args.path.length > 0) {
		summary.path = truncateSummaryField(args.path);
	}
	return summary.command !== undefined || summary.path !== undefined ? summary : undefined;
}

/** The `tool_execution_start` marker `entry` holds; undefined for any other entry. */
function readToolExecutionStart(entry: SessionEntry): ToolExecutionStartData | undefined {
	if (entry.type !== "custom" || entry.customType !== TOOL_EXECUTION_START_CUSTOM_TYPE) return undefined;
	const data = entry.data;
	if (!isObject(data)) return undefined;
	if (typeof data.toolCallId !== "string" || typeof data.toolName !== "string") return undefined;
	const startedAt = typeof data.startedAt === "string" ? data.startedAt : entry.timestamp;
	const result: ToolExecutionStartData = {
		toolCallId: data.toolCallId,
		toolName: data.toolName,
		startedAt,
	};
	// Legacy sessions persisted full argument objects; project them down.
	if ("args" in data) {
		const args = summarizeToolArguments(data.args);
		if (args) result.args = args;
	}
	if (typeof data.intent === "string") result.intent = data.intent;
	return result;
}

function appendAssistantToolCalls(pending: Map<string, PendingToolCallRecord>, message: AgentMessage): void {
	if (message.role !== "assistant") return;
	const content = Array.isArray(message.content) ? message.content : [];
	const toolCalls: PendingToolCallRecord[] = [];
	for (let index = 0; index < content.length; index++) {
		const part = content[index];
		if (!isToolCallContent(part)) continue;
		const toolName = part.name ?? "unknown";
		const key = part.id ?? `assistant:${message.timestamp ?? "unknown"}:${index}:${toolName}`;
		const record: PendingToolCallRecord = {
			key,
			toolName,
		};
		if (typeof message.timestamp === "number") record.assistantTimestamp = message.timestamp;
		if (part.id) record.toolCallId = part.id;
		if ("arguments" in part) record.args = part.arguments;
		toolCalls.push(record);
	}
	pending.clear();
	for (const toolCall of toolCalls) pending.set(toolCall.key, toolCall);
}

function applyToolExecutionStart(pending: Map<string, PendingToolCallRecord>, marker: ToolExecutionStartData): void {
	const existing = pending.get(marker.toolCallId);
	if (existing) {
		existing.startedAt = marker.startedAt;
		// The assistant message carries the full arguments; the marker only has
		// the command/path projection. Keep the richer copy when present.
		existing.args ??= marker.args;
		if (marker.intent) existing.intent = marker.intent;
		return;
	}
	const record: PendingToolCallRecord = {
		key: marker.toolCallId,
		toolCallId: marker.toolCallId,
		toolName: marker.toolName,
		args: marker.args,
		startedAt: marker.startedAt,
	};
	if (marker.intent) record.intent = marker.intent;
	pending.set(marker.toolCallId, record);
}

function applyMessageEntry(pending: Map<string, PendingToolCallRecord>, message: AgentMessage): void {
	if (message.role === "toolResult") {
		const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
		if (toolCallId) pending.delete(toolCallId);
		return;
	}
	appendAssistantToolCalls(pending, message);
}

/**
 * Finds tool calls left pending at the end of a session branch. Each assistant
 * message replaces the pending set with its own calls, so the walk starts at
 * the last one and reads no entry before it.
 */
export function collectPendingToolCalls(entries: readonly SessionEntry[]): PendingToolCallDiagnostic[] {
	const pending = new Map<string, PendingToolCallRecord>();
	const start = Math.max(
		0,
		entries.findLastIndex(entry => entry.type === "message" && entry.message.role === "assistant"),
	);
	for (let index = start; index < entries.length; index++) stepPendingToolCalls(pending, entries[index]!);
	return withoutKeys(pending.values());
}

/** Applies `entry` to the calls pending at the end of the entries before it ({@link collectPendingToolCalls}). */
function stepPendingToolCalls(pending: Map<string, PendingToolCallRecord>, entry: SessionEntry): void {
	if (entry.type === "message") {
		applyMessageEntry(pending, entry.message);
		return;
	}
	const marker = readToolExecutionStart(entry);
	if (marker) applyToolExecutionStart(pending, marker);
}

function withoutKeys(records: Iterable<PendingToolCallRecord>): PendingToolCallDiagnostic[] {
	return [...records].map(({ key: _key, ...toolCall }) => toolCall);
}

/** Names the arguments in their short form, the only one a resume record keeps ({@link turnTailReducer}). */
function formatPendingToolCall(call: PendingToolCallDiagnostic): string {
	const parts = [call.toolName];
	if (call.toolCallId) parts.push(call.toolCallId);
	const args = summarizeToolArguments(call.args);
	if (args?.command) parts.push(`command \`${args.command}\``);
	else if (args?.path) parts.push(`path \`${args.path}\``);
	return parts.join(" ");
}

/**
 * Cuts the arguments of `call` to their short form in place: an empty object where they name no command or path, since
 * a start marker fills in the arguments of a call that has none ({@link applyToolExecutionStart}).
 */
function shortenArguments(call: PendingToolCallDiagnostic): void {
	if (call.args !== undefined && call.args !== null) call.args = summarizeToolArguments(call.args) ?? {};
}

/** Builds the resume warning shown when a prior branch ended mid-tool-call. */
export function describePendingToolCalls(entries: readonly SessionEntry[]): string | undefined {
	return pendingToolCallsWarning(collectPendingToolCalls(entries));
}

/** The warning {@link describePendingToolCalls} gives for `pending`; undefined when nothing is pending. */
function pendingToolCallsWarning(pending: readonly PendingToolCallDiagnostic[]): string | undefined {
	if (pending.length === 0) return undefined;
	const formatted = pending.map(formatPendingToolCall).join(", ");
	const noun = pending.length === 1 ? "tool call" : "tool calls";
	return `Previous session ended while ${pending.length} ${noun} remained pending: ${formatted}. The prior OMP process exited before recording tool result(s).`;
}

/**
 * State of {@link turnTailReducer}: the newest message's role, the newest assistant reply's tool calls without their
 * arguments and its stop reason, the calls still pending ({@link collectPendingToolCalls}, in order), the newest exit
 * record, and whether an exit record follows the newest message. The arguments of the pending calls, the exit record's
 * included, are in their short form ({@link summarizeToolArguments}): one call can write a file longer than a whole
 * resume record may be.
 */
export interface TurnTailState {
	tailRole?: AgentMessage["role"];
	assistant?: { stopReason: AssistantMessage["stopReason"]; content: AssistantMessage["content"] };
	pending: PendingToolCallRecord[];
	exit?: SessionExitData;
	exitFollows: boolean;
}

/** What the readers of a branch's interrupted end give. */
export interface TurnTailAnswer {
	/** {@link collectPendingToolCalls}, the arguments in their short form. */
	pendingToolCalls: PendingToolCallDiagnostic[];
	/** {@link describePendingToolCalls}. */
	pendingWarning: string | undefined;
	/** {@link createInterruptedToolResults} for the context the read names, each result stamped at the read. */
	interruptedToolResults: ToolResultMessage[];
	/** {@link sessionExitFollowsLastMessage}. */
	exitFollowsLastMessage: boolean;
	/** The newest exit record ({@link readSessionExit}), its calls' arguments in their short form. */
	exit: SessionExitData | undefined;
}

/**
 * The readers of a branch's interrupted end as a fold over the branch: the pending calls and their warning, the results
 * an interrupted turn's calls get, and the exit records. Read with the context of {@link createInterruptedToolResults}.
 */
export const turnTailReducer: SessionReducer<TurnTailState, TurnTailAnswer, "process-exit" | "fork" | undefined> = {
	id: "core.turn-tail",
	version: 2,
	scope: "path",
	retains:
		"the ids and names of the newest assistant reply's tool calls, the calls still pending and the newest exit " +
		"record, of a pending call's arguments the command and the path, each cut to a fixed length",
	init: () => ({ pending: [], exitFollows: false }),
	step(state, entry) {
		if (entry.type === "message") {
			state.tailRole = entry.message.role;
			state.exitFollows = false;
			if (entry.message.role === "assistant") {
				const content = entry.message.content.flatMap(block =>
					block.type === "toolCall" ? [{ type: block.type, id: block.id, name: block.name, arguments: {} }] : [],
				);
				state.assistant = { stopReason: entry.message.stopReason, content };
			}
		} else {
			const exit = readSessionExit(entry);
			if (exit) {
				// Copies: the calls are the entry's own.
				exit.pendingToolCalls = exit.pendingToolCalls?.map(call => ({ ...call }));
				exit.pendingToolCalls?.forEach(shortenArguments);
				state.exit = exit;
				state.exitFollows = true;
			}
		}
		if (entry.type !== "message" && readToolExecutionStart(entry) === undefined) return;
		const pending = new Map(state.pending.map(record => [record.key, record]));
		stepPendingToolCalls(pending, entry);
		state.pending = [...pending.values()];
		state.pending.forEach(shortenArguments);
	},
	read(state, now, context) {
		const pending = withoutKeys(state.pending);
		return {
			pendingToolCalls: pending,
			pendingWarning: pendingToolCallsWarning(pending),
			interruptedToolResults: interruptedToolResults(
				state.tailRole,
				state.assistant,
				pending,
				context ?? "process-exit",
				now,
			),
			exitFollowsLastMessage: state.exitFollows,
			exit: state.exit,
		};
	},
	validate: (state): state is TurnTailState =>
		isRecord(state) &&
		Array.isArray(state.pending) &&
		state.pending.every(record => isRecord(record) && typeof record.key === "string") &&
		typeof state.exitFollows === "boolean",
};
