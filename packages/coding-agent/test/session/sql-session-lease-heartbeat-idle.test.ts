/**
 * The lease heartbeat against the two things that used to end it on the
 * deployed store (INFRA-9191): a process that stalls between the statements
 * of its own transaction, and another writer holding the lease row.
 *
 * Measured read-only on the deployed database on 2026-12-25, over 300 one
 * second samples of `pg_stat_activity`: a store transaction sat idle inside
 * its transaction between two statements for a median of 0.246 s, a 90th
 * percentile of 1.336 s and as long as 9.707 s, always waiting on the client;
 * the heartbeat's UPDATE was caught idle in its own transaction for as long
 * as 0.415 s and waiting on a row lock for as long as 0.430 s, each against
 * the 500 ms the heartbeat set for itself. The server's own
 * `idle_in_transaction_session_timeout` there is 300 s, so these cases run
 * against a server left at a timeout of that order: the bound that matters
 * is the store's own.
 *
 * PostgreSQL only, when `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	cliDatabase,
	DB_NOW,
	type LeaseDb,
	openLeaseDb,
	rejection,
	reserveWrapped,
	transcript,
	until,
} from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const ID = "01a2a555-9191-7000-8000-000000000001";
const OTHER_ID = "01a2a555-9191-7000-8000-000000000002";
/** A lease id no plain string literal may hold, so the beat writes it as its UTF-8 bytes in hex. */
const QUOTED_ID = "01a2a555-9191-7000-8000-00000000'0003";
/**
 * Short timings: a beat every 500 ms, and a write opening whose
 * idle-in-transaction cap is one second (`postgresWriteIdleCapMs`).
 */
const SHORT = { expiryMs: 3000, heartbeatMs: 500 };
/** Longer than the heartbeat's own 500 ms bound, shorter than the write opening's cap. */
const STALL_MS = 800;
/** Longer than the write opening's cap, so a transaction that holds one is ended. */
const PAST_CAP_MS = 2500;
/** Both the heartbeat's UPDATE on its own and the whole heartbeat transaction in one query. */
const HEARTBEAT_SQL = /SET heartbeat_at = /;

/** Block the event loop, as a process that parses a large transcript does. */
function block(ms: number): void {
	const end = performance.now() + ms;
	while (performance.now() < end) {}
}

interface Stalls {
	/** The statement after whose answer the loop blocks. */
	after: RegExp;
	ms: number;
	armed: boolean;
	/** How often the loop was blocked: an instrument that never fired proves nothing. */
	fired: number;
	/** Answers that were SQLSTATE 25P03, the server's end of an idle transaction. */
	idleEnds: number;
	/** Answers that were a lock wait past a statement's bound. */
	lockTimeouts: number;
}

function stalls(after: RegExp, ms: number): Stalls {
	return { after, ms, armed: false, fired: 0, idleEnds: 0, lockTimeouts: 0 };
}

/** `client`, whose statements count the two failures and block the loop after `stalls.after`. */
function stallingClient(client: SqlSessionStorageClient, state: Stalls): SqlSessionStorageClient {
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
			let answer: SqlSessionStorageResult;
			try {
				answer = await connection.unsafe(query, values);
			} catch (err) {
				const sqlstate = typeof err === "object" && err !== null && "errno" in err ? err.errno : undefined;
				if (sqlstate === "25P03") state.idleEnds++;
				if (sqlstate === "55P03" || sqlstate === "57014") state.lockTimeouts++;
				throw err;
			}
			if (state.armed && state.after.test(query)) {
				state.fired++;
				block(state.ms);
			}
			return answer;
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

/**
 * `client`, which takes `id`'s lease row on another connection just before each heartbeat's query leaves and
 * gives it back `state.ms` later: the row is locked across the beat and free again well inside the beat's own
 * lock bound. A beat that only skips a locked row never refreshes it; a beat that waits for it does.
 */
function lockingClient(
	client: SqlSessionStorageClient,
	db: LeaseDb,
	id: string,
	state: Stalls,
): SqlSessionStorageClient {
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
			if (state.armed && state.after.test(query)) {
				state.fired++;
				const unlock = await db.lockLeaseRow(id);
				setTimeout(() => void unlock(), state.ms);
			}
			try {
				return await connection.unsafe(query, values);
			} catch (err) {
				const sqlstate = typeof err === "object" && err !== null && "errno" in err ? err.errno : undefined;
				if (sqlstate === "25P03") state.idleEnds++;
				if (sqlstate === "55P03" || sqlstate === "57014") state.lockTimeouts++;
				throw err;
			}
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", `2026-12-25T00-00-00-000Z_${id}.jsonl`);
}

/** The lease row's heartbeat on the database clock, or `undefined` when the row is gone. */
async function heartbeatAt(db: LeaseDb, id: string): Promise<number | undefined> {
	const [row] = await db.sql(`SELECT heartbeat_at FROM ${db.leaseTable} WHERE session_id = @1`, [id]);
	return row === undefined ? undefined : Number(row.heartbeat_at);
}

/** How long a row waits for an event the beat sends at least once: not a bound of the store's. */
const EVENT_WAIT_MS = 30_000;

/**
 * A control for a row that bounds a lease's age, or the gap between two first passes, by the expiry: a timer at
 * the beat's own interval, timed in the row's own run, and a query on the fixture's connection at each of its
 * ticks. A loaded host makes the store's beat timer late by about what it makes this timer late, and slows the
 * beat's statements by about what it slows this query, so such a row widens its bound by {@link stop}'s answer
 * and by no more: a beat that is late for a reason of the store's own still fails the row, and on an idle host
 * the widening is a few milliseconds. Real time, since the store's timer and the database clock are what it
 * measures, and no fake timer moves either.
 */
function schedulingControl(db: LeaseDb, intervalMs: number): { stop(): Promise<number> } {
	let last = performance.now();
	let lateMs = 0;
	let queryMs = 0;
	let failure: unknown;
	let probes: Promise<void> = Promise.resolve();
	const timer = setInterval(() => {
		const now = performance.now();
		lateMs = Math.max(lateMs, now - last - intervalMs);
		last = now;
		probes = probes.then(async () => {
			const sentAt = performance.now();
			try {
				await db.sql("SELECT 1");
			} catch (err) {
				// Kept for stop(): a row that ends early never calls it, and its probes must not reject unheard.
				failure ??= err;
			}
			queryMs = Math.max(queryMs, performance.now() - sentAt);
		});
	}, intervalMs);
	timer.unref();
	return {
		async stop(): Promise<number> {
			clearInterval(timer);
			await probes;
			if (failure !== undefined) throw failure;
			return Math.ceil(lateMs + queryMs);
		},
	};
}

describe.skipIf(!URL_ENV)("the lease heartbeat of a store whose process stalls", () => {
	it("refreshes its lease anyway: its transaction has no moment in which the server could end it", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const state = stalls(HEARTBEAT_SQL, STALL_MS);
		const storage = await db.open({ wrap: client => stallingClient(client, state), lease: SHORT });
		const file = sessionFile(db, ID);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "before the stall"));
		await storage.drain();
		const before = await heartbeatAt(db, ID);
		state.armed = true;
		// Real time, two stalled beats: each blocks the loop for longer than the bound the heartbeat used to set
		// for itself, and for less than the write opening's own cap.
		await until(async () => state.fired >= 2, EVENT_WAIT_MS, { what: "two stalled heartbeats" });
		const after = await heartbeatAt(db, ID);
		state.armed = false;
		expect({
			idleEnds: state.idleEnds,
			advanced: after !== undefined && before !== undefined && after > before,
			lost: storage.sessionClaimLost?.(ID),
		}).toEqual({ idleEnds: 0, advanced: true, lost: false });
		release?.();
		await storage.drain();
	}, 60_000);

	it("CONTROL: the same instrument counts an idle end when a transaction really does hold one", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		// A write's transaction, which does wait for the client between its round trips, stalled past the
		// write opening's cap: the counter this file's other cases read as zero must be able to rise.
		const state = stalls(/^BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE/, PAST_CAP_MS);
		const storage = await db.open({ wrap: client => stallingClient(client, state), lease: SHORT });
		const file = sessionFile(db, ID);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "before the stall"));
		await storage.drain();
		state.armed = true;
		const error = await rejection(storage.writeText(file, transcript(ID, "past the cap")));
		state.armed = false;
		expect({ fired: state.fired > 0, idleEnds: state.idleEnds > 0 }).toEqual({ fired: true, idleEnds: true });
		expect(error).toBeDefined();
		release?.();
		await storage.drain().catch(() => undefined);
	}, 60_000);

	it("CONTROL: the heartbeat check reads a real failure, a deleted lease row, as one", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const storage = await db.open({ lease: SHORT });
		const file = sessionFile(db, ID);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "before the delete"));
		await storage.drain();
		await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
		await until(() => storage.sessionClaimLost?.(ID) === true, EVENT_WAIT_MS, {
			what: "the claim to be lost",
		});
		expect({ row: await heartbeatAt(db, ID), lost: storage.sessionClaimLost?.(ID) }).toEqual({
			row: undefined,
			lost: true,
		});
		release?.();
		await storage.drain();
	}, 60_000);

	it("CONTROL: a healthy heartbeat, with nothing stalled and nothing locked, is untouched", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const state = stalls(HEARTBEAT_SQL, 0);
		const storage = await db.open({ wrap: client => stallingClient(client, state), lease: SHORT });
		const file = sessionFile(db, ID);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "before"));
		await storage.drain();
		const before = await heartbeatAt(db, ID);
		await until(
			async () => {
				const now = await heartbeatAt(db, ID);
				return now !== undefined && before !== undefined && now > before;
			},
			EVENT_WAIT_MS,
			{ what: "a heartbeat to land" },
		);
		await storage.writeText(file, transcript(ID, "after a beat"));
		await storage.drain();
		expect({
			idleEnds: state.idleEnds,
			lockTimeouts: state.lockTimeouts,
			lost: storage.sessionClaimLost?.(ID),
			content: (await db.row(file))?.content,
		}).toEqual({
			idleEnds: 0,
			lockTimeouts: 0,
			lost: false,
			content: transcript(ID, "after a beat"),
		});
		release?.();
		await storage.drain();
	}, 60_000);
});

