import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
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
	FileSessionStorage,
	SessionLockError,
	SessionWriteConflictError,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	parseTitleSlotLine,
	type SessionTitleUpdate,
	serializeTitleSlot,
} from "@oh-my-pi/pi-coding-agent/session/session-title-slot";

/** A backend whose every operation is a no-op unless overridden. */
function stubBackend(overrides: Partial<SessionStorageBackend> = {}): SessionStorageBackend {
	const done = async () => {};
	return {
		init: done,
		loadIndex: async () => [],
		readFull: async () => null,
		readSlices: async () => ["", "", undefined],
		writeFull: done,
		append: done,
		updateSessionTitle: done,
		truncate: done,
		remove: done,
		move: done,
		...overrides,
	};
}

/** A backend indexing one session whose content `read` returns. */
function singleSessionBackend(
	entry: SessionStorageIndexEntry,
	read: () => string | null,
	overrides: Partial<SessionStorageBackend> = {},
): SessionStorageBackend {
	return stubBackend({
		loadIndex: async () => [entry],
		readFull: async file => {
			const text = file === entry.path ? read() : null;
			return text === null ? null : { text, title: undefined };
		},
		readSlices: async (file, prefixBytes, suffixBytes) => {
			const content = file === entry.path ? (read() ?? "") : "";
			return [content.slice(0, prefixBytes), suffixBytes > 0 ? content.slice(-suffixBytes) : "", undefined];
		},
		...overrides,
	});
}

/** The first title update waits and fails before committing; later updates commit with their timestamp. */
class ControlledTitleUpdateBackend implements SessionStorageBackend {
	#content: string;
	#mtimeMs = 1;
	#title: SessionStorageReadTitle = { title: "Old", source: "auto", updatedAt: "t0" };
	#firstUpdate: PromiseWithResolvers<void> | undefined;
	#updateCount = 0;
	readonly firstUpdateStarted = Promise.withResolvers<void>();

