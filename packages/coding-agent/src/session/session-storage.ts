import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock as NativeFileLock } from "@oh-my-pi/pi-natives";
import { getSessionOwnersDir } from "@oh-my-pi/pi-utils/dirs";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import {
	type FileLockHandle,
	isFileLockHeld,
	tryAcquireFileLock,
	withFileLockSync,
} from "@oh-my-pi/pi-utils/file-lock";
import { type FsError, hasFsCode, isEexist, isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { peekFileEnds, readFileRange } from "@oh-my-pi/pi-utils/peek-file";
import { isPidAlive } from "@oh-my-pi/pi-utils/pid";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { syncFileContents } from "../utils/atomic-file";
import { inflateArchivedBytes, isArchivedSessionPath } from "./session-archive";
import type { SessionBlobTier } from "./blob-store";
import type { MemoryJournalNsMap } from "./journal-ns/tree/memory-store";
import type {
	SessionStorageChunk,
	SessionStorageFullRead,
	SessionStorageIndexEntry,
	SessionStorageReadTitle,
	SessionStoredCover,
} from "./indexed-session-storage";
import type { SessionTitleSlotEntry } from "./session-entries";
import { assertStoredSessionRange } from "./session-entry-ranges";
import { CANONICAL_SESSION_ID_RE } from "./session-id-format";
import {
	encodeSpendSidecar,
	type SessionSpend,
	SPEND_SIDECAR_BYTES,
	type SpendFileIdentity,
	sameJournalLength,
	sameJournalState,
	spendFromSidecar,
	spendSidecarPath,
} from "./session-spend";
import {
	overlayTitleSlotContent,
	parseTitleSlotFromContent,
	parseTitleSlotLine,
	type SessionTitleUpdate,
	serializeTitleSlot,
} from "./session-title-slot";

/** Shared base flags for the held transcript descriptor; callers add `O_APPEND` or `O_TRUNC`. */
const SESSION_WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT;
const utf8Decoder = new TextDecoder("utf-8");
/** A read from an offset: a U+FEFF there is the text's own character, not a byte order mark. */
const utf8DecoderKeepingBom = new TextDecoder("utf-8", { ignoreBOM: true });

/** A listing of a directory that does not exist (or is a file): empty, not a fault. */
function isMissingDirectory(err: unknown): boolean {
	return isEnoent(err) || hasFsCode(err, "ENOTDIR");
}

/** Whether `p` names no entry: a stat that fails for any other reason (EACCES, say) does not count as absent. */
function isAbsentPath(p: string): boolean {
	try {
		fs.lstatSync(p);
		return false;
	} catch (err) {
		return isEnoent(err);
	}
}

/**
 * Whether a session writer may take the publish lock's OS gate on the journal itself, when the directory refuses
 * the gate file: where the native lock is a lock on the file and another writer can probe it. Windows gates with a
 * named mutex, which no directory refuses. Android has no probe, so a writer on the gate file could not see one on
 * the journal; there the claim fails closed with the directory's own error.
 */
const JOURNAL_GATE_PLATFORM = process.platform !== "win32" && process.platform !== "android";

/**
 * Basename of a rewrite staged by {@link sessionStagingPath}; group 1 is the
 * target's basename. A live publish renames it away within milliseconds;
 * `omp gc` reclaims one a killed writer left behind.
 */
export const SESSION_STAGING_RE = /^\.(.+)\.[0-9a-f]{16}\.tmp$/;

/** Fresh staging path beside `target`, matching {@link SESSION_STAGING_RE}. */
export function sessionStagingPath(target: string): string {
	return path.join(path.dirname(target), `.${path.basename(target)}.${Snowflake.next()}.tmp`);
}

/**
 * The file a rewrite must land in: the referent when `fpath` is a symlink.
 *
 * A rewrite stages a body beside the path and renames it over it, which
 * replaces a symlink rather than the transcript it points at. A transcript
 * staged into `--session-dir` as a symlink would then stop being one: the
 * staged file would keep every turn before the rewrite while a new regular
 * file beside it took the rest, and losing the staging directory would lose
 * them (#15878). Appends need none of this — they write through an open
 * descriptor, which follows the link.
 */
export function sessionPublishTarget(fpath: string): string {
	try {
		if (fs.lstatSync(fpath).isSymbolicLink()) return fs.realpathSync(fpath);
	} catch {
		// Not there, or not readable: the publish's own checks report that.
	}
	return fpath;
}

/** {@link sessionPublishTarget} on the thread pool, for a publish that awaits. */
async function sessionPublishTargetAsync(fpath: string): Promise<string> {
	try {
		if ((await fs.promises.lstat(fpath)).isSymbolicLink()) return await fs.promises.realpath(fpath);
	} catch {
		// Not there, or not readable: the publish's own checks report that.
	}
	return fpath;
}

export interface SessionStorageStat {
	size: number;
	mtimeMs: number;
	mtime: Date;
	/**
	 * Creation time, when the backend records one. File storage reports the
	 * filesystem's; key-indexed backends store no birth time and omit it, so
	 * callers fall back to the transcript's own header timestamp.
	 */
	birthtimeMs?: number;
	/**
	 * What names the revision of the session the path holds, where a synchronous call can tell: on file storage the
	 * file's device, inode, size and change time, which a rewrite (published as a new file renamed over the path), an
	 * append and a write in place all change. {@link SessionStorage.readChunksWithHead} names the revision it read the
	 * same way. Key-indexed backends omit it.
	 */
	revision?: string;
}

export interface SessionStorageWriter {
	/**
	 * Append one newline-terminated line.
	 *
	 * File and memory storage apply the line synchronously before the returned
	 * promise settles, so a software crash after `append` returns (or after a
	 * fire-and-forget call begins) still sees the entry on disk / in body. No
	 * `fsync` — power loss may still drop the last page. Indexed backends update
	 * the local index immediately and queue the remote publish in call order.
	 *
	 * `line` MUST include the trailing newline.
	 *
	 * With `spend`, the writer's own spend summary goes with the line ({@link SessionSpend}: its direct cost through
	 * the entries the line ends with, and the journal's byte length after it): in the same transaction or script on
	 * SQL and Redis storage, in the journal's sidecar right after the line on file storage. See
	 * {@link SessionStorage.readSpend}.
	 */
	append(line: string, spend?: SessionSpend): Promise<void>;
	/**
	 * Synchronous append when the backend can apply the line before return.
	 * File and memory implement this so {@link SessionManager} can latch the
	 * first write failure before the appending call returns (surfaced by a later
	 * flushSync/close/next append — the turn loop does not throw from append).
	 * Indexed backends update the local index immediately and queue remote I/O.
	 * `spend` as {@link append} takes it.
	 */
	appendSync?(line: string, spend?: SessionSpend): void;
	/** Resolve once all queued appends complete. No fsync. */
	flush(): Promise<void>;
	/** Drain synchronously flushable queued work when the backend supports it. No fsync. */
	flushSync?(): void;
	/** False once close() has begun/finished. */
	isOpen(): boolean;
	close(): Promise<void>;
	getError(): Error | undefined;
}

/** Optimistic precondition for replacing a session file. */
export interface SessionStorageWriteOptions {
	/** Current UTF-8 byte length, or `null` when the target must not exist. */
	expectedSize?: number | null;
	/**
	 * The writer's direct spend over the whole content this write publishes ({@link SessionSpend.cost}): the
	 * storage publishes it with the write, bound to the byte length it writes. Omitted: no summary, and one the path
	 * held no longer matches it.
	 */
	spendCost?: number;
	/**
	 * The session this write belongs to. With a numeric `expectedSize`, the write is refused
	 * ({@link SessionWriteConflictError}), writing nothing, when the stored bytes start with a header naming another
	 * session ({@link storedHeaderNamesAnotherSession}): another writer put another session's journal at the path,
	 * of the same length. Only a caller that writes its own session's body passes it; one that replaces a path with
	 * another session's content (as the id rows' rule allows) passes none, and is checked by size alone.
	 */
	sessionId?: string;
}

/** Options of {@link SessionStorage.updateSessionTitle}. */
export interface SessionTitleWriteOptions {
	/**
	 * The journal's UTF-8 byte length the caller decided the title from. When the stored journal is not that long
	 * (another writer appended to it, or wrote it whole, since), the update rejects with
	 * {@link SessionWriteConflictError} and writes nothing. Unset, the title is written whatever the journal holds.
	 */
	expectedSize?: number;
	/**
	 * The session the title belongs to. With `expectedSize`, the update also rejects, writing nothing, when the stored
	 * journal's header names another session ({@link storedHeaderNamesAnotherSession}): another writer put another
	 * session's journal at the path, of whatever length. A journal whose header cannot be read is checked by its size.
	 */
	sessionId?: string;
}

/**
 * The session changed after a writer loaded it, so replacing it would discard
 * another writer's durable entries; or the path now holds another session
 * (`foundSessionId`), which a write of this one would overwrite.
 */
export class SessionWriteConflictError extends Error {
	readonly path: string;
	readonly expectedSize: number | null;
	readonly actualSize: number | null;
	readonly foundSessionId: string | undefined;

	constructor(path: string, expectedSize: number | null, actualSize: number | null, foundSessionId?: string) {
		const expected = expectedSize === null ? "missing" : `${expectedSize} bytes`;
		const actual = actualSize === null ? "missing" : `${actualSize} bytes`;
		super(
			foundSessionId === undefined
				? `Session file changed before rewrite: ${path} (expected ${expected}, found ${actual}).`
				: `Session file changed before rewrite: ${path} holds another session (${foundSessionId}).`,
		);
		this.name = "SessionWriteConflictError";
		this.path = path;
		this.expectedSize = expectedSize;
		this.actualSize = actualSize;
		this.foundSessionId = foundSessionId;
	}
}

/**
 * A delete, rename, rewrite or title edit of a session file that a journal-ns capture reservation holds (C1.1: a
 * capture reserved and not yet retained or refused). The store changed nothing: the file keeps its bytes.
 */
export class SessionCaptureReservedError extends Error {
	readonly path: string;

	constructor(path: string) {
		super(`Session file has a capture reserved and not yet retained: ${path}.`);
		this.name = "SessionCaptureReservedError";
		this.path = path;
	}
}

/**
 * A chunked read ({@link SessionStorage.readChunks}) met a session that a full
 * write or a delete replaced after the read began, so the bytes it had yielded
 * and the rest would mix two bodies. Reading the session again from its start
 * sees one body.
 */
export class SessionReadConflictError extends Error {
	readonly path: string;

	/** @param options `cause`: the store's own failure, where one refused the read and this reports it. */
	constructor(path: string, options?: ErrorOptions) {
		super(`Session file ${JSON.stringify(path)} was replaced or removed while it was read; read it again.`, options);
		this.name = "SessionReadConflictError";
		this.path = path;
	}
}

/**
 * A read of a session whose stored bytes are not UTF-8, on a store that hands its bytes over as decoded text
 * (Redis): the text the read would give is not the bytes the store holds, so it gives none. Not a race: a read of
 * the same bytes again meets the same bytes.
 */
export class SessionStoredBytesNotUtf8Error extends Error {
	readonly path: string;

	constructor(path: string) {
		super(`Session file ${JSON.stringify(path)} cannot be read: its stored bytes are not UTF-8.`);
		this.name = "SessionStoredBytesNotUtf8Error";
		this.path = path;
	}
}

/**
 * Times a reader of a stored transcript reads it again from its start after a
 * {@link SessionReadConflictError}, before that error surfaces. Each retry
 * streams again; none falls back to reading the transcript whole.
 */
export const RACED_READ_RETRIES = 3;

/**
 * Run `pass`, a read of a stored transcript from its start, and run it again
 * after each {@link SessionReadConflictError}, at most
 * {@link RACED_READ_RETRIES} more times. Any other error, and a conflict past
 * the last retry, is thrown.
 */
export async function retryRacedRead<T>(pass: () => Promise<T>): Promise<T> {
	for (let retries = 0; ; retries++) {
		try {
			return await pass();
		} catch (error) {
			if (!(error instanceof SessionReadConflictError) || retries >= RACED_READ_RETRIES) throw error;
		}
	}
}

/**
 * The file publish lock is held by another live writer, so freshness cannot
 * be established. Fail-closed: the staged rewrite is discarded without
 * publishing.
 */
export class SessionLockError extends Error {
	readonly path: string;

	constructor(path: string, detail: string) {
		super(
			`Session publish lock unavailable for ${path}: ${detail}. ` +
				`The staged rewrite was discarded without publishing.`,
		);
		this.name = "SessionLockError";
		this.path = path;
	}
}

/**
 * A content write to `path` was refused because this process does not hold
 * the lease on session `sessionId`: another process holds it, or took it
 * over. The write changed nothing. `SessionManager` keeps the refused entries
 * and moves the session to a sibling, as for a session another process owns
 * (or, under `OMP_SESSION_EXCLUSIVE=1`, ends the process).
 */
export class SessionLeaseLostError extends Error {
	readonly path: string;
	readonly sessionId: string;

	constructor(path: string, sessionId: string) {
		super(
			`Session ${sessionId} is held by another omp process now, so the write to ${path} was refused. Nothing was written.`,
		);
		this.name = "SessionLeaseLostError";
		this.path = path;
		this.sessionId = sessionId;
	}
}

/**
 * The two kinds of refused write. An outage (a full disk, a store that is down, busy or read-only for
 * now) ends when the store comes back, so a session waits for a write to land on the same store. A
 * permission refusal (a directory or database the process may not write, a read-only mount) ends only
 * when someone changes the permission, which no write of another session shows: the session starts, and
 * only its own writes try again.
 */
type StoreRefusal = "outage" | "permission";

const SESSION_STORE_UNAVAILABLE_CODE = "ERR_SESSION_STORE_UNAVAILABLE";

/**
 * Error codes of a store that refuses writes, by kind: a file system that is full (`ENOSPC`, `EDQUOT`),
 * or that is read-only or denies the write; Bun's SQL client with a PostgreSQL connection refused,
 * closed or not answered, or a MySQL or MariaDB connection closed (MySQL 8.4 and MariaDB 11.8 both give
 * a connection the server ends, by `KILL CONNECTION` from another session among others, this code and
 * no server error number); a SQLite database that is full, or read-only; and a store's explicit
 * temporary refusal ({@link storeUnavailable}).
 */
const STORE_REFUSED_CODES: Record<string, StoreRefusal> = {
	ENOSPC: "outage",
	EDQUOT: "outage",
	EROFS: "permission",
	EACCES: "permission",
	EPERM: "permission",
	ERR_POSTGRES_CONNECTION_REFUSED: "outage",
	ERR_POSTGRES_CONNECTION_CLOSED: "outage",
	ERR_POSTGRES_CONNECTION_TIMEOUT: "outage",
	ERR_MYSQL_CONNECTION_CLOSED: "outage",
	SQLITE_FULL: "outage",
	SQLITE_READONLY: "permission",
	[SESSION_STORE_UNAVAILABLE_CODE]: "outage",
};

/**
 * A store can report a temporary refusal when a write must wait, such as
 * when a lease check times out with ownership unconfirmed. The session
 * keeps pending changes for persistence recovery. `cause` is the original error.
 */
export function storeUnavailable(message: string, cause?: unknown): Error {
	const error = new Error(message, cause === undefined ? undefined : { cause });
	return Object.assign(error, { code: SESSION_STORE_UNAVAILABLE_CODE });
}

/** Recognize the SQL store's temporary refusal when its PostgreSQL lease fence times out. */
export function isPostgresLeaseFenceTimeout(error: unknown): boolean {
	if (!(error instanceof Error) || !("code" in error) || error.code !== SESSION_STORE_UNAVAILABLE_CODE) {
		return false;
	}
	const cause: unknown = error.cause;
	return cause instanceof Error && "errno" in cause && cause.errno === "55P03";
}

/**
 * PostgreSQL SQLSTATEs of a server that refuses writes for now (see {@link pgSqlStateRefusal}): a
 * read-only transaction (25006, a pooled backend left read-only), a transaction ended for idleness
 * (25P03), a full disk (53100), too many connections (53300), and a server that ends or refuses
 * connections (57P01-57P03). PgBouncer forwards a server's login error to its clients with the
 * server's SQLSTATE, except 57P03, for which they wait.
 */
const STORE_REFUSED_SQLSTATES: Record<string, true> = {
	"25006": true,
	"25P03": true,
	"53100": true,
	"53300": true,
	"57P01": true,
	"57P02": true,
	"57P03": true,
};
/**
 * PgBouncer sends every error of its own as SQLSTATE 08P01 (protocol violation), which PostgreSQL
 * sends for a malformed message. These texts mean it cannot reach the server, has no room for the
 * client or the query, lost the server connection mid-query, or is shutting down, for now; every other
 * 08P01 is not a refusal. Read from PgBouncer's source at every release from 1.22.0 to 1.26.1; each
 * text names the releases that send it and where it is in 1.26.1.
 */
const PGBOUNCER_REFUSALS: readonly string[] = [
	// 1.22.0 and later, janitor.c:344: a query waited query_wait_timeout for a server.
	"query_wait_timeout",
	// 1.22.0 and later, janitor.c:369: a login waited client_login_timeout for a server that is down.
	"client_login_timeout (server down)",
	// Client limits: max_client_conn since 1.22.0 (client.c:1088), the per-database and per-user
	// limits since 1.24.0 (client.c:478, :514).
	"no more connections allowed (max_client_conn)",
	"client connections exceeded (max_db_client_connections)",
	"client connections exceeded (max_user_client_connections)",
	// 1.22.0 and later, server.c:812: the server connection ended mid-query.
	"server conn crashed?",
	// 1.23.0 and later, janitor.c:340 and objects.c:811: a client waiting for a server while PgBouncer
	// shuts down after its servers (SIGINT, SHUTDOWN WAIT_FOR_SERVERS).
	"server shutting down",
	// 1.25.0 and later, objects.c:2061: a login while PgBouncer shuts down.
	"pooler is shutting down",
];
/**
 * The start of the error a client gets while PgBouncer's logins to the server have been failing
 * (server_login_retry, objects.c:888 in 1.26.1). 1.22.0 to 1.23.1 send "server login has been failing,
 * try again later (server_login_retry)"; 1.24.0 and later "server login has been failing, cached error:
 * <the last failed server connection's reason> (server_login_retry)". Outside a replication pool, a
 * login the server rejects leaves the server's own error text as that reason (server.c:193-194 in
 * 1.26.1), a wrong password's among them, so a write that meets this text reads as a store that is
 * down, as with the 1.22.0 text. The clients waiting when the server rejects the login get the server's
 * own SQLSTATE first (kill_pool_logins, server.c:74-117): 28P01 for a wrong password, which is no
 * refusal, so a close that meets it is not held.
 */
const PGBOUNCER_LOGIN_RETRY = "server login has been failing";

/** Whether PgBouncer's 08P01 text `message` is one of {@link PGBOUNCER_REFUSALS} or a login retry. */
function isPgBouncerRefusal(message: string): boolean {
	return message.startsWith(PGBOUNCER_LOGIN_RETRY) || PGBOUNCER_REFUSALS.includes(message);
}

/** A write conflict, a held publish lock and a lost lease are faults in who writes, never the store refusing. */
export function isWriterFault(error: unknown): boolean {
	return (
		error instanceof SessionWriteConflictError ||
		error instanceof SessionLockError ||
		error instanceof SessionLeaseLostError
	);
}

/**
 * Whether `error` is the session store refusing a write, as opposed to a fault in the write itself or
 * in who writes. A session keeps its entries in memory through a refusal and writes them once the store
 * accepts writes again (see {@link isSessionStoreOutage} for which refusals other sessions' writes end).
 * A write conflict, a held publish lock, a lost lease, a database permission or schema error, a missing
 * path, and every other error are not refusals. An error that wraps others counts by what it wraps: a failed
 * repair (an `AggregateError`, such as `SessionPersistenceIndeterminateError`) is a refusal when the
 * store refused one of the writes it met and none of them was a writer's fault, and an uncoded error is
 * a refusal when its `cause` is (the SQL store's refused fence read).
 */
export function isSessionStoreWriteRefusal(error: unknown): boolean {
	return refusalOf(error, 0) !== undefined;
}

/** The codes Bun's SQL clients give their own errors and the servers' answers, and SQLite's result codes. */
const SQL_STORE_CODE_RE = /^(?:ERR_POSTGRES_|ERR_MYSQL_|ERR_SQLITE_|SQLITE_)/;

/**
 * Whether `error`, or an error it wraps (an `AggregateError`'s errors, a `cause`; four levels at most), is an error of
 * a SQL session store's database or of its client: a server's answer, a connection refused, ended or closed. A file
 * system's error (`ENOTDIR`, `ENOENT`, `EACCES`, ...) is not one, nor a fault in who writes ({@link isWriterFault}),
 * nor an `AggregateError` that holds one.
 */
export function isSqlStoreError(error: unknown): boolean {
	return sqlStoreErrorIn(error, 0);
}

function sqlStoreErrorIn(error: unknown, depth: number): boolean {
	if (!(error instanceof Error) || depth > 4 || isWriterFault(error)) return false;
	if (error instanceof AggregateError) {
		const errors = classifiedMembers(error);
		if (errors.some(isWriterFault)) return false;
		return errors.some(inner => sqlStoreErrorIn(inner, depth + 1));
	}
	const { code } = error as { code?: unknown };
	if (typeof code === "string" && SQL_STORE_CODE_RE.test(code)) return true;
	return sqlStoreErrorIn(error.cause, depth + 1);
}

/** Five digits or upper-case letters: the SQL standard's SQLSTATE, which PostgreSQL and MySQL both send. */
export const SQLSTATE_RE = /^[0-9A-Z]{5}$/;

/**
 * The shape of a driver's error code (`ERR_POSTGRES_CONNECTION_REFUSED`, `ERR_MYSQL_SERVER_ERROR`,
 * `SQLITE_BUSY`): an upper-case identifier, nothing a sentence or a URL can pass as.
 */
export const DRIVER_CODE_RE = /^[A-Z][0-9A-Z_]{0,63}$/;

/**
 * A database client's error as this repository hands it on: its code and its SQLSTATE fields, each only when it
 * has the shape of one, and a message made of those alone; the client's own error is kept as `driverError`,
 * which is NOT enumerable.
 *
 * A driver's, a pooler's or a wrapped client's text can quote the connection string it tried, password and
 * all, and every printer of an error prints its cause chain: `Bun.inspect` (and so `console.error` and
 * `fatal`) and the logger's serialiser print each error's message, stack, enumerable fields and cause. None of
 * them prints a field that is not enumerable. So an error with this one in its chain prints the codes and
 * none of the client's words, while code that asks for the client's error by name still gets it whole.
 *
 * `code`, `errno` (PostgreSQL's SQLSTATE, or MySQL's and SQLite's error number), `sqlState` (MySQL's
 * SQLSTATE) and `severity` (PostgreSQL's `FATAL`, `ERROR`, ...) keep the names the clients give them, and
 * the client's error's `cause` is kept, held the same way, so every classifier that reads those fields or
 * walks the chain reads them here unchanged. A classifier that must read the client's text uses
 * {@link driverText}.
 */
export class SqlDriverError extends Error {
	declare readonly code?: string;
	declare readonly errno?: string | number;
	declare readonly sqlState?: string;
	declare readonly severity?: string;
	/** The client's error as it was thrown; not enumerable, so no printer of this error prints it. */
	declare readonly driverError: unknown;

	/**
	 * `ours` is an error this repository threw that the client hands back as the cause of its own (Bun's
	 * transaction rejects with its rollback's error, whose cause is the callback's): it stays as it is.
	 *
	 * A client's error that cannot be read safely (see {@link readClientError}) is held under a fixed message,
	 * with no code field and no cause.
	 */
	constructor(driverError: unknown, ours?: unknown, depth = 0) {
		const { message, cause, fields } = readClientError<HeldParts>(
			driverError,
			() => {
				const { cause, ...fields } = driverCodes(driverError);
				const labels = driverLabels(fields);
				return {
					message: labels ? `SQL client error ${labels}` : "SQL client error with no code",
					cause: heldCause(cause, ours, depth),
					fields,
				};
			},
			() => ({ message: UNREADABLE_CLIENT_ERROR, cause: undefined, fields: {} }),
		);
		super(message, cause === undefined ? undefined : { cause });
		this.name = "SqlDriverError";
		Object.assign(this, fields);
		Object.defineProperty(this, "driverError", { value: driverError, enumerable: false });
		reflectApply(weakSetAdd, heldClientErrors, [this]);
	}

	/**
	 * `error` held: itself when it is held already ({@link isHeldClientError}: this module made it, whatever its
	 * prototype says); for an `AggregateError`, an `AggregateError` with the client's own code fields and its `cause`
	 * held as a {@link SqlDriverError} holds them, its errors held one by one, and the client's as its `driverError`;
	 * else a {@link SqlDriverError} that holds it.
	 *
	 * A classifier reads an `AggregateError`'s own fields (a deadlock's `errno` and `sqlState`), or its errors and
	 * not its own fields or cause (a refusal), as it reads a bare one; so each held one classifies as the bare one
	 * does. The shape and the codes are kept at every depth a classifier reads (four), and an aggregate there keeps
	 * its errors, held one level deeper as plain {@link SqlDriverError}s with no cause, where no classifier reads
	 * them; past that only the cause chain is cut. A client's aggregate's errors are read by index into an array of
	 * this module's own ({@link clientMembers}), so no `map` the client's array brings runs.
	 */
	static of(error: unknown, ours?: unknown, depth = 0): Error & SqlDriverCodes {
		return readClientError<Error & SqlDriverCodes>(
			error,
			() => {
				if (isHeldClientError(error)) return error;
				if (!(error instanceof AggregateError) || depth > 4) return new SqlDriverError(error, ours, depth);
				const inner = clientMembers(error);
				const { cause, ...fields } = driverCodes(error);
				const labels = driverLabels(fields);
				const count = `${inner.length} error${inner.length === 1 ? "" : "s"}`;
				const held = heldCause(cause, ours, depth);
				const members: unknown[] = [];
				for (let index = 0; index < inner.length; index++) {
					const each = inner[index];
					members[index] = each === ours ? each : SqlDriverError.of(each, ours, depth + 1);
				}
				const aggregate = new AggregateError(
					members,
					labels ? `SQL client error ${labels} (${count})` : `SQL client errors (${inner.length})`,
					held === undefined ? undefined : { cause: held },
				);
				Object.assign(aggregate, fields);
				Object.defineProperty(aggregate, "driverError", { value: error, enumerable: false });
				reflectApply(weakSetAdd, heldClientErrors, [aggregate]);
				return aggregate;
			},
			() => new SqlDriverError(error),
		);
	}
}

/**
 * The message of a held client error that could not be read safely (see {@link readClientError}): fixed, so it
 * holds none of the client's text and names none of its fields.
 */
const UNREADABLE_CLIENT_ERROR = "SQL client error that could not be read";

/** The client errors a read of which threw (see {@link readClientError}): nothing more is read of them. */
const unreadableClientErrors = new WeakSet<object>();

/** What a {@link SqlDriverError} keeps of a client's error: its message, its cause held, its code fields. */
interface HeldParts {
	message: string;
	cause: unknown;
	fields: SqlDriverCodes;
}

/**
 * `read()`, the one guard that every read a held error makes of a client's error goes through: its class
 * (`instanceof` runs a proxy's `getPrototypeOf`), its code fields and cause, an aggregate's errors. A client's
 * error is whatever it throws or rejects with, so each of those reads can run the client's code, and what that
 * code throws can carry the client's text. When a read throws, or one threw before for `error`, this returns
 * `unread()` instead: what was thrown is dropped, shown and kept nowhere, and nothing more of `error` is read.
 * Each read goes through the engine's own functions, taken when this module loaded ({@link reflectGet}).
 */
function readClientError<T>(error: unknown, read: () => T, unread: () => T): T {
	const object = (typeof error === "object" && error !== null) || typeof error === "function" ? error : undefined;
	if (object !== undefined && reflectApply(weakSetHas, unreadableClientErrors, [object])) return unread();
	try {
		return read();
	} catch {
		if (object !== undefined) reflectApply(weakSetAdd, unreadableClientErrors, [object]);
		return unread();
	}
}

/**
 * A held error's `cause`, of the client's error at `depth`: `ours` as it is, any other held one level deeper. Held
 * as deep as a classifier reads a chain (four), and no deeper: a cause past that is dropped, not kept raw.
 */
function heldCause(cause: unknown, ours: unknown, depth: number): unknown {
	if (cause === undefined || depth >= 4) return undefined;
	return cause === ours ? cause : SqlDriverError.of(cause, ours, depth + 1);
}

/** The code fields a held client error keeps (see {@link SqlDriverError}). */
export interface SqlDriverCodes {
	readonly code?: string;
	readonly errno?: string | number;
	readonly sqlState?: string;
	readonly severity?: string;
}

/**
 * The engine's own functions every read of a client's value in this module goes through, taken when the module
 * loads, before any client's code runs: that code (a getter, a proxy's trap, a wrapper's module) can replace the
 * global `Reflect.get`, `Array.isArray` or `WeakSet.prototype.has` later, never these.
 */
const reflectGet = Reflect.get;
const reflectApply = Reflect.apply;
const isArray = Array.isArray;
const weakSetHas = WeakSet.prototype.has;
const weakSetAdd = WeakSet.prototype.add;

/**
 * The errors this module made to hold a client's: each {@link SqlDriverError} its constructor made, and each
 * `AggregateError` {@link SqlDriverError.of} made. Only those two add to it, so it answers whether the store holds
 * an error already, where a prototype cannot: a client's error can take `SqlDriverError.prototype` (or a proxy
 * can answer it) without this module's constructor ever reading it.
 */
const heldClientErrors = new WeakSet<object>();

/**
 * Whether `value` is a client error this module holds (see {@link heldClientErrors}): a {@link SqlDriverError} its
 * constructor made, or an `AggregateError` {@link SqlDriverError.of} made. Its prototype is never asked, so nothing
 * of `value` is read and no code of a client's runs.
 */
export function isHeldClientError(value: unknown): value is Error & SqlDriverCodes {
	return (
		((typeof value === "object" && value !== null) || typeof value === "function") &&
		reflectApply(weakSetHas, heldClientErrors, [value])
	);
}

/**
 * The items of a client's `array`, read into an array of this module's own: its `length`, then each index below it,
 * each read once through {@link reflectGet}. No function found on `array` is called: not its `map`, `some` or
 * iterator, which it can bring as members of its own or of a prototype of the client's. A `length` that is not a
 * whole number from 0 to 2^32 - 1 (the most items an array holds) is 0. A getter there, or a proxy's trap, is a
 * read, and runs: so a caller reads `array` inside a guard, and this throws what a read throws.
 */
export function readClientArray(array: object): unknown[] {
	const length: unknown = reflectGet(array, "length");
	const count = typeof length === "number" && length >= 0 && length <= 0xffff_ffff && length % 1 === 0 ? length : 0;
	const items: unknown[] = [];
	for (let index = 0; index < count; index++) items[index] = reflectGet(array, index);
	return items;
}

/**
 * The members of a client's `AggregateError`, copied by {@link readClientArray}: none when reading its `errors`
 * throws or they are not an array (`Array.isArray`, which sees through a proxy). Throws what a read of their `length`
 * or of a member throws, so {@link SqlDriverError.of} holds such an aggregate under the fixed message.
 */
function clientMembers(aggregate: object): unknown[] {
	let errors: unknown;
	try {
		errors = reflectGet(aggregate, "errors");
		if (!isArray(errors)) return [];
	} catch {
		return [];
	}
	return readClientArray(errors);
}

/**
 * An `AggregateError`'s members as a classifier reads them: copied as {@link clientMembers} copies them, so no `some`
 * or `map` that its array brings runs; none when a read of them throws, which a classifier answers no to.
 */
function classifiedMembers(error: AggregateError): unknown[] {
	try {
		return clientMembers(error);
	} catch {
		return [];
	}
}

/**
 * The code fields of a client's error that have the shape of one: a `code` that reads as an identifier or a
 * SQLSTATE, an `errno` that is a number or a SQLSTATE, a `sqlState` that is a SQLSTATE, a `severity` of
 * upper-case letters alone; and its `cause`, if it has one. Only an `Error` is read, as every classifier here
 * reads only an `Error`, so a value a client rejects with classifies held as it did bare; each field is read
 * once, and a field that throws on reading is one it does not have.
 */
function driverCodes(error: unknown): SqlDriverCodes & { cause?: unknown } {
	if (!(error instanceof Error)) return {};
	const field = (name: string): unknown => {
		try {
			return reflectGet(error, name);
		} catch {
			return undefined;
		}
	};
	const code = field("code");
	const errno = field("errno");
	const sqlState = field("sqlState");
	const severity = field("severity");
	const cause = field("cause");
	return {
		...(typeof code === "string" && (DRIVER_CODE_RE.test(code) || SQLSTATE_RE.test(code)) ? { code } : {}),
		...(typeof errno === "number" || (typeof errno === "string" && SQLSTATE_RE.test(errno)) ? { errno } : {}),
		...(typeof sqlState === "string" && SQLSTATE_RE.test(sqlState) ? { sqlState } : {}),
		...(typeof severity === "string" && /^[A-Z]{1,16}$/.test(severity) ? { severity } : {}),
		...(cause !== undefined && cause !== null ? { cause } : {}),
	};
}

/**
 * The labels a held client error is named by, in a message or a refusal, in this order: the driver's `code`, the
 * SQLSTATE (PostgreSQL's string `errno`, else MySQL's `sqlState`), then MySQL's error number (a numeric
 * `errno`), which tells apart refusals MySQL sends under one SQLSTATE: under 42000, 1049 is an unknown database,
 * 1044 a login with no right on the database, 1142 a table privilege it lacks. Each only when it has the shape
 * of one: a code an identifier or a SQLSTATE, a SQLSTATE five upper-case letters or digits, an error number a
 * non-negative integer (not a system call's negative errno). SQLite's numeric `errno` is the result code its
 * `code` (`SQLITE_...`) already names, so it is not repeated.
 */
export function driverLabels({ code, errno, sqlState }: SqlDriverCodes): string {
	const coded = code !== undefined && (DRIVER_CODE_RE.test(code) || SQLSTATE_RE.test(code)) ? code : undefined;
	const sqlstate = typeof errno === "string" ? errno : sqlState;
	const number =
		typeof errno === "number" && Number.isSafeInteger(errno) && errno >= 0 && !coded?.startsWith("SQLITE_")
			? String(errno)
			: undefined;
	return [coded, sqlstate !== undefined && SQLSTATE_RE.test(sqlstate) ? sqlstate : undefined, number]
		.filter(label => label !== undefined)
		.join(" ");
}

/**
 * The text of a database client's error, for the few classifiers that must read it (PgBouncer's refusals
 * share one SQLSTATE and differ only in it): the held error's own message for a held error, else `error`'s;
 * "" for a message that cannot be read. For a classifier only, never for a message or a log.
 */
export function driverText(error: Error): string {
	const held = isHeldClientError(error) ? reflectGet(error, "driverError") : error;
	try {
		const message: unknown = typeof held === "object" && held !== null ? reflectGet(held, "message") : held;
		return typeof message === "string" ? message : "";
	} catch {
		return "";
	}
}

/**
 * Whether `error` is a refusal that ends when the store comes back (a full disk, a store that is down,
 * busy or read-only for now), so a later write that lands on the same store is the time to try again.
 * A permission refusal (`EACCES`, `EPERM`, `EROFS`, `SQLITE_READONLY`) is a refusal but not an outage.
 */
export function isSessionStoreOutage(error: unknown): boolean {
	return refusalOf(error, 0) === "outage";
}

/** The kind of refusal `error` is, `depth` wrappers in; deeper than four is none. */
function refusalOf(error: unknown, depth: number): StoreRefusal | undefined {
	if (!(error instanceof Error) || depth > 4 || isWriterFault(error)) return undefined;
	if (error instanceof AggregateError) {
		const errors = classifiedMembers(error);
		if (errors.some(isWriterFault)) return undefined;
		const kinds = errors.map(inner => refusalOf(inner, depth + 1));
		return kinds.includes("outage") ? "outage" : kinds.includes("permission") ? "permission" : undefined;
	}
	const { code } = error as { code?: unknown };
	if (typeof code !== "string") return refusalOf(error.cause, depth + 1);
	if (Object.hasOwn(STORE_REFUSED_CODES, code)) return STORE_REFUSED_CODES[code];
	return code === "ERR_POSTGRES_SERVER_ERROR" && pgSqlStateRefusal(error) ? "outage" : undefined;
}

/** Whether a PostgreSQL server error, as Bun's client gives it, is a refusal (its SQLSTATE is `errno`). */
function pgSqlStateRefusal(error: Error): boolean {
	const { errno } = error as { errno?: unknown };
	if (typeof errno !== "string") return false;
	if (errno === "08P01") return isPgBouncerRefusal(driverText(error));
	return Object.hasOwn(STORE_REFUSED_SQLSTATES, errno);
}

/**
 * Whether `error`, or an error it wraps as {@link refusalOf} reads them (an `AggregateError`'s errors, a `cause`),
 * is PostgreSQL's SQLSTATE 25P03: the server ended a transaction this process left idle past
 * `idle_in_transaction_session_timeout`. Nothing of that transaction committed, and the stall was this process's
 * own, not the store refusing writes, so the write can be sent again at once.
 */
export function isIdleTransactionTimeout(error: unknown): boolean {
	return idleTimeoutIn(error, 0);
}

/** Whether `error` is SQLSTATE 25P03, `depth` wrappers in; deeper than four is not. */
function idleTimeoutIn(error: unknown, depth: number): boolean {
	if (!(error instanceof Error) || depth > 4) return false;
	if (error instanceof AggregateError) {
		const errors = classifiedMembers(error);
		return errors.some(inner => idleTimeoutIn(inner, depth + 1));
	}
	if ("errno" in error && error.errno === "25P03") return true;
	return idleTimeoutIn(error.cause, depth + 1);
}

/**
 * A claim of session `sessionId` the session store could not take: its database refused the claim (a missing
 * privilege, a constraint) or did not answer it (a connection the server ended) on its last try (see
 * {@link SessionAcquireOptions.waitMs}). Nothing was written to the session. The message names the session and
 * the client's error codes ({@link driverLabels}), never the client's words; the error is the `cause`, held as
 * every client error is. `leaseExpiresInMs` is set when the claim's outcome stayed unknown and the delete of the
 * lease row it may have written failed too: that row then ages out by the lease clock within that long, and until
 * then another process finds the session held. The CLI prints the message alone, as one `Error:` line.
 */
export class SessionClaimRefusedError extends Error {
	readonly sessionId: string;
	/** The client's error codes, or `""` when the error carries none. */
	readonly codes: string;
	readonly leaseExpiresInMs: number | undefined;

	constructor(sessionId: string, cause: unknown, leaseExpiresInMs?: number) {
		const codes = driverLabels(SqlDriverError.of(cause));
		const left =
			leaseExpiresInMs === undefined
				? ""
				: ", and the lease row it may have written could not be deleted: it expires by the lease clock within " +
					`${Math.ceil(leaseExpiresInMs / 1000)} s`;
		super(
			`Session ${sessionId} could not be claimed: the session database failed the claim (${codes || "no error code"})${left}. ` +
				`Nothing was written to the session; try again${leaseExpiresInMs === undefined ? "" : " once that row has expired"}.`,
			{ cause },
		);
		this.name = "SessionClaimRefusedError";
		this.sessionId = sessionId;
		this.codes = codes;
		this.leaseExpiresInMs = leaseExpiresInMs;
	}
}

/** The process that holds a session's claim, as a waiting claimant is told. */
export interface SessionClaimHolder {
	host: string;
	pid: number;
}

/** A session file's stem, `<time stamp>_<id>`, its stamp as `fileSafeTimestamp` writes it, with any extension. */
const SESSION_STEM_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_([^./\\]+)(\.[^/\\]*)?$/;

/**
 * The session whose lease `file` is written under: the outermost path part
 * that is a session file's stem (`<time stamp>_<id>`, with or without an
 * extension). So a session's own file, every file under its artifacts
 * directory (its subagents' transcripts, its draft and its markers among
 * them) and any `<stem>.<ext>` beside it belong to that session's lease, as
 * PR 3's derived lease takes them. `undefined` for any other path. Session
 * ids hold no dot, so the id ends at the first one.
 */
export function sessionLeaseId(file: string): string | undefined {
	return sessionLeaseRoot(file)?.id;
}

/**
 * {@link sessionLeaseId}'s session, with its stem: the path of its
 * `<stem>.jsonl` less the extension. `file` is that session's own file, or
 * lies under the session's artifacts directory `<stem>/`.
 */
export function sessionLeaseRoot(file: string): { id: string; stem: string } | undefined {
	const parts = path.resolve(file).split(path.sep);
	for (const [index, part] of parts.entries()) {
		const match = SESSION_STEM_RE.exec(part);
		if (!match?.[1]) continue;
		const name = part.slice(0, part.length - (match[2]?.length ?? 0));
		return { id: match[1], stem: [...parts.slice(0, index), name].join(path.sep) };
	}
	return undefined;
}

/** How a caller holds a session's ownership claim; see {@link SessionStorage.claimSession}. */
export interface SessionClaimOptions {
	/**
	 * The caller appends to the journal for as long as it holds the claim, so
	 * it is the journal's one writer: a second writer in this process is
	 * refused rather than admitted beside the first.
	 */
	writer?: boolean;
	/**
	 * Take a writer slot beside the writer that already holds this journal,
	 * for a manager taking the journal over from it rather than opening the
	 * session a second time ({@link SessionManager.cloneCurrentSession}).
	 * Honoured only when the current writer appends to the same file: a second
	 * writer on another path under one session id is the copy this refuses.
	 * Each holder releases its own slot, so the journal reads live until the
	 * last of them lets go.
	 */
	handover?: boolean;
	/** Called when the claim is found not held, or, once held, lost to another holder. */
	onLost?: () => void;
}

/** Options of {@link SessionStorage.acquireSessionClaim}: a claim's, and how long to wait for another holder. */
export interface SessionAcquireOptions extends SessionClaimOptions {
	/**
	 * While another process holds the claim, wait up to this long for its
	 * lease to go or expire, then claim; while the claim fails with an outage
	 * ({@link isSessionStoreOutage}: a connection the server ended, a database
	 * that is down), claim again a second apart up to this long. Without it a
	 * held claim refuses at once, and a claim that meets an outage is tried
	 * once more, a second later: no wait means no wait for another holder,
	 * not no second try. A failure of any other kind (a missing privilege, a
	 * constraint), and an outage on the last try, rejects with
	 * {@link SessionClaimRefusedError}. A SQLite claim of a lock another
	 * process holds, an OS lock that names no lease, neither waits nor
	 * refuses at once: either way it keeps trying the lock for a moment, and
	 * never tries it again past this (see `SQLITE_CLAIM_RELEASE_WINDOW_MS` in
	 * sql-session-storage.ts).
	 */
	waitMs?: number;
	/** Called once, when the claim must wait, with the process that holds it. */
	onWait?: (holder: SessionClaimHolder) => void;
}

/** Expected stored bytes and, on indexed stores, the title metadata stored separately from them. */
export interface SessionBodyFingerprint {
	digest: string;
	title: SessionTitleUpdate | undefined;
}

/** A carried ancestor that must still hold the body this pass published. */
export interface SessionAncestorCondition {
	path: string;
	size: number;
	fingerprint: SessionBodyFingerprint;
}

/** Digest used for atomic body comparison, including by Redis's native `sha1hex`. */
export function sessionBodyDigest(body: string | Uint8Array): string {
	return Bun.CryptoHasher.hash("sha1", body, "hex");
}

/**
 * Optional guards applied by {@link SessionStorage.writeTextAtomic}. The
 * backend MUST check `expectedSize` and call `commitGuard()` synchronously
 * immediately before it makes the staged content visible at `path`. Failed
 * preconditions leave the target untouched. Backends MUST NOT yield between
 * the checks and publishing the write.
 */
export interface WriteTextAtomicOptions extends SessionStorageWriteOptions {
	commitGuard?: () => boolean;
	/** Compare the existing body under the publish fence, together with a numeric `expectedSize`. */
	expectedBody?: SessionBodyFingerprint;
	/** Compare these ancestors under the same publish fence as the destination. */
	expectedAncestors?: readonly SessionAncestorCondition[];
}

/**
 * What a scoped {@link SessionStorage.refresh} or {@link SessionStorage.load}
 * reads: each directory of `dirs` with everything under it, at any depth,
 * each path of `paths`, whether or not the store holds it, and each key
 * prefix of `prefixes` (`<dir>/__advisor`, say): every path that starts with
 * it, by one read of the same key range a directory reads, so the files of
 * a directory that share a name prefix load without the rest of it. A
 * directory reads the keys that start with its resolved path and a
 * separator, and, when it is spelled otherwise (a relative session's
 * artifacts directory, `./x`, `nested/../x`), the keys that start with it as
 * spelled and a separator, where a session at that spelling writes its
 * children; it answers for those alone. Another key spelled another way
 * loads by its own key or by a prefix spelled as it is
 * ({@link artifactsKeyPrefix} for a session's tree).
 */
export interface SessionStorageScope {
	readonly dirs?: readonly string[];
	readonly paths?: readonly string[];
	readonly prefixes?: readonly string[];
}

function directoryStamp(dir: string): fs.BigIntStats | null | undefined {
	try {
		const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
		return stat === undefined ? null : stat.isDirectory() ? stat : undefined;
	} catch {
		return undefined;
	}
}

/** Stamps taken before listing each directory, including an absent artifact root. */
class FileTranscriptDirectorySnapshot implements TranscriptDirectorySnapshot {
	readonly #stamps = new Map<string, fs.BigIntStats | null>();
	#valid = true;

	observe(dir: string): void {
		if (!this.#valid) return;
		const stamp = directoryStamp(dir);
		if (stamp === undefined) this.invalidate();
		else this.#stamps.set(dir, stamp);
	}

	invalidate(): void {
		this.#valid = false;
		this.#stamps.clear();
	}

	isCurrent(): boolean {
		if (!this.#valid || this.#stamps.size === 0) return false;
		for (const [dir, before] of this.#stamps) {
			const now = directoryStamp(dir);
			if (before === null && now === null) continue;
			if (
				!before ||
				!now ||
				before.dev !== now.dev ||
				before.ino !== now.ino ||
				before.mtimeNs !== now.mtimeNs ||
				before.ctimeNs !== now.ctimeNs
			)
				return false;
		}
		return true;
	}
}
/** Stored directory observations for a transcript walk; unsupported stores omit this capability. */
export interface TranscriptDirectorySnapshot {
	observe(dir: string): void;
	invalidate(): void;
	isCurrent(): boolean;
}

/**
 * What a synchronous presence check of a key found: `"present"` the store holds it, `"absent"`
 * the store's own answer that it is empty, `"unknown"` a look that could not be made (no
 * permission on the path, an I/O fault, a backend that cannot answer now). The third state is
 * what {@link SessionStorage.presenceSync} keeps that {@link SessionStorage.existsSync}, a
 * boolean, cannot.
 */
export type SessionStoragePresence = "present" | "absent" | "unknown";

/** A store operation long enough to be worth saying while it waits: see {@link SessionStorage.saysOwnWaits}. */
export type SessionStoreWait = "drain" | "drainSessions";

/** Which {@link SessionStoreWait}s a store says itself; an operation it leaves out is said by its caller. */
export type SessionStoreWaitsSaid = Partial<Record<SessionStoreWait, true>>;

export interface SessionStorage {
	/** A worker may use its own file-storage default for these same transcripts; omitted means keep runs inline. */
	readonly crossesWorkerBoundary?: boolean;
	/** Whether atomic writes can compare the destination body and the bodies of its ancestors. */
	readonly comparesSessionBody?: boolean;
	/**
	 * Where the blobs a session references and cannot draw again are kept
	 * beside the local blob store, so a session resumed on another machine
	 * gets them back; unset when the storage keeps none (file storage).
	 */
	readonly blobTier?: SessionBlobTier;
	/**
	 * `true` when synchronous writes ({@link writeTextSync} and a writer's
	 * {@link SessionStorageWriter.appendSync}) have reached the backing store by
	 * the time they return. File and memory backends apply them in-body and
	 * leave this unset. Indexed backends only update the local index and queue
	 * the remote publish, so a caller that tracks a durable byte size (such as
	 * `SessionManager`) must wait for {@link drain} to confirm before it
	 * advances that size.
	 */
	readonly defersSyncPublish?: boolean;
	/**
	 * Resolve once every write this storage queued for `path` has been confirmed
	 * by, or rejected by, the backing store. In-body backends never queue, so
	 * they omit this; {@link defersSyncPublish} marks the backends that provide
	 * it.
	 */
	confirmWrites?(path: string): Promise<void>;
	ensureDirSync(dir: string): void;
	/**
	 * {@link ensureDirSync} for a caller that can await, such as a session move: a store whose directories are on a
	 * disk creates them on the thread pool. Optional: a store without it creates them synchronously.
	 */
	ensureDir?(dir: string): Promise<void>;
	existsSync(path: string): boolean;
	/**
	 * What the store holds at `path`, keeping a look that found nothing apart from one that could
	 * not be made: `"absent"` is the store's own answer that the key is empty, and `"unknown"` is
	 * a look that failed (no permission on the path, an I/O fault, a backend that cannot answer
	 * now). {@link existsSync} collapses the two into `false` — `fs.existsSync` answers `false`
	 * for an `EACCES` on the path exactly as for a file that is not there — so a caller that
	 * reports what a store holds, where "nothing there" and "could not look" send a reader to
	 * different conclusions, asks this instead. Never throws.
	 */
	presenceSync(path: string): SessionStoragePresence;
	/**
	 * Whether the backing store has confirmed `path` exists. {@link existsSync}
	 * on a deferring backend also reports queued, unconfirmed writes; a check
	 * that must not outlive an aborted publish (an exit-time resume hint) uses
	 * this instead. In-body backends omit it: their {@link existsSync} already
	 * reports confirmed state. A {@link defersSyncPublish} backend that omits
	 * it is treated as never confirmed.
	 */
	existsConfirmedSync?(path: string): boolean;
	writeTextSync(path: string, content: string, options?: SessionStorageWriteOptions): void;
	/**
	 * Streaming {@link writeTextSync}: publishes the concatenation of `lines`
	 * with the same staging, size check, and conflict semantics without
	 * materializing it as one string. Optional; callers on backends without
	 * it join the lines and call {@link writeTextSync}.
	 */
	writeLinesSync?(path: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void;
	/**
	 * Update the current session title through the storage backend.
	 *
	 * File-like backends rewrite the fixed-width JSONL title slot; indexed
	 * backends can store the semantic title fields and synthesize the slot when
	 * reading. With `options.expectedSize`, the write is checked against the
	 * journal's size as one step with it ({@link SessionTitleWriteOptions}).
	 */
	updateSessionTitle(path: string, update: SessionTitleUpdate, options?: SessionTitleWriteOptions): Promise<void>;
	statSync(path: string): SessionStorageStat;
	/**
	 * The stored byte length from a fresh backend read, before any display title overlay.
	 * Indexed backends provide this so a writer compares its loaded size with the stored size, not the display size
	 * {@link readTextFrom} reports.
	 */
	readStoredSize?(path: string): Promise<number>;
	/**
	 * Paths of the files directly inside `dir` (or, for a two-segment pattern
	 * such as `"*\/*.jsonl"`, one directory below it) whose names match
	 * `pattern`. A missing `dir` lists as empty; any other fault (EACCES, EIO,
	 * EMFILE) throws, so a failed scan is never mistaken for an empty one.
	 */
	listFilesSync(dir: string, pattern: string): string[];
	/**
	 * Names of the directories holding session files directly inside `dir` —
	 * the directory half of {@link listFilesSync}. A recursive transcript walk
	 * (a session's subagent tree) needs both, and only the backend knows how
	 * its keys nest: file backends read the directory, key-indexed backends
	 * derive the names from the keys below `dir`. A missing `dir` lists as
	 * empty; any other fault throws, as in {@link listFilesSync}.
	 */
	listDirsSync(dir: string, snapshot?: TranscriptDirectorySnapshot): string[];
	/**
	 * True when the store knows, without listing `dir`, that {@link listFilesSync}
	 * and {@link listDirsSync} of it would name nothing and throw nothing: `dir`
	 * is loaded and its index holds no key either listing would name. False
	 * when they would name something, or the store cannot tell. A walk handed
	 * many directories (every registered agent's artifacts directory, most of
	 * which never got a child) skips those it says so of. File storage has no
	 * such index: a probe of the file system would answer at another moment
	 * than the listings, and without their faults, so it lists every directory.
	 */
	listsNothingSync?(dir: string): boolean;
	/** File-directory evidence, when this storage can detect changes made by another process. */
	trackTranscriptDirectories?(): TranscriptDirectorySnapshot | undefined;
	/** Capture loaded transcript rows; after refresh, compare size and time only for unregistered paths. */
	trackTranscriptIndex?(dir: string): ((registeredPaths: ReadonlySet<string>) => boolean) | undefined;
	/**
	 * Bring the synchronous view ({@link existsSync}, {@link statSync}, the
	 * listings) up to date with writes other processes made to a shared
	 * backend since this storage loaded it. Without `scope` it reads every
	 * path the store holds (the callers that need every session: the
	 * all-projects picker, {@link listAllSync}'s callers, gc); with one, only
	 * the paths `scope` names, which the view then holds as loaded. Listing and
	 * lookup entry points call it before they read that view. File and memory
	 * backends read the live state already and omit it.
	 */
	refresh?(scope?: SessionStorageScope): Promise<void>;
	/**
	 * {@link refresh} of only what `scope` names that the synchronous view has
	 * not loaded yet: a caller that needs a path or directory loaded, and not
	 * read again, before a synchronous call on it. File and memory backends
	 * omit it.
	 */
	load?(scope: SessionStorageScope): Promise<void>;
	/**
	 * Whether the synchronous calls ({@link existsSync}, {@link statSync}, the
	 * listings, the synchronous writes) answer for `path`: on a key-indexed
	 * store, whether it loaded `path`, a key prefix of it, a directory whose key range starts it, or every path. A
	 * caller about to make such a call where it cannot wait (a synchronous
	 * write) asks this first and {@link load}s what is missing before it calls.
	 * File and memory backends omit it: they answer for every path.
	 */
	isLoaded?(path: string): boolean;
	/**
	 * Take one hold on what a {@link load} or {@link refresh} of `path` by its key gave: a session that opens
	 * `path` holds it until it closes, and gives it back with {@link releasePath}. Key-indexed backends implement
	 * it; file and memory backends, which keep no view, omit it.
	 */
	holdPath?(path: string): void;
	/**
	 * Give back one hold {@link holdPath} took. Once no session holds `path`, no directory load, key prefix load or
	 * whole load covers it, no writer is open on it, no write of it is queued or in flight, and no claim of this
	 * storage holds it, the storage keeps nothing of it: the synchronous calls stop answering for it (a later one
	 * throws `SessionIndexScopeError` until `path` is loaded again). Wider loaded scopes retain their covered
	 * metadata for complete listings. Key-indexed backends implement it; file and memory backends omit it.
	 */
	releasePath?(path: string): void;
	/**
	 * The keys directly inside the directory of `prefix` whose names start
	 * with its last segment: the files a {@link load} of `prefixes: [prefix]`
	 * read, visiting only the entries of that directory. `prefix` must be
	 * loaded, by itself, with its directory or one above it, or whole; else
	 * it throws `SessionIndexScopeError`. Only key-indexed backends implement
	 * it; a caller without it lists the directory.
	 */
	listPrefixSync?(prefix: string): string[];
	/**
	 * Every key under `prefix` ({@link artifactsKeyPrefix} of a session's artifacts directory), at any depth and
	 * exactly as spelled, whose name matches `pattern` (one segment, such as `"*.jsonl"` or `"*"`): one session's
	 * stored tree, without the keys of another spelling of its directory. `prefix` must be loaded, by a {@link load}
	 * of `prefixes: [prefix]`, a directory whose key range starts it, or whole; else it throws
	 * `SessionIndexScopeError`. Key-indexed and memory backends implement it; file backends, where every spelling of
	 * a directory is one directory, omit it, and a tree walk lists the directory there.
	 */
	listUnderSync?(prefix: string, pattern: string): string[];
	/**
	 * Every path the store holds, at any depth and under any root (custom
	 * `--session` paths included). Only key-indexed backends implement it:
	 * their keys are a finite index, while a file backend's "every path" is
	 * the whole filesystem. A caller that must see every transcript before it
	 * deletes something (blob gc) reads these through the storage, because a
	 * key-indexed store never puts them on the local filesystem.
	 */
	listAllSync?(): string[];
	/**
	 * The stored files whose session header names `id`, compared in lower case,
	 * each with its size and time, as the store's id table holds them: SQL and
	 * Redis storage keep one row per stored file whose header names an id,
	 * written by every write that sets the file's bytes from offset 0 and moved
	 * and deleted with the file ({@link storedSessionId}). A row is a hint: one
	 * an older build left can name a file that holds another session now, so a
	 * caller reads each file's header before it counts. The rows are the
	 * backend's: a write this storage queued and that has not landed is not
	 * among them. `undefined` when the storage keeps no id table: a SQL store
	 * that found none and may not make one, and file and memory storage, which
	 * omit the method.
	 */
	findPathsById?(id: string): Promise<SessionStorageIndexEntry[] | undefined>;
	/**
	 * {@link findPathsById} for the files whose header id starts with `prefix`,
	 * read by a range of the id table's `session_id` index. That range holds
	 * only for lower-case canonical ids, so `prefix` must be a lower-case prefix
	 * of one ({@link isCanonicalSessionIdPrefix}); any other key answers
	 * `undefined`, as a storage without the table does.
	 */
	findPathsByIdPrefix?(prefix: string): Promise<SessionStorageIndexEntry[] | undefined>;
	/**
	 * {@link refresh} of `scope` and {@link findPathsById} of `id` as one operation, for a lookup that needs both
	 * (a whole-id resume: the role's own directory, then the id table). The id is read afresh at every call, from
	 * the same read of the store as the scope's rows, in which the store decides again whether its id table may be
	 * read: no answer of an earlier call is kept. It answers as {@link findPathsById} does. Only a store that reads
	 * both at once implements it (Redis storage, in one script); a caller without it makes the two calls.
	 * If no id table may be read, `fallbackDirs` are refreshed in this operation too (the sessions root for a
	 * global by-name fallback); they are not loaded when the id table is available.
	 */
	refreshAndFindPathsById?(
		scope: SessionStorageScope,
		id: string,
		fallbackDirs?: readonly string[],
	): Promise<SessionStorageIndexEntry[] | undefined>;

	exists(path: string): Promise<boolean>;
	readText(path: string): Promise<string>;
	/**
	 * With `view` `"stored"`, read the transcript for a session load through the
	 * same whole-read boundary as the display view. A storage that lays a title
	 * over its bytes returns the stored text with no overlay and the title
	 * metadata from that same read. A storage with no separate title metadata
	 * can ignore `view` and return its text as a string: those bytes are already
	 * stored text. Wrappers must forward `view`, as for {@link readChunks}.
	 */
	readText(path: string, view: "stored"): Promise<string | SessionStorageFullRead>;
	/**
	 * Synchronous {@link readText}. Optional: `SessionManager` reads the file
	 * back to keep another writer's entries when a synchronous rewrite meets
	 * them, and reports the conflict instead on backends without it.
	 */
	readTextSync?(path: string): string;
	/**
	 * Synchronously read the UTF-8 bytes `[start, end)` of the file, or fewer
	 * when it ends sooner. Optional: `SessionManager` reads back only what
	 * another writer appended past the bytes it accounts for, and republishes
	 * instead on backends without it.
	 */
	readTextRangeSync?(path: string, start: number, end: number): string;
	/**
	 * Read the requested UTF-8 byte windows from the head and tail of the file.
	 * `keepBom` keeps a leading U+FEFF in the head as stored text; omitted, the
	 * backend keeps its display decoding. A storage that lays a title over the
	 * head lays it either way: a caller that judges the stored header reads
	 * {@link readStoredSlices} where the storage has it.
	 */
	readTextSlices(path: string, prefixBytes: number, suffixBytes: number, keepBom?: boolean): Promise<[string, string]>;
	/**
	 * The file's first `prefixBytes` and last `suffixBytes` as stored, for a
	 * caller that judges the stored header by the id row rule
	 * ({@link storedSessionHeaderRecord}): the head decoded with a leading
	 * U+FEFF kept and no title laid over it, the bytes the id rows are read
	 * from. With them, from the same read, the title {@link readTextSlices}
	 * lays over that head as the session's title slot, `undefined` when it lays
	 * none. File storage implements this separately from its display read, so
	 * legacy three-argument display overrides cannot change physical-header
	 * validation. Other storage without title metadata can omit it when its
	 * {@link readTextSlices} with `keepBom` reads the head as stored.
	 */
	readStoredSlices?(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
	): Promise<[head: string, tail: string, title: SessionStorageReadTitle]>;
	/**
	 * {@link readTextSlices}' head window of each of `paths`, keyed by path; a path the store does not hold is
	 * left out. Optional: SQL reads many heads in one statement; Redis overlaps bounded per-path reads.
	 * A caller of a storage without it reads each head with {@link readTextSlices}.
	 */
	readTextHeads?(paths: readonly string[], prefixBytes: number): Promise<Map<string, string>>;
	/**
	 * The physical head window of each of `paths`, keyed by path, with a leading
	 * U+FEFF kept and no title laid over it, as {@link readStoredSlices} reads it.
	 * Missing paths are left out. Optional, separately from {@link readTextHeads}:
	 * without it a caller reads each head through {@link readStoredSlices}, never
	 * through a display-head method that may ignore a stored-view argument.
	 * Wrappers that expose it must forward this capability too.
	 */
	readStoredHeads?(paths: readonly string[], prefixBytes: number): Promise<Map<string, string>>;
	/**
	 * The UTF-8 text from byte `offset` to the end, and the size in bytes the
	 * read observed; an offset at or past the end reads as `""`. Optional:
	 * {@link readSessionTextFrom} falls back to a whole read on backends that
	 * cannot read from an offset.
	 */
	readTextFrom?(path: string, offset: number, maxBytes?: number): Promise<{ text: string; size: number }>;
	/** Read only `[start, start + bytes)` as stored bytes, with no backend overfetch or title overlay. */
	readBytesRange?(path: string, start: number, bytes: number): Promise<Uint8Array>;
	/**
	 * The file's bytes from byte `fromByte` (default 0) to its end, as chunks in
	 * order, so a reader never holds the whole transcript. Iterating a missing
	 * file rejects with ENOENT. Optional: callers on backends without it read the
	 * whole text.
	 */
	readChunks?(path: string, fromByte?: number): AsyncIterable<Uint8Array>;
	/**
	 * With `view` `"stored"`, for a reader that loads the transcript as a
	 * session ({@link readText} with its `"stored"` view): a start record holding the title the
	 * read without `view` lays over the head, then the bytes as stored, with no
	 * title laid over them, all from one snapshot. A storage that lays no title
	 * over its bytes gives the bytes of the read without `view`, with no start
	 * record. With `maxBytes`, at most that many stored bytes from `fromByte`
	 * (made whole by {@link byteLimit}'s rule), and the built-in storages
	 * fetch none past them: file storage reads that range of one open file,
	 * and SQL storage fetches no part that starts at or after the limit and of
	 * the part that holds it only the bytes before it. Redis storage alone may
	 * fetch up to 3 bytes past the limit, so that the last character of its
	 * last window stays whole, and yields none of them. Indexed storage over
	 * an SDK backend whose own read ignores the limit yields none past it
	 * either, but that backend may fetch past it. Wrappers must forward `view`
	 * and `maxBytes`.
	 */
	readChunks?(path: string, fromByte: number, view: "stored", maxBytes?: number): AsyncIterable<SessionStorageChunk>;
	/**
	 * One revision of the session at `path`, for a resume that reads it from its newest compaction's cut on: a start
	 * record holding its first `headBytes` stored bytes (`head`, fewer when the session is shorter), the title the
	 * storage keeps beside them, and, where the storage names revisions, the name of the one read (`revision`, as
	 * {@link SessionStorageStat.revision} names the path's), then its stored bytes from `fromByte` to its end: every
	 * byte from that one revision, whatever replaces the session meanwhile. File storage reads them through one open
	 * descriptor, up to the size its `fstat` gave; SQL storage reads the head in the read's first statement, which
	 * every later page of the read is checked against as every chunked read's are. A start record without `head` (a
	 * backend that cannot give one) leaves the caller to read the session whole. Wrappers must forward it.
	 */
	readChunksWithHead?(path: string, fromByte: number, headBytes: number): AsyncIterable<SessionStorageChunk>;
	/**
	 * What the store holds now of the session at `path` for a read from `fromByte` with its first `headBytes` bytes
	 * ({@link SessionStoredCover}): its size, its title metadata and the digest of each stored unit such a read covers,
	 * from one statement (PostgreSQL, MySQL, MariaDB, SQLite) or one script (Redis) whose server computes the digests
	 * over the stored bytes (SQLite reads them on its own machine), so none of the session's bytes cross a wire. The
	 * view takes the path's stored size and time from the same answer. It equals the `cover` a read of the same
	 * `fromByte` and `headBytes` gave ({@link SessionStorageChunksStart.cover}, {@link SessionStorageFullRead.cover})
	 * exactly while the store holds that read's bytes and title. With `byRevision`, for a read whose cover names the
	 * revision its store gave the bytes (a `"v"` item: Redis's generation token), a store that still holds a revision
	 * answers with it and hashes nothing. Undefined when the path holds no session. Optional: a store without it
	 * (file, memory storage) gives its reads no cover. Wrappers must forward it.
	 */
	readStoredCover?(
		path: string,
		fromByte: number,
		headBytes: number,
		byRevision?: boolean,
	): Promise<SessionStoredCover | undefined>;
	/**
	 * {@link readText} of `path`, read afresh by its key: the store is read whether or not this storage's view holds
	 * the path, after this storage's own queued writes of it, and the view takes the path's stored size and time, or
	 * its absence, from that same read, as {@link refresh} of `paths: [path]` would load them; a missing path
	 * rejects with ENOENT. A caller that needs the view of the path fresh where it reads it (a session's open) makes
	 * no other read for it. Only a key-indexed store whose reads give the size and time with the bytes implements it
	 * (Redis storage), always with {@link readChunksRefreshing}.
	 */
	readTextRefreshing?(path: string): Promise<string>;
	/**
	 * With `view` `"stored"`, as {@link readText} with its `"stored"` view: the text as stored and the title the read
	 * without `view` lays over its head, from the same read.
	 */
	readTextRefreshing?(path: string, view: "stored"): Promise<SessionStorageFullRead>;
	/**
	 * @internal Refreshing loader read: the whole text only below `maxBytes`; otherwise `undefined`, after
	 * refreshing the stored size and time. Optional, and supplied only with `readChunksRefreshing`.
	 * A missing file still throws ENOENT and other read errors still propagate.
	 */
	readTextRefreshingCapped?(path: string, maxBytes: number): Promise<string | undefined>;
	/** @internal With `view` `"stored"`, the whole read as {@link readTextRefreshing} with that view gives it. */
	readTextRefreshingCapped?(
		path: string,
		maxBytes: number,
		view: "stored",
	): Promise<SessionStorageFullRead | undefined>;
	/**
	 * {@link readChunks} of `path` from its start, read afresh by its key as {@link readTextRefreshing} reads it: the
	 * view takes the path's stored size and time from the read's first window, before its first byte.
	 */
	readChunksRefreshing?(path: string): AsyncIterable<Uint8Array>;
	/** With `view` `"stored"`, as {@link readChunks} with that view: the read's start record, then the stored bytes. */
	readChunksRefreshing?(path: string, view: "stored"): AsyncIterable<SessionStorageChunk>;
	/**
	 * Feed each line of the file to `visit`, in order, until it returns true or
	 * the file ends. Lets callers find records that fall between the bounded
	 * {@link readTextSlices} windows. Optional: backends without cheap full scans
	 * omit it and callers keep the window evidence.
	 */
	scanLines?(path: string, visit: (line: string) => boolean): Promise<void>;
	writeText(path: string, content: string): Promise<void>;
	writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void>;
	/** Streaming {@link writeTextAtomic}, optional on the same terms as {@link writeLinesSync}. */
	writeLinesAtomic?(path: string, lines: Iterable<string>, options?: WriteTextAtomicOptions): Promise<void>;
	rename(path: string, nextPath: string): Promise<void>;
	/**
	 * {@link rename} that never replaces: when `nextPath` is taken, including
	 * by another client of a shared store while the rename runs, it rejects
	 * with `EEXIST` naming `nextPath` and changes neither path. Optional: only
	 * key-indexed backends (`session.storage: sql`) implement it.
	 */
	renameNoReplace?(path: string, nextPath: string): Promise<void>;
	unlink(path: string): Promise<void>;
	deleteSessionWithArtifacts(sessionPath: string): Promise<void>;
	/**
	 * Run a synchronous session mutation under the backend's cross-process
	 * lock. Optional because only backends with a process-shared lock can
	 * participate in close-time draft GC.
	 */
	withSessionFileLockSync?<T>(sessionPath: string, operation: () => T): T;
	/**
	 * Claim this process's ownership of the session `sessionId` it writes to
	 * `sessionPath`, until the returned release callback runs. Returns `null`
	 * while another live process holds the claim, or when `sessionPath` now
	 * holds a different session (another session was moved onto it), so the
	 * caller's appends would land in that session's journal; `SessionManager`
	 * then moves its session to a sibling instead of writing that file.
	 *
	 * `options.writer` claims as the journal's one writer: it is refused while
	 * another writer in THIS process holds the session, so two session managers
	 * can never append to one journal. The one exception is
	 * {@link SessionClaimOptions.handover}, for a clone taking the same journal
	 * over from the writer that holds it. Claims without `writer` (a transfer
	 * guard held across an operation that then opens the session) keep sharing
	 * the process's lease.
	 *
	 * Optional because only backends with a process-owned lock can tell that
	 * another process writes a session. A backend that can learn only later
	 * that the claim is not held (SQL storage on PostgreSQL or MySQL, whose
	 * claim statement runs in the background) returns the release at once and
	 * calls `options.onLost` when it learns it, or when a held claim is lost.
	 */
	claimSession?(sessionId: string, sessionPath: string, options?: SessionClaimOptions): (() => void) | null;
	/**
	 * {@link claimSession} for a session being opened, which answers only once
	 * the claim is known held or refused: `null` when another process holds
	 * it (after waiting up to `options.waitMs` for that holder's lease to go or
	 * expire) or when `sessionPath` now holds a different session. A claim
	 * the database could not take is neither: it is tried again while it
	 * meets an outage, as `options.waitMs` says, then rejects with
	 * {@link SessionClaimRefusedError}, and never answers held unless the
	 * database confirmed the claim's row. Only SQL
	 * storage implements it; `SessionManager` claims an opened session through
	 * it before anything else runs, and through `claimSession` at the first
	 * write on other backends (or at open, for a launcher-named session that
	 * waits for its holder; see `SessionManager.claimOpenedSession`).
	 */
	acquireSessionClaim?(
		sessionId: string,
		sessionPath: string,
		options?: SessionAcquireOptions,
	): Promise<(() => void) | null>;
	/**
	 * Whether this process's claim on `sessionId` is lost: another holder took
	 * it over. A claim whose heartbeat cannot be confirmed for a while is not
	 * lost; its writes wait until it is confirmed again. False for a session
	 * this process does not claim. Only backends whose claims can be lost
	 * while held implement it.
	 */
	sessionClaimLost?(sessionId: string): boolean;
	/**
	 * The process that holds `sessionId`'s claim now, as its lease row names
	 * it, or `undefined` when none does or it cannot be read. Only SQL storage
	 * implements it: a launcher-named session that must stop says who holds it.
	 */
	sessionClaimHolder?(sessionId: string): Promise<SessionClaimHolder | undefined>;
	/**
	 * Point this process's writer claim for `sessionId` at the file it appends
	 * to now, after a move carried the journal to a new path. The claim is kept
	 * (a move must not give the lease up for an instant), only its path
	 * changes, so a liveness probe still reads the moved journal as the one a
	 * session here is running rather than a copy of it. Optional, like
	 * {@link claimSession}, whose claims it retargets.
	 */
	retargetWriterClaim?(sessionId: string, sessionPath: string): void;
	/**
	 * Give back every claim this process still holds through this storage, whoever took it, within the release's
	 * bound: for a caller about to end the process by `process.exit`, which runs no asynchronous cleanup. A claim
	 * found lost or never held deletes nothing. Only SQL storage implements it.
	 */
	releaseHeldClaims?(): Promise<void>;
	/**
	 * Atomically delete a session and its artifacts only when `shouldDelete`
	 * accepts the current session content. Optional because backends without a
	 * cross-process conditional-delete primitive must skip opportunistic GC.
	 */
	deleteSessionWithArtifactsIf?(sessionPath: string, shouldDelete: (content: string) => boolean): Promise<boolean>;
	openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }): SessionStorageWriter;
	/**
	 * Wait for every backing write scheduled by this storage to become durably
	 * visible. Sync backends (file, memory) return immediately because their
	 * writes complete in-body; async backends (Redis/SQL via
	 * {@link IndexedSessionStorage}) await their per-path queues so a caller
	 * driving a graceful shutdown does not exit while a fire-and-forget
	 * `writeTextSync` publish is still on the wire. Rejects with a failure of
	 * such a publish not reported before: one to `path`, or one to another
	 * path while no write has landed on the store since it (it may be the
	 * store refusing every write); with `path` omitted, the first to any path.
	 * Once a later write lands, another session's failed write is never
	 * reported to `path`'s drain.
	 */
	drain(path?: string): Promise<void>;
	/**
	 * Wait until one look at the store finds no write queued on the session files that `files` returns, nor on their
	 * subagents' transcripts. `files` is called again at each look, so a session or a write added during a wait
	 * counts too. A write of any other session is not waited for. Reports no failure and takes none: each stays for
	 * its own path's {@link drain}. For an owner that closes, after which the process may exit, so the wait is
	 * bounded: `boundMs` ends it, and so does `giveUp` (the caller's claim on the session is gone, so no write of
	 * it can land validly). The result names the session files that still had a write queued then (empty when the
	 * look found none). A store whose writes are complete when the call returns omits this method, and a store that
	 * queues writes and omits it is drained as a whole at a close.
	 */
	drainSessions?(
		files: () => readonly string[],
		options?: {
			boundMs?: number;
			giveUp?: () => boolean;
			/**
			 * A path this scan may not WAIT for, although it is under one of `files`'s trees: the caller reports it
			 * rather than waiting (a session this manager left, which another writer now holds). Its writes still
			 * run; this scan simply does not stand behind them.
			 */
			skip?: (path: string) => boolean;
		},
	): Promise<readonly string[]>;
	/**
	 * The paths with a write queued now that has not settled, for an operator or a session to read before it ends
	 * anything. Read-only: it waits for nothing and takes no failure. A store whose writes are complete when the
	 * call returns omits it.
	 */
	pendingWritePaths?(): readonly string[];
	/**
	 * The paths holding a write failure that no {@link drain} has reported yet, read without taking it: the
	 * manager that owns the session must still learn of it from its own drain. For a close, which can then say
	 * that a refusal is there without taking the report away from that manager, and for an operator asking what
	 * the store is holding. A store whose writes are complete when the call returns omits it.
	 */
	refusedWritePaths?(): readonly string[];
	/**
	 * The path this store recorded `error` under, for a caller that caught it from the drain of ANOTHER path:
	 * {@link drain} reports a failure on another path while no write has landed since it, and a close that
	 * reported such a hint under its own key named a session that had refused nothing. `undefined` for an error
	 * this store never recorded. A store that keeps no such record omits it.
	 */
	refusalPath?(error: unknown): string | undefined;
	/**
	 * The store operations whose waits this store says itself, so a caller does not log them a second time. A
	 * store that leaves one out gets its caller's line instead: a close waiting in a store nobody speaks for is
	 * the fault this record exists to stop, and silence is the one failure nobody can notice.
	 *
	 * Per OPERATION, not per store: a subclass can override one drain and add a wait of its own inside it (the
	 * SQL store waits for a claim release after the indexed drain), so a store that says one and not the other
	 * names only the one it says. Omitted entirely by a store that says nothing, which is the safe default.
	 */
	readonly saysOwnWaits?: SessionStoreWaitsSaid;
	/**
	 * Wait until this storage may queue more transcript appends. Returns `undefined` at once, with nothing to
	 * await, while the appends it has queued and not yet settled are at or under the point where its turns start
	 * to wait (not a bound on what it queues), or once `signal` has fired; otherwise a promise that resolves once
	 * enough of them settle or `signal` fires. An agent session waits before each model request and before each
	 * tool result it appends, so a backend that falls behind slows the turns instead of holding their lines in
	 * memory. Storage that never makes turns wait omits it.
	 */
	waitForAppendAdmission?(signal?: AbortSignal): Promise<void> | undefined;
	/**
	 * The spend each of `paths` publishes (`session-spend.ts`): the cost of the summary its writer published with its
	 * last write, when that summary still matches the journal stored now; `undefined` when none does (no summary, a
	 * torn one, or a write since by another writer or an older build). A path the store does not hold is left out.
	 * Reads no journal byte: file storage reads each journal's `fstat` and its sidecar, SQL and Redis storage the
	 * summaries they keep beside the bytes, one statement or script for all of `paths` (callers pass at most a page of
	 * them). Optional: without it every spend is unknown.
	 */
	readSpend?(paths: readonly string[]): Promise<Map<string, number | undefined>>;
}

/** The stored text and its display title from one read; a storage without title metadata reads its text as stored. */
export async function readStoredText(storage: SessionStorage, file: string): Promise<SessionStorageFullRead> {
	const read = await storage.readText(file, "stored");
	return typeof read === "string" ? { text: read, title: undefined } : read;
}

/**
 * `file`'s first `prefixBytes` and last `suffixBytes` as stored, and the
 * title the storage lays over that head for display, from one read:
 * {@link SessionStorage.readStoredSlices}, or, on a storage that lays no
 * title over its bytes, its {@link SessionStorage.readTextSlices} with the
 * leading U+FEFF kept.
 */
export async function readStoredSlices(
	storage: SessionStorage,
	file: string,
	prefixBytes: number,
	suffixBytes: number,
): Promise<[head: string, tail: string, title: SessionStorageReadTitle]> {
	if (storage.readStoredSlices) return storage.readStoredSlices(file, prefixBytes, suffixBytes);
	const [head, tail] = await storage.readTextSlices(file, prefixBytes, suffixBytes, true);
	return [head, tail, undefined];
}

// FinalizationRegistry to clean up leaked file descriptors
const writerRegistry = new FinalizationRegistry<number>(fd => {
	try {
		fs.closeSync(fd);
	} catch {
		// Ignore - fd may already be closed or invalid
	}
});

/**
 * Identity of the file `filePath` currently names, read through a descriptor.
 * Handle and by-name stat can disagree for the same file (Windows FSLogix
 * profile disks report different dev/ino), so identity checks compare
 * descriptor to descriptor. Returns undefined when the path is missing.
 */
function statPathByHandle(filePath: string): fs.BigIntStats | undefined {
	let fd: number;
	try {
		fd = fs.openSync(filePath, "r");
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
	try {
		return fs.fstatSync(fd, { bigint: true });
	} finally {
		try {
			fs.closeSync(fd);
		} catch {
			// Read-only descriptor; nothing to roll back.
		}
	}
}

/**
 * Write `text`, a whole spend sidecar ({@link encodeSpendSidecar}), over the sidecar file `sidecar` in one positioned
 * write, making it when missing. Every sidecar has the same length, so the write replaces all of it; a reader that
 * meets it half written finds its crc failing.
 */
function writeSpendSidecar(sidecar: string, text: string): void {
	const fd = fs.openSync(sidecar, fs.constants.O_WRONLY | fs.constants.O_CREAT);
	try {
		const bytes = Buffer.from(text, "latin1");
		if (fs.writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error(`Short write of ${sidecar}`);
	} finally {
		fs.closeSync(fd);
	}
}

/** {@link writeSpendSidecar} on the thread pool, for a caller that can await: it writes beside a published journal. */
async function writeSpendSidecarAsync(sidecar: string, text: string): Promise<void> {
	const handle = await fs.promises.open(sidecar, fs.constants.O_WRONLY | fs.constants.O_CREAT);
	try {
		const bytes = Buffer.from(text, "latin1");
		const { bytesWritten } = await handle.write(bytes, 0, bytes.length, 0);
		if (bytesWritten !== bytes.length) throw new Error(`Short write of ${sidecar}`);
	} finally {
		await handle.close();
	}
}

/**
 * The first {@link SESSION_HEADER_PREFIX_BYTES} bytes of the file open at `fd`, or at `fpath`, as text: the window
 * a stored header is read from ({@link storedSessionHeaderRecord}).
 */
function readHeadSync(source: number | string): string {
	const fd = typeof source === "number" ? source : fs.openSync(source, "r");
	try {
		const buffer = Buffer.allocUnsafe(SESSION_HEADER_PREFIX_BYTES);
		let filled = 0;
		while (filled < buffer.length) {
			const read = fs.readSync(fd, buffer, filled, buffer.length - filled, filled);
			if (read === 0) break;
			filled += read;
		}
		return buffer.toString("utf8", 0, filled);
	} finally {
		if (typeof source !== "number") fs.closeSync(fd);
	}
}

/**
 * Write the fixed-width title `slot` over the first bytes of `target`, the file the journal `journal` names (its
 * own path, or the one a symlink at it names: {@link sessionPublishTarget}). With `expectedSize`, refuse
 * ({@link SessionWriteConflictError}, writing nothing) when that file is not that long, or, given `sessionId`, when
 * its header names another session. The write moves the file's time and changes no spend, so a sidecar valid before
 * it is bound again to the file as it leaves it ({@link restampSpendSidecar}). Returns the identity of the file
 * written, read through the descriptor that wrote it.
 */
function writeTitleSlotAt(
	journal: string,
	target: string,
	slot: Buffer,
	expectedSize?: number,
	sessionId?: string,
): fs.BigIntStats {
	const fd = fs.openSync(target, "r+");
	try {
		const spend = heldSpend(journal, fd);
		const held = fs.fstatSync(fd, { bigint: true });
		if (expectedSize !== undefined && Number(held.size) !== expectedSize) {
			throw new SessionWriteConflictError(journal, expectedSize, Number(held.size));
		}
		if (expectedSize !== undefined && sessionId !== undefined) {
			const found = storedHeaderNamesAnotherSession(readHeadSync(fd), sessionId);
			if (found !== undefined) throw new SessionWriteConflictError(journal, expectedSize, expectedSize, found);
		}
		let offset = 0;
		while (offset < slot.length) {
			const written = fs.writeSync(fd, slot, offset, slot.length - offset, offset);
			if (written === 0) {
				throw new Error("Short write");
			}
			offset += written;
		}
		noteOwnChange(journal, fs.fstatSync(fd, { bigint: true }));
		if (spend) restampSpendSidecar(journal, fd, spend);
		return held;
	} catch (err) {
		throw toError(err);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * The cost the sidecar of file journal `journal` publishes for the journal state `state` (its `fstat` with
 * `bigint`): undefined for a missing sidecar or one that names another state.
 */
function sidecarSpend(journal: string, state: SpendFileIdentity): number | undefined {
	let text: string;
	try {
		text = fs.readFileSync(spendSidecarPath(journal), "latin1");
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
	return text.length === SPEND_SIDECAR_BYTES ? spendFromSidecar(text, state) : undefined;
}

/** A journal's valid summary as read: its cost, and the journal's state it names. */
export interface HeldSpend {
	readonly cost: number;
	readonly state: fs.BigIntStats;
}

/** The cost a valid sidecar publishes for the file `fd` holds at `journal`, and that file's state now. */
function heldSpend(journal: string, fd: number): HeldSpend | undefined {
	try {
		const state = fs.fstatSync(fd, { bigint: true });
		const cost = sidecarSpend(journal, state);
		return cost === undefined ? undefined : { cost, state };
	} catch {
		return undefined;
	}
}

/** {@link heldSpend} of the file at `journal` (a `.jsonl` path), by its path. */
export function heldJournalSpend(journal: string): HeldSpend | undefined {
	if (!journal.endsWith(".jsonl")) return undefined;
	try {
		const state = fs.statSync(journal, { bigint: true });
		const cost = sidecarSpend(journal, state);
		return cost === undefined ? undefined : { cost, state };
	} catch {
		return undefined;
	}
}

/**
 * The change time (`ctime`, ns) each journal had after the last write this process made to it (an append, a title,
 * a whole write, a rename or a link it bound its summary across), by resolved path: a writer that finds another change
 * time before its next append met a write by another writer, and publishes no summary after it.
 */
const ownJournalChanges = new Map<string, bigint>();

function noteOwnChange(journal: string, state: SpendFileIdentity): void {
	ownJournalChanges.set(path.resolve(journal), state.ctimeNs);
}

/**
 * Bind `held`'s cost to the file at `journal` as it is now (`state`, its `stat`), after this process wrote bytes of
 * it that change no spend (a title in place), or moved or linked it (which moves its change time): only while it is
 * the file and the length `held` names, so no other writer's append since is counted with it. Else the sidecar of
 * `journal` goes.
 */
function bindHeldSpend(journal: string, held: HeldSpend, state: fs.BigIntStats): void {
	try {
		const text = sameJournalLength(held.state, state) ? encodeSpendSidecar(held.cost, state) : undefined;
		if (text === undefined) {
			removeSpendSidecar(journal);
			return;
		}
		writeSpendSidecar(spendSidecarPath(journal), text);
		noteOwnChange(journal, state);
	} catch (err) {
		logger.debug("Session spend summary not bound again", { journal, error: toError(err).message });
	}
}

/** {@link bindHeldSpend} for the file `fd` holds at `journal`. */
function restampSpendSidecar(journal: string, fd: number, held: HeldSpend): void {
	try {
		bindHeldSpend(journal, held, fs.fstatSync(fd, { bigint: true }));
	} catch (err) {
		logger.debug("Session spend summary not bound again", { journal, error: toError(err).message });
	}
}

/**
 * After a whole write renamed the staged file (`staged`, its `stat`) over `target`: publish `cost` in the sidecar
 * of `journal` (the path the caller wrote), bound to that file, when `target` is still that file at that length.
 * A failure leaves the sidecar naming another file: the journal's spend reads as unknown, and the write stands.
 */
function stampWholeSpend(target: string, journal: string, cost: number, staged: fs.BigIntStats): void {
	try {
		const now = fs.statSync(target, { bigint: true });
		if (!sameJournalLength(now, staged)) return;
		const text = encodeSpendSidecar(cost, now);
		if (text === undefined) return;
		writeSpendSidecar(spendSidecarPath(journal), text);
		noteOwnChange(journal, now);
	} catch (err) {
		logger.debug("Session spend summary not published", { journal, error: toError(err).message });
	}
}

/**
 * {@link stampWholeSpend} for a caller that can await, run after the publish lock is released: the check that
 * `target` is still the staged file ({@link sameJournalLength} compares device, inode and length) is what makes the
 * stamp safe outside the lock, since a publication by another writer since is another file.
 */
async function stampWholeSpendAsync(
	target: string,
	journal: string,
	cost: number,
	staged: fs.BigIntStats,
): Promise<void> {
	try {
		const now = await fs.promises.stat(target, { bigint: true });
		if (!sameJournalLength(now, staged)) return;
		const text = encodeSpendSidecar(cost, now);
		if (text === undefined) return;
		await writeSpendSidecarAsync(spendSidecarPath(journal), text);
		noteOwnChange(journal, now);
	} catch (err) {
		logger.debug("Session spend summary not published", { journal, error: toError(err).message });
	}
}

/**
 * After this process renamed or linked the journal `journal` to `nextJournal` (one file, so the same bytes), with
 * `held` its valid summary read just before: the summary binds `nextJournal` as it is now (the rename moved the
 * file's change time), and `journal`'s sidecar goes; with none held, `nextJournal`'s goes too (a replaced
 * destination's). Only for `.jsonl` paths; best effort: a sidecar left naming another state reads as unknown.
 */
export function moveSpendSidecar(journal: string, nextJournal: string, held: HeldSpend | undefined): void {
	if (!journal.endsWith(".jsonl") || !nextJournal.endsWith(".jsonl")) return;
	removeSpendSidecar(journal);
	if (!held) {
		removeSpendSidecar(nextJournal);
		return;
	}
	try {
		bindHeldSpend(nextJournal, held, fs.statSync(nextJournal, { bigint: true }));
	} catch (err) {
		removeSpendSidecar(nextJournal);
		logger.debug("Session spend sidecar not moved", { journal, nextJournal, error: toError(err).message });
	}
}

/** Remove the spend sidecar of `journal` (a `.jsonl` path), if it has one. Best effort, as {@link moveSpendSidecar}. */
export function removeSpendSidecar(journal: string): void {
	if (!journal.endsWith(".jsonl")) return;
	try {
		fs.unlinkSync(spendSidecarPath(journal));
	} catch (err) {
		if (!isEnoent(err)) {
			logger.debug("Session spend sidecar not removed", { journal, error: toError(err).message });
		}
	}
}

/** {@link removeSpendSidecar} on the thread pool. */
async function removeSpendSidecarAsync(journal: string): Promise<void> {
	if (!journal.endsWith(".jsonl")) return;
	try {
		await fs.promises.unlink(spendSidecarPath(journal));
	} catch (err) {
		if (!isEnoent(err)) {
			logger.debug("Session spend sidecar not removed", { journal, error: toError(err).message });
		}
	}
}

/** {@link heldJournalSpend} on the thread pool. */
async function heldJournalSpendAsync(journal: string): Promise<HeldSpend | undefined> {
	if (!journal.endsWith(".jsonl")) return undefined;
	try {
		const state = await fs.promises.stat(journal, { bigint: true });
		let text: string;
		try {
			text = await fs.promises.readFile(spendSidecarPath(journal), "latin1");
		} catch (err) {
			if (isEnoent(err)) return undefined;
			throw err;
		}
		const cost = text.length === SPEND_SIDECAR_BYTES ? spendFromSidecar(text, state) : undefined;
		return cost === undefined ? undefined : { cost, state };
	} catch {
		return undefined;
	}
}

/**
 * {@link moveSpendSidecar} on the thread pool, after the rename and outside its lock: the summary binds `nextJournal`
 * only while it is the file and the length `held` names ({@link sameJournalLength}), so a write since leaves no
 * summary, and the journal's spend reads as unknown.
 */
async function moveSpendSidecarAsync(journal: string, nextJournal: string, held: HeldSpend | undefined): Promise<void> {
	if (!journal.endsWith(".jsonl") || !nextJournal.endsWith(".jsonl")) return;
	await removeSpendSidecarAsync(journal);
	try {
		const state = held ? await fs.promises.stat(nextJournal, { bigint: true }) : undefined;
		const text =
			held && state && sameJournalLength(held.state, state) ? encodeSpendSidecar(held.cost, state) : undefined;
		if (text === undefined || !state) {
			await removeSpendSidecarAsync(nextJournal);
			return;
		}
		await writeSpendSidecarAsync(spendSidecarPath(nextJournal), text);
		noteOwnChange(nextJournal, state);
	} catch (err) {
		await removeSpendSidecarAsync(nextJournal);
		logger.debug("Session spend sidecar not moved", { journal, nextJournal, error: toError(err).message });
	}
}

/**
 * Bytes the spend sidecar of `journal` (a `.jsonl` path) holds on disk, 0 for a path with none: what a caller that
 * removes a journal reclaims beside it, so what it reports reclaimed counts the sidecar it deleted.
 */
export function spendSidecarBytes(journal: string): number {
	if (!journal.endsWith(".jsonl")) return 0;
	const stat = fs.statSync(spendSidecarPath(journal), { throwIfNoEntry: false });
	return stat?.isFile() ? stat.size : 0;
}

/**
 * After the file journal `from` was copied byte for byte to `to` (a fork's artifact copy, a move across devices, an
 * archive restore): bind to `to` the spend `held` publishes for `from`, read with {@link heldJournalSpend} **before**
 * the copy, and only while `from` is still in the very state `held` names ({@link sameJournalState}) and `to` has
 * that state's length. A write to `from` moves its change time, so an equal reading after the copy proves the bytes
 * copied are the bytes `held` names — a reading taken only after the copy cannot, and binds a cost to bytes that
 * never held it when the source was rewritten at the same length in between. Else `to` gets no valid summary (a
 * sidecar copied with it names `from`'s file and is removed). Only for `.jsonl` paths; best effort.
 */
export function carrySpendSidecar(
	from: string,
	to: string,
	held: HeldSpend | undefined,
	written?: SpendFileIdentity,
): void {
	if (!from.endsWith(".jsonl") || !to.endsWith(".jsonl")) return;
	try {
		const copied = fs.statSync(to, { bigint: true });
		if (written && (!sameJournalLength(copied, written) || copied.mtimeNs !== written.mtimeNs)) return;
		const text = held === undefined ? undefined : carriedSidecar(from, to, held, copied);
		if (text === undefined) removeSpendSidecar(to);
		else writeSpendSidecar(spendSidecarPath(to), text);
	} catch (err) {
		if (!isEnoent(err)) logger.debug("Session spend summary not carried", { from, to, error: toError(err).message });
	}
}

/**
 * The sidecar text `to` may take for `held`, the summary read of `from` before the copy: none unless `from` is still
 * in the state `held` names and `copied` (the destination now) has that length.
 */
function carriedSidecar(from: string, to: string, held: HeldSpend, copied: fs.BigIntStats): string | undefined {
	let source: fs.BigIntStats | undefined;
	try {
		source = fs.statSync(from, { bigint: true });
	} catch (err) {
		if (!isEnoent(err)) throw err;
		return undefined;
	}
	if (!sameJournalState(held.state, source)) {
		logger.debug("Session spend summary not carried: the source changed while it was copied", { from, to });
		return undefined;
	}
	return copied.size === held.state.size ? encodeSpendSidecar(held.cost, copied) : undefined;
}

/**
 * How a journal of `storage` is named, so that one journal is one entry wherever it is counted. File storage
 * resolves every path it is given, so two spellings of one path are one journal and the resolved path is the
 * identity. A key-indexed store keeps a key exactly as it was given, so its key **is** the identity: two keys a
 * filesystem would resolve to one path are two rows holding two journals, and naming them by the resolved path
 * would drop one and read the other's spend for both.
 *
 * Every counter takes its identity from here rather than being told one, so no caller can supply the wrong rule.
 *
 * A storage this does not know takes the key-as-given branch, and that is a decision rather than an oversight:
 * the two mistakes are not equal. Splitting one journal into two leaves the spend labelled `partial`, which is
 * the label saying the amount is not to be trusted; merging two into one shows a wrong number as exact. The
 * unknown case takes the side that keeps the label. Do not make it refuse or resolve without a storage that
 * needs it: a refusal here fails a start-up over a shape no production store has.
 */
export function journalIdentity(storage: SessionStorage | undefined): (file: string) => string {
	return storage instanceof FileSessionStorage ? file => path.resolve(file) : file => file;
}

/** Whether `name` is a spend sidecar's ({@link spendSidecarPath}): no transcript, whatever lists it. */
export function isSpendSidecarName(name: string): boolean {
	return name.endsWith(".jsonl.spend");
}

/**
 * Whether `a` and `b` hold the same `size` bytes, read a chunk at a time so neither is held whole. Used only where
 * a copy meets a journal already at its destination: everywhere else the copy knows what it wrote.
 */
async function sameFileBytes(a: string, b: string, size: number, slice: CopySlice): Promise<boolean> {
	const left = Buffer.allocUnsafe(SAME_BYTES_CHUNK);
	const right = Buffer.allocUnsafe(SAME_BYTES_CHUNK);
	let first: number | undefined;
	let second: number | undefined;
	try {
		first = fs.openSync(a, "r");
		second = fs.openSync(b, "r");
		for (let at = 0; at < size; at += SAME_BYTES_CHUNK) {
			const want = Math.min(SAME_BYTES_CHUNK, size - at);
			if (fs.readSync(first, left, 0, want, at) !== want) return false;
			if (fs.readSync(second, right, 0, want, at) !== want) return false;
			if (left.compare(right, 0, want, 0, want) !== 0) return false;
			// Paired reads of a multi-gigabyte tree would otherwise hold the loop long enough to lapse a SQL
			// session claim, which a retry over an unpublished tree reaches a journal at a time.
			await yieldSlice(slice);
		}
		return true;
	} catch {
		return false;
	} finally {
		if (first !== undefined) fs.closeSync(first);
		if (second !== undefined) fs.closeSync(second);
	}
}

const SAME_BYTES_CHUNK = 256 * 1024;

/**
 * Publish `source`'s spend for the copy of it this process just wrote at `target`, bound to `written` — the state of
 * the file **this copy's own descriptor** held, not a reading taken again by path. Between the create and the
 * binding another writer can put a different file at that path; a reading by path would then bind the source's
 * amount to that file's inode and publish a number for bytes it never held, while a binding to the descriptor's
 * state simply stops matching whatever is at the path and reads as unknown.
 *
 * The summary is `held`, read of `source` before its bytes were copied, and it is published only while `source` is
 * still in the very state `held` names ({@link sameJournalState}) and the file written has that state's length: a
 * write to `source` moves its change time, so an equal reading after the copy proves the bytes copied are the bytes
 * `held` names. Only the caller that wrote `target` may call this: it removes `target`'s sidecar when it cannot
 * publish, which is its own write to undo.
 */
function publishCopiedSpend(
	source: string,
	target: string,
	held: HeldSpend | undefined,
	written: fs.BigIntStats,
): void {
	try {
		const after = fs.statSync(source, { bigint: true, throwIfNoEntry: false });
		const text =
			held && after && sameJournalState(held.state, after) && written.size === held.state.size
				? encodeSpendSidecar(held.cost, written)
				: undefined;
		if (text === undefined) removeSpendSidecar(target);
		else writeSpendSidecar(spendSidecarPath(target), text);
	} catch (err) {
		logger.debug("Session spend summary not published for a copy", {
			source,
			target,
			error: toError(err).message,
		});
	}
}

/** A tree copy's yield clock: when its slice began, and how many times it has yielded. */
interface CopySlice {
	since: number;
	yields: number;
}

/** Yield the event loop when `slice` has run for {@link COPY_SLICE_MS}, and start the slice again. */
async function yieldSlice(slice: CopySlice): Promise<void> {
	if (performance.now() - slice.since < COPY_SLICE_MS) return;
	await Bun.sleep(0);
	slice.yields++;
	slice.since = performance.now();
}

/** Longest a tree copy holds the event loop before it yields: one frame of a 60 Hz render. */
const COPY_SLICE_MS = 8;
const COPY_CHUNK = 1024 * 1024;

/**
 * Copy `source`'s bytes into a file this call creates at `target` and return the state of the file it wrote, read
 * through its own descriptor. `replace` truncates a file already there (a move owns its destination); without it the
 * create is exclusive and throws `EEXIST` where anything already holds the name.
 *
 * The copy runs a chunk at a time and yields the event loop every {@link COPY_SLICE_MS}, so neither a tree of many
 * journals nor one journal of many megabytes holds the loop: a fork awaits this, and a startup that stalls is the
 * complaint this whole member exists to answer.
 */
async function writeJournalCopy(
	source: string,
	target: string,
	replace: boolean,
	slice: CopySlice,
	publishStart?: (create: () => number) => number,
): Promise<fs.BigIntStats> {
	const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | (replace ? fs.constants.O_TRUNC : fs.constants.O_EXCL);
	const from = fs.openSync(source, "r");
	let to: number | undefined;
	try {
		const mode = fs.fstatSync(from).mode & 0o7777;
		const buffer = Buffer.allocUnsafe(COPY_CHUNK);
		let at = 0;
		let read = 0;
		const writeChunk = (fd: number): void => {
			let written = 0;
			while (written < read) written += fs.writeSync(fd, buffer, written, read - written, at + written);
			at += read;
		};
		// A retry must not see a newly opened destination as an empty marker while its first bytes are pending.
		const create = (): number => {
			const fd = fs.openSync(target, flags, mode);
			try {
				read = fs.readSync(from, buffer, 0, buffer.length, at);
				writeChunk(fd);
				return fd;
			} catch (err) {
				fs.closeSync(fd);
				throw err;
			}
		};
		to = publishStart ? publishStart(create) : create();
		while (read > 0) {
			await yieldSlice(slice);
			read = fs.readSync(from, buffer, 0, buffer.length, at);
			writeChunk(to);
		}
		// The mode the open could not set (an existing file a move truncates, or a umask narrower than the source).
		fs.fchmodSync(to, mode);
		return fs.fstatSync(to, { bigint: true });
	} finally {
		fs.closeSync(from);
		if (to !== undefined) fs.closeSync(to);
	}
}

/**
 * Publish `source`'s spend for a journal already at `target` that this copy did **not** write, when the two hold the
 * same bytes. A journal's published spend is a fold of its own entries' recorded costs ({@link directSpendOf} over
 * `session-usage.ts`, which reads each entry's `usage.cost.total` from the stored line and no price table), so equal
 * bytes are equal spend and the summary is `target`'s own, not `source`'s borrowed. Nothing is removed here: the
 * sidecar of a file this process did not write is not its to delete, so a destination that cannot be matched keeps
 * whatever it published for itself.
 *
 * This is what repairs a genuine copy that an earlier attempt left without a summary: a retry meets its own bytes
 * at the destination and publishes for them, where a skip alone would leave the journal unknown for good.
 */
async function repairMatchingCopy(source: string, target: string, slice: CopySlice): Promise<void> {
	try {
		const held = heldJournalSpend(source);
		if (!held) return;
		const copied = fs.statSync(target, { bigint: true, throwIfNoEntry: false });
		if (!copied?.isFile() || copied.size !== held.state.size) return;
		if (sidecarSpend(target, copied) === held.cost) return;
		if (!(await sameFileBytes(source, target, Number(held.state.size), slice))) return;
		const after = fs.statSync(source, { bigint: true, throwIfNoEntry: false });
		if (!after || !sameJournalState(held.state, after)) return;
		const now = fs.statSync(target, { bigint: true, throwIfNoEntry: false });
		if (!now || !sameJournalState(copied, now)) return;
		const text = encodeSpendSidecar(held.cost, now);
		if (text !== undefined) writeSpendSidecar(spendSidecarPath(target), text);
	} catch (err) {
		logger.debug("Session spend summary not repaired for a copy", {
			source,
			target,
			error: toError(err).message,
		});
	}
}

/**
 * Copy every journal (`*.jsonl`, at any depth) of the artifacts tree `from` into `to`, publishing each copy's spend
 * summary as it is made. The caller copies everything else (`fs.cp` with {@link notJournalOrSidecar} as its filter):
 * this owns the journals so that **whether this copy wrote a file is known rather than inferred**. A destination
 * journal's state cannot answer it — a journal that did not exist when the tree was read is in no reading of it, so
 * "not as it was read" says nothing about who wrote it.
 *
 * A fork creates new journals exclusively and can replace an empty placeholder through the publish lock.
 * {@link repairMatchingCopy} can publish spend for an occupied destination whose bytes match. A move owns its
 * destination and can truncate it.
 *
 * A symlinked journal is left to the caller's copy and no summary is published for it: the link's target is not
 * this tree's to bind.
 *
 * Each journal is its own best effort, so one failure costs that journal, not the rest, and every failure is
 * returned: a caller that goes on to delete the source (`gc`'s cross-device move) must be able to tell "copied
 * everything" from "copied what it could", and a directory the walk could not read is reported the same way. What
 * a partial run leaves is consistent for spend: **no journal that is there carries a summary that is not its own
 * bytes'**. It is not a promise that a journal there is whole — on Bun a create that fails part way (EFBIG) leaves
 * the partial file behind where Node unlinks it, which `fs.cp` does too — but such a file gets no summary at all
 * (`heldJournalSpend` reads none for it), so it reads as unknown rather than as a number. No summary claims
 * anything about the tree around it: a short tree reads as a short tree, which
 * `SessionManager.artifactsCopyPending` already holds the tracker off from reading as complete.
 */
export async function copyTreeJournals(
	from: string,
	to: string,
	options: { replace: boolean },
): Promise<{ failed: string[] }> {
	const journals: Array<{ rel: string; file: string }> = [];
	const failed: string[] = [];
	// One clock for the whole tree: a per-journal clock never reaches the slice, because a small journal's copy,
	// its summary read and its sidecar write are each far under it while five hundred of them are not.
	const slice: CopySlice = { since: performance.now(), yields: 0 };
	const storage = new FileSessionStorage();
	await walkTreeJournals(from, "", (rel, file) => journals.push({ rel, file }), failed);
	for (const { rel, file } of journals) {
		const target = path.join(to, rel);
		const yieldsBefore = slice.yields;
		try {
			if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true) {
				// Read the summary before the bytes are copied: it may only be published for the bytes it names.
				const held = heldJournalSpend(file);
				fs.mkdirSync(path.dirname(target), { recursive: true });
				let written: fs.BigIntStats | undefined;
				try {
					written = await storage.copyJournal(file, target, options.replace, slice);
				} catch (err) {
					if (options.replace || !isEexist(err) || !fs.statSync(target, { throwIfNoEntry: false })?.isFile())
						throw err;
					const repaired = await storage.copyIntoEmptyJournal(file, target, held, slice);
					if (!repaired) await repairMatchingCopy(file, target, slice);
				}
				if (written) publishCopiedSpend(file, target, held, written);
			}
		} catch (err) {
			logger.debug("Session journal not copied", { source: file, target, error: toError(err).message });
			failed.push(`${file}: ${toError(err).message}`);
		}
		// A turn that yielded nowhere inside reaches this: a collision the comparison left early, a symlink the
		// caller's copy owns, a failure. A run of those holds the loop exactly as a run of copies would — on a
		// tree whose destinations all collide it is the whole of the pause — while a turn that copied bytes has
		// already yielded on the same clock, and asking twice only lengthens the gaps it was meant to shorten.
		if (slice.yields === yieldsBefore) await yieldSlice(slice);
	}
	return { failed };
}

/**
 * What {@link copyTreeJournals} and {@link notJournalOrSidecar} each take to be a journal, so the two are exact
 * complements: the walk and the filter decide by the same question, and no journal goes down neither path. A path
 * is a journal only where it is a regular file — a symlinked journal is the caller's copy to make, and a directory
 * named like a journal or a sidecar is a directory.
 */
function journalKind(file: string): "journal" | "sidecar" | "other" {
	if (!file.endsWith(".jsonl") && !isSpendSidecarName(file)) return "other";
	if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() !== true) return "other";
	return isSpendSidecarName(file) ? "sidecar" : "journal";
}

interface UncopiedJournalMark {
	type: "uncopied-journal";
	copyId: string;
	cause: "missing-journal" | "unreadable-directory";
	source: string;
}

/**
 * Leave an empty journal where a named source journal could not be copied. An unlisted source directory gets a
 * separate journal, since the names of the missing journals are unknown. Neither publishes a spend summary.
 */
export async function markUncopiedJournals(
	storage: SessionStorage,
	from: string,
	to: string,
): Promise<{ unmarked: string[] }> {
	const copyId = crypto.randomUUID();
	const keys: string[] = [];
	const unread: string[] = [];
	const unmarked: string[] = [];
	try {
		await storage.refresh?.(artifactsTreeScope(from, to));
	} catch (err) {
		logger.warn("Session journal tree not refreshed before marking", { from, to, error: toError(err).message });
		return { unmarked: [to] };
	}
	listStoredJournals(storage, from, from, keys, unread);
	// The key as the store gave it, with the source tree's prefix replaced by the destination's: a key-indexed
	// store keeps a key exactly as written, so `src/./W.jsonl` and `src/W.jsonl` are two journals, and joining
	// their parts through `path` would make them one and mark only one of the two.
	for (const key of keys) {
		const target = `${to}${key.startsWith(from) ? key.slice(from.length) : path.sep + path.basename(key)}`;
		const mark: UncopiedJournalMark = { type: "uncopied-journal", copyId, cause: "missing-journal", source: key };
		try {
			if (await storage.exists(target)) {
				if (storage instanceof FileSessionStorage && !(await fs.promises.stat(target)).isFile()) {
					unmarked.push(target);
				}
				continue;
			}
			// Reserving the identity first lets readers find it as soon as the empty journal appears.
			const sidecar = `${target}.uncopied`;
			const content = `${JSON.stringify(mark)}\n`;
			const identity = await createUncopiedMark(storage, sidecar, content);
			if (identity === "failed" || (identity === "taken" && !(await holdsUncopiedMark(storage, sidecar, mark)))) {
				unmarked.push(target);
				continue;
			}
			if ((await createUncopiedMark(storage, target, "")) === "failed") {
				unmarked.push(target);
			}
		} catch (err) {
			logger.debug("Uncopied session journal not marked", { target, error: toError(err).message });
			unmarked.push(target);
		}
	}
	for (const directory of unread) {
		const target = await markUnreadDirectory(storage, to, directory, from, copyId);
		if (target !== undefined) unmarked.push(target);
	}
	return { unmarked };
}

/** The absence precondition protects the journal of a writer that reached this name first. */
async function createUncopiedMark(
	storage: SessionStorage,
	target: string,
	content: string,
): Promise<"made" | "taken" | "failed"> {
	try {
		await storage.writeTextAtomic(target, content, { expectedSize: null });
		return "made";
	} catch (err) {
		if (err instanceof SessionWriteConflictError || isEexist(err)) {
			if (storage instanceof FileSessionStorage) {
				// A filesystem collision can be in a parent or at a non-file leaf.
				try {
					if ((await fs.promises.stat(target)).isFile()) return "taken";
				} catch (error) {
					if (!isMissingDirectory(error)) {
						logger.debug("Uncopied journal collision not inspected", { target, error: toError(error).message });
					}
				}
			} else if (err instanceof SessionWriteConflictError) {
				return "taken";
			}
		}
		logger.debug("Uncopied session journal not marked", { target, error: toError(err).message });
		return "failed";
	}
}

async function holdsUncopiedMark(storage: SessionStorage, target: string, mark: UncopiedJournalMark): Promise<boolean> {
	const byteLength = Buffer.byteLength(JSON.stringify(mark)) + 1;
	try {
		const [body] = await storage.readTextSlices(target, byteLength + 1, 0);
		if (Buffer.byteLength(body) !== byteLength) return false;
		const existing = JSON.parse(body) as Partial<UncopiedJournalMark> | null;
		return (
			existing?.type === mark.type &&
			existing.cause === mark.cause &&
			existing.source === mark.source &&
			typeof existing.copyId === "string" &&
			existing.copyId.length === mark.copyId.length
		);
	} catch (err) {
		if (isEnoent(err) || err instanceof SyntaxError) return false;
		throw err;
	}
}

/** The most of a mark {@link isUncopiedJournalOf} reads: a mark is one JSON line that names one key. */
const UNCOPIED_MARK_READ_BYTES = 64 * 1024;

/**
 * Whether `journal` is the empty journal a copy of a session's tree left where it could not copy the journal at
 * `source` ({@link markUncopiedJournals}): the mark beside it (`<journal>.uncopied`) names `source`. Such a journal
 * holds no session: it is that copy, pending, and the writer of `source` may fill it.
 */
export async function isUncopiedJournalOf(storage: SessionStorage, journal: string, source: string): Promise<boolean> {
	const sidecar = `${journal}.uncopied`;
	try {
		await storage.refresh?.({ paths: [sidecar] });
		const [body] = await storage.readTextSlices(sidecar, UNCOPIED_MARK_READ_BYTES, 0);
		const mark = JSON.parse(body) as Partial<UncopiedJournalMark> | null;
		return (
			mark?.type === "uncopied-journal" &&
			mark.cause === "missing-journal" &&
			typeof mark.source === "string" &&
			path.resolve(mark.source) === path.resolve(source)
		);
	} catch (err) {
		if (isEnoent(err) || err instanceof SyntaxError) return false;
		throw err;
	}
}

/**
 * Reuse a marker for the same source and leave other journals where they are. The mark takes a name derived from
 * `directory` (the source it stands for), never a journal's own name.
 */
async function markUnreadDirectory(
	storage: SessionStorage,
	to: string,
	directory: string,
	from: string,
	copyId: string,
	cause: UncopiedJournalMark["cause"] = "unreadable-directory",
): Promise<string | undefined> {
	const stem = `uncopied-${(Bun.hash.crc32(directory) >>> 0).toString(16).padStart(8, "0")}`;
	const mark: UncopiedJournalMark = {
		type: "uncopied-journal",
		copyId,
		cause,
		source: directory,
	};
	const content = `${JSON.stringify(mark)}\n`;
	// The key the store keeps beside `to` as `to` spells it (artifactKey): `path.join` would re-spell a keyed store's
	// directory and put the mark in another key's tree.
	let last = artifactKey(storage, to, `${stem}.jsonl`);
	for (let n = 0; n < UNREAD_MARK_TRIES; n++) {
		const target = artifactKey(storage, to, `${n === 0 ? stem : `${stem}-${n}`}.jsonl`);
		last = target;
		const made = await createUncopiedMark(storage, target, content);
		if (made === "made") return undefined;
		if (made === "failed") return target;
		try {
			if (await holdsUncopiedMark(storage, target, mark)) return undefined;
		} catch (err) {
			logger.warn("Uncopied mark candidate not read", { target, error: toError(err).message });
		}
	}
	// Every name this directory's mark could take is held by a journal of its own. Say so: a loss nothing marks is
	// the outcome this exists to prevent, and the reader of the log is the only one left to tell.
	logger.warn("A session journal tree lost journals that could not be marked", { from, to, directory });
	return last;
}

/**
 * Mark, in the directory `to`, a journal at `source` that a fenced carry could not place there. The mark takes the
 * derived name an unreadable directory's mark takes ({@link markUnreadDirectory}), never the journal's own: the
 * carry publishes only where its destination holds nothing, so its next pass must still find that name empty. The
 * mark publishes no spend summary, so the tree reads incomplete until a reader sees it. Returns the name the mark
 * could not take, else undefined.
 */
export function markUncarriedJournal(storage: SessionStorage, to: string, source: string): Promise<string | undefined> {
	return markUnreadDirectory(storage, to, source, path.dirname(source), crypto.randomUUID(), "missing-journal");
}

/**
 * Each journal `storage` holds under `root`, at any depth, as the store spells it, into `keys`; each directory it
 * could not list into `unread`. The same listing the status line reads, so what it cannot see here it cannot see
 * there either.
 */
function listStoredJournals(
	storage: SessionStorage,
	root: string,
	directory: string,
	keys: string[],
	unread: string[],
): void {
	let files: string[];
	let dirs: string[];
	try {
		files = storage.listFilesSync(directory, "*.jsonl");
		dirs = storage.listDirsSync(directory);
	} catch (err) {
		unread.push(directory);
		logger.debug("Session journal directory not listed while marking", { directory, error: toError(err).message });
		return;
	}
	keys.push(...files);
	for (const name of dirs) listStoredJournals(storage, root, `${directory}${path.sep}${name}`, keys, unread);
}

/** How many derived names a mark tries before it reports that it cannot be made. */
const UNREAD_MARK_TRIES = 64;

/**
 * `fs.cp`'s filter for a tree whose journals {@link copyTreeJournals} copies: everything but a journal file and a
 * journal's sidecar. A sidecar copied verbatim names the source's file, so it is worth nothing at the destination,
 * and beside a journal the copy skipped it would be a stray file nothing ever removes; every sidecar the
 * destination gets is written by the journal copy, for the bytes it put there.
 */
export function notJournalOrSidecar(source: string): boolean {
	const name = path.basename(source);
	// A lockfile copied from a live source would make the destination wait for the source's process.
	if (name.startsWith(".") && (name.endsWith(".jsonl.lock") || name.endsWith(".jsonl.lock.os"))) {
		return !fs.lstatSync(source, { throwIfNoEntry: false })?.isFile();
	}
	return journalKind(source) === "other";
}

/** Call `visit` with each `.jsonl` file under `root`, at any depth, with its path relative to `root`. */
async function walkTreeJournals(
	root: string,
	prefix: string,
	visit: (rel: string, file: string) => void,
	unread?: string[],
): Promise<void> {
	let entries: fs.Dirent[];
	try {
		entries = await fsp.readdir(path.join(root, prefix), { withFileTypes: true });
	} catch (err) {
		// A directory this walk could not read holds journals it will not copy: the caller is told rather than
		// left to infer a complete tree from a silent walk.
		unread?.push(`${path.join(root, prefix)}: ${toError(err).message}`);
		return;
	}
	for (const entry of entries) {
		const rel = prefix ? path.join(prefix, entry.name) : entry.name;
		const file = path.join(root, rel);
		// The same question the filter asks, so the two stay complements even where a directory entry carries no
		// type (`DT_UNKNOWN`): a journal is a regular file whose name ends in `.jsonl`, and anything else is the
		// caller's copy to make.
		if (journalKind(file) === "journal") visit(rel, file);
		else if (entry.isDirectory() || fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory() === true) {
			await walkTreeJournals(root, rel, visit, unread);
		}
	}
}

class FileSessionStorageWriter implements SessionStorageWriter {
	#fd: number;
	/** Identity of the file `#fd` is open on: fixed for the descriptor's lifetime, so read once per descriptor. */
	#heldIdentity: { ino: bigint; dev: bigint } | undefined;
	#fpath: string;
	#publishLock: ((append: () => void, landed: () => boolean) => void) | undefined;
	#closed = false;
	#error: Error | undefined;
	#onError: ((err: Error) => void) | undefined;
	/**
	 * Whether this writer reopened the session path onto a file that replaced the one it opened, or met a write to its
	 * file by another writer (a change time this process did not leave, {@link noteOwnChange}): the entries a spend
	 * summary counts are then not known to be the file's, so it publishes none.
	 */
	#reopened = false;

	constructor(
		fpath: string,
		options?: {
			flags?: "a" | "w";
			onError?: (err: Error) => void;
			publishLock?: (append: () => void, landed: () => boolean) => void;
		},
	) {
		this.#fpath = fpath;
		this.#publishLock = options?.publishLock;
		this.#onError = options?.onError;
		const flags = options?.flags ?? "a";
		// Open file once, keep fd for lifetime
		this.#fd = fs.openSync(
			fpath,
			SESSION_WRITE_FLAGS | (flags === "w" ? fs.constants.O_TRUNC : fs.constants.O_APPEND),
		);
		// Register for cleanup if abandoned without close()
		writerRegistry.register(this, this.#fd, this);
		// The file as this writer found it: a write by another writer after this moves its change time.
		noteOwnChange(fpath, fs.fstatSync(this.#fd, { bigint: true }));
	}

	#heldFile(): { ino: bigint; dev: bigint } {
		if (!this.#heldIdentity) {
			const held = fs.fstatSync(this.#fd, { bigint: true });
			this.#heldIdentity = { ino: held.ino, dev: held.dev };
		}
		return this.#heldIdentity;
	}

	/**
	 * A publish that renamed a fresh file over the session path leaves this
	 * writer's descriptor on the orphaned previous inode, where the append would
	 * be silently lost. Under the publish lock no cooperating replacement can
	 * interleave, so re-open the live path when its identity changed.
	 *
	 * Returns the size of the descriptor the next write appends to: while the
	 * path still names the held file, the one path identity read serves both the
	 * identity check and the append rollback point.
	 */
	#reopenIfReplaced(): number {
		const held = this.#heldFile();
		const live = statPathByHandle(this.#fpath);
		if (!live) return fs.fstatSync(this.#fd).size;
		if (live.ino === held.ino && live.dev === held.dev) return Number(live.size);
		const nextFd = fs.openSync(this.#fpath, SESSION_WRITE_FLAGS | fs.constants.O_APPEND);
		writerRegistry.unregister(this);
		try {
			fs.closeSync(this.#fd);
		} catch {
			// Replacing the descriptor abandoned the old one; nothing else to do.
		}
		this.#fd = nextFd;
		this.#heldIdentity = undefined;
		this.#reopened = true;
		writerRegistry.register(this, nextFd, this);
		const next = fs.fstatSync(nextFd, { bigint: true });
		this.#heldIdentity = { ino: next.ino, dev: next.dev };
		return Number(next.size);
	}

	/**
	 * Whether the descriptor the last append wrote through is still the file the
	 * session path names. A vanished path counts as landed: nothing replaced it,
	 * and `#reopenIfReplaced` would append to the same descriptor again.
	 */
	#holdsLivePath(): boolean {
		const held = this.#heldFile();
		const live = statPathByHandle(this.#fpath);
		if (!live) return true;
		return live.ino === held.ino && live.dev === held.dev;
	}

	#recordError(err: unknown): Error {
		const error = toError(err);
		if (!this.#error) this.#error = error;
		this.#onError?.(error);
		return error;
	}

	/** Append `line` at the end of the held descriptor, rolling back to `originalSize` on failure. */
	#writeNow(line: string, originalSize: number): void {
		const buf = Buffer.from(line, "utf-8");
		let offset = 0;
		try {
			while (offset < buf.length) {
				const written = fs.writeSync(this.#fd, buf, offset, buf.length - offset);
				if (written === 0) {
					throw new Error("Short write");
				}
				offset += written;
			}
		} catch (writeError) {
			try {
				fs.ftruncateSync(this.#fd, originalSize);
			} catch (rollbackError) {
				// Windows refuses ftruncate on an O_APPEND handle. Reopen without
				// O_APPEND and verify its identity before rolling back: the path may
				// now name a different session file after an external replacement.
				try {
					const rollbackFd = fs.openSync(this.#fpath, "r+");
					try {
						const original = fs.fstatSync(this.#fd);
						const current = fs.fstatSync(rollbackFd);
						if (original.dev !== current.dev || original.ino !== current.ino) {
							throw new Error("Session file was replaced before append rollback");
						}
						fs.ftruncateSync(rollbackFd, originalSize);
					} finally {
						fs.closeSync(rollbackFd);
					}
				} catch (pathRollbackError) {
					// Keep the write failure visible in the message.
					throw new AggregateError(
						[toError(writeError), toError(rollbackError), toError(pathRollbackError)],
						`Session append failed and its partial bytes could not be rolled back: ${toError(writeError).message}`,
					);
				}
			}
			throw writeError;
		}
	}

	/**
	 * Publish `spend` in the journal's sidecar ({@link spendSidecarPath}), right after the line it goes with: bound to
	 * the state of the file this writer's descriptor holds ({@link SpendFileIdentity}, its `fstat` now), and only where
	 * that file's length before the line plus the line (`landed`) and its length now are the length the writer counted,
	 * and this writer never reopened onto a replacement. One positioned write of the whole fixed-length sidecar: a
	 * reader of a torn one finds its crc failing. A failure leaves a sidecar that names another state, so the journal's
	 * spend reads as unknown; the append stands.
	 */
	#publishSpend(spend: SessionSpend, landed: number): void {
		if (this.#reopened || landed !== spend.size) return;
		const sidecar = spendSidecarPath(this.#fpath);
		try {
			const state = fs.fstatSync(this.#fd, { bigint: true });
			if (state.size !== BigInt(spend.size)) return;
			const text = encodeSpendSidecar(spend.cost, state);
			if (text !== undefined) writeSpendSidecar(sidecar, text);
		} catch (err) {
			logger.debug("Session spend summary not published", { sidecar, error: toError(err).message });
		}
	}

	appendSync(line: string, spend?: SessionSpend): void {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
		// Write in-body so software crash after the call still sees the entry.
		// Microtask batching used to leave completed transcript lines only in
		// memory until the next event-loop turn; process crash then lost every
		// post-checkpoint event. flush/flushSync remain no-op drains (no fsync).
		// The publish lock serializes the append against a concurrent rewrite's
		// check-then-rename, which would otherwise erase the appended turn; the
		// spend summary is published under the same lock.
		const append = (before: number): void => {
			// A change time this process did not leave: another writer wrote the file since this process last did.
			const own = ownJournalChanges.get(path.resolve(this.#fpath));
			if (own === undefined || fs.fstatSync(this.#fd, { bigint: true }).ctimeNs !== own) this.#reopened = true;
			this.#writeNow(line, before);
			if (spend) this.#publishSpend(spend, before + Buffer.byteLength(line, "utf-8"));
			noteOwnChange(this.#fpath, fs.fstatSync(this.#fd, { bigint: true }));
		};
		try {
			if (this.#publishLock) {
				this.#publishLock(
					() => append(this.#reopenIfReplaced()),
					() => this.#holdsLivePath(),
				);
			} else {
				append(fs.fstatSync(this.#fd).size);
			}
		} catch (err) {
			throw this.#recordError(err);
		}
	}

	async append(line: string, spend?: SessionSpend): Promise<void> {
		this.appendSync(line, spend);
	}

	async flush(): Promise<void> {
		if (this.#error) throw this.#error;
	}

	flushSync(): void {
		if (this.#error) throw this.#error;
	}

	isOpen(): boolean {
		return !this.#closed;
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		// Unregister from finalization - we're closing properly
		writerRegistry.unregister(this);
		try {
			fs.closeSync(this.#fd);
		} catch {
			// Ignore close errors
		}
		if (this.#error) throw this.#error;
	}

	getError(): Error | undefined {
		return this.#error;
	}
}

/**
 * Cross-process publish serialization for the file backend. The guard-then-
 * rename sequence in `writeTextSync`/`writeTextAtomic` is synchronous (no
 * in-process interleave is possible), but a second terminal runs in another
 * process: without a shared lock its append can land between our freshness
 * check and our rename, and the rename then erases it.
 *
 * Exclusion comes in two layers. The outer layer is a process-owned OS gate
 * held from before the lockfile claim until after release: the kernel
 * reclaims it on process exit (including SIGKILL), so no wall-clock age
 * heuristic decides liveness and no unlink races ownership (F2). The inner
 * layer is the lockfile protocol below, kept so writers on a previous
 * binary still interoperate through the same file they always have; among
 * current writers the gate serializes the whole claim, which also closes
 * the two-reclaimer unlink race (rJDh). Against a previous-binary peer the
 * protocol degrades to its released semantics, documented on the steal
 * path. Appends claim the lockfile only when a previous-binary publisher
 * can be in flight (see `#withAppendLock`), so a transcript line does not
 * create and unlink a file beside the session. The window that remains is
 * non-cooperating writers (plain editors), against which the size check
 * still fails closed whenever the skew is detectable.
 *
 * The region is held for microseconds and never yields, so in-process
 * contention is impossible; cross-process contention fails closed after a
 * short bounded wait instead of blocking the turn loop.
 */
const SESSION_PUBLISH_LOCK_WAIT_MS = 500;
const SESSION_PUBLISH_LOCK_POLL_MS = 2;

const publishLockSleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
	if ("sleepSync" in Bun && typeof Bun.sleepSync === "function") {
		Bun.sleepSync(ms);
		return;
	}
	Atomics.wait(publishLockSleepBuffer, 0, 0, ms);
}

function publishLockPid(content: string): number | undefined {
	const match = /^(\d+):(\d+)\s*$/.exec(content);
	if (!match) return undefined;
	const pid = Number.parseInt(match[1], 10);
	return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * This process's ownership leases by session id, shared by every
 * `FileSessionStorage` instance: one lease per session, so this process only
 * ever contends with other processes for it. The OS reclaims a lease when its
 * process exits, so a crashed owner never blocks a later claim.
 *
 * `writers` counts the holders that append to the journal while they hold it
 * (see {@link SessionClaimOptions.writer}), and `writerPath` is the file that
 * writer appends to. The lease is shared, the writer slot is not: one journal
 * has one writer in this process, exactly as it has one across processes.
 */
interface SessionLease {
	lease: FileLockHandle;
	holders: number;
	writers: number;
	writerPath?: string;
}

const sessionLeases = new Map<string, SessionLease>();
const unverifiedSessionRelease = () => {};

/** Bounded writer history. An unknown path or a change that aged out cannot prove a tree unchanged. */
export class SessionWriterChanges {
	readonly #recent: ({ before?: string; after?: string } | undefined)[] = Array.from({ length: 64 });
	#generation = 0;

	get generation(): number {
		return this.#generation;
	}

	record(before?: string, after?: string): void {
		this.#recent[this.#generation++ % this.#recent.length] =
			before || after ? { before: before && path.resolve(before), after: after && path.resolve(after) } : undefined;
	}

	affectsSince(since: number, belongs: (file: string) => boolean): boolean {
		if (this.#generation - since > this.#recent.length) return true;
		for (let at = since; at < this.#generation; at++) {
			const change = this.#recent[at % this.#recent.length];
			if (!change || (change.before && belongs(change.before)) || (change.after && belongs(change.after)))
				return true;
		}
		return false;
	}
}

export const localSessionWriterChanges = new SessionWriterChanges();

/**
 * A count that changes whenever a holder in this process starts or stops
 * writing a session journal, or moves its writer to another file: every
 * change here to what {@link sessionJournalLiveness} answers. A cache built
 * from those answers is stale once the count has moved since it was built.
 */
export function sessionWriterClaimGeneration(): number {
	return localSessionWriterChanges.generation;
}

const writerClaimListeners = new Set<(before?: string, after?: string) => void>();

/**
 * Call `listener` after a holder here stops writing a journal or moves its
 * writer to another file, once the lease is settled: the changes that can
 * make a journal free for a roster to offer. A subagent worker forwards them
 * to the main thread, whose roster cannot see this thread's leases; a journal
 * a worker starts writing is held for main either way, so a claim is not
 * reported. A listener that throws is logged and changes nothing here.
 * Returns the unsubscribe.
 */
export function onSessionWriterRelease(listener: (before?: string, after?: string) => void): () => void {
	writerClaimListeners.add(listener);
	return () => writerClaimListeners.delete(listener);
}

function notifyWriterClaimChange(before: string | undefined, after?: string): void {
	if (writerClaimListeners.size === 0) return;
	const priorFile = before && path.resolve(before);
	const nextFile = after && path.resolve(after);
	for (const listener of writerClaimListeners) {
		try {
			listener(priorFile, nextFile);
		} catch (err) {
			// A lost report leaves another thread's roster blind to this change.
			logger.warn("Session writer change listener failed", { error: toError(err).message });
		}
	}
}

const TEST_SESSION_OWNERS_DIR_ENV = "PI_TEST_SESSION_OWNERS_DIR";

/**
 * A test run never touches the real state dir for session ownership leases:
 * bun test processes use one per-user directory in the OS temp dir. It is
 * exported when this module loads, before a test can spawn an omp process,
 * so spawned processes meet the same leases. Session ids are unique, so
 * concurrent test processes can share it, and it is reused across runs (bun
 * test fires no exit hook to remove it).
 */
function testSessionOwnersDir(): string | undefined {
	const exported = process.env[TEST_SESSION_OWNERS_DIR_ENV];
	if (exported || !isBunTestRuntime()) return exported;
	const uid = typeof process.getuid === "function" ? process.getuid() : os.userInfo().username;
	const dir = path.join(os.tmpdir(), `omp-test-session-owners-${uid}`);
	process.env[TEST_SESSION_OWNERS_DIR_ENV] = dir;
	return dir;
}
testSessionOwnersDir();

function sessionOwnersDir(): string {
	return testSessionOwnersDir() ?? getSessionOwnersDir();
}

/** Bytes read to find a header: the title slot plus a header line fit well inside. */
export const SESSION_HEADER_PREFIX_BYTES = 64 * 1024;

/**
 * The session id in the header at the start of `prefix` (past the title
 * slot), or `undefined` when the prefix holds no complete session header.
 */
export function sessionHeaderIdInPrefix(prefix: string): string | undefined {
	if (parseTitleSlotFromContent(prefix)) prefix = prefix.slice(prefix.indexOf("\n") + 1);
	const end = prefix.indexOf("\n");
	if (end === -1) return undefined;
	return sessionHeaderLineRecord(prefix.slice(0, end))?.id;
}

/** A session header line, parsed: a JSON object whose `type` is "session" and whose `id` is a string. */
export type SessionHeaderRecord = Record<string, unknown> & { type: "session"; id: string };

/** A session header line (without its newline), parsed, or `undefined` when it is no session header. */
function sessionHeaderLineRecord(line: string): SessionHeaderRecord | undefined {
	try {
		const entry: unknown = JSON.parse(line);
		if (entry && typeof entry === "object" && "type" in entry && entry.type === "session" && "id" in entry) {
			return typeof entry.id === "string" ? (entry as SessionHeaderRecord) : undefined;
		}
	} catch {}
	return undefined;
}

/**
 * Most characters (UTF-16 code units) of an id that gets an id row: the
 * store's own cap, the same on every engine and on Redis, so no id row
 * depends on the engine. MySQL's `session_id` column is `VARCHAR(255)` to
 * hold it. A header that names a longer id gets no row in any store.
 */
export const MAX_STORED_SESSION_ID_CHARS = 255;

/**
 * `id` as an id table holds it and an id read looks it up: its ASCII letters
 * in lower case, every other character as it is, so Redis's scripts, whose
 * `string.lower` folds ASCII alone, fold an id as SQL storage does.
 */
export function sessionIdKey(id: string): string {
	return id.replace(/[A-Z]+/g, letters => letters.toLowerCase());
}

/**
 * The key of `id`'s rows ({@link sessionIdKey}), or `undefined` for an id
 * that gets no row: an empty one, one longer than
 * {@link MAX_STORED_SESSION_ID_CHARS}, and one that some store cannot hold
 * as it is, with a U+0000 (PostgreSQL's `text` refuses it) or a lone
 * surrogate (UTF-8 has no form for it). A file whose header names such an id
 * is stored as it is with no id table.
 */
export function sessionIdRowKey(id: string): string | undefined {
	if (id === "" || id.length > MAX_STORED_SESSION_ID_CHARS || id.includes("\0") || !id.isWellFormed()) {
		return undefined;
	}
	return sessionIdKey(id);
}

/**
 * Most levels of arrays and objects a header line may nest and still give
 * its file an id row: the cap of `cjson`, which Redis's scripts decode a
 * header with (its `decode_max_depth`, a line nested deeper fails to decode
 * there), and so the cap of every store.
 */
export const MAX_SESSION_HEADER_NESTING = 1000;

/**
 * Whether the arrays and objects of `line`, a JSON text, nest at most
 * {@link MAX_SESSION_HEADER_NESTING} levels: brackets counted outside its
 * strings. A line too short to hold more opening brackets is not scanned.
 */
function nestsWithinCap(line: string): boolean {
	if (line.length <= MAX_SESSION_HEADER_NESTING) return true;
	let depth = 0;
	let inString = false;
	for (let at = 0; at < line.length; at++) {
		const code = line.charCodeAt(at);
		if (inString) {
			// A backslash escapes the next character: an escaped quote does not end the string.
			if (code === 0x5c) at++;
			else if (code === 0x22) inString = false;
		} else if (code === 0x22) inString = true;
		else if (code === 0x5b || code === 0x7b) {
			if (++depth > MAX_SESSION_HEADER_NESTING) return false;
		} else if (code === 0x5d || code === 0x7d) depth--;
	}
	return true;
}

/**
 * The stored session header of a file whose bytes start with `head`, by the
 * id row rule ({@link storedSessionHeader}): the header line, parsed, and the
 * title slot before it, if any. `undefined` while `head` holds no whole
 * header line within the window. `header` is `undefined` when the line is no
 * session header (not a JSON object whose `type` is "session" with a string
 * `id`) or nests its arrays and objects past the cap. The one parser of the
 * stored header: the id rows, and every lookup or continuation search that
 * decides which file opens, read a header by it.
 */
export function storedSessionHeaderRecord(
	head: string,
): { header: SessionHeaderRecord | undefined; slot: SessionTitleSlotEntry | undefined } | undefined {
	// A character takes a byte at least, so the window's bytes lie within its first that many characters.
	const cut = head.length > SESSION_HEADER_PREFIX_BYTES ? head.slice(0, SESSION_HEADER_PREFIX_BYTES) : head;
	const window = cut.isWellFormed() ? cut : cut.toWellFormed();
	const first = window.indexOf("\n");
	if (first === -1) return undefined;
	const firstLine = window.slice(0, first);
	const slot = nestsWithinCap(firstLine) ? parseTitleSlotLine(firstLine) : undefined;
	const start = slot ? first + 1 : 0;
	const end = start === 0 ? first : window.indexOf("\n", start);
	if (end === -1) return undefined;
	// A character takes at most 3 bytes (a surrogate pair 4 for its two), so a short head needs no count.
	if (
		3 * (end + 1) > SESSION_HEADER_PREFIX_BYTES &&
		Buffer.byteLength(window.slice(0, end + 1)) > SESSION_HEADER_PREFIX_BYTES
	) {
		return undefined;
	}
	const line = window.slice(start, end);
	return { header: nestsWithinCap(line) ? sessionHeaderLineRecord(line) : undefined, slot };
}

/**
 * The id row rule, one helper for every store and every path that sets a
 * file's bytes (a full or streamed write, an append, a batch of appends):
 * what the id table (SQL storage's `<table>_ids`, Redis storage's
 * `<prefix>ids`) holds for a file whose bytes start with `head`. The header
 * line is the file's first line, or its second when the first is a title
 * slot ({@link parseTitleSlotLine}); only that line is read for the id, so
 * the title slot's text never decides the row. The line counts only when its
 * newline lies within the file's first {@link SESSION_HEADER_PREFIX_BYTES}
 * bytes of UTF-8, measured as the stores measure offsets (`readSessionHeaderId`
 * reads further, up to 1 MiB, so a longer header line is read there but gets
 * no row). `undefined` while `head` holds no such whole line: it is cut
 * short, or ends past that window. Else the row the file gets: the key of the
 * id the line names ({@link sessionIdRowKey}), or no id when the line names
 * none or one that gets no row, or nests its arrays and objects more than
 * {@link MAX_SESSION_HEADER_NESTING} levels deep (a first line nested that
 * deep is no title slot either). The rule reads the bytes the stores hold,
 * not the text a writer passed: UTF-8 has no form for a lone surrogate,
 * which every store writes as U+FFFD, so it reads one as U+FFFD too, and a
 * full write, a streamed one and an append of the same text give one row.
 * Redis's scripts read the bytes they hold by the same rule (`HEADER` in
 * `redis-session-storage.ts`). The header is read by
 * {@link storedSessionHeaderRecord}.
 */
export function storedSessionHeader(head: string): { id: string | undefined } | undefined {
	const stored = storedSessionHeaderRecord(head);
	if (stored === undefined) return undefined;
	const id = stored.header?.id;
	return { id: id === undefined ? undefined : sessionIdRowKey(id) };
}

/**
 * The id a store's id table holds for a file whose bytes start with `head`
 * ({@link storedSessionHeader}); `undefined` when the file gets no row.
 */
export function storedSessionId(head: string): string | undefined {
	return storedSessionHeader(head)?.id;
}

/**
 * The session id the header of a stored journal whose bytes start with `head` names
 * ({@link storedSessionHeaderRecord}, the id as written, of any length), when it names another session than
 * `sessionId` (their {@link sessionIdKey}s differ); `undefined` when it names this one, or no header can be read
 * within the window: a write checked by size alone then. Checks a write of one session against another installed
 * at its path, inside the store's lock or transaction, from the bytes the store holds.
 */
export function storedHeaderNamesAnotherSession(head: string, sessionId: string | undefined): string | undefined {
	if (sessionId === undefined) return undefined;
	const stored = storedSessionHeaderRecord(head)?.header?.id;
	return stored !== undefined && sessionIdKey(stored) !== sessionIdKey(sessionId) ? stored : undefined;
}

/** A canonical session id whose every digit is 0: the tail that completes a prefix for {@link isCanonicalSessionIdPrefix}. */
const CANONICAL_ID_TEMPLATE = "00000000-0000-0000-0000-000000000000";

/**
 * Whether `prefix` is a prefix, of one character or more, of a canonical
 * session id ({@link CANONICAL_SESSION_ID_RE}): lower-case hex digits, with a
 * hyphen where a canonical id has one and nowhere else.
 */
export function isCanonicalSessionIdPrefix(prefix: string): boolean {
	return (
		prefix.length > 0 &&
		prefix.length <= CANONICAL_ID_TEMPLATE.length &&
		CANONICAL_SESSION_ID_RE.test(prefix + CANONICAL_ID_TEMPLATE.slice(prefix.length))
	);
}

/**
 * The upper bound, not included, of a key range that holds every id starting
 * with `prefix`, a {@link isCanonicalSessionIdPrefix}: `prefix` without its
 * trailing `f`s and hyphens, its last hex digit raised by one (`9` to `a`).
 * The bound is lower-case hex with hyphens only where a canonical id has them,
 * so code-point order and a locale such as `en_US.UTF-8`, which ignores a
 * hyphen at its first level, order canonical ids against it alike.
 * `undefined` when `prefix` holds only `f`s and hyphens: its range has no
 * upper bound.
 */
export function canonicalSessionIdPrefixEnd(prefix: string): string | undefined {
	let end = prefix.length;
	while (end > 0 && (prefix[end - 1] === "f" || prefix[end - 1] === "-")) end--;
	if (end === 0) return undefined;
	const last = prefix.charCodeAt(end - 1);
	return prefix.slice(0, end - 1) + (last === 0x39 ? "a" : String.fromCharCode(last + 1));
}

/**
 * Bytes read first. The title slot is a fixed 256 and an ordinary header line
 * is a few hundred more, so this answers every realistic file in one small
 * read; a header line longer than this falls back to the bound above. The
 * roster scan asks this of every transcript it meets, so the difference is a
 * whole scan's worth of decoding.
 */
const SESSION_HEADER_FIRST_READ_BYTES = 8 * 1024;

/** Reused across calls: reading a header never yields, so one buffer serves every read. */
const sessionHeaderBuffer = Buffer.allocUnsafe(SESSION_HEADER_PREFIX_BYTES);

/**
 * The session id in the header of the file at `sessionPath`, read
 * synchronously from a bounded prefix (past the title slot), or `undefined`
 * when there is no readable file or no header in that prefix.
 */
function readSessionHeaderIdSync(sessionPath: string): string | undefined {
	try {
		const fd = fs.openSync(sessionPath, "r");
		try {
			const read = fs.readSync(fd, sessionHeaderBuffer, 0, SESSION_HEADER_FIRST_READ_BYTES, 0);
			const id = sessionHeaderIdInPrefix(sessionHeaderBuffer.toString("utf8", 0, read));
			// Only a file whose header line did not fit is read again.
			if (id !== undefined || read < SESSION_HEADER_FIRST_READ_BYTES) return id;
			const full = fs.readSync(fd, sessionHeaderBuffer, 0, SESSION_HEADER_PREFIX_BYTES, 0);
			return sessionHeaderIdInPrefix(sessionHeaderBuffer.toString("utf8", 0, full));
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

/**
 * Whether both paths name one file: the same journal reached through a
 * symlinked session directory, a `--session-dir` that points into the same
 * tree, or a hard link. Path equality answers the usual case, the inode pair
 * the rest. A copy of a journal is a different file however much content it
 * shares, so this — not {@link sessionJournalLiveness}, which is keyed by the
 * session id both copies carry — is the test for "the journal that session is
 * writing".
 */
export function isSameJournalFile(sessionPath: string, otherPath: string): boolean {
	if (path.resolve(sessionPath) === path.resolve(otherPath)) return true;
	try {
		const here = fs.statSync(sessionPath);
		const there = fs.statSync(otherPath);
		return here.ino === there.ino && here.dev === there.dev;
	} catch {
		return false;
	}
}

/**
 * Where the agent loop that writes a journal runs: nowhere (`free`), in this
 * process on this very file (`here`), in this process on another file that
 * carries the same session id (`copy`), or in another omp process
 * (`elsewhere`).
 */
export type SessionJournalLiveness = "free" | "here" | "copy" | "elsewhere";

/**
 * Whether a live agent loop writes the session in the journal at
 * `sessionPath`, and where it runs. A `free` journal is a parked transcript:
 * it can be reopened, revived, and offered to peers as revivable. Anything
 * else belongs to a running session, so a registry ref derived from it would
 * offer a running agent as a revivable transcript.
 *
 * Keyed by the session id in the header — the identity the ownership lease
 * uses — so one journal reached through a symlink, a hard link, or after a
 * move gives one answer. A plain copy of a live journal carries that same id,
 * so it reads as live too; `copy` separates it from the journal this process
 * actually writes, which `here` names, because only the latter is a session
 * running here. Across processes the lease carries no path, so a copy of a
 * journal another process runs is `elsewhere` like the original: nothing may
 * run a second loop under a session id while the first loop holds it.
 */
export function sessionJournalLiveness(sessionPath: string): SessionJournalLiveness {
	const id = readSessionHeaderIdSync(sessionPath);
	if (id === undefined) return "free";
	const held = sessionLeases.get(id);
	// This process holds the lease. Only a writer is an agent loop appending to
	// the journal — a transfer guard or a collab replica claim is not — and the
	// lock below answers "held" for this process's own lease anyway.
	if (held) {
		if (held.writers === 0) return "free";
		return held.writerPath !== undefined && isSameJournalFile(held.writerPath, sessionPath) ? "here" : "copy";
	}
	// Asked without taking the lease: a probe that took it would make a
	// concurrent claim in another process fail, and it created and locked a
	// sidecar in the owners directory for every journal it met — 62,891 of them
	// on one box, and most of a roster scan's time (about 90 s for 2,400
	// transcripts). Where the lock cannot be queried (Android), take it. On
	// Windows the lease is a named mutex with no sidecar, and the query lists
	// every named object on each call, so take it there too.
	const leaseHeld = process.platform === "win32" ? null : isSessionLeaseHeld(id);
	if (leaseHeld !== null) return leaseHeld ? "elsewhere" : "free";
	let lease: FileLockHandle | null;
	try {
		lease = tryAcquireSessionLease(id);
	} catch (err) {
		// A lock this process cannot probe says nothing about the journal: keep
		// the answer every caller had before the probe existed rather than hide
		// a transcript behind a broken lock directory.
		logger.debug("Session ownership lease probe failed", { sessionPath, error: toError(err).message });
		return "free";
	}
	if (!lease) return "elsewhere";
	lease.release();
	return "free";
}

/**
 * The lock path of a session's ownership lease, shared by every acquirer and
 * prober so they cannot disagree on the name. Keyed by the session id from the
 * journal's header, not by the file's path, so every process that reaches the
 * journal (through a symlink, a hard link, or after a move) meets the same
 * lease. Ids read from a file are untrusted: anything but a plain token is
 * hashed so it cannot name a path outside the directory.
 */
function sessionLeasePath(sessionId: string, createDir: boolean): string {
	const name = /^[A-Za-z0-9_-]{1,128}$/.test(sessionId)
		? sessionId
		: `h-${Bun.hash.wyhash(sessionId).toString(16).padStart(16, "0")}`;
	const dir = sessionOwnersDir();
	// Windows (named mutex) locks never touch the filesystem; elsewhere the lock
	// is a sidecar in that directory. The sidecars are empty and never removed:
	// unlinking a lock file can split one lease between a holder of the old inode
	// and a creator of a new one.
	if (process.platform !== "win32") {
		if (createDir) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		// The test-run dir sits in the shared OS temp dir, where another local
		// user could pre-create it or plant a symlink: refuse anything but a
		// directory this user owns that nobody else can enter. A probe of a
		// directory nobody created yet still goes to the lock, which on Linux
		// also sees a lease an older build holds as an abstract socket.
		let st: fs.Stats;
		try {
			st = fs.lstatSync(dir);
		} catch (err) {
			if (!createDir && isEnoent(err)) return path.join(dir, name);
			throw err;
		}
		const uid = process.getuid?.();
		if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) {
			throw new Error(`Session ownership lease directory ${dir} is not a private directory owned by this user`);
		}
	}
	return path.join(dir, name);
}

/**
 * Take a session's ownership lease without waiting, or `null` while another
 * process holds it. A process writing the session holds it (see
 * `FileSessionStorage.claimSession`) until it exits; `omp gc` takes it to
 * delete a session no running process owns. Throws when the lock cannot be
 * probed.
 */
export function tryAcquireSessionLease(sessionId: string): FileLockHandle | null {
	return tryAcquireFileLock(sessionLeasePath(sessionId, true));
}

/**
 * Whether a process, this one included, holds a session's ownership lease,
 * observed without taking it, so it never makes a concurrent claim fork the
 * session (see `isFileLockHeld`). `null` when
 * the lease cannot be probed. Never throws.
 */
export function isSessionLeaseHeld(sessionId: string): boolean | null {
	try {
		return isFileLockHeld(sessionLeasePath(sessionId, false));
	} catch {
		return null;
	}
}

/** Session ids whose lease is held, and those whose lease could not be probed; the rest are free. */
export interface SessionLeaseReport {
	held: string[];
	unknown: string[];
}

/** `isSessionLeaseHeld` over many ids, for `omp session lease` and RPC `get_session_lease`. */
export function probeSessionLeases(sessionIds: readonly string[]): SessionLeaseReport {
	const report: SessionLeaseReport = { held: [], unknown: [] };
	for (const id of sessionIds) {
		const held = isSessionLeaseHeld(id);
		if (held === null) report.unknown.push(id);
		else if (held) report.held.push(id);
	}
	return report;
}

/** Approximate size (UTF-16 units when lines are written, bytes in a spool read) buffered per write or read when streaming a body. */
export const LINE_STREAM_CHUNK = 1 << 20;

/**
 * Write `lines` at `fd`'s position in chunks of about {@link LINE_STREAM_CHUNK}
 * UTF-16 units, never holding their full concatenation, iterating them once.
 * Returns the UTF-8 bytes written.
 */
export function writeLinesToDescriptorSync(fd: number, lines: Iterable<string>): number {
	let bytes = 0;
	let chunk = "";
	const flush = (): void => {
		const encoded = Buffer.from(chunk, "utf8");
		fs.writeFileSync(fd, encoded);
		bytes += encoded.byteLength;
		chunk = "";
	};
	for (const line of lines) {
		if (line.length >= LINE_STREAM_CHUNK) {
			if (chunk.length > 0) flush();
			chunk = line;
			flush();
			continue;
		}
		chunk += line;
		if (chunk.length >= LINE_STREAM_CHUNK) flush();
	}
	if (chunk.length > 0) flush();
	return bytes;
}

/**
 * {@link writeLinesToDescriptorSync} through asynchronous writes, from offset 0
 * of a new file, so the event loop runs while each chunk is written.
 */
export async function writeLinesToDescriptor(fd: number, lines: Iterable<string>): Promise<number> {
	let bytes = 0;
	let chunk = "";
	const flush = async (): Promise<void> => {
		const encoded = Buffer.from(chunk, "utf8");
		chunk = "";
		for (let offset = 0; offset < encoded.byteLength;) {
			const written = await writeAt(fd, encoded.subarray(offset), bytes + offset);
			if (written === 0) throw new Error(`A write to descriptor ${fd} stored no bytes at byte ${bytes + offset}`);
			offset += written;
		}
		bytes += encoded.byteLength;
	};
	for (const line of lines) {
		if (line.length >= LINE_STREAM_CHUNK) {
			if (chunk.length > 0) await flush();
			chunk = line;
			await flush();
			continue;
		}
		chunk += line;
		if (chunk.length >= LINE_STREAM_CHUNK) await flush();
	}
	if (chunk.length > 0) await flush();
	return bytes;
}

function writeAt(fd: number, buffer: Uint8Array, position: number): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	fs.write(fd, buffer, 0, buffer.byteLength, position, (err, written) => {
		if (err) reject(err);
		else resolve(written);
	});
	return promise;
}

/** Write `lines` to a new file at `target` in bounded chunks, never holding their full concatenation. */
function writeLinesToFileSync(target: string, lines: Iterable<string>): void {
	const fd = fs.openSync(target, "w");
	try {
		writeLinesToDescriptorSync(fd, lines);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Async {@link writeLinesToFileSync}: {@link writeLinesToDescriptor} on a new
 * descriptor, so each chunk of about {@link LINE_STREAM_CHUNK} is serialized,
 * then written on the thread pool while the event loop runs. A Bun file sink
 * writes its buffer on this thread inside `write()`, so serializing and staging
 * a whole large body through one held the loop for the whole body (about
 * 90 ms for 50 MB). Every chunk's write is confirmed before this resolves, so
 * no partial transcript is published.
 */
async function writeLinesToFile(target: string, lines: Iterable<string>): Promise<void> {
	const handle = await fs.promises.open(target, "w");
	try {
		await writeLinesToDescriptor(handle.fd, lines);
	} finally {
		await handle.close();
	}
}

/** Most bytes one positioned read of {@link readFileWindow} reads: one chunk of a file read with a limit. */
const FILE_WINDOW_READ_BYTES = 1024 * 1024;

/**
 * At most `limit` bytes of the file at `path` from byte `fromByte` (its whole
 * part; a negative offset reads from byte 0), as chunks of at most
 * {@link FILE_WINDOW_READ_BYTES}: positioned reads of one open handle
 * ({@link readFileRange}), so every chunk comes from the file that handle
 * opened and no byte past the limit is read. Not the stream of a slice: on
 * Bun 1.3.14 a slice's stream over a file that continues past the slice
 * either stays pending after delivering its bytes (macOS) or ignores the
 * bound and streams the whole file (Windows). A missing file rejects with
 * ENOENT, also with a limit of 0; the handle closes when the read ends,
 * fails, or its consumer stops early.
 */
async function* readFileWindow(path: string, fromByte: number, limit: number): AsyncGenerator<Uint8Array> {
	const handle = await fsp.open(path, "r");
	try {
		const start = Math.max(0, byteOffset(fromByte));
		const end = start + limit;
		for (let at = start; at < end;) {
			const next = Math.min(end, at + FILE_WINDOW_READ_BYTES);
			const bytes = await readFileRange(handle, at, next);
			if (bytes.byteLength > 0) yield bytes;
			// A short read is the file's end.
			if (bytes.byteLength < next - at) return;
			at = next;
		}
	} finally {
		await handle.close();
	}
}

/**
 * Compare this key with a resolved tree path. Plain file stores read the same
 * filesystem; an indexed store or a custom subclass keeps its own identity.
 */
export function transcriptStorageKey(storage: SessionStorage): object {
	return Object.getPrototypeOf(storage) === FileSessionStorage.prototype ? FileSessionStorage : storage;
}

export class FileSessionStorage implements SessionStorage {
	readonly comparesSessionBody = true;
	readonly crossesWorkerBoundary = true;

	/**
	 * A whole publish of session `sessionId` checked against the size it expects (`expectedSize`, a number: the
	 * journal exists) refuses ({@link SessionWriteConflictError}) when the journal at `target` starts with a header
	 * naming another session: another writer put another session's journal at the path, of the same length. The
	 * header is read from the stored bytes; one that cannot be read refuses nothing, the size having been checked.
	 * A caller that passes no session (one replacing a path with another session's content) is checked by size
	 * alone. Run under the publish lock, after the size check.
	 */
	#assertSameSession(target: string, sessionId: string | undefined, expectedSize: number | null | undefined): void {
		if (typeof expectedSize !== "number" || sessionId === undefined) return;
		const found = storedHeaderNamesAnotherSession(readHeadSync(target), sessionId);
		if (found !== undefined) throw new SessionWriteConflictError(target, expectedSize, expectedSize, found);
	}

	#assertExpectedSize(fpath: string, expectedSize: number | null | undefined): void {
		if (expectedSize === undefined) return;
		let actualSize: number | null;
		try {
			actualSize = fs.statSync(fpath).size;
		} catch (error) {
			if (!isEnoent(error)) throw error;
			actualSize = null;
		}
		if (actualSize !== expectedSize) {
			throw new SessionWriteConflictError(fpath, expectedSize, actualSize);
		}
	}

	/**
	 * The lockfile of the journal `fpath` names, beside it: for a symlinked journal, beside the file the link names,
	 * so every writer of one journal takes one lockfile and one OS gate whichever path it was given (a writer's
	 * appends, a whole publish, which writes through the link, and a checked title write).
	 */
	#publishLockPath(fpath: string): string {
		const target = sessionPublishTarget(fpath);
		return path.join(path.dirname(target), `.${path.basename(target)}.lock`);
	}

	/**
	 * Run `task` (the freshness check through the final rename) while holding
	 * the cross-process publish lock for `fpath`. The OS gate is acquired
	 * first and released last, so the lockfile claim below only ever runs
	 * while this process provably owns the name.
	 */
	#withPublishLock<T>(fpath: string, task: () => T): T {
		const lockPath = this.#publishLockPath(fpath);
		const osGate = this.#acquireOsPublishLock(fpath, this.#osGatePath(lockPath));
		try {
			const claimed = this.#claimPublishLock(fpath, lockPath);
			try {
				return task();
			} finally {
				if (claimed) this.#releasePublishLock(fpath, lockPath);
			}
		} finally {
			osGate.release();
		}
	}

	/**
	 * Claim the lockfile for {@link #withPublishLock}, or return false when the directory refuses this process a new
	 * entry. The lockfile excludes a previous binary's publisher, which stages a file beside the journal and renames
	 * it in: where this process may not create an entry, a publisher with the same rights cannot do that either, and
	 * the OS gate held around this call (on the journal itself when the directory has no gate file either, see
	 * {@link #tryAcquireOsGate}) still excludes every current writer. What then runs under the gate is an
	 * in-place write (a title, a writer opened on the journal), or it fails with the directory's own error (an
	 * unlink, a rename). So a session whose directory is read-only, as after a delete that directory refused, keeps
	 * its title and its later turns.
	 */
	#claimPublishLock(fpath: string, lockPath: string): boolean {
		try {
			this.#acquirePublishLock(fpath, lockPath);
			return true;
		} catch (err) {
			if (!hasFsCode(err, "EACCES") && !hasFsCode(err, "EPERM") && !hasFsCode(err, "EROFS")) throw err;
			try {
				fs.accessSync(path.dirname(lockPath), fs.constants.W_OK);
			} catch {
				return false;
			}
			throw err;
		}
	}

	#releasePublishLock(fpath: string, lockPath: string): void {
		try {
			fs.unlinkSync(lockPath);
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to remove session publish lock", { sessionFile: fpath, lockPath });
			}
		}
	}

	/**
	 * Run `append` under the OS gate, claiming the lockfile only when a
	 * previous-binary publisher may overlap it. Current publishers hold the
	 * gate across their freshness check and rename, so among current writers
	 * the gate alone excludes them and an append touches nothing beside the
	 * session. A previous binary takes only the lockfile, so its claim stays
	 * observable: an append that finds the lockfile waits for it exactly as
	 * before, and one that saw it appear (or saw the path renamed away from
	 * the descriptor it wrote through) waits for that publisher to finish and
	 * re-appends to whatever file it published when the line did not survive.
	 * That reproduces the serial order "their publish, then our append" the
	 * lockfile used to enforce, and fails closed when the holder outlives the
	 * bounded wait.
	 *
	 * `lockPath` and `gatePath` are the writer's precomputed
	 * {@link #publishLockPath} and {@link #osGatePath}. The held descriptor
	 * already lives in the session directory, so the directory is recreated
	 * only when acquiring the gate fails (the `flock` sidecar needs it).
	 */
	#withAppendLock(fpath: string, lockPath: string, gatePath: string, append: () => void, landed: () => boolean): void {
		let osGate: NativeFileLock;
		try {
			osGate = this.#acquireOsPublishLock(fpath, gatePath);
		} catch (err) {
			if (err instanceof SessionLockError) throw err;
			this.ensureDirSync(path.dirname(lockPath));
			osGate = this.#acquireOsPublishLock(fpath, gatePath);
		}
		try {
			let appended = false;
			if (!fs.existsSync(lockPath)) {
				append();
				appended = true;
				// Lockfile before identity: a previous-binary publisher whose
				// freshness check preceded our write holds the lockfile through its
				// rename, so it is either still visible here or has already moved
				// the path off our descriptor.
				if (!fs.existsSync(lockPath) && landed()) return;
			}
			this.#acquirePublishLock(fpath, lockPath);
			try {
				if (!appended || !landed()) append();
			} finally {
				this.#releasePublishLock(fpath, lockPath);
			}
		} finally {
			osGate.release();
		}
	}

	/**
	 * Claim the process-owned gate at `gatePath` ({@link #osGatePath}) for
	 * `fpath`, failing closed after the same bounded wait the lockfile claim
	 * uses. The native handle keeps ownership, never the file content, so
	 * suspension and SIGKILL cannot strand it as stealable. On Linux every
	 * attempt but the last probes the gate first and claims only one the probe
	 * finds free; the last attempt claims without the probe.
	 */
	#acquireOsPublishLock(fpath: string, gatePath: string): NativeFileLock {
		const deadline = Date.now() + SESSION_PUBLISH_LOCK_WAIT_MS;
		for (;;) {
			const lastAttempt = Date.now() >= deadline;
			let held = false;
			if (!lastAttempt && process.platform === "linux") {
				try {
					held = NativeFileLock.isHeld(gatePath);
				} catch {
					// The probe failed: the claim decides.
				}
			}
			if (!held) {
				const gate = this.#tryAcquireOsGate(fpath, gatePath);
				if (gate) return gate;
			}
			if (lastAttempt || (!held && Date.now() >= deadline)) {
				throw new SessionLockError(fpath, "another writer holds the publish lock");
			}
			sleepSyncMs(SESSION_PUBLISH_LOCK_POLL_MS);
		}
	}

	/**
	 * One non-blocking claim of the OS gate for `fpath`: its gate file `gatePath` when the directory has or takes
	 * that file, else the journal itself. Returns the won claim, or undefined when the claim did not win.
	 *
	 * A directory that refuses this process a new entry (a read-only session directory, as after a delete that the
	 * directory refused) cannot take a gate file that is absent. A journal that exists there and that this process
	 * may write can still carry the same OS lock, and every writer that meets the same directory falls back to that
	 * journal, so two of them still exclude each other. Two checks keep a writer on the gate file and one on the
	 * journal from running together once the directory takes new entries again: the journal claim gives way when
	 * the gate file has appeared, and a gate-file claim gives way while another writer holds the journal's lock.
	 *
	 * When the gate file cannot be opened, the claim fails with the filesystem's own error: the native error has no
	 * code ("Permission denied (os error 13)"), so a caller that tells EACCES or ENOENT apart, or a person reading why
	 * a delete was refused, would get an unknown failure instead of the directory's.
	 */
	#tryAcquireOsGate(fpath: string, gatePath: string): NativeFileLock | undefined {
		let gate: NativeFileLock;
		try {
			gate = NativeFileLock.tryAcquire(gatePath);
		} catch (err) {
			// Open the gate file as the native claim does: an open the filesystem refuses fails with its code.
			let fd: number;
			try {
				fd = fs.openSync(gatePath, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
			} catch (openErr) {
				if (this.#gateFileRefusedBesideWritableJournal(fpath, gatePath, openErr)) {
					return this.#tryAcquireJournalGate(fpath, gatePath);
				}
				throw toError(openErr);
			}
			fs.closeSync(fd);
			throw err;
		}
		if (gate.acquired && !this.#journalGateHeld(fpath)) return gate;
		gate.release();
		return undefined;
	}

	/**
	 * Whether the open of the gate file failed only because the directory refuses a new entry, beside a journal that
	 * this process may write: the case {@link #tryAcquireOsGate} gates on the journal itself.
	 */
	#gateFileRefusedBesideWritableJournal(fpath: string, gatePath: string, openErr: unknown): boolean {
		if (!JOURNAL_GATE_PLATFORM) return false;
		if (!hasFsCode(openErr, "EACCES") && !hasFsCode(openErr, "EPERM") && !hasFsCode(openErr, "EROFS")) {
			return false;
		}
		if (!isAbsentPath(gatePath)) return false;
		try {
			if (!fs.statSync(fpath).isFile()) return false;
			fs.accessSync(fpath, fs.constants.W_OK);
		} catch {
			return false;
		}
		return true;
	}

	/**
	 * Claim the OS lock on the journal `fpath` itself. The claim opens the journal without creating it, so a journal
	 * deleted since {@link #gateFileRefusedBesideWritableJournal} looked refuses the claim and no empty journal takes
	 * its place. The claim also gives way when the gate file has appeared since: the directory takes new entries
	 * again, and the next attempt claims the gate file, which every writer then shares. Returns the won claim, or
	 * undefined.
	 */
	#tryAcquireJournalGate(fpath: string, gatePath: string): NativeFileLock | undefined {
		let gate: NativeFileLock;
		try {
			gate = NativeFileLock.tryAcquireExisting(fpath);
		} catch (err) {
			// Open the journal as the claim does, never creating it: a refused open fails with its code.
			let fd: number;
			try {
				fd = fs.openSync(fpath, fs.constants.O_RDWR);
			} catch (openErr) {
				// Gone since the check: the next attempt meets the directory as it is now.
				if (isEnoent(openErr)) return undefined;
				throw toError(openErr);
			}
			fs.closeSync(fd);
			throw err;
		}
		if (gate.acquired && isAbsentPath(gatePath)) return gate;
		gate.release();
		return undefined;
	}

	/**
	 * Whether a writer holds, or may hold, the OS lock on the journal `fpath` itself ({@link #tryAcquireJournalGate}).
	 * A probe that cannot tell (a journal this process may not read, say) counts as held: the gate-file claim then
	 * waits for it, and fails closed after the bounded wait, rather than run beside a writer it could not see. A
	 * missing journal is free: the probe reads no lock on it.
	 */
	#journalGateHeld(fpath: string): boolean {
		if (!JOURNAL_GATE_PLATFORM) return false;
		try {
			return NativeFileLock.isHeld(fpath);
		} catch {
			return true;
		}
	}

	/**
	 * Sidecar carrying the OS gate. It lives beside the lockfile (same trust
	 * domain). Platforms backed by `flock(2)` require this path to remain
	 * persistent: unlinking it after release can race a successor that already
	 * opened the old inode, allowing a third process to lock a new inode at the
	 * same path concurrently. Only handle ownership matters, so a
	 * crash-orphaned sidecar is inert and the next acquire simply reopens it.
	 */
	#osGatePath(lockPath: string): string {
		return `${lockPath}.os`;
	}

	#acquirePublishLock(fpath: string, lockPath: string): void {
		const deadline = Date.now() + SESSION_PUBLISH_LOCK_WAIT_MS;
		for (;;) {
			if (this.#createPublishLock(lockPath)) return;
			if (Date.now() >= deadline) {
				throw new SessionLockError(fpath, "another writer holds the publish lock");
			}
			sleepSyncMs(SESSION_PUBLISH_LOCK_POLL_MS);
		}
	}

	#createPublishLock(lockPath: string): boolean {
		if (this.#tryCreatePublishLock(lockPath)) return true;
		if (!this.#stealStalePublishLock(lockPath)) return false;
		return this.#tryCreatePublishLock(lockPath);
	}

	/**
	 * Claim the lock name and record its holder. Returns false when another
	 * holder already owns the name. A failure to record the holder removes the
	 * file it just created, so no caller meets a contentless lock it can
	 * neither attribute to a live pid nor safely steal.
	 */
	#tryCreatePublishLock(lockPath: string): boolean {
		let fd: number;
		try {
			fd = fs.openSync(lockPath, "wx", 0o600);
		} catch (err) {
			if (!hasFsCode(err, "EEXIST")) throw toError(err);
			return false;
		}
		const record = `${process.pid}:${Date.now()}\n`;
		try {
			fs.writeFileSync(fd, record);
		} catch (err) {
			try {
				fs.closeSync(fd);
			} catch {
				// Descriptor unusable after the failed write; the unlink matters.
			}
			try {
				fs.unlinkSync(lockPath);
			} catch {
				// A concurrent steal already removed it.
			}
			throw toError(err);
		}
		// Verify the record survived: a concurrent stale-lock steal may have
		// removed our file between create and write (a POSIX fd write succeeds
		// on the unlinked inode), in which case we hold nothing. Retry instead
		// of entering the region unexclusively (hV-oE). The path still naming
		// our inode proves the record is there (holders only ever create and
		// unlink lock files). Both identities are read through descriptors:
		// by-name stat can report a different dev/ino than the handle for the
		// same file (Windows FSLogix profile disks). Our descriptor stays open
		// until after the comparison so the inode cannot be freed and its number
		// reused by a successor's file; bigint keeps 64-bit Windows file IDs exact.
		try {
			const held = fs.fstatSync(fd, { bigint: true });
			const named = statPathByHandle(lockPath);
			if (!named) return false;
			return held.ino === named.ino && held.dev === named.dev;
		} catch {
			// Removed under us: hold nothing, retry.
			return false;
		} finally {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close errors; the lock content is already written.
			}
		}
	}

	/**
	 * Remove the lock only when its holder is verifiably dead. Returns whether
	 * the caller should retry acquisition: true when the lock vanished (ours
	 * to take) or was stolen, false when a live holder owns it.
	 */
	#stealStalePublishLock(lockPath: string): boolean {
		let content: string;
		try {
			content = fs.readFileSync(lockPath, "utf8");
		} catch (err) {
			return !!isEnoent(err);
		}
		const pid = publishLockPid(content);
		if (pid !== undefined) {
			if (isPidAlive(pid)) return false;
		} else if (!this.#isOrphanedPublishLock(lockPath)) {
			// Contentless or malformed with a fresh mtime: a live acquirer may
			// still be between create and record. Only a file older than any
			// live acquisition can be a crash orphan (hV-oE).
			return false;
		}
		// Re-read immediately before removal: a concurrent recovery may have
		// replaced the dead holder's file with a live lock since the first
		// read. Remove only what was verified (rJDh).
		try {
			if (fs.readFileSync(lockPath, "utf8") !== content) return false;
		} catch (err) {
			return !!isEnoent(err);
		}
		try {
			fs.unlinkSync(lockPath);
			return true;
		} catch (err) {
			return !!isEnoent(err);
		}
	}

	/**
	 * Whether a contentless or malformed lock file is old enough that no live
	 * acquirer could own it: holders write their record microseconds after
	 * create and release after a check-and-rename critical section, so
	 * anything older than the full acquisition wait budget is a crash orphan.
	 */
	#isOrphanedPublishLock(lockPath: string): boolean {
		let mtimeMs: number;
		try {
			mtimeMs = fs.statSync(lockPath).mtimeMs;
		} catch {
			// Vanished mid-check; the steal path re-verifies before removal.
			return true;
		}
		return Date.now() - mtimeMs > SESSION_PUBLISH_LOCK_WAIT_MS;
	}

	ensureDirSync(dir: string): void {
		if (!fs.existsSync(dir)) {
			fs.mkdirSync(dir, { recursive: true });
		}
	}

	async ensureDir(dir: string): Promise<void> {
		await fs.promises.mkdir(dir, { recursive: true });
	}

	existsSync(path: string): boolean {
		return fs.existsSync(path);
	}

	presenceSync(fpath: string): SessionStoragePresence {
		try {
			fs.statSync(fpath);
			return "present";
		} catch (err) {
			// A path that is not there — and a path whose parent is not a directory — is the store's
			// own "absent"; any other errno (EACCES, EIO, EMFILE) is a look that could not be made,
			// which must not read as empty.
			return isMissingDirectory(err) ? "absent" : "unknown";
		}
	}

	writeTextSync(fpath: string, content: string, options?: SessionStorageWriteOptions): void {
		this.#publishSync(fpath, tempPath => fs.writeFileSync(tempPath, content), options);
	}

	/**
	 * Streams `lines` into the staging file in bounded chunks. A subclass or
	 * spy that intercepts {@link writeTextSync} still sees every full rewrite:
	 * the lines are then joined and routed through it.
	 */
	writeLinesSync(fpath: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void {
		if (this.writeTextSync !== FileSessionStorage.prototype.writeTextSync) {
			this.writeTextSync(fpath, Array.from(lines).join(""), options);
			return;
		}
		this.#publishSync(fpath, tempPath => writeLinesToFileSync(tempPath, lines), options);
	}

	/** Stage a body via `stage` at a fresh temp path beside `fpath`, then check freshness and rename it in. */
	#publishSync(
		fpath: string,
		stage: (tempPath: string) => void,
		options: SessionStorageWriteOptions | undefined,
	): void {
		// A symlinked transcript is rewritten through its referent: the rename
		// below would otherwise replace the link and strand the transcript it
		// points at.
		const target = options?.expectedSize === null ? fpath : sessionPublishTarget(fpath);
		const dir = path.dirname(target);
		this.ensureDirSync(dir);
		const tempPath = sessionStagingPath(target);
		// The staged file, renamed in below, is the file a spend summary of the write names.
		let staged: fs.BigIntStats | undefined;
		try {
			stage(tempPath);
			if (options?.spendCost !== undefined) staged = fs.statSync(tempPath, { bigint: true });
		} catch (err) {
			this.#discardTemp(tempPath, target);
			throw toError(err);
		}
		// The freshness check through the final rename runs under the
		// cross-process publish lock: no cooperating writer can slip an
		// append between the size check and the rename, or between the
		// rename and the spend summary that names what it renamed in.
		try {
			this.#withPublishLock(target, () => {
				this.#publishStaged(tempPath, target, options);
				if (staged && options?.spendCost !== undefined) stampWholeSpend(target, fpath, options.spendCost, staged);
			});
		} catch (err) {
			this.#discardTemp(tempPath, target);
			throw toError(err);
		}
	}

	/**
	 * Rewrite the title slot in place. It moves the file's time, so a spend sidecar valid before is bound again to the
	 * file as the write leaves it ({@link restampSpendSidecar}): a title changes no spend. With
	 * `options.expectedSize`, the write is checked against the journal's size, and against the session its header
	 * names, as one step with it ({@link SessionTitleWriteOptions}).
	 */
	async updateSessionTitle(
		fpath: string,
		update: SessionTitleUpdate,
		options?: SessionTitleWriteOptions,
	): Promise<void> {
		const target = sessionPublishTarget(fpath);
		const slot = Buffer.from(serializeTitleSlot(update), "utf-8");
		const expectedSize = options?.expectedSize;
		let wrote: fs.BigIntStats | undefined;
		const write = (): void => {
			// The checked write holds the gate of `target`, the file the path named when this call resolved it, and
			// writes that file: a path that names another file by now (its link moved since) is refused, never written
			// under the gate of the one it named before. The manager's conflict recovery then reads what is there.
			if (expectedSize !== undefined && sessionPublishTarget(fpath) !== target) {
				const actual = fs.statSync(fpath, { throwIfNoEntry: false })?.size;
				throw new SessionWriteConflictError(fpath, expectedSize, actual ?? null);
			}
			wrote = writeTitleSlotAt(fpath, target, slot, expectedSize, options?.sessionId);
		};
		if (expectedSize === undefined) {
			// An unchecked title takes the publish lock, as every in-place write of a journal does: it cannot be
			// refused, so it has nothing to re-run under a weaker gate.
			this.#withPublishLock(target, write);
			return;
		}
		// The size and header read through the slot write run under the journal's append lock, the gate its appends and
		// whole publishes take whichever path names it: no cooperating writer appends or publishes between them. Like an
		// append, it takes the lockfile only while an older binary's publisher holds one, so a journal in a read-only
		// directory still takes its title.
		const landed = (): boolean => {
			const live = statPathByHandle(fpath);
			return wrote !== undefined && live !== undefined && live.ino === wrote.ino && live.dev === wrote.dev;
		};
		const lockPath = this.#publishLockPath(target);
		try {
			this.#withAppendLock(fpath, lockPath, this.#osGatePath(lockPath), write, landed);
		} catch (err) {
			throw toError(err);
		}
	}

	statSync(path: string): SessionStorageStat {
		const stats = fs.statSync(path);
		return {
			size: stats.size,
			mtimeMs: stats.mtimeMs,
			mtime: stats.mtime,
			birthtimeMs: stats.birthtimeMs,
			// As readChunksWithHead names the revision it read: the two compare.
			revision: `${stats.dev}:${stats.ino}:${stats.size}:${stats.ctimeMs}`,
		};
	}

	trackTranscriptDirectories(): TranscriptDirectorySnapshot | undefined {
		return transcriptStorageKey(this) === FileSessionStorage ? new FileTranscriptDirectorySnapshot() : undefined;
	}

	listFilesSync(dir: string, pattern: string): string[] {
		try {
			// Bun.Glob walks no symlink unless asked, and a transcript placed in
			// a session directory as one — a launcher's, a supervisor's — is a
			// transcript like any other (#15878). `dot` likewise: a transcript
			// whose agent id starts with a dot is a transcript, and a key-indexed
			// backend lists it, so the two backends must agree.
			return Array.from(new Bun.Glob(pattern).scanSync({ cwd: dir, followSymlinks: true, dot: true })).map(name =>
				path.join(dir, name),
			);
		} catch (err) {
			if (isMissingDirectory(err)) return [];
			throw err;
		}
	}

	listDirsSync(dir: string, snapshot?: TranscriptDirectorySnapshot): string[] {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch (err) {
			if (isMissingDirectory(err)) return [];
			throw err;
		}
		// A transcript symlink's target can appear or vanish without changing this directory.
		if (snapshot && entries.some(entry => entry.name.endsWith(".jsonl") && entry.isSymbolicLink())) {
			snapshot.invalidate();
		}
		// Real directories only: a transcript stem such as "." or ".." would
		// revisit an ancestor, and a symlinked directory can loop back into the
		// tree a walk is descending.
		return entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
	}

	async exists(path: string): Promise<boolean> {
		try {
			await fs.promises.access(path);
			return true;
		} catch (err) {
			if (isEnoent(err)) return false;
			throw err;
		}
	}

	/** Both views read the same text: file storage keeps its title in the transcript itself. */
	async readText(path: string, _view?: "stored"): Promise<string> {
		// A `gc --archive` copy is a single gzip member; nothing can read it end-first.
		if (isArchivedSessionPath(path)) return utf8Decoder.decode(await inflateArchivedBytes(path));
		return Bun.file(path).text();
	}

	readTextSync(path: string): string {
		return fs.readFileSync(path, "utf8");
	}

	readTextRangeSync(path: string, start: number, end: number): string {
		const fd = fs.openSync(path, "r");
		try {
			const buffer = Buffer.allocUnsafe(Math.max(0, end - start));
			let read = 0;
			while (read < buffer.length) {
				const n = fs.readSync(fd, buffer, read, buffer.length - read, start + read);
				if (n === 0) break;
				read += n;
			}
			return buffer.toString("utf8", 0, read);
		} finally {
			fs.closeSync(fd);
		}
	}

	/** Cut by {@link byteWindow}; a negative offset reads nothing, as Bun's file slice from one always has here. */
	async readTextFrom(path: string, offset: number, maxBytes?: number): Promise<{ text: string; size: number }> {
		const { size } = await fsp.stat(path);
		const { start, end } = byteWindow(offset, maxBytes, size, "empty");
		if (start >= end) return { text: "", size };
		return { text: utf8DecoderKeepingBom.decode(await Bun.file(path).slice(start, end).bytes()), size };
	}

	async readBytesRange(path: string, start: number, bytes: number): Promise<Uint8Array> {
		assertStoredSessionRange(start, bytes);
		const file = await fsp.open(path, "r");
		try {
			const buffer = new Uint8Array(bytes);
			let read = 0;
			while (read < bytes) {
				const part = await file.read(buffer, read, bytes - read, start + read);
				if (part.bytesRead === 0) break;
				read += part.bytesRead;
			}
			return read === bytes ? buffer : buffer.subarray(0, read);
		} finally {
			await file.close();
		}
	}

	/** The file's bytes from `fromByte` to its end, as the stream of the file (see {@link SessionStorage.readChunks}). */
	readChunks(path: string, fromByte?: number): AsyncIterable<Uint8Array>;
	/**
	 * The stored view: file storage keeps its title in the transcript itself, so the bytes as stored are the bytes
	 * the display view reads, with no start record; with `maxBytes`, only that many of them, by positioned reads of
	 * one open file that stop at the limit ({@link readFileWindow}).
	 */
	readChunks(path: string, fromByte: number, view: "stored", maxBytes?: number): AsyncIterable<Uint8Array>;
	readChunks(path: string, fromByte = 0, view?: "stored", maxBytes?: number): AsyncIterable<Uint8Array> {
		if (view === "stored" && maxBytes !== undefined) return readFileWindow(path, fromByte, byteLimit(maxBytes));
		const file = Bun.file(path);
		// A read from the start streams the file itself, as every whole-file stream here does.
		return (fromByte ? file.slice(fromByte) : file).stream();
	}

	/**
	 * {@link SessionStorage.readChunksWithHead}: one open descriptor, whose `fstat` names the revision (its device,
	 * inode, size and change time, as {@link statSync} names the path's), then positioned reads of that descriptor
	 * alone, the head first and then the bytes from `fromByte` up to that size. A file published over the path
	 * meanwhile (every rewrite renames a new file in) is not read, nor an append past that size; a file cut short under
	 * the descriptor fails the read with {@link SessionReadConflictError}. A write to the file the descriptor reads,
	 * in place or appended, moves its change time, and a rename of it too, so the path holds the revision read only
	 * while nothing wrote to that file since it opened. The descriptor closes when the read ends, fails, or its
	 * consumer stops early.
	 */
	async *readChunksWithHead(path: string, fromByte: number, headBytes: number): AsyncGenerator<SessionStorageChunk> {
		const handle = await fsp.open(path, "r");
		try {
			const { dev, ino, size, ctimeMs } = await handle.stat();
			const headEnd = Math.min(size, byteLimit(headBytes));
			const head = await readFileRange(handle, 0, headEnd);
			if (head.byteLength < headEnd) throw new SessionReadConflictError(path);
			yield { title: undefined, head, revision: `${dev}:${ino}:${size}:${ctimeMs}` };
			for (let at = Math.max(0, byteOffset(fromByte)); at < size;) {
				const next = Math.min(size, at + FILE_WINDOW_READ_BYTES);
				const bytes = await readFileRange(handle, at, next);
				if (bytes.byteLength < next - at) throw new SessionReadConflictError(path);
				yield bytes;
				at = next;
			}
		} finally {
			await handle.close();
		}
	}

	async readTextSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
		keepBom = false,
	): Promise<[string, string]> {
		return this.#readTextSlices(path, prefixBytes, suffixBytes, keepBom ? utf8DecoderKeepingBom : utf8Decoder);
	}

	async readStoredSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
	): Promise<[head: string, tail: string, title: SessionStorageReadTitle]> {
		const [head, tail] = await this.#readTextSlices(path, prefixBytes, suffixBytes, utf8DecoderKeepingBom);
		return [head, tail, undefined];
	}

	async #readTextSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
		headDecoder: TextDecoder,
	): Promise<[string, string]> {
		// A gzip member cannot be read end-first, so an archived transcript is
		// inflated whole and then windowed. Only the listing of an archive hits
		// this; the live tree keeps the two bounded reads.
		if (isArchivedSessionPath(path)) {
			const bytes = await inflateArchivedBytes(path);
			const head = headDecoder.decode(bytes.subarray(0, prefixBytes));
			const tail =
				suffixBytes > 0
					? utf8DecoderKeepingBom.decode(bytes.subarray(Math.max(0, bytes.length - suffixBytes)))
					: "";
			return [head, tail];
		}
		return peekFileEnds(path, prefixBytes, suffixBytes, (head, tail) => [
			headDecoder.decode(head),
			utf8DecoderKeepingBom.decode(tail),
		]);
	}

	async scanLines(path: string, visit: (line: string) => boolean): Promise<void> {
		const fileHandle = await fsp.open(path, "r");
		try {
			for await (const line of fileHandle.readLines()) {
				if (visit(line)) return;
			}
		} finally {
			await fileHandle.close();
		}
	}

	async writeText(path: string, content: string): Promise<void> {
		if (path.endsWith(".jsonl")) return this.writeTextAtomic(path, content);
		await Bun.write(path, content, { createPath: true });
	}

	async writeTextAtomic(fpath: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		await this.#publishAtomic(fpath, tempPath => fs.promises.writeFile(tempPath, content), options);
	}

	/**
	 * Streams `lines` into the staging file through a buffered file sink. A
	 * subclass or spy that intercepts {@link writeTextAtomic} still sees every
	 * full rewrite: the lines are then joined and routed through it.
	 */
	async writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions): Promise<void> {
		if (this.writeTextAtomic !== FileSessionStorage.prototype.writeTextAtomic) {
			return this.writeTextAtomic(fpath, Array.from(lines).join(""), options);
		}
		await this.#publishAtomic(fpath, tempPath => writeLinesToFile(tempPath, lines), options);
	}

	copyJournal(source: string, target: string, replace: boolean, slice: CopySlice): Promise<fs.BigIntStats> {
		const lockTarget = replace ? sessionPublishTarget(target) : target;
		return writeJournalCopy(source, target, replace, slice, create => this.#withPublishLock(lockTarget, create));
	}

	/** Recover a zero-byte journal without replacing a writer's publication at the same path. */
	async copyIntoEmptyJournal(
		source: string,
		target: string,
		held = heldJournalSpend(source),
		slice: CopySlice = { since: performance.now(), yields: 0 },
	): Promise<boolean> {
		const placeholder = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
		if (!placeholder?.isFile() || placeholder.size !== 0n) return false;
		let copiedBytes = 0n;
		const options: WriteTextAtomicOptions = {
			expectedSize: 0,
			commitGuard: () => {
				const current = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
				return copiedBytes > 0n && current !== undefined && sameJournalState(placeholder, current);
			},
		};
		return this.#publishAtomic(
			target,
			async staged => {
				const written = await writeJournalCopy(source, staged, false, slice);
				copiedBytes = written.size;
				if (held?.state.size === copiedBytes) {
					const after = fs.statSync(source, { bigint: true, throwIfNoEntry: false });
					if (after && sameJournalState(held.state, after)) options.spendCost = held.cost;
				}
			},
			options,
			true,
		);
	}

	/**
	 * Async {@link #publishSync}: stages via `stage`, flushes the staged body to disk, then guard-checks and publishes
	 * without yielding.
	 *
	 * The flush is awaited before the publish lock is taken. A rename that replaces a file whose replacement still has
	 * unwritten pages makes the kernel start writing those pages inside the rename (ext4's `auto_da_alloc`), and a
	 * synchronous rename of a large staged body then holds the event loop for hundreds of milliseconds, seconds on a
	 * slow disk. Flushed first, the rename only swaps directory entries. Everything else this method does on the disk
	 * — the staged file's stat, the spend sidecar, and removing a staging file that was not published — is awaited
	 * outside the lock, so only the lock region itself stays synchronous: the lock file's create and remove, the
	 * freshness check, the commit guard and the rename. The rename stays synchronous there because a synchronous
	 * publisher in this process (`flushSync` on exit, a writer's append) waits on the same lock by spinning, and
	 * would spin out its whole wait and fail while an awaited rename held it.
	 */
	async #publishAtomic(
		fpath: string,
		stage: (tempPath: string) => Promise<void>,
		options: WriteTextAtomicOptions | undefined,
		replaceEmpty = false,
	): Promise<boolean> {
		let published = false;
		const target = replaceEmpty || options?.expectedSize === null ? fpath : await sessionPublishTargetAsync(fpath);
		const dir = path.resolve(target, "..");
		const tempPath = sessionStagingPath(target);
		await fs.promises.mkdir(dir, { recursive: true });
		let staged: fs.BigIntStats | undefined;
		try {
			await stage(tempPath);
			await syncFileContents(tempPath);
			if (options?.spendCost !== undefined) staged = await fs.promises.stat(tempPath, { bigint: true });
		} catch (err) {
			await this.#discardTempAsync(tempPath, target);
			throw toError(err);
		}
		let guardRefused = false;
		try {
			if (options?.commitGuard && !options.commitGuard()) {
				await this.#discardTempAsync(tempPath, target);
				return false;
			}
			// A carried copy names the ancestors its place rests on: each is compared under its own publish lock, held
			// with the destination's, so no ancestor changes between its check and this publication.
			const ancestors = options?.expectedAncestors?.map(ancestor => ({
				...ancestor,
				target: sessionPublishTarget(ancestor.path),
			}));
			// A replacement must hold the lock from the last check through publication.
			const publish = () => {
				if (options?.commitGuard && !options.commitGuard()) {
					guardRefused = true;
					return;
				}
				for (const ancestor of ancestors ?? []) {
					if (sessionPublishTarget(ancestor.path) !== ancestor.target) {
						throw new SessionWriteConflictError(ancestor.path, ancestor.size, null);
					}
					this.#assertExpectedBody(ancestor.target, ancestor.size, ancestor.fingerprint);
				}
				if (options?.expectedBody) this.#assertExpectedBody(target, options.expectedSize, options.expectedBody);
				this.#publishStaged(tempPath, target, options, replaceEmpty, true);
				published = true;
			};
			if (ancestors?.length) {
				this.#withPublishLocks(
					[target, ...ancestors.flatMap(ancestor => [ancestor.path, ancestor.target])],
					publish,
				);
			} else this.#withPublishLock(target, publish);
		} catch (err) {
			await this.#discardTempAsync(tempPath, target);
			throw toError(err);
		}
		// A refused guard leaves the staged file unpublished; a link to a free name leaves it a second name.
		if (guardRefused || (published && options?.expectedSize === null)) {
			await this.#discardTempAsync(tempPath, target);
		}
		if (published && staged && options?.spendCost !== undefined) {
			await stampWholeSpendAsync(target, fpath, options.spendCost, staged);
		}
		return published;
	}

	/**
	 * Publish the staged `tempPath` at `target` under the publish lock: link it to a free name (`expectedSize: null`),
	 * else rename it over the file of the expected size. A linked temp keeps its own name too; it is removed here,
	 * unless `keepLinkedTemp`, when the caller removes it once the lock is released.
	 */
	#publishStaged(
		tempPath: string,
		target: string,
		options: WriteTextAtomicOptions | undefined,
		replaceEmpty = false,
		keepLinkedTemp = false,
	): void {
		if (options?.expectedSize === null) {
			// Even a writer outside this lock can take a free name. The kernel must test absence at publication.
			try {
				fs.linkSync(tempPath, target);
			} catch (err) {
				if (!isEexist(err)) throw err;
				const actualSize = fs.lstatSync(target, { throwIfNoEntry: false })?.size ?? null;
				throw new SessionWriteConflictError(target, null, actualSize);
			}
			if (!keepLinkedTemp) this.#discardTemp(tempPath, target);
			return;
		}
		this.#assertExpectedSize(target, options?.expectedSize);
		this.#assertSameSession(target, options?.sessionId, options?.expectedSize);
		try {
			this.renameSync(tempPath, target);
		} catch (err) {
			// Moving the empty file aside before replacing it would hide the marker from readers.
			if (replaceEmpty || !hasFsCode(err, "EPERM")) throw err;
			this.#replaceSessionFileAfterEpermSync(tempPath, target, err, options?.commitGuard);
		}
	}

	/**
	 * Acquire each distinct publication lock once, in canonical order. A symlink and the file it names are one journal
	 * with one lock, beside the file ({@link #publishLockPath}): the paths are told apart by that lock, not by name, so
	 * a caller that names both (a writer's open, a move, a delete) takes it once rather than waiting on itself.
	 */
	#withPublishLocks<T>(paths: string[], publish: () => T): T {
		const canonical = (file: string): string => {
			const resolved = path.resolve(file);
			return path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
		};
		// The lock of a name whose link leads into a directory that is gone is compared as written.
		const lockOf = (key: string): string => {
			const lock = this.#publishLockPath(key);
			try {
				return canonical(lock);
			} catch (err) {
				if (!isEnoent(err)) throw err;
				return path.resolve(lock);
			}
		};
		const byLock = new Map<string, string>();
		for (const file of paths) {
			const key = canonical(file);
			const lock = lockOf(key);
			if (!byLock.has(lock)) byLock.set(lock, key);
		}
		const ordered = [...byLock].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, key]) => key);
		const hold = (index: number): T => {
			const target = ordered[index];
			return target === undefined ? publish() : this.#withPublishLock(target, () => hold(index + 1));
		};
		return hold(0);
	}

	#withStablePublishTarget<T>(fpath: string, target: string, operation: () => T): T {
		return this.#withPublishLocks([fpath, target], () => {
			if (sessionPublishTarget(fpath) !== target) {
				throw new SessionLockError(fpath, "the session symlink changed before writing");
			}
			return operation();
		});
	}

	#assertExpectedBody(path: string, size: number | null | undefined, fingerprint?: SessionBodyFingerprint): void {
		this.#assertExpectedSize(path, size);
		if (!fingerprint) return;
		const current = fs.readFileSync(path);
		if (sessionBodyDigest(current) !== fingerprint.digest) {
			throw new SessionWriteConflictError(path, size ?? null, current.byteLength);
		}
	}

	renameSync(source: string, target: string): void {
		fs.renameSync(source, target);
	}

	#discardTemp(tempPath: string, targetPath: string): void {
		try {
			fs.unlinkSync(tempPath);
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to remove session rewrite temp file", {
					sessionFile: targetPath,
					tempPath,
					error: toError(err).message,
				});
			}
		}
	}

	/** {@link #discardTemp} on the thread pool, for the async publisher outside its lock. */
	async #discardTempAsync(tempPath: string, targetPath: string): Promise<void> {
		try {
			await fs.promises.unlink(tempPath);
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to remove session rewrite temp file", {
					sessionFile: targetPath,
					tempPath,
					error: toError(err).message,
				});
			}
		}
	}

	#replaceSessionFileAfterEpermSync(
		tempPath: string,
		targetPath: string,
		renameError: unknown,
		commitGuard?: () => boolean,
	): void {
		const dir = path.resolve(targetPath, "..");
		const backupPath = path.join(dir, `${path.basename(targetPath)}.${Snowflake.next()}.bak`);
		try {
			this.renameSync(targetPath, backupPath);
		} catch (moveAsideError) {
			if (isEnoent(moveAsideError)) {
				if (commitGuard && !commitGuard()) {
					this.#discardTemp(tempPath, targetPath);
					return;
				}
				this.renameSync(tempPath, targetPath);
				return;
			}
			throw toError(renameError);
		}
		if (commitGuard && !commitGuard()) {
			// A concurrent synchronous rewrite published a fresh body between the
			// move-aside and this point. Restore the moved-aside file so we do
			// not overwrite it with our staged (stale) body, and drop the temp
			// so `writeTextAtomic`'s "discard on abandon" contract holds.
			try {
				this.renameSync(backupPath, targetPath);
			} catch (restoreErr) {
				logger.warn("Failed to restore backup after commitGuard rejection", {
					sessionFile: targetPath,
					backupPath,
					error: toError(restoreErr).message,
				});
			}
			this.#discardTemp(tempPath, targetPath);
			return;
		}
		try {
			this.renameSync(tempPath, targetPath);
		} catch (replaceError) {
			try {
				this.renameSync(backupPath, targetPath);
			} catch (rollbackErr) {
				const rollbackError = toError(rollbackErr);
				throw new Error(
					`Failed to replace session file after EPERM (original: ${toError(renameError).message}; retry: ${
						toError(replaceError).message
					}; rollback: ${rollbackError.message})`,
					{ cause: toError(renameError) },
				);
			}
			throw toError(replaceError);
		}
		try {
			fs.unlinkSync(backupPath);
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to remove session rewrite backup", {
					sessionFile: targetPath,
					backupPath,
					error: toError(err).message,
				});
			}
		}
	}

	/**
	 * Rename `path`; a journal's spend summary follows it, bound again to the renamed file
	 * ({@link moveSpendSidecarAsync}: a rename moves the file's change time). The summary is read before the lock and
	 * written after it, both on the thread pool: only the rename itself is synchronous, under the lock, as every
	 * publication of this storage is.
	 */
	async rename(path: string, nextPath: string): Promise<void> {
		const held = await heldJournalSpendAsync(path);
		// Both names and where each leads, in one canonical order: a rename never meets a publish of either.
		const keys = [path, nextPath, sessionPublishTarget(path), sessionPublishTarget(nextPath)];
		this.#withPublishLocks(keys, () => {
			this.renameSync(path, nextPath);
		});
		await moveSpendSidecarAsync(path, nextPath, held);
	}

	/** Remove `path`; a journal's spend sidecar goes with it. */
	async unlink(path: string): Promise<void> {
		if (!path.endsWith(".jsonl")) return fs.promises.unlink(path);
		// The journal's name and where it leads: a delete never meets a publish through a symlink to it.
		this.#withPublishLocks([path, sessionPublishTarget(path)], () => {
			fs.unlinkSync(path);
			removeSpendSidecar(path);
		});
	}

	/**
	 * {@link SessionStorage.readSpend}: per journal its `stat` and its sidecar ({@link spendSidecarPath}), never a
	 * byte of the journal. A path that is no file is left out; a sidecar that cannot be read reads as unknown.
	 */
	async readSpend(paths: readonly string[]): Promise<Map<string, number | undefined>> {
		const found = new Map<string, number | undefined>();
		for (const file of paths) {
			let state: fs.BigIntStats | undefined;
			try {
				state = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
			} catch (err) {
				if (isMissingDirectory(err)) continue;
				throw err;
			}
			if (!state?.isFile()) continue;
			let cost: number | undefined;
			try {
				cost = sidecarSpend(file, state);
			} catch (err) {
				logger.debug("Session spend sidecar unreadable", { journal: file, error: toError(err).message });
			}
			found.set(file, cost);
		}
		return found;
	}

	drain(): Promise<void> {
		// File writes complete synchronously in-body via fs.writeFileSync /
		// fs.renameSync, so there is no queued work to await.
		return Promise.resolve();
	}

	openWriter(fpath: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }): SessionStorageWriter {
		// An append takes the lock of the path this writer holds and reads again where that path leads: a writer can
		// outlive a rename that turns its path into a symlink, and then appends under the locks of both names.
		const lockPath = this.#publishLockPath(fpath);
		const gatePath = this.#osGatePath(lockPath);
		const writerOptions = {
			...options,
			publishLock: (append: () => void, landed: () => boolean) => {
				let target = fpath;
				this.#withAppendLock(
					fpath,
					lockPath,
					gatePath,
					() => {
						target = sessionPublishTarget(fpath);
						if (target === fpath) append();
					},
					() => target !== fpath || landed(),
				);
				// A writer may outlive a rename that changes its path to a symlink.
				// Release the single pathname lock before taking the ordered pair.
				if (target !== fpath) this.#withStablePublishTarget(fpath, target, append);
			},
		};
		this.ensureDirSync(path.dirname(fpath));
		// The open creates or truncates the file: it waits for a publication of the path and of the file it leads to.
		return this.#withStablePublishTarget(
			fpath,
			sessionPublishTarget(fpath),
			() => new FileSessionStorageWriter(fpath, writerOptions),
		);
	}

	/** Run a synchronous session mutation under its cross-process lock. */
	withSessionFileLockSync<T>(sessionPath: string, operation: () => T): T {
		return withFileLockSync(sessionPath, operation);
	}

	/**
	 * Rename `replacement` over the session file `fpath` under the
	 * cross-process publish lock that serializes appends and rewrites, when
	 * `unchanged` still accepts the file there. Returns whether it renamed.
	 * Throws {@link SessionLockError} while another writer holds the lock.
	 */
	replaceSessionFileSync(fpath: string, replacement: string, unchanged: () => boolean): boolean {
		this.ensureDirSync(path.dirname(fpath));
		let replaced = false;
		this.#withPublishLock(fpath, () => {
			if (!unchanged()) return;
			this.renameSync(replacement, fpath);
			replaced = true;
		});
		return replaced;
	}

	/**
	 * The lease is an OS lock (named mutex on Windows, otherwise an OFD or
	 * `flock` lock on a sidecar under ~/.omp/run/session-owners), so the kernel
	 * drops a dead owner's claim.
	 * Never throws: a lock that cannot be taken for another reason counts as
	 * owned, so it never moves a session off its file.
	 *
	 * A writer claim is refused while this process already has a writer on the
	 * journal, so the caller is diverted to a sibling file exactly as a second
	 * process is, instead of appending into a journal another session here is
	 * writing.
	 */
	claimSession(sessionId: string, sessionPath: string, options?: SessionClaimOptions): (() => void) | null {
		const onDisk = readSessionHeaderIdSync(sessionPath);
		if (onDisk !== undefined && onDisk !== sessionId) return null;
		const writer = options?.writer === true;
		let held = sessionLeases.get(sessionId);
		if (held) {
			// A handover takes a slot beside the writer of the SAME journal, and
			// only that: the manager being cloned keeps appending until it moves
			// on, and each of the two releases its own slot, so the journal reads
			// live throughout. A writer on any other path under this session id
			// is the copy the one-writer rule exists to refuse.
			const handover =
				options?.handover === true &&
				held.writerPath !== undefined &&
				isSameJournalFile(held.writerPath, sessionPath);
			if (writer && held.writers > 0 && !handover) return null;
		} else {
			let lease: FileLockHandle | null;
			try {
				lease = tryAcquireSessionLease(sessionId);
			} catch (err) {
				logger.debug("Session ownership lease unavailable", { sessionId, error: toError(err).message });
				return unverifiedSessionRelease;
			}
			if (!lease) return null;
			held = { lease, holders: 0, writers: 0 };
			sessionLeases.set(sessionId, held);
		}
		const claim = held;
		claim.holders++;
		if (writer) {
			claim.writers++;
			// One writer per journal, so one path: it tells a journal this
			// process is running from a copy of it that shares the session id.
			claim.writerPath = sessionPath;
			localSessionWriterChanges.record(undefined, sessionPath);
		}
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			const writerPath = claim.writerPath;
			if (writer) {
				claim.writers--;
				if (claim.writers === 0) claim.writerPath = undefined;
				localSessionWriterChanges.record(writerPath);
			}
			if (--claim.holders === 0) {
				sessionLeases.delete(sessionId);
				claim.lease.release();
			}
			// Told once the lease is settled, so a listener cannot hold it.
			if (writer) notifyWriterClaimChange(writerPath);
		};
		return release;
	}

	/** A fail-open journal claim is not an ownership fence for remote capture writes. */
	hasVerifiedCaptureWriter(sessionId: string, sessionPath: string, release: () => void): boolean {
		const held = sessionLeases.get(sessionId);
		return (
			release !== unverifiedSessionRelease &&
			held?.writers === 1 &&
			held.writerPath !== undefined &&
			isSameJournalFile(held.writerPath, sessionPath)
		);
	}

	retargetWriterClaim(sessionId: string, sessionPath: string): void {
		const held = sessionLeases.get(sessionId);
		if (held && held.writers > 0) {
			const priorPath = held.writerPath;
			held.writerPath = sessionPath;
			localSessionWriterChanges.record(priorPath, sessionPath);
			notifyWriterClaimChange(priorPath, sessionPath);
		}
	}

	/**
	 * Conditionally delete under the same cross-process lock used by the first
	 * durable append to a draft-only session.
	 */
	deleteSessionWithArtifactsIf(sessionPath: string, shouldDelete: (content: string) => boolean): Promise<boolean> {
		const deleted = this.withSessionFileLockSync(sessionPath, () => {
			const content = fs.readFileSync(sessionPath, "utf-8");
			if (!shouldDelete(content)) return false;

			fs.unlinkSync(sessionPath);
			removeSpendSidecar(sessionPath);
			const artifactsDir = sessionPath.slice(0, -6);
			try {
				fs.rmSync(artifactsDir, { recursive: true, force: true });
			} catch (err) {
				const error = toError(err);
				throw new Error(
					`Session file deleted but failed to remove artifacts directory ${artifactsDir}: ${error.message}`,
					{ cause: error },
				);
			}
			return true;
		});
		return Promise.resolve(deleted);
	}

	/**
	 * Delete a session file and its artifacts directory.
	 * Artifacts are stored in a sibling directory with the same name minus .jsonl extension.
	 */
	async deleteSessionWithArtifacts(sessionPath: string): Promise<void> {
		// Delete the session file itself
		await this.unlink(sessionPath);

		// Compute artifacts directory: /path/to/session.jsonl -> /path/to/session
		const artifactsDir = sessionPath.slice(0, -6);

		// Delete artifacts directory if it exists. Missing directories are fine, but
		// surface real cleanup failures because the session file is already gone.
		try {
			await fsp.rm(artifactsDir, { recursive: true, force: true });
		} catch (err) {
			const error = toError(err);
			throw new Error(
				`Session file deleted but failed to remove artifacts directory ${artifactsDir}: ${error.message}`,
				{
					cause: error,
				},
			);
		}

		// Remove EPERM-rewrite leftovers (`<name>.jsonl.<snowflake>.bak`): the
		// picker scan would otherwise resurrect the deleted session from the
		// newest stale backup (#11499). Best-effort — a locked file warns
		// instead of failing the delete the user asked for.
		const base = path.basename(sessionPath);
		let backups: string[];
		try {
			backups = this.listFilesSync(path.dirname(sessionPath), "*.bak");
		} catch (err) {
			logger.warn("Failed to list stale session backups during delete", {
				dir: path.dirname(sessionPath),
				error: toError(err).message,
			});
			return;
		}
		for (const bak of backups) {
			if (!path.basename(bak).startsWith(`${base}.`)) continue;
			try {
				await fsp.unlink(bak);
			} catch (err) {
				logger.warn("Failed to remove stale session backup during delete", {
					path: bak,
					error: toError(err).message,
				});
			}
		}
	}
}

