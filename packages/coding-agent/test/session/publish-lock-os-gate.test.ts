/**
 * The OS lock of a journal's writes (`withPublishLock` in session-storage.ts). A writer locks the lock file
 * `.<journal>.lock.os` beside the journal, and a writer that holds it keeps every other writer out. Where the
 * directory refuses that file (a read-only session directory, as after a delete the directory refused), a writer locks
 * the journal itself, and the writers on the lock file and on the journal keep each other out.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, SessionLockError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { FileLock as NativeFileLock } from "@oh-my-pi/pi-natives";

/** The lock file of the journal `sessionPath`, as `publishLockFile` names it (beside the journal's real directory). */
function lockFileOf(sessionPath: string): string {
	return path.join(fs.realpathSync(path.dirname(sessionPath)), `.${path.basename(sessionPath)}.lock.os`);
}

/** An error as the filesystem gives it: `code`, and a message that starts with it and names `target`. */
function fsError(code: string, syscall: string, target: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: refused, ${syscall} '${target}'`), { code, syscall, path: target });
}

/**
 * Makes the first look (`lstatSync`) at `target` after `arm()` fail with EACCES, as a directory that refuses this
 * process a look does.
 */
function failNextLookAt(target: string): { arm(): void } {
	let armed = false;
	const realLstatSync = fs.lstatSync;
	vi.spyOn(fs, "lstatSync").mockImplementation(((looked: fs.PathLike, ...rest: unknown[]) => {
		if (armed && looked === target) {
			armed = false;
			throw fsError("EACCES", "lstat", target);
		}
		return Reflect.apply(realLstatSync, fs, [looked, ...rest]);
	}) as typeof fs.lstatSync);
	return {
		arm: () => {
			armed = true;
		},
	};
}

describe("publish lock OS gate", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-publish-gate-"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fsp.rm(tempDir, { recursive: true, force: true });
	});

	it("refuses to steal while a live holder owns the gate", () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		storage.writeTextSync(sessionPath, "original\n");
		// A holder owns the lock file, beside a contentless lock file of an older build's name, older than any live
		// acquisition could be.
		const gate = NativeFileLock.tryAcquire(lockFileOf(sessionPath));
		expect(gate.acquired).toBe(true);
		try {
			const oldLockPath = path.join(tempDir, ".session.jsonl.lock");
			fs.writeFileSync(oldLockPath, "");
			const aged = new Date(Date.now() - 60_000);
			fs.utimesSync(oldLockPath, aged, aged);
			let threw: unknown;
			try {
				storage.writeTextSync(sessionPath, "B-content\n");
			} catch (err) {
				threw = err;
			}
			if (!(threw instanceof SessionLockError)) {
				const body = fs.readFileSync(sessionPath, "utf8");
				throw new Error(
					`second writer published around a live gate holder (threw=${threw}, body=${JSON.stringify(body)})`,
				);
			}
			expect(fs.readFileSync(sessionPath, "utf8")).toBe("original\n");
		} finally {
			gate.release();
		}
		// The holder lets go, and the next write lands.
		storage.writeTextSync(sessionPath, "A-content\n");
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("A-content\n");
	});

	it("holds an append while another writer owns the gate", async () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		storage.writeTextSync(sessionPath, "original\n");
		const writer = storage.openWriter(sessionPath);
		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("File writer must expose appendSync");
		// A holder mid-publish must make the append fail closed rather than land in the file its rename is about to
		// replace.
		const gate = NativeFileLock.tryAcquire(lockFileOf(sessionPath));
		expect(gate.acquired).toBe(true);
		try {
			expect(() => appendSync("lost\n")).toThrow(SessionLockError);
		} finally {
			gate.release();
		}
		// The failed append poisons the writer; close surfaces it.
		await expect(writer.close()).rejects.toBeInstanceOf(SessionLockError);
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("original\n");
	});

	// A check after the claim of the lock file fails (the directory refuses this process a look, say): the claim lets
	// go of that lock before the error leaves it, so the next writer is not kept out. Windows names a mutex and looks
	// at no file.
	it.skipIf(process.platform === "win32")("lets go of the gate's lock when its check after the claim fails", () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		storage.writeTextSync(sessionPath, "original\n");
		const lockFile = lockFileOf(sessionPath);
		const failLook = failNextLookAt(lockFile);
		const realTryAcquire = NativeFileLock.tryAcquire.bind(NativeFileLock);
		let claims = 0;
		vi.spyOn(NativeFileLock, "tryAcquire").mockImplementation((target: string) => {
			const lock = realTryAcquire(target);
			if (target === lockFile && ++claims === 1) failLook.arm();
			return lock;
		});
		expect(() => storage.writeTextSync(sessionPath, "B-content\n")).toThrow("EACCES");
		vi.restoreAllMocks();
		const next = NativeFileLock.tryAcquire(lockFile);
		const free = next.acquired;
		next.release();
		expect({ claims, free }).toEqual({ claims: 1, free: true });
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("original\n");
	});

	// The claim of the lock file fails while another writer makes that file again (its holder removed it as it let go):
	// the failure is about a file that is gone, and the next attempt claims the new one. Windows names a mutex.
	it.skipIf(process.platform === "win32")("claims the gate file made again while its claim failed", () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		storage.writeTextSync(sessionPath, "original\n");
		const lockFile = lockFileOf(sessionPath);
		fs.writeFileSync(lockFile, "", { mode: 0o600 });
		const realTryAcquire = NativeFileLock.tryAcquire.bind(NativeFileLock);
		let claims = 0;
		vi.spyOn(NativeFileLock, "tryAcquire").mockImplementation((target: string) => {
			if (target === lockFile && ++claims === 1) {
				fs.unlinkSync(lockFile);
				fs.writeFileSync(lockFile, "", { mode: 0o600 });
				throw new Error(`Failed to acquire native file lock for ${lockFile}: the file it opened is gone`);
			}
			return realTryAcquire(target);
		});
		storage.writeTextSync(sessionPath, "B-content\n");
		expect({ claims, body: fs.readFileSync(sessionPath, "utf8") }).toEqual({ claims: 2, body: "B-content\n" });
	});
});

// A directory that refuses new entries cannot take an absent lock file; the journal there carries the OS lock
// instead. A permission check means nothing to root. Windows locks a named mutex, and Android, which has no lock
// probe, refuses the journal's lock.
const noJournalGate = process.platform === "win32" || process.platform === "android" || process.getuid?.() === 0;

describe.skipIf(noJournalGate)("publish lock OS gate beside a journal", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-journal-gate-"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		fs.chmodSync(tempDir, 0o755);
		await fsp.rm(tempDir, { recursive: true, force: true });
	});

	/** A journal holding `content`, with or without its lock file, in a directory then made read-only. */
	function readOnlyJournal(content: string, withGateFile: boolean): string {
		const sessionPath = path.join(tempDir, "session.jsonl");
		fs.writeFileSync(sessionPath, content, { mode: 0o600 });
		if (withGateFile) fs.writeFileSync(lockFileOf(sessionPath), "", { mode: 0o600 });
		fs.chmodSync(tempDir, 0o555);
		expect(fs.existsSync(lockFileOf(sessionPath))).toBe(withGateFile);
		expect(() => fs.accessSync(tempDir, fs.constants.W_OK)).toThrow();
		return sessionPath;
	}

	const before = { title: "Before", updatedAt: "2026-01-01T00:00:00.000Z" };
	const after = { title: "After", updatedAt: "2026-01-02T00:00:00.000Z" };
	const body = '{"type":"session","id":"title-probe"}\n';

	for (const withGateFile of [true, false]) {
		it(`writes a title in place in a read-only directory (gate file present: ${withGateFile})`, async () => {
			const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, withGateFile);
			await new FileSessionStorage().updateSessionTitle(sessionPath, after);
			expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(after) + body);
		});

		it(`appends to the journal in a read-only directory (gate file present: ${withGateFile})`, async () => {
			const sessionPath = readOnlyJournal("before\n", withGateFile);
			const writer = new FileSessionStorage().openWriter(sessionPath);
			try {
				await writer.append("after\n");
			} finally {
				await writer.close();
			}
			expect(fs.readFileSync(sessionPath, "utf8")).toBe("before\nafter\n");
		});
	}

	it("holds the journal's lock while it writes a title there", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
		const realOpenSync = fs.openSync;
		const competitorWon: boolean[] = [];
		vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
			if (target === sessionPath && rest[0] === "r+") {
				// A second writer in this directory claims the same lock here.
				const competitor = NativeFileLock.tryAcquire(sessionPath);
				competitorWon.push(competitor.acquired);
				competitor.release();
			}
			return Reflect.apply(realOpenSync, fs, [target, ...rest]);
		}) as typeof fs.openSync);
		await new FileSessionStorage().updateSessionTitle(sessionPath, after);
		expect(competitorWon).toEqual([false]);
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(after) + body);
	});

	it("refuses a second writer while another holds the journal's lock", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
		const storage = new FileSessionStorage();
		const writer = storage.openWriter(sessionPath);
		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("File writer must expose appendSync");
		const first = NativeFileLock.tryAcquire(sessionPath);
		expect(first.acquired).toBe(true);
		try {
			await expect(storage.updateSessionTitle(sessionPath, after)).rejects.toBeInstanceOf(SessionLockError);
			expect(() => appendSync("lost\n")).toThrow(SessionLockError);
		} finally {
			first.release();
		}
		await expect(writer.close()).rejects.toBeInstanceOf(SessionLockError);
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(before) + body);
		// Once the first writer lets go, the second one's write lands.
		await storage.updateSessionTitle(sessionPath, after);
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(after) + body);
	});

	// A writer that took the journal's lock while the directory refused the lock file can still be writing when the
	// directory takes new entries again; a writer that then creates the lock file must wait for it.
	it("refuses a writer on a new gate file while another still holds the journal's lock", () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		fs.writeFileSync(sessionPath, "original\n", { mode: 0o600 });
		expect(fs.existsSync(lockFileOf(sessionPath))).toBe(false);
		const first = NativeFileLock.tryAcquire(sessionPath);
		expect(first.acquired).toBe(true);
		try {
			expect(() => storage.writeTextSync(sessionPath, "B-content\n")).toThrow(SessionLockError);
			expect(fs.existsSync(lockFileOf(sessionPath))).toBe(true);
		} finally {
			first.release();
		}
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("original\n");
		storage.writeTextSync(sessionPath, "B-content\n");
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("B-content\n");
	});

	// The same, while the title write holds the journal's lock, with a journal other writers can no longer read: the
	// probe of its lock then fails, and a failed probe must count as held. The readable journal is the control.
	for (const readable of [true, false]) {
		it(`refuses a gate-file writer while a title write holds the journal (readable: ${readable})`, async () => {
			const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
			const storage = new FileSessionStorage();
			const realOpenSync = fs.openSync;
			const contender: string[] = [];
			vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
				const fd: number = Reflect.apply(realOpenSync, fs, [target, ...rest]);
				if (target !== sessionPath || rest[0] !== "r+") return fd;
				// The title write holds the journal's lock from here until it closes `fd`.
				expect(NativeFileLock.isHeld(sessionPath)).toBe(true);
				fs.chmodSync(tempDir, 0o755);
				fs.fchmodSync(fd, readable ? 0o600 : 0o200);
				if (!readable) expect(() => NativeFileLock.isHeld(sessionPath)).toThrow();
				try {
					storage.writeTextSync(sessionPath, "contending replacement\n");
					contender.push("replaced");
				} catch (err) {
					contender.push(err instanceof SessionLockError ? "refused" : String(err));
				} finally {
					fs.fchmodSync(fd, 0o600);
				}
				return fd;
			}) as typeof fs.openSync);
			await storage.updateSessionTitle(sessionPath, after);
			expect(contender).toEqual(["refused"]);
			expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(after) + body);
		});
	}

	/**
	 * Between the check that the journal `sessionPath` is writable and the claim of its lock, the directory takes new
	 * entries again and the journal is deleted. Counts the checks.
	 */
	function deleteJournalAfterWritableCheck(sessionPath: string): { checked: number } {
		const checks = { checked: 0 };
		const realAccessSync = fs.accessSync;
		vi.spyOn(fs, "accessSync").mockImplementation(((target: fs.PathLike, mode?: number) => {
			Reflect.apply(realAccessSync, fs, [target, mode]);
			if (target !== sessionPath || mode !== fs.constants.W_OK) return;
			checks.checked++;
			fs.chmodSync(tempDir, 0o755);
			fs.unlinkSync(sessionPath);
		}) as typeof fs.accessSync);
		return checks;
	}

	// The journal goes before its claim: the claim must not create an empty journal and write a title into it.
	it("refuses the journal's lock once the journal is gone, and creates no journal", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
		const deleted = deleteJournalAfterWritableCheck(sessionPath);
		await expect(new FileSessionStorage().updateSessionTitle(sessionPath, after)).rejects.toThrow("ENOENT");
		expect(deleted.checked).toBe(1);
		expect(fs.existsSync(sessionPath)).toBe(false);
	});

	/**
	 * Counts this writer's claims of the journal's own lock. `before` runs ahead of each claim, `after` once the claim
	 * has returned its lock; each gets the claim's number.
	 */
	function countJournalClaims(
		sessionPath: string,
		hooks: { before?: (count: number) => void; after?: (count: number) => void } = {},
	): { count: number } {
		const claims = { count: 0 };
		const realTryAcquireExisting = NativeFileLock.tryAcquireExisting.bind(NativeFileLock);
		vi.spyOn(NativeFileLock, "tryAcquireExisting").mockImplementation((target: string) => {
			if (target !== sessionPath) return realTryAcquireExisting(target);
			const count = ++claims.count;
			hooks.before?.(count);
			const lock = realTryAcquireExisting(target);
			hooks.after?.(count);
			return lock;
		});
		return claims;
	}

	/** The error code and message a title update fails with, or the code "resolved". */
	function titleUpdateOutcome(sessionPath: string): Promise<{ code: string; message: string }> {
		return new FileSessionStorage().updateSessionTitle(sessionPath, after).then(
			() => ({ code: "resolved", message: "" }),
			(err: unknown) => ({
				code: (err as NodeJS.ErrnoException).code ?? String(err),
				message: err instanceof Error ? err.message : String(err),
			}),
		);
	}

	/**
	 * Which locks a title write of `sessionPath` holds while it writes: a competitor tries the lock file and the
	 * journal there, once per write.
	 */
	function locksHeldByTitleWrite(sessionPath: string): Array<{ gateFree: boolean; journalFree: boolean }> {
		const seen: Array<{ gateFree: boolean; journalFree: boolean }> = [];
		const realOpenSync = fs.openSync;
		vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
			if (target === sessionPath && rest[0] === "r+") {
				const gate = NativeFileLock.tryAcquire(lockFileOf(sessionPath));
				const journal = NativeFileLock.tryAcquire(sessionPath);
				seen.push({ gateFree: gate.acquired, journalFree: journal.acquired });
				gate.release();
				journal.release();
			}
			return Reflect.apply(realOpenSync, fs, [target, ...rest]);
		}) as typeof fs.openSync);
		return seen;
	}

	// A lock file that appears as this writer creates it, and that it cannot open, is another writer's: a lock on the
	// journal would not exclude that writer. The claim fails with the lock file's own error and never claims the
	// journal.
	it("refuses a gate file it cannot open, without claiming the journal", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
		const gatePath = lockFileOf(sessionPath);
		const realOpenSync = fs.openSync;
		vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
			if (target === gatePath && rest[0] === "a" && !fs.existsSync(gatePath)) {
				// Another writer makes the lock file first, one this process may not open.
				fs.chmodSync(tempDir, 0o755);
				fs.writeFileSync(gatePath, "", { mode: 0o000 });
				fs.chmodSync(tempDir, 0o555);
			}
			return Reflect.apply(realOpenSync, fs, [target, ...rest]);
		}) as typeof fs.openSync);
		const claims = countJournalClaims(sessionPath);
		const { code } = await titleUpdateOutcome(sessionPath);
		expect({ code, journalClaims: claims.count }).toEqual({ code: "EACCES", journalClaims: 0 });
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(before) + body);
	});

	// A journal this process may not write gets no journal claim either: the lock file's own error comes back, and
	// it names the lock file. A claim of the journal would fail with the journal's own EACCES.
	it("refuses beside a journal it may not write, without claiming the journal", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
		fs.chmodSync(sessionPath, 0o400);
		const claims = countJournalClaims(sessionPath);
		const { code, message } = await titleUpdateOutcome(sessionPath);
		expect({ code, message, journalClaims: claims.count }).toEqual({
			code: "EACCES",
			message: expect.stringContaining(path.basename(lockFileOf(sessionPath))),
			journalClaims: 0,
		});
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(before) + body);
	});

	// A journal that is not a regular file gets no journal claim either: the lock file's own error comes back.
	it("refuses beside a journal that is not a regular file, without claiming the journal", async () => {
		const sessionPath = path.join(tempDir, "session.jsonl");
		fs.mkdirSync(sessionPath, { mode: 0o700 });
		fs.chmodSync(tempDir, 0o555);
		const claims = countJournalClaims(sessionPath);
		const { code, message } = await titleUpdateOutcome(sessionPath);
		expect({ code, message, journalClaims: claims.count }).toEqual({
			code: "EACCES",
			message: expect.stringContaining(path.basename(lockFileOf(sessionPath))),
			journalClaims: 0,
		});
	});

	// The lock file appears while this writer claims the journal (the directory takes new entries again, and another
	// writer made it): the journal claim gives way, and the write then runs under the lock file alone.
	it("gives way on the journal when the gate file appears during the journal claim", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
		const claims = countJournalClaims(sessionPath, {
			before: count => {
				if (count !== 1) return;
				fs.chmodSync(tempDir, 0o755);
				fs.writeFileSync(lockFileOf(sessionPath), "", { mode: 0o600 });
			},
		});
		const seen = locksHeldByTitleWrite(sessionPath);
		await new FileSessionStorage().updateSessionTitle(sessionPath, after);
		expect(claims.count).toBe(1);
		expect(seen).toEqual([{ gateFree: false, journalFree: true }]);
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(after) + body);
	});

	// Another file takes the journal's name after this writer opened and locked the journal (the directory takes new
	// entries again, and a writer on the lock file renamed a new journal in and let go, removing its lock file). The
	// lock is then on a file no path names: the claim gives way, and the write runs under the lock file.
	it("gives way on the journal when another file takes its name during the journal claim", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
		const claims = countJournalClaims(sessionPath, {
			after: count => {
				if (count !== 1) return;
				fs.chmodSync(tempDir, 0o755);
				const replacement = path.join(tempDir, "replacement.jsonl");
				fs.writeFileSync(replacement, serializeTitleSlot(before) + body, { mode: 0o600 });
				fs.renameSync(replacement, sessionPath);
			},
		});
		const seen = locksHeldByTitleWrite(sessionPath);
		await new FileSessionStorage().updateSessionTitle(sessionPath, after);
		expect(claims.count).toBe(1);
		expect(seen).toEqual([{ gateFree: false, journalFree: true }]);
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(after) + body);
	});

	// A lock file that appears while this writer holds the journal's lock is another writer's, which waits on the
	// journal: this writer must leave it as it lets go. Removing it would let a third writer lock a new lock file
	// beside the one the waiting writer locks.
	it("leaves a gate file another writer made when it lets go of the journal's lock", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
		const gatePath = lockFileOf(sessionPath);
		const realOpenSync = fs.openSync;
		vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
			if (target === sessionPath && rest[0] === "r+") {
				fs.chmodSync(tempDir, 0o755);
				fs.writeFileSync(gatePath, "", { mode: 0o600 });
			}
			return Reflect.apply(realOpenSync, fs, [target, ...rest]);
		}) as typeof fs.openSync);
		await new FileSessionStorage().updateSessionTitle(sessionPath, after);
		expect(fs.existsSync(gatePath)).toBe(true);
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(after) + body);
	});

	// A rewrite renames a staged file over the journal, so a lock on the journal's file would not cover the file the
	// rename leaves there: where the directory refuses the lock file, a rewrite takes no lock on the journal and fails
	// with the directory's error, also when the directory takes new entries again before its rename.
	it("takes no journal lock for a rewrite, which renames a file over the journal", () => {
		const sessionPath = path.join(tempDir, "session.jsonl");
		fs.writeFileSync(sessionPath, "original\n", { mode: 0o600 });
		const lockFile = lockFileOf(sessionPath);
		const realOpenSync = fs.openSync;
		vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
			// The rewrite has staged its file: from here the directory refuses new entries.
			if (target === lockFile && rest[0] === "a") fs.chmodSync(tempDir, 0o555);
			return Reflect.apply(realOpenSync, fs, [target, ...rest]);
		}) as typeof fs.openSync);
		const claims = countJournalClaims(sessionPath, { after: () => fs.chmodSync(tempDir, 0o755) });
		let code = "resolved";
		try {
			new FileSessionStorage().writeTextSync(sessionPath, "replacement\n");
		} catch (err) {
			code = (err as NodeJS.ErrnoException).code ?? String(err);
		}
		expect({ code, journalClaims: claims.count }).toEqual({ code: "EACCES", journalClaims: 0 });
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("original\n");
	});

	/** The error code `run` fails with, or "resolved". */
	async function outcomeCode(run: () => unknown): Promise<string> {
		try {
			await run();
			return "resolved";
		} catch (err) {
			if (err instanceof SessionLockError) return "SessionLockError";
			return (err as NodeJS.ErrnoException).code ?? String(err);
		}
	}

	// A writer that opens the journal emptied ("w") rewrites it: its open empties whatever file has the journal's name
	// by then, which a lock on the journal it found does not cover. Where the directory refuses the lock file, it takes
	// no lock on the journal and fails with the directory's error.
	it("takes no journal lock for a writer that empties the journal as it opens", async () => {
		const sessionPath = readOnlyJournal("original\n", false);
		const claims = countJournalClaims(sessionPath);
		const code = await outcomeCode(async () => {
			const writer = new FileSessionStorage().openWriter(sessionPath, { flags: "w" });
			await writer.close();
		});
		expect({ code, journalClaims: claims.count }).toEqual({ code: "EACCES", journalClaims: 0 });
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("original\n");
	});

	// The first entry after a resumed draft runs under a lock lent for the append (`withSessionFileLockSync` with
	// `inPlace`), which the close-time delete of a draft-only session also takes. Where the directory refuses the lock
	// file, the lent lock is on the journal, and the append inside borrows it.
	it("lends the journal's lock to an append inside an in-place lend", async () => {
		const sessionPath = readOnlyJournal("before\n", false);
		const storage = new FileSessionStorage();
		const claims = countJournalClaims(sessionPath);
		const writer = storage.withSessionFileLockSync(
			sessionPath,
			() => {
				const opened = storage.openWriter(sessionPath);
				opened.appendSync?.("after\n");
				return opened;
			},
			{ inPlace: true },
		);
		await writer.close();
		expect({ journalClaims: claims.count, body: fs.readFileSync(sessionPath, "utf8") }).toEqual({
			journalClaims: 1,
			body: "before\nafter\n",
		});
	});

	// A rewrite inside that lend does not borrow the journal's lock: the rename would leave a file the lock does not
	// cover. It takes a lock of its own, also when the directory takes new entries again, and then meets the journal's
	// lock, which the lend holds.
	it("lends the journal's lock to no rewrite inside the lend", async () => {
		const sessionPath = readOnlyJournal("before\n", false);
		const storage = new FileSessionStorage();
		const claims = countJournalClaims(sessionPath);
		let inner = "";
		let waitedMs = 0;
		storage.withSessionFileLockSync(
			sessionPath,
			() => {
				fs.chmodSync(tempDir, 0o755);
				inner = "resolved";
				const start = performance.now();
				try {
					storage.writeTextSync(sessionPath, "replacement\n");
				} catch (err) {
					inner = err instanceof SessionLockError ? "SessionLockError" : String(err);
				}
				waitedMs = performance.now() - start;
			},
			{ inPlace: true },
		);
		// The lend's own lock keeps the rewrite out until the lend returns, so the rewrite does not wait for it
		// (the bounded wait for another writer is 500 ms).
		expect({
			inner,
			journalClaims: claims.count,
			body: fs.readFileSync(sessionPath, "utf8"),
			waited: waitedMs < 250,
		}).toEqual({
			inner: "SessionLockError",
			journalClaims: 1,
			body: "before\n",
			waited: true,
		});
	});

	// A lend without `inPlace` takes no journal lock: the close-time delete of a draft-only session runs under one and
	// removes the journal, and a lock on a removed journal keeps no writer of a new one out. It fails with the
	// directory's error, also when the directory takes new entries again after the claim.
	it("takes no journal lock for the close-time delete", async () => {
		const sessionPath = readOnlyJournal("before\n", false);
		const claims = countJournalClaims(sessionPath, { after: () => fs.chmodSync(tempDir, 0o755) });
		const storage = new FileSessionStorage();
		const code = await outcomeCode(() => storage.deleteSessionWithArtifactsIf(sessionPath, () => true));
		expect({ code, journalClaims: claims.count, kept: fs.existsSync(sessionPath) }).toEqual({
			code: "EACCES",
			journalClaims: 0,
			kept: true,
		});
	});

	/**
	 * Runs `act` once, right after this writer's check that the journal it locked still has its name (the look at
	 * `sessionPath` that follows its claim of the journal's lock): the window between that check and the write.
	 */
	function afterJournalClaimCheck(sessionPath: string, act: () => void): { acted: number } {
		const state = { armed: false, acted: 0 };
		countJournalClaims(sessionPath, {
			after: () => {
				state.armed = true;
			},
		});
		const realLstatSync = fs.lstatSync;
		vi.spyOn(fs, "lstatSync").mockImplementation(((looked: fs.PathLike, ...rest: unknown[]) => {
			const seen = Reflect.apply(realLstatSync, fs, [looked, ...rest]);
			if (state.armed && looked === sessionPath) {
				state.armed = false;
				state.acted++;
				act();
			}
			return seen;
		}) as typeof fs.lstatSync);
		return state;
	}

	/** In the directory that takes new entries again, a writer on the lock file renames a new journal in. */
	function replaceJournal(sessionPath: string): void {
		fs.chmodSync(tempDir, 0o755);
		const replacement = path.join(tempDir, "replacement.jsonl");
		fs.writeFileSync(replacement, "replacement\n", { mode: 0o600 });
		fs.renameSync(replacement, sessionPath);
	}

	// Another file takes the journal's name after the check that follows the claim of its lock: the lock covers the
	// file it locked, not that one, so the title write writes nothing into it and fails.
	it("writes no title into another file that takes the journal's name under its lock", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
		const replaced = afterJournalClaimCheck(sessionPath, () => replaceJournal(sessionPath));
		const { code } = await titleUpdateOutcome(sessionPath).then(outcome => ({
			code: outcome.message.includes("another file took the journal's name") ? "replaced" : outcome.code,
		}));
		expect({ code, acted: replaced.acted, body: fs.readFileSync(sessionPath, "utf8") }).toEqual({
			code: "replaced",
			acted: 1,
			body: "replacement\n",
		});
	});

	// The same for an append: it opens no other file under the journal's lock, and appends nothing into it.
	it("appends nothing into another file that takes the journal's name under its lock", async () => {
		const sessionPath = readOnlyJournal("before\n", false);
		const writer = new FileSessionStorage().openWriter(sessionPath);
		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) throw new Error("File writer must expose appendSync");
		const replaced = afterJournalClaimCheck(sessionPath, () => replaceJournal(sessionPath));
		const code = await outcomeCode(() => appendSync("after\n"));
		await writer.close().catch(() => undefined);
		expect({ code, acted: replaced.acted, body: fs.readFileSync(sessionPath, "utf8") }).toEqual({
			code: "SessionLockError",
			acted: 1,
			body: "replacement\n",
		});
	});

	// The journal goes after that check (the directory takes new entries again, and it is deleted): a writer opened
	// under the journal's lock creates no journal in its place.
	it("opens no writer and creates no journal once the journal goes under its lock", async () => {
		const sessionPath = readOnlyJournal("before\n", false);
		const deleted = afterJournalClaimCheck(sessionPath, () => {
			fs.chmodSync(tempDir, 0o755);
			fs.unlinkSync(sessionPath);
		});
		const code = await outcomeCode(async () => {
			const writer = new FileSessionStorage().openWriter(sessionPath);
			await writer.close();
		});
		expect({ code, acted: deleted.acted, exists: fs.existsSync(sessionPath) }).toEqual({
			code: "ENOENT",
			acted: 1,
			exists: false,
		});
	});

	// The look at the file a writer opened under the journal's lock fails: the writer closes that descriptor, as no
	// write will use it, and the look's own error comes back.
	it("closes the descriptor a writer opened under the journal's lock when its look at it fails", async () => {
		const sessionPath = readOnlyJournal("before\n", false);
		const realOpenSync = fs.openSync;
		const realFstatSync = fs.fstatSync;
		let opened: number | undefined;
		vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
			const fd: number = Reflect.apply(realOpenSync, fs, [target, ...rest]);
			if (target === sessionPath && typeof rest[0] === "number" && opened === undefined) opened = fd;
			return fd;
		}) as typeof fs.openSync);
		let failed = 0;
		vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number, ...rest: unknown[]) => {
			if (fd === opened && failed === 0) {
				failed++;
				throw fsError("EIO", "fstat", sessionPath);
			}
			return Reflect.apply(realFstatSync, fs, [fd, ...rest]);
		}) as typeof fs.fstatSync);
		const code = await outcomeCode(async () => {
			const writer = new FileSessionStorage().openWriter(sessionPath);
			await writer.close();
		});
		vi.restoreAllMocks();
		if (opened === undefined) throw new Error("the writer opened no descriptor of the journal");
		const descriptor = opened;
		const closed = (() => {
			try {
				fs.fstatSync(descriptor);
				return false;
			} catch (err) {
				return (err as NodeJS.ErrnoException).code === "EBADF";
			}
		})();
		expect({ code, failed, closed }).toEqual({ code: "EIO", failed: 1, closed: true });
	});

	// A directory on the way to the journal names another directory only while the claim opens the journal: the lock
	// is then on the other directory's journal, though every look at the path, before the claim and after it, finds
	// this one. The claim counts only for the file its descriptor locked, so the next attempt locks this journal.
	it("keeps no lock that a directory on the way sent to another journal during the claim", () => {
		const real = path.join(tempDir, "real");
		const other = path.join(tempDir, "other");
		const link = path.join(tempDir, "link");
		const repoint = (to: string) => {
			const next = path.join(tempDir, "link.next");
			fs.symlinkSync(to, next);
			fs.renameSync(next, link);
		};
		for (const dir of [real, other]) {
			fs.mkdirSync(dir);
			fs.writeFileSync(path.join(dir, "session.jsonl"), "before\n", { mode: 0o600 });
			fs.chmodSync(dir, 0o555);
		}
		repoint(real);
		const sessionPath = path.join(link, "session.jsonl");
		try {
			const claims = countJournalClaims(sessionPath, {
				before: count => {
					if (count === 1) repoint(other);
				},
				after: count => {
					if (count === 1) repoint(real);
				},
			});
			const held = new FileSessionStorage().withSessionFileLockSync(
				sessionPath,
				() => ({
					journal: NativeFileLock.isHeld(path.join(real, "session.jsonl")),
					elsewhere: NativeFileLock.isHeld(path.join(other, "session.jsonl")),
				}),
				{ inPlace: true },
			);
			expect({ claims: claims.count, held }).toEqual({ claims: 2, held: { journal: true, elsewhere: false } });
		} finally {
			fs.chmodSync(real, 0o755);
			fs.chmodSync(other, 0o755);
		}
	});

	// The loss in a session: a draft-only session resumed in a read-only directory (its artifacts directory, which keeps
	// the draft, still takes writes) stores the first entry after its draft.
	it("stores the first entry after a resumed draft in a read-only directory", async () => {
		const first = SessionManager.create(tempDir, tempDir);
		first.appendModelChange("hai-proxy/anthropic--claude-4.6-opus");
		await first.saveDraft("resume me");
		const sessionPath = first.getSessionFile();
		await first.close();
		if (!sessionPath) throw new Error("the first session has no file");
		fs.chmodSync(tempDir, 0o555);
		const resumed = SessionManager.create(tempDir, tempDir);
		try {
			await resumed.setSessionFile(sessionPath);
			expect(await resumed.consumeDraft()).toBe("resume me");
			resumed.appendMessage({ role: "user", content: "after the draft", timestamp: 1 });
			expect(fs.readFileSync(sessionPath, "utf8")).toContain("after the draft");
		} finally {
			await resumed.close();
		}
	});

	// The lock file this writer saw goes with its holder, and the directory refuses a new one before this writer's
	// claim: the claim gives way, and the next attempt locks the journal.
	it("locks the journal when the gate file goes with its holder during the claim", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, true);
		const lockFile = lockFileOf(sessionPath);
		const realTryAcquire = NativeFileLock.tryAcquire.bind(NativeFileLock);
		let removed = 0;
		vi.spyOn(NativeFileLock, "tryAcquire").mockImplementation((target: string) => {
			if (target === lockFile && removed === 0) {
				removed++;
				fs.chmodSync(tempDir, 0o755);
				fs.unlinkSync(lockFile);
				fs.chmodSync(tempDir, 0o555);
			}
			return realTryAcquire(target);
		});
		const claims = countJournalClaims(sessionPath);
		await new FileSessionStorage().updateSessionTitle(sessionPath, after);
		expect({ removed, journalClaims: claims.count }).toEqual({ removed: 1, journalClaims: 1 });
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(after) + body);
	});

	// A check after the journal claim fails (the directory refuses this process a look, say): the claim lets go of the
	// journal's lock before the error leaves it, so the next writer is not kept out.
	it("lets go of the journal's lock when its check after the claim fails", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
		const failLook = failNextLookAt(lockFileOf(sessionPath));
		const claims = countJournalClaims(sessionPath, { after: () => failLook.arm() });
		const { code } = await titleUpdateOutcome(sessionPath);
		const next = NativeFileLock.tryAcquire(sessionPath);
		const free = next.acquired;
		next.release();
		expect({ code, journalClaims: claims.count, free }).toEqual({ code: "EACCES", journalClaims: 1, free: true });
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(before) + body);
	});

	// Only a regular file gets a journal lock, and a probe opens the path for reading, which waits for a writer of a
	// FIFO. So a writer on the lock file probes no journal path that names anything else.
	it("probes no journal lock where the journal's path names no regular file", () => {
		const sessionPath = path.join(tempDir, "session.jsonl");
		expect(Bun.spawnSync(["mkfifo", sessionPath]).exitCode).toBe(0);
		const probes: string[] = [];
		vi.spyOn(NativeFileLock, "isHeld").mockImplementation((target: string) => {
			probes.push(target);
			// Never opens the FIFO, which would wait for a writer.
			return false;
		});
		new FileSessionStorage().writeTextSync(sessionPath, "replacement\n");
		expect(probes.filter(probed => probed === sessionPath)).toEqual([]);
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("replacement\n");
	});

	/** Makes the first creation of the lock file of `sessionPath` fail with `code`, as a filesystem that refuses it. */
	function failLockFileCreation(sessionPath: string, code: string): void {
		const lockFile = lockFileOf(sessionPath);
		const realOpenSync = fs.openSync;
		let failed = false;
		vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
			if (!failed && target === lockFile && rest[0] === "a") {
				failed = true;
				throw fsError(code, "open", lockFile);
			}
			return Reflect.apply(realOpenSync, fs, [target, ...rest]);
		}) as typeof fs.openSync);
	}

	// A directory refuses a new entry with EACCES, and also with EPERM (a policy) or EROFS (a read-only mount).
	for (const code of ["EPERM", "EROFS"]) {
		it(`locks the journal where creating the gate file fails with ${code}`, async () => {
			const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
			failLockFileCreation(sessionPath, code);
			const claims = countJournalClaims(sessionPath);
			await new FileSessionStorage().updateSessionTitle(sessionPath, after);
			expect(claims.count).toBe(1);
			expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(after) + body);
		});
	}

	// Any other failure to create the lock file (a full disk, say) is not a directory that refuses new entries: the
	// write fails with it and claims no journal.
	it("refuses where creating the gate file fails with ENOSPC, without claiming the journal", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
		failLockFileCreation(sessionPath, "ENOSPC");
		const claims = countJournalClaims(sessionPath);
		const { code } = await titleUpdateOutcome(sessionPath);
		expect({ code, journalClaims: claims.count }).toEqual({ code: "ENOSPC", journalClaims: 0 });
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(before) + body);
	});

	// The journal claim's own open fails for a reason other than a missing journal (its mode changed after the check
	// that it is writable): the write fails with that error, which names the journal.
	it("fails with the journal's own error when the journal claim cannot open it", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
		const claims = countJournalClaims(sessionPath, { before: () => fs.chmodSync(sessionPath, 0o400) });
		const { code, message } = await titleUpdateOutcome(sessionPath);
		expect({ code, journalClaims: claims.count, namesJournal: message.endsWith(`'${sessionPath}'`) }).toEqual({
			code: "EACCES",
			journalClaims: 1,
			namesJournal: true,
		});
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(before) + body);
	});

	// A writer's open meets the journal gone between the writable check and the claim, and a directory that takes new
	// entries again: the journal claim gives way, and the next attempt claims the lock file there, which the open
	// writer keeps. The writer then appends as in any directory that takes new entries.
	it("claims the gate file on the next attempt when the journal goes before its claim", async () => {
		const sessionPath = readOnlyJournal("before\n", false);
		const deleted = deleteJournalAfterWritableCheck(sessionPath);
		const claims = countJournalClaims(sessionPath);
		const writer = new FileSessionStorage().openWriter(sessionPath);
		const gateFile = fs.existsSync(lockFileOf(sessionPath));
		try {
			await writer.append("after\n");
		} finally {
			await writer.close();
		}
		expect({ checked: deleted.checked, journalClaims: claims.count, gateFile }).toEqual({
			checked: 1,
			journalClaims: 1,
			gateFile: true,
		});
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("after\n");
	});
});
