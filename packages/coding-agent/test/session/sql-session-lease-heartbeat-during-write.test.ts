/**
 * The PostgreSQL lease heartbeat while one of the store's own writes is in flight, at the deployed pool of two
 * connections. A write's fence reads its session's row `FOR KEY SHARE`, which the beat's first pass, taking its rows
 * `FOR NO KEY UPDATE SKIP LOCKED`, does not skip: the first pass renews a row the store's own write holds. Each row
 * states one property of the heartbeat and builds, through the store's own API and a wrapper of its client that
 * times, delays or holds statements, a timing that breaks it where the first pass leaves the write's row (as it did
 * when the fence read the row `FOR SHARE`), and checks that the first pass renewed that row:
 *
 * 1. A live holder keeps its lease when the server ends its stalled write at the write's idle cap during a beat:
 *    another store's claim of the session, made after its last stamp expired, fails, and its next write lands.
 * 2. A row about to expire is renewed inside its window, also when the row ahead of it in the beat's order is held
 *    by the store's own write and is fresh on the database clock, though old on the client's.
 * 3. Another session's write is not held behind the store's own write of a session, also when that session's row
 *    would cross the beat's staleness threshold while a beat's statement that waits for it is in transit.
 * 4. A write of a session is not held behind a renewal of its row that the server has already committed.
 *
 * Real timers: the subjects are a real server's row locks, its idle timeout, lease expiry on the database clock and
 * the pool's real hand-off, which no fake timer reaches. Rows 1 and 2 run again when their own schedule missed its
 * window under load ({@link scheduledRun}). PostgreSQL only, as `OMP_TEST_SQL_POSTGRES_URL` names it; MySQL and
 * MariaDB have no second pass.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageResult,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { type LeaseDb, openLeaseDb, reserveWrapped, transcript, until, userTurn } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
/** Every beat's first pass takes its rows `SKIP LOCKED`; no other statement of the store does. */
const FIRST_PASS = "SKIP LOCKED";
/** A beat's statement that waits for a row its first pass skipped, with its lock bound. */
const WAITING = /SET LOCAL lock_timeout = (\d+); UPDATE .*heartbeat_at <= /s;
/** The heartbeat update with its values bound, which the confirm of a lapsed claim runs under the session's lock. */
const BOUND_HEARTBEAT = /^UPDATE \S+ SET heartbeat_at = /;
/** A claim's upsert of its lease row, which names its target `target` (a lease table may be named `excluded`). */
const CLAIM = /^INSERT INTO \S+ AS target \(session_id, holder, host, pid, acquired_at, heartbeat_at\)/;

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", `2026-12-31T00-00-00-000Z_${id}.jsonl`);
}

/** Whether `query`, with `values`, share-locks the lease row of `id`: the fence of a write of that session. */
function fences(id: string, query: string, values: unknown[] | undefined): boolean {
	return /FOR (?:KEY )?SHARE/.test(query) && JSON.stringify([query, values ?? []]).includes(id);
}

/** The session ids of the answer `fromEnd` places from the end of a simple query's answers, one per statement. */
function answeredIds(answer: SqlSessionStorageResult, fromEnd: number): string[] {
	const rows = answer.at(fromEnd);
	if (!Array.isArray(rows)) return [];
	return rows.flatMap(row =>
		typeof row === "object" && row !== null && "session_id" in row ? [String(row.session_id)] : [],
	);
}

/** What a failure says: a server error's code, else its message. */
function failure(err: unknown): string {
	if (err instanceof Error && "errno" in err) return String(err.errno);
	return err instanceof Error ? err.message : String(err);
}

/**
 * How many times a case that runs through {@link scheduledRun} runs, at most, while its own schedule misses. Such a
 * case is a real-time schedule of statements that it times, delays or holds, in windows of 100 to 300 ms, and under
 * load (a dozen test runs at once) the test process or the server can stall for longer than that, so that one of
 * those statements lands outside its window. That attempt proves nothing about the store, so the case runs again in a
 * new database. A check of what the store did is never a reason to run again, and the last attempt is checked whole.
 * Such a case's guard is 180 s: 60 s for each attempt.
 */
const SCHEDULE_ATTEMPTS = 3;

/** The result of `attempt` once `scheduled` holds for it, or after {@link SCHEDULE_ATTEMPTS} attempts. */
async function scheduledRun<T>(attempt: () => Promise<T>, scheduled: (result: T) => boolean): Promise<T> {
	let result = await attempt();
	for (let made = 1; made < SCHEDULE_ATTEMPTS && !scheduled(result); made++) {
		console.log(JSON.stringify({ scheduleMissed: made, runsAgain: true }));
		result = await attempt();
	}
	return result;
}

/** As `SessionManager` appends a user turn, with id `id`, to the session at `file`. */
async function appendTurn(storage: SqlSessionStorage, file: string, id: string): Promise<void> {
	const writer = storage.openWriter(file);
	try {
		await writer.append(
			`${JSON.stringify({ type: "message", id, parentId: "m1", timestamp: "2026-12-31T00:00:09.000Z", message: userTurn(id) })}\n`,
		);
	} finally {
		await writer.close().catch(() => undefined);
	}
}

/** What a {@link Tap} keeps for one reserved connection, which carries one transaction of the store. */
interface Reservation {
	/** The connection carries the case's held write, from its fence on, until its `COMMIT` is sent. */
	held: boolean;
	/** How many statements the held write has sent after its fence. */
	sent: number;
}

/** Sees each statement the store sends on a reserved connection, and sends it on (`send`) when it chooses. */
type Tap = (
	query: string,
	values: unknown[] | undefined,
	reservation: Reservation,
	send: () => Promise<SqlSessionStorageResult>,
) => Promise<SqlSessionStorageResult>;

