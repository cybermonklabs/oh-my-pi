/**
 * Fixtures for the SQL session claim tests: a throwaway database (a SQLite
 * file always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name one, the MySQL one MySQL 8 or MariaDB), a
 * TCP proxy that can freeze or delay a store's connection, and another
 * omp-like process (`sql-session-lease-process.ts`) that holds or resumes a
 * session through its own store. Every database fixture makes its own
 * session and lease tables and drops them, and every store gets its own
 * client, so two stores are two lease holders, as two processes are. A login
 * a MySQL-family test makes is made for the host the server sees for its
 * client (`USER()`), not `'%'`: the anonymous accounts that MariaDB's
 * `mariadb-install-db` makes (`''@'localhost'`, `''@'<host>'`) outrank a
 * `'user'@'%'` login for a client on 127.0.0.1, which then fails with
 * "Access denied".
 */
import * as path from "node:path";
import { SESSION_SQL_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
	type SqlSessionStorageOptions,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { SQL, type Socket, type SocketHandler, type TCPSocketListener } from "bun";
import {
	dropSessionStoreTables,
	type MySqlTestIsolation,
	mysqlTestClient,
	openTestSqlClient,
	openTestStoreClient,
	type TestStoreClient,
} from "../helpers/sql-session-storage";

type SqlClient = InstanceType<typeof SQL>;

export const LEASE_BACKENDS: ReadonlyArray<{ adapter: SqlSessionStorageAdapter; url: string | undefined }> = [
	{ adapter: "sqlite", url: "sqlite" },
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

/** A MySQL 5.7 server, on which a store that claims sessions refuses to start. */
export const MYSQL57_URL = process.env.OMP_TEST_SQL_MYSQL57_URL;

/**
 * A MySQL-family server started with `innodb_rollback_on_timeout=ON`, on which
 * a lock wait timeout (error 1205) rolls back the whole transaction, not only
 * the statement that waited.
 */
export const MYSQL_ROT_URL = process.env.OMP_TEST_SQL_MYSQL_ROT_URL;

/**
 * Whether the run's PostgreSQL test URLs (`OMP_TEST_SQL_POSTGRES_URL`,
 * `OMP_TEST_POSTGRES_DSN`) reach the server through a transaction-mode
 * pooler, as a run declares with `OMP_TEST_SQL_POSTGRES_POOLER=transaction`.
 * Such a pooler gives each transaction whichever server connection is free,
 * resets none of them between clients, and passes on none of a client's
 * start parameters. So a test whose premise is one server connection's own
 * state cannot hold there: a start parameter, a session-level `SET` that the
 * test's later transactions must meet, or the client's own server
 * connections. That `SET` would also stay on a connection that
 * another test then gets. Each such test runs on a direct connection only,
 * and skips under this declaration, with a comment that says why. Any other
 * value fails the run, so a misspelt declaration cannot run those tests
 * through a pooler.
 */
export const POSTGRES_TRANSACTION_POOLER = transactionPooler(process.env.OMP_TEST_SQL_POSTGRES_POOLER);

function transactionPooler(value: string | undefined): boolean {
	if (value === undefined || value === "") return false;
	if (value === "transaction") return true;
	throw new Error(`OMP_TEST_SQL_POSTGRES_POOLER must be "transaction" or unset (got ${JSON.stringify(value)})`);
}

/** Which server a fixture's database runs on: the MySQL adapter serves MySQL and MariaDB. */
export type LeaseServer = SqlSessionStorageAdapter | "mariadb";

/** The backends whose claim is a lease row with a heartbeat. */
export const ROW_LEASE_BACKENDS = LEASE_BACKENDS.filter(backend => backend.adapter !== "sqlite");

/**
 * Lease timings under which no heartbeat runs during a test: a lease row the
 * test changes or ages stays as the test left it.
 */
export const STILL = { expiryMs: 600_000, heartbeatMs: 300_000 };

/** Milliseconds since the epoch on the database clock, as the store writes lease times. */
export const DB_NOW: Record<SqlSessionStorageAdapter, string> = {
	postgres: "(extract(epoch from clock_timestamp()) * 1000)::bigint",
	mysql: "CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS SIGNED)",
	sqlite: "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)",
};

let sequence = 0;

/** The SQL clients these fixtures opened and have not ended yet. */
const liveClients = new Set<TestStoreClient>();

/**
 * How many SQL clients these fixtures opened and have not ended yet. A setup that fails part way, and every fixture's
 * disposal, brings it back to where it was.
 */
export function liveLeaseClients(): number {
	return liveClients.size;
}

/** An inspection client whose lifetime the fixture tracks. */
function leaseClient(dsn: string, durable = false): SqlClient {
	const client = openTestSqlClient(dsn, { durable });
	liveClients.add(client);
	return client;
}

async function endLeaseClient(client: TestStoreClient): Promise<void> {
	await client.end();
	liveClients.delete(client);
}

export interface LeaseRow {
	holder: string;
	host: string;
	pid: number;
	/** Milliseconds since the row's last heartbeat, on the database clock. */
	ageMs: number;
}

export interface LeaseDb extends AsyncDisposable {
	[Symbol.asyncDispose](): Promise<void>;
	readonly adapter: SqlSessionStorageAdapter;
	/** The server behind `adapter`, read from the database (`SELECT VERSION()` on MySQL). */
	readonly server: LeaseServer;
	/** The connection URL every store of this fixture opens. */
	readonly dsn: string;
	readonly table: string;
	readonly leaseTable: string;
	readonly dir: TempDir;
	/** Whether its clients keep SQLite's default (FULL), as `openLeaseDb`'s `durable` asked; a process config passes it on. */
	readonly durable: boolean;
	readonly isolation: MySqlTestIsolation | undefined;
	/**
	 * A new store on its own client. `dsn` overrides the URL (a proxy's);
	 * `wrap` wraps the client the store sends its statements through;
	 * `leaseTable` names the fixture's lease table another way (its spelling);
	 * `poolMax` caps how many connections the store's client may open
	 * (the deployed {@link SESSION_SQL_POOL_MAX} otherwise). A store loads no row when it opens; the
	 * store this gives has loaded every row (`refresh()`), as the cases read
	 * and write paths synchronously, unless `load` is false.
	 */
	open(
		options?: Partial<
			Pick<SqlSessionStorageOptions, "claims" | "lease" | "createTable" | "leaseTable" | "maxBlobBytes">
		> & {
			dsn?: string;
			wrap?: (client: SqlSessionStorageClient) => SqlSessionStorageClient;
			load?: boolean;
			/**
			 * How many connections the store's client may open. Defaults to the deployed
			 * {@link SESSION_SQL_POOL_MAX}, not Bun's default pool: a lease case run on a wider pool cannot see a
			 * defect that only appears at the cap, such as a heartbeat's wait queueing behind the deployed two
			 * connections (INFRA-9191). A case whose subject is not the store's own pool, and whose harness holds a
			 * connection of that pool for its own purpose (a gated append, a recording proxy), widens it and says
			 * why; such a case is not evidence about behaviour at the deployed width.
			 */
			poolMax?: number;
		},
	): Promise<SqlSessionStorage>;
	/**
	 * Run `query` on the fixture's own client (the `adminUrl` login, when given); `@1`, `@2` … are the dialect's
	 * placeholders.
	 */
	sql(query: string, values?: unknown[]): Promise<Array<Record<string, unknown>>>;
	/** The stored content of `file` (row and parts), its `byte_len` and its title, or `undefined` when it has no row. */
	row(file: string): Promise<{ content: string; byteLen: number; title: string | null } | undefined>;
	/** Every session path the table holds, in order. */
	paths(): Promise<string[]>;
	/** The lease rows of `sessionId`. */
	leases(sessionId: string): Promise<LeaseRow[]>;
	/** Move `sessionId`'s heartbeat back by `ms` on the database clock. */
	ageLease(sessionId: string, ms: number): Promise<void>;
	/**
	 * Lock `sessionId`'s lease row `FOR UPDATE` in a transaction of another
	 * connection, held until the returned function runs, as a slow or stuck
	 * client would. With `withinMs` the row lock is tried, not waited for
	 * (`NOWAIT`), and the setup is bounded: a row locked elsewhere fails it at
	 * once, and a setup with no answer within `withinMs` fails at that bound.
	 * A failed setup closes its client at once. `NOWAIT` covers the row lock
	 * only: a statement that waits for a table lock can stay on the server
	 * after the close.
	 */
	lockLeaseRow(sessionId: string, withinMs?: number): Promise<() => Promise<void>>;
	/** Drop the fixture's tables and close its clients; narrows AsyncDisposable's PromiseLike to Promise. */
	[Symbol.asyncDispose](): Promise<void>;
	/**
	 * A dead client's autocommit heartbeat may still run on the server; aging must wait until its connections end.
	 * This matches proxy ports only over a direct TCP route, without a pooler or address translation.
	 */
	connectedPorts(ports: readonly number[]): Promise<number[]>;
}

/**
 * A throwaway database for `adapter` (a SQLite file in a new directory, `url` elsewhere).
 * `durable` keeps SQLite's default (FULL) for tests of recovery across process exit.
 */
export async function openLeaseDb(
	adapter: SqlSessionStorageAdapter,
	url: string,
	{
		durable = false,
		isolation,
		adminUrl,
	}: {
		durable?: boolean;
		isolation?: MySqlTestIsolation;
		/**
		 * A login of the same database that `sql` runs as, in place of `url`'s: the admin URL
		 * (`OMP_TEST_SQL_POSTGRES_ADMIN_URL`) for a case whose own statements make a role, which the store's login may
		 * not make. The stores still open on `url`.
		 */
		adminUrl?: string;
	} = {},
): Promise<LeaseDb> {
	await using acquired = new AsyncDisposableStack();
	const dir = acquired.adopt(TempDir.createSync(`@omp-sql-lease-${adapter}-`), created => created.remove());
	const dsn = adapter === "sqlite" ? `sqlite://${dir.join("sessions.db")}` : url;
	const table = `sl_${process.pid}_${Date.now().toString(36)}_${sequence++}`;
	const leaseTable = `${table}_leases`;
	const admin = leaseClient(adminUrl ?? dsn, durable);
	acquired.defer(() => endLeaseClient(admin));
	// Another process may hold the SQLite write lock for a moment.
	if (adapter === "sqlite") await admin.unsafe("PRAGMA busy_timeout = 5000");
	const stores: Array<{ storage: SqlSessionStorage; client: TestStoreClient }> = [];
	const [version] =
		adapter === "mysql" ? ((await admin.unsafe("SELECT VERSION() AS version")) as Array<{ version: string }>) : [];
	const server: LeaseServer = /mariadb/i.test(version?.version ?? "") ? "mariadb" : adapter;
	const placeholder = (index: number): string => (adapter === "postgres" ? `$${index}` : "?");
	const sql = async (query: string, values: unknown[] = []): Promise<Array<Record<string, unknown>>> =>
		(await admin.unsafe(
			query.replace(/@(\d+)/g, (_match, index: string) => placeholder(Number(index))),
			values,
		)) as Array<Record<string, unknown>>;
	const resources = acquired.move();
	return {
		adapter,
		server,
		dsn,
		table,
		leaseTable,
		dir,
		durable,
		isolation,
		sql,
		async open(options = {}) {
			const { dsn: storeDsn, wrap, load, poolMax, ...storeOptions } = options;
			const client = openTestStoreClient(storeDsn ?? dsn, { durable, max: poolMax ?? SESSION_SQL_POOL_MAX });
			liveClients.add(client);
			let storage: SqlSessionStorage;
			try {
				const configured = mysqlTestClient(client, isolation);
				storage = await SqlSessionStorage.create({
					client: wrap ? wrap(configured) : configured,
					table,
					leaseTable,
					claims: true,
					...storeOptions,
				});
			} catch (error) {
				await endLeaseClient(client);
				throw error;
			}
			stores.push({ storage, client });
			if (load !== false) await storage.refresh();
			return storage;
		},
		async row(file) {
			const [row] = await sql(`SELECT content, byte_len, title FROM ${table} WHERE path = @1`, [file]);
			if (!row) return undefined;
			const parts = await sql(`SELECT content FROM ${table}_parts WHERE path = @1 ORDER BY start_offset`, [file]);
			return {
				content: String(row.content) + parts.map(part => String(part.content)).join(""),
				byteLen: Number(row.byte_len),
				title: row.title === null || row.title === undefined ? null : String(row.title),
			};
		},
		async paths() {
			return (await sql(`SELECT path FROM ${table} ORDER BY path`)).map(row => String(row.path));
		},
		async leases(sessionId) {
			const rows = await sql(
				`SELECT holder, host, pid, ${DB_NOW[adapter]} - heartbeat_at AS age FROM ${leaseTable} WHERE session_id = @1`,
				[sessionId],
			);
			return rows.map(row => ({
				holder: String(row.holder),
				host: String(row.host),
				pid: Number(row.pid),
				ageMs: Number(row.age),
			}));
		},
		async ageLease(sessionId, ms) {
			await sql(`UPDATE ${leaseTable} SET heartbeat_at = heartbeat_at - @1 WHERE session_id = @2`, [ms, sessionId]);
		},
		async connectedPorts(ports) {
			if (adapter === "sqlite") throw new Error("a SQLite database has no server connections");
			if (ports.length === 0) return [];
			const query =
				adapter === "postgres"
					? "SELECT client_port AS port FROM pg_catalog.pg_stat_activity WHERE client_port IS NOT NULL"
					: "SELECT SUBSTRING_INDEX(HOST, ':', -1) AS port FROM information_schema.PROCESSLIST";
			const listed = new Set((await sql(query)).map(row => Number(row.port)));
			return ports.filter(port => listed.has(port));
		},
		async lockLeaseRow(sessionId, withinMs) {
			const locker = leaseClient(dsn, durable);
			const locked = Promise.withResolvers<void>();
			const unlock = Promise.withResolvers<void>();
			const held = mysqlTestClient(locker, isolation).transaction(async transaction => {
				await transaction.unsafe(
					`SELECT holder FROM ${leaseTable} WHERE session_id = ${placeholder(1)} FOR UPDATE${withinMs === undefined ? "" : " NOWAIT"}`,
					[sessionId],
				);
				locked.resolve();
				await unlock.promise;
			});
			held.catch((err: unknown) => locked.reject(err));
			if (withinMs === undefined) {
				try {
					await locked.promise;
				} catch (error) {
					await endLeaseClient(locker);
					throw error;
				}
			} else {
				try {
					await withTimeout(
						locked.promise,
						withinMs,
						`the lease row of ${sessionId} was not locked within ${withinMs} ms`,
					);
				} catch (error) {
					unlock.resolve();
					await locker.close({ timeout: 0 });
					liveClients.delete(locker);
					throw error;
				}
			}
			return async () => {
				unlock.resolve();
				try {
					await held;
				} finally {
					await endLeaseClient(locker);
				}
			};
		},
		async [Symbol.asyncDispose]() {
			await using cleanup = new AsyncDisposableStack();
			// Disposed last: the admin connection and the fixture's directory.
			cleanup.defer(() => resources.disposeAsync());
			cleanup.defer(() => dropSessionStoreTables(admin, table, leaseTable));
			for (const { storage, client } of stores) {
				cleanup.defer(async () => {
					try {
						await storage.releaseHeldClaims?.();
						await storage.drain().catch(() => undefined);
					} finally {
						await endLeaseClient(client);
					}
				});
			}
		},
	};
}

/** Whether a statement of another connection on `table`'s blob rows waits for a row lock now, by the server. */
export async function blobLockWaiting(db: LeaseDb): Promise<boolean> {
	const like = `%${db.table}_blobs%`;
	const rows =
		db.adapter === "postgres"
			? await db.sql(
					"SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE @1 AND pid <> pg_backend_pid()",
					[like],
				)
			: await db.sql(
					"SELECT trx_mysql_thread_id FROM information_schema.innodb_trx WHERE trx_state = 'LOCK WAIT' AND trx_query LIKE @1",
					[like],
				);
	return rows.length > 0;
}

/** A current-version transcript of session `id`: its header and one user turn. */
export function transcript(id: string, text: string, cwd = "/project"): string {
	const timestamp = "2026-11-17T00:00:00.000Z";
	return `${[
		{ type: "session", version: 3, id, timestamp, cwd },
		{ type: "message", id: "m1", parentId: null, timestamp, message: { role: "user", content: text, timestamp: 1 } },
	]
		.map(entry => JSON.stringify(entry))
		.join("\n")}\n`;
}

/** A user message, as `SessionManager.appendMessage` takes it. */
export function userTurn(content: string) {
	return { role: "user" as const, content, timestamp: Date.now() };
}

/** As an older build, which claims nothing, does: append the user turn `text`, with id `id`, to the session at `file`. */
export async function appendAsOlderBuild(db: LeaseDb, file: string, id: string, text: string): Promise<void> {
	const older = await db.open({ claims: false });
	const writer = older.openWriter(file);
	await writer.append(
		`${JSON.stringify({ type: "message", id, parentId: null, timestamp: "2026-11-17T00:00:09.000Z", message: userTurn(text) })}\n`,
	);
	await writer.close();
	await older.drain();
}

/**
 * A database of its own on the server `url` names, under the CLI's default table names, the DSN that reaches it and
 * a client on it, for tests that run the CLI against it.
 */
export async function cliDatabase(
	adapter: SqlSessionStorageAdapter,
	url: string,
): Promise<AsyncDisposable & { dsn: string; sql: SqlClient }> {
	// Each resource's release is registered as it is taken, so a setup that fails part way gives back what it took,
	// and a disposal whose drop fails still ends both clients.
	await using setup = new AsyncDisposableStack();
	const name = `omp_cli_${process.pid}_${Date.now().toString(36)}_${sequence++}`;
	const admin = leaseClient(url);
	setup.defer(() => endLeaseClient(admin));
	await admin.unsafe(`CREATE DATABASE ${name}`);
	setup.defer(async () => {
		await admin.unsafe(`DROP DATABASE IF EXISTS ${name}${adapter === "postgres" ? " WITH (FORCE)" : ""}`);
	});
	const dsn = new URL(url);
	dsn.pathname = `/${name}`;
	const sql = leaseClient(dsn.toString());
	setup.defer(() => endLeaseClient(sql));
	const owned = setup.move();
	return {
		dsn: dsn.toString(),
		sql,
		async [Symbol.asyncDispose]() {
			await owned.disposeAsync();
		},
	};
}

/**
 * A stored session `id` for a CLI run in `dir`, written through `dsn`: the CLI's home, whose default model is a
 * loopback that fails any request (none at all with `model: false`), the session directory, the session's file,
 * and a DSN file naming `dsn`. With `agentMesh: false` the home turns cross-instance messaging off
 * (`task.crossInstance`): the CLI then never joins the agent mesh, which would start the per-user daemon.
 */
export async function cliSession(
	dir: TempDir,
	dsn: string,
	id: string,
	options: { model?: boolean; agentMesh?: boolean } = {},
) {
	const cwd = dir.path();
	const home = dir.join("home");
	const sessionDir = dir.join("sessions");
	const file = path.join(sessionDir, `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	const agentDir = path.join(home, ".omp", "agent");
	if (options.model !== false) {
		await Bun.write(
			path.join(agentDir, "models.yml"),
			JSON.stringify({
				providers: {
					loopback: {
						baseUrl: "http://127.0.0.1:9/v1",
						api: "openai-completions",
						auth: "none",
						models: [
							{
								id: "default-model",
								name: "Default Model",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 131072,
								maxTokens: 1024,
							},
						],
					},
				},
			}),
		);
	}
	const config: Record<string, unknown> =
		options.model === false
			? { retry: { enabled: false } }
			: { modelRoles: { default: "loopback/default-model" }, retry: { enabled: false } };
	if (options.agentMesh === false) config.task = { crossInstance: false };
	await Bun.write(path.join(agentDir, "config.yml"), JSON.stringify(config));
	const dsnFile = dir.join("dsn");
	await Bun.write(dsnFile, `${dsn}\n`);
	{
		// The client ends whether or not the write lands; a failed end never hides the write's own error.
		await using writing = new AsyncDisposableStack();
		const client = openTestStoreClient(dsn);
		liveClients.add(client);
		writing.defer(() => endLeaseClient(client));
		const store = await SqlSessionStorage.create({ client, claims: false });
		await store.writeText(file, transcript(id, "before", cwd));
		await store.drain();
	}
	return { cwd, home, sessionDir, file, dsnFile };
}

/** The error `promise` rejects with; fails when it resolves. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("expected a rejection");
		},
		(err: unknown) => err,
	);
}

/**
 * Wait until `check` holds, polling every `pollMs`; fails after `ms`, naming
 * `what` when given.
 */
export async function until(
	check: () => Promise<boolean> | boolean,
	ms = 10_000,
	{ what, pollMs = 25 }: { what?: string; pollMs?: number } = {},
): Promise<void> {
	const deadline = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > deadline) {
			throw new Error(
				what === undefined
					? `the condition did not hold within ${ms} ms`
					: `timed out after ${ms} ms waiting for ${what}`,
			);
		}
		await Bun.sleep(pollMs);
	}
}

/**
 * The `reserve` of a wrapper of `client`: each call reserves one real
 * connection of `client` and hands the store that connection with its
 * `unsafe` wrapped by `wrap`, as the wrapper wraps a transaction's, so a
 * wrapper keeps what it records or injects on PostgreSQL, where the store
 * sends every statement on a reserved connection, and on MySQL, where a
 * chunked read's snapshot transaction runs on one (see
 * `SqlSessionStorageClient.reserve`). `wrap` runs once per reserved
 * connection. Empty when `client` has no `reserve`; on MySQL the store then
 * runs that transaction through the wrapper's `transaction()`.
 */
export function reserveWrapped(
	client: SqlSessionStorageClient,
	wrap: (connection: SqlSessionStorageTransaction) => SqlSessionStorageTransaction,
): Pick<SqlSessionStorageClient, "reserve"> {
	const reserve = client.reserve?.bind(client);
	if (!reserve) return {};
	return {
		async reserve() {
			const connection = await reserve();
			return {
				unsafe: wrap(connection).unsafe,
				release: () => connection.release(),
				close: () => connection.close(),
			};
		},
	};
}

/** A client from {@link gatedClient} and the gate that holds its transactions open. */
export interface GatedClient {
	readonly client: SqlSessionStorageClient;
	/** Hold the next transaction that runs a matching statement right after it. */
	close(): void;
	/** Resolves once a transaction waits at the closed gate. */
	paused(): Promise<void>;
	/** Let the waiting transaction go on. */
	open(): void;
}

/**
 * `client`, whose transactions (on PostgreSQL, its reserved connections)
 * pause right after (or, with `when: "before"`, right before) the statement
 * `pause` matches, until the test opens the gate: so a write transaction
 * stays open with the test choosing how long. With `bound`, only a statement
 * with that value bound pauses.
 */
export function gatedClient(
	client: SqlSessionStorageClient,
	pause: RegExp,
	when: "before" | "after" = "after",
	bound?: string,
): GatedClient {
	let gate: PromiseWithResolvers<void> | undefined;
	let reached = Promise.withResolvers<void>();
	const hold = async (query: string, values: readonly unknown[] | undefined): Promise<void> => {
		if (!gate || !pause.test(query) || (bound !== undefined && !values?.includes(bound))) return;
		reached.resolve();
		await gate.promise;
	};
	const gated = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (when === "before") await hold(query, values);
			const result = await executor.unsafe(query, values);
			if (when === "after") await hold(query, values);
			return result;
		},
	});
	const wrapped: SqlSessionStorageClient = {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(gated(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, gated),
	};
	return {
		client: wrapped,
		close() {
			gate = Promise.withResolvers<void>();
			reached = Promise.withResolvers<void>();
		},
		paused: () => reached.promise,
		open() {
			gate?.resolve();
			gate = undefined;
		},
	};
}

type Upstream = { unix: string } | { hostname: string; port: number };

interface ProxySide {
	socket: Socket<ProxyPair> | undefined;
	/** Bytes not yet written to `socket`, in order: queued while frozen, delayed, or refused by back-pressure. */
	pending: Uint8Array[];
}

interface ProxyPair {
	toUpstream: ProxySide;
	toClient: ProxySide;
	/** Responses held back by {@link TcpProxy.delayResponses}, each with the time it may go. */
	delayed: Array<{ at: number; data: Uint8Array }>;
	timer: Timer | undefined;
	/** The parser of what this connection's client sends, while the proxy records (see {@link TcpProxy.recordPostgres}). */
	wire: PostgresFrontendParser | undefined;
	/** A late upstream connection must close even if its client already ended. */
	clientClosed: boolean;
}

/** One statement a PostgreSQL client ran through a recording {@link TcpProxy}, as the wire carried it. */
export interface WireStatement {
	/** The connection it ran on, numbered from 1 in the order the proxy accepted them. */
	readonly connection: number;
	/** `query`: a simple-protocol Query; `execute`: an Execute of a statement the client parsed (prepared) earlier. */
	readonly protocol: "query" | "execute";
	readonly sql: string;
}

/** What a recording {@link TcpProxy} saw: every statement, and each connection's startup parameters. */
export interface WireRecord {
	readonly statements: WireStatement[];
	readonly startups: Array<Record<string, string>>;
}

/** The PostgreSQL protocol 3.0 version code, and the SSL and GSS encryption request codes a client may send first. */
const PG_PROTOCOL_3 = 196608;
const PG_ENCRYPTION_REQUESTS = new Set([80877103, 80877104]);

/**
 * Reads the frontend half of one PostgreSQL connection: the startup message
 * (after any SSL or GSS request), then typed messages. A simple Query is a
 * statement; a Parse names a statement's text, a Bind ties a portal to it,
 * and an Execute of that portal runs it.
 */
class PostgresFrontendParser {
	#buffer = new Uint8Array(0);
	#starting = true;
	readonly #parsed = new Map<string, string>();
	readonly #portals = new Map<string, string>();

	constructor(
		readonly connection: number,
		readonly record: WireRecord,
	) {}

	feed(bytes: Uint8Array): void {
		const joined = new Uint8Array(this.#buffer.byteLength + bytes.byteLength);
		joined.set(this.#buffer);
		joined.set(bytes, this.#buffer.byteLength);
		this.#buffer = joined;
		for (;;) {
			const buffer = this.#buffer;
			const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
			if (this.#starting) {
				if (buffer.byteLength < 8) return;
				const length = view.getInt32(0);
				if (buffer.byteLength < length) return;
				const code = view.getInt32(4);
				if (!PG_ENCRYPTION_REQUESTS.has(code)) {
					this.#starting = false;
					if (code === PG_PROTOCOL_3) this.record.startups.push(startupParameters(buffer.subarray(8, length)));
				}
				this.#buffer = buffer.subarray(length);
				continue;
			}
			if (buffer.byteLength < 5) return;
			const length = view.getInt32(1);
			if (buffer.byteLength < 1 + length) return;
			this.#message(String.fromCharCode(buffer[0] as number), buffer.subarray(5, 1 + length));
			this.#buffer = buffer.subarray(1 + length);
		}
	}

	#message(type: string, body: Uint8Array): void {
		const [first, afterFirst] = cString(body, 0);
		if (type === "Q") this.record.statements.push({ connection: this.connection, protocol: "query", sql: first });
		else if (type === "P") this.#parsed.set(first, cString(body, afterFirst)[0]);
		else if (type === "B") this.#portals.set(first, cString(body, afterFirst)[0]);
		else if (type === "E") {
			const sql = this.#parsed.get(this.#portals.get(first) ?? "") ?? "";
			this.record.statements.push({ connection: this.connection, protocol: "execute", sql });
		}
	}
}

/** The NUL-terminated string at `start` of `bytes`, and the offset just past its NUL. */
function cString(bytes: Uint8Array, start: number): [string, number] {
	let end = bytes.indexOf(0, start);
	if (end === -1) end = bytes.byteLength;
	return [new TextDecoder().decode(bytes.subarray(start, end)), end + 1];
}

/** A startup message's parameters: name and value pairs, each NUL-terminated, ending at an empty name. */
function startupParameters(bytes: Uint8Array): Record<string, string> {
	const parameters: Record<string, string> = {};
	let offset = 0;
	for (;;) {
		const [name, afterName] = cString(bytes, offset);
		if (name === "") return parameters;
		const [value, afterValue] = cString(bytes, afterName);
		parameters[name] = value;
		offset = afterValue;
	}
}

/**
 * A TCP proxy in front of a database, so a store's connection can be frozen
 * (nothing passes either way), its responses delayed while requests pass, or
 * the database taken away and given back ({@link TcpProxy.cut}), and what
 * PostgreSQL clients send through it recorded.
 */
export class TcpProxy {
	#server: TCPSocketListener<ProxyPair>;
	/** The port the proxy listens on, kept through a {@link cut}. */
	readonly #port: number;
	/** False from {@link cut} to {@link restore}, and after {@link stop}: nothing listens on {@link #port}. */
	#listening = true;
	readonly #upstream: Upstream;
	readonly #pairs = new Set<ProxyPair>();
	#frozen = false;
	#delayMs = 0;
	#record: WireRecord | undefined;
	#connections = 0;
	readonly #upstreamPorts: number[] = [];

	private constructor(upstream: Upstream) {
		this.#upstream = upstream;
		this.#server = this.#listen(0);
		this.#port = this.#server.port;
	}

	#listen(port: number): TCPSocketListener<ProxyPair> {
		const upstream = this.#upstream;
		return Bun.listen<ProxyPair>({
			hostname: "127.0.0.1",
			port,
			socket: {
				open: client => {
					const pair: ProxyPair = {
						toUpstream: { socket: undefined, pending: [] },
						toClient: { socket: client, pending: [] },
						delayed: [],
						timer: undefined,
						wire: this.#record ? new PostgresFrontendParser(++this.#connections, this.#record) : undefined,
						clientClosed: false,
					};
					client.data = pair;
					this.#pairs.add(pair);
					const handler: SocketHandler<ProxyPair> = {
						data: (_socket, data) => this.#fromUpstream(pair, new Uint8Array(data)),
						drain: socket => this.#flush(pair.toUpstream, socket),
						close: () => {
							pair.toClient.socket?.end();
						},
						error: () => {
							pair.toClient.socket?.end();
						},
					};
					const connecting =
						"unix" in upstream
							? Bun.connect<ProxyPair>({ unix: upstream.unix, data: pair, socket: handler })
							: Bun.connect<ProxyPair>({
									hostname: upstream.hostname,
									port: upstream.port,
									data: pair,
									socket: handler,
								});
					void connecting.then(
						socket => {
							pair.toUpstream.socket = socket;
							this.#upstreamPorts.push(socket.localPort);
							if (!this.#frozen) this.#flush(pair.toUpstream);
							if (pair.clientClosed) socket.end();
						},
						() => client.end(),
					);
				},
				data: (client, data) => {
					const side = client.data.toUpstream;
					client.data.wire?.feed(new Uint8Array(data));
					side.pending.push(new Uint8Array(data));
					if (!this.#frozen) this.#flush(side);
				},
				drain: client => this.#flush(client.data.toClient, client),
				close: client => {
					client.data.clientClosed = true;
					client.data.toUpstream.socket?.end();
					this.#pairs.delete(client.data);
				},
				error: client => {
					client.data.toUpstream.socket?.end();
				},
			},
		});
	}

	static start(upstream: Upstream): TcpProxy {
		return new TcpProxy(upstream);
	}

	/** A proxy in front of the database `url` names (a PostgreSQL URL may name a Unix socket with `?host=`). */
	static for(url: string): TcpProxy {
		const parsed = new URL(url);
		const socketDir = parsed.searchParams.get("host");
		if (socketDir?.startsWith("/")) {
			return TcpProxy.start({ unix: path.join(socketDir, `.s.PGSQL.${parsed.port || "5432"}`) });
		}
		return TcpProxy.start({ hostname: parsed.hostname, port: Number(parsed.port) });
	}

	/**
	 * Over direct TCP these local ports identify the client's connections in the server's connection list.
	 * Unix sockets, poolers and address translation do not preserve that identity.
	 */
	upstreamPorts(): number[] {
		return [...this.#upstreamPorts];
	}

	/** `url` with its host and port replaced by this proxy's. */
	urlFor(url: string): string {
		const parsed = new URL(url);
		parsed.searchParams.delete("host");
		const directTls = parsed.searchParams.get("sslnegotiation") === "direct";
		parsed.hostname = directTls ? "localhost" : "127.0.0.1";
		parsed.port = String(this.#port);
		return parsed.toString();
	}

	/**
	 * `url` through this proxy without TLS, for a connection whose statements
	 * {@link recordPostgres} must read: the recorder parses the bytes the client
	 * sends, which TLS hides, whether it starts with a ClientHello
	 * (`sslnegotiation=direct`) or with an SSLRequest the server accepts. The
	 * URL's TLS parameters are dropped and `sslmode=disable` set, so the server
	 * must accept the URL's login without TLS from this host.
	 */
	clearUrlFor(url: string): string {
		const parsed = new URL(this.urlFor(url));
		for (const key of ["sslmode", "sslnegotiation", "sslrootcert", "sslcert", "sslkey"]) {
			parsed.searchParams.delete(key);
		}
		parsed.searchParams.set("sslmode", "disable");
		parsed.hostname = "127.0.0.1";
		return parsed.toString();
	}

	/**
	 * Record what every PostgreSQL connection opened through this proxy from
	 * now on sends: its startup parameters, and each statement it runs, in the
	 * order it sends them.
	 */
	recordPostgres(): WireRecord {
		this.#record = { statements: [], startups: [] };
		return this.#record;
	}

	/** Stop passing bytes either way; they queue until {@link thaw}. */
	freeze(): void {
		this.#frozen = true;
	}

	/** Bytes the clients sent that wait to reach the database: what a frozen connection was asked to carry. */
	queuedToUpstreamBytes(): number {
		let bytes = 0;
		for (const pair of this.#pairs) for (const chunk of pair.toUpstream.pending) bytes += chunk.byteLength;
		return bytes;
	}

	thaw(): void {
		this.#frozen = false;
		for (const pair of this.#pairs) {
			this.#flush(pair.toUpstream);
			this.#releaseDelayed(pair);
		}
	}

	/** Hold every response back by `ms` (0 stops delaying); requests still pass at once. */
	delayResponses(ms: number): void {
		this.#delayMs = ms;
		for (const pair of this.#pairs) this.#releaseDelayed(pair);
	}

	/**
	 * Take the database away, as a server that goes down does: every connection through this proxy ends, the bytes a
	 * frozen one queued never reach the database, and nothing listens on the proxy's port, so a new connection is
	 * refused, until {@link restore}.
	 */
	cut(): void {
		this.#endPairs();
		if (this.#listening) this.#server.stop(true);
		this.#listening = false;
		this.#frozen = false;
	}

	/** Listen again on the port {@link cut} closed: connections through the proxy reach the database again. */
	restore(): void {
		if (this.#listening) return;
		this.#server = this.#listen(this.#port);
		this.#listening = true;
	}

	stop(): void {
		this.#endPairs();
		if (this.#listening) this.#server.stop(true);
		this.#listening = false;
	}

	#endPairs(): void {
		for (const pair of this.#pairs) {
			clearTimeout(pair.timer);
			pair.toClient.socket?.end();
			pair.toUpstream.socket?.end();
		}
		this.#pairs.clear();
	}

	#fromUpstream(pair: ProxyPair, data: Uint8Array): void {
		pair.delayed.push({ at: Date.now() + this.#delayMs, data });
		this.#releaseDelayed(pair);
	}

	/** Move every delayed response whose time has come to the client, in order, and wait for the next. */
	#releaseDelayed(pair: ProxyPair): void {
		clearTimeout(pair.timer);
		pair.timer = undefined;
		if (this.#frozen) return;
		const now = Date.now();
		// A lowered delay lets a held response go no later than a new one would.
		const cap = now + this.#delayMs;
		while (pair.delayed.length > 0) {
			const next = pair.delayed[0];
			if (next && Math.min(next.at, cap) > now) break;
			pair.toClient.pending.push((pair.delayed.shift() as { data: Uint8Array }).data);
		}
		this.#flush(pair.toClient);
		const next = pair.delayed[0];
		if (next) pair.timer = setTimeout(() => this.#releaseDelayed(pair), Math.max(1, Math.min(next.at, cap) - now));
	}

	#flush(side: ProxySide, socket = side.socket): void {
		if (!socket || this.#frozen) return;
		while (side.pending.length > 0) {
			const chunk = side.pending[0] as Uint8Array;
			const written = socket.write(chunk);
			if (written < chunk.byteLength) {
				side.pending[0] = chunk.subarray(Math.max(0, written));
				return;
			}
			side.pending.shift();
		}
	}
}

/** A hang guard, not a correctness deadline, for rows awaiting a lease, heartbeat, claim or process. */
export const ROW_GUARD_MS = 1_125_000;

/** Expiry and self-fence outlast the row even when the holder's heartbeat is delayed. */
export const HELD_LEASE = { expiryMs: ROW_GUARD_MS * 3, heartbeatMs: ROW_GUARD_MS };

const PROCESS_SCRIPT = path.join(import.meta.dir, "sql-session-lease-process.ts");

/** The configuration a {@link LeaseProcess} opens its store with. */
export interface LeaseProcessConfig {
	dsn: string;
	table: string;
	leaseTable: string;
	lease?: { expiryMs: number; heartbeatMs: number };
	/** `file`: the process runs on file storage instead, for the paths only it has; the other fields are unused. */
	storage?: "file";
	/**
	 * The store answers the holder lookup (`sessionClaimHolder`) only after this many ms, as a database slow to
	 * answer does, so an `OMP_SESSION_EXCLUSIVE=1` stop exits that much later; file storage, which names no holder,
	 * gets one that answers nothing.
	 */
	holderLookupMs?: number;
	/** Keep SQLite's default (FULL), as `openLeaseDb`'s `durable` does. */
	durable?: boolean;
	/** Child-local killed-holder transition: keep the caller's wait, then age by `ms` after its real wait callback. */
	ageLeaseOnWait?: { adapter: "postgres" | "mysql"; ms: number };
	/**
	 * The wait of each claim whose caller asked for one, in place of the caller's. A case sets it to its own limit when
	 * no claim may wait and a waiting one would say nothing: the limit starts before the claim's wait and is no longer
	 * than it, so a claim that waited ends the case at the limit, never by its success.
	 */
	claimWaitMs?: number;
}

/** What a {@link LeaseProcess} answers each command with. */
export interface LeaseProcessReport {
	/** The session id its manager writes, or the outcome of a bare claim. */
	sessionId?: string;
	sessionFile?: string;
	held?: boolean;
	/** An `openWaiting`'s answer: whether its claim waits for another holder. */
	waiting?: boolean;
	/** The session's stored content a `claim` with `read` saw right after claiming, `null` when there was none. */
	content?: string | null;
	/** Persistence notices its manager raised, in order. */
	notices?: Array<{ reason: string; from: string; to: string }>;
	/** The session id an extension saw at `session_start`. */
	sessionStartId?: string;
	/** The session events a `switch` saw, each with the id and how long after the switch began. */
	events?: Array<{ type: string; id: string; afterSwitchStartMs: number }>;
	/** The manager ids a `switch` read once a second while it switched, and the session it switched from. */
	polled?: string[];
	scratchId?: string;
	/** A `defaultSessionDir`'s answer. */
	sessionDir?: string;
	/** Milliseconds the command took. */
	elapsedMs?: number;
	/** What the command wrote to stderr. */
	stderr?: string;
	error?: string;
}

/**
 * Another omp-like process with its own store on a fixture database. Each
 * command is one JSON line on stdin and one {@link LeaseProcessReport} line
 * on stdout (see `sql-session-lease-process.ts` for the commands).
 */
export class LeaseProcess implements AsyncDisposable {
	readonly #child: Bun.Subprocess<"pipe", "pipe", "pipe">;
	readonly #stdout: { read(): Promise<{ done: boolean; value?: Uint8Array }> };
	#buffered = "";
	/** Everything the process wrote to stderr so far, read as it arrives. */
	#stderrText = "";
	/** Settles when stderr ends. */
	readonly #stderrEnded: Promise<void>;
	#stderrDone = false;
	/** Settles at the next stderr chunk or its end; replaced at each chunk. */
	#stderrChanged = Promise.withResolvers<void>();

	private constructor(child: Bun.Subprocess<"pipe", "pipe", "pipe">) {
		this.#child = child;
		this.#stdout = child.stdout.getReader();
		this.#stderrEnded = (async () => {
			const decoder = new TextDecoder();
			for await (const chunk of child.stderr) {
				this.#stderrText += decoder.decode(chunk, { stream: true });
				this.#stderrChanged.resolve();
				this.#stderrChanged = Promise.withResolvers<void>();
			}
			this.#stderrDone = true;
			this.#stderrChanged.resolve();
		})();
	}

	/** Start the process; `home` isolates its agent directory and breadcrumbs; `env` adds to its environment. */
	static async start(
		config: LeaseProcessConfig,
		home: string,
		env: Record<string, string> = {},
	): Promise<LeaseProcess> {
		const child = Bun.spawn([process.execPath, PROCESS_SCRIPT, JSON.stringify(config)], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			// The live environment, so a SQLite claim meets this test's session-owner locks.
			env: {
				...process.env,
				HOME: home,
				PI_CODING_AGENT_DIR: path.join(home, "agent"),
				XDG_CONFIG_HOME: path.join(home, "config"),
				XDG_DATA_HOME: path.join(home, "data"),
				XDG_STATE_HOME: path.join(home, "state"),
				XDG_CACHE_HOME: path.join(home, "cache"),
				PI_NO_TITLE: "1",
				...env,
			},
		});
		const started = new LeaseProcess(child);
		await started.#next();
		return started;
	}

	get pid(): number {
		return this.#child.pid;
	}

	get exited(): Promise<number> {
		return this.#child.exited;
	}

	/** The command's answer; it fails when the process exits first, also when it exited before the command was sent. */
	async run(command: Record<string, unknown>): Promise<LeaseProcessReport> {
		this.#child.stdin.write(`${JSON.stringify(command)}\n`);
		this.#child.stdin.flush();
		return this.#next();
	}

	/** A crash: the dead process releases nothing itself. */
	async kill(): Promise<void> {
		this.#child.kill("SIGKILL");
		await this.#child.exited;
	}

	/** What the process wrote to stderr, once it closed stderr (it exited). */
	async stderr(): Promise<string> {
		await this.#stderrEnded;
		return this.#stderrText;
	}

	/**
	 * Whether the process writes `text` to stderr before it closes stderr: resolves `true` as soon as it has,
	 * `false` once stderr ended without it. A test waits on what the process says, not on a clock.
	 */
	async stderrShows(text: string): Promise<boolean> {
		for (;;) {
			if (this.#stderrText.includes(text)) return true;
			if (this.#stderrDone) return false;
			await this.#stderrChanged.promise;
		}
	}

	async #next(): Promise<LeaseProcessReport> {
		let newline = this.#buffered.indexOf("\n");
		while (newline === -1) {
			const { done, value } = await this.#stdout.read();
			if (done) throw new Error(`The lease process exited early: ${await this.stderr()}`);
			this.#buffered += new TextDecoder().decode(value);
			newline = this.#buffered.indexOf("\n");
		}
		const line = this.#buffered.slice(0, newline);
		this.#buffered = this.#buffered.slice(newline + 1);
		return JSON.parse(line) as LeaseProcessReport;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		if (this.#child.exitCode !== null || this.#child.signalCode !== null) return;
		this.#child.stdin.end();
		const timeout = new Error(`lease process ${this.#child.pid} exit timed out`);
		try {
			await withTimeout(this.#child.exited, ROW_GUARD_MS, timeout);
		} catch (error) {
			if (error !== timeout) throw error;
			this.#child.kill("SIGKILL");
			await this.#child.exited;
			throw new Error(
				`lease process ${this.#child.pid} did not exit within ${ROW_GUARD_MS} ms of the end of its stdin`,
			);
		}
	}
}