let defaultStorage: SessionStorage | undefined;

/**
 * The storage every session factory, listing, resume, and maintenance path
 * falls back to when the caller passes none. Lazily a {@link FileSessionStorage}
 * (stateless, so one shared instance is safe); {@link setDefaultSessionStorage}
 * replaces it with the configured storage before the first session is opened,
 * so `--resume`, the resume picker, `--continue`, and listing all read the same
 * store the session is written to.
 */
export function defaultSessionStorage(): SessionStorage {
	defaultStorage ??= new FileSessionStorage();
	return defaultStorage;
}

/** Install the process-wide default storage. Call before any session is opened. */
export function setDefaultSessionStorage(storage: SessionStorage): void {
	defaultStorage = storage;
}

/**
 * The storage holding a session's transcript tree: where its subagents' and
 * advisors' transcripts are written, read, and revived. A session that
 * persists keeps them in its own manager's storage; one without a session file
 * (in-memory) hands its children a temporary directory, which the default
 * session storage holds.
 */
export function sessionTreeStorage(session: {
	getSessionFile(): string | null;
	sessionManager?: { getStorage?(): SessionStorage };
}): SessionStorage {
	return (session.getSessionFile() ? session.sessionManager?.getStorage?.() : undefined) ?? defaultSessionStorage();
}

