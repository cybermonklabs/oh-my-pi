import { createSyntheticToolResultMessage, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { type AsyncJobManagerApi, formatAsyncJobLabel } from "../async/job-manager";
import { EVAL_STATE_CONTEXT_TYPE, isEvalStateContext } from "../eval/state";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON } from "../async/job-manager";
import {
	assistantToolCallContent,
	type ColdToolCall,
	type ColdToolStart,
	coldToolCallsMark,
	coldToolStartMark,
} from "./cold-message";
import {
	registerSessionEntryIndex,
	type SessionEntryIndexHooks,
	type SessionEntryIndexKind,
} from "./session-entry-indexes";
import { type JobResultData, jobResultOf } from "./transcript/tool-execution";
import type { CustomEntry, SessionEntry, SessionMessageEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionReducer } from "./session-reducers";

export const TOOL_EXECUTION_START_CUSTOM_TYPE = "tool_execution_start";
export const SESSION_EXIT_CUSTOM_TYPE = "session_exit";
/** Persisted boundary between activations of a top-level session. */
export const SESSION_ACTIVATION_CUSTOM_TYPE = "session_activation";

/** Record a persisted root session becoming active before it starts new work. */
export function recordSessionActivation(manager: SessionManager): void {
	if (manager.getSessionFile()) manager.appendCustomEntry(SESSION_ACTIVATION_CUSTOM_TYPE);
}

/**
 * Compact projection of tool-call arguments persisted with the start marker.
 * The assistant message already carries the full arguments; this exists only
 * so `appendArgumentSummary` can name the command/path in resume warnings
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

/**
 * Subagents `omp --restore` goes on with as background jobs, keyed by the id of the
 * parent's `task` call that spawned them. A restored turn whose cut-off batch holds
 * such a call must not replay it: the replay would spawn them a second time.
 */
export type ContinuingSubagents = Readonly<Record<string, readonly string[]>>;

/**
 * The `continuing` subagents spawned by a call of the branch's last tool batch since
 * its last user prompt: the batch a restored turn would otherwise replay.
 */
export function continuingFromLastBatch(entries: readonly SessionEntry[], continuing: ContinuingSubagents): string[] {
	return lastToolBatch(entries)?.callIds.flatMap(id => continuing[id] ?? []) ?? [];
}

/**
 * Whether a call of the branch's last tool batch since its last user prompt started
 * running (a `tool_execution_start` marker follows the batch). Its effects may have
 * landed even when its result did not, so a restored turn must not replay the batch.
 */
export function lastBatchStarted(entries: readonly SessionEntry[]): boolean {
	const batch = lastToolBatch(entries);
	if (!batch) return false;
	const callIds = new Set(batch.callIds);
	for (let index = batch.index + 1; index < entries.length; index++) {
		const marker = readToolExecutionStart(entries[index]!);
		if (marker && callIds.has(marker.toolCallId)) return true;
	}
	return false;
}

/** The branch's last tool batch since its last user prompt: its assistant entry's index and call ids. */
function lastToolBatch(entries: readonly SessionEntry[]): { index: number; callIds: string[] } | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") return undefined;
		if (message.role !== "assistant" || !message.content.some(isToolCallContent)) continue;
		const callIds: string[] = [];
		for (const part of message.content) {
			if (part.type === "toolCall") callIds.push(part.id);
		}
		return { index, callIds };
	}
	return undefined;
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
 * Index of the branch's tail: its last `message` entry, or -1. An eval runtime snapshot
 * that follows a completed answer (an assistant `stop`) is not the tail when nothing
 * that could start a turn came after that answer: an idle context rebuild (compaction,
 * pruning) persists one after a finished turn without starting another, so the answer
 * is the tail. Any other snapshot stays the tail, so a request that overflow recovery
 * was retrying (after Esc and `/retry`) still counts as unfinished, and so does a custom
 * message prompt (an extension's `triggerTurn`, which is a `custom_message` entry, not a
 * `message`) before or after the snapshot. A custom message after an answer with no
 * snapshot is not the tail, as before.
 */
function findTailIndex(entries: readonly SessionEntry[]): number {
	let snapshotIndex = -1;
	let customPrompt = false;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type === "reset_boundary") return snapshotIndex;
		if (entry.type === "custom_message") {
			if (entry.customType !== EVAL_STATE_CONTEXT_TYPE && !entry.excludeFromContext) customPrompt = true;
			continue;
		}
		if (entry.type !== "message") continue;
		if (isEvalStateContext(entry.message)) {
			if (snapshotIndex < 0) snapshotIndex = index;
			continue;
		}
		const finished = entry.message.role === "assistant" && entry.message.stopReason === "stop";
		return snapshotIndex >= 0 && (customPrompt || !finished) ? snapshotIndex : index;
	}
	return snapshotIndex;
}

/**
 * The current conversation's tail, with idle eval snapshots ignored as in
 * `findTailIndex`. Nothing before the last `/clear` can be its tail.
 */
