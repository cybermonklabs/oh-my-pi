/**
 * Which errors are the session store refusing a write, and of which kind. A refusal keeps the entries
 * in memory for a later send. An outage (a full disk, a store that is down, busy or read-only for now)
 * also waits for another session's write to land on the same store; a permission refusal waits only on
 * the session's own writes. Every other error rejects or latches as before. The SQL shapes are the ones
 * Bun 1.4.4's client gives against PostgreSQL 16, PgBouncer 1.22.0 and 1.26.1 in front of it, and
 * SQLite; PgBouncer's texts are read from its source at every release from 1.22.0 to 1.26.1. The MySQL
 * shapes are the ones Bun 1.4.5's client gives against MySQL 8.4.13, MySQL 5.7.44 and MariaDB 11.8.10:
 * a connection refused (no listener, or a new one after a shutdown), not answered, or closed (a killed
 * connection or query, a proxy that ends or resets it, a shutdown, and on MySQL 5.7 and MariaDB an idle
 * timeout); MySQL 8's shutdown and idle-timeout errors; a duplicate key; and MariaDB's killed query. The
 * MySQL server errors of a server that refuses writes for now (too many connections, read-only, a full
 * disk or table) take that shape with their own numbers, as PostgreSQL's take theirs; a read-only server
 * (1290) is measured in sql-session-mysql-outage-resend.test.ts. A read-only transaction (MySQL's 1792,
 * PostgreSQL's 25006), which one connection can keep while the others land writes, is a permission refusal,
 * measured there too.
 */
import { describe, expect, it } from "bun:test";
import { SessionPersistenceIndeterminateError } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	isSessionStoreOutage,
	isSessionStoreWriteRefusal,
	isSqlStoreError,
	SessionLeaseLostError,
	SessionLockError,
	SessionWriteConflictError,
	SessionWriteOutcomeUnknownError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionWriteTooLargeError } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

function shaped(fields: Record<string, unknown>, message = "store error"): Error {
	return Object.assign(new Error(message), fields);
}

/** A PostgreSQL server error as Bun's client gives it: the SQLSTATE is `errno`. */
function pgServerError(sqlState: string, message: string): Error {
	return shaped(
		{ name: "PostgresError", code: "ERR_POSTGRES_SERVER_ERROR", errno: sqlState, severity: "FATAL" },
		message,
	);
}

type Kind = "outage" | "permission" | "none";

/** A MySQL server error as Bun's client gives it: the error number is `errno`, the SQLSTATE `sqlState`. */
function mysqlServerError(errno: number, sqlState: string, message: string): Error {
	return shaped({ name: "MySQLError", code: "ERR_MYSQL_SERVER_ERROR", errno, sqlState }, message);
}

