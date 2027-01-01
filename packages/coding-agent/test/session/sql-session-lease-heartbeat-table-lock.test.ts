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
 * `SHARE` mode as that pass answers and holds it 450 ms, A's lock is held for the whole case, and B's is
 * unlocked at 180 ms and taken again at 860 ms. A wait that spent a second bound, on A's row after the table
 * lock, ends no earlier than the table's release and A's bound: about 950 ms, after B's lock closed.
 *
 * A's wait is judged by the time it ran on the server, from its query's start to its end as `pg_stat_activity`
 * shows them for the process the lockers held up: that is the time its `statement_timeout` bounds. The time its
 * answer then takes to reach the store is not the wait's, and B's window is open long enough to take it: B's lock
 * closes 267 ms after the latest quiet beat first waited for B (593 ms), so an answer 230 ms late still finds it
 * open, and 90 ms before a second bound could end.
 *
 * The case's own schedule is its lockers' `COMMIT`s and its timers. A server stall can land a locker's `COMMIT`
 * hundreds of milliseconds late (186 ms and 515 ms were seen), and a case whose table lock or B's lock moved so
 * cannot tell one bound from two: that case is unknown, and the row sets up another. A `COMMIT` takes no lock,
 * so no transaction of the store can hold it up. All else the case reads is judged: a lock a locker takes can
 * wait for the store's transactions, and the beats the case waits for are the store's.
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
/** When B's lock opens, when the table lock is let go, and when B's lock is taken again, after the first pass. */
const OPENS_AT_MS = 180;
const TABLE_CLEARS_AT_MS = 450;
const CLOSES_AT_MS = 860;
/** What the store adds to a wait's lock bound for its `statement_timeout` (`LEASE_WAIT_STATEMENT_SLACK_MS`). */
const STATEMENT_SLACK_MS = 50;
/**
 * How far past its statement timeout the server may end a wait it cancels: its timer's and its abort's own time.
 * In 192 quiet cases A's wait, seen from the client, ended 2 to 5 ms past its lock bound and the slack (whole ms),
 * and the server's part of a wait is within what the client sees. This is that most, 5, and that spread, 3.
 */
const CANCEL_MS = 8;
/**
 * The most each locker's `COMMIT` took in 19 quiet cases (ms): B's release, and the table lock's. A point of the
 * schedule that such a `COMMIT` carried past its limit, though it would have met it at this, is a slip.
 */
const QUIET_COMMIT_MS = { unlockB: 1.1, unlockT: 0.5 };
/** One case's timeout, the one the row had for its one case. */
const CASE_TIMEOUT_MS = 45_000;
/**
 * How many cases the row sets up before it gives up on its own schedule. A locker's `COMMIT` moved it in 4 of
 * about 200 runs, so two in a row are about one run in 2500.
 */
const CASES = 2;
/** PLANT (i-c'): how many cases still get a table release 6 ms late. */
let lateTableReleases = 1;

/** A row lock or the table lock, held on a client of its own until the returned function lets it go. */
async function holdLock(client: SQL, statement: string, beforeCommit?: string): Promise<() => Promise<void>> {
	const locked = Promise.withResolvers<void>();
	const unlock = Promise.withResolvers<void>();
	const held = client
		.begin(async transaction => {
			await transaction.unsafe(statement);
			locked.resolve();
			await unlock.promise;
			if (beforeCommit) await transaction.unsafe(beforeCommit);
		})
		.catch((err: unknown) => locked.reject(err));
	await locked.promise;
	return async () => {
		unlock.resolve();
		await held;
	};
}

/**
 * A point of the schedule that a locker's own `COMMIT` carried past `limit`: asked early enough to meet it had the
 * `COMMIT` taken its quiet most, and met late. Empty when it did not.
 */
function slip(what: string, asked: number, landed: number, limit: number, quietMs: number): string {
	return asked + quietMs < limit && landed >= limit ? `${what} at ${landed} ms, its COMMIT asked at ${asked} ms` : "";
}

/** What the row judges in a case whose schedule held. */
type Verdict = {
	openedBeforeTable: boolean;
	tableInsideBound: boolean;
	closedBeforeSecondBound: boolean;
	aWithinOneBound: boolean;
	reachedWindow: boolean;
	renewed: boolean;
};

/** One case: what a locker's `COMMIT` moved in its schedule (nothing: it held), and its verdict when nothing did. */
type Case = { slipped: string[]; verdict?: Verdict };

