/**
 * The lease heartbeat of a process whose one JavaScript thread is starved while the database answers at once.
 *
 * On 2026-12-28 an omp process with about twenty sessions on the SQL store got about a quarter of a CPU for
 * four hours. Its transactions then sat between their statements for seconds, waiting on that thread, and a
 * session's own content write held its lease row `FOR SHARE` (the write's fence) until its `COMMIT`. A beat's
 * first pass skipped such a row, and its second pass waited for the row's lock. That wait used to give up after a
 * fixed 500 ms, long before the beat's budget of half an interval or the lease's expiry ran out, so the row went
 * unrenewed and, once its validity lapsed, the session's next write waited for a later beat.
 *
 * The first two cases hold the row in a transaction that only this process's thread can end, then block the
 * thread once the beat waits for the row: the row stays locked past 500 ms, well inside the beat's budget, and
 * nothing on the database side is slow. The second ends that transaction with a takeover, which must still be
 * reported. The last keeps a beat's waits fair when several rows are held. That transaction is a client of the
 * case's own that holds the row `FOR UPDATE`, as a claim, a confirm or a release in flight does, so the beat waits
 * for it on the server: these cases are about that wait's bound. On PostgreSQL a write's fence now reads its row
 * `FOR KEY SHARE`, which the beat's first pass renews; that is the subject of
 * sql-session-lease-heartbeat-own-write.test.ts.
 *
 * PostgreSQL, MySQL and MariaDB, as `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL` name them. MySQL's
 * and MariaDB's beat has no such bound: their update waits for InnoDB's own lock wait timeout.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import {
	DB_NOW,
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	reserveWrapped,
	transcript,
	until,
} from "./sql-session-lease-fixture";

const ID = "01a2a555-4043-7000-8000-000000000001";
/**
 * A beat every 4 s against a 9 s expiry: a beat's waits share 2 s, a row is waited for once it is 2 s old, and a
 * claim stays valid for 5 s after the beat that last renewed it was sent.
 */
const LEASE = { expiryMs: 9000, heartbeatMs: 4000 };
const BUDGET_MS = LEASE.heartbeatMs / 2;
const VALIDITY_MS = LEASE.expiryMs - LEASE.heartbeatMs;
/** How long the thread is blocked once the beat waits for the row: past the old fixed 500 ms, inside the budget. */
const STARVE_MS = 900;
/** The holder token of another process's takeover. */
const TAKER = "f".repeat(32);

/** Block the event loop, as a starved thread does to everything that waits for it. */
function block(ms: number): void {
	const end = performance.now() + ms;
	while (performance.now() < end) {}
}

function sqlstate(err: unknown): string {
	if (typeof err !== "object" || err === null) return "error";
	if ("errno" in err && typeof err.errno === "string") return err.errno;
	if ("code" in err && typeof err.code === "string") return err.code;
	return "error";
}

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", `2026-12-28T00-00-00-000Z_${id}.jsonl`);
}

/** A connection of the case's own that takes a lease row's lock at once when asked. */
interface RowLocker extends AsyncDisposable {
	/**
	 * Lock `id`'s lease row `FOR UPDATE` in a transaction of this connection, and give back what ends it: it runs
	 * `beforeCommit` in that transaction (another process's takeover), then commits.
	 */
	lock(
		id: string,
		beforeCommit?: (transaction: SqlSessionStorageTransaction) => Promise<unknown>,
	): Promise<() => Promise<void>>;
}

/**
 * A {@link RowLocker} connected before the case starts. The fixture's `lockLeaseRow` opens a connection per lock,
 * which a beat would pay for out of its own budget when the lock is taken inside it, as these cases take it.
 */
async function rowLocker(db: LeaseDb): Promise<RowLocker> {
	const client = new SQL(db.dsn, { max: 1 });
	await client.unsafe("SELECT 1");
	const open = new Set<() => Promise<void>>();
	return {
		async lock(id, beforeCommit) {
			const locked = Promise.withResolvers<void>();
			const go = Promise.withResolvers<void>();
			const done = client.begin(async transaction => {
				await transaction.unsafe(`SELECT holder FROM ${db.leaseTable} WHERE session_id = '${id}' FOR UPDATE`);
				locked.resolve();
				await go.promise;
				await beforeCommit?.(transaction);
			});
			done.catch((err: unknown) => locked.reject(err));
			await locked.promise;
			const release = async (): Promise<void> => {
				open.delete(release);
				go.resolve();
				await done;
			};
			open.add(release);
			return release;
		},
		async [Symbol.asyncDispose]() {
			for (const release of open) await release().catch(() => undefined);
			await client.end();
		},
	};
}

