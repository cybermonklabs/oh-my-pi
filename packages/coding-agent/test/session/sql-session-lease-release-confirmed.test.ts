/**
 * PostgreSQL lease releases after a final append, across a same-store claim, and while a COMMIT is in flight.
 * These tests need a server to observe durable writes, lease ownership, and transaction locks.
 */
import { expect, test } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { assistant } from "../helpers/refusing-session-stores";
import {
	type LeaseDb,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	reserveWrapped,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

const POSTGRES = process.env.OMP_TEST_SQL_POSTGRES_URL;
// The tests observe individual PostgreSQL backends and use a session-level lock.
const postgresTest = test.skipIf(!POSTGRES || POSTGRES_TRANSACTION_POOLER);
const SLOW = 60_000;
const FINAL = "terminal reply after the append gate";
const RELEASE_SETTINGS = "SET LOCAL statement_timeout = 2000";
const BACKEND_PID = "SELECT pg_catalog.pg_backend_pid() AS pid";

// The release uses a real timer while PostgreSQL is serving these queries.
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	const late = Promise.withResolvers<never>();
	const timer = setTimeout(() => late.reject(new Error(`Waited ${ms} ms for ${what}`)), ms);
	try {
		return await Promise.race([promise, late.promise]);
	} finally {
		clearTimeout(timer);
	}
}

async function seededManager(db: LeaseDb, wrap: (client: SqlSessionStorageClient) => SqlSessionStorageClient) {
	const storage = await db.open({ wrap });
	const manager = SessionManager.create(db.dir.path(), db.dir.join("child"), storage, { suppressBreadcrumb: true });
	manager.appendMessage(userTurn("already stored"));
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a session path");
	return { storage, manager, file };
}

function pauseAppend(db: LeaseDb) {
	const gate = Promise.withResolvers<void>();
	const reached = Promise.withResolvers<{ forwarded: Promise<SqlSessionStorageResult> }>();
	const deleteLease = `DELETE FROM "public".${db.leaseTable} WHERE session_id = `;
	let armed = false;
	let deletes = 0;
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: client.unsafe.bind(client),
		transaction: client.transaction.bind(client),
		...reserveWrapped(client, connection => ({
			unsafe(query, values) {
				if (query.startsWith(deleteLease)) deletes++;
				if (armed && query.startsWith("WITH size AS MATERIALIZED")) {
					armed = false;
					const forwarded = gate.promise.then(() => connection.unsafe(query, values));
					reached.resolve({ forwarded });
					return forwarded;
				}
				return connection.unsafe(query, values);
			},
		})),
	});
	return {
		wrap,
		arm: () => {
			armed = true;
		},
		reached: reached.promise,
		open: gate.resolve,
		get deletes() {
			return deletes;
		},
	};
}

async function claimAfterFinalAppend(openBeforeBound: boolean) {
	await using db = await openLeaseDb("postgres", POSTGRES!);
	const append = pauseAppend(db);
	const { storage, manager, file } = await seededManager(db, append.wrap);
	const id = manager.getSessionId();
	const second = await db.open();
	append.arm();
	manager.appendMessage(assistant(FINAL));
	const flushed = manager.flush();
	void flushed.catch(() => undefined);
	try {
		const { forwarded } = await within(append.reached, 4000, "the final append at the gate");
		const releasing = within(storage.releaseHeldClaims!(), 4000, "releaseHeldClaims to return");
		// The control holds the append across part of the real release window.
		await (openBeforeBound ? Promise.race([releasing, Bun.sleep(500)]) : releasing);
		return await within(
			(async () => {
				append.open();
				await forwarded;
				await flushed;
				const persisted = (await db.row(file))?.content.includes(FINAL);
				const claim = await second.acquireSessionClaim?.(id, file, { waitMs: 4000 });
				await releasing;
				return { persisted, claim: typeof claim, deletes: append.deletes };
			})(),
			5000,
			"the final append to commit and another store to acquire the session",
		);
	} finally {
		append.open();
		await flushed.catch(() => undefined);
		await manager.close().catch(() => undefined);
	}
}

postgresTest(
	"releases the lease after a final append that commits after releaseHeldClaims returns",
	async () => {
		const outcome = await claimAfterFinalAppend(false);
		// A durable append with zero DELETEs and a refused claim means the release stranded the lease.
		expect(outcome).toEqual({ persisted: true, claim: "function", deletes: 1 });
	},
	SLOW,
);

