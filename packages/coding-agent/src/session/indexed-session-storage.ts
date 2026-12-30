import * as fs from "node:fs";
import * as path from "node:path";
import { ConcatSink, isEnoent, logger, toError } from "@oh-my-pi/pi-utils";
import { mapWithConcurrencyLimitAllSettled } from "../task/parallel";
import type { KeyedJournalNs, KeyedTreeBackend } from "./journal-ns/tree/store";
import { encodeLines, type FullBody, FullBodies } from "./session-body";
import {
	artifactsKeyPrefix,
	byteLimit,
	byteOffset,
	byteWindow,
	type SessionAncestorCondition,
	type SessionBodyFingerprint,
	SessionLeaseLostError,
	sessionLeaseId,
	sessionLeaseRoot,
	SessionWriteConflictError,
	type SessionStorage,
	type SessionStoragePresence,
	type SessionStorageScope,
	type SessionStorageStat,
	type SessionStorageWriter,
	type SessionStorageWriteOptions,
	type SessionStoreWaitsSaid,
	type SessionTitleWriteOptions,
	type WriteTextAtomicOptions,
} from "./session-storage";
import { SESSION_TITLE_SLOT_BYTES } from "./session-entries";
import { assertStoredSessionRange } from "./session-entry-ranges";
import { observeSessionRead } from "./session-reader-census";
import type { SessionSpend } from "./session-spend";
import { eexist, enoent, SessionIndexScopeError } from "./session-storage-errors";
import {
	overlayTitleSlotContent,
	overlayTitleSlotPrefix,
	parseTitleSlotFromContent,
	type SessionTitleUpdate,
	serializeTitleSlot,
	titleUpdateFromSlot,
} from "./session-title-slot";

/** A session a backend holds, as its index load lists it: its path, size in bytes and time, never its title. */
export interface SessionStorageIndexEntry {
	path: string;
	size: number;
	mtimeMs: number;
}

/**
 * Each prefix of `dirs` includes every stored path starting with it: a directory and separator or a file-name
 * stem. `paths` names individual keys. SQL reads prefixes by key range; Redis currently scans with MATCH.
 */
export interface SessionStorageBackendScope {
	readonly dirs: readonly string[];
	readonly paths: readonly string[];
}

/**
 * {@link SessionStorageBackend.loadIndexAndFindPathsById}'s answer, from one read: `rows`, a scope's rows as
 * {@link SessionStorageBackend.loadIndex} gives them, and `found`, an id's files as
 * {@link SessionStorageBackend.findPathsById} answers (`undefined` where the backend may read no id table).
 */
export interface SessionStorageScopeWithIds {
	rows: Iterable<SessionStorageIndexEntry>;
	found: SessionStorageIndexEntry[] | undefined;
}

/**
 * The key a session-store measurement run (`scripts/session-store-harness`) or `sql-session-scoped-load.test.ts`
 * puts its in-process listing counters under on `globalThis`, when it runs.
 */
const MEASUREMENT_COUNTERS = Symbol.for("omp.session-store-harness");

/** Count `n` index keys a listing visited toward a measurement run's counters; nothing without one. */
function reportKeysVisited(n: number): void {
	const counters = (globalThis as Record<symbol, { visitKeys?: (n: number) => void } | undefined>)[
		MEASUREMENT_COUNTERS
	];
	counters?.visitKeys?.(n);
}

/**
 * The title metadata a backend read returns with the bytes it read, from the
 * same snapshot of the session: `undefined` when the session records none (no
 * title update or titled full write set it). A title update with an empty
 * title is a title (a clear), not `undefined`. The storage lays it over the
 * head of the bytes as the session's title slot.
 */
export type SessionStorageReadTitle = SessionTitleUpdate | undefined;

/**
 * One item of what a read covered ({@link SessionReadCover}), in the store's own units of a session's bytes: on SQL
 * storage the session row's own content or one stored part, on Redis storage the session's first bytes or its bytes
 * from the read's first byte on. `kind` `"h"` is an item of the session's first bytes the read was asked for (the
 * head), `"r"` one of its bytes from the read's first byte on, `"v"` the revision the store gave all of its bytes
 * (Redis's generation token: a full write takes a new one, an append keeps it, so with the size it names the bytes);
 * `at` is the byte the item starts at; `digest` is the digest of its bytes in lower-case hex (the token for `"v"`): on
 * SQL storage the SHA-256 of `at` in decimal, ":" and the bytes, on Redis storage the SHA-1 of the bytes.
 */
export interface SessionCoverItem {
	readonly kind: "h" | "r" | "v";
	readonly at: number;
	readonly digest: string;
}

/**
 * What a store holds of a session for a read from one byte with its first bytes, in the store's own units
 * ({@link SessionStorage.readStoredCover}): the session's size, its title metadata and each item's digest.
 */
export interface SessionStoredCover {
	readonly size: number;
	readonly title: SessionStorageReadTitle;
	readonly items: readonly SessionCoverItem[];
}

/**
 * What one read covered, as the client that read it computed it from the bytes it read: the
 * {@link SessionStoredCover} of the snapshot it read, for a read from byte `from` with its first `head` bytes. The
 * read adds an item as it reads the bytes of one, and sets `complete` once it reached the size its first step read
 * and its own checks passed; an incomplete one names no snapshot. A store's {@link SessionStorage.readStoredCover}
 * of the same `from` and `head` equals it exactly while the store still holds those bytes and that title.
 */
export interface SessionReadCover extends SessionStoredCover {
	readonly from: number;
	head: number;
	size: number;
	title: SessionStorageReadTitle;
	readonly items: SessionCoverItem[];
	complete: boolean;
}

/** A read's {@link SessionReadCover} before its first step: from byte `from` with its first `head` bytes, no item yet. */
export function emptyReadCover(from: number, head: number): SessionReadCover {
	return { from, head, size: 0, title: undefined, items: [], complete: false };
}

/**
 * {@link SessionStorageBackend.readFull}: the stored text as it is, and the title metadata stored with it; with
 * {@link SessionStorageBackend.readsStoredRows}, also the session's stored time and its stored byte length (`size`)
 * from the same read. On a backend with {@link SessionStorageBackend.readCover}, what the read covered, from byte 0
 * with no head (`cover`).
 */
export interface SessionStorageFullRead {
	text: string;
	title: SessionStorageReadTitle;
	mtimeMs?: number;
	/** The byte length the store holds, as the read's own server counted it: never the length of the decoded text. */
	size?: number;
	cover?: SessionReadCover;
}

/** {@link SessionStorageBackend.readFrom}: stored bytes as they are, the session's stored size, and its title metadata. */
export interface SessionStorageWindowRead {
	bytes: Uint8Array;
	size: number;
	title: SessionStorageReadTitle;
}

/** A window of a session's stored bytes: from byte `start`, at most `maxBytes` of them (to the end without them). */
export interface SessionStorageStoredWindow {
	start: number;
	maxBytes: number | undefined;
}

/**
 * What {@link SessionStorageBackend.readChunks} yields first, before any
 * byte: the title metadata of the snapshot its bytes come from, with
 * {@link SessionStorageBackend.readsStoredRows} that snapshot's stored size
 * and time, and when the read was asked for a head, that snapshot's first
 * stored bytes.
 */
export interface SessionStorageChunksStart {
	readonly title: SessionStorageReadTitle;
	readonly stored?: { readonly size: number; readonly mtimeMs: number };
	/** {@link SessionStorage.readChunksWithHead}: the snapshot's first stored bytes, as many as asked for or fewer. */
	readonly head?: Uint8Array;
	/** {@link SessionStorage.readChunksWithHead} on a storage that names revisions: the name of the one read. */
	readonly revision?: string;
	/**
	 * On a backend with {@link SessionStorageBackend.readCover}, a read with no limit: what it covered, which it fills
	 * as it yields its bytes and completes when it ends ({@link SessionReadCover}).
	 */
	readonly cover?: SessionReadCover;
}

/** An item of {@link SessionStorageBackend.readChunks}: its start record, then stored bytes. */
export type SessionStorageChunk = SessionStorageChunksStart | Uint8Array;

/**
 * A store of session files under {@link IndexedSessionStorage}. Every read
 * returns the bytes as they are stored, with the title metadata the store
 * holds for the session from the same snapshot as those bytes: the storage
 * lays the title over the head it returns, so a reader never gets one
 * version's title with another's bytes, and keeps no title of its own.
 */
export interface SessionStorageBackend {
	init(): Promise<void>;
	/**
	 * Every session the store holds, with its size and time; no title. With
	 * `scope`, only the sessions it names: each directory prefix of `dirs` (a
	 * directory followed by a path separator) and every path under it, at any
	 * depth, and each path of `paths` the store holds. A backend reads a scope
	 * only when it sets {@link scopeReads}.
	 */
	loadIndex(scope?: SessionStorageBackendScope): Promise<Iterable<SessionStorageIndexEntry>>;
	/**
	 * How {@link loadIndex} reads a scope: `"range"` accepts bounded prefixes (SQL key ranges, or Redis cursor
	 * scans with MATCH); `"scan"` reads each path by key but a directory only by reading past every row
	 * (PostgreSQL where the
	 * session table has no index on `path COLLATE "C"`), so the storage loads
	 * every session at its first directory load instead. Unset: the backend
	 * reads no scope (an SDK's own store written before scopes), and the
	 * storage loads every session when it opens and at each refresh, and
	 * answers every synchronous call from that, as it always has.
	 */
	readonly scopeReads?: "range" | "scan";
	/**
	 * Set when {@link readFull} gives the session's stored size and time with its bytes, and the start record of
	 * {@link readChunks} its stored size and time, each from the read that gives the bytes: the row a scoped
	 * {@link loadIndex} of the path would give. The storage then reads a path afresh with its bytes
	 * ({@link IndexedSessionStorage.readTextRefreshing}, {@link IndexedSessionStorage.readChunksRefreshing}).
	 * Only a backend with {@link readChunks} and {@link scopeReads} `"range"` sets it.
	 */
	readonly readsStoredRows?: boolean;
	/**
	 * Whether a claim of this store still holds `path` (SQL storage's leased paths): the storage keeps its view of
	 * a path a claim holds when the last session that held the path lets it go
	 * ({@link IndexedSessionStorage.releasePath}). A backend without claims omits it.
	 */
	claimsPath?(path: string): boolean;
	/** The stored text and its title metadata, from one read; `null` when `path` holds no session. */
	readFull(path: string): Promise<SessionStorageFullRead | null>;
	/**
	 * Optional capped form used only by the refreshing loader: return the full read below `maxBytes`, or
	 * only the newly observed size and time at or above it, never returning a large body to the process.
	 * Absence and read errors follow `readFull`. Existing backends need not implement it.
	 */
	readFullCapped?(
		path: string,
		maxBytes: number,
	): Promise<SessionStorageFullRead | { size: number; mtimeMs: number } | null>;
	/**
	 * At most the first `prefixBytes` and the last `suffixBytes` of the
	 * stored bytes, as text, and the title metadata, from one read. Each count
	 * is one {@link normalizeByteLimit} gave: a whole number, 0 for no window.
	 * With `keepBom`, decoding the head keeps a leading U+FEFF as stored text,
	 * so a header check does not accept a header the id rows reject.
	 */
	readSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
		keepBom?: boolean,
	): Promise<[prefix: string, suffix: string, title: SessionStorageReadTitle]>;
	/**
	 * {@link readSlices}' head window, `prefixBytes` of the stored bytes as text, of each of `paths`, with
	 * its title metadata; SQL reads up to 100 paths per statement. A path that holds no session is left out.
	 * Optional: without it the storage reads each head with {@link readSlices}.
	 */
	readHeads?(
		paths: readonly string[],
		prefixBytes: number,
	): Promise<Map<string, { head: string; title: SessionStorageReadTitle }>>;
	/**
	 * {@link readHeads} with a leading U+FEFF kept, as {@link readSlices} with
	 * `keepBom` reads the stored head. Optional and separate from the display
	 * decoding of {@link readHeads}: without it stored heads use per-file
	 * {@link readSlices} with `keepBom`, even when {@link readHeads} exists.
	 */
	readStoredHeads?(
		paths: readonly string[],
		prefixBytes: number,
	): Promise<Map<string, { head: string; title: SessionStorageReadTitle }>>;
	/**
	 * A window of the stored bytes, the session's stored size in bytes, and
	 * its title metadata, all from one read of the backing store; `null` when
	 * `path` holds no session. The title the read finds picks the window:
	 * without one, the bytes from byte `offset`, at most `maxBytes` of them
	 * (to the end without them), each a whole number {@link byteOffset} and
	 * {@link byteLimit} gave from the caller's, placed by the store's own byte
	 * positions (a negative offset lands where they put it); with one, the
	 * window `titled` names, in whole numbers {@link byteWindow} gave, which the
	 * title slot's window needs. Optional: without it the storage reads the
	 * whole session and cuts it.
	 */
	readFrom?(
		path: string,
		offset: number,
		maxBytes: number | undefined,
		titled: SessionStorageStoredWindow,
	): Promise<SessionStorageWindowRead | null>;
	/** Exact stored UTF-8 line ranges: the backing store fetches no byte outside `[start, start + bytes)`. */
	readRange?(path: string, start: number, bytes: number): Promise<Uint8Array | null>;
	/**
	 * A {@link SessionStorageChunksStart} with the session's title metadata,
	 * then the stored bytes from byte `fromByte` to the end, as chunks in
	 * order, all from the snapshot the start record describes (or the read
	 * fails as a conflict): what {@link readFull} returns from that offset,
	 * without holding it whole. With `maxBytes` (a whole number
	 * {@link byteLimit} gave), at most that many of them, and the store
	 * fetches no stored byte past them, except Redis, which may fetch up to 3
	 * so that the last character its window decodes stays whole, and yields
	 * none of them. A backend that ignores `maxBytes` (one written before it)
	 * may fetch and yield bytes past it: the storage's stored view yields none
	 * of them and closes the read at the first chunk that crosses the limit,
	 * though the backend may have fetched more by then. Iterating rejects
	 * with ENOENT when `path` holds no session. With `headBytes`, the start
	 * record also holds the session's first `headBytes` stored bytes, or
	 * fewer when it is shorter (`head`), from the snapshot the record
	 * describes, so every check the read makes of its later bytes holds them
	 * to that snapshot ({@link SessionStorage.readChunksWithHead}); a backend
	 * that gives none leaves its caller to read the session whole. Optional:
	 * without it the storage has no readChunks, and its callers read the whole
	 * text.
	 */
	readChunks?(
		path: string,
		fromByte: number,
		maxBytes?: number,
		headBytes?: number,
	): AsyncIterable<SessionStorageChunk>;
	/**
	 * What the store holds now of the session at `path`, for a read from `fromByte` with its first `headBytes` bytes,
	 * in one statement (SQL) or one script (Redis): the session's size, its stored time, its title metadata and the
	 * digest of each item a {@link readChunks} from there with no limit would cover ({@link SessionStoredCover}),
	 * which the server computes over the stored bytes (PostgreSQL `sha256()`, MySQL and MariaDB `SHA2()`, Redis
	 * `redis.sha1hex`; SQLite reads them on its own machine and the client digests them), so none of the session's
	 * bytes cross a wire. `null` when `path` holds no session. A backend with it gives each read with no limit, and
	 * each {@link readFull}, the {@link SessionReadCover} of what it read, which equals this exactly while the store
	 * holds the bytes and the title that read read. With `byRevision` ({@link SessionStorage.readStoredCover}), a
	 * store that names its bytes by a revision gives that revision alone (a `"v"` item) while it holds one.
	 */
	readCover?(
		path: string,
		fromByte: number,
		headBytes: number,
		byRevision?: boolean,
	): Promise<(SessionStoredCover & { readonly mtimeMs: number }) | null>;
	/** Whether {@link writeFull} checks the destination and ancestor bodies inside its write fence. */
	readonly comparesSessionBody?: boolean;
	/**
	 * Replace content, atomically rejecting when the shared backend's current
	 * UTF-8 byte length differs from `expectedSize`. With `spend`, the writer's
	 * spend summary over that content (`spend.size` its byte length), kept
	 * beside the bytes in the same transaction or script, bound to this write
	 * (see {@link readSpend}); without one, no summary the path held reads as
	 * valid after the write. With a numeric `expectedSize`, a backend that
	 * checks `sessionId` (SQL storage that claims sessions) also rejects when
	 * the stored bytes start with a header naming another session: the caller
	 * writes its own session, not whatever took the path. A caller that
	 * replaces a path with another session's content passes none.
	 */
	writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
		spend?: SessionSpend,
		expectedBody?: SessionBodyFingerprint,
		expectedAncestors?: readonly SessionAncestorCondition[],
		sessionId?: string,
	): Promise<void>;
	/**
	 * {@link writeFull} of the UTF-8 bytes `chunks` yields, `byteLength` in all,
	 * without holding them whole; the same size check, and the content replaced
	 * all at once. Read the stream until it reports done before committing,
	 * also once `byteLength` bytes have come: the storage checks a guarded
	 * rewrite's commit guard again at that end, and fails the stream when the
	 * guard no longer passes. A stream that fails or yields a different byte
	 * count replaces nothing. Optional: without it the storage passes one
	 * string to {@link writeFull} and keeps no spool for a rewrite. `spend` as
	 * {@link writeFull} takes it.
	 */
	writeFullStream?(
		path: string,
		chunks: AsyncIterable<Uint8Array>,
		byteLength: number,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
		spend?: SessionSpend,
		sessionId?: string,
	): Promise<void>;
	/**
	 * Append `line`. `expectedSize` is the size this store's index held for
	 * `path` before the append, which a backend that guards appends (SQL
	 * storage that claims sessions) checks the shared backend's size against,
	 * rejecting with `SessionWriteConflictError` when another writer changed
	 * the file since; others ignore it. With `spend` (`spend.size` the byte
	 * length the writer expects after the line), the writer's spend summary,
	 * kept in the same transaction or script as the line (see {@link readSpend}).
	 */
	append(path: string, line: string, mtimeMs: number, expectedSize?: number, spend?: SessionSpend): Promise<void>;
	/**
	 * Append `lines`, in order, as one write that stores all of them or none.
	 * `expectedSize` is the size this store's index held for `path` before the
	 * first line, checked once as {@link append} checks it; `mtimeMs` is the
	 * last line's, and `spend` the summary that goes with the last line, kept
	 * as {@link append} keeps it. Throw {@link SessionAppendBatchRolledBackError} only when
	 * the write is known to have stored none of them (its transaction rolled
	 * back before COMMIT): the storage then appends them again, one
	 * {@link append} each, each line taking its own outcome and its own summary. Any other error
	 * fails every line, and none is appended again. Optional: without it the
	 * storage appends a path's queued lines one {@link append} each.
	 */
	appendBatch?(
		path: string,
		lines: readonly string[],
		mtimeMs: number,
		expectedSize?: number,
		spend?: SessionSpend,
	): Promise<void>;
	/**
	 * Set the session's title metadata and time; its stored bytes and size stay as they are. Rejects with
	 * `ENOENT`, writing nothing, when the store holds no session at `path`. A spend summary valid before stays valid.
	 * `expectedSize`, set, is the size of the session the title was decided from, which a backend that guards appends
	 * (SQL storage that claims sessions) checks the stored size against in the update's own transaction, with
	 * `sessionId` the session's header names, rejecting with `SessionWriteConflictError` and writing nothing when
	 * another writer changed the session since or put another session at the path; others ignore both.
	 */
	updateSessionTitle(
		path: string,
		title: SessionTitleUpdate,
		mtimeMs: number,
		expectedSize?: number,
		sessionId?: string,
	): Promise<void>;
	truncate(path: string, mtimeMs: number): Promise<void>;
	/**
	 * The spend summaries of `paths` ({@link SessionStorage.readSpend}): for each path the store holds, the cost of
	 * the summary kept with its last write when that summary is bound to the stored state now (the length and the
	 * write identity the backend binds), else `undefined`. One statement or script for all of `paths`; no stored
	 * transcript byte read. Optional: without it every spend is unknown.
	 */
	readSpend?(paths: readonly string[]): Promise<Map<string, number | undefined>>;
	/**
	 * Remove `paths`. With `dir` (a key prefix ending in `/`), SQL backends
	 * and Redis with a done path index also remove rows found under it when
	 * the removal takes its locks. Redis without a done index removes only
	 * `paths`. A later row is kept whole, with its parts, id row and references.
	 * Spend summaries of what is removed go with it.
	 */
	remove(paths: string[], dir?: string): Promise<void>;
	/**
	 * Move `src` to `dst`, replacing `dst`. With `noReplace` a `dst` the shared
	 * store holds, including one another client commits while the move runs,
	 * makes it reject with `EEXIST` naming `dst` and change neither path. A spend
	 * summary valid for `src` before the move is valid for `dst` after it; a
	 * replaced `dst`'s goes.
	 */
	move(src: string, dst: string, mtimeMs: number, noReplace?: boolean): Promise<void>;
	/**
	 * The stored files whose id row names `id` (in lower case), each with its
	 * size and time: see {@link SessionStorage.findPathsById}. `undefined` when
	 * the backend keeps no id table. Optional: a backend without it keeps none.
	 */
	findPathsById?(id: string): Promise<SessionStorageIndexEntry[] | undefined>;
	/**
	 * The stored files whose id row's id starts with `prefix`: see
	 * {@link SessionStorage.findPathsByIdPrefix}, whose rule for `prefix` the
	 * backend applies. Optional, as {@link findPathsById} is.
	 */
	findPathsByIdPrefix?(prefix: string): Promise<SessionStorageIndexEntry[] | undefined>;
	/** The journal-ns tree ledger over this store (build plan Tasks 11-12); absent where the backend has none. */
	journalNs?(): KeyedTreeBackend;
	/**
	 * {@link loadIndex} of `scope` and {@link findPathsById} of `id`, both from one read of the store, in which the
	 * backend decides afresh, at every call, whether its id table may be read (Redis: the path index's mark, read in
	 * the script that reads the rows). Optional: without it the storage makes the two reads. Only a backend with
	 * {@link scopeReads} `"range"` implements it.
	 * When `found` is undefined, `rows` also includes every path under `fallbackDirs`, each a directory key prefix.
	 */
	loadIndexAndFindPathsById?(
		scope: SessionStorageBackendScope,
		id: string,
		fallbackDirs: readonly string[],
	): Promise<SessionStorageScopeWithIds>;
}

