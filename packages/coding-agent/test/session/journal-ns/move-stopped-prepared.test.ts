/**
 * A move stopped after its preparation (D.3, D.8): `probeLiveEntries` reports the prepared move in both directories
 * after the mover is gone, and a backup recovery neither records into nor publishes at the slot the move reserved.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	acquireOfflineMigration,
	admitBackupRecovery,
	isRefusal,
	probeLiveEntries,
	publishAbsent,
	recordBackupRecovery,
	releaseStage,
	resolveDirectory,
	tryWithGates,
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
});