/** `base`, whose reserved connections, on which the store sends every PostgreSQL statement, go through `tap`. */
function tapped(base: SqlSessionStorageClient, tap: Tap): SqlSessionStorageClient {
	return {
		options: base.options,
		unsafe: (query, values) => base.unsafe(query, values),
		transaction: callback => base.transaction(callback),
		end: () => base.end?.() ?? Promise.resolve(),
		...reserveWrapped(base, connection => {
			const reservation: Reservation = { held: false, sent: 0 };
			return { unsafe: (query, values) => tap(query, values, reservation, () => connection.unsafe(query, values)) };
		}),
	};
}

/** A connection of the case's own that locks one lease row `FOR UPDATE` at a time, as a slow client would. */
interface RowLocker extends AsyncDisposable {
	/** Lock `id`'s row; resolves once it is locked, to the function that lets it go and answers once it did. */
	lock(id: string): Promise<() => Promise<void>>;
	[Symbol.asyncDispose](): Promise<void>;
}

async function rowLocker(db: LeaseDb): Promise<RowLocker> {
	// Connected before the case starts, so a lock taken just before a first pass delays that pass by one round trip.
	const client = new SQL(db.dsn, { max: 1 });
	await client.unsafe("SELECT 1");
	const holds: Array<{ held: Promise<unknown>; release: () => void }> = [];
	return {
		async lock(id) {
			const locked = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const held = client
				.begin(async transaction => {
					await transaction.unsafe(`SELECT holder FROM ${db.leaseTable} WHERE session_id = $1 FOR UPDATE`, [id]);
					locked.resolve();
					await release.promise;
				})
				.catch((err: unknown) => locked.reject(err));
			holds.push({ held, release: () => release.resolve() });
			await locked.promise;
			return async () => {
				release.resolve();
				await held;
			};
		},
		async [Symbol.asyncDispose]() {
			for (const { release } of holds) release();
			await Promise.allSettled(holds.map(({ held }) => held));
			await client.end();
		},
	};
}

// --- 1. A stalled write the server ends at its idle cap ---------------------------------------------------------

const C1_A = "01a2a555-5e01-7000-8000-0000000001a0";
/** A 1 s interval and a 6 s expiry: the write idle cap is two intervals short of the expiry, 4 s. */
const C1 = { expiryMs: 6000, heartbeatMs: 1000 };
const C1_IDLE_CAP_MS = 4000;
/** From the armed beat's first pass: a row lock this long makes that beat renew A in its second pass, this late. */
const C1_LOCK_MS = 300;
/**
 * From the armed beat: A's append sends its last statement before the stall now, so the server ends the append one
 * idle cap later, just after the sixth beat's first pass and before A's stamp expires.
 */
const C1_LAST_STATEMENT_MS = 2150;
/** From the armed beat: another store claims A, after A's stamp expired and before the sixth beat's budget ends. */
const C1_CONTENDER_MS = 6400;
/** From the armed beat: the stalled append sends its `COMMIT`. */
const C1_RESUME_MS = 7300;

/**
 * Claim A at {@link C1}. At a beat, lock A's row for {@link C1_LOCK_MS} just before its first pass, so its second
 * pass renews A then. Append to A once that renewal answered: the append fences A's row before the next beat, sends
 * its next statement at {@link C1_LAST_STATEMENT_MS}, and then stalls before its `COMMIT`, so the server ends it at
 * its idle cap during the sixth beat after. Another store claims A at {@link C1_CONTENDER_MS}; the append resumes at
 * {@link C1_RESUME_MS}, and the holder then appends to A once more.
 */
