import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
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
 * The mark a cold `custom_message` entry carries: whether it is a request the
 * context of a rollover compaction takes from before its kept entries
 * (`isRolloverRequestEntry` in `session-context.ts`), decided as the entry
 * went cold. The walk that looks for that request passes over the older
 * custom messages on every context build, and a parent's IRC message is told
 * by a flag inside its `details`, which a cold entry reads back from the
 * store; the mark answers for it from memory. Kept here, as {@link COLD_OWNER}
 * is, so the context build can read it without importing the store.
 */
export const COLD_ROLLOVER_REQUEST = Symbol("omp.coldRolloverRequest");

/**
 * The mark a cold `custom_message` entry carries: the change its message makes to the scope of a live voice call
 * (`liveVoiceScopeChange` in `messages.ts`), decided as the entry went cold: `open`, `closed`, or `none` for no
 * change. Every context build after a compaction walks the messages back from the cut for the latest such change,
 * and a custom message tells it by its `customType` and `details`, which a cold entry reads back from the store; the
 * mark answers for it from memory.
 */
export const COLD_LIVE_VOICE_SCOPE = Symbol("omp.coldLiveVoiceScope");

/** {@link COLD_LIVE_VOICE_SCOPE} of a cold `custom_message` entry. */
export type ColdLiveVoiceScope = "open" | "closed" | "none";

/** The hidden slots of a cold `custom_message` entry. */
export interface ColdCustomMessageSlots {
	[COLD_ROLLOVER_REQUEST]?: boolean;
	[COLD_LIVE_VOICE_SCOPE]?: ColdLiveVoiceScope;
}

/** {@link COLD_ROLLOVER_REQUEST} of `entry`; undefined unless it is a cold `custom_message`. */
export function coldRolloverRequestMark(entry: object): boolean | undefined {
	const slots: ColdCustomMessageSlots = entry;
	return slots[COLD_ROLLOVER_REQUEST];
}

/** {@link COLD_LIVE_VOICE_SCOPE} of `entry`; undefined unless it is a cold `custom_message`. */
export function coldLiveVoiceScopeMark(entry: object): ColdLiveVoiceScope | undefined {
	const slots: ColdCustomMessageSlots = entry;
	return slots[COLD_LIVE_VOICE_SCOPE];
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
 * as the entry went cold. The capped transcript's search for the turn it opens at passes over the older custom
 * messages, and an extension names its own types, of any length: a long type, or one that reads as a blob reference,
 * stays in the store, so without the mark that search would read each such entry's record back.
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
	const slots: ColdOpensUserTurnSlots = entry as object;
	const marked = slots[COLD_OPENS_USER_TURN];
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
 * mark answers for it from memory. Kept here, as {@link COLD_OWNER} is, so
 * the session can read it without importing the store.
 */
export const COLD_APPROVED_PLAN_FILE = Symbol("omp.coldApprovedPlanFile");

/** The hidden slot of a cold `mode_change` entry. */
export interface ColdModeChangeSlots {
	[COLD_APPROVED_PLAN_FILE]?: string | null;
}

/** {@link COLD_APPROVED_PLAN_FILE} of `entry`; undefined unless it is a cold `mode_change`. */
export function coldApprovedPlanFileMark(entry: object): string | null | undefined {
	const slots: ColdModeChangeSlots = entry;
	return slots[COLD_APPROVED_PLAN_FILE];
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

/** The hidden slot of a cold `message` entry of an assistant turn. */
export interface ColdAssistantEntrySlots {
	[COLD_EVAL_CALL]?: boolean;
}

/** {@link COLD_EVAL_CALL} of `entry`; undefined unless it is a cold `message` entry of an assistant turn. */
export function coldEvalCallMark(entry: object): boolean | undefined {
	const slots: ColdAssistantEntrySlots = entry;
	return slots[COLD_EVAL_CALL];
}

/** True for transcript messages that create, use, or report on eval runtime state. */
export function isEvalActivity(message: AgentMessage): boolean {
	if (message.role === "pythonExecution" || (message.role === "toolResult" && message.toolName === "eval")) {
		return true;
	}
	return (
		message.role === "assistant" &&
		Array.isArray(message.content) &&
		message.content.some(block => block.type === "toolCall" && block.name === "eval")
	);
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
 * store. The mark answers for them from memory, so only the record whose
 * blocks or listing the session takes is read. Kept here, as
 * {@link COLD_OWNER} is, so the lookup can read it without importing the
 * store.
 */
export const COLD_STORED_PROMPT_SUMMARY = Symbol("omp.coldStoredPromptSummary");

/** The hidden slot of a cold `system-prompt` custom entry. */
export interface ColdStoredPromptSlots {
	[COLD_STORED_PROMPT_SUMMARY]?: StoredPromptSummary | null;
}

/** {@link COLD_STORED_PROMPT_SUMMARY} of `entry`; undefined unless it is a cold `system-prompt` custom entry. */
export function coldStoredPromptSummaryMark(entry: object): StoredPromptSummary | null | undefined {
	const slots: ColdStoredPromptSlots = entry;
	return slots[COLD_STORED_PROMPT_SUMMARY];
}

/** The hidden slots of every mark a cold entry can carry ({@link COLD_ENTRY_MARKS}). */
export type ColdEntryMarkSlots = ColdCustomMessageSlots &
	ColdOpensUserTurnSlots &
	ColdModeChangeSlots &
	ColdAssistantEntrySlots &
	ColdStoredPromptSlots;

/**
 * Every mark a cold entry can carry, each set as the entry went cold
 * (`convertToColdEntry` in `cold-entries.ts`): a copy of the entry takes each
 * one it has, and an entry made whole again drops them all.
 */
export const COLD_ENTRY_MARKS: readonly (keyof ColdEntryMarkSlots)[] = [
	COLD_ROLLOVER_REQUEST,
	COLD_LIVE_VOICE_SCOPE,
	COLD_OPENS_USER_TURN,
	COLD_APPROVED_PLAN_FILE,
	COLD_EVAL_CALL,
	COLD_STORED_PROMPT_SUMMARY,
];
