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
import { type FsError, hasFsCode, isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { peekFileEnds, readFileRange } from "@oh-my-pi/pi-utils/peek-file";
import { isPidAlive } from "@oh-my-pi/pi-utils/pid";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { moveFileAcrossDevices } from "../utils/atomic-file";
import { inflateArchivedBytes, isArchivedSessionPath } from "./session-archive";
import type { SessionBlobTier } from "./blob-store";
import type {
	SessionStorageChunk,
	SessionStorageFullRead,
	SessionStorageIndexEntry,
	SessionStorageReadTitle,
} from "./indexed-session-storage";
import { SESSION_TITLE_SLOT_BYTES, type SessionTitleSlotEntry } from "./session-entries";
import { assertStoredSessionRange } from "./session-entry-ranges";
import { CANONICAL_SESSION_ID_RE } from "./session-id-format";
import { eexist } from "./session-storage-errors";
import {
	overlayTitleSlotContent,
	parseTitleSlotFromContent,
	parseTitleSlotLine,
	type SessionTitleUpdate,
	serializeTitleSlot,
} from "./session-title-slot";

/** Flags of the held transcript descriptor on the file a path holds: appends of `a`, writes from the start of `w`. */
const SESSION_APPEND_FLAGS = fs.constants.O_WRONLY | fs.constants.O_APPEND;
const SESSION_TRUNCATE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_TRUNC;
/** Flags that make the held descriptor's file (`a` adds `O_APPEND`); `O_EXCL` takes no file that appeared as made. */
const SESSION_CREATE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
const utf8Decoder = new TextDecoder("utf-8");
/** A read from an offset: a U+FEFF there is the text's own character, not a byte order mark. */
const utf8DecoderKeepingBom = new TextDecoder("utf-8", { ignoreBOM: true });

/** A listing of a directory that does not exist (or is a file): empty, not a fault. */
function isMissingDirectory(err: unknown): boolean {
	return isEnoent(err) || hasFsCode(err, "ENOTDIR");
}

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
 * The file a rewrite must land in, and whose publish lock the session file's rewrites, appends, moves and deletes
 * take: the referent when `fpath` is a symlink.
 *
 * A rewrite stages a body beside the path and renames it over it, which
 * replaces a symlink rather than the transcript it points at. A transcript
 * staged into `--session-dir` as a symlink would then stop being one: the
 * staged file would keep every turn before the rewrite while a new regular
 * file beside it took the rest, and losing the staging directory would lose
 * them (#15878). Appends write through an open descriptor, which follows the
 * link, and take the referent's lock too: a lock beside the link would let an
 * append land in the referent while a rewrite's rename replaces it.
 */
export function sessionPublishTarget(fpath: string): string {
	try {
		if (fs.lstatSync(fpath).isSymbolicLink()) return fs.realpathSync(fpath);
	} catch {
		// Not there, or not readable: the publish's own checks report that.
	}
	return fpath;
}

/**
 * Which file `stats` describe: its device, inode and birth time. Appends and in-place writes keep it; a file renamed
 * over the path has another inode, or, where the filesystem reuses a freed inode number, another birth time on a
 * filesystem that keeps one.
 */
export function fileIdentity(stats: fs.BigIntStats): string {
	return `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`;
}

/** A stored file's size and {@link fileIdentity}, from one stat ({@link SessionStorage.identifySync}). */
export interface SessionFileIdentity {
	size: number;
	identity: string;
}

/**
 * Whether `storage` names its files ({@link SessionStorage.identifySync}), the one test for whether a caller sends it
 * a file's identity as a precondition (`expectedIdentity`, a writer's or a move's `expected`). A store without it
 * gets size-only preconditions: what a caller expects there holds the empty identity, which matches no file, so a
 * wrapper that passes every argument on to a store that names its files, without passing on `identifySync`, would
 * otherwise refuse each write after a read.
 */
export function namesFiles(storage: SessionStorage): boolean {
	return storage.identifySync !== undefined;
}

/**
 * Where an {@link ExpectedFile} came from, which decides how a manager may take it ({@link ExpectedFileSlot.adopt}):
 * `write`, a storage call that changed the file and measured what it left, under its publish lock on file storage;
 * `read`, a whole read whose stats before and after it agree; `unknown`, anything that proves no file (a stat by
 * name, a new target, a write the storage did not report on a store that names its files), whose identity matches none.
 */
export type ExpectedFileOrigin = "write" | "read" | "unknown";

const MINT: unique symbol = Symbol("ExpectedFile");

/**
 * What a session manager expects at `path`: the file a storage call of its own left there, or a whole read found,
 * measured by the storage itself. Immutable, and produced only here: a manager holds one in an
 * {@link ExpectedFileSlot} and writes against it.
 */
export class ExpectedFile {
	readonly origin: ExpectedFileOrigin;
	readonly path: string;
	/** Byte length; `null` when the path holds no file. */
	readonly size: number | null;
	/** {@link fileIdentity} on a store that names its files; `""` on any other store, and where none is known, which no file matches. */
	readonly identity: string;
	/** Whether the file starts with a title slot. */
	readonly titleSlot: boolean;
	/** On a store that keeps one beside the size and names no files (SQL storage's `mtime_ms`), the stored write time a read found. */
	readonly storedTime: number | undefined;

	constructor(
		mint: typeof MINT,
		origin: ExpectedFileOrigin,
		path: string,
		size: number | null,
		identity: string,
		titleSlot: boolean,
		storedTime?: number,
	) {
		if (mint !== MINT) throw new TypeError("Only session storage produces an ExpectedFile");
		this.origin = origin;
		this.path = path;
		this.size = size;
		this.identity = identity;
		this.titleSlot = titleSlot;
		this.storedTime = storedTime;
		Object.freeze(this);
	}
}

function mintExpectedFile(
	origin: ExpectedFileOrigin,
	path: string,
	size: number | null,
	identity: string,
	titleSlot: boolean,
	storedTime?: number,
): ExpectedFile {
	return new ExpectedFile(MINT, origin, path, size, identity, titleSlot, storedTime);
}

/** What a manager expects at a path it has neither written nor read: no file, which its first write must find. */
export function absentExpectedFile(path: string): ExpectedFile {
	return mintExpectedFile("unknown", path, null, "", false);
}

/** `current` with its file no longer known: a write against it on a store that names its files reads the file back first. */
export function unknownExpectedFile(current: ExpectedFile): ExpectedFile {
	return mintExpectedFile("unknown", current.path, current.size, "", current.titleSlot);
}

/**
 * The file a store that names no files reports for a whole write its backend confirmed: the `size` bytes the backend
 * stored, whether they start with a title slot, and no identity.
 */
export function confirmedExpectedFile(path: string, size: number, titleSlot: boolean): ExpectedFile {
	return mintExpectedFile("write", path, size, "", titleSlot);
}

/**
 * The value of a write `storage` applied to `path` without reporting the file it left, `size` bytes long: a store
 * that names no files reports none for an append or a title change, and its size is its witness; elsewhere only a
 * wrapper that did not pass the report on does that, and the value on a store that names its files is `unknown`.
 */
export function unreportedExpectedFile(
	storage: SessionStorage,
	path: string,
	size: number | null,
	titleSlot: boolean,
): ExpectedFile {
	return mintExpectedFile(storage.identifySync ? "unknown" : "write", path, size, "", titleSlot);
}

/**
 * What `storage` holds at `path` by its own answer, on a store that names no files: its size, and its stored write
 * time where it keeps one. On a store that names its files a stat by name proves no file, so the value there is
 * `unknown`.
 */
export function storedExpectedFile(storage: SessionStorage, path: string): ExpectedFile {
	if (!storage.existsSync(path)) return absentExpectedFile(path);
	const stat = storage.statSync(path);
	if (storage.identifySync) return mintExpectedFile("unknown", path, stat.size, "", false);
	return mintExpectedFile("read", path, stat.size, "", false, stat.mtimeMs);
}

/** A whole read of a stored file in progress ({@link readWitness}). */
export interface ReadWitness {
	/** The file read, given the bytes the read consumed (`null`: none there) and whether it found a title slot. */
	end(size: number | null, titleSlot: boolean): ExpectedFile;
}

const UNREADABLE: unique symbol = Symbol("unreadable");

function identifiedOrAbsent(storage: SessionStorage, path: string): SessionFileIdentity | null | typeof UNREADABLE {
	try {
		return storage.identifySync!(path);
	} catch (error) {
		return isEnoent(error) ? null : UNREADABLE;
	}
}

/**
 * Start a whole read of `path` through `storage`. On a store that names its files the storage stats the path now and
 * again at `end`, when the read's value is made: the value is `read` only when both stats found the same file at the
 * size the read consumed, or both found none, and `unknown` otherwise, so a file renamed over the path, or a write
 * that landed while the read ran, has the file read again before anything writes it. Elsewhere the value is the
 * read's size with an empty identity, and its stored write time where the store keeps one.
 */
export function readWitness(storage: SessionStorage, path: string): ReadWitness {
	if (!storage.identifySync) {
		return {
			end: (size, titleSlot) => {
				let storedTime: number | undefined;
				if (size !== null) {
					try {
						storedTime = storage.statSync(path).mtimeMs;
					} catch {
						// Gone since the read: the read's size stays its witness.
					}
				}
				return mintExpectedFile("read", path, size, "", titleSlot, storedTime);
			},
		};
	}
	const before = identifiedOrAbsent(storage, path);
	return {
		end: (size, titleSlot) => {
			const after = identifiedOrAbsent(storage, path);
			if (before === null && after === null && size === null)
				return mintExpectedFile("read", path, null, "", titleSlot);
			const unchanged =
				before !== null &&
				before !== UNREADABLE &&
				after !== null &&
				after !== UNREADABLE &&
				after.identity === before.identity &&
				after.size === before.size &&
				after.size === size;
			if (!unchanged) return mintExpectedFile("unknown", path, size, "", titleSlot);
			return mintExpectedFile("read", path, size, after.identity, titleSlot);
		},
	};
}

/** How a manager takes an {@link ExpectedFile} ({@link ExpectedFileSlot.adopt}). */
export type AdoptHow = "own" | "observed" | "unknown";

/**
 * The file a session manager expects at its session path, as one {@link ExpectedFile}. {@link adopt} is its only
 * change, and it takes a value produced as `how` says: `own` for a value a storage call of this slot's owner returned
 * to it ({@link receiver}), `observed` for any other value storage measured (a read, a handed-over file), `unknown`
 * for one that proves no file.
 *
 * No value is adopted after a newer one, by three rules its owner keeps:
 * - a storage call's report is adopted inside that call: on file storage under its lock, before any other write can
 *   land; on a store that confirms its writes later, at the backend's confirmation, in the path's write order;
 * - a read's value is made at the read's end ({@link readWitness}), and is `unknown` when a write overlapped the read;
 * - an acknowledgement that returns after its call records what that call left only if no restore (the entry
 *   generation, on every store) and no later write of the owner ran since the call was made. The store's own
 *   `defersSyncPublish` picks which writes count. A store that lands each write as it is made (file storage) counts
 *   any write of the owner, by its disk epoch. A store that defers its publishes lands them in the order they were
 *   issued, so a write issued before the call cannot supersede it there, and only a later deferred publish does, by
 *   the deferred-publish generation.
 */
export class ExpectedFileSlot {
	#value: ExpectedFile | undefined;
	readonly #issued = new WeakSet<ExpectedFile>();

	get value(): ExpectedFile | undefined {
		return this.#value;
	}

	/** The value when it describes `path`. */
	at(path: string | undefined): ExpectedFile | undefined {
		const value = this.#value;
		return value !== undefined && value.path === path ? value : undefined;
	}

	/**
	 * The precondition of a whole write of `path` to `storage`: the value's size, with its identity where the storage
	 * names its files ({@link namesFiles}), or, with none for that path, no file; the write's report goes to
	 * `received` as this owner's.
	 */
	writeOptions(
		storage: SessionStorage,
		path: string,
		received: (next: ExpectedFile) => void,
	): SessionStorageWriteOptions {
		const expected = this.at(path);
		const options: SessionStorageWriteOptions = {
			expectedSize: expected ? expected.size : null,
			onPublished: this.receiver(received),
		};
		if (namesFiles(storage)) options.expectedIdentity = expected?.identity ?? "";
		return options;
	}

	/** A report callback for a storage call of this slot's owner: it hands `received` the value the call produced, as this owner's. */
	receiver(received: (next: ExpectedFile) => void): (next: ExpectedFile) => void {
		return next => {
			this.#issued.add(next);
			received(next);
		};
	}

	/** {@link unreportedExpectedFile} of a write of this slot's owner: this owner's when the store names no files. */
	unreported(storage: SessionStorage, path: string, size: number | null, titleSlot: boolean): ExpectedFile {
		const next = unreportedExpectedFile(storage, path, size, titleSlot);
		if (next.origin === "write") this.#issued.add(next);
		return next;
	}

	/** Take `next` as the file expected at its path; returns `false`, and keeps the value held, when it may not. */
	adopt(next: ExpectedFile, how: AdoptHow): boolean {
		if (how === "own" ? !this.#issued.has(next) : (how === "unknown") !== (next.origin === "unknown")) return false;
		this.#value = next;
		return true;
	}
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
	 */
	append(line: string): Promise<void>;
	/**
	 * Synchronous append when the backend can apply the line before return.
	 * File and memory implement this so {@link SessionManager} can latch the
	 * first write failure before the appending call returns (surfaced by a later
	 * flushSync/close/next append — the turn loop does not throw from append).
	 * Indexed backends update the local index immediately and queue remote I/O.
	 */
	appendSync?(line: string): void;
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
	 * With a numeric `expectedSize`, the identity ({@link SessionStorage.identifySync}) the target must have: a file
	 * another process renamed over the path can measure the expected size. `""` matches no file. Callers send it only
	 * to a store that names its files ({@link namesFiles}).
	 */
	expectedIdentity?: string;
	/**
	 * Called once the write landed, with the file it left at the path: on file storage under the publish lock, before
	 * the call returns; on a store that confirms writes later, when its backend confirmed this one, in the path's write
	 * order ({@link confirmedExpectedFile}).
	 */
	onPublished?: (next: ExpectedFile) => void;
	/**
	 * Called before the write goes to the backend with the time it stores beside the body, the value a later
	 * {@link SessionStorage.statSync} of the write that landed gives. It is later than the time of every write the store
	 * knows. A store that keeps no such time does not call it.
	 */
	onSent?: (mtimeMs: number) => void;
}

/** A delete of a session file that reports the file it left at the path ({@link SessionStorage.deleteSessionWithArtifacts}). */
export interface SessionStorageDeleteOptions {
	/** Called once the session file is gone, under the lock the delete held, with what is at the path now: no file. */
	onDeleted?: (next: ExpectedFile) => void;
}

/** A move of a session file that checks and reports the file it moves ({@link SessionStorage.rename}). */
export interface SessionStorageMoveOptions {
	/**
	 * The file the caller expects at the source now: another file there is refused (`replaced`), and nothing moves.
	 * Read at each check of the source, so a write of the caller's own that lands while a copy runs is its file.
	 */
	expected: () => ExpectedFile;
	/** Called under the move's publish locks once the file is at the destination, with the file the caller expects there. */
	onMoved: (next: ExpectedFile) => void;
}

/**
 * The session changed after a writer loaded it, so replacing it would discard
 * another writer's durable entries.
 */
export class SessionWriteConflictError extends Error {
	readonly path: string;
	readonly expectedSize: number | null;
	readonly actualSize: number | null;
	/** The path holds a file of the expected size other than the one the writer expected. */
	readonly replaced: boolean;

	constructor(path: string, expectedSize: number | null, actualSize: number | null, replaced = false) {
		const expected = expectedSize === null ? "missing" : `${expectedSize} bytes`;
		const actual = actualSize === null ? "missing" : `${actualSize} bytes`;
		super(
			`Session file changed before rewrite: ${path} (expected ${expected}, found ${actual}${replaced ? " in a file another writer put there" : ""}).`,
		);
		this.name = "SessionWriteConflictError";
		this.path = path;
		this.expectedSize = expectedSize;
		this.actualSize = actualSize;
		this.replaced = replaced;
	}
}

/** A move across filesystems found its source changed during each of its copies, and moved nothing. */
export class SessionMoveUnstableError extends Error {
	readonly path: string;

	constructor(path: string, copies: number) {
		super(
			`Session file ${JSON.stringify(path)} changed during each of ${copies} copies of a move; nothing was moved.`,
		);
		this.name = "SessionMoveUnstableError";
		this.path = path;
	}
}

/**
 * The stats of the file at `source`, a move's, when it is the one `expected` names (identity and size); throws
 * {@link SessionWriteConflictError} otherwise, and the stat's own error for a source that is gone.
 */
function expectedSource(source: string, expected: ExpectedFile): fs.BigIntStats {
	const actual = fs.statSync(source, { bigint: true });
	const size = Number(actual.size);
	if (size !== expected.size) throw new SessionWriteConflictError(source, expected.size, size);
	if (expected.identity === "" || fileIdentity(actual) !== expected.identity) {
		throw new SessionWriteConflictError(source, expected.size, size, true);
	}
	return actual;
}

/**
 * A chunked read ({@link SessionStorage.readChunks}) met a session that a full
 * write or a delete replaced after the read began, so the bytes it had yielded
 * and the rest would mix two bodies. Reading the session again from its start
 * sees one body.
 */
export class SessionReadConflictError extends Error {
	readonly path: string;

	constructor(path: string) {
		super(`Session file ${JSON.stringify(path)} was replaced or removed while it was read; read it again.`);
		this.name = "SessionReadConflictError";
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
 * The kinds of refused write. An outage ends when the store comes back, so a session waits for a write to land on the
 * same store: one that is `away` (down, turning connections away, a server that is read-only for now) takes no write at
 * all, while a `partial` one (a full disk, a row another transaction holds) can refuse one write and take a smaller or
 * another one. A `permission` refusal (a directory or database the process may not write, a read-only mount) ends only
 * when someone changes the permission, which no write of another session shows: the session starts, and only its own
 * writes try again.
 */
type StoreRefusal = "away" | "partial" | "permission";

/** Which kind an error that wraps several refusals has: the first of these among them. */
const REFUSAL_KINDS: readonly StoreRefusal[] = ["away", "partial", "permission"];

/**
 * The code of {@link storeUnavailable}'s errors: a store omp knows no error codes of (a
 * `SessionStorageModuleHost` provider's) that cannot reach its backing service for now.
 */
const SESSION_STORE_UNAVAILABLE_CODE = "ERR_SESSION_STORE_UNAVAILABLE";
/** The code of the SQL store's own refusal to write to a database whose default is read-only. */
export const SESSION_STORE_READ_ONLY_CODE = "ERR_SESSION_STORE_READ_ONLY";

/**
 * Error codes of a store that refuses writes, by kind: a file system that is full (`ENOSPC`, `EDQUOT`),
 * or that is read-only or denies the write; Bun's SQL client with a PostgreSQL or MySQL connection refused,
 * closed, not made or not answered; a SQLite database that is full, or read-only; and a provider's store that
 * cannot reach its service ({@link storeUnavailable}).
 */
const STORE_REFUSED_CODES: Record<string, StoreRefusal> = {
	ENOSPC: "partial",
	EDQUOT: "partial",
	EROFS: "permission",
	EACCES: "permission",
	EPERM: "permission",
	ERR_POSTGRES_CONNECTION_REFUSED: "away",
	ERR_POSTGRES_CONNECTION_FAILED: "away",
	ERR_POSTGRES_CONNECTION_CLOSED: "away",
	ERR_POSTGRES_CONNECTION_TIMEOUT: "away",
	ERR_MYSQL_CONNECTION_REFUSED: "away",
	ERR_MYSQL_CONNECTION_FAILED: "away",
	ERR_MYSQL_CONNECTION_CLOSED: "away",
	ERR_MYSQL_CONNECTION_TIMEOUT: "away",
	SQLITE_FULL: "partial",
	SQLITE_READONLY: "permission",
	[SESSION_STORE_UNAVAILABLE_CODE]: "away",
};

/**
 * The codes among them of a store that went away with a write on its way: its COMMIT may have landed with only the
 * answer lost. A connection refused or never made carried no write.
 */
const UNANSWERED_CODES: ReadonlySet<string> = new Set([
	"ERR_POSTGRES_CONNECTION_CLOSED",
	"ERR_POSTGRES_CONNECTION_TIMEOUT",
	"ERR_MYSQL_CONNECTION_CLOSED",
	"ERR_MYSQL_CONNECTION_TIMEOUT",
	SESSION_STORE_UNAVAILABLE_CODE,
]);

/**
 * The error a store throws for a write its backing service could not take for now (a server that is
 * down or unreachable). omp counts it as an outage, as a refused PostgreSQL connection: a session keeps
 * its entries and writes them once the store accepts writes again. `cause` is the transport's own error.
 */
export function storeUnavailable(message: string, cause?: unknown): Error {
	const error = new Error(message, cause === undefined ? undefined : { cause });
	return Object.assign(error, { code: SESSION_STORE_UNAVAILABLE_CODE });
}

/**
 * PostgreSQL SQLSTATEs of a server that refuses writes for now (see {@link pgSqlStateRefusal}): a
 * read-only transaction (25006, a pooled backend left read-only), a transaction ended for idleness
 * (25P03), a full disk (53100), too many connections (53300), and a server that ends or refuses
 * connections (57P01-57P03). PgBouncer forwards a server's login error to its clients with the
 * server's SQLSTATE, except 57P03, for which they wait.
 */
const STORE_REFUSED_SQLSTATES: Record<string, StoreRefusal> = {
	"25006": "away",
	"25P03": "away",
	"53100": "partial",
	"53300": "away",
	"57P01": "away",
	"57P02": "away",
	"57P03": "away",
};
/**
 * PgBouncer sends every error of its own as SQLSTATE 08P01 (protocol violation), which PostgreSQL
 * sends for a malformed message. These texts mean it cannot reach the server, has no room for the
 * client or the query, gave up a login, lost the server connection mid-query, or is shutting down, for
 * now; every other 08P01 is not a refusal. Read from PgBouncer's source at every release from 1.22.0 to
 * 1.26.1; each text names the releases that send it and where it is in 1.26.1.
 */
const PGBOUNCER_REFUSALS: readonly string[] = [
	// 1.22.0 and later, janitor.c:344: a query waited query_wait_timeout for a server.
	"query_wait_timeout",
	// 1.22.0 and later, janitor.c:369: a login waited client_login_timeout for a server that is down.
	"client_login_timeout (server down)",
	// 1.22.0 and later, janitor.c:620 (:726 in 1.25.2): a login took longer than client_login_timeout, which a
	// client can meet alone while the server is well.
	"client_login_timeout",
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
		const errors: unknown[] = error.errors;
		if (errors.some(isWriterFault)) return false;
		return errors.some(inner => sqlStoreErrorIn(inner, depth + 1));
	}
	const { code } = error as { code?: unknown };
	if (typeof code === "string" && SQL_STORE_CODE_RE.test(code)) return true;
	return sqlStoreErrorIn(error.cause, depth + 1);
}

/**
 * Whether `error` is a refusal that ends when the store comes back (a full disk, a store that is down,
 * busy or read-only for now, a lock another transaction held past a write's bound), so a later write that lands on
 * the same store is the time to try again.
 * A permission refusal (`EACCES`, `EPERM`, `EROFS`, `SQLITE_READONLY`) is a refusal but not an outage.
 */
export function isSessionStoreOutage(error: unknown): boolean {
	const kind = refusalOf(error, 0);
	return kind === "away" || kind === "partial";
}

/**
 * Whether `error` is the refusal of a store that takes no write at all for now: it is away or read-only. A write that
 * lands after it therefore shows that the store takes whole writes again too, which it does not show of a full disk.
 */
export function refusesEveryWrite(error: unknown): boolean {
	return refusalOf(error, 0) === "away" || isReadOnlyStore(error);
}

/**
 * Whether `error`, or an error it wraps, leaves open what the store did with the write that met it: the connection
 * ended before the answer came, so only a read of the store tells. A server that ends its connections (57P01, 57P02),
 * and PgBouncer losing its server, end one the same way. Every other error is an answer, or met no write.
 */
export function leavesWriteOpen(error: unknown): boolean {
	return writeOpenIn(error, 0);
}

function writeOpenIn(error: unknown, depth: number): boolean {
	if (!(error instanceof Error) || depth > 4 || isWriterFault(error)) return false;
	if (error instanceof AggregateError) {
		const errors: unknown[] = error.errors;
		return errors.some(inner => writeOpenIn(inner, depth + 1));
	}
	const { code, errno } = error as { code?: unknown; errno?: unknown };
	if (typeof code !== "string") return writeOpenIn(error.cause, depth + 1);
	if (UNANSWERED_CODES.has(code)) return true;
	if (code !== "ERR_POSTGRES_SERVER_ERROR") return false;
	return errno === "57P01" || errno === "57P02" || (errno === "08P01" && isPgBouncerRefusal(error.message));
}

/**
 * Whether `error` is a statement that waited past its lock bound for another transaction: PostgreSQL
 * `lock_not_available` (SQLSTATE 55P03), MySQL and MariaDB `ER_LOCK_WAIT_TIMEOUT` (errno 1205, also MariaDB's
 * `NOWAIT` refusal), and MySQL's `ER_LOCK_NOWAIT` (errno 3572).
 */
export function isSessionStoreLockWait(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const errno = "errno" in error ? error.errno : undefined;
	return errno === "55P03" || errno === 1205 || errno === 3572;
}

const READ_ONLY_CODES: ReadonlySet<unknown> = new Set(["EROFS", "SQLITE_READONLY", SESSION_STORE_READ_ONLY_CODE]);

/**
 * Whether `error` says that the store is read-only: a read-only mount, SQLite's `SQLITE_READONLY`, the SQL store's own
 * refusal of a read-only default, and PostgreSQL's SQLSTATE 25006 for a write or 0A000 for the read-write transaction
 * the store asks for, which a server in recovery (a standby during a failover) refuses.
 */
export function isReadOnlyStore(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const { code, errno } = error as { code?: unknown; errno?: unknown };
	return READ_ONLY_CODES.has(code) || errno === "25006" || errno === "0A000";
}

/** The kind of refusal `error` is, `depth` wrappers in; deeper than four is none. */
function refusalOf(error: unknown, depth: number): StoreRefusal | undefined {
	if (!(error instanceof Error) || depth > 4 || isWriterFault(error)) return undefined;
	if (error instanceof AggregateError) {
		const errors: unknown[] = error.errors;
		if (errors.some(isWriterFault)) return undefined;
		const kinds = errors.map(inner => refusalOf(inner, depth + 1));
		return REFUSAL_KINDS.find(kind => kinds.includes(kind));
	}
	if (isSessionStoreLockWait(error)) return "partial";
	const { code } = error as { code?: unknown };
	if (typeof code !== "string") return refusalOf(error.cause, depth + 1);
	if (Object.hasOwn(STORE_REFUSED_CODES, code)) return STORE_REFUSED_CODES[code];
	return code === "ERR_POSTGRES_SERVER_ERROR" ? pgSqlStateRefusal(error) : undefined;
}

/** The kind of refusal a PostgreSQL server error, as Bun's client gives it, is (its SQLSTATE is `errno`). */
function pgSqlStateRefusal(error: Error): StoreRefusal | undefined {
	const { errno } = error as { errno?: unknown };
	if (typeof errno !== "string") return undefined;
	if (errno === "08P01") return isPgBouncerRefusal(error.message) ? "away" : undefined;
	return Object.hasOwn(STORE_REFUSED_SQLSTATES, errno) ? STORE_REFUSED_SQLSTATES[errno] : undefined;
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
	 * lease to go or expire, then claim. Without it a held claim refuses at
	 * once. A SQLite claim, an OS lock that names no lease, does neither:
	 * either way it keeps trying the lock for a moment, and never tries it
	 * again past this (see `SQLITE_CLAIM_RELEASE_WINDOW_MS` in
	 * sql-session-storage.ts).
	 */
	waitMs?: number;
	/** Called once, when the claim must wait, with the process that holds it. */
	onWait?: (holder: SessionClaimHolder) => void;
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

export interface SessionStorage {
	/** A worker may use its own file-storage default for these same transcripts; omitted means keep runs inline. */
	readonly crossesWorkerBoundary?: boolean;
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
	 * How long, in milliseconds from its first such failure, `SessionManager` keeps sending again the entries of a
	 * live session whose write failed with a lock wait past its bound ({@link isSessionStoreLockWait}) before it
	 * reports that failure: the SQL store's lease expiry. Unset: the failure is reported at once. Set together with
	 * {@link lockWaitSettleMs}.
	 */
	readonly lockWaitWindowMs?: number;
	/**
	 * How long, in milliseconds, `SessionManager` waits past {@link lockWaitWindowMs} for a send still on its way
	 * before it reports the failure: the longest a write of this store waits for a lock it does not get (the SQL
	 * store's fence bound). Set together with {@link lockWaitWindowMs}.
	 */
	readonly lockWaitSettleMs?: number;
	/**
	 * Resolve once every write this storage queued for `path` has been confirmed
	 * by, or rejected by, the backing store. In-body backends never queue, so
	 * they omit this; {@link defersSyncPublish} marks the backends that provide
	 * it.
	 */
	confirmWrites?(path: string): Promise<void>;
	ensureDirSync(dir: string): void;
	existsSync(path: string): boolean;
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
	 * reading. With `options`, file storage writes the slot only into the file
	 * they expect, and only when it starts with a slot, under the publish lock,
	 * and reports that file; another file, or one without a slot, is refused
	 * with {@link SessionWriteConflictError} and nothing is written.
	 */
	updateSessionTitle(path: string, update: SessionTitleUpdate, options?: SessionStorageWriteOptions): Promise<void>;
	statSync(path: string): SessionStorageStat;
	/**
	 * The size of the file at `path` and which file it is ({@link fileIdentity}), from one stat; throws as
	 * {@link statSync} does. Only file storage implements it: there another process can rename a file over the path,
	 * which the size alone does not show. A key-indexed store has no file to rename over (its writes are checked
	 * against the row's size under the session's claim), and memory storage has no other writer.
	 */
	identifySync?(path: string): SessionFileIdentity;
	/**
	 * The stored byte length from a fresh backend read, before any display title overlay, with the stored time of
	 * the write that left it where the store keeps one beside the size (SQL storage's `mtime_ms`). Indexed backends
	 * provide this so a writer compares its loaded size with the stored size, not the display size
	 * {@link readTextFrom} reports, and tells a body another holder rewrote to the same size by its time.
	 */
	readStoredStat?(path: string): Promise<{ size: number; mtimeMs?: number }>;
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
	/**
	 * Whether `error`, which a whole write of this storage ({@link writeTextAtomic}, {@link writeLinesAtomic}) threw,
	 * proves that the write stored nothing: `SessionManager` then does not read the transcript back to look for the
	 * body. Optional: without it every failed whole write is read back.
	 */
	storedNothing?(error: unknown): boolean;
	/**
	 * Move `path` to `nextPath`. With `options`, file storage moves only the file they expect, under the publish
	 * locks of both paths, and reports it at the destination; a rename across filesystems fails with `EXDEV` as it
	 * does without them (see {@link FileSessionStorage.moveAcrossDevices}). Callers send `options` only to a store
	 * that names its files ({@link namesFiles}).
	 */
	rename(path: string, nextPath: string, options?: SessionStorageMoveOptions): Promise<void>;
	/**
	 * {@link rename} that never replaces: when `nextPath` is taken, including
	 * by another client of a shared store while the rename runs, it rejects
	 * with `EEXIST` naming `nextPath` and changes neither path. Optional: only
	 * key-indexed backends (`session.storage: sql`) implement it.
	 */
	renameNoReplace?(path: string, nextPath: string): Promise<void>;
	unlink(path: string): Promise<void>;
	deleteSessionWithArtifacts(sessionPath: string, options?: SessionStorageDeleteOptions): Promise<void>;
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
	 * expire) or when `sessionPath` now holds a different session. Only SQL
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
	 * Whether this process holds, as the storage has confirmed it, the claim
	 * {@link claimSession} took on `sessionId` at `sessionPath`: file storage
	 * holds the session's OS lock (not the release `claimSession` gives where
	 * the lock cannot be taken); SQL storage's claim statement has answered
	 * that it holds the lease, and the last heartbeat the database answered is
	 * recent enough to prove it still does (a claim that is pending, lapsed or
	 * lost is not confirmed). While it is, no other omp process writes the
	 * session, so a reader may answer from stored bytes it read and proved
	 * earlier in the same operation instead of reading them again. False for a
	 * session this process does not claim. A storage without it confirms no
	 * claim.
	 */
	sessionClaimConfirmed?(sessionId: string, sessionPath: string): boolean;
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
	deleteSessionWithArtifactsIf?(
		sessionPath: string,
		shouldDelete: (content: string) => boolean,
		options?: SessionStorageDeleteOptions,
	): Promise<boolean>;
	/**
	 * `expected`, on a store that names its files ({@link identifySync}), gives the file the path must hold when an
	 * append lands, read under the writer's publish lock: an append that finds another file there, or none expected,
	 * throws {@link SessionWriteConflictError} (`replaced`) and writes nothing. `onAppended` then gets the file the
	 * append left, measured under that lock. Opening the writer changes the file only to make one at a path that holds
	 * none, or to truncate the one there (`w`); it does so under the same lock, only where `expected` allows it (no file
	 * expected there, or for a truncate the very file expected), else it throws {@link SessionWriteConflictError} and
	 * changes nothing, and `onAppended` gets the empty file it left. Callers send `expected` only to a store that names
	 * its files ({@link namesFiles}); a store that names no files ignores both.
	 */
	openWriter(
		path: string,
		options?: {
			flags?: "a" | "w";
			onError?: (err: Error) => void;
			expected?: () => ExpectedFile | undefined;
			onAppended?: (next: ExpectedFile) => void;
		},
	): SessionStorageWriter;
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
	 * Wait until this storage may queue more transcript appends. Returns `undefined` at once, with nothing to
	 * await, while the appends it has queued and not yet settled are at or under the point where its turns start
	 * to wait (not a bound on what it queues), or once `signal` has fired; otherwise a promise that resolves once
	 * enough of them settle or `signal` fires. An agent session waits before each model request and before each
	 * tool result it appends, so a backend that falls behind slows the turns instead of holding their lines in
	 * memory. Storage that never makes turns wait omits it.
	 */
	waitForAppendAdmission?(signal?: AbortSignal): Promise<void> | undefined;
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

class FileSessionStorageWriter implements SessionStorageWriter {
	#fd: number;
	/** Identity of the file `#fd` is open on: fixed for the descriptor's lifetime, so read once per descriptor. */
	#heldIdentity: { ino: bigint; dev: bigint } | undefined;
	#fpath: string;
	#publishLock: ((append: () => void, landed: () => boolean) => void) | undefined;
	#expected: (() => ExpectedFile | undefined) | undefined;
	#onAppended: ((next: ExpectedFile) => void) | undefined;
	/** The file the append under way checked at the path, which its report names. */
	#appendingTo: { identity: string; expected: ExpectedFile } | undefined;
	#closed = false;
	#error: Error | undefined;
	#onError: ((err: Error) => void) | undefined;

	constructor(
		fpath: string,
		options?: {
			flags?: "a" | "w";
			onError?: (err: Error) => void;
			expected?: () => ExpectedFile | undefined;
			onAppended?: (next: ExpectedFile) => void;
			publishLock?: (append: () => void, landed: () => boolean) => void;
		},
	) {
		this.#fpath = fpath;
		this.#publishLock = options?.publishLock;
		this.#expected = options?.expected;
		this.#onAppended = options?.onAppended;
		this.#onError = options?.onError;
		const flags = options?.flags ?? "a";
		// Ensure parent directory exists
		const dir = path.dirname(fpath);
		if (!fs.existsSync(dir)) {
			fs.mkdirSync(dir, { recursive: true });
		}
		// Open file once, keep fd for lifetime
		let fd = -1;
		const open = (): void => {
			fd = this.#openChecked(flags);
		};
		// Making or truncating the file changes it, so it runs under the lock appends and rewrites take.
		if (this.#publishLock) this.#publishLock(open, () => true);
		else open();
		this.#fd = fd;
		// Register for cleanup if abandoned without close()
		writerRegistry.register(this, this.#fd, this);
	}

	/**
	 * Open the descriptor appends write through. Opening the file the path holds for `a` changes nothing. Making a file
	 * at a path that holds none, or truncating the one there for `w`, changes the file: with `expected`, only where it
	 * allows that (no file expected there, or for a truncate the very file expected), else
	 * {@link SessionWriteConflictError} and nothing changes. `onAppended` then gets the empty file left there, measured
	 * by name, as storage takes every identity.
	 */
	#openChecked(flags: "a" | "w"): number {
		const fpath = this.#fpath;
		let found: fs.BigIntStats | undefined;
		if (flags === "a") {
			try {
				return fs.openSync(fpath, SESSION_APPEND_FLAGS);
			} catch (err) {
				if (!isEnoent(err)) throw err;
			}
		} else {
			try {
				found = fs.statSync(fpath, { bigint: true });
			} catch (err) {
				if (!isEnoent(err)) throw err;
			}
		}
		if (this.#expected) {
			const expected = this.#expected();
			if (found) {
				const size = Number(found.size);
				if (expected?.size !== size) throw new SessionWriteConflictError(fpath, expected?.size ?? null, size);
				if (expected.identity === "" || fileIdentity(found) !== expected.identity) {
					throw new SessionWriteConflictError(fpath, size, size, true);
				}
			} else if (expected !== undefined && expected.size !== null) {
				throw new SessionWriteConflictError(fpath, expected.size, null);
			}
		}
		const fd = fs.openSync(
			fpath,
			found ? SESSION_TRUNCATE_FLAGS : SESSION_CREATE_FLAGS | (flags === "a" ? fs.constants.O_APPEND : 0),
		);
		if (!this.#onAppended) return fd;
		try {
			const left = fs.statSync(fpath, { bigint: true });
			this.#onAppended(mintExpectedFile("write", fpath, Number(left.size), fileIdentity(left), false));
		} catch (err) {
			fs.closeSync(fd);
			throw err;
		}
		return fd;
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
	 * interleave, so re-open the live path when its identity changed. A file at
	 * the path other than the one the session expects (`expected`, compared with
	 * a by-name stat, as storage takes every identity) is neither followed nor
	 * written: the append throws {@link SessionWriteConflictError} (`replaced`).
	 * With `expected`, a path that holds no file throws it too: the held
	 * descriptor's file is then in no path, and an append to it saves nothing.
	 *
	 * Returns the size of the descriptor the next write appends to: while the
	 * path still names the held file, the one path identity read serves both the
	 * identity check and the append rollback point.
	 */
	#reopenIfReplaced(): number {
		this.#appendingTo = undefined;
		const held = this.#heldFile();
		const live = statPathByHandle(this.#fpath);
		if (!live) {
			if (this.#expected) throw new SessionWriteConflictError(this.#fpath, this.#expected()?.size ?? null, null);
			return fs.fstatSync(this.#fd).size;
		}
		if (this.#expected) {
			let named: fs.BigIntStats;
			try {
				named = fs.statSync(this.#fpath, { bigint: true });
			} catch (err) {
				if (isEnoent(err)) throw new SessionWriteConflictError(this.#fpath, this.#expected()?.size ?? null, null);
				throw err;
			}
			const expected = this.#expected();
			const identity = fileIdentity(named);
			if (expected === undefined || identity !== expected.identity) {
				const size = Number(named.size);
				throw new SessionWriteConflictError(this.#fpath, size, size, true);
			}
			this.#appendingTo = { identity, expected };
		}
		if (live.ino === held.ino && live.dev === held.dev) return Number(live.size);
		const nextFd = fs.openSync(this.#fpath, SESSION_APPEND_FLAGS);
		writerRegistry.unregister(this);
		try {
			fs.closeSync(this.#fd);
		} catch {
			// Replacing the descriptor abandoned the old one; nothing else to do.
		}
		this.#fd = nextFd;
		this.#heldIdentity = undefined;
		writerRegistry.register(this, nextFd, this);
		const next = fs.fstatSync(nextFd, { bigint: true });
		this.#heldIdentity = { ino: next.ino, dev: next.dev };
		return Number(next.size);
	}

	/**
	 * Whether the descriptor the last append wrote through is still the file the
	 * session path names. Without `expected`, a vanished path counts as landed:
	 * nothing replaced it, and `#reopenIfReplaced` would append to the same
	 * descriptor again. With it, a vanished path did not keep the line, and the
	 * append again refuses it.
	 */
	#holdsLivePath(): boolean {
		const held = this.#heldFile();
		const live = statPathByHandle(this.#fpath);
		if (!live) return !this.#expected;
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

	appendSync(line: string): void {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
		// Write in-body so software crash after the call still sees the entry.
		// Microtask batching used to leave completed transcript lines only in
		// memory until the next event-loop turn; process crash then lost every
		// post-checkpoint event. flush/flushSync remain no-op drains (no fsync).
		// The publish lock serializes the append against a concurrent rewrite's
		// check-then-rename, which would otherwise erase the appended turn.
		try {
			if (this.#publishLock) {
				this.#publishLock(
					() => {
						this.#writeNow(line, this.#reopenIfReplaced());
						const appendedTo = this.#appendingTo;
						if (appendedTo && this.#onAppended) {
							const size = fs.fstatSync(this.#fd).size;
							const { identity, expected } = appendedTo;
							this.#onAppended(mintExpectedFile("write", this.#fpath, size, identity, expected.titleSlot));
						}
					},
					() => this.#holdsLivePath(),
				);
			} else {
				this.#writeNow(line, fs.fstatSync(this.#fd).size);
			}
		} catch (err) {
			// A refused precondition wrote nothing to the file at the path: no later append can follow a gap there.
			if (err instanceof SessionWriteConflictError) throw err;
			throw this.#recordError(err);
		}
	}

	async append(line: string): Promise<void> {
		this.appendSync(line);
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
 * binary still interoperate through the same file they always have. Its
 * record names only the process, and a worker thread stopped inside the
 * region runs no `finally`, so its holder also keeps a kernel lock on the
 * lockfile, which ends with the thread. Among current writers the gate
 * serializes the whole claim, which also closes the two-reclaimer unlink
 * race (rJDh). Against a previous-binary peer the protocol degrades to its
 * released semantics, documented on the steal path. Appends claim the
 * lockfile only when a previous-binary publisher can be in flight (see
 * `#withAppendLock`), so a transcript line does not create and unlink a file
 * beside the session. The window that remains is non-cooperating writers
 * (plain editors), against which the size check still fails closed whenever
 * the skew is detectable.
 *
 * The region is held for microseconds and never yields, so no thread meets
 * its own claim; contention with another thread or process fails closed
 * after a short bounded wait instead of blocking the turn loop.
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
export function readSessionHeaderIdSync(sessionPath: string): string | undefined {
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
 * {@link sessionJournalLiveness} of the transcript at `sessionPath` on `storage`. Only a file's journal has a lease on
 * disk: a store that keeps keys as given (SQL, Redis, memory) keeps none there, so a lease another process holds, or
 * one of a copy, says nothing about its transcript. Its own claim keeps a second writer off the session it names. The
 * file a live session here writes at that path is the store's transcript only when both hold one session, so such a
 * path reads `here` when `storedId`, the id in the store's own row, is that session's, and `free` when it is another
 * or `undefined`. `storedId` counts only where {@link livenessNeedsStoredId} says so; file storage ignores it.
 */
export function storedJournalLiveness(
	sessionPath: string,
	storage: SessionStorage,
	storedId: string | undefined,
): SessionJournalLiveness {
	if (storage instanceof FileSessionStorage) return sessionJournalLiveness(sessionPath);
	return storedId !== undefined &&
		storedId === readSessionHeaderIdSync(sessionPath) &&
		sessionJournalLiveness(sessionPath) === "here"
		? "here"
		: "free";
}

/**
 * Whether {@link storedJournalLiveness} of `sessionPath` on `storage` rests on the id in the store's own row: a live
 * session here writes the file at that path, and `storage` is not file storage. A caller reads that id
 * (`readSessionHeaderId`) only then, so a path no session here writes costs no store read. The read yields: ask
 * {@link storedJournalLiveness} after it, and act on that answer with nothing awaited in between. An id does not
 * outlive a wait: another writer can replace the row meanwhile, so a question after one asks this, and reads, again.
 */
export function livenessNeedsStoredId(sessionPath: string, storage: SessionStorage): boolean {
	return (
		!(storage instanceof FileSessionStorage) &&
		sessionLeases.size > 0 &&
		sessionJournalLiveness(sessionPath) === "here"
	);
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

/** Approximate size (UTF-16 units synchronously, bytes through a sink or a spool read) buffered per write or read when streaming a body. */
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

/** `lines`, passed on as they are read, and whether the first of them, once read, is a title slot. */
function noteTitleSlot(lines: Iterable<string>): { lines: Iterable<string>; titleSlot: () => boolean } {
	let first: string | undefined;
	function* noting(): Generator<string> {
		for (const line of lines) {
			first ??= line;
			yield line;
		}
	}
	return { lines: noting(), titleSlot: () => first !== undefined && parseTitleSlotFromContent(first) !== undefined };
}

/** Write `slot`, a serialized title slot, over the first bytes of the file at `fpath`. */
function writeTitleSlotInPlace(fpath: string, slot: Buffer): void {
	const fd = fs.openSync(fpath, "r+");
	try {
		let offset = 0;
		while (offset < slot.length) {
			const written = fs.writeSync(fd, slot, offset, slot.length - offset, offset);
			if (written === 0) {
				throw new Error("Short write");
			}
			offset += written;
		}
	} catch (err) {
		throw toError(err);
	} finally {
		fs.closeSync(fd);
	}
}

/** Whether the file at `fpath` starts with a title slot. */
function fileStartsWithTitleSlot(fpath: string): boolean {
	const fd = fs.openSync(fpath, "r");
	try {
		const head = Buffer.alloc(SESSION_TITLE_SLOT_BYTES);
		const read = fs.readSync(fd, head, 0, head.length, 0);
		return parseTitleSlotFromContent(head.toString("utf-8", 0, read)) !== undefined;
	} finally {
		fs.closeSync(fd);
	}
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
 * Async {@link writeLinesToFileSync} through a buffered Bun file sink.
 * `target` must be a fresh path: a sink does not truncate an existing file.
 */
async function writeLinesToFile(target: string, lines: Iterable<string>): Promise<void> {
	const sink = Bun.file(target).writer({ highWaterMark: LINE_STREAM_CHUNK });
	try {
		for (const line of lines) {
			// Backpressured writes can reject after end() has otherwise completed.
			// Do not publish a partial transcript before every write is confirmed.
			const written = sink.write(line);
			if (typeof written !== "number") await written;
		}
	} catch (err) {
		try {
			// Release the descriptor so the caller can discard the staging file.
			await sink.end();
		} catch {
			// The write failure is the error worth reporting.
		}
		throw err;
	}
	await sink.end();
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
	readonly crossesWorkerBoundary = true;

	/** Check `options`' precondition against the file at `fpath`, under its publish lock; returns that file's stats. */
	#assertExpected(fpath: string, options: SessionStorageWriteOptions | undefined): fs.BigIntStats | undefined {
		const expectedSize = options?.expectedSize;
		if (expectedSize === undefined) return undefined;
		let actual: fs.BigIntStats | undefined;
		try {
			actual = fs.statSync(fpath, { bigint: true });
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		const actualSize = actual ? Number(actual.size) : null;
		if (actualSize !== expectedSize) {
			throw new SessionWriteConflictError(fpath, expectedSize, actualSize);
		}
		const expectedIdentity = options?.expectedIdentity;
		if (actual && expectedIdentity !== undefined && fileIdentity(actual) !== expectedIdentity) {
			throw new SessionWriteConflictError(fpath, expectedSize, actualSize, true);
		}
		return actual;
	}

	/**
	 * {@link SessionStorageWriteOptions.onPublished} of the staged file `staged` describes, which a publish to `fpath`
	 * just renamed into place: its stats were taken by its private name before the rename, so no file renamed over the
	 * path after it can stand in for it.
	 */
	#reportPublished(
		fpath: string,
		staged: fs.BigIntStats | undefined,
		titleSlot: boolean,
		options: SessionStorageWriteOptions | undefined,
	): void {
		if (!staged || !options?.onPublished) return;
		options.onPublished(mintExpectedFile("write", fpath, Number(staged.size), fileIdentity(staged), titleSlot));
	}

	#publishLockPath(fpath: string): string {
		return path.join(path.dirname(fpath), `.${path.basename(fpath)}.lock`);
	}

	/**
	 * Run `task` (the freshness check through the final rename) while holding
	 * the cross-process publish lock for `fpath`. The OS gate is acquired
	 * first and released last, so the lockfile claim below only ever runs
	 * while this process provably owns the name.
	 */
	#withPublishLock(fpath: string, task: () => void): void {
		const lockPath = this.#publishLockPath(fpath);
		// The lock lives beside the session file: the directory may not exist
		// yet when the first publish creates it (writeTextSync creates it for
		// the temp file, but the lock claim runs first). Match that behavior
		// so a first publish to a new directory does not fail with ENOENT.
		this.ensureDirSync(path.dirname(lockPath));
		const osGate = this.#acquireOsPublishLock(fpath, this.#osGatePath(lockPath));
		try {
			const claim = this.#acquirePublishLock(fpath, lockPath);
			try {
				task();
			} finally {
				this.#releasePublishLock(fpath, lockPath, claim);
			}
		} finally {
			osGate.release();
		}
	}

	#releasePublishLock(fpath: string, lockPath: string, claim: NativeFileLock): void {
		try {
			fs.unlinkSync(lockPath);
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to remove session publish lock", { sessionFile: fpath, lockPath });
			}
		}
		claim.release();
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
			const claim = this.#acquirePublishLock(fpath, lockPath);
			try {
				if (!appended || !landed()) append();
			} finally {
				this.#releasePublishLock(fpath, lockPath, claim);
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
				const gate = NativeFileLock.tryAcquire(gatePath);
				if (gate.acquired) return gate;
				gate.release();
			}
			if (lastAttempt || (!held && Date.now() >= deadline)) {
				throw new SessionLockError(fpath, "another writer holds the publish lock");
			}
			sleepSyncMs(SESSION_PUBLISH_LOCK_POLL_MS);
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

	/** Claim the lockfile and return the kernel lock its holder keeps on it ({@link #releasePublishLock}). */
	#acquirePublishLock(fpath: string, lockPath: string): NativeFileLock {
		const deadline = Date.now() + SESSION_PUBLISH_LOCK_WAIT_MS;
		for (;;) {
			const claim = this.#createPublishLock(lockPath);
			if (claim) return claim;
			if (Date.now() >= deadline) {
				throw new SessionLockError(fpath, "another writer holds the publish lock");
			}
			sleepSyncMs(SESSION_PUBLISH_LOCK_POLL_MS);
		}
	}

	#createPublishLock(lockPath: string): NativeFileLock | undefined {
		const claim = this.#tryCreatePublishLock(lockPath);
		if (claim || !this.#stealStalePublishLock(lockPath)) return claim;
		return this.#tryCreatePublishLock(lockPath);
	}

	/**
	 * Claim the lock name and record its holder. Returns nothing when another
	 * holder already owns the name. A failure to record the holder removes the
	 * file it just created, so no caller meets a contentless lock it can
	 * neither attribute to a live pid nor safely steal.
	 */
	#tryCreatePublishLock(lockPath: string): NativeFileLock | undefined {
		let fd: number;
		try {
			fd = fs.openSync(lockPath, "wx", 0o600);
		} catch (err) {
			if (!hasFsCode(err, "EEXIST")) throw toError(err);
			return undefined;
		}
		let claim: NativeFileLock | undefined;
		try {
			// Before the record: one that names this process, on a file no thread has locked, was left by a stopped thread.
			claim = NativeFileLock.tryAcquire(lockPath);
			fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`);
		} catch (err) {
			claim?.release();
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
			if (claim.acquired && named && held.ino === named.ino && held.dev === named.dev) return claim;
		} catch {
			// Removed under us: hold nothing, retry.
		} finally {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close errors; the lock content is already written.
			}
		}
		claim.release();
		return undefined;
	}

	/**
	 * Remove the lock only when its holder is verifiably dead: its process, or,
	 * where it names this process, the thread that took it. Returns whether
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
			if (pid === process.pid ? this.#publishLockClaimed(lockPath) : isPidAlive(pid)) return false;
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

	/** Whether a running thread keeps the kernel lock of the lockfile's holder; one that cannot be probed counts as kept. */
	#publishLockClaimed(lockPath: string): boolean {
		try {
			return NativeFileLock.isHeld(lockPath);
		} catch {
			return true;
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

	existsSync(path: string): boolean {
		return fs.existsSync(path);
	}

	writeTextSync(fpath: string, content: string, options?: SessionStorageWriteOptions): void {
		this.#publishSync(
			fpath,
			tempPath => fs.writeFileSync(tempPath, content),
			() => parseTitleSlotFromContent(content) !== undefined,
			options,
		);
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
		const noted = noteTitleSlot(lines);
		this.#publishSync(fpath, tempPath => writeLinesToFileSync(tempPath, noted.lines), noted.titleSlot, options);
	}

	/**
	 * Stage a body via `stage` at a fresh temp path beside `fpath`, then check freshness and rename it in; `titleSlot`
	 * says, once it is staged, whether the body starts with a title slot.
	 */
	#publishSync(
		fpath: string,
		stage: (tempPath: string) => void,
		titleSlot: () => boolean,
		options: SessionStorageWriteOptions | undefined,
	): void {
		// A symlinked transcript is rewritten through its referent: the rename
		// below would otherwise replace the link and strand the transcript it
		// points at.
		const target = sessionPublishTarget(fpath);
		const dir = path.dirname(target);
		this.ensureDirSync(dir);
		const tempPath = sessionStagingPath(target);
		try {
			stage(tempPath);
		} catch (err) {
			this.#discardTemp(tempPath, target);
			throw toError(err);
		}
		// The freshness check through the final rename runs under the
		// cross-process publish lock: no cooperating writer can slip an
		// append between the size check and the rename.
		try {
			this.#withPublishLock(target, () => {
				this.#assertExpected(target, options);
				const staged = options?.onPublished ? fs.statSync(tempPath, { bigint: true }) : undefined;
				try {
					this.renameSync(tempPath, target);
				} catch (err) {
					if (!hasFsCode(err, "EPERM")) throw toError(err);
					this.#replaceSessionFileAfterEpermSync(tempPath, target, err);
				}
				this.#reportPublished(fpath, staged, titleSlot(), options);
			});
		} catch (err) {
			this.#discardTemp(tempPath, target);
			throw toError(err);
		}
	}

	async updateSessionTitle(
		fpath: string,
		update: SessionTitleUpdate,
		options?: SessionStorageWriteOptions,
	): Promise<void> {
		const slot = Buffer.from(serializeTitleSlot(update), "utf-8");
		if (!options) {
			writeTitleSlotInPlace(fpath, slot);
			return;
		}
		const target = sessionPublishTarget(fpath);
		this.#withPublishLock(target, () => {
			const actual = this.#assertExpected(target, options);
			if (!actual) throw new SessionWriteConflictError(fpath, options.expectedSize ?? null, null);
			// A file without a slot starts with its header where the slot would go.
			if (!fileStartsWithTitleSlot(target)) {
				const size = Number(actual.size);
				throw new SessionWriteConflictError(fpath, size, size, true);
			}
			writeTitleSlotInPlace(target, slot);
			options.onPublished?.(mintExpectedFile("write", fpath, Number(actual.size), fileIdentity(actual), true));
		});
	}

	statSync(path: string): SessionStorageStat {
		const stats = fs.statSync(path);
		return { size: stats.size, mtimeMs: stats.mtimeMs, mtime: stats.mtime, birthtimeMs: stats.birthtimeMs };
	}

	identifySync(path: string): SessionFileIdentity {
		const stats = fs.statSync(path, { bigint: true });
		return { size: Number(stats.size), identity: fileIdentity(stats) };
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
		await Bun.write(path, content, { createPath: true });
	}

	async writeTextAtomic(fpath: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		await this.#publishAtomic(
			fpath,
			tempPath => fs.promises.writeFile(tempPath, content),
			() => parseTitleSlotFromContent(content) !== undefined,
			options,
		);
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
		const noted = noteTitleSlot(lines);
		await this.#publishAtomic(fpath, tempPath => writeLinesToFile(tempPath, noted.lines), noted.titleSlot, options);
	}

	/** Async {@link #publishSync}: stages via `stage`, then guard-checks and publishes without yielding. */
	async #publishAtomic(
		fpath: string,
		stage: (tempPath: string) => Promise<void>,
		titleSlot: () => boolean,
		options: WriteTextAtomicOptions | undefined,
	): Promise<void> {
		// As {@link #publishSync}: a symlinked transcript is rewritten through
		// its referent, so the rename does not replace the link.
		const target = sessionPublishTarget(fpath);
		const dir = path.resolve(target, "..");
		const tempPath = sessionStagingPath(target);
		await fs.promises.mkdir(dir, { recursive: true });
		try {
			await stage(tempPath);
		} catch (err) {
			this.#discardTemp(tempPath, target);
			throw toError(err);
		}
		// Guard-check + rename MUST NOT be separated by an await. A concurrent
		// synchronous rewrite (flushSync -> #rewriteSynchronously) can otherwise
		// publish a fresh body between the check and the rename, and this stale
		// staged body would overwrite it. Sync rename closes that window.
		if (options?.commitGuard && !options.commitGuard()) {
			this.#discardTemp(tempPath, target);
			return;
		}
		try {
			// The publish lock spans the freshness check through the rename (and
			// its EPERM fallback): a cooperating appender or rewrite cannot
			// interleave, and appenders re-open a replaced path before writing.
			this.#withPublishLock(target, () => {
				this.#assertExpected(target, options);
				const staged = options?.onPublished ? fs.statSync(tempPath, { bigint: true }) : undefined;
				try {
					this.renameSync(tempPath, target);
				} catch (err) {
					if (!hasFsCode(err, "EPERM")) throw toError(err);
					if (!this.#replaceSessionFileAfterEpermSync(tempPath, target, err, options?.commitGuard)) return;
				}
				this.#reportPublished(fpath, staged, titleSlot(), options);
			});
		} catch (err) {
			this.#discardTemp(tempPath, target);
			throw toError(err);
		}
	}

	/**
	 * Sync rename hook. Split from `rename` so `writeTextAtomic` can perform its
	 * guard-then-publish step without a yield, and so tests can inject
	 * Windows-style EPERM at the sync layer used by the atomic path.
	 */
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

	/** Publish `tempPath` at `targetPath` past a refused rename; `false` when `commitGuard` abandoned it. */
	#replaceSessionFileAfterEpermSync(
		tempPath: string,
		targetPath: string,
		renameError: unknown,
		commitGuard?: () => boolean,
	): boolean {
		const dir = path.resolve(targetPath, "..");
		const backupPath = path.join(dir, `${path.basename(targetPath)}.${Snowflake.next()}.bak`);
		try {
			this.renameSync(targetPath, backupPath);
		} catch (moveAsideError) {
			if (isEnoent(moveAsideError)) {
				if (commitGuard && !commitGuard()) {
					this.#discardTemp(tempPath, targetPath);
					return false;
				}
				this.renameSync(tempPath, targetPath);
				return true;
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
			return false;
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
		return true;
	}

	async rename(from: string, to: string, options?: SessionStorageMoveOptions): Promise<void> {
		if (!options) {
			try {
				await fs.promises.rename(from, to);
			} catch (err) {
				throw toError(err);
			}
			return;
		}
		const move = (): void => {
			const expected = options.expected();
			const source = expectedSource(from, expected);
			this.renameSync(from, to);
			options.onMoved(mintExpectedFile("write", to, Number(source.size), fileIdentity(source), expected.titleSlot));
		};
		try {
			this.#withMoveLocks(from, to, move);
		} catch (err) {
			throw toError(err);
		}
	}

	/**
	 * Move the session file `from` to `to` on another filesystem, where a rename fails with `EXDEV`, by copying it
	 * ({@link moveFileAcrossDevices}). Only the file `options.expected` names when a copy starts is copied: another one
	 * at the source is refused with {@link SessionWriteConflictError} (`replaced`). A source that changed during each of
	 * `maxCopies` copies is refused with {@link SessionMoveUnstableError}, and a file already at `to` with `EEXIST`.
	 * Each refusal moves nothing. The last step runs under the publish locks of both paths ({@link #withMoveLocks}),
	 * and the copy is reported as stats of its private staging name took it, before its link at `to`: a file renamed
	 * over `to` after that link is another file to the caller.
	 */
	async moveAcrossDevices(from: string, to: string, options: SessionStorageMoveOptions & { maxCopies: number }) {
		await moveFileAcrossDevices(from, to, {
			checkSource: (source, attempt) => {
				if (attempt > options.maxCopies) throw new SessionMoveUnstableError(from, options.maxCopies);
				const { identity } = options.expected();
				if (identity !== "" && fileIdentity(source) === identity) return;
				const size = Number(source.size);
				throw new SessionWriteConflictError(from, size, size, true);
			},
			lock: step => {
				// The link would refuse a file at `to`; refused first, the move takes no lock and leaves no gate sidecar
				// beside a file it never touched.
				if (fs.lstatSync(to, { throwIfNoEntry: false })) throw eexist(to);
				this.#withMoveLocks(from, to, step);
			},
			moved: staged =>
				options.onMoved(
					mintExpectedFile("write", to, Number(staged.size), fileIdentity(staged), options.expected().titleSlot),
				),
		});
	}

	/**
	 * Run `step`, a move of the file at `from` to `to` (a rename, or a copy's link at `to` and the removal of `from`
	 * or the link's undoing), under the publish locks of both paths ({@link #withVacatingPublishLock}), taken in the
	 * order of their publish targets: two moves between the same paths take them alike, and a writer takes only one,
	 * so no two of them wait on each other. Paths that resolve to one file take its lock once.
	 */
	#withMoveLocks(from: string, to: string, step: () => void): void {
		const source = sessionPublishTarget(from);
		const destination = sessionPublishTarget(to);
		if (source === destination) return this.#withVacatingPublishLock(source, step);
		const [first, second] = source < destination ? [source, destination] : [destination, source];
		this.#withVacatingPublishLock(first, () => this.#withVacatingPublishLock(second, step));
	}

	/**
	 * {@link #withPublishLock} for a `step` that can leave no file at `fpath`: a move away from it, a move to it that is
	 * undone or refused, a delete. The gate sidecar is removed while the gate is still held when the path holds no
	 * file once the step ran, or threw, and when the step threw and this call made the sidecar: the step leaves no
	 * sidecar of a file that is not there, nor beside a file it was refused and never changed. Only a writer of a path
	 * that holds no file, or one that began waiting on the sidecar this call made, can be waiting on it, and the
	 * lockfile layer still keeps that writer apart from one that makes the sidecar again.
	 */
	#withVacatingPublishLock(fpath: string, step: () => void): void {
		const gatePath = this.#osGatePath(this.#publishLockPath(fpath));
		const madeHere = !fs.existsSync(gatePath);
		this.#withPublishLock(fpath, () => {
			let stepped = false;
			try {
				step();
				stepped = true;
			} finally {
				if (!fs.existsSync(fpath) || (madeHere && !stepped)) {
					try {
						fs.unlinkSync(gatePath);
					} catch {
						// A platform that keeps the name of an open file (Windows) keeps the sidecar, which stays inert.
					}
				}
			}
		});
	}

	unlink(path: string): Promise<void> {
		return fs.promises.unlink(path);
	}

	drain(): Promise<void> {
		// File writes complete synchronously in-body via fs.writeFileSync /
		// fs.renameSync, so there is no queued work to await.
		return Promise.resolve();
	}

	openWriter(
		fpath: string,
		options?: {
			flags?: "a" | "w";
			onError?: (err: Error) => void;
			expected?: () => ExpectedFile | undefined;
			onAppended?: (next: ExpectedFile) => void;
		},
	): SessionStorageWriter {
		const target = sessionPublishTarget(fpath);
		const lockPath = this.#publishLockPath(target);
		const gatePath = this.#osGatePath(lockPath);
		return new FileSessionStorageWriter(fpath, {
			...options,
			publishLock: (append, landed) => this.#withAppendLock(target, lockPath, gatePath, append, landed),
		});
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

	/** The session's OS lock is this process's while a claim of it holds the lease entry: one it could not take holds none. */
	sessionClaimConfirmed(sessionId: string): boolean {
		return sessionLeases.has(sessionId);
	}

	/**
	 * Conditionally delete under the same cross-process lock used by the first durable append to a draft-only session,
	 * and inside it under the session file's publish lock, which every append and rewrite takes: from the read that
	 * `shouldDelete` judges through the delete and its report, no writer changes the file.
	 */
	deleteSessionWithArtifactsIf(
		sessionPath: string,
		shouldDelete: (content: string) => boolean,
		options?: SessionStorageDeleteOptions,
	): Promise<boolean> {
		const deleted = this.withSessionFileLockSync(sessionPath, () => {
			let unlinked = false;
			this.#withVacatingPublishLock(sessionPublishTarget(sessionPath), () => {
				if (!shouldDelete(fs.readFileSync(sessionPath, "utf-8"))) return;
				fs.unlinkSync(sessionPath);
				unlinked = true;
				options?.onDeleted?.(absentExpectedFile(sessionPath));
			});
			if (!unlinked) return false;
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
	 * The session file goes under its publish lock, which the report of no file there is made under too: no writer
	 * that takes the lock lands a file at the path between the delete and its report.
	 */
	async deleteSessionWithArtifacts(sessionPath: string, options?: SessionStorageDeleteOptions): Promise<void> {
		// A path that holds nothing throws here, before taking its lock would make the session's directory.
		fs.lstatSync(sessionPath);
		this.#withVacatingPublishLock(sessionPublishTarget(sessionPath), () => {
			fs.unlinkSync(sessionPath);
			options?.onDeleted?.(absentExpectedFile(sessionPath));
		});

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

	appendSync(line: string): void {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
		try {
			// O(1) append — push onto the path's indexed in-memory entry.
			this.#storage.appendSync(this.#path, line);
		} catch (err) {
			throw this.#recordError(err);
		}
	}

	async append(line: string): Promise<void> {
		this.appendSync(line);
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

	writeTextSync(path: string, content: string, options?: SessionStorageWriteOptions): void {
		const actualSize = this.#files.get(path)?.size ?? null;
		if (options?.expectedSize !== undefined && actualSize !== options.expectedSize) {
			throw new SessionWriteConflictError(path, options.expectedSize, actualSize);
		}
		this.#files.set(path, createMemoryFileEntry(content, Date.now()));
	}

	async updateSessionTitle(path: string, update: SessionTitleUpdate): Promise<void> {
		const entry = this.#requireEntry(path);
		this.#files.set(
			path,
			createMemoryFileEntry(overlayTitleSlotContent(materializeMemoryEntry(entry), update), Date.now()),
		);
	}

	/**
	 * Internal O(1) append used by {@link MemorySessionStorageWriter}. Lazily
	 * creates the entry. External callers should go through `openWriter()`
	 * rather than touching the mirror directly.
	 */
	appendSync(path: string, chunk: string): void {
		const mtimeMs = Date.now();
		let entry = this.#files.get(path);
		if (!entry) {
			entry = createMemoryFileEntry("", mtimeMs);
			this.#files.set(path, entry);
		}
		appendMemoryChunk(entry, chunk);
		entry.mtimeMs = mtimeMs;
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
		this.writeTextSync(path, content, { expectedSize: options?.expectedSize });
		return Promise.resolve();
	}

	rename(path: string, nextPath: string): Promise<void> {
		const entry = this.#files.get(path);
		if (!entry) return Promise.reject(memoryFileNotFound(path));
		this.#files.set(nextPath, entry);
		this.#files.delete(path);
		return Promise.resolve();
	}

	unlink(path: string): Promise<void> {
		this.#files.delete(path);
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