export function conversationTail(
	entries: readonly SessionEntry[],
): { index: number; message: AgentMessage } | undefined {
	const index = findTailIndex(entries);
	const entry = index >= 0 ? entries[index] : undefined;
	return entry?.type === "message" ? { index, message: entry.message } : undefined;
}

/**
 * The turn a branch's last process left unfinished: a non-terminal message tail
 * ({@link findTailIndex}: a prompt or tool results the model never answered, tool calls
 * without results) followed by a process exit, recorded or (with `assumeExit`) assumed.
 * A recorded normal exit with nothing pending, a terminal assistant tail, and tool
 * results that close an aborted or failed turn leave nothing unfinished.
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
		if (entry.type === "reset_boundary") break;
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

/** Whether `entry` is a persisted eval runtime snapshot, in either entry form. */
function isEvalSnapshotEntry(entry: SessionEntry): boolean {
	if (entry.type === "message") return isEvalStateContext(entry.message);
	return entry.type === "custom_message" && entry.customType === EVAL_STATE_CONTEXT_TYPE;
}

/**
 * Whether the interrupted-turn abort at `abortIndex` is a false one: written by exit
 * recovery in releases that read a trailing idle eval snapshot as an unfinished tail.
 * Exit recovery writes its aborts without `completedAt`, which every live assistant
 * message gets, so an abort a live shutdown wrote is always genuine. A recovery abort
 * is false only when the record it follows is an eval snapshot (exits and other
 * bookkeeping between them aside) and the branch up to that snapshot, read as
 * {@link findUnfinishedTurn} reads it, had no turn to go on with.
 */
function isFalseAbortAfterSnapshot(entries: readonly SessionEntry[], abortIndex: number): boolean {
	const abort = entries[abortIndex]!;
	if (abort.type !== "message" || abort.message.role !== "assistant" || abort.message.completedAt !== undefined) {
		return false;
	}
	for (let index = abortIndex - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type === "reset_boundary") return false;
		if (entry.type !== "message" && entry.type !== "custom_message") continue;
		if (!isEvalSnapshotEntry(entry)) return false;
		return !hasRestorableTurn(entries.slice(0, index + 1));
	}
	return false;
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
 * process left unfinished, one exit recovery closed (unless it only closed an
 * idle eval snapshot), or a credential-unavailable turn even after a normal exit.
 * `/clear` ends the conversation; a stopped retry's aborted record ends its turn.
 */
