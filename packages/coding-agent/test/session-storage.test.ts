import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageChunk,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
	type SessionStorageReadTitle,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SESSION_TITLE_SLOT_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	type ExpectedFile,
	FileSessionStorage,
	SessionLockError,
	type SessionStorageWriteOptions,
	SessionWriteConflictError,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	parseTitleSlotLine,
	type SessionTitleUpdate,
	serializeTitleSlot,
} from "@oh-my-pi/pi-coding-agent/session/session-title-slot";

/**
 * One session whose title metadata holds only the title updates that
 * committed: the first one waits until the test fails it
 * ({@link rejectFirstUpdate}), which commits nothing, and every later one
 * commits at once. Readers get that title with the bytes, as a shared backend
 * gives it to every store over it.
 */
class ControlledTitleUpdateBackend implements SessionStorageBackend {
	readonly #sessionPath: string;
	#content: string;
	#mtimeMs = 1;
	#title: SessionStorageReadTitle = { title: "Old", source: "auto", updatedAt: "t0" };
	#firstUpdate: PromiseWithResolvers<void> | undefined;
	#updateCount = 0;
	/** Resolves once the first title update reached this backend. */
	readonly firstUpdateStarted = Promise.withResolvers<void>();

	constructor(sessionPath: string, content: string) {
		this.#sessionPath = sessionPath;
		this.#content = content;
	}

	init(): Promise<void> {
		return Promise.resolve();
	}

	loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		return Promise.resolve([
			{ path: this.#sessionPath, size: Buffer.byteLength(this.#content), mtimeMs: this.#mtimeMs },
		]);
	}