/**
 * The bytes a window from an offset of at most `maxBytes` covers, by one rule
 * for every count, on every backend: a count that is NaN or not above 0
 * covers none, and any other count covers its whole part (`Math.trunc`,
 * toward zero), so `1.5` covers one byte. An offset follows the same rule
 * through {@link byteOffset}. Every `readTextFrom` and `readSessionTextFrom`
 * (through {@link byteWindow}, and the SQL and Redis backends' `readFrom`,
 * which get the whole numbers these give) cuts its window from these whole
 * numbers, never from a count or an offset as given; a window holds at most
 * the text's size besides. Every caller passes whole numbers, which these
 * leave as they are.
 */
export function byteLimit(maxBytes: number): number {
	return maxBytes > 0 ? Math.trunc(maxBytes) : 0;
}

/** The whole byte an offset names, by {@link byteLimit}'s rule: its whole part (`Math.trunc`, toward zero), 0 for NaN. */
export function byteOffset(offset: number): number {
	return Math.trunc(offset) || 0;
}

/** Where a {@link byteWindow} places a negative offset: each read keeps the rule its answers have always had. */
export type NegativeByteOffset =
	/** From the end of the text, as `Uint8Array.subarray` counts it: a read of the whole text (memory storage, a full read). */
	| "from-end"
	/** At byte 0, a window that ends at or before byte 0 holding nothing: a titled session's read from a stored position, on SQL storage and on Redis storage. */
	| "from-start"
	/** As a window that holds nothing: file storage, whose file slice reads nothing from a negative start. */
	| "empty";

