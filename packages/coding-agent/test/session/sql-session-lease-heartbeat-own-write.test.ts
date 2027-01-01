/**
 * A PostgreSQL beat that meets a row this store's own write holds, at the deployed pool of two connections.
 *
 * A session's own content write holds its lease row under its fence until its `COMMIT`, which a process whose one
 * thread is starved sends late. The fence takes the row `FOR KEY SHARE`, after the session's shared advisory lock,
 * and the beat's first pass takes its rows `FOR NO KEY UPDATE SKIP LOCKED`, which that row lock does not block: the
 * first pass renews the row while the write holds it, at the default timings too, and the beat sends no statement
 * that waits for it. So no beat holds the pool's other connection for this store's own write, and another session's
 * write gets it at once. Before, the fence held the row `FOR SHARE`, the first pass skipped it, and the beat waited
 * for it on the server (or, in the client, for the write), and a write that lasted past that wait left the row
 * unrenewed.
 *
 * The control holds the row `FOR SHARE` from a connection of its own: the first pass skips it, so the instrument
 * that reads what the first pass renewed can answer that it did not.
 *
 * Real timers: the subject is a real server's row lock and the pool's real connection hand-off. PostgreSQL only, as
 * `OMP_TEST_SQL_POSTGRES_URL` names it; MySQL and MariaDB have no second pass.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	SESSION_LEASE_EXPIRY_MS,
	SESSION_LEASE_HEARTBEAT_MS,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { type LeaseDb, openLeaseDb, reserveWrapped, transcript, until } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const A = "01a2a555-4043-7000-8000-0000000004a0";
const B = "01a2a555-4043-7000-8000-0000000004b0";
/** A beat's statement that waits for a row its first pass skipped, with its lock bound. */
const WAITING = /SET LOCAL lock_timeout = (\d+); UPDATE .*heartbeat_at <= /s;

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", `2026-12-29T00-00-00-000Z_${id}.jsonl`);
}

/** Whether `query`, with `values`, is a fence of A's write: it share-locks A's lease row. */
function fencesA(query: string, values: unknown[] | undefined): boolean {
	return /FOR (?:KEY )?SHARE/.test(query) && JSON.stringify([query, values ?? []]).includes(A);
}

/** The session ids the first pass's update in the beat's one message `query` renewed: one result per statement. */
function renewedByFirstPass(query: string, answer: SqlSessionStorageResult): string[] {
	const index = query
		.split("; ")
		.findIndex(statement => statement.startsWith("UPDATE ") && statement.includes("SKIP LOCKED"));
	const rows = index < 0 ? undefined : answer.at(index);
	if (!Array.isArray(rows)) return [];
	return rows.flatMap(row =>
		typeof row === "object" && row !== null && "session_id" in row ? [String(row.session_id)] : [],
	);
}

/** `base` with each reserved connection wrapped by `wrap`. */
function wrapped(
	wrap: (connection: SqlSessionStorageTransaction) => SqlSessionStorageTransaction,
): (base: SqlSessionStorageClient) => SqlSessionStorageClient {
	return base => ({
		options: base.options,
		unsafe: (query, values) => base.unsafe(query, values),
		transaction: callback => base.transaction(callback),
		end: () => base.end?.() ?? Promise.resolve(),
		...reserveWrapped(base, wrap),
	});
}

/**
 * Claim A and B at `timings` (the store's pool is the deployed two), let a beat renew both, then write A once more
 * and hold that write's `COMMIT`, its fence on A's row taken, until the next beat's first pass has answered, and
 * `holdMs` past it. 100 ms after that answer, while A's write still holds its row, write B, and answer how long B's
 * write took, what it threw, whether it landed, whether that first pass renewed A's row, and each statement the beat
 * sent that waits for A's row while A's write held it.
 */
