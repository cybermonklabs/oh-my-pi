/**
 * Which errors are the session store refusing a write, and of which kind. A refusal keeps the entries
 * in memory for a later send. An outage (a full disk, a store that is down, busy or read-only for now)
 * also waits for another session's write to land on the same store; a permission refusal waits only on
 * the session's own writes. Every other error rejects or latches as before. The SQL shapes are the ones
 * Bun 1.4.4's client gives against PostgreSQL 16, PgBouncer 1.22.0 and 1.26.1 in front of it, and
 * SQLite; PgBouncer's texts are read from its source at every release from 1.22.0 to 1.26.1.
 */
import { describe, expect, it } from "bun:test";
import { SessionPersistenceIndeterminateError } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	driverText,
	isIdleTransactionTimeout,
	isPostgresLeaseFenceTimeout,
	isSessionStoreOutage,
	isSessionStoreWriteRefusal,
	isSqlStoreError,
	SessionLeaseLostError,
	SessionLockError,
	SessionWriteConflictError,
	SqlDriverError,
	storeUnavailable,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";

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
	// What Bun's client gives on MySQL 8.4 and MariaDB 11.8 alike when the server ends the connection (`KILL
	// CONNECTION` from another session), idle, in a statement, inside a transaction and at its COMMIT: no error number.
	[
		"a MySQL or MariaDB connection the server closed",
		shaped({ name: "MySQLError", code: "ERR_MYSQL_CONNECTION_CLOSED" }, "Connection closed"),
		"outage",
	],
	[
		"a read-only transaction (25006)",
		pgServerError("25006", "cannot execute INSERT in a read-only transaction"),
		"outage",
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
 * A SQL store hands every client error on held (`SqlDriverError`): its codes, a message of those alone, and the
 * client's error as `driverError`. PgBouncer's refusals share one SQLSTATE, 08P01, and only their text tells
 * them from its other errors, so that classifier must read the held error's text, never the holder's message.
 * Each PgBouncer case above runs again here, held, and must classify as it does bare: the refusals as
 * outages, the others as nothing. No PgBouncer is needed (its own suite needs one, and skips without it).
 */
describe("a PgBouncer error held by the store classifies as the error it holds", () => {
	for (const [what, error, kind] of cases) {
		if (!what.includes("(08P01)") || !(error instanceof Error)) continue;
		it(`${kind === "outage" ? "is an outage" : "is not a refusal"}: ${what}, held`, () => {
			const held = new SqlDriverError(error);
			// The control: the holder's own message has the codes and not PgBouncer's text, so a classifier that
			// read it could not tell a refusal from any other 08P01.
			expect(held.message).toBe("SQL client error ERR_POSTGRES_SERVER_ERROR 08P01");
			expect(Bun.inspect(held)).not.toContain(error.message);
			expect({ refusal: isSessionStoreWriteRefusal(held), outage: isSessionStoreOutage(held) }).toEqual({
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

/**
 * A SQL store holds every client error (`SqlDriverError.of`), and a held error must classify as the error it
 * holds: the holder keeps the code fields, and holds the cause chain and an `AggregateError`'s errors the same
 * way, so a refusal a client wraps (an uncoded error whose cause is an outage) is still one, and a value that is
 * not an error is still nothing. Each case above that a client could reject with runs again here, held; the
 * cases that are this repository's own error types are left out, since no client rejects with one.
 */
describe("a client's error held by the store classifies as the error it holds", () => {
	// A client's own error: a plain value, or an Error or AggregateError whose cause and errors are client-shaped too.
	const clientShaped = (value: unknown): boolean =>
		!(value instanceof Error) ||
		((value.constructor === Error || value.constructor === AggregateError) &&
			clientShaped(value.cause) &&
			(!(value instanceof AggregateError) || value.errors.every(clientShaped)));
	for (const [what, error, kind] of cases) {
		if (!clientShaped(error)) continue;
		it(`${kind === "none" ? "is not a refusal" : kind === "outage" ? "is an outage" : "is a permission refusal"}: ${what}, held`, () => {
			const held = SqlDriverError.of(error);
			expect(held).not.toBe(error);
			expect({ refusal: isSessionStoreWriteRefusal(held), outage: isSessionStoreOutage(held) }).toEqual({
				refusal: kind !== "none",
				outage: kind === "outage",
			});
		});
	}
	for (const [what, error, sql] of sqlStoreCases) {
		if (!clientShaped(error)) continue;
		it(`${sql ? "is" : "is not"} a SQL store's error: ${what}, held`, () => {
			const held = SqlDriverError.of(error);
			expect(held).not.toBe(error);
			expect(isSqlStoreError(held)).toBe(sql);
		});
	}

	it("holds every cause and every error of an aggregate out of the printers, and keeps the store's own error as it is", () => {
		// Joined, so the sentinel is in no line of this file: a printed error shows the source lines around its
		// first frame, and an error made here would otherwise print it from the source.
		const SECRET = ["HELD", "CHAIN", "6A2E"].join("_");
		const dsn = `postgres://omp:${SECRET}@db.example.invalid/sessions`;
		const ours = new Error("the store's own error");
		const inner = shaped({ name: "PostgresError", code: "ERR_POSTGRES_CONNECTION_CLOSED" }, `inner: ${dsn}`);
		const held = SqlDriverError.of(new Error(`outer: ${dsn}`, { cause: inner }));
		expect(Bun.inspect(held, { depth: 8 })).not.toContain(SECRET);
		expect(held.cause).toBeInstanceOf(SqlDriverError);
		expect((held.cause as Error).message).toBe("SQL client error ERR_POSTGRES_CONNECTION_CLOSED");
		// The control: the text is still there for a classifier that asks for it.
		expect(driverText(held)).toBe(`outer: ${dsn}`);
		expect(driverText(held.cause as Error)).toBe(`inner: ${dsn}`);
		// Bun's transaction rejects with its rollback's error, whose cause is what the store's callback threw.
		expect(SqlDriverError.of(new Error(`rollback failed: ${dsn}`, { cause: ours }), ours).cause).toBe(ours);
		const aggregate = SqlDriverError.of(new AggregateError([inner, ours], `both: ${dsn}`), ours);
		expect(aggregate).toBeInstanceOf(AggregateError);
		expect((aggregate as AggregateError).errors[0]).toBeInstanceOf(SqlDriverError);
		expect((aggregate as AggregateError).errors[1]).toBe(ours);
		expect(Bun.inspect(aggregate, { depth: 8 })).not.toContain(SECRET);
		expect(driverText(aggregate)).toBe(`both: ${dsn}`);
		// Held twice is held once.
		expect(SqlDriverError.of(held)).toBe(held);
		expect(SqlDriverError.of(aggregate)).toBe(aggregate);
		// A chain deeper than any classifier reads is cut, never kept raw.
		let deep: Error = shaped({ code: "ENOSPC" }, `deepest: ${dsn}`);
		for (let level = 0; level < 8; level++) deep = new Error(`level ${level}: ${dsn}`, { cause: deep });
		expect(Bun.inspect(SqlDriverError.of(deep), { depth: 16 })).not.toContain(SECRET);
	});

	it("keeps a code that is a SQLSTATE, and reads no text it cannot read", () => {
		expect(SqlDriverError.of(shaped({ code: "23505" })).code).toBe("23505");
		expect(SqlDriverError.of(shaped({ code: "not a code: postgres://omp:pw@db/sessions" })).code).toBeUndefined();
		const unreadable = Object.defineProperty(new Error(), "message", {
			get() {
				throw new Error("a message that throws");
			},
		});
		expect(driverText(SqlDriverError.of(unreadable))).toBe("");
		expect(driverText(SqlDriverError.of(Object.assign(Object.create(null), { errno: "57014" })))).toBe("");
	});

	it("names a held error by its code, its SQLSTATE and MySQL's error number, in that order, each of its shape", () => {
		const named = (fields: Record<string, unknown>): string => SqlDriverError.of(shaped(fields)).message;
		expect({
			mysql: named({ code: "ERR_MYSQL_SERVER_ERROR", errno: 1049, sqlState: "42000" }),
			mysqlWithoutSqlstate: named({ code: "ERR_MYSQL_SERVER_ERROR", errno: 1040 }),
			numberAlone: named({ errno: 1142 }),
			postgres: named({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "42501" }),
			sqlite: named({ code: "SQLITE_BUSY", errno: 5 }),
			negative: named({ code: "ERR_MYSQL_CONNECTION_REFUSED", errno: -111 }),
			fraction: named({ errno: 10.5 }),
			infinite: named({ errno: Number.POSITIVE_INFINITY }),
		}).toEqual({
			mysql: "SQL client error ERR_MYSQL_SERVER_ERROR 42000 1049",
			mysqlWithoutSqlstate: "SQL client error ERR_MYSQL_SERVER_ERROR 1040",
			numberAlone: "SQL client error 1142",
			postgres: "SQL client error ERR_POSTGRES_SERVER_ERROR 42501",
			// SQLite's number is the result code its code already names.
			sqlite: "SQL client error SQLITE_BUSY",
			negative: "SQL client error ERR_MYSQL_CONNECTION_REFUSED",
			fraction: "SQL client error with no code",
			infinite: "SQL client error with no code",
		});
	});
});

/**
 * Every exported classifier that reads a client's codes, fed the bare error and the held one: the decision must be
 * the same. A held `AggregateError` keeps the client aggregate's own code fields and cause (a classifier that reads
 * an error's own fields reads an aggregate's: the fence timeout's cause), and its errors held one by one (the
 * refusal and SQL-store classifiers read an aggregate's errors, never its own fields or cause). At the depth a
 * classifier stops reading a chain (four) the held error keeps the codes and the shape the bare one has there.
 */
describe("each exported classifier decides a held client error as it decides the bare one", () => {
	interface Decisions {
		refusal: boolean;
		outage: boolean;
		sql: boolean;
		idle: boolean;
		fenceTimeout: boolean;
	}
	const decisions = (error: unknown): Decisions => ({
		refusal: isSessionStoreWriteRefusal(error),
		outage: isSessionStoreOutage(error),
		sql: isSqlStoreError(error),
		idle: isIdleTransactionTimeout(error),
		// The SQL store's fence refusal carries the held client error as its cause.
		fenceTimeout: isPostgresLeaseFenceTimeout(storeUnavailable("PostgreSQL session lease check timed out", error)),
	});
	const no: Decisions = { refusal: false, outage: false, sql: false, idle: false, fenceTimeout: false };
	const refused: Decisions = { ...no, refusal: true, outage: true, sql: true };
	/** A client's `AggregateError` with the code fields `fields` on itself, of `errors` (one uncoded error by default). */
	const coded = (
		fields: Record<string, unknown>,
		message: string,
		errors: unknown[] = [new Error(`underlying: ${message}`)],
		options?: ErrorOptions,
	): AggregateError => Object.assign(new AggregateError(errors, message, options), fields);
	const at = (depth: number, error: Error): Error => {
		let chain = error;
		for (let level = 0; level < depth; level++) chain = new Error(`level ${level}`, { cause: chain });
		return chain;
	};
	const full = { code: "SQLITE_FULL", errno: 13 };
	const lockTimeout = { code: "ERR_POSTGRES_SERVER_ERROR", errno: "55P03", severity: "ERROR" };
	const idleEnd = { code: "ERR_POSTGRES_SERVER_ERROR", errno: "25P03", severity: "FATAL" };
	const deadlock = { code: "ERR_POSTGRES_SERVER_ERROR", errno: "40P01" };
	const terminated = (): Error => pgServerError("57P01", "terminating connection");
	const parity: Array<[string, () => unknown, Decisions]> = [
		[
			"a lock timeout (55P03)",
			() => shaped(lockTimeout, "canceling statement due to lock timeout"),
			{ ...no, sql: true, fenceTimeout: true },
		],
		[
			"an AggregateError with a lock timeout's codes on itself",
			() => coded(lockTimeout, "lock timeout"),
			{ ...no, fenceTimeout: true },
		],
		[
			"an AggregateError with an idle end's codes on itself, and an outage as its cause",
			() => coded(idleEnd, "idle", undefined, { cause: terminated() }),
			no,
		],
		[
			"an AggregateError with a deadlock's codes on itself, holding an outage",
			() => coded(deadlock, "deadlock", [terminated()]),
			refused,
		],
		[
			"an AggregateError with codes on itself, holding PgBouncer's query_wait_timeout",
			() => coded({ ...deadlock, errno: "08P01" }, "pooler", [pgServerError("08P01", "query_wait_timeout")]),
			refused,
		],
		[
			"an uncoded error whose cause is a full disk",
			() => new Error("write failed", { cause: shaped({ code: "ENOSPC" }) }),
			{ ...no, refusal: true, outage: true },
		],
		["an idle end (25P03)", () => pgServerError("25P03", "idle"), { ...refused, idle: true }],
		...[3, 4, 5].map((depth): [string, () => unknown, Decisions] => [
			`an AggregateError with SQLITE_FULL on itself, ${depth} deep`,
			() => at(depth, coded(full, "aggregate")),
			no,
		]),
		// Its errors are read one level deeper: at depth three that is four, read; at four it is five, past the limit.
		[
			"an AggregateError holding SQLITE_FULL, 3 deep",
			() => at(3, new AggregateError([shaped(full)], "of one")),
			refused,
		],
		["an AggregateError holding SQLITE_FULL, 4 deep", () => at(4, new AggregateError([shaped(full)], "of one")), no],
		["SQLITE_FULL, 4 deep", () => at(4, shaped(full)), refused],
		["SQLITE_FULL, 5 deep", () => at(5, shaped(full)), no],
		["an idle end, 4 deep", () => at(4, shaped(idleEnd)), { ...refused, idle: true }],
		["an idle end, 5 deep", () => at(5, shaped(idleEnd)), no],
		// An idle end's codes on an AggregateError four deep: its errors are five deep, and its own codes are never read.
		["an AggregateError with an idle end's codes on itself, 4 deep", () => at(4, coded(idleEnd, "idle")), no],
	];
	for (const [what, make, expected] of parity) {
		it(`${what}: held, the same decision`, () => {
			const bare = make();
			const held = SqlDriverError.of(bare);
			expect(held).not.toBe(bare);
			expect({ bare: decisions(bare), held: decisions(held) }).toEqual({ bare: expected, held: expected });
		});
	}

	it("holds a client AggregateError with codes on itself and a cause: the codes and the held cause kept, each error held, none of its text printed", () => {
		// Joined, so the sentinel is in no line of this file: a printed error shows the source lines around its first frame.
		const SECRET = ["HELD", "AGGREGATE", "5C1D"].join("_");
		const dsn = `mysql://omp:${SECRET}@db.example.invalid/sessions`;
		const cause = shaped({ code: "ERR_MYSQL_CONNECTION_CLOSED" }, `rollback: ${dsn}`);
		const codes = { code: "ERR_MYSQL_SERVER_ERROR", errno: 1213, sqlState: "40001" };
		const member = shaped(codes, `member: ${dsn}`);
		const client = coded(codes, `deadlock from a wrapped MySQL driver: ${dsn}`, [member], { cause });
		const held = SqlDriverError.of(client);
		expect(held).toBeInstanceOf(AggregateError);
		expect({ code: held.code, errno: held.errno, sqlState: held.sqlState, message: held.message }).toEqual({
			code: "ERR_MYSQL_SERVER_ERROR",
			errno: 1213,
			sqlState: "40001",
			message: "SQL client error ERR_MYSQL_SERVER_ERROR 40001 1213 (1 error)",
		});
		expect(Reflect.get(held, "driverError")).toBe(client);
		expect(driverText(held)).toBe(client.message);
		// The cause, held as a client error's is.
		expect(held.cause).toBeInstanceOf(SqlDriverError);
		expect({
			code: Reflect.get(held.cause as object, "code"),
			message: (held.cause as Error).message,
			driverError: Reflect.get(held.cause as object, "driverError"),
		}).toEqual({
			code: "ERR_MYSQL_CONNECTION_CLOSED",
			message: "SQL client error ERR_MYSQL_CONNECTION_CLOSED",
			driverError: cause,
		});
		// Each error, held one by one.
		const [inner] = (held as AggregateError).errors;
		expect(inner).toBeInstanceOf(SqlDriverError);
		expect({ errno: Reflect.get(inner, "errno"), driverError: Reflect.get(inner, "driverError") }).toEqual({
			errno: 1213,
			driverError: member,
		});
		expect(Bun.inspect(held, { depth: 8 })).not.toContain(SECRET);
		// And it classifies as the bare one: an AggregateError is read by its errors (a MySQL server error: a SQL store's
		// error, and no refusal), never by its own fields or its cause.
		expect(decisions(held)).toEqual(decisions(client));
		expect(decisions(client)).toEqual({ ...no, sql: true });
		// With no codes of its own, the message counts its errors.
		const uncoded = SqlDriverError.of(new AggregateError([member, cause], `two: ${dsn}`));
		expect(uncoded.message).toBe("SQL client errors (2)");
	});
});