/** One beat this file starved, as the starving client saw it. */
interface StarvedBeat {
	/** When the beat's first statement left. */
	passAt: number;
	/** When the statement that waits for the row left: PostgreSQL's second pass, MySQL's and MariaDB's update. */
	waitSentAt?: number;
	/** How long the thread was blocked. */
	starvedMs?: number;
	/** When the thread let the row go. */
	releasedAt?: number;
	/** When the waiting statement answered. */
	doneAt?: number;
	/** `renewed` or `not renewed` (PostgreSQL), `answered` (MySQL), the SQLSTATE it failed with, or `never sent`. */
	outcome?: string;
}

interface Starving {
	armed: boolean;
	beats: StarvedBeat[];
	/** When each of the beat's first statements answered, starved or not. */
	passes: number[];
	/** Take the row in a transaction this process must end; the answer ends it. */
	hold: () => Promise<() => Promise<void>>;
	/** Every statement the store sent on a connection of its own: what it was, when it left, answered or failed. */
	trace: Array<{ tag: string; sent: number; done?: number; error?: string }>;
}

/** A short name for `query`, for the trace. */
function tagOf(query: string): string {
	if (query.includes("SKIP LOCKED")) return "first pass";
	if (/UPDATE .*heartbeat_at <= /.test(query)) return "second pass";
	if (query.includes("FOR KEY SHARE")) return "lease check";
	return query.replace(/\s+/g, " ").slice(0, 60);
}

/**
 * `base`, which starves the next beat once `state.armed`: just before that beat's first statement leaves it takes
 * the row with `state.hold()`, and once the statement that waits for the row has left it blocks the thread for
 * {@link STARVE_MS} and only then lets the row go, as a transaction of this process whose `COMMIT` a starved thread
 * sends late: a claim, a confirm or a release, or on MySQL and MariaDB a session's own write.
 */
function starvingClient(base: SqlSessionStorageClient, db: LeaseDb, state: Starving): SqlSessionStorageClient {
	const postgres = db.adapter === "postgres";
	let current: { beat: StarvedBeat; letGo: () => void } | undefined;
	const starve = async (
		connection: SqlSessionStorageTransaction,
		query: string,
		values: unknown[] | undefined,
		held: { beat: StarvedBeat; letGo: () => void },
	): Promise<SqlSessionStorageResult> => {
		const { beat, letGo } = held;
		beat.waitSentAt = performance.now();
		const pending = connection.unsafe(query, values);
		setTimeout(() => {
			const started = performance.now();
			block(STARVE_MS);
			beat.starvedMs = performance.now() - started;
			letGo();
		}, 50);
		try {
			const answer = await pending;
			beat.doneAt = performance.now();
			if (!postgres) beat.outcome = "answered";
			else {
				// One result per statement of the one-shot: the opening's, the bound's, the update's, then COMMIT's.
				const update = (answer as unknown as unknown[][]).at(-2) ?? [];
				beat.outcome = update.length > 0 ? "renewed" : "not renewed";
			}
			return answer;
		} catch (err) {
			beat.doneAt = performance.now();
			beat.outcome = sqlstate(err);
			throw err;
		}
	};
	const traced = async (
		query: string,
		send: () => Promise<SqlSessionStorageResult>,
	): Promise<SqlSessionStorageResult> => {
		const entry: Starving["trace"][number] = { tag: tagOf(query), sent: performance.now() };
		state.trace.push(entry);
		try {
			return await send();
		} catch (err) {
			entry.error = sqlstate(err);
			throw err;
		} finally {
			entry.done = performance.now();
		}
	};
	const unstarved = async (
		connection: SqlSessionStorageTransaction,
		query: string,
		values: unknown[] | undefined,
	): Promise<SqlSessionStorageResult> => {
		const first = postgres
			? query.includes("SKIP LOCKED")
			: /^UPDATE \S+ SET heartbeat_at = /.test(query) && !query.includes("heartbeat_at <=");
		if (first && state.armed) {
			state.armed = false;
			const beat: StarvedBeat = { passAt: performance.now() };
			state.beats.push(beat);
			const release = await state.hold();
			let released = false;
			const letGo = (): void => {
				if (released) return;
				released = true;
				beat.releasedAt = performance.now();
				void release();
			};
			// A beat that never sends its waiting statement must not keep the row for good.
			setTimeout(() => {
				if (beat.waitSentAt !== undefined) return;
				beat.outcome = "never sent";
				letGo();
			}, BUDGET_MS + 1000);
			current = { beat, letGo };
			if (!postgres) {
				const answer = await starve(connection, query, values, current);
				state.passes.push(performance.now());
				return answer;
			}
		}
		const waiting = postgres && /SET LOCAL lock_timeout = \d+; UPDATE .*heartbeat_at <= /.test(query);
		if (waiting && current && current.beat.waitSentAt === undefined)
			return starve(connection, query, values, current);
		const answer = await connection.unsafe(query, values);
		if (first) state.passes.push(performance.now());
		return answer;
	};
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query: string, values?: unknown[]): Promise<SqlSessionStorageResult> =>
			traced(query, () => unstarved(connection, query, values)),
	});
	const direct = wrap(base);
	return {
		options: base.options,
		unsafe: (query, values) => direct.unsafe(query, values),
		transaction: callback => base.transaction(callback),
		end: () => base.end?.() ?? Promise.resolve(),
		...reserveWrapped(base, wrap),
	};
}

