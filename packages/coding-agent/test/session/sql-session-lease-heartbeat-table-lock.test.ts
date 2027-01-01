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
import { type BeatEvent, dbControl, probedClient, tenth, serverStates, serverLog } from "./sql-session-lease-probe";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const A = "01a2a555-4043-7000-8000-0000000009a0";
const B = "01a2a555-4043-7000-8000-0000000009b0";
/** A beat's statement that waits for a row its first pass skipped, with its lock bound. */
const WAITING = /SET LOCAL lock_timeout = (\d+); UPDATE .*heartbeat_at <= /s;
/** When B's lock opens, when the table lock clears, and when B's window closes, after the first pass. */
const OPENS_AT_MS = 180;
const TABLE_CLEARS_AT_MS = 350;
const CLOSES_AT_MS = 760;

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

async function waitBehindTableLock() {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	// PROBE (measurement only): per-beat pool and separate-connection round trips, a steady separate-connection
	// sampler, the loop timer and this case's phases, from the moment it arms (sql-session-lease-probe.ts).
	await using dbc = await dbControl(db, "SELECT 1", { tag: "table-lock", timeoutMs: 45_000 });
	await using sst = await serverStates(db, 25, dbc);
	await using slg = await serverLog(db, dbc);
	const beatTrace: BeatEvent[] = [];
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
		wrap: (base: SqlSessionStorageClient): SqlSessionStorageClient => {
			dbc.pool = base;
			return probedClient(
				{
					options: base.options,
					unsafe: (query, values) => base.unsafe(query, values),
					transaction: work => base.transaction(work),
					end: () => base.end?.() ?? Promise.resolve(),
					...reserveWrapped(base, wrap),
				},
				dbc,
				beatTrace,
			);
		},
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
		dbc.every(50, { pool: false });
		arm = true;
		const sentAt = await Promise.race([firstPass.promise, Bun.sleep(15_000).then(() => undefined)]);
		dbc.mark("firstPassAnswered");
		if (sentAt === undefined || !unlockA || !unlockB || !unlockT)
			throw new Error("UNKNOWN: the locked first pass did not answer");
		// Real time sets this window against the server's own timeouts, which fake timers cannot drive.
		await Bun.sleep(Math.max(0, sentAt + OPENS_AT_MS - performance.now()));
		dbc.mark("openSleepWoke");
		await unlockB();
		dbc.mark("bUnlocked");
		unlockB = undefined;
		const opened = Math.round(performance.now() - sentAt);
		await Bun.sleep(Math.max(0, sentAt + TABLE_CLEARS_AT_MS - performance.now()));
		dbc.mark("tableSleepWoke");
		await unlockT();
		dbc.mark("tableUnlocked");
		unlockT = undefined;
		const tableCleared = Math.round(performance.now() - sentAt);
		await Bun.sleep(Math.max(0, sentAt + CLOSES_AT_MS - performance.now()));
		dbc.mark("closeSleepWoke");
		unlockB = await holdLock(lockerB, rowLock(B));
		dbc.mark("bRelocked");
		const closed = Math.round(performance.now() - sentAt);
		await Bun.sleep(Math.max(0, sentAt + 2500 - performance.now()));
		const after = await heartbeatB();
		const trace = waits.map(wait => ({
			id: wait.id,
			at: Math.round(wait.at - sentAt),
			endedAt: wait.endedAt === undefined ? -1 : Math.round(wait.endedAt - sentAt),
			bound: wait.bound,
		}));
		console.log(JSON.stringify({ opened, tableCleared, closed, before, after, waits: trace }));
		console.log(
			JSON.stringify({ probe: "table-lock", firstPassAt: tenth(dbc.since(sentAt)), db: await dbc.stop(), server: await sst.stop(), log: await slg.stop(), beats: beatTrace }),
		);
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
		await Promise.all([lockerA.end(), lockerB.end(), lockerT.end()]);
	}
}

describe.skipIf(!URL_ENV)("a beat's wait that meets a table lock and then a row lock", () => {
	it("spends one bound in all, so the next row is reached and renewed inside its window", async () => {
		const result = await waitBehindTableLock();
		expect(result).toEqual({ aEndedWithinBound: true, reachedWindow: true, renewed: true });
	}, 45_000);
});
