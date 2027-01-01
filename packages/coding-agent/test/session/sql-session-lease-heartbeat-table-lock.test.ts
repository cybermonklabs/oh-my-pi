/**
 * A beat's wait for a row is bounded as a whole, not lock by lock.
 *
 * PostgreSQL's `lock_timeout` bounds each lock acquisition apart. A beat's wait updates the row, so it waits for
 * two locks in turn: the table's, which a `LOCK TABLE` or DDL holds, and then the row's. With `lock_timeout`
 * alone a wait whose bound was 500 ms waited 350 ms for a table lock and then 500 ms for the row, and the beat
 * reached the next row at 862 ms, after that row's lock had cleared at 180 ms and closed again at 760 ms: that
 * row went unrenewed. The beat sets `statement_timeout` to that bound and 50 ms in the same simple query, which
 * bounds the whole update.
 *
 * Here A's and B's rows are locked just before a first pass, a third connection takes the lease table in
 * `SHARE` mode as that pass answers and holds it 350 ms, A's lock is held for the whole case, and B's is
 * unlocked at 180 ms and taken again at 760 ms.
 *
 * That schedule is this case's own: the beat it waits for before it arms, its lockers' `COMMIT`s and its timers. A
 * server stall can land a locker's `COMMIT` hundreds of milliseconds late (186 ms and 515 ms were seen), and a case
 * whose schedule moved cannot tell one bound from two. Such a case is unknown: the row sets up another, and judges
 * the beat once, in the first case whose schedule held.
 *
 * Real timers at the deployed pool of two: the subject is a real server's lock and statement timeouts and the
 * real order of attempts. PostgreSQL only, as `OMP_TEST_SQL_POSTGRES_URL` names it; MySQL and MariaDB have no
 * second pass.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { openLeaseDb, reserveWrapped, until } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const A = "lease-table-lock-a";
const B = "lease-table-lock-b";
/** A beat's statement that waits for a row its first pass skipped, with its lock bound. */
const WAITING = /SET LOCAL lock_timeout = (\d+); UPDATE .*heartbeat_at <= /s;
/** When B's lock opens, when the table lock clears, and when B's window closes, after the first pass. */
const OPENS_AT_MS = 180;
const TABLE_CLEARS_AT_MS = 350;
const CLOSES_AT_MS = 760;
/** PLANT: how many cases still get one late release of B's lock. */
let stallsLeft = 1;
/** One case's timeout, the one the row had for its one case. */
const CASE_TIMEOUT_MS = 45_000;
/**
 * How many cases the row sets up before it gives up on its own schedule. A case's schedule moved in 5 of 179 runs (a
 * late locker `COMMIT`, or no beat within 15 s), so two in a row are about one run in 1300.
 */
const CASES = 2;

/** A row lock or the table lock, held on a client of its own until the returned function lets it go. */
async function holdLock(client: SQL, statement: string): Promise<() => Promise<void>> {
	const locked = Promise.withResolvers<void>();
	const unlock = Promise.withResolvers<void>();
	const held = client
		.begin(async transaction => {
			await transaction.unsafe(statement);
			locked.resolve();
			await unlock.promise;
		})
		.catch((err: unknown) => locked.reject(err));
	await locked.promise;
	return async () => {
		unlock.resolve();
		await held;
	};
}

/** One case: what moved in its schedule (nothing: it held), and what it read of the beat when nothing did. */
type Case = { slipped: string[]; result?: { aEndedWithinBound: boolean; reachedWindow: boolean; renewed: boolean } };

