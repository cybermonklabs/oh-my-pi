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
 * credential), opens it with `Bun.SQL` — the dialect follows the URL scheme —
 * and awaits {@link SqlSessionStorage.create}, whose first round trip is
 * where an unreachable database fails. Every refusal names the variable or
 * setting that supplied the value and the path it named, never the connection
 * string: an unreadable or empty file, contents the driver cannot parse as a
 * connection URL (the driver's own error embeds the string, so it is not
 * attached as a cause either), and a database that cannot be opened each
 * refuse in those terms; the last also names the driver's code and, when a
 * server answered, the SQLSTATE it answered with. There is no fallback to file
 * storage: a misconfigured `sql` refuses to start rather than quietly writing
 * sessions somewhere else. With `openOnFirstUse` (`omp --no-session`) every
 * refusal but the last still comes at once; the database is opened, and can
 * refuse, only when something first uses the store. With `readOnly` (`omp gc`
 * without `--apply`) the store is opened to make nothing (see
 * {@link ResolveSessionStorageInput.readOnly}).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { logger, postmortem, toError } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { Settings } from "../config/settings";
import { IndexedSessionStorage } from "./indexed-session-storage";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
	SessionLeaseLostError,
	SessionWriteConflictError,
	sessionHeaderIdInPrefix,
	sessionLeaseId,
	setDefaultSessionStorage,
	storeUnavailable,
} from "./session-storage";
import { eexist, enoent, enotdir } from "./session-storage-errors";
import {
	localBlob,
	SESSION_LEASE_HEARTBEAT_MS,
	SqlSessionSchemaAbsentError,
	SqlSessionSchemaIncompleteError,
	SqlSessionStorage,
	type SqlSessionStorageClient,
} from "./sql-session-storage";
import { openSqliteReadOnly } from "./sqlite-read-only";
import { cfgSessionSqlDsnFile, cfgSessionStorage } from "./storage-settings";
import { warnStorageUser } from "./storage-user-warnings";

const SESSION_STORAGE_ENV = "OMP_SESSION_STORAGE";
const SESSION_STORAGE_MODULE_ENV = "OMP_SESSION_STORAGE_MODULE";
const SESSION_SQL_DSN_FILE_ENV = "OMP_SESSION_SQL_DSN_FILE";
/**
 * `0` or `false` opens the store with `createTable: false`: it makes no table
 * or index and refuses to start until they exist. A pod whose login may not
 * create objects in `public` sets it, the tables' owner having made them.
 */
const SESSION_SQL_CREATE_TABLE_ENV = "OMP_SESSION_SQL_CREATE_TABLE";
const SESSION_STORAGE_SETTING = cfgSessionStorage.id;
const SESSION_SQL_DSN_FILE_SETTING = cfgSessionSqlDsnFile.id;

// Bun opens every connection in a pool on its first query. Two connections let
// a separate-path append proceed while a rename holds its transaction, without
// spending Bun's default ten connections for every omp process. Keep the
// heartbeat's connection alive through its next interval, with one interval
// of slack for delayed work. An unused spare can still close.
//
// No connection-level setting is sent: PgBouncer before 1.26 in transaction
// mode refuses a `search_path` startup parameter, and a transaction-mode pool
// would not keep a session-level `SET` for this client anyway. The store runs
// each transaction on one connection it reserves, and its opening sets with
// `SET LOCAL` every session setting the store depends on, `search_path`
// included (see sql-session-postgres-settings.ts), which the pool keeps within
// that transaction.
/**
 * How many server connections a deployed store's client may open. Exported so a test opens its store at the
 * width production uses: a lease case run on a wider pool cannot see a defect that only appears at the cap
 * (a heartbeat's wait queueing behind the pool, INFRA-9191), so it would be green for the wrong reason.
 */
export const SESSION_SQL_POOL_MAX = 2;
const SESSION_SQL_POOL_IDLE_TIMEOUT_SECONDS = (2 * SESSION_LEASE_HEARTBEAT_MS) / 1000;

/** A session-storage configuration the process refuses to start with. */
export class SessionStorageConfigError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "SessionStorageConfigError";
	}
}

/**
 * Runtime facilities supplied to a session-storage provider: the running build's own classes and
 * helpers, so `instanceof` checks in omp hold for what the provider makes and throws.
 */
