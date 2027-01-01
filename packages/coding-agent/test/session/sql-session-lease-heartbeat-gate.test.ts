/**
 * A write of a session whose row the beat is renewing, when that renewal's answer never comes.
 *
 * The renewal is a statement on a pooled connection: the server bounds its lock wait (`lock_timeout`), nothing
 * bounds the wait for its answer. Here the renewal reaches the server, which runs and commits it, so it holds
 * no lock, and its answer is then held back, as on a connection that stopped answering. A write of that session
 * must still land: it waits for nothing in the client and goes to the server under its own fence's bound, on
 * the pool's other connection. An earlier design held such a write in the client until the renewal answered,
 * bounded by a grace; these rows keep that no such wait comes back, also at a 1 s interval where the next
 * beat's first pass, whose answer is held back too, takes a connection as well.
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
import { type BeatEvent, dbControl, probedClient, tenth, serverStates, serverLog } from "./sql-session-lease-probe";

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
 * Claim A and B; just before a first pass, lock A's row `FOR UPDATE` for `lockMs` on a connection of this case's
 * own (shorter than every wait bound here), so that beat renews A in its second pass. That renewal runs and
 * commits on the server; its answer is then held back for `answerMs` (`Infinity`: until the case ends).
 * 100 ms after the renewal was sent, write A, then write B, and answer how each ended, and whether B's write
 * ended before the lock's holder sent its `COMMIT`.
 */
async function writeDuringUnansweredRenewal(answerMs: number, lockMs = 300) {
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
	let lockEndsAt: number | undefined;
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
						await Bun.sleep(lockMs);
						// Nothing behind this row lock can end before this moment: the COMMIT that frees it follows.
						lockEndsAt = performance.now();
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
		let otherEndedAt: number | undefined;
		let otherOutcome = "not started: no renewal was sent";
		if (sentAt !== undefined) {
			await Bun.sleep(Math.max(0, sentAt + 100 - performance.now()));
			const started = performance.now();
			const own = storage.writeText(sessionFile(db, A), transcript(A, "during the renewal")).then(
				() => "landed",
				(err: unknown) => `failed: ${err instanceof Error ? err.message : String(err)}`,
			);
			const otherStarted = performance.now();
			otherOutcome = await storage.writeText(sessionFile(db, B), transcript(B, "another session's write")).then(
				() => "landed",
				(err: unknown) => `failed: ${err instanceof Error ? err.message : String(err)}`,
			);
			otherEndedAt = performance.now();
			otherMs = otherEndedAt - otherStarted;
			ownOutcome = await Promise.race([own, Bun.sleep(WRITE_BOUND_MS).then(() => "still waiting")]);
			ownMs = performance.now() - started;
		}
		await hold;
		const result = {
			renewalSent: sentAt !== undefined,
			renewalRan,
			ownOutcome,
			otherOutcome,
			ownMs: ownMs === undefined ? undefined : Math.round(ownMs),
			otherMs: otherMs === undefined ? undefined : Math.round(otherMs),
			otherBeforeTheLockEnded: otherEndedAt !== undefined && lockEndsAt !== undefined && otherEndedAt < lockEndsAt,
		};
		console.log(JSON.stringify({ case: "a write during an unanswered renewal", answerMs, lockMs, ...result }));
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
	it("lands: nothing holds it behind the renewal's answer", async () => {
		const result = await writeDuringUnansweredRenewal(Number.POSITIVE_INFINITY);
		// Seen nothing is not a pass: the renewal must have been sent and have run on the server.
		expect({ renewalSent: result.renewalSent, renewalRan: result.renewalRan }).toEqual({
			renewalSent: true,
			renewalRan: true,
		});
		expect({ ownOutcome: result.ownOutcome, otherOutcome: result.otherOutcome }).toEqual({
			ownOutcome: "landed",
			otherOutcome: "landed",
		});
	}, 60_000);

	it("control: with the renewal's answer 300 ms late, the write lands", async () => {
		const result = await writeDuringUnansweredRenewal(300);
		expect({
			renewalSent: result.renewalSent,
			renewalRan: result.renewalRan,
			ownOutcome: result.ownOutcome,
			otherOutcome: result.otherOutcome,
		}).toEqual({ renewalSent: true, renewalRan: true, ownOutcome: "landed", otherOutcome: "landed" });
	}, 60_000);
});

