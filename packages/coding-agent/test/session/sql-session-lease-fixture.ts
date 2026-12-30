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
 * PostgreSQL startup parameters of a stoppable fixture (see {@link openLeaseDb}),
 * `onconnect` hears each connection the client opens, and `keyRetrieval` lets a
 * MySQL client fetch the server's RSA key over a connection without TLS (Bun's
 * `allowPublicKeyRetrieval`), which a login MySQL 8 made with a password
 * (`caching_sha2_password`) needs for its first login there: only a client of a
 * login the test made and drops gets it, never one of the URL's own login.
 */
export function leaseClient(
	dsn: string,
	max: number = SESSION_SQL_POOL_MAX,
	{
		startup,
		onconnect,
		keyRetrieval = false,
	}: { startup?: Record<string, string>; onconnect?: () => void; keyRetrieval?: boolean } = {},
): SqlClient {
	const client = new SQL(dsn, {
		max,
		...(startup ? { connection: startup } : {}),
		...(onconnect ? { onconnect } : {}),
		...(keyRetrieval ? { allowPublicKeyRetrieval: true } : {}),
	});
	liveClients.add(client);
	return client;
}

async function endLeaseClient(client: SqlClient): Promise<void> {
	await client.end();
	liveClients.delete(client);
}

/**
 * A stoppable fixture's own server login, made when the fixture starts and dropped when it stops or is disposed. Every
 * client of the fixture logs in as it, and nothing else does, so the server's connections of this login on the
 * fixture's database are the connections the fixture's clients opened: also one a client opened after its first, as
 * the store's MySQL open closes the connection it reserves and the client opens another, and one a client opened
 * again, with no error, after the server ended one of its connections. Bun's SQL tells no connection's id
 * (`onconnect` passes none), so the login is how the server names them. On PostgreSQL the login is a member of the
 * role the URL logs in as and runs as that role (`ALTER ROLE … SET role`): what its connections make is that role's,
 * as before, and dropping the login drops nothing else. On MySQL and MariaDB it has every privilege, and is made for
 * the host the server sees for the client (`USER()`).
 */
interface FixtureLogin {
	readonly name: string;
	readonly password: string;
	/** The statement that drops the login. */
	readonly drop: string;
	/** A read that returns a row while the login exists, and its values. */
	readonly exists: { readonly query: string; readonly values: readonly unknown[] };
	/** PostgreSQL: the role the login runs as. */
	readonly role?: string;
	/**
	 * PostgreSQL: the database the URL's own login opened. A URL that names none opens the database named as its
	 * login, so the fixture's login names this one there.
	 */
	readonly database?: string;
}

/**
 * `dsn` with the fixture's own login as its user, and on PostgreSQL, when `dsn` names no database, the database the
 * URL's own login opened.
 */
function loginDsn(dsn: string, login: FixtureLogin): string {
	const url = new URL(dsn);
	url.username = login.name;
	url.password = login.password;
	if (login.database !== undefined && (url.pathname === "" || url.pathname === "/")) {
		url.pathname = `/${encodeURIComponent(login.database)}`;
	}
	return url.toString();
}

/** A connection as the server names it: on PostgreSQL its pid with its backend's start, on MySQL and MariaDB its id. */
interface ServerId {
	readonly id: number;
	readonly since?: string;
}

/**
 * PostgreSQL: each connection of the fixture's login (`$1`) on the database, and what it runs. A connection's key is
 * its pid with its backend's start, so that a pid the server has given to another backend since is another key.
 */
const PG_OWN = `SELECT a.pid AS id, floor(extract(epoch FROM a.backend_start) * 1000000)::bigint::text AS since,
	a.state, left(a.query, 300) AS info
FROM pg_catalog.pg_stat_activity a
WHERE a.usename = $1 AND a.datname = current_database() AND a.pid <> pg_catalog.pg_backend_pid()
ORDER BY a.pid`;

/**
 * PostgreSQL: cancel the statement each connection of the fixture's login (`$1`) on the database runs. The cancel is
 * in the select list, so it runs only for the rows the condition kept.
 */
const PG_CANCEL = `SELECT a.pid AS id, pg_catalog.pg_cancel_backend(a.pid) AS cancelled FROM pg_catalog.pg_stat_activity a
WHERE a.usename = $1 AND a.datname = current_database() AND a.pid <> pg_catalog.pg_backend_pid() AND a.state = 'active'`;

/** PostgreSQL: the backends that hold the lock backend `w` waits for, each with what it runs, in one line. */
const PG_HELD_BY = `(SELECT string_agg(format('backend %s (login %s, %s, %s for %s ms; its last statement: %s)', b.pid,
			coalesce(b.usename::text, 'unknown'), coalesce(nullif(b.application_name, ''), 'no application_name'), b.state,
			floor(extract(epoch FROM clock_timestamp() - b.state_change) * 1000)::bigint, left(b.query, 300)), '; ')
		FROM pg_catalog.pg_stat_activity b WHERE b.pid = ANY (pg_catalog.pg_blocking_pids(w.pid)))`;

/**
 * PostgreSQL: each backend of the database that is not idle and that is a connection of the fixture's login (`$1`),
 * and each that waits for a lock, with the backends holding it; not backend `$2` (the connection that makes the
 * fixture's login, which {@link PG_MAKER} names; 0 for none).
 */
const PG_WAITS = `SELECT w.pid, w.usename = $1 AS own, w.usename AS login, w.application_name AS app, w.state,
	w.wait_event_type AS wait_type, w.wait_event AS wait,
	floor(extract(epoch FROM clock_timestamp() - w.state_change) * 1000)::bigint AS ms, left(w.query, 300) AS query,
	${PG_HELD_BY} AS held_by
FROM pg_catalog.pg_stat_activity w
WHERE w.datname = current_database() AND w.pid <> pg_catalog.pg_backend_pid() AND w.backend_type = 'client backend'
	AND w.pid <> $2 AND w.state <> 'idle' AND (w.usename = $1 OR cardinality(pg_catalog.pg_blocking_pids(w.pid)) > 0)
ORDER BY w.pid`;

