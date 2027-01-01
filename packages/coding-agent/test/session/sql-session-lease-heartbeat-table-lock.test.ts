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
 * cannot tell one bound from two. The row times each `COMMIT` of its own, from its asking to its answer. One that
 * took longer than a quiet one by more than a tolerance, both from the row's quiet runs, makes the case unknown:
 * the row prints that delay and sets up another case. Nothing else does. A `COMMIT` takes no lock, so no
 * transaction of the store can hold it up, and the store's bound is never a limit of the row's schedule, only a
 * result the row judges. All else the case reads is judged too: a lock a locker takes can wait for the store's
 * transactions, a timer runs on the event loop the store runs on, and the beats the case waits for are the
 * store's.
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
 * How long the server may take past A's statement timeout to end its wait: the store's statements before the update,
 * which its query's start counts, and the server's own time to cancel it. That time has a tail no sample bounds: in
 * 192 quiet cases seen from the client it was at most 5 ms, and in 56 seen on the server at most 8.5 ms. So the row
 * allows the server the store's own slack again. A wait a whole slack past its statement timeout had a longer
 * statement timeout, not a slow server.
 */
const SERVER_MS = STATEMENT_SLACK_MS;
/**
 * The most each locker's `COMMIT` took, from the row's asking for it to its answer, in the cases this row and its
 * probes logged with their lockers run as here (ms): B's release in 104 cases, and the table lock's in 110 but for
 * three, which took 10.9, 14.4 and 186.6 ms.
 */
const QUIET_COMMIT_MS = { unlockB: 1.8, unlockT: 0.5 };
/**
 * How much longer than its quiet most a locker's `COMMIT` may take and still keep the case's schedule: the most
 * one took short of a stall, the table lock's 14.4 ms, over its quiet 0.5 ms. The stalls took 186 ms and more.
 */
const COMMIT_TOLERANCE_MS = 13.9;
/** One case's timeout, the one the row had for its one case. */
const CASE_TIMEOUT_MS = 45_000;
/**
 * How many cases the row sets up before it gives up on its own schedule. A locker's `COMMIT` stalled in 4 of 179
 * runs, so two in a row are about one run in 2000.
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
 * A `COMMIT` of the row's own that took longer than a quiet one by more than the tolerance: its case, which
 * locker's it was, and when the row asked for it and had its answer, in ms from the locked first pass's answer.
 */
type Slip = { case: number; op: keyof typeof QUIET_COMMIT_MS; asked: number; landed: number; delayMs: number };

/** The `COMMIT` `op` of case `caseNo`, asked at `asked` and answered at `landed`, when it slipped. */
function slip(caseNo: number, op: Slip["op"], asked: number, landed: number): Slip | undefined {
	const delayMs = Math.round((landed - asked) * 10) / 10;
	return delayMs > QUIET_COMMIT_MS[op] + COMMIT_TOLERANCE_MS
		? { case: caseNo, op, asked, landed, delayMs }
		: undefined;
}

/** Sleeps until `at` on `performance.now()`'s clock: a timer can wake a fraction of a millisecond early. */
async function sleepUntil(at: number): Promise<void> {
	while (performance.now() < at) await Bun.sleep(at - performance.now());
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

/** One case: the row's own `COMMIT`s that slipped (none: its schedule held), and its verdict when none did. */
type Case = { slipped: Slip[]; verdict?: Verdict };

async function waitBehindTableLock(caseNo: number): Promise<Case> {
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
		await sleepUntil(sentAt + OPENS_AT_MS);
		const openAsked = since();
		await unlockB();
		unlockB = undefined;
		const opened = since();
		await sleepUntil(sentAt + TABLE_CLEARS_AT_MS);
		// The table lock clears no earlier than this: its COMMIT goes out after it.
		const tableAsked = since();
		await unlockT();
		unlockT = undefined;
		const tableCleared = since();
		await sleepUntil(sentAt + CLOSES_AT_MS);
		const closeAsked = since();
		unlockB = await holdLock(lockerB, rowLock(B));
		const closed = since();
		await sleepUntil(sentAt + 2500);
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
		// Each of the row's own COMMITs by its own time, whatever the store's bound.
		const slipped = [
			slip(caseNo, "unlockB", openAsked, opened),
			slip(caseNo, "unlockT", tableAsked, tableCleared),
		].filter((one): one is Slip => one !== undefined);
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
				case: caseNo,
			}),
		);
		for (const one of slipped) console.log(JSON.stringify({ slip: one }));
		if (slipped.length > 0) return { slipped };
		const firstB = trace.find(wait => wait.id === "B")?.at ?? -1;
		return {
			slipped,
			verdict: {
				// B's lock opened, and the table lock cleared inside A's bound: the schedule the property needs. The
				// row's COMMITs took their quiet time, and the bound is the store's, so a bound the table lock
				// outlasts is the store's failure.
				openedBeforeTable: opened < TABLE_CLEARS_AT_MS,
				tableInsideBound: tableCleared < bound,
				// B's lock was taken again before a second bound could end. Taking it can wait for the store's
				// transaction on B, so that time is the store's.
				closedBeforeSecondBound: closed < secondBoundEnds,
				// A's wait ran on the server no longer than its one bound as a whole: its lock bound and the
				// store's slack, and the server's own time to end it.
				aWithinOneBound: aServerMs !== undefined && aServerMs <= bound + STATEMENT_SLACK_MS + SERVER_MS,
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
			const slips: Slip[] = [];
			for (let caseNo = 1; ; caseNo++) {
				const { slipped, verdict } = await waitBehindTableLock(caseNo);
				// The beat is judged once, in the first case whose own COMMITs all took their quiet time. The row
				// sets up another case only when it timed one that did not, whatever the store did.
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
				slips.push(...slipped);
				if (caseNo >= CASES) {
					throw new Error(`UNKNOWN: a locker's own COMMIT was late in every case: ${JSON.stringify(slips)}`);
				}
			}
		},
		CASES * CASE_TIMEOUT_MS,
	);
});
