/**
 * A storage call that changes a session file reports the file it left inside the boundary of that change. File
 * storage makes the change and its report under the publish lock of each path it changes, so no writer that takes
 * that lock lands a file between them, and refuses a change the file it expects cannot take (another file at the path,
 * none, a title with no slot to go in) without changing any file; indexed storage reports a whole write once its
 * backend confirmed it, with the size the backend stored, whether the body starts with a title slot, and no file
 * identity.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	IndexedSessionStorage,
	type SessionStorageFullRead,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	absentExpectedFile,
	type ExpectedFile,
	FileSessionStorage,
	SessionLockError,
	SessionWriteConflictError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { MemoryBackend } from "../helpers/memory-session-backend";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const HEADER = `${JSON.stringify({ type: "session", version: 3, id: "receipts", timestamp: TIMESTAMP, cwd: "/w" })}\n`;
const BODY = `${serializeTitleSlot({ updatedAt: TIMESTAMP })}${HEADER}`;
const PACKAGE_DIR = path.join(import.meta.dir, "../..");
const SESSION_STORAGE_URL = pathToFileURL(path.join(PACKAGE_DIR, "src/session/session-storage.ts")).href;

/** The fields a manager writes against, as a plain record. */
function fields(file: ExpectedFile) {
	return { origin: file.origin, path: file.path, size: file.size, identity: file.identity, titleSlot: file.titleSlot };
}