	constructor(
		readonly sessionPath: string,
		content: string,
	) {
		this.#content = content;
	}
	async init(): Promise<void> {}
	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [{ path: this.sessionPath, size: Buffer.byteLength(this.#content), mtimeMs: this.#mtimeMs }];
	}
	async readFull(path: string): Promise<SessionStorageFullRead | null> {
		return path === this.sessionPath ? { text: this.#content, title: this.#title } : null;
	}
	async readSlices(path: string, prefix: number, suffix: number): Promise<[string, string, SessionStorageReadTitle]> {
		if (path !== this.sessionPath) return ["", "", undefined];
		return [this.#content.slice(0, prefix), suffix > 0 ? this.#content.slice(-suffix) : "", this.#title];
	}
	async writeFull(_path: string, content: string, mtimeMs: number, title?: SessionTitleUpdate): Promise<void> {
		this.#content = content;
		this.#mtimeMs = mtimeMs;
		this.#title = title;
	}
	async append(_path: string, line: string, mtimeMs: number): Promise<void> {
		this.#content += line;
		this.#mtimeMs = mtimeMs;
	}
	async updateSessionTitle(_path: string, title: SessionTitleUpdate, mtimeMs: number): Promise<void> {
		if (++this.#updateCount === 1) {
			this.#firstUpdate = Promise.withResolvers<void>();
			this.firstUpdateStarted.resolve();
			await this.#firstUpdate.promise;
		}
		this.#title = title;
		this.#mtimeMs = mtimeMs;
	}
	async truncate(_path: string, mtimeMs: number): Promise<void> {
		this.#content = "";
		this.#mtimeMs = mtimeMs;
		this.#title = undefined;
	}
	async remove(): Promise<void> {}
	async move(): Promise<void> {}
	rejectFirstUpdate(error: Error): void {
		if (!this.#firstUpdate) throw new Error("First title update has not started");
		this.#firstUpdate.reject(error);
	}
}

const lockedError = (code: string, message: string) => Object.assign(new Error(message), { code });
const header = (id: string, cwd: string, indent?: number) =>
	`${JSON.stringify({ type: "session", id, timestamp: "2025-01-01T00:00:00Z", cwd }, null, indent)}\n`;

let tempDir: string;
let storage: FileSessionStorage;
let sessionPath: string;

beforeEach(async () => {
	tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-session-storage-"));
	storage = new FileSessionStorage();
	sessionPath = path.join(tempDir, "session.jsonl");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fsp.rm(tempDir, { recursive: true, force: true });
});

const read = (file = sessionPath) => fs.readFileSync(file, "utf8");
const lockPath = () => path.join(tempDir, ".session.jsonl.lock");

/** Opens a writer on the session and returns its synchronous append. */
function openSync(initial?: string) {
	if (initial !== undefined) fs.writeFileSync(sessionPath, initial);
	const writer = storage.openWriter(sessionPath, initial === undefined ? { flags: "w" } : undefined);
	const appendSync = writer.appendSync?.bind(writer);
	if (!appendSync) throw new Error("File writer must expose appendSync");
	return { writer, appendSync };
}

/** Partial write of "par" followed by ENOSPC. */
function failWritesAfterPartial() {
	vi.spyOn(fs, "writeSync")
		.mockImplementationOnce(() => {
			fs.appendFileSync(sessionPath, "par");
			return 3;
		})
		.mockImplementation(() => {
			throw lockedError("ENOSPC", "ENOSPC: no space left on device");
		});
}

describe("FileSessionStorage writer", () => {
	it("makes each append visible on disk without awaiting a microtask", () => {
		const { writer, appendSync } = openSync();
		// Visibility must not depend on awaiting the returned Promise (or a microtask drain).
		appendSync("one\n");
		expect(read()).toBe("one\n");
		appendSync("two\n");
		expect(read()).toBe("one\ntwo\n");
		void writer.close();
	});

	it("lands a fire-and-forget append before a size-checked rewrite in the same turn", () => {
		fs.writeFileSync(sessionPath, "header\n");
		const writer = storage.openWriter(sessionPath);
		// The session manager counts a line durable once append returns and hands that size to its
		// next synchronous rewrite as the conflict check.
		void writer.append("prompt\n");
		storage.writeTextSync(sessionPath, "header\nprompt\nreply\n", {
			expectedSize: Buffer.byteLength("header\nprompt\n"),
		});
		expect(read()).toBe("header\nprompt\nreply\n");
		void writer.close();
	});

	it("appends without creating or removing a lockfile beside the session", () => {
		const { writer, appendSync } = openSync();
		// The OS gate alone serializes current writers, so appends must not touch `.<session>.lock`.
		const openSpy = vi.spyOn(fs, "openSync");
		const unlinkSpy = vi.spyOn(fs, "unlinkSync");
		for (const line of ["one\n", "two\n", "three\n"]) appendSync(line);
		const touched = [...openSpy.mock.calls, ...unlinkSpy.mock.calls].map(call => String(call[0]));
		vi.restoreAllMocks();
		expect(read()).toBe("one\ntwo\nthree\n");
		expect(touched.filter(file => file.endsWith(".lock"))).toEqual([]);
		void writer.close();
	});

	it("fails an append closed while a previous-binary publisher holds the lockfile", async () => {
		const { writer, appendSync } = openSync("old\n");
		// A binary predating the OS gate publishes under the lockfile alone; its rename would erase the line.
		fs.writeFileSync(lockPath(), `${process.pid}:${Date.now()}\n`);
		expect(() => appendSync("new-entry\n")).toThrow(SessionLockError);
		expect(read()).toBe("old\n");
		await expect(writer.close()).rejects.toBeInstanceOf(SessionLockError);
	});

	it("re-appends a line a previous-binary publisher renamed away mid-append", () => {
		const stagedPath = path.join(tempDir, ".session.jsonl.staged.tmp");
		fs.writeFileSync(stagedPath, "old\nrewrite\n");
		const { writer, appendSync } = openSync("old\n");
		// The previous binary claims the lockfile after our check, sizes the session before our line
		// lands, then publishes its rewrite (moving the old file aside first, as Windows publishers do).
		const existsSync = fs.existsSync;
		let published = false;
		vi.spyOn(fs, "existsSync").mockImplementation((file: fs.PathLike) => {
			if (!published && String(file) === lockPath() && read() === "old\nnew-entry\n") {
				published = true;
				fs.renameSync(sessionPath, path.join(tempDir, "session.jsonl.bak"));
				fs.renameSync(stagedPath, sessionPath);
			}
			return existsSync(file);
		});
		appendSync("new-entry\n");
		vi.restoreAllMocks();
		expect(published).toBe(true);
		expect(read()).toBe("old\nrewrite\nnew-entry\n");
		expect(fs.existsSync(lockPath())).toBe(false);
		void writer.close();
	});

	it("preserves append order through flush and flushes queued appends on close", async () => {
		const writer = storage.openWriter(sessionPath, { flags: "w" });
		await writer.append("one\n");
		await writer.append("two\n");
		await writer.flush();
		expect(read()).toBe("one\ntwo\n");
		await writer.append("three\n");
		await writer.close();
		expect(read()).toBe("one\ntwo\nthree\n");
	});

	it("rejects appendSync and append when the underlying write fails", async () => {
		const { writer, appendSync } = openSync();
		vi.spyOn(fs, "writeSync").mockImplementation(() => {
			throw new Error("disk full");
		});
		expect(() => appendSync("one\n")).toThrow("disk full");
		await expect(writer.append("two\n")).rejects.toThrow("disk full");
		await expect(writer.close()).rejects.toThrow("disk full");
	});

	it.each([false, true])(
		"rolls back bytes from a partial append before surfacing the error (append handle refuses truncation: %p)",
		refuseTruncate => {
			const { appendSync } = openSync("complete\n");
			if (refuseTruncate) {
				// Windows refuses ftruncate on an O_APPEND handle; the reopened handle must succeed.
				const ftruncateSync = fs.ftruncateSync;
				vi.spyOn(fs, "ftruncateSync")
					.mockImplementationOnce(() => {
						throw lockedError("EPERM", "EPERM: operation not permitted, ftruncate");
					})
					.mockImplementation((fd, len) => ftruncateSync(fd, len));
			}
			failWritesAfterPartial();
			expect(() => appendSync("partial entry\n")).toThrow("ENOSPC");
			expect(read()).toBe("complete\n");
		},
	);

	it("does not truncate a replacement session when append rollback reopens the path", async () => {
		const replacementPath = path.join(tempDir, "replacement.jsonl");
		fs.writeFileSync(replacementPath, "replacement session\n");
		const { writer, appendSync } = openSync("old\n");
		const openSyncFs = fs.openSync;
		vi.spyOn(fs, "writeSync").mockImplementation(() => {
			throw new Error("disk full");
		});
		vi.spyOn(fs, "ftruncateSync").mockImplementationOnce(() => {
			throw new Error("append handle cannot truncate");
		});
		vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) =>
			openSyncFs(file === sessionPath && flags === "r+" ? replacementPath : file, flags, mode),
		);
		expect(() => appendSync("new\n")).toThrow("partial bytes could not be rolled back");
		expect(read(replacementPath)).toBe("replacement session\n");
		await expect(writer.close()).rejects.toThrow("partial bytes could not be rolled back");
	});
});

describe("deleteSessionWithArtifacts", () => {
	const artifactsDir = () => sessionPath.slice(0, -".jsonl".length);
	const column = (dbPath: string, sql: string, ...params: string[]) => {
		const db = new Database(dbPath);
		const rows = db.query(sql).values(...params) as string[][];
		db.close();
		return rows.map(row => row[0]);
	};

	/** A session in a project dir whose first message carries `marker`, plus a history db with one other row. */
	async function seedPurge(sessionId: string, marker: string, { indent }: { indent?: number } = {}) {
		const projectDir = path.join(tempDir, "project");
		await fsp.mkdir(projectDir, { recursive: true });
		sessionPath = path.join(projectDir, `20260101_${sessionId}.jsonl`);
		const message = JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: marker } });
		await Bun.write(sessionPath, `${header(sessionId, projectDir, indent)}${message}\n`);
		const historyDbPath = path.join(tempDir, "history.db");
		const db = new Database(historyDbPath);
		db.run("CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, prompt TEXT NOT NULL, session_id TEXT)");
		db.run("INSERT INTO history (prompt, session_id) VALUES (?, ?)", [marker, sessionId]);
		db.run("INSERT INTO history (prompt, session_id) VALUES ('other prompt', 'other-session')");
		return { historyDbPath, statsDbPath: path.join(tempDir, "stats.db"), db };
	}

	function seedStats(statsDbPath: string, tables: string[], files: string[]) {
		const db = new Database(statsDbPath);
		for (const table of tables) {
			db.run(`CREATE TABLE ${table} (session_file TEXT NOT NULL)`);
			for (const file of files) db.query(`INSERT INTO ${table} (session_file) VALUES (?)`).run(file);
		}
		db.close();
	}

	it.each([false, true])(
		"removes the transcript and its artifacts dir (artifacts present: %p)",
		async withArtifacts => {
			await Bun.write(sessionPath, header("session-id", tempDir));
			if (withArtifacts) await Bun.write(path.join(artifactsDir(), "subagent.jsonl"), "{}\n");
			await expect(storage.deleteSessionWithArtifacts(sessionPath)).resolves.toBeUndefined();
			expect(fs.existsSync(sessionPath)).toBe(false);
			expect(fs.existsSync(artifactsDir())).toBe(false);
		},
	);

	it("throws when artifact cleanup fails after the session file is deleted", async () => {
		await Bun.write(sessionPath, header("session-id", tempDir));
		await Bun.write(path.join(artifactsDir(), "artifact.txt"), "artifact payload");
		const rmSpy = vi.spyOn(fsp, "rm").mockRejectedValueOnce(new Error("permission denied"));

		await expect(storage.deleteSessionWithArtifacts(sessionPath)).rejects.toThrow(
			`Session file deleted but failed to remove artifacts directory ${artifactsDir()}: permission denied`,
		);
		expect(rmSpy).toHaveBeenCalledWith(artifactsDir(), { recursive: true, force: true });
		expect(fs.existsSync(sessionPath)).toBe(false);
		expect(fs.existsSync(artifactsDir())).toBe(true);
	});

	it("purges history and stats rows for the deleted session (#18674)", async () => {
		const marker = "delete-me-marker-purge-regression";
		const sessionId = "purge-regression-session";
		const { historyDbPath, statsDbPath, db } = await seedPurge(sessionId, marker);
		db.run("CREATE VIRTUAL TABLE history_fts USING fts5(prompt, content='history', content_rowid='id')");
		db.run("INSERT INTO history_fts(history_fts) VALUES('rebuild')");
		for (const [table, value] of [
			["session_titles (session_id TEXT PRIMARY KEY, title TEXT NOT NULL)", "title"],
			["session_recaps (id INTEGER PRIMARY KEY, session_id TEXT, recap TEXT)", "recap"],
		]) {
			db.run(`CREATE TABLE ${table}`);
			const name = table.split(" ")[0];
			db.run(`INSERT INTO ${name} (session_id, ${value}) VALUES (?, 'old'), ('other-session', 'live')`, [sessionId]);
		}
		db.run(`
CREATE TABLE composer_prediction_offers (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL);
CREATE TABLE composer_prediction_accepts (
	offer_id INTEGER PRIMARY KEY REFERENCES composer_prediction_offers(id) ON DELETE CASCADE
);
		`);
		db.run("INSERT INTO composer_prediction_offers VALUES (1, ?), (2, 'other-session')", [sessionId]);
		db.run("INSERT INTO composer_prediction_accepts VALUES (1), (2)");
		db.close();
		// Nested subagent transcript under the artifacts dir, like a real run leaves.
		const nestedPath = path.join(artifactsDir(), "subagent.jsonl");
		await Bun.write(nestedPath, "{}\n");
		const keep = path.join(tempDir, "keep.jsonl");
		const statsTables = [
			"messages",
			"user_messages",
			"tool_calls",
			"file_offsets",
			"session_rollup",
			"session_dirty",
		];
		seedStats(statsDbPath, statsTables, [sessionPath, nestedPath, keep]);

		await storage.deleteSessionWithArtifacts(sessionPath, { historyDbPath, statsDbPath });

		expect(column(historyDbPath, "SELECT prompt FROM history")).toEqual(["other prompt"]);
		expect(column(historyDbPath, "SELECT session_id FROM session_titles")).toEqual(["other-session"]);
		expect(column(historyDbPath, "SELECT session_id FROM session_recaps")).toEqual(["other-session"]);
		expect(column(historyDbPath, "SELECT session_id FROM composer_prediction_offers")).toEqual(["other-session"]);
		expect(column(historyDbPath, "SELECT CAST(offer_id AS TEXT) FROM composer_prediction_accepts")).toEqual(["2"]);
		const ftsSql = "SELECT h.prompt FROM history_fts f JOIN history h ON h.id = f.rowid WHERE history_fts MATCH ?";
		expect(column(historyDbPath, ftsSql, `"${marker}"`)).toEqual([]);
		for (const table of statsTables) expect(column(statsDbPath, `SELECT session_file FROM ${table}`)).toEqual([keep]);
		expect(fs.existsSync(sessionPath)).toBe(false);
	});

	it("purges history rows for a pretty-printed header (#18674)", async () => {
		const { historyDbPath, statsDbPath, db } = await seedPurge("purge-pretty-only-session", "pretty-marker", {
			indent: 2,
		});
		db.close();
		await storage.deleteSessionWithArtifacts(sessionPath, { historyDbPath, statsDbPath });
		expect(column(historyDbPath, "SELECT prompt FROM history")).toEqual(["other prompt"]);
		expect(fs.existsSync(sessionPath)).toBe(false);
	});

	it("IndexedSessionStorage.deleteSessionWithArtifacts purges history and stats rows (#18674)", async () => {
		const { historyDbPath, statsDbPath, db } = await seedPurge("purge-indexed-session", "indexed-marker");
		db.close();
		const keep = path.join(tempDir, "keep.jsonl");
		seedStats(statsDbPath, ["messages", "session_rollup"], [sessionPath, keep]);
		const backend = singleSessionBackend(
			{ path: sessionPath, size: 1, mtimeMs: 1 },
			() => (fs.existsSync(sessionPath) ? read() : null),
			{
				remove: async paths => {
					for (const target of paths) fs.rmSync(target, { recursive: true, force: true });
				},
			},
		);
		const indexed = new IndexedSessionStorage(backend);
		await indexed.initialize();
		await indexed.deleteSessionWithArtifacts(sessionPath, { historyDbPath, statsDbPath });

		expect(column(historyDbPath, "SELECT prompt FROM history")).toEqual(["other prompt"]);
		for (const table of ["messages", "session_rollup"]) {
			expect(column(statsDbPath, `SELECT session_file FROM ${table}`)).toEqual([keep]);
		}
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"deletes an unreadable transcript even though its rows cannot be resolved",
		async () => {
			await Bun.write(sessionPath, header("session-id", tempDir));
			const historyDbPath = path.join(tempDir, "history.db");
			new Database(historyDbPath).close();
			await fsp.chmod(sessionPath, 0o000);
			await storage.deleteSessionWithArtifacts(sessionPath, {
				historyDbPath,
				statsDbPath: path.join(tempDir, "stats.db"),
			});
			expect(fs.existsSync(sessionPath)).toBe(false);
		},
	);
});

describe("FileSessionStorage.writeTextSync", () => {
	const expectOnlySession = async () =>
		expect((await fsp.readdir(tempDir)).filter(file => file !== ".session.jsonl.lock.os")).toEqual(["session.jsonl"]);

	it("replaces the file identity so transcript tailers detect rewrites", () => {
		storage.writeTextSync(sessionPath, "first\n");
		const first = fs.statSync(sessionPath);
		storage.writeTextSync(sessionPath, "second\n");
		expect(fs.statSync(sessionPath).ino).not.toBe(first.ino);
		expect(read()).toBe("second\n");
	});

	it("keeps open readers on the old file when replacement initially fails with EPERM", async () => {
		storage.writeTextSync(sessionPath, "original snapshot\n");
		const reader = fs.openSync(sessionPath, "r");
		const original = fs.fstatSync(reader);
		const rename = fs.renameSync;
		let failed = false;
		vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
			if (!failed && target === sessionPath) {
				failed = true;
				throw lockedError("EPERM", "replace blocked");
			}
			rename(source, target);
		});
		try {
			storage.writeTextSync(sessionPath, "replacement snapshot\n");
			expect(fs.readFileSync(reader, "utf8")).toBe("original snapshot\n");
			expect(fs.statSync(sessionPath).ino).not.toBe(original.ino);
			expect(read()).toBe("replacement snapshot\n");
			await expectOnlySession();
		} finally {
			fs.closeSync(reader);
		}
	});

