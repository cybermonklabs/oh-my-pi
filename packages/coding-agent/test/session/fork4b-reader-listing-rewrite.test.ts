import { expect, it, spyOn } from "bun:test";
import { CURRENT_SESSION_VERSION, type FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { listSessions } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const STALE_BODY = "REWRITE_DISPUTED_BODY";
const STALE_PATCH = "REWRITE_DISPUTED_PATCH";
const VISIBLE = "REWRITE_VISIBLE_NEIGHBOR";
const ACCEPTED = "REWRITE_ACCEPTED_BODY";
const AT = "2026-01-01T00:00:00.000Z";

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	it.skipIf(!url)(`does not list a discarded prompt after an equal-size folded rewrite on ${adapter}`, async () => {
		using dir = TempDir.createSync("@omp-reader-raced-page-");
		await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url!);
		const storage: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
		const root = (db?.dir ?? dir).path();
		const file = (db?.dir ?? dir).join("session.jsonl");
		const sessionId = "01a1f900-0000-7000-8000-0000000000a2";
		const header: FileEntry = {
			type: "session",
			id: sessionId,
			version: CURRENT_SESSION_VERSION,
			cwd: dir.path(),
			timestamp: AT,
		};
		const user = (id: string, parentId: string | null, content: string): FileEntry => ({
			type: "message",
			id,
			parentId,
			timestamp: AT,
			message: { role: "user", content, timestamp: 1 },
		});
		const record = (id: string, parentId: string, customType: string, data: unknown): FileEntry => ({
			type: "custom",
			id,
			parentId,
			timestamp: AT,
			customType,
			data,
		});
		const visible = user("visible", "held", VISIBLE);
		const padding = record("padding", "patch", "fixture_padding", { content: "p".repeat(40_000) });
		const conflict = record("conflict", "padding", "fork_conflict", {
			conflictId: "c1",
			entryId: "held",
			journal: { path: file, sessionId },
			linePosition: 1,
		});
		const before = [
			header,
			user("held", null, STALE_BODY),
			visible,
			record("patch", "visible", "entry_patch", {
				patches: [{ entryId: "held", message: { content: STALE_PATCH } }],
			}),
			padding,
			conflict,
		]
			.map(entry => JSON.stringify(entry))
			.join("\n");
		const after = [
			header,
			user("held", null, ACCEPTED),
			visible,
			record("patch", "visible", "entry_patch", { patches: [] }),
			padding,
			conflict,
			record("resolved", "conflict", "fork_conflict_resolved", {
				conflictId: "c1",
				entryId: "held",
				choice: "replace",
			}),
		]
			.map(entry => JSON.stringify(entry))
			.join("\n");
		const size = Math.max(Buffer.byteLength(before), Buffer.byteLength(after));
		async function write(text: string): Promise<void> {
			await storage.writeText(file, text + " ".repeat(size - Buffer.byteLength(text)));
			await storage.drain();
			await storage.refresh?.({ paths: [file] });
		}
		await write(before);
		let rewrote = false;
		const rewrite = async (path: string, head: string) => {
			if (path !== file || rewrote || !head.includes(STALE_PATCH)) return;
			await write(after);
			expect(storage.statSync(file).size).toBe(size);
			rewrote = true;
		};
		let restore: () => void;
		if (storage instanceof FileSessionStorage) {
			const read = storage.readTextSlices.bind(storage);
			const spy = spyOn(storage, "readTextSlices").mockImplementation(async (path, prefix, suffix, bom) => {
				const slices = await read(path, prefix, suffix, bom);
				await rewrite(path, slices[0]);
				return slices;
			});
			restore = () => spy.mockRestore();
		} else {
			const read = storage.readStoredSlices?.bind(storage);
			if (!read) throw new Error("UNKNOWN: could not instrument the listing read");
			const spy = spyOn(storage, "readStoredSlices").mockImplementation(async (path, prefix, suffix) => {
				const slices = await read(path, prefix, suffix);
				await rewrite(path, slices[0]);
				return slices;
			});
			restore = () => spy.mockRestore();
		}
		try {
			const views = await listSessions(root, storage);
			expect(rewrote).toBe(true);
			expect(views.map(view => view.path)).toEqual([file]);
			const view = views[0]!;
			expect(view.allMessagesText).toContain(VISIBLE);
			expect(view.allMessagesText).not.toContain(STALE_BODY);
			expect(view.allMessagesText).not.toContain(STALE_PATCH);
			expect(view.firstMessage).toBe(ACCEPTED);
		} finally {
			restore();
		}
	});
}
