/**
 * A PostgreSQL lease release stops at its own deadline: the caller returns, the release sends nothing more, and
 * it starts the close of the connection it holds. A close does not establish that the backend's transaction
 * ended — PostgreSQL reads a gone client only where the backend next touches its socket — so these cases assert
 * what the store does, and wait for the server where they read it. They run against a real server, since no
 * fake clock drives a socket's close.
 */
import { expect, spyOn, test } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { assistant } from "../helpers/refusing-session-stores";
import {
	type LeaseDb,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	STILL,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

const POSTGRES = process.env.OMP_TEST_SQL_POSTGRES_URL;
// The release cases observe the backend of the client's own connection closing directly.
const postgresTest = test.skipIf(!POSTGRES || POSTGRES_TRANSACTION_POOLER);
const SEED = "already stored";
const FINAL = "terminal reply";
const BACKEND_PID = "SELECT pg_catalog.pg_backend_pid() AS pid";
const STOPPED =
	"SqlSessionStorage stopped waiting to release a session lease; whether it was deleted is unknown, and the row expires on its own";
/**
 * For a case that waits out the store's 2.25 s lease release bound. These cases run against a real server: their
 * waits are wall-clock bounds, since no fake clock drives PostgreSQL's idle timeout or a socket's close.
 */
const SLOW = 60_000;

/** How many transactions the backend `pid` has open (0 once it ended them or is gone). */
async function openTransactions(db: LeaseDb, pid: number): Promise<number> {
	return (await db.sql("SELECT pid FROM pg_stat_activity WHERE pid = @1 AND xact_start IS NOT NULL", [pid])).length;
}

/** The statement a PostgreSQL lease release sends before its DELETE: the DELETE's own bound. */
const RELEASE_BOUND = "SET LOCAL statement_timeout = 2000";

/**
 * A client whose lease release pauses at one statement until `proceed` (its transaction left idle, as a stalled
 * client's), reporting its backend's PID, then sends it; its `close()` there closes the connection but does not
 * report that it did until `unstall`, as a stalled driver's could. Where it pauses (`state.pauseAt`):
 * - `delete`: before its DELETE reaches the server;
 * - `settings`: before {@link RELEASE_BOUND}, the statement that comes before the DELETE;
 * - `commit`: after its COMMIT has landed, before the answer reaches the store;
 * - `rollback`: its DELETE fails with a real statement timeout (SQLSTATE 57014, in `state.deleteFailure`), and the
 *   pause comes before the ROLLBACK the store then sends.
 * With `state.closeLater`, that close ends the connection only at `unstall`, as a wrapper that defers its close
 * could. With `state.appendDelayMs`, an append waits that long before it reaches the server. `answered` settles once
 * the paused statement has failed or landed (`state.pausedOutcome`) and the store has seen its answer;
 * `state.lateQueries` are the statements the store sent on that connection after it, and `state.pausedCloses` the
 * calls of its `close()` from the pause on.
 */
function pausingRelease(db: LeaseDb) {
	const reached = Promise.withResolvers<{ pid: number; at: number }>();
	const proceed = Promise.withResolvers<void>();
	const answered = Promise.withResolvers<void>();
	const stalled = Promise.withResolvers<void>();
	const deleteLease = `DELETE FROM "public".${db.leaseTable} WHERE session_id = `;
	const state = {
		appendDelayMs: 0,
		appendForwardedAt: 0,
		closeLater: false,
		lateQueries: [] as string[],
		pausedOutcome: "unsent" as "unsent" | "landed" | "failed",
		pauseAt: "delete" as "delete" | "settings" | "commit" | "rollback",
		deleteFailure: undefined as unknown,
		pausedCloses: 0,
		/** Whether the store handed a connection back to the pool after it asked to close it. */
		releasedAfterClose: false,
	};
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: client.unsafe.bind(client),
		transaction: client.transaction.bind(client),
		async reserve() {
			const connection = await client.reserve!();
			let paused = false;
			let ranDelete = false;
			let deletePid = 0;
			let closeCalled = false;
			return {
				close: () => {
					closeCalled = true;
					if (!paused) return connection.close();
					state.pausedCloses++;
					if (state.closeLater) void stalled.promise.then(() => connection.close());
					else void connection.close();
					return stalled.promise;
				},
				release: () => {
					if (closeCalled) state.releasedAfterClose = true;
					return connection.release();
				},
				async unsafe(query, values) {
					if (state.appendDelayMs > 0 && query.startsWith("WITH size AS MATERIALIZED")) {
						await Bun.sleep(state.appendDelayMs);
						state.appendForwardedAt = performance.now();
					}
					if (paused) {
						state.lateQueries.push(query);
						return connection.unsafe(query, values);
					}
					if (query.startsWith(deleteLease)) {
						ranDelete = true;
						if (state.pauseAt === "rollback") {
							// Read before the timeout aborts the transaction, after which no statement but its end runs.
							const [row] = (await connection.unsafe(BACKEND_PID)) as Array<{ pid: number }>;
							deletePid = row.pid;
							await connection.unsafe("SET LOCAL statement_timeout = '10ms'");
							try {
								await connection.unsafe("SELECT pg_catalog.pg_sleep(0.25)");
							} catch (error) {
								state.deleteFailure = error;
								throw error;
							}
							throw new Error("PostgreSQL did not enforce the statement timeout");
						}
					}
					const pauseHere =
						state.pauseAt === "delete"
							? query.startsWith(deleteLease)
							: state.pauseAt === "settings"
								? query === RELEASE_BOUND
								: ranDelete && query === (state.pauseAt === "commit" ? "COMMIT" : "ROLLBACK");
					if (!pauseHere) return connection.unsafe(query, values);
					paused = true;
					if (state.pauseAt === "commit") {
						const [row] = (await connection.unsafe(BACKEND_PID)) as Array<{ pid: number }>;
						const answer = await connection.unsafe(query, values);
						reached.resolve({ pid: row.pid, at: performance.now() });
						await proceed.promise;
						setTimeout(answered.resolve, 0);
						return answer;
					}
					const pid =
						state.pauseAt === "rollback"
							? deletePid
							: ((await connection.unsafe(BACKEND_PID)) as Array<{ pid: number }>)[0].pid;
					reached.resolve({ pid, at: performance.now() });
					await proceed.promise;
					try {
						const answer = await connection.unsafe(query, values);
						state.pausedOutcome = "landed";
						return answer;
					} catch (error) {
						state.pausedOutcome = "failed";
						throw error;
					} finally {
						// A macrotask: the store's own handling of the answer runs first.
						setTimeout(answered.resolve, 0);
					}
				},
			};
		},
	});
	return {
		wrap,
		state,
		reached: reached.promise,
		proceed: proceed.resolve,
		unstall: stalled.resolve,
		answered: answered.promise,
	};
}