	readFull(path: string): Promise<SessionStorageFullRead | null> {
		return Promise.resolve(path === this.#sessionPath ? { text: this.#content, title: this.#title } : null);
	}

	readSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
	): Promise<[string, string, SessionStorageReadTitle]> {
		if (path !== this.#sessionPath) return Promise.resolve(["", "", undefined]);
		const suffix = suffixBytes > 0 ? this.#content.slice(-suffixBytes) : "";
		return Promise.resolve([this.#content.slice(0, prefixBytes), suffix, this.#title]);
	}

	writeFull(_path: string, content: string, mtimeMs: number, title?: SessionTitleUpdate): Promise<void> {
		this.#content = content;
		this.#mtimeMs = mtimeMs;
		this.#title = title;
		return Promise.resolve();
	}

	append(_path: string, line: string, mtimeMs: number): Promise<void> {
		this.#content += line;
		this.#mtimeMs = mtimeMs;
		return Promise.resolve();
	}

	async updateSessionTitle(_path: string, title: SessionTitleUpdate, mtimeMs: number): Promise<void> {
		this.#updateCount++;
		if (this.#updateCount === 1) {
			this.#firstUpdate = Promise.withResolvers<void>();
			this.firstUpdateStarted.resolve();
			await this.#firstUpdate.promise;
		}
		this.#title = title;
		this.#mtimeMs = mtimeMs;
	}

	truncate(_path: string, mtimeMs: number): Promise<void> {
		this.#content = "";
		this.#mtimeMs = mtimeMs;
		this.#title = undefined;
		return Promise.resolve();
	}

	remove(_paths: string[]): Promise<void> {
		this.#content = "";
		return Promise.resolve();
	}

	move(_src: string, _dst: string, _mtimeMs: number): Promise<void> {
		return Promise.resolve();
	}

	/** Fail the first title update before it commits anything. */
	rejectFirstUpdate(error: Error): void {
		if (!this.#firstUpdate) throw new Error("First title update has not started");
		this.#firstUpdate.reject(error);
	}
}
describe("FileSessionStorage writer", () => {
	let tempDir: string;
	let storage: FileSessionStorage;

	beforeEach(async () => {
		tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-session-writer-"));
		storage = new FileSessionStorage();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fsp.rm(tempDir, { recursive: true, force: true });
	});

	it("makes each append visible on disk without awaiting a microtask", () => {
		const sessionPath = path.join(tempDir, "immediate.jsonl");
		const writer = storage.openWriter(sessionPath, { flags: "w" });
		// Contract: visibility must not depend on awaiting the returned Promise
		// (or a microtask drain). appendSync / the sync body of append writes
		// before return; awaiting alone would pass on the old microtask writer.
		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("File writer must expose appendSync");
		appendSync("one\n");
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("one\n");
		appendSync("two\n");
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("one\ntwo\n");
		void writer.close();
	});

	it("appends without creating or removing a lockfile beside the session", () => {
		const sessionPath = path.join(tempDir, "no-lockfile.jsonl");
		const writer = storage.openWriter(sessionPath, { flags: "w" });
		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("File writer must expose appendSync");
		// Each transcript line used to claim `.<session>.lock` (create, record,
		// stat, close) and unlink it again: two directory mutations per append.
		// The OS gate alone serializes current writers, so appends must leave
		// the session directory untouched apart from the transcript itself.
		const openSpy = vi.spyOn(fs, "openSync");
		const unlinkSpy = vi.spyOn(fs, "unlinkSync");
		for (const line of ["one\n", "two\n", "three\n"]) appendSync(line);
		const touched = [...openSpy.mock.calls, ...unlinkSpy.mock.calls].map(call => String(call[0]));
		vi.restoreAllMocks();
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("one\ntwo\nthree\n");
		expect(touched.filter(file => file.endsWith(".lock"))).toEqual([]);
		void writer.close();
	});

	it("fails an append closed while a previous-binary publisher holds the lockfile", async () => {
		const sessionPath = path.join(tempDir, "legacy-held.jsonl");
		fs.writeFileSync(sessionPath, "old\n");
		const writer = storage.openWriter(sessionPath);
		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("File writer must expose appendSync");
		// A binary that predates the OS gate publishes under the lockfile alone:
		// it claimed the name and passed its size check, and its rename will
		// replace this file. Appending now would land a line that rename erases.
		fs.writeFileSync(path.join(tempDir, ".legacy-held.jsonl.lock"), `${process.ppid}:${Date.now()}\n`);
		expect(() => appendSync("new-entry\n")).toThrow(SessionLockError);
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("old\n");
		await expect(writer.close()).rejects.toBeInstanceOf(SessionLockError);
	});

	it("re-appends a line a previous-binary publisher renamed away mid-append", () => {
		const sessionPath = path.join(tempDir, "legacy-race.jsonl");
		const lockPath = path.join(tempDir, ".legacy-race.jsonl.lock");
		const stagedPath = path.join(tempDir, ".legacy-race.jsonl.staged.tmp");
		fs.writeFileSync(sessionPath, "old\n");
		fs.writeFileSync(stagedPath, "old\nrewrite\n");
		const writer = storage.openWriter(sessionPath);
		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("File writer must expose appendSync");
		// The previous binary claims the lockfile after our check, sizes the
		// session before our line lands, then publishes its rewrite over the path
		// and releases: the line is now only in the replaced inode. Publishing
		// moves the old file aside first, as Windows publishers do when a writer
		// still holds it open.
		const existsSync = fs.existsSync;
		let published = false;
		vi.spyOn(fs, "existsSync").mockImplementation((file: fs.PathLike) => {
			if (!published && String(file) === lockPath && fs.readFileSync(sessionPath, "utf8") === "old\nnew-entry\n") {
				published = true;
				fs.renameSync(sessionPath, path.join(tempDir, "legacy-race.jsonl.bak"));
				fs.renameSync(stagedPath, sessionPath);
			}
			return existsSync(file);
		});
		appendSync("new-entry\n");
		vi.restoreAllMocks();
		expect(published).toBe(true);
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("old\nrewrite\nnew-entry\n");
		expect(fs.existsSync(lockPath)).toBe(false);
		void writer.close();
	});

	it("preserves append order through flush and close", async () => {
		const sessionPath = path.join(tempDir, "ordered.jsonl");
		const writer = storage.openWriter(sessionPath, { flags: "w" });
		await writer.append("one\n");
		await writer.append("two\n");

		await writer.flush();
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("one\ntwo\n");
		await writer.close();
	});

	it("flushes queued appends before closing", async () => {
		const sessionPath = path.join(tempDir, "closed.jsonl");
		const writer = storage.openWriter(sessionPath, { flags: "w" });
		await writer.append("one\n");
		await writer.append("two\n");
		await writer.close();

		expect(fs.readFileSync(sessionPath, "utf8")).toBe("one\ntwo\n");
	});

	it("rejects appendSync and append when the underlying write fails", async () => {
		const sessionPath = path.join(tempDir, "append-error.jsonl");
		const writer = storage.openWriter(sessionPath, { flags: "w" });
		vi.spyOn(fs, "writeSync").mockImplementation(() => {
			throw new Error("disk full");
		});

		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("File writer must expose appendSync");
		expect(() => appendSync("one\n")).toThrow("disk full");
		await expect(writer.append("two\n")).rejects.toThrow("disk full");
		await expect(writer.close()).rejects.toThrow("disk full");
	});

	it("rolls back bytes from a partial append before surfacing the error", () => {
		const sessionPath = path.join(tempDir, "partial-append.jsonl");
		fs.writeFileSync(sessionPath, "complete\n");
		const writer = storage.openWriter(sessionPath);
		vi.spyOn(fs, "writeSync")
			.mockImplementationOnce(() => {
				fs.appendFileSync(sessionPath, "par");
				return 3;
			})
			.mockImplementation(() => {
				throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
			});
		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("File writer must expose appendSync");
		expect(() => appendSync("partial entry\n")).toThrow("ENOSPC");
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("complete\n");
	});

	it("rolls back a partial append through a reopened handle when the append handle refuses truncation", () => {
		const sessionPath = path.join(tempDir, "append-handle-no-truncate.jsonl");
		fs.writeFileSync(sessionPath, "complete\n");
		const writer = storage.openWriter(sessionPath);
		const ftruncateSync = fs.ftruncateSync;
		// Windows refuses ftruncate on an O_APPEND handle; the reopened handle must succeed.
		vi.spyOn(fs, "ftruncateSync")
			.mockImplementationOnce(() => {
				throw Object.assign(new Error("EPERM: operation not permitted, ftruncate"), { code: "EPERM" });
			})
			.mockImplementation((fd, len) => ftruncateSync(fd, len));
		vi.spyOn(fs, "writeSync")
			.mockImplementationOnce(() => {
				fs.appendFileSync(sessionPath, "par");
				return 3;
			})
			.mockImplementation(() => {
				throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
			});

		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("File writer must expose appendSync");
		expect(() => appendSync("partial entry\n")).toThrow("ENOSPC");
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("complete\n");
	});

	it("does not truncate a replacement session when append rollback reopens the path", async () => {
		const sessionPath = path.join(tempDir, "original.jsonl");
		const replacementPath = path.join(tempDir, "replacement.jsonl");
		fs.writeFileSync(sessionPath, "old\n");
		fs.writeFileSync(replacementPath, "replacement session\n");
		const writer = storage.openWriter(sessionPath);
		const openSync = fs.openSync;
		vi.spyOn(fs, "writeSync").mockImplementation(() => {
			throw new Error("disk full");
		});
		vi.spyOn(fs, "ftruncateSync").mockImplementationOnce(() => {
			throw new Error("append handle cannot truncate");
		});
		vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) =>
			openSync(file === sessionPath && flags === "r+" ? replacementPath : file, flags, mode),
		);

		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("File writer must expose appendSync");
		expect(() => appendSync("new\n")).toThrow("partial bytes could not be rolled back");
		expect(fs.readFileSync(replacementPath, "utf8")).toBe("replacement session\n");
		await expect(writer.close()).rejects.toThrow("partial bytes could not be rolled back");
	});
});

describe("FileSessionStorage.deleteSessionWithArtifacts", () => {
	let tempDir: string;
	let storage: FileSessionStorage;

	beforeEach(async () => {
		tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-session-storage-"));
		storage = new FileSessionStorage();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fsp.rm(tempDir, { recursive: true, force: true });
	});

	async function createSessionFile(name: string): Promise<string> {
		const sessionPath = path.join(tempDir, `${name}.jsonl`);
		await Bun.write(
			sessionPath,
			`${JSON.stringify({ type: "session", id: "session-id", timestamp: "2025-01-01T00:00:00Z", cwd: tempDir })}\n`,
		);
		return sessionPath;
	}

	it("succeeds when the artifact directory is already absent", async () => {
		const sessionPath = await createSessionFile("missing-artifacts");
		const artifactsDir = sessionPath.slice(0, -6);

		expect(fs.existsSync(sessionPath)).toBe(true);
		expect(fs.existsSync(artifactsDir)).toBe(false);

		await expect(storage.deleteSessionWithArtifacts(sessionPath)).resolves.toBeUndefined();
		expect(fs.existsSync(sessionPath)).toBe(false);
		expect(fs.existsSync(artifactsDir)).toBe(false);
	});

	it("throws when artifact cleanup fails after the session file is deleted", async () => {
		const sessionPath = await createSessionFile("cleanup-failure");
		const artifactsDir = sessionPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "artifact payload");

		const rmError = new Error("permission denied");
		const rmSpy = vi.spyOn(fsp, "rm").mockRejectedValueOnce(rmError);

		await expect(storage.deleteSessionWithArtifacts(sessionPath)).rejects.toThrow(
			`Session file deleted but failed to remove artifacts directory ${artifactsDir}: permission denied`,
		);
		expect(rmSpy).toHaveBeenCalledWith(artifactsDir, { recursive: true, force: true });
		expect(fs.existsSync(sessionPath)).toBe(false);
		expect(fs.existsSync(artifactsDir)).toBe(true);
	});
});

describe("FileSessionStorage.writeTextSync", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-session-storage-"));
	});

	afterEach(async () => {
		await fsp.rm(tempDir, { recursive: true, force: true });
	});

	it("replaces the file identity so transcript tailers detect rewrites", async () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");

		storage.writeTextSync(sessionPath, "first\n");
		const first = fs.statSync(sessionPath);
		storage.writeTextSync(sessionPath, "second\n");
		const second = fs.statSync(sessionPath);

		expect(second.ino).not.toBe(first.ino);
		expect(await Bun.file(sessionPath).text()).toBe("second\n");
	});

	it("keeps open readers on the old file when replacement initially fails with EPERM", async () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		storage.writeTextSync(sessionPath, "original snapshot\n");
		const reader = fs.openSync(sessionPath, "r");
		const original = fs.fstatSync(reader);
		const rename = fs.renameSync;
		let failed = false;
		const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
			if (!failed && target === sessionPath) {
				failed = true;
				throw Object.assign(new Error("replace blocked"), { code: "EPERM" });
			}
			rename(source, target);
		});
		try {
			storage.writeTextSync(sessionPath, "replacement snapshot\n");
			expect(fs.readFileSync(reader, "utf8")).toBe("original snapshot\n");
			expect(fs.statSync(sessionPath).ino).not.toBe(original.ino);
			expect(await Bun.file(sessionPath).text()).toBe("replacement snapshot\n");
			expect((await fsp.readdir(tempDir)).filter(file => file !== ".session.jsonl.lock.os")).toEqual([
				"session.jsonl",
			]);
		} finally {
			renameSpy.mockRestore();
			fs.closeSync(reader);
		}
	});

	it("restores the original identity and content if the EPERM replacement retry fails", async () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		storage.writeTextSync(sessionPath, "original\n");
		const original = fs.statSync(sessionPath);
		const rename = fs.renameSync;
		let attempts = 0;
		const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
			if (typeof source === "string" && source.endsWith(".tmp") && target === sessionPath) {
				attempts++;
				throw Object.assign(new Error(attempts === 1 ? "replace blocked" : "retry failed"), {
					code: attempts === 1 ? "EPERM" : "EIO",
				});
			}
			rename(source, target);
		});
		try {
			expect(() => storage.writeTextSync(sessionPath, "replacement\n")).toThrow("retry failed");
			expect(fs.statSync(sessionPath).ino).toBe(original.ino);
			expect(await Bun.file(sessionPath).text()).toBe("original\n");
			expect((await fsp.readdir(tempDir)).filter(file => file !== ".session.jsonl.lock.os")).toEqual([
				"session.jsonl",
			]);
		} finally {
			renameSpy.mockRestore();
		}
	});

	it("preserves the original when staging the replacement fails with EPERM", async () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		storage.writeTextSync(sessionPath, "original\n");
		const original = fs.statSync(sessionPath);
		const write = fs.writeFileSync;
		const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementation((file, content, options) => {
			if (typeof file === "string" && path.dirname(file) === tempDir && file.endsWith(".tmp")) {
				throw Object.assign(new Error("staging denied"), { code: "EPERM" });
			}
			write(file, content, options);
		});
		try {
			expect(() => storage.writeTextSync(sessionPath, "replacement\n")).toThrow("staging denied");
			expect(fs.statSync(sessionPath).ino).toBe(original.ino);
			expect(await Bun.file(sessionPath).text()).toBe("original\n");
			expect((await fsp.readdir(tempDir)).filter(file => file !== ".session.jsonl.lock.os")).toEqual([
				"session.jsonl",
			]);
		} finally {
			writeSpy.mockRestore();
		}
	});

	it("keeps an open writer appending to the replaced file after a rewrite", async () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		storage.writeTextSync(sessionPath, "header\n");
		const writer = storage.openWriter(sessionPath);
		try {
			// A rewrite renames a fresh inode over the path; a writer opened before
			// it would otherwise keep appending to the orphaned file and lose the
			// turn. Re-opening the live path under the publish lock must place the
			// line in the replaced file.
			storage.writeTextSync(sessionPath, "rewritten\n");
			const appendSync = writer.appendSync?.bind(writer);
			if (!appendSync) throw new Error("File writer must expose appendSync");
			appendSync("appended\n");
			expect(await Bun.file(sessionPath).text()).toBe("rewritten\nappended\n");
			const files = await fsp.readdir(tempDir);
			expect(files).not.toContain(".session.jsonl.lock");
			expect(files.some(file => file.endsWith(".tmp"))).toBe(false);
		} finally {
			await writer.close();
		}
	});

	it("fails closed for a held publish lock instead of writing outside it", async () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		storage.writeTextSync(sessionPath, "original\n");
		const lockPath = path.join(tempDir, ".session.jsonl.lock");
		// A live holder (here the parent process) is never stolen: both the
		// writer and the rewrite must wait out the bounded retry window and then
		// reject rather than publish around the lock.
		fs.writeFileSync(lockPath, `${process.ppid}:${Date.now()}\n`);
		try {
			await expect(storage.writeTextAtomic(sessionPath, "replacement\n")).rejects.toBeInstanceOf(SessionLockError);
			expect(() => storage.writeTextSync(sessionPath, "replacement\n")).toThrow(SessionLockError);
			expect(await Bun.file(sessionPath).text()).toBe("original\n");
		} finally {
			fs.unlinkSync(lockPath);
		}
	});

	it("steals a contentless publish lock orphaned by a crash instead of bricking the file", () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		storage.writeTextSync(sessionPath, "original\n");
		const lockPath = path.join(tempDir, ".session.jsonl.lock");
		// A kill between lock create and holder record leaves a contentless
		// file no live process owns. Once older than the acquisition budget
		// it must be stealable, or every later publish fails until manual
		// removal (hV-oE).
		fs.writeFileSync(lockPath, "");
		const aged = new Date(Date.now() - 60_000);
		fs.utimesSync(lockPath, aged, aged);
		storage.writeTextSync(sessionPath, "replacement\n");
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("replacement\n");
	});

	it("waits out the budget before stealing a sub-budget contentless lock", () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		storage.writeTextSync(sessionPath, "original\n");
		const lockPath = path.join(tempDir, ".session.jsonl.lock");
		// A live acquirer may still be between create and record, so a
		// contentless file younger than the acquisition budget must not be
		// stolen on sight: backdate to 400ms (100ms shy of the 500ms budget)
		// and require the acquisition to wait for it to age out instead of
		// succeeding instantly (hV-oE).
		fs.writeFileSync(lockPath, "");
		const backdated = new Date(Date.now() - 400);
		fs.utimesSync(lockPath, backdated, backdated);
		const start = Date.now();
		storage.writeTextSync(sessionPath, "replacement\n");
		expect(Date.now() - start).toBeGreaterThanOrEqual(50);
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("replacement\n");
	});

	it("steals a dead holder publish lock", () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		storage.writeTextSync(sessionPath, "original\n");
		const lockPath = path.join(tempDir, ".session.jsonl.lock");
		// 2^30 is above any real PID maximum: recovery must reclaim the lock.
		fs.writeFileSync(lockPath, `${2 ** 30}:${Date.now()}\n`);
		storage.writeTextSync(sessionPath, "replacement\n");
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("replacement\n");
	});

	it("publishes and appends once when by-name stat reports a different identity than the handle", async () => {
		// Windows FSLogix profile disks report a different dev/ino from a path
		// stat than from an fstat of an open handle to the same file.
		const realStat = fs.statSync;
		const statSpy = vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
			if (!opts?.bigint) return realStat(p, { ...opts, bigint: false });
			const s = realStat(p, { bigint: true });
			s.dev += 1n;
			return s;
		}) as typeof fs.statSync);
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		const lockPath = path.join(tempDir, ".session.jsonl.lock");
		try {
			storage.writeTextSync(sessionPath, "original\n");
			expect(fs.readFileSync(sessionPath, "utf8")).toBe("original\n");
			expect(fs.existsSync(lockPath)).toBe(false);

			const writer = storage.openWriter(sessionPath);
			writer.appendSync!("a\n");
			writer.appendSync!("b\n");
			expect(fs.readFileSync(sessionPath, "utf8")).toBe("original\na\nb\n");
			expect(fs.existsSync(lockPath)).toBe(false);
			await writer.close();
		} finally {
			statSpy.mockRestore();
		}
	});
});

