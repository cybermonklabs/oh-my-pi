/**
 * The compaction entry each compaction summary message was made from, and the journal that holds it, so the reader of
 * that compaction's snapcompact archive finds the entry itself: two compactions can hold the same summary text and the
 * same timestamp, and a copy of a journal (a fork) holds its entries under the same ids. Kept beside the message, not
 * on it, so it never persists and never changes how the message compares (an extension `context` hook's unchanged
 * copy keeps its place in the cached prefix). It is kept by the message and by its blocks array, so any spread copy of
 * a summary with blocks keeps it. The copies this package makes carry it on through {@link copyCompactionSummaryEntry}
 * (a carrier of left-out turns, a Retry's copy, the mark of a dropped cut-off reply, the copy that puts secrets back,
 * the reader's view), which a summary with no blocks needs. Any other copy reads as a summary whose compaction is
 * unknown.
 */
import type { ReadonlyAgentMessage } from "@oh-my-pi/pi-agent-core";
import type { CompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction/messages";

/**
 * One journal as session managers hold it, compared by identity: kept through a move, a rename and a reload of that
 * journal, and new for any other journal, even a copy under the same header id. A copy a manager goes on in (a fork,
 * a branch, a move off a file another process writes, a subagent transcript following its parent's copy) names the
 * journal it was copied from, whose entries it holds under the same ids.
 */
export interface Journal {
	readonly copiedFrom?: Journal;
}

/** Whether `journal` was copied, at any remove, from `ancestor`. */
export function journalCopiedFrom(journal: Journal, ancestor: Journal): boolean {
	for (let from = journal.copiedFrom; from; from = from.copiedFrom) {
		if (from === ancestor) return true;
	}
	return false;
}

/** Which compaction entry, in which journal, a summary message was made from. */
export interface CompactionSummaryLink {
	readonly journal: Journal;
	readonly entryId: string;
}

const links = new WeakMap<object, CompactionSummaryLink>();

/** Records that `message` (and its blocks) was made from the compaction `link` names. */
export function setCompactionSummaryEntry(
	message: Pick<CompactionSummaryMessage, "role"> & { readonly blocks?: readonly object[] },
	link: CompactionSummaryLink,
): void {
	links.set(message, link);
	if (message.blocks) links.set(message.blocks, link);
}

/** The compaction `message` was made from ({@link setCompactionSummaryEntry}), if known. */
export function compactionSummaryEntry(
	message: Pick<CompactionSummaryMessage, "role"> & { readonly blocks?: readonly object[] },
): CompactionSummaryLink | undefined {
	return links.get(message) ?? (message.blocks === undefined ? undefined : links.get(message.blocks));
}

/** Gives `copy` the compaction `message` was made from, when it is a summary whose compaction is known. */
export function copyCompactionSummaryEntry(copy: ReadonlyAgentMessage, message: ReadonlyAgentMessage): void {
	if (copy.role !== "compactionSummary" || message.role !== "compactionSummary") return;
	const link = compactionSummaryEntry(message);
	if (link !== undefined) setCompactionSummaryEntry(copy, link);
}
