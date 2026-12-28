/**
 * F2 live-steal repro (holds for HOLD finding 2 on 48642f8432).
 *
 * A live acquirer descheduled between lock create and holder record leaves
 * exactly this filesystem state: a contentless lock file older than the
 * orphan budget. Fixed code additionally holds a process-owned OS gate from
 * before create until after release, which the kernel reclaims even on
 * SIGKILL, and refuses the steal path while another holder owns it.
 *
 * This test takes the descheduled acquirer's place: it holds the OS gate,
 * plants the aged contentless lock, and publishes as a second writer. Broken
 * code cannot see the gate, so it steals the "orphan" and publishes around
 * the live holder. Fixed code fails closed at the gate before touching the
 * lockfile, and the holder's own publish lands cleanly once released.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock as NativeFileLock } from "@oh-my-pi/pi-natives";
import { FileSessionStorage, SessionLockError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { startNativeLockHolder } from "../helpers/native-lock-holder";

/** Mirrors the OS-gate sidecar derived in `#withPublishLock`. */
function osGatePath(lockPath: string): string {
	return `${lockPath}.os`;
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
		const lockPath = path.join(tempDir, ".session.jsonl.lock");
		// The descheduled holder owns the gate and left a contentless file
		// older than any live acquisition could be.
		const gate = NativeFileLock.tryAcquire(osGatePath(lockPath));
		expect(gate.acquired).toBe(true);
		try {
			fs.writeFileSync(lockPath, "");
			const aged = new Date(Date.now() - 60_000);
			fs.utimesSync(lockPath, aged, aged);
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
		// The holder resumes after its deschedule and publishes cleanly.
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
		// Appends no longer claim the lockfile, so the gate is the only thing
		// keeping them out of another process's check-then-rename. A holder
		// mid-publish must make the append fail closed rather than land in the
		// file its rename is about to replace.
		const gate = NativeFileLock.tryAcquire(osGatePath(path.join(tempDir, ".session.jsonl.lock")));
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

	// If this regresses, a session write that waits on the gate another omp process holds claims the
	// gate on every poll instead of probing it first.
	it.skipIf(process.platform !== "linux")(
		"waits on a gate another process holds by probing it, with one claim at the end of the wait",
		async () => {
			const storage = new FileSessionStorage();
			const sessionPath = path.join(tempDir, "session.jsonl");
			storage.writeTextSync(sessionPath, "original\n");
			const gatePath = osGatePath(path.join(tempDir, ".session.jsonl.lock"));
			const holder = await startNativeLockHolder(gatePath, path.join(tempDir, "holder-ready"));
			try {
				const claim = vi.spyOn(NativeFileLock, "tryAcquire");
				expect(() => storage.writeTextSync(sessionPath, "B-content\n")).toThrow(SessionLockError);
				expect(claim.mock.calls.filter(([claimed]) => claimed === gatePath)).toHaveLength(1);
			} finally {
				holder.kill();
				await holder.exited;
			}
			expect(fs.readFileSync(sessionPath, "utf8")).toBe("original\n");
		},
		10_000,
	);
});

