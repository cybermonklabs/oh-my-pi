/**
 * One deadline for a beat's whole attempt at a row, across the wait in the client and the wait on the server.
 *
 * A beat's attempt at a row its first pass skipped may wait twice: in the client for this store's own write of
 * that session, which holds the row `FOR SHARE` until its `COMMIT`, and then on the server for whatever else
 * holds the row. Each wait took the attempt's bound anew, so one attempt could spend two bounds: a wait that
 * spent 419 ms of its 500 ms on the write and then gave PostgreSQL a fresh 500 ms reached the next row at
 * 923 ms, after that row's lock had cleared at 180 ms and closed again at 764 ms, and that row went unrenewed.
 * One deadline for the attempt leaves the server wait only the rest of the bound.
 *
 * Here A's own write commits `ownHoldMs` after the beat's first pass, another connection holds a `FOR SHARE`
 * lock of A's row for the whole case, so A's server wait always spends its bound, and B's row is locked, then
 * unlocked at 180 ms. `closeWindow` decides whether B's lock is taken again at 760 ms (the window closes, so a
 * late attempt renews nothing) or left open (the window stays open, and the attempt's own time is what the row
 * reads). The second shape is the one a store at another head can answer too, whatever its own locking.
 *
 * The last case also reads what the documents promise: the floor of 500 ms belongs to the bound an attempt
 * starts with, never to each wait inside it, and both documents must say so in the same words as the trace.
 *
 * Real timers at the deployed pool of two: the subject is a real server's row lock and the real order of
 * attempts. PostgreSQL only, as `OMP_TEST_SQL_POSTGRES_URL` names it; MySQL and MariaDB have no second pass.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { openLeaseDb, reserveWrapped, transcript, until } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const A = "01a2a555-4043-7000-8000-0000000008a0";
const B = "01a2a555-4043-7000-8000-0000000008b0";
/** A beat's statement that waits for a row its first pass skipped, with its lock bound. */
const WAITING = /SET LOCAL lock_timeout = (\d+); UPDATE .*heartbeat_at <= /s;
/** When B's lock opens, and when the window the cases read ends, after the first pass that skipped both rows. */
const OPENS_AT_MS = 180;
const CLOSES_AT_MS = 760;
/** The floor of the bound an attempt starts with (`LEASE_WAIT_FLOOR_MS`), which a wait inside one may go under. */
const FLOOR_MS = 500;
/** The documents that describe the bound, with the text of each; a missing one is UNKNOWN, not a pass. */
function documents(): [string, string][] {
	const root = path.resolve(import.meta.dir, "../../../..");
	return ["docs/session.md", "packages/coding-agent/CHANGELOG.md"].map((name): [string, string] => {
		const file = path.join(root, name);
		if (!fs.existsSync(file)) throw new Error(`UNKNOWN: ${name} is not at ${file} to read`);
		return [name, fs.readFileSync(file, "utf8")];
	});
}