/** PostgreSQL: what this connection logs in as and opened, and its {@link ServerId}. */
const PG_WATCH = `SELECT current_user AS role, current_database() AS database, w.pid AS id,
	floor(extract(epoch FROM w.backend_start) * 1000000)::bigint::text AS since
FROM pg_catalog.pg_stat_activity w WHERE w.pid = pg_catalog.pg_backend_pid()`;

/**
 * PostgreSQL: the connection that makes a stoppable fixture's login (pid `$1`, its backend started at `$2`), what it
 * runs, and the backends holding the lock it waits for.
 */
const PG_MAKER = `SELECT w.pid AS id, w.state, w.wait_event_type AS wait_type, w.wait_event AS wait,
	floor(extract(epoch FROM clock_timestamp() - w.state_change) * 1000)::bigint AS ms, left(w.query, 300) AS info,
	${PG_HELD_BY} AS held_by
FROM pg_catalog.pg_stat_activity w
WHERE w.pid = $1 AND floor(extract(epoch FROM w.backend_start) * 1000000)::bigint::text = $2`;

/** PostgreSQL: cancel the statement of {@link PG_MAKER}'s connection, when it runs one. */
const PG_MAKER_CANCEL = `SELECT pg_catalog.pg_cancel_backend(w.pid) AS cancelled FROM pg_catalog.pg_stat_activity w
WHERE w.pid = $1 AND floor(extract(epoch FROM w.backend_start) * 1000000)::bigint::text = $2 AND w.state = 'active'`;

/**
 * MySQL and MariaDB: each connection of the fixture's login (`?`) on the database, and each of its connections whose
 * id the fixture recorded (the second `?`, a comma-separated list) wherever it is now: a connection that ran `USE`
 * is still the fixture's.
 */
const MYSQL_OWN = `SELECT ID AS id, COMMAND AS command, TIME AS seconds, STATE AS state, LEFT(INFO, 300) AS info
FROM information_schema.PROCESSLIST
WHERE USER = ? AND ID <> CONNECTION_ID() AND (DB = DATABASE() OR FIND_IN_SET(ID, ?) > 0) ORDER BY ID`;

/** MySQL and MariaDB: the connection that makes a stoppable fixture's login (`?`, its id), and what it runs. */
const MYSQL_MAKER = `SELECT ID AS id, COMMAND AS command, TIME AS seconds, STATE AS state, LEFT(INFO, 300) AS info
FROM information_schema.PROCESSLIST WHERE ID = ?`;

/**
 * MySQL and MariaDB: every other session of the server, none left out (a list cut to its longest-idle sessions drops
 * a holder that idled less long than other sessions), with its InnoDB transaction; not the fixture's connections
 * (its login, `?`, on the database, or with an id it recorded, the second `?`), nor the connection that makes its
 * login (the third `?`, 0 for none). A session that holds a lock on the fixture's tables may have any default
 * database, so this list, which names possible holders and acts on none, is not cut to the fixture's.
 */
const MYSQL_OTHER_SESSIONS = `SELECT p.ID AS id, p.USER AS login, p.COMMAND AS command, p.TIME AS seconds,
	p.STATE AS state, LEFT(p.INFO, 300) AS info, t.trx_state AS trx, t.trx_started AS trx_started
FROM information_schema.PROCESSLIST p LEFT JOIN information_schema.INNODB_TRX t ON t.trx_mysql_thread_id = p.ID
WHERE p.ID <> CONNECTION_ID() AND p.COMMAND <> 'Daemon'
	AND NOT (p.USER <=> ? AND (p.DB <=> DATABASE() OR FIND_IN_SET(p.ID, ?) > 0)) AND p.ID <> ?
ORDER BY p.TIME DESC, p.ID`;

/** MySQL and MariaDB: which record of metadata lock holders the server keeps. */
const MYSQL_LOCK_RECORDS = `SELECT @@performance_schema AS ps,
	(SELECT PLUGIN_STATUS FROM information_schema.PLUGINS WHERE PLUGIN_NAME = 'METADATA_LOCK_INFO') AS mdl`;

/**
 * MariaDB with its `metadata_lock_info` plugin: each metadata lock held on a table of the fixture (the table `?` or
 * one named `?_…`, on the database: a table of the same name on another database is not the fixture's), each lock on
 * the database itself, and each global or commit lock, by connection.
 */
const MARIADB_LOCKS = `SELECT THREAD_ID AS id, LOCK_MODE AS mode, LOCK_TYPE AS type, TABLE_SCHEMA AS db, TABLE_NAME AS name
FROM information_schema.METADATA_LOCK_INFO
WHERE THREAD_ID <> CONNECTION_ID() AND (TABLE_SCHEMA IS NULL OR TABLE_SCHEMA = '' OR TABLE_SCHEMA = DATABASE())
	AND (TABLE_NAME IS NULL OR TABLE_NAME = '' OR TABLE_NAME = ? OR LEFT(TABLE_NAME, CHAR_LENGTH(?) + 1) = CONCAT(?, '_'))
ORDER BY THREAD_ID`;

/**
 * MySQL and MariaDB with performance_schema on: each metadata lock held or waited for on a table of the fixture, on
 * the database (as {@link MARIADB_LOCKS}), and each global, commit or backup lock, by connection.
 */
const PERFORMANCE_SCHEMA_LOCKS = `SELECT t.PROCESSLIST_ID AS id, m.LOCK_TYPE AS mode, m.LOCK_STATUS AS status,
	m.OBJECT_TYPE AS type, m.OBJECT_SCHEMA AS db, m.OBJECT_NAME AS name
FROM performance_schema.metadata_locks m JOIN performance_schema.threads t ON t.THREAD_ID = m.OWNER_THREAD_ID
WHERE t.PROCESSLIST_ID IS NOT NULL AND t.PROCESSLIST_ID <> CONNECTION_ID()
	AND (m.OBJECT_TYPE IN ('GLOBAL', 'COMMIT', 'BACKUP LOCK') OR (m.OBJECT_SCHEMA = DATABASE() AND (m.OBJECT_NAME = ?
		OR LEFT(m.OBJECT_NAME, CHAR_LENGTH(?) + 1) = CONCAT(?, '_'))))
ORDER BY t.PROCESSLIST_ID`;

type ServerRow = Record<string, unknown>;

