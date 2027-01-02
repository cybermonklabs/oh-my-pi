/**
 * The refusal a session database that could not be opened is met with: the variable or setting and the path it
 * named, the driver's code and, when a server answered, its SQLSTATE; never the connection string.
 *
 * `./session-storage-config` refuses with it at start-up, and the session storage thread refuses with it for a store
 * opened on its first use (`./storage-thread-entry`): a caller reads the same class with the same words whether the
 * store is on the storage thread or on the thread that opened it.
 */
import { toError } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { SessionStorageConfigError } from "./session-storage-errors";

/** Five digits or upper-case letters: the SQL standard's SQLSTATE, which PostgreSQL and MySQL both send. */
const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * The SQLSTATE a database server refused with, when the driver read one: Bun keeps PostgreSQL's as `errno` and
 * MySQL's as `sqlState`. Each driver gives every server refusal one `code` (`ERR_POSTGRES_SERVER_ERROR`,
 * `ERR_MYSQL_SERVER_ERROR`), so the SQLSTATE is what tells a server that refuses for now (PostgreSQL 57P03,
 * starting up; 53300, no connection slot left) from one that will keep refusing (28P01, a password it rejects).
 */
function serverSqlState(error: Error): string | undefined {
	const state =
		error instanceof SQL.PostgresError ? error.errno : error instanceof SQL.MySQLError ? error.sqlState : undefined;
	return state !== undefined && SQLSTATE.test(state) ? state : undefined;
}

/**
 * `${source} names ${dsnFile}, but the session database could not be opened: ...`, with the driver's error as its
 * cause (see the module doc).
 */
export function sessionOpenFailure(source: string, dsnFile: string, err: unknown): SessionStorageConfigError {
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
