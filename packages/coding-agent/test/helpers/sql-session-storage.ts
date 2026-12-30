import type {
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { SQL } from "bun";

type SqlClient = InstanceType<typeof SQL>;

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
	for (const name of [`${table}_parts`, `${table}_blobs`, `${table}_refs`, `${table}_ids`, table, ...extra]) {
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

/**
 * `client` handing the next title update the store sends (`UPDATE <table> SET title = …`, in a transaction or not)
 * to `race`, once, with its statement and bound values: `race` runs the update itself through `update` when it is
 * due, so another client's write lands right before or right after it, before the store's next statement. No
 * `reserve()`: the store's reads through it run in `transaction()`.
 */
export function racingTitleUpdate(
	client: SqlSessionStorageClient,
	race: (
		update: () => Promise<SqlSessionStorageResult>,
		query: string,
		values: unknown[],
	) => Promise<SqlSessionStorageResult>,
): SqlSessionStorageClient {
	let due = true;
	const exec = (executor: SqlSessionStorageTransaction, query: string, values: unknown[] = []) => {
		if (!due || !/^UPDATE \S+ SET title = /.test(query)) return executor.unsafe(query, values);
		due = false;
		return race(() => executor.unsafe(query, values), query, values);
	};
	return {
		options: client.options,
		unsafe: (query, values) => exec(client, query, values),
		transaction: callback =>
			client.transaction(transaction => callback({ unsafe: (query, values) => exec(transaction, query, values) })),
		end: () => client.end?.() ?? Promise.resolve(),
	};
}

/**
 * A SQLite client that holds, once, the statement starting with {@link holdQueryPrefix} (its first write's, by
 * default a full rewrite's) when {@link holdNextReplace} is set: the statement waits until the case resolves
 * {@link allowReplace}, and {@link replaceStarted} resolves when it waits. A store's first write then stays in flight,
 * as a remote store's does until the store acknowledges it. SQLite runs the store's statements on the client itself,
 * not in `transaction()` or a reserved connection, so the hold sits in `unsafe`.
 */
export class HeldSqlClient implements SqlSessionStorageClient {
	readonly options: SqlSessionStorageClient["options"];
	holdNextReplace = false;
	holdQueryPrefix = "UPDATE omp_session_files SET content";
	readonly replaceStarted = Promise.withResolvers<void>();
	readonly allowReplace = Promise.withResolvers<void>();
	readonly #client: SqlClient;

	constructor(client: SqlClient) {
		this.#client = client;
		this.options = client.options;
	}

	unsafe(query: string, values?: unknown[]) {
		if (this.holdNextReplace && query.startsWith(this.holdQueryPrefix)) {
			this.holdNextReplace = false;
			this.replaceStarted.resolve();
			return this.allowReplace.promise.then(() => this.#client.unsafe(query, values));
		}
		return this.#client.unsafe(query, values);
	}

	transaction(callback: (transaction: SqlSessionStorageClient) => Promise<void>): Promise<void> {
		return this.#client.transaction(transaction => callback(transaction));
	}
}

/** The isolation levels a MySQL-family case runs a store's transactions at, whatever the server's default is. */
export type MySqlTestIsolation = "READ COMMITTED" | "REPEATABLE READ";

/**
 * `client`, whose `transaction()` runs at `isolation` on a connection of its own. MySQL and MariaDB refuse `SET
 * TRANSACTION ISOLATION LEVEL` inside a transaction, and without `SESSION` or `GLOBAL` it holds for the next
 * transaction on that connection alone, so the level is set on a reserved connection right before its `START
 * TRANSACTION`. The level of a case is then its own: no case sets the server's default, which every connection of
 * every other case on that server would take (the buckets of this suite share one server and run at the same time),
 * and no case depends on the default an operator's server starts at.
 *
 * A raw `reserve()` goes through untouched: the store sets the level of a chunked read's snapshot itself.
 */
export function mysqlTestClient(
	client: SqlSessionStorageClient,
	isolation: MySqlTestIsolation | undefined,
): SqlSessionStorageClient {
	if (!isolation || client.options.adapter !== "mysql") return client;
	const reserve = client.reserve?.bind(client);
	if (!reserve) throw new Error("a MySQL case that sets its isolation level needs a client with reserve()");
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		reserve,
		end: () => client.end?.() ?? Promise.resolve(),
		async transaction(callback) {
			const connection = await reserve();
			// Whether the connection can go back to the pool: its transaction ended, so nothing of this case is left on it.
			let reusable = false;
			let failed = false;
			let cleanupError: unknown;
			let hasCleanupError = false;
			try {
				await connection.unsafe(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
				await connection.unsafe("START TRANSACTION");
				try {
					await callback(connection);
				} catch (error) {
					// A deadlock victim's transaction is gone already; its ROLLBACK says so and changes nothing.
					try {
						await connection.unsafe("ROLLBACK");
						reusable = true;
					} catch {}
					throw error;
				}
				await connection.unsafe("COMMIT");
				reusable = true;
			} catch (error) {
				failed = true;
				throw error;
			} finally {
				try {
					if (reusable) await connection.release();
					else await connection.close();
				} catch (error) {
					if (reusable) await connection.close().catch(() => undefined);
					// The case's own failure is the one to report; a cleanup failure alone is this one.
					if (!failed) {
						cleanupError = error;
						hasCleanupError = true;
					}
				}
			}
			if (hasCleanupError) throw cleanupError;
		},
	};
}
