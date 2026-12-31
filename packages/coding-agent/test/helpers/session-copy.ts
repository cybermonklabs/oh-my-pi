import * as path from "node:path";
import type { FileEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/**
 * Writes a copy of `manager`'s session into `dir`, under an id of its own: the entries keep their ids, so the copy
 * holds the same compactions by id. `change` gives the entries the copy holds.
 */
export async function writeSessionCopy(
	manager: SessionManager,
	dir: string,
	change: (entries: SessionEntry[]) => readonly object[] = entries => entries,
): Promise<{ id: string; file: string }> {
	await manager.flush();
	const id = crypto.randomUUID();
	const file = path.join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
	const lines = [{ ...manager.getHeader(), id }, ...change(manager.getEntries())];
	await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
	return { id, file };
}

/** `entries` and one more user turn, so the copy's context is not the one the session left. */
export function goneOnByATurn(entries: SessionEntry[]): object[] {
	const message = { role: "user", content: "later ".repeat(2_000), timestamp: Date.now() };
	const parentId = entries.at(-1)?.id ?? null;
	return [...entries, { type: "message", id: "later", parentId, timestamp: new Date().toISOString(), message }];
}

/** The fields that `entry_patch` records in `file` set on entries. */
export async function storedPatches(file: string): Promise<unknown[]> {
	const lines = Bun.JSONL.parse(await Bun.file(file).text()) as FileEntry[];
	return lines.flatMap(line => (line.type === "custom" && line.customType === "entry_patch" ? [line.data] : []));
}
