import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import {
	admitProducer,
	appendOwned,
	type BindingReceipt,
	bindWriter,
	classifySlotScope,
	createInitializedDirectory,
	createStage,
	type DirectoryRef,
	type FamilyRef,
	type GateTarget,
	handOverWriter,
	isRefusal,
	JournalNsUsageError,
	NS_DIR,
	type NsRefusal,
	type ProducerCapability,
	type PublishReceipt,
	publishAbsent,
	recoverPublishReceipt,
	releaseStage,
	releaseWriter,
	removeLifecycleMark,
	replaceOwned,
	resolveBinding,
	resolveDirectory,
	retireOwned,
	type SealedStage,
	sealStage,
	selectForDelete,
	tryWithGates,
	type Unknown,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import {
	type DecisionBody,
	type DecisionRecord,
	type MoveRecord,
	readDecision,
	writeDecision,
} from "../../../src/session/journal-ns/decision-record";
import { domainUnderGate } from "../../../src/session/journal-ns/gates";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { classifyNameUnder } from "../../../src/session/journal-ns/names";
import { __setJournalNsNativeForTests, defaultJournalNsNative } from "../../../src/session/journal-ns/native";
import {
	decisionRecordOf,
	mutableFamily,
	publishJournal,
	replacePublished,
	reserved,
	sealedStage,
	sessionHeader,
	spawnNsChild,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";

function message(n: number): string {
	return `${JSON.stringify({ type: "message", n })}\n`;
}

function ok<T extends object>(value: T | NsRefusal | Unknown): T {
	if (isRefusal(value) || ("kind" in value && value.kind === "unknown")) {
		throw new Error(`refused: ${JSON.stringify(value)}`);
	}
	return value as T;
}

function errno(code: string): Error {
	return Object.assign(new Error(code), { code });
}

/** The error a fault injection raises, as the file system raises one; its message does not name its code. */
function fault(code: string, what: string): Error {
	return Object.assign(new Error(`the fixture's ${what} failed`), { code });
}

/** A refusal's kind and reason, or `retired`. */
function refusalOf(value: unknown): { kind: string; reason?: string } {
	if (!isRefusal(value)) return { kind: "retired" };
	return { kind: value.kind, reason: "reason" in value ? String(value.reason) : undefined };
}

/**
 * Spy on `fs[method]`: the first call whose resolved path and options `matches` accepts throws EIO ("the fixture's
 * read failed"); every other call runs.
 */
function failFirstCall(
	method: "readFileSync" | "lstatSync",
	matches: (file: string, options: unknown) => boolean,
): { readonly faults: () => number; restore(): void } {
	const real = Reflect.get(fs, method) as (...args: unknown[]) => unknown;
	let faults = 0;
	const spy = spyOn(fs, method).mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
		if (faults === 0 && typeof file !== "number" && matches(path.resolve(file.toString()), options)) {
			faults++;
			throw fault("EIO", "read");
		}
		return Reflect.apply(real, fs, [file, options]);
	}) as never);
	return { faults: () => faults, restore: () => spy.mockRestore() };
}

/** `nameState`'s stat: a `bigint` lstat. */
function isBigintStat(options: unknown): boolean {
	return typeof options === "object" && options !== null && "bigint" in options && options.bigint === true;
}

/** The native seam: the first open of `dir` while `armed()` is true throws EIO ("the fixture's directory open failed"). */
function failDirectoryOpen(dir: string, armed: () => boolean): { readonly faults: () => number; restore(): void } {
	let faults = 0;
	__setJournalNsNativeForTests({
		openDirectory: target => {
			if (faults === 0 && armed() && path.resolve(target) === path.resolve(dir)) {
				faults++;
				throw fault("EIO", "directory open");
			}
			return defaultJournalNsNative.openDirectory(target);
		},
	});
	return { faults: () => faults, restore: () => __setJournalNsNativeForTests(undefined) };
}

/** The reason of a `changed` refusal; anything else fails the row. */
function changedReason(value: unknown): string {
	if (!isRefusal(value) || value.kind !== "changed") throw new Error(`not changed: ${JSON.stringify(value)}`);
	return value.reason;
}

function directory(dir: string): DirectoryRef {
	const ref = resolveDirectory(dir, "mutate");
	if (isRefusal(ref)) throw new Error(JSON.stringify(ref));
	return ref;
}

/** A journal a row published: its session, name, family and (a managed child) its producer's capability. */
interface Live {
	readonly sessionId: string;
	readonly file: string;
	readonly initial: string;
	readonly family: FamilyRef;
	readonly admission?: ProducerCapability;
}