/**
 * Claim {@link ID}, let one beat renew it, then starve the beat after that with `hold`, and answer what the starved
 * beat did: the beat, the row's age read right after it, and when the renewal before it answered (no earlier than
 * that renewal was sent, so its validity ends before then plus {@link VALIDITY_MS}). Arming just after a beat puts
 * the starved beat a whole interval after that renewal, so the case can write once that validity is over and
 * still before the beat after the starved one.
 */
async function starveOneBeat(
	db: LeaseDb,
	hold: Starving["hold"],
): Promise<{
	storage: SqlSessionStorage;
	beat: StarvedBeat;
	ageAfterMs: number;
	renewedBefore: number;
	trace: Starving["trace"];
}> {
	const state: Starving = { armed: false, beats: [], passes: [], hold, trace: [] };
	const storage = await db.open({ lease: LEASE, wrap: base => starvingClient(base, db, state) });
	const file = sessionFile(db, ID);
	await storage.acquireSessionClaim?.(ID, file);
	const claimedAt = performance.now();
	await storage.writeText(file, transcript(ID, "before the starved beat"));
	await storage.drain();
	const before = state.passes.length;
	await until(() => state.passes.length > before, LEASE.heartbeatMs * 2, { what: "a beat before the starved one" });
	state.armed = true;
	await until(
		() => state.beats[0]?.doneAt !== undefined || state.beats[0]?.outcome === "never sent",
		LEASE.heartbeatMs * 3,
		{ what: "a starved beat" },
	);
	const beat = state.beats[0] as StarvedBeat;
	const ageAfterMs = (await db.leases(ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY;
	const renewedBefore = Math.max(claimedAt, ...state.passes.filter(at => at < beat.passAt));
	return { storage, beat, ageAfterMs, renewedBefore, trace: state.trace };
}

/** `beat`'s times relative to its first pass, for the case's log line. */
function relative(beat: StarvedBeat): Record<string, number | string | undefined> {
	const at = (time: number | undefined): number | undefined =>
		time === undefined ? undefined : Math.round(time - beat.passAt);
	return {
		waitSent: at(beat.waitSentAt),
		released: at(beat.releasedAt),
		done: at(beat.doneAt),
		starvedMs: beat.starvedMs === undefined ? undefined : Math.round(beat.starvedMs),
		outcome: beat.outcome,
	};
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`the lease heartbeat of a process whose thread is starved (${adapter})`, () => {
		it("renews a row its own starved transaction holds past 500 ms, so the session's next write goes out at once", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			await using locker = await rowLocker(db);
			const { storage, beat, ageAfterMs, renewedBefore, trace } = await starveOneBeat(db, () => locker.lock(ID));
			const sinceBeatMs = performance.now() - beat.passAt;
			// Past the validity the last renewal before the beat gave, so a claim the starved beat did not renew has
			// lapsed by then, and before the next beat, which would renew it anyway.
			const writeAt = Math.max(renewedBefore + VALIDITY_MS + 300, (beat.doneAt ?? 0) + 50);
			await Bun.sleep(Math.max(0, writeAt - performance.now()));
			const ageAtWriteMs = (await db.leases(ID))[0]?.ageMs;
			const started = performance.now();
			await storage.writeText(sessionFile(db, ID), transcript(ID, "after the starved beat"));
			await storage.drain();
			const writeMs = performance.now() - started;
			const at = (time: number | undefined): number | undefined =>
				time === undefined ? undefined : Math.round(time - beat.passAt);
			console.log(
				JSON.stringify({
					case: "starved own write",
					adapter,
					...relative(beat),
					renewedBefore: at(renewedBefore),
					ageAfterMs: Math.round(ageAfterMs),
					sinceBeatMs: Math.round(sinceBeatMs),
					ageAtWriteMs: ageAtWriteMs === undefined ? undefined : Math.round(ageAtWriteMs),
					writeAt: at(writeAt),
					writeMs: Math.round(writeMs),
					// A slow write's cause, which one log line without it could not show: every statement since the
					// renewal before the starved beat.
					trace:
						writeMs >= 1000
							? trace
									.filter(entry => entry.sent >= renewedBefore - 1000)
									.map(entry => [entry.tag, at(entry.sent), at(entry.done), entry.error ?? ""])
							: undefined,
				}),
			);
			expect({
				// The scenario this case is about, so a pass cannot come from a schedule that never starved the beat.
				starved: (beat.starvedMs ?? 0) >= STARVE_MS,
				heldPastTheOldBound: (beat.releasedAt ?? 0) - (beat.waitSentAt ?? Number.POSITIVE_INFINITY) > 500,
				beforeTheNextBeat: writeAt < beat.passAt + LEASE.heartbeatMs - 300,
				outcome: beat.outcome,
				renewedByThatBeat: ageAfterMs < sinceBeatMs,
				writePrompt: writeMs < 1000,
				lost: storage.sessionClaimLost?.(ID),
			}).toEqual({
				starved: true,
				heldPastTheOldBound: true,
				beforeTheNextBeat: true,
				outcome: adapter === "postgres" ? "renewed" : "answered",
				renewedByThatBeat: true,
				writePrompt: true,
				lost: false,
			});
		}, 60_000);

		it("CONTROL: reports the lease lost when the transaction its starved beat waits behind takes it over", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			await using locker = await rowLocker(db);
			const takeOver = async (transaction: SqlSessionStorageTransaction): Promise<unknown> =>
				transaction.unsafe(
					`UPDATE ${db.leaseTable} SET holder = '${TAKER}', heartbeat_at = ${DB_NOW[adapter]} WHERE session_id = '${ID}'`,
				);
			const { storage, beat } = await starveOneBeat(db, () => locker.lock(ID, takeOver));
			const reported = await until(() => storage.sessionClaimLost?.(ID) === true, LEASE.heartbeatMs * 3, {
				what: "the claim to be reported lost",
			}).then(
				() => true,
				() => false,
			);
			console.log(JSON.stringify({ case: "takeover", adapter, ...relative(beat), reported }));
			expect({
				starved: (beat.starvedMs ?? 0) >= STARVE_MS,
				renewed: beat.outcome === "renewed",
				reported,
				holder: (await db.leases(ID))[0]?.holder,
			}).toEqual({ starved: true, renewed: false, reported: true, holder: TAKER });
		}, 60_000);
	});
}