async function stalledWriteAtTheIdleCap() {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	await using locker = await rowLocker(db);
	const file = sessionFile(db, C1_A);
	const passes: Array<{ at: number; answeredAt: number; refreshed: string[] }> = [];
	let armed = false;
	let beatAt: number | undefined;
	let unlockSentAt: number | undefined;
	let renewal: { answeredAt: number; outcome: string } | undefined;
	let fenceAt: number | undefined;
	let lastSentAt: number | undefined;
	let lastAnsweredAt: number | undefined;
	let commitOutcome: string | undefined;
	const resume = Promise.withResolvers<void>();
	const tap: Tap = async (query, values, reservation, send) => {
		if (query.includes(FIRST_PASS)) {
			const at = performance.now();
			if (armed && beatAt === undefined) {
				beatAt = at;
				const unlock = await locker.lock(C1_A);
				// Real time: the lock clears inside the beat's 500 ms budget, so its second pass renews A then.
				void Bun.sleep(C1_LOCK_MS).then(() => {
					unlockSentAt = performance.now();
					return unlock().catch(() => undefined);
				});
			}
			const answer = await send();
			passes.push({ at, answeredAt: performance.now(), refreshed: answeredIds(answer, -3) });
			return answer;
		}
		if (beatAt !== undefined && renewal === undefined && WAITING.test(query) && query.includes(C1_A)) {
			try {
				const answer = await send();
				const outcome = answeredIds(answer, -2).includes(C1_A) ? "renewed" : "not renewed";
				renewal = { answeredAt: performance.now(), outcome };
				return answer;
			} catch (err) {
				renewal = { answeredAt: performance.now(), outcome: failure(err) };
				throw err;
			}
		}
		if (renewal !== undefined && fenceAt === undefined && fences(C1_A, query, values)) {
			reservation.held = true;
			const answer = await send();
			fenceAt = performance.now();
			return answer;
		}
		if (reservation.held && query.trim().toUpperCase() === "COMMIT") {
			reservation.held = false;
			await resume.promise;
			try {
				return await send();
			} catch (err) {
				commitOutcome = failure(err);
				throw err;
			}
		}
		if (reservation.held) {
			if (reservation.sent++ === 0) {
				// Real time: the server's idle timer starts when this statement answers.
				await Bun.sleep(Math.max(0, (beatAt ?? 0) + C1_LAST_STATEMENT_MS - performance.now()));
			}
			lastSentAt = performance.now();
			const answer = await send();
			lastAnsweredAt = performance.now();
			return answer;
		}
		return send();
	};
	const holder = await db.open({ lease: C1, wrap: base => tapped(base, tap) });
	const contender = await db.open({ lease: C1, load: false });
	const release = await holder.acquireSessionClaim?.(C1_A, file);
	let taken: (() => void) | null | undefined;
	let appended: Promise<string> = Promise.resolve("not started");
	try {
		await holder.writeText(file, transcript(C1_A, "seed"));
		await holder.drain();
		const holderToken = (await db.leases(C1_A))[0]?.holder;
		const before = passes.length;
		await until(() => passes.length > before, C1.heartbeatMs * 3, { what: "a beat" });
		armed = true;
		await until(() => renewal !== undefined, C1.heartbeatMs * 3, { what: "the armed beat's wait for A" });
		const renewed = renewal;
		const armedAt = beatAt;
		if (renewed === undefined || armedAt === undefined) throw new Error("UNKNOWN: no armed beat");
		appended = appendTurn(holder, file, "stalled append").then(
			() => "landed",
			(err: unknown) => failure(err),
		);
		// Real time: the claim comes after A's stamp expired on the database clock, before the sixth beat's wait ends.
		await Bun.sleep(Math.max(0, armedAt + C1_CONTENDER_MS - performance.now()));
		const contenderAt = performance.now();
		taken = await contender.acquireSessionClaim?.(C1_A, file);
		await Bun.sleep(Math.max(0, armedAt + C1_RESUME_MS - performance.now()));
		resume.resolve();
		// The store may refuse the stalled append for now: its claim lapsed on the client's clock while it stalled.
		const stalledOutcome = await appended;
		const nextWrite = await appendTurn(holder, file, "next append").then(
			() => "landed",
			(err: unknown) => failure(err),
		);
		const [row] = await db.leases(C1_A);
		const sixth = passes.find(pass => Math.abs(pass.at - (armedAt + 6 * C1.heartbeatMs)) < C1.heartbeatMs / 2);
		const result = {
			renewal: renewed.outcome,
			fencedAfterRenewal:
				fenceAt !== undefined && fenceAt > renewed.answeredAt && fenceAt < armedAt + C1.heartbeatMs,
			// The server ends the stalled append one idle cap after its last statement answered: after the sixth beat's
			// first pass answered, and before A's stamp, put no earlier than the renewal's lock was let go, expired.
			endedAfterSixthPass:
				sixth !== undefined && lastSentAt !== undefined && lastSentAt + C1_IDLE_CAP_MS > sixth.answeredAt,
			endedBeforeExpiry:
				lastAnsweredAt !== undefined &&
				unlockSentAt !== undefined &&
				lastAnsweredAt + C1_IDLE_CAP_MS < unlockSentAt + C1.expiryMs,
			sixthPassRenewed: sixth !== undefined && sixth.refreshed.includes(C1_A),
			serverEndedTheStall: commitOutcome,
			contenderAfterExpiry: contenderAt >= renewed.answeredAt + C1.expiryMs,
			contenderTook: typeof taken === "function",
			holderKept: row !== undefined && row.holder === holderToken,
			lost: holder.sessionClaimLost?.(C1_A) ?? false,
			nextWrite,
		};
		console.log(
			JSON.stringify({
				case: "a stalled write ended at its idle cap",
				fenceAt: fenceAt === undefined ? undefined : Math.round(fenceAt - armedAt),
				lastSentAt: lastSentAt === undefined ? undefined : Math.round(lastSentAt - armedAt),
				lastAnsweredAt: lastAnsweredAt === undefined ? undefined : Math.round(lastAnsweredAt - armedAt),
				sixthAnsweredAt: sixth === undefined ? undefined : Math.round(sixth.answeredAt - armedAt),
				renewedAt: Math.round(renewed.answeredAt - armedAt),
				contenderAt: Math.round(contenderAt - armedAt),
				stalledOutcome,
				...result,
			}),
		);
		return result;
	} finally {
		resume.resolve();
		await appended;
		taken?.();
		release?.();
	}
}

describe.skipIf(!URL_ENV)("a PostgreSQL holder whose stalled write the server ends in a beat", () => {
	it("keeps its lease: another store's claim after its stamp expired fails, and its next write lands", async () => {
		// The case's own schedule: the append fenced after the armed beat's renewal of A and before the next beat, the
		// server ended it at its idle cap after the sixth beat's first pass and before the stamp of the armed renewal
		// expired, and the claim came after that expiry.
		const r = await scheduledRun(
			stalledWriteAtTheIdleCap,
			run => run.fencedAfterRenewal && run.endedAfterSixthPass && run.endedBeforeExpiry && run.contenderAfterExpiry,
		);
		// The timing happened: the append fenced after the armed beat's renewal of A, stalled, and the server ended it
		// at its idle cap after the sixth beat's first pass, which met A's row held and renewed it, and before the stamp
		// of the armed renewal expired; the claim came after that expiry, so only the beats in the stall kept A.
		expect({
			renewal: r.renewal,
			fencedAfterRenewal: r.fencedAfterRenewal,
			endedAfterSixthPass: r.endedAfterSixthPass,
			endedBeforeExpiry: r.endedBeforeExpiry,
			sixthPassRenewed: r.sixthPassRenewed,
			serverEndedTheStall: r.serverEndedTheStall,
			contenderAfterExpiry: r.contenderAfterExpiry,
		}).toEqual({
			renewal: "renewed",
			fencedAfterRenewal: true,
			endedAfterSixthPass: true,
			endedBeforeExpiry: true,
			sixthPassRenewed: true,
			serverEndedTheStall: "25P03",
			contenderAfterExpiry: true,
		});
		expect({
			contenderTook: r.contenderTook,
			holderKept: r.holderKept,
			lost: r.lost,
			nextWrite: r.nextWrite,
		}).toEqual({
			contenderTook: false,
			holderKept: true,
			lost: false,
			nextWrite: "landed",
		});
	}, 180_000);
});

