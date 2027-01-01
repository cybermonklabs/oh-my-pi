/**
 * The bound of each of a PostgreSQL beat's waits for the rows its first pass skipped, when several rows are held
 * briefly at every beat.
 *
 * Each wait gets the larger of an equal share of what is left of the beat's budget and the 500 ms every wait had
 * before the share (all that is left, when less is). A share alone fell below the time a short lock is held: the
 * most urgent row is first in every beat, since a row that timed out keeps its old validity, so a row held a little
 * longer than its share timed out at every beat, where the fixed 500 ms renewed it at every beat. These cases hold
 * rows that the fixed 500 ms renewed: none may be renewed less often now.
 *
 * Real timers: the subject is a real server's lock waits against the beat's own clock. PostgreSQL only, as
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
/** A beat's statement that waits for a row its first pass skipped, with its lock bound. */
const WAITING = /SET LOCAL lock_timeout = (\d+); UPDATE .*heartbeat_at <= /s;

function sqlstate(err: unknown): string {
	if (typeof err !== "object" || err === null) return "error";
	if ("errno" in err && typeof err.errno === "string") return err.errno;
	if ("code" in err && typeof err.code === "string") return err.code;
	return "error";
}

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", `2026-12-29T00-00-00-000Z_${id}.jsonl`);
}

