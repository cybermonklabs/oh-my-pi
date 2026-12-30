/**
 * What each session store establishes about one journal write, through the write's receipt
 * ({@link JournalWrite}). `view()` answers at once, without waiting on anything: a caller that must decide now
 * (a turn held by a model-route cooldown, deciding whether its reply's drop reached the transcript) reads it
 * instead of flushing the store. `result` is the later settlement.
 *
 * The rule the rows hold every store to: "refused" needs proof that the write did not and cannot change the
 * live journal. A failure that may have left bytes in it, a failure of the body's producer, and a store that
 * reports nothing are all unresolved. "committed" needs the complete bytes in the journal the path names.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	isProvenRefusal,
	type JournalOutcome,
	JournalWriteRefusedError,
	proveRefusal,
	refusedAfter,
} from "@oh-my-pi/pi-coding-agent/session/journal-publication";
import { claimLease } from "@oh-my-pi/pi-coding-agent/session/lease-client";
import {
	FileSessionStorage,
	MemorySessionStorage,
	SessionFileMissingError,
	SessionLockError,
	SessionWriteConflictError,
	type SessionStorageWriter,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { checkReceiptAgreement, JournalWrite } from "../helpers/journal-write-receipts";

checkReceiptAgreement();

/** A session file holding one line, its store, and a writer open on it. */
function fileJournal(): { dir: TempDir; file: string; storage: FileSessionStorage; writer: SessionStorageWriter } {
	const dir = TempDir.createSync("@pi-journal-receipt-");
	const file = dir.join("session.jsonl");
	fs.writeFileSync(file, '{"first":true}\n');
	const storage = new FileSessionStorage();
	const writer = storage.openWriter(file);
	return { dir, file, storage, writer };
}

/** Run `body` against a fresh file journal, then close its writer and remove its directory. */
async function onFileJournal(
	body: (journal: {
		dir: TempDir;
		file: string;
		storage: FileSessionStorage;
		writer: SessionStorageWriter;
	}) => Promise<void> | void,
): Promise<void> {
	const journal = fileJournal();
	try {
		await body(journal);
	} finally {
		await journal.writer.close().catch(() => undefined);
		journal.dir.removeSync();
	}
}

/** The outcome `body`'s storage call established, with the error it threw, if it threw. */
function outcomeOf(body: (write: JournalWrite) => void): { outcome: JournalOutcome; thrown: unknown } {
	const write = new JournalWrite();
	let thrown: unknown;
	try {
		body(write);
	} catch (err) {
		thrown = err;
	}
	return { outcome: write.view(), thrown };
}

/** `settlement`, or "still pending" when it has not settled within two seconds. */
function within<T>(settlement: Promise<T>): Promise<T | "still pending"> {
	return Promise.race([settlement, Bun.sleep(2_000).then(() => "still pending" as const)]);
}

/** The settled outcome of `write` after `body` ran; `body` may leave the write queued. */
async function settledOutcome(write: JournalWrite, body: () => Promise<void> | void): Promise<JournalOutcome> {
	try {
		await body();
	} catch {
		// The rows read the receipt, not the throw.
	}
	const settled = await within(write.result);
	if (settled === "still pending") throw new Error("the write's result did not settle");
	return settled;
}