// A directory that refuses new entries cannot take an absent gate file; the journal there carries the OS gate
// instead. A permission check means nothing to root. Windows gates with a named mutex, and Android, which has no
// lock probe, refuses the journal gate.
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

	function gateFileOf(sessionPath: string): string {
		return osGatePath(path.join(path.dirname(sessionPath), `.${path.basename(sessionPath)}.lock`));
	}

	/** A journal holding `content`, with or without its gate file, in a directory then made read-only. */
	function readOnlyJournal(content: string, withGateFile: boolean): string {
		const sessionPath = path.join(tempDir, "session.jsonl");
		fs.writeFileSync(sessionPath, content, { mode: 0o600 });
		if (withGateFile) fs.writeFileSync(gateFileOf(sessionPath), "", { mode: 0o600 });
		fs.chmodSync(tempDir, 0o555);
		expect(fs.existsSync(gateFileOf(sessionPath))).toBe(withGateFile);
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
			return (realOpenSync as (...args: unknown[]) => number)(target, ...rest);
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

	// A writer that took the journal's lock while the directory refused the gate file can still be writing when the
	// directory takes new entries again; a writer that then creates the gate file must wait for it.
	it("refuses a writer on a new gate file while another still holds the journal's lock", () => {
		const storage = new FileSessionStorage();
		const sessionPath = path.join(tempDir, "session.jsonl");
		fs.writeFileSync(sessionPath, "original\n", { mode: 0o600 });
		expect(fs.existsSync(gateFileOf(sessionPath))).toBe(false);
		const first = NativeFileLock.tryAcquire(sessionPath);
		expect(first.acquired).toBe(true);
		try {
			expect(() => storage.writeTextSync(sessionPath, "B-content\n")).toThrow(SessionLockError);
			expect(fs.existsSync(gateFileOf(sessionPath))).toBe(true);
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

	/** Counts this writer's claims of the journal's own lock; each claim still runs, after `onClaim`. */
	function countJournalClaims(sessionPath: string, onClaim?: (count: number) => void): { count: number } {
		const claims = { count: 0 };
		const realTryAcquireExisting = NativeFileLock.tryAcquireExisting.bind(NativeFileLock);
		vi.spyOn(NativeFileLock, "tryAcquireExisting").mockImplementation((target: string) => {
			if (target === sessionPath) {
				// Counted apart from the call: `onClaim?.(++count)` skips its argument when `onClaim` is absent.
				claims.count++;
				onClaim?.(claims.count);
			}
			return realTryAcquireExisting(target);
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

	// A gate file that exists but that this process cannot open is another writer's gate: a lock on the journal would
	// not exclude that writer. The claim fails with the gate file's own error and never claims the journal.
	it("refuses a gate file it cannot open, without claiming the journal", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, true);
		fs.chmodSync(gateFileOf(sessionPath), 0o000);
		const claims = countJournalClaims(sessionPath);
		const { code } = await titleUpdateOutcome(sessionPath);
		expect({ code, journalClaims: claims.count }).toEqual({ code: "EACCES", journalClaims: 0 });
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(before) + body);
	});

	// A journal this process may not write gets no journal claim either: the gate file's own error comes back, and
	// it names the gate file. A claim of the journal would fail with the journal's own EACCES.
	it("refuses beside a journal it may not write, without claiming the journal", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
		fs.chmodSync(sessionPath, 0o400);
		const claims = countJournalClaims(sessionPath);
		const { code, message } = await titleUpdateOutcome(sessionPath);
		expect({ code, message, journalClaims: claims.count }).toEqual({
			code: "EACCES",
			message: expect.stringContaining(path.basename(gateFileOf(sessionPath))),
			journalClaims: 0,
		});
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(before) + body);
	});

	// The gate file appears while this writer claims the journal (the directory takes new entries again, and another
	// writer made it): the journal claim gives way, and the write then runs under the gate file alone.
	it("gives way on the journal when the gate file appears during the journal claim", async () => {
		const sessionPath = readOnlyJournal(serializeTitleSlot(before) + body, false);
		const gatePath = gateFileOf(sessionPath);
		const claims = countJournalClaims(sessionPath, count => {
			if (count !== 1) return;
			fs.chmodSync(tempDir, 0o755);
			fs.writeFileSync(gatePath, "", { mode: 0o600 });
		});
		const realOpenSync = fs.openSync;
		const seen: Array<{ gateFree: boolean; journalFree: boolean }> = [];
		vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
			if (target === sessionPath && rest[0] === "r+") {
				// Which lock the title write holds: a competitor tries each one.
				const gate = NativeFileLock.tryAcquire(gatePath);
				const journal = NativeFileLock.tryAcquire(sessionPath);
				seen.push({ gateFree: gate.acquired, journalFree: journal.acquired });
				gate.release();
				journal.release();
			}
			return Reflect.apply(realOpenSync, fs, [target, ...rest]);
		}) as typeof fs.openSync);
		await new FileSessionStorage().updateSessionTitle(sessionPath, after);
		expect(claims.count).toBe(1);
		expect(seen).toEqual([{ gateFree: false, journalFree: true }]);
		expect(fs.readFileSync(sessionPath, "utf8")).toBe(serializeTitleSlot(after) + body);
	});

	// A writer's open meets the journal gone between the writable check and the claim, and a directory that takes new
	// entries again: the journal claim gives way, and the next attempt claims the gate file there. The writer then
	// opens as in any directory that takes new entries.
	it("claims the gate file on the next attempt when the journal goes before its claim", async () => {
		const sessionPath = readOnlyJournal("before\n", false);
		const deleted = deleteJournalAfterWritableCheck(sessionPath);
		const claims = countJournalClaims(sessionPath);
		const writer = new FileSessionStorage().openWriter(sessionPath);
		try {
			await writer.append("after\n");
		} finally {
			await writer.close();
		}
		const gateFile = fs.existsSync(gateFileOf(sessionPath));
		expect({ checked: deleted.checked, journalClaims: claims.count, gateFile }).toEqual({
			checked: 1,
			journalClaims: 1,
			gateFile: true,
		});
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("after\n");
	});
});
