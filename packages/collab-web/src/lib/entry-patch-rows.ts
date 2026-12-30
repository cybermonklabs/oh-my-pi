/**
 * Rows a collab guest shows, after the `entry_patch` and `tool_result_prune`
 * records it read.
 *
 * A record sets fields, in place, on entries the guest already holds
 * (`EntryPatchReplay` of `@oh-my-pi/pi-utils/entry-patches` applies both kinds
 * in journal order, so a prune after a patch shows the prune notice and a
 * patch after a prune shows the patch). The transcript memoizes its rows by
 * entry identity, so an entry a record changed goes back on screen as a new
 * object. A record itself is never a row.
 */
import { isReplayedRecord } from "@oh-my-pi/pi-utils/entry-patches";
import type { EntryPatchEntry, SessionEntry } from "@oh-my-pi/pi-wire";

/** One entry as a host sends it or a transcript file holds it: a row, or a record that patches rows. */
export type TranscriptLine = SessionEntry | EntryPatchEntry;

/** Whether `line` is a row to show, not an `entry_patch` or `tool_result_prune` record. */
export function isShownEntry(line: TranscriptLine): line is SessionEntry {
	return !isReplayedRecord(line);
}

/**
 * `rows` with each entry of `changed` in place of the row it is, as a new
 * object with a new `message`, so a row memoized by identity (and a tool
 * result paired by its message) paints the fields a record set.
 *
 * A transcript may hold more than one row with one id (a tool result written
 * again under that id). A record names the last of them, which is the entry
 * the replay holds and changes, so a changed entry takes the place of the last
 * row with its id, and an earlier row with that id keeps its own output. Two
 * changed entries with one id take the last two such rows, in that order.
 */
export function repaintPatchedRows(rows: readonly SessionEntry[], changed: readonly TranscriptLine[]): SessionEntry[] {
	const pending = new Map<string, SessionEntry[]>();
	for (const entry of changed) {
		if (!isShownEntry(entry)) continue;
		const read = pending.get(entry.id);
		if (read) read.push(entry);
		else pending.set(entry.id, [entry]);
	}
	if (pending.size === 0) return [...rows];
	const painted = [...rows];
	for (let index = painted.length - 1; index >= 0 && pending.size > 0; index--) {
		const row = painted[index]!;
		const waiting = pending.get(row.id);
		const entry = waiting?.pop();
		if (entry === undefined) continue;
		if (waiting?.length === 0) pending.delete(row.id);
		painted[index] = entry.type === "message" ? { ...entry, message: { ...entry.message } } : { ...entry };
	}
	return painted;
}