describe("FileSessionStorage line streaming", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-session-storage-lines-"));
	});

	afterEach(async () => {
		await fsp.rm(tempDir, { recursive: true, force: true });
	});

	// Multi-byte text and a line past the 1 MiB chunk size cross every chunk boundary.
	const lines = ['{"title":"é 😀"}\n', `${"x".repeat((1 << 20) + 7)}\n`, '{"tail":"ü"}\n'];
	const body = lines.join("");

	it("publishes the joined lines under the same size check as text", async () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");

		storage.writeLinesSync(sessionPath, lines, { expectedSize: null });
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(body);
		await storage.writeLinesAtomic(sessionPath, [...lines].reverse(), { expectedSize: Buffer.byteLength(body) });
		expect(fs.readFileSync(sessionPath, "utf8")).toBe([...lines].reverse().join(""));

		expect(() => storage.writeLinesSync(sessionPath, ["stale\n"], { expectedSize: 1 })).toThrow(
			SessionWriteConflictError,
		);
		expect(fs.readdirSync(tempDir).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});

	it("routes streamed rewrites through overridden text writers", async () => {
		const seen: string[] = [];
		class InterceptingStorage extends FileSessionStorage {
			override writeTextSync(fpath: string, content: string): void {
				seen.push(`sync:${content}`);
				super.writeTextSync(fpath, content);
			}
			override async writeTextAtomic(fpath: string, content: string, options?: WriteTextAtomicOptions) {
				seen.push(`atomic:${content}`);
				await super.writeTextAtomic(fpath, content, options);
			}
		}
		const storage = new InterceptingStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");

		storage.writeLinesSync(sessionPath, ["a\n", "b\n"]);
		await storage.writeLinesAtomic(sessionPath, ["c\n", "d\n"]);

		expect(seen).toEqual(["sync:a\nb\n", "atomic:c\nd\n"]);
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("c\nd\n");
	});

	it("streams the body it opened when another storage's atomic rewrite lands after the first chunk", async () => {
		// If this regresses, a long file-backed session that another process compacts while it is loaded,
		// copied or exported reads as the old transcript's first chunk followed by the new one's rest.
		const sessionPath = path.join(tempDir, "session.jsonl");
		const body = (fill: string) => Array.from({ length: 4 }, () => `${fill.repeat((1 << 20) - 1)}\n`).join("");
		const reader = new FileSessionStorage();
		const writer = new FileSessionStorage();
		await writer.writeTextAtomic(sessionPath, body("a"));

		const chunks: Uint8Array[] = [];
		for await (const chunk of reader.readChunks(sessionPath)) {
			chunks.push(chunk);
			if (chunks.length === 1) await writer.writeTextAtomic(sessionPath, `${body("b")}appended\n`);
		}

		expect(chunks.length).toBeGreaterThan(1);
		expect(Buffer.concat(chunks).toString("utf8") === body("a")).toBe(true);
		expect((await Bun.file(sessionPath).text()) === `${body("b")}appended\n`).toBe(true);
	});
});

