import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { isEvalActivity } from "../eval/state";
import type { SemanticCheckpointToolName } from "./checkpoint-entries";
import type { ModeChangeEntry, SessionEntry, SessionMessageEntry } from "./session-entries";
import type { StoredPromptSummary } from "./stored-system-prompt";
import { type CustomMessage, isUserTurnInitiator } from "./transcript/messages";

/**
 * The mark a cold session entry's message carries (`convertToColdEntry` in
 * `cold-entries.ts`): a hidden slot naming the entry whose record in the store
 * holds the message's bodies. Kept apart from `cold-entries.ts` so that the
 * message conversion (`messages.ts`) can tell a cold message without importing
 * the store, which imports the conversion's own importers.
 */
export const COLD_OWNER = Symbol("omp.coldOwner");

/** The hidden slot of a cold entry's message. */
export interface ColdMessageSlots {
	[COLD_OWNER]?: object;
}

/** Whether `message` is a cold entry's message, whose bodies are read back from the store on access. */
export function isColdMessage(message: object): boolean {
	const slots: ColdMessageSlots = message;
	return slots[COLD_OWNER] !== undefined;
}

/**
 * The hidden slot of a cold entry whose marks a change the session announced dropped: the function that records them
 * again from the entry's fields (`cold-entries.ts`). The first read of one of its marks calls it, so a change costs
 * the readers one computation per entry rather than one per read, unless that call refuses the entry: it then keeps
 * no mark, and each later read computes its answer.
 */
export const COLD_MARKS_AGAIN = Symbol("omp.coldMarksAgain");

/** The hidden slot {@link COLD_MARKS_AGAIN} of a cold entry. */
export interface ColdMarksAgainSlots {
	[COLD_MARKS_AGAIN]?: (entry: object) => void;
}

/** The mark slots of `entry`, its marks recorded again first when a change dropped them. */
function markSlots(entry: object): ColdEntryMarkSlots {
	const again = (entry as ColdMarksAgainSlots)[COLD_MARKS_AGAIN];
	if (again) again(entry);
	return entry;
}

/**
 * The mark a cold `custom_message` entry carries: whether it is a request the
 * context of a rollover compaction takes from before its kept entries
 * (`isRolloverRequestEntry` in `session-context.ts`), decided as the entry
 * went cold. The walk that looks for that request passes over the older
 * custom messages on every context build, and a parent's IRC message is told
 * by a flag inside its `details`, which a cold entry reads back from the
 * store; the mark answers for it from memory ({@link COLD_ENTRY_MARKS}). Kept
 * here, as {@link COLD_OWNER} is, so the context build can read it without
 * importing the store.
 */
export const COLD_ROLLOVER_REQUEST = Symbol("omp.coldRolloverRequest");

/**
 * The mark a cold `custom_message` entry carries: the change its message makes to the scope of a live voice call
 * (`liveVoiceScopeChange` in `messages.ts`), decided as the entry went cold: `open`, `closed`, or `none` for no
 * change. Every context build after a compaction walks the messages back from the cut for the latest such change,
 * and a custom message tells it by its `customType` and `details`, which a cold entry reads back from the store; the
 * mark answers for it from memory ({@link COLD_ENTRY_MARKS}).
 */
export const COLD_LIVE_VOICE_SCOPE = Symbol("omp.coldLiveVoiceScope");

/** {@link COLD_LIVE_VOICE_SCOPE} of a cold `custom_message` entry. */
export type ColdLiveVoiceScope = "open" | "closed" | "none";

/** The hidden slots of a cold `custom_message` entry. */
export interface ColdCustomMessageSlots {
	[COLD_ROLLOVER_REQUEST]?: boolean;
	[COLD_LIVE_VOICE_SCOPE]?: ColdLiveVoiceScope;
}

/** {@link COLD_ROLLOVER_REQUEST} of `entry`; undefined unless it is a cold `custom_message` that has it. */
export function coldRolloverRequestMark(entry: object): boolean | undefined {
	return markSlots(entry)[COLD_ROLLOVER_REQUEST];
}

