import { afterEach, describe, expect, it } from "bun:test";
import { isEntryPatchRecord } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type WriteTextAtomicOptions } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";

/** File storage whose next whole-file write can be held once its body is taken, or made to fail. */
class GatedStorage extends FileSessionStorage {
	failNext = false;
	hold: { reached: () => void; release: Promise<void> } | undefined;

	override async writeLinesAtomic(path: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		// The body's lines can be serialized as they are read: take them all before holding the write.
		const body = Array.from(lines);
		const hold = this.hold;
		this.hold = undefined;
		if (hold) {
			hold.reached();
			await hold.release;
		}
		if (this.failNext) {
			this.failNext = false;
			throw new Error("injected whole-file write failure");
		}
		return super.writeLinesAtomic(path, body, options);
	}
}

const sessions: SessionManager[] = [];
afterEach(async () => {
	for (const session of sessions.splice(0)) await session.close();
});

async function savedSession(dir: string, storage: GatedStorage): Promise<{ session: SessionManager; reply: string }> {
	const session = SessionManager.create(dir, dir, storage);
	sessions.push(session);
	session.appendMessage(userMsg("prompt"));
	const reply = session.appendMessage(assistantMsg("reply"));
	await session.ensureOnDisk();
	return { session, reply };
}

function patchRecords(session: SessionManager): SessionEntry[] {
	return session.getEntries().filter(entry => isEntryPatchRecord(entry));
}
function patchCount(record: unknown): number {
	if (!isRecord(record) || record.type !== "custom" || !isRecord(record.data)) return -1;
	return Array.isArray(record.data.patches) ? record.data.patches.length : -1;
}

describe("held entry patch records after a whole-file rewrite", () => {
	it("empties the records a published rewrite covered", async () => {
		using dir = TempDir.createSync("@omp-patch-publication-");
		const { session, reply } = await savedSession(dir.path(), new GatedStorage());
		await session.patchEntries([{ entryId: reply, message: { continued: true } }]);
		const [record] = patchRecords(session);
		expect(patchCount(record!)).toBe(1);

		await session.rewriteEntries();
		expect(patchCount(record!)).toBe(0);
	});

	it("keeps the records whole after a failed rewrite", async () => {
		using dir = TempDir.createSync("@omp-patch-publication-");
		const storage = new GatedStorage();
		const { session, reply } = await savedSession(dir.path(), storage);
		await session.patchEntries([{ entryId: reply, message: { continued: true } }]);
		const [record] = patchRecords(session);

		storage.failNext = true;
		await session.rewriteEntries().catch(() => undefined);
		expect(patchCount(record!)).toBe(1);
	});

	it("holds a record appended during a rewrite as the session file holds it", async () => {
		using dir = TempDir.createSync("@omp-patch-publication-");
		const storage = new GatedStorage();
		const { session, reply } = await savedSession(dir.path(), storage);
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		storage.hold = { reached: reached.resolve, release: release.promise };
		const rewrite = session.rewriteEntries();
		await reached.promise;

		const late = session.patchEntries([{ entryId: reply, message: { continued: true } }]);
		const [record] = patchRecords(session);
		release.resolve();
		await rewrite;
		await late;
		await session.flush();
		// Whether a later whole-file write covered the record decides its form in the file; the held one matches it.
		const lines = (await Bun.file(session.getSessionFile()!).text()).split("\n").filter(Boolean);
		const stored: unknown = JSON.parse(lines.find(line => line.includes(`"id":"${record!.id}"`))!);
		expect(patchCount(record)).toBe(patchCount(stored));
		// The rewrite's body was taken before the patch, so only the record carries it into the file.
		const file = session.getSessionFile()!;
		await session.close();
		const reopened = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
		sessions.push(reopened);
		const target = reopened.getEntry(reply);
		expect(target?.type === "message" ? (target.message as { continued?: boolean }).continued : undefined).toBe(true);
	});
});