async function ownSlowWrite(timings: { expiryMs: number; heartbeatMs: number }, holdMs: number) {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	let armed = false;
	let fenced = false;
	/** When a first pass answered while A's write held its row. */
	const met = Promise.withResolvers<number>();
	let renewedInFirstPass: boolean | undefined;
	let committedAt: number | undefined;
	/** First passes answered, armed or not. */
	let passes = 0;
	const tries: { boundMs: number; ms: number; outcome: string }[] = [];
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		let slow = false;
		return {
			async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
				if (armed && !fenced && fencesA(query, values)) {
					fenced = true;
					slow = true;
				}
				if (slow && query.trim().toUpperCase() === "COMMIT") {
					slow = false;
					await Promise.race([met.promise, Bun.sleep(timings.heartbeatMs * 2)]);
					await Bun.sleep(holdMs);
					try {
						return await connection.unsafe(query, values);
					} finally {
						committedAt = performance.now();
					}
				}
				const waiting = WAITING.exec(query);
				if (waiting && query.includes(A) && fenced && committedAt === undefined) {
					const sentAt = performance.now();
					const record = (outcome: string) =>
						tries.push({ boundMs: Number(waiting[1]), ms: Math.round(performance.now() - sentAt), outcome });
					try {
						const answer = await connection.unsafe(query, values);
						record("answered");
						return answer;
					} catch (err) {
						record(err instanceof Error && "errno" in err ? String(err.errno) : "error");
						throw err;
					}
				}
				const answer = await connection.unsafe(query, values);
				if (query.includes("SKIP LOCKED")) {
					passes++;
					if (fenced && committedAt === undefined && renewedInFirstPass === undefined) {
						renewedInFirstPass = renewedByFirstPass(query, answer).includes(A);
						met.resolve(performance.now());
					}
				}
				return answer;
			},
		};
	};
	const storage = await db.open({ lease: timings, wrap: wrapped(wrap) });
	const releases: Array<(() => void) | null | undefined> = [];
	try {
		for (const id of [A, B]) {
			releases.push(await storage.acquireSessionClaim?.(id, sessionFile(db, id)));
			await storage.writeText(sessionFile(db, id), transcript(id, "first"));
		}
		await storage.drain();
		// Right after a beat, so the next one meets A's write. Counted by the first passes themselves.
		const passesBefore = passes;
		await until(() => passes > passesBefore, timings.heartbeatMs * 2, { what: "a beat" });
		armed = true;
		// Not awaited: it resolves only once its write committed, after the beat met its row.
		const slowWrite = storage.writeText(sessionFile(db, A), transcript(A, "slow write")).then(
			() => undefined,
			(err: unknown) => (err instanceof Error ? err.message : String(err)),
		);
		const metAt = await Promise.race([met.promise, Bun.sleep(timings.heartbeatMs * 2).then(() => undefined)]);
		let otherWriteMs: number | undefined;
		let otherError: string | undefined;
		let pendingAtOtherEnd = false;
		if (metAt !== undefined) {
			await Bun.sleep(Math.max(0, metAt + 100 - performance.now()));
			const started = performance.now();
			try {
				await storage.writeText(sessionFile(db, B), transcript(B, "another session's write"));
			} catch (err) {
				otherError = err instanceof Error ? err.message : String(err);
			}
			otherWriteMs = performance.now() - started;
			pendingAtOtherEnd = committedAt === undefined;
		}
		const slowError = await slowWrite;
		armed = false;
		await storage.drain().catch(() => undefined);
		const landed = ((await db.row(sessionFile(db, B)))?.content ?? "").includes("another session's write");
		const result = {
			met: metAt !== undefined,
			heldPastIt: committedAt !== undefined && metAt !== undefined && committedAt - metAt >= holdMs,
			otherWriteMs: otherWriteMs === undefined ? undefined : Math.round(otherWriteMs),
			otherError,
			pendingAtOtherEnd,
			landed,
			slowError,
			renewedInFirstPass,
			lost: [A, B].filter(id => storage.sessionClaimLost?.(id)),
			tries,
		};
		console.log(JSON.stringify({ case: "own slow write", timings, holdMs, ...result }));
		return result;
	} finally {
		armed = false;
		for (const release of releases) release?.();
		await storage.drain().catch(() => undefined);
	}
}

/**
 * The instrument's control: claim A at `timings`, let a beat renew it, then hold A's row `FOR SHARE` from a
 * connection of the case's own across the next first pass, and answer whether that pass renewed A's row.
 */