/** {@link COLD_LIVE_VOICE_SCOPE} of `entry`; undefined unless it is a cold `custom_message` that has it. */
export function coldLiveVoiceScopeMark(entry: object): ColdLiveVoiceScope | undefined {
	return markSlots(entry)[COLD_LIVE_VOICE_SCOPE];
}

/**
 * `entry`'s own field `key` when the entry holds it in memory; undefined when a cold entry reads it back from its
 * store (`cold-entries.ts`), which this never does.
 */
export function inMemoryEntryField(entry: object, key: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(entry, key);
	return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

/**
 * The mark a cold entry holding a custom message carries (a `custom_message` entry, or a `message` entry of a custom
 * or hook message): whether the message opens a turn a person's request makes ({@link isUserTurnInitiator}), decided
 * as the entry went cold ({@link COLD_ENTRY_MARKS}). The capped transcript's search for the turn it opens at passes
 * over the older custom messages, and an extension names its own types, of any length: a long type, or one that reads
 * as a blob reference, stays in the store, so without the mark that search would read each such entry's record back.
 */
export const COLD_OPENS_USER_TURN = Symbol("omp.coldOpensUserTurn");

/** The hidden slot of a cold entry holding a custom message. */
export interface ColdOpensUserTurnSlots {
	[COLD_OPENS_USER_TURN]?: boolean;
}

/**
 * Whether `entry` holds a custom message that opens a turn a person's request makes: from its mark while cold, so no
 * record is read; undefined for an entry holding no custom message.
 */
export function customMessageOpensUserTurn(entry: SessionEntry): boolean | undefined {
	const marked = markSlots(entry)[COLD_OPENS_USER_TURN];
	if (marked !== undefined) return marked;
	let message: Pick<CustomMessage, "customType" | "attribution">;
	if (entry.type === "custom_message") message = entry;
	else if (entry.type === "message" && (entry.message.role === "custom" || entry.message.role === "hookMessage")) {
		message = entry.message;
	} else return undefined;
	return isUserTurnInitiator(message);
}

/**
 * The mark a cold `mode_change` entry carries: the `approvedPlanFilePath` its
 * `data` names, or null when it names none, taken as the entry went cold. A
 * session's construction walks the mode changes back to the newest plan mode
 * for the plan a reviewer approved, and a goal records a mode change on every
 * turn whose `data` (the goal) a cold entry reads back from the store; the
 * mark answers for it from memory ({@link COLD_ENTRY_MARKS}). Kept here, as
 * {@link COLD_OWNER} is, so the session can read it without importing the
 * store.
 */
export const COLD_APPROVED_PLAN_FILE = Symbol("omp.coldApprovedPlanFile");

/** The hidden slot of a cold `mode_change` entry. */
export interface ColdModeChangeSlots {
	[COLD_APPROVED_PLAN_FILE]?: string | null;
}

/** {@link COLD_APPROVED_PLAN_FILE} of `entry`; undefined unless it is a cold `mode_change` that has it. */
export function coldApprovedPlanFileMark(entry: object): string | null | undefined {
	return markSlots(entry)[COLD_APPROVED_PLAN_FILE];
}

/** The approved plan file mode change `entry` names, or null: from its mark while cold, so no record is read. */
export function approvedPlanFileOf(entry: ModeChangeEntry): string | null {
	const mark = coldApprovedPlanFileMark(entry);
	if (mark !== undefined) return mark;
	const planFile = entry.data?.approvedPlanFilePath;
	return typeof planFile === "string" ? planFile : null;
}

/**
 * The mark a cold `message` entry of an assistant turn carries: whether the
 * turn calls `eval` ({@link isEvalActivity}), decided as the entry went cold.
 * A session tells the model that the eval state of an earlier process was not
 * restored when its branch holds eval activity, which it checks on every
 * display-context rebuild; a call is told by the turn's `content`, which a
 * cold entry reads back from the store, and a call its process died in left
 * no result to tell it by. The mark answers for it from memory. Kept here, as
 * {@link COLD_OWNER} is, so the session can read it without importing the
 * store.
 */
export const COLD_EVAL_CALL = Symbol("omp.coldEvalCall");

/**
 * Puts `text` in the units of a packed mark ({@link COLD_TOOL_CALLS}, {@link COLD_TOOL_START_DETAIL}): one unit for
 * its length plus one, or 0 for none, then its units, so it may hold any unit, a lone surrogate too. A packed mark is
 * one string, one heap cell however many facts it holds, where an object or an array holds one cell more for each
 * object in it, and the collector marks every one of them at each full collection. A count is one UTF-16 unit: each
 * mark's bound in `cold-entries.ts` keeps its counts far below 65,536.
 */
function pushPackedText(units: number[], text: string | undefined): void {
	if (text === undefined) {
		units.push(0);
		return;
	}
	units.push(text.length + 1);
	for (let index = 0; index < text.length; index++) units.push(text.charCodeAt(index));
}

/** The text {@link pushPackedText} put at unit `at` of `mark`. */
function packedTextAt(mark: string, at: number): string | undefined {
	const length = mark.charCodeAt(at);
	return length === 0 ? undefined : mark.slice(at + 1, at + length);
}

/** The unit of `mark` after the text {@link pushPackedText} put at unit `at`. */
function afterPackedText(mark: string, at: number): number {
	return at + (mark.charCodeAt(at) || 1);
}

/**
 * The mark a cold `message` entry of an assistant turn carries: its `content`
 * with each block that is no tool call (`type: "toolCall"`) as null and each
 * call as its `type`, `id` and `name` alone, decided as the entry went cold
 * while every call has `arguments` other than null, an `id` and a `name` that
 * are strings or absent, and the mark fits in `COLD_TOOL_CALLS_MAX_BYTES`
 * (`cold-entries.ts`). A session that opens
 * without a resume record folds every turn of its branch for the calls an
 * interrupted turn left (`restorableTurnReducer` and `turnTailReducer` in
 * `exit-diagnostics.ts`), and the calls are in `content`, which a cold entry
 * reads back from the store with the turn's text. The mark answers for them
 * from memory, each call at its index in the content. Their `arguments` stay
 * in the store: those folds read them back only for the calls still pending at
 * their end, so a mark holds no command or file text. It is packed in one
 * string ({@link packColdToolCalls}), and each read of it gives a new array.
 */
export const COLD_TOOL_CALLS = Symbol("omp.coldToolCalls");

/** What {@link COLD_TOOL_CALLS} keeps of a tool call. */
export type ColdToolCall = Readonly<Pick<ToolCall, "type" | "id" | "name">>;

/** The hidden slots of a cold `message` entry of an assistant turn. */
export interface ColdAssistantEntrySlots {
	[COLD_EVAL_CALL]?: boolean;
	[COLD_TOOL_CALLS]?: string;
}

/** {@link COLD_EVAL_CALL} of `entry`; undefined unless it is a cold `message` entry of an assistant turn. */
export function coldEvalCallMark(entry: object): boolean | undefined {
	return markSlots(entry)[COLD_EVAL_CALL];
}

/**
 * {@link COLD_TOOL_CALLS} of a turn's `content` as `calls` gives it, each block that is no tool call null: the
 * content's length, then each call's index, `id` and `name` ({@link pushPackedText}). `String.fromCharCode` makes
 * one flat string, where a concatenation would keep a rope of a cell for each piece until a read flattens it.
 */
export function packColdToolCalls(calls: readonly (ColdToolCall | null)[]): string {
	const units = [calls.length];
	for (let index = 0; index < calls.length; index++) {
		const call = calls[index];
		if (!call) continue;
		units.push(index);
		pushPackedText(units, call.id);
		pushPackedText(units, call.name);
	}
	return String.fromCharCode(...units);
}

/**
 * {@link COLD_TOOL_CALLS} of `entry` as a new array, each call at its index in the turn's content and each other block
 * null; undefined unless it is a cold `message` entry of an assistant turn that has it.
 */
export function coldToolCallsMark(entry: object): readonly (ColdToolCall | null)[] | undefined {
	const mark = markSlots(entry)[COLD_TOOL_CALLS];
	if (mark === undefined) return undefined;
	const calls: (ColdToolCall | null)[] = [];
	for (let left = mark.charCodeAt(0); left > 0; left--) calls.push(null);
	for (let at = 1; at < mark.length;) {
		const index = mark.charCodeAt(at);
		const id = packedTextAt(mark, at + 1);
		at = afterPackedText(mark, at + 1);
		const name = packedTextAt(mark, at);
		at = afterPackedText(mark, at);
		calls[index] = { type: "toolCall", id, name } as ColdToolCall;
	}
	return calls;
}

/**
 * The `content` of the assistant turn `entry` holds, as far as its tool calls
 * go: for a cold turn from its mark, so no record is read, each block that is
 * no tool call null and each call without its `arguments` ({@link COLD_TOOL_CALLS});
 * empty for any other message.
 */
export function assistantToolCallContent(
	entry: SessionMessageEntry,
): readonly (AssistantMessage["content"][number] | ColdToolCall | null)[] {
	const mark = coldToolCallsMark(entry);
	if (mark !== undefined) return mark;
	return entry.message.role === "assistant" ? entry.message.content : [];
}

/**
 * {@link isEvalActivity} of the message `entry` holds: for a cold assistant turn from its mark, so no record is read.
 * Every other message tells it by its `role` and `toolName`, which a cold message keeps in memory.
 */
export function isEvalActivityEntry(entry: SessionMessageEntry): boolean {
	const mark = coldEvalCallMark(entry);
	if (mark !== undefined) return mark;
	return isEvalActivity(entry.message);
}

/**
 * The mark a cold `system-prompt` custom entry carries: what the session's
 * lookup of a stored prompt reads of the record without its blocks, the digest
 * it finds the record under and the request switches the prompt was sent with
 * ({@link StoredPromptSummary}), or null when it stores no prompt a resumed
 * process may send again (an append-only model's record, which names its
 * model, or a malformed one), decided as the entry went cold by the lookup's
 * own rule (`storedPromptOfEntry` in `stored-system-prompt.ts`). The lookup
 * scans each new branch view from its start, at a resume and at each leaf
 * change, and asks for a record's switches before it stores a prompt again;
 * both are in the entry's `data`, which a cold entry reads back from the
 * store. The mark answers for them from memory ({@link COLD_ENTRY_MARKS}), so
 * only the record whose blocks or listing the session takes is read. Kept
 * here, as {@link COLD_OWNER} is, so the lookup can read it without importing
 * the store.
 */
export const COLD_STORED_PROMPT_SUMMARY = Symbol("omp.coldStoredPromptSummary");

/**
 * The mark a cold `system-prompt` custom entry carries for the journal of base prompts: the digest of the blocks it
 * stores, of any record that stores blocks (a stored prompt, an append-only model's record, a journal-only record),
 * and whether it is journal-only (`journalOnly`), which no replay reads. Decided as the entry went cold
 * (`summarizeJournaledPrompt` in `stored-system-prompt.ts`), so a fold for the digests the journal holds and a scan of
 * replay records read no blocks ({@link COLD_ENTRY_MARKS}).
 */
export const COLD_JOURNALED_PROMPT = Symbol("omp.coldJournaledPrompt");

/** What {@link COLD_JOURNALED_PROMPT} keeps of a `system-prompt` record. */
export interface JournaledPromptMark {
	readonly digest: string | undefined;
	readonly journalOnly: boolean;
}

/** The hidden slot of a cold `system-prompt` custom entry. */
export interface ColdStoredPromptSlots {
	[COLD_STORED_PROMPT_SUMMARY]?: StoredPromptSummary | null;
	[COLD_JOURNALED_PROMPT]?: JournaledPromptMark;
}

/** {@link COLD_STORED_PROMPT_SUMMARY} of `entry`; undefined unless it is a cold `system-prompt` entry that has it. */
export function coldStoredPromptSummaryMark(entry: object): StoredPromptSummary | null | undefined {
	return markSlots(entry)[COLD_STORED_PROMPT_SUMMARY];
}

/**
 * The mark a cold `message` entry of a command transport's tool result
 * (`TOOL_COMMAND_TRANSPORT_TOOLS` in `tools/tool-commands.ts`, such as `bash`)
 * carries: the checkpoint-domain tool its `details` report as the last
 * successful tool command (`semanticToolResult` in `checkpoint-entries.ts`),
 * or null for none, decided as the entry went cold. A session that opens
 * without a resume record folds every result of its branch for its newest
 * checkpoint, and those `details` lie in the store. The mark holds only that
 * fact of the `details`: a reader uses it while the result's `toolName` is
 * still a transport, and tells a direct `checkpoint` or `rewind` result by its
 * `toolName` and `isError` as they are now. No other result has the mark.
 */
export const COLD_CHECKPOINT_TOOL = Symbol("omp.coldCheckpointTool");

/** The hidden slot of a cold `message` entry of a tool result. */
export interface ColdToolResultSlots {
	[COLD_CHECKPOINT_TOOL]?: SemanticCheckpointToolName | null;
}

/** {@link COLD_CHECKPOINT_TOOL} of `entry`; undefined unless it is a cold `message` entry of a tool result. */
export function coldCheckpointToolMark(entry: object): SemanticCheckpointToolName | null | undefined {
	return markSlots(entry)[COLD_CHECKPOINT_TOOL];
}

/**
 * The mark a cold `tool_execution_start` custom entry carries: the start it
 * records (`readToolExecutionStart` in `exit-diagnostics.ts`) without its
 * `args`, or null for a malformed one, decided as the entry went cold. A
 * session that opens without a resume record folds every marker of its branch
 * for the calls an interrupted turn left, the session's index of tool facts
 * notes every marker as it loads for the call id it names, a transcript replay
 * reads the markers of the calls it draws for their start times, and a marker
 * keeps its `data` in the store however small (`ColdKind.coreCustom` in
 * `cold-entry-policy.ts`). The mark
 * answers for it from memory while its JSON text fits in
 * `COLD_TOOL_START_MAX_BYTES` (`cold-entries.ts`); a larger start gets no
 * mark, and its readers read the marker's record back, whole. The `args`
 * summary stays in the store: only the rebuild of a pending call reads it,
 * as it steps the marker of a call with no arguments from an assistant turn.
 * The mark is the start's `toolCallId`, with its `toolName` in
 * {@link COLD_TOOL_START_NAME} and its other facts in
 * {@link COLD_TOOL_START_DETAIL}, each on the entry itself: a start that names
 * no time, intent or `args` needs no object or packed string for its mark.
 * Its id and name are the strings the marker's data held, which cost no cell
 * more where another value holds the same string, as the call's result can
 * hold its `toolCallId` and `toolName`. Each read of it gives a new start.
 */
export const COLD_TOOL_START = Symbol("omp.coldToolStart");

/** The `toolName` of the start {@link COLD_TOOL_START} names. */
export const COLD_TOOL_START_NAME = Symbol("omp.coldToolStartName");

/**
 * Whether the start {@link COLD_TOOL_START} names has stored `args`, its `startedAt` and its `intent`, packed
 * ({@link packColdToolStartDetail}); absent where it has none of them.
 */
export const COLD_TOOL_START_DETAIL = Symbol("omp.coldToolStartDetail");

/** What a cold `tool_execution_start` custom entry keeps of its start ({@link COLD_TOOL_START}). */
export interface ColdToolStart {
	readonly toolCallId: string;
	readonly toolName: string;
	/**
	 * The start time the marker's `data` names; absent where it names none, and the start is the entry's `timestamp`,
	 * which stays a writable field of the cold entry, so a reader takes it as it is now.
	 */
	readonly startedAt?: string;
	readonly intent?: string;
	/** Present where the start has `args`, which its readers read back from the marker's record. */
	readonly argsStored?: true;
}

/** The hidden slots of a cold `tool_execution_start` custom entry. */
export interface ColdToolStartSlots {
	[COLD_TOOL_START]?: string | null;
	[COLD_TOOL_START_NAME]?: string;
	[COLD_TOOL_START_DETAIL]?: string;
}

/**
 * {@link COLD_TOOL_START_DETAIL} of `start`: whether its `args` are stored, then its `startedAt` and `intent`
 * ({@link pushPackedText}); undefined where it has none of them.
 */
export function packColdToolStartDetail(start: ColdToolStart): string | undefined {
	if (start.argsStored === undefined && start.startedAt === undefined && start.intent === undefined) return undefined;
	const units = [start.argsStored ? 1 : 0];
	pushPackedText(units, start.startedAt);
	pushPackedText(units, start.intent);
	return String.fromCharCode(...units);
}

/**
 * {@link COLD_TOOL_START} of `entry`, a new start at each read; undefined unless it is a cold `tool_execution_start`
 * custom entry.
 */
export function coldToolStartMark(entry: object): ColdToolStart | null | undefined {
	const slots = markSlots(entry);
	const toolCallId = slots[COLD_TOOL_START];
	if (typeof toolCallId !== "string") return toolCallId;
	const start: { -readonly [Key in keyof ColdToolStart]: ColdToolStart[Key] } = {
		toolCallId,
		toolName: slots[COLD_TOOL_START_NAME]!,
	};
	const detail = slots[COLD_TOOL_START_DETAIL];
	if (detail === undefined) return start;
	const startedAt = packedTextAt(detail, 1);
	if (startedAt !== undefined) start.startedAt = startedAt;
	const intent = packedTextAt(detail, afterPackedText(detail, 1));
	if (intent !== undefined) start.intent = intent;
	if (detail.charCodeAt(0) === 1) start.argsStored = true;
	return start;
}

/** {@link COLD_JOURNALED_PROMPT} of `entry`; undefined unless it is a cold `system-prompt` entry that has it. */
export function coldJournaledPrompt(entry: object): JournaledPromptMark | undefined {
	return markSlots(entry)[COLD_JOURNALED_PROMPT];
}

/** The hidden slots of every mark a cold entry can carry ({@link COLD_ENTRY_MARKS}). */
export type ColdEntryMarkSlots = ColdCustomMessageSlots &
	ColdOpensUserTurnSlots &
	ColdModeChangeSlots &
	ColdAssistantEntrySlots &
	ColdToolResultSlots &
	ColdToolStartSlots &
	ColdStoredPromptSlots;

/**
 * Every mark a cold entry can carry, each set as the entry went cold (`convertToColdEntry` in `cold-entries.ts`) and
 * answering from memory until the session announces a change that may reach it, as for every index the session keeps
 * over its entries (`session-entry-indexes.ts`): a change naming the entry, or a change naming none, drops it
 * (`cold-mark-changes.ts`), and the first read of a mark after it records them again from the entry's fields
 * ({@link COLD_MARKS_AGAIN}); a new entry list changes no entry's content and keeps them. A write the session is not
 * told of leaves the marks as they were, which is outside what a mark answers for. A copy of the entry takes each mark
 * it has, and an entry made whole again drops them all ({@link dropColdMarks}).
 */
export const COLD_ENTRY_MARKS: readonly (keyof ColdEntryMarkSlots)[] = [
	COLD_ROLLOVER_REQUEST,
	COLD_LIVE_VOICE_SCOPE,
	COLD_OPENS_USER_TURN,
	COLD_APPROVED_PLAN_FILE,
	COLD_EVAL_CALL,
	COLD_TOOL_CALLS,
	COLD_CHECKPOINT_TOOL,
	COLD_TOOL_START,
	COLD_TOOL_START_NAME,
	COLD_TOOL_START_DETAIL,
	COLD_STORED_PROMPT_SUMMARY,
	COLD_JOURNALED_PROMPT,
];

/** Drops every mark `entry` carries ({@link COLD_ENTRY_MARKS}) and its {@link COLD_MARKS_AGAIN}. */
export function dropColdMarks(entry: object): void {
	const marks: ColdEntryMarkSlots & ColdMarksAgainSlots = entry;
	for (const mark of COLD_ENTRY_MARKS) delete marks[mark];
	delete marks[COLD_MARKS_AGAIN];
}
