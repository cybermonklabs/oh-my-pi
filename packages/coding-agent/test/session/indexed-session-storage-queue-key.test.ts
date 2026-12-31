/**
 * The appends to one row go to the backend in call order under every spelling of its key. A backend whose keys
 * compare more loosely than the path (MySQL's PAD SPACE: a trailing space names the row the path names, see
 * `SqlSessionStorage.queueKey`) queues both spellings as one path; so a write under the other spelling closes the
 * append batch still gathering lines, and a line appended after that write goes behind it, never into the batch
 * queued ahead of it. The control writes under the same spelling.
 */
import { expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { FILE, mustObserve } from "./sql-lease-commit-gate";

/** The storage over a backend that, as MySQL's PAD SPACE does, reads trailing spaces as no part of a key. */
class PadSpaceStorage extends IndexedSessionStorage {
	protected override queueKey(path: string): string {
		return path.replace(/ +$/, "");
	}
}

for (const spelling of ["trailing space", "same spelling"] as const) {
	it(`${spelling === "same spelling" ? "control: " : ""}a line appended after a write under the ${spelling} spelling lands after it`, async () => {
		const calls: string[] = [];
		const firstEntered = Promise.withResolvers<void>();
		const firstHeld = Promise.withResolvers<void>();
		const name = (path: string): string => (path === FILE ? "path" : "path+space");
		const backend: SessionStorageBackend = {
			init: async () => {},
			loadIndex: async (): Promise<SessionStorageIndexEntry[]> => [],
			readFull: async () => null,
			readSlices: async () => ["", "", undefined],
			async writeFull(path, content) {
				calls.push(`write ${name(path)} ${content.trim()}`);
			},
			async append(path, line) {
				calls.push(`append ${name(path)} ${line.trim()}`);
				if (line.startsWith("L0")) {
					firstEntered.resolve();
					await firstHeld.promise;
				}
			},
			async appendBatch(path, lines) {
				calls.push(`batch ${name(path)} ${lines.map(line => line.trim()).join("+")}`);
			},
			async updateSessionTitle() {},
			async truncate() {},
			async remove() {},
			async move() {},
		};
		const store = new PadSpaceStorage(backend);
		await store.initialize();
		const target = spelling === "trailing space" ? `${FILE} ` : FILE;
		const writer = store.openWriter(FILE, { flags: "a" });
		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("UNKNOWN: the writer has no synchronous append");
		try {
			appendSync("L0\n");
			await mustObserve(firstEntered.promise, "the first append in the backend");
			// The path's queue is busy: L1 starts a batch that gathers lines, then the write is queued behind it.
			appendSync("L1\n");
			store.writeTextSync(target, "W\n");
			appendSync("L2\n");
		} finally {
			firstHeld.resolve();
		}
		await writer.close();
		await store.drain();
		console.log("QUEUE-KEY", JSON.stringify({ spelling, calls }));
		expect(calls).toEqual(["append path L0", "append path L1", `write ${name(target)} W`, "append path L2"]);
	});
}