/**
 * `promise`, or a failure naming `what` once `ms` pass first (a wall-clock bound, as the file's other waits on a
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

async function seededManager(
	db: LeaseDb,
	wrap: (client: SqlSessionStorageClient) => SqlSessionStorageClient,
	lease = STILL,
) {
	const storage = await db.open({ wrap, lease });
	const manager = SessionManager.create(db.dir.path(), db.dir.join("child"), storage, { suppressBreadcrumb: true });
	manager.appendMessage(userTurn(SEED));
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a session path");
	return { storage, manager, file };
}

postgresTest(
	"releaseHeldClaims stops a lease DELETE left idle in transaction at its own bound, without waiting for a close that never settles",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const release = pausingRelease(db);
		const { storage, manager } = await seededManager(db, release.wrap);
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		// The release waits for this append to land first, so its own bound starts about 1.5 s after this call's: it
		// reaches the DELETE with about 750 ms to spare before this call's 2.25 s bound, and its own bound ends about
		// 3.75 s from now, after the 750 ms the check below allows once this call returns.
		release.state.appendDelayMs = 1500;
		manager.appendMessage(assistant(FINAL));
		const releasing = storage.releaseHeldClaims!();
		try {
			const { pid, at } = await within(release.reached, 4000, "the lease DELETE, before releaseHeldClaims' bound");
			expect(release.state.appendForwardedAt).toBeGreaterThan(0);
			expect(at).toBeGreaterThanOrEqual(release.state.appendForwardedAt);
			expect(
				await Promise.race([releasing.then(() => "released"), Bun.sleep(4000).then(() => "still waiting")]),
			).toBe("released");
			// Said by the time this call returned, not later. At an exclusive stop's `process.exit` there is no
			// later, and an unconfirmed outcome nobody is told of is a silent one.
			expect(warn.mock.calls.map(([message]) => message)).toContain(STOPPED);
			// Only this call's own stop ends the transaction this soon: the release's bound runs about 1.5 s
			// longer. It reaches this release because the release already holds a connection; one still waiting
			// for its claim's writes is left to run, so a final write that succeeds still frees the lease.
			await until(async () => (await openTransactions(db, pid)) === 0, 750, {
				what: "the paused lease DELETE's transaction to end",
			});
		} finally {
			release.proceed();
			// After the bounded checks: a store that waits for the close can then finish, and so can the cleanup.
			release.unstall();
		}
		// The store's DELETE then meets the connection the stop closed: that is no lost connection.
		await within(release.answered, 3000, "the late DELETE's answer");
		// Said once: the later rejection of the delete must not repeat it.
		expect(warn.mock.calls.filter(([message]) => message === STOPPED)).toHaveLength(1);
		expect(warn.mock.calls.map(([message]) => message)).not.toContain(
			"SqlSessionStorage could not release a session lease",
		);
		await manager.close().catch(() => undefined);
	},
	SLOW,
);

postgresTest(
	"a session close stops its lease DELETE left idle in transaction at the release bound, without waiting for a close that never settles",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const release = pausingRelease(db);
		const { manager } = await seededManager(db, release.wrap);
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const closing = manager.close();
		try {
			const { pid } = await within(release.reached, 4000, "the lease DELETE");
			expect(await Promise.race([closing.then(() => "closed"), Bun.sleep(4000).then(() => "still waiting")])).toBe(
				"closed",
			);
			// Stopped before the DELETE goes on: it can never commit after a later claim of this session.
			await until(async () => (await openTransactions(db, pid)) === 0, 750, {
				what: "the paused lease DELETE's transaction to end",
			});
		} finally {
			release.proceed();
			release.unstall();
		}
		await within(release.answered, 3000, "the late DELETE's answer");
		expect(warn.mock.calls.map(([message]) => message)).toContain(STOPPED);
	},
	SLOW,
);

postgresTest(
	"a stopped lease release sends no COMMIT through a client whose close leaves the connection open, so its DELETE never lands",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const release = pausingRelease(db);
		release.state.closeLater = true;
		const { manager } = await seededManager(db, release.wrap);
		const sessionId = manager.getSessionId();
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const closing = manager.close();
		let pid = 0;
		try {
			({ pid } = await within(release.reached, 4000, "the lease DELETE"));
			expect(await Promise.race([closing.then(() => "closed"), Bun.sleep(4000).then(() => "still waiting")])).toBe(
				"closed",
			);
			// The release has stopped and returned; the connection is still open, and the DELETE goes on now.
			release.proceed();
			await within(release.answered, 3000, "the late DELETE's answer");
			// The DELETE ran on a live transaction, and the store sent no COMMIT after it.
			expect(release.state.pausedOutcome).toBe("landed");
			expect(await openTransactions(db, pid)).toBe(1);
			expect(release.state.lateQueries.filter(query => query === "COMMIT")).toEqual([]);
		} finally {
			release.proceed();
			// The deferred close ends the connection, and the uncommitted DELETE with its transaction.
			release.unstall();
		}
		await until(async () => (await openTransactions(db, pid)) === 0, 3000, {
			what: "the stopped DELETE's transaction to end",
		});
		expect(await db.leases(sessionId)).toHaveLength(1);
	},
	SLOW,
);

postgresTest(
	"a lease release stopped while its COMMIT answer is on the way leaves the connection to its close, out of the pool",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const release = pausingRelease(db);
		release.state.pauseAt = "commit";
		release.state.closeLater = true;
		const { manager } = await seededManager(db, release.wrap);
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const closing = manager.close();
		try {
			await within(release.reached, 4000, "the lease release's COMMIT");
			expect(await Promise.race([closing.then(() => "closed"), Bun.sleep(4000).then(() => "still waiting")])).toBe(
				"closed",
			);
			// The close's drain stops waiting at the release bound (see `drainSettled`), and the release's own bound,
			// which starts once its DELETE is on the connection, is what stops it: the COMMIT's answer is let through
			// only once that stop is said.
			await until(async () => warn.mock.calls.some(([message]) => message === STOPPED), 3000, {
				what: "the lease release's stop",
			});
			// The COMMIT's answer reaches the store after its stop started the connection's close.
			release.proceed();
			await within(release.answered, 3000, "the COMMIT's answer");
			// The stop closed this connection, and the store never handed it back to the pool afterwards. Both
			// halves are asserted: a release that asked for no close at all would satisfy the second alone.
			expect(release.state.pausedCloses).toBe(1);
			expect(release.state.releasedAfterClose).toBe(false);
		} finally {
			release.proceed();
			release.unstall();
		}
	},
	SLOW,
);

postgresTest(
	"a lease release stopped before it sends its DELETE sends none, through a client whose close leaves the connection open",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const release = pausingRelease(db);
		release.state.pauseAt = "settings";
		release.state.closeLater = true;
		const { manager } = await seededManager(db, release.wrap);
		const sessionId = manager.getSessionId();
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const closing = manager.close();
		let pid = 0;
		try {
			({ pid } = await within(release.reached, 4000, "the statement before the lease DELETE"));
			expect(await Promise.race([closing.then(() => "closed"), Bun.sleep(4000).then(() => "still waiting")])).toBe(
				"closed",
			);
			// The release has stopped and returned; the connection is still open, and the statement before the
			// DELETE answers now. The store sends nothing after it.
			release.proceed();
			await within(release.answered, 3000, "the answer of the statement before the DELETE");
			expect(release.state.pausedOutcome).toBe("landed");
			expect(release.state.lateQueries).toEqual([]);
		} finally {
			release.proceed();
			release.unstall();
		}
		await until(async () => (await openTransactions(db, pid)) === 0, 3000, {
			what: "the stopped release's transaction to end",
		});
		expect(await db.leases(sessionId)).toHaveLength(1);
	},
	SLOW,
);

postgresTest(
	"a lease release stopped while its ROLLBACK waits neither reports the connection its stop closed nor closes it again",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const release = pausingRelease(db);
		release.state.pauseAt = "rollback";
		const { manager } = await seededManager(db, release.wrap);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const closing = manager.close();
		try {
			await within(release.reached, 4000, "the ROLLBACK after the lease DELETE's statement timeout");
			expect(release.state.deleteFailure).toMatchObject({ errno: "57014" });
			expect(await Promise.race([closing.then(() => "closed"), Bun.sleep(4000).then(() => "still waiting")])).toBe(
				"closed",
			);
			// The stop closed the connection: the ROLLBACK reaches a closed connection now, and fails.
			release.proceed();
			await within(release.answered, 3000, "the ROLLBACK's answer");
			expect(release.state.pausedOutcome).toBe("failed");
		} finally {
			release.proceed();
			release.unstall();
		}
		expect(release.state.pausedCloses).toBe(1);
	},
	SLOW,
);
