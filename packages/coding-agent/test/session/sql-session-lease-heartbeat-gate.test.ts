/**
 * A write of a session whose row the beat is renewing, when that renewal's answer never comes.
 *
 * A fenced write of a session waits in the client for the beat's renewal of that session's row
 * (`LeaseClaim.renewing`, `#asOwnWrite`), as it would wait behind the renewal's row lock on the server. The
 * renewal is a statement on a pooled connection: the server bounds its lock wait (`lock_timeout`), nothing
 * bounds the wait for its answer. Here the renewal reaches the server, which runs and commits it, so it holds
 * no lock, and its answer is then held back, as on a connection that stopped answering. The write must still
 * end: the gate ends at the renewal's own deadline (the beat's budget) and a grace for its answer
 * (`LeaseClaim.renewingUntil`, `LEASE_GATE_GRACE_MS`), after which the write goes to the server under its
 * fence's own bound. Without that bound the session's writes, and `drain()`, wait as long as the connection
 * stays silent.
 *
 * Real timers at the deployed pool of two: the subject is a real server's row lock and the pool's hand-off.
 * PostgreSQL only, as `OMP_TEST_SQL_POSTGRES_URL` names it; MySQL and MariaDB have no second pass.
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
const A = "01a2a555-7777-7000-8000-0000000001a0";
const B = "01a2a555-7777-7000-8000-0000000001b0";
/** A beat's statement that waits for a row its first pass skipped, with its lock bound. */
const WAITING = /SET LOCAL lock_timeout = (\d+); UPDATE .*heartbeat_at <= /s;
/** How long a write of A may take before this case calls it stuck: the fence's 2 s bound and room. */
const WRITE_BOUND_MS = 8000;

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", `2026-12-29T00-00-00-000Z_${id}.jsonl`);
}

/**
 * Claim A and B; just before a first pass, lock A's row `FOR UPDATE` for 300 ms on a connection of this case's
 * own (shorter than every wait bound here), so that beat renews A in its second pass. That renewal runs and
 * commits on the server; its answer is then held back for `answerMs` (`Infinity`: until the case ends).
 * 100 ms after the renewal was sent, write A, then write B, and answer how each ended.
 */
async function writeDuringUnansweredRenewal(answerMs: number) {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	// Its own client: the fixture's admin connection is single and this lock is held across other reads.
	const locker = new SQL(db.dsn, { max: 1 });
	await locker.unsafe("SELECT 1");
	const timings = { expiryMs: 20_000, heartbeatMs: 4000 };
	let passes = 0;
	let lockNext = false;
	let hold: Promise<unknown> = Promise.resolve();
	const renewalSent = Promise.withResolvers<number>();
	let renewalRan = false;
	const released = Promise.withResolvers<void>();
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
			if (lockNext && query.includes("SKIP LOCKED")) {
				lockNext = false;
				const locked = Promise.withResolvers<void>();
				hold = locker
					.begin(async transaction => {
						await transaction.unsafe(`SELECT holder FROM ${db.leaseTable} WHERE session_id = '${A}' FOR UPDATE`);
						locked.resolve();
						// The lock clears within every wait's bound here: the subject is the answer, not the lock.
						await Bun.sleep(300);
					})
					.catch((err: unknown) => locked.reject(err));
				await locked.promise;
			}
			const renewal = !renewalRan && WAITING.test(query) && query.includes(A);
			if (renewal) renewalSent.resolve(performance.now());
			const answer = await connection.unsafe(query, values);
			if (query.includes("SKIP LOCKED")) passes++;
			if (renewal) {
				renewalRan = true;
				// The server committed the renewal; the store does not hear back.
				await Promise.race([
					released.promise,
					Number.isFinite(answerMs) ? Bun.sleep(answerMs) : new Promise(() => {}),
				]);
			}
			return answer;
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
		const passesBefore = passes;
		await until(() => passes > passesBefore, timings.heartbeatMs * 2, { what: "a beat" });
		lockNext = true;
		const sentAt = await Promise.race([
			renewalSent.promise,
			Bun.sleep(timings.heartbeatMs * 3).then(() => undefined),
		]);
		let ownMs: number | undefined;
		let ownOutcome = "not started: no renewal was sent";
		let otherMs: number | undefined;
		if (sentAt !== undefined) {
			await Bun.sleep(Math.max(0, sentAt + 100 - performance.now()));
			const started = performance.now();
			const own = storage.writeText(sessionFile(db, A), transcript(A, "during the renewal")).then(
				() => "landed",
				(err: unknown) => `failed: ${err instanceof Error ? err.message : String(err)}`,
			);
			const otherStarted = performance.now();
			await storage.writeText(sessionFile(db, B), transcript(B, "another session's write")).catch(() => undefined);
			otherMs = performance.now() - otherStarted;
			ownOutcome = await Promise.race([own, Bun.sleep(WRITE_BOUND_MS).then(() => "still waiting")]);
			ownMs = performance.now() - started;
		}
		const result = {
			renewalSent: sentAt !== undefined,
			renewalRan,
			ownOutcome,
			ownMs: ownMs === undefined ? undefined : Math.round(ownMs),
			otherMs: otherMs === undefined ? undefined : Math.round(otherMs),
		};
		console.log(JSON.stringify({ case: "a write during an unanswered renewal", answerMs, ...result }));
		return result;
	} finally {
		released.resolve();
		lockNext = false;
		for (const release of releases) release?.();
		await storage.drain().catch(() => undefined);
		await hold;
		await locker.end();
	}
}

describe.skipIf(!URL_ENV)("a write of a session whose row's renewal never answers", () => {
	it("ends within the fence's bound and room: the gate ends with the renewal's own deadline", async () => {
		const result = await writeDuringUnansweredRenewal(Number.POSITIVE_INFINITY);
		// Seen nothing is not a pass: the renewal must have been sent and have run on the server.
		expect({ renewalSent: result.renewalSent, renewalRan: result.renewalRan }).toEqual({
			renewalSent: true,
			renewalRan: true,
		});
		expect(result.ownOutcome).toBe("landed");
	}, 60_000);

	it("control: with the renewal's answer 300 ms late, the write lands", async () => {
		const result = await writeDuringUnansweredRenewal(300);
		expect({
			renewalSent: result.renewalSent,
			renewalRan: result.renewalRan,
			ownOutcome: result.ownOutcome,
		}).toEqual({ renewalSent: true, renewalRan: true, ownOutcome: "landed" });
	}, 60_000);
});