function ids(prefix: string, count: number): string[] {
	return Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(2, "0")}`);
}

/** A client whose reserved connections, every transaction of the store, go through `wrap`. */
function wrapReserved(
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

/** One wait of a beat for a skipped row, as the client saw it. */
interface Wait {
	id: string | undefined;
	boundMs: number;
	sentAt: number;
	endedAt?: number;
	/** `renewed`, `not renewed`, or the SQLSTATE it failed with. */
	outcome?: string;
}

/** Record `query`'s wait in `waits` when it is a beat's waiting statement, and run it. */
async function traced(
	connection: SqlSessionStorageTransaction,
	query: string,
	values: unknown[] | undefined,
	rows: readonly string[],
	waits: Wait[],
): Promise<SqlSessionStorageResult> {
	const match = WAITING.exec(query);
	if (!match) return connection.unsafe(query, values);
	const wait: Wait = { id: rows.find(id => query.includes(id)), boundMs: Number(match[1]), sentAt: performance.now() };
	waits.push(wait);
	try {
		const answer = await connection.unsafe(query, values);
		wait.outcome = ((answer as unknown as unknown[][]).at(-2) ?? []).length > 0 ? "renewed" : "not renewed";
		return answer;
	} catch (err) {
		wait.outcome = sqlstate(err);
		throw err;
	} finally {
		wait.endedAt = performance.now();
	}
}

/**
 * Claim `count` rows, then at every armed beat lock all of them `FOR UPDATE` for `holdMs`, on a connection of the
 * case's own, just before the beat's first statement leaves, for `beats` beats. Answers the first row's age once
 * the last beat's waits are over, every row's largest age, and the waits the beats made.
 */
async function heldAtEveryPass(options: {
	timings: { expiryMs: number; heartbeatMs: number };
	prefix: string;
	count: number;
	holdMs: number;
	beats: number;
}) {
	const { timings, holdMs, beats } = options;
	const rows = ids(options.prefix, options.count);
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	const locker = new SQL(db.dsn, { max: 1 });
	await locker.unsafe("SELECT 1");
	const holds = new Set<Promise<unknown>>();
	let armed = false;
	const passes: number[] = [];
	/** When each armed pass's hold was over, its COMMIT answered: by then the server had released the rows. */
	const releasedAt: Array<number | undefined> = [];
	const waits: Wait[] = [];
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
			if (armed && query.includes("SKIP LOCKED")) {
				const index = passes.push(performance.now()) - 1;
				const locked = Promise.withResolvers<void>();
				const hold = locker.begin(async transaction => {
					await transaction.unsafe(
						`SELECT holder FROM ${db.leaseTable} WHERE session_id IN (${rows.map(id => `'${id}'`).join(", ")}) FOR UPDATE`,
					);
					locked.resolve();
					await Bun.sleep(holdMs);
				});
				hold.catch((err: unknown) => locked.reject(err));
				holds.add(
					hold.then(
						() => {
							releasedAt[index] = performance.now();
						},
						() => undefined,
					),
				);
				await locked.promise;
			}
			return armed ? traced(connection, query, values, rows, waits) : connection.unsafe(query, values);
		},
	});
	const storage = await db.open({ lease: timings, wrap: wrapReserved(wrap) });
	const releases: Array<(() => void) | null | undefined> = [];
	try {
		// The first row is claimed first, so it leads the queue on a tie and stays first once it is the oldest.
		for (const id of rows) {
			releases.push(await storage.acquireSessionClaim?.(id, sessionFile(db, id)));
			await storage.writeText(sessionFile(db, id), transcript(id, "row"));
		}
		await storage.drain();
		armed = true;
		const maxAge = new Map<string, number>(rows.map(id => [id, 0]));
		const watchUntil = performance.now() + timings.heartbeatMs * (beats + 3);
		while (passes.length < beats && performance.now() < watchUntil) {
			for (const id of rows) {
				const age = (await db.leases(id))[0]?.ageMs ?? Number.POSITIVE_INFINITY;
				maxAge.set(id, Math.max(maxAge.get(id) ?? 0, age));
			}
			await Bun.sleep(50);
		}
		// The last beat's waits end inside its budget of half an interval.
		await Bun.sleep(timings.heartbeatMs / 2 + 500);
		const firstAgeMs = (await db.leases(rows[0] as string))[0]?.ageMs ?? Number.POSITIVE_INFINITY;
		armed = false;
		await until(() => waits.every(wait => wait.endedAt !== undefined), timings.heartbeatMs * 2).catch(
			() => undefined,
		);
		const first = waits.filter(wait => wait.id === rows[0]);
		// A wait counts when the rows' lock was released within the fixed 500 ms every wait had before the share,
		// measured where the case can see it: the hold's COMMIT answered by then. A wait the fixed bound would
		// also have given up on (a COMMIT a durable server syncs late) says nothing of how often the row renews.
		const cleared = first.filter(wait => {
			const index = passes.findLastIndex(at => at <= wait.sentAt);
			const released = index < 0 ? undefined : releasedAt[index];
			return released !== undefined && released <= wait.sentAt + 500;
		});
		console.log(
			JSON.stringify({
				case: "held at every pass",
				count: rows.length,
				holdMs,
				passes: passes.length,
				firstAgeMs: Math.round(firstAgeMs),
				firstBounds: first.map(wait => wait.boundMs),
				firstOutcomes: first.map(wait => wait.outcome),
				firstReleasedAfterSendMs: first.map(wait => {
					const index = passes.findLastIndex(at => at <= wait.sentAt);
					const released = index < 0 ? undefined : releasedAt[index];
					return released === undefined ? null : Math.round(released - wait.sentAt);
				}),
				maxAgeMs: Math.round(Math.max(...maxAge.values())),
			}),
		);
		return {
			passes: passes.length,
			firstWaited: first.length,
			firstCleared: cleared.length,
			firstRenewedWhenCleared: cleared.filter(wait => wait.outcome === "renewed").length,
			firstAgeMs,
			maxAgeMs: Math.max(...maxAge.values()),
			lost: rows.filter(id => storage.sessionClaimLost?.(id)),
		};
	} finally {
		armed = false;
		for (const release of releases) release?.();
		await storage.drain();
		await Promise.all(holds);
		await locker.end();
	}
}

/**
 * Claim `count` rows, then at every armed beat share-lock all of them `FOR SHARE`, on a connection of the case's own,
 * just before the beat's first statement leaves (a lock the first pass's `FOR NO KEY UPDATE` does not pass, as the
 * parent commit's write fence took it), and let them go 360 ms after the beat's first wait leaves (or a second after
 * its first pass). Answers the first row's largest age over `beats` beats and how many of those beats waited for it.
 */
async function sharedAtEveryPass(options: {
	timings: { expiryMs: number; heartbeatMs: number };
	prefix: string;
	count: number;
	beats: number;
}) {
	const { timings, beats } = options;
	const rows = ids(options.prefix, options.count);
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	const locker = new SQL(db.dsn, { max: 1 });
	await locker.unsafe("SELECT 1");
	interface Beat {
		locked: number;
		releasedAfterWaitMs?: number;
		waits: Wait[];
		release: Promise<unknown>;
		unlock: () => void;
	}
	const held: Beat[] = [];
	let armed = false;
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
			if (armed && query.includes("SKIP LOCKED")) {
				const locked = Promise.withResolvers<number>();
				const unlock = Promise.withResolvers<void>();
				const release = locker.begin(async transaction => {
					const there = await transaction.unsafe(
						`SELECT session_id FROM ${db.leaseTable} WHERE session_id IN (${rows.map(id => `'${id}'`).join(", ")}) FOR SHARE`,
					);
					locked.resolve(there.length);
					await unlock.promise;
				});
				release.catch((err: unknown) => locked.reject(err));
				const beat: Beat = {
					locked: await locked.promise,
					waits: [],
					release: release.catch(() => undefined),
					unlock: unlock.resolve,
				};
				held.push(beat);
				setTimeout(unlock.resolve, 1000);
			}
			const beat = held.at(-1);
			if (!armed || !beat || !WAITING.test(query)) return connection.unsafe(query, values);
			if (beat.waits.length === 0) {
				const sentAt = performance.now();
				setTimeout(() => {
					beat.releasedAfterWaitMs = performance.now() - sentAt;
					beat.unlock();
				}, 360);
			}
			return traced(connection, query, values, rows, beat.waits);
		},
	});
	const storage = await db.open({ lease: timings, wrap: wrapReserved(wrap) });
	const releases: Array<(() => void) | null | undefined> = [];
	try {
		for (const id of rows) {
			releases.push(await storage.acquireSessionClaim?.(id, sessionFile(db, id)));
			await storage.writeText(sessionFile(db, id), transcript(id, "row"));
			await Bun.sleep(20);
		}
		await storage.drain();
		armed = true;
		let firstMaxAgeMs = 0;
		await until(
			async () => {
				firstMaxAgeMs = Math.max(
					firstMaxAgeMs,
					(await db.leases(rows[0] as string))[0]?.ageMs ?? Number.POSITIVE_INFINITY,
				);
				const last = held[beats - 1];
				return last !== undefined && last.releasedAfterWaitMs !== undefined && last.waits.every(w => w.outcome);
			},
			timings.heartbeatMs * (beats + 2),
			{ what: `${beats} share-locked beats` },
		);
		armed = false;
		const firstWaits = held.map(beat => beat.waits.filter(wait => wait.id === rows[0]));
		console.log(
			JSON.stringify({
				case: "shared at every pass",
				count: rows.length,
				firstMaxAgeMs: Math.round(firstMaxAgeMs),
				beats: held.map(beat => ({
					locked: beat.locked,
					releasedAfterWaitMs: Math.round(beat.releasedAfterWaitMs ?? -1),
					first: beat.waits.filter(wait => wait.id === rows[0]).map(wait => `${wait.boundMs}:${wait.outcome}`),
				})),
			}),
		);
		return {
			beats: held.length,
			everyRowLocked: held.every(beat => beat.locked === rows.length),
			releasedEarly: held
				.slice(0, beats)
				.every(beat => beat.releasedAfterWaitMs !== undefined && beat.releasedAfterWaitMs < 480),
			beatsWaitingForFirst: firstWaits.filter(waits => waits.length > 0).length,
			firstMaxAgeMs,
			lost: rows.filter(id => storage.sessionClaimLost?.(id)),
		};
	} finally {
		armed = false;
		for (const beat of held) beat.unlock();
		await Promise.all(held.map(beat => beat.release));
		for (const release of releases) release?.();
		await storage.drain();
		await locker.end();
	}
}

describe.skipIf(!URL_ENV)("a PostgreSQL beat's waits for rows held briefly at every beat", () => {
	it("renews the most urgent of four rows locked 400 ms at every first pass", async () => {
		// A budget of 1000 ms (half the interval): four equal shares are 250 ms, under the 400 ms hold.
		const r = await heldAtEveryPass({
			timings: { expiryMs: 6000, heartbeatMs: 2000 },
			prefix: "01a2a555-4043-7000-8000-0000000003",
			count: 4,
			holdMs: 400,
			beats: 6,
		});
		expect({
			passes: r.passes >= 6,
			firstCleared: r.firstCleared >= 4,
			firstRenewedWhenCleared: r.firstRenewedWhenCleared === r.firstCleared,
			// A lock that outlived the fixed 500 ms too (its COMMIT synced late) may age a row past its expiry.
			insideExpiry: r.maxAgeMs < 6000 || r.firstCleared < r.firstWaited,
			lost: r.lost,
		}).toEqual({ passes: true, firstCleared: true, firstRenewedWhenCleared: true, insideExpiry: true, lost: [] });
	}, 90_000);

	it("CONTROL: renews the same four rows locked 150 ms, inside every bound", async () => {
		const r = await heldAtEveryPass({
			timings: { expiryMs: 6000, heartbeatMs: 2000 },
			prefix: "01a2a555-4043-7000-8000-0000000003",
			count: 4,
			holdMs: 150,
			beats: 6,
		});
		expect({
			passes: r.passes >= 6,
			firstCleared: r.firstCleared >= 4,
			firstRenewedWhenCleared: r.firstRenewedWhenCleared === r.firstCleared,
			insideExpiry: r.maxAgeMs < 6000 || r.firstCleared < r.firstWaited,
			lost: r.lost,
		}).toEqual({ passes: true, firstCleared: true, firstRenewedWhenCleared: true, insideExpiry: true, lost: [] });
	}, 90_000);

	it("renews the most urgent of sixteen rows locked 420 ms at every first pass, at the default timings", async () => {
		// A budget of 5 s: sixteen equal shares are 312 ms, under the 420 ms hold.
		const r = await heldAtEveryPass({
			timings: { expiryMs: 30_000, heartbeatMs: 10_000 },
			prefix: "01a2a555-4043-7000-8000-0000000006",
			count: 16,
			holdMs: 420,
			beats: 4,
		});
		// Renewed by one of the last two beats: younger than two intervals once the last beat's waits are over.
		expect({
			passes: r.passes >= 4,
			firstWaited: r.firstWaited >= 3,
			firstRenewed: r.firstAgeMs < 20_000,
			insideExpiry: r.maxAgeMs < 30_000,
			lost: r.lost,
		}).toEqual({ passes: true, firstWaited: true, firstRenewed: true, insideExpiry: true, lost: [] });
	}, 150_000);

	it("keeps the oldest of twenty rows share-locked at every beat inside its expiry, at the default timings", async () => {
		// Every row is held FOR SHARE, which the first pass does not pass, until 360 ms after the beat's first wait
		// leaves; twenty equal shares of the 5 s budget are 250 ms.
		const r = await sharedAtEveryPass({
			timings: { expiryMs: 30_000, heartbeatMs: 10_000 },
			prefix: "01a2a555-4043-7000-8000-0000000100",
			count: 20,
			beats: 5,
		});
		expect({
			beats: r.beats >= 5,
			everyRowLocked: r.everyRowLocked,
			releasedEarly: r.releasedEarly,
			waitedForTheOldest: r.beatsWaitingForFirst >= 3,
			insideExpiry: r.firstMaxAgeMs < 30_000,
			lost: r.lost,
		}).toEqual({
			beats: true,
			everyRowLocked: true,
			releasedEarly: true,
			waitedForTheOldest: true,
			insideExpiry: true,
			lost: [],
		});
	}, 120_000);

	it("keeps the oldest of six rows share-locked at every beat inside a six-second expiry", async () => {
		const r = await sharedAtEveryPass({
			timings: { expiryMs: 6000, heartbeatMs: 2000 },
			prefix: "01a2a555-4043-7000-8000-0000000110",
			count: 6,
			beats: 5,
		});
		expect({
			beats: r.beats >= 5,
			everyRowLocked: r.everyRowLocked,
			releasedEarly: r.releasedEarly,
			waitedForTheOldest: r.beatsWaitingForFirst >= 3,
			insideExpiry: r.firstMaxAgeMs < 6000,
			lost: r.lost,
		}).toEqual({
			beats: true,
			everyRowLocked: true,
			releasedEarly: true,
			waitedForTheOldest: true,
			insideExpiry: true,
			lost: [],
		});
	}, 60_000);
});