/**
 * The bytes `[start, end)` of a `size`-byte text that a read from byte
 * `offset` of at most `maxBytes` bytes (to the end without them) covers: the
 * offset and the limit made whole by {@link byteLimit}'s rule first, then the
 * window clamped to the text, and a negative offset placed by `negative`.
 * With `"from-end"` and whole numbers it is the window
 * `Uint8Array.subarray(offset, offset + maxBytes)` takes, whose end counts
 * from the end too when negative. Every `readTextFrom` and
 * `readSessionTextFrom` cuts its window here.
 */
export function byteWindow(
	offset: number,
	maxBytes: number | undefined,
	size: number,
	negative: NegativeByteOffset = "from-end",
): { start: number; end: number } {
	const from = byteOffset(offset);
	const limit = maxBytes === undefined ? Number.POSITIVE_INFINITY : byteLimit(maxBytes);
	if (from >= 0) return { start: Math.min(from, size), end: Math.min(from + limit, size) };
	if (negative === "empty") return { start: 0, end: 0 };
	if (negative === "from-start") {
		return { start: 0, end: maxBytes === undefined || from + limit > 0 ? Math.min(limit, size) : 0 };
	}
	const start = Math.max(0, size + from);
	if (maxBytes === undefined) return { start, end: size };
	const end = from + limit;
	return { start, end: Math.max(start, end < 0 ? size + end : Math.min(end, size)) };
}

