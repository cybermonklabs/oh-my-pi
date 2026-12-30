/** Rows a collab guest shows after replaying entry_patch records. */
import { isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import type { EntryPatchEntry, SessionEntry } from "@oh-my-pi/pi-wire";

export type TranscriptLine = SessionEntry | EntryPatchEntry;

export function isShownEntry(line: TranscriptLine): line is SessionEntry {
	return !isEntryPatchRecord(line);
}

/** Replace patched rows and their messages so identity-memoized rendering paints them again. */
export function repaintPatchedRows(rows: readonly SessionEntry[], changed: readonly TranscriptLine[]): SessionEntry[] {
	const byId = new Map<string, SessionEntry>();
	for (const entry of changed) {
		if (!isShownEntry(entry)) continue;
		byId.set(entry.id, entry.type === "message" ? { ...entry, message: { ...entry.message } } : { ...entry });
	}
	return rows.map(row => byId.get(row.id) ?? row);
}