async function waitBehindTableLock(): Promise<Case> {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	const a = path.join(db.dir.path(), "sessions", `${A}.jsonl`);
	const b = path.join(db.dir.path(), "sessions", `${B}.jsonl`);
	// One client per lock, each connected before the beat, so no connection opens inside the beat's budget.
	const lockerA = new SQL(db.dsn, { max: 1 });
	const lockerB = new SQL(db.dsn, { max: 1 });
	const lockerT = new SQL(db.dsn, { max: 1 });
	await Promise.all([lockerA`SELECT 1`, lockerB`SELECT 1`, lockerT`SELECT 1`]);
	const rowLock = (id: string) => `SELECT holder FROM ${db.leaseTable} WHERE session_id = '${id}' FOR UPDATE`;
	const firstPass = Promise.withResolvers<number>();
	let arm = false;
	let passes = 0;
	let unlockA: (() => Promise<void>) | undefined;
	let unlockB: (() => Promise<void>) | undefined;
	let unlockT: (() => Promise<void>) | undefined;
	const waits: { id: string; at: number; endedAt?: number; bound: number }[] = [];
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const first = query.includes("SKIP LOCKED") && query.includes(db.leaseTable);
			const plant = first && arm;
			if (plant) {
				arm = false;
				unlockA = await holdLock(lockerA, rowLock(A));
				unlockB = await holdLock(lockerB, rowLock(B));
			}
			const bound = WAITING.exec(query);
			const id = query.includes(A) ? "A" : query.includes(B) ? "B" : "unknown";
			const wait: (typeof waits)[number] | undefined = bound
				? { id, at: performance.now(), bound: Number(bound[1]) }
				: undefined;
			if (wait) waits.push(wait);
			try {
				const answer = await connection.unsafe(query, values);
				if (first) passes++;
				if (plant) {
					// The table lock is taken as the first pass answers, before any wait goes out.
					unlockT = await holdLock(lockerT, `LOCK TABLE ${db.leaseTable} IN SHARE MODE`);
					firstPass.resolve(performance.now());
				}
				return answer;
			} finally {
				if (wait) wait.endedAt = performance.now();
			}
		},
	});
	const storage = await db.open({
		lease: { expiryMs: 30_000, heartbeatMs: 10_000 },
		wrap: (base: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: base.options,
			unsafe: (query, values) => base.unsafe(query, values),
			transaction: work => base.transaction(work),
			end: () => base.end?.() ?? Promise.resolve(),
			...reserveWrapped(base, wrap),
		}),
	});
	const releaseA = await storage.acquireSessionClaim?.(A, a);
	const releaseB = await storage.acquireSessionClaim?.(B, b);
	try {
		expect(typeof releaseA).toBe("function");
		expect(typeof releaseB).toBe("function");
		const beaten = await until(() => passes > 0, 15_000).then(
			() => true,
			() => false,
		);
		if (!beaten) return { slipped: ["no beat renewed both claimed rows within 15 s"] };
		const heartbeatB = async () =>
			Number(
				(await db.sql(`SELECT heartbeat_at::text AS at FROM ${db.leaseTable} WHERE session_id = @1`, [B]))[0]?.at,
			);
		const before = await heartbeatB();
		expect(Number.isFinite(before)).toBe(true);
		arm = true;
		const sentAt = await Promise.race([firstPass.promise, Bun.sleep(15_000).then(() => undefined)]);
		if (sentAt === undefined || !unlockA || !unlockB || !unlockT)
			return { slipped: ["the locked first pass did not answer within 15 s"] };
		// Real time sets this window against the server's own timeouts, which fake timers cannot drive.
		await Bun.sleep(Math.max(0, sentAt + OPENS_AT_MS - performance.now()));
		// PLANT: B's locker lets go 515 ms late, as a stalled COMMIT did, in this file's first case only.
		if (stallsLeft > 0) {
			stallsLeft--;
			await Bun.sleep(515);
		}
		await unlockB();
		unlockB = undefined;
		const opened = Math.round(performance.now() - sentAt);
		await Bun.sleep(Math.max(0, sentAt + TABLE_CLEARS_AT_MS - performance.now()));
		// The table lock clears no earlier than this: its COMMIT goes out after it.
		const tableAsked = Math.round(performance.now() - sentAt);
		await unlockT();
		unlockT = undefined;
		const tableCleared = Math.round(performance.now() - sentAt);
		await Bun.sleep(Math.max(0, sentAt + CLOSES_AT_MS - performance.now()));
		unlockB = await holdLock(lockerB, rowLock(B));
		const closed = Math.round(performance.now() - sentAt);
		await Bun.sleep(Math.max(0, sentAt + 2500 - performance.now()));
		const after = await heartbeatB();
		const trace = waits.map(wait => ({
			id: wait.id,
			at: Math.round(wait.at - sentAt),
			endedAt: wait.endedAt === undefined ? -1 : Math.round(wait.endedAt - sentAt),
			bound: wait.bound,
		}));
		// Seen nothing is not a pass: A was waited for first, behind the table lock.
		expect(trace.map(wait => wait.id).slice(0, 2)).toEqual(["A", "B"]);
		expect(trace[0]!.at).toBeLessThan(tableCleared);
		const bound = trace[0]!.bound;
		// A wait that spent a second bound, on A's row after the table lock, ends no earlier than this.
		const secondBoundEnds = tableAsked + bound;
		// The schedule this case's lockers keep: B's lock opened before the table lock cleared, the table lock
		// cleared inside A's lock bound, and B's lock closed on time, before a second bound could end.
		const slipped = [
			opened < TABLE_CLEARS_AT_MS ? "" : `B's lock opened at ${opened} ms`,
			tableCleared < bound ? "" : `the table lock cleared at ${tableCleared} ms`,
			closed > CLOSES_AT_MS - 10 && closed < secondBoundEnds ? "" : `B's lock closed at ${closed} ms`,
		].filter(Boolean);
		console.log(JSON.stringify({ opened, tableAsked, tableCleared, closed, before, after, waits: trace, slipped }));
		const firstB = trace.find(wait => wait.id === "B")?.at ?? -1;
		return {
			slipped,
			result: {
				// A's wait ended before one that spent a second bound could have.
				aEndedWithinBound: trace[0]!.endedAt >= 0 && trace[0]!.endedAt < secondBoundEnds,
				// B was first waited for while its lock was open.
				reachedWindow: firstB >= opened && firstB < closed,
				renewed: after > before,
			},
		};
	} finally {
		arm = false;
		await Promise.all([unlockA?.(), unlockB?.(), unlockT?.()]);
		releaseA?.();
		releaseB?.();
		await storage.drain();
		await Promise.all([lockerA.end(), lockerB.end(), lockerT.end()]);
	}
}

describe.skipIf(!URL_ENV)("a beat's wait that meets a table lock and then a row lock", () => {
	it(
		"spends one bound in all, so the next row is reached and renewed inside its window",
		async () => {
			const slips: string[] = [];
			for (let cases = 1; ; cases++) {
				const { slipped, result } = await waitBehindTableLock();
				// The beat is judged once, in the first case whose schedule held: a case whose schedule moved says
				// nothing of it, whatever it read.
				if (slipped.length === 0) {
					expect(result).toEqual({ aEndedWithinBound: true, reachedWindow: true, renewed: true });
					return;
				}
				slips.push(slipped.join(", "));
				if (cases >= CASES) throw new Error(`UNKNOWN: no case kept its schedule: ${slips.join("; ")}`);
			}
		},
		CASES * CASE_TIMEOUT_MS,
	);
});
