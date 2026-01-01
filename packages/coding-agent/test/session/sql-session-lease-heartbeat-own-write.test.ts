/**
 * A PostgreSQL beat that meets a row this store's own write holds, at the deployed pool of two connections.
 *
 * A session's own content write holds its lease row `FOR SHARE` (its fence) until its `COMMIT`, which a process
 * whose one thread is starved sends late. The beat's first pass skips the row. A beat that then waits for the row on
 * the server holds the pool's other connection until that `COMMIT`, so another session's write waits for the pool
 * behind it, and where a fenced write must have its connection by its fence's deadline that write is refused. The
 * beat must wait for its own write in the client, holding nothing, and renew the row once the write has ended. And a
 * write of the session that starts while the beat renews its row behind another transaction's lock must wait in the
 * client for that renewal to answer, for the same reason: on the server it would wait behind the renewal's row lock,
 * holding the pool's other connection.
 *
 * Real timers: the subject is a real server's row lock and the pool's real connection hand-off. PostgreSQL only, as
 * `OMP_TEST_SQL_POSTGRES_URL` names it; MySQL and MariaDB have no second pass.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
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

/** Whether `query` is a fence of A's write: it share-locks A's lease row. */
function fencesA(query: string, values: unknown[] | undefined): boolean {
	return query.includes("FOR SHARE") && JSON.stringify([query, values ?? []]).includes(A);
}

/**
 * Claim A and B at `timings` (the store's pool is the deployed two), let a beat renew both, then write A once more
 * and hold that write's `COMMIT`, its fence on A's row taken, until the next beat's first pass has answered (and so
 * skipped A's row), and `holdMs` past it. 100 ms after that answer, while A's write still holds its row, write B, and
 * answer how long B's write took, what it threw, whether it landed, and whether that beat renewed A's row.
 */