/**
 * The UTF-8 text of `filePath` in `storage` from byte `offset` to the end, or
 * at most `maxBytes` of it, with the full size the read observed:
 * {@link SessionStorage.readTextFrom} where the backend has it, else a whole
 * read cut at `offset`. A caller tailing a transcript (RPC subagent reads,
 * collab transcript pages) passes back the byte where its last complete line
 * ended, so the start never splits a character; a capped read may end inside
 * one (decoded as U+FFFD), so such a caller keeps text only through the last
 * newline.
 */
export async function readSessionTextFrom(
	storage: SessionStorage,
	filePath: string,
	offset: number,
	maxBytes?: number,
): Promise<{ text: string; size: number }> {
	if (storage.readTextFrom) return storage.readTextFrom(filePath, offset, maxBytes);
	const bytes = Buffer.from(await storage.readText(filePath), "utf8");
	const { start, end } = byteWindow(offset, maxBytes, bytes.length);
	return { text: bytes.toString("utf8", start, end), size: bytes.length };
}

/**
 * Bytes {@link readSessionLinesFrom} reads at once. A key-indexed backend may
 * fetch more than the window: SQL fetches the rest of the stored part the
 * window ends in, at most the window's length again (an appended line is one
 * part of its own length).
 */
const TRANSCRIPT_WINDOW_BYTES = 8 * 1024 * 1024;