postgresTest(
	"releases the lease when the final append commits before the release bound",
	async () => {
		const outcome = await claimAfterFinalAppend(true);
		// A failure here would show the probe cannot complete an ordinary release before the deadline.
		expect(outcome).toEqual({ persisted: true, claim: "function", deletes: 1 });
	},
	SLOW,
);

/**
 * THIS store releases a claim and claims the same session again while the release is paused at the statement
 * before its DELETE. With `openBeforeReclaim` the pause ends at once, inside the release bound, so the DELETE is
 * sent and commits before the claim; without it the pause outlasts the bound, which stops the release before it
 * sends the DELETE. Two witnesses on the lease table tell which: a statement trigger that runs before each DELETE
 * statement and takes a value of a sequence, which no rollback gives back (`deletesRun`, every DELETE that ran,
 * committed or not), and one that runs after each DELETE statement and writes a row, which a rollback takes back
 * (`committedDeletes`). With `plantRollback`, the test itself runs a DELETE of the lease rows and rolls it back once
 * the reclaim holds the session, the case the first witness exists for.
 */
async function reclaimBeforeTheDeleteLands(lagMs = 0, openBeforeReclaim = false, plantRollback = false) {
	await using db = await openLeaseDb("postgres", POSTGRES!);
	const deleteGate = pauseBeforeLeaseDelete(lagMs);
	const { storage, manager, file } = await seededManager(db, deleteGate.wrap);
	const id = manager.getSessionId();
	const committed = `public.${db.leaseTable}_dw`;
	const ran = `public.${db.leaseTable}_dr`;
	await db.sql(`CREATE SEQUENCE ${ran}`);
	await db.sql(
		`CREATE FUNCTION ${ran}() RETURNS trigger LANGUAGE plpgsql AS $$ ` +
			`BEGIN PERFORM nextval('${ran}'); RETURN NULL; END; $$`,
	);
	await db.sql(
		`CREATE TRIGGER lease_delete_ran BEFORE DELETE ON public.${db.leaseTable} ` +
			`FOR EACH STATEMENT EXECUTE FUNCTION ${ran}()`,
	);
	await db.sql(`CREATE TABLE ${committed} (seen integer NOT NULL)`);
	await db.sql(
		`CREATE FUNCTION ${committed}() RETURNS trigger LANGUAGE plpgsql AS $$ ` +
			`BEGIN INSERT INTO ${committed} VALUES (1); RETURN NULL; END; $$`,
	);
	await db.sql(
		`CREATE TRIGGER lease_delete_witness AFTER DELETE ON public.${db.leaseTable} ` +
			`FOR EACH STATEMENT EXECUTE FUNCTION ${committed}()`,
	);
	const deletesRun = async () => {
		const [row] = await db.sql(`SELECT CASE WHEN is_called THEN last_value ELSE 0 END::int AS n FROM ${ran}`);
		if (!row) throw new Error("UNKNOWN: the witness of DELETE statements that ran returned no count");
		return Number(row.n);
	};
	const committedDeletes = async () => {
		const [row] = await db.sql(`SELECT count(*)::int AS n FROM ${committed}`);
		if (!row) throw new Error("UNKNOWN: the witness of committed DELETE statements returned no count");
		return Number(row.n);
	};
	// The server's own count of rows deleted, which counts rolled-back deletes too, read for the record only: it
	// reaches other sessions only once the deleting one reports its statistics, and it counts rows, not statements.
	const rowsDeleted = async () => {
		await db.sql("SELECT pg_catalog.pg_stat_clear_snapshot()");
		const [row] = await db.sql(
			"SELECT n_tup_del::int AS n FROM pg_catalog.pg_stat_user_tables WHERE relid = @1::regclass",
			[`public.${db.leaseTable}`],
		);
		return row ? Number(row.n) : undefined;
	};
	expect({ ran: await deletesRun(), committed: await committedDeletes() }).toEqual({ ran: 0, committed: 0 });
	const rowsDeletedBefore = await rowsDeleted();
	const releasing = within(storage.releaseHeldClaims!(), 8000, "releaseHeldClaims to return");
	void releasing.catch(() => undefined);
	try {
		const pid = await within(deleteGate.reached, 4000, "the statement before the lease DELETE");
		// The release is past the point where the store forgets the claim, so this is a new acquisition and
		// writes a holder of its own. It waits for the release in flight (`LeaseClaim.after`), which the gate
		// holds until the release's own bound stops it, about 2250 ms after it started; so the claim's 4000 ms
		// start when the release ends, not at the gate, where they would leave the claim only what the release
		// did not use.
		if (openBeforeReclaim) deleteGate.open();
		const claiming = storage.acquireSessionClaim!(id, file);
		await releasing;
		const again = await within(claiming, 4000, "the same store to claim again");
		const [row] = await db.leases(id);
		// Whatever the earlier release's statement does once the gate opens, its transaction then ends.
		deleteGate.open();
		await until(async () => (await openTransactions(db, pid)) === 0, 10_000, {
			what: "the earlier release's transaction to end",
		});
		await releasing;
		if (plantRollback) {
			// The statistics flush makes the rolled-back delete reach `rowsDeleted` at once (PostgreSQL 15 and later).
			await db.sql(
				`DO $$ BEGIN BEGIN DELETE FROM public.${db.leaseTable}; ` +
					`RAISE EXCEPTION USING ERRCODE = 'ZX001', MESSAGE = 'the test rolls its DELETE back'; ` +
					"EXCEPTION WHEN SQLSTATE 'ZX001' THEN NULL; END; " +
					"IF current_setting('server_version_num')::int >= 150000 THEN " +
					"PERFORM pg_catalog.pg_stat_force_next_flush(); END IF; END; $$",
			);
		}
		const after = await db.leases(id);
		const counts = { ran: await deletesRun(), committed: await committedDeletes() };
		const rowsDeletedAfter = await rowsDeleted();
		process.stdout.write(
			`${JSON.stringify({ openBeforeReclaim, plantRollback, ...counts, rowsDeletedBefore, rowsDeletedAfter })}\n`,
		);
		again?.();
		return { reclaimed: typeof again, holderBefore: String(row?.holder), after, ...counts };
	} finally {
		deleteGate.open();
		await manager.close().catch(() => undefined);
		await db.sql(`DROP TRIGGER IF EXISTS lease_delete_witness ON public.${db.leaseTable}`);
		await db.sql(`DROP TRIGGER IF EXISTS lease_delete_ran ON public.${db.leaseTable}`);
		await db.sql(`DROP FUNCTION IF EXISTS ${committed}()`);
		await db.sql(`DROP FUNCTION IF EXISTS ${ran}()`);
		await db.sql(`DROP TABLE IF EXISTS ${committed}`);
		await db.sql(`DROP SEQUENCE IF EXISTS ${ran}`);
	}
}

