/**
 * How a message names a SQL session store: from the parts of its connection string that name a place, never a user,
 * password, query or fragment. Where those parts name nothing, the connection-string file names it.
 */
import { describe, expect, it } from "bun:test";
import { nameSqlStore } from "@oh-my-pi/pi-coding-agent/session/session-storage-kind";

describe("how a refusal names a SQL store", () => {
	const dsnFile = "/profile/session.dsn";
	const inFile = `the connection string in ${dsnFile}`;

	it.each([
		["/data/sessions.db", "sqlite:///data/sessions.db", { kind: "SQLite", label: "/data/sessions.db" }],
		["a relative file", "sqlite://sessions.db?mode=ro", { kind: "SQLite", label: "sessions.db" }],
		["a file: string", "FILE:/data/s.db#part", { kind: "SQLite", label: "/data/s.db" }],
		["the exact in-memory sentinel", ":memory:", { kind: "SQLite", label: ":memory:" }],
		["an empty SQLite path with a query", "sqlite://?token=t0ken", { kind: "SQLite", label: inFile }],
		["an empty SQLite string", "sqlite://", { kind: "SQLite", label: inFile }],
		[
			"a SQLite path that starts with user and password",
			"sqlite://u5er:pa55@host/db",
			{ kind: "SQLite", label: inFile },
		],
		[
			"a PostgreSQL URL with user, password and query",
			"postgresql://u5er:pa55@db.example:5433/sessions?sslmode=require&password=pa55",
			{ kind: "PostgreSQL", label: "postgresql://db.example:5433/sessions" },
		],
		[
			"a MySQL URL with user, password and query",
			"mysql://u5er:pa55@db.example/sessions?ssl=t0ken",
			{ kind: "MySQL or MariaDB", label: "mysql://db.example/sessions" },
		],
		[
			"a MariaDB URL",
			"mariadb://db.example:3307/s",
			{ kind: "MySQL or MariaDB", label: "mariadb://db.example:3307/s" },
		],
		["a string of no known scheme", "redis://u5er:pa55@h/0", { kind: "SQL", label: inFile }],
		["a bare path, which Bun reads as PostgreSQL", "/plain/path.db", { kind: "SQL", label: inFile }],
		[
			"a PostgreSQL URL with no host",
			"postgres:///sessions?host=/run/pg&password=pa55",
			{ kind: "PostgreSQL", label: inFile },
		],
		["an empty file", "", { kind: "SQL", label: inFile }],
	])("%s", (_case, dsn, expected) => {
		const named = nameSqlStore(dsn, dsnFile);
		expect(named).toEqual(expected);
		for (const secret of ["u5er", "pa55", "t0ken"]) expect(named.label).not.toContain(secret);
	});
});
