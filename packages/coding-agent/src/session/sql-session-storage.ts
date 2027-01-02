import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type FileLockHandle, getBlobsDir, isEnoent, logger, postmortem, Snowflake, toError } from "@oh-my-pi/pi-utils";
import { digestStream } from "../utils/file-hash";
import { BLOB_PREFIX, type SessionBlobSweep, type SessionBlobTier } from "./blob-store";
import {
	exitWritesDeadline,
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageBackendScope,
	type SessionStorageChunk,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
	type SessionStorageReadTitle,
	type SessionStorageStoredWindow,
	type SessionStorageWindowRead,
} from "./indexed-session-storage";
import {
	deletePathsDigest,
	type JournalOutcome,
	type JournalRevision,
	type JournalTag,
	type JournalWriteBase,
	newWriteId,
	REQUEST_ID_RE,
	type RequestResult,
	type RequestRevision,
	type RequestSettle,
	type SessionWriteRequest,
	sameRevision,
	writeIdTag,
	xminTag,
} from "./journal-revision";
import { SESSION_TITLE_SLOT_BYTES, SESSION_TITLE_SLOT_ENTRY_TYPE } from "./session-entries";
import { CANONICAL_SESSION_ID_RE } from "./session-id-format";
import { STALE_STAGING_MS, utf8PartEnd, utf8Parts } from "./session-staging";
import {
	canonicalSessionIdPrefixEnd,
	isCanonicalSessionIdPrefix,
	MAX_SESSION_HEADER_NESTING,
	MAX_STORED_SESSION_ID_CHARS,
	type SessionAcquireOptions,
	type SessionClaimHolder,
	type SessionClaimOptions,
	SessionLeaseFenceTimeoutError,
	SessionLeaseLostError,
	SessionReadConflictError,
	type SessionStorage,
	SessionWriteConflictError,
	SessionWriteOutcomeUnknownError,
	SessionWriteVoidError,
	sessionHeaderIdInPrefix,
	sessionIdRowKey,
	sessionLeaseId,
	storedSessionHeader,
	storedSessionId,
	tryAcquireSessionLock,
} from "./session-storage";
import { eexist, enoent } from "./session-storage-errors";
import type { SessionTitleUpdate } from "./session-title-slot";
import { type PgLane, pgLaneGate } from "./sql-session-postgres-lanes";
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
 * On MySQL the store runs on it the snapshot transaction of a chunked read
 * and of each read that returns a revision (a whole read and
 * `readStoredRevision`), which it opens and ends itself: `SET TRANSACTION
 * ISOLATION LEVEL REPEATABLE READ`, `START TRANSACTION`, the read's
 * statements, then `COMMIT`; a chunked read's check at its end runs after
 * that, on the client. A store that claims sessions also runs on one each
 * claim attempt (`SELECT CONNECTION_ID()`, then `START TRANSACTION`, its
 * lease statements and `COMMIT` or `ROLLBACK`, each sent with its values
 * written into its text and a comment that names the attempt), each fenced
 * write (`START TRANSACTION`, the fence and the write, then `COMMIT` or
 * `ROLLBACK`), and a claim's header read. A lost write's settle runs its
 * locking read on one. The bound of a lease statement's reply closes the
 * connection it gave up on (see `LeaseReplyBound`).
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
 * Bun.SQL-compatible client. On SQLite the store issues `BEGIN IMMEDIATE` /
 * `COMMIT` through `unsafe()` itself and runs one call at a time per client,
 * because Bun's SQLite adapter has a single connection. On PostgreSQL the
 * store sends nothing through the client's own `unsafe()` or `transaction()`:
 * it runs every statement on a connection that `reserve()` gives it (see
 * {@link SqlSessionStorageReservedConnection}). On MySQL and MariaDB every
 * journal write runs on such a connection, in `START TRANSACTION ... COMMIT`
 * with its `COMMIT` handed over by the store, and so does a read's snapshot
 * and, in a store that claims sessions, each claim attempt, its header reads
 * and each fenced write (see `reserve`). So a PostgreSQL, MySQL or MariaDB
 * client must provide `reserve()`, and `create()` refuses one without it;
 * SQLite never calls it.
 */
export interface SqlSessionStorageClient extends SqlSessionStorageTransaction {
	transaction(callback: (transaction: SqlSessionStorageTransaction) => Promise<void>): Promise<void>;
	/**
	 * One server connection for the store alone (see
	 * {@link SqlSessionStorageReservedConnection}); `Bun.SQL` provides it, and
	 * a PostgreSQL, MySQL or MariaDB store needs it. On PostgreSQL the store
	 * runs every transaction on one. On MySQL and MariaDB every journal write
	 * runs on one, and a chunked read from inside the title slot, a whole read
	 * and `readStoredRevision` each run their snapshot transaction on one, at
	 * REPEATABLE READ whatever the level of the session or the server is. A
	 * MySQL claim attempt, its header reads and a fenced write run on one too,
	 * so the bound of a lease statement's reply checks the connection before
	 * anything is sent on it and closes it when it gives up. A write whose
	 * statement needs more than a pooled connection opened before a raise of
	 * `max_allowed_packet` holds runs on one whose own value holds it, a fenced
	 * write's bound checking that one too. SQLite never calls it.
	 */
	reserve?(): Promise<SqlSessionStorageReservedConnection>;
	/**
	 * `Bun.SQL` exposes the parsed connection options here. We only consult
	 * `adapter` to pick the dialect; the field is typed as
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

export interface SqlSessionStorageOptions {
	/** Connected `Bun.SQL` instance (PostgreSQL, MySQL, or SQLite). */
	client: SqlSessionStorageClient;
	/**
	 * Override the auto-detected adapter. Useful when the client is wrapped
	 * (e.g. by a pool) and `client.options.adapter` is unreliable.
	 */
	adapter?: SqlSessionStorageAdapter;
	/**
	 * Session table name. Default: `omp_session_files`; appended parts live in
	 * `<table>_parts`, blobs a session cannot draw again in `<table>_blobs`,
	 * and the session id each stored file's header names in `<table>_ids`.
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
	 * Default: true. With false, `create()` runs no DDL and refuses to start
	 * unless the schema docs/session.md ("SQL session storage") describes is
	 * in place, the id table aside: a store that finds none runs in no-ids
	 * mode. Use it when the tables are owned by an external migration.
	 */
	createTable?: boolean;
	/**
	 * Largest blob one row of `<table>_blobs` holds; a larger one is stored
	 * as parts of at most this size. Must be an integer of at least 128.
	 * Default: 512 MiB, or the server's `max_allowed_packet` less 1 MiB on
	 * MySQL and MariaDB when that is smaller; a packet limit that leaves less
	 * than 128 bytes is refused.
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
	/** Each stored file whose path is `LIKE @pattern`, with `!` as the escape character. */
	loadNamed: Statement;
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
	 * this list is empty there): grow the session row's `byte_len` by the
	 * line's `@len` bytes (taking its row lock), then insert `@content`, the
	 * line's first part, at the old length, on SQLite with a rowid from `@now`
	 * (see {@link partRowids}), in one transaction. The parts past the first
	 * follow, one {@link insertPart} each, in the same transaction. Where the
	 * line landed, for the id row rule: SQLite's first statement returns the
	 * new `byte_len`, and where the stored bytes ended before it (`stored_end`,
	 * as {@link storedEnd} reads it); MySQL's return nothing.
	 */
	append: readonly Statement[];
	/**
	 * PostgreSQL's append: one statement, every value
	 * bound, the second of the transaction's three round trips (see
	 * `SqlSessionStorageBackend.#appendTransaction`). Its steps:
	 * - `size`, when `@expected` is not null (a store that claims sessions):
	 *   the session row's `byte_len`, row-locked, waiting for another
	 *   writer's lock of the row as {@link lockSize} does;
	 * - `grown`: the session row grown by `@len` bytes, with `mtime_ms` set to
	 *   `@mtime` (inserted when missing), when no size was expected or `size`
	 *   found it (a missing row counting as 0);
	 * - `appended`: the line as one part at the old length (`@o0`, 0), holding
	 *   `@c0`; none for an empty line (`@c0` bound as NULL);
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
	 * - `locked`: the rows of the blobs `@hashes` names that the table holds,
	 *   share-locked in `sha256` order (as {@link lockBlobs} locks them), and
	 *   `referenced`: the references of `@path` to every hash `@hashes` names,
	 *   inserted once `locked` holds the rows there are.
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
	 * `undecided` (null for bytes outside the header window) and `decided`,
	 * which says the same decision once more, computed on its own: true where
	 * the statement applied the id row rule or the bytes needed none, false
	 * where it left the rule to the store. A client that drops or flips one of
	 * the three answers leaves them disagreeing, and the store refuses. With
	 * `reports`, it also returns `left_tag`, the grown row's `xmin` as text:
	 * the revision the append left, beside `byte_len`.
	 */
	pgAppend: ((idRows: boolean, tagged?: boolean, reports?: boolean) => Statement) | undefined;
	/** The session's `byte_len`, row-locked for the rest of the transaction where the dialect can. */
	lockSize: Statement;
	/**
	 * The session row's `byte_len` and tag (`xmin::text` on PostgreSQL, `write_id` elsewhere), row-locked for the
	 * rest of the transaction where the dialect can, as {@link lockSize} locks it.
	 */
	lockRevision: Statement;
	/** The session row's `byte_len` and tag, read without a lock. */
	storedRevision: Statement;
	/**
	 * The path, `byte_len` and tag of the session rows of `count` paths, bound as `@p0` to `@p<count - 1>`, read
	 * without a lock: a delete's frozen target set (CHAIN9 section 3), of rows its transaction locked already.
	 */
	revisionsOf(count: number): Statement;
	/**
	 * The session row's revision, locked shared for the rest of the transaction (CHAIN9 section 9a): PostgreSQL
	 * `FOR SHARE`, MySQL and MariaDB `LOCK IN SHARE MODE`, SQLite as read under the transaction's `BEGIN IMMEDIATE`.
	 * A reference insert compares it with the revision its hashes were read from.
	 */
	gateRevision: Statement;
	/**
	 * Where `path`'s stored bytes end (`stored_end`), in UTF-8 bytes on every database encoding: where its last part
	 * ends, else where the session row's own content ends (a part starts where the bytes before it end), read from
	 * the rows themselves, not from `byte_len`. An append on MySQL or PostgreSQL that took its landing offset from a
	 * size a client answered reads it, under the session row's lock, to check that offset against the bytes the file
	 * holds; SQLite's first {@link append} statement returns it beside the size, in the same statement.
	 */
	storedEnd: Statement;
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
	 * `affectedRows`; the update sets a new `write_id`, so a row it matched counts as changed).
	 */
	updateTitle: Statement;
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
	/**
	 * The session's size, the byte length of the row's own content and its
	 * bytes from `@offset` on, at most `@take` of them and at most what `@most`
	 * ({@link READ_PAGE_BYTES}) leaves room for beside the rest of the answer
	 * (the two rows' paths, the title columns and
	 * {@link CHUNKS_START_FIXED_BYTES}), and the part the read starts at: its
	 * start (`first_part`, -1 when there is none) and its row identity
	 * (`first_id`, see {@link partRowids}; null on MySQL, which has none). That
	 * part is the last one starting at or before `@offset`, or, for a read from
	 * inside the row's own content, the first one. The title columns come back
	 * when they fit within `@most` beside the paths and
	 * {@link CHUNKS_START_FIXED_BYTES}; else all three are null and
	 * `titles_out` is 1 ({@link readChunksTitle}). Every length and the bound
	 * count the UTF-8 bytes the client gets, whatever encoding the database
	 * stores text in. On PostgreSQL also the session row's identity (`row_id`,
	 * its `xmin` as text; null elsewhere). On MySQL also the session's last
	 * part, the last one starting before the size: its start (`tail_part`) and
	 * the SHA-256 in hex of its start in decimal, ":" and its bytes
	 * (`tail_digest`), both null when there is none. Its row is `kind` 0;
	 * beside it, and only beside it, one row of kind 1, all its other columns
	 * null, for the session's first part when it has any, so an answer that
	 * holds a part of the file without its session row is the client's (see
	 * {@link ChunksStartRow}). Every row says its `path`.
	 */
	readChunksStart: Statement;
	/**
	 * The title columns {@link readChunksStart} had no room for, in pieces:
	 * each column's UTF-8 length (`title_len`, `source_len`, `time_len`, null
	 * for a null column) and `@title_take`, `@source_take` and `@time_take` of
	 * its UTF-8 bytes from the 1-based `@title_from`, `@source_from` and
	 * `@time_from` (`title_piece`, `source_piece`, `time_piece`), and the row's
	 * `path`. On PostgreSQL no row unless the session row is still the version
	 * `@row_id` names. On MySQL also the SHA-256 in hex of each column's length
	 * (-1 for null), ":" and its bytes, joined by ":" (`title_digest`).
	 */
	readChunksTitle: Statement;
	/**
	 * The rest of a chunked read's head that {@link readChunksStart} had no
	 * room for: `@take` bytes of the row's own content from the 1-based
	 * `@row_from` (`head`), that content's length (`content_len`) and the
	 * row's `path`. On PostgreSQL no row unless the session row is still the
	 * version `@row_id` names; on PostgreSQL and SQLite none unless the part at
	 * `@anchor` still has the row identity `@anchor_id`, when the read started
	 * at a part (`@anchor` at least 0), checked in the same statement.
	 */
	readChunksHead: Statement;
	/**
	 * The parts that start from `@next` up to, not including, `@end`, in
	 * `start_offset` order, each with its `path`: one page. The page stops at
	 * `@most` bytes in all ({@link READ_PAGE_BYTES}), counted as the UTF-8
	 * bytes the client gets: it holds the parts up to the last one whose
	 * content, path and start, with those of the parts before it, stay within
	 * that bound, so a page of many parts under a long path stops sooner than
	 * `@end`, and the next page starts where it stopped. A page whose first
	 * part alone passes the bound is empty, and the read takes that part with
	 * {@link readPartPiece}. On PostgreSQL and SQLite the page is empty unless
	 * the part at `@anchor` still has the row identity `@anchor_id`, checked in
	 * the same statement. On SQLite it is also empty unless the part at `@last`
	 * (the last one the read has fetched, -1 before the first page) still
	 * holds `@last_content`. MySQL checks neither; its read checks the
	 * session's last part against `tail_digest` when it fetches it, and what it
	 * yielded, when it ends or is closed, with {@link readChunksDigest}.
	 */
	readParts: Statement;
	/**
	 * {@link readParts} for a read with a limit, whose page ends at or before
	 * `@cut`, the byte the read stops at: the part that runs past it comes back
	 * as its bytes before it (`cut`, with no `content`), so no byte past the
	 * limit is fetched; every other part comes back whole as its `content`.
	 * The page's bound counts the cut as the bytes it holds.
	 */
	readPartsTo: Statement;
	/**
	 * One piece of the part at `@start`, which a page had no room for: its
	 * UTF-8 length (`content_len`), `@take` of its bytes from the 1-based
	 * `@row_from` (`piece`) and its `path`, with the checks of
	 * {@link readParts}: no row when they fail.
	 */
	readPartPiece: Statement;
	/**
	 * MySQL only, which has no row identity: the digest of what a chunked read
	 * yielded, as the parts table holds it now, which the read computes the
	 * same way over what it fetched ({@link addChunkDigest}). Its items are the
	 * row's own content from `@offset` on (`@row_from` as in
	 * {@link readChunksStart}), the `@take` bytes of it the read fetched, one
	 * item however many statements fetched them, when `@offset` is
	 * inside it, and the parts that start from `@first` up to, not including,
	 * `@end`, the end of the last part the read yielded, each cut at `@end`: a
	 * read with a limit fetched the part that holds its limit up to there. An
	 * item's digest is the first 128 bits of the SHA-256 of its offset in
	 * decimal, ":" and its bytes; the digest is their XOR, in 32 upper-case
	 * hex digits (`digest`). One aggregate, so the server never holds the
	 * session whole. SHA-256 rather than MD5, which a MySQL server in FIPS mode
	 * answers with NULL.
	 */
	readChunksDigest: Statement | undefined;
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
	/**
	 * PostgreSQL: the statements with which a full write keeps the stored
	 * parts at the session's end whose bytes it leaves as they are (see
	 * `SqlSessionStorageBackend.#keptRun`); undefined on MySQL and SQLite,
	 * whose full writes replace every part.
	 * - `layout`: the session row of `@path` and its parts, in one statement
	 *   that returns no stored byte: one row per part in `start_offset` order,
	 *   each with the row's `byte_len` and the byte length of its own `content`
	 *   (`content_len`), and the part's start, byte length (`len`), the SHA-256
	 *   of its bytes in hex (`digest`), computed on the server, and its row
	 *   identity (`id`). A session with no part gives one row whose part
	 *   columns are null; no session row, none.
	 * - `check`: the start and row identity of each part of `@path` from
	 *   `@from` on, in order, locked until the transaction ends.
	 * - `deleteBefore`: delete the parts of `@path` that start before `@from`.
	 * - `shift`: move the parts of `@path` from `@from` on by `@shift` bytes,
	 *   in one statement. PostgreSQL checks the primary key at each row it
	 *   updates, so this serves only when no part lands on the start of
	 *   another: when each is longer than the shift.
	 * - `shiftAside` and `shiftBack`: the same move in two statements, for any
	 *   lengths: each part from `@from` on to `-1 - (start + @shift)`, an
	 *   offset below 0 no part has, then each part below 0 to `-1 - start`.
	 *
	 * An update that moves a part gives it a new `xmin` and keeps its TOAST
	 * value: a part stored out of line costs a new row version, not its bytes.
	 */
	keptParts:
		| {
				layout: Statement;
				check: Statement;
				deleteBefore: Statement;
				shift: Statement;
				shiftAside: Statement;
				shiftBack: Statement;
		  }
		| undefined;
	/** The blob table, `<table>_blobs`: one row per SHA-256 of a blob a session references and cannot draw again. */
	createBlobsTable: string;
	/**
	 * Add a blob row unless its hash has one; answers a row only when it added one (MySQL: `affectedRows`). The row's
	 * `created_ms` is the database's clock as the statement runs, never the writer's.
	 */
	insertBlob: Statement;
	/** The hash, bytes and size of `count` hashes' rows, bound as `@h0` to `@h<count - 1>`. */
	selectBlobs(count: number): Statement;
	/** The hash and size of `count` hashes' rows, bound as `@h0` to `@h<count - 1>`; reads no content. */
	selectBlobSizes(count: number): Statement;
	/**
	 * The hashes of `count` rows (`@h0` to `@h<count - 1>`) created more than `@grace` milliseconds before the
	 * database's clock as the statement runs.
	 */
	oldBlobs(count: number): Statement;
	/**
	 * Of `count` hashes (`h0`…), the parted blobs' rows, whose bytes are their list of parts (see
	 * {@link BLOB_PARTS_PATH}): hash, bytes and size; a whole blob's bytes are not read.
	 */
	partLists(count: number): Statement;
	/**
	 * PostgreSQL and MySQL: each of `count` hashes' whole rows (not a parted
	 * blob's list of parts) with the hex SHA-256 the server computes of its
	 * bytes; SQLite has no such function, so its rows are read and hashed here.
	 */
	blobDigests: ((count: number) => Statement) | undefined;
	/** Rewrite a row's bytes and size, for a row whose bytes do not hash to its key. */
	repairBlob: Statement;
	/**
	 * Delete `count` hashes' rows. On MySQL and MariaDB with the primary key
	 * forced, as in {@link deleteRowsOf}: each DELETE of 100 keys lowers
	 * InnoDB's estimate of the table's rows at once, so after the first 100 of
	 * an orphan check's or a sweep's blobs MySQL 8.4 planned the next DELETE
	 * as a scan of the whole table, which locked every blob row until COMMIT
	 * and made a write that locks an unrelated blob row wait for it.
	 */
	deleteBlobs(count: number): Statement;
	/**
	 * Lock `count` hashes' rows in key order: shared for a write that adds a
	 * reference to them, exclusive for a delete that may remove them.
	 */
	lockBlobs(count: number, exclusive: boolean): Statement;
	/**
	 * Blob rows created more than `@grace` milliseconds before the database's clock as the statement runs that no
	 * reference row names, with their sizes.
	 */
	sweepCandidates: Statement;
	/**
	 * MySQL and MariaDB: the server's `max_allowed_packet` as a new connection takes it (`max_packet`), which bounds
	 * what one statement can carry, and the value of the connection that reads it (`session_packet`), which it kept
	 * from when it opened.
	 */
	maxPacket: Statement | undefined;
	/** CHAIN9 receipts, `<table>_reqs` (see {@link ReceiptQueries}). */
	receipts: ReceiptQueries;
	/**
	 * The reference table, `<table>_refs`: one row per session path and blob
	 * hash its transcript names, and per parted blob (`blob:sha256:<hash>`)
	 * and each of its parts.
	 */
	createRefsTable: string;
	/** The reference table's index on `sha256` (PostgreSQL and SQLite; MySQL's is in its `CREATE TABLE`). */
	createRefsIndex: string | undefined;
	/** Add the references of `@path` to `count` hashes, bound as `@h0` to `@h<count - 1>`, each unless it is there. */
	insertRefs(count: number): Statement;
	/** The references of `count` paths (path and hash), bound as `@p0` to `@p<count - 1>`. */
	refsOf(count: number): Statement;
	/**
	 * Of `count` hashes, the ones a reference row names, read without a lock: the orphan check of a session delete
	 * or a replacing rename on every dialect, which runs after their blob rows' locks (see `#deleteOrphansAfter`),
	 * and the sweep's on PostgreSQL and SQLite (MySQL's is {@link referencedOne}).
	 */
	referenced(count: number): Statement;
	/** Hashes referenced by paths with a session row, excluding parted blobs' own references and the marker. */
	referenceRoots: Statement;
	/**
	 * MySQL: whether a reference row names `@h`, read with a shared lock through the `sha256` index, so it sees the
	 * latest commits: the sweep's check, whose snapshot comes before its blob rows' locks (it reads which rows there
	 * are first). At REPEATABLE READ it takes a next-key lock on the first entry it reads, with the gap before that
	 * entry, which runs back past the hashes below `@h` to the entry before them (with no entry of `@h`, the gap
	 * where it would be, up to the next entry of any hash): inserts of a reference to `@h` at a path before its
	 * first, and to the hashes just below it, wait for the sweep. A session delete takes no such lock (see
	 * `#deleteOrphansAfter`).
	 */
	referencedOne: Statement | undefined;
	/** Drop the reference of `@path` to `@sha256`. */
	deleteRef: Statement;
	/**
	 * References of paths with no session row to blobs the table holds, excluding parted blobs' own references and the
	 * complete marker. A reference to a blob with no row stays: only that row's lock orders its drop with a write that
	 * creates the path again.
	 */
	danglingRefs: Statement;
	/** PostgreSQL and SQLite: drop the reference of `@path` to `@sha256` while `@path` has no session row. */
	deleteDanglingRef: Statement;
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
	 * The key range itself runs from `@stem`, so on MySQL and MariaDB it also
	 * reads each path that starts with `@stem` and then a character below
	 * "/" (the session's own file, and a sibling such as `<stem>-other.jsonl`),
	 * which the prefix compare leaves out of the answer: at REPEATABLE READ
	 * InnoDB keeps such a row locked until COMMIT too, so a write to that
	 * sibling waits for the delete (measured on MySQL 8.4 and MariaDB 11.8),
	 * and MariaDB also
	 * locks the first row past `@dir_end`.
	 */
	lockSessionRowsForWrite: ((count: number, under: boolean) => Statement) | undefined;
	/** MySQL: the paths of `count` paths that have a session row, read without a lock. */
	sessionRowsOf: ((count: number) => Statement) | undefined;
	/** MySQL and SQLite: the columns of a table's primary key, in key order (PostgreSQL: {@link PG_PRIMARY_KEY}). */
	primaryKey: Statement | undefined;
	/** MySQL: statements that change no row and need, each, one privilege the store's writes need on the blob and reference tables. */
	privilegeProbes: Array<{ table: string; privilege: string; probe: Statement }>;
	/** The lease table's statements: PostgreSQL and MySQL only; a SQLite claim is an OS lock. */
	lease: LeaseQueries | undefined;
	/** The id table's statements. */
	ids: IdQueries;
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
	/** MySQL: statements that change no row and need, each, one privilege the id row rule needs on the table. */
	privilegeProbes: Array<{ table: string; privilege: string; probe: Statement }>;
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
 * `holder`, `host`, `pid`, `acquired_at`, `heartbeat_at`, `claim_token`),
 * every time in milliseconds since the epoch on the database clock, read in
 * the statement that writes or compares it. `claim_token` names the claim
 * that wrote the row (`@claim`, see {@link LeaseClaim.incarnation}): every
 * claim of one store names one `holder`, so the release deletes the row only
 * where it still names the claim the release frees.
 */
interface LeaseQueries {
	createTable: string;
	/** The `claim_token` column, added to a lease table made before it existed; run only when the column is missing. */
	addColumn: { column: string; ddl: string };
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
	 * Refresh `@holder`'s leases of the `count` sessions `@sid0` … this store
	 * still holds a live claim on, and no other row of its: a row whose
	 * release gave up is left to expire. Returns their `session_id` (MySQL
	 * reads them back with `heldBy`). It waits for a row another transaction
	 * holds: MySQL's beat sends it, and so does the confirmation of a lapsed
	 * claim, which must not read a row it could not lock as a lost one.
	 */
	heartbeat(count: number): Statement;
	/**
	 * PostgreSQL: {@link heartbeat} with its rows taken `FOR UPDATE SKIP
	 * LOCKED`, as the sweep takes its own: a row another transaction holds (a
	 * write's fence, a claim, a release, a sweep) is left for the beat's
	 * second pass instead of waited for, so one such row cannot keep the beat
	 * from refreshing every other lease of this store. A skipped row is not a
	 * lost lease, so the beat reads {@link heldBy} as well, as MySQL's
	 * always has. `undefined` on MySQL.
	 */
	heartbeatSkipping: ((count: number) => Statement) | undefined;
	/**
	 * The second pass of a beat: every row of `@holder` among `@sid0` … that
	 * the first pass did not refresh and whose heartbeat is at least
	 * {@link leaseSkipGraceMs} old. It waits for the row lock instead of
	 * skipping it, so a row another writer keeps taking cannot age past its
	 * expiry while every beat reports it held.
	 */
	heartbeatWaiting(count: number): Statement;
	heldBy(count: number): Statement;
	/** Delete `@holder`'s row of `@sid` while it names the claim token `@claim`. */
	release: Statement;
	/**
	 * PostgreSQL's session lock beside the lease row, keyed by the lease
	 * table and `@sid` (two tables are two claim domains, so the same session
	 * id in each takes a different lock). A claim, and the confirmation of a
	 * lapsed one, try it exclusively without queuing. A fence takes it shared
	 * only for a session it does not hold: a missing row cannot be locked, so
	 * without the advisory lock an insert would not wait. The key is a 32-bit
	 * hash: a collision only delays claims.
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
	fenceText: ((claimed: boolean, sid: string, holder: string) => string[] | undefined) | undefined;
	/**
	 * PostgreSQL: the whole heartbeat as one simple query's statements, which
	 * carry no bound value: the lock bound, {@link heartbeatSkipping} and
	 * {@link heldBy}, with the holder and every session id written in as
	 * string literals. The store sends them, its opening and its `COMMIT` in
	 * one round trip (see `SqlSessionStorageBackend.#beat`), so the
	 * transaction has no moment between two statements in which the client
	 * could stall and the server could end it for idleness.
	 * Each value is checked first against its form: `holder` a holder token
	 * ({@link HOLDER_RE}) and every session id {@link LEASE_LITERAL_ID_RE},
	 * neither of which can hold a quote, a backslash or a control character,
	 * so the literal reads the same under every `standard_conforming_strings`
	 * and `backslash_quote`. `undefined` when one fails: the beat binds its
	 * values instead, in statements of their own.
	 */
	heartbeatText: ((holder: string, sessionIds: readonly string[]) => string[] | undefined) | undefined;
	/**
	 * PostgreSQL: the beat's second transaction, sent only when the first one
	 * left a row of this store behind, as one simple query like
	 * {@link heartbeatText}'s, with `lock_timeout` set to `boundMs`: what is
	 * left of the beat's budget, at least 1 ms. The beat applies the first
	 * transaction's results before it sends any of these, and sends one row to
	 * a transaction, so a wait that times out costs neither the renewals
	 * already committed nor the losses already found. It is not isolated from
	 * the rows behind it: at the deployed pool width one wait runs at a time,
	 * so a wait that spends its bound delays them within this beat, and the
	 * beat's budget bounds that.
	 */
	heartbeatWaitingText:
		| ((holder: string, sessionIds: readonly string[], boundMs: number) => string[] | undefined)
		| undefined;
	/**
	 * MySQL's and MariaDB's lease locks, by the form the store found at
	 * start-up: the claim's `lock` of the row, the fences' `held` and
	 * `foreign` (share-locked: a plain read would fix the transaction's
	 * snapshot before the session row lock), and a lock of this store's row
	 * of the claim `@claim` before the release deletes it. Each refuses at once (`NOWAIT`: errno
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
	 * for an `INSERT`, so a MySQL claim on a connection of its own sets the
	 * session's value around its insert (see `#mysqlClaimRow`). Unset on PostgreSQL.
	 */
	insertWithin: ((seconds: number) => Statement) | undefined;
	/** The holder of `@sid`'s lease and whether its heartbeat expired. */
	probe: Statement;
	/**
	 * MySQL and MariaDB: the session's bounds a holder lookup runs under (an acquire's, and a claim's read of its lease
	 * row after its lock wait ran out), on a connection `reserve()` gives it alone (see
	 * `SqlSessionStorageBackend.#underSessionBounds`): `read` answers the session's values (`run_limit`,
	 * `lock_wait`, `row_wait`), and `set` sets all three, `@runLimit` in the unit `runLimit` turns milliseconds into.
	 * `run_limit` is the time the server lets a statement run, a wait for a lock on the lease table included (MySQL 8's
	 * `max_execution_time`, a `SELECT`'s bound in milliseconds; MariaDB's `max_statement_time`, in seconds). `lock_wait`
	 * is `lock_wait_timeout`, the wait for a table's metadata lock in whole seconds, the statement's preparation
	 * included, where `max_execution_time` does not reach: MySQL's `NOWAIT` refuses a row lock at once but waits for a
	 * metadata lock behind a `LOCK TABLES … WRITE` or DDL queued behind a holder's write in flight (8,026 ms against an
	 * acquire's 3 s wait, measured on MySQL 8.4). `row_wait` is `innodb_lock_wait_timeout`, which MySQL lets no
	 * statement set for itself (`SET_VAR` refuses it, warning 3637 on MySQL 8.4); a lookup takes no row lock, and keeps
	 * the value it read. The bounds are bound values, not part of the text: each text is
	 * one prepared statement on a connection for as long as the connection lives, and the server's
	 * `max_prepared_stmt_count` counts every connection's. Unset on PostgreSQL, whose lookup sets `statement_timeout`
	 * in its own read transaction.
	 */
	sessionBounds: Record<MysqlLockForm, SessionBounds> | undefined;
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
	holder: string;
	/** 1 when the sweep of expired leases deletes the row. */
	swept: number | bigint | string;
}

interface IndexRow {
	path: string;
	byte_len: number | bigint | string | null;
	mtime_ms: number | bigint | string;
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
	/** SQLite's first {@link DialectQueries.append} statement: where the stored bytes ended before it grew the row. */
	stored_end?: unknown;
}

/** `lockRevision` and `storedRevision` row, and the tag `readFull` and `readChunksStart` read beside the size. */
interface RevisionRow extends SizeRow {
	tag?: string | Uint8Array | null;
}

/** What one PostgreSQL append statement writes (see `SqlSessionStorageBackend.#pgAppendRows`). */
interface PgAppend {
	readonly path: string;
	/** The line it inserts, one part at the old length. */
	readonly line: string;
	/** The line's UTF-8 bytes. */
	readonly len: number;
	readonly mtimeMs: number;
	readonly expectedSize: number | undefined;
	/** The tag the row must hold beside `expectedSize`, compared under the size CTE's lock. */
	readonly expectedTag?: JournalTag;
	/** The statement returns the revision it left (`left_tag` beside `byte_len`): a base asks for it. */
	readonly reports?: boolean;
	/** The blobs the bytes name. */
	readonly named: ReadonlySet<string>;
	readonly allowGone: boolean;
}

/** `pgAppend` row. */
interface PgAppendRow {
	size: number | bigint | string | null;
	byte_len: number | bigint | string | null;
	locked: string[] | null;
	/** Tagged statements: the locked row's `xmin` before the append. */
	tag?: string | null;
	/** Statements that report: the grown row's `xmin` as text, after the append. */
	left_tag?: string | null;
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
	/**
	 * With `idRows`, true where the statement applied the id row rule to the bytes or they needed none, false where
	 * it left the rule to the store: neither `stale` nor `undecided`, computed on its own, so a client's answer of
	 * one of the three that the others contradict is refused ({@link pgIdRuleLeft}).
	 */
	decided?: boolean | null;
}

interface BusyTimeoutRow {
	timeout: number | bigint | string;
}

/** {@link READ_ONLY_SETTINGS} row. */
interface ReadOnlySettingsRow {
	setting: string;
	reset_val: string;
}

/** `readFull` row: kind 0 is the session row's own content, with its title and size, kind 1 a part. */
interface ContentRow extends TitleColumns, RevisionRow, PathRow {
	kind: number | string;
	start_offset: number | bigint | string;
	content: string;
}

/** `readSlices` row: kind 0 is the session row, with its title and size, kind 1 a part in the head window, kind 2 a part in the tail window. */
interface SliceRow extends TitleColumns, SizeRow, PathRow {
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
interface ReadFromRow extends TitleColumns, PathRow {
	kind: number | string;
	start_offset: number | bigint | string;
	byte_len: number | bigint | string | null;
	bytes: ArrayBufferView | null;
	/** How many bytes of the window this row holds: the length of the very substring it projects. */
	want: number | bigint | string;
	/**
	 * The session row's own content length in bytes (a part row `NULL`): where its parts start, which a window from
	 * a negative offset tiles its parts from.
	 */
	content_len?: number | bigint | string | null;
}

/**
 * `readChunksStart` row: `head` is the row's own content from the offset on,
 * `first_part` the start of the part the read starts at, -1 when there is none,
 * and `first_id` that part's row identity (a rowid on SQLite, as text past
 * 2^53, which a JavaScript number does not hold exactly; `xmin` as text on
 * PostgreSQL), null on MySQL or when there is no such part; the title
 * columns are the row's, or all null with `titles_out` 1 when they did not
 * fit the statement's bound; `row_id` is the session row's identity on
 * PostgreSQL. `kind` is 0 on the session's row and 1 on the row of its
 * first part, which says only its path.
 */
interface ChunksStartRow extends TitleColumns, PathRow {
	/** 0 on the session row, 1 on its first part's (see `DialectQueries.readChunksStart`). */
	kind: number | bigint | string;
	byte_len: number | bigint | string | null;
	content_len: number | bigint | string;
	head: Uint8Array | null;
	first_part: number | bigint | string;
	first_id: number | string | null;
	/** 1 when the title columns did not fit the statement's bound and came back null, else 0. */
	titles_out?: number | bigint | string | null;
	/** PostgreSQL: the session row's `xmin` as text; null elsewhere. */
	row_id?: string | null;
	/** The row's tag beside its size (`write_id`, or `xmin` as text on PostgreSQL). */
	tag?: string | Uint8Array | null;
	/** MySQL: the start of the session's last part (see `DialectQueries.readChunksStart`), null when there is none. */
	tail_part?: number | bigint | string | null;
	/** MySQL: the SHA-256 in hex of that part's start in decimal, ":" and its bytes. */
	tail_digest?: string | null;
}

/**
 * `readParts` and `readPartsTo` row: `content` holds a whole part; `cut`, which
 * only `readPartsTo` has, the bytes before the limit of the part a read with
 * one stops in, whose `content` is then null (see `DialectQueries.readPartsTo`).
 */
interface PartRow extends PathRow {
	start_offset: number | bigint | string;
	content: string | null;
	cut?: Uint8Array | null;
}

/** `readChunksHead` row: `head` the bytes of the row's own content asked for, `content_len` that content's length. */
interface ChunksHeadRow extends PathRow {
	content_len: number | bigint | string;
	head: ArrayBufferView | null;
}

/** `readPartPiece` row: `piece` the bytes of the part asked for, `content_len` the part's length. */
interface PartPieceRow extends PathRow {
	content_len: number | bigint | string;
	piece: ArrayBufferView | null;
}

/** `readChunksTitle` row (see `DialectQueries.readChunksTitle`). */
interface ChunksTitleRow extends PathRow {
	title_len: number | bigint | string | null;
	source_len: number | bigint | string | null;
	time_len: number | bigint | string | null;
	title_piece: ArrayBufferView | null;
	source_piece: ArrayBufferView | null;
	time_piece: ArrayBufferView | null;
	/** MySQL: the SHA-256 in hex of the three columns (see `DialectQueries.readChunksTitle`). */
	title_digest?: string | null;
}

/** `stagedBytes` row. */
interface StagedPartRow {
	len: number | bigint | string;
}

/** `keptParts.layout` row: the session row's sizes, and one part's start, size, digest and identity (null for none). */
interface PartLayoutRow {
	byte_len: number | bigint | string | null;
	content_len: number | bigint | string;
	start_offset: number | bigint | string | null;
	len: number | bigint | string | null;
	digest: string | null;
	id: string | null;
}

/** `keptParts.check` row. */
interface KeptPartRow {
	start_offset: number | bigint | string;
	id: string;
}

/** `bytes` bytes of a body from byte `start`. */
interface ByteRange {
	start: number;
	bytes: number;
}

/**
 * PostgreSQL: the stored parts a full write keeps (see
 * `SqlSessionStorageBackend.#keptRun`): those from `from` on, each moved by
 * `shift` bytes (the new size less the stored one), so the new body's bytes
 * from `from + shift` on are theirs and the write inserts only the bytes
 * before. `parts` holds each one's start, byte length and row identity as
 * the layout read found them; the swap finds them again under lock before
 * it keeps them.
 */
interface KeptRun {
	from: number;
	shift: number;
	parts: ReadonlyArray<{ offset: number; bytes: number; id: string }>;
}

/** `readChunksDigest` row: the digest in upper-case hex. */
interface ChunksDigestRow {
	digest: string;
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
	 * The check at the read's end runs after it ended, on the client.
	 */
	snapshot?: SqlSessionStorageTransaction;
	/**
	 * The revision of the row the first query read. On MySQL only for a read in a snapshot transaction
	 * ({@link snapshot}): the first query of a read outside one reads at the level of the session or the server, at
	 * READ UNCOMMITTED a peer's uncommitted row, so such a read gives none.
	 */
	journalRevision?: JournalRevision;
	/** The title metadata the first query read with the size: what the read's start record gives. */
	title?: SessionTitleUpdate;
	/**
	 * MySQL: the session's last part as the first query saw it, its start and
	 * its {@link partDigest}, and whether the pass fetched it.
	 */
	tail?: { readonly start: number; readonly digest: Buffer; fetched: boolean };
	/**
	 * The head the pass read from the row's own content, from the read's offset: how many bytes of it, and on
	 * MySQL their SHA-256 so far, of the offset in decimal, ":" and those bytes, one item of the digest however
	 * many statements fetched it (see `DialectQueries.readChunksDigest`).
	 */
	head?: { bytes: number; readonly hash?: Bun.CryptoHasher };
	/** Bytes the pass yielded. */
	yielded: number;
	/** Where the parts the pass read start: the part it started in, or the end of the row's own content. */
	first: number;
	/** The end of the last part the pass read. */
	next: number;
	/**
	 * The queries whose bytes, or title, the pass yielded: the first one's head,
	 * or its title for a read from inside the title slot, each later piece of
	 * the head, and each page. Title and bytes from different queries require
	 * the same end check as two byte pages.
	 */
	sources: number;
}

/** `selectBlobs` row. */
interface BlobRow {
	sha256: string;
	content: Uint8Array;
	byte_len: number | bigint | string;
}

/** `blobDigests` row. */
interface BlobDigestRow {
	sha256: string;
	digest: string | Uint8Array;
}

/** A row with only a hash column. */
interface HashRow {
	sha256: string;
}

/**
 * A row's path: alone, as a lookup or a lock answers it; or on every row of a one-file read, the path the row is
 * stored under, which `readFull`, `readSlices`, `readFrom`, `readRange` and the chunked read's statements
 * (`readChunksStart`, `readParts`, `readPartsTo`) project: each reads one file by its path, so a row a client moved
 * in from another file — a part with the very offset and length this file's has — answers under that file's path
 * and is refused ({@link rowOfPath}).
 */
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
 * How much longer than its own bound the exit release is given before postmortem stops waiting for it. Without
 * it the two deadlines are equal, and the exit release's report of a lease it could not give back survives only
 * because `releaseHeld` arms its timer before postmortem arms its own: one `await` added ahead of that bound
 * would flip the order and lose the report.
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
 * cannot stretch an open's 35 s. Past the bound the row is read without a lock: another holder's row, or none, refuses
 * the claim, the session held by the other process; this store's own row leaves the claim unanswered. A takeover
 * still waits for a write in flight that commits within the bound, and sees that write.
 */
const LEASE_CLAIM_LOCK_BOUND_MS = 5000;
/**
 * How long a write's fence, or the confirmation of its lapsed claim before
 * it, waits for another transaction's lock of the lease row, which a
 * takeover's update or a heartbeat in flight can hold.
 * On PostgreSQL a fence that waited this long refuses the write as a
 * temporary refusal and keeps the claim; on MySQL and MariaDB it refuses
 * the write as held by the other process.
 */
const LEASE_FENCE_LOCK_BOUND_MS = 2000;
/**
 * The PostgreSQL heartbeat's local lock wait bound. The first pass takes its
 * rows `FOR UPDATE SKIP LOCKED`, so it waits for no row lock; this bounds the
 * relation locks a statement still takes, which a concurrent `ALTER TABLE` of
 * the lease table can hold, and caps each wait of the second pass.
 *
 * It is no longer an idle-in-transaction bound. Until INFRA-9191 the
 * heartbeat also set `idle_in_transaction_session_timeout` to this value and
 * then needed two more client round trips, its UPDATE and its `COMMIT`, so
 * any half second in which the process did not reach the socket let the
 * server end the transaction (SQLSTATE 25P03). Measured on a deployed store
 * on 2026-12-25, a store transaction's idle span between two statements had a
 * median of 0.246 s, a 90th percentile of 1.336 s and a maximum of 9.707 s,
 * every one of them waiting on the client. The heartbeat now sends its whole
 * transaction in one round trip, so it has no such moment and needs no such
 * bound.
 */
const LEASE_HEARTBEAT_TRANSACTION_BOUND_MS = 500;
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
 * next beat: a 900 ms interval against a 1,000 ms expiry, where half the
 * interval (450 ms) exceeded the 100 ms margin, let a contender take a
 * 348 ms-old claim at 1.017 s, one beat too late. Without the grace at all a
 * holder could skip its way past its expiry entirely: four locks of 197-250 ms
 * across four beats left `heartbeat_at` unchanged and a contender took the
 * lease at 40.085 s. The floor of 1 keeps the threshold positive when the two
 * timings are close.
 */
function leaseSkipGraceMs(expiryMs: number, heartbeatMs: number): number {
	return Math.max(1, Math.min(Math.floor(heartbeatMs / 2), expiryMs - heartbeatMs));
}
/** How long all of one beat's waits may take together, so a beat cannot delay the next one. */
function leaseWaitBudgetMs(heartbeatMs: number): number {
	return Math.max(1, Math.floor(heartbeatMs / 2));
}
/**
 * A session id the heartbeat may write into its statements as a string
 * literal: no quote, no backslash, no control character, so the literal
 * reads the same whatever `standard_conforming_strings` and
 * `backslash_quote` are. Canonical session ids (`CANONICAL_SESSION_ID_RE`)
 * all match; an id that does not is bound instead, in statements of its own.
 */
const LEASE_LITERAL_ID_RE = /^[\w.:@+=-]{1,512}$/;
/** How often a refused lease lock can be tried again in a fresh transaction. */
const NOWAIT_RETRY_MS = 50;
/**
 * MySQL and MariaDB journal writes run on a reserved connection, their `COMMIT` handed over by the store (CHAIN9
 * section 4), so a client without `reserve()` is refused at start-up.
 */
const MYSQL_NO_RESERVE =
	"SqlSessionStorage: a MySQL or MariaDB client must provide reserve(): every journal write runs on a reserved connection, its COMMIT handed over by the store (Bun.SQL provides it)";
/** The first key of PostgreSQL's two-key advisory locks the claim and the fence of a session take (`'omp'`). */
const PG_SESSION_LOCK_CLASS = 0x6f6d70;
/**
 * The first key of the receipt lock (`'omr'`, CHAIN9 section 4; r6 section 10, 14.2): its own class beside
 * {@link PG_SESSION_LOCK_CLASS}, the second key `hashtext('<receipts table, as resolved>:' || id)`.
 */
const PG_RECEIPT_LOCK_CLASS = 0x6f6d72;

/**
 * The statements of the receipt table, `<table>_reqs` (CHAIN9 sections 4 and 4b; r6 section 10, 14.2 and 14.9).
 * Every id is a {@link REQUEST_ID_RE} string, checked before any statement, so the PostgreSQL texts write it in.
 */
interface ReceiptQueries {
	/** The table's unquoted name (`<table>_reqs`, U5, r6 section 13, 21:42Z: it fits 63 bytes beside a 57-character table name). */
	readonly name: string;
	/** `CREATE TABLE IF NOT EXISTS` of the table. */
	readonly create: string;
	/** PostgreSQL: the receipt lock of `id`, a literal (`pg_advisory_xact_lock(class, hashtext(...))`). */
	readonly lockText: ((id: string) => string) | undefined;
	/** PostgreSQL: `SELECT state, result` of `id`, a literal, for the append's first round trip. */
	readonly readText: ((id: string) => string) | undefined;
	/** `SELECT state, result` of `@id`. */
	readonly read: Statement;
	/** MySQL and MariaDB: an attempt's first statement, `INSERT IGNORE ... (@id, 'done')`. */
	readonly reserve: Statement | undefined;
	/** The result, last: PostgreSQL and SQLite `INSERT ... (@id, 'done', @result)`; MySQL `UPDATE ... SET result`. */
	readonly done: Statement;
	/** A settle's insert of `void` unless a receipt is there. */
	readonly settleVoid: Statement;
	/** Delete `count` receipts, bound as `@r0` to `@r<count - 1>`. */
	remove(count: number): Statement;
	/** PostgreSQL: the delete of released receipts, the ids written in ({@link pgReceiptDeleteText}). */
	readonly removeText: ((ids: readonly string[]) => string) | undefined;
}

/**
 * PostgreSQL: delete the released receipts `ids` from `receipts` (the relation as the store writes it), each id
 * written in as a literal, so the statement goes in the opening's simple query of the next journal write (CHAIN9
 * section 4b, Main 2027-01-01 02:19Z: inside that write's transaction). Throws, writing nothing, when an id is not a
 * {@link REQUEST_ID_RE} string: no other text may reach the statement.
 */
export function pgReceiptDeleteText(receipts: string, ids: readonly string[]): string {
	if (ids.length === 0) throw new Error("SqlSessionStorage: a receipt delete names no id");
	for (const id of ids) {
		if (!REQUEST_ID_RE.test(id)) {
			throw new Error(
				`SqlSessionStorage: a released receipt id must be 32 lower-case hex digits (got ${JSON.stringify(id)})`,
			);
		}
	}
	return `DELETE FROM ${receipts} WHERE request_id IN (${ids.map(id => `'${id}'`).join(", ")})`;
}
/** A store's lease holder token, as `SqlSessionStorageBackend` makes it: 128 random bits in lower-case hex. */
const HOLDER_RE = /^[0-9a-f]{32}$/;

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
 * The server ended a holder lookup (a plain read) at the bound the store set for it, a wait for a lock included:
 * PostgreSQL's `statement_timeout` (SQLSTATE 57014, `query_canceled`), MySQL's `max_execution_time` (errno 3024,
 * `ER_QUERY_TIMEOUT`), MariaDB's `max_statement_time` (errno 1969, `ER_STATEMENT_TIMEOUT`), and on both the session's
 * `lock_wait_timeout` for a metadata lock (errno 1205, `ER_LOCK_WAIT_TIMEOUT`; a plain read takes no row lock).
 * Measured on PostgreSQL 16 and MySQL 8.4 behind a held `LOCK TABLE` and `LOCK TABLES ... WRITE`.
 */
function isStatementBoundEnd(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const errno = "errno" in error ? error.errno : undefined;
	return errno === "57014" || errno === 3024 || errno === 1969 || errno === 1205;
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
 * the bound's deadline, for a statement that waits within it. A retry that
 * its claim's sends no longer allow ({@link LeaseWaitOver}, see
 * {@link LeaseReplyBound.sending}) ends as the refusal before it: a lock held
 * the session until the sends ran out.
 */
async function retryLockRefusals<T>(boundMs: number, attempt: (deadline: number) => Promise<T>): Promise<T> {
	const deadline = performance.now() + boundMs;
	let refusal: { error: unknown } | undefined;
	for (;;) {
		try {
			return await attempt(deadline);
		} catch (err) {
			if (refusal && err instanceof LeaseWaitOver) throw refusal.error;
			if (!isLockTimeoutError(err) || performance.now() >= deadline) throw err;
			refusal = { error: err };
			await Bun.sleep(NOWAIT_RETRY_MS);
		}
	}
}

/**
 * A write's fence met another transaction's lock of a lease row within the
 * fence's bound: the write's transaction is thrown away and runs again from
 * its start (see {@link retryLockRefusals}). Never leaves the store.
 */
class FenceLockRefused extends Error {
	constructor(readonly refusal: unknown) {
		super("SqlSessionStorage: a fence's lock read was refused within its bound", { cause: refusal });
	}
}

/**
 * A claim statement waited past its lock bound while the lease row still names this store, or the confirmation of a
 * lapsed claim did. Whose lock it was is unknown, so the claim is neither held nor refused. Never leaves the store: a
 * write that meets it fails with {@link SessionLeaseFenceTimeoutError}, with the same `cause`.
 */
class OwnLeaseLocked extends Error {
	constructor(cause: unknown) {
		super("SqlSessionStorage: a claim waited past its bound for a lock of this store's own lease", { cause });
	}
}
/** The cause of a refusal by the session's advisory lock, whose try gives no error of its own. */
const SESSION_LOCK_BUSY = "the session's advisory lock stayed busy";

/**
 * A journal write's gate found its request's receipt (CHAIN9 section 4, step 2): the attempt rolls back having done
 * no work, and answers the receipt (`done`: `replayed` with its result; `void`). Never leaves the store.
 */
class ReceiptFound extends Error {
	constructor(readonly receipt: StoredReceipt) {
		super(`SqlSessionStorage: the request is decided already (${receipt.state})`);
	}
}

/**
 * How long past a lease statement's lock bound this process waits for its answer (see {@link LeaseReplyBound}). The
 * lock waits themselves end at the deadline (the server's lock timeout, a NOWAIT retry's end, MariaDB's statement
 * bound), so the answers that remain are a refusal already decided on the server and the round trips that carry it
 * and the attempt's last statements: one second covers those round trips and a timer that runs late on a loaded
 * process, and is short against the lease's expiry. It comes on top of the caller's deadline, never out of it: a
 * claim's lock waits keep their whole budget up to the deadline (see #runClaim).
 */
const LEASE_REPLY_GRACE_MS = 1_000;
/**
 * How long before a claim's give-up time on the wall clock ({@link LeaseReplyBound.wallGiveUpAt}) the server's own
 * wait for a lock of the claim's lease `INSERT` ends: the time its refusal (errno 1205) takes to reach the store, the
 * round trip of the statement that set that wait included. The server counts the wait in whole seconds, at least one
 * (see `#mysqlClaimWork`).
 */
const CLAIM_LOCK_WAIT_MARGIN_MS = 250;
/** How often {@link SqlSessionStorageBackend.endAbandonedClaim} reads whether a claim attempt it ended is gone. */
const KILL_CONFIRM_POLL_MS = 50;
/**
 * How often a claim's bound reads that this process's event loop runs (see {@link LeaseReplyBound}). Its ticker is
 * unreferenced, so it never keeps the process alive, and it runs only while the claim waits.
 */
const LOOP_TICK_MS = 50;
/**
 * How late past {@link LOOP_TICK_MS} the loop may come back before a claim's bound reads the gap as a stall of this
 * process: synchronous work in it, or the process not scheduled.
 */
const LOOP_STALL_MS = 100;

/**
 * The whole bound on a fence's lease check, its lock bound and its reply's grace: a lease check that reaches
 * {@link LEASE_REPLY_BOUND_MS} answers indeterminate, never a pass. The store stops waiting then and fails the
 * write with {@link SessionLeaseFenceTimeoutError}, a store outage, whatever the server's own answer would have
 * been (see {@link LeaseReplyBound}). A contended fence answers well inside it: PostgreSQL's own `lock_timeout`
 * ends its wait at the lock bound, and MySQL retries a refused lock read up to that bound.
 */
export const LEASE_REPLY_BOUND_MS = LEASE_FENCE_LOCK_BOUND_MS + LEASE_REPLY_GRACE_MS;

/**
 * The rejection of a lease statement whose reply {@link LeaseReplyBound} gave up on: `reason` says which wait
 * ended, and what the store could not confirm of the attempt it left. `lockedOut` when the attempt met lock
 * contention: the server listed its statement as waiting for a lock as the bound ended it (see
 * {@link AbandonedClaimEnd}), or a lock refused or outlasted a statement of it before
 * ({@link LeaseReplyBound.contended}); an acquire tells its caller so. Never leaves the store: a write that meets it
 * fails with {@link SessionLeaseFenceTimeoutError}, which says `reason`, and `acquire` refuses the claim.
 */
class LeaseReplyTimeout extends Error {
	constructor(
		readonly reason: string,
		readonly lockedOut = false,
	) {
		super(`SqlSessionStorage: ${reason}`);
	}
}

/**
 * The `COMMIT` of a journal write's attempt was handed over and gave no commit proof (CHAIN9 section 4): no answer,
 * an error, or PostgreSQL's `ROLLBACK`. The attempt is never run again (no retry of the store's sees through this
 * error), and the request is settled at once. Never leaves the store.
 */
class CommitAnswerLost extends Error {
	constructor(cause: unknown) {
		super("SqlSessionStorage: a journal write handed its COMMIT over and got no commit proof", { cause });
	}
}

/**
 * The state the server lists for a statement that waits for a lock it names itself: MySQL's and MariaDB's
 * `Waiting for table metadata lock` (behind `LOCK TABLES` or DDL), `Waiting for global read lock`, `Waiting for
 * commit lock` and the like. A statement waiting for an InnoDB row lock (an `INSERT` behind another transaction's
 * gap lock, say) lists no such state: its transaction's `trx_state` in `information_schema.INNODB_TRX` is `LOCK WAIT`
 * then (see {@link SqlSessionStorageBackend.endAbandonedClaim}). A claim's insert seldom waits that long on MariaDB
 * or MySQL: the server refuses it first, at its own lock wait, which the claim sets to end before the bound gives up
 * (`#mysqlClaimWork`).
 */
const SERVER_LOCK_WAIT_STATE = /^Waiting for .*lock$/;

/** What {@link SqlSessionStorageBackend.endAbandonedClaim} found of a claim attempt it ended on the server. */
interface AbandonedClaimEnd {
	/** What the store could not confirm of that end, in the words the caller's rejection adds; unset once confirmed. */
	readonly unconfirmed: string | undefined;
	/**
	 * Whether the attempt's statement waited for a lock as the KILL went: its state names one
	 * ({@link SERVER_LOCK_WAIT_STATE}), or its transaction waited for an InnoDB lock.
	 */
	readonly lockWait: boolean;
}

/**
 * The bound on a lease statement's reply, a claim's or a fence's. The wait for its connection and for its answer
 * ends {@link LEASE_REPLY_GRACE_MS} after its lock bound's deadline, by when the server's own lock timeout would
 * have answered. Past that the caller stops waiting and fails with {@link LeaseReplyTimeout}, which a write reports
 * as {@link SessionLeaseFenceTimeoutError}, a store outage the user sees, and the attempt it left sends nothing
 * more: {@link start} and {@link check} throw in it, so its transaction rolls back before it writes. A connection
 * the store reserved for the attempt (PostgreSQL's, a MySQL write's and a MySQL claim's) is closed then. A close
 * ends the attempt's transaction only while the server is idle in it; a MySQL claim whose statement the server
 * still runs is ended there too (see {@link SqlSessionStorageBackend.endAbandonedClaim}). A fence's bound ends
 * once the fence's statements answered ({@link answered}): the write that follows is the caller's. A transaction
 * the store runs again after that (a deadlock, a write conflict, a lost connection) sends its fence again, and the
 * wait for that attempt's connection and its fence's answer is bounded anew, as long as the first one's, from the
 * conflict that made the store run it again ({@link again}), or else from when the attempt starts ({@link start});
 * the fence's lock deadline moves with it ({@link lockDeadline}). A claim's bound covers every wait
 * of the claim once the store is open, up to its `COMMIT`'s answer, and it also ends the claim's sends, at or
 * before its give-up time ({@link sending}): a statement due after that is not sent, and the attempt ends without a
 * give-up. A give-up carries the lock contention the claim met before it ({@link contended}), and the claim's
 * caller reads whether the claim had sent its write of the lease row ({@link wrote}). The clock at an answer's
 * arrival decides, not the timer: an answer that arrives at or past the give-up time, before the timer ran, is given
 * up on as the timer would have, so such an answer is indeterminate, never a pass.
 *
 * A claim's bound counts the time the store waited while this process's event loop was free: a stall of the loop
 * (synchronous work in the process, or the process not scheduled) moves its give-up time and the end of its sends
 * later by the stall's length ({@link #loopRan}), so a server that does not answer is refused at the bound plus this
 * process's own stalls. Such a stall holds up the claim's own steps: a statement goes out only once the loop turns,
 * and so does each step of a new connection's setup and the read of an answer that came during the stall. The store
 * cannot tell those from a stall while the server worked, so it leaves every stall out. An answer that a stall held
 * up is taken while the claim's validity holds: the lease row's times are the server's, and the claim's validity
 * counts from before its write was sent (see #claimRow), so a late answer only shortens it. One read after that
 * validity ended is not taken as it is: the row may have expired and another holder taken it over meanwhile, and
 * #runClaim confirms the claim or refuses it (see #claimAnsweredLapsed). The bound's lock waits stay on the wall clock
 * ({@link wallGiveUpAt}). A fence's bound counts every stall: an answer past its give-up time is never a pass.
 */
class LeaseReplyBound {
	#answered = false;
	#abandoned = false;
	#connection: SqlSessionStorageReservedConnection | undefined;
	#endOnServer: (() => Promise<AbandonedClaimEnd> | undefined) | undefined;
	/** When the bound gives up on the wait it covers now: its deadline and the reply's grace. */
	#giveUpAt: number;
	/** How long each wait of the bound may take: from the bound's creation to its first give-up time. */
	readonly #span: number;
	#timer: Timer | undefined;
	/** How {@link run} tells its caller the bound gave up. */
	#reject: ((err: unknown) => void) | undefined;
	/** When a claim's sends end (see {@link sending}): never later than its first give-up time. */
	#sendBy: number;
	/** Whether the claim sent its write of the lease row (see {@link writing}). */
	#wrote = false;
	/** Whether a lock refused or outlasted one of the claim's statements (see {@link contended}). */
	#contended = false;
	/** Whether the bound leaves out the stalls of this process's event loop: a claim's does (see {@link #loopRan}). */
	readonly #leavesOutStalls: boolean;
	/** A claim's ticker, from {@link run} until the bound ends: it reads that the event loop runs. */
	#ticker: Timer | undefined;
	/** When the bound last read that the event loop ran: its ticker, its timer, or the claim's code. */
	#loopSeenAt = 0;
	/** How long the stalls of this process that a claim's bound left out took, in all (see {@link #loopRan}). */
	#leftOut = 0;

	/** `claim` for a claim's bound: its sends end by `sendBy`, and it leaves out this process's stalls. */
	constructor(
		deadline: number,
		private readonly what: string,
		claim?: { readonly sendBy: number },
	) {
		this.#giveUpAt = deadline + LEASE_REPLY_GRACE_MS;
		this.#span = this.#giveUpAt - performance.now();
		this.#sendBy = Math.min(claim?.sendBy ?? Number.POSITIVE_INFINITY, this.#giveUpAt);
		this.#leavesOutStalls = claim !== undefined;
	}

	/**
	 * An attempt got its connection, `connection` when the store reserved it: throws once the caller stopped waiting,
	 * before the attempt sends anything. Returns what the store calls once that connection went back to the pool or
	 * was closed: from then on the bound does not close it. `endOnServer`, where given, is what the bound also starts
	 * when it gives up while it holds that connection: a close ends nothing a server is still running for it (see
	 * {@link SqlSessionStorageBackend.endAbandonedClaim}). The caller's rejection waits for what it answers and
	 * carries it, a lock the server named included. An attempt that starts after the fence answered is the
	 * transaction run again: its fence is sent again, and the bound covers that fence's wait anew.
	 */
	start(
		connection?: SqlSessionStorageReservedConnection,
		endOnServer?: () => Promise<AbandonedClaimEnd> | undefined,
	): () => void {
		this.check();
		if (this.#answered) {
			this.#answered = false;
			this.#arm(performance.now() + this.#span);
		}
		this.#connection = connection;
		this.#endOnServer = connection ? endOnServer : undefined;
		return () => {
			if (this.#connection !== connection) return;
			this.#connection = undefined;
			this.#endOnServer = undefined;
		};
	}

	/**
	 * Before a statement that follows an answer, and on an answer: throws once the caller stopped waiting, and gives up
	 * on an answer that arrived at or past the give-up time, so nothing more is sent. A claim's bound first leaves out a
	 * stall of this process that just ended ({@link #loopRan}).
	 */
	check(): void {
		this.#loopRan();
		if (!this.#abandoned && !this.#answered && performance.now() >= this.#giveUpAt) this.#giveUp();
		if (this.#abandoned) throw new Error(`SqlSessionStorage: the ${this.what} answered past its bound`);
	}

	/** The fence's statements answered: throws once the caller stopped waiting, so the attempt writes nothing. */
	answered(): void {
		this.check();
		this.#answered = true;
	}

	/**
	 * Before a claim's statement goes out, its header reads and its lease statements up to its write of the lease row:
	 * {@link check}, then throws {@link LeaseWaitOver} once the claim's sends are over (`sendBy`), so the statement is
	 * not sent and the attempt rolls back. The bound does not give up then: nothing of the attempt is left waiting on
	 * the server, and the claim stays unanswered.
	 */
	sending(): void {
		this.check();
		if (performance.now() >= this.#sendBy) throw new LeaseWaitOver();
	}

	/**
	 * Before a claim's write of its lease row: {@link sending}, and from then on the claim has sent that write
	 * ({@link wrote}), so an attempt the bound gives up on may have written the row.
	 */
	writing(): void {
		this.sending();
		this.#wrote = true;
	}

	/**
	 * A lock of the session refused or outlasted one of the claim's statements: lock contention, which a give-up after
	 * it reports too ({@link LeaseReplyTimeout.lockedOut}), whatever the server lists as the bound ends the attempt.
	 */
	contended(): void {
		this.#contended = true;
	}

	/**
	 * The claim's statement took the session's lock after all: a give-up from then on reports no earlier refusal, only
	 * what the server lists as the bound ends the attempt.
	 */
	lockTaken(): void {
		this.#contended = false;
	}

	/**
	 * The claim's last wait, its read of the lease row after its lock wait ran out (see `#claimLockedOut`), which ends
	 * itself: {@link check}, then the bound stops watching and answers its give-up time, by when that read must end.
	 */
	lastWait(): number {
		this.check();
		this.#answered = true;
		clearTimeout(this.#timer);
		this.#stopWatching();
		return this.#giveUpAt;
	}

	/**
	 * The write failed after its fence answered, and the store runs its transaction again: from now, the wait for the
	 * next attempt's connection and for its fence's answer is bounded anew, as long as the first one's.
	 */
	again(): void {
		if (!this.#answered || this.#abandoned) return;
		this.#answered = false;
		this.#arm(performance.now() + this.#span);
	}

	/** The deadline of the fence's lock wait in the wait the bound covers now: its give-up time less the reply's grace. */
	get lockDeadline(): number {
		return this.#giveUpAt - LEASE_REPLY_GRACE_MS;
	}

	/**
	 * When the claim's sends end (see {@link sending}): a `performance.now()` time, later by each stall of this process
	 * the claim's bound left out, the one that just ended included ({@link #loopRan}), as its give-up time is.
	 */
	get sendBy(): number {
		this.#loopRan();
		return this.#sendBy;
	}

	/**
	 * When the bound gives up on the wall clock: its give-up time less the stalls of this process a claim's bound left
	 * out, the one that just ended included ({@link #loopRan}). A lock wait the server bounds for the claim ends by it
	 * (see #mysqlClaimWork): the claim's lock deadline does not move with a stall, as its bound does.
	 */
	get wallGiveUpAt(): number {
		this.#loopRan();
		return this.#giveUpAt - this.#leftOut;
	}

	/** Whether the claim sent its write of the lease row ({@link writing}). */
	get wrote(): boolean {
		return this.#wrote;
	}

	/** Whether the caller stopped waiting for the attempt. */
	get abandoned(): boolean {
		return this.#abandoned;
	}

	/**
	 * `work`'s outcome, or {@link LeaseReplyTimeout} once the give-up time passed before the bound ended. Once the bound
	 * gives up, the caller is told so whatever `work` does next: the close the bound sends fails the attempt too.
	 * Where the bound also ends the attempt on the server, the caller is told once that end was read, with what
	 * the store could not confirm of it.
	 */
	run<T>(work: Promise<T>): Promise<T> {
		this.#answered = false;
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		this.#reject = reject;
		this.#arm(this.#giveUpAt);
		if (this.#leavesOutStalls && !this.#ticker) {
			this.#loopSeenAt = performance.now();
			this.#ticker = setInterval(() => this.#loopRan(), LOOP_TICK_MS);
			this.#ticker.unref();
		}
		const settle = (outcome: () => void): void => {
			if (this.#abandoned) return;
			this.#loopRan();
			if (!this.#answered && performance.now() >= this.#giveUpAt) {
				this.#giveUp();
				return;
			}
			clearTimeout(this.#timer);
			this.#stopWatching();
			outcome();
		};
		work.then(
			value => settle(() => resolve(value)),
			(err: unknown) => settle(() => reject(err)),
		);
		return promise;
	}

	/**
	 * Gives up at `giveUpAt` unless the fence answered first. A claim's timer that runs before its give-up time, moved
	 * by a stall of this process that just ended ({@link #loopRan}), waits on to the new one.
	 */
	#arm(giveUpAt: number): void {
		this.#giveUpAt = giveUpAt;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(
			() => {
				if (this.#answered) return;
				this.#loopRan();
				if (this.#leavesOutStalls && performance.now() < this.#giveUpAt) this.#arm(this.#giveUpAt);
				else this.#giveUp();
			},
			Math.max(1, giveUpAt - performance.now()),
		);
		this.#timer.unref();
	}

	/**
	 * A claim's bound, while it waits: when this process's event loop comes back more than {@link LOOP_STALL_MS} later
	 * than its ticker's {@link LOOP_TICK_MS} since the bound last saw it run, the loop stalled, and the give-up time and
	 * the end of the claim's sends move later by that gap less one tick. Whichever runs first after the stall reads it:
	 * the ticker, the timer, or the claim's code on an answer or before a statement. A fence's bound reads nothing.
	 */
	#loopRan(): void {
		if (!this.#ticker) return;
		const now = performance.now();
		const stalled = now - this.#loopSeenAt - LOOP_TICK_MS;
		this.#loopSeenAt = now;
		if (stalled <= LOOP_STALL_MS) return;
		this.#giveUpAt += stalled;
		this.#sendBy += stalled;
		this.#leftOut += stalled;
	}

	/** A claim's bound ends its ticker: on its answer, its give-up, or its last wait. */
	#stopWatching(): void {
		clearInterval(this.#ticker);
		this.#ticker = undefined;
	}

	/** Stops waiting, once: closes the attempt's connection, ends it on the server where it can, and tells the caller. */
	#giveUp(): void {
		if (this.#abandoned) return;
		this.#abandoned = true;
		clearTimeout(this.#timer);
		this.#stopWatching();
		this.#connection?.close().catch(() => undefined);
		const reject = this.#reject;
		const reason = `the ${this.what} did not answer within its bound`;
		const ending = this.#endOnServer?.();
		if (!ending) {
			reject?.(new LeaseReplyTimeout(reason, this.#contended));
			return;
		}
		ending.then(
			({ unconfirmed, lockWait }) =>
				reject?.(
					new LeaseReplyTimeout(unconfirmed ? `${reason}; ${unconfirmed}` : reason, lockWait || this.#contended),
				),
			() => reject?.(new LeaseReplyTimeout(reason, this.#contended)),
		);
	}
}

/**
 * A journal write's `admit()` (CHAIN9 section 7) answered false at the `COMMIT` hand-off: the attempt rolled back
 * before its `COMMIT` was handed over (`not sent`). The storage that gave `admit` turns it into its pinned refusal.
 */
export class JournalAdmissionRefused extends Error {
	constructor() {
		super("SqlSessionStorage: the write's pin tokens changed before its COMMIT, so it rolled back");
		this.name = "JournalAdmissionRefused";
	}
}

/**
 * A receipt's row or a store fault met by a receipt read (CHAIN9 sections 3 and 4): a MySQL `INSERT IGNORE` that
 * inserted nothing whose read then found no row, or a replayed delete whose count or digest does not match its frozen
 * set. Settles answer it as `unknown`.
 */
class ReceiptStoreFault extends Error {
	constructor(detail: string) {
		super(`SqlSessionStorage: receipt store fault: ${detail}`);
	}
}

/** A receipt row as the store reads it: its state and the result it records (`done` only). */
interface StoredReceipt {
	readonly state: "done" | "void";
	readonly result: RequestResult | undefined;
}

/** A receipt row as the driver gives it. */
interface ReceiptRow {
	state: unknown;
	result: unknown;
}

/** The receipt `rows` hold, if any. A row whose state is neither `done` nor `void` is a store fault. */
function storedReceipt(rows: readonly ReceiptRow[]): StoredReceipt | undefined {
	const row = rows[0];
	if (!row) return undefined;
	const state = String(row.state);
	if (state === "void") return { state, result: undefined };
	if (state !== "done") throw new ReceiptStoreFault(`a receipt with state ${JSON.stringify(state)}`);
	const text = row.result;
	// MySQL's attempt reserves the key as `done` with no result, and writes the result last, in its own transaction.
	if (text === null || text === undefined) throw new ReceiptStoreFault("a done receipt without its result");
	return { state, result: JSON.parse(String(text)) as RequestResult };
}

/**
 * The result a receipt stores (CHAIN9 section 3): every key but a delete's `paths`, which the receipt records as
 * `count` and `paths_sha256` only, so its size is fixed.
 */
function receiptText(result: RequestResult): string {
	const { paths: _paths, ...stored } = result;
	return JSON.stringify(stored);
}

/**
 * The hooks one journal write gives the transaction runner of each of its attempts (CHAIN9 sections 4, 4b and 7).
 * `handOver` runs in one synchronous step with the `COMMIT` call: it calls the request's `admit()` and throws
 * {@link JournalAdmissionRefused} when it answers false; else it marks the attempt handed over. `ended` tells each
 * attempt's end: `terminal` only for the commit proof, or a `ROLLBACK` answered after an error before the hand-off
 * (SQLite: the call returned).
 */
interface AttemptHooks {
	readonly handOver: () => void;
	readonly started: () => void;
	readonly ended: (terminal: boolean) => void;
}

/**
 * What the store keeps of one request it sent (CHAIN9 section 4b): attempts and settles still running, whether any
 * ended with no terminal answer, whether its owner released it, and whether it ended not sent (`unsent`: no attempt
 * handed its `COMMIT` over, so no receipt of it is stored, and none is deleted).
 */
interface RequestTrack {
	running: number;
	unfinished: boolean;
	released: boolean;
	unsent: boolean;
}

/**
 * One journal write's receipt steps around each attempt's work (CHAIN9 section 4): `gate` first in the transaction
 * (before the fence), then the delete of `released` (section 4b: released receipts go inside the next journal write's
 * transaction), `finish` (the receipt's result) last, and the runner's {@link AttemptHooks}.
 */
interface JournalSteps {
	readonly id: string;
	readonly hooks: AttemptHooks;
	/** Released ids this write's attempts delete, at most {@link RECEIPT_DELETE_BATCH}; none when empty. */
	readonly released: readonly string[];
	readonly gate: (transaction: SqlSessionStorageTransaction) => Promise<void>;
	readonly finish: (transaction: SqlSessionStorageTransaction) => Promise<void>;
}

/**
 * An append's result (CHAIN9 section 3; r6 section 10, 14.2): the revision the row holds after it, read in its own
 * transaction (PostgreSQL's `xmin` from the append statement, else the row's `write_id`), where its first byte landed
 * (`at`) and its byte count. A PostgreSQL client that drops the tag gives none: the result then has no tag.
 */
function appendResult(path: string, left: JournalRevision | undefined, at: number, bytes: number): RequestResult {
	if (left === "absent") throw new Error(`SqlSessionStorage: an append left no row of ${path}`);
	return { size: left?.size ?? at + bytes, ...(left ? { tag: left.tag } : {}), at, bytes };
}

/** The most receipts one delete statement names (CHAIN9 section 4b). */
const RECEIPT_DELETE_BATCH = 256;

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
 * thrown. The timer never keeps the process alive. A `deadline` read anew each time can move later (a claim's end of
 * sends, past a stall of this process; see {@link LeaseReplyBound}): a timer that runs before it waits on.
 */
async function beforeDeadline<T>(
	work: Promise<T>,
	deadline: number | (() => number),
	late: (value: T) => unknown,
): Promise<T | typeof PAST_DEADLINE> {
	const end = typeof deadline === "number" ? () => deadline : deadline;
	const passed = Promise.withResolvers<typeof PAST_DEADLINE>();
	let timer: Timer | undefined;
	const arm = (): void => {
		timer = setTimeout(
			() => {
				const at = end();
				if (performance.now() < at) arm();
				else passed.resolve(PAST_DEADLINE);
			},
			Math.max(0, end() - performance.now()),
		);
		timer.unref();
	};
	arm();
	try {
		const first = await Promise.race([work, passed.promise]);
		const at = end();
		if (first !== PAST_DEADLINE && performance.now() < at) return first;
		void work.then(value => late(value)).catch(() => undefined);
		return PAST_DEADLINE;
	} finally {
		clearTimeout(timer);
	}
}

/** Close `connection`, a failure ignored: it was closed already, or its server is gone, and nothing goes out on it. */
async function closeQuietly(connection: SqlSessionStorageReservedConnection): Promise<void> {
	try {
		await connection.close();
	} catch {
		// Nothing to do: the connection is unusable either way.
	}
}

/**
 * A claim's sends ran out before a statement of it was sent ({@link LeaseReplyBound.sending}), an acquire's wait
 * ended before a statement it waited for answered, or a holder lookup's cutoff ended it: the statement is not sent
 * (or its answer not waited for), and the acquire is refused. A claim statement this ends leaves its claim
 * unanswered, so the claim is not lost for another caller of this store that shares it: a write under it runs the
 * statement again (see `#awaitClaims`); a write's own claim statement that this ends is refused as one its bound
 * gave up on (see `#runClaim`). `lockedOut` when a lock held the session for the whole wait (the claim's lock wait
 * ran out, and its read of the lease row could not name the holder in time). Never leaves the store.
 */
class LeaseWaitOver extends Error {
	readonly lockedOut: boolean;

	constructor(lockedOut = false) {
		super("SqlSessionStorage: an acquire's wait ended before its statement was answered");
		this.lockedOut = lockedOut;
	}
}

/** MySQL's or MariaDB's session bounds (see `LeaseQueries.sessionBounds`). */
interface SessionBounds {
	read: Statement;
	set: Statement;
	runLimit: (ms: number) => number;
}

/** A session's bounds, as {@link SessionBounds.read} answers them: numbers, set back as read (bound values). */
interface SessionBoundsRow {
	run_limit: number | bigint | string;
	lock_wait: number | bigint | string;
	row_wait: number | bigint | string;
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
 * One claim release in flight: the session it frees and the paths that lease held, read as the release starts.
 * A drain of one of those paths waits for this release; a drain of any other path does not, unless the lease
 * fences that path by its key alone (a subagent transcript under the session's artifacts directory).
 */
interface LeaseReleaseRecord {
	readonly sessionId: string;
	/** The release as a drain and the exit release wait for it: its `DELETE` within the release bound. */
	readonly settled: Promise<void>;
	readonly paths: ReadonlySet<string>;
	/** The delete of a row a claim attempt the reply bound gave up on may have committed ({@link #lateDeletes}). */
	readonly late: boolean;
	/**
	 * The release's wait for the writes its lease fences, while it runs (`writes`): they commit under the lease, so a
	 * drain waits for them as for its own path's writes, with no bound, and bounds only the rest of the release. Until
	 * the release begins, behind an earlier release of its session, `queuedFences` tells the queued write keys it will
	 * wait for then, so a drain waits for those writes too, and not for the earlier release's lease work.
	 */
	readonly fencing: { writes?: Promise<void>; queuedFences?: (key: string) => boolean };
}
/** A claim attempt this store's reply bound gave up on, which may still run on the server (see `#abandonedClaims`). */
interface AbandonedAttempt {
	/** Once the attempt ended on the server, answered or failed: it holds no lock of the lease row from then. */
	readonly ended: Promise<void>;
	/** The error the attempt's claim failed with; a claim of the session made while the attempt runs fails with it. */
	readonly error: unknown;
	/** The token the attempt wrote, its claim's, which a row it committed names ({@link LeaseClaim.incarnation}). */
	readonly incarnation: string;
	/**
	 * Whether the attempt's late delete found its own claim holding the session again once it ended, and left the row
	 * to that claim's release instead of sending a `DELETE` (see #deleteAbandonedRow).
	 */
	leftToClaim: boolean;
}
/** Bytes of a session's head a claim reads to check that the path still holds that session. */
const SESSION_HEADER_PREFIX_BYTES = 64 * 1024;
/** How often a claim waiting for another holder's lease reads that lease again. */
const LEASE_WAIT_POLL_MS = 1000;
/**
 * The least time a claim gets, from its start, to send its statements and its write of the lease row, whatever its
 * deadline: an acquire's `waitMs` bounds the wait for another process's lease, and a claim of a free session, which an
 * acquire with no wait (`waitMs: 0`, a switch) still takes, needs a few round trips; so does a write's claim that
 * starts past its session's wait bound. It is the reply's grace, so the sends never outlast the claim's bound (see
 * {@link LeaseReplyBound.sending}).
 */
const LEASE_CLAIM_SEND_FLOOR_MS = LEASE_REPLY_GRACE_MS;
/** How often a SQLite claim tries a lock another process holds again, within {@link SQLITE_CLAIM_RELEASE_WINDOW_MS}. */
const SQLITE_CLAIM_RETRY_MS = 5;
/** How often a write waiting for its claim's heartbeat to be confirmed again looks. */
const LAPSE_POLL_MS = 50;
/**
 * Largest part a full write stores, and an append on MySQL, MariaDB and
 * SQLite: a longer line spans several parts, each a statement of its own in
 * the append's one transaction (r6 section 13, 03:57Z), so
 * no statement carries more of it. A PostgreSQL append binds its line in one
 * statement, one part of the line's own length.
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
 * Most bytes of the session one `readChunks` page spans: a later page holds
 * the parts that start within its span of where the read is, so at most this
 * much plus the part that starts last. The parts of a full write, and of an
 * append on MySQL, MariaDB and SQLite, are at most {@link PART_BYTES}; a line
 * appended on PostgreSQL is one part of its own length. Each part's row also says its path
 * ({@link PathRow}) and its start, so a page returns those once per part
 * beside its bytes: every statement of the read stops at
 * {@link READ_PAGE_BYTES} with them counted, and a page of many parts under a
 * long path spans less than this.
 */
const PAGE_SPAN_BYTES = 12 * 1024 * 1024;
/**
 * Most bytes one statement of a chunked read (`DialectQueries.readChunksStart`,
 * `readChunksTitle`, `readChunksHead`, `readParts`, `readPartsTo` and
 * `readPartPiece`) returns, every column of every row counted: text as the
 * UTF-8 bytes the client gets, whatever encoding the database stores it in,
 * bytes as themselves and integers as {@link ROW_INTEGER_BYTES} each. That is
 * {@link PAGE_SPAN_BYTES} of the session, and 4 KiB for what each row says
 * beside its bytes: the path it is stored under, its integers and, in the
 * first statement, the session's title. A page whose rows would return more
 * stops at the row before the one that would pass this bound, and the next
 * page starts where it stopped, so the bound holds whatever length the path
 * has and however many parts a page spans. One value longer than the bound
 * is read in byte ranges within it: a part (a line appended alone) by
 * `readPartPiece`, the row's own content by `readChunksHead`, and the title
 * columns, when they do not fit the first statement, by `readChunksTitle`.
 * The one limit is the path, which every statement returns, twice in the
 * first: a read of a path longer than ({@link READ_PAGE_BYTES} -
 * {@link CHUNKS_START_FIXED_BYTES}) / 2 UTF-8 bytes, about 6 MiB, is refused
 * by name with its size before any statement runs.
 */
const READ_PAGE_BYTES = PAGE_SPAN_BYTES + 4 * 1024;
/**
 * Bytes an integer column of a row counts for in {@link READ_PAGE_BYTES}: the
 * most a 64-bit integer takes as decimal text (a sign and 19 digits), which a
 * driver may answer it as.
 */
const ROW_INTEGER_BYTES = 20;
/**
 * Bytes `DialectQueries.readChunksStart` counts in {@link READ_PAGE_BYTES} for
 * what its two rows say beside the head, the path and the title: the session's
 * size, its content's length, its first part, that part's row identity and
 * the session row's (PostgreSQL's come as text of at most 10 digits), whether
 * the title columns came back, MySQL's last part and the kind of each row as
 * integers, MySQL's 64 hex digits of the last part's digest, and the row's tag
 * (`write_id`, at most 36 characters of ASCII; `xmin` as text on PostgreSQL).
 */
const CHUNKS_START_FIXED_BYTES = 9 * ROW_INTEGER_BYTES + 64 + 36;
/** Hex digits of a SHA-256 in hex, as MySQL's `SHA2(…, 256)` answers it. */
const SHA256_HEX_BYTES = 64;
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
/** Paths one {@link SqlSessionStorageBackend.readHeads} statement reads the heads of. */
const HEAD_READ_BATCH = 100;
/** Bytes one blob read asks for (a larger blob is read alone), so a read holds at most about this much at a time. */
const BLOB_READ_BYTES = 16 * 1024 * 1024;
const BLOB_DELETE_GRACE_MS = 5 * 60_000;
const REFS_COMPLETE_PATH = "#omp-refs-complete-2";
const REFS_COMPLETE_HASH = "0".repeat(64);
/**
 * Tries of one blob write before the transcript write waiting for it fails; the blob stays queued for the next.
 * An error whose repairs are spent ends them at once (see {@link SqlSessionStorageBackend.repairsSpent}).
 */
const BLOB_WRITE_ATTEMPTS = 3;
/** Wait before the second try of a blob write, doubled before each later one. */
const BLOB_RETRY_MS = 250;
/** Largest blob the table takes on PostgreSQL and SQLite (both bound one value near 1 GB). */
const MAX_BLOB_BYTES = 512 * 1024 * 1024;
/**
 * Smallest row limit for a blob: two part keys. A parted blob's row lists 64 hex digits a part, so under this a
 * blob's list of parts can be exactly as long as the blob (64 bytes a part at a limit of 64), and the reader would
 * give the list back as the blob.
 */
const MIN_BLOB_BYTES = 128;
/** Room in a MySQL packet for the insert's statement and its other values, beside the blob. */
const MYSQL_PACKET_HEADROOM = 1024 * 1024;
/**
 * Room in a MySQL packet for an append's or a full write's statement and its other values (the path, at most
 * {@link MYSQL_PATH_CHARS} characters, and numbers), beside the content it carries (see
 * {@link SessionWriteTooLargeError}).
 */
const MYSQL_STATEMENT_HEADROOM = 8 * 1024;
/**
 * Connections a MySQL write that needs more than a connection opened before a raise of `max_allowed_packet` may hold
 * reserves at most, closing each that holds less, before it gives up (see
 * `SqlSessionStorageBackend.#onFittingConnection`). The pool hands out an idle connection before it dials one, and
 * each closed one leaves it for good, so a pool runs out of short ones long before this.
 */
const MYSQL_FITTING_CONNECTION_TRIES = 64;
/**
 * The path prefix of a parted blob's references: a blob larger than one row
 * takes is stored as parts, each a blob row under its own hash, and the row
 * of its own hash lists them; `<prefix><hash>`, the parted blob's own
 * reference, references each part, so no sweep takes a part of a kept blob.
 */
const BLOB_PARTS_PATH = BLOB_PREFIX;
/**
 * How many parted rows deep the reader follows a parted blob's parts. The writer lists a part's row where the table
 * holds it, and that row is itself parted only when an earlier write with a smaller limit stored it, so each level
 * below the first needs a smaller limit than the one above it. A parted row deeper than this reads as missing (its
 * blob's bytes then do not hash to its key), as a part that lists a blob it is part of does.
 */
export const BLOB_PART_DEPTH = 64;
const SCHEMA_DOCS = 'docs/session.md ("SQL session storage")';
/** How long a SQLite connection waits for another process's write lock, when the client sets no wait itself. */
const SQLITE_BUSY_TIMEOUT_MS = 5000;
/** Attempts per write the database rolls back so that it can run again (see {@link isRetryableConflict}). */
const WRITE_ATTEMPTS = 5;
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
	"SqlSessionStorage: this session keeps a read-only default (default_transaction_read_only = on) " +
	"that a database, role, server or connection-start setting gives it; the store overrides only " +
	"a read-only value that a session set over a default that is off, so nothing was written.";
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
	"SqlSessionStorage: a PostgreSQL client must provide reserve(), which Bun.SQL does: " +
	"the store runs each transaction on one reserved connection";
/** The warning of each PostgreSQL connection the store closes because no transaction can repair it (see `#postgres`). */
const PG_REPAIR_WARNING = "SqlSessionStorage closed a PostgreSQL connection it cannot repair";
/**
 * A client's error as {@link PG_REPAIR_WARNING} names it: by its codes (`code`, then `errno`), never by the server's
 * text, which names the table, the role or the values a statement was refused for (42501: `permission denied for
 * table ...`) and would put them in every log the warning reaches.
 */
function clientErrorCodes(error: unknown): string {
	const codes =
		error instanceof Error
			? [Reflect.get(error, "code"), Reflect.get(error, "errno")].filter(
					code => typeof code === "string" || typeof code === "number",
				)
			: [];
	return codes.length > 0 ? `SQL client error ${codes.join(" ")}` : "SQL client error with no code";
}
/** The operation a PostgreSQL transaction of the store runs for, as {@link PG_REPAIR_WARNING} names it. */
export type PgOperation =
	| "open"
	| "loadIndex"
	| "readFull"
	| "readSlices"
	| "readHeads"
	| "readFrom"
	| "readChunks"
	| "writeFull"
	| "writeFullStream"
	| "append"
	| "updateSessionTitle"
	| "settle"
	| "remove"
	| "move"
	| "findPathsById"
	| "findPathsNamedFor"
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
	| "blob.mark"
	| "blob.sweep";
/**
 * The lane a PostgreSQL transaction of the store waits for a connection in
 * (see `sql-session-postgres-lanes.ts`) unless its caller names one. Reads,
 * start-up and the lease's claim, heartbeat and release are interactive: a
 * person or a starting session waits for them, and a heartbeat that waits
 * behind the queue loses the lease. Every other write is bulk; a full write
 * that creates a session names the interactive lane itself.
 */
export function pgTransactionLane(operation: PgOperation, mode: "read" | "write" | "start-up"): PgLane {
	if (mode !== "write") return "interactive";
	return operation === "open" || operation === "claim" || operation === "heartbeat" || operation === "release"
		? "interactive"
		: "bulk";
}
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
 * A write the server refuses as read-only, which a settle answers by reading the receipt alone (CHAIN9 section 4):
 * PostgreSQL 25006 (`read_only_sql_transaction`, a standby or a read-only default the store could not lift), the
 * store's own {@link READ_ONLY_REFUSAL}, and MySQL's and MariaDB's `ER_OPTION_PREVENTS_STATEMENT` (1290, `read_only`).
 */
function isReadOnlyRefusal(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const errno = "errno" in error ? error.errno : undefined;
	return errno === "25006" || errno === 1290 || error.message === READ_ONLY_REFUSAL || isPgReadOnlyRefusal(error);
}
/** Whether `error` is {@link PG_READ_ONLY_CHECK}'s refusal. */
function isPgReadOnlyRefusal(error: unknown): boolean {
	return pgSqlstate(error) === "22P02" && error instanceof Error && error.message.includes(PG_READ_ONLY_MARK);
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
/** The title metadata columns every content read selects with the bytes. */
const TITLE_COLUMNS = "title, title_source, title_updated_at";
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
 */
function sqliteQueue(client: SqlSessionStorageClient): SqliteQueue {
	const filename = client.options.filename;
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
	/** Writes that change a path's bytes or title, including both paths of a rename. */
	readonly slots: Uint32Array;
}

/** The slot of {@link SqliteWrites.slots} that counts the writes of `path`. */
function sqliteWriteSlot(path: string): number {
	return Bun.hash.xxHash32(path) % SQLITE_WRITE_SLOTS;
}

/** {@link SqliteWrites} by client: a store has one client, and stores that share a client share its connection. */
const sqliteClientWrites = new WeakMap<SqlSessionStorageClient, SqliteWrites>();

/** The write counts of `client`'s connection (see {@link SqliteWrites}), shared by every store on that client. */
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

function detectAdapter(client: SqlSessionStorageClient): SqlSessionStorageAdapter {
	const reported = String(client.options?.adapter ?? "").toLowerCase();
	if (reported === "postgres" || reported === "postgresql" || reported === "pg") return "postgres";
	if (reported === "mysql" || reported === "mariadb") return "mysql";
	if (reported === "sqlite" || reported === "sqlite3") return "sqlite";
	throw new Error(
		`SqlSessionStorage: unable to infer adapter from client.options.adapter=${JSON.stringify(reported)}. ` +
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

/** A tagged full write's base: the size and the tag the session row must hold (`size` undefined compares the tag alone). */
interface TaggedRowBase {
	readonly size: number | undefined;
	readonly tag: JournalTag;
}

/**
 * What a full write compares on the session row it locks (`SqlSessionStorageBackend.#replaceRow`): `null` inserts
 * only a missing row; a number checks the row's size; a {@link TaggedRowBase} its size and tag; `undefined` nothing.
 */
type RowBase = number | null | undefined | TaggedRowBase;

/**
 * A full write's {@link RowBase}: the caller's size check, or, for a base that carries a tag, that size and tag. A
 * create-only base (`expectedSize: null`), tagged or not, stays `null`: one insert of a missing row, which refuses a
 * row a peer made in the same statement, whatever its tag.
 */
function rowBase(sizeCheck: number | null | undefined, base: JournalWriteBase | undefined): RowBase {
	if (base?.expectedTag === undefined) return sizeCheck;
	if (base.expectedSize === null) return null;
	return { size: base.expectedSize, tag: base.expectedTag };
}

function isTaggedRowBase(value: RowBase): value is TaggedRowBase {
	return typeof value === "object" && value !== null;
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
			if (value === undefined) throw new Error(`SqlSessionStorage: no value bound for @${name}`);
			return value;
		}),
	);
}

/**
 * `query` with each `?` placeholder replaced by the literal of its value in `params`, for a MySQL-family server: a
 * statement sent with no values goes over the driver's text protocol, which prepares nothing on the server. A
 * statement sent with parameters is prepared on its connection, and the server keeps it while the connection
 * lives: one whose text carries a value of its own, as a claim attempt's token, is a new statement each time. A
 * string is the hex literal of its UTF-8 bytes under the `_utf8mb4` introducer, so none of its bytes is read as
 * SQL, whatever the server's `sql_mode`, and a comparison takes the column's collation, as a bound string does. An
 * integer is an integer literal and any other number a floating-point one, as the driver binds them. A `?` inside
 * a quoted string or name, or inside a comment, is no placeholder.
 */
function mysqlTextStatement(query: string, params: readonly unknown[] = []): string {
	let text = "";
	let next = 0;
	let at = 0;
	while (at < query.length) {
		const char = query[at];
		let end = at + 1;
		if (char === "'" || char === '"' || char === "`") {
			end = mysqlQuotedEnd(query, at);
		} else if (char === "/" && query[at + 1] === "*") {
			const close = query.indexOf("*/", at + 2);
			end = close < 0 ? query.length : close + 2;
		} else if (char === "#" || (char === "-" && query[at + 1] === "-" && /^\s?$/.test(query[at + 2] ?? ""))) {
			const close = query.indexOf("\n", at);
			end = close < 0 ? query.length : close;
		} else if (char === "?") {
			if (next >= params.length) {
				throw new Error(
					`SqlSessionStorage: a MySQL statement has more placeholders than its ${params.length} values`,
				);
			}
			text += mysqlLiteral(params[next++]);
			at = end;
			continue;
		}
		text += query.slice(at, end);
		at = end;
	}
	if (next !== params.length) {
		throw new Error(`SqlSessionStorage: a MySQL statement has ${next} placeholders for ${params.length} values`);
	}
	return text;
}

/** Where the quoted string or name that opens at `start` of `query` ends: past its closing quote, or at the end. */
function mysqlQuotedEnd(query: string, start: number): number {
	const quote = query[start];
	let at = start + 1;
	while (at < query.length) {
		const char = query[at];
		if (char === "\\" && quote !== "`") {
			at += 2;
		} else if (char === quote) {
			if (query[at + 1] !== quote) return at + 1;
			at += 2;
		} else {
			at++;
		}
	}
	return query.length;
}

/** The MySQL-family SQL literal of a bound value (see {@link mysqlTextStatement}). */
function mysqlLiteral(value: unknown): string {
	if (value === null) return "NULL";
	switch (typeof value) {
		case "string":
			return `_utf8mb4 X'${Buffer.from(value, "utf8").toString("hex")}'`;
		case "number":
			if (!Number.isFinite(value)) break;
			return Number.isInteger(value) ? value.toString() : value.toExponential();
		case "bigint":
			return value.toString();
		case "boolean":
			return value ? "TRUE" : "FALSE";
	}
	if (value instanceof Uint8Array) {
		return `X'${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("hex")}'`;
	}
	throw new Error(`SqlSessionStorage: no MySQL literal for the value ${String(value)}`);
}

/**
 * The level of a MySQL read's snapshot transaction (see
 * `SqlSessionStorageBackend.#inReadSnapshot` and `#inRevisionSnapshot`), sent
 * on its reserved connection right before `START TRANSACTION`. Without
 * `SESSION` or `GLOBAL` it applies to the next transaction on that connection
 * alone; MySQL and MariaDB refuse it inside a transaction, so no transaction
 * `transaction()` opens can set it.
 */
const MYSQL_SNAPSHOT_LEVEL = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ";

/**
 * Open a MySQL read's snapshot transaction on `connection`, which `reserve()`
 * gave the read: {@link MYSQL_SNAPSHOT_LEVEL}, then `START TRANSACTION`. A
 * connection on which either fails is closed, so no caller gets it with that
 * level pending or the transaction open, and the error thrown.
 */
async function openReadSnapshot(connection: SqlSessionStorageReservedConnection): Promise<void> {
	try {
		await connection.unsafe(MYSQL_SNAPSHOT_LEVEL);
		await connection.unsafe("START TRANSACTION");
	} catch (err) {
		await connection.close();
		throw err;
	}
}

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
		"pg_catalog.to_regclass(@ids) IS NOT NULL AS ids, pg_catalog.to_regclass(@receipts) IS NOT NULL AS receipts, " +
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
	receipts: boolean;
	read_only_setting: string;
	read_only_reset_val: string;
	in_recovery: boolean;
}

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
 * `quote_all_identifiers` is. `type`, the type's name, is for a refusal's text only. No row when no relation has
 * the name; a relation with no column (PostgreSQL allows a table of none) answers one row whose `name` is null, so
 * the check tells it from a table that does not exist.
 */
const PG_TABLE_COLUMNS = statement(
	"postgres",
	"SELECT a.attname AS name, a.atttypid::text AS type_oid, a.atttypmod AS type_mod, " +
		"pg_catalog.format_type(a.atttypid, a.atttypmod) AS type, " +
		"a.atthasdef AS has_default, a.attgenerated::text AS generated, a.attidentity::text AS identity, " +
		"'pg_catalog.text'::pg_catalog.regtype::pg_catalog.oid::text AS text_oid, " +
		"'pg_catalog.int8'::pg_catalog.regtype::pg_catalog.oid::text AS bigint_oid, " +
		"'pg_catalog.bytea'::pg_catalog.regtype::pg_catalog.oid::text AS bytea_oid " +
		"FROM pg_catalog.pg_class c LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 " +
		"AND NOT a.attisdropped WHERE c.oid = pg_catalog.to_regclass(@table)",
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
 * triggers.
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
 * What the receipt gate, the settle and the deletion of released receipts need of the receipt table (CHAIN9 r6
 * section 4): the key the settle's `ON CONFLICT` names, and the privileges they use (the gate's and the settle's read
 * `SELECT`, the result and the settle `INSERT`, the deletion `DELETE`).
 */
const RECEIPT_TABLE_NEEDS = { key: ["request_id"], privileges: ["SELECT", "INSERT", "DELETE"] } as const;
/**
 * The receipt table's own check constraint as `pg_get_constraintdef` gives it, with the double quotes taken out
 * (r6 section 13, 00:42Z): `quote_all_identifiers` quotes every identifier of the definition, and taking
 * the quotes out leaves each name as it is, since a name from outside `pg_catalog` comes with its schema. The table
 * check accepts exactly one check constraint, matched by this definition and never by its name.
 */
const PG_RECEIPT_STATE_CHECK = "CHECK ((state = ANY (ARRAY['done'::text, 'void'::text])))";
/** The check constraints of a table, with their definitions as the server prints them. */
const PG_CHECK_CONSTRAINTS = statement(
	"postgres",
	"SELECT k.conname::text AS name, pg_catalog.pg_get_constraintdef(k.oid) AS definition " +
		"FROM pg_catalog.pg_constraint k WHERE k.conrelid = pg_catalog.to_regclass(@table) AND k.contype = 'c'",
);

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
	receipts: { request_id: "text", state: "text", result: "text" },
	lease: {
		session_id: "text",
		holder: "text",
		host: "text",
		pid: "bigint",
		acquired_at: "bigint",
		heartbeat_at: "bigint",
		claim_token: "text",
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

/** {@link PG_CHECK_CONSTRAINTS} row. */
interface CheckConstraintRow {
	name: string;
	definition: string;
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
	const sql = (template: string): Statement => statement(adapter, template);
	const blobByteLength = adapter === "postgres" ? "octet_length(content)" : "length(content)";
	const mysql = adapter === "mysql";
	const integer = adapter === "sqlite" ? "INTEGER" : "BIGINT";
	const mysqlTable = ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin";
	// Milliseconds since the epoch on the database's own clock as the statement runs (PostgreSQL's now() would be its
	// transaction's start): a blob row's `created_ms`, and the time its age is judged at. MySQL and MariaDB count from
	// the UTC time, which no session time zone shifts: on MySQL, and on MariaDB before 11.7, UNIX_TIMESTAMP(NOW())
	// maps a local time back to the epoch, and gives the hour a clock change repeats the epoch of its first pass.
	// SQLite's clock is the process's own, read as a whole millisecond count (julianday is a double) and rounded
	// back to it.
	const databaseNowMs = mysql
		? "(TIMESTAMPDIFF(MICROSECOND, '1970-01-01 00:00:00', UTC_TIMESTAMP(3)) DIV 1000)"
		: adapter === "sqlite"
			? "CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)"
			: "(extract(epoch from clock_timestamp()) * 1000)::bigint";
	const contentBytes = {
		postgres: "convert_to(content, 'UTF8')",
		mysql: "cast(content AS binary)",
		sqlite: "cast(content AS blob)",
	}[adapter];
	const byteLengthOf = (column: string): string =>
		({
			postgres: `octet_length(${column})`,
			mysql: `length(${column})`,
			sqlite: `length(cast(${column} AS blob))`,
		})[adapter];
	const contentByteLength = byteLengthOf("content");
	const utf8Length = adapter === "postgres" ? byteLengthOf(contentBytes) : contentByteLength;
	// The UTF-8 bytes of a text column, as the client gets them, in whatever encoding the database stores it:
	// PostgreSQL converts each value to the connection's UTF8 (a LATIN1 database stores "é" in one byte, which the
	// client gets as two); SQL_ASCII stores the bytes it was given, which the conversion leaves as they are. MySQL's
	// and SQLite's tables hold text as UTF-8 already (utf8mb4 tables; a SQLite database of another encoding is
	// refused when the store opens, see SqlSessionStorageBackend.init).
	const textBytesOf = (column: string): string =>
		adapter === "postgres" ? byteLengthOf(`convert_to(${column}, 'UTF8')`) : byteLengthOf(column);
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
	// A one-file read selects a part only beside its file's session row, in the same statement: parts a delete left
	// under a path with no session row are no file's, so an answer that holds a part without its session row is a
	// client's.
	const ownSession = `EXISTS (SELECT 1 FROM ${table} WHERE path = @path)`;
	// MySQL, MariaDB and SQLite keep a row's tag in `write_id`, set by every statement that writes the row;
	// PostgreSQL's tag is `xmin`, which the server moves. `@write_id` is each write's fresh id.
	const writesId = adapter !== "postgres";
	const tagOf = (row: string): string => (writesId ? `${row}write_id` : `CAST(${row}xmin AS text)`);
	const setsId = writesId ? ", write_id = @write_id" : "";
	const rowColumns = `path, content, mtime_ms, title, title_source, title_updated_at, byte_len${writesId ? ", write_id" : ""}`;
	const rowValues = `@path, '', @mtime, @title, @title_source, @title_updated_at, @len${writesId ? ", @write_id" : ""}`;
	// How PostgreSQL and SQLite grow an existing session row by the new row's `byte_len` and set its time.
	const growOnConflict = `ON CONFLICT (path) DO UPDATE SET byte_len = ${table}.byte_len + excluded.byte_len, mtime_ms = excluded.mtime_ms`;
	// Grow the session row by `@len` bytes, inserting it when missing: the first step of an append.
	const growRow = writesId
		? `INSERT INTO ${table} (path, content, mtime_ms, byte_len, write_id) VALUES (@path, '', @mtime, @len, @write_id) ` +
			(mysql
				? "ON DUPLICATE KEY UPDATE byte_len = byte_len + @len, mtime_ms = @mtime, write_id = @write_id"
				: `${growOnConflict}, write_id = excluded.write_id`)
		: `INSERT INTO ${table} (path, content, mtime_ms, byte_len) VALUES (@path, '', @mtime, @len) ` +
			(mysql ? "ON DUPLICATE KEY UPDATE byte_len = byte_len + @len, mtime_ms = @mtime" : growOnConflict);
	// Where the stored bytes of `@path` end, the end of its last part or else of the session row's own content, as
	// SQLite's statement that grows the row returns it before a part is written (see DialectQueries.storedEnd).
	const grownFrom =
		`coalesce((SELECT q.start_offset + ${byteLengthOf("q.content")} FROM ${parts} AS q WHERE q.path = @path ` +
		`ORDER BY q.start_offset DESC LIMIT 1), ${contentByteLength})`;
	const grownRow = {
		mysql: growRow,
		postgres: `${growRow} RETURNING byte_len`,
		sqlite: `${growRow} RETURNING byte_len, ${grownFrom} AS stored_end`,
	}[adapter];
	// Scalar subqueries rather than a CTE, so MySQL 5.7 runs this too.
	const tailStart = `(SELECT byte_len FROM ${table} WHERE path = @path) - @suffix`;
	// `readFrom` binds two windows: `@offset`, `@end`, `@take` and `@row_from` for a session without a title time,
	// from the caller's offset, and `@titled_*` for a titled one, the window its title slot needs. The session row's
	// title time picks one, in the statement that reads the bytes, by its byte length: a title time is one when it
	// holds a byte, as `rowTitle` takes it. (MySQL and MariaDB compare `' '` equal to `''` under the table's
	// collation, so a comparison with `''` would take a space for no title time.)
	const titleTimeBytes = {
		postgres: "octet_length(title_updated_at)",
		mysql: "length(title_updated_at)",
		sqlite: "length(cast(title_updated_at AS blob))",
	}[adapter];
	const untitledSession = `coalesce((SELECT ${titleTimeBytes} FROM ${table} WHERE path = @path), 0) = 0`;
	const windowBound = (name: string, cast: (expr: string) => string): string =>
		`CASE WHEN ${untitledSession} THEN ${cast(`@${name}`)} ELSE ${cast(`@titled_${name}`)} END`;
	// The parts of `r`'s session that start at or before where a chunked read
	// starts, or, when that is inside `r`'s own content, where that content ends
	// (its UTF-8 bytes, which the parts' starts count).
	const startPart =
		`FROM ${parts} AS p WHERE p.path = @path ` +
		`AND p.start_offset <= ${greatest}(${bigint("@offset")}, ${textBytesOf("r.content")})`;
	// MySQL: the last part of `r`'s session that starts before its size, the one a chunked read to the end fetches last.
	const tailPart = `FROM ${parts} AS t WHERE t.path = @path AND t.start_offset < r.byte_len ORDER BY t.start_offset DESC LIMIT 1`;
	// MySQL: the SHA-256 in hex of `offset` in decimal, ":" and `bytes`, which partDigest computes on the client.
	const partDigestOf = (offset: string, bytes: string): string => `SHA2(CONCAT(${offset}, ':', ${bytes}), 256)`;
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
	// PostgreSQL's append statement, with or without the id row rule, tagged or not, and reporting the revision it
	// left or not (see DialectQueries.pgAppend). Each text is built once: the client prepares a text once per
	// connection.
	const pgAppends = new Map<string, Statement>();
	const pgAppend = (idRows: boolean, tagged = false, reports = false): Statement => {
		const key = `${idRows}${tagged ? ":tagged" : ""}${reports ? ":reports" : ""}`;
		const built = pgAppends.get(key);
		if (built) return built;
		const len = bigint("@len");
		const expected = bigint("@expected");
		const start = `grown.byte_len - ${len}`;
		// The line's one slot: NULL for an empty line, which inserts no part.
		const slot = `(${bigint("@o0")}, CAST(@c0 AS text))`;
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
		const pgStale = "(SELECT NOT e.fresh FROM earlier AS e)";
		const pgUndecided =
			"(SELECT h.undecided FROM header AS h " +
			`UNION ALL SELECT true FROM grown WHERE grown.byte_len = ${len} AND ${len} > 0 AND NOT ${sidRead})`;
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
		// A tagged append: the size CTE locks the row and reads its `xmin` too, and the gate takes both from it (the
		// row as it is once the lock is held), in this one statement: no round trip more.
		const sizeStep = tagged
			? `WITH size AS MATERIALIZED (SELECT byte_len, CAST(xmin AS text) AS tag FROM ${table} WHERE path = @path ` +
				`AND ${expected} IS NOT NULL FOR UPDATE), `
			: `WITH size AS MATERIALIZED (SELECT byte_len FROM ${table} WHERE path = @path AND ${expected} IS NOT NULL ` +
				"FOR UPDATE), ";
		const gate = tagged
			? `WHERE EXISTS (SELECT 1 FROM size) AND (SELECT byte_len FROM size) = ${expected} ` +
				"AND (SELECT tag FROM size) = CAST(@tag AS text) "
			: `WHERE ${expected} IS NULL OR coalesce((SELECT byte_len FROM size), 0) = ${expected} `;
		const made = sql(
			sizeStep +
				`grown AS (INSERT INTO ${table} (path, content, mtime_ms, byte_len) ` +
				`SELECT CAST(@path AS text), '', ${bigint("@mtime")}, ${len} ` +
				gate +
				`${growOnConflict} RETURNING byte_len${idRows ? ", xmin AS row_xid" : ""}` +
				`${reports ? ", CAST(xmin AS text) AS left_tag" : ""}), ` +
				`v (o, c) AS (VALUES ${slot}), ` +
				`appended AS (INSERT INTO ${parts} (path, start_offset, content) ` +
				`SELECT CAST(@path AS text), ${start} + v.o, v.c FROM grown, v WHERE v.c IS NOT NULL), ` +
				(idRows ? idRule : "") +
				`locked AS (SELECT sha256 FROM ${blobs} WHERE sha256 = ANY (CAST(@hashes AS text[])) ` +
				"AND EXISTS (SELECT 1 FROM grown) ORDER BY sha256 FOR SHARE), " +
				// Counting `locked` takes all its locks before the first reference goes in.
				`referenced AS (INSERT INTO ${refs} (path, sha256) SELECT CAST(@path AS text), n.sha256 ` +
				"FROM unnest(CAST(@hashes AS text[])) AS n (sha256) WHERE EXISTS (SELECT 1 FROM grown) " +
				"AND (SELECT count(*) FROM locked) >= 0 ON CONFLICT (path, sha256) DO NOTHING) " +
				"SELECT (SELECT byte_len FROM size) AS size, (SELECT byte_len FROM grown) AS byte_len, " +
				"(SELECT array_agg(sha256) FROM locked) AS locked" +
				(tagged ? ", (SELECT tag FROM size) AS tag" : "") +
				(reports ? ", (SELECT left_tag FROM grown) AS left_tag" : "") +
				(idRows
					? `, ${pgStale} AS stale, ${pgUndecided} AS undecided, ` +
						`NOT (coalesce(${pgStale}, false) OR coalesce(${pgUndecided}, false)) AS decided`
					: ""),
		);
		pgAppends.set(key, made);
		return made;
	};
	// A part of a limited page whose stored bytes run past `@cut`: it comes back as its bytes before the cut.
	const pastCut = `start_offset + ${utf8Length} > ${bigint("@cut")}`;
	// The checks of one page of a chunked read, and of one piece of a part too long for a page (see
	// DialectQueries.readParts and readPartPiece): the part the read started at still has the row identity it read,
	// and, on SQLite, the last part the read fetched still holds what it fetched.
	const pageChecks =
		(partId
			? `AND EXISTS (SELECT 1 FROM ${parts} AS p WHERE p.path = @path ` +
				`AND p.start_offset = ${bigint("@anchor")} AND ${partId} = @anchor_id) `
			: "") +
		// PostgreSQL's `xmin` changes with every insert and update. A full write inserts every part up to its last
		// change and updates each kept part after it that it moves (see SqlSessionStorageBackend.#keptRun), so the
		// first part's identity is enough there: a read that starts in a kept part it did not move reads only bytes
		// both bodies hold. SQLite also finds the last part fetched unchanged, as a writer older than its rowid rule
		// reuses rowids, and so does SQLite for a part the rule has no room for (see DialectQueries.partRowids).
		(adapter === "sqlite"
			? `AND (@last < 0 OR EXISTS (SELECT 1 FROM ${parts} AS q WHERE q.path = @path AND q.start_offset = @last ` +
				"AND q.content = @last_content)) "
			: "");
	// One page of a chunked read (see DialectQueries.readParts): the parts from `@next` up to `@end`, with
	// `pageChecks`; then only those up to the last one whose bytes (`rowBytes`, what the page returns of the part),
	// path and start, with those of the parts before it, stay within `@most` (READ_PAGE_BYTES), each counted as the
	// UTF-8 bytes the client gets, whatever encoding the database stores text in. A running sum, so a page is a
	// prefix of the parts it spans, and the next page starts where it stopped; a part that alone passes `@most`
	// leaves the page empty, and the read takes it in pieces (DialectQueries.readPartPiece).
	const pageOfParts = (rowBytes: string): string =>
		`FROM (SELECT start_offset, content, path, ` +
		`sum(${rowBytes} + ${textBytesOf("path")} + ${ROW_INTEGER_BYTES}) ` +
		"OVER (ORDER BY start_offset ROWS UNBOUNDED PRECEDING) AS page_bytes " +
		`FROM ${parts} WHERE path = @path AND start_offset >= ${bigint("@next")} ` +
		`AND start_offset < ${bigint("@end")} ` +
		pageChecks +
		`) AS page WHERE page_bytes <= ${bigint("@most")} ORDER BY start_offset`;
	// The title columns of a chunked read's session row as the client gets them: a column's UTF-8 bytes
	// (`textBytesOf`) and the bytes themselves, which DialectQueries.readChunksTitle cuts pieces from.
	const textBytes = (column: string): string =>
		({
			postgres: `convert_to(${column}, 'UTF8')`,
			mysql: `cast(${column} AS binary)`,
			sqlite: `cast(${column} AS blob)`,
		})[adapter];
	const titleColumnsBytes =
		`coalesce(${textBytesOf("r.title")}, 0) + coalesce(${textBytesOf("r.title_source")}, 0) + ` +
		`coalesce(${textBytesOf("r.title_updated_at")}, 0)`;
	// What readChunksStart's answer holds beside the head and the title columns: its integers, MySQL's digest
	// and the two rows' paths.
	const chunksStartFixed = `${CHUNKS_START_FIXED_BYTES} + 2 * ${textBytesOf("r.path")}`;
	// readChunksStart returns the title columns only when they fit its bound beside the rest of its answer; else
	// `titles_out` is 1 and the read takes them with readChunksTitle.
	const titlesIn = `${chunksStartFixed} + ${titleColumnsBytes} <= ${bigint("@most")}`;
	const startTitle = (column: string): string => `CASE WHEN ${titlesIn} THEN r.${column} END AS ${column}`;
	// The session row's identity on PostgreSQL (`xmin`, which every update of the row changes): the later
	// statements of a chunked read that read the row find it unchanged since the first one.
	const sameRow = adapter === "postgres" ? " AND CAST(xmin AS text) = @row_id" : "";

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
			// The row's tag on MySQL, MariaDB and SQLite; no backfill (an older build's row keeps NULL, `w:-`).
			...(writesId
				? [
						{
							column: "write_id",
							ddl: `ALTER TABLE ${table} ADD COLUMN write_id ${mysql ? "VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL" : "TEXT"}`,
						},
					]
				: []),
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
		loadNamed: sql(
			`SELECT path, mtime_ms, byte_len FROM ${table} ` +
				`WHERE path${adapter === "postgres" ? ' COLLATE "C"' : ""} LIKE @pattern ESCAPE '!'`,
		),
		createPathIndex:
			adapter === "postgres" ? `CREATE INDEX IF NOT EXISTS ${name}_cpath ON ${table} (path COLLATE "C")` : undefined,
		createPartsPathIndex:
			adapter === "postgres" ? `CREATE INDEX IF NOT EXISTS ${name}_ppath ON ${parts} (path COLLATE "C")` : undefined,
		append:
			adapter === "postgres"
				? []
				: [
						sql(grownRow),
						sql(
							mysql
								? `INSERT INTO ${parts} (path, start_offset, content) ` +
										`SELECT path, byte_len - @len, @content FROM ${table} WHERE path = @path AND @len > 0`
								: `INSERT INTO ${parts} (rowid, path, start_offset, content) ` +
										`SELECT (SELECT ${nextRowid} FROM ${parts}), path, byte_len - @len, @content ` +
										`FROM ${table} WHERE path = @path AND @len > 0`,
						),
					],
		pgAppend: adapter === "postgres" ? pgAppend : undefined,
		lockSize: sql(`SELECT byte_len FROM ${table} WHERE path = @path${adapter === "sqlite" ? "" : " FOR UPDATE"}`),
		lockRevision: sql(
			`SELECT byte_len, ${tagOf("")} AS tag FROM ${table} WHERE path = @path${adapter === "sqlite" ? "" : " FOR UPDATE"}`,
		),
		storedRevision: sql(`SELECT byte_len, ${tagOf("")} AS tag FROM ${table} WHERE path = @path`),
		revisionsOf: count =>
			sql(`SELECT path, byte_len, ${tagOf("")} AS tag FROM ${table} WHERE path IN (${inList("p", count)})`),
		gateRevision: sql(
			`SELECT byte_len, ${tagOf("")} AS tag FROM ${table} WHERE path = @path` +
				(mysql ? " LOCK IN SHARE MODE" : adapter === "postgres" ? " FOR SHARE" : ""),
		),
		// PostgreSQL's `octet_length` of text counts the database encoding's bytes, which on LATIN1 are not UTF-8's.
		storedEnd: sql(
			`SELECT coalesce((SELECT start_offset + ${utf8Length} FROM ${parts} WHERE path = @path ` +
				`ORDER BY start_offset DESC LIMIT 1), (SELECT ${utf8Length} FROM ${table} WHERE path = @path), 0) ` +
				"AS stored_end",
		),
		upsertRow: sql(
			`INSERT INTO ${table} (${rowColumns}) VALUES (${rowValues}) ` +
				(mysql
					? "ON DUPLICATE KEY UPDATE content = '', mtime_ms = @mtime, title = @title, " +
						"title_source = @title_source, title_updated_at = @title_updated_at, byte_len = @len" +
						setsId
					: "ON CONFLICT (path) DO UPDATE SET content = excluded.content, mtime_ms = excluded.mtime_ms, " +
						"title = excluded.title, title_source = excluded.title_source, " +
						"title_updated_at = excluded.title_updated_at, byte_len = excluded.byte_len" +
						(writesId ? ", write_id = excluded.write_id" : "")),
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
			`UPDATE ${table} SET path = @dst, mtime_ms = @mtime${setsId} WHERE path = @src${mysql ? "" : " RETURNING path"}`,
		),
		renameParts: sql(`UPDATE ${parts}${mysql ? " FORCE INDEX (PRIMARY)" : ""} SET path = @dst WHERE path = @src`),
		exists: sql(`SELECT path FROM ${table} WHERE path = @path`),
		updateTitle: sql(
			`UPDATE ${table} SET title = @title, title_source = @title_source, title_updated_at = @title_updated_at, ` +
				`mtime_ms = @mtime${setsId} WHERE path = @path${mysql ? "" : " RETURNING path"}`,
		),
		// The title columns are the session row's; a part's row has none. The row's tag beside its size.
		readFull: sql(
			`SELECT 0 AS kind, 0 AS start_offset, content, ${TITLE_COLUMNS}, byte_len, path, ${tagOf("")} AS tag ` +
				`FROM ${table} WHERE path = @path ` +
				`UNION ALL SELECT 1, start_offset, content, NULL, NULL, NULL, NULL, path, NULL ` +
				`FROM ${parts} WHERE path = @path AND ${ownSession}`,
		),
		// The session row holds bytes [0, length(content)), its parts the rest.
		// A head part starts before `@prefix`; the tail starts in the last part
		// starting at or before `byte_len - @suffix` (every part when none
		// does, i.e. the tail reaches into the row's own content). The row's
		// `byte_len` comes along, so a row with none is refused. Every row says
		// the path it is stored under ({@link PathRow}), and a part is read only
		// beside its session row.
		readSlices: sql(
			`SELECT 0 AS kind, 0 AS start_offset, ` +
				`CASE WHEN @prefix > 0 THEN substr(${contentBytes}, 1, @prefix) ELSE ${emptyBytes} END AS head, ` +
				`CASE WHEN @suffix > 0 AND byte_len - @suffix < ${contentByteLength} ` +
				`THEN substr(${contentBytes}, ${position(`${greatest}(0, byte_len - @suffix) + 1`)}) ` +
				`ELSE ${emptyBytes} END AS tail, ` +
				`CASE WHEN @prefix > 0 THEN ${least}(${bigint("@prefix")}, ${contentByteLength}) ELSE 0 END AS head_want, ` +
				`CASE WHEN @suffix > 0 AND byte_len - @suffix < ${contentByteLength} ` +
				`THEN ${contentByteLength} - ${greatest}(0, byte_len - @suffix) ELSE 0 END AS tail_want, ` +
				`${TITLE_COLUMNS}, byte_len, path FROM ${table} WHERE path = @path ` +
				`UNION ALL SELECT 1, start_offset, substr(${contentBytes}, 1, ${position("@prefix - start_offset")}), NULL, ` +
				`${least}(${contentByteLength}, ${bigint("@prefix")} - start_offset), 0, ` +
				`NULL, NULL, NULL, NULL, path FROM ${parts} WHERE path = @path AND start_offset < @prefix ` +
				`AND ${ownSession} ` +
				`UNION ALL SELECT 2, start_offset, NULL, ` +
				`substr(${contentBytes}, ${position(`${greatest}(0, ${tailStart} - start_offset) + 1`)}), ` +
				`0, ${contentByteLength} - ${greatest}(0, ${tailStart} - start_offset), NULL, NULL, NULL, ` +
				`NULL, path FROM ${parts} WHERE @suffix > 0 AND path = @path AND ${ownSession} AND start_offset >= (` +
				`SELECT coalesce(max(start_offset), -1) FROM ${parts} WHERE path = @path AND start_offset <= ${tailStart})`,
		),
		// readSlices' head windows of `count` paths at once, bound as `@p0` to `@p<count - 1>`: each
		// session row's own head with its title, kind 0, and each part that starts before `@prefix`, kind 1.
		// Every row also says where in the batch it was asked for (`slot`, `n` for `@p<n>`), so a row the
		// client moved to another path, or added under one, does not pass for that file's. A part is read only
		// for a path whose session row the statement reads too: parts a delete left under a path with no session
		// row are no file's, so an answer that holds a part without its session row is a client's.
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
					`NULL, NULL, NULL, NULL, ${slot} FROM ${parts} WHERE path IN (${inList("p", count)}) ` +
					`AND start_offset < @prefix ` +
					`AND path IN (SELECT path FROM ${table} WHERE path IN (${inList("p", count)}))`,
			);
		},
		// The session row holds bytes [0, length(content)), its parts the rest. The
		// parts read are those that end after the window's offset and start before
		// its end, from the last one starting at or before the offset (every part
		// when none does, i.e. the window starts in the row's own content). Each
		// piece is at most the window's take from where the window enters it; its
		// row position is the 1-based `offset + 1`, clamped where the row cannot
		// reach. Each is the untitled or the titled window's, as the session row's
		// title time picks. An untitled window from a negative offset takes the
		// row's bytes where the database's own `substr` places position
		// `offset + 1` (SQLite and MySQL count it from the end, PostgreSQL keeps
		// the positions from 1 it reaches): the row's `want` there is the length
		// of that very substring, 0 where it is NULL (SQLite's `substr` of an
		// empty blob), and `content_len` says where its parts start.
		readFrom: sql(
			`SELECT 0 AS kind, 0 AS start_offset, byte_len, CASE WHEN coalesce(${titleTimeBytes}, 0) = 0 ` +
				`THEN CASE WHEN ${bigint("@offset")} < ${contentByteLength} ` +
				`THEN substr(${contentBytes}, ${position("@row_from")}, ${position("@take")}) ELSE ${emptyBytes} END ` +
				`ELSE CASE WHEN ${bigint("@titled_offset")} < ${contentByteLength} ` +
				`THEN substr(${contentBytes}, ${position("@titled_row_from")}, ${position("@titled_take")}) ` +
				`ELSE ${emptyBytes} END END AS bytes, ` +
				`CASE WHEN coalesce(${titleTimeBytes}, 0) = 0 ` +
				`THEN CASE WHEN ${bigint("@offset")} < 0 ` +
				`THEN coalesce(${byteLengthOf(`substr(${contentBytes}, ${position("@row_from")}, ${position("@take")})`)}, 0) ` +
				`WHEN ${bigint("@offset")} < ${contentByteLength} ` +
				`THEN ${least}(${bigint("@take")}, ${contentByteLength} - ${bigint("@offset")}) ELSE 0 END ` +
				`ELSE CASE WHEN ${bigint("@titled_offset")} < ${contentByteLength} ` +
				`THEN ${least}(${bigint("@titled_take")}, ${contentByteLength} - ${bigint("@titled_offset")}) ELSE 0 END END AS want, ` +
				`${contentByteLength} AS content_len, ${TITLE_COLUMNS}, path FROM ${table} WHERE path = @path ` +
				`UNION ALL SELECT 1, start_offset, NULL, ` +
				`substr(${contentBytes}, ${position(`${greatest}(0, ${windowBound("offset", bigint)} - start_offset) + 1`)}, ` +
				`${windowBound("take", position)}), ` +
				`${least}(${windowBound("take", bigint)}, ` +
				`${contentByteLength} - ${greatest}(0, ${windowBound("offset", bigint)} - start_offset)), ` +
				`NULL, NULL, NULL, NULL, path FROM ${parts} WHERE path = @path AND ${ownSession} ` +
				`AND start_offset < ${windowBound("end", bigint)} ` +
				`AND start_offset + ${contentByteLength} > ${windowBound("offset", bigint)} AND start_offset >= (` +
				`SELECT coalesce(max(start_offset), -1) FROM ${parts} WHERE path = @path ` +
				`AND start_offset <= ${windowBound("offset", bigint)})`,
		),
		// Only the row's own bytes from `@offset` on (`@row_from` is the 1-based
		// `@offset + 1`, clamped as in readFrom), so a read from inside the content
		// of a row an older version wrote never fetches what precedes it. The part
		// the read starts at is the last one starting at or before `@offset`, or,
		// when `@offset` is inside the row's own content, the one starting where
		// that content ends. Its answer stays within `@most` (READ_PAGE_BYTES),
		// each value counted as the UTF-8 bytes the client gets: the two rows'
		// paths and CHUNKS_START_FIXED_BYTES for their numbers, the part's and the
		// row's identity and MySQL's digest; the title columns when they fit
		// beside those (`titles_out` 0), else none of them (`titles_out` 1); and
		// the head, as much of it as is left.
		readChunksStart: sql(
			`SELECT byte_len, ${utf8Length} AS content_len, ${startTitle("title")}, ${startTitle("title_source")}, ` +
				`${startTitle("title_updated_at")}, CASE WHEN ${titlesIn} THEN 0 ELSE 1 END AS titles_out, ` +
				`CASE WHEN ${bigint("@offset")} < ${utf8Length} ` +
				`THEN substr(${contentBytes}, ${position("@row_from")}, ` +
				`${position(
					`${least}(${bigint("@take")}, ${greatest}(0, ${bigint("@most")} - (${chunksStartFixed} + ` +
						`CASE WHEN ${titlesIn} THEN ${titleColumnsBytes} ELSE 0 END)))`,
				)}) ` +
				`ELSE ${emptyBytes} END AS head, ` +
				`(SELECT coalesce(max(p.start_offset), -1) ${startPart}) AS first_part, ` +
				`${partId ? `(SELECT ${partId} ${startPart} ORDER BY p.start_offset DESC LIMIT 1)` : "NULL"} AS first_id` +
				(mysql
					? `, (SELECT t.start_offset ${tailPart}) AS tail_part, ` +
						`(SELECT ${partDigestOf("t.start_offset", "cast(t.content AS binary)")} ${tailPart}) AS tail_digest`
					: "") +
				`, ${adapter === "postgres" ? "CAST(r.xmin AS text)" : "NULL"} AS row_id` +
				// The row's tag, which the start record's revision names.
				`, ${tagOf("r.")} AS tag` +
				`, 0 AS kind, r.path FROM ${table} AS r WHERE r.path = @path` +
				// The session's first part, beside its row and only there (`ownSession`): an answer that leaves the
				// row out still holds a part of the file, which the read refuses rather than read as a file that is
				// not there; a file whose row a delete removed and whose parts are left reads as not there. No byte
				// of the part comes back, only its path.
				` UNION ALL SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL` +
				(mysql ? ", NULL, NULL" : "") +
				`, NULL, NULL, 1, q.path FROM ${parts} AS q WHERE q.path = @path AND ${ownSession} AND q.start_offset = ` +
				`(SELECT min(m.start_offset) FROM ${parts} AS m WHERE m.path = @path) ORDER BY kind`,
		),
		// The title columns readChunksStart had no room for, in pieces: each column's UTF-8 length and `@*_take`
		// of its UTF-8 bytes from the 1-based `@*_from`, and the row's path. On PostgreSQL only while the row is
		// still the version readChunksStart read (`@row_id`); on MySQL with the SHA-256 of the three columns, which
		// the read compares with what it assembled.
		readChunksTitle: sql(
			`SELECT ${textBytesOf("title")} AS title_len, ${textBytesOf("title_source")} AS source_len, ` +
				`${textBytesOf("title_updated_at")} AS time_len, ` +
				`substr(${textBytes("title")}, ${position("@title_from")}, ${position("@title_take")}) AS title_piece, ` +
				`substr(${textBytes("title_source")}, ${position("@source_from")}, ${position("@source_take")}) ` +
				"AS source_piece, " +
				`substr(${textBytes("title_updated_at")}, ${position("@time_from")}, ${position("@time_take")}) ` +
				"AS time_piece, " +
				(mysql
					? "SHA2(CONCAT(coalesce(length(title), -1), ':', coalesce(title, ''), ':', " +
						"coalesce(length(title_source), -1), ':', coalesce(title_source, ''), ':', " +
						"coalesce(length(title_updated_at), -1), ':', coalesce(title_updated_at, '')), 256) AS title_digest, "
					: "") +
				`path FROM ${table} WHERE path = @path${sameRow}`,
		),
		// The rest of the head of a chunked read whose first statement had no room for all of it: `@take` bytes of the
		// row's own content from `@row_from` (1-based), with that content's length and the row's path. On PostgreSQL
		// only while the row is still the version the first statement read (`@row_id`), and on PostgreSQL and SQLite
		// while the part the read started at, when it has one (`@anchor` at least 0), still has the row identity
		// `@anchor_id`, checked in the same statement.
		readChunksHead: sql(
			`SELECT ${utf8Length} AS content_len, ` +
				`substr(${contentBytes}, ${position("@row_from")}, ${position("@take")}) AS head, path ` +
				`FROM ${table} WHERE path = @path${sameRow}` +
				(partId
					? ` AND (${bigint("@anchor")} < 0 OR EXISTS (SELECT 1 FROM ${parts} AS p WHERE p.path = @path ` +
						`AND p.start_offset = ${bigint("@anchor")} AND ${partId} = @anchor_id))`
					: ""),
		),
		readParts: sql(`SELECT start_offset, content, path ${pageOfParts(utf8Length)}`),
		readPartsTo: sql(
			`SELECT start_offset, CASE WHEN ${pastCut} THEN NULL ELSE content END AS content, ` +
				`CASE WHEN ${pastCut} THEN substr(${contentBytes}, 1, ${position(`${bigint("@cut")} - start_offset`)}) ` +
				`END AS cut, path ` +
				pageOfParts(`CASE WHEN ${pastCut} THEN ${bigint("@cut")} - start_offset ELSE ${utf8Length} END`),
		),
		// One piece of a part a page had no room for: its UTF-8 length, `@take` of its bytes from the 1-based
		// `@row_from`, and its path, with the page's checks.
		readPartPiece: sql(
			`SELECT ${utf8Length} AS content_len, ` +
				`substr(${contentBytes}, ${position("@row_from")}, ${position("@take")}) AS piece, path ` +
				`FROM ${parts} WHERE path = @path AND start_offset = ${bigint("@start")} ${pageChecks}`,
		),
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
		keptParts:
			adapter === "postgres"
				? {
						// Each part's bytes are converted once: `OFFSET 0` keeps the subquery from being inlined into both uses.
						layout: sql(
							`SELECT f.byte_len, ${byteLengthOf("f.content")} AS content_len, b.start_offset, ` +
								"octet_length(b.bytes) AS len, encode(sha256(b.bytes), 'hex') AS digest, b.id " +
								`FROM ${table} AS f LEFT JOIN LATERAL (SELECT p.start_offset, ` +
								`convert_to(p.content, 'UTF8') AS bytes, ${partId} AS id FROM ${parts} AS p ` +
								"WHERE p.path = f.path OFFSET 0) AS b ON true WHERE f.path = @path ORDER BY b.start_offset",
						),
						check: sql(
							`SELECT p.start_offset, ${partId} AS id FROM ${parts} AS p WHERE p.path = @path ` +
								`AND p.start_offset >= ${bigint("@from")} ORDER BY p.start_offset FOR UPDATE`,
						),
						deleteBefore: sql(`DELETE FROM ${parts} WHERE path = @path AND start_offset < ${bigint("@from")}`),
						shift: sql(
							`UPDATE ${parts} SET start_offset = start_offset + ${bigint("@shift")} ` +
								`WHERE path = @path AND start_offset >= ${bigint("@from")}`,
						),
						shiftAside: sql(
							`UPDATE ${parts} SET start_offset = -1 - (start_offset + ${bigint("@shift")}) ` +
								`WHERE path = @path AND start_offset >= ${bigint("@from")}`,
						),
						shiftBack: sql(
							`UPDATE ${parts} SET start_offset = -1 - start_offset WHERE path = @path AND start_offset < 0`,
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
				(mysql ? "ON DUPLICATE KEY UPDATE sha256 = sha256" : "ON CONFLICT (sha256) DO NOTHING RETURNING sha256"),
		),
		selectBlobs: count =>
			sql(`SELECT sha256, content, byte_len FROM ${blobs} WHERE sha256 IN (${inList("h", count)})`),
		selectBlobSizes: count => sql(`SELECT sha256, byte_len FROM ${blobs} WHERE sha256 IN (${inList("h", count)})`),
		oldBlobs: count =>
			sql(
				`SELECT sha256 FROM ${blobs} WHERE sha256 IN (${inList("h", count)}) ` +
					`AND created_ms < ${databaseNowMs} - @grace`,
			),
		partLists: count =>
			sql(
				`SELECT sha256, content, byte_len FROM ${blobs} WHERE sha256 IN (${inList("h", count)}) ` +
					`AND byte_len <> ${blobByteLength}`,
			),
		blobDigests:
			adapter === "sqlite"
				? undefined
				: count =>
						sql(
							`SELECT sha256, ${mysql ? "SHA2(content, 256)" : "encode(sha256(content), 'hex')"} AS digest ` +
								`FROM ${blobs} WHERE sha256 IN (${inList("h", count)}) AND byte_len = ${blobByteLength}`,
						),
		repairBlob: sql(`UPDATE ${blobs} SET content = @content, byte_len = @len WHERE sha256 = @sha256`),
		deleteBlobs: count => sql(`${forcedDelete(blobs, `${name}_blobs`)} WHERE sha256 IN (${inList("h", count)})`),
		lockBlobs: (count, exclusive) =>
			sql(
				`SELECT sha256 FROM ${blobs} WHERE sha256 IN (${inList("h", count)}) ORDER BY sha256` +
					(adapter === "sqlite" ? "" : exclusive ? " FOR UPDATE" : mysql ? " LOCK IN SHARE MODE" : " FOR SHARE"),
			),
		sweepCandidates: sql(
			`SELECT b.sha256 AS sha256, b.byte_len AS byte_len FROM ${blobs} AS b ` +
				`WHERE b.created_ms < ${databaseNowMs} - @grace ` +
				`AND NOT EXISTS (SELECT 1 FROM ${refs} AS r WHERE r.sha256 = b.sha256)`,
		),
		// Not through `sql`, which reads `@name` as a bound value.
		maxPacket: mysql
			? {
					sql: "SELECT @@GLOBAL.max_allowed_packet AS max_packet, @@SESSION.max_allowed_packet AS session_packet",
					params: [],
				}
			: undefined,
		receipts: (() => {
			const receipts = relation(`${name}_reqs`);
			// The lock is per receipt table: its name as PostgreSQL resolves it, as a literal, goes before the id.
			const key = `'${relation(foldIdentifier(`${name}_reqs`)).replace(/'/g, "''")}:'`;
			return {
				name: `${name}_reqs`,
				create: mysql
					? `CREATE TABLE IF NOT EXISTS ${receipts} (request_id VARCHAR(32) CHARACTER SET ascii NOT NULL PRIMARY KEY, ` +
						`state VARCHAR(4) NOT NULL, result TEXT NULL${mysqlTable}`
					: `CREATE TABLE IF NOT EXISTS ${receipts} (request_id TEXT PRIMARY KEY, ` +
						"state TEXT NOT NULL CHECK (state IN ('done', 'void')), result TEXT)",
				lockText:
					adapter === "postgres"
						? (id: string) =>
								`SELECT pg_catalog.pg_advisory_xact_lock(${PG_RECEIPT_LOCK_CLASS}, ` +
								`pg_catalog.hashtext(pg_catalog.textcat(${key}, '${id}')))`
						: undefined,
				readText:
					adapter === "postgres"
						? (id: string) => `SELECT state, result FROM ${receipts} WHERE request_id = '${id}'`
						: undefined,
				read: sql(`SELECT state, result FROM ${receipts} WHERE request_id = @id`),
				reserve: mysql ? sql(`INSERT IGNORE INTO ${receipts} (request_id, state) VALUES (@id, 'done')`) : undefined,
				done: sql(
					mysql
						? `UPDATE ${receipts} SET result = @result WHERE request_id = @id`
						: `INSERT INTO ${receipts} (request_id, state, result) VALUES (@id, 'done', @result)`,
				),
				settleVoid: sql(
					mysql
						? `INSERT IGNORE INTO ${receipts} (request_id, state) VALUES (@id, 'void')`
						: adapter === "sqlite"
							? `INSERT OR IGNORE INTO ${receipts} (request_id, state) VALUES (@id, 'void')`
							: `INSERT INTO ${receipts} (request_id, state) VALUES (@id, 'void') ON CONFLICT (request_id) DO NOTHING`,
				),
				remove: (count: number) => sql(`DELETE FROM ${receipts} WHERE request_id IN (${inList("r", count)})`),
				removeText:
					adapter === "postgres" ? (ids: readonly string[]) => pgReceiptDeleteText(receipts, ids) : undefined,
			};
		})(),
		createRefsTable: mysql
			? `CREATE TABLE IF NOT EXISTS ${refs} (` +
				`path VARCHAR(512) NOT NULL, sha256 CHAR(64) NOT NULL, PRIMARY KEY (path, sha256), ` +
				`INDEX ${name}_rhash (sha256)` +
				mysqlTable
			: `CREATE TABLE IF NOT EXISTS ${refs} (path TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (path, sha256))`,
		createRefsIndex: mysql ? undefined : `CREATE INDEX IF NOT EXISTS ${name}_rhash ON ${refs} (sha256)`,
		insertRefs: count =>
			sql(
				`INSERT INTO ${refs} (path, sha256) VALUES ` +
					`${Array.from({ length: count }, (_unused, index) => `(@path, @h${index})`).join(", ")} ` +
					(mysql ? "ON DUPLICATE KEY UPDATE path = path" : "ON CONFLICT (path, sha256) DO NOTHING"),
			),
		refsOf: count => sql(`SELECT sha256, path FROM ${refs} WHERE path IN (${inList("p", count)})`),
		referenced: count => sql(`SELECT DISTINCT sha256 FROM ${refs} WHERE sha256 IN (${inList("h", count)})`),
		referenceRoots: sql(`SELECT DISTINCT r.sha256 AS sha256 FROM ${refs} AS r JOIN ${table} AS f ON f.path = r.path`),
		referencedOne: mysql ? sql(`SELECT sha256 FROM ${refs} WHERE sha256 = @h LIMIT 1 LOCK IN SHARE MODE`) : undefined,
		deleteRef: sql(`DELETE FROM ${refs} WHERE path = @path AND sha256 = @sha256`),
		danglingRefs: sql(
			`SELECT r.path AS path, r.sha256 AS sha256 FROM ${refs} AS r ` +
				`WHERE r.path <> '${REFS_COMPLETE_PATH}' AND substr(r.path, 1, ${BLOB_PARTS_PATH.length}) <> '${BLOB_PARTS_PATH}' ` +
				`AND NOT EXISTS (SELECT 1 FROM ${table} AS f WHERE f.path = r.path) ` +
				`AND EXISTS (SELECT 1 FROM ${blobs} AS b WHERE b.sha256 = r.sha256)`,
		),
		// The statement looks for the session row again: PostgreSQL's look sees every commit before it, and SQLite
		// runs one writer at a time. MySQL's sweep reads the rows itself and drops each reference by its key (see
		// #dropDanglingRefs).
		deleteDanglingRef: sql(
			`DELETE FROM ${refs} WHERE path = @path AND sha256 = @sha256 ` +
				`AND NOT EXISTS (SELECT 1 FROM ${table} AS f WHERE f.path = @path)`,
		),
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
									// lock reads and locks only that range (on MySQL and MariaDB its rows, those the prefix
									// compare leaves out too, and the gaps around them).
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
		privilegeProbes: mysql
			? [
					{
						table: `${name}_blobs`,
						privilege: "INSERT",
						probe: sql(
							`INSERT INTO ${blobs} (sha256, content, byte_len, mime_type, created_ms) ` +
								`SELECT sha256, content, byte_len, mime_type, created_ms FROM ${blobs} WHERE 1 = 0`,
						),
					},
					{
						table: `${name}_blobs`,
						privilege: "UPDATE",
						probe: sql(`UPDATE ${blobs} SET sha256 = sha256 WHERE 1 = 0`),
					},
					{ table: `${name}_blobs`, privilege: "DELETE", probe: sql(`DELETE FROM ${blobs} WHERE 1 = 0`) },
					{
						table: `${name}_refs`,
						privilege: "INSERT",
						probe: sql(`INSERT INTO ${refs} (path, sha256) SELECT path, sha256 FROM ${refs} WHERE 1 = 0`),
					},
					{ table: `${name}_refs`, privilege: "DELETE", probe: sql(`DELETE FROM ${refs} WHERE 1 = 0`) },
					{ table: `${name}_refs`, privilege: "UPDATE", probe: sql(`UPDATE ${refs} SET path = path WHERE 1 = 0`) },
				]
			: [],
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
			privilegeProbes: mysql
				? [
						{
							table: `${name}_ids`,
							privilege: "INSERT",
							probe: sql(
								`INSERT INTO ${ids} (path, session_id) SELECT path, session_id FROM ${ids} WHERE 1 = 0`,
							),
						},
						{
							table: `${name}_ids`,
							privilege: "UPDATE",
							probe: sql(`UPDATE ${ids} SET path = path WHERE 1 = 0`),
						},
						{ table: `${name}_ids`, privilege: "DELETE", probe: sql(`DELETE FROM ${ids} WHERE 1 = 0`) },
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
	// A claim's row also names the claim that wrote it (`@claim`); the PostgreSQL sweep's marker names none.
	const claimColumns = `${columns}, claim_token`;
	const claimValues = `${values}, @claim`;
	const claimTokenColumn = mysql
		? "claim_token VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL"
		: "claim_token TEXT";
	const sessions = (count: number): string => Array.from({ length: count }, (_, index) => `@sid${index}`).join(", ");
	// The lock is per lease table: its qualified name as PostgreSQL resolves it, as a literal, goes before the session
	// id, so two spellings of one table take one lock.
	const leaseKey = `'${resolvedLeases.replace(/'/g, "''")}:'`;
	const sessionLock = (fn: string): string =>
		`SELECT pg_catalog.${fn}(${PG_SESSION_LOCK_CLASS}, pg_catalog.hashtext(pg_catalog.textcat(${leaseKey}, @sid)))`;
	const lockRow = `SELECT holder, CASE WHEN ${stale("heartbeat_at")} THEN 1 ELSE 0 END AS stale FROM ${leases} WHERE session_id = @sid`;
	const heldRow = `SELECT holder FROM ${leases} WHERE session_id = @sid AND holder = @holder`;
	const foreignRow = `SELECT holder FROM ${leases} WHERE session_id = @sid AND holder <> @holder AND NOT ${stale("heartbeat_at")}`;
	const sharedLock = sessionLock("pg_advisory_xact_lock_shared");
	const heldFence = `${heldRow} FOR SHARE`;
	// The beat's statements, with the session ids and the holder either bound (`@sid0 …`, `@holder`) or written in
	// as literals (see `heartbeatText`). On PostgreSQL the first pass takes its rows `FOR UPDATE SKIP LOCKED`, as the
	// sweep takes its own, so one row another transaction holds cannot keep the beat from refreshing every other
	// lease of this store. The holder is checked again on the locked row, as the sweep checks its age again there.
	const heartbeatSkippingUpdate = (ids: string, token: string): string =>
		`UPDATE ${leases} SET heartbeat_at = ${now} WHERE session_id IN (SELECT session_id FROM ${leases} ` +
		`WHERE holder = ${token} AND session_id IN (${ids}) FOR UPDATE SKIP LOCKED) ` +
		`AND holder = ${token} RETURNING session_id`;
	// The rows the skip left behind that can no longer afford to wait for another beat: a row of this holder whose
	// heartbeat is at least `leaseSkipGraceMs` old (a row the first pass refreshed is not). This one waits for the
	// row lock, inside the bound the beat sets, and a wait is a statement in flight, so it leaves the transaction
	// nothing to be idle in. As `stale()` does, it carries an explicit future arm: without it a row dated past the
	// clock would read as fresher than the grace and be deferred for ever, where every other age test in the
	// protocol treats it as stale.
	const staleEnoughToWaitFor = `(heartbeat_at <= ${now} - ${leaseSkipGraceMs(expiryMs, heartbeatMs)} OR heartbeat_at > ${future})`;
	const heartbeatWaitingUpdate = (ids: string, token: string): string =>
		`UPDATE ${leases} SET heartbeat_at = ${now} WHERE holder = ${token} AND session_id IN (${ids}) ` +
		`AND ${staleEnoughToWaitFor}` +
		(mysql ? "" : " RETURNING session_id");
	const heldByRows = (ids: string, token: string): string =>
		`SELECT session_id FROM ${leases} WHERE holder = ${token} AND session_id IN (${ids})`;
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
				`${claimTokenColumn}, ` +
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
				`heartbeat_at BIGINT NOT NULL, ` +
				`${claimTokenColumn})`,
		addColumn: { column: "claim_token", ddl: `ALTER TABLE ${leases} ADD COLUMN ${claimTokenColumn}` },
		createIndex: mysql ? undefined : `CREATE INDEX IF NOT EXISTS ${leaseName}_holder ON ${leases} (holder)`,
		claim: sql(
			`INSERT INTO ${leases} (${claimColumns}) VALUES (${claimValues}) ` +
				"ON CONFLICT (session_id) DO UPDATE SET holder = excluded.holder, host = excluded.host, pid = excluded.pid, " +
				`acquired_at = CASE WHEN ${leases}.holder = excluded.holder THEN ${leases}.acquired_at ` +
				"ELSE excluded.acquired_at END, heartbeat_at = excluded.heartbeat_at, " +
				"claim_token = excluded.claim_token " +
				`WHERE ${stale(`${leases}.heartbeat_at`)} OR ${leases}.holder = excluded.holder RETURNING holder`,
		),
		insert: sql(`INSERT INTO ${leases} (${claimColumns}) VALUES (${claimValues})`),
		take: sql(
			`UPDATE ${leases} SET acquired_at = CASE WHEN holder = @holder THEN acquired_at ELSE ${now} END, ` +
				`holder = @holder, host = @host, pid = @pid, heartbeat_at = ${now}, claim_token = @claim ` +
				"WHERE session_id = @sid",
		),
		heartbeat: count =>
			sql(
				`UPDATE ${leases} SET heartbeat_at = ${now} WHERE holder = @holder AND session_id IN (${sessions(count)})` +
					(mysql ? "" : " RETURNING session_id"),
			),
		heartbeatSkipping: mysql ? undefined : count => sql(heartbeatSkippingUpdate(sessions(count), "@holder")),
		heartbeatWaiting: count => sql(heartbeatWaitingUpdate(sessions(count), "@holder")),
		heldBy: count => sql(heldByRows(sessions(count), "@holder")),
		release: sql(`DELETE FROM ${leases} WHERE session_id = @sid AND holder = @holder AND claim_token = @claim`),
		claimLock: mysql ? undefined : sql(`${sessionLock("pg_try_advisory_xact_lock")} AS locked`),
		fenceLock: mysql ? undefined : sql(sharedLock),
		held: sql(heldFence),
		foreign: sql(foreignRow),
		fenceText: mysql
			? undefined
			: (claimed, sid, holder) => {
					if (!CANONICAL_SESSION_ID_RE.test(sid) || !HOLDER_RE.test(holder)) return undefined;
					const literal = (template: string): string =>
						template.replaceAll("@sid", `'${sid}'`).replaceAll("@holder", `'${holder}'`);
					return claimed ? [literal(heldFence)] : [literal(sharedLock), literal(foreignRow)];
				},
		heartbeatText: mysql
			? undefined
			: (holder, sessionIds) => {
					if (!HOLDER_RE.test(holder) || sessionIds.length === 0) return undefined;
					if (!sessionIds.every(sid => LEASE_LITERAL_ID_RE.test(sid))) return undefined;
					const ids = sessionIds.map(sid => `'${sid}'`).join(", ");
					const token = `'${holder}'`;
					return [
						`SET LOCAL lock_timeout = ${LEASE_HEARTBEAT_TRANSACTION_BOUND_MS}`,
						heartbeatSkippingUpdate(ids, token),
						heldByRows(ids, token),
					];
				},
		heartbeatWaitingText: mysql
			? undefined
			: (holder, sessionIds, boundMs) => {
					if (!HOLDER_RE.test(holder) || sessionIds.length === 0) return undefined;
					if (!sessionIds.every(sid => LEASE_LITERAL_ID_RE.test(sid))) return undefined;
					if (!Number.isSafeInteger(boundMs) || boundMs < 1) return undefined;
					const ids = sessionIds.map(sid => `'${sid}'`).join(", ");
					return [`SET LOCAL lock_timeout = ${boundMs}`, heartbeatWaitingUpdate(ids, `'${holder}'`)];
				},
		// MySQL 8 and MariaDB refuse a NOWAIT locking read at once instead of waiting; the store retries it within its
		// bound. MySQL 8 spells the share lock FOR SHARE NOWAIT, MariaDB LOCK IN SHARE MODE NOWAIT.
		nowait: mysql
			? {
					mysql: {
						lock: sql(`${lockRow} FOR UPDATE NOWAIT`),
						held: sql(`${heldRow} FOR SHARE NOWAIT`),
						foreign: sql(`${foreignRow} FOR SHARE NOWAIT`),
						releaseLock: sql(`${heldRow} AND claim_token = @claim FOR UPDATE NOWAIT`),
					},
					mariadb: {
						lock: sql(`${lockRow} FOR UPDATE NOWAIT`),
						held: sql(`${heldRow} LOCK IN SHARE MODE NOWAIT`),
						foreign: sql(`${foreignRow} LOCK IN SHARE MODE NOWAIT`),
						releaseLock: sql(`${heldRow} AND claim_token = @claim FOR UPDATE NOWAIT`),
					},
				}
			: undefined,
		insertWithin: mysql
			? seconds =>
					sql(
						`SET STATEMENT innodb_lock_wait_timeout = ${Math.max(1, Math.ceil(seconds))} FOR ` +
							`INSERT INTO ${leases} (${claimColumns}) VALUES (${claimValues})`,
					)
			: undefined,
		probe: sql(
			`SELECT host, pid, CASE WHEN ${stale("heartbeat_at")} THEN 1 ELSE 0 END AS stale, holder, ` +
				`CASE WHEN ${swept} THEN 1 ELSE 0 END AS swept FROM ${leases} WHERE session_id = @sid`,
		),
		// Not through `sql` for the reads, which reads `@name` as a bound value.
		sessionBounds: mysql
			? {
					mysql: {
						read: {
							sql:
								"SELECT @@SESSION.max_execution_time AS run_limit, @@SESSION.lock_wait_timeout AS lock_wait, " +
								"@@SESSION.innodb_lock_wait_timeout AS row_wait",
							params: [],
						},
						set: sql(
							"SET SESSION max_execution_time = @runLimit, lock_wait_timeout = @lockWait, " +
								"innodb_lock_wait_timeout = @rowWait",
						),
						runLimit: ms => ms,
					},
					mariadb: {
						read: {
							sql:
								"SELECT @@SESSION.max_statement_time AS run_limit, @@SESSION.lock_wait_timeout AS lock_wait, " +
								"@@SESSION.innodb_lock_wait_timeout AS row_wait",
							params: [],
						},
						set: sql(
							"SET SESSION max_statement_time = @runLimit, lock_wait_timeout = @lockWait, " +
								"innodb_lock_wait_timeout = @rowWait",
						),
						runLimit: ms => ms / 1000,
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
 * A whole number a statement of the lease, blob or start-up machinery projects, read as `parseInt` reads it. The
 * reads of a session's bytes read every number by {@link rowCount} and {@link rowWhole}, which refuse what is no
 * whole number.
 */
function rowNumber(value: number | bigint | string): number {
	if (typeof value === "number") return value;
	if (typeof value === "bigint") return Number(value);
	return Number.parseInt(value, 10);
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
 * A byte column of a row, as the bytes the store reads: the driver chooses which view it answers a BLOB with, so a
 * `DataView` or a typed array of wider items can arrive here as itself. A `Uint8Array` (a `Buffer` is one) is its
 * own bytes already; any other view is read as the bytes of its own range, so a read answers the bytes the column
 * holds whatever kind the driver gave, where `new Uint8Array(view)` or a read of `length` would answer none or one
 * byte in four.
 *
 * A value that is no byte view at all holds the column's bytes nowhere the store can read them: a client that
 * answers a BLOB with an `ArrayBuffer`, with text, or with a number hands the store a column it cannot read, and
 * reading it as empty would answer a stored byte window as nothing and call that a successful read. It is refused
 * under {@link CLIENT_COLUMN_NOT_A_VIEW}.
 */
function rowBytes(value: unknown, column = "a byte column"): Uint8Array | null {
	if (value === null || value === undefined) return null;
	if (!ArrayBuffer.isView(value)) columnRefused(CLIENT_COLUMN_NOT_A_VIEW, column);
	return value instanceof Uint8Array ? value : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

/** The refusal of a column a statement reads as bytes that a client's row answers with something that is not a byte view. */
const CLIENT_COLUMN_NOT_A_VIEW = "a client's row holds no byte view in a column the statement reads as bytes";

/** The refusal of a column a statement reads as bytes that a client's row answers with none. */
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
 * The refusal of a row of a one-file read that answers another path than the one the statement read
 * ({@link PathRow}): a part a client moved in from another file, with the very offset and length this file's part
 * has, tiles the window as this file's would, and would hand a caller that file's bytes as this file's — or have an
 * append name this file's row with that file's session id. The refusal names both paths ({@link rowOfPath}).
 */
const CLIENT_ROW_PATH_FOREIGN = "a client's row answers another path than the one the statement read";

/**
 * The refusal of an answer that holds a part of a file without that file's session row: every read of a session row
 * with its parts selects a part only beside its session row, so such an answer is one the client dropped the session
 * row from. Read as given, the file would be left out of a head read, or read as not there, with its bytes still in
 * the store ({@link refuseOrphanParts}).
 */
const CLIENT_ROW_SESSION_MISSING = "a client's rows hold a part of a file without its session row";

/**
 * The refusal of a grown size a client answered that puts an append where the file's bytes do not end: the size the
 * append's own size check found before it, or the end of the bytes the store holds, says another offset. Placed there,
 * an append's part past its first would land over bytes the file already holds — every later read of the session refusing the
 * overlap — or past a gap, and an append's id row rule would read a prefix the file does not have.
 */
const CLIENT_SIZE_ELSEWHERE = "a client's size of a file puts an append where the file's bytes do not end";

/**
 * The refusal of a column a statement projects as `true` or `false` (or `NULL`, where the statement says when) that
 * a client's row answers with anything else, or leaves out: read as JavaScript reads it, a flag the client dropped
 * reads as false, and an append would skip the id row rule the flag asks for.
 */
const CLIENT_COLUMN_NOT_A_FLAG = "a client's row holds no true or false where the statement projects one";

/**
 * The refusal of a PostgreSQL append's answers about its id row rule that disagree: `decided` says the decision of
 * `stale` and `undecided` once more ({@link PgAppendRow.decided}).
 */
const CLIENT_FLAGS_DISAGREE = "a client's answers of an append's id row rule disagree";

/**
 * A flag column of a client's row, as the statement projects it: `true`, `false`, or `null` where `nullable`. A
 * column the row leaves out, or answers with any other value, is refused under {@link CLIENT_COLUMN_NOT_A_FLAG}.
 */
function rowFlag(row: object, key: string, column: string, nullable: boolean): boolean | null {
	const value: unknown = (row as Record<string, unknown>)[key];
	if (typeof value === "boolean") return value;
	if (value === null && nullable && key in row) return null;
	columnRefused(CLIENT_COLUMN_NOT_A_FLAG, column);
}

/**
 * Whether PostgreSQL's append statement left the id row rule to the store ({@link DialectQueries.pgAppend}): `stale`
 * or `undecided`, each checked as a flag, and `decided` the other way round, or the answer is refused under
 * {@link CLIENT_FLAGS_DISAGREE}.
 */
function pgIdRuleLeft(row: PgAppendRow): boolean {
	const left =
		rowFlag(row, "stale", "pgAppend.stale", true) === true ||
		rowFlag(row, "undecided", "pgAppend.undecided", true) === true;
	if (rowFlag(row, "decided", "pgAppend.decided", false) === left) {
		columnRefused(CLIENT_FLAGS_DISAGREE, "pgAppend.decided");
	}
	return left;
}

/** A row of a one-file read of `path`, refused under {@link CLIENT_ROW_PATH_FOREIGN} unless it answers `path`. */
function rowOfPath(value: unknown, path: string, column: string): void {
	if (value === path) return;
	const answered = typeof value === "string" ? JSON.stringify(value) : "no path";
	columnRefused(
		CLIENT_ROW_PATH_FOREIGN,
		column,
		`the statement read ${JSON.stringify(path)}, the row answers ${answered}`,
	);
}

/**
 * A read of `path` that found no session row: with no part either, the file is not there; with `parts` of them, the
 * answer is refused under {@link CLIENT_ROW_SESSION_MISSING}.
 */
function refuseOrphanParts(parts: number, path: string, column: string): void {
	if (parts > 0) columnRefused(CLIENT_ROW_SESSION_MISSING, column, `path ${JSON.stringify(path)}`);
}

/**
 * `what` of `column`, which names the statement that read it and the column within its row (`readFrom.bytes`,
 * `part.content`): the store's own refusal, so its message says which read of which column found nothing and
 * reaches a caller's printer and this repository's logs as the store's words. The client's answer is no outage
 * and no conflict, so nothing reads the refusal as one and runs the statement again. `detail`, when given, follows
 * in parentheses: what this repository knows of the refusal, such as the path the statement read.
 */
function columnRefused(what: string, column: string, detail?: string): never {
	const refusal = detail === undefined ? `${what}: ${column}` : `${what}: ${column} (${detail})`;
	throw new Error(`SqlSessionStorage: ${refusal}`);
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
 * statements selects only where it overlaps the window. Read as empty, the store would hand a caller a byte window
 * or a session head that is short or empty and call that a successful read, so the statement is refused under
 * {@link CLIENT_COLUMN_WITHOUT_BYTES} instead. A session row's own column is not read here: it is the statement's
 * `''` where the window misses the row's content, so a row without it is read as {@link EMPTY_BYTES}. A union's
 * own `NULL` placeholder in the branch a row kind does not read is never taken, and a column the reader uses to
 * mean "no bytes here" (a part's `cut`) is read by {@link rowBytes} itself.
 */
function requiredRowBytes(value: unknown, column: string): Uint8Array {
	return rowBytes(value, column) ?? columnRefused(CLIENT_COLUMN_WITHOUT_BYTES, column);
}

/**
 * The parts a parted blob's row lists, in order, as the tier reads the row back: `undefined` for a row that holds
 * its blob whole (its `byte_len` is its bytes' length), else each 64-hex-digit key its bytes hold.
 */
function listedParts(row: BlobRow): string[] | undefined {
	const content = Buffer.from(row.content.buffer, row.content.byteOffset, row.content.byteLength);
	if (rowNumber(row.byte_len) === content.byteLength) return undefined;
	return content.toString("latin1").match(/[0-9a-f]{64}/g) ?? [];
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
 * The title metadata a row's title columns hold: `undefined` when no title
 * update or titled full write set its time (`title_updated_at`), as on a row
 * from before the columns existed, which keeps the title slot it stores.
 */
function rowTitle(row: TitleColumns): SessionStorageReadTitle {
	if (!row.title_updated_at) return undefined;
	const source = row.title_source === "auto" || row.title_source === "user" ? row.title_source : undefined;
	return { title: row.title ?? undefined, source, updatedAt: row.title_updated_at };
}
function isDuplicateColumnError(error: unknown): boolean {
	const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
	return message.includes("duplicate column") || message.includes("already exists");
}
/** SQLite's refusal of a ROLLBACK after an error that already rolled the transaction back. */
function isNoActiveTransactionError(error: unknown): boolean {
	const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
	return message.includes("no transaction is active");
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

/**
 * A write to a MySQL or MariaDB store whose statement the server's `max_allowed_packet` cannot hold, refused before
 * anything is sent: an append of one line (one statement carries it), or a batch's or a full write's largest part.
 * The server refuses a larger packet with error 1153 (`ER_NET_PACKET_TOO_LARGE`) and ends the connection, which Bun's
 * client gives as that error or as a closed connection (`ERR_MYSQL_CONNECTION_CLOSED`, with no server error number,
 * on MySQL 8.4 and MariaDB 11.8), an outage, so the write would go again on every write another session lands and
 * never land. Every write is checked, a resend too, and a write the last value read refuses reads the value again
 * first, so a write the operator's raise lets through is sent (see `SqlSessionStorageBackend.#refuseOversizedStatement`).
 * This error is neither a refusal nor an outage: the session keeps the entries in memory alone, reports the failure
 * once, and only its own next write, or its close, tries them again. Nothing else holds them, so a process that exits
 * before one of those writes lands loses them; the message says so, and the session's close rejects with an
 * error that holds this one and its words.
 */
export class SessionWriteTooLargeError extends Error {
	readonly path: string;
	/** The content the statement carries. */
	readonly bytes: number;
	/** The server's `max_allowed_packet`. */
	readonly maxAllowedPacket: number;

	constructor(path: string, bytes: number, maxAllowedPacket: number) {
		super(
			`Session write to ${path} was not saved: it needs a statement of ${bytes} bytes of content, which the server's max_allowed_packet of ${maxAllowedPacket} bytes cannot hold with the ${MYSQL_STATEMENT_HEADROOM} bytes the statement takes beside it, so nothing was sent. The session keeps the entries in memory and tries them again on its next write; they are lost if the process exits first. Raise max_allowed_packet on the server.`,
		);
		this.name = "SessionWriteTooLargeError";
		this.path = path;
		this.bytes = bytes;
		this.maxAllowedPacket = maxAllowedPacket;
	}
}

/**
 * Whether a MySQL write's `error`, as Bun's client gives it, leaves the server's `max_allowed_packet` as the store
 * last read it in doubt: a packet the connection refused as too large (1153, `ER_NET_PACKET_TOO_LARGE`), or a closed
 * connection, after which the pool dials a new one that takes the server's present value.
 */
function packetLimitInDoubt(error: unknown): boolean {
	return (error as { code?: unknown } | undefined)?.code === "ERR_MYSQL_CONNECTION_CLOSED" || isPacketTooLarge(error);
}

/** Whether `error`, as Bun's client gives it, is MySQL's packet too large (1153, `ER_NET_PACKET_TOO_LARGE`). */
function isPacketTooLarge(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const { code, errno } = error as { code?: unknown; errno?: unknown };
	return code === "ERR_MYSQL_SERVER_ERROR" && errno === 1153;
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
	return new Bun.CryptoHasher("sha256").update(`${offset}:`).update(bytes).digest();
}

/**
 * From one pass over `chunks`: the SHA-256 in hex of the bytes in each of
 * `ranges` (in order, none overlapping; a range the bytes do not reach to its
 * end gets none), and of all the bytes (`whole`). What a streamed full write
 * compares with the stored parts' digests (see `SqlSessionStorageBackend.#keptRun`).
 */
async function rangeDigests(
	chunks: AsyncIterable<Uint8Array>,
	ranges: readonly ByteRange[],
): Promise<{ digests: string[]; whole: string }> {
	const digests: string[] = [];
	const whole = new Bun.CryptoHasher("sha256");
	let hasher = new Bun.CryptoHasher("sha256");
	let position = 0;
	for await (const chunk of chunks) {
		whole.update(chunk);
		const end = position + chunk.byteLength;
		// The bytes of each range this chunk reaches, and the digest of each range it ends.
		for (let range = ranges[digests.length]; range; range = ranges[digests.length]) {
			const from = Math.max(range.start, position);
			const to = Math.min(range.start + range.bytes, end);
			if (from < to) hasher.update(chunk.subarray(from - position, to - position));
			if (range.start + range.bytes > end) break;
			digests.push(hasher.digest("hex"));
			hasher = new Bun.CryptoHasher("sha256");
		}
		position = end;
	}
	return { digests, whole: whole.digest("hex") };
}

/** `chunks`, each added to `hasher` as it goes by. */
async function* hashedChunks(chunks: AsyncIterable<Uint8Array>, hasher: Bun.CryptoHasher): AsyncGenerator<Uint8Array> {
	for await (const chunk of chunks) {
		hasher.update(chunk);
		yield chunk;
	}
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
 * Most bytes of the head `DialectQueries.readChunksStart` returns for `path` with `row`'s title columns: what
 * {@link READ_PAGE_BYTES} leaves beside the rest of its answer, the two rows' paths, the title columns' UTF-8 bytes
 * and {@link CHUNKS_START_FIXED_BYTES}, as the statement counts them.
 */
function chunksStartRoom(path: string, row: TitleColumns & Pick<ChunksStartRow, "titles_out">): number {
	const textBytes = (value: unknown): number =>
		value === null || value === undefined
			? 0
			: value instanceof Uint8Array
				? value.byteLength
				: Buffer.byteLength(String(value));
	// Title columns that did not fit came back null, and the statement counted none of their bytes.
	const titles = titlesLeftOut(row)
		? 0
		: textBytes(row.title) + textBytes(row.title_source) + textBytes(row.title_updated_at);
	return Math.max(0, READ_PAGE_BYTES - (CHUNKS_START_FIXED_BYTES + 2 * Buffer.byteLength(path) + titles));
}

/**
 * Whether `DialectQueries.readChunksStart` left the title columns out (`titles_out` 1): 0 or 1, or none from a
 * client that answers without the column, and any other value is refused.
 */
function titlesLeftOut(row: Pick<ChunksStartRow, "titles_out">): boolean {
	if (row.titles_out === null || row.titles_out === undefined) return false;
	const out = rowInteger(row.titles_out, "readChunksStart.titles_out", CLIENT_COLUMN_NOT_A_NUMBER, 0);
	if (out > 1) columnRefused(CLIENT_COLUMN_NOT_A_NUMBER, "readChunksStart.titles_out");
	return out === 1;
}

/** One part of an append's line: its text, and that text's UTF-8 bytes. */
interface AppendPart {
	readonly content: string;
	readonly bytes: number;
}

/**
 * The parts an append on MySQL, MariaDB or SQLite stores for `line` (`bytes` of UTF-8), in order, each at most
 * {@link PART_BYTES}: the line itself when it fits one, else its bytes cut at character boundaries. An empty line is
 * one empty part, which the append's first part statement inserts nothing for.
 */
function appendParts(line: string, bytes: number): [AppendPart, ...AppendPart[]] {
	if (bytes <= PART_BYTES) return [{ content: line, bytes }];
	const encoded = Buffer.from(line, "utf8");
	const end = utf8PartEnd(encoded, 0, PART_BYTES);
	const parts: [AppendPart, ...AppendPart[]] = [{ content: encoded.toString("utf8", 0, end), bytes: end }];
	for (let start = end; start < encoded.byteLength;) {
		const next = utf8PartEnd(encoded, start, PART_BYTES);
		parts.push({ content: encoded.toString("utf8", start, next), bytes: next - start });
		start = next;
	}
	return parts;
}

/**
 * How a store waits for its queued writes under a claim: the writes queued on `paths`, and every write queued on a
 * key `fenced` says the claim's lease fences, until a scan finds none queued. `quiet` runs in the turn of that scan,
 * so the caller can give the claim up before any later write is queued against it.
 */
type ClaimSettle = (paths: readonly string[], fenced?: (file: string) => boolean, quiet?: () => void) => Promise<void>;

/**
 * How long the store's open (its start-up statements: the DDL and migration of {@link SqlSessionStorage.create}, or
 * the first use's of {@link SqlSessionStorage.createOnFirstUse}) runs before it says, once, which statement it waits
 * on. Nothing bounds the open itself: a caller that must stop waiting passes an abort signal (see
 * {@link SqlSessionOpenWaitAbortedError}).
 */
export const SQL_OPEN_NOTICE_MS = 30_000;

/** The line {@link SQL_OPEN_NOTICE_MS} logs, once per open. */
export const SQL_OPEN_NOTICE_MESSAGE = "SqlSessionStorage open still waiting";

/**
 * A caller that passed an abort signal stopped waiting for the store's open, which is still running: the open goes
 * on, and a later use gets its result. `waiter` names the wait that ended; `cause` is the signal's reason.
 */
export class SqlSessionOpenWaitAbortedError extends Error {
	override readonly name = "SqlSessionOpenWaitAbortedError";
	readonly waiter: string;

	constructor(waiter: string, reason: unknown) {
		const why = reason instanceof Error ? reason.message : String(reason ?? "aborted");
		super(
			`SqlSessionStorage: a ${waiter} stopped waiting for the session database to open (${why}); the open goes on, and a later use gets its result`,
			{ cause: reason },
		);
		this.waiter = waiter;
	}
}

/**
 * `answer`, unless `signal` fires while the store's open `opening` is still pending: then a rejection with
 * {@link SqlSessionOpenWaitAbortedError} for `waiter`. Only this caller's wait ends: `answer` and the open run on.
 */
function untilAnswerOrOpenAbort<T>(
	answer: Promise<T>,
	opening: Promise<void> | undefined,
	signal: AbortSignal | undefined,
	waiter: string,
): Promise<T> {
	if (!signal || !opening) return answer;
	const aborted = Promise.withResolvers<never>();
	let open = true;
	const onAbort = () => {
		if (open) aborted.reject(new SqlSessionOpenWaitAbortedError(waiter, signal.reason));
	};
	const settled = () => {
		open = false;
		signal.removeEventListener("abort", onAbort);
	};
	opening.then(settled, settled);
	if (signal.aborted) onAbort();
	else signal.addEventListener("abort", onAbort, { once: true });
	return Promise.race([answer, aborted.promise]);
}

/** `client` with every statement it, its transactions and its reserved connections send told to `sent` first. */
function observeStatements(client: SqlSessionStorageClient, sent: (sql: string) => void): SqlSessionStorageClient {
	const watch =
		(executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction["unsafe"] =>
		(query, values) => {
			sent(query);
			return executor.unsafe(query, values);
		};
	const observed: SqlSessionStorageClient = {
		options: client.options,
		unsafe: watch(client),
		transaction: callback => client.transaction(transaction => callback({ unsafe: watch(transaction) })),
	};
	const reserve = client.reserve?.bind(client);
	if (reserve) {
		observed.reserve = async () => {
			const connection = await reserve();
			return {
				unsafe: watch(connection),
				release: () => connection.release(),
				close: () => connection.close(),
			};
		};
	}
	const end = client.end?.bind(client);
	if (end) observed.end = () => end();
	return observed;
}

/**
 * SQL-backed implementation of {@link SessionStorage} using `bun:sql`. Each
 * session JSONL file is a row of the session table keyed by `path`, holding
 * its metadata (`byte_len`, `mtime_ms`, title fields), plus rows of
 * `<table>_parts` keyed by (`path`, `start_offset`): an append inserts its
 * line as one part on PostgreSQL, elsewhere as parts of at most 1 MiB,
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
 * once at start-up. A read takes the session row's title columns in the
 * statement that reads its bytes.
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
	/** {@link SessionStorage.boundLeaseWait}, set as {@link claimSession} is. */
	readonly boundLeaseWait: SessionStorage["boundLeaseWait"];
	readonly retargetWriterClaim: SessionStorage["retargetWriterClaim"];
	/** {@link SessionStorage.releaseHeldClaims}, set as {@link claimSession} is: within the release's bound. */
	readonly releaseHeldClaims: SessionStorage["releaseHeldClaims"];

	/** @internal For tests: how many requests the backend still keeps a record of (CHAIN9 section 4b). */
	_trackedRequests(): number {
		return this.#backend.trackedRequests();
	}

	/** @internal For tests: how many released receipt ids wait for the next journal write's delete (CHAIN9 section 4b). */
	_queuedReceiptDeletes(): number {
		return this.#backend.queuedReceiptDeletes();
	}

	private constructor(backend: SqlSessionStorageBackend) {
		super(backend);
		this.#backend = backend;
		// Claims and blob statements run outside the indexed queue, so they wait for a deferred open there.
		backend.awaitOpen(() => this.pendingOpen());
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
		// A writer slot is reserved before the asynchronous lease claim and released after its claim.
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
		this.boundLeaseWait = (file, until) => backend.boundLeaseWait(file, until);
		this.retargetWriterClaim = (sessionId, file) => {
			const slot = writers.get(sessionId);
			if (slot && slot.count > 0) slot.path = file;
		};
		// The release bounds its own wait and says each lease it stopped waiting for (see releaseHeld).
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
	 * open is that use's error, as `describeFailure` words it.
	 */
	static createOnFirstUse(
		options: SqlSessionStorageOptions,
		describeFailure: (err: unknown) => Error,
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
	get blobTier(): SqlBlobTier {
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
	 * {@link IndexedSessionStorage.queueKey}: the key the server compares a path by (MySQL's and MariaDB's
	 * PAD SPACE ignores trailing spaces, see `SqlSessionStorageBackend.pathKey`), so two spellings of one
	 * row queue in one order and a drain of either waits for the writes of both.
	 */
	protected override queueKey(path: string): string {
		return this.#backend.pathKey(path);
	}

	/**
	 * {@link IndexedSessionStorage.drain} (the writes queued on `path`, or on
	 * every path where it names none), then, without `path`, the blob writes
	 * queued so far, then the claim releases in flight, so a closed session's
	 * lease is gone: those of the lease that fenced `path` where it names one.
	 * The writes such a release waits for commit under its lease (a subagent
	 * transcript under the session's artifacts directory, too), and the drain
	 * waits for them with no bound, as for its own path's, also while the
	 * release still waits for an earlier one of its session; the rest of the
	 * releases is bounded (see `drainSettled`). With `path`, no blob write:
	 * each write of `path` landed the blobs its content names before it
	 * committed, and another session's queued image, which more sessions
	 * writing images can keep in flight, is not waited for. A write queued on
	 * `path` while the releases ran is drained too, until none is queued or
	 * running once they settled, and one that already failed by then (a
	 * synchronous write, whose failure only a drain reports) is reported: the
	 * drain never returns success past it. Where this store claimed the
	 * path's session again after the drain began, a write queued since is
	 * that claim's, and the drain does not wait for it; a write under a claim
	 * held since before is waited for. The first failure is the one
	 * reported. A drain of one path waits for no other session's write or
	 * lease. Each wait says so while it lasts (see {@link waitSaying}).
	 */
	override async drain(path?: string): Promise<void> {
		// Read before anything awaits: a claim taken after this is one the drain began before (see claimedSince).
		const claimsBefore = this.#backend.claimsTaken;
		let failure: { error: unknown } | undefined;
		// One wait for the releases, from the first time this drain waits for them past their fenced writes, however
		// often a write queued meanwhile sends the drain round again: a session that writes on while its release
		// stalls never holds the drain past the release bound.
		let releasesUntil: number | undefined;
		const said = new Set<string>();
		do {
			try {
				await super.drain(path);
				// A blob this land tries and still cannot land is warned about; one its pass did not try (see SqlBlobTier)
				// gets no warning line of its own, since its failure names the blob whose write ended the pass. Either
				// stays queued, and the drain does not reject for it. The land is one pass over the blobs queued so far,
				// any session's: blobs land in the order they were queued.
				if (path === undefined && this.#backend.blobs.queued > 0) {
					let land: Promise<void> | undefined = this.#backend.blobs.land().catch(() => undefined);
					await this.waitSaying({ path }, "the blob writes queued so far, any session's", () => {
						const pass = land;
						land = undefined;
						return pass ? [pass] : [];
					});
				}
			} catch (err) {
				failure ??= { error: err };
			}
			if (this.#backend.owesRelease(path)) {
				let fenced: Promise<void> | undefined = this.#backend.fencedWritesSettled(path);
				await this.waitSaying({ path }, "the writes a lease being released fences", () => {
					const pass = fenced;
					fenced = undefined;
					return pass ? [pass] : [];
				});
				releasesUntil ??= performance.now() + LEASE_RELEASE_BOUND_MS + LEASE_RELEASE_GRACE_MS;
				let settling: Promise<void> | undefined = this.#backend.drainSettled(path, releasesUntil, said);
				await this.waitSaying(
					{ path },
					path === undefined ? "every lease release of the store" : "the lease release that covers this path",
					() => {
						const pass = settling;
						settling = undefined;
						return pass ? [pass] : [];
					},
				);
			}
		} while (
			this.#backend.fencesWrites(path, this._pathsWithQueuedWrites()) ||
			((path === undefined || !this.#backend.claimedSince(path, claimsBefore)) &&
				(this.hasQueued(path) || (failure === undefined && this.hasUnreportedFailure(path))))
		);
		if (failure) throw failure.error;
	}

	/** Also the claim releases of `files` in flight, so that a closed session's lease is gone. */
	protected override _openWork(files: readonly string[]): Promise<void>[] {
		return [...super._openWork(files), ...files.flatMap(file => this.#backend.releasesCovering(file))];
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
 * such write tries it again. Each land is one pass over the queued blobs,
 * one write after another, so a burst of images holds one connection at a
 * time; a blob that fails does not stop the others, but an error whose
 * repairs are spent ({@link SqlSessionStorageBackend.repairsSpent}) fails
 * its blob at once and ends the pass: each queued blob the pass did not try
 * fails with that error as its cause and stays queued.
 *
 * So on PostgreSQL connections no transaction can repair, each land makes at
 * most r = {@link PG_REPAIR_RETRIES} + 1 attempts and closes as many
 * connections. A transcript write that names n newly stored images meets at
 * most n + 1 lands (each image's own, which {@link store} starts, and the
 * write's), so it closes at most r(n + 1); one whose transaction then finds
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
export class SqlBlobTier implements SessionBlobTier {
	readonly #backend: SqlSessionStorageBackend;
	/** Hashes the table holds, each with its MIME type when known: written by this store, or found there. */
	readonly #landed = new Map<string, string | undefined>();
	readonly #queued = new Map<string, { data: Buffer; mimeType: string | undefined }>();
	/** The last error of each queued blob whose write failed. */
	readonly #failed = new Map<string, Error>();
	#tail: Promise<void> = Promise.resolve();

	constructor(backend: SqlSessionStorageBackend) {
		this.#backend = backend;
	}

	/** How many blobs wait to land: queued, or failed and queued again. */
	get queued(): number {
		return this.#queued.size;
	}

	store(hash: string, data: Buffer, mimeType: string | undefined): void {
		if (this.#landed.has(hash) || this.#queued.has(hash)) return;
		// A type's parameters can hold a file's name, which no mask has read.
		this.#queued.set(hash, { data, mimeType: mimeType?.split(";", 1)[0] });
		// Start now, ahead of the transcript write that names it; that write tries a failure again.
		this.land([hash]).catch(() => undefined);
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
	 * `hashes`), behind the ones queued before them. Rejects when one of
	 * `hashes` did not land in its tries, and also for one the pass did not
	 * try: a blob queued before it whose write's repairs are spent ends the
	 * pass, and the rejection has that write's error as its cause (see
	 * {@link SqlBlobTier}, which states the rule). Either way it stays
	 * queued. Another blob's failure rejects it in no other way.
	 */
	async land(hashes?: Iterable<string>): Promise<void> {
		const wanted =
			hashes === undefined ? [...this.#queued.keys()] : [...hashes].filter(hash => this.#queued.has(hash));
		if (wanted.length === 0) return;
		const landing = this.#tail.then(() => this.#landQueued());
		this.#tail = landing;
		await landing;
		for (const hash of wanted) {
			if (!this.#queued.has(hash)) continue;
			throw this.#failed.get(hash) ?? new Error(`SqlSessionStorage: session image ${hash} is still queued`);
		}
	}

	/**
	 * Queue again, from this machine's blob store, each of `hashes` whose row a
	 * delete took after it landed. Answers the hashes it queued; one this
	 * machine no longer holds is not among them.
	 */
	async reland(hashes: readonly string[]): Promise<string[]> {
		const queued: string[] = [];
		for (const hash of hashes) {
			const mimeType = this.#landed.get(hash);
			this.#landed.delete(hash);
			const data = await localBlob(hash);
			if (!data) continue;
			this.store(hash, data, mimeType);
			queued.push(hash);
		}
		return queued;
	}

	/** One land's pass over the queued blobs, in the order they were queued (see {@link SqlBlobTier}). */
	async #landQueued(): Promise<void> {
		const failure = (hash: string, reason: string, cause: Error) =>
			new Error(
				`SqlSessionStorage: session image ${hash} did not reach ${this.#backend.table}_blobs, ` +
					`so no transcript naming it is written yet: ${reason}`,
				{ cause },
			);
		const queued = [...this.#queued];
		// The blob whose write's repairs are spent, with that write's error: the pass tries no blob after it.
		let spent: { hash: string; error: Error } | undefined;
		for (const [hash, blob] of queued) {
			if (this.#queued.get(hash) !== blob) continue;
			if (spent !== undefined) {
				const reason =
					`it was not tried after session image ${spent.hash} ` +
					`met only PostgreSQL connections no transaction can repair: ${spent.error.message}`;
				this.#failed.set(hash, failure(hash, reason, spent.error));
				continue;
			}
			try {
				await this.#landOne(hash, blob.data, blob.mimeType);
				this.#failed.delete(hash);
			} catch (err) {
				const error = toError(err);
				this.#failed.set(hash, failure(hash, error.message, error));
				if (this.#backend.repairsSpent(err)) spent = { hash, error };
			}
		}
	}

	/**
	 * Write one blob, in at most {@link BLOB_WRITE_ATTEMPTS} tries. Throws the
	 * last try's error as the runner threw it, so {@link #landQueued} can ask
	 * {@link SqlSessionStorageBackend.repairsSpent} about it.
	 */
	async #landOne(hash: string, data: Buffer, mimeType: string | undefined): Promise<void> {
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
			try {
				const limit = await this.#backend.maxBlobBytes();
				const added = await this.#backend.insertBlob(hash, data, mimeType, limit);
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
				logger.warn("Storing a session blob in the session database failed; the next write naming it tries again", {
					hash,
					bytes: data.byteLength,
					attempts: attempt,
					error: toError(err).message,
				});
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

	/** `at` is required here: the table inserts a reference only under the revision gate (CHAIN9 section 9a). */
	async reference(sessionPath: string, hashes: readonly string[], at: JournalRevision | undefined): Promise<boolean> {
		if (at === undefined) {
			throw new Error(
				`SqlBlobTier: no revision of ${sessionPath} to reference its blobs at; read the transcript with its revision`,
			);
		}
		await this.land(hashes);
		return this.#backend.addReferences(sessionPath, hashes, at);
	}

	referencesComplete(): Promise<boolean> {
		return this.#backend.referencesComplete();
	}

	markReferencesComplete(): Promise<void> {
		return this.#backend.markReferencesComplete();
	}

	backfillReferences(sessionPath: string, hashes: readonly string[], at: JournalRevision): Promise<boolean> {
		return this.#backend.backfillReferences(sessionPath, hashes, at);
	}

	referenced(hashes: readonly string[]): Promise<Set<string>> {
		return this.#backend.referencedBlobs(hashes);
	}

	referenceRoots(): Promise<Set<string>> {
		return this.#backend.referencedBlobRoots();
	}

	sweep(referenced: ReadonlySet<string>, graceMs: number, apply: boolean): Promise<SessionBlobSweep> {
		return this.#backend.sweepBlobs(referenced, graceMs, apply);
	}

	blobParts(hashes: readonly string[]): Promise<Map<string, string[]>> {
		return this.#backend.blobParts(hashes);
	}
}

/** The SHA-256 of `data`, in hex: the key of its blob row. */
function blobSha256(data: Uint8Array): string {
	return new Bun.SHA256().update(data).digest("hex");
}

/** This machine's copy of the blob `hash`, when its local blob store holds bytes that hash to it. */
export async function localBlob(hash: string): Promise<Buffer | null> {
	try {
		const data = await fs.promises.readFile(path.join(getBlobsDir(), hash));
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

/** The blob hashes `text` (a transcript, or one line of it) names. */
function namedBlobHashes(text: string): Set<string> {
	const hashes = new Set<string>();
	if (!text.includes(BLOB_PREFIX)) return hashes;
	for (const match of text.matchAll(BLOB_REF_IN_TEXT)) hashes.add(match[1] ?? "");
	return hashes;
}

/** Characters a blob reference spans in text: {@link BLOB_PREFIX} and its 64 hex digits. */
const BLOB_REF_CHARS = BLOB_PREFIX.length + 64;

/**
 * The blob hashes a text that arrives in pieces names, as {@link namedBlobHashes} finds them in the whole text: a
 * reference that straddles two pieces too, found where the end of the text so far meets the next piece.
 */
class StreamedBlobHashes {
	readonly hashes = new Set<string>();
	/** The last characters of the text so far, where a reference that ends in a later piece can start. */
	#tail = "";

	add(piece: string): void {
		for (const hash of namedBlobHashes(this.#tail + piece.slice(0, BLOB_REF_CHARS))) this.hashes.add(hash);
		for (const hash of namedBlobHashes(piece)) this.hashes.add(hash);
		this.#tail =
			piece.length >= BLOB_REF_CHARS ? piece.slice(-BLOB_REF_CHARS) : (this.#tail + piece).slice(-BLOB_REF_CHARS);
	}
}

/** A write names blobs of this store's that a delete took after they landed; they are landed again, and the write runs once more. */
class BlobsGoneError extends Error {
	constructor(readonly hashes: readonly string[]) {
		super(`SqlSessionStorage: ${hashes.length} session image(s) this write names were deleted meanwhile`);
		this.name = "BlobsGoneError";
	}
}

/**
 * MySQL and MariaDB: a lock of blob rows taken with no read before found no row for `hashes`, which another
 * transaction deleted after the caller read them. Thrown before any other statement, so the transaction rolls back
 * and ends the lock of the gap where each row was, and the caller runs it again without those keys (see
 * `#withBlobRows`).
 */
class BlobRowGone extends Error {
	constructor(readonly hashes: readonly string[]) {
		super(`SqlSessionStorage: ${hashes.length} blob row(s) went before their lock`);
		this.name = "BlobRowGone";
	}
}

/**
 * The values of a claim's lease statements: the session, this store's holder token, this process, and the claim's
 * own token (see {@link LeaseClaim.incarnation}). A type alias, not an interface, so it passes where
 * {@link StatementValues} is asked.
 */
type ClaimValues = {
	sid: string;
	holder: string;
	host: string;
	pid: number;
	claim: string;
};

/**
 * This store's claim on one session's lease. Every claim of the session
 * through this store shares it (`refs`), as do the paths it was claimed at,
 * a subagent transcript under the session's artifacts directory among them:
 * such a transcript is claimed under its enclosing session's lease (see
 * {@link sessionLeaseId}), never under an id of its own.
 */
interface LeaseClaim {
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
	/** Whether its own claim statement refused it: this store never held the lease, so no write commits under it. */
	refused: boolean;
	/**
	 * Whether this claim statement gave up on a lock another transaction held on the lease: its wait for the row's
	 * lock reached the statement's bound, or the session's advisory lock was busy at each try until that bound ran out.
	 */
	lockedOut: boolean;
	/** The claim statement in flight, or the one that answered. */
	attempt: Promise<boolean> | undefined;
	/**
	 * The token each claim attempt of this claim writes to the lease row's `claim_token`, made as the first attempt
	 * starts, and empty before; a new claim of the session makes a new one. Every claim of this store names one holder
	 * token, so a release names this as well: its `DELETE`, should it reach the server after this store claimed the
	 * session again, leaves the new claim's row, and it frees the row whichever attempt of the claim wrote it last.
	 */
	incarnation: string;
	/**
	 * Whether the delete of a row an attempt of this claim may have committed, which the reply bound gave up on, was
	 * left to this claim because it still held the session once that attempt ended (see #deleteAbandonedRow): its
	 * release deletes the row whatever the claim's outcome, also where it ends lost.
	 */
	owesAbandonedRow: boolean;
	/**
	 * When this store last took the claim from no reference ({@link SqlSessionStorageBackend.claimsTaken} then): a new
	 * claim, or one taken again while its release had yet to remove it. A drain reads it
	 * ({@link SqlSessionStorageBackend.claimedSince}).
	 */
	takenSeq: number;
	/** Heartbeat round current when the claim statement answered: only a later round can find the lease gone. */
	heldRound: number;
	/**
	 * `performance.now()` until which the claim is proven: the send time of the
	 * last heartbeat (or claim statement) the database answered, plus the
	 * expiry less one heartbeat interval. A claim past it is lapsed, not lost:
	 * its writes wait for the next answered heartbeat, and on PostgreSQL then
	 * for a confirmation (see {@link lapsed}).
	 */
	validUntil: number;
	/**
	 * Whether a heartbeat was answered only after {@link validUntil} had passed. The row may have been expired before
	 * it, and a write without a claim that was let through then can still be open.
	 */
	lapsed: boolean;
	/** The confirmation of the lapsed claim in flight, which every write that needs one shares. */
	confirming: Promise<void> | undefined;
	/**
	 * How many beats in a row left this row in the waiting queue without
	 * reaching it, because the beat's budget ran out first. A beat waits for
	 * the rows the first pass left behind most-starved first, so a row the
	 * budget never reaches cannot be held out for ever by rows that do get
	 * their turn: this is an order, not an extra wait, so it costs no time.
	 * Reset to 0 when the row gets a wait of its own or a pass refreshes it.
	 */
	waitStarved: number;
	/** How long the claim may wait or retry behind another transaction (see {@link LEASE_CLAIM_LOCK_BOUND_MS}). */
	readonly lockBoundMs: number;
	/**
	 * An acquire's deadline (a `performance.now()` time), when the claim was made for an acquire that waits. Its first
	 * claim statement's deadline is no later, so that statement sends nothing after it (or after
	 * {@link LEASE_CLAIM_SEND_FLOOR_MS} from its start, if that is later) and gives up on an answer the reply's grace
	 * after it, its read of the lease row after a lock wait that ran out included (see {@link LeaseReplyBound},
	 * `#runClaim`, `#claimLockedOut`). The first statement takes it and clears it, so a later run of the statement (a
	 * write's) runs under its own `until`.
	 */
	lookupBy: number | undefined;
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

/** One journal writer per session in a SQL store; transfer guards without `writer` share its lease. */
type SqlWriterSlots = Map<string, { count: number; path: string }>;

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
	/** `performance.now()` when the write began: its waits for the lease end one expiry later. */
	readonly startedAt: number;
}

class SqlSessionStorageBackend implements SessionStorageBackend {
	/** Reads return a revision and writes compare a tag beside the size (`xmin`, or `write_id`). */
	readonly comparesTags = true;
	/** Every journal write commits one receipt of its request (CHAIN9). */
	readonly takesReceipts = true;
	/** The requests this store sent attempts or settles of, by id, until released and finished (CHAIN9 section 4b). */
	readonly #requestTracks = new Map<string, RequestTrack>();
	/** Released ids whose every attempt and settle got a terminal answer: deleted inside the store's next journal write. */
	#receiptsToDelete: string[] = [];
	/** The client; while the store opens, the same client observed, so the open's notice names its statement (see init). */
	#client: SqlSessionStorageClient;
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
	/** Whether the SQLite database is private ({@link isPrivateSqliteDatabase}): its connection's alone, where no other connection commits. */
	readonly #sqlitePrivate: boolean;
	/**
	 * How this store claims sessions: `row`, a lease row (PostgreSQL, MySQL);
	 * `lock`, an OS lock on the database file and session id (a SQLite file);
	 * unset when it claims nothing.
	 */
	readonly #gate: "row" | "lock" | undefined;
	/** The store's pending open, `undefined` once it is open; see {@link awaitOpen}. */
	#pendingOpen: () => Promise<void> | undefined = () => undefined;
	/** The SQLite database file a `lock` claim is keyed by. */
	readonly #sqliteFile: string | undefined;
	readonly #expiryMs: number;
	readonly #heartbeatMs: number;
	/** This store's lease holder token: 128 random bits, made once per store, never the host or the pid. */
	readonly #holder = randomBytes(16).toString("hex");
	/** The sessions this store claimed, by session id. */
	readonly #leases = new Map<string, LeaseClaim>();
	/**
	 * The claim each claimed path is written under. A path its claim no longer holds leaves at once while other
	 * references to the claim remain; the claim's last release removes the rest once its queued writes settle.
	 */
	readonly #leasedPaths = new Map<string, LeaseClaim>();
	/**
	 * Every claim release in flight, one record each: a session released at one path while its earlier release
	 * of another path is still running has both here, so a drain of either path waits for the release that
	 * covers it (see {@link #owedFor}).
	 */
	readonly #releases = new Set<LeaseReleaseRecord>();
	/**
	 * The newest release of each session, until it settled: a new claim of the session, the next release and a late
	 * delete wait for that. Its `DELETE` may still reach the server later; it names the claim it frees
	 * ({@link LeaseClaim.incarnation}), so it never removes a row claimed after it.
	 */
	readonly #latestRelease = new Map<string, LeaseReleaseRecord>();
	/**
	 * The deletes that wait for a claim attempt this store's reply bound gave up on, by the session they free and
	 * the paths that lease held. They are not in {@link #releases} while they wait: nothing may be sent while such an
	 * attempt still holds its row's lock, and a caller waiting for the release must not wait for an attempt its own
	 * bound already gave up on. The delete runs once that attempt ended. A drain of one path waits only for the
	 * deletes of the lease that held it, and no drain waits past the release bound; the exit release waits for all of
	 * them, under its own bound (see {@link drainSettled} and {@link releasesSettled}).
	 */
	readonly #lateDeletes = new Map<Promise<void>, { sessionId: string; paths: ReadonlySet<string> }>();
	/** The late step of each attempt the reply bound gave up on: one wait and one `DELETE` however many releases wait for it. */
	readonly #abandonedDeletes = new WeakMap<AbandonedAttempt, Promise<void>>();
	/** How many times this store took a claim from no reference ({@link LeaseClaim.takenSeq}). */
	#claimsTaken = 0;
	/**
	 * Cancels this store's exit release (see {@link #armExitRelease}): set while it holds a lease row, unset once it
	 * holds none.
	 */
	#cancelExitRelease: (() => void) | undefined;
	/** How the store waits for its queued writes under a claim; the exit release waits for them as a release does. */
	#exitSettle: ClaimSettle | undefined;
	#heartbeat: Timer | undefined;
	#heartbeatRound = 0;
	/** Set while a beat's first pass is in flight: the next tick sends none of its own until it has answered. */
	#beating = false;
	/**
	 * Set while a beat's waits for the rows its first pass left behind are in flight (see {@link #beat}). They do
	 * not hold up the next beat's first pass, and no other beat starts waits of its own meanwhile.
	 */
	#leaseWaiting = false;
	/** `performance.now()` from which this store's heartbeat attempts its next sweep of expired leases: an interval after the last. */
	#leaseSweepAt = performance.now() + LEASE_SWEEP_INTERVAL_MS;
	#leaseSweeping = false;
	/** By session file, when a write to it stops waiting for its claim (see {@link boundLeaseWait}). */
	readonly #leaseWaitBounds = new Map<string, number>();
	/** How this MySQL-family server bounds a lease row's lock wait (see {@link MysqlLockForm}); set at start-up. */
	#mysqlLocks: MysqlLockForm | undefined;
	/**
	 * The version a MySQL-family server reported at start-up, read by every store: a refusal names it, and a lost
	 * write's wait (see `#settleLostWrite`) picks its lock form by it.
	 */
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
	 * How a scoped `loadIndex` reads a directory ({@link scopeReads}): by a key
	 * range, or, on PostgreSQL where the session table has no index on
	 * `path COLLATE "C"` ({@link PG_CPATH_INDEXES}, read at start-up by
	 * {@link #checkTables}), only by the prefix test, which scans the table.
	 */
	#scopeReads: "range" | "scan" = "range";
	/**
	 * MySQL's or MariaDB's `max_allowed_packet` as the server gives a new connection, once read (see
	 * {@link #maxPacket}); read again before a write it refuses is refused, and after a write is refused for its
	 * size or meets a closed connection.
	 */
	#maxPacketBytes: Promise<number> | undefined;
	/** The value {@link #maxPacketBytes} last gave. */
	#lastPacket: number | undefined;
	/**
	 * The most a write's statement may need and still go on any pooled connection, once the store learned that a
	 * pooled connection may hold less than the server's present `max_allowed_packet` (a connection keeps the value it
	 * opened with): the value before a raise a read found, the value of a reading connection that held less, or less
	 * than a statement a connection refused as too large. A write whose statement needs more runs on a connection
	 * whose own value holds it (see {@link #onFittingConnection}).
	 */
	#packetBeforeRaise: number | undefined;
	/** The `maxBlobBytes` option, or {@link MAX_BLOB_BYTES}. */
	readonly #maxRowBlobBytes: number;
	/**
	 * The read and the write opening of every PostgreSQL transaction (see
	 * {@link #postgres}): without the conditional statements until the probe
	 * has read at start-up which of them this server takes, then with those.
	 */
	#openings = PG_PROBE_OPENINGS;
	/** The errors {@link #postgres} threw after its last repairless attempt (see {@link repairsSpent}). */
	readonly #spentRepairs = new WeakSet<object>();
	/** The blob table's writes and reads; every content write below waits for the blobs queued before it. */
	readonly blobs: SqlBlobTier = new SqlBlobTier(this);

	constructor(options: SqlSessionStorageOptions) {
		this.#client = options.client;
		this.#adapter = options.adapter ?? detectAdapter(options.client);
		const table = options.table ?? DEFAULT_TABLE;
		if (!IDENT_RE.test(table)) {
			throw new Error(
				`SqlSessionStorage: table name must match ${IDENT_RE.source}, at most 57 characters so ` +
					`${JSON.stringify(`${table}_parts`)} and ${JSON.stringify(`${table}_blobs`)} stay valid identifiers (got ${JSON.stringify(table)})`,
			);
		}
		const leaseTable = options.leaseTable ?? DEFAULT_LEASE_TABLE;
		if (!LEASE_IDENT_RE.test(leaseTable)) {
			throw new Error(
				`SqlSessionStorage: leaseTable must match ${LEASE_IDENT_RE.source}, at most 56 characters so ` +
					`${JSON.stringify(`${leaseTable}_holder`)} stays a valid identifier (got ${JSON.stringify(leaseTable)})`,
			);
		}
		const lease = options.lease ?? { expiryMs: SESSION_LEASE_EXPIRY_MS, heartbeatMs: SESSION_LEASE_HEARTBEAT_MS };
		if (!(lease.heartbeatMs > 0 && lease.expiryMs > lease.heartbeatMs)) {
			throw new Error(
				`SqlSessionStorage: lease.expiryMs must exceed lease.heartbeatMs, which must be positive (got ${JSON.stringify(lease)})`,
			);
		}
		const maxBlobBytes = options.maxBlobBytes ?? MAX_BLOB_BYTES;
		if (!Number.isInteger(maxBlobBytes) || maxBlobBytes < MIN_BLOB_BYTES) {
			throw new Error(
				`SqlSessionStorage: maxBlobBytes must be an integer of at least ${MIN_BLOB_BYTES} (got ${String(maxBlobBytes)})`,
			);
		}
		this.#table = table;
		this.#leaseTable = leaseTable;
		this.#expiryMs = lease.expiryMs;
		this.#heartbeatMs = lease.heartbeatMs;
		this.#schema = this.#adapter === "postgres" ? PG_SCHEMA : undefined;
		this.#q = buildQueries(this.#adapter, table, leaseTable, lease.expiryMs, lease.heartbeatMs, this.#schema);
		this.#createTable = options.createTable !== false;
		this.#maxRowBlobBytes = maxBlobBytes;
		this.#sqliteQueue = this.#adapter === "sqlite" ? sqliteQueue(options.client) : undefined;
		this.#sqliteWrites = this.#adapter === "sqlite" ? sqliteWrites(options.client) : undefined;
		const filename = options.client.options.filename;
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

	get idLookupFallback(): "list" | "none" {
		return this.#createTable ? "list" : "none";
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
		// Nothing bounds the open: once it has run SQL_OPEN_NOTICE_MS it says, once, the statement it waits on. SQLite
		// sends through its own queue and is not observed: its notice names no statement.
		const client = this.#client;
		let statement: string | undefined;
		const observed =
			this.#adapter === "sqlite"
				? client
				: observeStatements(client, sql => {
						statement = sql;
					});
		this.#client = observed;
		const notice = setTimeout(() => {
			logger.warn(SQL_OPEN_NOTICE_MESSAGE, {
				statement: statement === undefined || statement.length <= 200 ? statement : `${statement.slice(0, 200)}…`,
				waitedMs: SQL_OPEN_NOTICE_MS,
			});
		}, SQL_OPEN_NOTICE_MS);
		notice.unref();
		return this.#openStatements().finally(() => {
			clearTimeout(notice);
			if (this.#client === observed) this.#client = client;
		});
	}

	#openStatements(): Promise<void> {
		return this.#exclusive(async () => {
			if (this.#adapter === "sqlite") {
				// Another process's write lock then makes this one wait instead of failing at once.
				const [setting] = (await this.#client.unsafe("PRAGMA busy_timeout")) as BusyTimeoutRow[];
				if (setting && rowNumber(setting.timeout) === 0) {
					await this.#client.unsafe(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
				}
				// The store's byte offsets, and the bound of a chunked read's statements, count text as its UTF-8
				// bytes, which `cast(... AS blob)` gives only in a UTF-8 database: one created UTF-16 is refused.
				const [encoding] = (await this.#client.unsafe("PRAGMA encoding")) as Array<{ encoding?: unknown }>;
				const name = encoding?.encoding;
				if (typeof name === "string" && name.toUpperCase() !== "UTF-8") {
					throw new Error(
						`SqlSessionStorage: this SQLite database's text encoding is ${name}; the store counts the bytes ` +
							"of its sessions as UTF-8 and opens only a UTF-8 database",
					);
				}
			}
			if (this.#adapter === "mysql" && !this.#client.reserve) throw new Error(MYSQL_NO_RESERVE);
			if (this.#adapter === "mysql") {
				// Read once, while the pool is free, by a store that claims sessions or not: a lost write's wait
				// (#settleLostWrite) takes it from here, so a connection the pool gives that wait past its deadline
				// sends no version query.
				const [row] = (await this.#client.unsafe("SELECT VERSION() AS version")) as Array<{ version: string }>;
				this.#mysqlVersion = String(row?.version ?? "");
			}
			if (this.#adapter === "mysql" && this.#gate === "row") {
				// A claim's every lock wait must end within its bound, without session
				// state a pooled connection would carry to another client.
				const version = this.#mysqlVersion;
				this.#mysqlLocks = mysqlLockForm(version);
				if (!this.#mysqlLocks) {
					throw new Error(
						`SqlSessionStorage: claiming sessions needs MySQL 8.0 or later, or MariaDB 10.3 or later; this server is ${version || "of an unknown version"}, which bounds no lock wait without session state. Upgrade the server, or open the store without claims.`,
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
					? (((await this.#readOne("open", PG_TABLES_PRESENT, this.#pgTableNames())) as TablesPresentRow[])[0] ??
						undefined)
					: undefined;
			if (look?.in_recovery) {
				throw new Error(
					`SqlSessionStorage: the PostgreSQL server is in recovery (a hot standby or a read replica), which accepts no write, so a store that ${this.#gate === "row" ? "claims sessions" : "makes its tables"} cannot start on it. Point the DSN at the primary.`,
				);
			}
			if (!this.#createTable) {
				await this.#assertSchema();
				this.#ids = await this.#hasTable(`${this.#table}_ids`);
				await this.#checkTables();
				await this.#checkLockSyntax();
				return;
			}
			// Every table first, in one step (see #createTables). The lease table
			// is made here with the others, by the same login, whether or not this
			// store claims: never at a first claim.
			const lease = this.#q.lease;
			const { indexMade, ids } = await this.#createTables(look);
			this.#ids = ids;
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
			const { columns, leaseNames, holder } = await this.#read("open", async executor => {
				const namesOf = async (table: string): Promise<string[]> =>
					((await run(executor, this.#q.columns, { table: this.#relation(table) })) as ColumnRow[]).map(
						row => row.column_name,
					);
				return {
					columns: new Set((await namesOf(this.#table)).map(name => name.toLowerCase())),
					leaseNames: lease ? await namesOf(this.#leaseTable) : undefined,
					holder: createIndex ? await this.#holderIndex(executor) : undefined,
				};
			});
			const added = this.#q.addColumns.filter(({ column }) => !columns.has(column));
			// The lease table's claim token, which a release's delete names (see LeaseQueries): added only by a store
			// that claims sessions. One that claims nothing reads no lease row, and opens on an older lease table as
			// before, also where its login may not alter that table (#checkTables accepts the table without it). Only
			// a lease table made before the token, one with the lease's `holder` as the store's statements name it
			// (#namesHolder), is altered: a table without it is no lease table (as a lease table name that names the
			// session table), and start-up changes nothing on it. On PostgreSQL the holder index's creation or
			// #checkTables refuses it; on MySQL, whose start-up reads no other lease column, it is refused here,
			// before a lock probe on it (#checkLockSyntax) could pass it by a lock refusal.
			const claimsRows = this.#gate === "row";
			const leaseColumns = new Set(leaseNames?.map(name => name.toLowerCase()));
			const leaseHolder = this.#namesHolder(leaseNames ?? []);
			if (claimsRows && lease && this.#adapter === "mysql" && leaseColumns.size > 0 && !leaseHolder) {
				throw new Error(
					`SqlSessionStorage: the lease table ${this.#leaseTable} has no column holder, so it is no lease table as ${SCHEMA_DOCS} gives it. Name a lease table this store may make, or one with the lease's columns.`,
				);
			}
			if (claimsRows && lease && leaseHolder && !leaseColumns.has(lease.addColumn.column)) {
				added.push(lease.addColumn);
			}
			for (const { ddl } of added) {
				try {
					await this.#setup(ddl);
				} catch (err) {
					// Another process starting at the same moment added it first.
					if (!isDuplicateColumnError(err)) throw err;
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
		});
	}

	/**
	 * Register a claim of `sessionId` at `file` and start its claim statement
	 * unless this store already claimed the session; `null` when a SQLite
	 * claim's OS lock is held by another process. `onLost` is called when the
	 * claim is found lost, at once when it already is. `lookupBy` is an
	 * acquire's deadline, which a new claim's first statement keeps its
	 * deadline within (see {@link LeaseClaim.lookupBy}).
	 */
	claim(
		sessionId: string,
		file: string,
		onLost: (() => void) | undefined,
		lockBoundMs = LEASE_CLAIM_LOCK_BOUND_MS,
		lookupBy?: number,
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
				sessionId: leaseId,
				paths: new Map(),
				headers: new Map(),
				refs: 0,
				state: "pending",
				foreign: false,
				refused: false,
				lockedOut: false,
				attempt: undefined,
				incarnation: "",
				owesAbandonedRow: false,
				takenSeq: 0,
				heldRound: 0,
				validUntil: Number.POSITIVE_INFINITY,
				lapsed: false,
				waitStarved: 0,
				confirming: undefined,
				lockBoundMs: Math.max(1, Math.ceil(lockBoundMs)),
				lookupBy,
				lock,
				after: this.#latestRelease.get(leaseId)?.settled,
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
					error: toError(err).message,
				});
			});
		}
		claim.paths.set(file, (claim.paths.get(file) ?? 0) + 1);
		claim.headers.set(file, sessionId);
		this.#leasedPaths.set(file, claim);
		// A take from no reference, as a drain tells a claim taken since it began (claimedSince); a further reference
		// to a claim held already is the same take.
		if (claim.refs === 0) claim.takenSeq = ++this.#claimsTaken;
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
	 * its bound has passed, unless the lease row still names this store. That
	 * claim, and one whose statement fails for another reason (the database is
	 * unreachable), refuses no session, as a file claim that cannot be probed
	 * refuses none: it stays unanswered, the first write under it runs the
	 * statement again, and no write goes out before that succeeds. The read
	 * of a holder's lease after a refused claim is inside `waitMs` too, the
	 * wait for a connection of the store's pool included: none once the wait
	 * has passed, and the server ends one that waits for a lock on the lease
	 * table when it passes, which refuses the claim. So is the claim itself:
	 * its attempt sends no statement after the wait, or after a second from
	 * its start if that is later, and gives up on an answer a second after
	 * the wait (see {@link LeaseReplyBound} and `LeaseClaim.lookupBy`); a
	 * claim this store already had, which another caller's statement
	 * answers, is waited for no longer than the wait or that second; past it
	 * the acquire is refused, and the claim stays that caller's. A claim
	 * whose reply this store's bound gave up on is refused: its lease row is
	 * not known to be written, and the release deletes by this store's token
	 * whatever row its attempt writes. A refused acquire's release (which
	 * waits for the claim's answer) goes on after the refusal; `drain()`
	 * waits for it. A store that opens on its first use opens before any of
	 * this waits, and `options.signal` ends this caller's wait for that open
	 * alone ({@link SqlSessionOpenWaitAbortedError}).
	 */
	async acquire(
		sessionId: string,
		file: string,
		options: SessionAcquireOptions,
		settle: ClaimSettle,
	): Promise<LeaseClaim | null> {
		// A store that opens on its first use opens before the wait for a peer begins: that open is the store's
		// start-up (its schema statements), which no holder of this session can shorten, and the claim's own
		// deadline starts after it as well (see #runClaim). A wait spent on it would refuse a session whose
		// holder lets it go well within `waitMs`. Nothing bounds the open by a number; a caller that must stop
		// waiting passes `signal`, which ends this caller's wait alone: the open goes on, and the next caller
		// (this one's retry, another session) gets its result (see SqlSessionOpenWaitAbortedError).
		const firstUse = this.#pendingOpen();
		if (firstUse) await untilAnswerOrOpenAbort(firstUse, firstUse, options.signal, "session claim");
		const started = performance.now();
		const deadline = started + (options.waitMs ?? 0);
		const lockDeadline =
			started + Math.min(SQLITE_CLAIM_RELEASE_WINDOW_MS, options.waitMs ?? Number.POSITIVE_INFINITY);
		let waiting = false;
		// Whether the attempt last refused was locked out: the caller hears it when that refusal is the final one.
		let lockedOut = false;
		const refuse = (): null => {
			if (lockedOut) options.onLockedOut?.();
			return null;
		};
		for (;;) {
			const lockBound = options.waitMs === undefined ? LEASE_CLAIM_LOCK_BOUND_MS : deadline - performance.now();
			// With a wait, the claim's first statement's deadline is the wait's (see LeaseClaim.lookupBy).
			const lookupBy = options.waitMs === undefined ? undefined : deadline;
			// A claim this store already has (another caller's) runs a statement that caller started, which this acquire's
			// deadline never reached: the acquire waits for its answer no longer than its wait, or than the least time a
			// claim of its own would get (LEASE_CLAIM_SEND_FLOOR_MS).
			const joined = options.waitMs !== undefined && this.#leases.has(sessionLeaseId(file) ?? sessionId);
			const claim = this.claim(sessionId, file, options.onLost, lockBound, lookupBy);
			if (!claim) {
				// Only a SQLite claim's OS lock refuses here: another process holds it, and may be letting it go.
				const left = lockDeadline - performance.now();
				if (left <= 0) return null;
				await Bun.sleep(Math.min(SQLITE_CLAIM_RETRY_MS, left));
				continue;
			}
			// The wait ran out before the claim statement was answered (see LeaseWaitOver): refused, the claim left
			// unanswered for another caller of this store that shares it.
			let cut: LeaseWaitOver | undefined;
			try {
				// The claim's attempt started the store's open, when one is deferred; `signal` ends this caller's wait for it.
				const answer = this.#ensureClaimed(claim);
				const opening = options.signal ? this.#pendingOpen() : undefined;
				const waited = untilAnswerOrOpenAbort(answer, opening, options.signal, "session claim");
				const held =
					joined && claim.state === "pending"
						? await beforeDeadline(
								waited,
								Math.max(deadline, started + LEASE_CLAIM_SEND_FLOOR_MS),
								() => undefined,
							)
						: await waited;
				if (held === PAST_DEADLINE) throw new LeaseWaitOver();
				if (held) return claim;
			} catch (err) {
				if (err instanceof SqlSessionOpenWaitAbortedError) {
					// The attempt runs on with the open; the release deletes the lease it takes, once it answers.
					this.release(claim, file, options.onLost, settle);
					throw err;
				}
				if (err instanceof LeaseWaitOver) {
					cut = err;
				} else {
					logger.debug("SqlSessionStorage could not claim a session", { sessionId, error: toError(err).message });
					// A claim this store's own bound gave up on says nothing about the session: its lease row is not known
					// to be written, and where the server queued the attempt behind another transaction's lock (a holder's
					// write in flight on MySQL) the row is not written yet at all. The caller is told the claim was not
					// made, rather than given a claim of a session another process may hold; the release deletes by this
					// store's token whatever row the attempt wrote. `onLockedOut` is called only when the server named a
					// lock the attempt's statement waited for as the bound ended it (a table's metadata lock behind LOCK
					// TABLES or DDL; see endAbandonedClaim). The refusal is told at once, not after the release: the
					// release waits for the session's queued writes and for a connection of the pool, which a stalled
					// server or a full pool can hold, and while the attempt runs a new claim of the session fails at once
					// (see #abandonedClaims).
					if (err instanceof LeaseReplyTimeout || this.#abandonedClaims.has(claim.sessionId)) {
						lockedOut = err instanceof LeaseReplyTimeout && err.lockedOut;
						this.release(claim, file, options.onLost, settle);
						return refuse();
					}
					return claim;
				}
			}
			// Refused: drop this registration; a later claim starts a statement of its own.
			// A claim another caller of this store still shares stays lost until they release it.
			const shared = claim.refs > 1;
			lockedOut = cut ? cut.lockedOut : claim.lockedOut;
			this.release(claim, file, options.onLost, settle);
			// A cut acquire refuses at once. Its release, the last when the caller that started a joined claim let it go,
			// waits for the claim's answer; it goes on tracked (#latestRelease), so a later claim of the id and drain()
			// wait for it to delete a row the claim took.
			if (cut) return refuse();
			await this.#latestRelease.get(claim.sessionId)?.settled;
			if (shared || claim.foreign || options.waitMs === undefined || this.#gate !== "row") return refuse();
			// The holder lookup is part of the wait: none once the wait is over, none once it ended while the lookup
			// waited for a connection, and the server ends one that is still waiting (behind a lock on the lease
			// table) when what was left of the wait runs out.
			if (deadline - performance.now() <= 0) return refuse();
			let holder: LeaseProbeRow | undefined;
			try {
				const rows = await this.#probeLeaseWithin(claim.sessionId, deadline);
				if (!rows) return refuse();
				holder = rows[0];
			} catch (err) {
				logger.debug("SqlSessionStorage could not read a session lease", {
					sessionId,
					error: toError(err).message,
				});
				return refuse();
			}
			const remaining = deadline - performance.now();
			// A claim refused behind a lock (a holder's write in flight) finds the
			// lease stale or gone and tries again, but only while the wait lasts.
			if (!holder || rowNumber(holder.stale) === 1) {
				if (remaining <= 0) return refuse();
				continue;
			}
			if (remaining <= 0) return refuse();
			if (!waiting) {
				waiting = true;
				options.onWait?.({ host: holder.host, pid: rowNumber(holder.pid) });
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
	 * store's queued writes under the claim settled, then deletes the lease
	 * row this store holds (or releases the SQLite lock), unless a new claim
	 * revived it meanwhile; `drain()` waits for that delete, so a clean exit
	 * frees the session at once.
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
		// The attempts of the session this store's reply bound gave up on whose rows this release leaves to a late
		// delete (#lateDeletes): one in flight now, and one the bound gives up on while this release waits for the
		// claim's writes, read again at the delete.
		const abandoned = new Set<AbandonedAttempt>();
		const inFlight = this.#abandonedClaims.get(sessionId);
		if (inFlight) abandoned.add(inFlight);
		// Whether this release registers a late delete (#lateDeletes): an attempt given up on already, or a claim
		// whose statement has not answered, which the bound can still give up on. An answered claim's release is an
		// ordinary one.
		const mayGoLate = inFlight !== undefined || (claim.state === "pending" && !claim.lock);
		const previous = this.#latestRelease.get(sessionId)?.settled ?? Promise.resolve();
		// A claim this store took again meanwhile keeps its writes, and the release stops waiting for them.
		const revived = () => claim.refs > 0 || this.#leases.get(sessionId) !== claim;
		// The queued writes the release waits for: on the claim's paths, which stay fenced while their writes settle,
		// and on every key the lease fences by its name alone (#fencesOf): a write queued there commits under this
		// lease. Under a refused claim none commits, and its acquire waits for this release, so such a write must not
		// hold it. The queues are named by the key the server compares a path by (pathKey), so the claim's paths are
		// too. Read at each scan, as the claim's paths are.
		const fences = (queued: string): boolean =>
			!revived() &&
			(this.#holdsKey([file, ...claim.paths.keys()], queued) ||
				(!claim.refused && (this.#leasedPaths.get(queued)?.sessionId ?? sessionLeaseId(queued)) === sessionId));
		// The wait for the writes this lease fences while it runs, and before that the writes it will wait for once it
		// begins: a drain waits for them with no bound (see #owedFor).
		const fencing: LeaseReleaseRecord["fencing"] = { queuedFences: fences };
		const released = previous
			.then(async () => {
				const names = new Set([file, ...claim.paths.keys()].map(name => this.pathKey(name)));
				let removed = false;
				fencing.queuedFences = undefined;
				fencing.writes = settle([...names], fences, () => {
					if (revived()) return;
					this.#leases.delete(sessionId);
					for (const [leased, owner] of this.#leasedPaths) {
						if (owner === claim) {
							this.#leasedPaths.delete(leased);
							this.#pathUnclaimed?.(leased);
						}
					}
					removed = true;
				});
				try {
					await fencing.writes;
				} finally {
					fencing.writes = undefined;
				}
				if (!removed) return;
				this.#stopHeartbeatIfIdle();
				if (claim.lock) {
					this.#releaseSqliteLock(claim.lock);
					return;
				}
				// Whatever the claim attempt reported, the server may have committed the row: a `COMMIT` reply the
				// bound gave up on leaves a lease row this store owns, which no other store can claim until it
				// expires. The delete names this store's lease token and the claim's token, so where the row belongs
				// to another holder, or another claim of this store wrote it last, or there is no row, it changes
				// nothing.
				await (claim.attempt ?? Promise.resolve(false)).catch(() => false);
				const lease = this.#q.lease;
				// A claim found lost has no row of this store's to delete, unless an earlier attempt's row was left to it.
				if ((claim.state === "lost" && !claim.owesAbandonedRow) || !lease) return;
				// An attempt the bound gave up on may still hold the row it may commit. A delete sent now would queue
				// behind its lock, and a release that waited for it would make its caller wait for an attempt that
				// already failed, so the delete of that attempt's row runs once it ended (see #lateDeletes).
				const unended = mayGoLate ? this.#abandonedClaims.get(sessionId) : undefined;
				if (unended) abandoned.add(unended);
				// A claim with no token wrote no row: none of its attempts got as far as its statements (each was refused
				// at once for an attempt given up on). Where an attempt given up on is this claim's own, and its late
				// delete still goes out, that delete frees the claim's row, as both name the claim's token, once the
				// attempt ended: a delete sent now would queue behind the attempt's lock. An attempt whose late delete
				// found this claim holding the session left the row to the claim (leftToClaim), and then this delete is
				// the row's only one.
				if (claim.incarnation === "") return;
				if ([...abandoned].some(attempt => attempt.incarnation === claim.incarnation && !attempt.leftToClaim)) {
					return;
				}
				await this.#deleteWithinBound(lease, sessionId, claim.incarnation);
			})
			.catch(err => {
				// The row expires on its own once its heartbeat stops.
				logger.warn("SqlSessionStorage could not release a session lease", {
					sessionId,
					error: toError(err).message,
				});
			});
		// The paths this lease held, read before the release clears them: a drain of one of them waits for this
		// release, and a drain of any other path does not, unless the lease fences it by its key alone (#owedFor).
		const paths: ReadonlySet<string> = new Set([file, ...claim.paths.keys()]);
		this.#recordRelease({ sessionId, settled: released, paths, late: false, fencing });
		// Registered with the release itself, before anything awaits, so a drain that starts the moment this returns
		// still waits for the delete. Whether the attempt was given up on is read inside, once the release settled:
		// the bound may give up on it while this release waits for the claim's writes, which it can only while the
		// claim's statement has not answered (`pending`).
		if (mayGoLate) {
			const late = released.then(async () => {
				await Promise.all([...abandoned].map(attempt => this.#afterAbandoned(sessionId, attempt, paths)));
			});
			this.#lateDeletes.set(late, { sessionId, paths });
			void late.finally(() => {
				this.#lateDeletes.delete(late);
				this.#disarmExitReleaseIfIdle();
			});
		}
	}

	/**
	 * Send the `DELETE` of this store's lease row of `sessionId` written with the claim token `incarnation`, and wait
	 * for it within the release bound. The database gives the delete up after 2 s (see #deleteLease); this stops
	 * waiting shortly after, should the database not answer at all, and says so, as it says a delete that failed:
	 * either way the unrefreshed row expires on its own. The statement itself may still run after that: it names the
	 * token, so it never removes a row a later claim wrote.
	 */
	async #deleteWithinBound(lease: LeaseQueries, sessionId: string, incarnation: string): Promise<void> {
		try {
			const outcome = await withinBound(
				this.#deleteLease(lease, sessionId, incarnation),
				LEASE_RELEASE_BOUND_MS + LEASE_RELEASE_GRACE_MS,
			);
			if (outcome === "timeout") {
				logger.warn("SqlSessionStorage stopped waiting to release a session lease; it expires on its own", {
					sessionId,
				});
			}
		} catch (err) {
			logger.warn("SqlSessionStorage could not release a session lease", {
				sessionId,
				error: toError(err).message,
			});
		}
	}

	/**
	 * Track `record`, a release of its session's lease: a drain of one of the paths it held, and the next claim of
	 * the session, wait for it until it `settled` ({@link #latestRelease}).
	 */
	#recordRelease(record: LeaseReleaseRecord): void {
		const { sessionId } = record;
		this.#releases.add(record);
		this.#latestRelease.set(sessionId, record);
		void record.settled.finally(() => {
			this.#releases.delete(record);
			if (this.#latestRelease.get(sessionId) === record) this.#latestRelease.delete(sessionId);
			this.#disarmExitReleaseIfIdle();
		});
	}

	/**
	 * Once the attempt `abandoned` ended, delete the row it may have committed ({@link #deleteAbandonedRow}), once
	 * per attempt however many releases wait for it (a claim registered again before its release ran is released
	 * again on the same attempt; see {@link #abandonedDeletes}). The step ends once the `DELETE` is recorded as the
	 * session's release, in the same turn: a drain and the exit release then wait for it as for any release in flight.
	 */
	#afterAbandoned(sessionId: string, abandoned: AbandonedAttempt, paths: ReadonlySet<string>): Promise<void> {
		const known = this.#abandonedDeletes.get(abandoned);
		if (known) return known;
		const step = (async () => {
			// An attempt can stay in flight for as long as its connection does: a reply that never comes, a driver
			// that holds the call open. The row it may have committed is this store's only until it expires, and
			// from then another store claims the session over it, so the wait ends there and says whose row was left.
			if ((await withinBound(abandoned.ended, this.#expiryMs)) === "timeout") {
				logger.warn("SqlSessionStorage left a session lease of a claim attempt that has not ended", {
					sessionId,
					waitedMs: this.#expiryMs,
				});
				return;
			}
			void this.#deleteAbandonedRow(sessionId, abandoned, paths);
		})();
		this.#abandonedDeletes.set(abandoned, step);
		return step;
	}

	/**
	 * Delete the lease row that a claim attempt which this store's reply bound gave up on may have committed, written
	 * with its claim's token, once that attempt ended and holds its lock no longer. Where that claim still holds the
	 * session (taken again before its release removed it, or its release still waiting for its writes), the row is
	 * the claim's: nothing is sent now, and the claim's release deletes the row, also where it ends lost
	 * ({@link AbandonedAttempt.leftToClaim}, {@link LeaseClaim.owesAbandonedRow}). Otherwise the delete names this
	 * store's lease token and the attempt's token, so a row of another holder, a row a later claim of this store
	 * wrote (every claim writes a token of its own), or no row at all, leaves it changing nothing. The delete counts
	 * as a release of the session from the moment it is decided, in the same turn: a drain waits for it.
	 */
	#deleteAbandonedRow(sessionId: string, abandoned: AbandonedAttempt, paths: ReadonlySet<string>): Promise<void> {
		const lease = this.#q.lease;
		if (!lease) return Promise.resolve();
		const { incarnation } = abandoned;
		const holder = this.#leases.get(sessionId);
		if (holder?.incarnation === incarnation) {
			abandoned.leftToClaim = true;
			holder.owesAbandonedRow = true;
			return Promise.resolve();
		}
		const previous = this.#latestRelease.get(sessionId)?.settled ?? Promise.resolve();
		const settled = previous.then(() => this.#deleteWithinBound(lease, sessionId, incarnation));
		this.#recordRelease({ sessionId, settled, paths, late: true, fencing: {} });
		return settled;
	}

	/**
	 * Drop the exit release once this store holds nothing and owes nothing: no claim, no release in flight, and no
	 * delete waiting for an attempt the bound gave up on. A pending late delete keeps the hook armed, since the row
	 * it frees outlives the release that registered it.
	 */
	#disarmExitReleaseIfIdle(): void {
		if (this.#leases.size > 0 || this.#releases.size > 0 || this.#lateDeletes.size > 0) return;
		this.#cancelExitRelease?.();
		this.#cancelExitRelease = undefined;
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

	/** How the store waits for its queued writes under a claim, for {@link releaseHeld}. */
	bindExitSettle(settle: ClaimSettle): void {
		this.#exitSettle = settle;
	}

	/**
	 * Make every claim statement, lease read and blob statement wait first for
	 * the open `pendingOpen` answers while one is pending: the store's open,
	 * which runs on the first use when the store opens on first use (see
	 * SqlSessionStorage.createOnFirstUse). A lease release needs no wait: it
	 * deletes a lease only a claim statement took.
	 */
	awaitOpen(pendingOpen: () => Promise<void> | undefined): void {
		this.#pendingOpen = pendingOpen;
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
	 * expires, and each lease it leaves is said by session and path ({@link #reportExitReleaseNotStarted}), as it is
	 * where an exit ends the process during a keep-alive cleanup, which runs no exit-only callback.
	 * `exitOnly`: a keep-alive cleanup releases nothing.
	 */
	#armExitRelease(): void {
		if (this.#cancelExitRelease) return;
		this.#cancelExitRelease = postmortem.register("sql-session-leases", () => this.releaseHeld(true), {
			exitOnly: true,
			afterOthers: true,
			deadlineMs: LEASE_RELEASE_BOUND_MS + LEASE_RELEASE_GRACE_MS + LEASE_EXIT_RELEASE_MARGIN_MS,
			onNotStarted: () => this.#reportExitReleaseNotStarted(),
		});
	}

	/**
	 * The process ends before the exit release started (another callback of the exit's cleanup never settled, or
	 * the exit came during a keep-alive cleanup), so nothing gives back what this store still holds: each lease row
	 * is said here, once, with the session and every path its claim and its releases in flight hold (a path the
	 * claim's last reference let go is only in its release). A row left this way expires on its own.
	 */
	#reportExitReleaseNotStarted(): void {
		const left = new Map<string, Set<string>>();
		const add = (sessionId: string, paths: Iterable<string>): void => {
			const known = left.get(sessionId) ?? new Set<string>();
			for (const path of paths) known.add(path);
			left.set(sessionId, known);
		};
		for (const claim of this.#leases.values()) {
			if (!claim.lock && claim.state !== "lost") add(claim.sessionId, claim.paths.keys());
		}
		for (const { sessionId, paths } of this.#owedFor(undefined)) add(sessionId, paths);
		for (const [sessionId, paths] of left) {
			logger.warn("SqlSessionStorage left a session lease: the process ended before its exit release started", {
				sessionId,
				paths: [...paths],
			});
		}
	}

	/**
	 * Release every claim this store still holds, however many references its holders keep: at exit (the postmortem
	 * callback {@link #armExitRelease} registers), and before an exclusive stop's `process.exit` (the facade's
	 * `releaseHeldClaims`). Each release waits for the store's queued writes under the claim, then deletes the lease
	 * row within the release bound, and logs a release that fails or is not answered (the row then expires on its
	 * own). Entries a session manager holds but never handed to the store are not written. This waits for the
	 * releases within that same bound and says each session whose release it stopped waiting for, so an exit that
	 * ends the process at its deadline never leaves a lease row unsaid.
	 *
	 * `atExit`, from the exit callback alone: a release waits for those writes only until the exit stops waiting for
	 * queued writes ({@link exitWritesDeadline}, by which the store's exit wait has named each such write's file). A
	 * claim whose writes settled by then is given up as before. One with a write still queued keeps its claim and its
	 * lease row, which expires on its own once the process ends: that write can still land before the process ends,
	 * and no other process takes the session while it can. The release itself stops waiting, so the exit ends
	 * within postmortem's pass, and that row is said too, with its session and paths. A release already in flight
	 * when the exit starts keeps its own wait.
	 */
	async releaseHeld(atExit = false): Promise<void> {
		const waitForWrites = this.#exitSettle ?? (async () => {});
		const settle: ClaimSettle = atExit
			? async (paths, fenced, quiet) => {
					// `quiet` gives the claim up. The wait's first scan runs at once, so a claim with nothing queued is
					// given up also past the bound; a scan after the bound no longer gives it up.
					let inBound = true;
					const left = Math.max(0, exitWritesDeadline() - Date.now());
					await withinBound(
						waitForWrites(paths, fenced, () => inBound && quiet?.()),
						left,
					);
					inBound = false;
				}
			: waitForWrites;
		const given: Array<{ claim: LeaseClaim; paths: string[] }> = [];
		for (const claim of this.#leases.values()) {
			// A claim whose last reference is gone is releasing already.
			if (claim.refs <= 0) continue;
			const [file] = claim.paths.keys();
			if (file === undefined) continue;
			claim.listeners.clear();
			claim.refs = 1;
			given.push({ claim, paths: [...claim.paths.keys()] });
			this.release(claim, file, undefined, settle);
		}
		const said = new Set<string>();
		if ((await withinBound(this.releasesSettled(), LEASE_RELEASE_BOUND_MS + LEASE_RELEASE_GRACE_MS)) === "timeout") {
			// A delete still waiting for an attempt the bound gave up on is said first, as what it is; a release whose
			// delete the exit budget did not cover is said as well: its row may still be in the table.
			const owed = this.#owedFor(undefined).sort((a, b) => Number(b.waiting) - Number(a.waiting));
			for (const { sessionId, paths, waiting } of owed) {
				if (said.has(sessionId)) continue;
				said.add(sessionId);
				logger.warn(
					waiting
						? "SqlSessionStorage left a session lease for a claim attempt that outlasted the exit"
						: "SqlSessionStorage left a session lease whose release outlasted the exit",
					{ sessionId, paths: [...paths] },
				);
			}
		}
		// A claim the release kept, since a write of it was still queued when the exit stopped waiting (`atExit`),
		// keeps its row until the row expires: said too, so no row this exit leaves goes unsaid.
		for (const { claim, paths } of given) {
			const { sessionId } = claim;
			if (said.has(sessionId) || this.#leases.get(sessionId) !== claim || claim.refs > 0) continue;
			if (claim.lock || claim.state === "lost") continue;
			said.add(sessionId);
			logger.warn("SqlSessionStorage left a session lease whose writes outlasted the exit", { sessionId, paths });
		}
	}

	/**
	 * Delete this store's lease row of `sessionId` while it names the claim
	 * token `incarnation`, which the database gives up
	 * after {@link LEASE_RELEASE_BOUND_MS} (waiting on another transaction's
	 * lock of the row, a stalled server): PostgreSQL's `statement_timeout` set
	 * for this transaction alone; on MySQL and MariaDB a `NOWAIT` lock of the
	 * row first, the whole transaction run again from its start while that
	 * lock is refused within the bound (see {@link retryLockRefusals}), so the
	 * delete itself never waits. A delete given up rolls back and rejects.
	 */
	async #deleteLease(lease: LeaseQueries, sessionId: string, incarnation: string): Promise<void> {
		const values = { sid: sessionId, holder: this.#holder, claim: incarnation };
		if (this.#adapter === "postgres") {
			await this.#postgres("release", "write", async transaction => {
				await transaction.unsafe(`SET LOCAL statement_timeout = ${LEASE_RELEASE_BOUND_MS}`);
				await run(transaction, lease.release, values);
			});
			return;
		}
		const releaseLock = this.#mysqlForms(lease).releaseLock;
		await retryLockRefusals(LEASE_RELEASE_BOUND_MS, () =>
			this.#client.transaction(async transaction => {
				await run(transaction, releaseLock, values);
				await run(transaction, lease.release, values);
			}),
		);
	}

	/**
	 * Resolve once everything a drain of `path` waits for has finished ({@link #owedFor}), or everything where it
	 * names none, as the exit release does: each claim release in flight, and each delete waiting for a claim attempt
	 * the reply bound gave up on. This waits as long as they take; {@link drainSettled} is what a drain waits on.
	 */
	async releasesSettled(path?: string): Promise<void> {
		for (;;) {
			const owed = this.#owedFor(path);
			if (owed.length === 0) return;
			await Promise.allSettled(owed.map(release => release.settled));
		}
	}

	/** Whether a drain of `path` (of the whole store, where it names none) has a release to wait for ({@link #owedFor}). */
	owesRelease(path?: string): boolean {
		return this.#owedFor(path).length > 0;
	}

	/**
	 * Resolve once no release a drain of `path` waits for ({@link #owedFor}) still waits for a write its lease fences:
	 * those writes commit under the lease, so a drain waits for them with no bound, as for its own path's. The release
	 * bound covers the rest of each release ({@link drainSettled}). A release still waiting for an earlier one of its
	 * session has yet to begin that wait: the writes queued now that it will wait for once it begins are waited for
	 * here as they are, and not the earlier release's lease work. A write it fences that is queued after this returns
	 * sends the drain round again ({@link fencesWrites}).
	 */
	async fencedWritesSettled(path?: string): Promise<void> {
		const seen = new Set<Promise<void> | ((key: string) => boolean)>();
		const settle = this.#exitSettle;
		for (;;) {
			const waits = this.#owedFor(path).flatMap(({ writes, queuedFences }): Promise<void>[] => {
				if (writes) {
					if (seen.has(writes)) return [];
					seen.add(writes);
					return [writes];
				}
				if (!queuedFences || !settle || seen.has(queuedFences)) return [];
				seen.add(queuedFences);
				return [settle([], queuedFences)];
			});
			if (waits.length === 0) return;
			await Promise.allSettled(waits);
		}
	}

	/**
	 * Whether a release a drain of `path` waits for ({@link #owedFor}) waits for a write its lease fences now, or will
	 * once it begins, behind an earlier release of its session, for one of the write keys `queued` (queued now).
	 */
	fencesWrites(path: string | undefined, queued: readonly string[]): boolean {
		return this.#owedFor(path).some(
			({ writes, queuedFences }) =>
				writes !== undefined || (queuedFences !== undefined && queued.some(queuedFences)),
		);
	}

	/**
	 * How many times this store took a claim from no reference so far: a drain reads it as it begins
	 * ({@link claimedSince}).
	 */
	get claimsTaken(): number {
		return this.#claimsTaken;
	}

	/**
	 * Whether a claim this store holds now fences `path`, the claim that holds it or its session's lease by key
	 * ({@link sessionLeaseId}), and was taken after this store had taken `since` claims ({@link claimsTaken}): a
	 * write queued on such a path is that claim's, which its own release waits for. A write under a claim held from
	 * before is not.
	 */
	claimedSince(path: string, since: number): boolean {
		const leaseId = this.#leasedPaths.get(path)?.sessionId ?? sessionLeaseId(path);
		const claim = leaseId === undefined ? undefined : this.#leases.get(leaseId);
		return claim !== undefined && claim.takenSeq > since;
	}

	/**
	 * The releases in flight ({@link #releases}) and the late deletes ({@link #lateDeletes}) a drain of `path` waits
	 * for, or all of them for no path: each of a lease that held `path` when its release began, by the key the
	 * server compares it by ({@link pathKey}), and each of the lease that fences `path` by its key alone, as #fencesOf
	 * finds it (a subagent transcript under the session's artifacts directory). Another lease's is not waited for: a
	 * session's close drains its own path, and another session's stalled attempt blocks nobody but the session it
	 * names. `late` marks a delete of a row an attempt the reply bound gave up on may have committed, `waiting` one
	 * whose session has such an attempt still in flight. A late delete registered for a claim whose statement then
	 * answered waits for nothing: its release's own delete is what is still running, and is said as that. `writes`
	 * is a release's wait for the writes its lease fences, once it began, and `queuedFences` the write keys it will
	 * wait for once it begins, until then ({@link LeaseReleaseRecord.fencing}).
	 */
	#owedFor(path: string | undefined): Array<{
		sessionId: string;
		settled: Promise<void>;
		paths: ReadonlySet<string>;
		late: boolean;
		waiting: boolean;
		writes?: Promise<void>;
		queuedFences?: (key: string) => boolean;
	}> {
		const owed = [
			...[...this.#releases].map(({ sessionId, settled, paths, late, fencing }) => ({
				sessionId,
				settled,
				paths,
				late,
				waiting: false,
				writes: fencing.writes,
				queuedFences: fencing.queuedFences,
			})),
			...[...this.#lateDeletes].map(([settled, held]) => ({
				...held,
				settled,
				late: true,
				waiting: this.#abandonedClaims.has(held.sessionId),
			})),
		];
		if (path === undefined) return owed;
		const leaseId = this.#leasedPaths.get(path)?.sessionId ?? sessionLeaseId(path);
		return owed.filter(release => release.sessionId === leaseId || this.#holdsKey(release.paths, path));
	}

	/**
	 * The settling of each claim release in flight a drain of `path` waits for ({@link #owedFor}), without the late
	 * deletes: a session's close waits for these with no bound, and a late delete may wait for an attempt as long as
	 * the lease's expiry. Its bounded drain of each path waits for those ({@link drainSettled}).
	 */
	releasesCovering(path: string): Promise<void>[] {
		return this.#owedFor(path)
			.filter(release => !release.late)
			.map(release => release.settled);
	}

	/**
	 * The key the server compares `path` by, as a primary key of the session table: on MySQL and MariaDB
	 * `utf8mb4_bin` is PAD SPACE, so trailing spaces do not count and `"x "` names the row `"x"` names. Both
	 * other dialects compare a key exactly.
	 */
	pathKey(path: string): string {
		return this.#adapter === "mysql" ? path.replace(/ +$/u, "") : path;
	}

	/** Whether `paths` holds `path` by the key the server compares it by ({@link pathKey}). */
	#holdsKey(paths: Iterable<string>, path: string): boolean {
		const key = this.pathKey(path);
		for (const held of paths) if (this.pathKey(held) === key) return true;
		return false;
	}

	/**
	 * What {@link SqlSessionStorage.drain} waits for: the same releases and late deletes ({@link releasesSettled}),
	 * until `until`, one bound for the whole drain however many rounds it makes. A delete still waiting for an
	 * attempt the reply bound gave up on runs on after this returns, and the exit release covers it, so one stalled
	 * reply stops no later work of the session that drained. Each session whose release or delete is still running
	 * then is said here, once per drain (`said`), so a wait this did not finish is never silent.
	 */
	async drainSettled(path: string | undefined, until: number, said: Set<string>): Promise<void> {
		const leftMs = until - performance.now();
		if (leftMs > 0 && (await withinBound(this.releasesSettled(path), leftMs)) !== "timeout") return;
		const owed = this.#owedFor(path).sort((a, b) => Number(b.waiting) - Number(a.waiting));
		for (const { sessionId, waiting } of owed) {
			if (said.has(sessionId)) continue;
			said.add(sessionId);
			logger.warn(
				waiting
					? "SqlSessionStorage drained with a session lease of a claim attempt that has not ended"
					: "SqlSessionStorage drained with a session lease whose release has not finished",
				{ sessionId, boundMs: LEASE_RELEASE_BOUND_MS + LEASE_RELEASE_GRACE_MS },
			);
		}
	}

	/** Whether this store's claim on the lease `leaseId` (see {@link sessionLeaseId}) is lost to another holder. */
	claimLost(leaseId: string): boolean {
		return this.#leases.get(leaseId)?.state === "lost";
	}

	/** The process that holds `sessionId`'s lease now, as its row names it, marked `expired` when its heartbeat expired. */
	async claimHolder(sessionId: string): Promise<SessionClaimHolder | undefined> {
		try {
			const opening = this.#pendingOpen();
			if (opening) await opening;
			const [row] = await this.#probeLease(sessionId);
			if (!row) return undefined;
			const holder: SessionClaimHolder = { host: row.host, pid: rowNumber(row.pid) };
			if (rowNumber(row.stale) === 1) holder.expired = true;
			return holder;
		} catch (err) {
			logger.debug("SqlSessionStorage could not read a session lease", { sessionId, error: toError(err).message });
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
				lease = tryAcquireSessionLock(key);
			} catch (err) {
				// As a file claim that cannot be probed: counts as held, guards nothing.
				logger.debug("SqlSessionStorage could not take a session lock", { sessionId, error: toError(err).message });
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

	/**
	 * Whether `claim` holds its session, running its claim statement first when it has not answered. A statement started
	 * here waits for a lock no later than `until`.
	 */
	#ensureClaimed(claim: LeaseClaim, until = Number.POSITIVE_INFINITY): Promise<boolean> {
		if (claim.state !== "pending") return Promise.resolve(claim.state === "held");
		claim.attempt ??= this.#runClaim(claim, until).then(
			held => {
				if (claim.state === "pending") {
					claim.heldRound = this.#heartbeatRound;
					if (held) claim.state = "held";
					else this.#markLost(claim);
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
	 * Each session's claim attempt that its reply bound gave up on, until that attempt ends, with the error its claim
	 * failed with (see #runClaim). Keyed by the session, not by the claim: a claim made anew for the session (one
	 * released and claimed again, a retry with a claim of its own) would wait behind the same locks.
	 */
	readonly #abandonedClaims = new Map<string, AbandonedAttempt>();

	/**
	 * Run `claim`'s statement: `false` when one of its paths holds another
	 * session (marked `foreign`), else insert the lease row or take it over
	 * when its heartbeat expired or this store holds it. A SQLite claim holds
	 * its OS lock already. PostgreSQL tries the session's exclusive advisory
	 * lock, retries a busy lock in a new transaction, and only runs the upsert
	 * after acquiring the lock. MySQL locks the row in a transaction, since it assigns `ON DUPLICATE KEY UPDATE` values left
	 * to right and could not test the old holder after replacing it. Every
	 * lock wait is bounded (the claim's `lockBoundMs`, see
	 * {@link LEASE_CLAIM_LOCK_BOUND_MS}, `until`, and for an acquire's first
	 * statement its `lookupBy`), from once the store is open: a claim that
	 * waited that long behind another transaction (the holder's write in
	 * flight) is refused, the session held by that process, unless the row
	 * names this holder (see {@link #claimLockedOut}). Every wait of a claim
	 * that writes a lease row, from the release of the session's previous
	 * claim to its `COMMIT`'s answer, ends by the later of that lock deadline
	 * and the attempt's start, and the reply's grace (see
	 * {@link LeaseReplyBound}): a lock wait the server does not bound itself
	 * (MySQL's lease `INSERT` behind a gap lock, on a client without
	 * `reserve()`) ends there too, and an
	 * attempt that starts near or past its deadline still tries each lock
	 * once, as without the bound, with the reply's grace for its answers. Its
	 * statements, its header reads up to its write of the lease row, go out
	 * only until the later of that deadline and a second from its start
	 * ({@link LEASE_CLAIM_SEND_FLOOR_MS}); one due after that is not sent, and
	 * the attempt ends as {@link LeaseWaitOver}: an acquire's claim is refused
	 * then and left unanswered for another caller of this store that shares
	 * it, and a write's own claim is refused as one the bound gave up on. An
	 * acquire's attempt that the bound gives up on before it sent its write of
	 * the lease row ends the same way, with the lock contention it met: it
	 * left the row as it was, and sends nothing more. While any other attempt
	 * the bound gave up on still runs, a claim of its session fails at once
	 * with that attempt's error, since it would wait behind the same locks.
	 * The bound and the end of the sends leave out each stall of this
	 * process's event loop (see {@link LeaseReplyBound}); the lock deadline
	 * does not, so a stall that outlasts it leaves each lock one try. A claim
	 * whose answer this store read only once the claim's validity had ended
	 * is not held on that answer (see {@link #claimAnsweredLapsed}).
	 */
	async #runClaim(claim: LeaseClaim, until: number): Promise<boolean> {
		const behind = this.#abandonedClaims.get(claim.sessionId);
		if (behind) throw behind.error;
		// An acquire's deadline is its claim's first statement's alone: a later run of the statement (a write's) runs
		// under its own `until` (see LeaseClaim.lookupBy).
		const { lookupBy } = claim;
		claim.lookupBy = undefined;
		// A store that opens on its first use opens first, outside the claim's bound: that open is the store's
		// start-up (its schema statements), which every first use waits for, and no lock wait behind another
		// holder. On a loaded server its CREATE TABLEs alone can take longer than the bound.
		const opening = this.#pendingOpen();
		if (opening) await opening;
		const started = performance.now();
		const deadline = Math.min(started + claim.lockBoundMs, until, lookupBy ?? Number.POSITIVE_INFINITY);
		const lease = this.#q.lease;
		// SQLite's claim holds its OS lock already and writes no lease row: it reads the headers alone, as any read.
		if (!lease) return this.#claimHeads(claim, undefined);
		// The claim names itself in the row each of its attempts writes: a release deletes only a row of its claim,
		// whichever attempt wrote it last, and the late delete of an attempt given up on only a row its claim wrote
		// (see LeaseClaim.incarnation).
		claim.incarnation ||= randomBytes(16).toString("hex");
		const values: ClaimValues = {
			sid: claim.sessionId,
			holder: this.#holder,
			host: os.hostname(),
			pid: process.pid,
			claim: claim.incarnation,
		};
		// The release of the session's previous claim, the header reads, the lease statements and the COMMIT: all of
		// them under the claim's one bound, from the later of the lock deadline and the attempt's start. A bound from
		// the deadline alone would give an attempt started near `until` less than the reply's grace for all its round
		// trips, and one started past it none, so the write would fail as an outage where its lock wait's refusal is
		// due. A bound from the start plus `lockBoundMs` would let MySQL's lease INSERT, whose own wait for a gap lock
		// follows the bound (see #mysqlClaimWork), wait and land past `until`. Its sends stop by the later of the
		// deadline and a second from the start (LEASE_CLAIM_SEND_FLOOR_MS), which never comes after the bound gives up.
		const bound = new LeaseReplyBound(Math.max(deadline, started), "session claim", {
			sendBy: Math.max(deadline, started + LEASE_CLAIM_SEND_FLOOR_MS),
		});
		const work = (async () =>
			(await this.#claimHeads(claim, bound)) && this.#claimRow(claim, lease, values, deadline, bound))();
		const held = await bound.run(work).catch((err: unknown) => {
			// An acquire's attempt that the bound gave up on before it sent its write of the lease row left that row as it
			// was, and sends nothing more (the bound closed its connection, and on MySQL ended its statement on the
			// server): it ends as one whose sends ran out, its claim left unanswered for a write that shares it to run
			// again under its own deadline (see #awaitClaims), with the lock contention it met. No later claim of the
			// session fails for it: nothing of it can write the row.
			if (lookupBy !== undefined && bound.abandoned && !bound.wrote) {
				throw new LeaseWaitOver(err instanceof LeaseReplyTimeout && err.lockedOut);
			}
			// A write's own attempt whose sends ran out is refused as one the bound gave up on: only an acquire's
			// attempt leaves its claim unanswered for a write to run again (see #awaitClaims).
			if (err instanceof LeaseWaitOver && lookupBy === undefined) {
				throw new LeaseReplyTimeout("the session claim did not answer within its bound");
			}
			if (bound.abandoned) {
				const entry: AbandonedAttempt = {
					ended: work.then(
						() => undefined,
						() => undefined,
					),
					error: err,
					incarnation: values.claim,
					leftToClaim: false,
				};
				this.#abandonedClaims.set(claim.sessionId, entry);
				void entry.ended.then(() => {
					if (this.#abandonedClaims.get(claim.sessionId) === entry) this.#abandonedClaims.delete(claim.sessionId);
				});
			}
			throw err;
		});
		// A stall the bound left out, or a lease shorter than the bound, can bring the answer past the claim's validity.
		if (!held || performance.now() < claim.validUntil) return held;
		return this.#claimAnsweredLapsed(claim);
	}

	/**
	 * A claim whose answer this store read only once the claim's validity had ended ({@link LeaseClaim.validUntil},
	 * counted from before its write was sent): a stall of this process that its bound left out held the answer up (see
	 * {@link LeaseReplyBound}), or the lease is shorter than the claim's bound. The row it wrote may have expired on the
	 * database clock since, and another holder taken it over, so the claim is not held on that answer. On PostgreSQL it
	 * is confirmed as a lapsed claim is ({@link #refreshUnderClaimLock}, under the strict bound of a lease
	 * confirmation): held when its row still names this store and the confirmation's own answer came within the
	 * validity it renewed, lost when the row is gone or names another holder. A confirmation answered past that validity
	 * (its row may have expired again meanwhile), or one that fails (its lock stayed busy, its bound gave up, the server
	 * erred), refuses the claim as one whose bound gave up ({@link LeaseReplyTimeout}): an acquire is never handed a claim
	 * nothing proved. MySQL has no lock of the session to confirm under, and the claim is refused that way at once. Its
	 * row names this store's lease token: an acquire's refusal releases it, and the release's delete names that token,
	 * so another holder's row is left as it is; a write's own claim stays unanswered, and a later claim of the session
	 * takes the row again under a bound of its own. A row that no release deletes lapses by its own heartbeat time:
	 * nothing renews it, since the heartbeat beats held claims alone.
	 */
	async #claimAnsweredLapsed(claim: LeaseClaim): Promise<boolean> {
		if (!this.#q.lease?.claimLock) {
			throw new LeaseReplyTimeout("the session claim answered only after its lease's validity had ended");
		}
		try {
			await this.#refreshUnderClaimLock(claim);
		} catch (err) {
			throw new LeaseReplyTimeout(
				`the session claim answered only after its lease's validity had ended, and its confirmation failed: ${toError(err).message}`,
			);
		}
		if (claim.state !== "pending") return false;
		if (claim.lapsed || performance.now() >= claim.validUntil) {
			throw new LeaseReplyTimeout(
				"the session claim answered only after its lease's validity had ended, and its confirmation only after the validity it renewed",
			);
		}
		return true;
	}

	/**
	 * The header reads of {@link #runClaim}, after the release of the session's previous claim: `false` when one of
	 * `claim`'s paths holds another session (marked `foreign`). Under `bound`, nothing is sent once the bound gave up,
	 * or once the claim's sends are over ({@link LeaseReplyBound.sending}), checked again right before each read: on
	 * PostgreSQL, MySQL and MariaDB each read runs on a connection the store reserved, which the bound checks once the
	 * pool gave it, before anything is sent on it (one that comes after the sends goes back unused), and closes when
	 * it gives up (see {@link #read}).
	 */
	async #claimHeads(claim: LeaseClaim, bound: LeaseReplyBound | undefined): Promise<boolean> {
		await claim.after;
		for (const file of claim.paths.keys()) {
			bound?.sending();
			const [head] = await this.readSlices(
				file,
				SESSION_HEADER_PREFIX_BYTES,
				0,
				false,
				bound
					? connection => {
							bound.sending();
							return bound.start(connection);
						}
					: undefined,
				// And again right before the read goes out: on PostgreSQL its transaction's BEGIN answers first.
				bound ? () => bound.sending() : undefined,
			).catch((err: unknown) => {
				// A read the claim's sends no longer allowed ends the attempt. On PostgreSQL only a path with no session
				// row yet has no header; any other failed read fails the claim.
				if (err instanceof LeaseWaitOver || (this.#adapter === "postgres" && !isEnoent(err))) throw err;
				return [""];
			});
			bound?.check();
			const id = sessionHeaderIdInPrefix(head ?? "");
			if (id !== undefined && id !== (claim.headers.get(file) ?? claim.sessionId)) {
				claim.foreign = true;
				return false;
			}
		}
		return true;
	}

	/** The lease statements of {@link #runClaim}, under `bound`; their lock waits end by `deadline`. */
	async #claimRow(
		claim: LeaseClaim,
		lease: LeaseQueries,
		values: ClaimValues,
		deadline: number,
		bound: LeaseReplyBound,
	): Promise<boolean> {
		let sentAt = performance.now();
		let held = false;
		const { claimLock } = lease;
		try {
			if (claimLock) {
				const answer = await this.#underClaimLock(claimLock, lease.claim, values, deadline, bound);
				// The session's advisory lock was busy at each try until the claim's bound ran out: another claim of the
				// session in flight, or a write made without its claim (one a process that died left open on the server,
				// say) holds it. That is lock contention, as a lock timeout on the row is.
				if (!answer) return await this.#claimLockedOut(claim, new Error(SESSION_LOCK_BUSY), bound);
				({ sentAt, wrote: held } = answer);
			} else {
				for (let attempt = 1; ; attempt++) {
					try {
						// A refused lock read throws the transaction away and runs it again within the claim's bound.
						await retryLockRefusals(Math.max(0, deadline - performance.now()), async () => {
							held = await this.#mysqlClaimRow(lease, values, bound).catch((err: unknown) => {
								// A refused lock is lock contention: a give-up after it says so (LeaseReplyBound.contended).
								if (isLockTimeoutError(err)) bound.contended();
								throw err;
							});
						});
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
			if (!isLockTimeoutError(err)) throw err;
			// Another transaction holds the lease row (or the session's lock) for longer than a claim waits.
			return this.#claimLockedOut(claim, err, bound);
		}
		if (held) claim.validUntil = sentAt + this.#expiryMs - this.#heartbeatMs;
		return held;
	}

	/**
	 * One MySQL claim attempt of {@link #claimRow}. Where the client reserves connections, the attempt runs on
	 * one of its own, whose server thread it reads first, and every statement of its transaction carries a comment
	 * of its own (the attempt's token), its `START TRANSACTION`, its lease statements, its `COMMIT` and its
	 * `ROLLBACK`: the bound holds that connection, so an attempt the bound gives up on has it closed, and whichever
	 * of those statements the server still runs on that thread is ended there ({@link endAbandonedClaim}). A
	 * close alone ends a transaction only while the server is idle in it: a statement the server is still
	 * running (an `INSERT` waiting for a lock, or a `COMMIT` waiting for the commit lock) runs on with the row's
	 * lock held until it ends. On MySQL the lease row's `INSERT` runs under the session's own row-lock wait
	 * (`innodb_lock_wait_timeout`), set right before it to end before the bound gives up and set back to the
	 * session's value right after it, so the server refuses an insert that a lock outlasts (errno 1205), lock
	 * contention, before the bound ends it (see {@link #mysqlClaimWork}); a connection whose value was not set back
	 * is closed.
	 */
	async #mysqlClaimRow(lease: LeaseQueries, values: ClaimValues, bound: LeaseReplyBound): Promise<boolean> {
		// A connection that comes once the claim's sends are over could send nothing: the attempt ends then, as a try
		// not sent (see retryLockRefusals), and the connection goes back to the pool when it comes. The end of the sends
		// is read anew: a stall of this process moves it (see LeaseReplyBound).
		const connection = await beforeDeadline(
			this.#reserveMysql(),
			() => bound.sendBy,
			late => late.release(),
		);
		if (connection === PAST_DEADLINE) throw new LeaseWaitOver();
		let ended: (() => void) | undefined;
		let broken = false;
		let held = false;
		// While the session's `innodb_lock_wait_timeout` is the claim's own, not set back yet.
		let rowWaitSet = false;
		try {
			let thread: number | undefined;
			let begun = false;
			const token = `omp-claim-${randomBytes(12).toString("hex")}`;
			// Every statement sent once the transaction may begin carries the token, so the process list ties
			// whichever one the server still runs to this attempt. Each goes with its values written into its text
			// and no parameters, so the driver sends it over the text protocol: a statement with parameters is
			// prepared on the server, and one of a text no attempt sends again would stay there while the pooled
			// connection lives, two more for each attempt, which `max_prepared_stmt_count` counts for every client
			// of the server (see {@link mysqlTextStatement}).
			const tagged: SqlSessionStorageTransaction = {
				unsafe: (query, params) => connection.unsafe(mysqlTextStatement(`${query} /* ${token} */`, params)),
			};
			// MySQL's insert waits for a lock under the session's `innodb_lock_wait_timeout` alone (`SET_VAR` refuses
			// it), which this attempt sets for its insert and sets back to the value it read; MariaDB's insert
			// bounds its own wait (`insertWithin`).
			const underRowWait =
				this.#mysqlLocks === "mysql"
					? async (seconds: number, insert: () => Promise<void>): Promise<void> => {
							bound.sending();
							const [before] = (await tagged.unsafe(
								"SELECT @@SESSION.innodb_lock_wait_timeout AS row_wait",
							)) as Array<{ row_wait?: unknown }>;
							bound.check();
							const rowWait =
								typeof before?.row_wait === "number" ||
								typeof before?.row_wait === "string" ||
								typeof before?.row_wait === "bigint"
									? rowNumber(before.row_wait)
									: Number.NaN;
							if (!Number.isSafeInteger(rowWait) || rowWait < 1) {
								throw new Error(
									`SqlSessionStorage: the session's innodb_lock_wait_timeout read answered ${JSON.stringify(String(before?.row_wait))}`,
								);
							}
							bound.sending();
							rowWaitSet = true;
							await tagged.unsafe(`SET SESSION innodb_lock_wait_timeout = ${seconds}`);
							bound.check();
							await insert();
							bound.check();
							await tagged.unsafe(`SET SESSION innodb_lock_wait_timeout = ${rowWait}`);
							rowWaitSet = false;
						}
					: undefined;
			// Checked once the pool gave the connection, before anything is sent on it. A transaction the bound
			// gives up on once it has begun is also ended on the server, where its thread runs one of its statements.
			ended = bound.start(connection, () =>
				begun ? this.endAbandonedClaim(values.sid, thread, token, values.holder) : undefined,
			);
			try {
				// Nothing goes out once the claim's sends are over, should the connection have come at their end.
				bound.sending();
				const [row] = (await connection.unsafe("SELECT CONNECTION_ID() AS id")) as Array<{ id: unknown }>;
				const id =
					row?.id === undefined || row.id === null ? Number.NaN : rowNumber(row.id as number | string | bigint);
				thread = Number.isSafeInteger(id) && id > 0 ? id : undefined;
				// No claim statement goes out once the claim's sends are over (see LeaseReplyBound.sending).
				bound.sending();
				begun = true;
				await tagged.unsafe("START TRANSACTION");
				bound.check();
			} catch (err) {
				// A connection on which no transaction began goes back to the pool.
				if (begun || !(err instanceof LeaseWaitOver)) broken = true;
				throw err;
			}
			try {
				held = await this.#mysqlClaimWork(tagged, lease, values, bound, underRowWait);
				// The bound runs on to the COMMIT's answer: an attempt it gave up on has this connection closed.
				await tagged.unsafe("COMMIT");
			} catch (err) {
				try {
					await tagged.unsafe("ROLLBACK");
				} catch {
					broken = true;
				}
				throw err;
			}
		} finally {
			ended?.();
			// A connection the bound closed, or one whose transaction could not be rolled back, or whose
			// `innodb_lock_wait_timeout` is still the claim's, never goes back to the pool: the pool opens another in
			// its place.
			try {
				if (broken || bound.abandoned || rowWaitSet) await connection.close();
				else await connection.release();
			} catch {
				// A connection the bound already closed answers neither; the pool opens another in its place.
			}
		}
		return held;
	}

	/**
	 * End on the server a MySQL claim attempt the reply bound gave up on, and read that it ended. Every statement
	 * of the attempt's transaction, its `COMMIT` included, carries `token` in a comment that no other statement
	 * carries, so the process list ties a statement to the attempt. `KILL CONNECTION` goes to `thread`, the
	 * attempt's own server thread as its connection read it, only while that thread runs a statement carrying
	 * `token`: it rolls the attempt's transaction back and frees the lease row's lock even while the server still
	 * runs that statement, and a thread id alone, which another connection may hold, is never killed. The attempt
	 * has ended once a read made after the KILL returned (it ended the thread, or found it gone) lists no statement
	 * carrying `token`, within {@link LEASE_RELEASE_BOUND_MS}. A read before that confirms nothing: a statement
	 * sent before the close can still start on the server after it. So where no KILL returned (no statement of the
	 * attempt was seen running on its thread: idle in its transaction, which the close ends, or a statement not
	 * started yet), or the kill or a read was refused or unanswered, or a statement carrying `token` is still
	 * listed at the bound, on the thread or on any other, the row's lock may still be held: the store logs that
	 * with the session, its lease table and this store's holder token, and answers the words the caller's
	 * rejection adds (see {@link LeaseReplyBound.run}). It also answers whether the statement the KILL ended
	 * waited for a lock: its state names one ({@link SERVER_LOCK_WAIT_STATE}), or, where the store may read
	 * `information_schema.INNODB_TRX` (the PROCESS privilege), its transaction's state is `LOCK WAIT`. A claim's insert
	 * behind an InnoDB lock seldom gets this far: the server refuses it first (see {@link #mysqlClaimWork}).
	 */
	async endAbandonedClaim(
		sessionId: string,
		thread: number | undefined,
		token: string,
		holder: string,
	): Promise<AbandonedClaimEnd> {
		// The reads name the token reversed, so that no read's own text carries it.
		const carrying = `LOCATE(REVERSE('${[...token].reverse().join("")}'), INFO) > 0`;
		// Whether a KILL of the attempt's thread returned: it ended that thread, or the thread had ended already.
		let killed = false;
		// Whether the attempt's statement waited for a lock the server names as the KILL went (see AbandonedClaimEnd).
		let lockWait = false;
		const ended = async (): Promise<boolean> => {
			const until = performance.now() + LEASE_RELEASE_BOUND_MS;
			// One connection for the reads and the KILL: the KILL goes at once after the read that saw the attempt, to
			// the server whose process list that read listed, and never waits behind the pool's other work.
			const control = await this.#reserveMysql();
			const on: SqlSessionStorageTransaction = control;
			const count = async (where: string): Promise<number | undefined> => {
				const rows = (await on.unsafe(
					`SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE ${where}`,
				)) as Array<{ n: unknown }>;
				const listed = rows[0]?.n;
				return listed === undefined || listed === null ? undefined : rowNumber(listed as number | string | bigint);
			};
			let clean = true;
			try {
				for (;;) {
					// Read each time: a statement sent before the close can start on the server after any read. A read
					// that answered past the bound kills nothing: what it listed is that old.
					if (thread !== undefined && !killed) {
						const [running] = (await on.unsafe(
							`SELECT STATE AS state FROM information_schema.PROCESSLIST WHERE ID = ${thread} AND ${carrying}`,
						)) as Array<{ state: unknown }>;
						if (running && performance.now() < until) {
							// The state the statement waited in as the KILL went: a lock the server names is contention.
							lockWait = typeof running.state === "string" && SERVER_LOCK_WAIT_STATE.test(running.state);
							if (!lockWait) {
								// So is an InnoDB lock wait (an INSERT behind another transaction's gap lock), which names no
								// state of its own: the thread's transaction says so. Reading it needs the PROCESS privilege;
								// without that, or its answer, no lock wait is known.
								const [trx] = (await on
									.unsafe(
										`SELECT trx_state AS state FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = ${thread}`,
									)
									.catch(() => [])) as Array<{ state: unknown }>;
								lockWait = trx?.state === "LOCK WAIT";
							}
							try {
								await on.unsafe(`KILL CONNECTION ${thread}`);
							} catch (err) {
								// 1094 (unknown thread): the connection ended before the kill reached it.
								if (!(err instanceof Error && "errno" in err && err.errno === 1094)) throw err;
							}
							killed = true;
						}
					}
					// Only once the KILL returned: nothing can start on the thread after that, so a read that lists no
					// statement of the attempt then means it ended.
					if (killed && (await count(`ID <> CONNECTION_ID() AND ${carrying}`)) === 0) return true;
					if (performance.now() >= until) return false;
					await Bun.sleep(KILL_CONFIRM_POLL_MS);
				}
			} catch (err) {
				clean = false;
				throw err;
			} finally {
				try {
					if (clean) await control.release();
					else await control.close();
				} catch {
					// The pool opens another connection in its place.
				}
			}
		};
		let confirmed = false;
		let error: unknown;
		try {
			const outcome = ended().then(
				done => {
					confirmed = done;
				},
				(err: unknown) => {
					error = err;
				},
			);
			await withinBound(outcome, LEASE_RELEASE_BOUND_MS + LEASE_RELEASE_GRACE_MS);
		} catch (err) {
			error = err;
		}
		if (confirmed) {
			logger.debug("SqlSessionStorage ended a claim attempt its bound gave up on", {
				sessionId,
				holder,
				thread,
				killed,
				lockWait,
			});
			return { unconfirmed: undefined, lockWait };
		}
		logger.warn(
			"SqlSessionStorage could not confirm that the server ended a claim attempt its bound gave up on; the session's lease row lock may still be held",
			{
				sessionId,
				leaseTable: this.#leaseTable,
				holder,
				thread,
				killed,
				...(error === undefined ? {} : { error: toError(error).message }),
			},
		);
		return {
			unconfirmed: `the lease row lock of session ${sessionId} may still be held: the server's end of the attempt could not be confirmed`,
			lockWait,
		};
	}

	/**
	 * The statements of one MySQL claim attempt, on `executor`: whether this store now holds the lease row. Where
	 * the client reserves connections, `executor` adds the attempt's token to each (see {@link #mysqlClaimRow}). A
	 * lease row that exists is locked by the read, which takes the session's lock. Where there is none, the read
	 * takes only a gap lock, which other transactions' gap locks do not exclude: the `INSERT` takes the lock, and
	 * waits for theirs. That wait ends {@link CLAIM_LOCK_WAIT_MARGIN_MS} before the bound gives up on the wall clock
	 * ({@link LeaseReplyBound.wallGiveUpAt}: a stall of this process that the bound leaves out does not lengthen a lock
	 * wait), in whole seconds (at least one, so an insert that a stall delayed past that time still tries its lock
	 * once): on MariaDB by the insert's own bound (`insertWithin`), on MySQL by `underRowWait`, the
	 * session's `innodb_lock_wait_timeout` around the insert, on the attempt's own connection. The
	 * server then refuses the insert (errno 1205), lock contention whatever the store may read of the wait as the
	 * bound ends an attempt (see {@link endAbandonedClaim}). The claim holds the session's lock only once its
	 * insert answered: an earlier refusal stands until then ({@link LeaseReplyBound.lockTaken}).
	 */
	async #mysqlClaimWork(
		executor: SqlSessionStorageTransaction,
		lease: LeaseQueries,
		values: ClaimValues,
		bound: LeaseReplyBound,
		underRowWait?: (seconds: number, insert: () => Promise<void>) => Promise<void>,
	): Promise<boolean> {
		bound.sending();
		const [row] = (await this.#lockingRead(executor, "lock", values)) as LeaseLockRow[];
		// A read that answered past the bound sends nothing more: its transaction rolls back.
		bound.check();
		if (row && row.holder !== this.#holder && rowNumber(row.stale) !== 1) return false;
		if (row) {
			bound.lockTaken();
			// Nor does one that answered once the claim's sends were over: the lease row is not written.
			bound.writing();
			await run(executor, lease.take, values);
		} else {
			const seconds = Math.max(
				1,
				Math.floor((bound.wallGiveUpAt - CLAIM_LOCK_WAIT_MARGIN_MS - performance.now()) / 1000),
			);
			const insert = async (): Promise<void> => {
				bound.writing();
				await run(
					executor,
					this.#mysqlLocks === "mariadb" && lease.insertWithin ? lease.insertWithin(seconds) : lease.insert,
					values,
				);
			};
			if (underRowWait) await underRowWait(seconds, insert);
			else await insert();
			bound.lockTaken();
		}
		bound.check();
		return true;
	}

	/**
	 * PostgreSQL: run `write`, a statement that writes the lease row of `@sid`, in a transaction that holds the
	 * session's advisory lock exclusively. A busy lock is tried again in a new transaction until `deadline`, which also
	 * bounds the statement's wait for the row. Answers when the statement was sent and whether it wrote the row, or
	 * `undefined` when the advisory lock stayed busy. Under `bound` (a claim's), each attempt's connection is checked
	 * once the pool gave it and closed when the bound gives up, and nothing more is sent after a statement answered
	 * past it: the attempt rolls back, up to its `COMMIT`'s answer. Nor is anything sent once the claim's sends are
	 * over ({@link LeaseReplyBound.sending}): an attempt whose connection, lock's try or `SET LOCAL lock_timeout`
	 * answered after that sends nothing more, the write least of all; the first try throws {@link LeaseWaitOver}, and a
	 * later try ends as busy, since the lock was busy at a try until the sends ran out.
	 */
	async #underClaimLock(
		claimLock: Statement,
		write: Statement,
		values: StatementValues,
		deadline: number,
		bound?: LeaseReplyBound,
	): Promise<{ sentAt: number; wrote: boolean } | undefined> {
		let tried = false;
		do {
			const answer = await this.#postgres(
				"claim",
				"write",
				async transaction => {
					bound?.sending();
					const [row] = (await run(transaction, claimLock, values)) as Array<{ locked?: unknown }>;
					bound?.check();
					// The try answers one boolean row; anything else is no answer about the lock, never a busy one.
					if (typeof row?.locked !== "boolean") {
						throw new Error(`the session lock's try answered ${JSON.stringify(row ?? null)}`);
					}
					if (!row.locked) {
						// A busy lock is lock contention: a give-up after it says so (see LeaseReplyBound.contended).
						bound?.contended();
						return undefined;
					}
					bound?.lockTaken();
					// A claim writes no lease row once its sends are over (the lock's try answered late).
					bound?.sending();
					const left = Math.max(1, Math.ceil(deadline - performance.now()));
					await transaction.unsafe(`SET LOCAL lock_timeout = ${left}`);
					// Nor once the setting's answer came after them.
					bound?.writing();
					const sentAt = performance.now();
					const wrote = (await run(transaction, write, values)).length > 0;
					// The bound runs on to the COMMIT's answer: an attempt it gave up on rolls back here.
					bound?.check();
					return { sentAt, wrote };
				},
				undefined,
				undefined,
				undefined,
				bound ? connection => bound.start(connection) : undefined,
			).catch((err: unknown) => {
				if (tried && err instanceof LeaseWaitOver) return undefined;
				throw err;
			});
			if (answer) return answer;
			tried = true;
			// The busy attempt has committed without changing the lease. Sleep without a reservation.
			const left = deadline - performance.now();
			if (left <= 0) return undefined;
			await Bun.sleep(Math.min(NOWAIT_RETRY_MS, left));
		} while (performance.now() < deadline);
		return undefined;
	}

	/**
	 * Answer `claim`, whose statement waited past its lock bound because of `cause`, by the lease row, read without a
	 * lock. A row that names this holder keeps the session's id but admits no write: the lock can be that of a write
	 * without a claim, admitted while the row was expired and still to commit. So the claim stays unanswered (this throws
	 * {@link OwnLeaseLocked}) until its statement, which the next write runs again, takes the lock that such a write
	 * holds. A row that cannot be read leaves it unanswered too. A row the sweep may delete, another holder's row, and no
	 * row refuse it as contention (`lockedOut`).
	 *
	 * The read is the claim's last wait, and `bound` (the claim's) hands it the bound's give-up time
	 * ({@link LeaseReplyBound.lastWait}), and reports any give-up from here on as contention
	 * ({@link LeaseReplyBound.contended}): the read ends by then (see {@link #probeLeaseWithin}), which also has the
	 * server end it there, so it adds no time to a lock wait (whole seconds on MySQL) that already ran to the claim's
	 * deadline.
	 * A read held behind a lock on the lease table (DDL, `LOCK TABLE`) or a full pool would hold the claim past it. A read
	 * that the cutoff ends refuses the claim as contention ({@link LeaseWaitOver}, `lockedOut`): a lock held the session
	 * for the whole wait, and its holder cannot be named in time. The claim stays unanswered, so another caller of this
	 * store that shares it, whose own row the lock may hide, does not lose it.
	 */
	async #claimLockedOut(claim: LeaseClaim, cause: unknown, bound: LeaseReplyBound): Promise<boolean> {
		logger.debug("SqlSessionStorage claim waited past its lock bound", { sessionId: claim.sessionId });
		// A give-up from here on is lock contention too.
		bound.contended();
		const rows = await this.#probeLeaseWithin(claim.sessionId, bound.lastWait());
		if (!rows) {
			logger.debug("SqlSessionStorage refuses a claim whose lease row it could not read within its bound", {
				sessionId: claim.sessionId,
			});
			throw new LeaseWaitOver(true);
		}
		const [row] = rows;
		if (row?.holder === this.#holder && rowNumber(row.swept) !== 1) throw new OwnLeaseLocked(cause);
		claim.lockedOut = true;
		return false;
	}

	/**
	 * Mark `claim` lost, once, and tell every caller under it. A start that waits for a holder's row to expire asks again
	 * with a new claim each time, so a refusal of a claim that never held is no warning.
	 */
	#markLost(claim: LeaseClaim): void {
		if (claim.state === "lost") return;
		claim.refused = claim.state === "pending";
		claim.state = "lost";
		const details = { sessionId: claim.sessionId, leaseTable: this.#leaseTable };
		if (claim.foreign) logger.warn("Session path holds another session; not claimed", details);
		else if (claim.refused) logger.debug("Session held by another process; not claimed", details);
		else logger.warn("Session claim lost to another process", details);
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
	 * used to die of, with its own 500 ms idle bound against a client that
	 * was measured idle inside a transaction for as long as 9.707 s
	 * (INFRA-9191). It also holds the lease rows' locks for no longer than
	 * the server needs, so a write's fence waits no longer either. A session
	 * id no literal may hold ({@link LEASE_LITERAL_ID_RE}) is bound instead,
	 * in statements of their own, under the write opening's idle cap.
	 *
	 * The first update takes its rows `FOR UPDATE SKIP LOCKED`: a row another
	 * transaction holds (a write's fence under `FOR SHARE`, a claim, a
	 * release, a sweep) does not keep the beat from refreshing every other
	 * lease this store holds, which one blocking update did. The beat then
	 * waits for each row the first left behind that is at least
	 * {@link leaseSkipGraceMs} old, each in a transaction of its own
	 * ({@link #waitForLeaseRow}): a skipped row is this store's, but being
	 * this store's is not being fresh, and a holder must not be able to skip
	 * its way past its own expiry. A wait is a statement in flight, so it
	 * leaves that transaction nothing to be idle in; a wait that times out
	 * costs neither the first transaction's renewals, already committed, nor
	 * a loss it found, and the next beat waits again. The waits do not hold
	 * up the next beat's first pass, the only renewal of every row that is
	 * free: a wait can queue for a connection behind the pool's other work
	 * for longer than any bound of its own. A beat whose first pass finds an
	 * earlier beat's waits still in flight leaves its rows to a later beat.
	 *
	 * The read beside the updates, not their rows, says which claims are
	 * still held: only a claim the database no longer holds for this store is
	 * lost, and only a row an update refreshed carries its claim's validity
	 * forward. MySQL has read liveness that way all along, so the two dialects
	 * agree on which claims are lost. They do not agree on contention, and
	 * cannot: MySQL has no `SKIP LOCKED` here and no second pass, so one
	 * contended row makes its whole beat wait for InnoDB's own lock timeout
	 * and then advances every held row together.
	 *
	 * A beat whose transaction fails is a failed beat: it leaves every claim
	 * as it is until another database answer proves it held or lost, and says
	 * what it left. A transaction the server ended for idleness before it
	 * reached the server at all (a connection another client left poisoned)
	 * runs once more on a new connection, as every store transaction does;
	 * one whose connection ends in its one round trip does not, since its
	 * `COMMIT` went with it and whether the rows were refreshed is unknown.
	 * Its claims' validity counts from the beat's first send.
	 */
	async #beat(): Promise<void> {
		const lease = this.#q.lease;
		if (this.#beating || !lease) return;
		const live = [...this.#leases.values()].filter(claim => claim.state === "held");
		if (live.length === 0) return;
		this.#beating = true;
		// Whether this beat still holds `#beating`, and whether it holds `#leaseWaiting`: it hands the first back
		// before its waits, and a later beat may have taken it by its end.
		let beating = true;
		let waiting = false;
		const round = ++this.#heartbeatRound;
		const sentAt = performance.now();
		try {
			const values: Record<string, string> = { holder: this.#holder };
			for (const [index, claim] of live.entries()) values[`sid${index}`] = claim.sessionId;
			let refreshed: Array<{ session_id: string }>;
			let held: Array<{ session_id: string }>;
			const text =
				this.#adapter === "postgres"
					? lease.heartbeatText?.(
							this.#holder,
							live.map(claim => claim.sessionId),
						)
					: undefined;
			const skipping = lease.heartbeatSkipping;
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
			} else if (this.#adapter === "postgres" && skipping) {
				// A session id no literal may hold (see `heartbeatText`): the values are bound, in statements of
				// their own, so this beat has a moment between them. It sets no idle bound of its own; the write
				// opening's cap, which every other write of the store runs under, is the only one.
				[refreshed, held] = await this.#postgres("heartbeat", "write", async transaction => {
					await transaction.unsafe(`SET LOCAL lock_timeout = ${LEASE_HEARTBEAT_TRANSACTION_BOUND_MS}`);
					const updated = (await run(transaction, skipping(live.length), values)) as Array<{
						session_id: string;
					}>;
					const there = (await run(transaction, lease.heldBy(live.length), values)) as Array<{
						session_id: string;
					}>;
					return [updated, there];
				});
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
			// MySQL's update answers no rows and waits for every row it updates, so its read carries the validity
			// forward as well as the liveness.
			const fresh = new Set((this.#adapter === "mysql" ? held : refreshed).map(row => row.session_id));
			const alive = new Set(held.map(row => row.session_id));
			const validUntil = sentAt + this.#expiryMs - this.#heartbeatMs;
			const renew = (claim: LeaseClaim): void => {
				claim.lapsed ||= performance.now() > claim.validUntil;
				claim.validUntil = Math.max(claim.validUntil, validUntil);
			};
			const left: LeaseClaim[] = [];
			for (const claim of this.#leases.values()) {
				if (claim.state !== "held" || claim.heldRound >= round) continue;
				if (!alive.has(claim.sessionId)) this.#markLost(claim);
				else if (fresh.has(claim.sessionId)) {
					renew(claim);
					claim.waitStarved = 0;
				} else left.push(claim);
			}
			// The first pass has answered and its results are kept. From here the next tick may send its own: the
			// waits below can queue for a connection behind the pool's other work, which no bound of theirs covers,
			// and the next first pass, the only renewal of every row that is free, must not wait for them.
			this.#beating = false;
			beating = false;
			// Every row the first pass left behind is waited for in a transaction of its own, under one shared
			// budget of half a heartbeat interval counted from the beat's start. A free row never reaches here: the
			// first pass's FOR UPDATE SKIP LOCKED already refreshed it. A row here is one another writer holds,
			// briefly (its own content write's fence) or for good (a takeover in flight); waiting for it must not
			// delay the next beat. It does delay the rows behind it: at the deployed pool width one wait runs at a
			// time, so a wait that spends its bound holds up the rest of this beat's queue, which the next beat
			// tries again. The budget below, not per-row isolation, is what bounds that.
			//
			// The order is most-starved first, then soonest to lapse. A beat fits about `budget / bound`
			// full-length waits (ten at the default 10 s beat), and more when locks clear sooner, since a wait that
			// finds its lock already gone returns fast. When more rows are contended for a full wait's length than
			// that, a deadline-only order would give the same oldest rows every slot every beat, since a row that
			// keeps timing out never advances its `validUntil`, and a row past the tenth would never get a turn.
			// Counting the beats a row was left for want of budget and taking the most-starved first rotates the
			// attempts through the contended set. It is an order, not an extra wait, so it moves no cost. Whether a
			// row renews is not the order's to give: that needs its lock to clear during its attempt and a beat to
			// reach it before its expiry.
			//
			// Three things bound the waits whether they time out or succeed:
			// - At most `concurrency` waits run at once, derived from the pool: pool - 1, so a connection is
			//   always left for a content write. With the deployed pool of two that is one wait at a time, and a
			//   pool of one waits for no row: its rows are left to the first passes of later beats.
			// - No two beats wait at once: a beat whose first pass finds an earlier beat's waits still in flight
			//   (`#leaseWaiting`) leaves its rows to a later beat, so the limit above holds across beats too.
			// - Each wait's bound is the time left to the beat's budget, computed inside #postgres after it
			//   reserves a connection, so a wait queued behind the pool's other work counts that queue against
			//   its bound instead of starting a fresh one. A new wait starts only while the budget is left; one
			//   that queued for a connection until past the budget's end still sends its statement, with a bound
			//   of 1 ms, so it refreshes its row only if no other transaction holds it. A row the budget does not
			//   reach is left to the next beat, still owned.
			left.sort((one, other) => other.waitStarved - one.waitStarved || one.validUntil - other.validUntil);
			let waited = 0;
			let unreached = 0;
			const budgetEndsAt = sentAt + leaseWaitBudgetMs(this.#heartbeatMs);
			const poolMax =
				typeof this.#client.options.max === "number" && this.#client.options.max >= 1
					? Math.floor(this.#client.options.max)
					: 2;
			const concurrency = poolMax - 1;
			const queue = this.#leaseWaiting || concurrency < 1 ? [] : [...left];
			if (queue.length > 0) this.#leaseWaiting = waiting = true;
			else {
				// Left for want of a wait: each rises toward the front of a later beat's order.
				for (const claim of left) claim.waitStarved++;
				unreached = left.length;
			}
			const waitFor = async (claim: LeaseClaim): Promise<void> => {
				// It got its turn this beat, whatever the wait answers: it is no longer starved.
				claim.waitStarved = 0;
				try {
					if (await this.#waitForLeaseRow(lease, claim.sessionId, budgetEndsAt)) {
						renew(claim);
						waited++;
					}
				} catch (err) {
					logger.debug("SqlSessionStorage lease heartbeat could not wait for a row another writer held", {
						sessionId: claim.sessionId,
						error: toError(err).message,
						sqlstate: pgSqlstate(err),
					});
				}
			};
			const worker = async (): Promise<void> => {
				for (let claim = queue.shift(); claim !== undefined; claim = queue.shift()) {
					// A new attempt starts only while the beat's budget is left; one in flight finishes under its
					// own bound. A row not reached is left to the next beat.
					if (performance.now() >= budgetEndsAt) {
						// Left for want of budget: it rises toward the front of the next beat's order.
						claim.waitStarved++;
						unreached++;
						continue;
					}
					if (claim.state === "held") await waitFor(claim);
				}
			};
			await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
			if (left.length > 0) {
				logger.debug("SqlSessionStorage lease heartbeat met rows another transaction held", {
					left: left.length,
					renewed: waited,
					unreached,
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
						err =>
							logger.debug("SqlSessionStorage could not sweep expired leases", { error: toError(err).message }),
					)
					.finally(() => {
						this.#leaseSweeping = false;
					});
			}
		} catch (err) {
			// Nothing is marked lost here: a beat that did not answer proves nothing about who holds the rows.
			logger.debug("SqlSessionStorage lease heartbeat failed", {
				error: toError(err).message,
				sqlstate: pgSqlstate(err),
				claimsLeftHeld: live.length,
			});
		} finally {
			if (beating) this.#beating = false;
			if (waiting) this.#leaseWaiting = false;
		}
	}

	/**
	 * Refresh one lease row of this store that a beat's first pass left behind,
	 * waiting for the row's lock only while the row is at least
	 * {@link leaseSkipGraceMs} old (the statement's own `WHERE`, so a row
	 * another beat already refreshed is left alone). The lock bound is the time
	 * left to `deadlineAt` ({@link performance.now}), computed inside
	 * {@link #postgres} after it reserves its connection, never more than
	 * {@link LEASE_HEARTBEAT_TRANSACTION_BOUND_MS} and never less than 1: a
	 * wait queued behind the pool's other work counts that queue against its
	 * bound. It takes its connection as the first pass does, through
	 * {@link #postgres} as a `heartbeat` write. Answers whether the row was
	 * refreshed. One row to a transaction: a wait that times out throws, and
	 * commits nothing of another row; the rows behind it in the beat's queue
	 * are delayed by it at the deployed pool width, where one wait runs at a
	 * time.
	 */
	async #waitForLeaseRow(lease: LeaseQueries, sessionId: string, deadlineAt: number): Promise<boolean> {
		const bound = (): number =>
			Math.max(1, Math.min(LEASE_HEARTBEAT_TRANSACTION_BOUND_MS, Math.floor(deadlineAt - performance.now())));
		// Whether this id goes in as a literal (any valid bound answers the same): then the whole wait is one
		// round trip, and its bound is taken after reserve by the thunk below.
		if (lease.heartbeatWaitingText?.(this.#holder, [sessionId], LEASE_HEARTBEAT_TRANSACTION_BOUND_MS)) {
			const answers = await this.#postgres<readonly SqlSessionStorageResult[]>(
				"heartbeat",
				"write",
				undefined,
				() => lease.heartbeatWaitingText?.(this.#holder, [sessionId], bound()) ?? [],
			);
			return ((answers[1] ?? []) as unknown as unknown[]).length > 0;
		}
		// A session id no literal may hold: the values are bound, in two statements, and the bound is set inside
		// `work`, after reserve; the write opening's own cap bounds the small gap between them.
		const rows = await this.#postgres("heartbeat", "write", async transaction => {
			await transaction.unsafe(`SET LOCAL lock_timeout = ${bound()}`);
			return (await run(transaction, lease.heartbeatWaiting(1), {
				holder: this.#holder,
				sid0: sessionId,
			})) as unknown[];
		});
		return rows.length > 0;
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
		const opening = this.#pendingOpen();
		if (opening) await opening;
		const values = {
			sid: LEASE_SWEEP_MARKER,
			marker: LEASE_SWEEP_MARKER,
			holder: this.#holder,
			host: os.hostname(),
			pid: process.pid,
			// The marker is no claim's row: on MySQL and MariaDB `insert` and `take` write it with no claim token.
			claim: null,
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
				if (marker && rowNumber(marker.due) !== 1) return;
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
		if (!lease) throw new Error("SqlSessionStorage: a locking read of a lease without a lease table");
		if (this.#adapter === "mysql") return run(executor, this.#mysqlForms(lease)[which], values);
		if (which === "lock")
			throw new Error("SqlSessionStorage: PostgreSQL claims in one statement, with no lease lock");
		return run(executor, lease[which], values);
	}

	/** This MySQL-family server's lease locks; start-up refused a claiming store on a server that has none. */
	#mysqlForms(lease: LeaseQueries): NonNullable<LeaseQueries["nowait"]>[MysqlLockForm] {
		if (!this.#mysqlLocks || !lease.nowait) {
			throw new Error("SqlSessionStorage: a MySQL lease lock before start-up found how the server bounds one");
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
	 * included: `undefined` when the deadline passed before the read answered, or the server ended the read at its
	 * bound ({@link isStatementBoundEnd}). Nothing is sent once the deadline has passed: it is read again right before
	 * the read goes out, after the answer to the statement that sets the read's bound. That bound is what is left of
	 * the wait: on PostgreSQL `statement_timeout` in the read's own transaction; on MySQL and MariaDB the session's run
	 * time and wait for a metadata lock, the statement's preparation included, on a connection the read holds alone
	 * (see {@link #underSessionBounds}). When the deadline cuts the read, that connection is closed at once, so an
	 * answer the server or the network holds back keeps no connection from the pool, and it is never handed back. On
	 * PostgreSQL the read's connection, which `#postgres` reserves for it, goes back once the read's transaction ends,
	 * and is closed at the cutoff too.
	 */
	async #probeLeaseWithin(sessionId: string, deadline: number): Promise<LeaseProbeRow[] | undefined> {
		const lease = this.#q.lease;
		if (!lease) return [];
		const values = { sid: sessionId };
		const over = (): boolean => deadline - performance.now() <= 0;
		let gaveUp = false;
		let held: SqlSessionStorageReservedConnection | undefined;
		let reading: Promise<LeaseProbeRow[] | undefined>;
		if (this.#adapter === "postgres") {
			reading = this.#postgres(
				"claimHolder",
				"read",
				async transaction => {
					if (over()) throw new LeaseWaitOver();
					await run(transaction, PG_LOCAL_STATEMENT_TIMEOUT, {
						ms: String(Math.ceil(deadline - performance.now())),
					});
					if (over()) throw new LeaseWaitOver();
					return (await run(transaction, lease.probe, values)) as LeaseProbeRow[];
				},
				undefined,
				undefined,
				undefined,
				// The read holds its connection from the pool's answer on, so the cutoff closes it; one that comes once
				// the cutoff passed goes back unused, before its BEGIN.
				connection => {
					if (gaveUp || over()) throw new LeaseWaitOver();
					held = connection;
					return () => {
						if (held === connection) held = undefined;
					};
				},
			);
		} else {
			const bounds = this.#mysqlLocks ? lease.sessionBounds?.[this.#mysqlLocks] : undefined;
			if (!bounds) {
				throw new Error("SqlSessionStorage: a MySQL lease lookup before start-up found how the server bounds one");
			}
			reading = this.#reserveMysql().then(async connection => {
				if (gaveUp || over()) {
					await connection.release();
					return undefined;
				}
				held = connection;
				return this.#underSessionBounds(
					connection,
					bounds,
					before => {
						const left = Math.max(1, deadline - performance.now());
						return {
							runLimit: bounds.runLimit(Math.ceil(left)),
							lockWait: Math.ceil(left / 1000),
							rowWait: before.row_wait,
						};
					},
					async () => {
						if (over()) throw new LeaseWaitOver();
						return (await run(connection, lease.probe, values)) as LeaseProbeRow[];
					},
					() => gaveUp,
				);
			});
		}
		try {
			const rows = await beforeDeadline(reading, deadline, () => undefined);
			if (rows !== PAST_DEADLINE) return rows;
			gaveUp = true;
			if (held) void closeQuietly(held);
			return undefined;
		} catch (err) {
			if (err instanceof LeaseWaitOver || isStatementBoundEnd(err)) return undefined;
			throw err;
		}
	}

	/**
	 * Run `work` on `connection`, which `reserve()` gave this store alone, under the MySQL or MariaDB session bounds
	 * `bound` picks from the session's values before ({@link LeaseQueries.sessionBounds}), and set those values back
	 * after. The connection goes back to the pool only when they were set back and `gaveUp` (the caller stopped
	 * waiting for `work`) is false; it is closed otherwise, so the pool never hands out a connection with a bound this
	 * store left.
	 */
	async #underSessionBounds<T>(
		connection: SqlSessionStorageReservedConnection,
		bounds: SessionBounds,
		bound: (before: SessionBoundsRow) => StatementValues,
		work: () => Promise<T>,
		gaveUp: () => boolean = () => false,
	): Promise<T> {
		let restored = false;
		try {
			const [before] = (await run(connection, bounds.read, {})) as SessionBoundsRow[];
			if (!before) throw new Error("SqlSessionStorage: the read of the session's bounds answered no row");
			await run(connection, bounds.set, bound(before));
			try {
				return await work();
			} finally {
				// A connection the caller gave up on is closed (it may be closed already): nothing more is sent on it.
				if (!gaveUp()) {
					// A failure here leaves `restored` false: the connection is closed, and the work's own answer stands.
					await run(connection, bounds.set, {
						runLimit: before.run_limit,
						lockWait: before.lock_wait,
						rowWait: before.row_wait,
					}).then(
						() => {
							restored = true;
						},
						() => undefined,
					);
				}
			}
		} finally {
			if (restored && !gaveUp()) await connection.release();
			else await closeQuietly(connection);
		}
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
		const startedAt = performance.now();
		for (const file of files) {
			const claim = this.#leasedPaths.get(file);
			const sessionId = claim?.sessionId ?? sessionLeaseId(file);
			if (sessionId === undefined || fences.some(fence => fence.sessionId === sessionId)) continue;
			fences.push({ claim: claim ?? this.#leases.get(sessionId), sessionId, file, startedAt });
		}
		return fences;
	}

	/**
	 * Before a write's transaction: wait for each claim's statement, refusing
	 * a claim another holder has; then, while a claim is lapsed (its last
	 * answered heartbeat too old to prove it), wait for the next one to be
	 * answered. Both waits end one expiry after the write's start, or at the
	 * bound its session set ({@link boundLeaseWait}). A longer wait would hold
	 * the write for an outage; past it a held claim's write runs, and the lease
	 * row it checks decides, while a claim still unanswered behind a lock of
	 * this store's own lease, or one whose reply this store's bound gave up on
	 * (see {@link LeaseReplyBound}), refuses the write as a timed out fence
	 * does. On PostgreSQL the write of a lapsed claim confirms it first, after
	 * either end of that wait (see {@link #confirmClaim}), and is refused the
	 * same way while it cannot.
	 */
	async #awaitClaims(fences: readonly LeaseFence[]): Promise<void> {
		for (const fence of fences) {
			const { claim, file, startedAt } = fence;
			if (!claim) continue;
			const until = Math.min(
				startedAt + this.#expiryMs,
				this.#leaseWaitBounds.get(file) ?? Number.POSITIVE_INFINITY,
			);
			// A claim still unanswered behind a lock of this store's own lease, and a claim whose reply this store's
			// bound gave up on (see LeaseReplyBound), refuse the write as a timed out fence does.
			const refuseLocked = (err: unknown): never => {
				if (err instanceof OwnLeaseLocked) throw this.#fenceTimeout(fence, err.cause);
				if (err instanceof LeaseReplyTimeout) throw this.#fenceTimeout(fence, err, err.reason);
				throw err;
			};
			const held = await this.#ensureClaimed(claim, until)
				// An acquire's wait cut the claim's first statement, which left the claim unanswered: the write runs it again.
				.catch((err: unknown) =>
					err instanceof LeaseWaitOver ? this.#ensureClaimed(claim, until) : Promise.reject(err),
				)
				.catch(refuseLocked);
			if (!held) throw new SessionLeaseLostError(file, claim.sessionId);
			if (this.#gate !== "row") continue;
			while (claim.state === "held" && performance.now() > claim.validUntil && performance.now() < until) {
				await Bun.sleep(LAPSE_POLL_MS);
			}
			if (claim.state === "held" && this.#needsConfirming(claim)) {
				await this.#confirmClaim(claim).catch(refuseLocked);
			}
			if (claim.state === "lost") throw new SessionLeaseLostError(file, claim.sessionId);
		}
	}

	/**
	 * Whether a write without a claim, let through while `claim`'s row was expired, can still be open. Only on
	 * PostgreSQL does such a write leave the row unlocked, so that a heartbeat passes it; on MySQL and MariaDB it
	 * share-locks the row, and the heartbeat's update waits for it.
	 */
	#needsConfirming(claim: LeaseClaim): boolean {
		return this.#q.lease?.claimLock !== undefined && (claim.lapsed || performance.now() > claim.validUntil);
	}

	/** Prove again that no other write of the lapsed `claim`'s session is open, once for every write that waits. */
	#confirmClaim(claim: LeaseClaim): Promise<void> {
		claim.confirming ??= this.#refreshUnderClaimLock(claim).finally(() => {
			claim.confirming = undefined;
		});
		return claim.confirming;
	}

	/**
	 * Refresh the lapsed `claim`'s row under the session's exclusive advisory lock. A write without a claim holds that
	 * lock shared until it ends, so none is open then, and a later one finds the row fresh. The row is only updated,
	 * never inserted or taken over: once it is gone or names another holder, that holder may have written, and the claim
	 * is lost. Throws {@link OwnLeaseLocked} when a lock outlasts {@link LEASE_FENCE_LOCK_BOUND_MS}.
	 */
	async #refreshUnderClaimLock(claim: LeaseClaim): Promise<void> {
		const lease = this.#q.lease;
		if (!lease?.claimLock) return;
		const values = { sid: claim.sessionId, sid0: claim.sessionId, holder: this.#holder };
		const deadline = performance.now() + LEASE_FENCE_LOCK_BOUND_MS;
		// Each attempt's connection and answer end by the deadline and the reply's grace too: a give-up refuses the write
		// as a timed out fence does (see #awaitClaims).
		const bound = new LeaseReplyBound(deadline, "session lease confirmation");
		const answer = await bound
			.run(this.#underClaimLock(lease.claimLock, lease.heartbeat(1), values, deadline, bound))
			.catch((err: unknown) => {
				throw isLockTimeoutError(err) ? new OwnLeaseLocked(err) : err;
			});
		if (!answer) throw new OwnLeaseLocked(new Error(SESSION_LOCK_BUSY));
		if (!answer.wrote) {
			this.#markLost(claim);
			return;
		}
		claim.lapsed = performance.now() > answer.sentAt + this.#expiryMs - this.#heartbeatMs;
		claim.validUntil = Math.max(claim.validUntil, answer.sentAt + this.#expiryMs - this.#heartbeatMs);
	}

	/** {@link SessionStorage.boundLeaseWait}. */
	boundLeaseWait(file: string, until: number | undefined): void {
		if (until === undefined) this.#leaseWaitBounds.delete(file);
		else this.#leaseWaitBounds.set(file, until);
	}

	/**
	 * A write's refusal by a lease check that waited past its lock bound: under a claim, `SessionManager` sends it
	 * again until the lease would expire. A lease check or claim the database did not answer within its reply bound
	 * (`reason`, see {@link LeaseReplyBound}) is a server that does not answer, not a lock another holder keeps: the
	 * store already sent the write once more where that was safe (see #fencedTransaction), so the refusal carries no
	 * time to send it again, and the write fails as the outage it is.
	 */
	#fenceTimeout(
		{ claim, sessionId, file, startedAt }: LeaseFence,
		cause: unknown,
		reason?: string,
	): SessionLeaseFenceTimeoutError {
		const retryUntil = claim && reason === undefined ? startedAt + this.#expiryMs : undefined;
		return new SessionLeaseFenceTimeoutError(file, sessionId, cause, retryUntil, reason);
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
	 * A fence waits at most {@link LEASE_FENCE_LOCK_BOUND_MS} for
	 * another transaction's lock. On PostgreSQL its reads wait within its
	 * `lock_timeout`, in one attempt; a timeout leaves ownership unconfirmed,
	 * so it aborts the write with {@link SessionLeaseFenceTimeoutError} and
	 * keeps any claim for a later check. On MySQL and MariaDB a fence read
	 * refused by another transaction's lock throws the whole transaction
	 * away, and the write runs again from its start within that bound, so no
	 * statement of the write ever runs after a refusal in the same
	 * transaction, which MariaDB with `innodb_rollback_on_timeout` ON has
	 * already rolled back (see {@link retryLockRefusals}); past the bound it
	 * refuses the write: another process holds the session.
	 * The fence's answer is bounded too, at {@link LEASE_REPLY_BOUND_MS} (see
	 * {@link LeaseReplyBound}). When that bound gives up on the lease check of
	 * claims this store holds and its heartbeats still prove, the attempt sent
	 * no write, and the bound closed the connection reserved for it, so the
	 * server ended its transaction: PostgreSQL, MySQL and MariaDB each
	 * reserve one. The write is then sent
	 * once more on a new connection, whose fence checks each claim there. If
	 * that attempt's lease check also outlasts the bound, the write fails with
	 * {@link SessionLeaseFenceTimeoutError}, which says which wait ended,
	 * commits nothing and leaves the claims held: the write waits at most two
	 * bounds, 2 × {@link LEASE_REPLY_BOUND_MS}. A write whose fence answered is
	 * never sent again here: once its `COMMIT` was sent, only a read of the
	 * database can tell whether it committed, and the caller's read-back
	 * decides. A lease check of a session this store holds no claim on has one
	 * attempt. A SQLite claim has no lease row: `BEGIN IMMEDIATE` already keeps
	 * every other writer out, and its OS lock keeps every other claimant.
	 * `packet` is the most one of the write's statements needs of MySQL's
	 * `max_allowed_packet`, when known (see {@link #transaction}).
	 */
	async #fencedTransaction(
		operation: PgOperation,
		fences: readonly LeaseFence[],
		work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
		lane?: PgLane,
		packet?: number,
		journal?: JournalSteps,
	): Promise<void> {
		const lease = this.#q.lease;
		// A journal write's receipt gate runs first, before the fence, then the delete of released receipts (section
		// 4b); its receipt last (CHAIN9 section 4).
		const steps = (inner: (transaction: SqlSessionStorageTransaction) => Promise<void>) =>
			journal
				? async (transaction: SqlSessionStorageTransaction) => {
						await journal.gate(transaction);
						await this.#deleteReleased(transaction, journal.released);
						await inner(transaction);
						await journal.finish(transaction);
					}
				: inner;
		// A write's give-up is told under its first fence (the session the write names first).
		const first = fences[0];
		if (!lease || this.#gate !== "row" || !first) {
			return this.#transaction(operation, steps(work), lane, packet, journal?.hooks);
		}
		let deadline = performance.now() + LEASE_FENCE_LOCK_BOUND_MS;
		// The fence's connection and its answer end by the fence's deadline too (see LeaseReplyBound). The bound gets the
		// attempt's reserved connection and closes it when it gives up, so the server ends the transaction and the share
		// lock its fence took.
		let bound = new LeaseReplyBound(deadline, "session lease check");
		let resent = false;
		// PostgreSQL, MySQL and MariaDB write on a connection reserved for the attempt, so the bound closes it when it
		// gives up and the attempt keeps no connection of the pool (see #mysqlTransaction).
		const reserved = this.#adapter === "postgres" || this.#adapter === "mysql";
		for (;;) {
			// This attempt's own bound: an attempt a bound gave up on may still answer, and it reads the bound that gave
			// up on it, never the next attempt's.
			const attempt = bound;
			// Whether this attempt's fence answered and its write was sent: from then on its outcome is the write's,
			// and only a read of the database can say whether it committed.
			let sent = false;
			// Whether this attempt handed a journal write's COMMIT over (CHAIN9 section 4): from then on only the
			// request's settle decides its outcome, whatever the bound does.
			let handedOver = false;
			const hooks: AttemptHooks | undefined = journal && {
				...journal.hooks,
				handOver: () => {
					journal.hooks.handOver();
					handedOver = true;
				},
			};
			const fenced = async (transaction: SqlSessionStorageTransaction): Promise<void> => {
				// An attempt on a reserved connection started when the pool gave it (the check below).
				if (!reserved) attempt.start();
				// The lock bound moves with the reply bound: a transaction run again has a whole bound for its fence.
				await this.#runFences(transaction, lease, fences, attempt.lockDeadline, attempt);
				attempt.answered();
				sent = true;
				await work(transaction);
			};
			const journalled = steps(fenced);
			const bounded = async (transaction: SqlSessionStorageTransaction): Promise<void> => {
				try {
					await journalled(transaction);
				} catch (err) {
					// The store runs the transaction again for a conflict: its wait for a connection is bounded from now.
					// A conflict before the fence answered leaves the bound as it is.
					if (isRetryableConflict(err)) attempt.again();
					throw err;
				}
			};
			const started = (connection: SqlSessionStorageReservedConnection) => attempt.start(connection);
			try {
				// The receipt gate and the delete of released receipts run inside the bound, before the fence answers:
				// a gate that stalls is bounded as the fence is. An attempt the bound gave up on never handed its
				// COMMIT over, so its request is `not sent`, and the one resend below is a second attempt of the same
				// request, whose gate runs first again (CHAIN9 section 4).
				await attempt.run(
					this.#transaction(operation, bounded, lane, packet, hooks, reserved ? started : undefined),
				);
				return;
			} catch (err) {
				// A give-up can only come before the fence answered, and the COMMIT goes after it; were it ever to come
				// after the hand-off, the outcome is the request's, which its settle decides, never a lease timeout.
				if (handedOver && err instanceof LeaseReplyTimeout) throw new CommitAnswerLost(err);
				if (attempt.abandoned && !sent && !resent && this.#fencesProven(fences)) {
					// The bound gave up before the lease check answered, so the attempt sent no write and committed
					// nothing: the write is sent once more, from its opening, on a new connection whose own fence checks
					// each claim again. A second attempt the bound gives up on fails the write.
					resent = true;
					deadline = performance.now() + LEASE_FENCE_LOCK_BOUND_MS;
					bound = new LeaseReplyBound(deadline, "session lease check");
					continue;
				}
				if (err instanceof LeaseReplyTimeout) throw this.#fenceTimeout(first, err, err.reason);
				if (!(err instanceof FenceLockRefused)) throw err;
				await Bun.sleep(NOWAIT_RETRY_MS);
			}
		}
	}

	/**
	 * One MySQL-family write transaction of {@link #mysqlTransaction} on a connection reserved for it, one whose own
	 * `max_allowed_packet` holds `fitting` where that is set ({@link #fittingConnection}). `reservedCheck` gets each
	 * connection the pool gives before anything is sent on it, a fitting connection's packet read included: a fence's
	 * bound holds that connection and closes it when it gives up (see {@link LeaseReplyBound}), so a stalled attempt
	 * keeps no connection of the pool. A connection whose transaction did not end with an answered `COMMIT` or
	 * `ROLLBACK` is closed, never given back to the pool; a `COMMIT` that failed throws, and the caller reads what the
	 * write left. The caller runs it again for a deadlock or a write conflict.
	 */
	async #mysqlReservedTransaction(
		work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
		reservedCheck: (connection: SqlSessionStorageReservedConnection) => void | (() => void),
		fitting: number | undefined,
	): Promise<void> {
		const { connection, ended } = await this.#fittingConnection(fitting, reservedCheck);
		let clean = false;
		try {
			await connection.unsafe("START TRANSACTION");
			try {
				await work(connection);
			} catch (err) {
				try {
					await connection.unsafe("ROLLBACK");
					clean = true;
				} catch {
					// The connection is closed below, which ends the transaction on the server.
				}
				throw err;
			}
			await connection.unsafe("COMMIT");
			clean = true;
		} finally {
			if (typeof ended === "function") ended();
			try {
				if (clean) await connection.release();
				else await connection.close();
			} catch {
				// A connection the bound already closed answers neither; the pool opens another in its place.
			}
		}
	}

	/**
	 * Whether every one of `fences` is a claim of this store that is held and that its last answered heartbeat still
	 * proves (`validUntil`): a write whose lease check the bound gave up on is sent once more only under such claims.
	 */
	#fencesProven(fences: readonly LeaseFence[]): boolean {
		const now = performance.now();
		return fences.every(({ claim }) => claim !== undefined && claim.state === "held" && now < claim.validUntil);
	}

	/**
	 * The fence statements of {@link #fencedTransaction}. On PostgreSQL they alone
	 * run under the fence's lock bound: `SET LOCAL lock_timeout` sets it before
	 * them and sets it back `TO DEFAULT` after them, the value the opening gave
	 * the transaction (the login's, the database's or the server's), so the
	 * write that follows waits as that default says. On MySQL and MariaDB a
	 * refused read before `deadline` throws {@link FenceLockRefused}, so the
	 * caller runs the whole transaction again; one at or past it refuses the
	 * write. A PostgreSQL read that times out throws {@link SessionLeaseFenceTimeoutError},
	 * and so does a claim that lapsed while the fences waited (see {@link #refuseLapsed}).
	 * An answer that reaches `bound`'s give-up time, a refused lock read too, is no
	 * answer: it neither refuses the write nor loses the claim (see {@link LeaseReplyBound}).
	 * No fence statement goes out once that time passed: `bound` is read right before
	 * each one, the first (which follows the opening's answer) and the reset of the
	 * lock bound included, and after each answer, so a stall of this process past the
	 * give-up time sends nothing more.
	 */
	async #runFences(
		transaction: SqlSessionStorageTransaction,
		lease: LeaseQueries,
		fences: readonly LeaseFence[],
		deadline: number,
		bound: LeaseReplyBound,
	): Promise<void> {
		const postgres = this.#adapter === "postgres";
		bound.check();
		if (postgres) await transaction.unsafe(`SET LOCAL lock_timeout = ${LEASE_FENCE_LOCK_BOUND_MS}`);
		for (const fence of fences) {
			bound.check();
			const { claim, sessionId } = fence;
			const values = { sid: sessionId, holder: this.#holder };
			try {
				if (claim) {
					const held = (await this.#lockingRead(transaction, "held", values)).length > 0;
					bound.check();
					if (held) continue;
				} else {
					if (lease.fenceLock) {
						await run(transaction, lease.fenceLock, values);
						bound.check();
					}
					const foreign = (await this.#lockingRead(transaction, "foreign", values)).length > 0;
					bound.check();
					if (!foreign) continue;
				}
			} catch (err) {
				bound.check();
				if (!isLockTimeoutError(err)) throw err;
				// Nothing more runs in this transaction: MariaDB may have rolled it back already.
				if (!postgres && performance.now() < deadline) throw new FenceLockRefused(err);
				logger.debug("SqlSessionStorage fence waited past its lock bound", { sessionId });
				if (postgres) throw this.#fenceTimeout(fence, err);
			}
			throw this.#fenceRefusal(fence);
		}
		this.#refuseLapsed(fences);
		bound.check();
		if (postgres) await transaction.unsafe("SET LOCAL lock_timeout TO DEFAULT");
	}

	/** A fence's refusal of a write: its claim, if this store holds one, is lost. */
	#fenceRefusal({ claim, sessionId, file }: LeaseFence): SessionLeaseLostError {
		if (claim) this.#markLost(claim);
		return new SessionLeaseLostError(file, sessionId);
	}

	/**
	 * Refuse a write for now when a claim of `fences` lapsed before its fence was answered: the row the fence found can
	 * have been expired during that wait, and a write without a claim let through.
	 */
	#refuseLapsed(fences: readonly LeaseFence[]): void {
		for (const fence of fences) {
			if (!fence.claim || !this.#needsConfirming(fence.claim)) continue;
			throw this.#fenceTimeout(fence, new Error("the claim lapsed before its lease check was answered"));
		}
	}

	/**
	 * Run an append's `work` behind the fence of its
	 * path, `fences` ({@link #fencesOf} of that one path, so at most one), as
	 * {@link #fencedTransaction} runs a write. On PostgreSQL the transaction
	 * takes three round trips: the first is one simple query
	 * ({@link #postgres}'s `after`) of the opening, the read-only read and,
	 * for a store that claims sessions, the fence under its lock bound (`SET
	 * LOCAL lock_timeout = 2000`, the fence statements with the session id and
	 * the holder written in, see {@link LeaseQueries.fenceText}, then `SET
	 * LOCAL lock_timeout TO DEFAULT`, so the append waits for the session
	 * row's lock as the login's default says); `work` sends the second, the
	 * append statement ({@link DialectQueries.pgAppend}); `COMMIT` is the
	 * third. Within its bound the fence refuses as {@link #runFences} does,
	 * and a fence whose wait passed it refuses the write the same way. The
	 * first round trip's connection and answer are bounded too, at
	 * {@link LEASE_REPLY_BOUND_MS} (see {@link LeaseReplyBound}): a fence whose
	 * answer the bound gave up on, under a claim this store holds and still
	 * proves, has the write sent once more on a new connection, as
	 * {@link #fencedTransaction} has it. A fence of a session id that is not
	 * canonical runs as {@link #fencedTransaction} runs it, its values bound,
	 * in round trips of its own. `packet` is as {@link #fencedTransaction}
	 * takes it.
	 */
	async #appendTransaction(
		fences: readonly LeaseFence[],
		work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
		packet?: number,
		journal?: JournalSteps,
	): Promise<void> {
		const lease = this.#q.lease;
		if (this.#adapter !== "postgres") {
			return this.#fencedTransaction("append", fences, work, undefined, packet, journal);
		}
		const fence = lease && this.#gate === "row" ? fences[0] : undefined;
		// The receipt gate first in the first round trip (CHAIN9 section 4): the lock, then the read, the id written in
		// (a REQUEST_ID_RE string, checked before any statement); then the delete of released receipts (section 4b),
		// in the same simple query, so it costs no round trip.
		const receipts = this.#q.receipts;
		const gate =
			journal && receipts.lockText && receipts.readText
				? [
						receipts.lockText(journal.id),
						receipts.readText(journal.id),
						...(journal.released.length > 0 && receipts.removeText
							? [receipts.removeText(journal.released)]
							: []),
					]
				: [];
		let after: string[] = [...gate];
		if (lease && fence) {
			const text = lease.fenceText?.(fence.claim !== undefined, fence.sessionId, this.#holder);
			if (!text) return this.#fencedTransaction("append", fences, work, undefined, packet, journal);
			after = [
				...gate,
				`SET LOCAL lock_timeout = ${LEASE_FENCE_LOCK_BOUND_MS}`,
				...text,
				"SET LOCAL lock_timeout TO DEFAULT",
			];
		}
		// The bound of the attempt that ran last, whether its fence answered and its write was sent, and whether it
		// handed a journal write's COMMIT over (CHAIN9 section 4).
		const last: { bound?: LeaseReplyBound; sent: boolean; handedOver: boolean } = { sent: false, handedOver: false };
		const hooks: AttemptHooks | undefined = journal && {
			...journal.hooks,
			handOver: () => {
				journal.hooks.handOver();
				last.handedOver = true;
			},
		};
		const send = () =>
			this.#retryConflicts(async () => {
				// The fence's connection and its answer, the first round trip, end by the attempt's fence deadline too.
				// The receipt gate is in that round trip, so it is bounded with the fence.
				const attemptBound = fence
					? new LeaseReplyBound(performance.now() + LEASE_FENCE_LOCK_BOUND_MS, "session lease check")
					: undefined;
				last.bound = attemptBound;
				last.sent = false;
				last.handedOver = false;
				let fenced = false;
				try {
					const attempt = this.#postgres(
						"append",
						"write",
						async (transaction, answers) => {
							fenced = true;
							if (journal) {
								const found = storedReceipt((answers[1] ?? []) as unknown as ReceiptRow[]);
								if (found) throw new ReceiptFound(found);
							}
							if (fence) {
								attemptBound?.answered();
								// The fence's last statement, before the bound goes back: a held row, or another holder's.
								const found = (answers.at(-2) ?? []).length > 0;
								if (fence.claim ? !found : found) throw this.#fenceRefusal(fence);
								this.#refuseLapsed([fence]);
							}
							last.sent = true;
							await work(transaction);
							if (journal) await journal.finish(transaction);
						},
						after,
						() => {
							fenced = false;
						},
						undefined,
						attemptBound ? connection => attemptBound.start(connection) : undefined,
						hooks,
					);
					await (attemptBound ? attemptBound.run(attempt) : attempt);
				} catch (err) {
					// After the hand-off only the request's settle decides (see #fencedTransaction).
					if (last.handedOver && err instanceof LeaseReplyTimeout) throw new CommitAnswerLost(err);
					if (fence && err instanceof LeaseReplyTimeout) throw this.#fenceTimeout(fence, err, err.reason);
					// In the first round trip only the fence waits for a lock.
					if (!fence || fenced || !isLockTimeoutError(err)) throw err;
					logger.debug("SqlSessionStorage fence waited past its lock bound", { sessionId: fence.sessionId });
					throw this.#fenceTimeout(fence, err);
				}
			});
		try {
			await send();
		} catch (err) {
			// The bound gave up before the fence answered: the write is sent once more, as #fencedTransaction sends
			// one, a second attempt of the same request whose receipt gate runs first again; a second give-up fails it.
			if (!last.bound?.abandoned || last.sent || !this.#fencesProven(fences)) throw err;
			await send();
		}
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
	 * {@link #postgres}), though it makes nothing. On MySQL and SQLite each
	 * table is made on its own, as before, the id table and its index last: a
	 * refusal of those for want of a privilege (MySQL errors 1044, 1142, 1227;
	 * SQLite `SQLITE_READONLY`, `SQLITE_AUTH`) leaves the store without the id
	 * table, unless the table is there with its index (MySQL refuses
	 * `CREATE TABLE IF NOT EXISTS` without its privilege even for a table that
	 * exists).
	 */
	async #createTables(look: TablesPresentRow | undefined): Promise<{ indexMade: boolean; ids: boolean }> {
		const lease = this.#q.lease;
		const ids = this.#q.ids;
		const idTable = `${this.#table}_ids`;
		if (this.#adapter !== "postgres") {
			await this.#setup(this.#q.createTable);
			await this.#setup(this.#q.createPartsTable);
			await this.#setup(this.#q.createBlobsTable);
			await this.#setup(this.#q.createRefsTable);
			if (this.#q.createRefsIndex) await this.#setup(this.#q.createRefsIndex);
			if (lease) await this.#setup(lease.createTable);
			await this.#setup(this.#q.receipts.create);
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
					logger.debug("SqlSessionStorage keeps no id table", { table: idTable, reason: toError(err).message });
				return { indexMade: false, ids: kept };
			}
		}
		if (look?.read_only_setting === "on" && look.read_only_reset_val === "on") throw new Error(READ_ONLY_REFUSAL);
		const idStatements = await this.#pgIdStatements(look);
		// Every table there and nothing of the id table to make, or nothing this login may make: no start-up lock.
		if (
			look?.session &&
			look.parts &&
			look.lease &&
			look.blobs &&
			look.refs &&
			look.receipts &&
			!idStatements?.length
		) {
			return { indexMade: false, ids: idStatements !== undefined };
		}
		let indexMade = false;
		let idsMade = idStatements !== undefined;
		await this.#postgres("open", "start-up", async transaction => {
			// A rolled-back attempt may have made an index or met a privilege refusal the next attempt does not.
			indexMade = false;
			idsMade = idStatements !== undefined;
			const [now] = (await run(transaction, PG_TABLES_PRESENT, this.#pgTableNames())) as TablesPresentRow[];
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
			if (!now?.receipts) missing.push(this.#q.receipts.create);
			if (lease && !now?.lease) {
				missing.push(lease.createTable);
				if (lease.createIndex) {
					missing.push(lease.createIndex);
					indexMade = true;
				}
			}
			if (missing.length > 0) await transaction.unsafe(missing.join("; "));
			if (!idStatements?.length) return;
			// A refusal caught here, inside the transaction, leaves its connection to it (see #postgres).
			await transaction.unsafe("SAVEPOINT omp_session_ids");
			try {
				for (const idStatement of idStatements) await transaction.unsafe(idStatement);
				await transaction.unsafe("RELEASE SAVEPOINT omp_session_ids");
			} catch (err) {
				if (!isPrivilegeRefusal(err)) throw err;
				await transaction.unsafe("ROLLBACK TO SAVEPOINT omp_session_ids");
				logger.debug("SqlSessionStorage keeps no id table", { table: idTable, reason: toError(err).message });
				idsMade = false;
			}
		});
		return { indexMade, ids: idsMade };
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
	 * takes the id rows of a directory delete by their keys.
	 */
	async #pgIdStatements(look: TablesPresentRow | undefined): Promise<string[] | undefined> {
		const ids = this.#q.ids;
		const name = `${this.#table}_ids`;
		const index = ids.createIndex === undefined ? [] : [ids.createIndex];
		const [rights] = (await this.#readOne("open", PG_ID_TABLE_RIGHTS, {
			schema: this.#schema ?? PG_SCHEMA,
			table: this.#relation(name),
		})) as IdTableRightsRow[];
		let reason: string;
		if (!(look?.ids ?? (await this.#hasTable(name)))) {
			if (rights?.can_create === true) {
				return [ids.createTable, ...index, ...(ids.createPathIndex === undefined ? [] : [ids.createPathIndex])];
			}
			reason = "this login may not create a table in the schema";
		} else if (rights?.indexed === true) {
			return [];
		} else if (rights?.owns === true) {
			return index;
		} else {
			reason = "the table has no index led by session_id, which only its owner may make";
		}
		logger.debug("SqlSessionStorage keeps no id table", { table: name, reason });
		return undefined;
	}

	/** Whether `name`, one of the store's tables, exists: it has columns. */
	async #hasTable(name: string): Promise<boolean> {
		return (await this.#columns(name)).size > 0;
	}

	/** The names {@link PG_TABLES_PRESENT} looks up: the session, parts, lease, blob, reference, id and receipt tables (the session table without a lease table). */
	#pgTableNames(): StatementValues {
		return {
			session: this.#relation(this.#table),
			parts: this.#relation(`${this.#table}_parts`),
			lease: this.#relation(this.#q.lease ? this.#leaseTable : this.#table),
			blobs: this.#relation(`${this.#table}_blobs`),
			refs: this.#relation(`${this.#table}_refs`),
			ids: this.#relation(`${this.#table}_ids`),
			receipts: this.#relation(`${this.#table}_reqs`),
		};
	}

	/**
	 * For a MySQL-family store that claims sessions: run, once, each lock
	 * statement whose syntax only the server family the reported version
	 * names accepts, on the lease table and matching no row (MySQL 8's
	 * `FOR SHARE NOWAIT`; MariaDB's `LOCK IN SHARE MODE NOWAIT` and
	 * `SET STATEMENT`), and refuse to start, naming the version and the
	 * syntax, when the server rejects one: a server reporting another family's
	 * version (a proxy, a fork) would otherwise fail every claim and fence. A
	 * lock refusal is no syntax error: the statement parsed.
	 */
	async #checkLockSyntax(): Promise<void> {
		const lease = this.#q.lease;
		if (this.#adapter !== "mysql" || this.#gate !== "row" || !lease) return;
		const forms = this.#mysqlForms(lease);
		const none = { sid: "", holder: "" };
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
				throw new Error(
					`SqlSessionStorage: the server reports version ${this.#mysqlVersion}, so claims would lock lease rows with ${syntax}, which it refuses (${toError(err).message}). Is it the server family its version names? Open the store without claims, or point the DSN at MySQL 8.0 or later or MariaDB 10.3 or later.`,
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
	 * 1. `reserve()` a connection.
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
	 * A failure:
	 * - Repairless: an error in answer to the opening (a pooler's own refusal
	 *   included; with `after`, one in answer to `BEGIN`), a connection that
	 *   ended before that answer (with `after`, see below), or
	 *   SQLSTATE 25006 (`read_only_sql_transaction`) or 42501
	 *   (`insufficient_privilege`) from a later statement: the connection
	 *   carries something no transaction sets back
	 *   (`cloudsql_session_read_only = locked`, a `SET SESSION
	 *   AUTHORIZATION`). The store sends no `ROLLBACK`, closes the
	 *   connection, so no caller gets it again, writes
	 *   {@link PG_REPAIR_WARNING}, and runs the attempt again on a new one, at
	 *   most {@link PG_REPAIR_RETRIES} times. The last attempt's error is
	 *   thrown, marked for {@link repairsSpent}.
	 * - SQLSTATE 25P03 at any step, `COMMIT` included: the server ended the
	 *   transaction while it sat idle before its `COMMIT` (the client stalled
	 *   between two statements past `idle_in_transaction_session_timeout`),
	 *   so nothing of it committed. The store closes the connection and runs
	 *   the attempt once more on a new one, from its opening; a second 25P03 is
	 *   thrown before either other retry path can spend its budget.
	 * - With `after`, a connection that ended in the first round trip (any
	 *   `FATAL`, or no answer), other than 25P03: the store closes it and runs
	 *   the attempt once more on a new one, which reads its fence again, so a
	 *   lease that no longer holds refuses it; a second connection that ends
	 *   there is closed and its error thrown. The read-only check's refusal
	 *   is no such end, though under `exit_on_error` it arrives as a `FATAL`:
	 *   the store closes the connection and throws {@link READ_ONLY_REFUSAL}, once.
	 *   These retries are independent, and `attempt` counts repairless tries alone.
	 * - Any other connection end after the opening's answer, `COMMIT` included:
	 *   the store closes it and throws, and runs nothing again, since whether
	 *   `work` committed is unknown and an append is not idempotent.
	 * - With `after`, a server error after `BEGIN` in the first round trip:
	 *   the `COMMIT` that told so ended the transaction, so `release()`, and
	 *   the error thrown ({@link READ_ONLY_REFUSAL} for the check's).
	 * - Any other error, `work`'s own included: `ROLLBACK`, `release()`, and
	 *   the error thrown. When the `ROLLBACK` fails, the store closes the
	 *   connection and throws the first error.
	 * - A refused `reserve()` is thrown as it is.
	 * - `reservedCheck`, when given, runs with the connection once the pool
	 *   gave it to an attempt, before anything is sent on it: what it throws
	 *   releases the connection and is thrown, and nothing runs again. A
	 *   function it returns runs when the attempt hands the connection back or
	 *   closes it, before either.
	 * With `after` and no `work` (a one-shot: the lease heartbeat, see
	 * {@link #beat}), that same query also carries the `COMMIT`, so the whole
	 * transaction is one round trip and the answers of `after` are the
	 * result. Nothing of such a transaction waits for the client between two
	 * statements, so the server can never end it for idleness, and it holds
	 * no row lock while the process is busy elsewhere. The price is that a
	 * connection that ends in that query may already have committed, and so
	 * may one whose error leaves no transaction block open (`unopened`: the
	 * error may have answered the `BEGIN`, or have come from the wire or a
	 * pooler after the server ran the whole message): a one-shot is
	 * therefore never run again in either case, and its caller decides what
	 * an unknown outcome means. A server error raised inside the block
	 * stops the simple query there and leaves that block aborted, so such a
	 * one-shot never ran its `COMMIT` and it runs again as a first round
	 * trip does: once more after 25P03, and on a new connection after a
	 * refusal the store repairs, even one `exit_on_error` made `FATAL`
	 * (25006, 42501). The heartbeat's one-shots only refresh rows of its
	 * own holder, so one that does run twice refreshes them twice.
	 * A one-shot's statements carry no bound
	 * value, as a simple query binds none. `after` may be a function, called
	 * once per attempt after its connection is reserved, so a statement whose
	 * bound is the time left to a deadline counts the wait for that connection.
	 * `onAttempt` runs at the start of every attempt, before its first statement: a caller whose state records
	 * how far an attempt got clears it there, since a run-again can fail before `work` runs and must not
	 * be read as the attempt that ended before it.
	 * `work` must never wait for another transaction of this store: in a pool
	 * of one server connection it would wait for its own.
	 *
	 * Each attempt waits for its connection in `lane` (see
	 * {@link pgTransactionLane} and `sql-session-postgres-lanes.ts`).
	 */
	async #postgres<T>(
		operation: PgOperation,
		mode: "read" | "write" | "start-up",
		work:
			| ((transaction: SqlSessionStorageTransaction, answers: readonly SqlSessionStorageResult[]) => Promise<T>)
			| undefined,
		after?: readonly string[] | (() => readonly string[]),
		onAttempt?: () => void,
		lane: PgLane = pgTransactionLane(operation, mode),
		reservedCheck?: (connection: SqlSessionStorageReservedConnection) => void | (() => void),
		hooks?: AttemptHooks,
	): Promise<T> {
		const opening = mode === "read" ? this.#openings.read : this.#openings.write;
		let endedOnce = false;
		let idleOnce = false;
		for (let attempt = 1; ;) {
			const reserved = await this.#reserve(lane);
			// The caller's check of a connection the pool gave, before anything is sent on it (see `reservedCheck`).
			let returned: void | (() => void);
			if (reservedCheck) {
				try {
					returned = reservedCheck(reserved);
				} catch (err) {
					await reserved.release();
					throw err;
				}
			}
			// Hand the connection back to the pool, or close it so no caller gets it again: the caller's check
			// hears either first.
			const handBack = async (): Promise<void> => {
				if (typeof returned === "function") returned();
				await reserved.release();
			};
			const close = async (): Promise<void> => {
				if (typeof returned === "function") returned();
				await reserved.close();
			};
			// What a failure leaves of this attempt's transaction.
			let state: PgTransactionState = "unopened";
			let result: T;
			let committed: SqlSessionStorageResult;
			// A journal write's COMMIT, handed over with its admission in one synchronous step (see AttemptHooks).
			let handedOver: Promise<SqlSessionStorageResult> | undefined;
			hooks?.started();
			try {
				// A retry may fail before work runs; its caller must not retain the prior attempt's phase.
				onAttempt?.();
				let readOnly: ReadOnlySettingsRow | undefined;
				let answers: SqlSessionStorageResult[] = [];
				// One answer for the one-shot's own COMMIT, in its first and only round trip.
				let answeredCommit: SqlSessionStorageResult | undefined;
				// A thunk for `after` runs now, after reserve: a statement whose bound is the time left to a
				// deadline (a heartbeat's wait) counts the wait for a connection against that bound, not before it.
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
							throw new Error(READ_ONLY_REFUSAL);
						}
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
					if (!answeredCommit) {
						throw new Error(`SqlSessionStorage: the ${operation} transaction's COMMIT answered nothing`);
					}
					result = answers as unknown as T;
					committed = answeredCommit;
				} else {
					if (readOnly?.setting === "on" && readOnly.reset_val === "on") throw new Error(READ_ONLY_REFUSAL);
					if (mode === "start-up") await reserved.unsafe(`SELECT pg_advisory_xact_lock(${SETUP_LOCK_KEY})`);
					result = await work(reserved, answers);
					if (hooks) {
						hooks.handOver();
						handedOver = reserved.unsafe("COMMIT");
						// Awaited below, outside this catch: a COMMIT handed over is never run again.
						handedOver.catch(() => undefined);
						committed = undefined as unknown as SqlSessionStorageResult;
					} else committed = await reserved.unsafe("COMMIT");
				}
			} catch (err) {
				// Each exit below ends the attempt: only a ROLLBACK the server answered ends it with a terminal answer.
				const ended = (terminal: boolean): void => hooks?.ended(terminal);
				const sqlstate = pgSqlstate(err);
				// 25P03 proves nothing committed, even at COMMIT; a second must not use another retry's budget.
				if (sqlstate === "25P03") {
					await close();
					ended(false);
					if (idleOnce) throw err;
					idleOnce = true;
					logger.warn("SqlSessionStorage runs a transaction again: the server ended it for idleness", {
						operation,
						sqlstate,
					});
					continue;
				}
				// Any state: the first round trip's catch sets it from its COMMIT, which flow analysis does not follow.
				const left = state as PgTransactionState;
				// A server error stops a simple query at that statement, so a one-shot that one answered never ran
				// its COMMIT. A refusal the store repairs (25006, 42501) goes to the repair below even where
				// `exit_on_error` made it a FATAL that ended the connection.
				const repairable = sqlstate === "25006" || sqlstate === "42501";
				if (left === "ended" && !(work === undefined && repairable)) {
					await close();
					ended(false);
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
				// A one-shot's `COMMIT` went out in that same message, so `unopened` does not tell it apart: the
				// error may have answered its `BEGIN`, with nothing run, or have come from the wire or a pooler
				// after the server had run the whole message and committed (a nonfatal 08007, say). The outcome
				// is unknown, as an ended connection's is, and it is not run again. A server error raised inside
				// the block leaves that block aborted, so its `COMMIT` answers `ROLLBACK` (`over`), and a
				// refusal the store repairs is `open`: both of those still run again below.
				if (left === "unopened" && work === undefined) {
					await close();
					ended(false);
					throw err;
				}
				if (left === "unopened" || sqlstate === "25006" || sqlstate === "42501") {
					await close();
					ended(false);
					logger.warn(PG_REPAIR_WARNING, {
						operation,
						sqlstate: sqlstate ?? pgErrorCode(err),
						message: clientErrorCodes(err),
						attempt,
					});
					if (attempt <= PG_REPAIR_RETRIES) {
						attempt++;
						continue;
					}
					if (typeof err === "object" && err !== null) this.#spentRepairs.add(err);
					throw err;
				}
				if (left === "over") {
					await handBack();
					ended(false);
					throw err;
				}
				if (left === "refused" || pgErrorCode(err) === "ERR_POSTGRES_CONNECTION_CLOSED") {
					await close();
					ended(false);
					throw err;
				}
				try {
					await reserved.unsafe("ROLLBACK");
				} catch {
					await close();
					ended(false);
					throw err;
				}
				await handBack();
				ended(true);
				throw err;
			}
			if (handedOver && hooks) {
				// The commit proof (CHAIN9 section 4): the COMMIT query resolves with no error and its answer is not
				// PostgreSQL's ROLLBACK. Anything else is an attempt whose outcome its settle decides, never run again.
				let answer: SqlSessionStorageResult;
				try {
					answer = await handedOver;
				} catch (err) {
					await close().catch(() => undefined);
					hooks.ended(false);
					throw new CommitAnswerLost(err);
				}
				if (answer.command === "ROLLBACK") {
					await handBack();
					hooks.ended(false);
					throw new CommitAnswerLost(
						new Error(
							`SqlSessionStorage: PostgreSQL answered the ${operation} transaction's COMMIT with ROLLBACK`,
						),
					);
				}
				await handBack();
				hooks.ended(true);
				return result;
			}
			await handBack();
			if (committed.command === "ROLLBACK") {
				throw new Error(
					`SqlSessionStorage: PostgreSQL rolled back the ${operation} transaction; its COMMIT answered ROLLBACK`,
				);
			}
			return result;
		}
	}

	/**
	 * A connection of the client's pool for one transaction of `lane`: through
	 * the pool's lane gate when the client says how many connections its pool
	 * holds (`Bun.SQL` does), else in the pool's own order.
	 */
	async #reserve(lane: PgLane): Promise<SqlSessionStorageReservedConnection> {
		const client = this.#client;
		const reserve = client.reserve?.bind(client);
		if (!reserve) throw new Error(PG_NO_RESERVE);
		const gate = pgLaneGate(client);
		return gate ? gate.reserve(lane, reserve) : reserve();
	}

	/**
	 * Whether `err` is the error {@link #postgres} threw after its last
	 * repairless attempt. Its operation exhausted {@link PG_REPAIR_RETRIES}
	 * + 1 repairless attempts and closed their connections, so no retry of the store runs it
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
	 * write of {@link #postgres}. On MySQL it is {@link #mysqlTransaction},
	 * which takes `packet`, the most one of the write's statements needs of
	 * the server's `max_allowed_packet`, when known. On PostgreSQL and MySQL a
	 * transaction the database aborts as a deadlock victim, or on MariaDB as a
	 * write conflict, runs again; each one recomputes everything under its own
	 * locks. A refused read-only default is no conflict and does not run again.
	 * `reservedCheck` is {@link #postgres}'s; on MySQL, where the client
	 * reserves connections, it has the transaction run on one reserved for it,
	 * which it gets first (see {@link #mysqlTransaction}); SQLite reserves no
	 * connection and does not run it. `hooks` make it a journal write's
	 * attempt, whose `COMMIT` the store hands over itself (CHAIN9 section 4),
	 * on MySQL on a connection reserved for it with `reservedCheck` as above.
	 */
	#transaction(
		operation: PgOperation,
		work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
		lane?: PgLane,
		packet?: number,
		hooks?: AttemptHooks,
		reservedCheck?: (connection: SqlSessionStorageReservedConnection) => void | (() => void),
	): Promise<void> {
		if (this.#adapter === "postgres") {
			return this.#retryConflicts(() =>
				this.#postgres(operation, "write", work, undefined, undefined, lane, reservedCheck, hooks),
			);
		}
		if (this.#adapter === "mysql") return this.#mysqlTransaction(work, packet, hooks, reservedCheck);
		return this.#exclusive(async () => {
			// SQLite runs in the store's process: every attempt ends with the call (CHAIN9 section 4b).
			hooks?.started();
			try {
				await this.#sqliteTransaction(work, hooks);
			} finally {
				hooks?.ended(true);
			}
		});
	}

	/** {@link #transaction} on SQLite, inside the store's queue: `BEGIN IMMEDIATE`, `work`, then `COMMIT`. */
	async #sqliteTransaction(
		work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
		hooks: AttemptHooks | undefined,
	): Promise<void> {
		await this.#client.unsafe("BEGIN IMMEDIATE");
		let handedOver = false;
		try {
			await work(this.#client);
			if (hooks) {
				hooks.handOver();
				handedOver = true;
			}
			await this.#client.unsafe("COMMIT");
		} catch (err) {
			// A failed COMMIT (a reader in another process held the file past
			// the busy timeout) leaves the transaction open, so roll back here.
			// SQLite refuses the ROLLBACK when the error already rolled the
			// transaction back (SQLITE_FULL, SQLITE_IOERR, ...); `err` is then
			// the whole story. Any other ROLLBACK failure leaves the connection
			// inside a transaction, so it is reported beside `err`.
			let failure: unknown = err;
			try {
				await this.#client.unsafe("ROLLBACK");
			} catch (rollbackErr) {
				if (!isNoActiveTransactionError(rollbackErr)) {
					failure = new AggregateError(
						[err, rollbackErr],
						"SqlSessionStorage: a SQLite transaction failed and its ROLLBACK failed too",
					);
				}
			}
			// A COMMIT handed over with no answer is a request its settle decides (CHAIN9 section 4), also when the
			// ROLLBACK after it failed: that failure proves nothing about the COMMIT (section 8).
			if (handedOver) throw new CommitAnswerLost(failure);
			throw failure;
		}
	}

	/**
	 * Run `write` again on a retryable conflict ({@link isRetryableConflict}), and on an error `alsoRetry` accepts,
	 * up to {@link WRITE_ATTEMPTS} attempts in all; the last attempt's error is thrown.
	 */
	async #retryConflicts(write: () => Promise<unknown>, alsoRetry?: (error: unknown) => boolean): Promise<void> {
		for (let attempt = 1; ; attempt++) {
			try {
				await write();
				return;
			} catch (err) {
				if (attempt >= WRITE_ATTEMPTS || !(isRetryableConflict(err) || alsoRetry?.(err) === true)) throw err;
				await Bun.sleep(Math.random() * 20 * attempt);
			}
		}
	}

	/**
	 * {@link #transaction} on MySQL and MariaDB: in the client's `transaction()`, or, for a write whose statement needs
	 * more than a pooled connection may hold (`packet` above {@link #packetBeforeRaise}), on a connection whose own
	 * value holds it ({@link #onFittingConnection}). With `reservedCheck`, the
	 * transaction runs on a connection reserved for it, a fitting one where the write needs one, which the check gets
	 * before anything is sent on it, the fitting one's packet read included ({@link #mysqlReservedTransaction}). A
	 * write that meets a packet too large or a closed connection ({@link packetLimitInDoubt}) drops the value read, so
	 * the next write reads it again; after a packet too large, a write that needs as much as this one runs on a fitting
	 * connection.
	 */
	async #mysqlTransaction(
		work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
		packet: number | undefined,
		hooks?: AttemptHooks,
		reservedCheck?: (connection: SqlSessionStorageReservedConnection) => void | (() => void),
	): Promise<void> {
		try {
			await this.#retryConflicts(() => {
				const fits = this.#packetBeforeRaise;
				const fitting = packet !== undefined && fits !== undefined && packet > fits ? packet : undefined;
				// A journal write runs on a reserved connection, its COMMIT handed over by the store (CHAIN9 section 4).
				if (hooks) return this.#mysqlJournalAttempt(fitting, work, hooks, reservedCheck);
				if (reservedCheck) return this.#mysqlReservedTransaction(work, reservedCheck, fitting);
				return fitting === undefined ? this.#client.transaction(work) : this.#onFittingConnection(fitting, work);
			});
		} catch (err) {
			if (packetLimitInDoubt(err)) {
				this.#maxPacketBytes = undefined;
				if (packet !== undefined && isPacketTooLarge(err)) {
					this.#packetBeforeRaise = Math.min(this.#packetBeforeRaise ?? packet - 1, packet - 1);
				}
			}
			throw err;
		}
	}

	/**
	 * Run a MySQL write's `work` in one transaction on a connection whose own `max_allowed_packet` holds `packet`
	 * ({@link #fittingConnection}). The transaction opens with `START TRANSACTION` and ends with `COMMIT`, or with
	 * `ROLLBACK` when `work` throws; a connection whose `COMMIT` or `ROLLBACK` fails is closed, so no caller gets it
	 * with the transaction open.
	 */
	async #onFittingConnection(
		packet: number,
		work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
	): Promise<void> {
		const { connection } = await this.#fittingConnection(packet);
		try {
			await connection.unsafe("START TRANSACTION");
			await work(connection);
		} catch (err) {
			try {
				await connection.unsafe("ROLLBACK");
			} catch {
				await connection.close().catch(() => undefined);
				throw err;
			}
			await connection.release();
			throw err;
		}
		try {
			await connection.unsafe("COMMIT");
		} catch (err) {
			await connection.close().catch(() => undefined);
			throw err;
		}
		await connection.release();
	}

	/**
	 * One attempt of a MySQL or MariaDB journal write (CHAIN9 section 4): on a reserved connection (one whose own
	 * `max_allowed_packet` holds `packet`, when given), `START TRANSACTION`, `work` (the receipt gate first), then
	 * `hooks.handOver()` and the `COMMIT` hand-off in one synchronous step. An error before the hand-off rolls back
	 * (`not sent`); a `COMMIT` with no answer, or an error answer, is {@link CommitAnswerLost}. `reservedCheck` (a
	 * fence's bound, see {@link #mysqlReservedTransaction}) gets the connection before anything is sent on it, and
	 * what it returned runs before the connection goes back to the pool or is closed.
	 */
	async #mysqlJournalAttempt(
		packet: number | undefined,
		work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
		hooks: AttemptHooks,
		reservedCheck?: (connection: SqlSessionStorageReservedConnection) => void | (() => void),
	): Promise<void> {
		const { connection, ended } = await this.#fittingConnection(packet, reservedCheck);
		const state = { broken: false };
		try {
			await this.#mysqlJournalOn(connection, work, hooks, state);
		} catch (err) {
			if (typeof ended === "function") ended();
			try {
				if (state.broken) await connection.close();
				else await connection.release();
			} catch {
				// A connection the bound already closed answers neither; the pool opens another in its place.
			}
			throw err;
		}
		if (typeof ended === "function") ended();
		await connection.release();
	}

	/**
	 * A connection `reserve()` gives this MySQL or MariaDB store alone. `init()` refuses a client without `reserve()`
	 * (every journal write runs on a reserved connection, CHAIN9 section 4), so a store past it always has one.
	 */
	#reserveMysql(): Promise<SqlSessionStorageReservedConnection> {
		const client = this.#client;
		if (!client.reserve) throw new Error(MYSQL_NO_RESERVE);
		return client.reserve();
	}

	/**
	 * One MySQL or MariaDB transaction on `connection` that the store opens and ends itself: `START TRANSACTION`,
	 * `work`, then `hooks.handOver()` and the `COMMIT` hand-off in one synchronous step. An error before the hand-off
	 * rolls back; a `COMMIT` with no answer, or an error answer, is {@link CommitAnswerLost}. `state.broken` is set when
	 * the caller must close the connection (a `ROLLBACK` or `COMMIT` that did not answer).
	 */
	async #mysqlJournalOn(
		connection: SqlSessionStorageReservedConnection,
		work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
		hooks: AttemptHooks,
		state: { broken: boolean },
	): Promise<void> {
		hooks.started();
		let commit: Promise<SqlSessionStorageResult>;
		try {
			await connection.unsafe("START TRANSACTION");
			await work(connection);
			hooks.handOver();
			commit = connection.unsafe("COMMIT");
			// Awaited below, outside this catch: a COMMIT handed over is never rolled back or run again.
			commit.catch(() => undefined);
		} catch (err) {
			try {
				await connection.unsafe("ROLLBACK");
			} catch {
				state.broken = true;
				hooks.ended(false);
				throw err;
			}
			hooks.ended(true);
			throw err;
		}
		try {
			await commit;
		} catch (err) {
			state.broken = true;
			hooks.ended(false);
			throw new CommitAnswerLost(err);
		}
		hooks.ended(true);
	}

	/**
	 * A reserved MySQL connection whose own `max_allowed_packet` holds `packet`, or the first the pool gives where
	 * `packet` is unset, with what `reservedCheck` returned for it. A connection keeps the value it opened with, and
	 * the pool hands out an idle one before it dials one, so each reserved connection that holds less is closed: the
	 * pool drops it for good, and dials a new one, which takes the server's present value, once no idle one is left.
	 * Gives up after {@link MYSQL_FITTING_CONNECTION_TRIES} connections. `reservedCheck` (a fence's bound, see
	 * {@link #mysqlReservedTransaction}) gets each connection before anything is sent on it, its packet read included:
	 * what it throws gives that connection back to the pool and is thrown, and what it returns runs before a
	 * connection that holds less, or whose read failed, is closed.
	 */
	async #fittingConnection(
		packet: number | undefined,
		reservedCheck?: (connection: SqlSessionStorageReservedConnection) => void | (() => void),
	): Promise<{ connection: SqlSessionStorageReservedConnection; ended: void | (() => void) }> {
		for (let tries = 0; tries < MYSQL_FITTING_CONNECTION_TRIES; tries++) {
			const connection = await this.#reserveMysql();
			let ended: void | (() => void);
			try {
				ended = reservedCheck?.(connection);
			} catch (err) {
				await connection.release();
				throw err;
			}
			if (packet === undefined) return { connection, ended };
			let held: number;
			try {
				const [row] = (await connection.unsafe("SELECT @@SESSION.max_allowed_packet AS session_packet")) as Array<{
					session_packet?: unknown;
				}>;
				held = Number(row?.session_packet);
			} catch (err) {
				if (typeof ended === "function") ended();
				await connection.close().catch(() => undefined);
				throw err;
			}
			if (held >= packet) return { connection, ended };
			if (typeof ended === "function") ended();
			await connection.close();
		}
		throw new Error(
			`SqlSessionStorage: none of ${MYSQL_FITTING_CONNECTION_TRIES} MySQL connections holds a statement of ${packet} bytes`,
		);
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

	/** Refuse to start against a schema an external migration has not brought up to date. */
	async #assertSchema(): Promise<void> {
		const partsTable = `${this.#table}_parts`;
		const blobsTable = `${this.#table}_blobs`;
		const refsTable = `${this.#table}_refs`;
		const missing: string[] = [];
		const sessionColumns = await this.#columns(this.#table);
		if (sessionColumns.size === 0) missing.push(`table ${this.#table}`);
		else if (!sessionColumns.has("byte_len")) missing.push(`column ${this.#table}.byte_len`);
		// The tag column, on every engine but PostgreSQL (whose tag is `xmin`); the DDL to run is named.
		const writeIdColumn = this.#q.addColumns.find(added => added.column === "write_id");
		if (sessionColumns.size > 0 && writeIdColumn && !sessionColumns.has("write_id")) {
			missing.push(`column ${this.#table}.write_id (run: ${writeIdColumn.ddl})`);
		}
		if ((await this.#columns(partsTable)).size === 0) missing.push(`table ${partsTable}`);
		if ((await this.#columns(blobsTable)).size === 0) missing.push(`table ${blobsTable}`);
		if ((await this.#columns(refsTable)).size === 0) missing.push(`table ${refsTable}`);
		// CHAIN9: every journal write commits a receipt there (r6 section 10, 14.2/14.9); the DDL to run is named.
		const receipts = this.#q.receipts;
		if ((await this.#columns(receipts.name)).size === 0)
			missing.push(`table ${receipts.name} (run: ${receipts.create})`);
		// Only a store that claims reads the lease table; one that does not, as before, needs none. One that claims
		// needs its claim token, which a release's delete names (see LeaseQueries); the DDL to run is named for a
		// lease table made before the token, one with the lease's `holder` as the store's statements name it
		// (#namesHolder). A table without it is no lease table (as a lease table name that names the session table),
		// and the DDL would not make it one: on PostgreSQL #checkTables names what it lacks; on MySQL, whose start-up
		// reads no other lease column, its `holder` is named here, before a lock probe on the table
		// (#checkLockSyntax) could pass it by a lock refusal. A PostgreSQL table can have no column (MySQL and MariaDB
		// make none): that table is there, and #checkTables names the columns it lacks; only no relation is a missing
		// table.
		if (this.#gate === "row") {
			const leaseNames = await this.#columnNames(this.#leaseTable);
			const leaseColumns = new Set(leaseNames.map(name => name.toLowerCase()));
			const holder = this.#namesHolder(leaseNames);
			const claimToken = this.#q.lease?.addColumn;
			if (leaseColumns.size === 0) {
				const there =
					this.#adapter === "postgres" &&
					(
						(await this.#read("open", executor =>
							run(executor, PG_TABLE_COLUMNS, { table: this.#relation(this.#leaseTable) }),
						)) as unknown[]
					).length > 0;
				if (!there) missing.push(`table ${this.#leaseTable}`);
			} else if (!holder && this.#adapter === "mysql") missing.push(`column ${this.#leaseTable}.holder`);
			else if (claimToken && holder && !leaseColumns.has(claimToken.column)) {
				missing.push(`column ${this.#leaseTable}.${claimToken.column} (run: ${claimToken.ddl})`);
			}
		}
		if (missing.length === 0) return;
		throw new Error(
			`SqlSessionStorage: createTable is false, but the database has no ${missing.join(" and no ")}. ` +
				`Apply the schema in ${SCHEMA_DOCS}, or let create() apply it.`,
		);
	}

	/** The column names of `table` as the catalog gives them; none when it does not exist. */
	async #columnNames(table: string): Promise<string[]> {
		const rows = (await this.#read("open", executor =>
			run(executor, this.#q.columns, { table: this.#relation(table) }),
		)) as ColumnRow[];
		return rows.map(row => row.column_name);
	}

	async #columns(table: string): Promise<Set<string>> {
		return new Set((await this.#columnNames(table)).map(name => name.toLowerCase()));
	}

	/**
	 * Whether a lease table's column names, as the catalog gives them, hold the lease's `holder` as the store's
	 * statements name it, unquoted: on PostgreSQL that is `holder` exactly, since a quoted "HOLDER" is another column,
	 * which no statement of the store reaches (#checkTables refuses a table with it); MySQL matches a column name in
	 * any case.
	 */
	#namesHolder(names: readonly string[]): boolean {
		return names.some(name => (this.#adapter === "postgres" ? name : name.toLowerCase()) === "holder");
	}

	/** `name` as the store's statements spell it: with its schema on PostgreSQL once start-up read it. */
	#relation(name: string): string {
		return this.#schema === undefined ? name : `${quoteIdentifier(this.#schema)}.${name}`;
	}

	/**
	 * Run a read: on PostgreSQL in a `READ ONLY` transaction of its own (see
	 * {@link #postgres}), as every other statement there; elsewhere straight
	 * on the client. With `reservedCheck` on a MySQL client that has
	 * `reserve()`, the read runs on a connection reserved for it instead, as
	 * {@link #postgres} runs it: the check runs once the pool gave the
	 * connection, before anything is sent on it, and what it throws releases
	 * the connection and is thrown. A function it returns runs before the
	 * connection goes back to the pool, or is closed after a failed read (the
	 * check's owner may have closed it already). A MySQL client without
	 * `reserve()` runs the read on the client and never runs the check (see
	 * #claimHeads).
	 */
	async #read<T>(
		operation: PgOperation,
		work: (executor: SqlSessionStorageTransaction) => Promise<T>,
		reservedCheck?: (connection: SqlSessionStorageReservedConnection) => void | (() => void),
	): Promise<T> {
		if (this.#adapter === "postgres") {
			return this.#postgres(operation, "read", work, undefined, undefined, undefined, reservedCheck);
		}
		if (!reservedCheck || this.#adapter !== "mysql") return work(this.#client);
		const connection = await this.#reserveMysql();
		let returned: void | (() => void);
		try {
			returned = reservedCheck(connection);
		} catch (err) {
			await connection.release();
			throw err;
		}
		let result: T;
		try {
			result = await work(connection);
		} catch (err) {
			if (typeof returned === "function") returned();
			await connection.close().catch(() => undefined);
			throw err;
		}
		if (typeof returned === "function") returned();
		await connection.release();
		return result;
	}

	/** Run one read statement through {@link #read}, its values bound; `beforeRead` runs right before it goes out. */
	async #readOne(
		operation: PgOperation,
		query: Statement | string,
		values: StatementValues = {},
		reservedCheck?: (connection: SqlSessionStorageReservedConnection) => void | (() => void),
		beforeRead?: () => void,
	): Promise<SqlSessionStorageResult> {
		const statement = typeof query === "string" ? { sql: query, params: [] } : query;
		return this.#read(
			operation,
			executor => {
				beforeRead?.();
				return run(executor, statement, values);
			},
			reservedCheck,
		);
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
	 * store says so here, once.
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
		// Every journal write and every settle writes the receipt table (CHAIN9 r6 section 4), so it gets every check.
		tables.push([this.#q.receipts.name, PG_DECLARED_COLUMNS.receipts]);
		const problems: string[] = [];
		let pathIndexed = true;
		await this.#read("open", async executor => {
			// An idle-ended attempt may have seen a schema the successful retry no longer sees.
			problems.length = 0;
			const [cpath] = (await run(executor, PG_C_PATH_INDEXED, { table: this.#relation(this.#table) })) as Array<{
				indexed: boolean;
			}>;
			pathIndexed = cpath?.indexed === true;
			for (const [name, declared] of tables) {
				const relation = this.#relation(name);
				const rows = (await run(executor, PG_TABLE_COLUMNS, { table: relation })) as Array<
					TableColumnRow | { name: null }
				>;
				// No row: no relation of that name (#assertSchema's to report, or a table the store never reads). A
				// relation with no column answers one row with no name: it lacks every declared column.
				if (rows.length === 0) continue;
				const columns = rows.filter((row): row is TableColumnRow => row.name !== null);
				const found: string[] = [];
				for (const [column, type] of Object.entries(declared)) {
					const row = columns.find(candidate => candidate.name === column);
					if (!row) {
						// A store that claims nothing never writes or reads the lease row's claim token.
						const unread =
							this.#gate !== "row" && declared === PG_DECLARED_COLUMNS.lease && column === "claim_token";
						if (!unread) found.push(`no column ${column}`);
					} else if (row.type_oid !== row[`${type}_oid` as const] || Number(row.type_mod) !== -1) {
						found.push(`column ${column} of type ${row.type}, not ${type}`);
					}
				}
				for (const row of columns) {
					if (!(row.name in declared)) found.push(`column ${row.name}, which the store does not declare`);
					if (row.has_default) found.push(`a default on column ${row.name}`);
					if (row.generated !== "") found.push(`column ${row.name} generated from an expression`);
					if (row.identity !== "") found.push(`identity column ${row.name}`);
				}
				// The receipt table's own check constraint, the one the store makes, is accepted once, by its definition.
				let ownCheck: string | undefined;
				if (declared === PG_DECLARED_COLUMNS.receipts) {
					const checks = (await run(executor, PG_CHECK_CONSTRAINTS, { table: relation })) as CheckConstraintRow[];
					ownCheck = checks.find(check => check.definition.replaceAll('"', "") === PG_RECEIPT_STATE_CHECK)?.name;
				}
				for (const object of (await run(executor, PG_TABLE_OBJECTS, { table: relation })) as TableObjectRow[]) {
					if (object.kind === "constraint" && ownCheck !== undefined && object.name === ownCheck) {
						ownCheck = undefined;
						continue;
					}
					// A parent is not on the table: say what the table is, as its own problem.
					if (object.kind === "partition of" || object.kind === "inherits from") {
						const is = object.kind === "partition of" ? "is a partition of" : "inherits from";
						problems.push(`table ${relation} ${is} ${object.name}`);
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
							inheritance: `table ${object.name} inheriting from it`,
							"referenced by": `a foreign key of table ${object.name} referencing it`,
						}[object.kind] ?? `${object.kind} ${object.name}`,
					);
				}
				const needs =
					declared === PG_DECLARED_COLUMNS.blobs
						? BLOB_TABLE_NEEDS.blobs
						: declared === PG_DECLARED_COLUMNS.refs
							? BLOB_TABLE_NEEDS.refs
							: declared === PG_DECLARED_COLUMNS.ids
								? ID_TABLE_NEEDS
								: declared === PG_DECLARED_COLUMNS.receipts
									? RECEIPT_TABLE_NEEDS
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
					this.#idsPathIndexed = cpath?.indexed === true;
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
				if (found.length > 0) problems.push(`table ${relation} has ${found.join(", ")}`);
			}
		});
		this.#scopeReads = pathIndexed ? "range" : "scan";
		if (!pathIndexed) {
			logger.warn(
				'SqlSessionStorage: the session table has no index on path COLLATE "C", so a directory load reads every row',
				{
					table: this.#relation(this.#table),
					index: `CREATE INDEX ${this.#table}_cpath ON ${this.#relation(this.#table)} (path COLLATE "C")`,
				},
			);
		}
		if (problems.length === 0) return;
		throw new Error(
			`SqlSessionStorage: ${problems.join("; ")}. The store starts only on tables as ${SCHEMA_DOCS} gives them, ` +
				"with nothing else on them that could run code on its writes, and blob, reference, id and receipt tables " +
				"this login can write.",
		);
	}

	/**
	 * MySQL and SQLite: the blob and reference tables' primary keys, and on
	 * MySQL the privileges the store's blob writes and deletes need, each
	 * proved by a statement that changes no row ({@link DialectQueries.privilegeProbes}).
	 * A table without its key would take duplicate rows (MySQL) or refuse
	 * every insert (`ON CONFLICT` names the key); a missing grant would fail
	 * every write that names an image, or every session delete. The id table,
	 * when the store keeps it ({@link #ids}), the same way, with its columns
	 * and an index led by `session_id`.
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
		const probes = [...this.#q.privilegeProbes];
		const indexes = this.#q.ids.sidIndexes;
		if (this.#ids) {
			probes.push(...this.#q.ids.privilegeProbes);
			const columns = await this.#columns(idTable);
			const found = Object.keys(PG_DECLARED_COLUMNS.ids)
				.filter(column => !columns.has(column))
				.map(column => `no column ${column}`);
			if (indexes && (await this.#readOne("open", indexes, { table: idTable })).length === 0) {
				found.push("no index on column session_id");
			}
			if (found.length > 0) problems.push(`table ${idTable} has ${found.join(", ")}`);
		}
		for (const { table, privilege, probe } of probes) {
			try {
				await this.#fencedTransaction("open", [], transaction => run(transaction, probe, {}).then(() => undefined));
			} catch (err) {
				problems.push(`the store's login cannot ${privilege} on table ${table} (${toError(err).message})`);
			}
		}
		if (problems.length === 0) return;
		throw new Error(
			`SqlSessionStorage: ${problems.join("; ")}. The store starts only on blob, reference and id tables as ` +
				`${SCHEMA_DOCS} gives them, which this login can write.`,
		);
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
	 * The stored files whose names end in `_<id>.jsonl`; SQLite's `LIKE` also takes `id` in other letter case.
	 * Externally provisioned stores rely on the owner's id-table fill instead of a suffix scan.
	 */
	async findPathsNamedFor(id: string): Promise<SessionStorageIndexEntry[]> {
		if (!this.#createTable) return [];
		const pattern = `%!_${id.replace(/[!%_]/g, "!$&")}.jsonl`;
		return this.#indexRows("findPathsNamedFor", this.#q.loadNamed, { pattern });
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
			mtimeMs: rowNumber(row.mtime_ms),
		}));
	}

	/**
	 * The stored text and its title and the revision of the row it read, from one `UNION ALL` statement of the row
	 * and its parts. On PostgreSQL that statement runs in the store's READ COMMITTED transaction, whose statement
	 * reads one committed snapshot; on SQLite alone on the database ({@link #exclusive}). On MySQL it runs in
	 * {@link #inRevisionSnapshot}: on its own, at a session's or a server's READ UNCOMMITTED, it reads a peer's
	 * uncommitted row with the parts the peer has not replaced yet, a revision with bytes that no committed state
	 * holds.
	 */
	async readFull(path: string): Promise<SessionStorageFullRead | null> {
		const rows = (await this.#exclusive(() =>
			this.#adapter === "mysql"
				? this.#inRevisionSnapshot(snapshot => run(snapshot, this.#q.readFull, { path }))
				: this.#readOne("readFull", this.#q.readFull, { path }),
		)) as ContentRow[];
		let session: ContentRow | undefined;
		const parts: Array<WindowPiece & { text: string }> = [];
		for (const row of rows) {
			rowOfPath(row.path, path, "readFull.path");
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
		if (session === undefined) {
			refuseOrphanParts(parts.length, path, "readFull.kind");
			return null;
		}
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
		return {
			text: pieces.map(piece => piece.text).join(""),
			title: rowTitle(session),
			journalRevision: { size, tag: this.#tagOf(session.tag) },
		};
	}

	/**
	 * `path`'s revision now, from one statement: `absent` when it has no row. On MySQL the statement runs in
	 * {@link #inRevisionSnapshot}, as {@link readFull}'s does: at READ UNCOMMITTED it reads a peer's uncommitted tag.
	 */
	async readStoredRevision(path: string): Promise<JournalRevision> {
		const query = this.#q.storedRevision;
		const [row] = (await this.#exclusive(() =>
			this.#adapter === "mysql"
				? this.#inRevisionSnapshot(snapshot => run(snapshot, query, { path }))
				: this.#readOne("readFull", query, { path }),
		)) as RevisionRow[];
		return this.#revisionOf(path, row);
	}

	/** The revision of `path`'s row as a statement read it (`byte_len` and the tag); `absent` for no row. */
	#revisionOf(path: string, row: RevisionRow | undefined): JournalRevision {
		return row
			? { size: this.#measured(path, row.byte_len, "revision.byte_len"), tag: this.#tagOf(row.tag) }
			: "absent";
	}

	/**
	 * MySQL: `read`, a read that returns a path's revision, with its statements in one committed snapshot of the row
	 * and its parts that the store enforces, whatever the level of the session or the server: on a connection
	 * `reserve()` gives it (every MySQL client has one; `init()` refuses a client without it), in a transaction at
	 * REPEATABLE READ ({@link openReadSnapshot}), ended by `COMMIT` ({@link endReadSnapshot}), as
	 * {@link #inReadSnapshot} runs a chunked read. A consistent read at that level reads committed versions of one
	 * snapshot and waits for no lock.
	 */
	async #inRevisionSnapshot(
		read: (snapshot: SqlSessionStorageTransaction) => Promise<SqlSessionStorageResult>,
	): Promise<SqlSessionStorageResult> {
		const connection = await this.#reserveMysql();
		await openReadSnapshot(connection);
		let result: SqlSessionStorageResult;
		try {
			result = await read(connection);
		} catch (err) {
			// The read's own error is the one thrown, whatever the end of its transaction gives.
			await endReadSnapshot(connection).catch(() => undefined);
			throw err;
		}
		await endReadSnapshot(connection);
		return result;
	}

	/** The tag of a row whose tag column read `value` (`xmin` as text, or `write_id`). */
	#tagOf(value: unknown): JournalTag {
		let text: string | null;
		if (value === null || value === undefined) text = null;
		else if (typeof value === "string") text = value;
		else if (value instanceof Uint8Array) text = Buffer.from(value).toString("latin1");
		else columnRefused("a tag that is not text", "revision.tag", typeof value);
		return this.#adapter === "postgres" ? xminTag(text ?? "") : writeIdTag(text);
	}

	/** `path`'s row and its tag, locked as {@link DialectQueries.lockSize} locks it; `absent` when it has none. */
	async #lockRevision(transaction: SqlSessionStorageTransaction, path: string): Promise<JournalRevision> {
		const [row] = (await run(transaction, this.#q.lockRevision, { path })) as RevisionRow[];
		return this.#revisionOf(path, row);
	}

	/**
	 * Compare `path`'s row, locked, with the frozen expectation the write's request holds of it (CHAIN9 section 3): its
	 * revision, or no row (`absent`); `any` compares nothing. A request with no expectation of it yet captures it
	 * here, through `onBase`, the row this attempt locked (before its `COMMIT` hand-off). A mismatch refuses the write
	 * (a known refusal, `not sent`). `createOnly`: the write inserts only a missing row, which itself refuses a row a
	 * peer made, so an `absent` expectation needs no read. `known`: the row's revision as the caller's lock found it
	 * (a MySQL row the lock did not take, absent), read no more.
	 */
	async #expectRow(
		transaction: SqlSessionStorageTransaction,
		path: string,
		base: JournalWriteBase | undefined,
		createOnly = false,
		known?: JournalRevision,
	): Promise<void> {
		const request = base?.request;
		if (!request) return;
		const expected = request.expect.get(path);
		if (expected === "any" || (expected === "absent" && createOnly)) return;
		if (expected === undefined && !base?.onBase) return;
		const found = known ?? (await this.#lockRevision(transaction, path));
		if (expected === undefined) {
			base?.onBase?.(path, found);
			return;
		}
		if (expected === "absent" ? found === "absent" : sameRevision(expected, found)) return;
		throw new SessionWriteConflictError(
			path,
			expected === "absent" ? null : expected.size,
			found === "absent" ? null : found.size,
			{ foundRevision: found, tagged: true },
		);
	}

	/**
	 * The `{size, tag}` result of a write that leaves `path`'s row (CHAIN9 section 3), read with {@link #lockRevision}
	 * in the write's own transaction, after its statements: the row it commits (its own `write_id`, or on PostgreSQL
	 * its own transaction's `xmin`). A row it removed is `{size: -1}`.
	 */
	async #leftResult(transaction: SqlSessionStorageTransaction, path: string): Promise<RequestRevision> {
		const left = await this.#lockRevision(transaction, path);
		return left === "absent" ? { size: -1 } : { size: left.size, tag: left.tag };
	}

	/**
	 * Compare `path`'s row, locked, with a write's base: its size with `expectedSize` (a `null` base expects no row)
	 * and, when given, its tag with `expectedTag`. A row that differs refuses the write with
	 * {@link SessionWriteConflictError}, carrying the locked row's revision.
	 */
	async #checkRevision(
		transaction: SqlSessionStorageTransaction,
		path: string,
		expectedSize: number | null | undefined,
		expectedTag: JournalTag | undefined,
	): Promise<JournalRevision> {
		const found = await this.#lockRevision(transaction, path);
		const matches =
			found === "absent"
				? expectedSize === null
				: (expectedSize === undefined || found.size === expectedSize) &&
					(expectedTag === undefined || found.tag === expectedTag);
		if (!matches) {
			throw new SessionWriteConflictError(path, expectedSize ?? null, found === "absent" ? null : found.size, {
				foundRevision: found,
				tagged: expectedTag !== undefined,
			});
		}
		return found;
	}

	async readSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
		keepBom = false,
		/**
		 * The check of the read's reserved connection, on PostgreSQL and on a MySQL client with `reserve()` (see
		 * {@link #read}): a claim's bound (see #claimHeads).
		 */
		reservedCheck?: (connection: SqlSessionStorageReservedConnection) => void | (() => void),
		/** What runs right before the read goes out, and may stop it by throwing: a claim's bound too. */
		beforeRead?: () => void,
	): Promise<[prefix: string, suffix: string, title: SessionStorageReadTitle]> {
		const rows = (await this.#exclusive(() =>
			this.#readOne(
				"readSlices",
				this.#q.readSlices,
				{ path, prefix: prefixBytes, suffix: suffixBytes },
				reservedCheck,
				beforeRead,
			),
		)) as SliceRow[];
		let session: SliceRow | undefined;
		const partRows: Array<{ kind: number; row: SliceRow }> = [];
		for (const row of rows) {
			rowOfPath(row.path, path, "readSlices.path");
			const kind = rowKind(row.kind, "readSlices.kind", 2);
			if (kind !== 0) partRows.push({ kind, row });
			else if (session !== undefined) columnRefused(CLIENT_ROWS_OVERLAP, "readSlices.kind");
			else session = row;
		}
		if (!session) {
			refuseOrphanParts(partRows.length, path, "readSlices.kind");
			throw enoent(path);
		}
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
			// The parts of each path. The statement reads them only for a path whose session row it reads too, so
			// parts a delete left under a path with no session row (a created session drops them) are not here.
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
			// A path with parts here and no session row is a file the client dropped the session row of: left out,
			// it would read as a path the store does not hold.
			for (const [path, pieces] of parts) {
				if (!sessions.has(path)) refuseOrphanParts(pieces.length, path, "readHeads.kind");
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
			rowOfPath(row.path, path, "readFrom.path");
			if (rowKind(row.kind, "readFrom.kind", 1) === 1) {
				partRows.push(row);
				continue;
			}
			if (session !== undefined) columnRefused(CLIENT_ROWS_OVERLAP, "readFrom.kind");
			session = row;
		}
		if (session === undefined) {
			refuseOrphanParts(partRows.length, path, "readFrom.kind");
			return null;
		}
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
		const capped = (title ? titled.maxBytes : maxBytes) !== undefined;
		if (bounds.offset < 0) {
			// Only an untitled window starts before byte 0 (a titled one takes a negative offset as byte 0). The session
			// row's bytes are where the database's own `substr` placed position `offset + 1`, as many as its `want` says,
			// and its parts follow them: they tile the file from where the row's own content ends up to the window's end
			// or the file's, as the parts of a window from inside that content do, and the read takes at most the
			// window's take of the row's bytes and those parts together.
			const partsFrom = rowCount(session.content_len, "readFrom.content_len");
			const held = tiledPieces(
				pieces.map(piece => ({ ...piece, length: piece.bytes.byteLength })),
				partsFrom,
				Math.max(partsFrom, Math.min(bounds.end, size)),
				"readFrom.bytes",
				capped,
			);
			const joined = Buffer.concat([sessionBytes, ...held.map(piece => piece.bytes)]);
			return { bytes: capped ? joined.subarray(0, bounds.take) : joined, size, title };
		}
		// The rows tile the window from its offset ({@link tiledWindow}). Each piece is capped on its own and the
		// window as a whole, so a capped window's last piece may run past the window, which is cut there; a part
		// that begins inside a capped window still projects up to the whole cap from its own start, so only where
		// each piece begins tells a left-out first part from the window. A dropped row leaves a gap, a row answered
		// twice an overlap, and both are refused rather than read as the window.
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
	 * `start_offset` order, one page per query: the parts that start within
	 * the page's span of where the read is, each part a chunk of its own. The
	 * first page spans {@link FIRST_PAGE_SPAN_BYTES} from `fromByte` and each
	 * next one twice the last, up to {@link PAGE_SPAN_BYTES}, so a reader that
	 * stops early fetches little past where it stopped. The read stops at the
	 * size its first query saw, so an append made meanwhile, which only adds
	 * parts past it, is left out. Each statement of the read returns at most
	 * {@link READ_PAGE_BYTES}, every column of every row counted as the client
	 * gets it (text as its UTF-8 bytes, whatever encoding the database stores
	 * it in): the first query holds the title columns when they fit and as
	 * much of the row's own content as that leaves room for beside the rest of
	 * its answer; title columns that do not fit come in pieces
	 * (`DialectQueries.readChunksTitle`), and so does the rest of the head
	 * (`DialectQueries.readChunksHead`); a page stops at the part before the
	 * one that would pass the bound with its path and start, and the next page
	 * starts where it stopped; and a part longer than the bound comes in pieces
	 * (`DialectQueries.readPartPiece`). Only a path too long for the bound is
	 * refused, by name, before the first query.
	 *
	 * With `maxBytes` the read stops after that many bytes, or at that size
	 * when it is sooner, and fetches no byte past its stop: the first query
	 * takes at most that many of the row's own bytes, no page asks for a part
	 * that starts at or after the stop, and the part that holds the stop comes
	 * back only up to it (`DialectQueries.readPartsTo`). A read whose stop comes
	 * before the size fetches nothing of the session's end, so only the checks
	 * of the session's end that a read to the size makes (its parts reach the
	 * size; on MySQL, it fetched the last part the first query saw) do not
	 * apply to it; the page checks and the checks at its end apply as below,
	 * over the bytes it yielded, so it yields one body's bytes or fails.
	 *
	 * A full write or a delete replaces every part of the session, the one the
	 * read starts at included; on PostgreSQL a full write keeps the parts after
	 * its last change ({@link #keptRun}), so a read that starts in one it did
	 * not move reads on only bytes both bodies hold. So on PostgreSQL and
	 * SQLite the query of each page also checks, in the same statement, that
	 * this part still has the row identity the first query saw, and finds no
	 * parts when it does not: its `xmin`, which changes with every insert and
	 * update, or its rowid, which no part inserted in a later millisecond
	 * takes over (see `DialectQueries.partRowids`). A page with no part where
	 * the read is, a part that does not start where the previous one ended,
	 * or parts that end short of the size mean a full write or a delete
	 * replaced the parts during the read; it then fails with
	 * {@link SessionReadConflictError} instead of yielding a mix of two bodies.
	 *
	 * A writer older than SQLite's rowid rule still hands a new part the
	 * largest rowid plus one, which after a delete or a truncate can be the
	 * rowid of the part the read started at; so does SQLite itself for a part
	 * the rule finds no room for below 2^63, and so can the rule in the cases
	 * `partRowids` names (a part deleted and another inserted in the same
	 * millisecond, a clock that went back). So on SQLite the query of each
	 * page also checks, in the same statement, that the last part already
	 * fetched is still at its offset with the same bytes. A re-create that
	 * gives the part the read started at its rowid back and holds exactly the
	 * bytes of that last part at its offset, while it differs before and
	 * after it, passes both page checks; the check at the read's end catches
	 * it. Right before its first query, in the same turn of the call queue,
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
	 * there is a read conflict; an append past the range is not. When they
	 * moved again during that check pass, a write may have made it read the
	 * same mix the read yielded, so it reads the range once more and accepts
	 * it only when that second check pass matches too: at most two check
	 * passes, and a pass that differs is a read conflict at once.
	 *
	 * MySQL has no row identity. Its first query also takes the session's last
	 * part, the last one starting before the size, in the same statement and so
	 * from the same state as the size: its start and its SHA-256. When the read
	 * fetches the part at that start it must hold those bytes, and a read that
	 * ends must have fetched it, or the read is a conflict: a full write between
	 * two pages that grows the session past the old size, a part of the new
	 * body ending right there, passes the page checks and holds the bytes the
	 * read fetched, but it changes that last part, as does any rewrite that
	 * grows or shifts it. The read also checks what it yielded with one query,
	 * which computes the digest of those bytes as the database holds them then
	 * (`DialectQueries.readChunksDigest`): the head, and every part from the one
	 * the read started at to the last one it yielded, whole even where the read
	 * yielded it from `fromByte` on. One that differs from the digest the read
	 * computed over the same parts, each added before it went out, is a read
	 * conflict too. Neither sees a full write between two pages that keeps
	 * every part boundary up to the old size and the old last part byte for
	 * byte and differs only in same-length bytes of parts fetched after it; the
	 * read then yields the start of the new body as a whole one. Taking the
	 * digest of the whole read in the first query would see it, but makes every
	 * read, a probe that stops after its first page included, hash the whole
	 * session on the server (a probe of a 256 MiB session took 5,723 ms instead
	 * of 49 ms on MySQL 8.4). PostgreSQL and SQLite see it by row identity.
	 *
	 * Both end checks also run on early return: a consumer that leaves its
	 * loop must not accept a mix just because it stopped before the read
	 * finished. One query's bytes need no check because they share a snapshot.
	 *
	 * SQLite counts a titled first query as a source even when all bytes come
	 * from one later page, and its check passes compare title, source and time
	 * too. MySQL reads from inside the title slot use one REPEATABLE READ
	 * snapshot when reserve() is available. The snapshot ends and returns its
	 * connection before the end digest query, so two readers cannot each hold
	 * one connection while waiting for another in a pool of two.
	 *
	 * The start record carries the revision of the row the first query read
	 * (`journalRevision`). On MySQL that is a committed revision only in the
	 * snapshot transaction (with `reserve()` at REPEATABLE READ; without, a
	 * transaction whose first statement locks the row in share mode), so a
	 * MySQL read from past the title slot, which runs in none, gives no
	 * revision. On SQLite the first query counts as a query of what the read
	 * gives whatever the read's offset, so the check at the read's end runs
	 * for one page too: a check pass must find the same bytes, and the same
	 * title where the read starts inside the title slot. An append by another
	 * store during the read does not fail it: the read gives the bytes up to
	 * the size its start record names.
	 */
	async *readChunks(path: string, fromByte: number, maxBytes?: number): AsyncGenerator<SessionStorageChunk> {
		const digestQuery = this.#q.readChunksDigest;
		const pass: ChunksPass = {
			digest: digestQuery ? Buffer.alloc(CHUNKS_DIGEST_BYTES) : undefined,
			// SQLite: with it the pass takes the mark the check at the read's end compares (see above).
			hash: this.#sqliteWrites ? new Bun.CryptoHasher("sha256") : undefined,
			yielded: 0,
			first: 0,
			next: 0,
			sources: 0,
		};
		let failed = false;
		try {
			if (this.#adapter === "mysql" && fromByte < SESSION_TITLE_SLOT_BYTES) {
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
					// The head is one item of the digest however many statements fetched it: the bytes of it the read
					// fetched, which the check reads the same way from the read's offset.
					if (pass.head?.hash) addChunkDigest(pass.digest, pass.head.hash.digest());
					const { row_from } = readFromBounds(fromByte, maxBytes);
					await this.#confirmChunksDigest(
						path,
						{ query: digestQuery, digest: pass.digest },
						{
							path,
							offset: fromByte,
							row_from,
							take: pass.head?.bytes ?? 0,
							first: pass.first,
							end: pass.next,
						},
					);
				} else if (pass.mark !== undefined) {
					await this.#confirmChunks(path, fromByte, pass);
				}
			}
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
			yield { title: pass.title, journalRevision: pass.journalRevision };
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
	 * it with that level pending or the transaction open. Every MySQL client
	 * has `reserve()`: `init()` refuses one without it.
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
		const connection = await this.#reserveMysql();
		await openReadSnapshot(connection);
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
	 * A statement of a chunked read: in the read's snapshot transaction when it has one (MySQL), else on its own
	 * as a `readChunks` read.
	 */
	#readChunksOne(pass: ChunksPass, query: Statement, values: StatementValues): Promise<SqlSessionStorageResult> {
		return pass.snapshot ? run(pass.snapshot, query, values) : this.#readOne("readChunks", query, values);
	}

	/**
	 * The first query of a pass of {@link readChunks} over `path` from
	 * `fromByte`, of at most `maxBytes` bytes when given ({@link readFromBounds}):
	 * its row, with the session's size, and the title it read, recorded in
	 * `pass`. A path too long for the bound of the read's statements, which
	 * return it twice in the first, is refused by name with its size before
	 * any statement runs ({@link READ_PAGE_BYTES}). With the row's revision,
	 * which on MySQL only a read in a snapshot transaction gives
	 * ({@link ChunksPass.journalRevision}).
	 */
	async #startPass(
		path: string,
		fromByte: number,
		pass: ChunksPass,
		maxBytes?: number,
	): Promise<{ row: ChunksStartRow; size: number }> {
		const pathBytes = Buffer.byteLength(path);
		if (CHUNKS_START_FIXED_BYTES + 2 * pathBytes > READ_PAGE_BYTES) {
			throw new Error(
				`SqlSessionStorage: a path of ${pathBytes} bytes is too long for a chunked read, whose first statement ` +
					`returns the path twice within ${READ_PAGE_BYTES} bytes: at most ` +
					`${Math.floor((READ_PAGE_BYTES - CHUNKS_START_FIXED_BYTES) / 2)} bytes`,
			);
		}
		const { row_from, take } = readFromBounds(fromByte, maxBytes);
		const rows = (await this.#exclusive(async () => {
			// The read's own pass on SQLite: its start mark, with no write of this client between it and the query.
			if (pass.hash) pass.mark = await this.#sqliteMark(path);
			const values = { path, offset: fromByte, row_from, take, most: READ_PAGE_BYTES };
			return this.#readChunksOne(pass, this.#q.readChunksStart, values);
		})) as ChunksStartRow[];
		// Every row is this file's own ({@link rowOfPath}), and one is its session row (`kind` 0). The statement reads
		// the session's first part only beside that row, so an answer that holds the part without the row is the
		// client's, and is refused rather than read as a file that is not there ({@link refuseOrphanParts}).
		let row: ChunksStartRow | undefined;
		let parts = 0;
		for (const each of rows) {
			rowOfPath(each.path, path, "readChunksStart.path");
			if (rowKind(each.kind, "readChunksStart.kind", 1) === 1) parts++;
			else if (row === undefined) row = each;
			else columnRefused(CLIENT_ROWS_OVERLAP, "readChunksStart.kind");
		}
		if (row === undefined) {
			refuseOrphanParts(parts, path, "readChunksStart.kind");
			throw enoent(path);
		}
		const size = this.#measured(path, row.byte_len, "readChunksStart.byte_len");
		pass.title = rowTitle(titlesLeftOut(row) ? await this.#startTitle(path, pass, row) : row);
		const revision: JournalRevision = { size, tag: this.#tagOf(row.tag) };
		pass.journalRevision = this.#adapter === "mysql" && !pass.snapshot ? undefined : revision;
		return { row, size };
	}

	/**
	 * The title columns that the first query of a chunked read had no room for (`titles_out`), in pieces within
	 * {@link READ_PAGE_BYTES} (`DialectQueries.readChunksTitle`), all from the version of the session row that query
	 * read, or the read is a conflict: PostgreSQL checks the row's identity in each statement; MySQL compares each
	 * statement's digest of the three columns with the others and with what the pieces assemble to; SQLite takes
	 * the read's mark ({@link #sqliteMark}) before each statement and after the last, and finds it unchanged.
	 */
	async #startTitle(path: string, pass: ChunksPass, row: ChunksStartRow): Promise<TitleColumns> {
		const columns = [
			{ len: "title_len", piece: "title_piece", from: "title_from", take: "title_take" },
			{ len: "source_len", piece: "source_piece", from: "source_from", take: "source_take" },
			{ len: "time_len", piece: "time_piece", from: "time_from", take: "time_take" },
		] as const;
		// Beside the pieces, each statement returns the path, three lengths and, on MySQL, the digest.
		const room = READ_PAGE_BYTES - Buffer.byteLength(path) - columns.length * ROW_INTEGER_BYTES - SHA256_HEX_BYTES;
		const sqlite = this.#adapter === "sqlite";
		const pieces: Uint8Array[][] = columns.map(() => []);
		const got = columns.map(() => 0);
		let lengths: Array<number | null> | undefined;
		let digest: string | undefined;
		let mark: string | undefined;
		const sameMark = async (): Promise<void> => {
			const now = await this.#sqliteMark(path);
			if (mark !== undefined && now !== mark) throw new SessionReadConflictError(path);
			mark = now;
		};
		for (;;) {
			// Each column's next piece in turn, as many of its bytes as the room has left; before the lengths are
			// known, the room goes to the first column.
			let left = room;
			const takes = columns.map((_, i) => {
				const take = Math.min(left, lengths === undefined ? left : Math.max(0, (lengths[i] ?? 0) - got[i]));
				left -= take;
				return take;
			});
			const values: Record<string, string | number | null> = { path, row_id: row.row_id ?? null };
			columns.forEach((column, i) => {
				values[column.from] = got[i] + 1;
				values[column.take] = takes[i];
			});
			const rows = (await this.#exclusive(async () => {
				if (sqlite) await sameMark();
				return this.#readChunksOne(pass, this.#q.readChunksTitle, values);
			})) as ChunksTitleRow[];
			const [answer] = rows;
			// No row: the session is gone or, on PostgreSQL, another version since the first query.
			if (!answer) throw new SessionReadConflictError(path);
			if (rows.length > 1) columnRefused(CLIENT_ROWS_OVERLAP, "readChunksTitle.path");
			rowOfPath(answer.path, path, "readChunksTitle.path");
			const now = columns.map(column => {
				const value = answer[column.len];
				return value === null || value === undefined ? null : rowCount(value, `readChunksTitle.${column.len}`);
			});
			if (lengths === undefined) lengths = now;
			else if (now.some((length, i) => length !== lengths?.[i])) throw new SessionReadConflictError(path);
			if (this.#adapter === "mysql") {
				const said = rowText(answer.title_digest, "readChunksTitle.title_digest").toLowerCase();
				if (digest !== undefined && said !== digest) throw new SessionReadConflictError(path);
				digest = said;
			}
			const known = lengths;
			columns.forEach((column, i) => {
				const expected = Math.max(0, Math.min(takes[i], (known[i] ?? 0) - got[i]));
				const piece = windowRowBytes(answer[column.piece], expected, `readChunksTitle.${column.piece}`);
				if (piece && piece.byteLength > 0) pieces[i].push(piece);
				got[i] += piece?.byteLength ?? 0;
			});
			if (columns.every((_, i) => got[i] >= (known[i] ?? 0))) break;
		}
		if (sqlite) await this.#exclusive(sameMark);
		const known = lengths;
		const bytes = pieces.map(held => Buffer.concat(held));
		if (digest !== undefined) {
			const own = new Bun.CryptoHasher("sha256");
			bytes.forEach((held, i) => {
				own.update(`${i > 0 ? ":" : ""}${known[i] ?? -1}:`);
				own.update(held);
			});
			if (own.digest("hex") !== digest) throw new SessionReadConflictError(path);
		}
		const text = (i: number): string | null => (known[i] === null ? null : bytes[i]!.toString("utf8"));
		return { title: text(0), title_source: text(1), title_updated_at: text(2) };
	}

	/**
	 * The next piece of a chunked read's head that its first query had no room for: the row's own content from byte
	 * `at`, `left` bytes of it or as many as {@link READ_PAGE_BYTES} leaves room for beside the row's path and its
	 * content's length, whichever is fewer (`DialectQueries.readChunksHead`). Its content must still be `ownBytes`
	 * long, on PostgreSQL the session row still the version the first query read (`row_id`) and, on PostgreSQL and
	 * SQLite, the part the read started at (`anchor`) still the one the first query saw, or a write replaced the
	 * session since and the read is a conflict: no head of one version and rest of another.
	 */
	async #headPiece(
		path: string,
		pass: ChunksPass,
		at: number,
		left: number,
		ownBytes: number,
		anchor: {
			anchor: number;
			anchor_id: number | string | null;
			row_id: string | null;
		},
	): Promise<Uint8Array> {
		const room = READ_PAGE_BYTES - Buffer.byteLength(path) - ROW_INTEGER_BYTES;
		if (room < 1) {
			throw new Error(
				`SqlSessionStorage: a path of ${Buffer.byteLength(path)} bytes leaves no room for the session's bytes ` +
					`in a read's statement of ${READ_PAGE_BYTES} bytes`,
			);
		}
		const take = Math.min(left, room);
		const rows = (await this.#exclusive(() =>
			this.#readChunksOne(pass, this.#q.readChunksHead, { path, row_from: at + 1, take, ...anchor }),
		)) as ChunksHeadRow[];
		const [row] = rows;
		// No row: the session, or the part the read started at, is gone since the first query.
		if (!row) throw new SessionReadConflictError(path);
		if (rows.length > 1) columnRefused(CLIENT_ROWS_OVERLAP, "readChunksHead.path");
		rowOfPath(row.path, path, "readChunksHead.path");
		if (rowCount(row.content_len, "readChunksHead.content_len") !== ownBytes) {
			throw new SessionReadConflictError(path);
		}
		pass.sources++;
		// Exactly the bytes asked for, as every window row holds its own count ({@link windowRowBytes}).
		return windowRowBytes(row.head, take, "readChunksHead.head") ?? EMPTY_BYTES;
	}

	/**
	 * The part at `pass.next`, which no page had room for (`DialectQueries.readParts` stops before a part that
	 * alone passes {@link READ_PAGE_BYTES}), in byte ranges within that bound (`DialectQueries.readPartPiece`),
	 * each with the page's `checks`, up to `stop`. A part that would fit a page came back in none because the page's
	 * checks failed: a write since, and the read is a conflict, as is a part whose length changes between pieces
	 * or that is gone. On PostgreSQL and SQLite the pieces start at `state.skip`, where the read starts in the part;
	 * on MySQL, whose read digests every part it fetched whole (see `DialectQueries.readChunksDigest`), at the
	 * part's start, and the bytes before `state.skip` are hashed and not yielded.
	 */
	async *#partPieces(
		path: string,
		pass: ChunksPass,
		stop: number,
		cut: number | null,
		state: { skip: number },
		checks: StatementValues,
	): AsyncGenerator<Uint8Array> {
		const start = pass.next;
		const pathBytes = Buffer.byteLength(path);
		// Beside the piece, the statement returns the path and the part's length.
		const room = READ_PAGE_BYTES - pathBytes - ROW_INTEGER_BYTES;
		const hash = pass.digest ? new Bun.CryptoHasher("sha256").update(`${start}:`) : undefined;
		const from = state.skip;
		let at = hash ? 0 : from;
		let length: number | undefined;
		// The part's bytes the read takes: up to `stop`, and, once the first piece says it, up to the part's end.
		let want = stop - start;
		for (;;) {
			const take = Math.max(0, Math.min(room, want - at));
			const rows = (await this.#exclusive(() =>
				this.#readChunksOne(pass, this.#q.readPartPiece, { path, start, row_from: at + 1, take, ...checks }),
			)) as PartPieceRow[];
			const [row] = rows;
			// No row: the part is gone, or the checks failed, since the read's first query.
			if (!row) throw new SessionReadConflictError(path);
			if (rows.length > 1) columnRefused(CLIENT_ROWS_OVERLAP, "readPartPiece.path");
			rowOfPath(row.path, path, "readPartPiece.path");
			const len = rowCount(row.content_len, "readPartPiece.content_len");
			if (length === undefined) {
				length = len;
				// What the page would have returned of the part: whole, or its bytes before the cut.
				const paged = cut === null ? len : Math.min(len, cut - start);
				if (paged + pathBytes + ROW_INTEGER_BYTES <= READ_PAGE_BYTES) throw new SessionReadConflictError(path);
				want = Math.min(len, stop - start);
			} else if (len !== length) {
				throw new SessionReadConflictError(path);
			}
			const asked = Math.max(0, Math.min(take, length - at));
			const piece = windowRowBytes(row.piece, asked, "readPartPiece.piece") ?? EMPTY_BYTES;
			pass.sources++;
			// As fetched, before the piece goes out: the read may be closed at its `yield`.
			hash?.update(piece);
			const out = at < from ? piece.subarray(Math.min(piece.byteLength, from - at)) : piece;
			at += piece.byteLength;
			if (at >= want) {
				// The part's last piece: the end of what the read fetched of it, and on MySQL its digest.
				pass.next = start + want;
				if (hash) {
					const digest = hash.digest();
					if (pass.tail?.start === start) {
						if (!digest.equals(pass.tail.digest)) throw new SessionReadConflictError(path);
						pass.tail.fetched = true;
					}
					if (pass.digest) addChunkDigest(pass.digest, digest);
				}
				state.skip = Math.max(0, from - want);
			}
			if (out.byteLength > 0) {
				pass.hash?.update(out);
				pass.yielded += out.byteLength;
				yield out;
			}
			if (at >= want) return;
			// A piece that brought nothing would ask for the same bytes again.
			if (piece.byteLength === 0) throw new SessionReadConflictError(path);
		}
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
	 * ends when that is sooner, and then fetches no byte past its end: no page
	 * asks for a part that starts there or later, and the part that holds it
	 * comes back only up to it. Only a pass that ends at the size checks the
	 * session's end: that its parts reach the size, which a pass with `length`
	 * reaches by construction (the part that holds its end comes back cut
	 * there), and on MySQL that it fetched the last part the first query saw.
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
		// With `length`, the byte no page fetches a part from or a byte past (`DialectQueries.readPartsTo`).
		const cut = length === undefined ? null : stop;
		const page = cut === null ? this.#q.readParts : this.#q.readPartsTo;
		const pagePath = cut === null ? "readParts.path" : "readPartsTo.path";
		if (toEnd && row.tail_digest && row.tail_part !== null && row.tail_part !== undefined) {
			const start = rowCount(row.tail_part, "readChunksStart.tail_part");
			pass.tail = { start, digest: Buffer.from(row.tail_digest, "hex"), fetched: false };
		}
		// Every number of the start row as `readFull` reads its own ({@link rowCount}): `first_part` is a part's
		// start or the statement's own -1 for none, and nothing else.
		const firstPart = rowInteger(row.first_part, "readChunksStart.first_part", CLIENT_COLUMN_NOT_A_COUNT, -1);
		const ownBytes = rowCount(row.content_len, "readChunksStart.content_len");
		// The statement names the last part that starts at or before the read's offset, or the end of the row's own
		// content when that is later: a part past both is a later part than the one the read starts in, and reading
		// from it would drop the bytes before it with no error. It is the client's answer, not a write's.
		if (firstPart > Math.max(fromByte, ownBytes)) {
			columnRefused(
				CLIENT_ROWS_SHORT_OF_WINDOW,
				"readChunksStart.first_part",
				`${path}: part ${firstPart} for a read from byte ${fromByte}, the row's own content ${ownBytes} bytes`,
			);
		}
		const anchor = { anchor: firstPart, anchor_id: row.first_id, row_id: row.row_id ?? null };
		pass.first = firstPart < 0 ? ownBytes : firstPart;
		pass.next = pass.first;
		let skip = Math.max(0, fromByte - pass.next);
		// SQLite: the last part fetched, which the next page's query finds unchanged; none yet.
		let last = this.#adapter === "sqlite" ? { last: -1, last_content: "" } : undefined;
		// The row's own content from `fromByte`, which this read takes bytes from only where it starts inside that
		// content — a session an older version of this store wrote into its row. The statement projects `''`
		// otherwise, which a client may answer with nothing. The column holds exactly the bytes between `fromByte`
		// and the end of the row's content or of the read, whichever comes first, as every window row holds its own
		// count ({@link windowRowBytes}): read short, the chunks would be missing bytes from the middle of the
		// session and say nothing; read long, bytes the row does not hold there would go out ahead of the parts.
		const wantHead = fromByte < ownBytes ? Math.min(ownBytes - fromByte, Math.max(0, stop - fromByte)) : 0;
		// The first query holds as much of it as its bound leaves room for beside the rest of its answer
		// ({@link chunksStartRoom}), and each next query of the head the next piece, up to the bound each
		// ({@link #headPiece}).
		const rowHead =
			windowRowBytes(row.head, Math.min(wantHead, chunksStartRoom(path, row)), "readChunksStart.head") ??
			EMPTY_BYTES;
		// The first query gave the head, or, for a read whose storage lays the title over its bytes and that
		// runs in no snapshot, the title: the end check pairs it with the pages, as a head. On SQLite it always
		// counts as a source, so one page runs the end check too.
		if (
			rowHead.byteLength > 0 ||
			(pass.title && fromByte < SESSION_TITLE_SLOT_BYTES && !pass.snapshot) ||
			this.#adapter === "sqlite"
		) {
			pass.sources++;
		}
		if (wantHead > 0) {
			const head = {
				bytes: 0,
				hash: pass.digest ? new Bun.CryptoHasher("sha256").update(`${fromByte}:`) : undefined,
			};
			pass.head = head;
			for (let piece = rowHead; ;) {
				// As fetched, before the piece goes out: the read may be closed at its `yield`.
				head.hash?.update(piece);
				head.bytes += piece.byteLength;
				if (piece.byteLength > 0) {
					pass.hash?.update(piece);
					pass.yielded += piece.byteLength;
					yield piece;
				}
				if (head.bytes >= wantHead) break;
				piece = await this.#headPiece(path, pass, fromByte + head.bytes, wantHead - head.bytes, ownBytes, anchor);
			}
		}
		if (fromByte >= stop) return;
		for (let span = FIRST_PAGE_SPAN_BYTES; pass.next < stop; span = Math.min(span * 2, PAGE_SPAN_BYTES)) {
			// The first page starts at the part `fromByte` lies in, but spans from `fromByte` itself.
			const reach = Math.max(pass.next, fromByte) + span;
			const end = cut === null ? reach : Math.min(reach, cut);
			const parts = (await this.#exclusive(() =>
				this.#readChunksOne(pass, page, {
					path,
					next: pass.next,
					end,
					cut,
					most: READ_PAGE_BYTES,
					...anchor,
					...last,
				}),
			)) as PartRow[];
			if (parts.length === 0) {
				// No part within the page's bound: the part at `pass.next` alone passes it and comes in pieces, or the
				// page's checks failed, which the pieces' statement finds too ({@link #partPieces}).
				const state = { skip };
				yield* this.#partPieces(path, pass, stop, cut, state, { ...anchor, ...last });
				skip = state.skip;
				continue;
			}
			pass.sources++;
			// The parts of one page are one statement's answer, read from one snapshot, in which a session's parts
			// tile its bytes: a part that does not begin where the one ahead of it in the page ended is the client's
			// answer, not a write's, and is refused as a whole read refuses it ({@link tiledPieces}). Only a page's
			// first part follows bytes another query fetched, so only there is another start a read conflict.
			let paged = false;
			for (const part of parts) {
				// A part of another file, even at this file's very offset and length, is the client's ({@link rowOfPath}).
				rowOfPath(part.path, path, pagePath);
				const start = rowCount(part.start_offset, "readParts.start_offset");
				if (paged && start < pass.next) columnRefused(CLIENT_ROWS_OVERLAP, "readParts.start_offset");
				if (paged && start > pass.next) columnRefused(CLIENT_ROWS_SHORT_OF_WINDOW, "readParts.start_offset");
				paged = true;
				if (start !== pass.next) throw new SessionReadConflictError(path);
				if (start >= stop) break;
				// The part that holds the cut, the pass's last, comes back as its bytes before it, which no page follows.
				// A column the client leaves out holds the part nowhere: `undefined` is as absent as `null` here, and
				// a part with neither its cut nor its content is the client's error, not an engine type error.
				const content = part.content ?? null;
				if (last && content !== null) last = { last: start, last_content: content };
				// One of the two columns holds the part: its cut, where the read stops in it, else its whole content.
				const cut = rowBytes(part.cut);
				// The cut holds exactly the part's bytes before the read's end, where the statement cuts it, and the
				// content is text, as a whole read reads it ({@link rowText}).
				if (cut !== null) windowRowBytes(cut, stop - start, "readPartsTo.cut");
				const bytes: Uint8Array =
					cut ??
					(content === null
						? columnRefused(CLIENT_COLUMN_WITHOUT_BYTES, "part.content")
						: Buffer.from(rowText(content, "part.content"), "utf8"));
				// MySQL: the part's digest, computed once when the tail check and the read's digest both take it.
				let digest: Buffer | undefined;
				if (pass.tail?.start === start) {
					digest = partDigest(start, bytes);
					if (!digest.equals(pass.tail.digest)) throw new SessionReadConflictError(path);
					pass.tail.fetched = true;
				}
				// As fetched (whole, or up to the cut), before the part goes out: the read may be closed at its `yield`.
				if (pass.digest) addChunkDigest(pass.digest, digest ?? partDigest(start, bytes));
				pass.next = start + bytes.byteLength;
				if (skip >= bytes.byteLength) {
					skip -= bytes.byteLength;
					continue;
				}
				// The end check's range can end inside a part.
				const out = skip > 0 || pass.next > stop ? bytes.subarray(skip, stop - start) : bytes;
				skip = 0;
				pass.hash?.update(out);
				pass.yielded += out.byteLength;
				yield out;
			}
		}
		if (toEnd && pass.next !== size) throw new SessionReadConflictError(path);
		// MySQL: a read that reached the size through another last part than the first query saw read another body.
		if (pass.tail && !pass.tail.fetched) throw new SessionReadConflictError(path);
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
		if (!row) throw new Error("SqlSessionStorage: SQLite answered PRAGMA data_version with no row");
		return `${counts}:${row.data_version}`;
	}

	/**
	 * SQLite: fail with {@link SessionReadConflictError} unless the bytes a
	 * chunked read yielded (`read`, from `fromByte`) are still stored there,
	 * when the database or this client's writes of `path` moved since the read
	 * took `read.mark` (see {@link #sqliteMark}). A check pass then reads exactly
	 * that range again, with the checks of every page, and must give as many
	 * bytes with the same SHA-256, or the read is a conflict at once. A write
	 * during that pass can make it read the same mix the read yielded, so when
	 * the mark moved during it a second check pass must match too: a read end
	 * runs at most two check passes.
	 */
	async #confirmChunks(path: string, fromByte: number, read: ChunksPass): Promise<void> {
		const before = await this.#exclusive(() => this.#sqliteMark(path));
		if (before === read.mark) return;
		const yieldedHash = read.hash?.digest("hex");
		const check = async (): Promise<void> => {
			const checked: ChunksPass = { yielded: 0, first: 0, next: 0, sources: 0 };
			let stored: { hash: string; bytes: number };
			try {
				stored = await digestStream(this.#readPass(path, fromByte, checked, read.yielded));
			} catch (err) {
				// The session is gone: what the read yielded is no longer all there.
				if (isEnoent(err)) throw new SessionReadConflictError(path);
				throw err;
			}
			if (stored.bytes !== read.yielded || stored.hash !== yieldedHash) throw new SessionReadConflictError(path);
			if (
				fromByte < SESSION_TITLE_SLOT_BYTES &&
				(checked.title?.title !== read.title?.title ||
					checked.title?.source !== read.title?.source ||
					checked.title?.updatedAt !== read.title?.updatedAt)
			) {
				throw new SessionReadConflictError(path);
			}
		};
		await check();
		// A write that made this pass read the read's mix again would have to do it once more to pass a second one.
		if ((await this.#exclusive(() => this.#sqliteMark(path))) !== before) await check();
	}

	/**
	 * MySQL: fail with {@link SessionReadConflictError} unless the database
	 * computes `check.digest`, the digest of what a chunked read yielded, over
	 * what it holds now (`check.query`, `DialectQueries.readChunksDigest`).
	 */
	async #confirmChunksDigest(
		path: string,
		check: { query: Statement; digest: Buffer },
		values: StatementValues,
	): Promise<void> {
		const [stored] = (await this.#exclusive(() =>
			this.#readOne("readChunks", check.query, values),
		)) as ChunksDigestRow[];
		if (stored?.digest !== check.digest.toString("hex").toUpperCase()) throw new SessionReadConflictError(path);
	}

	#unmeasured(path: string): Error {
		return new Error(
			`SqlSessionStorage: ${this.#table} row ${JSON.stringify(path)} has no byte_len; ` +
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
		sizeCheck?: number | null,
		base?: JournalWriteBase,
	): Promise<JournalOutcome | void> {
		// A tagged base compares its size and tag under the row lock (#replaceRow), in place of the size check alone.
		const expectedSize = rowBase(sizeCheck, base);
		const bytes = Buffer.from(content, "utf8");
		// Each part goes in a statement of its own, and no part is longer than PART_BYTES (see #replaceParts).
		const packet = await this.#refuseOversizedStatement("writeFull", path, Math.min(bytes.byteLength, PART_BYTES));
		// The blobs this content names land first (see SqlBlobTier). A blob queued before them whose write's
		// repairs are spent ends that land's pass, so this write is rejected for a named blob the pass did not try.
		const named = namedBlobHashes(content);
		await this.blobs.land(named);
		const fences = this.#fencesOf([path]);
		await this.#awaitClaims(fences);
		const sid = this.#ids ? storedSessionId(content) : undefined;
		// PostgreSQL: the stored parts at the session's end that this content leaves as they are stay (see
		// #keptRun). A write that creates the session finds none.
		const kept =
			expectedSize === null
				? undefined
				: await this.#keptRun("writeFull", path, bytes.byteLength, async ranges =>
						ranges.map(range =>
							new Bun.SHA256().update(bytes.subarray(range.start, range.start + range.bytes)).digest("hex"),
						),
					);
		// A write that creates the session is part of opening it (see pgTransactionLane).
		return this.#journal(path, base, (journal, outcome) =>
			this.#withBlobRefs(named, allowGone =>
				this.#fencedTransaction(
					"writeFull",
					fences,
					async transaction => {
						this.#wrote(path);
						await this.#expectRow(transaction, path, base, expectedSize === null);
						await this.#replaceRow(transaction, path, mtimeMs, title, bytes.byteLength, expectedSize);
						// A created session also drops parts orphaned under its path.
						await this.#replaceParts(transaction, path, bytes, kept);
						await this.#setIdRow(transaction, path, sid);
						// The content is replaced whole, and so are its references: dropped only after the blob rows' locks.
						await this.#addRefs(transaction, path, named, allowGone, true);
						if (journal) outcome.result = await this.#leftResult(transaction, path);
					},
					expectedSize === null ? "interactive" : undefined,
					packet,
					journal,
				),
			),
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
	 * swap commits only while this store may write the session. A lease check
	 * that timed out is the write's last: the removal after it makes none.
	 *
	 * On PostgreSQL, given `again`, which yields the same bytes as `chunks`
	 * from a pass of its own, the write first reads the session's stored
	 * layout and the body from `again`, to find the stored parts at the
	 * session's end that the body leaves as they are ({@link #keptRun}). Only
	 * the bytes before them are staged; the swap keeps those parts, moved by
	 * an update of their offset when the bytes before them changed length,
	 * and fails as a conflict when another writer changed them since that
	 * read. `chunks` must give the bytes that pass read, or the write fails
	 * before the swap.
	 */
	async writeFullStream(
		path: string,
		chunks: AsyncIterable<Uint8Array>,
		byteLength: number,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		sizeCheck?: number | null,
		again?: () => AsyncIterable<Uint8Array>,
		base?: JournalWriteBase,
	): Promise<JournalOutcome | void> {
		// As in writeFull: a tagged base is compared under the row lock (#replaceRow).
		const expectedSize = rowBase(sizeCheck, base);
		// Each staged part goes in a statement of its own, and no part is longer than PART_BYTES (see utf8Parts).
		const packet = await this.#refuseOversizedStatement("writeFullStream", path, Math.min(byteLength, PART_BYTES));
		const now = Date.now();
		const prefix = this.#stagingPrefix(path);
		const stagingAt = (epochMs: number): string => `${prefix}${String(epochMs).padStart(STAGING_EPOCH_DIGITS, "0")}`;
		const staging = `${stagingAt(now)}-${Snowflake.next()}`;
		const fences = this.#fencesOf([path]);
		// A write that creates the session is part of opening it (see pgTransactionLane): its staging, its swap
		// and its cleanup alike.
		const lane = expectedSize === null ? "interactive" : undefined;
		const fenced = async (
			work: (transaction: SqlSessionStorageTransaction) => Promise<void>,
			journal?: JournalSteps,
		): Promise<void> => {
			await this.#awaitClaims(fences);
			await this.#fencedTransaction("writeFullStream", fences, work, lane, packet, journal);
		};
		let landed = false;
		try {
			// PostgreSQL: the kept parts, and the SHA-256 of the body as the pass over `again` that found them read it.
			let body: string | undefined;
			const kept =
				again && expectedSize !== null
					? await this.#keptRun("writeFullStream", path, byteLength, async ranges => {
							const pass = await rangeDigests(again(), ranges);
							body = pass.whole;
							return pass.digests;
						})
					: undefined;
			// Only the bytes before the kept parts are staged; the swap keeps those parts where they are stored.
			const stageEnd = kept ? kept.from + kept.shift : byteLength;
			const streamedHash = kept ? new Bun.CryptoHasher("sha256") : undefined;
			let streamed = 0;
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
				landed = true;
			};
			for await (const part of utf8Parts(streamedHash ? hashedChunks(chunks, streamedHash) : chunks, PART_BYTES)) {
				named.add(part.text);
				if (this.#ids && head.length < SESSION_HEADER_PREFIX_BYTES) {
					head += part.text.slice(0, SESSION_HEADER_PREFIX_BYTES - head.length);
				}
				// A part that holds the end of the staged bytes is cut there, where a kept part starts: on a character
				// boundary.
				const stage = Math.min(part.byteLength, stageEnd - streamed);
				if (stage > 0) {
					const content =
						stage === part.byteLength ? part.text : Buffer.from(part.text).toString("utf8", 0, stage);
					batch.push({ offset: streamed, content });
					staged += stage;
					if (batch.length === STAGING_PARTS_PER_TRANSACTION) await insertBatch();
				}
				streamed += part.byteLength;
			}
			if (batch.length > 0) await insertBatch();
			if (streamed !== byteLength) {
				throw new Error(`SqlSessionStorage: a full write of ${path} streamed ${streamed} bytes, not ${byteLength}`);
			}
			if (streamedHash && streamedHash.digest("hex") !== body) {
				throw new Error(`SqlSessionStorage: a full write of ${path} streamed other bytes than its first pass read`);
			}
			// As in writeFull, the blobs this content names land first (see SqlBlobTier), and a blob queued before
			// them whose write's repairs are spent ends that land's pass.
			await this.blobs.land(named.hashes);
			const sid = this.#ids ? storedSessionId(head) : undefined;
			// The swap is the request's one transaction (CHAIN9 section 1): the staging before it carries no receipt.
			// `swapRan`: an attempt got past the receipt gate (which runs before this work) and ran the swap.
			let swapRan = false;
			const answer = await this.#journal(path, base, (journal, outcome) =>
				this.#withBlobRefs(named.hashes, allowGone =>
					fenced(async transaction => {
						swapRan = true;
						this.#wrote(path);
						await this.#expectRow(transaction, path, base, expectedSize === null);
						// The session's size as this write finds it under the row lock: the size check's, or, for a write
						// without one, read here; for a tagged base, the row its compare locked (#replaceRow), which a
						// refusal below carries.
						const sized = isTaggedRowBase(expectedSize)
							? null
							: expectedSize === undefined
								? await this.#lockSize(transaction, path)
								: expectedSize;
						const locked = await this.#replaceRow(transaction, path, mtimeMs, title, byteLength, expectedSize);
						const sessionSize = locked === undefined ? sized : locked === "absent" ? null : locked.size;
						// A write that carried a tag refuses as every tagged write does, so the indexed layer reports the
						// refusal and reads no body back as proof that the write landed.
						const refused = () =>
							new SessionWriteConflictError(
								path,
								sessionSize,
								sessionSize,
								locked !== undefined ? { foundRevision: locked, tagged: true } : {},
							);
						await this.#deleteStaging(transaction, prefix, stagingAt(now - STALE_STAGING_MS));
						const stagedParts = (await run(transaction, this.#q.stagedBytes, {
							path: staging,
						})) as StagedPartRow[];
						const found = stagedParts.reduce((total, part) => total + rowCount(part.len, "stagedBytes.len"), 0);
						// A delete or rename of the session deleted this write's staging parts after they were written.
						if (found !== staged) throw refused();
						// PostgreSQL: the kept parts stay, unless another writer changed them since the layout read. This
						// write staged only the bytes before them, so it then fails as a conflict and replaces nothing.
						if (!kept) await this.#deleteParts(transaction, path);
						else if (!(await this.#keepParts(transaction, path, kept))) throw refused();
						// As a rename moves `src`'s parts (see #moveOnce), only when there are some: on MySQL an update
						// that finds no row still locks a gap.
						if (stagedParts.length > 0) await run(transaction, this.#q.renameParts, { src: staging, dst: path });
						await this.#setIdRow(transaction, path, sid);
						// As in writeFull, the content is replaced whole, and so are its references: dropped only after
						// the blob rows' locks.
						await this.#addRefs(transaction, path, named.hashes, allowGone, true);
						if (journal) outcome.result = await this.#leftResult(transaction, path);
					}, journal),
				),
			);
			// A swap the receipt gate answered ran no work: this attempt's staging set is no part of the row (CHAIN9
			// section 1, `replayed` read by the gate). A `replayed` answer after the swap ran is the settle's, after a
			// lost COMMIT answer: the only attempt of the request that can have committed is this one, so its staging
			// parts are the row's, and nothing is left to remove.
			if (answer?.outcome === "replayed" && !swapRan) {
				await fenced(transaction => this.#deleteParts(transaction, staging)).catch(() => undefined);
			}
			return answer;
		} catch (err) {
			const removeStaged = (transaction: SqlSessionStorageTransaction) => this.#deleteParts(transaction, staging);
			// A swap whose outcome is unknown may have taken the set in: it stays for the path's next full write, which
			// removes it once it is stale.
			if (err instanceof SessionWriteOutcomeUnknownError) throw err;
			try {
				if (!(err instanceof SessionLeaseFenceTimeoutError)) await fenced(removeStaged);
				// Another check would wait for the same lock. No other write names this staging path.
				else if (landed) await this.#transaction("writeFullStream", removeStaged, lane);
			} catch {
				// The write's own failure is the one to report; the path's next full write removes this set once it is stale.
			}
			throw err;
		}
	}

	/**
	 * Lock `path`'s row for a full write and give it the new metadata and a
	 * fresh tag (`write_id`): insert it when `expectedSize` is null (a conflict
	 * when it exists), otherwise check its `byte_len` against `expectedSize`
	 * when given, or, for a tagged base, its size and tag
	 * ({@link #checkRevision}), then upsert it. Gives the row a tagged base's
	 * compare locked; `undefined` for any other base.
	 */
	async #replaceRow(
		transaction: SqlSessionStorageTransaction,
		path: string,
		mtimeMs: number,
		title: SessionTitleUpdate | undefined,
		byteLength: number,
		expectedSize: RowBase,
	): Promise<JournalRevision | undefined> {
		const row = {
			path,
			mtime: mtimeMs,
			title: title?.title ?? null,
			title_source: title?.source ?? null,
			title_updated_at: title?.updatedAt ?? null,
			len: byteLength,
			write_id: newWriteId(),
		};
		if (expectedSize === null) {
			const result = await run(transaction, this.#q.insertRowIfMissing, row);
			const inserted = this.#adapter === "mysql" ? result.affectedRows === 1 : result.length === 1;
			if (!inserted) throw new SessionWriteConflictError(path, null, await this.#lockSize(transaction, path));
			return undefined;
		}
		let locked: JournalRevision | undefined;
		if (isTaggedRowBase(expectedSize)) {
			locked = await this.#checkRevision(transaction, path, expectedSize.size, expectedSize.tag);
		} else if (expectedSize !== undefined) {
			// The size check reads `byte_len` under the row lock rather than
			// trusting a conditional UPDATE's row count, which MySQL reports
			// as 0 for a matched row whose values did not change.
			const actualSize = await this.#lockSize(transaction, path);
			if (actualSize !== expectedSize) throw new SessionWriteConflictError(path, expectedSize, actualSize);
		}
		await run(transaction, this.#q.upsertRow, row);
		return locked;
	}

	async #lockSize(transaction: SqlSessionStorageTransaction, path: string): Promise<number | null> {
		const rows = (await run(transaction, this.#q.lockSize, { path })) as SizeRow[];
		const row = rows[0];
		return row ? this.#measured(path, row.byte_len, "lockSize.byte_len") : null;
	}

	/**
	 * Run one journal write of `path` (CHAIN9 sections 1 and 4). With `base.request`, every attempt runs the receipt
	 * gate first, compares the request's frozen expectations (the kind's work), writes the result `work` sets last,
	 * then `admit()` and the `COMMIT` hand-off in one synchronous step: the commit proof answers `written`; a receipt
	 * the gate found answers it (`done`: `replayed`; `void`: {@link SessionWriteVoidError}); a `COMMIT` with no proof
	 * is settled at once. Any other error is an attempt that never handed its `COMMIT` over (`not sent`), thrown as
	 * it is. Without a request the write runs as before, with no receipt, and resolves nothing.
	 */
	async #journal(
		path: string,
		base: JournalWriteBase | undefined,
		write: (steps: JournalSteps | undefined, outcome: { result?: RequestResult }) => Promise<void>,
	): Promise<JournalOutcome | void> {
		const request = base?.request;
		const outcome: { result?: RequestResult } = {};
		if (!request) {
			await write(undefined, outcome);
			return;
		}
		if (!REQUEST_ID_RE.test(request.id)) {
			throw new Error(
				`SqlSessionStorage: a request id must be 32 lower-case hex digits (got ${JSON.stringify(request.id)})`,
			);
		}
		const id = request.id;
		const hooks = this.#hooksOf(id, base?.admit);
		// Released receipts go inside this write's transaction (section 4b); they leave the queue here, so a write
		// running beside this one names others, and come back to it unless this write gets the commit proof.
		const released = this.#receiptsToDelete.splice(0, RECEIPT_DELETE_BATCH);
		const steps: JournalSteps = {
			id,
			hooks,
			released,
			gate: transaction => this.#receiptGate(transaction, id),
			finish: async transaction => {
				const result = outcome.result;
				if (!result) throw new Error("SqlSessionStorage: a journal write ended its work with no result");
				await run(transaction, this.#q.receipts.done, { id, result: receiptText(result) });
			},
		};
		try {
			await write(steps, outcome);
		} catch (err) {
			// No commit proof: the next journal write deletes them (where this one did commit, with no effect).
			this.#receiptsToDelete.push(...released);
			if (err instanceof ReceiptFound) return this.#answerReceipt(path, request, err.receipt, err);
			if (err instanceof CommitAnswerLost) {
				const answer = await this.settleRequest(request);
				if (answer.state === "done") {
					return this.#answerReceipt(path, request, { state: "done", result: answer.result }, err.cause);
				}
				if (answer.state === "void") throw new SessionWriteVoidError(path, undefined, err.cause);
				throw new SessionWriteOutcomeUnknownError(path, err.cause);
			}
			// Not sent: no attempt handed its COMMIT over, so the request left no receipt, and the store keeps nothing of it.
			this.#forgetUnsent(id);
			throw err;
		}
		const result = outcome.result;
		if (!result) throw new Error("SqlSessionStorage: a journal write committed with no result");
		return { outcome: "written", result };
	}

	/** The runner hooks of an attempt of request `id` (see {@link AttemptHooks}); `admit` is the request's own. */
	#hooksOf(id: string, admit?: () => boolean): AttemptHooks {
		const track = this.#trackOf(id);
		return {
			started: () => {
				track.running++;
			},
			ended: terminal => {
				track.running--;
				if (!terminal) track.unfinished = true;
				this.#releaseIfFinished(id, track);
			},
			handOver: () => {
				if (admit && !admit()) throw new JournalAdmissionRefused();
			},
		};
	}

	/** How many requests this store keeps a record of: see {@link SqlSessionStorage._trackedRequests}. */
	trackedRequests(): number {
		return this.#requestTracks.size;
	}

	/** How many released ids wait for the next journal write's delete: see {@link SqlSessionStorage._queuedReceiptDeletes}. */
	queuedReceiptDeletes(): number {
		return this.#receiptsToDelete.length;
	}

	#trackOf(id: string): RequestTrack {
		let track = this.#requestTracks.get(id);
		if (!track) {
			track = { running: 0, unfinished: false, released: false, unsent: false };
			this.#requestTracks.set(id, track);
		}
		return track;
	}

	/**
	 * Once `id` is released and nothing of it runs: its receipt goes inside the next journal write when every attempt
	 * and settle got a terminal answer; else it stays for the life of the table (CHAIN9 section 4b), and the store
	 * forgets it. A request that ended not sent ({@link #forgetUnsent}) has no receipt to delete.
	 */
	#releaseIfFinished(id: string, track: RequestTrack): void {
		if (!track.released || track.running > 0) return;
		this.#requestTracks.delete(id);
		if (!track.unfinished && !track.unsent) this.#receiptsToDelete.push(id);
	}

	/**
	 * Forget request `id`, which ended not sent (CHAIN9 sections 4b and 8): no receipt of it is stored, so its owner
	 * has nothing to release and the next journal write nothing to delete. A retry under the same id is tracked anew.
	 */
	#forgetUnsent(id: string): void {
		const track = this.#requestTracks.get(id);
		if (!track) return;
		track.released = true;
		track.unsent = true;
		this.#releaseIfFinished(id, track);
	}

	/**
	 * The receipt gate (CHAIN9 section 4, step 1), the transaction's first statements: PostgreSQL's receipt lock, then
	 * the read; MySQL's and MariaDB's `INSERT IGNORE ... 'done'` (0 rows: the read); SQLite's read under `BEGIN
	 * IMMEDIATE`. A receipt there throws {@link ReceiptFound}, and the attempt rolls back.
	 */
	async #receiptGate(transaction: SqlSessionStorageTransaction, id: string): Promise<void> {
		const receipts = this.#q.receipts;
		if (receipts.lockText) await transaction.unsafe(receipts.lockText(id));
		if (receipts.reserve) {
			const reserved = await run(transaction, receipts.reserve, { id });
			if (reserved.affectedRows === 1) return;
			const found = storedReceipt((await run(transaction, receipts.read, { id })) as ReceiptRow[]);
			if (!found) throw new ReceiptStoreFault(`INSERT IGNORE of ${id} inserted nothing, and no receipt is there`);
			throw new ReceiptFound(found);
		}
		const found = storedReceipt((await run(transaction, receipts.read, { id })) as ReceiptRow[]);
		if (found) throw new ReceiptFound(found);
	}

	/**
	 * A receipt's answer to a request (CHAIN9 sections 1 and 3): `void` throws {@link SessionWriteVoidError}; `done`
	 * is `replayed` with its result. A delete's result gives `paths` from the request's frozen set only when its count
	 * and digest match the receipt; a mismatch is a store fault, answered unknown, with no paths.
	 */
	#answerReceipt(path: string, request: SessionWriteRequest, receipt: StoredReceipt, cause: unknown): JournalOutcome {
		if (receipt.state === "void" || !receipt.result) throw new SessionWriteVoidError(path, undefined, cause);
		const result = receipt.result;
		if (result.paths_sha256 === undefined) return { outcome: "replayed", result };
		const frozen = [...request.expect].flatMap(([key, expected]) =>
			expected === "absent" || expected === "any" ? [] : [key],
		);
		if (result.count !== frozen.length || result.paths_sha256 !== deletePathsDigest(frozen)) {
			throw new SessionWriteOutcomeUnknownError(
				path,
				new ReceiptStoreFault(
					`the delete's receipt names ${result.count} paths with digest ${result.paths_sha256}, which is not the request's frozen set`,
				),
			);
		}
		return { outcome: "replayed", result: { ...result, paths: frozen } };
	}

	/**
	 * Settle `request` by its id (CHAIN9 section 4): one transaction on a fresh connection inserts `void` unless a
	 * receipt is there, then reads it, within {@link LEASE_CLAIM_LOCK_BOUND_MS} of its start. It waits for an attempt
	 * that holds the id's lock or key, so it never voids an attempt still running. `unknown` when it could not run in
	 * time, lost its own reply (no commit proof of its own `COMMIT`), or met a store fault (an insert that inserted
	 * nothing and a read that found nothing). A write the server refuses as read-only reads the receipt alone.
	 */
	async settleRequest(request: SessionWriteRequest): Promise<RequestSettle> {
		const id = request.id;
		if (!REQUEST_ID_RE.test(id)) {
			throw new Error(
				`SqlSessionStorage: a request id must be 32 lower-case hex digits (got ${JSON.stringify(id)})`,
			);
		}
		const deadline = performance.now() + LEASE_CLAIM_LOCK_BOUND_MS;
		const hooks = this.#hooksOf(id);
		try {
			const settling = this.#settleOnce(id, deadline, hooks);
			settling.catch(() => undefined);
			const found = await beforeDeadline(settling, deadline, () => undefined);
			if (found === PAST_DEADLINE) {
				return {
					state: "unknown",
					cause: new Error("SqlSessionStorage: the settle did not answer by its deadline"),
				};
			}
			return this.#settled(request, found);
		} catch (err) {
			if (isReadOnlyRefusal(err)) {
				try {
					const rows = (await this.#exclusive(() =>
						this.#readOne("settle", this.#q.receipts.read, { id }),
					)) as ReceiptRow[];
					const found = storedReceipt(rows);
					if (found) return this.#settled(request, found);
				} catch (readErr) {
					return { state: "unknown", cause: readErr };
				}
			}
			logger.warn("SqlSessionStorage could not settle a request", { id, error: toError(err).message });
			return { state: "unknown", cause: err };
		}
	}

	/**
	 * A settle's answer from the receipt it read: `void`, or `done` with the result, a delete's with the paths of its
	 * frozen set once the count and the digest match it ({@link #answerReceipt}); a mismatch is a store fault, `unknown`.
	 */
	#settled(request: SessionWriteRequest, found: StoredReceipt): RequestSettle {
		if (found.state === "void") return { state: "void" };
		try {
			return { state: "done", result: this.#answerReceipt(request.id, request, found, undefined).result };
		} catch (err) {
			return { state: "unknown", cause: err instanceof SessionWriteOutcomeUnknownError ? err.cause : err };
		}
	}

	/** One settle transaction of {@link settleRequest}, per dialect. */
	async #settleOnce(id: string, deadline: number, hooks: AttemptHooks): Promise<StoredReceipt> {
		const receipts = this.#q.receipts;
		const left = (): number => Math.max(1, Math.ceil(deadline - performance.now()));
		const late = (): void => {
			if (performance.now() >= deadline)
				throw new Error("SqlSessionStorage: a settle got its connection past its deadline");
		};
		let found: StoredReceipt | undefined;
		const settle = async (transaction: SqlSessionStorageTransaction): Promise<void> => {
			if (this.#adapter === "postgres") {
				await transaction.unsafe(`SET LOCAL lock_timeout = ${left()}`);
				if (receipts.lockText) await transaction.unsafe(receipts.lockText(id));
			}
			const inserted = await run(transaction, receipts.settleVoid, { id });
			if (this.#adapter === "mysql" && inserted.affectedRows === 1) {
				found = { state: "void", result: undefined };
				return;
			}
			found = storedReceipt((await run(transaction, receipts.read, { id })) as ReceiptRow[]);
			if (!found) throw new ReceiptStoreFault(`the settle of ${id} found no receipt after its insert`);
		};
		if (this.#adapter === "postgres") {
			await this.#postgres("settle", "write", settle, undefined, undefined, undefined, late, hooks);
		} else if (this.#adapter === "mysql") {
			const reserve = this.#client.reserve?.bind(this.#client);
			if (!reserve) throw new Error(MYSQL_NO_RESERVE);
			const connection = await reserve();
			let broken = false;
			try {
				late();
				const [before] = (await connection.unsafe("SELECT @@SESSION.innodb_lock_wait_timeout AS wait")) as Array<{
					wait?: unknown;
				}>;
				await connection.unsafe(`SET SESSION innodb_lock_wait_timeout = ${Math.max(1, Math.floor(left() / 1000))}`);
				const state = { broken: false };
				try {
					await this.#mysqlJournalOn(connection, settle, hooks, state);
				} finally {
					broken ||= state.broken;
					await connection
						.unsafe(`SET SESSION innodb_lock_wait_timeout = ${Number(before?.wait ?? 50)}`)
						.catch(() => {
							broken = true;
						});
				}
			} finally {
				if (broken) await connection.close().catch(() => undefined);
				else await connection.release();
			}
		} else {
			await this.#transaction("settle", settle, undefined, undefined, hooks);
		}
		if (!found) throw new ReceiptStoreFault(`the settle of ${id} read nothing`);
		return found;
	}

	/**
	 * Ids whose terminal result the owner consumed (CHAIN9 section 4b). A receipt is deleted inside the store's next
	 * journal write's transaction, only once every attempt and settle this store sent for its id got a terminal answer on its own
	 * connection; else it stays for the life of the table. An id this store never sent is not its own: nothing.
	 */
	releaseRequests(ids: readonly string[]): void {
		for (const id of ids) {
			const track = this.#requestTracks.get(id);
			if (!track) continue;
			track.released = true;
			this.#releaseIfFinished(id, track);
		}
	}

	/**
	 * Delete the released receipts `ids` ({@link releaseRequests}) inside a journal write's transaction, after its
	 * receipt gate (CHAIN9 section 4b): PostgreSQL with the ids written in ({@link pgReceiptDeleteText}), the other
	 * engines bound.
	 */
	async #deleteReleased(transaction: SqlSessionStorageTransaction, ids: readonly string[]): Promise<void> {
		if (ids.length === 0) return;
		const receipts = this.#q.receipts;
		if (receipts.removeText) {
			await transaction.unsafe(receipts.removeText(ids));
			return;
		}
		await run(
			transaction,
			receipts.remove(ids.length),
			Object.fromEntries(ids.map((id, index) => [`r${index}`, id])),
		);
	}

	/**
	 * Replace `path`'s parts with `bytes`, as parts of at most
	 * {@link PART_BYTES}, each ending on a UTF-8 character boundary. On SQLite
	 * the new parts take rowids counting up, exactly in a `bigint`, from the
	 * first one free above every part's and the clock's floor, read before the
	 * old ones go, so none takes the rowid of a part it replaces. A part the
	 * count would take past {@link SQLITE_MAX_ROWID}, and every part when the
	 * largest rowid is that already, goes in with none, for SQLite to pick
	 * (see `DialectQueries.partRowids`). With `kept` (PostgreSQL), the parts it
	 * names stay when they are still the ones the layout read found
	 * ({@link #keepParts}), and only the bytes before them go in; when they
	 * are not, every part is replaced, as without it.
	 */
	async #replaceParts(
		transaction: SqlSessionStorageTransaction,
		path: string,
		bytes: Buffer,
		kept?: KeptRun,
	): Promise<void> {
		const rowids = this.#q.partRowids;
		const [first] = rowids ? ((await run(transaction, rowids.next, { now: Date.now() })) as RowidRow[]) : [];
		const next = first?.next_rowid;
		let rowid = typeof next === "string" ? BigInt(next) : undefined;
		const before = kept && (await this.#keepParts(transaction, path, kept)) ? kept.from + kept.shift : undefined;
		if (before === undefined) await this.#deleteParts(transaction, path);
		const written = before === undefined ? bytes : bytes.subarray(0, before);
		for (let start = 0; start < written.byteLength;) {
			const end = utf8PartEnd(written, start, PART_BYTES);
			await run(transaction, rowids ? rowids.insert : this.#q.insertPart, {
				path,
				offset: start,
				content: written.toString("utf8", start, end),
				rowid: rowid !== undefined && rowid <= SQLITE_MAX_ROWID ? rowid++ : null,
			});
			start = end;
		}
	}

	/**
	 * PostgreSQL: the stored parts at the end of `path` that a full write of
	 * `byteLength` bytes keeps, or undefined when it keeps none and replaces
	 * every part, as on MySQL and SQLite. One statement reads the stored
	 * layout (`DialectQueries.keptParts`), and no stored byte; `digests` gives
	 * the SHA-256 in hex of the new body's bytes in each range asked.
	 *
	 * A part is kept when the new body holds its bytes where they land after
	 * the change before them, `shift` bytes later (the new size less the
	 * stored one): the longest run of such parts that ends where the session
	 * ends. No part before the run is kept, even one whose bytes did not
	 * change: a chunked read anchored there ({@link readChunks}) would pass its
	 * anchor check while it read on into the changed parts. Every part from
	 * offset 0 up to the run is written anew, so a read anchored there finds
	 * a new row identity and fails as a conflict. A read anchored in the run
	 * reads on only when nothing moved, and then it reads only bytes both
	 * bodies hold; a moved part has a new `xmin`. The run's first part lands
	 * past offset 0, so the write always inserts the session's first part.
	 *
	 * A session with bytes in its row's own `content` (a row an older version
	 * wrote), or whose parts do not tile `[0, byte_len)`, keeps none, as does a
	 * body of one part or less, which is not worth the read.
	 */
	async #keptRun(
		operation: PgOperation,
		path: string,
		byteLength: number,
		digests: (ranges: readonly ByteRange[]) => Promise<ReadonlyArray<string | undefined>>,
	): Promise<KeptRun | undefined> {
		const queries = this.#q.keptParts;
		if (!queries || byteLength <= PART_BYTES) return undefined;
		const rows = (await this.#exclusive(() => this.#readOne(operation, queries.layout, { path }))) as PartLayoutRow[];
		const session = rows[0];
		if (!session || session.byte_len === null || rowNumber(session.content_len) > 0) return undefined;
		const parts: Array<{ offset: number; bytes: number; digest: string; id: string }> = [];
		let end = 0;
		for (const row of rows) {
			if (row.start_offset === null || row.len === null || row.digest === null || row.id === null) return undefined;
			if (rowNumber(row.start_offset) !== end) return undefined;
			parts.push({ offset: end, bytes: rowNumber(row.len), digest: row.digest, id: row.id });
			end += rowNumber(row.len);
		}
		if (end !== rowNumber(session.byte_len)) return undefined;
		const shift = byteLength - end;
		// The parts that land past offset 0, from the end; then the run, from the end, while the bytes match.
		let first = parts.length;
		while (first > 0 && parts[first - 1].offset + shift > 0) first--;
		const candidates = parts.slice(first);
		if (candidates.length === 0) return undefined;
		const found = await digests(candidates.map(part => ({ start: part.offset + shift, bytes: part.bytes })));
		let from = candidates.length;
		while (from > 0 && found[from - 1] === candidates[from - 1].digest) from--;
		const kept = candidates.slice(from);
		if (kept.length === 0) return undefined;
		return { from: kept[0].offset, shift, parts: kept.map(({ offset, bytes, id }) => ({ offset, bytes, id })) };
	}

	/**
	 * PostgreSQL: keep the parts `kept` names. When the parts of `path` from
	 * `kept.from` on are exactly those, at the same starts with the same row
	 * identities the layout read found (locked here until the transaction
	 * ends), delete the parts before them, move them by `kept.shift` bytes,
	 * and answer true. Otherwise change nothing and answer false: another
	 * writer changed the session since that read. The move is one statement
	 * when every kept part is longer than the shift, so that none lands on the
	 * start of another, and two through offsets below 0 otherwise (see
	 * `DialectQueries.keptParts`).
	 */
	async #keepParts(transaction: SqlSessionStorageTransaction, path: string, kept: KeptRun): Promise<boolean> {
		const queries = this.#q.keptParts;
		if (!queries) return false;
		const rows = (await run(transaction, queries.check, { path, from: kept.from })) as KeptPartRow[];
		const same =
			rows.length === kept.parts.length &&
			rows.every(
				(row, index) => rowNumber(row.start_offset) === kept.parts[index].offset && row.id === kept.parts[index].id,
			);
		if (!same) return false;
		await run(transaction, queries.deleteBefore, { path, from: kept.from });
		if (kept.shift === 0) return true;
		const values = { path, from: kept.from, shift: kept.shift };
		if (kept.parts.every(part => part.bytes > Math.abs(kept.shift))) {
			await run(transaction, queries.shift, values);
		} else {
			await run(transaction, queries.shiftAside, values);
			await run(transaction, queries.shiftBack, { path });
		}
		return true;
	}

	async updateSessionTitle(
		path: string,
		title: SessionTitleUpdate,
		mtimeMs: number,
		base?: JournalWriteBase,
	): Promise<JournalOutcome | void> {
		const fences = this.#fencesOf([path]);
		await this.#awaitClaims(fences);
		const values = {
			path,
			title: title.title ?? null,
			title_source: title.source ?? null,
			title_updated_at: title.updatedAt,
			mtime: mtimeMs,
			write_id: newWriteId(),
		};
		return this.#journal(path, base, (journal, outcome) =>
			this.#fencedTransaction(
				"updateSessionTitle",
				fences,
				async transaction => {
					this.#wrote(path);
					await this.#expectRow(transaction, path, base);
					// A tagged base compares the row, locked, before the update.
					if (base?.expectedTag !== undefined) {
						await this.#checkRevision(transaction, path, base.expectedSize, base.expectedTag);
					}
					const result = await run(transaction, this.#q.updateTitle, values);
					// An update that matched no row is the request's own answer: the row is gone, and the attempt rolls
					// back as a known refusal (CHAIN9 section 4, decision 7). Every update sets a new `write_id`, so on
					// MySQL and MariaDB a row it matched always counts as changed.
					if (!(this.#adapter === "mysql" ? result.affectedRows === 1 : result.length === 1)) throw enoent(path);
					if (journal) outcome.result = await this.#leftResult(transaction, path);
				},
				undefined,
				undefined,
				journal,
			),
		);
	}

	/**
	 * {@link SessionStorageBackend.append}: one request, in one transaction behind the write fence of `path`, with its
	 * one receipt. The blobs the line names land first. On PostgreSQL one statement carries the whole line
	 * ({@link #pgAppendRows}). On MySQL, MariaDB and SQLite the line goes in parts of at most {@link PART_BYTES}, each
	 * a statement of its own, all in that transaction (r6 section 13, 03:57Z): a part that fails rolls
	 * the whole request back, its receipt with it, and the byte bound of MySQL and MariaDB
	 * ({@link #refuseOversizedStatement}) applies per part. A part cannot exceed {@link PART_BYTES}, so that refusal
	 * is reachable only on a server whose `max_allowed_packet` is under {@link PART_BYTES} and
	 * {@link MYSQL_STATEMENT_HEADROOM} together.
	 */
	async append(
		path: string,
		line: string,
		mtimeMs: number,
		expectedSize?: number,
		base?: JournalWriteBase,
	): Promise<JournalOutcome | void> {
		const writeId = newWriteId();
		// A tagged base's size and tag, compared whether or not this store claims sessions.
		const expectedTag = base?.expectedTag;
		if (expectedTag !== undefined) expectedSize = base?.expectedSize ?? undefined;
		const len = Buffer.byteLength(line, "utf8");
		// PostgreSQL binds the line in one statement; elsewhere a statement carries one part of it.
		const parts = this.#adapter === "postgres" ? undefined : appendParts(line, len);
		const packet = await this.#refuseOversizedStatement("append", path, parts ? Math.min(len, PART_BYTES) : len);
		// The blobs this line names land first (see SqlBlobTier). A blob queued before them whose write's
		// repairs are spent ends that land's pass, so this write is rejected for a named blob the pass did not try.
		const named = namedBlobHashes(line);
		await this.blobs.land(named);
		const fences = this.#fencesOf([path]);
		await this.#awaitClaims(fences);
		return this.#journal(path, base, (journal, outcome) =>
			this.#withBlobRefs(named, allowGone =>
				this.#appendTransaction(
					fences,
					async transaction => {
						if (!parts) {
							const { landed, left } = await this.#pgAppendRows(transaction, {
								path,
								line,
								len,
								mtimeMs,
								expectedSize,
								expectedTag,
								reports: journal !== undefined,
								named,
								allowGone,
							});
							if (journal) outcome.result = appendResult(path, left, landed, len);
							return;
						}
						this.#wrote(path);
						await this.#checkAppendSize(transaction, path, expectedSize, expectedTag);
						// The row grows by the whole line, and its first part goes in at the old length. On SQLite a part's
						// rowid comes from the clock read here, after any delete it follows (see partRowids).
						const [first, ...rest] = parts;
						const values = { path, content: first.content, mtime: mtimeMs, len, write_id: writeId };
						const answers: SqlSessionStorageResult[] = [];
						for (const query of this.#q.append)
							answers.push(await run(transaction, query, { ...values, now: Date.now() }));
						// Where the line landed, for the parts past the first, the id row rule and the request's result.
						const landed = await this.#appendedAt(transaction, path, len, first.bytes, expectedSize, answers[0]);
						// The parts past the first, in this transaction: each is a statement of its own.
						let offset = landed + first.bytes;
						for (const part of rest) {
							await run(transaction, this.#q.insertPart, {
								path,
								offset,
								content: part.content,
								now: Date.now(),
							});
							offset += part.bytes;
						}
						// The id row rule: a line that lands at offset 0, or completes the header line, names the file's row.
						if (this.#ids && len > 0) await this.#idRowOfAppend(transaction, path, landed, line);
						await this.#addRefs(transaction, path, named, allowGone);
						// The revision the append leaves, with no statement more: the row's growth set its `write_id` to this
						// append's, its lock holds the row until the COMMIT, and the row ends where the line landed plus the
						// line (r6 section 3).
						if (journal) {
							outcome.result = appendResult(path, { size: landed + len, tag: writeIdTag(writeId) }, landed, len);
						}
					},
					packet,
					journal,
				),
			),
		);
	}

	/**
	 * PostgreSQL's append statement ({@link DialectQueries.pgAppend}), the
	 * second round trip of an append's transaction (see
	 * {@link #appendTransaction}): the line goes in, one part, at the
	 * session's old length, after the size check of a store that claims
	 * sessions, with the id row of bytes that land at offset 0 (the session id
	 * their header names is read here only where the caller expected them
	 * there: `expectedSize` 0) or of bytes that complete the header line, and
	 * the references of every hash of `named`. The statement carries the
	 * whole line (r6 section 13, 03:57Z: PostgreSQL keeps one
	 * statement). Where the statement's snapshot did not hold the session row
	 * it locked (`stale`), or it could not read the header as the rule does,
	 * or the bytes landed at offset 0 unexpected (`undecided`), the id row rule
	 * runs after it, in statements of its own ({@link #idRowOfAppend}).
	 * Throws, so the transaction rolls back: {@link SessionWriteConflictError}
	 * when the size check found another size, as {@link #checkAppendSize}
	 * does, or, for a tagged append, another size or tag (compared in the
	 * statement under the row lock, whether or not this store claims), and
	 * {@link BlobsGoneError} for a blob of this store's that a delete took,
	 * unless `allowGone`, as {@link #addRefs} does. Returns the byte the line
	 * starts at, the session's old length, which the statement answers with no
	 * statement more, and, with `reports`, the revision it leaves (`left`).
	 */
	async #pgAppendRows(
		transaction: SqlSessionStorageTransaction,
		append: PgAppend,
	): Promise<{ landed: number; left: JournalRevision | undefined }> {
		const { path, line, len, expectedSize, named } = append;
		const build = this.#q.pgAppend;
		if (!build) throw new Error("SqlSessionStorage: a PostgreSQL append statement on another engine");
		const expectedTag = append.expectedTag;
		const tagged = expectedTag !== undefined && expectedSize !== undefined;
		// The size the statement compares: a tagged append's always, else a claiming store's.
		const checked = tagged || (this.#gate !== undefined && expectedSize !== undefined) ? expectedSize : undefined;
		const values: Record<string, string | number | boolean | readonly string[] | null> = {
			path,
			mtime: append.mtimeMs,
			len,
			expected: checked ?? null,
			hashes: [...named],
			// The line's one part, at the old length; an empty line inserts none.
			o0: len > 0 ? 0 : null,
			c0: len > 0 ? line : null,
		};
		// A tag of another kind (`w:…`, or `none`) matches no `xmin`.
		if (tagged) values.tag = expectedTag.startsWith("x:") ? expectedTag.slice(2) : "none";
		if (this.#ids) {
			values.sid_read = len > 0 && expectedSize === 0;
			values.sid = values.sid_read ? (storedSessionId(line) ?? null) : null;
		}
		const reports = append.reports === true;
		const [row] = (await run(transaction, build(this.#ids, tagged, reports), values)) as PgAppendRow[];
		if (!row) throw new Error(`SqlSessionStorage: the append statement of ${path} returned no row`);
		if (row.byte_len === null) {
			const size = row.size === null ? null : rowCount(row.size, "pgAppend.size");
			throw new SessionWriteConflictError(
				path,
				expectedSize ?? null,
				size,
				tagged
					? { foundRevision: size === null ? "absent" : { size, tag: this.#tagOf(row.tag) }, tagged: true }
					: {},
			);
		}
		const landed = rowCount(row.byte_len, "pgAppend.byte_len") - len;
		// Where the statement left the id row rule to the store, read strictly ({@link pgIdRuleLeft}): the offset the
		// rule reads from is checked first ({@link #checkLanded}), with the line written.
		if (this.#ids && pgIdRuleLeft(row)) {
			await this.#checkLanded(transaction, path, landed, len, checked, "pgAppend.byte_len");
			await this.#idRowOfAppend(transaction, path, landed, line);
		}
		this.#refsGone(path, named, new Set(row.locked ?? []), append.allowGone);
		// The row the statement grew, as it returned it: its new size and its `xmin`, this transaction's. A client that
		// drops the tag gives no revision: the request's result then has no tag ({@link appendResult}), and the owner's
		// slot takes a pin no row matches (CHAIN9 r6 section 7 as amended, Main 02:42Z and 03:01Z), so the owner's next
		// write is a pinned refusal; its conflict recovery reads the row back, and stays only on a byte match with the
		// bytes that pin kept.
		const left =
			reports && typeof row.left_tag === "string"
				? { size: rowCount(row.byte_len, "pgAppend.byte_len"), tag: this.#tagOf(row.left_tag) }
				: undefined;
		return { landed, left };
	}

	/**
	 * Where an append of `len` bytes to `path` landed, in the append's
	 * transaction on SQLite and MySQL, for the id row rule and the request's
	 * result: SQLite's first statement returns the grown `byte_len` (`first`, see
	 * {@link DialectQueries.append}). MySQL's return nothing: on a store that
	 * claims sessions the size check before the append already read the size
	 * under the row lock and found `expectedSize` (see {@link #checkAppendSize});
	 * on any other the size is read here, under the row lock the append took,
	 * one statement more. The append grew or made the row, so a size answered
	 * with no row is the client's, and refused; a size that puts the line
	 * elsewhere than the file's bytes do is refused too ({@link #checkLanded}),
	 * where `written` bytes of the line (its first part) are already stored.
	 * Either way no part past the first, and no id row rule, is written at an
	 * offset the file does not have.
	 */
	async #appendedAt(
		transaction: SqlSessionStorageTransaction,
		path: string,
		len: number,
		written: number,
		expectedSize: number | undefined,
		first: SqlSessionStorageResult | undefined,
	): Promise<number> {
		const checked = this.#gate && expectedSize !== undefined ? expectedSize : undefined;
		if (this.#adapter === "sqlite") {
			const [row] = (first ?? []) as SizeRow[];
			if (!row) throw new Error(`SqlSessionStorage: an append found no row of ${path}`);
			const landed = this.#measured(path, row.byte_len, "append.byte_len") - len;
			const end = checked ?? rowCount(row.stored_end, "append.stored_end");
			await this.#checkLanded(transaction, path, landed, written, end, "append.byte_len");
			return landed;
		}
		if (checked !== undefined) return checked;
		const size = await this.#lockSize(transaction, path);
		if (size === null) throw new Error(`SqlSessionStorage: an append found no row of ${path}`);
		await this.#checkLanded(transaction, path, size - len, written, undefined, "lockSize.byte_len");
		return size - len;
	}

	/**
	 * Refuses an append whose landing offset (`landed`), taken from a grown
	 * size a client answered, is not where the file's bytes end
	 * ({@link CLIENT_SIZE_ELSEWHERE}): against `checked`, where the append
	 * has it at no cost (the size its own size check found, or the end of the
	 * stored bytes SQLite's statement that grew the row returned beside the
	 * size); else against the end of the bytes the store holds
	 * ({@link DialectQueries.storedEnd}), read under the session row's lock,
	 * where `written` bytes of this append are already among them. `column`
	 * names the answer the offset came from.
	 */
	async #checkLanded(
		transaction: SqlSessionStorageTransaction,
		path: string,
		landed: number,
		written: number,
		checked: number | undefined,
		column: string,
	): Promise<void> {
		let actual = checked;
		if (actual === undefined) {
			const [row] = (await run(transaction, this.#q.storedEnd, { path })) as Array<{ stored_end?: unknown }>;
			actual = rowCount(row?.stored_end, "storedEnd.stored_end") - written;
		}
		if (landed !== actual) {
			columnRefused(
				CLIENT_SIZE_ELSEWHERE,
				column,
				`it puts the append at byte ${landed} of ${JSON.stringify(path)}, the file's bytes at byte ${actual}`,
			);
		}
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
			// not hold. Each row is this file's own ({@link rowOfPath}): a part of another file with the same offset
			// and length tiles the prefix as this file's would, and its header would name this file's row with the
			// other file's session id.
			rowOfPath(row.path, path, "readSlices.path");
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

	/**
	 * Reference `hashes` from `path` in a transaction of their own under the
	 * session's fence, as a transcript write does (see {@link #addRefs}): for a
	 * session written before the reference table, whose blobs the open wrote
	 * back, so a delete of another session keeps them. `at` is the revision of
	 * the transcript the hashes were read from: a row that is gone or at
	 * another revision inserts nothing and answers false (`stale`, CHAIN9
	 * section 9a), so a retry of a reply-lost insert never puts back a
	 * reference a later rewrite removed.
	 */
	async addReferences(path: string, hashes: readonly string[], at: JournalRevision): Promise<boolean> {
		const opening = this.#pendingOpen();
		if (opening) await opening;
		const named = new Set(hashes);
		const fences = this.#fencesOf([path]);
		await this.#awaitClaims(fences);
		let current = false;
		await this.#withBlobRefs(named, allowGone =>
			this.#fencedTransaction("blob.reference", fences, async transaction => {
				current = await this.#atRevision(transaction, path, at);
				if (current) await this.#addRefs(transaction, path, named, allowGone);
			}),
		);
		return current;
	}

	/**
	 * Backfill held sessions too: adding references needs blob-row locks, not the session's write claim. Under the
	 * same revision gate as {@link addReferences}.
	 */
	async backfillReferences(path: string, hashes: readonly string[], at: JournalRevision): Promise<boolean> {
		const opening = this.#pendingOpen();
		if (opening) await opening;
		const named = new Set(hashes);
		let current = false;
		await this.#withBlobRefs(named, allowGone =>
			this.#transaction("blob.reference", async transaction => {
				current = await this.#atRevision(transaction, path, at);
				if (current) await this.#addRefs(transaction, path, named, allowGone);
			}),
		);
		return current;
	}

	/**
	 * Whether `path`'s session row, locked shared before any reference insert ({@link DialectQueries.gateRevision}),
	 * is at `at`. A transcript write that replaces references holds the row exclusively, so a reference insert
	 * after a rewrite sees the new revision here and inserts nothing.
	 */
	async #atRevision(transaction: SqlSessionStorageTransaction, path: string, at: JournalRevision): Promise<boolean> {
		const [row] = (await run(transaction, this.#q.gateRevision, { path })) as RevisionRow[];
		const found = this.#revisionOf(path, row);
		return at !== "absent" && found !== "absent" && sameRevision(found, at);
	}

	/**
	 * Run `write` (a transcript write that adds references to `named`). When a
	 * delete took a blob of this store's that it names after the blob landed
	 * ({@link BlobsGoneError}), land the blob again from this machine's blob
	 * store and run `write` once more, then with no such check.
	 */
	async #withBlobRefs(named: ReadonlySet<string>, write: (allowGone: boolean) => Promise<void>): Promise<void> {
		try {
			await write(named.size === 0);
		} catch (err) {
			if (!(err instanceof BlobsGoneError)) throw err;
			await this.blobs.land(await this.blobs.reland(err.hashes));
			await write(true);
		}
	}

	/**
	 * Reference every hash of `named` from `path`, whether or not the blob
	 * table holds it: a machine that has the blob can upload it later, and a
	 * sweep that trusts the references must then find this one. The rows the
	 * table holds are locked shared until this transaction ends: a delete that
	 * would take one waits for this write and then sees its reference (see
	 * {@link #deleteOrphans}); a delete that came first leaves no row, so the
	 * write throws {@link BlobsGoneError} for the blobs of this store's it
	 * names, unless `allowGone`, which only warns. With `replace`, `path`'s
	 * references are replaced: they are read first, the rows of the blobs
	 * they name are locked shared together with those of `named` (see
	 * {@link #lockBlobRows}), and only then are those `named` lacks deleted,
	 * each by its key, and `named`'s inserted.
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
		this.#refsGone(path, named, locked, allowGone);
		// Only the references the content no longer names go, each by its key: a delete of the path's whole range
		// locks, on MySQL, the gap after it, even when the content names the same blobs.
		for (const sha256 of current) {
			if (!named.has(sha256)) await run(transaction, this.#q.deleteRef, { path, sha256 });
		}
		await this.#insertRefs(transaction, path, named);
	}

	/**
	 * Insert the references of `path` to `hashes`, in `sha256` order: gc's sweep on MySQL reads the remaining
	 * references of its blobs in that order, with a shared lock (see {@link #deleteOrphans}), so neither waits for the
	 * other in a cycle. On MySQL and MariaDB each row binds the path again, so a statement holds no more rows than the
	 * server's `max_allowed_packet` holds, as the store last read it and as a pooled connection may still hold it
	 * ({@link #packetBeforeRaise}): a statement past it ends the connection, which reads as an outage, and the write
	 * would be sent again on every write another session lands, and never land.
	 */
	async #insertRefs(transaction: SqlSessionStorageTransaction, path: string, hashes: Iterable<string>): Promise<void> {
		let rows = BLOB_READ_BATCH;
		if (this.#adapter === "mysql" && this.#lastPacket !== undefined) {
			const packet = Math.min(this.#lastPacket, this.#packetBeforeRaise ?? this.#lastPacket);
			// A row's path and hash, each with its length and type bytes.
			const rowBytes = Buffer.byteLength(path, "utf8") + 64 + 32;
			rows = Math.max(1, Math.min(BLOB_READ_BATCH, Math.floor((packet - MYSQL_STATEMENT_HEADROOM) / rowBytes)));
		}
		for (const batch of batches([...hashes].sort(), rows)) {
			await run(transaction, this.#q.insertRefs(batch.length), { path, ...listValues("h", batch) });
		}
	}

	/**
	 * For a write that references, from `path`, the hashes of `named` and
	 * locked the rows of `locked`: the blobs of this store's that it names and a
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
	 * parts' references. Answers whether this call added the row of `hash`.
	 * On MySQL and MariaDB the transaction runs on a connection whose own
	 * `max_allowed_packet` holds its largest row beside
	 * {@link MYSQL_PACKET_HEADROOM} (see {@link #transaction}), so a blob that
	 * the server's raised value takes is stored though the pooled connections
	 * opened before the raise hold less.
	 */
	async insertBlob(hash: string, data: Uint8Array, mimeType: string | undefined, limit: number): Promise<boolean> {
		const opening = this.#pendingOpen();
		if (opening) await opening;
		let added = false;
		// The largest row: the blob whole, or its largest part beside the row that lists the parts' keys.
		const largest =
			data.byteLength > limit ? Math.max(limit, Math.ceil(data.byteLength / limit) * 64) : data.byteLength;
		const packet = this.#q.maxPacket ? largest + MYSQL_PACKET_HEADROOM : undefined;
		await this.#fencedTransaction(
			"blob.insert",
			[],
			async transaction => {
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
				const insert = async (sha256: string, bytes: Uint8Array, len: number, mime: string | null) => {
					const result = await run(transaction, this.#q.insertBlob, { sha256, content: bytes, len, mime });
					return this.#adapter === "mysql" ? result.affectedRows === 1 : result.length === 1;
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
					// Inserted by another blob meanwhile: the insert took no lock on PostgreSQL, so lock it shared.
					if (!(await insert(key, part, part.byteLength, null))) await this.#lockBlobRows(transaction, [key]);
				}
				await this.#insertRefs(transaction, `${BLOB_PARTS_PATH}${hash}`, parts.keys());
			},
			undefined,
			packet,
		);
		return added;
	}

	/**
	 * The largest blob one row of the table holds: the `maxBlobBytes` option,
	 * else {@link MAX_BLOB_BYTES}, or less where MySQL's or MariaDB's
	 * `max_allowed_packet` is smaller (see {@link #maxPacket}). A pooled
	 * connection opened before a raise may still hold less: the blob insert
	 * then runs on one that holds the raised value (see {@link insertBlob}).
	 * A packet that leaves less than {@link MIN_BLOB_BYTES} beside
	 * {@link MYSQL_PACKET_HEADROOM} refuses every blob; a value read before
	 * that refuses is read again first, so a raise since that read lets the
	 * blob through, as {@link #refuseOversizedStatement} does for a write.
	 */
	async maxBlobBytes(): Promise<number> {
		const bound = Math.min(this.#maxRowBlobBytes, MAX_BLOB_BYTES);
		const query = this.#q.maxPacket;
		if (!query) return bound;
		let packet = await this.#maxPacket("blob.insert", query);
		if (packet - MYSQL_PACKET_HEADROOM < MIN_BLOB_BYTES) {
			this.#maxPacketBytes = undefined;
			packet = await this.#maxPacket("blob.insert", query);
		}
		const available = Math.floor(packet - MYSQL_PACKET_HEADROOM);
		if (available < MIN_BLOB_BYTES) {
			throw new Error(
				`SqlSessionStorage: max_allowed_packet must exceed ${MYSQL_PACKET_HEADROOM} bytes ` +
					`by at least ${MIN_BLOB_BYTES} to leave room for a blob chunk (got ${packet})`,
			);
		}
		return Math.min(bound, available);
	}

	/**
	 * MySQL's or MariaDB's `max_allowed_packet` as a new connection takes it (16 MiB by default on MariaDB, 64 MiB on
	 * MySQL 8, 4 MiB on MySQL 5.7). Read by whichever write needs it first, and kept until a write drops it (see
	 * {@link #refuseOversizedStatement} and {@link #mysqlTransaction}); a failed read is tried again by the next call.
	 * Each read notes what it says of the pooled connections ({@link #notePacket}). On a store whose open is pending
	 * (see {@link awaitOpen}), the read waits for it, so a server that refuses the connection fails the open, worded
	 * as the refusal at start-up, before this sends anything.
	 */
	#maxPacket(operation: PgOperation, query: Statement): Promise<number> {
		const opening = this.#pendingOpen();
		if (opening) return opening.then(() => this.#maxPacket(operation, query));
		if (this.#maxPacketBytes) return this.#maxPacketBytes;
		const reading: Promise<number> = this.#exclusive(() => this.#readOne(operation, query, {})).then(
			rows => {
				const [row] = rows as Array<{ max_packet?: unknown; session_packet?: unknown }>;
				const packet = Number(row?.max_packet);
				if (!Number.isFinite(packet) || packet <= 0) {
					throw new Error("SqlSessionStorage: the server answered no max_allowed_packet");
				}
				this.#notePacket(packet, Number(row?.session_packet));
				return packet;
			},
			err => {
				if (this.#maxPacketBytes === reading) this.#maxPacketBytes = undefined;
				throw err;
			},
		);
		this.#maxPacketBytes = reading;
		return reading;
	}

	/**
	 * Note a read of `max_allowed_packet`: the server's value, `packet`, and the reading connection's own, `held`. A
	 * value above the last one read, or a reading connection that holds less than the server's, means a pooled
	 * connection may hold less than `packet` ({@link #packetBeforeRaise}).
	 */
	#notePacket(packet: number, held: number): void {
		const last = this.#lastPacket;
		let fits = this.#packetBeforeRaise;
		if (last !== undefined && packet > last) fits = Math.min(fits ?? last, last);
		if (Number.isFinite(held) && held > 0 && held < packet) fits = Math.min(fits ?? held, held);
		this.#packetBeforeRaise = fits;
		this.#lastPacket = packet;
	}

	/**
	 * Refuse, before anything of it is sent, a write to `path` on MySQL or MariaDB one of whose statements carries
	 * `bytes` of content that the server's `max_allowed_packet` cannot hold with {@link MYSQL_STATEMENT_HEADROOM}
	 * beside it ({@link SessionWriteTooLargeError}). Every write is checked, whatever its size. A value read before
	 * that refuses it is read again first, so a raise since that read lets the write through, and only a write the
	 * value read now refuses too is refused. Returns what the statement needs of the packet, for
	 * {@link #transaction}, on MySQL and MariaDB. With `refuse` false it refuses nothing, and returns the server's
	 * value where `bytes` needs more.
	 */
	async #refuseOversizedStatement(
		operation: PgOperation,
		path: string,
		bytes: number,
		refuse = true,
	): Promise<number | undefined> {
		const query = this.#q.maxPacket;
		if (!query) return undefined;
		const need = bytes + MYSQL_STATEMENT_HEADROOM;
		if (need <= (await this.#maxPacket(operation, query))) return need;
		this.#maxPacketBytes = undefined;
		const packet = await this.#maxPacket(operation, query);
		if (need <= packet) return need;
		if (!refuse) return packet;
		throw new SessionWriteTooLargeError(path, bytes, packet);
	}

	/** Of `hashes`, the ones the table holds, each with its size; reads no blob's bytes. */
	async blobSizes(hashes: readonly string[]): Promise<Map<string, number>> {
		const opening = this.#pendingOpen();
		if (opening) await opening;
		const sizes = new Map<string, number>();
		for (const batch of batches(hashes, BLOB_READ_BATCH)) {
			const query = this.#q.selectBlobSizes(batch.length);
			const rows = (await this.#exclusive(() =>
				this.#readOne("blob.sizes", query, listValues("h", batch)),
			)) as BlobSizeRow[];
			for (const row of rows) sizes.set(row.sha256, rowNumber(row.byte_len));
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
		const opening = this.#pendingOpen();
		if (opening) await opening;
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

	/**
	 * A blob row's bytes; for a parted blob, its parts' bytes in order, a part that is itself parted read from its own
	 * parts in turn. The parts are read breadth first: each level's distinct keys not yet read, in batches, so a read
	 * fetches each row once however many parts list it. A missing part gives no bytes, so the blob's bytes then do not
	 * hash to its key; so does a part that lists a blob it is part of, and a part of a parted row deeper than
	 * {@link BLOB_PART_DEPTH} levels, whose parts are not read. A parted blob whose parts come to more bytes than its
	 * `byte_len` gives none, so a damaged list that repeats a large part builds no buffer larger than its row states.
	 */
	async #wholeBlob(row: BlobRow): Promise<Buffer> {
		if (listedParts(row) === undefined)
			return Buffer.from(row.content.buffer, row.content.byteOffset, row.content.byteLength);
		const rows = new Map<string, BlobRow>([[row.sha256, row]]);
		let parted = [row];
		for (let depth = 1; parted.length > 0 && depth <= BLOB_PART_DEPTH; depth++) {
			const wanted = new Set<string>();
			for (const holder of parted) for (const key of listedParts(holder) ?? []) if (!rows.has(key)) wanted.add(key);
			parted = [];
			for (const batch of batches([...wanted], BLOB_READ_BATCH)) {
				const query = this.#q.selectBlobs(batch.length);
				const found = (await this.#exclusive(() =>
					this.#readOne("blob.read", query, listValues("h", batch)),
				)) as BlobRow[];
				for (const part of found) {
					rows.set(part.sha256, part);
					if (listedParts(part) !== undefined) parted.push(part);
				}
			}
		}
		// Assembled once a key; `within` holds the parted rows the walk is inside, so a loop back reads as missing.
		const whole = new Map<string, Buffer>();
		const within = new Set<string>();
		const assemble = (part: BlobRow): Buffer => {
			const keys = listedParts(part);
			if (keys === undefined)
				return Buffer.from(part.content.buffer, part.content.byteOffset, part.content.byteLength);
			const done = whole.get(part.sha256);
			if (done) return done;
			within.add(part.sha256);
			const pieces = keys.map(key => {
				const found = within.has(key) ? undefined : rows.get(key);
				return found === undefined ? Buffer.alloc(0) : assemble(found);
			});
			within.delete(part.sha256);
			const length = pieces.reduce((sum, piece) => sum + piece.byteLength, 0);
			const bytes = length > rowNumber(part.byte_len) ? Buffer.alloc(0) : Buffer.concat(pieces, length);
			whole.set(part.sha256, bytes);
			return bytes;
		};
		return assemble(row);
	}

	/** Of `hashes`, the rows whose bytes do not hash to their key (a parted blob's row is not checked). */
	async wrongBlobs(hashes: readonly string[]): Promise<string[]> {
		const opening = this.#pendingOpen();
		if (opening) await opening;
		const wrong: string[] = [];
		const digests = this.#q.blobDigests;
		for (const batch of batches(hashes, BLOB_READ_BATCH)) {
			const values = listValues("h", batch);
			if (digests) {
				const query = digests(batch.length);
				for (const row of (await this.#exclusive(() =>
					this.#readOne("blob.wrong", query, values),
				)) as BlobDigestRow[]) {
					const digest = typeof row.digest === "string" ? row.digest : Buffer.from(row.digest).toString("latin1");
					if (digest.toLowerCase() !== row.sha256) wrong.push(row.sha256);
				}
				continue;
			}
			const query = this.#q.selectBlobs(batch.length);
			for (const row of (await this.#exclusive(() => this.#readOne("blob.wrong", query, values))) as BlobRow[]) {
				if (rowNumber(row.byte_len) === row.content.byteLength && blobSha256(row.content) !== row.sha256) {
					wrong.push(row.sha256);
				}
			}
		}
		return wrong;
	}

	/** Rewrite the row of `hash` with `data`, bytes that hash to it; answers false for one over `limit`, left as it is. */
	async repairBlob(hash: string, data: Uint8Array, limit: number): Promise<boolean> {
		const opening = this.#pendingOpen();
		if (opening) await opening;
		if (data.byteLength > limit) return false;
		await this.#fencedTransaction("blob.repair", [], transaction =>
			run(transaction, this.#q.repairBlob, { sha256: hash, content: data, len: data.byteLength }).then(
				() => undefined,
			),
		);
		return true;
	}

	/**
	 * The parts each parted blob row of `hashes` lists in its own row, one level, as {@link #wholeBlob} reads them;
	 * a hash the table lacks or holds whole is not in the answer. gc keeps them with each blob a transcript names,
	 * whatever references the table holds.
	 */
	async blobParts(hashes: readonly string[]): Promise<Map<string, string[]>> {
		const opening = this.#pendingOpen();
		if (opening) await opening;
		const lists = new Map<string, string[]>();
		for (const batch of batches(hashes, BLOB_READ_BATCH)) {
			const rows = (await this.#exclusive(() =>
				this.#readOne("blob.sweep", this.#q.partLists(batch.length), listValues("h", batch)),
			)) as BlobRow[];
			for (const row of rows) {
				const keys = listedParts(row);
				if (keys !== undefined) lists.set(row.sha256, keys);
			}
		}
		return lists;
	}

	async referencesComplete(): Promise<boolean> {
		const opening = this.#pendingOpen();
		if (opening) await opening;
		const rows = (await this.#exclusive(() =>
			this.#readOne("blob.mark", this.#q.refsOf(1), listValues("p", [REFS_COMPLETE_PATH])),
		)) as RefRow[];
		return rows.some(row => row.sha256 === REFS_COMPLETE_HASH);
	}

	async markReferencesComplete(): Promise<void> {
		const opening = this.#pendingOpen();
		if (opening) await opening;
		await this.#transaction("blob.mark", async transaction => {
			await this.#insertRefs(transaction, REFS_COMPLETE_PATH, [REFS_COMPLETE_HASH]);
		});
	}

	async referencedBlobs(hashes: readonly string[]): Promise<Set<string>> {
		const opening = this.#pendingOpen();
		if (opening) await opening;
		const named = new Set<string>();
		for (const batch of batches(hashes, BLOB_READ_BATCH)) {
			const rows = (await this.#exclusive(() =>
				this.#readOne("blob.mark", this.#q.referenced(batch.length), listValues("h", batch)),
			)) as HashRow[];
			for (const row of rows) named.add(row.sha256);
		}
		return named;
	}

	async referencedBlobRoots(): Promise<Set<string>> {
		const opening = this.#pendingOpen();
		if (opening) await opening;
		const rows = (await this.#exclusive(() => this.#readOne("blob.mark", this.#q.referenceRoots, {}))) as HashRow[];
		return new Set(rows.map(row => row.sha256));
	}

	/**
	 * `omp gc`'s sweep of the blob table: drop the references of paths that
	 * have no session row to the blobs the table holds, then delete each blob
	 * row older than `graceMs` by the database's clock (see
	 * {@link SessionBlobTier.sweep}) that no reference names and `referenced`
	 * (the hashes GC read from transcripts or complete references, with their
	 * listed parts) lacks, as a session delete does (see
	 * {@link #deleteOrphans}), but for a part of a deleted parted blob that
	 * `referenced` holds. Without `apply`, only counts.
	 */
	async sweepBlobs(referenced: ReadonlySet<string>, graceMs: number, apply: boolean): Promise<SessionBlobSweep> {
		const opening = this.#pendingOpen();
		if (opening) await opening;
		if (apply) {
			// The references of paths that have no session row, each dropped with its blob's row locked exclusive.
			const dangling = (await this.#exclusive(() =>
				this.#readOne("blob.sweep", this.#q.danglingRefs, {}),
			)) as RefRow[];
			const byHash = new Map<string, string[]>();
			for (const row of dangling) byHash.set(row.sha256, [...(byHash.get(row.sha256) ?? []), row.path]);
			for (const batch of batches([...byHash.keys()].sort(), BLOB_READ_BATCH)) {
				await this.#fencedTransaction("blob.sweep", [], async transaction => {
					const look = this.#q.sessionRowsOf;
					if (look) {
						await this.#dropDanglingRefs(transaction, look, batch, byHash);
						return;
					}
					// PostgreSQL's delete looks for the session row itself (see deleteDanglingRef); SQLite runs one
					// writer at a time.
					const locked = await this.#lockBlobRows(transaction, [], batch);
					for (const sha256 of locked) {
						for (const path of byHash.get(sha256) ?? []) {
							await run(transaction, this.#q.deleteDanglingRef, { path, sha256 });
						}
					}
				});
			}
		}
		const rows = (await this.#exclusive(() =>
			this.#readOne("blob.sweep", this.#q.sweepCandidates, { grace: graceMs }),
		)) as BlobSizeRow[];
		const sizes = new Map(
			rows.filter(row => !referenced.has(row.sha256)).map(row => [row.sha256, rowNumber(row.byte_len)]),
		);
		const sweep: SessionBlobSweep = { candidates: sizes.size, deleted: 0, bytes: 0 };
		if (!apply) {
			for (const size of sizes.values()) sweep.bytes += size;
			return sweep;
		}
		for (const batch of batches([...sizes.keys()], BLOB_READ_BATCH)) {
			let deleted: string[] = [];
			await this.#fencedTransaction("blob.sweep", [], async transaction => {
				// The candidates' rows and their parts' rows, in one pass, before any reference goes.
				const locked = await this.#lockBlobRows(
					transaction,
					[],
					[...batch, ...(await this.#partsOf(transaction, batch))],
				);
				// A part `referenced` holds stays, though its parted blob goes: a transcript needs it.
				deleted = await this.#deleteOrphans(
					transaction,
					batch.filter(hash => locked.has(hash)),
					graceMs,
					referenced,
				);
			});
			for (const hash of deleted) {
				const size = sizes.get(hash);
				if (size === undefined) continue;
				sweep.deleted++;
				sweep.bytes += size;
			}
		}
		return sweep;
	}

	/**
	 * A store that claims sessions refuses to append onto bytes it did not
	 * write (another writer that claims nothing, such as an older omp, changed
	 * or replaced the file), so `SessionManager` can read the file back and
	 * keep that writer's entries, or move off, instead of mixing this
	 * session's lines into whatever the file now holds.
	 */
	async #checkAppendSize(
		transaction: SqlSessionStorageTransaction,
		path: string,
		expectedSize: number | undefined,
		expectedTag?: JournalTag,
	): Promise<void> {
		// A tagged base is compared on every store, with claims or without.
		if (expectedTag !== undefined) {
			await this.#checkRevision(transaction, path, expectedSize, expectedTag);
			return;
		}
		if (expectedSize === undefined || !this.#gate) return;
		const actualSize = await this.#lockSize(transaction, path);
		if ((actualSize ?? 0) !== expectedSize) throw new SessionWriteConflictError(path, expectedSize, actualSize);
	}

	async truncate(path: string, mtimeMs: number, base?: JournalWriteBase): Promise<JournalOutcome | void> {
		return this.writeFull(path, "", mtimeMs, undefined, undefined, base);
	}

	async remove(paths: string[], dir?: string, base?: JournalWriteBase): Promise<JournalOutcome | void> {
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
		// The blob rows this delete took references of, and their parts: set by the attempt that commits.
		let taken: string[] = [];
		let parts: string[] = [];
		const answer = await this.#journal(paths[0] ?? dir ?? "", base, (journal, outcome) =>
			this.#fencedTransaction(
				"remove",
				fences,
				async transaction => {
					// Every session row first, in path order, those under `dir` with them (see #lockSessionRowsForWrite);
					// all their locks are then held before the first parts look (see #deleteParts).
					const lock = await this.#lockSessionRowsForWrite(transaction, paths, there, under);
					const { present } = lock;
					// With a base, the first path's row is compared under that lock before any delete; a row the lock did not
					// find, or that is gone, reads ENOENT, as the caller reads a missing session.
					const based = paths[0];
					if (base && based !== undefined && (base.expectedSize !== undefined || base.expectedTag !== undefined)) {
						if (present && !present.has(based)) throw enoent(based);
						const found = await this.#lockRevision(transaction, based);
						if (found === "absent") throw enoent(based);
						await this.#checkRevision(transaction, based, base.expectedSize ?? undefined, base.expectedTag);
					}
					const rowsUnder = this.#q.sessionRowsUnder;
					const locked =
						under && rowsUnder ? ((await run(transaction, rowsUnder, under)) as PathRow[]) : lock.locked;
					const ordered = [...new Set(paths)].sort();
					// Only the paths whose session rows this attempt locked lose their row, parts, id row and references: a
					// file another store commits at a path whose row the lock did not find (absent from `there`, read before
					// the first attempt, missing at the lock, or under `dir` and committed after the lock) keeps them all, as
					// no lock orders this delete after that store's write; a parts delete there would empty it. SQLite runs
					// one writer at a time: every named path.
					const mine = this.#q.lockSessionRowsForWrite
						? (present ?? new Set(locked.map(({ path }) => path)))
						: undefined;
					const owned = ordered.filter(
						path => (!mine || mine.has(path)) && (!under || !path.startsWith(under.dir)),
					);
					// Every row under `dir` this attempt locked (or, on SQLite, read), including the paths the caller named.
					const lockedUnder = under
						? [...new Set(locked.map(({ path }) => path))].filter(path => path.startsWith(under.dir))
						: [];
					// The delete's target set (CHAIN9 section 3): every path it removes, each with its revision under the lock,
					// and every named path it finds no row of, as absent. The first attempt freezes it into the request; every
					// later one compares it and is refused, removing nothing, when a member changed or went, or another path
					// now matches the prefix.
					const removed = journal
						? await this.#targetSet(transaction, base, ordered, owned, lockedUnder, mine)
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
					// Then the references of the deleted sessions, their blobs' rows locked before they go. The references
					// read are those of the paths whose rows this delete took, and no other path's. The blobs that no
					// reference names now go after COMMIT (#deleteOrphansAfter), with the parts listed here, at every level.
					taken = await this.#takeRefs(transaction, [...owned, ...lockedUnder]);
					parts = await this.#allPartsOf(transaction, taken);
					// The receipt stores the count and the digest of the removed paths; the caller gets the paths themselves.
					if (journal) {
						outcome.result = {
							size: -1,
							count: removed.length,
							paths_sha256: deletePathsDigest(removed),
							paths: removed,
						};
					}
				},
				undefined,
				undefined,
				journal,
			),
		);
		await this.#deleteOrphansAfter("remove", taken, parts);
		return answer;
	}

	/**
	 * A delete's target set in its transaction (CHAIN9 section 3), after its locks: the revision of every candidate
	 * row (each named path, and each row under the directory), read under those locks (`mine`, where the lock
	 * answered which rows it took; else every candidate is read). The request's first attempt freezes it
	 * (`onBase` for each candidate, `absent` for a named path with no row, then `onTargets`); with
	 * `frozenTargets` every candidate and every frozen path must hold its frozen revision. Returns the paths the
	 * delete removes.
	 */
	async #targetSet(
		transaction: SqlSessionStorageTransaction,
		base: JournalWriteBase | undefined,
		named: readonly string[],
		owned: readonly string[],
		lockedUnder: readonly string[],
		mine: ReadonlySet<string> | undefined,
	): Promise<string[]> {
		const candidates = [...new Set([...named, ...lockedUnder])].sort();
		const read = mine ? candidates.filter(path => mine.has(path) || lockedUnder.includes(path)) : candidates;
		const revisions = new Map<string, JournalRevision>();
		if (this.#adapter === "mysql") {
			// One key per statement, as the delete's own locks (see #lockSessionRowsForWrite): rows it locked already.
			for (const path of read) revisions.set(path, await this.#lockRevision(transaction, path));
		} else {
			for (const batch of batches(read, BLOB_READ_BATCH)) {
				const rows = (await run(transaction, this.#q.revisionsOf(batch.length), listValues("p", batch))) as Array<
					RevisionRow & { path: string }
				>;
				for (const row of rows) revisions.set(row.path, this.#revisionOf(row.path, row));
			}
		}
		const removable = new Set([...owned, ...lockedUnder]);
		const removed = candidates.filter(path => removable.has(path) && (revisions.get(path) ?? "absent") !== "absent");
		const expect = base?.request?.expect;
		if (expect && base?.frozenTargets) {
			for (const path of new Set([...candidates, ...expect.keys()])) {
				const expected = expect.get(path);
				const found = revisions.get(path) ?? "absent";
				const same =
					expected === "any" ||
					(expected === "absent" ? found === "absent" : expected !== undefined && sameRevision(expected, found));
				if (same) continue;
				throw new SessionWriteConflictError(
					path,
					expected === undefined || expected === "absent" ? null : expected.size,
					found === "absent" ? null : found.size,
					{ foundRevision: found, tagged: true },
				);
			}
			return removed;
		}
		for (const path of candidates) base?.onBase?.(path, revisions.get(path) ?? "absent");
		base?.onTargets?.();
		return removed;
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

	async move(
		src: string,
		dst: string,
		mtimeMs: number,
		noReplace = false,
		base?: JournalWriteBase,
	): Promise<JournalOutcome | void> {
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
		// Each attempt of the collision's retry is one the key refused before its COMMIT (`not sent`): the same request.
		let answer: JournalOutcome | void;
		for (let attempt = 1; ; attempt++) {
			try {
				answer = await this.#moveOnce(src, dst, mtimeMs, noReplace, fences, base);
				break;
			} catch (err) {
				if (!isPrimaryKeyViolation(err)) throw err;
				if (noReplace) throw eexist(dst);
				if (attempt >= WRITE_ATTEMPTS) throw new SessionRenameRaceError(src, dst, attempt, err);
			}
		}
		this.#moveLease(src, dst);
		return answer;
	}

	async #moveOnce(
		src: string,
		dst: string,
		mtimeMs: number,
		noReplace: boolean,
		fences: readonly LeaseFence[],
		base?: JournalWriteBase,
	): Promise<JournalOutcome | void> {
		const there = await this.#sessionRowsThere("move", [src, dst]);
		const writeId = newWriteId();
		// The blob rows of the replaced destination's references, and their parts: set by the attempt that commits.
		let replaced: string[] = [];
		let parts: string[] = [];
		const answer = await this.#journal(src, base, (journal, outcome) =>
			this.#fencedTransaction(
				"move",
				fences,
				async transaction => {
					this.#wrote(src);
					this.#wrote(dst);
					// Both session rows first, in path order, before either changes; only rows there are change. A `dst`
					// with no row is taken by the UPDATE below, after `src`'s (see docs/session.md, "Races").
					const { present } = await this.#lockSessionRowsForWrite(transaction, [src, dst], there);
					// The request's frozen expectations of both rows, under those locks (CHAIN9 section 3): the source's
					// revision and the destination's revision or absence. On MySQL and MariaDB a `dst` the lock did not take
					// is absent, read with no gap lock.
					await this.#expectRow(transaction, src, base);
					try {
						await this.#expectRow(
							transaction,
							dst,
							base,
							false,
							present && !present.has(dst) ? "absent" : undefined,
						);
					} catch (err) {
						// A no-replace move that finds a row where its destination's frozen expectation says `absent`
						// rejects with EEXIST naming it, as the primary key's refusal does: a known refusal, nothing sent
						// (r6 section 13, 01:10Z). Every other mismatch stays a conflict.
						const takenDst =
							noReplace &&
							err instanceof SessionWriteConflictError &&
							base?.request?.expect.get(dst) === "absent";
						if (takenDst) throw eexist(dst);
						throw err;
					}
					if (present && !present.has(src)) throw enoent(src);
					// The source's size and tag, compared under that lock; the destination keeps its own checks.
					if (base?.expectedTag !== undefined) {
						await this.#checkRevision(transaction, src, base.expectedSize, base.expectedTag);
					}
					if (!noReplace && (!present || present.has(dst)))
						await run(transaction, this.#q.deleteRow, { path: dst });
					// One statement renames the row, so the primary key refuses a `dst`
					// row that exists, or that another client inserts concurrently (the
					// UPDATE waits on its uncommitted key); the thrown error rolls the
					// transaction back with both paths untouched.
					const result = await run(transaction, this.#q.renameRow, {
						src,
						dst,
						mtime: mtimeMs,
						write_id: writeId,
					});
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
					// The references change last, the rows of every blob they name locked first: the replaced session's
					// (exclusive, since its blobs may go with it) and `src`'s, which move to `dst` (shared). Each moves by
					// its key: an UPDATE of `src`'s range would lock, on MySQL, next-key ranges over it and the gap after,
					// then insert into `dst`'s gap, where another rename's range can lie. `src`'s row is locked before this
					// transaction's first read, and every write that adds a path's references takes its row first (the
					// open-time write-back aside, which adds what the transcript names already), so the read misses none.
					const moving = (await this.#refsOf(transaction, [src])).map(row => row.sha256);
					replaced = await this.#takeRefs(transaction, [dst], moving);
					parts = await this.#allPartsOf(transaction, replaced);
					for (const sha256 of moving) {
						await run(transaction, this.#q.deleteRef, { path: src, sha256 });
						await this.#insertRefs(transaction, dst, [sha256]);
					}
					// The result: `src` has no row, and `dst` the one this move leaves, read in its own transaction.
					if (journal) outcome.result = { size: -1, dst: await this.#leftResult(transaction, dst) };
				},
				undefined,
				undefined,
				journal,
			),
		);
		// The replaced session's blobs that no reference names now go after COMMIT, as a delete's do.
		await this.#deleteOrphansAfter("move", replaced, parts);
		return answer;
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
	 * The parts of the parted blobs among `hashes`, and the parts of those
	 * that are parted in turn, down to {@link BLOB_PART_DEPTH} levels, each
	 * level read as {@link #partsOf} reads it: the rows an orphan check locks
	 * beside their parents (see {@link #deleteOrphansAfter}).
	 */
	async #allPartsOf(transaction: SqlSessionStorageTransaction, hashes: readonly string[]): Promise<string[]> {
		const seen = new Set(hashes);
		const found: string[] = [];
		let level = [...seen];
		for (let depth = 0; depth < BLOB_PART_DEPTH && level.length > 0; depth++) {
			level = [...new Set(await this.#partsOf(transaction, level))].filter(part => !seen.has(part));
			for (const part of level) {
				seen.add(part);
				found.push(part);
			}
		}
		return found;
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
	 * MySQL with `under`) it answers, as `locked`, every row the statement
	 * returned, and no `present`: the caller changes every path. On MySQL and
	 * MariaDB the rows under the directory are read
	 * by the directory's key range, with the primary key forced (see
	 * {@link DialectQueries.lockSessionRowsForWrite}): the lock takes the
	 * range's rows (at REPEATABLE READ those the prefix compare leaves out
	 * too: a path that starts with the directory's stem and then a character
	 * below "/"), the gaps between them and the gaps at either end of the
	 * range, up to the nearest row outside it (MariaDB locks the first row
	 * past the range too), and no other row or gap. PostgreSQL locks no gap. With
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
	 * read before the locks (see {@link #lockBlobRows}); only then are the
	 * paths' session rows (by `look`) and references read, without a lock.
	 * Those reads are the transaction's first consistent read, so its
	 * REPEATABLE READ snapshot is taken after the locks. Every write that
	 * adds, moves or deletes a reference to one of these blobs takes the
	 * blob's row before and keeps it until it commits, so the snapshot holds
	 * each such write that committed, and none runs until this one commits.
	 * A reference is dropped only where the snapshot has it and has no
	 * session row at its path: a write creating the path meanwhile, not yet
	 * committed, then waits for the blob's row and references it again. A
	 * blob whose row went before the lock keeps its references: no lock would
	 * order their drop with such a write.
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
		const locked = await this.#lockBlobRows(transaction, [], batch, false);
		const paths = [...new Set(batch.flatMap(sha256 => byHash.get(sha256) ?? []))];
		const present = new Set<string>();
		for (const group of batches(paths, BLOB_READ_BATCH)) {
			for (const row of (await run(transaction, look(group.length), listValues("p", group))) as PathRow[]) {
				present.add(row.path);
			}
		}
		// Only references there are: a delete that finds no row still locks a gap on MySQL.
		const there = new Set((await this.#refsOf(transaction, paths)).map(row => `${row.sha256} ${row.path}`));
		for (const sha256 of locked) {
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
	 *      {@link #dropDanglingRefs}), nor a delete's orphan check after its
	 *      COMMIT (see {@link #deleteOrphansAfter});
	 *   3. blob rows, here, in one pass in `sha256` order, parents and parts
	 *      together (shared for `shared`, exclusive for `exclusive`; a hash in
	 *      both is locked exclusive); a delete reads a parted blob's part list
	 *      first, without a lock (see {@link #partsOf}), and a parted blob's
	 *      insert takes its own row in its place among its parts';
	 *   4. reference rows.
	 * No statement after step 3 takes a lock in the session table, and no
	 * statement after step 4's first takes a blob row's lock it does not
	 * hold. A transaction locks every blob row the references it inserts or
	 * deletes name before the first of them (a reference to a blob the table
	 * lacks names none); a statement that deletes a path's references reads
	 * them first, without a lock, so their blobs are among these.
	 * `sql-session-storage-lock-order.test.ts` checks each transaction's
	 * statements against this order on every engine.
	 * Answers the hashes whose rows the table holds and this locked; only rows
	 * there are are locked, since a locking read of a missing key locks a gap
	 * on MySQL. On MySQL and MariaDB each row is locked by a statement of its
	 * own, a `const` read of one key: MySQL may plan an `IN` list over a small,
	 * changing table as a scan of the whole primary key, which waits for and
	 * locks every row it passes, rows of other keys too, from the lowest key.
	 * SQLite runs one write at a time, and only reads which rows there are.
	 * Without `look`, every key is locked with no read before, for a caller
	 * whose first consistent read must come after the locks (see
	 * {@link #dropDanglingRefs} and {@link #deleteOrphansAfter}); its keys are
	 * rows that were there when it read them, but one may have gone since. A
	 * key whose row went locks, on MySQL and MariaDB at REPEATABLE READ, the
	 * gap where the row was, from the row before it to the row after it, until
	 * this commits: an insert of any blob whose hash sorts into that gap, one
	 * no transaction here names, waits for it. With `endIfGone` too, on MySQL
	 * and MariaDB the lock that finds no row throws {@link BlobRowGone} before
	 * any other statement: the transaction rolls back, which ends that gap
	 * lock one round trip after it was taken, and the caller runs it again
	 * without the key ({@link #withBlobRows}). It throws at READ COMMITTED
	 * too, where such a lock takes no gap: the store does not read the
	 * session's isolation level, and the throw costs one more transaction,
	 * only in that race. PostgreSQL locks nothing for a missing row, and such
	 * a key is left out.
	 */
	async #lockBlobRows(
		transaction: SqlSessionStorageTransaction,
		shared: Iterable<string>,
		exclusive: Iterable<string> = [],
		look = true,
		endIfGone = false,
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
				// One key per statement here: a key this did not lock has no row (see above).
				const gone = look || !endIfGone || this.#adapter !== "mysql" ? [] : group.filter(hash => !locked.has(hash));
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
	 * After a session delete or a replacing rename commits, delete, in a
	 * transaction of its own, the blobs of `taken` (the rows its transaction
	 * locked exclusive and took references of) that no reference names now,
	 * with their parts, `parts` (their part lists at every level, read in that
	 * transaction, see {@link #allPartsOf}), as {@link #deleteOrphans} does.
	 * It locks all their rows exclusive in one pass with no read before, so it
	 * waits for every write that holds one, and then its first read without a
	 * lock sees each reference those writes left: on MySQL and MariaDB at
	 * REPEATABLE READ that read fixes the snapshot after the locks, and
	 * PostgreSQL's level for the store's writes, READ COMMITTED, gives each
	 * statement every commit before it. So the references are read without a
	 * lock (DialectQueries.referenced; a client that sets SERIALIZABLE makes
	 * InnoDB take a shared lock for every such read), only rows this pass locked are
	 * judged, and no blob row is locked after that read: a parted blob whose
	 * part list names a row the pass did not lock stays, with its parts, and
	 * the part references of one that goes are deleted by their keys.
	 * The delete's own transaction read earlier (the parts, ids and
	 * references of its rows), so on MySQL and MariaDB its snapshot could
	 * hold a reference a write deleted before the delete took the blob's row;
	 * the locking read of the `sha256` index it took to see past that
	 * snapshot ({@link DialectQueries.referencedOne}) locked a gap that ran
	 * past the blob's own entries, so inserts of references to the blob at a
	 * path before its first, and to the blobs whose hashes sort next to it,
	 * waited for the delete's COMMIT. A row that went between the two is
	 * skipped: on MySQL and MariaDB its lock ends the transaction, which runs
	 * again without it (see {@link #withBlobRows}), so this holds no lock of
	 * the gap where the row was. The delete has committed: a failure here, or
	 * a process that ends between the two, leaves each blob this did not
	 * delete for gc's sweep, which finds a row no reference names by itself.
	 * One failure is not left there: on SQLite a check whose ROLLBACK failed
	 * too leaves the store's one connection inside its transaction, holding
	 * the database's write lock, as after any write whose ROLLBACK failed (see
	 * #transaction). That error is thrown, so the caller's steps after the
	 * delete's COMMIT (a delete's local artifacts, a rename's lease move) do
	 * not run although the delete stands.
	 */
	async #deleteOrphansAfter(
		operation: PgOperation,
		taken: readonly string[],
		parts: readonly string[],
	): Promise<void> {
		if (taken.length === 0) return;
		try {
			await this.#withBlobRows(operation, [...new Set([...taken, ...parts])], async (transaction, live) => {
				const locked = await this.#lockBlobRows(transaction, [], live, false, true);
				await this.#deleteOrphans(
					transaction,
					taken.filter(hash => locked.has(hash)),
					undefined,
					undefined,
					locked,
				);
			});
		} catch (err) {
			// SQLite's ROLLBACK failed too (see #transaction): the connection is not usable, so the caller sees it.
			if (this.#adapter === "sqlite" && err instanceof AggregateError) throw err;
			// The delete has committed: an orphan check that fails leaves each blob it did not delete to gc, and the delete
			// stands.
			logger.warn("SqlSessionStorage could not finish the orphan check of a delete; the delete stands", {
				blobs: taken.length,
				reason: toError(err).message,
			});
		}
	}

	/**
	 * Delete each blob row of `locked` (rows {@link #lockBlobRows} locked in
	 * this transaction, with their parts) older than `graceMs` that no
	 * reference names any more, with eligible parts of a parted one; answers
	 * the hashes deleted. Its callers are gc's sweep, whose snapshot comes
	 * before its locks, and {@link #deleteOrphansAfter}, whose locks come
	 * before its first read and which names them as `held`. With `held`, the
	 * references are read without a lock on every dialect, and a parted blob
	 * goes only when `held` holds every part its part-reference rows name: a part locked after
	 * that read could have a reference the read missed, so such a blob stays,
	 * with its parts, for gc's sweep. Without `held`, a write that found the
	 * row locks it shared before adding its reference, so the read of the
	 * references sees each such write that committed (PostgreSQL reads at
	 * each statement's start; MySQL reads the references with a shared lock,
	 * so it sees the latest); a write that locks after this commits finds the
	 * row gone and lands it again. The parts' rows were locked in the same
	 * pass as their parents, so taking their references locks nothing new.
	 * MySQL reads one hash per statement, its first entry in the `sha256`
	 * index: a read of several hashes, or of all of one hash's entries, locks
	 * next-key ranges (or, on a small table, scans the primary key) into
	 * other blobs' entries, which other
	 * transactions change under their own blob locks. This one's row lock
	 * alone keeps every reference to it from changing. A part `keep` holds is
	 * not taken with its parted blob (gc's sweep: a transcript needs it,
	 * whatever references name it). A row's age is the database's clock as the
	 * read runs less its `created_ms`, which the insert stamped from the same
	 * clock, so a writer's clock behind or a deleter's clock ahead does not age
	 * a blob written within the grace.
	 */
	async #deleteOrphans(
		transaction: SqlSessionStorageTransaction,
		locked: readonly string[],
		graceMs = BLOB_DELETE_GRACE_MS,
		keep?: ReadonlySet<string>,
		held?: ReadonlySet<string>,
	): Promise<string[]> {
		if (locked.length === 0) return [];
		const eligible: string[] = [];
		for (const batch of batches(locked, BLOB_READ_BATCH)) {
			const rows = (await run(transaction, this.#q.oldBlobs(batch.length), {
				...listValues("h", batch),
				grace: graceMs,
			})) as HashRow[];
			for (const row of rows) eligible.push(row.sha256);
		}
		if (eligible.length === 0) return [];
		const referenced = new Set<string>();
		const one = held ? undefined : this.#q.referencedOne;
		if (one) {
			for (const hash of eligible.sort()) {
				if ((await run(transaction, one, { h: hash })).length > 0) referenced.add(hash);
			}
		} else {
			for (const batch of batches(eligible, BLOB_READ_BATCH)) {
				const rows = (await run(
					transaction,
					this.#q.referenced(batch.length),
					listValues("h", batch),
				)) as HashRow[];
				for (const row of rows) referenced.add(row.sha256);
			}
		}
		let orphans = eligible.filter(hash => !referenced.has(hash));
		let parts: string[];
		if (held) {
			// The part lists (the parents' part-reference rows), read without a lock: only a holder of a parent's row writes
			// or deletes its list. A parent
			// whose list names a part this check did not lock stays, with its parts, and its part references go by their
			// keys here, so the check takes no blob row's lock after its first read.
			const lists = await this.#refsOf(
				transaction,
				orphans.map(hash => `${BLOB_PARTS_PATH}${hash}`),
			);
			const unheld = new Set<string>();
			for (const row of lists) if (!held.has(row.sha256)) unheld.add(row.path.slice(BLOB_PARTS_PATH.length));
			orphans = orphans.filter(hash => !unheld.has(hash));
			const going = lists.filter(row => !unheld.has(row.path.slice(BLOB_PARTS_PATH.length)));
			for (const row of going) await run(transaction, this.#q.deleteRef, { path: row.path, sha256: row.sha256 });
			parts = [...new Set(going.map(row => row.sha256))];
		} else {
			parts = await this.#takeRefs(
				transaction,
				orphans.map(hash => `${BLOB_PARTS_PATH}${hash}`),
			);
		}
		if (orphans.length === 0) return [];
		for (const batch of batches(orphans, BLOB_READ_BATCH)) {
			await run(transaction, this.#q.deleteBlobs(batch.length), listValues("h", batch));
		}
		this.blobs.forget(orphans);
		logger.info("Deleted session blobs no session names any more", { blobs: orphans.length });
		const taken = keep === undefined ? parts : parts.filter(part => !keep.has(part));
		return [...orphans, ...(await this.#deleteOrphans(transaction, taken, graceMs, keep, held))];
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