	it.each([
		[
			"the EPERM replacement retry fails",
			"retry failed",
			() => {
				const rename = fs.renameSync;
				let attempts = 0;
				vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
					if (typeof source === "string" && source.endsWith(".tmp") && target === sessionPath) {
						attempts++;
						throw attempts === 1 ? lockedError("EPERM", "replace blocked") : lockedError("EIO", "retry failed");
					}
					rename(source, target);
				});
			},
		],
		[
			"staging the replacement fails with EPERM",
			"staging denied",
			() => {
				const write = fs.writeFileSync;
				vi.spyOn(fs, "writeFileSync").mockImplementation((file, content, options) => {
					if (typeof file === "string" && path.dirname(file) === tempDir && file.endsWith(".tmp")) {
						throw lockedError("EPERM", "staging denied");
					}
					write(file, content, options);
				});
			},
		],
	])("preserves the original identity and content when %s", async (_label, message, sabotage) => {
		storage.writeTextSync(sessionPath, "original\n");
		const original = fs.statSync(sessionPath);
		sabotage();
		expect(() => storage.writeTextSync(sessionPath, "replacement\n")).toThrow(message);
		vi.restoreAllMocks();
		expect(fs.statSync(sessionPath).ino).toBe(original.ino);
		expect(read()).toBe("original\n");
		await expectOnlySession();
	});

	it("rejects a stale expectedSize before staging the replacement", async () => {
		storage.writeTextSync(sessionPath, "original\n");
		// A publish whose freshness token is already wrong can only fail the
		// locked re-check, so it must not stage the full body first: on a
		// multi-hundred-MB transcript every contested attempt would otherwise
		// pay a whole-file temp write.
		const write = fs.writeFileSync;
		let staged = 0;
		vi.spyOn(fs, "writeFileSync").mockImplementation((file, content, options) => {
			if (typeof file === "string" && path.dirname(file) === tempDir && file.endsWith(".tmp")) staged++;
			write(file, content, options);
		});
		expect(() => storage.writeTextSync(sessionPath, "replacement\n", { expectedSize: 1 })).toThrow(
			SessionWriteConflictError,
		);
		vi.restoreAllMocks();
		expect(staged).toBe(0);
		expect(read()).toBe("original\n");
		await expectOnlySession();
	});

	it("rejects a stale expectedSize before staging on the atomic path", async () => {
		storage.writeTextSync(sessionPath, "original\n");
		const write = fs.promises.writeFile;
		let staged = 0;
		vi.spyOn(fs.promises, "writeFile").mockImplementation((file, content, options) => {
			if (typeof file === "string" && path.dirname(file) === tempDir && file.endsWith(".tmp")) staged++;
			return write.call(fs.promises, file, content, options);
		});
		await expect(storage.writeTextAtomic(sessionPath, "replacement\n", { expectedSize: 1 })).rejects.toBeInstanceOf(
			SessionWriteConflictError,
		);
		vi.restoreAllMocks();
		expect(staged).toBe(0);
		expect(read()).toBe("original\n");
		await expectOnlySession();
	});

	it("skips staging when the commit guard is already superseded", async () => {
		storage.writeTextSync(sessionPath, "original\n");
		const write = fs.promises.writeFile;
		let staged = 0;
		vi.spyOn(fs.promises, "writeFile").mockImplementation((file, content, options) => {
			if (typeof file === "string" && path.dirname(file) === tempDir && file.endsWith(".tmp")) staged++;
			return write.call(fs.promises, file, content, options);
		});
		await storage.writeTextAtomic(sessionPath, "replacement\n", { commitGuard: () => false });
		vi.restoreAllMocks();
		expect(staged).toBe(0);
		expect(read()).toBe("original\n");
		await expectOnlySession();
	});

	it("keeps an open writer appending to the replaced file after a rewrite", async () => {
		storage.writeTextSync(sessionPath, "header\n");
		const writer = storage.openWriter(sessionPath);
		try {
			// A rewrite renames a fresh inode over the path; re-opening the live path under the publish
			// lock must place the line in the replaced file, also after an earlier append recorded its identity.
			writer.appendSync!("before\n");
			storage.writeTextSync(sessionPath, "rewritten\n");
			writer.appendSync!("appended\n");
			expect(read()).toBe("rewritten\nappended\n");
			const files = await fsp.readdir(tempDir);
			expect(files).not.toContain(".session.jsonl.lock");
			expect(files.some(file => file.endsWith(".tmp"))).toBe(false);
		} finally {
			await writer.close();
		}
	});

	it("fails closed for a held publish lock instead of writing outside it", async () => {
		storage.writeTextSync(sessionPath, "original\n");
		// A live holder (this process) is never stolen: both paths wait out the retry window, then reject.
		fs.writeFileSync(lockPath(), `${process.pid}:${Date.now()}\n`);
		await expect(storage.writeTextAtomic(sessionPath, "replacement\n")).rejects.toBeInstanceOf(SessionLockError);
		expect(() => storage.writeTextSync(sessionPath, "replacement\n")).toThrow(SessionLockError);
		expect(read()).toBe("original\n");
	});

	it.each([
		// A kill between lock create and holder record leaves a contentless file no live process owns (hV-oE).
		["a contentless lock orphaned by a crash", "", 60_000, 0],
		// A live acquirer may still be between create and record: a contentless lock younger than the
		// 500ms budget is waited out instead of stolen on sight (hV-oE).
		["a sub-budget contentless lock after waiting out the budget", "", 400, 50],
		// 2^30 is above any real PID maximum.
		["a dead holder lock", `${2 ** 30}:${Date.now()}\n`, 0, 0],
	])("steals %s", (_label, content, ageMs, minWaitMs) => {
		storage.writeTextSync(sessionPath, "original\n");
		fs.writeFileSync(lockPath(), content);
		if (ageMs) {
			const aged = new Date(Date.now() - ageMs);
			fs.utimesSync(lockPath(), aged, aged);
		}
		const start = Date.now();
		storage.writeTextSync(sessionPath, "replacement\n");
		expect(Date.now() - start).toBeGreaterThanOrEqual(minWaitMs);
		expect(read()).toBe("replacement\n");
	});

	it("publishes and appends once when by-name stat reports a different identity than the handle", async () => {
		// Windows FSLogix profile disks report a different dev/ino from a path stat than from an fstat.
		const realStat = fs.statSync;
		vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
			if (!opts?.bigint) return realStat(p, { ...opts, bigint: false });
			const s = realStat(p, { bigint: true });
			s.dev += 1n;
			return s;
		}) as typeof fs.statSync);
		storage.writeTextSync(sessionPath, "original\n");
		expect(read()).toBe("original\n");
		expect(fs.existsSync(lockPath())).toBe(false);

		const writer = storage.openWriter(sessionPath);
		writer.appendSync!("a\n");
		writer.appendSync!("b\n");
		expect(read()).toBe("original\na\nb\n");
		expect(fs.existsSync(lockPath())).toBe(false);
		await writer.close();
	});
});