const cases: Array<[string, unknown, Kind]> = [
	["a full disk (ENOSPC)", shaped({ code: "ENOSPC" }), "outage"],
	["an exceeded quota (EDQUOT)", shaped({ code: "EDQUOT" }), "outage"],
	["a read-only file system (EROFS)", shaped({ code: "EROFS" }), "permission"],
	["a denied write (EACCES)", shaped({ code: "EACCES" }), "permission"],
	["a denied operation (EPERM)", shaped({ code: "EPERM" }), "permission"],
	[
		"a refused PostgreSQL connection",
		shaped({ name: "PostgresError", code: "ERR_POSTGRES_CONNECTION_REFUSED" }, "Failed to connect"),
		"outage",
	],
	[
		"a PostgreSQL connection closed mid-query",
		shaped({ name: "PostgresError", code: "ERR_POSTGRES_CONNECTION_CLOSED" }, "Connection closed"),
		"outage",
	],
	[
		"a PostgreSQL connection that is not answered",
		shaped({ name: "PostgresError", code: "ERR_POSTGRES_CONNECTION_TIMEOUT" }, "Connection timeout after 2s"),
		"outage",
	],
	[
		"a refused MySQL connection",
		shaped({ name: "MySQLError", code: "ERR_MYSQL_CONNECTION_REFUSED" }, "Failed to connect"),
		"outage",
	],
	[
		"a MySQL connection closed (killed, reset, shut down, or idle past wait_timeout on MySQL 5.7 and MariaDB)",
		shaped({ name: "MySQLError", code: "ERR_MYSQL_CONNECTION_CLOSED" }, "Connection closed"),
		"outage",
	],
	[
		"a MySQL connection that is not answered",
		shaped(
			{ name: "MySQLError", code: "ERR_MYSQL_CONNECTION_TIMEOUT" },
			"Connection timeout after 2s (during authentication)",
		),
		"outage",
	],
	["a MySQL 8 server shutting down (1053)", mysqlServerError(1053, "08S01", "Server shutdown in progress"), "outage"],
	[
		"a MySQL 8 connection the server ended for inactivity (4031)",
		mysqlServerError(
			4031,
			"HY000",
			"The client was disconnected by the server because of inactivity. See wait_timeout and interactive_timeout for configuring this behavior.",
		),
		"outage",
	],
	["too many MySQL connections (1040)", mysqlServerError(1040, "08004", "Too many connections"), "outage"],
	[
		"too many MySQL connections of one user (1203)",
		mysqlServerError(1203, "42000", "User omp already has more than 'max_user_connections' active connections"),
		"outage",
	],
	[
		"a read-only MySQL server (1290)",
		mysqlServerError(
			1290,
			"HY000",
			"The MySQL server is running with the --read-only option so it cannot execute this statement",
		),
		"outage",
	],
	["a MySQL server in read-only mode (1836)", mysqlServerError(1836, "HY000", "Running in read-only mode"), "outage"],
	[
		"a read-only MySQL transaction (1792), which one connection keeps while the others land writes",
		mysqlServerError(1792, "25006", "Cannot execute statement in a READ ONLY transaction."),
		"permission",
	],
	[
		"a full MySQL disk (1021)",
		mysqlServerError(1021, "HY000", "Disk full (/var/lib/mysql/x); waiting for someone to free some space..."),
		"outage",
	],
	["a full MySQL table (1114)", mysqlServerError(1114, "HY000", "The table 'omp_sessions_parts' is full"), "outage"],
	// No append is read back by its bytes, so no read-back error exists: an append whose outcome its receipt has not
	// settled is unknown, and stays the refusal its cause is.
	[
		"an append whose outcome is unknown after it lost its connection",
		new SessionWriteOutcomeUnknownError(
			"/sessions/a.jsonl",
			shaped({ name: "MySQLError", code: "ERR_MYSQL_CONNECTION_CLOSED" }, "Connection closed"),
		),
		"outage",
	],
	[
		"an append whose outcome is unknown after an error that is no outage",
		new SessionWriteOutcomeUnknownError(
			"/sessions/a.jsonl",
			mysqlServerError(1317, "70100", "Query execution was interrupted"),
		),
		"none",
	],
	[
		"a write the server's max_allowed_packet cannot hold",
		new SessionWriteTooLargeError("/sessions/a.jsonl", 300_000, 262_144),
		"none",
	],
	["a MySQL duplicate key (1062)", mysqlServerError(1062, "23000", "Duplicate entry '1' for key 'PRIMARY'"), "none"],
	["a query MariaDB killed (1317)", mysqlServerError(1317, "70100", "Query execution was interrupted"), "none"],
	[
		"a MySQL deadlock (1213)",
		mysqlServerError(1213, "40001", "Deadlock found when trying to get lock; try restarting transaction"),
		"none",
	],
	[
		"a MySQL error number that is a drop, given as a string",
		shaped({ name: "MySQLError", code: "ERR_MYSQL_SERVER_ERROR", errno: "1053" }, "Server shutdown in progress"),
		"none",
	],
	[
		"a read-only transaction (25006), which a pooled backend keeps while the others land writes",
		pgServerError("25006", "cannot execute INSERT in a read-only transaction"),
		"permission",
	],
	[
		"a backend the server ends (57P01)",
		pgServerError("57P01", "terminating connection due to administrator command"),
		"outage",
	],
	["a full database disk (53100)", pgServerError("53100", "could not extend file"), "outage"],
	[
		"a transaction the server ended for idleness (25P03): nothing of it committed",
		pgServerError("25P03", "terminating connection due to idle-in-transaction timeout"),
		"outage",
	],
	["PgBouncer with PostgreSQL down, the first query (08P01)", pgServerError("08P01", "query_wait_timeout"), "outage"],
	[
		"PgBouncer with PostgreSQL down, after a failed login (08P01)",
		pgServerError("08P01", "server login has been failing, try again later (server_login_retry)"),
		"outage",
	],
	[
		"PgBouncer at its client limit (08P01)",
		pgServerError("08P01", "no more connections allowed (max_client_conn)"),
		"outage",
	],
	[
		"PgBouncer, a login waiting for a server that is down (08P01)",
		pgServerError("08P01", "client_login_timeout (server down)"),
		"outage",
	],
	[
		"PgBouncer losing the server connection mid-query (08P01)",
		pgServerError("08P01", "server conn crashed?"),
		"outage",
	],
	[
		"PgBouncer 1.24 or later with PostgreSQL down, after a failed connect (08P01)",
		pgServerError("08P01", "server login has been failing, cached error: connect failed (server_login_retry)"),
		"outage",
	],
	[
		"PgBouncer 1.24 or later, after a server connect that timed out (08P01)",
		pgServerError("08P01", "server login has been failing, cached error: connect timeout (server_login_retry)"),
		"outage",
	],
	[
		"PgBouncer 1.24 or later, after a server login the server rejected: a wrong password (08P01)",
		pgServerError(
			"08P01",
			'server login has been failing, cached error: password authentication failed for user "app" (server_login_retry)',
		),
		"outage",
	],
	[
		"PgBouncer, to the clients waiting when the server rejects a login: the server's own wrong-password error (28P01)",
		pgServerError("28P01", 'password authentication failed for user "app"'),
		"none",
	],
	[
		"PgBouncer 1.24 or later, after a failed server DNS lookup (08P01)",
		pgServerError(
			"08P01",
			"server login has been failing, cached error: server DNS lookup failed (server_login_retry)",
		),
		"outage",
	],
	[
		"PgBouncer 1.24 or later, a login retry text cut at PgBouncer's 127 characters (08P01)",
		pgServerError("08P01", `server login has been failing, cached error: ${"r".repeat(200)}`.slice(0, 127)),
		"outage",
	],
	[
		"PgBouncer 1.24 or later at its per-database client limit (08P01)",
		pgServerError("08P01", "client connections exceeded (max_db_client_connections)"),
		"outage",
	],
	[
		"PgBouncer 1.24 or later at its per-user client limit (08P01)",
		pgServerError("08P01", "client connections exceeded (max_user_client_connections)"),
		"outage",
	],
	[
		"PgBouncer 1.23 or later shutting down after its servers, a client waiting for one (08P01)",
		pgServerError("08P01", "server shutting down"),
		"outage",
	],
	[
		"PgBouncer 1.25 or later shutting down, a new login (08P01)",
		pgServerError("08P01", "pooler is shutting down"),
		"outage",
	],
	[
		"a PgBouncer text with the login retry words later in it (08P01)",
		pgServerError("08P01", "unsupported startup parameter: server login has been failing"),
		"none",
	],
	["PgBouncer's own query limit, query_timeout (08P01)", pgServerError("08P01", "query_timeout"), "none"],
	[
		"PostgreSQL at max_connections, direct or forwarded by PgBouncer (53300)",
		pgServerError("53300", "remaining connection slots are reserved for roles with the SUPERUSER attribute"),
		"outage",
	],
	["PostgreSQL shutting down (57P03)", pgServerError("57P03", "the database system is shutting down"), "outage"],
	[
		"PostgreSQL's own protocol violation (08P01)",
		pgServerError("08P01", "invalid startup packet layout: expected terminator as last byte"),
		"none",
	],
	["another PgBouncer error (08P01)", pgServerError("08P01", "no such database: sessions"), "none"],
	[
		"a read-only SQLite database",
		shaped({ name: "SQLiteError", code: "SQLITE_READONLY", errno: 8 }, "attempt to write a readonly database"),
		"permission",
	],
	[
		"a full SQLite database",
		shaped({ name: "SQLiteError", code: "SQLITE_FULL", errno: 13 }, "database or disk is full"),
		"outage",
	],
	[
		"a busy SQLite database: another connection holds the write lock, which is contention, not an outage",
		shaped({ name: "SQLiteError", code: "SQLITE_BUSY", errno: 5 }, "database is locked"),
		"none",
	],
	[
		"a failed repair whose failures include an outage",
		new SessionPersistenceIndeterminateError(
			shaped({ name: "PostgresError", code: "ERR_POSTGRES_CONNECTION_REFUSED" }, "Failed to connect"),
			[new Error("Failed to close session writer before authoritative repair.")],
		),
		"outage",
	],
	[
		"a failed repair whose only refusal is a permission refusal",
		new SessionPersistenceIndeterminateError(shaped({ code: "EACCES" }), [new Error("the repair did not match")]),
		"permission",
	],
	[
		"a failed repair that met an outage and a permission refusal",
		new SessionPersistenceIndeterminateError(shaped({ code: "EACCES" }), [shaped({ code: "ENOSPC" })]),
		"outage",
	],
	[
		"an uncoded store error whose cause is an outage",
		new Error("a fence's lock read was refused within its bound", {
			cause: shaped({ name: "PostgresError", code: "ERR_POSTGRES_CONNECTION_CLOSED" }, "Connection closed"),
		}),
		"outage",
	],
	["a write conflict", new SessionWriteConflictError("/s.jsonl", 10, 12), "none"],
	["a held publish lock", new SessionLockError("/s.jsonl", "another writer holds the publish lock"), "none"],
	["a database permission error (42501)", pgServerError("42501", "permission denied for table probe"), "none"],
	["a missing table (42P01)", pgServerError("42P01", "relation does not exist"), "none"],
	["a missing path (ENOENT)", shaped({ code: "ENOENT" }), "none"],
	["a non-directory where a directory belongs (EEXIST)", shaped({ code: "EEXIST" }), "none"],
	["a directory where the file belongs (EISDIR)", shaped({ code: "EISDIR" }), "none"],
	["an error with no code", new Error("boom"), "none"],
	["a value that is not an error", { code: "ENOSPC" }, "none"],
	[
		"a failed repair that also met a write conflict",
		new SessionPersistenceIndeterminateError(shaped({ code: "ENOSPC" }), [
			new SessionWriteConflictError("/s.jsonl", 10, 12),
		]),
		"none",
	],
	[
		"a failed repair whose publish met a lost lease",
		new SessionPersistenceIndeterminateError(shaped({ code: "ENOSPC" }), [
			new SessionLeaseLostError("/s.jsonl", "s"),
		]),
		"none",
	],
	[
		"a failed repair that also met a lost lease: the write this process may no longer make is no refusal",
		new SessionPersistenceIndeterminateError(pgServerError("25P03", "terminating connection"), [
			new SessionLeaseLostError("/s.jsonl", "01a2a555-9126-7000-8000-000000000001"),
		]),
		"none",
	],
	[
		"a failed repair that met no refusal",
		new SessionPersistenceIndeterminateError(new Error("boom"), [new Error("the repair did not match")]),
		"none",
	],
	[
		"a coded error that is not a refusal, whatever its cause",
		Object.assign(new Error("permission denied for table omp_session_files", { cause: shaped({ code: "ENOSPC" }) }), {
			name: "PostgresError",
			code: "ERR_POSTGRES_SERVER_ERROR",
			errno: "42501",
		}),
		"none",
	],
];