/**
 * {@link SessionStorageBackend.appendBatch} stored none of its lines: its
 * transaction rolled back before COMMIT (a statement failed, such as the size
 * check, whose error is `cause`). The storage appends the lines again one at
 * a time, so each takes the outcome it would have had alone. Never leaves the
 * storage.
 */
export class SessionAppendBatchRolledBackError extends Error {
	readonly path: string;

	constructor(path: string, cause: unknown) {
		super(`Session append batch to ${path} rolled back before its commit: ${toError(cause).message}`, { cause });
		this.name = "SessionAppendBatchRolledBackError";
		this.path = path;
	}
}

/**
 * What the index keeps of a path: its size and time, for the synchronous
 * answers (`existsSync`, `statSync`, the listings). No title: every read
 * takes the title from the backend read it makes, with the bytes.
 */
interface IndexEntry {
	readonly size: number;
	readonly mtimeMs: number;
	/**
	 * Set on an entry restored after a failed removal: the backend may have
	 * deleted part of the path (Redis deletes the file key before the
	 * metadata), so only a later full write confirms it again.
	 */
	unconfirmed?: true;
}

interface EnqueueOptions {
	trackDrain: boolean;
	/**
	 * Chain on the uncaught per-path pending op so an op queued behind a
	 * failed one fail-fasts instead of running. Positional publishes with no
	 * backend CAS token (backend.append) opt in, and so does a title update
	 * checked against the size the ops before it leave: a failed one would
	 * leave another size. Absolute publishes carry their own backend
	 * validation and run to converge (e.g. a superseding title update over a
	 * failed one).
	 */
	abortOnPredecessorFailure?: boolean;
	/**
	 * With {@link abortOnPredecessorFailure}: run when a predecessor's failure
	 * skips the task, just before the operation rejects with that failure.
	 */
	onAbort?: (error: unknown) => void;
	/**
	 * The operation's caller takes a lease fence's refusal of it ({@link SessionLeaseLostError}): a writer, which
	 * keeps the error, raises it again at its next append, flush and close, and calls its `onError`. A refusal of
	 * an operation no caller takes stays for the drains (see {@link IndexedSessionStorage.confirmWrites}).
	 */
	refusalOwned?: true;
}

/** An asynchronous write's places in its paths' write order ({@link IndexedSessionStorage}'s `#reserveAsyncWrite`). */
interface AsyncWriteReservation {
	/** Resolves once the write's turn comes; rejects when a backend operation it waits for failed. */
	readonly turn: Promise<void>;
	/** Called once the write has settled or given up: the writes behind it may go once those ahead of it have. */
	readonly release: () => void;
}

/** Optimistic index entry a queued append installed, kept for failure rollback. */
interface IndexAppend {
	mtimeMs: number;
	previous: IndexEntry | undefined;
	/** Set when the queued op removes the path (unlink, delete, rename source). */
	removal?: true;
}

/**
 * A line queued on a path's append batch: its optimistic index frame, the
 * error of the writer that queued it, and its own outcome, which settles its
 * frame and its bytes of its store's queued appends ({@link AppendAdmission}).
 */
interface QueuedLine {
	/**
	 * The line. A batch appended one line at a time empties it as its own
	 * write lands ({@link IndexedSessionStorage}'s `#appendLines`).
	 */
	line: string;
	/** The line's UTF-8 byte length. */
	readonly bytes: number;
	readonly frame: IndexAppend;
	readonly getError: (() => Error | undefined) | undefined;
	readonly settled: PromiseWithResolvers<void>;
	/** The writer's spend summary that goes with the line ({@link SessionStorageBackend.append}). */
	readonly spend: SessionSpend | undefined;
}

/**
 * Whether a batch's `lines` can go to the backend in one write with the
 * outcome each would have alone: no line's writer has failed, and each
 * line's size check expects the size the line before it leaves, as lines
 * queued one after another do. A failed frame ahead of them can rebase one
 * line's expected size; then each line goes alone.
 */
function appendsChain(lines: readonly QueuedLine[]): boolean {
	let size: number | undefined;
	for (const queued of lines) {
		if (queued.getError?.()) return false;
		const expected = queued.frame.previous?.size ?? 0;
		if (size !== undefined && expected !== size) return false;
		size = expected + queued.bytes;
	}
	return true;
}

const RESOLVED = Promise.resolve();

/**
 * UTF-8 bytes of appended lines that one {@link IndexedSessionStorage} holds
 * queued and unsettled, on all of its paths together, past which its
 * {@link IndexedSessionStorage.waitForAppendAdmission} waits. Not a hard
 * bound: a writer queues its line whatever the queue holds, so the queue
 * passes it by what they add while turns wait.
 */
const APPEND_ADMISSION_BYTES = 64 * 1024 * 1024;

/**
 * How long an admission waits before it logs a warning, once: queued lines
 * that take this long to settle (a backend whose connection hangs) hold every
 * turn on the store before each model request and each tool result.
 */
const APPEND_ADMISSION_WARN_MS = 10_000;

/**
 * One store's queued appends: the UTF-8 bytes of the lines every path of the
 * store queued, each counted from when it queues until its backend write
 * settles, either way; and the admissions waiting for them to fall to
 * {@link APPEND_ADMISSION_BYTES}.
 */
class AppendAdmission {
	#queuedBytes = 0;
	readonly #waiters = new Set<() => void>();

	/** Whether the queued bytes are at or under {@link APPEND_ADMISSION_BYTES}. */
	get admits(): boolean {
		return this.#queuedBytes <= APPEND_ADMISSION_BYTES;
	}

	queue(bytes: number): void {
		this.#queuedBytes += bytes;
	}

	settle(bytes: number): void {
		this.#queuedBytes -= bytes;
		if (!this.admits) return;
		for (const admit of this.#waiters) admit();
		this.#waiters.clear();
	}

	/**
	 * `undefined` at once, with nothing to await, while the queued bytes are at
	 * or under {@link APPEND_ADMISSION_BYTES} or `signal` has fired; else a
	 * promise that resolves once either holds.
	 */
	wait(signal: AbortSignal | undefined): Promise<void> | undefined {
		if (this.admits || signal?.aborted) return undefined;
		return this.#waitFor(signal);
	}

	async #waitFor(signal: AbortSignal | undefined): Promise<void> {
		const queuedBytes = this.#queuedBytes;
		const started = performance.now();
		const { promise, resolve } = Promise.withResolvers<void>();
		const admit = (): void => resolve();
		this.#waiters.add(admit);
		signal?.addEventListener("abort", admit, { once: true });
		const slow = setTimeout(() => {
			logger.warn("Session append admission still waiting", {
				queuedBytes: this.#queuedBytes,
				admissionBytes: APPEND_ADMISSION_BYTES,
				waitMs: Math.round(performance.now() - started),
			});
		}, APPEND_ADMISSION_WARN_MS);
		// The warning alone keeps no process alive.
		slow.unref();
		try {
			await promise;
		} finally {
			clearTimeout(slow);
			this.#waiters.delete(admit);
			signal?.removeEventListener("abort", admit);
		}
		logger.debug("Session append admission waited", { queuedBytes, waitMs: Math.round(performance.now() - started) });
	}
}

function matchesGlobSegment(name: string, pattern: string): boolean {
	if (pattern === "*") return true;
	if (pattern.startsWith("*.")) return name.endsWith(pattern.slice(1));
	return name === pattern;
}

/** Whether `name` can be one path segment: a key whose base name holds a separator lists in no directory. */
function isSegment(name: string): boolean {
	return name.length > 0 && !name.includes("/") && !name.includes("\\");
}

/**
 * The key prefix a load of the directory `dir` reads besides its resolved range: `dir` as spelled and a separator,
 * when that is another range (a relative directory, or one with `.` or `..` segments). A session whose key spells its
 * artifacts directory so writes its children there (`artifactKey`), and the resolved range does not hold them,
 * so a listing of the directory would miss them. An empty spelling (the cwd) has none: it would read every absolute key.
 */
function spelledDirPrefix(dir: string): string | undefined {
	if (dir === "") return undefined;
	const prefix = artifactsKeyPrefix(dir);
	return prefix === artifactsKeyPrefix(path.resolve(dir)) ? undefined : prefix;
}

/**
 * Whether a key belongs to one of `files`'s sessions: the session file itself, a key under its artifacts
 * directory (its subagents' transcripts among them), or any key of the same session's lease, which takes every
 * file of the session's tree however it is spelled. A file named otherwise than by a session id (`current.jsonl`,
 * say) has no lease of its own, so its tree is found by its key prefix alone.
 */
function keysOfSessions(files: readonly string[]): (key: string) => boolean {
	const own = new Set(files);
	const leases = new Set<string>();
	const prefixes: string[] = [];
	for (const file of own) {
		if (!file.endsWith(".jsonl")) continue;
		const stem = file.slice(0, -".jsonl".length);
		prefixes.push(artifactsKeyPrefix(stem));
		const root = sessionLeaseRoot(file);
		if (root?.stem === path.resolve(stem)) leases.add(root.id);
	}
	return key => {
		if (own.has(key) || prefixes.some(prefix => key.startsWith(prefix))) return true;
		const lease = sessionLeaseId(key);
		return lease !== undefined && leases.has(lease);
	};
}

/** `work`'s outcome, or `"timeout"` once `ms` passed without one. The timer never keeps the process alive. */
function withinLeft(work: Promise<"done">, ms: number): Promise<"done" | "timeout"> {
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

/** How often {@link IndexedSessionStorage.drainSessions} looks at its caller's `giveUp` while a write waits. */
const DRAIN_GIVE_UP_POLL_MS = 100;

/**
 * How long a wait on the session store runs before it says it is waiting, and how often it says so again while
 * it still waits. ONE value, the store's, read by its own sayer ({@link IndexedSessionStorage._sayWhileWaiting})
 * and by the manager's phase waits alike: while each kept a copy, a row set the manager's to 50 ms and then
 * waited ten seconds for a line the store was still holding for five.
 */
export const SESSION_WAIT_SAYS_AFTER_MS = 3_000;

/** What {@link setSessionWaitSaysAfterMs} set, for a test. */
let waitSaysAfterMs: number | undefined;

/**
 * Set how long a wait runs before it says what it waits for; `undefined` gives the default back. In process,
 * which is the only way under `bun test`: the preload strips every `OMP_*` variable that is not `OMP_TEST_*`
 * (`scripts/test-env.ts`), so a value named in the shell reaches no store in this process.
 * `OMP_SESSION_WAIT_SAYS_MS` wins over it.
 */
export function setSessionWaitSaysAfterMs(ms: number | undefined): void {
	waitSaysAfterMs = ms !== undefined && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/** What the environment or a test set, or `undefined` when neither did. */
export function sessionWaitSaysOverrideMs(): number | undefined {
	const set = Number(process.env.OMP_SESSION_WAIT_SAYS_MS);
	if (Number.isFinite(set) && set > 0) return set;
	return waitSaysAfterMs;
}

/** How long a wait on this store runs before the store says it ({@link SESSION_WAIT_SAYS_AFTER_MS}). */
export function sessionWaitSaysAfterMs(): number {
	return sessionWaitSaysOverrideMs() ?? SESSION_WAIT_SAYS_AFTER_MS;
}

/** A `..` segment: a key with one can resolve outside the directory its spelling starts with. */
const PARENT_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

/**
 * The index's entries by path, grouped by directory, so a listing visits only
 * the entries of the directory it lists. A key's directory is
 * `path.resolve(path.dirname(key))`, as the listings resolve the directory
 * they are given: keys keep the spelling their writer gave, and on Windows
 * `/sessions/x` and the `path.join`-built `\sessions\x\…` keys list as one
 * directory. A key-indexed store holds no directory entries, so a directory
 * exists while a key lives below it: each directory counts the keys under
 * each of its child directories, at any depth. The keys with a `..` segment
 * are kept apart too ({@link climbingKeys}), so a prefix that spells one
 * (`./n/../m/x.jsonl` starts with `./n/`) finds it though it lists elsewhere.
 */
class PathIndex {
	readonly #entries = new Map<string, IndexEntry>();
	/** The keys directly inside each directory. */
	readonly #files = new Map<string, Set<string>>();
	/** For each directory, the keys under each child directory that holds one, at any depth. */
	readonly #subdirs = new Map<string, Map<string, number>>();
	/** Raw range traversal also includes keys that directory listings cannot name. */
	readonly #rangeFiles = new Map<string, Set<string>>();
	readonly #rangeSubdirs = new Map<string, Map<string, number>>();
	/** The keys with a `..` segment. */
	readonly #climbing = new Set<string>();

	has(key: string): boolean {
		return this.#entries.has(key);
	}

	get(key: string): IndexEntry | undefined {
		return this.#entries.get(key);
	}

	set(key: string, entry: IndexEntry): void {
		if (!this.#entries.has(key)) {
			this.#link(key, 1);
			if (PARENT_SEGMENT.test(key)) this.#climbing.add(key);
		}
		this.#entries.set(key, entry);
	}

	delete(key: string): void {
		if (this.#entries.delete(key)) {
			this.#link(key, -1);
			this.#climbing.delete(key);
		}
	}

	keys(): IterableIterator<string> {
		return this.#entries.keys();
	}

	/** The keys with a `..` segment, which may list outside the directory their spelling starts with. */
	climbingKeys(): ReadonlySet<string> {
		return this.#climbing;
	}

	/** The keys directly inside `dir`, a resolved directory. */
	filesIn(dir: string): ReadonlySet<string> | undefined {
		return this.#files.get(dir);
	}

	/** The names of the child directories of `dir`, a resolved directory, that hold a key at any depth. */
	dirsIn(dir: string): ReadonlyMap<string, number> | undefined {
		return this.#subdirs.get(dir);
	}

	/** Every key resolving under `dir`, including keys excluded from public directory listings. */
	keysUnder(dir: string): string[] {
		const out: string[] = [];
		const pending = [dir];
		for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
			const files = this.#files.get(next);
			if (files) for (const file of files) out.push(file);
			const rangeFiles = this.#rangeFiles.get(next);
			if (rangeFiles) for (const file of rangeFiles) out.push(file);
			const children = this.#subdirs.get(next);
			if (children) for (const name of children.keys()) pending.push(path.join(next, name));
			const rangeChildren = this.#rangeSubdirs.get(next);
			if (rangeChildren) {
				for (const name of rangeChildren.keys()) if (!children?.has(name)) pending.push(path.join(next, name));
			}
		}
		return out;
	}

	/** Add (`delta` 1) or drop (-1) `key` in its directory's files and in its ancestors' child counts. */
	#link(key: string, delta: 1 | -1): void {
		const dir = path.resolve(path.dirname(key));
		const filesByDir = isSegment(path.basename(key)) ? this.#files : this.#rangeFiles;
		const files = filesByDir.get(dir);
		if (delta === 1) {
			if (files) files.add(key);
			else filesByDir.set(dir, new Set([key]));
		} else if (files) {
			files.delete(key);
			if (files.size === 0) filesByDir.delete(dir);
		}
		let listable = true;
		for (let child = dir; ;) {
			const parent = path.dirname(child);
			const name = path.basename(child);
			if (parent === child) return;
			listable &&= isSegment(name);
			const subdirs = listable ? this.#subdirs : this.#rangeSubdirs;
			const counts = subdirs.get(parent);
			const count = (counts?.get(name) ?? 0) + delta;
			if (count > 0) {
				if (counts) counts.set(name, count);
				else subdirs.set(parent, new Map([[name, count]]));
			} else if (counts) {
				counts.delete(name);
				if (counts.size === 0) subdirs.delete(parent);
			}
			child = parent;
		}
	}
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf-8");
}

function normalizeByteLimit(maxBytes: number): number {
	if (!(maxBytes > 0)) return 0;
	return Math.trunc(maxBytes);
}

/** A read from an offset: a U+FEFF there is the text's own character, not a byte order mark. */
const utf8DecoderKeepingBom = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * The bytes `[start, end)` of the text {@link IndexedSessionStorage.readText}
 * gives a session titled `title`, from its stored bytes from byte `storedFrom`
 * (`stored`): below {@link SESSION_TITLE_SLOT_BYTES} the title slot's (which
 * stands for the stored head, and for the whole of a shorter body), past it
 * the stored ones.
 */
function titledWindow(
	stored: Uint8Array,
	storedFrom: number,
	start: number,
	end: number,
	title: SessionTitleUpdate,
): Uint8Array {
	if (start >= end) return stored.subarray(0, 0);
	const slot = Buffer.from(serializeTitleSlot(title), "utf-8");
	if (start >= slot.length) return stored.subarray(start - storedFrom, end - storedFrom);
	if (end <= slot.length) return slot.subarray(start, end);
	return Buffer.concat([slot.subarray(start), stored.subarray(slot.length - storedFrom, end - storedFrom)]);
}

function uniquePaths(paths: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const path of paths) {
		if (seen.has(path)) continue;
		seen.add(path);
		out.push(path);
	}
	return out;
}

/** The stored bytes a backend's chunked read yields, without its start record. */
async function* storedChunks(read: AsyncIterable<SessionStorageChunk>): AsyncGenerator<Uint8Array> {
	for await (const item of read) if (item instanceof Uint8Array) yield item;
}

