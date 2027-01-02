/**
 * The appends to one row go to the backend in call order under every spelling of its key. A backend whose keys
 * compare more loosely than the path (MySQL's PAD SPACE: a trailing space names the row the path names, see
 * `SqlSessionStorage.queueKey`) queues both spellings as one path. Each queued line goes to the backend as an append
 * of its own (each append is a request of its own), so a write under the other spelling goes between the lines in call
 * order, and a line appended under the other spelling goes under its own spelling, in call order. A wait for the
 * writes of a session (`drainSessions`) named by the other spelling waits for the writes queued under the first, and
 * a drain of the path waits for a write turn held under the other spelling (`holdWriteTurn`). A spelling released
 * while a write under the other one is queued leaves the cache once that write settled. The controls use one
 * spelling.
 *
 * A stated limit: the local index keeps a size for each spelling (`_appendForWriter` in indexed-session-storage.ts
 * reads `#index.get(path)` by the path as written), so positional appends under two spellings of one row in one
 * store compare against the size their own spelling last saw. The store's size check then refuses the append
 * (expected one size, actual another): nothing lands at a wrong offset, and the session reports a failed write.
 * Session paths name a row by one spelling; only a caller that mixes them meets this.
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

/**
 * A backend that records each call by the spelling it names, and holds the append of the line `L0` until let go.
 * `scoped`: it reads scopes (`scopeReads: "range"`), so the storage loads only the paths it is asked for and a
 * released path leaves its cache; without it the storage loads every path and keeps each.
 */
function recordingBackend({ scoped = false }: { scoped?: boolean } = {}) {
	const calls: string[] = [];
	const firstEntered = Promise.withResolvers<void>();
	const firstHeld = Promise.withResolvers<void>();
	const name = (path: string): string => (path === FILE ? "path" : "path+space");
	const backend: SessionStorageBackend = {
		...(scoped ? { scopeReads: "range" as const } : {}),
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
		async updateSessionTitle() {},
		async truncate() {},
		async remove() {},
		async move() {},
	};
	return { backend, calls, firstEntered, firstHeld, name };
}

for (const spelling of ["trailing space", "same spelling"] as const) {
	it(`${spelling === "same spelling" ? "control: " : ""}a line appended after a write under the ${spelling} spelling goes to the backend after it`, async () => {
		const { backend, calls, firstEntered, firstHeld, name } = recordingBackend();
		const store = new PadSpaceStorage(backend);
		await store.initialize();
		const target = spelling === "trailing space" ? `${FILE} ` : FILE;
		const writer = store.openWriter(FILE, { flags: "a" });
		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("UNKNOWN: the writer has no synchronous append");
		try {
			appendSync("L0\n");
			await mustObserve(firstEntered.promise, "the first append in the backend");
			// The path's queue is busy: L1 waits in it, then the write is queued behind it.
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

	it(`${spelling === "same spelling" ? "control: " : ""}a line appended under the ${spelling} spelling goes to the backend under its own spelling, in call order`, async () => {
		const { backend, calls, firstEntered, firstHeld } = recordingBackend();
		const store = new PadSpaceStorage(backend);
		await store.initialize();
		const other = spelling === "trailing space" ? `${FILE} ` : FILE;
		const writer = store.openWriter(FILE, { flags: "a" });
		const otherWriter = store.openWriter(other, { flags: "a" });
		const appendSync = writer.appendSync?.bind(writer);
		const otherAppendSync = otherWriter.appendSync?.bind(otherWriter);
		if (!appendSync || !otherAppendSync) throw new Error("UNKNOWN: a writer has no synchronous append");
		try {
			appendSync("L0\n");
			await mustObserve(firstEntered.promise, "the first append in the backend");
			// The path's queue is busy: L1 waits in it; L2 comes under the other spelling.
			appendSync("L1\n");
			otherAppendSync("L2\n");
			appendSync("L3\n");
		} finally {
			firstHeld.resolve();
		}
		await Promise.all([writer.close(), otherWriter.close()]);
		await store.drain();
		console.log("QUEUE-KEY-LINES", JSON.stringify({ spelling, calls }));
		expect(calls).toEqual([
			"append path L0",
			"append path L1",
			`append ${spelling === "same spelling" ? "path" : "path+space"} L2`,
			"append path L3",
		]);
	});
}

for (const spelling of ["trailing space", "same spelling"] as const) {
	const control = spelling === "same spelling" ? "control: " : "";
	it(`${control}a wait for a session's writes named by the ${spelling} spelling waits for a queued append`, async () => {
		const { backend, firstEntered, firstHeld } = recordingBackend();
		const store = new PadSpaceStorage(backend);
		await store.initialize();
		const named = spelling === "trailing space" ? `${FILE} ` : FILE;
		const writer = store.openWriter(FILE, { flags: "a" });
		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("UNKNOWN: the writer has no synchronous append");
		let early: string;
		try {
			appendSync("L0\n");
			await mustObserve(firstEntered.promise, "the first append in the backend");
			const drained = store.drainSessions(() => [named]).then(() => "drained");
			early = await Promise.race([drained, Bun.sleep(200).then(() => "waiting")]);
		} finally {
			firstHeld.resolve();
		}
		await writer.close();
		await store.drain();
		expect(early).toBe("waiting");
	});

	it(`${control}a path released under the ${spelling} spelling while a write is queued leaves the cache once it settled`, async () => {
		const { backend, firstEntered, firstHeld } = recordingBackend({ scoped: true });
		const store = new PadSpaceStorage(backend);
		await store.initialize();
		const alias = spelling === "trailing space" ? `${FILE} ` : FILE;
		await store.load({ paths: [...new Set([FILE, alias])] });
		if (!store.isLoaded(alias) || !store.isLoaded(FILE)) throw new Error("UNKNOWN: the paths did not load");
		store.holdPath(alias);
		const writer = store.openWriter(FILE, { flags: "a" });
		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("UNKNOWN: the writer has no synchronous append");
		let whileQueued: boolean;
		try {
			appendSync("L0\n");
			await mustObserve(firstEntered.promise, "the first append in the backend");
			store.releasePath(alias);
			whileQueued = store.isLoaded(alias);
		} finally {
			firstHeld.resolve();
		}
		await writer.close();
		await store.drain();
		expect({ whileQueued, settled: store.isLoaded(alias) }).toEqual({ whileQueued: true, settled: false });
	});

	// If this regresses, a drain of the session ends while a write turn held under the other spelling is still held,
	// so the writes the caller holds back are not waited for.
	it(`${control}a drain of the path waits for a write turn held under the ${spelling} spelling`, async () => {
		const { backend } = recordingBackend();
		const store = new PadSpaceStorage(backend);
		await store.initialize();
		const held = spelling === "trailing space" ? `${FILE} ` : FILE;
		const release = store.holdWriteTurn(held);
		const drained = store.drain(FILE).then(() => "drained");
		const early = await Promise.race([drained, Bun.sleep(200).then(() => "waiting")]);
		release();
		expect({ early, drained: await drained }).toEqual({ early: "waiting", drained: "drained" });
	});
}