describe("FileSessionStorage line streaming", () => {
	// Multi-byte text and a line past the 1 MiB chunk size cross every chunk boundary.
	const lines = ['{"title":"é 😀"}\n', `${"x".repeat((1 << 20) + 7)}\n`, '{"tail":"ü"}\n'];
	const body = lines.join("");

	it("publishes the joined lines under the same size check as text", async () => {
		storage.writeLinesSync(sessionPath, lines, { expectedSize: null });
		expect(read()).toBe(body);
		await storage.writeLinesAtomic(sessionPath, [...lines].reverse(), { expectedSize: Buffer.byteLength(body) });
		expect(read()).toBe([...lines].reverse().join(""));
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
		const intercepting = new InterceptingStorage();
		intercepting.writeLinesSync(sessionPath, ["a\n", "b\n"]);
		await intercepting.writeLinesAtomic(sessionPath, ["c\n", "d\n"]);
		expect(seen).toEqual(["sync:a\nb\n", "atomic:c\nd\n"]);
		expect(read()).toBe("c\nd\n");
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
		expect(fs.readFileSync(sessionPath, "utf8") === `${body("b")}appended\n`).toBe(true);
	});
});

describe("updateSessionTitle", () => {
	const oldSlot = serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" });

	it("updates the fixed title slot without truncating the tail", async () => {
		const tail = header("s", tempDir);
		storage.writeTextSync(sessionPath, `${oldSlot}${tail}`);
		await storage.updateSessionTitle(sessionPath, { title: "New", source: "user", updatedAt: "t2" });

		const [slotLine, ...rest] = read().split("\n");
		expect(JSON.parse(slotLine)).toMatchObject({ type: "title", title: "New", source: "user", updatedAt: "t2" });
		expect(rest.join("\n")).toBe(tail);
		expect(fs.statSync(sessionPath).size).toBe(Buffer.byteLength(`${oldSlot}${tail}`, "utf-8"));
	});

	it("uses the existing file-open error for missing paths", async () => {
		await expect(
			storage.updateSessionTitle(path.join(tempDir, "missing.jsonl"), {
				title: "New",
				source: "user",
				updatedAt: "t2",
			}),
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
	const content = `${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t0" })}${header("session-id", "/cwd")}`;

	/** The title each reader of `storage` gives the session: its text, its head slice, its head window and its first line. */
	async function titlesOf(storage: IndexedSessionStorage): Promise<Record<string, string | undefined>> {
		const titleOf = (text: string) => parseTitleSlotLine(text.split("\n")[0] ?? "")?.title;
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
	// If this regresses, a negative maxBytes past the 256-byte title slot on a backend using the readFull fallback
	// passes a negative end index to Buffer.subarray and returns bytes from the body instead of an empty string.
	it("clamps negative maxBytes to zero past the title slot on the readFull fallback", async () => {
		const sessionPath = "/sessions/fallback-neg.jsonl";
		const body = "a".repeat(1000);
		const backend = new ControlledTitleUpdateBackend(sessionPath, body);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();

		expect(await storage.readTextFrom(sessionPath, 300, -301)).toEqual({ text: "", size: 1000 });
		expect(await storage.readTextFrom(sessionPath, 300, -1)).toEqual({ text: "", size: 1000 });
		expect(await storage.readTextFrom(sessionPath, 10, -20)).toEqual({ text: "", size: 1000 });
	});
});

it("FileSessionStorage keeps a U+FEFF at the start of an offset read and of a live or archived suffix", async () => {
	const body = `${header("s", tempDir)}${JSON.stringify({ type: "custom", data: "\uFEFFp" })}\n`;
	const rest = body.slice(body.indexOf("\uFEFF"));
	const archivePath = path.join(tempDir, "archived.jsonl.gz");
	await Bun.write(sessionPath, body);
	await Bun.write(archivePath, Bun.gzipSync(body));
	expect({
		from: await storage.readTextFrom(sessionPath, Buffer.byteLength(body) - Buffer.byteLength(rest)),
		tail: (await storage.readTextSlices(sessionPath, 0, Buffer.byteLength(rest)))[1],
		archivedTail: (await storage.readTextSlices(archivePath, 0, Buffer.byteLength(rest)))[1],
	}).toEqual({ from: { text: rest, size: Buffer.byteLength(body) }, tail: rest, archivedTail: rest });
});

describe("IndexedSessionStorage.writeTextAtomic commitGuard", () => {
	const file = "/sessions/s.jsonl";

	/** The first backend write parks until `release()`. */
	async function pausableStorage() {
		const written: string[] = [];
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let paused = false;
		const indexed = new IndexedSessionStorage(
			stubBackend({
				writeFull: async (_path, content) => {
					if (!paused) {
						paused = true;
						started.resolve();
						await release.promise;
					}
					written.push(content);
				},
			}),
		);
		await indexed.initialize();
		return { indexed, written, started: started.promise, release: () => release.resolve() };
	}

	it("aborts before touching the backend when the guard rejects up front", async () => {
		const { indexed, written } = await pausableStorage();
		await indexed.writeTextAtomic(file, "stale", { commitGuard: () => false });
		expect(written).toEqual([]);
		expect(indexed.existsSync(file)).toBe(false);
	});

	it("re-checks the guard inside the enqueued task so a concurrent write cannot be overwritten", async () => {
		const { indexed, written, started, release } = await pausableStorage();
		// The first write holds the per-path tail; by the time the second resumes, the guard has
		// flipped (simulated flushSync epoch bump) and the backend must not see the stale body.
		const first = indexed.writeTextAtomic(file, "seed", {});
		let epochBumped = false;
		const second = indexed.writeTextAtomic(file, "stale", { commitGuard: () => !epochBumped });
		await started;
		epochBumped = true;
		release();
		await Promise.all([first, second]);
		expect(written).toEqual(["seed"]);
	});

	it("drain waits for an in-flight atomic publish that passed its guard before the seal", async () => {
		const { indexed, written, started, release } = await pausableStorage();
		// A terminal seal lands while the publish is on the wire; drain() (what SessionManager.close()
		// awaits) must not resolve until it settles, or a revival could be overwritten afterwards.
		let sealed = false;
		const write = indexed.writeTextAtomic(file, "pre-seal body", { commitGuard: () => !sealed });
		await started;
		sealed = true;
		let drained = false;
		const drain = indexed.drain().then(() => {
			drained = true;
		});
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(drained).toBe(false);

		release();
		await Promise.all([drain, write]);
		expect(drained).toBe(true);
		expect(written).toEqual(["pre-seal body"]);
	});
});
