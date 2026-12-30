/**
 * `releaseHeldClaims` returns within its bound, and an exclusive stop calls `process.exit` right after it, so a
 * lease release it leaves unconfirmed must be said BEFORE it returns: there is no later. These cases hold the
 * release's COMMIT at the server, on PostgreSQL and on MySQL, and read what the store has said when the call
 * returns. PostgreSQL holds it in a deferred trigger that waits for an advisory lock another connection holds;
 * MySQL holds it behind `FLUSH TABLES WITH READ LOCK` from another connection, which keeps every COMMIT waiting.
 * A release that still waits for its claim's last write has sent nothing, and is left to run on either engine.
 */
import { expect, spyOn, test } from "bun:test";
import type {
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import {
	type LeaseDb,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	reserveWrapped,
	STILL,
	transcript,
	until,
} from "./sql-session-lease-fixture";

const ID = "01a1f000-0000-7000-8000-00000000c1d1";
const STOPPED =
	"SqlSessionStorage stopped waiting to release a session lease; whether it was deleted is unknown, and the row expires on its own";
const STOPPED_CODE = "ERR_OMP_LEASE_RELEASE_STOPPED";
const RELEASE_FAILED = "SqlSessionStorage could not release a session lease";
/** The store's release bound with its grace (2 s + 250 ms), with room for a loaded runner. */
const RETURNS_WITHIN_MS = 4000;
/** These cases wait out the store's 2.25 s release bound against a real server: wall-clock waits. */
const SLOW = 60_000;

/** The server holding one transaction's COMMIT, on one engine. */
interface CommitHold extends AsyncDisposable {
	/** On the connection whose transaction just ran the lease DELETE: hold its COMMIT; that connection's id. */
	afterDelete(executor: SqlSessionStorageTransaction): Promise<number>;
	/** Whether the server holds a COMMIT of the connection `id` now. */
	holding(id: number): Promise<boolean>;
	/** Whether the connection `id` has no transaction open, or is gone. */
	ended(id: number): Promise<boolean>;
	/** Let the held COMMIT go on. */
	unlock(): Promise<void>;
}

/**
 * PostgreSQL: a deferred trigger on the lease table waits, inside COMMIT, for an advisory lock this connection
 * holds from now on. Made after the store made its tables.
 */
async function postgresHold(db: LeaseDb): Promise<CommitHold> {
	const locker = new SQL(db.dsn, { max: 1 });
	const wait = `${db.leaseTable}_hold`;
	const key = `pg_catalog.hashtextextended('${db.leaseTable}', 0)`;
	let locked = false;
	const unlock = async (): Promise<void> => {
		if (!locked) return;
		await locker.unsafe(`SELECT pg_catalog.pg_advisory_unlock(${key})`);
		locked = false;
	};
	await db.sql(
		`CREATE FUNCTION ${wait}() RETURNS trigger LANGUAGE plpgsql AS $$ ` +
			`BEGIN PERFORM pg_catalog.pg_advisory_xact_lock(${key}); RETURN NULL; END; $$`,
	);
	await db.sql(
		`CREATE CONSTRAINT TRIGGER hold_release AFTER DELETE ON ${db.leaseTable} ` +
			`DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${wait}()`,
	);
	await locker.unsafe(`SELECT pg_catalog.pg_advisory_lock(${key})`);
	locked = true;
	return {
		async afterDelete(executor) {
			const [row] = (await executor.unsafe("SELECT pg_catalog.pg_backend_pid() AS pid")) as Array<{ pid: number }>;
			return Number(row?.pid);
		},
		async holding(pid) {
			const rows = await db.sql(
				"SELECT pid FROM pg_stat_activity WHERE pid = @1 AND query = 'COMMIT' AND wait_event = 'advisory'",
				[pid],
			);
			return rows.length === 1;
		},
		async ended(pid) {
			const open = await db.sql("SELECT pid FROM pg_stat_activity WHERE pid = @1 AND xact_start IS NOT NULL", [pid]);
			return open.length === 0;
		},
		unlock,
		async [Symbol.asyncDispose]() {
			try {
				await unlock();
			} finally {
				await locker.end();
				try {
					await db.sql(`DROP TRIGGER IF EXISTS hold_release ON ${db.leaseTable}`);
				} finally {
					await db.sql(`DROP FUNCTION IF EXISTS ${wait}()`);
				}
			}
		},
	};
}

/** MySQL: once the release's DELETE ran, `FLUSH TABLES WITH READ LOCK` on another connection holds its COMMIT. */
async function mysqlHold(db: LeaseDb): Promise<CommitHold> {
	const locker = new SQL(db.dsn, { max: 1 });
	let locked = false;
	const unlock = async (): Promise<void> => {
		if (!locked) return;
		await locker.unsafe("UNLOCK TABLES");
		locked = false;
	};
	const committing = async (id: number): Promise<boolean> =>
		(await db.sql("SHOW FULL PROCESSLIST")).some(
			row => Number(row.Id) === id && String(row.Info).toUpperCase().includes("COMMIT"),
		);
	return {
		async afterDelete(executor) {
			const [row] = (await executor.unsafe("SELECT CONNECTION_ID() AS id")) as Array<{ id: number }>;
			await locker.unsafe("FLUSH TABLES WITH READ LOCK");
			locked = true;
			return Number(row?.id);
		},
		holding: committing,
		async ended(id) {
			return !(await committing(id));
		},
		unlock,
		async [Symbol.asyncDispose]() {
			try {
				await unlock();
			} finally {
				await locker.end();
			}
		},
	};
}

const POSTGRES = process.env.OMP_TEST_SQL_POSTGRES_URL;
const MYSQL = process.env.OMP_TEST_SQL_MYSQL_URL;
const ENGINES: ReadonlyArray<{
	adapter: SqlSessionStorageAdapter;
	url: string | undefined;
	skip: boolean;
	hold: (db: LeaseDb) => Promise<CommitHold>;
}> = [
	// The PostgreSQL hold reads one backend's wait and keeps a session-level advisory lock: a direct connection only.
	{ adapter: "postgres", url: POSTGRES, skip: !POSTGRES || POSTGRES_TRANSACTION_POOLER, hold: postgresHold },
	{ adapter: "mysql", url: MYSQL, skip: !MYSQL, hold: mysqlHold },
];

/**
 * `promise`, or a failure naming `what` once `ms` pass first (a wall-clock bound, as these cases' other waits on a
 * real server): a step a case waits for then fails by name, not at the case's timeout.
 */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	const late = Promise.withResolvers<never>();
	const timer = setTimeout(() => late.reject(new Error(`Waited ${ms} ms for ${what}`)), ms);
	try {
		return await Promise.race([promise, late.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/** The warnings among `calls` that say `message` of the session {@link ID}. */
function saidOf(calls: ReadonlyArray<[message: string, context?: Record<string, unknown>]>, message: string) {
	return calls.filter(([text, context]) => text === message && context?.sessionId === ID);
}

/** A store's client from {@link instrumented}, and what it lets a case hold. */
interface InstrumentedClient {
	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient;
	/** `armed`: hold the COMMIT of the next lease DELETE (by `hold`); `gated`: hold the next statement until `open()`. */
	state: { armed: boolean; gated: boolean; hold: CommitHold | undefined };
	/** The connection id of the release whose COMMIT is held. */
	deleted: Promise<number>;
	/** Settles once a statement waits at the gate. */
	gateReached: Promise<void>;
	open(): void;
}

/**
 * A client of the store that, while `state.armed`, has the server hold the COMMIT of the next transaction that runs
 * the lease DELETE (by `state.hold`, set once the store made its tables), and while `state.gated` holds the next
 * statement of any transaction until `open()`.
 */
function instrumented(db: LeaseDb): InstrumentedClient {
	const deleted = Promise.withResolvers<number>();
	const gateReached = Promise.withResolvers<void>();
	const gateOpen = Promise.withResolvers<void>();
	const state = { armed: false, gated: false, hold: undefined as CommitHold | undefined };
	const watch = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (state.gated) {
				state.gated = false;
				gateReached.resolve();
				await gateOpen.promise;
			}
			const answer = await executor.unsafe(query, values);
			const leaseDelete =
				/^DELETE FROM\b/.test(query) && query.includes(db.leaseTable) && query.includes("session_id =");
			if (state.armed && state.hold && leaseDelete) {
				state.armed = false;
				try {
					deleted.resolve(await state.hold.afterDelete(executor));
				} catch (error) {
					deleted.reject(error);
					throw error;
				}
			}
			return answer;
		},
	});
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(watch(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, watch),
	});
	return {
		wrap,
		state,
		deleted: deleted.promise,
		gateReached: gateReached.promise,
		open: gateOpen.resolve,
	};
}

