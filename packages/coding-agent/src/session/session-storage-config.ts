/**
 * Resolve which {@link SessionStorage} this process persists sessions through.
 *
 * Precedence (highest first), mirroring `auth-broker-config.ts`:
 *   1. `OMP_SESSION_STORAGE` / `OMP_SESSION_SQL_DSN_FILE` env vars.
 *   2. `session.storage` / `session.sql.dsnFile` in config.yml (hidden from the
 *      settings UI).
 *
 * `file` — the default — is the JSONL tree under the sessions directory and
 * resolves without touching anything. `sql` reads the connection string from
 * the named file (trimmed; the file, not the environment, carries the
 * credential), opens it — a PostgreSQL URL (`postgres://`, `postgresql://`)
 * with postgres.js ({@link PostgresStoreClient}), any other with `Bun.SQL`,
 * whose dialect follows the URL scheme — and awaits
 * {@link SqlSessionStorage.create}, whose first round trip is
 * where an unreachable database fails. Every refusal names the variable or
 * setting that supplied the value and the path it named, never the connection
 * string: an unreadable or empty file, contents the driver cannot parse as a
 * connection URL (the driver's own error embeds the string, so it is not
 * attached as a cause either), a URL that asks for `sslnegotiation=direct`
 * with an `sslmode` that allows a connection without TLS (refused before any
 * connection, as libpq 17 refuses it), a certificate file the URL names
 * (`sslrootcert`, `sslcert`, `sslkey`) that cannot be read, and a database
 * that cannot be opened each refuse in those terms; the last also names the
 * driver's code and, when a server answered, the SQLSTATE it answered with.
 * There is no fallback to file
 * storage: a misconfigured `sql` refuses to start rather than quietly writing
 * sessions somewhere else. With `openOnFirstUse` (`omp --no-session`) every
 * refusal but the last still comes at once; the database is opened, and can
 * refuse, only when something first uses the store.
 */

import { toError } from "@oh-my-pi/pi-utils";
import { isGuardError, keepGuardFields } from "@oh-my-pi/pi-utils/held-file";
import { requireSqliteLocksForDsn, SqliteLegacyConnectionError } from "@oh-my-pi/pi-utils/sqlite-database";
import { SQL } from "bun";
import { Settings } from "../config/settings";
import { FileSessionStorage, type SessionStorage, setDefaultSessionStorage } from "./session-storage";
import {
	isPostgresUrl,
	POSTGRES_STORE_DRIVER,
	POSTGRES_STORE_DRIVER_VERSION,
	PostgresStoreClient,
	PostgresUrlRefusal,
	type StoreTls,
} from "./sql-postgres-client";
import {
	isLeaseHolder,
	SESSION_LEASE_HEARTBEAT_MS,
	type SqlSessionLease,
	SqlSessionStorage,
} from "./sql-session-storage";
import { cfgSessionSqlDsnFile, cfgSessionStorage } from "./storage-settings";

const SESSION_STORAGE_ENV = "OMP_SESSION_STORAGE";
const SESSION_SQL_DSN_FILE_ENV = "OMP_SESSION_SQL_DSN_FILE";
/**
 * `0` or `false` opens the store with `createTable: false`: it makes no table
 * or index and refuses to start until they exist. A pod whose login may not
 * create objects in `public` sets it, the tables' owner having made them.
 */
const SESSION_SQL_CREATE_TABLE_ENV = "OMP_SESSION_SQL_CREATE_TABLE";
/**
 * The store's lease holder token, 32 lower-case hex digits: set, the store
 * claims sessions as that holder, so whoever started the process knows the
 * holder its lease rows name; unset, the store makes a random one. Any other
 * value, an empty one or one with surrounding whitespace included, refuses
 * start before any connection.
 */
const SESSION_SQL_LEASE_HOLDER_ENV = "OMP_SESSION_SQL_LEASE_HOLDER";
const SESSION_STORAGE_SETTING = cfgSessionStorage.id;
const SESSION_SQL_DSN_FILE_SETTING = cfgSessionSqlDsnFile.id;

