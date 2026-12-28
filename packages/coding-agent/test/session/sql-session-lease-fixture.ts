/**
 * Fixtures for the SQL session claim tests: a throwaway database (a SQLite
 * file always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name one, the MySQL one MySQL 8 or MariaDB), a
 * TCP proxy that can freeze or delay a store's connection, and another
 * omp-like process (`sql-session-lease-process.ts`) that holds or resumes a
 * session through its own store. Every database fixture makes its own
 * session and lease tables and drops them, and every store gets its own
 * client, so two stores are two lease holders, as two processes are. A login
 * a MySQL-family test makes is made for the host the server sees for its
 * client (`USER()`), not `'%'`: the anonymous accounts that MariaDB's
 * `mariadb-install-db` makes (`''@'localhost'`, `''@'<host>'`) outrank a
 * `'user'@'%'` login for a client on 127.0.0.1, which then fails with
 * "Access denied".
 */
import * as path from "node:path";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
	type SqlSessionStorageOptions,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL, type Socket, type SocketHandler, type TCPSocketListener } from "bun";
import { SESSION_SQL_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";

type SqlClient = InstanceType<typeof SQL>;

export const LEASE_BACKENDS: ReadonlyArray<{ adapter: SqlSessionStorageAdapter; url: string | undefined }> = [
	{ adapter: "sqlite", url: "sqlite" },
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

/** A MySQL 5.7 server, on which a store that claims sessions refuses to start. */
export const MYSQL57_URL = process.env.OMP_TEST_SQL_MYSQL57_URL;

/**
 * A MySQL-family server started with `innodb_rollback_on_timeout=ON`, on which
 * a lock wait timeout (error 1205) rolls back the whole transaction, not only
 * the statement that waited.
 */
export const MYSQL_ROT_URL = process.env.OMP_TEST_SQL_MYSQL_ROT_URL;

/**
 * Whether the run's PostgreSQL test URLs (`OMP_TEST_SQL_POSTGRES_URL`,
 * `OMP_TEST_POSTGRES_DSN`) reach the server through a transaction-mode
 * pooler, as a run declares with `OMP_TEST_SQL_POSTGRES_POOLER=transaction`.
 * Such a pooler gives each transaction whichever server connection is free,
 * resets none of them between clients, and passes on none of a client's
 * start parameters. So a test whose premise is one server connection's own
 * state cannot hold there: a start parameter, a session-level `SET` that the
 * test's later transactions must meet, or the client's own server
 * connections. That `SET` would also stay on a connection that
 * another test then gets. Each such test runs on a direct connection only,
 * and skips under this declaration, with a comment that says why. Any other
 * value fails the run, so a misspelt declaration cannot run those tests
 * through a pooler.
 */
export const POSTGRES_TRANSACTION_POOLER = transactionPooler(process.env.OMP_TEST_SQL_POSTGRES_POOLER);

function transactionPooler(value: string | undefined): boolean {
	if (value === undefined || value === "") return false;
	if (value === "transaction") return true;
	throw new Error(`OMP_TEST_SQL_POSTGRES_POOLER must be "transaction" or unset (got ${JSON.stringify(value)})`);
}

/** Which server a fixture's database runs on: the MySQL adapter serves MySQL and MariaDB. */
export type LeaseServer = SqlSessionStorageAdapter | "mariadb";

/** The backends whose claim is a lease row with a heartbeat. */
export const ROW_LEASE_BACKENDS = LEASE_BACKENDS.filter(backend => backend.adapter !== "sqlite");

/**
 * Lease timings under which no heartbeat runs during a test: a lease row the
 * test changes or ages stays as the test left it.
 */
export const STILL = { expiryMs: 600_000, heartbeatMs: 300_000 };

/** Milliseconds since the epoch on the database clock, as the store writes lease times. */
export const DB_NOW: Record<SqlSessionStorageAdapter, string> = {
	postgres: "(extract(epoch from clock_timestamp()) * 1000)::bigint",
	mysql: "CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS SIGNED)",
	sqlite: "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)",
};

let sequence = 0;

/** The SQL clients these fixtures opened and have not ended yet. */
const liveClients = new Set<SqlClient>();

/**
 * How many SQL clients these fixtures opened and have not ended yet. A setup that fails part way, and every fixture's
 * disposal, brings it back to where it was.
 */
export function liveLeaseClients(): number {
	return liveClients.size;
}

/**
 * A client of the fixture's database at the width a deployed store uses
 * ({@link SESSION_SQL_POOL_MAX}), not Bun's default pool. A lease case run on a
 * wider pool cannot see a defect that only appears at the cap: the round-4
 * cadence case was green on the default pool while a heartbeat's wait queueing
 * behind the deployed two connections let an unlocked lease expire
 * (INFRA-9191). `max` widens it for a case that needs more connections of its
 * own, never for one whose subject is the store's own pool. `startup` is the
 * PostgreSQL startup parameters of a stoppable fixture (see {@link openLeaseDb}).
 */
function leaseClient(dsn: string, max: number = SESSION_SQL_POOL_MAX, startup?: Record<string, string>): SqlClient {
	const client = new SQL(dsn, startup ? { max, connection: startup } : { max });
	liveClients.add(client);
	return client;
}

async function endLeaseClient(client: SqlClient): Promise<void> {
	await client.end();
	liveClients.delete(client);
}

/** How long a read of {@link LeaseDb.waits}, or the cancel step of {@link LeaseDb.stop}, waits for the server. */
const SERVER_ANSWER_MS = 5_000;
/** How long {@link LeaseDb.stop} waits for the server to end the statements it cancelled. */
const STATEMENTS_END_MS = 10_000;
/**
 * The `client_connection_check_interval` of a stoppable fixture's PostgreSQL connections: a backend whose client
 * closed the connection ends the statement it runs within this time, however long that statement would wait.
 */
const PG_CLIENT_CHECK_MS = 1_000;

/**
 * `read` on a connection of its own to `dsn`, outside every pool of a fixture, closed after it. It fails, as UNKNOWN,
 * when the server has not answered within `ms`.
 */
async function onOwnConnection<T>(dsn: string, ms: number, read: (client: SqlClient) => Promise<T>): Promise<T> {
	const client = new SQL(dsn, { max: 1 });
	const unanswered = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => unanswered.reject(new Error(`UNKNOWN: the server did not answer within ${ms} ms`)),
		ms,
	);
	try {
		return await Promise.race([read(client), unanswered.promise]);
	} finally {
		clearTimeout(timer);
		await client.close({ timeout: 0 });
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * PostgreSQL: each backend of the database that is not idle and that belongs to the fixture `$1` (its connections'
 * `application_name`, or a statement on its tables), and each that waits for a lock, with the backends holding it.
 */
const PG_WAITS = `SELECT w.pid, w.application_name AS app, w.state, w.wait_event_type AS wait_type, w.wait_event AS wait,
	floor(extract(epoch FROM clock_timestamp() - w.state_change) * 1000)::bigint AS ms, left(w.query, 300) AS query,
	(SELECT string_agg(format('backend %s (%s, %s for %s ms; its last statement: %s)', b.pid,
			coalesce(nullif(b.application_name, ''), 'no application_name'), b.state,
			floor(extract(epoch FROM clock_timestamp() - b.state_change) * 1000)::bigint, left(b.query, 300)), '; ')
		FROM pg_catalog.pg_stat_activity b WHERE b.pid = ANY (pg_catalog.pg_blocking_pids(w.pid))) AS held_by
FROM pg_catalog.pg_stat_activity w
WHERE w.datname = current_database() AND w.pid <> pg_catalog.pg_backend_pid() AND w.backend_type = 'client backend'
	AND w.state <> 'idle'
	AND (w.application_name = $1 OR strpos(w.query, $1) > 0 OR cardinality(pg_catalog.pg_blocking_pids(w.pid)) > 0)
ORDER BY w.pid`;

/** PostgreSQL: the backends of the fixture `$1` that still run a statement or are still connected. */
const PG_LEFT = `SELECT pid AS id, state, left(query, 300) AS info FROM pg_catalog.pg_stat_activity
WHERE pid <> pg_catalog.pg_backend_pid() AND (application_name = $1 OR (state = 'active' AND strpos(query, $1) > 0))`;

/** MySQL and MariaDB: each statement the server runs that names the fixture's tables (`?`). */
const MYSQL_STATEMENTS = `SELECT ID AS id, TIME AS seconds, STATE AS state, LEFT(INFO, 300) AS info
FROM information_schema.PROCESSLIST WHERE ID <> CONNECTION_ID() AND INSTR(INFO, ?) > 0 ORDER BY ID`;

/**
 * MySQL and MariaDB: every other session of the server, with its InnoDB transaction, besides the statements on the
 * fixture's tables (`?`) and the fixtures' own reads of the process list. Without performance_schema (off on the test
 * servers) neither server names the holder of a metadata lock, so these are the sessions that may hold it.
 */
const MYSQL_OTHER_SESSIONS = `SELECT p.ID AS id, p.COMMAND AS command, p.TIME AS seconds, p.STATE AS state,
	LEFT(p.INFO, 300) AS info, t.trx_state AS trx, t.trx_started AS trx_started
FROM information_schema.PROCESSLIST p LEFT JOIN information_schema.INNODB_TRX t ON t.trx_mysql_thread_id = p.ID
WHERE p.ID <> CONNECTION_ID() AND p.COMMAND <> 'Daemon'
	AND (p.INFO IS NULL OR (INSTR(p.INFO, ?) = 0 AND INSTR(p.INFO, 'information_schema.PROCESSLIST') = 0))
ORDER BY p.TIME DESC LIMIT 20`;

type ServerRow = Record<string, unknown>;

/** {@link LeaseDb.waits} of the fixture whose tables start with `table`. */
async function fixtureWaits(adapter: SqlSessionStorageAdapter, dsn: string, table: string): Promise<string> {
	if (adapter === "sqlite") return "SQLite has no server to read.";
	try {
		return await onOwnConnection(dsn, SERVER_ANSWER_MS, async probe => {
			if (adapter === "postgres") {
				const rows = (await probe.unsafe(PG_WAITS, [table])) as ServerRow[];
				if (rows.length === 0)
					return "PostgreSQL runs nothing for it, and no backend of its database waits for a lock.";
				return rows
					.map(row => {
						const who =
							row.app === table
								? "a connection of this fixture"
								: `application_name ${String(row.app) || "empty"}`;
						const waiting =
							row.state === "active" && row.wait_type ? `, waiting for ${row.wait_type} ${row.wait}` : "";
						const held = row.held_by ? `; the lock is held by ${row.held_by}` : "";
						return `PostgreSQL backend ${row.pid} (${who}) ${row.state}${waiting} for ${row.ms} ms: ${row.query}${held}`;
					})
					.join("; ");
			}
			const own = (await probe.unsafe(MYSQL_STATEMENTS, [table])) as ServerRow[];
			const others = (await probe.unsafe(MYSQL_OTHER_SESSIONS, [table])) as ServerRow[];
			const statements =
				own.length === 0
					? "The server runs no statement on its tables"
					: own
							.map(row => `connection ${row.id} runs for ${row.seconds} s, "${row.state}": ${row.info}`)
							.join("; ");
			const sessions = others.map(row => {
				const trx = row.trx ? `, InnoDB transaction ${row.trx} since ${String(row.trx_started)}` : "";
				return `${row.id} (${row.command} for ${row.seconds} s${row.state ? `, "${row.state}"` : ""}${trx}${row.info ? `: ${row.info}` : ""})`;
			});
			return `${statements}. The server names no lock holder without performance_schema; its other sessions: ${sessions.join(", ") || "none"}.`;
		});
	} catch (error) {
		return `UNKNOWN: its server's waits could not be read: ${messageOf(error)}`;
	}
}

/**
 * The server side of {@link LeaseDb.stop} for the fixture whose tables start with `table`: cancel each of its
 * statements the server runs, `close` its connections, wait `settleMs` for the statements of connections it could
 * not name, and see the server end the others. Returns what failed.
 */
async function stopOnServer(
	adapter: SqlSessionStorageAdapter,
	dsn: string,
	table: string,
	settleMs: number,
	close: () => Promise<void>,
): Promise<string[]> {
	if (adapter === "sqlite") {
		await close();
		return [];
	}
	const failures: string[] = [];
	const postgres = adapter === "postgres";
	// Cancelled first: a statement whose connection closed can wait on. A PostgreSQL backend waiting for a lock reads
	// a gone client only with `client_connection_check_interval` set (a stoppable fixture's checks every second);
	// MySQL waits on for a metadata lock, and MySQL and MariaDB both wait on for an InnoDB row lock.
	try {
		await onOwnConnection(dsn, SERVER_ANSWER_MS, async probe => {
			if (postgres) {
				await probe.unsafe(
					"SELECT pg_catalog.pg_cancel_backend(pid) FROM pg_catalog.pg_stat_activity " +
						"WHERE pid <> pg_catalog.pg_backend_pid() AND state = 'active' AND (application_name = $1 OR strpos(query, $1) > 0)",
					[table],
				);
				return;
			}
			for (const row of (await probe.unsafe(MYSQL_STATEMENTS, [table])) as ServerRow[]) {
				// The statement may have ended since it was read: the server then knows no such thread.
				await probe.unsafe(`KILL QUERY ${Number(row.id)}`).catch(() => undefined);
			}
		});
	} catch (error) {
		failures.push(`its statements were not cancelled: ${messageOf(error)}`);
	}
	await close();
	// A backend the fixture cannot name, inside a store transaction (where the store sets its own application_name)
	// and in a statement on no table of the fixture, such as start-up's advisory lock, ends once it sees its client
	// gone: a real wait for the server's own check.
	await Bun.sleep(settleMs);
	let left: ServerRow[] = [];
	try {
		left = await onOwnConnection(dsn, STATEMENTS_END_MS + SERVER_ANSWER_MS, async probe => {
			const deadline = Date.now() + STATEMENTS_END_MS;
			for (;;) {
				const rows = (await probe.unsafe(postgres ? PG_LEFT : MYSQL_STATEMENTS, [table])) as ServerRow[];
				if (rows.length === 0 || Date.now() > deadline) return rows;
				// Polls the server: its statements end in their own time once cancelled.
				await Bun.sleep(100);
			}
		});
	} catch (error) {
		failures.push(`UNKNOWN: whether the server still runs its statements: ${messageOf(error)}`);
	}
	if (left.length > 0) {
		failures.push(
			`the server still ran ${left.length} of its statements ${STATEMENTS_END_MS} ms after they were cancelled and ` +
				`their connections closed: ${left.map(row => `${row.id} (${row.state}): ${row.info}`).join("; ")}`,
		);
	}
	return failures;
}

export interface LeaseRow {
	holder: string;
	host: string;
	pid: number;
	/** Milliseconds since the row's last heartbeat, on the database clock. */
	ageMs: number;
}

export interface LeaseDb extends AsyncDisposable {
	[Symbol.asyncDispose](): Promise<void>;
	readonly adapter: SqlSessionStorageAdapter;
	/** The server behind `adapter`, read from the database (`SELECT VERSION()` on MySQL). */
	readonly server: LeaseServer;
	/** The connection URL every store of this fixture opens. */
	readonly dsn: string;
	readonly table: string;
	readonly leaseTable: string;
	readonly dir: TempDir;
	/**
	 * A new store on its own client. `dsn` overrides the URL (a proxy's);
	 * `wrap` wraps the client the store sends its statements through;
	 * `leaseTable` names the fixture's lease table another way (its spelling).
	 * A store loads no row when it opens; the store this gives has loaded
	 * every row (`refresh()`), as the cases read and write paths
	 * synchronously, unless `load` is false.
	 */
	open(
		options?: Partial<
			Pick<SqlSessionStorageOptions, "claims" | "lease" | "createTable" | "leaseTable" | "maxBlobBytes">
		> & {
			dsn?: string;
			wrap?: (client: SqlSessionStorageClient) => SqlSessionStorageClient;
			load?: boolean;
			/**
			 * How many connections the store's client may open. Defaults to the deployed
			 * {@link SESSION_SQL_POOL_MAX}. A case whose subject is not the store's own pool, and whose harness
			 * holds a connection of that pool for its own purpose (a gated append, a recording proxy), widens it
			 * and says why; such a case is not evidence about behaviour at the deployed width.
			 */
			poolMax?: number;
		},
	): Promise<SqlSessionStorage>;
	/** Run `query` on the fixture's own client; `@1`, `@2` … are the dialect's placeholders. */
	sql(query: string, values?: unknown[]): Promise<Array<Record<string, unknown>>>;
	/** The stored content of `file` (row and parts), its `byte_len` and its title, or `undefined` when it has no row. */
	row(file: string): Promise<{ content: string; byteLen: number; title: string | null } | undefined>;
	/** Every session path the table holds, in order. */
	paths(): Promise<string[]>;
	/** The lease rows of `sessionId`. */
	leases(sessionId: string): Promise<LeaseRow[]>;
	/** Move `sessionId`'s heartbeat back by `ms` on the database clock. */
	ageLease(sessionId: string, ms: number): Promise<void>;
	/**
	 * Lock `sessionId`'s lease row `FOR UPDATE` in a transaction of another
	 * connection, held until the returned function runs, as a slow or stuck
	 * client would.
	 */
	lockLeaseRow(sessionId: string): Promise<() => Promise<void>>;
	/**
	 * What the server runs for the fixture now, read on a connection of its own: each statement of the fixture, how
	 * long it has run and what it waits for, and the session that holds the lock it waits for (on MySQL and MariaDB,
	 * which name no lock holder here, every other session). It says UNKNOWN for what it could not read, and never
	 * rejects.
	 */
	waits(): Promise<string>;
	/**
	 * End the fixture at once, as a hook that ran out its bound must: cancel each statement the server runs for it
	 * (`pg_cancel_backend`, MySQL's `KILL QUERY`), close its connections without waiting for them, give a PostgreSQL
	 * backend it could not name time to see its client gone, see on a connection of its own that the server runs none
	 * of the statements it can name, and remove its directory. Its tables are left, and disposing it does nothing
	 * more. Rejects, naming what is left, when the server still runs one of those statements.
	 */
	stop(): Promise<void>;
	/** Drop the fixture's tables and close its clients; narrows AsyncDisposable's PromiseLike to Promise. */
	[Symbol.asyncDispose](): Promise<void>;
}

/**
 * A database fixture with its own session and lease tables. With `stoppable`, every PostgreSQL connection it opens
 * names it by `application_name` (its table name; the store sets its own inside a transaction) and ends a statement
 * whose client has gone within a second (`client_connection_check_interval`), so {@link LeaseDb.stop} can cancel its
 * statements and ends even one it could not name. Other fixtures leave both settings alone, as some cases read them.
 */
export async function openLeaseDb(
	adapter: SqlSessionStorageAdapter,
	url: string,
	{ stoppable = false }: { stoppable?: boolean } = {},
): Promise<LeaseDb> {
	await using acquired = new AsyncDisposableStack();
	const dir = acquired.adopt(TempDir.createSync(`@omp-sql-lease-${adapter}-`), created => created.remove());
	const dsn = adapter === "sqlite" ? `sqlite://${dir.join("sessions.db")}` : url;
	const table = `sl_${process.pid}_${Date.now().toString(36)}_${sequence++}`;
	const leaseTable = `${table}_leases`;
	const startup =
		stoppable && adapter === "postgres"
			? { application_name: table, client_connection_check_interval: `${PG_CLIENT_CHECK_MS}ms` }
			: undefined;
	/** Every client the fixture opened, which {@link LeaseDb.stop} closes. */
	const clients = new Set<SqlClient>();
	const fixtureClient = (clientDsn: string, max?: number): SqlClient => {
		const client = leaseClient(clientDsn, max, startup);
		clients.add(client);
		return client;
	};
	// The fixture's own connection, outside the store's pool: it reads and locks rows while the store runs.
	const admin = fixtureClient(dsn, 1);
	acquired.defer(() => endLeaseClient(admin));
	// Another process may hold the SQLite write lock for a moment.
	if (adapter === "sqlite") await admin.unsafe("PRAGMA busy_timeout = 5000");
	const stores: Array<{ storage: SqlSessionStorage; client: SqlClient }> = [];
	const [version] =
		adapter === "mysql" ? ((await admin.unsafe("SELECT VERSION() AS version")) as Array<{ version: string }>) : [];
	const server: LeaseServer = /mariadb/i.test(version?.version ?? "") ? "mariadb" : adapter;
	const placeholder = (index: number): string => (adapter === "postgres" ? `$${index}` : "?");
	const sql = async (query: string, values: unknown[] = []): Promise<Array<Record<string, unknown>>> =>
		(await admin.unsafe(
			query.replace(/@(\d+)/g, (_match, index: string) => placeholder(Number(index))),
			values,
		)) as Array<Record<string, unknown>>;
	const resources = acquired.move();
	let stopped = false;
	return {
		adapter,
		server,
		dsn,
		table,
		leaseTable,
		dir,
		sql,
		async open(options = {}) {
			const { dsn: storeDsn, wrap, load, poolMax, ...storeOptions } = options;
			const client = fixtureClient(storeDsn ?? dsn, poolMax);
			let storage: SqlSessionStorage;
			try {
				storage = await SqlSessionStorage.create({
					client: wrap ? wrap(client) : client,
					table,
					leaseTable,
					claims: true,
					...storeOptions,
				});
			} catch (error) {
				await endLeaseClient(client);
				throw error;
			}
			stores.push({ storage, client });
			if (load !== false) await storage.refresh();
			return storage;
		},
		async row(file) {
			const [row] = await sql(`SELECT content, byte_len, title FROM ${table} WHERE path = @1`, [file]);
			if (!row) return undefined;
			const parts = await sql(`SELECT content FROM ${table}_parts WHERE path = @1 ORDER BY start_offset`, [file]);
			return {
				content: String(row.content) + parts.map(part => String(part.content)).join(""),
				byteLen: Number(row.byte_len),
				title: row.title === null || row.title === undefined ? null : String(row.title),
			};
		},
		async paths() {
			return (await sql(`SELECT path FROM ${table} ORDER BY path`)).map(row => String(row.path));
		},
		async leases(sessionId) {
			const rows = await sql(
				`SELECT holder, host, pid, ${DB_NOW[adapter]} - heartbeat_at AS age FROM ${leaseTable} WHERE session_id = @1`,
				[sessionId],
			);
			return rows.map(row => ({
				holder: String(row.holder),
				host: String(row.host),
				pid: Number(row.pid),
				ageMs: Number(row.age),
			}));
		},
		async ageLease(sessionId, ms) {
			await sql(`UPDATE ${leaseTable} SET heartbeat_at = heartbeat_at - @1 WHERE session_id = @2`, [ms, sessionId]);
		},
		async lockLeaseRow(sessionId) {
			const locker = fixtureClient(dsn, 1);
			const locked = Promise.withResolvers<void>();
			const unlock = Promise.withResolvers<void>();
			const held = locker.transaction(async transaction => {
				await transaction.unsafe(
					`SELECT holder FROM ${leaseTable} WHERE session_id = ${placeholder(1)} FOR UPDATE`,
					[sessionId],
				);
				locked.resolve();
				await unlock.promise;
			});
			held.catch((err: unknown) => locked.reject(err));
			try {
				await locked.promise;
			} catch (error) {
				await endLeaseClient(locker);
				throw error;
			}
			return async () => {
				unlock.resolve();
				try {
					await held;
				} finally {
					await endLeaseClient(locker);
				}
			};
		},
		waits: () => fixtureWaits(adapter, dsn, table),
		async stop() {
			stopped = true;
			const failures = await stopOnServer(adapter, dsn, table, startup ? 2 * PG_CLIENT_CHECK_MS : 0, async () => {
				await Promise.all([...clients].map(client => client.close({ timeout: 0 })));
				for (const client of clients) liveClients.delete(client);
			});
			await resources.disposeAsync().catch((error: unknown) => failures.push(messageOf(error)));
			if (failures.length > 0) throw new Error(`fixture ${table} did not stop: ${failures.join("; ")}`);
		},
		async [Symbol.asyncDispose]() {
			if (stopped) return;
			await using cleanup = new AsyncDisposableStack();
			// Disposed last: the admin connection and the fixture's directory.
			cleanup.defer(() => resources.disposeAsync());
			cleanup.defer(() => dropSessionStoreTables(admin, table, leaseTable));
			for (const { storage, client } of stores) {
				cleanup.defer(async () => {
					try {
						await storage.releaseHeldClaims?.();
						await storage.drain().catch(() => undefined);
					} finally {
						await endLeaseClient(client);
					}
				});
			}
		},
	};
}

/**
 * How long a hook that ran out its bound has, past it, to read what its fixtures wait on, stop them and see its own
 * work end: {@link LeaseDb.waits} and each step of {@link LeaseDb.stop} answer within bounds of their own.
 */
const HOOK_STOP_MS = 30_000;
/** How long a hook that stopped its fixtures waits for its own work to end. */
const HOOK_WORK_END_MS = 5_000;

/**
 * Run `work`, a hook's making or dropping of `fixtures`' tables, under `boundMs`. When the bound runs out, log which
 * statements the server runs for `fixtures` and whose lock they wait for, stop `fixtures`, and fail with that cause:
 * Bun's own hook timeout names neither, and leaves the statement running while the next row runs.
 */
async function withinBound(
	hook: string,
	fixtures: readonly LeaseDb[],
	boundMs: number,
	work: () => Promise<void>,
): Promise<void> {
	const running = work();
	const ranOut = Promise.withResolvers<false>();
	const timer = setTimeout(() => ranOut.resolve(false), boundMs);
	try {
		if (await Promise.race([running.then(() => true), ranOut.promise])) return;
	} finally {
		clearTimeout(timer);
	}
	const waits = await Promise.all(fixtures.map(async db => `Fixture ${db.table}: ${await db.waits()}`));
	const cause = `${hook} ran out its ${boundMs} ms bound. ${waits.join(" ") || "It had opened no fixture yet."}`;
	console.error(cause);
	const stopped = await Promise.allSettled(fixtures.map(db => db.stop()));
	const failures = stopped.flatMap(outcome => (outcome.status === "rejected" ? [messageOf(outcome.reason)] : []));
	// A real-time bound on the hook's own work, which ends once its statements are cancelled and connections closed.
	const ended = await Promise.race([
		running.then(
			() => true,
			() => true,
		),
		Bun.sleep(HOOK_WORK_END_MS).then(() => false),
	]);
	if (!ended) failures.push(`UNKNOWN: its work had not ended ${HOOK_WORK_END_MS} ms after its fixtures stopped.`);
	const outcome =
		failures.length > 0
			? failures.join(" ")
			: "Its fixtures' statements were cancelled and their connections closed; their tables are left.";
	throw new Error(`${cause} ${outcome}`);
}

/** `failures` as one error: the only one, or one that holds them all and whose message names each. */
function together(hook: string, failures: ReadonlyArray<readonly [what: string, error: unknown]>): unknown {
	if (failures.length === 1) return failures[0][1];
	return new AggregateError(
		failures.map(([, error]) => error),
		`${hook} failed ${failures.length} times: ${failures.map(([what, error]) => `${what}: ${messageOf(error)}`).join(" | ")}`,
	);
}

/**
 * The fixtures whose tables a row's hooks make before the row and drop after it, so that the row's own timeout and
 * windows cover only the lock waits it asserts: a CREATE or DROP TABLE waits for the server to flush its data
 * dictionary, which on a node busy with I/O took seconds a table. Each hook runs under `boundMs`. One that runs it out
 * logs and throws the statements it waits on and whose locks those are, and stops its fixtures, so that none of its
 * statements runs on into the next row. Give either hook {@link RowTables.hookMs} as Bun's timeout.
 */
export class RowTables {
	readonly #name: string;
	readonly #boundMs: number;
	readonly #opened: LeaseDb[] = [];
	/** Bun's timeout for either hook: the bound, and the time a hook that ran it out takes to stop its fixtures. */
	readonly hookMs: number;

	/** `name` names the rows in what a hook logs and throws. */
	constructor(name: string, boundMs: number) {
		this.#name = name;
		this.#boundMs = boundMs;
		this.hookMs = boundMs + HOOK_STOP_MS;
	}

	/**
	 * For `beforeEach`: `make` opens the row's fixtures with `open` and makes their tables (a store's first open). A
	 * failure drops what it had made, as `afterEach` would, and every error is reported together.
	 */
	async make(
		make: (open: (adapter: SqlSessionStorageAdapter, url: string) => Promise<LeaseDb>) => Promise<void>,
	): Promise<void> {
		const hook = `beforeEach of ${this.#name}`;
		try {
			await withinBound(hook, this.#opened, this.#boundMs, () =>
				make(async (adapter, url) => {
					const db = await openLeaseDb(adapter, url, { stoppable: true });
					this.#opened.push(db);
					return db;
				}),
			);
		} catch (error) {
			throw together(hook, [["its tables", error], ...(await this.#dropEach(hook))]);
		}
	}

	/**
	 * For `afterEach`: drop each fixture's tables and close its connections, all at once and each under the bound. A
	 * fixture that fails or runs out the bound keeps none of the others from being dropped, and every error is
	 * reported together.
	 */
	async drop(): Promise<void> {
		const hook = `afterEach of ${this.#name}`;
		const failures = await this.#dropEach(hook);
		if (failures.length > 0) throw together(hook, failures);
	}

	async #dropEach(hook: string): Promise<Array<readonly [string, unknown]>> {
		const fixtures = this.#opened.splice(0);
		const dropped = await Promise.allSettled(
			fixtures.map(db => withinBound(hook, [db], this.#boundMs, () => db[Symbol.asyncDispose]())),
		);
		return dropped.flatMap((outcome, index) =>
			outcome.status === "rejected" ? [[`fixture ${fixtures[index]?.table}`, outcome.reason] as const] : [],
		);
	}
}

/** A current-version transcript of session `id`: its header and one user turn. */
export function transcript(id: string, text: string, cwd = "/project"): string {
	const timestamp = "2026-11-17T00:00:00.000Z";
	return `${[
		{ type: "session", version: 3, id, timestamp, cwd },
		{ type: "message", id: "m1", parentId: null, timestamp, message: { role: "user", content: text, timestamp: 1 } },
	]
		.map(entry => JSON.stringify(entry))
		.join("\n")}\n`;
}

/** A user message, as `SessionManager.appendMessage` takes it. */
export function userTurn(content: string) {
	return { role: "user" as const, content, timestamp: Date.now() };
}

/** As an older build, which claims nothing, does: append the user turn `text`, with id `id`, to the session at `file`. */
export async function appendAsOlderBuild(db: LeaseDb, file: string, id: string, text: string): Promise<void> {
	const older = await db.open({ claims: false });
	const writer = older.openWriter(file);
	await writer.append(
		`${JSON.stringify({ type: "message", id, parentId: null, timestamp: "2026-11-17T00:00:09.000Z", message: userTurn(text) })}\n`,
	);
	await writer.close();
	await older.drain();
}

/**
 * A database of its own on the server `url` names, under the CLI's default table names, the DSN that reaches it and
 * a client on it, for tests that run the CLI against it.
 */
export async function cliDatabase(
	adapter: SqlSessionStorageAdapter,
	url: string,
): Promise<AsyncDisposable & { dsn: string; sql: SqlClient }> {
	// Each resource's release is registered as it is taken, so a setup that fails part way gives back what it took,
	// and a disposal whose drop fails still ends both clients.
	await using setup = new AsyncDisposableStack();
	const name = `omp_cli_${process.pid}_${Date.now().toString(36)}_${sequence++}`;
	const admin = leaseClient(url);
	setup.defer(() => endLeaseClient(admin));
	await admin.unsafe(`CREATE DATABASE ${name}`);
	setup.defer(async () => {
		await admin.unsafe(`DROP DATABASE IF EXISTS ${name}${adapter === "postgres" ? " WITH (FORCE)" : ""}`);
	});
	const dsn = new URL(url);
	dsn.pathname = `/${name}`;
	const sql = leaseClient(dsn.toString());
	setup.defer(() => endLeaseClient(sql));
	const owned = setup.move();
	return {
		dsn: dsn.toString(),
		sql,
		async [Symbol.asyncDispose]() {
			await owned.disposeAsync();
		},
	};
}

/**
 * A stored session `id` for a CLI run in `dir`, written through `dsn`: the CLI's home, whose default model is a
 * loopback that fails any request (none at all with `model: false`), the session directory, the session's file,
 * and a DSN file naming `dsn`.
 */
export async function cliSession(dir: TempDir, dsn: string, id: string, options: { model?: boolean } = {}) {
	const cwd = dir.path();
	const home = dir.join("home");
	const sessionDir = dir.join("sessions");
	const file = path.join(sessionDir, `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	const agentDir = path.join(home, ".omp", "agent");
	if (options.model !== false) {
		await Bun.write(
			path.join(agentDir, "models.yml"),
			JSON.stringify({
				providers: {
					loopback: {
						baseUrl: "http://127.0.0.1:9/v1",
						api: "openai-completions",
						auth: "none",
						models: [
							{
								id: "default-model",
								name: "Default Model",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 131072,
								maxTokens: 1024,
							},
						],
					},
				},
			}),
		);
	}
	await Bun.write(
		path.join(agentDir, "config.yml"),
		JSON.stringify(
			options.model === false
				? { retry: { enabled: false } }
				: { modelRoles: { default: "loopback/default-model" }, retry: { enabled: false } },
		),
	);
	const dsnFile = dir.join("dsn");
	await Bun.write(dsnFile, `${dsn}\n`);
	{
		// The client ends whether or not the write lands; a failed end never hides the write's own error.
		await using writing = new AsyncDisposableStack();
		const client = leaseClient(dsn);
		writing.defer(() => endLeaseClient(client));
		const store = await SqlSessionStorage.create({ client, claims: false });
		await store.writeText(file, transcript(id, "before", cwd));
		await store.drain();
	}
	return { cwd, home, sessionDir, file, dsnFile };
}

/** The error `promise` rejects with; fails when it resolves. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("expected a rejection");
		},
		(err: unknown) => err,
	);
}

/**
 * Wait until `check` holds, polling every `pollMs`; fails after `ms`, naming
 * `what` when given.
 */
export async function until(
	check: () => Promise<boolean> | boolean,
	ms = 10_000,
	{ what, pollMs = 25 }: { what?: string; pollMs?: number } = {},
): Promise<void> {
	const deadline = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > deadline) {
			throw new Error(
				what === undefined
					? `the condition did not hold within ${ms} ms`
					: `timed out after ${ms} ms waiting for ${what}`,
			);
		}
		await Bun.sleep(pollMs);
	}
}

/**
 * The `reserve` of a wrapper of `client`: each call reserves one real
 * connection of `client` and hands the store that connection with its
 * `unsafe` wrapped by `wrap`, as the wrapper wraps a transaction's, so a
 * wrapper keeps what it records or injects on PostgreSQL, where the store
 * sends every statement on a reserved connection, and on MySQL, where a
 * chunked read's snapshot transaction runs on one (see
 * `SqlSessionStorageClient.reserve`). `wrap` runs once per reserved
 * connection. Empty when `client` has no `reserve`; on MySQL the store then
 * runs that transaction through the wrapper's `transaction()`.
 */
export function reserveWrapped(
	client: SqlSessionStorageClient,
	wrap: (connection: SqlSessionStorageTransaction) => SqlSessionStorageTransaction,
): Pick<SqlSessionStorageClient, "reserve"> {
	const reserve = client.reserve?.bind(client);
	if (!reserve) return {};
	return {
		async reserve() {
			const connection = await reserve();
			return {
				unsafe: wrap(connection).unsafe,
				release: () => connection.release(),
				close: () => connection.close(),
			};
		},
	};
}

/** A client from {@link gatedClient} and the gate that holds its transactions open. */
export interface GatedClient {
	readonly client: SqlSessionStorageClient;
	/** Hold the next transaction that runs a matching statement right after it. */
	close(): void;
	/** Resolves once a transaction waits at the closed gate. */
	paused(): Promise<void>;
	/** Let the waiting transaction go on. */
	open(): void;
}

/**
 * `client`, whose transactions (on PostgreSQL, its reserved connections)
 * pause right after (or, with `when: "before"`, right before) the statement
 * `pause` matches, until the test opens the gate: so a write transaction
 * stays open with the test choosing how long.
 */
export function gatedClient(
	client: SqlSessionStorageClient,
	pause: RegExp,
	when: "before" | "after" = "after",
): GatedClient {
	let gate: PromiseWithResolvers<void> | undefined;
	let reached = Promise.withResolvers<void>();
	const hold = async (query: string): Promise<void> => {
		if (!gate || !pause.test(query)) return;
		reached.resolve();
		await gate.promise;
	};
	const gated = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (when === "before") await hold(query);
			const result = await executor.unsafe(query, values);
			if (when === "after") await hold(query);
			return result;
		},
	});
	const wrapped: SqlSessionStorageClient = {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(gated(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, gated),
	};
	return {
		client: wrapped,
		close() {
			gate = Promise.withResolvers<void>();
			reached = Promise.withResolvers<void>();
		},
		paused: () => reached.promise,
		open() {
			gate?.resolve();
			gate = undefined;
		},
	};
}

type Upstream = { unix: string } | { hostname: string; port: number };

interface ProxySide {
	socket: Socket<ProxyPair> | undefined;
	/** Bytes not yet written to `socket`, in order: queued while frozen, delayed, or refused by back-pressure. */
	pending: Uint8Array[];
}

interface ProxyPair {
	toUpstream: ProxySide;
	toClient: ProxySide;
	/** Responses held back by {@link TcpProxy.delayResponses}, each with the time it may go. */
	delayed: Array<{ at: number; data: Uint8Array }>;
	timer: Timer | undefined;
	/** The parser of what this connection's client sends, while the proxy records (see {@link TcpProxy.recordPostgres}). */
	wire: PostgresFrontendParser | undefined;
}

/** One statement a PostgreSQL client ran through a recording {@link TcpProxy}, as the wire carried it. */
export interface WireStatement {
	/** The connection it ran on, numbered from 1 in the order the proxy accepted them. */
	readonly connection: number;
	/** `query`: a simple-protocol Query; `execute`: an Execute of a statement the client parsed (prepared) earlier. */
	readonly protocol: "query" | "execute";
	readonly sql: string;
}

/** What a recording {@link TcpProxy} saw: every statement, and each connection's startup parameters. */
export interface WireRecord {
	readonly statements: WireStatement[];
	readonly startups: Array<Record<string, string>>;
}

/** The PostgreSQL protocol 3.0 version code, and the SSL and GSS encryption request codes a client may send first. */
const PG_PROTOCOL_3 = 196608;
const PG_ENCRYPTION_REQUESTS = new Set([80877103, 80877104]);

/**
 * Reads the frontend half of one PostgreSQL connection: the startup message
 * (after any SSL or GSS request), then typed messages. A simple Query is a
 * statement; a Parse names a statement's text, a Bind ties a portal to it,
 * and an Execute of that portal runs it.
 */
class PostgresFrontendParser {
	#buffer = new Uint8Array(0);
	#starting = true;
	readonly #parsed = new Map<string, string>();
	readonly #portals = new Map<string, string>();

	constructor(
		readonly connection: number,
		readonly record: WireRecord,
	) {}

	feed(bytes: Uint8Array): void {
		const joined = new Uint8Array(this.#buffer.byteLength + bytes.byteLength);
		joined.set(this.#buffer);
		joined.set(bytes, this.#buffer.byteLength);
		this.#buffer = joined;
		for (;;) {
			const buffer = this.#buffer;
			const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
			if (this.#starting) {
				if (buffer.byteLength < 8) return;
				const length = view.getInt32(0);
				if (buffer.byteLength < length) return;
				const code = view.getInt32(4);
				if (!PG_ENCRYPTION_REQUESTS.has(code)) {
					this.#starting = false;
					if (code === PG_PROTOCOL_3) this.record.startups.push(startupParameters(buffer.subarray(8, length)));
				}
				this.#buffer = buffer.subarray(length);
				continue;
			}
			if (buffer.byteLength < 5) return;
			const length = view.getInt32(1);
			if (buffer.byteLength < 1 + length) return;
			this.#message(String.fromCharCode(buffer[0] as number), buffer.subarray(5, 1 + length));
			this.#buffer = buffer.subarray(1 + length);
		}
	}

	#message(type: string, body: Uint8Array): void {
		const [first, afterFirst] = cString(body, 0);
		if (type === "Q") this.record.statements.push({ connection: this.connection, protocol: "query", sql: first });
		else if (type === "P") this.#parsed.set(first, cString(body, afterFirst)[0]);
		else if (type === "B") this.#portals.set(first, cString(body, afterFirst)[0]);
		else if (type === "E") {
			const sql = this.#parsed.get(this.#portals.get(first) ?? "") ?? "";
			this.record.statements.push({ connection: this.connection, protocol: "execute", sql });
		}
	}
}

/** The NUL-terminated string at `start` of `bytes`, and the offset just past its NUL. */
function cString(bytes: Uint8Array, start: number): [string, number] {
	let end = bytes.indexOf(0, start);
	if (end === -1) end = bytes.byteLength;
	return [new TextDecoder().decode(bytes.subarray(start, end)), end + 1];
}

/** A startup message's parameters: name and value pairs, each NUL-terminated, ending at an empty name. */
function startupParameters(bytes: Uint8Array): Record<string, string> {
	const parameters: Record<string, string> = {};
	let offset = 0;
	for (;;) {
		const [name, afterName] = cString(bytes, offset);
		if (name === "") return parameters;
		const [value, afterValue] = cString(bytes, afterName);
		parameters[name] = value;
		offset = afterValue;
	}
}

/**
 * A TCP proxy in front of a database, so a store's connection can be frozen
 * (nothing passes either way) or its responses delayed while requests pass,
 * and what PostgreSQL clients send through it recorded.
 */
export class TcpProxy {
	readonly #server: TCPSocketListener<ProxyPair>;
	readonly #pairs = new Set<ProxyPair>();
	#frozen = false;
	#delayMs = 0;
	#record: WireRecord | undefined;
	#connections = 0;

	private constructor(upstream: Upstream) {
		this.#server = Bun.listen<ProxyPair>({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				open: client => {
					const pair: ProxyPair = {
						toUpstream: { socket: undefined, pending: [] },
						toClient: { socket: client, pending: [] },
						delayed: [],
						timer: undefined,
						wire: this.#record ? new PostgresFrontendParser(++this.#connections, this.#record) : undefined,
					};
					client.data = pair;
					this.#pairs.add(pair);
					const handler: SocketHandler<ProxyPair> = {
						data: (_socket, data) => this.#fromUpstream(pair, new Uint8Array(data)),
						drain: socket => this.#flush(pair.toUpstream, socket),
						close: () => {
							pair.toClient.socket?.end();
						},
						error: () => {
							pair.toClient.socket?.end();
						},
					};
					const connecting =
						"unix" in upstream
							? Bun.connect<ProxyPair>({ unix: upstream.unix, data: pair, socket: handler })
							: Bun.connect<ProxyPair>({
									hostname: upstream.hostname,
									port: upstream.port,
									data: pair,
									socket: handler,
								});
					void connecting.then(
						socket => {
							pair.toUpstream.socket = socket;
							if (!this.#frozen) this.#flush(pair.toUpstream);
						},
						() => client.end(),
					);
				},
				data: (client, data) => {
					const side = client.data.toUpstream;
					client.data.wire?.feed(new Uint8Array(data));
					side.pending.push(new Uint8Array(data));
					if (!this.#frozen) this.#flush(side);
				},
				drain: client => this.#flush(client.data.toClient, client),
				close: client => {
					client.data.toUpstream.socket?.end();
					this.#pairs.delete(client.data);
				},
				error: client => {
					client.data.toUpstream.socket?.end();
				},
			},
		});
	}

	static start(upstream: Upstream): TcpProxy {
		return new TcpProxy(upstream);
	}

	/** A proxy in front of the database `url` names (a PostgreSQL URL may name a Unix socket with `?host=`). */
	static for(url: string): TcpProxy {
		const parsed = new URL(url);
		const socketDir = parsed.searchParams.get("host");
		if (socketDir?.startsWith("/")) {
			return TcpProxy.start({ unix: path.join(socketDir, `.s.PGSQL.${parsed.port || "5432"}`) });
		}
		return TcpProxy.start({ hostname: parsed.hostname, port: Number(parsed.port) });
	}

	/** `url` with its host and port replaced by this proxy's. */
	urlFor(url: string): string {
		const parsed = new URL(url);
		parsed.searchParams.delete("host");
		parsed.hostname = "127.0.0.1";
		parsed.port = String(this.#server.port);
		return parsed.toString();
	}

	/**
	 * Record what every PostgreSQL connection opened through this proxy from
	 * now on sends: its startup parameters, and each statement it runs, in the
	 * order it sends them.
	 */
	recordPostgres(): WireRecord {
		this.#record = { statements: [], startups: [] };
		return this.#record;
	}

	/** Stop passing bytes either way; they queue until {@link thaw}. */
	freeze(): void {
		this.#frozen = true;
	}

	/** Bytes the clients sent that wait to reach the database: what a frozen connection was asked to carry. */
	queuedToUpstreamBytes(): number {
		let bytes = 0;
		for (const pair of this.#pairs) for (const chunk of pair.toUpstream.pending) bytes += chunk.byteLength;
		return bytes;
	}

	thaw(): void {
		this.#frozen = false;
		for (const pair of this.#pairs) {
			this.#flush(pair.toUpstream);
			this.#releaseDelayed(pair);
		}
	}

	/** Hold every response back by `ms` (0 stops delaying); requests still pass at once. */
	delayResponses(ms: number): void {
		this.#delayMs = ms;
		for (const pair of this.#pairs) this.#releaseDelayed(pair);
	}

	stop(): void {
		for (const pair of this.#pairs) {
			clearTimeout(pair.timer);
			pair.toClient.socket?.end();
			pair.toUpstream.socket?.end();
		}
		this.#server.stop(true);
	}

	#fromUpstream(pair: ProxyPair, data: Uint8Array): void {
		pair.delayed.push({ at: Date.now() + this.#delayMs, data });
		this.#releaseDelayed(pair);
	}

	/** Move every delayed response whose time has come to the client, in order, and wait for the next. */
	#releaseDelayed(pair: ProxyPair): void {
		clearTimeout(pair.timer);
		pair.timer = undefined;
		if (this.#frozen) return;
		const now = Date.now();
		// A lowered delay lets a held response go no later than a new one would.
		const cap = now + this.#delayMs;
		while (pair.delayed.length > 0) {
			const next = pair.delayed[0];
			if (next && Math.min(next.at, cap) > now) break;
			pair.toClient.pending.push((pair.delayed.shift() as { data: Uint8Array }).data);
		}
		this.#flush(pair.toClient);
		const next = pair.delayed[0];
		if (next) pair.timer = setTimeout(() => this.#releaseDelayed(pair), Math.max(1, Math.min(next.at, cap) - now));
	}

	#flush(side: ProxySide, socket = side.socket): void {
		if (!socket || this.#frozen) return;
		while (side.pending.length > 0) {
			const chunk = side.pending[0] as Uint8Array;
			const written = socket.write(chunk);
			if (written < chunk.byteLength) {
				side.pending[0] = chunk.subarray(Math.max(0, written));
				return;
			}
			side.pending.shift();
		}
	}
}

const PROCESS_SCRIPT = path.join(import.meta.dir, "sql-session-lease-process.ts");

/** The configuration a {@link LeaseProcess} opens its store with. */
export interface LeaseProcessConfig {
	dsn: string;
	table: string;
	leaseTable: string;
	lease?: { expiryMs: number; heartbeatMs: number };
	/** `file`: the process runs on file storage instead, for the paths only it has; the other fields are unused. */
	storage?: "file";
	/**
	 * The store answers the holder lookup (`sessionClaimHolder`) only after this many ms, as a database slow to
	 * answer does, so an `OMP_SESSION_EXCLUSIVE=1` stop exits that much later; file storage, which names no holder,
	 * gets one that answers nothing.
	 */
	holderLookupMs?: number;
}

/** What a {@link LeaseProcess} answers each command with. */
export interface LeaseProcessReport {
	/** The session id its manager writes, or the outcome of a bare claim. */
	sessionId?: string;
	sessionFile?: string;
	held?: boolean;
	/** An `openWaiting`'s answer: whether its claim waits for another holder. */
	waiting?: boolean;
	/** The session's stored content a `claim` with `read` saw right after claiming, `null` when there was none. */
	content?: string | null;
	/** Persistence notices its manager raised, in order. */
	notices?: Array<{ reason: string; from: string; to: string }>;
	/** The session id an extension saw at `session_start`. */
	sessionStartId?: string;
	/** The session events a `switch` saw, each with the id and how long after the switch began. */
	events?: Array<{ type: string; id: string; afterSwitchStartMs: number }>;
	/** The manager ids a `switch` read once a second while it switched, and the session it switched from. */
	polled?: string[];
	scratchId?: string;
	/** A `defaultSessionDir`'s answer. */
	sessionDir?: string;
	/** Milliseconds the command took. */
	elapsedMs?: number;
	/** What the command wrote to stderr. */
	stderr?: string;
	error?: string;
}

/**
 * Another omp-like process with its own store on a fixture database. Each
 * command is one JSON line on stdin and one {@link LeaseProcessReport} line
 * on stdout (see `sql-session-lease-process.ts` for the commands).
 */
export class LeaseProcess implements AsyncDisposable {
	readonly #child: Bun.Subprocess<"pipe", "pipe", "pipe">;
	readonly #stdout: { read(): Promise<{ done: boolean; value?: Uint8Array }> };
	#buffered = "";
	/** Everything the process wrote to stderr so far, read as it arrives. */
	#stderrText = "";
	/** Settles when stderr ends. */
	readonly #stderrEnded: Promise<void>;
	#stderrDone = false;
	/** Settles at the next stderr chunk or its end; replaced at each chunk. */
	#stderrChanged = Promise.withResolvers<void>();

	private constructor(child: Bun.Subprocess<"pipe", "pipe", "pipe">) {
		this.#child = child;
		this.#stdout = child.stdout.getReader();
		this.#stderrEnded = (async () => {
			const decoder = new TextDecoder();
			for await (const chunk of child.stderr) {
				this.#stderrText += decoder.decode(chunk, { stream: true });
				this.#stderrChanged.resolve();
				this.#stderrChanged = Promise.withResolvers<void>();
			}
			this.#stderrDone = true;
			this.#stderrChanged.resolve();
		})();
	}

	/** Start the process; `home` isolates its agent directory and breadcrumbs; `env` adds to its environment. */
	static async start(
		config: LeaseProcessConfig,
		home: string,
		env: Record<string, string> = {},
	): Promise<LeaseProcess> {
		const child = Bun.spawn([process.execPath, PROCESS_SCRIPT, JSON.stringify(config)], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			// The live environment, so a SQLite claim meets this test's session-owner locks.
			env: {
				...process.env,
				HOME: home,
				PI_CODING_AGENT_DIR: path.join(home, "agent"),
				XDG_CONFIG_HOME: path.join(home, "config"),
				XDG_DATA_HOME: path.join(home, "data"),
				XDG_STATE_HOME: path.join(home, "state"),
				XDG_CACHE_HOME: path.join(home, "cache"),
				PI_NO_TITLE: "1",
				...env,
			},
		});
		const started = new LeaseProcess(child);
		await started.#next();
		return started;
	}

	get pid(): number {
		return this.#child.pid;
	}

	get exited(): Promise<number> {
		return this.#child.exited;
	}

	/** The command's answer; it fails when the process exits first, also when it exited before the command was sent. */
	async run(command: Record<string, unknown>): Promise<LeaseProcessReport> {
		this.#child.stdin.write(`${JSON.stringify(command)}\n`);
		this.#child.stdin.flush();
		return this.#next();
	}

	/** A crash: the dead process releases nothing itself. */
	async kill(): Promise<void> {
		this.#child.kill("SIGKILL");
		await this.#child.exited;
	}

	/** What the process wrote to stderr, once it closed stderr (it exited). */
	async stderr(): Promise<string> {
		await this.#stderrEnded;
		return this.#stderrText;
	}

	/**
	 * Whether the process writes `text` to stderr before it closes stderr: resolves `true` as soon as it has,
	 * `false` once stderr ended without it. A test waits on what the process says, not on a clock.
	 */
	async stderrShows(text: string): Promise<boolean> {
		for (;;) {
			if (this.#stderrText.includes(text)) return true;
			if (this.#stderrDone) return false;
			await this.#stderrChanged.promise;
		}
	}

	async #next(): Promise<LeaseProcessReport> {
		let newline = this.#buffered.indexOf("\n");
		while (newline === -1) {
			const { done, value } = await this.#stdout.read();
			if (done) throw new Error(`The lease process exited early: ${await this.stderr()}`);
			this.#buffered += new TextDecoder().decode(value);
			newline = this.#buffered.indexOf("\n");
		}
		const line = this.#buffered.slice(0, newline);
		this.#buffered = this.#buffered.slice(newline + 1);
		return JSON.parse(line) as LeaseProcessReport;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		if (this.#child.exitCode !== null || this.#child.signalCode !== null) return;
		this.#child.stdin.end();
		const exited = await Promise.race([this.#child.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
		if (!exited) this.#child.kill("SIGKILL");
		await this.#child.exited;
	}
}
