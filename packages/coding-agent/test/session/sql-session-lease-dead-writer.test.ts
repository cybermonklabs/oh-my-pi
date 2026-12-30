/**
 * On PostgreSQL a process that dies during an append can leave its write open on the server.
 * The fence's locks stop every claim, however stale the dead holder's heartbeat.
 * The idle timeout frees those locks so a restarted process can claim the session within
 * its open's wait. A live holder keeps the session even if its own stalled append times out.
 * A live holder whose heartbeat's commit stalls past an expiry lets its lease lapse, while that
 * commit's row lock keeps the restarted process out until its wait ends.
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
	cliDatabase,
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	reserveWrapped,
	ROW_LEASE_BACKENDS,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

// These tests wait in real time on purpose: a lease expires on the database clock and the server ends an
// idle transaction on its own timer, which no fake timer reaches. The rows about a live holder age its lease
// by a clock of the case's own instead: their stores' lease statements read it in place of the server's clock,
// rewritten in the test's client wrapper (see openTestClock), and a stall of the database stops it too.

const ID = "01a1f000-0000-7000-8000-000000000d01";
const SHORT = { expiryMs: 3000, heartbeatMs: 500 };
const STALL_LEASE = { expiryMs: 6000, heartbeatMs: 1000 };
/** An open's wait under {@link SHORT}, as `SESSION_OPEN_CLAIM_WAIT_MS` is one expiry and 5 s. */
const OPEN_WAIT_MS = SHORT.expiryMs + 5000;
const GONE = "the holder's process is gone";

function sessionFile(db: LeaseDb): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-12-20T13-09-46-000Z_${ID}.jsonl`);
}

/** The append combines the opening and held-writer fence in its first round trip. */
function appendFence(db: LeaseDb): RegExp {
	return new RegExp(
		`^BEGIN .*FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = .* FOR (?:KEY )?SHARE`,
	);
}

async function append(holder: SqlSessionStorage, file: string, id: string): Promise<void> {
	const writer = holder.openWriter(file);
	try {
		await writer.append(
			`${JSON.stringify({ type: "message", id, parentId: "m1", timestamp: "2026-11-17T00:00:09.000Z", message: userTurn(id) })}\n`,
		);
	} finally {
		await writer.close().catch(() => undefined);
	}
}

/** The release claimant takes the blocking session advisory lock before its stale-or-own upsert. */
async function claimAsLegacy(db: LeaseDb, expiryMs: number): Promise<boolean> {
	await using client = new SQL(db.dsn, { max: 1, connection: { application_name: db.leaseTable } });
	return client.begin(async transaction => {
		const table = `"public".${db.leaseTable}`;
		const now = DB_NOW.postgres;
		await transaction.unsafe("SET LOCAL lock_timeout = 6000");
		await transaction.unsafe(
			"SELECT pg_catalog.pg_advisory_xact_lock(7302512, pg_catalog.hashtext(pg_catalog.textcat($1, $2)))",
			[`${table}:`, ID],
		);
		const rows = await transaction.unsafe(
			`INSERT INTO ${table} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
				`VALUES ($1, $2, $3, $4, ${now}, ${now}) ON CONFLICT (session_id) DO UPDATE ` +
				"SET holder = excluded.holder, host = excluded.host, pid = excluded.pid, " +
				`acquired_at = CASE WHEN ${table}.holder = excluded.holder THEN ${table}.acquired_at ` +
				"ELSE excluded.acquired_at END, heartbeat_at = excluded.heartbeat_at " +
				`WHERE (${table}.heartbeat_at < ${now} - $5 OR ${table}.heartbeat_at > ${now} + $5) ` +
				`OR ${table}.holder = excluded.holder RETURNING holder`,
			[ID, crypto.randomUUID().replaceAll("-", ""), "legacy", process.pid, expiryMs],
		);
		return rows.length > 0;
	});
}

async function claimBlockedByRoot(db: LeaseDb): Promise<boolean> {
	return (
		(
			await db.sql(
				"SELECT 1 FROM pg_catalog.pg_stat_activity WHERE wait_event_type = 'Lock' " +
					"AND (query LIKE 'SELECT pg_catalog.pg_advisory_xact_lock(%' OR " +
					"(query LIKE 'INSERT INTO %' AND query LIKE '%RETURNING holder')) " +
					"AND (application_name = @1 OR pg_catalog.strpos(query, @1) > 0)",
				[db.leaseTable],
			)
		).length > 0
	);
}

async function withContentLock(
	db: LeaseDb,
	file: string,
	run: (pid: number, unlock: () => Promise<void>) => Promise<void>,
): Promise<void> {
	await using locker = new SQL(db.dsn, { max: 1 });
	const locked = Promise.withResolvers<number>();
	const release = Promise.withResolvers<void>();
	const held = locker.begin(async tx => {
		const [row] = (await tx.unsafe(`SELECT pg_backend_pid() AS pid FROM ${db.table} WHERE path = $1 FOR UPDATE`, [
			file,
		])) as Array<{ pid: number }>;
		if (!row) throw new Error("the append's content row does not exist");
		locked.resolve(row.pid);
		await release.promise;
	});
	held.catch((err: unknown) => locked.reject(err));
	const unlock = async () => {
		release.resolve();
		await held;
	};
	try {
		await run(await locked.promise, unlock);
	} finally {
		await unlock();
	}
}