// At most two connections: Bun's SQL (MySQL) opens them all on its first
// query, postgres.js (PostgreSQL) as statements need them. Two let a
// separate-path append proceed while a rename holds its transaction, without
// spending a driver's default ten connections for every omp process. Keep the
// heartbeat's connection alive through its next interval, with one interval
// of slack for delayed work. An unused spare can still close.
//
// No session setting is sent at connection: PgBouncer before 1.26 in
// transaction mode refuses a `search_path` startup parameter, and a
// transaction-mode pool would not keep a session-level `SET` for this client
// anyway. postgres.js's startup names only the login, the database,
// `client_encoding` and `application_name`, plus any query parameter of the
// connection string it does not read itself. The store runs each transaction
// on one connection it reserves, and its opening sets with `SET LOCAL` every
// session setting the store depends on, `search_path` included (see
// sql-session-postgres-settings.ts), which the pool keeps within that
// transaction.
/**
 * How many server connections a deployed store's client may open. Exported so a test opens its store at the
 * width production uses: a lease case run on a wider pool cannot see a defect that only appears at the cap
 * (a heartbeat's wait queueing behind the pool, INFRA-9191), so it would be green for the wrong reason.
 */
export const SESSION_SQL_POOL_MAX = 2;
const SESSION_SQL_POOL_IDLE_TIMEOUT_SECONDS = (2 * SESSION_LEASE_HEARTBEAT_MS) / 1000;

/** A session-storage configuration the process refuses to start with. */
export class SessionStorageConfigError extends Error {
	declare readonly code?: string;
	declare readonly path?: string;

	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "SessionStorageConfigError";
	}
}

export interface ResolveSessionStorageInput {
	settings: Settings;
	env: NodeJS.ProcessEnv;
	/**
	 * Open a `sql` store on its first use instead of now (`omp --no-session`,
	 * which keeps no session of its own: a subagent's transcript is the first
	 * use). The configuration is still checked now and refuses as always; only
	 * the database is left untouched, so one that is down or locked neither
	 * ends nor stalls a run that never uses it. A failed open is that use's
	 * error, worded as the refusal at start-up.
	 */
	openOnFirstUse?: boolean;
}

/** Resolve the configured storage; see the module doc for precedence and refusals. */
export async function resolveSessionStorage({
	settings,
	env,
	openOnFirstUse = false,
}: ResolveSessionStorageInput): Promise<SessionStorage> {
	const envKind = env[SESSION_STORAGE_ENV]?.trim();
	// The configured value unvalidated: the handle would read a typo as the `file` default,
	// and a misconfigured storage must refuse rather than quietly write sessions to files.
	// The environment comes from `env`, not the handle, for the same reason.
	const kind: unknown = envKind || (settings.rawValue(cfgSessionStorage) ?? cfgSessionStorage.default);
	if (kind === "file") return new FileSessionStorage();
	if (kind !== "sql") {
		const source = envKind ? SESSION_STORAGE_ENV : SESSION_STORAGE_SETTING;
		throw new SessionStorageConfigError(`${source} is ${JSON.stringify(kind)}; expected "file" or "sql"`);
	}

	const { dsn, source, dsnFile } = await readSqlDsn(settings, env);

	const holderValue = leaseHolderFromEnv(env);

	let client: SQL | PostgresStoreClient;
	try {
		if (isPostgresUrl(dsn)) {
			client = new PostgresStoreClient(dsn, {
				max: SESSION_SQL_POOL_MAX,
				idleTimeoutSeconds: SESSION_SQL_POOL_IDLE_TIMEOUT_SECONDS,
			});
		} else {
			requireSqliteLocksForDsn(dsn);
			client = new SQL(dsn, { max: SESSION_SQL_POOL_MAX, idleTimeout: SESSION_SQL_POOL_IDLE_TIMEOUT_SECONDS });
		}
	} catch (err) {
		if (isGuardError(err)) throw openFailure(source, dsnFile, err);
		throw driverRefusal(source, dsnFile, dsn, err);
	}
	// Bun's SQL reads a string with no scheme (`host:5432/db`, `sessions.db`) as PostgreSQL; PostgreSQL opens only through postgres.js.
	if (client.options.adapter === "postgres" && !(client instanceof PostgresStoreClient)) {
		void client.end().catch(() => undefined);
		throw new SessionStorageConfigError(
			`${source} names ${dsnFile}, whose contents Bun's SQL would open as PostgreSQL; a PostgreSQL connection URL starts with postgres:// or postgresql://`,
		);
	}
	const createTableValue = env[SESSION_SQL_CREATE_TABLE_ENV]?.trim().toLowerCase();
	const createTable = !(createTableValue === "0" || createTableValue === "false");
	// The CLI claims every session it writes, so a second live process moves off it.
	const options = { client, claims: true, createTable, holder: holderValue };
	// The client stays open: the next use tries the database again.
	if (openOnFirstUse) return SqlSessionStorage.createOnFirstUse(options, err => openFailure(source, dsnFile, err));
	try {
		return await SqlSessionStorage.create(options);
	} catch (err) {
		void client.end().catch(() => undefined);
		throw openFailure(source, dsnFile, err);
	}
}