postgresTest(
	"a same-store reclaim while its release waits past the bound claims again, and the release sends no DELETE",
	async () => {
		const { reclaimed, holderBefore, after, ran, committed } = await reclaimBeforeTheDeleteLands();
		// The same store did claim the session again.
		expect(reclaimed).toBe("function");
		// The bound stopped the release at the statement before its DELETE: no DELETE ran, committed or rolled back,
		// before the claim or after it. So this row pins that a claim waits for the release in flight
		// (`LeaseClaim.after`) and keeps its row, not a late DELETE. No product path commits a DELETE after a newer
		// claim's row exists: the claim writes the same primary key, so it waits for the DELETE's transaction to end
		// first. A DELETE whose COMMIT lands after its release returned is the "close lands after the lock is
		// released" row below.
		expect({ ran, committed }).toEqual({ ran: 0, committed: 0 });
		expect(after.map(lease => lease.holder)).toEqual([holderBefore]);
	},
	SLOW,
);

postgresTest(
	"a same-store reclaim after its release's DELETE committed inside the bound claims again with a row of its own",
	async () => {
		const { reclaimed, holderBefore, after, ran, committed } = await reclaimBeforeTheDeleteLands(0, true);
		expect(reclaimed).toBe("function");
		// A control for both witnesses: the DELETE that ran and committed inside the bound is the one each counts.
		expect({ ran, committed }).toEqual({ ran: 1, committed: 1 });
		expect(after.map(lease => lease.holder)).toEqual([holderBefore]);
	},
	SLOW,
);