/**
 * The fixture's connections, as the server names them now: its login's on its database, and on MySQL and MariaDB
 * also each of its login's whose id is in `recorded`, wherever it is now.
 */
async function ownConnections(
	adapter: SqlSessionStorageAdapter,
	probe: SqlClient,
	login: string,
	recorded: ReadonlySet<string>,
): Promise<ServerRow[]> {
	if (adapter === "postgres") return (await probe.unsafe(PG_OWN, [login])) as ServerRow[];
	return (await probe.unsafe(MYSQL_OWN, [login, [...recorded].join(",")])) as ServerRow[];
}

/**
 * `text`, a statement as the server shows it, with the secret of each `PASSWORD '…'` or `IDENTIFIED BY '…'` masked as
 * `'<secret>'`, also one the server cut short. The statement that makes the fixture's login carries the login's
 * password, and what a read of the server says goes into errors, and from them into logs.
 */
function withoutSecret(text: unknown): unknown {
	return typeof text === "string"
		? text.replace(/\b(PASSWORD|IDENTIFIED BY)(\s+)'(?:[^']|'')*(?:'|$)/gi, "$1$2'<secret>'")
		: text;
}

/**
 * The connection that makes the fixture's login, as the server names it now: none once it has ended. The statement
 * it shows has its secret masked ({@link withoutSecret}).
 */
async function makerConnection(
	adapter: SqlSessionStorageAdapter,
	probe: SqlClient,
	maker: ServerId,
): Promise<ServerRow[]> {
	const rows = (await (adapter === "postgres"
		? probe.unsafe(PG_MAKER, [maker.id, maker.since ?? ""])
		: probe.unsafe(MYSQL_MAKER, [maker.id]))) as ServerRow[];
	return rows.map(row => ({ ...row, info: withoutSecret(row.info) }));
}

/** Cancel the statement the connection that makes the fixture's login runs: `pg_cancel_backend`, `KILL QUERY`. */
async function cancelMaker(adapter: SqlSessionStorageAdapter, probe: SqlClient, maker: ServerId): Promise<void> {
	if (adapter === "postgres") {
		await probe.unsafe(PG_MAKER_CANCEL, [maker.id, maker.since ?? ""]);
		return;
	}
	const [row] = await makerConnection(adapter, probe, maker);
	// The statement may have ended since it was read: the server then knows no such thread.
	if (row && row.command !== "Sleep") await probe.unsafe(`KILL QUERY ${Number(maker.id)}`).catch(() => undefined);
}

/**
 * Drop the fixture's login when it exists, telling `sending` each statement as it goes. A login whose `CREATE` was
 * cancelled was never made, and needs no `DROP`: while a global read lock is held, MySQL's and MariaDB's `DROP USER IF
 * EXISTS` waits for it even for a login that does not exist.
 */
async function dropLogin(
	probe: SqlClient,
	login: FixtureLogin,
	sending: (statement: string) => void = () => undefined,
): Promise<void> {
	sending(login.exists.query);
	if (((await probe.unsafe(login.exists.query, [...login.exists.values])) as ServerRow[]).length > 0) {
		sending(login.drop);
		await probe.unsafe(login.drop);
	}
}

/**
 * {@link dropLogin} on a connection of its own, within {@link SERVER_ANSWER_MS}: what failed, or `undefined`. A
 * server that did not answer in that time is named with the statement it left unanswered, and whether the login is
 * gone is UNKNOWN. MariaDB's `DROP USER` waits for `BACKUP STAGE BLOCK_COMMIT`, which a `CREATE USER` killed behind
 * it does not: that `CREATE` still writes the login's row, so the stop has a login to drop and cannot drop it.
 */