function waitForContentLock(db: LeaseDb, lockerPid: number, written: Promise<unknown>): Promise<void> {
	return waitForAppend(
		until(
			async () =>
				(
					await db.sql(
						"SELECT 1 FROM pg_catalog.pg_stat_activity WHERE query LIKE 'WITH size AS MATERIALIZED%' " +
							"AND pg_catalog.strpos(query, @1) > 0 AND @2 = ANY(pg_catalog.pg_blocking_pids(pid))",
						[db.table, lockerPid],
					)
				).length === 1,
			5000,
			{ what: "the server to block the append on the fixture's content row" },
		),
		written,
		"the content row lock",
	);
}

async function waitForAppend(reached: Promise<void>, written: Promise<unknown>, step: string): Promise<void> {
	const deadline = Promise.withResolvers<never>();
	const timer = setTimeout(() => deadline.reject(new Error(`the append did not reach ${step}`)), 5000);
	try {
		await Promise.race([
			reached,
			written.then(result => {
				throw new Error(`the append completed before reaching ${step}`, { cause: result });
			}),
			deadline.promise,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** A client whose process dies part-way through a write (see {@link dyingClient}). */
interface DyingClient {
	readonly client: SqlSessionStorageClient;
	/** Resolves when the process stops sending statements and receiving answers. */
	readonly died: Promise<void>;
	/** Simulate losing a process regardless of which statement is in flight. */
	die(): void;
	/** Stop new heartbeat updates and wait for already-sent updates to answer. */
	stopHeartbeats(): Promise<void>;
	/** End every wait with an error, and fail every later call at once, so the test can close the store. */
	bury(): void;
}

/**
 * A dead client stops sending statements and receiving answers, but its connections stay open. An
 * optional match kills it as soon as that statement answers; `die()` can also stop it mid-statement.
 */
function dyingClient(client: SqlSessionStorageClient, fence?: RegExp): DyingClient {
	let dead = false;
	let buried = false;
	const died = Promise.withResolvers<void>();
	const graves: Array<(error: Error) => void> = [];
	const updates = new Set<Promise<SqlSessionStorageResult>>();
	let stopBeating = false;
	const die = () => {
		dead = true;
		died.resolve();
	};
	const hang = <T>(): Promise<T> => {
		if (buried) return Promise.reject(new Error(GONE));
		const grave = Promise.withResolvers<T>();
		graves.push(grave.reject);
		return grave.promise;
	};
	const dying = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (dead) return hang();
			const heartbeat = query.startsWith("UPDATE ") && query.includes(" SET heartbeat_at = ");
			if (heartbeat && stopBeating) throw new Error("heartbeat stopped by the test");
			const answer = executor.unsafe(query, values);
			if (heartbeat) updates.add(answer);
			try {
				const result = await answer;
				if (dead) return hang();
				if (fence?.test(query)) die();
				return result;
			} finally {
				if (heartbeat) updates.delete(answer);
			}
		},
	});
	const { reserve } = reserveWrapped(client, dying);
	return {
		client: {
			options: client.options,
			unsafe: (query, values) => (dead ? hang() : client.unsafe(query, values)),
			transaction: callback => (dead ? hang() : client.transaction(transaction => callback(dying(transaction)))),
			end: () => client.end?.() ?? Promise.resolve(),
			...(reserve ? { reserve: () => (dead ? hang() : reserve()) } : {}),
		},
		died: died.promise,
		die,
		async stopHeartbeats() {
			stopBeating = true;
			await Promise.allSettled(updates);
		},
		bury() {
			buried = true;
			for (const reject of graves.splice(0)) reject(new Error(GONE));
		},
	};
}

/** How long the case's lease clock sleeps between its steps. */
const TICK_MS = 100;
/**
 * A step of the case's clock longer than this is a stall, of the database (its last update did not commit) or of
 * this process (its sleep ran over), and moves the clock by nothing.
 */
const STALLED_STEP_MS = 2 * TICK_MS;
/**
 * The case's clock counts from 0, so a lease stamp below one day is its own. Any other came from the server's
 * clock, by a statement that reached the server as the store wrote it, and is aged by the server's clock, so it
 * cannot read as fresh.
 */
const TEST_CLOCK_SPAN_MS = 86_400_000;
/** How the store reads the server's clock in its PostgreSQL lease statements: what {@link TestClock.wrap} replaces. */
const SERVER_NOW = DB_NOW.postgres;
/** A read of the server's clock in any spelling PostgreSQL has. None may remain in a rewritten lease statement. */
const SERVER_CLOCK_READ =
	/\b(?:clock_timestamp|statement_timestamp|transaction_timestamp|timeofday|now)\s*\(|\b(?:current_timestamp|current_time|localtimestamp|localtime)\b/i;
let clocks = 0;

/** What {@link TestClock.wrap} did to the lease statements of the case's stores. */
interface ClockAudit {
	/** Each lease statement the wrapper refused, as the store wrote it. */
	readonly missed: readonly string[];
	/** How many heartbeat updates went to the server reading the case's clock. */
	readonly heartbeats: number;
	/** How many claims went to the server reading the case's clock. */
	readonly claims: number;
}

/**
 * A lease clock the case controls: a row of a table of its own that counts from 0. A loop on its own connection
 * sleeps {@link TICK_MS}, then moves the row on by the time measured since its last update was sent (that
 * update's round trip and the sleep), so a lease never ages slower than real time. A step longer than
 * {@link STALLED_STEP_MS} moves it by nothing: a stall of the database or of this process stops it as it stops
 * the holder's heartbeat, so a case decides the same way however long such a stall lasts. A lease whose own
 * heartbeat stalls still ages only while this process does not stall with it (its heartbeat's commit held, say):
 * the clock goes on then. The case's stores read it in place of the server's clock through {@link wrap}. It runs
 * in real time on purpose: the holder's heartbeat and the restarted process's wait run on the store's real timers,
 * which no fake timer reaches. Its table outlives the case's stores: open it before them, so it is disposed after
 * them.
 */
interface TestClock extends AsyncDisposable {
	/**
	 * `client`, for a store of `db`, with each lease statement (one that names `db`'s lease table) rewritten when
	 * it is sent: every {@link SERVER_NOW} in it reads the clock's row instead. The rewrite is strict, as a miss
	 * would put the case back on the server's clock with no sign: a lease statement that still reads the server's
	 * clock once rewritten, or that writes a heartbeat stamp with no substitution, never reaches the server. The
	 * wrapper throws and records it in {@link audit}, and each case asserts the audit holds no such statement, as
	 * a store can swallow the throw (a heartbeat logs its failure and beats again).
	 */
	wrap(db: LeaseDb, client: SqlSessionStorageClient): SqlSessionStorageClient;
	audit(): ClockAudit;
	/** `sessionId`'s lease rows in `db`, each aged by the clock that stamped it (see {@link TEST_CLOCK_SPAN_MS}). */
	leases(db: LeaseDb, sessionId: string): Promise<Array<{ holder: string; ageMs: number }>>;
	/** Move the clock on by `ms` at once. */
	advance(ms: number): Promise<void>;
	/**
	 * Make every later COMMIT of an update of `db`'s lease table wait, at a deferred trigger, while a stall lasts.
	 * Installed after the case's stores opened: a store refuses to start on a lease table with a trigger.
	 */
	holdCommits(db: LeaseDb): Promise<void>;
	/** Stall those commits ("beats"), or those commits and the clock ("database"), until {@link resume}. */
	stall(what: "beats" | "database"): Promise<void>;
	/** Whether a commit waits at the trigger now. */
	commitHeld(): Promise<boolean>;
	/** End the stall: a held commit goes on, and so does the clock. */
	resume(): Promise<void>;
}

async function openTestClock(url: string): Promise<TestClock> {
	const client = new SQL(url, { max: 1 });
	const name = `lc_${process.pid}_${Date.now().toString(36)}_${clocks++}`;
	const table = `"public".${name}`;
	const hold = `"public".${name}_hold`;
	let ticking = true;
	let ticker: Promise<unknown> = Promise.resolve();
	const read = `(SELECT ms FROM ${table})`;
	const missed: string[] = [];
	let heartbeats = 0;
	let claims = 0;
	try {
		await client.unsafe(
			`CREATE TABLE ${table} (ms bigint NOT NULL, stalled_commits boolean NOT NULL, stalled_clock boolean NOT NULL)`,
		);
		await client.unsafe(`INSERT INTO ${table} VALUES (0, false, false)`);
		// Names the held transaction in pg_stat_activity while it waits, so the case can see the stall took hold.
		await client.unsafe(
			`CREATE FUNCTION ${hold}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ` +
				`IF (SELECT stalled_commits FROM ${table}) THEN ` +
				`PERFORM pg_catalog.set_config('application_name', '${name}', true); ` +
				`WHILE (SELECT stalled_commits FROM ${table}) LOOP PERFORM pg_catalog.pg_sleep(0.01); END LOOP; ` +
				"END IF; RETURN NULL; END $$",
		);
		ticker = (async () => {
			let sent = performance.now();
			let carried = 0;
			while (ticking) {
				await Bun.sleep(TICK_MS);
				if (!ticking) break;
				// The step runs from the last update's send to this one's: that update's round trip and the sleep.
				// Whole milliseconds go in, and the fraction left over goes into the next step.
				const now = performance.now();
				const stepMs = now - sent > STALLED_STEP_MS ? 0 : now - sent + carried;
				const ms = Math.floor(stepMs);
				carried = stepMs - ms;
				sent = now;
				await client.unsafe(`UPDATE ${table} SET ms = ms + ${ms} WHERE NOT stalled_clock`);
			}
		})().then(
			() => undefined,
			(err: unknown) => err ?? new Error("the test clock stopped"),
		);
	} catch (error) {
		await client.end();
		throw error;
	}
	return {
		wrap(db, client) {
			const leases = db.leaseTable;
			const inserts = new RegExp(`INSERT INTO (?:"[^"]+"\\.)?${leases}\\b`);
			const rewrite = (query: string): string => {
				if (!query.includes(leases)) return query;
				const substitutions = query.split(SERVER_NOW).length - 1;
				const rewritten = query.replaceAll(SERVER_NOW, read);
				const stamps = /\bheartbeat_at\s*=/.test(query) || inserts.test(query);
				if (SERVER_CLOCK_READ.test(rewritten) || (stamps && substitutions === 0)) {
					missed.push(query);
					throw new Error(`the case's clock did not replace the server's clock in a lease statement: ${query}`);
				}
				if (query.includes(" SET heartbeat_at = ")) heartbeats++;
				if (inserts.test(query) && query.includes("acquired_at = CASE WHEN")) claims++;
				return rewritten;
			};
			const onClock = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
				async unsafe(query, values) {
					return executor.unsafe(rewrite(query), values);
				},
			});
			const { reserve } = reserveWrapped(client, onClock);
			return {
				options: client.options,
				unsafe: onClock(client).unsafe,
				transaction: callback => client.transaction(transaction => callback(onClock(transaction))),
				end: () => client.end?.() ?? Promise.resolve(),
				...(reserve ? { reserve } : {}),
			};
		},
		audit: () => ({ missed: [...missed], heartbeats, claims }),
		async leases(db, sessionId) {
			const rows = await db.sql(
				`SELECT holder, CASE WHEN heartbeat_at < ${TEST_CLOCK_SPAN_MS} THEN (SELECT ms FROM ${table}) ` +
					`ELSE ${DB_NOW.postgres} END - heartbeat_at AS age FROM ${db.leaseTable} WHERE session_id = @1`,
				[sessionId],
			);
			return rows.map(row => ({ holder: String(row.holder), ageMs: Number(row.age) }));
		},
		async advance(ms) {
			await client.unsafe(`UPDATE ${table} SET ms = ms + ${Math.trunc(ms)}`);
		},
		async holdCommits(db) {
			await client.unsafe(
				`CREATE CONSTRAINT TRIGGER ${name}_hold AFTER UPDATE ON "public".${db.leaseTable} ` +
					`DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${hold}()`,
			);
		},
		async stall(what) {
			await client.unsafe(`UPDATE ${table} SET stalled_commits = true, stalled_clock = ${what === "database"}`);
		},
		async commitHeld() {
			return (
				(await client.unsafe("SELECT 1 FROM pg_catalog.pg_stat_activity WHERE application_name = $1", [name]))
					.length > 0
			);
		},
		async resume() {
			await client.unsafe(`UPDATE ${table} SET stalled_commits = false, stalled_clock = false`);
		},
		async [Symbol.asyncDispose]() {
			ticking = false;
			try {
				const stopped = await ticker;
				await client.unsafe(`DROP FUNCTION IF EXISTS ${hold}() CASCADE`);
				await client.unsafe(`DROP TABLE IF EXISTS ${table}`);
				if (stopped) throw stopped;
			} finally {
				await client.end();
			}
		},
	};
}

