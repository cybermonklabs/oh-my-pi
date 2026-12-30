/**
 * The content digest tells lone surrogates apart (design 6, section 13): an inline edit saved through
 * `rewriteEntries()` with no registration is found by comparing the entry's content digest with the one it had when
 * read (design 5.4a). A UTF-8 hash maps every lone surrogate to U+FFFD, so before this change `"x\ud800y"`,
 * `"x\udc00y"` and `"x\ufffdy"` had one digest and such an edit went unseen. The digest is held in memory only and never
 * stored, so no stored record carries an older digest.
 */
import { describe, expect, it } from "bun:test";
import type { FileEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];
const ORIGINAL = "note x\ud800y";
const RETAINED = "SYNTHETIC_RETAINED_TURN_Q4S2";
const SUMMARY = "Compaction quoted the covered note SYNTHETIC_SUMMARY_T7W1";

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
	describe.skipIf(!url)(`an inline edit between lone surrogates (${adapter})`, () => {
		for (const [label, revised, found] of [
			["to another lone surrogate", "note x\udc00y", true],
			["to the replacement character", "note x\ufffdy", true],
			["control: to another letter", "note x\ud800z", true],
			["control: no edit", ORIGINAL, false],
		] as const) {
			it(`is ${found ? "found" : "not found"} (${label})`, async () => {
				using dir = TempDir.createSync("@omp-fork4b-r6-digest-");
				await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url!);
				const storage: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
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
					const target = manager.appendCustomMessageEntry("covered_note", ORIGINAL, true);
					const kept = manager.appendMessage({ role: "user", content: RETAINED, timestamp: Date.now() });
					const compaction = manager.appendCompaction(SUMMARY, undefined, kept, 10_000, { method: "soft" });
					await manager.flush();
					// Control: the stored note round-trips its lone surrogate, and no record marks the summary invalid.
					expect(entryAt(await readAt(), target)).toMatchObject({ content: ORIGINAL });
					expect(invalidations(await readAt(), compaction)).toBe(0);

					const entry = manager.getEntry(target);
					if (entry?.type !== "custom_message") throw new Error("UNKNOWN: missing covered note");
					entry.content = revised;
					await manager.rewriteEntries();

					const stored = await readAt();
					expect(entryAt(stored, target)).toMatchObject({ content: revised });
					expect(invalidations(stored, compaction)).toBe(found ? 1 : 0);
				} finally {
					await manager.close();
				}
			});
		}
	});
}