async function dropOnOwnConnection(dsn: string, login: FixtureLogin): Promise<string | undefined> {
	let sent = login.exists.query;
	try {
		await onOwnConnection(dsn, SERVER_ANSWER_MS, probe =>
			dropLogin(probe, login, statement => {
				sent = statement;
			}),
		);
		return undefined;
	} catch (error) {
		if (error instanceof ServerUnanswered) {
			return `UNKNOWN: whether its login ${login.name} is gone: the server did not answer \`${sent}\` within ${SERVER_ANSWER_MS} ms`;
		}
		return `its login ${login.name} was not dropped: ${messageOf(error)}`;
	}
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

/** The server did not answer {@link onOwnConnection}'s read within its bound. */
class ServerUnanswered extends Error {
	constructor(ms: number) {
		super(`UNKNOWN: the server did not answer within ${ms} ms`);
	}
}

/**
 * `read` on a connection of its own to `dsn`, outside every pool of a fixture, closed after it. It fails, as UNKNOWN
 * ({@link ServerUnanswered}), when the server has not answered within `ms`.
 */
async function onOwnConnection<T>(dsn: string, ms: number, read: (client: SqlClient) => Promise<T>): Promise<T> {
	const client = new SQL(dsn, { max: 1 });
	const unanswered = Promise.withResolvers<never>();
	const timer = setTimeout(() => unanswered.reject(new ServerUnanswered(ms)), ms);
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
 * MySQL and MariaDB: the holders of the metadata locks on the fixture's tables whose `table` names them, as far as
 * the server records them: MariaDB's `metadata_lock_info` plugin, else performance_schema, else neither (the test
 * servers run with performance_schema off and without the plugin).
 */
async function mysqlLockHolders(probe: SqlClient, table: string): Promise<string> {
	const [records] = (await probe.unsafe(MYSQL_LOCK_RECORDS)) as ServerRow[];
	const read =
		String(records?.mdl ?? "") === "ACTIVE"
			? MARIADB_LOCKS
			: Number(records?.ps) === 1
				? PERFORMANCE_SCHEMA_LOCKS
				: undefined;
	if (!read) {
		return "The server records no metadata lock holder (performance_schema is off, and no metadata_lock_info plugin), so any of its other sessions may hold the lock.";
	}
	const locks = (await probe.unsafe(read, [table, table, table])) as ServerRow[];
	const named = locks.map(
		row =>
			`connection ${row.id} (${row.mode}${row.status ? ` ${row.status}` : ""} ${row.type}${row.name ? ` on ${row.db}.${row.name}` : ""})`,
	);
	return `Metadata locks on its tables, and the server's global locks: ${named.join(", ") || "none"}.`;
}

/** What the fixture is when {@link LeaseDb.waits} or {@link LeaseDb.stop} reads the server for it. */
interface FixtureState {
	/** Its own login (see {@link FixtureLogin}), from when it was named, before the server made it. */
	readonly login: FixtureLogin | undefined;
	/** Whether any connection of its clients reached the server. */
	readonly connected: () => boolean;
	/** The connections the server named for its login on its database as each opened (`pid@start`, or MySQL's id). */
	readonly recorded: ReadonlySet<string>;
	/** While its login is being made: the connection of the URL's own login that makes it. */
	readonly maker: ServerId | undefined;
}

/** How the server answers for the connection that makes the fixture's login: what it runs, or that it ended. */
function makerText(adapter: SqlSessionStorageAdapter, maker: ServerId, rows: readonly ServerRow[]): string {
	const [row] = rows;
	const who = `The connection that makes its login ${adapter === "postgres" ? "(PostgreSQL backend" : "(connection"} ${maker.id})`;
	if (!row) return `${who} has ended.`;
	if (adapter !== "postgres") return `${who} ${row.command} for ${row.seconds} s, "${row.state}": ${row.info}.`;
	const waiting = row.state === "active" && row.wait_type ? `, waiting for ${row.wait_type} ${row.wait}` : "";
	const held = row.held_by ? `; the lock is held by ${row.held_by}` : "";
	return `${who} ${row.state}${waiting} for ${row.ms} ms: ${row.info}${held}.`;
}

/**
 * {@link LeaseDb.waits} of the fixture whose tables start with `table`. While its login is being made, it names
 * what the connection that makes the login runs.
 */
async function fixtureWaits(
	adapter: SqlSessionStorageAdapter,
	dsn: string,
	table: string,
	{ login, connected, recorded, maker }: FixtureState,
): Promise<string> {
	if (adapter === "sqlite") return "SQLite has no server to read.";
	if (!connected() && !maker) {
		return "None of its connections has reached the server, so the server runs nothing for it.";
	}
	if (login === undefined) {
		return "UNKNOWN: the fixture has no login of its own (it was not opened stoppable), so the server cannot tell its connections from others.";
	}
	try {
		return await onOwnConnection(dsn, SERVER_ANSWER_MS, async probe => {
			const making = maker ? `${makerText(adapter, maker, await makerConnection(adapter, probe, maker))} ` : "";
			if (adapter === "postgres") {
				const rows = (await probe.unsafe(PG_WAITS, [login.name, maker?.id ?? 0])) as ServerRow[];
				if (rows.length === 0) {
					return `${making}PostgreSQL runs nothing ${maker ? "else " : ""}for it, and no ${maker ? "other " : ""}backend of its database waits for a lock.`;
				}
				return `${making}${rows
					.map(row => {
						const who =
							row.own === true
								? "a connection of this fixture"
								: `login ${String(row.login ?? "unknown")}, application_name ${String(row.app) || "empty"}`;
						const waiting =
							row.state === "active" && row.wait_type ? `, waiting for ${row.wait_type} ${row.wait}` : "";
						const held = row.held_by ? `; the lock is held by ${row.held_by}` : "";
						return `PostgreSQL backend ${row.pid} (${who}) ${row.state}${waiting} for ${row.ms} ms: ${withoutSecret(row.query)}${held}`;
					})
					.join("; ")}`;
			}
			const own = (await ownConnections(adapter, probe, login.name, recorded)).filter(
				row => row.command !== "Sleep",
			);
			const holders = await mysqlLockHolders(probe, table);
			const others = (await probe.unsafe(MYSQL_OTHER_SESSIONS, [
				login.name,
				[...recorded].join(","),
				maker?.id ?? 0,
			])) as ServerRow[];
			const statements =
				own.length === 0
					? "The server runs no statement on its connections"
					: own
							.map(row => `connection ${row.id} runs for ${row.seconds} s, "${row.state}": ${row.info}`)
							.join("; ");
			const sessions = others.map(row => {
				const trx = row.trx ? `, InnoDB transaction ${row.trx} since ${String(row.trx_started)}` : "";
				return `${row.id} (${row.login}, ${row.command} for ${row.seconds} s${row.state ? `, "${row.state}"` : ""}${trx}${row.info ? `: ${withoutSecret(row.info)}` : ""})`;
			});
			return `${making}${statements}. ${holders} Its server's other sessions: ${sessions.join(", ") || "none"}.`;
		});
	} catch (error) {
		return `UNKNOWN: its server's waits could not be read: ${messageOf(error)}`;
	}
}

/**
 * Read the fixture's connections (see {@link ownConnections}; `record` keeps each), and cancel the statement each
 * runs: PostgreSQL's `pg_cancel_backend`, MySQL's and MariaDB's `KILL QUERY`. Returns the connections it read.
 */
async function cancelOwn(
	adapter: SqlSessionStorageAdapter,
	probe: SqlClient,
	login: string,
	recorded: ReadonlySet<string>,
	record: (rows: readonly ServerRow[]) => void,
): Promise<ServerRow[]> {
	const rows = await ownConnections(adapter, probe, login, recorded);
	record(rows);
	if (adapter === "postgres") {
		if (rows.some(row => row.state === "active")) await probe.unsafe(PG_CANCEL, [login]);
		return rows;
	}
	for (const row of rows) {
		if (row.command === "Sleep") continue;
		// The statement may have ended since it was read: the server then knows no such thread.
		await probe.unsafe(`KILL QUERY ${Number(row.id)}`).catch(() => undefined);
	}
	return rows;
}

/**
 * The server side of {@link LeaseDb.stop}: cancel each statement the fixture's connections run (see
 * {@link ownConnections}) and, while its login is being made, the statement of the connection that makes it; `close`
 * its clients; see the server end those connections, cancelling again what still runs; and drop the login by its
 * name when it exists. Each read keeps the fixture's connections it names (`record`). With no connection of the
 * fixture that ever reached the server, and no login being made, it only closes, and drops the login. `stoppable`
 * says whether the fixture makes a login of its own. Returns what failed.
 */
async function stopOnServer(
	adapter: SqlSessionStorageAdapter,
	dsn: string,
	stoppable: boolean,
	{ login, connected, recorded, maker }: FixtureState,
	record: (rows: readonly ServerRow[]) => void,
	close: () => Promise<void>,
): Promise<string[]> {
	if (adapter === "sqlite") {
		await close();
		return [];
	}
	const failures: string[] = [];
	if (!login) {
		await close();
		return [
			stoppable
				? "UNKNOWN: the server had not answered the first statement of the connection that makes its login, so it has no login yet and the stop could not see what that connection runs; its clients are closed"
				: "UNKNOWN: the fixture has no login of its own (it was not opened stoppable), so the server cannot tell its connections from others; its clients are closed",
		];
	}
	// Cancelled first: a statement whose connection closed can wait on. A PostgreSQL backend waiting for a lock reads
	// a gone client only with `client_connection_check_interval` set (a stoppable fixture's checks every second, the
	// connection that makes its login does not); MySQL waits on for a metadata lock or a global read lock, and MySQL
	// and MariaDB both wait on for an InnoDB row lock.
	const cancel = async (probe: SqlClient): Promise<void> => {
		if (connected()) await cancelOwn(adapter, probe, login.name, recorded, record);
		if (maker) await cancelMaker(adapter, probe, maker);
	};
	if (connected() || maker) {
		try {
			await onOwnConnection(dsn, SERVER_ANSWER_MS, cancel);
		} catch (error) {
			failures.push(`its statements were not cancelled: ${messageOf(error)}`);
		}
	}
	await close();
	if (!connected() && !maker) {
		const dropped = await dropOnOwnConnection(dsn, login);
		if (dropped) failures.push(dropped);
		return failures;
	}
	let left: Array<{ id: unknown; what: unknown; info: unknown }> = [];
	let stillMaking = false;
	try {
		left = await onOwnConnection(dsn, STATEMENTS_END_MS + SERVER_ANSWER_MS, async probe => {
			const deadline = Date.now() + STATEMENTS_END_MS;
			let rows: Array<{ id: unknown; what: unknown; info: unknown }>;
			for (;;) {
				const own = connected() ? await ownConnections(adapter, probe, login.name, recorded) : [];
				record(own);
				const making = maker ? await makerConnection(adapter, probe, maker) : [];
				stillMaking = making.length > 0;
				rows = [
					...own.map(row => ({ id: row.id, what: row.command ?? row.state, info: row.info })),
					...making.map(row => ({
						id: `${row.id} (the connection that makes its login)`,
						what: row.command ?? row.state,
						info: row.info,
					})),
				];
				if (rows.length === 0 || Date.now() > deadline) break;
				// Cancelled again: a statement the server took up after the cancel step read it, as one queued on the same
				// connection behind a cancelled one that the client sent before it closed, runs on. MySQL 8 does not end
				// it for its closed connection, nor MariaDB while the connection's socket holds bytes the server has not
				// read (a TLS connection's, or a statement queued behind one that waits for a metadata lock).
				await cancel(probe);
				// Polls the server: its statements end in their own time once cancelled.
				await Bun.sleep(100);
			}
			return rows;
		});
	} catch (error) {
		failures.push(`UNKNOWN: whether the server still has its connections: ${messageOf(error)}`);
		return failures;
	}
	// Dropped last, on a connection and within a bound of its own, so a DROP that waits is named as the DROP: a
	// PostgreSQL backend of a dropped role no longer names its login. The login is looked for only once the connection
	// that makes it has ended: its `CREATE` can still make it until then.
	if (!stillMaking) {
		const dropped = await dropOnOwnConnection(dsn, login);
		if (dropped) failures.push(dropped);
	}
	if (left.length > 0) {
		failures.push(
			`the server still had ${left.length} of its connections ${STATEMENTS_END_MS} ms after their statements were ` +
				`cancelled and their connections closed${stillMaking ? `, so its login ${login.name} was not dropped` : ""}: ` +
				left.map(row => `${row.id} (${row.what}): ${row.info}`).join("; "),
		);
	}
	return failures;
}

/** Whether `promise` settled within `ms`. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	return Promise.race([
		promise.then(
			() => true,
			() => true,
		),
		Bun.sleep(ms).then(() => false),
	]);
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
	/**
	 * The URL of the fixture's database as the run gives it, which a store of a fixture that is not stoppable logs in
	 * with. A stoppable fixture's own clients log in through it as the fixture's own login (see {@link openLeaseDb});
	 * a client a case opens with it is not the fixture's.
	 */
	readonly dsn: string;
	readonly table: string;
	readonly leaseTable: string;
	readonly dir: TempDir;
	/**
	 * A new store on its own client. `dsn` overrides the URL (a proxy's);
	 * `wrap` wraps the client the store sends its statements through;
	 * `leaseTable` names the fixture's lease table another way (its spelling);
	 * `table` gives the store another session table, which the case drops itself.
	 * A store loads no row when it opens; the store this gives has loaded
	 * every row (`refresh()`), as the cases read and write paths
	 * synchronously, unless `load` is false.
	 */
	open(
		options?: Partial<
			Pick<SqlSessionStorageOptions, "claims" | "lease" | "createTable" | "table" | "leaseTable" | "maxBlobBytes">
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
			/**
			 * With it, the store's reads get a client of their own of this many connections
			 * (`SqlSessionStorageOptions.readClient`), wrapped by `wrap` too, as the CLI opens it at
			 * `SESSION_SQL_READ_POOL_MAX`. Without it the reads share the store's client.
			 */
			readPoolMax?: number;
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
	 * which name no lock holder here, every other session). While its own login is being made, the statement of the
	 * connection that makes it. It says UNKNOWN for what it could not read, and never rejects.
	 */
	waits(): Promise<string>;
	/**
	 * How many connections the server named for the fixture's own login on its database as they opened, once the reads
	 * that the connections opened so far started are in.
	 */
	named(): Promise<number>;
	/**
	 * End the fixture at once, as a hook that ran out its bound must: cancel each statement the server runs for the
	 * connections of its own login on its database, and on MySQL and MariaDB for each it recorded wherever it is now
	 * (`pg_cancel_backend`, MySQL's `KILL QUERY`), and for the connection that makes its login while it is being made;
	 * close its connections without waiting for them, see on a connection of its own that the server has none of them
	 * left (cancelling again what still runs), drop its login by its name when it exists, even one whose `CREATE` was
	 * never answered, and remove its directory. A fixture whose start is still under way is stopped
	 * too. Its tables are left, and disposing it does nothing more. Rejects, naming what is left, when the server still
	 * has one of its connections; and as UNKNOWN when more connections opened than the server named for its login on
	 * its database, or when it could not read them: a stop that could not see a connection never says it ended it. A
	 * `DROP` of its login that the server does not answer is named, as UNKNOWN whether the login is gone. What the
	 * stop says of a statement has the login's password masked.
	 */
	stop(): Promise<void>;
	/** Drop the fixture's tables and close its clients; narrows AsyncDisposable's PromiseLike to Promise. */
	[Symbol.asyncDispose](): Promise<void>;
}

