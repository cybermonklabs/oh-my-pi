/**
 * PostgreSQL appends in three round trips, in calls where they could answer or write differently from the
 * store's earlier append: each expectation is the earlier append's answer unless the case says why it differs.
 * Runs when OMP_TEST_SQL_POSTGRES_URL names a throwaway
 * PostgreSQL database; the plpgsql case also needs OMP_TEST_SQL_POSTGRES_NO_PLPGSQL_URL, a database
 * whose login is no superuser and where USAGE on plpgsql was revoked from PUBLIC.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { storedSessionId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { type LeaseDb, openLeaseDb, rejection, STILL, transcript, until } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const NO_PLPGSQL_URL = process.env.OMP_TEST_SQL_POSTGRES_NO_PLPGSQL_URL;
/** A database created with ENCODING 'SQL_ASCII' (the bytes the client sends kept as they are). */
const ASCII_URL = process.env.OMP_TEST_SQL_POSTGRES_ASCII_URL;
const ID = "01a1f600-0000-7000-8000-0000000000aa";
const TIMEOUT = 60_000;

function fileIn(db: LeaseDb, n: number): string {
	return path.join(db.dir.path(), "sessions", "-rv-", `2026-12-05T00-00-0${n}-000Z_${ID}.jsonl`);
}

async function idRows(db: LeaseDb, file: string): Promise<unknown[]> {
	return (await db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [file])).map(row => row.session_id);
}

function entry(n: number, text = "x"): string {
	return `${JSON.stringify({ type: "custom", customType: "rv", id: `e${n}`, data: text })}\n`;
}

/** How a call ended: "appended", or the error's class and SQLSTATE. */
function outcomeOf(call: Promise<unknown>): Promise<string> {
	return call.then(
		() => "appended",
		(err: unknown) => {
			const name = err instanceof Error ? err.constructor.name : typeof err;
			const errno = err instanceof Error && "errno" in err ? String(err.errno) : "";
			const message = err instanceof Error ? err.message : String(err);
			return `failed: ${name} ${errno} ${message}`;
		},
	);
}

/** Until backend `pid` is gone. */
async function gone(db: LeaseDb, pid: number): Promise<void> {
	await until(
		async () => (await db.sql("SELECT 1 FROM pg_stat_activity WHERE pid = @1", [pid])).length === 0,
		10_000,
		{
			what: `backend ${pid} to end`,
		},
	);
}

/**
 * The backends of this database, other than the reader's, that wait for a lock which a backend holding a granted lock
 * on the lease table `@1` blocks. The fixture's names are unique to its run, so a backend of another test file that
 * waits for a lock in the same database is never one of them.
 */
const LEASE_TABLE_WAITERS =
	"SELECT w.pid FROM pg_catalog.pg_stat_activity w WHERE w.wait_event_type = 'Lock' " +
	"AND w.datname = pg_catalog.current_database() AND w.pid <> pg_catalog.pg_backend_pid() " +
	"AND EXISTS (SELECT 1 FROM pg_catalog.pg_locks l WHERE l.granted " +
	"AND l.pid = ANY(pg_catalog.pg_blocking_pids(w.pid)) " +
	"AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()) " +
	"AND l.relation = pg_catalog.to_regclass(@1))";

/**
 * The pid of the one backend of this database that the fixture's locker blocks: the appender's fence, while the
 * locker holds the lease row. A backend of another test file that waits for a lock is not chosen, so the case ends
 * or cancels only its own appender. (pg_stat_activity cuts a long query's text, so the text is not matched.)
 */
async function fenceWaiter(db: LeaseDb): Promise<number> {
	let pid: number | undefined;
	await until(
		async () => {
			const rows = await db.sql(LEASE_TABLE_WAITERS, [db.leaseTable]);
			pid = rows[0]?.pid === undefined ? undefined : Number(rows[0].pid);
			return pid !== undefined;
		},
		10_000,
		{ what: "the fence to wait for the lease row" },
	);
	return pid as number;
}

/**
 * A claimed store on its own one-connection pool, its session's header written by a first append. The store loads
 * the session's path (no row yet) before it opens the writer: a store loads no row when it opens.
 */
async function claimedStore(db: LeaseDb, n: number, text: string) {
	const client = new SQL(db.dsn, { max: 1, idleTimeout: 0 });
	const storage = await SqlSessionStorage.create({
		client,
		table: db.table,
		leaseTable: db.leaseTable,
		claims: true,
		lease: STILL,
	});
	const file = fileIn(db, n);
	await storage.load({ paths: [file] });
	const release = await storage.acquireSessionClaim?.(ID, file);
	if (!release) throw new Error("no claim");
	const header = transcript(ID, text);
	const writer = storage.openWriter(file);
	await writer.append(header);
	return {
		client,
		storage,
		file,
		header,
		writer,
		async close() {
			await writer.close().catch(() => undefined);
			release();
			await storage.drain().catch(() => undefined);
			await client.end();
		},
	};
}