async function waitBehindTableLock(): Promise<Case> {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	const a = path.join(db.dir.path(), "sessions", `${A}.jsonl`);
	const b = path.join(db.dir.path(), "sessions", `${B}.jsonl`);
	// One client per lock, and one that reads the server's view of the beat's wait, each connected before the beat,
	// so no connection opens inside the beat's budget.
	const lockerA = new SQL(db.dsn, { max: 1 });
	const lockerB = new SQL(db.dsn, { max: 1 });
	const lockerT = new SQL(db.dsn, { max: 1 });
	const observer = new SQL(db.dsn, { max: 1 });
	await Promise.all([lockerA`SELECT 1`, lockerB`SELECT 1`, lockerT`SELECT 1`, observer`SELECT 1`]);
	const backendOf = async (client: SQL): Promise<number> =>
		Number(((await client`SELECT pg_backend_pid() AS pid`) as { pid: number }[])[0]!.pid);
	/** The server processes of A's lock and of the table lock: the two A's wait waits for. */
	const [lockerAPid, lockerTPid] = [await backendOf(lockerA), await backendOf(lockerT)];
	const rowLock = (id: string) => `SELECT holder FROM ${db.leaseTable} WHERE session_id = '${id}' FOR UPDATE`;
	const firstPass = Promise.withResolvers<number>();
	let arm = false;
	let passes = 0;
	let unlockA: (() => Promise<void>) | undefined;
	let unlockB: (() => Promise<void>) | undefined;
	let unlockT: (() => Promise<void>) | undefined;
	/** How long A's first wait ran on the server, read before the store has its answer. */
	let aServerMs: number | undefined;
	/** What the server's view of A's wait could not read, if anything. */
	let observed: string | undefined;
	/**
	 * The server process of A's first wait: the one process that the table lock or A's lock holds up. It is found
	 * while it waits, by what it waits for and not by its text: `pg_stat_activity` shows a query's first 1024
	 * bytes, which for the store's transactions are all its opening.
	 */
	const waiterOfA = async (): Promise<number | undefined> => {
		for (let tries = 0; tries < 200; tries++) {
			const rows: { pid: number }[] = await observer`SELECT pid FROM pg_stat_activity
				WHERE CAST(${lockerAPid} AS integer) = ANY(pg_blocking_pids(pid))
				OR CAST(${lockerTPid} AS integer) = ANY(pg_blocking_pids(pid))`;
			if (rows.length > 1) return undefined;
			if (rows.length === 1) return Number(rows[0]!.pid);
			await Bun.sleep(1);
		}
		return undefined;
	};
	let waiterA: Promise<number | undefined> | undefined;
	// The server's view of that wait once it ended in an error: from its query's start to the moment its
	// transaction was left aborted. It turns so as it answers, so it is read again until it has.
	const serverMs = async (pid: number | undefined): Promise<number | undefined> => {
		if (pid === undefined) {
			observed ??= "no one process waited for A's lock or the table lock";
			return undefined;
		}
		for (let tries = 0; tries < 50; tries++) {
			const rows: { ms: number; state: string }[] =
				await observer`SELECT CAST(EXTRACT(EPOCH FROM state_change - query_start) * 1000 AS float8) AS ms, state
				FROM pg_stat_activity WHERE pid = CAST(${pid} AS integer)`;
			if (rows[0]?.state === "idle in transaction (aborted)") return Number(rows[0].ms);
			await Bun.sleep(1);
		}
		observed ??= `process ${pid} was not left aborted`;
		return undefined;
	};
	const waits: { id: string; at: number; endedAt?: number; bound: number }[] = [];
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const first = query.includes("SKIP LOCKED") && query.includes(db.leaseTable);
			const locking = first && arm;
			if (locking) {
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
			if (wait && wait === waits[0] && id === "A") {
				waiterA = waiterOfA().catch((observerErr: unknown) => {
					observed = String(observerErr);
					return undefined;
				});
			}
			const answer = await connection.unsafe(query, values).catch(async (err: unknown) => {
				if (wait) {
					wait.endedAt = performance.now();
					// Read before the store has the answer, while the aborted transaction is still there to read.
					if (wait === waits[0] && id === "A") {
						aServerMs = await serverMs(await waiterA).catch((observerErr: unknown) => {
							observed = String(observerErr);
							return undefined;
						});
					}
				}
				throw err;
			});
			if (wait) wait.endedAt = performance.now();
			if (first) passes++;
			if (locking) {
				// The table lock is taken as the first pass answers, before any wait goes out.
				// PLANT (i-c'): the table's release sleeps 6 ms in its transaction before its COMMIT, in the first case.
				unlockT = await holdLock(
					lockerT,
					`LOCK TABLE ${db.leaseTable} IN SHARE MODE`,
					lateTableReleases-- > 0 ? "SELECT pg_catalog.pg_sleep(0.006)" : undefined,
				);
				firstPass.resolve(performance.now());
			}
			return answer;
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
		// The beats are the store's: a case that sees none is not the schedule's to excuse.
		await until(() => passes > 0, 15_000, { what: "a beat renewing both claimed rows" });
		const heartbeatB = async () =>
			Number(
				(await db.sql(`SELECT heartbeat_at::text AS at FROM ${db.leaseTable} WHERE session_id = @1`, [B]))[0]?.at,
			);
		const before = await heartbeatB();
		expect(Number.isFinite(before)).toBe(true);
		arm = true;
		const sentAt = await Promise.race([firstPass.promise, Bun.sleep(15_000).then(() => undefined)]);
		if (sentAt === undefined || !unlockA || !unlockB || !unlockT) {
			throw new Error("the locked first pass did not answer within 15 s");
		}
		const since = () => Math.round((performance.now() - sentAt) * 10) / 10;
		// Real time sets this window against the server's own timeouts, which fake timers cannot drive.
		await Bun.sleep(Math.max(0, sentAt + OPENS_AT_MS - performance.now()));
		const openAsked = since();
		await unlockB();
		unlockB = undefined;
		const opened = since();
		await Bun.sleep(Math.max(0, sentAt + TABLE_CLEARS_AT_MS - performance.now()));
		// The table lock clears no earlier than this: its COMMIT goes out after it.
		const tableAsked = since();
		await unlockT();
		unlockT = undefined;
		const tableCleared = since();
		await Bun.sleep(Math.max(0, sentAt + CLOSES_AT_MS - performance.now()));
		const closeAsked = since();
		unlockB = await holdLock(lockerB, rowLock(B));
		const closed = since();
		await Bun.sleep(Math.max(0, sentAt + 2500 - performance.now()));
		const after = await heartbeatB();
		const trace = waits.map(wait => ({
			id: wait.id,
			at: Math.round((wait.at - sentAt) * 10) / 10,
			endedAt: wait.endedAt === undefined ? -1 : Math.round((wait.endedAt - sentAt) * 10) / 10,
			bound: wait.bound,
		}));
		// Seen nothing is not a pass: A was waited for first, behind the table lock.
		expect(trace.map(wait => wait.id).slice(0, 2)).toEqual(["A", "B"]);
		expect(trace[0]!.at).toBeLessThan(tableCleared);
		const bound = trace[0]!.bound;
		// A wait that spent a second bound, on A's row after the table lock, ends no earlier than this.
		const secondBoundEnds = tableAsked + bound;
		const slipped = [
			slip("B's lock opened", openAsked, opened, TABLE_CLEARS_AT_MS, QUIET_COMMIT_MS.unlockB),
			slip("the table lock cleared", tableAsked, tableCleared, bound, QUIET_COMMIT_MS.unlockT),
		].filter(Boolean);
		console.log(
			JSON.stringify({
				openAsked,
				opened,
				tableAsked,
				tableCleared,
				closeAsked,
				closed,
				aServerMs,
				observed,
				before,
				after,
				waits: trace,
				slipped,
			}),
		);
		if (slipped.length > 0) return { slipped };
		const firstB = trace.find(wait => wait.id === "B")?.at ?? -1;
		return {
			slipped,
			verdict: {
				// B's lock opened, and the table lock cleared inside A's bound: the schedule the property needs. The
				// bound is the store's, so a bound the table lock outlasts is the store's failure.
				openedBeforeTable: opened < TABLE_CLEARS_AT_MS,
				tableInsideBound: tableCleared < bound,
				// B's lock was taken again before a second bound could end. Taking it can wait for the store's
				// transaction on B, so that time is the store's.
				closedBeforeSecondBound: closed < secondBoundEnds,
				// A's wait ran on the server no longer than its one bound as a whole: its lock bound and the
				// store's slack, and the server's own time to cancel it.
				aWithinOneBound: aServerMs !== undefined && aServerMs <= bound + STATEMENT_SLACK_MS + CANCEL_MS,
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
		await Promise.all([lockerA.end(), lockerB.end(), lockerT.end(), observer.end()]);
	}
}

describe.skipIf(!URL_ENV)("a beat's wait that meets a table lock and then a row lock", () => {
	it(
		"spends one bound in all, so the next row is reached and renewed inside its window",
		async () => {
			const slips: string[] = [];
			for (let cases = 1; ; cases++) {
				const { slipped, verdict } = await waitBehindTableLock();
				// The beat is judged once, in the first case whose lockers kept their schedule: a case a locker's
				// own COMMIT moved says nothing of it, whatever it read.
				if (verdict) {
					expect(verdict).toEqual({
						openedBeforeTable: true,
						tableInsideBound: true,
						closedBeforeSecondBound: true,
						aWithinOneBound: true,
						reachedWindow: true,
						renewed: true,
					});
					return;
				}
				slips.push(slipped.join(", "));
				if (cases >= CASES) {
					throw new Error(`UNKNOWN: a locker's own COMMIT moved the schedule in every case: ${slips.join("; ")}`);
				}
			}
		},
		CASES * CASE_TIMEOUT_MS,
	);
});
