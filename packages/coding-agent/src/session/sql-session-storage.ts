import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type FileLockHandle, getBlobsDir, isEnoent, logger, postmortem, Snowflake, toError } from "@oh-my-pi/pi-utils";
import { digestStream } from "../utils/file-hash";
import { BLOB_PREFIX, decodeJsonEscapes, type SessionBlobSweep, type SessionBlobTier } from "./blob-store";
import {
	emptyReadCover,
	IndexedSessionStorage,
	SessionAppendBatchRolledBackError,
	type SessionCoverItem,
	type SessionOpenAttempt,
	type SessionOpenRefusal,
	type SessionReadCover,
	type SessionStorageBackend,
	type SessionStorageBackendScope,
	type SessionStorageChunk,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
	type SessionStorageReadTitle,
	type SessionStorageStoredWindow,
	type SessionStorageWindowRead,
	type SessionStoredCover,
} from "./indexed-session-storage";
import { SESSION_TITLE_SLOT_BYTES, SESSION_TITLE_SLOT_ENTRY_TYPE } from "./session-entries";
import { CANONICAL_SESSION_ID_RE } from "./session-id-format";
import { decodeSpendSummary, encodeSpendSummary, type SessionSpend } from "./session-spend";
import { STALE_STAGING_MS, utf8PartEnd, utf8Parts } from "./session-staging";
import {
	canonicalSessionIdPrefixEnd,
	driverText,
	isCanonicalSessionIdPrefix,
	isSessionStoreOutage,
	MAX_SESSION_HEADER_NESTING,
	MAX_STORED_SESSION_ID_CHARS,
	readClientArray,
	type SessionAcquireOptions,
	type SessionAncestorCondition,
	type SessionBodyFingerprint,
	type SessionClaimHolder,
	type SessionClaimOptions,
	SessionClaimRefusedError,
	SessionLeaseLostError,
	SessionReadConflictError,
	SqlDriverError,
	type SessionStorage,
	SessionCaptureReservedError,
	SessionWriteConflictError,
	sessionBodyDigest,
	sessionHeaderIdInPrefix,
	sessionIdRowKey,
	sessionLeaseId,
	storeUnavailable,
	storedSessionHeader,
	storedHeaderNamesAnotherSession,
	storedSessionId,
	tryAcquireSessionLease,
} from "./session-storage";
import { eexist, enoent } from "./session-storage-errors";
import type { SessionTitleUpdate } from "./session-title-slot";
import { PG_CONDITIONAL_PARAMETERS, PG_REPAIR_RETRIES, pgOpening } from "./sql-session-postgres-settings";

/**
 * Supported `bun:sql` adapter dialects. `Bun.SQL` reports this string on
 * `client.options.adapter`; we detect it once at construction and pick the
 * correct DDL / upsert / byte-slice syntax for the underlying engine.
 */
export type SqlSessionStorageAdapter = "postgres" | "mysql" | "sqlite";

/**
 * SQL executor shared by the pooled client, its transaction-scoped handle and
 * a reserved connection. Bun's SQL client exposes a tagged-template API too,
 * but this implementation intentionally uses `unsafe(query, values)` because
 * the table identifier is validated and then inlined while values remain bound
 * parameters.
 */
export interface SqlSessionStorageTransaction {
	unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult>;
}

/**
 * One server connection that {@link SqlSessionStorageClient.reserve} gives the
 * store alone, until the store calls `release()` (its transaction ended, and
 * the pool may hand the connection to another caller) or `close()` (the
 * store cannot repair the connection, or cannot end its transaction there,
 * so nobody may use it again). On it the store runs one PostgreSQL
 * transaction that it opens and ends itself, and sends, in order:
 * - the opening: one `unsafe()` call with no values (one simple query), which
 *   begins the transaction (`BEGIN ISOLATION LEVEL READ COMMITTED`, then
 *   `READ WRITE`, or `READ ONLY` for a read), sets with `SET LOCAL` every
 *   session setting the store's statements depend on, and ends with
 *   `SAVEPOINT omp_session_work`, in which everything after it runs (see
 *   `sql-session-postgres-settings.ts`);
 * - for a write, the read of `default_transaction_read_only`, and at start-up
 *   the start-up lock;
 * - the operation's statements, their values bound;
 * - `COMMIT`, or `ROLLBACK` after an error. The store reads the `command` tag
 *   of the `COMMIT` answer, as `Bun.SQL` gives it: `ROLLBACK` there fails the
 *   operation.
 * On MySQL the store runs on it a chunked read's snapshot transaction, which
 * it opens and ends itself: `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`,
 * `START TRANSACTION`, the statements that read the title and the bytes, then
 * `COMMIT`; the check at the read's end runs after that, on the client. On
 * another it runs, at start-up, the optional kept table's open (see
 * `#openKeptTable`): it reads the connection's `innodb_lock_wait_timeout` and
 * `lock_wait_timeout`, sets both to 2 s, sends the open's statements outside
 * any transaction, and sets the two back before `release()`; it calls
 * `close()` instead where they cannot be set back, or where a statement does
 * not answer within the open's bound.
 * So a wrapper's `reserve()` must hand back one real server connection that
 * sends each message of the store to that connection, and nothing else:
 * `SET LOCAL`, the transaction, its level, its snapshot and its locks hold
 * only on that connection, and a wrapper that sends each message on any free
 * connection runs the store's statements outside the transaction the store
 * opened.
 */
export interface SqlSessionStorageReservedConnection extends SqlSessionStorageTransaction {
	release(): void | Promise<void>;
	close(): Promise<void>;
}

/**
 * Bun.SQL-compatible client. MySQL writes run in `transaction()` so a session
 * row and its parts change together; on SQLite the store issues
 * `BEGIN IMMEDIATE` / `COMMIT` through `unsafe()` itself and runs one call at a
 * time per client, because Bun's SQLite adapter has a single connection.
 * On PostgreSQL the store sends nothing through the client's own `unsafe()`
 * or `transaction()`: it runs every statement on a connection that
 * `reserve()` gives it (see {@link SqlSessionStorageReservedConnection}), so
 * a PostgreSQL client must provide `reserve()`. On MySQL the store calls it
 * for a chunked read's snapshot and for the kept table's open at start-up
 * (see `reserve`); SQLite never calls it.
 */
export interface SqlSessionStorageClient extends SqlSessionStorageTransaction {
	transaction(callback: (transaction: SqlSessionStorageTransaction) => Promise<void>): Promise<void>;
	/**
	 * One server connection for the store alone (see
	 * {@link SqlSessionStorageReservedConnection}); `Bun.SQL` provides it. On
	 * PostgreSQL the store runs every transaction on one. On MySQL a chunked
	 * read from inside the title slot runs its snapshot transaction on one, at
	 * REPEATABLE READ whatever the server's default level is; without
	 * `reserve()` that transaction runs in `transaction()`, at the server's
	 * default level. The kept table's open at start-up runs on one too, and
	 * without `reserve()` on the client. SQLite never calls it.
	 */
	reserve?(): Promise<SqlSessionStorageReservedConnection>;
	/**
	 * `Bun.SQL` exposes the parsed connection options here. The store reads
	 * `adapter` to pick the dialect, `filename` on SQLite and `max` (the pool
	 * width), each through its client boundary; `adapter` is typed as
	 * `string | undefined` so the real `Bun.SQL` instance type slots in
	 * without casting (it reports `string | undefined` across adapters).
	 */
	options: { adapter?: string; [key: string]: unknown };
	end?(): Promise<void>;
}

/** Array result returned by `Bun.SQL`, including MySQL mutation metadata. */
export interface SqlSessionStorageResult extends Array<unknown> {
	affectedRows?: number;
	/**
	 * The answer's command tag, as `Bun.SQL` gives it. The store reads it on
	 * `COMMIT`, which answers `ROLLBACK` when the transaction rolled back.
	 */
	command?: string;
}

/** The journal-ns tree ledger's tables of one session table `<t>`, as the store's statements spell them. */
export interface SqlTreeTables {
	/** `<t>_trees`: one tree record per root key, with its revision. */
	readonly trees: string;
	/** `<t>_rtn` and `<t>_rtnp`: sealed retained objects and their text. */
	readonly retained: string;
	readonly retainedParts: string;
	/** `<t>_rtnr`: the holders of each retained object. */
	readonly retainedRefs: string;
	/** `<t>_rcpt`: per key, the pending and settled mutation receipts and the child slot's L1 capability state. */
	readonly receipts: string;
	/**
	 * `<t>_capt`: the capture reservations of each path (C1.1), by token, each live until its expiry on the database
	 * clock, which the store that made it renews each heartbeat.
	 */
	readonly captures: string;
}

/**
 * What {@link SqlSessionStorageBackend.journalNs} hands the tree ledger's SQL adapter (`journal-ns/tree/sql-store.ts`):
 * the dialect, the store's namespace and tree tables, and the store's own reads and transactions (`BEGIN IMMEDIATE` on
 * SQLite; on PostgreSQL and MySQL a transaction that a deadlock aborts runs again).
 */
export interface SqlTreeBackend {
	readonly kind: "sql";
	readonly adapter: SqlSessionStorageAdapter;
	readonly namespace: {
		readonly kind: SqlSessionStorageAdapter;
		readonly database: string;
		readonly schema?: string;
		readonly table: string;
	};
	readonly tables: SqlTreeTables;
	/** Run reads outside a transaction (on SQLite in the store's call queue); the tables exist first. */
	read<T>(work: (executor: SqlSessionStorageTransaction) => Promise<T>): Promise<T>;
	/** Run `work` in one transaction of the store; a throw rolls all of it back. The tables exist first. */
	write(work: (executor: SqlSessionStorageTransaction) => Promise<void>): Promise<void>;
	/**
	 * C1.1: record a capture reservation of `path`, in one transaction that locks its session row first, live for the
	 * store's lease expiry on the database clock and renewed each heartbeat until `releaseCapture`. A renewal needs
	 * an unexpired row, so an expired reservation is never revived. Every delete, rename, rewrite and title edit of
	 * the path reads its live reservations last in its own transaction, under its row locks, and refuses with
	 * {@link SessionCaptureReservedError}. A store that stopped (its process killed, its connection gone) renews
	 * nothing, so its reservations expire.
	 */
	reserveCapture(path: string): Promise<string>;
	releaseCapture(token: string): Promise<void>;
	/** C1.1: false once a renewal found `token`'s reservation expired; true while the store still holds it. */
	captureHeld(token: string): boolean;
	/**
	 * C1.1: inside `executor`'s transaction, whether the reservation `token` of `path` is still live on the database
	 * clock and whether `path` still holds a row. It locks the session row first, as `reserveCapture` does, so a
	 * delete or rewrite that holds it commits before this reads either. A retention written in the same transaction
	 * depends on both answers: the in-process {@link captureHeld} only speaks after a renewal observed the loss.
	 */
	captureStillHolds(
		executor: SqlSessionStorageTransaction,
		path: string,
		token: string,
	): Promise<{ readonly reservation: boolean; readonly source: boolean }>;
}

/** Milliseconds since the epoch on the database clock, read when the statement runs. */
function databaseNowMs(adapter: SqlSessionStorageAdapter): string {
	if (adapter === "mysql") return "CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS SIGNED)";
	if (adapter === "postgres") return "(extract(epoch from clock_timestamp()) * 1000)::bigint";
	return "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
}

/**
 * `CREATE TABLE IF NOT EXISTS` of each tree table. Keys are MySQL `VARCHAR(512)` in `utf8mb4_bin` (a PAD SPACE
 * collation: the adapter refuses a key with a trailing space) and PostgreSQL `TEXT COLLATE "C"`. `<t>_rcpt.capability`
 * holds a managed child slot's L1 capability state, which file storage keeps in the slot's decision record.
 */
function treeTableStatements(adapter: SqlSessionStorageAdapter, tables: SqlTreeTables): string[] {
	const mysql = adapter === "mysql";
	const key = mysql ? "VARCHAR(512) NOT NULL" : adapter === "postgres" ? 'TEXT COLLATE "C" NOT NULL' : "TEXT NOT NULL";
	const id = mysql ? "VARCHAR(64) NOT NULL" : "TEXT NOT NULL";
	const text = mysql ? "LONGTEXT" : "TEXT";
	const integer = adapter === "sqlite" ? "INTEGER" : "BIGINT";
	const end = mysql ? ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin" : ")";
	return [
		`CREATE TABLE IF NOT EXISTS ${tables.trees} (root_key ${key} PRIMARY KEY, tree_id ${id}, ` +
			`revision ${integer} NOT NULL, record ${text} NOT NULL, mtime_ms ${integer} NOT NULL${end}`,
		`CREATE TABLE IF NOT EXISTS ${tables.retained} (object_id ${id} PRIMARY KEY, origin_key ${key}, ` +
			`incarnation ${id}, record_boundary ${integer} NOT NULL, byte_len ${integer} NOT NULL, ` +
			`proof ${text} NOT NULL, created_ms ${integer} NOT NULL${end}`,
		`CREATE TABLE IF NOT EXISTS ${tables.retainedParts} (object_id ${id}, start_offset ${integer} NOT NULL, ` +
			`content ${text} NOT NULL, PRIMARY KEY (object_id, start_offset)${end}`,
		`CREATE TABLE IF NOT EXISTS ${tables.retainedRefs} (object_id ${id}, holder ${key}, ` +
			`PRIMARY KEY (object_id, holder)${end}`,
		`CREATE TABLE IF NOT EXISTS ${tables.receipts} (path ${key} PRIMARY KEY, pending ${text} NULL, ` +
			`settled ${text} NULL, capability ${text} NULL${end}`,
		`CREATE TABLE IF NOT EXISTS ${tables.captures} (path ${key}, token ${id}, expires_ms ${integer} NOT NULL, ` +
			`PRIMARY KEY (path, token)${end}`,
	];
}

export interface SqlSessionStorageOptions {
	/** Connected `Bun.SQL` instance (PostgreSQL, MySQL, or SQLite). */
	client: SqlSessionStorageClient;
	/**
	 * The client the store's reads run on (PostgreSQL and MySQL), a pool of
	 * its own on the same database. The rule it keeps: a read never waits for
	 * a connection a write holds. A write transaction keeps its connection
	 * from its first statement to its `COMMIT`, and while the process is busy
	 * it can sit idle in that transaction for seconds, up to the
	 * idle-in-transaction timeout that ends it (SQLSTATE 25P03). On one pool,
	 * a read queued for a connection behind such writes; on this one, a read
	 * waits only for other reads. On PostgreSQL each read transaction runs
	 * one read's statements and nothing else; on MySQL a chunked read from
	 * inside the title slot keeps its snapshot transaction while its consumer
	 * reads (see `#inReadSnapshot`). Default: `client`, so reads and writes
	 * share one pool, as before. SQLite ignores it: its one connection serves
	 * every call in turn.
	 */
	readClient?: SqlSessionStorageClient;
	/**
	 * Override the auto-detected adapter. Useful when the client is wrapped
	 * (e.g. by a pool) and `client.options.adapter` is unreliable.
	 */
	adapter?: SqlSessionStorageAdapter;
	/**
	 * Session table name. Default: `omp_session_files`; appended parts live in
	 * `<table>_parts`, blobs a session cannot draw again in `<table>_blobs`,
	 * the session id each stored file's header names in `<table>_ids`, and
	 * the spend summary each session's writer published with its last write
	 * in `<table>_spend`.
	 * Must match `[A-Za-z_][A-Za-z0-9_]{0,56}`: at most 57 characters, so
	 * `<table>_parts`, `<table>_blobs` and the other derived names, whose
	 * suffixes are at most 6 characters, fit the 63-character identifier limit.
	 * Both names are inlined into prepared statements, so we accept
	 * identifier-safe inputs only (no quoted/dotted names).
	 */
	table?: string;
	/**
	 * If true, create the tables (the session table, `<table>_parts`, and on
	 * PostgreSQL and MySQL the lease table) and migrate an older session
	 * table during `create()`; the id table, `<table>_ids`, and its index go
	 * in statements of their own, and a login that may not make them leaves
	 * the store without them (no-ids mode, see `SqlSessionStorageBackend`).
	 * The spend table, `<table>_spend`, is made with the others where this
	 * login may make tables; a store without it, or whose login may not read
	 * and write it, keeps no spend summaries and reads every one as unknown.
	 * Default: true. With false, `create()` runs no DDL and refuses to start
	 * unless the schema docs/session.md ("SQL session storage") describes is
	 * in place, the id and spend tables aside: a store that finds none runs
	 * without it. Use it when the tables are owned by an external migration.
	 */
	createTable?: boolean;
	/**
	 * Largest blob one row of `<table>_blobs` holds; a larger one is stored
	 * as parts of at most this size. Default: 512 MiB, or the server's
	 * `max_allowed_packet` less 1 MiB on MySQL and MariaDB when that is smaller.
	 */
	maxBlobBytes?: number;
	/**
	 * Claim the sessions this process writes (`claimSession`,
	 * `acquireSessionClaim`, `sessionClaimLost`), so a second live process
	 * that opens one moves to a sibling instead of writing the same journal.
	 * On PostgreSQL and MySQL a claim is a row of {@link leaseTable} that a
	 * heartbeat keeps fresh and that every content write checks in its own
	 * transaction; on a SQLite file it is an OS lock the kernel drops when
	 * this process dies. An in-memory SQLite database claims nothing. Default:
	 * false, so a store an SDK caller builds from a client behaves as before;
	 * the CLI turns it on.
	 */
	claims?: boolean;
	/**
	 * Lease table name (PostgreSQL and MySQL). Default: `omp_session_leases`.
	 * Rows are keyed by session id, and session ids are UUIDs, so stores with
	 * different session tables may share one. Must match
	 * `[A-Za-z_][A-Za-z0-9_]{0,55}`: at most 56 characters, so its index
	 * `<leaseTable>_holder` fits the 63-character identifier limit.
	 */
	leaseTable?: string;
	/**
	 * Lease timings: a lease whose heartbeat is older than `expiryMs` on the
	 * database clock may be taken over; the holder refreshes it every
	 * `heartbeatMs`. Default: {@link SESSION_LEASE_EXPIRY_MS} and
	 * {@link SESSION_LEASE_HEARTBEAT_MS}; `expiryMs` must exceed `heartbeatMs`.
	 */
	lease?: { expiryMs: number; heartbeatMs: number };
	/**
	 * @internal Most bytes of parts and named hashes one PostgreSQL append
	 * statement binds; the parts past them go in after it, in the same
	 * transaction. Default: 1 MiB under PostgreSQL's 1 GiB message limit
	 * (`PG_APPEND_STATEMENT_BYTES`). A test sets less, to split a batch
	 * without a gigabyte of data.
	 */
	pgAppendStatementBytes?: number;
}

/** A lease whose heartbeat is older than this, by the database clock, may be taken over. */
export const SESSION_LEASE_EXPIRY_MS = 30_000;
/** How often a store refreshes the heartbeat of every lease it holds. */
export const SESSION_LEASE_HEARTBEAT_MS = 10_000;

/**
 * Bound how long a dead writer's idle transaction can keep its fence locks.
 * Keep the lease-based deadline short enough to free those locks before the
 * lease normally expires, even when the last beat preceded the failure by an
 * interval. Leave another interval of slack when the lease timings allow it.
 * A held fence can delay heartbeats while the write holds its row lock.
 */
export function postgresWriteIdleCapMs({ expiryMs, heartbeatMs }: { expiryMs: number; heartbeatMs: number }): number {
	const withTwoIntervals = expiryMs - 2 * heartbeatMs;
	return Math.max(1, Math.floor(withTwoIntervals > 0 ? withTwoIntervals : expiryMs - heartbeatMs));
}

/**
 * How long opening an existing session waits for another process's lease on
 * it to go or expire before it moves off (or, under `OMP_SESSION_EXCLUSIVE=1`,
 * stops): one expiry and 5 s.
 */
export const SESSION_OPEN_CLAIM_WAIT_MS = SESSION_LEASE_EXPIRY_MS + 5000;
/**
 * How long, from when it begins, a claim of a session on a SQLite file keeps
 * trying to take the session's OS lock while another process holds it: a
 * claim made while that process lets the session go (it closes the session,
 * or exits) then takes the session instead of moving it to a sibling. The
 * native claim of a held lock answers "taken" at once, so the store tries
 * again from the event loop, every {@link SQLITE_CLAIM_RETRY_MS}, and never
 * blocks the thread itself. Never longer than a claim's `waitMs`.
 */
export const SQLITE_CLAIM_RELEASE_WINDOW_MS = 50;

/** A dialect-rendered statement and the names of the values it binds, in binding order. */
interface Statement {
	readonly sql: string;
	readonly params: readonly string[];
}

type StatementValues = Readonly<
	Record<string, string | number | bigint | boolean | Uint8Array | readonly string[] | null>
>;

interface DialectQueries {
	createTable: string;
	createPartsTable: string;
	/** Columns added to session tables created before they existed, each run only when the column is missing. */
	addColumns: ReadonlyArray<{ column: string; ddl: string }>;
	/** Measure rows written before `byte_len` existed: run only by the start that adds the column. */
	backfillByteLen: string;
	/** Column names of the table named `@table`; none when it does not exist. */
	columns: Statement;
	/** Warm the synchronous index from session rows only: path, size and time, never content or title. */
	loadIndex: string;
	/**
	 * {@link loadIndex} of the rows under the directory prefix `@dir` (a
	 * directory and its separator, `@len` characters), in one read of the
	 * directory's range (see `underDirectory` in {@link buildQueries}): on
	 * PostgreSQL a range of `path COLLATE "C"`, which an index on
	 * `path COLLATE "C"` serves whatever the column's collation; on MySQL and
	 * SQLite the primary key's range. Each with the prefix compared exactly too.
	 */
	loadUnder: Statement;
	/**
	 * PostgreSQL: {@link loadUnder} by the exact prefix test alone, for a
	 * session table with no index on `path COLLATE "C"`: a scan of the table.
	 * Elsewhere {@link loadUnder}.
	 */
	loadUnderScan: Statement;
	/** {@link loadIndex} of `count` paths, bound as `@p0` to `@p<count - 1>`, by the primary key. */
	loadPaths(count: number): Statement;
	/**
	 * PostgreSQL: the index `<table>_cpath` on `path COLLATE "C"`, which
	 * {@link loadUnder} reads by; MySQL's and SQLite's `path` compares by code
	 * point already, so its primary key serves the range.
	 */
	createPathIndex: string | undefined;
	/**
	 * PostgreSQL: the index `<table>_ppath` on the parts' `path COLLATE "C"`,
	 * whose range {@link deleteStagedUnder} reads; MySQL's and SQLite's parts
	 * key serves that range already.
	 */
	createPartsPathIndex: string | undefined;
	/**
	 * One append on MySQL and SQLite (PostgreSQL's is {@link pgAppend}, and
	 * this list is empty there): grow the session row's `byte_len` (taking
	 * its row lock), then insert the line as a part at the old length, on
	 * SQLite with a rowid from `@now` (see {@link partRowids}), in one
	 * transaction. Where the line landed, for the id row rule: SQLite's first
	 * statement returns the new `byte_len`; MySQL's return nothing.
	 */
	append: readonly Statement[];
	/**
	 * A batch of appends' row on MySQL and SQLite (PostgreSQL's batch is
	 * {@link pgAppend}): grow the session row's `byte_len` by `@len` (taking
	 * its row lock, inserting the row when it is missing) and set its
	 * `mtime_ms`. SQLite returns the new `byte_len`; on MySQL, which returns
	 * no rows from a write, {@link lockSize} reads it after. The batch then
	 * inserts its parts ({@link insertPart}) from the old length.
	 */
	growRow: Statement;
	/**
	 * PostgreSQL's append and batch of appends: one statement, every value
	 * bound, the second of the transaction's three round trips (see
	 * `SqlSessionStorageBackend.#appendTransaction`). Its steps:
	 * - `size`, when `@expected` is not null (a store that claims sessions):
	 *   the session row's `byte_len`, row-locked, waiting for another
	 *   writer's lock of the row as {@link lockSize} does;
	 * - `grown`: the session row grown by `@len` bytes, with `mtime_ms` set to
	 *   `@mtime` (inserted when missing), when no size was expected or `size`
	 *   found it (a missing row counting as 0);
	 * - `appended`: the parts, part `n` at `@o<n>` bytes past the old length,
	 *   holding `@c<n>`, in `rung` slots (`v`, one of {@link PG_APPEND_RUNGS}),
	 *   each slot past the parts bound as NULL and left out;
	 * - with `idRows`, the id row rule: bytes that land at offset 0 (the grown
	 *   `byte_len` is `@len`, which is more than 0) set the row of `@path` to
	 *   `@sid`, or delete it when `@sid` is null, where the store read `@sid`
	 *   (`@sid_read`, true where it expected the bytes there); where it did
	 *   not, the statement answers `undecided`. Bytes that land past 0 and
	 *   within the first {@link SESSION_HEADER_PREFIX_BYTES} read the bytes
	 *   before them (`earlier`: the row's own content and the parts before
	 *   them) and count their newlines; when they hold fewer than two (two
	 *   hold a title slot's and a header's end) and leave the header line
	 *   incomplete (no newline, or one that ends a title slot), and the new
	 *   bytes complete it within that window, the row is set to the id that
	 *   line names, or deleted when it names none, as `storedSessionHeader`
	 *   reads it ({@link pgSessionHeader}). Those bytes, and their newlines,
	 *   are read from the snapshot, which the statement takes before it waits
	 *   for the session row's lock, so they count only when the snapshot holds
	 *   the version of the row `grown` updated (`fresh`: that version's `xmax`
	 *   is the `xmin` of the version `grown` wrote, the transaction ID of the
	 *   opening's savepoint; `pg_current_xact_id()` names the top transaction,
	 *   never the savepoint). Otherwise another writer changed the file
	 *   meanwhile, and the statement answers `stale`; where a line the rule
	 *   reads is one the statement cannot read as `JSON.parse` does (nested
	 *   more than {@link PG_HEADER_PARSE_NESTING} levels, or JSON `jsonb`
	 *   refuses), or names an id whose length it cannot tell, and on a
	 *   database whose encoding is not UTF8, it answers `undecided`. Either
	 *   way it sets no row for those bytes, and the store applies the rule in
	 *   statements of its own, after it, under the row's lock;
	 * - with `spendRow`, `spend_set`: the spend row of `@path` set to
	 *   `@summary`, bound to `@mtime` ({@link SpendQueries}), where the
	 *   session row grew (it reads `grown`), so its lock follows the session
	 *   row's, as every writer of a spend row takes them;
	 * - `locked`: the rows of the blobs `@hashes` names that the table holds,
	 *   share-locked in `sha256` order (as {@link lockBlobs} locks them), and
	 *   `referenced`: the references of `@path` to those blobs.
	 * A step runs after each step it reads. The row it returns reads `size`,
	 * `grown` and `locked`, in that order, so the session row's lock comes
	 * first and the blob rows' share locks next; the steps no other step reads
	 * (`appended`, the id row's and `referenced`) run after it, in an order
	 * PostgreSQL leaves open (PostgreSQL 18 runs `referenced`, then the id
	 * row's, then `appended`). So the references follow the blob locks, and
	 * the id row and the parts follow the session row's lock, as the store's
	 * lock order asks (docs/session.md, "Races"), and come after the blob
	 * locks too: every writer of a path's id row and parts holds the path's
	 * session row first, which the statement holds, so it never waits for them.
	 * Nothing changes when the row did not grow. The one row it returns holds
	 * `size` (null with no size check, or no row), `byte_len` (the grown
	 * size, null when the size check refused the append), `locked` (the
	 * hashes it locked, null for none) and, with `idRows`, `stale` and
	 * `undecided` (null for bytes outside the header window).
	 */
	pgAppend: ((rung: number, idRows: boolean, spendRow: boolean) => Statement) | undefined;
	/** The session's `byte_len`, row-locked for the rest of the transaction where the dialect can. */
	lockSize: Statement;
	/** Insert or replace the session row of a full write. */
	upsertRow: Statement;
	/** Insert the session row of a full write only when `path` has none. */
	insertRowIfMissing: Statement;
	deleteRow: Statement;
	/** Whether `path` has any parts, read without locking. */
	hasParts: Statement;
	/**
	 * Delete every part of `@path`. On MySQL and MariaDB with the parts'
	 * primary key forced, as in {@link deleteRowsOf}: MySQL 8.4 planned this
	 * statement as a scan of every part once purge had a backlog of the path's
	 * deleted parts (a full write replaces them all), and MariaDB 11.8 did so
	 * when the path held most of the parts; either scan locked every part of
	 * every session until COMMIT.
	 */
	deleteParts: Statement;
	/**
	 * Delete the session rows of `count` paths, bound as `@p0` to
	 * `@p<count - 1>`, and exactly those rows' parts, each by its key: the
	 * rows under a directory that its delete locked (on SQLite read, inside
	 * `BEGIN IMMEDIATE`, where no other writer runs). PostgreSQL deletes them
	 * in one statement, MySQL and SQLite in two, the parts first. On MySQL and
	 * MariaDB each is a DELETE of one table with the table's primary key
	 * forced: MySQL 8.4 forces it on a DELETE of one table by the optimizer
	 * hint `INDEX(<table> PRIMARY)`, MariaDB 11.8, which reads no optimizer
	 * hint, by FORCE INDEX in the multi-table form, which the statement takes
	 * there by MariaDB's executable comments (see `forcedDelete` in
	 * {@link buildQueries}). Each row this delete removes lowers InnoDB's
	 * estimate of the table's rows at once, so after most rows of the table
	 * MySQL 8.4 planned a statement of the last 100 keys, which joined the
	 * parts, as a scan of the whole session table, and MariaDB 11.8 planned a
	 * DELETE of 100 rows of a table of 400 so; either scan locked every row of
	 * every session until COMMIT. A row another client commits under the
	 * directory after the delete's lock is none of these: it keeps its row,
	 * its parts, its id row and its references.
	 */
	deleteRowsOf(count: number): Statement[];
	/**
	 * SQLite: the paths of the session rows under `@dir`, by the primary key's
	 * range from `@stem` (`@dir` without its final "/") up to `@dir_end`
	 * (`@dir` with its final "/" made "0"), the prefix compared too. PostgreSQL
	 * and MySQL read them in their lock ({@link lockSessionRowsForWrite}).
	 */
	sessionRowsUnder: Statement | undefined;
	/**
	 * Delete every part under `@dir` that has no session row: a staged full
	 * write's parts that its killed writer never swapped in, of a path the
	 * delete may not know of (on MySQL, not those of a path too long for a
	 * staging path under `@dir`, staged under its hash, see `#stagingPrefix`).
	 * The parts are found by the directory's range (see `underDirectory` in
	 * {@link buildQueries}), with the prefix compared exactly too (not by
	 * `LIKE`, so `%` and `_` stay literal and SQLite's ASCII-insensitive
	 * `LIKE` cannot match another case; on PostgreSQL as code points, as a
	 * nondeterministic collation finds "R/A/" equal to "R/a/"; on MySQL and
	 * MariaDB as bytes). On PostgreSQL the range is of `path COLLATE "C"`,
	 * which an index on the parts' `path COLLATE "C"` (`<table>_ppath`)
	 * serves; where the database has none, this one statement scans the
	 * parts. MySQL's and SQLite's range is of the parts' primary key: from
	 * `@stem` up to `@dir_end`, which holds every path under `@dir` where the
	 * `path` column compares by code point, and under MySQL's `utf8mb4_bin`
	 * too, which compares two strings as if the shorter were padded with
	 * spaces (PAD SPACE): "/" sorts above the space, while a path whose
	 * character after `@dir` sorts below the space sorts below `@dir` itself,
	 * so the range starts at `@stem`. For the same reason MySQL and MariaDB
	 * compare the prefix as bytes: MariaDB 11.8 finds no such path by
	 * `substr(path, 1, n) = @dir`, as a key range from `@dir` in PAD SPACE
	 * order would not. On PostgreSQL and SQLite a part whose row another
	 * client commits before this statement keeps its row, so it stays; one it
	 * commits after is not in the statement's view. MySQL and MariaDB read the
	 * session row of each part the range finds with the same meaning, by a
	 * scalar subquery, `(SELECT COUNT(*) …) = 0`, with the parts' primary key
	 * forced as in {@link deleteRowsOf}. The check stays although the delete
	 * has removed every session row it locked under `@dir`: at READ COMMITTED
	 * the lock takes no gap, so another client can commit a new row under
	 * `@dir`, and its parts, before this statement. MySQL 8.4 planned every
	 * form of the check that it turns into a join (a LEFT JOIN, a NOT EXISTS,
	 * with or without NO_SEMIJOIN) as a scan of every part once purge had a
	 * backlog of deleted parts in the range (InnoDB's estimate of the range
	 * counts them, the table's statistics do not), and MariaDB 11.8 planned
	 * the range so when it held most of the parts; either scan locked every
	 * part of every session until COMMIT. A scalar subquery is never made a
	 * join, so on MySQL the statement stays a DELETE of one table, whose key
	 * the hint forces.
	 */
	deleteStagedUnder: Statement;
	/**
	 * Delete the staging parts named from `@low` (a path's staging prefix,
	 * `<path>#staging-` or its hashed form, see `#stagingPrefix`) up to, not
	 * including, `@high`: a primary-key range, and the prefix compared exactly
	 * too (on PostgreSQL as code points, on MySQL and MariaDB as bytes, as in
	 * {@link deleteStagedUnder}), so a collation that orders the range otherwise, or
	 * finds two paths equal, can never reach another path's parts. A staging
	 * name has a digit after `@low`, and a "-" after the epoch `@high` ends
	 * with, both above the space, so MySQL's PAD SPACE orders these names as
	 * code-point order does. On MySQL and MariaDB the primary key is forced
	 * as in {@link deleteRowsOf}, for the same reasons: MySQL 8.4 planned this
	 * statement as a scan of every part after a large delete of a path's
	 * staging parts, and MariaDB 11.8 when they were most of the parts.
	 */
	deleteStaging: Statement;
	/** Whether {@link deleteStaging} would find any part, read without locking. */
	hasStaging: Statement;
	/** The byte length of each staging part of `@path`, row-locked where the dialect can, so no peer deletes one before the swap. */
	stagedBytes: Statement;
	/** Insert a part; on SQLite with a rowid from `@now` (see {@link partRowids}). */
	insertPart: Statement;
	renameRow: Statement;
	/**
	 * Move every part of `@src` to `@dst`: a rename's, and a staged write's
	 * swap of its staging parts. On MySQL and MariaDB with the parts' primary
	 * key forced by FORCE INDEX, which an UPDATE of one table names on both:
	 * MySQL 8.4 planned this statement as a scan of the whole key when `@src`
	 * held most of the parts, or after a large delete of them that purge had
	 * not yet removed, and the scan locked every part of every session until
	 * COMMIT.
	 */
	renameParts: Statement;
	exists: Statement;
	/**
	 * Update indexed title metadata without touching the content; answers the row it updated (MySQL:
	 * `affectedRows`, which counts 0 for a matched row the update left as it was).
	 */
	updateTitle: Statement;
	/**
	 * The session row's title columns and `mtime_ms`: on MySQL, whether a
	 * title update that changed no row finds there every value it set.
	 */
	titleRow: Statement;
	/**
	 * The session row's content and title columns and every part, in one
	 * statement so they come from one snapshot.
	 */
	readFull: Statement;
	/** Bounded head and tail bytes from the session row and the parts covering each window, and the row's title columns and `byte_len`. */
	readSlices: Statement;
	/** {@link readSlices}' head windows of `count` paths in one statement, each row with its path. */
	readHeads(count: number): Statement;
	/**
	 * The session's size, its title columns and its bytes from an offset: the
	 * session row's and those of the parts covering the window, the untitled
	 * or the titled one as the row's title time picks.
	 */
	readFrom: Statement;
	/** Exact byte ranges, projected in the database before they are returned; no title or size columns. */
	readRange: Statement;
	/**
	 * The session's size and title columns, the byte length of the row's own
	 * content and its bytes from `@offset` on, at most `@take` of them, and the
	 * part the read starts at: its start (`first_part`, -1 when there is none)
	 * and its row identity (`first_id`, see {@link partRowids}; null on MySQL,
	 * which has none). That part is the last one starting at or before
	 * `@offset`, or, for a read from inside the row's own content, the first
	 * one. On MySQL also the session's last part, the last one starting before
	 * the size: its start (`tail_part`) and the SHA-256 in hex of its start in
	 * decimal, ":" and its bytes (`tail_digest`), both null when there is none.
	 * With `@lead` above 0, the session's first `@lead` bytes, from the same
	 * statement, so from one state: those of the row's own content
	 * (`lead_row`), and, after that row, one row per part that starts before
	 * `@lead` (from where the row's content ends), whose `lead_at` is 1 plus
	 * its start and whose `lead_row` is its bytes before `@lead`: a prefix that
	 * appends wrote holds as many parts as appends. The session's row comes
	 * first, with `lead_at` 0; the parts follow in `start_offset` order.
	 */
	readChunksStart: Statement;
	/**
	 * One page, one row per part in `start_offset` order: the part at `@first` (the part that holds `@from`), then each
	 * part after it that starts before `@reach` and ends within {@link PAGE_SPAN_BYTES} of `@from`. A row holds the
	 * part's start, its whole length in bytes (`len`) and its bytes from `@from` on, up to `@end` (`bytes`), the byte
	 * the read stops at or {@link PAGE_SPAN_BYTES} past `@from`, whichever is sooner. So the page holds the parts that
	 * start in its span whole, and no page returns more than that bound of the session, whatever length its parts have:
	 * a later part that would run past it starts the next page, a part longer than a page comes back in slices over the
	 * pages its bytes span, and the part the read stops in comes back up to the stop. On PostgreSQL a part the page
	 * holds whole comes as its text (`content`, with `bytes` null), as every other read of PostgreSQL gets it: its bytes
	 * would cross as hex, twice their length. On PostgreSQL and SQLite the page is empty unless the part at `@anchor`
	 * still has the row identity `@anchor_id`, checked in the same statement. On SQLite it is also empty unless the part
	 * at `@last` (where the bytes the read fetched last lie, -1 before the first page) still has the length `@last_len`
	 * and holds `@last_bytes` from `@last_at`. MySQL checks neither; its read checks the session's last part against
	 * `tail_digest` when it has fetched it whole, and what it yielded, when it ends or is closed, with
	 * {@link readChunksDigest}.
	 */
	readParts: Statement;
	/**
	 * MySQL only, which has no row identity: the digest of what a chunked read
	 * yielded, as the parts table holds it now, which the read computes the
	 * same way over what it fetched ({@link addChunkDigest}). Its items are the
	 * row's own content from `@offset` on (`@row_from` as in
	 * {@link readChunksStart}), at most `@take` bytes of it, when `@offset` is
	 * inside it, and the parts that start from `@first` up to, not including,
	 * `@end`, where the bytes the read fetched end, each cut at `@end`: a read
	 * that stopped inside a part, at its limit or where its consumer closed it,
	 * fetched that part up to there. An
	 * item's digest is the first 128 bits of the SHA-256 of its offset in
	 * decimal, ":" and its bytes; the digest is their XOR, in 32 upper-case
	 * hex digits (`digest`). One aggregate, so the server never holds the
	 * session whole. SHA-256 rather than MD5, which a MySQL server in FIPS mode
	 * answers with NULL.
	 */
	readChunksDigest: Statement | undefined;
	/**
	 * {@link SessionStorageBackend.readCover} in one statement: the session row (`k` `'s'`) with its `byte_len`,
	 * `mtime_ms` and title columns, then one row per item a {@link readChunksStart} read from `@offset` with its
	 * first `@lead` bytes and no limit covers, as that read selects it: `'h'`, the row's own content up to `@lead`
	 * (with `@lead` over 0) and each part that starts before `@lead` and where that content ends or later, each up
	 * to `@lead`; `'r'`, the row's own content from `@offset` on (`@row_from`, `@take`), when `@offset` is inside it,
	 * and each part from the one the read starts at to the size, whole. Each item has its offset (`o`) and its digest
	 * (`d`): on PostgreSQL and MySQL the server's SHA-256 in lower-case hex of the offset in decimal, ":" and its
	 * bytes, as {@link partDigest} takes it, so no byte of the session leaves the server; on SQLite, which has no
	 * SHA-256, the bytes themselves (as a chunked read gets them), which the client
	 * digests on the machine that holds the database. One digest per stored part: no aggregate the server must hold
	 * the session whole for (MySQL's GROUP_CONCAT stops at `group_concat_max_len`). On SQLite the statement has no
	 * rows of whole parts, which would hand the whole session over in one answer: the session row's `o` is the start
	 * of the part the read starts at (-1 for none), and {@link readCoverParts} reads the parts from there in pages.
	 */
	readCover: Statement;
	/**
	 * SQLite only: a page of the `'r'` parts of {@link readCover}, the session's bytes from `@from` up to `@end`, each
	 * cut from the part that holds them: one row per part that starts from `@first` (the part that holds `@from`)
	 * up to `@end`, in `start_offset` order, with the part's bytes in that range as a blob (`content`). A page whose
	 * range spans at most {@link PAGE_SPAN_BYTES} returns at most that many bytes, whatever length its parts have: a
	 * part longer than a page comes back in slices over the pages its bytes span. Undefined on PostgreSQL and MySQL,
	 * whose `readCover` answers with digests alone.
	 */
	readCoverParts: Statement | undefined;
	/**
	 * SQLite only: the first rowid a full write's parts take, as decimal text
	 * (a rowid can reach 2^63 - 1, which a JavaScript number holds exactly only
	 * up to 2^53, so the write counts up in a `bigint`), and an insert that
	 * sets a part's rowid. A part's row identity, which a chunked read
	 * checks, is its `xmin` on PostgreSQL (the transaction that wrote it) and
	 * its `rowid` on SQLite. SQLite gives a new row the largest rowid plus one,
	 * which hands the rowid of a deleted last row out again; so every part
	 * insert on SQLite (the append's, {@link insertPart}'s, and a full write's
	 * through these) takes a rowid above every one handed out before the
	 * current millisecond `@now`: the largest rowid plus one, or `@now * 1024`
	 * when that is more. A full write reads its first rowid before it deletes
	 * the parts it replaces and counts up from there, so none of its parts
	 * takes the rowid of one of those. A part inserted in a later millisecond
	 * than a deleted one never takes its rowid as long as the table takes at
	 * most 1024 rowids a millisecond, far more than SQLite inserts. It can
	 * when the clock goes back (or another process's clock, on a database file
	 * several hosts share, is behind), or when a part is deleted and another
	 * inserted in the millisecond of the deleted part's own insert. A writer
	 * older than this rule still hands out the largest rowid plus one.
	 *
	 * A part whose rowid by the rule would pass {@link SQLITE_MAX_ROWID}, the
	 * largest SQLite has (as when another program stored a row under it), goes
	 * in with no rowid of its own: `next_rowid` is null when the largest rowid
	 * is that already, and a full write binds null for every part it would
	 * count past it. SQLite then picks one, as it does for an older writer: the
	 * largest rowid plus one, or, while the table holds rowid 2^63 - 1, an
	 * unused one at random. The rule does not hold for that table then, and a
	 * new part can take the rowid of a deleted one: what still finds a
	 * replacement during a chunked read is the part at its anchor no longer
	 * having the rowid the read started with, or the last part it fetched no
	 * longer holding the same bytes at its offset (see {@link readParts}).
	 */
	partRowids: { next: Statement; insert: Statement } | undefined;
	/** The blob table, `<table>_blobs`: one row per SHA-256 of a blob a session references and cannot draw again. */
	createBlobsTable: string;
	/**
	 * Add a blob row unless its hash has one; answers a row only when it added one (MySQL: `affectedRows` 1). Its
	 * `created_ms` is the database's clock when the statement runs, never the writer's (see {@link clockMs}). On
	 * MySQL and MariaDB a row there is the write's claim at once: the duplicate's update waits for the row's lock
	 * and stamps the row with the clock again (`affectedRows` 2), and a row a sweep deleted meanwhile is added.
	 */
	insertBlob: Statement;
	/**
	 * PostgreSQL and SQLite, after {@link insertBlob} found the row there: the write's claim of it, bound as
	 * `@sha256`. An upsert of the row onto itself, its bytes copied by the server and never sent again, whose
	 * update waits for any lock of the row and stamps it with the database's clock again, so a sweep that holds the
	 * row ends first and one that comes later finds it new; a row a sweep deleted while the claim waited is added
	 * again, newly stamped. Answers the row it claimed or added, or none where the row was gone before the claim
	 * read it, which the write then lands again. PostgreSQL's `ON CONFLICT DO NOTHING` takes no lock of the row it
	 * finds. Unset on MySQL and MariaDB.
	 */
	claimBlob: Statement | undefined;
	/** The hash, bytes and size of `count` hashes' rows, bound as `@h0` to `@h<count - 1>`. */
	selectBlobs(count: number): Statement;
	/** The hash and size of `count` hashes' rows, bound as `@h0` to `@h<count - 1>`; reads no content. */
	selectBlobSizes(count: number): Statement;
	/**
	 * PostgreSQL and MySQL: each of `count` hashes' whole rows (not a parted
	 * blob's list of parts) with the hex SHA-256 the server computes of its
	 * bytes; SQLite has no such function, so its rows are read and hashed here.
	 */
	blobDigests: ((count: number) => Statement) | undefined;
	/** Rewrite a row's bytes and size, for a row whose bytes do not hash to its key. */
	repairBlob: Statement;
	/** Delete `count` hashes' rows. */
	deleteBlobs(count: number): Statement;
	/**
	 * Lock `count` hashes' rows in key order: shared for a write that adds a
	 * reference to them, exclusive for a delete that may remove them.
	 */
	lockBlobs(count: number, exclusive: boolean): Statement;
	/** Blob rows created before `@before` that no reference row names, with their sizes. */
	sweepCandidates: Statement;
	/**
	 * Of `count` hashes, bound as `@h0` to `@h<count - 1>`, each row's `created_ms` and the database's clock as the
	 * statement runs (`now_ms`), read without a lock: the sweep's read of its locked rows' ages (see
	 * `#agesUnderLock`).
	 */
	blobAges(count: number): Statement;
	/**
	 * Milliseconds since the epoch on the database's own clock, as `now_ms`, read when the statement runs: the clock
	 * {@link insertBlob} stamps a row's `created_ms` by, and the one the sweep measures gc's write grace from.
	 */
	clockMs: Statement;
	/** MySQL and MariaDB: the server's `max_allowed_packet`, which bounds the blob an insert can carry. */
	maxPacket: Statement | undefined;
	/**
	 * The reference table, `<table>_refs`: one row per session path and blob
	 * hash its transcript names, and per parted blob (`blob:sha256:<hash>`)
	 * and each of its parts.
	 */
	createRefsTable: string;
	/** The reference table's index on `sha256` (PostgreSQL and SQLite; MySQL's is in its `CREATE TABLE`). */
	createRefsIndex: string | undefined;
	/** Add the reference of `@path` to `@sha256` unless it is there. */
	insertRef: Statement;
	/** The references of `count` paths (path and hash), bound as `@p0` to `@p<count - 1>`. */
	refsOf(count: number): Statement;
	/**
	 * Of `count` hashes, the ones a reference row names, read without a lock: the sweep's and a delete's record's
	 * check (see `#unreferenced`), and a marked `gc`'s check of its local blob files on every dialect.
	 */
	referenced(count: number): Statement;
	/** Drop the reference of `@path` to `@sha256`. */
	deleteRef: Statement;
	/**
	 * The references (path and hash) of session paths that have no session row (deleted by a build that kept no
	 * references): neither a parted blob's nor the mark {@link REFS_COMPLETE_PATH}.
	 */
	danglingRefs: Statement;
	/** PostgreSQL and SQLite: drop the reference of `@path` to `@sha256` while `@path` has no session row. */
	deleteDanglingRef: Statement;
	/**
	 * The kept table, `<table>_kept`: one row per blob hash a session delete
	 * kept because no reference row named it any more, for a later collection
	 * that reads transcript content (`#keepOrphans`). Keyed by hash and tied
	 * to no session row, so the dangling-reference sweep
	 * ({@link danglingRefs}) cannot take the record with a session that goes.
	 * The table is optional: a store that cannot make it, finds another
	 * relation under the name, or lacks a privilege or the key its insert
	 * needs, keeps the blobs and records nothing.
	 */
	createKeptTable: string;
	/**
	 * Record `@sha256` as kept at `@kept` (epoch ms), unless the table has it:
	 * `kept_ms` is when the hash was FIRST recorded and is never moved
	 * forward, so a collection must not read it as the last time a delete
	 * kept that blob. It is a note for a reader, not a clock to collect by;
	 * what decides a collection is transcript content.
	 */
	insertKept: Statement;
	/** Drop the kept records of `count` hashes, bound as `@h0` to `@h<count - 1>`. */
	deleteKept(count: number): Statement;
	/** PostgreSQL and MySQL: statements that change no row and need, each, one privilege the kept table's insert needs. */
	keptProbes: Array<{ table: string; privilege: string; probe: Statement }>;
	/**
	 * How the kept table's own statements bound a lock they meet, in the two
	 * places a dialect can carry one.
	 * - `inTransaction`: `SET LOCAL`s a probe's own transaction runs first
	 *   (PostgreSQL), which end with it and reach no other caller.
	 * - `onOwn`: session variables, and the whole seconds they are set to, on
	 *   the connection a MySQL open reserves for itself. There the kept table's
	 *   statements take a METADATA lock, whose wait is `lock_wait_timeout` (a
	 *   day on MariaDB and a year on MySQL by default, whatever a deployment
	 *   configures) and not `innodb_lock_wait_timeout`, so both are set; on a
	 *   pooled connection these would reach the next caller, which is why that
	 *   open reserves one, reads them first, and sets them back before it gives
	 *   the connection back. See {@link SqlSessionStorageBackend.#openKeptTable}.
	 *
	 * SQLite has neither.
	 */
	keptProbeWaits: { inTransaction: readonly string[]; onOwn: readonly SessionWait[] };
	/**
	 * PostgreSQL and MySQL: lock exclusive, in path order, the session rows of
	 * `count` paths, with `under` every row under `@dir` too, by the
	 * directory's range with the prefix compared exactly, as
	 * {@link deleteStagedUnder} reads it (MySQL's caller names, without
	 * `under`, only rows there are): on PostgreSQL a range of
	 * `path COLLATE "C"`, on MySQL and MariaDB the key range from `@stem` up to
	 * `@dir_end`, with the prefix compared as bytes too. A compare as bytes is
	 * no key range, and an `OR` with no key range on one side scans the whole
	 * session table, on MySQL and MariaDB locking every row and gap until
	 * COMMIT. With both sides key ranges the optimizer can still choose that
	 * scan by cost: InnoDB's estimate of the range counts the deleted rows its
	 * purge has not removed yet, which the table's statistics leave out, so
	 * after a large delete under the directory a scan of the whole primary key
	 * looks cheaper. So on MySQL and MariaDB the statement with `under` names
	 * `FORCE INDEX (PRIMARY)`, which takes a scan of the table out of the
	 * optimizer's choices, and reads `mtime_ms` beside the key, which takes
	 * out a scan of the whole key: FORCE INDEX still allows that scan when the
	 * key alone answers the read, and with `path` alone read MySQL 8.4
	 * planned the lock so for a session table of a single row, every time.
	 * The key's range is then the only plan left. A long `IN` list beside the
	 * range did the same: with 3,800 listed keys, all under the directory,
	 * MySQL 8.4 planned the statement that read `path` alone as a scan of the
	 * whole key, hinted or not. So with `under` the caller names no path the
	 * directory's range takes already, and with `count` 0 the statement has
	 * no `IN` at all. The rows it returns are the only ones the delete takes.
	 */
	lockSessionRowsForWrite: ((count: number, under: boolean) => Statement) | undefined;
	/** MySQL: the paths of `count` paths that have a session row, read without a lock. */
	sessionRowsOf: ((count: number) => Statement) | undefined;
	/** MySQL and SQLite: the columns of a table's primary key, in key order (PostgreSQL: {@link PG_PRIMARY_KEY}). */
	primaryKey: Statement | undefined;
	/** The lease table's statements: PostgreSQL and MySQL only; a SQLite claim is an OS lock. */
	lease: LeaseQueries | undefined;
	/** The id table's statements. */
	ids: IdQueries;
	/** The spend table's statements. */
	spend: SpendQueries;
}

/**
 * Statements on the id table, `<table>_ids`: one row per stored file whose
 * session header names an id, the file's `path` and that id in lower case
 * (`session_id`, see `storedSessionHeader`), with the index `<table>_sid` on
 * `session_id`. Every write that sets a file's bytes from offset 0 sets the
 * file's row, or deletes it when the header names no id; every move moves it
 * and every delete deletes it, each in the transaction that changes the
 * session row and after that row's lock. No foreign key ties it to the
 * session table: the store refuses a session table another table's foreign
 * key references (see {@link PG_TABLE_OBJECTS}).
 */
interface IdQueries {
	/** The table; on MySQL with its `session_id` index. */
	createTable: string;
	/** The `session_id` index, `<table>_sid` (PostgreSQL and SQLite; MySQL's is in its `CREATE TABLE`). */
	createIndex: string | undefined;
	/**
	 * PostgreSQL: the index on `path COLLATE "C"`, `<table>_ids_cpath` (cut to
	 * 63 characters, as PostgreSQL cuts a longer name), whose range a directory
	 * delete takes ({@link deleteGoneUnder}). Made only with a new id table.
	 */
	createPathIndex: string | undefined;
	/** Set the row of `@path` to `@sid`; on PostgreSQL a row that holds `@sid` already is left as it is. */
	upsert: Statement;
	/** Delete the row of `@path`. */
	delete: Statement;
	/** Move the row of `@src` to `@dst`. */
	move: Statement;
	/**
	 * MySQL: which of `count` paths, bound as `@p0` to `@p<count - 1>`, have a
	 * row, read without a lock: a delete or an update that finds no row still
	 * locks a gap there, so the store looks first (see `#deleteParts`).
	 */
	rowsOf: ((count: number) => Statement) | undefined;
	/**
	 * PostgreSQL and SQLite: delete the row of `@path` where no session row of
	 * `@path` exists, so a delete never takes the row of a file that another
	 * store committed there after the delete's own session statements. On
	 * PostgreSQL it returns the row it took (`path`, `session_id`): one it
	 * waited for is the version the writer it waited for left, whose session
	 * row its guard, read before that writer committed, did not see (see
	 * {@link restoreLive}).
	 */
	deleteGone: Statement | undefined;
	/**
	 * {@link deleteGone} for every row under `@dir`, the prefix compared
	 * exactly as {@link DialectQueries.deleteStagedUnder} compares it: on PostgreSQL
	 * within the range of `path COLLATE "C"` from `@stem` up to `@dir_end`,
	 * which only an index on `path COLLATE "C"` serves, so it runs only where
	 * the store found one ({@link PG_C_PATH_INDEXED}); on SQLite within that
	 * range of the primary key, whose `BINARY` collation compares by code point.
	 * Returns the rows it took on PostgreSQL, as {@link deleteGone} does.
	 */
	deleteGoneUnder: Statement | undefined;
	/**
	 * MySQL: {@link rowsOf} for the rows a delete takes, those of the paths that
	 * have no session row, read without a lock as {@link rowsOf} reads; the
	 * delete then deletes each by its key.
	 */
	goneOf: ((count: number) => Statement) | undefined;
	/**
	 * MySQL: the paths of the rows under `@dir` that have no session row, read
	 * without a lock by the key range a directory delete reads (from `@stem` up
	 * to `@dir_end`, see {@link DialectQueries.deleteStagedUnder}, which `utf8mb4_bin`
	 * orders by code point) with the prefix compared exactly; the delete then
	 * deletes each by its key.
	 */
	goneUnder: Statement | undefined;
	/**
	 * PostgreSQL: put back the rows bound as `@p0`/`@s0` to
	 * `@p<count - 1>`/`@s<count - 1>` (path, id), rows a delete took, each
	 * whose path has a session row now, as this statement reads them (a writer
	 * the delete's statement waited for has committed). It locks each session
	 * row it reads `FOR KEY SHARE` until the delete commits: a third store's
	 * delete or move of that file waits for it and then takes the row put
	 * back, and one that holds the session row already makes this statement
	 * wait and then read the row gone, or a deadlock that one of the two runs
	 * again. A row there already is left as it is.
	 */
	restoreLive: ((count: number) => Statement) | undefined;
	/** MySQL: the row of `@path` (`path`, `session_id`), locked for the rest of the transaction. */
	lockRow: Statement | undefined;
	/** Every stored file whose row names `@sid`: its path, `mtime_ms` and `byte_len`, from the session table. */
	byId: Statement;
	/**
	 * {@link byId} for the rows whose id starts with `@low` (`@len` characters,
	 * compared exactly), read by the `session_id` index's range from `@low` up
	 * to `@high`.
	 */
	byPrefix: Statement;
	/** {@link byPrefix} for a prefix whose range has no upper bound (only `f`s and hyphens). */
	byPrefixFrom: Statement;
	/** MySQL and SQLite: the names of the indexes of `@table` led by `session_id` (PostgreSQL: {@link PG_SID_INDEXES}). */
	sidIndexes: Statement | undefined;
}

/**
 * Statements on the spend table, `<table>_spend`: one row per session path
 * whose writer published a spend summary with its last write, the `summary`
 * text {@link encodeSpendSummary} makes (the writer's cost and the byte length
 * it expected after the write) and `mtime`, the `mtime_ms` that write gave the
 * session row. A summary is valid only while its size is the session row's
 * `byte_len` and its `mtime` the row's `mtime_ms`: a write since by a writer
 * that publishes none (another build, a write without one) changes one of
 * them. Every statement that changes a spend row runs in the transaction that
 * changes the session row, after that row's lock: an append, a batch or a
 * whole write sets it, a whole write without a summary deletes it, this
 * build's title update and move carry a valid one to the new `mtime_ms`, and a
 * delete takes the rows of the session rows it locked. No foreign key ties it
 * to the session table, as for the id table.
 */
interface SpendQueries {
	/** The table; on MySQL `path` is `VARCHAR(512)`, as in the other tables. */
	createTable: string;
	/** Set the row of `@path` to `@summary` and `@mtime`. */
	upsert: Statement;
	/** Set the `mtime` of the row of `@path` to `@mtime`. */
	setMtime: Statement;
	/** Move the row of `@src` to `@dst`, with `mtime` `@mtime`. */
	move: Statement;
	/**
	 * The rows of `count` paths (`path`, `summary`, `mtime`), bound as `@p0`
	 * to `@p<count - 1>`, read without a lock, each beside its session row's
	 * `byte_len` and `mtime_ms` (null where the path has no session row).
	 * Read after the caller locked those session rows, which every writer of a
	 * spend row takes first, so the read sees the last committed row.
	 */
	rowsOf(count: number): Statement;
	/**
	 * Delete the rows of `count` paths, bound as `@p0` to `@p<count - 1>`,
	 * by their keys. On MySQL and MariaDB the table's primary key is forced,
	 * as for {@link DialectQueries.deleteRowsOf}: with most spend rows under
	 * a deleted directory MySQL 8.4 and MariaDB 11.8 planned the statement as
	 * a scan of the spend table, which at REPEATABLE READ locked every spend
	 * row until COMMIT.
	 */
	deleteOf(count: number): Statement;
	/**
	 * `readSpend` of `count` paths, bound as `@p0` to `@p<count - 1>`: each
	 * session row's `path`, `byte_len` and `mtime_ms`, beside its spend row's
	 * `summary` and `mtime` (`spend_mtime`), null where it has none. Reads no
	 * part and no content.
	 */
	read(count: number): Statement;
	/**
	 * {@link DialectQueries.updateTitle} only while the row's `mtime_ms` is
	 * `@old_mtime` and its `byte_len` `@old_len`, as a read before the title
	 * update's transaction found them: the row it updated (MySQL:
	 * `affectedRows`) proves no write changed the row in between, so a spend
	 * summary bound to those values was bound to the row the update changed.
	 * Its WHERE reads the row's latest version under the update's own lock, so
	 * the update takes no lock of the row before it.
	 */
	updateTitleIf: Statement;
	/**
	 * PostgreSQL: {@link DialectQueries.updateTitle} of `@path` that answers
	 * the row's `byte_len` and `mtime_ms` from before it, read under the
	 * row's lock (a subquery's `FOR UPDATE`, which reads the latest committed
	 * version after any wait); no row when the table holds none. One
	 * `UPDATE ... RETURNING`, so it adds no statement to the title update, and
	 * the server logs it as it runs even when it is refused.
	 */
	updateTitleReturning: Statement | undefined;
	/** MySQL: statements that change no row and need, each, a privilege the spend statements need on the table. */
	privilegeProbes: Array<{ privilege: string; probe: Statement }>;
}

/**
 * How a MySQL-family server bounds a lease row's lock wait without session
 * state, as the store finds at start-up: MySQL 8.0 or later (`NOWAIT`
 * locking reads, `FOR SHARE`), or MariaDB 10.3 or later (`NOWAIT` locking
 * reads, `LOCK IN SHARE MODE`, and `SET STATEMENT` for an insert). A store
 * that claims sessions refuses to start on any other (see `mysqlLockForm`).
 */
type MysqlLockForm = "mysql" | "mariadb";

/**
 * The lock form `version` (`SELECT VERSION()`) supports, or `undefined` for
 * MySQL before 8.0 and MariaDB before `mariadbMinor` of 10.x (10.3 by default), which bound no lock wait
 * except through session state.
 */
function mysqlLockForm(version: string, mariadbMinor = 3): MysqlLockForm | undefined {
	const [major = 0, minor = 0] = (/^(\d+)\.(\d+)/.exec(version) ?? []).slice(1).map(Number);
	if (/mariadb/i.test(version)) return major > 10 || (major === 10 && minor >= mariadbMinor) ? "mariadb" : undefined;
	return major >= 8 ? "mysql" : undefined;
}

/** Whether the MySQL-family server `version` names takes `FOR UPDATE SKIP LOCKED`: MySQL 8.0 and MariaDB 10.6 on. */
function mysqlSkipsLocked(version: string): boolean {
	return mysqlLockForm(version, 6) !== undefined;
}

/**
 * Statements on the lease table: one row per claimed session (`session_id`,
 * `holder`, `host`, `pid`, `acquired_at`, `heartbeat_at`), every time in
 * milliseconds since the epoch on the database clock, read in the statement
 * that writes or compares it.
 */
interface LeaseQueries {
	createTable: string;
	/**
	 * PostgreSQL's index on `holder`, made only when the lease table has none
	 * (see {@link PG_HOLDER_INDEXES}); MySQL declares it in `createTable`.
	 */
	createIndex: string | undefined;
	/**
	 * PostgreSQL's claim, one statement: insert the lease, or take it over when
	 * its heartbeat expired or `@holder` already holds it. Returns a row when
	 * the claim succeeded.
	 */
	claim: Statement;
	/**
	 * MySQL's claim, one transaction: lock the lease row (`nowait`'s `lock`:
	 * `holder`, and `stale` 1 when its heartbeat expired), then insert or take
	 * it over. `take` sets `acquired_at` first, because MySQL assigns left to
	 * right.
	 */
	insert: Statement;
	take: Statement;
	/**
	 * Refresh the leases of the `count` sessions `@sid0` … this store still
	 * holds a live claim on, each while its holder is still one of those
	 * claims' own tokens `@hld0` …, and no other row of its: a row whose
	 * release gave up is left to expire. Returns their `session_id` (MySQL
	 * reads them back with `heldBy`). On PostgreSQL the rows are taken `FOR
	 * UPDATE SKIP LOCKED`, as the sweep takes its own: a row another
	 * transaction holds (a write's fence, a claim, a release, a sweep) is
	 * left for the next beat instead of waited for, so a heartbeat never
	 * waits on a row lock. A skipped row is not a lost lease, so the beat
	 * reads {@link heldBy} as well, as MySQL's always has.
	 */
	heartbeat(count: number): Statement;
	/**
	 * The `session_id` of each row among `@sid0` … whose holder is one of `@hld0` …: the beat's read of the claims the
	 * database still holds, and with one of each the read that confirms a claim whose outcome was unknown.
	 */
	heldBy(count: number): Statement;
	release: Statement;
	/**
	 * PostgreSQL's session lock beside the lease row, keyed by the lease
	 * table and `@sid` (two tables are two claim domains, so the same session
	 * id in each takes a different lock). A claim tries it exclusively without
	 * queuing. A fence takes it shared only for a session it does not hold:
	 * a missing row cannot be locked, so without the advisory lock an insert
	 * would not wait. The key is a 32-bit hash: a collision only delays claims.
	 */
	claimLock: Statement | undefined;
	fenceLock: Statement | undefined;
	/**
	 * PostgreSQL's held fence reads `@holder`'s row of `@sid` under `FOR SHARE`
	 * until the write ends. A takeover waits for the row lock, and the held
	 * fence takes no advisory lock. MySQL's fence is `nowait`'s `held`.
	 */
	held: Statement;
	/**
	 * PostgreSQL's fence for a write to a path this store holds no claim on:
	 * another holder's fresh lease row of `@sid`, read after the session's
	 * shared advisory lock (`fenceLock`). MySQL's is `nowait`'s `foreign`.
	 */
	foreign: Statement;
	/**
	 * PostgreSQL: a write's fence statements as an append sends them, in the
	 * simple query that opens its transaction, which carries no bound value:
	 * {@link held} for a claimed session, else {@link fenceLock} followed by
	 * {@link foreign}, with the session id and holder written as string literals.
	 * Only the store's own identifiers go in, each checked
	 * first against its form: `sid` a canonical session id
	 * (`CANONICAL_SESSION_ID_RE`) and `holder` a holder token
	 * ({@link HOLDER_RE}), neither of which can hold a quote; `undefined`
	 * when one fails, and the write binds them instead, in statements of their
	 * own. The rows of the last statement decide the fence, as those of
	 * `held` and `foreign` do.
	 */
	fenceText: ((claimed: boolean, sid: string, holder: string, store: string) => string[] | undefined) | undefined;
	/**
	 * PostgreSQL: the whole heartbeat as one simple query's statements, which
	 * carry no bound value: the lock bound, {@link heartbeat} and
	 * {@link heldBy}, with every claim's holder token and every session id written in as
	 * string literals. The store sends them, its opening and its `COMMIT` in
	 * one round trip (see `SqlSessionStorageBackend.#beat`), so the
	 * transaction has no moment between two statements in which the client
	 * could stall and the server could end it for idleness.
	 * Every holder is checked first against its form, a holder token
	 * ({@link HOLDER_RE}); every session id goes in as {@link pgLeaseIdLiteral}
	 * writes it, which reads the same under every `standard_conforming_strings`
	 * and `backslash_quote`. `undefined` only when a value fails its form (an
	 * id with a NUL, which no lease row can hold).
	 */
	heartbeatText: ((holders: readonly string[], sessionIds: readonly string[]) => string[] | undefined) | undefined;
	/**
	 * PostgreSQL: the beat's second transaction, sent only when the first one
	 * left a row of this store behind, as one simple query like
	 * {@link heartbeatText}'s. It waits for those rows' locks inside the
	 * beat's bound. The beat applies the first transaction's results before it
	 * sends any of these, and sends one row to a transaction, so a wait that
	 * times out costs neither the renewals already committed nor the losses
	 * already found. It is not isolated from the rows behind it: at the
	 * deployed pool width one wait runs at a time, so a wait that spends its
	 * bound delays them within this beat, and the beat's budget bounds that.
	 */
	heartbeatWaitingText:
		| ((holders: readonly string[], sessionIds: readonly string[], boundMs: number) => string[] | undefined)
		| undefined;
	/**
	 * MySQL's and MariaDB's lease locks, by the form the store found at
	 * start-up: the claim's `lock` of the row, the fences' `held` and
	 * `foreign` (share-locked: a plain read would fix the transaction's
	 * snapshot before the session row lock), and a lock of this store's row
	 * before the release deletes it. Each refuses at once (`NOWAIT`: errno
	 * 3572 on MySQL 8, 1205 on MariaDB) instead of waiting for another
	 * transaction's lock, and the store throws that transaction away and runs
	 * it again within its bound (see {@link retryLockRefusals}): the one
	 * transaction-scoped bound MySQL has
	 * on a row lock wait. Unset on PostgreSQL.
	 */
	nowait:
		| Record<MysqlLockForm, { lock: Statement; held: Statement; foreign: Statement; releaseLock: Statement }>
		| undefined;
	/**
	 * MariaDB's `insert`, whose lock wait ends after `seconds` (rounded up to
	 * a whole second) for that statement alone (`SET STATEMENT
	 * innodb_lock_wait_timeout = … FOR`); MySQL has no statement-scoped bound
	 * for an `INSERT`. Unset on PostgreSQL.
	 */
	insertWithin: ((seconds: number) => Statement) | undefined;
	/** The holder of `@sid`'s lease and whether its heartbeat expired. */
	probe: Statement;
	/**
	 * MySQL and MariaDB: the session setting under which the server ends a statement once it has run `@limit`, a wait
	 * for a lock on the lease table included (MySQL 8's `max_execution_time`, a `SELECT`'s bound in milliseconds;
	 * MariaDB's `max_statement_time`, in seconds), `value` turning milliseconds into its unit, and `reset`, which sets
	 * it back to the server's default. An acquire's holder lookup sets it on a connection it holds alone to what is
	 * left of its wait, sends `probe`, and resets it before the connection goes back to the pool. The bound is a bound
	 * value, not part of the text: each text is one prepared statement on a connection for as long as the connection
	 * lives, and the server's `max_prepared_stmt_count` counts every connection's, so a bound in the text left a new
	 * one for each time left. Unset on PostgreSQL, whose lookup sets `statement_timeout` in its own read transaction.
	 */
	probeLimit: Record<MysqlLockForm, { set: Statement; value: (ms: number) => number; reset: string }> | undefined;
	/**
	 * The sweep of expired leases' marker row `@sid` ({@link LEASE_SWEEP_MARKER}), taken for `@holder`:
	 * on PostgreSQL inserted, or taken over only when its heartbeat is over {@link LEASE_SWEEP_INTERVAL_MS}
	 * old (or that far ahead of the database clock), returning a row when this store won the sweep; on
	 * MySQL and MariaDB the marker's lock (`FOR UPDATE NOWAIT`) and whether it is `due`, before `insert`
	 * or `take` writes it.
	 */
	sweepMarker: Statement;
	/**
	 * PostgreSQL: delete the lease rows, other than the marker `@marker`, whose heartbeat is
	 * {@link LEASE_SWEEP_AGE_MS} or more old, each by its key once locked `FOR UPDATE SKIP LOCKED` (a row
	 * another transaction holds, such as a heartbeat in flight, is left) and found that old again on the
	 * locked row; returns their `session_id`. Unset on MySQL and MariaDB, which read `sweepCandidates` first.
	 */
	sweep: Statement | undefined;
	/**
	 * MySQL and MariaDB: the rows {@link sweep} would delete, read without a lock, so no other row is locked;
	 * each is then locked by its key by `sweepLock` or `sweepRowLock` and deleted by `sweepDelete`. Unset on
	 * PostgreSQL.
	 */
	sweepCandidates: Statement | undefined;
	/**
	 * MySQL 8 and MariaDB 10.6 on: lock the row `@sid0` `FOR UPDATE SKIP LOCKED` (a row another
	 * transaction holds is left), returning it when still that old on the locked row: a heartbeat committed
	 * since `sweepCandidates` read the row keeps it. Unset on PostgreSQL.
	 */
	sweepLock: Statement | undefined;
	/** MariaDB before 10.6, which has no `SKIP LOCKED`: `sweepLock` of the row `@sid0` alone, `FOR UPDATE NOWAIT`. */
	sweepRowLock: Statement | undefined;
	/** MySQL and MariaDB: delete the row `@sid0` by its key, which `sweepLock` or `sweepRowLock` locked. */
	sweepDelete: Statement | undefined;
}

/** `lease.sweepMarker` row on MySQL and MariaDB. */
interface SweepMarkerRow {
	due: number | bigint | string;
}

/** `lease.lock` row. */
interface LeaseLockRow {
	holder: string;
	stale: number | bigint | string;
}

/** `lease.probe` row. */
interface LeaseProbeRow {
	host: string;
	pid: number | bigint | string;
	stale: number | bigint | string;
}

interface IndexRow {
	path: string;
	byte_len: number | bigint | string | null;
	mtime_ms: number | bigint | string;
}

/** `SpendQueries.read` row: a session row's size and time, beside its spend row's summary and time (null for none). */
interface SpendReadRow extends IndexRow {
	summary: string | null;
	spend_mtime: number | bigint | string | null;
}

/** `SpendQueries.rowsOf` row: a spend row, beside its session row's size and time (null where the path has none). */
interface SpendRow {
	path: string;
	summary: string;
	mtime: number | bigint | string;
	byte_len: number | bigint | string | null;
	mtime_ms: number | bigint | string | null;
}

/**
 * The cost a spend row's `summary`, kept with time `mtime`, publishes for a session row of `byteLen` bytes and time
 * `mtimeMs`: defined only when the summary decodes ({@link decodeSpendSummary}), its size is that byte length and
 * its time the row's. Anything else is a write since by a writer that publishes no summary: unknown.
 */
function boundSpend(
	summary: unknown,
	mtime: number | bigint | string | null,
	byteLen: number | bigint | string | null,
	mtimeMs: number | bigint | string | null,
): number | undefined {
	const spend = decodeSpendSummary(summary);
	if (spend === undefined || mtime === null || byteLen === null || mtimeMs === null) return undefined;
	return spend.size === rowCount(byteLen, "spend.byte_len") &&
		rowTime(mtime, "spend.mtime") === rowTime(mtimeMs, "spend.mtime_ms")
		? spend.cost
		: undefined;
}

/**
 * The title metadata columns of the session row a read takes them from, in
 * the statement that reads its bytes; null on a part's row.
 */
interface TitleColumns {
	title?: string | null;
	title_source?: string | null;
	title_updated_at?: string | null;
}

interface ColumnRow {
	column_name: string;
}

interface SizeRow {
	byte_len: number | bigint | string | null;
}

/** What one PostgreSQL append statement writes (see `SqlSessionStorageBackend.#pgAppendRows`). */
interface PgAppend {
	readonly path: string;
	/** The parts it inserts: each one's offset from where the bytes land, and its text. */
	readonly parts: ReadonlyArray<{ readonly offset: number; readonly content: string }>;
	/** The UTF-8 bytes of every part. */
	readonly len: number;
	readonly mtimeMs: number;
	readonly expectedSize: number | undefined;
	/** The spend summary that goes with the bytes ({@link SpendQueries}), set where the session row grows; none to leave the row. */
	readonly summary: string | undefined;
	/** The blobs the bytes name. */
	readonly named: ReadonlySet<string>;
	readonly allowGone: boolean;
	/** The start of the bytes, where a session header would be: read only for the id row rule. */
	readonly head: () => string;
}

/** `pgAppend` row. */
interface PgAppendRow {
	size: number | bigint | string | null;
	byte_len: number | bigint | string | null;
	locked: string[] | null;
	/**
	 * With `idRows`, for bytes that land past 0 within the header window: true when the statement's snapshot did
	 * not hold the session row it locked, so it applied no id row rule to them; null for bytes outside the window.
	 */
	stale?: boolean | null;
	/**
	 * With `idRows`, true where the statement applied no id row rule to the bytes: for bytes it read the header
	 * of, when it could not read a line the rule reads as `JSON.parse` does, or tell an id's length
	 * ({@link pgSessionHeader}), or the database is not encoded in UTF8; for bytes that landed at offset 0, when
	 * the store read no id for them.
	 */
	undecided?: boolean | null;
}

interface BusyTimeoutRow {
	timeout: number | bigint | string;
}

/** {@link READ_ONLY_SETTINGS} row. */
interface ReadOnlySettingsRow {
	setting: string;
	reset_val: string;
}

/** `titleRow` row: the session row's title columns and time. */
interface TitleRow extends TitleColumns {
	mtime_ms: number | bigint | string;
}

/** `readFull` row: kind 0 is the session row's own content, with its title and size, kind 1 a part. */
interface ContentRow extends TitleColumns, SizeRow {
	kind: number | string;
	start_offset: number | bigint | string;
	content: string;
}

/** `readSlices` row: kind 0 is the session row, with its title and size, kind 1 a part in the head window, kind 2 a part in the tail window. */
interface SliceRow extends TitleColumns, SizeRow {
	kind: number | string;
	start_offset: number | bigint | string;
	head: ArrayBufferView | null;
	tail: ArrayBufferView | null;
	/** How many bytes of the head window this row holds: the length of the very substring it projects. */
	head_want: number | bigint | string;
	/** The same for the tail window. */
	tail_want: number | bigint | string;
}

/** `readHeads` row: kind 0 is a session row, with its title, kind 1 a part in its head window. */
interface HeadRow extends TitleColumns, SizeRow {
	kind: number | string;
	path: string;
	/** Where in the batch the statement asked for `path`: `n` for `@p<n>`, projected from the row's own path. */
	slot: number | bigint | string;
	start_offset: number | bigint | string;
	head: ArrayBufferView | null;
	/** How many bytes of the head window this row holds: the length of the very substring it projects. */
	head_want: number | bigint | string;
}

/** `readFrom` row: kind 0 is the session row (with its size and title), kind 1 a part covering the window. */
interface ReadFromRow extends TitleColumns {
	kind: number | string;
	start_offset: number | bigint | string;
	byte_len: number | bigint | string | null;
	bytes: ArrayBufferView | null;
	/** How many bytes of the window this row holds: the length of the very substring it projects. */
	want: number | bigint | string;
}

/** `readRange` row: kind 0 is the session row, with its size, kind 1 a part overlapping the range. */
interface RangeRow {
	kind: number | string;
	/** 0 for the session row, a part's own `start_offset`. */
	start_offset: number | bigint | string;
	/** How many bytes of the range this row holds: the length of the very substring it projects. */
	want: number | bigint | string;
	bytes: ArrayBufferView | null;
	/** The session row's `byte_len`; `NULL` on a part's row. */
	size: number | bigint | string | null;
}

/**
 * `readChunksStart` row: `head` is the row's own content from the offset on,
 * `first_part` the start of the part the read starts at, -1 when there is none,
 * and `first_id` that part's row identity (a rowid on SQLite, as text past
 * 2^53, which a JavaScript number does not hold exactly; `xmin` as text on
 * PostgreSQL), null on MySQL or when there is no such part; the title
 * columns are the row's.
 */
interface ChunksStartRow extends TitleColumns {
	byte_len: number | bigint | string | null;
	content_len: number | bigint | string;
	head: ArrayBufferView | null;
	first_part: number | bigint | string;
	first_id: number | string | null;
	/** MySQL: the start of the session's last part (see `DialectQueries.readChunksStart`), null when there is none. */
	tail_part?: number | bigint | string | null;
	/** MySQL: the SHA-256 in hex of that part's start in decimal, ":" and its bytes. */
	tail_digest?: string | null;
	/**
	 * The session's first `@lead` bytes that the row's own content holds (empty when none are asked for); on a part's
	 * row, that part's bytes before `@lead`.
	 */
	lead_row: Uint8Array | null;
	/** 0 on the session's row; on a part's row, 1 plus the part's start (see `DialectQueries.readChunksStart`). */
	lead_at: number | bigint | string;
}

/**
 * `readParts` row: a part's start, its whole length in bytes, and its bytes within the page; on PostgreSQL, a part
 * the page holds whole as its text instead (see `DialectQueries.readParts`).
 */
interface PartRow {
	start_offset: number | bigint | string;
	len: number | bigint | string;
	// A driver answers a byte column with the view it chooses, which the client boundary keeps (`rowBytes`).
	bytes: ArrayBufferView | null;
	content?: string | null;
}

/** `stagedBytes` row. */
interface StagedPartRow {
	len: number | bigint | string;
}

/** `readChunksDigest` row: the digest in upper-case hex. */
interface ChunksDigestRow {
	digest: string;
}

/**
 * `readCover` row: the session's row (`k` `'s'`, with its size, time and title columns), or an item (`'h'`, `'r'`)
 * with its offset and its digest in hex, or on SQLite its bytes (see `DialectQueries.readCover`).
 */
interface CoverRow extends TitleColumns {
	k: string;
	o: number | bigint | string;
	byte_len: number | bigint | string | null;
	mtime_ms: number | bigint | string | null;
	d: string | Uint8Array | null;
}

/** `readCoverParts` row (SQLite): a part's start, and its bytes in the page's range, a slice of it or all of it. */
interface CoverSliceRow {
	start_offset: number | bigint | string;
	content: Uint8Array | null;
}

/** `partRowids.next` row: the rowid in decimal, or null when SQLite is to pick it (see `DialectQueries.partRowids`). */
interface RowidRow {
	next_rowid: string | null;
}

/** `PRAGMA data_version` row (SQLite). */
interface DataVersionRow {
	data_version: number | bigint | string;
}

/** What one pass of a chunked read read (see `SqlSessionStorageBackend.readChunks`), which the checks at its end compare. */
interface ChunksPass {
	/**
	 * MySQL: the digest of the head and of every part the pass read, each part whole, or up to the pass's limit
	 * where the part holds it (see `DialectQueries.readChunksDigest`).
	 */
	readonly digest?: Buffer;
	/** SQLite, the read's own pass: the SHA-256 of the bytes the pass yielded. */
	readonly hash?: Bun.CryptoHasher;
	/**
	 * SQLite, the pass with `hash`: the read's start mark (see
	 * `SqlSessionStorageBackend.#sqliteMark`), which the pass takes in the call
	 * queue's turn of its first query, right before it.
	 */
	mark?: string;
	/**
	 * MySQL, a read from inside the title slot (see `SqlSessionStorageBackend.readChunks`), while its
	 * snapshot transaction is open: that transaction, whose snapshot every statement of the pass reads.
	 * The check at the read's end runs after it ended, on the client. SQLite, the second check pass of a
	 * read's end (see `SqlSessionStorageBackend.#confirmChunks`): the store's connection, inside the read
	 * transaction that pass runs in, which holds the call queue.
	 */
	snapshot?: SqlSessionStorageTransaction;
	/**
	 * SQLite, the second check pass of a read's end: how long it may hold its read transaction
	 * ({@link SQL_READ_RETRY_HOLD_MS}), as a time of `performance.now()`, and whether the store abandoned it.
	 * A statement of the pass due past `until`, or after the store abandoned it, is not sent: the pass fails
	 * with a read conflict on `path`, so a pass abandoned at the bound sends nothing more ({@link pastHold}).
	 */
	hold?: { readonly path: string; readonly until: number; expired: boolean };
	/** The title metadata the first query read with the size: what the read's start record gives. */
	title?: SessionTitleUpdate;
	/** How many of the session's first bytes the read was asked for (`SessionStorage.readChunksWithHead`), if any. */
	readonly leadBytes?: number;
	/** Those bytes, as the first query read them with the size: the start record's head. */
	lead?: Buffer;
	/**
	 * MySQL: the session's last part as the first query saw it, its start and
	 * its {@link partDigest}, and whether the pass fetched it whole.
	 */
	tail?: { readonly start: number; readonly digest: Buffer; fetched: boolean };
	/** Bytes the pass yielded. */
	yielded: number;
	/** Where the parts the pass read start: the part it started in, or the end of the row's own content. */
	first: number;
	/** Where the bytes the pass fetched end: the end of the last part it read, or inside the part it reads. */
	next: number;
	/**
	 * The part the pass fetched only up to `next`, when its last page ended inside it: its start, its length as that
	 * page saw it, and, when the pass digests its parts, the {@link partHasher} of its bytes so far.
	 */
	part?: { readonly at: number; readonly len: number; readonly digest?: Bun.CryptoHasher };
	/**
	 * The queries whose bytes, or title, the pass yielded: the first one's head,
	 * or its title for a read from inside the title slot, and each page.
	 */
	sources: number;
	/**
	 * A read with no limit (see `SqlSessionStorageBackend.readChunks`): what it covered, which its start record gives
	 * and the pass fills as it fetches each item, before the item goes out.
	 */
	readonly cover?: SessionReadCover;
	/** Whether the pass reached its end: every byte to the size its first query read, with the checks of every page. */
	ended?: boolean;
}

/** `selectBlobs` row. */
interface BlobRow {
	sha256: string;
	content: ArrayBufferView;
	byte_len: number | bigint | string;
}

/** `blobDigests` row. */
interface BlobDigestRow {
	sha256: string;
	digest: string | ArrayBufferView;
}

/** A row with only a hash column. */
interface HashRow {
	sha256: string;
}

/** A row with only a path column. */
interface PathRow {
	path: string;
}

/** An id row (see `IdQueries`). */
interface IdRow {
	path: string;
	session_id: string;
}

/** The values a directory delete binds (see `DialectQueries.deleteStagedUnder`); a type, so it binds as statement values. */
type UnderDirectory = {
	/** The directory, with its final "/". */
	dir: string;
	/** Its length in characters. */
	len: number;
	/** The directory without its final "/": where its key range starts. */
	stem: string;
	/** The directory with its final "/" made "0": where its key range ends. */
	dir_end: string;
};

/** What `#lockSessionRowsForWrite` answers. */
interface LockedSessionRows {
	/** MySQL and MariaDB without `under`: the paths whose rows it locked, the only ones the caller changes. Elsewhere `undefined`. */
	present: ReadonlySet<string> | undefined;
	/**
	 * PostgreSQL, and MySQL with `under`: every row it locked, of the paths named and under the directory, the
	 * session rows the caller deletes. Elsewhere none.
	 */
	locked: readonly PathRow[];
}

/** A reference row. */
interface RefRow {
	path: string;
	sha256: string;
}

/** `selectBlobSizes` row. */
interface BlobSizeRow {
	sha256: string;
	byte_len: number | bigint | string;
}

/** `clockMs` row: the database's clock in milliseconds since the epoch. */
interface ClockRow {
	now_ms: number | bigint | string;
}

/** `blobAges` row: a row's stamp, and the database's clock as the statement read it. */
interface BlobAgeRow {
	sha256: string;
	created_ms: number | bigint | string;
	now_ms: number | bigint | string;
}

/**
 * The reading of the database's clock a blob sweep chose its candidates by: the clock, the grace, and this
 * process's monotonic time as it sent the reading and as the answer came (see {@link SqlSessionStorageBackend.sweepBlobs}).
 */
interface SweepClock {
	nowMs: number;
	graceMs: number;
	sentAt: number;
	readAt: number;
}

/**
 * How far two readings of the database's clock in one sweep may differ from the time this process measured
 * between them before the sweep takes them for a clock that moved, or for two clocks: rounding (MySQL reads
 * whole milliseconds, SQLite's `julianday` a double) and the drift of two clocks over a sweep are far less.
 */
const SWEEP_CLOCK_SLACK_MS = 1000;

/**
 * What one pass of the blob sweep did: the hashes it deleted, the parents it left whole for another pass, the
 * candidates a write claimed after the sweep chose them, and the rows whose age its clock readings disagreed on.
 */
interface SweptRows {
	deleted: string[];
	deferred: string[];
	claimed: number;
	unaged: number;
}

const DEFAULT_TABLE = "omp_session_files";
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,56}$/;
const DEFAULT_LEASE_TABLE = "omp_session_leases";
const LEASE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,55}$/;
/**
 * How long the database may take to delete a released lease row: PostgreSQL's
 * `statement_timeout` for that delete, and on MySQL and MariaDB how long the
 * release retries its `NOWAIT` lock of the row before it deletes it. A delete that
 * takes longer is rolled back, and the row expires on its own.
 */
const LEASE_RELEASE_BOUND_MS = 2000;
/** How much longer than {@link LEASE_RELEASE_BOUND_MS} a release waits for a database that does not answer at all. */
const LEASE_RELEASE_GRACE_MS = 250;
/**
 * How much longer than its own bound the exit release is given before postmortem stops waiting for it.
 * Without it the two deadlines are equal, and the exit path's warning survives only because `releaseHeld`
 * arms its timer synchronously, before postmortem arms its own: one `await` added ahead of that `withinBound`
 * would flip the order and lose the report this member exists to make.
 */
const LEASE_EXIT_RELEASE_MARGIN_MS = 500;
/**
 * A lease row whose heartbeat is this old or more, on the database clock, is deleted by the sweep of
 * expired leases (see `SqlSessionStorageBackend.sweepExpiredLeases`): a holder that lapsed for less, and
 * that nobody took over, keeps its claim.
 */
const LEASE_SWEEP_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * At most one sweep of expired leases runs in this long across every store of a database (its marker
 * row's heartbeat must be older to be taken), and each store that claims attempts one at most this often.
 */
const LEASE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** The lease table's row whose heartbeat records the last sweep of expired leases; never a session id (those are UUIDs). */
const LEASE_SWEEP_MARKER = "#omp-lease-sweep";
/** How long a sweep waits for another transaction's lock of its marker row (another store's sweep) before it gives the sweep up. */
const LEASE_SWEEP_LOCK_BOUND_MS = 2000;
/**
 * How long a claim waits on a write in flight if its caller set no wait:
 * PostgreSQL retries a busy advisory lock without queuing and bounds the
 * upsert's row lock with the remaining `lock_timeout`; on MySQL and MariaDB the claim retries its `NOWAIT`
 * lock of the row, and on MariaDB its insert's `SET STATEMENT
 * innodb_lock_wait_timeout`, in whole seconds. MySQL bounds no `INSERT`: a
 * claim's insert of a new row behind a write in flight from a store that
 * holds no claim (its fence's share lock on the row's gap) waits for the
 * server's `innodb_lock_wait_timeout`. An acquire with `waitMs` waits at
 * most what is left of that wait instead, so a write stalled for minutes
 * cannot stretch an open's 35 s. A claim that waited this long is refused,
 * the session held by the other process; a takeover still waits for a write
 * in flight that commits within it, and sees that write.
 */
const LEASE_CLAIM_LOCK_BOUND_MS = 5000;
/** Bound fence waits on lease locks, which either a heartbeat or a takeover can hold. */
const LEASE_FENCE_LOCK_BOUND_MS = 2000;
/**
 * The lock bound of the PostgreSQL heartbeat's first pass. Its rows are
 * taken `FOR UPDATE SKIP LOCKED`, so it never waits for a row lock; this
 * bounds the relation locks a statement still takes, which a concurrent
 * `ALTER TABLE` of the lease table can hold.
 *
 * It bounds no wait for a row. A wait for a row the first pass left behind
 * is bounded by {@link leaseWaitBoundMs}, from the beat's budget.
 * This value used to cap each such wait too, and the commonest holder of
 * such a row is the store's own content write, whose fence holds it
 * `FOR SHARE` until its `COMMIT`: a process whose one thread is starved
 * sends that `COMMIT` late, so the wait gave up after 500 ms while the beat
 * still had seconds of its budget, and the lease most of its expiry, left.
 *
 * It is no longer an idle-in-transaction bound either. Until INFRA-9191 the
 * heartbeat also set `idle_in_transaction_session_timeout` to this value and
 * then needed two more client round trips, its UPDATE and its `COMMIT`, so
 * any half second in which the process did not reach the socket let the
 * server end the transaction (SQLSTATE 25P03). Measured on the deployed
 * store on 2026-12-25, a store transaction's idle span between two
 * statements had a median of 0.246 s, a 90th percentile of 1.336 s and a
 * maximum of 9.707 s, every one of them waiting on the client. The
 * heartbeat now sends its whole transaction in one round trip, so it has no
 * such moment and needs no such bound.
 */
const LEASE_HEARTBEAT_RELATION_LOCK_BOUND_MS = 500;
/**
 * How old a lease row may be for a beat to leave it to the next one when
 * another transaction holds it, rather than wait for its lock now. The next
 * beat is one heartbeat interval away, so a row this beat defers must still be
 * inside its expiry then: the grace can be no larger than
 * `expiryMs - heartbeatMs`, the age past which one more interval would carry
 * the row past takeover. Within that ceiling it is half an interval, so a row
 * refreshed in the last half interval is left and an older one is waited for.
 *
 * Without the ceiling a holder could defer a row that would expire before its
 * next beat: a reviewer measured a 900 ms interval against a 1,000 ms expiry,
 * where half the interval (450 ms) exceeded the 100 ms margin and a contender
 * took a 348 ms-old claim at 1.017 s, one beat too late. Without the grace at
 * all a holder could skip its way past its expiry entirely: four locks of
 * 197-250 ms across four beats left `heartbeat_at` unchanged and a contender
 * took the lease at 40.085 s. The floor of 1 keeps the threshold positive when
 * the two timings are close.
 */
function leaseSkipGraceMs(expiryMs: number, heartbeatMs: number): number {
	return Math.max(1, Math.min(Math.floor(heartbeatMs / 2), expiryMs - heartbeatMs));
}
/** How long all of one beat's waits may take together, so a beat cannot delay the next one. */
function leaseWaitBudgetMs(heartbeatMs: number): number {
	return Math.max(1, Math.floor(heartbeatMs / 2));
}
/**
 * The least lock bound a beat's wait gets while that much of the beat's
 * budget is left: the fixed bound every wait had before the share, so no row
 * gets a shorter wait, and none is renewed less often, than under it. Without
 * it a share fell below the time a short lock is held: four rows locked
 * 400 ms at each first pass got 248 ms each and the most urgent one timed out
 * at every beat, and twenty rows locked 360 ms at the default timings got
 * 249 ms and the oldest aged to 50.5 s against a 30 s expiry, where the fixed
 * bound renewed both at every beat.
 */
const LEASE_WAIT_FLOOR_MS = 500;
/**
 * The lock bound of one of a beat's waits, from `leftMs`, what is left of the
 * beat's budget ({@link leaseWaitBudgetMs}), with `rowsLeft` rows still to be
 * waited for in this beat (this one included), `concurrency` of which run at
 * once: the larger of an equal share of `leftMs` among the TURNS those rows
 * take, `ceil(rowsLeft / concurrency)` of them, and
 * {@link LEASE_WAIT_FLOOR_MS} (or all of `leftMs` when less is left). At the
 * deployed pool, where one wait runs at a time, a turn is a row. A lone
 * row gets all that is left, and a wait whose lock clears early leaves the
 * rest of its bound to the rows after it. The beat caps a row's FIRST
 * attempt at the floor while other rows are still queued and gives a row
 * that spends it one more attempt at this bound, so one row's longer wait
 * costs no other row its early attempt. With more rows than the budget
 * holds floors, a row near the end of the queue may get no attempt in this
 * beat; the order of the queue rotates those across beats. Never less than
 * 1, so a statement always carries a valid bound.
 */
function leaseWaitBoundMs(leftMs: number, rowsLeft: number, concurrency: number): number {
	const turns = Math.max(1, Math.ceil(rowsLeft / Math.max(1, concurrency)));
	const share = Math.floor(leftMs / turns);
	return Math.max(1, share, Math.min(LEASE_WAIT_FLOOR_MS, Math.floor(leftMs)));
}
/**
 * A session id the heartbeat may write into its statements as a plain string
 * literal: no quote, no backslash, no control character. Canonical session
 * ids (`CANONICAL_SESSION_ID_RE`) all match.
 */
const LEASE_LITERAL_ID_RE = /^[\w.:@+=-]{1,512}$/;
/**
 * `sessionId` as a PostgreSQL `text` expression that reads the same whatever
 * `client_encoding`, `standard_conforming_strings` and `backslash_quote`
 * are: a plain literal when {@link LEASE_LITERAL_ID_RE} matches, whose
 * characters are ASCII, and else the id's UTF-8 bytes in hex, decoded and
 * converted on the server, which is ASCII too. Both read the same under
 * every encoding the server accepts from a client, all of which read the
 * ASCII range as ASCII. The id's own bytes cannot: the server converts a
 * whole simple-query message from the connection's `client_encoding` as it
 * reads it, before it runs any statement of that message, so the opening's
 * `SET LOCAL client_encoding = 'UTF8'` comes too late for the message it
 * travels in. A beat that wrote a non-ASCII id raw into that message under
 * `client_encoding = LATIN1` had each of its UTF-8 bytes read as one LATIN1
 * character, matched no row, and reported a lease it holds lost.
 * `pg_catalog` qualifies both functions, as the session lock's do, so a
 * function another login made in `public` is never picked.
 *
 * So every id the lease table can hold goes into the heartbeat's one
 * message, and no beat binds its values in statements of their own, which
 * left a moment between two statements for the server to end the
 * transaction for idleness. `undefined` for an id with a NUL, which no
 * PostgreSQL text holds. On a database whose own encoding cannot represent
 * the id the conversion raises, and the beat's statement fails: no lease row
 * there can hold such an id, so no claim of one exists.
 */
function pgLeaseIdLiteral(sessionId: string): string | undefined {
	if (LEASE_LITERAL_ID_RE.test(sessionId)) return `'${sessionId}'`;
	if (sessionId.includes("\0")) return undefined;
	const utf8 = Buffer.from(sessionId, "utf8").toString("hex");
	return `pg_catalog.convert_from(pg_catalog.decode('${utf8}', 'hex'), 'UTF8')`;
}
/**
 * Whether every one of `pending`, none of which rejects, has settled by
 * `deadlineAt` (a `performance.now()` time), waited for on no connection.
 */
async function settledBefore(pending: readonly Promise<void>[], deadlineAt: number): Promise<boolean> {
	const late = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => late.resolve(false), Math.max(0, deadlineAt - performance.now()));
	try {
		return await Promise.race([Promise.all(pending).then(() => true), late.promise]);
	} finally {
		clearTimeout(timer);
	}
}
/**
 * How long after the end of the beat's budget a write of a claim waits for
 * that beat's renewal of its row ({@link LeaseClaim.renewingUntil}): the
 * renewal's own lock bound ends with the budget, so this is the room its
 * answer gets to come back over the connection. Past it the write goes to
 * the server, where its fence waits behind the renewal's row lock under the
 * fence's own bound, so a connection that stops answering cannot hold the
 * session's writes, or `drain()`, for ever.
 */
const LEASE_GATE_GRACE_MS = 1_000;
/** How often a refused lease lock can be tried again in a fresh transaction. */
const NOWAIT_RETRY_MS = 50;
/** The first key of PostgreSQL's two-key advisory locks the claim and the fence of a session take (`'omp'`). */
const PG_SESSION_LOCK_CLASS = 0x6f6d70;
/**
 * A lease holder token, as `SqlSessionStorageBackend` makes it: 128 random bits in lower-case hex, of which the
 * first {@link STORE_TOKEN_CHARS} name the store and the rest the one acquisition that wrote the row.
 */
const HOLDER_RE = /^[0-9a-f]{32}$/;
/** How many leading hex digits of a holder token name the store (`SqlSessionStorageBackend`'s `#store`). */
const STORE_TOKEN_CHARS = 16;
/** A store's half of its holder tokens. */
const STORE_RE = /^[0-9a-f]{16}$/;

/**
 * An error the store itself constructs, whose message this repository wrote: a log may hold it, where a text
 * the driver, a pooler or a wrapped client wrote may not (see {@link storeErrorFields}). It usually carries no
 * SQLSTATE and no driver code, so without its message and its {@link StoreErrorReason} a log of it names no
 * cause at all.
 *
 * It is the one place that writes the store's message prefix: it is given the text after `SqlSessionStorage: `,
 * and omp/sql-store-error refuses the prefix spelled anywhere else.
 *
 * The marker is the TYPE, never the text: a convention a string can satisfy is not provenance, and a wrapped
 * client that worded its failure with this store's own opening would otherwise have its connection string
 * logged. Where the store calls one of its own helpers in another module, the call site wraps what it catches
 * in this, because the call site is what knows whose error it is.
 */
export class StoreError extends Error {
	constructor(
		message: string,
		readonly reason?: StoreErrorReason,
		options?: ErrorOptions,
	) {
		super(`SqlSessionStorage: ${message}`, options);
		this.name = "StoreError";
	}
}
/**
 * Another transaction held the lock a statement waited for past its bound:
 * PostgreSQL `lock_not_available` (SQLSTATE 55P03), MySQL and MariaDB
 * `ER_LOCK_WAIT_TIMEOUT` (errno 1205, also MariaDB's `NOWAIT` refusal), and
 * MySQL's `ER_LOCK_NOWAIT` (errno 3572).
 */
function isLockTimeoutError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const errno = "errno" in error ? error.errno : undefined;
	return errno === "55P03" || errno === 1205 || errno === 3572;
}

/**
 * Run `attempt`, one whole transaction that takes a lease lock with a MySQL
 * or MariaDB `NOWAIT` read, again from its start while a lock wait is
 * refused, until `boundMs` passed; the last refusal is thrown then. A
 * refusal is never retried inside its transaction: on MariaDB with
 * `innodb_rollback_on_timeout` ON a refused `NOWAIT` read (error 1205) rolls
 * the whole transaction back, so a statement sent after it would run on its
 * own, holding no lock (measured on MariaDB 11.4: `probes/rot-forms.ts`).
 * MySQL 8's refusal (error 3572) rolls back only the statement, with the
 * setting ON or OFF, but its waited 1205 rolls back the whole transaction
 * with it ON; the attempt is thrown away in every case. The client rolls the
 * attempt's transaction back, a no-op once the server did. `attempt` gets
 * the bound's deadline, for a statement that waits within it.
 */
async function retryLockRefusals<T>(boundMs: number, attempt: (deadline: number) => Promise<T>): Promise<T> {
	const deadline = performance.now() + boundMs;
	for (;;) {
		try {
			return await attempt(deadline);
		} catch (err) {
			if (!isLockTimeoutError(err) || performance.now() >= deadline) throw err;
			await Bun.sleep(NOWAIT_RETRY_MS);
		}
	}
}

/**
 * A write's fence met another transaction's lock of a lease row within the
 * fence's bound: the write's transaction is thrown away and runs again from
 * its start (see {@link retryLockRefusals}). Never leaves the store.
 */
class FenceLockRefused extends StoreError {
	constructor(readonly refusal: unknown) {
		super("a fence's lock read was refused within its bound", undefined, { cause: refusal });
	}
}

/**
 * A claim statement whose outcome is unknown (its write was sent and its connection ended before the answer), and
 * whose confirming read failed too (see `SqlSessionStorageBackend.#confirmClaim`): the claim is not held, and its
 * release deletes by its holder token whatever the statement may have left. Its `cause` is the claim statement's
 * error, whose codes the refusal names; never leaves the store.
 */
class ClaimUnconfirmedError extends StoreError {
	constructor(
		claimError: unknown,
		readonly confirmError: unknown,
	) {
		super("a claim whose outcome is unknown could not be confirmed", undefined, {
			cause: claimError,
		});
		this.name = "ClaimUnconfirmedError";
	}
}

/**
 * Whether the pass under `hold` (`ChunksPass.hold`) is past its bound or the store abandoned it; a pass found past
 * its bound stays abandoned.
 */
function pastHold(hold: NonNullable<ChunksPass["hold"]>): boolean {
	if (!hold.expired && performance.now() >= hold.until) hold.expired = true;
	return hold.expired;
}

/**
 * MySQL and MariaDB: a lock of a blob row taken with no read before found
 * no row, so at REPEATABLE READ it locked the gap where the row was (see
 * `#lockBlobRows`). Thrown at once, so the transaction ends and its locks
 * with it; the caller runs again without `hashes` (`#withBlobRows`). Never
 * leaves the store.
 */
class BlobRowGone extends StoreError {
	constructor(readonly hashes: readonly string[]) {
		super(`${hashes.length} blob row(s) went before their lock`);
	}
}

/**
 * `work`'s outcome, or `"timeout"` once `ms` passed without one: the caller
 * stops waiting and `work` runs on. The timer never keeps the process alive.
 */
function withinBound(work: Promise<void>, ms: number): Promise<"done" | "timeout"> {
	const { promise, resolve, reject } = Promise.withResolvers<"done" | "timeout">();
	const timer = setTimeout(() => resolve("timeout"), ms);
	timer.unref();
	work.then(
		() => {
			clearTimeout(timer);
			resolve("done");
		},
		(err: unknown) => {
			clearTimeout(timer);
			reject(err);
		},
	);
	return promise;
}

/** What {@link beforeDeadline} answers when the deadline passed first. */
const PAST_DEADLINE = Symbol("past deadline");

/**
 * `work`'s value when it comes before `deadline` (a `performance.now()` time), else {@link PAST_DEADLINE} once the
 * deadline has passed. `work` runs on: `late` gets its value when it comes after all (a reserved connection, given
 * back before anything is sent on it), and a rejection after the deadline is dropped. A rejection before it is
 * thrown. The timer never keeps the process alive.
 */
async function beforeDeadline<T>(
	work: Promise<T>,
	deadline: number,
	late: (value: T) => unknown,
): Promise<T | typeof PAST_DEADLINE> {
	const passed = Promise.withResolvers<typeof PAST_DEADLINE>();
	const timer = setTimeout(() => passed.resolve(PAST_DEADLINE), Math.max(0, deadline - performance.now()));
	timer.unref();
	try {
		const first = await Promise.race([work, passed.promise]);
		if (first !== PAST_DEADLINE && performance.now() < deadline) return first;
		void work.then(value => late(value)).catch(() => undefined);
		return PAST_DEADLINE;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * An acquire's wait ended while its holder lookup waited for a connection of the store's pool: the connection goes
 * back once it comes, nothing sent on it, and the claim is refused.
 */
class LeaseWaitOver extends StoreError {
	constructor() {
		super("an acquire's wait ended before its holder lookup had a connection");
	}
}

/**
 * `statement_timeout` for the rest of a PostgreSQL transaction, `@ms` milliseconds as text. The bound is a bound
 * value, so every bound sends one text: a text is one prepared statement on its connection while the connection lives.
 */
const PG_LOCAL_STATEMENT_TIMEOUT = statement(
	"postgres",
	"SELECT pg_catalog.set_config('statement_timeout', @ms, true)",
);

/**
 * The code {@link LeaseReleaseStopped} carries, so a log of the store's own designed stop is not read as a
 * server failure: no SQLSTATE and no driver code would leave it indistinguishable from one.
 */
const LEASE_RELEASE_STOPPED_CODE = "ERR_OMP_LEASE_RELEASE_STOPPED";
/**
 * A lease release a bound stopped (see {@link LeaseRelease}). Its message is written out here rather than held
 * in a constant, and it is a {@link StoreError}: both are what the row that keeps the set of store-authored
 * errors closed can see, and this class was an instance of the shape that row's own docstring names as
 * invisible to it.
 */
class LeaseReleaseStopped extends StoreError {
	readonly code = LEASE_RELEASE_STOPPED_CODE;

	constructor() {
		super("a lease release exceeded its deadline");
		this.name = "LeaseReleaseStopped";
	}
}

/**
 * Stops a lease release at a bound, its own or `releaseHeld`'s, and says whether there is anything to stop.
 *
 * On PostgreSQL the release stops even while it waits for a pool slot or a query reply: it sends nothing more,
 * and it starts the close of the connection it holds. The close is not awaited, so a close that never settles
 * cannot hold the caller (a session's close, an exclusive stop's `process.exit`) past the bound.
 *
 * A close does NOT establish that the transaction ended. PostgreSQL reads a gone client only where the backend
 * touches its socket — it polls for one otherwise only when `client_connection_check_interval` is set, which
 * defaults to 0 and which this store leaves alone — and a backend waiting for an advisory lock does no
 * frontend I/O of its own. A deferred trigger inside `COMMIT` may touch the socket, by raising a notice that
 * is sent and flushed, but one that only waits for a lock, as the store's own test holds it, does not.
 * `statement_timeout` does not bound that trigger either, since `finish_xact_command()` disables the timer
 * before `CommitTransactionCommand()` runs it. So a `DELETE` already sent may still commit after the caller
 * returned, and the only thing that keeps it from removing a newer claim's row is that it names the
 * acquisition that sent it (`LeaseClaim.holder`), which no later acquisition shares.
 *
 * On MySQL and MariaDB a stop closes nothing: the delete runs inside the client's own `transaction()`, which
 * holds its connection, and the store reserves a connection of a MySQL client for no lease step (a client it
 * accepts need not offer `reserve()` at all). Nor would a close add anything. The delete never waits on a row
 * lock (a refused `NOWAIT` read throws its attempt away, see {@link retryLockRefusals}), so what a stop meets is
 * a statement or a `COMMIT` already on the server, which a close cannot recall, and which removes only the row
 * of the acquisition that sent it, as on PostgreSQL. What the store does control it stops: the release starts
 * no further attempt, sends no further statement, and sends no `COMMIT`, since a transaction callback that
 * throws has the client roll its transaction back.
 */
class LeaseRelease {
	cancelled = false;
	/** Whether this stop has been reported, so one event gives an operator one line. */
	reported = false;
	/** PostgreSQL: the connection the release's transaction holds, which a stop closes. */
	reservation?: SqlSessionStorageReservedConnection;
	/**
	 * MySQL and MariaDB: whether the release's delete has had a connection, from its first attempt's first
	 * statement until the delete settles, its `NOWAIT` retries included: the client's `transaction()` holds it.
	 */
	deleting = false;
	#closing = false;

	constructor(readonly sessionId: string) {}

	/**
	 * Whether the release has begun its delete on a connection: what `releaseHeld`'s bound stops. A release that
	 * still waits for its claim's queued writes, or for a connection, has sent nothing.
	 */
	get connected(): boolean {
		return this.reservation !== undefined || this.deleting;
	}

	cancel(): void {
		this.cancelled = true;
		const reservation = this.reservation;
		if (!reservation || this.#closing) return;
		this.#closing = true;
		try {
			void reservation.close().catch(() => undefined);
		} catch {
			// Bun's own driver never throws here; a wrapped client that does leaves the connection to the pool.
		}
	}
}
/** Bytes of a session's head a claim reads to check that the path still holds that session. */
const SESSION_HEADER_PREFIX_BYTES = 64 * 1024;
/** How often a claim waiting for another holder's lease reads that lease again. */
const LEASE_WAIT_POLL_MS = 1000;
/** How often a SQLite claim tries a lock another process holds again, within {@link SQLITE_CLAIM_RELEASE_WINDOW_MS}. */
const SQLITE_CLAIM_RETRY_MS = 5;
/** How often a write waiting for its claim's heartbeat to be confirmed again looks. */
const LAPSE_POLL_MS = 50;
/**
 * Largest part a full write, or a batch of appends, stores: a batch's short
 * lines share a part and a long one spans several. A line appended alone is
 * one part of its own length.
 */
const PART_BYTES = 1024 * 1024;
/** The largest rowid SQLite has, 2^63 - 1 (see `DialectQueries.partRowids`). */
const SQLITE_MAX_ROWID = 2n ** 63n - 1n;
/**
 * Bytes the first page of a `readChunks` read spans, from the byte it starts
 * at. A reader that stops within this window (the Agent Hub roster's
 * metadata read stops after a transcript's first records) fetches about this
 * much plus the part the window ends in, and the head of the part it starts
 * in; each next page spans twice the last, up to {@link PAGE_SPAN_BYTES}, so
 * a whole read takes only a few more queries.
 */
const FIRST_PAGE_SPAN_BYTES = 1024 * 1024;
/**
 * Most bytes of the session one page returns: of a `readChunks` read
 * (`DialectQueries.readParts`) and of the SQLite cover check
 * (`DialectQueries.readCoverParts`). A chunked read's page holds the parts
 * that start in its span whole, and leaves a later part that would run past
 * this bound to the next page; a cover page is the session's bytes from
 * where the last one stopped up to this many further. A part longer than a
 * page (a line appended alone is one part of its own length) comes back cut
 * at the page's end, so a part of any length comes back in slices over the
 * pages its bytes span.
 */
const PAGE_SPAN_BYTES = 12 * 1024 * 1024;
/**
 * Characters MySQL's `path` columns hold (`VARCHAR(512)` in both tables).
 * PostgreSQL and SQLite store `path` as `TEXT`, with no such limit.
 */
const MYSQL_PATH_CHARS = 512;
/** Staging parts one transaction of a streamed full write inserts. */
const STAGING_PARTS_PER_TRANSACTION = 16;
/** Starts a staging path's suffix: `<staging prefix><epoch ms, STAGING_EPOCH_DIGITS wide>-<id>`. */
const STAGING_MARK = "#staging-";
/** Digits of the epoch in a staging path, fixed so that the names of one path sort by age. */
const STAGING_EPOCH_DIGITS = 13;
/** Characters a staging path adds to its prefix: the epoch, "-" and a 16-hex Snowflake id. */
const STAGING_ID_CHARS = STAGING_EPOCH_DIGITS + 1 + 16;
/**
 * The longest path whose staging path, `<path>#staging-<epoch>-<id>`, fits
 * MySQL's `path` column; a longer one stages under its hash (see
 * `#stagingPrefix`).
 */
const MYSQL_PLAIN_STAGING_CHARS = MYSQL_PATH_CHARS - STAGING_MARK.length - STAGING_ID_CHARS;
/**
 * Starts the staging prefix of a path longer than
 * {@link MYSQL_PLAIN_STAGING_CHARS} on MySQL, followed by the path's SHA-256
 * in hex and {@link STAGING_MARK}. No session path starts with "#".
 */
const HASHED_STAGING = "#omp-staging/";
/** Hashes one blob size read asks for. */
const BLOB_READ_BATCH = 100;
/**
 * Passes the blob sweep adds for the parents a pass left whole (N = 1). A
 * parent is left only when a part it lists came after the pass locked; the
 * next pass reads the list again before it locks, so it takes the parent and
 * every part in one pass in `sha256` order. One such pass ends every
 * deferral: the follow-up pass leaves no parent (see
 * {@link SqlSessionStorageBackend.sweepBlobs}).
 */
const SWEEP_FOLLOW_UPS = 1;
/** Paths one {@link SqlSessionStorageBackend.readHeads} statement reads the heads of. */
const HEAD_READ_BATCH = 100;
/** Paths one {@link SqlSessionStorageBackend.readSpend} statement reads: callers pass at most this many a call. */
const SPEND_READ_BATCH = 100;
/** Bytes one blob read asks for (a larger blob is read alone), so a read holds at most about this much at a time. */
const BLOB_READ_BYTES = 16 * 1024 * 1024;
/**
 * The reference row that marks the references table complete: a full backfill (`omp gc --blobs
 * --backfill-refs`) wrote the references of every stored session's blobs, so `gc` takes the blobs stored
 * sessions name from the table. Its reserved path is not a session's and the
 * dangling sweep skips it; its hash is no blob's.
 */
const REFS_COMPLETE_PATH = "#omp-refs-complete";
const REFS_COMPLETE_HASH = "0".repeat(64);
/**
 * Tries of one blob write before the transcript write waiting for it fails; the blob stays queued for the next.
 * An error whose repairs are spent ends them at once (see {@link SqlSessionStorageBackend.repairsSpent}).
 */
const BLOB_WRITE_ATTEMPTS = 3;
/** Wait before the second try of a blob write, doubled before each later one. */
const BLOB_RETRY_MS = 250;
/**
 * Rounds of insert and claim one blob row gets in one write (see `insertBlob`): a round ends without the row only
 * where a delete took it between the insert and the claim, so more than this is a delete taking it again each time.
 */
const BLOB_CLAIM_TRIES = 4;
/** Largest blob the table takes on PostgreSQL and SQLite (both bound one value near 1 GB). */
const MAX_BLOB_BYTES = 512 * 1024 * 1024;
/** Room in a MySQL packet for the insert's statement and its other values, beside the blob. */
const MYSQL_PACKET_HEADROOM = 1024 * 1024;
/**
 * The path prefix of a parted blob's references: a blob larger than one row
 * takes is stored as parts, each a blob row under its own hash, and the row
 * of its own hash lists them; `<prefix><hash>`, the parted blob's own
 * reference, references each part, so no sweep takes a part of a kept blob.
 */
const BLOB_PARTS_PATH = BLOB_PREFIX;
const SCHEMA_DOCS = 'docs/session.md ("SQL session storage")';
/** How the CLI opens the store with `createTable: false`, which a refusal to make a table names beside the option. */
const CREATE_TABLE_OFF = "OMP_SESSION_SQL_CREATE_TABLE=0";
/** `table a`, or `tables a, b and c` (for `noun` "table"): the tables or columns a refusal names. */
function nameList(noun: string, names: readonly string[]): string {
	if (names.length <= 1) return `${noun} ${names.join("")}`;
	return `${noun}s ${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
/** `a`, `a and b`, or `a, b and c`: words a refusal lists, such as the privileges a login lacks. */
function andList(words: readonly string[]): string {
	return words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}
/** How long a SQLite connection waits for another process's write lock, when the client sets no wait itself. */
const SQLITE_BUSY_TIMEOUT_MS = 5000;
/**
 * Longest a SQLite chunked read holds the read transaction of the second check pass at its end (see
 * `SqlSessionStorageBackend.#confirmChunks`). In rollback-journal mode, the mode the store leaves the file in, the
 * shared lock of that transaction makes every writer of the database file wait, a writer of another session
 * included, for as long as it is held. Past this bound the store abandons the pass, rolls the transaction back and
 * answers the read with {@link SessionReadConflictError}, which its caller reads again, so no write waits on a read
 * for much longer than this, save behind one statement already running when the bound passes: JavaScript cannot
 * cut a statement short, so a writer waits for that statement to return, and the pass is a read conflict all the
 * same, never a committed answer.
 */
const SQL_READ_RETRY_HOLD_MS = 250;
/** Attempts per write the database rolls back so that it can run again (see {@link isRetryableConflict}). */
const WRITE_ATTEMPTS = 5;
/**
 * Keeping deletes a store skips the record of the blobs it kept after one
 * failed, before it tries again (see `#recordKept`): a fault that passes
 * costs a bounded number of records, and one that lasts is retried rarely.
 */
const KEPT_PAUSE_DELETES = 64;
/**
 * How long a start-up waits for the kept table's own statements before it
 * runs without the record (see `#openKeptTable`). The statements they bound
 * on the server end themselves; this bounds the client's wait for an answer,
 * which a stalled transport, or a reply lost after the server finished, can
 * leave outstanding. It does not cancel a statement: it stops a store that is
 * otherwise ready from waiting on an optional table.
 */
const KEPT_OPEN_BOUND_MS = 10_000;

/** A session variable a statement's wait is bounded by, and the whole seconds a start-up sets it to. */
interface SessionWait {
	variable: string;
	seconds: number;
}

/**
 * The `SET`s that put `connection`'s own `waits` back as they are now (see
 * `#openKeptTable`); undefined when the read fails or a value is not whole
 * seconds, so the caller closes the connection rather than give it back with
 * a wait it changed.
 */
async function sessionWaitsNow(
	connection: SqlSessionStorageTransaction,
	waits: readonly SessionWait[],
): Promise<string[] | undefined> {
	if (waits.length === 0) return [];
	const read = `SELECT ${waits.map(({ variable }) => `@@SESSION.${variable} AS ${variable}`).join(", ")}`;
	try {
		const [row] = (await connection.unsafe(read)) as Array<Record<string, unknown> | undefined>;
		const sets: string[] = [];
		for (const { variable } of waits) {
			// A number, or a bigint or a string of digits, as the driver reads an integer; anything else fails the test.
			const seconds = String(row?.[variable] ?? "");
			if (!/^\d+$/.test(seconds)) return undefined;
			sets.push(`SET SESSION ${variable} = ${seconds}`);
		}
		return sets;
	} catch {
		return undefined;
	}
}

/** Send `statements` on `connection` in order: true when every one answered, false at the first that failed. */
async function runEach(connection: SqlSessionStorageTransaction, statements: readonly string[]): Promise<boolean> {
	try {
		for (const statement of statements) await connection.unsafe(statement);
		return true;
	} catch {
		return false;
	}
}

/**
 * Key of the PostgreSQL advisory lock every start-up statement takes (see
 * `#setup`): the ASCII bytes of "omp_sess" read as one big-endian 64-bit
 * integer, a value other users of advisory locks are unlikely to pick.
 */
const SETUP_LOCK_KEY = 0x6f6d705f73657373n;
/**
 * `default_transaction_read_only` of this PostgreSQL connection, read inside
 * each store write (see `#postgres`). `setting` is the session's own value;
 * the opening's `READ WRITE` does not change it. `reset_val` is the
 * default the backend session started from: what the database, the role, the
 * server or the backend connection's start parameters set. Three cases:
 * - `setting` on, `reset_val` off: a session set read-only over a default
 *   that is off. The store overrides it and writes.
 * - both on: the session keeps a read-only default. The store honours it and
 *   refuses with {@link READ_ONLY_REFUSAL}.
 * - `setting` off, `reset_val` on: a session turned such a default off. The
 *   store writes, as it did before it read this setting.
 * A transaction-mode pooler applies a client's start parameters and its
 * `connect_query` to the backend with `SET`, so they show as a session value,
 * which the store overrides.
 */
const READ_ONLY_SETTINGS = "SELECT setting, reset_val FROM pg_settings WHERE name = 'default_transaction_read_only'";
const READ_ONLY_REFUSAL =
	"this session keeps a read-only default (default_transaction_read_only = on) " +
	"that a database, role, server or connection-start setting gives it; the store overrides only " +
	"a read-only value that a session set over a default that is off, so nothing was written.";
/**
 * The part counts PostgreSQL's append statement is written for (see
 * `DialectQueries.pgAppend`): an append of `n` parts takes the smallest rung
 * that holds them, its other slots bound as NULL, so a connection prepares
 * at most these six texts of it. The statement carries parts only up to
 * {@link PG_APPEND_STATEMENT_BYTES}; the parts of a batch past that bound or
 * past the largest rung go in after the statement, one statement each.
 */
const PG_APPEND_RUNGS = [1, 4, 16, 64, 256, 1024] as const;
/**
 * Most bytes one PostgreSQL append statement binds as parts and named hashes
 * (see `#pgAppendRows`): 1 MiB under the most one message from a client may
 * hold, `PQ_LARGE_MESSAGE_LIMIT` (1 GiB less one byte), past which the server
 * ends the connection. The 1 MiB is for the rest of its Bind message: its
 * other values, and each value's length and format.
 */
const PG_APPEND_STATEMENT_BYTES = 1023 * 1024 * 1024;
/** The most one named hash takes in a bound array: its 64 hex digits, and its length or its quotes and comma. */
const PG_HASH_BOUND_BYTES = 68;
/**
 * Most levels of arrays and objects a line may nest for an append's statement
 * to parse it ({@link pgSessionHeader}). PostgreSQL parses JSON recursively,
 * on the server's stack, and fails the statement on a nesting past it:
 * measured on PostgreSQL 18 at the smallest `max_stack_depth`, 100 kB, 669
 * levels parse (as `json` or `jsonb`) and 670 do not. A real header nests a
 * few levels; a line nested deeper than this, up to
 * {@link MAX_SESSION_HEADER_NESTING}, is left to the store's own rule.
 */
const PG_HEADER_PARSE_NESTING = 64;
/**
 * The decimals `JSON.parse` reads as the double 1, both ends included: the
 * halfway points to the doubles on each side round to 1, whose last bit is
 * even. A title slot's `v` is 1 there, as `parseTitleSlotObject` reads it.
 */
const PG_DOUBLE_ONE = {
	low: "0.999999999999999944488848768742172978818416595458984375",
	high: "1.00000000000000011102230246251565404236316680908203125",
} as const;
/**
 * PostgreSQL, on a UTF8 database: whether the text expression `text` is at
 * most `units` UTF-16 code units long, as a JavaScript string counts it, where
 * the statement can tell without naming a character past U+FFFF (a constant
 * the planner would fold, and fail on, in any other database encoding): true
 * when its UTF-8 bytes are at most `units` (no character takes fewer bytes
 * than units), false when its characters are more (none takes fewer units
 * than one), and null between, which the statement answers as undecided.
 */
function pgUtf16Within(text: string, units: number): string {
	return `CASE WHEN octet_length(${text}) <= ${units} THEN true WHEN length(${text}) > ${units} THEN false END`;
}

/**
 * PostgreSQL: {@link storedSessionHeader} for a file whose bytes from offset
 * 0 are the text expression `text`, where the statement can read it as that
 * rule does, as a subquery of one row: `slot`, whether its first line is a
 * title slot (`parseTitleSlotLine`, its `v` compared as `JSON.parse` reads a
 * number, see {@link PG_DOUBLE_ONE}); `complete`, whether it holds the whole
 * header line (its first line, or its second past a title slot), its newline
 * within the first {@link SESSION_HEADER_PREFIX_BYTES} bytes; `sid`, the key
 * of the id that line names ({@link sessionIdRowKey}), null for none; and
 * `first_undecided` and `line_undecided`, whether the first line, or the
 * header line, is one the statement cannot read as `JSON.parse` does, or
 * names an id whose length it cannot tell ({@link pgUtf16Within}), so the
 * store applies the rule itself (see {@link DialectQueries.pgAppend}). The
 * one place an append's statement reads a header, and only on a UTF8
 * database, where `length` counts characters and `octet_length` UTF-8 bytes.
 *
 * A line within the window is read here as `jsonb` when its arrays and
 * objects nest at most {@link PG_HEADER_PARSE_NESTING} levels, brackets
 * counted outside its strings first, and `jsonb` takes it. A line nested more
 * than {@link MAX_SESSION_HEADER_NESTING} levels, or that is no JSON at all
 * (`json` refuses it), is no title slot and names no id, as in the rule. A
 * line nested between the two, or JSON that `jsonb` refuses (an escaped
 * U+0000 or lone surrogate, a number `numeric` cannot hold), is undecided.
 * No backslash is in a literal: `chr(92)` writes it. Each step is a subquery
 * of its own (`OFFSET 0` keeps the planner from folding it into the next), so
 * each line is read once.
 */
function pgSessionHeader(text: string): string {
	// A JSON string: a quote, then characters other than a quote or a backslash, or a backslash and the next one.
	const jsonString = `'"(?:[^"' || repeat(chr(92), 2) || ']|' || repeat(chr(92), 2) || '.)*"'`;
	// The nesting of `l.line`'s arrays and objects, brackets counted outside its strings, or 0 where it is surely no
	// deeper than PG_HEADER_PARSE_NESTING: a line no longer, or with no more opening brackets outside its strings.
	const depth =
		`CASE WHEN length(l.line) <= ${PG_HEADER_PARSE_NESTING} THEN 0 ELSE (SELECT CASE WHEN ` +
		`length(o.s) - length(translate(o.s, '[{', '')) <= ${PG_HEADER_PARSE_NESTING} THEN 0 ELSE ` +
		"(SELECT coalesce(max(r.depth), 0) FROM (SELECT sum(CASE WHEN c.ch IN ('[', '{') THEN 1 ELSE -1 END) " +
		"OVER (ORDER BY c.n) AS depth FROM string_to_table(regexp_replace(o.s, '[^][{}]', '', 'g'), NULL) " +
		"WITH ORDINALITY AS c (ch, n)) AS r) END " +
		`FROM (SELECT regexp_replace(l.line, ${jsonString}, '', 'g') AS s OFFSET 0) AS o) END`;
	// How the statement reads `line` (null for none), as `r`: `kind` 'jsonb' where it parses it, 'none' where the rule
	// finds no JSON in it, 'undecided' where only the store's rule can say; `j` the line parsed.
	const read = (line: string): string =>
		"(SELECT k.kind, CASE WHEN k.kind = 'jsonb' THEN CAST(k.line AS jsonb) END AS j FROM (SELECT l.line, " +
		"CASE WHEN l.line IS NULL THEN 'none' ELSE (SELECT CASE " +
		`WHEN d.depth > ${MAX_SESSION_HEADER_NESTING} THEN 'none' WHEN d.depth > ${PG_HEADER_PARSE_NESTING} ` +
		"THEN 'undecided' WHEN pg_input_is_valid(l.line, 'jsonb') THEN 'jsonb' " +
		"WHEN pg_input_is_valid(l.line, 'json') THEN 'undecided' ELSE 'none' END " +
		`FROM (SELECT ${depth} AS depth) AS d) END AS kind ` +
		`FROM (SELECT ${line} AS line OFFSET 0) AS l OFFSET 0) AS k) AS r`;
	const windowBytes = SESSION_HEADER_PREFIX_BYTES;
	const firstLine =
		`CASE WHEN n.nl1 > 0 AND octet_length(left(${text}, n.nl1)) <= ${windowBytes} ` +
		`THEN left(${text}, n.nl1 - 1) END`;
	// The second line, read when a title slot comes first and the line is whole.
	const secondLine = `CASE WHEN f.slot AND c.complete THEN substr(${text}, a.at, b.nl - 1) END`;
	return (
		"(SELECT f.slot, c.complete, f.kind = 'undecided' AS first_undecided, " +
		"g.kind = 'undecided' OR s.unsure AS line_undecided, s.sid " +
		`FROM (SELECT strpos(${text}, chr(10)) AS nl1) AS n, ` +
		// The first line, when it ends within the window: a title slot moves the header line to the second.
		"LATERAL (SELECT r.kind, r.j, coalesce(jsonb_typeof(r.j) = 'object' " +
		`AND r.j->'type' = '"${SESSION_TITLE_SLOT_ENTRY_TYPE}"' AND CASE WHEN jsonb_typeof(r.j->'v') = 'number' ` +
		`THEN CAST(r.j->'v' AS numeric) BETWEEN ${PG_DOUBLE_ONE.low} AND ${PG_DOUBLE_ONE.high} END ` +
		"AND jsonb_typeof(r.j->'title') = 'string' AND jsonb_typeof(r.j->'updatedAt') = 'string' " +
		"AND jsonb_typeof(r.j->'pad') = 'string' " +
		`AND (r.j->'source' IS NULL OR r.j->'source' IN ('"auto"', '"user"')), false) AS slot ` +
		`FROM ${read(firstLine)} OFFSET 0) AS f, ` +
		"LATERAL (SELECT CASE WHEN f.slot THEN n.nl1 + 1 ELSE 1 END AS at OFFSET 0) AS a, " +
		`LATERAL (SELECT strpos(substr(${text}, a.at), chr(10)) AS nl OFFSET 0) AS b, ` +
		`LATERAL (SELECT b.nl > 0 AND octet_length(left(${text}, a.at + b.nl - 1)) <= ${windowBytes} ` +
		"AS complete OFFSET 0) AS c, " +
		// The header line: the first line, read above, or the second past a title slot.
		"LATERAL (SELECT CASE WHEN f.slot THEN r.kind ELSE f.kind END AS kind, " +
		`CASE WHEN f.slot THEN r.j ELSE f.j END AS j FROM ${read(secondLine)} OFFSET 0) AS g, ` +
		// The id the header line names, and whether it is one whose length the statement cannot tell.
		"LATERAL (SELECT CASE WHEN length(i.id) > 0 AND i.within " +
		"THEN translate(i.id, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') END AS sid, " +
		"i.id IS NOT NULL AND length(i.id) > 0 AND i.within IS NULL AS unsure " +
		`FROM (SELECT x.id, ${pgUtf16Within("x.id", MAX_STORED_SESSION_ID_CHARS)} AS within ` +
		"FROM (SELECT CASE WHEN jsonb_typeof(g.j) = 'object' AND g.j->'type' = '\"session\"' " +
		"AND jsonb_typeof(g.j->'id') = 'string' THEN g.j->>'id' END AS id) AS x) AS i OFFSET 0) AS s)"
	);
}
/**
 * The text {@link PG_READ_ONLY_CHECK} casts to an integer on a read-only
 * default the session keeps. Its error, SQLSTATE 22P02, quotes the text in
 * every message language, so it tells the check's refusal from any other;
 * the store throws {@link READ_ONLY_REFUSAL} in its place.
 */
const PG_READ_ONLY_MARK = "omp_read_only_default";
/**
 * {@link READ_ONLY_SETTINGS} as a statement that fails on a read-only
 * default the session keeps (both `setting` and `reset_val` on): it casts
 * {@link PG_READ_ONLY_MARK} to an integer there, and `'0'` otherwise. An
 * append's first round trip sends it after its opening and before its
 * fence, so that refusal comes before the fence runs, as it does where the
 * read is a round trip of its own. It uses no procedural language, which a
 * login may not be allowed, and the text it casts comes from the row, so
 * the planner folds no cast that would fail. Written with no `"; "`, the
 * separator of the statements of one simple query.
 */
const PG_READ_ONLY_CHECK =
	"SELECT CAST(CASE WHEN setting = 'on' AND reset_val = 'on' " +
	`THEN '${PG_READ_ONLY_MARK}' ELSE '0' END AS integer) FROM pg_catalog.pg_settings ` +
	"WHERE name = 'default_transaction_read_only'";
/** Why `init()` refuses a PostgreSQL client that has no `reserve()` (see {@link SqlSessionStorageReservedConnection}). */
const PG_NO_RESERVE =
	"a PostgreSQL client must provide reserve(), which Bun.SQL does: " +
	"the store runs each transaction on one reserved connection";
/** The warning of each PostgreSQL connection the store closes because no transaction can repair it (see `#postgres`). */
const PG_REPAIR_WARNING = "SqlSessionStorage closed a PostgreSQL connection it cannot repair";
/** What a SQLite transaction whose ROLLBACK failed too reports, before the fate of its connection (see `#sqliteRollbackFailure`). */
const SQLITE_ROLLBACK_FAILED = "a SQLite transaction failed and its ROLLBACK failed too";
/** The operation a PostgreSQL transaction of the store runs for, as {@link PG_REPAIR_WARNING} names it. */
type PgOperation =
	| "open"
	| "loadIndex"
	| "readFull"
	| "readSlices"
	| "readHeads"
	| "readSpend"
	| "readFrom"
	| "readRange"
	| "readChunks"
	| "readCover"
	| "writeFull"
	| "writeFullStream"
	| "append"
	| "appendBatch"
	| "updateSessionTitle"
	| "remove"
	| "move"
	| "findPathsById"
	| "findPathsByIdPrefix"
	| "claim"
	| "heartbeat"
	| "release"
	| "claimHolder"
	| "leaseSweep"
	| "blob.insert"
	| "blob.sizes"
	| "blob.read"
	| "blob.wrong"
	| "blob.repair"
	| "blob.reference"
	| "blob.sweep"
	| "blob.mark"
	| "tree.read"
	| "tree.write";
/**
 * The lease steps among {@link PgOperation}. Their logs name a failure by its codes and never by a message the
 * store did not write; {@link PG_REPAIR_WARNING} fires inside `#postgres`, which every lease step routes
 * through, so it keeps its `sqlstate` and `message` pair for every other operation and drops it for these. A
 * release does reach it: a `42501` there answered with four of those warnings. The message an operation keeps is
 * a held client error's (see {@link heldErrorsClient}): the driver's codes, never its text.
 */
const PG_LEASE_OPERATIONS: Partial<Record<PgOperation, true>> = {
	claim: true,
	heartbeat: true,
	release: true,
	claimHolder: true,
	leaseSweep: true,
};
/** The SQLSTATE of a PostgreSQL server error (Bun's `errno`), or `undefined` for any other error. */
function pgSqlstate(error: unknown): string | undefined {
	if (!(error instanceof Error)) return undefined;
	const errno = "errno" in error ? error.errno : undefined;
	return typeof errno === "string" ? errno : undefined;
}
/** Bun's own code of an error (`ERR_POSTGRES_…`), or `undefined`. */
function pgErrorCode(error: unknown): string | undefined {
	if (!(error instanceof Error)) return undefined;
	const code = "code" in error ? error.code : undefined;
	return typeof code === "string" ? code : undefined;
}
/**
 * Why a failed store step failed, where its SQLSTATE and the driver's code do not say: a closed vocabulary the
 * store writes, never text from a driver, a pooler or a server. PostgreSQL answers a statement the server gave
 * up on and a statement somebody cancelled with one SQLSTATE (57014) and one Bun code
 * (`ERR_POSTGRES_SERVER_ERROR`), and they call for different work: `statement-timeout` for the query's own
 * latency or a lock it waited on, `cancel-request` for who sent the cancel. `transaction-timeout` and
 * `recovery-conflict` come under SQLSTATEs of their own (see {@link pgCancelReason}). `cancelled` is a cancel
 * the store could not place, which a server whose `lc_messages` is not English gives: the field then says the
 * statement was cancelled and no more, which is what the store knows.
 */
type StoreErrorReason =
	| "statement-timeout"
	| "transaction-timeout"
	| "cancel-request"
	| "recovery-conflict"
	| "cancelled"
	| "read-only-default";
/**
 * PostgreSQL's own `canceling statement due to …` messages, matched WHOLE. PostgreSQL 17's transaction
 * deadline is not among them: it reports 25P04 and words it `terminating connection due to transaction
 * timeout`, so {@link pgCancelReason} answers it by its SQLSTATE and reads no message at all. A message a
 * pooler or a wrapped client
 * reworded falls through to `cancelled` instead of being read as one of these: naming the wrong cause sends an
 * operator to the wrong place, which is worse than naming none. A translated message falls through the same
 * way.
 */
const PG_CANCEL_MESSAGES: ReadonlyArray<readonly [RegExp, StoreErrorReason]> = [
	[/^canceling statement due to statement timeout$/i, "statement-timeout"],
	[/^canceling statement due to user request$/i, "cancel-request"],
	[/^canceling statement due to conflict with recovery$/i, "recovery-conflict"],
];
/**
 * {@link StoreErrorReason} of a cancel PostgreSQL reports, or `undefined` for any other failure. It answers
 * three SQLSTATEs, because PostgreSQL reports its cancels under three: `57014` for a statement timeout and for
 * `pg_cancel_backend`, `25P04` for PostgreSQL 17's `transaction_timeout`, and `40001` for a standby that
 * cancelled a statement conflicting with its replay — which it shares with an ordinary serialization failure,
 * so only the server's own message tells the two apart, and a `40001` whose message is anything else keeps no
 * reason, since its SQLSTATE already says what it is.
 */
function pgCancelReason(error: Error, sqlstate: string | undefined): StoreErrorReason | undefined {
	if (sqlstate === "25P04") return "transaction-timeout";
	if (sqlstate !== "57014" && sqlstate !== "40001") return undefined;
	const message = driverText(error).trim();
	for (const [pattern, reason] of PG_CANCEL_MESSAGES) if (pattern.test(message)) return reason;
	return sqlstate === "57014" ? "cancelled" : undefined;
}
/**
 * How many errors {@link storeErrorFields} reads of one failure at most, in all: its cause chain and the errors it
 * holds share this one budget.
 */
const STORE_ERROR_FIELDS_ERRORS = 64;
/**
 * What a log of a failed store step tells of `error`: its SQLSTATE (PostgreSQL's `errno`, MySQL's `sqlState`),
 * Bun's error code and its {@link StoreErrorReason}, from `error` or the first error of its `cause` chain that
 * has any of them, the message of the first {@link StoreError} on that chain, and under `errors` the message of
 * every other StoreError the failure holds: on the chain, in each AggregateError's own `errors` (`Promise.any`
 * rejects with one, of what it was given), and in their causes and errors in turn, in the order a walk depth
 * first meets them. Each error is read once, so a cycle ends the walk, and at most
 * {@link STORE_ERROR_FIELDS_ERRORS} are read in all, the chain's included. Never another message: a pooler's or
 * a wrapped client's text can quote the connection string it tried, and the logger writes what it is given.
 *
 * @internal Exported for its tests.
 */
export function storeErrorFields(error: unknown): {
	sqlstate: string | null;
	code: string | null;
	reason: StoreErrorReason | null;
	message?: string;
	errors?: string[];
} {
	// The outermost error this repository wrote, if any: it gives the message and, where it has one, the
	// reason. The walk does NOT stop at it — a store wrapper such as FenceLockRefused carries the driver's
	// error as its cause, and hiding that cause's SQLSTATE would lose the 55P03 recovery reads.
	let ours: StoreError | undefined;
	/** The first codes in the chain, which may be above or below the store's own error. */
	let codes: { sqlstate: string | null; code: string | null; reason: StoreErrorReason | null } | undefined;
	// The chain is read to its end: a coded wrapper can carry a store refusal as its cause, and a store refusal a
	// coded driver error as its. `read` is the whole failure's budget: the chain's errors count once, and the walk
	// below reads them again at no cost.
	const read = new Set<Error>();
	let at: unknown = error;
	while (at instanceof Error && !read.has(at) && read.size < STORE_ERROR_FIELDS_ERRORS) {
		read.add(at);
		const sqlState = "sqlState" in at && typeof at.sqlState === "string" ? at.sqlState : undefined;
		const sqlstate = pgSqlstate(at) ?? sqlState;
		const code = pgErrorCode(at);
		if (ours === undefined && at instanceof StoreError) ours = at;
		if (codes === undefined && (sqlstate !== undefined || code !== undefined)) {
			codes = { sqlstate: sqlstate ?? null, code: code ?? null, reason: pgCancelReason(at, sqlstate) ?? null };
		}
		at = at.cause;
	}
	// Every other store refusal the failure holds, however deep: an AggregateError's member can be another
	// AggregateError (`Promise.any` of `Promise.any`), or a wrapper whose cause is the refusal.
	const held: string[] = [];
	const visited = new Set<Error>();
	const next: unknown[] = [error];
	while (next.length > 0) {
		const each = next.pop();
		if (!(each instanceof Error) || visited.has(each)) continue;
		if (!read.has(each)) {
			if (read.size >= STORE_ERROR_FIELDS_ERRORS) continue;
			read.add(each);
		}
		visited.add(each);
		if (each instanceof StoreError && each !== ours) held.push(each.message);
		const inner: unknown[] = each instanceof AggregateError && Array.isArray(each.errors) ? each.errors : [];
		next.push(each.cause);
		for (let index = Math.min(inner.length, STORE_ERROR_FIELDS_ERRORS) - 1; index >= 0; index--) {
			next.push(inner[index]);
		}
	}
	const fields = {
		...(codes ?? { sqlstate: null, code: null, reason: null }),
		...(held.length > 0 ? { errors: held } : {}),
	};
	if (!ours) return fields;
	return { ...fields, reason: ours.reason ?? fields.reason, message: ours.message };
}
/**
 * What a lease fence's refusal hands its caller as the cause: the held client error itself (see
 * {@link heldErrorsClient}; the same object, as every client error reaches the store held). It keeps the SQLSTATE
 * and the driver code, which recovery reads (`isPostgresLeaseFenceTimeout` matches `cause.errno === "55P03"`), and
 * the driver's own error as its `driverError`, which no message, `Bun.inspect()` or log line prints. The outer
 * message is the store's own, but a consumer that prints a cause chain renders the inner one, and `Bun.inspect()`
 * does: that one names the codes alone.
 */
function leaseFenceCause(error: unknown): Error {
	return SqlDriverError.of(error);
}
/** Whether `error` is {@link PG_READ_ONLY_CHECK}'s refusal. */
function isPgReadOnlyRefusal(error: unknown): boolean {
	return pgSqlstate(error) === "22P02" && error instanceof Error && driverText(error).includes(PG_READ_ONLY_MARK);
}
/**
 * What a failure leaves of a PostgreSQL transaction of the store (see
 * `#postgres`): `unopened` before the opening's answer, `open` in the
 * transaction, `over` once an append's first round trip failed after `BEGIN`
 * and the store's `COMMIT` ended the transaction, `ended` when the
 * connection ended in an append's first round trip, which committed nothing,
 * and `refused` when it ended there with the read-only check's refusal.
 */
type PgTransactionState = "unopened" | "open" | "over" | "ended" | "refused";
/**
 * Where an error in answer to an append's first round trip (see `#postgres`)
 * leaves its transaction. The read-only check's refusal is read first: it is
 * the store's own, today's read-only refusal, never an ended connection to
 * run again, though under `exit_on_error` it arrives as a `FATAL` that ended
 * the connection (`refused`). Otherwise a `FATAL` (a backend the server ended
 * with `pg_terminate_backend`, a shutdown or an idle session timeout, a
 * pooler's own end of a connection such as PgBouncer's `08P01` on
 * `query_wait_timeout`) and a connection that closed with no answer are
 * `ended`: the first round trip commits nothing, so nothing of the append is
 * left behind. Any other server error, which may have left the connection
 * open, makes the store send `COMMIT`: in the transaction block the error
 * aborted it ends the block, and PostgreSQL answers `ROLLBACK` (`over`:
 * `BEGIN` had run, and the error is the opening's `SET LOCAL`'s, the
 * read-only check's or the fence's); with no block open it answers `COMMIT`
 * (`unopened`: the error answered `BEGIN` itself, as a pooler's own refusal
 * does). A connection that cannot run that `COMMIT` has ended too (`ended`,
 * or `refused` after the check's refusal). SQLSTATE 25006 or 42501, which
 * close the connection wherever they come from, and an error that is neither
 * the server's nor a closed connection's are `open`: handled as errors after
 * an opening.
 */
async function pgFirstRoundTripEnd(
	reserved: SqlSessionStorageReservedConnection,
	error: unknown,
): Promise<PgTransactionState> {
	const sqlstate = pgSqlstate(error);
	if (sqlstate === undefined) return pgErrorCode(error) === "ERR_POSTGRES_CONNECTION_CLOSED" ? "ended" : "open";
	const refused = isPgReadOnlyRefusal(error);
	if (error instanceof Error && "severity" in error && (error.severity === "FATAL" || error.severity === "PANIC")) {
		return refused ? "refused" : "ended";
	}
	if (sqlstate === "25006" || sqlstate === "42501") return "open";
	try {
		const ended = await reserved.unsafe("COMMIT");
		return ended.command === "ROLLBACK" ? "over" : "unopened";
	} catch {
		return refused ? "refused" : "ended";
	}
}
const utf8Decoder = new TextDecoder("utf-8");
/** A read from an offset: a U+FEFF there is the text's own character, not a byte order mark. */
const utf8DecoderKeepingBom = new TextDecoder("utf-8", { ignoreBOM: true });
/**
 * Most bytes one `readFrom` piece asks for: PostgreSQL's substr takes integer
 * lengths, and no stored value reaches it (a value is at most 1 GB there).
 */
const MAX_PIECE_BYTES = 0x7fff_ffff;

/** What `readFrom` binds for one window, and a chunked read its row's piece: see {@link readFromBounds}. */
interface ReadFromBounds {
	offset: number;
	end: number;
	take: number;
	row_from: number;
}

/**
 * The bounds `readFrom` binds for a window from byte `offset` of at most
 * `maxBytes` bytes (to the end without them), both whole numbers, the
 * offset signed: `take`, the bytes each piece reads and the window holds;
 * `end`, at or past which no part is read; and `row_from`, the session row's
 * 1-based position of `offset`, clamped where the row cannot reach. A
 * chunked read (`readChunks`) takes `take` and `row_from` for the row's own
 * bytes its first query and its MySQL digest read.
 */
function readFromBounds(offset: number, maxBytes: number | undefined): ReadFromBounds {
	const take = Math.min(maxBytes ?? MAX_PIECE_BYTES, MAX_PIECE_BYTES);
	return {
		offset,
		end: maxBytes === undefined ? Number.MAX_SAFE_INTEGER : Math.min(offset + take, Number.MAX_SAFE_INTEGER),
		take,
		row_from: Math.min(offset, MAX_PIECE_BYTES - 1) + 1,
	};
}

/** Tail of one SQLite database's call queue; see {@link sqliteQueue}. */
interface SqliteQueue {
	tail: Promise<void>;
}

const sqliteFileQueues = new Map<string, SqliteQueue>();
const sqliteClientQueues = new WeakMap<SqlSessionStorageClient, SqliteQueue>();

/**
 * Whether a SQLite `filename` opens a database that only its own connection
 * sees: `":memory:"`, an in-memory database, or `""`, a private temporary one
 * that SQLite deletes when the connection closes. No other connection can
 * open it, so none can commit to it.
 */
function isPrivateSqliteDatabase(filename: unknown): boolean {
	return filename === "" || filename === ":memory:";
}

/**
 * The call queue every store in this process shares for `client`'s database.
 * Bun's SQLite adapter runs each client's statements on one connection, so a
 * statement issued while another call's transaction is open would join that
 * transaction. And SQLite's busy wait blocks the thread: a client of a file
 * waiting for a lock that another client in this process holds freezes the
 * process for the whole busy timeout, then fails. So calls queue per database
 * file, by its identity ({@link sqliteFileIdentity} of `options.filename`,
 * which `Bun.SQL` sets), so two spellings of one file share a queue, and the
 * busy wait only ever waits on other processes. Private databases
 * ({@link isPrivateSqliteDatabase}), and wrappers that hide
 * `options.filename`, queue per client object.
 *
 * `filename` is that field as the store read it, through its client boundary
 * (see `heldErrorsClient`). `client` is the raw client, and only a key here:
 * the queue of a client object is found by its identity, so stores that share
 * one client share it, and nothing of the client is read or called.
 */
function sqliteQueue(client: SqlSessionStorageClient, filename: unknown): SqliteQueue {
	if (typeof filename !== "string" || isPrivateSqliteDatabase(filename)) {
		let queue = sqliteClientQueues.get(client);
		if (!queue) {
			queue = { tail: Promise.resolve() };
			sqliteClientQueues.set(client, queue);
		}
		return queue;
	}
	const key = sqliteFileIdentity(path.resolve(filename), true);
	let queue = sqliteFileQueues.get(key);
	if (!queue) {
		queue = { tail: Promise.resolve() };
		sqliteFileQueues.set(key, queue);
	}
	return queue;
}

/** Slots of {@link SqliteWrites.slots}: a client keeps this many write counts, however many paths it writes. */
const SQLITE_WRITE_SLOTS = 1024;

/**
 * SQLite: the writes one client made that can change the bytes of a session
 * path. A chunked read compares them, with `PRAGMA data_version`, before its
 * first query and at its end (see `SqlSessionStorageBackend.readChunks`). The
 * pragma moves when another connection, of this process or another, commits
 * to the database file, and never for the connection's own commits; these
 * counts cover those. A write counts in the slot of its path
 * ({@link sqliteWriteSlot}), one of {@link SQLITE_WRITE_SLOTS}, so the counts
 * hold the same memory however many paths a process writes in its life. Two
 * paths that share a slot only cause extra check passes of a read (at most
 * two), never a missed one: a parent's appends make its subagents' reads check again only
 * when their paths share a slot. A slot's count wraps at 2^32, which makes a
 * read's end mark equal its start mark only when 2^32 writes of its slot land
 * between them. A directory delete, which can change every path under the
 * directory, counts once for every path.
 */
interface SqliteWrites {
	/** Writes that can change every path: directory deletes. */
	every: number;
	/** Writes of the paths of each slot: appends, full writes and the swaps of staged ones, deletes, both paths of a rename. */
	readonly slots: Uint32Array;
}

/** The slot of {@link SqliteWrites.slots} that counts the writes of `path`. */
function sqliteWriteSlot(path: string): number {
	return Bun.hash.xxHash32(path) % SQLITE_WRITE_SLOTS;
}

/** {@link SqliteWrites} by client: a store has one client, and stores that share a client share its connection. */
const sqliteClientWrites = new WeakMap<SqlSessionStorageClient, SqliteWrites>();

/**
 * The write counts of `client`'s connection (see {@link SqliteWrites}), shared by every store on that client. `client`
 * is the raw client, and only a key: its counts are found by its identity, and nothing of it is read or called.
 */
function sqliteWrites(client: SqlSessionStorageClient): SqliteWrites {
	let writes = sqliteClientWrites.get(client);
	if (!writes) {
		writes = { every: 0, slots: new Uint32Array(SQLITE_WRITE_SLOTS) };
		sqliteClientWrites.set(client, writes);
	}
	return writes;
}

/**
 * A SQLite database file's identity, which its call queue and its claims' OS
 * locks are keyed by: its device and inode, so every spelling of one file (a
 * symlink, a hard link, another mount of it) gives one key, where a resolved
 * path, or a real path, would still give a hard link or a second mount a key
 * of its own. With `create`, a file that does not exist yet is made first,
 * empty, which SQLite reads as an empty database: an `open` with `O_CREAT`
 * that takes no SQLite lock and needs no call through the queue the key is
 * for, so stores that open the file before any of them wrote it meet one key
 * at once, and no queue is ever re-keyed. Its resolved path when the file
 * cannot be read or made.
 */
function sqliteFileIdentity(file: string, create: boolean): string {
	try {
		let stat: fs.BigIntStats;
		try {
			stat = fs.statSync(file, { bigint: true });
		} catch (err) {
			if (!create || !(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
			fs.closeSync(fs.openSync(file, "a"));
			stat = fs.statSync(file, { bigint: true });
		}
		return `sqlite-inode:${stat.dev}:${stat.ino}`;
	} catch {
		return `sqlite:${file}`;
	}
}

/** `client` is the store's own, behind its boundary (see `heldErrorsClient`), so its read of `options.adapter` is held. */
function detectAdapter(client: SqlSessionStorageClient): SqlSessionStorageAdapter {
	const adapter: unknown = client.options?.adapter;
	// A primitive converts without running any code. An object's conversion is the client's own code, which can
	// throw the client's text where nothing holds it, so an object reports no dialect.
	const reported =
		typeof adapter === "object" || typeof adapter === "function" ? "" : String(adapter ?? "").toLowerCase();
	if (reported === "postgres" || reported === "postgresql" || reported === "pg") return "postgres";
	if (reported === "mysql" || reported === "mariadb") return "mysql";
	if (reported === "sqlite" || reported === "sqlite3") return "sqlite";
	throw new StoreError(
		`unable to infer adapter from client.options.adapter=${JSON.stringify(reported)}. ` +
			`Pass an explicit \`adapter\` option ("postgres" | "mysql" | "sqlite").`,
	);
}

/**
 * Render `@name` markers as the dialect's placeholders: numbered and reused
 * on PostgreSQL (`$1`) and SQLite (`?1`), one positional `?` per use on MySQL.
 */
function statement(adapter: SqlSessionStorageAdapter, template: string): Statement {
	const params: string[] = [];
	const sql = template.replace(/@(\w+)/g, (_marker, name: string) => {
		if (adapter === "mysql") {
			params.push(name);
			return "?";
		}
		let index = params.indexOf(name);
		if (index < 0) index = params.push(name) - 1;
		return adapter === "postgres" ? `$${index + 1}` : `?${index + 1}`;
	});
	return { sql, params };
}

function run(
	executor: SqlSessionStorageTransaction,
	query: Statement,
	values: StatementValues,
): Promise<SqlSessionStorageResult> {
	return executor.unsafe(
		query.sql,
		query.params.map(name => {
			const value = values[name];
			if (value === undefined) throw new StoreError(`no value bound for @${name}`);
			return value;
		}),
	);
}

/**
 * The level of a MySQL chunked read's snapshot transaction (see
 * `SqlSessionStorageBackend.#inReadSnapshot`), sent on its reserved connection
 * right before `START TRANSACTION`. Without `SESSION` or `GLOBAL` it applies
 * to the next transaction on that connection alone; MySQL and MariaDB refuse
 * it inside a transaction, so no transaction `transaction()` opens can set it.
 */
const MYSQL_SNAPSHOT_LEVEL = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ";

/**
 * End a MySQL read's snapshot transaction on `connection` and give the
 * connection back: `COMMIT` (the read wrote nothing), then `release()`. A
 * connection whose `COMMIT` fails is closed instead, so no caller gets it
 * with the transaction open, and the error thrown.
 */
async function endReadSnapshot(connection: SqlSessionStorageReservedConnection): Promise<void> {
	try {
		await connection.unsafe("COMMIT");
	} catch (err) {
		await connection.close();
		throw err;
	}
	await connection.release();
}

/**
 * Which of the opening's conditional parameters ({@link PG_CONDITIONAL_PARAMETERS})
 * this server has: the probe, the store's first PostgreSQL statement, read in
 * a transaction whose opening holds none of the statements that need them.
 */
const PG_PRESENT_PARAMETERS = statement(
	"postgres",
	`SELECT name FROM pg_catalog.pg_settings WHERE name IN (${inList("p", PG_CONDITIONAL_PARAMETERS.length)})`,
);
/**
 * The read and write openings on a server with conditional parameters `present`. When given, `capMs`
 * bounds the write's idle time without raising the backend's own positive default (see {@link pgOpening}).
 */
function pgOpenings(present: ReadonlySet<string>, capMs?: number): { readonly read: string; readonly write: string } {
	return { read: pgOpening("read", present), write: pgOpening("write", present, capMs) };
}
/** The openings until the probe has read which conditional parameters the server has: with none of their statements. */
const PG_PROBE_OPENINGS = pgOpenings(new Set());
/**
 * The schema of the store's PostgreSQL tables, which every statement names
 * them with. The opening sets `search_path` to `pg_catalog, pg_temp` (see
 * `sql-session-postgres-settings.ts`): every function, operator and type the
 * statements name is then found in `pg_catalog` alone (`pg_temp` is never
 * searched for functions or operators, and comes after `pg_catalog` for
 * relations), so one that a login with `CREATE` on the store's schema
 * planted there, an exact match where `pg_catalog` has only one through an
 * implicit cast, is never picked.
 */
const PG_SCHEMA = "public";
/**
 * The lease table's indexes keyed by `holder` alone, whatever their names: the
 * heartbeat's `WHERE holder = …` uses one. Found through `pg_index`, never by
 * name, since another table's index, or a table, may hold the name.
 */
const PG_HOLDER_INDEXES = statement(
	"postgres",
	"SELECT i.indexrelid::text AS oid FROM pg_catalog.pg_index i JOIN pg_catalog.pg_attribute a " +
		"ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0] WHERE i.indrelid = pg_catalog.to_regclass(@table) " +
		"AND i.indnkeyatts = 1 AND i.indexprs IS NULL AND i.indpred IS NULL AND a.attname = 'holder'",
);
/** What holds the lease index's name in the store's schema, if anything, and the table it indexes when an index. */
const PG_HOLDER_INDEX_NAME = statement(
	"postgres",
	"SELECT c.oid::text AS oid, c.relkind::text AS kind, c.oid::pg_catalog.regclass::text AS name, " +
		"i.indrelid::pg_catalog.regclass::text AS on_table FROM pg_catalog.pg_class c " +
		"LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid WHERE c.oid = pg_catalog.to_regclass(@index)",
);
/**
 * The reference table's indexes led by `sha256`, whatever their names: a
 * delete's look for the references of the blobs it would take, and the
 * sweep's, read by `sha256` alone (the primary key leads with `path`).
 * Found through `pg_index`, as {@link PG_HOLDER_INDEXES} are.
 */
const PG_RHASH_INDEXES = statement(
	"postgres",
	"SELECT i.indexrelid::text AS oid FROM pg_catalog.pg_index i JOIN pg_catalog.pg_attribute a " +
		"ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0] WHERE i.indrelid = pg_catalog.to_regclass(@table) " +
		"AND i.indexprs IS NULL AND i.indpred IS NULL AND a.attname = 'sha256'",
);
/**
 * The id table's indexes led by `session_id`, whatever their names: an id
 * read finds its rows by `session_id` (the primary key is `path`). Found
 * through `pg_index`, as {@link PG_RHASH_INDEXES} are.
 */
const PG_SID_INDEXES = statement(
	"postgres",
	"SELECT i.indexrelid::text AS oid FROM pg_catalog.pg_index i JOIN pg_catalog.pg_attribute a " +
		"ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0] WHERE i.indrelid = pg_catalog.to_regclass(@table) " +
		"AND i.indexprs IS NULL AND i.indpred IS NULL AND a.attname = 'session_id'",
);
/**
 * Whether the table `@table` has an index whose first key is `path` in the
 * `C` collation and its default operator class, on no expression and with
 * no predicate, valid and a B-tree, whatever its name: a range of
 * `path COLLATE "C"` reads by it (the planner takes an index only in the
 * comparison's own collation, so not one in `POSIX`, nor the primary key of
 * a column in the database's default one, whatever that compares like; and
 * only with the operator class of `<` and `>=`, so not `text_pattern_ops`,
 * whose `~<~` the range does not use). On the id table the directory delete
 * takes the rows under a directory by that range
 * ({@link IdQueries.deleteGoneUnder}) only where it finds one. The store
 * makes it as `<table>_ids_cpath` with a new id table; the database's owner
 * may make it under another name, `CONCURRENTLY`, which leaves an invalid
 * index when it fails.
 */
const PG_C_PATH_INDEXED = statement(
	"postgres",
	"SELECT EXISTS (SELECT FROM pg_catalog.pg_index i JOIN pg_catalog.pg_attribute a " +
		"ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0] JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid " +
		"JOIN pg_catalog.pg_am m ON m.oid = c.relam JOIN pg_catalog.pg_opclass o ON o.oid = i.indclass[0] " +
		"WHERE i.indrelid = pg_catalog.to_regclass(@table) AND i.indexprs IS NULL AND i.indpred IS NULL " +
		"AND i.indisvalid AND a.attname = 'path' AND m.amname = 'btree' AND o.opcdefault " +
		`AND i.indcollation[0] = 'pg_catalog."C"'::pg_catalog.regcollation) AS indexed`,
);
/**
 * What a store that makes its tables may do about the id table, read before
 * it tries: whether the login may create a table in the store's schema
 * (`CREATE` on it), whether it may act as the owner of the id table, which
 * PostgreSQL asks of `CREATE INDEX` even with `IF NOT EXISTS` (false when the
 * table does not exist), and whether the table has an index led by
 * `session_id` ({@link PG_SID_INDEXES}). A login that may not is never sent
 * the statement: PostgreSQL's refusal, 42501, closes the connection it meets
 * (see `#postgres`).
 */
const PG_ID_TABLE_RIGHTS = statement(
	"postgres",
	"SELECT pg_catalog.has_schema_privilege(@schema, 'CREATE') AS can_create, " +
		"coalesce((SELECT pg_catalog.pg_has_role(c.relowner, 'USAGE') FROM pg_catalog.pg_class c " +
		"WHERE c.oid = pg_catalog.to_regclass(@table)), false) AS owns, " +
		"EXISTS (SELECT FROM pg_catalog.pg_index i JOIN pg_catalog.pg_attribute a " +
		"ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0] WHERE i.indrelid = pg_catalog.to_regclass(@table) " +
		"AND i.indexprs IS NULL AND i.indpred IS NULL AND a.attname = 'session_id') AS indexed",
);

/** {@link PG_ID_TABLE_RIGHTS} row. */
interface IdTableRightsRow {
	can_create: boolean;
	owns: boolean;
	indexed: boolean;
}
/**
 * Whether each of the store's PostgreSQL tables exists, by name, as
 * `CREATE TABLE IF NOT EXISTS` finds it (any relation of that name counts;
 * the table check refuses one that is not an ordinary table),
 * `default_transaction_read_only`'s `setting` and `reset_val`, as
 * {@link READ_ONLY_SETTINGS} reads them inside a write, and whether the
 * server is in recovery (a hot standby or a read replica), which accepts no
 * write at all.
 */
const PG_TABLES_PRESENT = statement(
	"postgres",
	"SELECT pg_catalog.to_regclass(@session) IS NOT NULL AS session, " +
		"pg_catalog.to_regclass(@parts) IS NOT NULL AS parts, pg_catalog.to_regclass(@lease) IS NOT NULL AS lease, " +
		"pg_catalog.to_regclass(@blobs) IS NOT NULL AS blobs, pg_catalog.to_regclass(@refs) IS NOT NULL AS refs, " +
		"pg_catalog.to_regclass(@ids) IS NOT NULL AS ids, pg_catalog.to_regclass(@spend) IS NOT NULL AS spend, " +
		"s.setting AS read_only_setting, s.reset_val AS read_only_reset_val, " +
		"pg_catalog.pg_is_in_recovery() AS in_recovery " +
		"FROM pg_catalog.pg_settings s WHERE s.name = 'default_transaction_read_only'",
);

/** {@link PG_TABLES_PRESENT} row. */
interface TablesPresentRow {
	session: boolean;
	parts: boolean;
	lease: boolean;
	blobs: boolean;
	refs: boolean;
	ids: boolean;
	spend: boolean;
	read_only_setting: string;
	read_only_reset_val: string;
	in_recovery: boolean;
}

/** The store's tables as {@link PG_TABLES_PRESENT} and {@link MYSQL_TABLES_PRESENT} name them. */
const STORE_TABLES = ["session", "parts", "lease", "blobs", "refs", "ids", "spend"] as const;

/**
 * Whether each of the store's MySQL or MariaDB tables exists, by name, as
 * `CREATE TABLE IF NOT EXISTS` finds it (a view of that name counts too; the
 * table check refuses what does not serve), each `1` or `0`: the look before
 * MySQL start-up makes a table, as {@link PG_TABLES_PRESENT} is on PostgreSQL.
 * Like that one it reads whether a table is there, and nothing of its shape:
 * start-up then adds a missing column and checks the rest on both engines
 * alike (see `init`).
 */
const MYSQL_TABLES_PRESENT = statement(
	"mysql",
	`SELECT ${STORE_TABLES.map(
		name =>
			"EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() " +
			`AND TABLE_NAME = @${name}) AS \`${name}\``,
	).join(", ")}`,
);

/** A relation's kind (`pg_class.relkind`), with its article, as a refusal names it. */
const PG_RELATION_KINDS: Record<string, string> = {
	r: "a table",
	i: "an index",
	S: "a sequence",
	t: "a TOAST table",
	v: "a view",
	m: "a materialized view",
	c: "a composite type",
	f: "a foreign table",
	p: "a partitioned table",
	I: "a partitioned index",
};

/** {@link PG_HOLDER_INDEX_NAME} row. */
interface HolderIndexNameRow {
	oid: string;
	kind: string;
	name: string;
	on_table: string | null;
}

/**
 * The columns of one of the store's PostgreSQL tables, as {@link SqlSessionStorageBackend}'s table check reads
 * them: each column's type by its OID and modifier, beside the OID this server gives each declared type (see
 * {@link PG_DECLARED_COLUMNS}), so the check compares numbers and answers the same whatever
 * `quote_all_identifiers` is. `type`, the type's name, is for a refusal's text only.
 */
const PG_TABLE_COLUMNS = statement(
	"postgres",
	"SELECT a.attname AS name, a.atttypid::text AS type_oid, a.atttypmod AS type_mod, " +
		"pg_catalog.format_type(a.atttypid, a.atttypmod) AS type, " +
		"a.atthasdef AS has_default, a.attgenerated::text AS generated, a.attidentity::text AS identity, " +
		"'pg_catalog.text'::pg_catalog.regtype::pg_catalog.oid::text AS text_oid, " +
		"'pg_catalog.int8'::pg_catalog.regtype::pg_catalog.oid::text AS bigint_oid, " +
		"'pg_catalog.bytea'::pg_catalog.regtype::pg_catalog.oid::text AS bytea_oid " +
		"FROM pg_catalog.pg_attribute a WHERE a.attrelid = pg_catalog.to_regclass(@table) AND a.attnum > 0 " +
		"AND NOT a.attisdropped",
);
/**
 * Everything on one of the store's PostgreSQL tables, or above it, that runs
 * code on its writes and is not the store's: a trigger, a rule, a row-level
 * security policy or the security itself, a relation that is not an ordinary
 * table, a constraint other than a primary key, unique or not-null one, an
 * index on an expression or with a predicate, a table that inherits from it
 * (the store's updates and deletes reach a child's rows, and so its
 * triggers), a table it is a partition or an inheritance child of: each
 * insert into a partition checks the partition constraint, which evaluates
 * the parent's partition key, a function of the parent's owner's choosing,
 * as the writer. A partition that `pg_inherits` does not name (`relispartition`
 * alone) is refused too, so the check fails closed. And a foreign key of
 * another table that references it: the store's updates and deletes fire that
 * key's referential action on the other table, and so the other table's
 * triggers. Beside those, an index entry in a collation the store does not
 * support: neither PostgreSQL's own nor an ICU one.
 */
const PG_TABLE_OBJECTS = statement(
	"postgres",
	"SELECT 'trigger' AS kind, t.tgname::text AS name FROM pg_catalog.pg_trigger t " +
		"WHERE t.tgrelid = pg_catalog.to_regclass(@table) AND NOT t.tgisinternal " +
		"UNION ALL SELECT 'rule', r.rulename::text FROM pg_catalog.pg_rewrite r " +
		"WHERE r.ev_class = pg_catalog.to_regclass(@table) " +
		"UNION ALL SELECT 'policy', p.polname::text FROM pg_catalog.pg_policy p " +
		"WHERE p.polrelid = pg_catalog.to_regclass(@table) " +
		"UNION ALL SELECT 'row-level security', c.relname::text FROM pg_catalog.pg_class c " +
		"WHERE c.oid = pg_catalog.to_regclass(@table) AND (c.relrowsecurity OR c.relforcerowsecurity) " +
		"UNION ALL SELECT 'relation kind', c.relkind::text FROM pg_catalog.pg_class c " +
		"WHERE c.oid = pg_catalog.to_regclass(@table) AND c.relkind <> 'r' " +
		"UNION ALL SELECT 'constraint', k.conname::text FROM pg_catalog.pg_constraint k " +
		"WHERE k.conrelid = pg_catalog.to_regclass(@table) AND k.contype NOT IN ('p', 'u', 'n') " +
		"UNION ALL SELECT 'index', i.indexrelid::pg_catalog.regclass::text FROM pg_catalog.pg_index i " +
		"WHERE i.indrelid = pg_catalog.to_regclass(@table) AND (i.indexprs IS NOT NULL OR i.indpred IS NOT NULL) " +
		// An ordinary btree index whose operator class is the planter's runs that class's functions on every row
		// the store inserts, and has neither an expression nor a predicate. A planter cannot make an operator class
		// in `pg_catalog`, so the namespace alone is the test: PostgreSQL's own non-default classes
		// (`text_pattern_ops`, the standard remedy for `LIKE 'prefix%'` on a non-C database, and `pg_trgm`'s once
		// installed there) run PostgreSQL's code and stay accepted.
		"UNION ALL SELECT 'index class', i.indexrelid::pg_catalog.regclass::text FROM pg_catalog.pg_index i " +
		"WHERE i.indrelid = pg_catalog.to_regclass(@table) AND " +
		"EXISTS (SELECT FROM pg_catalog.unnest(i.indclass::pg_catalog.oid[]) AS u(oid) " +
		"JOIN pg_catalog.pg_opclass o ON o.oid = u.oid " +
		"JOIN pg_catalog.pg_namespace n ON n.oid = o.opcnamespace " +
		"WHERE n.nspname <> 'pg_catalog') " +
		// The one list of the collations an index entry may have, those docs/session.md says the store supports:
		// PostgreSQL's own, every collation in `pg_catalog` (the database default, `C`, `POSIX`, the libc locales
		// and the ICU collations initdb made), and any ICU collation, deterministic or not, wherever
		// `CREATE COLLATION` made it (a case-insensitive `path` column: its directory reads compare in
		// `COLLATE "C"`, `startsWith` and `underDirectory`). Every other collation, a libc or builtin one made
		// outside `pg_catalog`, is refused.
		"UNION ALL SELECT DISTINCT 'index collation', " +
		"i.indexrelid::pg_catalog.regclass::text || ' in collation ' || l.oid::pg_catalog.regcollation::text " +
		"FROM pg_catalog.pg_index i CROSS JOIN LATERAL pg_catalog.unnest(i.indcollation::pg_catalog.oid[]) AS v(oid) " +
		"JOIN pg_catalog.pg_collation l ON l.oid = v.oid " +
		"JOIN pg_catalog.pg_namespace m ON m.oid = l.collnamespace " +
		"WHERE i.indrelid = pg_catalog.to_regclass(@table) AND m.nspname <> 'pg_catalog' AND l.collprovider <> 'i' " +
		"UNION ALL SELECT 'inheritance', h.inhrelid::pg_catalog.regclass::text FROM pg_catalog.pg_inherits h " +
		"WHERE h.inhparent = pg_catalog.to_regclass(@table) " +
		"UNION ALL SELECT CASE WHEN c.relispartition THEN 'partition of' ELSE 'inherits from' END, " +
		"h.inhparent::pg_catalog.regclass::text FROM pg_catalog.pg_inherits h " +
		"JOIN pg_catalog.pg_class c ON c.oid = h.inhrelid WHERE h.inhrelid = pg_catalog.to_regclass(@table) " +
		"UNION ALL SELECT 'partition of', 'a parent pg_inherits does not name' FROM pg_catalog.pg_class c " +
		"WHERE c.oid = pg_catalog.to_regclass(@table) AND c.relispartition " +
		"AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits h WHERE h.inhrelid = c.oid) " +
		"UNION ALL SELECT 'referenced by', k.conrelid::pg_catalog.regclass::text || ' (' || k.conname::text || ')' " +
		"FROM pg_catalog.pg_constraint k WHERE k.confrelid = pg_catalog.to_regclass(@table) AND k.contype = 'f' " +
		"AND k.conrelid <> k.confrelid",
);
/**
 * The columns of a table's primary key. The blob table's insert names its
 * `sha256` key in `ON CONFLICT`, which refuses a table without that key.
 */
const PG_PRIMARY_KEY = statement(
	"postgres",
	"SELECT a.attname::text AS name FROM pg_catalog.pg_index i JOIN pg_catalog.pg_attribute a " +
		"ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey) " +
		"WHERE i.indrelid = pg_catalog.to_regclass(@table) AND i.indisprimary",
);
/** Whether the store's login holds `@privilege` on a table, through a grant to it, to PUBLIC or to a role it is a member of. */
const PG_HAS_PRIVILEGE = statement(
	"postgres",
	"SELECT pg_catalog.has_table_privilege(pg_catalog.to_regclass(@table), @privilege) AS can",
);
/**
 * What the blob writes, reference writes and session deletes need of the
 * blob and reference tables (by suffix): the key their `ON CONFLICT` names,
 * and the privileges they use.
 */
const BLOB_TABLE_NEEDS = {
	blobs: { key: ["sha256"], privileges: ["INSERT", "UPDATE", "DELETE"] },
	refs: { key: ["path", "sha256"], privileges: ["INSERT", "DELETE", "UPDATE"] },
} as const;
/**
 * What the id row rule and the id reads need of the id table: the key its
 * `ON CONFLICT` names, and the privileges they use (the reads `SELECT`, the
 * row rule `INSERT`, `UPDATE` and `DELETE`, a move `UPDATE`).
 */
const ID_TABLE_NEEDS = { key: ["path"], privileges: ["SELECT", "INSERT", "UPDATE", "DELETE"] } as const;
/**
 * What the spend statements need of the spend table: the key their `ON CONFLICT` names, and the privileges they use
 * (the reads `SELECT`, the writes `INSERT`, `UPDATE` and `DELETE`). A store whose login lacks any keeps no summaries.
 */
const SPEND_TABLE_NEEDS = { key: ["path"], privileges: ["SELECT", "INSERT", "UPDATE", "DELETE"] } as const;
/**
 * The privileges the store uses on each MySQL or MariaDB table it needs (the session, parts, blob, reference, lease
 * and id tables), in the order a refusal names them: every one of those tables takes reads, inserts, updates (an
 * `ON DUPLICATE KEY UPDATE`, a move, a repair, a heartbeat) and deletes.
 */
const ROW_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE"] as const;
type RowPrivilege = (typeof ROW_PRIVILEGES)[number];
/**
 * MySQL and MariaDB: a statement on `relation` that needs `privilege` there and no other privilege, and that
 * changes, locks and returns no row: a read of every column with `LIMIT 0`; an insert of `columns` from a derived
 * table, under a `WHERE` that is never true; an update of the first of `columns` (a text key) to a constant, and a
 * delete, under that `WHERE`. `columns` are the table's columns that every version of it has and that an insert
 * must name: MariaDB refuses an insert that leaves out a column without a default (error 1364) even when it inserts
 * no row. Only the read reads a column of the table: MySQL asks `SELECT` too for a column an update reads (`SET
 * path = path`, error 1143) and for a table an insert selects from, which would refuse those probes to a login that
 * lacks `SELECT` alone (measured on MySQL 8.4 and 5.7 and MariaDB 11.8).
 */
function mysqlPrivilegeProbe(relation: string, columns: readonly string[], privilege: RowPrivilege): string {
	switch (privilege) {
		case "SELECT":
			return `SELECT * FROM ${relation} LIMIT 0`;
		case "INSERT":
			return (
				`INSERT INTO ${relation} (${columns.join(", ")}) SELECT ${columns.map(() => "v").join(", ")} ` +
				"FROM (SELECT '' AS v) AS probe WHERE 1 = 0"
			);
		case "UPDATE":
			return `UPDATE ${relation} SET ${columns[0]} = '' WHERE 1 = 0`;
		case "DELETE":
			return `DELETE FROM ${relation} WHERE 1 = 0`;
	}
}

/** What is wrong with a table's primary key `found`, compared as a set with `wanted`; undefined when nothing. */
function primaryKeyProblem(found: readonly string[], wanted: readonly string[]): string | undefined {
	if ([...found].sort().join(", ") === [...wanted].sort().join(", ")) return undefined;
	return found.length === 0 ? "no primary key" : `primary key (${found.join(", ")}), not (${wanted.join(", ")})`;
}
/** A type the store declares a PostgreSQL column with. */
type PgDeclaredType = "text" | "bigint" | "bytea";
/**
 * The columns of the store's PostgreSQL tables and their declared types: a column must have the OID of its
 * type, as {@link PG_TABLE_COLUMNS} reads it, and no type modifier.
 */
const PG_DECLARED_COLUMNS = {
	session: {
		path: "text",
		content: "text",
		mtime_ms: "bigint",
		title: "text",
		title_source: "text",
		title_updated_at: "text",
		byte_len: "bigint",
	},
	parts: { path: "text", start_offset: "bigint", content: "text" },
	blobs: { sha256: "text", content: "bytea", byte_len: "bigint", mime_type: "text", created_ms: "bigint" },
	refs: { path: "text", sha256: "text" },
	ids: { path: "text", session_id: "text" },
	spend: { path: "text", summary: "text", mtime: "bigint" },
	kept: { sha256: "text", kept_ms: "bigint" },
	lease: {
		session_id: "text",
		holder: "text",
		host: "text",
		pid: "bigint",
		acquired_at: "bigint",
		heartbeat_at: "bigint",
	},
} satisfies Record<string, Record<string, PgDeclaredType>>;

/** {@link PG_TABLE_COLUMNS} row. */
interface TableColumnRow {
	name: string;
	type_oid: string;
	type_mod: number | string;
	type: string;
	has_default: boolean;
	generated: string;
	identity: string;
	text_oid: string;
	bigint_oid: string;
	bytea_oid: string;
}

/** {@link PG_TABLE_OBJECTS} row. */
interface TableObjectRow {
	kind: string;
	name: string;
}

/** `schema` as a PostgreSQL identifier, quoted. */
function quoteIdentifier(schema: string): string {
	return `"${schema.replaceAll('"', '""')}"`;
}

function buildQueries(
	adapter: SqlSessionStorageAdapter,
	name: string,
	leaseName: string,
	leaseExpiryMs: number,
	leaseHeartbeatMs: number,
	schema?: string,
): DialectQueries {
	// PostgreSQL statements name every table with its schema: the opening sets search_path to pg_catalog, pg_temp.
	const relation = (relationName: string): string =>
		schema === undefined ? relationName : `${quoteIdentifier(schema)}.${relationName}`;
	const table = relation(name);
	const parts = relation(`${name}_parts`);
	const blobs = relation(`${name}_blobs`);
	const refs = relation(`${name}_refs`);
	const ids = relation(`${name}_ids`);
	const spends = relation(`${name}_spend`);
	const kept = relation(`${name}_kept`);
	const sql = (template: string): Statement => statement(adapter, template);
	const blobByteLength = adapter === "postgres" ? "octet_length(content)" : "length(content)";
	const mysql = adapter === "mysql";
	const integer = adapter === "sqlite" ? "INTEGER" : "BIGINT";
	const mysqlTable = ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin";
	// Milliseconds since the epoch on the database's own clock when the statement runs (PostgreSQL's now() would be
	// its transaction's start), as the lease rows' times are: a blob row's `created_ms` and the sweep's reference.
	const databaseNowMs = mysql
		? "CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS SIGNED)"
		: adapter === "sqlite"
			? "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"
			: "(extract(epoch from clock_timestamp()) * 1000)::bigint";
	// A column's text as its UTF-8 bytes.
	const bytesOf = (column: string): string =>
		({
			postgres: `convert_to(${column}, 'UTF8')`,
			mysql: `cast(${column} AS binary)`,
			sqlite: `cast(${column} AS blob)`,
		})[adapter];
	const contentBytes = bytesOf("content");
	const byteLengthOf = (column: string): string =>
		({
			postgres: `octet_length(${column})`,
			mysql: `length(${column})`,
			sqlite: `length(cast(${column} AS blob))`,
		})[adapter];
	const contentByteLength = byteLengthOf("content");
	// A part's row identity (see DialectQueries.partRowids), which readChunksStart reads and readParts compares with
	// what it read; MySQL has none. A SQLite rowid past 2^53, which a JavaScript number does not hold exactly, is text.
	const partId = {
		postgres: "CAST(p.xmin AS text)",
		mysql: undefined,
		sqlite:
			`CASE WHEN p.rowid BETWEEN ${-Number.MAX_SAFE_INTEGER} AND ${Number.MAX_SAFE_INTEGER} THEN p.rowid ` +
			"ELSE CAST(p.rowid AS text) END",
	}[adapter];
	const emptyBytes = { postgres: "''::bytea", mysql: "cast('' AS binary)", sqlite: "x''" }[adapter];
	const greatest = adapter === "sqlite" ? "max" : "greatest";
	const least = adapter === "sqlite" ? "min" : "least";
	// PostgreSQL's substr takes integer positions; offsets within one value always fit.
	const position = (expr: string): string => (adapter === "postgres" ? `CAST(${expr} AS integer)` : expr);
	// PostgreSQL types a bare parameter from its first use; offsets past 2^31 need bigint.
	const bigint = (expr: string): string => (adapter === "postgres" ? `CAST(${expr} AS bigint)` : expr);
	const rowColumns = "path, content, mtime_ms, title, title_source, title_updated_at, byte_len";
	const rowValues = "@path, '', @mtime, @title, @title_source, @title_updated_at, @len";
	// How PostgreSQL and SQLite grow an existing session row by the new row's `byte_len` and set its time.
	const growOnConflict = `ON CONFLICT (path) DO UPDATE SET byte_len = ${table}.byte_len + excluded.byte_len, mtime_ms = excluded.mtime_ms`;
	// Grow the session row by `@len` bytes, inserting it when missing: the first step of an append and of a batch.
	const growRow =
		`INSERT INTO ${table} (path, content, mtime_ms, byte_len) VALUES (@path, '', @mtime, @len) ` +
		(mysql ? "ON DUPLICATE KEY UPDATE byte_len = byte_len + @len, mtime_ms = @mtime" : growOnConflict);
	// Scalar subqueries rather than a CTE, so MySQL 5.7 runs this too.
	const tailStart = `(SELECT byte_len FROM ${table} WHERE path = @path) - @suffix`;
	// The parts of `r`'s session that start at or before where a chunked read
	// starts, or, when that is inside `r`'s own content, where that content ends.
	const startPart =
		`FROM ${parts} AS p WHERE p.path = @path ` +
		`AND p.start_offset <= ${greatest}(${bigint("@offset")}, ${byteLengthOf("r.content")})`;
	// MySQL: the last part of `r`'s session that starts before its size, the one a chunked read to the end fetches last.
	const tailPart = `FROM ${parts} AS t WHERE t.path = @path AND t.start_offset < r.byte_len ORDER BY t.start_offset DESC LIMIT 1`;
	// MySQL: the SHA-256 in hex of `offset` in decimal, ":" and `bytes`, which partDigest computes on the client.
	const partDigestOf = (offset: string, bytes: string): string => `SHA2(CONCAT(${offset}, ':', ${bytes}), 256)`;
	// The session row's value of `column` (`s` is the row), in a statement that reads `@path`'s parts on their own.
	const sessionRowOf = (column: string): string => `(SELECT ${column} FROM ${table} AS s WHERE s.path = @path)`;
	// `@offset` as an integer: MySQL would print a bound number as decimal text with a fraction (see readChunksDigest).
	const offsetInt = mysql ? "CAST(@offset AS SIGNED)" : bigint("@offset");
	// How many of the head's `@lead` bytes the part `l` holds from its start.
	const leadLeft = `${bigint("@lead")} - l.start_offset`;
	// DialectQueries.readCover's digest of an item at `offset` of `bytes`: partDigest's, by the server where it has
	// SHA-256; on SQLite the bytes, which the client digests.
	const coverDigestOf = (offset: string, bytes: string): string =>
		adapter === "postgres"
			? `encode(sha256(convert_to(CAST(${offset} AS text) || ':', 'UTF8') || ${bytes}), 'hex')`
			: mysql
				? partDigestOf(offset, bytes)
				: bytes;
	// SQLite's DialectQueries.readCover: the start of the part a read from `@offset` of the row `r` starts at, the last
	// that starts there or before, or where `r`'s own content ends when that is later; -1 for none.
	const coverStartPart =
		`(SELECT coalesce(max(q.start_offset), -1) FROM ${parts} AS q WHERE q.path = @path ` +
		`AND q.start_offset <= ${greatest}(${bigint("@offset")}, ${byteLengthOf("r.content")}))`;
	// `<column>` starts with `<value>`: its first `@len` characters equal it, exactly, whatever the column's collation.
	// On PostgreSQL as code points (`COLLATE "C"`): `substr` of a column takes the column's collation, and under a
	// nondeterministic one (a case-insensitive ICU collation, say) "R/A/" equals "R/a/". On MySQL and MariaDB as bytes,
	// so that no collation, and no key range the server makes of the compare, answers it: MariaDB 11.8 finds no path
	// whose character after the prefix sorts below the space by `substr(path, 1, n) = …`, as utf8mb4_bin's PAD SPACE
	// orders it. SQLite compares a function's result, which is not a column, with BINARY (memcmp), whatever the
	// column's collation (https://www.sqlite.org/datatype3.html#assigning_collating_sequences_from_sql).
	const startsWith = (column: string, value: string): string =>
		({
			postgres: `substr(${column}, 1, @len) COLLATE "C" = ${value}`,
			mysql: `CAST(substr(${column}, 1, @len) AS BINARY) = CAST(${value} AS BINARY)`,
			sqlite: `substr(${column}, 1, @len) = ${value}`,
		})[adapter];
	// `<column>` is a path under `@dir`: within the directory's range from `@stem` (`@dir` without its final "/") up
	// to `@dir_end` (that "/" made "0") first, so the server reads (and a locking statement locks) only that range,
	// then the prefix itself (see DialectQueries.deleteStagedUnder). On PostgreSQL the range is of `<column> COLLATE
	// "C"`, which holds every path under `@dir` whatever the column's collation (a libc locale such as `en_US.UTF-8`
	// ignores "/" at its first level, so the plain range misses paths) and which an index on `path COLLATE "C"`
	// serves; MySQL's and SQLite's `path` compares by code point already, so its key serves the plain range.
	const underDirectory = (column: string): string => {
		const key = adapter === "postgres" ? `${column} COLLATE "C"` : column;
		return `${key} >= @stem AND ${key} < @dir_end AND ${startsWith(column, "@dir")}`;
	};
	// SQLite only: the rowid a part inserted at `@now` (ms since the epoch) takes, see DialectQueries.partRowids; null,
	// for SQLite to pick one, when the largest rowid is SQLITE_MAX_ROWID already, whose `+ 1` is a REAL no rowid takes.
	// `@now * 1024` stays below 2^63 for every date a `Date` holds.
	const nextRowid =
		`CASE WHEN coalesce(max(rowid), 0) < ${SQLITE_MAX_ROWID} ` +
		"THEN max(coalesce(max(rowid), 0) + 1, CAST(@now AS INTEGER) * 1024) END";
	// The head of a DELETE of `relation` alone (named `relationName` in the statement) that MySQL and MariaDB read by
	// its primary key alone, whatever the row estimates (see DialectQueries.deleteRowsOf). MySQL 8.4 forces the key of a
	// DELETE of one table only by the optimizer hint `INDEX(<table> PRIMARY)`, and planned the multi-table form with
	// FORCE INDEX as a scan; MariaDB 11.8 reads no optimizer hint and forces the key only in the multi-table form, which
	// its executable comments `/*M! … */` make of the statement while MySQL skips them as comments. That form names
	// `relation` itself, so a subquery names it as `relation` on both. Elsewhere a plain DELETE.
	const forcedDelete = (relation: string, relationName: string): string =>
		mysql
			? `DELETE /*+ INDEX(${relationName} PRIMARY) */ /*M! ${relation} */ FROM ${relation} /*M! FORCE INDEX (PRIMARY) */`
			: `DELETE FROM ${relation}`;
	// The session rows of `count` locked paths and exactly their parts, by their keys (DialectQueries.deleteRowsOf).
	const deleteRowsOf = (count: number): Statement[] => {
		if (adapter === "postgres") {
			return [
				sql(
					`WITH gone AS (DELETE FROM ${table} WHERE path IN (${inList("p", count)})) ` +
						`DELETE FROM ${parts} WHERE path IN (${inList("p", count)})`,
				),
			];
		}
		return [
			sql(`${forcedDelete(parts, `${name}_parts`)} WHERE path IN (${inList("p", count)})`),
			sql(`${forcedDelete(table, name)} WHERE path IN (${inList("p", count)})`),
		];
	};
	// The parts under `@dir` that have no session row (DialectQueries.deleteStagedUnder). On MySQL and MariaDB the check
	// is a scalar subquery, which MySQL never makes a join, so the statement stays a DELETE of one table there.
	const deleteStagedUnder = {
		postgres:
			`DELETE FROM ${parts} AS p WHERE ${underDirectory("p.path")} ` +
			`AND NOT EXISTS (SELECT 1 FROM ${table} AS r WHERE r.path = p.path)`,
		mysql:
			`${forcedDelete(parts, `${name}_parts`)} WHERE ${underDirectory("path")} ` +
			`AND (SELECT COUNT(*) FROM ${table} AS r WHERE r.path = ${parts}.path) = 0`,
		sqlite:
			`DELETE FROM ${parts} WHERE ${underDirectory("path")} ` +
			`AND NOT EXISTS (SELECT 1 FROM ${table} AS r WHERE r.path = ${parts}.path)`,
	}[adapter];
	// PostgreSQL: the id rows a delete takes, which it may have to put back (IdQueries.restoreLive).
	const takenRows = adapter === "postgres" ? " RETURNING path, session_id" : "";
	// The newlines in `column`, an expression of text (PostgreSQL's append statement counts the bytes before it with it).
	const newlineCount = (column: string): string =>
		({
			postgres: `length(${column}) - length(replace(${column}, chr(10), ''))`,
			mysql: `CHAR_LENGTH(${column}) - CHAR_LENGTH(REPLACE(${column}, CHAR(10 USING utf8mb4), ''))`,
			sqlite: `length(${column}) - length(replace(${column}, char(10), ''))`,
		})[adapter];
	// PostgreSQL's append statement for a rung of PG_APPEND_RUNGS, with or without the id row rule and the spend row
	// (see DialectQueries.pgAppend). Each text is built once: the client prepares a text once per connection.
	const pgAppends = new Map<string, Statement>();
	const pgAppend = (rung: number, idRows: boolean, spendRow: boolean): Statement => {
		const key = `${rung}:${idRows}:${spendRow}`;
		const built = pgAppends.get(key);
		if (built) return built;
		const len = bigint("@len");
		const expected = bigint("@expected");
		const start = `grown.byte_len - ${len}`;
		const slots = Array.from({ length: rung }, (_unused, n) => `(${bigint(`@o${n}`)}, CAST(@c${n} AS text))`);
		// The id row rule, for bytes that land inside the header window, read after `grown` locked and updated the
		// session row: the bytes before them as the statement's snapshot holds them (the row's own content, then its
		// parts), and their newlines, which count only when that snapshot holds the version of the row `grown`
		// updated (`fresh`: that version's `xmax` is the `xmin` of the version `grown` wrote, the transaction ID of
		// the opening's savepoint; `pg_current_xact_id()` names the top transaction, never the savepoint). The
		// snapshot is taken before the upsert waits for the row's lock, so a write another store commits meanwhile
		// changes bytes it still shows; then the statement answers `stale` and the store reads them in statements of
		// their own, after the lock. With fewer than two newlines, the header they and the start of the new bytes
		// (the parts that start within the window) make, read on a UTF8 database only (see pgSessionHeader), unless
		// a line the rule reads is one the statement cannot read as `JSON.parse` does: then, as on any other
		// database, it answers `undecided`, and the store applies the rule after it, as for `stale`. `named` is the
		// id the bytes give the file: the store's `@sid` for bytes that land at offset 0 where it read one
		// (`@sid_read`: it expected them there), else the header's when they complete the header line the bytes
		// before them left incomplete (no newline in them, or one that ends a title slot). Bytes that land at
		// offset 0 where the store read no `@sid` answer `undecided` too.
		const sidRead = "CAST(@sid_read AS boolean)";
		const idRule =
			`earlier AS (SELECT b.fresh, b.bytes, ${newlineCount("b.bytes")} AS newlines FROM (SELECT ` +
			`EXISTS (SELECT 1 FROM ${table} AS r WHERE r.path = @path ` +
			"AND r.xmax = grown.row_xid) AS fresh, " +
			`coalesce((SELECT r.content FROM ${table} AS r WHERE r.path = @path), '') || ` +
			`coalesce((SELECT string_agg(p.content, '' ORDER BY p.start_offset) FROM ${parts} AS p ` +
			`WHERE p.path = @path AND p.start_offset < ${start}), '') AS bytes FROM grown WHERE ${len} > 0 ` +
			`AND grown.byte_len > ${len} AND grown.byte_len <= ${len} + ${SESSION_HEADER_PREFIX_BYTES}) AS b), ` +
			"header AS (SELECT e.newlines, h.slot, h.complete, h.sid, w.head IS NULL OR h.first_undecided " +
			"OR (h.complete AND h.line_undecided AND (e.newlines = 0 OR h.slot)) AS undecided FROM earlier AS e, " +
			"LATERAL (SELECT CASE WHEN pg_catalog.getdatabaseencoding() = 'UTF8' THEN e.bytes || " +
			`coalesce((SELECT string_agg(v.c, '' ORDER BY v.o) FROM v WHERE v.o < ${SESSION_HEADER_PREFIX_BYTES}), '') ` +
			"END AS head OFFSET 0) AS w, " +
			`LATERAL ${pgSessionHeader("w.head")} AS h WHERE e.fresh AND e.newlines < 2), ` +
			`named AS (SELECT CAST(@sid AS text) AS sid FROM grown WHERE grown.byte_len = ${len} AND ${len} > 0 ` +
			`AND ${sidRead} UNION ALL SELECT h.sid FROM header AS h WHERE (h.newlines = 0 OR h.slot) AND h.complete ` +
			"AND NOT h.undecided), " +
			`id_set AS (INSERT INTO ${ids} (path, session_id) SELECT CAST(@path AS text), n.sid FROM named AS n ` +
			"WHERE n.sid IS NOT NULL ON CONFLICT (path) DO UPDATE SET session_id = excluded.session_id " +
			`WHERE ${ids}.session_id IS DISTINCT FROM excluded.session_id), ` +
			`id_gone AS (DELETE FROM ${ids} WHERE path = @path ` +
			"AND EXISTS (SELECT 1 FROM named AS n WHERE n.sid IS NULL)), ";
		const made = sql(
			`WITH size AS MATERIALIZED (SELECT byte_len FROM ${table} WHERE path = @path AND ${expected} IS NOT NULL ` +
				"FOR UPDATE), " +
				`grown AS (INSERT INTO ${table} (path, content, mtime_ms, byte_len) ` +
				`SELECT CAST(@path AS text), '', ${bigint("@mtime")}, ${len} ` +
				`WHERE ${expected} IS NULL OR coalesce((SELECT byte_len FROM size), 0) = ${expected} ` +
				`${growOnConflict} RETURNING byte_len${idRows ? ", xmin AS row_xid" : ""}), ` +
				// A slot past the parts holds NULL.
				`v (o, c) AS (VALUES ${slots.join(", ")}), ` +
				`appended AS (INSERT INTO ${parts} (path, start_offset, content) ` +
				`SELECT CAST(@path AS text), ${start} + v.o, v.c FROM grown, v WHERE v.c IS NOT NULL), ` +
				// The spend row, where the session row grew: no other step reads it, so it runs after the row the
				// statement returns, as the id row's and the parts' steps do.
				(spendRow
					? `spend_set AS (INSERT INTO ${spends} (path, summary, mtime) ` +
						`SELECT CAST(@path AS text), CAST(@summary AS text), ${bigint("@mtime")} FROM grown ` +
						"ON CONFLICT (path) DO UPDATE SET summary = excluded.summary, mtime = excluded.mtime), "
					: "") +
				(idRows ? idRule : "") +
				`locked AS (SELECT sha256 FROM ${blobs} WHERE sha256 = ANY (CAST(@hashes AS text[])) ` +
				"AND EXISTS (SELECT 1 FROM grown) ORDER BY sha256 FOR SHARE), " +
				`referenced AS (INSERT INTO ${refs} (path, sha256) SELECT CAST(@path AS text), sha256 FROM locked ` +
				"ON CONFLICT (path, sha256) DO NOTHING) " +
				"SELECT (SELECT byte_len FROM size) AS size, (SELECT byte_len FROM grown) AS byte_len, " +
				"(SELECT array_agg(sha256) FROM locked) AS locked" +
				(idRows
					? ", (SELECT NOT e.fresh FROM earlier AS e) AS stale, (SELECT h.undecided FROM header AS h " +
						`UNION ALL SELECT true FROM grown WHERE grown.byte_len = ${len} AND ${len} > 0 AND NOT ${sidRead}) ` +
						"AS undecided"
					: ""),
		);
		pgAppends.set(key, made);
		return made;
	};
	// `readFrom` binds two windows: `@offset`, `@end`, `@take` and `@row_from` for a session without a title time,
	// from the caller's offset, and `@titled_*` for a titled one, the window its title slot needs. The session row's
	// title time picks one, in the statement that reads the bytes, by its byte length: a title time is one when it
	// holds a byte, as `rowTitle` takes it. (MySQL and MariaDB compare `' '` equal to `''` under the table's
	// collation, so a comparison with `''` would take a space for no title time.)
	const titleTimeBytes = byteLengthOf("title_updated_at");
	const untitledSession = `coalesce((SELECT ${titleTimeBytes} FROM ${table} WHERE path = @path), 0) = 0`;
	const windowBound = (name: string, cast: (expr: string) => string): string =>
		`CASE WHEN ${untitledSession} THEN ${cast(`@${name}`)} ELSE ${cast(`@titled_${name}`)} END`;
	// One page of a chunked read (see DialectQueries.readParts): from `@from`, the part at `@first` and the parts after
	// it that start before `@reach` and end within PAGE_SPAN_BYTES of `@from`, each cut at `@end` when it runs past it,
	// with the checks of the part the read started at and, on SQLite, of the bytes it fetched last. A part the page
	// holds whole comes as PostgreSQL's text, as every other read of it gets text (its bytes as `bytea` would cross as
	// hex, twice their length); the slice of a part a page cuts comes as bytes.
	const pageFrom = `${greatest}(${bigint("@from")}, start_offset)`;
	const pageSlice =
		`substr(${contentBytes}, ${position(`${pageFrom} - start_offset + 1`)}, ` +
		`${position(`${bigint("@end")} - ${pageFrom}`)})`;
	const pageWhole = `start_offset >= ${bigint("@from")} AND start_offset + ${contentByteLength} <= ${bigint("@end")}`;
	const pageOfParts =
		`SELECT start_offset, ${contentByteLength} AS len, ` +
		(adapter === "postgres"
			? `CASE WHEN ${pageWhole} THEN content END AS content, ` +
				`CASE WHEN ${pageWhole} THEN NULL ELSE ${pageSlice} END AS bytes `
			: `${pageSlice} AS bytes `) +
		`FROM ${parts} WHERE path = @path AND start_offset >= ${bigint("@first")} ` +
		`AND start_offset < ${bigint("@reach")} AND (start_offset = ${bigint("@first")} ` +
		`OR start_offset + ${contentByteLength} <= ${bigint("@from")} + ${PAGE_SPAN_BYTES}) ` +
		(partId
			? `AND EXISTS (SELECT 1 FROM ${parts} AS p WHERE p.path = @path ` +
				`AND p.start_offset = ${bigint("@anchor")} AND ${partId} = @anchor_id) `
			: "") +
		// PostgreSQL's `xmin` changes with every insert, so the first part's identity is enough there. SQLite
		// also finds the bytes fetched last unchanged, as a writer older than its rowid rule reuses rowids, and so
		// does SQLite for a part the rule has no room for (see DialectQueries.partRowids).
		(adapter === "sqlite"
			? `AND (@last < 0 OR EXISTS (SELECT 1 FROM ${parts} AS q WHERE q.path = @path AND q.start_offset = @last ` +
				`AND ${byteLengthOf("q.content")} = @last_len ` +
				`AND substr(${bytesOf("q.content")}, @last_at - @last + 1, length(@last_bytes)) = @last_bytes)) `
			: "") +
		"ORDER BY start_offset";

	return {
		createTable: mysql
			? `CREATE TABLE IF NOT EXISTS ${table} (` +
				`path VARCHAR(512) NOT NULL PRIMARY KEY, ` +
				`content LONGTEXT NOT NULL, ` +
				`mtime_ms BIGINT NOT NULL, ` +
				`title TEXT NULL, ` +
				`title_source VARCHAR(16) NULL, ` +
				`title_updated_at VARCHAR(64) NULL, ` +
				`byte_len BIGINT NULL` +
				mysqlTable
			: `CREATE TABLE IF NOT EXISTS ${table} (` +
				`path TEXT PRIMARY KEY, ` +
				`content TEXT NOT NULL, ` +
				`mtime_ms ${integer} NOT NULL, ` +
				`title TEXT, ` +
				`title_source TEXT, ` +
				`title_updated_at TEXT, ` +
				`byte_len ${integer}` +
				`)`,
		createPartsTable: mysql
			? `CREATE TABLE IF NOT EXISTS ${parts} (` +
				`path VARCHAR(512) NOT NULL, ` +
				`start_offset BIGINT NOT NULL, ` +
				`content LONGTEXT NOT NULL, ` +
				`PRIMARY KEY (path, start_offset)` +
				mysqlTable
			: `CREATE TABLE IF NOT EXISTS ${parts} (` +
				`path TEXT NOT NULL, ` +
				`start_offset ${integer} NOT NULL, ` +
				`content TEXT NOT NULL, ` +
				`PRIMARY KEY (path, start_offset)` +
				`)`,
		addColumns: [
			{ column: "title", ddl: `ALTER TABLE ${table} ADD COLUMN title TEXT${mysql ? " NULL" : ""}` },
			{
				column: "title_source",
				ddl: `ALTER TABLE ${table} ADD COLUMN title_source ${mysql ? "VARCHAR(16) NULL" : "TEXT"}`,
			},
			{
				column: "title_updated_at",
				ddl: `ALTER TABLE ${table} ADD COLUMN title_updated_at ${mysql ? "VARCHAR(64) NULL" : "TEXT"}`,
			},
			{ column: "byte_len", ddl: `ALTER TABLE ${table} ADD COLUMN byte_len ${integer}${mysql ? " NULL" : ""}` },
		],
		backfillByteLen: `UPDATE ${table} SET byte_len = ${contentByteLength} WHERE byte_len IS NULL`,
		columns: sql(
			{
				postgres:
					"SELECT attname AS column_name FROM pg_attribute " +
					"WHERE attrelid = to_regclass(@table) AND attnum > 0 AND NOT attisdropped",
				mysql:
					"SELECT column_name AS column_name FROM information_schema.columns " +
					"WHERE table_schema = DATABASE() AND table_name = @table",
				sqlite: "SELECT name AS column_name FROM pragma_table_info(@table)",
			}[adapter],
		),
		loadIndex: `SELECT path, mtime_ms, byte_len FROM ${table}`,
		loadUnder: sql(
			`SELECT path, mtime_ms, byte_len FROM ${table} WHERE ` +
				(adapter === "postgres"
					? `path COLLATE "C" >= @dir AND path COLLATE "C" < @dir_end AND ${startsWith("path", "@dir")}`
					: underDirectory("path")),
		),
		loadUnderScan: sql(
			`SELECT path, mtime_ms, byte_len FROM ${table} WHERE ` +
				(adapter === "postgres" ? startsWith("path", "@dir") : underDirectory("path")),
		),
		loadPaths: count => sql(`SELECT path, mtime_ms, byte_len FROM ${table} WHERE path IN (${inList("p", count)})`),
		createPathIndex:
			adapter === "postgres" ? `CREATE INDEX IF NOT EXISTS ${name}_cpath ON ${table} (path COLLATE "C")` : undefined,
		createPartsPathIndex:
			adapter === "postgres" ? `CREATE INDEX IF NOT EXISTS ${name}_ppath ON ${parts} (path COLLATE "C")` : undefined,
		append:
			adapter === "postgres"
				? []
				: [
						sql(mysql ? growRow : `${growRow} RETURNING byte_len`),
						sql(
							mysql
								? `INSERT INTO ${parts} (path, start_offset, content) ` +
										`SELECT path, byte_len - @len, @content FROM ${table} WHERE path = @path AND @len > 0`
								: `INSERT INTO ${parts} (rowid, path, start_offset, content) ` +
										`SELECT (SELECT ${nextRowid} FROM ${parts}), path, byte_len - @len, @content ` +
										`FROM ${table} WHERE path = @path AND @len > 0`,
						),
					],
		growRow: sql(mysql ? growRow : `${growRow} RETURNING byte_len`),
		pgAppend: adapter === "postgres" ? pgAppend : undefined,
		lockSize: sql(`SELECT byte_len FROM ${table} WHERE path = @path${adapter === "sqlite" ? "" : " FOR UPDATE"}`),
		upsertRow: sql(
			`INSERT INTO ${table} (${rowColumns}) VALUES (${rowValues}) ` +
				(mysql
					? "ON DUPLICATE KEY UPDATE content = '', mtime_ms = @mtime, title = @title, " +
						"title_source = @title_source, title_updated_at = @title_updated_at, byte_len = @len"
					: "ON CONFLICT (path) DO UPDATE SET content = excluded.content, mtime_ms = excluded.mtime_ms, " +
						"title = excluded.title, title_source = excluded.title_source, " +
						"title_updated_at = excluded.title_updated_at, byte_len = excluded.byte_len"),
		),
		insertRowIfMissing: sql(
			mysql
				? `INSERT IGNORE INTO ${table} (${rowColumns}) VALUES (${rowValues})`
				: `INSERT INTO ${table} (${rowColumns}) VALUES (${rowValues}) ON CONFLICT (path) DO NOTHING RETURNING path`,
		),
		deleteRow: sql(`DELETE FROM ${table} WHERE path = @path`),
		hasParts: sql(`SELECT 1 AS found FROM ${parts} WHERE path = @path LIMIT 1`),
		deleteParts: sql(`${forcedDelete(parts, `${name}_parts`)} WHERE path = @path`),
		deleteRowsOf,
		sessionRowsUnder:
			adapter === "sqlite" ? sql(`SELECT path FROM ${table} WHERE ${underDirectory("path")}`) : undefined,
		deleteStagedUnder: sql(deleteStagedUnder),
		deleteStaging: sql(
			`${forcedDelete(parts, `${name}_parts`)} WHERE path >= @low AND path < @high AND ${startsWith("path", "@low")}`,
		),
		hasStaging: sql(
			`SELECT 1 AS found FROM ${parts} WHERE path >= @low AND path < @high AND ${startsWith("path", "@low")} LIMIT 1`,
		),
		stagedBytes: sql(
			`SELECT ${contentByteLength} AS len FROM ${parts} WHERE path = @path${adapter === "sqlite" ? "" : " FOR UPDATE"}`,
		),
		insertPart: sql(
			adapter === "sqlite"
				? `INSERT INTO ${parts} (rowid, path, start_offset, content) ` +
						`VALUES ((SELECT ${nextRowid} FROM ${parts}), @path, @offset, @content)`
				: `INSERT INTO ${parts} (path, start_offset, content) VALUES (@path, @offset, @content)`,
		),
		renameRow: sql(
			`UPDATE ${table} SET path = @dst, mtime_ms = @mtime WHERE path = @src${mysql ? "" : " RETURNING path"}`,
		),
		renameParts: sql(`UPDATE ${parts}${mysql ? " FORCE INDEX (PRIMARY)" : ""} SET path = @dst WHERE path = @src`),
		exists: sql(`SELECT path FROM ${table} WHERE path = @path`),
		updateTitle: sql(
			`UPDATE ${table} SET title = @title, title_source = @title_source, title_updated_at = @title_updated_at, ` +
				`mtime_ms = @mtime WHERE path = @path${mysql ? "" : " RETURNING path"}`,
		),
		titleRow: sql(`SELECT title, title_source, title_updated_at, mtime_ms FROM ${table} WHERE path = @path`),
		readFull: sql(
			`SELECT 0 AS kind, 0 AS start_offset, content, title, title_source, title_updated_at, byte_len FROM ${table} ` +
				`WHERE path = @path UNION ALL SELECT 1, start_offset, content, NULL, NULL, NULL, NULL FROM ${parts} ` +
				"WHERE path = @path",
		),
		// The session row holds bytes [0, length(content)), its parts the rest.
		// A head part starts before `@prefix`; the tail starts in the last part
		// starting at or before `byte_len - @suffix` (every part when none
		// does, i.e. the tail reaches into the row's own content). The row's
		// `byte_len` comes along, so a row with none is refused.
		readSlices: sql(
			`SELECT 0 AS kind, 0 AS start_offset, ` +
				`CASE WHEN @prefix > 0 THEN substr(${contentBytes}, 1, @prefix) ELSE ${emptyBytes} END AS head, ` +
				`CASE WHEN @suffix > 0 AND byte_len - @suffix < ${contentByteLength} ` +
				`THEN substr(${contentBytes}, ${position(`${greatest}(0, byte_len - @suffix) + 1`)}) ` +
				`ELSE ${emptyBytes} END AS tail, ` +
				`CASE WHEN @prefix > 0 THEN ${least}(${bigint("@prefix")}, ${contentByteLength}) ELSE 0 END AS head_want, ` +
				`CASE WHEN @suffix > 0 AND byte_len - @suffix < ${contentByteLength} ` +
				`THEN ${contentByteLength} - ${greatest}(0, byte_len - @suffix) ELSE 0 END AS tail_want, ` +
				`title, title_source, title_updated_at, byte_len FROM ${table} ` +
				`WHERE path = @path ` +
				`UNION ALL SELECT 1, start_offset, substr(${contentBytes}, 1, ${position("@prefix - start_offset")}), NULL, ` +
				`${least}(${contentByteLength}, ${bigint("@prefix")} - start_offset), 0, ` +
				`NULL, NULL, NULL, NULL FROM ${parts} WHERE path = @path AND start_offset < @prefix ` +
				`UNION ALL SELECT 2, start_offset, NULL, ` +
				`substr(${contentBytes}, ${position(`${greatest}(0, ${tailStart} - start_offset) + 1`)}), ` +
				`0, ${contentByteLength} - ${greatest}(0, ${tailStart} - start_offset), NULL, NULL, NULL, ` +
				`NULL FROM ${parts} WHERE @suffix > 0 AND path = @path AND start_offset >= (` +
				`SELECT coalesce(max(start_offset), -1) FROM ${parts} WHERE path = @path AND start_offset <= ${tailStart})`,
		),
		// readSlices' head windows of `count` paths at once, bound as `@p0` to `@p<count - 1>`: each
		// session row's own head with its title, kind 0, and each part that starts before `@prefix`, kind 1.
		// Every row also says where in the batch it was asked for (`slot`, `n` for `@p<n>`), so a row the
		// client moved to another path, or added under one, does not pass for that file's.
		readHeads: count => {
			const slot = `CASE path ${Array.from({ length: count }, (_, n) => `WHEN @p${n} THEN ${n}`).join(" ")} END`;
			return sql(
				`SELECT 0 AS kind, path, 0 AS start_offset, ` +
					`CASE WHEN @prefix > 0 THEN substr(${contentBytes}, 1, @prefix) ELSE ${emptyBytes} END AS head, ` +
					`CASE WHEN @prefix > 0 THEN ${least}(${bigint("@prefix")}, ${contentByteLength}) ELSE 0 END AS head_want, ` +
					`title, title_source, title_updated_at, byte_len, ${slot} AS slot FROM ${table} ` +
					`WHERE path IN (${inList("p", count)}) ` +
					`UNION ALL SELECT 1, path, start_offset, substr(${contentBytes}, 1, ${position("@prefix - start_offset")}), ` +
					`${least}(${contentByteLength}, ${bigint("@prefix")} - start_offset), ` +
					`NULL, NULL, NULL, NULL, ${slot} FROM ${parts} WHERE path IN (${inList("p", count)}) AND start_offset < @prefix`,
			);
		},
		// The session row holds bytes [0, length(content)), its parts the rest. The
		// parts read are those that end after the window's offset and start before
		// its end, from the last one starting at or before the offset (every part
		// when none does, i.e. the window starts in the row's own content). Each
		// piece is at most the window's take from where the window enters it; its
		// row position is the 1-based `offset + 1`, clamped where the row cannot
		// reach. Each is the untitled or the titled window's, as the session row's
		// title time picks.
		readFrom: sql(
			`SELECT 0 AS kind, 0 AS start_offset, byte_len, CASE WHEN coalesce(${titleTimeBytes}, 0) = 0 ` +
				`THEN CASE WHEN ${bigint("@offset")} < ${contentByteLength} ` +
				`THEN substr(${contentBytes}, ${position("@row_from")}, ${position("@take")}) ELSE ${emptyBytes} END ` +
				`ELSE CASE WHEN ${bigint("@titled_offset")} < ${contentByteLength} ` +
				`THEN substr(${contentBytes}, ${position("@titled_row_from")}, ${position("@titled_take")}) ` +
				`ELSE ${emptyBytes} END END AS bytes, ` +
				`CASE WHEN coalesce(${titleTimeBytes}, 0) = 0 ` +
				`THEN CASE WHEN ${bigint("@offset")} < ${contentByteLength} ` +
				`THEN ${least}(${bigint("@take")}, ${contentByteLength} - ${bigint("@offset")}) ELSE 0 END ` +
				`ELSE CASE WHEN ${bigint("@titled_offset")} < ${contentByteLength} ` +
				`THEN ${least}(${bigint("@titled_take")}, ${contentByteLength} - ${bigint("@titled_offset")}) ELSE 0 END END AS want, ` +
				`title, title_source, title_updated_at FROM ${table} WHERE path = @path ` +
				`UNION ALL SELECT 1, start_offset, NULL, ` +
				`substr(${contentBytes}, ${position(`${greatest}(0, ${windowBound("offset", bigint)} - start_offset) + 1`)}, ` +
				`${windowBound("take", position)}), ` +
				`${least}(${windowBound("take", bigint)}, ` +
				`${contentByteLength} - ${greatest}(0, ${windowBound("offset", bigint)} - start_offset)), NULL, NULL, NULL ` +
				`FROM ${parts} WHERE path = @path AND start_offset < ${windowBound("end", bigint)} ` +
				`AND start_offset + ${contentByteLength} > ${windowBound("offset", bigint)} AND start_offset >= (` +
				`SELECT coalesce(max(start_offset), -1) FROM ${parts} WHERE path = @path ` +
				`AND start_offset <= ${windowBound("offset", bigint)})`,
		),
		// Return only overlapping bytes, not a whole first or last part. Beside the bytes each row returns its
		// kind (0 the session row, 1 a part), where it starts (0 for the session row, a part's `start_offset`) and
		// `want`, the count of bytes this row holds for the range, which is the length of the very substring the
		// row projects: zero for a session row the range misses and for a zero-width range, and the row's whole
		// overlap with the range otherwise. A read answers the range only from rows that hold the bytes `want`
		// says they do and tile the range from where it enters each of them ({@link SqlSessionStorage.readRange}),
		// so no row shortens, moves or doubles a range in silence. The session row also brings its `byte_len` as
		// `size` (a part row `NULL`), so the read knows how much of the range the file holds. No title payload:
		// the physical data returned is the requested range's bytes and at most four integers per row.
		readRange: sql(
			`SELECT kind, start_offset, want, bytes, size FROM (` +
				`SELECT 0 AS kind, 0 AS start_offset, CASE WHEN ${bigint("@offset")} < ${contentByteLength} ` +
				`THEN ${least}(${bigint("@take")}, ${contentByteLength} - ${bigint("@offset")}) ELSE 0 END AS want, ` +
				`CASE WHEN ${bigint("@offset")} < ${contentByteLength} ` +
				`THEN substr(${contentBytes}, ${position("@row_from")}, ${position("@take")}) ELSE ${emptyBytes} END AS bytes, ` +
				`byte_len AS size FROM ${table} WHERE path = @path ` +
				`UNION ALL SELECT 1, start_offset, ` +
				`${least}(${bigint("@end")}, start_offset + ${contentByteLength}) - ${greatest}(${bigint("@offset")}, start_offset) AS want, ` +
				`substr(${contentBytes}, ${position(`${greatest}(${bigint("@offset")}, start_offset) - start_offset + 1`)}, ` +
				`${position(`${least}(${bigint("@end")}, start_offset + ${contentByteLength}) - ${greatest}(${bigint("@offset")}, start_offset)`)}) AS bytes, ` +
				`NULL FROM ${parts} WHERE path = @path AND start_offset < ${bigint("@end")} ` +
				`AND start_offset + ${contentByteLength} > ${bigint("@offset")} AND start_offset >= (` +
				`SELECT coalesce(max(p.start_offset), -1) FROM ${parts} AS p WHERE p.path = @path AND p.start_offset <= ${bigint("@offset")})` +
				`) AS range_bytes ORDER BY start_offset`,
		),
		// Only the row's own bytes from `@offset` on (`@row_from` is the 1-based
		// `@offset + 1`, clamped as in readFrom), so a read from inside the content
		// of a row an older version wrote never fetches what precedes it. The part
		// the read starts at is the last one starting at or before `@offset`, or,
		// when `@offset` is inside the row's own content, the one starting where
		// that content ends.
		readChunksStart: sql(
			`SELECT 0 AS lead_at, byte_len, ${contentByteLength} AS content_len, title, title_source, title_updated_at, ` +
				`CASE WHEN ${bigint("@offset")} < ${contentByteLength} ` +
				`THEN substr(${contentBytes}, ${position("@row_from")}, ${position("@take")}) ` +
				`ELSE ${emptyBytes} END AS head, ` +
				`CASE WHEN @lead > 0 THEN substr(${contentBytes}, 1, ${position("@lead")}) ELSE ${emptyBytes} END AS lead_row, ` +
				`(SELECT coalesce(max(p.start_offset), -1) ${startPart}) AS first_part, ` +
				`${partId ? `(SELECT ${partId} ${startPart} ORDER BY p.start_offset DESC LIMIT 1)` : "NULL"} AS first_id` +
				(mysql
					? `, (SELECT t.start_offset ${tailPart}) AS tail_part, ` +
						`(SELECT ${partDigestOf("t.start_offset", "cast(t.content AS binary)")} ${tailPart}) AS tail_digest`
					: "") +
				` FROM ${table} AS r WHERE r.path = @path` +
				// The parts of the session's first `@lead` bytes, each up to `@lead`: in this statement, so from the
				// state the row above comes from.
				` UNION ALL SELECT 1 + l.start_offset, NULL, NULL, NULL, NULL, NULL, NULL, ` +
				`substr(${bytesOf("l.content")}, 1, ${position(`${bigint("@lead")} - l.start_offset`)}), NULL, NULL` +
				(mysql ? ", NULL, NULL" : "") +
				` FROM ${parts} AS l WHERE l.path = @path AND l.start_offset < ${bigint("@lead")} AND l.start_offset >= ` +
				`(SELECT ${byteLengthOf("s.content")} FROM ${table} AS s WHERE s.path = @path) ORDER BY 1`,
		),
		readCover: sql(
			`SELECT 's' AS k, ${adapter === "sqlite" ? coverStartPart : "0"} AS o, r.byte_len, r.mtime_ms, r.title, ` +
				`r.title_source, r.title_updated_at, NULL AS d FROM ${table} AS r WHERE r.path = @path ` +
				`UNION ALL SELECT 'h', 0, NULL, NULL, NULL, NULL, NULL, ` +
				`${coverDigestOf("0", `substr(${contentBytes}, 1, ${position("@lead")})`)} ` +
				`FROM ${table} WHERE path = @path AND ${bigint("@lead")} > 0 ` +
				`UNION ALL SELECT 'h', l.start_offset, NULL, NULL, NULL, NULL, NULL, ` +
				`${coverDigestOf("l.start_offset", `substr(${bytesOf("l.content")}, 1, ${position(leadLeft)})`)} ` +
				`FROM ${parts} AS l WHERE l.path = @path AND l.start_offset < ${bigint("@lead")} ` +
				`AND l.start_offset >= ${sessionRowOf(byteLengthOf("s.content"))} ` +
				`UNION ALL SELECT 'r', ${offsetInt}, NULL, NULL, NULL, NULL, NULL, ` +
				`${coverDigestOf(offsetInt, `substr(${contentBytes}, ${position("@row_from")}, ${position("@take")})`)} ` +
				`FROM ${table} WHERE path = @path AND ${bigint("@offset")} < ${contentByteLength}` +
				(adapter === "sqlite"
					? ""
					: ` UNION ALL SELECT 'r', p.start_offset, NULL, NULL, NULL, NULL, NULL, ` +
						`${coverDigestOf("p.start_offset", bytesOf("p.content"))} ` +
						`FROM ${parts} AS p WHERE p.path = @path AND p.start_offset < ${sessionRowOf("s.byte_len")} ` +
						`AND ${bigint("@offset")} < ${sessionRowOf("s.byte_len")} ` +
						`AND p.start_offset >= (SELECT coalesce(max(q.start_offset), -1) FROM ${parts} AS q ` +
						`WHERE q.path = @path AND q.start_offset <= ` +
						`${greatest}(${bigint("@offset")}, ${sessionRowOf(byteLengthOf("s.content"))}))`),
		),
		readCoverParts:
			adapter === "sqlite"
				? sql(
						`SELECT start_offset, substr(${contentBytes}, max(@from - start_offset, 0) + 1, ` +
							`@end - max(@from, start_offset)) AS content FROM ${parts} WHERE path = @path ` +
							"AND start_offset >= @first AND start_offset < @end ORDER BY start_offset",
					)
				: undefined,
		readParts: sql(pageOfParts),
		// The halves of each item's SHA-256 in hex, read as unsigned 64-bit integers, XORed and printed in hex
		// again. `CAST(content AS binary)` keeps the bytes (utf8mb4_bin's PAD SPACE only affects comparisons).
		readChunksDigest: mysql
			? sql(
					"SELECT CONCAT(LPAD(HEX(BIT_XOR(CAST(CONV(SUBSTR(d.h, 1, 16), 16, 10) AS UNSIGNED))), 16, '0'), " +
						"LPAD(HEX(BIT_XOR(CAST(CONV(SUBSTR(d.h, 17, 16), 16, 10) AS UNSIGNED))), 16, '0')) AS digest FROM (" +
						`SELECT ${partDigestOf("CAST(@offset AS SIGNED)", `substr(${contentBytes}, @row_from, @take)`)} ` +
						`AS h FROM ${table} WHERE path = @path AND @offset < ${contentByteLength} ` +
						`UNION ALL SELECT ${partDigestOf("start_offset", `substr(${contentBytes}, 1, @end - start_offset)`)} ` +
						`FROM ${parts} WHERE path = @path AND start_offset >= @first AND start_offset < @end) AS d`,
				)
			: undefined,
		partRowids:
			adapter === "sqlite"
				? {
						next: sql(`SELECT CAST(${nextRowid} AS TEXT) AS next_rowid FROM ${parts}`),
						insert: sql(
							`INSERT INTO ${parts} (rowid, path, start_offset, content) VALUES (@rowid, @path, @offset, @content)`,
						),
					}
				: undefined,
		createBlobsTable: mysql
			? `CREATE TABLE IF NOT EXISTS ${blobs} (` +
				`sha256 CHAR(64) NOT NULL PRIMARY KEY, ` +
				`content LONGBLOB NOT NULL, ` +
				`byte_len BIGINT NOT NULL, ` +
				`mime_type VARCHAR(127) NULL, ` +
				`created_ms BIGINT NOT NULL` +
				mysqlTable
			: `CREATE TABLE IF NOT EXISTS ${blobs} (` +
				`sha256 TEXT PRIMARY KEY, ` +
				`content ${adapter === "sqlite" ? "BLOB" : "BYTEA"} NOT NULL, ` +
				`byte_len ${integer} NOT NULL, ` +
				`mime_type TEXT, ` +
				`created_ms ${integer} NOT NULL` +
				`)`,
		insertBlob: sql(
			`INSERT INTO ${blobs} (sha256, content, byte_len, mime_type, created_ms) ` +
				`VALUES (@sha256, @content, @len, @mime, ${databaseNowMs}) ` +
				(mysql
					? `ON DUPLICATE KEY UPDATE created_ms = GREATEST(created_ms, ${databaseNowMs})`
					: "ON CONFLICT (sha256) DO NOTHING RETURNING sha256"),
		),
		claimBlob: mysql
			? undefined
			: sql(
					`INSERT INTO ${blobs} AS b (sha256, content, byte_len, mime_type, created_ms) ` +
						`SELECT sha256, content, byte_len, mime_type, ${databaseNowMs} FROM ${blobs} WHERE sha256 = @sha256 ` +
						`ON CONFLICT (sha256) DO UPDATE SET ` +
						`created_ms = ${adapter === "sqlite" ? "max" : "GREATEST"}(b.created_ms, excluded.created_ms) RETURNING sha256`,
				),
		selectBlobs: count =>
			sql(`SELECT sha256, content, byte_len FROM ${blobs} WHERE sha256 IN (${inList("h", count)})`),
		selectBlobSizes: count => sql(`SELECT sha256, byte_len FROM ${blobs} WHERE sha256 IN (${inList("h", count)})`),
		blobDigests:
			adapter === "sqlite"
				? undefined
				: count =>
						sql(
							`SELECT sha256, ${mysql ? "SHA2(content, 256)" : "encode(sha256(content), 'hex')"} AS digest ` +
								`FROM ${blobs} WHERE sha256 IN (${inList("h", count)}) AND byte_len = ${blobByteLength}`,
						),
		repairBlob: sql(`UPDATE ${blobs} SET content = @content, byte_len = @len WHERE sha256 = @sha256`),
		deleteBlobs: count => sql(`DELETE FROM ${blobs} WHERE sha256 IN (${inList("h", count)})`),
		lockBlobs: (count, exclusive) =>
			sql(
				`SELECT sha256 FROM ${blobs} WHERE sha256 IN (${inList("h", count)}) ORDER BY sha256` +
					(adapter === "sqlite" ? "" : exclusive ? " FOR UPDATE" : mysql ? " LOCK IN SHARE MODE" : " FOR SHARE"),
			),
		sweepCandidates: sql(
			`SELECT b.sha256 AS sha256, b.byte_len AS byte_len FROM ${blobs} AS b WHERE b.created_ms < @before ` +
				`AND NOT EXISTS (SELECT 1 FROM ${refs} AS r WHERE r.sha256 = b.sha256)`,
		),
		blobAges: count =>
			sql(
				`SELECT sha256, created_ms, ${databaseNowMs} AS now_ms FROM ${blobs} WHERE sha256 IN (${inList("h", count)})`,
			),
		clockMs: sql(`SELECT ${databaseNowMs} AS now_ms`),
		// Not through `sql`, which reads `@name` as a bound value.
		maxPacket: mysql ? { sql: "SELECT @@max_allowed_packet AS max_packet", params: [] } : undefined,
		createRefsTable: mysql
			? `CREATE TABLE IF NOT EXISTS ${refs} (` +
				`path VARCHAR(512) NOT NULL, sha256 CHAR(64) NOT NULL, PRIMARY KEY (path, sha256), ` +
				`INDEX ${name}_rhash (sha256)` +
				mysqlTable
			: `CREATE TABLE IF NOT EXISTS ${refs} (path TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (path, sha256))`,
		createRefsIndex: mysql ? undefined : `CREATE INDEX IF NOT EXISTS ${name}_rhash ON ${refs} (sha256)`,
		insertRef: sql(
			`INSERT INTO ${refs} (path, sha256) VALUES (@path, @sha256) ` +
				(mysql ? "ON DUPLICATE KEY UPDATE path = path" : "ON CONFLICT (path, sha256) DO NOTHING"),
		),
		refsOf: count => sql(`SELECT sha256, path FROM ${refs} WHERE path IN (${inList("p", count)})`),
		referenced: count => sql(`SELECT DISTINCT sha256 FROM ${refs} WHERE sha256 IN (${inList("h", count)})`),
		deleteRef: sql(`DELETE FROM ${refs} WHERE path = @path AND sha256 = @sha256`),
		danglingRefs: sql(
			`SELECT r.path AS path, r.sha256 AS sha256 FROM ${refs} AS r ` +
				`WHERE substr(r.path, 1, ${BLOB_PARTS_PATH.length}) <> '${BLOB_PARTS_PATH}' AND r.path <> '${REFS_COMPLETE_PATH}' ` +
				`AND NOT EXISTS (SELECT 1 FROM ${table} AS f WHERE f.path = r.path)`,
		),
		// The statement looks for the session row again: PostgreSQL's look sees every commit before it, and SQLite
		// runs one writer at a time. MySQL's sweep reads the rows itself and drops each reference by its key (see
		// #dropDanglingRefs).
		deleteDanglingRef: sql(
			`DELETE FROM ${refs} WHERE path = @path AND sha256 = @sha256 ` +
				`AND NOT EXISTS (SELECT 1 FROM ${table} AS f WHERE f.path = @path)`,
		),
		createKeptTable: mysql
			? `CREATE TABLE IF NOT EXISTS ${kept} (` +
				`sha256 CHAR(64) NOT NULL PRIMARY KEY, ` +
				`kept_ms BIGINT NOT NULL` +
				mysqlTable
			: `CREATE TABLE IF NOT EXISTS ${kept} (sha256 TEXT PRIMARY KEY, kept_ms ${integer} NOT NULL)`,
		insertKept: sql(
			`INSERT INTO ${kept} (sha256, kept_ms) VALUES (@sha256, @kept) ` +
				(mysql ? "ON DUPLICATE KEY UPDATE sha256 = sha256" : "ON CONFLICT (sha256) DO NOTHING"),
		),
		deleteKept: count => sql(`DELETE FROM ${kept} WHERE sha256 IN (${inList("h", count)})`),
		// On PostgreSQL as well as MySQL, not MySQL alone: the record's insert runs inside a session delete's own
		// transaction, so a privilege it lacks is found at start-up, where it only turns the record off. Each
		// probe is the shape of the real statement so it needs what the statement needs: PostgreSQL's insert ends
		// `ON CONFLICT (sha256) DO NOTHING`, whose conflict check reads the table, so it needs SELECT as well as
		// INSERT; MySQL's ends `ON DUPLICATE KEY UPDATE`, which needs UPDATE. SQLite has no privileges and takes
		// no probe: a probe's transaction would wait in the store's own per-file call queue, which start-up holds,
		// before it sent any statement, so it would never run.
		keptProbes:
			adapter === "sqlite"
				? []
				: [
						{
							table: `${name}_kept`,
							// Values from a derived table, not a read of real rows; the `ON CONFLICT`/`ON DUPLICATE
							// KEY` is what the real insert carries, so the probe needs exactly its privileges.
							privilege: mysql ? "INSERT" : "INSERT or SELECT",
							probe: sql(
								`INSERT INTO ${kept} (sha256, kept_ms) ` +
									"SELECT s, m FROM (SELECT '' AS s, 0 AS m) AS probe WHERE 1 = 0 " +
									(mysql ? "ON DUPLICATE KEY UPDATE sha256 = sha256" : "ON CONFLICT (sha256) DO NOTHING"),
							),
						},
						...(mysql
							? [
									{
										table: `${name}_kept`,
										privilege: "UPDATE",
										probe: sql(`UPDATE ${kept} SET kept_ms = 0 WHERE 1 = 0`),
									},
								]
							: []),
						{ table: `${name}_kept`, privilege: "DELETE", probe: sql(`DELETE FROM ${kept} WHERE 1 = 0`) },
					],
		// How the kept table's own statements bound a lock they meet. PostgreSQL's go inside the probe's own
		// transaction as `SET LOCAL`, which ends with it and touches no other caller. MySQL's and MariaDB's are the
		// connection's, so they go on the connection the kept open reserves for itself, which sets them back before
		// it gives the connection back (see #openKeptTable): there the kept table's statements take a METADATA
		// lock, bounded by `lock_wait_timeout` (a day on MariaDB and a year on MySQL by default), not by
		// `innodb_lock_wait_timeout`, so both are set. Measured with the table locked: the probe shows as `Waiting
		// for table metadata lock` and this 2 s ends it. SQLite has no such knob.
		keptProbeWaits: {
			postgres: {
				inTransaction: ["SET LOCAL lock_timeout = '2s'", "SET LOCAL statement_timeout = '5s'"],
				onOwn: [],
			},
			mysql: {
				inTransaction: [],
				onOwn: [
					{ variable: "innodb_lock_wait_timeout", seconds: 2 },
					{ variable: "lock_wait_timeout", seconds: 2 },
				],
			},
			sqlite: { inTransaction: [], onOwn: [] },
		}[adapter],
		lockSessionRowsForWrite:
			adapter === "sqlite"
				? undefined
				: (count, under) =>
						sql(
							// MySQL and MariaDB: the directory's range by the primary key whatever the row estimates, as a
							// scan of the whole key would lock every row of the table: FORCE INDEX takes out a scan of the
							// table and `mtime_ms`, which only the row holds, a scan of the key alone (see
							// DialectQueries.lockSessionRowsForWrite).
							`SELECT path${under && mysql ? `, mtime_ms FROM ${table} FORCE INDEX (PRIMARY)` : ` FROM ${table}`}` +
								" WHERE " +
								[
									// The paths named beside the directory, if any (never `IN ()`, which no dialect accepts).
									...(count > 0 ? [`path IN (${inList("p", count)})`] : []),
									// The rows under `@dir`, the only ones the directory delete takes: those whose prefix is
									// exactly `@dir`, by the directory's range (on PostgreSQL of `path COLLATE "C"`), so the
									// lock reads and locks only those rows (on MySQL and MariaDB, and the gaps around them).
									...(under ? [`(${underDirectory("path")})`] : []),
								].join(" OR ") +
								" ORDER BY path FOR UPDATE",
						),
		sessionRowsOf: mysql
			? count => sql(`SELECT path FROM ${table} WHERE path IN (${inList("p", count)})`)
			: undefined,
		primaryKey: {
			postgres: undefined,
			mysql: sql(
				"SELECT COLUMN_NAME AS name FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() " +
					"AND TABLE_NAME = @table AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY ORDINAL_POSITION",
			),
			sqlite: sql("SELECT name FROM pragma_table_info(@table) WHERE pk > 0 ORDER BY pk"),
		}[adapter],
		lease:
			adapter === "sqlite"
				? undefined
				: buildLeaseQueries(
						adapter,
						relation(leaseName),
						relation(foldIdentifier(leaseName)),
						leaseName,
						leaseExpiryMs,
						leaseHeartbeatMs,
					),
		ids: {
			createTable: mysql
				? `CREATE TABLE IF NOT EXISTS ${ids} (` +
					`path VARCHAR(512) NOT NULL PRIMARY KEY, session_id VARCHAR(255) NOT NULL, ` +
					`INDEX ${name}_sid (session_id)` +
					mysqlTable
				: `CREATE TABLE IF NOT EXISTS ${ids} (path TEXT PRIMARY KEY, session_id TEXT NOT NULL)`,
			createIndex: mysql ? undefined : `CREATE INDEX IF NOT EXISTS ${name}_sid ON ${ids} (session_id)`,
			createPathIndex:
				adapter === "postgres"
					? `CREATE INDEX IF NOT EXISTS ${`${name}_ids_cpath`.slice(0, 63)} ON ${ids} (path COLLATE "C")`
					: undefined,
			upsert: sql(
				`INSERT INTO ${ids} (path, session_id) VALUES (@path, @sid) ` +
					{
						postgres:
							"ON CONFLICT (path) DO UPDATE SET session_id = excluded.session_id " +
							`WHERE ${ids}.session_id IS DISTINCT FROM excluded.session_id`,
						mysql: "ON DUPLICATE KEY UPDATE session_id = @sid",
						sqlite:
							"ON CONFLICT (path) DO UPDATE SET session_id = excluded.session_id " +
							`WHERE ${ids}.session_id IS NOT excluded.session_id`,
					}[adapter],
			),
			delete: sql(`DELETE FROM ${ids} WHERE path = @path`),
			move: sql(`UPDATE ${ids} SET path = @dst WHERE path = @src`),
			rowsOf: mysql ? count => sql(`SELECT path FROM ${ids} WHERE path IN (${inList("p", count)})`) : undefined,
			// The row goes only where its path has no session row: one another store committed there after this
			// delete's session statements keeps it (PostgreSQL reads at each statement's start; SQLite has one writer).
			deleteGone: mysql
				? undefined
				: sql(
						`DELETE FROM ${ids} WHERE path = @path ` +
							`AND NOT EXISTS (SELECT 1 FROM ${table} AS f WHERE f.path = @path)${takenRows}`,
					),
			deleteGoneUnder: mysql
				? undefined
				: sql(
						`DELETE FROM ${ids} WHERE ${underDirectory("path")} ` +
							`AND NOT EXISTS (SELECT 1 FROM ${table} AS f WHERE f.path = ${ids}.path)${takenRows}`,
					),
			// MySQL reads which rows go without a lock, then deletes each by its key: a locking read or a delete
			// that finds no row still locks a gap.
			goneOf: mysql
				? count =>
						sql(
							`SELECT i.path AS path FROM ${ids} AS i WHERE i.path IN (${inList("p", count)}) ` +
								`AND NOT EXISTS (SELECT 1 FROM ${table} AS f WHERE f.path = i.path)`,
						)
				: undefined,
			goneUnder: mysql
				? sql(
						`SELECT i.path AS path FROM ${ids} AS i WHERE ${underDirectory("i.path")} ` +
							`AND NOT EXISTS (SELECT 1 FROM ${table} AS f WHERE f.path = i.path)`,
					)
				: undefined,
			restoreLive:
				adapter === "postgres"
					? count =>
							sql(
								`INSERT INTO ${ids} (path, session_id) SELECT r.path, r.session_id FROM (VALUES ` +
									Array.from({ length: count }, (_unused, index) => `(@p${index}, @s${index})`).join(", ") +
									") AS r (path, session_id) WHERE EXISTS " +
									`(SELECT 1 FROM ${table} AS f WHERE f.path = r.path FOR KEY SHARE) ON CONFLICT (path) DO NOTHING`,
							)
					: undefined,
			lockRow: mysql ? sql(`SELECT path, session_id FROM ${ids} WHERE path = @path FOR UPDATE`) : undefined,
			byId: sql(
				`SELECT f.path AS path, f.mtime_ms AS mtime_ms, f.byte_len AS byte_len FROM ${ids} AS i ` +
					`JOIN ${table} AS f ON f.path = i.path WHERE i.session_id = @sid`,
			),
			byPrefix: sql(
				`SELECT f.path AS path, f.mtime_ms AS mtime_ms, f.byte_len AS byte_len FROM ${ids} AS i ` +
					`JOIN ${table} AS f ON f.path = i.path WHERE i.session_id >= @low AND i.session_id < @high ` +
					`AND ${startsWith("i.session_id", "@low")}`,
			),
			byPrefixFrom: sql(
				`SELECT f.path AS path, f.mtime_ms AS mtime_ms, f.byte_len AS byte_len FROM ${ids} AS i ` +
					`JOIN ${table} AS f ON f.path = i.path WHERE i.session_id >= @low ` +
					`AND ${startsWith("i.session_id", "@low")}`,
			),
			sidIndexes: {
				postgres: undefined,
				mysql: sql(
					"SELECT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() " +
						"AND TABLE_NAME = @table AND COLUMN_NAME = 'session_id' AND SEQ_IN_INDEX = 1",
				),
				sqlite: sql(
					"SELECT l.name AS name FROM pragma_index_list(@table) AS l, pragma_index_info(l.name) AS c " +
						"WHERE c.seqno = 0 AND c.name = 'session_id' AND l.partial = 0",
				),
			}[adapter],
		},
		spend: {
			createTable: mysql
				? `CREATE TABLE IF NOT EXISTS ${spends} (` +
					"path VARCHAR(512) NOT NULL PRIMARY KEY, summary TEXT NOT NULL, mtime BIGINT NOT NULL" +
					mysqlTable
				: `CREATE TABLE IF NOT EXISTS ${spends} (path TEXT PRIMARY KEY, summary TEXT NOT NULL, mtime ${integer} NOT NULL)`,
			upsert: sql(
				`INSERT INTO ${spends} (path, summary, mtime) VALUES (@path, @summary, @mtime) ` +
					(mysql
						? "ON DUPLICATE KEY UPDATE summary = @summary, mtime = @mtime"
						: "ON CONFLICT (path) DO UPDATE SET summary = excluded.summary, mtime = excluded.mtime"),
			),
			setMtime: sql(`UPDATE ${spends} SET mtime = @mtime WHERE path = @path`),
			move: sql(`UPDATE ${spends} SET path = @dst, mtime = @mtime WHERE path = @src`),
			rowsOf: count =>
				sql(
					`SELECT s.path AS path, s.summary AS summary, s.mtime AS mtime, f.byte_len AS byte_len, ` +
						`f.mtime_ms AS mtime_ms FROM ${spends} AS s LEFT JOIN ${table} AS f ON f.path = s.path ` +
						`WHERE s.path IN (${inList("p", count)})`,
				),
			deleteOf: count => sql(`${forcedDelete(spends, `${name}_spend`)} WHERE path IN (${inList("p", count)})`),
			read: count =>
				sql(
					"SELECT f.path AS path, f.byte_len AS byte_len, f.mtime_ms AS mtime_ms, s.summary AS summary, " +
						`s.mtime AS spend_mtime FROM ${table} AS f LEFT JOIN ${spends} AS s ON s.path = f.path ` +
						`WHERE f.path IN (${inList("p", count)})`,
				),
			updateTitleIf: sql(
				`UPDATE ${table} SET title = @title, title_source = @title_source, title_updated_at = @title_updated_at, ` +
					`mtime_ms = @mtime WHERE path = @path AND mtime_ms = @old_mtime AND byte_len = @old_len` +
					(mysql ? "" : " RETURNING path"),
			),
			// The target keeps the plain `UPDATE <table> SET title = ` shape of every title update, unaliased and
			// unqualified in its WHERE (the subquery's columns have names of their own).
			updateTitleReturning:
				adapter === "postgres"
					? sql(
							`UPDATE ${table} SET title = @title, title_source = @title_source, ` +
								"title_updated_at = @title_updated_at, mtime_ms = @mtime FROM (SELECT path AS old_path, " +
								`byte_len AS old_len, mtime_ms AS old_mtime FROM ${table} WHERE path = @path FOR UPDATE) AS o ` +
								"WHERE path = o.old_path RETURNING o.old_path AS path, o.old_len AS byte_len, " +
								"o.old_mtime AS mtime_ms",
						)
					: undefined,
			// The insert reads the table too, so it needs SELECT as well; a WHERE that is never true changes no row
			// and locks none.
			privilegeProbes: mysql
				? [
						{
							privilege: "INSERT and SELECT",
							probe: sql(
								`INSERT INTO ${spends} (path, summary, mtime) SELECT path, summary, mtime FROM ${spends} WHERE 1 = 0`,
							),
						},
						{ privilege: "UPDATE", probe: sql(`UPDATE ${spends} SET path = path WHERE 1 = 0`) },
						{ privilege: "DELETE", probe: sql(`DELETE FROM ${spends} WHERE 1 = 0`) },
					]
				: [],
		},
	};
}

/**
 * `name` as PostgreSQL resolves it unquoted: ASCII `A`-`Z` folded to lower case and
 * every other character kept (`downcase_identifier` in a multibyte encoding). The
 * names the store takes ({@link IDENT_RE}, {@link LEASE_IDENT_RE}) are unquoted ASCII,
 * so `OMP_X` and `omp_x` are one table; folding `A`-`Z` alone keeps this true if
 * those patterns ever admit other letters.
 */
function foldIdentifier(name: string): string {
	return name.replace(/[A-Z]/g, letter => letter.toLowerCase());
}

function buildLeaseQueries(
	adapter: "postgres" | "mysql",
	leases: string,
	/** `leases` as PostgreSQL resolves it ({@link foldIdentifier}): its session lock's key. Unused on MySQL. */
	resolvedLeases: string,
	leaseName: string,
	expiryMs: number,
	heartbeatMs: number,
): LeaseQueries {
	const sql = (template: string): Statement => statement(adapter, template);
	const mysql = adapter === "mysql";
	// Milliseconds since the epoch on the database clock, read when the
	// statement runs: PostgreSQL's now() would be the transaction's start.
	const now = mysql
		? "CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS SIGNED)"
		: "(extract(epoch from clock_timestamp()) * 1000)::bigint";
	const expired = `${now} - ${Math.trunc(expiryMs)}`;
	// A heartbeat more than one expiry ahead of the database clock (another
	// login wrote it, a clock jumped) is expired too. Written as `now + expiry`:
	// subtracting `now` from a `bigint` heartbeat near its maximum overflows.
	const future = `${now} + ${Math.trunc(expiryMs)}`;
	const stale = (column: string) => `(${column} < ${expired} OR ${column} > ${future})`;
	const columns = "session_id, holder, host, pid, acquired_at, heartbeat_at";
	const values = `@sid, @holder, @host, @pid, ${now}, ${now}`;
	const sessions = (count: number): string => Array.from({ length: count }, (_, index) => `@sid${index}`).join(", ");
	const holders = (count: number): string => Array.from({ length: count }, (_, index) => `@hld${index}`).join(", ");
	/**
	 * Whether `column` holds a token THIS STORE wrote, whichever of its acquisitions wrote it: every token it
	 * writes begins with the store's own {@link STORE_TOKEN_CHARS} hex digits (`SqlSessionStorageBackend`'s
	 * `#store`). `holder = @holder` is the narrower question, "the acquisition that bound `@holder`".
	 */
	const mine = (column: string): string => `substr(${column}, 1, ${STORE_TOKEN_CHARS}) = @store`;
	// The lock is per lease table: its qualified name as PostgreSQL resolves it, as a literal, goes before the session
	// id, so two spellings of one table take one lock.
	const leaseKey = `'${resolvedLeases.replace(/'/g, "''")}:'`;
	const sessionLock = (fn: string): string =>
		`SELECT pg_catalog.${fn}(${PG_SESSION_LOCK_CLASS}, pg_catalog.hashtext(pg_catalog.textcat(${leaseKey}, @sid)))`;
	const lockRow = `SELECT holder, CASE WHEN ${stale("heartbeat_at")} THEN 1 ELSE 0 END AS stale FROM ${leases} WHERE session_id = @sid`;
	const heldRow = `SELECT holder FROM ${leases} WHERE session_id = @sid AND holder = @holder`;
	const foreignRow = `SELECT holder FROM ${leases} WHERE session_id = @sid AND NOT ${mine("holder")} AND NOT ${stale("heartbeat_at")}`;
	const sharedLock = sessionLock("pg_advisory_xact_lock_shared");
	const heldFence = `${heldRow} FOR SHARE`;
	// The heartbeat's statements, with the session ids and each claim's own holder token either bound (`@sid0 …`,
	// `@hld0 …`) or written in as literals (see `heartbeatText`): a row is refreshed only while its holder is the
	// token of the acquisition that claimed it, never merely one of this store's. On PostgreSQL the first update
	// takes its rows `FOR UPDATE SKIP LOCKED`, as the sweep takes its own, so one row another transaction holds
	// cannot keep the beat from refreshing every other lease of this store. The holder is checked again on the
	// locked row, as the sweep checks its age again there.
	const heartbeatUpdate = (ids: string, tokens: string): string =>
		mysql
			? `UPDATE ${leases} SET heartbeat_at = ${now} WHERE holder IN (${tokens}) AND session_id IN (${ids})`
			: `UPDATE ${leases} SET heartbeat_at = ${now} WHERE session_id IN (SELECT session_id FROM ${leases} ` +
				`WHERE holder IN (${tokens}) AND session_id IN (${ids}) FOR UPDATE SKIP LOCKED) ` +
				`AND holder IN (${tokens}) RETURNING session_id`;
	// The rows the skip left behind that can no longer afford to wait for another beat: every row of these holders
	// the first update did not just refresh (it set theirs to now) and whose heartbeat is at least
	// {@link leaseSkipGraceMs} old. This one waits for the row lock, inside the beat's `lock_timeout`, and a wait
	// is a statement in flight, so it leaves the transaction nothing to be idle in. A row the first pass cannot
	// take is therefore attempted here rather than deferred for ever; under saturation it can still be skipped
	// past its expiry (traced at 33.840 s over 29 contended rows and taken at 32.119 s over 31), which is the
	// capacity limit the beat's order cannot remove. The beat applies the first pass's results before it sends any of these,
	// and sends one row to a transaction under a shared budget, so a wait that times out commits nothing of
	// another row and loses nothing already found; the rows behind it in that beat's queue wait for a later
	// beat, since at the deployed pool width one wait runs at a time.
	// As `stale()` does, this carries an explicit future arm: without it a row dated past the clock would read
	// as fresher than the grace and be deferred for ever, where every other age test in the protocol treats it
	// as stale. Pass 1 repairs such a row whenever it is not blocked on it; this closes the contended case.
	const staleEnoughToWaitFor =
		`(heartbeat_at <= ${now} - ${leaseSkipGraceMs(expiryMs, heartbeatMs)} ` +
		`OR heartbeat_at > ${now} + ${Math.trunc(expiryMs)})`;
	const heartbeatWaitingUpdate = (ids: string, tokens: string): string =>
		`UPDATE ${leases} SET heartbeat_at = ${now} WHERE holder IN (${tokens}) AND session_id IN (${ids}) ` +
		`AND ${staleEnoughToWaitFor} ` +
		(mysql ? "" : " RETURNING session_id");
	const heldByRows = (ids: string, tokens: string): string =>
		`SELECT session_id FROM ${leases} WHERE holder IN (${tokens}) AND session_id IN (${ids})`;
	// The sweep's marker is due once its heartbeat is over one sweep interval old, or that far ahead of the clock.
	const sweepDue = (column: string) =>
		`(${column} < ${now} - ${LEASE_SWEEP_INTERVAL_MS} OR ${column} > ${now} + ${LEASE_SWEEP_INTERVAL_MS})`;
	// A lease the sweep deletes: expired, and its heartbeat at least 24 hours old.
	const swept = `heartbeat_at <= ${now} - ${Math.max(LEASE_SWEEP_AGE_MS, Math.trunc(expiryMs))}`;
	return {
		// `session_id` is declared as the session table declares `path`.
		createTable: mysql
			? `CREATE TABLE IF NOT EXISTS ${leases} (` +
				`session_id VARCHAR(512) NOT NULL PRIMARY KEY, ` +
				`holder VARCHAR(64) NOT NULL, ` +
				`host VARCHAR(255) NOT NULL, ` +
				`pid BIGINT NOT NULL, ` +
				`acquired_at BIGINT NOT NULL, ` +
				`heartbeat_at BIGINT NOT NULL, ` +
				// The heartbeat updates one holder's rows; without this index
				// MySQL's UPDATE would lock every lease row it scans.
				`INDEX ${leaseName}_holder (holder)` +
				") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin"
			: `CREATE TABLE IF NOT EXISTS ${leases} (` +
				`session_id TEXT PRIMARY KEY, ` +
				`holder TEXT NOT NULL, ` +
				`host TEXT NOT NULL, ` +
				`pid BIGINT NOT NULL, ` +
				`acquired_at BIGINT NOT NULL, ` +
				`heartbeat_at BIGINT NOT NULL)`,
		createIndex: mysql ? undefined : `CREATE INDEX IF NOT EXISTS ${leaseName}_holder ON ${leases} (holder)`,
		claim: sql(
			`INSERT INTO ${leases} (${columns}) VALUES (${values}) ` +
				"ON CONFLICT (session_id) DO UPDATE SET holder = excluded.holder, host = excluded.host, pid = excluded.pid, " +
				`acquired_at = CASE WHEN ${leases}.holder = excluded.holder THEN ${leases}.acquired_at ` +
				"ELSE excluded.acquired_at END, heartbeat_at = excluded.heartbeat_at " +
				`WHERE ${stale(`${leases}.heartbeat_at`)} OR ${mine(`${leases}.holder`)} RETURNING holder`,
		),
		insert: sql(`INSERT INTO ${leases} (${columns}) VALUES (${values})`),
		take: sql(
			`UPDATE ${leases} SET acquired_at = CASE WHEN holder = @holder THEN acquired_at ELSE ${now} END, ` +
				`holder = @holder, host = @host, pid = @pid, heartbeat_at = ${now} WHERE session_id = @sid`,
		),
		heartbeat: count => sql(heartbeatUpdate(sessions(count), holders(count))),
		heldBy: count => sql(heldByRows(sessions(count), holders(count))),
		release: sql(`DELETE FROM ${leases} WHERE session_id = @sid AND holder = @holder`),
		claimLock: mysql ? undefined : sql(`${sessionLock("pg_try_advisory_xact_lock")} AS locked`),
		fenceLock: mysql ? undefined : sql(sharedLock),
		held: sql(heldFence),
		foreign: sql(foreignRow),
		fenceText: mysql
			? undefined
			: (claimed, sid, holder, store) => {
					if (!CANONICAL_SESSION_ID_RE.test(sid) || !HOLDER_RE.test(holder) || !STORE_RE.test(store)) {
						return undefined;
					}
					const literal = (template: string): string =>
						template
							.replaceAll("@sid", `'${sid}'`)
							.replaceAll("@holder", `'${holder}'`)
							.replaceAll("@store", `'${store}'`);
					return claimed ? [literal(heldFence)] : [literal(sharedLock), literal(foreignRow)];
				},
		heartbeatText: mysql
			? undefined
			: (holders, sessionIds) => {
					if (holders.length === 0 || sessionIds.length === 0) return undefined;
					if (!holders.every(holder => HOLDER_RE.test(holder))) return undefined;
					const literals = sessionIds.map(pgLeaseIdLiteral);
					if (!literals.every(literal => literal !== undefined)) return undefined;
					const ids = literals.join(", ");
					const tokens = holders.map(holder => `'${holder}'`).join(", ");
					return [
						`SET LOCAL lock_timeout = ${LEASE_HEARTBEAT_RELATION_LOCK_BOUND_MS}`,
						heartbeatUpdate(ids, tokens),
						heldByRows(ids, tokens),
					];
				},
		heartbeatWaitingText: mysql
			? undefined
			: (holders, sessionIds, boundMs) => {
					if (holders.length === 0 || sessionIds.length === 0) return undefined;
					if (!holders.every(holder => HOLDER_RE.test(holder))) return undefined;
					const literals = sessionIds.map(pgLeaseIdLiteral);
					if (!literals.every(literal => literal !== undefined)) return undefined;
					if (!Number.isSafeInteger(boundMs) || boundMs < 1) return undefined;
					const ids = literals.join(", ");
					const tokens = holders.map(holder => `'${holder}'`).join(", ");
					return [`SET LOCAL lock_timeout = ${boundMs}`, heartbeatWaitingUpdate(ids, tokens)];
				},
		// MySQL 8 and MariaDB refuse a NOWAIT locking read at once instead of waiting; the store retries it within its
		// bound. MySQL 8 spells the share lock FOR SHARE NOWAIT, MariaDB LOCK IN SHARE MODE NOWAIT.
		nowait: mysql
			? {
					mysql: {
						lock: sql(`${lockRow} FOR UPDATE NOWAIT`),
						held: sql(`${heldRow} FOR SHARE NOWAIT`),
						foreign: sql(`${foreignRow} FOR SHARE NOWAIT`),
						releaseLock: sql(`${heldRow} FOR UPDATE NOWAIT`),
					},
					mariadb: {
						lock: sql(`${lockRow} FOR UPDATE NOWAIT`),
						held: sql(`${heldRow} LOCK IN SHARE MODE NOWAIT`),
						foreign: sql(`${foreignRow} LOCK IN SHARE MODE NOWAIT`),
						releaseLock: sql(`${heldRow} FOR UPDATE NOWAIT`),
					},
				}
			: undefined,
		insertWithin: mysql
			? seconds =>
					sql(
						`SET STATEMENT innodb_lock_wait_timeout = ${Math.max(1, Math.ceil(seconds))} FOR ` +
							`INSERT INTO ${leases} (${columns}) VALUES (${values})`,
					)
			: undefined,
		probe: sql(
			`SELECT host, pid, CASE WHEN ${stale("heartbeat_at")} THEN 1 ELSE 0 END AS stale ` +
				`FROM ${leases} WHERE session_id = @sid`,
		),
		probeLimit: mysql
			? {
					mysql: {
						set: sql("SET SESSION max_execution_time = @limit"),
						value: ms => ms,
						reset: "SET SESSION max_execution_time = DEFAULT",
					},
					mariadb: {
						set: sql("SET SESSION max_statement_time = @limit"),
						value: ms => ms / 1000,
						reset: "SET SESSION max_statement_time = DEFAULT",
					},
				}
			: undefined,
		sweepMarker: mysql
			? sql(
					`SELECT CASE WHEN ${sweepDue("heartbeat_at")} THEN 1 ELSE 0 END AS due FROM ${leases} ` +
						"WHERE session_id = @sid FOR UPDATE NOWAIT",
				)
			: sql(
					`INSERT INTO ${leases} (${columns}) VALUES (${values}) ` +
						"ON CONFLICT (session_id) DO UPDATE SET holder = excluded.holder, host = excluded.host, " +
						"pid = excluded.pid, acquired_at = excluded.acquired_at, heartbeat_at = excluded.heartbeat_at " +
						`WHERE ${sweepDue(`${leases}.heartbeat_at`)} RETURNING holder`,
				),
		sweep: mysql
			? undefined
			: sql(
					`DELETE FROM ${leases} WHERE session_id IN (SELECT session_id FROM ${leases} WHERE ${swept} ` +
						`AND session_id <> @marker FOR UPDATE SKIP LOCKED) AND ${swept} RETURNING session_id`,
				),
		sweepCandidates: mysql
			? sql(`SELECT session_id FROM ${leases} WHERE ${swept} AND session_id <> @marker`)
			: undefined,
		sweepLock: mysql
			? sql(`SELECT session_id FROM ${leases} WHERE session_id = @sid0 AND ${swept} FOR UPDATE SKIP LOCKED`)
			: undefined,
		sweepRowLock: mysql
			? sql(`SELECT session_id FROM ${leases} WHERE session_id = @sid0 AND ${swept} FOR UPDATE NOWAIT`)
			: undefined,
		sweepDelete: mysql ? sql(`DELETE FROM ${leases} WHERE session_id = @sid0`) : undefined,
	};
}

/** The `session_id` of each row of a lease sweep statement's result. */
function sessionIds(rows: SqlSessionStorageResult): string[] {
	return (rows as unknown as Array<{ session_id: string }>).map(row => row.session_id);
}

/**
 * A whole number a client's row answers in a column the statement projects as an integer, where `column` names the
 * read and the column: a JavaScript number, a `bigint`, or a string of decimal digits (a driver answers PostgreSQL's
 * `bigint` as text), at or above `least` and no larger than a JavaScript number holds exactly. Any other value is
 * refused under `refusal`. Read as the number it begins with, as `parseInt` read it, a column the client dropped is
 * `NaN`, which every comparison after it answers `false`, so a size check passes with no size at all; `"3 bytes"` is
 * 3; and `-1` puts a part ahead of the file's first byte. No number is read from such a value.
 */
function rowInteger(value: unknown, column: string, refusal: string, least: number): number {
	const number =
		typeof value === "number"
			? value
			: typeof value === "bigint"
				? Number(value)
				: typeof value === "string" && /^-?\d+$/.test(value)
					? Number(value)
					: Number.NaN;
	if (!Number.isSafeInteger(number) || number < least) columnRefused(refusal, column);
	return number;
}

/**
 * A count, a size or an offset in bytes, as {@link rowInteger} reads it: a whole number at or above zero, or the
 * statement is refused under {@link CLIENT_COLUMN_NOT_A_COUNT}.
 */
function rowCount(value: unknown, column: string): number {
	return rowInteger(value, column, CLIENT_COLUMN_NOT_A_COUNT, 0);
}

/**
 * Any other whole number a statement projects, as {@link rowInteger} reads it: a process id, a flag, a setting, at
 * or above `least`, or the statement is refused under {@link CLIENT_COLUMN_NOT_A_NUMBER}.
 */
function rowWhole(value: unknown, column: string, least = 0): number {
	return rowInteger(value, column, CLIENT_COLUMN_NOT_A_NUMBER, least);
}

/** A time in epoch milliseconds a statement projects ({@link rowWhole}), of either sign. */
function rowTime(value: unknown, column: string): number {
	return rowWhole(value, column, Number.MIN_SAFE_INTEGER);
}

/**
 * The kind of a row of a statement that unions a session row (kind 0) with its parts (kind 1, and kind 2 for the tail
 * window `readSlices` reads), where `last` is the highest kind the statement projects. A row whose kind the client
 * drops, or answers with any other value, is no row the statement projects. Read as a part, as `parseInt` read it, a
 * session row with no kind left its session out of a head read and made a whole read answer that the file is not
 * there, and said nothing of either; it is refused under {@link CLIENT_COLUMN_NOT_A_KIND} instead.
 */
function rowKind(value: unknown, column: string, last: number): number {
	const kind =
		typeof value === "number"
			? value
			: typeof value === "bigint"
				? Number(value)
				: typeof value === "string" && /^\d+$/.test(value)
					? Number(value)
					: Number.NaN;
	if (!Number.isInteger(kind) || kind < 0 || kind > last) columnRefused(CLIENT_COLUMN_NOT_A_KIND, column);
	return kind;
}

/**
 * A byte column of a row, as the bytes the store reads: the driver chooses which view it answers a BLOB with, and the
 * client boundary keeps that kind ({@link byteViewCopy}), so a `DataView` or a typed array of wider items arrives
 * here as itself. A `Uint8Array` (a `Buffer` is one) is its own bytes already; any other view is read as the bytes of
 * its own range, so a read answers the bytes the column holds whatever kind the driver gave, where
 * `new Uint8Array(view)` or a read of `length` would answer none or one byte in four. The value is the store's own
 * copy by now, so its `buffer`, `byteOffset` and `byteLength` are read as any object of the store's is.
 *
 * A value that is no byte view at all holds the column's bytes nowhere the store can read them: a client that
 * answers a BLOB with an `ArrayBuffer` (the boundary copies one as an object of its own, with no bytes), with text,
 * or with a number hands the store a column it cannot read, and reading it as empty would answer a stored blob or a
 * byte range as nothing and call that a successful read. It is refused under {@link CLIENT_COLUMN_NOT_A_VIEW},
 * held as the client's own errors are, as an out-of-bounds view is ({@link CLIENT_VIEW_OUT_OF_BOUNDS}).
 */
function rowBytes(value: unknown, column = "a byte column"): Uint8Array | null {
	if (value === null || value === undefined) return null;
	if (!isByteView(value)) columnRefused(CLIENT_COLUMN_NOT_A_VIEW, column);
	return value instanceof Uint8Array ? value : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

/** The refusal of a column a statement reads as bytes that a client's row answers with something that is not a byte view. */
const CLIENT_COLUMN_NOT_A_VIEW = "a client's row holds no byte view in a column the statement reads as bytes";

/** The refusal of a column a statement reads as bytes that a client's row answers with none; held as a client error. */
const CLIENT_COLUMN_WITHOUT_BYTES = "a client's row has no bytes in a required column";

/**
 * The refusal of a column a client's row answers with fewer bytes than the statement's own count of them says it
 * holds; held as a client error. Read as given, a read would return fewer bytes than it asked a row for and say
 * nothing of the ones it dropped.
 */
const CLIENT_COLUMN_SHORT_OF_BYTES = "a client's row holds fewer bytes than its own count of them";

/**
 * The refusal of a column a client's row answers with more bytes than the statement's own count of them says it
 * holds; held as a client error. The statement projects exactly that many, so the bytes past them are none the
 * file holds there, and read as given they would move every byte after them in the read.
 */
const CLIENT_COLUMN_PAST_ITS_BYTES = "a client's row holds more bytes than its own count of them";

/**
 * The refusal of a column of bytes counted — a count, a size, an offset — that a client's row answers with something
 * that is no whole count of bytes ({@link rowCount}): nothing at all (a column it dropped), a negative number, a
 * fraction, or text that only begins with digits. Read as the number such a value begins with, a count of `-1` or of
 * `"3 bytes"` lets through the very short answer the statement's own count refuses, and a dropped size is `NaN`,
 * which no size check refuses, so no number is read from it at all and the statement is refused instead.
 */
const CLIENT_COLUMN_NOT_A_COUNT = "a client's row holds no whole count of bytes where the statement projects one";

/**
 * The refusal of a column that holds a whole number other than a count of bytes — a time, a process id, a flag a
 * statement projects as 0 or 1 — that a client's row answers with something that is none ({@link rowWhole}).
 */
const CLIENT_COLUMN_NOT_A_NUMBER = "a client's row holds no whole number where the statement projects one";

/** The refusal of a row whose kind is none the statement projects ({@link rowKind}). */
const CLIENT_COLUMN_NOT_A_KIND = "a client's row holds no row kind the statement projects";

/**
 * The refusal of a column a statement reads as text that a client's row answers with `NULL`, with nothing, or
 * with a value of another kind; held as a client error. Read as given, the text of that value would join the
 * read's own text and reach a caller as the file's.
 */
const CLIENT_COLUMN_WITHOUT_TEXT = "a client's row has no text in a column the statement reads as text";

/**
 * The refusal of a window whose rows hold fewer bytes between them than the window the statement read of a file of
 * the size the session row measures, or leave a gap in it: a row whose bytes begin past where the row ahead of them
 * ended, which is the row after one the client left out, the first one included ({@link tiledPieces}). Each row is
 * checked against its own count ({@link windowRowBytes}); this is the check of the set, so a client that leaves a
 * row out cannot answer a window with the bytes around the hole joined up and have that read as the window itself.
 */
const CLIENT_ROWS_SHORT_OF_WINDOW = "a client's rows hold fewer bytes than the window the statement read";

/**
 * The refusal of a window whose rows hold more bytes between them than the window the statement read: a row that
 * answers past its own substring, or a row answered twice. Read as given, the bytes past the window would land in
 * the read as if the file held them there — one byte too many in a whole read is a transcript line no reader
 * parses — so more is refused as surely as less.
 */
const CLIENT_ROWS_PAST_WINDOW = "a client's rows hold more bytes than the window the statement read";

/**
 * The refusal of a window whose rows overlap: a row that begins before the row ahead of it ended, which is a row
 * answered twice or a row whose start the client moved onto another row's bytes ({@link tiledPieces}). Joined in
 * start order, both rows' bytes would stand in the read where the file holds one of them.
 */
const CLIENT_ROWS_OVERLAP = "a client's rows overlap in the window the statement read";

/**
 * The refusal of a row that answers a path the statement did not ask for: a batched read answers the paths it was
 * given and no other, so a key outside them is a client's ({@link SqlSessionStorage.readHeads}).
 */
const CLIENT_ROW_PATH_NOT_ASKED = "a client's row answers a path the statement did not ask for";

/**
 * The refusal of a row whose path is not the one at the place in the batch the statement read it for (its `slot`): a
 * client that moved a path between rows would hand one file's bytes to another's key.
 */
const CLIENT_ROW_PATH_ELSEWHERE = "a client's row answers a path the statement asked for at another place";

/**
 * `what` of `column`, which names the statement that read it and the column within its row (`readRange.bytes`,
 * `part.content`): the store's own refusal, so its message says which read of which column found nothing and
 * reaches a caller's printer and this repository's logs as the store's words. The client's answer is its cause,
 * held as every client error here is ({@link heldErrorsClient}), so a classifier that walks the chain and a caller
 * that asks for the held text by name both read it where they read every other one.
 */
function columnRefused(what: string, column: string): never {
	const refusal = `${what}: ${column}`;
	throw new StoreError(`${refusal}`, undefined, { cause: SqlDriverError.of(new Error(refusal)) });
}

/**
 * No bytes, as a view: what a session row's own byte column holds where the window misses the row's content. The
 * statement projects `''` there ({@link SqlStatements.readSlices} and the reads beside it), and a client may
 * answer an empty projection with nothing at all, which means here what the statement meant: no bytes.
 */
const EMPTY_BYTES = new Uint8Array(0);

/**
 * The bytes of a byte column the row must hold, as {@link rowBytes} reads them, where `column` names the read and
 * the column. A column a client answers with `null`, with `undefined`, or by leaving it out of the row holds no
 * bytes at all. This is for a column the read is about to return bytes from: a part row, which every one of these
 * statements selects only where it overlaps the window, and a `NOT NULL` column of a stored blob. Read as empty,
 * the store would hand a caller a stored blob, a byte range or a session head that is short or empty and call that
 * a successful read, so the statement is refused under {@link CLIENT_COLUMN_WITHOUT_BYTES} instead. A session
 * row's own column is not read here: it is the statement's `''` where the window misses the row's content, so a
 * row without it is read as {@link EMPTY_BYTES}. A union's own `NULL` placeholder in the branch a row kind does
 * not read is never taken, and a column the reader uses to mean "no bytes here" (a part's `cut`) is read by
 * {@link rowBytes} itself.
 */
function requiredRowBytes(value: unknown, column: string): Uint8Array {
	return rowBytes(value, column) ?? columnRefused(CLIENT_COLUMN_WITHOUT_BYTES, column);
}

/**
 * The text of a column a statement reads as text ({@link SqlStatements.readFull}'s `content`), where `column`
 * names the read and the column. Every such column is `NOT NULL` in this schema, so a client that answers one
 * with `NULL`, with nothing, or with a value of another kind holds the row's text nowhere the store can read it.
 * Joined into a read as JavaScript joins it, such a value puts the text of `null` into a transcript and calls
 * that the file, so it is refused under {@link CLIENT_COLUMN_WITHOUT_TEXT} instead.
 */
function rowText(value: unknown, column: string): string {
	return typeof value === "string" ? value : columnRefused(CLIENT_COLUMN_WITHOUT_TEXT, column);
}

/**
 * The bytes a row holds for a window, where `want` is the length of the very substring the statement projects for
 * that row, read by {@link rowCount} (a count the client drops is refused there, as every count is). A row that
 * projects none of the window — the session row a window misses, every row of a window of no width — is the
 * statement's own empty value, which a client may answer with nothing (`null` here, and the read goes on). A row
 * that projects some must hold exactly them: a client that answers with fewer is refused, since a short answer would
 * drop bytes from the middle of a read and call it a success, and so is one that answers with more
 * ({@link CLIENT_COLUMN_PAST_ITS_BYTES}), since those bytes would land in the read where the file holds others.
 */
function windowRowBytes(value: unknown, want: number, column: string): Uint8Array | null {
	const held = want > 0 ? requiredRowBytes(value, column) : rowBytes(value, column);
	if (held !== null && held.byteLength < want) columnRefused(CLIENT_COLUMN_SHORT_OF_BYTES, column);
	if (held !== null && held.byteLength > want) columnRefused(CLIENT_COLUMN_PAST_ITS_BYTES, column);
	return held;
}

/**
 * The whole window, exactly: `held` is the number of bytes the read assembled from its rows and `expected` the
 * window's length within the file the session row measures. Short of it, a row the client left out is missing
 * from the answer and the bytes after the hole would read as the bytes at the hole ({@link CLIENT_ROWS_SHORT_OF_WINDOW});
 * past it, the read would return bytes the file does not hold there ({@link CLIENT_ROWS_PAST_WINDOW}). Either is
 * refused, so a read returns the window it asked for or nothing. A length that is no whole number is no window at
 * all, and `NaN` answers both comparisons `false`, so it is refused as a count is ({@link CLIENT_COLUMN_NOT_A_COUNT}).
 */
function windowMatched(held: number, expected: number, column: string): void {
	if (!Number.isSafeInteger(held) || !Number.isSafeInteger(expected)) columnRefused(CLIENT_COLUMN_NOT_A_COUNT, column);
	if (held < expected) columnRefused(CLIENT_ROWS_SHORT_OF_WINDOW, column);
	if (held > expected) columnRefused(CLIENT_ROWS_PAST_WINDOW, column);
}

/**
 * The title metadata a session row's title columns hold: `undefined` when no
 * title update or titled full write set its time (`title_updated_at`), as on a
 * row from before the columns existed, which keeps the title slot it stores.
 */
function rowTitle(row: TitleColumns): SessionTitleUpdate | undefined {
	if (!row.title_updated_at) return undefined;
	const source = row.title_source === "auto" || row.title_source === "user" ? row.title_source : undefined;
	return { title: row.title ?? undefined, source, updatedAt: row.title_updated_at };
}
function isDuplicateColumnError(error: unknown): boolean {
	const message = error instanceof Error ? driverText(error).toLowerCase() : String(error).toLowerCase();
	return message.includes("duplicate column") || message.includes("already exists");
}
/**
 * A transaction the database rolled back so that it can run again: MySQL
 * `ER_LOCK_DEADLOCK` (errno 1213, SQLSTATE 40001), MariaDB `ER_CHECKREAD`
 * (errno 1020), or PostgreSQL `deadlock_detected` / `serialization_failure`.
 * MariaDB answers 1020 ("Record has changed since last read in table ...")
 * under `innodb_snapshot_isolation`, ON by default from MariaDB 11.6.2, when
 * a locking read or a write meets a row changed after the transaction's read
 * view was made; it rolls the transaction back, as it does a deadlock victim.
 */
function isRetryableConflict(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const errno = "errno" in error ? error.errno : undefined;
	const sqlState = "sqlState" in error ? error.sqlState : undefined;
	return errno === 1213 || errno === 1020 || errno === "40P01" || errno === "40001" || sqlState === "40001";
}
/**
 * A primary-key collision, as each dialect reports it: PostgreSQL
 * `unique_violation` (SQLSTATE 23505), MySQL `ER_DUP_ENTRY` (errno 1062,
 * SQLSTATE 23000), SQLite `SQLITE_CONSTRAINT_PRIMARYKEY` (extended code 1555).
 */
function isPrimaryKeyViolation(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const errno = "errno" in error ? error.errno : undefined;
	const code = "code" in error ? error.code : undefined;
	return errno === "23505" || errno === 1062 || code === "SQLITE_CONSTRAINT_PRIMARYKEY";
}
/**
 * A statement refused for want of a privilege, as each dialect reports it:
 * PostgreSQL `insufficient_privilege` (SQLSTATE 42501); MySQL and MariaDB
 * `ER_DBACCESS_DENIED_ERROR` (errno 1044), `ER_TABLEACCESS_DENIED_ERROR`
 * (1142) and `ER_SPECIFIC_ACCESS_DENIED_ERROR` (1227); SQLite
 * `SQLITE_READONLY` (a database this connection may not write, with its
 * extended codes) and `SQLITE_AUTH`.
 */
function isPrivilegeRefusal(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const errno = "errno" in error ? error.errno : undefined;
	const code = "code" in error ? error.code : undefined;
	if (errno === "42501" || errno === 1044 || errno === 1142 || errno === 1227) return true;
	return typeof code === "string" && (code.startsWith("SQLITE_READONLY") || code === "SQLITE_AUTH");
}
/**
 * A start-up `CREATE TABLE` or `ALTER TABLE` of the store's tables refused for want of the privilege, read by its
 * code and never by the server's text: PostgreSQL `insufficient_privilege` (SQLSTATE 42501: no `CREATE` on the
 * schema, or for an `ALTER`, not the table's owner), MySQL and MariaDB `ER_TABLEACCESS_DENIED_ERROR` (errno 1142:
 * no `CREATE` or `ALTER` for the table, `CREATE` asked even of `CREATE TABLE IF NOT EXISTS` on a table that exists)
 * and `ER_DBACCESS_DENIED_ERROR` (1044: no right on the database).
 */
function isDdlRefusal(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const errno = "errno" in error ? error.errno : undefined;
	return errno === "42501" || errno === 1142 || errno === 1044;
}
/**
 * A start-up privilege probe of a MySQL or MariaDB table ({@link mysqlPrivilegeProbe}) refused for want of the
 * privilege, read by its code and never by the server's text: `ER_TABLEACCESS_DENIED_ERROR` (errno 1142, the login
 * lacks it on the table) or `ER_COLUMNACCESS_DENIED_ERROR` (1143, it holds the privilege on some columns only, and
 * not on the one the probe names).
 */
function isGrantRefusal(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const errno = "errno" in error ? error.errno : undefined;
	return errno === 1142 || errno === 1143;
}

/**
 * A replacing rename met, on every one of its `attempts`, a destination row
 * another client created after the attempt read which rows there are: each
 * attempt's rename of the source's row collided with it on the primary key
 * (`cause` is the last collision), and nothing changed.
 */
export class SessionRenameRaceError extends Error {
	readonly src: string;
	readonly dst: string;
	readonly attempts: number;

	constructor(src: string, dst: string, attempts: number, cause: unknown) {
		super(`Session rename of ${src} met a new session at ${dst} on each of ${attempts} attempts; nothing changed.`, {
			cause,
		});
		this.name = "SessionRenameRaceError";
		this.src = src;
		this.dst = dst;
		this.attempts = attempts;
	}
}

/** A row's piece of a window: the byte of the file it begins at, and how many bytes it holds. */
interface WindowPiece {
	at: number;
	length: number;
}

/**
 * `pieces`, the rows' own pieces of the window `[start, end)` of a file, in the order the file holds them, which
 * they must tile: in order of where they begin, the first begins at `start`, each next one where the one before it
 * ended, and the last ends at `end` — or, with `capped`, at or past it, since a capped `readFrom` window's last
 * piece may run past the window, which the read cuts there. A piece of no bytes (the session row a window misses)
 * holds none of the window and is passed over. A gap is refused as {@link CLIENT_ROWS_SHORT_OF_WINDOW}: a row the
 * client left out, the first one included, whose bytes the next row would otherwise stand in for. A piece that
 * begins before the one ahead of it ended is refused as {@link CLIENT_ROWS_OVERLAP}: a row answered twice, or a
 * start moved onto another row's bytes. And the whole is the window ({@link windowMatched}). So a read joins its
 * rows in the order the file holds them, and no byte of the read stands where the file holds another.
 */
function tiledPieces<T extends WindowPiece>(
	pieces: T[],
	start: number,
	end: number,
	column: string,
	capped = false,
): T[] {
	const held = pieces.filter(piece => piece.length > 0).sort((a, b) => a.at - b.at);
	let reach = start;
	for (const piece of held) {
		if (piece.at > reach) columnRefused(CLIENT_ROWS_SHORT_OF_WINDOW, column);
		if (piece.at < reach) columnRefused(CLIENT_ROWS_OVERLAP, column);
		reach = piece.at + piece.length;
	}
	windowMatched((capped ? Math.min(reach, end) : reach) - start, end - start, column);
	return held;
}

/**
 * The bytes of the window `[start, end)` of a file from its rows' pieces, each a byte column its row's statement
 * projects for the bytes the read returns, which tile the window ({@link tiledPieces}); cut at `end` where `capped`
 * lets the last piece run past it.
 */
function tiledWindow(
	pieces: Array<{ at: number; bytes: Uint8Array }>,
	start: number,
	end: number,
	column: string,
	capped = false,
): Buffer {
	const held = tiledPieces(
		pieces.map(piece => ({ ...piece, length: piece.bytes.byteLength })),
		start,
		end,
		column,
		capped,
	);
	const bytes = Buffer.concat(held.map(piece => piece.bytes));
	return capped ? bytes.subarray(0, end - start) : bytes;
}

/** Bytes of a chunked read's digest on MySQL (see `DialectQueries.readChunksDigest`). */
const CHUNKS_DIGEST_BYTES = 16;

/**
 * The digest of the bytes a chunked read fetched at `offset` on MySQL, a part
 * or the row's own content from there, as `DialectQueries.readChunksStart`
 * (`tail_digest`) and `DialectQueries.readChunksDigest` compute it: the
 * SHA-256 of `offset` in decimal, ":" and `bytes`.
 */
function partDigest(offset: number, bytes: Uint8Array): Buffer {
	return partHasher(offset).update(bytes).digest();
}

/** The {@link partDigest} at `offset` of bytes that come in pieces: each piece goes to its `update`, in order. */
function partHasher(offset: number): Bun.CryptoHasher {
	return new Bun.CryptoHasher("sha256").update(`${offset}:`);
}

/**
 * XOR into `digest` the first {@link CHUNKS_DIGEST_BYTES} of the
 * {@link partDigest} of one item a chunked read yielded, as
 * `DialectQueries.readChunksDigest` folds it.
 */
function addChunkDigest(digest: Buffer, item: Buffer): void {
	for (let i = 0; i < CHUNKS_DIGEST_BYTES; i++) digest[i] ^= item[i];
}

/**
 * The parts a batch of appends stores for `lines`, in order, each at most
 * {@link PART_BYTES}: whole lines share a part while they fit, and a longer
 * line is cut at character boundaries, its last piece starting the next part.
 * No part, and no string made, is longer than that. A part holds each line's
 * own UTF-8 encoding, so its bytes are the sum the batch adds to `byte_len`.
 */
function* appendedParts(lines: readonly string[]): Generator<{ content: string; bytes: number }> {
	let pieces: string[] = [];
	let size = 0;
	for (const line of lines) {
		const bytes = Buffer.byteLength(line, "utf8");
		if (size > 0 && size + bytes > PART_BYTES) {
			yield { content: pieces.join(""), bytes: size };
			pieces = [];
			size = 0;
		}
		if (bytes <= PART_BYTES) {
			// Well formed, as its UTF-8 encoding is (a lone surrogate as U+FFFD): joined raw, a line that ends in a
			// lone high surrogate and the next, starting with the lone low one, would make one 4-byte character of
			// the 6 bytes their lengths count.
			pieces.push(line.toWellFormed());
			size += bytes;
			continue;
		}
		const encoded = Buffer.from(line, "utf8");
		let start = 0;
		for (let end = utf8PartEnd(encoded, start, PART_BYTES); end < encoded.byteLength;) {
			yield { content: encoded.toString("utf8", start, end), bytes: end - start };
			start = end;
			end = utf8PartEnd(encoded, start, PART_BYTES);
		}
		pieces.push(encoded.toString("utf8", start));
		size = encoded.byteLength - start;
	}
	if (size > 0) yield { content: pieces.join(""), bytes: size };
}

/**
 * The first {@link SESSION_HEADER_PREFIX_BYTES} characters that appending `lines` writes, where a header would be:
 * each line's well-formed text, as {@link appendedParts} stores it, so a surrogate pair cut across two lines reads
 * as the two U+FFFD the stored bytes hold, not as the character the joined text would make.
 */
function appendedHead(lines: readonly string[]): string {
	let head = "";
	for (const line of lines) {
		head += line.slice(0, SESSION_HEADER_PREFIX_BYTES - head.length).toWellFormed();
		if (head.length >= SESSION_HEADER_PREFIX_BYTES) break;
	}
	return head;
}

/**
 * How a store waits for its queued writes under a claim: the writes queued on `paths`, and every write queued on a
 * key `fenced` says the claim's lease fences, until a scan finds none queued. `quiet` runs in the turn of that scan,
 * so the caller can give the claim up before any later write is queued against it.
 */
type ClaimSettle = (paths: readonly string[], fenced?: (file: string) => boolean, quiet?: () => void) => Promise<void>;

/**
 * SQL-backed implementation of {@link SessionStorage} using `bun:sql`. Each
 * session JSONL file is a row of the session table keyed by `path`, holding
 * its metadata (`byte_len`, `mtime_ms`, title fields), plus rows of
 * `<table>_parts` keyed by (`path`, `start_offset`): an append inserts its
 * line as one part, a batch of appends its lines as parts of at most 1 MiB,
 * a full write replaces them with parts of at most 1 MiB (a streamed
 * one stages them under `<path>#staging-…`, or on MySQL for a path too long
 * for that a name made from its hash, first and swaps them in). A
 * session's content is the row's `content` (non-empty only for rows an older
 * version wrote) followed by its parts in offset order, which reads stream in
 * pages of parts. This process keeps only a metadata index (`size`,
 * `mtimeMs`) in memory for synchronous `existsSync` / `statSync` /
 * `listFilesSync` calls, of the paths it loaded: the directories and paths a
 * scoped `refresh` or `load` names (a directory by one read of a key range),
 * and every path after a `refresh()` with no scope. A synchronous call on a
 * path it has not loaded throws `SessionIndexScopeError`. On PostgreSQL a
 * directory loads by a range of `path COLLATE "C"`, which the session table's
 * index on `path` in the `C` collation serves: the store makes it, as `<table>_cpath`,
 * only with a new session table, and the database's owner makes it on a
 * table that was there. A table without one falls back to `scopeReads`
 * `"scan"`: the first directory load loads every row, and the store says so
 * once at start-up.
 *
 * Works against PostgreSQL, MySQL/MariaDB, and SQLite by selecting the
 * dialect-correct DDL, upsert, row-lock, byte-length, and byte-slice syntax
 * at construction.
 */
export class SqlSessionStorage extends IndexedSessionStorage {
	/** Always set: the SQL backend reads a session part by part. */
	declare readonly readChunks: NonNullable<IndexedSessionStorage["readChunks"]>;
	readonly #backend: SqlSessionStorageBackend;
	/**
	 * Set only when the store claims sessions (`claims` on a database other
	 * processes can open): {@link SessionStorage.claimSession}. A claim on
	 * PostgreSQL or MySQL is optimistic: its claim statement runs in the
	 * background, every write under it waits for that statement, and
	 * `onLost` hears when it found another holder.
	 */
	readonly claimSession: SessionStorage["claimSession"];
	/** {@link SessionStorage.acquireSessionClaim}, set as {@link claimSession} is. */
	readonly acquireSessionClaim: SessionStorage["acquireSessionClaim"];
	/** {@link SessionStorage.sessionClaimLost}, set as {@link claimSession} is. */
	readonly sessionClaimLost: SessionStorage["sessionClaimLost"];
	/** {@link SessionStorage.sessionClaimHolder}, set as {@link claimSession} is. */
	readonly sessionClaimHolder: SessionStorage["sessionClaimHolder"];
	/** {@link SessionStorage.retargetWriterClaim}, set as {@link claimSession} is. */
	readonly retargetWriterClaim: SessionStorage["retargetWriterClaim"];
	/** {@link SessionStorage.releaseHeldClaims}, set as {@link claimSession} is: within the release's bound. */
	readonly releaseHeldClaims: SessionStorage["releaseHeldClaims"];

	private constructor(backend: SqlSessionStorageBackend) {
		super(backend);
		this.#backend = backend;
		// Claims and blob statements run outside the indexed queue, so they wait for a deferred open there,
		// and a blob's failure says why the opening it waited on refused (see IndexedSessionStorage).
		backend.awaitOpen(() => this.pendingOpenAttempt());
		if (!backend.claims) return;
		backend.onPathUnclaimed(file => this._evictReleasedPath(file));
		// The last release of a claim waits for this store's queued writes under it: on the claim's own paths, and on
		// every key its lease fences without naming it, as a subagent transcript under the session's artifacts directory
		// (see #fencesOf). The lease row goes after them, so none of them meets a lease another store took meanwhile.
		const settle: ClaimSettle = async (paths, fenced, quiet) => {
			const waitsFor = fenced ?? ((file: string) => paths.includes(file));
			for (;;) {
				const queued = this._pathsWithQueuedWrites().filter(waitsFor);
				if (queued.length === 0) {
					// In the turn of the scan that found nothing queued: a write queued after this no longer meets the claim.
					quiet?.();
					return;
				}
				// What is queued now, then a new scan: a write queued meanwhile is waited for only while `fenced` still
				// counts it, so a claim revived during the wait ends it.
				await Promise.all(queued.map(file => this._settleQueuedNow(file)));
			}
		};
		backend.bindExitSettle(settle);
		const releaser = (claim: LeaseClaim, file: string, onLost: (() => void) | undefined): (() => void) => {
			let released = false;
			return () => {
				if (released) return;
				released = true;
				backend.release(claim, file, onLost, settle);
			};
		};
		// One writer slot per session in this store; it goes first and comes back last, and a refused claim gives it back at once.
		// A claim, its writer slot and its lease paths take the session's key as given, the key SessionManager chose
		// from the store's index: a relative key the store holds is claimed as itself, never as the absolute key it
		// resolves to, which can be another row that holds another session.
		const writers: SqlWriterSlots = new Map();
		const withWriterSlot =
			(free: () => void, release: () => void): (() => void) =>
			() => {
				release();
				free();
			};
		// A claim holds the session's key exactly as given, as every write names it: the store keeps keys as given,
		// so a relative key's session and the absolute key it resolves to are two sessions, and a claim of one must
		// never fence the other's writes.
		this.claimSession = (sessionId, file, options) => {
			const free = takeSqlWriterSlot(writers, sessionId, file, options);
			if (!free) return null;
			const claim = backend.claim(sessionId, file, options?.onLost);
			if (!claim) {
				free();
				return null;
			}
			return withWriterSlot(free, releaser(claim, file, options?.onLost));
		};
		this.acquireSessionClaim = async (sessionId, file, options) => {
			const free = takeSqlWriterSlot(writers, sessionId, file, options);
			if (!free) return null;
			const claim = await backend.acquire(sessionId, file, options ?? {}, settle).catch((err: unknown) => {
				free();
				throw err;
			});
			if (!claim) {
				free();
				return null;
			}
			return withWriterSlot(free, releaser(claim, file, options?.onLost));
		};
		this.sessionClaimLost = sessionId => backend.claimLost(sessionId);
		this.sessionClaimHolder = sessionId => backend.claimHolder(sessionId);
		this.retargetWriterClaim = (sessionId, file) => {
			const slot = writers.get(sessionId);
			if (slot && slot.count > 0) slot.path = file;
		};
		this.releaseHeldClaims = () => backend.releaseHeld();
	}

	/**
	 * Apply the dialect-correct DDL and migration (unless `createTable: false`
	 * is set, which instead verifies the schema is in place). Loads no row:
	 * refresh or load the directory a session manager writes in (its session
	 * directory, with everything under it) before passing the storage into
	 * `SessionManager.create()`, whose writes are synchronous.
	 */
	static async create(options: SqlSessionStorageOptions): Promise<SqlSessionStorage> {
		const storage = new SqlSessionStorage(new SqlSessionStorageBackend(options));
		await storage.initialize();
		return storage;
	}

	/**
	 * A store that opens on its first use rather than now: {@link create}'s
	 * DDL and migration run when something first reads, writes, refreshes,
	 * claims or stores a blob (see {@link IndexedSessionStorage.openOnFirstUse}).
	 * For a process that may never use the store (`omp --no-session`); a failed
	 * open is that use's error, as `describeFailure` words it, and a describer
	 * that returns a {@link SessionOpenRefusal} also says what a blob's failure
	 * may repeat of it.
	 */
	static createOnFirstUse(
		options: SqlSessionStorageOptions,
		describeFailure: (err: unknown) => Error | SessionOpenRefusal,
	): SqlSessionStorage {
		const storage = new SqlSessionStorage(new SqlSessionStorageBackend(options));
		storage.openOnFirstUse(describeFailure);
		return storage;
	}

	get adapter(): SqlSessionStorageAdapter {
		return this.#backend.adapter;
	}

	get table(): string {
		return this.#backend.table;
	}

	/** {@link SessionStorage.blobTier}: the blob table, `<table>_blobs`. */
	get blobTier(): SessionBlobTier {
		return this.#backend.blobs;
	}

	/**
	 * A sweep of the expired lease rows, which the heartbeat of a store that claims runs once an hour
	 * (see `SqlSessionStorageBackend.sweepExpiredLeases`): the session ids it deleted, or `undefined`
	 * when another store of the database swept within the hour, or this store claims nothing. On MySQL
	 * and MariaDB, the marker transaction retries deadlock-victim rollbacks and MariaDB snapshot conflicts,
	 * up to five attempts. If all five fail with such conflicts, it rejects with the last error unchanged.
	 * Before MariaDB 10.6 only the marker transaction retries. A conflict in the later candidate read or
	 * per-row transactions answers `undefined`.
	 */
	sweepExpiredLeases(): Promise<string[] | undefined> {
		return this.#backend.sweepExpiredLeases();
	}

	/**
	 * {@link IndexedSessionStorage.drain}, then the blob writes queued so far,
	 * then the claim releases in flight, so a closed session's lease is gone.
	 * With `path`, no blob write and only the releases of claims that fenced
	 * `path`: each write of `path` landed the blobs its content names before
	 * it committed, and another session's queued image or release, which more
	 * sessions writing images or closing can keep in flight, is not waited for.
	 */
	override async drain(path?: string): Promise<void> {
		try {
			await super.drain(path);
			// A blob this land tries and still cannot land is warned about; one its pass did not try (see SqlBlobTier)
			// gets no warning line of its own, since its failure names the blob whose write ended the pass. Either
			// stays queued, and the drain does not reject for it.
			if (path === undefined) await this.#backend.blobs.land().catch(() => undefined);
		} finally {
			await (path === undefined ? this.#backend.releasesSettled() : this.#backend.releasesSettledFor(path));
		}
	}

	/**
	 * {@link IndexedSessionStorage._openWork}, and the claim release in flight of each of `files`: a release
	 * deletes the lease row of a session this manager had, and a process that exits while one is on the wire
	 * leaves the row for the next holder to wait out.
	 */
	protected override _openWork(files: readonly string[]): Array<{ path: string; work: Promise<unknown> }> {
		const releases: Array<{ path: string; work: Promise<unknown> }> = [];
		for (const file of files) {
			const release = this.#backend.releaseInFlight(file);
			if (release) releases.push({ path: file, work: release });
		}
		return [...super._openWork(files), ...releases];
	}
}

/**
 * {@link SessionBlobTier} over the blob table. A blob it is handed lands in
 * a transaction of its own, outside every session's write fence: rows are
 * keyed by content hash and never change, so a fence would only lose an
 * image a takeover raced. A transcript write first waits for the queued
 * blobs its content names ({@link land}), so no committed transcript names a
 * blob the table lacks, whatever stops the writer; a write that names none
 * waits for none. A blob write is tried {@link BLOB_WRITE_ATTEMPTS} times. A
 * blob write that still fails stays queued and fails the transcript writes
 * naming it, which the session reports as a persistence error, and the next
 * such write tries it again. Each land is one pass over the queued blobs
 * it names, one write after another. The lands of one session run one
 * after another (see {@link SqlSessionStorageBackend.blobOrder}): the land
 * {@link store} starts for each image it is handed with that session's
 * path, and the lands of the transcript writes of its file and artifacts.
 * So do the lands of no session's ({@link store}'s start of an image handed
 * with no path, and a drain of the whole store). A burst of one session's
 * images holds one connection at a time.
 * A land does not wait for another session's lands: only for a write that
 * another land has in flight of a blob this land names, which it then tries
 * itself when that write did not land it. A blob that fails does not stop
 * the others, but an error whose repairs are spent ({@link
 * SqlSessionStorageBackend.repairsSpent}) fails its blob at once and ends
 * the pass: each queued blob the pass did not try fails with that error as
 * its cause and stays queued.
 *
 * So on PostgreSQL connections no transaction can repair, each land makes at
 * most r = {@link PG_REPAIR_RETRIES} + 1 attempts and closes as many
 * connections. A transcript write that names n newly stored images meets at
 * most n + 1 lands that try them (each image's own, which {@link store}
 * starts, and the write's; another write that names one of them meanwhile
 * adds its own), so it closes at most r(n + 1); one whose transaction then finds
 * k of the blobs it names gone meets at most k + 1 more, which land them
 * again ({@link reland}). A session open that writes m images back to the
 * table (`restoreTierBlobs` in session-loader.ts) meets at most m + 1 lands
 * (one per image it queues, and its reference's), so it closes at most
 * r(m + 1) from lands; its reference transaction, like a transcript
 * write's, meets k + 1 more when it finds k of the blobs gone. Its other
 * calls are operations of their own, at most r closes each: each batch it
 * reads (blob sizes, rows whose bytes do not hash to their key, blob bytes),
 * each row it rewrites, and the reference transaction. On connections that
 * are all repairless its first read, of blob sizes, fails, so it queues no
 * image and writes no reference: it closes r. A drain of the whole store
 * ({@link SqlSessionStorage.drain} with no path, which lands every queued
 * blob) is a call of its own and one land, so it closes at most r more,
 * however many blobs stay queued; a drain of one path lands none.
 *
 * Bytes that do not hash to their reference are never stored. A blob larger
 * than one row takes is stored as parts (see {@link BLOB_PARTS_PATH}).
 */
class SqlBlobTier implements SessionBlobTier {
	readonly #backend: SqlSessionStorageBackend;
	/** Hashes the table holds, each with its MIME type when known: written by this store, or found there. */
	readonly #landed = new Map<string, string | undefined>();
	readonly #queued = new Map<string, { data: Buffer; mimeType: string | undefined }>();
	/** The last error of each queued blob whose write failed. */
	readonly #failed = new Map<string, StoreError>();
	/** The last land of each order ({@link land}): a session's key, or `""` for the lands of no session's. */
	readonly #tails = new Map<string, Promise<void>>();
	/** The write of each blob that a land has in flight: a land naming that blob waits for it rather than write it again. */
	readonly #inFlight = new Map<string, Promise<void>>();

	constructor(backend: SqlSessionStorageBackend) {
		this.#backend = backend;
	}

	store(hash: string, data: Buffer, mimeType: string | undefined, sessionPath?: string): void {
		if (this.#landed.has(hash) || this.#queued.has(hash)) return;
		this.#queued.set(hash, { data, mimeType });
		// Start now, ahead of the transcript write that names it, in the turn of the session that writes it: that
		// session's image writes go one at a time, its transcript write's land after this one. That write tries a
		// failure again.
		const order = sessionPath === undefined ? "" : this.#backend.blobOrder(sessionPath);
		this.land([hash], order).catch(() => undefined);
	}

	/** Whether `hash` is a blob of this store's: landed by it, found in the table, or queued. A write naming one needs its row. */
	knows(hash: string): boolean {
		return this.#landed.has(hash) || this.#queued.has(hash);
	}

	/** Forget `hashes` as landed: a delete took their rows. */
	forget(hashes: Iterable<string>): void {
		for (const hash of hashes) this.#landed.delete(hash);
	}

	/**
	 * Land the queued blobs among `hashes` (every queued blob, without
	 * `hashes`), behind the earlier lands of `order`: the key of the session
	 * whose write names them ({@link SqlSessionStorageBackend.blobOrder}),
	 * else `""`, the lands of no session's. Rejects when one of `hashes` did
	 * not land in its tries, and also for one the pass did not try: a blob
	 * before it in the pass whose write's repairs are spent ends the pass, and
	 * the rejection has that write's error as its cause (see
	 * {@link SqlBlobTier}, which states the rule). Either way it stays
	 * queued. Another blob's failure rejects it in no other way.
	 */
	async land(hashes?: Iterable<string>, order = ""): Promise<void> {
		const wanted =
			hashes === undefined ? [...this.#queued.keys()] : [...hashes].filter(hash => this.#queued.has(hash));
		if (wanted.length === 0) return;
		const landing = (this.#tails.get(order) ?? Promise.resolve()).then(() => this.#landQueued(wanted));
		this.#tails.set(order, landing);
		try {
			await landing;
		} finally {
			if (this.#tails.get(order) === landing) this.#tails.delete(order);
		}
		for (const hash of wanted) {
			if (!this.#queued.has(hash)) continue;
			throw this.#failed.get(hash) ?? new StoreError(`session image ${hash} is still queued`);
		}
	}

	/**
	 * Queue again, from this machine's blob store, each of `hashes` whose row a
	 * delete took after it landed, in the turn of the session at `sessionPath`
	 * ({@link store}). Answers the hashes it queued; one this machine no longer
	 * holds is not among them.
	 */
	async reland(hashes: readonly string[], sessionPath?: string): Promise<string[]> {
		const queued: string[] = [];
		for (const hash of hashes) {
			const mimeType = this.#landed.get(hash);
			this.#landed.delete(hash);
			const data = await localBlob(hash);
			if (!data) continue;
			this.store(hash, data, mimeType, sessionPath);
			queued.push(hash);
		}
		return queued;
	}

	/** One land's pass over `wanted`, in order (see {@link SqlBlobTier}). */
	async #landQueued(wanted: readonly string[]): Promise<void> {
		// A driver's, a pooler's or a wrapped client's words go in the cause, never in this message: a
		// consumer that prints only the message then holds nothing any of them wrote, and such a text can
		// quote the connection string it tried. What this message does carry is the description the
		// describer RETURNED for the opening this landing itself waited on, which `held` keeps (see
		// {@link SqlSessionStorageBackend.awaitOpening}) — never a rejection's own message, whatever its
		// type; and never another opening's words, since a later run of the open is another object. Without
		// it a blob that was the first use of a store that could not open named no reason at all, while the
		// same store's first write said which file named the database and why it refused.
		const failure = (hash: string, cause: Error, words?: string, why = "") =>
			new StoreError(
				`session image ${hash} did not reach ${this.#backend.table}_blobs, ` +
					`so no transcript naming it is written yet${why}${words ? `: ${words}` : ""}`,
				undefined,
				{ cause },
			);
		// The blob whose write's repairs are spent, with that write's error: the pass tries no blob after it.
		let spent: { hash: string; error: Error } | undefined;
		for (const hash of wanted) {
			if (spent !== undefined) {
				if (!this.#queued.has(hash)) continue;
				// Never tried, so it waited on no opening of its own and quotes none.
				this.#failed.set(
					hash,
					failure(
						hash,
						spent.error,
						undefined,
						`: it was not tried after session image ${spent.hash} met only PostgreSQL connections no transaction can repair`,
					),
				);
				continue;
			}
			// The opening this blob's last try waited on, if it waited on one at all, and how many tries it took.
			const held: { attempt?: SessionOpenAttempt; tries?: number } = {};
			// Another land's write of this blob: wait for it, and write the blob here only if it did not land it.
			for (let other = this.#inFlight.get(hash); other; other = this.#inFlight.get(hash)) await other;
			const blob = this.#queued.get(hash);
			if (!blob) continue;
			const write = this.#landOne(hash, blob.data, blob.mimeType, held);
			const settled = write.then(
				() => undefined,
				() => undefined,
			);
			this.#inFlight.set(hash, settled);
			try {
				await write;
				this.#failed.delete(hash);
			} catch (err) {
				// Its words, and only if this is the refusal they were returned for: the try may have got
				// past the open and failed at the insert, and that failure is not what they describe. The
				// rejection is compared as it was thrown, never as `toError` remade it: a describer may give
				// any error object, a Proxy among them, and a remade one is another object. The cause is then
				// the error the describer gave, not a copy that lost its fields.
				const refusal = held.attempt?.refusal;
				const described = refusal !== undefined && refusal.error === err ? refusal : undefined;
				const error = described?.error ?? toError(err);
				const failed = failure(hash, error, described?.words);
				this.#failed.set(hash, failed);
				// The log says what the rejection says, and the codes under it; never the message of what it
				// wraps, which is the driver's, a pooler's or a wrapped client's (see storeErrorFields).
				logger.warn("Storing a session blob in the session database failed; the next write naming it tries again", {
					hash,
					bytes: blob.data.byteLength,
					attempts: held.tries,
					...storeErrorFields(failed),
				});
				if (this.#backend.repairsSpent(err)) spent = { hash, error };
			} finally {
				if (this.#inFlight.get(hash) === settled) this.#inFlight.delete(hash);
			}
		}
	}

	/**
	 * Write one blob, in at most {@link BLOB_WRITE_ATTEMPTS} tries. Throws the
	 * last try's error as the runner threw it, so {@link #landQueued} can ask
	 * {@link SqlSessionStorageBackend.repairsSpent} about it. `held` is left
	 * holding the opening the LAST try waited on, which is the try whose error
	 * this throws (see {@link SqlSessionStorageBackend.awaitOpening}), and the
	 * number of tries.
	 */
	async #landOne(
		hash: string,
		data: Buffer,
		mimeType: string | undefined,
		held: { attempt?: SessionOpenAttempt; tries?: number },
	): Promise<void> {
		// A row is never replaced by a later write, so bytes that do not hash to their key are kept out.
		if (blobSha256(data) !== hash) {
			this.#queued.delete(hash);
			logger.warn(
				"A session image's bytes do not hash to its reference, so the session database does not store them",
				{
					hash,
					bytes: data.byteLength,
				},
			);
			return;
		}
		for (let attempt = 1; ; attempt++) {
			held.tries = attempt;
			try {
				const limit = await this.#backend.maxBlobBytes(held);
				const added = await this.#backend.insertBlob(hash, data, mimeType, limit, held);
				this.#queued.delete(hash);
				this.#landed.set(hash, mimeType);
				if (added) {
					logger.info("Stored a session blob in the session database", {
						hash,
						bytes: data.byteLength,
						mimeType,
						parts: data.byteLength > limit ? Math.ceil(data.byteLength / limit) : 1,
						attempts: attempt,
					});
				}
				return;
			} catch (err) {
				// An error whose repairs are spent is not tried again (see SqlSessionStorageBackend.repairsSpent).
				if (attempt < BLOB_WRITE_ATTEMPTS && !this.#backend.repairsSpent(err)) {
					await Bun.sleep(BLOB_RETRY_MS * 2 ** (attempt - 1));
					continue;
				}
				throw err;
			}
		}
	}

	async sizes(hashes: readonly string[]): Promise<Map<string, number>> {
		const sizes = await this.#backend.blobSizes(hashes);
		for (const hash of sizes.keys()) if (!this.#landed.has(hash)) this.#landed.set(hash, undefined);
		return sizes;
	}

	read(hashes: readonly string[], visit: (hash: string, data: Buffer) => Promise<void>): Promise<void> {
		return this.#backend.readBlobs(hashes, visit);
	}

	async repair(hashes: readonly string[], local: (hash: string) => Promise<Buffer | null>): Promise<number> {
		let repaired = 0;
		for (const hash of await this.#backend.wrongBlobs(hashes)) {
			const data = await local(hash);
			if (!data || blobSha256(data) !== hash) continue;
			if (!(await this.#backend.repairBlob(hash, data, await this.#backend.maxBlobBytes()))) continue;
			repaired++;
			logger.warn("Repaired a session blob whose bytes in the session database did not hash to its key", {
				hash,
				bytes: data.byteLength,
			});
		}
		return repaired;
	}

	async reference(sessionPath: string, hashes: readonly string[]): Promise<void> {
		await this.land(hashes, this.#backend.blobOrder(sessionPath));
		await this.#backend.addReferences(sessionPath, hashes);
	}

	sweep(referenced: ReadonlySet<string>, graceMs: number, apply: boolean): Promise<SessionBlobSweep> {
		return this.#backend.sweepBlobs(referenced, graceMs, apply);
	}

	referencesComplete(): Promise<boolean> {
		return this.#backend.referencesComplete();
	}

	markReferencesComplete(): Promise<void> {
		return this.#backend.markReferencesComplete();
	}

	backfillReferences(sessionPath: string, hashes: readonly string[]): Promise<void> {
		return this.#backend.backfillReferences(sessionPath, hashes);
	}

	referenced(hashes: readonly string[]): Promise<Set<string>> {
		return this.#backend.referencedBlobs(hashes);
	}
}

/** The SHA-256 of `data`, in hex: the key of its blob row. */
function blobSha256(data: Uint8Array): string {
	return new Bun.SHA256().update(data).digest("hex");
}

/** This machine's copy of the blob `hash`, when its local blob store holds bytes that hash to it. */
export async function localBlob(hash: string): Promise<Buffer | null> {
	try {
		const data = Buffer.from(await Bun.file(path.join(getBlobsDir(), hash)).arrayBuffer());
		return blobSha256(data) === hash ? data : null;
	} catch {
		return null;
	}
}

/** `items` in runs of at most `size`. */
function batches<T>(items: readonly T[], size: number): T[][] {
	const runs: T[][] = [];
	for (let start = 0; start < items.length; start += size) runs.push(items.slice(start, start + size));
	return runs;
}

/** `@<prefix>0, …, @<prefix><count - 1>`, an IN list's bound values. */
function inList(prefix: string, count: number): string {
	return Array.from({ length: count }, (_unused, index) => `@${prefix}${index}`).join(", ");
}

/** `items` bound as `@<prefix>0` … for an IN list built with the same prefix. */
function listValues(prefix: string, items: readonly string[]): StatementValues {
	return Object.fromEntries(items.map((item, index) => [`${prefix}${index}`, item]));
}

const BLOB_REF_IN_TEXT = new RegExp(`${BLOB_PREFIX}([0-9a-f]{64})`, "g");

/** The blob references `text` spells as they are, with no escape decoded. */
function spelledBlobHashes(text: string, into: Set<string>): void {
	if (!text.includes(BLOB_PREFIX)) return;
	for (const match of text.matchAll(BLOB_REF_IN_TEXT)) into.add(match[1] ?? "");
}

/**
 * The blob hashes `text` (a transcript, or one line of it) names: as a reader that parses its JSON finds them, with
 * the strings' escapes decoded (`\u0062lob:sha256:…` names the blob `blob:sha256:…` does; see
 * {@link decodeJsonEscapes}), and as they are spelled in the text. The references this store writes for a session,
 * which a sweep after a full backfill takes for the whole record, come from here.
 */
function namedBlobHashes(text: string): Set<string> {
	const hashes = new Set<string>();
	spelledBlobHashes(text, hashes);
	if (text.includes("\\")) {
		const decoded = decodeJsonEscapes(text);
		spelledBlobHashes(decoded.text + decoded.carry, hashes);
	}
	return hashes;
}

/** Characters a blob reference spans in text: {@link BLOB_PREFIX} and its 64 hex digits. */
const BLOB_REF_CHARS = BLOB_PREFIX.length + 64;

/**
 * The blob hashes a text that arrives in pieces names, as {@link namedBlobHashes} finds them in the whole text: a
 * reference that straddles two pieces too, found where the end of the text so far meets the next piece, in the
 * text as it is and as decoded, where an escape one piece's end cuts is completed by the next.
 */
class StreamedBlobHashes {
	readonly hashes = new Set<string>();
	/** The last characters of the text so far, where a reference that ends in a later piece can start. */
	#tail = "";
	/** The same, of the decoded text. */
	#decodedTail = "";
	/** An escape the last piece's end cut, which the next piece completes. */
	#carry = "";

	add(piece: string): void {
		spelledBlobHashes(this.#tail + piece.slice(0, BLOB_REF_CHARS), this.hashes);
		spelledBlobHashes(piece, this.hashes);
		this.#tail =
			piece.length >= BLOB_REF_CHARS ? piece.slice(-BLOB_REF_CHARS) : (this.#tail + piece).slice(-BLOB_REF_CHARS);
		const decoded = decodeJsonEscapes(piece, this.#carry);
		this.#carry = decoded.carry;
		const text = this.#decodedTail + decoded.text;
		spelledBlobHashes(text, this.hashes);
		this.#decodedTail = text.slice(-BLOB_REF_CHARS);
	}
}

/** A write names blobs of this store's that a delete took after they landed; they are landed again, and the write runs once more. */
class BlobsGoneError extends StoreError {
	constructor(readonly hashes: readonly string[]) {
		super(`${hashes.length} session image(s) this write names were deleted meanwhile`);
		this.name = "BlobsGoneError";
	}
}

/**
 * This store's claim on one session's lease. Every claim of the session
 * through this store shares it (`refs`), as do the paths it was claimed at,
 * a subagent transcript under the session's artifacts directory among them:
 * such a transcript is claimed under its enclosing session's lease (see
 * {@link sessionLeaseId}), never under an id of its own.
 */
interface LeaseClaim {
	/**
	 * The lease row's `holder` for THIS acquisition: this store's 64-bit prefix and 64 bits of its own, so no two
	 * acquisitions share one. The release deletes by it, which is what keeps a delete that lands after the
	 * caller returned from removing the row of a later claim of the same session by the same store.
	 */
	readonly holder: string;
	/** The lease's id: the session the claimed paths belong to. */
	readonly sessionId: string;
	/** The paths written under the claim, each with the number of claims made at it. */
	readonly paths: Map<string, number>;
	/** The session id each claimed path's header must name: its own transcript's, which a subagent's differs from the lease's. */
	readonly headers: Map<string, string>;
	/** Release callbacks not yet run. */
	refs: number;
	/**
	 * `pending` until the claim statement answers; `held` once it claimed;
	 * `lost` once it, a fenced write or a heartbeat found another holder, or
	 * found the path holding another session (`foreign`).
	 */
	state: "pending" | "held" | "lost";
	foreign: boolean;
	/**
	 * Its own claim statement refused it (`foreign` too): this store never held the lease, so no write commits
	 * under it, and its release waits for no write of a key the lease fences by name alone.
	 */
	refused: boolean;
	/** The claim statement in flight, or the one that answered. */
	attempt: Promise<boolean> | undefined;
	/**
	 * Whether a claim statement of this acquisition failed with an outage after its write was sent, so that whether
	 * it wrote the row was unknown (see `#runClaim`). The release deletes by `holder` whenever this is set, also
	 * when the claim never answered held.
	 */
	outcomeUnknown: boolean;
	/**
	 * Set by that release while the row such a statement may have written is not known to be deleted: its delete
	 * failed or gave up, so the row ages out by the lease clock.
	 */
	rowLeft: boolean;
	/** Heartbeat round current when the claim statement answered: only a later round can find the lease gone. */
	heldRound: number;
	/**
	 * `performance.now()` until which the claim is proven: the send time of the
	 * last heartbeat (or claim statement) the database answered, plus the
	 * expiry less one heartbeat interval. A claim past it is lapsed, not lost:
	 * its writes wait for the next answered heartbeat.
	 */
	validUntil: number;
	/**
	 * How many beats in a row left this row in the waiting queue without
	 * reaching it, because the beat's budget ran out first. A beat waits for
	 * the rows the first pass left behind most-starved first, so a row the
	 * budget never reaches cannot be held out for ever by rows that do get
	 * their turn: this is an order, not an extra wait, so it costs no time.
	 * Reset to 0 when the row gets a wait of its own or a pass refreshes it.
	 */
	waitStarved: number;
	/**
	 * This store's fenced writes under the claim that are in flight, each from
	 * before it asks for a connection until it ends: the fence holds the lease
	 * row `FOR SHARE` until then. A beat waits for them here, on no
	 * connection, before it renews a row its first pass left behind.
	 */
	readonly writes: Set<Promise<void>>;
	/**
	 * The beat's renewal of this row, from the moment no write of the claim is
	 * in flight until it answers. A fenced write that starts meanwhile waits
	 * for it before it asks for a connection, as it would wait behind the
	 * renewal's row lock on the server, so the renewal never waits for it.
	 * That wait ends at {@link renewingUntil} whether the renewal answered or
	 * not.
	 */
	renewing: Promise<void> | undefined;
	/**
	 * When a write of the claim stops waiting for {@link renewing}: the end of
	 * the budget of the beat that sent it, whose bound the renewal's own lock
	 * wait is taken from, plus {@link LEASE_GATE_GRACE_MS} for its answer.
	 * `undefined` while no renewal is in flight.
	 */
	renewingUntil: number | undefined;
	/** How long the claim may wait or retry behind another transaction (see {@link LEASE_CLAIM_LOCK_BOUND_MS}). */
	readonly lockBoundMs: number;
	/** A SQLite claim's OS lock, shared with every store of this process on that database file. */
	readonly lock: SqliteLock | undefined;
	/** The release of this session's previous claim, in flight when this one was made: its delete lands first. */
	readonly after: Promise<void> | undefined;
	readonly listeners: Set<() => void>;
}

/** One OS lock of a SQLite session claim, counted across this process's stores. */
interface SqliteLock {
	readonly key: string;
	readonly lease: FileLockHandle;
	holders: number;
}

/** SQLite claims' OS locks by database file and session id, shared by every store of this process. */
const sqliteLocks = new Map<string, SqliteLock>();

/**
 * The writer slot of each session one SQL store writes, by the transcript's
 * own session id (a subagent transcript's, not its lease's): one journal has
 * one writer per store, as file storage's lease `writers` count keeps one per
 * process (see {@link SessionClaimOptions.writer}). The CLI opens one store
 * per process, so that is one writer per process; two stores are two lease
 * holders, as two processes are. A claim without `writer` (a transfer guard)
 * takes no slot and shares the lease.
 */
type SqlWriterSlots = Map<string, { count: number; path: string }>;

/**
 * Take `sessionId`'s writer slot in `writers` at `file` for a claim with
 * `options.writer`, returning the function that gives it back; `null` while
 * another writer of this store holds the session, unless `options.handover`
 * takes a slot beside the writer of that same file. A claim without `writer`
 * gets a no-op.
 */
function takeSqlWriterSlot(
	writers: SqlWriterSlots,
	sessionId: string,
	file: string,
	options: SessionClaimOptions | undefined,
): (() => void) | null {
	if (options?.writer !== true) return () => {};
	const held = writers.get(sessionId);
	if (held && held.count > 0 && !(options.handover === true && held.path === file)) return null;
	const slot = held ?? { count: 0, path: file };
	slot.count++;
	slot.path = file;
	writers.set(sessionId, slot);
	let freed = false;
	return () => {
		if (freed) return;
		freed = true;
		if (--slot.count === 0 && writers.get(sessionId) === slot) writers.delete(sessionId);
	};
}

/**
 * One lease a write is fenced under: this store's claim on the session when it
 * holds one, else none, and the write is refused only while another holder's
 * lease of the session is fresh.
 */
interface LeaseFence {
	readonly claim: LeaseClaim | undefined;
	readonly sessionId: string;
	readonly file: string;
}

/**
 * The engine's own `Reflect.get`, `Reflect.apply`, `Reflect.ownKeys`, `Array.isArray` and `ArrayBuffer.isView`, taken
 * when this module loads, before any client's code runs: the client boundary ({@link heldErrorsClient}) reads, calls
 * and copies through them, so a client's code that replaces the global ones later (a getter, a proxy's trap, a
 * wrapper's module) changes none of its reads.
 */
const reflectGet = Reflect.get;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const isArray = Array.isArray;
const isByteView = ArrayBuffer.isView;

/**
 * The engine's own reads of a byte view's own slots: `%TypedArray%.prototype`'s `Symbol.toStringTag`, which gives the
 * kind of a typed array and `undefined` for anything else, and the `buffer`, `byteOffset` and `byteLength` of a typed
 * array and of a `DataView`. Each is the prototype's getter called on the view, so it reads the slot the engine keeps:
 * an own property a client laid over one (a getter that throws, or a length that lies) is never read and never runs.
 * {@link byteViewCopy} copies a client's bytes through them.
 */
const typedArrayPrototype: object = Object.getPrototypeOf(Int8Array.prototype);
function slotReader(prototype: object, key: PropertyKey): (view: unknown) => unknown {
	const read = Object.getOwnPropertyDescriptor(prototype, key)?.get;
	if (read === undefined) throw new Error(`this engine has no ${String(key)} getter for a byte view`);
	return (view: unknown) => reflectApply(read, view, []);
}
const typedArrayKind = slotReader(typedArrayPrototype, Symbol.toStringTag) as (view: unknown) => string | undefined;
const typedArrayBuffer = slotReader(typedArrayPrototype, "buffer") as (view: unknown) => ArrayBufferLike;
const typedArrayOffset = slotReader(typedArrayPrototype, "byteOffset") as (view: unknown) => number;
const typedArrayBytes = slotReader(typedArrayPrototype, "byteLength") as (view: unknown) => number;
const dataViewBuffer = slotReader(DataView.prototype, "buffer") as (view: unknown) => ArrayBufferLike;
const dataViewOffset = slotReader(DataView.prototype, "byteOffset") as (view: unknown) => number;
const dataViewBytes = slotReader(DataView.prototype, "byteLength") as (view: unknown) => number;

/**
 * `%TypedArray%.prototype.at`, the engine's own, which throws for a typed array whose buffer was detached or resized
 * below the range the view records. Such a view reads its own `byteOffset` and `byteLength` as 0, as a view of no
 * bytes does, so {@link byteViewCopy} tells the two apart by this call; a `DataView`'s own `byteLength` getter
 * throws for one, so it needs none. It reads one item of the view through its slots and calls nothing of the
 * client's, not even an `at` the view brings.
 */
function slotProbe(prototype: object, key: PropertyKey): (...args: unknown[]) => unknown {
	const probe: unknown = Object.getOwnPropertyDescriptor(prototype, key)?.value;
	if (typeof probe !== "function") throw new Error(`this engine has no ${String(key)} for a byte view`);
	return probe as (...args: unknown[]) => unknown;
}
const typedArrayAt = slotProbe(typedArrayPrototype, "at");

/** A byte view's kind, as the boundary builds its copy: the constructor and the bytes one of its items takes. */
interface ByteViewKind {
	new (buffer: ArrayBufferLike, byteOffset: number, length: number): ArrayBufferView;
	readonly BYTES_PER_ELEMENT: number;
	readonly name: string;
}

/** `Float16Array` where this engine has it: TypeScript's library does not declare it, so it is read by name. */
const float16Kind: unknown = Reflect.get(globalThis, "Float16Array");

/** Every typed array kind of this engine, by the name its own slot gives (`Float16Array` only where the engine has it). */
const byteViewKinds = new Map<string, ByteViewKind>(
	(
		[
			Int8Array,
			Uint8Array,
			Uint8ClampedArray,
			Int16Array,
			Uint16Array,
			Int32Array,
			Uint32Array,
			Float32Array,
			Float64Array,
			BigInt64Array,
			BigUint64Array,
			...(typeof float16Kind === "function" ? [float16Kind] : []),
		] as ByteViewKind[]
	).map(kind => [kind.name, kind]),
);

/**
 * `view`, a client's byte view, as the store's own copy of its bytes in its own kind: a `Buffer` stays a `Buffer`, a
 * `DataView` a `DataView` over the same bytes, and a typed array its own kind over the same bytes, so none of them
 * reaches the store empty, narrowed or with its items converted (`new Uint8Array(view)` gives a `DataView` no bytes at
 * all, and a 16-, 32- or 64-bit typed array one byte for each of its items). The bytes are read through the engine's
 * own slot getters alone, never through a property of the view, so a client's getter over one of them never runs. A
 * typed array kind this engine has and this boundary does not name keeps all of its bytes, as a `Uint8Array`.
 *
 * A view the client hands whose buffer was detached, or resized below the range the view records, holds no bytes any
 * more: the statement is refused under {@link CLIENT_VIEW_OUT_OF_BOUNDS}, held as the client's own errors are. Bun
 * reads such a view's own offset and length as 0, so a copy that trusted them would hand the store a column with no
 * bytes and the read would answer, successfully, with nothing.
 */
function byteViewCopy(view: object): ArrayBufferView {
	const named = typedArrayKind(view);
	const typed = typeof named === "string";
	let buffer: ArrayBufferLike;
	let offset: number;
	let length: number;
	try {
		if (typed) reflectApply(typedArrayAt, view, [0]);
		buffer = typed ? typedArrayBuffer(view) : dataViewBuffer(view);
		offset = typed ? typedArrayOffset(view) : dataViewOffset(view);
		length = typed ? typedArrayBytes(view) : dataViewBytes(view);
	} catch {
		// The only throw these engine reads make: the view is detached or out of bounds (its own kind is read above,
		// and `isByteView` has already answered that it is one).
		throw new Error(CLIENT_VIEW_OUT_OF_BOUNDS);
	}
	const bytes = new Uint8Array(length);
	bytes.set(new Uint8Array(buffer, offset, length));
	if (view instanceof Buffer) return Buffer.from(bytes.buffer, 0, length);
	const kind = typed ? byteViewKinds.get(named) : undefined;
	if (kind !== undefined) return new kind(bytes.buffer, 0, length / kind.BYTES_PER_ELEMENT);
	return typed ? bytes : new DataView(bytes.buffer, 0, length);
}

/** The refusal of a client's byte view that is out of bounds; the store holds it as a client error. */
const CLIENT_VIEW_OUT_OF_BOUNDS = "a client's byte view is out of bounds: its buffer was detached or resized under it";

/**
 * How deep the client boundary ({@link heldErrorsClient}) copies a value of a statement's answer. A row of a database
 * is flat — its fields are primitives, bytes, or an array of those — so no driver in use reaches this. A value that
 * holds itself, or one nested deeper, would otherwise copy until the stack is spent, and the engine's `RangeError`
 * would say nothing of where it came from; past the bound the statement is refused under
 * {@link CLIENT_VALUE_TOO_DEEP}, held as the client's own errors are.
 */
const MAX_CLIENT_VALUE_DEPTH = 64;

/** The refusal of a client's value nested past {@link MAX_CLIENT_VALUE_DEPTH}; the store holds it as a client error. */
const CLIENT_VALUE_TOO_DEEP = `a client's value nests deeper than ${MAX_CLIENT_VALUE_DEPTH} levels`;

/**
 * `client` as the store calls it: every promise that it, a transaction handle it gives, or a connection it
 * reserves rejects, rejects with a {@link SqlDriverError} instead, and every call or property read that throws
 * throws one, at the same moment it would have. A driver's, a pooler's or a wrapped client's text can quote
 * the connection string it tried, and the store hands what it caught to messages, to its callers' printers
 * and to its logs; a {@link SqlDriverError} carries the codes every classifier reads and keeps the client's
 * error where none of those reads it. This is the one place a client's error enters the store, so no throw
 * site has to remember it.
 *
 * An error the store's own `transaction()` callback throws is not the client's: it leaves the transaction
 * as it was thrown (a {@link StoreError}, a lease refusal, an error of a statement that is held already), and
 * where the client rejects with an error of its own whose cause is that one (Bun's transaction does, when
 * its rollback fails), the client's error is held and the store's stays its cause as it was thrown.
 * `options`, `reserve` and `end` are the client's own, read at each use, and so is each field below `options`
 * (`adapter`, `filename`, `max`): a wrapper's getter there can throw as well. Only a primitive `options` is handed
 * on as it is; an object or a function is read field by field through the guard. What a call answers is never
 * handed to `Promise.resolve` or to `await`: they read a promise's `constructor` themselves, and the engine reads
 * more of it in jobs of its own. The boundary reads the answer's `then` and calls it inside its guard, and does the
 * same with each value it fulfills with, so whatever any of those runs rejects, held. Nor is a promise of the
 * store's resolved with an object of the client's, as the engine reads the `then` of each object a promise is
 * resolved with, outside any guard: a statement's answer becomes the store's own array, a reserved connection becomes
 * the store's own wrapper, and every other answer is dropped. That array is a copy made inside the guard, and the store
 * reads nothing of the client's answer after it: each row becomes an object of the store's own with the row's own keys
 * (symbols and keys it does not enumerate too), each field's value copied the same way (a primitive as it is, a byte
 * view as the store's own copy of its bytes in the view's own kind, an array item by item, any other object or
 * function as an object of its own keys), a nested answer (each statement's, where one query sends several) the same
 * way as the whole, and the `affectedRows` and `command` the store reads are copied too. The copy is bounded
 * ({@link MAX_CLIENT_VALUE_DEPTH}): a value nested deeper, or one that holds itself, refuses the statement under
 * {@link CLIENT_VALUE_TOO_DEEP} rather than copying until the stack is spent. A row field that throws when the copy
 * reads it rejects the statement, held, where the store would otherwise have met it outside any guard, later, in code
 * that reads the row. The boundary calls no function it finds on a client's value but the members it calls by name
 * (`unsafe`, `transaction`, `reserve`, `end`, a reserved connection's `release` and `close`) and an answer's `then`:
 * it calls `reserve` and `end` itself, never a `call` found on them, and reads a statement's rows and an array field
 * by `length` and index ({@link readClientArray}), never by the answer's own iterator. The raw client stays the key
 * of everything that is keyed by it (the SQLite queue and write counts), so stores that share one client still share
 * those; a key is found by its identity, and nothing of the client is read or called for it.
 */
function heldErrorsClient(client: SqlSessionStorageClient): SqlSessionStorageClient {
	const held = (err: unknown): never => {
		throw SqlDriverError.of(err);
	};
	const read = <T>(get: () => T): T => {
		try {
			return get();
		} catch (err) {
			return held(err);
		}
	};
	// Whether `value` can run the client's code when it is read: an object or a function, never a primitive.
	const foreign = (value: unknown): value is object =>
		(typeof value === "object" && value !== null) || typeof value === "function";
	// Settle `resolve` or `reject` with the client's `answer`, as the engine would, but with every read of the answer
	// (its `then`, and each value it fulfills with) and every call of its `then` inside this guard: whatever they
	// throw rejects. It never throws, as a foreign `then` can call it back.
	const adopt = (answer: unknown, resolve: (value: unknown) => void, reject: (reason: unknown) => void): void => {
		try {
			const then: unknown = foreign(answer) ? reflectGet(answer, "then") : undefined;
			if (typeof then === "function") {
				reflectApply(then, answer, [(value: unknown) => adopt(value, resolve, reject), reject]);
			} else {
				resolve(answer);
			}
		} catch (err) {
			reject(err);
		}
	};
	// The client's `answer` as a promise of the store's own. It fulfills with `map` of the value the answer fulfills
	// with, made inside `adopt`'s guard, and rejects with `hold` of what the answer rejected with or a read of it threw.
	const settle = <T, R>(answer: unknown, map: (value: T) => R, hold: (reason: unknown) => unknown): Promise<R> => {
		const { promise, resolve, reject } = Promise.withResolvers<R>();
		adopt(
			answer,
			value => resolve(map(value as T)),
			reason => reject(hold(reason)),
		);
		return promise;
	};
	// What the client's call `run` answers, held: a throw of `run` at once, as it would have thrown; a rejection, or a
	// read of the answer that throws, as the promise's rejection.
	const call = <T, R>(run: () => T | PromiseLike<T>, map: (value: T) => R): Promise<R> =>
		settle(read(run), map, err => SqlDriverError.of(err));
	// A value of a statement's answer (a row, or a field of one) as the store's own: a primitive as it is, a byte view
	// as a copy of its bytes in its own kind ({@link byteViewCopy}: a `Buffer` stays a `Buffer`, a `DataView` a
	// `DataView`, a typed array its own kind), an array item by item, any other object or function as an object of its
	// own keys, each value copied the same way, to {@link MAX_CLIENT_VALUE_DEPTH} levels of it. `rows` calls it inside
	// `adopt`'s guard, so what it throws rejects the statement, held.
	const data = (value: unknown, depth: number): unknown => {
		if (!foreign(value)) return value;
		if (depth >= MAX_CLIENT_VALUE_DEPTH) throw new Error(CLIENT_VALUE_TOO_DEEP);
		if (isByteView(value)) return byteViewCopy(value);
		if (isArray(value)) return readClientArray(value).map(item => data(item, depth + 1));
		const copy: Record<PropertyKey, unknown> = {};
		for (const key of reflectOwnKeys(value)) {
			const field = data(reflectGet(value, key), depth + 1);
			// Assigned, `__proto__` would make `field` the copy's prototype, which every read of a missing key reads.
			if (key === "__proto__") {
				Object.defineProperty(copy, key, { value: field, enumerable: true, writable: true, configurable: true });
			} else {
				copy[key] = field;
			}
		}
		return copy;
	};
	// A statement's answer as the store's own array: its rows, read by `length` and index, each copied by `data`, a
	// nested answer the same way as a whole one, and the fields the store reads of it. Its nesting is bounded as a
	// value's is: an answer that holds itself ends the statement under `CLIENT_VALUE_TOO_DEEP`, held.
	const rows = (result: SqlSessionStorageResult, depth = 0): SqlSessionStorageResult => {
		if (!foreign(result)) return result;
		if (depth >= MAX_CLIENT_VALUE_DEPTH) throw new Error(CLIENT_VALUE_TOO_DEEP);
		// Typed as the client's type says, as the read before the copy was: the copy keeps what the client gave.
		const affectedRows = data(
			reflectGet(result, "affectedRows"),
			depth + 1,
		) as SqlSessionStorageResult["affectedRows"];
		const command = data(reflectGet(result, "command"), depth + 1) as SqlSessionStorageResult["command"];
		const items = readClientArray(result).map(item =>
			isArray(item) ? rows(item as SqlSessionStorageResult, depth + 1) : data(item, depth + 1),
		);
		return Object.assign(items, {
			...(affectedRows === undefined ? {} : { affectedRows }),
			...(command === undefined ? {} : { command }),
		});
	};
	// An answer the store does not read.
	const none = (): undefined => undefined;
	const executor = (inner: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => call(() => inner.unsafe(query, values), rows),
	});
	const reserved = (inner: SqlSessionStorageReservedConnection): SqlSessionStorageReservedConnection => ({
		unsafe: (query, values) => call(() => inner.unsafe(query, values), rows),
		release: () => call(() => inner.release(), none),
		close: () => call(() => inner.close(), none),
	});
	return {
		get options() {
			const options = read(() => client.options);
			if (!foreign(options)) return options;
			// The proxy's target is the store's own empty object, never the client's: the engine checks each answer
			// against the target's own property, and that check of the client's object (a wrapper's proxy there can
			// throw in it too) would run after `read` returned, where nothing holds it.
			const field = (_target: object, key: string | symbol) => read(() => reflectGet(options, key));
			return new Proxy<typeof options>({}, { get: field });
		},
		unsafe: (query, values) => call(() => client.unsafe(query, values), rows),
		transaction: async callback => {
			// What the store's own callback threw, which leaves the transaction as it was thrown.
			let thrown: { value: unknown } | undefined;
			try {
				// Held below, where what the store's own callback threw is told apart from the client's error.
				await settle(
					client.transaction(async transaction => {
						try {
							await callback(executor(transaction));
						} catch (err) {
							thrown = { value: err };
							throw err;
						}
					}),
					none,
					err => err,
				);
			} catch (err) {
				if (thrown !== undefined && err === thrown.value) throw err;
				throw SqlDriverError.of(err, thrown?.value);
			}
		},
		get reserve() {
			const reserve = read(() => client.reserve);
			return reserve ? () => call(() => reflectApply(reserve, client, []), reserved) : undefined;
		},
		get end() {
			const end = read(() => client.end);
			return end ? () => call(() => reflectApply(end, client, []), none) : undefined;
		},
	};
}

class SqlSessionStorageBackend implements SessionStorageBackend {
	readonly comparesSessionBody = true;
	readonly #client: SqlSessionStorageClient;
	/** The client reads run on ({@link SqlSessionStorageOptions.readClient}); `#client` on SQLite. */
	readonly #readClient: SqlSessionStorageClient;
	readonly #adapter: SqlSessionStorageAdapter;
	readonly #table: string;
	readonly #leaseTable: string;
	readonly #q: DialectQueries;
	/** The schema of the store's PostgreSQL tables ({@link PG_SCHEMA}); unset on other dialects. */
	readonly #schema: string | undefined;
	readonly #createTable: boolean;
	/** The shared call queue for this client's SQLite database; unset on other dialects. */
	readonly #sqliteQueue: SqliteQueue | undefined;
	/** This client's writes of session paths on SQLite (see {@link SqliteWrites}); unset on other dialects. */
	readonly #sqliteWrites: SqliteWrites | undefined;
	/**
	 * The lease row releases in flight, on PostgreSQL and on MySQL. {@link releaseHeld} stops at its bound each of
	 * them that has begun its delete on a connection; see its own comment for why it leaves the rest alone.
	 */
	readonly #leaseReleases = new Set<LeaseRelease>();
	/** Whether the SQLite database is private ({@link isPrivateSqliteDatabase}): its connection's alone, where no other connection commits. */
	readonly #sqlitePrivate: boolean;
	/**
	 * How this store claims sessions: `row`, a lease row (PostgreSQL, MySQL);
	 * `lock`, an OS lock on the database file and session id (a SQLite file);
	 * unset when it claims nothing.
	 */
	readonly #gate: "row" | "lock" | undefined;
	/** The run of the store's open in flight, `undefined` once it is open; see {@link awaitOpen}. */
	#openAttempt: () => SessionOpenAttempt | undefined = () => undefined;
	/** The SQLite database file a `lock` claim is keyed by. */
	readonly #sqliteFile: string | undefined;
	/** {@link journalNs}'s answer, made on first use. */
	#tree: SqlTreeBackend | undefined;
	/** The tree tables' creation, once per store; a failed one runs again on the next use. */
	#treeTables: Promise<void> | undefined;
	/**
	 * Each capture reservation this store made, by token: its path, its renewal timer (see `reserveCapture`) and the
	 * local clock at its last successful renewal, which is when it was recorded until one succeeds. A reservation
	 * lives `expiryMs` past each renewal on the database clock, so once that long has passed here with no renewal
	 * through, this store no longer holds it, whatever the renewal reported or failed to report.
	 */
	readonly #captureBeats = new Map<
		string,
		{ path: string; timer: ReturnType<typeof setInterval>; lastRenewMs: number }
	>();
	/** The tokens a renewal found expired (see `#beatCapture`): their captures end with a refusal. */
	readonly #captureLost = new Set<string>();
	/** Whether `<t>_capt` was found: a table once made stays, so later checks skip the look (see #refuseCaptured). */
	#capturesSeen = false;
	readonly #expiryMs: number;
	readonly #heartbeatMs: number;
	/**
	 * This store's half of every holder token it writes: 64 random bits in lower-case hex, never the host or the
	 * pid. A row whose `holder` starts with it is this store's, whichever of its acquisitions wrote it.
	 */
	readonly #store = randomBytes(8).toString("hex");
	/** The holder of the sweep's marker row, which belongs to the store and to no acquisition. */
	readonly #markerHolder = `${this.#store}${randomBytes(8).toString("hex")}`;
	/** The sessions this store claimed, by session id. */
	readonly #leases = new Map<string, LeaseClaim>();
	/**
	 * The claim each claimed path is written under. A path its claim no longer holds leaves at once while other
	 * references to the claim remain; the claim's last release removes the rest once its queued writes settle.
	 */
	readonly #leasedPaths = new Map<string, LeaseClaim>();
	/** Claim releases in flight, by session id; a new claim of the id waits for its release. */
	readonly #releases = new Map<string, Promise<void>>();
	/** {@link #releases} again, by each path the claim fenced when its release began ({@link releasesSettledFor}). */
	readonly #releasesByPath = new Map<string, Promise<void>>();
	/**
	 * Cancels this store's exit release (see {@link #armExitRelease}): set while it holds a lease row, unset once it
	 * holds none.
	 */
	#cancelExitRelease: (() => void) | undefined;
	/** How the store waits for its queued writes under a claim; the exit release waits for them as a release does. */
	#exitSettle: ClaimSettle | undefined;
	#heartbeat: Timer | undefined;
	#heartbeatRound = 0;
	#beating = false;
	/** `performance.now()` from which this store's heartbeat attempts its next sweep of expired leases: an interval after the last. */
	#leaseSweepAt = performance.now() + LEASE_SWEEP_INTERVAL_MS;
	#leaseSweeping = false;
	/** How this MySQL-family server bounds a lease row's lock wait (see {@link MysqlLockForm}); set at start-up. */
	#mysqlLocks: MysqlLockForm | undefined;
	/** The version a MySQL-family server reported at start-up, as a refusal names it. */
	#mysqlVersion = "";
	/**
	 * PostgreSQL: whether the id table has an index on `path COLLATE "C"`
	 * ({@link PG_C_PATH_INDEXED}, read at start-up by {@link #checkTables}),
	 * so a directory delete takes the id rows under the directory by its range
	 * ({@link IdQueries.deleteGoneUnder}). Without one the delete takes the id
	 * rows of the paths it found, each by its key, and reads no other: no scan
	 * of the id table. An id row a build that kept none left under the
	 * directory then stays, and an id read passes over it (its file is gone).
	 */
	#idsPathIndexed = false;
	/**
	 * Whether this store keeps the id table, `<table>_ids` ({@link IdQueries}):
	 * set at start-up, once the table is found or made. Unset is no-ids mode:
	 * the database has no id table (an external migration made none) or the
	 * store may not make it, so the store writes no id row and its id reads
	 * answer `undefined`; every other answer is as with the table.
	 */
	#ids = false;
	/**
	 * Whether this store keeps spend summaries in the spend table,
	 * `<table>_spend` ({@link SpendQueries}): set at start-up, once the table
	 * is found or made and found usable by the table check ({@link #checkTables}:
	 * its columns and key as the store makes them, on PostgreSQL nothing on it
	 * that runs code on its writes, and this login may read and write it). Unset, no write
	 * touches the table and {@link readSpend} answers every path the store
	 * holds as unknown; every other answer is as with it.
	 */
	#spend = false;
	/**
	 * Whether this store records, in `<table>_kept`, the blobs a delete keeps
	 * ({@link #keepOrphans}): set at start-up, once the table is found or made
	 * with its columns. Unset, a delete keeps those blobs all the same and
	 * says so in its log line — keeping is the safety property and the record
	 * is bookkeeping for the collection that comes later. Nothing about this
	 * table refuses a start-up: a login that may not make it, another
	 * relation under its name, a refused grant or a failed statement leaves
	 * this unset, and the store runs as it did before the table existed.
	 */
	#kept = false;
	/**
	 * Keeping deletes this store still skips the record for, after one failed
	 * ({@link #recordKept}): a transient fault (a lock wait on a hash two
	 * deletes share, a server blip) must not cost the record for the life of
	 * the process, and a lasting one (the table dropped) must not be tried on
	 * every delete. It counts down one per keeping delete, and a new store on
	 * the same database probes afresh. The sweep's drop of the records it
	 * collected does not wait for it: that is a DELETE, and what failed was
	 * an INSERT.
	 */
	#keptPause = 0;
	/**
	 * How a scoped `loadIndex` reads a directory ({@link scopeReads}): by a key
	 * range, or, on PostgreSQL where the session table has no index on
	 * `path COLLATE "C"` ({@link PG_CPATH_INDEXES}, read at start-up by
	 * {@link #checkTables}), only by the prefix test, which scans the table.
	 */
	#scopeReads: "range" | "scan" = "range";
	/** The largest blob the table takes on this server, once read (see {@link maxBlobBytes}). */
	#maxBlobBytes: Promise<number> | undefined;
	/** The `maxBlobBytes` option, or {@link MAX_BLOB_BYTES}. */
	readonly #maxRowBlobBytes: number;
	/** The `pgAppendStatementBytes` option, or {@link PG_APPEND_STATEMENT_BYTES}. */
	readonly #pgStatementBytes: number;
	/**
	 * The read and the write opening of every PostgreSQL transaction (see
	 * {@link #postgres}): without the conditional statements until the probe
	 * has read at start-up which of them this server takes, then with those.
	 */
	#openings = PG_PROBE_OPENINGS;
	/** Errors that answered the first round trip of a {@link #postgres} attempt (its opening, checks and `after`). */
	readonly #firstRoundTripErrors = new WeakSet<object>();
	/** The errors {@link #postgres} threw after its last repairless attempt (see {@link repairsSpent}). */
	readonly #spentRepairs = new WeakSet<object>();
	/** The blob table's writes and reads; every content write below waits for the blobs queued before it. */
	readonly blobs: SqlBlobTier = new SqlBlobTier(this);

	constructor(options: SqlSessionStorageOptions) {
		this.#client = heldErrorsClient(options.client);
		this.#adapter = options.adapter ?? detectAdapter(this.#client);
		this.#readClient =
			this.#adapter === "sqlite" || options.readClient === undefined
				? this.#client
				: heldErrorsClient(options.readClient);
		const table = options.table ?? DEFAULT_TABLE;
		if (!IDENT_RE.test(table)) {
			throw new StoreError(
				`table name must match ${IDENT_RE.source}, at most 57 characters so ` +
					`${JSON.stringify(`${table}_parts`)} and ${JSON.stringify(`${table}_blobs`)} stay valid identifiers (got ${JSON.stringify(table)})`,
			);
		}
		const leaseTable = options.leaseTable ?? DEFAULT_LEASE_TABLE;
		if (!LEASE_IDENT_RE.test(leaseTable)) {
			throw new StoreError(
				`leaseTable must match ${LEASE_IDENT_RE.source}, at most 56 characters so ` +
					`${JSON.stringify(`${leaseTable}_holder`)} stays a valid identifier (got ${JSON.stringify(leaseTable)})`,
			);
		}
		const lease = options.lease ?? { expiryMs: SESSION_LEASE_EXPIRY_MS, heartbeatMs: SESSION_LEASE_HEARTBEAT_MS };
		if (!(lease.heartbeatMs > 0 && lease.expiryMs > lease.heartbeatMs)) {
			throw new StoreError(
				`lease.expiryMs must exceed lease.heartbeatMs, which must be positive (got ${JSON.stringify(lease)})`,
			);
		}
		this.#table = table;
		this.#leaseTable = leaseTable;
		this.#expiryMs = lease.expiryMs;
		this.#heartbeatMs = lease.heartbeatMs;
		this.#schema = this.#adapter === "postgres" ? PG_SCHEMA : undefined;
		this.#q = buildQueries(this.#adapter, table, leaseTable, lease.expiryMs, lease.heartbeatMs, this.#schema);
		this.#createTable = options.createTable !== false;
		this.#maxRowBlobBytes = options.maxBlobBytes ?? MAX_BLOB_BYTES;
		this.#pgStatementBytes = options.pgAppendStatementBytes ?? PG_APPEND_STATEMENT_BYTES;
		// Read through the boundary, once, for the queue's key and the file's; the raw client is only a key below.
		const filename = this.#client.options.filename;
		this.#sqliteQueue = this.#adapter === "sqlite" ? sqliteQueue(options.client, filename) : undefined;
		this.#sqliteWrites = this.#adapter === "sqlite" ? sqliteWrites(options.client) : undefined;
		this.#sqliteFile =
			this.#adapter === "sqlite" && typeof filename === "string" && !isPrivateSqliteDatabase(filename)
				? path.resolve(filename)
				: undefined;
		this.#sqlitePrivate = this.#adapter === "sqlite" && isPrivateSqliteDatabase(filename);
		if (options.claims === true) {
			if (this.#adapter !== "sqlite") this.#gate = "row";
			// A private database is this connection's alone: nobody else can open its sessions.
			else if (this.#sqliteFile) this.#gate = "lock";
		}
	}

	get adapter(): SqlSessionStorageAdapter {
		return this.#adapter;
	}

	get table(): string {
		return this.#table;
	}

	/** Whether this store claims sessions. */
	get claims(): boolean {
		return this.#gate !== undefined;
	}

	/** {@link SessionStorageBackend.scopeReads}: `"scan"` on PostgreSQL without an index on `path COLLATE "C"`. */
	get scopeReads(): "range" | "scan" {
		return this.#scopeReads;
	}

	init(): Promise<void> {
		return this.#exclusive(async () => {
			if (this.#adapter === "sqlite") {
				// Another process's write lock then makes this one wait instead of failing at once.
				const [setting] = (await this.#client.unsafe("PRAGMA busy_timeout")) as BusyTimeoutRow[];
				if (setting && rowWhole(setting.timeout, "PRAGMA busy_timeout") === 0) {
					await this.#client.unsafe(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
				}
			}
			if (this.#adapter === "mysql" && this.#gate === "row") {
				// A claim's every lock wait must end within its bound, without session
				// state a pooled connection would carry to another client.
				const [row] = (await this.#client.unsafe("SELECT VERSION() AS version")) as Array<{ version: string }>;
				const version = String(row?.version ?? "");
				this.#mysqlVersion = version;
				this.#mysqlLocks = mysqlLockForm(version);
				if (!this.#mysqlLocks) {
					throw new StoreError(
						`claiming sessions needs MySQL 8.0 or later, or MariaDB 10.3 or later; this server is ${version || "of an unknown version"}, which bounds no lock wait without session state. Upgrade the server, or open the store without claims.`,
					);
				}
			}
			if (this.#adapter === "postgres") {
				// The probe, with no conditional statement in its opening: which of them this server takes. It is
				// the first statement, so a client without reserve() is refused (see #postgres) before any is sent.
				const rows = (await this.#readOne(
					"open",
					PG_PRESENT_PARAMETERS,
					listValues("p", PG_CONDITIONAL_PARAMETERS),
				)) as Array<{ name: string }>;
				const present = new Set(rows.map(row => row.name));
				const capMs =
					this.#gate === "row"
						? postgresWriteIdleCapMs({ expiryMs: this.#expiryMs, heartbeatMs: this.#heartbeatMs })
						: undefined;
				this.#openings = pgOpenings(present, capMs);
			}
			// One look at the PostgreSQL tables and the server, for a store that
			// would write there (claims, or makes tables): a server in recovery
			// accepts no write, so the store refuses to start on it.
			const look =
				this.#adapter === "postgres" && (this.#gate === "row" || this.#createTable)
					? (((await this.#readOne("open", PG_TABLES_PRESENT, this.#tableNames())) as TablesPresentRow[])[0] ??
						undefined)
					: undefined;
			if (look?.in_recovery) {
				throw new StoreError(
					`the PostgreSQL server is in recovery (a hot standby or a read replica), which accepts no write, so a store that ${this.#gate === "row" ? "claims sessions" : "makes its tables"} cannot start on it. Point the DSN at the primary.`,
				);
			}
			if (!this.#createTable) {
				await this.#assertSchema();
				this.#ids = await this.#hasTable(`${this.#table}_ids`);
				await this.#checkGrants();
				await this.#checkTables();
				await this.#checkLockSyntax();
				// Last, and on a connection of its own: the kept table is optional, so nothing a store needs may
				// queue behind it (see #openKeptTable).
				await this.#openKeptTable();
				return;
			}
			// Every table first, in one step (see #createTables). The lease table
			// is made here with the others, by the same login, whether or not this
			// store claims: never at a first claim.
			const lease = this.#q.lease;
			const { indexMade, ids } = await this.#createTables(look);
			this.#ids = ids;
			// MySQL: every row privilege on every table the store needs, before the column look below, which a table
			// the login holds no right on would answer as a table without columns (see #checkGrants).
			await this.#checkGrants();
			// Probe before altering: PostgreSQL's ALTER TABLE waits for every open
			// transaction on the table even when the column exists. PostgreSQL also
			// checks that the caller owns the table before it reads IF NOT EXISTS, so
			// a login that does not own the lease table (an external migration's
			// owner made it) may not run even a no-op CREATE INDEX: look first, in
			// the same read. The look is by catalog, not by name: IF NOT EXISTS skips
			// when anything holds the name, so an index of another table, or a
			// table, under it would leave the lease table without one. #checkTables
			// then refuses whatever holds the name.
			const createIndex = indexMade ? undefined : lease?.createIndex;
			const { columns, holder } = await this.#read("open", async executor => ({
				columns: new Set(
					((await run(executor, this.#q.columns, { table: this.#relation(this.#table) })) as ColumnRow[]).map(
						row => row.column_name.toLowerCase(),
					),
				),
				holder: createIndex ? await this.#holderIndex(executor) : undefined,
			}));
			const absent = this.#q.addColumns.filter(({ column }) => !columns.has(column));
			for (const [index, { ddl }] of absent.entries()) {
				try {
					await this.#setup(ddl);
				} catch (err) {
					// Another process starting at the same moment added it first.
					if (isDuplicateColumnError(err)) continue;
					if (!isDdlRefusal(err)) throw err;
					// The login may not alter the table: the refusal names the columns still to add, and what to do.
					throw this.#alterRefusal(
						absent.slice(index).map(({ column }) => column),
						err,
					);
				}
			}
			// Only the start that found `byte_len` missing measures the rows written
			// before it: every build since writes it, and a row given none since
			// is refused when a read takes its length (see #unmeasured), so no
			// start scans the table for one.
			if (!columns.has("byte_len")) await this.#setup(this.#q.backfillByteLen);
			if (createIndex && holder && !holder.indexed && !holder.nameTakenBy) await this.#setup(createIndex);
			await this.#checkTables();
			await this.#checkLockSyntax();
			// Last, and on a connection of its own, so nothing a store needs queues behind the optional kept table
			// (see #openKeptTable).
			await this.#openKeptTable();
		});
	}

	/**
	 * Register a claim of `sessionId` at `file` and start its claim statement
	 * unless this store already claimed the session; `null` when a SQLite
	 * claim's OS lock is held by another process. `onLost` is called when the
	 * claim is found lost, at once when it already is.
	 */
	claim(
		sessionId: string,
		file: string,
		onLost: (() => void) | undefined,
		lockBoundMs = LEASE_CLAIM_LOCK_BOUND_MS,
	): LeaseClaim | null {
		const leaseId = sessionLeaseId(file) ?? sessionId;
		let claim = this.#leases.get(leaseId);
		if (!claim) {
			let lock: SqliteLock | undefined;
			if (this.#gate === "lock") {
				const taken = this.#takeSqliteLock(leaseId);
				if (taken === null) return null;
				lock = taken;
			}
			claim = {
				holder: `${this.#store}${randomBytes(8).toString("hex")}`,
				sessionId: leaseId,
				paths: new Map(),
				headers: new Map(),
				refs: 0,
				state: "pending",
				foreign: false,
				outcomeUnknown: false,
				rowLeft: false,
				refused: false,
				attempt: undefined,
				heldRound: 0,
				validUntil: Number.POSITIVE_INFINITY,
				waitStarved: 0,
				writes: new Set(),
				renewing: undefined,
				renewingUntil: undefined,
				lockBoundMs: Math.max(1, Math.ceil(lockBoundMs)),
				lock,
				after: this.#releases.get(leaseId),
				listeners: new Set(),
			};
			this.#leases.set(leaseId, claim);
			if (this.#gate === "row") {
				this.#startHeartbeat();
				this.#armExitRelease();
			}
			const started = claim;
			void this.#ensureClaimed(started).catch(err => {
				// The first write under the claim runs the statement again and reports its failure.
				logger.debug("SqlSessionStorage could not claim a session", {
					sessionId: started.sessionId,
					...storeErrorFields(err),
				});
			});
		}
		claim.paths.set(file, (claim.paths.get(file) ?? 0) + 1);
		claim.headers.set(file, sessionId);
		this.#leasedPaths.set(file, claim);
		claim.refs++;
		if (onLost) {
			claim.listeners.add(onLost);
			if (claim.state === "lost") queueMicrotask(onLost);
		}
		return claim;
	}

	/**
	 * Claim `sessionId` at `file` and wait for the answer: the claim when it
	 * is held, `null` when `file` holds another session or another holder has
	 * the session. On a SQLite file, whose claim is an OS lock, the claim of
	 * a lock another process holds keeps trying it until
	 * {@link SQLITE_CLAIM_RELEASE_WINDOW_MS} after the claim began, so a
	 * holder that lets the session go meanwhile does not move it: the store
	 * tries again every {@link SQLITE_CLAIM_RETRY_MS}, never past `waitMs`.
	 * A SQLite claim waits about that long at
	 * most, and `onWait` never hears a holder there, since the lock names
	 * none. Elsewhere, with `waitMs`, a holder's lease is read again every
	 * second until it is gone or expired on the database clock, `onWait`
	 * hearing the holder once, and the session claimed then, all within
	 * `waitMs`: while another process writes, PostgreSQL retries the busy
	 * advisory lock without queuing; a claim behind a lock is refused once
	 * its bound has passed. The read of the holder's lease is inside `waitMs`
	 * too, the wait for a connection of the store's pool included: none once
	 * it has passed, and the server ends one that waits for a lock on the
	 * lease table when it passes, which refuses the claim. A claim statement that fails for another reason
	 * holds nothing unless the database confirms its row: one whose write
	 * was sent before its connection ended (an outage, see
	 * {@link isSessionStoreOutage}) may have committed, so the store reads
	 * whether this acquisition's own row exists and holds the claim when it
	 * does (see `#runClaim`). Otherwise it drops that claim, whose release
	 * deletes by its holder token whatever an unknown outcome may have left,
	 * and runs a new one a second later while it meets an outage: while
	 * `waitMs` lasts, or once without `waitMs`, since no wait means no wait
	 * for another holder, not no second try. A failure of any other kind (a
	 * missing privilege, a constraint) rejects at once, and so does a claim
	 * whose confirming read failed too, once that delete has run. Each
	 * rejects with {@link SessionClaimRefusedError}, which names the codes
	 * (never the driver's text) and says when the delete failed as well, so
	 * that the row ages out by the lease clock.
	 */
	async acquire(
		sessionId: string,
		file: string,
		options: SessionAcquireOptions,
		settle: ClaimSettle,
	): Promise<LeaseClaim | null> {
		const started = performance.now();
		const deadline = started + (options.waitMs ?? 0);
		const lockDeadline =
			started + Math.min(SQLITE_CLAIM_RELEASE_WINDOW_MS, options.waitMs ?? Number.POSITIVE_INFINITY);
		let waiting = false;
		// Whether a claim with no `waitMs` has had its one more try after an outage.
		let outageRetried = false;
		for (;;) {
			const lockBound = options.waitMs === undefined ? LEASE_CLAIM_LOCK_BOUND_MS : deadline - performance.now();
			const claim = this.claim(sessionId, file, options.onLost, lockBound);
			if (!claim) {
				// Only a SQLite claim's OS lock refuses here: another process holds it, and may be letting it go.
				const left = lockDeadline - performance.now();
				if (left <= 0) return null;
				await Bun.sleep(Math.min(SQLITE_CLAIM_RETRY_MS, left));
				continue;
			}
			try {
				if (await this.#ensureClaimed(claim)) return claim;
			} catch (err) {
				logger.debug("SqlSessionStorage could not claim a session", { sessionId, ...storeErrorFields(err) });
				// Not held: drop this registration as a refusal does. A claim whose outcome stayed unknown deletes the row
				// it may have written there, by its holder token, before this goes on.
				this.release(claim, file, options.onLost, settle);
				await this.#releases.get(claim.sessionId);
				const unconfirmed = err instanceof ClaimUnconfirmedError;
				const refusal = new SessionClaimRefusedError(
					sessionId,
					err instanceof ClaimUnconfirmedError ? err.cause : err,
					claim.rowLeft ? this.#expiryMs : undefined,
				);
				// Only an outage ends on its own: any other failure is the database's answer, and a claim it could
				// neither answer nor confirm is cleared up as far as the store can.
				if (unconfirmed || !isSessionStoreOutage(err)) throw refusal;
				const remaining =
					options.waitMs === undefined ? (outageRetried ? 0 : LEASE_WAIT_POLL_MS) : deadline - performance.now();
				if (remaining <= 0) throw refusal;
				outageRetried = true;
				await Bun.sleep(Math.min(LEASE_WAIT_POLL_MS, remaining));
				continue;
			}
			// Refused: drop this registration; a later claim starts a statement of its own. The refusal waits for no
			// queued write: this store never held the lease, so the release of a claim it alone made waits only for the
			// writes on its own paths, which meet the refused claim, and then leaves (see release). That runs on its
			// own, reporting its own failure; a retry below reads the lease first, by when it has left.
			// A claim another caller of this store still shares stays lost until they release it.
			const shared = claim.refs > 1;
			this.release(claim, file, options.onLost, settle);
			if (shared || claim.foreign || options.waitMs === undefined || this.#gate !== "row") return null;
			// The holder lookup is part of the wait: none once the wait is over, none once it ended while the lookup
			// waited for a connection, and the server ends one that is still waiting (behind a lock on the lease
			// table) when what was left of the wait runs out.
			if (deadline - performance.now() <= 0) return null;
			let holder: LeaseProbeRow | undefined;
			try {
				const rows = await this.#probeLeaseWithin(claim.sessionId, deadline);
				if (!rows) return null;
				holder = rows[0];
			} catch (err) {
				logger.debug("SqlSessionStorage could not read a session lease", {
					sessionId,
					...storeErrorFields(err),
				});
				return null;
			}
			const remaining = deadline - performance.now();
			// A claim refused behind a lock (a holder's write in flight) finds the
			// lease stale or gone and tries again, but only while the wait lasts.
			if (!holder || rowWhole(holder.stale, "lease.stale") === 1) {
				if (remaining <= 0) return null;
				continue;
			}
			if (remaining <= 0) return null;
			if (!waiting) {
				waiting = true;
				options.onWait?.({ host: holder.host, pid: rowWhole(holder.pid, "lease.pid") });
			}
			await Bun.sleep(Math.min(LEASE_WAIT_POLL_MS, remaining));
		}
	}

	/**
	 * Drop one reference to `claim`, made at `file`. Where other references
	 * to the claim remain and this was the last one made at `file`, the path
	 * leaves the claim at once: a write still queued there is fenced by the
	 * session its name belongs to (see {@link sessionLeaseId}), which for a
	 * subagent transcript under the session's artifacts directory is this
	 * same claim. The last reference waits until `settle` reports this
	 * store's queued writes under the claim settled, those on every key the
	 * lease fences by its name alone too (see {@link #fencesOf}) unless its
	 * own claim statement refused it (`refused`: no write commits under a
	 * lease this store never held), then deletes the lease row this store
	 * holds (or releases the SQLite lock), unless a new claim revived it
	 * meanwhile, and so it does by the claim's holder token when a claim
	 * statement's outcome stayed unknown, also if the claim never answered
	 * held (see `#runClaim`). `drain()` waits for that delete, so a clean
	 * exit frees the session at once.
	 *
	 * The release callback itself never waits. `SessionManager.close()` gives
	 * its claim up before it drains. A delete would wait on writes in flight
	 * that lock the lease row, and a delete before the queued writes ran
	 * would have the fence refuse them.
	 */
	release(claim: LeaseClaim, file: string, onLost: (() => void) | undefined, settle: ClaimSettle): void {
		if (onLost) claim.listeners.delete(onLost);
		const count = (claim.paths.get(file) ?? 1) - 1;
		if (count > 0) claim.paths.set(file, count);
		else {
			claim.paths.delete(file);
			claim.headers.delete(file);
		}
		if (--claim.refs > 0) {
			if (count <= 0 && this.#leasedPaths.get(file) === claim) {
				this.#leasedPaths.delete(file);
				this.#pathUnclaimed?.(file);
			}
			return;
		}
		const { sessionId } = claim;
		const previous = this.#releases.get(sessionId) ?? Promise.resolve();
		const leaseRelease = this.#gate === "row" ? new LeaseRelease(sessionId) : undefined;
		if (leaseRelease) this.#leaseReleases.add(leaseRelease);
		const released = previous
			.then(async () => {
				// The claim's paths stay fenced while their queued writes settle, and so does every key the lease
				// fences by its name alone (#fencesOf): a write queued there commits under this lease. Under a claim
				// its statement refused, none commits, so only the claim's own paths wait: their writes meet it and
				// are refused, where a write that finds no claim is fenced as any write of a session it does not hold.
				const names = new Set([file, ...claim.paths.keys()]);
				// A claim this store took again meanwhile keeps its writes, and the release stops waiting for them.
				const revived = () => claim.refs > 0 || this.#leases.get(sessionId) !== claim;
				let removed = false;
				await settle(
					[...names],
					queued =>
						!revived() &&
						(names.has(queued) ||
							(!claim.refused &&
								(this.#leasedPaths.get(queued)?.sessionId ?? sessionLeaseId(queued)) === sessionId)),
					() => {
						if (revived()) return;
						this.#leases.delete(sessionId);
						for (const [leased, owner] of this.#leasedPaths) {
							if (owner === claim) {
								this.#leasedPaths.delete(leased);
								this.#pathUnclaimed?.(leased);
							}
						}
						removed = true;
					},
				);
				if (!removed) return;
				this.#stopHeartbeatIfIdle();
				if (claim.lock) {
					this.#releaseSqliteLock(claim.lock);
					return;
				}
				const held = await (claim.attempt ?? Promise.resolve(false)).catch(() => false);
				const lease = this.#q.lease;
				// A held claim deletes its row unless it was lost. One whose claim statement's outcome was unknown (see
				// #runClaim) deletes by its holder token even when it never answered held: the token names this
				// acquisition alone, so the delete can remove no other claim's row.
				if (!lease || (held ? claim.state === "lost" : !claim.outcomeUnknown)) return;
				// Until the delete completes, the row an unknown outcome may have left is not known to be gone.
				if (!held) claim.rowLeft = true;
				// PostgreSQL's statement timeout covers a blocked DELETE, and MySQL's NOWAIT retries a refused lock
				// within the same bound; this bound also covers waiting for a connection and for COMMIT to finish.
				// At it the delete stops (see LeaseRelease) and the row is left to expire. `releaseHeld`'s own bound
				// reaches this release only once its delete has begun on a connection: while it still waits for the
				// claim's writes it has sent nothing, and stopping it there would leave the lease row of a write
				// that SUCCEEDED, which holds the journal against every other session.
				const outcome = await withinBound(
					this.#deleteLease(lease, sessionId, claim.holder, leaseRelease),
					LEASE_RELEASE_BOUND_MS + LEASE_RELEASE_GRACE_MS,
				);
				if (outcome === "timeout") {
					leaseRelease?.cancel();
					this.#releaseStopped(sessionId, leaseRelease);
				} else claim.rowLeft = false;
			})
			.catch(err => {
				// `releaseHeld`'s bound can stop this release before its own does, and the stop then arrives
				// here as a rejection: `LeaseReleaseStopped` where the store refused to send more, or the
				// driver's own error where the statement in flight met the connection this stop closed. Both
				// are this store's designed deadline rather than a failure of the server, so an operator reads
				// one line for one event, whichever bound got there first.
				if (leaseRelease?.cancelled) {
					this.#releaseStopped(sessionId, leaseRelease, err);
					return;
				}
				// The row expires on its own once its heartbeat stops.
				logger.warn("SqlSessionStorage could not release a session lease", {
					sessionId,
					...storeErrorFields(err),
				});
			});
		this.#releases.set(sessionId, released);
		const fencedPaths = new Set([file, ...claim.paths.keys()]);
		for (const fenced of fencedPaths) this.#releasesByPath.set(fenced, released);
		void released.finally(() => {
			if (leaseRelease) this.#leaseReleases.delete(leaseRelease);
			if (this.#releases.get(sessionId) === released) this.#releases.delete(sessionId);
			for (const fenced of fencedPaths) {
				if (this.#releasesByPath.get(fenced) === released) this.#releasesByPath.delete(fenced);
			}
			if (this.#leases.size === 0 && this.#releases.size === 0) {
				this.#cancelExitRelease?.();
				this.#cancelExitRelease = undefined;
			}
		});
	}

	/**
	 * What a release stopped at a deadline leaves behind, said once: not "released". A `DELETE` or `COMMIT`
	 * already on the server can still commit, and closing the connection does not end its transaction (see
	 * {@link LeaseRelease}); whichever it does, it names the acquisition that sent it, so it can remove no
	 * other claim's row.
	 */
	#releaseStopped(sessionId: string, leaseRelease?: LeaseRelease, failure?: unknown): void {
		// One event, one line: whichever of the two bounds stopped this release says it, and the other does not.
		if (leaseRelease) {
			if (leaseRelease.reported) return;
			leaseRelease.reported = true;
		}
		logger.warn(
			"SqlSessionStorage stopped waiting to release a session lease; whether it was deleted is unknown, and the row expires on its own",
			{
				sessionId,
				code: LEASE_RELEASE_STOPPED_CODE,
				// A release the deadline stopped can still be answered by a genuine server failure. Reporting
				// that as the designed stop alone would drop what the server said, which is the third time in
				// this file today that information present at the throw was absent at the log. It goes under
				// its own key, so `code` keeps naming the store's stop.
				...(failure === undefined ? {} : { failure: storeErrorFields(failure) }),
			},
		);
	}

	/** {@link SessionStorageBackend.claimsPath}: whether a claim of this store still holds `file`, by its key as the claim names it. */
	claimsPath(file: string): boolean {
		return this.#leasedPaths.has(file);
	}

	#pathUnclaimed: ((file: string) => void) | undefined;

	/** Notify the indexed view when the last claim on a path ends. */
	onPathUnclaimed(notify: (file: string) => void): void {
		this.#pathUnclaimed = notify;
	}

	/** How the store waits for its queued writes under a claim, for {@link #releaseAtExit}. */
	bindExitSettle(settle: ClaimSettle): void {
		this.#exitSettle = settle;
	}

	/**
	 * Make every claim statement, lease read and blob statement wait first for
	 * the open `pendingOpen` answers while one is pending: the store's open,
	 * which runs on the first use when the store opens on first use (see
	 * SqlSessionStorage.createOnFirstUse). A lease release needs no wait: it
	 * deletes a lease only a claim statement took. `openAttempt` answers with
	 * the run in flight, which a blob's failure holds to say why its own
	 * opening refused (see {@link SessionOpenAttempt}).
	 */
	awaitOpen(openAttempt: () => SessionOpenAttempt | undefined): void {
		this.#openAttempt = openAttempt;
	}

	/**
	 * Wait for the store's open while one is pending. `held`, where a caller passes one, is left holding the
	 * run this call waited on — the only place its description may be read from, since a later run is
	 * another object with words of its own (see {@link SqlBlobTier}).
	 */
	async awaitOpening(held?: { attempt?: SessionOpenAttempt }): Promise<void> {
		const attempt = this.#openAttempt();
		if (held) held.attempt = attempt;
		if (attempt) await attempt.done;
	}

	/**
	 * Register, once while this store holds a lease row, the release a signal or exit runs: whatever took the
	 * lease (an opened session, a subagent's, a delete, a rename, a move's destination) may never reach the release
	 * it owns, since a signal ends the process from postmortem without running a `finally`. The callback is
	 * `afterOthers`, so the modes' own teardowns, which dispose their sessions (`session_shutdown`, then the
	 * manager's close, which releases its claim), run first and their writes keep the lease; it finds those claims
	 * released and gives back only what is still held. Its `deadlineMs` is the release's own bound: the pass waits
	 * that long for it once the others settle, also past postmortem's 10 s deadline when another callback's
	 * `deadlineMs` held the pass open that long. When another callback never settles, it does not start: a release
	 * before that callback (a mode's dispose) settled would let it write after the release, so the row stays and
	 * expires. `exitOnly`: a keep-alive cleanup releases nothing.
	 */
	#armExitRelease(): void {
		if (this.#cancelExitRelease) return;
		this.#cancelExitRelease = postmortem.register("sql-session-leases", () => this.releaseHeld(), {
			exitOnly: true,
			afterOthers: true,
			deadlineMs: LEASE_RELEASE_BOUND_MS + LEASE_RELEASE_GRACE_MS + LEASE_EXIT_RELEASE_MARGIN_MS,
		});
	}

	/**
	 * Release every claim this store still holds, however many references its holders keep: at exit (the postmortem
	 * callback {@link #armExitRelease} registers), and before an exclusive stop's `process.exit` (the facade's
	 * `releaseHeldClaims`). Each release waits for the store's queued writes under the claim, then deletes the lease
	 * row within its own release bound, and logs a release that fails or is not answered (the row then expires on
	 * its own). Entries a session manager holds but never handed to the store are not written.
	 *
	 * At this call's bound each release whose delete HAS BEGUN ON A CONNECTION stops and is reported, and this
	 * returns without waiting for the closes: on PostgreSQL one that holds its reserved connection, on MySQL and
	 * MariaDB one whose transaction has had a connection, until its delete settles (see {@link LeaseRelease}).
	 * Stopping it does NOT end the transaction it left open on the server: a PostgreSQL backend the close has not
	 * reached keeps the lease row's lock, and a new claim of that session blocks on that lock until the
	 * transaction ends. An expired heartbeat does not hasten it — PostgreSQL must take the row lock before it can
	 * evaluate the claim's expiry predicate at all — so a claim can time out against a row that is already stale.
	 * A MySQL `COMMIT` already sent likewise runs on. A release still waiting for its
	 * claim's queued writes holds no connection and has sent nothing, so it is left to run: stopping it would
	 * leave the lease row of a write that SUCCEEDED, which holds the journal against every other session until
	 * the row expires. Its delete then lands after this returned, which is safe because it names the acquisition
	 * that sent it ({@link LeaseClaim.holder}) and so can remove no other claim's row. A release that gets its
	 * connection just after the bound read it is simply not stopped, and runs on under the same guarantee.
	 */
	async releaseHeld(): Promise<void> {
		const settle = this.#exitSettle ?? (async () => {});
		for (const claim of this.#leases.values()) {
			// A claim whose last reference is gone is releasing already.
			if (claim.refs <= 0) continue;
			const [file] = claim.paths.keys();
			if (file === undefined) continue;
			claim.listeners.clear();
			claim.refs = 1;
			this.release(claim, file, undefined, settle);
		}
		if ((await withinBound(this.releasesSettled(), LEASE_RELEASE_BOUND_MS + LEASE_RELEASE_GRACE_MS)) === "timeout") {
			for (const release of this.#leaseReleases) {
				if (!release.connected) continue;
				release.cancel();
				// Said before this returns. The release's own timer or its rejection would say it later, and at
				// an exclusive stop's `process.exit` there is no later: an unconfirmed outcome nobody is told
				// of is a silent one.
				this.#releaseStopped(release.sessionId, release);
			}
		}
	}

	/**
	 * Delete this store's lease row of `sessionId`, which the database gives up
	 * after {@link LEASE_RELEASE_BOUND_MS} (waiting on another transaction's
	 * lock of the row, a stalled server): PostgreSQL's `statement_timeout` set
	 * for this transaction alone; on MySQL and MariaDB a `NOWAIT` lock of the
	 * row first, the whole transaction run again from its start while that
	 * lock is refused within the bound (see {@link retryLockRefusals}), so the
	 * delete itself never waits. A delete given up rolls back and rejects. A
	 * stopped release (see {@link LeaseRelease}) sends nothing more of its own.
	 */
	async #deleteLease(
		lease: LeaseQueries,
		sessionId: string,
		holder: string,
		leaseRelease?: LeaseRelease,
	): Promise<void> {
		const values = { sid: sessionId, holder, store: this.#store };
		if (this.#adapter === "postgres") {
			await this.#postgres(
				"release",
				"write",
				async transaction => {
					await transaction.unsafe(`SET LOCAL statement_timeout = ${LEASE_RELEASE_BOUND_MS}`);
					if (leaseRelease?.cancelled) throw new LeaseReleaseStopped();
					await run(transaction, lease.release, values);
				},
				undefined,
				leaseRelease,
			);
			return;
		}
		const releaseLock = this.#mysqlForms(lease).releaseLock;
		// Thrown inside the transaction, the client rolls it back: a stopped release sends no COMMIT.
		const stopped = (): void => {
			if (leaseRelease?.cancelled) throw new LeaseReleaseStopped();
		};
		try {
			await retryLockRefusals(LEASE_RELEASE_BOUND_MS, () => {
				stopped();
				return this.#client.transaction(async transaction => {
					if (leaseRelease) leaseRelease.deleting = true;
					stopped();
					await run(transaction, releaseLock, values);
					stopped();
					await run(transaction, lease.release, values);
					stopped();
				});
			});
		} finally {
			if (leaseRelease) leaseRelease.deleting = false;
		}
	}

	/** Resolve once every claim release in flight has finished. */
	async releasesSettled(): Promise<void> {
		while (this.#releases.size > 0) await Promise.allSettled(this.#releases.values());
	}

	/**
	 * The claim release in flight that fences `path` now: one that named it, and the release of the lease that
	 * fences it by its key alone, as #fencesOf finds it (a subagent transcript under the session's artifacts
	 * directory). Another lease's release is left out, and so is a release that has finished.
	 */
	releaseInFlight(path: string): Promise<void> | undefined {
		const leaseId = this.#leasedPaths.get(path)?.sessionId ?? sessionLeaseId(path);
		return this.#releasesByPath.get(path) ?? (leaseId === undefined ? undefined : this.#releases.get(leaseId));
	}

	/**
	 * Resolve once every claim release in flight that fences `path` ({@link releaseInFlight}) has finished, one
	 * begun while this waited among them.
	 */
	async releasesSettledFor(path: string): Promise<void> {
		for (;;) {
			const release = this.releaseInFlight(path);
			if (!release) return;
			await release;
		}
	}

	/** Whether this store's claim on the lease `leaseId` (see {@link sessionLeaseId}) is lost to another holder. */
	claimLost(leaseId: string): boolean {
		return this.#leases.get(leaseId)?.state === "lost";
	}

	/** The process that holds `sessionId`'s lease now, as its row names it. */
	async claimHolder(sessionId: string): Promise<SessionClaimHolder | undefined> {
		try {
			await this.awaitOpening();
			const [row] = await this.#probeLease(sessionId);
			return row ? { host: row.host, pid: rowWhole(row.pid, "lease.pid") } : undefined;
		} catch (err) {
			logger.debug("SqlSessionStorage could not read a session lease", { sessionId, ...storeErrorFields(err) });
			return undefined;
		}
	}

	/** Take the SQLite OS lock of `sessionId`, or share this process's; `null` while another process holds it. */
	#takeSqliteLock(sessionId: string): SqliteLock | null {
		const key = `${sqliteFileIdentity(this.#sqliteFile ?? "", false)}\n${sessionId}`;
		let lock = sqliteLocks.get(key);
		if (!lock) {
			let lease: FileLockHandle | null;
			try {
				lease = tryAcquireSessionLease(key);
			} catch (err) {
				// As a file claim that cannot be probed: counts as held, guards nothing — and this log is the
				// only sign of that, so the refusal's own words must survive it. `tryAcquireSessionLease` and
				// `sessionLeasePath` are this repository's, and they refuse an ownership directory in text they
				// wrote and no driver did, so this call site is what knows the error is the store's own.
				logger.debug("SqlSessionStorage could not take a session lock", {
					sessionId,
					...storeErrorFields(new StoreError(toError(err).message)),
				});
				lease = { release: () => {} };
			}
			if (!lease) return null;
			lock = { key, lease, holders: 0 };
			sqliteLocks.set(key, lock);
		}
		lock.holders++;
		return lock;
	}

	#releaseSqliteLock(lock: SqliteLock): void {
		if (--lock.holders > 0) return;
		if (sqliteLocks.get(lock.key) === lock) sqliteLocks.delete(lock.key);
		lock.lease.release();
	}

	/** Whether `claim` holds its session, running its claim statement first when it has not answered. */
	#ensureClaimed(claim: LeaseClaim): Promise<boolean> {
		if (claim.state !== "pending") return Promise.resolve(claim.state === "held");
		claim.attempt ??= this.#runClaim(claim).then(
			held => {
				if (claim.state === "pending") {
					claim.heldRound = this.#heartbeatRound;
					if (held) claim.state = "held";
					else {
						claim.refused = true;
						this.#markLost(claim);
					}
				}
				return claim.state === "held";
			},
			(err: unknown) => {
				claim.attempt = undefined;
				throw err;
			},
		);
		return claim.attempt;
	}

	/**
	 * Run `claim`'s statement: `false` when one of its paths holds another
	 * session (marked `foreign`), else insert the lease row or take it over
	 * when its heartbeat expired or this store holds it. A SQLite claim holds
	 * its OS lock already. PostgreSQL tries the session's exclusive advisory
	 * lock, retries a busy lock in a new transaction, and only runs the upsert
	 * after acquiring the lock. MySQL locks the row in a transaction, since it assigns `ON DUPLICATE KEY UPDATE` values left
	 * to right and could not test the old holder after replacing it. Every
	 * lock wait is bounded (the claim's `lockBoundMs`, see
	 * {@link LEASE_CLAIM_LOCK_BOUND_MS}): a claim that waited that long behind
	 * another transaction (the holder's write in flight) is refused, the
	 * session held by that process. A write sent before an outage (the
	 * connection ended before its answer, or before `COMMIT`'s) may have
	 * committed: the claim is held when its own row is there
	 * ({@link #confirmClaim}), and fails with the statement's error when it is
	 * not.
	 */
	async #runClaim(claim: LeaseClaim): Promise<boolean> {
		const deadline = performance.now() + claim.lockBoundMs;
		await this.awaitOpening();
		await claim.after;
		for (const file of claim.paths.keys()) {
			const [head] = await this.readSlices(file, SESSION_HEADER_PREFIX_BYTES, 0, false, "claim").catch(
				(err: unknown) => {
					// On PostgreSQL only a path with no session row yet has no header; any other failed read
					// fails the claim.
					if (this.#adapter === "postgres" && !isEnoent(err)) throw err;
					return [""];
				},
			);
			const id = sessionHeaderIdInPrefix(head ?? "");
			if (id !== undefined && id !== (claim.headers.get(file) ?? claim.sessionId)) {
				claim.foreign = true;
				return false;
			}
		}
		const lease = this.#q.lease;
		if (!lease) return true;
		const values = {
			sid: claim.sessionId,
			holder: claim.holder,
			store: this.#store,
			host: os.hostname(),
			pid: process.pid,
		};
		let sentAt = performance.now();
		let held = false;
		// Whether the claim's write went to the client: from then on an outage leaves unknown whether it committed.
		let sent = false;
		const { claimLock } = lease;
		try {
			if (claimLock) {
				do {
					const result = await this.#postgres("claim", "write", async transaction => {
						const [row] = (await run(transaction, claimLock, values)) as Array<{ locked: boolean }>;
						if (!row?.locked) return undefined;
						const left = Math.max(1, Math.ceil(deadline - performance.now()));
						await transaction.unsafe(`SET LOCAL lock_timeout = ${left}`);
						sentAt = performance.now();
						sent = true;
						return (await run(transaction, lease.claim, values)).length > 0;
					});
					if (result !== undefined) {
						held = result;
						break;
					}
					// The busy attempt has committed without changing the lease. Sleep without a reservation.
					const left = deadline - performance.now();
					if (left <= 0) break;
					await Bun.sleep(Math.min(NOWAIT_RETRY_MS, left));
				} while (performance.now() < deadline);
			} else {
				for (let attempt = 1; ; attempt++) {
					try {
						// A refused lock read throws the transaction away and runs it again within what is left of the
						// claim's bound, which a slow read of a path's header may have used up: then it tries once.
						await retryLockRefusals(deadline - performance.now(), deadline =>
							this.#client.transaction(async transaction => {
								held = false;
								const [row] = (await this.#lockingRead(transaction, "lock", values)) as LeaseLockRow[];
								if (row && !row.holder.startsWith(this.#store) && rowWhole(row.stale, "lease.stale") !== 1)
									return;
								// MariaDB's insert waits at most what is left of the bound.
								const insert =
									this.#mysqlLocks === "mariadb" && lease.insertWithin
										? lease.insertWithin(Math.max(0, deadline - performance.now()) / 1000)
										: lease.insert;
								sent = true;
								await run(transaction, row ? lease.take : insert, values);
								held = true;
							}),
						);
						break;
					} catch (err) {
						// Two claims of a missing row both insert: one deadlocks (1213), meets the other's row or is
						// refused by NOWAIT, and runs again. The claim makes no plain read before its NOWAIT locking
						// read, so it has no read view and MariaDB's 1020 cannot happen here; the check keeps it anyway.
						if (attempt >= WRITE_ATTEMPTS || !(isRetryableConflict(err) || isPrimaryKeyViolation(err))) throw err;
						held = false;
						await Bun.sleep(Math.random() * 20 * attempt);
					}
				}
			}
		} catch (err) {
			if (isLockTimeoutError(err)) {
				// Another transaction holds the lease row (or the session's lock) for longer than a claim waits: its process holds the session.
				logger.debug("SqlSessionStorage claim waited past its lock bound", { sessionId: claim.sessionId });
				return false;
			}
			if (!sent || !isSessionStoreOutage(err)) throw err;
			claim.outcomeUnknown = true;
			held = await this.#confirmClaim(claim, lease, err);
			if (!held) throw err;
		}
		if (held) claim.validUntil = sentAt + this.#expiryMs - this.#heartbeatMs;
		return held;
	}

	/**
	 * Whether `claim`'s own lease row exists, for a claim statement whose
	 * outcome is unknown: its write was sent and its connection ended before
	 * the answer, or before `COMMIT`'s, arrived. The row would carry this
	 * acquisition's holder token, which no other claim writes, so finding it
	 * proves this claim wrote it. The read runs on another connection (the
	 * store closed the one that ended, or the pool dropped it) and gets
	 * {@link LEASE_RELEASE_BOUND_MS} to answer. One that fails or does not
	 * answer in time rejects with {@link ClaimUnconfirmedError}: the claim
	 * is then not held, and its release deletes by the token whatever the
	 * statement may have left (see {@link release}).
	 */
	async #confirmClaim(claim: LeaseClaim, lease: LeaseQueries, claimError: unknown): Promise<boolean> {
		let found = false;
		try {
			const read = this.#readOne("claim", lease.heldBy(1), { sid0: claim.sessionId, hld0: claim.holder }).then(
				rows => {
					found = rows.length > 0;
				},
			);
			if ((await withinBound(read, LEASE_RELEASE_BOUND_MS)) === "timeout") {
				throw new StoreError(`the read that confirms a claim gave no answer within ${LEASE_RELEASE_BOUND_MS} ms`);
			}
		} catch (confirmError) {
			logger.debug("SqlSessionStorage could not confirm a claim whose outcome is unknown", {
				sessionId: claim.sessionId,
				...storeErrorFields(confirmError),
			});
			throw new ClaimUnconfirmedError(claimError, confirmError);
		}
		logger.debug("SqlSessionStorage read whether a claim whose outcome was unknown is held", {
			sessionId: claim.sessionId,
			held: found,
		});
		return found;
	}

	/** Mark `claim` lost, once, and tell every caller under it. */
	#markLost(claim: LeaseClaim): void {
		if (claim.state === "lost") return;
		claim.state = "lost";
		logger.warn(
			claim.foreign ? "Session path holds another session; not claimed" : "Session claim lost to another process",
			{ sessionId: claim.sessionId, leaseTable: this.#leaseTable },
		);
		for (const listener of claim.listeners) queueMicrotask(listener);
	}

	#startHeartbeat(): void {
		if (this.#heartbeat) return;
		this.#heartbeat = setInterval(() => void this.#beat(), this.#heartbeatMs);
		this.#heartbeat.unref();
	}

	#stopHeartbeatIfIdle(): void {
		if (this.#leases.size > 0 || !this.#heartbeat) return;
		clearInterval(this.#heartbeat);
		this.#heartbeat = undefined;
	}

	/**
	 * Refresh the lease rows of every claim this store still holds, and no
	 * other row of its: a row whose release gave up (see {@link release}) is
	 * left to expire instead of staying held while the store lives.
	 *
	 * On PostgreSQL the whole transaction is one round trip: the write
	 * opening, the read-only check, the lock bound, the update and the read
	 * of the rows this store still holds, then `COMMIT`, in one simple query
	 * (see {@link #postgres} with no `work`). A heartbeat is a write from its
	 * first try, so the read-only check refuses it as it refuses every write,
	 * and the opening's `SET LOCAL` keeps a transaction-mode pool's session
	 * settings off it. Because the transaction has no moment between two
	 * statements, a process that stalls cannot leave it idle, and the server
	 * cannot end it for idleness (SQLSTATE 25P03): that is what this beat
	 * used to die of, with its own 500 ms idle bound against a client
	 * that was measured idle inside a transaction for as long as 9.707 s
	 * (INFRA-9191). It also holds the lease rows' locks for no longer than
	 * the server needs, so a write's fence waits no longer either.
	 *
	 * The first update takes its rows `FOR UPDATE SKIP LOCKED`: a row another
	 * transaction holds (a write's fence under `FOR SHARE`, a claim, a
	 * release, a sweep) does not keep the beat from refreshing every other
	 * lease this store holds, which one blocking update did. The beat then
	 * renews each row the first left behind that is at least
	 * {@link leaseSkipGraceMs} old, each in a one-round-trip transaction of
	 * its own: a skipped row is this store's, but being this store's is not
	 * being fresh, and a holder must not be able to skip its way past its own
	 * expiry. A row this store's own write holds is waited for in the client
	 * until that write ends, on no connection; any other holder is waited for
	 * on the server, within the wait's bound ({@link leaseWaitBoundMs}). A
	 * wait on the server is a statement in flight, so it leaves that
	 * transaction nothing to be idle in; a wait that times out costs only the
	 * row it was for, since the first transaction's renewals are already
	 * committed, and the next beat waits again.
	 *
	 * The read beside the updates, not their rows, says which claims are
	 * still held: only a claim the database no longer holds for this store is
	 * lost, and only a row an update refreshed carries its claim's validity
	 * forward. MySQL has read liveness that way all along, so the two dialects
	 * agree on which claims are lost. They do not agree on contention, and
	 * cannot: MySQL has no `SKIP LOCKED` here and no second pass, so one
	 * contended row makes its whole beat wait for InnoDB's own lock timeout
	 * and then advances every held row together. That divergence is the
	 * engines', not this store's.
	 *
	 * A beat whose transaction fails is a failed beat: it leaves every claim
	 * as it is until another database answer proves it held or lost, and says
	 * what it left. A transaction the server ended for idleness before it
	 * reached the server at all (a connection poisoned by another client)
	 * runs once more on a new connection, as every store transaction does;
	 * one whose answer is lost does not, since its `COMMIT` went with it and
	 * whether the rows were refreshed is unknown.
	 */
	async #beat(): Promise<void> {
		const lease = this.#q.lease;
		if (this.#beating || !lease) return;
		const live = [...this.#leases.values()].filter(claim => claim.state === "held");
		if (live.length === 0) return;
		this.#beating = true;
		const round = ++this.#heartbeatRound;
		const sentAt = performance.now();
		try {
			const values: Record<string, string> = { store: this.#store };
			for (const [index, claim] of live.entries()) {
				values[`sid${index}`] = claim.sessionId;
				values[`hld${index}`] = claim.holder;
			}
			let refreshed: Array<{ session_id: string }>;
			let held: Array<{ session_id: string }>;
			const text =
				this.#adapter === "postgres"
					? lease.heartbeatText?.(
							live.map(claim => claim.holder),
							live.map(claim => claim.sessionId),
						)
					: undefined;
			if (text) {
				const answers = await this.#postgres<readonly SqlSessionStorageResult[]>(
					"heartbeat",
					"write",
					undefined,
					text,
				);
				// One answer per statement of `text`: the bound, the update, the read.
				refreshed = (answers[1] ?? []) as unknown as Array<{ session_id: string }>;
				held = (answers[2] ?? []) as unknown as Array<{ session_id: string }>;
			} else if (this.#adapter === "postgres") {
				// Every session id a lease row can hold has a literal (see `heartbeatText`); only one with a NUL has
				// none, and no claim of one exists.
				throw new StoreError("the lease heartbeat has no literal for a held session id");
			} else {
				// Two statements on their own, in no transaction: a lock wait timeout of the update (with
				// `innodb_rollback_on_timeout` ON or OFF) fails this heartbeat alone, and leaves no transaction
				// for the read after it to run outside. The read takes no lock.
				await run(this.#client, lease.heartbeat(live.length), values);
				refreshed = [];
				held = (await run(this.#client, lease.heldBy(live.length), values)) as Array<{ session_id: string }>;
			}
			// The first pass's results are applied here, before anything is tried for the rows it left behind: a
			// claim the database no longer holds for this store is lost now, and a row it refreshed carries its
			// validity forward now, whatever happens to the rest. Nothing later in this beat may discard them.
			// MySQL's update answers no rows, so its read carries the validity forward as well as the liveness.
			const fresh = new Set((this.#adapter === "mysql" ? held : refreshed).map(row => row.session_id));
			const alive = new Set(held.map(row => row.session_id));
			const validUntil = sentAt + this.#expiryMs - this.#heartbeatMs;
			const left: LeaseClaim[] = [];
			for (const claim of this.#leases.values()) {
				if (claim.state !== "held" || claim.heldRound >= round) continue;
				if (!alive.has(claim.sessionId)) this.#markLost(claim);
				else if (fresh.has(claim.sessionId)) {
					claim.validUntil = Math.max(claim.validUntil, validUntil);
					claim.waitStarved = 0;
				} else left.push(claim);
			}
			// Every row the first pass left behind is renewed in a transaction of its own, most urgent first
			// (soonest to lapse), under one shared budget of half a heartbeat interval. A free row never reaches
			// here: the first pass's FOR UPDATE SKIP LOCKED already refreshed it, which a reachability test
			// confirms. A row here is one another transaction holds, transiently (this store's own content write's
			// fence) or for good (a takeover in flight); waiting for it must not delay the next beat.
			//
			// The commonest holder is this store's own write: its fence holds the row FOR SHARE until its COMMIT,
			// which a process whose one thread is starved sends late. A wait for it on the server held a pool
			// connection until then: with the deployed pool of two, another session's write then waited for the
			// pool behind it (1,505 ms where the old 500 ms cap gave 507 ms), and where a fenced write must have its
			// connection by its fence's deadline that write was refused. So the beat waits for its own writes in
			// the client, holding nothing, and renews the row once they have ended, in a fresh transaction; a write
			// of the session that starts meanwhile waits for that renewal instead (see LeaseClaim.renewing), as it
			// would have waited behind the renewal's row lock on the server.
			//
			// Any other holder is waited for on the server. At the deployed pool width one wait runs at a time, so
			// each wait gets a bound from what is left of the budget (see leaseWaitBoundMs): a share of it, never
			// less than the 500 ms every wait had before the share while that much is left. A row's FIRST attempt
			// in a beat, while other rows are still queued, is capped at that same 500 ms, and a row that spends
			// it goes to the back of the queue for one more attempt with its share of what is then left. So a
			// longer wait for one row never costs another row its early attempt: with two contended rows and the
			// default timings, the first row's share is half the budget, and the second row reached the server at
			// 2,498 ms when the first row took it in one attempt, after the second row's own lock had cleared and
			// closed again (open from 100 ms to 1,453 ms). A wait that spends its bound delays the rows behind it
			// by that bound, never by the rest of the beat, and a wait whose lock clears early leaves the rest of
			// its bound to them. A wait for this store's own writes in the client gets the same bound, so it
			// delays the rows behind it no more, and the same second attempt.
			//
			// A share alone, with no floor, let one row's bound fall below the time a short lock is held: the most
			// urgent row of four held 400 ms at each first pass got 248 ms and timed out at every beat, where the
			// fixed 500 ms renewed it at every beat. A fixed 500 ms cap alone gave up on a row whose lock cleared
			// later than that while the beat still had seconds of its budget left; the second attempt is what
			// spends the rest of the budget on such a row.
			//
			// The order is most-starved first, then soonest to lapse. The budget can run out before the end of the
			// queue: the waits' floors, the first pass or a wait for a connection spend it, and a process whose
			// thread is starved reads the first pass's answer late. A deadline-only order would then give the same
			// oldest rows every attempt, since a row that keeps timing out never advances its `validUntil`, and a
			// row at the back would never get a turn though its lock may have cleared for most of the cycle.
			// Counting the beats a row was left for want of budget and taking the most-starved first rotates the
			// ATTEMPTS through the contended set. It is an order, not an extra wait, so it moves no cost. Whether a
			// row RENEWS is not the order's to give: that needs its lock to clear within its attempt and a beat to
			// reach it before its expiry. A beat fits about `budget / 500 ms` full-length waits (ten at the default
			// timings), so a store whose rows are all held past their bounds at every beat renews only that many a
			// beat; a store whose locks clear sooner serves more, since a wait that finds its lock gone returns fast.
			//
			// Two things keep the beat inside its budget whether its waits time out or succeed:
			// - At most `concurrency` waits run at once, derived from the pool: pool - 1, so with the deployed pool
			//   of two that is one wait at a time. That leaves a connection for a content write only while the beat
			//   holds no connection for a writer of its own store, which the wait in the client above ensures.
			// - Each wait's bound is taken from the time left to the beat's budget, computed inside #postgres
			//   AFTER it reserves a connection, so a wait queued behind the pool's other work counts that queue
			//   against its bound instead of starting a fresh one. A reviewer measured the old shape, whose bound
			//   was fixed before reserve, giving all four waits a 349 ms bound though the fourth reached the server
			//   1,279 ms later; at the two-connection cap an unlocked sibling was taken at 1,211 ms under a
			//   1,200 ms expiry. A row the budget does not reach is left to the next beat, still owned.
			left.sort((one, other) => other.waitStarved - one.waitStarved || one.validUntil - other.validUntil);
			let waited = 0;
			let unreached = 0;
			let ownWrites = 0;
			const budgetEndsAt = sentAt + leaseWaitBudgetMs(this.#heartbeatMs);
			const poolMax =
				typeof this.#client.options.max === "number" && this.#client.options.max >= 1
					? Math.floor(this.#client.options.max)
					: 2;
			const concurrency = Math.max(1, poolMax - 1);
			const queue = [...left];
			// How often each row has been attempted in this beat: a row is attempted twice at most, a short
			// first attempt and one with its share of what is left (see the comment above).
			const attempts = new Map<LeaseClaim, number>();
			// A row's lock bound now: its share of what is left of the budget (leaseWaitBoundMs), capped at
			// the floor on its FIRST attempt while other rows are still queued, so every contended row is
			// attempted early in the beat. A lone row, and any row's second attempt, gets the whole share.
			const boundFor = (claim: LeaseClaim): number => {
				const share = leaseWaitBoundMs(budgetEndsAt - performance.now(), queue.length + 1, concurrency);
				return (attempts.get(claim) ?? 0) > 1 || queue.length === 0 ? share : Math.min(share, LEASE_WAIT_FLOOR_MS);
			};
			// Answers whether the row spent its whole bound without an answer, so another attempt in this
			// beat may still find its lock clear.
			const waitFor = async (claim: LeaseClaim): Promise<boolean> => {
				// It got its turn this beat, whatever the wait answers: it is no longer starved.
				claim.waitStarved = 0;
				attempts.set(claim, (attempts.get(claim) ?? 0) + 1);
				// One deadline for the whole attempt, from the bound its first wait took: a row whose own
				// write it waited for in the client gets only the rest of that bound on the server, so an
				// attempt cannot spend its bound twice and delay the rows behind it by two bounds. A wait
				// that spent 419 ms of its 500 ms on the write and then took a fresh 500 ms on the server
				// reached the next row at 923 ms, after that row's lock had cleared and closed again at
				// 764 ms; with one deadline it reached it at 504 ms, inside that window.
				let endsAt = Number.POSITIVE_INFINITY;
				const boundMs = (): number => {
					// The first call of an attempt has no deadline yet, so it takes the whole bound.
					const left = Math.max(1, Math.floor(endsAt - performance.now()));
					const ms = Math.min(boundFor(claim), left);
					endsAt = performance.now() + ms;
					return ms;
				};
				try {
					if (claim.writes.size > 0) {
						ownWrites++;
						boundMs();
						while (claim.writes.size > 0) {
							// Left to a second attempt or to the next beat, as a wait on the server that
							// timed out would be.
							if (!(await settledBefore([...claim.writes], endsAt))) return true;
						}
					}
					// No write of the claim is in flight, and none starts until this renewal answers or its
					// gate ends (LeaseClaim.renewingUntil).
					const renewal = this.#waitForLeaseRow(lease, claim, boundMs);
					claim.renewing = renewal.then(
						() => undefined,
						() => undefined,
					);
					claim.renewingUntil = budgetEndsAt + LEASE_GATE_GRACE_MS;
					try {
						if (await renewal) {
							claim.validUntil = Math.max(claim.validUntil, validUntil);
							waited++;
						}
					} finally {
						claim.renewing = undefined;
						claim.renewingUntil = undefined;
					}
				} catch (err) {
					// A lease step's log: its codes, never the driver's text (see storeErrorFields).
					logger.debug("SqlSessionStorage lease heartbeat could not wait for a row another writer held", {
						sessionId: claim.sessionId,
						...storeErrorFields(err),
					});
					// A wait that spent its bound (a lock timeout) may find the lock clear in a second
					// attempt; one that failed sooner is left to the next beat.
					return performance.now() >= endsAt;
				}
				return false;
			};
			const worker = async (): Promise<void> => {
				for (let claim = queue.shift(); claim !== undefined; claim = queue.shift()) {
					// A new attempt starts only while the beat's budget is left; one in flight finishes under its
					// own bound. A row not reached is left to the next beat.
					if (performance.now() >= budgetEndsAt) {
						// Left for want of budget: it rises toward the front of the next beat's order. A row
						// that already had an attempt in this beat had its turn, so it is not starved.
						if (!attempts.has(claim)) {
							claim.waitStarved++;
							unreached++;
						}
						continue;
					}
					if (claim.state !== "held") continue;
					// A row that spent a first, short attempt goes to the back of the queue for one more with
					// its share of what is left, behind the rows that have had no attempt yet.
					if ((await waitFor(claim)) && (attempts.get(claim) ?? 0) < 2 && performance.now() < budgetEndsAt) {
						queue.push(claim);
					}
				}
			};
			await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
			if (left.length > 0) {
				logger.debug("SqlSessionStorage lease heartbeat met rows another transaction held", {
					left: left.length,
					renewed: waited,
					unreached,
					ownWrites,
					held: alive.size,
				});
			}
			if (performance.now() >= this.#leaseSweepAt && !this.#leaseSweeping) {
				this.#leaseSweepAt = performance.now() + LEASE_SWEEP_INTERVAL_MS;
				this.#leaseSweeping = true;
				void this.sweepExpiredLeases()
					.then(
						deleted => {
							if (deleted?.length)
								logger.debug("SqlSessionStorage deleted expired leases", { count: deleted.length });
						},
						err => logger.debug("SqlSessionStorage could not sweep expired leases", storeErrorFields(err)),
					)
					.finally(() => {
						this.#leaseSweeping = false;
					});
			}
		} catch (err) {
			// Nothing is marked lost here: a beat that did not answer proves nothing about who holds the rows.
			logger.debug("SqlSessionStorage lease heartbeat failed", {
				...storeErrorFields(err),
				claimsLeftHeld: live.length,
			});
		} finally {
			this.#beating = false;
		}
	}

	/**
	 * Refresh the lease row of one claim of this store that a beat's first pass left behind,
	 * waiting for the row's lock only while the row is at least
	 * {@link leaseSkipGraceMs} old (the statement's own `WHERE`, so a row
	 * another beat already refreshed is left alone), in one round trip: the
	 * opening, the lock bound, the update and `COMMIT` in one message, whatever
	 * the session id (see {@link pgLeaseIdLiteral}). The lock bound is
	 * `boundMs()` ({@link leaseWaitBoundMs}), taken inside {@link #postgres}
	 * after it reserves its connection: a wait queued behind the pool's other
	 * work counts that queue against its bound. Answers whether the row was
	 * refreshed. One row to a transaction: a wait that times out throws, and
	 * commits nothing of another row; at the deployed pool width, where one
	 * wait runs at a time, it delays the rows behind it in the beat's queue by
	 * its bound at most.
	 */
	async #waitForLeaseRow(lease: LeaseQueries, claim: LeaseClaim, boundMs: () => number): Promise<boolean> {
		const { sessionId, holder } = claim;
		// Any valid bound answers the same here; the real one is taken after reserve by the thunk below.
		if (!lease.heartbeatWaitingText?.([holder], [sessionId], 1)) {
			throw new StoreError("the lease heartbeat has no literal for a held session id");
		}
		const answers = await this.#postgres<readonly SqlSessionStorageResult[]>(
			"heartbeat",
			"write",
			undefined,
			() => lease.heartbeatWaitingText?.([holder], [sessionId], boundMs()) ?? [],
		);
		return ((answers[1] ?? []) as unknown as unknown[]).length > 0;
	}

	/**
	 * Delete, each by its key, the lease rows whose heartbeat is {@link LEASE_SWEEP_AGE_MS} or more old on the
	 * database clock, when this store wins the database's sweep: it takes the marker row
	 * {@link LEASE_SWEEP_MARKER} for itself only while that row's heartbeat is over
	 * {@link LEASE_SWEEP_INTERVAL_MS} old, in the transaction that deletes, so at most one sweep an interval
	 * runs across every store of the database. Each row is locked `FOR UPDATE SKIP LOCKED`, so a row another
	 * transaction holds (a heartbeat in flight) is left, and is deleted only when it is still that old on the
	 * locked row. On MySQL and MariaDB the rows that old are read first without a lock, then locked by their
	 * key, so the sweep locks no other row; a heartbeat committed between the read and the lock keeps its row.
	 * MariaDB before 10.6 has no `SKIP LOCKED`: there the marker is taken in a transaction of its own, and
	 * each row then in one of its own, locked `FOR UPDATE NOWAIT` (a refused lock leaves the row, and ends
	 * only that transaction, as a refused `NOWAIT` read ends the whole transaction there) and deleted when it
	 * is still that old. On MySQL and MariaDB the marker transaction retries deadlock-victim rollbacks and
	 * MariaDB snapshot conflicts, up to {@link WRITE_ATTEMPTS} attempts. Each attempt uses a new transaction
	 * and read view. From MySQL 8 and MariaDB 10.6 that transaction also deletes the rows with `SKIP LOCKED`.
	 * If all attempts abort with such conflicts, the sweep rejects with the last error unchanged. Each aborted
	 * attempt rolls back its marker and deletes. Before MariaDB 10.6 the later candidate read and per-row
	 * transactions do not retry. A conflict there answers `undefined` and keeps the committed marker and any
	 * earlier deletes. Otherwise the sweep answers the session ids it deleted, or `undefined` when another
	 * store swept within the interval or sweeps now, or the store claims nothing. The heartbeat runs it once
	 * an interval, the first an interval after the store opened.
	 */
	async sweepExpiredLeases(): Promise<string[] | undefined> {
		const lease = this.#q.lease;
		if (!lease || this.#gate !== "row") return undefined;
		await this.awaitOpening();
		const values = {
			sid: LEASE_SWEEP_MARKER,
			marker: LEASE_SWEEP_MARKER,
			holder: this.#markerHolder,
			store: this.#store,
			host: os.hostname(),
			pid: process.pid,
		};
		let retryingSweepTransaction = false;
		try {
			if (this.#adapter === "postgres") {
				const { sweep } = lease;
				if (!sweep) return undefined;
				return await this.#postgres("leaseSweep", "write", async transaction => {
					await transaction.unsafe(`SET LOCAL lock_timeout = ${LEASE_SWEEP_LOCK_BOUND_MS}`);
					if (((await run(transaction, lease.sweepMarker, values)) as unknown[]).length === 0) return undefined;
					return sessionIds(await run(transaction, sweep, values));
				});
			}
			const { sweepCandidates, sweepLock, sweepRowLock, sweepDelete } = lease;
			if (!sweepCandidates || !sweepLock || !sweepRowLock || !sweepDelete) return undefined;
			const skipsLocked = mysqlSkipsLocked(this.#mysqlVersion);
			let swept: string[] | undefined;
			retryingSweepTransaction = true;
			await this.#transaction("leaseSweep", async transaction => {
				swept = undefined;
				const [marker] = (await run(transaction, lease.sweepMarker, values)) as SweepMarkerRow[];
				if (marker && rowWhole(marker.due, "lease.due") !== 1) return;
				await run(transaction, marker ? lease.take : lease.insert, values);
				if (!skipsLocked) {
					swept = [];
					return;
				}
				const deleted: string[] = [];
				const candidates = sessionIds(await run(transaction, sweepCandidates, values));
				for (const sessionId of candidates) {
					const one = listValues("sid", [sessionId]);
					if (((await run(transaction, sweepLock, one)) as unknown[]).length === 0) continue;
					await run(transaction, sweepDelete, one);
					deleted.push(sessionId);
				}
				swept = deleted;
			});
			retryingSweepTransaction = false;
			if (swept === undefined || skipsLocked) return swept;
			const deleted: string[] = [];
			for (const sessionId of sessionIds(await run(this.#client, sweepCandidates, values))) {
				const one = listValues("sid", [sessionId]);
				try {
					let gone = false;
					await this.#client.transaction(async transaction => {
						gone = ((await run(transaction, sweepRowLock, one)) as unknown[]).length > 0;
						if (gone) await run(transaction, sweepDelete, one);
					});
					if (gone) deleted.push(sessionId);
				} catch (err) {
					// Another transaction holds the row (a heartbeat in flight): it is left.
					if (!isLockTimeoutError(err)) throw err;
				}
			}
			return deleted;
		} catch (err) {
			// Once the marker transaction exhausts its conflict retries, the sweep rejects with the last error.
			// Before MariaDB 10.6 the later per-row stage runs outside that retry boundary.
			if (retryingSweepTransaction && isRetryableConflict(err)) throw err;
			// Marker lock or insert conflicts, and conflicts in that later stage, answer `undefined` as documented.
			if (isLockTimeoutError(err) || isPrimaryKeyViolation(err) || isRetryableConflict(err)) return undefined;
			throw err;
		}
	}

	/**
	 * The lease's locking read `which`, once: on MySQL and MariaDB its `NOWAIT`
	 * form, whose refusal the caller answers by throwing the whole transaction
	 * away (see {@link retryLockRefusals}); on PostgreSQL the fence's read,
	 * whose wait the transaction's `lock_timeout` bounds (PostgreSQL claims in
	 * one statement, and takes no `lock`).
	 */
	#lockingRead(
		executor: SqlSessionStorageTransaction,
		which: "lock" | "held" | "foreign",
		values: StatementValues,
	): Promise<SqlSessionStorageResult> {
		const lease = this.#q.lease;
		if (!lease) throw new StoreError("a locking read of a lease without a lease table");
		if (this.#adapter === "mysql") return run(executor, this.#mysqlForms(lease)[which], values);
		if (which === "lock") throw new StoreError("PostgreSQL claims in one statement, with no lease lock");
		return run(executor, lease[which], values);
	}

	/** This MySQL-family server's lease locks; start-up refused a claiming store on a server that has none. */
	#mysqlForms(lease: LeaseQueries): NonNullable<LeaseQueries["nowait"]>[MysqlLockForm] {
		if (!this.#mysqlLocks || !lease.nowait) {
			throw new StoreError("a MySQL lease lock before start-up found how the server bounds one");
		}
		return lease.nowait[this.#mysqlLocks];
	}

	/** The holder of `sessionId`'s lease. */
	#probeLease(sessionId: string): Promise<LeaseProbeRow[]> {
		const lease = this.#q.lease;
		if (!lease) return Promise.resolve([]);
		return this.#readOne("claimHolder", lease.probe, { sid: sessionId }) as Promise<LeaseProbeRow[]>;
	}

	/**
	 * The holder of `sessionId`'s lease, read by `deadline` (a `performance.now()` time), the wait for a connection
	 * included: `undefined` when the wait ended before the store had one, which goes back to the pool when it comes,
	 * nothing sent on it. The server ends a read that runs past the deadline, a wait for a lock on the lease table
	 * included, and it rejects. Its bound is what is left once the connection is the store's: on PostgreSQL
	 * `statement_timeout` in the read's own transaction; on MySQL and MariaDB the session's bound
	 * ({@link LeaseQueries.probeLimit}) on a connection the read holds alone, set back to the server's default before
	 * the connection goes back to the pool, and the connection closed when that fails. A MySQL client without
	 * `reserve()` reads in one `transaction()`, and sets the bound back inside it.
	 */
	async #probeLeaseWithin(sessionId: string, deadline: number): Promise<LeaseProbeRow[] | undefined> {
		const lease = this.#q.lease;
		if (!lease) return [];
		const values = { sid: sessionId };
		if (this.#adapter === "postgres") {
			try {
				return (await this.#postgres(
					"claimHolder",
					"read",
					async transaction => {
						const left = deadline - performance.now();
						if (left <= 0) throw new LeaseWaitOver();
						await run(transaction, PG_LOCAL_STATEMENT_TIMEOUT, { ms: String(Math.ceil(left)) });
						return run(transaction, lease.probe, values);
					},
					undefined,
					undefined,
					deadline,
				)) as LeaseProbeRow[];
			} catch (err) {
				if (err instanceof LeaseWaitOver) return undefined;
				throw err;
			}
		}
		const limit = this.#mysqlLocks ? lease.probeLimit?.[this.#mysqlLocks] : undefined;
		if (!limit) {
			throw new StoreError("a MySQL lease lookup before start-up found how the server bounds one");
		}
		const reserving = this.#client.reserve?.();
		if (reserving) {
			const connection = await beforeDeadline(reserving, deadline, late => late.release());
			if (connection === PAST_DEADLINE) return undefined;
			// Whether the connection's bound is the server's default, so the connection may go back to the pool.
			let settled = true;
			try {
				const left = deadline - performance.now();
				if (left <= 0) return undefined;
				settled = false;
				await run(connection, limit.set, { limit: limit.value(Math.ceil(left)) });
				try {
					return (await run(connection, lease.probe, values)) as LeaseProbeRow[];
				} finally {
					await connection.unsafe(limit.reset);
					settled = true;
				}
			} finally {
				if (settled) await connection.release();
				else await Promise.resolve(connection.close()).catch(() => undefined);
			}
		}
		let rows: LeaseProbeRow[] | undefined;
		const opened = Promise.withResolvers<void>();
		const transaction = this.#client.transaction(async executor => {
			opened.resolve();
			const left = deadline - performance.now();
			if (left <= 0) return;
			await run(executor, limit.set, { limit: limit.value(Math.ceil(left)) });
			try {
				rows = (await run(executor, lease.probe, values)) as LeaseProbeRow[];
			} finally {
				await executor.unsafe(limit.reset);
			}
		});
		transaction.catch((err: unknown) => opened.reject(err));
		if ((await beforeDeadline(opened.promise, deadline, () => undefined)) === PAST_DEADLINE) return undefined;
		await transaction;
		return rows;
	}

	/**
	 * The lease each of `files` is written under, once each: this store's
	 * claim on the path, by the key it was claimed under (a relative key is
	 * its own path, not the absolute one it resolves to), else the session the
	 * path belongs to by its name (see {@link sessionLeaseId}), which this
	 * store may hold no claim on. A path with neither (no session's file or
	 * artifact) is under no lease.
	 */
	#fencesOf(files: readonly string[]): LeaseFence[] {
		const fences: LeaseFence[] = [];
		for (const file of files) {
			const claim = this.#leasedPaths.get(file);
			const sessionId = claim?.sessionId ?? sessionLeaseId(file);
			if (sessionId === undefined || fences.some(fence => fence.sessionId === sessionId)) continue;
			fences.push({ claim: claim ?? this.#leases.get(sessionId), sessionId, file });
		}
		return fences;
	}

	/**
	 * The order a write of `path` lands its blobs in ({@link SqlBlobTier.land}): the session whose lease fences the
	 * path, as {@link #fencesOf} finds it, else the path itself. A session's image writes wait for that session's
	 * earlier images only, never for another session's.
	 */
	blobOrder(path: string): string {
		return this.#leasedPaths.get(path)?.sessionId ?? sessionLeaseId(path) ?? path;
	}

	/**
	 * Before a write's transaction: wait for each claim's statement, refusing
	 * a claim another holder has; then, while a claim is lapsed (its last
	 * answered heartbeat too old to prove it), wait for the next one to be
	 * answered, at most one expiry. A longer wait would hold the write for an
	 * outage; past it the write runs, and the lease row it checks decides.
	 */
	async #awaitClaims(fences: readonly LeaseFence[]): Promise<void> {
		for (const { claim, file } of fences) {
			if (!claim) continue;
			if (!(await this.#ensureClaimed(claim))) throw new SessionLeaseLostError(file, claim.sessionId);
			if (this.#gate !== "row") continue;
			const until = performance.now() + this.#expiryMs;
			while (claim.state === "held" && performance.now() > claim.validUntil && performance.now() < until) {
				await Bun.sleep(LAPSE_POLL_MS);
			}
			if (claim.state === "lost") throw new SessionLeaseLostError(file, claim.sessionId);
		}
	}

	/**
	 * Run `work` in a write transaction behind the database fence, the first
	 * statements of the transaction: refuse the write unless this store's
	 * lease row of each claim is still there, and, for a session this store
	 * holds no claim on, unless no other holder's lease of it is fresh. A held
	 * fence share-locks the lease row until the write ends, so a takeover waits
	 * and sees what the write committed. For a session this store does not
	 * hold, PostgreSQL's fence takes the shared advisory lock instead, and
	 * MySQL's fence locks the row or its gap.
	 * A fence waits at most {@link LEASE_FENCE_LOCK_BOUND_MS} for another
	 * transaction's lock. A PostgreSQL lock timeout leaves ownership
	 * unconfirmed, so it aborts the write and preserves the claim for a
	 * later check. MySQL and MariaDB retry a refused lock read in a new
	 * transaction within that bound. MariaDB with `innodb_rollback_on_timeout`
	 * ON may already have rolled the transaction back (see {@link retryLockRefusals}).
	 * A SQLite claim has no lease row. `BEGIN IMMEDIATE` excludes other writers
	 * and the OS lock excludes other claimants. The write runs as one of its
	 * claims' own writes ({@link #asOwnWrite}).
	 */
	async #fencedTransaction(
		operation: PgOperation,
		fences: readonly LeaseFence[],
		work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
	): Promise<void> {
		const lease = this.#q.lease;
		if (!lease || this.#gate !== "row" || fences.length === 0) return this.#transaction(operation, work);
		return this.#asOwnWrite(fences, () => this.#fencedAttempts(operation, lease, fences, work));
	}

	/** The attempts of {@link #fencedTransaction}'s write, each a transaction of its own, until one ends it. */
	async #fencedAttempts(
		operation: PgOperation,
		lease: LeaseQueries,
		fences: readonly LeaseFence[],
		work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
	): Promise<void> {
		const deadline = performance.now() + LEASE_FENCE_LOCK_BOUND_MS;
		for (;;) {
			try {
				await this.#transaction(operation, async transaction => {
					await this.#runFences(transaction, lease, fences, deadline);
					await work(transaction);
				});
				return;
			} catch (err) {
				if (!(err instanceof FenceLockRefused)) throw err;
				await Bun.sleep(NOWAIT_RETRY_MS);
			}
		}
	}

	/**
	 * Run `write`, a write fenced under `fences`, as an own write of each
	 * claim among them ({@link LeaseClaim.writes}) from before it asks for a
	 * connection until it ends, so a beat that meets the claim's row held
	 * waits for it in the client, on no connection. A renewal the beat has
	 * sent for one of those rows ({@link LeaseClaim.renewing}) goes first, as
	 * it would on the server, where this write's fence would wait behind the
	 * renewal's row lock: the write asks for no connection until that
	 * renewal answered, or until its bound ran out
	 * ({@link LeaseClaim.renewingUntil}). Past that bound the write goes to
	 * the server, where its fence waits under its own bound behind whatever
	 * the renewal still holds there, so a renewal whose answer never comes (a
	 * connection that stopped answering) holds no write of the session, and
	 * no `drain()`, for ever.
	 */
	async #asOwnWrite<T>(fences: readonly LeaseFence[], write: () => Promise<T>): Promise<T> {
		const claims = fences.flatMap(fence => (fence.claim ? [fence.claim] : []));
		for (;;) {
			// A renewal that answered can leave another of this write's claims renewing.
			const gated = claims.filter(claim => claim.renewing !== undefined);
			if (gated.length === 0) break;
			const endsAt = Math.max(...gated.map(claim => claim.renewingUntil ?? 0));
			const gates = gated.map(claim => claim.renewing ?? Promise.resolve());
			if (!(await settledBefore(gates, endsAt))) break;
		}
		const running = write();
		const settled = running.then(
			() => undefined,
			() => undefined,
		);
		for (const claim of claims) claim.writes.add(settled);
		void settled.then(() => {
			for (const claim of claims) claim.writes.delete(settled);
		});
		return running;
	}

	/**
	 * The fence statements of {@link #fencedTransaction}. On PostgreSQL they alone
	 * run under the fence's lock bound: `SET LOCAL lock_timeout` sets it before
	 * them and sets it back `TO DEFAULT` after them, the value the opening gave
	 * the transaction (the login's, the database's or the server's), so the
	 * write that follows waits as that default says. On MySQL and MariaDB a
	 * refused read before `deadline` throws {@link FenceLockRefused}, so the
	 * caller runs the whole transaction again; one at or past it refuses the write.
	 */
	async #runFences(
		transaction: SqlSessionStorageTransaction,
		lease: LeaseQueries,
		fences: readonly LeaseFence[],
		deadline: number,
	): Promise<void> {
		const postgres = this.#adapter === "postgres";
		if (postgres) await transaction.unsafe(`SET LOCAL lock_timeout = ${LEASE_FENCE_LOCK_BOUND_MS}`);
		for (const fence of fences) {
			const { claim, sessionId } = fence;
			const values = { sid: sessionId, holder: claim?.holder ?? this.#markerHolder, store: this.#store };
			try {
				if (claim) {
					if ((await this.#lockingRead(transaction, "held", values)).length > 0) continue;
				} else {
					if (lease.fenceLock) await run(transaction, lease.fenceLock, values);
					if ((await this.#lockingRead(transaction, "foreign", values)).length === 0) continue;
				}
			} catch (err) {
				if (!isLockTimeoutError(err)) throw err;
				// Nothing more runs in this transaction: MariaDB may have rolled it back already.
				if (!postgres && performance.now() < deadline) throw new FenceLockRefused(err);
				logger.debug("SqlSessionStorage fence waited past its lock bound", { sessionId });
				if (postgres) throw storeUnavailable("PostgreSQL session lease check timed out", leaseFenceCause(err));
			}
			this.#loseFence(fence);
			throw new SessionLeaseLostError(fence.file, fence.sessionId);
		}
		if (postgres) await transaction.unsafe("SET LOCAL lock_timeout TO DEFAULT");
	}

	/** A fence refused a write: its claim, if this store holds one, is lost. The caller throws SessionLeaseLostError. */
	#loseFence({ claim }: LeaseFence): void {
		if (claim) this.#markLost(claim);
	}

	/**
	 * Run an append's or a batch of appends' write ({@link #appendAttempts})
	 * as its claim's own write ({@link #asOwnWrite}). MySQL and MariaDB run it
	 * as {@link #fencedTransaction}, which tracks it itself.
	 */
	async #appendTransaction(
		operation: "append" | "appendBatch",
		fences: readonly LeaseFence[],
		work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
	): Promise<void> {
		if (this.#adapter !== "postgres") return this.#fencedTransaction(operation, fences, work);
		return this.#asOwnWrite(fences, () => this.#appendAttempts(operation, fences, work));
	}

	/**
	 * Run an append's or a batch of appends' `work` behind the fence of its
	 * path, `fences` ({@link #fencesOf} of that one path, so at most one), as
	 * {@link #fencedTransaction} runs a write. On PostgreSQL the transaction
	 * takes three round trips: the first is one simple query
	 * ({@link #postgres}'s `after`) of the opening, the read-only read and,
	 * for a store that claims sessions, the fence under its lock bound (`SET
	 * LOCAL lock_timeout = 2000`, the fence statements with the session id and
	 * the holder written in, see {@link LeaseQueries.fenceText}, then `SET
	 * LOCAL lock_timeout TO DEFAULT`, so the append waits for the session
	 * row's lock as the login's default says); `work` sends the second, the
	 * append statement ({@link DialectQueries.pgAppend}) and `COMMIT` is the
	 * third round trip. A PostgreSQL fence timeout aborts the write while
	 * keeping any claim. A noncanonical session id uses
	 * {@link #fencedTransaction} with bound values.
	 */
	async #appendAttempts(
		operation: "append" | "appendBatch",
		fences: readonly LeaseFence[],
		work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
	): Promise<void> {
		const lease = this.#q.lease;
		if (this.#adapter !== "postgres") return this.#fencedTransaction(operation, fences, work);
		const fence = lease && this.#gate === "row" ? fences[0] : undefined;
		let after: string[] = [];
		if (lease && fence) {
			const text = lease.fenceText?.(
				fence.claim !== undefined,
				fence.sessionId,
				fence.claim?.holder ?? this.#markerHolder,
				this.#store,
			);
			if (!text) return this.#fencedTransaction(operation, fences, work);
			after = [
				`SET LOCAL lock_timeout = ${LEASE_FENCE_LOCK_BOUND_MS}`,
				...text,
				"SET LOCAL lock_timeout TO DEFAULT",
			];
		}
		return this.#retryConflicts(async () => {
			try {
				await this.#postgres(
					operation,
					"write",
					async (transaction, answers) => {
						if (fence) {
							// The fence's last statement, before the bound goes back: a held row, or another holder's.
							const found = (answers.at(-2) ?? []).length > 0;
							if (fence.claim ? !found : found) {
								this.#loseFence(fence);
								throw new SessionLeaseLostError(fence.file, fence.sessionId);
							}
						}
						await work(transaction);
					},
					after,
				);
			} catch (err) {
				// In the first round trip only the fence waits for a lock. Whether the lock timeout answered the first
				// round trip is the last attempt's: a transaction the server ended for idleness ran again from its opening.
				const inFirstRoundTrip = typeof err === "object" && err !== null && this.#firstRoundTripErrors.has(err);
				if (!fence || !inFirstRoundTrip || !isLockTimeoutError(err)) throw err;
				logger.debug("SqlSessionStorage fence waited past its lock bound", { sessionId: fence.sessionId });
				throw storeUnavailable("PostgreSQL session lease check timed out", leaseFenceCause(err));
			}
		});
	}

	/**
	 * After a move: the claim that holds `src` now covers `dst`, each by its
	 * key as the move names it. A path its claim no longer holds (released,
	 * its claim's last release settling) leaves the claim instead, and `dst`
	 * is left under no claim of this store's.
	 */
	#moveLease(src: string, dst: string): void {
		const claim = this.#leasedPaths.get(src);
		if (!claim) return;
		this.#leasedPaths.delete(src);
		this.#pathUnclaimed?.(src);
		const count = claim.paths.get(src);
		if (count === undefined) return;
		const header = claim.headers.get(src);
		claim.paths.delete(src);
		claim.headers.delete(src);
		claim.paths.set(dst, (claim.paths.get(dst) ?? 0) + count);
		if (header !== undefined) claim.headers.set(dst, header);
		this.#leasedPaths.set(dst, claim);
	}

	/**
	 * Make whichever of the store's tables are missing, and the lease
	 * table's holder index with a lease table this start-up makes; returns
	 * whether it made that index, and whether the store keeps the id table
	 * (see {@link #ids}). On PostgreSQL one look at which tables exist goes
	 * first, outside any lock, with one read of what this login may make of
	 * the id table ({@link #pgIdStatements}): when all of them exist, nothing
	 * more runs, so a store starting on made tables never queues on the
	 * database-wide start-up lock (see {@link #setup}), where a busy database
	 * makes every turn slow. Else one start-up transaction takes that lock,
	 * looks again under it (another store may have made them meanwhile), and
	 * makes what is still missing in one round trip, then the id table and its
	 * index in statements of their own behind a savepoint, so a refusal of
	 * those for want of a privilege leaves the store without the id table and
	 * the other tables made. The index goes with the lease table only when
	 * this transaction makes that table, so this login owns it; on a lease
	 * table that was there, init looks for the index first. The session
	 * table's index on `path COLLATE "C"`, `<table>_cpath`, goes with the
	 * session table, and the parts table's, `<table>_ppath`, with the parts
	 * table, as the reference table's index goes with it: on a table that was
	 * there, an index build would hold every writer of the table for its
	 * length, so a store without `<table>_cpath` loads every row at a directory
	 * load and says so at start-up (see {@link #checkTables}), and one without
	 * `<table>_ppath` scans the parts for a directory delete's staged parts, as
	 * before (see {@link DialectQueries.deleteStagedUnder}). The
	 * look (init's,
	 * `look`) also reads the connection's read-only default, and refuses to
	 * start on one the session keeps, as a write would (see
	 * {@link #postgres}), though it makes nothing. The spend table goes in
	 * that one round trip too, where this login may make a table in the
	 * schema; a login that may not leaves the store without summaries (see
	 * {@link #spend}). On MySQL one look at which tables exist goes first
	 * too ({@link MYSQL_TABLES_PRESENT}), as on PostgreSQL by name alone, since
	 * MySQL refuses `CREATE TABLE IF NOT EXISTS` to a login without `CREATE`
	 * even for a table that exists: no table that is there is sent one, so a
	 * login another login made the tables for opens the store with
	 * `createTable` on. Each missing table is then made on its own, with `IF
	 * NOT EXISTS`, so a store that makes it at the same moment does no harm;
	 * on SQLite, which asks no privilege, every table is, as before. The
	 * spend table goes next, where it is missing, and the id table and its
	 * index last, whose statement runs whether or not the table is there: a
	 * refusal of the spend table or the id table for want of a privilege
	 * (MySQL errors 1044, 1142, 1227; SQLite `SQLITE_READONLY`, `SQLITE_AUTH`)
	 * leaves the store without it, unless the table is there (with its index,
	 * for the id table): the table check decides whether the store uses the
	 * spend table. A login that may not make one of the other tables is
	 * refused, with a {@link StoreError} that names the table and what to do
	 * and holds the client's error as its cause: on MySQL by the error of
	 * that table's statement ({@link #makeTable}), on PostgreSQL by that of
	 * the round trip, once {@link #postgres} has tried it on new connections,
	 * and only where this login has no `CREATE` on the schema. Both read the
	 * error's code ({@link isDdlRefusal}), never its text.
	 */
	async #createTables(look: TablesPresentRow | undefined): Promise<{ indexMade: boolean; ids: boolean }> {
		const lease = this.#q.lease;
		const ids = this.#q.ids;
		const idTable = `${this.#table}_ids`;
		if (this.#adapter !== "postgres") {
			// MySQL looks first: a table that is there is sent no CREATE TABLE, which MySQL refuses a login without
			// CREATE even with IF NOT EXISTS. SQLite asks no privilege, and sends each one as before.
			const there = this.#adapter === "mysql" ? await this.#mysqlTablesPresent() : undefined;
			const make = async (present: boolean | undefined, table: string, statement: string): Promise<void> => {
				if (!present) await this.#makeTable(table, statement);
			};
			await make(there?.session, this.#table, this.#q.createTable);
			await make(there?.parts, `${this.#table}_parts`, this.#q.createPartsTable);
			await make(there?.blobs, `${this.#table}_blobs`, this.#q.createBlobsTable);
			await make(there?.refs, `${this.#table}_refs`, this.#q.createRefsTable);
			if (this.#q.createRefsIndex) await this.#setup(this.#q.createRefsIndex);
			if (lease) await make(there?.lease, this.#leaseTable, lease.createTable);
			if (!there?.spend) {
				try {
					await this.#setup(this.#q.spend.createTable);
				} catch (err) {
					if (!isPrivilegeRefusal(err)) throw err;
					logger.debug("SqlSessionStorage could not make the spend table", {
						table: `${this.#table}_spend`,
						reason: toError(err).message,
					});
				}
			}
			try {
				await this.#setup(ids.createTable);
				if (ids.createIndex) await this.#setup(ids.createIndex);
				return { indexMade: false, ids: true };
			} catch (err) {
				if (!isPrivilegeRefusal(err)) throw err;
				const indexes = ids.sidIndexes;
				const kept =
					indexes !== undefined &&
					(await this.#hasTable(idTable)) &&
					(await this.#readOne("open", indexes, { table: idTable })).length > 0;
				if (!kept)
					logger.debug("SqlSessionStorage keeps no id table", { table: idTable, why: toError(err).message });
				return { indexMade: false, ids: kept };
			}
		}
		if (look?.read_only_setting === "on" && look.read_only_reset_val === "on")
			throw new StoreError(READ_ONLY_REFUSAL, "read-only-default");
		const { statements: idStatements, canCreate } = await this.#pgIdStatements(look);
		// A missing spend table is made where this login may make one; elsewhere the store keeps no summaries.
		const spendToMake = look?.spend !== true && canCreate;
		// Every table there and nothing of the id or spend table to make, or nothing this login may make: no start-up lock.
		if (
			look?.session &&
			look.parts &&
			look.lease &&
			look.blobs &&
			look.refs &&
			!idStatements?.length &&
			!spendToMake
		) {
			return { indexMade: false, ids: idStatements !== undefined };
		}
		let indexMade = false;
		let idsMade = idStatements !== undefined;
		// The last attempt's refused batch and the tables it set out to make (see the catch below).
		let refusedBatch: { error: unknown; tables: string[] } | undefined;
		await this.#postgres("open", "start-up", async transaction => {
			// Each attempt decides afresh: a transaction the server ended for idleness runs again (see #postgres).
			indexMade = false;
			idsMade = idStatements !== undefined;
			const [now] = (await run(transaction, PG_TABLES_PRESENT, this.#tableNames())) as TablesPresentRow[];
			const missing: string[] = [];
			// The path index goes with the table, so the login that makes the table owns both.
			if (!now?.session) {
				missing.push(this.#q.createTable);
				if (this.#q.createPathIndex) missing.push(this.#q.createPathIndex);
			}
			if (!now?.parts) {
				missing.push(this.#q.createPartsTable);
				if (this.#q.createPartsPathIndex) missing.push(this.#q.createPartsPathIndex);
			}
			if (!now?.blobs) missing.push(this.#q.createBlobsTable);
			// The index goes with the table, so the login that makes the table owns both.
			if (!now?.refs) {
				missing.push(this.#q.createRefsTable);
				if (this.#q.createRefsIndex) missing.push(this.#q.createRefsIndex);
			}
			if (lease && !now?.lease) {
				missing.push(lease.createTable);
				if (lease.createIndex) {
					missing.push(lease.createIndex);
					indexMade = true;
				}
			}
			if (canCreate && !now?.spend) missing.push(this.#q.spend.createTable);
			if (missing.length > 0) {
				try {
					await transaction.unsafe(missing.join("; "));
				} catch (err) {
					const tables: Array<readonly [boolean | undefined, string]> = [
						[now?.session, this.#table],
						[now?.parts, `${this.#table}_parts`],
						[now?.blobs, `${this.#table}_blobs`],
						[now?.refs, `${this.#table}_refs`],
						[!lease || now?.lease, this.#leaseTable],
					];
					refusedBatch = { error: err, tables: tables.filter(([there]) => !there).map(([, table]) => table) };
					throw err;
				}
			}
			if (!idStatements?.length) return;
			// A refusal caught here, inside the transaction, leaves its connection to it (see #postgres).
			await transaction.unsafe("SAVEPOINT omp_session_ids");
			try {
				for (const idStatement of idStatements) await transaction.unsafe(idStatement);
				await transaction.unsafe("RELEASE SAVEPOINT omp_session_ids");
			} catch (err) {
				if (!isPrivilegeRefusal(err)) throw err;
				await transaction.unsafe("ROLLBACK TO SAVEPOINT omp_session_ids");
				logger.debug("SqlSessionStorage keeps no id table", { table: idTable, why: toError(err).message });
				idsMade = false;
			}
		}).catch((err: unknown) => {
			// A login without CREATE on the schema, refused at the batch on every connection #postgres tried: the
			// refusal names what it could not make and what to do. A login with CREATE there that is refused
			// anyway (a tablespace it may not use) keeps the codes alone, as no remedy here would be true.
			const batch = refusedBatch;
			if (canCreate || batch === undefined || batch.error !== err || !isDdlRefusal(err)) throw err;
			throw new StoreError(
				`the store's login may not create ${nameList("table", batch.tables)} in schema ` +
					`${quoteIdentifier(this.#schema ?? PG_SCHEMA)}. Grant it CREATE on that schema, or apply the schema ` +
					`in ${SCHEMA_DOCS} yourself and open the store with createTable: false (${CREATE_TABLE_OFF}).`,
				undefined,
				{ cause: err },
			);
		});
		return { indexMade, ids: idsMade };
	}

	/**
	 * Run `statement`, the start-up `CREATE TABLE IF NOT EXISTS` of `table`, on MySQL or SQLite (see
	 * {@link #setup}). A MySQL or MariaDB login refused it for want of the privilege ({@link isDdlRefusal}) is
	 * refused naming the table and what to do, and the client's error, held, is the cause, so its codes reach a
	 * start-up refusal. MySQL asks for `CREATE` even when the table exists. The look before it
	 * ({@link #mysqlTablesPresent}) sends no table that is there here, so at the refusal the table is one the
	 * look could not see (a table the login may not read, which `information_schema` hides from it), one another
	 * login made after that look, or none: a statement that reads no row ({@link #probeTable}) says which, and so
	 * which remedy comes first. A table the login may not read is no refusal here: the store needs the row grants on
	 * each of its tables, which neither `CREATE` nor the schema gives, so start-up goes on, and the grants check that
	 * follows the tables ({@link #checkGrants}) names it with every grant it lacks, beside any other table that lacks
	 * one. A probe that fails otherwise leaves the wording for a table that is not there, whose remedies hold in
	 * both other cases.
	 */
	async #makeTable(table: string, statement: string): Promise<void> {
		try {
			await this.#setup(statement);
		} catch (err) {
			if (this.#adapter !== "mysql" || !isDdlRefusal(err)) throw err;
			const seen = await this.#probeTable(table).catch(() => "absent" as const);
			if (seen === "unreadable") return;
			const database = "on the database the connection string names";
			throw new StoreError(
				seen === "there"
					? `table ${table} exists, but the store's login may not create it, and MySQL asks ` +
							`for that privilege even when the table exists. Open the store with createTable: false ` +
							`(${CREATE_TABLE_OFF}) to use the tables as they are, or grant the login CREATE ${database}.`
					: `the store's login may not create table ${table}. Grant it CREATE ${database}, ` +
							`or apply the schema in ${SCHEMA_DOCS} yourself and open the store with createTable: false ` +
							`(${CREATE_TABLE_OFF}).`,
				undefined,
				{ cause: err },
			);
		}
	}

	/**
	 * MySQL, `createTable` on: which of the store's tables are there ({@link MYSQL_TABLES_PRESENT}), read once
	 * before any is made (see {@link #createTables}). `information_schema` lists only the tables the login has a
	 * right on, so a table it may not read reads as missing here; {@link #makeTable} tells that case apart when the
	 * table's `CREATE` is refused.
	 */
	async #mysqlTablesPresent(): Promise<Record<(typeof STORE_TABLES)[number], boolean>> {
		const [row] = (await this.#readOne("open", MYSQL_TABLES_PRESENT, this.#tableNames())) as Array<
			Record<string, number | bigint | string>
		>;
		return Object.fromEntries(
			STORE_TABLES.map(name => [name, row?.[name] !== undefined && rowWhole(row[name], "tablesPresent") === 1]),
		) as Record<(typeof STORE_TABLES)[number], boolean>;
	}

	/**
	 * MySQL and MariaDB: what the server says of `table`, one the store needs, which `information_schema` showed this
	 * login none of, by a statement that reads no row (`SELECT 1 FROM <table> WHERE false`): `there` when it runs,
	 * `absent` when it is refused with error 1146 (no such table), and `unreadable` when it is refused with error 1142
	 * (the login may not read the table). `information_schema` lists only the tables a login has a right on, so a
	 * table another login made and granted this one nothing on reads as missing there. The server checks the right
	 * before it looks for the table, so a login with no right on the database gets 1142 for a table that is not there
	 * too (measured on MySQL 8.4 and MariaDB 11.8): `unreadable` says the login may not read the table, not that it is
	 * there. Any other error is thrown as the client gave it, held.
	 */
	async #probeTable(table: string): Promise<"there" | "absent" | "unreadable"> {
		try {
			await this.#client.unsafe(`SELECT 1 FROM ${this.#relation(table)} WHERE false`);
			return "there";
		} catch (err) {
			const errno = err instanceof Error && "errno" in err ? err.errno : undefined;
			if (errno === 1146) return "absent";
			if (errno === 1142) return "unreadable";
			throw err;
		}
	}

	/**
	 * MySQL and MariaDB: refuse to start unless the store's login holds each row privilege the store uses
	 * ({@link ROW_PRIVILEGES}) on each table it needs: the session, parts, blob and reference tables, the lease table
	 * for a store that claims, and the id table where the store keeps it ({@link #ids}). Runs once the tables are found
	 * or made, and before anything reads their columns. `information_schema` lists a table, and its columns, to a
	 * login with any one right on it, so the look cannot tell a login that may only insert into a table from one that
	 * may use it, and it hides a table the login has no right on: each privilege is proved on each table by a statement
	 * of its own that changes, locks and returns no row ({@link mysqlPrivilegeProbe}), one round trip each, in
	 * autocommit. Every probe runs before the refusal, which names each table with every privilege it lacks
	 * ({@link #grantsRefusal}), so granting what it names is the one remedy. A probe refused otherwise than for want of
	 * the privilege ({@link isGrantRefusal}) is thrown as the client gave it, held. The spend and kept tables are
	 * optional and prove their own grants ({@link #spendTableProblems}, {@link #openKeptTable}): a login that lacks
	 * one there runs without them.
	 */
	async #checkGrants(): Promise<void> {
		if (this.#adapter !== "mysql") return;
		// Each table with the columns its insert probe names: all of them, but for the session table only those every
		// version of it has, since start-up adds the others (each nullable) after this check.
		const tables: Array<[string, readonly string[]]> = [
			[this.#table, ["path", "content", "mtime_ms"]],
			[`${this.#table}_parts`, Object.keys(PG_DECLARED_COLUMNS.parts)],
			[`${this.#table}_blobs`, Object.keys(PG_DECLARED_COLUMNS.blobs)],
			[`${this.#table}_refs`, Object.keys(PG_DECLARED_COLUMNS.refs)],
		];
		if (this.#gate === "row" && this.#q.lease) {
			tables.push([this.#leaseTable, Object.keys(PG_DECLARED_COLUMNS.lease)]);
		}
		if (this.#ids) tables.push([`${this.#table}_ids`, Object.keys(PG_DECLARED_COLUMNS.ids)]);
		const lacking = new Map<string, RowPrivilege[]>();
		let refused: unknown;
		for (const [table, columns] of tables) {
			for (const privilege of ROW_PRIVILEGES) {
				try {
					await this.#client.unsafe(mysqlPrivilegeProbe(this.#relation(table), columns, privilege));
				} catch (err) {
					if (!isGrantRefusal(err)) throw err;
					refused ??= err;
					lacking.set(table, [...(lacking.get(table) ?? []), privilege]);
				}
			}
		}
		if (lacking.size === 0) return;
		// The server shows a login nothing of a table it holds no privilege on, and refuses its probe of one that is
		// missing with 1142 too (see #probeTable): of the tables that lack all four, those the look does not list may be
		// missing. The look runs here only, on the refusal's path.
		const unseen = [...lacking]
			.filter(([, privileges]) => privileges.length === ROW_PRIVILEGES.length)
			.map(([table]) => table);
		let hidden: string[] = [];
		if (unseen.length > 0) {
			const present = await this.#mysqlTablesPresent().catch(() => undefined);
			const names = this.#tableNames();
			const listed = new Set(STORE_TABLES.filter(role => present?.[role]).map(role => String(names[role])));
			hidden = unseen.filter(table => !listed.has(this.#relation(table)));
		}
		throw this.#grantsRefusal(lacking, refused, hidden);
	}

	/**
	 * The refusal of a MySQL or MariaDB start-up whose login lacks row privileges the store uses on its tables:
	 * `lacking` gives each such table the privileges it lacks there, in the order the store met them, and tables that
	 * lack the same ones are named together, so the refusal is one remedy. `hidden` are tables the login sees nothing
	 * of, which may also be missing: MySQL and MariaDB refuse a grant of row privileges alone on a missing table (error
	 * 1146) and take one with `CREATE`, with which the store makes the table at start-up, so the refusal says that too.
	 * It holds the client's error, `cause` (the first refusal of one), so its codes reach a start-up refusal.
	 */
	#grantsRefusal(
		lacking: ReadonlyMap<string, readonly RowPrivilege[]>,
		cause: unknown,
		hidden: readonly string[] = [],
	): StoreError {
		const tablesLacking = new Map<string, string[]>();
		for (const [table, privileges] of lacking) {
			const named = andList(privileges);
			tablesLacking.set(named, [...(tablesLacking.get(named) ?? []), table]);
		}
		const grants = [...tablesLacking].map(([privileges, tables]) => `${privileges} on ${nameList("table", tables)}`);
		const one = hidden.length === 1 ? "it" : "one";
		const missing =
			hidden.length === 0
				? ""
				: ` This login sees nothing of ${nameList("table", hidden)}, which may also be missing: if the server ` +
					`refuses a grant on ${one} for want of the table (error 1146), grant CREATE on it as well, and the ` +
					`store makes it at start-up with createTable on, or apply the schema in ${SCHEMA_DOCS}.`;
		return new StoreError(
			`the store's login lacks privileges the store uses on its tables ` +
				`(${andList(ROW_PRIVILEGES)} on each). Grant it ${grants.join("; ")}.${missing}`,
			undefined,
			{ cause },
		);
	}

	/**
	 * The refusal of a start-up whose login may not add `columns`, which the session table lacks, for want of
	 * the privilege ({@link isDdlRefusal}): it names the table, the columns and what to do, and holds the
	 * client's error, `cause`, so its codes reach a start-up refusal. On PostgreSQL only the table's owner may
	 * alter it; on MySQL and MariaDB a login with `ALTER` on it may.
	 */
	#alterRefusal(columns: readonly string[], cause: unknown): StoreError {
		const them = columns.length === 1 ? "it" : "them";
		const named = nameList("column", columns);
		const lacks = `table ${this.#table} has no ${named}, which the store adds at start-up`;
		return new StoreError(
			this.#adapter === "postgres"
				? `${lacks}, and only the table's owner may add ${them}. Add ${them} as its owner, as the schema in ` +
						`${SCHEMA_DOCS} gives ${them}, or open the store as the table's owner.`
				: `${lacks}, and the store's login may not alter the table. Grant it ALTER on table ${this.#table}, or ` +
						`add ${them} yourself as the schema in ${SCHEMA_DOCS} gives ${them}.`,
			undefined,
			{ cause },
		);
	}

	/**
	 * PostgreSQL, `createTable` on: the statements that make what is missing
	 * of the id table and its index, read before the start-up transaction that
	 * runs them (see {@link #createTables}); `undefined` when this login may
	 * not make a missing one ({@link PG_ID_TABLE_RIGHTS}): no `CREATE` on the
	 * store's schema, or not the owner of an id table that has no index, which
	 * PostgreSQL asks of `CREATE INDEX` even with `IF NOT EXISTS`. Such a login
	 * is never sent the statement, and the store runs without the id table.
	 * The index on `path COLLATE "C"` ({@link IdQueries.createPathIndex}) goes
	 * only with a new id table: on one that was there, an index build would
	 * hold every writer of the table for its length, so a store without one
	 * takes the id rows of a directory delete by their keys. Also whether this
	 * login may make a table in the store's schema (`canCreate`), which a
	 * missing spend table needs.
	 */
	async #pgIdStatements(
		look: TablesPresentRow | undefined,
	): Promise<{ statements: string[] | undefined; canCreate: boolean }> {
		const ids = this.#q.ids;
		const name = `${this.#table}_ids`;
		const index = ids.createIndex === undefined ? [] : [ids.createIndex];
		const [rights] = (await this.#readOne("open", PG_ID_TABLE_RIGHTS, {
			schema: this.#schema ?? PG_SCHEMA,
			table: this.#relation(name),
		})) as IdTableRightsRow[];
		const canCreate = rights?.can_create === true;
		let reason: string;
		if (!(look?.ids ?? (await this.#hasTable(name)))) {
			if (canCreate) {
				return {
					statements: [
						ids.createTable,
						...index,
						...(ids.createPathIndex === undefined ? [] : [ids.createPathIndex]),
					],
					canCreate,
				};
			}
			reason = "this login may not create a table in the schema";
		} else if (rights?.indexed === true) {
			return { statements: [], canCreate };
		} else if (rights?.owns === true) {
			return { statements: index, canCreate };
		} else {
			reason = "the table has no index led by session_id, which only its owner may make";
		}
		logger.debug("SqlSessionStorage keeps no id table", { table: name, why: reason });
		return { statements: undefined, canCreate };
	}

	/**
	 * Find or make `<table>_kept` and set {@link #kept}: the table a delete
	 * records a kept blob in ({@link #keepOrphans}). The table is optional in
	 * every direction, so no part of this refuses a start-up, and a store that
	 * starts today still starts.
	 *
	 * The order matters, and is: read the columns; make the table where this
	 * store may ({@link #makeKeptTable}); read the columns again; check the
	 * shape of what is there, by catalog alone — the key, and on PostgreSQL
	 * the planted-object audit; and only then send a statement to it. Nothing
	 * this store writes reaches the table before the audit has accepted it,
	 * since the audit exists to stop another login's code running as this
	 * one: a statement-level trigger fires for a statement that changes no
	 * row, so a probe sent first would run it.
	 *
	 * A refusal at any step leaves the record off with a warning: a store
	 * that makes no tables (`createTable: false`) takes the table only where
	 * the database already has it, as it takes the id table; on PostgreSQL
	 * the statement runs only where the login may create in the schema
	 * ({@link PG_ID_TABLE_RIGHTS}, `can_create`), since a refusal there
	 * (42501) closes the connection it meets (see {@link #postgres}); another
	 * relation under the name leaves this unset instead of failing a delete's
	 * transaction later; and the privileges are proved by statements that
	 * change no row ({@link DialectQueries.keptProbes}), where the blob and
	 * reference tables' probes refuse the start-up. The whole of it is
	 * bounded by {@link KEPT_OPEN_BOUND_MS} as well as by each statement's own
	 * wait, so neither a lock on the table nor a reply that never comes keeps
	 * a store that is otherwise ready from running.
	 */
	async #openKeptTable(): Promise<void> {
		const name = `${this.#table}_kept`;
		this.#kept = false;
		const without = (reason: string, level: "debug" | "warn" = "warn"): void => {
			// A table that is simply not there is the documented optional case, and says so quietly; a table that is
			// there and cannot take the record is a deployment that meant to have one, so it is said out loud.
			const context = { table: name, reason };
			if (level === "warn") logger.warn("SqlSessionStorage records no blobs a delete keeps", context);
			else logger.debug("SqlSessionStorage records no blobs a delete keeps", context);
		};
		// MySQL and MariaDB alone reserve a connection for this. There the kept table's statements take a METADATA
		// lock, whose wait is `lock_wait_timeout` and not `innodb_lock_wait_timeout`, and the settings that bound
		// it are the connection's. That wait is long: the servers' own defaults are 31,536,000 s on MySQL (a year)
		// and 86,400 s on MariaDB (a day), and a deployment may configure anything. On a pooled connection a
		// blocked statement of this optional step held the pool for that whole wait, and every required check
		// queued behind it, so at a one-connection pool a start-up took the configured wait where the step's own
		// bound says 10 s. Reserved, the step's bound means what it says at any pool size: a step that does not
		// answer within it closes that connection, which ends the statement on the server and frees the slot, and
		// the tightened settings go with it. A step that answers gives the connection back with both settings as
		// they were before this open set them, so the pool's next caller gets it as the client left it, its
		// isolation level and every other session setting with it: closed there too, a client's one connection
		// came back new, at the server's defaults. One whose settings cannot be read, or set back within the
		// bound, is closed.
		// Measured at a one-connection pool with the table locked: a signed start-up takes 2.013 s on MySQL
		// 8.4.13 and 2.009 s on MariaDB 11.8.10, against 15.011 s and 15.008 s for the pooled shape under a 15 s
		// configured wait.
		//
		// PostgreSQL does not reserve: its statements go through the store's own read and transaction helpers, so
		// each keeps the `pg_catalog` search_path lock every statement of this store runs under, and its bounds
		// are `SET LOCAL` inside the probe's own transaction, which frees its connection in 2 s on its own.
		// SQLite has no pool: its start-up holds the database's one call queue whatever this does.
		const reserved =
			this.#adapter === "mysql"
				? await (this.#client.reserve?.() ?? Promise.resolve(undefined)).catch(() => undefined)
				: undefined;
		const waits = this.#q.keptProbeWaits.onOwn;
		// The `SET`s that put the reserved connection's waits back, read before this open changes them; undefined
		// leaves the connection to be closed.
		let restore: string[] | undefined;
		let answered = false;
		let dropped = false;
		const bound = Promise.withResolvers<"unanswered">();
		const timer = setTimeout(() => bound.resolve("unanswered"), KEPT_OPEN_BOUND_MS);
		const drop = async (): Promise<void> => {
			if (!reserved || dropped) return;
			dropped = true;
			// Set back within the same bound as the step, so a reply that never comes closes the connection too.
			const setBack = answered && restore ? runEach(reserved, restore) : Promise.resolve(false);
			if ((await Promise.race([setBack, bound.promise])) === true) {
				await Promise.resolve()
					.then(() => reserved.release())
					.catch(() => undefined);
				return;
			}
			// Closed otherwise: the next caller of a pooled connection must not inherit the tightened waits, and a
			// statement still waiting there ends with it.
			await Promise.resolve(reserved.close()).catch(() => undefined);
		};
		// The read of the waits and their `SET`s run within the bound too. A `SET` that fails records nothing, as a
		// failure of the step does, rather than refusing the start-up. Waits that cannot be read change nothing
		// else: the step runs as before, and the connection is closed at the end instead of given back.
		const open = async (): Promise<boolean> => {
			if (reserved) {
				restore = await sessionWaitsNow(reserved, waits);
				for (const { variable, seconds } of waits) {
					await reserved.unsafe(`SET SESSION ${variable} = ${seconds}`);
				}
			}
			return this.#keptTableUsable(name, reserved, without);
		};
		try {
			const opening = open().catch(err => {
				without(toError(err).message);
				return false;
			});
			const answer = await Promise.race([opening, bound.promise]);
			if (answer === "unanswered") {
				// Closed first, so the slot the orphaned statement holds is freed at this bound and not at the
				// server's lock wait; then that statement settles on a dead connection.
				await drop();
				void opening.catch(() => undefined);
				without(`it did not answer within ${KEPT_OPEN_BOUND_MS} ms`);
				return;
			}
			answered = true;
			this.#kept = answer;
		} finally {
			await drop();
			clearTimeout(timer);
		}
	}

	/**
	 * Whether `<table>_kept` is there, shaped as the store declares it, and
	 * writable by this login; see {@link #openKeptTable}. `reserved` is the
	 * connection of its own a MySQL open takes, and nothing elsewhere: a
	 * PostgreSQL open reads through the store's own helpers, which keep its
	 * search_path lock.
	 */
	async #keptTableUsable(
		name: string,
		reserved: SqlSessionStorageTransaction | undefined,
		without: (reason: string, level?: "debug" | "warn") => void,
	): Promise<boolean> {
		const columnsOf = async (): Promise<Set<string>> => {
			if (!reserved) return this.#columns(name);
			const rows = (await run(reserved, this.#q.columns, { table: this.#relation(name) })) as ColumnRow[];
			return new Set(rows.map(row => row.column_name.toLowerCase()));
		};
		let columns = await columnsOf();
		if (columns.size === 0 && this.#createTable && (await this.#mayCreateKept(name))) {
			if (reserved) await reserved.unsafe(this.#q.createKeptTable);
			else await this.#makeKeptTable();
			columns = await columnsOf();
		}
		if (columns.size === 0) {
			without("the database has no such table", "debug");
			return false;
		}
		if (!columns.has("sha256") || !columns.has("kept_ms")) {
			without("another relation holds the name");
			return false;
		}
		// The shape first, by catalog, before this store sends the table a write: the key the insert's
		// `ON CONFLICT`/`ON DUPLICATE KEY` names, so a table without it refuses the statement (PostgreSQL and
		// SQLite) or takes duplicate rows (MySQL and MariaDB).
		const keyQuery = this.#adapter === "postgres" ? PG_PRIMARY_KEY : this.#q.primaryKey;
		if (keyQuery) {
			const table = this.#adapter === "postgres" ? this.#relation(name) : name;
			const rows = (
				reserved ? await run(reserved, keyQuery, { table }) : await this.#readOne("open", keyQuery, { table })
			) as Array<{ name: unknown }>;
			const keyProblem = primaryKeyProblem(
				rows.map(row => String(row.name).toLowerCase()),
				["sha256"],
			);
			if (keyProblem) {
				without(`it has ${keyProblem}`);
				return false;
			}
		}
		// PostgreSQL only: the same audit the other tables get at start-up ({@link #checkTables}), answered by
		// recording nothing rather than by refusing the start-up, since this table is optional. A login that owns
		// none of the tables is exactly the deployment this audit exists for, and another login can make
		// `<table>_kept` and grant the store its rights; a trigger of theirs would then run as this login, a
		// statement-level one on the very first write sent, so no probe goes until this has passed. MySQL and
		// MariaDB are not exposed, since a trigger there runs as its definer.
		if (this.#adapter === "postgres") {
			const relation = this.#relation(name);
			const { found, parents } = await this.#read("open", executor =>
				this.#pgTableShape(executor, relation, PG_DECLARED_COLUMNS.kept),
			);
			const problems = [...parents, ...found];
			if (problems.length > 0) {
				without(`it has ${problems.join(", ")}`);
				return false;
			}
		}
		// Then, and only then, the privileges: each by a statement of the real insert's shape, so it needs what
		// the insert needs, bounded where its engine can bound it.
		for (const { privilege, probe } of this.#q.keptProbes) {
			try {
				if (reserved) await run(reserved, probe, {});
				else {
					await this.#fencedTransaction("open", [], transaction =>
						this.#inKeptWaits(transaction, async () => {
							await run(transaction, probe, {});
						}),
					);
				}
			} catch (err) {
				without(`the store's login cannot ${privilege} on it (${toError(err).message})`);
				return false;
			}
		}
		return true;
	}

	/**
	 * Make the kept table where this open holds no connection of its own
	 * (PostgreSQL and SQLite). PostgreSQL carries the bounds as `SET LOCAL` in
	 * the start-up transaction that runs the DDL, so a client creating the
	 * same name cannot hold this start-up for as long as it likes; SQLite has
	 * no such knob.
	 */
	async #makeKeptTable(): Promise<void> {
		const waits = this.#q.keptProbeWaits.inTransaction;
		await this.#setup(waits.length > 0 ? [...waits, this.#q.createKeptTable].join("; ") : this.#q.createKeptTable);
	}

	/** Run `work` with the kept table's waits bound for the transaction it runs in ({@link DialectQueries.keptProbeWaits}). */
	async #inKeptWaits(transaction: SqlSessionStorageTransaction, work: () => Promise<void>): Promise<void> {
		for (const set of this.#q.keptProbeWaits.inTransaction) await transaction.unsafe(set);
		await work();
	}

	/** Whether this login may make `name`: on PostgreSQL `CREATE` on the store's schema; elsewhere the statement itself says. */
	async #mayCreateKept(name: string): Promise<boolean> {
		if (this.#adapter !== "postgres") return true;
		const [rights] = (await this.#readOne("open", PG_ID_TABLE_RIGHTS, {
			schema: this.#schema ?? PG_SCHEMA,
			table: this.#relation(name),
		})) as IdTableRightsRow[];
		return rights?.can_create === true;
	}

	/** Whether `name`, one of the store's tables, exists: it has columns. */
	async #hasTable(name: string): Promise<boolean> {
		return (await this.#columns(name)).size > 0;
	}

	/** The names {@link PG_TABLES_PRESENT} and {@link MYSQL_TABLES_PRESENT} look up: the session, parts, lease, blob, reference, id and spend tables (the session table without a lease table). */
	#tableNames(): StatementValues {
		return {
			session: this.#relation(this.#table),
			parts: this.#relation(`${this.#table}_parts`),
			lease: this.#relation(this.#q.lease ? this.#leaseTable : this.#table),
			blobs: this.#relation(`${this.#table}_blobs`),
			refs: this.#relation(`${this.#table}_refs`),
			ids: this.#relation(`${this.#table}_ids`),
			spend: this.#relation(`${this.#table}_spend`),
		};
	}

	/**
	 * For a MySQL-family store that claims sessions: run, once, each lock
	 * statement whose syntax only the server family the reported version
	 * names accepts, on the lease table and matching no row (MySQL 8's
	 * `FOR SHARE NOWAIT`; MariaDB's `LOCK IN SHARE MODE NOWAIT` and
	 * `SET STATEMENT`), and refuse to start, naming the version and the
	 * syntax, when the server rejects one as a syntax error (error 1064 on
	 * MySQL and MariaDB): a server reporting another family's version (a
	 * proxy, a fork) would otherwise fail every claim and fence. A lock
	 * refusal is no syntax error: the statement parsed. A refusal for want of
	 * a privilege (error 1142, or 1143 for a column) gives the grants refusal
	 * ({@link #grantsRefusal}) for the lease table, naming every privilege the
	 * store uses there: the grants check before it ({@link #checkGrants})
	 * found each one held, so no probe tells which one the server now
	 * refuses. Any other error is thrown as the client gave it, held, so the
	 * start-up refusal shows its codes.
	 */
	async #checkLockSyntax(): Promise<void> {
		const lease = this.#q.lease;
		if (this.#adapter !== "mysql" || this.#gate !== "row" || !lease) return;
		const forms = this.#mysqlForms(lease);
		const none = { sid: "", holder: "", store: "" };
		const checks: Array<{ syntax: string; check: () => Promise<unknown> }> =
			this.#mysqlLocks === "mariadb"
				? [
						{ syntax: "LOCK IN SHARE MODE NOWAIT", check: () => run(this.#client, forms.held, none) },
						{
							syntax: "SET STATEMENT innodb_lock_wait_timeout = <seconds> FOR",
							check: () =>
								this.#client.unsafe(
									`SET STATEMENT innodb_lock_wait_timeout = 1 FOR SELECT holder FROM ${this.#relation(this.#leaseTable)} WHERE false`,
								),
						},
					]
				: [{ syntax: "FOR SHARE NOWAIT", check: () => run(this.#client, forms.held, none) }];
		for (const { syntax, check } of checks) {
			try {
				await check();
			} catch (err) {
				if (isLockTimeoutError(err)) continue;
				if (isGrantRefusal(err)) throw this.#grantsRefusal(new Map([[this.#leaseTable, ROW_PRIVILEGES]]), err);
				if (!(err instanceof Error && "errno" in err && err.errno === 1064)) throw err;
				// The server's own words go in the cause, never in this message: moving driver text out of a
				// message must not delete it, or a person loses the one thing that says why.
				throw new StoreError(
					`the server reports version ${this.#mysqlVersion}, so claims would lock lease rows with ${syntax}, which it refuses. Is it the server family its version names? Open the store without claims, or point the DSN at MySQL 8.0 or later or MariaDB 10.3 or later.`,
					undefined,
					{ cause: toError(err) },
				);
			}
		}
	}

	/**
	 * Run one start-up statement of `init`. Stores that start at the same
	 * moment on a PostgreSQL database without the tables would race: two
	 * `CREATE TABLE IF NOT EXISTS` of one name both find no table, and one
	 * fails (SQLSTATE 23505, 42P07 or 42710). So there every start-up
	 * statement runs in its own start-up transaction of {@link #postgres},
	 * which takes one transaction-scoped advisory lock; they run
	 * one after another, and the lock ends with the transaction. Each
	 * statement keeps its own transaction, so a duplicate-column error still
	 * fails only its own ALTER. The tables themselves are made together, by
	 * {@link #createTables}. On MySQL and SQLite the statement runs straight
	 * on the client, outside any store transaction. On SQLite that skips the
	 * call queue, so the caller must already hold `#exclusive` (`init` does),
	 * or the statement can join another call's `BEGIN IMMEDIATE` on SQLite's
	 * one connection.
	 */
	async #setup(query: string): Promise<void> {
		if (this.#adapter !== "postgres") {
			await this.#client.unsafe(query);
			return;
		}
		await this.#postgres("open", "start-up", transaction => transaction.unsafe(query));
	}

	/**
	 * Run `work` in one PostgreSQL transaction on a connection of its own: the
	 * only way the store sends a statement on PostgreSQL, so no session
	 * setting that another client of a transaction-mode pool left on a server
	 * connection reaches one. Each attempt:
	 * 1. `reserve()` a connection. With `reserveBy` (a `performance.now()`
	 *    time), one the pool has not handed over by then throws
	 *    {@link LeaseWaitOver}, and goes back to the pool when it comes,
	 *    nothing sent on it.
	 * 2. The opening of `mode` ({@link #openings}) as one simple query: `BEGIN
	 *    ISOLATION LEVEL READ COMMITTED`, `READ ONLY` for a read and `READ
	 *    WRITE` otherwise, then `SET LOCAL` of every session setting the
	 *    store's statements depend on (see `sql-session-postgres-settings.ts`;
	 *    a store that claims sessions sets a write's
	 *    `idle_in_transaction_session_timeout` at the least of its lease-based
	 *    cap, the backend's positive default, and the setting's maximum),
	 *    then `SAVEPOINT omp_session_work`. These local settings end with the transaction, so
	 *    the store leaves nothing on the connection either.
	 *    Every later step runs in the savepoint: an error there aborts only
	 *    it, so the opening's settings hold until the `ROLLBACK` below.
	 * 3. For a write, the read of `setting` and `reset_val` of
	 *    `default_transaction_read_only` ({@link READ_ONLY_SETTINGS}). A pooled
	 *    connection can carry another client's session-level
	 *    `default_transaction_read_only = on` (a transaction-mode pooler hands
	 *    one backend to many clients, and a session `SET` stays on it);
	 *    PostgreSQL then refuses every write, even `CREATE TABLE IF NOT EXISTS`
	 *    on a table that exists (SQLSTATE 25006), but honours a transaction's
	 *    own `READ WRITE`, which the opening's `BEGIN ... READ WRITE` sets,
	 *    whatever that default is. The read gives three cases:
	 *    - A session value over a default that is off (`setting` on,
	 *      `reset_val` off): the store overrides it, and `work` runs.
	 *    - A read-only default that the backend session keeps (both on): the
	 *      store honours it. The database, the role, the server or the backend
	 *      connection's start parameters set it, so it is an operator's or a
	 *      provider's decision (a provider can make a database read-only when
	 *      its disk is nearly full). The transaction fails with
	 *      {@link READ_ONLY_REFUSAL} before `work` runs, with nothing written.
	 *    - A session that turned such a default off (`setting` off,
	 *      `reset_val` on): `work` runs, as it did before the store read this
	 *      setting.
	 *    A transaction-mode pooler applies a client's start parameters and its
	 *    `connect_query` to the backend with `SET`, so the store overrides them
	 *    like any session value. Any other answer, no row included, lets
	 *    `work` run. At start-up (see `#setup`) the start-up advisory lock
	 *    comes after the read, so an honoured default refuses before any
	 *    wait. The opening's `READ COMMITTED`, set in `BEGIN` before the read,
	 *    holds whatever `default_transaction_isolation` is: under
	 *    `repeatable read` a start-up transaction's snapshot would be taken
	 *    before its lock wait, and a backfill would then fail with SQLSTATE
	 *    40001.
	 * 4. `work`, on the reserved connection alone.
	 * 5. `COMMIT`, then `release()`. A `COMMIT` that answers `ROLLBACK` fails
	 *    with an error naming `operation`.
	 *
	 * With `after`, a write (an append, see {@link #appendTransaction}) sends
	 * step 2, step 3 as {@link PG_READ_ONLY_CHECK} and the statements of
	 * `after` in one simple query, its first round trip, and hands `work` the
	 * results of `after`, one per statement. The check fails on a default the
	 * store honours, before any statement of `after` runs: the transaction
	 * fails with {@link READ_ONLY_REFUSAL} as in step 3. An error in that
	 * query's answer is a failed opening only when it answered `BEGIN`
	 * itself; after `BEGIN` (from a `SET LOCAL` of the opening, the check or
	 * a statement of `after`) the transaction is ended and the error thrown,
	 * once. A connection that ended in that query (any `FATAL`, a `COMMIT`
	 * after its error that cannot run, or no answer at all) left nothing
	 * behind, since the query commits nothing: the store runs the attempt
	 * once more on a new connection, whose fence is read again. Which one it
	 * was, {@link pgFirstRoundTripEnd} tells.
	 *
	 * With `after` and no `work` (a one-shot: the lease heartbeat, see
	 * {@link #beat}), that same query also carries the `COMMIT`, so the whole
	 * transaction is one round trip and the answers of `after` are the
	 * result. Nothing of such a transaction waits for the client between two
	 * statements, so the server can never end it for idleness, and it holds
	 * no row lock while the process is busy elsewhere. The price is that a
	 * connection that ends in that query may already have committed: a
	 * one-shot is therefore never run again there, and its caller decides
	 * what an unknown outcome means. A one-shot's statements carry no bound
	 * value, as a simple query binds none.
	 *
	 * A failure:
	 * - Repairless: an error in answer to the opening (a pooler's own refusal
	 *   included; with `after`, one in answer to `BEGIN`), a connection that
	 *   ended before that answer (with `after`, see the next case), or
	 *   SQLSTATE 25006 (`read_only_sql_transaction`) or 42501
	 *   (`insufficient_privilege`) from a later statement: the connection
	 *   carries something no transaction sets back
	 *   (`cloudsql_session_read_only = locked`, a `SET SESSION
	 *   AUTHORIZATION`). The store sends no `ROLLBACK`, closes the
	 *   connection, so no caller gets it again, writes
	 *   {@link PG_REPAIR_WARNING}, and runs the attempt again on a new one, at
	 *   most {@link PG_REPAIR_RETRIES} times. The last attempt's error is
	 *   thrown, marked for {@link repairsSpent}.
	 * - With `after`, a connection that ended in the first round trip (any
	 *   `FATAL`, or no answer): the store closes it and runs the attempt once
	 *   more on a new one, which reads its fence again, so a lease that no
	 *   longer holds refuses it; a second connection that ends there is
	 *   closed and its error thrown. The read-only check's refusal is no
	 *   such end, though under `exit_on_error` it arrives as a `FATAL`: the
	 *   store closes the connection and throws {@link READ_ONLY_REFUSAL}, once.
	 * - SQLSTATE 25P03 at any later step, `COMMIT` included: the server ended
	 *   the transaction while it sat idle before its `COMMIT` (the client
	 *   stalled between two statements past `idle_in_transaction_session_timeout`),
	 *   so nothing of it committed. The store closes the connection and runs
	 *   the attempt once more on a new one, from its opening; a second 25P03 is
	 *   thrown.
	 * - The connection ended after the opening's answer, `COMMIT` included:
	 *   the store closes it and throws, and runs nothing again, since whether
	 *   `work` committed is unknown and an append is not idempotent.
	 * - With `after`, a server error after `BEGIN` in the first round trip:
	 *   the `COMMIT` that told so ended the transaction, so `release()`, and
	 *   the error thrown ({@link READ_ONLY_REFUSAL} for the check's).
	 * - Any other error, `work`'s own included: `ROLLBACK`, `release()`, and
	 *   the error thrown. When the `ROLLBACK` fails, the store closes the
	 *   connection and throws the first error.
	 * - A refused `reserve()` is thrown as the client's other errors are, held
	 *   ({@link heldErrorsClient}); nothing is closed or released.
	 * `work` must never wait for another transaction of this store: in a pool
	 * of one server connection it would wait for its own. A read reserves its
	 * connection from the read client ({@link SqlSessionStorageOptions.readClient}),
	 * every other transaction from `client`, so a read never queues behind a write.
	 */
	async #postgres<T>(
		operation: PgOperation,
		mode: "read" | "write" | "start-up",
		work:
			| ((transaction: SqlSessionStorageTransaction, answers: readonly SqlSessionStorageResult[]) => Promise<T>)
			| undefined,
		after?: readonly string[] | (() => readonly string[]),
		leaseRelease?: LeaseRelease,
		reserveBy?: number,
	): Promise<T> {
		const opening = mode === "read" ? this.#openings.read : this.#openings.write;
		// Whether the attempt ran again once already because its connection ended in the first round trip.
		let endedOnce = false;
		// Whether the attempt ran again once already because the server ended it for idleness (SQLSTATE 25P03).
		let idleOnce = false;
		for (let attempt = 1; ;) {
			if (leaseRelease?.cancelled) throw new LeaseReleaseStopped();
			const reserving = (mode === "read" ? this.#readClient : this.#client).reserve?.();
			if (!reserving) throw new StoreError(PG_NO_RESERVE);
			const handed =
				reserveBy === undefined
					? await reserving
					: await beforeDeadline(reserving, reserveBy, late => late.release());
			if (handed === PAST_DEADLINE) throw new LeaseWaitOver();
			const reserved = handed;
			if (leaseRelease) {
				if (leaseRelease.cancelled) {
					await reserved.release();
					throw new LeaseReleaseStopped();
				}
				leaseRelease.reservation = reserved;
			}
			// Hand the connection back to the pool; a lease release's stop no longer closes it from then on. A stop
			// that came first already started its close, which owns the connection: it goes back to no pool.
			const handBack = async (): Promise<void> => {
				if (leaseRelease) {
					leaseRelease.reservation = undefined;
					if (leaseRelease.cancelled) return;
				}
				await reserved.release();
			};
			// What a failure leaves of this attempt's transaction.
			let state: PgTransactionState = "unopened";
			let result: T;
			let committed: SqlSessionStorageResult;
			// The one-shot's own COMMIT, answered in its first and only round trip.
			let answeredCommit: SqlSessionStorageResult | undefined;
			try {
				let readOnly: ReadOnlySettingsRow | undefined;
				let answers: SqlSessionStorageResult[] = [];
				// A thunk for `after` runs now, after reserve: a statement whose bound is the time left to a
				// deadline (a heartbeat's wait) counts the connection-queue wait against that bound, not before it.
				const resolvedAfter = typeof after === "function" ? after() : after;
				if (resolvedAfter === undefined) {
					await reserved.unsafe(opening);
					state = "open";
					if (mode !== "read") [readOnly] = (await reserved.unsafe(READ_ONLY_SETTINGS)) as ReadOnlySettingsRow[];
				} else {
					// With no `work` the transaction is that one round trip, `COMMIT` included: nothing of it waits
					// for the client, so the server can never end it for idleness.
					const oneShot = work === undefined;
					const statements = oneShot ? [...resolvedAfter, "COMMIT"] : resolvedAfter;
					let first: SqlSessionStorageResult;
					try {
						first = await reserved.unsafe([opening, PG_READ_ONLY_CHECK, ...statements].join("; "));
					} catch (err) {
						state = await pgFirstRoundTripEnd(reserved, err);
						if (state === "refused" || (state === "over" && isPgReadOnlyRefusal(err))) {
							throw new StoreError(READ_ONLY_REFUSAL, "read-only-default");
						}
						if (typeof err === "object" && err !== null) this.#firstRoundTripErrors.add(err);
						throw err;
					}
					// A simple query of several statements answers one result each.
					const results = first as unknown as SqlSessionStorageResult[];
					answers = results.slice(results.length - statements.length, results.length - (oneShot ? 1 : 0));
					// A one-shot's transaction is over here, whatever its COMMIT answered.
					state = oneShot ? "over" : "open";
					if (oneShot) answeredCommit = results.at(-1);
				}
				if (work === undefined) {
					result = answers as unknown as T;
					if (!answeredCommit) {
						throw new StoreError(`the ${operation} transaction's COMMIT answered nothing`);
					}
					committed = answeredCommit;
				} else {
					if (readOnly?.setting === "on" && readOnly.reset_val === "on")
						throw new StoreError(READ_ONLY_REFUSAL, "read-only-default");
					if (mode === "start-up") await reserved.unsafe(`SELECT pg_advisory_xact_lock(${SETUP_LOCK_KEY})`);
					result = await work(reserved, answers);
					// A stopped lease release sends no COMMIT, even through a client whose close has not ended the
					// connection yet: its DELETE must not land after the release returned.
					if (leaseRelease?.cancelled) throw new LeaseReleaseStopped();
					committed = await reserved.unsafe("COMMIT");
				}
			} catch (err) {
				// A lease release its deadline stopped closed this connection itself (see LeaseRelease): no
				// connection was lost, and nothing is left to repair.
				if (leaseRelease?.cancelled) throw err;
				const sqlstate = pgSqlstate(err);
				// Any state: the first round trip's catch sets it from its COMMIT, which flow analysis does not follow.
				const left = state as PgTransactionState;
				// The server ended the transaction while it sat idle before its COMMIT, so nothing of it committed:
				// it runs once more, from its opening, on a new connection, wherever the answer arrived. A second such
				// end is thrown, before any other run-again could spend its own budget on it.
				if (sqlstate === "25P03") {
					await reserved.close();
					if (idleOnce) throw err;
					idleOnce = true;
					logger.warn("SqlSessionStorage runs a transaction again: the server ended it for idleness", {
						operation,
						sqlstate,
					});
					continue;
				}
				if (left === "ended") {
					await reserved.close();
					// A one-shot carried its own COMMIT in that query, so a connection that ended there may have
					// committed: the outcome is unknown and nothing runs again. An ordinary first round trip
					// commits nothing, so it does, once.
					if (endedOnce || work === undefined) throw err;
					endedOnce = true;
					logger.debug("SqlSessionStorage runs an append again: its connection ended in the first round trip", {
						operation,
						sqlstate: sqlstate ?? pgErrorCode(err),
					});
					continue;
				}
				if (left === "unopened" || sqlstate === "25006" || sqlstate === "42501") {
					await reserved.close();
					// One message, one shape per operation kind. A lease step is logged by its codes alone, and
					// every lease step routes through here; every other operation keeps the `sqlstate` and
					// `message` pair that two files assert it by.
					logger.warn(
						PG_REPAIR_WARNING,
						// A fenced write's opening carries the lease fence, so this warning is a lease step's
						// whatever the write is named by — but only where this store uses lease rows at all.
						// A store opened without claims has no fence in its `after`, and keeps its message: the codes
						// of the held client error (see {@link heldErrorsClient}), never the driver's text.
						PG_LEASE_OPERATIONS[operation] === true || (after !== undefined && this.#gate === "row")
							? { operation, ...storeErrorFields(err), attempt }
							: {
									operation,
									sqlstate: sqlstate ?? pgErrorCode(err),
									message: toError(err).message,
									attempt,
								},
					);
					if (attempt <= PG_REPAIR_RETRIES) {
						attempt++;
						continue;
					}
					if (typeof err === "object" && err !== null) this.#spentRepairs.add(err);
					throw err;
				}
				if (left === "over") {
					await handBack();
					throw err;
				}
				if (left === "refused" || pgErrorCode(err) === "ERR_POSTGRES_CONNECTION_CLOSED") {
					await reserved.close();
					throw err;
				}
				try {
					await reserved.unsafe("ROLLBACK");
				} catch {
					if (leaseRelease?.cancelled) throw err;
					await reserved.close();
					throw err;
				}
				await handBack();
				throw err;
			}
			await handBack();
			if (committed.command === "ROLLBACK") {
				throw new StoreError(`PostgreSQL rolled back the ${operation} transaction; its COMMIT answered ROLLBACK`);
			}
			return result;
		}
	}

	/**
	 * Whether `err` is the error {@link #postgres} threw after its last
	 * repairless attempt. Its operation then ran on {@link PG_REPAIR_RETRIES}
	 * + 1 connections and closed each, so no retry of the store runs it
	 * again: its blob write is not tried again, and the land of that write
	 * tries no other queued blob (see {@link SqlBlobTier}). The store's other
	 * retries, a deadlock victim's and a move's key collision's, never meet
	 * such an error: PostgreSQL answers no opening with a deadlock or a key
	 * collision, and 25006, 42501 and a closed connection are neither. Only
	 * `#postgres` marks an error, so on MySQL and SQLite no error is one. The
	 * mark is on the error object as `#postgres` threw it, and each layer
	 * between it and the tier rethrows that same object: {@link #retryConflicts}
	 * (a marked error is no conflict), {@link #transaction},
	 * {@link #fencedTransaction} (nor a fence refusal) and {@link insertBlob}.
	 * The tier reads the mark on the runner's own error, which its blob write
	 * rethrows as it is, and only then wraps that error, as the cause, in the
	 * blob's failure.
	 */
	repairsSpent(err: unknown): boolean {
		return typeof err === "object" && err !== null && this.#spentRepairs.has(err);
	}

	/**
	 * Run `task` alone on its SQLite database: every backend call of every
	 * store in this process on that database goes through one queue (see
	 * {@link sqliteQueue}). Other dialects run statements on pooled
	 * connections and need no queue.
	 */
	#exclusive<T>(task: () => Promise<T>): Promise<T> {
		const queue = this.#sqliteQueue;
		if (!queue) return task();
		const result = queue.tail.then(task);
		// The queue only orders tasks; each caller receives its own task's failure.
		queue.tail = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	/**
	 * Run `work` in one transaction. On SQLite it opens with `BEGIN IMMEDIATE`,
	 * taking the write lock up front, so a writer in another process makes it
	 * wait (busy timeout) or fail before anything ran. On PostgreSQL it is a
	 * write of {@link #postgres}. On PostgreSQL and MySQL a transaction the
	 * database aborts as a deadlock victim, or on MariaDB as a write conflict,
	 * runs again; each one recomputes everything under its own locks. A
	 * refused read-only default is no conflict and does not run again.
	 */
	#transaction(
		operation: PgOperation,
		work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
	): Promise<void> {
		if (this.#adapter === "postgres") return this.#retryConflicts(() => this.#postgres(operation, "write", work));
		if (this.#adapter === "mysql") return this.#retryConflicts(() => this.#client.transaction(work));
		return this.#sqliteTransaction("BEGIN IMMEDIATE", () => work(this.#client));
	}

	/**
	 * SQLite: `work` in one transaction that `begin` opens, on the store's queue ({@link #exclusive}), so no other
	 * call of this process on the database runs inside it, ending with `COMMIT`. `BEGIN IMMEDIATE` takes the write
	 * lock up front ({@link #transaction}); a deferred `BEGIN` takes none until its first statement reads, so a
	 * transaction of reads alone gives every statement of it the state its first one read, as one statement does.
	 */
	#sqliteTransaction<T>(begin: string, work: () => Promise<T>): Promise<T> {
		return this.#exclusive(async () => {
			await this.#client.unsafe(begin);
			try {
				const result = await work();
				await this.#client.unsafe("COMMIT");
				return result;
			} catch (err) {
				// A failed COMMIT (a reader in another process held the file past
				// the busy timeout) leaves the transaction open, so roll back here.
				// A failed ROLLBACK may mean either that the error already rolled
				// the transaction back (SQLITE_FULL, SQLITE_IOERR, ...), where
				// `err` is the whole story and the connection is clean, or that
				// the transaction is still open on it. Which one, the connection
				// says ({@link #sqliteTransactionOver}), never the failure's text:
				// a driver or a wrapper may put any words in a message, and
				// reading "no transaction is active" out of one that lies would
				// return a connection inside its transaction and report a write
				// that no database holds.
				try {
					await this.#client.unsafe("ROLLBACK");
				} catch (rollbackErr) {
					if (!(await this.#sqliteTransactionOver())) {
						throw await this.#sqliteRollbackFailure(err, rollbackErr);
					}
				}
				throw err;
			}
		});
	}

	/**
	 * Whether this SQLite connection has no transaction open, asked of the
	 * connection itself: SQLite refuses a `BEGIN` inside a transaction
	 * ("cannot start a transaction within a transaction") and takes no lock for
	 * one outside it, since a deferred `BEGIN` locks nothing until its first
	 * statement. So a `BEGIN` this connection accepts proves the transaction is
	 * over, whatever any error said; the probe's own transaction is rolled back
	 * at once. Anything else (the `BEGIN` refused, its `ROLLBACK` refused, a
	 * connection that cannot answer) counts as a transaction still open, the
	 * safe direction: the store then ends the connection rather than write on
	 * one it cannot read the state of.
	 */
	async #sqliteTransactionOver(): Promise<boolean> {
		try {
			await this.#client.unsafe("BEGIN");
		} catch {
			return false;
		}
		try {
			await this.#client.unsafe("ROLLBACK");
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * The error for a SQLite transaction whose ROLLBACK failed with its
	 * transaction still open (see {@link #transaction}), after the store has
	 * put the connection beyond further use. It carries `err` and `rollbackErr`
	 * in every case, and says which of three things happened to the connection.
	 *
	 * Bun's SQLite adapter gives a client one connection, which every store on
	 * that client shares and every later call runs on, so a connection left
	 * inside a transaction would run the next statements of this process in a
	 * transaction nothing commits, answer reads from bytes no database holds,
	 * and keep its `BEGIN IMMEDIATE` write lock against every other process
	 * until this one ends. Closing it rolls the transaction back and drops the
	 * lock, and every later call then fails with a closed connection, which
	 * says what happened; PostgreSQL closes the connection of a failed ROLLBACK
	 * the same way (see {@link #postgres}), as a MySQL read's snapshot does on
	 * a failed COMMIT (see {@link endReadSnapshot}).
	 *
	 * A private database ({@link isPrivateSqliteDatabase}: `:memory:` or a
	 * private temporary file) is this connection's alone, so no other process
	 * is waiting for its lock and the close has nothing to protect — while it
	 * would destroy the database itself, every session in it, which no file
	 * backs. There the store sends one more `ROLLBACK` first and keeps the
	 * connection when that ends the transaction.
	 *
	 * A close that fails or that the client has no `end()` for leaves the
	 * transaction open: the error then says so and carries the close's own
	 * failure as a third error, rather than replacing the two failures the
	 * caller needs.
	 *
	 * Its cause is a StoreError with the same message: storeErrorFields keeps the message of a StoreError only, and
	 * finds this one on the cause chain.
	 */
	async #sqliteRollbackFailure(err: unknown, rollbackErr: unknown): Promise<AggregateError> {
		if (this.#sqlitePrivate && (await this.#sqliteRollbackAgain())) {
			const kept = `${SQLITE_ROLLBACK_FAILED}; a second ROLLBACK ended the transaction on its private database, so its connection is kept`;
			return new AggregateError([err, rollbackErr], kept, { cause: new StoreError(kept) });
		}
		const closeErr = await this.#closeSqlite();
		if (closeErr === undefined) {
			const closed = `${SQLITE_ROLLBACK_FAILED}, so its connection is closed`;
			return new AggregateError([err, rollbackErr], closed, { cause: new StoreError(closed) });
		}
		logger.warn("SqlSessionStorage could not close its SQLite connection after a failed ROLLBACK", {
			rollback: toError(rollbackErr).message,
			message: toError(closeErr).message,
		});
		const open = `${SQLITE_ROLLBACK_FAILED}; its connection could not be closed and still holds the transaction`;
		return new AggregateError([err, rollbackErr, closeErr], open, { cause: new StoreError(open) });
	}

	/**
	 * Send one more `ROLLBACK` on a private SQLite database and report whether
	 * the transaction is over after it, which the connection says
	 * ({@link #sqliteTransactionOver}) rather than the statement's answer.
	 */
	async #sqliteRollbackAgain(): Promise<boolean> {
		try {
			await this.#client.unsafe("ROLLBACK");
		} catch (err) {
			logger.warn("SqlSessionStorage sent a private SQLite database a second ROLLBACK, and it failed too", {
				message: toError(err).message,
			});
			return false;
		}
		return this.#sqliteTransactionOver();
	}

	/**
	 * Close this store's SQLite connection: `undefined` when it is closed, and
	 * the failure that left it open otherwise — the client's `end()` rejecting,
	 * throwing where it is called, or missing altogether.
	 */
	async #closeSqlite(): Promise<unknown> {
		try {
			const end = this.#client.end;
			if (!end) {
				return new StoreError("the SQLite client has no end(), so its connection stays open");
			}
			await end.call(this.#client);
			return undefined;
		} catch (closeErr) {
			return closeErr;
		}
	}

	async #retryConflicts(write: () => Promise<unknown>): Promise<void> {
		for (let attempt = 1; ; attempt++) {
			try {
				await write();
				return;
			} catch (err) {
				if (attempt >= WRITE_ATTEMPTS || !isRetryableConflict(err)) throw err;
				await Bun.sleep(Math.random() * 20 * attempt);
			}
		}
	}

	/**
	 * Delete `path`'s parts inside a write transaction. On MySQL, a DELETE that
	 * matches nothing still takes a gap lock, and two transactions inserting
	 * into the gaps each other locked deadlock; so look first, without locking.
	 * Every writer of a path's parts first locks that path's session row. The
	 * look is a consistent read, and under REPEATABLE READ the transaction's
	 * first consistent read fixes its snapshot: a caller must lock the row of
	 * every path it will look at before the first look, or a part a peer
	 * commits in between is invisible to the look and is left orphaned.
	 */
	async #deleteParts(transaction: SqlSessionStorageTransaction, path: string): Promise<void> {
		if (this.#adapter === "mysql" && (await run(transaction, this.#q.hasParts, { path })).length === 0) return;
		await run(transaction, this.#q.deleteParts, { path });
	}

	/**
	 * Refuse to start against a schema an external migration has not brought up to date. On MySQL and MariaDB a
	 * table this login sees no column of is probed ({@link #probeTable}), since `information_schema` hides a table
	 * the login has no right on: one it may not read counts as there, not as missing, and the grants check that
	 * follows ({@link #checkGrants}) names it with the grants it lacks.
	 */
	async #assertSchema(): Promise<void> {
		const partsTable = `${this.#table}_parts`;
		const blobsTable = `${this.#table}_blobs`;
		const refsTable = `${this.#table}_refs`;
		const missing: string[] = [];
		// Whether `table` is there: it has columns, or on MySQL the probe finds it, or may not read it.
		const there = async (table: string, columns?: Set<string>): Promise<boolean> => {
			if ((columns ?? (await this.#columns(table))).size > 0) return true;
			if (this.#adapter !== "mysql") return false;
			return (await this.#probeTable(table)) !== "absent";
		};
		const sessionColumns = await this.#columns(this.#table);
		if (!(await there(this.#table, sessionColumns))) missing.push(`table ${this.#table}`);
		else if (sessionColumns.size > 0 && !sessionColumns.has("byte_len")) {
			missing.push(`column ${this.#table}.byte_len`);
		}
		if (!(await there(partsTable))) missing.push(`table ${partsTable}`);
		if (!(await there(blobsTable))) missing.push(`table ${blobsTable}`);
		if (!(await there(refsTable))) missing.push(`table ${refsTable}`);
		// Only a store that claims reads the lease table; one that does not, as before, needs none.
		if (this.#gate === "row" && !(await there(this.#leaseTable))) {
			missing.push(`table ${this.#leaseTable}`);
		}
		if (missing.length === 0) return;
		throw new StoreError(
			`createTable is false, but the database has no ${missing.join(" and no ")}. ` +
				`Apply the schema in ${SCHEMA_DOCS}, or let create() apply it.`,
		);
	}

	async #columns(table: string): Promise<Set<string>> {
		const rows = (await this.#read("open", executor =>
			run(executor, this.#q.columns, { table: this.#relation(table) }),
		)) as ColumnRow[];
		return new Set(rows.map(row => row.column_name.toLowerCase()));
	}

	/** `name` as the store's statements spell it: with its schema on PostgreSQL once start-up read it. */
	#relation(name: string): string {
		return this.#schema === undefined ? name : `${quoteIdentifier(this.#schema)}.${name}`;
	}

	/**
	 * {@link SessionStorageBackend.journalNs}: the tree ledger over this store's database. The namespace is the
	 * database (a SQLite file by its resolved path; a private SQLite database is its own) and the session table. The
	 * tree tables are made on first use when the store makes its tables.
	 */
	journalNs(): SqlTreeBackend {
		if (this.#tree) return this.#tree;
		const relation = (suffix: string) => this.#relation(`${this.#table}_${suffix}`);
		const tables: SqlTreeTables = {
			trees: relation("trees"),
			// Short suffixes: a table name of IDENT_RE's 57 characters plus its longest suffix ("_trees") stays within
			// PostgreSQL's 63-character identifier, which it would otherwise cut silently (two tables then collide).
			retained: relation("rtn"),
			retainedParts: relation("rtnp"),
			retainedRefs: relation("rtnr"),
			receipts: relation("rcpt"),
			captures: relation("capt"),
		};
		const ready = () => {
			this.#treeTables ??= this.#createTreeTables(tables).catch((error: unknown) => {
				this.#treeTables = undefined;
				throw error;
			});
			return this.#treeTables;
		};
		const options = this.#client.options;
		const database =
			this.#adapter === "sqlite"
				? (this.#sqliteFile ?? `private:${randomBytes(16).toString("hex")}`)
				: `${String(options.hostname ?? options.host ?? "")}:${String(options.port ?? "")}/${String(options.database ?? "")}`;
		this.#tree = {
			kind: "sql",
			adapter: this.#adapter,
			namespace: {
				kind: this.#adapter,
				database,
				...(this.#schema === undefined ? {} : { schema: this.#schema }),
				table: this.#table,
			},
			tables,
			read: async work => {
				await ready();
				return this.#exclusive(() => this.#read("tree.read", work));
			},
			write: async work => {
				await ready();
				await this.#transaction("tree.write", work);
			},
			reserveCapture: async path => {
				await ready();
				const token = randomBytes(16).toString("hex");
				const insert = statement(
					this.#adapter,
					`INSERT INTO ${tables.captures} (path, token, expires_ms) VALUES (@path, @token, ` +
						`${databaseNowMs(this.#adapter)} + ${Math.trunc(this.#expiryMs)})`,
				);
				await this.#transaction("tree.write", async transaction => {
					// The session row first: a delete, rename or rewrite that holds it commits before this
					// reservation, and its change then fails the source check that follows.
					await this.#lockSize(transaction, path);
					await run(transaction, insert, { path, token });
				});
				this.#beatCapture(tables.captures, path, token);
				return token;
			},
			releaseCapture: async token => {
				const held = this.#captureBeats.get(token);
				if (!held) return;
				clearInterval(held.timer);
				this.#captureBeats.delete(token);
				this.#captureLost.delete(token);
				const remove = statement(
					this.#adapter,
					`DELETE FROM ${tables.captures} WHERE path = @path AND token = @token`,
				);
				await this.#transaction("tree.write", async transaction => {
					await run(transaction, remove, { path: held.path, token });
				});
			},
			captureHeld: token => {
				if (this.#captureLost.has(token)) return false;
				const beat = this.#captureBeats.get(token);
				// A renewal that failed, and one that never ran, both leave the row to expire: this store holds the
				// reservation only while a renewal has succeeded within its expiry.
				return beat === undefined || Date.now() - beat.lastRenewMs < this.#expiryMs;
			},
			captureStillHolds: async (executor, path, token) => {
				// The session row first, as a reservation does: a delete or rewrite holding it commits before these
				// reads, so a retention written in this transaction never passes on a source that is already gone.
				const size = await this.#lockSize(executor, path);
				const live = statement(
					this.#adapter,
					`SELECT token FROM ${tables.captures} WHERE path = @path AND token = @token ` +
						`AND expires_ms > ${databaseNowMs(this.#adapter)}`,
				);
				const rows = await run(executor, live, { path, token });
				return { reservation: rows.length > 0, source: size !== null };
			},
		};
		return this.#tree;
	}

	/** Make the tree tables, unless the store makes no tables (then they are the operator's to provision). */
	async #createTreeTables(tables: SqlTreeTables): Promise<void> {
		if (!this.#createTable) return;
		await this.#exclusive(async () => {
			for (const query of treeTableStatements(this.#adapter, tables)) await this.#setup(query);
		});
	}

	/**
	 * Run a read: on PostgreSQL in a `READ ONLY` transaction of its own (see
	 * {@link #postgres}), as every other statement there; elsewhere straight
	 * on the client. Either way on the read client, never behind a write.
	 */
	async #read<T>(operation: PgOperation, work: (executor: SqlSessionStorageTransaction) => Promise<T>): Promise<T> {
		if (this.#adapter !== "postgres") return work(this.#readClient);
		return this.#postgres(operation, "read", work);
	}

	/** Run one read statement through {@link #read}, its values bound. */
	async #readOne(
		operation: PgOperation,
		query: Statement | string,
		values: StatementValues = {},
	): Promise<SqlSessionStorageResult> {
		const statement = typeof query === "string" ? { sql: query, params: [] } : query;
		return this.#read(operation, executor => run(executor, statement, values));
	}

	/**
	 * The lease table's holder index on PostgreSQL: whether one exists
	 * ({@link PG_HOLDER_INDEXES}), and what holds its name `<leaseTable>_holder`
	 * when that is not one of them.
	 */
	async #holderIndex(
		executor: SqlSessionStorageTransaction,
	): Promise<{ indexed: boolean; nameTakenBy: string | undefined }> {
		const table = this.#relation(this.#leaseTable);
		const indexes = new Set(
			((await run(executor, PG_HOLDER_INDEXES, { table })) as Array<{ oid: string }>).map(row => row.oid),
		);
		const [holder] = (await run(executor, PG_HOLDER_INDEX_NAME, {
			index: this.#relation(`${this.#leaseTable}_holder`),
		})) as HolderIndexNameRow[];
		const nameTakenBy =
			holder && !indexes.has(holder.oid)
				? `${PG_RELATION_KINDS[holder.kind] ?? `a relation of kind ${holder.kind}`}` +
					(holder.on_table ? ` on table ${holder.on_table}` : ` ${holder.name}`)
				: undefined;
		return { indexed: indexes.size > 0, nameTakenBy };
	}

	/**
	 * PostgreSQL: what one table's columns and objects say against the
	 * columns the store declares for it, as {@link #checkTables} reports them
	 * and {@link #openKeptTable} reads them for the kept table. `found` holds
	 * every problem of the table itself (an undeclared or mistyped column, a
	 * default, a generated or identity column, a trigger, a rule, row-level
	 * security, a relation that is no ordinary table, a constraint, an
	 * expression index, a child table, a foreign key referencing it);
	 * `parents` the ones about the table's place (a partition of, or
	 * inheriting from, another table), which read as the table's own problem.
	 * `columns` is empty for a relation that does not exist.
	 */
	async #pgTableShape(
		executor: SqlSessionStorageTransaction,
		relation: string,
		declared: Record<string, PgDeclaredType>,
	): Promise<{ columns: TableColumnRow[]; found: string[]; parents: string[] }> {
		const columns = (await run(executor, PG_TABLE_COLUMNS, { table: relation })) as TableColumnRow[];
		const found: string[] = [];
		const parents: string[] = [];
		if (columns.length === 0) return { columns, found, parents };
		for (const [column, type] of Object.entries(declared)) {
			const row = columns.find(candidate => candidate.name === column);
			if (!row) found.push(`no column ${column}`);
			else if (row.type_oid !== row[`${type}_oid` as const] || Number(row.type_mod) !== -1) {
				found.push(`column ${column} of type ${row.type}, not ${type}`);
			}
		}
		for (const row of columns) {
			if (!(row.name in declared)) found.push(`column ${row.name}, which the store does not declare`);
			if (row.has_default) found.push(`a default on column ${row.name}`);
			if (row.generated !== "") found.push(`column ${row.name} generated from an expression`);
			if (row.identity !== "") found.push(`identity column ${row.name}`);
		}
		for (const object of (await run(executor, PG_TABLE_OBJECTS, { table: relation })) as TableObjectRow[]) {
			// A parent is not on the table: say what the table is, as its own problem.
			if (object.kind === "partition of" || object.kind === "inherits from") {
				const is = object.kind === "partition of" ? "is a partition of" : "inherits from";
				parents.push(`table ${relation} ${is} ${object.name}`);
				continue;
			}
			found.push(
				{
					trigger: `trigger ${object.name}`,
					rule: `rule ${object.name}`,
					policy: `row-level security policy ${object.name}`,
					"row-level security": "row-level security enabled",
					"relation kind": `relation kind ${object.name}, not an ordinary table`,
					constraint: `constraint ${object.name}, not a primary key, unique or not-null constraint`,
					index: `index ${object.name} on an expression or with a predicate`,
					"index class": `index ${object.name} on an operator class outside pg_catalog`,
					"index collation": `index ${object.name}, which the store does not support (it takes PostgreSQL's own collations and ICU ones)`,
					inheritance: `table ${object.name} inheriting from it`,
					"referenced by": `a foreign key of table ${object.name} referencing it`,
				}[object.kind] ?? `${object.kind} ${object.name}`,
			);
		}
		return { columns, found, parents };
	}

	/**
	 * PostgreSQL: refuse to start on tables that would run code the store did
	 * not declare on its writes. A login that owned a table (before an
	 * external migration moved it to its owner) can give a column a type of its
	 * own whose assignment cast runs its function, or add a trigger, a rule, a
	 * row-level security policy, a CHECK constraint or an expression index, or
	 * make the table a partition of a table of its own whose partition key
	 * calls its function;
	 * PostgreSQL finds those through its catalogs, not through search_path, so
	 * the opening's `search_path` does not stop them. So every column must be the
	 * store's, of its declared built-in type, with no default, generation or
	 * identity, and no other column may exist: the store's inserts leave every
	 * other column to its default, which the store cannot vet cheaply, and the
	 * store reads none of them. The blob table must also have its `sha256`
	 * primary key and let this login insert: every transcript write waits for
	 * the blobs it names to land there. The id table, when the store keeps it
	 * ({@link #ids}), must have its `path` key, an index led by `session_id`
	 * and the privileges the id row rule and the id reads use; whether it has
	 * an index on `path COLLATE "C"` is read here too ({@link #idsPathIndexed}).
	 * Runs whatever `createTable` is; a table that does not exist is
	 * `#assertSchema`'s to report, or one this store never reads. It also reads
	 * whether the session table has an index on `path COLLATE "C"`
	 * ({@link PG_CPATH_INDEXES}), which sets {@link scopeReads}; without one the
	 * store says so here, once. The spend table, when there, is checked the
	 * same way, with the `path` key and the privileges its statements use; a
	 * problem with it refuses no start, it leaves the store without summaries
	 * ({@link #spend}), whose writes then never touch the table.
	 */
	async #checkTables(): Promise<void> {
		if (this.#adapter !== "postgres") {
			await this.#checkKeysAndGrants();
			return;
		}
		const tables: Array<[string, Record<string, PgDeclaredType>]> = [
			[this.#table, PG_DECLARED_COLUMNS.session],
			[`${this.#table}_parts`, PG_DECLARED_COLUMNS.parts],
			[`${this.#table}_blobs`, PG_DECLARED_COLUMNS.blobs],
			[`${this.#table}_refs`, PG_DECLARED_COLUMNS.refs],
		];
		if (this.#q.lease) tables.push([this.#leaseTable, PG_DECLARED_COLUMNS.lease]);
		if (this.#ids) tables.push([`${this.#table}_ids`, PG_DECLARED_COLUMNS.ids]);
		tables.push([`${this.#table}_spend`, PG_DECLARED_COLUMNS.spend]);
		const audit = await this.#read("open", async executor => {
			// Each attempt reads afresh and starts from nothing: a transaction the server ended for idleness runs
			// again (see #postgres), and what the ended attempt found must neither be counted twice nor outlive it.
			// So everything an attempt gathers is declared here, inside it, and answered by it: state held outside
			// would need a reset at the top, which the next thing gathered could forget.
			const problems: string[] = [];
			const spendProblems: string[] = [];
			let spendFound = false;
			let idsPathIndexed = false;
			const [cpath] = (await run(executor, PG_C_PATH_INDEXED, { table: this.#relation(this.#table) })) as Array<{
				indexed: boolean;
			}>;
			const pathIndexed = cpath?.indexed === true;
			for (const [name, declared] of tables) {
				const relation = this.#relation(name);
				const { columns, found, parents } = await this.#pgTableShape(executor, relation, declared);
				if (columns.length === 0) continue;
				const spendTable = declared === PG_DECLARED_COLUMNS.spend;
				if (spendTable) spendFound = true;
				// What is wrong with the spend table only turns summaries off.
				const sink = spendTable ? spendProblems : problems;
				sink.push(...parents);
				const needs =
					declared === PG_DECLARED_COLUMNS.blobs
						? BLOB_TABLE_NEEDS.blobs
						: declared === PG_DECLARED_COLUMNS.refs
							? BLOB_TABLE_NEEDS.refs
							: declared === PG_DECLARED_COLUMNS.ids
								? ID_TABLE_NEEDS
								: spendTable
									? SPEND_TABLE_NEEDS
									: undefined;
				if (needs) {
					const key = ((await run(executor, PG_PRIMARY_KEY, { table: relation })) as TableObjectRow[]).map(
						row => row.name,
					);
					const keyProblem = primaryKeyProblem(key, needs.key);
					if (keyProblem) found.push(keyProblem);
					for (const privilege of needs.privileges) {
						const [grant] = (await run(executor, PG_HAS_PRIVILEGE, { table: relation, privilege })) as Array<{
							can: unknown;
						}>;
						if (grant?.can !== true) found.push(`no ${privilege} privilege for the store's login`);
					}
				}
				// A delete reads a blob's references by sha256; without the index each read scans the table, under the delete's locks.
				if (declared === PG_DECLARED_COLUMNS.refs) {
					const indexes = (await run(executor, PG_RHASH_INDEXES, { table: relation })) as unknown[];
					if (indexes.length === 0) found.push("no index on column sha256");
				}
				// An id read finds its rows by session_id; without the index each read scans the table.
				if (declared === PG_DECLARED_COLUMNS.ids) {
					const indexes = (await run(executor, PG_SID_INDEXES, { table: relation })) as unknown[];
					if (indexes.length === 0) found.push("no index on column session_id");
					const [cpath] = (await run(executor, PG_C_PATH_INDEXED, { table: relation })) as Array<{
						indexed: boolean;
					}>;
					idsPathIndexed = cpath?.indexed === true;
				}
				// The lease entry by its role, not its name: a lease table that names another of the store's is one table.
				if (declared === PG_DECLARED_COLUMNS.lease) {
					const { indexed, nameTakenBy } = await this.#holderIndex(executor);
					if (nameTakenBy) {
						found.push(
							`its index name ${this.#relation(`${this.#leaseTable}_holder`)} taken by ${nameTakenBy}, ` +
								"not by an index of it on holder",
						);
					} else if (!indexed) found.push("no index on column holder");
				}
				if (found.length > 0) sink.push(`table ${relation} has ${found.join(", ")}`);
			}
			return { problems, spendProblems, spendFound, pathIndexed, idsPathIndexed };
		});
		const { problems, pathIndexed } = audit;
		this.#idsPathIndexed = audit.idsPathIndexed;
		this.#spend = this.#keepsSpend(audit.spendFound, audit.spendProblems);
		this.#scopeReads = pathIndexed ? "range" : "scan";
		if (!pathIndexed) {
			logger.warn(
				'SqlSessionStorage found no index on path COLLATE "C" in the session table, so a directory load reads every row',
				{
					table: this.#relation(this.#table),
					index: `CREATE INDEX ${this.#table}_cpath ON ${this.#relation(this.#table)} (path COLLATE "C")`,
				},
			);
		}
		if (problems.length === 0) return;
		throw new StoreError(
			`${problems.join("; ")}. The store starts only on tables as ${SCHEMA_DOCS} gives them, ` +
				"with nothing else on them that could run code on its writes, and blob, reference and id tables " +
				"this login can write.",
		);
	}

	/**
	 * MySQL and SQLite: the blob and reference tables' primary keys. A table
	 * without its key would take duplicate rows (MySQL) or refuse every insert
	 * (`ON CONFLICT` names the key). The id table, when the store keeps it
	 * ({@link #ids}), the same way, with its columns and an index led by
	 * `session_id`. The row privileges the store's writes and deletes need on
	 * those tables are proved before, on MySQL, by the grants check
	 * ({@link #checkGrants}); SQLite has none. Then whether the store keeps spend
	 * summaries ({@link #spendTableProblems}), once it found nothing to refuse.
	 */
	async #checkKeysAndGrants(): Promise<void> {
		const problems: string[] = [];
		const keyQuery = this.#q.primaryKey;
		const idTable = `${this.#table}_ids`;
		const keyed: Array<[string, readonly string[]]> = Object.entries(BLOB_TABLE_NEEDS).map(([suffix, needs]) => [
			`${this.#table}_${suffix}`,
			needs.key,
		]);
		if (this.#ids) keyed.push([idTable, ID_TABLE_NEEDS.key]);
		if (keyQuery) {
			for (const [table, key] of keyed) {
				// Start-up already holds the SQLite queue (see init), so this reads straight through.
				const rows = (await this.#read("open", executor => run(executor, keyQuery, { table }))) as Array<{
					name: unknown;
				}>;
				const keyProblem = primaryKeyProblem(
					rows.map(row => String(row.name).toLowerCase()),
					key,
				);
				if (keyProblem) problems.push(`table ${table} has ${keyProblem}`);
			}
		}
		const indexes = this.#q.ids.sidIndexes;
		if (this.#ids) {
			const columns = await this.#columns(idTable);
			const found = Object.keys(PG_DECLARED_COLUMNS.ids)
				.filter(column => !columns.has(column))
				.map(column => `no column ${column}`);
			if (indexes && (await this.#readOne("open", indexes, { table: idTable })).length === 0) {
				found.push("no index on column session_id");
			}
			if (found.length > 0) problems.push(`table ${idTable} has ${found.join(", ")}`);
		}
		if (problems.length > 0) {
			throw new StoreError(
				`${problems.join("; ")}. The store starts only on blob, reference and id tables as ` +
					`${SCHEMA_DOCS} gives them.`,
			);
		}
		const spend = await this.#spendTableProblems();
		this.#spend = this.#keepsSpend(spend.found, spend.problems);
	}

	/**
	 * MySQL and SQLite: whether the spend table is there (`found`: it has columns
	 * this login can see), and what keeps the store from using it: a column it
	 * does not declare or one missing, a primary key other than `path`, and on
	 * MySQL a privilege its statements need, each proved by a statement that
	 * changes no row ({@link SpendQueries.privilegeProbes}).
	 */
	async #spendTableProblems(): Promise<{ found: boolean; problems: string[] }> {
		const table = `${this.#table}_spend`;
		const columns = await this.#columns(table);
		if (columns.size === 0) return { found: false, problems: [] };
		const declared = PG_DECLARED_COLUMNS.spend;
		const problems = [
			...Object.keys(declared)
				.filter(column => !columns.has(column))
				.map(column => `no column ${column}`),
			...[...columns]
				.filter(column => !(column in declared))
				.map(column => `column ${column}, which the store does not declare`),
		];
		const keyQuery = this.#q.primaryKey;
		if (keyQuery) {
			const rows = (await this.#read("open", executor => run(executor, keyQuery, { table }))) as Array<{
				name: unknown;
			}>;
			const keyProblem = primaryKeyProblem(
				rows.map(row => String(row.name).toLowerCase()),
				SPEND_TABLE_NEEDS.key,
			);
			if (keyProblem) problems.push(keyProblem);
		}
		// A table already refused needs no probe: each is a transaction of its own.
		for (const { privilege, probe } of problems.length > 0 ? [] : this.#q.spend.privilegeProbes) {
			try {
				await this.#fencedTransaction("open", [], transaction => run(transaction, probe, {}).then(() => undefined));
			} catch (err) {
				problems.push(`no ${privilege} privilege for the store's login (${toError(err).message})`);
			}
		}
		return { found: true, problems };
	}

	/** Whether the store keeps spend summaries, from what its table check found of the spend table; says why not. */
	#keepsSpend(found: boolean, problems: readonly string[]): boolean {
		if (found && problems.length === 0) return true;
		logger.debug("SqlSessionStorage keeps no spend summaries", {
			table: this.#relation(`${this.#table}_spend`),
			reason: found ? problems.join("; ") : "the database has no spend table this login can see",
		});
		return false;
	}

	/**
	 * Every session row's path, size and time; with `scope`, those that start
	 * with each key prefix of `scope.dirs` (a directory and its separator, or a
	 * file-name prefix inside one), one read each ({@link DialectQueries.loadUnder},
	 * or {@link DialectQueries.loadUnderScan} on PostgreSQL without an index on
	 * `path COLLATE "C"`), and those of `scope.paths`, by key in batches.
	 */
	async loadIndex(scope?: SessionStorageBackendScope): Promise<SessionStorageIndexEntry[]> {
		if (!scope) return this.#indexRows("loadIndex", this.#q.loadIndex);
		const rows: SessionStorageIndexEntry[] = [];
		const under = this.#scopeReads === "range" ? this.#q.loadUnder : this.#q.loadUnderScan;
		for (const dir of scope.dirs) {
			const stem = dir.slice(0, -1);
			// The range ends where the prefix's last character is raised by one (a separator "/" to "0"): every path
			// that starts with `dir` sorts below it.
			const end = `${stem}${String.fromCharCode(dir.charCodeAt(dir.length - 1) + 1)}`;
			rows.push(...(await this.#indexRows("loadIndex", under, { dir, len: [...dir].length, stem, dir_end: end })));
		}
		for (const batch of batches(scope.paths, BLOB_READ_BATCH)) {
			rows.push(...(await this.#indexRows("loadIndex", this.#q.loadPaths(batch.length), listValues("p", batch))));
		}
		return rows;
	}

	/**
	 * The stored files whose id row names `id`, in lower case, with their size
	 * and time from the session table (a row whose file is gone is left out);
	 * none for an id no row holds ({@link sessionIdRowKey}: PostgreSQL would
	 * refuse a U+0000 in the read), `undefined` in no-ids mode ({@link #ids}).
	 */
	async findPathsById(id: string): Promise<SessionStorageIndexEntry[] | undefined> {
		if (!this.#ids) return undefined;
		const sid = sessionIdRowKey(id);
		return sid === undefined ? [] : this.#indexRows("findPathsById", this.#q.ids.byId, { sid });
	}

	/**
	 * The stored files whose id row's id starts with `prefix`, read by a range
	 * of the `session_id` index from `prefix` up to its
	 * {@link canonicalSessionIdPrefixEnd}, with the prefix compared exactly too.
	 * PostgreSQL's `session_id` takes the database's collation, which can order
	 * other strings otherwise than code points (`en_US.UTF-8` ignores a hyphen
	 * at its first level), so that range holds every id with the prefix only
	 * for lower-case canonical ids: `undefined` for a `prefix` that is no
	 * lower-case prefix of one ({@link isCanonicalSessionIdPrefix}), and in
	 * no-ids mode.
	 */
	async findPathsByIdPrefix(prefix: string): Promise<SessionStorageIndexEntry[] | undefined> {
		if (!this.#ids || !isCanonicalSessionIdPrefix(prefix)) return undefined;
		const high = canonicalSessionIdPrefixEnd(prefix);
		const ids = this.#q.ids;
		return high === undefined
			? this.#indexRows("findPathsByIdPrefix", ids.byPrefixFrom, { low: prefix, len: prefix.length })
			: this.#indexRows("findPathsByIdPrefix", ids.byPrefix, { low: prefix, high, len: prefix.length });
	}

	/**
	 * {@link SessionStorageBackend.readSpend}: the spend summary of each of
	 * `paths` the store holds (a path with no session row is left out), from
	 * one statement per {@link SPEND_READ_BATCH} paths (callers pass at most
	 * that many) that reads each session row's `byte_len` and `mtime_ms` beside
	 * its spend row ({@link SpendQueries.read}), and no part or content. A
	 * path's cost is defined only where its summary is bound to the row as it is
	 * now ({@link boundSpend}). Without the spend table ({@link #spend}) every
	 * path the store holds is unknown, as the index's read of those paths finds
	 * them.
	 */
	async readSpend(paths: readonly string[]): Promise<Map<string, number | undefined>> {
		await this.awaitOpening();
		const spends = new Map<string, number | undefined>();
		for (const batch of batches([...new Set(paths)], SPEND_READ_BATCH)) {
			const values = listValues("p", batch);
			if (!this.#spend) {
				const query = this.#q.loadPaths(batch.length);
				const rows = (await this.#exclusive(() => this.#readOne("readSpend", query, values))) as IndexRow[];
				for (const row of rows) spends.set(row.path, undefined);
				continue;
			}
			const query = this.#q.spend.read(batch.length);
			const rows = (await this.#exclusive(() => this.#readOne("readSpend", query, values))) as SpendReadRow[];
			for (const row of rows) {
				spends.set(row.path, boundSpend(row.summary, row.spend_mtime, row.byte_len, row.mtime_ms));
			}
		}
		return spends;
	}

	/** The rows `query` reads (path, `mtime_ms`, `byte_len`) as index entries; a row with no `byte_len` is refused. */
	async #indexRows(
		operation: PgOperation,
		query: Statement | string,
		values: StatementValues = {},
	): Promise<SessionStorageIndexEntry[]> {
		const rows = (await this.#exclusive(() => this.#readOne(operation, query, values))) as IndexRow[];
		return rows.map(row => ({
			path: row.path,
			size: this.#measured(row.path, row.byte_len, "index.byte_len"),
			mtimeMs: rowTime(row.mtime_ms, "index.mtime_ms"),
		}));
	}

	async readFull(path: string): Promise<SessionStorageFullRead | null> {
		const rows = (await this.#exclusive(() => this.#readOne("readFull", this.#q.readFull, { path }))) as ContentRow[];
		return this.#fullReadFromRows(path, rows);
	}

	#fullReadFromRows(path: string, rows: ContentRow[]): SessionStorageFullRead | null {
		let session: ContentRow | undefined;
		const parts: Array<WindowPiece & { text: string }> = [];
		for (const row of rows) {
			if (rowKind(row.kind, "readFull.kind", 1) === 1) {
				const text = rowText(row.content, "readFull.content");
				parts.push({
					at: rowCount(row.start_offset, "readFull.start_offset"),
					length: Buffer.byteLength(text),
					text,
				});
			} else if (session === undefined) session = row;
			else columnRefused(CLIENT_ROWS_OVERLAP, "readFull.kind");
		}
		if (session === undefined) return null;
		const size = this.#measured(path, session.byte_len, "readFull.byte_len");
		const own = rowText(session.content, "readFull.content");
		// A whole read is the whole file and nothing else: the row's own content from byte 0 and its parts, each from
		// its own start, tile the file's `byte_len` bytes ({@link tiledPieces}). Read as given, a part a client
		// answers with nothing or with fewer characters, or a row's content answered with `NULL`, would hand a
		// caller a short transcript — or the text of `null` — as the file; a part answered with one character more
		// would end a JSON line where no writer ended it; and a part whose start the client moved would put its lines
		// elsewhere in the transcript with every byte still counted.
		const pieces = tiledPieces(
			[{ at: 0, length: Buffer.byteLength(own), text: own }, ...parts],
			0,
			size,
			"readFull.content",
		);
		const text = pieces.map(piece => piece.text).join("");
		const title = rowTitle(session);
		// What the read covered from byte 0, as DialectQueries.readCover selects it: the row's own content, then each
		// part from the one a read from there starts at (the last that starts where that content ends or before) to
		// the size, whole.
		const ownBytes = Buffer.from(own, "utf8");
		const cover: SessionReadCover = { from: 0, head: 0, size, title, items: [], complete: true };
		if (ownBytes.byteLength > 0)
			cover.items.push({ kind: "r", at: 0, digest: partDigest(0, ownBytes).toString("hex") });
		parts.sort((a, b) => a.at - b.at);
		let first = -1;
		for (const part of parts) if (part.at <= ownBytes.byteLength) first = part.at;
		for (const part of parts) {
			if (part.at < first || part.at >= size) continue;
			const digest = partDigest(part.at, Buffer.from(part.text, "utf8")).toString("hex");
			cover.items.push({ kind: "r", at: part.at, digest });
		}
		return { text, title, cover };
	}

	async readSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
		keepBom = false,
		/**
		 * Which step this read belongs to. A claim reads a transcript header before it runs its claim
		 * statement, and that read is part of the claim: naming it so puts it inside the lease logging
		 * boundary, where a failure is reported by its codes rather than by the driver's message.
		 */
		operation: PgOperation = "readSlices",
	): Promise<[prefix: string, suffix: string, title: SessionStorageReadTitle]> {
		const rows = (await this.#exclusive(() =>
			this.#readOne(operation, this.#q.readSlices, { path, prefix: prefixBytes, suffix: suffixBytes }),
		)) as SliceRow[];
		let session: SliceRow | undefined;
		const partRows: Array<{ kind: number; row: SliceRow }> = [];
		for (const row of rows) {
			const kind = rowKind(row.kind, "readSlices.kind", 2);
			if (kind !== 0) partRows.push({ kind, row });
			else if (session !== undefined) columnRefused(CLIENT_ROWS_OVERLAP, "readSlices.kind");
			else session = row;
		}
		if (!session) throw enoent(path);
		// The file's own size first: the statement measures the tail window from it, so a row an older writer left
		// without one projects no count for any tail row, and the refusal names the backfill, not that count.
		const size = this.#measured(path, session.byte_len, "readSlices.byte_len");
		const headParts: Array<{ at: number; bytes: Uint8Array }> = [];
		const tailParts: Array<{ at: number; bytes: Uint8Array }> = [];
		for (const { kind, row } of partRows) {
			// Each kind reads the column its branch of the statement projects; the other branch's is the union's
			// own `NULL` placeholder, which no read here takes bytes from. Every row says how many bytes of the
			// window it holds, and holds exactly them ({@link windowRowBytes}); a row that holds none of the
			// window is the statement's own empty value, which a client may answer with nothing.
			if (kind === 1) {
				const bytes =
					windowRowBytes(row.head, rowCount(row.head_want, "readSlices.head"), "readSlices.head") ?? EMPTY_BYTES;
				headParts.push({ at: rowCount(row.start_offset, "readSlices.start_offset"), bytes });
			} else {
				const bytes =
					windowRowBytes(row.tail, rowCount(row.tail_want, "readSlices.tail"), "readSlices.tail") ?? EMPTY_BYTES;
				tailParts.push({ at: rowCount(row.start_offset, "readSlices.start_offset"), bytes });
			}
		}
		const headWant = rowCount(session.head_want, "readSlices.head");
		const head = windowRowBytes(session.head, headWant, "readSlices.head") ?? EMPTY_BYTES;
		const tailWant = rowCount(session.tail_want, "readSlices.tail");
		const tail = windowRowBytes(session.tail, tailWant, "readSlices.tail") ?? EMPTY_BYTES;
		// Each window is exactly the part of itself the file has, its rows tiling it ({@link tiledWindow}): the
		// first `prefix` bytes of a file of `size`, and its last `suffix`, whose rows begin where the window enters
		// them. A client that leaves a row out of either answers it with a hole joined up, one that answers a row
		// past its substring answers bytes the file does not hold there, and one that moves a row's start moves
		// its bytes.
		const tailStart = Math.max(0, size - suffixBytes);
		const headBytes = tiledWindow(
			[{ at: 0, bytes: head }, ...headParts],
			0,
			Math.min(prefixBytes, size),
			"readSlices.head",
		);
		const tailBytes = tiledWindow(
			[
				{ at: tailStart, bytes: tail },
				...tailParts.map(part => ({ at: Math.max(tailStart, part.at), bytes: part.bytes })),
			],
			tailStart,
			size,
			"readSlices.tail",
		);
		return [
			(keepBom ? utf8DecoderKeepingBom : utf8Decoder).decode(headBytes),
			utf8DecoderKeepingBom.decode(tailBytes),
			rowTitle(session),
		];
	}

	/**
	 * {@link SessionStorageBackend.readHeads}: the head windows of `paths`, in one statement per
	 * {@link HEAD_READ_BATCH} of them, each with the title metadata of its session row.
	 */
	readHeads(
		paths: readonly string[],
		prefixBytes: number,
	): Promise<Map<string, { head: string; title: SessionStorageReadTitle }>> {
		return this.#readHeads(paths, prefixBytes, false);
	}

	/** The same batched head windows, decoded with a leading U+FEFF kept for stored-header validation. */
	readStoredHeads(
		paths: readonly string[],
		prefixBytes: number,
	): Promise<Map<string, { head: string; title: SessionStorageReadTitle }>> {
		return this.#readHeads(paths, prefixBytes, true);
	}

	async #readHeads(
		paths: readonly string[],
		prefixBytes: number,
		keepBom: boolean,
	): Promise<Map<string, { head: string; title: SessionStorageReadTitle }>> {
		const decoder = keepBom ? utf8DecoderKeepingBom : utf8Decoder;
		const heads = new Map<string, { head: string; title: SessionStorageReadTitle }>();
		for (const batch of batches(paths, HEAD_READ_BATCH)) {
			const query = this.#q.readHeads(batch.length);
			const rows = (await this.#exclusive(() =>
				this.#readOne("readHeads", query, { ...listValues("p", batch), prefix: prefixBytes }),
			)) as HeadRow[];
			const sessions = new Map<string, HeadRow>();
			// The parts of each path, read only for a path whose session row is here: parts a delete left under a
			// path with no session row are no file's (a created session drops them).
			const parts = new Map<string, Array<{ at: number; bytes: Uint8Array }>>();
			const asked = new Set(batch);
			for (const row of rows) {
				// Each row answers a path of this batch, the one at its own place in it: the map is keyed by path,
				// so a row under another path would give one file's bytes to another file's key, or a key nobody
				// asked for.
				if (!asked.has(row.path)) columnRefused(CLIENT_ROW_PATH_NOT_ASKED, "readHeads.path");
				const slot = rowWhole(row.slot, "readHeads.slot");
				if (batch[slot] !== row.path) columnRefused(CLIENT_ROW_PATH_ELSEWHERE, "readHeads.path");
				if (rowKind(row.kind, "readHeads.kind", 1) === 0) {
					if (sessions.has(row.path)) columnRefused(CLIENT_ROWS_OVERLAP, "readHeads.kind");
					sessions.set(row.path, row);
					continue;
				}
				const want = rowCount(row.head_want, "readHeads.head");
				const bytes = windowRowBytes(row.head, want, "readHeads.head") ?? EMPTY_BYTES;
				const piece = { at: rowCount(row.start_offset, "readHeads.start_offset"), bytes };
				const pieces = parts.get(row.path);
				if (pieces) pieces.push(piece);
				else parts.set(row.path, [piece]);
			}
			for (const [path, session] of sessions) {
				const size = this.#measured(path, session.byte_len, "readHeads.byte_len");
				const want = rowCount(session.head_want, "readHeads.head");
				const own = windowRowBytes(session.head, want, "readHeads.head") ?? EMPTY_BYTES;
				// The rows of this path tile exactly the head window the file has: a client that leaves one out
				// answers a head with a hole joined up, one that answers past a row's substring answers bytes the
				// file does not hold there, and one that moves a row's start moves its line; each would read as the
				// file's own first bytes.
				const head = tiledWindow(
					[{ at: 0, bytes: own }, ...(parts.get(path) ?? [])],
					0,
					Math.min(prefixBytes, size),
					"readHeads.head",
				);
				heads.set(path, { head: decoder.decode(head), title: rowTitle(session) });
			}
		}
		return heads;
	}

	async readRange(path: string, offset: number, bytes: number): Promise<Uint8Array | null> {
		const bounds = readFromBounds(offset, bytes);
		const rows = (await this.#exclusive(() =>
			this.#readOne("readRange", this.#q.readRange, { path, ...bounds }),
		)) as RangeRow[];
		let session: RangeRow | undefined;
		const pieces: Array<{ at: number; bytes: Uint8Array }> = [];
		for (const row of rows) {
			const kind = rowKind(row.kind, "readRange.kind", 1);
			// Each row says how many bytes of the range it holds, as the statement's own substring length, and
			// holds exactly them ({@link windowRowBytes}): a column with none, with fewer bytes than its own count,
			// or a row without the count at all would shorten the range and call that a successful read. A row that
			// holds none of the range — the session row the range misses, and every row of a range of no width — is
			// the statement's own empty value, which a client may answer with nothing. Each row's bytes begin where
			// the range enters it: the session row's at the range's offset, a part's at its start or there.
			const held =
				windowRowBytes(row.bytes, rowCount(row.want, "readRange.bytes"), "readRange.bytes") ?? EMPTY_BYTES;
			if (kind === 0) {
				if (session !== undefined) columnRefused(CLIENT_ROWS_OVERLAP, "readRange.kind");
				session = row;
				pieces.push({ at: bounds.offset, bytes: held });
			} else {
				pieces.push({
					at: Math.max(bounds.offset, rowCount(row.start_offset, "readRange.start_offset")),
					bytes: held,
				});
			}
		}
		if (session === undefined) return null;
		// The session row's own `byte_len`, which the statement brings along so the range this read answers can be
		// compared with the range the file holds: a row no build measured is refused as every read of one is.
		const size = this.#measured(path, session.size, "readRange.size");
		// And the rows tile exactly the range the file has there ({@link tiledWindow}): a client that drops one of
		// them answers with the bytes around it joined up, which read as the range itself would move every byte
		// after the hole, one that answers past a row's substring returns bytes the range never asked for, and one
		// that moves a row's start moves its bytes.
		return tiledWindow(pieces, bounds.offset, Math.max(bounds.offset, Math.min(bounds.end, size)), "readRange.bytes");
	}

	async readFrom(
		path: string,
		offset: number,
		maxBytes: number | undefined,
		titled: SessionStorageStoredWindow,
	): Promise<SessionStorageWindowRead | null> {
		const untitledBounds = readFromBounds(offset, maxBytes);
		const titledBounds = readFromBounds(titled.start, titled.maxBytes);
		const rows = (await this.#exclusive(() =>
			this.#readOne("readFrom", this.#q.readFrom, {
				path,
				...untitledBounds,
				titled_offset: titledBounds.offset,
				titled_end: titledBounds.end,
				titled_take: titledBounds.take,
				titled_row_from: titledBounds.row_from,
			}),
		)) as ReadFromRow[];
		let session: ReadFromRow | undefined;
		const partRows: ReadFromRow[] = [];
		for (const row of rows) {
			if (rowKind(row.kind, "readFrom.kind", 1) === 1) {
				partRows.push(row);
				continue;
			}
			if (session !== undefined) columnRefused(CLIENT_ROWS_OVERLAP, "readFrom.kind");
			session = row;
		}
		if (session === undefined) return null;
		const size = this.#measured(path, session.byte_len, "readFrom.byte_len");
		// The statement read the window the row's title time picked: the one its title picks here.
		const title = rowTitle(session);
		const bounds = title ? titledBounds : untitledBounds;
		// Every row says how many bytes of that window it holds, and holds exactly them: a row short of its own
		// count would drop bytes from the middle of the window, and one past it would put bytes there the file
		// does not hold. A row that holds none of it — the session row a window past its content misses, every row
		// of a window of no width — is the statement's own empty value. Each row's bytes begin where the window
		// enters it: the session row's at the window's offset, a part's at its own start or there.
		const pieces = partRows.map(row => ({
			at: Math.max(bounds.offset, rowCount(row.start_offset, "readFrom.start_offset")),
			bytes: windowRowBytes(row.bytes, rowCount(row.want, "readFrom.bytes"), "readFrom.bytes") ?? EMPTY_BYTES,
		}));
		const sessionWant = rowCount(session.want, "readFrom.bytes");
		const sessionBytes = windowRowBytes(session.bytes, sessionWant, "readFrom.bytes") ?? EMPTY_BYTES;
		// The rows tile the window from its offset ({@link tiledWindow}). Each piece is capped on its own and the
		// window as a whole, so a capped window's last piece may run past the window, which is cut there; a part
		// that begins inside a capped window still projects up to the whole cap from its own start, so only where
		// each piece begins tells a left-out first part from the window. A dropped row leaves a gap, a row answered
		// twice an overlap, and both are refused rather than read as the window.
		const capped = (title ? titled.maxBytes : maxBytes) !== undefined;
		const window = tiledWindow(
			[{ at: bounds.offset, bytes: sessionBytes }, ...pieces],
			bounds.offset,
			Math.max(bounds.offset, Math.min(bounds.end, size)),
			"readFrom.bytes",
			capped,
		);
		return { bytes: window, size, title };
	}

	/**
	 * The read's start record, with the title metadata its first query reads
	 * with the session's size, then the stored bytes from `fromByte`: the row's
	 * own content from there when it holds any, then the parts in
	 * `start_offset` order, one page per query (`DialectQueries.readParts`):
	 * the parts that start in the page's span, whole, each a chunk of its own,
	 * so a page holds about its span plus the part it ends in. The first page
	 * starts at the part `fromByte` lies in and reaches
	 * {@link FIRST_PAGE_SPAN_BYTES} past `fromByte`, each next one twice as far
	 * as the last, and no page returns more than {@link PAGE_SPAN_BYTES} of the
	 * session: a later part that would run past that starts the next page, and
	 * a part longer than a page comes back in slices over the pages its bytes
	 * span. So a reader that stops early fetches little past where it stopped.
	 * The read stops at the size its first query saw, and no page fetches a
	 * byte past it, so an append made meanwhile, which only adds parts past it,
	 * is left out.
	 *
	 * With `maxBytes` the read stops after that many bytes, or at that size
	 * when it is sooner, and fetches no byte past its stop: the first query
	 * takes at most that many of the row's own bytes, and no page reaches past
	 * the stop, so the part that holds it comes back only up to it. A read
	 * whose stop comes before the size fetches nothing of the session's end,
	 * so only the checks of the session's end that a read to the size makes
	 * (its parts end at the size; on MySQL, it fetched the last part the first
	 * query saw whole) do not apply to it; the page checks and the checks at
	 * its end apply as below, over the bytes it yielded, so it yields one
	 * body's bytes or fails.
	 *
	 * A full write or a delete replaces every part of the session, the one the
	 * read starts at included. So on PostgreSQL and SQLite the query of each
	 * page also checks, in the same statement, that this part still has the row
	 * identity the first query saw, and finds no parts when it does not: its
	 * `xmin`, which changes with every insert, or its rowid, which no part
	 * inserted in a later millisecond takes over (see
	 * `DialectQueries.partRowids`). A page with no part where the read is, a
	 * slice that does not start where the bytes fetched before it end, a part
	 * whose length is not the one an earlier page saw of it, or parts that do
	 * not end at the size mean a full write or a delete replaced the parts
	 * during the read; it then fails with {@link SessionReadConflictError}
	 * instead of yielding a mix of two bodies.
	 *
	 * A writer older than SQLite's rowid rule still hands a new part the
	 * largest rowid plus one, which after a delete or a truncate can be the
	 * rowid of the part the read started at; so does SQLite itself for a part
	 * the rule finds no room for below 2^63, and so can the rule in the cases
	 * `partRowids` names (a part deleted and another inserted in the same
	 * millisecond, a clock that went back). So on SQLite the query of each
	 * page also checks, in the same statement, that the bytes the read fetched
	 * last, the end of the page before, are still at their offset in a part
	 * with the same start and length. A re-create that gives the part the read
	 * started at its rowid back and holds exactly those bytes at their offset,
	 * while it differs before and after them, passes both page checks; the
	 * check at the read's end catches it. Right before its first query, in the
	 * same turn of the call queue,
	 * the read takes `PRAGMA data_version`, which moves when any other
	 * connection commits to the database file and never for this
	 * connection's own commits (a private database has no other connection,
	 * so there the read takes no pragma), and this client's counts of its
	 * writes, of every path and of the path's hashed slot (see
	 * {@link SqliteWrites}); at its end it takes
	 * them again. When any of them moved, it reads exactly the bytes it yielded
	 * again, from `fromByte` for as many bytes, with the same page checks,
	 * and compares their SHA-256 with that of the bytes it yielded: a
	 * difference, a page check that fails, or a range that is no longer all
	 * there is a read conflict; an append past the range is not. A check pass
	 * vouches for the bytes only when the mark held still while it read them,
	 * so that its statements read one committed state: a writer that rewrites
	 * the parts between its pages, keeping their rowids, can make it read the
	 * read's own mix again, and the mark then moves. When it moved during the
	 * first pass, a second reads the range in one read transaction, every
	 * statement of it reading one state, and the mark must hold still in it
	 * too: at most two check passes, a pass that differs is a read conflict
	 * at once, and no match of a pass during which the mark moved passes the
	 * read (see {@link #confirmChunks}). The second pass holds its transaction,
	 * which every writer of the file waits for, for at most
	 * {@link SQL_READ_RETRY_HOLD_MS}, and past that the read is a read conflict.
	 *
	 * MySQL has no row identity. Its first query also takes the session's last
	 * part, the last one starting before the size, in the same statement and so
	 * from the same state as the size: its start and its SHA-256. When the read
	 * has fetched the part at that start whole it must hold those bytes (the
	 * part's slices go to one digest, which the read compares when the last
	 * one comes, before that slice goes out), and a read that ends must have
	 * fetched it, or the read is a conflict: a full write between
	 * two pages that grows the session past the old size, a part of the new
	 * body ending right there, passes the page checks and holds the bytes the
	 * read fetched, but it changes that last part, as does any rewrite that
	 * grows or shifts it. The read also checks what it yielded with one query,
	 * which computes the digest of those bytes as the database holds them then
	 * (`DialectQueries.readChunksDigest`): the head, and every part from the one
	 * the read started at to where the bytes it fetched end, whole even where
	 * the read yielded it from `fromByte` on, and the part it stopped inside up
	 * to there. One that differs from the digest the read computed over the
	 * same bytes, the slices of each part going to one digest of it before its
	 * last slice went out, is a read
	 * conflict too. Neither sees a full write between two pages that keeps
	 * every part boundary up to the old size and the old last part byte for
	 * byte and differs only in same-length bytes of parts fetched after it; the
	 * read then yields the start of the new body as a whole one. Taking the
	 * digest of the whole read in the first query would see it, but makes every
	 * read, a probe that stops after its first page included, hash the whole
	 * session on the server (a probe of a 256 MiB session took 5,723 ms instead
	 * of 49 ms on MySQL 8.4). PostgreSQL and SQLite see it by row identity.
	 *
	 * Both end checks run once what the read gives comes from more than one
	 * query (the first query's head and a page, or two pages): when the read
	 * ends, and also when its consumer closes it before that (a `break` out of
	 * its loop, which resumes the read at its `yield` to return). A closed read
	 * rejects its `return()` with the conflict, so the consumer's loop throws
	 * it. Bytes from one query alone come from one snapshot and need no check.
	 *
	 * A read from inside the title slot (before {@link SESSION_TITLE_SLOT_BYTES})
	 * gives its title too, which its storage lays over those bytes, so it must
	 * give one snapshot's title with them. On PostgreSQL the page checks see
	 * every rewrite since the first query. On SQLite the first query of such a
	 * read of a titled session counts as a query of what it gives, so the
	 * check at its end also runs for one page alone, and a check pass must
	 * find the same title. On MySQL, whose checks miss a rewrite that keeps
	 * the part boundaries and the last part, such a read runs in one
	 * transaction of its own at REPEATABLE READ, whatever the server's
	 * default level ({@link #inReadSnapshot}), so every statement of it reads
	 * the snapshot its first one fixed; it ends with the read, and the digest
	 * check at the read's end runs after it, outside the snapshot, so a
	 * rewrite made during the read still fails the read.
	 *
	 * With `headBytes` ({@link SessionStorage.readChunksWithHead}) the first
	 * query also reads the session's first `headBytes` stored bytes, from the
	 * row's own content and the part that starts where it ends, and the start
	 * record gives them (`head`): they come from the state the size and the
	 * row identity of the part the read starts at come from, which every page
	 * is checked against as above, and they count as a query of what the read
	 * gives, so the check at its end runs for one page too. On SQLite a check
	 * pass reads them again and must find the same bytes; on MySQL such a read
	 * runs in one snapshot transaction, as a read from inside the title slot
	 * does.
	 */
	async *readChunks(
		path: string,
		fromByte: number,
		maxBytes?: number,
		headBytes?: number,
	): AsyncGenerator<SessionStorageChunk> {
		const digestQuery = this.#q.readChunksDigest;
		const pass: ChunksPass = {
			digest: digestQuery ? Buffer.alloc(CHUNKS_DIGEST_BYTES) : undefined,
			// SQLite: with it the pass takes the mark the check at the read's end compares (see above).
			hash: this.#sqliteWrites ? new Bun.CryptoHasher("sha256") : undefined,
			yielded: 0,
			first: 0,
			next: 0,
			sources: 0,
			leadBytes: headBytes,
			// A read with no limit: what it covers, which a check of what the store still holds compares (readCover).
			cover: maxBytes === undefined ? emptyReadCover(fromByte, headBytes ?? 0) : undefined,
		};
		let failed = false;
		try {
			if (this.#adapter === "mysql" && (fromByte < SESSION_TITLE_SLOT_BYTES || headBytes !== undefined)) {
				yield* this.#inReadSnapshot(snapshot => this.#readChunksIn(path, fromByte, maxBytes, pass, snapshot));
			} else {
				yield* this.#readChunksIn(path, fromByte, maxBytes, pass, undefined);
			}
		} catch (err) {
			failed = true;
			throw err;
		} finally {
			// At the read's end, or where its consumer closed it, unless it is failing already; after the read's
			// snapshot transaction ended, when it has one (MySQL), so the check reads what the database holds now.
			if (!failed && pass.sources > 1) {
				if (digestQuery && pass.digest) {
					// The part the read stopped inside, at its limit or where its consumer closed it, as far as it was
					// fetched: `readChunksDigest` cuts it at the same byte.
					if (pass.part?.digest) addChunkDigest(pass.digest, pass.part.digest.digest());
					const { row_from, take } = readFromBounds(fromByte, maxBytes);
					await this.#confirmChunksDigest(path, pass.digest, digestQuery, {
						path,
						offset: fromByte,
						row_from,
						take,
						first: pass.first,
						end: pass.next,
					});
				} else if (pass.mark !== undefined) {
					await this.#confirmChunks(path, fromByte, pass);
				}
			}
			// What the read covered names its snapshot once the read reached its end and its checks passed.
			if (!failed && pass.ended && pass.cover) pass.cover.complete = true;
		}
	}

	/**
	 * The start record and the bytes of {@link readChunks}, at most `maxBytes` of them with a limit, recorded in
	 * `pass`; its statements in `snapshot` while it has one (MySQL).
	 */
	async *#readChunksIn(
		path: string,
		fromByte: number,
		maxBytes: number | undefined,
		pass: ChunksPass,
		snapshot: SqlSessionStorageTransaction | undefined,
	): AsyncGenerator<SessionStorageChunk> {
		pass.snapshot = snapshot;
		try {
			const start = await this.#startPass(path, fromByte, pass, maxBytes);
			yield {
				title: pass.title,
				...(pass.lead ? { head: pass.lead } : {}),
				...(pass.cover ? { cover: pass.cover } : {}),
			};
			yield* this.#passBytes(path, fromByte, pass, start, maxBytes);
		} finally {
			// The snapshot transaction ends right after this; nothing at the read's end runs in it.
			pass.snapshot = undefined;
		}
	}

	/**
	 * MySQL: what `read` yields, its statements run in one transaction at
	 * REPEATABLE READ, whose first consistent read fixes the snapshot every
	 * later one reads. The level is set for that transaction alone, on a
	 * connection `reserve()` gives the read ({@link MYSQL_SNAPSHOT_LEVEL}, then
	 * `START TRANSACTION`): a server or a session whose default is READ
	 * COMMITTED would give each statement a snapshot of its own, and the
	 * connection's own level stays as it was. The transaction ends with
	 * `COMMIT` (it wrote nothing), and the connection goes back, when the read
	 * ends, fails, or its consumer closes it; it holds no lock. A connection
	 * on which the opening or the `COMMIT` fails is closed, so no caller gets
	 * it with that level pending or the transaction open. A client without
	 * `reserve()` runs the transaction in `transaction()`, at the server's
	 * default level ({@link #inClientTransaction}).
	 *
	 * The snapshot gives the read its title and its bytes from one version of
	 * the session, but a read inside it sees no rewrite that another store
	 * commits meanwhile: its page checks read the snapshot too. So
	 * {@link readChunks} runs the digest check at the read's end after this
	 * transaction ended and the connection went back, on the client: it
	 * compares what the read yielded with what the database holds then, and a
	 * rewrite made during the read fails the read with
	 * {@link SessionReadConflictError}, as it fails a read outside a snapshot.
	 * The check runs for the same reads as outside one: those whose bytes come
	 * from more than one query. A read whose bytes come from one query skips
	 * it there because one query reads one version; in the snapshot every
	 * query reads one version, the title's too, so such a read skips it here
	 * as well. The title check stays as it is: a SQLite check pass still
	 * compares its title with the read's ({@link #confirmChunks}), and here the
	 * title comes with the size from the snapshot's first statement while the
	 * end check compares bytes alone. Run on a second connection while this
	 * one is still held, the check would make a read hold two connections at
	 * once; with the CLI's pool of two, two reads could each hold one and wait
	 * for ever for the other's.
	 */
	async *#inReadSnapshot(
		read: (snapshot: SqlSessionStorageTransaction) => AsyncGenerator<SessionStorageChunk>,
	): AsyncGenerator<SessionStorageChunk> {
		const reserving = this.#readClient.reserve?.();
		if (!reserving) {
			yield* this.#inClientTransaction(read);
			return;
		}
		const connection = await reserving;
		try {
			await connection.unsafe(MYSQL_SNAPSHOT_LEVEL);
			await connection.unsafe("START TRANSACTION");
		} catch (err) {
			await connection.close();
			throw err;
		}
		let failed = false;
		try {
			yield* read(connection);
		} catch (err) {
			failed = true;
			// The read's own error is the one thrown, whatever the end of its transaction gives.
			await endReadSnapshot(connection).catch(() => undefined);
			throw err;
		} finally {
			if (!failed) await endReadSnapshot(connection);
		}
	}

	/**
	 * {@link #inReadSnapshot} on a client without `reserve()`: one
	 * `transaction()`, open until the read ends, fails, or its consumer closes
	 * it, at the server's default level.
	 */
	async *#inClientTransaction(
		read: (snapshot: SqlSessionStorageTransaction) => AsyncGenerator<SessionStorageChunk>,
	): AsyncGenerator<SessionStorageChunk> {
		const opened = Promise.withResolvers<SqlSessionStorageTransaction>();
		const ended = Promise.withResolvers<void>();
		const transaction = this.#readClient.transaction(async snapshot => {
			opened.resolve(snapshot);
			await ended.promise;
		});
		// A transaction that fails before it opens fails the read; one that fails later fails it where it ends.
		transaction.catch((err: unknown) => opened.reject(err));
		const snapshot = await opened.promise;
		try {
			yield* read(snapshot);
		} finally {
			ended.resolve();
			await transaction;
		}
	}

	/**
	 * A statement of a chunked read: in the pass's snapshot transaction when it has one (MySQL's read, SQLite's
	 * second check pass), else on its own as a `readChunks` read.
	 */
	#readChunksOne(pass: ChunksPass, query: Statement, values: StatementValues): Promise<SqlSessionStorageResult> {
		return pass.snapshot ? run(pass.snapshot, query, values) : this.#readOne("readChunks", query, values);
	}

	/**
	 * A step of a pass of {@link readChunks} on the call queue ({@link #exclusive}); one that runs in a snapshot
	 * transaction runs as it is, since on SQLite that transaction holds the queue already
	 * ({@link #sqliteTransaction}) and MySQL has no queue. A pass past its hold (`pass.hold`) sends no more
	 * statements and fails with a read conflict.
	 */
	#passTurn<T>(pass: ChunksPass, task: () => Promise<T>): Promise<T> {
		const hold = pass.hold;
		if (hold && pastHold(hold)) return Promise.reject(new SessionReadConflictError(hold.path));
		return pass.snapshot ? task() : this.#exclusive(task);
	}

	/**
	 * The first query of a pass of {@link readChunks} over `path` from
	 * `fromByte`, of at most `maxBytes` bytes when given ({@link readFromBounds}):
	 * its row, with the session's size, the title it read and, when the pass
	 * asks for them, the session's first bytes, from the same statement: the
	 * row's own content and every part they reach, recorded in `pass`.
	 */
	async #startPass(
		path: string,
		fromByte: number,
		pass: ChunksPass,
		maxBytes?: number,
	): Promise<{ row: ChunksStartRow; size: number }> {
		const { row_from, take } = readFromBounds(fromByte, maxBytes);
		const [row, ...leadParts] = (await this.#passTurn(pass, async () => {
			// The read's own pass on SQLite: its start mark, with no write of this client between it and the query.
			if (pass.hash) pass.mark = await this.#sqliteMark(path);
			const lead = pass.leadBytes ?? 0;
			return this.#readChunksOne(pass, this.#q.readChunksStart, { path, offset: fromByte, row_from, take, lead });
		})) as ChunksStartRow[];
		if (!row || rowCount(row.lead_at, "readChunksStart.lead_at") !== 0) throw enoent(path);
		const size = this.#measured(path, row.byte_len, "readChunksStart.byte_len");
		pass.title = rowTitle(row);
		// Where each lead part begins: its `lead_at` is its start plus one, the session row's own bytes being 0.
		const leadAt = (part: ChunksStartRow): number => rowCount(part.lead_at, "readChunksStart.lead_at") - 1;
		if (pass.leadBytes !== undefined) {
			// The row's own bytes, then each part the lead reaches, whole: one statement's answer, so they tile the
			// session's first bytes from byte 0 ({@link tiledWindow}), and a part the client left out, answered twice
			// or moved is the client's, not a write's.
			pass.lead = tiledWindow(
				[
					{ at: 0, bytes: row.lead_row ?? EMPTY_BYTES },
					...leadParts.map(part => ({ at: leadAt(part), bytes: part.lead_row ?? EMPTY_BYTES })),
				],
				0,
				Math.min(pass.leadBytes, size),
				"readChunksStart.lead_row",
				true,
			);
		}
		const cover = pass.cover;
		if (cover) {
			cover.size = size;
			cover.title = pass.title;
			// The head's items as DialectQueries.readCover selects them: the row's own bytes and each part, up to its end.
			if (cover.head > 0) {
				const lead = row.lead_row ?? new Uint8Array(0);
				cover.items.push({ kind: "h", at: 0, digest: partDigest(0, lead).toString("hex") });
				for (const part of leadParts) {
					const at = leadAt(part);
					const bytes = part.lead_row ?? new Uint8Array(0);
					cover.items.push({ kind: "h", at, digest: partDigest(at, bytes).toString("hex") });
				}
			}
		}
		return { row, size };
	}

	/** A pass of {@link readChunks} without its start record: what the SQLite end check reads again. */
	async *#readPass(path: string, fromByte: number, pass: ChunksPass, length: number): AsyncGenerator<Uint8Array> {
		yield* this.#passBytes(path, fromByte, pass, await this.#startPass(path, fromByte, pass, length), length);
	}

	/**
	 * The bytes of one pass of {@link readChunks} over `path` from `fromByte`,
	 * after its first query (`start`), with the checks of every page,
	 * recording in `pass` what the checks at the read's end compare. It ends
	 * at the size its first query saw; with `length` (a read's limit, or the
	 * SQLite end check's range), after `length` bytes, or where the session
	 * ends when that is sooner. No page reaches past its end, so the part that
	 * holds it comes back only up to it. Only a pass that ends at the size
	 * checks the session's end: that its last part ends at the size, and on
	 * MySQL that it fetched the last part the first query saw whole.
	 */
	async *#passBytes(
		path: string,
		fromByte: number,
		pass: ChunksPass,
		{ row, size }: { row: ChunksStartRow; size: number },
		length?: number,
	): AsyncGenerator<Uint8Array> {
		const stop = length === undefined ? size : Math.min(size, fromByte + length);
		const toEnd = stop === size;
		if (toEnd && row.tail_digest && row.tail_part !== null && row.tail_part !== undefined) {
			const start = rowCount(row.tail_part, "readChunksStart.tail_part");
			pass.tail = { start, digest: Buffer.from(row.tail_digest, "hex"), fetched: false };
		}
		// Every number of the start row as `readFull` reads its own ({@link rowCount}): `first_part` is a part's
		// start or the statement's own -1 for none, and nothing else.
		const firstPart = rowInteger(row.first_part, "readChunksStart.first_part", CLIENT_COLUMN_NOT_A_COUNT, -1);
		const ownBytes = rowCount(row.content_len, "readChunksStart.content_len");
		const anchor = { anchor: firstPart, anchor_id: row.first_id };
		pass.first = firstPart < 0 ? ownBytes : firstPart;
		pass.next = pass.first;
		let skip = Math.max(0, fromByte - pass.next);
		// SQLite: the bytes the last page fetched last, which the next page's query finds unchanged; none yet.
		let last =
			this.#adapter === "sqlite"
				? { last: -1, last_at: 0, last_len: 0, last_bytes: new Uint8Array(0) as Uint8Array }
				: undefined;
		// The row's own content from `fromByte`, which this read takes bytes from only where it starts inside that
		// content — a session an older version of this store wrote into its row. The statement projects `''`
		// otherwise, which a client may answer with nothing. The column holds exactly the bytes between `fromByte`
		// and the end of the row's content or of the read, whichever comes first, as every window row holds its own
		// count ({@link windowRowBytes}): read short, the chunks would be missing bytes from the middle of the
		// session and say nothing; read long, bytes the row does not hold there would go out ahead of the parts.
		const wantHead = fromByte < ownBytes ? Math.min(ownBytes - fromByte, Math.max(0, stop - fromByte)) : 0;
		const rowHead = windowRowBytes(row.head, wantHead, "readChunksStart.head") ?? EMPTY_BYTES;
		const head = rowHead.byteLength > 0 ? rowHead : undefined;
		// The first query gave the head, the session's first bytes (a read asked for them), or, for a read whose
		// storage lays the title over its bytes and that runs in no snapshot, the title: the end check pairs it with
		// the pages, as a head.
		if (head || pass.lead || (pass.title && fromByte < SESSION_TITLE_SLOT_BYTES && !pass.snapshot)) pass.sources++;
		if (head) {
			// The row's own bytes from `fromByte`, as fetched, before they go out.
			if (pass.digest || pass.cover) {
				const digest = partDigest(fromByte, head);
				if (pass.digest) addChunkDigest(pass.digest, digest);
				pass.cover?.items.push({ kind: "r", at: fromByte, digest: digest.toString("hex") });
			}
			const out = head.subarray(0, Math.max(0, stop - fromByte));
			pass.hash?.update(out);
			pass.yielded += out.byteLength;
			yield out;
		}
		if (fromByte >= stop) {
			pass.ended = true;
			return;
		}
		for (let span = FIRST_PAGE_SPAN_BYTES; pass.next < stop; span = Math.min(span * 2, PAGE_SPAN_BYTES)) {
			// The first page starts at the part `fromByte` lies in, but reaches `span` past `fromByte` itself: it holds
			// the parts that start before `reach`, whole. No page returns more than PAGE_SPAN_BYTES of the session, nor a
			// byte past the stop: a part that runs past `end` comes cut there, and a later part that would run past
			// PAGE_SPAN_BYTES starts the next page, so only a part longer than a page, or the one the stop lies in,
			// comes in slices.
			const from = pass.next;
			const reach = Math.min(Math.max(from, fromByte) + span, from + PAGE_SPAN_BYTES, stop);
			const end = Math.min(from + PAGE_SPAN_BYTES, stop);
			const first = pass.part?.at ?? from;
			const slices = (await this.#passTurn(pass, () =>
				this.#readChunksOne(pass, this.#q.readParts, { path, first, from, reach, end, ...anchor, ...last }),
			)) as PartRow[];
			if (slices.length === 0) throw new SessionReadConflictError(path);
			pass.sources++;
			// The slices of one page are one statement's answer, read from one snapshot, in which a session's parts
			// tile its bytes: a slice that does not begin where the one ahead of it in the page ended is the client's
			// answer, not a write's, and is refused as a whole read refuses it ({@link tiledPieces}). Only a page's
			// first slice follows bytes another query fetched, so only there is another start a read conflict.
			let paged = false;
			for (const slice of slices) {
				const start = rowCount(slice.start_offset, "readParts.start_offset");
				const len = rowCount(slice.len, "readParts.len");
				if (paged && start < pass.next) columnRefused(CLIENT_ROWS_OVERLAP, "readParts.start_offset");
				if (paged && start > pass.next) columnRefused(CLIENT_ROWS_SHORT_OF_WINDOW, "readParts.start_offset");
				paged = true;
				// PostgreSQL gives a part the page holds whole as its text, in the client encoding the store sets (UTF8),
				// which is text, as a whole read reads it ({@link rowText}).
				const text =
					slice.content === null || slice.content === undefined
						? undefined
						: Buffer.from(rowText(slice.content, "readParts.content"), "utf8");
				// A page reads a slice only where its part holds bytes for it, so a row with neither the bytes nor the
				// text holds the slice nowhere: a column a client answers with nothing, or leaves out, is the client's,
				// and reading it as empty would drop bytes from the middle of the session and say nothing of them.
				const bytes =
					rowBytes(slice.bytes, "readParts.bytes") ??
					text ??
					columnRefused(CLIENT_COLUMN_WITHOUT_BYTES, "readParts.bytes");
				const at = pass.next;
				// A slice goes on with the part the page before ended inside, at the length that page saw, or starts a
				// part where the one before it ended; it runs to the page's end or to its part's end.
				const part = pass.part ?? {
					at,
					len,
					// One digest of the part whole, over its slices, as fetched (MySQL's tail check, MySQL's end check,
					// the cover); none for a pass that takes neither, as a check pass on SQLite.
					digest: pass.digest || pass.cover || pass.tail?.start === at ? partHasher(at) : undefined,
				};
				if (start !== part.at || len !== part.len) throw new SessionReadConflictError(path);
				// The slice holds exactly the bytes of its part from where the page enters it to the page's end or the
				// part's, as the statement projects them from the same row as its length ({@link windowRowBytes}).
				windowRowBytes(bytes, Math.min(end, start + len) - at, "readParts.bytes");
				pass.part = part;
				part.digest?.update(bytes);
				if (last) last = { last: start, last_at: at, last_len: len, last_bytes: bytes };
				pass.next = at + bytes.byteLength;
				// The part's last slice: its digest, before the slice goes out, as the read may be closed at its `yield`.
				if (pass.next === start + len) {
					pass.part = undefined;
					const digest = part.digest?.digest();
					if (digest && pass.tail?.start === start) {
						if (!digest.equals(pass.tail.digest)) throw new SessionReadConflictError(path);
						pass.tail.fetched = true;
					}
					if (digest && pass.digest) addChunkDigest(pass.digest, digest);
					if (digest) pass.cover?.items.push({ kind: "r", at: start, digest: digest.toString("hex") });
				}
				if (skip >= bytes.byteLength) {
					skip -= bytes.byteLength;
					continue;
				}
				const out = skip > 0 ? bytes.subarray(skip) : bytes;
				skip = 0;
				pass.hash?.update(out);
				pass.yielded += out.byteLength;
				yield out;
			}
			// A page that fetched no byte found only a part of no length where the read is: no body's parts.
			if (pass.next === from) throw new SessionReadConflictError(path);
		}
		// The pass's last part ends at the size, whole, as a body's last part does.
		if (toEnd && (pass.next !== size || pass.part)) throw new SessionReadConflictError(path);
		// MySQL: a read that reached the size through another last part than the first query saw read another body.
		if (pass.tail && !pass.tail.fetched) throw new SessionReadConflictError(path);
		pass.ended = true;
	}

	/**
	 * SQLite: what a chunked read of `path` compares right before its first
	 * query and at its end (see {@link readChunks}): this client's writes of
	 * every path and of `path`'s slot (see {@link SqliteWrites}), and
	 * `PRAGMA data_version` of the store's connection. Its caller holds the
	 * call queue, so no write of this client runs between the counts and the
	 * pragma. A private database ({@link isPrivateSqliteDatabase}) is the
	 * connection's alone, where no other connection commits: there the counts
	 * are all.
	 */
	async #sqliteMark(path: string): Promise<string> {
		const writes = this.#sqliteWrites;
		const counts = `${writes?.every ?? 0}:${writes?.slots[sqliteWriteSlot(path)] ?? 0}`;
		if (this.#sqlitePrivate) return counts;
		const [row] = (await this.#readOne("readChunks", "PRAGMA data_version")) as DataVersionRow[];
		if (!row) throw new StoreError("SQLite answered PRAGMA data_version with no row");
		return `${counts}:${row.data_version}`;
	}

	/**
	 * SQLite: fail with {@link SessionReadConflictError} unless the bytes a
	 * chunked read yielded (`read`, from `fromByte`) are bytes of a state the
	 * database committed and still stored there, and, for a read from inside
	 * the title slot, with the title it gave, and for a read asked for the
	 * session's first bytes, with those bytes, when the database or this
	 * client's writes of `path` moved since the read took `read.mark` (see
	 * {@link #sqliteMark}). A check pass then reads exactly that range again,
	 * with the checks of every page, and must give as many bytes with the same
	 * SHA-256 (and that title), or the read is a conflict at once.
	 *
	 * A check pass vouches for those bytes only when the mark held still while
	 * it read them: then no other connection committed and this client wrote
	 * nothing from before its first statement to after its last, so its
	 * statements read one committed state, which holds them. A pass during
	 * which the mark moved may have read a mix of states, and a writer that
	 * rewrites the parts between its pages as it did between the read's makes
	 * it read the read's own mix again (the parts keep their rowids, so no page
	 * check sees it), so its match proves nothing. The first pass reads as the
	 * read did, each statement in a turn of its own on the call queue, and
	 * holds no lock between them. When the mark moved during it, the second
	 * reads the range in one read transaction (a deferred `BEGIN`,
	 * {@link #sqliteTransaction}), so every statement of it reads the state its
	 * first one read, whatever another connection commits meanwhile: a writer
	 * in another process waits for it (busy timeout), as for any reader of the
	 * file, which is why only a pass after one that saw writers takes it. The
	 * second pass also takes the mark at its first statement and after its
	 * last, in that transaction, and a mark that moved there (a client whose
	 * `BEGIN` does not hold its statements to one state) is a read conflict.
	 * So a read end runs at most two check passes and never passes on the
	 * match of a pass during which the mark moved.
	 *
	 * In rollback-journal mode the shared lock of that transaction makes every
	 * writer of the file wait, one of another session included, so the second
	 * pass holds it for at most {@link SQL_READ_RETRY_HOLD_MS}: a pass that has
	 * not read the range by then, whether its statements are slow or the
	 * process stalls between them, is abandoned (it sends no further
	 * statement), the transaction is rolled back at once, and the read fails
	 * with {@link SessionReadConflictError}, which its caller reads again. The
	 * bound is checked before each statement of the pass, the closing mark
	 * included, and again once that mark comes back, and a timer ends a pass
	 * whose statement does not come back. A statement already running when
	 * the bound passes cannot be cut short: a client that runs it on this
	 * thread (Bun's SQLite does) holds the lock and the timer until it
	 * returns, and a writer that waits longer than its busy timeout fails
	 * meanwhile. The check after the closing mark still makes such a pass a
	 * read conflict, rolled back, never a committed answer. A statement of
	 * the pass that fails past the bound answers the same way, whichever
	 * statement it is: the failure of a pass the store has abandoned says
	 * nothing of the session, so it leaves the read as a read conflict, with
	 * the store's own failure as its cause. A failure within the bound is
	 * the store's to report, and reaches the caller as it is.
	 */
	async #confirmChunks(path: string, fromByte: number, read: ChunksPass): Promise<void> {
		const before = await this.#exclusive(() => this.#sqliteMark(path));
		if (before === read.mark) return;
		const yieldedHash = read.hash?.digest("hex");
		const titled = fromByte < SESSION_TITLE_SLOT_BYTES;
		// One check pass; in `snapshot`, the read transaction of the second, when it has one, for as long as `hold` lets it.
		const check = async (snapshot?: SqlSessionStorageTransaction, hold?: ChunksPass["hold"]): Promise<void> => {
			const checked: ChunksPass = {
				yielded: 0,
				first: 0,
				next: 0,
				sources: 0,
				leadBytes: read.leadBytes,
				snapshot,
				hold,
			};
			let stored: { hash: string; bytes: number };
			try {
				stored = await digestStream(this.#readPass(path, fromByte, checked, read.yielded));
			} catch (err) {
				// The session is gone: what the read yielded is no longer all there.
				if (isEnoent(err)) throw new SessionReadConflictError(path);
				throw err;
			}
			if (stored.bytes !== read.yielded || stored.hash !== yieldedHash) throw new SessionReadConflictError(path);
			if (read.lead && !checked.lead?.equals(read.lead)) throw new SessionReadConflictError(path);
			const { title } = checked;
			if (
				titled &&
				(title?.title !== read.title?.title ||
					title?.source !== read.title?.source ||
					title?.updatedAt !== read.title?.updatedAt)
			) {
				throw new SessionReadConflictError(path);
			}
		};
		await check();
		// The mark held still: the pass read one committed state, and it holds what the read yielded.
		if ((await this.#exclusive(() => this.#sqliteMark(path))) === before) return;
		// It moved: the pass may have read the read's mix again. Once more, every statement reading one state, holding
		// the read transaction, which every writer of the file waits for, for at most SQL_READ_RETRY_HOLD_MS.
		await this.#sqliteTransaction("BEGIN", async () => {
			const hold = { path, until: performance.now() + SQL_READ_RETRY_HOLD_MS, expired: false };
			let timer: ReturnType<typeof setTimeout> | undefined;
			const expired = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					hold.expired = true;
					reject(new SessionReadConflictError(path));
				}, SQL_READ_RETRY_HOLD_MS);
			});
			const checking = (async () => {
				const opened = await this.#sqliteMark(path);
				await check(this.#client, hold);
				// The closing mark is a statement of the pass like the others: none is sent past the bound, and one that
				// comes back past it (a statement that ran on, which JavaScript cannot cut short) fails the pass too.
				if (pastHold(hold)) throw new SessionReadConflictError(path);
				const closed = await this.#sqliteMark(path);
				if (pastHold(hold) || closed !== opened) throw new SessionReadConflictError(path);
			})().catch((err: unknown) => {
				// Past the bound the pass is abandoned, so how it ended says nothing: a statement of it that failed then,
				// the closing mark or any page, leaves the read a read conflict, never the store's own error. Within the
				// bound the pass still stands, and its failure is the read's answer.
				if (pastHold(hold) && !(err instanceof SessionReadConflictError)) {
					throw new SessionReadConflictError(path, { cause: err });
				}
				throw err;
			});
			// A pass abandoned at the bound ends on its own, after the transaction was rolled back: its end answers no one.
			checking.catch(() => undefined);
			try {
				await Promise.race([checking, expired]);
			} finally {
				clearTimeout(timer);
			}
		});
	}

	/**
	 * MySQL: fail with {@link SessionReadConflictError} unless the database
	 * computes `digest`, the digest of what a chunked read yielded, over what
	 * it holds now (`query`, `DialectQueries.readChunksDigest`). It reads on
	 * the client, never in a read's snapshot transaction (see
	 * {@link #inReadSnapshot}).
	 */
	async #confirmChunksDigest(path: string, digest: Buffer, query: Statement, values: StatementValues): Promise<void> {
		const [stored] = (await this.#exclusive(() => this.#readOne("readChunks", query, values))) as ChunksDigestRow[];
		if (stored?.digest !== digest.toString("hex").toUpperCase()) throw new SessionReadConflictError(path);
	}

	/**
	 * {@link SessionStorageBackend.readCover}: `DialectQueries.readCover`, one statement, whose rows give the size,
	 * the time, the title and each item's digest the server computed; on SQLite each item's bytes, which the client
	 * digests here as a read digests what it fetched ({@link partDigest}). SQLite reads the parts in pages of
	 * `DialectQueries.readCoverParts`, after that statement and in one read transaction with it (a deferred `BEGIN`,
	 * {@link #sqliteTransaction}), so every page reads the state the statement read, as one statement does. Each
	 * page is the next {@link PAGE_SPAN_BYTES} of the session from where the last one stopped, cut from the parts
	 * that hold them, so no page returns more than that many bytes whatever length a part has (a line appended
	 * alone is one part of its own length): a longer part comes back in slices, which go to one digest of it whole.
	 */
	async readCover(
		path: string,
		fromByte: number,
		headBytes: number,
	): Promise<(SessionStoredCover & { mtimeMs: number }) | null> {
		const { row_from, take } = readFromBounds(fromByte, undefined);
		const pages = this.#q.readCoverParts;
		const read = async (): Promise<(SessionStoredCover & { mtimeMs: number }) | null> => {
			const values = { path, offset: fromByte, row_from, take, lead: headBytes };
			const rows = (await this.#readOne("readCover", this.#q.readCover, values)) as CoverRow[];
			let session: CoverRow | undefined;
			const items: SessionCoverItem[] = [];
			const add = (kind: "h" | "r", offset: CoverRow["o"], stored: CoverRow["d"]): void => {
				const at = rowCount(offset, "readCover.o");
				const value = typeof stored === "string" ? Buffer.from(stored, "utf8") : (stored ?? new Uint8Array(0));
				const digest =
					this.#adapter === "sqlite"
						? partDigest(at, value).toString("hex")
						: Buffer.from(value).toString("utf8").toLowerCase();
				items.push({ kind, at, digest });
			};
			for (const row of rows) {
				if (row.k === "s") session = row;
				else add(row.k === "h" ? "h" : "r", row.o, row.d);
			}
			if (!session) return null;
			const size = this.#measured(path, session.byte_len, "readCover.byte_len");
			// SQLite: the parts from the one the read starts at (the session row's `o`) to the size, page by page; each
			// page from the part that holds its first byte (`first`). The slices of a part go to one digest of its
			// bytes, as a chunked read's slices of it do.
			if (pages && fromByte < size) {
				let first = Math.max(0, rowInteger(session.o, "readCover.o", CLIENT_COLUMN_NOT_A_COUNT, -1));
				let part: { at: number; digest: Bun.CryptoHasher } | undefined;
				const close = (): void => {
					if (part) items.push({ kind: "r", at: part.at, digest: part.digest.digest("hex") });
				};
				for (let from = first; from < size; from += PAGE_SPAN_BYTES) {
					const end = Math.min(from + PAGE_SPAN_BYTES, size);
					const slices = (await this.#readOne("readCover", pages, { path, first, from, end })) as CoverSliceRow[];
					for (const slice of slices) {
						const at = rowCount(slice.start_offset, "readCoverParts.start_offset");
						if (part?.at !== at) {
							close();
							part = { at, digest: partHasher(at) };
							first = at;
						}
						part.digest.update(slice.content ?? new Uint8Array(0));
					}
				}
				close();
			}
			return {
				size,
				mtimeMs: rowTime(session.mtime_ms ?? 0, "readCover.mtime_ms"),
				title: rowTitle(session),
				items,
			};
		};
		return pages ? this.#sqliteTransaction("BEGIN", read) : this.#exclusive(read);
	}

	#unmeasured(path: string): Error {
		return new StoreError(
			`${this.#table} row ${JSON.stringify(path)} has no byte_len; ` +
				`run the byte_len backfill in ${SCHEMA_DOCS}.`,
		);
	}

	/**
	 * The `byte_len` a statement read from `path`'s row in `column`: refused with the backfill's name when the row
	 * holds `NULL`, a row no build measured, and by {@link rowCount} when the client answers anything else that is no
	 * size, a column it dropped included. Read as `NaN`, a dropped size made a chunked read answer no bytes and a
	 * window read answer a size of `NaN`, and no check after it could tell.
	 */
	#measured(path: string, byteLen: unknown, column: string): number {
		if (byteLen === null) throw this.#unmeasured(path);
		return rowCount(byteLen, column);
	}

	async writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
		spend?: SessionSpend,
		expectedBody?: SessionBodyFingerprint,
		expectedAncestors?: readonly SessionAncestorCondition[],
		sessionId?: string,
	): Promise<void> {
		const bytes = Buffer.from(content, "utf8");
		// The blobs this content names land first, behind this session's earlier images only (see SqlBlobTier). One
		// whose write's repairs are spent ends that land's pass, so this write is rejected for a named blob the pass
		// did not try.
		const named = namedBlobHashes(content);
		await this.blobs.land(named, this.blobOrder(path));
		const fences = this.#fencesOf([path]);
		await this.#awaitClaims(fences);
		const sid = this.#ids ? storedSessionId(content) : undefined;
		await this.#withBlobRefs(path, named, allowGone =>
			this.#fencedTransaction("writeFull", fences, async transaction => {
				this.#wrote(path);
				await this.#replaceRow(
					transaction,
					path,
					mtimeMs,
					title,
					bytes.byteLength,
					expectedSize,
					expectedBody,
					expectedAncestors,
					sessionId,
				);
				// A created session also drops parts orphaned under its path.
				await this.#replaceParts(transaction, path, bytes);
				await this.#setIdRow(transaction, path, sid);
				await this.#setSpendRow(transaction, path, mtimeMs, spend);
				// The content is replaced whole, and so are its references: dropped only after the blob rows' locks.
				await this.#addRefs(transaction, path, named, allowGone, true);
				await this.#refuseCaptured(transaction, [path]);
			}),
		);
	}

	/**
	 * {@link writeFull} from a stream. The parts go in under a staging path,
	 * `<staging prefix><epoch ms>-<id>` (see {@link #stagingPrefix}),
	 * {@link STAGING_PARTS_PER_TRANSACTION} per transaction; then one
	 * transaction checks the session's size, deletes the path's staging sets
	 * older than {@link STALE_STAGING_MS} (a dead writer's), checks that every
	 * staged byte is still there (a staging set another writer removed is a
	 * conflict), and swaps the staged parts in for the session's. Staging parts
	 * have no row, so no listing or index sees them. On failure it removes its
	 * own. Each of these transactions writes under `path`'s lease, as
	 * {@link writeFull}'s one transaction does: behind the claim fence, so the
	 * swap commits only while this store may write the session.
	 */
	async writeFullStream(
		path: string,
		chunks: AsyncIterable<Uint8Array>,
		byteLength: number,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
		spend?: SessionSpend,
		sessionId?: string,
	): Promise<void> {
		const now = Date.now();
		const prefix = this.#stagingPrefix(path);
		const stagingAt = (epochMs: number): string => `${prefix}${String(epochMs).padStart(STAGING_EPOCH_DIGITS, "0")}`;
		const staging = `${stagingAt(now)}-${Snowflake.next()}`;
		const fences = this.#fencesOf([path]);
		const fenced = async (work: (transaction: SqlSessionStorageTransaction) => Promise<void>): Promise<void> => {
			await this.#awaitClaims(fences);
			await this.#fencedTransaction("writeFullStream", fences, work);
		};
		try {
			let staged = 0;
			let batch: Array<{ offset: number; content: string }> = [];
			// The blobs the content names, as writeFull finds them in its whole text.
			const named = new StreamedBlobHashes();
			// The content's head, as much of it as the id row rule reads (see storedSessionId).
			let head = "";
			const insertBatch = async (): Promise<void> => {
				const parts = batch;
				batch = [];
				await fenced(async transaction => {
					for (const part of parts) {
						await run(transaction, this.#q.insertPart, { path: staging, ...part, now: Date.now() });
					}
				});
			};
			for await (const part of utf8Parts(chunks, PART_BYTES)) {
				named.add(part.text);
				if (this.#ids && head.length < SESSION_HEADER_PREFIX_BYTES) {
					head += part.text.slice(0, SESSION_HEADER_PREFIX_BYTES - head.length);
				}
				batch.push({ offset: staged, content: part.text });
				staged += part.byteLength;
				if (batch.length === STAGING_PARTS_PER_TRANSACTION) await insertBatch();
			}
			if (batch.length > 0) await insertBatch();
			if (staged !== byteLength) {
				throw new StoreError(`a full write of ${path} streamed ${staged} bytes, not ${byteLength}`);
			}
			// As in writeFull, the blobs this content names land first (see SqlBlobTier), and one whose write's
			// repairs are spent ends that land's pass.
			await this.blobs.land(named.hashes, this.blobOrder(path));
			const sid = this.#ids ? storedSessionId(head) : undefined;
			await this.#withBlobRefs(path, named.hashes, allowGone =>
				fenced(async transaction => {
					this.#wrote(path);
					// The session's size as this write finds it under the row lock: the
					// size check's, or, for a write without one, read here.
					const sessionSize = expectedSize === undefined ? await this.#lockSize(transaction, path) : expectedSize;
					await this.#replaceRow(
						transaction,
						path,
						mtimeMs,
						title,
						byteLength,
						expectedSize,
						undefined,
						undefined,
						sessionId,
					);
					await this.#deleteStaging(transaction, prefix, stagingAt(now - STALE_STAGING_MS));
					const stagedParts = (await run(transaction, this.#q.stagedBytes, { path: staging })) as StagedPartRow[];
					const found = stagedParts.reduce((total, part) => total + rowCount(part.len, "stagedBytes.len"), 0);
					// A delete or rename of the session deleted this write's staging parts after they were written.
					if (found !== byteLength) throw new SessionWriteConflictError(path, sessionSize, sessionSize);
					await this.#deleteParts(transaction, path);
					// As a rename moves `src`'s parts (see #moveOnce), only when there are some: on MySQL an update
					// that finds no row still locks a gap.
					if (stagedParts.length > 0) await run(transaction, this.#q.renameParts, { src: staging, dst: path });
					await this.#setIdRow(transaction, path, sid);
					await this.#setSpendRow(transaction, path, mtimeMs, spend);
					// As in writeFull, the content is replaced whole, and so are its references: dropped only after
					// the blob rows' locks.
					await this.#addRefs(transaction, path, named.hashes, allowGone, true);
					await this.#refuseCaptured(transaction, [path]);
				}),
			);
		} catch (err) {
			try {
				await fenced(transaction => this.#deleteParts(transaction, staging));
			} catch {
				// The write's own failure is the one to report; the path's next full write removes this set once it is stale.
			}
			throw err;
		}
	}

	/**
	 * Lock `path`'s row for a full write and give it the new metadata: insert
	 * it when `expectedSize` is null (a conflict when it exists), otherwise
	 * check its `byte_len` against `expectedSize` when given, and that the
	 * bytes it holds name no other session than `sessionId`, the session the
	 * caller writes ({@link #checkSameSession}; a caller that replaces a path
	 * with another session's content passes none), then upsert it.
	 */
	async #replaceRow(
		transaction: SqlSessionStorageTransaction,
		path: string,
		mtimeMs: number,
		title: SessionTitleUpdate | undefined,
		byteLength: number,
		expectedSize: number | null | undefined,
		expectedBody?: SessionBodyFingerprint,
		expectedAncestors?: readonly SessionAncestorCondition[],
		sessionId?: string,
	): Promise<void> {
		const row = {
			path,
			mtime: mtimeMs,
			title: title?.title ?? null,
			title_source: title?.source ?? null,
			title_updated_at: title?.updatedAt ?? null,
			len: byteLength,
		};
		const destination = { path, size: expectedSize, fingerprint: expectedBody };
		const checks = expectedAncestors?.length
			? [...expectedAncestors, destination].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
			: [destination];
		// Lock in path order before the first consistent body read fixes MySQL's repeatable-read snapshot.
		for (const check of checks) {
			if (check.size === null) {
				const result = await run(transaction, this.#q.insertRowIfMissing, row);
				const inserted = this.#adapter === "mysql" ? result.affectedRows === 1 : result.length === 1;
				if (!inserted) throw new SessionWriteConflictError(path, null, await this.#lockSize(transaction, path));
			} else if (check.size !== undefined || expectedAncestors?.length) {
				const actual = await this.#lockSize(transaction, check.path);
				if (check.size !== undefined && actual !== check.size) {
					throw new SessionWriteConflictError(check.path, check.size, actual);
				}
			}
		}
		for (const check of checks) {
			if (check.fingerprint && typeof check.size === "number") {
				await this.#assertLockedBody(transaction, check.path, check.size, check.fingerprint);
			}
		}
		// The caller's own session, checked after the locks and with the body reads: another writer may have put
		// another session's journal at the path, of the length this write expects.
		if (typeof expectedSize === "number") await this.#checkSameSession(transaction, path, sessionId, expectedSize);
		if (expectedSize !== null) await run(transaction, this.#q.upsertRow, row);
	}

	async #assertLockedBody(
		transaction: SqlSessionStorageTransaction,
		path: string,
		expectedSize: number,
		expectedBody: SessionBodyFingerprint,
	): Promise<void> {
		const rows = (await run(transaction, this.#q.readFull, { path })) as ContentRow[];
		const current = this.#fullReadFromRows(path, rows);
		if (
			!current ||
			sessionBodyDigest(current.text) !== expectedBody.digest ||
			current.title?.title !== expectedBody.title?.title ||
			current.title?.source !== expectedBody.title?.source ||
			current.title?.updatedAt !== expectedBody.title?.updatedAt
		) {
			throw new SessionWriteConflictError(path, expectedSize, expectedSize);
		}
	}

	/**
	 * Refuse ({@link SessionWriteConflictError}) a write of session
	 * `sessionId` checked at `size` when the bytes `path` holds start with a
	 * header naming another session ({@link storedHeaderNamesAnotherSession}):
	 * another writer put another session's journal at the path, of that
	 * length. The caller holds the session row's lock, which every writer of
	 * the bytes takes first, so this statement, after it in the same
	 * transaction, reads the committed head: PostgreSQL takes a snapshot per
	 * statement; on MySQL it is a plain consistent read, not a locking one, so
	 * at REPEATABLE READ it fixes the transaction's snapshot for every
	 * consistent read after it, the update's own read-back among them. That
	 * snapshot is taken under the row lock, so it holds the committed head
	 * and the committed row alike. The header is read from the
	 * bytes, not the id row, which is a hint and which no-ids mode lacks; a
	 * header that cannot be read refuses nothing.
	 *
	 * The rule reads the whole header window, the first
	 * {@link SESSION_HEADER_PREFIX_BYTES} of the `size` bytes the caller
	 * checked under the lock, as every read of these rows does
	 * ({@link tiledWindow}): a client that leaves out the session row or a part
	 * that holds the header, answers a row short or past its bytes, or moves a
	 * part, is refused by name, and the write with it, rather than let the
	 * write replace a header it never saw.
	 */
	async #checkSameSession(
		transaction: SqlSessionStorageTransaction,
		path: string,
		sessionId: string | undefined,
		size: number,
	): Promise<void> {
		if (sessionId === undefined) return;
		const rows = (await run(transaction, this.#q.readSlices, {
			path,
			prefix: SESSION_HEADER_PREFIX_BYTES,
			suffix: 0,
		})) as SliceRow[];
		let session = false;
		const pieces: Array<{ at: number; bytes: Uint8Array }> = [];
		for (const row of rows) {
			// With no suffix the statement reads no tail: its rows are the session row (kind 0) and the parts of the
			// prefix (kind 1). Each row holds the bytes of the prefix its own count says it holds ({@link windowRowBytes}).
			const kind = rowKind(row.kind, "readSlices.kind", 1);
			if (kind === 0 && session) columnRefused(CLIENT_ROWS_OVERLAP, "readSlices.kind");
			if (kind === 0) session = true;
			pieces.push({
				at: kind === 0 ? 0 : rowCount(row.start_offset, "readSlices.start_offset"),
				bytes:
					windowRowBytes(row.head, rowCount(row.head_want, "readSlices.head"), "readSlices.head") ?? EMPTY_BYTES,
			});
		}
		const prefix = tiledWindow(pieces, 0, Math.min(SESSION_HEADER_PREFIX_BYTES, size), "readSlices.head");
		const found = storedHeaderNamesAnotherSession(utf8DecoderKeepingBom.decode(prefix), sessionId);
		if (found !== undefined) throw new SessionWriteConflictError(path, size, size, found);
	}

	/**
	 * C1.1: refuse the change this transaction made to `paths` while one of them has a live capture reservation (its
	 * expiry ahead of the database clock), with {@link SessionCaptureReservedError}; the throw rolls it all back. It
	 * runs last, under the change's row locks: a reservation committed before them is read here (on MySQL by a locking
	 * read, which reads the latest committed rows), and one made after waits on them (`reserveCapture` locks the row
	 * first), then finds the source changed. Until `<t>_capt` is found, it looks for the table first: a store that
	 * never used the tree ledger has none, and then no reservation exists.
	 */
	async #refuseCaptured(transaction: SqlSessionStorageTransaction, paths: readonly string[]): Promise<void> {
		const unique = [...new Set(paths)].sort();
		if (unique.length === 0) return;
		const name = `${this.#table}_capt`;
		if (!this.#capturesSeen) {
			const look =
				this.#adapter === "sqlite"
					? "SELECT name FROM sqlite_master WHERE type = 'table' AND name = @name"
					: this.#adapter === "postgres"
						? "SELECT 1 AS present WHERE pg_catalog.to_regclass(@name) IS NOT NULL"
						: "SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = @name";
			const relation = this.#adapter === "postgres" ? this.#relation(name) : name;
			if ((await run(transaction, statement(this.#adapter, look), { name: relation })).length === 0) return;
			this.#capturesSeen = true;
		}
		const lock = this.#adapter === "mysql" ? " LOCK IN SHARE MODE" : "";
		for (const batch of batches(unique, BLOB_READ_BATCH)) {
			const list = batch.map((_path, index) => `@p${index}`).join(", ");
			const live = statement(
				this.#adapter,
				`SELECT path FROM ${this.#relation(name)} WHERE path IN (${list}) ` +
					`AND expires_ms > ${databaseNowMs(this.#adapter)}${lock}`,
			);
			const [row] = (await run(transaction, live, listValues("p", batch))) as Array<{ path: string }>;
			if (row) throw new SessionCaptureReservedError(String(row.path));
		}
	}

	/**
	 * Renew the capture reservation `token` of `path` each heartbeat, until it is released. The renewal needs a row
	 * that has not expired on the database clock, so a renewal that arrives late never revives one (C1.1); the read
	 * that follows it, in the same transaction, finds the reservation gone and ends the capture. A renewal that
	 * fails, or never runs, records nothing: the reservation then lapses `expiryMs` after the last one that did, and
	 * {@link SqlTreeBackend.captureHeld} answers for that.
	 */
	#beatCapture(captures: string, path: string, token: string): void {
		const renew = statement(
			this.#adapter,
			`UPDATE ${captures} SET expires_ms = ${databaseNowMs(this.#adapter)} + ${Math.trunc(this.#expiryMs)} ` +
				`WHERE path = @path AND token = @token AND expires_ms > ${databaseNowMs(this.#adapter)}`,
		);
		const live = statement(
			this.#adapter,
			`SELECT token FROM ${captures} WHERE path = @path AND token = @token ` +
				`AND expires_ms > ${databaseNowMs(this.#adapter)}`,
		);
		const timer = setInterval(() => {
			let held = true;
			this.#transaction("tree.write", async transaction => {
				await run(transaction, renew, { path, token });
				held = (await run(transaction, live, { path, token })).length === 1;
			})
				.then(() => {
					if (held) {
						const beat = this.#captureBeats.get(token);
						if (beat) beat.lastRenewMs = Date.now();
					} else this.#captureLost.add(token);
				})
				.catch(() => {
					// A renewal that fails records no renewal, so the reservation lapses with its expiry.
				});
		}, this.#heartbeatMs);
		timer.unref?.();
		this.#captureBeats.set(token, { path, timer, lastRenewMs: Date.now() });
	}

	async #lockSize(transaction: SqlSessionStorageTransaction, path: string): Promise<number | null> {
		const rows = (await run(transaction, this.#q.lockSize, { path })) as SizeRow[];
		const row = rows[0];
		return row ? this.#measured(path, row.byte_len, "lockSize.byte_len") : null;
	}

	/**
	 * Replace `path`'s parts with `bytes`, as parts of at most
	 * {@link PART_BYTES}, each ending on a UTF-8 character boundary. On SQLite
	 * the new parts take rowids counting up, exactly in a `bigint`, from the
	 * first one free above every part's and the clock's floor, read before the
	 * old ones go, so none takes the rowid of a part it replaces. A part the
	 * count would take past {@link SQLITE_MAX_ROWID}, and every part when the
	 * largest rowid is that already, goes in with none, for SQLite to pick
	 * (see `DialectQueries.partRowids`).
	 */
	async #replaceParts(transaction: SqlSessionStorageTransaction, path: string, bytes: Buffer): Promise<void> {
		const rowids = this.#q.partRowids;
		const [first] = rowids ? ((await run(transaction, rowids.next, { now: Date.now() })) as RowidRow[]) : [];
		const next = first?.next_rowid;
		let rowid = typeof next === "string" ? BigInt(next) : undefined;
		await this.#deleteParts(transaction, path);
		for (let start = 0; start < bytes.byteLength;) {
			const end = utf8PartEnd(bytes, start, PART_BYTES);
			await run(transaction, rowids ? rowids.insert : this.#q.insertPart, {
				path,
				offset: start,
				content: bytes.toString("utf8", start, end),
				rowid: rowid !== undefined && rowid <= SQLITE_MAX_ROWID ? rowid++ : null,
			});
			start = end;
		}
	}

	/**
	 * Rejects with `ENOENT`, writing nothing, when the table holds no row at
	 * `path` as the update runs; on MySQL also when the update changes no row
	 * and the row read after it does not hold every value the update set. With
	 * `expectedSize`, a store that claims sessions first checks the row's size
	 * under its lock, as an append does ({@link #checkAppendSize}), and that
	 * the bytes name no other session than `sessionId`
	 * ({@link #checkSameSession}), and rejects with
	 * {@link SessionWriteConflictError}, writing nothing, when another writer
	 * changed the session since the title was decided, or put another session
	 * at the path. A spend summary valid for the row before the update is
	 * valid after it, judged by the row's size and time from before the update
	 * as the update proved them. On PostgreSQL the update answers them itself
	 * ({@link SpendQueries.updateTitleReturning}). On SQLite they are read in
	 * the transaction, before the update, and on MySQL before the transaction
	 * (so that no consistent read of this method's own fixes its REPEATABLE
	 * READ snapshot before the update, see the read after it); the update then
	 * runs only while the row still holds them
	 * ({@link SpendQueries.updateTitleIf}), and unconditionally when it does
	 * not, carrying no summary. A summary bound to them takes the new time
	 * ({@link #carrySpend}).
	 */
	async updateSessionTitle(
		path: string,
		title: SessionTitleUpdate,
		mtimeMs: number,
		expectedSize?: number,
		sessionId?: string,
	): Promise<void> {
		const fences = this.#fencesOf([path]);
		await this.#awaitClaims(fences);
		const values = {
			path,
			title: title.title ?? null,
			title_source: title.source ?? null,
			title_updated_at: title.updatedAt,
			mtime: mtimeMs,
		};
		const stateIn = async (executor: SqlSessionStorageTransaction): Promise<IndexRow | undefined> =>
			((await run(executor, this.#q.loadPaths(1), listValues("p", [path]))) as IndexRow[])[0];
		const before =
			this.#spend && this.#adapter === "mysql" ? await this.#read("updateSessionTitle", stateIn) : undefined;
		await this.#fencedTransaction("updateSessionTitle", fences, async transaction => {
			await this.#checkAppendSize(transaction, path, expectedSize, sessionId);
			const updated = (result: SqlSessionStorageResult): boolean =>
				this.#adapter === "mysql" ? result.affectedRows === 1 : result.length === 1;
			const returning = this.#spend ? this.#q.spend.updateTitleReturning : undefined;
			let state: IndexRow | undefined;
			let unchanged = false;
			if (returning) {
				// PostgreSQL: the update itself answers the row's size and time from before it, under its lock.
				[state] = (await run(transaction, returning, values)) as IndexRow[];
				if (!state) throw enoent(path);
				unchanged = true;
			} else {
				if (this.#spend) state = this.#adapter === "mysql" ? before : await stateIn(transaction);
				unchanged =
					state !== undefined &&
					updated(
						await run(transaction, this.#q.spend.updateTitleIf, {
							...values,
							old_mtime: rowTime(state.mtime_ms, "updateTitle.mtime_ms"),
							old_len: state.byte_len,
						}),
					);
			}
			if (!unchanged && !updated(await run(transaction, this.#q.updateTitle, values))) {
				// MySQL reports `affectedRows: 0` both for no row and for a matched row the update left as it was (the
				// same title, source, time and `mtime_ms`), so only a read tells them apart. A row the read finds may be
				// one another client created after the update matched none (no gap lock holds that insert back at READ
				// COMMITTED): only a row that holds every value the update set counts as stored. At REPEATABLE READ this
				// is a consistent read of the transaction's snapshot, which is not always fixed here: a checked update's
				// header read (`#checkSameSession`) is a plain read before the update, and fixes it first. Either way the
				// snapshot is taken while this transaction holds the session row's lock (the size read and the update
				// both lock it), which every writer of the row takes first, so no other writer changed the row between
				// that snapshot and this read; it is the row the update matched, as committed, and the check holds at
				// either level.
				const [row] =
					this.#adapter === "mysql" ? ((await run(transaction, this.#q.titleRow, { path })) as TitleRow[]) : [];
				const stored =
					row !== undefined &&
					row.title === values.title &&
					row.title_source === values.title_source &&
					row.title_updated_at === values.title_updated_at &&
					rowTime(row.mtime_ms, "titleRow.mtime_ms") === mtimeMs;
				// The throw rolls the transaction back.
				if (!stored) throw enoent(path);
			}
			if (state) await this.#carrySpend(transaction, path, unchanged ? state : undefined, mtimeMs);
			await this.#refuseCaptured(transaction, [path]);
		});
	}

	async append(
		path: string,
		line: string,
		mtimeMs: number,
		expectedSize?: number,
		spend?: SessionSpend,
	): Promise<void> {
		const summary = this.#spendSummary(spend);
		const values = { path, content: line, mtime: mtimeMs, len: Buffer.byteLength(line, "utf8") };
		// The blobs this line names land first, behind this session's earlier images only (see SqlBlobTier). One
		// whose write's repairs are spent ends that land's pass, so this write is rejected for a named blob the pass
		// did not try.
		const named = namedBlobHashes(line);
		await this.blobs.land(named, this.blobOrder(path));
		const fences = this.#fencesOf([path]);
		await this.#awaitClaims(fences);
		await this.#withBlobRefs(path, named, allowGone =>
			this.#appendTransaction("append", fences, async transaction => {
				if (this.#adapter === "postgres") {
					// A line appended alone is one part of its own length.
					const parts = values.len > 0 ? [{ offset: 0, content: line }] : [];
					await this.#pgAppendRows(transaction, {
						path,
						parts,
						len: values.len,
						mtimeMs,
						expectedSize,
						summary,
						named,
						allowGone,
						head: () => line,
					});
					return;
				}
				this.#wrote(path);
				await this.#checkAppendSize(transaction, path, expectedSize);
				// On SQLite the part's rowid comes from the clock read here, after any delete it follows (see partRowids).
				const answers: SqlSessionStorageResult[] = [];
				for (const query of this.#q.append)
					answers.push(await run(transaction, query, { ...values, now: Date.now() }));
				// The id row rule: a line that lands at offset 0, or completes the header line, names the file's row.
				if (this.#ids && values.len > 0) {
					const landed = await this.#appendedAt(transaction, path, values.len, expectedSize, answers[0]);
					if (landed !== undefined) await this.#idRowOfAppend(transaction, path, landed, line);
				}
				// The spend summary, after the row grew: an append without one leaves the row, its time now another.
				if (summary !== undefined) await this.#upsertSpend(transaction, path, mtimeMs, summary);
				await this.#addRefs(transaction, path, named, allowGone);
			}),
		);
	}

	/**
	 * PostgreSQL's append statement ({@link DialectQueries.pgAppend}), the
	 * second round trip of an append's or a batch's transaction (see
	 * {@link #appendTransaction}): the parts go in from the session's old
	 * length, after the size check of a store that claims sessions, with the
	 * id row of bytes that land at offset 0 (the session id their header
	 * names is read here only where the caller expected them there:
	 * `expectedSize` 0) or of bytes that complete the header line, and the
	 * references of the blobs of `named` that the table holds. The statement
	 * carries the parts from the first while they and the named hashes take
	 * at most {@link #pgStatementBytes}, and at most the largest rung of
	 * {@link PG_APPEND_RUNGS}, in the slots of the smallest rung that holds
	 * them; the parts past those go in after it, each in a statement of its
	 * own. Where the statement's snapshot did not hold the session row it
	 * locked (`stale`), or it could not read the header as the rule does, or
	 * the bytes landed at offset 0 unexpected (`undecided`), the id row rule
	 * runs after it, in statements of its own ({@link #idRowOfAppend}).
	 * Throws, so the transaction rolls back: {@link SessionWriteConflictError}
	 * when the size check found another size, as {@link #checkAppendSize}
	 * does, and {@link BlobsGoneError} for a blob of this store's that a
	 * delete took, unless `allowGone`, as {@link #addRefs} does.
	 */
	async #pgAppendRows(transaction: SqlSessionStorageTransaction, append: PgAppend): Promise<void> {
		const { path, parts, len, expectedSize, named } = append;
		const build = this.#q.pgAppend;
		if (!build) throw new StoreError("a PostgreSQL append statement on another engine");
		const values: Record<string, string | number | boolean | readonly string[] | null> = {
			path,
			mtime: append.mtimeMs,
			len,
			expected: this.#gate !== undefined && expectedSize !== undefined ? expectedSize : null,
			hashes: [...named],
		};
		if (append.summary !== undefined) values.summary = append.summary;
		if (this.#ids) {
			values.sid_read = len > 0 && expectedSize === 0;
			values.sid = values.sid_read ? (storedSessionId(append.head()) ?? null) : null;
		}
		// The parts the statement carries: from the first, whose bytes hold the header window, while they fit.
		const largest = PG_APPEND_RUNGS[PG_APPEND_RUNGS.length - 1];
		let carried = 0;
		let bound = named.size * PG_HASH_BOUND_BYTES;
		while (carried < parts.length && carried < largest) {
			const bytes = (parts[carried + 1]?.offset ?? len) - (parts[carried]?.offset ?? 0);
			if (carried > 0 && bound + bytes > this.#pgStatementBytes) break;
			bound += bytes;
			carried++;
		}
		const rung = PG_APPEND_RUNGS.find(count => count >= carried) ?? largest;
		for (let n = 0; n < rung; n++) {
			const part = n < carried ? parts[n] : undefined;
			values[`o${n}`] = part?.offset ?? null;
			values[`c${n}`] = part?.content ?? null;
		}
		const [row] = (await run(
			transaction,
			build(rung, this.#ids, append.summary !== undefined),
			values,
		)) as PgAppendRow[];
		if (!row) throw new StoreError(`the append statement of ${path} returned no row`);
		if (row.byte_len === null) {
			throw new SessionWriteConflictError(
				path,
				expectedSize ?? null,
				row.size === null ? null : rowCount(row.size, "pgAppend.size"),
			);
		}
		// The parts the statement could not carry, after the row grew.
		const landed = rowCount(row.byte_len, "pgAppend.byte_len") - len;
		for (const part of parts.slice(carried)) {
			await run(transaction, this.#q.insertPart, { path, offset: landed + part.offset, content: part.content });
		}
		if (row.stale || row.undecided) await this.#idRowOfAppend(transaction, path, landed, append.head());
		this.#refsGone(path, named, new Set(row.locked ?? []), append.allowGone);
	}

	/**
	 * Where an append of `len` bytes to `path` landed, for the id row rule, in
	 * the append's transaction on SQLite and MySQL: SQLite's first statement
	 * returns the grown `byte_len` (`first`, see {@link DialectQueries.append}).
	 * MySQL's return nothing: on a store that claims sessions the size check
	 * before the append already read the size under the row lock and found
	 * `expectedSize` (see {@link #checkAppendSize}); on any other the size is
	 * read here, under the row lock the append took, one statement more.
	 * `undefined` when not known.
	 */
	async #appendedAt(
		transaction: SqlSessionStorageTransaction,
		path: string,
		len: number,
		expectedSize: number | undefined,
		first: SqlSessionStorageResult | undefined,
	): Promise<number | undefined> {
		if (this.#adapter === "sqlite") {
			const [row] = (first ?? []) as SizeRow[];
			return row ? this.#measured(path, row.byte_len, "append.byte_len") - len : undefined;
		}
		if (this.#gate && expectedSize !== undefined) return expectedSize;
		const size = await this.#lockSize(transaction, path);
		return size === null ? undefined : size - len;
	}

	/**
	 * The id row rule for `text`, appended to `path` from byte `at`, on SQLite
	 * and MySQL, and on PostgreSQL where the append's statement could not
	 * apply it (`stale` or `undecided`, see {@link DialectQueries.pgAppend}):
	 * from offset 0 it starts the file, and its head names the file's row;
	 * from inside the header window ({@link SESSION_HEADER_PREFIX_BYTES}
	 * bytes) it names the row when it completes the header line the bytes
	 * before it left incomplete, wherever it starts: a title slot appended
	 * alone, then the header, or a header line cut across appends. Both are
	 * read by {@link storedSessionHeader}, the rule every write uses. The rule
	 * reads the bytes before the append themselves, at most the window, after
	 * the session row's lock: bytes that already hold the whole header (a title
	 * slot's and a header's end) name the row as they are, and the new bytes
	 * change nothing. No count of them a client answers apart from those bytes
	 * decides it, since a count that disagreed with them would skip the rule.
	 * Past the window an append changes no row: a header line that long gives
	 * none.
	 */
	async #idRowOfAppend(
		transaction: SqlSessionStorageTransaction,
		path: string,
		at: number,
		text: string,
	): Promise<void> {
		if (at === 0) {
			await this.#setIdRow(transaction, path, storedSessionId(text));
			return;
		}
		if (at < 0 || at > SESSION_HEADER_PREFIX_BYTES) return;
		const rows = (await run(transaction, this.#q.readSlices, { path, prefix: at, suffix: 0 })) as SliceRow[];
		let session = false;
		const pieces: Array<{ at: number; bytes: Uint8Array }> = [];
		for (const row of rows) {
			// The same rule as every read of these rows. With no suffix the statement reads no tail, so its rows are
			// the session row (kind 0) and the parts of the prefix (kind 1), and any other kind is refused. Each row
			// holds the bytes of this prefix its own count says it holds, and a row that holds none of it may be
			// answered with nothing; a row that drops its count is refused ({@link rowCount}) — otherwise a client
			// could drop the count, answer short, and have the append write an id row for a header the file does
			// not hold.
			const kind = rowKind(row.kind, "readSlices.kind", 1);
			if (kind === 0 && session) columnRefused(CLIENT_ROWS_OVERLAP, "readSlices.kind");
			if (kind === 0) session = true;
			pieces.push({
				at: kind === 0 ? 0 : rowCount(row.start_offset, "readSlices.start_offset"),
				bytes:
					windowRowBytes(row.head, rowCount(row.head_want, "readSlices.head"), "readSlices.head") ?? EMPTY_BYTES,
			});
		}
		// The file holds `at` bytes before this append, and the rule reads all of them, in the order the file holds
		// them ({@link tiledWindow}): an append that cannot read the whole prefix — a client that left out the
		// session row or the part holding it, answered past it, or moved a part — refuses, and its transaction with
		// it, rather than decide the id row from a header it never saw.
		const prefix = tiledWindow(pieces, 0, at, "readSlices.head");
		// The file's bytes from offset 0, as a full write passes them to the rule: a leading U+FEFF stays.
		const before = utf8DecoderKeepingBom.decode(prefix);
		if (storedSessionHeader(before) !== undefined) return;
		const header = storedSessionHeader(before + text.slice(0, SESSION_HEADER_PREFIX_BYTES));
		if (header !== undefined) await this.#setIdRow(transaction, path, header.id);
	}

	/**
	 * The id row rule, for a write that set `path`'s bytes from offset 0 to
	 * bytes whose header names `sid` ({@link storedSessionId}): in the write's
	 * transaction, after `path`'s session row and parts, so a transaction takes
	 * an id row's lock only after the session row's (docs/session.md, "Races"),
	 * `path`'s row is set to `sid`, or, with no `sid`, deleted. A write that
	 * rolls back leaves the row as it was. Nothing in no-ids mode ({@link #ids}).
	 */
	async #setIdRow(transaction: SqlSessionStorageTransaction, path: string, sid: string | undefined): Promise<void> {
		if (!this.#ids) return;
		if (sid !== undefined) {
			await run(transaction, this.#q.ids.upsert, { path, sid });
			return;
		}
		for (const there of await this.#idRowsThere(transaction, [path])) {
			await run(transaction, this.#q.ids.delete, { path: there });
		}
	}

	/**
	 * Of `paths`, those whose id row a delete or a move may change: on MySQL
	 * and MariaDB those that have one, read without a lock
	 * ({@link IdQueries.rowsOf}) after the caller locked their session rows,
	 * which every writer of an id row takes first, so the look misses none;
	 * elsewhere all of them.
	 */
	async #idRowsThere(transaction: SqlSessionStorageTransaction, paths: readonly string[]): Promise<readonly string[]> {
		const look = this.#q.ids.rowsOf;
		if (!look) return paths;
		const there: string[] = [];
		for (const batch of batches(paths, BLOB_READ_BATCH)) {
			for (const row of (await run(transaction, look(batch.length), listValues("p", batch))) as PathRow[]) {
				there.push(row.path);
			}
		}
		return there;
	}

	/** The text a write keeps in `spend`'s row ({@link encodeSpendSummary}); none without the spend table or a summary it can hold. */
	#spendSummary(spend: SessionSpend | undefined): string | undefined {
		return this.#spend && spend !== undefined ? encodeSpendSummary(spend) : undefined;
	}

	/**
	 * Set `path`'s spend row to `summary`, bound to `mtimeMs`, the time the
	 * write gave the session row, in the write's transaction after the session
	 * row's lock or growth: every writer of a spend row holds its session row
	 * first (docs/session.md, "Races"), so no two contend for it.
	 */
	async #upsertSpend(
		transaction: SqlSessionStorageTransaction,
		path: string,
		mtimeMs: number,
		summary: string,
	): Promise<void> {
		await run(transaction, this.#q.spend.upsert, { path, summary, mtime: mtimeMs });
	}

	/**
	 * The spend row of a whole write of `path` at `mtimeMs`: `spend`'s summary,
	 * or, with none, no row, so no summary from before reads as valid. In the
	 * write's transaction, after the session row's lock and its parts.
	 */
	async #setSpendRow(
		transaction: SqlSessionStorageTransaction,
		path: string,
		mtimeMs: number,
		spend: SessionSpend | undefined,
	): Promise<void> {
		if (!this.#spend) return;
		const summary = this.#spendSummary(spend);
		if (summary !== undefined) await this.#upsertSpend(transaction, path, mtimeMs, summary);
		else await this.#deleteSpendRows(transaction, [path]);
	}

	/**
	 * The spend rows of `paths` ({@link SpendQueries.rowsOf}), each beside its
	 * session row's size and time, read without a lock after the caller locked
	 * those session rows.
	 */
	async #spendRows(transaction: SqlSessionStorageTransaction, paths: readonly string[]): Promise<SpendRow[]> {
		const rows: SpendRow[] = [];
		for (const batch of batches(paths, BLOB_READ_BATCH)) {
			rows.push(
				...((await run(transaction, this.#q.spend.rowsOf(batch.length), listValues("p", batch))) as SpendRow[]),
			);
		}
		return rows;
	}

	/**
	 * Delete the spend rows of `paths`, whose session rows the caller locked
	 * (or, on SQLite, which runs one writer at a time, holds), each by its
	 * key. On MySQL and MariaDB only the rows there are, read first
	 * ({@link #spendRows}): a delete that finds no row still locks a gap.
	 */
	async #deleteSpendRows(transaction: SqlSessionStorageTransaction, paths: readonly string[]): Promise<void> {
		let gone = [...new Set(paths)].sort();
		if (this.#adapter === "mysql") gone = (await this.#spendRows(transaction, gone)).map(row => row.path).sort();
		for (const batch of batches(gone, BLOB_READ_BATCH)) {
			await run(transaction, this.#q.spend.deleteOf(batch.length), listValues("p", batch));
		}
	}

	/**
	 * A title update's carry of `path`'s spend row: valid for the session row
	 * as it was before the update (`before`, the row's size and time, which the
	 * update proved the row held when it changed it, see
	 * {@link SpendQueries.updateTitleIf}), it takes the row's new time
	 * `mtimeMs`. A row that was not valid goes, and so does any row where the
	 * update could not prove what it changed (no `before`). Read after the
	 * update, without a lock: every writer of the row holds the session row
	 * first, as this update does.
	 */
	async #carrySpend(
		transaction: SqlSessionStorageTransaction,
		path: string,
		before: IndexRow | undefined,
		mtimeMs: number,
	): Promise<void> {
		const [row] = await this.#spendRows(transaction, [path]);
		if (!row) return;
		if (!before || boundSpend(row.summary, row.mtime, before.byte_len, before.mtime_ms) === undefined) {
			await run(transaction, this.#q.spend.deleteOf(1), listValues("p", [path]));
			return;
		}
		await run(transaction, this.#q.spend.setMtime, { path, mtime: mtimeMs });
	}

	/**
	 * A move's carry of the spend rows: `dst`'s goes (a replaced file's, or one
	 * left where no file is), then `src`'s, when it was valid for `src`'s
	 * session row before the move (`rows`, read under both rows' locks before
	 * the rename), moves to `dst` with its new time `mtimeMs`; one that was not
	 * valid goes. Only rows there are change.
	 */
	async #moveSpend(
		transaction: SqlSessionStorageTransaction,
		src: string,
		dst: string,
		rows: readonly SpendRow[],
		mtimeMs: number,
	): Promise<void> {
		const moving = rows.find(row => row.path === src);
		const gone = rows.filter(row => row.path === dst).map(row => row.path);
		if (moving && boundSpend(moving.summary, moving.mtime, moving.byte_len, moving.mtime_ms) === undefined) {
			gone.push(src);
		}
		for (const path of gone.sort()) await run(transaction, this.#q.spend.deleteOf(1), listValues("p", [path]));
		if (moving && !gone.includes(src)) await run(transaction, this.#q.spend.move, { src, dst, mtime: mtimeMs });
	}

	/**
	 * Reference `hashes` from `path` in a transaction of their own under the
	 * session's fence, as a transcript write does (see {@link #addRefs}): for a
	 * session written before the reference table, whose blobs the open wrote
	 * back, so a delete of another session keeps them.
	 */
	async addReferences(path: string, hashes: readonly string[]): Promise<void> {
		await this.awaitOpening();
		const named = new Set(hashes);
		const fences = this.#fencesOf([path]);
		await this.#awaitClaims(fences);
		await this.#withBlobRefs(path, named, allowGone =>
			this.#fencedTransaction("blob.reference", fences, transaction =>
				this.#addRefs(transaction, path, named, allowGone),
			),
		);
	}

	/**
	 * `omp gc --blobs --backfill-refs`'s reference write: {@link addReferences} in a transaction of its own
	 * under no session's fence, so a session another process holds gets its references too. A reference only
	 * keeps a blob, so it needs no claim; the blob rows are locked shared before it, as every reference write
	 * locks them, and one written after a delete took the session's row names a path with no row, which gc's
	 * dangling sweep drops.
	 */
	async backfillReferences(path: string, hashes: readonly string[]): Promise<void> {
		await this.awaitOpening();
		const named = new Set(hashes);
		await this.#withBlobRefs(path, named, allowGone =>
			this.#transaction("blob.reference", transaction => this.#addRefs(transaction, path, named, allowGone)),
		);
	}

	/**
	 * Run `write` (a transcript write that adds references to `named`). When a
	 * delete took a blob of this store's that it names after the blob landed
	 * ({@link BlobsGoneError}), land the blob again from this machine's blob
	 * store and run `write` once more, then with no such check.
	 */
	async #withBlobRefs(
		path: string,
		named: ReadonlySet<string>,
		write: (allowGone: boolean) => Promise<void>,
	): Promise<void> {
		try {
			await write(named.size === 0);
		} catch (err) {
			if (!(err instanceof BlobsGoneError)) throw err;
			await this.blobs.land(await this.blobs.reland(err.hashes, path), this.blobOrder(path));
			await write(true);
		}
	}

	/**
	 * Reference, from `path`, each of `named` the blob table holds, with its
	 * row locked shared until this transaction ends: a delete that would take
	 * the row waits for this write and then sees its reference (see
	 * {@link #deleteOrphans}); a delete that came first leaves no row, so the
	 * write throws {@link BlobsGoneError} for the blobs of this store's it
	 * names, unless `allowGone`, which only warns. With `replace`, `path`'s
	 * references are replaced: they are read first, the rows of the blobs
	 * they name are locked shared together with those of `named` (see
	 * {@link #lockBlobRows}), and only then are those `named` lacks deleted,
	 * each by its key, and `named`'s inserted. So every reference this deletes or inserts
	 * names a row this transaction holds, as on every other path that
	 * changes references.
	 */
	async #addRefs(
		transaction: SqlSessionStorageTransaction,
		path: string,
		named: ReadonlySet<string>,
		allowGone: boolean,
		replace = false,
	): Promise<void> {
		const current = replace ? (await this.#refsOf(transaction, [path])).map(row => row.sha256) : [];
		const locked = await this.#lockBlobRows(transaction, [...named, ...current]);
		// Only the references the content no longer names (or whose blob is gone) go, each by its key: a delete of
		// the path's whole range locks, on MySQL, the gap after it, even when the content names the same blobs.
		for (const sha256 of current) {
			if (!named.has(sha256) || !locked.has(sha256)) await run(transaction, this.#q.deleteRef, { path, sha256 });
		}
		for (const sha256 of named) if (locked.has(sha256)) await run(transaction, this.#q.insertRef, { path, sha256 });
		this.#refsGone(path, named, locked, allowGone);
	}

	/**
	 * After a write referenced, from `path`, the blobs of `named` whose rows
	 * it locked (`locked`): the blobs of this store's that it names and a
	 * delete took throw {@link BlobsGoneError}, or with `allowGone` only warn.
	 */
	#refsGone(path: string, named: ReadonlySet<string>, locked: ReadonlySet<string>, allowGone: boolean): void {
		const gone = [...named].filter(hash => !locked.has(hash) && this.blobs.knows(hash));
		if (gone.length === 0) return;
		if (!allowGone) throw new BlobsGoneError(gone);
		logger.warn("Session images this transcript names are gone from the session database and from this machine", {
			path,
			hashes: gone,
		});
	}

	/**
	 * Add the blob row of `hash` unless the table has one, in a transaction of
	 * its own under no session's fence: the row is keyed by its content and
	 * never changes. A blob larger than `limit` is stored as parts, each a row
	 * of its own hash referenced from `blob:sha256:<hash>`; the row of `hash`
	 * lists the parts' keys, and its `byte_len` is the whole blob's (see
	 * {@link BLOB_PARTS_PATH}). The rows go in one pass in `sha256` order, the
	 * store's lock order (see {@link #lockBlobRows}): the row of `hash` is
	 * inserted in its place, and each part is locked shared where the table
	 * holds it (a part can be another blob's too), else inserted. Then the
	 * parts' references. Each row it adds is stamped with the database's
	 * clock in its own insert, never this process's (see
	 * {@link sweepBlobs}). Answers whether this call's insert added the row of
	 * `hash`.
	 *
	 * A row it inserts and finds there is the write's claim, taken in the
	 * row's place before the part list is written: the claim waits for any
	 * transaction that holds the row, so a sweep that holds it ends first, and
	 * stamps the row with the database's clock again, so a sweep that locks it
	 * after this write reads it as new, inside gc's grace, and keeps it (see
	 * {@link DialectQueries.claimBlob}). A row a sweep deleted while the claim
	 * waited is inserted again. Without the claim, PostgreSQL's `ON CONFLICT
	 * DO NOTHING` returned at once on a row a sweep held: the write attached
	 * its parts and reported success, and the sweep then deleted the parent
	 * and left the two part references naming nothing.
	 */
	async insertBlob(
		hash: string,
		data: Uint8Array,
		mimeType: string | undefined,
		limit: number,
		held?: { attempt?: SessionOpenAttempt },
	): Promise<boolean> {
		await this.awaitOpening(held);
		let added = false;
		await this.#fencedTransaction("blob.insert", [], async transaction => {
			const parts = new Map<string, Uint8Array>();
			const keys: string[] = [];
			if (data.byteLength > limit) {
				for (let start = 0; start < data.byteLength; start += limit) {
					const part = data.subarray(start, Math.min(start + limit, data.byteLength));
					const key = blobSha256(part);
					keys.push(key);
					parts.set(key, part);
				}
			}
			const content = keys.length > 0 ? Buffer.from(keys.join(""), "latin1") : data;
			const values = (sha256: string, bytes: Uint8Array, len: number, mime: string | null) => ({
				sha256,
				content: bytes,
				len,
				mime,
			});
			const insert = async (sha256: string, bytes: Uint8Array, len: number, mime: string | null) => {
				for (let tries = 1; ; tries++) {
					const result = await run(transaction, this.#q.insertBlob, values(sha256, bytes, len, mime));
					if (this.#adapter === "mysql") return result.affectedRows === 1;
					if (result.length === 1) return true;
					// There already: claim it (see DialectQueries.claimBlob). Gone before the claim read it: land it again.
					const claim = this.#q.claimBlob;
					if (!claim || (await run(transaction, claim, { sha256 })).length === 1) return false;
					if (tries >= BLOB_CLAIM_TRIES) {
						throw new StoreError(`session image ${sha256} was deleted ${tries} times while this write landed it`);
					}
				}
			};
			// Which parts the table holds, read without a lock, so a part there is not sent again.
			const there = new Set<string>();
			for (const batch of batches([...parts.keys()], BLOB_READ_BATCH)) {
				const rows = (await run(
					transaction,
					this.#q.selectBlobSizes(batch.length),
					listValues("h", batch),
				)) as HashRow[];
				for (const row of rows) there.add(row.sha256);
			}
			for (const key of [hash, ...parts.keys()].sort()) {
				if (key === hash) {
					added = await insert(hash, content, data.byteLength, mimeType ?? null);
					continue;
				}
				if (!parts.has(key)) continue;
				// A part there is locked shared, so no delete takes it; one that went meanwhile is inserted.
				if (there.has(key) && (await this.#lockBlobRows(transaction, [key])).has(key)) continue;
				const part = parts.get(key) ?? new Uint8Array();
				// Inserted by another blob meanwhile: the insert's claim holds it (see above).
				await insert(key, part, part.byteLength, null);
			}
			for (const key of parts.keys()) {
				await run(transaction, this.#q.insertRef, { path: `${BLOB_PARTS_PATH}${hash}`, sha256: key });
			}
		});
		return added;
	}

	/**
	 * The largest blob one row of the table holds: the `maxBlobBytes` option,
	 * else {@link MAX_BLOB_BYTES}, or less where MySQL's or MariaDB's
	 * `max_allowed_packet` is smaller (16 MiB by default on MariaDB, 64 MiB on
	 * MySQL 8). Read once; a failed read is tried again by the next call. On
	 * a store whose open is pending (see {@link awaitOpen}), the read waits for
	 * it, so a server that refuses the connection fails the open, and the
	 * blob's failure says so in the words its describer returned for THAT
	 * opening, before this sends anything (see {@link SqlBlobTier} and
	 * {@link awaitOpening}).
	 */
	async maxBlobBytes(held?: { attempt?: SessionOpenAttempt }): Promise<number> {
		const bound = Math.min(this.#maxRowBlobBytes, MAX_BLOB_BYTES);
		const query = this.#q.maxPacket;
		if (!query) return bound;
		await this.awaitOpening(held);
		this.#maxBlobBytes ??= this.#exclusive(() => this.#readOne("blob.insert", query, {})).then(
			rows => {
				const packet = Number((rows as Array<{ max_packet?: unknown }>)[0]?.max_packet);
				if (!Number.isFinite(packet) || packet <= 0) {
					throw new StoreError("the server answered no max_allowed_packet");
				}
				return Math.min(bound, packet - MYSQL_PACKET_HEADROOM);
			},
			err => {
				this.#maxBlobBytes = undefined;
				throw err;
			},
		);
		return this.#maxBlobBytes;
	}

	/** Of `hashes`, the ones the table holds, each with its size; reads no blob's bytes. */
	async blobSizes(hashes: readonly string[]): Promise<Map<string, number>> {
		await this.awaitOpening();
		const sizes = new Map<string, number>();
		for (const batch of batches(hashes, BLOB_READ_BATCH)) {
			const query = this.#q.selectBlobSizes(batch.length);
			const rows = (await this.#exclusive(() =>
				this.#readOne("blob.sizes", query, listValues("h", batch)),
			)) as BlobSizeRow[];
			for (const row of rows) sizes.set(row.sha256, rowCount(row.byte_len, "blobs.byte_len"));
		}
		return sizes;
	}

	/**
	 * Read the rows of `hashes` the table holds, in batches of at most
	 * {@link BLOB_READ_BYTES} (a larger blob alone), handing each blob to
	 * `visit` before the next batch is read, so a read holds one batch. A
	 * parted blob is read from its parts and handed on whole.
	 */
	async readBlobs(hashes: readonly string[], visit: (hash: string, data: Buffer) => Promise<void>): Promise<void> {
		await this.awaitOpening();
		let batch: string[] = [];
		let bytes = 0;
		const readBatch = async (): Promise<void> => {
			const query = this.#q.selectBlobs(batch.length);
			const values = listValues("h", batch);
			batch = [];
			bytes = 0;
			const rows = (await this.#exclusive(() => this.#readOne("blob.read", query, values))) as BlobRow[];
			for (const row of rows) await visit(row.sha256, await this.#wholeBlob(row));
		};
		for (const [hash, size] of await this.blobSizes(hashes)) {
			if (batch.length > 0 && (bytes + size > BLOB_READ_BYTES || batch.length >= BLOB_READ_BATCH)) await readBatch();
			batch.push(hash);
			bytes += size;
		}
		if (batch.length > 0) await readBatch();
	}

	/** A blob row's bytes; for a parted blob, its parts' bytes in order (a missing part leaves bytes that do not hash to the key). */
	async #wholeBlob(row: BlobRow): Promise<Buffer> {
		const bytes = requiredRowBytes(row.content, "blob.content");
		const content = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		if (rowCount(row.byte_len, "blobs.byte_len") === content.byteLength) return content;
		const keys = content.toString("latin1").match(/[0-9a-f]{64}/g) ?? [];
		const parts = new Map<string, Buffer>();
		for (const batch of batches(keys, BLOB_READ_BATCH)) {
			const query = this.#q.selectBlobs(batch.length);
			const rows = (await this.#exclusive(() =>
				this.#readOne("blob.read", query, listValues("h", batch)),
			)) as BlobRow[];
			for (const part of rows) {
				const partBytes = requiredRowBytes(part.content, "blob.content");
				parts.set(part.sha256, Buffer.from(partBytes.buffer, partBytes.byteOffset, partBytes.byteLength));
			}
		}
		return Buffer.concat(keys.map(key => parts.get(key) ?? Buffer.alloc(0)));
	}

	/** Of `hashes`, the rows whose bytes do not hash to their key (a parted blob's row is not checked). */
	async wrongBlobs(hashes: readonly string[]): Promise<string[]> {
		await this.awaitOpening();
		const wrong: string[] = [];
		const digests = this.#q.blobDigests;
		for (const batch of batches(hashes, BLOB_READ_BATCH)) {
			const values = listValues("h", batch);
			if (digests) {
				const query = digests(batch.length);
				for (const row of (await this.#exclusive(() =>
					this.#readOne("blob.wrong", query, values),
				)) as BlobDigestRow[]) {
					const digest =
						typeof row.digest === "string"
							? row.digest
							: Buffer.from(requiredRowBytes(row.digest, "blob.digest")).toString("latin1");
					if (digest.toLowerCase() !== row.sha256) wrong.push(row.sha256);
				}
				continue;
			}
			const query = this.#q.selectBlobs(batch.length);
			for (const row of (await this.#exclusive(() => this.#readOne("blob.wrong", query, values))) as BlobRow[]) {
				const content = requiredRowBytes(row.content, "blob.content");
				if (rowCount(row.byte_len, "blobs.byte_len") === content.byteLength && blobSha256(content) !== row.sha256) {
					wrong.push(row.sha256);
				}
			}
		}
		return wrong;
	}

	/** Rewrite the row of `hash` with `data`, bytes that hash to it; answers false for one over `limit`, left as it is. */
	async repairBlob(hash: string, data: Uint8Array, limit: number): Promise<boolean> {
		await this.awaitOpening();
		if (data.byteLength > limit) return false;
		await this.#fencedTransaction("blob.repair", [], transaction =>
			run(transaction, this.#q.repairBlob, { sha256: hash, content: data, len: data.byteLength }).then(
				() => undefined,
			),
		);
		return true;
	}

	/** Whether the references table holds the mark {@link REFS_COMPLETE_PATH}: one read by its key. */
	async referencesComplete(): Promise<boolean> {
		await this.awaitOpening();
		const rows = (await this.#exclusive(() =>
			this.#readOne("blob.mark", this.#q.refsOf(1), listValues("p", [REFS_COMPLETE_PATH])),
		)) as RefRow[];
		return rows.some(row => row.sha256 === REFS_COMPLETE_HASH);
	}

	/** Write the mark {@link REFS_COMPLETE_PATH}, in a transaction of its own (a reference row, the last of the lock order). */
	async markReferencesComplete(): Promise<void> {
		await this.awaitOpening();
		await this.#fencedTransaction("blob.mark", [], async transaction => {
			await run(transaction, this.#q.insertRef, { path: REFS_COMPLETE_PATH, sha256: REFS_COMPLETE_HASH });
		});
	}

	/** Of `hashes`, the ones a reference names, read by the references' `sha256` index, 100 hashes a read. */
	async referencedBlobs(hashes: readonly string[]): Promise<Set<string>> {
		await this.awaitOpening();
		const named = new Set<string>();
		for (const batch of batches(hashes, BLOB_READ_BATCH)) {
			const query = this.#q.referenced(batch.length);
			const rows = (await this.#exclusive(() =>
				this.#readOne("blob.mark", query, listValues("h", batch)),
			)) as HashRow[];
			for (const row of rows) named.add(row.sha256);
		}
		return named;
	}

	/**
	 * `omp gc`'s sweep of the blob table: drop the references of session paths
	 * that have no session row, then delete each blob row older than
	 * `graceMs` that no reference names and `referenced` (the hashes gc found
	 * named in any session's transcript) lacks, as a session delete does (see
	 * {@link #deleteOrphans}). Without `apply`, only counts.
	 *
	 * The age is the database's at both ends: a row's `created_ms` is the
	 * database's clock at its insert, or at the last write that claimed it
	 * (see {@link insertBlob}), and the cutoff is the database's clock less
	 * `graceMs`. No writer's or collector's clock decides it: a writer seven
	 * minutes behind stamped a blob it had just written seven minutes old, and
	 * the sweep deleted it. The age is also the row's own, read under the
	 * sweep's lock, not the one the sweep saw when it chose its candidates:
	 * a row a write claimed since, or another collector deleted and a store
	 * landed again, is as new as that write (see {@link #agesUnderLock}).
	 * Such candidates are counted (`claimed`): the sweep's lock waited for
	 * the write while it was open, and kept the row.
	 *
	 * The database's clock is read twice for each row the sweep judges: once
	 * as the sweep starts, to choose the candidates, and again in the
	 * statement that reads the row's stamp under the sweep's lock. A row is
	 * old only when both readings put it past the grace. When the two
	 * readings differ by more than the time this process measured between
	 * them (the clock moved, or the readings came from two clocks), a row the
	 * readings disagree on has no age the sweep can establish at one clock:
	 * it stays, and is counted (`unaged`). A collector whose start reading
	 * was seven minutes ahead of the clock that stamped a blob deleted that
	 * blob inside a five-minute grace. A change of the database's clock that
	 * comes before the sweep's first reading and lasts through the sweep is
	 * the same clock to both readings, and is read as time that passed.
	 *
	 * gc's census of the transcripts is applied to the rows each pass holds,
	 * after its locks, at every depth: a part of a collected parent that a
	 * transcript names stays, though no reference row names it (before the
	 * references are backfilled, that census is the only record of it).
	 *
	 * A parent a pass leaves whole, because a part it names came after the
	 * pass took its rows (see {@link #deleteOrphans}), is judged again by
	 * {@link SWEEP_FOLLOW_UPS} more pass of this sweep, which reads its part
	 * list again before it locks and so takes the parent and every part it
	 * lists in one pass in `sha256` order. That pass is the last and leaves
	 * no parent: a part that came again during it keeps its row, and the
	 * parent goes with the parts the pass holds. So a deferral ends in the
	 * sweep that made it.
	 */
	async sweepBlobs(referenced: ReadonlySet<string>, graceMs: number, apply: boolean): Promise<SessionBlobSweep> {
		if (!Number.isFinite(graceMs)) {
			throw new StoreError(`the blob sweep's grace must be a finite number of milliseconds, not ${graceMs}`);
		}
		await this.awaitOpening();
		if (apply) {
			// The references of paths that have no session row, each dropped with its blob's row locked exclusive.
			const dangling = (await this.#exclusive(() =>
				this.#readOne("blob.sweep", this.#q.danglingRefs, {}),
			)) as RefRow[];
			const byHash = new Map<string, string[]>();
			for (const row of dangling) byHash.set(row.sha256, [...(byHash.get(row.sha256) ?? []), row.path]);
			for (const batch of batches([...byHash.keys()].sort(), BLOB_READ_BATCH)) {
				await this.#withBlobRows("blob.sweep", batch, async (transaction, live) => {
					const look = this.#q.sessionRowsOf;
					if (look) {
						await this.#dropDanglingRefs(transaction, look, live, byHash);
						return;
					}
					// PostgreSQL's delete looks for the session row itself (see deleteDanglingRef); SQLite runs one
					// writer at a time.
					await this.#lockBlobRows(transaction, [], live);
					for (const sha256 of live) {
						for (const path of byHash.get(sha256) ?? []) {
							await run(transaction, this.#q.deleteDanglingRef, { path, sha256 });
						}
					}
				});
			}
		}
		// The cutoff the candidates are chosen by, from the database's clock (see above).
		const sentAt = performance.now();
		const [clock] = (await this.#exclusive(() => this.#readOne("blob.sweep", this.#q.clockMs, {}))) as ClockRow[];
		const readAt = performance.now();
		const nowMs = clock ? rowTime(clock.now_ms, "blob.sweep.now_ms") : Number.NaN;
		if (!Number.isFinite(nowMs)) throw new StoreError("could not read the database's clock to sweep blobs");
		const sweepClock: SweepClock = { nowMs, graceMs, sentAt, readAt };
		const rows = (await this.#exclusive(() =>
			this.#readOne("blob.sweep", this.#q.sweepCandidates, { before: nowMs - graceMs }),
		)) as BlobSizeRow[];
		const sizes = new Map(
			rows
				.filter(row => !referenced.has(row.sha256))
				.map(row => [row.sha256, rowCount(row.byte_len, "blobs.byte_len")]),
		);
		const sweep: SessionBlobSweep = { candidates: sizes.size, deleted: 0, bytes: 0 };
		if (!apply) {
			for (const size of sizes.values()) sweep.bytes += size;
			return sweep;
		}
		let claimed = 0;
		let unaged = 0;
		let pending = [...sizes.keys()];
		for (let pass = 0; pending.length > 0 && pass <= SWEEP_FOLLOW_UPS; pass++) {
			const deferred = new Set<string>();
			for (const batch of batches(pending, BLOB_READ_BATCH)) {
				const swept = await this.#sweepPass(batch, referenced, sweepClock, pass === SWEEP_FOLLOW_UPS);
				claimed += swept.claimed;
				unaged += swept.unaged;
				for (const hash of swept.deferred) deferred.add(hash);
				for (const hash of swept.deleted) {
					const size = sizes.get(hash);
					if (size === undefined) continue;
					sweep.deleted++;
					sweep.bytes += size;
				}
			}
			pending = [...deferred];
		}
		if (claimed > 0) {
			sweep.claimed = claimed;
			logger.info("Kept session blobs a write claimed after the sweep chose them", { blobs: claimed });
		}
		if (unaged > 0) {
			sweep.unaged = unaged;
			logger.warn("Kept session blobs whose age the database's clock readings in this sweep disagree on", {
				blobs: unaged,
			});
		}
		return sweep;
	}

	/**
	 * One pass of {@link sweepBlobs} over `batch`, in a transaction of its
	 * own: the candidates' rows and their parts' rows, locked in one pass in
	 * `sha256` order with no read before, then the rows of those it holds that
	 * are past the grace at both of `clock`'s readings and that `referenced`
	 * lacks are judged (see {@link #agesUnderLock} and {@link #deleteOrphans}).
	 * Answers the hashes it deleted, the parents it left whole for another
	 * pass, which on the `last` pass are none, and what it kept and counts.
	 */
	async #sweepPass(
		batch: readonly string[],
		referenced: ReadonlySet<string>,
		clock: SweepClock,
		last: boolean,
	): Promise<SweptRows> {
		// The candidates' parts, read before the transaction, so that inside it the blob rows are locked before its
		// first read without a lock (see #agesUnderLock), all in one pass. Only a parent's own insert writes its part
		// list.
		const parts: string[] = [];
		for (const group of batches(
			batch.map(hash => `${BLOB_PARTS_PATH}${hash}`),
			BLOB_READ_BATCH,
		)) {
			const query = this.#q.refsOf(group.length);
			const rows = (await this.#exclusive(() =>
				this.#readOne("blob.sweep", query, listValues("p", group)),
			)) as RefRow[];
			parts.push(...rows.map(row => row.sha256));
		}
		let swept: SweptRows = { deleted: [], deferred: [], claimed: 0, unaged: 0 };
		await this.#withBlobRows("blob.sweep", [...batch, ...parts], async (transaction, live) => {
			// No reference goes before every row is locked, and only rows this pass holds are judged.
			const held = await this.#lockBlobRows(transaction, [], live, false);
			const ages = await this.#agesUnderLock(transaction, [...held], clock);
			// gc's census of the transcripts, applied to the rows this pass holds: a hash a transcript names stays,
			// whichever depth of the collection reaches it.
			const eligible = new Set([...ages.old].filter(hash => !referenced.has(hash)));
			const judged = await this.#deleteOrphans(
				transaction,
				batch.filter(hash => eligible.has(hash)),
				held,
				eligible,
				last,
			);
			// A candidate was past the cutoff when the sweep chose it: one the start reading now puts inside the grace
			// was stamped again since, by a write's claim, and is counted as that, not as a clock disagreement.
			const claimed = new Set(batch.filter(hash => ages.restamped.has(hash)));
			const unaged = [...ages.unaged].filter(hash => !claimed.has(hash)).length;
			swept = { ...judged, claimed: claimed.size, unaged };
		});
		return swept;
	}

	/**
	 * {@link SessionStorageBackend.appendBatch}: as {@link append} does for
	 * one line, the blobs the lines name land first, then one transaction
	 * behind the write fence checks the size once, grows the session row by
	 * the bytes of every line, inserts the lines from its old length as parts
	 * ({@link appendedParts}) and references the blobs they name; on
	 * PostgreSQL in one statement, the second of three round trips (see
	 * {@link #appendTransaction}). It throws
	 * {@link SessionAppendBatchRolledBackError} when a statement of the
	 * transaction failed, which rolled it back before COMMIT. Any other
	 * failure (the COMMIT's own, which may have landed; the fence's or the
	 * claim's, which have their own errors) is thrown as it is.
	 */
	async appendBatch(
		path: string,
		lines: readonly string[],
		mtimeMs: number,
		expectedSize?: number,
		spend?: SessionSpend,
	): Promise<void> {
		const summary = this.#spendSummary(spend);
		// The blobs these lines name land first (see SqlBlobTier), as each line's own append lands its own.
		const named = new Set<string>();
		for (const line of lines) for (const hash of namedBlobHashes(line)) named.add(hash);
		await this.blobs.land(named, this.blobOrder(path));
		const fences = this.#fencesOf([path]);
		await this.#awaitClaims(fences);
		let len = 0;
		for (const line of lines) len += Buffer.byteLength(line, "utf8");
		// PostgreSQL binds every part in one statement, each at its offset from where the batch lands.
		let pgParts: Array<{ offset: number; content: string }> | undefined;
		if (this.#adapter === "postgres") {
			pgParts = [];
			let offset = 0;
			for (const part of appendedParts(lines)) {
				pgParts.push({ offset, content: part.content });
				offset += part.bytes;
			}
		}
		// What a statement of the transaction's last attempt threw, which rolled it back before COMMIT.
		let statementFailure: { error: unknown } | undefined;
		try {
			await this.#withBlobRefs(path, named, allowGone =>
				this.#appendTransaction("appendBatch", fences, async transaction => {
					statementFailure = undefined;
					try {
						if (pgParts) {
							await this.#pgAppendRows(transaction, {
								path,
								parts: pgParts,
								len,
								mtimeMs,
								expectedSize,
								summary,
								named,
								allowGone,
								head: () => appendedHead(lines),
							});
							return;
						}
						this.#wrote(path);
						await this.#checkAppendSize(transaction, path, expectedSize);
						const [grown] = (await run(transaction, this.#q.growRow, { path, mtime: mtimeMs, len })) as SizeRow[];
						const size =
							this.#adapter === "mysql"
								? await this.#lockSize(transaction, path)
								: grown
									? this.#measured(path, grown.byte_len, "append.byte_len")
									: null;
						if (size === null) throw new StoreError(`an append batch found no row of ${path}`);
						let offset = size - len;
						const inWindow = this.#ids && len > 0 && offset >= 0 && offset <= SESSION_HEADER_PREFIX_BYTES;
						let head = "";
						for (const part of appendedParts(lines)) {
							if (inWindow && head.length < SESSION_HEADER_PREFIX_BYTES) {
								head += part.content.slice(0, SESSION_HEADER_PREFIX_BYTES - head.length);
							}
							// On SQLite each part's rowid comes from the clock read here (see partRowids).
							await run(transaction, this.#q.insertPart, {
								path,
								offset,
								content: part.content,
								now: Date.now(),
							});
							offset += part.bytes;
						}
						// The id row rule: a batch that lands at offset 0, or completes the header line, names the row.
						if (inWindow) {
							await this.#idRowOfAppend(transaction, path, size - len, head);
						}
						// The spend summary of the last line, after the row grew.
						if (summary !== undefined) await this.#upsertSpend(transaction, path, mtimeMs, summary);
						await this.#addRefs(transaction, path, named, allowGone);
					} catch (err) {
						statementFailure = { error: err };
						throw err;
					}
				}),
			);
		} catch (err) {
			if (statementFailure?.error === err) throw new SessionAppendBatchRolledBackError(path, err);
			throw err;
		}
	}

	/**
	 * A store that claims sessions refuses to append onto bytes it did not
	 * write (another writer that claims nothing, such as an older omp, changed
	 * or replaced the file), so `SessionManager` can read the file back and
	 * keep that writer's entries, or move off, instead of mixing this
	 * session's lines into whatever the file now holds; and to set a title it
	 * decided from bytes another writer has changed since, or that name
	 * another session than `sessionId` ({@link #checkSameSession}; appends
	 * pass none). The size is read under the row's lock, held to the end of
	 * the transaction.
	 */
	async #checkAppendSize(
		transaction: SqlSessionStorageTransaction,
		path: string,
		expectedSize: number | undefined,
		sessionId?: string,
	): Promise<void> {
		if (expectedSize === undefined || !this.#gate) return;
		const actualSize = await this.#lockSize(transaction, path);
		if ((actualSize ?? 0) !== expectedSize) throw new SessionWriteConflictError(path, expectedSize, actualSize);
		await this.#checkSameSession(transaction, path, sessionId, expectedSize);
	}

	async truncate(path: string, mtimeMs: number): Promise<void> {
		await this.writeFull(path, "", mtimeMs);
	}

	async remove(paths: string[], dir?: string): Promise<void> {
		// The range under `dir` runs from `dir` without its final "/" up to `dir` with that "/" made "0": in code-point
		// order (PostgreSQL's `COLLATE "C"`) and under MySQL's PAD SPACE every path under `dir` sorts within it,
		// whatever follows the "/" (see DialectQueries.deleteStagedUnder). The lock of the rows under `dir` reads that
		// range (#lockSessionRowsForWrite; on SQLite, which runs one writer at a time, a read of it).
		const under: UnderDirectory | undefined =
			dir === undefined
				? undefined
				: { dir, len: [...dir].length, stem: dir.slice(0, -1), dir_end: `${dir.slice(0, -1)}0` };
		const fences = this.#fencesOf(paths);
		await this.#awaitClaims(fences);
		const there = under ? undefined : await this.#sessionRowsThere("remove", paths);
		let taken: string[] = [];
		await this.#fencedTransaction("remove", fences, async transaction => {
			// Every session row first, in path order, those under `dir` with them (see #lockSessionRowsForWrite);
			// all their locks are then held before the first parts look (see #deleteParts).
			const lock = await this.#lockSessionRowsForWrite(transaction, paths, there, under);
			const { present } = lock;
			const rowsUnder = this.#q.sessionRowsUnder;
			const locked = under && rowsUnder ? ((await run(transaction, rowsUnder, under)) as PathRow[]) : lock.locked;
			const ordered = [...new Set(paths)].sort();
			// Only the paths whose session rows this attempt locked lose their row, parts, id row and references: a
			// file another store commits at a path whose row the lock did not find (absent from `there`, read before
			// the first attempt, missing at the lock, or under `dir` and committed after the lock) keeps them all, as
			// no lock orders this delete after that store's write; a parts delete there would empty it. SQLite runs
			// one writer at a time: every named path.
			const mine = this.#q.lockSessionRowsForWrite
				? (present ?? new Set(locked.map(({ path }) => path)))
				: undefined;
			const owned = ordered.filter(path => (!mine || mine.has(path)) && (!under || !path.startsWith(under.dir)));
			// Every row under `dir` this attempt locked (or, on SQLite, read), including the paths the caller named.
			const lockedUnder = under
				? [...new Set(locked.map(({ path }) => path))].filter(path => path.startsWith(under.dir))
				: [];
			for (const path of ordered) this.#wrote(path);
			for (const path of owned) await run(transaction, this.#q.deleteRow, { path });
			// The staging sets the directory delete does not take: those of a path not under `dir`, and on
			// MySQL those of a path too long for `<path>#staging-` names, named by its hash instead
			// (#stagingPrefix): the explicit paths', and those of every row under `dir`, locked above.
			const staged = new Set(
				paths.filter(path => !under || !path.startsWith(under.dir) || this.#hashesStaging(path)),
			);
			if (under) {
				if (this.#sqliteWrites) this.#sqliteWrites.every++;
				for (const path of lockedUnder) if (this.#hashesStaging(path)) staged.add(path);
				// The rows under `dir` the lock took and their parts, by their keys; then the parts under `dir` that
				// have no row (a killed first write's staging).
				for (const batch of batches(lockedUnder.sort(), BLOB_READ_BATCH)) {
					for (const query of this.#q.deleteRowsOf(batch.length)) {
						await run(transaction, query, listValues("p", batch));
					}
				}
				await run(transaction, this.#q.deleteStagedUnder, under);
			}
			for (const path of owned) await this.#deleteParts(transaction, path);
			// In ascending order of the key ranges they lock, each from a path's staging prefix (#stagingPrefix),
			// as every other delete of this transaction takes its locks.
			for (const prefix of [...staged].map(path => this.#stagingPrefix(path)).sort()) {
				await this.#deleteStagingFrom(transaction, prefix);
			}
			// The id rows of the deleted paths, after their session rows and parts (see #deleteGoneIdRows).
			if (this.#ids) await this.#deleteGoneIdRows(transaction, ordered, under, locked, present);
			// The spend rows of the paths whose session rows this delete took, by their keys.
			if (this.#spend) await this.#deleteSpendRows(transaction, [...owned, ...lockedUnder]);
			// Then the references of the paths whose rows this delete took, and no other path's, the rows of the
			// blobs they name locked exclusive first (see #takeRefs). Those blobs are kept, never deleted here: this
			// transaction can read the index, not the transcripts a hash may still be named in (see #keepOrphans).
			taken = await this.#takeRefs(transaction, [...owned, ...lockedUnder]);
			await this.#refuseCaptured(transaction, [...owned, ...lockedUnder]);
		});
		await this.#keepAfter("remove", taken);
	}

	/**
	 * The id rows a delete takes, in its transaction after its session rows
	 * and parts: those of `paths` and, with `under`, those under the directory,
	 * each only where no session row of its path exists. A file another store
	 * commits under the directory after this delete's lock (a subagent's new
	 * file) keeps its session row and its parts, so it keeps its id row too.
	 * No statement scans the id table:
	 * - PostgreSQL deletes the rows under the directory by the range of an
	 *   index on `path COLLATE "C"` where the id table has one
	 *   ({@link #idsPathIndexed}), with an id row a build that kept none left
	 *   there; without one, the rows of `paths` and of the rows the delete
	 *   locked under the directory (`locked`), each by its key.
	 * - SQLite deletes the rows under the directory by the primary key's
	 *   range, the rows of `paths` by key.
	 * - MySQL and MariaDB read the rows that go without a lock, by key and by
	 *   the primary key's range, and delete each by its key: a delete that
	 *   finds no row would lock a gap.
	 *
	 * The session rows the delete locked (`locked`, `present`) are its own: a
	 * writer of one of those paths waits for the delete to commit. Any other
	 * row it takes is a path whose session row it found missing (an older
	 * build's delete left the id row), where another store may be writing a
	 * file again: its statement waits for that writer's id row, and the look
	 * at the session table its guard made is older than that writer's commit.
	 * Such a row is kept, or put back, when its session row is there after the
	 * wait (see {@link #restoreIdRows}, {@link #deleteOlderIdRows}).
	 */
	async #deleteGoneIdRows(
		transaction: SqlSessionStorageTransaction,
		paths: readonly string[],
		under: UnderDirectory | undefined,
		locked: readonly PathRow[],
		present: ReadonlySet<string> | undefined,
	): Promise<void> {
		const ids = this.#q.ids;
		const ours = new Set([...locked.map(({ path }) => path), ...(present ?? [])]);
		const keyed = new Set<string>();
		if (ids.goneOf) {
			for (const batch of batches(paths, BLOB_READ_BATCH)) {
				for (const row of (await run(transaction, ids.goneOf(batch.length), listValues("p", batch))) as PathRow[]) {
					keyed.add(row.path);
				}
			}
			if (under && ids.goneUnder) {
				for (const row of (await run(transaction, ids.goneUnder, under)) as PathRow[]) keyed.add(row.path);
			}
			const older: string[] = [];
			for (const path of [...keyed].sort()) {
				if (ours.has(path)) await run(transaction, ids.delete, { path });
				else older.push(path);
			}
			await this.#deleteOlderIdRows(transaction, older);
			return;
		}
		const { deleteGone, deleteGoneUnder } = ids;
		if (!deleteGone) return;
		// The directory by its range, where a statement can take it by one.
		const range = deleteGoneUnder && (this.#adapter !== "postgres" || this.#idsPathIndexed) ? under : undefined;
		for (const path of paths) if (!range || !path.startsWith(range.dir)) keyed.add(path);
		if (under && !range) for (const { path } of locked) keyed.add(path);
		// PostgreSQL's deletes return the rows they took (the version a writer it waited for left); SQLite's none.
		const taken: IdRow[] = [];
		for (const path of [...keyed].sort()) taken.push(...((await run(transaction, deleteGone, { path })) as IdRow[]));
		if (range && deleteGoneUnder) taken.push(...((await run(transaction, deleteGoneUnder, range)) as IdRow[]));
		await this.#restoreIdRows(
			transaction,
			taken.filter(({ path }) => !ours.has(path)),
		);
	}

	/**
	 * PostgreSQL: put back, of the id rows a delete took at paths whose session
	 * rows it did not lock, those whose session row is there now: a statement
	 * of its own reads every commit before it (READ COMMITTED), so it sees the
	 * file of a writer that held the id row while the delete waited for it.
	 * Each goes back as the delete took it, the writer's version, its session
	 * row locked `FOR KEY SHARE` until the delete commits, so no third store
	 * deletes or moves that file in between ({@link IdQueries.restoreLive}).
	 * Nothing to do in the usual delete, all of whose rows are its own.
	 */
	async #restoreIdRows(transaction: SqlSessionStorageTransaction, rows: readonly IdRow[]): Promise<void> {
		const restore = this.#q.ids.restoreLive;
		if (!restore) return;
		for (const batch of batches(rows, BLOB_READ_BATCH)) {
			const values: Record<string, string> = {};
			for (const [index, row] of batch.entries()) {
				values[`p${index}`] = row.path;
				values[`s${index}`] = row.session_id;
			}
			await run(transaction, restore(batch.length), values);
		}
	}

	/**
	 * MySQL and MariaDB: delete the id rows of `paths`, whose session rows the
	 * delete found missing, but the row of a file another store writes there
	 * meanwhile. Each path's session row is locked first, one key per
	 * statement, as every writer takes it before the id row: a writer's
	 * uncommitted row is waited for and then found, and at REPEATABLE READ a
	 * missing one's gap stays locked, so none is written there until this
	 * transaction ends (only here, at the path of an older build's leftover row,
	 * does a delete lock a missing path). The id rows of the rest are then
	 * locked as they are now and deleted; at READ COMMITTED, which locks no
	 * gap, a writer may have committed a session row since the first look, and
	 * a read of its own sees it: that file's id row goes back as it was.
	 */
	async #deleteOlderIdRows(transaction: SqlSessionStorageTransaction, paths: readonly string[]): Promise<void> {
		const lockSession = this.#q.lockSessionRowsForWrite;
		const look = this.#q.sessionRowsOf;
		const { lockRow, delete: deleteRow, upsert } = this.#q.ids;
		if (paths.length === 0 || !lockSession || !look || !lockRow) return;
		const older: string[] = [];
		for (const path of paths) {
			if (((await run(transaction, lockSession(1, false), listValues("p", [path]))) as PathRow[]).length === 0) {
				older.push(path);
			}
		}
		const held: IdRow[] = [];
		for (const path of older) held.push(...((await run(transaction, lockRow, { path })) as IdRow[]));
		for (const { path } of held) await run(transaction, deleteRow, { path });
		const live = new Set<string>();
		for (const batch of batches(
			held.map(({ path }) => path),
			BLOB_READ_BATCH,
		)) {
			for (const row of (await run(transaction, look(batch.length), listValues("p", batch))) as PathRow[]) {
				live.add(row.path);
			}
		}
		for (const { path, session_id } of held) {
			if (live.has(path)) await run(transaction, upsert, { path, sid: session_id });
		}
	}

	async move(src: string, dst: string, mtimeMs: number, noReplace = false): Promise<void> {
		if (src === dst) {
			const rows = await this.#exclusive(() => this.#readOne("move", this.#q.exists, { path: src }));
			if (rows.length === 0) throw enoent(src);
			return;
		}
		const fences = this.#fencesOf([src, dst]);
		await this.#awaitClaims(fences);
		// A replacing rename whose `dst` another client creates after the read of which rows there are (on MySQL a
		// `dst` with no row is not locked; PostgreSQL locks no row that is not there) meets that row in its
		// UPDATE, on the primary key. It runs again, bounded as a deadlock's retry: the next attempt reads `dst`,
		// locks it in path order, and replaces it; past the bound it throws SessionRenameRaceError. `noReplace`
		// rejects with EEXIST instead.
		for (let attempt = 1; ; attempt++) {
			try {
				await this.#moveOnce(src, dst, mtimeMs, noReplace, fences);
				break;
			} catch (err) {
				if (!isPrimaryKeyViolation(err)) throw err;
				if (noReplace) throw eexist(dst);
				if (attempt >= WRITE_ATTEMPTS) throw new SessionRenameRaceError(src, dst, attempt, err);
			}
		}
		this.#moveLease(src, dst);
	}

	async #moveOnce(
		src: string,
		dst: string,
		mtimeMs: number,
		noReplace: boolean,
		fences: readonly LeaseFence[],
	): Promise<void> {
		const there = await this.#sessionRowsThere("move", [src, dst]);
		let replaced: string[] = [];
		await this.#fencedTransaction("move", fences, async transaction => {
			this.#wrote(src);
			this.#wrote(dst);
			// Both session rows first, in path order, before either changes; only rows there are change. A `dst`
			// with no row is taken by the UPDATE below, after `src`'s (see docs/session.md, "Races").
			const { present } = await this.#lockSessionRowsForWrite(transaction, [src, dst], there);
			if (present && !present.has(src)) throw enoent(src);
			// Both spend rows as they are before anything changes, beside their session rows' size and time.
			const spendRows = this.#spend ? await this.#spendRows(transaction, [src, dst]) : [];
			if (!noReplace && (!present || present.has(dst))) await run(transaction, this.#q.deleteRow, { path: dst });
			// One statement renames the row, so the primary key refuses a `dst`
			// row that exists, or that another client inserts concurrently (the
			// UPDATE waits on its uncommitted key); the thrown error rolls the
			// transaction back with both paths untouched.
			const result = await run(transaction, this.#q.renameRow, { src, dst, mtime: mtimeMs });
			const moved = this.#adapter === "mysql" ? result.affectedRows === 1 : result.length === 1;
			if (!moved) throw enoent(src);
			// Both rows are locked now, before the parts look (see #deleteParts):
			// parts orphaned under `dst` go, then `src`'s follow its row.
			await this.#deleteParts(transaction, dst);
			// On MySQL only when `src` has parts, as #deleteParts: an update that finds no row still locks a gap.
			if (this.#adapter !== "mysql" || (await run(transaction, this.#q.hasParts, { path: src })).length > 0) {
				await run(transaction, this.#q.renameParts, { src, dst });
			}
			// Staging sets stay under the name their writer staged them for: the
			// source's are left with no session, and so are a replaced destination's.
			// They are parts under those paths, so they go before any blob row is locked.
			await this.#deleteStagingFrom(transaction, this.#stagingPrefix(src));
			if (!noReplace) await this.#deleteStagingFrom(transaction, this.#stagingPrefix(dst));
			// The id rows, after both session rows and their parts: `dst`'s goes (a replaced file's, or one an
			// older build left), then `src`'s moves to `dst`. On MySQL only rows there are change: an update or a
			// delete that finds no row still locks a gap.
			if (this.#ids) {
				const idRows = new Set(await this.#idRowsThere(transaction, [src, dst]));
				if (idRows.has(dst)) await run(transaction, this.#q.ids.delete, { path: dst });
				if (idRows.has(src)) await run(transaction, this.#q.ids.move, { src, dst });
			}
			// The spend rows, after both session rows and their parts (see #moveSpend).
			if (this.#spend) await this.#moveSpend(transaction, src, dst, spendRows, mtimeMs);
			// The references change last, the rows of every blob they name locked first: the replaced session's
			// (exclusive, since its blobs may go with it) and `src`'s, which move to `dst` (shared). Each moves by
			// its key: an UPDATE of `src`'s range would lock, on MySQL, next-key ranges over it and the gap after,
			// then insert into `dst`'s gap, where another rename's range can lie. `src`'s row is locked before this
			// transaction's first read, and every write that adds a path's references takes its row first (the
			// open-time write-back aside, which adds what the transcript names already), so the read misses none.
			const moving = (await this.#refsOf(transaction, [src])).map(row => row.sha256);
			replaced = await this.#takeRefs(transaction, [dst], moving);
			for (const sha256 of moving) {
				await run(transaction, this.#q.deleteRef, { path: src, sha256 });
				await run(transaction, this.#q.insertRef, { path: dst, sha256 });
			}
			await this.#refuseCaptured(transaction, [src, dst]);
		});
		// A rename over a destination takes that session's references, and the blobs they named are kept and
		// recorded, as a delete's are: the same door onto the same hazard (see #keepOrphans).
		await this.#keepAfter("move", replaced);
	}

	/**
	 * Delete the references of `paths`, the paths whose session rows the
	 * caller locked, answering the blob rows they named that the table holds.
	 * Those rows, and the rows of their parts, are locked exclusive in one
	 * pass before any reference goes, with the rows of `alsoShared` (blobs
	 * whose references the caller changes next) locked shared in the same
	 * pass (see {@link #lockBlobRows}). The references are read by the paths'
	 * keys, never by a directory: a file another store commits under a
	 * directory being deleted, after the delete's lock, keeps its references
	 * as it keeps its row. Each reference goes by its key: a delete of a
	 * path's range locks on MySQL every row and gap it passes. The caller
	 * locked the paths' session rows before the read, so it misses no
	 * reference a write of them added.
	 */
	async #takeRefs(
		transaction: SqlSessionStorageTransaction,
		paths: readonly string[],
		alsoShared: readonly string[] = [],
	): Promise<string[]> {
		const rows = await this.#refsOf(transaction, paths);
		const hashes = [...new Set(rows.map(row => row.sha256))];
		const locked = await this.#lockBlobRows(transaction, alsoShared, [
			...hashes,
			...(await this.#partsOf(transaction, hashes)),
		]);
		const taken = new Map(rows.map(row => [`${row.sha256} ${row.path}`, row]));
		for (const row of taken.values()) {
			await run(transaction, this.#q.deleteRef, { path: row.path, sha256: row.sha256 });
		}
		return hashes.filter(hash => locked.has(hash));
	}

	/**
	 * The parts of the parted blobs among `hashes`, read from their parts'
	 * references without a lock: a delete locks them in the same pass as
	 * their parents. The list cannot change once the parent's row is locked,
	 * since only the parent's own insert writes it.
	 */
	async #partsOf(transaction: SqlSessionStorageTransaction, hashes: readonly string[]): Promise<string[]> {
		return (
			await this.#refsOf(
				transaction,
				hashes.map(hash => `${BLOB_PARTS_PATH}${hash}`),
			)
		).map(row => row.sha256);
	}

	/**
	 * MySQL and MariaDB: which of `paths` have a session row, read without a
	 * lock before the transaction that locks them (see
	 * {@link #lockSessionRowsForWrite}). Read outside it, so that
	 * transaction's first consistent read, which fixes its REPEATABLE READ
	 * snapshot, comes after its locks: the parts and references it then reads
	 * hold every write of those paths that committed. Elsewhere `undefined`.
	 */
	async #sessionRowsThere(operation: PgOperation, paths: readonly string[]): Promise<ReadonlySet<string> | undefined> {
		const look = this.#q.sessionRowsOf;
		if (!look) return undefined;
		const ordered = [...new Set(paths)].sort();
		const rows = (await this.#readOne(operation, look(ordered.length), listValues("p", ordered))) as PathRow[];
		return new Set(rows.map(row => row.path));
	}

	/**
	 * Lock exclusive, in path order, the session rows of `paths` and, with
	 * `under`, every row under its directory, before a delete or a rename
	 * changes any of them: the store's lock order (see {@link #lockBlobRows}).
	 * On MySQL and MariaDB, without `under`, only the rows `there` names are
	 * locked (see {@link #sessionRowsThere}), as {@link #lockBlobRows} does for
	 * blob rows: a locking read of a missing path locks its gap, and an insert
	 * into that gap at another path (a rename's destination, a new session)
	 * would wait for it. Then it answers, as `present`, the paths whose rows
	 * it locked, and the caller changes only those. Otherwise (PostgreSQL, and
	 * MySQL with `under`) it answers, as `locked`, every row it locked, and no
	 * `present`: the caller changes every path. On MySQL and MariaDB the rows under the directory are read
	 * by the directory's key range, with the primary key forced (see
	 * {@link DialectQueries.lockSessionRowsForWrite}): the lock takes those
	 * rows, the gaps between them and the gaps at either end of the range, up
	 * to the nearest row outside it (MariaDB locks the first row past the
	 * range too), and no other row or gap. PostgreSQL locks no gap. With
	 * `under` the statement names only the paths outside the directory: the
	 * range takes the rest. Elsewhere nothing is answered; SQLite runs one
	 * writer at a time.
	 */
	async #lockSessionRowsForWrite(
		transaction: SqlSessionStorageTransaction,
		paths: readonly string[],
		there: ReadonlySet<string> | undefined,
		under?: UnderDirectory,
	): Promise<LockedSessionRows> {
		const lock = this.#q.lockSessionRowsForWrite;
		if (!lock) return { present: undefined, locked: [] };
		const ordered = [...new Set(paths)].sort();
		if (!there || under) {
			// With `under`, a path under its directory is not named: the directory's range reads and locks it already
			// (`startsWith` is the test the delete splits its paths by), and on MySQL a long list of such keys beside
			// the range made the forced read a scan of the whole key (see DialectQueries.lockSessionRowsForWrite).
			const named = under ? ordered.filter(path => !path.startsWith(under.dir)) : ordered;
			const rows = (await run(transaction, lock(named.length, under !== undefined), {
				...listValues("p", named),
				...under,
			})) as PathRow[];
			return { present: undefined, locked: rows };
		}
		// One key per statement (see #lockBlobRows): MySQL may plan an IN list as a scan, which locks other rows.
		const present = new Set<string>();
		for (const path of ordered) {
			if (!there.has(path)) continue;
			const rows = (await run(transaction, lock(1, false), listValues("p", [path]))) as PathRow[];
			for (const row of rows) present.add(row.path);
		}
		return { present, locked: [] };
	}

	/** The references of `paths`, read without a lock. */
	async #refsOf(transaction: SqlSessionStorageTransaction, paths: readonly string[]): Promise<RefRow[]> {
		const rows: RefRow[] = [];
		for (const batch of batches(paths, BLOB_READ_BATCH)) {
			rows.push(...((await run(transaction, this.#q.refsOf(batch.length), listValues("p", batch))) as RefRow[]));
		}
		return rows;
	}

	/**
	 * MySQL and MariaDB: drop the references of `batch`'s blobs from the
	 * paths `byHash` lists for each, paths that had no session row when the
	 * sweep read them. The blobs' rows are locked exclusive first, with no
	 * read before the locks (see {@link #lockBlobRows}; a row that went since
	 * runs the transaction again without it, see {@link #withBlobRows}: a
	 * blob loses its row only once no reference names it, so it has none to
	 * drop); only then are the paths' session rows (by `look`) and references
	 * read, without a lock.
	 * Those reads are the transaction's first consistent read, so its
	 * REPEATABLE READ snapshot is taken after the locks. Every write that
	 * adds, moves or deletes a reference to one of these blobs takes the
	 * blob's row before and keeps it until it commits, so the snapshot holds
	 * each such write that committed, and none runs until this one commits.
	 * A reference is dropped only where the snapshot has it and has no
	 * session row at its path: a write creating the path meanwhile, not yet
	 * committed, then waits for the blob's row and references it again.
	 *
	 * No session row is locked, nor a gap. A dangling path's row is often one
	 * that was just deleted, which InnoDB keeps, delete-marked, until purge
	 * removes it. A lock on that row made a write that creates the path again
	 * wait in its insert's duplicate check; when purge removed the row, InnoDB
	 * turned the waiting lock into a gap lock granted to the write (it keeps a
	 * constraint check's lock that way), and two writes creating paths in one
	 * gap each waited to insert into the gap the other held: a deadlock.
	 */
	async #dropDanglingRefs(
		transaction: SqlSessionStorageTransaction,
		look: (count: number) => Statement,
		batch: readonly string[],
		byHash: ReadonlyMap<string, readonly string[]>,
	): Promise<void> {
		await this.#lockBlobRows(transaction, [], batch, false);
		const paths = [...new Set(batch.flatMap(sha256 => byHash.get(sha256) ?? []))];
		const present = new Set<string>();
		for (const group of batches(paths, BLOB_READ_BATCH)) {
			for (const row of (await run(transaction, look(group.length), listValues("p", group))) as PathRow[]) {
				present.add(row.path);
			}
		}
		// Only references there are: a delete that finds no row still locks a gap on MySQL.
		const there = new Set((await this.#refsOf(transaction, paths)).map(row => `${row.sha256} ${row.path}`));
		for (const sha256 of batch) {
			for (const path of byHash.get(sha256) ?? []) {
				if (present.has(path) || !there.has(`${sha256} ${path}`)) continue;
				await run(transaction, this.#q.deleteRef, { path, sha256 });
			}
		}
	}

	/**
	 * The store's lock order, which every transaction that changes the
	 * session, blob or reference tables follows, so that on MySQL and MariaDB
	 * none of them deadlocks another:
	 *   1. the lease rows of a fenced write (the member's fence);
	 *   2. session rows (and the parts under them), in path order, all locked
	 *      before any of them changes: a write's own row, a delete's and a
	 *      rename's rows (see {@link #lockSessionRowsForWrite}), but for a
	 *      rename's destination with no row, which its UPDATE takes after the
	 *      source's (see docs/session.md, "Races"); the sweep locks none (see
	 *      {@link #dropDanglingRefs});
	 *   3. blob rows, here, in one pass in `sha256` order, parents and parts
	 *      together (shared for `shared`, exclusive for `exclusive`; a hash in
	 *      both is locked exclusive); a delete reads a parted blob's part list
	 *      first, without a lock (see {@link #partsOf}), and a parted blob's
	 *      insert takes its own row in its place among its parts';
	 *   4. reference rows.
	 * No statement after step 3 takes a lock in the session table, and no
	 * statement after step 4's first takes a blob row's lock it does not
	 * hold. A transaction locks every blob row the references it inserts or
	 * deletes name before the first of them; a statement that deletes a
	 * path's references reads them first, without a lock, so their blobs are
	 * among these. `sql-session-storage-lock-order.test.ts` checks each
	 * transaction's statements against this order on every engine.
	 * Answers the hashes whose rows the table holds and this locked; only rows
	 * there are are locked, since a locking read of a missing key locks a gap
	 * on MySQL. On MySQL and MariaDB each row is locked by a statement of its
	 * own, a `const` read of one key: MySQL may plan an `IN` list over a small,
	 * changing table as a scan of the whole primary key, which waits for and
	 * locks every row it passes, rows of other keys too, from the lowest key.
	 * SQLite runs one write at a time, and only reads which rows there are.
	 * Without `look`, every key is locked with no read before, for a caller
	 * whose first consistent read must come after the locks (see
	 * {@link #dropDanglingRefs}, {@link sweepBlobs} and {@link #keepAfter});
	 * its keys are rows that were there when it read them, but a sweep may
	 * have taken one since. On MySQL and MariaDB at REPEATABLE READ the lock
	 * of a key whose row went finds no row and, once purge has removed the
	 * entry the sweep marked deleted, locks the gap where the row was, from
	 * the row before it to the row after it: an insert of any blob whose hash
	 * sorts into that gap, one no transaction here names, would wait for this
	 * transaction to end (a sweep between a delete and its record made an
	 * unrelated blob insert run out its lock wait in the record). So on MySQL
	 * and MariaDB the lock that finds no row throws {@link BlobRowGone} before
	 * any other statement: the transaction rolls back, which ends that gap
	 * lock one round trip after it was taken, and the caller runs it again
	 * without the key ({@link #withBlobRows}). It throws at READ COMMITTED
	 * too, where the lock of a missing key takes no gap and the transaction
	 * could go on without the key: the store does not read the session's
	 * isolation level (the server's default or the client's setting decides
	 * it), and the throw costs one more transaction, only in the race above.
	 * PostgreSQL locks nothing for a missing row, and such a key is left out.
	 */
	async #lockBlobRows(
		transaction: SqlSessionStorageTransaction,
		shared: Iterable<string>,
		exclusive: Iterable<string> = [],
		look = true,
	): Promise<Set<string>> {
		const modes = new Map<string, boolean>();
		for (const hash of shared) modes.set(hash, false);
		for (const hash of exclusive) modes.set(hash, true);
		const locked = new Set<string>();
		for (const batch of batches([...modes.keys()].sort(), BLOB_READ_BATCH)) {
			let there = new Set(batch);
			if (look) {
				const rows = await run(transaction, this.#q.selectBlobSizes(batch.length), listValues("h", batch));
				there = new Set((rows as HashRow[]).map(row => row.sha256));
			}
			// One statement per run of rows of one mode, so the rows are locked in `sha256` order across modes; on
			// MySQL one statement per row.
			let group: string[] = [];
			const flush = async (): Promise<void> => {
				if (group.length === 0) return;
				const exclusiveGroup = modes.get(group[0] ?? "") === true;
				const rows = (await run(
					transaction,
					this.#q.lockBlobs(group.length, exclusiveGroup),
					listValues("h", group),
				)) as HashRow[];
				for (const row of rows) locked.add(row.sha256);
				// One key per statement here: a key this did not lock has no row, and at REPEATABLE READ its gap is
				// locked; at READ COMMITTED too the transaction runs again without it (see above).
				const gone = look || this.#adapter !== "mysql" ? [] : group.filter(hash => !locked.has(hash));
				if (gone.length > 0) throw new BlobRowGone(gone);
				group = [];
			};
			for (const hash of batch) {
				if (!there.has(hash)) continue;
				const next = this.#adapter === "mysql" || modes.get(group[0] ?? "") !== modes.get(hash);
				if (group.length > 0 && next) await flush();
				group.push(hash);
			}
			await flush();
		}
		return locked;
	}

	/**
	 * Run `work` in a write transaction of its own, as `operation` and under
	 * no session's fence, over `keys`: blob rows it locks with no read before
	 * (see {@link #lockBlobRows}). When a key's row has gone, which on MySQL
	 * and MariaDB ends the transaction at its lock ({@link BlobRowGone}),
	 * `work` runs again in a new one with the keys whose rows are left, and so
	 * at most once more per key.
	 */
	async #withBlobRows(
		operation: PgOperation,
		keys: readonly string[],
		work: (transaction: SqlSessionStorageTransaction, live: readonly string[]) => Promise<void>,
	): Promise<void> {
		const gone = new Set<string>();
		for (;;) {
			const live = keys.filter(hash => !gone.has(hash));
			try {
				await this.#fencedTransaction(operation, [], transaction => work(transaction, live));
				return;
			} catch (err) {
				if (!(err instanceof BlobRowGone) || err.hashes.every(hash => gone.has(hash))) throw err;
				for (const hash of err.hashes) gone.add(hash);
			}
		}
	}

	/**
	 * Delete each blob row of `locked` (rows {@link #lockBlobRows} locked
	 * exclusive in this transaction, with their parts) that no reference names
	 * any more, with the parts of a parted one; answers the hashes deleted and
	 * the parents left whole for the sweep's next pass. Only the sweep
	 * deletes, and it locks those rows before its first read without a lock,
	 * so {@link #unreferenced} sees every reference committed before the
	 * locks; a write that locks after this commits finds the row gone and
	 * lands it again.
	 *
	 * `held` is every row that lock pass took, the parts the sweep read for
	 * its candidates with them, and `eligible` the ones of those that may go:
	 * older than the cutoff by the row's own `created_ms`, read after the
	 * locks (see {@link #agesUnderLock}), and named by no transcript gc read.
	 * A row is judged, and deleted, only when it is eligible, at every depth:
	 * a row a store landed again inside the write grace is new whatever
	 * directory that store writes from, and a part a transcript names stays
	 * when its parent goes, as the blob it is.
	 *
	 * A part a parent's list names that the pass does not hold is one of two.
	 * - The table has no row for it: the parent lost that part. The parent
	 *   goes with the parts it has left and its whole part list; for the lost
	 *   part only its reference goes, by its key, and no row (a store that
	 *   lands that hash meanwhile, for itself or another parent, keeps it with
	 *   a reference of its own). Left whole, such a parent stayed on every
	 *   sweep with the parts it had left.
	 * - The table has its row: the part came after this pass took its rows
	 *   (its row had gone at an earlier attempt's lock and a store landed it
	 *   again, see {@link #withBlobRows}, or the list is one a store wrote
	 *   after the sweep read it). To judge that part the sweep would have to
	 *   lock it now, after the parent, and a part can sort below its parent: a
	 *   write that holds the part and waits for the parent is then a deadlock
	 *   (MySQL and MariaDB answer 1213 and roll one of the two back, the write
	 *   as readily as the sweep). So the sweep asks for no lock after the pass
	 *   that took its rows, and nothing it holds is released early. The parent
	 *   keeps its row and its part references for the sweep's next pass, which
	 *   reads that list before it locks and so takes the whole set in one pass
	 *   in `sha256` order (see {@link sweepBlobs}). On the sweep's `last`
	 *   pass it is not left again: the parent goes, as one that lost the part
	 *   does, and the part keeps its row.
	 *
	 * A part reference goes by its key with no lock on the part. Only a holder
	 * of the parent's row writes or deletes the parent's part list, and
	 * deleting a reference can only make a collector whose read precedes this
	 * commit keep a part it could have taken, never take one still named.
	 */
	async #deleteOrphans(
		transaction: SqlSessionStorageTransaction,
		locked: readonly string[],
		held: ReadonlySet<string>,
		eligible: ReadonlySet<string>,
		last: boolean,
	): Promise<SweptRows> {
		const swept: SweptRows = { deleted: [], deferred: [], claimed: 0, unaged: 0 };
		if (locked.length === 0) return swept;
		const unreferenced = await this.#unreferenced(transaction, locked);
		if (unreferenced.length === 0) return swept;
		const lists = await this.#refsOf(
			transaction,
			unreferenced.map(hash => `${BLOB_PARTS_PATH}${hash}`),
		);
		// Of the listed parts this pass does not hold, the ones whose rows the table has came after its locks; the
		// sweep's last pass defers none.
		const unheld = [...new Set(lists.map(row => row.sha256).filter(hash => !held.has(hash)))];
		const back = last ? new Set<string>() : await this.#blobRowsThere(transaction, unheld);
		const deferred = new Set(
			lists.filter(row => back.has(row.sha256)).map(row => row.path.slice(BLOB_PARTS_PATH.length)),
		);
		swept.deferred.push(...deferred);
		const orphans = unreferenced.filter(hash => !deferred.has(hash));
		if (deferred.size > 0) {
			logger.info("Left session blobs to the sweep's next pass: a part of each came after this pass locked", {
				blobs: deferred.size,
			});
		}
		if (orphans.length === 0) return swept;
		const parts = new Set<string>();
		let unlocked = 0;
		for (const row of lists) {
			if (deferred.has(row.path.slice(BLOB_PARTS_PATH.length))) continue;
			// The parent's row is held, and only a holder of it writes or deletes its part list, so this takes the
			// reference by its key with no lock on the part (a part this pass does not hold keeps its row).
			await run(transaction, this.#q.deleteRef, { path: row.path, sha256: row.sha256 });
			if (held.has(row.sha256)) parts.add(row.sha256);
			else unlocked++;
		}
		if (unlocked > 0) {
			logger.warn("Deleting session blobs with the parts this sweep holds: the others are lost or came back", {
				parts: unlocked,
			});
		}
		for (const batch of batches(orphans, BLOB_READ_BATCH)) {
			await run(transaction, this.#q.deleteBlobs(batch.length), listValues("h", batch));
		}
		if (this.#kept) {
			// The records of the rows this collected: a kept hash whose row goes keeps no record of it.
			for (const batch of batches(orphans, BLOB_READ_BATCH)) {
				await run(transaction, this.#q.deleteKept(batch.length), listValues("h", batch));
			}
		}
		this.blobs.forget(orphans);
		logger.info("Deleted session blobs no session names any more", { blobs: orphans.length });
		swept.deleted.push(...orphans);
		// The parts of what went, judged as the parents were: a part a transcript names, or one younger than the
		// cutoff, is not eligible and stays as the blob it is.
		const below = await this.#deleteOrphans(
			transaction,
			[...parts].filter(hash => eligible.has(hash)),
			held,
			eligible,
			last,
		);
		swept.deleted.push(...below.deleted);
		swept.deferred.push(...below.deferred);
		return swept;
	}

	/**
	 * Of `hashes`, the ones the blob table holds a row for, read without a
	 * lock. The sweep asks this of the parts a parent lists that its lock
	 * pass did not take, to tell a part that came after those locks from one
	 * the parent has lost (see {@link #deleteOrphans}).
	 */
	async #blobRowsThere(transaction: SqlSessionStorageTransaction, hashes: readonly string[]): Promise<Set<string>> {
		const there = new Set<string>();
		for (const batch of batches(hashes, BLOB_READ_BATCH)) {
			const rows = (await run(
				transaction,
				this.#q.selectBlobSizes(batch.length),
				listValues("h", batch),
			)) as HashRow[];
			for (const row of rows) there.add(row.sha256);
		}
		return there;
	}

	/**
	 * The ages of `locked` (blob rows {@link #lockBlobRows} locked exclusive
	 * in this transaction), read without a lock with the database's clock in
	 * the same statement. The sweep chose its candidates from a read of its
	 * own, before the transaction; between that read and these locks a write
	 * can claim a row (see {@link insertBlob}), and another collector can
	 * delete a hash's row and a store of any directory land the same hash
	 * again, with a `created_ms` of its own. That row is a blob a session
	 * wrote within gc's write grace, whose references a write may still be
	 * about to insert, so the sweep reads each locked row's age here: a row is
	 * `old` only when both `clock`'s reading, the one the candidates were
	 * chosen by, and this statement's put its stamp more than the grace back.
	 * `restamped` are the rows the first reading puts inside the grace: of
	 * the candidates, rows stamped since the sweep chose them. When the two
	 * readings differ by more than the time this process measured between
	 * them, give or take {@link SWEEP_CLOCK_SLACK_MS}, they are not one clock
	 * read twice, and the rows they disagree on, old by one and new by the
	 * other, are `unaged`: the sweep cannot establish their age and keeps
	 * them.
	 *
	 * It is the transaction's first read without a lock, which on MySQL and
	 * MariaDB at REPEATABLE READ fixes the snapshot after the locks (see
	 * {@link #unreferenced}); PostgreSQL's READ COMMITTED gives the statement
	 * every commit before it.
	 */
	async #agesUnderLock(
		transaction: SqlSessionStorageTransaction,
		locked: readonly string[],
		clock: SweepClock,
	): Promise<{ old: Set<string>; restamped: Set<string>; unaged: Set<string> }> {
		const ages = { old: new Set<string>(), restamped: new Set<string>(), unaged: new Set<string>() };
		for (const batch of batches(locked, BLOB_READ_BATCH)) {
			const sentAt = performance.now();
			const rows = (await run(transaction, this.#q.blobAges(batch.length), listValues("h", batch))) as BlobAgeRow[];
			const readAt = performance.now();
			if (rows.length === 0) continue;
			const nowMs = rowTime(rows[0]?.now_ms, "blobAges.now_ms");
			// The second reading is one clock with the first when it is as far past it as this process's time says.
			const oneClock =
				Number.isFinite(nowMs) &&
				nowMs >= clock.nowMs + (sentAt - clock.readAt) - SWEEP_CLOCK_SLACK_MS &&
				nowMs <= clock.nowMs + (readAt - clock.sentAt) + SWEEP_CLOCK_SLACK_MS;
			if (!oneClock) {
				logger.warn("The database's clock read differently beside the blob rows than when the sweep started", {
					startMs: clock.nowMs,
					underLockMs: nowMs,
					elapsedMs: Math.round(readAt - clock.sentAt),
				});
			}
			for (const row of rows) {
				const createdMs = rowTime(row.created_ms, "blobAges.created_ms");
				const byStart = createdMs < clock.nowMs - clock.graceMs;
				// A reading that is not a number puts no row past the grace.
				const byLock = Number.isFinite(nowMs) && createdMs < nowMs - clock.graceMs;
				if (byStart && byLock) ages.old.add(row.sha256);
				if (!byStart) ages.restamped.add(row.sha256);
				if (!oneClock && byStart !== byLock) ages.unaged.add(row.sha256);
			}
		}
		return ages;
	}

	/**
	 * Of `locked` (blob rows {@link #lockBlobRows} locked exclusive in this
	 * transaction), the hashes no reference row names, read without a lock.
	 * A blob's row orders this read against every write that changes its
	 * references: a write that adds one holds the row shared (or inserted
	 * it) until it commits, and a write that moves or deletes one holds the
	 * row too, so once this transaction holds the row, each such write has
	 * committed or waits for this one to end. Each caller locks the rows
	 * before its first read without a lock (the sweep, see
	 * {@link sweepBlobs}; a delete's record, see {@link #keepAfter}): on MySQL
	 * and MariaDB at REPEATABLE READ that read fixes the snapshot after the
	 * locks, so it holds every reference those writes left, and PostgreSQL's
	 * level for the store's writes, READ COMMITTED, gives each statement every
	 * commit before it.
	 *
	 * A locking read of the `sha256` index, as the delete's check was (`…
	 * WHERE sha256 = ? LIMIT 1 LOCK IN SHARE MODE`, inside its transaction),
	 * took at REPEATABLE READ on MySQL 8.4 and MariaDB 11.8 a next-key lock
	 * whose gap ran past the blob's own entries: inserts of references to the
	 * blob at a path before its first, and to the blobs whose hashes sort next
	 * to it, waited for the delete's COMMIT.
	 *
	 * The answer is about the reference index alone, and the index is not
	 * known to be complete: a transcript that names a hash in its bytes with
	 * no reference row of its own is invisible here. Only a reader of
	 * transcript content can say a blob is unused, and that read cannot
	 * happen under these locks (see {@link #keepOrphans}).
	 */
	async #unreferenced(transaction: SqlSessionStorageTransaction, locked: readonly string[]): Promise<string[]> {
		const referenced = new Set<string>();
		for (const batch of batches(locked, BLOB_READ_BATCH)) {
			const rows = (await run(transaction, this.#q.referenced(batch.length), listValues("h", batch))) as HashRow[];
			for (const row of rows) referenced.add(row.sha256);
		}
		return locked.filter(hash => !referenced.has(hash));
	}

	/**
	 * After a delete or a replacing rename commits, keep and record
	 * ({@link #keepOrphans}), in a transaction of its own, the blobs of
	 * `taken` (the rows its transaction locked exclusive and took references
	 * of) that no reference names now. It locks their rows exclusive with no
	 * read before, so it waits for every write that holds one, and then its
	 * first read without a lock sees each reference those writes left (see
	 * {@link #unreferenced}). The delete's own transaction reads earlier (the
	 * parts, ids and references of its rows), so on MySQL and MariaDB at
	 * REPEATABLE READ its snapshot can hold a reference that a write deleted
	 * before the delete took the blob's row; a locking read of that
	 * reference, to see past the snapshot, made MariaDB 11.8 roll the delete
	 * back and run it again (error 1020, under `innodb_snapshot_isolation`).
	 * A row a sweep took between the two is skipped: on MySQL and MariaDB its
	 * lock ends the transaction, which runs again without it (see
	 * {@link #withBlobRows}), so the record holds no lock of the gap where the
	 * row was. A process that ends
	 * between the two leaves the rows kept and unrecorded: the record is a
	 * candidate list, and the sweep finds a row no reference names by itself.
	 */
	async #keepAfter(operation: PgOperation, taken: readonly string[]): Promise<void> {
		if (taken.length === 0) return;
		try {
			await this.#withBlobRows(operation, taken, async (transaction, live) => {
				const locked = await this.#lockBlobRows(transaction, [], live, false);
				await this.#keepOrphans(
					transaction,
					live.filter(hash => locked.has(hash)),
				);
			});
		} catch (err) {
			// The delete has committed and its blobs are kept: a record that fails costs a candidate, not the delete.
			logger.warn("SqlSessionStorage could not record the blobs a delete kept; the delete stands", {
				blobs: taken.length,
				reason: toError(err).message,
			});
		}
	}

	/**
	 * What a session delete does with the blobs it leaves with no reference
	 * ({@link remove}, and the destination a rename overwrites, see
	 * {@link #moveOnce}): keep every one of them, and record it in
	 * `<table>_kept`, in a transaction right after the delete's (see
	 * {@link #keepAfter}), for a collection that runs later and outside both.
	 *
	 * The decision a delete can make here is about the reference index alone
	 * (see {@link #unreferenced}), and that index is not known to be
	 * complete. Deleting on it took a blob whose only reference rows belonged
	 * to the deleted session while a surviving transcript still named the
	 * hash in its bytes: removing one session's files harmed another
	 * session's attachment. Ruling that out means reading every surviving
	 * transcript, with this delete's exclusive locks held for the whole scan
	 * (611.62 GB, about 231 hours, on the store this was measured on), so the
	 * content check is not available at this point. A collection that runs
	 * outside the transaction can afford exactly that read — and must make
	 * it: whoever builds it answers the same question by reading content, not
	 * by trusting the index, or the defect comes back on a longer timer.
	 *
	 * What is kept is the closure through `blob:sha256:<hash>`: a parted
	 * blob's parts go with their parent, so a parent kept without its parts
	 * would be a row whose content cannot be read. The parts' reference rows
	 * are left in place, which is what keeps them from any later pass by the
	 * index, and they are recorded too.
	 *
	 * The record is bookkeeping, not the guard: a store with no kept table
	 * ({@link #kept}) keeps the blobs all the same. The record is keyed by
	 * hash and tied to no session row, so the dangling-reference sweep
	 * ({@link DialectQueries.danglingRefs}) cannot take it with a session that
	 * goes. A kept blob stays in this store's memory of the blobs it holds:
	 * {@link SqlBlobTier.forget} is for a row that went, and a write that
	 * names a kept blob finds its row where it left it.
	 */
	async #keepOrphans(transaction: SqlSessionStorageTransaction, locked: readonly string[]): Promise<string[]> {
		if (locked.length === 0) return [];
		const orphans = await this.#unreferenced(transaction, locked);
		if (orphans.length === 0) return [];
		const closure = new Set(orphans);
		let frontier: readonly string[] = orphans;
		while (frontier.length > 0) {
			const next: string[] = [];
			// The parts of each kept blob, read from their references, which this keeps: the parent's row is locked,
			// so its list cannot change (see #partsOf). A part is stored whole, so one pass answers; the loop makes
			// the closure transitive whatever a later layout does, and a hash it has reaches it only once.
			for (const hash of await this.#partsOf(transaction, frontier)) {
				if (closure.has(hash)) continue;
				closure.add(hash);
				next.push(hash);
			}
			frontier = next;
		}
		const kept = [...closure].sort();
		// After a failed record the store skips a bounded run of keep attempts before it tries again (see
		// #keptPause), so a transient fault does not cost the record for the whole process and a lasting one is
		// retried rarely. The line says which of the three silences this is, since `recorded: false` reads the
		// same for a store with no usable table, one that is paused, and an attempt that failed just now: a reader
		// of one line would otherwise have to find a warning up to a pause's length behind it.
		const paused = this.#keptPause > 0;
		if (paused) this.#keptPause--;
		const recorded = this.#kept && !paused && (await this.#recordKept(transaction, kept));
		logger.info("Kept session blobs no reference names any more, for a collection that reads transcripts", {
			blobs: kept.length,
			recorded,
			...(recorded
				? {}
				: {
						why: !this.#kept ? "no usable kept table" : paused ? "the record is paused" : "the record failed",
						keptPause: this.#keptPause,
					}),
		});
		return kept;
	}

	/**
	 * Record `kept` in `<table>_kept` inside {@link #keepAfter}'s transaction,
	 * behind a savepoint, and answer whether the records went in. The record
	 * is a candidate list for a later collection, never the guard: the blobs
	 * are kept whatever happens here, and the delete has committed before
	 * this starts, so no failure here undoes or fails a delete.
	 *
	 * What a failure does, in the shapes it comes in. Any of them pauses the
	 * record for the next {@link KEPT_PAUSE_DELETES} keep attempts, so a fault
	 * that passes costs a few records and one that lasts is tried again
	 * rarely; a new store on the same database probes afresh. The count is of
	 * attempts, not of deletes: a delete the store runs again decrements it
	 * once per attempt, so 64 attempts bound 64 deletes from above and can be
	 * as few as 13 (five attempts each) — the error is towards recording less,
	 * never towards recording a row that is not there.
	 * - A lock timeout or a conflict the store runs a write again for
	 *   ({@link isLockTimeoutError}, {@link isRetryableConflict}) is thrown as
	 *   it is: MySQL and MariaDB with `innodb_rollback_on_timeout` roll the
	 *   whole transaction back on a timeout. A retryable conflict the store
	 *   runs again itself ({@link #retryConflicts}); a lock timeout ends the
	 *   record's transaction, and {@link #keepAfter} logs it.
	 * - Any other failure rolls back to the savepoint (PostgreSQL would
	 *   otherwise refuse every later statement of the transaction), and the
	 *   transaction commits without the record.
	 * - A rollback to the savepoint that itself fails leaves a transaction
	 *   whose state cannot be reasoned about, so the original error is thrown
	 *   with both failures logged, and the record's transaction rolls back.
	 *
	 * {@link #openKeptTable} keeps the common cases out of here.
	 */
	async #recordKept(transaction: SqlSessionStorageTransaction, kept: readonly string[]): Promise<boolean> {
		const table = `${this.#table}_kept`;
		try {
			// The one statement of the record that is not behind the savepoint, since it makes it. It changes
			// nothing, so a transaction that refuses it is already lost and its own COMMIT will say so; this adds
			// no failure of its own to the delete.
			await transaction.unsafe("SAVEPOINT omp_session_kept");
		} catch (err) {
			this.#keptPause = KEPT_PAUSE_DELETES;
			logger.warn("SqlSessionStorage could not open a savepoint to record the blobs a delete kept", {
				table,
				blobs: kept.length,
				reason: toError(err).message,
			});
			return false;
		}
		try {
			const keptMs = Date.now();
			for (const sha256 of kept) await run(transaction, this.#q.insertKept, { sha256, kept: keptMs });
			await transaction.unsafe("RELEASE SAVEPOINT omp_session_kept");
			return true;
		} catch (err) {
			this.#keptPause = KEPT_PAUSE_DELETES;
			const reason = toError(err).message;
			if (isLockTimeoutError(err) || isRetryableConflict(err)) {
				logger.warn("SqlSessionStorage stops recording the blobs a delete keeps; the delete stands", {
					table,
					blobs: kept.length,
					reason,
				});
				throw err;
			}
			try {
				await transaction.unsafe("ROLLBACK TO SAVEPOINT omp_session_kept");
			} catch (rollbackErr) {
				logger.warn(
					"SqlSessionStorage could not undo its record of the blobs a delete kept; the record rolls back",
					{
						table,
						blobs: kept.length,
						reason,
						rollback: toError(rollbackErr).message,
					},
				);
				throw err;
			}
			logger.warn("SqlSessionStorage could not record the blobs a delete kept; the blobs are kept all the same", {
				table,
				blobs: kept.length,
				reason,
			});
			return false;
		}
	}

	/**
	 * SQLite: count a write of `path` by this client, in its slot (wrapping at
	 * 2^32). Called inside the write's transaction, which holds the call
	 * queue, so a chunked read of `path` that this write lands within takes
	 * another count at its end (see {@link SqliteWrites}).
	 */
	#wrote(path: string): void {
		const slots = this.#sqliteWrites?.slots;
		if (slots) slots[sqliteWriteSlot(path)]++;
	}

	/**
	 * Whether `path`'s staging sets are named by its hash: on MySQL, a path
	 * longer than {@link MYSQL_PLAIN_STAGING_CHARS} characters, whose
	 * `<path>#staging-<epoch>-<id>` would not fit the 512-character `path`
	 * column.
	 */
	#hashesStaging(path: string): boolean {
		return this.#adapter === "mysql" && [...path].length > MYSQL_PLAIN_STAGING_CHARS;
	}

	/**
	 * Starts the names of `path`'s staging sets: `<path>#staging-`, or, where
	 * {@link #hashesStaging}, {@link HASHED_STAGING}, the SHA-256 of `path` in
	 * hex and `#staging-` (86 characters, so every staging path of it fits).
	 * Either is `path`'s alone, so a range from it reaches no other path's
	 * staging sets.
	 */
	#stagingPrefix(path: string): string {
		if (!this.#hashesStaging(path)) return `${path}${STAGING_MARK}`;
		return `${HASHED_STAGING}${new Bun.CryptoHasher("sha256").update(path).digest("hex")}${STAGING_MARK}`;
	}

	/**
	 * Delete every staging set named from `prefix`, a path's staging prefix
	 * ({@link #stagingPrefix}), whatever its age: a path that goes takes its
	 * unfinished full writes with it.
	 */
	#deleteStagingFrom(transaction: SqlSessionStorageTransaction, prefix: string): Promise<void> {
		// The largest epoch bounds every name: code-point and locale collations alike order
		// staging names by their epoch digits, while a punctuation bound sorts before digits
		// in some (ICU puts ":" before "0").
		return this.#deleteStaging(transaction, prefix, `${prefix}${"9".repeat(STAGING_EPOCH_DIGITS)}`);
	}

	/** Delete the staging parts whose names run from `low` (a path's staging prefix) up to, not including, `high`. */
	async #deleteStaging(transaction: SqlSessionStorageTransaction, low: string, high: string): Promise<void> {
		const range = { low, high, len: [...low].length };
		// As in #deleteParts: on MySQL a DELETE that matches nothing still takes a gap lock.
		if (this.#adapter === "mysql" && (await run(transaction, this.#q.hasStaging, range)).length === 0) return;
		await run(transaction, this.#q.deleteStaging, range);
	}
}