postgresTest(
	"the witness of DELETE statements that ran counts a lease DELETE the server ran and rolled back",
	async () => {
		const { reclaimed, holderBefore, after, ran, committed } = await reclaimBeforeTheDeleteLands(0, false, true);
		expect(reclaimed).toBe("function");
		// A control for the no-DELETE row above: a DELETE that ran and was rolled back leaves no committed trace,
		// and the reclaim's row, but the witness that row reads still counts it.
		expect({ ran, committed }).toEqual({ ran: 1, committed: 0 });
		expect(after.map(lease => lease.holder)).toEqual([holderBefore]);
	},
	SLOW,
);

postgresTest(
	"a same-store reclaim queued behind a held release still claims when the claim itself runs late",
	async () => {
		const { reclaimed, holderBefore, after } = await reclaimBeforeTheDeleteLands(2500);
		// A refused or timed-out claim would mean the claim's budget was spent waiting for the release.
		expect(reclaimed).toBe("function");
		expect(after.map(lease => lease.holder)).toEqual([holderBefore]);
	},
	SLOW,
);

async function openTransactions(db: LeaseDb, pid: number): Promise<number> {
	return (await db.sql("SELECT pid FROM pg_stat_activity WHERE pid = @1 AND xact_start IS NOT NULL", [pid])).length;
}

/**
 * Pause the first lease release at the statement before its DELETE until `open`. With `lagMs`, the first statement
 * any reserved connection sends after the pause waits that long first: a loaded node, where the reclaim that
 * follows the release runs late.
 */
function pauseBeforeLeaseDelete(lagMs = 0) {
	const reached = Promise.withResolvers<number>();
	const gate = Promise.withResolvers<void>();
	let paused = false;
	let lag = lagMs;
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: client.unsafe.bind(client),
		transaction: client.transaction.bind(client),
		...reserveWrapped(client, connection => ({
			async unsafe(query, values) {
				if (paused && lag > 0) {
					const ms = lag;
					lag = 0;
					await Bun.sleep(ms);
				}
				if (paused || query !== RELEASE_SETTINGS) return connection.unsafe(query, values);
				paused = true;
				const [row] = (await connection.unsafe(BACKEND_PID)) as Array<{ pid: number }>;
				const answer = await connection.unsafe(query, values);
				reached.resolve(row.pid);
				await gate.promise;
				return answer;
			},
		})),
	});
	return { wrap, reached: reached.promise, open: gate.resolve };
}

async function claimAcrossLeaseDelete(openBeforeClaim: boolean) {
	await using db = await openLeaseDb("postgres", POSTGRES!);
	const deleteGate = pauseBeforeLeaseDelete();
	const { storage, manager, file } = await seededManager(db, deleteGate.wrap);
	const id = manager.getSessionId();
	const readVersion = async () => {
		const [row] = await db.sql(`SELECT holder, xmin::text AS version FROM ${db.leaseTable} WHERE session_id = @1`, [
			id,
		]);
		if (!row) throw new Error("The claim did not write a lease row");
		return row;
	};
	const first = await readVersion();
	const releasing = within(storage.releaseHeldClaims!(), 4000, "releaseHeldClaims to return");
	void releasing.catch(() => undefined);
	try {
		const pid = await within(deleteGate.reached, 4000, "the statement before the lease DELETE");
		const transactionEnded = () =>
			until(async () => (await openTransactions(db, pid)) === 0, 10_000, {
				what: "the first release's transaction to end",
			});
		if (openBeforeClaim) {
			deleteGate.open();
			await transactionEnded();
		}
		await releasing;
		const claim = await within(
			storage.acquireSessionClaim!(id, file),
			4000,
			"the same store to claim the session again",
		);
		// A refused claim would mean the old release still prevents this store from reclaiming the session.
		expect(claim).toBeFunction();
		const second = await readVersion();
		// A reused row version would mean this call did not install a new claim on the server.
		expect(second.version).not.toBe(first.version);
		deleteGate.open();
		await transactionEnded();
		return { leases: await db.leases(id), holder: second.holder };
	} finally {
		deleteGate.open();
		await manager.close().catch(() => undefined);
	}
}