describe.skipIf(!URL_ENV)("the lease heartbeat behind another writer's lock on one lease row", () => {
	it("refreshes every other lease in that beat instead of failing with the locked one", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const state = stalls(HEARTBEAT_SQL, 0);
		const storage = await db.open({ wrap: client => stallingClient(client, state), lease: SHORT });
		const first = sessionFile(db, ID);
		const second = sessionFile(db, OTHER_ID);
		const releaseFirst = await storage.acquireSessionClaim?.(ID, first);
		const releaseSecond = await storage.acquireSessionClaim?.(OTHER_ID, second);
		await storage.writeText(first, transcript(ID, "one"));
		await storage.writeText(second, transcript(OTHER_ID, "two"));
		await storage.drain();
		const freeBefore = await heartbeatAt(db, OTHER_ID);
		const unlock = await db.lockLeaseRow(ID);
		try {
			await until(async () => ((await heartbeatAt(db, OTHER_ID)) ?? 0) > (freeBefore ?? 0), EVENT_WAIT_MS, {
				what: "the unlocked lease to be refreshed behind the locked one",
			});
			expect({
				lockedLost: storage.sessionClaimLost?.(ID),
				freeLost: storage.sessionClaimLost?.(OTHER_ID),
			}).toEqual({ lockedLost: false, freeLost: false });
		} finally {
			await unlock();
		}
		releaseFirst?.();
		releaseSecond?.();
		await storage.drain();
	}, 60_000);

	it("waits for a row it skipped rather than letting it age: a lock across every beat still renews it", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		// The row is held across each beat, for 120 ms. At the deployed pool width the beat's whole waiting
		// budget is half an interval (250 ms here) and one wait runs at a time, so the hold must clear well
		// inside that budget, not merely inside the 500 ms per-wait bound: a 220 ms hold made this case flaky
		// at production width, which the wide pool it used to run on hid. A beat that only skips a locked row
		// never reaches it; a beat that waits does.
		const state = stalls(HEARTBEAT_SQL, 120);
		// The budget counts from the beat's start, and the wait's lock bound is what is left of it when the wait takes
		// its connection. The row is locked again, for `state.ms`, just before the wait leaves, so the wait outlasts
		// that lock only if the beat took its bound less than `budgetMs - state.ms` after its start. The row judges
		// that time on each beat, as the store counted it (the budget less the bound the wait set, or all of the
		// budget when the beat sent no wait), less the time it measures that is not the store's: its own lock of the
		// row before the first pass leaves, and the database's time for the first pass. That pass takes its rows FOR
		// NO KEY UPDATE SKIP LOCKED, so it waits for no row lock, and its lock_timeout bounds only relation locks, of
		// which this row takes none. A database that holds a first pass past the budget so leaves that beat with no
		// wait, as the store should, and the row waits for later beats' renewals instead of failing.
		const budgetMs = SHORT.heartbeatMs / 2;
		// Each locked beat: when the row's lock was asked for right before its first pass left, when that pass left
		// and was answered, and the lock bound its wait set. Each wait: when it left, when the last statement on its
		// connection (its COMMIT or ROLLBACK) was answered, and the row's heartbeat read right after its answer.
		type LockedBeat = { lockedAt: number; sentAt: number; answeredAt?: number; boundMs?: number };
		type BeatWait = { sentAt: number; doneAt: number; at?: number };
		const beats: LockedBeat[] = [];
		const waits: BeatWait[] = [];
		let reads: Promise<void> = Promise.resolve();
		// When the fixture's lock of the row was asked for: lockingClient asks just before the statement it locks for
		// leaves, so the next statement to leave takes it.
		let lockAskedAt: number | undefined;
		const timedDb: LeaseDb = {
			...db,
			async lockLeaseRow(sessionId, withinMs) {
				const askedAt = performance.now();
				const unlock = await db.lockLeaseRow(sessionId, withinMs);
				lockAskedAt = askedAt;
				return unlock;
			},
		};
		const record = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
			// The wait this connection carries: each later statement on it is part of that wait.
			let carries: BeatWait | undefined;
			return {
				async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
					const sentAt = performance.now();
					const lockedAt = lockAskedAt;
					lockAskedAt = undefined;
					let beat: LockedBeat | undefined;
					if (state.armed && query.includes("FOR NO KEY UPDATE SKIP LOCKED")) {
						beat = { lockedAt: lockedAt ?? sentAt, sentAt };
						beats.push(beat);
					}
					const waitBound = /SET LOCAL lock_timeout = (\d+); UPDATE .*heartbeat_at <= /.exec(query)?.[1];
					const opens = waitBound !== undefined;
					if (opens) {
						carries = { sentAt, doneAt: Number.POSITIVE_INFINITY };
						waits.push(carries);
						const owner = beats.findLast(one => one.answeredAt !== undefined && one.boundMs === undefined);
						if (owner) owner.boundMs = Number(waitBound);
					}
					let answered = false;
					try {
						const answer = await connection.unsafe(query, values);
						answered = true;
						return answer;
					} finally {
						const answeredAt = performance.now();
						if (beat) beat.answeredAt = answeredAt;
						if (carries) carries.doneAt = answeredAt;
						const wait = carries;
						if (opens && answered && state.armed && wait) {
							reads = reads.then(async () => {
								wait.at = await heartbeatAt(db, ID);
							});
						}
					}
				},
			};
		};
		const storage = await db.open({
			wrap: client =>
				lockingClient(
					{
						options: client.options,
						unsafe: (query, values) => client.unsafe(query, values),
						transaction: callback => client.transaction(callback),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, record),
					},
					timedDb,
					ID,
					state,
				),
			lease: SHORT,
		});
		const file = sessionFile(db, ID);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "one"));
		await storage.drain();
		const before = await heartbeatAt(db, ID);
		// The waits that renewed the row: each one's heartbeat, read after its answer, later than the last renewal.
		const renewals = (): number => {
			let last = before ?? 0;
			let count = 0;
			for (const wait of waits) {
				if (wait.at !== undefined && wait.at > last) {
					count++;
					last = wait.at;
				}
			}
			return count;
		};
		const control = schedulingControl(db, SHORT.heartbeatMs);
		state.armed = true;
		// Three renewals by the beats' waits (EVENT_WAIT_MS at most).
		const renewedThrice = await until(() => renewals() >= 3, EVENT_WAIT_MS, { what: "three renewals" }).then(
			() => true,
			() => false,
		);
		const after = await heartbeatAt(db, ID);
		const ageMs = (await db.leases(ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY;
		state.armed = false;
		await reads;
		const lagMs = await control.stop();
		// The beats judged: each one whose first pass was answered and that has its wait or a later beat, and that no
		// earlier wait was still in flight for when its first pass left (the store waits for no row then). Each one's
		// time as the store counted it (the budget less the bound its wait set, all of it when it sent none), less the
		// row's own lock and the database's time for the first pass.
		const judged = beats.flatMap((beat, index) =>
			beat.answeredAt !== undefined &&
			(beat.boundMs !== undefined || index < beats.length - 1) &&
			!waits.some(wait => wait.sentAt < beat.sentAt && wait.doneAt >= beat.sentAt)
				? [
						{
							storeMs: budgetMs - (beat.boundMs ?? 0) - (beat.answeredAt - beat.lockedAt),
							boundMs: beat.boundMs,
							lockMs: beat.sentAt - beat.lockedAt,
							passMs: beat.answeredAt - beat.sentAt,
						},
					]
				: [],
		);
		const storeMs = Math.max(...judged.map(beat => beat.storeMs));
		const round = (ms: number): number => Math.round(ms * 10) / 10;
		console.log(
			JSON.stringify({
				row: "skipped row",
				lagMs,
				storeMs: round(storeMs),
				renewals: renewals(),
				excused: beats.length - judged.length,
				beats: judged.map(beat => [
					round(beat.storeMs),
					beat.boundMs ?? null,
					round(beat.lockMs),
					round(beat.passMs),
				]),
			}),
		);
		expect({
			beats: state.fired >= 4,
			judged: judged.length >= 3,
			renewed: renewedThrice && (after ?? 0) > (before ?? 0),
			// The bound the row's lock leaves the store, widened by the lag the same run measured (schedulingControl).
			waitInTime: storeMs < budgetMs - state.ms + lagMs,
			// The expiry, widened by the lag the same run measured (schedulingControl).
			insideExpiry: ageMs < SHORT.expiryMs + lagMs,
			lost: storage.sessionClaimLost?.(ID),
		}).toEqual({ beats: true, judged: true, renewed: true, waitInTime: true, insideExpiry: true, lost: false });
		release?.();
		await storage.drain();
	}, 60_000);

	it("renews a row the sweep would delete, so the sweep leaves it: a backdated row locked across the beat", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const state = stalls(HEARTBEAT_SQL, 120);
		const storage = await db.open({ wrap: client => lockingClient(client, db, ID, state), lease: SHORT });
		const file = sessionFile(db, ID);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "one"));
		await storage.drain();
		// Older than the sweep's 24-hour cutoff, and locked across each beat.
		await db.ageLease(ID, 25 * 60 * 60 * 1000);
		state.armed = true;
		// The condition is the renewal itself, not a count of beats: a beat that only skips never renews it,
		// so this wait is what tells the two behaviours apart.
		const renewed = await until(
			async () => ((await db.leases(ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY) < SHORT.expiryMs,
			EVENT_WAIT_MS,
			{ what: "the backdated row to be renewed behind the lock" },
		).then(
			() => true,
			() => false,
		);
		const ageMs = renewed ? ((await db.leases(ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
		state.armed = false;
		const swept = await storage.sweepExpiredLeases();
		expect({
			renewed: ageMs < SHORT.expiryMs,
			stillThere: (await db.leases(ID)).length,
			sweptThis: (swept ?? []).includes(ID),
			lost: storage.sessionClaimLost?.(ID),
		}).toEqual({ renewed: true, stillThere: 1, sweptThis: false, lost: false });
		release?.();
		await storage.drain();
	}, 60_000);
});

describe.skipIf(!URL_ENV)("a beat whose wait for one row times out", () => {
	/** A beat every 500 ms, an expiry of 2 s, so a claim whose validity is not carried forward stalls a write for seconds. */
	const PAIRED = { expiryMs: 2000, heartbeatMs: 500 };

	it("costs that row alone: an uncontended session's write still goes out at once", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const storage = await db.open({ lease: PAIRED });
		const free = sessionFile(db, ID);
		const locked = sessionFile(db, OTHER_ID);
		const releaseFree = await storage.acquireSessionClaim?.(ID, free);
		const releaseLocked = await storage.acquireSessionClaim?.(OTHER_ID, locked);
		await storage.writeText(free, transcript(ID, "free"));
		await storage.writeText(locked, transcript(OTHER_ID, "locked"));
		await storage.drain();
		const freeBefore = await heartbeatAt(db, ID);
		// Held well past the heartbeat's own 500 ms bound, so every beat's wait for this row times out.
		const unlock = await db.lockLeaseRow(OTHER_ID);
		try {
			await until(async () => ((await heartbeatAt(db, ID)) ?? 0) > (freeBefore ?? 0), EVENT_WAIT_MS, {
				what: "the uncontended lease to be refreshed",
			});
			// Two more beats, each of which waits for the locked row and gives up.
			await Bun.sleep(PAIRED.heartbeatMs * 2);
			const started = performance.now();
			await storage.writeText(free, transcript(ID, "while the other row is locked"));
			await storage.drain();
			const elapsed = performance.now() - started;
			expect({
				promptly: elapsed < PAIRED.heartbeatMs,
				landed: (await db.row(free))?.content === transcript(ID, "while the other row is locked"),
				freeLost: storage.sessionClaimLost?.(ID),
				lockedLost: storage.sessionClaimLost?.(OTHER_ID),
			}).toEqual({ promptly: true, landed: true, freeLost: false, lockedLost: false });
		} finally {
			await unlock();
		}
		releaseFree?.();
		releaseLocked?.();
		await storage.drain();
	}, 60_000);

	it("still reports the loss the same beat's first pass found", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const storage = await db.open({ lease: PAIRED });
		const gone = sessionFile(db, ID);
		const locked = sessionFile(db, OTHER_ID);
		const releaseGone = await storage.acquireSessionClaim?.(ID, gone);
		const releaseLocked = await storage.acquireSessionClaim?.(OTHER_ID, locked);
		await storage.writeText(gone, transcript(ID, "gone"));
		await storage.writeText(locked, transcript(OTHER_ID, "locked"));
		await storage.drain();
		const unlock = await db.lockLeaseRow(OTHER_ID);
		try {
			// The first pass of the next beat finds this row gone; the same beat's wait for the locked row times out.
			await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
			await until(() => storage.sessionClaimLost?.(ID) === true, EVENT_WAIT_MS, {
				what: "the deleted lease's claim to be reported lost",
			});
			expect({
				goneLost: storage.sessionClaimLost?.(ID),
				lockedLost: storage.sessionClaimLost?.(OTHER_ID),
			}).toEqual({ goneLost: true, lockedLost: false });
		} finally {
			await unlock();
		}
		releaseGone?.();
		releaseLocked?.();
		await storage.drain();
	}, 60_000);

	it("waits for a row dated past the clock instead of reading it as fresher than the grace", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const state = stalls(HEARTBEAT_SQL, 170);
		const storage = await db.open({ wrap: client => lockingClient(client, db, ID, state), lease: SHORT });
		const file = sessionFile(db, ID);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "future"));
		await storage.drain();
		// Dated well past the database clock, as a backward clock jump leaves it, and locked across each beat so
		// only the waiting pass can reach it. Every other age test in the protocol reads such a row as stale.
		await db.ageLease(ID, -(SHORT.expiryMs * 3));
		expect(((await db.leases(ID))[0]?.ageMs ?? 0) < 0).toBe(true);
		state.armed = true;
		const repaired = await until(
			async () => {
				const ageMs = (await db.leases(ID))[0]?.ageMs ?? Number.NEGATIVE_INFINITY;
				return ageMs >= 0 && ageMs < SHORT.expiryMs;
			},
			EVENT_WAIT_MS,
			{ what: "the future-dated row to be refreshed" },
		).then(
			() => true,
			() => false,
		);
		state.armed = false;
		expect({ repaired, lost: storage.sessionClaimLost?.(ID) }).toEqual({ repaired: true, lost: false });
		release?.();
		await storage.drain();
	}, 60_000);

	it("bounds its wait threshold by what is left of the expiry, not by half an interval alone", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		// Half an interval is 450 ms, but one more beat would leave only 100 ms of a 1 s expiry. A row older
		// than the threshold is waited for now, so the threshold may not exceed that margin.
		const tight = { expiryMs: 1000, heartbeatMs: 900 };
		const seen: string[] = [];
		const record = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
			const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
				async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
					if (HEARTBEAT_SQL.test(query)) seen.push(query);
					return connection.unsafe(query, values);
				},
			});
			return {
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, wrap),
			};
		};
		const storage = await db.open({ wrap: record, lease: tight });
		const file = sessionFile(db, ID);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "tight"));
		await storage.drain();
		// Lock the row so the first pass leaves it and the beat sends the statement that waits for it.
		const unlock = await db.lockLeaseRow(ID);
		try {
			// The row judges the threshold the statement carries, not when it is sent: a loaded host delays the
			// beat, so this waits for the event (EVENT_WAIT_MS), and a store that never sends it still fails here.
			await until(
				() => seen.some(query => / - \d+ *$|heartbeat_at <= /.test(query) && !query.includes("SKIP LOCKED")),
				EVENT_WAIT_MS,
				{ what: "the statement that waits for a row" },
			);
		} finally {
			await unlock();
		}
		const waiting = seen.find(query => query.includes("heartbeat_at <= ") && !query.includes("SKIP LOCKED"));
		const threshold = Number(/heartbeat_at <= .*?- (\d+)/.exec(waiting ?? "")?.[1] ?? Number.NaN);
		expect({
			found: waiting !== undefined,
			withinTheMargin: threshold <= tight.expiryMs - tight.heartbeatMs,
			positive: threshold >= 1,
		}).toEqual({ found: true, withinTheMargin: true, positive: true });
		release?.();
		await storage.drain();
	}, 60_000);
});