/**
 * {@link readSessionTextFrom} of a window of at most 8 MiB from `offset`, for
 * a caller that tails a transcript: it keeps the complete lines and reads on
 * from where they end, so a long transcript is never held whole. A window that
 * stops short of the end with no newline in its second half is doubled until
 * it has one, so the caller moves forward even when it starts up to half a
 * window before the lines it has not seen (the Agent Hub viewer re-reads the
 * end of what it rendered); only a line longer than half a window makes a
 * window larger.
 */
export async function readSessionLinesFrom(
	storage: SessionStorage,
	filePath: string,
	offset: number,
): Promise<{ text: string; size: number }> {
	for (let window = TRANSCRIPT_WINDOW_BYTES; ; window *= 2) {
		const read = await readSessionTextFrom(storage, filePath, offset, window);
		if (offset + window >= read.size || read.text.lastIndexOf("\n") >= read.text.length / 2) return read;
	}
}

function matchesPatternSegment(name: string, pattern: string): boolean {
	if (pattern === "*") return true;
	if (pattern.startsWith("*.")) {
		return name.endsWith(pattern.slice(1));
	}
	return name === pattern;
}

/** The unsent prompt draft a session keeps in its artifacts directory. */
export const SESSION_DRAFT_NAME = "draft.txt";
/** Beside the draft: the session file was written only so that the draft has a session to belong to. */
export const DRAFT_ONLY_SESSION_MARKER = ".draft-only-session";