export function hasRestorableTurn(entries: readonly SessionEntry[]): boolean {
	if (endsOnCredentialUnavailableTurn(entries)) return true;
	const tailIndex = conversationTail(entries)?.index ?? -1;
	for (let index = entries.length - 1; index > tailIndex; index--) {
		if (readSessionExit(entries[index]!)?.kind === "normal") return false;
	}
	const tail = tailIndex >= 0 ? entries[tailIndex]! : undefined;
	if (tail?.type === "message" && isInterruptedTurnAbort(tail.message)) {
		return !isFalseAbortAfterSnapshot(entries, tailIndex);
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

/** What {@link restorableTurnReducer} keeps of a message that can be the branch's tail ({@link findTailIndex}). */
interface RestorableTurnTail {
	role: AgentMessage["role"];
	hasToolCalls: boolean;
	credentialUnavailable: boolean;
	interrupted: boolean;
	/** An answer that stopped (`stop`): an eval runtime snapshot after it does not stand for the tail by itself. */
	finished: boolean;
	/** An interrupted-turn abort that closed only an idle eval snapshot ({@link isFalseAbortAfterSnapshot}). */
	falseAbort: boolean;
}

/** An eval runtime snapshot message as the branch's tail: nothing answered it. */
const EVAL_SNAPSHOT_TAIL: RestorableTurnTail = {
	role: "custom",
	hasToolCalls: false,
	credentialUnavailable: false,
	interrupted: false,
	finished: false,
	falseAbort: false,
};

/**
 * State of {@link restorableTurnReducer}. Since the branch's last `/clear`: the newest message that is no eval runtime
 * snapshot; whether a snapshot message, and a custom message that can start a turn, follow it, from which
 * {@link findTailIndex} takes the tail; whether an exit record, and a normal one, follows that message, and the newest
 * snapshot; the newest assistant reply's model and stop reason; whether the newest message or custom message is a
 * snapshot, and whether the branch up to it had a turn to go on with ({@link isFalseAbortAfterSnapshot}). Over the
 * whole branch: the newest exit record.
 */
export interface RestorableTurnState {
	message?: RestorableTurnTail;
	snapshot: boolean;
	customPrompt: boolean;
	exitAfterMessage: boolean;
	normalAfterMessage: boolean;
	exitAfterSnapshot: boolean;
	normalAfterSnapshot: boolean;
	assistant?: AssistantModelMetadata & { stopReason: AssistantMessage["stopReason"] };
	exit?: { kind: SessionExitData["kind"]; recordedAt: string; pending: boolean };
	afterSnapshot: boolean;
	snapshotRestorable: boolean;
}

/** The flags of a {@link RestorableTurnState} with no conversation since the last `/clear`. */
function emptyRestorableTurn(): RestorableTurnState {
	return {
		snapshot: false,
		customPrompt: false,
		exitAfterMessage: false,
		normalAfterMessage: false,
		exitAfterSnapshot: false,
		normalAfterSnapshot: false,
		afterSnapshot: false,
		snapshotRestorable: false,
	};
}

/** The tail {@link findTailIndex} gives of the branch `state` folds, with whether an exit and a normal one follow it. */
function restorableTail(
	state: RestorableTurnState,
): { tail: RestorableTurnTail; exitAfter: boolean; normalAfter: boolean } | undefined {
	if (state.snapshot && (state.customPrompt || !state.message?.finished)) {
		return { tail: EVAL_SNAPSHOT_TAIL, exitAfter: state.exitAfterSnapshot, normalAfter: state.normalAfterSnapshot };
	}
	return (
		state.message && { tail: state.message, exitAfter: state.exitAfterMessage, normalAfter: state.normalAfterMessage }
	);
}

/**
 * Whether the tail `at` is a turn its process left unfinished ({@link findUnfinishedTurn}) once that process ended: a
 * normal exit after it with nothing pending finishes it.
 */
function unfinishedTail(state: RestorableTurnState, at: { tail: RestorableTurnTail; exitAfter: boolean }): boolean {
	const { tail, exitAfter } = at;
	const { assistant, exit } = state;
	return (
		!(tail.role === "assistant" && !tail.hasToolCalls) &&
		!(tail.role === "toolResult" && (assistant?.stopReason === "error" || assistant?.stopReason === "aborted")) &&
		!(exitAfter && exit?.kind === "normal" && !exit.pending)
	);
}

/** {@link hasRestorableTurn} of the branch `state` folds. */
function restorableOf(state: RestorableTurnState, at = restorableTail(state)): boolean {
	if (!at) return false;
	const { tail, normalAfter } = at;
	return (
		tail.credentialUnavailable || (!normalAfter && (tail.interrupted ? !tail.falseAbort : unfinishedTail(state, at)))
	);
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
	version: 2,
	scope: "path",
	retains:
		"since the last /clear: the newest message that is no eval snapshot and its flags, whether a snapshot and a " +
		"custom message prompt follow it, whether exit records follow it and the newest snapshot, the newest reply's " +
		"model, and whether the branch up to a snapshot just before was restorable; the newest exit record",
	init: emptyRestorableTurn,
	step(state, entry) {
		if (entry.type === "reset_boundary") {
			delete state.message;
			delete state.assistant;
			Object.assign(state, emptyRestorableTurn());
		} else if (entry.type === "message") {
			const message = entry.message;
			if (isEvalStateContext(message)) {
				state.snapshot = true;
				state.exitAfterSnapshot = false;
				state.normalAfterSnapshot = false;
				state.afterSnapshot = true;
				state.snapshotRestorable = restorableOf(state);
				return;
			}
			const interrupted = isInterruptedTurnAbort(message);
			state.message = {
				role: message.role,
				hasToolCalls: message.role === "assistant" && assistantToolCallContent(entry).some(isToolCallContent),
				credentialUnavailable: isCredentialUnavailableTurn(message),
				interrupted,
				finished: message.role === "assistant" && message.stopReason === "stop",
				falseAbort:
					interrupted &&
					message.role === "assistant" &&
					message.completedAt === undefined &&
					state.afterSnapshot &&
					!state.snapshotRestorable,
			};
			if (message.role === "assistant") {
				state.assistant = {
					api: message.api,
					provider: message.provider,
					model: message.model,
					stopReason: message.stopReason,
				};
			}
			state.snapshot = false;
			state.customPrompt = false;
			state.exitAfterMessage = false;
			state.normalAfterMessage = false;
			state.afterSnapshot = false;
		} else if (entry.type === "custom_message") {
			if (entry.customType === EVAL_STATE_CONTEXT_TYPE) {
				state.afterSnapshot = true;
				state.snapshotRestorable = restorableOf(state);
			} else {
				state.afterSnapshot = false;
				if (!entry.excludeFromContext) state.customPrompt = true;
			}
		} else {
			const exit = readSessionExit(entry);
			if (!exit) return;
			state.exit = { kind: exit.kind, recordedAt: exit.recordedAt, pending: Boolean(exit.pendingToolCalls?.length) };
			state.exitAfterMessage = true;
			state.exitAfterSnapshot = true;
			if (exit.kind === "normal") {
				state.normalAfterMessage = true;
				state.normalAfterSnapshot = true;
			}
		}
	},
	read(state, now) {
		const { assistant, exit } = state;
		const answer: RestorableTurnAnswer = { restorable: false };
		if (assistant) answer.model = { api: assistant.api, provider: assistant.provider, model: assistant.model };
		const at = restorableTail(state);
		if (!at) return answer;
		if (unfinishedTail(state, at)) {
			const stamp = at.exitAfter && exit ? Date.parse(exit.recordedAt) : now;
			answer.assumedAbortAt = Number.isFinite(stamp) ? stamp : now;
			if (at.exitAfter) answer.recordedAbortAt = answer.assumedAbortAt;
		}
		answer.restorable = restorableOf(state, at);
		return answer;
	},
	validate: (state): state is RestorableTurnState =>
		isRecord(state) &&
		(state.message === undefined || isRecord(state.message)) &&
		[
			state.snapshot,
			state.customPrompt,
			state.exitAfterMessage,
			state.normalAfterMessage,
			state.exitAfterSnapshot,
			state.normalAfterSnapshot,
			state.afterSnapshot,
			state.snapshotRestorable,
		].every(flag => typeof flag === "boolean"),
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

/** Adds the child's receipt to a failed call before the model sees the restored turn. */
export function restoreSkippedCallResult(
	result: ToolResultMessage,
	options: RestoreSkippedCalls,
): ToolResultMessage | undefined {
	if (!result.isError) return undefined;
	const relaunched = options.relaunched?.[result.toolCallId] ?? [];
	const ran = options.ran?.[result.toolCallId] ?? [];
	if (relaunched.length === 0 && ran.length === 0) return undefined;
	const details: Record<string, unknown> = {
		...(isRecord(result.details) ? result.details : {}),
		[RESTORE_SKIPPED_CALL_DETAIL]: true,
	};
	// A call known to have started children cannot also be proven never run.
	delete details.__synthetic;
	delete details.executed;
	if (details.mcpOutcome === "not_sent") delete details.mcpOutcome;
	return {
		...result,
		content: [
			{ type: "text", text: restoreSkippedCallReason(relaunched, ran) },
			...(isRestoreSkippedCallResult(result) ? result.content.slice(1) : result.content),
		],
		details,
	};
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
	assistant:
		| {
				readonly stopReason: AssistantMessage["stopReason"];
				readonly content: readonly (AssistantMessage["content"][number] | TailToolCall)[];
		  }
		| undefined,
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
			// persisted evidence that the parent entered tool execution. The
			// guard names the call by id and name alone, all the tail keeps of it.
			results.push(
				createSyntheticToolResultMessage(
					{ type: "toolCall", id: call.id, name: call.name, arguments: {} },
					"length",
				),
			);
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
							? "Owned by the parent session, which may still be running this tool; its outcome is unknown."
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

/**
 * When each tool call among `entries` began running (wall-clock ms), by call id, from its
 * `tool_execution_start` marker: a transcript rebuild times the replayed call's run from it.
 */
export function toolExecutionStartTimes(entries: readonly SessionEntry[]): Map<string, number> {
	const starts = new Map<string, number>();
	for (const entry of entries) {
		const start = readToolExecutionStart(entry);
		if (!start) continue;
		const at = Date.parse(start.startedAt);
		if (Number.isFinite(at)) starts.set(start.toolCallId, at);
	}
	return starts;
}

/**
 * When each of the calls `ids` began running (wall-clock ms): its newest start marker that names a time on `branch` at
 * or after position `from`, as {@link toolExecutionStartTimes} over that part of the branch answers. The walk runs back
 * from the branch's end and stops once every call asked for has its marker, or at `from`: a call whose newest marker
 * lies further back, or that has none on that part of the branch, makes it read further, up to the whole range. A
 * replay therefore asks only for calls the index says may have a marker ({@link ToolFactsIndex.started}).
 */
export function toolStartTimesOnBranch(
	branch: readonly SessionEntry[],
	from: number,
	ids: Iterable<string>,
): Map<string, number> {
	const wanted = new Set(ids);
	const starts = new Map<string, number>();
	for (let index = branch.length - 1; index >= from && wanted.size > 0; index--) {
		const start = readToolExecutionStart(branch[index]!);
		if (!start || !wanted.has(start.toolCallId)) continue;
		const at = Date.parse(start.startedAt);
		if (!Number.isFinite(at)) continue;
		starts.set(start.toolCallId, at);
		wanted.delete(start.toolCallId);
	}
	return starts;
}

/** A settled job frame of a tool call, at its entry's place in file order. */
interface JobFact {
	readonly id: string;
	readonly position: number;
	readonly entry: SessionEntry;
	readonly value: JobResultData;
}

/**
 * The call ids start markers named, kept as 64-bit keys (two 32-bit hashes under different seeds) in an open-addressed
 * table that doubles past three quarters full: 11 to 21 bytes a call, in memory the collector does not trace, where a
 * Set of the ids holds a slot of 40 bytes or more. An id no marker named tests as present only if its key equals a
 * named id's: if the two words behave as independent uniform hashes, about once in 2 × 10^14 such ids at 100,000
 * calls. Such an id would stay present for the session, and every replay's walk would read the whole selected range
 * for it, cold starts too large for their marks from the store; a 32-bit key would do so about once in 40,000 under the
 * same approximation. An id a marker named always tests as present.
 */
class CallIdHashes {
	/** Slot `i` holds a key's words at `2 * i` and `2 * i + 1`; a first word of 0 marks it empty. */
	#slots = new Uint32Array(32);
	#count = 0;

	add(id: string): void {
		if (!placeKey(this.#slots, firstWord(id), secondWord(id))) return;
		this.#count++;
		if (this.#count * 8 <= this.#slots.length * 3) return;
		const old = this.#slots;
		this.#slots = new Uint32Array(old.length * 2);
		for (let at = 0; at < old.length; at += 2) if (old[at] !== 0) placeKey(this.#slots, old[at]!, old[at + 1]!);
	}

	has(id: string): boolean {
		const slots = this.#slots;
		const mask = slots.length / 2 - 1;
		const first = firstWord(id);
		let second: number | undefined;
		for (let at = first & mask; slots[2 * at] !== 0; at = (at + 1) & mask) {
			if (slots[2 * at] === first && slots[2 * at + 1] === (second ??= secondWord(id))) return true;
		}
		return false;
	}
}

const SECOND_WORD_SEED = 0x9e3779b9;

/** The first word of `id`'s key; never 0, which marks an empty slot. */
function firstWord(id: string): number {
	return Bun.hash.xxHash32(id, 0) || 1;
}

function secondWord(id: string): number {
	return Bun.hash.xxHash32(id, SECOND_WORD_SEED);
}

function placeKey(slots: Uint32Array, first: number, second: number): boolean {
	const mask = slots.length / 2 - 1;
	let at = first & mask;
	while (slots[2 * at] !== 0) {
		if (slots[2 * at] === first && slots[2 * at + 1] === second) return false;
		at = (at + 1) & mask;
	}
	slots[2 * at] = first;
	slots[2 * at + 1] = second;
	return true;
}

/**
 * The settled job frames of a session (`job_result`) by call id, and the call ids its start markers name, as the
 * session manager keeps them current ({@link SessionEntryIndexHooks}). Each call id keeps all its valid frames in file
 * order, so a reader can take the newest of all, as `jobResults` over every entry does, or the newest from a place in
 * the file on. A call id is unique only within one run (a retry runs the same call again under it), so the newest of
 * all can belong to an earlier attempt, as it does for that walk. Only a background job that settled after its call
 * returned writes a frame. The index keeps a 64-bit hash of each observed started id ({@link CallIdHashes}), rather than
 * a start-fact object or the id itself; it finds the position of an entry an in-place change turns into a frame in the
 * list it is over.
 *
 * An entry written in place must be announced to the manager (`patchEntries`, `updateEntryBody`, or a change notice
 * that names no target); an unannounced write is not seen.
 */
export class ToolFactsIndex implements SessionEntryIndexHooks {
	readonly #jobs = new Map<string, JobFact[]>();
	/** Each frame's fact, by its entry: a change can move it. */
	readonly #frames = new Map<SessionEntry, JobFact>();
	/**
	 * Each call id a start marker that names a time was noted for: the calls a replay looks for the start of. A change
	 * takes none out, so an id the session no longer holds a marker of only makes a replay's walk run further.
	 */
	readonly #started = new CallIdHashes();
	/** The list this index is over: an entry a change makes a frame is placed by its position there. */
	readonly #entries: readonly SessionEntry[];
	/**
	 * How many entries of `#entries`, from the first, were noted: once fresh instances over the same list replace this
	 * one, the entries appended to it are theirs.
	 */
	#notedCount = 0;

	constructor(entries: readonly SessionEntry[]) {
		this.#entries = entries;
	}

	/** The index of `entries` (file order), for a list no session manager keeps one of. */
	static of(entries: readonly SessionEntry[]): ToolFactsIndex {
		const index = new ToolFactsIndex(entries);
		for (let position = 0; position < entries.length; position++) index.note(entries[position]!, position);
		return index;
	}

	note(entry: SessionEntry, position: number): void {
		this.#notedCount = position + 1;
		this.#noteStart(entry);
		const value = jobResultOf(entry);
		if (value) this.#keep(entry, position, value);
	}

	changed(entry: SessionEntry): void {
		this.#noteStart(entry);
		const held = this.#frames.get(entry);
		if (held) {
			dropFact(this.#jobs, held);
			this.#frames.delete(entry);
		}
		const value = jobResultOf(entry);
		if (!value) return;
		const noted = this.#notedCount;
		// A start of -1 would search the whole list: an instance that noted no entry places none.
		const position = held?.position ?? (noted === 0 ? -1 : this.#entries.lastIndexOf(entry, noted - 1));
		if (position !== -1) this.#keep(entry, position, value);
	}

	/** Call `id`'s newest settled job frame, of all (`jobResults`), or at or after file position `from`. */
	job(id: string, from?: number): JobResultData | undefined {
		const newest = this.#jobs.get(id)?.at(-1);
		return newest && (from === undefined || newest.position >= from) ? newest.value : undefined;
	}

	/**
	 * Whether a start marker of call `id` that names a time was noted, now or before a change ({@link #started}); true
	 * also for an id whose 64-bit key equals a noted one's, about once in 2 × 10^14 ids at 100,000 calls if the two words
	 * behave as independent uniform hashes.
	 */
	started(id: string): boolean {
		return this.#started.has(id);
	}

	/**
	 * The frames of the calls `ids` as they stand now, which later changes leave as they are: a replay draws every card
	 * from the session as it stood when the replay began. `from` bounds them as {@link job} does.
	 */
	snapshot(ids: Iterable<string>, from?: number): ReadonlyMap<string, JobResultData> {
		const jobs = new Map<string, JobResultData>();
		for (const id of ids) {
			const job = this.job(id, from);
			if (job) jobs.set(id, job);
		}
		return jobs;
	}

	#keep(entry: SessionEntry, position: number, value: JobResultData): void {
		const fact = { id: value.toolCallId, position, entry, value };
		keepFact(this.#jobs, fact);
		this.#frames.set(entry, fact);
	}

	#noteStart(entry: SessionEntry): void {
		const start = readToolExecutionStart(entry);
		if (start && Number.isFinite(Date.parse(start.startedAt))) this.#started.add(start.toolCallId);
	}
}

/** Put `fact` among its call's facts in file order: at the end for an append, at its place for a changed entry. */
function keepFact(facts: Map<string, JobFact[]>, fact: JobFact): void {
	let list = facts.get(fact.id);
	if (!list) facts.set(fact.id, (list = []));
	let at = list.length;
	while (at > 0 && list[at - 1]!.position > fact.position) at--;
	list.splice(at, 0, fact);
}

function dropFact(facts: Map<string, JobFact[]>, fact: JobFact): void {
	const list = facts.get(fact.id);
	if (!list) return;
	const at = list.indexOf(fact);
	if (at !== -1) list.splice(at, 1);
	if (list.length === 0) facts.delete(fact.id);
}

/** The kind each session manager keeps a {@link ToolFactsIndex} of. */
export const toolFactsIndex: SessionEntryIndexKind<ToolFactsIndex> = {
	id: "core.tool-facts",
	create: entries => new ToolFactsIndex(entries),
};
registerSessionEntryIndex(toolFactsIndex);

/**
 * The `tool_execution_start` marker `entry` holds: for a cold marker from its mark, so no record is read but for the
 * `args` of one, read back as they are read ({@link startOfMark}); undefined for any other entry.
 */
export function readToolExecutionStart(entry: SessionEntry): ToolExecutionStartData | undefined {
	if (entry.type !== "custom" || entry.customType !== TOOL_EXECUTION_START_CUSTOM_TYPE) return undefined;
	const mark = coldToolStartMark(entry);
	if (mark === null) return undefined;
	if (mark !== undefined) return startOfMark(mark, entry);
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

/**
 * The start cold marker `marker` holds, from `mark`, a new object at each read of the mark ({@link coldToolStartMark}),
 * finished in place: its time is the marker's `timestamp` as it is now where its data names none, and its `args` come
 * from the store when they are read. Only the rebuild of a pending call reads them: it does so as it steps a marker of a
 * call with no arguments from an assistant turn, even if a later entry settles that call. The tool facts index, as it
 * notes the call id a marker names, and a transcript replay's start walk read none.
 */
function startOfMark(mark: ColdToolStart, marker: CustomEntry): ToolExecutionStartData {
	const start: Partial<ToolExecutionStartData> & { argsStored?: true } = mark;
	start.startedAt ??= marker.timestamp;
	if (start.argsStored) {
		delete start.argsStored;
		Object.defineProperty(start, "args", {
			get: () => {
				const data = marker.data;
				return isObject(data) && "args" in data ? summarizeToolArguments(data.args) : undefined;
			},
			enumerable: true,
			configurable: true,
		});
	}
	return start as ToolExecutionStartData;
}

/**
 * The `arguments` of a call of a cold turn, which the turn's record holds and its mark does not (`COLD_TOOL_CALLS` in
 * `cold-message.ts`): a pending call holds this in their place, so a fold over a branch reads them back only for the
 * calls still pending at its end, as their answer is read out ({@link withoutKeys}) or its state stored (`toJSON`).
 */
class StoredToolArguments {
	readonly #turn: SessionMessageEntry;
	readonly #index: number;

	constructor(turn: SessionMessageEntry, index: number) {
		this.#turn = turn;
		this.#index = index;
	}

	read(): unknown {
		const { message } = this.#turn;
		const call: unknown = message.role === "assistant" ? message.content[this.#index] : undefined;
		return isObject(call) ? call.arguments : undefined;
	}

	toJSON(): unknown {
		return this.read();
	}
}

/**
 * Replace the calls pending with those of an assistant turn's `content`; `stored`, the cold turn whose mark `content`
 * is, holds their arguments ({@link StoredToolArguments}).
 */
function appendAssistantToolCalls(
	pending: Map<string, PendingToolCallRecord>,
	timestamp: unknown,
	content: readonly unknown[],
	stored: SessionMessageEntry | undefined,
): void {
	const toolCalls: PendingToolCallRecord[] = [];
	for (let index = 0; index < content.length; index++) {
		const part = content[index];
		if (!isToolCallContent(part)) continue;
		const toolName = part.name ?? "unknown";
		const key = part.id ?? `assistant:${timestamp ?? "unknown"}:${index}:${toolName}`;
		const record: PendingToolCallRecord = {
			key,
			toolName,
		};
		if (typeof timestamp === "number") record.assistantTimestamp = timestamp;
		if (part.id) record.toolCallId = part.id;
		if (stored) record.args = new StoredToolArguments(stored, index);
		else if ("arguments" in part) record.args = part.arguments;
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

/**
 * Applies message entry `entry`. `mark` is its tool calls mark ({@link coldToolCallsMark}), read once by the caller,
 * where `entry` is a cold assistant turn that has one: its calls' arguments then stay in the turn's record.
 */
function applyMessageEntry(
	pending: Map<string, PendingToolCallRecord>,
	entry: SessionMessageEntry,
	mark: readonly (ColdToolCall | null)[] | undefined,
): void {
	const { message } = entry;
	if (message.role === "toolResult") {
		const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
		if (toolCallId) pending.delete(toolCallId);
		return;
	}
	if (message.role !== "assistant") return;
	const content = mark ?? message.content;
	appendAssistantToolCalls(
		pending,
		message.timestamp,
		Array.isArray(content) ? content : [],
		mark === undefined ? undefined : entry,
	);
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
		applyMessageEntry(pending, entry, entry.message.role === "assistant" ? coldToolCallsMark(entry) : undefined);
		return;
	}
	const marker = readToolExecutionStart(entry);
	if (marker) applyToolExecutionStart(pending, marker);
}

function withoutKeys(records: Iterable<PendingToolCallRecord>): PendingToolCallDiagnostic[] {
	return [...records].map(({ key: _key, ...toolCall }) =>
		toolCall.args instanceof StoredToolArguments ? { ...toolCall, args: toolCall.args.read() } : toolCall,
	);
}

function appendArgumentSummary(parts: string[], args: unknown): void {
	if (!isObject(args)) return;
	const command = args.command;
	if (typeof command === "string" && command.length > 0) {
		parts.push(`command \`${command}\``);
		return;
	}
	const path = args.path;
	if (typeof path === "string" && path.length > 0) parts.push(`path \`${path}\``);
}

function formatPendingToolCall(call: PendingToolCallDiagnostic): string {
	const parts = [call.toolName];
	if (call.toolCallId) parts.push(call.toolCallId);
	appendArgumentSummary(parts, call.args);
	return parts.join(" ");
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

interface InterruptedBashJob {
	id: string;
	label: string;
}

function isSettledJobStatus(status: unknown): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

function forgetSettledJob(value: unknown, running: Map<string, InterruptedBashJob>, delivered = false): void {
	if (!isObject(value)) return;
	const id = typeof value.id === "string" ? value.id : typeof value.jobId === "string" ? value.jobId : undefined;
	if (id && (delivered || isSettledJobStatus(value.status))) running.delete(id);
}

/** Remove jobs whose persisted delivery/snapshot already established a terminal outcome. */
function forgetSettledJobDetails(details: unknown, running: Map<string, InterruptedBashJob>, delivered = false): void {
	if (!isObject(details)) return;
	if (Array.isArray(details.jobs)) {
		for (const job of details.jobs) forgetSettledJob(job, running, delivered);
	}
	if (delivered) forgetSettledJob(details, running, true);
	if (!isObject(details.proc)) return;
	if (Array.isArray(details.proc.jobs)) {
		for (const job of details.proc.jobs) forgetSettledJob(job, running);
	}
	forgetSettledJob(details.proc.job, running);
}

/**
 * Recreate terminal rows for background bash jobs the previous process left
 * without a persisted outcome. Leaving these ids absent makes a replayed `wait`
 * and `proc://` falsely report that the jobs never existed, while the previous
 * process may have exited abruptly (e.g. SIGKILL) before stopping external
 * subprocesses, so the job's outcome is reported as unknown rather than
 * guaranteed terminated. Ordinary async-result, wait/cancel and proc snapshots
 * settle their rows and prevent a false process-exit failure.
 */
export function restoreTerminatedBashJobs(
	entries: readonly SessionEntry[],
	manager: AsyncJobManagerApi,
	ownerId: string | undefined,
): void {
	const commands = new Map<string, string>();
	const running = new Map<string, InterruptedBashJob>();
	for (const entry of entries) {
		if (entry.type === "custom_message") {
			if (entry.customType === "async-result") forgetSettledJobDetails(entry.details, running, true);
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant") {
			const content = Array.isArray(message.content) ? message.content : [];
			for (const call of content) {
				if (call.type !== "toolCall" || call.name !== "bash" || !isObject(call.arguments)) continue;
				if (typeof call.arguments.command === "string") {
					const label = formatAsyncJobLabel(call.arguments.command);
					if (label.length > 0) commands.set(call.id, label);
				}
			}
			continue;
		}
		if (message.role === "toolResult") {
			const details = message.details;
			if (message.toolName === "bash" && isObject(details) && isObject(details.async)) {
				const async = details.async;
				if (async.type === "bash" && typeof async.jobId === "string") {
					if (async.state === "running") {
						running.set(async.jobId, {
							id: async.jobId,
							label: commands.get(message.toolCallId) ?? async.jobId,
						});
					} else if (isSettledJobStatus(async.state)) {
						running.delete(async.jobId);
					}
				}
			}
			forgetSettledJobDetails(details, running);
			continue;
		}
		if (message.role === "custom" && message.customType === "async-result") {
			forgetSettledJobDetails(message.details, running, true);
		}
	}

	for (const job of running.values()) {
		if (manager.getJob(job.id)) continue;
		manager.publishFailed(
			"bash",
			job.label,
			`Previous OMP process exited before background job ${job.id} delivered its final result; its outcome is unknown. Its subprocess may still be running or may have partially completed — verify before rerunning.`,
			{ id: job.id, ownerId },
		);
	}
}

/** What {@link turnTailReducer} keeps of a call of the newest assistant reply: what its answers read of the call. */
type TailToolCall = Pick<ToolCall, "type" | "id" | "name">;

/**
 * State of {@link turnTailReducer}: the newest message's role, the newest assistant reply's tool calls and stop
 * reason, the calls still pending ({@link collectPendingToolCalls}, in order), the newest exit record, and whether an
 * exit record follows the newest message.
 */
export interface TurnTailState {
	tailRole?: AgentMessage["role"];
	assistant?: { stopReason: AssistantMessage["stopReason"]; content: TailToolCall[] };
	pending: PendingToolCallRecord[];
	exit?: SessionExitData;
	exitFollows: boolean;
}

/** What the readers of a branch's interrupted end give. */
export interface TurnTailAnswer {
	/** {@link collectPendingToolCalls}. */
	pendingToolCalls: PendingToolCallDiagnostic[];
	/** {@link describePendingToolCalls}. */
	pendingWarning: string | undefined;
	/** {@link createInterruptedToolResults} for the context the read names, each result stamped at the read. */
	interruptedToolResults: ToolResultMessage[];
	/** {@link sessionExitFollowsLastMessage}. */
	exitFollowsLastMessage: boolean;
	/** The newest exit record ({@link readSessionExit}). */
	exit: SessionExitData | undefined;
}

/**
 * The readers of a branch's interrupted end as a fold over the branch: the pending calls and their warning, the results
 * an interrupted turn's calls get, and the exit records. Read with the context of {@link createInterruptedToolResults}.
 */
export const turnTailReducer: SessionReducer<TurnTailState, TurnTailAnswer, "process-exit" | "fork" | undefined> = {
	id: "core.turn-tail",
	version: 1,
	scope: "path",
	retains: "the newest assistant reply's tool calls, the calls still pending and the newest exit record",
	init: () => ({ pending: [], exitFollows: false }),
	step(state, entry) {
		let mark: readonly (ColdToolCall | null)[] | undefined;
		if (entry.type === "message") {
			state.tailRole = entry.message.role;
			state.exitFollows = false;
			if (entry.message.role === "assistant") {
				mark = coldToolCallsMark(entry);
				const content: TailToolCall[] = [];
				for (const block of mark ?? entry.message.content) {
					if (block?.type === "toolCall") content.push({ type: "toolCall", id: block.id, name: block.name });
				}
				state.assistant = { stopReason: entry.message.stopReason, content };
			}
		} else {
			const exit = readSessionExit(entry);
			if (exit) {
				state.exit = exit;
				state.exitFollows = true;
			}
		}
		const marker = entry.type === "message" ? undefined : readToolExecutionStart(entry);
		if (entry.type !== "message" && marker === undefined) return;
		const pending = new Map(state.pending.map(record => [record.key, record]));
		if (entry.type === "message") applyMessageEntry(pending, entry, mark);
		else if (marker) applyToolExecutionStart(pending, marker);
		state.pending = [...pending.values()];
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
