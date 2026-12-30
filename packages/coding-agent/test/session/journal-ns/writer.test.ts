import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	acquireOfflineMigration,
	acquirePreparedBinding,
	admitBackupRecovery,
	appendOwned,
	type BackupCandidate,
	bindWriter,
	createStage,
	type FamilyRef,
	type FileIdentity,
	handOverWriter,
	initializeExistingDirectory,
	isRefusal,
	JournalNsUsageError,
	moveOwnedNoReplace,
	type NsRefusal,
	type OfflineMigration,
	prepareWriterBinding,
	probeLiveEntries,
	proofOfBytes,
	type PublishReceipt,
	publishAbsent,
	recordBackupRecovery,
	recoverPublishReceipt,
	registerFirstInstallation,
	releaseStage,
	releaseWriter,
	replaceOwned,
	resolveBinding,
	resolveDirectory,
	resolveFamily,
	snapshot,
	snapshotReadOnly,
	tryWithGates,
	type Unknown,
	updateTitleOwned,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import {
	bodyOf,
	type DecisionBody,
	type DecisionRecord,
	readDecision,
	writeDecision,
} from "../../../src/session/journal-ns/decision-record";
import * as domainModule from "../../../src/session/journal-ns/domain";
import { domainUnderGate } from "../../../src/session/journal-ns/gates";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { NS_DIR, nsPath } from "../../../src/session/journal-ns/names";
import { defaultJournalNsNative } from "../../../src/session/journal-ns/native";
import { stagePathOf } from "../../../src/session/journal-ns/stage";
import { serializeTitleSlot } from "../../../src/session/session-title-slot";
import {
	countGateLocks,
	decisionRecordOf,
	mutableFamily,
	publishJournal,
	replacePublished,
	reserved,
	runNsChildSync,
	sealedStage,
	sessionHeader,
	spawnNsChild,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";

function message(n: number): string {
	return `${JSON.stringify({ type: "message", n })}\n`;
}

function bytes(text: string): Uint8Array {
	return Buffer.from(text);
}

function proofOf(text: string) {
	return proofOfBytes(bytes(text));
}

function identityOf(file: string): FileIdentity {
	const found = defaultJournalNsNative.identity(file, false);
	if (!found) throw new Error(`${file} is absent`);
	return { volume: found.volume, fileId: found.fileId };
}

function ok<T extends object>(value: T | NsRefusal | Unknown): T {
	if (isRefusal(value) || ("kind" in value && value.kind === "unknown")) {
		throw new Error(`refused: ${JSON.stringify(value)}`);
	}
	return value as T;
}

/** The reason of a `changed` refusal; anything else fails the row. */
function changedReason(value: unknown): string {
	if (!isRefusal(value) || value.kind !== "changed") throw new Error(`not changed: ${JSON.stringify(value)}`);
	return value.reason;
}

/** A title slot line (256 bytes) holding `title`. */
function titleSlot(title: string): string {
	return serializeTitleSlot({ title, source: "user", updatedAt: new Date(0).toISOString() });
}

/** How a refused record write fails: its rename, its flush after the rename, or its rename and the read back. */
type RecordFault = "rename" | "flush" | "unread";

/** Fail the next positioned read (`fs.read`, which every proof streams through) with EIO, until `restore()`. */
function failNextRead(): { faults(): number; restore(): void } {
	const realRead = fs.read;
	let faults = 0;
	const spy = spyOn(fs, "read").mockImplementation(((...args: unknown[]) => {
		const callback = args[args.length - 1] as (error: Error | null, bytesRead: number) => void;
		if (faults === 0) {
			faults++;
			queueMicrotask(() => callback(Object.assign(new Error("the fixture's read failed"), { code: "EIO" }), 0));
			return;
		}
		return Reflect.apply(realRead, fs, args);
	}) as unknown as typeof fs.read);
	return { faults: () => faults, restore: () => spy.mockRestore() };
}

describe("journal-ns writers", () => {
	let scratch: TmpDomain;
	let never: string;
	const cleanups: (() => void)[] = [];

	beforeEach(() => {
		scratch = tmpDomain();
		// A file no row creates: a child that holds on it stays until the row kills it.
		never = path.join(scratch.root, "never");
	});

	afterEach(() => {
		__setJournalNsHooksForTests(undefined);
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		scratch.remove();
	});

	/** A live journal `name` with `text` (by default its header and one message) and its session ID. */
	function live(name: string, text?: (id: string) => string) {
		const sessionId = randomUUID();
		const file = path.join(scratch.dir, name);
		const initial = text ? text(sessionId) : sessionHeader(sessionId) + message(1);
		publishJournal(file, sessionId, initial);
		return { sessionId, file, initial, family: mutableFamily(file) };
	}

	/** `bindWriter` holding the session ID's reservation until the row ends. */
	async function bound(
		file: string,
		sessionId: string,
		mode: "owner" | "maintenance" = "owner",
	): Promise<WriterBinding> {
		const reservation = reserved(sessionId);
		cleanups.push(() => reservation.release());
		const writer = ok(await bindWriter({ path: file, sessionId, reservation, mode }));
		cleanups.push(() => releaseWriter(writer));
		return writer;
	}

	/** A child process that binds `file` as owner of `sessionId`, then runs `then`. */
	function childBinding(file: string, sessionId: string, then: string): string {
		return `
const reservation = reserveOrStop(${JSON.stringify(sessionId)});
const writer = await ns.bindWriter({ path: ${JSON.stringify(file)}, sessionId: ${JSON.stringify(sessionId)}, reservation, mode: "owner" });
if (ns.isRefusal(writer)) { say({ refused: writer }); process.exit(0); }
${then}`;
	}

	/** A hook body in a child: report `what`, then hold until the row kills the child. */
	function stopAt(what: string): string {
		return `() => { say(${JSON.stringify(what)}); holdUntilFile(${JSON.stringify(never)}); }`;
	}

	function recordOf(file: string): DecisionRecord {
		return decisionRecordOf(path.dirname(file), path.basename(file)).record;
	}

	function recordText(file: string): string {
		return fs.readFileSync(decisionRecordOf(path.dirname(file), path.basename(file)).file, "utf8");
	}

	/** Replace `family`'s decision record body under its directory's gate (a state another flow leaves). */
	function rewriteRecord(family: FamilyRef, change: (record: DecisionRecord) => DecisionBody): void {
		const dir = resolveDirectory(family.dir, "mutate");
		if (isRefusal(dir)) throw new Error(JSON.stringify(dir));
		const written = tryWithGates([dir], gates => {
			const domain = domainUnderGate(gates, family);
			const slot = domain.slots.get(family.slotKey)!;
			const record = readDecision(domain, slot);
			if (isRefusal(record)) return record;
			return writeDecision(domain, slot, record, change(record), randomUUID());
		});
		if (isRefusal(written)) throw new Error(JSON.stringify(written));
	}

	describe("binding", () => {
		it("bindWriter needs the ID reservation and the slot lease", async () => {
			const { file, sessionId, family } = live("needs.jsonl");
			const released = reserved(sessionId);
			released.release();
			expect(await bindWriter({ path: file, sessionId, reservation: released, mode: "owner" })).toMatchObject({
				kind: "changed",
				reason: `the reservation for ${sessionId} is not held`,
			});
			const holder = spawnNsChild(`
const fam = ns.resolveFamily(${JSON.stringify(file)}, "mutate");
const lease = ns.tryWithGates([fam], gates => nsSlots.acquireSlotLease(gates, fam));
say(ns.isRefusal(lease) ? lease : "held");
await waitLine();
lease.release();`);
			const reservation = reserved(sessionId);
			try {
				expect(await holder.next()).toBe("held");
				expect(await bindWriter({ path: file, sessionId, reservation, mode: "owner" })).toEqual({
					kind: "busy",
					path: family.path,
				});
			} finally {
				holder.send("done");
				expect(await holder.finish()).toBe(0);
			}
			// Control: with the lease free and the reservation held, it binds.
			const writer = ok(await bindWriter({ path: file, sessionId, reservation, mode: "owner" }));
			expect(writer).toMatchObject({ state: "writable", mode: "owner", receipt: { sessionId } });
			releaseWriter(writer);
			reservation.release();
		});

		it("bindWriter verifies the header session ID and the installed proof", async () => {
			const { file, sessionId, initial } = live("verifies.jsonl");
			const other = randomUUID();
			const reservation = reserved(other);
			try {
				expect(await bindWriter({ path: file, sessionId: other, reservation, mode: "owner" })).toMatchObject({
					kind: "changed",
					reason: `the journal is session ${sessionId}, not ${other}`,
				});
			} finally {
				reservation.release();
			}
			const writer = await bound(file, sessionId);
			expect(writer.receipt.version).toEqual(proofOf(initial));
		});

		it("a journal published with bind owner is writable and its writer appends at once", () => {
			const sessionId = randomUUID();
			const family = mutableFamily(path.join(scratch.dir, "at-once.jsonl"));
			const reservation = reserved(sessionId);
			const sealed = sealedStage(family, sessionHeader(sessionId));
			try {
				const receipt = ok(
					tryWithGates([family], gates =>
						publishAbsent(gates, family, sealed, {
							kind: "journal",
							sessionId,
							reservation,
							reason: "create",
							bind: "owner",
						}),
					),
				);
				const writer = receipt.writer!;
				// A sealed stage is 0o400; the bound journal is owner-writable.
				expect(fs.statSync(family.path).mode & 0o600).toBe(0o600);
				ok(appendOwned(writer, bytes(message(1))));
				expect(fs.readFileSync(family.path, "utf8")).toBe(sessionHeader(sessionId) + message(1));
				expect(writer.receipt.version).toEqual(proofOf(sessionHeader(sessionId) + message(1)));
				releaseWriter(writer);
			} finally {
				releaseStage(sealed);
				reservation.release();
			}
		});

		it("a same-inode rewrite refuses bind", async () => {
			const { file, sessionId } = live("rewrite.jsonl");
			const identity = identityOf(file);
			const before = recordText(file);
			fs.chmodSync(file, 0o600);
			fs.writeFileSync(file, sessionHeader(sessionId) + message(7) + message(8));
			expect(identityOf(file)).toEqual(identity);
			const reservation = reserved(sessionId);
			cleanups.push(() => reservation.release());
			expect(await bindWriter({ path: file, sessionId, reservation, mode: "owner" })).toMatchObject({
				kind: "needs-recovery",
			});
			expect(recordText(file)).toBe(before);
		});

		it("a raw append refuses bind and appendOwned", async () => {
			const { file, sessionId, initial } = live("raw-append.jsonl");
			const writer = await bound(file, sessionId);
			fs.appendFileSync(file, message(2));
			const before = recordText(file);
			expect(appendOwned(writer, bytes(message(3)))).toMatchObject({ kind: "needs-recovery" });
			expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2));
			expect(recordText(file)).toBe(before);
			releaseWriter(writer);
			const reservation = reserved(sessionId);
			cleanups.push(() => reservation.release());
			expect(await bindWriter({ path: file, sessionId, reservation, mode: "owner" })).toMatchObject({
				kind: "needs-recovery",
			});
			expect(recordText(file)).toBe(before);
		});

		it("a same-length in-place edit refuses the next bind", async () => {
			const { file, sessionId, initial } = live("in-place.jsonl");
			const writer = await bound(file, sessionId);
			releaseWriter(writer);
			const edited = initial.replace('"n":1', '"n":9');
			expect(edited.length).toBe(initial.length);
			const fd = fs.openSync(file, "r+");
			fs.writeSync(fd, edited, 0);
			fs.closeSync(fd);
			const reservation = reserved(sessionId);
			cleanups.push(() => reservation.release());
			expect(await bindWriter({ path: file, sessionId, reservation, mode: "owner" })).toMatchObject({
				kind: "needs-recovery",
				reason: "the journal's bytes are not its confirmed version",
			});
		});

		it("a substituted same-length body with the same session ID refuses", async () => {
			const { file, sessionId, initial } = live("substituted.jsonl");
			const substitute = initial.replace('"n":1', '"n":2');
			const temp = path.join(scratch.root, "substitute");
			fs.writeFileSync(temp, substitute);
			replacePublished(temp, file);
			const reservation = reserved(sessionId);
			cleanups.push(() => reservation.release());
			expect(await bindWriter({ path: file, sessionId, reservation, mode: "owner" })).toMatchObject({
				kind: "needs-recovery",
			});
			expect(fs.readFileSync(file, "utf8")).toBe(substitute);
		});

		it("a reused file ID with a different body fails the digest", async () => {
			// Same file ID and same length as the installation: only the streamed digest tells the bodies apart.
			const { file, sessionId, initial } = live("reused.jsonl");
			const identity = identityOf(file);
			fs.chmodSync(file, 0o600);
			fs.writeFileSync(file, initial.replace('"message"', '"messagf"'));
			expect(identityOf(file)).toEqual(identity);
			expect(fs.statSync(file).size).toBe(Buffer.byteLength(initial));
			const reservation = reserved(sessionId);
			cleanups.push(() => reservation.release());
			expect(await bindWriter({ path: file, sessionId, reservation, mode: "owner" })).toMatchObject({
				kind: "needs-recovery",
				reason: "the journal's bytes are not its confirmed version",
			});
		});

		it("maintenance authority excludes the owner even in one process", async () => {
			const { file, sessionId } = live("maintenance.jsonl");
			const maintenance = await bound(file, sessionId, "maintenance");
			const reservation = reserved(sessionId);
			cleanups.push(() => reservation.release());
			expect(await bindWriter({ path: file, sessionId, reservation, mode: "owner" })).toEqual({
				kind: "busy",
				path: file,
			});
			releaseWriter(maintenance);
			// Control: once maintenance releases, the owner binds.
			const owner = ok(await bindWriter({ path: file, sessionId, reservation, mode: "owner" }));
			releaseWriter(owner);
		});
	});

	describe("appends, title edits and replacement", () => {
		it("an append is pending before its bytes and settled after them", async () => {
			const { file, sessionId, initial, family } = live("pending.jsonl");
			const offset = Buffer.byteLength(initial);
			const append = (hook: string, what: string) =>
				spawnNsChild(
					childBinding(
						file,
						sessionId,
						`nsHooks.__setJournalNsHooksForTests({ ${hook}: ${stopAt(what)} });
ns.appendOwned(writer, Buffer.from(${JSON.stringify(message(2))}));`,
					),
				);
			// Stopped after the pending record, before the bytes: the record holds the intent, the file is unchanged.
			const before = append("afterWritePending", "pending");
			expect(await before.next()).toBe("pending");
			expect(recordOf(file).write).toMatchObject({
				kind: "append",
				predecessor: proofOf(initial),
				successor: proofOf(initial + message(2)),
				extent: { offset, length: Buffer.byteLength(message(2)) },
			});
			expect(fs.readFileSync(file, "utf8")).toBe(initial);
			await before.kill();
			expect(await resolveBinding(family)).toMatchObject({ kind: "active", receipt: { version: proofOf(initial) } });
			expect(recordOf(file).write).toBeUndefined();
			// Stopped after the bytes, before the settlement: the restart lookup settles from the intended span.
			const after = append("afterWriteBytes", "written");
			expect(await after.next()).toBe("written");
			expect(recordOf(file).write).toMatchObject({ kind: "append" });
			expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2));
			await after.kill();
			expect(await resolveBinding(family)).toMatchObject({
				kind: "active",
				receipt: { version: proofOf(initial + message(2)) },
			});
			expect(recordOf(file).write).toBeUndefined();
		});

		it("a short write that ends at a record boundary stays pending", async () => {
			const { file, sessionId, initial, family } = live("short.jsonl");
			const writer = await bound(file, sessionId);
			// The seam also reads the decision record as the bytes go out: the intent is already committed then.
			let pendingAtWrite: unknown;
			__setJournalNsHooksForTests({
				journalWrite: (fd, buffer, offset, length, position) => {
					pendingAtWrite = recordOf(file).write;
					const firstLine = buffer.indexOf(0x0a, offset) + 1 - offset;
					return fs.writeSync(fd, buffer, offset, Math.min(firstLine, length), position);
				},
			});
			expect(appendOwned(writer, bytes(message(2) + message(3)))).toMatchObject({ kind: "needs-recovery" });
			expect(pendingAtWrite).toMatchObject({ kind: "append", predecessor: proofOf(initial) });
			__setJournalNsHooksForTests(undefined);
			expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2));
			expect(recordOf(file).write).toMatchObject({
				kind: "append",
				successor: proofOf(initial + message(2) + message(3)),
			});
			// Its outcome is not proved: the next append and the restart lookup both leave it pending.
			expect(appendOwned(writer, bytes(message(4)))).toMatchObject({ kind: "needs-recovery" });
			expect(await resolveBinding(family)).toMatchObject({ kind: "needs-recovery" });
			expect(recordOf(file).write).toMatchObject({ kind: "append" });
			expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2));
		});

		it("an append rollback truncates only its own bytes through its descriptor", async () => {
			const { file, sessionId, initial } = live("rollback.jsonl");
			const writer = await bound(file, sessionId);
			const identity = identityOf(file);
			__setJournalNsHooksForTests({
				journalWrite: (fd, buffer, offset, _length, position) => {
					fs.writeSync(fd, buffer, offset, 5, position);
					throw Object.assign(new Error("write: injected EIO"), { code: "EIO" });
				},
			});
			expect(appendOwned(writer, bytes(message(2)))).toMatchObject({ kind: "io", code: "EIO" });
			__setJournalNsHooksForTests(undefined);
			expect(fs.readFileSync(file, "utf8")).toBe(initial);
			expect(identityOf(file)).toEqual(identity);
			expect(recordOf(file).write).toBeUndefined();
			expect(recordOf(file).version).toEqual(proofOf(initial));
			// Control: the next append lands.
			ok(appendOwned(writer, bytes(message(3))));
			expect(fs.readFileSync(file, "utf8")).toBe(initial + message(3));
		});

		it("updateTitleOwned changes only the title bytes and keeps the record proof", async () => {
			const { file, sessionId } = live("title.jsonl", id => titleSlot("old") + sessionHeader(id) + message(1));
			const writer = await bound(file, sessionId);
			const rest = sessionHeader(sessionId) + message(1);
			const slot = titleSlot("a new title");
			expect(Buffer.byteLength(slot)).toBe(Buffer.byteLength(titleSlot("old")));
			const receipt = ok(updateTitleOwned(writer, { offset: 0, bytes: bytes(slot) }));
			expect(fs.readFileSync(file, "utf8")).toBe(slot + rest);
			expect(receipt.committed).toEqual(proofOf(slot + rest));
			expect(recordOf(file)).toMatchObject({ version: proofOf(slot + rest) });
			expect(recordOf(file).write).toBeUndefined();
			// A title edit replaces the title slot line only.
			expect(() => updateTitleOwned(writer, { offset: 256, bytes: bytes(slot) })).toThrow(JournalNsUsageError);
			expect(() => updateTitleOwned(writer, { offset: 0, bytes: bytes(message(1)) })).toThrow(JournalNsUsageError);
		});

		it("a title edit of a journal that starts with no title slot refuses and writes nothing", async () => {
			const { file, sessionId, initial } = live("no-slot.jsonl", id => sessionHeader(id) + "x".repeat(300) + "\n");
			const writer = await bound(file, sessionId);
			expect(updateTitleOwned(writer, { offset: 0, bytes: bytes(titleSlot("t")) })).toMatchObject({
				kind: "changed",
				reason: "the journal starts with no title slot of this length",
			});
			expect(fs.readFileSync(file, "utf8")).toBe(initial);
		});

		it("replaceOwned refuses a changed owner version and installs a sealed successor over the exact predecessor", async () => {
			const { file, sessionId, initial, family } = live("replace.jsonl");
			const writer = await bound(file, sessionId);
			const stale = writer.receipt.version;
			ok(appendOwned(writer, bytes(message(2))));
			const successor = sessionHeader(sessionId) + message(9);
			const sealed = sealedStage(family, successor);
			cleanups.push(() => releaseStage(sealed));
			expect(tryWithGates([family], gates => replaceOwned(gates, writer, sealed, stale))).toMatchObject({
				kind: "changed",
				reason: "the owner version changed since the successor was computed",
			});
			expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2));
			const receipt = ok(
				tryWithGates([family], gates => replaceOwned(gates, writer, sealed, writer.receipt.version)),
			);
			expect(receipt).toMatchObject({ version: sealed.proof, identity: sealed.identity });
			expect(identityOf(file)).toEqual(sealed.identity);
			expect(fs.readFileSync(file, "utf8")).toBe(successor);
			expect(recordOf(file)).toMatchObject({ installation: { identity: sealed.identity }, version: sealed.proof });
			// The binding now writes the successor.
			ok(appendOwned(writer, bytes(message(10))));
			expect(fs.readFileSync(file, "utf8")).toBe(successor + message(10));
		});

		/** The error a fault injection raises, as the file system raises one; its message does not name its code. */
		function fault(code: string, what: string): Error {
			return Object.assign(new Error(`the fixture's ${what} failed`), { code });
		}

		/** A refusal's kind and reason, or `receipt`. */
		function refusalOf(value: unknown): { kind: string; reason?: string } {
			if (!isRefusal(value)) return { kind: "receipt" };
			return { kind: value.kind, reason: "reason" in value ? String(value.reason) : undefined };
		}

		/**
		 * Run `body` while the first write of `file`'s decision record after `armed()` turns true is refused. `rename`:
		 * its rename fails with EIO, so it does not take effect. `flush`: the flush of `decisions` after its rename fails
		 * with ENOSPC, so it is installed with its durability not confirmed. `unread`: its rename fails with EIO and the
		 * record's next read fails with EIO too, so what it left cannot be read back.
		 */
		function failingRecordWrite<T>(
			file: string,
			armed: () => boolean,
			body: () => T,
			mode: RecordFault = "rename",
		): { value: T; faults: number } {
			const target = path.resolve(decisionRecordOf(path.dirname(file), path.basename(file)).file);
			const realRename = fs.renameSync.bind(fs);
			const realFlush = domainModule.fsyncDirectory;
			const realReadFile = fs.readFileSync.bind(fs);
			let faults = 0;
			let flushNext = false;
			let readNext = false;
			const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
				if (faults === 0 && !flushNext && armed() && path.resolve(to.toString()) === target) {
					if (mode === "flush") {
						flushNext = true;
					} else {
						faults++;
						readNext = mode === "unread";
						throw fault("EIO", "record write");
					}
				}
				return realRename(from, to);
			});
			const flush = spyOn(domainModule, "fsyncDirectory").mockImplementation(dir => {
				if (flushNext && path.resolve(dir) === path.dirname(target)) {
					flushNext = false;
					faults++;
					throw fault("ENOSPC", "flush");
				}
				realFlush(dir);
			});
			const read = spyOn(fs, "readFileSync").mockImplementation(((
				where: fs.PathOrFileDescriptor,
				options?: unknown,
			) => {
				if (readNext && path.resolve(where.toString()) === target) {
					readNext = false;
					faults++;
					throw fault("EIO", "record read");
				}
				return realReadFile(where, options as BufferEncoding);
			}) as typeof fs.readFileSync);
			try {
				const value = body();
				return { value, faults };
			} finally {
				rename.mockRestore();
				flush.mockRestore();
				read.mockRestore();
			}
		}

		// What a refused record write left: the control (`rename`, it did not take effect) keeps the reason it had; one
		// installed before its flush failed is done with its durability not confirmed; one that cannot be read back may
		// not be done. Each names every error.
		const RECORD_FAULTS = ["rename", "flush", "unread"] as const;
		const FLUSHED = String.raw`\(io at .*decisions.*: ENOSPC the fixture's flush failed\): flush .*decisions again`;
		const UNREAD = String.raw`\(io at .*: EIO the fixture's record write failed\) and its record could not be read back \(needs-recovery at .*: the decision record of slot .* is unreadable \(EIO\)( \(evidence: [^()]*\))?\)`;
		const expectedFaults = (mode: RecordFault) => (mode === "unread" ? 2 : 1);

		for (const mode of RECORD_FAULTS) {
			const name = `settle-append-${mode}.jsonl`;
			it(
				mode === "rename"
					? "a refused settle of an append names its error"
					: mode === "flush"
						? "an append settle that renamed but did not flush says the append is settled with durability not confirmed"
						: "an append settle whose record cannot be read back says the append may not be settled, with both errors",
				async () => {
					const { file, sessionId } = live(name);
					const writer = await bound(file, sessionId);
					let written = false;
					__setJournalNsHooksForTests({
						afterWriteBytes: () => {
							written = true;
						},
					});
					const { value, faults } = failingRecordWrite(
						file,
						() => written,
						() => appendOwned(writer, bytes(message(2))),
						mode,
					);
					const said = {
						rename: String.raw`the append is not settled \(io at .*: EIO the fixture's record write failed\)`,
						flush: String.raw`the append is settled \(its record at .*decisions.* reads active\), but the settle's durability is not confirmed ${FLUSHED}`,
						unread: String.raw`the append may not be settled: its settle failed ${UNREAD}`,
					}[mode];
					expect({ faults, ...refusalOf(value) }).toEqual({
						faults: expectedFaults(mode),
						kind: "needs-recovery",
						reason: expect.stringMatching(new RegExp(`^${said}$`)),
					});
				},
			);
		}

		for (const mode of RECORD_FAULTS) {
			const name = `cancel-append-${mode}.jsonl`;
			it(
				mode === "rename"
					? "a rolled-back append whose cancellation is refused names both errors"
					: mode === "flush"
						? "a rolled-back append whose cancellation renamed but did not flush says it is cancelled with durability not confirmed"
						: "a rolled-back append whose cancelled record cannot be read back says it may not be cancelled, with every error",
				async () => {
					const { file, sessionId } = live(name);
					const writer = await bound(file, sessionId);
					let failed = false;
					__setJournalNsHooksForTests({
						journalWrite: () => {
							failed = true;
							throw fault("ENOSPC", "append");
						},
					});
					const { value, faults } = failingRecordWrite(
						file,
						() => failed,
						() => appendOwned(writer, bytes(message(2))),
						mode,
					);
					const appendFailed = String.raw`the append failed \(io at .*cancel-append-${mode}\.jsonl: ENOSPC the fixture's append failed\)`;
					const said = {
						rename: String.raw`the rolled-back append is not cancelled \(io at .*: EIO the fixture's record write failed\) after ${appendFailed}`,
						flush: String.raw`the rolled-back append is cancelled \(its record at .*decisions.* reads active\), but the cancellation's durability is not confirmed ${FLUSHED}; ${appendFailed}`,
						unread: String.raw`the rolled-back append may not be cancelled: its cancellation failed ${UNREAD} after ${appendFailed}`,
					}[mode];
					expect({ faults, ...refusalOf(value) }).toEqual({
						faults: expectedFaults(mode),
						kind: "needs-recovery",
						reason: expect.stringMatching(new RegExp(`^${said}$`)),
					});
				},
			);
		}

		for (const mode of RECORD_FAULTS) {
			const name = `settle-replace-${mode}.jsonl`;
			it(
				mode === "rename"
					? "a refused settle of a replacement names its error"
					: mode === "flush"
						? "a replacement settle that renamed but did not flush says the replacement is settled with durability not confirmed"
						: "a replacement settle whose record cannot be read back says it may not be settled, with both errors",
				async () => {
					const { file, sessionId, family } = live(name);
					const writer = await bound(file, sessionId);
					const sealed = sealedStage(family, sessionHeader(sessionId) + message(9));
					cleanups.push(() => releaseStage(sealed));
					let renamed = false;
					__setJournalNsHooksForTests({
						afterRename: () => {
							renamed = true;
						},
					});
					const { value, faults } = failingRecordWrite(
						file,
						() => renamed,
						() => tryWithGates([family], gates => replaceOwned(gates, writer, sealed, writer.receipt.version)),
						mode,
					);
					const said = {
						rename: String.raw`the replacement is not settled \(io at .*: EIO the fixture's record write failed\)`,
						flush: String.raw`the replacement is settled \(its record at .*decisions.* reads active\), but the settle's durability is not confirmed ${FLUSHED}`,
						unread: String.raw`the replacement may not be settled: its settle failed ${UNREAD}`,
					}[mode];
					expect({ faults, ...refusalOf(value) }).toEqual({
						faults: expectedFaults(mode),
						kind: "needs-recovery",
						reason: expect.stringMatching(new RegExp(`^${said}$`)),
					});
				},
			);
		}

		it("a replacement that settled but cannot be pinned names the pin's error", async () => {
			const { file, sessionId, family } = live("pin-replace.jsonl");
			const writer = await bound(file, sessionId);
			const sealed = sealedStage(family, sessionHeader(sessionId) + message(9));
			cleanups.push(() => releaseStage(sealed));
			let settled = false;
			__setJournalNsHooksForTests({
				afterDecisionCommit: () => {
					settled = true;
				},
			});
			const realOpen = fs.openSync.bind(fs);
			let faults = 0;
			const open = spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
				if (settled && faults === 0 && path.resolve(target.toString()) === family.path) {
					faults++;
					throw fault("EIO", "open");
				}
				return Reflect.apply(realOpen, fs, [target, ...rest]);
			}) as typeof fs.openSync);
			let value: unknown;
			try {
				value = tryWithGates([family], gates => replaceOwned(gates, writer, sealed, writer.receipt.version));
			} finally {
				open.mockRestore();
			}
			expect({ faults, ...refusalOf(value) }).toEqual({
				faults: 1,
				kind: "needs-recovery",
				reason: expect.stringMatching(
					/^the replacement settled but the binding could not pin it \(io at .*pin-replace\.jsonl: EIO the fixture's open failed\)$/,
				),
			});
		});

		/** An append whose write puts down 5 bytes (`junk` instead of its own, when given) and then fails with EIO. */
		function failingAppend(junk?: string) {
			__setJournalNsHooksForTests({
				journalWrite: (fd, buffer, offset, _length, position) => {
					if (junk === undefined) fs.writeSync(fd, buffer, offset, 5, position);
					else fs.writeSync(fd, Buffer.from(junk), 0, junk.length, position);
					throw fault("EIO", "append");
				},
			});
		}

		it("a failed append whose bytes beyond the predecessor are not its own names the append's error", async () => {
			const { file, sessionId, initial } = live("not-own.jsonl");
			const writer = await bound(file, sessionId);
			failingAppend("XXXXX");
			const value = appendOwned(writer, bytes(message(2)));
			__setJournalNsHooksForTests(undefined);
			expect(refusalOf(value)).toEqual({
				kind: "needs-recovery",
				reason: expect.stringMatching(
					/^the append failed \(io at .*not-own\.jsonl: EIO the fixture's append failed\), and bytes beyond the failed append are not its own$/,
				),
			});
			// Another writer's bytes are never truncated.
			expect(fs.readFileSync(file, "utf8")).toBe(`${initial}XXXXX`);
		});

		it("a failed append whose rollback cannot truncate names both errors, the append's first", async () => {
			const { file, sessionId } = live("truncate.jsonl");
			const writer = await bound(file, sessionId);
			failingAppend();
			const truncate = spyOn(fs, "ftruncateSync").mockImplementation(() => {
				throw fault("ENOSPC", "truncate");
			});
			let value: unknown;
			try {
				value = appendOwned(writer, bytes(message(2)));
			} finally {
				truncate.mockRestore();
				__setJournalNsHooksForTests(undefined);
			}
			expect(refusalOf(value)).toEqual({
				kind: "needs-recovery",
				reason: expect.stringMatching(
					/^the append failed \(io at .*truncate\.jsonl: EIO the fixture's append failed\) and was not rolled back \(io at .*truncate\.jsonl: ENOSPC the fixture's truncate failed\)$/,
				),
			});
		});

		/** Fail the first `fstat` after `armed()` turns true with EIO while `body` runs. */
		function failingStat<T>(armed: () => boolean, body: () => T): { value: T; faults: number } {
			const realFstat = fs.fstatSync.bind(fs);
			let faults = 0;
			const fstat = spyOn(fs, "fstatSync").mockImplementation(((fd: number, options?: fs.StatSyncOptions) => {
				if (faults === 0 && armed()) {
					faults++;
					throw fault("EIO", "stat");
				}
				return realFstat(fd, options);
			}) as typeof fs.fstatSync);
			try {
				return { value: body(), faults };
			} finally {
				fstat.mockRestore();
			}
		}

		it("a failed append whose rollback cannot be verified names the append's error and the read's", async () => {
			const { file, sessionId } = live("unverified.jsonl");
			const writer = await bound(file, sessionId);
			failingAppend();
			const realTruncate = fs.ftruncateSync.bind(fs);
			let truncated = false;
			const truncate = spyOn(fs, "ftruncateSync").mockImplementation((fd, length) => {
				realTruncate(fd, length);
				truncated = true;
			});
			let outcome: { value: unknown; faults: number };
			try {
				outcome = failingStat(
					() => truncated,
					() => appendOwned(writer, bytes(message(2))),
				);
			} finally {
				truncate.mockRestore();
				__setJournalNsHooksForTests(undefined);
			}
			expect({ faults: outcome.faults, ...refusalOf(outcome.value) }).toEqual({
				faults: 1,
				kind: "needs-recovery",
				reason: expect.stringMatching(
					/^the append failed \(io at .*unverified\.jsonl: EIO the fixture's append failed\), and its rollback could not be verified \(io at .*unverified\.jsonl: EIO the fixture's stat failed\)$/,
				),
			});
		});

		it("appended bytes whose verification read fails stay pending and name the read's error", async () => {
			const { file, sessionId } = live("verify-read.jsonl");
			const writer = await bound(file, sessionId);
			let written = false;
			__setJournalNsHooksForTests({
				afterWriteBytes: () => {
					written = true;
				},
			});
			const { value, faults } = failingStat(
				() => written,
				() => appendOwned(writer, bytes(message(2))),
			);
			__setJournalNsHooksForTests(undefined);
			expect({ faults, ...refusalOf(value) }).toEqual({
				faults: 1,
				kind: "needs-recovery",
				reason: expect.stringMatching(
					/^the appended bytes could not be verified \(io at .*verify-read\.jsonl: EIO the fixture's stat failed\); the append stays pending$/,
				),
			});
		});

		for (const restoreFails of [false, true]) {
			it(
				restoreFails
					? "a title edit whose write and rollback both fail names both errors, the write's first"
					: "control: a title edit whose write fails and rolls back returns the write's io refusal",
				async () => {
					const name = restoreFails ? "title-unrestored.jsonl" : "title-restored.jsonl";
					const { file, sessionId } = live(name, id => titleSlot("old") + sessionHeader(id) + message(1));
					const writer = await bound(file, sessionId);
					let calls = 0;
					__setJournalNsHooksForTests({
						journalWrite: (fd, buffer, offset, length, position) => {
							calls++;
							if (calls === 1) throw fault("EIO", "title write");
							if (calls === 2 && restoreFails) throw fault("ENOSPC", "restore");
							return fs.writeSync(fd, buffer, offset, length, position);
						},
					});
					const value = updateTitleOwned(writer, { offset: 0, bytes: bytes(titleSlot("new")) });
					__setJournalNsHooksForTests(undefined);
					if (!restoreFails) {
						expect({ calls, value }).toMatchObject({
							calls: 2,
							value: { kind: "io", code: "EIO", message: "the fixture's title write failed" },
						});
						return;
					}
					expect({ calls, ...refusalOf(value) }).toEqual({
						calls: 2,
						kind: "needs-recovery",
						reason: expect.stringMatching(
							/^the title edit failed \(io at .*title-unrestored\.jsonl: EIO the fixture's title write failed\) and was not rolled back \(io at .*title-unrestored\.jsonl: ENOSPC the fixture's restore failed\)$/,
						),
					});
				},
			);
		}

		/** A live journal that starts with a title slot. */
		function titled(id: string): string {
			return titleSlot("old") + sessionHeader(id) + message(1);
		}

		it("a title edit whose rollback cannot be verified names the write's error and the read's", async () => {
			const { file, sessionId } = live("title-unverified.jsonl", titled);
			const writer = await bound(file, sessionId);
			let calls = 0;
			__setJournalNsHooksForTests({
				journalWrite: (fd, buffer, offset, length, position) => {
					calls++;
					if (calls === 1) throw fault("EIO", "title write");
					return fs.writeSync(fd, buffer, offset, length, position);
				},
			});
			const { value, faults } = failingStat(
				() => calls === 2,
				() => updateTitleOwned(writer, { offset: 0, bytes: bytes(titleSlot("new")) }),
			);
			__setJournalNsHooksForTests(undefined);
			expect({ calls, faults, ...refusalOf(value) }).toEqual({
				calls: 2,
				faults: 1,
				kind: "needs-recovery",
				reason: expect.stringMatching(
					/^the title edit failed \(io at .*title-unverified\.jsonl: EIO the fixture's title write failed\), and its rollback could not be verified \(io at .*title-unverified\.jsonl: EIO the fixture's stat failed\)$/,
				),
			});
		});

		it("title bytes whose verification read fails stay pending and name the read's error", async () => {
			const { file, sessionId } = live("title-verify.jsonl", titled);
			const writer = await bound(file, sessionId);
			let written = false;
			__setJournalNsHooksForTests({
				afterWriteBytes: () => {
					written = true;
				},
			});
			const { value, faults } = failingStat(
				() => written,
				() => updateTitleOwned(writer, { offset: 0, bytes: bytes(titleSlot("new")) }),
			);
			__setJournalNsHooksForTests(undefined);
			expect({ faults, ...refusalOf(value) }).toEqual({
				faults: 1,
				kind: "needs-recovery",
				reason: expect.stringMatching(
					/^the title bytes could not be verified \(io at .*title-verify\.jsonl: EIO the fixture's stat failed\); the edit stays pending$/,
				),
			});
		});

		for (const unlisted of [false, true]) {
			it(
				unlisted
					? "a first publication whose vacant stem cannot be listed names the listing's error"
					: "control: a first publication beside an empty artifact directory publishes",
				async () => {
					const sessionId = randomUUID();
					const name = unlisted ? "stem-unlisted" : "stem-listed";
					const family = mutableFamily(path.join(scratch.dir, `${name}.jsonl`));
					const artifact = path.join(scratch.dir, name);
					fs.mkdirSync(artifact);
					const reservation = reserved(sessionId);
					cleanups.push(() => reservation.release());
					const sealed = sealedStage(family, sessionHeader(sessionId));
					cleanups.push(() => releaseStage(sealed));
					const realReaddir = fs.readdirSync.bind(fs);
					let faults = 0;
					const readdir = spyOn(fs, "readdirSync").mockImplementation(((
						target: fs.PathLike,
						options?: unknown,
					) => {
						if (unlisted && faults === 0 && path.resolve(target.toString()) === path.resolve(artifact)) {
							faults++;
							throw Object.assign(new Error("the fixture's listing failed"), { code: "EACCES" });
						}
						return realReaddir(target, options as { withFileTypes: true });
					}) as typeof fs.readdirSync);
					let value: unknown;
					try {
						value = tryWithGates([family], gates =>
							publishAbsent(gates, family, sealed, {
								kind: "journal",
								sessionId,
								reservation,
								reason: "create",
							}),
						);
					} finally {
						readdir.mockRestore();
					}
					if (!unlisted) {
						expect(isRefusal(value) ? value : "published").toBe("published");
						return;
					}
					expect({ faults, ...refusalOf(value), exists: fs.existsSync(family.path) }).toEqual({
						faults: 1,
						kind: "needs-recovery",
						reason: expect.stringMatching(
							/^the artifact directory of a vacant stem cannot be listed \(io at .*stem-unlisted: EACCES the fixture's listing failed\)$/,
						),
						exists: false,
					});
				},
			);
		}

		// The host rule of a name a process holds open (Windows), taken here: the binding closes its descriptor for the
		// rename and pins the predecessor again when the rename fails.
		for (const repinFails of [false, true]) {
			it(
				repinFails
					? "a replacement whose rename fails and whose predecessor cannot be pinned again names both errors"
					: "control: a replacement whose rename fails and whose predecessor is pinned again returns the rename's io refusal",
				async () => {
					const name = repinFails ? "replace-unpinned.jsonl" : "replace-repinned.jsonl";
					const { file, sessionId, family, initial } = live(name);
					const writer = await bound(file, sessionId);
					const sealed = sealedStage(family, sessionHeader(sessionId) + message(9));
					cleanups.push(() => releaseStage(sealed));
					const closed = spyOn(domainModule, "renameNeedsClosedTarget").mockReturnValue(true);
					const realRename = fs.renameSync.bind(fs);
					let renameFaults = 0;
					const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
						if (renameFaults === 0 && path.resolve(to.toString()) === family.path) {
							renameFaults++;
							throw fault("EPERM", "rename");
						}
						return realRename(from, to);
					});
					const realOpen = fs.openSync.bind(fs);
					let openFaults = 0;
					const open = spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
						if (
							repinFails &&
							renameFaults === 1 &&
							openFaults === 0 &&
							path.resolve(target.toString()) === family.path
						) {
							openFaults++;
							throw fault("EIO", "open");
						}
						return Reflect.apply(realOpen, fs, [target, ...rest]);
					}) as typeof fs.openSync);
					let value: unknown;
					try {
						value = tryWithGates([family], gates => replaceOwned(gates, writer, sealed, writer.receipt.version));
					} finally {
						closed.mockRestore();
						rename.mockRestore();
						open.mockRestore();
					}
					expect(fs.readFileSync(file, "utf8")).toBe(initial);
					if (!repinFails) {
						expect({ renameFaults, value }).toMatchObject({
							renameFaults: 1,
							value: { kind: "io", code: "EPERM", message: "the fixture's rename failed" },
						});
						ok(appendOwned(writer, bytes(message(2))));
						return;
					}
					expect({ renameFaults, openFaults, ...refusalOf(value) }).toEqual({
						renameFaults: 1,
						openFaults: 1,
						kind: "needs-recovery",
						reason: expect.stringMatching(
							/^the replacement did not run \(io at .*replace-unpinned\.jsonl: EPERM the fixture's rename failed\) and the binding could not hold its predecessor again \(io at .*replace-unpinned\.jsonl: EIO the fixture's open failed\)$/,
						),
					});
				},
			);
		}

		for (const failRead of [false, true]) {
			it(
				failRead
					? "a read-only snapshot whose read fails is incomplete naming the read's error"
					: "control: with no fault the read-only snapshot is stable",
				async () => {
					const { file } = live(failRead ? "snap-unread.jsonl" : "snap-read.jsonl");
					const read = failRead ? failNextRead() : undefined;
					let value: Awaited<ReturnType<typeof snapshotReadOnly>>;
					try {
						value = await snapshotReadOnly(file);
					} finally {
						read?.restore();
					}
					if (!isRefusal(value) && value.kind === "stable") value.snapshot.release();
					if (!read) {
						expect(value.kind).toBe("stable");
						return;
					}
					expect({ faults: read.faults(), value }).toEqual({
						faults: 1,
						value: {
							kind: "incomplete",
							reason: expect.stringMatching(
								/^the file could not be read as the recorded version \(io at .*snap-unread\.jsonl: EIO the fixture's read failed\)$/,
							),
						},
					});
				},
			);
		}

		// The check after the stream reads the record twice: the gate's read of the slot's marks, then the body's own.
		for (const [read, what] of [
			[1, "the gate's mark read"],
			[2, "the check's own read"],
		] as const) {
			it(`a read-only snapshot whose record cannot be read again at ${what} returns that refusal, not a moved version`, async () => {
				const name = `snap-reread-${read}.jsonl`;
				const { file } = live(name);
				const decision = path.resolve(decisionRecordOf(scratch.dir, name).file);
				const realReadFile = fs.readFileSync.bind(fs);
				let armed = false;
				let reads = 0;
				let faults = 0;
				__setJournalNsHooksForTests({
					afterSnapshotRead: () => {
						armed = true;
					},
				});
				const spy = spyOn(fs, "readFileSync").mockImplementation(((
					target: fs.PathOrFileDescriptor,
					options?: unknown,
				) => {
					if (armed && path.resolve(target.toString()) === decision && ++reads === read) {
						faults++;
						throw fault("EIO", "record read");
					}
					return realReadFile(target, options as BufferEncoding);
				}) as typeof fs.readFileSync);
				let value: Awaited<ReturnType<typeof snapshotReadOnly>>;
				try {
					value = await snapshotReadOnly(file);
				} finally {
					spy.mockRestore();
					__setJournalNsHooksForTests(undefined);
				}
				expect({ faults, value }).toMatchObject({
					faults: 1,
					value: {
						kind: "needs-recovery",
						reason: `the decision record of slot ${name} is unreadable (EIO)`,
					},
				});
			});
		}

		it("a binding preparation whose proof read fails names the read's error", async () => {
			const { file, sessionId } = live("prepare-read.jsonl");
			const read = failNextRead();
			let value: Awaited<ReturnType<typeof prepareWriterBinding>>;
			try {
				value = await prepareWriterBinding({ path: file, sessionId, mode: "owner" });
			} finally {
				read.restore();
			}
			if (!isRefusal(value)) value.release();
			expect({ faults: read.faults(), ...refusalOf(value) }).toEqual({
				faults: 1,
				kind: "needs-recovery",
				reason: expect.stringMatching(
					/^the journal's bytes could not be read as its confirmed version \(io at .*prepare-read\.jsonl: EIO the fixture's read failed\)$/,
				),
			});
		});

		it("a pending append whose file cannot be read for its proof names the read's error", async () => {
			const { file, sessionId, family } = live("pending-read.jsonl");
			const writer = await bound(file, sessionId);
			// Every byte lands but the write reports one short: the append stays pending at its successor's length.
			__setJournalNsHooksForTests({
				journalWrite: (fd, buffer, offset, length, position) => {
					fs.writeSync(fd, buffer, offset, length, position);
					return length - 1;
				},
			});
			expect(appendOwned(writer, bytes(message(2)))).toMatchObject({ kind: "needs-recovery" });
			__setJournalNsHooksForTests(undefined);
			const read = failNextRead();
			let value: Awaited<ReturnType<typeof resolveBinding>>;
			try {
				value = await resolveBinding(family);
			} finally {
				read.restore();
			}
			expect({ faults: read.faults(), ...refusalOf(value) }).toEqual({
				faults: 1,
				kind: "needs-recovery",
				reason: expect.stringMatching(
					/^the pending write's file could not be proved \(io at .*pending-read\.jsonl: EIO the fixture's read failed\)$/,
				),
			});
		});

		it("an interrupted publication whose file cannot be read for its proof names the read's error", async () => {
			const sessionId = randomUUID();
			const family = mutableFamily(path.join(scratch.dir, "create-read.jsonl"));
			const reservation = reserved(sessionId);
			cleanups.push(() => reservation.release());
			const sealed = sealedStage(family, sessionHeader(sessionId));
			cleanups.push(() => releaseStage(sealed));
			// The process stops after the kernel publication, before the record settles.
			__setJournalNsHooksForTests({
				afterRename: () => {
					throw new Error("the fixture stops after the publication");
				},
			});
			expect(() =>
				tryWithGates([family], gates =>
					publishAbsent(gates, family, sealed, { kind: "journal", sessionId, reservation, reason: "create" }),
				),
			).toThrow("the fixture stops after the publication");
			__setJournalNsHooksForTests(undefined);
			expect(recordOf(family.path).disposition).toBe("create-pending");
			const read = failNextRead();
			let value: Awaited<ReturnType<typeof resolveBinding>>;
			try {
				value = await resolveBinding(family);
			} finally {
				read.restore();
			}
			expect({ faults: read.faults(), ...refusalOf(value) }).toEqual({
				faults: 1,
				kind: "needs-recovery",
				reason: expect.stringMatching(
					/^the file at the name has the successor's identity, but its bytes could not be read \(io at .*create-read\.jsonl: EIO the fixture's read failed\)$/,
				),
			});
		});

		it("a replay whose installed bytes cannot be read names the read's error", async () => {
			const { sessionId, family } = live("replay-read.jsonl");
			const read = failNextRead();
			let value: Awaited<ReturnType<typeof recoverPublishReceipt>>;
			try {
				value = await recoverPublishReceipt(family, { kind: "journal", sessionId });
			} finally {
				read.restore();
			}
			expect({ faults: read.faults(), ...refusalOf(value) }).toEqual({
				faults: 1,
				kind: "changed",
				reason: expect.stringMatching(
					/^the installed bytes could not be read as the recorded proof \(io at .*replay-read\.jsonl: EIO the fixture's read failed\)$/,
				),
			});
		});

		it("a stop before replacement, after replacement before settlement, and after the decision commit before acknowledgement each resume at the current binding", async () => {
			const cases = [
				{ hook: "afterWritePending", settled: false },
				{ hook: "afterRename", settled: true },
				{ hook: "afterDecisionCommit", settled: true },
			];
			for (const { hook, settled } of cases) {
				const { file, sessionId, initial, family } = live(`stop-${hook}.jsonl`);
				const successor = sessionHeader(sessionId) + message(5);
				const child = spawnNsChild(
					childBinding(
						file,
						sessionId,
						`const fam = ns.resolveFamily(${JSON.stringify(file)}, "mutate");
const stage = ns.createStage(fam);
fs.writeSync(stage.fd, Buffer.from(${JSON.stringify(successor)}), 0, ${Buffer.byteLength(successor)}, 0);
const sealed = ns.sealStageSync(stage);
nsHooks.__setJournalNsHooksForTests({ ${hook}: ${stopAt("stopped")} });
ns.tryWithGates([fam], gates => ns.replaceOwned(gates, writer, sealed, writer.receipt.version));`,
					),
				);
				expect(await child.next()).toBe("stopped");
				await child.kill();
				const current = settled ? successor : initial;
				expect(await resolveBinding(family)).toMatchObject({
					kind: "active",
					receipt: { version: proofOf(current) },
				});
				expect(fs.readFileSync(file, "utf8")).toBe(current);
				const writer = await bound(file, sessionId);
				ok(appendOwned(writer, bytes(message(6))));
				expect(fs.readFileSync(file, "utf8")).toBe(current + message(6));
				releaseWriter(writer);
			}
		});

		it("an old descriptor after replace, move or handover cannot gain the successor's authority", async () => {
			const { file, sessionId, initial, family } = live("old.jsonl");
			const first = await bound(file, sessionId);
			const second = ok(handOverWriter(first));
			cleanups.push(() => releaseWriter(second));
			expect(first.state).toBe("revoked");
			expect(second.generation).toBeGreaterThan(first.generation);
			expect(appendOwned(first, bytes(message(2)))).toMatchObject({ kind: "changed" });
			expect(fs.readFileSync(file, "utf8")).toBe(initial);
			// A raw descriptor of the predecessor, opened before the replacement, reaches only the replaced file.
			const oldFd = fs.openSync(file, "r+");
			const successor = sessionHeader(sessionId) + message(3);
			const sealed = sealedStage(family, successor);
			cleanups.push(() => releaseStage(sealed));
			const replace = () =>
				tryWithGates([family], gates => replaceOwned(gates, second, sealed, second.receipt.version));
			if (domainModule.renameNeedsClosedTarget()) {
				// The host claims the name while any process holds a descriptor on it: the replacement is refused until
				// this raw descriptor is closed, so no descriptor opened before a replacement reaches past it here.
				expect(replace()).toMatchObject({ kind: "io", path: file, code: "EPERM" });
				expect(fs.readFileSync(file, "utf8")).toBe(initial);
				fs.closeSync(oldFd);
				ok(replace());
			} else {
				ok(replace());
				fs.writeSync(oldFd, message(4), Buffer.byteLength(initial));
				fs.closeSync(oldFd);
			}
			expect(fs.readFileSync(file, "utf8")).toBe(successor);
			expect(appendOwned(first, bytes(message(5)))).toMatchObject({ kind: "changed" });
			ok(appendOwned(second, bytes(message(6))));
			expect(fs.readFileSync(file, "utf8")).toBe(successor + message(6));
			// A move: the moved binding is revoked, and a raw descriptor of the source reaches only the retired file.
			const sourceFd = fs.openSync(file, "r+");
			const destination = path.join(scratch.domain("moved").dir, "old.jsonl");
			const reservation = reserved(sessionId);
			cleanups.push(() => reservation.release());
			const settled = await moveOwnedNoReplace({
				writer: second,
				destination,
				reservation,
				drainAtSource: async () => {},
			});
			expect(settled.disposition).toBe("moved");
			const third = settled.binding as WriterBinding;
			cleanups.push(() => releaseWriter(third));
			expect(second.state).toBe("revoked");
			expect(third.generation).toBeGreaterThan(second.generation);
			fs.writeSync(sourceFd, message(7), Buffer.byteLength(successor + message(6)));
			fs.closeSync(sourceFd);
			expect(appendOwned(second, bytes(message(8)))).toMatchObject({ kind: "changed" });
			expect(appendOwned(first, bytes(message(8)))).toMatchObject({ kind: "changed" });
			ok(appendOwned(third, bytes(message(9))));
			expect(fs.readFileSync(destination, "utf8")).toBe(successor + message(6) + message(9));
			expect(fs.existsSync(file)).toBe(false);
		});

		it("snapshot fences title and replace but not append", async () => {
			const { file, sessionId, initial, family } = live("snap.jsonl", id => titleSlot("t") + sessionHeader(id));
			const writer = await bound(file, sessionId);
			const snap = ok(await snapshot(writer));
			const slot = bytes(titleSlot("u"));
			expect(updateTitleOwned(writer, { offset: 0, bytes: slot })).toEqual({ kind: "busy", path: file });
			const sealed = sealedStage(family, initial);
			cleanups.push(() => releaseStage(sealed));
			expect(tryWithGates([family], gates => replaceOwned(gates, writer, sealed, writer.receipt.version))).toEqual({
				kind: "busy",
				path: file,
			});
			ok(appendOwned(writer, bytes(message(2))));
			const chunks: Uint8Array[] = [];
			for await (const chunk of snap.read()) chunks.push(chunk);
			expect(Buffer.concat(chunks).toString()).toBe(initial);
			expect(snap.version).toEqual(proofOf(initial));
			snap.release();
			// Control: released, the title edit goes through.
			ok(updateTitleOwned(writer, { offset: 0, bytes: slot }));
		});

		it("snapshotReadOnly reports incomplete when the version moved during the read", async () => {
			const { file, sessionId, initial } = live("read-only.jsonl");
			const stable = ok(await snapshotReadOnly(file));
			if (stable.kind !== "stable") throw new Error(JSON.stringify(stable));
			const chunks: Uint8Array[] = [];
			for await (const chunk of stable.snapshot.read()) chunks.push(chunk);
			stable.snapshot.release();
			expect(Buffer.concat(chunks).toString()).toBe(initial);
			const writer = await bound(file, sessionId);
			__setJournalNsHooksForTests({ afterSnapshotRead: () => void ok(appendOwned(writer, bytes(message(2)))) });
			expect(await snapshotReadOnly(file)).toEqual({
				kind: "incomplete",
				reason: "the version moved during the read",
			});
		});
	});

	describe("leaf alias and ambient token", () => {
		/** `old.jsonl` in the sessions domain and the link `ours.jsonl` to it in another domain. */
		function aliased(name: string) {
			const other = scratch.domain(`links-${name}`).dir;
			const { file: old, sessionId, initial } = live(`${name}.jsonl`);
			const link = path.join(other, "ours.jsonl");
			fs.symlinkSync(path.relative(other, old), link);
			return { old, link, other, sessionId, initial };
		}

		function snapshotOf(...files: string[]): string[] {
			return files.map(file => fs.readFileSync(file, "utf8"));
		}

		it("a writer bound through a leaf link refuses its next append after the name is replaced", async () => {
			const { old, link, sessionId } = aliased("alias-replaced");
			const writer = await bound(link, sessionId);
			runNsChildSync(`
const temp = ${JSON.stringify(`${link}.foreign`)};
fs.writeFileSync(temp, ${JSON.stringify(sessionHeader(sessionId))});
nsDomain.renameOverSealed(temp, ${JSON.stringify(link)});`);
			const decision = decisionRecordOf(scratch.dir, path.basename(old)).file;
			const before = snapshotOf(link, old, decision);
			expect(appendOwned(writer, bytes(message(2)))).toMatchObject({ kind: "changed" });
			expect(snapshotOf(link, old, decision)).toEqual(before);
		});

		it("the same refusal while the caller already holds a gate token covering both directories", async () => {
			const { old, link, other, sessionId } = aliased("alias-held");
			const writer = await bound(link, sessionId);
			runNsChildSync(`
const temp = ${JSON.stringify(`${link}.foreign`)};
fs.writeFileSync(temp, ${JSON.stringify(sessionHeader(sessionId))});
nsDomain.renameOverSealed(temp, ${JSON.stringify(link)});`);
			const decision = decisionRecordOf(scratch.dir, path.basename(old)).file;
			const before = snapshotOf(link, old, decision);
			const dirs = [other, scratch.dir].map(dir => {
				const ref = resolveDirectory(dir, "mutate");
				if (isRefusal(ref)) throw new Error(JSON.stringify(ref));
				return ref;
			});
			expect(tryWithGates(dirs, () => appendOwned(writer, bytes(message(2))))).toMatchObject({ kind: "changed" });
			expect(snapshotOf(link, old, decision)).toEqual(before);
		});

		it("a writer bound at a regular file refuses its next append after the file is replaced", async () => {
			const { file, sessionId } = live("regular-replaced.jsonl");
			const writer = await bound(file, sessionId);
			const before = [fs.readFileSync(file, "utf8"), recordText(file)];
			const [outcome] = runNsChildSync(`
const temp = ${JSON.stringify(`${file}.foreign`)};
fs.writeFileSync(temp, ${JSON.stringify(sessionHeader(sessionId))});
try {
	nsDomain.renameOverSealed(temp, ${JSON.stringify(file)});
	say({ replaced: true });
} catch (error) {
	say({ replaced: false, code: error.code });
}`) as [{ replaced: boolean; code?: string }];
			// A host that keeps a name claimed by every open descriptor refuses the replacement while this process
			// holds the journal bound, so there the file still holds the bound version and the append runs.
			expect(outcome.replaced).toBe(!domainModule.renameNeedsClosedTarget());
			if (!outcome.replaced) {
				expect(outcome.code).toBe("EPERM");
				expect([fs.readFileSync(file, "utf8"), recordText(file)]).toEqual(before);
				ok(appendOwned(writer, bytes(message(2))));
				expect(fs.readFileSync(file, "utf8")).toBe(`${before[0]}${message(2)}`);
				return;
			}
			// A POSIX host replaced the name under the binding: the append refuses and changes neither file nor record.
			const replaced = [fs.readFileSync(file, "utf8"), recordText(file)];
			expect(replaced[0]).toBe(sessionHeader(sessionId));
			expect(appendOwned(writer, bytes(message(2)))).toMatchObject({ kind: "changed" });
			expect([fs.readFileSync(file, "utf8"), recordText(file)]).toEqual(replaced);
		});

		it("a writer bound through a leaf link appends while the link is unchanged", async () => {
			const { old, link, sessionId, initial } = aliased("alias-control");
			const writer = await bound(link, sessionId);
			ok(appendOwned(writer, bytes(message(2))));
			expect(fs.readFileSync(old, "utf8")).toBe(initial + message(2));
			expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
			expect(recordOf(old).version).toEqual(proofOf(initial + message(2)));
		});

		it("appendOwned inside a commit whose token covers the route takes no second gate", async () => {
			const { file, sessionId, family } = live("ambient.jsonl");
			const writer = await bound(file, sessionId);
			const counter = countGateLocks();
			try {
				const further = tryWithGates([family], () => {
					const before = counter.calls();
					ok(appendOwned(writer, bytes(message(2))));
					return counter.calls() - before;
				});
				expect(further).toBe(0);
			} finally {
				counter.restore();
			}
		});

		it("appendOwned under a token that does not cover the route throws a usage error and writes nothing", async () => {
			const { file, sessionId, initial } = live("uncovered.jsonl");
			const writer = await bound(file, sessionId);
			const elsewhere = mutableFamily(path.join(scratch.domain("elsewhere").dir, "x.jsonl"));
			expect(() => tryWithGates([elsewhere], () => appendOwned(writer, bytes(message(2))))).toThrow(
				"does not cover the route",
			);
			expect(fs.readFileSync(file, "utf8")).toBe(initial);
			// A token over the referent's directory alone does not cover a route bound through a leaf link.
			const linked = aliased("uncovered-link");
			const viaLink = await bound(linked.link, linked.sessionId);
			const referent = resolveDirectory(scratch.dir, "mutate");
			if (isRefusal(referent)) throw new Error(JSON.stringify(referent));
			expect(() => tryWithGates([referent], () => appendOwned(viaLink, bytes(message(2))))).toThrow(
				"does not cover the route",
			);
			expect(fs.readFileSync(linked.old, "utf8")).toBe(linked.initial);
		});

		it("a marked record under a held token returns pending-tree-intent and writes nothing", async () => {
			const { file, sessionId, initial, family } = live("marked.jsonl");
			const writer = await bound(file, sessionId);
			const mark = {
				operationId: randomUUID(),
				intentPath: nsPath(scratch.dir, "tree-intents", "m"),
				dirs: [scratch.dir],
			};
			rewriteRecord(family, record => ({ ...bodyOf(record), pendingTreeIntent: mark }));
			const dir = resolveDirectory(scratch.dir, "mutate");
			if (isRefusal(dir)) throw new Error(JSON.stringify(dir));
			expect(tryWithGates([dir], () => appendOwned(writer, bytes(message(2))))).toEqual({
				kind: "pending-tree-intent",
				path: file,
				operationId: mark.operationId,
				dirs: mark.dirs,
			});
			expect(fs.readFileSync(file, "utf8")).toBe(initial);
		});

		it("writer.receipt reads the committed version after an append, a title edit and a replace", async () => {
			const { file, sessionId, family } = live("receipt.jsonl", id => titleSlot("a") + sessionHeader(id));
			const writer = await bound(file, sessionId);
			const current = () => {
				expect(writer.receipt.version).toEqual(proofOfBytes(fs.readFileSync(file)));
				expect(writer.receipt.decisionRevision).toBe(recordOf(file).revision);
			};
			ok(appendOwned(writer, bytes(message(1))));
			current();
			ok(updateTitleOwned(writer, { offset: 0, bytes: bytes(titleSlot("b")) }));
			current();
			const sealed = sealedStage(family, titleSlot("c") + sessionHeader(sessionId));
			cleanups.push(() => releaseStage(sealed));
			ok(tryWithGates([family], gates => replaceOwned(gates, writer, sealed, writer.receipt.version)));
			current();
		});
	});

	describe("prepared binding", () => {
		it("a prepared binding takes no lease and no reservation", async () => {
			const { file, sessionId } = live("prepared.jsonl");
			const prepared = ok(await prepareWriterBinding({ path: file, sessionId, mode: "owner" }));
			cleanups.push(() => prepared.release());
			expect(runNsChildSync(childBinding(file, sessionId, `say(writer.state); ns.releaseWriter(writer);`))).toEqual([
				"writable",
			]);
			const reservation = reserved(sessionId);
			cleanups.push(() => reservation.release());
			const writer = ok(acquirePreparedBinding(prepared, { reservation }));
			releaseWriter(writer);
		});

		it("acquire is synchronous and busy while another holder has the lease", async () => {
			const { file, sessionId } = live("acquire-busy.jsonl");
			const prepared = ok(await prepareWriterBinding({ path: file, sessionId, mode: "owner" }));
			const holder = spawnNsChild(`
const fam = ns.resolveFamily(${JSON.stringify(file)}, "mutate");
const lease = ns.tryWithGates([fam], gates => nsSlots.acquireSlotLease(gates, fam));
say(ns.isRefusal(lease) ? lease : "held");
await waitLine();
lease.release();`);
			const reservation = reserved(sessionId);
			cleanups.push(() => reservation.release());
			try {
				expect(await holder.next()).toBe("held");
				const result = acquirePreparedBinding(prepared, { reservation });
				expect(result instanceof Promise).toBe(false);
				expect(result).toEqual({ kind: "busy", path: file });
			} finally {
				holder.send("done");
				expect(await holder.finish()).toBe(0);
			}
		});

		it("an append by another writer between prepare and acquire makes acquire return changed", async () => {
			const { file, sessionId, initial } = live("moved.jsonl");
			const prepared = ok(await prepareWriterBinding({ path: file, sessionId, mode: "owner" }));
			expect(prepared.version).toEqual(proofOf(initial));
			runNsChildSync(
				childBinding(
					file,
					sessionId,
					`ns.appendOwned(writer, Buffer.from(${JSON.stringify(message(2))})); ns.releaseWriter(writer);`,
				),
			);
			expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2));
			const reservation = reserved(sessionId);
			cleanups.push(() => reservation.release());
			expect(changedReason(acquirePreparedBinding(prepared, { reservation }))).toStartWith("decision-moved");
			// Control: a fresh preparation binds at the new version.
			const fresh = ok(await prepareWriterBinding({ path: file, sessionId, mode: "owner" }));
			const writer = ok(acquirePreparedBinding(fresh, { reservation }));
			expect(writer.receipt.version).toEqual(proofOf(initial + message(2)));
			releaseWriter(writer);
		});

		it("a preparation is single use", async () => {
			const { file, sessionId } = live("single.jsonl");
			const prepared = ok(await prepareWriterBinding({ path: file, sessionId, mode: "owner" }));
			const reservation = reserved(sessionId);
			cleanups.push(() => reservation.release());
			releaseWriter(ok(acquirePreparedBinding(prepared, { reservation })));
			expect(() => acquirePreparedBinding(prepared, { reservation })).toThrow(JournalNsUsageError);
		});

		it("a title update that crashed between prepare and acquire makes acquire return changed", async () => {
			const { file, sessionId, initial } = live("title-crash.jsonl", id => titleSlot("old") + sessionHeader(id));
			const prepared = ok(await prepareWriterBinding({ path: file, sessionId, mode: "owner" }));
			const identity = identityOf(file);
			const child = spawnNsChild(
				childBinding(
					file,
					sessionId,
					`nsHooks.__setJournalNsHooksForTests({ afterWritePending: ${stopAt("pending")} });
ns.updateTitleOwned(writer, { offset: 0, bytes: Buffer.from(${JSON.stringify(titleSlot("new"))}) });`,
				),
			);
			expect(await child.next()).toBe("pending");
			await child.kill();
			// Same name, identity, length, installation and confirmed version: only the pending record differs.
			expect(identityOf(file)).toEqual(identity);
			expect(fs.readFileSync(file, "utf8")).toBe(initial);
			expect(recordOf(file).write).toMatchObject({ kind: "title" });
			const reservation = reserved(sessionId);
			cleanups.push(() => reservation.release());
			expect(changedReason(acquirePreparedBinding(prepared, { reservation }))).toStartWith("pending-intent");
			// A fresh preparation resolves the intent first.
			const fresh = ok(await prepareWriterBinding({ path: file, sessionId, mode: "owner" }));
			expect(recordOf(file).write).toBeUndefined();
			releaseWriter(ok(acquirePreparedBinding(fresh, { reservation })));
		});
	});

	describe("backups", () => {
		function migration(): OfflineMigration {
			const held = acquireOfflineMigration();
			if (isRefusal(held)) throw new Error(JSON.stringify(held));
			cleanups.push(() => held.release());
			return held;
		}

		/** A live journal that was bound and appended, then renamed by a raw rename to `<primary>.<n>.bak`. */
		async function renamedToBackup(name: string) {
			const { file, sessionId, initial } = live(name);
			const writer = await bound(file, sessionId);
			ok(appendOwned(writer, bytes(message(2))));
			releaseWriter(writer);
			const backup = `${file}.1.bak`;
			fs.renameSync(file, backup);
			return { primary: file, backup, sessionId, text: initial + message(2) };
		}

		async function candidates(primary: string): Promise<readonly BackupCandidate[]> {
			const listed = ok(await admitBackupRecovery(primary));
			return listed.candidates;
		}

		function recover(primary: string, sessionId: string, backup: BackupCandidate): PublishReceipt | NsRefusal {
			const family = mutableFamily(primary);
			const reservation = reserved(sessionId);
			const sealed = sealedStage(family, fs.readFileSync(backup.path));
			try {
				return tryWithGates([family], gates =>
					publishAbsent(gates, family, sealed, {
						kind: "journal",
						sessionId,
						reservation,
						reason: "backup-recovery",
						backup,
					}),
				);
			} finally {
				releaseStage(sealed);
				reservation.release();
			}
		}

		it("admitBackupRecovery promotes nothing without an authoritative record and lists every candidate", async () => {
			const { primary, backup, text } = await renamedToBackup("many.jsonl");
			const second = `${primary}.2.bak`;
			fs.copyFileSync(backup, second);
			fs.writeFileSync(path.join(scratch.dir, "unrelated.jsonl.1.bak"), "x\n");
			const listed = await candidates(primary);
			expect(listed.map(candidate => [candidate.path, candidate.provenance])).toEqual([
				[backup, "unproven"],
				[second, "unproven"],
			]);
			expect(listed[0]!.proof).toEqual(proofOf(text));
			expect(fs.existsSync(primary)).toBe(false);
		});

		for (const fail of ["none", "open", "read"] as const) {
			it(
				fail === "none"
					? "control: with no fault every candidate is listed and none is refused"
					: fail === "open"
						? "a candidate that cannot be opened is listed as refused with its error"
						: "a candidate that cannot be read in full is listed as refused with its error",
				async () => {
					const { primary, backup } = await renamedToBackup(`refused-${fail}.jsonl`);
					const second = `${primary}.2.bak`;
					fs.copyFileSync(backup, second);
					const realOpen = fs.openSync.bind(fs);
					let openFaults = 0;
					const open = spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
						if (fail === "open" && openFaults === 0 && path.resolve(target.toString()) === second) {
							openFaults++;
							throw Object.assign(new Error("the fixture's open was denied"), { code: "EACCES" });
						}
						return Reflect.apply(realOpen, fs, [target, ...rest]);
					}) as typeof fs.openSync);
					const read = fail === "read" ? failNextRead() : undefined;
					let listed: Awaited<ReturnType<typeof admitBackupRecovery>>;
					try {
						listed = await admitBackupRecovery(primary);
					} finally {
						open.mockRestore();
						read?.restore();
					}
					const { candidates: found, refused } = ok(listed);
					const paths = found.map(candidate => candidate.path);
					if (fail === "none") {
						expect(paths).toEqual([backup, second]);
						return;
					}
					expect({ faults: openFaults + (read?.faults() ?? 0), paths, refused }).toEqual({
						faults: 1,
						paths: fail === "open" ? [backup] : [second],
						refused: [
							fail === "open"
								? { kind: "io", path: second, code: "EACCES", message: "the fixture's open was denied" }
								: { kind: "io", path: backup, code: "EIO", message: "the fixture's read failed" },
						],
					});
				},
			);
		}

		it("recordBackupRecovery of a backup that cannot be read in full names the read's error", async () => {
			const { primary, backup } = await renamedToBackup("record-read.jsonl");
			const read = failNextRead();
			let value: Awaited<ReturnType<typeof recordBackupRecovery>>;
			try {
				value = await recordBackupRecovery(migration(), primary, backup);
			} finally {
				read.restore();
			}
			expect({ faults: read.faults(), value }).toEqual({
				faults: 1,
				value: {
					kind: "changed",
					path: backup,
					reason: expect.stringMatching(
						/^the backup could not be read in full \(io at .*record-read\.jsonl\.1\.bak: EIO the fixture's read failed\)$/,
					),
				},
			});
			expect(recordOf(primary).recovery).toBeUndefined();
		});

		it("a primary renamed to a .bak name is unproven and backup-recovery refuses it", async () => {
			const { primary, backup, sessionId, text } = await renamedToBackup("renamed.jsonl");
			const [candidate] = await candidates(primary);
			expect(candidate).toMatchObject({ path: backup, provenance: "unproven", identity: identityOf(backup) });
			expect(recover(primary, sessionId, candidate!)).toMatchObject({ kind: "changed" });
			expect(fs.existsSync(primary)).toBe(false);
			expect(fs.readFileSync(backup, "utf8")).toBe(text);
		});

		it("recordBackupRecovery under the offline migration lock makes that backup recorded", async () => {
			const { primary, backup } = await renamedToBackup("recorded.jsonl");
			const incarnation = recordOf(primary).incarnation;
			expect(await candidates(primary)).toMatchObject([{ path: backup, provenance: "unproven" }]);
			const recorded = ok(await recordBackupRecovery(migration(), primary, backup));
			expect(recordOf(primary).recovery).toMatchObject({ operationId: recorded.operationId, incarnation });
			const [candidate] = await candidates(primary);
			expect(candidate).toMatchObject({ path: backup, provenance: "recorded", identity: identityOf(backup) });
		});

		it("backup-recovery of a recorded candidate publishes a copy at the absent primary, keeps the backup, keeps the recorded incarnation and settles the recovery record", async () => {
			const { primary, backup, sessionId, text } = await renamedToBackup("recovered.jsonl");
			const incarnation = recordOf(primary).incarnation;
			ok(await recordBackupRecovery(migration(), primary, backup));
			const [candidate] = await candidates(primary);
			const receipt = ok(recover(primary, sessionId, candidate!));
			expect(fs.readFileSync(primary, "utf8")).toBe(text);
			expect(fs.readFileSync(backup, "utf8")).toBe(text);
			expect(identityOf(primary)).not.toEqual(identityOf(backup));
			const record = recordOf(primary);
			expect(record).toMatchObject({
				disposition: "active",
				incarnation,
				installation: { id: receipt.installation },
			});
			expect(record.recovery).toBeUndefined();
		});

		it("a recorded backup whose bytes changed afterwards is unproven", async () => {
			const { primary, backup } = await renamedToBackup("changed.jsonl");
			ok(await recordBackupRecovery(migration(), primary, backup));
			fs.appendFileSync(backup, message(3));
			const [candidate] = await candidates(primary);
			expect(candidate).toMatchObject({ path: backup, provenance: "unproven" });
		});

		it("recordBackupRecovery refuses a present primary, a held slot lease or a pending retirement", async () => {
			const held = migration();
			const present = live("present.jsonl");
			fs.writeFileSync(`${present.file}.1.bak`, present.initial);
			expect(await recordBackupRecovery(held, present.file, `${present.file}.1.bak`)).toEqual({
				kind: "occupied",
				path: present.file,
			});
			const leased = await renamedToBackup("leased.jsonl");
			const holder = spawnNsChild(`
const fam = ns.resolveFamily(${JSON.stringify(leased.primary)}, "mutate");
const lease = ns.tryWithGates([fam], gates => nsSlots.acquireSlotLease(gates, fam));
say(ns.isRefusal(lease) ? lease : "held");
await waitLine();
lease.release();`);
			try {
				expect(await holder.next()).toBe("held");
				expect(await recordBackupRecovery(held, leased.primary, leased.backup)).toEqual({
					kind: "busy",
					path: leased.primary,
				});
			} finally {
				holder.send("done");
				expect(await holder.finish()).toBe(0);
			}
			const retiring = await renamedToBackup("retiring.jsonl");
			rewriteRecord(mutableFamily(retiring.primary), record => ({
				...bodyOf(record),
				disposition: "retire-pending",
			}));
			expect(await recordBackupRecovery(held, retiring.primary, retiring.backup)).toMatchObject({ kind: "changed" });
			expect(recordOf(retiring.primary).recovery).toBeUndefined();
		});

		it("recovery into a never-allocated slot settles after a reopen", async () => {
			const sessionId = randomUUID();
			const primary = path.join(scratch.dir, "never-bound.jsonl");
			const backup = `${primary}.1.bak`;
			const text = sessionHeader(sessionId) + message(1);
			fs.writeFileSync(backup, text);
			const recorded = ok(await recordBackupRecovery(migration(), primary, backup));
			const pending = recordOf(primary);
			expect(pending).toMatchObject({
				disposition: "recovery-pending",
				recovery: { operationId: recorded.operationId },
			});
			// An ordinary publication at that name between the two refuses.
			const family = mutableFamily(primary);
			const reservation = reserved(sessionId);
			const sealed = sealedStage(family, text);
			try {
				expect(
					tryWithGates([family], gates =>
						publishAbsent(gates, family, sealed, { kind: "journal", sessionId, reservation, reason: "create" }),
					),
				).toMatchObject({ kind: "needs-recovery" });
			} finally {
				releaseStage(sealed);
				reservation.release();
			}
			// A fresh process lists the candidate as recorded and publishes it.
			const [result] = runNsChildSync(`
const listed = await ns.admitBackupRecovery(${JSON.stringify(primary)});
const candidate = listed.candidates.find(c => c.provenance === "recorded");
const fam = ns.resolveFamily(${JSON.stringify(primary)}, "mutate");
const reservation = reserveOrStop(${JSON.stringify(sessionId)});
const stage = ns.createStage(fam);
const copy = fs.readFileSync(candidate.path);
fs.writeSync(stage.fd, copy, 0, copy.length, 0);
const sealed = ns.sealStageSync(stage);
const receipt = ns.tryWithGates([fam], gates => ns.publishAbsent(gates, fam, sealed, { kind: "journal", sessionId: ${JSON.stringify(sessionId)}, reservation, reason: "backup-recovery", backup: candidate }));
ns.releaseStage(sealed);
say(receipt);`);
			expect(result).toMatchObject({ path: primary, incarnation: pending.incarnation });
			expect(fs.readFileSync(primary, "utf8")).toBe(text);
			const settled = recordOf(primary);
			expect(settled).toMatchObject({ disposition: "active", incarnation: pending.incarnation });
			expect(result).toMatchObject({ installation: settled.installation!.id });
		});

		it("recordBackupRecovery refuses a slot retired by delete and a slot retired by a move, and backup-recovery publication at that slot refuses too", async () => {
			for (const reason of ["delete", "move-cleanup"] as const) {
				const { primary, backup, sessionId } = await renamedToBackup(`retired-${reason}.jsonl`);
				const held = migration();
				// The recovery record was written before the retirement settled.
				ok(await recordBackupRecovery(held, primary, backup));
				const [candidate] = await candidates(primary);
				expect(candidate).toMatchObject({ provenance: "recorded" });
				rewriteRecord(mutableFamily(primary), record => {
					const { recovery: _recovery, installation: _installation, version: _version, ...rest } = bodyOf(record);
					return {
						...rest,
						disposition: "retired",
						retired: { incarnation: record.incarnation!, reason, operationId: randomUUID() },
					};
				});
				expect(await recordBackupRecovery(held, primary, backup)).toMatchObject({ kind: "changed" });
				expect(recover(primary, sessionId, candidate!)).toMatchObject({ kind: "changed" });
				expect(fs.existsSync(primary)).toBe(false);
				for (const cleanup of cleanups.splice(0).reverse()) cleanup();
			}
		});

		it("a backup recovery neither records into nor publishes at a slot a stopped move reserved", async () => {
			const sessionId = randomUUID();
			const src = path.join(scratch.dir, "moving.jsonl");
			publishJournal(src, sessionId, sessionHeader(sessionId) + message(1));
			const dst = path.join(scratch.domain("dest").dir, "moving.jsonl");
			// The mover stops inside its drain, after the preparation commit reserved the destination slot.
			const mover = spawnNsChild(
				childBinding(
					src,
					sessionId,
					`const settled = await ns.moveOwnedNoReplace({
	writer, destination: ${JSON.stringify(dst)}, reservation, drainAtSource: async () => (${stopAt("prepared")})(),
});
say({ settled: settled.disposition, diagnostics: settled.diagnostics });`,
				),
			);
			expect(await mover.next()).toBe("prepared");
			await mover.kill();
			expect(recordOf(dst)).toMatchObject({
				disposition: "vacant",
				move: { role: "destination", phase: "prepared" },
			});
			const family = mutableFamily(dst);
			// Control: an ordinary publication honours the reservation.
			{
				const reservation = reserved(sessionId);
				const sealed = sealedStage(family, sessionHeader(sessionId));
				try {
					expect(
						tryWithGates([family], gates =>
							publishAbsent(gates, family, sealed, {
								kind: "journal",
								sessionId,
								reservation,
								reason: "create",
							}),
						),
					).toMatchObject({
						kind: "needs-recovery",
						reason: "an interrupted move reserved this slot; its recovery settles it",
					});
				} finally {
					releaseStage(sealed);
					reservation.release();
				}
			}
			expect(fs.existsSync(dst)).toBe(false);
			const backup = `${dst}.1.bak`;
			fs.writeFileSync(backup, sessionHeader(sessionId) + message(9));
			const recorded = await recordBackupRecovery(migration(), dst, backup);
			if (!isRefusal(recorded)) {
				const candidate = (await candidates(dst)).find(found => found.provenance === "recorded");
				if (candidate) recover(dst, sessionId, candidate);
			}
			expect(recorded).toMatchObject({ kind: "changed" });
			expect(fs.existsSync(dst)).toBe(false);
		});

		it("a recorded backup recovery refuses at publication once its slot carries a move redirect", async () => {
			const { primary, backup, sessionId } = await renamedToBackup("redirected.jsonl");
			const held = migration();
			ok(await recordBackupRecovery(held, primary, backup));
			const [candidate] = await candidates(primary);
			expect(candidate).toMatchObject({ provenance: "recorded" });
			// After the recovery was recorded, the slot became the source of a committed move (a record written before the
			// commit marked its source read-only): another slot holds the journal's authority now.
			const family = mutableFamily(primary);
			rewriteRecord(family, record => ({
				...bodyOf(record),
				move: {
					operationId: randomUUID(),
					role: "source",
					phase: "destination-active",
					sessionId,
					source: {
						path: primary,
						slotKey: family.slotKey,
						incarnation: record.incarnation!,
						installation: record.installation!.id,
						version: record.version!,
					},
					destination: { path: path.join(scratch.domain("moved").dir, "redirected.jsonl"), slotKey: "redirected" },
				},
			}));
			expect(await recordBackupRecovery(held, primary, backup)).toMatchObject({ kind: "changed" });
			expect(recover(primary, sessionId, candidate!)).toMatchObject({ kind: "changed" });
			expect(fs.existsSync(primary)).toBe(false);
		});
	});

	describe("first installation", () => {
		function migration(): OfflineMigration {
			const held = acquireOfflineMigration();
			if (isRefusal(held)) throw new Error(JSON.stringify(held));
			cleanups.push(() => held.release());
			return held;
		}

		/** A directory written before the module: plain files, no `.omp-ns`. */
		function legacy(name: string, files: Record<string, string>): string {
			const dir = path.join(scratch.root, name);
			fs.mkdirSync(dir);
			for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
			return dir;
		}

		it("registerFirstInstallation records a legacy journal without changing its bytes", async () => {
			const sessionId = randomUUID();
			const file = path.join(scratch.dir, "raw.jsonl");
			const text = sessionHeader(sessionId) + message(1);
			fs.writeFileSync(file, text);
			const identity = identityOf(file);
			const held = migration();
			const receipt = ok(await registerFirstInstallation(held, file, sessionId));
			expect(receipt).toMatchObject({ sessionId, identity, version: proofOf(text) });
			expect(fs.readFileSync(file, "utf8")).toBe(text);
			expect(identityOf(file)).toEqual(identity);
			expect(recordOf(file)).toMatchObject({
				disposition: "active",
				installation: { reason: "first-installation" },
			});
			// The offline migration handle is required.
			held.release();
			await expect(registerFirstInstallation(held, file, sessionId)).rejects.toThrow(JournalNsUsageError);
			const writer = await bound(file, sessionId);
			ok(appendOwned(writer, bytes(message(2))));
		});

		it("a legacy directory is read-only until its migration, which registers every verified journal", async () => {
			const [a, b] = [randomUUID(), randomUUID()];
			const texts = { "a.jsonl": sessionHeader(a) + message(1), "b.jsonl": titleSlot("b") + sessionHeader(b) };
			const dir = legacy("legacy", { ...texts, "notes.txt": "n\n" });
			expect(resolveFamily(path.join(dir, "a.jsonl"), "mutate")).toMatchObject({ kind: "lock-domain-unavailable" });
			const report = ok(await initializeExistingDirectory(dir, "sessions", migration()));
			expect(report).toEqual({
				dir,
				state: "ready",
				registered: [path.join(dir, "a.jsonl"), path.join(dir, "b.jsonl")],
				blocked: [],
			});
			expect(fs.readFileSync(path.join(dir, "a.jsonl"), "utf8")).toBe(texts["a.jsonl"]);
			expect(fs.readFileSync(path.join(dir, "b.jsonl"), "utf8")).toBe(texts["b.jsonl"]);
			const writer = await bound(path.join(dir, "b.jsonl"), b);
			ok(appendOwned(writer, bytes(message(1))));
		});

		it("an unreadable legacy header stays blocked and read-only, and an interrupted initialization resumes", async () => {
			const a = randomUUID();
			const dir = legacy("interrupted", { "a.jsonl": sessionHeader(a), "b.jsonl": "not json\n" });
			// An earlier run stopped after creating the metadata directory and before its registry.
			fs.mkdirSync(path.join(dir, NS_DIR), { mode: 0o700 });
			const first = ok(await initializeExistingDirectory(dir, "sessions", migration()));
			expect(first).toEqual({
				dir,
				state: "initializing",
				registered: [path.join(dir, "a.jsonl")],
				blocked: [{ path: path.join(dir, "b.jsonl"), reason: "the journal header is not JSON" }],
			});
			expect(fs.readFileSync(path.join(dir, "b.jsonl"), "utf8")).toBe("not json\n");
			expect(resolveFamily(path.join(dir, "a.jsonl"), "mutate")).toMatchObject({ kind: "lock-domain-unavailable" });
			const registry = fs.readFileSync(nsPath(dir, "registry"), "utf8");
			const recordA = recordText(path.join(dir, "a.jsonl"));
			for (const cleanup of cleanups.splice(0).reverse()) cleanup();
			// The operator repairs the header; the rerun resumes the same inventory.
			const b = randomUUID();
			fs.writeFileSync(path.join(dir, "b.jsonl"), sessionHeader(b));
			const second = ok(await initializeExistingDirectory(dir, "sessions", migration()));
			expect(second.state).toBe("ready");
			expect(JSON.parse(fs.readFileSync(nsPath(dir, "registry"), "utf8"))).toMatchObject({
				registryId: JSON.parse(registry).registryId,
				state: "ready",
			});
			expect(recordText(path.join(dir, "a.jsonl"))).toBe(recordA);
			expect(recordOf(path.join(dir, "b.jsonl"))).toMatchObject({ disposition: "active", sessionId: b });
		});
	});

	describe("live-entry probe", () => {
		function probe(dir: string, exclude: readonly WriterBinding[] = []) {
			const ref = resolveDirectory(dir, "mutate");
			if (isRefusal(ref)) throw new Error(JSON.stringify(ref));
			return tryWithGates([ref], gates => probeLiveEntries(gates, dir, exclude));
		}

		it("reports a held slot lease, a live stage owner, a pending append intent and a tree intent, each by path", async () => {
			const held = live("held.jsonl");
			const writer = await bound(held.file, held.sessionId);
			const stage = createStage({ dir: scratch.dir });
			if (isRefusal(stage)) throw new Error(JSON.stringify(stage));
			const stageDir = path.dirname(stagePathOf(stage));
			cleanups.push(() => releaseStage(stage));
			const pending = live("pending.jsonl");
			const child = spawnNsChild(
				childBinding(
					pending.file,
					pending.sessionId,
					`nsHooks.__setJournalNsHooksForTests({ afterWritePending: ${stopAt("pending")} });
ns.appendOwned(writer, Buffer.from(${JSON.stringify(message(2))}));`,
				),
			);
			expect(await child.next()).toBe("pending");
			await child.kill();
			const operationId = recordOf(pending.file).write!.operationId;
			const intent = nsPath(scratch.dir, "tree-intents", "op-1");
			fs.writeFileSync(intent, "{}\n");
			expect(probe(scratch.dir)).toEqual({
				kind: "live",
				entries: [
					{ path: held.file, why: "slot-lease", state: "held" },
					{ path: pending.file, why: "pending-intent", state: "held", operationId },
					{ path: stageDir, why: "stage-owner", state: "held" },
					{ path: intent, why: "tree-intent", state: "held", operationId: "op-1" },
				],
			});
			releaseWriter(writer);
		});

		it("a lease held by a binding in exclude is not live", async () => {
			const { file, sessionId } = live("excluded.jsonl");
			const writer = await bound(file, sessionId);
			expect(probe(scratch.dir)).toEqual({
				kind: "live",
				entries: [{ path: file, why: "slot-lease", state: "held" }],
			});
			expect(probe(scratch.dir, [writer])).toEqual({ kind: "idle" });
		});

		it("an uninitialized directory is idle", () => {
			const dir = path.join(scratch.dir, "plain");
			fs.mkdirSync(dir);
			fs.writeFileSync(path.join(dir, "file.txt"), "x");
			expect(probe(dir)).toEqual({ kind: "idle" });
		});

		it("a token that does not cover dir throws a usage error", () => {
			const other = scratch.domain("other").dir;
			const ref = resolveDirectory(scratch.dir, "mutate");
			if (isRefusal(ref)) throw new Error(JSON.stringify(ref));
			expect(() => tryWithGates([ref], gates => probeLiveEntries(gates, other))).toThrow(JournalNsUsageError);
		});

		it("an unreadable decision record is an unknown entry", () => {
			const { file } = live("unreadable.jsonl");
			fs.writeFileSync(decisionRecordOf(scratch.dir, "unreadable.jsonl").file, "{");
			expect(probe(scratch.dir)).toEqual({
				kind: "live",
				entries: [{ path: file, why: "pending-intent", state: "unknown" }],
			});
		});
	});
});