describe("FileSessionStorage file identity", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-session-storage-identity-"));
	});

	afterEach(async () => {
		await fsp.rm(tempDir, { recursive: true, force: true });
	});

	/** `content` at `sessionPath` as another process's atomic rewrite leaves it: a new file renamed over the path. */
	function renameOver(sessionPath: string, content: string): void {
		const staged = path.join(tempDir, "staged.jsonl");
		fs.writeFileSync(staged, content);
		fs.renameSync(staged, sessionPath);
	}

	it("keeps a file's identity through appends and title writes, and gives a file renamed over it another", async () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		storage.writeTextSync(
			sessionPath,
			`${serializeTitleSlot({ title: "a", source: "user", updatedAt: "t0" })}first\n`,
		);
		const written = storage.identifySync(sessionPath);
		const writer = storage.openWriter(sessionPath);
		await writer.append("second\n");
		await writer.close();
		await storage.updateSessionTitle(sessionPath, { title: "b", source: "user", updatedAt: "t1" });
		const kept = storage.identifySync(sessionPath);
		renameOver(sessionPath, fs.readFileSync(sessionPath, "utf8"));
		const replaced = storage.identifySync(sessionPath);

		expect(kept).toEqual({ size: written.size + "second\n".length, identity: written.identity });
		expect(replaced.size).toBe(kept.size);
		expect(replaced.identity).not.toBe(kept.identity);
	});

	it.each(["sync", "atomic"] as const)(
		"refuses a whole rewrite (%s) over an equal-size file renamed over the one it expects, and names the file each publish leaves",
		async mode => {
			const storage = new FileSessionStorage();
			const sessionPath = path.join(tempDir, "session.jsonl");
			const write = async (content: string, options: SessionStorageWriteOptions): Promise<void> => {
				if (mode === "sync") storage.writeTextSync(sessionPath, content, options);
				else await storage.writeTextAtomic(sessionPath, content, options);
			};
			const published: ExpectedFile[] = [];
			const onPublished = (next: ExpectedFile) => {
				published.push(next);
			};
			await write("ours\n", { expectedSize: null, onPublished });
			const ours = storage.identifySync(sessionPath).identity;
			renameOver(sessionPath, "them\n");
			const theirs = storage.identifySync(sessionPath).identity;

			const refused = await write("mine\n", { expectedSize: 5, expectedIdentity: ours, onPublished }).then(
				() => undefined,
				(error: unknown) => error,
			);
			const unrefused = fs.readFileSync(sessionPath, "utf8");
			await write("mine\n", { expectedSize: 5, expectedIdentity: theirs, onPublished });

			expect({
				refused: refused instanceof SessionWriteConflictError && refused.replaced,
				unrefused,
				content: fs.readFileSync(sessionPath, "utf8"),
				published: published.length,
				first: published[0]?.identity === ours,
				last:
					published[1]?.identity === storage.identifySync(sessionPath).identity &&
					published[1]?.identity !== theirs,
				sizes: published.map(next => next.size),
				staged: fs.readdirSync(tempDir).filter(name => name.endsWith(".tmp")),
			}).toEqual({
				refused: true,
				unrefused: "them\n",
				content: "mine\n",
				published: 2,
				first: true,
				last: true,
				sizes: [5, 5],
				staged: [],
			});
		},
	);
});