describe.skipIf(!URL_ENV)("a beat that waits for several rows", () => {
	/** A beat every 700 ms against a 1.4 s expiry, so one slow beat loses a lease. */
	const PACED = { expiryMs: 1400, heartbeatMs: 700 };
	const LOCKED = 6;

	/**
	 * `client`, which occupies its own pool with `count` queries of `holdMs` once the beat's first pass has
	 * gone by `afterMs`, and records every waiting statement's `lock_timeout` with the time it was sent. The
	 * beat's waits must reserve from the same pool, so this is how a wait comes to queue behind other work.
	 */
	function competingClient(
		base: SqlSessionStorageClient,
		plan: { afterMs: number; holdMs: number; count: number; armed: () => boolean },
		seen: Array<{ at: number; boundMs: number }>,
		passes: number[],
	): SqlSessionStorageClient {
		const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
				if (query.includes("SKIP LOCKED")) {
					passes.push(performance.now());
					if (plan.armed()) {
						const occupy = (): void => {
							for (let index = 0; index < plan.count; index++) {
								void base.unsafe(`SELECT pg_sleep(${plan.holdMs / 1000})`).catch(() => undefined);
							}
						};
						// With no delay the queries are issued before this first pass is even awaited, so they are
						// already queued when the waiting phase reserves: the wait's reservation then waits for
						// one of them, which is the whole point of the clamp.
						if (plan.afterMs <= 0) occupy();
						else setTimeout(occupy, plan.afterMs);
					}
				}
				const waiting = /SET LOCAL lock_timeout = (\d+); UPDATE .*heartbeat_at <= /.exec(query);
				if (waiting) seen.push({ at: performance.now(), boundMs: Number(waiting[1]) });
				return connection.unsafe(query, values);
			},
		});
		return {
			options: base.options,
			unsafe: (query, values) => base.unsafe(query, values),
			transaction: callback => base.transaction(callback),
			end: () => base.end?.() ?? Promise.resolve(),
			...reserveWrapped(base, wrap),
		};
	}

	/** Claim `ids` with a row of content each, and give back their releases. */
	async function claimRows(
		db: LeaseDb,
		storage: Awaited<ReturnType<LeaseDb["open"]>>,
		ids: readonly string[],
	): Promise<Array<(() => void) | null | undefined>> {
		const releases: Array<(() => void) | null | undefined> = [];
		for (const id of ids) {
			const file = sessionFile(db, id);
			releases.push(await storage.acquireSessionClaim?.(id, file));
			await storage.writeText(file, transcript(id, "row"));
		}
		await storage.drain();
		return releases;
	}

	it("DEFENCE A, the after-reserve clamp: a wait queued behind the pool sends a bound inside what is left of the budget", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const paced = { expiryMs: 1100, heartbeatMs: 600 };
		// One locked row only: either scheduler runs one wait here, so the concurrency limit cannot be what
		// saves this case and the clamp is the only defence under test.
		const heldIds = ["01a2a555-9191-7000-8000-000000000500"];
		const freeId = "01a2a555-9191-7000-8000-000000000599";
		const seen: Array<{ at: number; boundMs: number }> = [];
		const passes: number[] = [];
		let armed = false;
		// Two 385 ms queries take the pool just after each first pass, so the beat's one wait queues for a
		// connection. A bound computed before reserve is already spent when the statement finally goes.
		const storage = await db.open({
			lease: paced,
			wrap: base => competingClient(base, { afterMs: 0, holdMs: 385, count: 2, armed: () => armed }, seen, passes),
		});
		const releases = await claimRows(db, storage, [...heldIds, freeId]);
		const unlocks: Array<() => Promise<void>> = [];
		for (const id of heldIds) unlocks.push(await db.lockLeaseRow(id));
		let oldestFree = 0;
		armed = true;
		try {
			const deadline = performance.now() + paced.expiryMs * 4;
			while (performance.now() < deadline) {
				oldestFree = Math.max(oldestFree, (await db.leases(freeId))[0]?.ageMs ?? 0);
				await Bun.sleep(30);
			}
		} finally {
			armed = false;
			for (const unlock of unlocks) await unlock();
		}
		// A stale bound: one sent after the budget it was computed from had already elapsed.
		const budgetMs = Math.floor(paced.heartbeatMs / 2);
		const stale = seen.filter(wait => {
			const pass = passes.filter(at => at <= wait.at).at(-1);
			return pass !== undefined && wait.at - pass > budgetMs && wait.boundMs > 1;
		});
		// The mechanism, not the symptom: no wait went out carrying a bound its budget had already spent. The
		// lease-age symptom is FINDING 1's, so that one case is not sensitive to both defences at once.
		expect({
			sent: seen.length > 0,
			stale: stale.length,
			lost: storage.sessionClaimLost?.(freeId),
		}).toEqual({ sent: true, stale: 0, lost: false });
		expect(oldestFree).toBeLessThan(paced.expiryMs * 2);
		for (const release of releases) release?.();
		await storage.drain();
	}, 120_000);

	it("DEFENCE B, the pool-derived concurrency: a write started while a wait is in flight is not queued behind it", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const paced = { expiryMs: 1200, heartbeatMs: 600 };
		const heldIds = Array.from(
			{ length: 4 },
			(_, index) => `01a2a555-9191-7000-8000-0000000006${String(index).padStart(2, "0")}`,
		);
		const freeId = "01a2a555-9191-7000-8000-000000000699";
		// At most pool - 1 waits run at once, which at the deployed two is one, so a connection is always left
		// for the store's own work. Raise the concurrency and two waits take both connections and a content
		// write queues behind them. The measured separation is wide: 6 ms and 27 ms with one wait in flight,
		// 249 ms and 544 ms with two. The case asserts the in-flight COUNT and the precondition that a wait was
		// running when the write went out, not a latency: it cannot pass in a quiet window where no wait ran.
		let inFlight = 0;
		let peakInFlight = 0;
		let firstWaitAt = 0;
		const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
				const waiting = /SET LOCAL lock_timeout = \d+; UPDATE .*heartbeat_at <= /.test(query);
				if (waiting) {
					if (firstWaitAt === 0) firstWaitAt = performance.now();
					inFlight++;
					peakInFlight = Math.max(peakInFlight, inFlight);
				}
				try {
					return await connection.unsafe(query, values);
				} finally {
					if (waiting) inFlight--;
				}
			},
		});
		const storage = await db.open({
			lease: paced,
			wrap: base => ({
				options: base.options,
				unsafe: (query, values) => base.unsafe(query, values),
				transaction: callback => base.transaction(callback),
				end: () => base.end?.() ?? Promise.resolve(),
				...reserveWrapped(base, wrap),
			}),
		});
		const releases = await claimRows(db, storage, [...heldIds, freeId]);
		const unlocks: Array<() => Promise<void>> = [];
		for (const id of heldIds) unlocks.push(await db.lockLeaseRow(id));
		const freeFile = sessionFile(db, freeId);
		let overlapped = 0;
		try {
			for (let round = 0; round < 6; round++) {
				// The write is anchored 60 ms after a waiting update went out, not 60 ms into the beat: that is
				// what puts it inside an in-flight wait, which is the precondition this case is about.
				firstWaitAt = 0;
				await until(() => firstWaitAt > 0, EVENT_WAIT_MS, { what: "a waiting update to be sent" });
				const since = performance.now() - firstWaitAt;
				if (since < 60) await Bun.sleep(60 - since);
				const wasInFlight = inFlight;
				await storage.writeText(freeFile, transcript(freeId, `write ${round}`));
				await storage.drain();
				if (wasInFlight > 0) overlapped++;
			}
		} finally {
			for (const unlock of unlocks) await unlock();
		}
		// The mechanism, counted rather than timed: at the deployed width exactly one of the beat's waits is
		// ever in flight, so a connection is always left for the store's own work. A latency bar cannot do
		// this job — the budget already bounds a wait, so a write issued inside the waiting phase cannot be
		// delayed past it by construction, the measured 245 ms regression sat under a 300 ms bar, and a correct
		// run was once seen at 130.637 ms against a 120 ms one. The count has no such margin, so no time bound
		// is kept beside it.
		expect({
			overlapped: overlapped > 0,
			oneWaitAtATime: peakInFlight,
			landed: (await db.row(freeFile))?.content === transcript(freeId, "write 5"),
			lost: storage.sessionClaimLost?.(freeId),
		}).toEqual({ overlapped: true, oneWaitAtATime: 1, landed: true, lost: false });
		for (const release of releases) release?.();
		await storage.drain();
	}, 120_000);

	it("the waiting phase is serial at the deployed width: a stuck row holds the whole budget, and the first pass still renews every row it can take", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const paced = { expiryMs: 3000, heartbeatMs: 500 };
		const stuckId = "01a2a555-9191-7000-8000-000000000701";
		const behindId = "01a2a555-9191-7000-8000-000000000702";
		const passes: number[] = [];
		// This is the round-3 case, restored to say what the shipped code does rather than what its design
		// intended. At the deployed pool width one wait runs at a time, so a row whose lock never clears spends
		// the whole of each beat's waiting budget and the rows queued behind it get no wait that beat: the
		// per-row isolation round 3 claimed does not hold here. What does hold, and is the guarantee the
		// budget buys, is that the beat still ends on time and its next first pass refreshes every row that
		// first pass can take. A row that is ALSO locked at every first pass, and so can only be reached by a
		// wait, can age out behind a stuck row at this width; the reachability case above is why that needs a
		// schedule nothing natural produces.
		const storage = await db.open({
			lease: paced,
			wrap: base => {
				const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
						if (query.includes("SKIP LOCKED")) passes.push(performance.now());
						return connection.unsafe(query, values);
					},
				});
				return {
					options: base.options,
					unsafe: (query, values) => base.unsafe(query, values),
					transaction: callback => base.transaction(callback),
					end: () => base.end?.() ?? Promise.resolve(),
					...reserveWrapped(base, wrap),
				};
			},
		});
		// The stuck row is claimed first, so the beat waits for it first and spends its budget there.
		const releaseStuck = await storage.acquireSessionClaim?.(stuckId, sessionFile(db, stuckId));
		const releaseBehind = await storage.acquireSessionClaim?.(behindId, sessionFile(db, behindId));
		await storage.writeText(sessionFile(db, stuckId), transcript(stuckId, "stuck"));
		await storage.writeText(sessionFile(db, behindId), transcript(behindId, "behind"));
		await storage.drain();
		const unlock = await db.lockLeaseRow(stuckId);
		let oldestBehind = 0;
		let oldestStuck = 0;
		const control = schedulingControl(db, paced.heartbeatMs);
		try {
			const deadline = performance.now() + paced.heartbeatMs * 10;
			while (performance.now() < deadline) {
				oldestBehind = Math.max(oldestBehind, (await db.leases(behindId))[0]?.ageMs ?? 0);
				oldestStuck = Math.max(oldestStuck, (await db.leases(stuckId))[0]?.ageMs ?? 0);
				await Bun.sleep(30);
			}
		} finally {
			await unlock();
		}
		const lagMs = await control.stop();
		console.log(JSON.stringify({ row: "serial", lagMs }));
		const gaps = passes.slice(1).map((at, index) => at - (passes[index] ?? at));
		expect({
			beats: passes.length >= 5,
			// The budget is what bounds the damage: the next first pass still arrives inside the expiry, widened by
			// the lag the same run measured (schedulingControl).
			cadenceKept: gaps.every(gap => gap < paced.expiryMs + lagMs),
			// The row the first pass can take is refreshed every beat, however long the stuck row is stuck.
			behindNeverExpired: oldestBehind < paced.expiryMs + lagMs,
			// The stuck row is the one that ages: no wait of this store can reach it while another holds it.
			stuckAged: oldestStuck > paced.heartbeatMs,
			stuckLost: storage.sessionClaimLost?.(stuckId),
			behindLost: storage.sessionClaimLost?.(behindId),
		}).toEqual({
			beats: true,
			cadenceKept: true,
			behindNeverExpired: true,
			stuckAged: true,
			stuckLost: false,
			behindLost: false,
		});
		releaseStuck?.();
		releaseBehind?.();
		await storage.drain();
	}, 120_000);

	it("FINDING 1: an unlocked lease never ages out while siblings are held, at the deployed pool size of two (the fixture's default)", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		// Expiry below two heartbeat intervals: one beat whose waiting phase overruns delays the next first
		// pass past it, so the free lease, which only the first pass renews, ages out.
		const paced = { expiryMs: 1000, heartbeatMs: 600 };
		const heldIds = Array.from(
			{ length: 8 },
			(_, index) => `01a2a555-9191-7000-8000-0000000003${String(index).padStart(2, "0")}`,
		);
		const freeId = "01a2a555-9191-7000-8000-000000000399";
		// Each first pass the store sends: when it went out and when it was answered on the store's reserved
		// connection, and the free row's heartbeat read right after that answer, kept only when no later first pass
		// went out meanwhile: then it is the one that pass wrote. A first pass still in flight at the next tick makes
		// the beat skip that tick, so a database that keeps a first pass an interval or more ages the free row by an
		// interval more for no fault of the store's; the row measures that time on the first pass itself.
		type FirstPass = { sentAt: number; answeredAt: number; at?: number };
		const passes: FirstPass[] = [];
		const reads: Array<Promise<void>> = [];
		let reading = true;
		const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
				if (!query.includes("FOR NO KEY UPDATE SKIP LOCKED")) return connection.unsafe(query, values);
				const pass: FirstPass = { sentAt: performance.now(), answeredAt: Number.POSITIVE_INFINITY };
				passes.push(pass);
				let answered = false;
				try {
					const answer = await connection.unsafe(query, values);
					answered = true;
					return answer;
				} finally {
					pass.answeredAt = performance.now();
					const sent = passes.length;
					if (answered && reading)
						reads.push(
							heartbeatAt(db, freeId).then(at => {
								if (passes.length === sent && at !== undefined) pass.at = at;
							}),
						);
				}
			},
		});
		// The deployed pool size: two connections. The beat's waits must reserve from the same pool the content
		// writes use, so a bound computed before reserve lets a queued wait run past the budget and delay the
		// next first pass, which is the only thing that renews the free lease.
		const storage = await db.open({
			lease: paced,
			wrap: base => ({
				options: base.options,
				unsafe: (query, values) => base.unsafe(query, values),
				transaction: callback => base.transaction(callback),
				end: () => base.end?.() ?? Promise.resolve(),
				...reserveWrapped(base, wrap),
			}),
		});
		const releases: Array<(() => void) | null | undefined> = [];
		try {
			for (const id of [...heldIds, freeId]) {
				const file = sessionFile(db, id);
				releases.push(await storage.acquireSessionClaim?.(id, file));
				await storage.writeText(file, transcript(id, "row"));
			}
			await storage.drain();
			const unlocks: Array<() => Promise<void>> = [];
			for (const id of heldIds) unlocks.push(await db.lockLeaseRow(id));
			let oldestFreeAge = 0;
			// The polls double as this row's lag probe, at a 30 ms grain where the control probes once an interval: how
			// late each 30 ms sleep woke (this process's stalls). Under load (several test runs at once) this process
			// has stalled for up to a second between two of the control's ticks, which then read 1 ms. The age they
			// read is logged beside the judged gaps; the polls' own time is no measure of the first pass's.
			let sleepLateMs = 0;
			let pollMs = 0;
			const control = schedulingControl(db, paced.heartbeatMs);
			// The free row's heartbeat once the siblings are all held, and when it was read: the first renewal judged.
			const armedAt = performance.now();
			const start = { at: await heartbeatAt(db, freeId), readAt: armedAt };
			// The window ends once the row read the heartbeat after a first pass sent at or after its deadline
			// (EVENT_WAIT_MS at most). That the pass renewed the row is checked below, where the gaps are judged.
			const deadline = armedAt + paced.expiryMs * 4;
			try {
				while (
					!passes.some(pass => pass.sentAt >= deadline && pass.at !== undefined) &&
					performance.now() - armedAt < EVENT_WAIT_MS
				) {
					const sentAt = performance.now();
					const [row] = await db.sql(
						`SELECT pg_catalog.txid_current() AS xid, (SELECT ${DB_NOW.postgres} - heartbeat_at ` +
							`FROM ${db.leaseTable} WHERE session_id = @1) AS age`,
						[freeId],
					);
					const answeredAt = performance.now();
					pollMs = Math.max(pollMs, answeredAt - sentAt);
					oldestFreeAge = Math.max(oldestFreeAge, Number(row?.age ?? 0));
					await Bun.sleep(30);
					sleepLateMs = Math.max(sleepLateMs, performance.now() - answeredAt - 30);
				}
			} finally {
				reading = false;
				for (const unlock of unlocks) await unlock();
				await Promise.all(reads);
			}
			const lagMs = Math.max(await control.stop(), Math.ceil(sleepLateMs));
			// Each gap between two renewals, less the database's time for every first pass on its path: each one
			// answered after the earlier renewal was written (or read, for the first) and sent by the time the later one
			// was. That time holds no lock wait of the store's: the first pass takes its rows FOR NO KEY UPDATE SKIP
			// LOCKED, so it waits for no row lock, and its lock_timeout bounds only relation locks, of which this row
			// takes none.
			const gaps: Array<[number, number]> = [];
			let from = { at: start.at, since: start.readAt };
			for (const pass of passes) {
				if (pass.at === undefined || from.at === undefined || pass.at === from.at || pass.answeredAt < start.readAt)
					continue;
				const onPath = passes.filter(other => other.answeredAt >= from.since && other.sentAt <= pass.sentAt);
				const dbMs = onPath.reduce((sum, other) => sum + other.answeredAt - other.sentAt, 0);
				gaps.push([pass.at - from.at, Math.round(dbMs * 10) / 10]);
				from = { at: pass.at, since: pass.sentAt };
			}
			const peakMs = Math.max(...gaps.map(([gap, dbMs]) => gap - dbMs));
			// How long after the deadline the first pass that wrote the last judged renewal went out. At or after it, the
			// judged gaps cover every moment from the arming read to past the deadline. A free row no first pass renews
			// leaves no gap and the arming read as the last renewal, 4,000 ms before the deadline.
			const closedMs = from.since - deadline;
			console.log(
				JSON.stringify({
					row: "finding 1",
					lagMs,
					sleepLateMs: Math.round(sleepLateMs),
					pollMs: Math.round(pollMs),
					oldestFreeAge,
					peakMs: Math.round(peakMs * 10) / 10,
					gaps,
					closedMs: Math.round(closedMs),
				}),
			);
			expect({
				judged: gaps.length > 0,
				closed: closedMs >= 0,
				// The expiry, widened by the lag the same run measured: the control's (schedulingControl) or this row's
				// sleeps', whichever is longer.
				neverExpired: peakMs < paced.expiryMs + lagMs,
				lost: storage.sessionClaimLost?.(freeId),
			}).toEqual({ judged: true, closed: true, neverExpired: true, lost: false });
		} finally {
			for (const release of releases) release?.();
			await storage.drain();
		}
	}, 120_000);

	it("the waiting order gives a starved row its turn: a target behind rows whose locks never clear still renews within its expiry", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		// The older rows are held for the whole test, so each beat's one wait is spent on one of them and times
		// out, and under a deadline-only order
		// a row that times out keeps its low validUntil and so keeps the front: the single slot never reaches
		// the target. The target's own lock clears inside the bound, so a beat that does reach it renews it.
		// One wait per beat (budget 250 ms), and three rows are contended, so a fair order reaches the target at
		// every third beat. A deadline-only order never does: a held row times out, keeps its low validUntil,
		// keeps the front, and the one slot never rotates off it.
		// The expiry is ten beats, so that one database stall does not fail the row. A stall of up to 800 ms (WAL
		// writes of up to 823 ms were measured on the test cluster) can fail the target's turn, which costs a
		// whole rotation (three beats), and hold up the first passes of two beats: eight beats in all, two short
		// of the expiry. So the expiry no longer tells a fair order from one that only reaches the target late;
		// the turns do. A turn is a beat that waited, and the most starved row waits first, so a fair order waits
		// for each contended row at least once in every `contended` turns in a row, stalls or not: a stalled
		// wait still takes its turn, and a beat whose waits a stall cut out takes none.
		const paced = { expiryMs: 5000, heartbeatMs: 500 };
		const olderIds = Array.from(
			{ length: 2 },
			(_, index) => `01a2a555-9191-7000-8000-0000000008${String(index).padStart(2, "0")}`,
		);
		const targetId = "01a2a555-9191-7000-8000-000000000899";
		const contended = olderIds.length + 1;
		/** A beat's wait for a row its first pass left behind, with its lock bound. */
		const waiting = /SET LOCAL lock_timeout = \d+; UPDATE .*heartbeat_at <= /s;
		let armed = false;
		/** The hold of the target that the armed first pass in flight runs under. */
		let holding: object | undefined;
		/** Settles once the last hold's unlock has committed. */
		let released: Promise<void> = Promise.resolve();
		/**
		 * From the first armed pass on, in order: each first pass, and whether its own hold of the target lasted
		 * from before it was sent until it answered; and each wait, whether it was for the target, and whether it
		 * answered (a wait that spends its bound throws).
		 */
		const trace: Array<{ pass: true; locked: boolean } | { pass: false; target: boolean; answered: boolean }> = [];
		let waitsInFlight = 0;
		// Only the target is locked across each first pass (and freed inside the bound); the older rows are held
		// continuously below. So the first pass takes neither, and only a wait can renew either.
		// The target is freed 120 ms after its first pass reached this wrapper, or when that pass answers if that
		// is later: counted from the pass, not from the lock. The beat counts its wait's budget from its own
		// start, and each lock opens a new connection, so a hold counted from the lock ran past the wait's bound
		// whenever that setup was slow (a 143 ms setup left a 103 ms bound against the 120 ms hold). Counted from
		// the pass, a slow setup shortens the hold instead, and the pass, sent only once the lock is taken, still
		// finds the target locked.
		// A pass that answers late frees the target at once, and the next pass can come before that unlock has
		// committed. Each pass therefore waits for the last hold's unlock and takes a hold of its own: no pass
		// goes out while the target's lock is being let go, which would let it find the target free and renew it.
		const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
				if (armed && query.includes("SKIP LOCKED")) {
					const passAt = performance.now();
					await released;
					const unlock = await db.lockLeaseRow(targetId);
					const hold = {};
					holding = hold;
					const unlocked = Promise.withResolvers<void>();
					released = unlocked.promise;
					const pass = { pass: true as const, locked: true };
					trace.push(pass);
					try {
						return await connection.unsafe(query, values);
					} finally {
						pass.locked = holding === hold;
						setTimeout(
							() => {
								holding = undefined;
								void unlock().then(unlocked.resolve, unlocked.resolve);
							},
							Math.max(0, passAt + 120 - performance.now()),
						);
					}
				}
				if (armed && trace.length > 0 && waiting.test(query)) {
					const wait = { pass: false as const, target: query.includes(targetId), answered: false };
					trace.push(wait);
					waitsInFlight++;
					try {
						const answer = await connection.unsafe(query, values);
						wait.answered = true;
						return answer;
					} finally {
						waitsInFlight--;
					}
				}
				return connection.unsafe(query, values);
			},
		});
		const storage = await db.open({
			lease: paced,
			wrap: base => ({
				options: base.options,
				unsafe: (query, values) => base.unsafe(query, values),
				transaction: callback => base.transaction(callback),
				end: () => base.end?.() ?? Promise.resolve(),
				...reserveWrapped(base, wrap),
			}),
		});
		const releases: Array<(() => void) | null | undefined> = [];
		const olderUnlocks: Array<() => Promise<void>> = [];
		try {
			// The older rows are claimed first, so a deadline order puts the target behind them.
			for (const id of olderIds) {
				releases.push(await storage.acquireSessionClaim?.(id, sessionFile(db, id)));
				await storage.writeText(sessionFile(db, id), transcript(id, "older"));
			}
			releases.push(await storage.acquireSessionClaim?.(targetId, sessionFile(db, targetId)));
			await storage.writeText(sessionFile(db, targetId), transcript(targetId, "target"));
			await storage.drain();
			for (const id of olderIds) olderUnlocks.push(await db.lockLeaseRow(id));
			const control = schedulingControl(db, paced.heartbeatMs);
			armed = true;
			// Read after a first pass found the target locked, so no first pass can have renewed it since: a pass
			// already on its way when the row was armed could have.
			await until(() => trace.length > 0, EVENT_WAIT_MS, { what: "a first pass that finds the target locked" });
			const before = (await heartbeatAt(db, targetId)) ?? 0;
			// A deadline-only order never reaches the target, so this waits for the event (EVENT_WAIT_MS); how
			// old the target got before it was renewed is judged below, on the database clock.
			let after = before;
			const renewed = await until(
				async () => {
					after = (await heartbeatAt(db, targetId)) ?? 0;
					return after > before;
				},
				EVENT_WAIT_MS,
				{ what: "the starved target to get its turn" },
			).then(
				() => true,
				() => false,
			);
			armed = false;
			// The renewal can be read before the wait that made it has answered here.
			await until(() => waitsInFlight === 0, EVENT_WAIT_MS, { what: "the beat's waits to answer" });
			const lagMs = await control.stop();
			// The turns up to the target's first answered wait: how many went by in a row with no wait for it.
			let waitAnswered = false;
			let turnsWithoutTarget = 0;
			let mostTurnsWithoutTarget = 0;
			let turn: { waited: boolean; target: boolean } | undefined;
			const turns: string[] = [];
			const endTurn = (): void => {
				if (!turn?.waited) return;
				turns.push(turn.target ? "T" : "o");
				turnsWithoutTarget = turn.target ? 0 : turnsWithoutTarget + 1;
				mostTurnsWithoutTarget = Math.max(mostTurnsWithoutTarget, turnsWithoutTarget);
			};
			for (const entry of trace) {
				if (waitAnswered) break;
				if (entry.pass) {
					endTurn();
					turn = { waited: false, target: false };
					continue;
				}
				if (!turn) continue;
				turn.waited = true;
				if (entry.target) {
					turn.target = true;
					waitAnswered = entry.answered;
				}
			}
			endTurn();
			console.log(
				JSON.stringify({
					row: "starved",
					reachedMs: after - before,
					lagMs,
					turns: turns.join(""),
					passes: trace.filter(entry => entry.pass).length,
				}),
			);
			expect({
				renewed,
				// Only a wait renews the target while every armed first pass runs under its own hold of it, so the
				// renewal came from the wait on the target that answered.
				everyPassLocked: trace.every(entry => !entry.pass || entry.locked),
				renewedByWait: waitAnswered,
				// The order, counted in turns: a fair order waits for the target within `contended` of them.
				targetWithinTurns: mostTurnsWithoutTarget < contended,
				// The age the target reached before its renewal: inside the expiry, widened by the lag the same run
				// measured (schedulingControl).
				insideExpiry: after - before < paced.expiryMs + lagMs,
				lost: storage.sessionClaimLost?.(targetId),
			}).toEqual({
				renewed: true,
				everyPassLocked: true,
				renewedByWait: true,
				targetWithinTurns: true,
				insideExpiry: true,
				lost: false,
			});
		} finally {
			armed = false;
			for (const unlock of olderUnlocks) await unlock();
			await released;
			for (const release of releases) release?.();
			await storage.drain();
		}
	}, 120_000);

	it("the first pass renews a row that is free at the pass-1 instant, while siblings are held continuously, at the deployed pool size of two", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const paced = { expiryMs: 2000, heartbeatMs: 400 };
		const chronicIds = Array.from(
			{ length: 4 },
			(_, index) => `01a2a555-9191-7000-8000-0000000002${String(index).padStart(2, "0")}`,
		);
		const victimId = "01a2a555-9191-7000-8000-000000000299";
		// What this proves, and only this: the victim is NEVER locked, so every first pass's FOR UPDATE SKIP
		// LOCKED can take it, and that alone keeps it fresh while four siblings are held continuously. It says
		// nothing about a row briefly locked AT each first pass, which the first pass cannot take and which
		// only a wait can reach; that case is the waiting queue's, below.
		const storage = await db.open({ lease: paced });
		const releases: Array<(() => void) | null | undefined> = [];
		try {
			for (const id of [...chronicIds, victimId]) {
				const file = sessionFile(db, id);
				releases.push(await storage.acquireSessionClaim?.(id, file));
				await storage.writeText(file, transcript(id, "row"));
			}
			await storage.drain();
			const chronicUnlocks: Array<() => Promise<void>> = [];
			for (const id of chronicIds) chronicUnlocks.push(await db.lockLeaseRow(id));
			let oldestVictimAge = 0;
			const control = schedulingControl(db, paced.heartbeatMs);
			try {
				const deadline = performance.now() + paced.expiryMs * 3;
				while (performance.now() < deadline) {
					oldestVictimAge = Math.max(oldestVictimAge, (await db.leases(victimId))[0]?.ageMs ?? 0);
					await Bun.sleep(40);
				}
			} finally {
				for (const unlock of chronicUnlocks) await unlock();
			}
			const lagMs = await control.stop();
			console.log(JSON.stringify({ row: "first pass", lagMs }));
			// The expiry, widened by the lag the same run measured (schedulingControl).
			expect({
				neverExpired: oldestVictimAge < paced.expiryMs + lagMs,
				lost: storage.sessionClaimLost?.(victimId),
			}).toEqual({ neverExpired: true, lost: false });
		} finally {
			for (const release of releases) release?.();
			await storage.drain();
		}
	}, 120_000);

	it("keeps its cadence, so an unlocked lease of the same store never ages out", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const ids = Array.from(
			{ length: LOCKED },
			(_, index) => `01a2a555-9191-7000-8000-0000000001${String(index).padStart(2, "0")}`,
		);
		const firstPasses: number[] = [];
		let armed = false;
		const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
				if (armed && query.includes("SKIP LOCKED")) firstPasses.push(performance.now());
				return connection.unsafe(query, values);
			},
		});
		const client = (base: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: base.options,
			unsafe: (query, values) => base.unsafe(query, values),
			transaction: callback => base.transaction(callback),
			end: () => base.end?.() ?? Promise.resolve(),
			...reserveWrapped(base, wrap),
		});
		const storage = await db.open({ wrap: client, lease: PACED });
		const releases: Array<(() => void) | null | undefined> = [];
		for (const id of ids) {
			const file = sessionFile(db, id);
			releases.push(await storage.acquireSessionClaim?.(id, file));
			await storage.writeText(file, transcript(id, "locked"));
		}
		const freeFile = sessionFile(db, ID);
		releases.push(await storage.acquireSessionClaim?.(ID, freeFile));
		await storage.writeText(freeFile, transcript(ID, "free"));
		await storage.drain();
		// Every sibling's row stays locked for the whole window, so each wait the beat makes for one runs its
		// bound out. One beat's waits must still not push the next beat past this store's expiry.
		const unlocks: Array<() => Promise<void>> = [];
		for (const id of ids) unlocks.push(await db.lockLeaseRow(id));
		const control = schedulingControl(db, PACED.heartbeatMs);
		armed = true;
		let oldestFree = 0;
		try {
			// Eight intervals, and on a loaded host until four first passes went by (EVENT_WAIT_MS at most), so the
			// row judges a cadence it saw.
			const startedAt = performance.now();
			const elapsed = () => performance.now() - startedAt;
			while (elapsed() < PACED.heartbeatMs * 8 || (firstPasses.length < 4 && elapsed() < EVENT_WAIT_MS)) {
				oldestFree = Math.max(oldestFree, (await db.leases(ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY);
				await Bun.sleep(40);
			}
		} finally {
			armed = false;
			for (const unlock of unlocks) await unlock();
		}
		const lagMs = await control.stop();
		console.log(JSON.stringify({ row: "cadence", lagMs }));
		const gaps = firstPasses.slice(1).map((at, index) => at - (firstPasses[index] ?? at));
		expect({
			beats: firstPasses.length >= 4,
			// The expiry, widened by the lag the same run measured (schedulingControl).
			cadenceKept: gaps.every(gap => gap < PACED.expiryMs + lagMs),
			freeNeverExpired: oldestFree < PACED.expiryMs + lagMs,
			freeLost: storage.sessionClaimLost?.(ID),
		}).toEqual({ beats: true, cadenceKept: true, freeNeverExpired: true, freeLost: false });
		for (const release of releases) release?.();
		await storage.drain();
	}, 90_000);

	it("sends the next first pass on time while a wait still queues for the pool: an unlocked lease never ages out", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		// At a first pass with no hold of the row's in flight, the row takes both connections of the deployed pool: one
		// for 1,250 ms, 10 ms short of the free row's 1,260 ms expiry, and the other for 200 ms longer. The beat's one
		// wait queues for the first of them, and the next tick's first pass queues behind that wait. That first pass,
		// the only renewal of the free row, must go out as soon as the wait is answered. The row judges each such
		// cycle's gap between the two renewals less the time measured on its path: how late the hold gave its
		// connection back, the database's time for the queued first pass, and its time for the wait's statements
		// beyond the lock bound the wait set. That bound is the beat's to choose: the budget is spent before the wait
		// has a connection, so it is 1 ms, and a lock wait the beat allows past that stays in the gap. On an idle host
		// that leaves about 1,250 ms. A beat that waited for the queued wait would send the first pass on the tick
		// after, about 1,396 ms. A beat 20 ms slower before each statement's send leaves about 1,290 ms: two of its
		// statements, the wait and the first pass, lie between the two renewals. Both are past the expiry.
		const paced = { expiryMs: 1260, heartbeatMs: 700 };
		const holdMs = paced.expiryMs - 10;
		const heldIds = ["01a2a555-9191-7000-8000-000000000800"];
		const freeId = "01a2a555-9191-7000-8000-000000000899";
		let pool: SqlSessionStorageClient | undefined;
		let armed = false;
		let holding = 0;
		// Each held cycle: the free row's heartbeat as its opening first pass wrote it (`from`) and as the first pass
		// that queued behind its wait wrote it (`to`), and the time measured between the two. For the wait's
		// statements: the lock bound the wait set, the database's time for them all, and the part of it judged as the
		// database's, all but the lock wait that bound allows.
		type HeldCycle = {
			from?: number;
			to?: number;
			holdLateMs: number;
			lockBoundMs?: number;
			waitAllMs: number;
			waitMs: number;
			passMs: number;
			waitSent: boolean;
			passSent: boolean;
		};
		const cycles: HeldCycle[] = [];
		// When the latest first pass went out, how many have gone out, and the waits that went out an interval or more
		// after the latest: each of those was still queued for the pool when the next tick came.
		let lastPassAt = 0;
		let passesSent = 0;
		let queuedWaits = 0;
		const holds: Array<Promise<void>> = [];
		const reads: Array<Promise<void>> = [];
		// A reservation, as each statement of the beat takes one, so that the wait queues behind it in order. The
		// first hold of a cycle keeps how much longer than asked it kept its connection: the wait and then the first
		// pass take that connection, so a server or a process running late there delays the renewal for no fault of
		// the beat's.
		const hold = async (ms: number, cycle?: HeldCycle): Promise<void> => {
			const connection = await pool?.reserve?.();
			if (!connection) throw new Error("the store's client has no reserve()");
			const grantedAt = performance.now();
			try {
				await connection.unsafe(`SELECT pg_sleep(${ms / 1000})`);
			} finally {
				connection.release();
			}
			if (cycle) cycle.holdLateMs = performance.now() - grantedAt - ms;
		};
		// The free row's heartbeat, read right after a first pass answered, kept only when no later first pass went out
		// meanwhile: then it is the one that pass wrote.
		const readHeartbeat = (cycle: HeldCycle, end: "from" | "to"): void => {
			const sent = passesSent;
			reads.push(
				heartbeatAt(db, freeId).then(at => {
					if (passesSent === sent && at !== undefined) cycle[end] = at;
				}),
			);
		};
		const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
			// The cycle whose wait this connection carries: each of its statements lies between the cycle's renewals.
			let carries: HeldCycle | undefined;
			return {
				async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
					const pass = query.includes("SKIP LOCKED");
					const latest = cycles.at(-1);
					let opens: HeldCycle | undefined;
					let closes: HeldCycle | undefined;
					if (pass) {
						lastPassAt = performance.now();
						passesSent++;
					}
					if (pass && latest?.waitSent && !latest.passSent) {
						// The first pass after the cycle's wait closes the cycle, however late: one that found both holds
						// done would otherwise open the next cycle and leave this one, the late one, unjudged.
						latest.passSent = true;
						closes = latest;
					} else if (armed && holding === 0 && pass) {
						// Both reserved before this first pass answers, so before its wait: the first takes the free
						// connection at once, the second takes this pass's connection when the pass gives it back.
						opens = { holdLateMs: 0, waitAllMs: 0, waitMs: 0, passMs: 0, waitSent: false, passSent: false };
						cycles.push(opens);
						holding = 2;
						holds.push(hold(holdMs, opens).finally(() => holding--));
						holds.push(hold(holdMs + 200).finally(() => holding--));
					}
					// The wait's statement, and the lock bound it sets for its update's lock wait.
					const waitBound = /SET LOCAL lock_timeout = (\d+); UPDATE .*heartbeat_at <= /.exec(query)?.[1];
					const waiting = waitBound !== undefined;
					if (armed && waiting && performance.now() - lastPassAt >= paced.heartbeatMs) queuedWaits++;
					if (waiting && latest && !latest.waitSent) {
						latest.waitSent = true;
						latest.lockBoundMs = Number(waitBound);
						carries = latest;
					}
					const sentAt = performance.now();
					let answered = false;
					try {
						const answer = await connection.unsafe(query, values);
						answered = true;
						return answer;
					} finally {
						const ms = performance.now() - sentAt;
						if (carries) {
							carries.waitAllMs += ms;
							// The wait's lock wait, up to the bound it set, is the beat's: it stays in the gap.
							carries.waitMs += waiting ? Math.max(0, ms - Number(waitBound)) : ms;
						}
						if (closes) closes.passMs = ms;
						if (answered && armed && opens) readHeartbeat(opens, "from");
						if (answered && armed && closes) readHeartbeat(closes, "to");
					}
				},
			};
		};
		const storage = await db.open({
			lease: paced,
			wrap: base => {
				pool = base;
				return {
					options: base.options,
					unsafe: (query, values) => base.unsafe(query, values),
					transaction: callback => base.transaction(callback),
					end: () => base.end?.() ?? Promise.resolve(),
					...reserveWrapped(base, wrap),
				};
			},
		});
		const releases = await claimRows(db, storage, [...heldIds, freeId]);
		const unlocks: Array<() => Promise<void>> = [];
		for (const id of heldIds) unlocks.push(await db.lockLeaseRow(id));
		const judged = (): Array<Required<HeldCycle>> =>
			cycles.filter((cycle): cycle is Required<HeldCycle> => cycle.from !== undefined && cycle.to !== undefined);
		// How late each 30 ms sleep of this row woke: this process's stalls, at a finer grain than the control's.
		let sleepLateMs = 0;
		const control = schedulingControl(db, paced.heartbeatMs);
		armed = true;
		try {
			// Real time: the free row's age is the database clock's, and the pool is held by server sleeps, which no
			// fake timer moves. Three held cycles whose renewals the row read (EVENT_WAIT_MS at most).
			const startedAt = performance.now();
			while (judged().length < 3 && performance.now() - startedAt < EVENT_WAIT_MS) {
				const sleptAt = performance.now();
				await Bun.sleep(30);
				sleepLateMs = Math.max(sleepLateMs, performance.now() - sleptAt - 30);
			}
		} finally {
			armed = false;
			for (const unlock of unlocks) await unlock();
			await Promise.all(holds);
			await Promise.all(reads);
		}
		const lagMs = Math.max(await control.stop(), Math.ceil(sleepLateMs));
		const done = judged();
		const round = (ms: number): number => Math.round(ms * 10) / 10;
		// Each cycle's gap between its renewals, less its hold's overrun and the database's time for the wait's
		// statements (beyond the wait's lock bound) and for the queued first pass.
		const heldMs = Math.max(
			...done.map(cycle => cycle.to - cycle.from - cycle.holdLateMs - cycle.waitMs - cycle.passMs),
		);
		console.log(
			JSON.stringify({
				row: "next first pass",
				lagMs,
				heldMs: round(heldMs),
				cycles: done.map(cycle => [
					cycle.to - cycle.from,
					round(cycle.holdLateMs),
					round(cycle.waitMs),
					round(cycle.passMs),
					cycle.lockBoundMs,
					round(cycle.waitAllMs),
				]),
				queuedWaits,
			}),
		);
		expect({
			cycles: done.length >= 3,
			// Each judged cycle's queued first pass renewed the free row: one that did not leaves `to` at `from`.
			renewed: done.every(cycle => cycle.to > cycle.from),
			waitsQueued: queuedWaits >= 3,
			// The expiry, widened by the lag the same run measured (schedulingControl and this row's sleeps).
			freeNeverExpired: heldMs < paced.expiryMs + lagMs,
			freeLost: storage.sessionClaimLost?.(freeId),
		}).toEqual({ cycles: true, renewed: true, waitsQueued: true, freeNeverExpired: true, freeLost: false });
		for (const release of releases) release?.();
		await storage.drain();
	}, 120_000);

	it("waits for no row with a pool of one: a content write never queues behind a wait", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		// A beat every 1,200 ms, so a wait would hold the one connection for its whole 500 ms bound.
		const paced = { expiryMs: 3600, heartbeatMs: 1200 };
		const heldId = "01a2a555-9191-7000-8000-000000000900";
		const writerId = "01a2a555-9191-7000-8000-000000000999";
		const seen: Array<{ at: number; boundMs: number }> = [];
		const passes: number[] = [];
		const storage = await db.open({
			lease: paced,
			poolMax: 1,
			wrap: base => competingClient(base, { afterMs: 0, holdMs: 0, count: 0, armed: () => false }, seen, passes),
		});
		const releases = await claimRows(db, storage, [heldId, writerId]);
		const unlock = await db.lockLeaseRow(heldId);
		const passesAtLock = passes.length;
		let writes = 0;
		try {
			// Real time, as above: the writes and the beats meet at the one connection, on the server's lock. Four
			// intervals, and on a loaded host until three first passes went by with the row locked (EVENT_WAIT_MS
			// at most), so each of those beats had the stale held row to wait for.
			const startedAt = performance.now();
			const elapsed = () => performance.now() - startedAt;
			while (elapsed() < paced.heartbeatMs * 4 || (passes.length - passesAtLock < 3 && elapsed() < EVENT_WAIT_MS)) {
				await storage.writeText(sessionFile(db, writerId), transcript(writerId, `write ${writes}`));
				writes++;
				await Bun.sleep(50);
			}
		} finally {
			await unlock();
		}
		// The mechanism, counted rather than timed: with no wait sent, no write can queue behind one. A latency
		// bar beside the count only measured the host: it failed on a loaded one with no wait sent.
		expect({
			beats: passes.length - passesAtLock >= 3,
			wrote: writes > 0,
			waits: seen.length,
			heldLost: storage.sessionClaimLost?.(heldId),
		}).toEqual({ beats: true, wrote: true, waits: 0, heldLost: false });
		for (const release of releases) release?.();
		await storage.drain();
	}, 60_000);
});

