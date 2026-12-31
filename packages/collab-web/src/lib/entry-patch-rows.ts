/** Rows a collab guest shows after replaying `entry_patch` records. */
import type { SessionEntry } from "@oh-my-pi/pi-wire";

/** Replace patched rows and their messages so identity-memoized rendering paints them again. */
export function repaintPatchedRows(rows: readonly SessionEntry[], changed: readonly SessionEntry[]): SessionEntry[] {
	const byId = new Map<string, SessionEntry>();
	for (const entry of changed) {
		byId.set(entry.id, entry.type === "message" ? { ...entry, message: { ...entry.message } } : { ...entry });
	}
	return rows.map(row => byId.get(row.id) ?? row);
}
