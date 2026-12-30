/**
 * A writer's own inline edit of a covered entry is a trigger (design 5.4a): an edit saved through `rewriteEntries()`
 * with no registration writes the covering summary's `compaction_invalidated` in the write that lands it, as an edit
 * through `updateEntryBody()` does, so a reopened session sends the covered entries and not the summary that quoted the
 * old text.
 */
import { describe, expect, it } from "bun:test";
import type { FileEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];
const ORIGINAL = "SYNTHETIC_COVERED_NOTE_S6R8";
const REVISED = "SYNTHETIC_REVISED_NOTE_M4E7";
const RETAINED = "SYNTHETIC_RETAINED_TURN_K2L8";
const SUMMARY = `Compaction quoted ${ORIGINAL}`;

function readJournal(body: string): FileEntry[] {
	const entries = body
		.trim()
		.split("\n")
		.map(line => JSON.parse(line) as FileEntry);
	if (!entries.some(entry => entry.type === "session")) throw new Error("UNKNOWN: stored journal header missing");
	return entries;
}

function entryAt(entries: readonly FileEntry[], id: string): SessionEntry {
	const entry = entries.find((entry): entry is SessionEntry => entry.type !== "session" && entry.id === id);
	if (!entry) throw new Error(`UNKNOWN: stored entry ${id} missing`);
	return entry;
}

function invalidations(entries: readonly FileEntry[], compaction: string): number {
	return entries.filter(entry => {
		if (entry.type !== "custom" || entry.customType !== "compaction_invalidated") return false;
		const data = entry.data;
		return (
			typeof data === "object" &&
			data !== null &&
			"compactionIds" in data &&
			Array.isArray(data.compactionIds) &&
			data.compactionIds.includes(compaction)
		);
	}).length;
}

for (const { adapter, url } of BACKENDS) {
	describe.skipIf(!url)(`a summary covering an entry edited in place (${adapter})`, () => {
		for (const register of [true, false]) {
			it(`is invalid after the edit lands (registered through updateEntryBody: ${register})`, async () => {
				using dir = TempDir.createSync("@omp-fork4b-r5-direct-edit-");
				await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url!);
				const storage: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
				const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
				const cwd = db?.dir.path() ?? dir.path();
				const manager = SessionManager.create(cwd, cwd, storage, { suppressBreadcrumb: true });
				try {
					await manager.ensureOnDisk();
					const file = manager.getSessionFile();
					if (!file) throw new Error("UNKNOWN: the manager published no journal");
					const readAt = async () => {
						const body = db ? (await db.row(file))?.content : await Bun.file(file).text();
						if (!body) throw new Error(`UNKNOWN: stored session body missing at ${file}`);
						return readJournal(body);
					};
					const reopen = async (compaction: string) => {
						await other.refresh?.({ paths: [file] });
						const fresh = await SessionManager.open(file, cwd, other, {
							suppressBreadcrumb: true,
							throwIfMissing: true,
						});
						try {
							await fresh.loadHistory();
							fresh.branch(compaction);
							return JSON.stringify(fresh.buildSessionContext().messages);
						} finally {
							await fresh.close();
						}
					};
					const target = manager.appendCustomMessageEntry("covered_note", ORIGINAL, true);
					const kept = manager.appendMessage({ role: "user", content: RETAINED, timestamp: Date.now() });
					const compaction = manager.appendCompaction(SUMMARY, undefined, kept, 10_000, { method: "soft" });
					await manager.flush();
					// Control: before the edit the reopened request carries the summary, and no record marks it invalid.
					expect(entryAt(await readAt(), compaction)).toMatchObject({ firstKeptEntryId: kept, summary: SUMMARY });
					expect(await reopen(compaction)).toContain(SUMMARY);
					expect(invalidations(await readAt(), compaction)).toBe(0);

					if (register) {
						manager.updateEntryBody(target, entry => {
							if (entry.type !== "custom_message") throw new Error("UNKNOWN: expected the covered note");
							entry.content = REVISED;
						});
					} else {
						const entry = manager.getEntry(target);
						if (entry?.type !== "custom_message") throw new Error("UNKNOWN: missing covered note");
						entry.content = REVISED;
					}
					await manager.rewriteEntries();

					const stored = await readAt();
					expect(entryAt(stored, target)).toMatchObject({ content: REVISED });
					expect(invalidations(stored, compaction)).toBe(1);
					const request = await reopen(compaction);
					expect(request).toContain(RETAINED);
					expect(request).not.toContain(SUMMARY);
				} finally {
					await manager.close();
				}
			});
		}
	});
}
