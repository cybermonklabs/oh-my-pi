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
 * An exclusive lock can deadlock where shared ones could not: two renames without a claim that name the same two
 * sessions in opposite orders. A write over several sessions takes their locks in the order of the locks' keys, so
 * the second rename waits for the first, holding nothing, and no write ends as a deadlock's victim or at its bound.
 * A lock timeout in that one statement does not say whose lock it waited for, so a write without a claim that meets
 * one is refused naming every session it fences.
 *
 * Real timers: the subject is a real server's advisory locks and clock. PostgreSQL only, as
 * `OMP_TEST_SQL_POSTGRES_URL` names it; MySQL and MariaDB check the lease by row locks.
 */
import { SQL } from "bun";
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
/**
 * The holder's timings. Its claim's first validity ends 7.8 s after the claim: the row is stale to the other
 * store from 6 s, which leaves 1.7 s for the other write's check and one beat of the holder.
 */
const HOLDER = { expiryMs: 8000, heartbeatMs: 200 };
/**
 * The other store's: its expiry is shorter, so the holder's row is stale to it 6 s after a beat. Its write's idle
 * cap is 5.8 s (the expiry less two intervals); the write waits from about 6.1 s to the end of the holder's write,
 * about 10 s, so the cap is 1.7 s away when the holder's lease check gives up.
 */