/**
 * The key prefix of everything a store keeps under the artifacts directory `stem` of a session (its key without
 * `.jsonl`): the stem as the session's key spells it, and a separator. A store that keeps keys as given holds one
 * session's tree (its subagent transcripts, its draft) exactly under it, so `target.jsonl`, `./target.jsonl` and the
 * absolute key they resolve to each have a tree of their own, though all three name one directory on disk.
 */
export function artifactsKeyPrefix(stem: string): string {
	return stem.endsWith(path.sep) ? stem : `${stem}${path.sep}`;
}

/**
 * The scope a {@link SessionStorage.refresh} or {@link SessionStorage.load} reads to hold the stored trees of the
 * artifacts directories `stems` whole: each stem that is already its resolved path by its directory, as before, and
 * any other by its own key prefix ({@link artifactsKeyPrefix}) alone, without the resolved range a directory load of
 * it would read too.
 */
export function artifactsTreeScope(...stems: string[]): { dirs: string[]; prefixes: string[] } {
	const dirs: string[] = [];
	const prefixes: string[] = [];
	for (const stem of stems) {
		if (path.resolve(stem) === stem) dirs.push(stem);
		else prefixes.push(artifactsKeyPrefix(stem));
	}
	return { dirs, prefixes };
}

/**
 * The key of `name` in the artifacts directory `stem` of a session `storage` holds. On a store that keeps keys as
 * given it is {@link artifactsKeyPrefix} and the name, so the child stays in its own session's tree: `path.join`
 * drops a `./` and folds `nested/..`, which files the child in another key's tree. On file storage, where every
 * spelling names one file, it is `path.join`, as before.
 */