describe("a file append reports what it established", () => {
	it("marks a successful append committed before it returns, with the line in the journal", async () => {
		await onFileJournal(({ file, writer }) => {
			const write = new JournalWrite();

			writer.appendSync?.('{"second":true}\n', { receipt: write });

			expect(write.view().kind).toBe("committed");
			expect(fs.readFileSync(file, "utf-8")).toContain('{"second":true}');
		});
	});

	it("refuses an append to a closed writer", async () => {
		await onFileJournal(async ({ writer }) => {
			await writer.close();

			const { outcome, thrown } = outcomeOf(write => writer.appendSync?.("late\n", { receipt: write }));

			expect(outcome.kind).toBe("refused");
			expect(String(thrown)).toContain("Writer closed");
		});
	});

	it("refuses an append on a writer whose earlier failure is latched", async () => {
		await onFileJournal(({ writer }) => {
			const spy = vi.spyOn(fs, "writeSync").mockImplementation((() => {
				throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
			}) as typeof fs.writeSync);
			try {
				expect(outcomeOf(write => writer.appendSync?.("first\n", { receipt: write })).outcome.kind).toBe("refused");
			} finally {
				spy.mockRestore();
			}

			const { outcome } = outcomeOf(write => writer.appendSync?.("second\n", { receipt: write }));

			expect(outcome.kind).toBe("refused");
			expect(outcome.error?.message).toContain("ENOSPC");
		});
	});

	it("refuses an append whose path vanished, and writes nothing, not even to the deleted file", async () => {
		await onFileJournal(({ file, writer }) => {
			// A second name keeps the deleted file readable: bytes written through the writer's old descriptor
			// would land there, where no reader of the session looks.
			const before = fs.readFileSync(file, "utf-8");
			const kept = `${file}.kept`;
			fs.linkSync(file, kept);
			fs.unlinkSync(file);

			const { outcome, thrown } = outcomeOf(write => writer.appendSync?.("orphan\n", { receipt: write }));

			expect(outcome.kind).toBe("refused");
			// v19.9 names the vanished journal with its own error, which the caller answers by republishing it.
			expect(thrown).toBeInstanceOf(SessionFileMissingError);
			expect(outcome.error?.message).toContain("deleted while open");
			expect(fs.existsSync(file)).toBe(false);
			expect(fs.readFileSync(kept, "utf-8")).toBe(before);
		});
	});

	it("leaves an append unresolved when its path vanished after its bytes went down, and does not bring the path back", async () => {
		await onFileJournal(({ file, writer }) => {
			const writeSync = fs.writeSync;
			let unlinked = false;
			const spy = vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, data: unknown, ...rest: unknown[]) => {
				const n = Reflect.apply(writeSync, fs, [fd, data, ...rest]) as number;
				// The bytes are down; then a writer that takes no lease deletes the session file.
				if (!unlinked && Buffer.isBuffer(data) && data.toString().includes("orphaned")) {
					fs.unlinkSync(file);
					unlinked = true;
				}
				return n;
			}) as typeof fs.writeSync);
			let result: { outcome: JournalOutcome; thrown: unknown };
			try {
				result = outcomeOf(write => writer.appendSync?.('{"orphaned":true}\n', { receipt: write }));
			} finally {
				spy.mockRestore();
			}

			expect(unlinked).toBe(true);
			// v19.9 makes one attempt and returns: the line is in a file the path no longer names, which may have
			// been moved rather than deleted, so neither committed nor refused is proved.
			expect(result.thrown).toBeUndefined();
			expect(result.outcome.kind).toBe("unresolved");
			expect(fs.existsSync(file)).toBe(false);
		});
	});

	it("refuses a failed append whose partial bytes were rolled back", async () => {
		await onFileJournal(({ file, writer }) => {
			const before = fs.readFileSync(file, "utf-8");
			const writeSync = fs.writeSync;
			const spy = vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, data: unknown, ...rest: unknown[]) => {
				// Half the line lands, then the device fails: the writer truncates back to the original size.
				if (Buffer.isBuffer(data) && data.length > 2) {
					Reflect.apply(writeSync, fs, [fd, data.subarray(0, 2), ...rest]);
					throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
				}
				return Reflect.apply(writeSync, fs, [fd, data, ...rest]) as number;
			}) as typeof fs.writeSync);
			let outcome: JournalOutcome;
			try {
				outcome = outcomeOf(write => writer.appendSync?.('{"half":true}\n', { receipt: write })).outcome;
			} finally {
				spy.mockRestore();
			}

			expect(outcome.kind).toBe("refused");
			expect(fs.readFileSync(file, "utf-8")).toBe(before);
		});
	});

	it.each([
		["the rollback restores the live file, as refused", "restores", "refused"],
		["a copy holding its partial bytes replaced the live path, as unresolved", "copies", "unresolved"],
		["the path cannot be read after the rollback, as unresolved", "unreadable", "unresolved"],
	] as const)("reports a short append whose retry failed when %s", async (_what, mode, kind) => {
		await onFileJournal(({ dir, file, writer }) => {
			const before = fs.readFileSync(file, "utf-8");
			const line = '{"marker":true}\n';
			const writeSync = fs.writeSync;
			let lineWrites = 0;
			const spy = vi.spyOn(fs, "writeSync").mockImplementation(((
				fd: number,
				data: unknown,
				offset: number,
				...rest: unknown[]
			) => {
				if (!Buffer.isBuffer(data) || data.toString() !== line) {
					return Reflect.apply(writeSync, fs, [fd, data, offset, ...rest]) as number;
				}
				lineWrites++;
				// The rest of the line fails.
				if (offset !== 0)
					throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
				// Five bytes land; then another process copies the file, those bytes included, over the path.
				const written = Reflect.apply(writeSync, fs, [fd, data, 0, 5]) as number;
				if (mode === "copies") {
					const copy = dir.join("copy.jsonl");
					fs.copyFileSync(file, copy);
					fs.renameSync(copy, file);
				}
				return written;
			}) as typeof fs.writeSync);
			// The check after the rollback opens the path to read which file it names; that read fails.
			const openSync = fs.openSync;
			const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
				if (mode === "unreadable" && lineWrites === 2 && target === file) throw new Error("EIO: i/o error, open");
				return Reflect.apply(openSync, fs, [target, ...rest]) as number;
			}) as typeof fs.openSync);
			let outcome: JournalOutcome;
			let thrown: unknown;
			try {
				({ outcome, thrown } = outcomeOf(write => writer.appendSync?.(line, { receipt: write })));
			} finally {
				openSpy.mockRestore();
				spy.mockRestore();
			}

			expect(String(thrown)).toContain("ENOSPC");
			expect(lineWrites).toBe(2);
			expect(fs.readFileSync(file, "utf-8")).toBe(mode === "copies" ? before + line.slice(0, 5) : before);
			expect(outcome.kind).toBe(kind);
		});
	});

	it("leaves a failed append whose rollback also failed unresolved", async () => {
		await onFileJournal(({ writer }) => {
			const writeSync = fs.writeSync;
			const writeSpy = vi.spyOn(fs, "writeSync").mockImplementation(((
				fd: number,
				data: unknown,
				...rest: unknown[]
			) => {
				if (Buffer.isBuffer(data) && data.length > 2) {
					Reflect.apply(writeSync, fs, [fd, data.subarray(0, 2), ...rest]);
					throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
				}
				return Reflect.apply(writeSync, fs, [fd, data, ...rest]) as number;
			}) as typeof fs.writeSync);
			const truncateSpy = vi.spyOn(fs, "ftruncateSync").mockImplementation((() => {
				throw new Error("EIO: i/o error, ftruncate");
			}) as typeof fs.ftruncateSync);
			// The rollback's second way, a reopen of the path for writing, fails too.
			const openSync = fs.openSync;
			const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((
				target: fs.PathLike,
				flags?: fs.OpenMode,
				...rest: unknown[]
			) => {
				if (flags === "r+") throw new Error("EIO: i/o error, open");
				return Reflect.apply(openSync, fs, [target, flags, ...rest]) as number;
			}) as typeof fs.openSync);
			let outcome: JournalOutcome;
			try {
				outcome = outcomeOf(write => writer.appendSync?.('{"half":true}\n', { receipt: write })).outcome;
			} finally {
				openSpy.mockRestore();
				truncateSpy.mockRestore();
				writeSpy.mockRestore();
			}

			// The partial bytes are still in the journal, so the store proved no refusal.
			expect(outcome.kind).toBe("unresolved");
		});
	});

	it("refuses a later append with its own error when the failure the writer latched left an earlier append unresolved", async () => {
		await onFileJournal(({ writer }) => {
			const writeSync = fs.writeSync;
			const writeSpy = vi.spyOn(fs, "writeSync").mockImplementation(((
				fd: number,
				data: unknown,
				...rest: unknown[]
			) => {
				if (Buffer.isBuffer(data) && data.length > 2) {
					Reflect.apply(writeSync, fs, [fd, data.subarray(0, 2), ...rest]);
					throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
				}
				return Reflect.apply(writeSync, fs, [fd, data, ...rest]) as number;
			}) as typeof fs.writeSync);
			const truncateSpy = vi.spyOn(fs, "ftruncateSync").mockImplementation((() => {
				throw new Error("EIO: i/o error, ftruncate");
			}) as typeof fs.ftruncateSync);
			const openSync = fs.openSync;
			const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((
				target: fs.PathLike,
				flags?: fs.OpenMode,
				...rest: unknown[]
			) => {
				if (flags === "r+") throw new Error("EIO: i/o error, open");
				return Reflect.apply(openSync, fs, [target, flags, ...rest]) as number;
			}) as typeof fs.openSync);
			let first: { outcome: JournalOutcome; thrown: unknown };
			try {
				first = outcomeOf(write => writer.appendSync?.('{"half":true}\n', { receipt: write }));
			} finally {
				openSpy.mockRestore();
				truncateSpy.mockRestore();
				writeSpy.mockRestore();
			}

			const later = outcomeOf(write => writer.appendSync?.('{"later":true}\n', { receipt: write }));

			expect(first.outcome.kind).toBe("unresolved");
			expect(later.outcome.kind).toBe("refused");
			// The call still throws the failure the writer latched; the receipt's proof is an error of its own.
			expect(later.thrown).toBe(first.thrown);
			expect(later.outcome.error).not.toBe(first.thrown);
			expect(later.outcome.error?.cause).toBe(first.thrown);
			expect(isProvenRefusal(first.thrown)).toBe(false);
		});
	});

	it("leaves an append unresolved when the identity read after it fails", async () => {
		await onFileJournal(({ file, writer }) => {
			const statSync = fs.statSync;
			const openSync = fs.openSync;
			let written = false;
			const writeSync = fs.writeSync;
			const writeSpy = vi.spyOn(fs, "writeSync").mockImplementation(((
				fd: number,
				data: unknown,
				...rest: unknown[]
			) => {
				const n = Reflect.apply(writeSync, fs, [fd, data, ...rest]) as number;
				if (Buffer.isBuffer(data) && data.toString().includes("landed")) written = true;
				return n;
			}) as typeof fs.writeSync);
			// The identity read after the write opens the live path and reads that descriptor (a by-name stat compared
			// with what the writer's first check recorded is not proof for a receipt); fail every read of the path
			// once the bytes are down.
			const statSpy = vi.spyOn(fs, "statSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
				if (written && target === file) throw new Error("EIO: i/o error, stat");
				return Reflect.apply(statSync, fs, [target, ...rest]);
			}) as typeof fs.statSync);
			const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
				if (written && target === file) throw new Error("EIO: i/o error, open");
				return Reflect.apply(openSync, fs, [target, ...rest]) as number;
			}) as typeof fs.openSync);
			let outcome: JournalOutcome;
			try {
				outcome = outcomeOf(write => writer.appendSync?.('{"landed":true}\n', { receipt: write })).outcome;
			} finally {
				openSpy.mockRestore();
				statSpy.mockRestore();
				writeSpy.mockRestore();
			}

			expect(written).toBe(true);
			expect(outcome.kind).toBe("unresolved");
			// The bytes are in the file: calling this refused would be the fault the receipt exists to stop.
			expect(fs.readFileSync(file, "utf-8")).toContain("landed");
		});
	});

	it("leaves an append unresolved when another file was renamed over its path just before its line went down", async () => {
		await onFileJournal(({ dir, file, writer }) => {
			const marker = '{"marker":true}\n';
			const first = dir.join("first.jsonl");
			fs.writeFileSync(first, '{"firstReplacement":true}\n');
			const writeSync = fs.writeSync;
			let writes = 0;
			const spy = vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, data: unknown, ...rest: unknown[]) => {
				// A writer that takes no lease renames a file over the path just before the line goes down.
				if (Buffer.isBuffer(data) && data.toString() === marker) {
					writes++;
					if (writes === 1) fs.renameSync(first, file);
				}
				return Reflect.apply(writeSync, fs, [fd, data, ...rest]) as number;
			}) as typeof fs.writeSync);
			let result: { outcome: JournalOutcome; thrown: unknown };
			try {
				result = outcomeOf(write => writer.appendSync?.(marker, { receipt: write }));
			} finally {
				spy.mockRestore();
			}

			// v19.9 makes one attempt: the line is in the file the path named before, and the call returns.
			expect(writes).toBe(1);
			expect(result.thrown).toBeUndefined();
			expect(fs.readFileSync(file, "utf-8")).toBe('{"firstReplacement":true}\n');
			expect(result.outcome.kind).toBe("unresolved");
		});
	});

	it("leaves an append unresolved when a copy holding its line replaced its path after it wrote", async () => {
		await onFileJournal(({ file, writer }) => {
			const line = '{"copied":true}\n';
			const writeSync = fs.writeSync;
			let writes = 0;
			const spy = vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, data: unknown, ...rest: unknown[]) => {
				if (!Buffer.isBuffer(data) || data.toString() !== line) {
					return Reflect.apply(writeSync, fs, [fd, data, ...rest]) as number;
				}
				writes++;
				const n = Reflect.apply(writeSync, fs, [fd, data, ...rest]) as number;
				// The path is replaced by a copy of the file, which holds the line just written.
				fs.copyFileSync(file, `${file}.copy`);
				fs.renameSync(`${file}.copy`, file);
				return n;
			}) as typeof fs.writeSync);
			let result: { outcome: JournalOutcome; thrown: unknown };
			try {
				result = outcomeOf(write => writer.appendSync?.(line, { receipt: write }));
			} finally {
				spy.mockRestore();
			}

			expect(writes).toBe(1);
			expect(result.thrown).toBeUndefined();
			// The live journal holds the line, but only as a copy the store cannot tell from any other file: neither
			// committed nor refused is proved.
			expect(fs.readFileSync(file, "utf-8")).toBe(`{"first":true}\n${line}`);
			expect(result.outcome.kind).toBe("unresolved");
		});
	});

	it.each([
		["the writer's first identity reads saw a file swapped in and back between them", true],
		["nothing was swapped between the writer's first identity reads", false],
	] as const)(
		"leaves an append unresolved when another file took its path after the line went down, when %s",
		async (_what, split) => {
			await onFileJournal(({ dir, file, writer }) => {
				const before = fs.readFileSync(file, "utf-8");
				const line = '{"marker":true}\n';
				const held = dir.join("held.jsonl");
				const competitor = dir.join("competitor.jsonl");
				fs.writeFileSync(competitor, '{"other":true}\n');
				const statSync = fs.statSync;
				let swappedBetweenReads = false;
				// The writer's first check reads the path by name, then through a descriptor. Another process swaps its
				// file in for the by-name read only, and back before the descriptor read finds the held file there.
				const statSpy = vi.spyOn(fs, "statSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
					const options = rest[0] as fs.StatSyncOptions | undefined;
					if (!split || swappedBetweenReads || target !== file || !options?.bigint) {
						return Reflect.apply(statSync, fs, [target, ...rest]);
					}
					swappedBetweenReads = true;
					fs.renameSync(file, held);
					fs.renameSync(competitor, file);
					try {
						return Reflect.apply(statSync, fs, [target, ...rest]);
					} finally {
						fs.renameSync(file, competitor);
						fs.renameSync(held, file);
					}
				}) as typeof fs.statSync);
				const writeSync = fs.writeSync;
				let replaced = false;
				// Once the line is down, the other process moves the held file aside and its own file in, for good.
				const writeSpy = vi.spyOn(fs, "writeSync").mockImplementation(((
					fd: number,
					data: unknown,
					...rest: unknown[]
				) => {
					const written = Reflect.apply(writeSync, fs, [fd, data, ...rest]) as number;
					if (Buffer.isBuffer(data) && data.toString() === line) {
						fs.renameSync(file, held);
						fs.renameSync(competitor, file);
						replaced = true;
					}
					return written;
				}) as typeof fs.writeSync);
				let result: { outcome: JournalOutcome; thrown: unknown };
				try {
					result = outcomeOf(write => writer.appendSync?.(line, { receipt: write }));
				} finally {
					writeSpy.mockRestore();
					statSpy.mockRestore();
				}

				expect(swappedBetweenReads).toBe(split);
				expect(replaced).toBe(true);
				expect(result.thrown).toBeUndefined();
				// The line is in the held file; the path names the other process's file, which never held it.
				expect(fs.readFileSync(held, "utf-8")).toBe(before + line);
				expect(fs.readFileSync(file, "utf-8")).toBe('{"other":true}\n');
				expect(result.outcome.kind).toBe("unresolved");
			});
		},
	);

	it.each([
		["goes down", false],
		["fails", true],
	] as const)(
		"refuses an append whose replaced path vanished before the reopen, and whose line then %s, without creating the file",
		async (_what, fails) => {
			await onFileJournal(({ dir, file, writer }) => {
				const line = '{"late":true}\n';
				// Another writer replaced the session file, so the writer must reopen the path; the path is deleted
				// just before that reopen.
				const replacement = dir.join("replacement.jsonl");
				fs.writeFileSync(replacement, '{"replaced":true}\n');
				fs.renameSync(replacement, file);
				const openSync = fs.openSync;
				let unlinked = false;
				const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((
					target: fs.PathLike,
					flags?: fs.OpenMode,
					...rest: unknown[]
				) => {
					if (!unlinked && target === file && typeof flags === "number") {
						fs.unlinkSync(file);
						unlinked = true;
					}
					return Reflect.apply(openSync, fs, [target, flags, ...rest]) as number;
				}) as typeof fs.openSync);
				const writeSync = fs.writeSync;
				const writeSpy = vi.spyOn(fs, "writeSync").mockImplementation(((
					fd: number,
					data: unknown,
					...rest: unknown[]
				) => {
					if (fails && Buffer.isBuffer(data) && data.toString() === line) {
						throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
					}
					return Reflect.apply(writeSync, fs, [fd, data, ...rest]) as number;
				}) as typeof fs.writeSync);
				let result: { outcome: JournalOutcome; thrown: unknown };
				try {
					result = outcomeOf(write => writer.appendSync?.(line, { receipt: write }));
				} finally {
					writeSpy.mockRestore();
					openSpy.mockRestore();
				}

				expect(unlinked).toBe(true);
				// The reopen does not bring the path back, not even as the empty file a failed line would leave.
				expect(fs.existsSync(file)).toBe(false);
				// Only the journal is gone, so the caller republishes it and the writer stays usable.
				expect(result.thrown).toBeInstanceOf(SessionFileMissingError);
				expect(result.outcome.kind).toBe("refused");
			});
		},
	);

	it("refuses an append while another writer holds the publish lease, and writes nothing", () => {
		using dir = TempDir.createSync("@pi-journal-receipt-lease-");
		const file = dir.join("session.jsonl");
		fs.writeFileSync(file, '{"first":true}\n');
		const profile = dir.join("profile");
		const writer = new FileSessionStorage(profile).openWriter(file);
		// v19.9 serializes appends and rewrites through a shared publish lease; an exclusive holder denies it.
		const exclusive = claimLease(profile, `publish:${path.resolve(file)}`, { share: false });
		expect(exclusive).not.toBeNull();
		let result: { outcome: JournalOutcome; thrown: unknown };
		try {
			result = outcomeOf(write => writer.appendSync?.("blocked\n", { receipt: write }));
		} finally {
			exclusive?.release();
		}
		void writer.close().catch(() => undefined);

		expect(result.thrown).toBeInstanceOf(SessionLockError);
		expect(result.outcome.kind).toBe("refused");
		expect(fs.readFileSync(file, "utf-8")).toBe('{"first":true}\n');
	});

	it("settles result with the same outcome view() gives", async () => {
		await onFileJournal(async ({ writer }) => {
			const write = new JournalWrite();

			writer.appendSync?.("line\n", { receipt: write });

			expect(await within(write.result)).toEqual(write.view());
		});
	});

	it("reports the first outcome, and keeps it when a later write of the same receipt fails", async () => {
		await onFileJournal(({ writer }) => {
			const write = new JournalWrite();
			writer.appendSync?.("first\n", { receipt: write });
			expect(write.view().kind).toBe("committed");

			const spy = vi.spyOn(fs, "writeSync").mockImplementation((() => {
				throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
			}) as typeof fs.writeSync);
			try {
				expect(() => writer.appendSync?.("second\n", { receipt: write })).toThrow();
			} finally {
				spy.mockRestore();
			}

			expect(write.view().kind).toBe("committed");
		});
	});

	it("marks the outcome before the writer reports the failure to onError", async () => {
		const dir = TempDir.createSync("@pi-journal-receipt-order-");
		try {
			const file = dir.join("session.jsonl");
			fs.writeFileSync(file, "");
			const storage = new FileSessionStorage();
			const order: string[] = [];
			const writer = storage.openWriter(file, { onError: () => order.push("onError") });
			const write = new JournalWrite(() => order.push("outcome"));
			const spy = vi.spyOn(fs, "writeSync").mockImplementation((() => {
				throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
			}) as typeof fs.writeSync);
			try {
				expect(() => writer.appendSync?.("line\n", { receipt: write })).toThrow();
			} finally {
				spy.mockRestore();
			}
			await writer.close().catch(() => undefined);

			expect(order).toEqual(["outcome", "onError"]);
		} finally {
			dir.removeSync();
		}
	});
});