const OTHER = { expiryMs: 6000, heartbeatMs: 100 };
/** The read of the other store's lease check: another holder's fresh row, its values written in or bound. */
const FOREIGN_READ = /WHERE session_id = \S+ AND holder <> \S+ AND NOT /;
/** The beat's first pass, its update of the rows it takes without waiting. */
const FIRST_PASS = /UPDATE \S+ SET heartbeat_at = .*SKIP LOCKED/s;
/** A try of the session's lock: a claim's, or a confirmation's. */
const LOCK_TRY = /pg_try_advisory_xact_lock\(/;
/** The other session of the renames, built as {@link ID} is. */
const SECOND = ["0199d000", "0000", "7000", "8000", "000000000c1b"].join("-");
/** A statement that waits for a session's lock, shared or exclusive (not a try). */
const SESSION_LOCK = /pg_advisory_xact_lock(?:_shared)?\(/;

function sessionFile(db: LeaseDb, id = ID, second = 0): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-12-31T00-00-0${second}-000Z_${id}.jsonl`);
}

/** `client`, with the SQLSTATE of every server error a statement of it met pushed to `sqlstates`. */
function recordingErrors(client: SqlSessionStorageClient, sqlstates: string[]): SqlSessionStorageClient {
	const recorded = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			try {
				return await executor.unsafe(query, values);
			} catch (err) {
				const errno = err instanceof Error && "errno" in err ? err.errno : undefined;
				sqlstates.push(typeof errno === "string" ? errno : String(err));
				throw err;
			}
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(recorded(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, recorded),
	};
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
			await until(async () => ((await db.leases(ID))[0]?.ageMs ?? 0) > OTHER.expiryMs + 100, 15_000, {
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
			// The other write's transaction is still open on the server: a holder's write that committed because
			// the server had ended that transaction for idleness would be no evidence of the lock.
			const otherOpen = await db.sql(
				"SELECT pg_catalog.count(*)::integer AS n FROM pg_catalog.pg_stat_activity WHERE datname = " +
					"pg_catalog.current_database() AND state = 'idle in transaction' AND query LIKE '%AND holder <> %'",
			);
			gate.open();
			expect({
				otherPassed,
				renewed: renewedAgeMs < HOLDER.expiryMs / 5,
				confirmations,
				otherOpen: Number(otherOpen[0]?.n) > 0,
				holderWrite,
				otherWrite: await otherWrite,
				stored: (await db.row(file))?.content,
			}).toEqual({
				otherPassed: true,
				renewed: true,
				confirmations: 0,
				otherOpen: true,
				holderWrite: "SessionLeaseFenceTimeoutError",
				otherWrite: "committed",
				stored: transcript(ID, "other"),
			});
		} finally {
			gate.open();
			await otherWrite;
			release?.();
		}
	}, 45_000);

	it("lets two renames without a claim that name the same two sessions in opposite orders both commit: neither a deadlock's victim nor refused at its lock's bound, and neither waits past the other's commit", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const sqlstates: string[] = [];
		const gates: GatedClient[] = [];
		const store = () =>
			db.open({
				wrap: client => {
					const gate = gatedClient(recordingErrors(client, sqlstates), SESSION_LOCK);
					gates.push(gate);
					return gate.client;
				},
			});
		// The first rename takes the first session's file to a path of the second session; the other, the
		// second's to a path of the first: each write fences both sessions, in opposite orders.
		const firstFrom = sessionFile(db, ID, 0);
		const secondFrom = sessionFile(db, SECOND, 1);
		const first = await store();
		await first.writeText(firstFrom, transcript(ID, "first"));
		await first.writeText(secondFrom, transcript(SECOND, "second"));
		await first.drain();
		// Opened after the writes, so its index, loaded at the open, holds both files.
		const second = await store();
		const [firstGate, secondGate] = gates;
		if (!firstGate || !secondGate) throw new Error("the stores' clients were not wrapped");
		/**
		 * Whether a transaction waits on the server for the lock of either session: the store's lock class, each
		 * session's key in this fixture's lease table, in this database. The first rename holds both, so only the
		 * second can be waiting for one.
		 */
		const waitsForSessionLock = async (): Promise<boolean> => {
			const [row] = await db.sql(
				"SELECT pg_catalog.count(*)::integer AS n FROM pg_catalog.pg_locks WHERE locktype = 'advisory' AND " +
					"NOT granted AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = " +
					"pg_catalog.current_database()) AND classid = 7302512 AND objsubid = 2 AND objid IN (" +
					"CAST(pg_catalog.hashtext(pg_catalog.textcat(@1, @2)) AS oid), " +
					"CAST(pg_catalog.hashtext(pg_catalog.textcat(@1, @3)) AS oid))",
				[`"public".${db.leaseTable}:`, ID, SECOND],
			);
			return Number(row?.n) > 0;
		};
		firstGate.close();
		secondGate.close();
		const renamed = (move: Promise<void>): Promise<{ outcome: string; at: number }> =>
			outcome(move).then(result => ({ outcome: result, at: performance.now() }));
		const firstMove = renamed(first.rename(firstFrom, sessionFile(db, SECOND, 2)));
		let secondMove: Promise<{ outcome: string; at: number }> | undefined;
		try {
			await firstGate.paused();
			// The second rename now either holds a lock of its own (the first session's order is not its) and waits
			// at its gate, or waits on the server for a lock the first holds, holding nothing.
			secondMove = renamed(second.rename(secondFrom, sessionFile(db, ID, 3)));
			let secondPaused = false;
			void secondGate.paused().then(() => {
				secondPaused = true;
			});
			await until(async () => secondPaused || (await waitsForSessionLock()), 10_000, {
				what: "the second rename to hold its gate or wait for a session's lock",
			});
			const openedAt = performance.now();
			firstGate.open();
			secondGate.open();
			const [firstDone, secondDone] = await Promise.all([firstMove, secondMove]);
			expect({
				first: firstDone.outcome,
				second: secondDone.outcome,
				sqlstates,
				// Well inside a deadlock's detection (deadlock_timeout, 1 s by default) and the lock's 2 s bound.
				within: Math.max(firstDone.at, secondDone.at) - openedAt < 900,
			}).toEqual({ first: "committed", second: "committed", sqlstates: [], within: true });
			expect(await db.paths()).toEqual([sessionFile(db, SECOND, 2), sessionFile(db, ID, 3)]);
		} finally {
			firstGate.open();
			secondGate.open();
			await Promise.all([firstMove, secondMove]);
		}
	}, 45_000);

	it("refuses a rename without a claim whose locks it waited for past the bound, naming both sessions, since the server does not say whose lock held it, with no retry deadline, and changes nothing", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const from = sessionFile(db, ID, 0);
		const store = await db.open();
		await store.writeText(from, transcript(ID, "first"));
		await store.drain();
		const before = await db.paths();
		// Another client holds the second session's lock and leaves the first session's free: the lock timeout
		// the rename meets does not say which of the two it waited for.
		const locker = new SQL(URL_ENV ?? "", { max: 1 });
		try {
			await locker.unsafe(
				"SELECT pg_catalog.pg_advisory_lock(7302512, pg_catalog.hashtext(pg_catalog.textcat($1::text, $2::text)))",
				[`"public".${db.leaseTable}:`, SECOND],
			);
			const refused = await store.rename(from, sessionFile(db, SECOND, 2)).then(
				() => undefined,
				(err: unknown) => err,
			);
			expect(refused).toBeInstanceOf(SessionLeaseFenceTimeoutError);
			const { message, retryUntil } = refused as SessionLeaseFenceTimeoutError;
			expect({
				retryUntil,
				names: [ID, SECOND].map(id => message.includes(id)),
				unknown: message.includes("does not say which"),
			}).toEqual({ retryUntil: undefined, names: [true, true], unknown: true });
			expect(await db.paths()).toEqual(before);
		} finally {
			await locker.end();
		}
	}, 30_000);
});