/**
 * A database fixture with its own session and lease tables. With `stoppable`, it makes a login of its own on the server
 * first (see {@link FixtureLogin}) and its clients log in as it, so {@link LeaseDb.stop} cancels the statements of its
 * own connections and of no other. As each connection opens, it reads which connections the server has for that login
 * on its database, so the stop can tell when one opened that the server never named for it. Every PostgreSQL
 * connection of such a fixture also names it by `application_name` (its table name, for the logs) and ends a statement
 * whose client has gone within a second (`client_connection_check_interval`). A stoppable fixture opens on the URLs
 * the URL's own login opens on: on PostgreSQL its login opens the database the URL's login opened (a URL that names
 * none opens the one named as its login), and on MySQL 8 without TLS its login may fetch the server's RSA key. Other
 * fixtures log in as `url` says and leave these settings alone, as some cases read them.
 */
export async function openLeaseDb(
	adapter: SqlSessionStorageAdapter,
	url: string,
	options: { stoppable?: boolean } = {},
): Promise<LeaseDb> {
	const { db, ready } = startLeaseDb(adapter, url, options);
	await ready;
	return db;
}

/**
 * {@link openLeaseDb}'s fixture at once, with its directory made and each client tracked before it opens a connection,
 * and `ready`, which resolves once the server answered the fixture's first statements, or rejects after it has closed
 * its clients, dropped a login it made and removed the directory, also when Bun's SQL refuses `url`. A hook keeps the
 * fixture before `ready` (see {@link RowTables}): a server that has not answered, such as one that withholds its
 * greeting, holds a socket of a client open until the client closes, and a hook that runs out its bound stops what it
 * keeps. `server` throws until `ready` resolves.
 */