export function artifactKey(storage: SessionStorage, stem: string, name: string): string {
	return storage instanceof FileSessionStorage ? path.join(stem, name) : `${artifactsKeyPrefix(stem)}${name}`;
}

/**
 * The artifacts directories whose stored key ranges a copy and a move of the tree under `stem` (a session's key
 * without `.jsonl`) select on a store that keeps keys as given: `stem` as its key spells it, where every new child
 * and draft is written ({@link artifactKey}); its lexical normalization (`path.normalize`: the spelling `path.join`
 * gave a forked child and a draft); its absolute spelling (`path.resolve`: the key `SessionManager.open` gave a new
 * child); and its path from the process's cwd. Spellings that name one range are read once, and an empty spelling
 * (the path from the cwd of a stem that is the cwd itself) is never read, so no range holds every key; no store is
 * scanned. A key spelled under the directory in any other way (`nested/../n/x.jsonl` for `./n`, or a bare relative
 * key beside the stem `.`) is under none of them and stays where it is. A delete selects none of these: it takes
 * the stem's own raw prefix, as it always has.
 */
export function artifactsTreeStems(stem: string): string[] {
	const resolved = path.resolve(stem);
	const stems: string[] = [];
	const prefixes = new Set<string>();
	for (const spelling of [stem, path.normalize(stem), resolved, path.relative(process.cwd(), resolved)]) {
		if (spelling === "") continue;
		const prefix = artifactsKeyPrefix(spelling);
		if (prefixes.has(prefix)) continue;
		prefixes.add(prefix);
		stems.push(spelling);
	}
	return stems;
}

/** A stored key a copy or a move of a tree takes, and the rest of it past the prefix of the range it was read from. */
export interface ArtifactsTreeKey {
	key: string;
	rest: string;
}

/**
 * The stored keys a copy or a move of the tree under `stem` takes: every key `list` gives for the range of each of
 * {@link artifactsTreeStems}, whichever session's key spells it, each with its rest past that range's prefix (where
 * the copy or the move places it under the destination's own prefix). A draft or draft-only marker the session
 * holds at its own key wins: another spelling's at the root of its range stays where it is. `list` answers one key
 * prefix from what the storage loaded.
 */
export function artifactsTreeKeys(
	storage: SessionStorage,
	stem: string,
	list: (prefix: string) => readonly string[],
): ArtifactsTreeKey[] {
	const selected = new Map<string, string>();
	const heldOwn = new Set<string>();
	for (const spelling of artifactsTreeStems(stem)) {
		const prefix = artifactsKeyPrefix(spelling);
		const keys = list(prefix);
		if (spelling === stem) {
			for (const key of keys) selected.set(key, key.slice(prefix.length));
			for (const name of [SESSION_DRAFT_NAME, DRAFT_ONLY_SESSION_MARKER]) {
				if (selected.has(artifactKey(storage, stem, name))) heldOwn.add(name);
			}
			continue;
		}
		for (const key of keys) {
			const rest = key.slice(prefix.length);
			if (!selected.has(key) && !heldOwn.has(rest)) selected.set(key, rest);
		}
	}
	return [...selected].map(([key, rest]) => ({ key, rest }));
}

/**
 * Name of `key` relative to `resolvedDir` (a `path.resolve`d directory),
 * slash-joined, when it sits exactly `segments` levels inside it; else
 * `undefined`. Key-indexed storages keep whatever spelling callers wrote, so
 * both sides are resolved: on Windows `/sessions/x` and the `path.join`-built
 * `\sessions\x\…` keys must list as the same directory.
 */
export function childKeyName(resolvedDir: string, key: string, segments: number): string | undefined {
	const names: string[] = [];
	let parent = key;
	for (let i = 0; i < segments; i++) {
		const name = path.basename(parent);
		if (!name || name.includes("/") || name.includes("\\")) return undefined;
		names.unshift(name);
		parent = path.dirname(parent);
	}
	return path.resolve(parent) === resolvedDir ? names.join("/") : undefined;
}

/**
 * The directory names that `keys` imply directly inside `resolvedDir` (a
 * `path.resolve`d directory): the first segment of every key that sits at
 * least two levels inside it. Key-indexed storages hold no directory entries,
 * so a directory exists exactly while a key lives below it — which is what
 * makes a subagent tree walkable on those backends.
 */
export function childDirNames(resolvedDir: string, keys: Iterable<string>): string[] {
	const names = new Set<string>();
	for (const key of keys) {
		let child = path.dirname(key);
		for (;;) {
			const parent = path.dirname(child);
			if (parent === child) break;
			const name = path.basename(child);
			if (!name || name.includes("/") || name.includes("\\")) break;
			if (path.resolve(parent) === resolvedDir) {
				names.add(name);
				break;
			}
			child = parent;
		}
	}
	return [...names];
}

/**
 * Match a slash-joined path remainder against a pattern of the same shape
 * (a single segment such as `"*.jsonl"`, or a wildcard project directory
 * followed by `"*.jsonl"` for the one-level cross-project case). Segment
 * counts must agree, so a direct child never matches a two-segment pattern
 * and a nested key never matches a one-segment one.
 */
function matchesPattern(name: string, pattern: string): boolean {
	const nameParts = name.split("/");
	const patternParts = pattern.split("/");
	if (nameParts.length !== patternParts.length) return false;
	return nameParts.every((part, i) => matchesPatternSegment(part, patternParts[i]));
}

class MemorySessionStorageWriter implements SessionStorageWriter {
	#storage: MemorySessionStorage;
	#path: string;
	#closed = false;
	#error: Error | undefined;
	#onError: ((err: Error) => void) | undefined;

	constructor(
		storage: MemorySessionStorage,
		path: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	) {
		this.#storage = storage;
		this.#path = path;
		this.#onError = options?.onError;
		if ((options?.flags ?? "a") === "w") {
			this.#storage.writeTextSync(path, "");
		}
	}

	#recordError(err: unknown): Error {
		const error = toError(err);
		if (!this.#error) this.#error = error;
		this.#onError?.(error);
		return error;
	}

	appendSync(line: string, spend?: SessionSpend): void {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
		try {
			// O(1) append — push onto the path's indexed in-memory entry.
			this.#storage.appendSync(this.#path, line, spend);
		} catch (err) {
			throw this.#recordError(err);
		}
	}

	async append(line: string, spend?: SessionSpend): Promise<void> {
		this.appendSync(line, spend);
	}

	async flush(): Promise<void> {
		if (this.#error) throw this.#error;
	}

	flushSync(): void {
		if (this.#error) throw this.#error;
	}

	isOpen(): boolean {
		return !this.#closed;
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
	}

	getError(): Error | undefined {
		return this.#error;
	}
}

interface MemoryFileEntry {
	chunks: string[];
	cumulativeBytes: number[];
	size: number;
	mtimeMs: number;
}

function createMemoryFileEntry(content: string, mtimeMs: number): MemoryFileEntry {
	const size = Buffer.byteLength(content, "utf-8");
	return {
		chunks: size === 0 ? [] : [content],
		cumulativeBytes: size === 0 ? [] : [size],
		size,
		mtimeMs,
	};
}

function appendMemoryChunk(entry: MemoryFileEntry, chunk: string): void {
	const chunkSize = Buffer.byteLength(chunk, "utf-8");
	if (chunkSize === 0) return;
	entry.size += chunkSize;
	entry.chunks.push(chunk);
	entry.cumulativeBytes.push(entry.size);
}

function normalizeByteLimit(maxBytes: number, size: number): number {
	if (!(maxBytes > 0) || size === 0) return 0;
	return Math.min(Math.trunc(maxBytes), size);
}

function lowerBound(values: readonly number[], target: number): number {
	let lo = 0;
	let hi = values.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (values[mid] < target) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo;
}

function upperBound(values: readonly number[], target: number): number {
	let lo = 0;
	let hi = values.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (values[mid] <= target) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo;
}

function joinChunkRange(chunks: readonly string[], start: number, end: number): string {
	const count = end - start;
	if (count <= 0) return "";
	if (count === 1) return chunks[start] ?? "";

	let content = "";
	for (let i = start; i < end; i++) {
		content += chunks[i];
	}
	return content;
}

function decodeChunkByteRange(chunk: string, startByte: number, endByte: number, chunkSize: number): string {
	if (startByte >= endByte) return "";
	if (startByte === 0 && endByte === chunkSize) return chunk;
	if (chunk.length === chunkSize) return chunk.slice(startByte, endByte);
	const bytes = Buffer.from(chunk, "utf-8");
	// The chunk is stored text: a U+FEFF anywhere in it is a character, as readText returns it.
	return utf8DecoderKeepingBom.decode(bytes.subarray(startByte, endByte));
}

function materializeMemoryEntry(entry: MemoryFileEntry): string {
	const { chunks } = entry;
	if (chunks.length === 0) return "";
	if (chunks.length === 1) return chunks[0];

	const content = chunks.join("");
	entry.chunks = [content];
	entry.cumulativeBytes = [entry.size];
	return content;
}

function sliceChunksHead(entry: MemoryFileEntry, maxBytes: number): string {
	const limit = normalizeByteLimit(maxBytes, entry.size);
	if (limit === 0) return "";
	if (limit >= entry.size) return materializeMemoryEntry(entry);

	const boundaryIndex = lowerBound(entry.cumulativeBytes, limit);
	const chunkStart = boundaryIndex === 0 ? 0 : entry.cumulativeBytes[boundaryIndex - 1];
	const chunkEnd = entry.cumulativeBytes[boundaryIndex];
	if (chunkEnd === limit) return joinChunkRange(entry.chunks, 0, boundaryIndex + 1);

	const chunk = entry.chunks[boundaryIndex];
	const chunkPrefix = decodeChunkByteRange(chunk, 0, limit - chunkStart, chunkEnd - chunkStart);
	return joinChunkRange(entry.chunks, 0, boundaryIndex) + chunkPrefix;
}

function sliceChunksTail(entry: MemoryFileEntry, maxBytes: number): string {
	const limit = normalizeByteLimit(maxBytes, entry.size);
	if (limit === 0) return "";
	if (limit >= entry.size) return materializeMemoryEntry(entry);

	const startByte = entry.size - limit;
	const boundaryIndex = upperBound(entry.cumulativeBytes, startByte);
	const chunkStart = boundaryIndex === 0 ? 0 : entry.cumulativeBytes[boundaryIndex - 1];
	const chunkEnd = entry.cumulativeBytes[boundaryIndex];
	const chunkOffset = startByte - chunkStart;
	if (chunkOffset === 0) return joinChunkRange(entry.chunks, boundaryIndex, entry.chunks.length);

	const chunk = entry.chunks[boundaryIndex];
	const chunkSuffix = decodeChunkByteRange(chunk, chunkOffset, chunkEnd - chunkStart, chunkEnd - chunkStart);
	return chunkSuffix + joinChunkRange(entry.chunks, boundaryIndex + 1, entry.chunks.length);
}

/** A missing in-memory file, coded `ENOENT` like the file backend so callers' `isEnoent` checks agree. */
function memoryFileNotFound(path: string): FsError {
	return Object.assign(new Error(`File not found: ${path}`), { code: "ENOENT" });
}

export class MemorySessionStorage implements SessionStorage {
	// Each path keeps appended string chunks plus cumulative UTF-8 byte offsets.
	// Full reads materialize the chunks into one string chunk, so repeated reads
	// do not re-join stale history. Later appends still stay O(1) by pushing
	// after that materialized chunk. Prefix/suffix reads binary-search byte
	// offsets and join only the requested window.
	#files = new Map<string, MemoryFileEntry>();
	/** The spend summary each entry's last write published ({@link readSpend}); a rename keeps the entry and it. */
	#spend = new WeakMap<MemoryFileEntry, SessionSpend>();
	/** The journal-ns tree ledger's maps, kept beside the backing map and gone with it. */
	#journalNsLedger = new Map<string, unknown>();
	/**
	 * Each path's journal incarnation: kept across appends and rewrites of one session's journal, dropped by an unlink,
	 * a rename, or a write whose session header names another session than the one it replaces.
	 */
	#incarnations = new Map<string, string>();
	/**
	 * The journal-ns capture reservations of each path, by token (C1.1). They live in the process, as this store does,
	 * and go with it. A path that has one refuses a rewrite, a title edit, a rename from it or onto it, and an unlink.
	 */
	#captures = new Map<string, Set<string>>();
	/** The path of each capture reservation, by token. */
	#captureKeys = new Map<string, string>();

	/**
	 * The journal-ns tree ledger's view of this store (build plan D.11, memory): the backing map is the namespace,
	 * every key is an exact string, and the ledger lives and dies with the map.
	 */
	journalNsMap(): MemoryJournalNsMap {
		return {
			map: this.#files,
			ledger: this.#journalNsLedger,
			keys: () => [...this.#files.keys()],
			read: key => {
				const entry = this.#files.get(key);
				return entry ? materializeMemoryEntry(entry) : undefined;
			},
			incarnation: key => {
				if (!this.#files.has(key)) return undefined;
				let incarnation = this.#incarnations.get(key);
				if (!incarnation) {
					incarnation = crypto.randomUUID();
					this.#incarnations.set(key, incarnation);
				}
				return incarnation;
			},
			append: (key, text) => this.appendSync(key, text),
			reserve: key => {
				const token = crypto.randomUUID();
				const held = this.#captures.get(key) ?? new Set<string>();
				held.add(token);
				this.#captures.set(key, held);
				this.#captureKeys.set(token, key);
				return token;
			},
			release: token => {
				const key = this.#captureKeys.get(token);
				if (key === undefined) return;
				this.#captureKeys.delete(token);
				const held = this.#captures.get(key);
				held?.delete(token);
				if (held?.size === 0) this.#captures.delete(key);
			},
			held: token => this.#captureKeys.has(token),
		};
	}

	/** The refusal of a change that ends the bytes at `path` while a capture reservation holds it. */
	#captured(path: string): SessionCaptureReservedError | undefined {
		return this.#captures.has(path) ? new SessionCaptureReservedError(path) : undefined;
	}

	readonly comparesSessionBody = true;

	#requireEntry(path: string): MemoryFileEntry {
		const entry = this.#files.get(path);
		if (!entry) throw memoryFileNotFound(path);
		return entry;
	}

	ensureDirSync(_dir: string): void {
		// No-op for in-memory storage.
	}

	existsSync(path: string): boolean {
		return this.#files.has(path);
	}

	presenceSync(path: string): SessionStoragePresence {
		// A map lookup cannot fail, so this store never has to say it could not look.
		return this.#files.has(path) ? "present" : "absent";
	}

	writeTextSync(path: string, content: string, options?: SessionStorageWriteOptions): void {
		const entry = this.#files.get(path);
		const actualSize = entry?.size ?? null;
		if (options?.expectedSize !== undefined && actualSize !== options.expectedSize) {
			throw new SessionWriteConflictError(path, options.expectedSize, actualSize);
		}
		const captured = this.#captured(path);
		if (captured) throw captured;
		if (typeof options?.expectedSize === "number" && entry) {
			const found = storedHeaderNamesAnotherSession(materializeMemoryEntry(entry), options.sessionId);
			if (found !== undefined) {
				throw new SessionWriteConflictError(path, options.expectedSize, options.expectedSize, found);
			}
		}
		const next = createMemoryFileEntry(content, Date.now());
		if (entry) {
			const before = storedSessionHeaderRecord(materializeMemoryEntry(entry))?.header?.id;
			const after = storedSessionHeaderRecord(content)?.header?.id;
			// Another session's journal at the path is a new journal (design I: a reused name gets a new binding).
			if (before !== undefined && after !== undefined && before !== after) this.#incarnations.delete(path);
		}
		this.#files.set(path, next);
		if (options?.spendCost !== undefined) this.#spend.set(next, { cost: options.spendCost, size: next.size });
	}

	async updateSessionTitle(
		path: string,
		update: SessionTitleUpdate,
		options?: SessionTitleWriteOptions,
	): Promise<void> {
		const entry = this.#requireEntry(path);
		if (options?.expectedSize !== undefined && entry.size !== options.expectedSize) {
			throw new SessionWriteConflictError(path, options.expectedSize, entry.size);
		}
		const captured = this.#captured(path);
		if (captured) throw captured;
		const content = materializeMemoryEntry(entry);
		if (options?.expectedSize !== undefined) {
			const found = storedHeaderNamesAnotherSession(content, options.sessionId);
			if (found !== undefined) {
				throw new SessionWriteConflictError(path, options.expectedSize, options.expectedSize, found);
			}
		}
		const next = createMemoryFileEntry(overlayTitleSlotContent(content, update), Date.now());
		this.#files.set(path, next);
		// A title changes no spend: a summary valid before stays valid.
		const spend = this.#spend.get(entry);
		if (spend && spend.size === entry.size && next.size === entry.size) this.#spend.set(next, spend);
	}

	/**
	 * Internal O(1) append used by {@link MemorySessionStorageWriter}. Lazily
	 * creates the entry. External callers should go through `openWriter()`
	 * rather than touching the mirror directly. With `spend`, its summary is kept for the entry, valid while the
	 * entry's length is `spend.size`.
	 */
	appendSync(path: string, chunk: string, spend?: SessionSpend): void {
		const mtimeMs = Date.now();
		let entry = this.#files.get(path);
		if (!entry) {
			entry = createMemoryFileEntry("", mtimeMs);
			this.#files.set(path, entry);
		}
		appendMemoryChunk(entry, chunk);
		entry.mtimeMs = mtimeMs;
		if (spend) this.#spend.set(entry, spend);
	}

	/** {@link SessionStorage.readSpend}: each held path's summary, valid while its entry has the length it names. */
	async readSpend(paths: readonly string[]): Promise<Map<string, number | undefined>> {
		const found = new Map<string, number | undefined>();
		for (const file of paths) {
			const entry = this.#files.get(file);
			if (!entry) continue;
			const spend = this.#spend.get(entry);
			found.set(file, spend && spend.size === entry.size ? spend.cost : undefined);
		}
		return found;
	}

	statSync(path: string): SessionStorageStat {
		const entry = this.#requireEntry(path);
		return {
			size: entry.size,
			mtimeMs: entry.mtimeMs,
			mtime: new Date(entry.mtimeMs),
		};
	}

	listFilesSync(dir: string, pattern: string): string[] {
		const resolvedDir = path.resolve(dir);
		const files: string[] = [];
		const segments = pattern.split("/").length;
		for (const key of this.#files.keys()) {
			const name = childKeyName(resolvedDir, key, segments);
			if (name === undefined || !matchesPattern(name, pattern)) continue;
			files.push(key);
		}
		return files;
	}

	listDirsSync(dir: string): string[] {
		return childDirNames(path.resolve(dir), this.#files.keys());
	}

	listUnderSync(prefix: string, pattern: string): string[] {
		const keys: string[] = [];
		for (const key of this.#files.keys()) {
			if (key.startsWith(prefix) && matchesPatternSegment(path.basename(key), pattern)) keys.push(key);
		}
		return keys;
	}

	listAllSync(): string[] {
		return [...this.#files.keys()];
	}

	exists(path: string): Promise<boolean> {
		return Promise.resolve(this.existsSync(path));
	}

	/** Both views read the same text: memory storage keeps its title in the transcript itself. */
	readText(path: string, _view?: "stored"): Promise<string> {
		const entry = this.#files.get(path);
		if (!entry) return Promise.reject(memoryFileNotFound(path));
		return Promise.resolve(materializeMemoryEntry(entry));
	}

	readTextSync(path: string): string {
		const entry = this.#files.get(path);
		if (!entry) throw memoryFileNotFound(path);
		return materializeMemoryEntry(entry);
	}

	readTextRangeSync(path: string, start: number, end: number): string {
		const entry = this.#files.get(path);
		if (!entry) throw memoryFileNotFound(path);
		const from = Math.max(0, Math.min(start, entry.size));
		const to = Math.max(from, Math.min(end, entry.size));
		let text = "";
		for (let i = upperBound(entry.cumulativeBytes, from); i < entry.chunks.length; i++) {
			const chunkStart = i === 0 ? 0 : entry.cumulativeBytes[i - 1];
			if (chunkStart >= to) break;
			const chunkEnd = entry.cumulativeBytes[i];
			text += decodeChunkByteRange(
				entry.chunks[i],
				Math.max(from, chunkStart) - chunkStart,
				Math.min(to, chunkEnd) - chunkStart,
				chunkEnd - chunkStart,
			);
		}
		return text;
	}

	readTextSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const entry = this.#files.get(path);
		if (!entry) return Promise.reject(memoryFileNotFound(path));
		return Promise.resolve([sliceChunksHead(entry, prefixBytes), sliceChunksTail(entry, suffixBytes)]);
	}

	async scanLines(path: string, visit: (line: string) => boolean): Promise<void> {
		const entry = this.#files.get(path);
		if (!entry) throw memoryFileNotFound(path);
		for (const line of materializeMemoryEntry(entry).split("\n")) {
			if (visit(line)) return;
		}
	}

	writeText(path: string, content: string): Promise<void> {
		this.writeTextSync(path, content);
		return Promise.resolve();
	}

	writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (options?.commitGuard && !options.commitGuard()) return Promise.resolve();
		for (const ancestor of options?.expectedAncestors ?? []) {
			const entry = this.#files.get(ancestor.path);
			if (
				entry?.size !== ancestor.size ||
				sessionBodyDigest(materializeMemoryEntry(entry)) !== ancestor.fingerprint.digest
			) {
				throw new SessionWriteConflictError(ancestor.path, ancestor.size, entry?.size ?? null);
			}
		}
		if (options?.expectedBody) {
			const entry = this.#files.get(path);
			if (!entry || sessionBodyDigest(materializeMemoryEntry(entry)) !== options.expectedBody.digest) {
				throw new SessionWriteConflictError(path, options.expectedSize ?? null, entry?.size ?? null);
			}
		}
		this.writeTextSync(path, content, {
			expectedSize: options?.expectedSize,
			sessionId: options?.sessionId,
			spendCost: options?.spendCost,
		});
		return Promise.resolve();
	}

	rename(path: string, nextPath: string): Promise<void> {
		const entry = this.#files.get(path);
		if (!entry) return Promise.reject(memoryFileNotFound(path));
		const captured = this.#captured(path) ?? this.#captured(nextPath);
		if (captured) return Promise.reject(captured);
		this.#files.set(nextPath, entry);
		this.#files.delete(path);
		this.#incarnations.delete(path);
		this.#incarnations.delete(nextPath);
		return Promise.resolve();
	}

	unlink(path: string): Promise<void> {
		const captured = this.#captured(path);
		if (captured) return Promise.reject(captured);
		this.#files.delete(path);
		this.#incarnations.delete(path);
		return Promise.resolve();
	}
	deleteSessionWithArtifacts(_sessionPath: string): Promise<void> {
		return Promise.resolve();
	}

	drain(): Promise<void> {
		return Promise.resolve();
	}

	openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }): SessionStorageWriter {
		return new MemorySessionStorageWriter(this, path, options);
	}
}