async function ownSlowWrite(timings: { expiryMs: number; heartbeatMs: number }, holdMs: number) {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	let armed = false;
	let fenced = false;
	/** When a first pass answered while A's write held its row. */
	const skipped = Promise.withResolvers<number>();
	let committedAt: number | undefined;
	/** First passes answered, armed or not. */
	let passes = 0;
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		let slow = false;
		return {
			async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
				if (armed && !fenced && query.includes("FOR SHARE") && JSON.stringify([query, values ?? []]).includes(A)) {
					fenced = true;
					slow = true;
				}
				if (slow && query.trim().toUpperCase() === "COMMIT") {
					slow = false;
					await Promise.race([skipped.promise, Bun.sleep(timings.heartbeatMs * 2)]);
					await Bun.sleep(holdMs);
					try {
						return await connection.unsafe(query, values);
					} finally {
						committedAt = performance.now();
					}
				}
				const answer = await connection.unsafe(query, values);
				if (query.includes("SKIP LOCKED")) passes++;
				if (fenced && committedAt === undefined && query.includes("SKIP LOCKED"))
					skipped.resolve(performance.now());
				return answer;
			},
		};
	};
	const storage = await db.open({
		lease: timings,
		wrap: (base: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: base.options,
			unsafe: (query, values) => base.unsafe(query, values),
			transaction: callback => base.transaction(callback),
			end: () => base.end?.() ?? Promise.resolve(),
			...reserveWrapped(base, wrap),
		}),
	});
	const releases: Array<(() => void) | null | undefined> = [];
	try {
		for (const id of [A, B]) {
			releases.push(await storage.acquireSessionClaim?.(id, sessionFile(db, id)));
			await storage.writeText(sessionFile(db, id), transcript(id, "first"));
		}
		await storage.drain();
		// Right after a beat, so A's row is old enough to be waited for at the next one. Counted by the first passes
		// themselves: an age read races the beat it waits for.
		const passesBefore = passes;
		await until(() => passes > passesBefore, timings.heartbeatMs * 2, { what: "a beat" });
		armed = true;
		// Not awaited: it resolves only once its write committed, after the beat met its row.
		const slowWrite = storage.writeText(sessionFile(db, A), transcript(A, "slow write")).then(
			() => undefined,
			(err: unknown) => (err instanceof Error ? err.message : String(err)),
		);
		const skippedAt = await Promise.race([skipped.promise, Bun.sleep(timings.heartbeatMs * 2).then(() => undefined)]);
		let otherWriteMs: number | undefined;
		let otherError: string | undefined;
		let pendingAtOtherEnd = false;
		if (skippedAt !== undefined) {
			await Bun.sleep(Math.max(0, skippedAt + 100 - performance.now()));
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
		// That beat's renewal of A, if any, answers within its budget of half an interval.
		await Bun.sleep(Math.max(0, (skippedAt ?? 0) + timings.heartbeatMs / 2 + 300 - performance.now()));
		const ageA = (await db.leases(A))[0]?.ageMs ?? Number.POSITIVE_INFINITY;
		const sinceSkipMs = skippedAt === undefined ? 0 : performance.now() - skippedAt;
		armed = false;
		await storage.drain().catch(() => undefined);
		const landed = ((await db.row(sessionFile(db, B)))?.content ?? "").includes("another session's write");
		const result = {
			skipped: skippedAt !== undefined,
			heldPastIt: committedAt !== undefined && skippedAt !== undefined && committedAt - skippedAt >= holdMs,
			otherWriteMs: otherWriteMs === undefined ? undefined : Math.round(otherWriteMs),
			otherError,
			pendingAtOtherEnd,
			landed,
			slowError,
			renewedByThatBeat: ageA < sinceSkipMs,
			lost: [A, B].filter(id => storage.sessionClaimLost?.(id)),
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
 * Claim A and B at `timings` (the store's pool is the deployed two), and just before the first pass of the beat after
 * the next one leaves, lock A's row `FOR UPDATE` on a connection of the case's own for `holdMs`: the beat renews A's
 * row behind that lock, waiting on the server on one of the two connections. 100 ms after that renewal is sent,
 * write A; 100 ms later, write B. Answers whether A's write sent its fence only after the renewal answered, how long
 * B's write took, and what each threw.
 */
async function writesDuringRenewal(timings: { expiryMs: number; heartbeatMs: number }, holdMs: number) {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	const locker = new SQL(db.dsn, { max: 1 });
	await locker.unsafe("SELECT 1");
	let passes = 0;
	let lockNext = false;
	let hold: Promise<unknown> = Promise.resolve();
	const renewalSent = Promise.withResolvers<number>();
	let renewalSentAt: number | undefined;
	let renewalAnsweredAt: number | undefined;
	let renewalOutcome: string | undefined;
	/** When A's write after that renewal was sent sent its fence. */
	let ownFenceAt: number | undefined;
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
			if (lockNext && query.includes("SKIP LOCKED")) {
				lockNext = false;
				const locked = Promise.withResolvers<void>();
				const holding = locker.begin(async transaction => {
					await transaction.unsafe(`SELECT holder FROM ${db.leaseTable} WHERE session_id = '${A}' FOR UPDATE`);
					locked.resolve();
					await Bun.sleep(holdMs);
				});
				hold = holding.catch((err: unknown) => locked.reject(err));
				await locked.promise;
			}
			const renewal = renewalSentAt === undefined && WAITING.test(query) && query.includes(A);
			if (renewal) {
				renewalSentAt = performance.now();
				renewalSent.resolve(renewalSentAt);
			} else if (renewalSentAt !== undefined && ownFenceAt === undefined && fencesA(query, values)) {
				ownFenceAt = performance.now();
			}
			try {
				const answer = await connection.unsafe(query, values);
				if (renewal) {
					const updated = (answer as unknown as unknown[][]).at(-2) ?? [];
					renewalOutcome = updated.length > 0 ? "renewed" : "not renewed";
				}
				return answer;
			} catch (err) {
				if (renewal) renewalOutcome = err instanceof Error ? err.message : String(err);
				throw err;
			} finally {
				if (renewal) renewalAnsweredAt = performance.now();
				if (query.includes("SKIP LOCKED")) passes++;
			}
		},
	});
	const storage = await db.open({
		lease: timings,
		wrap: (base: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: base.options,
			unsafe: (query, values) => base.unsafe(query, values),
			transaction: callback => base.transaction(callback),
			end: () => base.end?.() ?? Promise.resolve(),
			...reserveWrapped(base, wrap),
		}),
	});
	const releases: Array<(() => void) | null | undefined> = [];
	try {
		for (const id of [A, B]) {
			releases.push(await storage.acquireSessionClaim?.(id, sessionFile(db, id)));
			await storage.writeText(sessionFile(db, id), transcript(id, "first"));
		}
		await storage.drain();
		// Right after a beat, so A's row is old enough to be waited for at the next one.
		const passesBefore = passes;
		await until(() => passes > passesBefore, timings.heartbeatMs * 2, { what: "a beat" });
		lockNext = true;
		const sentAt = await Promise.race([
			renewalSent.promise,
			Bun.sleep(timings.heartbeatMs * 2).then(() => undefined),
		]);
		let ownWrite: Promise<string | undefined> = Promise.resolve("not started: no renewal was sent");
		let otherWriteMs: number | undefined;
		let otherError: string | undefined;
		let renewingAtOtherEnd = false;
		if (sentAt !== undefined) {
			await Bun.sleep(Math.max(0, sentAt + 100 - performance.now()));
			ownWrite = storage.writeText(sessionFile(db, A), transcript(A, "during the renewal")).then(
				() => undefined,
				(err: unknown) => (err instanceof Error ? err.message : String(err)),
			);
			await Bun.sleep(100);
			const started = performance.now();
			try {
				await storage.writeText(sessionFile(db, B), transcript(B, "another session's write"));
			} catch (err) {
				otherError = err instanceof Error ? err.message : String(err);
			}
			otherWriteMs = performance.now() - started;
			renewingAtOtherEnd = renewalAnsweredAt === undefined;
		}
		const ownError = await ownWrite;
		await hold;
		await storage.drain().catch(() => undefined);
		const result = {
			renewalSent: sentAt !== undefined,
			renewalOutcome,
			renewingAtOtherEnd,
			ownFenceAfterRenewal:
				ownFenceAt !== undefined && renewalAnsweredAt !== undefined && ownFenceAt >= renewalAnsweredAt,
			otherWriteMs: otherWriteMs === undefined ? undefined : Math.round(otherWriteMs),
			otherError,
			ownError,
			ownLanded: ((await db.row(sessionFile(db, A)))?.content ?? "").includes("during the renewal"),
			lost: [A, B].filter(id => storage.sessionClaimLost?.(id)),
		};
		console.log(JSON.stringify({ case: "writes during a renewal", timings, holdMs, ...result }));
		return result;
	} finally {
		lockNext = false;
		for (const release of releases) release?.();
		await storage.drain().catch(() => undefined);
		await hold;
		await locker.end();
	}
}

