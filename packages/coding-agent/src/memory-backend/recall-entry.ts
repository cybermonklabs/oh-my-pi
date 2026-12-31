/**
 * Keeps a transcript's first-turn memory recall with the transcript.
 *
 * The recall block becomes part of the system prompt, so it is history: a
 * session resumed in a new process sends the block it was sent with instead of
 * recalling again from a memory store that has changed since, which would
 * change the prompt bytes and miss every provider prompt-cache entry built on
 * them. Backends that can look memories up again also record which memories
 * the block holds, so a resume can report what changed since as a new message
 * rather than rewriting the block.
 */
import type { CustomMessageEntry, SessionEntry } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";

export const MEMORY_RECALL_ENTRY_TYPE = "memory_recall";

/** Withdraws a recorded recall whose turn was cancelled before it was sent ({@link withdrawRecall}). */
export const MEMORY_RECALL_WITHDRAWN_ENTRY_TYPE = "memory_recall_withdrawn";

/**
 * Hidden message reporting what changed in a reused recall's memories. Its details
 * ({@link MemoryRecallChangesDetails}) carry the memories still current, so the
 * report and its bookkeeping reach the transcript together, only once delivered.
 */
export const MEMORY_RECALL_CHANGES_MESSAGE_TYPE = "memory-recall-changes";

/**
 * Hidden message carrying a recall that arrived when the conversation's prompt had been sent without it and the cached
 * prompt could not take a new block: it goes after the turn's newest content, so the cached prompt keeps its bytes. A
 * resumed or later turn whose history holds it does not deliver the same recall again.
 */
export const MEMORY_RECALL_MESSAGE_TYPE = "memory-recall";

/** One memory in a recall block, as last reported to the model. */
export interface RecalledMemory {
	id: string;
	/** The memory's text as the model last saw it: the recall preview, clipped. */
	text: string;
	/** The block's token budget cut this memory: `text` is the visible prefix only. */
	cut?: true;
}

export interface PersistedRecall {
	/** Recall block, `""` when the recall found nothing. */
	text: string;
	/** Memories the block holds that are still current as far as the model knows. */
	memories: RecalledMemory[];
	/**
	 * The query the recall ran, which chose the part of a long memory its preview shows.
	 * Absent from recalls recorded before it was kept: their previews show each memory's head.
	 */
	query?: string;
}

/** Details of a {@link MEMORY_RECALL_CHANGES_MESSAGE_TYPE} message. */
export interface MemoryRecallChangesDetails {
	scope: string;
	/** The reused recall's memories still current after the report. */
	memories: RecalledMemory[];
}

interface MemoryRecallEntryData extends PersistedRecall {
	version: 1;
	/**
	 * Backend and memory banks the recall read. A recall is only restored into
	 * the same scope, so a backend switch or a cwd move never carries one
	 * project's memories into another.
	 */
	scope: string;
}

function isRecalledMemories(value: unknown): value is RecalledMemory[] {
	return (
		Array.isArray(value) &&
		value.every(
			memory =>
				typeof memory === "object" &&
				memory !== null &&
				"id" in memory &&
				typeof memory.id === "string" &&
				"text" in memory &&
				typeof memory.text === "string" &&
				(!("cut" in memory) || memory.cut === true),
		)
	);
}

function isMemoryRecallEntryData(data: unknown): data is MemoryRecallEntryData {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		data.version === 1 &&
		"scope" in data &&
		typeof data.scope === "string" &&
		"text" in data &&
		typeof data.text === "string" &&
		"memories" in data &&
		isRecalledMemories(data.memories) &&
		(!("query" in data) || typeof data.query === "string")
	);
}

interface MemoryRecallWithdrawnEntryData {
	version: 1;
	/** Id of the {@link MEMORY_RECALL_ENTRY_TYPE} entry withdrawn. */
	entryId: string;
}

function isMemoryRecallWithdrawnEntryData(data: unknown): data is MemoryRecallWithdrawnEntryData {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		data.version === 1 &&
		"entryId" in data &&
		typeof data.entryId === "string"
	);
}