async function firstPassBehindShareLock(timings: { expiryMs: number; heartbeatMs: number }) {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	const locker = new SQL(db.dsn, { max: 1 });
	await locker.unsafe("SELECT 1");
	let passes = 0;
	let lockNext = false;
	let renewedInFirstPass: boolean | undefined;
	const answered = Promise.withResolvers<void>();
	let hold: Promise<unknown> = Promise.resolve();
	const letGo = Promise.withResolvers<void>();
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
			const firstPass = query.includes("SKIP LOCKED");
			const locking = lockNext && firstPass;
			if (locking) {
				lockNext = false;
				const locked = Promise.withResolvers<void>();
				hold = locker
					.begin(async transaction => {
						await transaction.unsafe(`SELECT holder FROM ${db.leaseTable} WHERE session_id = '${A}' FOR SHARE`);
						locked.resolve();
						await letGo.promise;
					})
					.catch((err: unknown) => locked.reject(err));
				await locked.promise;
			}
			const answer = await connection.unsafe(query, values);
			if (firstPass) passes++;
			if (locking) {
				renewedInFirstPass = renewedByFirstPass(query, answer).includes(A);
				answered.resolve();
			}
			return answer;
		},
	});
	const storage = await db.open({ lease: timings, wrap: wrapped(wrap) });
	const release = await storage.acquireSessionClaim?.(A, sessionFile(db, A));
	try {
		await storage.writeText(sessionFile(db, A), transcript(A, "first"));
		const passesBefore = passes;
		await until(() => passes > passesBefore, timings.heartbeatMs * 2, { what: "a beat" });
		lockNext = true;
		await Promise.race([answered.promise, Bun.sleep(timings.heartbeatMs * 2)]);
		return { renewedInFirstPass };
	} finally {
		letGo.resolve();
		await hold;
		release?.();
		await storage.drain().catch(() => undefined);
		await locker.end();
	}
}

describe.skipIf(!URL_ENV)("a PostgreSQL beat behind this store's own slow write", () => {
	it("renews the row in its first pass and leaves the pool's other connection to another session's write", async () => {
		// A's write commits 1500 ms after the beat met its row, past the 500 ms the beat waited for a row before.
		const r = await ownSlowWrite({ expiryMs: 20_000, heartbeatMs: 4000 }, 1500);
		expect({
			met: r.met,
			heldPastIt: r.heldPastIt,
			otherWhileHeld: r.pendingAtOtherEnd,
			otherWritePrompt: (r.otherWriteMs ?? Number.POSITIVE_INFINITY) < 1000,
			otherError: r.otherError,
			landed: r.landed,
			slowError: r.slowError,
			renewedInFirstPass: r.renewedInFirstPass,
			tries: r.tries,
			lost: r.lost,
		}).toEqual({
			met: true,
			heldPastIt: true,
			otherWhileHeld: true,
			otherWritePrompt: true,
			otherError: undefined,
			landed: true,
			slowError: undefined,
			renewedInFirstPass: true,
			tries: [],
			lost: [],
		});
	}, 60_000);

	it("renews the row at the default timings while its own write holds it for 4 s, and sends no wait for it", async () => {
		// The default timings: a claim the last beat renewed has one interval of validity left when the next beat
		// meets its row. A's write commits 4 s after the beat met its row.
		const r = await ownSlowWrite(
			{ expiryMs: SESSION_LEASE_EXPIRY_MS, heartbeatMs: SESSION_LEASE_HEARTBEAT_MS },
			4000,
		);
		expect({
			met: r.met,
			heldPastIt: r.heldPastIt,
			otherWhileHeld: r.pendingAtOtherEnd,
			otherWritePrompt: (r.otherWriteMs ?? Number.POSITIVE_INFINITY) < 1000,
			otherError: r.otherError,
			landed: r.landed,
			slowError: r.slowError,
			renewedInFirstPass: r.renewedInFirstPass,
			// No wait on the server for a row its own live write holds: such a wait takes the pool's other
			// connection.
			tries: r.tries,
			lost: r.lost,
		}).toEqual({
			met: true,
			heldPastIt: true,
			otherWhileHeld: true,
			otherWritePrompt: true,
			otherError: undefined,
			landed: true,
			slowError: undefined,
			renewedInFirstPass: true,
			tries: [],
			lost: [],
		});
	}, 120_000);

	it("CONTROL: a first pass reads as not renewing a row another connection holds FOR SHARE", async () => {
		expect(await firstPassBehindShareLock({ expiryMs: 20_000, heartbeatMs: 4000 })).toEqual({
			renewedInFirstPass: false,
		});
	}, 60_000);
});