const POSTGRES_URL = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "postgres")?.url;

describe.skipIf(!POSTGRES_URL)("a PostgreSQL beat", () => {
	it("renews its lease when the thread is late between the beat's statements, and the server ends nothing", async () => {
		// The field process's server ended its beats for idleness (SQLSTATE 25P03): the beat sent its statements
		// one by one under a 500 ms idle-in-transaction bound, and a starved thread sent the one after its UPDATE
		// late. Here the thread reads the update's answer and then gets no CPU for 900 ms at every beat. A beat whose
		// whole transaction goes in one message leaves the server nothing to wait for.
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		let armed = false;
		const late: number[] = [];
		const failures: string[] = [];
		const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
				try {
					const answer = await connection.unsafe(query, values);
					if (armed && /SET heartbeat_at = /.test(query) && !query.includes("heartbeat_at <= ")) {
						late.push(performance.now());
						block(STARVE_MS);
					}
					return answer;
				} catch (err) {
					if (armed) failures.push(sqlstate(err));
					throw err;
				}
			},
		});
		const storage = await db.open({
			lease: LEASE,
			wrap: base => ({
				options: base.options,
				unsafe: (query, values) => wrap(base).unsafe(query, values),
				transaction: callback => base.transaction(transaction => callback(wrap(transaction))),
				end: () => base.end?.() ?? Promise.resolve(),
				...reserveWrapped(base, wrap),
			}),
		});
		const file = sessionFile(db, ID);
		await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "before the late beats"));
		await storage.drain();
		armed = true;
		await until(() => late.length >= 2, LEASE.heartbeatMs * 3, { what: "two late beats" });
		armed = false;
		const ageMs = (await db.leases(ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY;
		const sinceLastMs = performance.now() - (late.at(-1) ?? 0);
		expect({
			failures,
			renewedByTheLastBeat: ageMs < sinceLastMs + STARVE_MS,
			lost: storage.sessionClaimLost?.(ID),
		}).toEqual({ failures: [], renewedByTheLastBeat: true, lost: false });
	}, 60_000);

	it("keeps a row held briefly at each first pass inside its expiry behind three rows held for good", async () => {
		await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
		await using locker = await rowLocker(db);
		// A budget of 1 s, twice the old fixed bound, and three beats an expiry, as the default timings have.
		const paced = { expiryMs: 6000, heartbeatMs: 2000 };
		const budgetMs = paced.heartbeatMs / 2;
		const heldIds = Array.from(
			{ length: 3 },
			(_, index) => `01a2a555-4043-7000-8000-0000000002${String(index).padStart(2, "0")}`,
		);
		const targetId = "01a2a555-4043-7000-8000-000000000299";
		let armed = false;
		let targetLocked = false;
		let lockedPasses = 0;
		const passes: number[] = [];
		const waits: Array<{ sentAt: number; endedAt?: number }> = [];
		const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
				if (armed && query.includes("SKIP LOCKED")) {
					passes.push(performance.now());
					if (!targetLocked) {
						targetLocked = true;
						lockedPasses++;
						const unlock = await locker.lock(targetId);
						setTimeout(() => {
							targetLocked = false;
							void unlock();
						}, 150);
					}
				}
				if (!armed || !/SET LOCAL lock_timeout = \d+; UPDATE .*heartbeat_at <= /.test(query)) {
					return connection.unsafe(query, values);
				}
				const wait: { sentAt: number; endedAt?: number } = { sentAt: performance.now() };
				waits.push(wait);
				try {
					return await connection.unsafe(query, values);
				} finally {
					wait.endedAt = performance.now();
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
		const releases: Array<(() => void) | null | undefined> = [];
		const unlocks: Array<() => Promise<void>> = [];
		try {
			// The held rows are claimed first, so an order by deadline alone puts the target behind them.
			for (const id of [...heldIds, targetId]) {
				releases.push(await storage.acquireSessionClaim?.(id, sessionFile(db, id)));
				await storage.writeText(sessionFile(db, id), transcript(id, "row"));
			}
			await storage.drain();
			for (const id of heldIds) unlocks.push(await db.lockLeaseRow(id));
			armed = true;
			let oldestTarget = 0;
			const deadline = performance.now() + paced.heartbeatMs * 6;
			while (performance.now() < deadline) {
				oldestTarget = Math.max(oldestTarget, (await db.leases(targetId))[0]?.ageMs ?? Number.POSITIVE_INFINITY);
				await Bun.sleep(30);
			}
			armed = false;
			// A wait still in flight when the window closed is judged once it ends; one that never ends counts as overrun.
			await until(() => waits.every(wait => wait.endedAt !== undefined), paced.heartbeatMs * 2).catch(
				() => undefined,
			);
			const gaps = passes.slice(1).map((at, index) => at - (passes[index] ?? at));
			// Each wait ends before the beat after the one whose first pass it follows is due: waiting for a row must
			// not delay the next beat. A beat's waits share half an interval, so this leaves room for a slow reply.
			const overran = waits.filter(wait => {
				const pass = passes.filter(at => at <= wait.sentAt).at(-1) ?? wait.sentAt;
				return (wait.endedAt ?? Number.POSITIVE_INFINITY) - pass >= paced.heartbeatMs - 100;
			});
			console.log(
				JSON.stringify({
					case: "fairness",
					oldestTarget: Math.round(oldestTarget),
					passes: passes.length,
					lockedPasses,
					waits: waits.length,
					overran: overran.length,
				}),
			);
			expect({
				lockedPasses: lockedPasses >= 4,
				waited: waits.length >= lockedPasses,
				targetInsideExpiry: oldestTarget < paced.expiryMs,
				cadenceKept: gaps.every(gap => gap < paced.heartbeatMs + budgetMs),
				overran: overran.length,
				lost: [...heldIds, targetId].filter(id => storage.sessionClaimLost?.(id)),
			}).toEqual({
				lockedPasses: true,
				waited: true,
				targetInsideExpiry: true,
				cadenceKept: true,
				overran: 0,
				lost: [],
			});
		} finally {
			armed = false;
			for (const unlock of unlocks) await unlock();
			for (const release of releases) release?.();
			await storage.drain();
		}
	}, 120_000);
});
