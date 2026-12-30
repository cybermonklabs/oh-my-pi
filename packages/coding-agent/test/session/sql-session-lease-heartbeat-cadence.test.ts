/**
 * A longer wait for one contended row does not cost another row the attempt that would have renewed it.
 *
 * A beat's waits share one budget of half a heartbeat interval, and each wait's lock bound is its share of
 * what is left (`leaseWaitBoundMs`). With two contended rows at the default timings that share is half the
 * budget, so a first row whose lock never clears spent 2,494 ms before the second row was attempted at
 * 2,498 ms, by when the second row's own lock had cleared (at 100 ms) and closed again (at 1,453 ms): the
 * second row went unrenewed though its lock was free for most of the beat. The beat caps a row's FIRST
 * attempt at the wait floor while other rows are still queued, and gives a row that spends it one more
 * attempt with its share of what is then left.
 *
 * Real timers: the subject is a real server's `lock_timeout` and the order of real attempts, which fake
 * timers cannot drive. PostgreSQL only, as `OMP_TEST_SQL_POSTGRES_URL` names it; MySQL and MariaDB have no
 * second pass.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { openLeaseDb, reserveWrapped, until } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const A = "01a2a555-4043-7000-8000-0000000004a0";
const B = "01a2a555-4043-7000-8000-0000000004b0";
/** A beat's statement that waits for a row its first pass skipped, with its lock bound. */
const WAITING = /SET LOCAL lock_timeout = (\d+); UPDATE .*heartbeat_at <= /s;

/**
 * Claim A and B, then lock both rows just before a first pass, so that beat must wait for both. A's lock is
 * held to the end; B's is opened 100 ms after that first pass answered and closed again 1,450 ms after it.
 * Answers whether B's heartbeat moved, with each wait this beat sent and when.
 */
async function renewThroughShortWindow() {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	const a = path.join(db.dir.path(), "sessions", `${A}.jsonl`);
	const b = path.join(db.dir.path(), "sessions", `${B}.jsonl`);
	const firstPass = Promise.withResolvers<number>();
	let arm = false;
	let passes = 0;
	let unlockA: (() => Promise<void>) | undefined;
	let unlockB: (() => Promise<void>) | undefined;
	const attempted: { id: string; at: number; bound: number }[] = [];
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const first = query.includes("SKIP LOCKED") && query.includes(db.leaseTable);
			const plant = first && arm;
			if (plant) {
				arm = false;
				unlockA = await db.lockLeaseRow(A);
				unlockB = await db.lockLeaseRow(B);
			}
			const bound = WAITING.exec(query);
			if (bound) {
				attempted.push({
					id: query.includes(A) ? "A" : query.includes(B) ? "B" : "unknown",
					at: performance.now(),
					bound: Number(bound[1]),
				});
			}
			const answer = await connection.unsafe(query, values);
			if (first) passes++;
			if (plant) firstPass.resolve(performance.now());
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
		await until(() => passes > 0, 15_000, { what: "a beat renewing both claimed rows" });
		const heartbeatB = async () =>
			Number(
				(await db.sql(`SELECT heartbeat_at::text AS at FROM ${db.leaseTable} WHERE session_id = @1`, [B]))[0]?.at,
			);
		const before = await heartbeatB();
		expect(Number.isFinite(before)).toBe(true);
		arm = true;
		const sentAt = await Promise.race([firstPass.promise, Bun.sleep(15_000).then(() => undefined)]);
		if (sentAt === undefined || !unlockA || !unlockB)
			throw new Error("UNKNOWN: the locked first pass did not answer");
		// Real time sets this window against the server's own lock_timeout, which fake timers cannot drive.
		await Bun.sleep(100);
		await unlockB();
		unlockB = undefined;
		const openedAt = performance.now() - sentAt;
		await Bun.sleep(Math.max(0, sentAt + 1450 - performance.now()));
		unlockB = await db.lockLeaseRow(B);
		const closedAt = performance.now() - sentAt;
		await Bun.sleep(Math.max(0, sentAt + 5450 - performance.now()));
		const after = await heartbeatB();
		const waits = attempted.map(wait => ({ ...wait, at: Math.round(wait.at - sentAt) }));
		console.log(
			JSON.stringify({ openedAt: Math.round(openedAt), closedAt: Math.round(closedAt), before, after, waits }),
		);
		// Seen nothing is not a pass: both rows were attempted, and B's lock was open inside the window.
		expect(waits.map(wait => wait.id).slice(0, 2)).toEqual(["A", "B"]);
		expect(openedAt).toBeLessThan(450);
		expect(closedAt).toBeGreaterThan(1300);
		expect(closedAt).toBeLessThan(2300);
		return { renewed: after > before, firstAttemptOfB: waits.find(wait => wait.id === "B")?.at ?? -1 };
	} finally {
		arm = false;
		await Promise.all([unlockA?.(), unlockB?.()]);
		releaseA?.();
		releaseB?.();
		await storage.drain();
	}
}

describe.skipIf(!URL_ENV)("a beat's waits with two contended rows", () => {
	it("renews the second row through a short gap while the first row stays locked", async () => {
		const { renewed, firstAttemptOfB } = await renewThroughShortWindow();
		// B is attempted while its lock is open (100 ms to 1,453 ms after the first pass), and renewed there.
		expect({ renewed, inWindow: firstAttemptOfB >= 0 && firstAttemptOfB < 1300 }).toEqual({
			renewed: true,
			inWindow: true,
		});
	}, 45_000);
});