/** The `sql` store's connection string, trimmed, and the variable or setting and the path that named it. */
async function readSqlDsn(
	settings: Settings,
	env: NodeJS.ProcessEnv,
): Promise<{ dsn: string; source: string; dsnFile: string }> {
	const envPath = env[SESSION_SQL_DSN_FILE_ENV]?.trim();
	const dsnFile = envPath || cfgSessionSqlDsnFile.layered(settings)?.trim();
	if (!dsnFile) {
		throw new SessionStorageConfigError(
			`session storage is sql but no connection-string file is named: set ${SESSION_SQL_DSN_FILE_ENV} or ${SESSION_SQL_DSN_FILE_SETTING}`,
		);
	}
	const source = envPath ? SESSION_SQL_DSN_FILE_ENV : SESSION_SQL_DSN_FILE_SETTING;
	let dsn: string;
	try {
		dsn = (await Bun.file(dsnFile).text()).trim();
	} catch (err) {
		throw new SessionStorageConfigError(
			`${source} names ${dsnFile}, which could not be read: ${toError(err).message}`,
			{
				cause: err,
			},
		);
	}
	if (!dsn) throw new SessionStorageConfigError(`${source} names ${dsnFile}, which is empty`);
	return { dsn, source, dsnFile };
}

/** The connection URL's parameters that name a file postgres.js reads when the client is made. */
const CERTIFICATE_PARAMETERS = ["sslrootcert", "sslcert", "sslkey"] as const;

/**
 * Why the database driver refused to make a client for `dsn`. A URL that
 * asks for TLS-direct with an `sslmode` that allows no TLS is refused before
 * the driver sees it ({@link PostgresUrlRefusal}): that refusal names the two
 * parameters and their values. postgres.js reads the certificate files the
 * URL names (`sslrootcert`, `sslcert`, `sslkey`) as the client is made and
 * throws the file system's error, which carries the file's path and the
 * system's code: that refusal names the parameter (when the path is one's
 * value), the file and the code. Any other error is contents that are no
 * connection URL the driver accepts. The driver's own message is never
 * shown: its URL parse error embeds the connection string.
 */
function driverRefusal(source: string, dsnFile: string, dsn: string, err: unknown): SessionStorageConfigError {
	if (err instanceof PostgresUrlRefusal) {
		return new SessionStorageConfigError(
			`${source} names ${dsnFile}, whose connection URL is refused: ${err.message}`,
		);
	}
	const fields = typeof err === "object" && err !== null ? (err as { code?: unknown; path?: unknown }) : {};
	if (typeof fields.code === "string" && typeof fields.path === "string") {
		const file = fields.path;
		let parameter: string | undefined;
		try {
			const params = new URL(dsn).searchParams;
			parameter = CERTIFICATE_PARAMETERS.find(name => params.get(name) === file);
		} catch {
			parameter = undefined;
		}
		const named = parameter
			? `its connection URL's ${parameter} file ${file}`
			: `the file ${file} its connection URL names`;
		return new SessionStorageConfigError(
			`${source} names ${dsnFile}, but ${named} could not be read (${fields.code})`,
			{
				cause: err,
			},
		);
	}
	return new SessionStorageConfigError(
		`${source} names ${dsnFile}, but its contents are not a connection URL the database driver accepts`,
	);
}

/**
 * The lease holder {@link SESSION_SQL_LEASE_HOLDER_ENV} sets, `undefined` when
 * it is unset. Read as set, untrimmed: an empty value or a holder with
 * whitespace around it is not the holder form, and any value not in that form
 * throws before any connection.
 */
function leaseHolderFromEnv(env: NodeJS.ProcessEnv): string | undefined {
	const holder = env[SESSION_SQL_LEASE_HOLDER_ENV];
	if (holder !== undefined && !isLeaseHolder(holder)) {
		throw new SessionStorageConfigError(
			`${SESSION_SQL_LEASE_HOLDER_ENV} must be 32 lower-case hexadecimal digits, the store's lease holder form`,
		);
	}
	return holder;
}

/**
 * What `omp session store-check --json` prints: one object with exactly these
 * keys, `lease` and `readAt` only when `read` is `row`. INFRA-9380's actor PID
 * 1 decodes it strictly, so a key added, renamed or dropped breaks that reader.
 */