function readIfPresent(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** A whole publish of `content` at `file` by `writer`, another writer that takes the file's publish lock: `"landed"` or its error. */
function publishBy(writer: FileSessionStorage, file: string, content: string): unknown {
	try {
		writer.writeTextSync(file, content);
		return "landed";
	} catch (error) {
		return error;
	}
}

describe("file storage reports each change of a session file under the publish lock of each path it changes", () => {
	let dir: string;
	let storage: FileSessionStorage;
	/** Another process's storage: it shares only the files and their locks. */
	let other: FileSessionStorage;

	beforeEach(async () => {
		dir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-storage-receipts-"));
		storage = new FileSessionStorage();
		other = new FileSessionStorage();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fsp.rm(dir, { recursive: true, force: true });
	});

	/** Publish `content` at `file` as a session of this storage does, and return the file it reported. */
	function written(file: string, content: string): ExpectedFile {
		let reported: ExpectedFile | undefined;
		storage.writeTextSync(file, content, { expectedSize: null, onPublished: next => (reported = next) });
		if (!reported) throw new Error("the publish reported no file");
		return reported;
	}

	it("undoes a cross-device move whose source cannot be removed without removing a file another writer published at the destination", async () => {
		await fsp.mkdir(path.join(dir, "from"));
		await fsp.mkdir(path.join(dir, "to"));
		const from = path.join(dir, "from", "session.jsonl");
		const to = path.join(dir, "to", "session.jsonl");
		const expected = written(from, BODY);
		const unlinkSync = fs.unlinkSync.bind(fs);
		let foreign: unknown = "not attempted";
		vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
			if (String(file) !== from) return unlinkSync(file);
			// Once the copy is linked at the destination, another writer publishes there, and the source cannot go.
			foreign = publishBy(other, to, "foreign\n");
			throw Object.assign(new Error("EACCES: source removal denied"), { code: "EACCES" });
		});
		const moved: ExpectedFile[] = [];
		await expect(
			storage.moveAcrossDevices(from, to, {
				expected: () => expected,
				onMoved: next => moved.push(next),
				maxCopies: 3,
			}),
		).rejects.toThrow("source removal denied");
		vi.restoreAllMocks();

		// What the other writer was told landed is at the destination once the move is undone.
		expect(readIfPresent(to)).toBe(foreign === "landed" ? "foreign\n" : undefined);
		// It was told nothing landed because the move held the destination's lock through its undoing.
		expect(foreign).toBeInstanceOf(SessionLockError);
		expect(readIfPresent(from)).toBe(BODY);
		expect(moved).toEqual([]);
		// The move let the destination's lock go: the other writer publishes there now.
		expect(publishBy(other, to, "foreign\n")).toBe("landed");
		expect(readIfPresent(to)).toBe("foreign\n");
	});

	it("moves across devices the file its caller's own write left at the source while a copy ran", async () => {
		await fsp.mkdir(path.join(dir, "from"));
		await fsp.mkdir(path.join(dir, "to"));
		const from = path.join(dir, "from", "session.jsonl");
		const to = path.join(dir, "to", "session.jsonl");
		let expected = written(from, BODY);
		const rewritten = `${BODY}{"type":"message"}\n`;
		const copyFile = fs.promises.copyFile.bind(fs.promises);
		let copies = 0;
		vi.spyOn(fs.promises, "copyFile").mockImplementation(async (source, target, mode) => {
			await copyFile(source, target, mode);
			// The caller rewrites its own session while the first copy is staged, and takes the file it left.
			if (++copies === 1) {
				storage.writeTextSync(from, rewritten, {
					expectedSize: expected.size,
					expectedIdentity: expected.identity,
					onPublished: next => (expected = next),
				});
			}
		});
		const moved: ExpectedFile[] = [];

		await storage.moveAcrossDevices(from, to, {
			expected: () => expected,
			onMoved: next => moved.push(next),
			maxCopies: 3,
		});
		vi.restoreAllMocks();

		expect(readIfPresent(to)).toBe(rewritten);
		expect(fs.existsSync(from)).toBe(false);
		expect(copies).toBe(2);
		expect(moved.map(fields)).toEqual([
			{
				origin: "write",
				path: to,
				size: Buffer.byteLength(rewritten),
				identity: storage.identifySync(to).identity,
				titleSlot: true,
			},
		]);
	});

	it("moves a file on one filesystem only while no writer of the destination holds its publish lock", async () => {
		const from = path.join(dir, "from.jsonl");
		const to = path.join(dir, "to.jsonl");
		const expected = written(from, BODY);
		const moved: ExpectedFile[] = [];
		let move: Promise<unknown> | undefined;
		const renameSync = other.renameSync.bind(other);
		vi.spyOn(other, "renameSync").mockImplementation((source, target) => {
			// The session moves its file to the destination while the other writer publishes there, under its lock.
			move ??= storage.rename(from, to, { expected: () => expected, onMoved: next => moved.push(next) }).then(
				() => "moved",
				(error: unknown) => error,
			);
			renameSync(source, target);
		});
		other.writeTextSync(to, "theirs\n");
		vi.restoreAllMocks();
		const outcome = await move;

		// The session's file is still at one of the paths: a move inside the publish loses it to that publish's rename.
		expect([readIfPresent(from), readIfPresent(to)]).toContain(BODY);
		expect(outcome).toBeInstanceOf(SessionLockError);
		expect(moved).toEqual([]);
		expect(readIfPresent(to)).toBe("theirs\n");
	});

	it("writes no title into a file of the expected size, with a title slot of its own, that another writer renamed over the session's", async () => {
		const file = path.join(dir, "titled.jsonl");
		const expected = written(file, BODY);
		const theirs = `${serializeTitleSlot({ title: "theirs", updatedAt: TIMESTAMP })}${"t".repeat(Buffer.byteLength(HEADER) - 1)}\n`;
		const staged = path.join(dir, "theirs.jsonl");
		fs.writeFileSync(staged, theirs);
		fs.renameSync(staged, file);
		const reports: ExpectedFile[] = [];

		const titled = storage.updateSessionTitle(
			file,
			{ title: "ours", updatedAt: TIMESTAMP },
			{ expectedSize: expected.size, expectedIdentity: expected.identity, onPublished: next => reports.push(next) },
		);

		await expect(titled).rejects.toBeInstanceOf(SessionWriteConflictError);
		expect(readIfPresent(file)).toBe(theirs);
		expect(reports).toEqual([]);
	});

	it("writes no title into the file it expects when another writer rewrote that file in place to start without a title slot", async () => {
		const file = path.join(dir, "slotless.jsonl");
		const expected = written(file, BODY);
		// Rewritten in place at the same size, the file keeps its identity, and its header stands where the slot was.
		const theirs = `${HEADER}${"t".repeat(Buffer.byteLength(BODY) - Buffer.byteLength(HEADER) - 1)}\n`;
		fs.writeFileSync(file, theirs);
		const reports: ExpectedFile[] = [];

		const refusal = await storage
			.updateSessionTitle(
				file,
				{ title: "ours", updatedAt: TIMESTAMP },
				{
					expectedSize: expected.size,
					expectedIdentity: expected.identity,
					onPublished: next => reports.push(next),
				},
			)
			.then(
				() => undefined,
				(error: unknown) => error,
			);

		expect({
			sameFile: storage.identifySync(file).identity === expected.identity,
			refused: refusal instanceof SessionWriteConflictError && refusal.replaced,
			untouched: readIfPresent(file) === theirs,
			reports,
		}).toEqual({ sameFile: true, refused: true, untouched: true, reports: [] });
	});

	it("writes no title while another writer holds the path's publish lock", async () => {
		const file = path.join(dir, "titled-locked.jsonl");
		const expected = written(file, BODY);
		// A publisher of a binary from before the OS gate holds the lockfile alone, and its rename is still to come.
		fs.writeFileSync(path.join(dir, ".titled-locked.jsonl.lock"), `${process.ppid}:${Date.now()}\n`);
		const reports: ExpectedFile[] = [];

		const titled = storage.updateSessionTitle(
			file,
			{ title: "ours", updatedAt: TIMESTAMP },
			{ expectedSize: expected.size, expectedIdentity: expected.identity, onPublished: next => reports.push(next) },
		);

		await expect(titled).rejects.toBeInstanceOf(SessionLockError);
		expect(readIfPresent(file)).toBe(BODY);
		expect(reports).toEqual([]);
	});

	it("creates the file a writer opens on a path that holds none, and reports the empty file it made", async () => {
		const file = path.join(dir, "new.jsonl");
		const reports: ExpectedFile[] = [];
		const writer = storage.openWriter(file, {
			expected: () => absentExpectedFile(file),
			onAppended: next => reports.push(next),
		});
		const made = storage.identifySync(file);
		await writer.close();

		expect(reports.map(fields)).toEqual([
			{ origin: "write", path: file, size: 0, identity: made.identity, titleSlot: false },
		]);
	});

	it("creates no file where the writer's session expects one that is gone", async () => {
		const file = path.join(dir, "deleted.jsonl");
		const expected = written(file, BODY);
		// Another process deleted the session's file: a file made now would hold appended entries and no header.
		fs.unlinkSync(file);
		const reports: ExpectedFile[] = [];

		expect(() =>
			storage.openWriter(file, { expected: () => expected, onAppended: next => reports.push(next) }),
		).toThrow(SessionWriteConflictError);
		expect(fs.existsSync(file)).toBe(false);
		expect(reports).toEqual([]);
	});

	it("truncates the file a writer opens with `w` when it is the file expected there, and reports the empty file", async () => {
		const file = path.join(dir, "truncated.jsonl");
		const expected = written(file, BODY);
		const reports: ExpectedFile[] = [];
		const writer = storage.openWriter(file, {
			flags: "w",
			expected: () => expected,
			onAppended: next => reports.push(next),
		});
		await writer.close();

		expect(readIfPresent(file)).toBe("");
		expect(reports.map(fields)).toEqual([
			{ origin: "write", path: file, size: 0, identity: expected.identity, titleSlot: false },
		]);
	});

	it("truncates no file another writer renamed over the one expected", async () => {
		const file = path.join(dir, "replaced.jsonl");
		const expected = written(file, BODY);
		const replacement = path.join(dir, "replacement.jsonl");
		const theirs = "t".repeat(Buffer.byteLength(BODY) - 1).concat("\n");
		fs.writeFileSync(replacement, theirs);
		fs.renameSync(replacement, file);
		const reports: ExpectedFile[] = [];

		expect(() =>
			storage.openWriter(file, { flags: "w", expected: () => expected, onAppended: next => reports.push(next) }),
		).toThrow(SessionWriteConflictError);
		expect(readIfPresent(file)).toBe(theirs);
		expect(reports).toEqual([]);
	});

	it("gives a session that appends through its writer the file the append reported: the same file, at its identity and new size", async () => {
		const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		const before = storage.identifySync(file);

		manager.appendMessage({ role: "user", content: "appended through the writer", timestamp: 1 });
		await manager.flush();
		const after = storage.identifySync(file);
		const expected = manager.getExpectedFile();
		await manager.close();

		// An append leaves the file the path held there, longer.
		expect({
			appended: after.identity === before.identity && after.size > before.size,
			identified: after.identity !== "",
			expected: expected && fields(expected),
		}).toEqual({
			appended: true,
			identified: true,
			expected: { origin: "write", path: file, size: after.size, identity: after.identity, titleSlot: true },
		});
	});

	it("creates no file while another writer holds the path's publish lock", () => {
		const file = path.join(dir, "locked.jsonl");
		// A publisher of a binary from before the OS gate holds the lockfile alone, and its rename is still to come.
		fs.writeFileSync(path.join(dir, ".locked.jsonl.lock"), `${process.ppid}:${Date.now()}\n`);

		expect(() => storage.openWriter(file, { expected: () => absentExpectedFile(file) })).toThrow(SessionLockError);
		expect(fs.existsSync(file)).toBe(false);
	});

	it("opens a writer once a whole publish that another process holds the lock for has landed, then appends after it", async () => {
		const file = path.join(dir, "published.jsonl");
		// Another process publishes the session whole and holds the publish lock 150 ms from inside its rename step.
		// The wait under test is bounded by the real clock against an OS lock another process holds, so the hold is
		// real time; the child says it holds the lock by a synchronous write to its stdout pipe.
		const script = `import * as fs from "node:fs";
import { FileSessionStorage } from ${JSON.stringify(SESSION_STORAGE_URL)};
class HeldPublish extends FileSessionStorage {
	renameSync(source, target) {
		fs.writeSync(1, "holding\\n");
		Bun.sleepSync(150);
		super.renameSync(source, target);
	}
}
new HeldPublish().writeTextSync(${JSON.stringify(file)}, ${JSON.stringify(BODY)}, { expectedSize: null });
`;
		const publisher = Bun.spawn({
			cmd: [process.execPath, "--eval", script],
			cwd: PACKAGE_DIR,
			stdout: "pipe",
			stderr: "pipe",
			timeout: 30_000,
		});
		const signal = publisher.stdout.getReader();
		await signal.read();
		signal.releaseLock();

		const writer = storage.openWriter(file);
		writer.appendSync?.("line\n");
		await writer.close();
		const [stderr, exitCode] = await Promise.all([new Response(publisher.stderr).text(), publisher.exited]);

		expect(exitCode, stderr).toBe(0);
		expect(readIfPresent(file)).toBe(`${BODY}line\n`);
	});

	it("appends nothing to the file it holds, and refuses the append, when that file leaves the path between the append's two stats of it", async () => {
		const file = path.join(dir, "unlinked-between-stats.jsonl");
		const expected = written(file, BODY);
		const reports: ExpectedFile[] = [];
		const writer = storage.openWriter(file, { expected: () => expected, onAppended: next => reports.push(next) });
		// A descriptor of the test's own still reads the file once no path names it.
		const held = fs.openSync(file, "r");
		const statSync = fs.statSync;
		let deleted = false;
		// The append's stat through a descriptor found the file; another process deletes it before the stat by name.
		vi.spyOn(fs, "statSync").mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
			if (!deleted && String(target) === file) {
				deleted = true;
				fs.unlinkSync(file);
			}
			return statSync(target, options);
		}) as typeof fs.statSync);
		let refusal: unknown;
		try {
			writer.appendSync?.("line\n");
		} catch (error) {
			refusal = error;
		}
		vi.restoreAllMocks();
		const heldSize = fs.fstatSync(held).size;
		fs.closeSync(held);
		await writer.close();

		expect({
			deleted,
			refused: refusal instanceof SessionWriteConflictError,
			heldSize,
			present: fs.existsSync(file),
			reports,
		}).toEqual({ deleted: true, refused: true, heldSize: Buffer.byteLength(BODY), present: false, reports: [] });
	});

	it("refuses an append whose file leaves the path once its line is written, and puts no file at the path", async () => {
		const file = path.join(dir, "unlinked-after-write.jsonl");
		const expected = written(file, BODY);
		const writer = storage.openWriter(file, { expected: () => expected });
		const writeSync = fs.writeSync;
		let deleted = false;
		// Another process deletes the session file just after the append wrote its line through the held descriptor.
		vi.spyOn(fs, "writeSync").mockImplementation(((...args: Parameters<typeof fs.writeSync>) => {
			const count = writeSync(...args);
			if (!deleted) {
				deleted = true;
				fs.unlinkSync(file);
			}
			return count;
		}) as typeof fs.writeSync);
		let refusal: unknown;
		try {
			writer.appendSync?.("line\n");
		} catch (error) {
			refusal = error;
		}
		vi.restoreAllMocks();
		await writer.close();

		expect({ deleted, refused: refusal instanceof SessionWriteConflictError, present: fs.existsSync(file) }).toEqual({
			deleted: true,
			refused: true,
			present: false,
		});
	});

	it("deletes a session file and reports no file there before any writer can land one", async () => {
		const file = path.join(dir, "deleted.jsonl");
		written(file, BODY);
		let seen: { reported: ExpectedFile; foreign: unknown; present: boolean } | undefined;

		await storage.deleteSessionWithArtifacts(file, {
			onDeleted: next => {
				const foreign = publishBy(other, file, "recreated\n");
				seen = { reported: next, foreign, present: fs.existsSync(file) };
			},
		});

		expect(seen && { size: seen.reported.size, path: seen.reported.path }).toEqual({ size: null, path: file });
		// When the report is taken, the path still holds no file: the other writer waits for the delete's lock.
		expect(seen?.present).toBe(false);
		expect(seen?.foreign).toBeInstanceOf(SessionLockError);
		expect(fs.existsSync(file)).toBe(false);
	});

	it("deletes no write another writer landed while a conditional delete read the file", async () => {
		const file = path.join(dir, "draft.jsonl");
		written(file, BODY);
		let foreign: unknown = "not attempted";
		const reports: ExpectedFile[] = [];

		const deleted = await storage.deleteSessionWithArtifactsIf(
			file,
			content => {
				foreign = publishBy(other, file, `${BODY}{"type":"message"}\n`);
				return content === BODY;
			},
			{ onDeleted: next => reports.push(next) },
		);

		// What the other writer was told landed is still there: a delete never removes a write it did not read.
		expect(readIfPresent(file)).toBe(foreign === "landed" ? `${BODY}{"type":"message"}\n` : undefined);
		expect(foreign).toBeInstanceOf(SessionLockError);
		expect(deleted).toBe(true);
		expect(reports.map(report => ({ path: report.path, size: report.size }))).toEqual([{ path: file, size: null }]);
	});
});

