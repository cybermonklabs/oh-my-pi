import type {
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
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
 * Other adapters open as `new SQL(target)` opens them. `max`, when given, is the client's pool width.
 */
export function openTestSqlClient(
	target: string | { adapter: "sqlite"; filename: string },
	{ max }: { max?: number } = {},
): SqlClient {
	const client = typeof target === "string" ? new SQL(target, max === undefined ? {} : { max }) : new SQL(target);
	// On SQLite, `execute()` runs the statement at once, so the pragma holds before the caller's first statement.
	if (client.options.adapter === "sqlite") void client.unsafe("PRAGMA synchronous = OFF").execute();
	return client;
}

export type MySqlTestIsolation = "READ COMMITTED" | "REPEATABLE READ";

// MySQL applies an unscoped SET TRANSACTION only to the next transaction on that connection.
// Reserve before setting it; leave raw reserve() callers free to select their own snapshot level.
// The store also opens transactions of its own on a reserved connection, one to a reservation (every journal write on
// MySQL and MariaDB, r6 section 4): so each connection reserve() gives comes with that level set for its next
// transaction, as on a server whose default level is `isolation`. A read's snapshot sets its own level after it.
export function mysqlTestClient(
	client: SqlSessionStorageClient,
	isolation: MySqlTestIsolation | undefined,
): SqlSessionStorageClient {
	if (!isolation || client.options.adapter !== "mysql") return client;
	const reserve = client.reserve?.bind(client);
	if (!reserve) throw new Error("MySQL isolation tests require reserve()");
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		async reserve() {
			const connection = await reserve();
			try {
				await connection.unsafe(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
			} catch (error) {
				await connection.close().catch(() => undefined);
				throw error;
			}
			return connection;
		},
		end: () => client.end?.() ?? Promise.resolve(),
		async transaction(callback) {
			const connection = await reserve();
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

// A committed update on another connection distinguishes RC from RR without reading session defaults.
export async function mysqlIsolationReads(client: SqlSessionStorageClient, table: string): Promise<string[]> {
	const path = `/isolation/${crypto.randomUUID()}`;
	const reads: string[] = [];
	let failed = false;
	let cleanupError: unknown;
	let hasCleanupError = false;
	await client.unsafe(`INSERT INTO ${table}_ids (path, session_id) VALUES (?, ?)`, [path, "before"]);
	try {
		await client.transaction(async transaction => {
			const query = `SELECT session_id FROM ${table}_ids WHERE path = ?`;
			const [first] = (await transaction.unsafe(query, [path])) as Array<{ session_id: string }>;
			reads.push(first.session_id);
			await client.unsafe(`UPDATE ${table}_ids SET session_id = ? WHERE path = ?`, ["after", path]);
			const [second] = (await transaction.unsafe(query, [path])) as Array<{ session_id: string }>;
			reads.push(second.session_id);
		});
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		try {
			await client.unsafe(`DELETE FROM ${table}_ids WHERE path = ?`, [path]);
		} catch (error) {
			if (!failed) {
				cleanupError = error;
				hasCleanupError = true;
			}
		}
	}
	if (hasCleanupError) throw cleanupError;
	return reads;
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
	for (const name of [
		`${table}_parts`,
		`${table}_blobs`,
		`${table}_refs`,
		`${table}_ids`,
		`${table}_reqs`,
		table,
		...extra,
	]) {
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
 * due, so another client's write lands right before or right after it, before the store's next statement. Its
 * `reserve()` (CHAIN9 section 4: a MySQL journal write runs on a reserved connection) hands it over the same way.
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
		...(client.reserve && {
			reserve: async () => {
				const connection = await client.reserve!();
				return {
					unsafe: (query: string, values?: unknown[]) => exec(connection, query, values),
					release: () => connection.release(),
					close: () => connection.close(),
				};
			},
		}),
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
	/** The statement to hold: its start, or a pattern it matches. */
	holdQueryPrefix: string | RegExp = "UPDATE omp_session_files SET content";
	readonly replaceStarted = Promise.withResolvers<void>();
	readonly allowReplace = Promise.withResolvers<void>();
	readonly #client: SqlClient;

	constructor(client: SqlClient) {
		this.#client = client;
		this.options = client.options;
	}

	unsafe(query: string, values?: unknown[]) {
		const held =
			typeof this.holdQueryPrefix === "string"
				? query.startsWith(this.holdQueryPrefix)
				: this.holdQueryPrefix.test(query);
		if (this.holdNextReplace && held) {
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
