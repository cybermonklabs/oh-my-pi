/**
 * The refusal a database that could not be opened is met with: the variable or setting and the path it named, the
 * driver's code and, when a server answered, its SQLSTATE; never the connection string.
 *
 * `./session-storage-config` refuses with it at start-up, and the session storage thread refuses with it for a store
 * opened on its first use (`./storage-thread-entry`): the error a caller reads is the same class with the same words
 * whether the store is on the storage thread or on the thread that opened it.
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
export function serverSqlState(error: Error): string | undefined {
	const state =
		error instanceof SQL.PostgresError ? error.errno : error instanceof SQL.MySQLError ? error.sqlState : undefined;
	return state !== undefined && SQLSTATE.test(state) ? state : undefined;
}

/** `${source} names ${dsnFile}, but the session database could not be opened: ...` (see the module doc). */
function sessionOpenFailureMessage(source: string, dsnFile: string, error: Error): string {
	const code = "code" in error ? error.code : undefined;
	const labels = [code, serverSqlState(error)].filter(
		(label): label is string => typeof label === "string" && label.length > 0,
	);
	const detail = labels.length > 0 ? `${error.message} (${labels.join(" ")})` : error.message;
	return `${source} names ${dsnFile}, but the session database could not be opened: ${detail}`;
}

/** {@link sessionOpenFailureMessage} as the refusal itself, with the driver's error as its cause. */
export function sessionOpenFailure(source: string, dsnFile: string, err: unknown): SessionStorageConfigError {
	const error = toError(err);
	return new SessionStorageConfigError(sessionOpenFailureMessage(source, dsnFile, error), { cause: error });
}
