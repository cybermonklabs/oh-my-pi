import {
	type CustomMessage,
	isUserTurnInitiator,
	LAUNCH_COMPLETION_MESSAGE_TYPE,
	LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-tui/chat/messages";
import { isEvalActivity } from "../eval/state";
import type { ModeChangeEntry, SessionEntry, SessionMessageEntry } from "./session-entries";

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

/** The hidden slot of a cold `custom_message` entry. */
export interface ColdCustomMessageSlots {
	[COLD_ROLLOVER_REQUEST]?: boolean;
}

/** {@link COLD_ROLLOVER_REQUEST} of `entry`; undefined unless it is a cold `custom_message`. */
export function coldRolloverRequestMark(entry: object): boolean | undefined {
	const slots: ColdCustomMessageSlots = entry;
	return slots[COLD_ROLLOVER_REQUEST];
}

/**
 * Custom message types `UiHelpers.addMessageToChat` wraps in a presented block, so the transcript presenters draw
 * them (see `TranscriptBlock`'s `message` blocks).
 */
const PRESENTED_CUSTOM_TYPES: ReadonlySet<string> = new Set([
	"async-result",
	LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE,
	LAUNCH_COMPLETION_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
	"advisor",
]);
/** A bit of {@link COLD_CUSTOM_MESSAGE_KIND}: the message opens a turn a person's request makes ({@link isUserTurnInitiator}). */
const OPENS_USER_TURN = 1;
/** A bit of {@link COLD_CUSTOM_MESSAGE_KIND}: the transcript presenters draw the message ({@link PRESENTED_CUSTOM_TYPES}). */
const PRESENTED = 2;

/**
 * The mark a cold entry holding a custom message carries (a `custom_message` entry, or a `message` entry of a custom
 * or hook message): what the walks over the stored history ask of the message's type and attribution, as bits
 * decided as the entry went cold ({@link customMessageKind}). An extension names its own types, of any length, and a
 * long type, or one that reads as a blob reference, stays in the store, so without the mark the replay's turn
 * boundary and the presented-block lookup would read each such entry's record back on every walk.
 */
export const COLD_CUSTOM_MESSAGE_KIND = Symbol("omp.coldCustomMessageKind");

/** The hidden slot of a cold entry holding a custom message. */
export interface ColdCustomMessageKindSlots {
	[COLD_CUSTOM_MESSAGE_KIND]?: number;
}

/**
 * The {@link COLD_CUSTOM_MESSAGE_KIND} bits of the custom message `entry` holds, from its mark while cold, so no
 * record is read; undefined for an entry holding none.
 */
export function customMessageKind(entry: SessionEntry): number | undefined {
	const slots: ColdCustomMessageKindSlots = entry as object;
	const marked = slots[COLD_CUSTOM_MESSAGE_KIND];
	if (marked !== undefined) return marked;
	let message: Pick<CustomMessage, "customType" | "attribution">;
	if (entry.type === "custom_message") message = entry;
	else if (entry.type === "message" && (entry.message.role === "custom" || entry.message.role === "hookMessage")) {
		message = entry.message;
	} else return undefined;
	return (
		(isUserTurnInitiator(message) ? OPENS_USER_TURN : 0) |
		(PRESENTED_CUSTOM_TYPES.has(message.customType) ? PRESENTED : 0)
	);
}

/** Whether `entry` holds a custom message that opens a turn a person's request makes ({@link customMessageKind}). */
export function opensUserTurnAsCustomMessage(entry: SessionEntry): boolean {
	return ((customMessageKind(entry) ?? 0) & OPENS_USER_TURN) !== 0;
}

/** Whether `entry` holds a custom message the transcript presenters draw ({@link customMessageKind}). */
export function holdsPresentedCustomMessage(entry: SessionEntry): boolean {
	return ((customMessageKind(entry) ?? 0) & PRESENTED) !== 0;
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
 * The mark a cold `system-prompt` custom entry carries: the digest the
 * session's lookup of a stored prompt finds it under, or null when it stores
 * no prompt a resumed process may send again (an append-only model's record,
 * which names its model, or a malformed one), decided as the entry went cold
 * by the lookup's own rule (`storedPromptOfEntry` in
 * `stored-system-prompt.ts`). The lookup scans each new branch view from its
 * start, at a resume and at each leaf change, and the digest is in the
 * entry's `data`, which a cold entry reads back from the store; the mark
 * answers for it from memory, so only the record the lookup returns is read.
 * Kept here, as {@link COLD_OWNER} is, so the lookup can read it without
 * importing the store.
 */
export const COLD_STORED_PROMPT_DIGEST = Symbol("omp.coldStoredPromptDigest");

/** The hidden slot of a cold `system-prompt` custom entry. */
export interface ColdStoredPromptSlots {
	[COLD_STORED_PROMPT_DIGEST]?: string | null;
}

/** {@link COLD_STORED_PROMPT_DIGEST} of `entry`; undefined unless it is a cold `system-prompt` custom entry. */
export function coldStoredPromptDigestMark(entry: object): string | null | undefined {
	const slots: ColdStoredPromptSlots = entry;
	return slots[COLD_STORED_PROMPT_DIGEST];
}

/**
 * The mark a cold `custom` entry carries: the ids of the entries whose
 * summarized input its record changes (`compactionRecordTargets`: a patch's,
 * a prune's or a withholding decision's targets), decided as the entry went
 * cold. A session derives which summaries are invalid from every record that
 * follows them, which it does again after each append (`getInvalidCompactionIds`
 * in `session-manager.ts`), and the targets are in the record's `data`, which a
 * cold entry reads back from the store; the mark answers for it from memory.
 * Kept here, as {@link COLD_OWNER} is, so the session can read it without
 * importing the store.
 */
export const COLD_SUMMARY_TARGETS = Symbol("omp.coldSummaryTargets");

/** The hidden slot of a cold `custom` entry. */
export interface ColdSummaryTargetsSlots {
	[COLD_SUMMARY_TARGETS]?: readonly string[];
}

/** {@link COLD_SUMMARY_TARGETS} of `entry`; undefined unless it is a cold `custom` entry. */
export function coldSummaryTargetsMark(entry: object): readonly string[] | undefined {
	const slots: ColdSummaryTargetsSlots = entry;
	return slots[COLD_SUMMARY_TARGETS];
}

/** The hidden slots of every mark a cold entry can carry ({@link COLD_ENTRY_MARKS}). */
export type ColdEntryMarkSlots = ColdCustomMessageSlots &
	ColdCustomMessageKindSlots &
	ColdModeChangeSlots &
	ColdAssistantEntrySlots &
	ColdStoredPromptSlots &
	ColdSummaryTargetsSlots;

/**
 * Every mark a cold entry can carry, each set as the entry went cold
 * (`convertToColdEntry` in `cold-entries.ts`): a copy of the entry takes each
 * one it has, and an entry made whole again drops them all.
 */
export const COLD_ENTRY_MARKS: readonly (keyof ColdEntryMarkSlots)[] = [
	COLD_ROLLOVER_REQUEST,
	COLD_CUSTOM_MESSAGE_KIND,
	COLD_APPROVED_PLAN_FILE,
	COLD_EVAL_CALL,
	COLD_STORED_PROMPT_DIGEST,
	COLD_SUMMARY_TARGETS,
];