/** A restarted process's client (see {@link heldClaimant}). */
interface HeldClaimant {
	readonly client: SqlSessionStorageClient;
	/** Start no transaction until `settled` settles. */
	hold(settled: Promise<unknown>): void;
	/** How many of its statements met a lock timeout (SQLSTATE 55P03). */
	lockTimeouts(): number;
}

/** `client`, as a restarted process's store sends through it, whose transactions can be held back by the case. */
function heldClaimant(client: SqlSessionStorageClient): HeldClaimant {
	let held: Promise<unknown> = Promise.resolve();
	let lockTimeouts = 0;
	const counted = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			try {
				return await executor.unsafe(query, values);
			} catch (err) {
				if ((err as { errno?: unknown } | null)?.errno === "55P03") lockTimeouts++;
				throw err;
			}
		},
	});
	const { reserve } = reserveWrapped(client, counted);
	return {
		client: {
			options: client.options,
			unsafe: counted(client).unsafe,
			transaction: callback => client.transaction(transaction => callback(counted(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...(reserve
				? {
						reserve: async () => {
							await held;
							return reserve();
						},
					}
				: {}),
		},
		hold(settled) {
			held = settled.catch(() => undefined);
		},
		lockTimeouts: () => lockTimeouts,
	};
}

/** What a restarted process's open behind a live holder left (see {@link waitBehindLiveHolder}). */
interface LiveHolderWait {
	readonly holder: SqlSessionStorage;
	readonly release: (() => void) | null | undefined;
	readonly taken: (() => void) | null;
	readonly waited: boolean;
	readonly elapsedMs: number;
	/** The holder's lease after its write and when the wait ended, aged by the case's clock. */
	readonly before: { holder: string; ageMs: number } | undefined;
	readonly after: { holder: string; ageMs: number } | undefined;
	/** The lock timeouts the restarted process's statements met, with a stall. */
	readonly lockTimeouts: number;
}

/**
 * A live holder claims the session and writes; a restarted process then opens it with an open's wait, the lease
 * statements of both stores on `clock` (see {@link TestClock.wrap}), and the lease is read again as the wait ends.
 * With `stall`, the stall begins as the restarted process first hears the holder; its next try starts only once
 * a heartbeat's commit is held and `stall.held` ran, and the stall ends once the lease was read.
 */
async function waitBehindLiveHolder(
	db: LeaseDb,
	clock: TestClock,
	stall?: { what: "beats" | "database"; held?: () => Promise<void> },
): Promise<LiveHolderWait> {
	const holder = await db.open({ lease: SHORT, wrap: client => clock.wrap(db, client) });
	const file = sessionFile(db);
	const release = await holder.acquireSessionClaim?.(ID, file);
	expect(clock.audit().missed).toEqual([]);
	expect(typeof release).toBe("function");
	await holder.writeText(file, transcript(ID, "a live holder"));
	await holder.drain();
	const [before] = await clock.leases(db, ID);

	let claimant: HeldClaimant | undefined;
	const restarted = await db.open({
		lease: SHORT,
		wrap: client => {
			const onClock = clock.wrap(db, client);
			if (!stall) return onClock;
			claimant = heldClaimant(onClock);
			return claimant.client;
		},
	});
	if (stall) await clock.holdCommits(db);
	let waited = false;
	let held: Promise<void> | undefined;
	try {
		const started = performance.now();
		const taken = await restarted.acquireSessionClaim?.(ID, file, {
			waitMs: OPEN_WAIT_MS,
			onWait: () => {
				waited = true;
				if (!stall || held) return;
				const { what, held: onceHeld } = stall;
				held = (async () => {
					await clock.stall(what);
					await until(() => clock.commitHeld(), 10_000, { what: "a heartbeat's commit to be held" });
					await onceHeld?.();
				})();
				claimant?.hold(held);
			},
		});
		const elapsedMs = performance.now() - started;
		await held;
		const [after] = await clock.leases(db, ID);
		expect(clock.audit().missed).toEqual([]);
		return {
			holder,
			release,
			taken: taken ?? null,
			waited,
			elapsedMs,
			before,
			after,
			lockTimeouts: claimant?.lockTimeouts() ?? 0,
		};
	} finally {
		if (stall) await clock.resume();
	}
}

/**
 * What the case's clock wrapper did (see {@link TestClock.wrap}): it refused no lease statement, and sent the
 * holder's heartbeats and the claims on the case's clock.
 */
function onTheCaseClock(clock: TestClock): { missed: readonly string[]; heartbeats: boolean; claims: boolean } {
	const { missed, heartbeats, claims } = clock.audit();
	return { missed, heartbeats: heartbeats > 0, claims: claims > 0 };
}

for (const { adapter, url } of ROW_LEASE_BACKENDS.filter(backend => backend.adapter === "postgres")) {
	describe.skipIf(!url)(`SqlSessionStorage claim after its holder died inside a write (${adapter})`, () => {
		it("lets the restarted process take the session within its open's wait", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const fence = appendFence(db);
			let dying: DyingClient | undefined;
			const holder = await db.open({
				lease: SHORT,
				wrap: client => {
					dying = dyingClient(client, fence);
					return dying.client;
				},
			});
			if (!dying) throw new Error("the holder's client was not wrapped");
			let written: Promise<unknown> | undefined;
			try {
				const file = sessionFile(db);
				expect(typeof (await holder.acquireSessionClaim?.(ID, file))).toBe("function");
				await holder.writeText(file, transcript(ID, "seed for the append"));
				const restarted = await db.open({ lease: SHORT, load: false });
				// Reproduce a stale lease and an idle transaction at the same instant. Waiting for
				// natural expiry would let the fixed server drop the lock before this probe.
				// The aging UPDATE also waits for any heartbeat transaction that has answered but not committed.
				await dying.stopHeartbeats();
				await db.ageLease(ID, SHORT.expiryMs + 1);
				written = append(holder, file, "lost append").catch((err: unknown) => err);
				await waitForAppend(dying.died, written, "the lease fence");
				const [before] = await db.leases(ID);
				expect(before?.ageMs).toBeGreaterThan(SHORT.expiryMs);
				await expect(
					db.sql(`SELECT holder FROM ${db.leaseTable} WHERE session_id = @1 FOR UPDATE NOWAIT`, [ID]),
				).rejects.toMatchObject({ errno: "55P03" });

				const started = performance.now();
				const taken = await restarted.acquireSessionClaim?.(ID, file, { waitMs: OPEN_WAIT_MS });
				const elapsedMs = performance.now() - started;
				const [after] = await db.leases(ID);
				expect({
					taken: typeof taken,
					withinWait: elapsedMs < OPEN_WAIT_MS,
					rowNamesTheRestartedHolder: after !== undefined && after.holder !== before?.holder,
				}).toEqual({ taken: "function", withinWait: true, rowNamesTheRestartedHolder: true });
				taken?.();
			} finally {
				dying.bury();
				await written;
			}
		}, 60_000);

		it("still makes the restarted process wait, and refuses it, while a live holder keeps the session", async () => {
			// The lease ages by the case's own clock, which a stall of the database or of this process stops as it
			// stops the heartbeat: the live holder's lease cannot lapse part-way through the wait (see openTestClock).
			await using clock = await openTestClock(url ?? "");
			await using db = await openLeaseDb(adapter, url ?? "");
			const { taken, waited, elapsedMs, before, after, release } = await waitBehindLiveHolder(db, clock);
			expect({
				taken,
				waited,
				waitedItsWholeWait: elapsedMs >= OPEN_WAIT_MS - 1000,
				holderKept: after?.holder === before?.holder && (after?.ageMs ?? Number.POSITIVE_INFINITY) < SHORT.expiryMs,
			}).toEqual({ taken: null, waited: true, waitedItsWholeWait: true, holderKept: true });
			expect(onTheCaseClock(clock)).toEqual({ missed: [], heartbeats: true, claims: true });
			release?.();
		}, 60_000);

		it("still refuses the restarted process, and the live holder keeps the session, when a stall holds the database, its heartbeat's commit and the case's clock alike, past an expiry", async () => {
			// The row above under the shape of its one failure: a stall that holds a heartbeat's commit, and its row
			// lock, past an expiry. On the server's clock the lease lapses under it while that lock keeps the
			// restarted process out (the next row), and the row read `holderKept: false`. The case's clock stops
			// with the database, so the row no longer depends on how fast the database commits.
			await using clock = await openTestClock(url ?? "");
			await using db = await openLeaseDb(adapter, url ?? "");
			const wait = await waitBehindLiveHolder(db, clock, { what: "database" });
			expect({
				taken: wait.taken,
				waited: wait.waited,
				waitedItsWholeWait: wait.elapsedMs >= OPEN_WAIT_MS - 1000,
				holderKept:
					wait.after?.holder === wait.before?.holder &&
					(wait.after?.ageMs ?? Number.POSITIVE_INFINITY) < SHORT.expiryMs,
				keptOutByTheHeldCommit: wait.lockTimeouts > 0,
			}).toEqual({
				taken: null,
				waited: true,
				waitedItsWholeWait: true,
				holderKept: true,
				keptOutByTheHeldCommit: true,
			});
			expect(onTheCaseClock(clock)).toEqual({ missed: [], heartbeats: true, claims: true });
			wait.release?.();
		}, 60_000);

		it("lets a live holder's lease lapse while a stall holds its heartbeat's commit past an expiry, the commit's row lock keeping the restarted process out until its wait ends", async () => {
			// Only the heartbeat stalls, so its lease goes on ageing: the clock is moved past an expiry while the
			// commit is held. The holder counts its claim valid only until its last answered heartbeat's send time
			// plus the expiry less one interval (see "ends a claim's validity at its heartbeat's send time" in
			// sql-session-lease.test.ts), so it stops counting the claim held before the row lapses. On the server's
			// clock the lease lapses under the held commit as well, so this row records the behaviour; it does not
			// guard the case's clock.
			await using clock = await openTestClock(url ?? "");
			await using db = await openLeaseDb(adapter, url ?? "");
			const wait = await waitBehindLiveHolder(db, clock, {
				what: "beats",
				held: () => clock.advance(SHORT.expiryMs + SHORT.heartbeatMs),
			});
			expect({
				taken: wait.taken,
				waited: wait.waited,
				waitedItsWholeWait: wait.elapsedMs >= OPEN_WAIT_MS - 1000,
				rowNamesTheHolder: wait.after !== undefined && wait.after.holder === wait.before?.holder,
				leaseLapsed: (wait.after?.ageMs ?? 0) > SHORT.expiryMs,
				keptOutByTheHeldCommit: wait.lockTimeouts > 0,
			}).toEqual({
				taken: null,
				waited: true,
				waitedItsWholeWait: true,
				rowNamesTheHolder: true,
				leaseLapsed: true,
				keptOutByTheHeldCommit: true,
			});
			// Nobody took the lapsed lease: once its commit went on, the holder's next heartbeat renews it, and the
			// holder never counted its claim lost.
			await until(
				async () => ((await clock.leases(db, ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY) < SHORT.expiryMs,
				10_000,
				{ what: "the holder's heartbeat to renew its lapsed lease" },
			);
			expect(wait.holder.sessionClaimLost?.(ID)).toBe(false);
			expect(onTheCaseClock(clock)).toEqual({ missed: [], heartbeats: true, claims: true });
			wait.release?.();
		}, 60_000);

		it("keeps a live holder's lease when the server ends its stalled append", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const lease = STALL_LEASE;
			const fence = appendFence(db);
			let gate: GatedClient | undefined;
			const holder = await db.open({
				lease,
				// This harness freezes one of the store's own connections inside a paused append while the
				// store must still beat and the fence must still run, so it needs connections beyond the
				// deployed two: not a case about the pool width.
				poolMax: 8,
				wrap: client => {
					// The stall holds the append's first connection, past the lease's expiry: the store gives up on that
					// attempt at its bound and sends the append once more on a new connection, which does not stall.
					gate = gatedClient(client, fence, "after", { once: true });
					return gate.client;
				},
			});
			if (!gate) throw new Error("the holder's client was not wrapped");
			const claimant = await db.open({ lease, load: false });
			const file = sessionFile(db);
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(typeof release).toBe("function");
			await holder.writeText(file, transcript(ID, "seed for the stalled append"));
			const [before] = await db.leases(ID);
			gate.close();
			const written = append(holder, file, "stalled append").then(
				() => null,
				(err: unknown) => err,
			);
			try {
				await waitForAppend(gate.paused(), written, "the lease fence");
				const taken = claimant.acquireSessionClaim?.(ID, file, { waitMs: 8000 });
				await Bun.sleep(6000);
				gate.open();
				const outcome = await written;
				const claim = await taken;
				claim?.();
				const [after] = await db.leases(ID);
				expect({
					claim,
					writeFailed: outcome instanceof Error,
					holderKept: after?.holder === before?.holder && (after?.ageMs ?? Infinity) < lease.expiryMs,
				}).toEqual({ claim: null, writeFailed: false, holderKept: true });
				// The server ended the stalled append for idleness before its COMMIT, so nothing of it committed; the
				// store gave up on that attempt at its bound and sent the append once more, from its opening, on a new
				// connection, where it landed. A later append lands after it.
				await append(holder, file, "later append");
				const row = await db.row(file);
				expect(row?.content).toContain('"id":"stalled append"');
				expect(row?.content).toContain('"id":"later append"');
			} finally {
				gate.open();
				await written;
				release?.();
			}
		}, 60_000);

		it("commits a child transcript while a contender waits behind the root append's fence", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			const child = path.join(file.slice(0, -".jsonl".length), "child.jsonl");
			const data = transcript("01a1f000-0000-7000-8000-000000000d02", "child write under the root lease");
			const lease = { expiryMs: 12_000, heartbeatMs: 1000 };
			let refusedLock = false;
			const contender = await db.open({
				lease,
				load: false,
				wrap: client => ({
					options: client.options,
					unsafe: (query, values) => client.unsafe(query, values),
					transaction: callback => client.transaction(callback),
					...reserveWrapped(client, connection => ({
						async unsafe(query, values) {
							const result = await connection.unsafe(query, values);
							if (query.startsWith("SELECT pg_catalog.pg_try_advisory_xact_lock(")) {
								refusedLock ||= (result[0] as { locked: boolean } | undefined)?.locked === false;
							}
							return result;
						},
					})),
				}),
			});
			let gate: GatedClient | undefined;
			const holder = await db.open({
				lease,
				wrap: client => {
					gate = gatedClient(client, appendFence(db));
					return gate.client;
				},
			});
			if (!gate) throw new Error("the holder's client was not wrapped");
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await holder.writeText(file, transcript(ID, "root before the append"));
			const [before] = await db.sql(`SELECT holder, heartbeat_at FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
			gate.close();
			const rootWrite = append(holder, file, "root after the gate").then(
				() => null,
				(err: unknown) => err,
			);
			let taking: Promise<(() => void) | null> | undefined;
			try {
				await waitForAppend(gate.paused(), rootWrite, "the root lease fence");
				taking = contender.acquireSessionClaim?.(ID, file, { waitMs: 4000 });
				taking?.catch(() => undefined);
				// A claimant can be refused by the advisory lock or wait on the lease row.
				await until(() => refusedLock || claimBlockedByRoot(db), 3000, {
					what: "the contender to reach the root's held lock",
				});
				await holder.writeText(child, data);
				expect((await db.row(child))?.content).toBe(data);
				expect(holder.sessionClaimLost?.(ID)).toBe(false);
				expect(await taking).toBeNull();
				const [after] = await db.sql(`SELECT holder, heartbeat_at FROM ${db.leaseTable} WHERE session_id = @1`, [
					ID,
				]);
				expect(after?.holder).toBe(before?.holder);
				gate.open();
				expect(await rootWrite).toBeNull();
				await until(
					async () => {
						const [beat] = await db.sql(`SELECT heartbeat_at FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
						return Number(beat?.heartbeat_at) > Number(before?.heartbeat_at);
					},
					3000,
					{ what: "the holder to renew after the root append" },
				);
			} finally {
				gate.open();
				await rootWrite;
				(await taking?.catch(() => undefined))?.();
				release?.();
			}
			expect(await rootWrite).toBeNull();
		}, 60_000);

		it("commits a child transcript while a legacy claimant waits behind the root append", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			const child = path.join(file.slice(0, -".jsonl".length), "child.jsonl");
			const data = transcript("01a1f000-0000-7000-8000-000000000d02", "child during a legacy claim");
			const lease = { expiryMs: 12_000, heartbeatMs: 1000 };
			let gate: GatedClient | undefined;
			const holder = await db.open({
				lease,
				wrap: client => {
					gate = gatedClient(client, appendFence(db));
					return gate.client;
				},
			});
			if (!gate) throw new Error("the holder's client was not wrapped");
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await holder.writeText(file, transcript(ID, "root before the append"));
			const [before] = await db.leases(ID);
			gate.close();
			const rootWrite = append(holder, file, "root after the gate").then(
				() => null,
				(err: unknown) => err,
			);
			let taking: Promise<boolean> | undefined;
			try {
				await waitForAppend(gate.paused(), rootWrite, "the root lease fence");
				taking = claimAsLegacy(db, lease.expiryMs);
				taking.catch(() => undefined);
				await until(() => claimBlockedByRoot(db), 3000, { what: "the legacy claimant to wait on the root" });
				await holder.writeText(child, data);
				expect((await db.row(child))?.content).toBe(data);
				expect(holder.sessionClaimLost?.(ID)).toBe(false);
				gate.open();
				expect(await rootWrite).toBeNull();
				expect(await taking).toBe(false);
				const [after] = await db.leases(ID);
				expect(after?.holder).toBe(before?.holder);
				expect((after?.ageMs ?? Infinity) < lease.expiryMs).toBe(true);
			} finally {
				gate.open();
				await rootWrite;
				await taking?.catch(() => undefined);
				release?.();
			}
		}, 60_000);

		it("reclaims the session after a dead writer's blocked append finishes and goes idle", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			const restarted = await db.open({ lease: STALL_LEASE, load: false });
			let dying: DyingClient | undefined;
			const holder = await db.open({
				lease: STALL_LEASE,
				wrap: client => {
					dying = dyingClient(client);
					return dying.client;
				},
			});
			if (!dying) throw new Error("the holder's client was not wrapped");
			const doomed = dying;
			expect(await holder.acquireSessionClaim?.(ID, file)).toBeFunction();
			await holder.writeText(file, transcript(ID, "seed for the dead blocked writer"));
			const [before] = await db.leases(ID);
			await withContentLock(db, file, async (pid, unlock) => {
				const written = append(holder, file, "lost behind the content lock").catch((err: unknown) => err);
				try {
					await waitForContentLock(db, pid, written);
					doomed.die();
					const waitMs = STALL_LEASE.expiryMs + 5000;
					const started = performance.now();
					const taking = restarted.acquireSessionClaim?.(ID, file, { waitMs });
					taking?.catch(() => undefined);
					await Bun.sleep(3000);
					await unlock();
					const claim = await taking;
					const [after] = await db.leases(ID);
					expect({
						taken: typeof claim,
						withinWait: performance.now() - started < waitMs,
						newHolder: after !== undefined && after.holder !== before?.holder,
					}).toEqual({ taken: "function", withinWait: true, newHolder: true });
					expect((await db.row(file))?.content).not.toContain("lost behind the content lock");
					claim?.();
				} finally {
					doomed.bury();
					await unlock();
					await written;
				}
			});
		}, 60_000);

		it("opens and writes when the lease interval exceeds PostgreSQL's maximum idle timeout", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const holder = await db.open({ lease: { expiryMs: 30 * 24 * 3600 * 1000, heartbeatMs: 10_000 } });
			const file = sessionFile(db);
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			const data = transcript(ID, "stored with a 30-day lease");
			await holder.writeText(file, data);
			expect((await db.row(file))?.content).toBe(data);
			release?.();
		}, 60_000);

		// The two connections must reach backends that keep their own login defaults.
		it.skipIf(POSTGRES_TRANSACTION_POOLER)(
			"keeps the shorter default of the backend that runs the append",
			async () => {
				await using database = await cliDatabase(adapter, url ?? "");
				const name = new URL(database.dsn).pathname.slice(1);
				await database.sql.unsafe(
					`ALTER ROLE CURRENT_USER IN DATABASE ${name} SET idle_in_transaction_session_timeout = 0`,
				);
				await using newer = new SQL(database.dsn);
				await using db = await openLeaseDb(adapter, database.dsn);
				const fence = appendFence(db);
				const limits: Array<{ setting: string; reset_val: string } | undefined> = [];
				let useNewer = false;
				const holder = await db.open({
					wrap: client => {
						const observe = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
							async unsafe(query, values) {
								const answer = await connection.unsafe(query, values);
								if (fence.test(query)) {
									const [setting] = (await connection.unsafe(
										"SELECT setting, reset_val FROM pg_catalog.pg_settings WHERE name = 'idle_in_transaction_session_timeout'",
									)) as Array<{ setting: string; reset_val: string }>;
									limits.push(setting);
								}
								return answer;
							},
						});
						const { reserve: old } = reserveWrapped(client, observe);
						const { reserve: fresh } = reserveWrapped(newer, observe);
						if (!old || !fresh) throw new Error("PostgreSQL test clients must support reserve()");
						return {
							options: client.options,
							unsafe: (query, values) => client.unsafe(query, values),
							transaction: callback => client.transaction(callback),
							reserve: () => (useNewer ? fresh() : old()),
						};
					},
				});
				const file = sessionFile(db);
				const release = await holder.acquireSessionClaim?.(ID, file);
				expect(typeof release).toBe("function");
				await holder.writeText(file, transcript(ID, "seed for two backends"));
				await database.sql.unsafe(
					`ALTER ROLE CURRENT_USER IN DATABASE ${name} SET idle_in_transaction_session_timeout = '700ms'`,
				);
				await append(holder, file, "original default");
				useNewer = true;
				await append(holder, file, "shorter default");
				release?.();
				await holder.drain();
				expect(limits).toEqual([
					{ setting: "10000", reset_val: "0" },
					{ setting: "700", reset_val: "700" },
				]);
			},
			60_000,
		);
	});
}