describe("journal-ns retirement", () => {
	let scratch: TmpDomain;
	let never: string;
	const cleanups: (() => void)[] = [];

	beforeEach(() => {
		scratch = tmpDomain();
		never = path.join(scratch.root, "never");
	});

	afterEach(() => {
		__setJournalNsHooksForTests(undefined);
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		scratch.remove();
	});

	function live(file: string, text?: string, admission?: ProducerCapability): Live {
		const sessionId = randomUUID();
		const initial = text ?? sessionHeader(sessionId) + message(1);
		publishJournal(file, sessionId, initial, admission);
		return { sessionId, file, initial, family: mutableFamily(file), admission };
	}

	async function bound(
		file: string,
		sessionId: string,
		mode: "owner" | "maintenance",
		admission?: ProducerCapability,
	): Promise<WriterBinding> {
		const reservation = reserved(sessionId);
		cleanups.push(() => reservation.release());
		const writer = ok(
			await bindWriter({ path: file, sessionId, reservation, mode, ...(admission ? { admission } : {}) }),
		);
		cleanups.push(() => releaseWriter(writer));
		return writer;
	}

	function recordOf(file: string): DecisionRecord {
		return decisionRecordOf(path.dirname(file), path.basename(file)).record;
	}

	function rewriteRecord(family: FamilyRef, body: (record: DecisionRecord) => DecisionBody): void {
		ok(
			tryWithGates([family], gates => {
				const domain = domainUnderGate(gates, family);
				const slot = domain.slots.get(family.slotKey)!;
				const record = readDecision(domain, slot);
				if (isRefusal(record)) return record;
				return writeDecision(domain, slot, record, body(record), randomUUID());
			}),
		);
	}

	async function deleteNow(file: string, sessionId: string) {
		const selection = ok(await selectForDelete(file, sessionId));
		const writer = await bound(file, sessionId, "maintenance");
		return tryWithGates([mutableFamily(file)], gates => retireOwned(gates, writer, { kind: "delete", selection }));
	}

	/** A child that selects and binds `file` for deletion, sets `hook` to stop there, and retires. */
	function stoppedDelete(file: string, sessionId: string, hook: "afterRetireIntent" | "afterRetireUnlink") {
		return spawnNsChild(`
const FILE = ${JSON.stringify(file)};
const ID = ${JSON.stringify(sessionId)};
const fam = ns.resolveFamily(FILE, "mutate");
const selection = await ns.selectForDelete(FILE, ID);
if (ns.isRefusal(selection)) { say({ refused: selection }); process.exit(0); }
const reservation = reserveOrStop(ID);
const writer = await ns.bindWriter({ path: FILE, sessionId: ID, reservation, mode: "maintenance" });
if (ns.isRefusal(writer)) { say({ refused: writer }); process.exit(0); }
nsHooks.__setJournalNsHooksForTests({ ${hook}: () => { say("stopped"); holdUntilFile(${JSON.stringify(never)}); } });
say(ns.tryWithGates([fam], gates => ns.retireOwned(gates, writer, { kind: "delete", selection })));`);
	}

	describe("W2", () => {
		it("a retirement is recorded before the unlink and settled after it", async () => {
			const { file, sessionId } = live(path.join(scratch.dir, "w2.jsonl"));
			const incarnation = recordOf(file).incarnation;
			const seen: string[] = [];
			__setJournalNsHooksForTests({
				afterRetireIntent: () => seen.push(`${recordOf(file).disposition} ${fs.existsSync(file)}`),
				afterRetireUnlink: () => seen.push(`${recordOf(file).disposition} ${fs.existsSync(file)}`),
			});
			const retired = ok(await deleteNow(file, sessionId));
			expect(seen).toEqual(["retire-pending true", "retire-pending false"]);
			expect(retired).toMatchObject({ incarnation, reason: "delete" });
			expect(recordOf(file)).toMatchObject({ disposition: "retired", retired });
			expect(fs.existsSync(file)).toBe(false);
		});

		it("a stop after the intent with the source present cancels or retries", async () => {
			const { file, sessionId, initial } = live(path.join(scratch.dir, "cancel.jsonl"));
			const child = stoppedDelete(file, sessionId, "afterRetireIntent");
			expect(await child.next()).toBe("stopped");
			await child.kill();
			expect(recordOf(file).disposition).toBe("retire-pending");
			// The exact file is still at the name: the restart lookup cancels the intent and keeps it active.
			const resolution = await resolveBinding(mutableFamily(file));
			expect(resolution).toMatchObject({ kind: "active" });
			expect(recordOf(file).disposition).toBe("active");
			expect(recordOf(file).retired).toBeUndefined();
			expect(fs.readFileSync(file, "utf8")).toBe(initial);
			// An authorized retire operation retries from the start.
			ok(await deleteNow(file, sessionId));
			expect(fs.existsSync(file)).toBe(false);
		});

		it("a stop after the unlink before settlement finalizes retired with its evidence", async () => {
			const { file, sessionId } = live(path.join(scratch.dir, "finalize.jsonl"));
			const before = recordOf(file);
			const child = stoppedDelete(file, sessionId, "afterRetireUnlink");
			expect(await child.next()).toBe("stopped");
			await child.kill();
			expect(fs.existsSync(file)).toBe(false);
			expect(recordOf(file).disposition).toBe("retire-pending");
			const resolution = await resolveBinding(mutableFamily(file));
			expect(resolution).toMatchObject({
				kind: "vacant",
				why: "retired",
				retired: { incarnation: before.incarnation, reason: "delete" },
			});
			expect(recordOf(file)).toMatchObject({
				disposition: "retired",
				incarnation: before.incarnation,
				installation: before.installation,
			});
		});

		it("a different occupant while pending is needs-recovery", async () => {
			const { file, sessionId } = live(path.join(scratch.dir, "occupant.jsonl"));
			const child = stoppedDelete(file, sessionId, "afterRetireIntent");
			expect(await child.next()).toBe("stopped");
			await child.kill();
			const foreign = `${sessionHeader(sessionId)}${message(7)}`;
			fs.writeFileSync(`${file}.tmp`, foreign);
			replacePublished(`${file}.tmp`, file);
			const pending = recordOf(file);
			expect(await resolveBinding(mutableFamily(file))).toMatchObject({ kind: "needs-recovery" });
			expect(fs.readFileSync(file, "utf8")).toBe(foreign);
			expect(recordOf(file)).toEqual(pending);
		});

		it("pending retirement blocks publication, append and replace at that slot", async () => {
			const { file, sessionId, family } = live(path.join(scratch.dir, "blocks.jsonl"));
			const writer = await bound(file, sessionId, "owner");
			rewriteRecord(family, record => ({
				...record,
				disposition: "retire-pending",
				retired: { incarnation: record.incarnation!, reason: "delete", operationId: randomUUID() },
			}));
			expect(appendOwned(writer, Buffer.from(message(2)))).toMatchObject({ kind: "changed" });
			const successor = sealedStage(family, sessionHeader(sessionId));
			cleanups.push(() => releaseStage(successor));
			expect(
				tryWithGates([family], gates => replaceOwned(gates, writer, successor, writer.receipt.version)),
			).toMatchObject({ kind: "changed" });
			releaseWriter(writer);
			fs.unlinkSync(file);
			const id = randomUUID();
			const reservation = reserved(id);
			cleanups.push(() => reservation.release());
			const stage = sealedStage(family, sessionHeader(id));
			cleanups.push(() => releaseStage(stage));
			expect(
				tryWithGates([family], gates =>
					publishAbsent(gates, family, stage, {
						kind: "journal",
						sessionId: id,
						reservation,
						reason: "create",
					}),
				),
			).toMatchObject({ kind: "needs-recovery" });
			expect(fs.existsSync(file)).toBe(false);
		});

		it("a settled retirement allows a fresh incarnation that an old handle cannot reach", async () => {
			const { file, sessionId } = live(path.join(scratch.dir, "fresh.jsonl"));
			const old = recordOf(file).incarnation;
			const selection = ok(await selectForDelete(file, sessionId));
			const writer = await bound(file, sessionId, "maintenance");
			ok(tryWithGates([mutableFamily(file)], gates => retireOwned(gates, writer, { kind: "delete", selection })));
			publishJournal(file, sessionId, sessionHeader(sessionId) + message(5));
			const fresh = recordOf(file);
			expect(fresh).toMatchObject({ disposition: "active" });
			expect(fresh.incarnation).not.toBe(old);
			// The retiring binding is gone, and its selection names the old incarnation.
			expect(() => appendOwned(writer, Buffer.from(message(6)))).toThrow(JournalNsUsageError);
			const again = await bound(file, sessionId, "maintenance");
			expect(
				changedReason(
					tryWithGates([mutableFamily(file)], gates => retireOwned(gates, again, { kind: "delete", selection })),
				),
			).toContain("stale");
			expect(fs.readFileSync(file, "utf8")).toBe(sessionHeader(sessionId) + message(5));
		});

		it("selectForDelete binds the selection; a stale selection refuses after the journal changed", async () => {
			const { file, sessionId, initial } = live(path.join(scratch.dir, "stale.jsonl"));
			const selection = ok(await selectForDelete(file, sessionId));
			expect(selection.receipt).toMatchObject({ sessionId, incarnation: recordOf(file).incarnation });
			const owner = await bound(file, sessionId, "owner");
			ok(appendOwned(owner, Buffer.from(message(2))));
			releaseWriter(owner);
			const writer = await bound(file, sessionId, "maintenance");
			expect(
				changedReason(
					tryWithGates([mutableFamily(file)], gates => retireOwned(gates, writer, { kind: "delete", selection })),
				),
			).toContain("stale");
			expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2));
			expect(recordOf(file).disposition).toBe("active");
			expect(await selectForDelete(file, randomUUID())).toMatchObject({ kind: "changed" });
		});

		it("move cleanup requires a committed move to that destination", async () => {
			const source = live(path.join(scratch.dir, "source.jsonl"));
			const target = scratch.domain("target").dir;
			const wrongId = live(path.join(target, "other-session.jsonl"));
			const sameId = path.join(target, "same-id-unrelated.jsonl");
			const unrelatedBytes = sessionHeader(source.sessionId) + message(42);
			publishJournal(sameId, source.sessionId, unrelatedBytes);
			const writer = await bound(source.file, source.sessionId, "owner");
			const clean = async (file: string) => {
				const family = mutableFamily(file);
				const destination = await resolveBinding(family);
				if (destination.kind !== "active") throw new Error(JSON.stringify(destination));
				return tryWithGates([source.family, family], gates =>
					retireOwned(gates, writer, { kind: "move-cleanup", destination: destination.receipt }),
				);
			};
			expect(await clean(wrongId.file)).toMatchObject({ kind: "changed" });
			expect(fs.readFileSync(source.file, "utf8")).toBe(source.initial);
			expect(recordOf(source.file).move).toBeUndefined();
			const result = await clean(sameId);
			expect({
				result,
				sourceRetained: fs.existsSync(source.file),
				target: fs.readFileSync(sameId, "utf8"),
			}).toMatchObject({ result: { kind: "changed" }, sourceRetained: true, target: unrelatedBytes });
		});

		it("an owner's move cleanup citing an unrelated active journal of its session refuses", async () => {
			const a = path.join(scratch.dir, "unmoved.jsonl");
			const b = path.join(scratch.domain("copy").dir, "unmoved.jsonl");
			const sessionId = randomUUID();
			const initial = sessionHeader(sessionId) + message(1);
			publishJournal(a, sessionId, initial);
			// Another slot holds an active journal of the same session (a copy; no move of a to b ever happened).
			publishJournal(b, sessionId, initial);
			const owner = await bound(a, sessionId, "owner");
			ok(appendOwned(owner, Buffer.from(message(2))));
			const destination = await resolveBinding(mutableFamily(b));
			if (destination.kind !== "active") throw new Error(JSON.stringify(destination));
			expect(recordOf(a).move).toBeUndefined();
			const result = tryWithGates([mutableFamily(a), destination.receipt.family], gates =>
				retireOwned(gates, owner, { kind: "move-cleanup", destination: destination.receipt }),
			);
			expect({ result: isRefusal(result) ? result.kind : "retired", exists: fs.existsSync(a) }).toEqual({
				result: "changed",
				exists: true,
			});
			expect(fs.readFileSync(a, "utf8")).toBe(initial + message(2));
		});

		it("move cleanup retires the source only for its committed move's own verified destination", async () => {
			const source = live(path.join(scratch.dir, "moved.jsonl"));
			const target = scratch.domain("target").dir;
			const destination = path.join(target, "moved.jsonl");
			const forged = path.join(target, "forged.jsonl");
			publishJournal(destination, source.sessionId, source.initial);
			publishJournal(forged, source.sessionId, source.initial);
			const writer = await bound(source.file, source.sessionId, "owner");
			const before = recordOf(source.file);
			const move: Omit<MoveRecord, "role" | "phase"> = {
				operationId: randomUUID(),
				sessionId: source.sessionId,
				source: {
					path: source.file,
					slotKey: source.family.slotKey,
					incarnation: before.incarnation!,
					installation: before.installation!.id,
					version: before.version!,
				},
				destination: { path: destination, slotKey: mutableFamily(destination).slotKey },
			};
			/** The slot's record carries the move in `role` and `phase` (none: no move record). */
			const carry = (file: string, role: MoveRecord["role"], phase?: MoveRecord["phase"]) =>
				rewriteRecord(mutableFamily(file), record => ({
					...record,
					move: phase ? { ...move, role, phase } : undefined,
				}));
			const clean = async (file: string) => {
				const resolved = await resolveBinding(mutableFamily(file));
				if (resolved.kind !== "active") throw new Error(JSON.stringify(resolved));
				return tryWithGates([source.family, resolved.receipt.family], gates =>
					retireOwned(gates, writer, { kind: "move-cleanup", destination: resolved.receipt }),
				);
			};
			// A move that never committed: the destination's record alone proves nothing.
			carry(source.file, "source", "prepared");
			carry(destination, "destination", "destination-active");
			expect(await clean(destination)).toMatchObject({ kind: "changed" });
			// The committed move names one destination: another slot that claims the move is not it.
			carry(source.file, "source", "destination-active");
			carry(forged, "destination", "destination-active");
			expect(await clean(forged)).toMatchObject({ kind: "changed" });
			// The named destination must carry this move.
			carry(destination, "destination");
			expect(await clean(destination)).toMatchObject({ kind: "changed" });
			expect(fs.readFileSync(source.file, "utf8")).toBe(source.initial);
			carry(destination, "destination", "destination-active");
			// A denied unlink cancels the cleanup to the moved source's read-only snapshot (M.3), never to active, and
			// the same binding retires that snapshot on its retry.
			__setJournalNsHooksForTests({
				retireUnlink: target => {
					if (target === source.file) throw errno("EPERM");
				},
			});
			expect(await clean(destination)).toMatchObject({ kind: "io" });
			__setJournalNsHooksForTests(undefined);
			expect(recordOf(source.file)).toMatchObject({
				disposition: "read-only",
				move: { phase: "destination-active" },
			});
			expect(recordOf(source.file).retired).toBeUndefined();
			expect(await clean(destination)).toMatchObject({ incarnation: before.incarnation, reason: "move-cleanup" });
			expect(fs.existsSync(source.file)).toBe(false);
			expect(fs.readFileSync(destination, "utf8")).toBe(source.initial);
		});

		it("a failure after an unlink that took effect settles the retirement", async () => {
			const { file, sessionId } = live(path.join(scratch.dir, "flush.jsonl"));
			const incarnation = recordOf(file).incarnation;
			const selection = ok(await selectForDelete(file, sessionId));
			const writer = await bound(file, sessionId, "maintenance");
			// The step the module takes after its unlink is the directory flush, and the failure injected here is that
			// flush's. A host that cannot open a directory for fsync is given no such flush by the module, so there the
			// failure its path can have is the unlink's own ENOENT over a name already gone: the test removes the name
			// first and lets the module's unlink report it. Both leave the name absent inside the retirement.
			const flushesDirectories = process.platform !== "win32";
			const realFsync = fs.fsyncSync;
			let armed = false;
			let fired = false;
			const spy = spyOn(fs, "fsyncSync").mockImplementation(((fd: number) => {
				if (armed) {
					armed = false;
					fired = true;
					throw errno("EIO");
				}
				return realFsync(fd);
			}) as typeof fs.fsyncSync);
			__setJournalNsHooksForTests({
				retireUnlink: target => {
					if (target !== file) return;
					if (flushesDirectories) {
						armed = true;
						return;
					}
					fs.unlinkSync(target);
					// The name must be gone before the module's own unlink runs, or that unlink succeeds and nothing fails.
					fired = !fs.existsSync(target);
				},
			});
			let result: unknown;
			try {
				result = tryWithGates([mutableFamily(file)], gates =>
					retireOwned(gates, writer, { kind: "delete", selection }),
				);
			} finally {
				spy.mockRestore();
				__setJournalNsHooksForTests(undefined);
			}
			// The instrument: the fault took effect at the module's unlink step, and the name is gone.
			expect(fired).toBe(true);
			expect(fs.existsSync(file)).toBe(false);
			const after = recordOf(file);
			const resolution = await resolveBinding(mutableFamily(file));
			expect({ result, disposition: after.disposition, resolution }).toMatchObject({
				result: { incarnation, reason: "delete" },
				disposition: "retired",
				resolution: { kind: "vacant", why: "retired", retired: { incarnation, reason: "delete" } },
			});
		});

		it("a denied unlink (the name still present) cancels the intent back to active", async () => {
			const { file, sessionId, initial } = live(path.join(scratch.dir, "denied.jsonl"));
			const selection = ok(await selectForDelete(file, sessionId));
			const writer = await bound(file, sessionId, "maintenance");
			__setJournalNsHooksForTests({
				retireUnlink: target => {
					if (target === file) throw errno("EPERM");
				},
			});
			const result = tryWithGates([mutableFamily(file)], gates =>
				retireOwned(gates, writer, { kind: "delete", selection }),
			);
			__setJournalNsHooksForTests(undefined);
			expect({
				result: isRefusal(result) ? result.kind : "retired",
				disposition: recordOf(file).disposition,
				retired: recordOf(file).retired,
				bytes: fs.readFileSync(file, "utf8"),
			}).toEqual({ result: "io", disposition: "active", retired: undefined, bytes: initial });
			expect(await resolveBinding(mutableFamily(file))).toMatchObject({ kind: "active" });
		});

		it("a pending retirement whose name cannot be read names the error", async () => {
			const { file, sessionId } = live(path.join(scratch.dir, "unread-pending.jsonl"));
			const selection = ok(await selectForDelete(file, sessionId));
			const writer = await bound(file, sessionId, "maintenance");
			let pending = false;
			__setJournalNsHooksForTests({
				afterRetireIntent: () => {
					pending = true;
				},
			});
			const seam = failFirstCall(
				"lstatSync",
				(target, options) => pending && target === file && isBigintStat(options),
			);
			let result: unknown;
			try {
				result = tryWithGates([mutableFamily(file)], gates =>
					retireOwned(gates, writer, { kind: "delete", selection }),
				);
			} finally {
				seam.restore();
			}
			expect({ faults: seam.faults(), refused: refusalOf(result), exists: fs.existsSync(file) }).toEqual({
				faults: 1,
				refused: {
					kind: "needs-recovery",
					reason: expect.stringMatching(
						/^the name of a pending retirement cannot be read \(io at .*unread-pending\.jsonl: EIO the fixture's read failed\)$/,
					),
				},
				exists: true,
			});
		});

		it("a denied unlink whose name then cannot be read names both errors", async () => {
			const { file, sessionId } = live(path.join(scratch.dir, "unread-after.jsonl"));
			const selection = ok(await selectForDelete(file, sessionId));
			const writer = await bound(file, sessionId, "maintenance");
			let denied = false;
			__setJournalNsHooksForTests({
				retireUnlink: target => {
					if (target !== file) return;
					denied = true;
					throw fault("EPERM", "unlink");
				},
			});
			const seam = failFirstCall(
				"lstatSync",
				(target, options) => denied && target === file && isBigintStat(options),
			);
			let result: unknown;
			try {
				result = tryWithGates([mutableFamily(file)], gates =>
					retireOwned(gates, writer, { kind: "delete", selection }),
				);
			} finally {
				seam.restore();
			}
			expect({ faults: seam.faults(), refused: refusalOf(result) }).toEqual({
				faults: 1,
				refused: {
					kind: "needs-recovery",
					reason: expect.stringMatching(
						/^the name of a failed retirement cannot be read \(io at .*unread-after\.jsonl: EIO the fixture's read failed\) after its unlink failed \(io at .*unread-after\.jsonl: EPERM the fixture's unlink failed\)$/,
					),
				},
			});
		});

		for (const replaced of [false, true]) {
			it(
				replaced
					? "a denied unlink whose name then holds another file names the unlink's error"
					: "control: a denied unlink whose name still holds the bound file returns the unlink's io refusal",
				async () => {
					const name = replaced ? "replaced-after.jsonl" : "kept-after.jsonl";
					const { file, sessionId } = live(path.join(scratch.dir, name));
					const selection = ok(await selectForDelete(file, sessionId));
					const writer = await bound(file, sessionId, "maintenance");
					__setJournalNsHooksForTests({
						retireUnlink: target => {
							if (target !== file) return;
							if (replaced) {
								// Another process moved the bound file aside and put another file at the name before the
								// unlink failed. A rename onto the name itself is refused while this process holds it open
								// on some hosts (renameNeedsClosedTarget), so the bound file moves away first.
								const other = `${file}.other`;
								fs.writeFileSync(other, "another file\n");
								fs.renameSync(file, `${file}.aside`);
								fs.renameSync(other, file);
							}
							throw fault("EPERM", "unlink");
						},
					});
					let result: unknown;
					try {
						result = tryWithGates([mutableFamily(file)], gates =>
							retireOwned(gates, writer, { kind: "delete", selection }),
						);
					} finally {
						__setJournalNsHooksForTests(undefined);
					}
					if (!replaced) {
						expect({ result, disposition: recordOf(file).disposition }).toMatchObject({
							result: { kind: "io", code: "EPERM", message: "the fixture's unlink failed" },
							disposition: "active",
						});
						return;
					}
					expect({ refused: refusalOf(result), disposition: recordOf(file).disposition }).toEqual({
						refused: {
							kind: "needs-recovery",
							reason: expect.stringMatching(
								/^the name of a failed retirement holds another file after its unlink failed \(io at .*replaced-after\.jsonl: EPERM the fixture's unlink failed\)$/,
							),
						},
						disposition: "retire-pending",
					});
				},
			);
		}

		for (const unreadable of ["record", "name"] as const) {
			it(`a move cleanup whose destination ${unreadable} cannot be read names the error`, async () => {
				const source = live(path.join(scratch.dir, "moved.jsonl"));
				const target = scratch.domain("target").dir;
				const destination = path.join(target, "moved.jsonl");
				publishJournal(destination, source.sessionId, source.initial);
				const writer = await bound(source.file, source.sessionId, "owner");
				const before = recordOf(source.file);
				const move: Omit<MoveRecord, "role" | "phase"> = {
					operationId: randomUUID(),
					sessionId: source.sessionId,
					source: {
						path: source.file,
						slotKey: source.family.slotKey,
						incarnation: before.incarnation!,
						installation: before.installation!.id,
						version: before.version!,
					},
					destination: { path: destination, slotKey: mutableFamily(destination).slotKey },
				};
				// The committed move, carried by both records.
				rewriteRecord(mutableFamily(source.file), record => ({
					...record,
					move: { ...move, role: "source", phase: "destination-active" },
				}));
				rewriteRecord(mutableFamily(destination), record => ({
					...record,
					move: { ...move, role: "destination", phase: "destination-active" },
				}));
				const resolved = await resolveBinding(mutableFamily(destination));
				if (resolved.kind !== "active") throw new Error(JSON.stringify(resolved));
				const decision = path.resolve(decisionRecordOf(target, "moved.jsonl").file);
				let armed = false;
				const seam =
					unreadable === "record"
						? failFirstCall("readFileSync", file => armed && file === decision)
						: failFirstCall(
								"lstatSync",
								(file, options) => armed && file === path.resolve(destination) && isBigintStat(options),
							);
				let result: unknown;
				try {
					result = tryWithGates([source.family, resolved.receipt.family], gates => {
						armed = true;
						try {
							return retireOwned(gates, writer, { kind: "move-cleanup", destination: resolved.receipt });
						} finally {
							armed = false;
						}
					});
				} finally {
					seam.restore();
				}
				const reason =
					unreadable === "record"
						? /^the move destination's record cannot be read \(needs-recovery at .*: the decision record of slot moved\.jsonl is unreadable \(EIO\) \(evidence: [^()]+\)\)$/
						: /^the move destination cannot be read \(io at .*moved\.jsonl: EIO the fixture's read failed\)$/;
				expect({ faults: seam.faults(), refused: refusalOf(result), exists: fs.existsSync(source.file) }).toEqual({
					faults: 1,
					refused: { kind: "changed", reason: expect.stringMatching(reason) },
					exists: true,
				});
			});
		}
	});

	describe("archive retirement completeness", () => {
		let archive: string;

		beforeEach(() => {
			archive = scratch.domain("archive", "archive").dir;
		});

		async function gzipStage(target: FamilyRef, bytes: string): Promise<SealedStage> {
			const stage = createStage(target);
			if (isRefusal(stage)) throw new Error(JSON.stringify(stage));
			const gz = gzipSync(Buffer.from(bytes));
			fs.writeSync(stage.fd, gz, 0, gz.length, 0);
			const sealed = await sealStage(stage, { decode: "gzip" });
			if (isRefusal(sealed)) throw new Error(JSON.stringify(sealed));
			cleanups.push(() => releaseStage(sealed));
			return sealed;
		}

		async function receiptOf(file: string): Promise<BindingReceipt> {
			const resolution = await resolveBinding(mutableFamily(file));
			if (resolution.kind !== "active") throw new Error(JSON.stringify(resolution));
			return resolution.receipt;
		}

		/**
		 * A live root `tree.jsonl` with children `names` in its artifact directory, each a managed child published (and
		 * later bound) with its own producer's capability (D.6).
		 */
		async function tree(names: readonly string[]) {
			const root = live(path.join(scratch.dir, "tree.jsonl"));
			const artifacts = createInitializedDirectory(path.join(scratch.dir, "tree"), "sessions");
			if (isRefusal(artifacts)) throw new Error(JSON.stringify(artifacts));
			const children: Live[] = [];
			for (const name of names) {
				const file = path.join(scratch.dir, "tree", name);
				const scope = classifySlotScope(mutableFamily(file));
				if (isRefusal(scope) || scope.kind !== "managed-child") throw new Error(JSON.stringify(scope));
				const admitted = await admitProducer(scope, { producerId: `p-${name}` });
				if (admitted.kind !== "admitted") throw new Error(JSON.stringify(admitted));
				children.push(live(file, undefined, admitted.capability));
			}
			return { root, children };
		}

		/** The root's gzip archive in `into`, and that archive's initialized artifact directory. */
		async function archiveRoot(file: string, into: string): Promise<PublishReceipt> {
			const binding = await receiptOf(file);
			const family = mutableFamily(path.join(into, `${path.basename(file)}.gz`));
			const gz = await gzipStage(family, fs.readFileSync(file, "utf8"));
			const receipt = ok(
				tryWithGates([family, binding.family], gates =>
					publishAbsent(gates, family, gz, {
						kind: "archive",
						sessionId: binding.sessionId,
						reason: "archive",
						source: binding.version,
						binding,
					}),
				),
			);
			const artifacts = createInitializedDirectory(path.join(into, path.basename(file, ".jsonl")), "archive");
			if (isRefusal(artifacts)) throw new Error(JSON.stringify(artifacts));
			return receipt;
		}

		async function archiveChild(file: string, destination: PublishReceipt): Promise<PublishReceipt> {
			const source = await receiptOf(file);
			const dir = path.join(path.dirname(destination.path), path.basename(destination.path, ".jsonl.gz"));
			const target = mutableFamily(path.join(dir, path.basename(file)));
			const sealed = sealedStage(target, fs.readFileSync(file));
			cleanups.push(() => releaseStage(sealed));
			const destinationFamily = mutableFamily(destination.path);
			const receipt = ok(
				tryWithGates([target, source.family, destinationFamily], gates =>
					publishAbsent(gates, target, sealed, {
						kind: "archive-member",
						sessionId: source.sessionId,
						source,
						destination,
					}),
				),
			);
			// The stage's pinned descriptor followed its bytes to the published name. A host that claims a name through
			// every open descriptor would refuse a later replacement of that name, so the copy is left held by nobody.
			releaseStage(sealed);
			return receipt;
		}

		function rootGates(file: string, archiveReceipt: PublishReceipt): GateTarget[] {
			const archiveDir = path.dirname(archiveReceipt.path);
			return [
				mutableFamily(file),
				directory(path.join(path.dirname(file), path.basename(file, ".jsonl"))),
				mutableFamily(archiveReceipt.path),
				directory(path.join(archiveDir, path.basename(archiveReceipt.path, ".jsonl.gz"))),
			];
		}

		async function retireRoot(file: string, sessionId: string, archived: PublishReceipt, children: PublishReceipt[]) {
			const writer = await bound(file, sessionId, "maintenance");
			const result = tryWithGates(rootGates(file, archived), gates =>
				retireOwned(gates, writer, { kind: "archive", archive: archived, children }),
			);
			releaseWriter(writer);
			return result;
		}

		function unchanged(file: string): () => void {
			const bytes = fs.readFileSync(file, "utf8");
			const record = JSON.stringify(recordOf(file));
			return () => {
				expect(fs.readFileSync(file, "utf8")).toBe(bytes);
				expect(JSON.stringify(recordOf(file))).toBe(record);
			};
		}

		it("a root retires only with an archive-member receipt for every live child journal in its artifact directory", async () => {
			const { root, children } = await tree(["kid.jsonl", "kid2.jsonl"]);
			const archived = await archiveRoot(root.file, archive);
			const first = await archiveChild(children[0]!.file, archived);
			const check = unchanged(root.file);
			expect(changedReason(await retireRoot(root.file, root.sessionId, archived, [first]))).toStartWith(
				"child-not-archived",
			);
			check();
			const second = await archiveChild(children[1]!.file, archived);
			const retired = ok(await retireRoot(root.file, root.sessionId, archived, [first, second]));
			expect(retired).toMatchObject({
				reason: "archive",
				archive: { path: archived.path, installation: archived.installation },
			});
			expect(fs.existsSync(root.file)).toBe(false);
			expect(fs.existsSync(children[0]!.file)).toBe(true);
		});

		it("a child that advanced after its archive copy refuses the root's retirement", async () => {
			const { root, children } = await tree(["kid.jsonl"]);
			const archived = await archiveRoot(root.file, archive);
			const copy = await archiveChild(children[0]!.file, archived);
			const owner = await bound(children[0]!.file, children[0]!.sessionId, "owner", children[0]!.admission);
			ok(appendOwned(owner, Buffer.from(message(2))));
			releaseWriter(owner);
			const check = unchanged(root.file);
			expect(changedReason(await retireRoot(root.file, root.sessionId, archived, [copy]))).toStartWith(
				"source-moved",
			);
			check();
		});

		it("a child retired on an earlier attempt counts only through its RetireRecord's archive copy", async () => {
			const { root, children } = await tree(["kid.jsonl"]);
			const kid = children[0]!;
			const archived = await archiveRoot(root.file, archive);
			const copy = await archiveChild(kid.file, archived);
			const childWriter = await bound(kid.file, kid.sessionId, "maintenance", kid.admission);
			const childGates = [mutableFamily(kid.file), mutableFamily(copy.path)];
			ok(
				tryWithGates(childGates, gates =>
					retireOwned(gates, childWriter, { kind: "archive", archive: copy, children: [] }),
				),
			);
			expect(recordOf(kid.file).retired).toMatchObject({
				reason: "archive",
				archive: { path: copy.path, installation: copy.installation },
			});
			// A retry recovers the child's receipt from its archive copy.
			const recovered = ok(
				await recoverPublishReceipt(mutableFamily(copy.path), { kind: "archive-member", sessionId: kid.sessionId }),
			);
			// A retired child whose record names another copy does not count.
			const kidFamily = mutableFamily(kid.file);
			const retired = recordOf(kid.file).retired!;
			rewriteRecord(kidFamily, record => ({
				...record,
				retired: { ...retired, archive: { path: copy.path, installation: "another-copy" } },
			}));
			const check = unchanged(root.file);
			expect(changedReason(await retireRoot(root.file, root.sessionId, archived, [recovered]))).toStartWith(
				"child-not-archived",
			);
			check();
			rewriteRecord(kidFamily, record => ({ ...record, retired }));
			ok(await retireRoot(root.file, root.sessionId, archived, [recovered]));
			expect(fs.existsSync(root.file)).toBe(false);
		});

		it("a fresh-process retry that omits an already-retired child's receipt leaves the root live", async () => {
			const { root, children } = await tree(["kid.jsonl"]);
			const kid = children[0]!;
			const archived = await archiveRoot(root.file, archive);
			const copy = await archiveChild(kid.file, archived);
			const childWriter = await bound(kid.file, kid.sessionId, "maintenance", kid.admission);
			ok(
				tryWithGates([mutableFamily(kid.file), mutableFamily(copy.path)], gates =>
					retireOwned(gates, childWriter, { kind: "archive", archive: copy, children: [] }),
				),
			);
			expect(fs.existsSync(kid.file)).toBe(false);
			const check = unchanged(root.file);
			expect(changedReason(await retireRoot(root.file, root.sessionId, archived, []))).toStartWith(
				"child-not-archived",
			);
			check();
		});

		it("the root archive's recorded source must be the root's current version", async () => {
			const { root } = await tree([]);
			const archived = await archiveRoot(root.file, archive);
			const owner = await bound(root.file, root.sessionId, "owner");
			ok(appendOwned(owner, Buffer.from(message(2))));
			releaseWriter(owner);
			const check = unchanged(root.file);
			expect(changedReason(await retireRoot(root.file, root.sessionId, archived, []))).toStartWith("source-moved");
			check();
		});

		it("a live child with no allocation record keeps the root live", async () => {
			const { root } = await tree([]);
			const archived = await archiveRoot(root.file, archive);
			const raw = path.join(scratch.dir, "tree", "raw.jsonl");
			fs.writeFileSync(raw, sessionHeader(randomUUID()));
			const check = unchanged(root.file);
			expect(changedReason(await retireRoot(root.file, root.sessionId, archived, []))).toBe(
				`child-unverified: ${raw}`,
			);
			check();
		});

		it("a child receipt whose archive copy was replaced refuses changed", async () => {
			const { root, children } = await tree(["kid.jsonl"]);
			const archived = await archiveRoot(root.file, archive);
			const copy = await archiveChild(children[0]!.file, archived);
			fs.writeFileSync(`${copy.path}.tmp`, fs.readFileSync(copy.path));
			replacePublished(`${copy.path}.tmp`, copy.path);
			const check = unchanged(root.file);
			expect(changedReason(await retireRoot(root.file, root.sessionId, archived, [copy]))).toStartWith(
				"child-not-archived",
			);
			check();
		});

		it("a child copy published under another archive's artifact directory does not count", async () => {
			const { root, children } = await tree(["kid.jsonl"]);
			const other = scratch.domain("other-archive", "archive").dir;
			const archived = await archiveRoot(root.file, archive);
			const elsewhere = await archiveRoot(root.file, other);
			const misplaced = await archiveChild(children[0]!.file, elsewhere);
			const gates = [...rootGates(root.file, archived), directory(path.dirname(misplaced.path))];
			const writer = await bound(root.file, root.sessionId, "maintenance");
			const check = unchanged(root.file);
			expect(
				changedReason(
					tryWithGates(gates, token =>
						retireOwned(token, writer, { kind: "archive", archive: archived, children: [misplaced] }),
					),
				),
			).toStartWith("child-not-archived");
			check();
		});

		it("a root whose artifact directory is uninitialized and holds only ordinary output retires", async () => {
			const root = live(path.join(scratch.dir, "tree.jsonl"));
			fs.mkdirSync(path.join(scratch.dir, "tree"));
			fs.writeFileSync(path.join(scratch.dir, "tree", "0.bash.log"), "output\n");
			expect(directory(path.join(scratch.dir, "tree")).gateOnly).toBe(true);
			const archived = await archiveRoot(root.file, archive);
			let result: unknown;
			try {
				result = await retireRoot(root.file, root.sessionId, archived, []);
			} catch (error) {
				result = { threw: String(error) };
			}
			expect(result).toMatchObject({ reason: "archive" });
			expect(fs.existsSync(root.file)).toBe(false);
		});

		it("the same root with an initialized artifact directory retires", async () => {
			const root = live(path.join(scratch.dir, "tree.jsonl"));
			const artifacts = createInitializedDirectory(path.join(scratch.dir, "tree"), "sessions");
			if (isRefusal(artifacts)) throw new Error(JSON.stringify(artifacts));
			fs.writeFileSync(path.join(scratch.dir, "tree", "0.bash.log"), "output\n");
			const archived = await archiveRoot(root.file, archive);
			expect(await retireRoot(root.file, root.sessionId, archived, [])).toMatchObject({ reason: "archive" });
			expect(fs.existsSync(root.file)).toBe(false);
		});

		/** `retireRoot`, with `armed.on` true only inside the retirement's own commit. */
		async function retireRootArmed(
			root: Live,
			archived: PublishReceipt,
			children: PublishReceipt[],
			armed: { on: boolean },
		) {
			const writer = await bound(root.file, root.sessionId, "maintenance");
			const result = tryWithGates(rootGates(root.file, archived), gates => {
				armed.on = true;
				try {
					return retireOwned(gates, writer, { kind: "archive", archive: archived, children });
				} finally {
					armed.on = false;
				}
			});
			releaseWriter(writer);
			return result;
		}

		/** A live root `tree.jsonl` with an initialized artifact directory, and its archive. */
		async function archivedRoot(): Promise<{ root: Live; archived: PublishReceipt }> {
			const root = live(path.join(scratch.dir, "tree.jsonl"));
			const artifacts = createInitializedDirectory(path.join(scratch.dir, "tree"), "sessions");
			if (isRefusal(artifacts)) throw new Error(JSON.stringify(artifacts));
			return { root, archived: await archiveRoot(root.file, archive) };
		}

		it("an archive copy whose directory cannot be opened names the error in the retirement's refusal", async () => {
			const { root, archived } = await archivedRoot();
			const armed = { on: false };
			const seam = failDirectoryOpen(archive, () => armed.on);
			let result: unknown;
			try {
				result = await retireRootArmed(root, archived, [], armed);
			} finally {
				seam.restore();
			}
			expect({ faults: seam.faults(), refused: refusalOf(result) }).toEqual({
				faults: 1,
				refused: {
					kind: "changed",
					reason: expect.stringMatching(
						/^child-not-archived: .*tree\.jsonl\.gz \(io at .*archive: EIO the fixture's directory open failed\)$/,
					),
				},
			});
			expect(fs.existsSync(root.file)).toBe(true);
		});

		for (const fail of [false, true]) {
			it(
				fail
					? "an artifact directory that cannot be resolved names the error with the raw journal it holds"
					: "control: a raw journal in a resolvable artifact directory is child-unverified alone",
				async () => {
					const { root, archived } = await archivedRoot();
					const artifact = path.join(scratch.dir, "tree");
					fs.writeFileSync(path.join(artifact, "kid.jsonl"), sessionHeader(randomUUID()));
					const armed = { on: false };
					const seam = fail ? failDirectoryOpen(artifact, () => armed.on) : undefined;
					let result: unknown;
					try {
						result = await retireRootArmed(root, archived, [], armed);
					} finally {
						seam?.restore();
					}
					expect({ faults: seam?.faults() ?? 0, refused: refusalOf(result) }).toEqual({
						faults: fail ? 1 : 0,
						refused: {
							kind: "changed",
							reason: expect.stringMatching(
								fail
									? /^child-unverified: .*tree[/\\]kid\.jsonl \(io at .*tree: EIO the fixture's directory open failed\)$/
									: /^child-unverified: .*tree[/\\]kid\.jsonl$/,
							),
						},
					});
					expect(fs.existsSync(root.file)).toBe(true);
				},
			);
		}

		for (const policy of ["exact", "ascii-fold"] as const) {
			it(
				policy === "ascii-fold"
					? "a child name that selects no slot under the artifact directory's policy names why"
					: "control: the same child name under an exact policy is child-unverified alone",
				async () => {
					const { root, archived } = await archivedRoot();
					const artifact = path.join(scratch.dir, "tree");
					const registry = path.join(artifact, NS_DIR, "registry");
					const fields = JSON.parse(fs.readFileSync(registry, "utf8"));
					fs.writeFileSync(registry, `${JSON.stringify({ ...fields, namePolicy: policy })}\n`);
					// A DOS short-name spelling: a folding volume could alias it to another name.
					fs.writeFileSync(path.join(artifact, "kid~1.jsonl"), sessionHeader(randomUUID()));
					const result = await retireRootArmed(root, archived, [], { on: false });
					expect(refusalOf(result)).toEqual({
						kind: "changed",
						reason: expect.stringMatching(
							policy === "ascii-fold"
								? /^child-unverified: (.*kid~1\.jsonl) \(unsupported at \1: a DOS short-name spelling\)$/
								: /^child-unverified: .*kid~1\.jsonl$/,
						),
					});
					expect(fs.existsSync(root.file)).toBe(true);
				},
			);
		}

		for (const unreadable of ["record", "name"] as const) {
			it(`an archive copy whose ${unreadable} cannot be read names the error in the retirement's refusal`, async () => {
				const { root, archived } = await archivedRoot();
				const armed = { on: false };
				const decision = path.resolve(decisionRecordOf(archive, path.basename(archived.path)).file);
				const seam =
					unreadable === "record"
						? failFirstCall("readFileSync", file => armed.on && file === decision)
						: failFirstCall(
								"lstatSync",
								(file, options) => armed.on && file === path.resolve(archived.path) && isBigintStat(options),
							);
				let result: unknown;
				try {
					result = await retireRootArmed(root, archived, [], armed);
				} finally {
					seam.restore();
				}
				const reason =
					unreadable === "record"
						? /^child-not-archived: .*tree\.jsonl\.gz: its decision record cannot be read \(needs-recovery at .*: the decision record of slot .* is unreadable \(EIO\) \(evidence: [^()]+\)\)$/
						: /^child-not-archived: .*tree\.jsonl\.gz cannot be read \(io at .*tree\.jsonl\.gz: EIO the fixture's read failed\)$/;
				expect({ faults: seam.faults(), refused: refusalOf(result) }).toEqual({
					faults: 1,
					refused: { kind: "changed", reason: expect.stringMatching(reason) },
				});
				expect(fs.existsSync(root.file)).toBe(true);
			});
		}

		// A child's record is read twice: once from the artifact directory's allocations, once for its name in a listing.
		for (const [read, kind, reason] of [
			[
				1,
				"needs-recovery",
				/^a child decision record is unreadable \(needs-recovery at .*: the decision record of slot kid\.jsonl is unreadable \(EIO\) \(evidence: [^()]+\)\)$/,
			],
			[
				2,
				"changed",
				/^child-unverified: .*kid\.jsonl \(needs-recovery at .*: the decision record of slot kid\.jsonl is unreadable \(EIO\) \(evidence: [^()]+\)\)$/,
			],
		] as const) {
			it(`a child decision record that cannot be read at read ${read} names the error in the root's refusal`, async () => {
				const { root, children } = await tree(["kid.jsonl"]);
				const archived = await archiveRoot(root.file, archive);
				const copy = await archiveChild(children[0]!.file, archived);
				const armed = { on: false };
				const decision = path.resolve(decisionRecordOf(path.join(scratch.dir, "tree"), "kid.jsonl").file);
				let reads = 0;
				const seam = failFirstCall("readFileSync", file => armed.on && file === decision && ++reads === read);
				let result: unknown;
				try {
					result = await retireRootArmed(root, archived, [copy], armed);
				} finally {
					seam.restore();
				}
				expect({ faults: seam.faults(), refused: refusalOf(result) }).toEqual({
					faults: 1,
					refused: { kind, reason: expect.stringMatching(reason) },
				});
				expect(fs.existsSync(root.file)).toBe(true);
			});
		}

		// A retirement stopped after its unlink stays `retire-pending`; its resolution checks the archive copy again.
		for (const [unreadable, reason] of [
			[
				"directory",
				/^the archive copy of a pending retirement cannot be resolved \(io at .*archive: EIO the fixture's directory open failed\)$/,
			],
			[
				"record",
				/^the record of the archive copy that justified the retirement cannot be read \(needs-recovery at .*: the decision record of slot .* is unreadable \(EIO\) \(evidence: [^()]+\)\)$/,
			],
			[
				"name",
				/^the archive copy that justified the retirement cannot be read \(io at .*tree\.jsonl\.gz: EIO the fixture's read failed\)$/,
			],
		] as const) {
			it(`a pending archive retirement whose copy's ${unreadable} cannot be read names the error`, async () => {
				const { root, archived } = await archivedRoot();
				__setJournalNsHooksForTests({
					afterRetireUnlink: target => {
						if (target === root.file) throw new Error("stopped after the unlink");
					},
				});
				const writer = await bound(root.file, root.sessionId, "maintenance");
				let stopped = "";
				try {
					tryWithGates(rootGates(root.file, archived), gates =>
						retireOwned(gates, writer, { kind: "archive", archive: archived, children: [] }),
					);
				} catch (error) {
					stopped = String(error);
				} finally {
					__setJournalNsHooksForTests(undefined);
					releaseWriter(writer);
				}
				const armed = { on: true };
				const decision = path.resolve(decisionRecordOf(archive, path.basename(archived.path)).file);
				// The widened gate reads the archive record first for its marks; the resolution's own read is the second.
				let reads = 0;
				const seam =
					unreadable === "directory"
						? failDirectoryOpen(archive, () => armed.on)
						: unreadable === "record"
							? failFirstCall("readFileSync", file => file === decision && ++reads === 2)
							: failFirstCall(
									"lstatSync",
									(file, options) => file === path.resolve(archived.path) && isBigintStat(options),
								);
				let resolution: unknown;
				try {
					resolution = await resolveBinding(mutableFamily(root.file));
				} finally {
					seam.restore();
				}
				expect({
					stopped,
					pending: recordOf(root.file).disposition,
					faults: seam.faults(),
					refused: refusalOf(resolution),
				}).toEqual({
					stopped: expect.stringContaining("stopped after the unlink"),
					pending: "retire-pending",
					faults: 1,
					refused: { kind: "needs-recovery", reason: expect.stringMatching(reason) },
				});
			});
		}
	});

	describe("lifecycle marks", () => {
		it("classifyName gives lifecycle-mark for a.jsonl.tombstone and a.jsonl.gz.tombstone", () => {
			expect(classifyNameUnder("a.jsonl.tombstone", "exact", []).kind).toBe("lifecycle-mark");
			expect(classifyNameUnder("a.jsonl.gz.tombstone", "exact", []).kind).toBe("lifecycle-mark");
		});

		it("a marker publication creates a tombstone once and an existing one is occupied", () => {
			const mark = mutableFamily(path.join(scratch.dir, "a.jsonl.tombstone"));
			const intent = { kind: "marker", bytes: Buffer.from("killed\n") } as const;
			ok(tryWithGates([mark], gates => publishAbsent(gates, mark, null, intent)));
			expect(fs.readFileSync(mark.path, "utf8")).toBe("killed\n");
			expect(tryWithGates([mark], gates => publishAbsent(gates, mark, null, intent))).toEqual({
				kind: "occupied",
				path: mark.path,
			});
		});

		it("removeLifecycleMark removes only the exact mark under the journal's binding and refuses without one", async () => {
			const { file, sessionId, family } = live(path.join(scratch.dir, "a.jsonl"));
			live(path.join(scratch.dir, "b.jsonl"));
			const intent = { kind: "marker", bytes: Buffer.from("killed\n") } as const;
			const mark = mutableFamily(path.join(scratch.dir, "a.jsonl.tombstone"));
			const otherMark = mutableFamily(path.join(scratch.dir, "b.jsonl.tombstone"));
			for (const target of [mark, otherMark]) {
				ok(tryWithGates([target], gates => publishAbsent(gates, target, null, intent)));
			}
			const first = await bound(file, sessionId, "owner");
			const writer = ok(handOverWriter(first));
			cleanups.push(() => releaseWriter(writer));
			// Another journal's mark, and an old binding, refuse and remove nothing.
			expect(tryWithGates([family], gates => removeLifecycleMark(gates, writer, otherMark))).toMatchObject({
				kind: "changed",
			});
			expect(tryWithGates([family], gates => removeLifecycleMark(gates, first, mark))).toMatchObject({
				kind: "changed",
			});
			expect(fs.existsSync(mark.path)).toBe(true);
			expect(fs.existsSync(otherMark.path)).toBe(true);
			expect(tryWithGates([family], gates => removeLifecycleMark(gates, writer, mark))).toEqual({ kind: "removed" });
			expect(tryWithGates([family], gates => removeLifecycleMark(gates, writer, mark))).toEqual({ kind: "absent" });
			expect(fs.existsSync(otherMark.path)).toBe(true);
			expect(fs.readFileSync(file, "utf8").length).toBeGreaterThan(0);
		});
	});
});