export interface SessionStoreCheck {
	driver: typeof POSTGRES_STORE_DRIVER;
	driverVersion: string;
	runtime: "bun";
	runtimeVersion: string;
	/**
	 * How the store's connection opened, measured on its socket
	 * ({@link PostgresStoreClient.tls}), never read from the connection
	 * string; `none` also when no connection reached the server.
	 */
	tls: StoreTls;
	/** `row`: the session's lease row was read; `none`: the store has none for it; `refused`: no answer about it. */
	read: "row" | "none" | "refused";
	/**
	 * Present when `read` is `row`, absent otherwise: the holder the row names and its expiry by the database
	 * clock, both as the database returned them (see {@link SqlSessionStorage.readLease}).
	 */
	lease?: Pick<SqlSessionLease, "holder" | "expiry">;
	/**
	 * Present when `read` is `row`, absent otherwise: the database clock in the statement that read the lease row,
	 * in `expiry`'s form. The check does not judge the lease: a reader counts it live only when `expiry` is greater.
	 */
	readAt?: string;
	/** One line for a person; the driver's code and SQLSTATE on a refusal; never the connection string. */
	detail: string;
}

export interface CheckSessionStoreInput {
	settings: Settings;
	env: NodeJS.ProcessEnv;
	sessionId: string;
}

/**
 * Read `sessionId`'s lease row through the configured PostgreSQL store and
 * report what was reached, writing nothing: the store's own client and
 * opening, with claims and table creation off, and the lease read in a `READ
 * ONLY` transaction. The store takes {@link SESSION_SQL_LEASE_HOLDER_ENV}'s
 * holder, as the CLI's does. A database that refuses the connection, the
 * login or the read is reported (`read: "refused"`), not thrown. Throws
 * {@link SessionStorageConfigError} for a configuration with no PostgreSQL
 * store to read, on the refusals {@link resolveSessionStorage} makes for it.
 */
export async function checkSessionStore({
	settings,
	env,
	sessionId,
}: CheckSessionStoreInput): Promise<SessionStoreCheck> {
	const envKind = env[SESSION_STORAGE_ENV]?.trim();
	const kind: unknown = envKind || (settings.rawValue(cfgSessionStorage) ?? cfgSessionStorage.default);
	if (kind !== "sql") {
		throw new SessionStorageConfigError(
			`${envKind ? SESSION_STORAGE_ENV : SESSION_STORAGE_SETTING} is ${JSON.stringify(kind)}; store-check reads the "sql" session store`,
		);
	}
	const { dsn, source, dsnFile } = await readSqlDsn(settings, env);
	if (!isPostgresUrl(dsn)) {
		throw new SessionStorageConfigError(
			`${source} names ${dsnFile}, whose contents are not a PostgreSQL connection URL (postgres:// or postgresql://); store-check reads PostgreSQL stores`,
		);
	}
	const holder = leaseHolderFromEnv(env);
	let client: PostgresStoreClient;
	try {
		client = new PostgresStoreClient(dsn, {
			max: SESSION_SQL_POOL_MAX,
			idleTimeoutSeconds: SESSION_SQL_POOL_IDLE_TIMEOUT_SECONDS,
		});
	} catch (err) {
		throw driverRefusal(source, dsnFile, dsn, err);
	}
	const report = (
		read: SessionStoreCheck["read"],
		lease: SqlSessionLease | undefined,
		detail: string,
	): SessionStoreCheck => ({
		driver: POSTGRES_STORE_DRIVER,
		driverVersion: POSTGRES_STORE_DRIVER_VERSION,
		runtime: "bun",
		runtimeVersion: Bun.version,
		tls: client.tls() ?? "none",
		read,
		// Left out, not null, when nothing was read: PID 1's decoder refuses a null member.
		...(lease ? { lease: { holder: lease.holder, expiry: lease.expiry }, readAt: lease.readAt } : {}),
		detail,
	});
	try {
		const storage = await SqlSessionStorage.create({ client, claims: false, createTable: false, holder });
		const lease = await storage.readLease(sessionId);
		return lease
			? report("row", lease, "read the session's lease row")
			: report("none", undefined, "the store has no lease row for the session");
	} catch (err) {
		return report("refused", undefined, failureDetail(err));
	} finally {
		await client.end().catch(() => undefined);
	}
}

/**
 * The refusal for a database that could not be opened: the variable or
 * setting and the path it named, the driver's code and, when a server
 * answered, its SQLSTATE; never the connection string.
 */
function openFailure(source: string, dsnFile: string, err: unknown): SessionStorageConfigError {
	const error = toError(err);
	const code = "code" in error ? error.code : undefined;
	const hint =
		error instanceof SqliteLegacyConnectionError
			? " Call requireSqliteLocksForDsn before opening any Bun.SQL SQLite connection."
			: process.platform === "linux" && code === "SQLITE_IOERR_LOCK"
				? " If this process opened the database before SQLite lock protection was installed, close those connections. Call requireSqliteLocksForDsn before opening any Bun.SQL SQLite connection."
				: "";
	return keepGuardFields(
		new SessionStorageConfigError(
			`${source} names ${dsnFile}, but the session database could not be opened: ${failureDetail(error)}${hint}`,
		),
		error,
	);
}