describe.skipIf(!URL_ENV)("a PostgreSQL beat behind this store's own slow write", () => {
	it("leaves the pool's other connection to another session's write, and renews the row once its write ends", async () => {
		// A 2 s waiting budget; A's write commits 1500 ms after the beat met its row.
		const r = await ownSlowWrite({ expiryMs: 20_000, heartbeatMs: 4000 }, 1500);
		expect({
			skipped: r.skipped,
			heldPastIt: r.heldPastIt,
			otherWhileHeld: r.pendingAtOtherEnd,
			otherWritePrompt: (r.otherWriteMs ?? Number.POSITIVE_INFINITY) < 1000,
			otherError: r.otherError,
			slowError: r.slowError,
			renewedByThatBeat: r.renewedByThatBeat,
			lost: r.lost,
		}).toEqual({
			skipped: true,
			heldPastIt: true,
			otherWhileHeld: true,
			otherWritePrompt: true,
			otherError: undefined,
			slowError: undefined,
			renewedByThatBeat: true,
			lost: [],
		});
	}, 60_000);

	it("lets another session's write land at the default budget while its own write holds the row for 4 s", async () => {
		// A 5 s waiting budget, as the default timings give; A's write commits 4 s after the beat met its row.
		const r = await ownSlowWrite({ expiryMs: 40_000, heartbeatMs: 10_000 }, 4000);
		expect({
			skipped: r.skipped,
			heldPastIt: r.heldPastIt,
			otherWhileHeld: r.pendingAtOtherEnd,
			otherWritePrompt: (r.otherWriteMs ?? Number.POSITIVE_INFINITY) < 1000,
			otherError: r.otherError,
			landed: r.landed,
			slowError: r.slowError,
			renewedByThatBeat: r.renewedByThatBeat,
			lost: r.lost,
		}).toEqual({
			skipped: true,
			heldPastIt: true,
			otherWhileHeld: true,
			otherWritePrompt: true,
			otherError: undefined,
			landed: true,
			slowError: undefined,
			renewedByThatBeat: true,
			lost: [],
		});
	}, 120_000);

	it("CONTROL: with its own write committing 100 ms after the beat met its row, the other write is prompt", async () => {
		const r = await ownSlowWrite({ expiryMs: 20_000, heartbeatMs: 4000 }, 100);
		expect({
			skipped: r.skipped,
			otherWritePrompt: (r.otherWriteMs ?? Number.POSITIVE_INFINITY) < 1000,
			otherError: r.otherError,
			landed: r.landed,
			renewedByThatBeat: r.renewedByThatBeat,
			lost: r.lost,
		}).toEqual({
			skipped: true,
			otherWritePrompt: true,
			otherError: undefined,
			landed: true,
			renewedByThatBeat: true,
			lost: [],
		});
	}, 60_000);
});

describe.skipIf(!URL_ENV)("a PostgreSQL beat renewing a row another transaction holds", () => {
	it("makes a write of that session wait in the client for the renewal to answer, so another session's write gets the pool", async () => {
		// A 2 s waiting budget; the row is locked 1200 ms from just before the first pass, so the renewal waits on the
		// server for about that long on one of the two connections. A write of the session that asked for the other
		// connection meanwhile would wait behind the same lock, and another session's write would wait for the pool.
		const r = await writesDuringRenewal({ expiryMs: 20_000, heartbeatMs: 4000 }, 1200);
		expect({
			renewalSent: r.renewalSent,
			renewalOutcome: r.renewalOutcome,
			otherWhileRenewing: r.renewingAtOtherEnd,
			ownFenceAfterRenewal: r.ownFenceAfterRenewal,
			otherWritePrompt: (r.otherWriteMs ?? Number.POSITIVE_INFINITY) < 500,
			otherError: r.otherError,
			ownError: r.ownError,
			ownLanded: r.ownLanded,
			lost: r.lost,
		}).toEqual({
			renewalSent: true,
			renewalOutcome: "renewed",
			otherWhileRenewing: true,
			ownFenceAfterRenewal: true,
			otherWritePrompt: true,
			otherError: undefined,
			ownError: undefined,
			ownLanded: true,
			lost: [],
		});
	}, 60_000);
});