// --- 2. A fresh row of the store's own write ahead of an expiring row --------------------------------------------

const C2_A = "01a2a555-5e02-7000-8000-0000000002a0";
const C2_B = "01a2a555-5e02-7000-8000-0000000002b0";
/**
 * A 1 s interval and a 2 s expiry: the beat's waiting budget, the floor of one wait and the staleness grace are all
 * 500 ms, so one wait spends a beat's whole budget, and a claim one beat leaves unrenewed has lapsed by the next.
 */
const C2 = { expiryMs: 2000, heartbeatMs: 1000 };
const C2_GRACE_MS = 500;
/** The beat's waiting budget, counted from its send: a beat whose first pass answered later can wait for no row. */
const C2_BUDGET_MS = 500;
/** The first pass of beat k-2 reaches the server this late: B's stamp then expires this long after beat k starts. */
const C2_STAMP_TRANSIT_MS = 200;
/** After beat k-1's first pass arrived: the write of A starts, and confirms A's lapsed claim. */
const C2_WRITE_AT_MS = 400;
/** The confirm's update reaches the server this much after the client took its send time. */
const C2_CONFIRM_TRANSIT_MS = 400;
/** After beat k's first pass arrived: another store claims B, after B's stamp expired. */
const C2_CONTENDER_MS = 300;
/** After beat k's first pass arrived: A's write sends its `COMMIT`. */
const C2_RESUME_MS = 450;

/**
 * Claim B, then A, at {@link C2}. Beat k-2's first pass reaches the server {@link C2_STAMP_TRANSIT_MS} late. Once
 * that pass answered, lock A's and B's rows, so beat k-1's first pass finds both locked; A's is let go once that
 * pass answered, B's once beat k's first pass answered. In beat k-1, B's wait spends the whole budget and A gets no
 * attempt, so A goes first in beat k's order. {@link C2_WRITE_AT_MS} after beat k-1, write A: its lapsed claim is
 * confirmed, the confirm's update {@link C2_CONFIRM_TRANSIT_MS} in transit, so A's row is fresh on the database clock
 * at beat k but old on the client's; the write then fences A's row and holds its `COMMIT` until {@link C2_RESUME_MS}
 * after beat k, so beat k's first pass meets A's row held. Another store claims B at {@link C2_CONTENDER_MS} after
 * beat k.
 */