/**
 * At a 1 s interval and the deployed pool of two: claim A and B; just before a first pass, lock A's row
 * `FOR UPDATE` for 200 ms, so that beat renews A in its second pass, which runs and commits on the server.
 * From that renewal on, every heartbeat statement's answer is held back until the case ends: the renewal's
 * connection and, from the next beat on, the pool's other connection stop answering. 100 ms after the
 * renewal was sent, write A, then drain the store while the answers are still held back.
 */
async function writeBeforeTheNextBeat() {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	// PROBE (measurement only): per-beat pool and separate-connection round trips, a steady separate-connection
	// sampler, the loop timer and this case's phases, from the moment it arms (sql-session-lease-probe.ts).
	await using dbc = await dbControl(db, "SELECT 1", { tag: "gate next beat", timeoutMs: 60_000 });
	await using sst = await serverStates(db, 25, dbc);
	await using slg = await serverLog(db, dbc);
	const beatTrace: BeatEvent[] = [];
	// Its own client, connected before the beat: the fixture's admin connection is single.
	const locker = new SQL(db.dsn, { max: 1 });
	await locker.unsafe("SELECT 1");
	const timings = { expiryMs: 6000, heartbeatMs: 1000 };
	let passes = 0;
	let lockNext = false;
	let hold: Promise<unknown> = Promise.resolve();
	const renewalSent = Promise.withResolvers<number>();
	let renewalRan = false;
	let silentPasses = 0;
	let nextBeatAt: number | undefined;
	let fenceAt: number | undefined;
	let writing = false;
	const released = Promise.withResolvers<void>();
	const fence = /FROM \S+ WHERE session_id = .* FOR (?:KEY )?SHARE/s;
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
			const firstPass = query.includes("SKIP LOCKED");
			if (lockNext && firstPass) {
				lockNext = false;
				const locked = Promise.withResolvers<void>();
				hold = locker
					.begin(async transaction => {
						await transaction.unsafe(`SELECT holder FROM ${db.leaseTable} WHERE session_id = '${A}' FOR UPDATE`);
						locked.resolve();
						// Inside the beat's budget and every wait's bound: the subject is the pool, not the lock.
						await Bun.sleep(200);
						dbc.mark("lockSleepWoke");
					})
					.catch((err: unknown) => locked.reject(err));
				void hold.then(() => dbc.mark("lockCommitted"));
				await locked.promise;
				dbc.mark("lockTaken");
			}
			const heartbeat = firstPass || WAITING.test(query);
			const renewal = !renewalRan && WAITING.test(query) && query.includes(A);
			if (renewal) {
				dbc.mark("renewalSent");
				renewalSent.resolve(performance.now());
			}
			const silent = heartbeat && renewalRan;
			if (silent && firstPass && nextBeatAt === undefined) nextBeatAt = performance.now();
			if (writing && fenceAt === undefined && fence.test(query)) fenceAt = performance.now();
			const answer = await connection.unsafe(query, values);
			if (renewal) dbc.mark("renewalAnswered");
			if (firstPass) passes++;
			if (renewal || silent) {
				renewalRan = true;
				if (silent) silentPasses++;
				// The server ran the statement; its answer is held back until the case ends.
				await released.promise;
			}
			return answer;
		},
	});
	const storage = await db.open({
		lease: timings,
		wrap: (base: SqlSessionStorageClient): SqlSessionStorageClient => {
			dbc.pool = base;
			return probedClient(
				{
					options: base.options,
					unsafe: (query, values) => base.unsafe(query, values),
					transaction: callback => base.transaction(callback),
					end: () => base.end?.() ?? Promise.resolve(),
					...reserveWrapped(base, wrap),
				},
				dbc,
				beatTrace,
			);
		},
	});
	const releases: Array<(() => void) | null | undefined> = [];
	try {
		for (const id of [A, B]) {
			releases.push(await storage.acquireSessionClaim?.(id, sessionFile(db, id)));
			await storage.writeText(sessionFile(db, id), transcript(id, "first"));
		}
		await storage.drain();
		const passesBefore = passes;
		await until(() => passes > passesBefore, timings.heartbeatMs * 3, { what: "a beat" });
		dbc.every(50, { pool: false });
		lockNext = true;
		const sentAt = await Promise.race([
			renewalSent.promise,
			Bun.sleep(timings.heartbeatMs * 4).then(() => undefined),
		]);
		if (sentAt === undefined) throw new Error("UNKNOWN: no renewal of A was sent");
		// Real time: the subject is the pool's hand-off between a write and the next beat's real timer.
		await Bun.sleep(Math.max(0, sentAt + 100 - performance.now()));
		dbc.mark("writeStarted");
		writing = true;
		const started = performance.now();
		const ownOutcome = await Promise.race([
			storage.writeText(sessionFile(db, A), transcript(A, "while the beats are silent")).then(
				() => "landed",
				(err: unknown) => `failed: ${err instanceof Error ? err.message : String(err)}`,
			),
			Bun.sleep(WRITE_BOUND_MS).then(() => "still waiting"),
		]);
		const ownMs = Math.round(performance.now() - started);
		dbc.mark("writeEnded");
		const drained = await Promise.race([storage.drain().then(() => true), Bun.sleep(3000).then(() => false)]);
		// Seen nothing is not a pass: the next beat's first pass went out and its answer was held back too.
		await until(() => silentPasses > 0, timings.heartbeatMs * 3, { what: "a first pass after the renewal" }).catch(
			() => undefined,
		);
		const result = {
			renewalRan,
			nextBeatSilent: silentPasses > 0,
			ownOutcome,
			fenceBeforeNextBeat: fenceAt !== undefined && nextBeatAt !== undefined && fenceAt < nextBeatAt,
			drained,
		};
		console.log(
			JSON.stringify({
				case: "a write before the next beat",
				ownMs,
				fenceAt: fenceAt === undefined ? undefined : Math.round(fenceAt - sentAt),
				nextBeatAt: nextBeatAt === undefined ? undefined : Math.round(nextBeatAt - sentAt),
				silentPasses,
				...result,
			}),
		);
		console.log(
			JSON.stringify({
				probe: "gate next beat",
				renewalSentAt: tenth(dbc.since(sentAt)),
				fenceAt: fenceAt === undefined ? null : tenth(dbc.since(fenceAt)),
				nextBeatAt: nextBeatAt === undefined ? null : tenth(dbc.since(nextBeatAt)),
				db: await dbc.stop(), server: await sst.stop(), log: await slg.stop(),
				beats: beatTrace,
			}),
		);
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

describe.skipIf(!URL_ENV)("a write held behind a renewal at a 1 s interval and the deployed pool of two", () => {
	it("lands before the next beat, so silent beats hold neither the write nor drain()", async () => {
		const result = await writeBeforeTheNextBeat();
		expect({ renewalRan: result.renewalRan, nextBeatSilent: result.nextBeatSilent }).toEqual({
			renewalRan: true,
			nextBeatSilent: true,
		});
		expect({
			ownOutcome: result.ownOutcome,
			fenceBeforeNextBeat: result.fenceBeforeNextBeat,
			drained: result.drained,
		}).toEqual({ ownOutcome: "landed", fenceBeforeNextBeat: true, drained: true });
	}, 60_000);
});
