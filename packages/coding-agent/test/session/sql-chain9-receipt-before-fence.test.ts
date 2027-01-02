/**
 * CHAIN9 (design r6, section 4): the receipt gate decides before the fence. A journal write's attempt reads its
 * request's receipt first; a receipt found answers the request (`done`: `replayed`) and the attempt does no work, so
 * no lease fence runs for it. Here a late attempt of a request whose receipt is `done` runs while another connection
 * holds the lease table locked (PostgreSQL `ACCESS EXCLUSIVE`, MySQL and MariaDB `LOCK TABLES ... WRITE`), which a
 * fence waits for past its bound (LEASE_FENCE_LOCK_BOUND_MS). The late attempt must answer `replayed` from the
 * receipt while the lock is held, not the fence's timeout. The arm with no lock is the control. A store that claims
 * sessions fences its writes; SQLite claims with an OS lock and has no lease table, so the row runs on the servers.
 */
import { describe, expect, it, vi } from "bun:test";
import * as journalRevision from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { SQL } from "bun";
import {
	type Answer,
	answerOf,
	count,
	journalWrite,
	journalWrites,
	line,
	receipts,
	requestIds,
	seed,
	session,
} from "./sql-chain9-fixture";
import { lostReplyClient, lostReplyFault } from "./sql-lost-reply-fault";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";

/** The lease table of `db`, locked by another connection until the returned function runs. */
async function lockLeaseTable(db: LeaseDb): Promise<() => Promise<void>> {
	const postgres = db.adapter === "postgres";
	const outside = new SQL(db.dsn, { max: 1 });
	const locker = await outside.reserve();
	try {
		if (postgres) {
			await locker.unsafe("BEGIN");
			await locker.unsafe(`LOCK TABLE ${db.leaseTable} IN ACCESS EXCLUSIVE MODE`);
		} else {
			await locker.unsafe(`LOCK TABLES ${db.leaseTable} WRITE`);
		}
	} catch (error) {
		locker.release();
		await outside.close({ timeout: 0 });
		throw error;
	}
	let held = true;
	return async () => {
		if (!held) return;
		held = false;
		try {
			await locker.unsafe(postgres ? "ROLLBACK" : "UNLOCK TABLES");
		} finally {
			locker.release();
			await outside.close({ timeout: 0 });
		}
	};
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url || adapter === "sqlite")(`CHAIN9 receipt before fence (${adapter})`, () => {
		for (const locked of [false, true]) {
			it(`A late attempt of a request whose receipt is done answers replayed from the receipt ${locked ? "while another connection holds the lease table locked, not the fence's timeout" : "(control: no lock)"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(locked ? 39 : 40);
				await seed(db, s.file, s.id);
				const fault = lostReplyFault(adapter, journalWrite(s.file));
				// A store that claims sessions: every write of a session's path runs the lease fence.
				const store = await db.open({ wrap: client => lostReplyClient(client, adapter, fault) });
				const writer = store.openWriter(s.file);
				const X = line(`x-fence-${locked}`, "the append a late attempt sends again");
				// The first attempt commits and its answer is lost; the settle at once finds its receipt `done`.
				fault.armed = true;
				const from = fault.sent.length;
				const first = await answerOf(writer.append(X));
				const [id] = requestIds(fault, from);
				await writer.close().catch(() => undefined);
				if (fault.lost !== 1 || id === undefined || first.answer !== "replayed") {
					throw new Error(`UNKNOWN: the append did not lose its answer once and settle done (${first.answer})`);
				}
				const unlock = locked ? await lockLeaseTable(db) : async () => undefined;
				let lockHeld = locked;
				// The lock is let go at the latest after this long, so a wait for it ends the row.
				const letGo = setTimeout(() => {
					lockHeld = false;
					void unlock().catch(() => undefined);
				}, 15_000);
				let lateAnswer: Answer;
				let whileLocked: boolean;
				const beforeLate = fault.sent.length;
				const late = store.openWriter(s.file);
				// The late attempt: one call whose request carries the settled id.
				const formed = vi.spyOn(journalRevision, "newRequestId").mockReturnValueOnce(id);
				try {
					lateAnswer = await answerOf(late.append(X));
					whileLocked = lockHeld;
				} finally {
					formed.mockRestore();
					clearTimeout(letGo);
					await unlock();
				}
				await late.close().catch(() => undefined);
				const lateIds = requestIds(fault, beforeLate);
				if (!lateIds.includes(id)) {
					throw new Error(`UNKNOWN: the late attempt did not carry the settled id (${lateIds.join(", ")})`);
				}
				const row = await db.row(s.file);
				expect({
					late: lateAnswer.answer,
					whileLocked,
					lateWrites: journalWrites(fault, s.file, beforeLate),
					once: count(row?.content, X),
					receipt: (await receipts(db)).get(id),
				}).toEqual({
					late: "replayed",
					whileLocked: locked,
					lateWrites: 0,
					once: 1,
					receipt: "done",
				});
			}, 60_000);
		}
	});
}