async function expiringRowBehindFreshRow() {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	await using lockerA = await rowLocker(db);
	await using lockerB = await rowLocker(db);
	const fileA = sessionFile(db, C2_A);
	const fileB = sessionFile(db, C2_B);
	const passes: Array<{ at: number; answeredAt: number; refreshed: string[] }> = [];
	const waits: Array<{ at: number; id: string }> = [];
	/** The arrivals of the first passes of beats k-2, k-1 and k. */
	const beats: number[] = [];
	let armed = false;
	let writing = false;
	/** A's and B's row locks, asked for once beat k-2's first pass answered. */
	let locks: Promise<Array<() => Promise<void>>> | undefined;
	/** Set once A's row lock, let go after beat k-1's first pass answered, is gone. */
	let unlockedA = false;
	let unlockB: (() => Promise<void>) | undefined;
	let unlockBSentAt: number | undefined;
	let ages: { a: number; b: number } | undefined;
	let confirm: { at: number; forwardedAt: number } | undefined;
	let fenceAt: number | undefined;
	let commitSentAt: number | undefined;
	const resume = Promise.withResolvers<void>();
	const tap: Tap = async (query, values, reservation, send) => {
		if (query.includes(FIRST_PASS)) {
			const at = performance.now();
			const beat = armed && beats.length < 3 ? beats.push(at) - 1 : undefined;
			// In transit: the server stamps this pass's rows this much after the beat took its send time.
			if (beat === 0) await Bun.sleep(C2_STAMP_TRANSIT_MS);
			// A's and B's rows, which beat k-1's first pass finds locked.
			const [unlockA, unlockBAfterK] = beat === 1 && locks ? await locks : [];
			if (beat === 1) unlockB = unlockBAfterK;
			const answer = await send();
			passes.push({ at, answeredAt: performance.now(), refreshed: answeredIds(answer, -3) });
			// Locked here, not in beat k-1's first pass: that beat's waiting budget counts from its own send, so round
			// trips of the case's own in that pass spend it, and under load they left none for its wait for B.
			if (beat === 0) locks = Promise.all([lockerA.lock(C2_A), lockerB.lock(C2_B)]);
			// Let go without holding this pass's answer back, for the same reason; the write of A starts once it is gone.
			if (unlockA) {
				void unlockA().then(() => {
					unlockedA = true;
				});
			}
			if (beat === 2) {
				// Read before B's lock goes: past that a beat may renew B.
				const [[rowA], [rowB]] = await Promise.all([db.leases(C2_A), db.leases(C2_B)]);
				ages = { a: rowA?.ageMs ?? Number.NaN, b: rowB?.ageMs ?? Number.NaN };
				unlockBSentAt = performance.now();
				void unlockB?.().catch(() => undefined);
			}
			return answer;
		}
		if (WAITING.test(query)) {
			waits.push({ at: performance.now(), id: query.includes(C2_A) ? C2_A : query.includes(C2_B) ? C2_B : "" });
			if (beats.length !== 2) return send();
			// Beat k-1's wait for B spends its bound to the budget's end, to within the bound's rounding; its answer
			// comes back this much later, so the beat reaches A only once the budget is over, and gives A no attempt.
			try {
				return await send();
			} finally {
				await Bun.sleep(20);
			}
		}
		if (writing && confirm === undefined && BOUND_HEARTBEAT.test(query) && values?.includes(C2_A)) {
			const at = performance.now();
			// In transit: the server stamps A's row this much after the client took the confirm's send time.
			await Bun.sleep(C2_CONFIRM_TRANSIT_MS);
			confirm = { at, forwardedAt: performance.now() };
			return send();
		}
		if (confirm !== undefined && fenceAt === undefined && fences(C2_A, query, values)) {
			reservation.held = true;
			const answer = await send();
			fenceAt = performance.now();
			return answer;
		}
		if (reservation.held && query.trim().toUpperCase() === "COMMIT") {
			reservation.held = false;
			await resume.promise;
			commitSentAt = performance.now();
		}
		return send();
	};
	const holder = await db.open({ lease: C2, wrap: base => tapped(base, tap) });
	const contender = await db.open({ lease: C2, load: false });
	const releases: Array<(() => void) | null | undefined> = [];
	let taken: (() => void) | null | undefined;
	let written: Promise<string> = Promise.resolve("not started");
	try {
		// B first: with equal deadlines and no starved beat, the beat's order is the order of the claims.
		releases.push(await holder.acquireSessionClaim?.(C2_B, fileB));
		releases.push(await holder.acquireSessionClaim?.(C2_A, fileA));
		await holder.writeText(fileB, transcript(C2_B, "first"));
		await holder.writeText(fileA, transcript(C2_A, "first"));
		await holder.drain();
		const holderToken = (await db.leases(C2_B))[0]?.holder;
		const before = passes.length;
		await until(() => passes.length > before, C2.heartbeatMs * 3, { what: "a beat" });
		armed = true;
		await until(() => beats.length >= 2, C2.heartbeatMs * 4, { what: "beat k-1's first pass" });
		// Real time: the write must start this long after beat k-1's first pass, by the beat timer's real clock.
		await Bun.sleep(Math.max(0, (beats[1] ?? 0) + C2_WRITE_AT_MS - performance.now()));
		await until(() => unlockedA, C2.heartbeatMs, { what: "A's row lock to go" });
		writing = true;
		// The claim lapsed in beat k-1: the write confirms it at once rather than wait for a beat to renew it.
		holder.boundLeaseWait?.(fileA, performance.now());
		written = holder.writeText(fileA, transcript(C2_A, "held write")).then(
			() => "landed",
			(err: unknown) => failure(err),
		);
		await until(() => beats.length >= 3, C2.heartbeatMs * 3, { what: "beat k's first pass" });
		const beatK = beats[2] ?? 0;
		await Bun.sleep(Math.max(0, beatK + C2_CONTENDER_MS - performance.now()));
		const contenderAt = performance.now();
		taken = await contender.acquireSessionClaim?.(C2_B, fileB);
		await Bun.sleep(Math.max(0, beatK + C2_RESUME_MS - performance.now()));
		resume.resolve();
		const writeOutcome = await written;
		// The next beat's first pass reads which claims the database still holds for this store.
		await Bun.sleep(Math.max(0, beatK + C2.heartbeatMs + 300 - performance.now()));
		const [rowB] = await db.leases(C2_B);
		const passK = passes.find(pass => pass.at === beatK);
		const passKMinus1 = passes.find(pass => pass.at === beats[1]);
		const kAnsweredAt = passK?.answeredAt ?? Number.NaN;
		const result = {
			lastFirstPassInBudget: passKMinus1 !== undefined && passKMinus1.answeredAt < (beats[1] ?? 0) + C2_BUDGET_MS,
			lastBeatLeftBoth:
				passKMinus1 !== undefined && !passKMinus1.refreshed.includes(C2_A) && !passKMinus1.refreshed.includes(C2_B),
			lastBeatWaits: waits.filter(wait => wait.at >= (beats[1] ?? 0) && wait.at < beatK).map(wait => wait.id),
			confirmed: confirm !== undefined,
			fencedBeforeBeat: fenceAt !== undefined && fenceAt < beatK,
			beatRenewedAOnly: passK !== undefined && passK.refreshed.includes(C2_A) && !passK.refreshed.includes(C2_B),
			aFreshOnServer: ages !== undefined && ages.a < C2_GRACE_MS - 50,
			aStaleOnClient: confirm !== undefined && kAnsweredAt - confirm.at >= C2_GRACE_MS + 20,
			beatKWaits: waits.filter(wait => wait.at >= beatK && wait.at < beatK + C2.heartbeatMs).map(wait => wait.id),
			bExpiredBeforeClaim: ages !== undefined && ages.b + (contenderAt - kAnsweredAt) >= C2.expiryMs + 20,
			bUnlockedInWindow:
				ages !== undefined &&
				unlockBSentAt !== undefined &&
				unlockBSentAt < kAnsweredAt + (C2.expiryMs - ages.b) - 50,
			heldPastClaim: commitSentAt !== undefined && commitSentAt > contenderAt,
			contenderTook: typeof taken === "function",
			holderKept: rowB !== undefined && rowB.holder === holderToken,
			lost: [C2_A, C2_B].filter(id => holder.sessionClaimLost?.(id)),
			writeOutcome,
		};
		console.log(
			JSON.stringify({
				case: "an expiring row behind a fresh row",
				beats: beats.map(at => Math.round(at - beatK)),
				waits: waits.filter(wait => wait.at >= (beats[0] ?? 0)).map(wait => [Math.round(wait.at - beatK), wait.id]),
				confirmAt: confirm === undefined ? undefined : Math.round(confirm.at - beatK),
				fenceAt: fenceAt === undefined ? undefined : Math.round(fenceAt - beatK),
				kAnsweredAt: Math.round(kAnsweredAt - beatK),
				kMinus1AnsweredAt: passKMinus1 === undefined ? undefined : Math.round(passKMinus1.answeredAt - beatK),
				ages,
				contenderAt: Math.round(contenderAt - beatK),
				...result,
			}),
		);
		return result;
	} finally {
		resume.resolve();
		await written;
		taken?.();
		for (const release of releases) release?.();
	}
}

