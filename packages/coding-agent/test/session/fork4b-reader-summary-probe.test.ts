import { expect, it } from "bun:test";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	CURRENT_SESSION_VERSION,
	type FileEntry,
	type SessionEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { applyRecordsForReader } from "@oh-my-pi/pi-coding-agent/session/withheld";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const AT = "2026-01-01T00:00:00.000Z";
const QUOTE = "superseded input quoted in the stored summary";
const RETAINED = "unrelated context after the cut";
const backends = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];

for (const { adapter, url } of backends) {
	it.skipIf(!url)(
		`suppresses a summary with a later input record at both raw reader boundaries on ${adapter}`,
		async () => {
			using dir = TempDir.createSync("@omp-summary-reader-control-");
			await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url!);
			const storage = db ? await db.open({ claims: false }) : new FileSessionStorage();
			const file = (db?.dir ?? dir).join("reader-summary.jsonl");
			const before: FileEntry[] = [
				{
					type: "session",
					version: CURRENT_SESSION_VERSION,
					id: "01a1f900-0000-7000-8000-0000000000a1",
					cwd: dir.path(),
					timestamp: AT,
				},
				{
					type: "message",
					id: "held",
					parentId: null,
					timestamp: AT,
					message: { role: "user", content: "earlier input", timestamp: 1 },
				},
				{
					type: "message",
					id: "kept",
					parentId: "held",
					timestamp: AT,
					message: { role: "user", content: RETAINED, timestamp: 2 },
				},
				{
					type: "compaction",
					id: "summary",
					parentId: "kept",
					firstKeptEntryId: "kept",
					summary: QUOTE,
					tokensBefore: 100,
					timestamp: AT,
				},
			];
			const later: FileEntry = {
				type: "custom",
				customType: "entry_patch",
				id: "later",
				parentId: "summary",
				timestamp: AT,
				data: { patches: [{ entryId: "held", message: { content: "accepted new input" } }] },
			};
			async function load(entries: readonly FileEntry[]) {
				await storage.writeText(file, entries.map(entry => `${JSON.stringify(entry)}\n`).join(""));
				await storage.drain();
				return (await loadSessionFile(file, storage)).entries;
			}
			const control = await load(before);
			const readContext = (entries: readonly FileEntry[]) =>
				buildSessionContext(entries.filter((e): e is SessionEntry => e.type !== "session")).messages;
			expect(JSON.stringify(readContext(control))).toContain(QUOTE);
			expect(JSON.stringify(applyRecordsForReader(control))).toContain(QUOTE);
			const target = await load([...before, later]);
			const rawContext = JSON.stringify(readContext(target));
			expect(rawContext).toContain(RETAINED);
			expect(rawContext).not.toContain(QUOTE);
			const output = JSON.stringify(applyRecordsForReader(target));
			expect(output).toContain(RETAINED);
			expect(output).not.toContain(QUOTE);
		},
	);
}