async function attemptWithOwnWrite(ownHoldMs: number, closeWindow: boolean) {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	// Its own client: the fixture's admin connection is single, and this share lock is held across its reads.
	const locker = new SQL(db.dsn, { max: 1 });
	const foreignShareHeld = Promise.withResolvers<void>();
	const releaseForeignShare = Promise.withResolvers<void>();
	const firstPass = Promise.withResolvers<number>();
	let foreignShare: Promise<unknown> | undefined;
	let unlockB: (() => Promise<void>) | undefined;
	let ownWrite: Promise<void> | undefined;
	const files = [A, B].map(id => path.join(db.dir.path(), "sessions", `${id}.jsonl`));
	const waits: { id: string; at: number; bound: number }[] = [];
	let firstPassAt: number | undefined;
	let ownCommitAt: number | undefined;
	let warm = false;
	let ownFenced = false;
	let planted = false;
	let arm = false;
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		let slow = false;
		return {
			async unsafe(query, values) {
				if (arm && !ownFenced && query.includes("FOR SHARE") && JSON.stringify([query, values]).includes(A)) {
					slow = true;
					ownFenced = true;
				}
				if (slow && query.trim() === "COMMIT") {
					slow = false;
					const at = await firstPass.promise;
					await Bun.sleep(Math.max(0, at + ownHoldMs - performance.now()));
					const answer = await connection.unsafe(query, values);
					ownCommitAt = performance.now();
					return answer;
				}
				const beat = query.includes("SKIP LOCKED") && query.includes(db.leaseTable);
				const plant = beat && arm && ownFenced && !planted;
				if (plant) {
					planted = true;
					foreignShare = locker
						.begin(async transaction => {
							await transaction.unsafe(
								`SELECT session_id FROM ${db.leaseTable} WHERE session_id = $1 FOR SHARE`,
								[A],
							);
							foreignShareHeld.resolve();
							await releaseForeignShare.promise;
						})
						.catch((err: unknown) => foreignShareHeld.reject(err));
					await foreignShareHeld.promise;
					unlockB = await db.lockLeaseRow(B);
				}
				const match = WAITING.exec(query);
				if (match && firstPassAt !== undefined) {
					waits.push({
						id: query.includes(A) ? "A" : query.includes(B) ? "B" : "other",
						at: Math.round(performance.now() - firstPassAt),
						bound: Number(match[1]),
					});
				}
				const answer = await connection.unsafe(query, values);
				if (beat) warm = true;
				if (plant) {
					firstPassAt = performance.now();
					firstPass.resolve(firstPassAt);
				}
				return answer;
			},
		};
	};
	const timings = { expiryMs: 20_000, heartbeatMs: 4000 };
	const store = await db.open({
		lease: timings,
		wrap: (base: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: base.options,
			unsafe: (query, values) => base.unsafe(query, values),
			transaction: work => base.transaction(work),
			end: () => base.end?.() ?? Promise.resolve(),
			...reserveWrapped(base, wrap),
		}),
	});
	const releases: (() => void)[] = [];
	const heartbeatB = async () =>
		Number((await db.sql(`SELECT heartbeat_at::text AS at FROM ${db.leaseTable} WHERE session_id = @1`, [B]))[0]?.at);
	try {
		for (const [index, id] of [A, B].entries()) {
			const file = files[index]!;
			const release = await store.acquireSessionClaim?.(id, file);
			if (typeof release !== "function") throw new Error(`UNKNOWN: could not claim ${id}`);
			releases.push(release);
			await store.writeText(file, transcript(id, "warm"));
		}
		await store.drain();
		await until(() => warm, 9000, { what: "a first pass with both rows free" });
		const before = await heartbeatB();
		expect(Number.isFinite(before)).toBe(true);
		arm = true;
		ownWrite = store.writeText(files[0]!, transcript(A, "slow commit"));
		void ownWrite.catch(() => undefined);
		const at = await Promise.race([firstPass.promise, Bun.sleep(8500).then(() => undefined)]);
		if (at === undefined || !unlockB) throw new Error("UNKNOWN: the first pass did not skip both locks");
		await Bun.sleep(Math.max(0, at + OPENS_AT_MS - performance.now()));
		await unlockB();
		unlockB = undefined;
		const opened = Math.round(performance.now() - at);
		await Bun.sleep(Math.max(0, at + CLOSES_AT_MS - performance.now()));
		if (closeWindow) unlockB = await db.lockLeaseRow(B);
		const closed = Math.round(performance.now() - at);
		await ownWrite;
		await Bun.sleep(Math.max(0, at + 2300 - performance.now()));
		const after = await heartbeatB();
		const ownCommit = ownCommitAt === undefined ? -1 : Math.round(ownCommitAt - at);
		const firstB = waits.find(wait => wait.id === "B")?.at ?? -1;
		console.log(JSON.stringify({ ownHoldMs, closeWindow, ownCommit, opened, closed, before, after, waits }));
		// Seen nothing is not a pass: the write committed when it was told to, B's lock opened on time, and
		// the beat attempted A and then B.
		expect(ownCommit).toBeGreaterThanOrEqual(ownHoldMs - 10);
		expect(ownCommit).toBeLessThan(495);
		expect(opened).toBeLessThan(350);
		if (closeWindow) {
			expect(closed).toBeGreaterThan(700);
			expect(closed).toBeLessThan(850);
		}
		expect(waits.map(wait => wait.id).slice(0, 2)).toEqual(["A", "B"]);
		const bounds = waits.map(wait => wait.bound);
		return {
			renewed: after > before,
			reachedWindow: firstB >= opened && firstB < CLOSES_AT_MS,
			// The shortest bound any of this beat's waits took: the server wait that follows the wait for
			// this store's own write gets the rest of its attempt's deadline, not a bound of its own.
			minBound: bounds.length === 0 ? -1 : Math.min(...bounds),
		};
	} finally {
		arm = false;
		firstPass.resolve(performance.now());
		releaseForeignShare.resolve();
		await Promise.all([unlockB?.(), foreignShare, ownWrite?.catch(() => undefined)]);
		for (const release of releases) release();
		await store.drain();
		await locker.end();
	}
}

describe.skipIf(!URL_ENV)("a beat's attempt that waits in the client and then on the server", () => {
	it("control: a short own write leaves the next row's window open", async () => {
		const { renewed, reachedWindow } = await attemptWithOwnWrite(60, true);
		expect({ renewed, reachedWindow }).toEqual({ renewed: true, reachedWindow: true });
	}, 30_000);

	it("reaches the next row inside its window when a long own write and a foreign lock overlap", async () => {
		const { renewed, reachedWindow } = await attemptWithOwnWrite(420, true);
		expect({ renewed, reachedWindow }).toEqual({ renewed: true, reachedWindow: true });
	}, 30_000);

	it("reaches the next row by 760 ms with the window left open, as any head can be read", async () => {
		const { renewed, reachedWindow } = await attemptWithOwnWrite(420, false);
		expect({ renewed, reachedWindow }).toEqual({ renewed: true, reachedWindow: true });
	}, 30_000);

	it("waits on the server for the rest of its attempt's deadline, which both documents say", async () => {
		const { renewed, reachedWindow, minBound } = await attemptWithOwnWrite(420, false);
		// The measurement first: a wait of this beat took less than the floor every wait once had, because
		// the wait for this store's own write had already spent most of the attempt's deadline. A beat that
		// gives each wait its own bound reads 500 here, and fails on this line rather than on the window.
		expect(minBound).toBeGreaterThan(0);
		expect(minBound).toBeLessThan(FLOOR_MS);
		expect({ renewed, reachedWindow }).toEqual({ renewed: true, reachedWindow: true });
		// And the documents say so, in those words, so the two cannot drift apart again.
		for (const [name, text] of documents()) {
			console.log(JSON.stringify({ document: name, length: text.length }));
			// Seen nothing is not a pass: an empty or truncated read fails here, not below.
			expect(text.length).toBeGreaterThan(1000);
			expect(text).toContain("the rest of that attempt's deadline");
			expect(text).not.toContain("No wait is shorter than");
			expect(text).not.toContain("no row waits less than");
		}
	}, 30_000);
});
