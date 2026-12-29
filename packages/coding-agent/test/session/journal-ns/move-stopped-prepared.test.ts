/**
 * A move stopped after its preparation (D.3, D.8): `probeLiveEntries` reports the prepared move in both directories
 * after the mover is gone, and a backup recovery neither records into nor publishes at the slot the move reserved.
 * Past preparation, a move record is a pending intent exactly while something is still owed on it: a `source-active`
 * attempt keeps its retained snapshot, and a stop at `destination-active` still owes the source cleanup (the source
 * directory reads live, the destination idle); a completed move leaves neither directory live.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	acquireOfflineMigration,
	admitBackupRecovery,
	appendOwned,
	bindWriter,
	isRefusal,
	moveOwnedNoReplace,
	probeLiveEntries,
	publishAbsent,
	recordBackupRecovery,
	releaseStage,
	releaseWriter,
	resolveDirectory,
	tryWithGates,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import type { DecisionRecord } from "../../../src/session/journal-ns/decision-record";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import {
	decisionRecordOf,
	mutableFamily,
	publishJournal,
	reserved,
	sealedStage,
	sessionHeader,
	spawnNsChild,
	type NsChild,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";

function message(n: number): string {
	return `${JSON.stringify({ type: "message", n })}\n`;
}

describe("journal-ns a move stopped after its preparation", () => {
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

	function recordOf(file: string): DecisionRecord {
		return decisionRecordOf(path.dirname(file), path.basename(file)).record;
	}

	function probe(dir: string) {
		const ref = resolveDirectory(dir, "mutate");
		if (isRefusal(ref)) throw new Error(JSON.stringify(ref));
		return tryWithGates([ref], gates => probeLiveEntries(gates, dir));
	}

	/** A child that binds `src`, starts moving it to `dst` and holds inside `drainAtSource` (after the preparation). */
	async function moverAtDrain(): Promise<{ child: NsChild; src: string; dst: string; sessionId: string }> {
		const sessionId = randomUUID();
		const src = path.join(scratch.dir, "moving.jsonl");
		publishJournal(src, sessionId, sessionHeader(sessionId) + message(1));
		const dst = path.join(scratch.domain("dest").dir, "moving.jsonl");
		const child = spawnNsChild(`
const reservation = reserveOrStop(${JSON.stringify(sessionId)});
const writer = await ns.bindWriter({ path: ${JSON.stringify(src)}, sessionId: ${JSON.stringify(sessionId)}, reservation, mode: "owner" });
if (ns.isRefusal(writer)) { say({ refused: writer }); process.exit(0); }
const settled = await ns.moveOwnedNoReplace({
	writer,
	destination: ${JSON.stringify(dst)},
	reservation,
	drainAtSource: async () => { say("prepared"); holdUntilFile(${JSON.stringify(never)}); },
});
say({ settled: settled.disposition, diagnostics: settled.diagnostics });`);
		expect(await child.next()).toBe("prepared");
		return { child, src, dst, sessionId };
	}

	it("while the mover lives, the probe sees its leases in both directories", async () => {
		const { child, src, dst } = await moverAtDrain();
		try {
			expect(probe(path.dirname(src))).toMatchObject({
				kind: "live",
				entries: expect.arrayContaining([{ path: src, why: "slot-lease", state: "held" }]),
			});
			expect(probe(path.dirname(dst))).toMatchObject({
				kind: "live",
				entries: expect.arrayContaining([{ path: dst, why: "slot-lease", state: "held" }]),
			});
		} finally {
			await child.kill();
		}
	});

	it("after the mover stops, the probe still reports the prepared move in both directories", async () => {
		const { child, src, dst } = await moverAtDrain();
		await child.kill();
		// Setup observed: both records carry the prepared move; nothing resolved it.
		const moveId = recordOf(src).move?.operationId;
		expect(recordOf(src).move).toMatchObject({ role: "source", phase: "prepared" });
		expect(recordOf(dst)).toMatchObject({ disposition: "vacant", move: { role: "destination", phase: "prepared" } });
		const atSource = probe(path.dirname(src));
		const atDestination = probe(path.dirname(dst));
		expect(atDestination).toMatchObject({
			kind: "live",
			entries: expect.arrayContaining([expect.objectContaining({ path: dst, operationId: moveId })]),
		});
		expect(atSource).toMatchObject({
			kind: "live",
			entries: expect.arrayContaining([expect.objectContaining({ path: src, operationId: moveId })]),
		});
	});

	it("a backup recovery neither records into nor publishes at a slot the stopped move reserved", async () => {
		const { child, dst, sessionId } = await moverAtDrain();
		await child.kill();
		expect(recordOf(dst)).toMatchObject({ disposition: "vacant", move: { role: "destination", phase: "prepared" } });
		const family = mutableFamily(dst);
		// Control: an ordinary publication honours the reservation.
		{
			const reservation = reserved(sessionId);
			const sealed = sealedStage(family, sessionHeader(sessionId));
			try {
				expect(
					tryWithGates([family], gates =>
						publishAbsent(gates, family, sealed, { kind: "journal", sessionId, reservation, reason: "create" }),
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
		const text = sessionHeader(sessionId) + message(9);
		fs.writeFileSync(backup, text);
		const held = acquireOfflineMigration();
		if (isRefusal(held)) throw new Error(JSON.stringify(held));
		cleanups.push(() => held.release());
		const recorded = await recordBackupRecovery(held, dst, backup);
		if (!isRefusal(recorded)) {
			const listed = await admitBackupRecovery(dst);
			const candidate =
				!isRefusal(listed) && "candidates" in listed
					? listed.candidates.find(c => c.provenance === "recorded")
					: undefined;
			if (candidate) {
				const reservation = reserved(sessionId);
				const sealed = sealedStage(family, fs.readFileSync(backup));
				try {
					tryWithGates([family], gates =>
						publishAbsent(gates, family, sealed, {
							kind: "journal",
							sessionId,
							reservation,
							reason: "backup-recovery",
							backup: candidate,
						}),
					);
				} finally {
					releaseStage(sealed);
					reservation.release();
				}
			}
		}
		expect(recorded).toMatchObject({ kind: "changed" });
		// Nothing was published at the reserved slot.
		expect(fs.existsSync(dst)).toBe(false);
	});

	/** `src` published with one message, and its destination in a second ready domain. */
	function journalPair(name: string): { src: string; dst: string; sessionId: string } {
		const sessionId = randomUUID();
		const src = path.join(scratch.dir, name);
		publishJournal(src, sessionId, sessionHeader(sessionId) + message(1));
		return { src, dst: path.join(scratch.domain("dest").dir, name), sessionId };
	}

	/** A child that binds `src`, moves it to `dst` with `hooks` (a move hooks object literal), says the result, holds. */
	function mover(src: string, dst: string, sessionId: string, hooks: string): NsChild {
		return spawnNsChild(`
const reservation = reserveOrStop(${JSON.stringify(sessionId)});
const writer = await ns.bindWriter({ path: ${JSON.stringify(src)}, sessionId: ${JSON.stringify(sessionId)}, reservation, mode: "owner" });
if (ns.isRefusal(writer)) { say({ refused: writer }); process.exit(0); }
const settled = await ns.moveOwnedNoReplace({ writer, destination: ${JSON.stringify(dst)}, reservation, drainAtSource: async () => {}, hooks: ${hooks} });
say({ settled: settled.disposition, moveId: settled.moveId });
holdUntilFile(${JSON.stringify(never)});`);
	}

	/** A mover stopped (killed) after the `destination-active` commit, before the source cleanup. */
	async function stoppedAtDestinationActive(): Promise<{ src: string; dst: string; moveId: string | undefined }> {
		const { src, dst, sessionId } = journalPair("committed.jsonl");
		const child = mover(
			src,
			dst,
			sessionId,
			`{ afterActivate: () => { say("stopped"); holdUntilFile(${JSON.stringify(never)}); } }`,
		);
		expect(await child.next()).toBe("stopped");
		await child.kill();
		// Setup observed: the source record committed the move and keeps the read-only source; nothing cleaned it.
		const moveId = recordOf(src).move?.operationId;
		expect(recordOf(src)).toMatchObject({
			disposition: "read-only",
			move: { role: "source", phase: "destination-active" },
		});
		expect(recordOf(src).move?.retained).toBeUndefined();
		expect(recordOf(dst)).toMatchObject({
			disposition: "active",
			move: { role: "destination", phase: "destination-active" },
		});
		return { src, dst, moveId };
	}

	it("a move stopped at source-active stays a pending intent in both directories", async () => {
		const { src, dst, sessionId } = journalPair("source-active.jsonl");
		// A second link to the published destination fails its single-link check: the attempt ends source-active.
		const extra = path.join(scratch.root, "extra-link");
		const child = mover(
			src,
			dst,
			sessionId,
			`{ afterPublish: () => fs.linkSync(${JSON.stringify(dst)}, ${JSON.stringify(extra)}) }`,
		);
		const said = await child.next();
		await child.kill();
		expect(said).toMatchObject({ settled: "published-read-only" });
		const moveId = recordOf(src).move?.operationId;
		expect(recordOf(src)).toMatchObject({ disposition: "active", move: { role: "source", phase: "source-active" } });
		expect(recordOf(dst)).toMatchObject({
			disposition: "read-only",
			move: { role: "destination", phase: "source-active" },
		});
		expect(probe(path.dirname(src))).toEqual({
			kind: "live",
			entries: [{ path: src, why: "pending-intent", state: "held", operationId: moveId }],
		});
		expect(probe(path.dirname(dst))).toEqual({
			kind: "live",
			entries: [{ path: dst, why: "pending-intent", state: "held", operationId: moveId }],
		});
	});

	it("a move stopped at destination-active is a pending intent in the source directory", async () => {
		const { src, moveId } = await stoppedAtDestinationActive();
		expect(probe(path.dirname(src))).toEqual({
			kind: "live",
			entries: [{ path: src, why: "pending-intent", state: "held", operationId: moveId }],
		});
	});

	it("a move stopped at destination-active owes nothing in the destination directory", async () => {
		const { dst } = await stoppedAtDestinationActive();
		expect(probe(path.dirname(dst))).toEqual({ kind: "idle" });
	});

	it("a completed move leaves neither directory live", async () => {
		const { src, dst, sessionId } = journalPair("completed.jsonl");
		const reservation = reserved(sessionId);
		cleanups.push(() => reservation.release());
		const writer = await bindWriter({ path: src, sessionId, reservation, mode: "owner" });
		if (isRefusal(writer)) throw new Error(JSON.stringify(writer));
		const settled = await moveOwnedNoReplace({
			writer,
			destination: dst,
			reservation,
			drainAtSource: async () => {},
		});
		expect(settled.disposition).toBe("moved");
		releaseWriter(settled.binding as WriterBinding);
		// Setup observed: both records keep the committed move; the source is retired.
		expect(recordOf(src)).toMatchObject({ disposition: "retired", move: { phase: "destination-active" } });
		expect(recordOf(dst)).toMatchObject({ disposition: "active", move: { phase: "destination-active" } });
		expect(probe(path.dirname(src))).toEqual({ kind: "idle" });
		expect(probe(path.dirname(dst))).toEqual({ kind: "idle" });
	});

	it("a completed move whose source was retained leaves neither directory live", async () => {
		const { src, dst, sessionId } = journalPair("retained.jsonl");
		const reservation = reserved(sessionId);
		cleanups.push(() => reservation.release());
		const writer = await bindWriter({ path: src, sessionId, reservation, mode: "owner" });
		if (isRefusal(writer)) throw new Error(JSON.stringify(writer));
		__setJournalNsHooksForTests({
			retireUnlink: target => {
				if (target === src) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
			},
		});
		const settled = await moveOwnedNoReplace({
			writer,
			destination: dst,
			reservation,
			drainAtSource: async () => {},
		});
		__setJournalNsHooksForTests(undefined);
		expect(settled.disposition).toBe("moved-source-retained");
		const moved = settled.binding as WriterBinding;
		// The destination binding is the writable one.
		expect(isRefusal(appendOwned(moved, Buffer.from(message(2))))).toBe(false);
		releaseWriter(moved);
		expect(recordOf(src)).toMatchObject({
			disposition: "read-only",
			move: { role: "source", phase: "destination-active", retained: true },
		});
		expect(probe(path.dirname(src))).toEqual({ kind: "idle" });
		expect(probe(path.dirname(dst))).toEqual({ kind: "idle" });
	});
});