describe.skipIf(!URL_ENV)("PostgreSQL appends: answers and stored bytes", () => {
	const url = URL_ENV ?? "";
	const originalAgentDir = getAgentDir();
	let agentDir: TempDir | undefined;
	beforeEach(() => {
		agentDir = TempDir.createSync("@omp-rv-m4-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		setAgentDir(originalAgentDir);
		agentDir?.removeSync();
	});

	it(
		"id row: a header after a first line whose v JavaScript reads as 1 (1.0000000000000000000001)",
		async () => {
			await using db = await openLeaseDb("postgres", url);
			const storage = await db.open({ claims: false });
			const file = fileIn(db, 1);
			// JSON.parse reads this v as the number 1, so parseTitleSlotLine takes the line as a title slot.
			const slot =
				'{"type":"title","v":1.0000000000000000000001,"title":"t","updatedAt":"2026-12-05T00:00:00.000Z","pad":""}\n';
			const header = transcript(ID, "after a slot whose v is 1 to JavaScript");
			expect(storedSessionId(slot)).toBeUndefined();
			expect(storedSessionId(slot + header)).toBe(ID);
			const writer = storage.openWriter(file);
			await writer.append(slot);
			await writer.append(header);
			await writer.close();
			expect((await db.row(file))?.content).toBe(slot + header);
			expect(await idRows(db, file)).toEqual([ID]);
		},
		TIMEOUT,
	);

	it(
		"id row: a header line completed by an append whose id holds a lone surrogate",
		async () => {
			await using db = await openLeaseDb("postgres", url);
			const storage = await db.open({ claims: false });
			const file = fileIn(db, 2);
			const start = '{"type":"session","version":3,"id":"';
			const rest = 'ab\uD800cd","timestamp":"2026-11-17T00:00:00.000Z","cwd":"/project"}\n';
			// The rule reads a lone surrogate as U+FFFD, as every store writes it, so the caller's text and the stored
			// bytes give one row.
			expect(storedSessionId(start + rest)).toBe("ab\uFFFDcd");
			const writer = storage.openWriter(file);
			await writer.append(start);
			await writer.append(rest);
			await writer.close();
			// The stored bytes hold U+FFFD where the caller's text held the lone surrogate.
			expect((await db.row(file))?.content).toBe(start + rest.replace("\uD800", "\uFFFD"));
			// The id row names the id those bytes hold: an id row takes its id from the stored bytes, not from the
			// caller's text, so this append gives a row where the earlier append gave none.
			expect(await idRows(db, file)).toEqual(["ab\uFFFDcd"]);
		},
		TIMEOUT,
	);

	it(
		"a connection terminated while the fence waits for the lease row runs the append once more and stores it once",
		async () => {
			await using db = await openLeaseDb("postgres", url);
			const rig = await claimedStore(db, 3, "terminated");
			try {
				const unlock = await db.lockLeaseRow(ID);
				const appending = outcomeOf(rig.writer.append(entry(1)));
				try {
					const pid = await fenceWaiter(db);
					await db.sql("SELECT pg_terminate_backend(@1)", [pid]);
					// The lease row stays locked until the waiting backend has ended, so its wait ends by the termination.
					await gone(db, pid);
				} finally {
					await unlock();
				}
				const outcome = await appending;
				console.log(`terminated outcome: ${outcome}`);
				// An append whose connection ends runs once more, only once and only for an ended connection: the first
				// round trip commits nothing, so the append runs again on a new connection, whose fence finds the lease
				// still held, and the line is stored once. The earlier append failed with 57P01 and wrote nothing.
				expect({ appended: outcome === "appended", content: (await db.row(rig.file))?.content }).toEqual({
					appended: true,
					content: rig.header + entry(1),
				});
			} finally {
				await rig.close();
			}
		},
		TIMEOUT,
	);

	it(
		"leaves lock_timeout and no transaction on the pooled connection after a cancelled and a timed-out fence",
		async () => {
			await using db = await openLeaseDb("postgres", url);
			const rig = await claimedStore(db, 4, "lock timeout");
			try {
				// A cancel while the fence waits (57014).
				let unlock = await db.lockLeaseRow(ID);
				const cancelled = rejection(rig.writer.append(entry(1)));
				let waiter: number;
				try {
					waiter = await fenceWaiter(db);
					await db.sql("SELECT pg_cancel_backend(@1)", [waiter]);
					await cancelled;
				} finally {
					await unlock();
				}
				const [afterCancel] = (await rig.client.unsafe(
					"SELECT pg_backend_pid() AS pid, current_setting('lock_timeout') AS lock_timeout, " +
						"pg_current_xact_id_if_assigned() IS NULL AS no_xact, now() = statement_timestamp() AS own_statement",
				)) as Array<Record<string, unknown>>;
				expect(afterCancel).toEqual({ pid: waiter, lock_timeout: "0", no_xact: true, own_statement: true });
				// A fence that waits past its 2 s bound (55P03) on a new writer.
				const writer = rig.storage.openWriter(rig.file);
				unlock = await db.lockLeaseRow(ID);
				try {
					await rejection(writer.append(entry(2)));
				} finally {
					await unlock();
				}
				await writer.close().catch(() => undefined);
				const [afterTimeout] = (await rig.client.unsafe(
					"SELECT pg_backend_pid() AS pid, current_setting('lock_timeout') AS lock_timeout, " +
						"pg_current_xact_id_if_assigned() IS NULL AS no_xact, now() = statement_timestamp() AS own_statement",
				)) as Array<Record<string, unknown>>;
				expect(afterTimeout).toEqual({ pid: waiter, lock_timeout: "0", no_xact: true, own_statement: true });
				expect((await db.row(rig.file))?.content).toBe(rig.header);
			} finally {
				await rig.close();
			}
		},
		TIMEOUT,
	);

	it(
		"an append on a pooled connection whose prepared statements were dropped",
		async () => {
			await using db = await openLeaseDb("postgres", url);
			const rig = await claimedStore(db, 5, "deallocated");
			try {
				await rig.writer.append(entry(1));
				await rig.writer.append(entry(2));
				await rig.client.unsafe("DEALLOCATE ALL");
				const outcome = await outcomeOf(rig.writer.append(entry(3)));
				const content = (await db.row(rig.file))?.content;
				// The next append on the same connection, with a writer opened again.
				await rig.writer.close().catch(() => undefined);
				const again = rig.storage.openWriter(rig.file);
				const next = await outcomeOf(again.append(entry(4)));
				await again.close().catch(() => undefined);
				console.log(`deallocated outcome: ${outcome}; next append: ${next}`);
				// Characterisation, the earlier append's answer: the append fails with SQLSTATE 26000 and writes nothing.
				expect({ failed26000: outcome.startsWith("failed: PostgresError 26000"), content }).toEqual({
					failed26000: true,
					content: rig.header + entry(1) + entry(2),
				});
			} finally {
				await rig.close();
			}
		},
		TIMEOUT,
	);

	it(
		"a batch of three parts whose middle line the server refuses rolls back whole, then runs line by line",
		async () => {
			await using db = await openLeaseDb("postgres", url);
			const storage = await db.open({ claims: false });
			const file = fileIn(db, 6);
			const header = transcript(ID, "batch");
			const writer = storage.openWriter(file);
			await writer.append(header);
			const big = (n: number, extra = ""): string =>
				`{"type":"custom","customType":"big","id":"b${n}","data":"${"x".repeat(600_000)}${extra}"}\n`;
			const lines = [big(1), big(2, "\u0000"), big(3)];
			if (!writer.appendSync) throw new Error("no appendSync");
			for (const text of lines) writer.appendSync(text);
			const error = await rejection(writer.flush());
			expect(error).toMatchObject({ errno: "22021" });
			await writer.close().catch(() => undefined);
			expect((await db.row(file))?.content).toBe(header + big(1));
			const [{ count }] = (await db.sql(`SELECT count(*)::int AS count FROM ${db.table}_parts WHERE path = @1`, [
				file,
			])) as Array<{ count: number }>;
			console.log(`parts after the refused batch: ${count}`);
		},
		TIMEOUT,
	);

	it.skipIf(!NO_PLPGSQL_URL)(
		"appends where the login may not use plpgsql",
		async () => {
			await using db = await openLeaseDb("postgres", NO_PLPGSQL_URL ?? "");
			const storage = await db.open({ claims: false });
			const file = fileIn(db, 7);
			const header = transcript(ID, "no plpgsql");
			const writer = storage.openWriter(file);
			const outcome = await outcomeOf(writer.append(header));
			await writer.close().catch(() => undefined);
			expect({ outcome, content: (await db.row(file))?.content }).toEqual({ outcome: "appended", content: header });
		},
		TIMEOUT,
	);

	it.skipIf(!ASCII_URL)(
		"appends on a SQL_ASCII database",
		async () => {
			await using db = await openLeaseDb("postgres", ASCII_URL ?? "");
			const storage = await db.open({ claims: false });
			const file = fileIn(db, 8);
			const header = transcript(ID, "sql_ascii é");
			const writer = storage.openWriter(file);
			const outcome = await outcomeOf(writer.append(header));
			await writer.close().catch(() => undefined);
			expect({ outcome, content: (await db.row(file))?.content, ids: await idRows(db, file) }).toEqual({
				outcome: "appended",
				content: header,
				ids: [ID],
			});
		},
		TIMEOUT,
	);
});
