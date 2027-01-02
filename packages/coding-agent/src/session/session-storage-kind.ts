/**
 * Which session storage a launch selects, decided without the settings registry or a database client: the kind
 * (`file` or `sql`) the environment and the configured value select, the connection-string file a `sql` store reads,
 * and how a message names that store without a credential. `session-storage-config.ts` opens the store at start-up
 * from these answers; `omp mv` checks them before it moves a project (`project-move-storage.ts`), and neither it nor
 * this module loads the settings registry or the SQL client.
 */

export const SESSION_STORAGE_ENV = "OMP_SESSION_STORAGE";
export const SESSION_SQL_DSN_FILE_ENV = "OMP_SESSION_SQL_DSN_FILE";
export const SESSION_STORAGE_SETTING = "session.storage";
export const SESSION_SQL_DSN_FILE_SETTING = "session.sql.dsnFile";

/** A session-storage configuration the process refuses to start with. */
export class SessionStorageConfigError extends Error {
	declare readonly code?: string;
	declare readonly path?: string;

	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "SessionStorageConfigError";
	}
}

/** A feature that works only on session files on disk, asked for while sessions are database rows. */
export class SessionStorageUnsupportedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SessionStorageUnsupportedError";
	}
}

/**
 * `OMP_SESSION_STORAGE` (trimmed) when set, else the configured `session.storage`, else `file`. The configured value
 * arrives unvalidated: a handle would read a typo as the `file` default, and a misconfigured storage must refuse
 * rather than quietly keep sessions in files.
 *
 * @throws SessionStorageConfigError on any value but `file` or `sql`, naming the variable or setting that gave it.
 */
export function sessionStorageKind(envValue: string | undefined, configured: unknown): "file" | "sql" {
	const envKind = envValue?.trim();
	const kind: unknown = envKind || (configured ?? "file");
	if (kind === "file" || kind === "sql") return kind;
	const source = envKind ? SESSION_STORAGE_ENV : SESSION_STORAGE_SETTING;
	throw new SessionStorageConfigError(`${source} is ${JSON.stringify(kind)}; expected "file" or "sql"`);
}

/** The file `OMP_SESSION_SQL_DSN_FILE`, else the configured `session.sql.dsnFile`, names (trimmed), and which named it. */
export function sessionSqlDsnFile(
	envValue: string | undefined,
	configured: unknown,
): { dsnFile: string; source: string } | undefined {
	const envPath = envValue?.trim();
	const dsnFile = envPath || (typeof configured === "string" ? configured.trim() : "");
	if (!dsnFile) return undefined;
	return { dsnFile, source: envPath ? SESSION_SQL_DSN_FILE_ENV : SESSION_SQL_DSN_FILE_SETTING };
}

/** A SQL store as a message names it. */
export interface SqlStoreName {
	/** `SQLite`, `PostgreSQL`, `MySQL or MariaDB` (one URL scheme reaches both), or `SQL` when the string names none. */
	kind: string;
	/**
	 * The SQLite database file, or the URL's scheme, host, port and database; never a user, password, query or
	 * fragment. Where those parts name nothing (an empty SQLite path, which Bun opens in memory, or a string of no
	 * known scheme) it names the connection-string file instead. Only the exact `:memory:` is shown as written.
	 */
	label: string;
}

/** What Bun's SQL client reads as SQLite: `sqlite:` or `file:`, with or without `//`, in any case. */
const SQLITE_URL = /^(?:sqlite|file):(?:\/\/)?([^?#]*)/i;

/** How a message names the store the connection string `dsn`, read from `dsnFile`, reaches. */
export function nameSqlStore(dsn: string, dsnFile: string): SqlStoreName {
	const inFile = `the connection string in ${dsnFile}`;
	if (dsn === ":memory:") return { kind: "SQLite", label: dsn };
	const sqlite = SQLITE_URL.exec(dsn);
	if (sqlite) {
		// Bun opens everything before `?` as the file, so a `user:password@host` prefix would be part of the path it
		// names: such a path, like an empty one, is named by its connection-string file.
		const file = sqlite[1];
		return { kind: "SQLite", label: file && !/^[^/]*@/.test(file) ? file : inFile };
	}
	const url = URL.parse(dsn);
	const scheme = url?.protocol.slice(0, -1).toLowerCase();
	const kind =
		scheme === "postgres" || scheme === "postgresql"
			? "PostgreSQL"
			: scheme === "mysql" || scheme === "mysql2" || scheme === "mariadb"
				? "MySQL or MariaDB"
				: undefined;
	if (!url || !kind || !url.host) return { kind: kind ?? "SQL", label: inFile };
	return { kind, label: `${scheme}://${url.host}${url.pathname}` };
}
