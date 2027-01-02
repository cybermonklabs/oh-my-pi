import * as fs from "node:fs";
import * as path from "node:path";
import { APP_NAME, ConcatSink, isEnoent, logger, postmortem, toError } from "@oh-my-pi/pi-utils";
import { mapWithConcurrencyLimitAllSettled } from "../task/parallel";
import {
	type JournalRevision,
	type JournalTag,
	type JournalWriteBase,
	NO_JOURNAL_TAG,
	sameRevision,
} from "./journal-revision";
import { encodeLines, type FullBody, FullBodies } from "./session-body";
import {
	artifactsKeyPrefix,
	byteLimit,
	byteOffset,
	byteWindow,
	childDirNames,
	childKeyName,
	joinSessionLines,
	SCAN_LINES_READ_BYTES,
	SessionLeaseLostError,
	sessionLeaseId,
	sessionLeaseRoot,
	type SessionDeleteBase,
	SessionReadConflictError,
	SessionWriteConflictError,
	SessionWriteOutcomeUnknownError,
	type SessionWriteOwner,
	sessionTextLines,
	type SessionLine,
	type SessionStorage,
	type SessionStorageScope,
	type SessionStorageStat,
	type SessionStorageWriter,
	type SessionStorageWriteOptions,
	type TranscriptIndexSnapshot,
	type WriteTextAtomicOptions,
	withinReadBackDeadline,
} from "./session-storage";
import { SESSION_TITLE_SLOT_BYTES } from "./session-entries";
import { eexist, enoent, SessionIndexScopeError } from "./session-storage-errors";
import {
	overlayTitleSlotContent,
	overlayTitleSlotPrefix,
	parseTitleSlotFromContent,
	type SessionTitleUpdate,
	serializeTitleSlot,
	titleUpdateFromSlot,
} from "./session-title-slot";
import { purgeDeletedSessionRows } from "./session-db-purge";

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

/** The stretch of write times one {@link SessionStorageIndexHour} adds up, in milliseconds. */
export const INDEX_HOUR_MS = 3_600_000;

function indexHour(entry: IndexEntry): number {
	return Math.floor(entry.mtimeMs / INDEX_HOUR_MS);
}

/** The files last written in one hour since the epoch, added up. */
export interface SessionStorageIndexHour {
	files: number;
	bytes: number;
	/** Each file's milliseconds past the hour: whole times would add up past 2^53. */
	offsets: number;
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
 * {@link SessionStorageBackend.readFull}: the stored text as it is, and the title metadata stored with it; with
 * {@link SessionStorageBackend.readsStoredRows}, also the session's stored time from the same read.
 */
export interface SessionStorageFullRead {
	text: string;
	title: SessionStorageReadTitle;
	mtimeMs?: number;
	/** SQL storage ({@link SessionStorageBackend.comparesTags}): the revision of the row this read's statement read. */
	journalRevision?: JournalRevision;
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
 * byte: the title metadata of the snapshot its bytes come from.
 */
export interface SessionStorageChunksStart {
	readonly title: SessionStorageReadTitle;
	/** SQL storage: the revision of the row the read's first statement read. */
	readonly journalRevision?: JournalRevision;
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
	 * Where the store differs from an index that holds `held`, its files by the hour of their time: those hours, and
	 * every file the store holds in them. The sums decide, never a clock, so a write that another machine's clock dates
	 * hours early counts too. A move keeps a file's size and time, so the backend also compares the paths with those of
	 * its last answer: the caller leaves an hour out of `held` when its paths have since changed in any other way, and an
	 * hour left out is given. So the first call gives every hour. Optional: without it
	 * {@link IndexedSessionStorage.refreshChanged} reads every session.
	 */
	loadIndexChanges?(
		held: ReadonlyMap<number, SessionStorageIndexHour>,
	): Promise<{ hours: ReadonlySet<number>; rows: SessionStorageIndexEntry[] }>;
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
	 * Set when {@link readFull} gives the session's stored time with its bytes, from the read that gives the bytes:
	 * with their length, the row a scoped {@link loadIndex} of the path would give. The storage then reads a path
	 * afresh with its bytes ({@link IndexedSessionStorage.readTextRefreshing}). Only a backend with
	 * {@link scopeReads} `"range"` and no {@link readChunks} sets it: a load streams a long session from a storage
	 * with chunked reads, and those give no such row.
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
	/**
	 * A {@link SessionStorageChunksStart} with the session's title metadata,
	 * then the stored bytes from byte `fromByte` to the end, as chunks in
	 * order, all from the snapshot the start record describes (or the read
	 * fails as a conflict): what {@link readFull} returns from that offset,
	 * without holding it whole. With `maxBytes` (a whole number
	 * {@link byteLimit} gave), at most that many of them, and the store
	 * fetches no stored byte past them. A backend that ignores `maxBytes` (one
	 * written before it) may fetch and yield bytes past it: the storage's
	 * stored view yields none of them and closes the read at the first chunk
	 * that crosses the limit, though the backend may have fetched more by then.
	 * Iterating rejects with ENOENT when `path` holds no session. Optional:
	 * without it the storage has no readChunks, and its callers read the whole
	 * text.
	 */
	readChunks?(
		path: string,
		fromByte: number,
		maxBytes?: number,
		firstPageBytes?: number,
	): AsyncIterable<SessionStorageChunk>;
	/**
	 * SQL storage: reads return a {@link JournalRevision}, and every write takes a trailing
	 * {@link JournalWriteBase}, whose `expectedTag` is compared beside the size on the row the write locks. Other
	 * backends leave it unset and ignore the base.
	 */
	readonly comparesTags?: boolean;
	/** The revision `path`'s row holds now, from one statement. Only with {@link comparesTags}. */
	readStoredRevision?(path: string): Promise<JournalRevision>;
	/**
	 * Replace content, atomically rejecting when the shared backend's current
	 * UTF-8 byte length differs from `expectedSize`, and, with `base` carrying a
	 * tag ({@link comparesTags}), when the row's size or tag differs from it.
	 */
	writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
		base?: JournalWriteBase,
	): Promise<void>;
	/**
	 * {@link writeFull} of the UTF-8 bytes `chunks` yields, `byteLength` in all,
	 * without holding them whole; the same size check, and the content replaced
	 * all at once. Read the stream until it reports done before committing,
	 * also once `byteLength` bytes have come: the storage checks a guarded
	 * rewrite's commit guard again at that end, and fails the stream when the
	 * guard no longer passes. A stream that fails or yields a different byte
	 * count replaces nothing. `again`, when given, yields the same bytes as
	 * `chunks`, from the start, on each call: a backend may read the body once
	 * through it before it reads `chunks`, to decide what to write (SQL
	 * storage on PostgreSQL finds the stored parts the body leaves as they
	 * are).
	 * Optional: without it the storage joins a full rewrite's lines into one
	 * string and calls {@link writeFull}, with no spool or compressed copy, so
	 * that rewrite holds the whole body in memory and an unusable spool does
	 * not refuse it.
	 */
	writeFullStream?(
		path: string,
		chunks: AsyncIterable<Uint8Array>,
		byteLength: number,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
		again?: () => AsyncIterable<Uint8Array>,
		base?: JournalWriteBase,
	): Promise<void>;
	/**
	 * Append `line`. `expectedSize` is the size this store's index held for
	 * `path` before the append, which a backend that guards appends (SQL
	 * storage that claims sessions) checks the shared backend's size against,
	 * rejecting with `SessionWriteConflictError` when another writer changed
	 * the file since; others ignore it. A backend that leaves out lines an
	 * append whose answer was lost already stored resolves with the bytes of
	 * those that end at or before `expectedSize`: the index counted them
	 * twice, and takes them back. Others resolve with nothing (zero).
	 */
	append(
		path: string,
		line: string,
		mtimeMs: number,
		expectedSize?: number,
		base?: JournalWriteBase,
	): Promise<void | number>;
	/**
	 * Append `lines`, in order, as one write that stores all of them or none.
	 * `expectedSize` is the size this store's index held for `path` before the
	 * first line, checked once as {@link append} checks it; `mtimeMs` is the
	 * last line's. Throw {@link SessionAppendBatchRolledBackError} only when
	 * the write is known to have stored none of them (its transaction rolled
	 * back before COMMIT): the storage then appends them again, one
	 * {@link append} each, each line taking its own outcome. Any other error
	 * fails every line, and none is appended again. Optional: without it the
	 * storage appends a path's queued lines one {@link append} each. Resolves
	 * as {@link append} does.
	 */
	appendBatch?(
		path: string,
		lines: readonly string[],
		mtimeMs: number,
		expectedSize?: number,
		base?: JournalWriteBase,
	): Promise<void | number>;
	/**
	 * Set the session's title metadata and time; its stored bytes and size stay as they are. Rejects with
	 * `ENOENT`, writing nothing, when the store holds no session at `path`.
	 */
	updateSessionTitle(path: string, title: SessionTitleUpdate, mtimeMs: number, base?: JournalWriteBase): Promise<void>;
	truncate(path: string, mtimeMs: number, base?: JournalWriteBase): Promise<void>;
	/**
	 * Remove each of `paths` with its time and title metadata. With `dir` (a
	 * key prefix ending in `/`), SQL backends and Redis with a done path index
	 * also remove rows found under it when the removal takes its locks. Redis
	 * without a done index removes only `paths`. A later row is kept whole,
	 * with its parts, id row and references.
	 */
	remove(paths: string[], dir?: string, base?: JournalWriteBase): Promise<void>;
	/**
	 * Move `src`'s bytes, time and title metadata to `dst`, replacing what
	 * `dst` held. With `noReplace` a `dst` the shared store holds, including
	 * one another client commits while the move runs, makes it reject with
	 * `EEXIST` naming `dst` and change neither path.
	 */
	move(src: string, dst: string, mtimeMs: number, noReplace?: boolean, base?: JournalWriteBase): Promise<void>;
	/** See {@link SessionStorage.idLookupFallback}. */
	readonly idLookupFallback?: SessionStorage["idLookupFallback"];
	/**
	 * The stored files whose id row names `id` (in lower case), each with its
	 * size and time: see {@link SessionStorage.findPathsById}. `undefined` when
	 * the backend keeps no id table. Optional: a backend without it keeps none.
	 */
	findPathsById?(id: string): Promise<SessionStorageIndexEntry[] | undefined>;
	/** See {@link SessionStorage.findPathsNamedFor}. */
	findPathsNamedFor?(id: string): Promise<SessionStorageIndexEntry[]>;
	/** See {@link SessionStorage.findTitles}. */
	findTitles?(words: readonly string[]): Promise<Array<{ path: string; title: string }>>;
	/**
	 * The stored files whose id row's id starts with `prefix`: see
	 * {@link SessionStorage.findPathsByIdPrefix}, whose rule for `prefix` the
	 * backend applies. Optional, as {@link findPathsById} is.
	 */
	findPathsByIdPrefix?(prefix: string): Promise<SessionStorageIndexEntry[] | undefined>;
	/**
	 * {@link loadIndex} of `scope` and {@link findPathsById} of `id`, both from one read of the store. When `found`
	 * is `undefined`, as from Redis, which keeps no id table, `rows` also includes every path under `fallbackDirs`,
	 * each a directory key prefix. Optional: without it the storage makes the two reads. Only a backend with
	 * {@link scopeReads} `"range"` implements it.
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
	 * removed the path before the removal reported its failure (a reply lost
	 * after the store ran it), so only a later full write confirms it again.
	 */
	unconfirmed?: true;
}

interface EnqueueOptions {
	trackDrain: boolean;
	/**
	 * Chain on the uncaught per-path pending op so an op queued behind a
	 * failed one fail-fasts instead of running. Only positional publishes
	 * with no backend CAS token (backend.append) opt in: absolute publishes
	 * carry their own backend validation and run to converge (e.g. a
	 * superseding title update over a failed one).
	 */
	abortOnPredecessorFailure?: boolean;
	/**
	 * With {@link abortOnPredecessorFailure}: run when a predecessor's failure
	 * skips the task, just before the operation rejects with that failure.
	 */
	onAbort?: (error: unknown) => void;
}

/** Places taken by an asynchronous write before its first await on each path it changes. */
interface AsyncWriteReservation {
	readonly turn: Promise<void>;
	readonly release: () => void;
}

/** Optimistic index entry a queued append installed, kept for failure rollback. */
interface IndexAppend {
	mtimeMs: number;
	previous: IndexEntry | undefined;
	/** Set when the queued op removes the path (unlink, delete, rename source). */
	removal?: true;
	/** Set when the op's entry keeps the size of the entry before it, grown or not (an append, a title update). */
	relative?: true;
	/** A rename source's frame: the destination and its frame, whose entry is this path's entry moved. */
	movedTo?: { readonly path: string; readonly frame: IndexAppend };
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
	/** The writer's owner ({@link SessionWriteOwner}): the line's write sends that owner's pin of the path. */
	readonly pinOwner: object | undefined;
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
		// One write sends one base: lines of two owners (pins) go alone.
		if (queued.pinOwner !== lines[0].pinOwner) return false;
		const expected = queued.frame.previous?.size ?? 0;
		if (size !== undefined && expected !== size) return false;
		size = expected + queued.bytes;
	}
	return true;
}

