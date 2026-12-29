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
import {
	IndexedSessionStorage,
	SessionAppendBatchRolledBackError,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	type JournalOutcome,
	JournalWrite,
	JournalWriteRefusedError,
} from "@oh-my-pi/pi-coding-agent/session/journal-publication";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorageWriter,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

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

	it("refuses an append whose path vanished, and writes nothing", async () => {
		await onFileJournal(({ file, writer }) => {
			fs.unlinkSync(file);

			const { outcome } = outcomeOf(write => writer.appendSync?.("orphan\n", { receipt: write }));

			expect(outcome.kind).toBe("refused");
			expect(outcome.error?.message).toContain("ENOENT");
			expect(fs.existsSync(file)).toBe(false);
		});
	});

	it("refuses an append whose path vanished after its bytes went down, and does not bring the path back", async () => {
		await onFileJournal(({ file, writer }) => {
			const writeSync = fs.writeSync;
			let unlinked = false;
			const spy = vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, data: unknown, ...rest: unknown[]) => {
				const n = Reflect.apply(writeSync, fs, [fd, data, ...rest]) as number;
				// The bytes are down; then the session file is deleted, so they are in a file no reader can reach.
				if (!unlinked && Buffer.isBuffer(data) && data.toString().includes("orphaned")) {
					fs.unlinkSync(file);
					unlinked = true;
				}
				return n;
			}) as typeof fs.writeSync);
			let outcome: JournalOutcome;
			try {
				outcome = outcomeOf(write => writer.appendSync?.('{"orphaned":true}\n', { receipt: write })).outcome;
			} finally {
				spy.mockRestore();
			}

			expect(unlinked).toBe(true);
			expect(outcome.kind).toBe("refused");
			expect(fs.existsSync(file)).toBe(false);
		});
	});

	it("refuses an append whose replaced path vanished before the reopen, and does not create the file", async () => {
		await onFileJournal(({ dir, file, writer }) => {
			// Another writer replaced the session file, so the writer must reopen the path; the path is deleted
			// just before that reopen.
			const replacement = dir.join("replacement.jsonl");
			fs.writeFileSync(replacement, '{"replaced":true}\n');
			fs.renameSync(replacement, file);
			const openSync = fs.openSync;
			let unlinked = false;
			const spy = vi.spyOn(fs, "openSync").mockImplementation(((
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
			let outcome: JournalOutcome;
			try {
				outcome = outcomeOf(write => writer.appendSync?.('{"late":true}\n', { receipt: write })).outcome;
			} finally {
				spy.mockRestore();
			}

			expect(unlinked).toBe(true);
			expect(outcome.kind).toBe("refused");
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

	it("leaves an append unresolved when the identity read after it fails", async () => {
		await onFileJournal(({ file, writer }) => {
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
			// The identity read is an open of the live path for reading; fail it once the bytes are down.
			const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((
				target: fs.PathLike,
				flags?: fs.OpenMode,
				...rest: unknown[]
			) => {
				if (written && target === file && flags === "r") throw new Error("EIO: i/o error, open");
				return Reflect.apply(openSync, fs, [target, flags, ...rest]) as number;
			}) as typeof fs.openSync);
			let outcome: JournalOutcome;
			try {
				outcome = outcomeOf(write => writer.appendSync?.('{"landed":true}\n', { receipt: write })).outcome;
			} finally {
				openSpy.mockRestore();
				writeSpy.mockRestore();
			}

			expect(outcome.kind).toBe("unresolved");
			// The bytes are in the file: calling this refused would be the fault the receipt exists to stop.
			expect(fs.readFileSync(file, "utf-8")).toContain("landed");
		});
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

	it("leaves a rewrite whose own body could not be produced unresolved, not refused", async () => {
		await onFileJournal(({ file, storage }) => {
			function* failing(): Generator<string> {
				yield '{"one":true}\n';
				throw new Error("the entry could not be serialized");
			}

			const { outcome, thrown } = outcomeOf(write => storage.writeLinesSync(file, failing(), { receipt: write }));

			// The store refused nothing: the caller's body failed.
			expect(outcome.kind).toBe("unresolved");
			expect(String(thrown)).toContain("could not be serialized");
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

	it("keeps a rewrite committed when the lock release after it fails", async () => {
		await onFileJournal(({ file, storage }) => {
			// The rename lands; removing the lockfile then fails. The body is published, so the kind stands.
			const unlinkSync = fs.unlinkSync;
			const spy = vi.spyOn(fs, "unlinkSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
				if (String(target).endsWith(".lock")) throw new Error("EPERM: operation not permitted, unlink");
				return Reflect.apply(unlinkSync, fs, [target, ...rest]) as void;
			}) as typeof fs.unlinkSync);
			let outcome: JournalOutcome;
			try {
				outcome = outcomeOf(write =>
					storage.writeTextSync(file, '{"published":true}\n', { receipt: write }),
				).outcome;
			} finally {
				spy.mockRestore();
			}

			expect(outcome.kind).toBe("committed");
			expect(fs.readFileSync(file, "utf-8")).toBe('{"published":true}\n');
		});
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
	readFull(path: string): Promise<SessionStorageFullRead | null> {
		const text = this.files.get(path);
		return Promise.resolve(text === undefined ? null : { text, title: undefined });
	}
	readSlices(): Promise<[string, string, undefined]> {
		return Promise.resolve(["", "", undefined]);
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

	it("settles result unresolved on a rolled-back batch, whose bytes the store does not account for", async () => {
		const { backend, storage, file } = await indexedJournal();
		backend.fail = new SessionAppendBatchRolledBackError(file, new Error("the batch was rolled back"));
		const writer = storage.openWriter(file);
		const write = new JournalWrite();

		const outcome = await settledOutcome(write, () => writer.append("rolled back\n", { receipt: write }));

		expect(outcome.kind).toBe("unresolved");
		await writer.close().catch(() => undefined);
	});

	it("settles result unresolved on any other failure of the publish", async () => {
		const { backend, storage, file } = await indexedJournal();
		backend.fail = new Error("the connection dropped");
		const writer = storage.openWriter(file);
		const write = new JournalWrite();

		const outcome = await settledOutcome(write, () => writer.append("lost\n", { receipt: write }));

		expect(outcome.kind).toBe("unresolved");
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

	it("settles a queued write unresolved when the store abandons it, and leaves view() unresolved", async () => {
		const settled = Promise.withResolvers<void>();
		const write = new JournalWrite();
		write.queued(settled.promise);

		write.abandoned(new Error("the writer closed"));

		expect(write.view()).toEqual({ kind: "unresolved" });
		expect(await within(write.result)).toEqual({
			kind: "unresolved",
			error: expect.objectContaining({ message: "the writer closed" }),
		});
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

		expect(write.view()).toEqual({ kind: "unresolved" });
		expect(await within(write.result)).toEqual({
			kind: "unresolved",
			error: expect.objectContaining({ message: "the writer closed" }),
		});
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