/** A driver error's message, with its code and, when a server answered, its SQLSTATE. */
function failureDetail(err: unknown): string {
	const error = toError(err);
	const code = "code" in error ? error.code : undefined;
	const labels = [code, serverSqlState(error)].filter(
		(label): label is string => typeof label === "string" && label.length > 0,
	);
	return labels.length > 0 ? `${error.message} (${labels.join(" ")})` : error.message;
}

/** Five digits or upper-case letters: the SQL standard's SQLSTATE, which PostgreSQL and MySQL both send. */
const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * The SQLSTATE a database server refused with, when the driver read one:
 * PostgreSQL's as `errno` (Bun's PostgreSQL errors, and postgres.js's as
 * {@link PostgresStoreClient} gives them), MySQL's as `sqlState`. Each driver
 * gives every server refusal one `code` (`ERR_POSTGRES_SERVER_ERROR`,
 * `ERR_MYSQL_SERVER_ERROR`), so the SQLSTATE is what tells a server that
 * refuses for now (PostgreSQL 57P03, starting up; 53300, no connection slot
 * left) from one that will keep refusing (28P01, a password it rejects).
 */
function serverSqlState(error: Error): string | undefined {
	const { code, errno } = error as { code?: unknown; errno?: unknown };
	const state =
		typeof code === "string" && code.startsWith("ERR_POSTGRES_")
			? errno
			: error instanceof SQL.MySQLError
				? error.sqlState
				: undefined;
	return typeof state === "string" && SQLSTATE.test(state) ? state : undefined;
}

/**
 * Resolve the configured storage and install it as the process default. A
 * command outside the root command (`omp anonymize`, `omp render`, `omp
 * share`, …) never reaches the start-up install, so it calls this before it
 * resolves or lists any session. Throws {@link SessionStorageConfigError} on
 * the same refusals as {@link resolveSessionStorage}.
 */
export async function installConfiguredSessionStorage(cwd: string = process.cwd()): Promise<SessionStorage> {
	const storage = await resolveSessionStorage({
		settings: await Settings.loadReadOnly({ cwd }),
		env: process.env,
	});
	setDefaultSessionStorage(storage);
	return storage;
}

/** A feature that works only on session files on disk, asked for while sessions are database rows. */
export class SessionStorageUnsupportedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SessionStorageUnsupportedError";
	}
}

/**
 * Refuse `feature` unless `storage` keeps sessions as files on disk. Under
 * `session.storage: sql` a session is a row; a feature built on the files
 * would otherwise see none of them and report or act on a wrong picture.
 */
export function assertSessionsOnDisk(storage: SessionStorage, feature: string, reason: string): void {
	if (storage instanceof FileSessionStorage) return;
	throw new SessionStorageUnsupportedError(
		`${feature} is unavailable with ${SESSION_STORAGE_SETTING}: sql: ${reason}`,
	);
}

/** Why lease probes (`omp session lease`, RPC `get_session_lease`) refuse under `session.storage: sql`. */
export const NO_SESSION_LEASE_REASON =
	"SQL-stored sessions are claimed in their database (a lease row, or for a SQLite file a lock keyed by that database), " +
	"not by the session-file ownership lease this probe reads, so every session would read as free";

/** Why `/join` refuses under `session.storage: sql`: guest replicas are local transcript files. */
export const COLLAB_REPLICA_DISK_ONLY_REASON =
	"collab replicas are local session files, and this store keeps sessions as database rows";

/** Why `gc.autoCompress` refuses under `session.storage: sql`: it compresses session files on disk. */
export const GC_AUTO_COMPRESS_DISK_ONLY_REASON =
	"compression rewrites session files on disk in place, and this store keeps sessions as database rows";

/** Why the `archive` prelude's activity and transcript views refuse under `session.storage: sql`. */
export const ARCHIVE_ACTIVITY_DISK_ONLY_REASON =
	"its scanner reads session files on disk, and this store keeps sessions as database rows";

/**
 * Why the usage statistics features (`omp stats`, `/stats`, `/trace`, the
 * `/usage` activity heatmap) refuse under `session.storage: sql`: the stats store
 * ingests session files from disk.
 */
export const STATS_DISK_ONLY_REASON =
	"usage statistics are ingested from session files on disk, and this store keeps sessions as database rows the stats ingester never reads";