describe.skipIf(!URL_ENV)("a lease id no plain literal may hold", () => {
	it("is refreshed beside a canonical one in the beat's one message, and sets no bound of its own", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const state = stalls(HEARTBEAT_SQL, STALL_MS);
		const storage = await db.open({ wrap: client => stallingClient(client, state), lease: SHORT });
		const canonical = sessionFile(db, ID);
		const quoted = path.join(db.dir.path(), "sessions", "quoted.jsonl");
		const releaseCanonical = await storage.acquireSessionClaim?.(ID, canonical);
		const releaseQuoted = await storage.acquireSessionClaim?.(QUOTED_ID, quoted);
		await storage.writeText(canonical, transcript(ID, "canonical"));
		await storage.drain();
		const canonicalBefore = await heartbeatAt(db, ID);
		const quotedBefore = await heartbeatAt(db, QUOTED_ID);
		state.armed = true;
		await until(
			async () => {
				const now = await heartbeatAt(db, QUOTED_ID);
				return now !== undefined && quotedBefore !== undefined && now > quotedBefore;
			},
			EVENT_WAIT_MS,
			{ what: "the mixed batch to be refreshed while the loop stalls" },
		);
		state.armed = false;
		expect({
			fired: state.fired > 0,
			idleEnds: state.idleEnds,
			canonicalAdvanced: ((await heartbeatAt(db, ID)) ?? 0) > (canonicalBefore ?? 0),
			lost: storage.sessionClaimLost?.(QUOTED_ID),
		}).toEqual({ fired: true, idleEnds: 0, canonicalAdvanced: true, lost: false });
		releaseCanonical?.();
		releaseQuoted?.();
		await storage.drain();
	}, 60_000);

	it("is refreshed in one message, so a thread late after the update's answer leaves the server nothing to end", async () => {
		// The write opening's idle-in-transaction cap is 200 ms at these timings (`postgresWriteIdleCapMs`), and the
		// thread gets no CPU for 900 ms after each heartbeat update answers. A beat that bound this id's values in
		// statements of their own sent its read after that, and the server ended its transaction (SQLSTATE 25P03)
		// on its first try and on its one try again, so the row was not renewed. One message leaves no such moment.
		const capped = { expiryMs: 8200, heartbeatMs: 4000 };
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const state = stalls(HEARTBEAT_SQL, 900);
		const storage = await db.open({ wrap: client => stallingClient(client, state), lease: capped });
		const quoted = path.join(db.dir.path(), "sessions", "quoted-capped.jsonl");
		const release = await storage.acquireSessionClaim?.(QUOTED_ID, quoted);
		try {
			await storage.writeText(quoted, transcript(QUOTED_ID, "quoted"));
			await storage.drain();
			state.armed = true;
			await until(() => state.fired >= 2, capped.heartbeatMs * 4, { what: "two late beats" });
			state.armed = false;
			const ageMs = (await db.leases(QUOTED_ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY;
			expect({
				idleEnds: state.idleEnds,
				renewed: ageMs < capped.heartbeatMs,
				lost: storage.sessionClaimLost?.(QUOTED_ID),
			}).toEqual({ idleEnds: 0, renewed: true, lost: false });
		} finally {
			state.armed = false;
			release?.();
			await storage.drain();
		}
	}, 60_000);
});

/**
 * The idle bound each class of the store's PostgreSQL transactions gets from the server's default, at the default
 * lease timings. The deployed server's default was read on 2026-12-29: `idle_in_transaction_session_timeout` is
 * 300000 ms from its configuration file, with no database or role override, behind a pooler that refuses startup
 * options. A write's opening sets the least of that default and its lease-based cap (expiry less two intervals,
 * 10 s here); a beat sends its whole transaction in one message, `COMMIT` included, so no bound can end it idle.
 */
describe.skipIf(!URL_ENV)("the idle bound each class of transaction gets from the server's default", () => {
	const WRITE_BEGIN = /^BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE/;
	for (const { serverDefault, write } of [
		{ serverDefault: "5min", write: "10s" },
		{ serverDefault: "700ms", write: "700ms" },
	]) {
		it(`under a database default of ${serverDefault}: a write's opening gets ${write}, a beat has no idle moment`, async () => {
			await using server = await cliDatabase("postgres", URL_ENV ?? "");
			const name = new URL(server.dsn).pathname.slice(1);
			if (!/^omp_cli_\w+$/.test(name)) throw new Error(`UNKNOWN: not the fixture's own database: ${name}`);
			await server.sql.unsafe(`ALTER DATABASE ${name} SET idle_in_transaction_session_timeout = '${serverDefault}'`);
			await using db = await openLeaseDb("postgres", server.dsn);
			let armed = false;
			/** `SHOW idle_in_transaction_session_timeout` right after each write's first round trip that left it open. */
			const writes: string[] = [];
			/** Each beat's first message. */
			const beats: string[] = [];
			const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
				async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
					const answer = await connection.unsafe(query, values);
					if (armed && query.includes("SKIP LOCKED")) beats.push(query);
					else if (armed && WRITE_BEGIN.test(query) && !query.trimEnd().endsWith("COMMIT")) {
						const [shown] = (await connection.unsafe(
							"SHOW idle_in_transaction_session_timeout",
						)) as unknown as Array<Record<string, unknown>>;
						writes.push(String(shown?.idle_in_transaction_session_timeout));
					}
					return answer;
				},
			});
			const storage = await db.open({
				wrap: base => ({
					options: base.options,
					unsafe: (query, values) => base.unsafe(query, values),
					transaction: callback => base.transaction(callback),
					end: () => base.end?.() ?? Promise.resolve(),
					...reserveWrapped(base, wrap),
				}),
			});
			const file = sessionFile(db, ID);
			const release = await storage.acquireSessionClaim?.(ID, file);
			try {
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				armed = true;
				await storage.writeText(file, transcript(ID, "after"));
				await storage.drain();
				await until(() => beats.length > 0, 25_000, { what: "a beat at the default timings" });
				armed = false;
				console.log(JSON.stringify({ case: "idle bounds", serverDefault, writes, beats: beats.length }));
				expect({
					writesSeen: writes.length > 0,
					writes: [...new Set(writes)],
					beatInOneMessage: beats.every(query => WRITE_BEGIN.test(query) && query.trimEnd().endsWith("COMMIT")),
				}).toEqual({ writesSeen: true, writes: [write], beatInOneMessage: true });
			} finally {
				armed = false;
				release?.();
				await storage.drain();
			}
		}, 60_000);
	}
});
