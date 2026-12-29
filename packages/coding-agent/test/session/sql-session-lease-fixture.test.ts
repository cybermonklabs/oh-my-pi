/**
 * The bounded hooks of {@link RowTables}, and the stop of a stoppable fixture. A hook that runs out its bound stops its
 * own fixtures and no other client's statement, names the holder of the lock its statement waits for, and leaves none
 * of its statements running into the next row: on PostgreSQL, MySQL and MariaDB, with a statement queued behind one
 * that waits, and over TLS. A fixture whose server has not answered yet is stopped too. The stop knows the fixture's
 * connections by the fixture's own login: a connection of another login is not the fixture's, whatever it names
 * itself, and a connection a client of the fixture opened later, or again after the server ended one, is. A stop that
 * could not see a connection of the fixture says UNKNOWN, as does one whose DROP of the fixture's login the server left
 * unanswered, naming that DROP; no error shows the login's password. A failure late in a hook's bound drops its tables
 * in what is left of the bound, and a fixture whose URL Bun's SQL refuses leaves no directory.
 */
import { describe, expect, it, vi } from "bun:test";
import { existsSync } from "node:fs";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import {
	type LeaseDb,
	liveLeaseClients,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	RowTables,
	rejection,
	STILL,
	TcpProxy,
	until,
} from "./sql-session-lease-fixture";

type SqlClient = InstanceType<typeof SQL>;
type ServerRow = Record<string, unknown>;

/** The bound a row makes its tables under: long, as a store's first open waits on the disk for each table. */
const MAKE_BOUND_MS = 120_000;
/**
 * The bound a row's drop runs out: the lock that drop waits for is let go only after the row's checks. A fixture
 * whose tables nothing holds must drop them all within it: on a loaded MySQL server, with its commit syncs off, two
 * DROP TABLE statements of such fixtures have stayed 3 s in "waiting for handler commit".
 */
const DROP_BOUND_MS = 10_000;
/** Each row's timeout: its tables made, a drop that runs out its bound and stops its fixtures, and the checks. */
const ROW_MS = 2 * MAKE_BOUND_MS + 60_000;
/** Idle sessions older than a lock's holder: more than the 20 that a list of the longest-idle sessions kept. */
const OLDER_SESSIONS = 22;
/** What a hook that ran out its bound says when it stopped its fixtures and nothing failed. */
const STOPPED = "Its fixtures' statements were cancelled and their connections closed";
/**
 * MySQL and MariaDB: whether a session's `STATE` is a wait for a lock. A table's metadata lock is "Waiting for table
 * metadata lock" on both; the global read lock of `FLUSH TABLES WITH READ LOCK` is "Waiting for global read lock" on
 * MySQL and "Waiting for backup lock" on MariaDB.
 */
const MYSQL_LOCK_WAIT =
	"(STATE LIKE '%metadata lock%' OR STATE LIKE '%global read lock%' OR STATE LIKE '%backup lock%')";
/**
 * Which record of metadata lock holders the run's MySQL-family server keeps, as the run declares it: "plugin"
 * (MariaDB's metadata_lock_info, which the row that reads it installs when it is not), "performance_schema" (a MySQL
 * server started with it on), or unset, where the row that reads it is skipped (the test servers keep neither).
 */
const LOCK_RECORD = process.env.OMP_TEST_SQL_MYSQL_LOCK_RECORD;

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * What `text` (an error) shows of the secret of a statement that makes a login: "masked" (`'<secret>'`, or MySQL 8's
 * own `<secret>`), "shown" (any other quoted value after `PASSWORD` or `IDENTIFIED BY`), or "absent" when it shows no
 * such statement, which a row reads as UNKNOWN.
 */
function secretIn(text: string): "masked" | "shown" | "absent" {
	if (/\b(?:PASSWORD|IDENTIFIED BY)\s+'(?!<secret>')/i.test(text)) return "shown";
	return /\b(?:PASSWORD|IDENTIFIED BY)\s+'?<secret>/i.test(text) ? "masked" : "absent";
}

/** `query` on a connection of its own to `url`, closed after it. */
async function onServer(url: string, query: string, values: unknown[] = []): Promise<ServerRow[]> {
	const client = new SQL(url, { max: 1 });
	try {
		return (await client.unsafe(query, values)) as ServerRow[];
	} finally {
		await client.close({ timeout: 0 });
	}
}

/** Connections of the row's own, outside every fixture, each with its id on the server. */
class Outsiders {
	readonly #adapter: SqlSessionStorageAdapter;
	readonly #url: string;
	readonly #clients: SqlClient[] = [];

	constructor(adapter: SqlSessionStorageAdapter, url: string) {
		this.#adapter = adapter;
		this.#url = url;
	}