function startLeaseDb(
	adapter: SqlSessionStorageAdapter,
	url: string,
	{ stoppable = false }: { stoppable?: boolean },
): { db: LeaseDb; ready: Promise<void> } {
	const resources = new AsyncDisposableStack();
	const dir = resources.adopt(TempDir.createSync(`@omp-sql-lease-${adapter}-`), created => created.remove());
	const dsn = adapter === "sqlite" ? `sqlite://${dir.join("sessions.db")}` : url;
	const table = `sl_${process.pid}_${Date.now().toString(36)}_${sequence++}`;
	const leaseTable = `${table}_leases`;
	const ownLogin = stoppable && adapter !== "sqlite";
	const startup =
		ownLogin && adapter === "postgres"
			? { application_name: table, client_connection_check_interval: `${PG_CLIENT_CHECK_MS}ms` }
			: undefined;
	/**
	 * A stoppable fixture's login (see {@link FixtureLogin}), named, with the statement that drops it, before the server
	 * is asked to make it: a `CREATE` whose answer never came may still have made it.
	 */
	let login: FixtureLogin | undefined;
	/** Whether the fixture's login is being made: named, and its `CREATE` and grants not all answered. */
	let making = false;
	/**
	 * A stoppable fixture's client of the URL's own login: it makes and drops the fixture's login, and reads which
	 * connections the server has for it.
	 */
	let watch: SqlClient | undefined;
	/** The server's id of `watch`'s connection, read as its first statement: the connection that makes the login. */
	let watchId: ServerId | undefined;
	/** How many connections the fixture's clients opened: Bun calls `onconnect` once for each. */
	let opened = 0;
	/**
	 * Each connection the server named for the fixture's login on its database: on PostgreSQL its pid with its
	 * backend's start (`pid@start`), on MySQL its id.
	 */
	const recorded = new Set<string>();
	/** Why a read of the connections of the fixture's login failed before the fixture was stopped. */
	let unreadable: string | undefined;
	/** The reads that each opened connection starts, one after another on `watch`. */
	let censuses: Promise<void> = Promise.resolve();
	const record = (rows: readonly ServerRow[]): void => {
		for (const row of rows) recorded.add(row.since === undefined ? String(row.id) : `${row.id}@${row.since}`);
	};
	let stopped = false;
	/** Every client the fixture opened, which {@link LeaseDb.stop} closes. */
	const clients = new Set<SqlClient>();
	const onconnect =
		adapter === "sqlite"
			? undefined
			: () => {
					opened++;
					const reader = watch;
					const name = login?.name;
					if (!reader || name === undefined) return;
					// Read now, while the connection that opened is the client's: Bun names no connection to its client.
					censuses = censuses.then(async () => {
						try {
							record(await ownConnections(adapter, reader, name, recorded));
						} catch (error) {
							// The stop closes `watch` under a read still under way; its own reads name what is left.
							if (!stopped) unreadable ??= messageOf(error);
						}
					});
				};
	const fixtureClient = (clientDsn: string, max?: number): SqlClient => {
		if (ownLogin && (!login || making)) throw new Error(`fixture ${table} has no login yet`);
		const client = leaseClient(login ? loginDsn(clientDsn, login) : clientDsn, max, {
			startup,
			onconnect,
			keyRetrieval: login !== undefined && adapter === "mysql",
		});
		clients.add(client);
		return client;
	};
	/** What the fixture is now, as {@link LeaseDb.waits} and {@link LeaseDb.stop} read the server for it. */
	const state = (): FixtureState => ({
		login,
		connected: () => opened > 0,
		recorded,
		maker: making ? watchId : undefined,
	});
	/** The fixture's own connection, outside the store's pool: it reads and locks rows while the store runs. */
	let admin: SqlClient | undefined;
	const adminClient = (): SqlClient => {
		if (!admin) throw new Error(`fixture ${table} has not started`);
		return admin;
	};
	let server: LeaseServer | undefined;
	const start = async (): Promise<void> => {
		try {
			if (ownLogin) {
				const reader = leaseClient(url, 1);
				watch = reader;
				clients.add(reader);
				resources.defer(async () => {
					try {
						// The stop drops the login itself, before it closes this client.
						if (login && !stopped) await dropLogin(reader, login);
					} finally {
						await endLeaseClient(reader);
					}
				});
				const name = `${table}_u`;
				const password = Bun.randomUUIDv7();
				if (adapter === "postgres") {
					const [row] = (await reader.unsafe(PG_WATCH)) as ServerRow[];
					watchId = { id: Number(row?.id), since: String(row?.since ?? "") };
					const role = String(row?.role ?? "");
					login = {
						name,
						password,
						drop: `DROP ROLE IF EXISTS ${name}`,
						exists: { query: "SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", values: [name] },
						role,
						database: String(row?.database ?? ""),
					};
					making = true;
					await reader.unsafe(
						`CREATE ROLE ${name} LOGIN PASSWORD '${password}' IN ROLE "${role.replaceAll('"', '""')}"`,
					);
					await reader.unsafe(`ALTER ROLE ${name} SET role = '${role.replaceAll("'", "''")}'`);
				} else {
					const [row] = (await reader.unsafe(
						"SELECT CONNECTION_ID() AS id, SUBSTRING_INDEX(USER(), '@', -1) AS host",
					)) as ServerRow[];
					watchId = { id: Number(row?.id) };
					const host = String(row?.host ?? "");
					const account = `'${name}'@'${host.replaceAll("'", "''")}'`;
					login = {
						name,
						password,
						drop: `DROP USER IF EXISTS ${account}`,
						exists: { query: "SELECT 1 FROM mysql.user WHERE User = ? AND Host = ?", values: [name, host] },
					};
					making = true;
					await reader.unsafe(`CREATE USER ${account} IDENTIFIED BY '${password}'`);
					await reader.unsafe(`GRANT ALL PRIVILEGES ON *.* TO ${account} WITH GRANT OPTION`);
				}
				making = false;
			}
			const client = fixtureClient(dsn, 1);
			admin = client;
			resources.defer(() => endLeaseClient(client));
			// Another process may hold the SQLite write lock for a moment.
			if (adapter === "sqlite") await client.unsafe("PRAGMA busy_timeout = 5000");
			if (login?.role !== undefined) {
				// What the login makes must be the URL's role's, or dropping the login would fail on it.
				const [row] = (await client.unsafe("SELECT current_user AS acting")) as ServerRow[];
				if (row?.acting !== login.role) {
					throw new Error(
						`the fixture's login ${login.name} runs as ${String(row?.acting)}, not as ${login.role}`,
					);
				}
			}
			const [version] =
				adapter === "mysql"
					? ((await client.unsafe("SELECT VERSION() AS version")) as Array<{ version: string }>)
					: [];
			server = /mariadb/i.test(version?.version ?? "") ? "mariadb" : adapter;
		} catch (error) {
			await resources.disposeAsync();
			throw error;
		}
	};
	const ready = start();
	/** Whether the fixture started; a start that failed has closed its clients and removed its directory. */
	const started = ready.then(
		() => true,
		() => false,
	);
	const stores: Array<{ storage: SqlSessionStorage; client: SqlClient; readClient: SqlClient | undefined }> = [];
	const placeholder = (index: number): string => (adapter === "postgres" ? `$${index}` : "?");
	const sql = async (query: string, values: unknown[] = []): Promise<Array<Record<string, unknown>>> =>
		(await adminClient().unsafe(
			query.replace(/@(\d+)/g, (_match, index: string) => placeholder(Number(index))),
			values,
		)) as Array<Record<string, unknown>>;
	const db: LeaseDb = {
		adapter,
		get server(): LeaseServer {
			if (server === undefined) throw new Error(`fixture ${table} has not started`);
			return server;
		},
		dsn,
		table,
		leaseTable,
		dir,
		sql,
		async open(options = {}) {
			const { dsn: storeDsn, wrap, load, poolMax, readPoolMax, ...storeOptions } = options;
			const client = fixtureClient(storeDsn ?? dsn, poolMax);
			const readClient =
				readPoolMax === undefined || adapter === "sqlite" ? undefined : fixtureClient(storeDsn ?? dsn, readPoolMax);
			let storage: SqlSessionStorage;
			try {
				storage = await SqlSessionStorage.create({
					client: wrap ? wrap(client) : client,
					readClient: readClient && wrap ? wrap(readClient) : readClient,
					table,
					leaseTable,
					claims: true,
					...storeOptions,
				});
			} catch (error) {
				await endLeaseClient(client);
				if (readClient) await endLeaseClient(readClient);
				throw error;
			}
			stores.push({ storage, client, readClient });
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
		waits: () => fixtureWaits(adapter, dsn, table, state()),
		async named() {
			await censuses;
			return recorded.size;
		},
		async stop() {
			stopped = true;
			const failures: string[] = [];
			// The reads each opened connection started are in before the count below.
			if (!(await settledWithin(censuses, SERVER_ANSWER_MS))) {
				failures.push(
					`UNKNOWN: the server had not named the connections of its login ${SERVER_ANSWER_MS} ms after the stop began`,
				);
			}
			failures.push(
				...(await stopOnServer(adapter, dsn, ownLogin, state(), record, async () => {
					await Promise.all([...clients].map(client => client.close({ timeout: 0 })));
					for (const client of clients) liveClients.delete(client);
				})),
			);
			if (login && opened > recorded.size) {
				failures.push(
					`UNKNOWN: its clients opened ${opened} connections, and the server named ${recorded.size} for its login ` +
						`${login.name} on its database, so the stop could neither cancel nor see what the others ran`,
				);
			}
			if (unreadable !== undefined) {
				failures.push(`UNKNOWN: the connections of its login could not be read as they opened: ${unreadable}`);
			}
			// A start still under way ends once its clients are closed, and then removes the directory itself.
			if (!(await settledWithin(started, SERVER_ANSWER_MS))) {
				failures.push(`UNKNOWN: its start had not ended ${SERVER_ANSWER_MS} ms after its connections were closed`);
			}
			await resources.disposeAsync().catch((error: unknown) => failures.push(messageOf(error)));
			if (failures.length > 0) throw new Error(`fixture ${table} did not stop: ${failures.join("; ")}`);
		},
		async [Symbol.asyncDispose]() {
			// A start that failed has closed its clients and removed its directory, and made no table.
			if (stopped || !(await started)) return;
			await using cleanup = new AsyncDisposableStack();
			// Disposed last: the admin connection, the fixture's login and the fixture's directory.
			cleanup.defer(() => resources.disposeAsync());
			cleanup.defer(() => dropSessionStoreTables(adminClient(), table, leaseTable));
			for (const { storage, client, readClient } of stores) {
				cleanup.defer(async () => {
					try {
						await storage.releaseHeldClaims?.();
						await storage.drain().catch(() => undefined);
					} finally {
						await endLeaseClient(client);
						if (readClient) await endLeaseClient(readClient);
					}
				});
			}
		},
	};
	return { db, ready };
}

/** How long a hook that stopped its fixtures waits for its own work to end. */
const HOOK_WORK_END_MS = 5_000;
/** What a hook that ran out its bound adds past the bounds below: the event loop, and the removal of directories. */
const HOOK_MARGIN_MS = 5_000;
/**
 * How long a hook that ran out its bound has, past it, to read what its fixtures wait on, stop them and see its own
 * work end: the bound of {@link LeaseDb.waits}, and of each step of {@link LeaseDb.stop} in turn (the reads its
 * fixtures' connections started as they opened, its cancel, the poll that sees the server end its statements and then
 * drops its login, a start still under way), then the wait for the hook's own work, and a margin.
 */
const HOOK_STOP_MS =
	SERVER_ANSWER_MS +
	SERVER_ANSWER_MS +
	SERVER_ANSWER_MS +
	STATEMENTS_END_MS +
	SERVER_ANSWER_MS +
	SERVER_ANSWER_MS +
	HOOK_WORK_END_MS +
	HOOK_MARGIN_MS;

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
	const cause = `UNKNOWN: ${hook} ran out its ${boundMs} ms bound. ${waits.join(" ") || "It had opened no fixture yet."}`;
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
 * logs and throws, as UNKNOWN (its row's own bound did not decide it), the statements it waits on and whose locks
 * those are, and stops its fixtures, so that none of its statements runs on into the next row. Give either hook
 * {@link RowTables.hookMs} as Bun's timeout.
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
	 * fixture is kept from before its first connection answers, so a bound that runs out while the server has not
	 * answered stops it too. A failure drops what it had made, as `afterEach` would, in what is left of the bound, and
	 * every error is reported together.
	 */
	async make(
		make: (open: (adapter: SqlSessionStorageAdapter, url: string) => Promise<LeaseDb>) => Promise<void>,
	): Promise<void> {
		const hook = `beforeEach of ${this.#name}`;
		const deadline = performance.now() + this.#boundMs;
		try {
			await withinBound(hook, this.#opened, this.#boundMs, () =>
				make(async (adapter, url) => {
					const { db, ready } = startLeaseDb(adapter, url, { stoppable: true });
					this.#opened.push(db);
					await ready;
					return db;
				}),
			);
		} catch (error) {
			// The drop has what is left of the bound, not a bound of its own: after a failure late in the bound, a drop
			// that ran out a whole bound again and then stopped its fixtures would run past the hook's timeout.
			const left = Math.max(0, deadline - performance.now());
			throw together(hook, [["its tables", error], ...(await this.#dropEach(hook, left))]);
		}
	}

	/**
	 * For `afterEach`: drop each fixture's tables and close its connections, all at once and each under `boundMs` (the
	 * bound the rows were given, unless a row makes its tables under a long bound and sees a drop run out a short one).
	 * A fixture that fails or runs out the bound keeps none of the others from being dropped, and every error is
	 * reported together.
	 */
	async drop(boundMs = this.#boundMs): Promise<void> {
		const hook = `afterEach of ${this.#name}`;
		const failures = await this.#dropEach(hook, boundMs);
		if (failures.length > 0) throw together(hook, failures);
	}

	async #dropEach(hook: string, boundMs: number): Promise<Array<readonly [string, unknown]>> {
		const fixtures = this.#opened.splice(0);
		const dropped = await Promise.allSettled(
			fixtures.map(db => withinBound(hook, [db], boundMs, () => db[Symbol.asyncDispose]())),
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
 * stays open with the test choosing how long. A function `pause` sees the
 * statement's values too, so one row's insert can be held and another's not.
 */
export function gatedClient(
	client: SqlSessionStorageClient,
	pause: RegExp | ((query: string, values: unknown[] | undefined) => boolean),
	when: "before" | "after" = "after",
): GatedClient {
	let gate: PromiseWithResolvers<void> | undefined;
	let reached = Promise.withResolvers<void>();
	const matches = typeof pause === "function" ? pause : (query: string) => pause.test(query);
	const hold = async (query: string, values: unknown[] | undefined): Promise<void> => {
		if (!gate || !matches(query, values)) return;
		reached.resolve();
		await gate.promise;
	};
	const gated = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (when === "before") await hold(query, values);
			const result = await executor.unsafe(query, values);
			if (when === "after") await hold(query, values);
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
	/** The text of a response the proxy drops (see {@link loseResponses}), and how many it dropped. */
	#lose: { text: string; count: number } | undefined;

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

	/**
	 * From now on, drop each piece of a response from the database that holds `text` (a PostgreSQL command tag, such
	 * as `CREATE ROLE\0`): the database did the work, and its client never hears the answer. Returns how many it
	 * dropped so far.
	 */
	loseResponses(text: string): () => number {
		const lose = { text, count: 0 };
		this.#lose = lose;
		return () => lose.count;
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
		if (this.#lose && Buffer.from(data).toString("latin1").includes(this.#lose.text)) {
			this.#lose.count++;
			return;
		}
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