describe.skipIf(!URL_ENV)("a PostgreSQL beat that meets its own write's fresh row ahead of an expiring row", () => {
	it("renews the expiring row behind it inside that row's window, so another store's claim of it fails", async () => {
		// The case's own schedule: beat k-1's first pass answered inside the budget, A's write fenced before beat k
		// with its confirm old on the client, B's lock went inside B's window, the claim came after B's stamp expired,
		// and A's write held its row past the claim.
		const r = await scheduledRun(
			expiringRowBehindFreshRow,
			run =>
				run.lastFirstPassInBudget &&
				run.fencedBeforeBeat &&
				run.aStaleOnClient &&
				run.bUnlockedInWindow &&
				run.bExpiredBeforeClaim &&
				run.heldPastClaim,
		);
		// The timing happened: beat k-1's first pass answered inside its budget, and in that beat only B was waited
		// for, so A went first in beat k's order; A's write held A's row, which was fresh on the server and old on the
		// client, and beat k's first pass renewed it and left B, so that beat waited for B alone; B's lock went just
		// after the first pass, and the claim came after B's stamp expired, while A's write still held its row.
		expect({
			lastFirstPassInBudget: r.lastFirstPassInBudget,
			lastBeatLeftBoth: r.lastBeatLeftBoth,
			lastBeatWaits: r.lastBeatWaits,
			confirmed: r.confirmed,
			fencedBeforeBeat: r.fencedBeforeBeat,
			beatRenewedAOnly: r.beatRenewedAOnly,
			aFreshOnServer: r.aFreshOnServer,
			aStaleOnClient: r.aStaleOnClient,
			beatKWaits: r.beatKWaits,
			bExpiredBeforeClaim: r.bExpiredBeforeClaim,
			bUnlockedInWindow: r.bUnlockedInWindow,
			heldPastClaim: r.heldPastClaim,
		}).toEqual({
			lastFirstPassInBudget: true,
			lastBeatLeftBoth: true,
			lastBeatWaits: [C2_B],
			confirmed: true,
			fencedBeforeBeat: true,
			beatRenewedAOnly: true,
			aFreshOnServer: true,
			aStaleOnClient: true,
			beatKWaits: [C2_B],
			bExpiredBeforeClaim: true,
			bUnlockedInWindow: true,
			heldPastClaim: true,
		});
		expect({
			contenderTook: r.contenderTook,
			holderKept: r.holderKept,
			lost: r.lost,
			writeOutcome: r.writeOutcome,
		}).toEqual({ contenderTook: false, holderKept: true, lost: [], writeOutcome: "landed" });
	}, 180_000);
});

// --- 3. A row that crosses the staleness threshold while the beat's statement is in transit ---------------------

const C3_A = "01a2a555-5e03-7000-8000-0000000003a0";
const C3_B = "01a2a555-5e03-7000-8000-0000000003b0";
/** A 4 s interval: a 2 s waiting budget and a 2 s staleness grace; the write idle cap is 12 s. */
const C3 = { expiryMs: 20_000, heartbeatMs: 4000 };
const C3_GRACE_MS = 2000;
/** How long before beat k A is claimed: A's age on the client when beat k looks at it, under the grace. */
const C3_CLIENT_AGE_MS = 1850;
/** A beat's statement that waits for A's row would reach the server this late: A's age there passes the grace. */
const C3_TRANSIT_MS = 300;
/** After beat k's first pass answered: A's write sends its `COMMIT`. */
const C3_HOLD_MS = 1500;

/** A beat's statement that waits for A's row: when it was sent and forwarded, and when and how it ended. */
interface BeatWait {
	sentAt: number;
	forwardedAt: number;
	endedAt?: number;
	outcome?: string;
}

/**
 * Claim B at {@link C3}. {@link C3_CLIENT_AGE_MS} before a beat, claim A, and write A at once: the write fences A's
 * row and holds its `COMMIT` until {@link C3_HOLD_MS} after that beat's first pass answered. A statement of that beat
 * that waits for A's row, were one sent, is {@link C3_TRANSIT_MS} in transit. 100 ms after the first pass answered,
 * write B.
 */