/**
 * The items of a backend's stored read (its start record, then its stored
 * bytes) with at most `maxBytes` stored bytes in all. A read that keeps to
 * the limit goes through as it is and ends itself, so the checks a backend
 * runs where its read ends run as they do without this. A read that yields
 * past it (a backend that ignores the limit) is closed at the first chunk
 * that crosses it; once the close settles, that chunk's bytes before the
 * limit follow as a view of it, so a check the close runs fails the read
 * before they go out.
 */
async function* storedChunksWithin(
	read: AsyncIterable<SessionStorageChunk>,
	maxBytes: number,
): AsyncGenerator<SessionStorageChunk> {
	let left = maxBytes;
	let last: Uint8Array | undefined;
	for await (const item of read) {
		if (item instanceof Uint8Array) {
			if (item.byteLength > left) {
				last = item.subarray(0, left);
				break;
			}
			left -= item.byteLength;
		}
		yield item;
	}
	if (last && last.byteLength > 0) yield last;
}

/**
 * The bytes from `fromByte` of a backend's chunked read from there (its
 * start record, then its stored chunks), as {@link IndexedSessionStorage}'s
 * `readText` gives them: with the read's title, the title slot it makes is
 * the first {@link SESSION_TITLE_SLOT_BYTES} bytes, over whatever is stored
 * there (a body shorter than the slot reads as the slot alone), and the
 * stored bytes follow from there on; without one, the stored bytes as they
 * are. The bytes before `fromByte` are never read.
 */
async function* titledChunks(read: AsyncIterable<SessionStorageChunk>, fromByte: number): AsyncGenerator<Uint8Array> {
	const titled = titledBytes(fromByte);
	for await (const item of read) {
		const bytes = titled(item);
		if (bytes) yield bytes;
	}
}

/**
 * {@link titledChunks} one item at a time: for each item of a backend's
 * chunked read from `fromByte`, in order, the bytes it gives in its place,
 * `undefined` for none. A reader that loads the stored bytes takes from the
 * same read the bytes a titled read gives.
 */
export function titledBytes(fromByte: number): (item: SessionStorageChunk) => Uint8Array | undefined {
	// The stored bytes the slot stands in for that are still to come.
	let skip = 0;
	return item => {
		if (!(item instanceof Uint8Array)) {
			if (!item.title || fromByte >= SESSION_TITLE_SLOT_BYTES) return undefined;
			skip = SESSION_TITLE_SLOT_BYTES - fromByte;
			return Buffer.from(serializeTitleSlot(item.title), "utf-8").subarray(fromByte);
		}
		if (skip >= item.byteLength) {
			skip -= item.byteLength;
			return undefined;
		}
		const shown = skip > 0 ? item.subarray(skip) : item;
		skip = 0;
		return shown;
	};
}

/**
 * {@link SessionStorage.readChunks} of `titled`, the read without a view, and `stored`, the read with `"stored"`,
 * which alone takes a limit.
 */
function chunkReads(
	titled: (path: string, fromByte: number) => AsyncIterable<Uint8Array>,
	stored: (path: string, fromByte: number, maxBytes: number | undefined) => AsyncIterable<SessionStorageChunk>,
): NonNullable<SessionStorage["readChunks"]> {
	function reads(path: string, fromByte?: number): AsyncIterable<Uint8Array>;
	function reads(
		path: string,
		fromByte: number,
		view: "stored",
		maxBytes?: number,
	): AsyncIterable<SessionStorageChunk>;
	function reads(path: string, fromByte = 0, view?: "stored", maxBytes?: number): AsyncIterable<SessionStorageChunk> {
		observeSessionRead("readChunks", path);
		return view === "stored" ? stored(path, fromByte, maxBytes) : titled(path, fromByte);
	}
	return reads;
}

/** A chunked read whose first item, its start record, was read already: that item, then the rest of `rest`. */
async function* resumedChunks(
	first: SessionStorageChunk,
	rest: AsyncIterator<SessionStorageChunk>,
): AsyncGenerator<SessionStorageChunk> {
	yield first;
	for (let next = await rest.next(); !next.done; next = await rest.next()) yield next.value;
}

/** {@link SessionStorage.readTextRefreshing} of `stored`, a refreshing whole read as stored: its display text, or with `"stored"` the read. */
function refreshingTextReads(
	stored: (path: string) => Promise<SessionStorageFullRead>,
): NonNullable<SessionStorage["readTextRefreshing"]> {
	function reads(path: string): Promise<string>;
	function reads(path: string, view: "stored"): Promise<SessionStorageFullRead>;
	async function reads(path: string, view?: "stored"): Promise<string | SessionStorageFullRead> {
		observeSessionRead("readTextRefreshing", path);
		const read = await stored(path);
		if (view === "stored") return read;
		return read.title ? overlayTitleSlotContent(read.text, read.title) : read.text;
	}
	return reads;
}

/** {@link SessionStorage.readTextRefreshingCapped} of `stored`, as {@link refreshingTextReads} gives a whole read. */
function refreshingCappedTextReads(
	stored: (path: string, maxBytes: number) => Promise<SessionStorageFullRead | undefined>,
): NonNullable<SessionStorage["readTextRefreshingCapped"]> {
	function reads(path: string, maxBytes: number): Promise<string | undefined>;
	function reads(path: string, maxBytes: number, view: "stored"): Promise<SessionStorageFullRead | undefined>;
	async function reads(
		path: string,
		maxBytes: number,
		view?: "stored",
	): Promise<string | SessionStorageFullRead | undefined> {
		observeSessionRead("readTextRefreshingCapped", path);
		const read = await stored(path, maxBytes);
		if (view === "stored" || read === undefined) return read;
		return read.title ? overlayTitleSlotContent(read.text, read.title) : read.text;
	}
	return reads;
}

/**
 * {@link SessionStorage.readChunksRefreshing} of `stored`, a refreshing chunked read as stored: the bytes with the
 * title slot its start record's title makes laid over their head, or with `"stored"` the read's own items.
 */
function refreshingChunkReads(
	stored: (path: string) => AsyncIterable<SessionStorageChunk>,
): NonNullable<SessionStorage["readChunksRefreshing"]> {
	function reads(path: string): AsyncIterable<Uint8Array>;
	function reads(path: string, view: "stored"): AsyncIterable<SessionStorageChunk>;
	function reads(path: string, view?: "stored"): AsyncIterable<SessionStorageChunk> {
		observeSessionRead("readChunksRefreshing", path);
		return view === "stored" ? stored(path) : titledChunks(stored(path), 0);
	}
	return reads;
}

/**
 * What a describer answers for an open that failed (see {@link IndexedSessionStorage.openOnFirstUse}): the
 * error the use fails with, and the description of it THIS REPOSITORY wrote whole, which the store may
 * repeat in a message of its own.
 *
 * A describer's error is the caller's. It may be a driver's error returned unchanged, an error a wrapped
 * client threw, or a sentence of ours that quotes one of those — and a driver's, a pooler's or a wrapped
 * client's text can hold the connection string it tried, password and all. So no rejection's `message` is
 * safe to copy, whatever its type and whatever threw it; only whoever WROTE a sentence can say that every
 * word of it is ours, and they say it by RETURNING it here, for this opening and no other. A describer that
 * returns a bare error, or throws, describes nothing, and nothing of that refusal is repeated.
 *
 * Only this constructor makes a description. A store reads words from no other value, whatever fields it
 * has: a driver's error, or anything a client rejected with, may carry `error` and `words` fields of its
 * own, and a Proxy or an object made from an error's prototype passes for an error to one test and not to
 * another. So the store does not ask whether a value is an error and take the rest for a description; it
 * asks whether this class made it ({@link SessionOpenRefusal.read}), and takes everything else for an error.
 *
 * Returned, never registered: a description keyed on an error object would follow that object, and an error
 * object outlives the opening it was thrown for. A client may reject a later statement with the same one,
 * a retry may answer with it again, and one configuration's refusal may be thrown by a store that
 * configuration never opened; each of those would then quote an opening it does not describe.
 */
export class SessionOpenRefusal {
	/**
	 * Set by the constructor and by nothing else, so it is what makes a value a description: a Proxy around
	 * one, an object made from this prototype and a copy of its fields have none.
	 */
	readonly #described = true;

	constructor(
		/** The error the first use fails with, as it is thrown. */
		public error: Error,
		/** The description of it this repository wrote whole. */
		public words: string,
	) {}