describe("a file whole rewrite reports what it established", () => {
	it("marks the rewrite committed, with the new body in the journal", async () => {
		await onFileJournal(({ file, storage }) => {
			const write = new JournalWrite();

			storage.writeTextSync(file, '{"rewritten":true}\n', { receipt: write });

			expect(write.view().kind).toBe("committed");
			expect(fs.readFileSync(file, "utf-8")).toBe('{"rewritten":true}\n');
		});
	});

	it.each([
		["stays the staged file", "committed", false],
		["is taken by another file right after the rename", "unresolved", true],
	] as const)("reports a rewrite whose target %s as %s", async (_what, kind, replaced) => {
		await onFileJournal(({ dir, file, storage }) => {
			const competitor = dir.join("competitor.jsonl");
			fs.writeFileSync(competitor, '{"other":true}\n');
			const rename = storage.renameSync.bind(storage);
			const spy = vi.spyOn(storage, "renameSync").mockImplementation(((src: string, dest: string) => {
				rename(src, dest);
				// Another process, outside this store's publish lock, renames its own file over the path.
				if (replaced && dest === file) fs.renameSync(competitor, file);
			}) as typeof storage.renameSync);
			let outcome: JournalOutcome;
			try {
				outcome = outcomeOf(write =>
					storage.writeTextSync(file, '{"rewritten":true}\n', { receipt: write }),
				).outcome;
			} finally {
				spy.mockRestore();
			}

			expect(fs.readFileSync(file, "utf-8")).toBe(replaced ? '{"other":true}\n' : '{"rewritten":true}\n');
			expect(outcome.kind).toBe(kind);
		});
	});

	it("refuses a rewrite whose staging failed, and leaves the journal as it was", async () => {
		await onFileJournal(({ file, storage }) => {
			const before = fs.readFileSync(file, "utf-8");
			const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((() => {
				throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
			}) as typeof fs.writeFileSync);
			let outcome: JournalOutcome;
			try {
				outcome = outcomeOf(write => storage.writeTextSync(file, "new\n", { receipt: write })).outcome;
			} finally {
				spy.mockRestore();
			}

			expect(outcome.kind).toBe("refused");
			expect(fs.readFileSync(file, "utf-8")).toBe(before);
		});
	});

	it("refuses a rewrite the size check denied", async () => {
		await onFileJournal(({ file, storage }) => {
			const before = fs.readFileSync(file, "utf-8");

			const { outcome } = outcomeOf(write =>
				storage.writeTextSync(file, "new\n", { expectedSize: 999, receipt: write }),
			);

			expect(outcome.kind).toBe("refused");
			expect(fs.readFileSync(file, "utf-8")).toBe(before);
		});
	});

	it("refuses a rewrite whose rename the filesystem denied, leaving the staged file in place", async () => {
		await onFileJournal(({ file, storage }) => {
			const before = fs.readFileSync(file, "utf-8");
			const spy = vi.spyOn(storage, "renameSync").mockImplementation((() => {
				throw Object.assign(new Error("EXDEV: cross-device link not permitted, rename"), { code: "EXDEV" });
			}) as typeof storage.renameSync);
			let outcome: JournalOutcome;
			try {
				outcome = outcomeOf(write => storage.writeTextSync(file, "new\n", { receipt: write })).outcome;
			} finally {
				spy.mockRestore();
			}

			expect(outcome.kind).toBe("refused");
			expect(fs.readFileSync(file, "utf-8")).toBe(before);
		});
	});

	it("refuses a rewrite while another writer holds the publish lease, and leaves the journal as it was", () => {
		using dir = TempDir.createSync("@pi-journal-receipt-lease-");
		const file = dir.join("session.jsonl");
		fs.writeFileSync(file, '{"first":true}\n');
		const profile = dir.join("profile");
		const storage = new FileSessionStorage(profile);
		// v19.9 takes the shared publish lease around the size check and the rename; an exclusive holder denies it.
		const exclusive = claimLease(profile, `publish:${path.resolve(file)}`, { share: false });
		expect(exclusive).not.toBeNull();
		let result: { outcome: JournalOutcome; thrown: unknown };
		try {
			result = outcomeOf(write => storage.writeTextSync(file, '{"blocked":true}\n', { receipt: write }));
		} finally {
			exclusive?.release();
		}

		expect(result.thrown).toBeInstanceOf(SessionLockError);
		expect(result.outcome.kind).toBe("refused");
		expect(fs.readFileSync(file, "utf-8")).toBe('{"first":true}\n');
		expect(fs.readdirSync(dir.path()).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});

	it("reports a rewrite that renamed the body in and then threw as committed, carrying the error", async () => {
		await onFileJournal(({ file, storage }) => {
			const renameSync = storage.renameSync.bind(storage);
			const spy = vi.spyOn(storage, "renameSync").mockImplementation(((src: fs.PathLike, dst: fs.PathLike) => {
				renameSync(src as string, dst as string);
				throw new Error("the rename wrapper threw after the rename");
			}) as typeof storage.renameSync);
			let outcome: JournalOutcome;
			try {
				outcome = outcomeOf(write =>
					storage.writeTextSync(file, '{"published":true}\n', { receipt: write }),
				).outcome;
			} finally {
				spy.mockRestore();
			}

			// The staged body is the live journal now: the caller must not be told its write was refused.
			expect(outcome.kind).toBe("committed");
			expect(outcome.error?.message).toContain("after the rename");
			expect(fs.readFileSync(file, "utf-8")).toBe('{"published":true}\n');
		});
	});

	it("reports a rewrite through a symlink that stays on its file as committed", () => {
		using dir = TempDir.createSync("@pi-journal-receipt-link-");
		const file = dir.join("session.jsonl");
		const first = dir.join("first.jsonl");
		fs.writeFileSync(first, '{"first":true}\n');
		fs.symlinkSync(first, file);
		const body = '{"rewritten":true}\n';

		const { outcome } = outcomeOf(write => new FileSessionStorage().writeLinesSync(file, [body], { receipt: write }));

		expect(outcome.kind).toBe("committed");
		expect(fs.readFileSync(first, "utf-8")).toBe(body);
	});

	it("leaves a rewrite unresolved when its symlink is re-pointed while the rename runs", () => {
		using dir = TempDir.createSync("@pi-journal-receipt-link-");
		const file = dir.join("session.jsonl");
		const first = dir.join("first.jsonl");
		const second = dir.join("second.jsonl");
		fs.writeFileSync(first, '{"first":true}\n');
		fs.writeFileSync(second, '{"second":true}\n');
		fs.symlinkSync(first, file);
		const storage = new FileSessionStorage();
		const renameSync = storage.renameSync.bind(storage);
		const spy = vi.spyOn(storage, "renameSync").mockImplementation(((src: string, dst: string) => {
			renameSync(src, dst);
			// The body is renamed over the file the link named; the link is then pointed at another file.
			if (src.endsWith(".tmp")) {
				const relink = dir.join("relink.jsonl");
				fs.symlinkSync(second, relink);
				fs.renameSync(relink, file);
			}
		}) as typeof storage.renameSync);
		let result: { outcome: JournalOutcome; thrown: unknown };
		try {
			result = outcomeOf(write => storage.writeTextSync(file, '{"rewritten":true}\n', { receipt: write }));
		} finally {
			spy.mockRestore();
		}

		expect(fs.readFileSync(first, "utf-8")).toBe('{"rewritten":true}\n');
		expect(fs.readFileSync(file, "utf-8")).toBe('{"second":true}\n');
		// v19.9 does not check the link again, so the call returns; the body is in a file the path no longer names.
		expect(result.thrown).toBeUndefined();
		expect(result.outcome.kind).toBe("unresolved");
	});

	it("leaves a rewrite unresolved when its rename put the body in, its symlink was re-pointed, and the rename threw", () => {
		using dir = TempDir.createSync("@pi-journal-receipt-link-");
		const file = dir.join("session.jsonl");
		const first = dir.join("first.jsonl");
		const second = dir.join("second.jsonl");
		fs.writeFileSync(first, '{"first":true}\n');
		fs.writeFileSync(second, '{"second":true}\n');
		fs.symlinkSync(first, file);
		const storage = new FileSessionStorage();
		const renameSync = storage.renameSync.bind(storage);
		const spy = vi.spyOn(storage, "renameSync").mockImplementation(((src: string, dst: string) => {
			renameSync(src, dst);
			// The body is renamed over the file the link named; the link is pointed elsewhere; then the rename throws.
			const relink = dir.join("relink.jsonl");
			fs.symlinkSync(second, relink);
			fs.renameSync(relink, file);
			throw new Error("the rename wrapper threw after the rename");
		}) as typeof storage.renameSync);
		let result: { outcome: JournalOutcome; thrown: unknown };
		try {
			result = outcomeOf(write => storage.writeTextSync(file, '{"rewritten":true}\n', { receipt: write }));
		} finally {
			spy.mockRestore();
		}

		// The body is in a file the session path no longer names: neither committed nor refused is proved.
		expect(fs.readFileSync(first, "utf-8")).toBe('{"rewritten":true}\n');
		expect(fs.readFileSync(file, "utf-8")).toBe('{"second":true}\n');
		expect(String(result.thrown)).toContain("after the rename");
		expect(result.outcome.kind).toBe("unresolved");
	});

	it.each([
		["moves the live file back", "refused"],
		["cannot move the live file back", "unresolved"],
	] as const)("reports an EPERM replacement whose publish fails and that %s as %s", async (what, kind) => {
		await onFileJournal(({ file, storage }) => {
			const before = fs.readFileSync(file, "utf-8");
			const renameSync = storage.renameSync.bind(storage);
			const steps: string[] = [];
			const denied = (code: string): Error => Object.assign(new Error(`${code}: rename denied`), { code });
			const spy = vi.spyOn(storage, "renameSync").mockImplementation(((src: string, dst: string) => {
				if (src.endsWith(".tmp")) {
					steps.push("publish");
					throw denied(steps.length === 1 ? "EPERM" : "EACCES");
				}
				if (src.endsWith(".bak")) {
					steps.push("move back");
					if (what === "cannot move the live file back") throw denied("EACCES");
				} else {
					steps.push("move aside");
				}
				renameSync(src, dst);
			}) as typeof storage.renameSync);
			let result: { outcome: JournalOutcome; thrown: unknown };
			try {
				result = outcomeOf(write => storage.writeTextSync(file, '{"new":true}\n', { receipt: write }));
			} finally {
				spy.mockRestore();
			}

			expect(steps).toEqual(["publish", "move aside", "publish", "move back"]);
			expect(result.thrown).toBeInstanceOf(Error);
			expect(result.outcome.kind).toBe(kind);
			if (kind === "refused") expect(fs.readFileSync(file, "utf-8")).toBe(before);
			else expect(fs.existsSync(file)).toBe(false);
		});
	});

	it("refuses an EPERM replacement whose move-aside failed, leaving the journal as it was", async () => {
		await onFileJournal(({ file, storage }) => {
			const before = fs.readFileSync(file, "utf-8");
			const denied = (code: string): Error => Object.assign(new Error(`${code}: rename denied`), { code });
			const spy = vi.spyOn(storage, "renameSync").mockImplementation(((src: string) => {
				throw denied(src.endsWith(".tmp") ? "EPERM" : "EACCES");
			}) as typeof storage.renameSync);
			let outcome: JournalOutcome;
			try {
				outcome = outcomeOf(write => storage.writeTextSync(file, '{"new":true}\n', { receipt: write })).outcome;
			} finally {
				spy.mockRestore();
			}

			expect(outcome.kind).toBe("refused");
			expect(fs.readFileSync(file, "utf-8")).toBe(before);
		});
	});

	it.each([
		["fails, leaving the live file aside, as unresolved", false, "unresolved"],
		["succeeds, putting the live file back, as refused", true, "refused"],
	] as const)(
		"reports an EPERM replacement whose move-aside landed before it threw, and whose move back %s",
		async (_what, movesBack, kind) => {
			await onFileJournal(({ file, storage }) => {
				const before = fs.readFileSync(file, "utf-8");
				const rename = storage.renameSync.bind(storage);
				const failure = (code: string): Error => Object.assign(new Error(`${code}: rename failed`), { code });
				let backup: string | undefined;
				const spy = vi.spyOn(storage, "renameSync").mockImplementation(((src: string, dest: string) => {
					if (src === file) {
						// The move aside lands, then reports a failure.
						rename(src, dest);
						backup = dest;
						throw failure("EIO");
					}
					if (movesBack && src === backup) return rename(src, dest);
					throw failure("EPERM");
				}) as typeof storage.renameSync);
				let outcome: JournalOutcome;
				let thrown: unknown;
				try {
					({ outcome, thrown } = outcomeOf(write =>
						storage.writeTextSync(file, '{"new":true}\n', { receipt: write }),
					));
				} finally {
					spy.mockRestore();
				}

				expect(String(thrown)).toContain("EPERM");
				if (backup === undefined) throw new Error("the move aside did not run");
				if (movesBack) {
					expect(fs.readFileSync(file, "utf-8")).toBe(before);
					expect(fs.existsSync(backup)).toBe(false);
				} else {
					expect(fs.existsSync(file)).toBe(false);
					expect(fs.readFileSync(backup, "utf-8")).toBe(before);
				}
				expect(outcome.kind).toBe(kind);
			});
		},
	);
});

describe("a memory store reports what it established", () => {
	it("marks an append committed", () => {
		const storage = new MemorySessionStorage();
		const file = "/sessions/memory.jsonl";
		storage.writeTextSync(file, "first\n");
		const writer = storage.openWriter(file);
		const appended = new JournalWrite();

		writer.appendSync?.("second\n", { receipt: appended });

		expect(appended.view().kind).toBe("committed");
	});

	it("refuses a whole write the size check denied", () => {
		const storage = new MemorySessionStorage();
		const file = "/sessions/memory.jsonl";
		storage.writeTextSync(file, "first\n");

		const { outcome } = outcomeOf(write =>
			storage.writeTextSync(file, "third\n", { expectedSize: 999, receipt: write }),
		);

		expect(outcome.kind).toBe("refused");
	});

	it("refuses an append to a closed writer, and writes nothing", async () => {
		const storage = new MemorySessionStorage();
		const file = "/sessions/memory.jsonl";
		storage.writeTextSync(file, "first\n");
		const writer = storage.openWriter(file);
		await writer.close();

		const { outcome, thrown } = outcomeOf(write => writer.appendSync?.("late\n", { receipt: write }));

		expect(thrown).toBeInstanceOf(Error);
		expect(outcome.kind).toBe("refused");
		expect(await storage.readText(file)).toBe("first\n");
	});

	it("leaves an append whose store update threw unresolved, and refuses the next one on the latched failure", () => {
		const storage = new MemorySessionStorage();
		const file = "/sessions/memory.jsonl";
		storage.writeTextSync(file, "first\n");
		const writer = storage.openWriter(file);
		const spy = vi.spyOn(storage, "appendSync").mockImplementation(() => {
			throw new Error("the entry could not be updated");
		});
		let failed: { outcome: JournalOutcome; thrown: unknown };
		try {
			failed = outcomeOf(write => writer.appendSync?.("lost\n", { receipt: write }));
		} finally {
			spy.mockRestore();
		}

		const next = outcomeOf(write => writer.appendSync?.("next\n", { receipt: write }));

		expect(String(failed.thrown)).toContain("could not be updated");
		expect(failed.outcome.kind).toBe("unresolved");
		expect(next.thrown).toBe(failed.thrown);
		expect(next.outcome.kind).toBe("refused");
		// The call throws the latched failure; the receipt's proof is an error of its own, caused by it.
		expect(next.outcome.error).not.toBe(failed.thrown);
		expect(next.outcome.error?.cause).toBe(failed.thrown);
	});
});

/**
 * The settled outcome of an asynchronous storage call that carries `write`, with what it threw: the caller ends
 * the call ({@link JournalWrite.settle}), then reads `result`, which a queued publish settles later.
 */
async function outcomeOfCall(
	body: (write: JournalWrite) => Promise<void>,
): Promise<{ outcome: JournalOutcome; thrown: unknown }> {
	const write = new JournalWrite();
	let thrown: unknown;
	try {
		await body(write);
	} catch (err) {
		thrown = err;
	}
	write.settle(thrown);
	const outcome = await within(write.result);
	if (outcome === "still pending") throw new Error("the write's result did not settle");
	return { outcome, thrown };
}

type AtomicKind = "file" | "memory" | "indexed";

/** A store of `kind` holding `first\n` at the returned path, and a read of that path's bytes. */
async function atomicJournal(kind: AtomicKind): Promise<{
	storage: FileSessionStorage | MemorySessionStorage | IndexedSessionStorage;
	file: string;
	read(): Promise<string>;
	dispose(): void;
}> {
	if (kind === "file") {
		const dir = TempDir.createSync("@pi-journal-receipt-atomic-");
		const file = dir.join("session.jsonl");
		fs.writeFileSync(file, "first\n");
		const storage = new FileSessionStorage();
		return { storage, file, read: () => storage.readText(file), dispose: () => dir.removeSync() };
	}
	if (kind === "memory") {
		const storage = new MemorySessionStorage();
		const file = "/sessions/atomic.jsonl";
		storage.writeTextSync(file, "first\n");
		return { storage, file, read: () => storage.readText(file), dispose: () => undefined };
	}
	const { backend, storage, file } = await indexedJournal();
	return { storage, file, read: async () => backend.files.get(file) ?? "", dispose: () => undefined };
}

describe("an atomic whole rewrite reports what it established", () => {
	it.each(["file", "memory", "indexed"] as const)(
		"marks a %s atomic rewrite committed, and refuses one the size check denied",
		async kind => {
			const journal = await atomicJournal(kind);
			try {
				const published = await outcomeOfCall(write =>
					journal.storage.writeTextAtomic(journal.file, "new\n", { receipt: write }),
				);
				expect(published.outcome).toEqual({ kind: "committed" });
				expect(await journal.read()).toBe("new\n");

				const denied = await outcomeOfCall(write =>
					journal.storage.writeTextAtomic(journal.file, "stale\n", { expectedSize: 999, receipt: write }),
				);
				expect(denied.thrown).toBeInstanceOf(Error);
				expect(denied.outcome.kind).toBe("refused");
				expect(await journal.read()).toBe("new\n");
			} finally {
				journal.dispose();
			}
		},
	);

	it.each(["file", "memory", "indexed"] as const)(
		"refuses a %s atomic rewrite its commit guard abandons, and publishes nothing",
		async kind => {
			const journal = await atomicJournal(kind);
			try {
				const { outcome, thrown } = await outcomeOfCall(write =>
					journal.storage.writeTextAtomic(journal.file, "new\n", { commitGuard: () => false, receipt: write }),
				);

				expect(thrown).toBeUndefined();
				expect(outcome.kind).toBe("refused");
				expect(await journal.read()).toBe("first\n");
			} finally {
				journal.dispose();
			}
		},
	);

	it.each([
		["after its turn came", 2],
		["as the backend publish starts", 3],
	] as const)("refuses an indexed atomic rewrite its commit guard abandons %s", async (_when, refusingCall) => {
		const { backend, storage, file } = await indexedJournal();
		let calls = 0;
		const commitGuard = (): boolean => ++calls < refusingCall;

		const { outcome, thrown } = await outcomeOfCall(write =>
			storage.writeTextAtomic(file, "new\n", { commitGuard, receipt: write }),
		);

		expect(calls).toBe(refusingCall);
		expect(thrown).toBeUndefined();
		expect(outcome.kind).toBe("refused");
		expect(backend.files.get(file)).toBe("first\n");
	});

	it("refuses a file atomic rewrite its commit guard abandons after the body staged, and drops the staged body", async () => {
		await onFileJournal(async ({ dir, file, storage }) => {
			let calls = 0;
			const { outcome, thrown } = await outcomeOfCall(write =>
				storage.writeTextAtomic(file, '{"new":true}\n', { commitGuard: () => ++calls < 2, receipt: write }),
			);

			expect(calls).toBe(2);
			expect(thrown).toBeUndefined();
			expect(outcome.kind).toBe("refused");
			expect(fs.readFileSync(file, "utf-8")).toBe('{"first":true}\n');
			expect(fs.readdirSync(dir.path()).filter(name => name.endsWith(".tmp"))).toEqual([]);
		});
	});

	it.each([
		["moves the live file back", "refused"],
		["cannot move the live file back", "unresolved"],
	] as const)(
		"reports a file atomic rewrite its commit guard abandons at the EPERM fallback, and that %s, as %s",
		async (what, kind) => {
			await onFileJournal(async ({ file, storage }) => {
				const renameSync = storage.renameSync.bind(storage);
				const spy = vi.spyOn(storage, "renameSync").mockImplementation(((src: string, dst: string) => {
					if (src.endsWith(".tmp")) throw Object.assign(new Error("EPERM: rename denied"), { code: "EPERM" });
					if (src.endsWith(".bak") && what === "cannot move the live file back") {
						throw Object.assign(new Error("EACCES: rename denied"), { code: "EACCES" });
					}
					renameSync(src, dst);
				}) as typeof storage.renameSync);
				// v19.9 checks the guard before staging and again before the lock; it refuses at the third check,
				// once the live file is moved aside.
				let calls = 0;
				let result: { outcome: JournalOutcome; thrown: unknown };
				try {
					result = await outcomeOfCall(write =>
						storage.writeTextAtomic(file, '{"new":true}\n', { commitGuard: () => ++calls < 3, receipt: write }),
					);
				} finally {
					spy.mockRestore();
				}

				expect(calls).toBe(3);
				expect(result.thrown).toBeUndefined();
				expect(result.outcome.kind).toBe(kind);
				if (kind === "refused") expect(fs.readFileSync(file, "utf-8")).toBe('{"first":true}\n');
				else expect(fs.existsSync(file)).toBe(false);
			});
		},
	);

	it("refuses a file atomic rewrite of a missing file that its commit guard abandons at the EPERM fallback", async () => {
		await onFileJournal(async ({ dir, storage }) => {
			const file = dir.join("missing.jsonl");
			const renameSync = storage.renameSync.bind(storage);
			const spy = vi.spyOn(storage, "renameSync").mockImplementation(((src: string, dst: string) => {
				if (src.endsWith(".tmp")) throw Object.assign(new Error("EPERM: rename denied"), { code: "EPERM" });
				renameSync(src, dst);
			}) as typeof storage.renameSync);
			let calls = 0;
			let result: { outcome: JournalOutcome; thrown: unknown };
			try {
				result = await outcomeOfCall(write =>
					storage.writeTextAtomic(file, '{"new":true}\n', { commitGuard: () => ++calls < 3, receipt: write }),
				);
			} finally {
				spy.mockRestore();
			}

			// Nothing was there to move aside, and the staged body was dropped: the path is as it was, missing.
			expect(calls).toBe(3);
			expect(result.outcome.kind).toBe("refused");
			expect(fs.existsSync(file)).toBe(false);
		});
	});

	it("refuses a file atomic rewrite whose staging failed, and leaves the journal as it was", async () => {
		await onFileJournal(async ({ file, storage }) => {
			const spy = vi
				.spyOn(fs.promises, "writeFile")
				.mockImplementation((() =>
					Promise.reject(
						Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }),
					)) as typeof fs.promises.writeFile);
			let outcome: JournalOutcome;
			try {
				outcome = (await outcomeOfCall(write => storage.writeTextAtomic(file, "new\n", { receipt: write })))
					.outcome;
			} finally {
				spy.mockRestore();
			}

			expect(outcome.kind).toBe("refused");
			expect(fs.readFileSync(file, "utf-8")).toBe('{"first":true}\n');
		});
	});

	it("refuses a file atomic rewrite whose rename the filesystem denied, leaving the staged file in place", async () => {
		await onFileJournal(async ({ file, storage }) => {
			const spy = vi.spyOn(storage, "renameSync").mockImplementation((() => {
				throw Object.assign(new Error("EXDEV: cross-device link not permitted, rename"), { code: "EXDEV" });
			}) as typeof storage.renameSync);
			let result: { outcome: JournalOutcome; thrown: unknown };
			try {
				result = await outcomeOfCall(write => storage.writeTextAtomic(file, "new\n", { receipt: write }));
			} finally {
				spy.mockRestore();
			}

			expect(String(result.thrown)).toContain("EXDEV");
			expect(result.outcome.kind).toBe("refused");
			expect(fs.readFileSync(file, "utf-8")).toBe('{"first":true}\n');
		});
	});

	it("refuses a file atomic rewrite whose directory cannot be made", async () => {
		await onFileJournal(async ({ file, storage }) => {
			// The directory the rewrite needs is a file.
			const { outcome, thrown } = await outcomeOfCall(write =>
				storage.writeTextAtomic(`${file}/nested.jsonl`, "new\n", { receipt: write }),
			);

			expect(thrown).toBeInstanceOf(Error);
			expect(outcome.kind).toBe("refused");
		});
	});

	it.each([
		["an unproven failure", "unresolved", () => new Error("the acknowledgement was lost")],
		["a JournalWriteRefusedError", "refused", () => new JournalWriteRefusedError("the acknowledgement was lost")],
		[
			"a conflict a store marked as proof of refusal",
			"refused",
			() => proveRefusal(new SessionWriteConflictError("the acknowledgement was lost", 1, 2)),
		],
	] as const)(
		"reports an indexed atomic rewrite whose publish failed with %s by that failure, as %s, though the backend holds the same bytes",
		async (_what, kind, failure) => {
			const { backend, storage, file } = await indexedJournal();
			// The backend holds the body, then reports a failure, as a competitor that wrote the same bytes would look.
			const writeFull = backend.writeFull.bind(backend);
			const error = failure();
			backend.writeFull = async (path: string, content: string): Promise<void> => {
				await writeFull(path, content);
				throw error;
			};

			const { outcome, thrown } = await outcomeOfCall(write =>
				storage.writeTextAtomic(file, "new\n", { receipt: write }),
			);

			// The call counts the stored bytes as landed; the receipt keeps the publish's own evidence, since the
			// bytes may be a competitor's: never committed from them, and refused when the failure proves it.
			expect(thrown).toBeUndefined();
			expect(backend.files.get(file)).toBe("new\n");
			expect(outcome).toEqual({ kind, error });
		},
	);

	it("refuses an indexed atomic rewrite whose turn came after an earlier write on the path failed", async () => {
		const { backend, storage, file } = await indexedJournal();
		const writer = storage.openWriter(file);
		backend.fail = new Error("the connection dropped");
		const failed = writer.append("lost\n").catch(err => err);

		const { outcome, thrown } = await outcomeOfCall(write =>
			storage.writeTextAtomic(file, "new\n", { receipt: write }),
		);

		expect(await failed).toBe(backend.fail);
		expect(thrown).toBe(backend.fail);
		expect(outcome.kind).toBe("refused");
		expect(backend.files.get(file)).toBe("first\n");
		await writer.close().catch(() => undefined);
	});

	it.each([
		["a JournalWriteRefusedError", "refused", () => new JournalWriteRefusedError("the backend refused the body")],
		["an unproven failure", "unresolved", () => new Error("the connection dropped")],
	] as const)(
		"settles an indexed atomic rewrite whose publish failed with %s, and whose body the backend lacks, as %s",
		async (_what, kind, failure) => {
			const { backend, storage, file } = await indexedJournal();
			const error = failure();
			backend.fail = error;

			const { outcome, thrown } = await outcomeOfCall(write =>
				storage.writeTextAtomic(file, "new\n", { receipt: write }),
			);

			expect(thrown).toBe(error);
			expect(outcome).toEqual({ kind, error });
			expect(backend.files.get(file)).toBe("first\n");
		},
	);

	it.each(["writeTextAtomic", "writeTextSync"] as const)(
		"leaves an indexed %s unresolved when the backend returns without confirming it stored the body",
		async method => {
			const { backend, storage, file } = await indexedJournal();
			// A conditional backend write that changed nothing and then found the expected size returns this way.
			backend.writeFull = async (
				_path: string,
				_content: string,
				_mtimeMs?: number,
				_title?: unknown,
				_expectedSize?: number | null,
				unconfirmed?: () => void,
			): Promise<void> => {
				unconfirmed?.();
			};

			const { outcome, thrown } = await outcomeOfCall(async write => {
				if (method === "writeTextAtomic") await storage.writeTextAtomic(file, "new\n", { receipt: write });
				else storage.writeTextSync(file, "new\n", { receipt: write });
			});

			expect(thrown).toBeUndefined();
			expect(backend.files.get(file)).toBe("first\n");
			expect(outcome).toMatchObject({
				kind: "unresolved",
				error: expect.objectContaining({ message: expect.stringContaining("without confirming") }),
			});
		},
	);
});

