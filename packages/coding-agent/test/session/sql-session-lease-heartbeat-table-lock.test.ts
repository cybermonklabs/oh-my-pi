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

/** A row lock or the table lock, held on a client of its own until the returned function lets it go. */
/** MEAS: how long the lock took, and the locker's backend and transaction id (null: no id, so no commit record). */
type LockInfo = { ms?: number; pid?: number; xid?: string | null };
async function holdLock(client: SQL, statement: string, info?: LockInfo): Promise<() => Promise<void>> {
	const locked = Promise.withResolvers<void>();
	const unlock = Promise.withResolvers<void>();
	const startedAt = performance.now();
	const held = client
		.begin(async transaction => {
			await transaction.unsafe(statement);
			if (info) {
				info.ms = Math.round((performance.now() - startedAt) * 10) / 10;
				const [row] = await transaction.unsafe(
					"SELECT pg_backend_pid() AS pid, pg_current_xact_id_if_assigned()::text AS xid",
				);
				info.pid = Number(row.pid);
				info.xid = row.xid ?? null;
			}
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

async function waitBehindTableLock() {
	const attemptStart = performance.now();
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	const a = path.join(db.dir.path(), "sessions", `${A}.jsonl`);
	const b = path.join(db.dir.path(), "sessions", `${B}.jsonl`);
	// One client per lock, each connected before the beat, so no connection opens inside the beat's budget.
	const lockerA = new SQL(db.dsn, { max: 1 });
	const lockerB = new SQL(db.dsn, { max: 1 });
	const lockerT = new SQL(db.dsn, { max: 1 });
	await Promise.all([lockerA`SELECT 1`, lockerB`SELECT 1`, lockerT`SELECT 1`]);
	// MEAS: the durability settings as a locker's session reads them, and a watcher that samples the server's
	// backends only while a locker's release or A's wait runs late.
	const [settings] = await lockerA.unsafe(
		"SELECT current_setting('synchronous_commit') AS sc, current_setting('fsync') AS fsync, " +
			"current_setting('full_page_writes') AS fpw, current_setting('wal_buffers') AS wb, " +
			"current_setting('wal_writer_delay') AS wwd, current_setting('server_version') AS v",
	);
	const watch = new SQL(db.dsn, { max: 1 });
	await watch`SELECT 1`;
	const slow: { what: string; at: number; ms: number; rows: unknown[] }[] = [];
	const watching: Promise<void>[] = [];
	let base = performance.now();
	const rel = (at: number | undefined) => (at === undefined ? -1 : Math.round((at - base) * 10) / 10);
	const slowWatch = (what: string, work: Promise<unknown>, afterMs: number) => {
		let done = false;
		const settled = work.then(
			() => {
				done = true;
			},
			() => {
				done = true;
			},
		);
		watching.push(
			(async () => {
				await Promise.race([settled, Bun.sleep(afterMs)]);
				let n = 0;
				while (!done && n++ < 100) {
					const at = performance.now();
					const rows = await watch.unsafe(
						"SELECT pid, backend_type AS bt, state, COALESCE(wait_event_type || ':' || wait_event, '-') AS w, " +
							"LEFT(query, 50) AS q FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND " +
							"(wait_event_type IN ('IO', 'LWLock') OR (backend_type = 'client backend' AND " +
							"datname = current_database() AND state <> 'idle'))",
					);
					slow.push({ what, at: rel(at), ms: Math.round((performance.now() - at) * 10) / 10, rows: [...rows] });
					await Promise.race([settled, Bun.sleep(5)]);
				}
			})().catch(() => undefined),
		);
	};
	const locks: Record<string, LockInfo> = { A: {}, B: {}, T: {}, B2: {} };
	const rowLock = (id: string) => `SELECT holder FROM ${db.leaseTable} WHERE session_id = '${id}' FOR UPDATE`;
	const firstPass = Promise.withResolvers<number>();
	let arm = false;
	let passes = 0;
	let unlockA: (() => Promise<void>) | undefined;
	let unlockB: (() => Promise<void>) | undefined;
	let unlockT: (() => Promise<void>) | undefined;
	const waits: { id: string; at: number; endedAt?: number; bound: number; err?: string }[] = [];
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const first = query.includes("SKIP LOCKED") && query.includes(db.leaseTable);
			const plant = first && arm;
			if (plant) {
				arm = false;
				unlockA = await holdLock(lockerA, rowLock(A), locks.A);
				unlockB = await holdLock(lockerB, rowLock(B), locks.B);
			}
			const bound = WAITING.exec(query);
			const id = query.includes(A) ? "A" : query.includes(B) ? "B" : "unknown";
			const wait: (typeof waits)[number] | undefined = bound
				? { id, at: performance.now(), bound: Number(bound[1]) }
				: undefined;
			if (wait) waits.push(wait);
			try {
				const pending = Promise.resolve(connection.unsafe(query, values));
				if (wait && id === "A") slowWatch("waitA", pending, wait.bound + 65);
				const answer = await pending;
				if (first) passes++;
				if (plant) {
					// The table lock is taken as the first pass answers, before any wait goes out.
					unlockT = await holdLock(lockerT, `LOCK TABLE ${db.leaseTable} IN SHARE MODE`, locks.T);
					firstPass.resolve(performance.now());
				}
				return answer;
			} catch (err) {
				if (wait) wait.err = String(typeof err === "object" && err !== null && "errno" in err ? err.errno : "?");
				throw err;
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
		await until(() => passes > 0, 15_000, { what: "a beat renewing both claimed rows" });
		const heartbeatB = async () =>
			Number(
				(await db.sql(`SELECT heartbeat_at::text AS at FROM ${db.leaseTable} WHERE session_id = @1`, [B]))[0]?.at,
			);
		const before = await heartbeatB();
		expect(Number.isFinite(before)).toBe(true);
		arm = true;
		const sentAt = await Promise.race([firstPass.promise, Bun.sleep(15_000).then(() => undefined)]);
		if (sentAt === undefined || !unlockA || !unlockB || !unlockT)
			throw new Error("UNKNOWN: the locked first pass did not answer");
		// Real time sets this window against the server's own timeouts, which fake timers cannot drive.
		base = sentAt;
		await Bun.sleep(Math.max(0, sentAt + OPENS_AT_MS - performance.now()));
		const openAsked = performance.now();
		const openingB = unlockB();
		slowWatch("unlockB", openingB, 15);
		await openingB;
		unlockB = undefined;
		const openedAt = performance.now();
		const opened = Math.round(openedAt - sentAt);
		await Bun.sleep(Math.max(0, sentAt + TABLE_CLEARS_AT_MS - performance.now()));
		const tableAsked = performance.now();
		const clearingT = unlockT();
		slowWatch("unlockT", clearingT, 15);
		await clearingT;
		unlockT = undefined;
		const tableClearedAt = performance.now();
		const tableCleared = Math.round(tableClearedAt - sentAt);
		await Bun.sleep(Math.max(0, sentAt + CLOSES_AT_MS - performance.now()));
		const closeAsked = performance.now();
		const closingB = holdLock(lockerB, rowLock(B), locks.B2);
		slowWatch("relockB", closingB, 15);
		unlockB = await closingB;
		const closedAt = performance.now();
		const closed = Math.round(closedAt - sentAt);
		await Bun.sleep(Math.max(0, sentAt + 2500 - performance.now()));
		const after = await heartbeatB();
		const trace = waits.map(wait => ({
			id: wait.id,
			at: Math.round(wait.at - sentAt),
			endedAt: wait.endedAt === undefined ? -1 : Math.round(wait.endedAt - sentAt),
			bound: wait.bound,
		}));
		await Promise.all(watching);
		const meas = {
			settings,
			locks,
			openAsked: rel(openAsked),
			opened: rel(openedAt),
			tableAsked: rel(tableAsked),
			tableCleared: rel(tableClearedAt),
			closeAsked: rel(closeAsked),
			closed: rel(closedAt),
			attemptMs: Math.round(performance.now() - attemptStart),
			waits: waits.map(wait => ({ id: wait.id, at: rel(wait.at), endedAt: rel(wait.endedAt), bound: wait.bound, err: wait.err })),
			slow,
		};
		console.log(JSON.stringify({ opened, tableCleared, closed, before, after, waits: trace, meas }));
		// Seen nothing is not a pass: A was waited for first, behind the table lock, B's lock opened before the
		// table lock cleared, and the window closed on time.
		expect(trace.map(wait => wait.id).slice(0, 2)).toEqual(["A", "B"]);
		expect(trace[0]!.at).toBeLessThan(tableCleared);
		expect(opened).toBeLessThan(TABLE_CLEARS_AT_MS);
		expect(tableCleared).toBeLessThan(trace[0]!.bound);
		expect(closed).toBeGreaterThan(CLOSES_AT_MS - 10);
		expect(closed).toBeLessThan(CLOSES_AT_MS + 150);
		const firstB = trace.find(wait => wait.id === "B")?.at ?? -1;
		return {
			aEndedWithinBound: trace[0]!.endedAt >= 0 && trace[0]!.endedAt - trace[0]!.at < trace[0]!.bound + 150,
			reachedWindow: firstB >= opened && firstB < CLOSES_AT_MS,
			renewed: after > before,
		};
	} finally {
		arm = false;
		await Promise.all([unlockA?.(), unlockB?.(), unlockT?.()]);
		releaseA?.();
		releaseB?.();
		await storage.drain();
		await Promise.all([lockerA.end(), lockerB.end(), lockerT.end(), watch.end()]);
	}
}

describe.skipIf(!URL_ENV)("a beat's wait that meets a table lock and then a row lock", () => {
	it("spends one bound in all, so the next row is reached and renewed inside its window", async () => {
		const result = await waitBehindTableLock();
		expect(result).toEqual({ aEndedWithinBound: true, reachedWindow: true, renewed: true });
	}, 45_000);
});