	/** A reserved connection, so a lock or a transaction it takes stays on it. */
	async open(): Promise<{ connection: SqlClient; id: number }> {
		const client = new SQL(this.#url, { max: 1 });
		this.#clients.push(client);
		const connection = await client.reserve();
		const [row] = (await connection.unsafe(
			this.#adapter === "postgres" ? "SELECT pg_catalog.pg_backend_pid() AS id" : "SELECT CONNECTION_ID() AS id",
		)) as ServerRow[];
		return { connection, id: Number(row?.id) };
	}

	/** Cancel the statement connection `id` runs, then close every connection: a closed one lets its locks go. */
	async close(cancel: number[] = []): Promise<void> {
		for (const id of cancel) {
			await onServer(
				this.#url,
				this.#adapter === "postgres" ? "SELECT pg_catalog.pg_cancel_backend($1)" : `KILL QUERY ${id}`,
				this.#adapter === "postgres" ? [id] : [],
			).catch(() => undefined);
		}
		await Promise.all(this.#clients.splice(0).map(client => client.close({ timeout: 0 })));
	}
}

/** Whether connection `id` runs a statement, as the server says. */
async function runs(adapter: SqlSessionStorageAdapter, url: string, id: number): Promise<boolean> {
	const [row] =
		adapter === "postgres"
			? await onServer(url, "SELECT state FROM pg_catalog.pg_stat_activity WHERE pid = $1", [id])
			: await onServer(url, "SELECT COMMAND AS state FROM information_schema.PROCESSLIST WHERE ID = ?", [id]);
	return row?.state === (adapter === "postgres" ? "active" : "Query");
}

/** Each statement the server runs whose text names `table` and, with `prefix`, starts with it: the row's own look. */
async function statementsOn(
	adapter: SqlSessionStorageAdapter,
	url: string,
	table: string,
	prefix = "",
): Promise<string[]> {
	const rows =
		adapter === "postgres"
			? await onServer(
					url,
					"SELECT pid AS id, left(query, 200) AS info FROM pg_catalog.pg_stat_activity WHERE pid <> pg_catalog.pg_backend_pid() " +
						"AND state = 'active' AND strpos(query, $1::text) > 0 AND upper(left(query, length($2::text))) = $2::text",
					[table, prefix],
				)
			: await onServer(
					url,
					"SELECT ID AS id, LEFT(INFO, 200) AS info FROM information_schema.PROCESSLIST WHERE ID <> CONNECTION_ID() " +
						"AND COMMAND <> 'Sleep' AND INSTR(INFO, ?) > 0 AND UPPER(LEFT(INFO, CHAR_LENGTH(?))) = ?",
					[table, prefix, prefix],
				);
	return rows.map(row => `${row.id}: ${row.info}`);
}

/** The tables of a fixture whose session table is `table`: it, and each named `table_…`. */
async function tablesOf(adapter: SqlSessionStorageAdapter, url: string, table: string): Promise<string[]> {
	const rows =
		adapter === "postgres"
			? await onServer(
					url,
					"SELECT tablename AS name FROM pg_catalog.pg_tables WHERE schemaname = current_schema() " +
						"AND (tablename = $1::text OR left(tablename, length($1::text) + 1) = $1::text || '_') ORDER BY 1",
					[table],
				)
			: await onServer(
					url,
					"SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() " +
						"AND (TABLE_NAME = ? OR LEFT(TABLE_NAME, CHAR_LENGTH(?) + 1) = CONCAT(?, '_')) ORDER BY 1",
					[table, table, table],
				);
	return rows.map(row => String(row.name));
}

/** Drop what a stopped fixture left of its tables. */
async function dropLeft(url: string, db: LeaseDb): Promise<void> {
	const client = new SQL(url, { max: 1 });
	try {
		await dropSessionStoreTables(client, db.table, db.leaseTable);
	} finally {
		await client.close({ timeout: 0 });
	}
}

/** One fixture with a store's tables, made under {@link MAKE_BOUND_MS}. */
async function oneFixture(tables: RowTables, adapter: SqlSessionStorageAdapter, url: string): Promise<LeaseDb> {
	let made: LeaseDb | undefined;
	await tables.make(async open => {
		made = await open(adapter, url);
		await made.open({ lease: STILL });
	});
	if (!made) throw new Error("the row's fixture was not made");
	return made;
}

/** A store of `db` on a client of one connection, and that client, to send statements on the store's own pool. */
async function storePool(db: LeaseDb): Promise<SqlClient> {
	let pool: SqlClient | undefined;
	await db.open({
		poolMax: 1,
		lease: STILL,
		wrap: client => {
			pool = client as SqlClient;
			return client;
		},
	});
	if (!pool) throw new Error("UNKNOWN: the fixture gave its store no client");
	return pool;
}

/** PostgreSQL: whether backend `pid` runs a statement that waits for `wait` and names itself `app`. */
async function pgActive(url: string, pid: number, wait: string, app: string): Promise<boolean> {
	const rows = await onServer(
		url,
		"SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pid = $1 AND state = 'active' AND wait_event = $2 AND application_name = $3",
		[pid, wait, app],
	);
	return rows.length === 1;
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	const postgres = adapter === "postgres";
	describe.skipIf(!url)(`RowTables (${adapter})`, () => {
		it(
			"stops the fixture whose drop ran out its bound and no other client's statement: the held DROP ends, the " +
				"other fixture's tables are dropped, a statement of another client that names the held tables runs on, " +
				"and the hook's error names the lock's holder",
			async () => {
				const serverUrl = url ?? "";
				const before = liveLeaseClients();
				const tables = new RowTables(`fixture rows (${adapter}) > a drop held past its bound`, MAKE_BOUND_MS);
				const fixtures: LeaseDb[] = [];
				await tables.make(async open => {
					for (let index = 0; index < 2; index++) {
						const db = await open(adapter, serverUrl);
						await db.open({ lease: STILL });
						fixtures.push(db);
					}
				});
				const [held, healthy] = fixtures;
				if (!held || !healthy) throw new Error("the row's two fixtures were not made");
				const outsiders = new Outsiders(adapter, serverUrl);
				const cancel: number[] = [];
				try {
					if (!postgres) {
						for (let index = 0; index < OLDER_SESSIONS; index++) await outsiders.open();
						// The server counts a session's idle time in whole seconds: these idle 2 s longer than the holder.
						await Bun.sleep(2100);
					}
					const holder = await outsiders.open();
					if (postgres) {
						await holder.connection.unsafe("BEGIN");
						await holder.connection.unsafe(`LOCK TABLE ${held.leaseTable} IN ACCESS SHARE MODE`);
					} else {
						await holder.connection.unsafe(`LOCK TABLES ${held.leaseTable} READ`);
					}
					// Another client's statement whose text names the held fixture's lease table: no statement of the fixture.
					const bystander = await outsiders.open();
					cancel.push(bystander.id);
					let bystanderEnded = false;
					void bystander.connection
						.unsafe(
							postgres
								? `SELECT pg_catalog.pg_sleep(600) /* names ${held.leaseTable} */`
								: `SELECT SLEEP(600) AS names_${held.leaseTable}`,
						)
						.then(
							() => {
								bystanderEnded = true;
							},
							() => {
								bystanderEnded = true;
							},
						);
					await until(() => runs(adapter, serverUrl, bystander.id), 10_000, {
						what: "the other client's statement to run",
					});
					const error = await rejection(tables.drop(DROP_BOUND_MS));
					const message = messageOf(error);
					expect({
						heldDrops: await statementsOn(adapter, serverUrl, held.table, "DROP"),
						healthyTables: await tablesOf(adapter, serverUrl, healthy.table),
						clients: liveLeaseClients() - before,
						otherClientRuns: !bystanderEnded && (await runs(adapter, serverUrl, bystander.id)),
						namesTheHolder: new RegExp(`(?:backend |\\b)${holder.id} \\(`).test(message),
					}).toEqual({
						heldDrops: [],
						healthyTables: [],
						clients: 0,
						otherClientRuns: true,
						namesTheHolder: true,
					});
				} finally {
					await outsiders.close(cancel);
					await dropLeft(serverUrl, held);
				}
			},
			ROW_MS,
		);

		// Every table of the fixture held: the UPDATE waits for a metadata lock, and the hook's DROP, queued behind it on
		// the same connection, waits next once the UPDATE is cancelled. MySQL 8 runs that DROP on after its connection
		// closed, and MariaDB does not see its client gone while the DROP is still queued unread on its socket.
		it.skipIf(postgres)(
			"ends a statement queued behind a cancelled one on the same connection: a DROP behind an UPDATE that waits for a metadata lock",
			async () => {
				const serverUrl = url ?? "";
				const before = liveLeaseClients();
				const tables = new RowTables(`fixture rows (${adapter}) > a DROP queued behind a wait`, MAKE_BOUND_MS);
				const db = await oneFixture(tables, adapter, serverUrl);
				const outsiders = new Outsiders(adapter, serverUrl);
				try {
					await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms) VALUES ('queued', '', 0)`);
					const holder = await outsiders.open();
					const names = await tablesOf(adapter, serverUrl, db.table);
					await holder.connection.unsafe(`LOCK TABLES ${names.map(name => `${name} WRITE`).join(", ")}`);
					// Longer than any bound the drop runs out (and than the row): the waits end only when something ends them.
					await db.sql("SET SESSION lock_wait_timeout = 600");
					void db.sql(`UPDATE ${db.table} SET mtime_ms = 1 WHERE path = 'queued'`).catch(() => undefined);
					await until(
						async () =>
							(
								await onServer(
									serverUrl,
									"SELECT ID FROM information_schema.PROCESSLIST WHERE INSTR(INFO, ?) > 0 AND INFO LIKE 'UPDATE%' " +
										`AND ${MYSQL_LOCK_WAIT}`,
									[db.table],
								)
							).length > 0,
						10_000,
						{ what: "the UPDATE to wait for the metadata lock" },
					);
					const error = await rejection(tables.drop(DROP_BOUND_MS));
					expect({
						running: await statementsOn(adapter, serverUrl, db.table),
						stopped: messageOf(error).includes(STOPPED),
						clients: liveLeaseClients() - before,
					}).toEqual({ running: [], stopped: true, clients: 0 });
				} finally {
					await outsiders.close();
					await dropLeft(serverUrl, db);
				}
			},
			ROW_MS,
		);

		// MariaDB does not see a TLS connection's client gone while the server has not read all its socket holds.
		it.skipIf(postgres)(
			"ends a DROP that waits for a metadata lock on a connection over TLS",
			async () => {
				const tlsUrl = new URL(url ?? "");
				tlsUrl.searchParams.set("sslmode", "require");
				const serverUrl = tlsUrl.toString();
				const [status] = await onServer(serverUrl, "SHOW SESSION STATUS LIKE 'Ssl_cipher'");
				if (!String(status?.Value ?? "")) {
					throw new Error(
						"UNKNOWN: the server took this connection without TLS, so this row says nothing about TLS",
					);
				}
				const before = liveLeaseClients();
				const tables = new RowTables(`fixture rows (${adapter}) > a DROP held over TLS`, MAKE_BOUND_MS);
				const db = await oneFixture(tables, adapter, serverUrl);
				const outsiders = new Outsiders(adapter, serverUrl);
				try {
					const holder = await outsiders.open();
					await holder.connection.unsafe(`LOCK TABLES ${db.leaseTable} READ`);
					const error = await rejection(tables.drop(DROP_BOUND_MS));
					expect({
						running: await statementsOn(adapter, serverUrl, db.table),
						stopped: messageOf(error).includes(STOPPED),
						clients: liveLeaseClients() - before,
					}).toEqual({ running: [], stopped: true, clients: 0 });
				} finally {
					await outsiders.close();
					await dropLeft(serverUrl, db);
				}
			},
			ROW_MS,
		);

		// A connection of another login is not the fixture's, whatever application_name it gives itself.
		it.skipIf(!postgres)(
			"stops no connection of another login that names itself as the fixture does: its statement runs on, and the stop succeeds",
			async () => {
				const serverUrl = url ?? "";
				const outside = new SQL(serverUrl, { max: 1 });
				const fixture = await openLeaseDb(adapter, serverUrl, { stoppable: true });
				let pid = 0;
				try {
					const [connection] = await outside.unsafe(
						"SELECT pg_catalog.pg_backend_pid() AS pid, pg_catalog.set_config('application_name', $1, false)",
						[fixture.table],
					);
					pid = Number(connection?.pid);
					void outside.unsafe("SELECT pg_catalog.pg_sleep(90)").then(
						() => undefined,
						() => undefined,
					);
					await until(() => pgActive(serverUrl, pid, "PgSleep", fixture.table), 5000, {
						what: "the other login's statement to run under the fixture's application_name",
					});
					const stopped = await fixture.stop().then(
						() => "returned",
						error => messageOf(error),
					);
					expect({
						otherStatementRuns: await pgActive(serverUrl, pid, "PgSleep", fixture.table),
						stopped,
					}).toEqual({
						otherStatementRuns: true,
						stopped: "returned",
					});
				} finally {
					if (pid) await onServer(serverUrl, "SELECT pg_catalog.pg_terminate_backend($1)", [pid]);
					await Promise.all([fixture[Symbol.asyncDispose](), outside.close({ timeout: 0 })]);
				}
			},
			40_000,
		);

		// The store's MySQL open closes the connection it reserved, so the store's statements run on a connection its
		// client opened after its first; and the client opens another, with no error, after the server ended one.
		for (const actor of ["admin", "store", "replacement"] as const) {
			it.skipIf(postgres)(
				`names and ends a metadata lock wait of the fixture's ${actor} connection: the stop succeeds, and the wait ends`,
				async () => {
					const serverUrl = url ?? "";
					const holder = new SQL(serverUrl, { max: 1 });
					const db = await openLeaseDb(adapter, serverUrl, { stoppable: true });
					let id = 0;
					const waiting = async (): Promise<boolean> =>
						(
							await onServer(
								serverUrl,
								`SELECT ID FROM information_schema.PROCESSLIST WHERE ID = ? AND ${MYSQL_LOCK_WAIT}`,
								[id],
							)
						).length > 0;
					try {
						const pool = await storePool(db);
						const [afterOpen] = await pool.unsafe("SELECT CONNECTION_ID() AS id");
						const storeId = Number(afterOpen?.id);
						if (!storeId) throw new Error("UNKNOWN: the store's client named no connection");
						if (actor === "replacement") {
							await onServer(serverUrl, `KILL CONNECTION ${storeId}`);
							await until(
								async () =>
									(
										await onServer(serverUrl, "SELECT ID FROM information_schema.PROCESSLIST WHERE ID = ?", [
											storeId,
										])
									).length === 0,
								5000,
								{ what: "the server to end the store's connection" },
							);
						}
						const store = actor === "admin" ? undefined : await pool.reserve();
						const query = async (statement: string): Promise<ServerRow[]> =>
							store ? ((await store.unsafe(statement)) as ServerRow[]) : db.sql(statement);
						const [connection] = await query("SELECT CONNECTION_ID() AS id");
						id = Number(connection?.id);
						if (!id || (id !== storeId) !== (actor !== "store")) {
							throw new Error(`UNKNOWN: the ${actor} connection is ${id}, the store's was ${storeId}`);
						}
						await query("SET SESSION lock_wait_timeout = 120");
						await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms) VALUES ('held', '', 0)`);
						await holder.unsafe(`LOCK TABLES ${db.table} WRITE`);
						void query(`UPDATE ${db.table} SET mtime_ms = 1 WHERE path = 'held'`).catch(() => undefined);
						await until(waiting, 5000, { what: "the metadata lock wait on the server" });
						const named = (await db.waits()).includes(`connection ${id} runs`);
						const stopped = await db.stop().then(
							() => "returned",
							error => messageOf(error),
						);
						// The lock stays held: only the stop can have ended the wait.
						const ended = await until(async () => !(await waiting()), 2500).then(
							() => true,
							() => false,
						);
						expect({ named, stopped, ended }).toEqual({ named: true, stopped: "returned", ended: true });
					} finally {
						if (id) await onServer(serverUrl, `KILL QUERY ${id}`).catch(() => undefined);
						await holder.close({ timeout: 0 });
						await dropLeft(serverUrl, db);
						await db[Symbol.asyncDispose]();
					}
				},
				45_000,
			);
		}

		// Bun's client opens another connection, with no error, after the server ended the admin's; the hook's DROP then
		// runs on that one. MySQL 8 runs a held DROP on after its connection closed.
		it.skipIf(postgres)(
			"ends a held DROP on the connection the admin client opened again after the server ended its first: the hook names it, says it stopped the fixture, and no DROP runs after",
			async () => {
				const serverUrl = url ?? "";
				const before = liveLeaseClients();
				const tables = new RowTables(`fixture rows (${adapter}) > an admin connection opened again`, MAKE_BOUND_MS);
				const db = await oneFixture(tables, adapter, serverUrl);
				const holderClient = new SQL(serverUrl, { max: 1 });
				try {
					const [first] = await db.sql("SELECT CONNECTION_ID() AS id");
					const firstId = Number(first?.id);
					await onServer(serverUrl, `KILL ${firstId}`);
					let againId = firstId;
					await until(
						async () => {
							const [again] = await db.sql("SELECT CONNECTION_ID() AS id").catch(() => []);
							againId = Number(again?.id ?? firstId);
							return againId !== firstId;
						},
						15_000,
						{ what: "the admin client to open another connection", pollMs: 200 },
					);
					const holder = await holderClient.reserve();
					await holder.unsafe(`LOCK TABLES ${db.leaseTable} READ`);
					const message = messageOf(await rejection(tables.drop(DROP_BOUND_MS)));
					// What the next row would meet: a closed connection's statement has had time to end on its own.
					await Bun.sleep(3000);
					expect({
						named: message.includes(`connection ${againId} runs`),
						stopped: message.includes(STOPPED),
						heldDrops: await statementsOn(adapter, serverUrl, db.table, "DROP"),
						clients: liveLeaseClients() - before,
					}).toEqual({ named: true, stopped: true, heldDrops: [], clients: 0 });
				} finally {
					await holderClient.close({ timeout: 0 });
					await dropLeft(serverUrl, db);
				}
			},
			ROW_MS,
		);

		// The store renames its connection inside each transaction, so neither a record of the client's first
		// connections nor its application_name names this one.
		it.skipIf(!postgres)(
			"stops the connection the store's client opened again after the server ended its first, renamed inside a transaction: the hook names it as the fixture's, says it stopped the fixture, and the connection is gone",
			async () => {
				const serverUrl = url ?? "";
				const before = liveLeaseClients();
				const tables = new RowTables(`fixture rows (${adapter}) > a store connection opened again`, MAKE_BOUND_MS);
				let made: LeaseDb | undefined;
				let pool: SqlClient | undefined;
				await tables.make(async open => {
					made = await open(adapter, serverUrl);
					pool = await storePool(made);
				});
				const db = made;
				if (!db || !pool) throw new Error("the row's fixture was not made");
				const outsiders = new Outsiders(adapter, serverUrl);
				let pid = 0;
				try {
					const [first] = await pool.unsafe("SELECT pg_catalog.pg_backend_pid() AS id");
					const firstId = Number(first?.id);
					await onServer(serverUrl, "SELECT pg_catalog.pg_terminate_backend($1, 5000)", [firstId]);
					const again = await pool.reserve();
					const [row] = await again.unsafe("SELECT pg_catalog.pg_backend_pid() AS id");
					pid = Number(row?.id);
					if (!pid || pid === firstId) throw new Error("UNKNOWN: the store's client opened no other connection");
					const holder = await outsiders.open();
					await holder.connection.unsafe("BEGIN");
					await holder.connection.unsafe(`LOCK TABLE ${db.leaseTable} IN ACCESS SHARE MODE`);
					await again.unsafe("BEGIN");
					await again.unsafe("SELECT pg_catalog.set_config('application_name', 'a store transaction', true)");
					void again.unsafe(`LOCK TABLE ${db.leaseTable} IN ACCESS EXCLUSIVE MODE`).catch(() => undefined);
					await until(() => pgActive(serverUrl, pid, "relation", "a store transaction"), 10_000, {
						what: "the renamed connection to wait for the lock",
					});
					const message = messageOf(await rejection(tables.drop(DROP_BOUND_MS)));
					expect({
						named: message.includes(`PostgreSQL backend ${pid} (a connection of this fixture)`),
						stopped: message.includes(STOPPED),
						left: (await onServer(serverUrl, "SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid = $1", [pid]))
							.length,
						clients: liveLeaseClients() - before,
					}).toEqual({ named: true, stopped: true, left: 0, clients: 0 });
				} finally {
					await outsiders.close();
					await dropLeft(serverUrl, db);
				}
			},
			ROW_MS,
		);

		// The stop reads and acts on the connections of the fixture's login on the fixture's database only: one of its
		// connections on another database is outside it, and the stop must not say it ended it.
		it("says UNKNOWN when a connection of the fixture is on another database: more opened than the server named for it", async () => {
			const serverUrl = url ?? "";
			const db = await openLeaseDb(adapter, serverUrl, { stoppable: true });
			const elsewhere = `${db.table}_db`;
			await onServer(serverUrl, `CREATE DATABASE ${elsewhere}${postgres ? " TEMPLATE template0" : ""}`);
			try {
				const elsewhereUrl = new URL(serverUrl);
				elsewhereUrl.pathname = `/${elsewhere}`;
				await db.open({ dsn: elsewhereUrl.toString(), lease: STILL });
				const stopped = await db.stop().then(
					() => "returned",
					error => messageOf(error),
				);
				expect(stopped).toMatch(/UNKNOWN: its clients opened \d+ connections/);
			} finally {
				await db[Symbol.asyncDispose]();
				await onServer(serverUrl, `DROP DATABASE IF EXISTS ${elsewhere}${postgres ? " WITH (FORCE)" : ""}`);
			}
		}, 60_000);

		// The drop after a failure in `make` has what is left of the bound: a failure 2.5 s before the bound ends must
		// not get a whole bound again for a drop that waits, and the hook must end within its own timeout.
		for (const late of [false, true]) {
			it.skipIf(!postgres)(
				late
					? "reports a failure late in beforeEach within the hook's timeout, though its drop waits for a lock"
					: "reports a failure early in beforeEach once its drop is let go",
				async () => {
					const serverUrl = url ?? "";
					const boundMs = 48_000;
					const blocker = new SQL(serverUrl, { max: 1 });
					const tables = new RowTables(`fixture rows (${adapter}) > a failure in beforeEach`, boundMs);
					const failed = Promise.withResolvers<string>();
					let db: LeaseDb | undefined;
					const startedAt = performance.now();
					const timedOut = Promise.withResolvers<string>();
					const timer = setTimeout(
						() => timedOut.resolve(`the hook's timeout of ${tables.hookMs} ms ran out`),
						tables.hookMs,
					);
					const making = tables
						.make(async open => {
							db = await open(adapter, serverUrl);
							await db.open({ lease: STILL });
							await blocker.unsafe("BEGIN");
							await blocker.unsafe(`LOCK TABLE ${db.leaseTable} IN ACCESS SHARE MODE`);
							// The failure comes 2.5 s before the bound ends, on the real clock the hook's bound runs on.
							if (late) await Bun.sleep(Math.max(0, boundMs - 2500 - (performance.now() - startedAt)));
							failed.resolve(db.table);
							throw new Error("a setup failure after the fixture's tables were made");
						})
						.then(
							() => "made",
							(error: unknown) => messageOf(error),
						);
					try {
						const table = await Promise.race([failed.promise, making]);
						if (!db || table !== db.table)
							throw new Error(`UNKNOWN: the setup never failed as injected (${table})`);
						await until(
							async () =>
								(
									await onServer(
										serverUrl,
										"SELECT pid FROM pg_catalog.pg_stat_activity WHERE application_name = $1 " +
											"AND wait_event_type = 'Lock' AND query LIKE 'DROP TABLE %'",
										[table],
									)
								).length > 0,
							7000,
							{ what: "the drop after the failure to wait for the lock" },
						);
						if (!late) await blocker.unsafe("ROLLBACK");
						expect(await Promise.race([timedOut.promise, making])).toContain("a setup failure after");
					} finally {
						clearTimeout(timer);
						await blocker.close({ timeout: 0 });
						await making;
						if (db) await dropLeft(serverUrl, db);
					}
				},
				150_000,
			);
		}

		// The fixture's login is named, and the connection that makes it known, before its CREATE: a hook that runs out
		// while the login is being made names that connection's statement, and the stop cancels it, sees it end, and
		// drops the login by its name if the server made it. Here the CREATE USER waits for a global read lock.
		it.skipIf(postgres)(
			"stops the making of the fixture's login when the hook runs out its bound behind a global read lock: it names the CREATE USER, ends it, and leaves no login",
			async () => {
				const serverUrl = url ?? "";
				const logins = async (): Promise<string[]> =>
					(
						await onServer(
							serverUrl,
							"SELECT CONCAT(User, '@', Host) AS login FROM mysql.user WHERE User LIKE 'sl\\_%\\_u'",
						)
					).map(row => String(row.login));
				// The login reader sees a live fixture's login, and none once it stopped: else it says nothing below.
				const control = await openLeaseDb(adapter, serverUrl, { stoppable: true });
				const mine = (all: string[]) => all.filter(login => login.startsWith(`${control.table}_u@`)).length;
				const during = mine(await logins());
				await control.stop();
				const after = mine(await logins());
				if (during !== 1 || after !== 0) {
					throw new Error(
						`UNKNOWN: the login reader saw ${during} logins of a live fixture and ${after} of a stopped one`,
					);
				}
				const before = await logins();
				const holderClient = new SQL(serverUrl, { max: 1 });
				const holder = await holderClient.reserve();
				const tables = new RowTables(`fixture rows (${adapter}) > a login made behind a global read lock`, 2000);
				let cause = "";
				let running: string[] = [];
				try {
					await holder.unsafe("FLUSH TABLES WITH READ LOCK");
					cause = messageOf(
						await rejection(
							tables.make(async open => {
								await open(adapter, serverUrl);
							}),
						),
					);
					// Read while the lock is still held: a CREATE USER or GRANT that ran on would make the login after it.
					running = (
						await onServer(
							serverUrl,
							"SELECT ID AS id, STATE AS state, LEFT(INFO, 120) AS info FROM information_schema.PROCESSLIST " +
								"WHERE ID <> CONNECTION_ID() AND (INFO LIKE 'CREATE USER%' OR INFO LIKE 'GRANT%')",
						)
					).map(row => `${row.id} "${row.state}": ${row.info}`);
				} finally {
					await holder.unsafe("UNLOCK TABLES").catch(() => undefined);
					holder.release();
					await holderClient.close({ timeout: 0 });
				}
				const left = (await logins()).filter(login => !before.includes(login));
				for (const login of left) {
					const [user, host] = login.split("@");
					await onServer(serverUrl, `DROP USER IF EXISTS '${user}'@'${host}'`).catch(() => undefined);
				}
				expect({
					ranOut: cause.includes("ran out its 2000 ms bound"),
					namesTheCreate:
						/The connection that makes its login \(connection \d+\) Query for \d+ s, "[^"]*": CREATE USER/.test(
							cause,
						),
					// The CREATE USER it names carries the login's password, which no error shows.
					secret: secretIn(cause),
					stopped: cause.includes(STOPPED),
					runningAfterTheHook: running,
					loginsLeft: left,
				}).toEqual({
					ranOut: true,
					namesTheCreate: true,
					secret: "masked",
					stopped: true,
					runningAfterTheHook: [],
					loginsLeft: [],
				});
			},
			60_000,
		);

		// The same behind a backup lock: MySQL 8's LOCK INSTANCE FOR BACKUP, where the stop ends the CREATE USER and leaves
		// no login. MariaDB's BACKUP STAGE BLOCK_COMMIT does not test the cancel: a CREATE USER killed behind it still
		// writes the login's row (FLUSH TABLES WITH READ LOCK, above, leaves none), and a stop without the cancel fails
		// the same way. There the DROP USER of the login waits for the lock, so the stop names that DROP, as UNKNOWN
		// whether the login is gone, and the DROP lands once the lock goes.
		it.skipIf(postgres)(
			"stops the making of the fixture's login when the hook runs out its bound behind a backup lock: it names the CREATE USER, and ends it or names the DROP that waits",
			async () => {
				const serverUrl = url ?? "";
				const [version] = await onServer(serverUrl, "SELECT VERSION() AS version");
				const maria = /mariadb/i.test(String(version?.version ?? ""));
				const lock = maria ? "BACKUP STAGE BLOCK_COMMIT" : "LOCK INSTANCE FOR BACKUP";
				const logins = async (): Promise<string[]> =>
					(
						await onServer(
							serverUrl,
							"SELECT CONCAT(User, '@', Host) AS login FROM mysql.user WHERE User LIKE 'sl\\_%\\_u'",
						)
					).map(row => String(row.login));
				const before = await logins();
				const holderClient = new SQL(serverUrl, { max: 1 });
				const holder = await holderClient.reserve();
				const tables = new RowTables(`fixture rows (${adapter}) > a login made behind ${lock}`, 2000);
				let cause = "";
				let running: string[] = [];
				try {
					if (maria) {
						for (const stage of ["START", "FLUSH", "BLOCK_DDL", "BLOCK_COMMIT"]) {
							await holder.unsafe(`BACKUP STAGE ${stage}`);
						}
					} else {
						await holder.unsafe("LOCK INSTANCE FOR BACKUP");
					}
					cause = messageOf(
						await rejection(
							tables.make(async open => {
								await open(adapter, serverUrl);
							}),
						),
					);
					// Read while the lock is still held: a CREATE USER or GRANT that ran on would make the login after it.
					running = (
						await onServer(
							serverUrl,
							"SELECT ID AS id, STATE AS state, LEFT(INFO, 120) AS info FROM information_schema.PROCESSLIST " +
								"WHERE ID <> CONNECTION_ID() AND (INFO LIKE 'CREATE USER%' OR INFO LIKE 'GRANT%')",
						)
					).map(row => `${row.id} "${row.state}": ${row.info}`);
				} finally {
					await holder.unsafe(maria ? "BACKUP STAGE END" : "UNLOCK INSTANCE").catch(() => undefined);
					holder.release();
					await holderClient.close({ timeout: 0 });
				}
				// The DROP that waited for the lock lands once it goes.
				await until(async () => (await logins()).filter(login => !before.includes(login)).length === 0, 5000, {
					what: "the fixture's login to be gone once the lock went",
					pollMs: 100,
				}).catch(() => undefined);
				const left = (await logins()).filter(login => !before.includes(login));
				for (const login of left) {
					const [user, host] = login.split("@");
					await onServer(serverUrl, `DROP USER IF EXISTS '${user}'@'${host}'`).catch(() => undefined);
				}
				console.log(`a login made behind ${lock}: ${cause.slice(0, 1500)} | running ${JSON.stringify(running)}`);
				expect({
					ranOut: cause.includes("ran out its 2000 ms bound"),
					namesTheCreate:
						/The connection that makes its login \(connection \d+\) Query for \d+ s, "[^"]*": CREATE USER/.test(
							cause,
						),
					secret: secretIn(cause),
					stopped: maria
						? /UNKNOWN: whether its login \S+ is gone: the server did not answer `DROP USER IF EXISTS [^`]+` within \d+ ms/.test(
								cause,
							)
						: cause.includes(STOPPED),
					runningAfterTheHook: running,
					loginsLeft: left,
				}).toEqual({
					ranOut: true,
					namesTheCreate: true,
					secret: "masked",
					stopped: true,
					runningAfterTheHook: [],
					loginsLeft: [],
				});
			},
			90_000,
		);

		// A CREATE ROLE whose answer never reaches the client may still have made the role: the stop drops it by name.
		for (const lost of [false, true]) {
			it.skipIf(!postgres)(
				`drops the fixture's login when the answer to its CREATE ROLE ${lost ? "is lost and the hook runs out its bound" : "arrives"}: no role and no client is left`,
				async () => {
					const serverUrl = url ?? "";
					// Plain TCP, so the proxy reads the server's answers.
					const target = new URL(serverUrl);
					target.searchParams.set("sslmode", "disable");
					const proxy = TcpProxy.for(target.toString());
					const wire = proxy.recordPostgres();
					const lostAnswers = lost ? proxy.loseResponses("CREATE ROLE\0") : () => 0;
					const before = liveLeaseClients();
					const boundMs = lost ? 2000 : MAKE_BOUND_MS;
					const tables = new RowTables(
						`fixture rows (${adapter}) > a CREATE ROLE answer that ${lost ? "is lost" : "arrives"}`,
						boundMs,
					);
					const role = (): string =>
						wire.statements.map(row => /^CREATE ROLE (sl_[a-z\d_]+) /.exec(row.sql)?.[1]).find(Boolean) ?? "";
					try {
						const made = tables
							.make(async open => {
								await open(adapter, proxy.urlFor(target.toString()));
							})
							.then(
								() => "made",
								(error: unknown) => messageOf(error),
							);
						if (lost) {
							// The server made the role before the bound ran out: else this row says nothing about a lost answer.
							await until(
								async () =>
									role() !== "" &&
									(await onServer(serverUrl, "SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role()]))
										.length === 1,
								boundMs - 400,
								{ what: "the server to make the fixture's role before the bound ran out", pollMs: 20 },
							);
						}
						const result = await made;
						if (lost && lostAnswers() === 0) throw new Error("UNKNOWN: the proxy lost no answer");
						if (!lost) await tables.drop();
						if (role() === "") throw new Error("UNKNOWN: no CREATE ROLE went through the proxy");
						const left = await onServer(serverUrl, "SELECT rolname FROM pg_catalog.pg_roles WHERE rolname = $1", [
							role(),
						]);
						expect({
							made: lost ? result.includes(`ran out its ${boundMs} ms bound`) : result,
							stopped: lost ? result.includes(STOPPED) : true,
							// The hook names the CREATE ROLE the connection that makes the login ran, whose password no error shows.
							secret: lost ? secretIn(result) : "masked",
							rolesLeft: left.length,
							clients: liveLeaseClients() - before,
						}).toEqual({
							made: lost ? true : "made",
							stopped: true,
							secret: "masked",
							rolesLeft: 0,
							clients: 0,
						});
					} finally {
						await tables.drop().catch(() => undefined);
						if (role()) await onServer(serverUrl, `DROP ROLE IF EXISTS ${role()}`).catch(() => undefined);
						proxy.stop();
					}
				},
				ROW_MS,
			);
		}

		// The fixture's connections are the ones the server named for its login on its database as each opened: one
		// that ran USE since is still the fixture's, and the stop must end its wait, not say it stopped the fixture.
		for (const moved of [false, true]) {
			it.skipIf(postgres)(
				`ends a metadata lock wait of a connection of the fixture's pool ${moved ? "that moved to another database with USE" : "on its database"}: the stop succeeds, and the connection is gone`,
				async () => {
					const serverUrl = url ?? "";
					const root = new SQL(serverUrl, { max: 1 });
					const holderClient = new SQL(serverUrl, { max: 1 });
					const db = await openLeaseDb(adapter, serverUrl, { stoppable: true });
					const elsewhere = `${db.table}_moved`;
					let id = 0;
					try {
						let pool: SqlClient | undefined;
						await db.open({
							lease: STILL,
							poolMax: 3,
							wrap: client => {
								pool = client as SqlClient;
								return client;
							},
						});
						if (!pool) throw new Error("UNKNOWN: the fixture gave its store no client");
						const connections = await Promise.all([pool.reserve(), pool.reserve(), pool.reserve()]);
						const ids = await Promise.all(
							connections.map(async connection => {
								const [row] = (await connection.unsafe("SELECT CONNECTION_ID() AS id")) as ServerRow[];
								return Number(row?.id);
							}),
						);
						if (new Set(ids).size !== 3)
							throw new Error(`UNKNOWN: the pool opened ${new Set(ids).size} connections`);
						id = ids[2] ?? 0;
						// The server named all three for the fixture's login on its database before the third moves.
						const named = await db.named();
						if (named < 3) throw new Error(`UNKNOWN: the server named ${named} connections for the fixture`);
						await root.unsafe(`CREATE DATABASE ${elsewhere}`);
						await root.unsafe(`CREATE TABLE ${elsewhere}.held (id INT)`);
						const holder = await holderClient.reserve();
						await holder.unsafe(`LOCK TABLES ${elsewhere}.held WRITE`);
						const target = connections[2];
						if (moved) await target?.unsafe(`USE ${elsewhere}`);
						void target?.unsafe(`SELECT id FROM ${elsewhere}.held`).catch(() => undefined);
						const [where] = (await root.unsafe("SELECT DATABASE() AS name")) as ServerRow[];
						await until(
							async () => {
								const rows = (await root.unsafe(
									`SELECT DB AS name FROM information_schema.PROCESSLIST WHERE ID = ? AND ${MYSQL_LOCK_WAIT}`,
									[id],
								)) as ServerRow[];
								return rows.length === 1 && rows[0]?.name === (moved ? elsewhere : where?.name);
							},
							6000,
							{ what: "the pool's third connection to wait for the metadata lock on the expected database" },
						);
						const stopped = await db.stop().then(
							() => "returned",
							(error: unknown) => messageOf(error),
						);
						const after = await root.unsafe("SELECT ID FROM information_schema.PROCESSLIST WHERE ID = ?", [id]);
						expect({ stopped, connectionLeft: after.length }).toEqual({ stopped: "returned", connectionLeft: 0 });
					} finally {
						if (id) await root.unsafe(`KILL QUERY ${id}`).catch(() => undefined);
						await holderClient.close({ timeout: 0 });
						await db[Symbol.asyncDispose]();
						await dropLeft(serverUrl, db);
						await root.unsafe(`DROP DATABASE IF EXISTS ${elsewhere}`);
						await root.close({ timeout: 0 });
					}
				},
				60_000,
			);
		}

		// The record of metadata lock holders names tables by database and name: a lock on a table of the same name on
		// another database is not on the fixture's. Its holder's global locks (MariaDB's backup lock, MySQL's GLOBAL
		// intention lock) are still named, as every global lock is. The test servers keep no such record unless the run
		// says one is there (OMP_TEST_SQL_MYSQL_LOCK_RECORD): "plugin", MariaDB's metadata_lock_info, which the row
		// installs if it is not, or "performance_schema", a MySQL server started with it on.
		it.skipIf(postgres || LOCK_RECORD === undefined)(
			"names a metadata lock on the fixture's table and none on a table of the same name on another database",
			async () => {
				const serverUrl = url ?? "";
				const root = new SQL(serverUrl, { max: 1 });
				const db = await openLeaseDb(adapter, serverUrl, { stoppable: true });
				const other = `${db.table}_other`;
				const lockers: SqlClient[] = [];
				let installed = false;
				try {
					const [server] = (await root.unsafe(
						"SELECT VERSION() AS version, @@performance_schema AS ps, (SELECT PLUGIN_STATUS FROM information_schema.PLUGINS " +
							"WHERE PLUGIN_NAME = 'METADATA_LOCK_INFO') AS mdl",
					)) as ServerRow[];
					if (LOCK_RECORD === "plugin") {
						if (!/mariadb/i.test(String(server?.version))) {
							throw new Error(
								`UNKNOWN: the run says the server has the plugin, but it is ${String(server?.version)}`,
							);
						}
						if (server?.mdl !== "ACTIVE") {
							await root.unsafe("INSTALL SONAME 'metadata_lock_info'");
							installed = true;
						}
					} else if (LOCK_RECORD === "performance_schema") {
						if (Number(server?.ps) !== 1)
							throw new Error("UNKNOWN: the run says performance_schema is on, and it is off");
						await root.unsafe(
							"UPDATE performance_schema.setup_instruments SET ENABLED = 'YES' WHERE NAME = 'wait/lock/metadata/sql/mdl'",
						);
					} else {
						throw new Error(
							`OMP_TEST_SQL_MYSQL_LOCK_RECORD must be "plugin" or "performance_schema" (got ${LOCK_RECORD})`,
						);
					}
					await root.unsafe(`CREATE DATABASE ${other}`);
					const otherUrl = new URL(serverUrl);
					otherUrl.pathname = `/${other}`;
					const ids: number[] = [];
					for (const lockerUrl of [serverUrl, otherUrl.toString()]) {
						const client = new SQL(lockerUrl, { max: 1 });
						lockers.push(client);
						await client.unsafe(`CREATE TABLE ${db.table} (id INT)`);
						const connection = await client.reserve();
						const [row] = (await connection.unsafe("SELECT CONNECTION_ID() AS id")) as ServerRow[];
						ids.push(Number(row?.id));
						await connection.unsafe(`LOCK TABLES ${db.table} WRITE`);
					}
					// The record holds both locks: else this row says nothing about the fixture's filter.
					const seen = (await root.unsafe(
						LOCK_RECORD === "plugin"
							? "SELECT THREAD_ID AS id FROM information_schema.METADATA_LOCK_INFO WHERE TABLE_NAME = ?"
							: "SELECT t.PROCESSLIST_ID AS id FROM performance_schema.metadata_locks m JOIN performance_schema.threads t " +
									"ON t.THREAD_ID = m.OWNER_THREAD_ID WHERE m.OBJECT_TYPE = 'TABLE' AND m.OBJECT_NAME = ?",
						[db.table],
					)) as ServerRow[];
					const both = ids.every(lockId => seen.some(row => Number(row.id) === lockId));
					if (!both) throw new Error(`UNKNOWN: the record names ${JSON.stringify(seen)}, not both lockers ${ids}`);
					const [here] = (await root.unsafe("SELECT DATABASE() AS name")) as ServerRow[];
					const named = (await db.waits()).split(" Its server's other sessions:")[0] ?? "";
					console.log(`lock record ${LOCK_RECORD}: ${named}`);
					expect({
						fixtureTable:
							named.includes(`connection ${ids[0]} (`) && named.includes(` on ${here?.name}.${db.table})`),
						otherDatabase: named.includes(` on ${other}.`),
					}).toEqual({ fixtureTable: true, otherDatabase: false });
				} finally {
					await Promise.all(lockers.map(client => client.close({ timeout: 0 })));
					await db[Symbol.asyncDispose]();
					await root.unsafe(`DROP DATABASE IF EXISTS ${other}`);
					await root.unsafe(`DROP TABLE IF EXISTS ${db.table}`);
					if (installed) await root.unsafe("UNINSTALL SONAME 'metadata_lock_info'").catch(() => undefined);
					await root.close({ timeout: 0 });
				}
			},
			60_000,
		);

		// A stoppable fixture opens on every URL the URL's own login opens on: a PostgreSQL URL that names no database
		// (a login then opens the database named as it), and a MySQL URL without TLS (MySQL 8 completes the first login
		// of a login made with a password there only with the server's RSA key, which the client must be let fetch).
		it(`opens a stoppable fixture on ${postgres ? "a URL that names no database" : "a URL without TLS"}, as the URL's own login does`, async () => {
			const variant = new URL(url ?? "");
			if (postgres) variant.pathname = "";
			else variant.searchParams.delete("sslmode");
			const opens = async (stoppable: boolean): Promise<string> => {
				let db: LeaseDb | undefined;
				try {
					db = await openLeaseDb(adapter, variant.toString(), { stoppable });
					await db.open({ lease: STILL });
					return "opened";
				} catch (error) {
					return `refused: ${messageOf(error)}`;
				} finally {
					await db?.[Symbol.asyncDispose]().catch(() => undefined);
				}
			};
			const own = await opens(false);
			if (own !== "opened") throw new Error(`UNKNOWN: the URL's own login does not open there either: ${own}`);
			expect(await opens(true)).toBe("opened");
		}, 60_000);
	});
}