postgresTest(
	"a lease DELETE sent after a newer claim leaves that claim's row in place",
	async () => {
		const { leases, holder } = await claimAcrossLeaseDelete(false);
		// Losing the row means the earlier DELETE matched the newer claim. The release-stop member
		// passes by skipping the DELETE, which the final-append test above detects.
		expect(leases).toHaveLength(1);
		// A different holder would mean the newer claim lost ownership.
		expect(leases[0]?.holder).toBe(String(holder));
	},
	SLOW,
);

postgresTest(
	"a newer claim leaves its row after the previous lease DELETE finishes first",
	async () => {
		const { leases, holder } = await claimAcrossLeaseDelete(true);
		// A missing row here would mean a normal second claim failed after a completed release.
		expect(leases).toHaveLength(1);
		// A different holder would mean the row belongs to another claim.
		expect(leases[0]?.holder).toBe(String(holder));
	},
	SLOW,
);

interface CommitAnswer {
	command?: string;
	errorCode?: string;
	statementTimedOut: boolean;
	elapsedMs: number;
}

function observeLeaseCommit(db: LeaseDb) {
	const reached = Promise.withResolvers<{ pid: number; answered: Promise<CommitAnswer> }>();
	const deleteLease = `DELETE FROM "public".${db.leaseTable} WHERE session_id = `;
	let observed = false;
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: client.unsafe.bind(client),
		transaction: client.transaction.bind(client),
		...reserveWrapped(client, connection => {
			let releasePid: number | undefined;
			return {
				async unsafe(query, values) {
					if (!observed && query.startsWith(deleteLease)) {
						const [row] = (await connection.unsafe(BACKEND_PID)) as Array<{ pid: number }>;
						releasePid = row.pid;
					}
					if (query !== "COMMIT" || releasePid === undefined) return connection.unsafe(query, values);
					observed = true;
					const started = performance.now();
					const commit = connection.unsafe(query, values);
					const elapsed = () => Math.round(performance.now() - started);
					reached.resolve({
						pid: releasePid,
						answered: commit.then(
							result => ({ command: result.command, elapsedMs: elapsed(), statementTimedOut: false }),
							(error: { code?: string; errno?: string; message?: string }) => ({
								errorCode: error.errno ?? error.code,
								elapsedMs: elapsed(),
								statementTimedOut: error.message?.includes("due to statement timeout") ?? false,
							}),
						),
					});
					return commit;
				},
			};
		}),
	});
	return { wrap, reached: reached.promise };
}

/**
 * `client` whose reserved connections start their close `lagMs` late. Bun's close of a connection sends PostgreSQL
 * a cancel request, which is what ends a COMMIT the deferred trigger holds; on a loaded node that cancel can reach
 * the server after the test has already released the advisory lock, and this stands in for that.
 */
function closingLate(client: SqlSessionStorageClient, lagMs: number): SqlSessionStorageClient {
	const reserve = client.reserve?.bind(client);
	if (!reserve || lagMs === 0) return client;
	return {
		...client,
		async reserve() {
			const connection = await reserve();
			return { ...connection, close: () => Bun.sleep(lagMs).then(() => connection.close()) };
		},
	};
}