async function anotherSessionsWriteBehindOwnWrite() {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	const fileA = sessionFile(db, C3_A);
	const fileB = sessionFile(db, C3_B);
	const passes: number[] = [];
	let armed = false;
	let claimAt: number | undefined;
	let fenceAt: number | undefined;
	let passAnswered: { at: number; renewed: boolean } | undefined;
	let wait: BeatWait | undefined;
	let commitSentAt: number | undefined;
	const resume = Promise.withResolvers<void>();
	const answered = Promise.withResolvers<number>();
	const tap: Tap = async (query, values, reservation, send) => {
		if (query.includes(FIRST_PASS)) {
			passes.push(performance.now());
			const answer = await send();
			if (fenceAt !== undefined && passAnswered === undefined) {
				passAnswered = { at: performance.now(), renewed: answeredIds(answer, -3).includes(C3_A) };
				answered.resolve(passAnswered.at);
			}
			return answer;
		}
		if (armed && claimAt === undefined && CLAIM.test(query) && values?.includes(C3_A)) claimAt = performance.now();
		if (passAnswered !== undefined && wait === undefined && WAITING.test(query) && query.includes(C3_A)) {
			const sentAt = performance.now();
			// In transit: the server reads A's age this much later than the client did.
			await Bun.sleep(C3_TRANSIT_MS);
			const started: BeatWait = { sentAt, forwardedAt: performance.now() };
			wait = started;
			try {
				const answer = await send();
				started.outcome = answeredIds(answer, -2).includes(C3_A) ? "renewed" : "not renewed";
				return answer;
			} catch (err) {
				started.outcome = failure(err);
				throw err;
			} finally {
				started.endedAt = performance.now();
			}
		}
		if (claimAt !== undefined && fenceAt === undefined && fences(C3_A, query, values)) {
			reservation.held = true;
			const answer = await send();
			fenceAt = performance.now();
			return answer;
		}
		if (reservation.held && query.trim().toUpperCase() === "COMMIT") {
			reservation.held = false;
			await resume.promise;
			commitSentAt = performance.now();
		}
		return send();
	};
	const storage = await db.open({ lease: C3, wrap: base => tapped(base, tap) });
	const releases: Array<(() => void) | null | undefined> = [];
	let held: Promise<string> = Promise.resolve("not started");
	try {
		releases.push(await storage.acquireSessionClaim?.(C3_B, fileB));
		await storage.writeText(fileB, transcript(C3_B, "first"));
		await storage.drain();
		const before = passes.length;
		await until(() => passes.length > before, C3.heartbeatMs * 2, { what: "a beat" });
		// Real time: A is claimed this long before the next beat's first pass, by the beat timer's real clock.
		await Bun.sleep(Math.max(0, (passes.at(-1) ?? 0) + C3.heartbeatMs - C3_CLIENT_AGE_MS - performance.now()));
		armed = true;
		releases.push(await storage.acquireSessionClaim?.(C3_A, fileA));
		held = storage.writeText(fileA, transcript(C3_A, "held write")).then(
			() => "landed",
			(err: unknown) => failure(err),
		);
		const answeredAt = await Promise.race([answered.promise, Bun.sleep(C3.heartbeatMs * 2).then(() => undefined)]);
		let otherStartedAt: number | undefined;
		let otherEndedAt: number | undefined;
		let otherError: string | undefined;
		let released: Promise<void> = Promise.resolve();
		if (answeredAt !== undefined) {
			// Real time: the subject is the pool's hand-off while a statement holds a connection on the server.
			released = Bun.sleep(C3_HOLD_MS).then(() => resume.resolve());
			await Bun.sleep(Math.max(0, answeredAt + 100 - performance.now()));
			otherStartedAt = performance.now();
			try {
				await storage.writeText(fileB, transcript(C3_B, "another session's write"));
			} catch (err) {
				otherError = failure(err);
			}
			otherEndedAt = performance.now();
		}
		await released;
		resume.resolve();
		const heldOutcome = await held;
		await storage.drain().catch(() => undefined);
		const landed = ((await db.row(fileB))?.content ?? "").includes("another session's write");
		const result = {
			fencedBeforeBeat: fenceAt !== undefined && passAnswered !== undefined && fenceAt < passAnswered.at,
			renewed: passAnswered?.renewed ?? false,
			// A's age on the client when the beat looked at it, the first pass's answer: under the grace.
			clientAgeUnderGrace:
				claimAt !== undefined && passAnswered !== undefined && passAnswered.at - claimAt <= C3_GRACE_MS - 30,
			// No statement of the beat waited for A's row.
			waitedForA: wait !== undefined,
			otherBeforeOwnCommit: otherEndedAt !== undefined && commitSentAt !== undefined && otherEndedAt < commitSentAt,
			otherError,
			landed,
			heldOutcome,
			lost: [C3_A, C3_B].filter(id => storage.sessionClaimLost?.(id)),
		};
		const since = passAnswered?.at ?? 0;
		console.log(
			JSON.stringify({
				case: "another session's write behind the store's own write",
				claimAt: claimAt === undefined ? undefined : Math.round(claimAt - since),
				wait:
					wait === undefined
						? undefined
						: {
								sentAt: Math.round(wait.sentAt - since),
								endedAt: wait.endedAt === undefined ? undefined : Math.round(wait.endedAt - since),
								outcome: wait.outcome,
							},
				otherStartedAt: otherStartedAt === undefined ? undefined : Math.round(otherStartedAt - since),
				otherEndedAt: otherEndedAt === undefined ? undefined : Math.round(otherEndedAt - since),
				commitSentAt: commitSentAt === undefined ? undefined : Math.round(commitSentAt - since),
				...result,
			}),
		);
		return result;
	} finally {
		resume.resolve();
		await held;
		for (const release of releases) release?.();
	}
}

describe.skipIf(!URL_ENV)("a PostgreSQL beat that meets its own write's row near the staleness threshold", () => {
	it("does not hold another session's write behind the store's own write of that row", async () => {
		const r = await anotherSessionsWriteBehindOwnWrite();
		// The timing happened: A's own write held its row through the beat, which read A as fresh on the client, and
		// the beat's first pass renewed A's row, so the beat sent no wait for it. Another session's write started while
		// A's write still held its row.
		expect({
			fencedBeforeBeat: r.fencedBeforeBeat,
			renewed: r.renewed,
			clientAgeUnderGrace: r.clientAgeUnderGrace,
			waitedForA: r.waitedForA,
		}).toEqual({
			fencedBeforeBeat: true,
			renewed: true,
			clientAgeUnderGrace: true,
			waitedForA: false,
		});
		expect({
			otherBeforeOwnCommit: r.otherBeforeOwnCommit,
			otherError: r.otherError,
			landed: r.landed,
			heldOutcome: r.heldOutcome,
			lost: r.lost,
		}).toEqual({ otherBeforeOwnCommit: true, otherError: undefined, landed: true, heldOutcome: "landed", lost: [] });
	}, 60_000);
});

