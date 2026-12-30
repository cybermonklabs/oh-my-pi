import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	acquireOfflineMigration,
	admitBackupRecovery,
	admitProducer,
	appendOwned,
	type BackupCandidate,
	beginTreeOperation,
	bindWriter,
	classifySlotScope,
	createInitializedDirectory,
	isRefusal,
	type MoveHooks,
	type MoveSettlement,
	moveOwnedNoReplace,
	type NsRefusal,
	type ProducerCapability,
	type PublishReceipt,
	publishAbsent,
	recordBackupRecovery,
	releaseStage,
	releaseWriter,
	resolveBinding,
	resolveTreeBinding,
	type TreeStore,
	treeStoreFor,
	tryWithGates,
	type Unknown,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import {
	type DecisionBody,
	type DecisionRecord,
	readDecision,
	writeDecision,
} from "../../../src/session/journal-ns/decision-record";
import { domainUnderGate } from "../../../src/session/journal-ns/gates";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { __setJournalNsNativeForTests, defaultJournalNsNative } from "../../../src/session/journal-ns/native";
import type { IdReservation } from "../../../src/session/journal-ns/reservation";
import { abandonProducerRebind, prepareProducerRebind } from "../../../src/session/journal-ns/tree/ops";
import { __setTreeStoreFaultForTests } from "../../../src/session/journal-ns/tree/store";
import { FileSessionStorage } from "../../../src/session/session-storage";
import {
	decisionRecordOf,
	mutableFamily,
	type NsChild,
	publishJournal,
	reserved,
	runNsChildSync,
	sealedStage,
	sessionHeader,
	spawnNsChild,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";
import { intentCopies, type ManagedChild } from "../../helpers/journal-ns-tree";

function message(n: number): string {
	return `${JSON.stringify({ type: "message", n })}\n`;
}

function bytes(text: string): Uint8Array {
	return Buffer.from(text);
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

function inode(file: string): string {
	const found = defaultJournalNsNative.identity(file, false);
	if (!found) throw new Error(`${file} is absent`);
	return `${found.volume}:${found.fileId}`;
}

/** What a result is, for a compared summary: a refusal's kind, or "result". */
function kindOf(value: unknown): string {
	if (typeof value === "object" && value !== null && "kind" in value && typeof value.kind === "string") {
		return value.kind;
	}
	return "result";
}

describe("journal-ns move", () => {
	let scratch: TmpDomain;
	let other: string;
	let never: string;
	const cleanups: (() => void)[] = [];

	beforeEach(() => {
		scratch = tmpDomain();
		other = scratch.domain("other").dir;
		never = path.join(scratch.root, "never");
	});

	afterEach(() => {
		__setJournalNsHooksForTests(undefined);
		__setJournalNsNativeForTests(undefined);
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		scratch.remove();
	});

	function live(file: string) {
		const sessionId = randomUUID();
		const initial = sessionHeader(sessionId) + message(1);
		publishJournal(file, sessionId, initial);
		return { sessionId, file, initial };
	}

	function reservation(sessionId: string): IdReservation {
		const held = reserved(sessionId);
		cleanups.push(() => held.release());
		return held;
	}

	async function bound(file: string, sessionId: string, held = reservation(sessionId)): Promise<WriterBinding> {
		const writer = ok(await bindWriter({ path: file, sessionId, reservation: held, mode: "owner" }));
		cleanups.push(() => releaseWriter(writer));
		return writer;
	}

	/** A slot is keyed by its name under the directory's policy: a folding volume keys the fold, not the spelling. */
	function recordOf(file: string): DecisionRecord {
		return decisionRecordOf(path.dirname(file), mutableFamily(file).slotKey).record;
	}

	/** Replace `file`'s decision record body under its directory's gate (a state a stopped flow leaves). */
	function rewriteRecord(file: string, body: (record: DecisionRecord) => DecisionBody): void {
		const family = mutableFamily(file);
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

	async function move(
		writer: WriterBinding,
		destination: string,
		held: IdReservation,
		hooks?: MoveHooks,
		drain: () => Promise<void> = async () => {},
		admission: {
			readonly destinationAdmission?: ProducerCapability;
			readonly rebindAtCommit?: ProducerCapability;
		} = {},
	): Promise<MoveSettlement> {
		const settled = await moveOwnedNoReplace({
			writer,
			destination,
			reservation: held,
			drainAtSource: drain,
			hooks,
			...admission,
		});
		if (settled.binding !== "unresolved" && settled.binding !== writer) {
			const moved = settled.binding;
			cleanups.push(() => releaseWriter(moved));
		}
		return settled;
	}

	/** A backup-recovery publication of `backup` at `primary`. */
	function recover(primary: string, sessionId: string, backup: BackupCandidate): PublishReceipt | NsRefusal {
		const family = mutableFamily(primary);
		const held = reserved(sessionId);
		const sealed = sealedStage(family, fs.readFileSync(backup.path));
		try {
			return tryWithGates([family], gates =>
				publishAbsent(gates, family, sealed, {
					kind: "journal",
					sessionId,
					reservation: held,
					reason: "backup-recovery",
					backup,
				}),
			);
		} finally {
			releaseStage(sealed);
			held.release();
		}
	}

	/**
	 * A moved source `a` renamed aside to a backup, then the operator's backup recovery at its name: what it recorded,
	 * how both slots resolve, and which slot directories still take an owner's append.
	 */
	async function resurrect(a: string, b: string, sessionId: string) {
		const backup = `${a}.1.bak`;
		fs.renameSync(a, backup);
		const migration = acquireOfflineMigration();
		if (isRefusal(migration)) throw new Error(JSON.stringify(migration));
		cleanups.push(() => migration.release());
		const recorded = await recordBackupRecovery(migration, a, backup);
		if (!isRefusal(recorded)) {
			const listed = ok(await admitBackupRecovery(a));
			const candidate = listed.candidates.find(found => found.provenance === "recorded");
			if (candidate) recover(a, sessionId, candidate);
		}
		const aNow = await resolveBinding(mutableFamily(a));
		const bNow = await resolveBinding(mutableFamily(b));
		// Two writable copies: each name binds as owner and takes an append, one after the other.
		const writable: string[] = [];
		for (const file of [a, b]) {
			const held = reserved(sessionId);
			try {
				const writer = await bindWriter({ path: file, sessionId, reservation: held, mode: "owner" });
				if (isRefusal(writer)) continue;
				const appended = appendOwned(writer, bytes(message(7)));
				releaseWriter(writer);
				if (!isRefusal(appended)) writable.push(path.basename(path.dirname(file)));
			} finally {
				held.release();
			}
		}
		return { recorded: kindOf(recorded), a: aNow.kind, b: bNow.kind, writable };
	}

	it("moves by an independent stage and never links the writable source", async () => {
		const { file, sessionId, initial } = live(path.join(scratch.dir, "a.jsonl"));
		const destination = path.join(other, "b.jsonl");
		const held = reservation(sessionId);
		const writer = await bound(file, sessionId, held);
		const sourceInode = inode(file);
		const calls: string[] = [];
		__setJournalNsNativeForTests({
			renameNoReplace: (from, to) => {
				calls.push(`rename ${from} ${to}`);
				defaultJournalNsNative.renameNoReplace(from, to);
			},
			link: (from, to) => {
				calls.push(`link ${from} ${to}`);
				defaultJournalNsNative.link(from, to);
			},
		});
		const seenAtPublish: string[] = [];
		const settled = await move(writer, destination, held, {
			afterPublish: () => seenAtPublish.push(inode(file), inode(destination)),
		});
		expect(settled).toMatchObject({ disposition: "moved", retained: [] });
		// One publication, of the private stage: the writable source was never linked or renamed.
		expect(calls).toHaveLength(1);
		expect(calls[0]).toStartWith("rename ");
		expect(calls[0]).toContain(".omp-ns");
		expect(calls[0]).toEndWith(` ${destination}`);
		expect(calls.join("\n")).not.toContain(file);
		expect(seenAtPublish[0]).toBe(sourceInode);
		expect(seenAtPublish[1]).not.toBe(sourceInode);
		expect(fs.readFileSync(destination, "utf8")).toBe(initial);
		expect(fs.statSync(destination).nlink).toBe(1);
		// The source is retired by W2; the destination is the active binding and the old one gains nothing.
		expect(fs.existsSync(file)).toBe(false);
		expect(recordOf(file)).toMatchObject({ disposition: "retired", retired: { reason: "move-cleanup" } });
		expect(recordOf(destination)).toMatchObject({
			disposition: "active",
			move: { operationId: settled.moveId, phase: "destination-active" },
		});
		const moved = settled.binding as WriterBinding;
		expect(appendOwned(writer, bytes(message(2)))).toMatchObject({ kind: "changed" });
		ok(appendOwned(moved, bytes(message(3))));
		expect(fs.readFileSync(destination, "utf8")).toBe(initial + message(3));
	});

	it("an occupied destination refuses and the source stays writable", async () => {
		const { file, sessionId, initial } = live(path.join(scratch.dir, "a.jsonl"));
		const occupied = path.join(other, "taken.jsonl");
		fs.writeFileSync(occupied, "foreign\n");
		const held = reservation(sessionId);
		const writer = await bound(file, sessionId, held);
		let drained = 0;
		const first = await move(writer, occupied, held, undefined, async () => {
			drained++;
		});
		expect(first).toMatchObject({ disposition: "refused", binding: writer });
		expect(first.diagnostics.join("\n")).toContain("occupied");
		// Refused before anything was recorded or drained.
		expect(drained).toBe(0);
		expect(recordOf(file).move).toBeUndefined();
		// A name that appears after staging is refused by the kernel's no-replace publication.
		const late = path.join(other, "late.jsonl");
		const second = await move(writer, late, held, { afterStage: () => fs.writeFileSync(late, "late\n") });
		expect(second).toMatchObject({ disposition: "refused", binding: writer });
		expect(fs.readFileSync(occupied, "utf8")).toBe("foreign\n");
		expect(fs.readFileSync(late, "utf8")).toBe("late\n");
		expect(recordOf(late).move).toBeUndefined();
		expect(recordOf(file).move).toBeUndefined();
		ok(appendOwned(writer, bytes(message(2))));
		expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2));
	});

	it("stage-link cleanup refused after publication returns published-read-only with the source binding", async () => {
		const { file, sessionId, initial } = live(path.join(scratch.dir, "a.jsonl"));
		const destination = path.join(other, "b.jsonl");
		const held = reservation(sessionId);
		const writer = await bound(file, sessionId, held);
		__setJournalNsNativeForTests({
			renameNoReplace: () => {
				throw errno("ENOTSUP");
			},
		});
		__setJournalNsHooksForTests({
			stageLinkUnlink: () => {
				throw errno("EPERM");
			},
		});
		const settled = await move(writer, destination, held);
		expect(settled).toMatchObject({ disposition: "published-read-only", binding: writer, retained: [destination] });
		expect(settled.destinationReceipt?.path).toBe(destination);
		expect(fs.statSync(destination).nlink).toBe(2);
		// The move says why the private link stayed: the unlink's own error.
		expect(settled.diagnostics[0]).toMatch(
			/^the stage's private link could not be removed \(io at .*: EPERM EPERM\): the destination is a sealed snapshot$/,
		);
		expect(fs.readFileSync(destination, "utf8")).toBe(initial);
		__setJournalNsHooksForTests(undefined);
		__setJournalNsNativeForTests(undefined);
		expect(await resolveBinding(mutableFamily(destination))).toMatchObject({
			kind: "read-only",
			why: "published-read-only",
		});
		expect(recordOf(destination).move).toMatchObject({ operationId: settled.moveId, phase: "source-active" });
		expect(recordOf(file).move).toMatchObject({ operationId: settled.moveId, phase: "source-active" });
		ok(appendOwned(writer, bytes(message(2))));
		expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2));
		expect(await bindWriter({ path: destination, sessionId, reservation: held, mode: "owner" })).toMatchObject({
			kind: "changed",
		});
	});

	for (const unreadable of [false, true]) {
		it(
			unreadable
				? "a destination whose lstat fails after publication is published read-only naming the lstat's error"
				: "control: a destination whose lstat succeeds after publication moves",
			async () => {
				const { file, sessionId } = live(path.join(scratch.dir, "a.jsonl"));
				const destination = path.join(other, "b.jsonl");
				const held = reservation(sessionId);
				const writer = await bound(file, sessionId, held);
				let published = false;
				let faults = 0;
				const realLstat = fs.lstatSync.bind(fs);
				const lstat = spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike, options?: unknown) => {
					if (unreadable && published && faults === 0 && path.resolve(target.toString()) === destination) {
						faults++;
						throw Object.assign(new Error("the fixture's lstat failed"), { code: "EIO" });
					}
					return realLstat(target, options as fs.StatSyncOptions);
				}) as typeof fs.lstatSync);
				let settled: MoveSettlement;
				try {
					settled = await move(writer, destination, held, {
						afterPublish: () => {
							published = true;
						},
					});
				} finally {
					lstat.mockRestore();
				}
				if (!unreadable) {
					expect({ published, disposition: settled.disposition }).toEqual({
						published: true,
						disposition: "moved",
					});
					return;
				}
				expect({ faults, disposition: settled.disposition, why: settled.diagnostics[0] }).toEqual({
					faults: 1,
					disposition: "published-read-only",
					why: expect.stringMatching(
						/^the destination is not a single-link regular file with its lease held \(io at .*b\.jsonl: EIO the fixture's lstat failed\)$/,
					),
				});
				ok(appendOwned(writer, bytes(message(2))));
			},
		);
	}

	it("a denied source unlink returns moved-source-retained with the destination binding", async () => {
		const { file, sessionId, initial } = live(path.join(scratch.dir, "a.jsonl"));
		const destination = path.join(other, "b.jsonl");
		const held = reservation(sessionId);
		const writer = await bound(file, sessionId, held);
		__setJournalNsHooksForTests({
			retireUnlink: target => {
				if (target === file) throw errno("EPERM");
			},
		});
		const settled = await move(writer, destination, held);
		expect(settled).toMatchObject({ disposition: "moved-source-retained", retained: [file] });
		const moved = settled.binding as WriterBinding;
		expect(moved).not.toBe(writer);
		ok(appendOwned(moved, bytes(message(2))));
		expect(fs.readFileSync(destination, "utf8")).toBe(initial + message(2));
		expect(appendOwned(writer, bytes(message(3)))).toMatchObject({ kind: "changed" });
		expect(fs.readFileSync(file, "utf8")).toBe(initial);
		__setJournalNsHooksForTests(undefined);
		expect(await resolveBinding(mutableFamily(file))).toEqual({
			kind: "read-only",
			why: "source-retained",
			path: file,
		});
		expect(recordOf(file).move).toMatchObject({ phase: "destination-active", retained: true });
		// The cancelled retirement leaves the committed move's source read-only (design M.3), never active again.
		expect(recordOf(file)).toMatchObject({ disposition: "read-only" });
		expect(recordOf(file).retired).toBeUndefined();
	});

	it("a backup recovery refuses at a source kept read-only by a denied unlink", async () => {
		const a = path.join(scratch.dir, "kept.jsonl");
		const b = path.join(other, "kept.jsonl");
		const { sessionId } = live(a);
		const held = reserved(sessionId);
		const writer = ok(await bindWriter({ path: a, sessionId, reservation: held, mode: "owner" }));
		__setJournalNsHooksForTests({
			retireUnlink: target => {
				if (target === a) throw errno("EPERM");
			},
		});
		const settled = await moveOwnedNoReplace({
			writer,
			destination: b,
			reservation: held,
			drainAtSource: async () => {},
		});
		__setJournalNsHooksForTests(undefined);
		expect(settled.disposition).toBe("moved-source-retained");
		releaseWriter(settled.binding as WriterBinding);
		held.release();
		expect(recordOf(a)).toMatchObject({ disposition: "read-only", move: { phase: "destination-active" } });
		expect(await resurrect(a, b, sessionId)).toEqual({
			recorded: "changed",
			a: "needs-recovery",
			b: "active",
			writable: ["other"],
		});
	});

	describe("stops", () => {
		type StopPoint = keyof MoveHooks | "afterRetireIntent" | "afterRetireUnlink";

		/** A child that binds `from`, moves it to `to` and stops at `hook` (a move hook, or the source retirement's). */
		function stoppedMove(from: string, to: string, sessionId: string, hook: StopPoint) {
			const stop = `() => { say("stopped"); holdUntilFile(${JSON.stringify(never)}); }`;
			const retirement = hook === "afterRetireIntent" || hook === "afterRetireUnlink";
			return spawnNsChild(`
const reservation = reserveOrStop(${JSON.stringify(sessionId)});
const writer = await ns.bindWriter({ path: ${JSON.stringify(from)}, sessionId: ${JSON.stringify(sessionId)}, reservation, mode: "owner" });
if (ns.isRefusal(writer)) { say({ refused: writer }); process.exit(0); }
${retirement ? `nsHooks.__setJournalNsHooksForTests({ ${hook}: ${stop} });` : ""}
const settled = await ns.moveOwnedNoReplace({
	writer, destination: ${JSON.stringify(to)}, reservation, drainAtSource: async () => {},
	hooks: { ${retirement ? "" : `${hook}: ${stop}`} },
});
say({ settled: settled.disposition, diagnostics: settled.diagnostics });`);
		}

		const before = ["afterStage", "beforeActivate"] as const;
		const after = ["afterActivate", "beforeSourceRetire", "afterRetireUnlink"] as const;

		it("a stop after the source's cleanup intent cancels it to the read-only snapshot", async () => {
			const a = path.join(scratch.dir, "intent.jsonl");
			const b = path.join(other, "intent.jsonl");
			const { sessionId, initial } = live(a);
			const child = stoppedMove(a, b, sessionId, "afterRetireIntent");
			expect(await child.next()).toBe("stopped");
			await child.kill();
			expect(recordOf(a)).toMatchObject({ disposition: "retire-pending", retired: { reason: "move-cleanup" } });
			expect(await resolveBinding(mutableFamily(a))).toMatchObject({ kind: "read-only", why: "source-retained" });
			// M.3: the cancelled cleanup leaves the committed move's source read-only, never active again.
			expect(recordOf(a)).toMatchObject({
				disposition: "read-only",
				move: { role: "source", phase: "destination-active" },
			});
			expect(recordOf(a).retired).toBeUndefined();
			expect(fs.readFileSync(a, "utf8")).toBe(initial);
			expect(await resolveBinding(mutableFamily(b))).toMatchObject({ kind: "active" });
		});

		it("keeps the original tree and its open scope with the active root after a process stop", async () => {
			const store = ok(treeStoreFor(new FileSessionStorage()));
			for (const cut of ["normal", "beforeActivate", "afterActivate", "afterRetireUnlink"] as const) {
				const { file: source, sessionId, initial } = live(path.join(scratch.dir, `${cut}-root.jsonl`));
				const destination = path.join(other, `${cut}-root.jsonl`);
				const liveRoot = await resolveBinding(mutableFamily(source));
				if (liveRoot.kind !== "active") throw new Error(JSON.stringify(liveRoot));
				const tree = ok(
					await beginTreeOperation(store, {
						rootKey: source,
						rootIncarnation: liveRoot.receipt.incarnation,
						operationId: randomUUID(),
						kind: "move",
						scopes: [{ namespace: store.namespace, rootKey: source, prefixes: [], exactKeys: [source] }],
					}),
				);
				expect(await resolveTreeBinding(store, source)).toMatchObject({ record: { treeId: tree.record.treeId } });
				if (cut === "normal") {
					const held = reservation(sessionId);
					const writer = await bound(source, sessionId, held);
					const result = await move(writer, destination, held);
					expect(result).toMatchObject({ disposition: "moved", diagnostics: [] });
					releaseWriter(result.binding as WriterBinding);
				} else {
					const child = stoppedMove(source, destination, sessionId, cut);
					try {
						expect(await child.next()).toBe("stopped");
					} finally {
						await child.kill();
					}
				}
				const [winner, loser] = cut === "beforeActivate" ? [source, destination] : [destination, source];
				expect(await resolveBinding(mutableFamily(winner))).toMatchObject({ kind: "active" });
				await resolveBinding(mutableFamily(loser));
				expect(fs.readFileSync(winner, "utf8")).toBe(initial);
				// design L Follow: the tree record recovers to the root that holds authority, from the committed move.
				const recovered = await resolveTreeBinding(store, winner);
				const inactive = await resolveTreeBinding(store, loser);
				expect({ cut, recovered, inactive }).toMatchObject({
					cut,
					recovered: { record: { treeId: tree.record.treeId, scopes: [{ state: "open" }] } },
					inactive: { kind: "no-record" },
				});
			}
		});

		it("a stop before destination-active recovers the source; after it, the destination", async () => {
			for (const direction of ["forward", "reverse"] as const) {
				for (const hook of [...before, ...after]) {
					const a = path.join(scratch.dir, `${direction}-${hook}.jsonl`);
					const b = path.join(other, `${direction}-${hook}.jsonl`);
					const { sessionId, initial } = live(a);
					let [from, to] = [a, b];
					if (direction === "reverse") {
						const held = reserved(sessionId);
						const writer = ok(await bindWriter({ path: a, sessionId, reservation: held, mode: "owner" }));
						const forward = await moveOwnedNoReplace({
							writer,
							destination: b,
							reservation: held,
							drainAtSource: async () => {},
						});
						expect(forward.disposition).toBe("moved");
						releaseWriter(forward.binding as WriterBinding);
						held.release();
						[from, to] = [b, a];
					}
					const child = stoppedMove(from, to, sessionId, hook);
					expect(await child.next()).toBe("stopped");
					await child.kill();
					const stoppedBefore = (before as readonly string[]).includes(hook);
					const [winner, loser] = stoppedBefore ? [from, to] : [to, from];
					const label = `${direction} ${hook}`;
					expect({ label, resolution: await resolveBinding(mutableFamily(winner)) }).toMatchObject({
						label,
						resolution: { kind: "active" },
					});
					const lost = await resolveBinding(mutableFamily(loser));
					if (stoppedBefore && hook === "afterStage") {
						expect({ label, lost }).toMatchObject({ label, lost: { kind: "vacant" } });
						expect({ label, move: recordOf(loser).move }).toEqual({ label, move: undefined });
					} else if (hook === "afterRetireUnlink") {
						// The source's pending move cleanup finalizes from the committed move record.
						expect({ label, lost }).toMatchObject({ label, lost: { kind: "vacant", why: "retired" } });
						expect({ label, exists: fs.existsSync(loser) }).toEqual({ label, exists: false });
					} else {
						const why = stoppedBefore ? "published-read-only" : "source-retained";
						expect({ label, lost }).toMatchObject({ label, lost: { kind: "read-only", why } });
					}
					// Only the winner binds and appends; the other name refuses a binding.
					const held = reservation(sessionId);
					expect({
						label,
						bind: await bindWriter({ path: loser, sessionId, reservation: held, mode: "owner" }),
					}).toMatchObject({ label, bind: { kind: "changed" } });
					const writer = await bound(winner, sessionId, held);
					ok(appendOwned(writer, bytes(message(9))));
					expect(fs.readFileSync(winner, "utf8")).toBe(initial + message(9));
					releaseWriter(writer);
				}
			}
		});

		it("a backup recovery refuses a source slot whose committed move made another slot authoritative", async () => {
			const a = path.join(scratch.dir, "redirect.jsonl");
			const b = path.join(other, "redirect.jsonl");
			const { sessionId } = live(a);
			const child = stoppedMove(a, b, sessionId, "beforeSourceRetire");
			expect(await child.next()).toBe("stopped");
			await child.kill();
			expect(await resolveBinding(mutableFamily(b))).toMatchObject({ kind: "active" });
			expect(await resolveBinding(mutableFamily(a))).toMatchObject({ kind: "read-only", why: "source-retained" });
			// The committed move marked its source read-only (M.3), and a backup never takes a redirected slot (D.8).
			const committed = recordOf(a);
			expect({
				disposition: committed.disposition,
				move: { role: committed.move?.role, phase: committed.move?.phase },
				...(await resurrect(a, b, sessionId)),
			}).toEqual({
				disposition: "read-only",
				move: { role: "source", phase: "destination-active" },
				recorded: "changed",
				a: "needs-recovery",
				b: "active",
				writable: ["other"],
			});
		});

		it("the destination record rolls forward from the source record's destination-active commit", async () => {
			const a = path.join(scratch.dir, "roll.jsonl");
			const b = path.join(other, "roll.jsonl");
			const { sessionId, initial } = live(a);
			const child = stoppedMove(a, b, sessionId, "beforeActivate");
			expect(await child.next()).toBe("stopped");
			await child.kill();
			// A stop between the two writes of the destination-active commit: the source record (the commit point) is
			// written, the destination record is still the read-only snapshot.
			rewriteRecord(a, record => ({
				...record,
				disposition: "read-only",
				move: { ...record.move!, phase: "destination-active" },
			}));
			expect(recordOf(b)).toMatchObject({ disposition: "read-only", move: { phase: "prepared" } });
			expect(await resolveBinding(mutableFamily(b))).toMatchObject({ kind: "active" });
			expect(recordOf(b)).toMatchObject({ disposition: "active", move: { phase: "destination-active" } });
			expect(await resolveBinding(mutableFamily(a))).toMatchObject({ kind: "read-only", why: "source-retained" });
			const writer = await bound(b, sessionId);
			ok(appendOwned(writer, bytes(message(2))));
			expect(fs.readFileSync(b, "utf8")).toBe(initial + message(2));
		});
	});

	it("an outdated stage is rejected when the source advanced", async () => {
		const { file, sessionId, initial } = live(path.join(scratch.dir, "a.jsonl"));
		const destination = path.join(other, "b.jsonl");
		const held = reservation(sessionId);
		const writer = await bound(file, sessionId, held);
		const settled = await move(writer, destination, held, {
			afterStage: () => {
				ok(appendOwned(writer, bytes(message(2))));
			},
		});
		expect(settled).toMatchObject({ disposition: "refused", binding: writer });
		expect(settled.diagnostics.join("\n")).toContain("outdated-stage");
		expect(fs.existsSync(destination)).toBe(false);
		expect(recordOf(destination)).toMatchObject({ disposition: "vacant" });
		expect(recordOf(destination).move).toBeUndefined();
		expect(recordOf(file).move).toBeUndefined();
		ok(appendOwned(writer, bytes(message(3))));
		expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2) + message(3));
		// A retry stages the current version and moves.
		const retried = await move(writer, destination, held);
		expect(retried.disposition).toBe("moved");
		expect(fs.readFileSync(destination, "utf8")).toBe(initial + message(2) + message(3));
	});

	it("the ID reservation is held across the move with no release window", async () => {
		const { file, sessionId } = live(path.join(scratch.dir, "a.jsonl"));
		const destination = path.join(other, "b.jsonl");
		const held = reservation(sessionId);
		const writer = await bound(file, sessionId, held);
		const probes: unknown[] = [];
		const probe = (point: string) => () => {
			const [seen] = runNsChildSync(`
const probed = nsReservation.probeSessionId(${JSON.stringify(sessionId)});
const taken = ns.reserveSessionId(${JSON.stringify(sessionId)});
say({ probed, taken: ns.isRefusal(taken) ? taken.kind : "reserved" });`);
			probes.push({ point, seen });
		};
		const hooks: MoveHooks = {
			afterStage: probe("afterStage"),
			afterPublish: probe("afterPublish"),
			beforeActivate: probe("beforeActivate"),
			afterActivate: probe("afterActivate"),
			beforeSourceRetire: probe("beforeSourceRetire"),
		};
		const settled = await move(writer, destination, held, hooks, async () => probe("drainAtSource")());
		expect(settled.disposition).toBe("moved");
		const points = [
			"drainAtSource",
			"afterStage",
			"afterPublish",
			"beforeActivate",
			"afterActivate",
			"beforeSourceRetire",
		];
		expect(probes).toEqual(points.map(point => ({ point, seen: { probed: "held", taken: "busy" } })));
		expect(held.held).toBe(true);
		probe("after")();
		expect(probes.at(-1)).toEqual({ point: "after", seen: { probed: "held", taken: "busy" } });
		ok(appendOwned(settled.binding as WriterBinding, bytes(message(2))));
		// A move under a released reservation refuses before anything is recorded.
		const next = path.join(scratch.dir, "c.jsonl");
		const second = live(next);
		const secondHeld = reserved(second.sessionId);
		const secondWriter = await bound(next, second.sessionId, secondHeld);
		secondHeld.release();
		let drained = 0;
		const refused = await move(secondWriter, path.join(other, "d.jsonl"), secondHeld, undefined, async () => {
			drained++;
		});
		expect(refused).toMatchObject({ disposition: "refused", binding: secondWriter });
		expect(drained).toBe(0);
		expect(fs.existsSync(path.join(other, "d.jsonl"))).toBe(false);
		expect(recordOf(next).move).toBeUndefined();
	});

	describe("the tree ledger (C10)", () => {
		function treeStore(): TreeStore {
			const store = treeStoreFor(new FileSessionStorage());
			if (isRefusal(store)) throw new Error(JSON.stringify(store));
			return store;
		}

		/** A live root `<dir>/<name>.jsonl` with a tree record, whose artifact directory holds managed children. */
		async function treeRoot(dir: string, name: string): Promise<{ rootKey: string; sessionId: string }> {
			const rootKey = path.join(dir, `${name}.jsonl`);
			const sessionId = randomUUID();
			const receipt = publishJournal(rootKey, sessionId, sessionHeader(sessionId) + message(1));
			const nested = createInitializedDirectory(path.join(dir, name), "sessions");
			if (isRefusal(nested)) throw new Error(JSON.stringify(nested));
			ok(
				await beginTreeOperation(treeStore(), {
					rootKey,
					rootIncarnation: receipt.incarnation!,
					operationId: randomUUID(),
					kind: "carry",
					scopes: [],
				}),
			);
			return { rootKey, sessionId };
		}

		function managed(key: string): ManagedChild {
			const scope = classifySlotScope(mutableFamily(key));
			if (isRefusal(scope) || scope.kind !== "managed-child") throw new Error(`${key}: ${JSON.stringify(scope)}`);
			return scope;
		}

		async function admittedAt(key: string, producerId: string): Promise<ProducerCapability> {
			const result = await admitProducer(managed(key), { producerId });
			if (result.kind !== "admitted") throw new Error(JSON.stringify(result));
			return result.capability;
		}

		/** A managed child at `key` published with `producerId`'s capability. */
		async function publishedChild(key: string, producerId: string) {
			const capability = await admittedAt(key, producerId);
			const sessionId = randomUUID();
			const initial = sessionHeader(sessionId) + message(1);
			publishJournal(key, sessionId, initial, capability);
			return { key, sessionId, initial, capability };
		}

		/** `publishedChild`, then its writer bound with that capability. */
		async function liveChild(key: string, producerId: string) {
			const child = await publishedChild(key, producerId);
			const held = reservation(child.sessionId);
			const writer = ok(
				await bindWriter({
					path: key,
					sessionId: child.sessionId,
					reservation: held,
					mode: "owner",
					admission: child.capability,
				}),
			);
			cleanups.push(() => releaseWriter(writer));
			return { ...child, held, writer };
		}

		/** The producer entries of `rootKey`'s tree record, by child name. */
		async function producers(rootKey: string) {
			const binding = await resolveTreeBinding(treeStore(), rootKey);
			if (!("record" in binding)) throw new Error(JSON.stringify(binding));
			return binding.record.producers.map(producer => ({
				child: path.basename(producer.childKey),
				producerId: producer.producerId,
				state: producer.state,
				operationId: producer.operationId,
			}));
		}

		it("the tree record follows the root move", async () => {
			const { rootKey, sessionId } = await treeRoot(scratch.dir, "root");
			const destination = path.join(other, "root.jsonl");
			const held = reservation(sessionId);
			const writer = await bound(rootKey, sessionId, held);
			const settled = await move(writer, destination, held);
			expect(settled.disposition).toBe("moved");
			expect(settled.diagnostics).toEqual([]);
			expect(await resolveTreeBinding(treeStore(), rootKey)).toEqual({ kind: "no-record" });
			const followed = await resolveTreeBinding(treeStore(), destination);
			if (!("record" in followed)) throw new Error(JSON.stringify(followed));
			expect(followed.record.root).toMatchObject({
				key: path.join(fs.realpathSync(other), "root.jsonl"),
				incarnation: (settled.binding as WriterBinding).receipt.incarnation,
			});
			expect(followed.record.redirects.at(-1)).toMatchObject({ moveId: settled.moveId });
		});

		it("a move into a managed-child slot without destinationAdmission refuses not-admitted and publishes nothing", async () => {
			await treeRoot(other, "root");
			const { file, sessionId, initial } = live(path.join(scratch.dir, "a.jsonl"));
			const destination = path.join(other, "root", "a.jsonl");
			const held = reservation(sessionId);
			const writer = await bound(file, sessionId, held);
			const settled = await move(writer, destination, held);
			expect(settled).toMatchObject({ disposition: "refused", binding: writer });
			expect(settled.diagnostics[0]).toStartWith("not-admitted");
			expect(fs.existsSync(destination)).toBe(false);
			ok(appendOwned(writer, bytes(message(2))));
			expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2));
		});

		it("a destinationAdmission revoked between the move's prepare and its destination commit refuses inside the commit", async () => {
			await treeRoot(other, "root");
			const { file, sessionId, initial } = live(path.join(scratch.dir, "a.jsonl"));
			const destination = path.join(other, "root", "a.jsonl");
			const admission = await admittedAt(destination, "p-dest");
			const held = reservation(sessionId);
			const writer = await bound(file, sessionId, held);
			// The seam: another process cancels the producer after the move checked it, before its commit.
			const revoke = () => {
				const said = runNsChildSync(`
const scope = ns.classifySlotScope(ns.resolveFamily(${JSON.stringify(destination)}, "mutate"));
const recovered = await ns.admitProducer(scope, { producerId: "p-dest" });
say(recovered.kind === "admitted" ? (await ns.settleProducer(recovered.capability, { kind: "cancelled" })).kind : recovered);`);
				expect(said).toEqual(["settled"]);
			};
			const settled = await move(writer, destination, held, { afterStage: revoke }, undefined, {
				destinationAdmission: admission,
			});
			expect(settled).toMatchObject({ disposition: "refused", binding: writer });
			expect(settled.diagnostics[0]).toStartWith("not-admitted");
			expect(settled.diagnostics[0]).toContain("revoked");
			expect(fs.existsSync(destination)).toBe(false);
			ok(appendOwned(writer, bytes(message(2))));
			expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2));
		});

		it("a stop after the destination commit recovers with the producer ID recorded in the move record and no second producer", async () => {
			await treeRoot(other, "root");
			const { file, sessionId, initial } = live(path.join(scratch.dir, "a.jsonl"));
			const destination = path.join(other, "root", "a.jsonl");
			const child = spawnNsChild(`
const reservation = reserveOrStop(${JSON.stringify(sessionId)});
const writer = await ns.bindWriter({ path: ${JSON.stringify(file)}, sessionId: ${JSON.stringify(sessionId)}, reservation, mode: "owner" });
if (ns.isRefusal(writer)) { say({ refused: writer }); process.exit(0); }
const scope = ns.classifySlotScope(ns.resolveFamily(${JSON.stringify(destination)}, "mutate"));
const admitted = await ns.admitProducer(scope, { producerId: "p-dest" });
if (admitted.kind !== "admitted") { say({ admitted }); process.exit(0); }
const settled = await ns.moveOwnedNoReplace({
	writer, destination: ${JSON.stringify(destination)}, reservation, drainAtSource: async () => {},
	destinationAdmission: admitted.capability,
	hooks: { afterActivate: () => { say("stopped"); holdUntilFile(${JSON.stringify(never)}); } },
});
say({ settled: settled.disposition });`);
			expect(await child.next()).toBe("stopped");
			await child.kill();
			expect(await resolveBinding(mutableFamily(destination))).toMatchObject({ kind: "active" });
			const producerId = recordOf(destination).move?.producerId;
			expect(producerId).toBe("p-dest");
			const recovered = await admittedAt(destination, producerId!);
			expect(recordOf(destination).capability).toMatchObject({
				producerId: "p-dest",
				capabilityId: recovered.capabilityId,
			});
			expect(await admitProducer(managed(destination), { producerId: "p-other" })).toMatchObject({ kind: "busy" });
			const held = reservation(sessionId);
			const writer = ok(
				await bindWriter({ path: destination, sessionId, reservation: held, mode: "owner", admission: recovered }),
			);
			cleanups.push(() => releaseWriter(writer));
			ok(appendOwned(writer, bytes(message(2))));
			expect(fs.readFileSync(destination, "utf8")).toBe(initial + message(2));
		});

		it("a move to a standalone destination needs no destinationAdmission", async () => {
			const { file, sessionId, initial } = live(path.join(scratch.dir, "a.jsonl"));
			const destination = path.join(other, "b.jsonl");
			expect(classifySlotScope(mutableFamily(destination))).toMatchObject({ kind: "standalone" });
			const held = reservation(sessionId);
			const settled = await move(await bound(file, sessionId, held), destination, held);
			expect(settled.disposition).toBe("moved");
			expect(fs.readFileSync(destination, "utf8")).toBe(initial);
		});

		it("rebindAtCommit prepares the destination before publication and keeps the source admitted", async () => {
			const { rootKey } = await treeRoot(scratch.dir, "root");
			const source = await liveChild(path.join(scratch.dir, "root", "c1.jsonl"), "p1");
			const destination = path.join(scratch.dir, "root", "c2.jsonl");
			const seen: unknown[] = [];
			const settled = await move(
				source.writer,
				destination,
				source.held,
				undefined,
				async () => {
					seen.push(await producers(rootKey));
					// The source capability still appends at the source until destination-active.
					ok(appendOwned(source.writer, bytes(message(2))));
				},
				{ rebindAtCommit: source.capability },
			);
			expect(settled.disposition).toBe("moved");
			expect(seen).toEqual([
				[
					{ child: "c1.jsonl", producerId: "p1", state: "admitted", operationId: undefined },
					{ child: "c2.jsonl", producerId: "p1", state: "rebinding", operationId: settled.moveId },
				],
			]);
			expect(fs.readFileSync(destination, "utf8")).toBe(source.initial + message(2));
		});

		it("the destination publication accepts only this move's prepared rebind", async () => {
			await treeRoot(scratch.dir, "root");
			const source = await liveChild(path.join(scratch.dir, "root", "c1.jsonl"), "p1");
			const destination = path.join(scratch.dir, "root", "c2.jsonl");
			const foreign = await prepareProducerRebind(source.capability, managed(destination), "another-move");
			if (foreign.kind !== "rebound") throw new Error(JSON.stringify(foreign));
			// Another move's prepared entry, presented as an ordinary destination admission.
			const prepared = await move(source.writer, destination, source.held, undefined, undefined, {
				destinationAdmission: foreign.capability,
			});
			expect(prepared.disposition).toBe("refused");
			expect(prepared.diagnostics[0]).toStartWith("not-admitted");
			expect(prepared.diagnostics[0]).toContain("prepared");
			expect(fs.existsSync(destination)).toBe(false);
			// No entry at all: the other move abandoned its preparation.
			expect(await abandonProducerRebind(foreign.capability, "another-move")).toEqual({ kind: "abandoned" });
			const none = await move(source.writer, destination, source.held, undefined, undefined, {
				destinationAdmission: foreign.capability,
			});
			expect(none.disposition).toBe("refused");
			expect(none.diagnostics[0]).toStartWith("not-admitted");
			expect(fs.existsSync(destination)).toBe(false);
			ok(appendOwned(source.writer, bytes(message(2))));
		});

		it("rebindAtCommit leaves the source capability valid after a pre-commit refusal", async () => {
			const { rootKey } = await treeRoot(scratch.dir, "root");
			const source = await liveChild(path.join(scratch.dir, "root", "c1.jsonl"), "p1");
			const destination = path.join(scratch.dir, "root", "c2.jsonl");
			// The destination is occupied after the rebind was prepared, before the publishing commit.
			const occupy = () => fs.writeFileSync(destination, "foreign\n");
			const settled = await move(source.writer, destination, source.held, { afterStage: occupy }, undefined, {
				rebindAtCommit: source.capability,
			});
			expect(settled.disposition).toBe("refused");
			expect(await producers(rootKey)).toEqual([
				{ child: "c1.jsonl", producerId: "p1", state: "admitted", operationId: undefined },
			]);
			ok(appendOwned(source.writer, bytes(message(2))));
			expect(fs.readFileSync(source.key, "utf8")).toBe(source.initial + message(2));
			expect(fs.readFileSync(destination, "utf8")).toBe("foreign\n");
		});

		for (const refuseAbandon of [false, true]) {
			it(
				refuseAbandon
					? "a pre-commit refusal whose rebind cancellation is refused says the rebind stays, with the refusal"
					: "control: a pre-commit refusal cancels the prepared rebind and says nothing of it",
				async () => {
					const { rootKey } = await treeRoot(scratch.dir, "root");
					const source = await liveChild(path.join(scratch.dir, "root", "c1.jsonl"), "p1");
					const destination = path.join(scratch.dir, "root", "c2.jsonl");
					// The drain fails after the rebind was prepared; from then on the tree store confirms no commit.
					let drained = false;
					__setTreeStoreFaultForTests({ write: () => refuseAbandon && drained });
					let settled: MoveSettlement;
					try {
						settled = await move(
							source.writer,
							destination,
							source.held,
							undefined,
							async () => {
								drained = true;
								throw Object.assign(new Error("the fixture's drain failed"), { code: "EIO" });
							},
							{ rebindAtCommit: source.capability },
						);
					} finally {
						__setTreeStoreFaultForTests(undefined);
					}
					const rebindNotes = settled.diagnostics.filter(said => said.includes("producer rebind"));
					const states = (await producers(rootKey)).map(({ child, state }) => [child, state]);
					if (!refuseAbandon) {
						expect({ disposition: settled.disposition, rebindNotes, states }).toEqual({
							disposition: "refused",
							rebindNotes: [],
							states: [["c1.jsonl", "admitted"]],
						});
						return;
					}
					expect({ disposition: settled.disposition, rebindNotes }).toEqual({
						disposition: "refused",
						rebindNotes: [
							expect.stringMatching(
								/^the move's prepared producer rebind stays: its cancellation was refused \(unknown: the tree commit \S+ was not confirmed( \(scope: [^()]*\))?\)$/,
							),
						],
					});
				},
			);
		}

		it("destination-active activates the destination and revokes the source in one commit", async () => {
			const { rootKey } = await treeRoot(scratch.dir, "root");
			const source = await liveChild(path.join(scratch.dir, "root", "c1.jsonl"), "p1");
			const destination = path.join(scratch.dir, "root", "c2.jsonl");
			const settled = await move(source.writer, destination, source.held, undefined, undefined, {
				rebindAtCommit: source.capability,
			});
			expect(settled.disposition).toBe("moved");
			expect(settled.diagnostics).toEqual([]);
			expect((await producers(rootKey)).map(({ child, state }) => [child, state])).toEqual([
				["c1.jsonl", "revoked"],
				["c2.jsonl", "rebound"],
			]);
			// The state each slot's next write reads (a crash between the two writes: the move activation recovery rows).
			expect(recordOf(source.key).capability).toMatchObject({ producerId: "p1", state: "revoked" });
			expect(recordOf(destination).capability).toMatchObject({ producerId: "p1", state: "rebound" });
			expect(appendOwned(source.writer, bytes(message(2)))).toMatchObject({ kind: "changed" });
			ok(appendOwned(settled.binding as WriterBinding, bytes(message(3))));
			expect(fs.readFileSync(destination, "utf8")).toBe(source.initial + message(3));
		});

		/** A child that admits `p1` again at `from` (recovery), binds it and moves to `to` with `rebindAtCommit`. */
		function rebindingMove(from: string, to: string, sessionId: string, stop: string): NsChild {
			return spawnNsChild(`
const reservation = reserveOrStop(${JSON.stringify(sessionId)});
const source = await ns.admitProducer(ns.classifySlotScope(ns.resolveFamily(${JSON.stringify(from)}, "mutate")), { producerId: "p1" });
if (source.kind !== "admitted") { say({ source }); process.exit(0); }
const writer = await ns.bindWriter({
	path: ${JSON.stringify(from)}, sessionId: ${JSON.stringify(sessionId)}, reservation, mode: "owner", admission: source.capability,
});
if (ns.isRefusal(writer)) { say({ refused: writer }); process.exit(0); }
const halt = () => { say("stopped"); holdUntilFile(${JSON.stringify(never)}); };
let armed = false;
${stop}
const settled = await ns.moveOwnedNoReplace({
	writer, destination: ${JSON.stringify(to)}, reservation, drainAtSource: async () => {},
	rebindAtCommit: source.capability, hooks,
});
say({ settled: settled.disposition, diagnostics: settled.diagnostics });`);
		}

		it("a stop between destination publication and destination-active leaves the source capability valid", async () => {
			const { rootKey } = await treeRoot(scratch.dir, "root");
			const source = await publishedChild(path.join(scratch.dir, "root", "c1.jsonl"), "p1");
			const destination = path.join(scratch.dir, "root", "c2.jsonl");
			const child = rebindingMove(
				source.key,
				destination,
				source.sessionId,
				"const hooks = { beforeActivate: halt };",
			);
			expect(await child.next()).toBe("stopped");
			await child.kill();
			expect(await resolveBinding(mutableFamily(source.key))).toMatchObject({ kind: "active" });
			expect(await resolveBinding(mutableFamily(destination))).toMatchObject({
				kind: "read-only",
				why: "published-read-only",
			});
			expect((await producers(rootKey)).find(entry => entry.child === "c1.jsonl")?.state).toBe("admitted");
			const recovered = await admittedAt(source.key, "p1");
			expect(recovered.capabilityId).toBe(source.capability.capabilityId);
			const held = reservation(source.sessionId);
			const writer = ok(
				await bindWriter({
					path: source.key,
					sessionId: source.sessionId,
					reservation: held,
					mode: "owner",
					admission: recovered,
				}),
			);
			cleanups.push(() => releaseWriter(writer));
			ok(appendOwned(writer, bytes(message(2))));
			expect(fs.readFileSync(source.key, "utf8")).toBe(source.initial + message(2));
		});

		it("restart finishes the committed move's producer rebind before allowing a destination writer", async () => {
			for (const cut of ["uninterrupted", "afterActivate"] as const) {
				const { rootKey } = await treeRoot(scratch.dir, `root-${cut}`);
				const childDir = rootKey.slice(0, -".jsonl".length);
				const source = await publishedChild(path.join(childDir, "c1.jsonl"), "p1");
				const destination = path.join(childDir, "c2.jsonl");
				const stop = cut === "afterActivate" ? "const hooks = { afterActivate: halt };" : "const hooks = {};";
				const mover = rebindingMove(source.key, destination, source.sessionId, stop);
				if (cut === "afterActivate") {
					try {
						expect(await mover.next()).toBe("stopped");
					} finally {
						await mover.kill();
					}
				} else {
					expect(await mover.next()).toMatchObject({ settled: "moved", diagnostics: [] });
					expect(await mover.finish()).toBe(0);
				}
				expect(await resolveBinding(mutableFamily(destination))).toMatchObject({ kind: "active" });
				const admission = await admitProducer(managed(destination), { producerId: "p1" });
				const ledger = (await producers(rootKey)).map(({ child, state }) => [child, state]);
				expect({ cut, admission: admission.kind, ledger, slot: recordOf(destination).capability?.state }).toEqual({
					cut,
					admission: "admitted",
					ledger: [
						["c1.jsonl", "revoked"],
						["c2.jsonl", "rebound"],
					],
					slot: "rebound",
				});
			}
		});

		it("a rebindAtCommit move stopped after destination-active lets the producer write at the destination", async () => {
			const { rootKey } = await treeRoot(scratch.dir, "root");
			const source = await publishedChild(path.join(scratch.dir, "root", "c1.jsonl"), "p1");
			const destination = path.join(scratch.dir, "root", "c2.jsonl");
			const mover = rebindingMove(
				source.key,
				destination,
				source.sessionId,
				"const hooks = { afterActivate: halt };",
			);
			expect(await mover.next()).toBe("stopped");
			await mover.kill();
			// Every recovery entry a fresh process has: the binding of both slots, the tree records, the move record.
			expect(await resolveBinding(mutableFamily(destination))).toMatchObject({ kind: "active" });
			await resolveBinding(mutableFamily(source.key));
			const producerId = recordOf(destination).move?.producerId;
			expect(producerId).toBe("p1");
			const states = (await producers(rootKey)).map(({ child, state }) => [child, state]);
			const recovered = await admitProducer(managed(destination), { producerId: producerId! });
			// D.6/D.9: destination-active turns the destination entry rebound and the source entry revoked together;
			// "the move record names the prepared entry, so recovery resumes or cancels it".
			expect({ recovered: recovered.kind, states }).toEqual({
				recovered: "admitted",
				states: [
					["c1.jsonl", "revoked"],
					["c2.jsonl", "rebound"],
				],
			});
			if (recovered.kind !== "admitted") return;
			const writer = ok(
				await bindWriter({
					path: destination,
					sessionId: source.sessionId,
					reservation: reservation(source.sessionId),
					mode: "owner",
					admission: recovered.capability,
				}),
			);
			cleanups.push(() => releaseWriter(writer));
			ok(appendOwned(writer, bytes(message(2))));
			expect(fs.readFileSync(destination, "utf8")).toBe(source.initial + message(2));
		});

		describe("multi-scope recovery of move activation", () => {
			const rollBack = ["intent-copy", "intent-copies"];
			const rollForward = ["intent-commit", "intent-update", "intent-cleanup"];
			for (const step of [...rollBack, ...rollForward]) {
				const outcome = rollBack.includes(step) ? "rolled back" : "rolled forward";
				it(`a move activation killed at ${step} is ${outcome}, then settled from the committed move`, async () => {
					// Source and destination under roots in two directories: the activation writes both scope records.
					const from = await treeRoot(scratch.dir, "r1");
					const to = await treeRoot(other, "r2");
					const source = await publishedChild(path.join(scratch.dir, "r1", "c1.jsonl"), "p1");
					const destination = path.join(other, "r2", "c2.jsonl");
					const stop = `
nsHooks.__setJournalNsHooksForTests({ treeStep(step: string) { if (armed && step === ${JSON.stringify(step)}) halt(); } });
const hooks = { afterActivate: () => { armed = true; } };`;
					const child = rebindingMove(source.key, destination, source.sessionId, stop);
					expect(await child.next()).toBe("stopped");
					await child.kill();
					const outer = await producers(from.rootKey);
					expect(intentCopies(scratch.dir)).toEqual([]);
					const inner = await producers(to.rootKey);
					expect(intentCopies(scratch.dir)).toEqual([]);
					expect(intentCopies(other)).toEqual([]);
					// The tree ledger's own multi-scope recovery: every scope answers one state of the activation.
					const states = [...outer, ...inner].map(({ child, state }) => [child, state]);
					expect(states).toEqual(
						rollBack.includes(step)
							? [
									["c1.jsonl", "admitted"],
									["c2.jsonl", "rebinding"],
								]
							: [
									["c1.jsonl", "revoked"],
									["c2.jsonl", "rebound"],
								],
					);
					// The committed move record decides its prepared rebind (D.9): the destination's recovery resumes a
					// rolled-back activation, so no step leaves the producer admitted at the source of a committed move.
					expect(await resolveBinding(mutableFamily(destination))).toMatchObject({ kind: "active" });
					const settled = [...(await producers(from.rootKey)), ...(await producers(to.rootKey))];
					expect(settled.map(({ child, state }) => [child, state])).toEqual([
						["c1.jsonl", "revoked"],
						["c2.jsonl", "rebound"],
					]);
				});
			}
		});
	});
});