/**
 * A write failure that is known to have written nothing: a size or tag refusal, a batch that rolled back, a lost
 * lease, or a missing or taken path. Any other failure leaves the write's outcome unknown.
 */
function isKnownRefusal(err: unknown): boolean {
	if (
		err instanceof SessionWriteConflictError ||
		err instanceof SessionAppendBatchRolledBackError ||
		err instanceof SessionLeaseLostError
	) {
		return true;
	}
	const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
	return code === "ENOENT" || code === "EEXIST";
}

/**
 * An owner's pin of a path ({@link SessionStorage.pinRevision}): the revision the owner's next backend write of the
 * path is compared against. After a write of the owner whose outcome is unknown, its tag is {@link NO_JOURNAL_TAG},
 * so no write is sent with it, and `unknown` holds the revision it had: the row that write left untouched, if it
 * landed nothing. The owner's next write reads the row first ({@link IndexedSessionStorage}'s `#settleUnknown`).
 */
type Pin = {
	readonly size: number;
	readonly tag: JournalTag;
	readonly unknown?: { readonly size: number; readonly tag: JournalTag };
};

/** The pin a write of `pin`'s owner whose outcome is unknown leaves in place of `pin`: it matches nothing until read. */
function unknownOutcome(pin: Pin): Pin {
	const unknown = pin.unknown ?? { size: pin.size, tag: pin.tag };
	return { size: pin.size, tag: NO_JOURNAL_TAG, unknown };
}

/** The caller's base of a write from its options: only a tag makes one. */
function callerBase(options: SessionStorageWriteOptions | undefined): JournalWriteBase | undefined {
	if (!options || options.expectedTag === undefined) return undefined;
	return { expectedSize: options.expectedSize, expectedTag: options.expectedTag };
}

/** A delete's base from its options: a size alone is a base too (the held drop's). */
function deleteBase(options: SessionDeleteBase | undefined): JournalWriteBase | undefined {
	if (!options || (options.expectedSize === undefined && options.expectedTag === undefined)) return undefined;
	return { expectedSize: options.expectedSize, expectedTag: options.expectedTag };
}

const RESOLVED = Promise.resolve();

/**
 * How long a process exit waits with none of the writes queued on its session stores stored (see
 * {@link exitWritesDeadline}). After a signal (SIGTERM, SIGHUP) or a fatal error it bounds the whole wait, from the
 * first exit callback of a store, or from the signal when it comes while a user's exit waits: that wait ends before
 * 10 s from the signal, so the lines that name what was not stored still come out, and a SQL store's lease release,
 * which starts once the wait settles, still has time to delete its rows.
 */
const EXIT_WAIT_BOUND_MS = 7_000;
/** How long a user's exit waits for the store before it says so on stderr, and that Ctrl+C ends the wait. */
const EXIT_WAIT_NOTICE_MS = 2_000;
/** How long postmortem's pass holds for a store's exit wait: as long as a timer can, since the wait bounds itself. */
const EXIT_WAIT_HOLD_MS = 2_147_483_647;
/**
 * How an exit waits for the writes queued on its stores. `fixed`: for at most {@link EXIT_WAIT_BOUND_MS} from its
 * start, after a signal or a fatal error, whose sender may kill the process at a deadline of its own. `quiet`: a
 * user's exit (`/exit`, the end of a `-p` run, a closed input, Ctrl+C) waits while the writes queued before it keep
 * reaching the store, and stops once {@link EXIT_WAIT_BOUND_MS} passed with none of them or part of one stored: a
 * long queue of a slow store is saved, and a session that goes on writing through the exit does not hold it. A
 * SIGTERM or SIGHUP that comes meanwhile ends it within {@link EXIT_WAIT_BOUND_MS} of that signal, as it ends an
 * exit it starts. `stopped`: a quiet wait a Ctrl+C ended.
 */
type ExitWaitRule = "fixed" | "quiet" | "stopped";
/** When this process's exit started to wait for queued session writes; set by the first exit callback of a store. */
let exitWaitStarted: number | undefined;
let exitWaitRule: ExitWaitRule = "fixed";
/** When a write queued before the exit started to wait last reached the store, or a part of one: see {@link noteExitLanding}. */
let exitLastLanding: number | undefined;
/** When a Ctrl+C stopped a quiet wait. */
let exitWaitStoppedAt: number | undefined;
/** When the first SIGTERM or SIGHUP came while a quiet wait ran: the wait ends within {@link EXIT_WAIT_BOUND_MS} of it. */
let exitWaitSignalAt: number | undefined;
/** Resolved by the Ctrl+C that stops a quiet wait: every store's wait ends then. */
const exitWaitStop = Promise.withResolvers<void>();
/** Set once a wait said on stderr that the exit waits for the store: one line per process. */
let exitWaitSaid = false;

/**
 * When this process's exit stops waiting for the writes still queued on its session stores. The first call starts
 * the wait, and takes its rule ({@link ExitWaitRule}) from `reason`: postmortem's `MANUAL` and `SIGINT` wait quietly;
 * any other reason, and none, wait at most {@link EXIT_WAIT_BOUND_MS}. A quiet deadline moves on each time a write
 * queued before the wait started reaches the store ({@link noteExitLanding}), but never past
 * {@link EXIT_WAIT_BOUND_MS} from a SIGTERM or SIGHUP that came meanwhile; a Ctrl+C pins it to that moment. Every
 * store's wait, and a SQL store's lease release at exit, share it. Called only from exit-only callbacks, so only once
 * the process exits.
 */
export function exitWritesDeadline(reason?: postmortem.Reason): number {
	if (exitWaitStarted === undefined) {
		exitWaitStarted = Date.now();
		if (reason === postmortem.Reason.MANUAL || reason === postmortem.Reason.SIGINT) exitWaitRule = "quiet";
	}
	switch (exitWaitRule) {
		case "fixed":
			return exitWaitStarted + EXIT_WAIT_BOUND_MS;
		case "quiet": {
			const quiet = Math.max(exitWaitStarted, exitLastLanding ?? 0) + EXIT_WAIT_BOUND_MS;
			return exitWaitSignalAt === undefined ? quiet : Math.min(quiet, exitWaitSignalAt + EXIT_WAIT_BOUND_MS);
		}
		case "stopped":
			return exitWaitStoppedAt ?? exitWaitStarted;
	}
}

/** Whether a quiet wait's deadline is the bound from a SIGTERM or SIGHUP that came while it ran. */
function exitBoundBySignal(): boolean {
	return (
		exitWaitRule === "quiet" &&
		exitWaitSignalAt !== undefined &&
		exitWritesDeadline() === exitWaitSignalAt + EXIT_WAIT_BOUND_MS
	);
}

/** A write queued before the exit started to wait reached the store, or a part of one did: a quiet wait's clock starts again. */
function noteExitLanding(): void {
	if (exitWaitStarted !== undefined) exitLastLanding = Date.now();
}

/** Add one to each of `keys` in `counts`. */
function countUp(counts: Map<string, number>, keys: readonly string[]): void {
	for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
}

/** Take one from each of `keys` in `counts`; a key at none has no entry. */
function countDown(counts: Map<string, number>, keys: readonly string[]): void {
	for (const key of keys) {
		const left = (counts.get(key) ?? 1) - 1;
		if (left > 0) counts.set(key, left);
		else counts.delete(key);
	}
}

/**
 * While a quiet wait runs on the main thread: a Ctrl+C ends it, and every store's wait, at once; a SIGTERM or SIGHUP
 * bounds it to {@link EXIT_WAIT_BOUND_MS} from that signal (see {@link exitWritesDeadline}). Postmortem's own handlers
 * only join the running exit. Each listener is added only when another listener catches its signal already: without
 * one, the signal ends the process by itself, and a listener here would take that away. A listener added while the
 * signal that started the exit is emitted does not hear that one. The call it returns removes them.
 */
function listenWhileQuiet(): () => void {
	if (exitWaitRule !== "quiet" || !Bun.isMainThread) return () => {};
	const stop = (): void => {
		if (exitWaitRule !== "quiet") return;
		exitWaitRule = "stopped";
		exitWaitStoppedAt = Date.now();
		exitWaitStop.resolve();
	};
	// The wait's timer, armed before the signal, ends by the new deadline already: it is at most
	// EXIT_WAIT_BOUND_MS from a moment before the signal.
	const bound = (): void => {
		if (exitWaitRule === "quiet") exitWaitSignalAt ??= Date.now();
	};
	const listening: Array<[NodeJS.Signals, () => void]> = [];
	for (const [signal, listener] of [
		["SIGINT", stop],
		["SIGTERM", bound],
		["SIGHUP", bound],
	] as const) {
		if (process.listenerCount(signal) === 0) continue;
		process.on(signal, listener);
		listening.push([signal, listener]);
	}
	return () => {
		for (const [signal, listener] of listening) process.off(signal, listener);
	};
}