describe("FileSessionStorage.updateSessionTitle", () => {
	let tempDir: string;
	let storage: FileSessionStorage;

	beforeEach(async () => {
		tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-session-storage-"));
		storage = new FileSessionStorage();
	});

	afterEach(async () => {
		await fsp.rm(tempDir, { recursive: true, force: true });
	});

	it("updates the fixed title slot without truncating the tail", async () => {
		const sessionPath = path.join(tempDir, "session.jsonl");
		const tail = `${JSON.stringify({ type: "session", id: "s", timestamp: "t", cwd: tempDir })}\n`;
		storage.writeTextSync(
			sessionPath,
			`${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" })}${tail}`,
		);

		await storage.updateSessionTitle(sessionPath, { title: "New", source: "user", updatedAt: "t2" });

		const content = await Bun.file(sessionPath).text();
		const [slotLine, ...rest] = content.split("\n");
		expect(JSON.parse(slotLine)).toMatchObject({ type: "title", title: "New", source: "user", updatedAt: "t2" });
		expect(`${rest.join("\n")}`).toBe(tail);
		expect(fs.statSync(sessionPath).size).toBe(
			Buffer.byteLength(`${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" })}${tail}`, "utf-8"),
		);
	});

	it("uses the existing file-open error for missing paths", async () => {
		const sessionPath = path.join(tempDir, "missing.jsonl");

		await expect(
			storage.updateSessionTitle(sessionPath, { title: "New", source: "user", updatedAt: "t2" }),
		).rejects.toThrow(/ENOENT|no such file/i);
	});
});