function isMemoryRecallChangesDetails(details: unknown): details is MemoryRecallChangesDetails {
	return (
		typeof details === "object" &&
		details !== null &&
		"scope" in details &&
		typeof details.scope === "string" &&
		"memories" in details &&
		isRecalledMemories(details.memories)
	);
}

/**
 * The latest recall for `scope` on the current branch that a turn followed, with the
 * memories still current per the latest change report delivered after it. Undefined
 * when the branch needs a fresh recall: none was recorded since the last context
 * reset, or no turn followed one (a branch that edits the first prompt asks a
 * different question). A withdrawn recall is never reused, whatever follows it.
 * Several scopes name one source of recalls under the forms releases recorded it
 * in; the latest recall under any of them counts.
 */
export function findPersistedRecall(
	sessionManager: Pick<SessionManager, "getBranch">,
	scope: string | readonly string[],
): PersistedRecall | undefined {
	const scopes: readonly string[] = typeof scope === "string" ? [scope] : scope;
	const entries: SessionEntry[] = sessionManager.getBranch();
	let turnFollowed = false;
	// The change reports after the recall, newest first. Their details are read only once that recall is found:
	// a long session holds thousands of reports whose bodies lie in the cold store.
	const reports: CustomMessageEntry[] = [];
	let withdrawn: Set<string> | undefined;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type === "reset_boundary") return undefined;
		if (entry.type === "message") {
			turnFollowed = true;
		} else if (entry.type === "custom_message" && entry.customType === MEMORY_RECALL_CHANGES_MESSAGE_TYPE) {
			reports.push(entry);
		} else if (entry.type === "custom" && entry.customType === MEMORY_RECALL_WITHDRAWN_ENTRY_TYPE) {
			if (isMemoryRecallWithdrawnEntryData(entry.data)) (withdrawn ??= new Set()).add(entry.data.entryId);
		} else if (
			turnFollowed &&
			entry.type === "custom" &&
			entry.customType === MEMORY_RECALL_ENTRY_TYPE &&
			!withdrawn?.has(entry.id) &&
			isMemoryRecallEntryData(entry.data) &&
			scopes.includes(entry.data.scope)
		) {
			let memories = entry.data.memories;
			for (const report of reports) {
				if (isMemoryRecallChangesDetails(report.details) && scopes.includes(report.details.scope)) {
					memories = report.details.memories;
					break;
				}
			}
			return { text: entry.data.text, memories, query: entry.data.query };
		}
	}
	return undefined;
}

/** Records a fresh recall; returns its entry id for {@link withdrawRecall}. */
export function persistRecall(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	scope: string,
	recall: PersistedRecall,
): string {
	return sessionManager.appendCustomEntry(MEMORY_RECALL_ENTRY_TYPE, {
		version: 1,
		scope,
		text: recall.text,
		memories: recall.memories,
		...(recall.query === undefined ? {} : { query: recall.query }),
	} satisfies MemoryRecallEntryData);
}

/**
 * Withdraws the recall recorded as `entryId`, whose turn was cancelled before it was sent: later
 * turns may follow it, but it reached no model, so no later turn reuses it.
 */
export function withdrawRecall(sessionManager: Pick<SessionManager, "appendCustomEntry">, entryId: string): void {
	sessionManager.appendCustomEntry(MEMORY_RECALL_WITHDRAWN_ENTRY_TYPE, {
		version: 1,
		entryId,
	} satisfies MemoryRecallWithdrawnEntryData);
}

/**
 * A memory backend's `instructions` without a recall the conversation already carries as a hidden recall message
 * ({@link MEMORY_RECALL_MESSAGE_TYPE}), so a rebuilt system prompt does not repeat it. Backends append their recall
 * as the last paragraph of their instructions; only a recall found there verbatim (or as the whole text) is left
 * out, and every other byte is kept. A backend that renders its recall differently keeps it.
 */
export function withoutDeliveredRecalls(
	instructions: string | undefined,
	recalls: readonly string[],
): string | undefined {
	if (!instructions) return instructions;
	for (const recall of recalls) {
		if (!recall) continue;
		if (instructions === recall) return undefined;
		const paragraph = `\n\n${recall}`;
		if (instructions.endsWith(paragraph)) return instructions.slice(0, -paragraph.length);
	}
	return instructions;
}
