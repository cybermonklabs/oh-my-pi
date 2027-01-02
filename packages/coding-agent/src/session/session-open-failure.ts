/**
 * The refusal a session database that could not be opened is met with: the variable or setting and the path it
 * named, the driver's code and, when a server answered, its SQLSTATE; never the connection string.
 *
 * `./session-storage-config` refuses with it at start-up, and the session storage thread refuses with it for a store
 * opened on its first use (`./storage-thread-entry`): a caller reads the same class with the same words whether the
 * store is on the storage thread or on the thread that opened it.
 */
import { toError } from "@oh-my-pi/pi-utils";
import { keepGuardFields } from "@oh-my-pi/pi-utils/held-file";
import { SqliteLegacyConnectionError } from "@oh-my-pi/pi-utils/sqlite-database";
import { SQL } from "bun";
import { SessionStorageConfigError } from "./session-storage-errors";

/**
 * The refusal for a database that could not be opened: the variable or
 * setting and the path it named, the driver's code and, when a server
 * answered, its SQLSTATE; never the connection string.
 */
export function sessionOpenFailure(source: string, dsnFile: string, err: unknown): SessionStorageConfigError {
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
export function failureDetail(err: unknown): string {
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
export function serverSqlState(error: Error): string | undefined {
	const { code, errno } = error as { code?: unknown; errno?: unknown };
	const state =
		typeof code === "string" && code.startsWith("ERR_POSTGRES_")
			? errno
			: error instanceof SQL.MySQLError
				? error.sqlState
				: undefined;
	return typeof state === "string" && SQLSTATE.test(state) ? state : undefined;
}