describe("FileSessionStorage reads from an offset", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-session-storage-bom-"));
	});

	afterEach(async () => {
		await fsp.rm(tempDir, { recursive: true, force: true });
	});

	it("keeps a U+FEFF that a read from an offset starts at", async () => {
		const storage = new FileSessionStorage();
		const header = JSON.stringify({ type: "session", id: "s", timestamp: "t", cwd: tempDir });
		const record = JSON.stringify({ type: "custom", customType: "pad", id: "pad", parentId: null, data: "\uFEFFp" });
		const body = `${header}\n${record}\n`;
		const rest = body.slice(body.indexOf("\uFEFF"));
		const sessionPath = path.join(tempDir, "session.jsonl");
		const archivePath = path.join(tempDir, "archived.jsonl.gz");
		await Bun.write(sessionPath, body);
		await Bun.write(archivePath, Bun.gzipSync(body));

		expect({
			from: await storage.readTextFrom(sessionPath, Buffer.byteLength(body) - Buffer.byteLength(rest)),
			tail: (await storage.readTextSlices(sessionPath, 0, Buffer.byteLength(rest)))[1],
			archivedTail: (await storage.readTextSlices(archivePath, 0, Buffer.byteLength(rest)))[1],
		}).toEqual({ from: { text: rest, size: Buffer.byteLength(body) }, tail: rest, archivedTail: rest });
	});

	// If this regresses, the history load of a resumed session on file storage reads the transcript past its cut,
	// or a reader of a stored range gets bytes from outside it, or from two files.
	it("reads a stored range with a limit by positioned reads of one open file that stop at the limit", async () => {
		const storage = new FileSessionStorage();
		// Two-byte characters over more than two of the read's 1 MiB windows: limits fall inside characters.
		const body = `${"é".repeat(1_300_000)}\n`;
		const bytes = Buffer.from(body);
		const sessionPath = path.join(tempDir, "ranged.jsonl");
		await Bun.write(sessionPath, body);
		const open = fsp.open;
		let opens = 0;
		// Where each read of an open file ended, as asked.
		let reach = 0;
		const opened = vi.spyOn(fsp, "open").mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
			const handle = await open(...args);
			opens++;
			const read = handle.read.bind(handle);
			const recorded = (buffer: Uint8Array, offset: number, length: number, position: number) => {
				reach = Math.max(reach, position + length);
				return read(buffer, offset, length, position);
			};
			vi.spyOn(handle, "read").mockImplementation(recorded as unknown as typeof handle.read);
			return handle;
		});
		const results: unknown[] = [];
		const wanted: unknown[] = [];
		try {
			for (const [fromByte, limit] of [
				[0, 0],
				[0, 1],
				[0, 1024 * 1024 + 1],
				[3, 2 * 1024 * 1024],
				[bytes.length - 2, 7],
				[bytes.length, 5],
				[bytes.length + 9, 5],
			] as const) {
				opens = 0;
				reach = 0;
				const chunks = await Array.fromAsync(storage.readChunks(sessionPath, fromByte, "stored", limit));
				results.push({
					fromByte,
					limit,
					equal: Buffer.concat(chunks).equals(bytes.subarray(fromByte, fromByte + limit)),
					opens,
					withinLimit: reach <= fromByte + limit,
				});
				wanted.push({ fromByte, limit, equal: true, opens: 1, withinLimit: true });
			}
		} finally {
			opened.mockRestore();
		}
		expect(results).toEqual(wanted);
	});

	it("rejects a stored range of a missing file with ENOENT, a limit of 0 included", async () => {
		const storage = new FileSessionStorage();
		const missing = path.join(tempDir, "missing.jsonl");
		for (const limit of [0, 10]) {
			await expect(Array.fromAsync(storage.readChunks(missing, 0, "stored", limit))).rejects.toMatchObject({
				code: "ENOENT",
			});
		}
	});
});

describe("IndexedSessionStorage.updateSessionTitle", () => {
	const sessionPath = "/sessions/session.jsonl";
	const content = `${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t0" })}${JSON.stringify({
		type: "session",
		id: "session-id",
		timestamp: "t0",
		cwd: "/cwd",
	})}\n`;

	/** The title each reader of `storage` gives the session: its text, its head slice, its head window and its first line. */
	async function titlesOf(storage: IndexedSessionStorage): Promise<Record<string, string | undefined>> {
		const titleOf = (text: string): string | undefined => parseTitleSlotLine(text.split("\n")[0] ?? "")?.title;
		let firstLine = "";
		await storage.scanLines(sessionPath, line => {
			firstLine = line;
			return true;
		});
		return {
			readText: titleOf(await storage.readText(sessionPath)),
			readTextSlices: titleOf((await storage.readTextSlices(sessionPath, 256, 0))[0]),
			readTextFrom: titleOf((await storage.readTextFrom(sessionPath, 0, 256)).text),
			scanLines: titleOf(firstLine),
		};
	}

	/** `title` from every reader {@link titlesOf} asks. */
	function everywhere(title: string): Record<string, string> {
		return { readText: title, readTextSlices: title, readTextFrom: title, scanLines: title };
	}

	// If this regresses, a title update that fails after a newer one was queued puts the old title back over the
	// newer one, or the newer one's time, on this store or on another store over the same backend.
	it("does not roll a newer optimistic title back when an older backend write fails", async () => {
		const backend = new ControlledTitleUpdateBackend(sessionPath, content);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const peer = new IndexedSessionStorage(backend);
		await peer.initialize();

		const first = storage.updateSessionTitle(sessionPath, { title: "First", source: "auto", updatedAt: "t1" });
		const second = storage.updateSessionTitle(sessionPath, { title: "Second", source: "user", updatedAt: "t2" });
		await backend.firstUpdateStarted.promise;

		backend.rejectFirstUpdate(new Error("first title write failed"));
		await expect(first).rejects.toThrow("first title write failed");
		await expect(second).resolves.toBeUndefined();

		const [slotLine] = (await storage.readText(sessionPath)).split("\n");
		expect(JSON.parse(slotLine)).toMatchObject({ type: "title", title: "Second", source: "user", updatedAt: "t2" });
		const local = storage.statSync(sessionPath).mtimeMs;
		await peer.refresh();
		expect({
			local: await titlesOf(storage),
			peer: await titlesOf(peer),
			timeIsTheCommittedOne: local === peer.statSync(sessionPath).mtimeMs && local > 1,
		}).toEqual({ local: everywhere("Second"), peer: everywhere("Second"), timeIsTheCommittedOne: true });
	});

	// If this regresses, a title update the backend never stored shows on this store (or the update's time does)
	// until a refresh, or a later update after it is lost on another store over the same backend.
	it("keeps the durable title and time after a title write fails before it commits, and a later one wins everywhere", async () => {
		const backend = new ControlledTitleUpdateBackend(sessionPath, content);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const peer = new IndexedSessionStorage(backend);
		await peer.initialize();
		const before = storage.statSync(sessionPath).mtimeMs;

		const failed = storage.updateSessionTitle(sessionPath, { title: "Lost", source: "user", updatedAt: "t1" });
		await backend.firstUpdateStarted.promise;
		backend.rejectFirstUpdate(new Error("title write failed before its commit"));
		await expect(failed).rejects.toThrow("title write failed before its commit");
		expect({
			local: await titlesOf(storage),
			peer: await titlesOf(peer),
			time: storage.statSync(sessionPath).mtimeMs,
		}).toEqual({ local: everywhere("Old"), peer: everywhere("Old"), time: before });

		await storage.updateSessionTitle(sessionPath, { title: "Later", source: "user", updatedAt: "t2" });
		expect({ local: await titlesOf(storage), peer: await titlesOf(peer) }).toEqual({
			local: everywhere("Later"),
			peer: everywhere("Later"),
		});
	});
});

