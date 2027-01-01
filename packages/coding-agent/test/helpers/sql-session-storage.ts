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
		reserve,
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
	for (const name of [`${table}_parts`, `${table}_blobs`, `${table}_refs`, `${table}_ids`, table, ...extra]) {
		await client.unsafe(`DROP TABLE IF EXISTS ${name}`);
	}
}

/** The store's MySQL tables, by role, and each declared column's `DATA_TYPE`, as docs/session.md gives them. */
const MYSQL_STORE_COLUMNS: Record<string, Record<string, string>> = {
	session: {
		path: "varchar",
		content: "longtext",
		mtime_ms: "bigint",
		title: "text",
		title_source: "varchar",
		title_updated_at: "varchar",
		byte_len: "bigint",
	},
	parts: { path: "varchar", start_offset: "bigint", content: "longtext" },
	blobs: { sha256: "char", content: "longblob", byte_len: "bigint", mime_type: "varchar", created_ms: "bigint" },
	refs: { path: "varchar", sha256: "char" },
	ids: { path: "varchar", session_id: "varchar" },
	lease: {
		session_id: "varchar",
		holder: "varchar",
		host: "varchar",
		pid: "bigint",
		acquired_at: "bigint",
		heartbeat_at: "bigint",
	},
};

/** The primary key of each of the store's MySQL tables, by role. */
const MYSQL_STORE_KEYS: Record<string, string[]> = {
	session: ["path"],
	parts: ["path", "start_offset"],
	blobs: ["sha256"],
	refs: ["path", "sha256"],
	ids: ["path"],
	lease: ["session_id"],
};

/**
 * The role of each table a MySQL start-up table check names in its list: the session, parts, blob and reference
 * tables first, then the lease table and the id table (`<session>_ids`) when the store checks them.
 */
function mysqlStoreRoles(values: readonly unknown[]): Array<[string, string]> {
	const names = values.map(String);
	const session = names[0] ?? "";
	return names.map((name, index) => [
		name,
		(["session", "parts", "blobs", "refs"] as const)[index] ?? (name === `${session}_ids` ? "ids" : "lease"),
	]);
}

/**
 * For a fake MySQL client: the answer a server gives the store's start-up table check on the store's own tables,
 * as the store makes them (InnoDB base tables of the declared columns, binary collations in utf8mb4, no generated
 * column, the declared primary key alone, no foreign key or trigger, the id table's index on session_id, a login
 * that holds TRIGGER), on a connection in strict mode with autocommit on at REPEATABLE READ in utf8mb4, on MySQL 8.4
 * with case-sensitive table names and partial_revokes off, in database `omp_test`; `undefined` for any other
 * statement. A fake calls it first and answers the rest itself.
 */
export function mysqlStoreShapeAnswer(
	sql: string,
	values: readonly unknown[] = [],
): SqlSessionStorageResult | undefined {
	if (sql.startsWith("SHOW SESSION VARIABLES WHERE Variable_name IN ")) {
		return [
			{ Variable_name: "autocommit", Value: "ON" },
			{ Variable_name: "sql_mode", Value: "STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION" },
			{ Variable_name: "transaction_isolation", Value: "REPEATABLE-READ" },
			{ Variable_name: "character_set_client", Value: "utf8mb4" },
			{ Variable_name: "character_set_connection", Value: "utf8mb4" },
			{ Variable_name: "character_set_results", Value: "utf8mb4" },
			{ Variable_name: "version", Value: "8.4.13" },
			{ Variable_name: "lower_case_table_names", Value: "0" },
			{ Variable_name: "partial_revokes", Value: "OFF" },
		];
	}
	const shown = /^SHOW CREATE TABLE (\S+)$/.exec(sql);
	if (shown) return [{ Table: shown[1], "Create Table": `CREATE TABLE \`${shown[1]}\` () ENGINE=InnoDB` }];
	const roles = mysqlStoreRoles(values);
	if (
		sql.startsWith("SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine FROM information_schema.TABLES ")
	) {
		return roles.map(([name]) => ({ name, type: "BASE TABLE", engine: "InnoDB" }));
	}
	if (sql.startsWith("SELECT TABLE_NAME AS tbl, COLUMN_NAME AS name, DATA_TYPE AS type, ")) {
		return roles.flatMap(([tbl, role]) =>
			Object.entries(MYSQL_STORE_COLUMNS[role] ?? {}).map(([name, type]) => {
				const binary = type === "bigint" || type === "longblob";
				return {
					tbl,
					name,
					type,
					dflt: null,
					coll: binary ? null : "utf8mb4_bin",
					cs: binary ? null : "utf8mb4",
					gen: "",
				};
			}),
		);
	}
	if (sql.startsWith("SELECT TABLE_NAME AS tbl, INDEX_NAME AS name, SEQ_IN_INDEX AS seq, ")) {
		return roles.flatMap(([tbl, role]) =>
			(MYSQL_STORE_KEYS[role] ?? []).map((col, index) => ({
				tbl,
				name: "PRIMARY",
				seq: index + 1,
				col,
				sub_part: null,
			})),
		);
	}
	if (sql.startsWith("SELECT CONSTRAINT_SCHEMA AS db, CONSTRAINT_NAME AS name, ")) return [];
	if (sql.startsWith("SELECT EVENT_OBJECT_TABLE AS tbl, TRIGGER_NAME AS name FROM information_schema.TRIGGERS ")) {
		return [];
	}
	if (sql.startsWith("SELECT NULL AS db, DATABASE() AS cur_db FROM information_schema.USER_PRIVILEGES ")) {
		return [{ db: null, cur_db: "omp_test" }];
	}
	if (sql.startsWith("SELECT TABLE_NAME AS tbl, TABLE_SCHEMA AS db, DATABASE() AS cur_db FROM information_schema.")) {
		return roles.map(([tbl]) => ({ tbl, db: "omp_test", cur_db: "omp_test" }));
	}
	if (sql.startsWith("SELECT INDEX_NAME AS name, TABLE_NAME AS tbl FROM information_schema.STATISTICS ")) {
		return [{ name: `${String(values[0])}_sid`, tbl: String(values[0]) }];
	}
	return undefined;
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