// --- 4. A write behind a renewal the server already committed -----------------------------------------------------

const C4_A = "01a2a555-5e04-7000-8000-0000000004a0";
/** A 4 s interval: a 2 s waiting budget, and a gate on a renewal's answer that lasts to 3 s after the beat. */
const C4 = { expiryMs: 20_000, heartbeatMs: 4000 };
/** From just before a first pass: A's row is locked this long, so the beat renews A in its second pass. */
const C4_LOCK_MS = 300;
/** The renewal's answer reaches the store this long after the server committed it. */
const C4_ANSWER_MS = 1000;

/**
 * Claim A at {@link C4}. Just before a first pass, lock A's row for {@link C4_LOCK_MS}, so that beat renews A in its
 * second pass, which runs and commits on the server once the lock is gone; its answer is held back for
 * {@link C4_ANSWER_MS}, on the one connection it holds. As soon as the server committed it, write A.
 */
async function writeBehindCommittedRenewal() {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	await using locker = await rowLocker(db);
	const file = sessionFile(db, C4_A);
	let passes = 0;
	let armed = false;
	let skipped: boolean | undefined;
	let renewalOutcome: string | undefined;
	let answeredAt: number | undefined;
	const committed = Promise.withResolvers<number>();
	const tap: Tap = async (query, _values, _reservation, send) => {
		if (query.includes(FIRST_PASS)) {
			const lockNow = armed && skipped === undefined;
			if (lockNow) {
				const unlock = await locker.lock(C4_A);
				// Real time: the lock clears inside the beat's 2 s budget; the subject is the renewal's answer.
				void Bun.sleep(C4_LOCK_MS).then(() => unlock().catch(() => undefined));
			}
			const answer = await send();
			passes++;
			if (lockNow) skipped = !answeredIds(answer, -3).includes(C4_A);
			return answer;
		}
		if (skipped !== undefined && renewalOutcome === undefined && WAITING.test(query) && query.includes(C4_A)) {
			let answer: SqlSessionStorageResult;
			try {
				answer = await send();
				renewalOutcome = answeredIds(answer, -2).includes(C4_A) ? "renewed" : "not renewed";
			} catch (err) {
				renewalOutcome = failure(err);
				committed.resolve(performance.now());
				throw err;
			}
			committed.resolve(performance.now());
			// Real time: the server committed the renewal; its answer reaches the store this much later.
			await Bun.sleep(C4_ANSWER_MS);
			answeredAt = performance.now();
			return answer;
		}
		return send();
	};
	const storage = await db.open({ lease: C4, wrap: base => tapped(base, tap) });
	const release = await storage.acquireSessionClaim?.(C4_A, file);
	try {
		await storage.writeText(file, transcript(C4_A, "first"));
		await storage.drain();
		const before = passes;
		await until(() => passes > before, C4.heartbeatMs * 2, { what: "a beat" });
		armed = true;
		const committedAt = await Promise.race([committed.promise, Bun.sleep(C4.heartbeatMs * 3).then(() => undefined)]);
		let startedAt: number | undefined;
		let endedAt: number | undefined;
		let outcome = "not started: no renewal ran";
		if (committedAt !== undefined) {
			startedAt = performance.now();
			outcome = await storage.writeText(file, transcript(C4_A, "after the renewal committed")).then(
				() => "landed",
				(err: unknown) => failure(err),
			);
			endedAt = performance.now();
		}
		await until(() => answeredAt !== undefined, C4_ANSWER_MS * 3, { what: "the renewal's answer" }).catch(
			() => undefined,
		);
		const result = {
			skipped,
			renewalOutcome,
			startedWhileAnswerHeld:
				committedAt !== undefined &&
				startedAt !== undefined &&
				startedAt - committedAt < 50 &&
				(answeredAt === undefined || startedAt < answeredAt),
			endedBeforeAnswer: endedAt !== undefined && answeredAt !== undefined && endedAt < answeredAt,
			outcome,
			lost: storage.sessionClaimLost?.(C4_A) ?? false,
		};
		console.log(
			JSON.stringify({
				case: "a write behind a committed renewal",
				writeMs: startedAt === undefined || endedAt === undefined ? undefined : Math.round(endedAt - startedAt),
				answerAfterStart:
					startedAt === undefined || answeredAt === undefined ? undefined : Math.round(answeredAt - startedAt),
				...result,
			}),
		);
		return result;
	} finally {
		release?.();
	}
}

describe.skipIf(!URL_ENV)("a write of a session whose row's renewal the server committed but has not answered", () => {
	it("is not held behind that renewal: it lands before the renewal's answer arrives", async () => {
		const r = await writeBehindCommittedRenewal();
		// The timing happened: the beat's first pass left A, its second pass renewed A and committed, and the write
		// started at once, while that renewal's answer was held back and the pool's other connection was free.
		expect({
			skipped: r.skipped,
			renewalOutcome: r.renewalOutcome,
			startedWhileAnswerHeld: r.startedWhileAnswerHeld,
		}).toEqual({ skipped: true, renewalOutcome: "renewed", startedWhileAnswerHeld: true });
		expect({ endedBeforeAnswer: r.endedBeforeAnswer, outcome: r.outcome, lost: r.lost }).toEqual({
			endedBeforeAnswer: true,
			outcome: "landed",
			lost: false,
		});
	}, 60_000);
});