/** Whether every one of `work` settles within `ms`; the timer does not keep the process alive. A Ctrl+C that stops the wait ends it too. */
async function settledWithin(work: readonly Promise<unknown>[], ms: number): Promise<"done" | "timeout"> {
	const { promise: timeout, resolve } = Promise.withResolvers<"timeout">();
	const timer = setTimeout(() => resolve("timeout"), ms);
	timer.unref();
	try {
		return await Promise.race([
			Promise.allSettled(work).then(() => "done" as const),
			timeout,
			exitWaitStop.promise.then(() => "timeout" as const),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** A line to stderr, unless a terminal its owner declared gone could block it (see postmortem.declareTerminalDead). */
function sayAtExit(line: string): void {
	if (postmortem.isTerminalDeclaredDead()) return;
	try {
		fs.writeSync(2, `${APP_NAME}: ${line}\n`);
	} catch {}
}

/** Say once per process that the exit waits for the store to take the writes of `files` session files, and that Ctrl+C ends the wait. */
function sayExitWaits(files: number): void {
	if (exitWaitSaid) return;
	exitWaitSaid = true;
	sayAtExit(
		`saving the last entries of ${files} session file${files === 1 ? "" : "s"} to the session store; press Ctrl+C to exit without them`,
	);
}

/**
 * Name each of `files`, whose queued writes the exit stopped waiting for, once on stderr and once in the log; `named`
 * holds the files this store named already. The write can still land before the process ends, so its entries may
 * be lost, not surely.
 */
function reportUnstored(files: readonly string[], named: Set<string>): void {
	const waitedMs = exitWaitStarted === undefined ? 0 : Date.now() - exitWaitStarted;
	const bound = `${EXIT_WAIT_BOUND_MS / 1000} s`;
	const bySignal = exitBoundBySignal();
	for (const file of files) {
		if (named.has(file)) continue;
		named.add(file);
		logger.error("Session store: a write was not stored when the exit stopped waiting; its entries may be lost", {
			file,
			waitedMs,
			rule: exitWaitRule,
			bySignal,
		});
		const why =
			exitWaitRule === "fixed"
				? `the session store did not store a write to ${file} within ${bound} of exit`
				: bySignal
					? `the session store did not store a write to ${file} within ${bound} of a stop signal`
					: exitWaitRule === "quiet"
						? `the session store did not store a write to ${file}: it stored nothing queued before exit for ${bound}`
						: `the exit did not wait for a write to ${file} (Ctrl+C)`;
		sayAtExit(`${why}; its last entries may be lost`);
	}
}

/**
 * Queued, unsettled append bytes on one store, across all its paths, above
 * which turns wait for admission. Writers still queue their lines: this is
 * an admission threshold, not a hard bound, and no other store holds it.
 */
const APPEND_ADMISSION_BYTES = 64 * 1024 * 1024;

/**
 * How long an admission waits before it logs a warning, once: queued lines
 * that take this long to settle (a backend whose connection hangs) hold every
 * turn on the store before each model request and each tool result.
 */
const APPEND_ADMISSION_WARN_MS = 10_000;

/**
 * One store's queued appends: each line counts from when it queues until its
 * backend write settles, either way; admissions wait for their total to fall
 * to {@link APPEND_ADMISSION_BYTES}.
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

	/** Nothing to await when admitted already; otherwise settle when the queue admits more or the signal fires. */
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

/** A `..` segment: a key with one can resolve outside the directory its spelling starts with. */
const PARENT_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

/**
 * The index's entries by path, grouped by directory, so a listing of a
 * canonical directory visits only that directory's entries. A key's directory
 * is `path.resolve(path.dirname(key))`, as the listings resolve the directory
 * they are given: keys keep the spelling their writer gave, and on Windows
 * `/sessions/x` and the `path.join`-built `\sessions\x\…` keys list as one
 * directory. A key-indexed store holds no directory entries, so a directory
 * exists while a key lives below it: each directory counts the keys under
 * each of its child directories, at any depth. The keys with a `..` segment
 * are kept apart too ({@link climbingKeys}), so a prefix that spells one
 * (`./n/../m/x.jsonl` starts with `./n/`) finds it though it lists elsewhere.
 *
 * A relative key resolves from the working directory of each listing, so it is
 * linked again when that directory changes. A key spelled otherwise than its
 * normal form can name lexical children that resolution removes, such as `b`
 * in `a` for `a/b/../../c/x.jsonl`: the directories such a spelling reaches
 * list as a scan of every key does, cached until the key set or the working
 * directory changes, and every other directory keeps the index.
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
	/** Each relative key's resolved directory, resolved from {@link #listingCwd}. */
	readonly #relativeDirs = new Map<string, string>();
	/** The relative keys and the keys whose spelling is not their normal form. */
	readonly #spelledKeys = new Set<string>();
	/** Stays empty until the first relative key is added: absolute keys do not depend on the working directory. */
	#listingCwd = "";
	/** The resolved directories whose listings a spelled key can change; worked out on the first listing that needs it. */
	#spelledAncestors: Set<string> | undefined;
	readonly #spelledFiles = new Map<string, Map<string, readonly string[]>>();
	readonly #spelledDirs = new Map<string, readonly string[]>();
	/** The hours ({@link INDEX_HOUR_MS}) whose keys {@link set}, {@link delete} or {@link noteHours} changed. */
	readonly changedHours = new Set<number>();

	has(key: string): boolean {
		return this.#entries.has(key);
	}

	get(key: string): IndexEntry | undefined {
		return this.#entries.get(key);
	}

	set(key: string, entry: IndexEntry): void {
		this.#rebaseRelativeKeys();
		this.noteHours(this.#entries.get(key), entry);
		if (!this.#entries.has(key)) {
			// On Windows a rooted key with no drive (`\x`) resolves against the current drive, so it moves with the
			// working directory too.
			const relative = !path.isAbsolute(key) || (path.sep === "\\" && !/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(key));
			if (relative && this.#relativeDirs.size === 0) this.#listingCwd = process.cwd();
			const dir = relative ? path.resolve(this.#listingCwd, path.dirname(key)) : path.resolve(path.dirname(key));
			this.#link(key, 1, dir);
			if (relative) this.#relativeDirs.set(key, dir);
			if (PARENT_SEGMENT.test(key)) this.#climbing.add(key);
			if (relative || path.normalize(key) !== key) {
				this.#spelledKeys.add(key);
				this.#invalidateSpelledAncestors();
			} else {
				this.#invalidateSpelledListings();
			}
		}
		this.#entries.set(key, entry);
	}

	delete(key: string): void {
		this.#rebaseRelativeKeys();
		this.noteHours(this.#entries.get(key), undefined);
		if (this.#entries.delete(key)) {
			this.#link(key, -1, this.#relativeDirs.get(key) ?? path.resolve(path.dirname(key)));
			this.#relativeDirs.delete(key);
			this.#climbing.delete(key);
			if (this.#spelledKeys.delete(key)) this.#invalidateSpelledAncestors();
			else this.#invalidateSpelledListings();
		}
	}

	/** Note the hours of an entry that came, went or changed its hour. */
	noteHours(before: IndexEntry | undefined, after: IndexEntry | undefined): void {
		const from = before && indexHour(before);
		const to = after && indexHour(after);
		if (from === to) return;
		if (from !== undefined) this.changedHours.add(from);
		if (to !== undefined) this.changedHours.add(to);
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
		this.#rebaseRelativeKeys();
		return this.#files.get(dir);
	}

	/** The names of the child directories of `dir`, a resolved directory, that hold a key at any depth. */
	dirsIn(dir: string): ReadonlyMap<string, number> | undefined {
		this.#rebaseRelativeKeys();
		return this.#subdirs.get(dir);
	}

	/** Every key resolving under `dir`, including keys excluded from public directory listings. */
	keysUnder(dir: string): string[] {
		this.#rebaseRelativeKeys();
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
	#link(key: string, delta: 1 | -1, dir: string): void {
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

	/** Any key change can change a scan-equivalent listing. */
	#invalidateSpelledListings(): void {
		this.#spelledFiles.clear();
		this.#spelledDirs.clear();
	}

	/** Only a spelled key or a working-directory change moves which directories need a scan-equivalent listing. */
	#invalidateSpelledAncestors(): void {
		this.#spelledAncestors = undefined;
		this.#invalidateSpelledListings();
	}

	#rebaseRelativeKeys(): void {
		if (this.#relativeDirs.size === 0) return;
		const cwd = process.cwd();
		if (cwd === this.#listingCwd) return;
		this.#listingCwd = cwd;
		for (const [key, dir] of this.#relativeDirs) {
			this.#link(key, -1, dir);
			const next = path.resolve(cwd, path.dirname(key));
			this.#link(key, 1, next);
			this.#relativeDirs.set(key, next);
		}
		reportKeysVisited(this.#relativeDirs.size);
		this.#invalidateSpelledAncestors();
	}

	#usesSpelledListing(dir: string): boolean {
		this.#rebaseRelativeKeys();
		if (this.#spelledKeys.size === 0) return false;
		if (!this.#spelledAncestors) {
			const ancestors = new Set<string>();
			for (const key of this.#spelledKeys) {
				// A scan can name a child for a spelled key in each directory its spelling passes through; the index
				// also counts the key under every ancestor of its resolved directory, where a scan would not (a
				// relative key's walk stops at the cwd), so those ancestors scan too.
				let parent = path.dirname(key);
				for (;;) {
					ancestors.add(path.resolve(parent));
					const next = path.dirname(parent);
					if (next === parent) break;
					parent = next;
				}
				for (let resolved = path.resolve(path.dirname(key)); ;) {
					ancestors.add(resolved);
					const next = path.dirname(resolved);
					if (next === resolved) break;
					resolved = next;
				}
			}
			reportKeysVisited(this.#spelledKeys.size);
			this.#spelledAncestors = ancestors;
		}
		return this.#spelledAncestors.has(dir);
	}

	/** Original scan semantics for a directory affected by a non-canonical spelling; otherwise no fallback. */
	spelledFilesIn(dir: string, pattern: string): readonly string[] | undefined {
		if (!this.#usesSpelledListing(dir)) return undefined;
		let patterns = this.#spelledFiles.get(dir);
		const cached = patterns?.get(pattern);
		if (cached) return cached;
		const segments = pattern.split("/");
		const files: string[] = [];
		for (const key of this.#entries.keys()) {
			const name = childKeyName(dir, key, segments.length);
			if (name !== undefined && name.split("/").every((part, i) => matchesGlobSegment(part, segments[i]))) {
				files.push(key);
			}
		}
		reportKeysVisited(this.#entries.size);
		if (!patterns) {
			patterns = new Map();
			this.#spelledFiles.set(dir, patterns);
		}
		patterns.set(pattern, files);
		return files;
	}

	/** Directory names from the same key order as the scan-based storage. */
	spelledDirsIn(dir: string): readonly string[] | undefined {
		if (!this.#usesSpelledListing(dir)) return undefined;
		let names = this.#spelledDirs.get(dir);
		if (!names) {
			names = childDirNames(dir, this.#entries.keys());
			reportKeysVisited(this.#entries.size);
			this.#spelledDirs.set(dir, names);
		}
		return names;
	}

	/** A relative key changes its resolved range with cwd, so it cannot prove an arbitrary directory empty. */
	hasRelativeKeys(): boolean {
		return this.#relativeDirs.size > 0;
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
 * The bytes `[start, end)` of a session titled `title`, from its stored bytes
 * from byte `storedFrom` (`stored`): below {@link SESSION_TITLE_SLOT_BYTES}
 * the title slot's (which stands for the stored head, and for the whole of a
 * shorter body), past it the stored ones as they are. A character the slot's
 * end splits stays split, where {@link IndexedSessionStorage.readText}'s
 * decoded text holds a replacement character, so a window ends at the stored
 * byte the read's size counts and the next window, read from there, skips
 * nothing.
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
		return view === "stored" ? stored(path, fromByte, maxBytes) : titled(path, fromByte);
	}
	return reads;
}

/** {@link SessionStorage.readTextRefreshing} of `stored`, a refreshing whole read as stored: its display text, or with `"stored"` the read. */
function refreshingTextReads(
	stored: (path: string) => Promise<SessionStorageFullRead>,
): NonNullable<SessionStorage["readTextRefreshing"]> {
	function reads(path: string): Promise<string>;
	function reads(path: string, view: "stored"): Promise<SessionStorageFullRead>;
	async function reads(path: string, view?: "stored"): Promise<string | SessionStorageFullRead> {
		const read = await stored(path);
		if (view === "stored") return read;
		return read.title ? overlayTitleSlotContent(read.text, read.title) : read.text;
	}
	return reads;
}

/**
 * Whether a key belongs to one of the sessions `files`: the session's file itself, a key under its artifacts directory
 * as its key spells it ({@link artifactsKeyPrefix}), or any key of its lease ({@link sessionLeaseRoot}), which stays
 * the same when the session's file moves. A subagent's file in `files` brings in itself and its own subagents, not
 * the session it runs for nor that session's other subagents: they go on writing after it closed.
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

export class IndexedSessionStorage implements SessionStorage {
	/**
	 * Sync writes only update {@link #index} and queue the remote publish, so a
	 * caller tracking a durable byte size must wait for {@link drain}.
	 */
	readonly defersSyncPublish = true;
	/** Set when the backend compares tags ({@link SessionStorageBackend.comparesTags}), with the calls below. */
	readonly comparesTags?: boolean;
	readStoredRevision?: (path: string) => Promise<JournalRevision>;
	pinRevision?: (path: string, revision: { size: number; tag: JournalTag }, owner: object) => void;
	unpinRevision?: (path: string, owner: object) => void;
	holdsPin?: (path: string, owner: object) => boolean;
	dropRecoveredRefusal?: (refusal: SessionWriteConflictError) => void;
	/**
	 * Each path's pins ({@link SessionStorage.pinRevision}), by the owner that set each: the base the owner's next
	 * backend write of the path sends. A write sends its own owner's pin and no other.
	 */
	readonly #pins = new Map<string, Map<object, Pin>>();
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
	 * {@link SessionStorage.refreshAndFindPathsById}. Set only when the backend does both in one read
	 * ({@link SessionStorageBackend.loadIndexAndFindPathsById}).
	 */
	readonly refreshAndFindPathsById?: (
		scope: SessionStorageScope,
		id: string,
		fallbackDirs?: readonly string[],
	) => Promise<SessionStorageIndexEntry[] | undefined>;
	/**
	 * {@link SessionStorage.readTextRefreshing}. Set only when the backend's whole read gives a path's stored row
	 * with its bytes ({@link SessionStorageBackend.readsStoredRows}). With the `"stored"` view, the stored text and
	 * its title metadata from the same read, as {@link readText} gives them.
	 */
	readonly readTextRefreshing?: SessionStorage["readTextRefreshing"];
	readonly #backend: SessionStorageBackend;
	/** The bodies of this store's full writes. */
	readonly #bodies: FullBodies;
	readonly #index = new PathIndex();
	readonly #writers = new Set<IndexedSessionStorageWriter>();
	readonly #pathTails = new Map<string, Promise<void>>();
	readonly #pathPending = new Map<string, Promise<void>>();
	readonly #drainPending = new Set<Promise<void>>();
	/** How many backend operations were queued ({@link #enqueuePaths}): {@link drainQueued} reads it as its cutoff. */
	#queuedOps = 0;
	/**
	 * For each drain-tracked failure, the place in {@link #queuedOps} of the operation it failed on each of its paths
	 * ({@link #noteFailure}). {@link drainQueued} leaves the failure of an operation queued after it was called for
	 * the next drain of the path.
	 */
	readonly #failurePlaces = new WeakMap<Error, Map<string, number>>();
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
	readonly #appendAdmission = new AppendAdmission();
	/**
	 * Last async write called on each path. These tails resolve after all
	 * preceding writes settle, even when preparation fails before enqueueing.
	 */
	readonly #asyncWriteTail = new Map<string, Promise<void>>();
	#nextMtimeMs = 0;
	/** Paths changed locally while each in-flight backend read of the index ({@link #merge}) ran. */
	readonly #refreshWindows = new Set<Set<string>>();
	/** Ends with the {@link refreshChanged} calls made so far. */
	#changesRead: Promise<void> = Promise.resolve();
	/**
	 * The first failure of a drain-tracked backend op per path, until a {@link drain} of that path, or a
	 * drain with no path, reports it. A failure is reported only for its own paths: on a store that every
	 * in-process session shares, another session's refused write is not this session's to report.
	 */
	readonly #drainErrors = new Map<string, Error>();
	/** Set by {@link openOnFirstUse} until the first use has opened the storage. */
	#deferredOpen: (() => Promise<void>) | undefined;
	/** The deferred open in flight, shared by every use that waits for it. */
	#opening: Promise<void> | undefined;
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
	/**
	 * Last holds released while another writer, queued operation or claim still needs the path, or while a
	 * {@link refresh} whose read is in flight keeps the path's local entry ({@link #refreshWindows}).
	 */
	readonly #releasedPaths = new Set<string>();
	/**
	 * Cancels this store's exit wait ({@link #armExitWait}): set from the store's first write until the exit, and in an
	 * exit while the wait runs.
	 */
	#cancelExitWait: (() => void) | undefined;
	/**
	 * Per path, the backend operations queued before the exit started to wait ({@link exitWritesDeadline}) that have
	 * not settled: a part of a streamed write stored on such a path moves a quiet exit wait on ({@link _noteStoredPart}).
	 */
	readonly #queuedBeforeExit = new Map<string, number>();
	/**
	 * Per path, the asynchronous writes that took their place in its write order before the exit started to wait and
	 * have not released it: such a write queues its backend operation only once its body is ready, maybe in the exit.
	 */
	readonly #reservedBeforeExit = new Map<string, number>();
	/** The files this store's exit wait has named as not stored, so each is named once. */
	readonly #namedAtExit = new Set<string>();
	#assertExpectedSize(
		path: string,
		expectedSize: number | null | undefined,
		options?: { expectedTag?: JournalTag; pinOwner?: object },
	): void {
		if (expectedSize === undefined) return;
		// A write the database compares by a tag: the caller's own (an explicit base, which may come from a read newer
		// than the listing) or its owner's pin (the listing can be older than the read the pin came from).
		if (this.comparesTags && options?.expectedTag !== undefined) return;
		if (this.#pinOf(path, options?.pinOwner)) return;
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
		if (backend.comparesTags && backend.readStoredRevision) {
			const readStoredRevision = backend.readStoredRevision.bind(backend);
			this.comparesTags = true;
			this.readStoredRevision = async path => {
				if (this.#deferredOpen) await this.pendingOpen();
				return readStoredRevision(path);
			};
			this.pinRevision = (path, revision, owner) => {
				let pins = this.#pins.get(path);
				if (!pins) this.#pins.set(path, (pins = new Map()));
				pins.set(owner, { size: revision.size, tag: revision.tag });
			};
			this.unpinRevision = (path, owner) => {
				const pins = this.#pins.get(path);
				if (!pins?.delete(owner)) return;
				if (pins.size === 0) this.#pins.delete(path);
			};
			this.holdsPin = (path, owner) => this.#pins.get(path)?.has(owner) ?? false;
			// The refusal leaves what drain reports; any other failure, and a refusal nobody recovered, stays there.
			this.dropRecoveredRefusal = refusal => {
				if (!refusal.pinned) return;
				for (const [path, error] of this.#drainErrors) if (error === refusal) this.#drainErrors.delete(path);
			};
		}
		if (backend.readChunks) {
			this.readChunks = chunkReads(
				(path, fromByte) => this.#readChunks(path, fromByte),
				(path, fromByte, maxBytes) => this.#readStoredChunks(path, fromByte, maxBytes),
			);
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
			if (backend.readsStoredRows) {
				this.readTextRefreshing = refreshingTextReads(path => this.#readTextRefreshing(path));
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
	 * error, as `describeFailure` words it, and the next use tries again.
	 * Synchronous reads before the open see only this process's own writes, as
	 * they see no row another process commits until the next refresh, on a
	 * backend that reads no scope; on one that does, they refuse every path, as
	 * nothing is loaded.
	 */
	openOnFirstUse(describeFailure: (err: unknown) => Error = toError): void {
		this.#deferredOpen = async () => {
			try {
				await this.initialize();
			} catch (err) {
				throw describeFailure(err);
			}
		};
	}

	/**
	 * The open {@link openOnFirstUse} deferred, started now if no use has
	 * started it, and shared by every use that waits for it; `undefined` once
	 * the storage is open. A caller awaits only when it is set, so a storage
	 * that opened at once runs every operation with the awaits it always had.
	 */
	pendingOpen(): Promise<void> | undefined {
		const open = this.#deferredOpen;
		if (!open) return undefined;
		this.#opening ??= open().then(
			() => {
				this.#deferredOpen = undefined;
				this.#opening = undefined;
			},
			err => {
				this.#opening = undefined;
				throw err;
			},
		);
		return this.#opening;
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

	/** {@link SessionStorage.refreshChanged}, by the backend's {@link SessionStorageBackend.loadIndexChanges}. */
	async refreshChanged(): Promise<void> {
		if (!this.#backend.loadIndexChanges) return this.refresh();
		if (this.#deferredOpen) await this.pendingOpen();
		// One at a time: two answers can arrive in the other order than the backend gave them, and its sums of the paths
		// then belong to the one that the index no longer has.
		const read = this.#changesRead.then(() => this.#readChanges());
		this.#changesRead = read.catch(() => {});
		return read;
	}

	async #readChanges(): Promise<void> {
		// The hours this call answers for. One whose paths changed is left out of `held`, and counts here even when the
		// store has no file in it, which names no hour.
		const answered = new Set(this.#index.changedHours);
		const held = new Map<number, SessionStorageIndexHour>();
		for (const key of this.#index.keys()) {
			const entry = this.#index.get(key);
			if (!entry) continue;
			const hour = indexHour(entry);
			if (answered.has(hour)) continue;
			const sums = held.get(hour) ?? { files: 0, bytes: 0, offsets: 0 };
			sums.files++;
			sums.bytes += entry.size;
			sums.offsets += entry.mtimeMs - hour * INDEX_HOUR_MS;
			held.set(hour, sums);
		}
		await this.#merge(
			async () => {
				const changes = await this.#backend.loadIndexChanges?.(held);
				for (const hour of changes?.hours ?? []) answered.add(hour);
				return changes?.rows;
			},
			() =>
				[...this.#index.keys()].filter(key => {
					const entry = this.#index.get(key);
					return entry !== undefined && answered.has(indexHour(entry));
				}),
			(_found, kept) => {
				for (const hour of answered) this.#index.changedHours.delete(hour);
				for (const [path, stored] of kept) this.#index.noteHours(this.#index.get(path), stored);
				this.#recordWhole();
			},
		);
	}

	/**
	 * Every path is loaded from now on: the scoped records answer nothing more, and would keep each path loaded by its
	 * key before.
	 */
	#recordWhole(): void {
		this.#loadedAll = true;
		this.#loadedDirs.clear();
		this.#loadedPaths.clear();
		this.#loadedPrefixes.clear();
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
				if (whole) this.#recordWhole();
				else if (!this.#loadedAll) {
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
	 * flight for, or changed while the read ran, keeps its entry: `recordLoaded` gets
	 * each such path that the read answered for, with what it returned for it. A last hold
	 * released on such a path while the read ran is let go only once the
	 * read has recorded its coverage, or failed ({@link _evictReleasedPath}):
	 * a directory the read loaded then keeps the entry, and the path stays
	 * listed and present.
	 */
	async #merge(
		read: () => Promise<Iterable<SessionStorageIndexEntry> | undefined>,
		covered: () => Iterable<string>,
		recordLoaded: (
			found: readonly SessionStorageIndexEntry[],
			kept: ReadonlyArray<readonly [path: string, stored: IndexEntry | undefined]>,
		) => void,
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
			const kept: Array<readonly [string, IndexEntry | undefined]> = [];
			for (const path of covered()) {
				if (fresh.has(path)) continue;
				if (settled(path)) this.#index.delete(path);
				else kept.push([path, undefined]);
			}
			for (const [path, entry] of fresh) {
				if (!settled(path)) {
					kept.push([path, entry]);
					continue;
				}
				this.#index.set(path, entry);
				if (entry.mtimeMs > this.#nextMtimeMs) this.#nextMtimeMs = entry.mtimeMs;
			}
			recordLoaded(found, kept);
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
	 * How long a store wait waits before it says it still waits (see {@link waitSaying}); each later time waits twice
	 * as long as the time before, up to {@link storeWaitLogMaxIntervalMs}. Tests shorten it.
	 * @internal
	 */
	static storeWaitLogIntervalMs = 10_000;

	/**
	 * The longest a store wait that still waits goes without saying so again (see {@link waitSaying}).
	 * @internal
	 */
	static storeWaitLogMaxIntervalMs = 5 * 60_000;

	/**
	 * Without `path`: quiesce every pending backend op, then report the first failure of a drain-tracked op on any
	 * path not reported before. With `path`: wait for the ops queued on `path` alone, then report the first failure
	 * on `path` not reported before. A write still in flight on another path is never waited for, and a failure on
	 * another path is never reported to `path`'s drain: every in-process session writes through one store, so one
	 * session's refused write is no other session's to report, also while no write has landed since it. Either
	 * wait says so while it lasts (see {@link waitSaying}).
	 */
	async drain(path?: string): Promise<void> {
		if (path === undefined) {
			// Quiesce EVERY pending backend operation, not just the drain-tracked
			// fire-and-forget publishes: an atomic write whose commit guard passed
			// just before a terminal seal is still on the wire with
			// `trackDrain: false`, and a graceful shutdown must not return while
			// it can still publish under a reopened path. An asynchronous write
			// still waiting for its turn, or preparing its body, has queued
			// nothing yet, so its place in the write order counts too.
			await this.waitSaying({ path }, "every write of the store", () => [
				...this.#drainPending,
				...this.#pathPending.values(),
				...this.#asyncWriteTail.values(),
			]);
			const first = this.#drainErrors.values().next().value;
			this.#drainErrors.clear();
			if (first) throw first;
			return;
		}
		// The same ops, on `path` alone: every backend operation queued on it, drain-tracked or not, and each
		// asynchronous write that took its place in the path's write order. An operation on a path runs after
		// the ones queued on it before, so the last one queued settles last. With many sessions writing to one
		// store, a moment with no write in flight on any path need not come, so other paths are not waited for.
		await this._settlePath(path);
		this.#throwFailureOf(path);
	}

	/** {@link SessionStorage.drainSessions}. */
	async drainSessions(files: () => readonly string[]): Promise<void> {
		await this.waitSaying({ files: files() }, "the writes of these sessions and their subagents", () =>
			this._openWork(files()),
		);
	}

	/** What is open now on the session files `files` and their subagents' transcripts ({@link keysOfSessions}). */
	protected _openWork(files: readonly string[]): Promise<void>[] {
		return this._pathsWithQueuedWrites()
			.filter(keysOfSessions(files))
			.map(file => this._settleQueuedNow(file));
	}

	ensureDirSync(_dir: string): void {
		// Indexed backends are flat: directories are derived from key prefixes.
	}

	/**
	 * Wait until `path` has no backend operation queued and no asynchronous write holding a place in its write
	 * order; an operation queued meanwhile is waited for too. Reports no failure: that stays for the path's drain.
	 */
	protected async _settlePath(path: string): Promise<void> {
		await this.waitSaying({ path }, "the writes queued for this path", () => {
			const work: Promise<void>[] = [];
			const queued = this.#pathPending.get(path);
			if (queued) work.push(queued);
			const ordered = this.#asyncWriteTail.get(path);
			if (ordered) work.push(ordered);
			return work;
		});
	}

	/**
	 * Wait until `work()` names nothing left. A wait says so when it starts, with what it drains (`subject`: the
	 * path, or the session files) and what it waits for (`waitsFor`), and the paths that still hold a write; again,
	 * as a warning, after {@link IndexedSessionStorage.storeWaitLogIntervalMs} and then after twice the gap before
	 * each time, up to {@link IndexedSessionStorage.storeWaitLogMaxIntervalMs}, while it waits; and how long it
	 * took, once it said so again. A wait that finds nothing to wait for says nothing. The store's own drain waits,
	 * and a backend's (the SQL store's lease releases and blob land), say so through it, so a wait that holds a
	 * session is in the log with what holds it.
	 */
	protected async waitSaying(
		subject: { path?: string; files?: readonly string[] },
		waitsFor: string,
		work: () => Promise<void>[],
	): Promise<void> {
		let pending = work();
		if (pending.length === 0) return;
		const started = Date.now();
		const state = () => {
			const paths = this._pathsWithQueuedWrites();
			return { ...subject, waitsFor, pendingPaths: paths.length, firstPendingPaths: paths.slice(0, 5) };
		};
		logger.debug("Session store drain waits", state());
		let said = false;
		let timer: NodeJS.Timeout | undefined;
		const sayAfter = (delayMs: number) => {
			timer = setTimeout(() => {
				said = true;
				logger.warn("Session store drain still waiting", { ...state(), waitedMs: Date.now() - started });
				sayAfter(Math.min(delayMs * 2, IndexedSessionStorage.storeWaitLogMaxIntervalMs));
			}, delayMs);
			// The wait never holds the process open by itself.
			timer.unref?.();
		};
		sayAfter(IndexedSessionStorage.storeWaitLogIntervalMs);
		try {
			while (pending.length > 0) {
				await Promise.allSettled(pending);
				pending = work();
			}
		} finally {
			clearTimeout(timer);
			if (said) logger.debug("Session store drain waited", { ...subject, waitsFor, waitedMs: Date.now() - started });
		}
	}

	/**
	 * Wait for what is queued on `path` now, not for an operation queued after this call, nor for a line appended after
	 * it ({@link #awaitPath}). Reports no failure.
	 */
	protected async _settleQueuedNow(path: string): Promise<void> {
		await Promise.allSettled([this.#awaitPath(path), this.#asyncWriteTail.get(path)]);
	}

	/**
	 * {@link SessionStorage.drainQueued}: {@link drain} of `path` for the operations queued on it when this is called
	 * ({@link _settleQueuedNow}). A write queued after the call is not waited for, so a session that keeps writing
	 * cannot keep its own flush waiting; the failure of such a write stays for the next drain of `path`.
	 * One wait can still reach past the call: an asynchronous write reserved before it waits, when its turn comes,
	 * for the operations queued on `path` by then ({@link #reserveAsyncWrite}), later ones included. That adds at
	 * most one such round for each reservation ahead at the call, and none for a write queued after the call.
	 * The wait says so while it lasts (see {@link waitSaying}).
	 */
	async drainQueued(path: string): Promise<void> {
		const cutoff = this.#queuedOps;
		const queued = this._settleQueuedNow(path);
		if (this.#pathPending.has(path) || this.#asyncWriteTail.has(path)) {
			let once: Promise<void> | undefined = queued;
			await this.waitSaying({ path }, "the writes queued for this path when the wait began", () => {
				const work = once ? [once] : [];
				once = undefined;
				return work;
			});
		}
		await queued;
		this.#throwFailureOf(path, cutoff);
	}

	/**
	 * Throw the failure a drain of `path` reports ({@link drain}): the first on `path` not reported before. With
	 * `cutoff`, only the failure of an operation queued at or before that place in {@link #queuedOps}: a later one
	 * stays for the next drain.
	 */
	#throwFailureOf(path: string, cutoff = Number.POSITIVE_INFINITY): void {
		const own = this.#drainErrors.get(path);
		if (own && this.#seenBy(own, cutoff, path)) {
			this.#drainErrors.delete(path);
			throw own;
		}
	}

	/** Whether `error` failed an operation on `path` queued at or before place `cutoff` ({@link #failurePlaces}). */
	#seenBy(error: Error, cutoff: number, path: string): boolean {
		const place = this.#failurePlaces.get(error)?.get(path);
		return place === undefined || place <= cutoff;
	}

	/**
	 * Note `error` as seen at `place` on each of `paths` ({@link #failurePlaces}), where it was not seen before or, for
	 * an operation that ran and failed with it, where it waits for no report. False for a `forwarded` failure, which
	 * skipped the operation, when it was seen on every one of them: the failed operation ahead was noted with it.
	 */
	#noteFailure(error: Error, paths: readonly string[], place: number, forwarded: boolean): boolean {
		let places = this.#failurePlaces.get(error);
		if (!places) {
			places = new Map();
			this.#failurePlaces.set(error, places);
		}
		let fresh = !forwarded;
		for (const path of paths) {
			if (places.has(path) && (forwarded || this.#drainErrors.get(path) === error)) continue;
			places.set(path, place);
			fresh = true;
		}
		return fresh;
	}

	/** The paths with a backend operation queued or an asynchronous write holding a place in their write order. */
	protected _pathsWithQueuedWrites(): string[] {
		return [...new Set([...this.#pathPending.keys(), ...this.#asyncWriteTail.keys()])];
	}

	existsSync(path: string): boolean {
		this.#requireLoaded(path);
		return this.#index.has(path);
	}

	existsConfirmedSync(path: string): boolean {
		this.#requireLoaded(path);
		const frames = this.#pendingFrames.get(path);
		if (!frames) {
			const entry = this.#index.get(path);
			return entry !== undefined && !entry.unconfirmed;
		}
		// A removal in flight can remove the content before its op settles (the store runs it before its reply
		// arrives), so the path is unconfirmed until the removal settles.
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
	 */
	confirmWrites(path: string): Promise<void> {
		return this.#awaitPath(path);
	}

	/**
	 * Wait while this store holds over 64 MiB of queued append lines, not
	 * another store's queue. Writers never wait for admission themselves.
	 * A wait logs once after 10 s and records its initial bytes and elapsed
	 * time on settlement; an already-admitted store returns nothing to await.
	 */
	waitForAppendAdmission(signal?: AbortSignal): Promise<void> | undefined {
		return this.#appendAdmission.wait(signal);
	}

	writeTextSync(path: string, content: string, options?: SessionStorageWriteOptions): void {
		this.#requireLoaded(path);
		this.#assertExpectedSize(path, options?.expectedSize, options);
		this.#queueFullWrite(
			path,
			this.#bodies.text(path, content),
			options?.expectedSize,
			callerBase(options),
			options?.pinOwner,
		);
	}

	/**
	 * Streaming {@link writeTextSync}: with a backend that has `writeFullStream`,
	 * spools `lines` to a temporary file, or, where the platform has no account
	 * ids, to compressed blocks in memory, then publishes the body from there.
	 * Without streamed writes it joins the lines directly; an unusable spool
	 * streams repeatable lines (see {@link FullBodies.linesSync}). A subclass
	 * or spy that intercepts {@link writeTextSync} sees full rewrites joined and
	 * routed through it, unless it also intercepts the line writer.
	 */
	writeLinesSync(path: string, lines: Iterable<SessionLine>, options?: SessionStorageWriteOptions): void {
		this.#requireLoaded(path);
		if (
			this.writeTextSync !== IndexedSessionStorage.prototype.writeTextSync &&
			this.writeLinesSync === IndexedSessionStorage.prototype.writeLinesSync
		) {
			this.writeTextSync(path, joinSessionLines(lines), options);
			return;
		}
		this.#assertExpectedSize(path, options?.expectedSize, options);
		this.#queueFullWrite(
			path,
			this.#bodies.linesSync(path, sessionTextLines(lines)),
			options?.expectedSize,
			callerBase(options),
			options?.pinOwner,
		);
	}

	/** Install `body` in the index and queue its publish, tracked by {@link drain}. */
	#queueFullWrite(
		path: string,
		body: FullBody,
		expectedSize: number | null | undefined,
		writeBase: JournalWriteBase | undefined,
		pinOwner: object | undefined,
	): void {
		const previous = this.#index.get(path);
		const mtimeMs = this.#allocMtimeMs();
		this.#setIndex(path, body.byteLength, mtimeMs);
		this.#pushFrame(path, { mtimeMs, previous });
		const write = this.#enqueuePath(
			path,
			// The publish's answer decides the pin alone; the queue hears `void`, as before.
			() =>
				this.#withBase(
					path,
					writeBase,
					pinOwner,
					base => body.publish(mtimeMs, expectedSize, undefined, base),
					published => published,
				).then(() => undefined),
			{ trackDrain: true },
		);
		this.#trackFrame(path, mtimeMs, write);
		if (body.release) void write.then(body.release, body.release);
	}

	/**
	 * Set `path`'s title in the backend's metadata. The index takes only the
	 * update's time: readers read the title with the bytes, from the backend.
	 */
	async updateSessionTitle(path: string, title: SessionTitleUpdate, options?: SessionWriteOwner): Promise<void> {
		if (this.#deferredOpen) await this.pendingOpen();
		await this.#inAsyncWriteOrder([path], async () => {
			if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
			const previous = this.#index.get(path);
			if (!previous) throw enoent(path);
			const mtimeMs = this.#allocMtimeMs();
			this.#index.set(path, { ...previous, mtimeMs });
			this.#pushFrame(path, { mtimeMs, previous, relative: true });
			const pending = this.#enqueuePath(
				path,
				() =>
					this.#withBase(path, undefined, options?.pinOwner, base =>
						this.#backend.updateSessionTitle(path, title, mtimeMs, base),
					),
				{ trackDrain: false },
			);
			this.#trackFrame(path, mtimeMs, pending);
			try {
				await pending;
			} catch (err) {
				throw toError(err);
			}
		});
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
	 * entries of the directories it lists, except in a directory a spelled key
	 * reaches, which lists as a scan of every key does. `dir` must be loaded, by
	 * itself or with a directory above it.
	 */
	listFilesSync(dir: string, pattern: string): string[] {
		const resolvedDir = path.resolve(dir);
		if (!this.#dirLoaded(resolvedDir)) throw new SessionIndexScopeError(dir);
		const spelled = this.#index.spelledFilesIn(resolvedDir, pattern);
		if (spelled) return [...spelled];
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
		const spelled = this.#index.spelledDirsIn(resolvedDir);
		if (spelled) return [...spelled];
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
		if (!this.#dirLoaded(resolvedDir) || this.#index.hasRelativeKeys()) return false;
		const spelledFiles = this.#index.spelledFilesIn(resolvedDir, "*");
		if (spelledFiles) {
			return spelledFiles.length === 0 && this.#index.spelledDirsIn(resolvedDir)?.length === 0;
		}
		return !this.#index.filesIn(resolvedDir)?.size && !this.#index.dirsIn(resolvedDir)?.size;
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

	/**
	 * {@link SessionStorage.trackTranscriptIndex}: the transcript rows under `dir`, read from the per-directory
	 * index ({@link PathIndex.keysUnder}), so a check visits only that tree's keys. A tree this storage has not
	 * loaded has no rows to compare, and a key spelled otherwise than the tree's canonical range is not read by a
	 * refresh of that range: both answer `undefined`, which leaves the caller to discovery.
	 */
	trackTranscriptIndex(dir: string): TranscriptIndexSnapshot | undefined {
		const resolved = path.resolve(dir);
		if (this.#deferredOpen || !this.#dirLoaded(resolved)) return undefined;
		const prefix = artifactsKeyPrefix(resolved);
		const transcriptsUnder = (): string[] => {
			const keys = this.#index.keysUnder(resolved);
			reportKeysVisited(keys.length);
			return keys.filter(key => key.endsWith(".jsonl"));
		};
		const before = new Map<string, IndexEntry>();
		for (const key of transcriptsUnder()) {
			const entry = this.#index.get(key);
			if (!entry || entry.unconfirmed || !key.startsWith(prefix)) return undefined;
			before.set(key, entry);
		}
		return registeredPaths => {
			let count = 0;
			for (const key of transcriptsUnder()) {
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

	get idLookupFallback(): SessionStorage["idLookupFallback"] {
		return this.#backend.idLookupFallback;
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

	/** {@link SessionStorage.findPathsNamedFor}, each file loaded as {@link findPathsById} loads it. */
	async findPathsNamedFor(id: string): Promise<SessionStorageIndexEntry[] | undefined> {
		if (this.#deferredOpen) await this.pendingOpen();
		return this.#loadFound(() => this.#backend.findPathsNamedFor?.(id));
	}

	/** {@link SessionStorage.findTitles}, as the backend answers it; a title update still queued here is not among them. */
	async findTitles(words: readonly string[]): Promise<Array<{ path: string; title: string }> | undefined> {
		if (this.#deferredOpen) await this.pendingOpen();
		return await this.#backend.findTitles?.(words);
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
	 * gives the session's stored time ({@link SessionStorageBackend.readsStoredRows}); the stored text's byte length
	 * is its size.
	 */
	async #readTextRefreshing(path: string): Promise<SessionStorageFullRead> {
		if (this.#deferredOpen) await this.pendingOpen();
		await this.#awaitPath(path);
		// The read the merge below runs.
		const fresh: { read?: SessionStorageFullRead | null } = {};
		await this.#refreshFromRead(path, async () => {
			const read = await this.#backend.readFull(path);
			fresh.read = read;
			if (!read) return null;
			const mtimeMs = read.mtimeMs;
			if (mtimeMs === undefined) {
				throw new Error(`The session store's full read of ${path} returned no stored time`);
			}
			return { path, size: Buffer.byteLength(read.text, "utf-8"), mtimeMs };
		});
		const read = fresh.read;
		if (!read) throw enoent(path);
		return { text: read.text, title: read.title };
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
	 * {@link readText} decodes, the stored ones with the slot of the read's
	 * title over their head (see `titledWindow`), and their size. Both come
	 * from the backend's read, not this storage's index, so an append another
	 * process made since the index loaded is read too. The title slot the
	 * read's title makes stands for the first {@link SESSION_TITLE_SLOT_BYTES}
	 * stored bytes, and for the whole of a shorter body, so with a title the
	 * size is never less than the slot's.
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
	async *#readChunks(path: string, fromByte: number, firstPageBytes?: number): AsyncGenerator<Uint8Array> {
		await this.#prepareChunkRead(path);
		const start = Math.max(0, fromByte);
		yield* titledChunks(this.#backendChunks(path, start, undefined, firstPageBytes), start);
	}

	/**
	 * {@link readChunks} with the `"stored"` view: the backend's start record, then its stored bytes from
	 * `fromByte`, at most `maxBytes` of them, made whole here. The backend's read takes the limit and, when it
	 * keeps to it, fetches no more; {@link storedChunksWithin} cuts the bytes one that ignores it yields past it
	 * (see {@link SessionStorageBackend.readChunks}). Without a limit, the backend's read as it is.
	 */
	async *#readStoredChunks(
		path: string,
		fromByte: number,
		maxBytes: number | undefined,
	): AsyncGenerator<SessionStorageChunk> {
		await this.#prepareChunkRead(path);
		const start = Math.max(0, fromByte);
		if (maxBytes === undefined) {
			yield* this.#backendChunks(path, start);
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
	#backendChunks(
		path: string,
		fromByte: number,
		maxBytes?: number,
		firstPageBytes?: number,
	): AsyncIterable<SessionStorageChunk> {
		return this.#backend.readChunks!(path, fromByte, maxBytes, firstPageBytes);
	}

	/** Read raw stored bytes for confirmation, stopping at the first chunk beyond the intended body's size. */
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

	async scanLines(path: string, visit: (line: string) => boolean, headBytes?: number): Promise<void> {
		// Each line decodes on its own; only the first, the start of the text, drops a byte order mark.
		const rest = new TextDecoder("utf-8", { ignoreBOM: true });
		let decoder = new TextDecoder();
		const lines = new ConcatSink();
		const stopsIn = (chunk: Uint8Array): boolean => {
			for (const line of lines.appendAndFlushLines(chunk)) {
				if (visit(decoder.decode(line))) return true;
				decoder = rest;
			}
			return false;
		};
		if (!this.#backend.readChunks) {
			// A backend without chunked reads is read whole once, as readText reads it.
			if (stopsIn(Buffer.from(await this.readText(path), "utf-8"))) return;
		} else if (headBytes === undefined) {
			for await (const chunk of this.#readChunks(path, 0, SCAN_LINES_READ_BYTES)) if (stopsIn(chunk)) return;
		} else {
			// A backend fetches whole stored parts unless a read names its limit: a scan expected to stop within its
			// first `headBytes` asks for those alone.
			await this.#prepareChunkRead(path);
			const limit = byteLimit(headBytes);
			const head: Uint8Array[] = [];
			let headBytesRead = 0;
			for await (const chunk of titledChunks(storedChunksWithin(this.#backendChunks(path, 0, limit), limit), 0)) {
				head.push(chunk);
				headBytesRead += chunk.byteLength;
				if (stopsIn(chunk)) return;
			}
			if (headBytesRead >= limit) {
				// The rest comes from a read of the whole body from its start, whose first bytes must be the head's:
				// else a full write replaced the file between the two reads, and their lines would mix two bodies.
				const seen = Buffer.concat(head);
				let at = 0;
				for await (const chunk of this.#readChunks(path, 0, SCAN_LINES_READ_BYTES)) {
					const same = Math.min(chunk.byteLength, Math.max(0, headBytesRead - at));
					if (same > 0 && !seen.subarray(at, at + same).equals(chunk.subarray(0, same))) {
						throw new SessionReadConflictError(path);
					}
					at += chunk.byteLength;
					if (same < chunk.byteLength && stopsIn(chunk.subarray(same))) return;
				}
				if (at < headBytesRead) throw new SessionReadConflictError(path);
			}
		}
		// The text after the last newline, "" when the file ends with one, as `split("\n")` yields it.
		visit(decoder.decode(lines.flush()));
	}

	async writeText(path: string, content: string): Promise<void> {
		if (this.#deferredOpen) await this.pendingOpen();
		await this.#inAsyncWriteOrder([path], async () => {
			if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
			const { mtimeMs, title } = this.#indexWrite(path, content);
			const pending = this.#enqueuePath(
				path,
				() =>
					this.#withBase(path, undefined, undefined, base =>
						this.#backend.writeFull(path, content, mtimeMs, title, undefined, base),
					),
				{ trackDrain: false },
			);
			this.#trackFrame(path, mtimeMs, pending);
			await pending;
		});
	}

	async writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		await this.#publishAtomic(path, options, () => this.#bodies.text(path, content));
	}

	/**
	 * Streaming {@link writeTextAtomic}: asynchronously spools `lines` to a temporary file and
	 * publishes it from there, comparing exact raw stored bytes by size and SHA-256 on a failed reply.
	 * Without streamed writes it joins the lines directly; an unusable spool streams repeatable lines
	 * (see {@link FullBodies.lines}). A subclass or spy that intercepts
	 * {@link writeTextAtomic} sees full rewrites joined and routed through it,
	 * unless it also intercepts the line writer, which keeps the streamed path.
	 */
	async writeLinesAtomic(path: string, lines: Iterable<SessionLine>, options?: WriteTextAtomicOptions): Promise<void> {
		if (
			this.writeTextAtomic !== IndexedSessionStorage.prototype.writeTextAtomic &&
			this.writeLinesAtomic === IndexedSessionStorage.prototype.writeLinesAtomic
		) {
			return this.writeTextAtomic(path, joinSessionLines(lines), options);
		}
		await this.#publishAtomic(path, options, () => this.#bodies.lines(path, sessionTextLines(lines)));
	}

	/**
	 * Reserve the path's write order at call time, then prepare the body while
	 * earlier writes settle. A later async writer cannot pass this preparation
	 * or its read-back; synchronous writers still queue and update the index at once.
	 */
	async #publishAtomic(
		path: string,
		options: WriteTextAtomicOptions | undefined,
		prepare: () => FullBody | Promise<FullBody>,
	): Promise<void> {
		if (this.#deferredOpen) await this.pendingOpen();
		const commitGuard = options?.commitGuard;
		if (commitGuard && !commitGuard()) return;
		const reservation = this.#reserveAsyncWrite([path]);
		// Preparation may fail without awaiting the turn; its predecessor's error has its own caller.
		reservation.turn.catch(() => {});
		let body: FullBody | undefined;
		try {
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
			this.#assertExpectedSize(path, options?.expectedSize, options);
			const previous = this.#index.get(path);
			const mtimeMs = this.#allocMtimeMs();
			this.#setIndex(path, ready.byteLength, mtimeMs);
			this.#pushFrame(path, { mtimeMs, previous });
			let refused = false;
			const mayPublish =
				commitGuard &&
				(() => {
					if (commitGuard()) return true;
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
						await this.#withBase(
							path,
							callerBase(options),
							options?.pinOwner,
							base => ready.publish(mtimeMs, options?.expectedSize, mayPublish, base),
							published => published,
						);
						if (refused) return false;
					},
					{ trackDrain: false },
				);
				this.#dropFrame(path, mtimeMs);
			} catch (err) {
				const error = toError(err);
				// A write that carried a tag was refused by the database: a known refusal, never read back as landed.
				if (err instanceof SessionWriteConflictError && err.tagged) {
					this.#failFrame(path, mtimeMs);
					throw error;
				}
				// A write whose outcome the store could not settle is not read back: the read could see the state from
				// before a COMMIT that still lands (see SessionWriteOutcomeUnknownError).
				if (!(error instanceof SessionWriteOutcomeUnknownError)) {
					try {
						// Within the store's deadline for the read-back, past which the outcome is unknown.
						if (await withinReadBackDeadline(path, err, () => ready.isStored())) {
							this.#dropFrame(path, mtimeMs);
							return;
						}
					} catch (readError) {
						if (readError instanceof SessionWriteOutcomeUnknownError) {
							this.#failFrame(path, mtimeMs);
							throw readError;
						}
						// Preserve the original write failure; verification was unavailable.
					}
				}
				this.#failFrame(path, mtimeMs);
				throw error;
			}
		} finally {
			reservation.release();
			body?.release?.();
		}
	}

	rename(src: string, dst: string, options?: SessionWriteOwner): Promise<void> {
		return this.#rename(src, dst, false, options?.pinOwner);
	}

	/**
	 * {@link rename} that never replaces: a `dst` in this store's view, or one
	 * another client committed to the shared store, makes it reject with
	 * `EEXIST` naming `dst`, and neither path changes.
	 */
	renameNoReplace(src: string, dst: string, options?: SessionWriteOwner): Promise<void> {
		return this.#rename(src, dst, true, options?.pinOwner);
	}

	async #rename(src: string, dst: string, noReplace: boolean, pinOwner: object | undefined): Promise<void> {
		if (this.#deferredOpen) await this.pendingOpen();
		const reservation = this.#reserveAsyncWrite([src, dst]);
		try {
			await reservation.turn;
			if (!this.#pathLoaded(src) || !this.#pathLoaded(dst)) await this.#loadPaths([src, dst]);
			const entry = this.#index.get(src);
			if (!entry) throw enoent(src);
			if (src === dst) {
				await this.#enqueuePath(
					src,
					// A rename onto itself changes no row: the owner's pin stays.
					() =>
						this.#withBase(
							src,
							undefined,
							pinOwner,
							base => this.#backend.move(src, dst, entry.mtimeMs, false, base),
							() => false,
						),
					{ trackDrain: false },
				);
				return;
			}
			const dstPrevious = this.#index.get(dst);
			if (noReplace && dstPrevious) throw eexist(dst);
			this.#index.delete(src);
			this.#index.set(dst, { ...entry });
			const dstFrame: IndexAppend = { mtimeMs: entry.mtimeMs, previous: dstPrevious };
			this.#pushFrame(src, {
				mtimeMs: entry.mtimeMs,
				previous: entry,
				removal: true,
				movedTo: { path: dst, frame: dstFrame },
			});
			this.#pushFrame(dst, dstFrame);
			try {
				await this.#enqueuePaths(
					[src, dst],
					() =>
						this.#withBase(src, undefined, pinOwner, base =>
							this.#backend.move(src, dst, entry.mtimeMs, noReplace, base),
						),
					{ trackDrain: false },
				);
				this.#dropFrame(src, entry.mtimeMs);
				this.#dropFrame(dst, entry.mtimeMs);
			} catch (err) {
				this.#failFrame(src, entry.mtimeMs);
				this.#failFrame(dst, entry.mtimeMs);
				throw toError(err);
			}
		} finally {
			reservation.release();
		}
	}

	async unlink(path: string): Promise<void> {
		if (this.#deferredOpen) await this.pendingOpen();
		const reservation = this.#reserveAsyncWrite([path]);
		try {
			await reservation.turn;
			if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
			const previous = this.#index.get(path);
			if (!previous) throw enoent(path);
			this.#index.delete(path);
			this.#pushFrame(path, { mtimeMs: previous.mtimeMs, previous, removal: true });
			try {
				await this.#enqueuePath(
					path,
					() => this.#withBase(path, undefined, undefined, base => this.#backend.remove([path], undefined, base)),
					{ trackDrain: false },
				);
				this.#dropFrame(path, previous.mtimeMs);
			} catch (err) {
				this.#failFrame(path, previous.mtimeMs);
				throw toError(err);
			}
		} finally {
			reservation.release();
		}
	}

	async deleteSessionWithArtifacts(
		sessionPath: string,
		options?: { historyDbPath?: string; statsDbPath?: string; recapJournalPath?: string } & SessionDeleteBase,
	): Promise<void> {
		if (this.#deferredOpen) await this.pendingOpen();
		const artifactsDir = sessionPath.slice(0, -6);
		const prefix = artifactsDir.endsWith("/") ? artifactsDir : `${artifactsDir}/`;
		// The keys spelled under the session key's own stem, as the delete has always selected them (by the raw
		// prefix the backend's range delete takes, never by another spelling of the directory or the directory they
		// resolve to): a key of another spelling (`target.jsonl`, `./target.jsonl`, the absolute key) stays.
		const sessionPaths = (): string[] => [sessionPath, ...this.#keysWithPrefix(prefix)];
		const reservation = this.#reserveAsyncWrite(sessionPaths());
		try {
			await reservation.turn;
			// The refresh captures rows committed so far. SQL, and Redis with a done
			// path index, also remove directory rows found when deletion takes its
			// locks. Redis without a done index removes only the captured paths.
			await this.refresh({ prefixes: [prefix], paths: [sessionPath] });
			await this.#awaitPath(sessionPath);
			const sessionEntry = this.#index.get(sessionPath);
			if (!sessionEntry) throw enoent(sessionPath);
			// Capture the transcript before removal. History/stats are purged once
			// the transcript is gone (on a successful remove, or after a partial
			// remove that already dropped the transcript), so a remove that failed
			// before touching it does not drop rows for a live session. An
			// unreadable transcript still deletes; its id cannot be resolved.
			let content: string | undefined;
			try {
				content = await this.readText(sessionPath);
			} catch {}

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

			let removeError: Error | undefined;
			try {
				await this.#enqueuePaths(
					paths,
					() =>
						this.#withBase(sessionPath, deleteBase(options), options?.pinOwner, base =>
							this.#backend.remove(paths, prefix, base),
						),
					{ trackDrain: false },
				);
				for (const [path] of previous) this.#dropFrame(path, sessionEntry.mtimeMs);
			} catch (err) {
				// Restore the index even if removal reached the backend before its
				// acknowledgement failed. A manager must re-establish the row with
				// a size-checked full publish before appending again.
				for (const [path] of previous) this.#failFrame(path, sessionEntry.mtimeMs);
				removeError = toError(err);
				// A backend that removes the transcript before failing (a non-transactional
				// backend, or a commit/script whose reply was lost after deleting the
				// transcript) leaves the transcript already gone. A later retry cannot read
				// its id back, so purge with the captured content once the backend confirms
				// the transcript is gone.
				let transcriptGone = false;
				try {
					transcriptGone = (await this.#backend.readFull(sessionPath)) === null;
				} catch {}
				if (!transcriptGone) throw removeError;
			}
			// Best-effort: a busy dashboard store never fails the delete itself.
			try {
				purgeDeletedSessionRows(sessionPath, {
					content,
					historyDbPath: options?.historyDbPath,
					statsDbPath: options?.statsDbPath,
					recapJournalPath: options?.recapJournalPath,
				});
			} catch {}
			if (removeError) throw removeError;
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
		} finally {
			reservation.release();
		}
	}

	/** A writer of `path`, which must be loaded: a truncate or an append extends the size the index holds. */
	openWriter(
		path: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void; pinOwner?: object },
	): SessionStorageWriter {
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

	_queueTruncate(path: string, mtimeMs: number, getError?: () => Error | undefined, pinOwner?: object): Promise<void> {
		const tracked = this.#enqueuePath(
			path,
			async () => {
				const error = getError?.();
				if (error) throw error;
				await this.#withBase(path, undefined, pinOwner, base => this.#backend.truncate(path, mtimeMs, base));
			},
			{ trackDrain: true },
		);
		this.#trackFrame(path, mtimeMs, tracked);
		return tracked;
	}

	_appendForWriter(path: string, line: string): IndexAppend {
		const mtimeMs = this.#allocMtimeMs();
		const previous = this.#index.get(path);
		const size = (previous?.size ?? 0) + byteLength(line);
		this.#setIndex(path, size, mtimeMs, previous);
		return { mtimeMs, previous, relative: true };
	}

	/**
	 * Queue the publish of `line` on `path`: it joins the path's batch still
	 * gathering lines ({@link #gathering}), or starts one, which goes to the
	 * backend once the path's earlier operations settle. The promise is the
	 * line's own outcome; its index frame and its bytes of this store's
	 * queued appends ({@link AppendAdmission}) settle with it.
	 */
	_queueAppend(
		path: string,
		line: string,
		append: IndexAppend,
		getError?: () => Error | undefined,
		pinOwner?: object,
	): Promise<void> {
		const { mtimeMs } = append;
		const bytes = byteLength(line);
		this.#pushFrame(path, append);
		const queued: QueuedLine = { line, bytes, frame: append, getError, settled: Promise.withResolvers(), pinOwner };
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
			{ trackDrain: true, abortOnPredecessorFailure: true, onAbort: fail },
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
	 * none is appended again. Bytes a write resolves with, which the store held
	 * already and the index counted again, leave the index ({@link #uncount}).
	 */
	async #appendLines(path: string, lines: readonly QueuedLine[]): Promise<void> {
		if (this.#backend.appendBatch && lines.length > 1 && appendsChain(lines)) {
			try {
				const counted = await this.#withBase(path, undefined, lines[0].pinOwner, base =>
					this.#backend.appendBatch!(
						path,
						lines.map(queued => queued.line),
						lines[lines.length - 1].frame.mtimeMs,
						lines[0].frame.previous?.size ?? 0,
						base,
					),
				);
				if (counted) this.#uncount(path, lines[0].frame, counted);
				for (const queued of lines) queued.settled.resolve();
				return;
			} catch (err) {
				if (!(err instanceof SessionAppendBatchRolledBackError)) throw err;
			}
		}
		for (const queued of lines) {
			const error = queued.getError?.();
			if (error) throw error;
			const counted = await this.#withBase(path, undefined, queued.pinOwner, base =>
				this.#backend.append(path, queued.line, queued.frame.mtimeMs, queued.frame.previous?.size ?? 0, base),
			);
			if (counted) this.#uncount(path, queued.frame, counted);
			queued.line = "";
			queued.settled.resolve();
		}
	}

	/** `owner`'s pin of `path` ({@link SessionStorage.pinRevision}); none for a write without an owner. */
	#pinOf(path: string, owner: object | undefined): Pin | undefined {
		return owner === undefined ? undefined : this.#pins.get(path)?.get(owner);
	}

	/** Set `owner`'s pin of `path` to `next`, or drop it, when it is still `pin` (a later pin of the owner stays). */
	#settlePin(path: string, owner: object, pin: Pin, next: Pin | undefined): void {
		const pins = this.#pins.get(path);
		if (pins?.get(owner) !== pin) return;
		if (next) {
			pins.set(owner, next);
			return;
		}
		pins.delete(owner);
		if (pins.size === 0) this.#pins.delete(path);
	}

	/**
	 * Run the backend write `write` of `path`, which `owner` makes, with its base: the caller's when it carries a
	 * tag, else `owner`'s pin of the path when it set one (its size in place of the caller's), else the caller's. A
	 * pin another caller set is never sent. Every backend write of this storage takes its base here, when it starts,
	 * not when it is queued: a write queued behind the one that commits the pin carries none. Its outcome settles the
	 * pin it found: a write that changed the row by its own answer (`wrote` of its result; a publish its commit guard
	 * cancelled and a rename onto itself answer false) releases it, and only that owner's; one that changed nothing
	 * and a refusal keep it, and a refusal of the pin itself is marked `pinned`. Any other failure leaves its outcome
	 * unknown: the pin matches nothing until the owner's next write reads the row ({@link #settleUnknown}).
	 */
	async #withBase<T>(
		path: string,
		callerBase: JournalWriteBase | undefined,
		owner: object | undefined,
		write: (base: JournalWriteBase | undefined) => Promise<T>,
		wrote: (result: T) => boolean = () => true,
	): Promise<T> {
		let pin = this.#pinOf(path, owner);
		if (pin?.unknown && owner !== undefined && callerBase?.expectedTag === undefined) {
			pin = await this.#settleUnknown(path, owner, pin);
		}
		const base: JournalWriteBase | undefined =
			pin && callerBase?.expectedTag === undefined
				? { ...callerBase, expectedSize: pin.size, expectedTag: pin.tag, pinned: true }
				: callerBase;
		let result: T;
		try {
			result = await write(base);
		} catch (err) {
			if (err instanceof SessionWriteConflictError && base?.pinned) err.pinned = true;
			if (pin && owner !== undefined && !isKnownRefusal(err)) {
				this.#settlePin(path, owner, pin, unknownOutcome(pin));
			}
			throw err;
		}
		if (pin && owner !== undefined && wrote(result)) this.#settlePin(path, owner, pin, undefined);
		return result;
	}

	/**
	 * Settle `owner`'s pin of `path` after a write of the owner whose outcome is unknown ({@link Pin}'s `unknown`),
	 * before the owner's next write sends a base: read the revision the row holds now. The row the pin names is the
	 * row that write left untouched, and the pin holds again. Any other row is not the one the owner read: the pin
	 * matches nothing, so the write is refused as a pinned refusal. A read that fails rejects the write with its
	 * error and leaves the pin as it was.
	 */
	async #settleUnknown(path: string, owner: object, pin: Pin): Promise<Pin | undefined> {
		const found = await this.readStoredRevision!(path);
		const untouched = pin.unknown !== undefined && sameRevision(pin.unknown, found);
		this.#settlePin(path, owner, pin, untouched ? pin.unknown : { size: pin.size, tag: NO_JOURNAL_TAG });
		return this.#pinOf(path, owner);
	}

	/**
	 * Take `bytes` out of what the index counted on `path` after `frame`'s write, which found them stored already: the
	 * entry each frame queued after it restores on failure, through the frames whose entry keeps the size of the one
	 * before it, then the path's entry. A frame that sets the size outright (a full write, a truncation, a removal)
	 * has its restored entry lowered, and the index past it stays; a rename's source frame hands on to the
	 * destination: the frames queued there after the rename's, then its entry, the same way.
	 */
	#uncount(path: string, frame: IndexAppend, bytes: number): void {
		const lower = (entry: IndexEntry | undefined): IndexEntry | undefined =>
			entry && { ...entry, size: Math.max(0, entry.size - bytes) };
		let at = path;
		let after: IndexAppend = frame;
		for (;;) {
			const frames = this.#pendingFrames.get(at) ?? [];
			const start = frames.indexOf(after);
			let next: { path: string; frame: IndexAppend } | undefined;
			let stopped = false;
			for (const later of start < 0 ? [] : frames.slice(start + 1)) {
				later.previous = lower(later.previous);
				if (later.relative) continue;
				if (later.movedTo) next = later.movedTo;
				stopped = true;
				break;
			}
			if (next) {
				at = next.path;
				after = next.frame;
				continue;
			}
			if (!stopped) {
				const entry = this.#index.get(at);
				if (entry) this.#index.set(at, lower(entry) ?? entry);
			}
			return;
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

	/**
	 * Index `content` at `path` optimistically under a fresh mtime and queue its frame; returns the entry it
	 * replaced, the mtime and the title slot update the backend publish carries.
	 */
	#indexWrite(
		path: string,
		content: string,
	): { previous: IndexEntry | undefined; mtimeMs: number; title: SessionTitleUpdate | undefined } {
		const previous = this.#index.get(path);
		const mtimeMs = this.#allocMtimeMs();
		const title = titleUpdateFromSlot(parseTitleSlotFromContent(content));
		this.#setIndex(path, byteLength(content), mtimeMs);
		this.#pushFrame(path, { mtimeMs, previous });
		return { previous, mtimeMs, title };
	}

	#pushFrame(path: string, frame: IndexAppend): void {
		this.#touch(path);
		const frames = this.#pendingFrames.get(path);
		if (frames) frames.push(frame);
		else this.#pendingFrames.set(path, [frame]);
	}

	/** Remove the frame queued at `mtimeMs`; returns it with the frame queued after it, or undefined when none is. */
	#dropFrame(path: string, mtimeMs: number): { frame: IndexAppend; next: IndexAppend | undefined } | undefined {
		const frames = this.#pendingFrames.get(path);
		if (!frames) return undefined;
		const index = frames.findIndex(frame => frame.mtimeMs === mtimeMs);
		if (index < 0) return undefined;
		const [frame] = frames.splice(index, 1);
		const next = frames[index];
		if (frames.length === 0) this.#pendingFrames.delete(path);
		return frame ? { frame, next } : undefined;
	}

	/**
	 * Drop the frame of an op that never published. A newer frame was queued
	 * on top of this op's unpublished entry, so it inherits this frame's
	 * previous entry, keeping the oldest live frame's previous durable state.
	 */
	#abandonFrame(path: string, mtimeMs: number): void {
		const dropped = this.#dropFrame(path, mtimeMs);
		if (dropped?.next) dropped.next.previous = dropped.frame.previous;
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
		const dropped = this.#dropFrame(path, mtimeMs);
		if (!dropped) return;
		const { frame: failed, next } = dropped;
		const previous =
			failed.removal && failed.previous ? { ...failed.previous, unconfirmed: true as const } : failed.previous;
		if (next === undefined) {
			const current = this.#index.get(path);
			if (current === undefined || current.mtimeMs === mtimeMs) this.#restoreIndex(path, previous);
		} else next.previous = previous;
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
		const place = ++this.#queuedOps;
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
		// Unset while the operation is skipped, which forwards the failure that skipped it.
		let ran = false;
		const operation = (this.#deferredOpen ? settled.then(() => this.pendingOpen()) : settled)
			.then(
				() => {
					ran = true;
					return task();
				},
				// Skipped, by a failed predecessor or a failed deferred open: the caller hears why first.
				onAbort &&
					(err => {
						onAbort(err);
						throw err;
					}),
			)
			// A task that wrote nothing (`false`) settles as one that wrote.
			.then(() => {});
		const tracked = operation.catch(err => {
			const error = toError(err);
			// A skipped operation forwards a failure noted where it was first seen, which a drain may have reported since.
			if (options.trackDrain && !this.#noteFailure(error, unique, place, !ran)) throw error;
			// A write the claim fence refused changed nothing, and its caller
			// republishes those entries elsewhere: no durable write is missing.
			if (options.trackDrain && !(error instanceof SessionLeaseLostError)) {
				for (const path of unique) if (!this.#drainErrors.has(path)) this.#drainErrors.set(path, error);
			}
			throw error;
		});
		const tail = tracked.catch(() => {});
		for (const path of unique) {
			this.#pathTails.set(path, tail);
			this.#pathPending.set(path, tracked);
		}
		this.#armExitWait();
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
		this.#countForExit(unique, operation);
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
	 * Reserve all paths at once, before preparation or any await. An early
	 * failure releases only its own place, never letting a later write pass
	 * unsettled predecessors. Backend operations queued synchronously are
	 * awaited when the async turn arrives, so they retain their immediate order.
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
		this.#armExitWait();
		if (exitWaitStarted === undefined) this.#reserveBeforeExit(unique, settled.promise);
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

	async #inAsyncWriteOrder(paths: readonly string[], write: () => Promise<void>): Promise<void> {
		const reservation = this.#reserveAsyncWrite(paths);
		try {
			await reservation.turn;
			await write();
		} finally {
			reservation.release();
		}
	}

	/**
	 * Make a process exit wait for the writes queued on this store: postmortem's exit-only callback, registered once
	 * at the store's first write, which holds the store only weakly. At exit it waits until no write is queued on the
	 * whole store, or until the exit's deadline ({@link exitWritesDeadline}), and then names each file whose write was
	 * not stored. It is no `afterOthers` callback, so a SQL store's lease release, which is, starts once this has
	 * settled. In an exit it is registered again by the next write once its wait ended, and postmortem runs a
	 * registration made during the exit at once and waits for it: a write queued later in the exit (a session that a
	 * teardown closes, or whose aborted run ends then) is waited for too, until the same deadline. A close in a running
	 * process still waits for its own files alone (`SessionManager.close`): only the exit, when no session goes on,
	 * waits for every one. The wait bounds itself, so postmortem's pass holds for it as long as it lasts.
	 */
	#armExitWait(): void {
		if (this.#cancelExitWait) return;
		const store = new WeakRef(this);
		const waitAtExit = (reason: postmortem.Reason): Promise<void> | undefined => {
			const live = store.deref();
			return live === undefined ? undefined : live.#waitAtExit(reason);
		};
		this.#cancelExitWait = postmortem.register("session-store-writes", waitAtExit, {
			exitOnly: true,
			deadlineMs: EXIT_WAIT_HOLD_MS,
		});
	}

	/** Whether any write is queued on the store, or holds its place in a path's write order. */
	#hasQueuedWrites(): boolean {
		return this.#pathPending.size > 0 || this.#asyncWriteTail.size > 0 || this.#drainPending.size > 0;
	}

	/**
	 * The exit callback of {@link #armExitWait}: no promise when nothing is queued, so such an exit does not wait. The
	 * first exit callback of any store starts the exit's wait, with the rule `reason` gives it, also when it finds
	 * nothing queued.
	 */
	#waitAtExit(reason: postmortem.Reason): Promise<void> | undefined {
		exitWritesDeadline(reason);
		if (!this.#hasQueuedWrites()) {
			this.#disarmExitWait();
			return undefined;
		}
		return this.#waitForQueuedWrites();
	}

	/**
	 * Cancel this store's exit wait, so the next write registers it again. Called in the same tick as the check that
	 * found the store idle or the deadline passed, so no write queued in between goes without a wait.
	 */
	#disarmExitWait(): void {
		this.#cancelExitWait?.();
		this.#cancelExitWait = undefined;
	}

	/**
	 * Wait until no write is queued on the store, also one queued meanwhile, until the exit's deadline, read again each
	 * time it is reached, as a quiet wait's moves on ({@link exitWritesDeadline}); then name what is left. A quiet wait
	 * that lasts {@link EXIT_WAIT_NOTICE_MS} from the exit's start says on stderr how many files it waits for; a Ctrl+C
	 * ends it, and a SIGTERM or SIGHUP bounds it ({@link listenWhileQuiet}).
	 */
	async #waitForQueuedWrites(): Promise<void> {
		const unlisten = listenWhileQuiet();
		let notice: NodeJS.Timeout | undefined;
		if (exitWaitRule === "quiet") {
			const startedAt = exitWaitStarted ?? Date.now();
			notice = setTimeout(
				() => sayExitWaits(this._pathsWithQueuedWrites().length),
				Math.max(0, startedAt + EXIT_WAIT_NOTICE_MS - Date.now()),
			);
			notice.unref();
		}
		try {
			while (this.#hasQueuedWrites()) {
				const left = exitWritesDeadline() - Date.now();
				if (left <= 0) {
					reportUnstored(this._pathsWithQueuedWrites(), this.#namedAtExit);
					return;
				}
				await settledWithin(
					[...this.#drainPending, ...this.#pathPending.values(), ...this.#asyncWriteTail.values()],
					left,
				);
			}
		} finally {
			clearTimeout(notice);
			unlisten();
			this.#disarmExitWait();
		}
	}

	/**
	 * Count `operation`, queued on `paths`, for a quiet exit wait ({@link exitWritesDeadline}) when it was queued
	 * before the wait started, or on a path where an asynchronous write that took its place before then still holds
	 * it: its landing, and each part of it stored ({@link _noteStoredPart}), start the wait's clock again. A write
	 * queued once the wait started does not, so a session that goes on writing through the exit does not hold it.
	 */
	#countForExit(paths: readonly string[], operation: Promise<void>): void {
		if (exitWaitStarted !== undefined && !paths.some(path => this.#reservedBeforeExit.has(path))) return;
		countUp(this.#queuedBeforeExit, paths);
		void operation.then(
			() => {
				countDown(this.#queuedBeforeExit, paths);
				noteExitLanding();
			},
			() => countDown(this.#queuedBeforeExit, paths),
		);
	}

	/** Count the place an asynchronous write took on `paths` before the exit started to wait, until `released`. */
	#reserveBeforeExit(paths: readonly string[], released: Promise<void>): void {
		countUp(this.#reservedBeforeExit, paths);
		void released.then(() => countDown(this.#reservedBeforeExit, paths));
	}

	/**
	 * A part of a streamed full write of `path` is stored, before the write lands whole: a backend that stores such a
	 * write part by part says so for each (the SQL store, per transaction of parts). When the path's write was queued
	 * before the exit started to wait, a quiet wait starts its clock again.
	 */
	protected _noteStoredPart(path: string): void {
		if (this.#queuedBeforeExit.has(path)) noteExitLanding();
	}
}

class IndexedSessionStorageWriter implements SessionStorageWriter {
	#storage: IndexedSessionStorage;
	readonly #path: string;
	#closed = false;
	#error: Error | undefined;
	#onError: ((err: Error) => void) | undefined;
	#pendingChain: Promise<void> = Promise.resolve();
	/** Whose pin this writer's writes send ({@link SessionWriteOwner}). */
	readonly #pinOwner: object | undefined;

	constructor(
		storage: IndexedSessionStorage,
		path: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void; pinOwner?: object },
	) {
		this.#storage = storage;
		this.#path = path;
		this.#onError = options?.onError;
		this.#pinOwner = options?.pinOwner;
		if ((options?.flags ?? "a") === "w") {
			const mtimeMs = storage._truncateForWriter(path);
			this.#trackPromise(storage._queueTruncate(path, mtimeMs, () => this.#error, this.#pinOwner));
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

	appendSync(line: string): void {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
		// Local index is updated immediately; remote publish stays ordered on the
		// path queue. Callers that need remote durability still await append()/flush().
		const append = this.#storage._appendForWriter(this.#path, line);
		void this.#trackPromise(this.#storage._queueAppend(this.#path, line, append, () => this.#error, this.#pinOwner));
	}

	async append(line: string): Promise<void> {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
		const append = this.#storage._appendForWriter(this.#path, line);
		await this.#trackPromise(this.#storage._queueAppend(this.#path, line, append, () => this.#error, this.#pinOwner));
	}

	async flush(): Promise<void> {
		if (this.#error) throw this.#error;
		await this.#pendingChain;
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