	/**
	 * `value`'s error and words, each read ONCE, when this class made `value`; `undefined` for any other
	 * value. Copied out, not kept: a describer may hand back one description and update it for every call,
	 * and an opening's words must stay the ones returned for it. Words that are not text are none.
	 */
	static read(value: unknown): { readonly error: Error; readonly words: string } | undefined {
		if (typeof value !== "object" || value === null || !(#described in value)) return undefined;
		const { error, words } = value;
		return { error, words: typeof words === "string" ? words : "" };
	}
}

/**
 * One run of a deferred open, as its waiters see it: the promise they await, and — once that promise has
 * rejected — the refusal of THIS run with the description its describer returned for it. Every waiter reads
 * the words of the opening it awaited; a later run is another object, and cannot reach them.
 */
export interface SessionOpenAttempt {
	/** Settles when this run finishes; rejects with its refusal. */
	readonly done: Promise<void>;
	/** This run's refusal and its description, set once `done` rejects and the describer described it. */
	refusal?: { readonly error: Error; readonly words: string };
}

/**
 * A rejection of {@link IndexedSessionStorage.drainSessions} that carries a write failure the scan collected
 * AFTER every path it covered went quiet: the scan did its work, and a caller needs no wider drain to be sure
 * the writes settled. A rejection without this mark says only that the scan stopped.
 */
export class SessionScanReportedError extends Error {
	constructor(
		/** The write failure the scan collected; also this error's `cause`. */
		readonly failure: unknown,
	) {
		super(failure instanceof Error ? failure.message : String(failure), { cause: failure });
		this.name = "SessionScanReportedError";
	}
}

/**
 * `failure` as a rejection that says the scan finished. A wrapper, never a mark written onto `failure` itself: a
 * frozen error throws a TypeError in place of the failure when written to, an error raised on another path and
 * rethrown here would carry the mark away with it, and an error object a store reuses would make every later
 * close read a stopped scan as a finished one.
 */
export function markSessionScanReported(failure: unknown): SessionScanReportedError {
	return failure instanceof SessionScanReportedError ? failure : new SessionScanReportedError(failure);
}

/** Whether `error` came from a session scan that finished ({@link markSessionScanReported}). */
export function sessionScanReported(error: unknown): boolean {
	return error instanceof SessionScanReportedError;
}

/** The write failure a finished scan's rejection carries, or `error` itself when it carries none. */
export function sessionScanFailure(error: unknown): unknown {
	return error instanceof SessionScanReportedError ? error.failure : error;
}

export class IndexedSessionStorage implements SessionStorage {
	/**
	 * Sync writes only update {@link #index} and queue the remote publish, so a
	 * caller tracking a durable byte size must wait for {@link drain}.
	 */
	readonly defersSyncPublish = true;
	get comparesSessionBody(): boolean {
		return this.#backend.comparesSessionBody === true;
	}
	/**
	 * The bytes from byte `fromByte`, read from the backend in chunks. Set only
	 * when the backend has its own {@link SessionStorageBackend.readChunks}, so a
	 * caller that finds it reads in bounded pieces; a caller that does not
	 * reads the session whole once. The bytes are those {@link readText} reads
	 * from there: the title slot the read's title makes stands for the first
	 * {@link SESSION_TITLE_SLOT_BYTES} stored bytes. With the `"stored"` view,
	 * the backend's own read: its start record with the title, then the stored
	 * bytes, at most `maxBytes` of them with a limit. The backend's read takes
	 * the limit, so its own fetches stop there, and this read yields no byte
	 * past it even from a backend that ignores it ({@link SessionStorage.readChunks}).
	 */
	readonly readChunks?: SessionStorage["readChunks"];
	/**
	 * {@link SessionStorage.readChunksWithHead}: the backend's read with its start record asked for the head, set as
	 * {@link readChunks} is; a backend that gives no head leaves its caller to read the session whole.
	 */
	readonly readChunksWithHead?: SessionStorage["readChunksWithHead"];
	/**
	 * {@link SessionStorage.readStoredCover}: the backend's {@link SessionStorageBackend.readCover}, after a deferred
	 * open and this storage's own queued writes of the path, whose size and time the view takes from the same
	 * statement or script, as a refreshing read's view takes them. Set only when the backend has it.
	 */
	readonly readStoredCover?: SessionStorage["readStoredCover"];
	readonly readBytesRange?: SessionStorage["readBytesRange"];
	/**
	 * {@link SessionStorage.refreshAndFindPathsById}. Set only when the backend reads a scope and the id table in
	 * one read ({@link SessionStorageBackend.loadIndexAndFindPathsById}).
	 */
	readonly refreshAndFindPathsById?: (
		scope: SessionStorageScope,
		id: string,
		fallbackDirs?: readonly string[],
	) => Promise<SessionStorageIndexEntry[] | undefined>;
	/**
	 * {@link SessionStorage.readTextRefreshing}. Set only when the backend's reads give a path's stored row with its
	 * bytes ({@link SessionStorageBackend.readsStoredRows}), as {@link readChunksRefreshing} is. With the `"stored"`
	 * view, the stored text and its title metadata from the same read, as {@link readText} gives them.
	 */
	readonly readTextRefreshing?: SessionStorage["readTextRefreshing"];
	/** @internal The loader's optional size-capped refreshing read; public whole reads remain uncapped. */
	readonly readTextRefreshingCapped?: SessionStorage["readTextRefreshingCapped"];
	/**
	 * {@link SessionStorage.readChunksRefreshing}, set as {@link readTextRefreshing} is. With the `"stored"` view, the
	 * backend's start record, then the stored bytes, as {@link readChunks} gives them.
	 */
	readonly readChunksRefreshing?: SessionStorage["readChunksRefreshing"];
	readonly #backend: SessionStorageBackend;
	/** The bodies of this store's full writes. */
	readonly #bodies: FullBodies;
	readonly #index = new PathIndex();
	readonly #writers = new Set<IndexedSessionStorageWriter>();
	readonly #pathTails = new Map<string, Promise<void>>();
	readonly #pathPending = new Map<string, Promise<void>>();
	readonly #drainPending = new Set<Promise<void>>();
	/**
	 * Live optimistic index frames per path, oldest first. Every synchronous
	 * index update whose backend op is still queued pushes a frame; settlement
	 * drops it (success) or drops it and every frame queued behind it and
	 * restores the earliest dropped frame's entry (failure). Rolling back to
	 * the last durable entry instead of the immediately previous one keeps a
	 * failed op in a chain from stranding later recovery rewrites on an
	 * unreachable CAS token (rJDg).
	 */
	readonly #pendingFrames = new Map<string, IndexAppend[]>();
	/**
	 * The append batch of each path that is still gathering lines: the last
	 * operation queued on the path, not started yet. A line queued for the
	 * path joins it; any other operation queued on the path, and the batch's
	 * own start, closes it, so later lines start the next batch.
	 */
	readonly #gathering = new Map<string, QueuedLine[]>();
	/** This store's queued appends, which its turns wait on ({@link waitForAppendAdmission}). */
	readonly #appendAdmission = new AppendAdmission();
	/**
	 * The last asynchronous write called on each path (`writeText`, the atomic
	 * writes, a title update, a rename, an unlink, a delete), as a promise that
	 * resolves, never rejects, once that write and every one called before it
	 * on its paths have settled. A write takes its place here when it is
	 * called ({@link #reserveAsyncWrite}), so the writes of a path go to the
	 * backend in call order, whatever each waits for first.
	 */
	readonly #asyncWriteTail = new Map<string, Promise<void>>();
	#nextMtimeMs = 0;
	/** Paths changed locally while each in-flight backend read of the index ({@link #merge}) ran. */
	readonly #refreshWindows = new Set<Set<string>>();
	/**
	 * The first failure of a drain-tracked backend op per path, until a {@link drain} of that path, or of
	 * the whole store, reports it.
	 */
	readonly #drainErrors = new Map<string, Error>();
	/**
	 * The first drain-tracked failure since the last write that landed on the store, and the paths whose
	 * drains it was reported to. Until another write lands it may be the store refusing every write, so
	 * the drain of every path reports it, once per path. Once a write lands the store accepts writes,
	 * and the failure counts only against its own paths (see {@link #drainErrors}).
	 */
	#unconfirmedFailure: { error: Error; reportedTo: Set<string> } | undefined;
	/** Set by {@link openOnFirstUse} until the first use has opened the storage. */
	#deferredOpen: ((attempt: SessionOpenAttempt) => Promise<void>) | undefined;
	/** The run of the deferred open in flight, shared by every use that waits for it; see {@link pendingOpenAttempt}. */
	#opening: SessionOpenAttempt | undefined;
	/**
	 * Whether the index holds every path the store holds, as of its last load:
	 * a whole load ran, or the backend reads no scope
	 * ({@link SessionStorageBackend.scopeReads}) and loads everything as the
	 * storage opens. Until then a synchronous call answers only for what
	 * {@link #loadedDirs} and {@link #loadedPaths} hold.
	 */
	#loadedAll: boolean;
	/** The directories loaded with everything under them, resolved. */
	readonly #loadedDirs = new Set<string>();
	/** The paths loaded by their keys, present or not, as their callers spelled them; empty once {@link #loadedAll}. */
	readonly #loadedPaths = new Set<string>();
	/** The key prefixes loaded with every path that starts with them ({@link SessionStorageScope.prefixes}). */
	readonly #loadedPrefixes = new Set<string>();
	/** How many open sessions hold each path's key scope ({@link holdPath}); a path no session holds has no entry. */
	readonly #pathHolds = new Map<string, number>();
	/** {@link journalNsBackend}'s answer, made on first use. */
	#journalNs: KeyedJournalNs | undefined;
	/**
	 * Last holds released while another writer, queued operation or claim still needs the path, or while a
	 * {@link refresh} whose read is in flight keeps the path's local entry ({@link #refreshWindows}).
	 */
	readonly #releasedPaths = new Set<string>();
	#assertExpectedSize(path: string, expectedSize: number | null | undefined): void {
		if (expectedSize === undefined) return;
		const actualSize = this.#index.get(path)?.size ?? null;
		if (actualSize !== expectedSize) {
			throw new SessionWriteConflictError(path, expectedSize, actualSize);
		}
	}

	constructor(backend: SessionStorageBackend) {
		this.#backend = backend;
		this.#loadedAll = backend.scopeReads === undefined;
		// A failed publish's read-back compares the stored bytes as they are, without the title.
		this.#bodies = new FullBodies(backend, (path, maxBytes) => this.#storedChunks(path, maxBytes));
		if (backend.readChunks) {
			this.readChunks = chunkReads(
				(path, fromByte) => this.#readChunks(path, fromByte),
				(path, fromByte, maxBytes) => this.#readStoredChunks(path, fromByte, maxBytes),
			);
			this.readChunksWithHead = (path, fromByte, headBytes) =>
				this.#readStoredChunks(path, fromByte, undefined, byteLimit(headBytes));
		}
		const readCover = backend.readCover;
		if (readCover) {
			this.readStoredCover = async (path, fromByte, headBytes, byRevision) => {
				if (this.#deferredOpen) await this.pendingOpen();
				await this.#awaitPath(path);
				// The answer the merge below reads.
				const fresh: { cover?: SessionStoredCover & { readonly mtimeMs: number } } = {};
				await this.#refreshFromRead(path, async () => {
					const cover = await readCover.call(backend, path, fromByte, headBytes, byRevision);
					if (!cover) return null;
					fresh.cover = cover;
					return { path, size: cover.size, mtimeMs: cover.mtimeMs };
				});
				const cover = fresh.cover;
				return cover ? { size: cover.size, title: cover.title, items: cover.items } : undefined;
			};
		}
		if (backend.readRange) {
			this.readBytesRange = async (path, start, bytes) => {
				observeSessionRead("readBytesRange", path);
				assertStoredSessionRange(start, bytes);
				await this.#prepareChunkRead(path);
				const read = await backend.readRange!(path, start, bytes);
				if (read === null) throw enoent(path);
				return read;
			};
		}
		// A scoped read never becomes a whole one on a backend whose scopes read ranges (see #loadIndex).
		if (backend.scopeReads === "range") {
			const withIds = backend.loadIndexAndFindPathsById;
			if (withIds) {
				this.refreshAndFindPathsById = (scope, id, fallbackDirs = []) =>
					this.#refreshAndFindPathsById(
						scope,
						(backendScope, fallbackPrefixes) => withIds.call(backend, backendScope, id, fallbackPrefixes),
						fallbackDirs,
					);
			}
			if (backend.readsStoredRows && backend.readChunks) {
				this.readTextRefreshing = refreshingTextReads(path => this.#readTextRefreshing(path));
				this.readChunksRefreshing = refreshingChunkReads(path => this.#readChunksRefreshing(path));
				if (backend.readFullCapped) {
					this.readTextRefreshingCapped = refreshingCappedTextReads((path, maxBytes) =>
						this.#readTextRefreshing(path, maxBytes),
					);
				}
			}
		}
	}

	/**
	 * Open the backend. A backend that reads scopes ({@link SessionStorageBackend.scopeReads})
	 * loads no path here: each is loaded by the {@link refresh} or {@link load} that names it, or
	 * by the asynchronous call that needs it. One that reads none loads every path, as it always has.
	 */
	async initialize(): Promise<void> {
		await this.#backend.init();
		if (this.#backend.scopeReads === undefined) await this.#loadIndex(undefined);
	}

	/**
	 * Defer {@link initialize} to this storage's first use, for a process that
	 * may never touch the store (`omp --no-session`): until then nothing
	 * reaches the backend. The first asynchronous operation, queued write or
	 * {@link refresh} opens it and waits for it. A failed open is that use's
	 * error, as `describeFailure` words it, and the next use tries again. A
	 * describer that wants a store to be able to say WHY in a message of the
	 * store's own returns that description beside the error, made with
	 * `new SessionOpenRefusal(error, words)`; a store repeats nothing else, and
	 * any other value the describer returns is the use's error as it is, since
	 * it may be a driver's or a client's. The description belongs to the
	 * run of the open it was returned for, and only its waiters read it (see
	 * {@link pendingOpenAttempt}).
	 * Synchronous reads before the open see only this process's own writes, as
	 * they see no row another process commits until the next refresh, on a
	 * backend that reads no scope; on one that does, they refuse every path, as
	 * nothing is loaded.
	 */
	openOnFirstUse(describeFailure: (err: unknown) => Error | SessionOpenRefusal = toError): void {
		this.#deferredOpen = async attempt => {
			try {
				await this.initialize();
			} catch (err) {
				// The description comes from THIS call of the describer, for THIS run of the open, and is
				// kept on the run its waiters hold. A describer that throws here describes nothing, and
				// nothing of what it threw is repeated. Words come only from a description this repository's
				// class made; any other value — an error from this realm or another, a Proxy, an object made
				// from an error's prototype, an object with `error` and `words` fields, a primitive — is the
				// open's refusal as it is, and supplies no words, whatever it carries.
				const described = describeFailure(err);
				const refusal = SessionOpenRefusal.read(described);
				if (refusal === undefined) throw described;
				attempt.refusal = refusal;
				throw refusal.error;
			}
		};
	}

	/**
	 * The run of the open {@link openOnFirstUse} deferred, started now if no use has started it, and shared
	 * by every use that waits for it; `undefined` once the storage is open. A waiter that must say why the
	 * open refused holds this object and reads {@link SessionOpenAttempt.refusal} after `done` rejects: the
	 * words are then this run's, whichever run started afterwards and whatever error it refused with.
	 */
	pendingOpenAttempt(): SessionOpenAttempt | undefined {
		const open = this.#deferredOpen;
		if (!open) return undefined;
		if (!this.#opening) {
			// `done` is this run's own promise, and the run is the only thing the describer's words are
			// kept on. The placeholder is replaced before anything can await it: `open` reaches no `await`
			// that reads the run until `initialize` yields.
			const attempt: { done: Promise<void>; refusal?: SessionOpenAttempt["refusal"] } = { done: Promise.resolve() };
			attempt.done = open(attempt).then(
				() => {
					this.#deferredOpen = undefined;
					this.#opening = undefined;
				},
				err => {
					this.#opening = undefined;
					throw err;
				},
			);
			this.#opening = attempt;
		}
		return this.#opening;
	}

	/**
	 * The open {@link openOnFirstUse} deferred, started now if no use has
	 * started it, and shared by every use that waits for it; `undefined` once
	 * the storage is open. A caller awaits only when it is set, so a storage
	 * that opened at once runs every operation with the awaits it always had.
	 */
	pendingOpen(): Promise<void> | undefined {
		return this.pendingOpenAttempt()?.done;
	}

	/**
	 * Merge the backend's current index into this one, so sessions other
	 * processes created, changed, or removed since the last load show in
	 * `existsSync`, `statSync`, and the listings. Without `scope` it reads
	 * every path the store holds; with one, only those `scope` names, and the
	 * synchronous calls then answer for them (see {@link SessionStorageScope}).
	 * A path this storage has an operation in flight for, or changes while the
	 * backend read runs, keeps its local entry: the read cannot describe a
	 * write it may predate. On a storage whose open was deferred and has not
	 * run, it opens it first; on a backend that reads no scope that open is
	 * the whole load, and nothing more is read.
	 */
	async refresh(scope?: SessionStorageScope): Promise<void> {
		if (this.#deferredOpen) {
			await this.pendingOpen();
			if (this.#backend.scopeReads === undefined) return;
		}
		await this.#loadIndex(scope);
	}

	/**
	 * {@link SessionStorage.load}: {@link refresh} of only the directories, paths and prefixes of `scope` not loaded
	 * yet, a directory's spelled prefix ({@link spelledDirPrefix}) included.
	 */
	async load(scope: SessionStorageScope): Promise<void> {
		if (this.#deferredOpen) await this.pendingOpen();
		const dirs = scope.dirs?.map(dir => path.resolve(dir)).filter(dir => !this.#dirLoaded(dir));
		const paths = scope.paths?.filter(file => !this.#pathLoaded(file));
		const spelled = scope.dirs?.flatMap(dir => spelledDirPrefix(dir) ?? []) ?? [];
		const prefixes = [...(scope.prefixes ?? []), ...spelled].filter(prefix => !this.#prefixLoaded(prefix));
		if (dirs?.length || paths?.length || prefixes.length) await this.#loadIndex({ dirs, paths, prefixes });
	}

	/** {@link SessionStorage.isLoaded}: whether `path` is loaded, by its key, a prefix, a directory above it, or whole. */
	isLoaded(path: string): boolean {
		return this.#pathLoaded(path);
	}

	/** {@link SessionStorage.holdPath}. */
	holdPath(path: string): void {
		this.#pathHolds.set(path, (this.#pathHolds.get(path) ?? 0) + 1);
		this.#releasedPaths.delete(path);
	}

	/** {@link SessionStorage.releasePath}. */
	releasePath(path: string): void {
		const holds = (this.#pathHolds.get(path) ?? 0) - 1;
		if (holds > 0) {
			this.#pathHolds.set(path, holds);
			return;
		}
		this.#pathHolds.delete(path);
		this.#releasedPaths.add(path);
		this._evictReleasedPath(path);
	}

	/**
	 * Drop a released key scope when its last writer, queued operation and backend claim have ended, and no
	 * read in flight keeps its local entry: such a read may predate a write that landed here meanwhile, so
	 * the entry stays until the read has recorded what it loaded ({@link #merge}). A directory it loaded
	 * then answers for the path, and the entry stays with that load.
	 */
	_evictReleasedPath(path: string): void {
		if (!this.#releasedPaths.has(path)) return;
		if (this.#pathBusy(path) || this.#inRefreshWindow(path) || this.#backend.claimsPath?.(path)) return;
		this.#releasedPaths.delete(path);
		this.#loadedPaths.delete(path);
		// A directory, key prefix or whole load still answers for the path: its entry stays with that load.
		if (!this.#pathLoaded(path)) this.#index.delete(path);
	}

	/** Whether a read in flight keeps `file`'s local entry: this storage changed it while the read ran ({@link #touch}). */
	#inRefreshWindow(file: string): boolean {
		for (const window of this.#refreshWindows) if (window.has(file)) return true;
		return false;
	}

	/** Whether this storage still works on `file`: a writer open on it, or a write of it queued or in flight. */
	#pathBusy(file: string): boolean {
		for (const writer of this.#writers) if (writer.path === file) return true;
		return (
			this.#pendingFrames.has(file) ||
			this.#gathering.has(file) ||
			this.#pathTails.has(file) ||
			this.#pathPending.has(file) ||
			this.#asyncWriteTail.has(file)
		);
	}

	/**
	 * Read `scope` from the backend (every path without one, or on a backend
	 * that reads no scope) and merge it: paths `scope` covers that the read
	 * did not return are dropped, and the rest of the index is left as it is.
	 * On a backend whose directory reads scan (`scopeReads` `"scan"`), the
	 * first directory load loads every path instead. With `withIds`, the
	 * backend's read of a scope that also finds an id's files
	 * ({@link SessionStorageBackend.loadIndexAndFindPathsById}, given only on a
	 * backend whose scopes read ranges, so the read stays scoped), those files
	 * merge from the same read and each is then loaded by its key, as
	 * {@link findPathsById} loads it: what that read found is returned.
	 */
	async #loadIndex(
		scope: SessionStorageScope | undefined,
		withIds?: (
			scope: SessionStorageBackendScope,
			fallbackPrefixes: readonly string[],
		) => Promise<SessionStorageScopeWithIds>,
		fallbackDirs: readonly string[] = [],
	): Promise<SessionStorageIndexEntry[] | undefined> {
		const reads = this.#backend.scopeReads;
		const dirs = [...new Set(scope?.dirs?.map(dir => path.resolve(dir)))];
		const paths = [...new Set(scope?.paths)];
		// A directory spelled otherwise than its resolved path also reads its spelled prefix (see spelledDirPrefix).
		const prefixes = [
			...new Set([...(scope?.prefixes ?? []), ...(scope?.dirs ?? []).flatMap(dir => spelledDirPrefix(dir) ?? [])]),
		];
		const fallback = fallbackDirs.length > 0 ? fallbackDirs.map(dir => path.resolve(dir)) : fallbackDirs;
		const fallbackPrefixes = fallback.length > 0 ? fallback.map(artifactsKeyPrefix) : fallback;
		const ranges = dirs.length + prefixes.length;
		const whole = scope === undefined || reads === undefined || (reads === "scan" && ranges > 0 && !this.#loadedAll);
		if (!whole && ranges === 0 && paths.length === 0 && !withIds) return undefined;
		// A directory is the key prefix of its name and separator; a prefix reads by the same range.
		const scoped: SessionStorageBackendScope = {
			dirs: [...dirs.map(artifactsKeyPrefix), ...prefixes],
			paths,
		};
		// What the id read found, set by the read below.
		const ids: { found?: SessionStorageIndexEntry[] } = {};
		await this.#merge(
			async () => {
				if (whole) return this.#backend.loadIndex();
				if (!withIds) return this.#backend.loadIndex(scoped);
				const read = await withIds(scoped, fallbackPrefixes);
				ids.found = read.found;
				if (read.found === undefined) {
					for (const dir of fallback) {
						if (!dirs.includes(dir)) dirs.push(dir);
					}
				}
				return [...read.rows, ...(read.found ?? [])];
			},
			// What the read answers for is the key ranges it read, spelled as read: a directory's resolved range never
			// drops a key of another spelling (a relative key) that resolves under it.
			() =>
				whole
					? [...this.#index.keys()]
					: [
							...dirs.flatMap(dir => this.#keysWithPrefix(artifactsKeyPrefix(dir))),
							...prefixes.flatMap(prefix => this.#keysWithPrefix(prefix)),
							...paths,
						],
			() => {
				if (whole) {
					// Every path is loaded from now on: the scoped records answer nothing more, and would keep each
					// path loaded by its key before.
					this.#loadedAll = true;
					this.#loadedDirs.clear();
					this.#loadedPaths.clear();
					this.#loadedPrefixes.clear();
				} else if (!this.#loadedAll) {
					for (const dir of dirs) this.#loadedDirs.add(dir);
					for (const file of paths) this.#loadedPaths.add(file);
					for (const prefix of prefixes) this.#loadedPrefixes.add(prefix);
				}
				if (ids.found) this.#recordFound(ids.found);
			},
		);
		return ids.found;
	}

	/**
	 * Merge the rows `read` returns into the index, each then a loaded path,
	 * and drop each path of `covered` (the paths the read answers for, called
	 * once it returned) that it did not return; then record what the read
	 * loaded (`recordLoaded`), in the same turn. A path this storage has a write in
	 * flight for, or changed while the read ran, keeps its entry. A last hold
	 * released on such a path while the read ran is let go only once the
	 * read has recorded its coverage, or failed ({@link _evictReleasedPath}):
	 * a directory the read loaded then keeps the entry, and the path stays
	 * listed and present.
	 */
	async #merge(
		read: () => Promise<Iterable<SessionStorageIndexEntry> | undefined>,
		covered: () => Iterable<string>,
		recordLoaded: (found: readonly SessionStorageIndexEntry[]) => void,
	): Promise<SessionStorageIndexEntry[] | undefined> {
		const window = new Set<string>(this.#pendingFrames.keys());
		this.#refreshWindows.add(window);
		try {
			const rows = await read();
			if (rows === undefined) return undefined;
			const found = [...rows];
			const fresh = new Map<string, IndexEntry>();
			for (const row of found) fresh.set(row.path, { size: row.size, mtimeMs: row.mtimeMs });
			const settled = (path: string): boolean => !window.has(path) && !this.#pendingFrames.has(path);
			for (const path of covered()) {
				if (!fresh.has(path) && settled(path)) this.#index.delete(path);
			}
			for (const [path, entry] of fresh) {
				if (!settled(path)) continue;
				this.#index.set(path, entry);
				if (entry.mtimeMs > this.#nextMtimeMs) this.#nextMtimeMs = entry.mtimeMs;
			}
			recordLoaded(found);
			return found;
		} finally {
			this.#refreshWindows.delete(window);
			// The releases this read held back go now, after the coverage it recorded.
			if (this.#releasedPaths.size > 0) for (const path of window) this._evictReleasedPath(path);
		}
	}

	/** Whether the canonical key range of `dir`, resolved, is loaded, by a prefix, a directory, or whole. */
	#dirLoaded(dir: string): boolean {
		if (this.#loadedAll) return true;
		for (let current = dir; ;) {
			if (this.#loadedDirs.has(current)) return true;
			const parent = path.dirname(current);
			if (parent === current) break;
			current = parent;
		}
		return this.#underLoadedPrefix(artifactsKeyPrefix(dir));
	}

	/** Whether `file` is loaded: by its key, by a prefix of it, or by a directory whose key range starts it. */
	#pathLoaded(file: string): boolean {
		return (
			this.#loadedAll || this.#loadedPaths.has(file) || this.#underLoadedPrefix(file) || this.#underLoadedDir(file)
		);
	}

	/** Whether a loaded key prefix starts `key`. */
	#underLoadedPrefix(key: string): boolean {
		for (const prefix of this.#loadedPrefixes) if (key.startsWith(prefix)) return true;
		return false;
	}

	/**
	 * Whether a loaded directory's resolved path and separator starts `key`. A relative key, or one
	 * spelled otherwise, that only resolves under a loaded directory is not loaded by it.
	 */
	#underLoadedDir(key: string): boolean {
		for (let end = key.lastIndexOf(path.sep); end >= 0; end = key.lastIndexOf(path.sep, end - 1)) {
			if (this.#loadedDirs.has(key.slice(0, end)) || this.#loadedDirs.has(key.slice(0, end + 1))) return true;
			if (end === 0) break;
		}
		return false;
	}

	/** Whether every path that starts with `prefix` is loaded: by a shorter prefix, a directory whose range starts it, or whole. */
	#prefixLoaded(prefix: string): boolean {
		return this.#loadedAll || this.#underLoadedPrefix(prefix) || this.#underLoadedDir(prefix);
	}

	/**
	 * The keys the index holds that start with `prefix` as spelled, at any depth: from a walk of only the resolved
	 * directory a key with it lists in or below (`prefix` itself when it ends with a separator, a session's tree
	 * (`artifactsKeyPrefix`) or a directory's range; else the directory it names a file prefix in), and from the
	 * keys with a `..` segment ({@link PathIndex.climbingKeys}), which can start with it and list elsewhere. No other
	 * key is read. `visit` hears how many keys it visited.
	 */
	#keysWithPrefix(prefix: string, visit?: (visited: number) => void): string[] {
		const dir = prefix.endsWith("/") || prefix.endsWith(path.sep) ? prefix : path.dirname(prefix);
		const under = this.#index.keysUnder(path.resolve(dir));
		const climbing = this.#index.climbingKeys();
		visit?.(under.length + climbing.size);
		const keys = new Set(under.filter(key => key.startsWith(prefix)));
		for (const key of climbing) if (key.startsWith(prefix)) keys.add(key);
		return [...keys];
	}

	/** Refuse a synchronous call on `file` while it is not loaded: it never answers that the path is absent. */
	#requireLoaded(file: string): void {
		if (!this.#pathLoaded(file)) throw new SessionIndexScopeError(file);
	}

	/**
	 * Load, by key, each of `paths` not loaded yet: what an asynchronous call does before it reads the index. Each
	 * caller checks {@link #pathLoaded} first, as it checks `#deferredOpen`, so a call on loaded paths takes no
	 * extra turn and keeps its order against synchronous calls.
	 */
	async #loadPaths(paths: readonly string[]): Promise<void> {
		const missing = paths.filter(file => !this.#pathLoaded(file));
		if (missing.length > 0) await this.#loadIndex({ paths: missing });
	}

	/** Record a local index change in every refresh whose backend read is in flight. */
	#touch(path: string): void {
		for (const window of this.#refreshWindows) window.add(path);
	}

	/**
	 * {@link SessionStorage.saysOwnWaits}: this store says the waits of both operations itself
	 * ({@link _sayWhileWaiting}), so a caller logs no second line for them. Per OPERATION, not per class: a
	 * subclass that adds a wait of its own to one of them, and does not say it, takes that operation out of
	 * this record and its callers cover it again.
	 */
	readonly saysOwnWaits: SessionStoreWaitsSaid = { drain: true, drainSessions: true };
	/**
	 * The path a failure was recorded under, for a caller that catches it from a drain of ANOTHER path (the
	 * store-wide hint of {@link drain}): the close that reports it then names the session that was refused and
	 * not the one that happened to drain. Weak, so an error nobody holds any more is forgotten with it; read
	 * through {@link refusalPath}. The first path wins: one error object recorded under several paths is one
	 * failure, and any of its paths names a real session.
	 */
	readonly #refusalPaths = new WeakMap<Error, string>();
	/** Queued operations whose lease fence refusal a {@link confirmWrites} caller took ({@link EnqueueOptions.refusalOwned}). */
	readonly #refusalsTaken = new WeakSet<Promise<void>>();
	/**
	 * The failures a drain or a scan has already handed to a caller. The whole-store drain reports the store-wide
	 * hint ({@link #unconfirmedFailure}) only while it is in none: a hint whose failure a scan took and its close
	 * named was reported a second time by the next whole-store drain, to a caller with nothing to do with it.
	 */
	readonly #failuresHandedOut = new WeakSet<Error>();
	/**
	 * Say that a wait on this store is still going on, from {@link sessionWaitSaysAfterMs} on and again at every
	 * such interval until the caller stops it with the returned call: the wait's name, the path it waits for (for
	 * a scan, the first session it was given), how long it has waited, how many paths of the store still hold a
	 * write and the first five of them.
	 *
	 * THE STORE SAYS IT, NOT ITS CALLERS. A guarantee the store owns holds for every caller; one owned by the
	 * callers held for the three waits this manager wraps and for nothing else, so a wait from anywhere else said
	 * nothing. Measured on PostgreSQL: a close whose append was held produced no line in ten seconds, because it
	 * stopped in the writer's flush inside its own close, before any drain a caller had wrapped. Called by
	 * {@link drain}, by {@link drainSessions} and by {@link IndexedSessionStorageWriter.flush}.
	 */
	_sayWhileWaiting(wait: string, path: string | undefined, sessions?: ReadonlySet<string>): () => void {
		const started = Date.now();
		const timer = setInterval(() => {
			const pending = this._pathsWithQueuedWrites();
			logger.warn("A session is still waiting for the session store", {
				wait,
				path: path ?? sessions?.values().next().value,
				waitedMs: Date.now() - started,
				pending: pending.length,
				pendingPaths: pending.slice(0, 5),
				...(sessions === undefined ? {} : { sessions: [...sessions].slice(0, 5) }),
			});
		}, sessionWaitSaysAfterMs());
		// The wait may never hold the event loop open by itself: a process whose work is done exits while a store
		// wait that nothing else waits for is still armed.
		timer.unref();
		return () => clearInterval(timer);
	}

	/**
	 * Without `path`: quiesce every pending backend op, then report the first failure of a drain-tracked op on any
	 * path not reported before. With `path`: wait for the ops queued on `path` alone, then report the first failure
	 * on `path`, else a failure on another path while no write has landed on the store since it (it may be the store
	 * refusing every write), once per path. A failure on another path after a write landed is never reported to
	 * `path`'s drain, and a write still in flight on another path is never waited for. A wait that lasts says so
	 * ({@link _sayWhileWaiting}).
	 */
	async drain(path?: string): Promise<void> {
		const stopSaying = this._sayWhileWaiting(`the drain of ${path ?? "the whole store"}`, path);
		try {
			if (path === undefined) {
				// Quiesce EVERY pending backend operation, not just the drain-tracked
				// fire-and-forget publishes: an atomic write whose commit guard passed
				// just before a terminal seal is still on the wire with
				// `trackDrain: false`, and a graceful shutdown must not return while
				// it can still publish under a reopened path. An asynchronous write
				// still waiting for its turn, or preparing its body, has queued
				// nothing yet, so its place in the write order counts too.
				while (this.#drainPending.size > 0 || this.#pathPending.size > 0 || this.#asyncWriteTail.size > 0) {
					await Promise.allSettled([
						...this.#drainPending,
						...this.#pathPending.values(),
						...this.#asyncWriteTail.values(),
					]);
				}
				// EVERY failure, not the first: the record is cleared here, so one thrown and the rest dropped left
				// refusals that no later drain could report and no caller could name. One failure throws as itself,
				// so a caller reading its type (a lease loss, a conflict) still sees it.
				const failures: SessionWriteRefusal[] = Array.from(this.#drainErrors, ([key, error]) => ({
					path: key,
					error,
				}));
				// The hint too, while no drain has handed its failure to anyone: a second failure on a path that
				// already held one is kept nowhere else, and the record is cleared here.
				const hint = this.#unconfirmedFailure?.error;
				const hintPath = hint && this.#refusalPaths.get(hint);
				if (hint && hintPath !== undefined && !this.#failuresHandedOut.has(hint)) {
					if (!failures.some(({ error }) => error === hint)) failures.push({ path: hintPath, error: hint });
				}
				this.#drainErrors.clear();
				this.#unconfirmedFailure = undefined;
				if (failures.length === 1) throw failures[0].error;
				if (failures.length > 1) throw new SessionWriteRefusalsError(failures);
				return;
			}
			// The same ops, on `path` alone: every backend operation queued on it, drain-tracked or not, and each
			// asynchronous write that took its place in the path's write order. An operation on a path runs after
			// the ones queued on it before, so the last one queued settles last. With many sessions writing to one
			// store, a moment with no write in flight on any path need not come, so other paths are not waited for.
			await this._settlePath(path);
			const own = this.#drainErrors.get(path);
			this.#drainErrors.delete(path);
			const unconfirmed = this.#unconfirmedFailure;
			if (own) {
				unconfirmed?.reportedTo.add(path);
				this.#failuresHandedOut.add(own);
				throw own;
			}
			if (unconfirmed && !unconfirmed.reportedTo.has(path)) {
				unconfirmed.reportedTo.add(path);
				this.#failuresHandedOut.add(unconfirmed.error);
				// The hint is ANOTHER path's failure. Its own path travels with it ({@link refusalPath}), so the
				// caller names the session that was refused rather than the one that happened to drain.
				throw unconfirmed.error;
			}
		} finally {
			stopSaying();
		}
	}

	/**
	 * The failure the store kept for `path`, taken without waiting: {@link drain}'s report for a path already
	 * quiet, with no await in it, so nothing can be queued between the look that found the path quiet and this.
	 */
	#takeFailure(path: string): unknown {
		const own = this.#drainErrors.get(path);
		this.#drainErrors.delete(path);
		const unconfirmed = this.#unconfirmedFailure;
		if (own) {
			unconfirmed?.reportedTo.add(path);
			this.#failuresHandedOut.add(own);
			return own;
		}
		if (unconfirmed && !unconfirmed.reportedTo.has(path)) {
			unconfirmed.reportedTo.add(path);
			this.#failuresHandedOut.add(unconfirmed.error);
			return unconfirmed.error;
		}
		return undefined;
	}

	/**
	 * Wait until one look finds no write queued on the sessions `files` names, their subagents' transcripts and
	 * the rest of their trees ({@link keysOfSessions}), re-reading `files` at each look, so a write queued while
	 * this waits counts too. No other path is waited for: with many sessions writing to one store, a moment with
	 * nothing in flight on any path need not come. A write failure on a path this scan covered is REPORTED by the
	 * scan, as a rejection marked {@link markSessionScanReported}, and taken from the store's record, so no later
	 * drain reports it again; a failure recorded before the scan began stays for its own path's {@link drain}.
	 * `boundMs` ends the wait, and so does `giveUp` once the caller's claim is gone; the result
	 * then names the keys still queued (empty when a look found none): the caller closes a session, after which
	 * the process may exit, so it may not wait without end for a write the store never settles. A wait that lasts
	 * says so ({@link _sayWhileWaiting}).
	 */
	async drainSessions(
		files: () => readonly string[],
		options?: { boundMs?: number; giveUp?: () => boolean; skip?: (path: string) => boolean },
	): Promise<readonly string[]> {
		const bound = options?.boundMs;
		const giveUp = options?.giveUp;
		const skip = options?.skip;
		const deadline = bound === undefined ? undefined : Date.now() + Math.max(0, bound);
		const stopSaying = this._sayWhileWaiting("the scan of the sessions a close named", undefined, new Set(files()));
		// Every path this scan waited for, for the failures below; `_openWork` stays the one place the work comes
		// from, since a backend overrides it to add its own (the SQL store waits there for a left claim's release).
		const covered = new Set<string>();
		let failure: unknown;
		try {
			for (;;) {
				const raw = keysOfSessions(files());
				const mine = (path: string): boolean => raw(path) && !skip?.(path);
				for (const path of this._pathsWithQueuedWrites().filter(mine)) covered.add(path);
				const open = this._openWork(files()).filter(work => !skip?.(work.path));
				if (open.length === 0) {
					// Every path the scan covered is quiet NOW, and this turn does not yield again before it has
					// taken their failures: a write that failed on one of them left its failure for that path's own
					// drain, and after a close nothing drains these paths again, so an await here would both widen
					// the window a new write can arrive in and leave the failure reported to nobody. The failures
					// are read from the store's own record rather than through drain(), which would yield.
					//
					// A path whose write FAILED BEFORE this scan began holds no queued work, so no look above can
					// see it. Its failure is NOT taken here: a sibling manager may hold that session open, and its
					// own drain owes it the report ({@link refusedWritePaths} is how a closing session says it is
					// there).
					for (const path of covered) failure ??= this.#takeFailure(path);
					// Then one more look, with the microtasks of that turn let through first: a write a caller
					// queued while the scan was reading the last path has taken its place by then, and it is still
					// this scan's to wait for. The failures above were taken BEFORE this yield, so nothing queued
					// here can carry one away.
					await Promise.resolve();
					if (this._openWork(files()).filter(work => !skip?.(work.path)).length === 0) break;
					continue;
				}
				const stillOpen = () => [
					...new Set(
						this._openWork(files())
							.filter(work => !skip?.(work.path))
							.map(work => work.path),
					),
				];
				if (giveUp?.()) return stillOpen();
				const left = deadline === undefined ? undefined : deadline - Date.now();
				if (left !== undefined && left <= 0) return [...new Set(open.map(work => work.path))];
				// With a `giveUp` to read, the wait runs in slices, so the claim is looked at while a write waits.
				const slice = giveUp ? Math.min(left ?? DRAIN_GIVE_UP_POLL_MS, DRAIN_GIVE_UP_POLL_MS) : left;
				const settled = Promise.allSettled(open.map(work => work.work)).then(() => "done" as const);
				if ((await (slice === undefined ? settled : withinLeft(settled, slice))) === "timeout") {
					// A slice that ran out looks again; only the bound itself ends the wait.
					if (giveUp && (left === undefined || left > DRAIN_GIVE_UP_POLL_MS)) continue;
					return stillOpen();
				}
			}
		} finally {
			stopSaying();
		}
		if (failure !== undefined) throw markSessionScanReported(failure);
		return [];
	}

	/**
	 * {@link SessionStorage.pendingWritePaths}. The set the drain waits on, read without waiting: before this,
	 * nothing outside this class could ask which paths still hold a write, so an operator watching a session that
	 * would not close saw exactly what one watching a slow disk saw.
	 */
	pendingWritePaths(): readonly string[] {
		return this._pathsWithQueuedWrites();
	}

	/**
	 * {@link SessionStorage.refusedWritePaths}. The paths holding a write failure that no drain has reported yet,
	 * read WITHOUT taking it: the manager that owns such a session must still learn of it from its own drain, and
	 * a session that closes beside it must still be able to say that the refusal is there.
	 */
	refusedWritePaths(): readonly string[] {
		return [...this.#drainErrors.keys()];
	}

	/**
	 * The backend's tree ledger for the journal-ns keyed adapters, with this store's local index (the candidate roots
	 * of a scope chain, never authority) and the backend's own bodies and keys; undefined when the backend has none.
	 */
	journalNsBackend(): KeyedJournalNs | undefined {
		if (this.#journalNs) return this.#journalNs;
		const tree = this.#backend.journalNs?.();
		if (!tree) return undefined;
		this.#journalNs = {
			tree,
			presence: key => this.presenceSync(key),
			readStored: async key => {
				if (this.#deferredOpen) await this.pendingOpen();
				return (await this.#backend.readFull(key))?.text;
			},
			listStored: async scope => {
				if (this.#deferredOpen) await this.pendingOpen();
				const entries = await this.#backend.loadIndex(this.#backend.scopeReads ? scope : undefined);
				return Array.from(entries, entry => entry.path);
			},
			commit: (key, work) => this.commitJournalMutation(key, work),
		};
		return this.#journalNs;
	}

	/**
	 * A journal-ns mutation commit on `path` that a keyed tree adapter runs as its backend's own script: in `path`'s
	 * write order, after every backend write queued on it, with a new mtime; when it reports the size it committed,
	 * the local index takes it, as for a write of this store's own.
	 */
	async commitJournalMutation<T>(
		path: string,
		work: (mtimeMs: number) => Promise<{ readonly result: T; readonly size?: number }>,
	): Promise<T> {
		if (this.#deferredOpen) await this.pendingOpen();
		let committed: { readonly result: T; readonly size?: number } | undefined;
		await this.#inAsyncWriteOrder([path], async () => {
			if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
			const mtimeMs = this.#allocMtimeMs();
			// After every backend write queued on the path, as the work reads the body it commits after.
			await this.#enqueuePath(
				path,
				async () => {
					committed = await work(mtimeMs);
					if (committed.size === undefined) return false;
					this.#setIndex(path, committed.size, mtimeMs);
				},
				{ trackDrain: false },
			);
		});
		return committed!.result;
	}

	ensureDirSync(_dir: string): void {
		// Indexed backends are flat: directories are derived from key prefixes.
	}

	/**
	 * Wait until `path` has no backend operation queued and no asynchronous write holding a place in its write
	 * order; an operation queued meanwhile is waited for too. Reports no failure: that stays for the path's drain.
	 */
	protected async _settlePath(path: string): Promise<void> {
		for (;;) {
			const queued = this.#pathPending.get(path);
			const ordered = this.#asyncWriteTail.get(path);
			if (queued === undefined && ordered === undefined) return;
			await Promise.allSettled([queued, ordered]);
		}
	}

	/** Wait for what is queued on `path` now, not for an operation queued after this call. Reports no failure. */
	protected async _settleQueuedNow(path: string): Promise<void> {
		await Promise.allSettled([this.#pathPending.get(path), this.#asyncWriteTail.get(path)]);
	}

	/** The paths with a backend operation queued or an asynchronous write holding a place in their write order. */
	protected _pathsWithQueuedWrites(): string[] {
		return [...new Set([...this.#pathPending.keys(), ...this.#asyncWriteTail.keys()])];
	}

	/**
	 * What {@link drainSessions} waits for now, each with the key it is on: every queued write under one of
	 * `files`'s session trees. A subclass whose store has other work of a session's own (a lease release, say)
	 * adds it.
	 */
	protected _openWork(files: readonly string[]): Array<{ path: string; work: Promise<unknown> }> {
		const ours = keysOfSessions(files);
		return this._pathsWithQueuedWrites()
			.filter(ours)
			.map(path => ({ path, work: this._settleQueuedNow(path) }));
	}

	existsSync(path: string): boolean {
		this.#requireLoaded(path);
		return this.#index.has(path);
	}

	presenceSync(path: string): SessionStoragePresence {
		// The index answers only for a path it loaded; for any other it says so rather than
		// reporting the key empty. A loaded key the backend may be ahead of is still this store's
		// own answer: a caller that may not read a queued write as stored asks `defersSyncPublish`
		// and `existsConfirmedSync`, which this does not replace.
		if (!this.#pathLoaded(path)) return "unknown";
		return this.#index.has(path) ? "present" : "absent";
	}

	existsConfirmedSync(path: string): boolean {
		this.#requireLoaded(path);
		const frames = this.#pendingFrames.get(path);
		if (!frames) {
			const entry = this.#index.get(path);
			return entry !== undefined && !entry.unconfirmed;
		}
		// A removal in flight can delete the content before its op settles (Redis deletes the
		// file key before the metadata), so the path is unconfirmed until the removal settles.
		if (frames.some(frame => frame.removal)) return false;
		// The oldest live frame's previous entry is the last state the backend confirmed.
		const confirmed = frames[0]?.previous;
		return confirmed !== undefined && !confirmed.unconfirmed;
	}

	/**
	 * Resolve once the publishes queued for `path` have settled, rejecting when
	 * one failed. The path tail is installed synchronously by `#enqueuePaths`,
	 * so a caller confirming immediately after `writeTextSync` observes its own
	 * write rather than a later one.
	 *
	 * The caller takes that operation's lease fence refusal: it hears it here, and a session manager, the caller
	 * this exists for, republishes the entries elsewhere or stops. A refusal of a raw synchronous write that no
	 * caller confirms has no such owner, so it stays for the drains: before this, every fence refusal was dropped
	 * on that assumption, and a raw write's bytes were absent with no failure recorded, no drain reporting it and
	 * no line saying it.
	 */
	confirmWrites(path: string): Promise<void> {
		const queued = this.#awaitPath(path);
		this.#refusalsTaken.add(queued);
		return queued;
	}

	/**
	 * {@link SessionStorage.refusalPath}: the path this store recorded `error` under, for a caller that caught it
	 * from a drain of another path. A close that reads it names the session whose write was refused; without it,
	 * the store-wide hint of {@link drain} was reported under the closing session, which had refused nothing.
	 */
	refusalPath(error: unknown): string | undefined {
		return error instanceof Error ? this.#refusalPaths.get(error) : undefined;
	}

	/**
	 * {@link SessionStorage.waitForAppendAdmission}. A wait lasts while the
	 * lines that every path of this store has queued to append hold more than
	 * 64 MiB, each counted from when it queues until its backend write
	 * settles, either way; another store's queue never holds it. That is where
	 * turns start to wait, not a hard bound: a writer's appends never wait. A
	 * wait that lasts 10 s logs a warning once, with the bytes queued then
	 * (`Session append admission still waiting`); a wait that waited logs the
	 * bytes queued when it began and how long it took (`Session append
	 * admission waited`).
	 */
	waitForAppendAdmission(signal?: AbortSignal): Promise<void> | undefined {
		return this.#appendAdmission.wait(signal);
	}

	writeTextSync(path: string, content: string, options?: SessionStorageWriteOptions): void {
		this.#requireLoaded(path);
		this.#assertExpectedSize(path, options?.expectedSize);
		this.#queueFullWrite(
			path,
			this.#bodies.text(path, content),
			options?.expectedSize,
			options?.spendCost,
			options?.sessionId,
		);
	}

	/**
	 * Streaming {@link writeTextSync}: for a backend with a streamed write,
	 * reads `lines` once, into a temporary file, or, where the platform has no
	 * account ids, into compressed blocks in memory, and publishes the body
	 * from there, so it is never one string; when the spool cannot be used it
	 * streams the lines to the backend instead. For one without, publishes the
	 * joined lines (see {@link FullBodies.linesSync}).
	 */
	writeLinesSync(path: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void {
		this.#requireLoaded(path);
		this.#assertExpectedSize(path, options?.expectedSize);
		this.#queueFullWrite(
			path,
			this.#bodies.linesSync(path, lines),
			options?.expectedSize,
			options?.spendCost,
			options?.sessionId,
		);
	}

	/** Install `body` in the index and queue its publish, tracked by {@link drain}. */
	#queueFullWrite(
		path: string,
		body: FullBody,
		expectedSize: number | null | undefined,
		spendCost: number | undefined,
		sessionId: string | undefined,
	): void {
		const previous = this.#index.get(path);
		const mtimeMs = this.#allocMtimeMs();
		this.#setIndex(path, body.byteLength, mtimeMs);
		this.#pushFrame(path, { mtimeMs, previous });
		const write = this.#enqueuePath(
			path,
			() => body.publish(mtimeMs, expectedSize, undefined, spendCost, sessionId),
			{ trackDrain: true },
		);
		this.#trackFrame(path, mtimeMs, write);
		if (body.release) void write.then(body.release, body.release);
	}

	/**
	 * Set `path`'s title in the backend's metadata. The index takes only the
	 * update's time: readers read the title with the bytes, from the backend.
	 * With `options.expectedSize` the update is checked: the caller's size is
	 * what this store holds for the path, every write it queued before the
	 * call included, and the backend refuses the update when its stored size
	 * is not that one, or its stored header names another session than
	 * `options.sessionId`. When the store is open, the path loaded and no
	 * asynchronous write of it waits for its turn, the index is checked and the
	 * update queued in the same step, so no refresh and no later write of the
	 * caller comes between them. A checked update queues behind the path's last
	 * operation uncaught: a write of this store the backend refused (one that
	 * met another writer's bytes, of whatever length) refuses it too.
	 */
	async updateSessionTitle(
		path: string,
		title: SessionTitleUpdate,
		options?: SessionTitleWriteOptions,
	): Promise<void> {
		const expectedSize = options?.expectedSize;
		if (
			expectedSize !== undefined &&
			!this.#deferredOpen &&
			this.#pathLoaded(path) &&
			!this.#asyncWriteTail.has(path)
		) {
			await this.#queueTitleUpdate(path, title, options);
			return;
		}
		await this.#inAsyncWriteOrder([path], async () => {
			if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
			await this.#queueTitleUpdate(path, title, options);
		});
	}

	/**
	 * Queue the backend's update of `path`'s title, after checking the index against `options.expectedSize` when it
	 * is set (synchronously, before the first await), and settle the index frame with it.
	 */
	async #queueTitleUpdate(
		path: string,
		title: SessionTitleUpdate,
		options: SessionTitleWriteOptions | undefined,
	): Promise<void> {
		const expectedSize = options?.expectedSize;
		const previous = this.#index.get(path);
		if (!previous) throw enoent(path);
		if (expectedSize !== undefined) this.#assertExpectedSize(path, expectedSize);
		const mtimeMs = this.#allocMtimeMs();
		this.#index.set(path, { ...previous, mtimeMs });
		this.#pushFrame(path, { mtimeMs, previous });
		const pending = this.#enqueuePath(
			path,
			() => this.#backend.updateSessionTitle(path, title, mtimeMs, expectedSize, options?.sessionId),
			{ trackDrain: false, abortOnPredecessorFailure: expectedSize !== undefined },
		);
		this.#trackFrame(path, mtimeMs, pending);
		try {
			await pending;
		} catch (err) {
			throw toError(err);
		}
	}

	statSync(path: string): SessionStorageStat {
		this.#requireLoaded(path);
		const entry = this.#index.get(path);
		if (!entry) throw enoent(path);
		return {
			size: entry.size,
			mtimeMs: entry.mtimeMs,
			mtime: new Date(entry.mtimeMs),
		};
	}

	/** {@link SessionStorage.readStoredSize}: a fresh zero-byte window, or the stored whole read without a window API. */
	async readStoredSize(path: string): Promise<number> {
		if (!this.#backend.readFrom) return byteLength((await this.#readFull(path)).text);
		if (this.#deferredOpen) await this.pendingOpen();
		if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
		if (!this.#index.has(path)) throw enoent(path);
		await this.#awaitPath(path);
		const read = await this.#backend.readFrom(path, Number.MAX_SAFE_INTEGER, 0, {
			start: Number.MAX_SAFE_INTEGER,
			maxBytes: 0,
		});
		if (!read) throw enoent(path);
		return read.size;
	}

	/**
	 * The keys directly inside `dir` (or, for a pattern of more segments, as
	 * many directories below it) whose names match `pattern`, visiting only the
	 * entries of the directories it lists. `dir` must be loaded, by itself or
	 * with a directory above it.
	 */
	listFilesSync(dir: string, pattern: string): string[] {
		const resolvedDir = path.resolve(dir);
		if (!this.#dirLoaded(resolvedDir)) throw new SessionIndexScopeError(dir);
		const segments = pattern.split("/");
		const out: string[] = [];
		let visited = 0;
		const last = segments.length - 1;
		const visit = (current: string, depth: number): void => {
			if (depth === last) {
				for (const key of this.#index.filesIn(current) ?? []) {
					visited++;
					if (matchesGlobSegment(path.basename(key), segments[depth])) out.push(key);
				}
				return;
			}
			for (const name of this.#index.dirsIn(current)?.keys() ?? []) {
				visited++;
				if (matchesGlobSegment(name, segments[depth])) visit(path.join(current, name), depth + 1);
			}
		};
		visit(resolvedDir, 0);
		reportKeysVisited(visited);
		return out;
	}

	/** The names of the directories directly inside `dir` that hold a key, at any depth; `dir` must be loaded. */
	listDirsSync(dir: string): string[] {
		const resolvedDir = path.resolve(dir);
		if (!this.#dirLoaded(resolvedDir)) throw new SessionIndexScopeError(dir);
		const names = [...(this.#index.dirsIn(resolvedDir)?.keys() ?? [])];
		reportKeysVisited(names.length);
		return names;
	}

	/**
	 * {@link SessionStorage.listsNothingSync}: `dir` is loaded and neither listing has a key there to name. A store
	 * whose listings are not this class's (a subclass's, or a stand-in's) answers false.
	 */
	listsNothingSync(dir: string): boolean {
		if (
			this.listFilesSync !== IndexedSessionStorage.prototype.listFilesSync ||
			this.listDirsSync !== IndexedSessionStorage.prototype.listDirsSync
		) {
			return false;
		}
		const resolvedDir = path.resolve(dir);
		return (
			this.#dirLoaded(resolvedDir) &&
			!this.#index.filesIn(resolvedDir)?.size &&
			!this.#index.dirsIn(resolvedDir)?.size
		);
	}

	/** {@link SessionStorage.listPrefixSync}: the loaded keys directly in `prefix`'s directory whose names start with its last segment. */
	listPrefixSync(prefix: string): string[] {
		if (!this.#prefixLoaded(prefix)) throw new SessionIndexScopeError(prefix);
		const name = path.basename(prefix);
		const out: string[] = [];
		let visited = 0;
		for (const key of this.#index.filesIn(path.resolve(path.dirname(prefix))) ?? []) {
			visited++;
			if (path.basename(key).startsWith(name)) out.push(key);
		}
		reportKeysVisited(visited);
		return out;
	}

	/** {@link SessionStorage.listUnderSync}: the loaded keys that start with `prefix`, whose names match `pattern`. */
	listUnderSync(prefix: string, pattern: string): string[] {
		if (!this.#prefixLoaded(prefix)) throw new SessionIndexScopeError(prefix);
		return this.#keysWithPrefix(prefix, reportKeysVisited).filter(key =>
			matchesGlobSegment(path.basename(key), pattern),
		);
	}

	trackTranscriptIndex(dir: string): ((registeredPaths: ReadonlySet<string>) => boolean) | undefined {
		const resolved = path.resolve(dir);
		if (this.#backend.scopeReads !== "range" || !this.#dirLoaded(resolved)) return undefined;
		const prefix = artifactsKeyPrefix(resolved);
		const before = new Map<string, IndexEntry>();
		const keys = this.#index.keysUnder(resolved);
		reportKeysVisited(keys.length);
		for (const key of keys) {
			if (!key.endsWith(".jsonl")) continue;
			const entry = this.#index.get(key);
			// Refresh reads the canonical range, not another spelling for a key.
			if (!entry || entry.unconfirmed || !key.startsWith(prefix)) return undefined;
			before.set(key, entry);
		}
		return registeredPaths => {
			let count = 0;
			const currentKeys = this.#index.keysUnder(resolved);
			reportKeysVisited(currentKeys.length);
			for (const key of currentKeys) {
				if (!key.endsWith(".jsonl")) continue;
				const old = before.get(key);
				const current = this.#index.get(key);
				if (
					!old ||
					!current ||
					current.unconfirmed ||
					(!registeredPaths.has(key) && (current.size !== old.size || current.mtimeMs !== old.mtimeMs))
				) {
					return false;
				}
				count++;
			}
			return count === before.size;
		};
	}

	/** Every key the store holds; only after a whole load ({@link refresh} without a scope). */
	listAllSync(): string[] {
		if (!this.#loadedAll) throw new SessionIndexScopeError(undefined);
		return [...this.#index.keys()];
	}

	/**
	 * {@link SessionStorage.readSpend}: the backend's summaries of `paths`, read from the store as it holds them now
	 * (a write of this storage still queued is not there yet). A backend that keeps none reads every path it holds as
	 * unknown.
	 */
	async readSpend(paths: readonly string[]): Promise<Map<string, number | undefined>> {
		if (this.#deferredOpen) await this.pendingOpen();
		if (this.#backend.readSpend) return this.#backend.readSpend(paths);
		await this.#loadPaths(paths);
		return new Map(paths.filter(file => this.#index.has(file)).map(file => [file, undefined]));
	}

	/**
	 * {@link SessionStorage.findPathsById}, as the backend's id table answers
	 * it. Each file it names is loaded into this storage's index by its key,
	 * with the size and time the same read gave, so a file another process
	 * committed since the last {@link refresh} reads like any other and a
	 * synchronous call on it answers. As in a refresh ({@link #merge}), a path
	 * this storage has a write in flight for, or changed while the read ran (an
	 * unlink, an append), keeps its local entry.
	 */
	async findPathsById(id: string): Promise<SessionStorageIndexEntry[] | undefined> {
		if (this.#deferredOpen) await this.pendingOpen();
		return this.#loadFound(() => this.#backend.findPathsById?.(id));
	}

	/** {@link SessionStorage.findPathsByIdPrefix}, as the backend's id table answers it, each file loaded as {@link findPathsById} loads it. */
	async findPathsByIdPrefix(prefix: string): Promise<SessionStorageIndexEntry[] | undefined> {
		if (this.#deferredOpen) await this.pendingOpen();
		return this.#loadFound(() => this.#backend.findPathsByIdPrefix?.(prefix));
	}

	/**
	 * {@link SessionStorage.refreshAndFindPathsById}: {@link refresh} of `scope` whose one backend read, `withIds`,
	 * also finds the id's files ({@link SessionStorageBackend.loadIndexAndFindPathsById}): the scope merges as a
	 * refresh merges it, and each file found is loaded by its key, as {@link findPathsById} loads it.
	 */
	async #refreshAndFindPathsById(
		scope: SessionStorageScope,
		withIds: (
			scope: SessionStorageBackendScope,
			fallbackPrefixes: readonly string[],
		) => Promise<SessionStorageScopeWithIds>,
		fallbackDirs: readonly string[],
	): Promise<SessionStorageIndexEntry[] | undefined> {
		if (this.#deferredOpen) await this.pendingOpen();
		return this.#loadIndex(scope, withIds, fallbackDirs);
	}

	/**
	 * The files an id read found, each merged into the index and loaded by its key. A refresh whose read began
	 * before this one keeps each entry: its read may predate the file.
	 */
	async #loadFound(
		read: () => Promise<SessionStorageIndexEntry[] | undefined> | undefined,
	): Promise<SessionStorageIndexEntry[] | undefined> {
		return await this.#merge(
			async () => read(),
			() => [],
			found => {
				for (const row of found) {
					if (!this.#loadedAll) this.#loadedPaths.add(row.path);
					this.#touch(row.path);
				}
			},
		);
	}

	/** Hold each file an id read found as loaded by its key, and keep its entry in every refresh whose read began before. */
	#recordFound(found: readonly SessionStorageIndexEntry[]): void {
		for (const row of found) {
			if (!this.#loadedAll) this.#loadedPaths.add(row.path);
			this.#touch(row.path);
		}
	}

	/**
	 * Run `read`, a backend read of `path` that also gives the path's stored row (`null` when the store holds no
	 * session there), as a {@link refresh} of `paths: [path]` merges its rows: the view takes the row, or drops the
	 * path, unless this storage has a write of it in flight or makes one while the read runs, and holds the path as
	 * loaded by its key, recorded in the merge's turn ({@link #merge}).
	 */
	async #refreshFromRead(path: string, read: () => Promise<SessionStorageIndexEntry | null>): Promise<void> {
		await this.#merge(
			async () => {
				const row = await read();
				return row ? [row] : [];
			},
			() => [path],
			() => {
				if (!this.#loadedAll) this.#loadedPaths.add(path);
			},
		);
	}

	/**
	 * {@link SessionStorage.readTextRefreshing}, as stored: {@link readText} of `path` with its `"stored"` view, from
	 * the backend whether or not the view holds it, after this storage's own queued writes of it, whose read also
	 * gives the session's stored size and time ({@link SessionStorageBackend.readsStoredRows}), which the view takes:
	 * the stored byte length, never the length of the text decoded from it. With `maxBytes`, `undefined` for a session
	 * of that many bytes or more, whose row the view takes.
	 */
	async #readTextRefreshing(path: string): Promise<SessionStorageFullRead>;
	async #readTextRefreshing(path: string, maxBytes: number): Promise<SessionStorageFullRead | undefined>;
	async #readTextRefreshing(path: string, maxBytes?: number): Promise<SessionStorageFullRead | undefined> {
		if (this.#deferredOpen) await this.pendingOpen();
		await this.#awaitPath(path);
		// The read the merge below runs.
		const fresh: { read?: SessionStorageFullRead | { size: number; mtimeMs: number } | null } = {};
		await this.#refreshFromRead(path, async () => {
			const read =
				maxBytes === undefined
					? await this.#backend.readFull(path)
					: await this.#backend.readFullCapped!(path, maxBytes);
			fresh.read = read;
			if (!read) return null;
			const { size, mtimeMs } = read;
			if (mtimeMs === undefined) {
				throw new Error(`The session store's full read of ${path} returned no stored time`);
			}
			if (size === undefined) {
				throw new Error(`The session store's full read of ${path} returned no stored size`);
			}
			return { path, size, mtimeMs };
		});
		const read = fresh.read;
		if (!read) throw enoent(path);
		if (!("text" in read)) return undefined;
		return { text: read.text, title: read.title, ...(read.cover ? { cover: read.cover } : {}) };
	}

	/**
	 * {@link SessionStorage.readChunksRefreshing}, as stored: {@link readChunks} of `path` from its start with its
	 * `"stored"` view, from the backend whether or not the view holds it, after this storage's own queued writes of
	 * it; the start record of the backend's read gives the session's stored size and time
	 * ({@link SessionStorageBackend.readsStoredRows}), which the view takes before the start record is yielded.
	 */
	async *#readChunksRefreshing(path: string): AsyncGenerator<SessionStorageChunk> {
		if (this.#deferredOpen) await this.pendingOpen();
		await this.#awaitPath(path);
		const chunks = this.#backendChunks(path, 0)[Symbol.asyncIterator]();
		try {
			// The start record the merge below reads.
			const fresh: { start?: SessionStorageChunksStart } = {};
			await this.#refreshFromRead(path, async () => {
				let first: IteratorResult<SessionStorageChunk>;
				try {
					first = await chunks.next();
				} catch (err) {
					// The store holds no session there: the merge drops the path.
					if (isEnoent(err)) return null;
					throw err;
				}
				if (first.done || first.value instanceof Uint8Array || !first.value.stored) {
					throw new Error(`The session store's chunked read of ${path} began with no stored size and time`);
				}
				fresh.start = first.value;
				return { path, ...first.value.stored };
			});
			const start = fresh.start;
			if (!start) throw enoent(path);
			yield* resumedChunks(start, chunks);
		} finally {
			// A consumer that stops early closes the backend's read too.
			await chunks.return?.();
		}
	}

	/** Whether the store holds `path`, read by its key first when it is not loaded. */
	async exists(path: string): Promise<boolean> {
		if (this.#deferredOpen) await this.pendingOpen();
		if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
		return this.#index.has(path);
	}

	/**
	 * The display text, with the title slot laid over the stored head, or, with
	 * view `"stored"`, the stored text and its title metadata from the same read.
	 * Both views use this whole-read boundary so wrappers see session loads too.
	 */
	readText(path: string): Promise<string>;
	readText(path: string, view: "stored"): Promise<string | SessionStorageFullRead>;
	async readText(path: string, view?: "stored"): Promise<string | SessionStorageFullRead> {
		const read = await this.#readFull(path);
		if (view === "stored") return read;
		return read.title ? overlayTitleSlotContent(read.text, read.title) : read.text;
	}

	/** The backend's whole read, the text as stored and its title metadata, shared by both whole-text views. */
	async #readFull(path: string): Promise<SessionStorageFullRead> {
		if (this.#deferredOpen) await this.pendingOpen();
		if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
		if (!this.#index.has(path)) throw enoent(path);
		await this.#awaitPath(path);
		const read = await this.#backend.readFull(path);
		if (read === null) throw enoent(path);
		return read;
	}

	/**
	 * The text's first `prefixBytes` and last `suffixBytes`, with the title
	 * slot the read's own title makes laid over the prefix
	 * ({@link overlayTitleSlotPrefix}); the suffix is the stored one.
	 */
	async readTextSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
		keepBom = false,
	): Promise<[string, string]> {
		const prefixLimit = normalizeByteLimit(prefixBytes);
		const [prefix, suffix, title] = await this.#readSlices(
			path,
			prefixLimit,
			normalizeByteLimit(suffixBytes),
			keepBom,
		);
		return [title ? overlayTitleSlotPrefix(prefix, prefixLimit, title) : prefix, suffix];
	}

	/**
	 * {@link SessionStorage.readStoredSlices}: the stored head, its leading
	 * U+FEFF kept, and the stored suffix, with the title {@link readTextSlices}
	 * lays over that head, all from the backend's one read.
	 */
	readStoredSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
	): Promise<[head: string, tail: string, title: SessionStorageReadTitle]> {
		return this.#readSlices(path, normalizeByteLimit(prefixBytes), normalizeByteLimit(suffixBytes), true);
	}

	/** The backend's read of the stored windows, in whole byte counts, and the title metadata it read with them. */
	async #readSlices(
		path: string,
		prefixLimit: number,
		suffixLimit: number,
		keepBom: boolean,
	): Promise<[prefix: string, suffix: string, title: SessionStorageReadTitle]> {
		if (this.#deferredOpen) await this.pendingOpen();
		if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
		if (!this.#index.has(path)) throw enoent(path);
		if (prefixLimit === 0 && suffixLimit === 0) return ["", "", undefined];
		await this.#awaitPath(path);
		return this.#backend.readSlices(path, prefixLimit, suffixLimit, keepBom);
	}

	/**
	 * {@link SessionStorage.readTextHeads}: the first `prefixBytes` of each of `paths` the store holds, with the
	 * title slot each read's own title makes laid over it, as {@link readTextSlices} reads a head. A backend with
	 * {@link SessionStorageBackend.readHeads} can read them together (SQL, one statement per 100 paths);
	 * other backends read {@link SessionStorageBackend.readSlices} each. A path the store does not hold is left out.
	 */
	readTextHeads(paths: readonly string[], prefixBytes: number): Promise<Map<string, string>> {
		return this.#readHeads(paths, prefixBytes, false);
	}

	/** Physical heads for strict header checks, with a leading U+FEFF kept and no title overlay. */
	readStoredHeads(paths: readonly string[], prefixBytes: number): Promise<Map<string, string>> {
		return this.#readHeads(paths, prefixBytes, true);
	}

	/** Both head views share path loading, bounded reads and per-file error handling. */
	async #readHeads(paths: readonly string[], prefixBytes: number, stored: boolean): Promise<Map<string, string>> {
		if (this.#deferredOpen) await this.pendingOpen();
		await this.#loadPaths(paths);
		const held = uniquePaths(paths).filter(file => this.#index.has(file));
		const prefixLimit = normalizeByteLimit(prefixBytes);
		const heads = new Map<string, string>();
		if (prefixLimit === 0) {
			for (const file of held) heads.set(file, "");
			return heads;
		}
		await Promise.all(held.map(file => this.#awaitPath(file)));
		let read: Map<string, { head: string; title: SessionStorageReadTitle }>;
		const readHeads = stored ? this.#backend.readStoredHeads : this.#backend.readHeads;
		if (readHeads) {
			read = held.length > 0 ? await readHeads.call(this.#backend, held, prefixLimit) : new Map();
		} else {
			const { results } = await mapWithConcurrencyLimitAllSettled(held, 16, async file => {
				try {
					const [head, , title] = await this.#backend.readSlices(file, prefixLimit, 0, stored);
					return { head, title };
				} catch (err) {
					if (!isEnoent(err)) throw err;
					return undefined;
				}
			});
			read = new Map();
			for (let i = 0; i < held.length; i++) {
				const result = results[i];
				if (result?.status === "rejected") throw result.reason;
				if (result?.status === "fulfilled" && result.value !== undefined) read.set(held[i], result.value);
			}
		}
		for (const [file, { head, title }] of read) {
			heads.set(file, !stored && title ? overlayTitleSlotPrefix(head, prefixLimit, title) : head);
		}
		return heads;
	}

	/**
	 * The text from byte `offset`, at most `maxBytes` of it, and the size the
	 * read saw: the window {@link byteWindow} cuts from the bytes
	 * {@link readText} reads, and their size. Both come from the backend's read,
	 * not this storage's index, so an append another process made since the
	 * index loaded is read too. The title slot the read's title makes stands for
	 * the first {@link SESSION_TITLE_SLOT_BYTES} stored bytes, and for the whole
	 * of a shorter body, so with a title the size is never less than the slot's.
	 *
	 * Each read keeps the answers it has always given to whole numbers, and
	 * makes any other offset or limit whole by {@link byteLimit}'s rule before
	 * it reads: without the backend's `readFrom`, a whole read counts a negative
	 * offset from the end and decodes the window as it is; with it, an untitled
	 * read takes the window the backend's own byte positions place from the
	 * offset, and a titled read takes a negative offset as byte 0. Each keeps
	 * a U+FEFF that starts the window: the text's own character, not a byte
	 * order mark.
	 */
	async readTextFrom(path: string, offset: number, maxBytes?: number): Promise<{ text: string; size: number }> {
		if (this.#deferredOpen) await this.pendingOpen();
		if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
		if (!this.#index.has(path)) throw enoent(path);
		await this.#awaitPath(path);
		if (!this.#backend.readFrom) {
			const read = await this.#backend.readFull(path);
			if (read === null) throw enoent(path);
			const bytes = Buffer.from(read.title ? overlayTitleSlotContent(read.text, read.title) : read.text, "utf-8");
			const { start, end } = byteWindow(offset, maxBytes, bytes.length);
			return { text: bytes.toString("utf-8", start, end), size: bytes.length };
		}
		// The stored bytes a titled window can cover, whatever the session's size: the title slot needs none of them.
		const stored = byteWindow(offset, maxBytes, Number.POSITIVE_INFINITY, "from-start");
		const read = await this.#backend.readFrom(
			path,
			byteOffset(offset),
			maxBytes === undefined ? undefined : byteLimit(maxBytes),
			{
				start: stored.start,
				maxBytes: stored.end === Number.POSITIVE_INFINITY ? undefined : stored.end - stored.start,
			},
		);
		if (!read) throw enoent(path);
		if (!read.title) return { text: utf8DecoderKeepingBom.decode(read.bytes), size: read.size };
		const size = Math.max(read.size, SESSION_TITLE_SLOT_BYTES);
		const { start, end } = byteWindow(offset, maxBytes, size, "from-start");
		const titled = titledWindow(read.bytes, stored.start, start, end, read.title);
		return { text: utf8DecoderKeepingBom.decode(titled), size };
	}

	/**
	 * {@link readChunks}: the backend's chunks from `fromByte`, with the title
	 * slot the read's own title makes laid over a read that starts inside it.
	 */
	async *#readChunks(path: string, fromByte: number): AsyncGenerator<Uint8Array> {
		await this.#prepareChunkRead(path);
		const start = Math.max(0, fromByte);
		yield* titledChunks(this.#backendChunks(path, start), start);
	}

	/**
	 * {@link readChunks} with the `"stored"` view: the backend's start record, then its stored bytes from
	 * `fromByte`, at most `maxBytes` of them, made whole here. The backend's read takes the limit and, when it
	 * keeps to it, fetches no more; {@link storedChunksWithin} cuts the bytes one that ignores it yields past it
	 * (see {@link SessionStorageBackend.readChunks}). Without a limit, the backend's read as it is, its start record
	 * asked for `headBytes` of the head when given ({@link readChunksWithHead}).
	 */
	async *#readStoredChunks(
		path: string,
		fromByte: number,
		maxBytes: number | undefined,
		headBytes?: number,
	): AsyncGenerator<SessionStorageChunk> {
		await this.#prepareChunkRead(path);
		const start = Math.max(0, fromByte);
		if (maxBytes === undefined) {
			yield* this.#backend.readChunks!(path, start, undefined, headBytes);
			return;
		}
		const limit = byteLimit(maxBytes);
		yield* storedChunksWithin(this.#backendChunks(path, start, limit), limit);
	}

	/** Finish a deferred open and queued writes before either view starts reading backend chunks. */
	async #prepareChunkRead(path: string): Promise<void> {
		if (this.#deferredOpen) await this.pendingOpen();
		if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
		if (!this.#index.has(path)) throw enoent(path);
		await this.#awaitPath(path);
	}

	/**
	 * The backend's chunked read from `fromByte`, asked for at most `maxBytes` bytes when given (a backend that
	 * ignores the limit reads on), from a backend that advertised chunked reads in the constructor: the start
	 * record, then the stored bytes.
	 */
	#backendChunks(path: string, fromByte: number, maxBytes?: number): AsyncIterable<SessionStorageChunk> {
		return this.#backend.readChunks!(path, fromByte, maxBytes);
	}

	/**
	 * Bytes for read-back verification, as they are stored, without the title:
	 * chunked by the backend or encoded from a whole read. Neither is read past
	 * the first chunk that exceeds the intended size: the stored body differs
	 * from it once it does.
	 */
	async *#storedChunks(path: string, maxBytes: number): AsyncGenerator<Uint8Array> {
		let chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
		if (this.#backend.readChunks) {
			chunks = storedChunks(this.#backendChunks(path, 0));
		} else {
			const read = await this.#backend.readFull(path);
			if (read === null) throw enoent(path);
			chunks = encodeLines([read.text], true);
		}
		let bytes = 0;
		for await (const chunk of chunks) {
			bytes += chunk.byteLength;
			yield chunk;
			if (bytes > maxBytes) return;
		}
	}

	async scanLines(path: string, visit: (line: string) => boolean): Promise<void> {
		// A backend without chunked reads is read whole once, as readText reads it.
		const chunks = this.#backend.readChunks
			? this.#readChunks(path, 0)
			: [Buffer.from(await this.readText(path), "utf-8")];
		// Each line decodes on its own; only the first, the start of the text, drops a byte order mark.
		const rest = new TextDecoder("utf-8", { ignoreBOM: true });
		let decoder = new TextDecoder();
		const lines = new ConcatSink();
		for await (const chunk of chunks) {
			for (const line of lines.appendAndFlushLines(chunk)) {
				if (visit(decoder.decode(line))) return;
				decoder = rest;
			}
		}
		// The text after the last newline, "" when the file ends with one, as `split("\n")` yields it.
		visit(decoder.decode(lines.flush()));
	}

	async writeText(path: string, content: string): Promise<void> {
		await this.#inAsyncWriteOrder([path], async () => {
			if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
			const previous = this.#index.get(path);
			const mtimeMs = this.#allocMtimeMs();
			const title = titleUpdateFromSlot(parseTitleSlotFromContent(content));
			this.#setIndex(path, byteLength(content), mtimeMs);
			this.#pushFrame(path, { mtimeMs, previous });
			const pending = this.#enqueuePath(path, () => this.#backend.writeFull(path, content, mtimeMs, title), {
				trackDrain: false,
			});
			this.#trackFrame(path, mtimeMs, pending);
			await pending;
		});
	}

	async writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if ((options?.expectedBody || options?.expectedAncestors?.length) && !this.comparesSessionBody) {
			throw new Error("This session storage cannot compare bodies when publishing a replacement");
		}
		await this.#publishAtomic(path, options, () =>
			this.#bodies.text(path, content, options?.expectedBody, options?.expectedAncestors),
		);
	}

	/**
	 * Streaming {@link writeTextAtomic}: for a backend with a streamed write,
	 * spools `lines` to a temporary file through asynchronous writes and
	 * publishes it from there, and after a failed publish compares the stored
	 * bytes with the spool by size and SHA-256; when the spool cannot be used
	 * it streams the lines to the backend instead. For one without, publishes
	 * the joined lines (see {@link FullBodies.lines}).
	 */
	async writeLinesAtomic(path: string, lines: Iterable<string>, options?: WriteTextAtomicOptions): Promise<void> {
		if (options?.expectedBody || options?.expectedAncestors?.length) {
			return this.writeTextAtomic(path, Array.from(lines).join(""), options);
		}
		await this.#publishAtomic(path, options, () => this.#bodies.lines(path, lines));
	}

	/**
	 * Publish the body `prepare` makes once the guards pass, then settle the
	 * optimistic index frame: a failed publish whose body the backend holds
	 * anyway counts as landed, unless the store refused it as a conflict, it
	 * must find the path empty (an exclusive create), or it checks a body or
	 * ancestors (a carry's fenced publish). The write takes
	 * its place among the path's
	 * asynchronous writes when it is called ({@link #reserveAsyncWrite}) and
	 * prepares its body at once, while the writes called before it settle; a
	 * write called after it waits until it has settled (its publish and any
	 * read-back, or its failed preparation) and so have the writes called
	 * before it. A synchronous write (`writeTextSync`, a writer's append)
	 * still queues at once, ahead of the publish, since it sets the index at
	 * once. A body prepared at once adds no turn before the index takes it, as
	 * one prepared off the event loop must.
	 */
	async #publishAtomic(
		path: string,
		options: WriteTextAtomicOptions | undefined,
		prepare: () => FullBody | Promise<FullBody>,
	): Promise<void> {
		// The place in the path's write order is taken before anything this write awaits, the store's deferred
		// open among it: a write still inside that open has queued nothing, so a scan of the queued writes
		// (`_pathsWithQueuedWrites`, which a close's drain of its sessions reads) would not see it.
		const reservation = this.#reserveAsyncWrite([path]);
		// Awaited once the body is prepared. A preparation that fails leaves it unawaited, and a failure of what
		// it waits for belongs to that operation's caller, not to an unhandled rejection here.
		reservation.turn.catch(() => {});
		let body: FullBody | undefined;
		try {
			if (this.#deferredOpen) await this.pendingOpen();
			const commitGuard = options?.commitGuard;
			if (commitGuard && !commitGuard()) return;
			const prepared = prepare();
			const ready = prepared instanceof Promise ? await prepared : prepared;
			body = ready;
			await reservation.turn;
			// The size check and the frame below read the path's entry: load it first when it is not loaded.
			if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
			// A concurrent flushSync (writeTextSync) may have taken over while the
			// body was prepared or the earlier writes settled, and bumped the epoch.
			// Re-check before touching the index or enqueueing the backend publish.
			if (commitGuard && !commitGuard()) return;
			this.#assertExpectedSize(path, options?.expectedSize);
			const previous = this.#index.get(path);
			const mtimeMs = this.#allocMtimeMs();
			this.#setIndex(path, ready.byteLength, mtimeMs);
			this.#pushFrame(path, { mtimeMs, previous });
			// Set when the commit guard refuses the publish, which then writes nothing.
			let refused = false;
			const mayPublish =
				commitGuard &&
				(() => {
					if (commitGuard()) return true;
					// Do not restore over a newer optimistic entry.
					const current = this.#index.get(path);
					if (current?.mtimeMs === mtimeMs) this.#restoreIndex(path, previous);
					this.#abandonFrame(path, mtimeMs);
					refused = true;
					return false;
				});
			try {
				await this.#enqueuePath(
					path,
					async () => {
						await ready.publish(
							mtimeMs,
							options?.expectedSize,
							mayPublish,
							options?.spendCost,
							options?.sessionId,
						);
						if (refused) return false;
					},
					{ trackDrain: false },
				);
				this.#dropFrame(path, mtimeMs);
			} catch (err) {
				const error = toError(err);
				try {
					// A write that landed and lost only its acknowledgement is not a failure: the stored text is
					// this body, so a publish whose failure leaves its outcome unknown reads the body back. A
					// session's full rewrite, checked against a size (`expectedSize`), is one. Three kinds of publish
					// do not read back. One the store refused (`SessionWriteConflictError`: its condition, a size or
					// `null` for "must hold nothing", was not met) stored nothing, so a matching body there is
					// another writer's, and the caller is told so. An exclusive create (`expectedSize: null`) asks
					// whether *this* launch made the path, and a refusal whose answer was lost reaches here as a
					// transport error while another launch's identical header sits there: `createWithSessionId`
					// and `createUncopiedMark` rest their ownership on this answer. And a fenced publish that checks
					// a body or ancestors (`expectedBody`, `expectedAncestors`) asks whether *this* write is the one
					// that stored it, which a matching body cannot answer, since another writer of the same journal
					// may have stored it: a carry rests its ownership of a destination on this answer
					// (`placeCarriedTranscript`).
					if (
						!(error instanceof SessionWriteConflictError) &&
						options?.expectedSize !== null &&
						options?.expectedBody === undefined &&
						!options?.expectedAncestors?.length &&
						(await ready.isStored())
					) {
						this.#dropFrame(path, mtimeMs);
						return;
					}
				} catch {
					// Preserve the original write failure; verification was unavailable.
				}
				this.#failFrame(path, mtimeMs);
				throw error;
			}
		} finally {
			reservation.release();
			body?.release?.();
		}
	}

	rename(src: string, dst: string): Promise<void> {
		return this.#rename(src, dst, false);
	}

	/**
	 * {@link rename} that never replaces: a `dst` in this store's view, or one
	 * another client committed to the shared store, makes it reject with
	 * `EEXIST` naming `dst`, and neither path changes.
	 */
	renameNoReplace(src: string, dst: string): Promise<void> {
		return this.#rename(src, dst, true);
	}

	async #rename(src: string, dst: string, noReplace: boolean): Promise<void> {
		// Both paths take their places at once: a write to either called after the rename lands after it.
		await this.#inAsyncWriteOrder([src, dst], async () => {
			if (!this.#pathLoaded(src) || !this.#pathLoaded(dst)) await this.#loadPaths([src, dst]);
			const entry = this.#index.get(src);
			if (!entry) throw enoent(src);
			if (src === dst) {
				await this.#enqueuePath(src, () => this.#backend.move(src, dst, entry.mtimeMs), { trackDrain: false });
				return;
			}
			const dstPrevious = this.#index.get(dst);
			if (noReplace && dstPrevious) throw eexist(dst);
			this.#index.delete(src);
			this.#index.set(dst, { ...entry });
			this.#pushFrame(src, { mtimeMs: entry.mtimeMs, previous: entry, removal: true });
			this.#pushFrame(dst, { mtimeMs: entry.mtimeMs, previous: dstPrevious });
			try {
				await this.#enqueuePaths([src, dst], () => this.#backend.move(src, dst, entry.mtimeMs, noReplace), {
					trackDrain: false,
				});
				this.#dropFrame(src, entry.mtimeMs);
				this.#dropFrame(dst, entry.mtimeMs);
			} catch (err) {
				this.#failFrame(src, entry.mtimeMs);
				this.#failFrame(dst, entry.mtimeMs);
				throw toError(err);
			}
		});
	}

	async unlink(path: string): Promise<void> {
		await this.#inAsyncWriteOrder([path], async () => {
			if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
			const previous = this.#index.get(path);
			if (!previous) throw enoent(path);
			this.#index.delete(path);
			this.#pushFrame(path, { mtimeMs: previous.mtimeMs, previous, removal: true });
			try {
				await this.#enqueuePath(path, () => this.#backend.remove([path]), { trackDrain: false });
				this.#dropFrame(path, previous.mtimeMs);
			} catch (err) {
				this.#failFrame(path, previous.mtimeMs);
				throw toError(err);
			}
		});
	}

	async deleteSessionWithArtifacts(sessionPath: string): Promise<void> {
		// The artifact keys can be named only once the index is open, so this is the one write path that must
		// wait for the open before it reserves them. The session key's place is taken first all the same: a
		// delete that has reserved nothing is invisible to a close's scan, which then returns while it is in
		// flight. The place is given up in the same turn as the real reservation below, so the path is never
		// quiet in between.
		const reserved = this.#reserveAsyncWrite([sessionPath]);
		// Awaited inside the body, once the open has run. See #publishAtomic on why this rejection belongs to no
		// caller here.
		reserved.turn.catch(() => {});
		try {
			await this.#deleteSessionWithArtifacts(sessionPath, reserved);
		} finally {
			reserved.release();
		}
	}

	async #deleteSessionWithArtifacts(sessionPath: string, reserved: AsyncWriteReservation): Promise<void> {
		if (this.#deferredOpen) await this.pendingOpen();
		const artifactsDir = sessionPath.slice(0, -6);
		const prefix = artifactsDir.endsWith("/") ? artifactsDir : `${artifactsDir}/`;
		// The keys spelled under the session key's own stem, as the delete has always selected them (by the raw
		// prefix the backend's range delete takes, never by another spelling of the directory or the directory they
		// resolve to): a key of another spelling (`target.jsonl`, `./target.jsonl`, the absolute key) stays.
		const sessionPaths = (): string[] => [sessionPath, ...this.#keysWithPrefix(prefix)];
		// The session and the artifacts indexed now take their places at once. The placeholder goes in the same
		// turn, after this call has reserved them: #reserveAsyncWrite reads the path's tail synchronously, so it
		// chains behind the placeholder rather than waiting for it.
		// The artifact keys, which only the open index can name, take their places beside the session key's. The
		// session key's own place is the one this call took before the open: giving it up to take another leaves
		// the path quiet for a turn, and a close's scan that looks in that turn returns while the delete is in
		// flight. This is why the work runs IN the first reservation rather than behind a second one.
		const artifacts = this.#reserveAsyncWrite(this.#keysWithPrefix(prefix));
		artifacts.turn.catch(() => {});
		const ordered = (async () => {
			await reserved.turn;
			await artifacts.turn;
			// The refresh captures rows committed so far. SQL, and Redis with a done
			// path index, also remove directory rows found when deletion takes its
			// locks. Redis without a done index removes only the captured paths.
			await this.refresh({ prefixes: [prefix], paths: [sessionPath] });
			const sessionEntry = this.#index.get(sessionPath);
			if (!sessionEntry) throw enoent(sessionPath);

			// An artifact indexed since the call is removed too, once what is queued on it settles.
			const paths = sessionPaths();
			for (const path of paths) await this.#awaitPath(path);

			const previous = new Map<string, IndexEntry>();
			for (const path of paths) {
				const entry = this.#index.get(path);
				if (entry) previous.set(path, entry);
				this.#index.delete(path);
			}
			for (const [path, entry] of previous) {
				this.#pushFrame(path, { mtimeMs: sessionEntry.mtimeMs, previous: entry, removal: true });
			}

			try {
				await this.#enqueuePaths(paths, () => this.#backend.remove(paths, prefix), { trackDrain: false });
				for (const [path] of previous) this.#dropFrame(path, sessionEntry.mtimeMs);
			} catch (err) {
				// A failed removal restores every index entry, even when the backend
				// already deleted the content (the reply was lost): the session
				// stays present but unconfirmed, and an append extends whatever the
				// backend holds.
				for (const [path] of previous) this.#failFrame(path, sessionEntry.mtimeMs);
				throw toError(err);
			}
			// Tool artifacts and sidecars stay on local disk whatever holds the
			// transcripts, so removing the session removes them as the file
			// backend's delete does.
			try {
				await fs.promises.rm(artifactsDir, { recursive: true, force: true });
			} catch (err) {
				const error = toError(err);
				throw new Error(
					`Session deleted but failed to remove artifacts directory ${artifactsDir}: ${error.message}`,
					{
						cause: error,
					},
				);
			}
		})();
		try {
			await ordered;
		} finally {
			artifacts.release();
		}
	}

	/** A writer of `path`, which must be loaded: a truncate or an append extends the size the index holds. */
	openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }): SessionStorageWriter {
		this.#requireLoaded(path);
		const writer = new IndexedSessionStorageWriter(this, path, options);
		this.#writers.add(writer);
		return writer;
	}

	_writerClosed(writer: IndexedSessionStorageWriter): void {
		this.#writers.delete(writer);
		this._evictReleasedPath(writer.path);
	}

	_truncateForWriter(path: string): number {
		const mtimeMs = this.#allocMtimeMs();
		this.#pushFrame(path, { mtimeMs, previous: this.#index.get(path) });
		this.#setIndex(path, 0, mtimeMs);
		return mtimeMs;
	}

	_queueTruncate(path: string, mtimeMs: number, getError?: () => Error | undefined): Promise<void> {
		const tracked = this.#enqueuePath(
			path,
			async () => {
				const error = getError?.();
				if (error) throw error;
				await this.#backend.truncate(path, mtimeMs);
			},
			// The writer that queued it takes a fence refusal: it keeps the error and raises it again.
			{ trackDrain: true, refusalOwned: true },
		);
		this.#trackFrame(path, mtimeMs, tracked);
		return tracked;
	}

	_appendForWriter(path: string, line: string): IndexAppend {
		const mtimeMs = this.#allocMtimeMs();
		const previous = this.#index.get(path);
		const size = (previous?.size ?? 0) + byteLength(line);
		this.#setIndex(path, size, mtimeMs, previous);
		return { mtimeMs, previous };
	}

	/**
	 * Queue the publish of `line` on `path`: it joins the path's batch still
	 * gathering lines ({@link #gathering}), or starts one, which goes to the
	 * backend once the path's earlier operations settle. The promise is the
	 * line's own outcome; its index frame and its bytes of this store's
	 * queued appends ({@link #appendAdmission}) settle with it.
	 */
	_queueAppend(
		path: string,
		line: string,
		append: IndexAppend,
		getError?: () => Error | undefined,
		spend?: SessionSpend,
	): Promise<void> {
		const { mtimeMs } = append;
		const bytes = byteLength(line);
		this.#pushFrame(path, append);
		const queued: QueuedLine = { line, bytes, frame: append, getError, settled: Promise.withResolvers(), spend };
		const gathering = this.#gathering.get(path);
		if (gathering) gathering.push(queued);
		else this.#queueBatch(path, [queued]);
		this.#appendAdmission.queue(bytes);
		const settled = queued.settled.promise;
		void settled.then(
			() => {
				this.#appendAdmission.settle(bytes);
				this.#dropFrame(path, mtimeMs);
			},
			() => {
				this.#appendAdmission.settle(bytes);
				this.#failFrame(path, mtimeMs);
			},
		);
		return settled;
	}

	/**
	 * Queue an append batch of `lines` on `path`, which gathers lines until it
	 * starts. Each line settles before the batch's operation does, so its
	 * frame has settled when anything awaiting the path resumes: on success as
	 * its write lands; on failure, every line not settled yet, with the
	 * batch's error, also when a failed predecessor skips the batch.
	 */
	#queueBatch(path: string, lines: QueuedLine[]): void {
		const fail = (err: unknown): void => {
			if (this.#gathering.get(path) === lines) this.#gathering.delete(path);
			const error = toError(err);
			for (const queued of lines) queued.settled.reject(error);
		};
		this.#enqueuePath(
			path,
			async () => {
				if (this.#gathering.get(path) === lines) this.#gathering.delete(path);
				try {
					await this.#appendLines(path, lines);
				} catch (err) {
					fail(err);
					throw err;
				}
			},
			// The writer that queued the lines takes a fence refusal: it keeps the error and raises it again.
			{ trackDrain: true, abortOnPredecessorFailure: true, onAbort: fail, refusalOwned: true },
		);
		this.#gathering.set(path, lines);
	}

	/**
	 * Publish a batch's lines, in order: in one backend `appendBatch` when the
	 * backend has one and the lines chain ({@link appendsChain}), each line
	 * settling with it; else, and again after a batch the backend rolled back,
	 * one `append` each, each line settling with its own write and the first
	 * failure failing the rest, as a path's queue fails the operations behind
	 * a failed one. A line appended alone lets go of its text as it lands: its
	 * bytes leave the store's queued appends then, so a later write of the
	 * batch that stalls keeps only the lines they still count. A batch that
	 * fails otherwise fails every line: whether it stored them is unknown, so
	 * none is appended again.
	 */
	async #appendLines(path: string, lines: readonly QueuedLine[]): Promise<void> {
		if (this.#backend.appendBatch && lines.length > 1 && appendsChain(lines)) {
			try {
				await this.#backend.appendBatch(
					path,
					lines.map(queued => queued.line),
					lines[lines.length - 1].frame.mtimeMs,
					lines[0].frame.previous?.size ?? 0,
					lines[lines.length - 1].spend,
				);
				for (const queued of lines) queued.settled.resolve();
				return;
			} catch (err) {
				if (!(err instanceof SessionAppendBatchRolledBackError)) throw err;
			}
		}
		for (const queued of lines) {
			const error = queued.getError?.();
			if (error) throw error;
			await this.#backend.append(
				path,
				queued.line,
				queued.frame.mtimeMs,
				queued.frame.previous?.size ?? 0,
				queued.spend,
			);
			queued.line = "";
			queued.settled.resolve();
		}
	}

	#restoreIndex(path: string, entry: IndexEntry | undefined): void {
		this.#touch(path);
		if (entry) {
			this.#index.set(path, entry);
		} else {
			this.#index.delete(path);
		}
	}

	/**
	 * Set `path`'s size and time. An append passes the entry it extends,
	 * whose unconfirmed mark it keeps: it does not restore what a failed
	 * removal deleted. A full write or a truncation passes none, and a full
	 * write confirms the path.
	 */
	#setIndex(path: string, size: number, mtimeMs: number, extended?: IndexEntry): void {
		this.#touch(path);
		this.#index.set(path, extended?.unconfirmed ? { size, mtimeMs, unconfirmed: true } : { size, mtimeMs });
		if (mtimeMs > this.#nextMtimeMs) this.#nextMtimeMs = mtimeMs;
	}

	#allocMtimeMs(): number {
		const now = Date.now();
		const next = now > this.#nextMtimeMs ? now : this.#nextMtimeMs + 1;
		this.#nextMtimeMs = next;
		return next;
	}

	#enqueuePath(path: string, task: () => Promise<void | false>, options: EnqueueOptions): Promise<void> {
		return this.#enqueuePaths([path], task, options);
	}

	#pushFrame(path: string, frame: IndexAppend): void {
		this.#touch(path);
		const frames = this.#pendingFrames.get(path);
		if (frames) frames.push(frame);
		else this.#pendingFrames.set(path, [frame]);
	}

	#dropFrame(path: string, mtimeMs: number): void {
		const frames = this.#pendingFrames.get(path);
		if (!frames) return;
		const index = frames.findIndex(frame => frame.mtimeMs === mtimeMs);
		if (index >= 0) frames.splice(index, 1);
		if (frames.length === 0) this.#pendingFrames.delete(path);
	}

	/**
	 * Drop the frame of an op that never published. A newer frame was queued
	 * on top of this op's unpublished entry, so it inherits this frame's
	 * previous entry, keeping the oldest live frame's previous durable state.
	 */
	#abandonFrame(path: string, mtimeMs: number): void {
		const frames = this.#pendingFrames.get(path);
		if (!frames) return;
		const index = frames.findIndex(frame => frame.mtimeMs === mtimeMs);
		if (index < 0) return;
		const [abandoned] = frames.splice(index, 1);
		const next = frames[index];
		if (abandoned && next) next.previous = abandoned.previous;
		if (frames.length === 0) this.#pendingFrames.delete(path);
	}