export interface SessionStorageModuleHost {
	env: NodeJS.ProcessEnv;
	IndexedSessionStorage: typeof IndexedSessionStorage;
	MemorySessionStorage: typeof MemorySessionStorage;
	FileSessionStorage: typeof FileSessionStorage;
	SessionWriteConflictError: typeof SessionWriteConflictError;
	/** Thrown for a write refused because another holder took the session's lease; `SessionManager` reacts only to this class. */
	SessionLeaseLostError: typeof SessionLeaseLostError;
	/** The session whose lease a path is written under, as the SQL store derives it. */
	sessionLeaseId: typeof sessionLeaseId;
	/** The session id in a stored prefix's header, past the title slot. */
	sessionHeaderIdInPrefix: typeof sessionHeaderIdInPrefix;
	/** The process's exit hooks, where a store registers its lease release (`exitOnly`, `afterOthers`). */
	postmortem: typeof postmortem;
	/** This machine's copy of a blob by its SHA-256, or `null` unless the local blob store holds bytes that hash to it. */
	localBlob: typeof localBlob;
	/** pi-utils' logger, so a provider logs where the running build logs. */
	logger: typeof logger;
	/**
	 * Show the user one line as a warning in the running mode (interactive: a warning line; print, RPC and
	 * ACP: stderr). One raised before any mode starts, as while the provider loads, waits until one starts.
	 */
	warnUser: (message: string) => void;
	/**
	 * The error to throw for a write the store's service could not take for now: omp counts it as an
	 * outage, so a session keeps its entries and writes them once the store accepts writes again.
	 */
	storeUnavailable: typeof storeUnavailable;
	enoent: typeof enoent;
	eexist: typeof eexist;
	enotdir: typeof enotdir;
}

type RequiredStorageMethod = {
	[K in keyof SessionStorage]-?: {} extends Pick<SessionStorage, K> ? never : K;
}[keyof SessionStorage];

const REQUIRED_STORAGE_METHODS = {
	ensureDirSync: true,
	existsSync: true,
	presenceSync: true,
	writeTextSync: true,
	updateSessionTitle: true,
	statSync: true,
	listFilesSync: true,
	listDirsSync: true,
	exists: true,
	readText: true,
	readTextSlices: true,
	writeText: true,
	writeTextAtomic: true,
	rename: true,
	unlink: true,
	deleteSessionWithArtifacts: true,
	openWriter: true,
	drain: true,
} satisfies Record<RequiredStorageMethod, true>;

type OptionalStorageMethod = {
	[K in keyof SessionStorage]-?: {} extends Pick<SessionStorage, K>
		? NonNullable<SessionStorage[K]> extends (...args: never[]) => unknown
			? K
			: never
		: never;
}[keyof SessionStorage];

const OPTIONAL_STORAGE_METHODS = {
	confirmWrites: true,
	existsConfirmedSync: true,
	writeLinesSync: true,
	readStoredSize: true,
	listsNothingSync: true,
	trackTranscriptDirectories: true,
	trackTranscriptIndex: true,
	refresh: true,
	load: true,
	isLoaded: true,
	holdPath: true,
	releasePath: true,
	listPrefixSync: true,
	listUnderSync: true,
	listAllSync: true,
	findPathsById: true,
	findPathsByIdPrefix: true,
	refreshAndFindPathsById: true,
	readTextSync: true,
	readTextRangeSync: true,
	readStoredSlices: true,
	readTextHeads: true,
	readStoredHeads: true,
	readTextFrom: true,
	readBytesRange: true,
	readChunks: true,
	readTextRefreshing: true,
	readTextRefreshingCapped: true,
	readChunksRefreshing: true,
	scanLines: true,
	writeLinesAtomic: true,
	renameNoReplace: true,
	withSessionFileLockSync: true,
	claimSession: true,
	acquireSessionClaim: true,
	sessionClaimLost: true,
	sessionClaimHolder: true,
	retargetWriterClaim: true,
	releaseHeldClaims: true,
	deleteSessionWithArtifactsIf: true,
	waitForAppendAdmission: true,
	readSpend: true,
} satisfies Record<OptionalStorageMethod, true>;

function isSessionStorage(value: unknown): value is SessionStorage {
	if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
	if (Object.keys(REQUIRED_STORAGE_METHODS).some(method => typeof Reflect.get(value, method) !== "function"))
		return false;
	if (
		Object.keys(OPTIONAL_STORAGE_METHODS).some(method => {
			const capability = Reflect.get(value, method);
			return capability !== undefined && typeof capability !== "function";
		})
	)
		return false;
	for (const property of ["crossesWorkerBoundary", "defersSyncPublish"]) {
		const flag = Reflect.get(value, property);
		if (flag !== undefined && typeof flag !== "boolean") return false;
	}
	const tier = Reflect.get(value, "blobTier");
	if (tier === undefined) return true;
	if (tier === null || typeof tier !== "object") return false;
	for (const method of ["store", "sizes", "read", "repair", "reference", "sweep"]) {
		if (typeof Reflect.get(tier, method) !== "function") return false;
	}
	for (const method of [
		"referencesComplete",
		"referencesMark",
		"markReferencesComplete",
		"writePosition",
		"settleWrites",
		"writtenSince",
		"backfillReferences",
		"referenced",
		"heldBefore",
	]) {
		const capability = Reflect.get(tier, method);
		if (capability !== undefined && typeof capability !== "function") return false;
	}
	return true;
}