/**
 * A backend holding one session's stored bytes and title metadata under the
 * index row `row`, which it reads whole only.
 */
class StoredSessionBackend implements SessionStorageBackend {
	readonly bytes: Buffer;
	readonly row: SessionStorageIndexEntry;
	readonly title: SessionStorageReadTitle;

	constructor(row: SessionStorageIndexEntry, content: string, title: SessionStorageReadTitle) {
		this.row = row;
		this.bytes = Buffer.from(content, "utf-8");
		this.title = title;
	}

	init(): Promise<void> {
		return Promise.resolve();
	}
	loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		return Promise.resolve([this.row]);
	}
	readFull(path: string): Promise<SessionStorageFullRead | null> {
		return Promise.resolve(path === this.row.path ? { text: this.bytes.toString("utf-8"), title: this.title } : null);
	}
	readSlices(): Promise<[string, string, undefined]> {
		return Promise.resolve(["", "", undefined]);
	}
	writeFull(): Promise<void> {
		return Promise.resolve();
	}
	append(): Promise<void> {
		return Promise.resolve();
	}
	updateSessionTitle(): Promise<void> {
		return Promise.resolve();
	}
	truncate(): Promise<void> {
		return Promise.resolve();
	}
	remove(): Promise<void> {
		return Promise.resolve();
	}
	move(): Promise<void> {
		return Promise.resolve();
	}
}

/** A {@link StoredSessionBackend} that also reads in chunks of `chunkBytes`, each a view of its stored bytes. */
class ChunkedSessionBackend extends StoredSessionBackend {
	readonly #chunkBytes: number;

	constructor(row: SessionStorageIndexEntry, content: string, title: SessionStorageReadTitle, chunkBytes: number) {
		super(row, content, title);
		this.#chunkBytes = chunkBytes;
	}

