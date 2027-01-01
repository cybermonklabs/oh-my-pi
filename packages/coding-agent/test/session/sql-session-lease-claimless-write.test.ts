/**
 * A PostgreSQL write of a session its store holds no claim on, beside the claim's holder writing that session.
 *
 * Such a write passes its lease check when the holder's row is stale to its own store: the holder's process
 * stalled, or, as here, the holder's expiry is longer than that store's. It then holds the session's advisory
 * lock until its `COMMIT`. A beat of the holder can renew the row after that check, which extends the holder's
 * own validity, so the holder's next write sends no confirmation (the exclusive try of the session's lock that
 * would have found the other write open). The holder's check takes that lock shared. When the write without a
 * claim took it shared too, the holder's write committed, and the other write, whose check had passed before it,
 * committed after it and replaced it. The write without a claim now takes the lock exclusively before it reads
 * the lease, so the holder's check waits for it, and past its 2 s bound refuses the holder's write.
 *
 * The case answers, beside the outcomes, that the other write's check passed (it paused after it) and that the
 * holder's beat renewed the row, so a setup that missed either cannot read as the fix.
 *
 * Real timers: the subject is a real server's advisory locks and clock. PostgreSQL only, as
 * `OMP_TEST_SQL_POSTGRES_URL` names it; MySQL and MariaDB check the lease by row locks.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionLeaseFenceTimeoutError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	reserveWrapped,
	transcript,
	until,
} from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
/** A session id of the canonical form, built here so that the source holds no id literal. */
const ID = ["0199d000", "0000", "7000", "8000", "000000000c1a"].join("-");
/** The holder's timings. */
const HOLDER = { expiryMs: 5000, heartbeatMs: 200 };
/** The other store's: its expiry is shorter, so the holder's row is stale to it 3.6 s after a beat. */
const OTHER = { expiryMs: 3600, heartbeatMs: 100 };
/** The read of the other store's lease check: another holder's fresh row, its values written in or bound. */
const FOREIGN_READ = /WHERE session_id = \S+ AND holder <> \S+ AND NOT /;
/** The beat's first pass, its update of the rows it takes without waiting. */
const FIRST_PASS = /UPDATE \S+ SET heartbeat_at = .*SKIP LOCKED/s;
/** A try of the session's lock: a claim's, or a confirmation's. */
const LOCK_TRY = /pg_try_advisory_xact_lock\(/;

function sessionFile(db: LeaseDb): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-12-31T00-00-00-000Z_${ID}.jsonl`);
}

/** How a write ended: `committed`, the name of a fence timeout, or the error's message. */
function outcome(write: Promise<void>): Promise<string> {
	return write.then(
		() => "committed",
		(err: unknown) =>
			err instanceof SessionLeaseFenceTimeoutError
				? "SessionLeaseFenceTimeoutError"
				: err instanceof Error
					? err.message
					: String(err),
	);
}

describe.skipIf(!URL_ENV)("a PostgreSQL write without a claim beside the claim's holder", () => {
	it("holds the holder's next write at the session's lock after a beat renewed the row its check read as stale: the holder's write is refused, not committed and then replaced", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		/** First passes the holder may still send; the rest fail before they reach the server. */
		let beatsAllowed = 0;
		let renewals = 0;
		let lockTries = 0;
		const holderClient = (base: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: base.options,
			unsafe: (query, values) => base.unsafe(query, values),
			transaction: callback => base.transaction(callback),
			end: () => base.end?.() ?? Promise.resolve(),
			...reserveWrapped(base, (connection: SqlSessionStorageTransaction) => ({
				async unsafe(query, values) {
					if (FIRST_PASS.test(query)) {
						if (beatsAllowed === 0) throw new Error("the test holds this beat back");
						beatsAllowed--;
						const answer = await connection.unsafe(query, values);
						renewals++;
						return answer;
					}
					if (LOCK_TRY.test(query)) lockTries++;
					return connection.unsafe(query, values);
				},
			})),
		});
		const holder = await db.open({ lease: HOLDER, wrap: holderClient });
		let gate: GatedClient | undefined;
		const other = await db.open({
			lease: OTHER,
			wrap: client => {
				gate = gatedClient(client, FOREIGN_READ);
				return gate.client;
			},
		});
		if (!gate) throw new Error("the other store's client was not wrapped");
		const file = sessionFile(db);
		const release = await holder.acquireSessionClaim?.(ID, file);
		// The claim's validity ends at its send plus the expiry less one interval, before this plus the expiry.
		const claimedAt = performance.now();
		let otherWrite: Promise<string> | undefined;
		try {
			await holder.writeText(file, transcript(ID, "before"));
			await until(async () => ((await db.leases(ID))[0]?.ageMs ?? 0) > OTHER.expiryMs + 100, 10_000, {
				what: "the holder's row to be stale to the other store",
			});
			gate.close();
			otherWrite = outcome(other.writeText(file, transcript(ID, "other")));
			const otherPassed = await Promise.race([gate.paused().then(() => true), otherWrite.then(() => false)]);
			beatsAllowed = 1;
			await until(() => renewals > 0, 5000, { what: "one beat of the holder" });
			const renewedAgeMs = (await db.leases(ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY;
			// Past the claim's first validity: without the renewal the holder's write would confirm its claim first.
			await Bun.sleep(Math.max(0, claimedAt + HOLDER.expiryMs - performance.now()));
			const triesBefore = lockTries;
			const holderWrite = await outcome(holder.writeText(file, transcript(ID, "holder")));
			const confirmations = lockTries - triesBefore;
			gate.open();
			expect({
				otherPassed,
				renewed: renewedAgeMs < HOLDER.expiryMs / 5,
				confirmations,
				holderWrite,
				otherWrite: await otherWrite,
				stored: (await db.row(file))?.content,
			}).toEqual({
				otherPassed: true,
				renewed: true,
				confirmations: 0,
				holderWrite: "SessionLeaseFenceTimeoutError",
				otherWrite: "committed",
				stored: transcript(ID, "other"),
			});
		} finally {
			gate.open();
			await otherWrite;
			release?.();
		}
	}, 30_000);
});