/** A store on `db` through `client` that holds a claim of {@link ID}, its session stored and its lease row written. */
async function claimed(db: LeaseDb, client: InstrumentedClient) {
	const storage = await db.open({ wrap: client.wrap, lease: STILL });
	const file = db.dir.join(`2026-12-28T00-00-00-000Z_${ID}.jsonl`);
	const release = await storage.acquireSessionClaim?.(ID, file);
	if (typeof release !== "function") throw new Error("Expected the store to claim the session");
	await storage.writeText(file, transcript(ID, "owner"));
	await storage.drain();
	// A control: the release below has a row to delete.
	expect(await db.leases(ID)).toHaveLength(1);
	return { storage, file };
}

for (const { adapter, url, skip, hold } of ENGINES) {
	const engineTest = test.skipIf(skip);

	for (const letGo of ["after", "before"] as const) {
		engineTest(
			letGo === "after"
				? `releaseHeldClaims says a release whose COMMIT ${adapter} holds past its bound is unconfirmed before it returns, once`
				: `releaseHeldClaims says nothing of a release whose COMMIT ${adapter} lets go within its bound, which deletes the row`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const client = instrumented(db);
				const { storage } = await claimed(db, client);
				await using held = await hold(db);
				client.state.hold = held;
				using warn = spyOn(logger, "warn").mockImplementation(() => {});
				client.state.armed = true;
				const started = performance.now();
				const releasing = storage.releaseHeldClaims!();
				void releasing.catch(() => undefined);
				const id = await within(client.deleted, RETURNS_WITHIN_MS, "the release's lease DELETE");
				// Well inside the 2.25 s bound, so a COMMIT let go here finishes before it.
				await until(() => held.holding(id), 1500, { what: "the server to hold the release's COMMIT" });
				if (letGo === "before") await held.unlock();
				await within(releasing, RETURNS_WITHIN_MS, "releaseHeldClaims to return");
				const elapsedMs = performance.now() - started;
				// Read in the same turn the call returned in: what an exclusive stop's `process.exit` would leave said.
				const atReturn = saidOf(warn.mock.calls, STOPPED).map(([, context]) => context?.code);
				if (letGo === "before") {
					expect({ atReturn, leases: await db.leases(ID) }).toEqual({ atReturn: [], leases: [] });
				} else {
					// A control in the same read: the outcome is still unknown when the call returns, as the row the
					// release would delete is still there.
					const leases = (await db.leases(ID)).length;
					expect({ atReturn, withinBound: elapsedMs < RETURNS_WITHIN_MS, leases }).toEqual({
						atReturn: [STOPPED_CODE],
						withinBound: true,
						leases: 1,
					});
					await held.unlock();
				}
				await until(() => held.ended(id), 10_000, { what: "the held release's transaction to end" });
				await storage.drain();
				// One event, one line: the release's own bound, and the late answer of its COMMIT, say it no more.
				expect({
					stopped: saidOf(warn.mock.calls, STOPPED).length,
					failed: saidOf(warn.mock.calls, RELEASE_FAILED).length,
				}).toEqual({
					stopped: letGo === "after" ? 1 : 0,
					failed: 0,
				});
			},
			SLOW,
		);
	}

	engineTest(
		`releaseHeldClaims leaves a ${adapter} release that waits for its claim's last write to run, and the write's lease is freed`,
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			const client = instrumented(db);
			const { storage, file } = await claimed(db, client);
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			// The last write stops before its first statement reaches the server, past the call's bound.
			client.state.gated = true;
			const writing = storage.writeText(file, transcript(ID, "the last write"));
			void writing.catch(() => undefined);
			await within(client.gateReached, RETURNS_WITHIN_MS, "the last write at the gate");
			try {
				await within(storage.releaseHeldClaims!(), RETURNS_WITHIN_MS, "releaseHeldClaims to return");
				// A control: the release waited for the write through the whole bound, which has not landed.
				expect((await db.row(file))?.content).toBe(transcript(ID, "owner"));
				// It has sent nothing, so nothing was stopped and nothing is said.
				expect(saidOf(warn.mock.calls, STOPPED)).toEqual([]);
			} finally {
				client.open();
			}
			await within(writing, RETURNS_WITHIN_MS, "the last write to land");
			await storage.drain();
			expect({
				stored: (await db.row(file))?.content,
				leases: await db.leases(ID),
				stopped: saidOf(warn.mock.calls, STOPPED).length,
				failed: saidOf(warn.mock.calls, RELEASE_FAILED).length,
			}).toEqual({ stored: transcript(ID, "the last write"), leases: [], stopped: 0, failed: 0 });
		},
		SLOW,
	);
}