	async *readChunks(path: string, fromByte: number, maxBytes?: number): AsyncGenerator<SessionStorageChunk> {
		if (path !== this.row.path) throw Object.assign(new Error(`File not found: ${path}`), { code: "ENOENT" });
		yield { title: this.title };
		const end = maxBytes === undefined ? this.bytes.byteLength : Math.min(this.bytes.byteLength, fromByte + maxBytes);
		for (let start = fromByte; start < end; start += this.#chunkBytes) {
			yield this.bytes.subarray(start, Math.min(end, start + this.#chunkBytes));
		}
	}
}

/**
 * A {@link ChunkedSessionBackend} whose `readChunks(path, fromByte)` predates the limit, as an SDK backend's may: it
 * takes no `maxBytes` and reads to the end.
 */
class UnlimitedChunkedSessionBackend extends ChunkedSessionBackend {
	override readChunks(path: string, fromByte: number): AsyncGenerator<SessionStorageChunk> {
		return super.readChunks(path, fromByte);
	}
}

describe("IndexedSessionStorage.readChunks", () => {
	const sessionPath = "/sessions/chunked.jsonl";
	// The stored body carries an older title slot; every read lays the newer title the backend reads with it over it.
	const title: SessionTitleUpdate = { title: "Renamed", source: "user", updatedAt: "t1" };
	const renamedSlot = serializeTitleSlot(title);
	const stored =
		serializeTitleSlot({ title: "Stored", source: "auto", updatedAt: "t0" }) +
		`${JSON.stringify({ type: "session", id: "session-id", timestamp: "t0", cwd: "/cwd" })}\n` +
		`${JSON.stringify({ type: "custom", id: "c1", data: "café ".repeat(60) })}\n`;
	const row: SessionStorageIndexEntry = { path: sessionPath, size: Buffer.byteLength(stored, "utf-8"), mtimeMs: 1 };

	async function readAll(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
		const parts: Uint8Array[] = [];
		for await (const chunk of chunks) parts.push(chunk);
		return Buffer.concat(parts);
	}

	it("reads the bytes readText reads from each offset when 100-byte chunks split the title slot", async () => {
		const backend = new ChunkedSessionBackend(row, stored, title, 100);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const readChunks = storage.readChunks;
		if (!readChunks) throw new Error("Expected readChunks on storage whose backend reads in chunks");
		const text = Buffer.from(await storage.readText(sessionPath), "utf-8");
		// From the start, inside the slot, at its end, inside a two-byte character of the body, and at the end.
		const offsets = [0, 150, SESSION_TITLE_SLOT_BYTES, text.indexOf("é") + 1, text.byteLength];

		const read = await Promise.all(offsets.map(offset => readAll(readChunks(sessionPath, offset))));

		expect(text.subarray(0, SESSION_TITLE_SLOT_BYTES).toString("utf-8")).toBe(renamedSlot);
		expect(read).toEqual(offsets.map(offset => text.subarray(offset)));
		// The chunks the backend handed out keep the stored slot.
		expect(backend.bytes.toString("utf-8")).toBe(stored);
	});

	it("is absent when the backend reads whole only, so callers read the text", async () => {
		const storage = new IndexedSessionStorage(new StoredSessionBackend(row, stored, title));
		await storage.initialize();

		expect(storage.readChunks).toBeUndefined();
		expect(await storage.readText(sessionPath)).toBe(renamedSlot + stored.slice(SESSION_TITLE_SLOT_BYTES));
	});

	// If this regresses, a caller of the stored view with a limit over an SDK backend whose readChunks predates the
	// limit gets the stored bytes past it: a limit of 0 reads the rest of the body, and a cut inside a character
	// reads on past the cut.
	it("yields the read's title and no stored byte past maxBytes when the backend's two-argument readChunks ignores the limit", async () => {
		const backend = new UnlimitedChunkedSessionBackend(row, stored, title, 100);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const readChunks = storage.readChunks;
		if (!readChunks) throw new Error("Expected readChunks on storage whose backend reads in chunks");
		// From inside the stored title slot, to a cut inside the body's first two-byte character, in the third chunk.
		const fromByte = 150;
		const cut = backend.bytes.indexOf("é") + 1 - fromByte;
		const storedRead = async (limit: number) => {
			const items = await Array.fromAsync(readChunks(sessionPath, fromByte, "stored", limit));
			const bytes: Buffer = Buffer.concat(items.filter((item): item is Uint8Array => item instanceof Uint8Array));
			return {
				starts: items.filter(item => !(item instanceof Uint8Array)),
				bytes,
			};
		};

		expect({ none: await storedRead(0), cut: await storedRead(cut) }).toEqual({
			none: { starts: [{ title }], bytes: Buffer.alloc(0) },
			cut: { starts: [{ title }], bytes: backend.bytes.subarray(fromByte, fromByte + cut) },
		});
	});
});

describe("IndexedSessionStorage.readTextFrom", () => {
	// If this regresses, a negative `maxBytes` at an offset past the 256-byte title slot reaches a fallback backend's
	// `Buffer.subarray(offset, offset + maxBytes)` as a negative end index and returns bytes past `offset` instead of none.
	it("clamps a negative maxBytes to zero on a fallback backend, before and past the title slot", async () => {
		const sessionPath = "/sessions/window.jsonl";
		const body = "a".repeat(1_000);
		const storage = new IndexedSessionStorage(new ControlledTitleUpdateBackend(sessionPath, body));
		await storage.initialize();

		expect({
			beforeSlot: await storage.readTextFrom(sessionPath, 10, -5),
			pastSlot: await storage.readTextFrom(sessionPath, 300, -301),
		}).toEqual({
			beforeSlot: { text: "", size: 1_000 },
			pastSlot: { text: "", size: 1_000 },
		});
	});
});

class PausableWriteFullBackend implements SessionStorageBackend {
	readonly writeFullCalls: Array<{ content: string; mtimeMs: number }> = [];
	readonly firstWriteStarted = Promise.withResolvers<void>();
	readonly firstWriteRelease = Promise.withResolvers<void>();
	#firstReleased = false;

	init(): Promise<void> {
		return Promise.resolve();
	}
	loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		return Promise.resolve([]);
	}
	readFull(): Promise<null> {
		return Promise.resolve(null);
	}
	readSlices(): Promise<[string, string, undefined]> {
		return Promise.resolve(["", "", undefined]);
	}
	async writeFull(_path: string, content: string, mtimeMs: number): Promise<void> {
		if (!this.#firstReleased) {
			this.#firstReleased = true;
			this.firstWriteStarted.resolve();
			await this.firstWriteRelease.promise;
		}
		this.writeFullCalls.push({ content, mtimeMs });
	}
	append(): Promise<void> {
		return Promise.resolve();
	}
	updateSessionTitle(): Promise<void> {
		return Promise.resolve();
	}
	truncate(): Promise<void> {
		return Promise.resolve();
	}
	remove(): Promise<void> {
		return Promise.resolve();
	}
	move(): Promise<void> {
		return Promise.resolve();
	}
}

describe("IndexedSessionStorage.writeTextAtomic commitGuard", () => {
	it("aborts before touching the backend when the guard rejects up front", async () => {
		const backend = new PausableWriteFullBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();

		await storage.writeTextAtomic("/sessions/s.jsonl", "stale", { commitGuard: () => false });
		expect(backend.writeFullCalls).toEqual([]);
		expect(storage.existsSync("/sessions/s.jsonl")).toBe(false);
	});

	it("re-checks the guard inside the enqueued task so a concurrent write cannot be overwritten", async () => {
		const backend = new PausableWriteFullBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();

		// First write parks the backend inside writeFull, holding the per-path
		// tail. The second write awaits behind it. When the first releases,
		// the second's awaitPath resumes — but by then the guard has flipped
		// (simulated flushSync epoch bump), and the backend MUST NOT see the
		// stale second body.
		const first = storage.writeTextAtomic("/sessions/s.jsonl", "seed", {});
		let epochBumped = false;
		const second = storage.writeTextAtomic("/sessions/s.jsonl", "stale", {
			commitGuard: () => !epochBumped,
		});

		await backend.firstWriteStarted.promise;
		epochBumped = true;
		backend.firstWriteRelease.resolve();
		await first;
		await second;

		expect(backend.writeFullCalls.map(call => call.content)).toEqual(["seed"]);
	});

	it("drain waits for an in-flight atomic publish that passed its guard before the seal", async () => {
		const backend = new PausableWriteFullBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();

		// The guard passes at enqueue time, then the backend write parks on the
		// wire (Redis/SQL). A terminal seal lands while it is in flight. drain()
		// — what SessionManager.close() awaits before dispose returns — must not
		// resolve until the publish settles, or a revival could reopen the path
		// and be overwritten afterwards.
		let sealed = false;
		const write = storage.writeTextAtomic("/sessions/s.jsonl", "pre-seal body", {
			commitGuard: () => !sealed,
		});
		await backend.firstWriteStarted.promise;
		sealed = true;

		let drained = false;
		const drainP = storage.drain().then(() => {
			drained = true;
		});
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(drained).toBe(false);

		backend.firstWriteRelease.resolve();
		await drainP;
		await write;
		expect(drained).toBe(true);
		expect(backend.writeFullCalls.map(call => call.content)).toEqual(["pre-seal body"]);
	});
});