/**
 * A {@link MemoryBackend} that can hold its next full write once it started, refuse it, or store it and then fail,
 * and hold its next whole read once it read the stored text.
 */
class ControlledWriteBackend extends MemoryBackend {
	#held: { started: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
	#heldRead: { read: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
	next: "refuse" | "store-then-fail" | undefined;

	/** Hold the next full write until `release()`; `started` resolves once it reached the backend. */
	holdNext(): { started: Promise<void>; release: () => void } {
		const held = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		this.#held = held;
		return { started: held.started.promise, release: () => held.release.resolve() };
	}

	/** Hold the next whole read until `release()`, with what it read; `read` resolves once it read. */
	holdNextRead(): { read: Promise<void>; release: () => void } {
		const held = { read: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		this.#heldRead = held;
		return { read: held.read.promise, release: () => held.release.resolve() };
	}

	override async readFull(file: string): Promise<SessionStorageFullRead | null> {
		const read = await super.readFull(file);
		const held = this.#heldRead;
		if (held) {
			this.#heldRead = undefined;
			held.read.resolve();
			await held.release.promise;
		}
		return read;
	}

	override async writeFull(file: string, content: string): Promise<void> {
		const held = this.#held;
		if (held) {
			this.#held = undefined;
			held.started.resolve();
			await held.release.promise;
		}
		const outcome = this.next;
		this.next = undefined;
		if (outcome === "refuse") throw new Error("EIO: synthetic refused write");
		await super.writeFull(file, content);
		if (outcome === "store-then-fail") throw new Error("ECONNRESET: synthetic lost reply");
	}
}

describe("indexed storage reports a whole write once its backend confirms it", () => {
	const file = "/sessions/receipts.jsonl";

	async function indexed(): Promise<{ backend: ControlledWriteBackend; storage: IndexedSessionStorage }> {
		const backend = new ControlledWriteBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		return { backend, storage };
	}

	it("reports a synchronous whole write at its confirmation, with the size stored, its title slot and no identity", async () => {
		const { backend, storage } = await indexed();
		const held = backend.holdNext();
		const reports: ExpectedFile[] = [];

		storage.writeTextSync(file, BODY, { expectedSize: null, onPublished: next => reports.push(next) });
		await held.started;
		const atQueueTime = reports.length;
		held.release();
		await storage.confirmWrites(file);

		expect(atQueueTime).toBe(0);
		expect(reports.map(fields)).toEqual([
			{ origin: "write", path: file, size: Buffer.byteLength(BODY), identity: "", titleSlot: true },
		]);
	});

	it("reports no synchronous whole write its backend refused", async () => {
		const { backend, storage } = await indexed();
		backend.next = "refuse";
		const reports: ExpectedFile[] = [];

		storage.writeTextSync(file, BODY, { expectedSize: null, onPublished: next => reports.push(next) });

		await expect(storage.confirmWrites(file)).rejects.toThrow("synthetic refused write");
		expect(reports).toEqual([]);
	});

	it("reports an atomic whole write before it returns, with a body that starts with no title slot", async () => {
		const { storage } = await indexed();
		const reports: ExpectedFile[] = [];

		await storage.writeTextAtomic(file, HEADER, { expectedSize: null, onPublished: next => reports.push(next) });

		expect(reports.map(fields)).toEqual([
			{ origin: "write", path: file, size: Buffer.byteLength(HEADER), identity: "", titleSlot: false },
		]);
	});

	it("reports an atomic whole write its backend stored though the reply was lost", async () => {
		const { backend, storage } = await indexed();
		backend.next = "store-then-fail";
		const reports: ExpectedFile[] = [];

		await storage.writeTextAtomic(file, BODY, { expectedSize: null, onPublished: next => reports.push(next) });

		expect(backend.sessions.get(file)).toBe(BODY);
		expect(reports.map(fields)).toEqual([
			{ origin: "write", path: file, size: Buffer.byteLength(BODY), identity: "", titleSlot: true },
		]);
	});

	it("reports no file a failed atomic write's read-back proved once a later write of the path confirmed", async () => {
		const { backend, storage } = await indexed();
		await storage.writeTextAtomic(file, HEADER, { expectedSize: null });
		// A manager's expected file: the last file a write of its own reported.
		let expected: ExpectedFile | undefined;
		const report = (next: ExpectedFile): void => {
			expected = next;
		};
		backend.next = "store-then-fail";
		const readBack = backend.holdNextRead();
		const atomic = storage.writeTextAtomic(file, BODY, {
			expectedSize: Buffer.byteLength(HEADER),
			onPublished: report,
		});
		// The atomic write's read-back has read its body; a later synchronous write lands before the read-back ends.
		await readBack.read;
		const later = `${BODY}{"type":"message"}\n`;
		storage.writeTextSync(file, later, { expectedSize: Buffer.byteLength(BODY), onPublished: report });
		await storage.confirmWrites(file);
		readBack.release();
		await atomic;

		expect(backend.sessions.get(file)).toBe(later);
		expect(expected && fields(expected)).toEqual({
			origin: "write",
			path: file,
			size: Buffer.byteLength(later),
			identity: "",
			titleSlot: true,
		});
	});
});