	/**
	 * Settle a failed optimistic frame. The frame drops; when newer frames
	 * are still live their publishes will converge the backend past this
	 * failure, so the next frame rebases onto this frame's previous instead
	 * of restoring it. When no newer frame lives, restore this frame's
	 * previous unless a newer mutation committed meanwhile: a failure that
	 * settles outside the queue (the atomic write's gated readback) can
	 * land after a newer write committed and dropped its frame, and
	 * restoring then would clobber newer durable state (F1). Index mtimes
	 * are unique per mutation, so a live entry carrying a different mtime
	 * proves a newer commit won; an absent entry (unlink/rename-src
	 * bookkeeping) or our own optimistic entry still restores. Rebased
	 * chains stay exact: the oldest live frame's previous is always
	 * durable state. A failed removal may have deleted part of the path
	 * before it failed, so the entry it hands on is marked unconfirmed.
	 */
	#failFrame(path: string, mtimeMs: number): void {
		const frames = this.#pendingFrames.get(path);
		if (!frames) return;
		const index = frames.findIndex(frame => frame.mtimeMs === mtimeMs);
		if (index < 0) return;
		const [failed] = frames.splice(index, 1);
		if (failed === undefined) return;
		const next = frames[index];
		const previous =
			failed.removal && failed.previous ? { ...failed.previous, unconfirmed: true as const } : failed.previous;
		if (next === undefined) {
			const current = this.#index.get(path);
			if (current === undefined || current.mtimeMs === mtimeMs) this.#restoreIndex(path, previous);
		} else next.previous = previous;
		if (frames.length === 0) this.#pendingFrames.delete(path);
	}

	/**
	 * Settle an optimistic frame when its queued backend op settles: success
	 * drops the frame (its entry is durable), failure folds it via #failFrame.
	 */
	#trackFrame(path: string, mtimeMs: number, tracked: Promise<void>): void {
		void tracked.then(
			() => {
				this.#dropFrame(path, mtimeMs);
				this._evictReleasedPath(path);
			},
			() => {
				this.#failFrame(path, mtimeMs);
				this._evictReleasedPath(path);
			},
		);
	}

	/**
	 * Queue `task`, a backend write, behind the pending ops on `paths`. A task that resolves to `false`
	 * wrote nothing.
	 */
	#enqueuePaths(paths: readonly string[], task: () => Promise<void | false>, options: EnqueueOptions): Promise<void> {
		const unique = uniquePaths(paths);
		// A line queued after this operation must not join a batch ahead of it.
		for (const path of unique) this.#gathering.delete(path);
		// Predecessor choice (rJDg): a positional publish with no backend CAS
		// token (backend.append) chains on the uncaught pending op so it
		// fail-fasts behind a failed op instead of landing on a body the
		// backend never accepted. Absolute publishes carry their own backend
		// validation and chain on the caught tail, so a superseding publish
		// still runs to converge (e.g. a newer title update over a failed one).
		const previous = unique.map(
			path =>
				(options.abortOnPredecessorFailure ? this.#pathPending.get(path) : this.#pathTails.get(path)) ?? RESOLVED,
		);
		const { onAbort } = options;
		// A write queued while the open is deferred (see openOnFirstUse) waits for it; any other runs as it always did.
		const settled = Promise.all(previous);
		const operation = (this.#deferredOpen ? settled.then(() => this.pendingOpen()) : settled)
			.then(
				task,
				// Skipped, by a failed predecessor or a failed deferred open: the caller hears why first.
				onAbort &&
					(err => {
						onAbort(err);
						throw err;
					}),
			)
			.then(wrote => {
				// A write landed: the store accepts writes, so an earlier failure
				// was not the whole store's.
				if (wrote !== false) this.#unconfirmedFailure = undefined;
			});
		const tracked: Promise<void> = operation.catch(err => {
			const error = toError(err);
			if (options.trackDrain) {
				// A write the claim fence refused changed nothing, and it is no sign of the store refusing every
				// write. It is the drains' to report unless a caller took it (a writer, a confirmWrites caller): a
				// session manager republishes those entries elsewhere or stops. A raw synchronous write has no such
				// owner, and dropping its refusal left its bytes absent with nothing recorded, reported or said.
				const fenced = error instanceof SessionLeaseLostError;
				if (!fenced || !(options.refusalOwned || this.#refusalsTaken.has(tracked))) {
					for (const path of unique) {
						if (this.#drainErrors.has(path)) continue;
						this.#drainErrors.set(path, error);
						// Whoever reports this failure, from whichever drain, can name the path it belongs to.
						if (!this.#refusalPaths.has(error)) this.#refusalPaths.set(error, path);
					}
				}
				if (!fenced) {
					this.#unconfirmedFailure ??= { error, reportedTo: new Set() };
					if (!this.#refusalPaths.has(error)) this.#refusalPaths.set(error, unique[0]);
				}
			}
			throw error;
		});
		const tail = tracked.catch(() => {});
		for (const path of unique) {
			this.#pathTails.set(path, tail);
			this.#pathPending.set(path, tracked);
		}
		tail.finally(() => {
			for (const path of unique) {
				if (this.#pathTails.get(path) === tail) this.#pathTails.delete(path);
				this._evictReleasedPath(path);
			}
		});
		tracked
			.finally(() => {
				for (const path of unique) {
					if (this.#pathPending.get(path) === tracked) this.#pathPending.delete(path);
					this._evictReleasedPath(path);
				}
			})
			.catch(() => {});
		tracked.catch(() => {});
		if (options.trackDrain) {
			this.#drainPending.add(tracked);
			tracked
				.finally(() => {
					this.#drainPending.delete(tracked);
				})
				.catch(() => {});
		}
		return tracked;
	}

	#awaitPath(path: string): Promise<void> {
		// The caller waits for what is queued now: a line queued after this goes in a batch of its own.
		this.#gathering.delete(path);
		return this.#pathPending.get(path) ?? RESOLVED;
	}

	/**
	 * Take the places of an asynchronous write on `paths` in their write order
	 * ({@link #asyncWriteTail}), all at once, before the write's first await.
	 * `turn` resolves once every asynchronous write called before it on any of
	 * `paths` has settled, whatever its outcome, and then once the backend
	 * operations queued on `paths` at that moment (the synchronous writes'; with
	 * no write ahead, those queued now) have settled, rejecting when one of
	 * those failed. `release`, called once the write has settled or given up,
	 * lets the writes behind it go, but never before the writes ahead of it: a
	 * write that fails early rejects only its own caller, and lets no later
	 * write past those ahead of it.
	 */
	#reserveAsyncWrite(paths: readonly string[]): AsyncWriteReservation {
		const unique = uniquePaths(paths);
		const ahead: Promise<void>[] = [];
		for (const path of unique) {
			const tail = this.#asyncWriteTail.get(path);
			if (tail) ahead.push(tail);
		}
		const settled = Promise.withResolvers<void>();
		const tail = ahead.length === 0 ? settled.promise : Promise.all([...ahead, settled.promise]).then(() => {});
		for (const path of unique) this.#asyncWriteTail.set(path, tail);
		void tail.then(() => {
			for (const path of unique) {
				if (this.#asyncWriteTail.get(path) === tail) this.#asyncWriteTail.delete(path);
				this._evictReleasedPath(path);
			}
		});
		const queued = (): Promise<void> =>
			unique.length === 1
				? this.#awaitPath(unique[0])
				: Promise.all(unique.map(path => this.#awaitPath(path))).then(() => {});
		return {
			turn: ahead.length === 0 ? queued() : Promise.all(ahead).then(queued),
			release: () => settled.resolve(),
		};
	}

	/** Run `write` in the asynchronous write order of `paths` ({@link #reserveAsyncWrite}) once its turn comes. */
	async #inAsyncWriteOrder(paths: readonly string[], write: () => Promise<void>): Promise<void> {
		const reservation = this.#reserveAsyncWrite(paths);
		// Handled at once, not at the await below: an open this call never reaches the await for rejects the turn
		// with the failure of a write queued ahead of it, and that rejection would reach nobody and end the process.
		reservation.turn.catch(() => {});
		try {
			// The place comes BEFORE the open wait: a write waiting for a deferred store to open has reserved
			// nothing, so a close's scan reads its path as quiet and returns before the write lands.
			if (this.#deferredOpen) await this.pendingOpen();
			await reservation.turn;
			await write();
		} finally {
			reservation.release();
		}
	}
}

class IndexedSessionStorageWriter implements SessionStorageWriter {
	#storage: IndexedSessionStorage;
	readonly #path: string;
	#closed = false;
	#error: Error | undefined;
	#onError: ((err: Error) => void) | undefined;
	#pendingChain: Promise<void> = Promise.resolve();
	/** How many callers wait in {@link flush} now: the wait is said once per writer, not once per caller. */
	#waiters = 0;
	/** Stops the line this writer's wait says ({@link IndexedSessionStorage._sayWhileWaiting}). */
	#stopSaying: (() => void) | undefined;

	constructor(
		storage: IndexedSessionStorage,
		path: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	) {
		this.#storage = storage;
		this.#path = path;
		this.#onError = options?.onError;
		if ((options?.flags ?? "a") === "w") {
			const mtimeMs = storage._truncateForWriter(path);
			this.#trackPromise(storage._queueTruncate(path, mtimeMs, () => this.#error));
		}
	}

	/** The path this writer appends to. */
	get path(): string {
		return this.#path;
	}

	#recordError(err: unknown): Error {
		const error = toError(err);
		if (!this.#error) this.#error = error;
		this.#onError?.(error);
		return error;
	}

	#trackPromise(promise: Promise<void>): Promise<void> {
		const next = this.#pendingChain.then(async () => {
			if (this.#error) throw this.#error;
			try {
				await promise;
			} catch (err) {
				throw this.#recordError(err);
			}
		});
		this.#pendingChain = next.catch(() => {});
		return next;
	}

	appendSync(line: string, spend?: SessionSpend): void {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
		// Local index is updated immediately; remote publish stays ordered on the
		// path queue. Callers that need remote durability still await append()/flush().
		const append = this.#storage._appendForWriter(this.#path, line);
		void this.#trackPromise(this.#storage._queueAppend(this.#path, line, append, () => this.#error, spend));
	}

	async append(line: string, spend?: SessionSpend): Promise<void> {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
		const append = this.#storage._appendForWriter(this.#path, line);
		await this.#trackPromise(this.#storage._queueAppend(this.#path, line, append, () => this.#error, spend));
	}

	async flush(): Promise<void> {
		if (this.#error) throw this.#error;
		// A close waits HERE (its writer's close is a flush) before it ever drains the store: measured on
		// PostgreSQL, a close whose append was held waited here and said nothing at all for ten seconds, since no
		// drain a caller had wrapped was reached. The line is the writer's, not each caller's: the manager
		// confirms every appended entry with a flush, so a held store with a hundred entries queued would
		// otherwise say the same wait a hundred times an interval.
		if (this.#waiters++ === 0) {
			this.#stopSaying = this.#storage._sayWhileWaiting(
				`the drain of the writer appending to ${this.#path}`,
				this.#path,
			);
		}
		try {
			await this.#pendingChain;
		} finally {
			if (--this.#waiters === 0) {
				this.#stopSaying?.();
				this.#stopSaying = undefined;
			}
		}
		if (this.#error) throw this.#error;
	}

	isOpen(): boolean {
		return !this.#closed;
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		try {
			await this.flush();
		} finally {
			this.#storage._writerClosed(this);
		}
	}

	getError(): Error | undefined {
		return this.#error;
	}
}

/** A write the store refused, with the path it recorded the refusal under. */
export interface SessionWriteRefusal {
	readonly path: string;
	readonly error: Error;
}

/**
 * A whole-store {@link IndexedSessionStorage.drain} that took more than one failure: each, with the path it was
 * recorded under. The drain clears the store's record, so one thrown and the rest dropped left refusals that no
 * later drain could report and no caller could name. Its `failure` is the first of them, so a caller that reads
 * one failure ({@link sessionScanFailure}) still reads a real one.
 */
class SessionWriteRefusalsError extends SessionScanReportedError {
	constructor(readonly failures: readonly SessionWriteRefusal[]) {
		super(failures[0]?.error);
		this.message = failures.map(({ path, error }) => `${path}: ${error.message}`).join("; ");
		this.name = "SessionWriteRefusalsError";
	}
}

/**
 * Every failure, each with its path, that a rejection of this store's carries when it took more than one, or
 * `undefined`. Typed, never read by shape: a plain error that happens to have a `failures` property of another
 * kind is one failure and is reported as one.
 */
export function sessionScanFailures(error: unknown): readonly SessionWriteRefusal[] | undefined {
	return error instanceof SessionWriteRefusalsError ? error.failures : undefined;
}