/** An in-memory indexed backend whose publishes wait for `hold` and can be made to refuse or fail. */
class HeldBackend implements SessionStorageBackend {
	hold: Promise<void> | undefined;
	fail: Error | undefined;
	readonly files = new Map<string, string>();

	init(): Promise<void> {
		return Promise.resolve();
	}
	loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		return Promise.resolve([]);
	}
	readFull(path: string): Promise<string | null> {
		return Promise.resolve(this.files.get(path) ?? null);
	}
	readSlices(): Promise<[string, string]> {
		return Promise.resolve(["", ""]);
	}
	async #gate(): Promise<void> {
		if (this.hold) await this.hold;
		if (this.fail) throw this.fail;
	}
	async writeFull(path: string, content: string): Promise<void> {
		await this.#gate();
		this.files.set(path, content);
	}
	async append(path: string, line: string): Promise<void> {
		await this.#gate();
		this.files.set(path, (this.files.get(path) ?? "") + line);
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

async function indexedJournal(): Promise<{ backend: HeldBackend; storage: IndexedSessionStorage; file: string }> {
	const backend = new HeldBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const file = "/sessions/indexed.jsonl";
	await storage.writeTextAtomic(file, "first\n");
	return { backend, storage, file };
}

describe("an indexed store reports what it established", () => {
	it("answers unresolved at once while its path queue holds the publish, without waiting", async () => {
		const { backend, storage, file } = await indexedJournal();
		const held = Promise.withResolvers<void>();
		backend.hold = held.promise;
		const writer = storage.openWriter(file);
		const write = new JournalWrite();

		writer.appendSync?.("queued\n", { receipt: write });

		// No await between the call and the read: this is what a held turn does.
		expect(write.view().kind).toBe("unresolved");
		backend.hold = undefined;
		held.resolve();
		expect(await within(write.result)).toEqual({ kind: "committed" });
		await writer.close();
	});

	it("settles result committed once the backend acknowledges the publish", async () => {
		const { backend, storage, file } = await indexedJournal();
		const writer = storage.openWriter(file);
		const write = new JournalWrite();

		writer.appendSync?.("landed\n", { receipt: write });

		expect(await within(write.result)).toEqual({ kind: "committed" });
		// view() takes the settlement too, with no await of its own.
		expect(write.view()).toEqual({ kind: "committed" });
		expect(backend.files.get(file)).toBe("first\nlanded\n");
		await writer.close();
	});

	it("settles a whole rewrite committed once the backend stores it", async () => {
		const { backend, storage, file } = await indexedJournal();
		const write = new JournalWrite();

		storage.writeTextSync(file, "rewritten\n", { receipt: write });

		expect(write.view().kind).toBe("unresolved");
		expect(await within(write.result)).toEqual({ kind: "committed" });
		expect(backend.files.get(file)).toBe("rewritten\n");
	});

	it("refuses an append to a closed writer", async () => {
		const { storage, file } = await indexedJournal();
		const writer = storage.openWriter(file);
		await writer.close();

		const { outcome } = outcomeOf(write => writer.appendSync?.("late\n", { receipt: write }));

		expect(outcome.kind).toBe("refused");
	});

	it("settles result refused when the backend proves it refused the write", async () => {
		const { backend, storage, file } = await indexedJournal();
		backend.fail = new JournalWriteRefusedError("the store refused this write");
		const writer = storage.openWriter(file);
		const write = new JournalWrite();

		const outcome = await settledOutcome(write, () => writer.append("refused\n", { receipt: write }));

		expect(outcome.kind).toBe("refused");
		await writer.close().catch(() => undefined);
	});

	it("refuses a line the queue skipped after an earlier line failed, though its call fails with that line's error", async () => {
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const failure = new Error("the acknowledgement was lost after the predecessor's bytes landed");
		class LosingBackend extends HeldBackend {
			readonly sent: string[] = [];
			override async append(path: string, line: string): Promise<void> {
				this.sent.push(line);
				if (line !== "predecessor\n") return super.append(path, line);
				entered.resolve();
				await held.promise;
				this.files.set(path, (this.files.get(path) ?? "") + line);
				throw failure;
			}
		}
		const backend = new LosingBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const file = "/sessions/indexed.jsonl";
		await storage.writeTextAtomic(file, "first\n");
		const writer = storage.openWriter(file);
		const first = new JournalWrite();
		const second = new JournalWrite();

		const firstCall = writer.append("predecessor\n", { receipt: first }).catch(err => err);
		await entered.promise;
		const secondCall = writer.append("successor\n", { receipt: second }).catch(err => err);
		held.resolve();

		expect(await firstCall).toBe(failure);
		expect(await secondCall).toBe(failure);
		expect(backend.sent).toEqual(["predecessor\n"]);
		expect((await within(first.result)) as JournalOutcome).toMatchObject({ kind: "unresolved" });
		expect((await within(second.result)) as JournalOutcome).toMatchObject({
			kind: "refused",
			error: expect.objectContaining({ cause: failure }),
		});
		await writer.close().catch(() => undefined);
	});

	it("refuses a line whose writer failed before its publish ran, though a rewrite between them landed", async () => {
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const failure = new Error("the connection dropped during the first line");
		class FailingFirstLine extends HeldBackend {
			readonly sent: string[] = [];
			override async append(path: string, line: string): Promise<void> {
				this.sent.push(line);
				if (line !== "first line\n") return super.append(path, line);
				entered.resolve();
				await held.promise;
				throw failure;
			}
		}
		const backend = new FailingFirstLine();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const file = "/sessions/indexed.jsonl";
		await storage.writeTextAtomic(file, "first\n");
		const writer = storage.openWriter(file);
		const second = new JournalWrite();

		const firstCall = writer.append("first line\n").catch(err => err);
		await entered.promise;
		// A whole rewrite runs after the failed line whatever it did, so the next line's publish does not inherit
		// that failure from the queue: only its writer's own failure stops it.
		storage.writeTextSync(file, "rewritten\n");
		const secondCall = writer.append("second line\n", { receipt: second }).catch(err => err);
		held.resolve();

		expect(await firstCall).toBe(failure);
		expect(await secondCall).toBe(failure);
		expect(backend.files.get(file)).toBe("rewritten\n");
		expect(backend.sent).toEqual(["first line\n"]);
		expect((await within(second.result)) as JournalOutcome).toMatchObject({ kind: "refused" });
		await writer.close().catch(() => undefined);
	});

	it.each([
		["after the append returned", false],
		["from the write's own onOutcome", true],
	] as const)(
		"abandons a held write when its writer closes %s, and keeps it unresolved after it lands",
		async (_when, reentrant) => {
			const { backend, storage, file } = await indexedJournal();
			const held = Promise.withResolvers<void>();
			backend.hold = held.promise;
			const writer = storage.openWriter(file);
			let closing: Promise<void> | undefined;
			const write = new JournalWrite(() => {
				if (reentrant) closing = writer.close();
			});

			writer.appendSync?.("held\n", { receipt: write });
			if (!reentrant) closing = writer.close();
			if (!closing) throw new Error("expected the close to have started");
			const beforeRelease = await within(write.result);
			// The close waits for the issued append, from onOutcome as after the call: still pending while it is held,
			// once every step it can take without the backend has run (all of them before the event loop's next turn).
			const nextTurn = Promise.withResolvers<"pending">();
			setImmediate(() => nextTurn.resolve("pending"));
			const whileHeld = await Promise.race([closing.then(() => "closed" as const), nextTurn.promise]);
			backend.hold = undefined;
			held.resolve();
			await closing;

			expect(whileHeld).toBe("pending");
			expect(writer.isOpen()).toBe(false);
			// No drain: the close itself returned only once the append landed.
			expect(backend.files.get(file)).toBe("first\nheld\n");
			const abandoned = {
				kind: "unresolved",
				error: expect.objectContaining({ message: expect.stringContaining("closed before its write settled") }),
			} as const;
			expect(beforeRelease).toEqual(abandoned);
			expect(await within(write.result)).toEqual(abandoned);
			expect(write.view()).toEqual(abandoned);
		},
	);

	it("settles result unresolved on any other failure of the publish", async () => {
		const { backend, storage, file } = await indexedJournal();
		backend.fail = new Error("the connection dropped");
		const writer = storage.openWriter(file);
		const write = new JournalWrite();

		const outcome = await settledOutcome(write, () => writer.append("lost\n", { receipt: write }));

		expect(outcome.kind).toBe("unresolved");
		await writer.close().catch(() => undefined);
	});

	it("refuses a later line with its own error when the failure the writer latched left an earlier line unresolved", async () => {
		const { backend, storage, file } = await indexedJournal();
		const failure = new Error("the connection dropped");
		backend.fail = failure;
		const writer = storage.openWriter(file);
		const first = new JournalWrite();
		const firstOutcome = await settledOutcome(first, () => writer.append("lost\n", { receipt: first }));
		backend.fail = undefined;

		const later = outcomeOf(write => writer.appendSync?.("later\n", { receipt: write }));

		expect(firstOutcome.kind).toBe("unresolved");
		expect(firstOutcome.error).toBe(failure);
		expect(later.outcome.kind).toBe("refused");
		expect(later.outcome.error).not.toBe(failure);
		expect(later.outcome.error?.cause).toBe(failure);
		expect(isProvenRefusal(failure)).toBe(false);
		await writer.close().catch(() => undefined);
	});

	it("refuses a whole rewrite the size check denied", async () => {
		const { storage, file } = await indexedJournal();

		const { outcome } = outcomeOf(write =>
			storage.writeTextSync(file, "body\n", { expectedSize: 999, receipt: write }),
		);

		expect(outcome.kind).toBe("refused");
	});

	it("settles result when the writer closes while the publish is still held", async () => {
		const { backend, storage, file } = await indexedJournal();
		const held = Promise.withResolvers<void>();
		backend.hold = held.promise;
		const writer = storage.openWriter(file);
		const write = new JournalWrite();
		writer.appendSync?.("never settles\n", { receipt: write });
		expect(write.view().kind).toBe("unresolved");

		const closing = writer.close().catch(() => undefined);
		const outcome = await within(write.result);

		expect(outcome).toEqual({
			kind: "unresolved",
			error: expect.objectContaining({ message: expect.stringContaining("closed before its write settled") }),
		});
		held.resolve();
		await closing;
	});

	it("closes from onOutcome without waiting on a promise the observer returns", async () => {
		const { backend, storage, file } = await indexedJournal();
		const writer = storage.openWriter(file);
		let closing: Promise<void> | undefined;
		const observer = (): Promise<void> => {
			closing = writer.close();
			// A promise that never settles: the store must not wait on it.
			return new Promise<void>(() => {});
		};
		const write = new JournalWrite(observer as unknown as (outcome: JournalOutcome) => void);

		writer.appendSync?.("line\n", { receipt: write });
		if (!closing) throw new Error("expected onOutcome to have started the close");

		expect(await within(closing.then(() => "closed" as const))).toBe("closed");
		expect(writer.isOpen()).toBe(false);
		expect(backend.files.get(file)).toBe("first\nline\n");
	});
});

describe("a store that reports nothing", () => {
	it("leaves the write unresolved, carrying what the call threw", async () => {
		const write = new JournalWrite();
		const legacy = {
			appendSync(_line: string): void {
				throw new Error("the legacy store failed");
			},
		};

		let thrown: unknown;
		try {
			legacy.appendSync("line\n");
		} catch (err) {
			thrown = err;
		}
		const outcome = write.settle(thrown);

		expect(outcome.kind).toBe("unresolved");
		expect(outcome.error?.message).toBe("the legacy store failed");
		expect(await within(write.result)).toEqual(outcome);
	});

	it("leaves a call that returned without a mark unresolved", async () => {
		const write = new JournalWrite();

		const outcome = write.settle();

		expect(outcome).toEqual({ kind: "unresolved" });
		expect(await within(write.result)).toEqual({ kind: "unresolved" });
	});

	it("refuses a call that threw an error proving its refusal, as a queued rejection with it would", async () => {
		const write = new JournalWrite();
		const proof = proveRefusal(new SessionWriteConflictError("/sessions/s.jsonl", 1, 2));

		const outcome = write.settle(proof);

		expect(outcome).toEqual({ kind: "refused", error: proof });
		expect(await within(write.result)).toEqual(outcome);
	});

	it("marks a refusal after a latched failure with a fresh error, leaving the latched one unproven", () => {
		const latched = new Error("ENOSPC: no space left on device, write");

		const later = refusedAfter(latched);

		expect(later).toBeInstanceOf(JournalWriteRefusedError);
		expect(later.cause).toBe(latched);
		expect(isProvenRefusal(later)).toBe(true);
		expect(isProvenRefusal(latched)).toBe(false);
	});
});

describe("the receipt itself", () => {
	it("keeps the first mark and ignores the later ones", async () => {
		const write = new JournalWrite();

		write.refused(new Error("first"));
		write.committed();
		write.abandoned(new Error("later"));

		expect(write.view()).toEqual({ kind: "refused", error: expect.objectContaining({ message: "first" }) });
		expect(await within(write.result)).toEqual(write.view());
	});

	it("reports the first outcome to onOutcome once, synchronously", () => {
		const seen: JournalOutcome[] = [];
		const write = new JournalWrite(outcome => seen.push(outcome));

		write.committed();
		write.refused(new Error("later"));

		expect(seen).toEqual([{ kind: "committed" }]);
	});

	it("settles a queued write unresolved when the store abandons it, in view() and result alike", async () => {
		const settled = Promise.withResolvers<void>();
		const write = new JournalWrite();
		write.queued(settled.promise);

		write.abandoned(new Error("the writer closed"));

		const abandoned = {
			kind: "unresolved",
			error: expect.objectContaining({ message: "the writer closed" }),
		} as const;
		expect(write.view()).toEqual(abandoned);
		expect(await within(write.result)).toEqual(abandoned);
		settled.resolve();
	});

	it.each([
		["lands", "lands"],
		["is refused", "refused"],
	] as const)("keeps an abandoned queued write unresolved when its publish later %s", async (_what, settles) => {
		const settled = Promise.withResolvers<void>();
		const seen: JournalOutcome[] = [];
		const write = new JournalWrite(outcome => seen.push(outcome));
		write.queued(settled.promise);
		write.abandoned(new Error("the writer closed"));

		if (settles === "lands") settled.resolve();
		else settled.reject(new JournalWriteRefusedError("the backend refused the write"));
		// The control: the publish has settled, so its handler has run, before the receipt is read.
		await settled.promise.catch(() => undefined);
		await Promise.resolve();

		const abandoned = {
			kind: "unresolved",
			error: expect.objectContaining({ message: "the writer closed" }),
		} as const;
		expect(write.view()).toEqual(abandoned);
		expect(await within(write.result)).toEqual(abandoned);
		expect(seen).toEqual([{ kind: "unresolved" }]);
	});

	it.each([
		["fulfils", "committed"],
		["rejects with an error a store marked as proof of refusal", "refused"],
		["rejects with a JournalWriteRefusedError", "refused"],
		["rejects with an unmarked error of the same type", "unresolved"],
	] as const)("moves view() to the queued publish's outcome once it %s", async (how, kind) => {
		const settled = Promise.withResolvers<void>();
		const seen: JournalOutcome[] = [];
		const write = new JournalWrite(outcome => seen.push(outcome));
		write.queued(settled.promise);
		expect(write.view()).toEqual({ kind: "unresolved" });

		if (how === "fulfils") {
			settled.resolve();
		} else if (how === "rejects with a JournalWriteRefusedError") {
			settled.reject(new JournalWriteRefusedError("refused"));
		} else if (how === "rejects with an unmarked error of the same type") {
			settled.reject(new SessionWriteConflictError("/sessions/s.jsonl", 1, 2));
		} else {
			settled.reject(proveRefusal(new SessionWriteConflictError("/sessions/s.jsonl", 1, 2)));
		}
		const result = await within(write.result);
		if (result === "still pending") throw new Error("the write's result did not settle");

		expect(result).toMatchObject({ kind });
		expect(write.view()).toEqual(result);
		// onOutcome heard the first outcome only, when the write was queued.
		expect(seen).toEqual([{ kind: "unresolved" }]);
	});

	it("keeps a queued write's settled outcome when the store abandons it afterwards, and runs onOutcome no more", async () => {
		const settled = Promise.withResolvers<void>();
		const seen: JournalOutcome[] = [];
		const write = new JournalWrite(outcome => seen.push(outcome));
		write.queued(settled.promise);
		settled.resolve();
		expect(await within(write.result)).toEqual({ kind: "committed" });

		write.abandoned(new Error("the writer closed after the write landed"));

		expect(write.view()).toEqual({ kind: "committed" });
		expect(await within(write.result)).toEqual({ kind: "committed" });
		expect(seen).toEqual([{ kind: "unresolved" }]);
	});

	it("keeps a write abandoned before any mark unresolved when a store marks it later", async () => {
		const write = new JournalWrite();
		write.abandoned(new Error("the writer closed"));

		write.committed();
		write.refused(new Error("later"));

		const abandoned = {
			kind: "unresolved",
			error: expect.objectContaining({ message: "the writer closed" }),
		} as const;
		expect(write.view()).toEqual(abandoned);
		expect(await within(write.result)).toEqual(abandoned);
	});
});

describe("an onOutcome that throws is logged, and changes nothing else", () => {
	const OBSERVER_WARNING = "A journal write's outcome observer threw";

	/** A write whose onOutcome records what it heard, then throws. */
	function throwingWrite(): { write: JournalWrite; heard: JournalOutcome[] } {
		const heard: JournalOutcome[] = [];
		const write = new JournalWrite(outcome => {
			heard.push(outcome);
			throw new Error("the observer failed");
		});
		return { write, heard };
	}

	/** Run `call` with `logger.warn` captured; what it threw, and the warnings the observer's throw logged. */
	function observed(call: () => void): { thrown: unknown; warnings: unknown[] } {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		let thrown: unknown;
		try {
			call();
		} catch (err) {
			thrown = err;
		}
		const warnings = warn.mock.calls
			.filter(([message]) => message === OBSERVER_WARNING)
			.map(([, context]) => context);
		warn.mockRestore();
		return { thrown, warnings };
	}

	it.each([
		["committed", (write: JournalWrite): void => write.committed()],
		["refused", (write: JournalWrite): void => write.refused(new JournalWriteRefusedError("refused"))],
		["unresolved", (write: JournalWrite): void => void write.settle(new Error("lost"))],
	] as const)("keeps a write marked %s at once", async (kind, mark) => {
		const { write, heard } = throwingWrite();

		const { thrown, warnings } = observed(() => mark(write));

		expect(thrown).toBeUndefined();
		expect(write.view().kind).toBe(kind);
		expect(await within(write.result)).toEqual(write.view());
		expect(heard).toEqual([write.view()]);
		expect(warnings).toEqual([{ outcome: kind, error: "the observer failed" }]);
	});

	it.each([
		["fulfils", "committed"],
		["rejects with a proven refusal", "refused"],
		["rejects with an unproven error", "unresolved"],
	] as const)("settles a queued write whose publish %s as %s", async (how, kind) => {
		const publish = Promise.withResolvers<void>();
		const { write, heard } = throwingWrite();

		const { thrown, warnings } = observed(() => write.queued(publish.promise));

		expect(thrown).toBeUndefined();
		expect(write.view()).toEqual({ kind: "unresolved" });
		if (how === "fulfils") publish.resolve();
		else if (how === "rejects with a proven refusal") publish.reject(new JournalWriteRefusedError("refused"));
		else publish.reject(new Error("lost"));
		expect(await within(write.result)).toMatchObject({ kind });
		expect(write.view().kind).toBe(kind);
		expect(heard).toEqual([{ kind: "unresolved" }]);
		expect(warnings).toEqual([{ outcome: "unresolved", error: "the observer failed" }]);
	});

	it("lets a file append go on: the line lands, the call returns, and the receipt reads committed", async () => {
		await onFileJournal(({ file, writer }) => {
			const { write } = throwingWrite();

			const { thrown, warnings } = observed(() => writer.appendSync?.('{"second":true}\n', { receipt: write }));

			expect(thrown).toBeUndefined();
			expect(write.view().kind).toBe("committed");
			expect(fs.readFileSync(file, "utf-8")).toContain('{"second":true}');
			expect(warnings).toHaveLength(1);
		});
	});

	it("lets a refused append throw its own error, not the observer's", async () => {
		await onFileJournal(async ({ writer }) => {
			await writer.close();
			const { write } = throwingWrite();

			const { thrown, warnings } = observed(() => writer.appendSync?.("late\n", { receipt: write }));

			expect(String(thrown)).toContain("Writer closed");
			expect(write.view().kind).toBe("refused");
			expect(warnings).toHaveLength(1);
		});
	});

	it("lets an indexed append queue and land, settling committed", async () => {
		const { backend, storage, file } = await indexedJournal();
		const writer = storage.openWriter(file);
		const { write } = throwingWrite();

		const { thrown, warnings } = observed(() => writer.appendSync?.("queued\n", { receipt: write }));

		expect(thrown).toBeUndefined();
		expect(await within(write.result)).toEqual({ kind: "committed" });
		expect(backend.files.get(file)).toBe("first\nqueued\n");
		expect(warnings).toHaveLength(1);
		await writer.close();
	});
});