async function resolveModuleSessionStorage(env: NodeJS.ProcessEnv): Promise<SessionStorage> {
	const modulePath = env[SESSION_STORAGE_MODULE_ENV]?.trim();
	if (!modulePath) {
		throw new SessionStorageConfigError(`${SESSION_STORAGE_MODULE_ENV} must name an absolute path or file: URL`);
	}
	try {
		const filename = modulePath.startsWith("file:") ? fileURLToPath(modulePath) : modulePath;
		if (!path.isAbsolute(filename)) throw new Error("expected an absolute path or file: URL");
		// The provider is selected by the environment at runtime.
		const module = await import(pathToFileURL(filename).href);
		if (typeof module.default !== "function") throw new Error("default export must be a function");
		const host: SessionStorageModuleHost = {
			env,
			IndexedSessionStorage,
			MemorySessionStorage,
			FileSessionStorage,
			SessionWriteConflictError,
			SessionLeaseLostError,
			sessionLeaseId,
			sessionHeaderIdInPrefix,
			postmortem,
			localBlob,
			logger,
			warnUser: warnStorageUser,
			storeUnavailable,
			enoent,
			eexist,
			enotdir,
		};
		const storage: unknown = await module.default(host);
		if (!isSessionStorage(storage)) throw new Error("default export must return a SessionStorage");
		return storage;
	} catch (cause) {
		throw new SessionStorageConfigError(`${SESSION_STORAGE_MODULE_ENV}: ${toError(cause).message}`, { cause });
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
	/**
	 * Open a `sql` store that makes no file, table or row (`omp gc` without `--apply`): every engine opens with
	 * `createTable: false` and claims nothing, and a SQLite database file is read through
	 * {@link openSqliteReadOnly}, which makes no file beside it either (no `-wal`, no `-shm`) and refuses when SQLite
	 * could not read the database without making one. A database that holds no session store yet (no SQLite file,
	 * or none of the store's tables) reads as a store that holds nothing: a private in-memory SQLite store of the
	 * same shape stands in for it, so the caller reports what it would do and the database is left as it was. A
	 * database that holds only part of the store's tables is refused, with what a dry run makes and what would add
	 * the rest (the store's own refusal when `OMP_SESSION_SQL_CREATE_TABLE` turns table creation off).
	 */
	readOnly?: boolean;
}

/** Resolve the configured storage; see the module doc for precedence and refusals. */
export async function resolveSessionStorage({
	settings,
	env,
	openOnFirstUse = false,
	readOnly = false,
}: ResolveSessionStorageInput): Promise<SessionStorage> {
	const envKind = env[SESSION_STORAGE_ENV]?.trim();
	// The configured value unvalidated: the handle would read a typo as the `file` default,
	// and a misconfigured storage must refuse rather than quietly write sessions to files.
	// The environment comes from `env`, not the handle, for the same reason.
	const kind: unknown = envKind || (settings.rawValue(cfgSessionStorage) ?? cfgSessionStorage.default);
	if (kind === "file") return new FileSessionStorage();
	if (kind === "module") {
		if (!envKind) {
			throw new SessionStorageConfigError(
				`${SESSION_STORAGE_SETTING} cannot select module storage because settings may come from a project; ` +
					`set ${SESSION_STORAGE_ENV}=module and ${SESSION_STORAGE_MODULE_ENV} in the environment`,
			);
		}
		return await resolveModuleSessionStorage(env);
	}
	if (kind !== "sql") {
		const source = envKind ? SESSION_STORAGE_ENV : SESSION_STORAGE_SETTING;
		throw new SessionStorageConfigError(
			`${source} is ${JSON.stringify(kind)}; expected "file", "sql", or environment-only "module"`,
		);
	}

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

	let client: SQL;
	try {
		client = new SQL(dsn, {
			max: SESSION_SQL_POOL_MAX,
			idleTimeout: SESSION_SQL_POOL_IDLE_TIMEOUT_SECONDS,
			// SQLite only: a read-only connection. A database file is read through openSqliteReadOnly instead.
			...(readOnly ? { readonly: true } : {}),
		});
	} catch {
		throw new SessionStorageConfigError(
			`${source} names ${dsnFile}, but its contents are not a connection URL the database driver accepts`,
		);
	}
	const createTableValue = env[SESSION_SQL_CREATE_TABLE_ENV]?.trim().toLowerCase();
	const createTable = !(createTableValue === "0" || createTableValue === "false");
	if (readOnly) return await openReadOnly(client, source, dsnFile, createTable);
	// The CLI claims every session it writes, so a second live process moves off it.
	const options = { client, claims: true, createTable };
	// The client stays open: the next use tries the database again.
	if (openOnFirstUse) return SqlSessionStorage.createOnFirstUse(options, err => openFailure(source, dsnFile, err));
	try {
		return await SqlSessionStorage.create(options);
	} catch (err) {
		void client.end().catch(() => undefined);
		throw openFailure(source, dsnFile, err);
	}
}

/**
 * {@link resolveSessionStorage} with `readOnly`: the store `client` names, opened to write nothing, or an empty
 * stand-in for none there. `createTable` is how the store would open to write: unless that is off too, a database
 * that lacks part of the store's schema is refused in a dry run's terms, since a user who never turned table creation
 * off has nothing to do with the store's `createTable: false`.
 */
async function openReadOnly(
	client: SQL,
	source: string,
	dsnFile: string,
	createTable: boolean,
): Promise<SessionStorage> {
	const filename: unknown = client.options.adapter === "sqlite" ? client.options.filename : undefined;
	const sqliteFile = typeof filename === "string" && filename !== "" && filename !== ":memory:" ? filename : undefined;
	// `Bun.SQL` opens a SQLite file at its first statement, and is sent none for a file.
	if (sqliteFile !== undefined) void client.end().catch(() => undefined);
	if (sqliteFile === undefined || fs.existsSync(sqliteFile)) {
		let reader: SqlSessionStorageClient = client;
		try {
			if (sqliteFile !== undefined) reader = openSqliteReadOnly(sqliteFile);
			return await SqlSessionStorage.create({ client: reader, claims: false, createTable: false });
		} catch (err) {
			void reader.end?.().catch(() => undefined);
			// None of the store's tables: the stand-in below reads as the store, holding nothing.
			if (!(err instanceof SqlSessionSchemaAbsentError)) {
				// No cause: the store's message names `createTable`, which this user never set.
				if (createTable && err instanceof SqlSessionSchemaIncompleteError) {
					throw new SessionStorageConfigError(
						`${source} names ${dsnFile}, whose session database has no ${err.missing.join(" and no ")}. A dry run makes no table; \`omp gc --apply\`, or opening a session, adds what is missing.`,
					);
				}
				throw openFailure(source, dsnFile, err);
			}
		}
	}
	return await SqlSessionStorage.create({ client: new SQL(":memory:", { max: 1 }), claims: false });
}

/**
 * The refusal for a database that could not be opened: the variable or
 * setting and the path it named, the driver's code and, when a server
 * answered, its SQLSTATE; never the connection string.
 */
function openFailure(source: string, dsnFile: string, err: unknown): SessionStorageConfigError {
	const error = toError(err);
	const code = "code" in error ? error.code : undefined;
	const labels = [code, serverSqlState(error)].filter(
		(label): label is string => typeof label === "string" && label.length > 0,
	);
	const detail = labels.length > 0 ? `${error.message} (${labels.join(" ")})` : error.message;
	return new SessionStorageConfigError(
		`${source} names ${dsnFile}, but the session database could not be opened: ${detail}`,
		{ cause: error },
	);
}

/** Five digits or upper-case letters: the SQL standard's SQLSTATE, which PostgreSQL and MySQL both send. */
const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * The SQLSTATE a database server refused with, when the driver read one: Bun
 * keeps PostgreSQL's as `errno` and MySQL's as `sqlState`. Each driver gives
 * every server refusal one `code` (`ERR_POSTGRES_SERVER_ERROR`,
 * `ERR_MYSQL_SERVER_ERROR`), so the SQLSTATE is what tells a server that
 * refuses for now (PostgreSQL 57P03, starting up; 53300, no connection slot
 * left) from one that will keep refusing (28P01, a password it rejects).
 */
function serverSqlState(error: Error): string | undefined {
	const state =
		error instanceof SQL.PostgresError ? error.errno : error instanceof SQL.MySQLError ? error.sqlState : undefined;
	return state !== undefined && SQLSTATE.test(state) ? state : undefined;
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

/**
 * Why the usage statistics features (`omp stats`, `/stats`, `/trace`, the
 * `/usage` activity heatmap) refuse under `session.storage: sql`: the stats store
 * ingests session files from disk.
 */
export const STATS_DISK_ONLY_REASON =
	"usage statistics are ingested from session files on disk, and this store keeps sessions as database rows the stats ingester never reads";