/** Whether the keys of `T` are exactly `Keys`. */
type ExactKeys<T, Keys extends PropertyKey> = [keyof T] extends [Keys]
	? [Keys] extends [keyof T]
		? true
		: false
	: false;
/**
 * Every option the published factories take, `SqlSessionStorage.create` and `createOnFirstUse` (the package root
 * exports both), by name. None carries SQL text: `table` and `leaseTable` are identifiers the store checks
 * against `IDENT_RE` and `LEASE_IDENT_RE` before it writes them into a statement, and `lease` holds two numbers.
 * That is why the live-holder rows above swap the lease's clock in their client wrapper, not by an option.
 * Adding or removing a key fails `check:types` here: check the new key carries no SQL text, then list it.
 */
type PublishedOptionKey =
	| "client"
	| "adapter"
	| "table"
	| "createTable"
	| "maxBlobBytes"
	| "claims"
	| "leaseTable"
	| "lease"
	| "pgAppendStatementBytes";
type CreateOptions = Parameters<typeof SqlSessionStorage.create>[0];
type FirstUseOptions = Parameters<typeof SqlSessionStorage.createOnFirstUse>[0];

describe("SqlSessionStorage published factory options", () => {
	it("take no SQL text: their keys are exactly the census", () => {
		const census: [
			ExactKeys<CreateOptions, PublishedOptionKey>,
			ExactKeys<FirstUseOptions, PublishedOptionKey>,
			ExactKeys<NonNullable<CreateOptions["lease"]>, "expiryMs" | "heartbeatMs">,
			ExactKeys<NonNullable<FirstUseOptions["lease"]>, "expiryMs" | "heartbeatMs">,
		] = [true, true, true, true];
		expect(census).toEqual([true, true, true, true]);
	});
});