it("stops a fixture whose server has not answered when the hook runs out its bound: no socket and no client is left", async () => {
	const sockets = new Set<Bun.Socket<undefined>>();
	const connected = Promise.withResolvers<void>();
	// A MySQL server that takes the connection and never sends its greeting.
	const listener = Bun.listen<undefined>({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				sockets.add(socket);
				connected.resolve();
			},
			data() {},
			close(socket) {
				sockets.delete(socket);
			},
		},
	});
	const before = liveLeaseClients();
	const tables = new RowTables("fixture rows > a server that never answers", 1500);
	try {
		const making = tables
			.make(async open => {
				await open("mysql", `mysql://root@127.0.0.1:${listener.port}/omp_test`);
			})
			.then(
				() => "made",
				(error: unknown) => messageOf(error),
			);
		if (!(await Promise.race([connected.promise.then(() => true), making.then(() => false)]))) {
			throw new Error("UNKNOWN: the fixture's client never connected, so this row says nothing about its socket");
		}
		const cause = await making;
		await tables.drop();
		// The server hears a socket close after the client closed it.
		await until(() => sockets.size === 0, 2000).catch(() => undefined);
		expect({
			ranOut: cause.includes("ran out its 1500 ms bound"),
			sockets: sockets.size,
			clients: liveLeaseClients() - before,
		}).toEqual({ ranOut: true, sockets: 0, clients: 0 });
	} finally {
		listener.stop(true);
	}
}, 30_000);

