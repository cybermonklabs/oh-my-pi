/**
 * The SQL side of `omp mv`: which store a launch's connection string reaches, so the move can tell whether every
 * input names the one store its coordinator opens.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** The session table a store opened by the start-up resolver uses. */
const RESOLVER_TABLE = "omp_session_files";

/** What Bun's SQL client reads as SQLite: `sqlite:` or `file:`, with or without `//`, in any case. */
const SQLITE_URL = /^(?:sqlite|file):(?:\/\/)?([^?#]*)/i;

/** The effective connection target of a store: what decides which database and table its rows are in. */
export type SqlStoreTarget =
	| {
			engine: "sqlite";
			/** The database file by its real path. */
			file: string;
			table: string;
	  }
	| {
			engine: "postgres" | "mysql";
			/** Lower case. */
			host: string;
			port: string;
			database: string;
			user: string;
			/** Every query parameter but the password, as `name=value` in sorted order. */
			query: readonly string[];
			table: string;
	  };

const DEFAULT_PORT = { postgres: "5432", mysql: "3306" } as const;

/**
 * The store that the connection string `dsn` reaches for a launch in `startDir` (the directory a relative SQLite path
 * resolves from), with the session table `table`. `undefined` when it cannot be established: `:memory:`, an empty
 * SQLite path, a SQLite file whose real path cannot be read, a string of no known scheme, or a server URL without a
 * host.
 */
export function sqlStoreTarget(dsn: string, startDir: string, table = RESOLVER_TABLE): SqlStoreTarget | undefined {
	const text = dsn.trim();
	if (!text || text === ":memory:") return undefined;
	const sqlite = SQLITE_URL.exec(text);
	if (sqlite) {
		const written = sqlite[1];
		// Bun opens everything before `?` as the file, so a `user:password@host` prefix would be part of its path.
		if (!written || written === ":memory:" || /^[^/]*@/.test(written)) return undefined;
		try {
			return { engine: "sqlite", file: fs.realpathSync(path.resolve(startDir, written)), table };
		} catch {
			return undefined;
		}
	}
	const url = URL.parse(text);
	const scheme = url?.protocol.slice(0, -1).toLowerCase();
	const engine =
		scheme === "postgres" || scheme === "postgresql"
			? "postgres"
			: scheme === "mysql" || scheme === "mysql2" || scheme === "mariadb"
				? "mysql"
				: undefined;
	if (!url || !engine || !url.hostname) return undefined;
	const query = [...url.searchParams]
		.filter(([name]) => name.toLowerCase() !== "password")
		.map(([name, value]) => `${name}=${value}`)
		.sort();
	return {
		engine,
		host: url.hostname.toLowerCase(),
		port: url.port || DEFAULT_PORT[engine],
		database: decodeURIComponentSafe(url.pathname.replace(/^\//, "")),
		user: decodeURIComponentSafe(url.username),
		query,
		table,
	};
}

/**
 * Whether `a` and `b` are the same store: the same SQLite file and table, or the same server engine, host, port,
 * database, user, query parameters and table. A target that was not established is the same as nothing.
 */
export function sameStoreTarget(a: SqlStoreTarget | undefined, b: SqlStoreTarget | undefined): boolean {
	if (!a || !b) return false;
	if (a.engine === "sqlite" || b.engine === "sqlite") {
		return a.engine === "sqlite" && b.engine === "sqlite" && a.file === b.file && a.table === b.table;
	}
	return (
		a.engine === b.engine &&
		a.host === b.host &&
		a.port === b.port &&
		a.database === b.database &&
		a.user === b.user &&
		a.table === b.table &&
		a.query.length === b.query.length &&
		a.query.every((part, index) => part === b.query[index])
	);
}

function decodeURIComponentSafe(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}