async function releaseWithBlockedCommit(name: string, unlockEarly: boolean, closeLagMs = 0) {
	await using db = await openLeaseDb("postgres", POSTGRES!);
	const commit = observeLeaseCommit(db);
	const { storage, manager } = await seededManager(db, client => closingLate(commit.wrap(client), closeLagMs));
	const id = manager.getSessionId();
	const locker = new SQL(db.dsn, { max: 1 });
	const functionName = `${db.leaseTable}_wait`;
	const key = `pg_catalog.hashtextextended('${name}:${db.leaseTable}', 0)`;
	let locked = false;
	const unlock = async () => {
		if (!locked) return;
		await locker.unsafe(`SELECT pg_catalog.pg_advisory_unlock(${key})`);
		locked = false;
	};
	try {
		await db.sql(
			`CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ ` +
				`BEGIN PERFORM pg_catalog.pg_advisory_xact_lock(${key}); RETURN NULL; END; $$`,
		);
		await db.sql(
			`CREATE CONSTRAINT TRIGGER wait_for_release AFTER DELETE ON ${db.leaseTable} ` +
				`DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${functionName}()`,
		);
		await locker.unsafe(`SELECT pg_catalog.pg_advisory_lock(${key})`);
		locked = true;

		const started = performance.now();
		const releasing = within(storage.releaseHeldClaims!(), 4000, "the bounded release of a blocked COMMIT");
		void releasing.catch(() => undefined);
		const { pid, answered } = await within(commit.reached, 4000, "the first lease release to send COMMIT");
		await until(
			async () =>
				(
					await db.sql(
						"SELECT pid FROM pg_stat_activity WHERE pid = @1 AND query = 'COMMIT' AND wait_event = 'advisory'",
						[pid],
					)
				).length === 1,
			1500,
			{ what: "the server's COMMIT to block in the deferred trigger" },
		);
		if (unlockEarly) await unlock();
		await releasing;
		const callerMs = Math.round(performance.now() - started);
		const open = await openTransactions(db, pid);
		// Read while the advisory lock still holds the COMMIT: once it is released, the COMMIT commits unless the
		// close's cancel reached the server first, and that is a race this read must not join.
		const leasesAtReturn = (await db.leases(id)).length;
		await unlock();
		const answer = await within(answered, 10_000, "the server's COMMIT answer");
		process.stdout.write(`${JSON.stringify({ test: name, callerMs, openAtReturn: open, ...answer })}\n`);
		return { ...answer, open, leasesAtReturn, leases: await db.leases(id) };
	} finally {
		try {
			await unlock();
		} finally {
			await locker.end();
			try {
				await db.sql(`DROP TRIGGER IF EXISTS wait_for_release ON ${db.leaseTable}`);
			} finally {
				await db.sql(`DROP FUNCTION IF EXISTS ${functionName}()`);
				await manager.close().catch(() => undefined);
			}
		}
	}
}

// PostgreSQL 16's finish_xact_command() disables statement_timeout before CommitTransactionCommand().
// The deferred trigger can keep the transaction open after the caller's deadline.
// https://github.com/postgres/postgres/blob/REL_16_STABLE/src/backend/tcop/postgres.c#L2803-L2811
postgresTest(
	"a lease release whose COMMIT is blocked in a deferred trigger returns without the transaction's outcome",
	async () => {
		const { command, elapsedMs, statementTimedOut, leasesAtReturn } = await releaseWithBlockedCommit(
			"held-commit",
			false,
		);
		// A shorter wait or a statement timeout would mean PostgreSQL ended the COMMIT before the release deadline.
		expect(elapsedMs).toBeGreaterThanOrEqual(2000);
		expect(statementTimedOut).toBe(false);
		// What the store knows when it returns: nothing. Its COMMIT never answered COMMIT and the lease row is
		// still there, so the release is unconfirmed rather than done. Whether the backend is still listed
		// depends on when its close's cancel lands, which is why that is not asserted here; the rows below show
		// the COMMIT can still commit after the return, and does once the server is allowed to finish.
		expect({ command, leasesAtReturn }).toEqual({ command: undefined, leasesAtReturn: 1 });
	},
	SLOW,
);

postgresTest(
	"a lease release whose COMMIT is blocked returns without its outcome when the close lands after the lock is released",
	async () => {
		const { command, leasesAtReturn, leases } = await releaseWithBlockedCommit("held-commit-late-close", false, 1500);
		// The release returned with the row in place, as in the row above.
		expect(leasesAtReturn).toBe(1);
		// A control: the close came late, so the released lock let the COMMIT through and the row went. A read of
		// the row after the unlock sees this, which is why the row above reads it before.
		expect({ command, leases: leases.length }).toEqual({ command: "COMMIT", leases: 0 });
	},
	SLOW,
);

postgresTest(
	"PostgreSQL completes a blocked lease COMMIT when the advisory lock is released early",
	async () => {
		const { command, open, leases } = await releaseWithBlockedCommit("blocked-commit-unlocks-early", true);
		// An open transaction would mean the released advisory lock left the DELETE pending on the server.
		expect(open).toBe(0);
		// A different command would mean opening the gate early did not allow the COMMIT to succeed.
		expect(command).toBe("COMMIT");
		// A remaining row would mean a successful release did not remove the lease.
		expect(leases).toHaveLength(0);
	},
	SLOW,
);
