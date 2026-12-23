import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";

type SqlClient = InstanceType<typeof SQL>;

/**
 * A client for a test's own database, opened from `target` as `new SQL(target)` opens it. On SQLite it runs
 * `PRAGMA synchronous = OFF` first, so a commit hands its pages to the operating system and does not wait for
 * fsync. Bun's SQLite client runs each statement on the JavaScript thread: on a disk that other jobs share, one
 * commit's fsync can hold that thread for seconds, and no timer of the test, its timeout included, fires
 * meanwhile. The tests that open their database here check what a store returns, not what a disk keeps. SQLite
 * documents that data committed with synchronous OFF is safe when the process crashes; an operating-system crash or
 * a power loss can lose it.
 *
 * Tests of durability, or of recovery after a crash, a kill or the end of a process, keep SQLite's default (FULL):
 * they open their database with `new SQL(…)`, or with `durable: true` in the lease fixture (`openLeaseDb`).
 * Other adapters open as `new SQL(target)` opens them.
 */
export function openTestSqlClient(target: string | { adapter: "sqlite"; filename: string }): SqlClient {
	const client = typeof target === "string" ? new SQL(target) : new SQL(target);
	// On SQLite, `execute()` runs the statement at once, so the pragma holds before the caller's first statement.
	if (client.options.adapter === "sqlite") void client.unsafe("PRAGMA synchronous = OFF").execute();
	return client;
}

/**
 * The parts stored for `path` in `<table>_parts`, in `start_offset` order —
 * the documented layout an external reader or the rollback statement consumes.
 */
export async function readStoredParts(
	client: SqlClient,
	table: string,
	path: string,
	adapter: SqlSessionStorageAdapter = "sqlite",
): Promise<string[]> {
	const rows = (await client.unsafe(
		`SELECT content FROM ${table}_parts WHERE path = ${adapter === "postgres" ? "$1" : "?"} ORDER BY start_offset`,
		[path],
	)) as Array<{ content: string }>;
	return rows.map(row => row.content);
}

/**
 * A session's content as the documented schema stores it: the row's `content`
 * followed by its parts in `start_offset` order; `null` when no row exists.
 */
export async function readStoredSession(
	client: SqlClient,
	table: string,
	path: string,
	adapter: SqlSessionStorageAdapter = "sqlite",
): Promise<string | null> {
	const rows = (await client.unsafe(
		`SELECT content FROM ${table} WHERE path = ${adapter === "postgres" ? "$1" : "?"}`,
		[path],
	)) as Array<{ content: string }>;
	const row = rows[0];
	if (!row) return null;
	return row.content + (await readStoredParts(client, table, path, adapter)).join("");
}

/** Every stored session, ordered by path, reassembled like {@link readStoredSession}. */
export async function readStoredSessions(
	client: SqlClient,
	table: string,
	adapter: SqlSessionStorageAdapter = "sqlite",
): Promise<Array<{ path: string; content: string }>> {
	const rows = (await client.unsafe(`SELECT path FROM ${table} ORDER BY path`)) as Array<{ path: string }>;
	const sessions: Array<{ path: string; content: string }> = [];
	for (const { path } of rows) {
		sessions.push({ path, content: (await readStoredSession(client, table, path, adapter)) ?? "" });
	}
	return sessions;
}

/**
 * Drop every table a store whose session table is `table` makes, and the
 * tables `extra` names (a lease table, a scratch table), so a case leaves none
 * behind in a shared PostgreSQL or MySQL database.
 */
export async function dropSessionStoreTables(
	client: { unsafe(query: string): Promise<unknown> },
	table: string,
	...extra: string[]
): Promise<void> {
	for (const name of [`${table}_parts`, `${table}_blobs`, `${table}_refs`, table, ...extra]) {
		await client.unsafe(`DROP TABLE IF EXISTS ${name}`);
	}
}

/**
 * `default_transaction_read_only` on a PostgreSQL client's connection: `setting`
 * is the default new transactions start from, `reset_val` the one the session
 * began with (from the database, role, server or connection start), which a
 * session `SET` leaves alone.
 */
export async function readOnlyDefault(client: SqlClient): Promise<{ setting: string; reset_val: string } | undefined> {
	const rows = (await client.unsafe(
		"SELECT setting, reset_val FROM pg_settings WHERE name = 'default_transaction_read_only'",
	)) as Array<{ setting: string; reset_val: string }>;
	return rows[0];
}