it("removes the fixture's directory, and leaves no client, when Bun's SQL refuses its URL", async () => {
	const refused = "postgres://[";
	const construction = await Promise.resolve()
		.then(() => new SQL(refused, { max: 1 }))
		.then(
			async client => {
				await client.close({ timeout: 0 });
				return undefined;
			},
			(error: unknown) => error,
		);
	if (!(construction instanceof Error)) throw new Error("UNKNOWN: Bun's SQL took the URL, so this row says nothing");
	const createSync = TempDir.createSync.bind(TempDir);
	const made: TempDir[] = [];
	const spy = vi.spyOn(TempDir, "createSync").mockImplementation(prefix => {
		const dir = createSync(prefix);
		made.push(dir);
		return dir;
	});
	const before = liveLeaseClients();
	try {
		for (const stoppable of [false, true]) {
			const from = made.length;
			const error = await rejection(openLeaseDb("postgres", refused, { stoppable }));
			const dirs = made.slice(from);
			if (dirs.length === 0) {
				throw new Error(`UNKNOWN: the fixture made no directory (stoppable: ${stoppable}): ${messageOf(error)}`);
			}
			expect({
				stoppable,
				directoriesLeft: dirs.filter(dir => existsSync(dir.path())).length,
				clients: liveLeaseClients() - before,
			}).toEqual({ stoppable, directoriesLeft: 0, clients: 0 });
		}
	} finally {
		spy.mockRestore();
		await Promise.all(made.map(dir => dir.remove()));
	}
});