describe("isSessionStoreWriteRefusal and isSessionStoreOutage", () => {
	for (const [what, error, kind] of cases) {
		it(`${kind === "none" ? "is not a refusal" : kind === "outage" ? "is an outage" : "is a permission refusal"}: ${what}`, () => {
			expect({ refusal: isSessionStoreWriteRefusal(error), outage: isSessionStoreOutage(error) }).toEqual({
				refusal: kind !== "none",
				outage: kind === "outage",
			});
		});
	}
});

/**
 * Which errors are a SQL store's own, from its database or its client: a subagent's first transcript write that
 * fails with one leaves its session started with the failure reported (`SessionManager.#writeNewSessionFile`),
 * where any other error (a file system's, a fault in who writes) still fails the start.
 */
const sqlStoreCases: Array<[string, unknown, boolean]> = [
	["a PostgreSQL server error", pgServerError("XX000", "could not read block 0"), true],
	["a transaction the server ended for idleness (25P03)", pgServerError("25P03", "terminating connection"), true],
	[
		"a PostgreSQL connection closed mid-query",
		shaped({ name: "PostgresError", code: "ERR_POSTGRES_CONNECTION_CLOSED" }, "Connection closed"),
		true,
	],
	["a MySQL server error", shaped({ name: "MySQLError", code: "ERR_MYSQL_SERVER_ERROR", errno: 1205 }), true],
	["a busy SQLite database", shaped({ name: "SQLiteError", code: "SQLITE_BUSY", errno: 5 }), true],
	[
		"an uncoded store error whose cause is a PostgreSQL error",
		new Error("a fence's lock read failed", { cause: pgServerError("XX000", "internal") }),
		true,
	],
	[
		"a failed repair that met a PostgreSQL error",
		new SessionPersistenceIndeterminateError(pgServerError("XX000", "internal"), [new Error("no match")]),
		true,
	],
	["a non-directory where a directory belongs (ENOTDIR)", shaped({ code: "ENOTDIR" }), false],
	["a missing path (ENOENT)", shaped({ code: "ENOENT" }), false],
	["a write conflict", new SessionWriteConflictError("/s.jsonl", 10, 12), false],
	[
		"an AggregateError holding a writer fault beside a PostgreSQL error",
		new AggregateError([pgServerError("XX000", "internal"), new SessionWriteConflictError("/s.jsonl", 10, 12)]),
		false,
	],
	["a lost lease", new SessionLeaseLostError("/s.jsonl", "01a2a555-9126-7000-8000-000000000001"), false],
	[
		"an AggregateError holding a lost lease beside a 25P03",
		new AggregateError([
			pgServerError("25P03", "terminating connection"),
			new SessionLeaseLostError("/s.jsonl", "01a2a555-9126-7000-8000-000000000001"),
		]),
		false,
	],
	["an error with no code", new Error("boom"), false],
	["a value that is not an error", { code: "ERR_POSTGRES_SERVER_ERROR" }, false],
];

describe("isSqlStoreError", () => {
	for (const [what, error, sql] of sqlStoreCases) {
		it(`${sql ? "is" : "is not"} a SQL store's error: ${what}`, () => {
			expect(isSqlStoreError(error)).toBe(sql);
		});
	}
});
