import * as fs from "node:fs";
import * as path from "node:path";
import { APP_NAME, ConcatSink, isEnoent, logger, postmortem, toError } from "@oh-my-pi/pi-utils";
import { mapWithConcurrencyLimitAllSettled } from "../task/parallel";
import {
	JournalAdmissionRefused,
	type JournalOutcome,
	type JournalPin,
	type JournalRevision,
	type JournalTag,
	type JournalTitle,
	type JournalWriteBase,
	NO_JOURNAL_TAG,
	newRequestId,
	type PinToken,
	type RequestExpectation,
	type RequestResult,
	type RequestSettle,
	type RequestRevision,
	sameRevision,
	type SessionWriteRequest,
	storedDigest,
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
	SessionLeaseLostError,
	sessionLeaseId,
	sessionLeaseRoot,
	type SessionAppendOptions,
	type SessionDeleteBase,
	type SessionDeleteOutcome,
	type SessionWriteAnswer,
	SessionWriteConflictError,
	SessionWriteHandle,
	SessionWriteHandleForeignError,
	SessionWriteHandleMismatchError,
	SessionWriteNotSentError,
	SessionWriteOutcomeUnknownError,
	type SessionWriteOwner,
	SessionWriteVoidError,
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
import { eexist, enoent, SessionIndexScopeError, SessionIndexUnconfirmedError } from "./session-storage-errors";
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
	readChunks?(path: string, fromByte: number, maxBytes?: number): AsyncIterable<SessionStorageChunk>;
	/**
	 * SQL storage: reads return a {@link JournalRevision}, and every write takes a trailing
	 * {@link JournalWriteBase}, whose `expectedTag` is compared beside the size on the row the write locks. Other
	 * backends leave it unset and ignore the base.
	 */
	readonly comparesTags?: boolean;
	/** The revision `path`'s row holds now, from one statement. Only with {@link comparesTags}. */
	readStoredRevision?(path: string): Promise<JournalRevision>;
	/**
	 * SQL storage (CHAIN9): every journal write carries a {@link SessionWriteRequest} on its base and commits one
	 * receipt; it resolves `{ outcome, result }` ({@link JournalOutcome}) or rejects with a known refusal (`not
	 * sent`), `SessionWriteVoidError`, or `SessionWriteOutcomeUnknownError` (the settle could not decide). Any other
	 * rejection is an attempt that never handed its `COMMIT` over: `not sent`.
	 */
	readonly takesReceipts?: boolean;
	/**
	 * Settle `request` by its id (CHAIN9 section 4): insert `void` unless a receipt is there, then read it, on a fresh
	 * connection within the read-back deadline. Only with {@link takesReceipts}.
	 */
	settleRequest?(request: SessionWriteRequest): Promise<RequestSettle>;
	/**
	 * Ids whose terminal result the owner consumed (CHAIN9 section 4b): their receipts are deleted inside the store's
	 * next journal write's transaction, only once every attempt and settle of the id got a terminal answer. Only with
	 * {@link takesReceipts}.
	 */
	releaseRequests?(ids: readonly string[]): void;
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
	): Promise<JournalOutcome | void>;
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
	): Promise<JournalOutcome | void>;
	/**
	 * Append `line`. `expectedSize` is the size this store's index held for
	 * `path` before the append, which a backend that guards appends (SQL
	 * storage that claims sessions) checks the shared backend's size against,
	 * rejecting with `SessionWriteConflictError` when another writer changed
	 * the file since; others ignore it.
	 */
	append(
		path: string,
		line: string,
		mtimeMs: number,
		expectedSize?: number,
		base?: JournalWriteBase,
	): Promise<JournalOutcome | void>;
	/**
	 * Set the session's title metadata and time; its stored bytes and size stay as they are. Rejects with
	 * `ENOENT`, writing nothing, when the store holds no session at `path`.
	 */
	updateSessionTitle(
		path: string,
		title: SessionTitleUpdate,
		mtimeMs: number,
		base?: JournalWriteBase,
	): Promise<JournalOutcome | void>;
	truncate(path: string, mtimeMs: number, base?: JournalWriteBase): Promise<JournalOutcome | void>;
	/**
	 * Remove each of `paths` with its time and title metadata. With `dir` (a
	 * key prefix ending in `/`), SQL backends and Redis with a done path index
	 * also remove rows found under it when the removal takes its locks. Redis
	 * without a done index removes only `paths`. A later row is kept whole,
	 * with its parts, id row and references.
	 */
	remove(paths: string[], dir?: string, base?: JournalWriteBase): Promise<JournalOutcome | void>;
	/**
	 * Move `src`'s bytes, time and title metadata to `dst`, replacing what
	 * `dst` held. With `noReplace` a `dst` the shared store holds, including
	 * one another client commits while the move runs, makes it reject with
	 * `EEXIST` naming `dst` and change neither path.
	 */
	move(
		src: string,
		dst: string,
		mtimeMs: number,
		noReplace?: boolean,
		base?: JournalWriteBase,
	): Promise<JournalOutcome | void>;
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
	/** A relative frame's bytes: its entry is the one before it grown by them (0 for a title update). */
	bytes?: number;
	/** An absolute frame's own entry, or `null` for a removal: what it leaves whatever came before it. */
	leaves?: IndexEntry | null;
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

/** The journal writes a request carries (CHAIN9 section 1), one transaction each. */
type RequestKind = "append" | "write" | "title" | "truncate" | "remove" | "move";

/**
 * A request's state in its path-queue entry (CHAIN9 section 2): `fresh` until an attempt hands its `COMMIT` over
 * without a commit proof (`ambiguous`, settlement only), or it ends: `done` (`written` or `replayed`), `void`, or
 * `refused` (a fresh request proved `not sent`).
 */
type RequestState = "fresh" | "ambiguous" | "done" | "void" | "refused";

/**
 * What a conclusive request changes in its owner's pins (CHAIN9 section 7), by kind: the path an append, a whole
 * write, a title update or a truncate leaves, with the bytes or the title it sets; a move's two paths; every path a
 * delete removes.
 */
type RequestEffect =
	| { readonly kind: "append"; readonly path: string; readonly text: string }
	| {
			readonly kind: "write";
			readonly path: string;
			/** The payload's UTF-8 byte length: a create's pin needs the row to be exactly its payload. */
			readonly bytes: number;
			readonly stored: Bun.CryptoHasher | undefined;
			readonly title: JournalTitle | undefined;
	  }
	| { readonly kind: "title"; readonly path: string; readonly title: JournalTitle }
	| { readonly kind: "truncate"; readonly path: string }
	| { readonly kind: "move"; readonly src: string; readonly dst: string; readonly noReplace: boolean }
	| { readonly kind: "remove"; readonly paths: readonly string[] };

/**
 * One request's path-queue entry (CHAIN9 section 2): the request (its id, its frozen tokens and expectations), its
 * kind, paths and payload digest, which its handle binds, its owner, its state, and its conclusive outcome. The
 * entry is independent of the owner's pin, so a pin a restore or an adoption replaces never drops a pending request.
 */
interface RequestEntry {
	readonly kind: RequestKind;
	/** Every path the request names; the first is the one its errors name. */
	readonly paths: readonly string[];
	readonly digest: string;
	readonly owner: object | undefined;
	/** Tokens frozen at queue time; expectations frozen once (from the pin when formed, else by `onBase`). */
	readonly tokens: Map<string, PinToken>;
	readonly expect: Map<string, RequestExpectation>;
	readonly request: SessionWriteRequest;
	readonly handle: SessionWriteHandle;
	readonly terminal: PromiseWithResolvers<JournalOutcome>;
	readonly effect: RequestEffect;
	/** A delete whose target set the first attempt froze under its lock. */
	frozenTargets: boolean;
	/** Whether the request's expectations were formed from its owner's pins (its first attempt starts it). */
	formed: boolean;
	state: RequestState;
	/** The owner's pin of each slot the request may update, as the request's first attempt found it. */
	readonly pinsBefore: Map<string, Pin | undefined>;
	/** The conclusive outcome, `done`. */
	answer?: JournalOutcome;
	/** The conclusive error: `void`, or the refusal that ended a fresh request. */
	error?: Error;
	/** The last settle's answer while the request is ambiguous: what a call meets until a settle decides. */
	unknown?: SessionWriteOutcomeUnknownError;
	/**
	 * An append's dependencies (r6 section 13, 23:35Z): the earlier append requests of its path in this store still
	 * pending when its frame was built. One that ended `void` refuses it before its attempt ({@link #runRequest}).
	 */
	dependsOn?: readonly RequestEntry[];
	/**
	 * A whole write's publish guard: `admit` asks it after the tokens, in the same synchronous step with the `COMMIT`
	 * hand-off (CHAIN9 section 7).
	 */
	guard?: () => boolean;
}

/** The SHA-256 (hex) of `parts`, each length-prefixed, so two payloads that join to the same text differ. */
function payloadDigest(...parts: readonly (string | number | boolean | null | undefined)[]): string {
	const hasher = new Bun.CryptoHasher("sha256");
	for (const part of parts) {
		const text = part === undefined ? "\u0000u" : part === null ? "\u0000n" : String(part);
		hasher.update(`${Buffer.byteLength(text, "utf8")}:`).update(text);
	}
	return hasher.digest("hex");
}

/** An index entry from a request's result: the size of the row it left at the write's time; `null` removed. */
function resultEntry(revision: RequestRevision | undefined, mtimeMs: number): IndexEntry | null {
	return revision === undefined || revision.size < 0 ? null : { size: revision.size, mtimeMs };
}

/** `stored` fed `lines` after the bytes it holds, in a copy: the bytes an append of them leaves. None stays none. */
function storedAfter(stored: Bun.CryptoHasher | undefined, lines: readonly string[]): Bun.CryptoHasher | undefined {
	if (!stored) return undefined;
	const next = stored.copy();
	for (const line of lines) next.update(line);
	return next;
}

/**
 * The caller's base of a write from its options: a tag makes one, and so does a create-only size (`null`), which
 * stays create-only whatever pin the write's owner holds.
 */
function callerBase(options: SessionStorageWriteOptions | undefined): JournalWriteBase | undefined {
	if (!options) return undefined;
	if (options.expectedTag === undefined) return options.expectedSize === null ? { expectedSize: null } : undefined;
	return { expectedSize: options.expectedSize, expectedTag: options.expectedTag };
}

/** A delete's base from its options: a size alone is a base too (the held drop's). */
function deleteBase(options: SessionDeleteBase | undefined): JournalWriteBase | undefined {
	if (!options || (options.expectedSize === undefined && options.expectedTag === undefined)) return undefined;
	return { expectedSize: options.expectedSize, expectedTag: options.expectedTag };
}

const RESOLVED = Promise.resolve();

/**
 * How long a process exit waits, at most, for the writes still queued on its session stores, from the first exit
 * callback of a store (see {@link exitWritesDeadline}). It ends before postmortem's 10 s pass deadline, so the lines
 * that name what was not stored still come out, and a SQL store's lease release, which starts once the wait settles,
 * still has time to delete its rows.
 */
const EXIT_WAIT_BOUND_MS = 7_000;
/** When this process's exit stops waiting for queued session writes; set by the first exit callback of a store. */
let exitWaitUntil: number | undefined;

/**
 * When this process's exit stops waiting for the writes still queued on its session stores: the first call starts
 * the bound ({@link EXIT_WAIT_BOUND_MS}), and every store's wait, and a SQL store's lease release at exit, share it.
 * Called only from exit-only callbacks, so only once the process exits.
 */
export function exitWritesDeadline(): number {
	exitWaitUntil ??= Date.now() + EXIT_WAIT_BOUND_MS;
	return exitWaitUntil;
}

/** Whether every one of `work` settles within `ms`; the timer does not keep the process alive. */
async function settledWithin(work: readonly Promise<unknown>[], ms: number): Promise<"done" | "timeout"> {
	const { promise: timeout, resolve } = Promise.withResolvers<"timeout">();
	const timer = setTimeout(() => resolve("timeout"), ms);
	timer.unref();
	try {
		return await Promise.race([Promise.allSettled(work).then(() => "done" as const), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Name each of `files`, whose queued writes the exit stopped waiting for, once on stderr and once in the log; `named`
 * holds the files this store named already. The write can still land before the process ends, so its entries may
 * be lost, not surely.
 */
function reportUnstored(files: readonly string[], named: Set<string>): void {
	for (const file of files) {
		if (named.has(file)) continue;
		named.add(file);
		logger.error("Session store: a write was not stored when the exit stopped waiting; its entries may be lost", {
			file,
			waitedMs: EXIT_WAIT_BOUND_MS,
		});
		// A terminal its owner declared gone can block a write to fd 2 (see postmortem.declareTerminalDead).
		if (postmortem.isTerminalDeclaredDead()) continue;
		try {
			fs.writeSync(
				2,
				`${APP_NAME}: the session store did not store a write to ${file} within ${EXIT_WAIT_BOUND_MS / 1000} s of exit; its last entries may be lost\n`,
			);
		} catch {}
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

	has(key: string): boolean {
		return this.#entries.has(key);
	}

	get(key: string): IndexEntry | undefined {
		return this.#entries.get(key);
	}

	set(key: string, entry: IndexEntry): void {
		this.#rebaseRelativeKeys();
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
		if (this.#entries.delete(key)) {
			this.#link(key, -1, this.#relativeDirs.get(key) ?? path.resolve(path.dirname(key)));
			this.#relativeDirs.delete(key);
			this.#climbing.delete(key);
			if (this.#spelledKeys.delete(key)) this.#invalidateSpelledAncestors();
			else this.#invalidateSpelledListings();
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

/**
 * An owner's pin of a path ({@link SessionStorage.pinRevision}): the revision the owner's next backend write of the
 * path is compared against, and, in `stored`, the bytes the owner's own last write (or the read it adopted) left
 * there, when known. After a write of the owner whose outcome is unknown (an ambiguous request, CHAIN9 section 8),
 * its tag is {@link NO_JOURNAL_TAG}, so the pin names no revision and no write is sent with it, and `unknown` holds
 * the pin it had before that write. The request is settled by its id (the caller's retry, the next write of the path,
 * or close); its conclusive answer sets the pin by the token and authority rules (section 7), and `void` puts
 * `unknown` back.
 */
type Pin = JournalPin;

export class IndexedSessionStorage implements SessionStorage {
	/**
	 * Sync writes only update {@link #index} and queue the remote publish, so a
	 * caller tracking a durable byte size must wait for {@link drain}.
	 */
	readonly defersSyncPublish = true;
	/** Set when the backend compares tags ({@link SessionStorageBackend.comparesTags}), with the calls below. */
	readonly comparesTags?: boolean;
	readStoredRevision?: (path: string) => Promise<JournalRevision>;
	pinRevision?: (path: string, revision: Pin, owner: object) => void;
	unpinRevision?: (path: string, owner: object) => void;
	holdsPin?: (path: string, owner: object) => boolean;
	pinnedRevision?: (path: string, owner: object) => Pin | undefined;
	pinMatches?: (path: string, owner: object, revision: JournalRevision) => boolean | undefined;
	pinSameBytes?: (
		path: string,
		owner: object,
		revision: JournalRevision,
		storedSha256: string,
		token: PinToken,
	) => boolean | undefined;
	pinToken?: (path: string, owner: object) => PinToken;
	dropRecoveredRefusal?: (refusal: SessionWriteConflictError) => void;
	/** Set when the backend takes receipts ({@link SessionStorageBackend.takesReceipts}): CHAIN9's requests. */
	readonly takesReceipts?: boolean;
	settleRequests?: (paths: readonly string[]) => Promise<void>;
	reconcile?: (paths: readonly string[]) => Promise<void>;
	isUnconfirmed?: (path: string) => boolean;
	/**
	 * Each path's pins ({@link SessionStorage.pinRevision}), by the owner that set each: the base the owner's next
	 * backend write of the path sends, the revision of the read the owner adopted or of its last write that landed. A
	 * write sends its own owner's pin and no other.
	 */
	readonly #pins = new Map<string, Map<object, Pin>>();
	/**
	 * Each pin slot's token, by owner and then path, also of a slot that holds no pin: replaced by every
	 * change from outside the owner's write path ({@link pinRevision}, {@link unpinRevision}, {@link pinSameBytes}),
	 * never by the owner's own writes. A slot with no entry here has its path's empty-slot token ({@link #tokenOf}).
	 * The owner is held weakly, so the slots of a closed owner, such as a closed session manager, go with it.
	 */
	readonly #tokens = new WeakMap<object, Map<string, PinToken>>();
	/** Whether the backend takes receipts: every journal write is a request (CHAIN9). */
	readonly #takesReceipts: boolean;
	/** The requests this storage minted, by handle: a handle not here is another storage's, or this one's closed. */
	#requests = new WeakMap<SessionWriteHandle, RequestEntry>();
	/** Set by {@link close}: every handle minted before is foreign from then. */
	#closed = false;
	/** Each path's requests that are ambiguous or unknown, in queue order (CHAIN9 section 8). */
	readonly #ambiguous = new Map<string, Set<RequestEntry>>();
	/**
	 * The read fence's counter (CHAIN9 section 5): every read takes a ticket when it starts; every mark, `written`
	 * result and request that becomes ambiguous takes one when it happens.
	 */
	#ticket = 0;
	/**
	 * Per key: `changed`, the ticket of its last mark, `written` result or ambiguous request; `accepted`, its last read.
	 * An entry is kept only while a read in flight may be refused by it ({@link #pruneFence}): a read that starts later
	 * takes a newer ticket than any entry, so no entry refuses it.
	 */
	readonly #fence = new Map<string, { changed: number; accepted: number }>();
	/** The tickets of the reads in flight, each added as its read starts and removed as it ends. */
	readonly #readsInFlight = new Set<number>();
	/** The keys, present or absent, whose entry is unconfirmed (CHAIN9 section 5). */
	readonly #unconfirmed = new Set<string>();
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
	/**
	 * Writes a caller holds back on each path and will queue soon ({@link holdWriteTurn}): a drain and the exit wait
	 * wait for them as for a queued write.
	 */
	readonly #writeHolds = new Map<string, Set<Promise<void>>>();
	#nextMtimeMs = 0;
	/** Paths changed locally while each in-flight backend read of the index ({@link #merge}) ran. */
	readonly #refreshWindows = new Set<Set<string>>();
	/**
	 * The first failure of a drain-tracked backend op per path, until a {@link drain} of that path, or a
	 * drain with no path, reports it. A failure is reported only for its own paths: on a store that every
	 * in-process session shares, another session's refused write is not this session's to report.
	 */
	readonly #drainErrors = new Map<string, Error>();
	/**
	 * The receipt requests of each path whose drain-tracked call failed `unknown` or `void` (CHAIN9), which {@link drain}
	 * reports by each request's state at drain time ({@link #drainRequestReport}); never in {@link #drainErrors}.
	 */
	readonly #drainRequests = new Map<string, Set<RequestEntry>>();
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
		this.#takesReceipts = backend.takesReceipts === true;
		if (this.#takesReceipts) {
			this.takesReceipts = true;
			this.settleRequests = paths => this.#settleRequestsOf(paths);
			this.reconcile = paths => this.#reconcile(paths);
			this.isUnconfirmed = path => this.#unconfirmed.has(path);
		}
		if (backend.comparesTags && backend.readStoredRevision) {
			const readStoredRevision = backend.readStoredRevision.bind(backend);
			this.comparesTags = true;
			this.readStoredRevision = async path => {
				if (this.#deferredOpen) await this.pendingOpen();
				return readStoredRevision(path);
			};
			this.pinRevision = (path, revision, owner) => {
				this.#replaceToken(path, owner);
				let pins = this.#pins.get(path);
				if (!pins) this.#pins.set(path, (pins = new Map()));
				// A pin `pinnedRevision` gave (a snapshot's) comes back as it was: its revision, the bytes and title it
				// holds, and, for a pin taken while a write of the owner was ambiguous, the pin before that write
				// (`unknown`): such a pin names no revision until that write is settled by its id (CHAIN9 section 8).
				pins.set(owner, {
					size: revision.size,
					tag: revision.tag,
					...(revision.stored ? { stored: revision.stored } : {}),
					...(revision.title ? { title: revision.title } : {}),
					...(revision.unknown ? { unknown: revision.unknown } : {}),
				});
			};
			this.unpinRevision = (path, owner) => {
				const pins = this.#pins.get(path);
				if (!pins?.delete(owner)) return;
				this.#replaceToken(path, owner);
				if (pins.size === 0) this.#pins.delete(path);
			};
			this.pinToken = (path, owner) => this.#tokenOf(path, owner);
			this.holdsPin = (path, owner) => this.#pins.get(path)?.has(owner) ?? false;
			this.pinnedRevision = (path, owner) => this.#pins.get(path)?.get(owner);
			this.pinMatches = (path, owner, revision) => {
				const pin = this.#pins.get(path)?.get(owner);
				if (!pin) return undefined;
				const named = pin.unknown ?? pin;
				if (named.tag === NO_JOURNAL_TAG) return undefined;
				return sameRevision(named, revision);
			};
			this.pinSameBytes = (path, owner, revision, storedSha256, token) => {
				const pins = this.#pins.get(path);
				const pin = pins?.get(owner);
				if (!pins || !pin || revision === "absent") return undefined;
				const known = pin.unknown ?? pin;
				if (known.stored === undefined) return undefined;
				// A slot replaced since the caller's read began (a restore of a newer revision of the same bytes): the
				// read is older than the slot, and the slot stays (CHAIN9 section 7).
				if (this.#tokenOf(path, owner) !== token) return false;
				if (known.size !== revision.size || storedDigest(known.stored) !== storedSha256) return false;
				this.#replaceToken(path, owner);
				pins.set(owner, {
					size: revision.size,
					tag: revision.tag,
					stored: known.stored,
					...(known.title ? { title: known.title } : {}),
				});
				return true;
			};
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
			this.#asyncWriteTail.has(file) ||
			this.#writeHolds.has(file)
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
			// drops a key of another spelling (a relative key) that resolves under it. A key the store holds as
			// unconfirmed with no entry (a create whose outcome it does not know) is in the range too (CHAIN9 section 5).
			() =>
				whole
					? [...this.#index.keys(), ...this.#markedUnindexedKeys("")]
					: [
							...dirs.flatMap(dir => this.#keysCoveredBy(artifactsKeyPrefix(dir))),
							...prefixes.flatMap(prefix => this.#keysCoveredBy(prefix)),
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
		// The read's own ticket, taken as it starts (CHAIN9 section 5's read fence).
		const ticket = ++this.#ticket;
		this.#readsInFlight.add(ticket);
		try {
			const rows = await read();
			if (rows === undefined) return undefined;
			const found = [...rows];
			const fresh = new Map<string, IndexEntry>();
			for (const row of found) fresh.set(row.path, { size: row.size, mtimeMs: row.mtimeMs });
			const settled = (path: string): boolean => !window.has(path) && !this.#pendingFrames.has(path);
			// On a storage that takes receipts the fence decides too: a key changed by a mark, a `written` result or an
			// ambiguous request since the read began, or read by a newer read already, keeps what it has. A marked key
			// with frames queued takes the observation under them.
			const observe = (path: string, entry: IndexEntry | undefined): void => {
				if (!this.#takesReceipts) {
					if (!settled(path)) return;
					if (entry) this.#index.set(path, entry);
					else this.#index.delete(path);
					return;
				}
				if (!this.#admitsRead(path, ticket)) return;
				if (settled(path)) {
					if (entry) this.#index.set(path, entry);
					else this.#index.delete(path);
				} else if (this.#unconfirmed.has(path)) {
					this.#rebaseFrames(path, entry);
				} else return;
				this.#accept(path, ticket);
			};
			for (const path of covered()) {
				if (!fresh.has(path)) observe(path, undefined);
			}
			for (const [path, entry] of fresh) {
				observe(path, entry);
				if (entry.mtimeMs > this.#nextMtimeMs) this.#nextMtimeMs = entry.mtimeMs;
			}
			recordLoaded(found);
			return found;
		} finally {
			this.#readsInFlight.delete(ticket);
			this.#pruneFence();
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

	/**
	 * The keys that start with `prefix` as spelled that a read of that range answers for: those the index holds
	 * ({@link #keysWithPrefix}) and those the store holds as unconfirmed with no entry ({@link #markedUnindexedKeys}).
	 */
	#keysCoveredBy(prefix: string, visit?: (visited: number) => void): string[] {
		return [...this.#keysWithPrefix(prefix, visit), ...this.#markedUnindexedKeys(prefix)];
	}

	/**
	 * The keys that start with `prefix` as spelled that the store holds as unconfirmed and its index holds no entry
	 * for: a create whose outcome it does not know (r6 section 13, 00:05Z, (a)). `""` gives every such key.
	 */
	#markedUnindexedKeys(prefix: string): string[] {
		const keys: string[] = [];
		for (const key of this.#unconfirmed) if (!this.#index.has(key) && key.startsWith(prefix)) keys.push(key);
		return keys;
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
	 * How often a store wait that still waits says so again (see {@link waitSaying}). Tests shorten it.
	 * @internal
	 */
	static storeWaitLogIntervalMs = 10_000;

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
				...[...this.#writeHolds.values()].flatMap(holds => [...holds]),
			]);
			const request = this.#drainRequestReport();
			if (request) throw request;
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
		const request = this.#drainRequestReport(path);
		if (request) throw request;
		const own = this.#drainErrors.get(path);
		this.#drainErrors.delete(path);
		if (own) throw own;
	}

	/**
	 * Keep a drain-tracked failure for {@link drain}. A receipt request's `unknown` or `void` failure is kept as its
	 * request, whose state drain reads when it reports (r6 section 13, 23:23Z); any other failure as the first
	 * error of each path, reported once, as before.
	 */
	#noteDrainFailure(paths: Iterable<string>, error: Error): void {
		const request =
			(error instanceof SessionWriteOutcomeUnknownError || error instanceof SessionWriteVoidError) && error.handle
				? this.#requests.get(error.handle)
				: undefined;
		for (const path of paths) {
			if (request) {
				let pending = this.#drainRequests.get(path);
				if (!pending) this.#drainRequests.set(path, (pending = new Set()));
				pending.add(request);
			} else if (!this.#drainErrors.has(path)) {
				this.#drainErrors.set(path, error);
			}
		}
	}

	/**
	 * What {@link drain} reports of the kept receipt requests of `path` (of every path when undefined), each by its state
	 * now (r6 section 13, 23:23Z): `done` leaves silently; `void`, or a refusal, is reported once and leaves; one
	 * still undecided stays, and each drain reports it as `unknown` with its handle until it is decided.
	 */
	#drainRequestReport(path?: string): Error | undefined {
		const sets = path === undefined ? [...this.#drainRequests.values()] : [this.#drainRequests.get(path)];
		for (const pending of sets) {
			for (const entry of pending ?? []) {
				if (entry.state === "ambiguous" || entry.state === "fresh") {
					return entry.unknown ?? new SessionWriteOutcomeUnknownError(entry.paths[0]!, undefined, entry.handle);
				}
				for (const at of entry.paths) {
					const kept = this.#drainRequests.get(at);
					kept?.delete(entry);
					if (kept?.size === 0) this.#drainRequests.delete(at);
				}
				if (entry.state !== "done" && entry.error) return entry.error;
			}
		}
		return undefined;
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
			work.push(...(this.#writeHolds.get(path) ?? []));
			return work;
		});
	}

	/**
	 * Wait until `work()` names nothing left. A wait says so when it starts, with what it drains (`subject`: the
	 * path, or the session files) and what it waits for (`waitsFor`), and the paths that still hold a write; again,
	 * as a warning, at every {@link IndexedSessionStorage.storeWaitLogIntervalMs} while it waits; and how long it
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
		const timer = setInterval(() => {
			said = true;
			logger.warn("Session store drain still waiting", { ...state(), waitedMs: Date.now() - started });
		}, IndexedSessionStorage.storeWaitLogIntervalMs);
		// The wait never holds the process open by itself.
		timer.unref?.();
		try {
			while (pending.length > 0) {
				await Promise.allSettled(pending);
				pending = work();
			}
		} finally {
			clearInterval(timer);
			if (said) logger.debug("Session store drain waited", { ...subject, waitsFor, waitedMs: Date.now() - started });
		}
	}

	/**
	 * Wait for what is queued on `path` now, not for an operation queued after this call, nor for a line appended after
	 * it ({@link #awaitPath}). Reports no failure.
	 */
	protected async _settleQueuedNow(path: string): Promise<void> {
		await Promise.allSettled([
			this.#awaitPath(path),
			this.#asyncWriteTail.get(path),
			...(this.#writeHolds.get(path) ?? []),
		]);
	}

	/** The paths with a backend operation queued or an asynchronous write holding a place in their write order. */
	protected _pathsWithQueuedWrites(): string[] {
		return [...new Set([...this.#pathPending.keys(), ...this.#asyncWriteTail.keys(), ...this.#writeHolds.keys()])];
	}

	existsSync(path: string): boolean {
		this.#requireLoaded(path);
		this.#refuseUnconfirmed(path);
		return this.#index.has(path);
	}

	existsConfirmedSync(path: string): boolean {
		this.#requireLoaded(path);
		if (this.#unconfirmed.has(path)) return false;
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

	writeTextSync(path: string, content: string, options?: SessionStorageWriteOptions): SessionWriteHandle | void {
		this.#requireLoaded(path);
		const retried = this.#retriedFullWrite(path, () => this.#bodies.text(path, content), options);
		if (retried) return retried;
		this.#assertExpectedSize(path, options?.expectedSize, options);
		return this.#queueFullWrite(
			path,
			this.#bodies.text(path, content),
			options?.expectedSize,
			callerBase(options),
			options?.pinOwner,
		);
	}

	/**
	 * A synchronous full write's retry with `options.retry` (CHAIN9 section 2): its request's handle, whose settle (an
	 * ambiguous request's) is queued in the path's order, with no new attempt and no index change; `undefined` for a
	 * call without a handle. The body is read only to check its payload against the handle's.
	 */
	#retriedFullWrite(
		path: string,
		body: () => FullBody,
		options: SessionStorageWriteOptions | undefined,
	): SessionWriteHandle | undefined {
		if (!options?.retry || !this.#takesReceipts) return undefined;
		const prepared = body();
		let digest: string;
		try {
			digest = this.#bodyDigest(prepared);
		} finally {
			prepared.release?.();
		}
		const entry = this.#retried(options.retry, "write", [path], digest);
		const answer = this.#answerRetry(entry);
		answer.catch(() => undefined);
		this.#trackRetry(path, answer);
		return entry.handle;
	}

	/** Hold a synchronous retry's settle as a queued write of `path` for {@link drain}, which reports its failure. */
	#trackRetry(path: string, answer: Promise<unknown>): void {
		const tracked = answer.then(() => undefined);
		this.#drainPending.add(tracked);
		tracked
			.catch(err => this.#noteDrainFailure([path], toError(err)))
			.finally(() => this.#drainPending.delete(tracked));
	}

	/** The payload digest of a full write's body (CHAIN9 section 2): its bytes and its title slot. */
	#bodyDigest(body: FullBody): string {
		const stored = body.stored();
		return payloadDigest(
			"write",
			stored ? storedDigest(stored) : undefined,
			body.byteLength,
			JSON.stringify(body.title ?? null),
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
	writeLinesSync(
		path: string,
		lines: Iterable<SessionLine>,
		options?: SessionStorageWriteOptions,
	): SessionWriteHandle | void {
		this.#requireLoaded(path);
		if (
			this.writeTextSync !== IndexedSessionStorage.prototype.writeTextSync &&
			this.writeLinesSync === IndexedSessionStorage.prototype.writeLinesSync
		) {
			return this.writeTextSync(path, joinSessionLines(lines), options);
		}
		const body = this.#bodies.linesSync(path, sessionTextLines(lines));
		if (options?.retry && this.#takesReceipts) {
			try {
				return this.#retriedFullWrite(path, () => body, options);
			} finally {
				body.release?.();
			}
		}
		this.#assertExpectedSize(path, options?.expectedSize, options);
		return this.#queueFullWrite(path, body, options?.expectedSize, callerBase(options), options?.pinOwner);
	}

	/**
	 * Install `body` in the index and queue its publish, tracked by {@link drain}. On a storage that takes receipts
	 * the publish is one request, whose handle this returns.
	 */
	#queueFullWrite(
		path: string,
		body: FullBody,
		expectedSize: number | null | undefined,
		writeBase: JournalWriteBase | undefined,
		pinOwner: object | undefined,
	): SessionWriteHandle | undefined {
		const previous = this.#index.get(path);
		const mtimeMs = this.#allocMtimeMs();
		this.#setIndex(path, body.byteLength, mtimeMs);
		this.#pushFrame(path, { mtimeMs, previous, leaves: { size: body.byteLength, mtimeMs } });
		if (this.#takesReceipts) {
			const entry = this.#formRequest("write", [path], this.#bodyDigest(body), pinOwner, {
				kind: "write",
				path,
				bytes: body.byteLength,
				stored: body.stored(),
				title: { title: body.title },
			});
			const write = this.#enqueueRequest(
				entry,
				[{ path, mtimeMs }],
				{ trackDrain: true },
				base => body.publish(mtimeMs, expectedSize, undefined, base),
				writeBase,
			);
			write.catch(() => undefined);
			if (body.release) void write.then(body.release, body.release);
			return entry.handle;
		}
		const write = this.#enqueuePath(
			path,
			() =>
				this.#withBase(writeBase, base => body.publish(mtimeMs, expectedSize, undefined, base)).then(
					() => undefined,
				),
			{ trackDrain: true },
		);
		this.#trackFrame(path, mtimeMs, write);
		if (body.release) void write.then(body.release, body.release);
		return undefined;
	}

	/**
	 * Set `path`'s title in the backend's metadata. The index takes only the
	 * update's time: readers read the title with the bytes, from the backend.
	 */
	async updateSessionTitle(
		path: string,
		title: SessionTitleUpdate,
		options?: SessionWriteOwner,
	): Promise<SessionWriteAnswer | void> {
		if (this.#deferredOpen) await this.pendingOpen();
		const digest = payloadDigest("title", JSON.stringify(title));
		// A retry answers its request's outcome before any preflight (CHAIN9 section 6).
		if (options?.retry && this.#takesReceipts)
			return this.#answerRetry(this.#retried(options.retry, "title", [path], digest));
		let answer: SessionWriteAnswer | undefined;
		// Its tokens are taken when the call is queued, before its turn (CHAIN9 section 7; r6 section 13, 14:07Z).
		const tokens = this.#takeTokens("title", [path], options?.pinOwner);
		await this.#inAsyncWriteOrder([path], async () => {
			if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
			if (this.#takesReceipts) {
				await this.#settleAhead([path]);
				await this.#reconcileMarked([path]);
			}
			const previous = this.#index.get(path);
			if (!previous) throw enoent(path);
			const mtimeMs = this.#allocMtimeMs();
			this.#index.set(path, { ...previous, mtimeMs });
			this.#pushFrame(path, { mtimeMs, previous, relative: true, bytes: 0 });
			if (this.#takesReceipts) {
				const entry = this.#formRequest(
					"title",
					[path],
					digest,
					options?.pinOwner,
					{
						kind: "title",
						path,
						title: { title },
					},
					tokens,
				);
				const outcome = await this.#enqueueRequest(entry, [{ path, mtimeMs }], { trackDrain: false }, base =>
					this.#backend.updateSessionTitle(path, title, mtimeMs, base),
				);
				if (outcome) answer = { ...outcome, handle: entry.handle };
				return;
			}
			const pending = this.#enqueuePath(
				path,
				() => this.#withBase(undefined, base => this.#backend.updateSessionTitle(path, title, mtimeMs, base)),
				{ trackDrain: false },
			);
			this.#trackFrame(path, mtimeMs, pending);
			try {
				await pending;
			} catch (err) {
				throw toError(err);
			}
		});
		return answer;
	}

	/**
	 * Queue `entry`'s attempt on its frames' paths ({@link #runRequest}) and answer the call's own outcome: its frames
	 * settle by the attempt's answer, or, when the queue skips the attempt (a failed predecessor, a failed deferred
	 * open), fail as not sent with the request refused.
	 */
	async #enqueueRequest(
		entry: RequestEntry,
		frames: readonly { readonly path: string; readonly mtimeMs: number }[],
		options: EnqueueOptions,
		send: (base: JournalWriteBase) => Promise<JournalOutcome | void | boolean>,
		callerBase?: JournalWriteBase,
	): Promise<JournalOutcome | undefined> {
		let ran = false;
		let answer: JournalOutcome | false = false;
		const settle = (how: "written" | "marked" | "failed", result?: RequestResult): void =>
			this.#settleFrames(entry, frames, how, result);
		try {
			await this.#enqueuePaths(
				entry.paths,
				async () => {
					ran = true;
					answer = await this.#runRequest(entry, callerBase, send, settle);
					if (answer === false) return false;
				},
				options,
			);
		} catch (err) {
			if (!ran) {
				const refusal = new SessionWriteNotSentError(entry.paths[0]!, err, entry.handle);
				this.#refuse(entry, refusal);
				settle("failed");
				throw refusal;
			}
			throw err;
		}
		return answer === false ? undefined : answer;
	}

	statSync(path: string): SessionStorageStat {
		this.#requireLoaded(path);
		this.#refuseUnconfirmed(path);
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
		await this.#settledPath(path);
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
		const segments = pattern.split("/");
		const spelled = this.#index.spelledFilesIn(resolvedDir, pattern);
		if (spelled) return [...spelled, ...this.#markedUnindexed(resolvedDir, segments)];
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
		return [...out, ...this.#markedUnindexed(resolvedDir, segments)];
	}

	/**
	 * The keys below `dir` whose path there matches `segments` that the store holds as unconfirmed and its index holds
	 * no entry for (a create whose outcome is not known): a listing names them, and their stat and existence reads throw
	 * {@link SessionIndexUnconfirmedError} (r6 section 13, 00:05Z, (a)).
	 */
	#markedUnindexed(dir: string, segments: readonly string[]): string[] {
		const out: string[] = [];
		for (const key of this.#unconfirmed) {
			if (this.#index.has(key)) continue;
			const relative = path.relative(dir, path.resolve(key));
			if (
				relative === "" ||
				relative === ".." ||
				relative.startsWith(`..${path.sep}`) ||
				path.isAbsolute(relative)
			) {
				continue;
			}
			const parts = relative.split(path.sep);
			if (parts.length === segments.length && parts.every((part, i) => matchesGlobSegment(part, segments[i]))) {
				out.push(key);
			}
		}
		return out;
	}

	/** The names of the directories directly inside `dir` that hold a key, at any depth; `dir` must be loaded. */
	listDirsSync(dir: string): string[] {
		const resolvedDir = path.resolve(dir);
		if (!this.#dirLoaded(resolvedDir)) throw new SessionIndexScopeError(dir);
		const spelled = this.#index.spelledDirsIn(resolvedDir);
		const names = spelled ? [...spelled] : [...(this.#index.dirsIn(resolvedDir)?.keys() ?? [])];
		if (!spelled) reportKeysVisited(names.length);
		// A directory that holds a marked key the index does not hold is named too, as listFilesSync names the key
		// (r6 section 13, 00:18Z, case C (a)).
		const named = new Set(names);
		for (const name of this.#markedUnindexedDirs(resolvedDir)) {
			if (!named.has(name)) {
				named.add(name);
				names.push(name);
			}
		}
		return names;
	}

	/** The names of the directories directly inside `dir` below which a marked key lies that the index does not hold. */
	#markedUnindexedDirs(dir: string): string[] {
		const out = new Set<string>();
		for (const key of this.#unconfirmed) {
			if (this.#index.has(key)) continue;
			const parts = path.relative(dir, path.resolve(key)).split(path.sep);
			if (parts.length >= 2 && parts[0] !== "" && parts[0] !== ".." && !path.isAbsolute(parts[0])) out.add(parts[0]);
		}
		return [...out];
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

	/**
	 * {@link SessionStorage.listUnderSync}: the loaded keys that start with `prefix`, whose names match `pattern`. A key
	 * the store holds as unconfirmed with no entry is named too, as {@link listFilesSync} names it: a tree copy or move
	 * then reads it by its key, or reports it.
	 */
	listUnderSync(prefix: string, pattern: string): string[] {
		if (!this.#prefixLoaded(prefix)) throw new SessionIndexScopeError(prefix);
		return this.#keysCoveredBy(prefix, reportKeysVisited).filter(key =>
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
		await this.#settledPath(path);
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
		this.#refuseUnconfirmed(path);
		return this.#index.has(path);
	}

	/**
	 * Refuse an answer about `path` while its entry is unconfirmed (CHAIN9 section 5; U1, r6 section 13, 21:44Z): a typed
	 * {@link SessionIndexUnconfirmedError}, never a size or a presence the store may not hold.
	 */
	#refuseUnconfirmed(path: string): void {
		if (this.#unconfirmed.has(path)) throw new SessionIndexUnconfirmedError(path);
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
		await this.#settledPath(path);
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
		await this.#settledPath(path);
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
		await Promise.all(held.map(file => this.#settledPath(file)));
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
		await this.#settledPath(path);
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
		// A key the store holds as unconfirmed is read by its key, whether or not the index holds an entry for it (a
		// create whose outcome is not known; r6 section 13, 00:05Z, (a)).
		if (!this.#index.has(path) && !this.#unconfirmed.has(path)) throw enoent(path);
		await this.#settledPath(path);
	}

	/**
	 * The backend's chunked read from `fromByte`, asked for at most `maxBytes` bytes when given (a backend that
	 * ignores the limit reads on), from a backend that advertised chunked reads in the constructor: the start
	 * record, then the stored bytes.
	 */
	#backendChunks(path: string, fromByte: number, maxBytes?: number): AsyncIterable<SessionStorageChunk> {
		return this.#backend.readChunks!(path, fromByte, maxBytes);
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

	async writeText(
		path: string,
		content: string,
		options?: Pick<SessionWriteOwner, "retry">,
	): Promise<SessionWriteAnswer | void> {
		if (this.#deferredOpen) await this.pendingOpen();
		// A retry answers its request's outcome, as writeTextAtomic's does (CHAIN9 section 2).
		if (options?.retry && this.#takesReceipts) {
			return this.#answerWriteRetry(path, options.retry, () => this.#bodies.text(path, content));
		}
		let answer: SessionWriteAnswer | undefined;
		await this.#inAsyncWriteOrder([path], async () => {
			if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
			const { mtimeMs, title } = this.#indexWrite(path, content);
			if (this.#takesReceipts) {
				const body = this.#bodies.text(path, content);
				const entry = this.#formRequest("write", [path], this.#bodyDigest(body), undefined, {
					kind: "write",
					path,
					bytes: body.byteLength,
					stored: body.stored(),
					title: { title },
				});
				body.release?.();
				const outcome = await this.#enqueueRequest(entry, [{ path, mtimeMs }], { trackDrain: false }, base =>
					this.#backend.writeFull(path, content, mtimeMs, title, undefined, base),
				);
				if (outcome) answer = { ...outcome, handle: entry.handle };
				return;
			}
			const pending = this.#enqueuePath(
				path,
				() =>
					this.#withBase(undefined, base =>
						this.#backend.writeFull(path, content, mtimeMs, title, undefined, base),
					),
				{ trackDrain: false },
			);
			this.#trackFrame(path, mtimeMs, pending);
			await pending;
		});
		return answer;
	}

	async writeTextAtomic(
		path: string,
		content: string,
		options?: WriteTextAtomicOptions,
	): Promise<SessionWriteAnswer | void> {
		return this.#publishAtomic(path, options, () => this.#bodies.text(path, content));
	}

	/**
	 * Streaming {@link writeTextAtomic}: asynchronously spools `lines` to a temporary file and
	 * publishes it from there, comparing exact raw stored bytes by size and SHA-256 on a failed reply.
	 * Without streamed writes it joins the lines directly; an unusable spool streams repeatable lines
	 * (see {@link FullBodies.lines}). A subclass or spy that intercepts
	 * {@link writeTextAtomic} sees full rewrites joined and routed through it,
	 * unless it also intercepts the line writer, which keeps the streamed path.
	 */
	async writeLinesAtomic(
		path: string,
		lines: Iterable<SessionLine>,
		options?: WriteTextAtomicOptions,
	): Promise<SessionWriteAnswer | void> {
		if (
			this.writeTextAtomic !== IndexedSessionStorage.prototype.writeTextAtomic &&
			this.writeLinesAtomic === IndexedSessionStorage.prototype.writeLinesAtomic
		) {
			return this.writeTextAtomic(path, joinSessionLines(lines), options);
		}
		return this.#publishAtomic(path, options, () => this.#bodies.lines(path, sessionTextLines(lines)));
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
	): Promise<SessionWriteAnswer | void> {
		if (this.#deferredOpen) await this.pendingOpen();
		// A retry answers its request's outcome before any preflight, the commit guard among them (CHAIN9 section 6).
		if (options?.retry && this.#takesReceipts) return this.#answerWriteRetry(path, options.retry, prepare);
		const commitGuard = options?.commitGuard;
		if (commitGuard && !commitGuard()) return;
		// Its tokens are taken when the call is queued, before its turn (CHAIN9 section 7; r6 section 13, 14:07Z): a
		// pin the owner adopts while the call waits refuses it at admission, never authorizes it.
		const tokens = this.#takeTokens("write", [path], options?.pinOwner);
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
			if (this.#takesReceipts) {
				await this.#settleAhead([path]);
				await this.#reconcileMarked([path]);
			}
			// A concurrent flushSync (writeTextSync) may have taken over while the
			// body was prepared or the earlier writes settled, and bumped the epoch.
			// Re-check before touching the index or enqueueing the backend publish.
			if (commitGuard && !commitGuard()) return;
			this.#assertExpectedSize(path, options?.expectedSize, options);
			const previous = this.#index.get(path);
			const mtimeMs = this.#allocMtimeMs();
			this.#setIndex(path, ready.byteLength, mtimeMs);
			this.#pushFrame(path, { mtimeMs, previous, leaves: { size: ready.byteLength, mtimeMs } });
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
			if (this.#takesReceipts) {
				// No failure is read back by bytes on a store that takes receipts (CHAIN9 section 6): the request's
				// outcome decides, and an unknown one stays the caller's to retry with its handle.
				const entry = this.#formRequest(
					"write",
					[path],
					this.#bodyDigest(ready),
					options?.pinOwner,
					{
						kind: "write",
						path,
						bytes: ready.byteLength,
						stored: ready.stored(),
						title: { title: ready.title },
					},
					tokens,
				);
				entry.guard = mayPublish;
				const outcome = await this.#enqueueRequest(
					entry,
					[{ path, mtimeMs }],
					{ trackDrain: false },
					base => ready.publish(mtimeMs, options?.expectedSize, mayPublish, base),
					callerBase(options),
				);
				return outcome ? { ...outcome, handle: entry.handle } : undefined;
			}
			try {
				await this.#enqueuePath(
					path,
					async () => {
						await this.#withBase(callerBase(options), base =>
							ready.publish(mtimeMs, options?.expectedSize, mayPublish, base),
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

	/** A whole write's retry with `handle` (CHAIN9 section 2): the request its body's digest names answers. */
	async #answerWriteRetry(
		path: string,
		handle: SessionWriteHandle,
		prepare: () => FullBody | Promise<FullBody>,
	): Promise<SessionWriteAnswer> {
		const prepared = prepare();
		const body = prepared instanceof Promise ? await prepared : prepared;
		let digest: string;
		try {
			digest = this.#bodyDigest(body);
		} finally {
			body.release?.();
		}
		return this.#answerRetry(this.#retried(handle, "write", [path], digest));
	}

	rename(src: string, dst: string, options?: SessionWriteOwner): Promise<SessionWriteAnswer | void> {
		return this.#rename(src, dst, false, options);
	}

	/**
	 * {@link rename} that never replaces: a `dst` in this store's view, or one
	 * another client committed to the shared store, makes it reject with
	 * `EEXIST` naming `dst`, and neither path changes.
	 */
	renameNoReplace(src: string, dst: string, options?: SessionWriteOwner): Promise<SessionWriteAnswer | void> {
		return this.#rename(src, dst, true, options);
	}

	async #rename(
		src: string,
		dst: string,
		noReplace: boolean,
		options: SessionWriteOwner | undefined,
	): Promise<SessionWriteAnswer | void> {
		if (this.#deferredOpen) await this.pendingOpen();
		const pinOwner = options?.pinOwner;
		const digest = payloadDigest("move", src, dst, noReplace);
		// A retry answers its request's outcome before the ENOENT and EEXIST preflights (CHAIN9 section 6).
		if (options?.retry && this.#takesReceipts)
			return this.#answerRetry(this.#retried(options.retry, "move", [src, dst], digest));
		// Its tokens, the source's and the destination's (an empty slot too), are taken when the call is queued
		// (CHAIN9 section 7; r6 section 13, 14:07Z).
		const tokens = this.#takeTokens("move", [src, dst], pinOwner);
		const reservation = this.#reserveAsyncWrite([src, dst]);
		try {
			await reservation.turn;
			if (!this.#pathLoaded(src) || !this.#pathLoaded(dst)) await this.#loadPaths([src, dst]);
			// The preflights below read confirmed entries: the ambiguous requests of both paths settle first, and their
			// marked keys reconcile (CHAIN9 sections 5 and 8).
			if (this.#takesReceipts) {
				await this.#settleAhead([src, dst]);
				await this.#reconcileMarked([src, dst]);
			}
			const entry = this.#index.get(src);
			if (!entry) throw enoent(src);
			if (src === dst) {
				// A rename onto itself changes no row and carries no request.
				await this.#enqueuePath(
					src,
					() => this.#withBase(undefined, base => this.#backend.move(src, dst, entry.mtimeMs, false, base)),
					{ trackDrain: false },
				);
				return;
			}
			const dstPrevious = this.#index.get(dst);
			if (noReplace && dstPrevious) throw eexist(dst);
			this.#index.delete(src);
			this.#index.set(dst, { ...entry });
			const dstFrame: IndexAppend = { mtimeMs: entry.mtimeMs, previous: dstPrevious, leaves: { ...entry } };
			this.#pushFrame(src, {
				mtimeMs: entry.mtimeMs,
				previous: entry,
				removal: true,
				leaves: null,
				movedTo: { path: dst, frame: dstFrame },
			});
			this.#pushFrame(dst, dstFrame);
			if (this.#takesReceipts) {
				const request = this.#formRequest(
					"move",
					[src, dst],
					digest,
					pinOwner,
					{
						kind: "move",
						src,
						dst,
						noReplace,
					},
					tokens,
				);
				const outcome = await this.#enqueueRequest(
					request,
					[
						{ path: src, mtimeMs: entry.mtimeMs },
						{ path: dst, mtimeMs: entry.mtimeMs },
					],
					{ trackDrain: false },
					base => this.#backend.move(src, dst, entry.mtimeMs, noReplace, base),
				);
				return outcome ? { ...outcome, handle: request.handle } : undefined;
			}
			try {
				await this.#enqueuePaths(
					[src, dst],
					() => this.#withBase(undefined, base => this.#backend.move(src, dst, entry.mtimeMs, noReplace, base)),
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

	async unlink(path: string, options?: SessionWriteOwner): Promise<SessionWriteAnswer | void> {
		if (this.#deferredOpen) await this.pendingOpen();
		const digest = payloadDigest("unlink", path);
		if (options?.retry && this.#takesReceipts)
			return this.#answerRetry(this.#retried(options.retry, "remove", [path], digest));
		// Its token is taken when the call is queued (CHAIN9 section 7; r6 section 13, 14:07Z).
		const tokens = this.#takeTokens("remove", [path], options?.pinOwner);
		const reservation = this.#reserveAsyncWrite([path]);
		try {
			await reservation.turn;
			if (!this.#pathLoaded(path)) await this.#loadPaths([path]);
			if (this.#takesReceipts) {
				await this.#settleAhead([path]);
				await this.#reconcileMarked([path]);
			}
			const previous = this.#index.get(path);
			if (!previous) throw enoent(path);
			this.#index.delete(path);
			this.#pushFrame(path, { mtimeMs: previous.mtimeMs, previous, removal: true, leaves: null });
			if (this.#takesReceipts) {
				const entry = this.#formRequest(
					"remove",
					[path],
					digest,
					options?.pinOwner,
					{
						kind: "remove",
						paths: [path],
					},
					tokens,
				);
				const outcome = await this.#enqueueRequest(
					entry,
					[{ path, mtimeMs: previous.mtimeMs }],
					{ trackDrain: false },
					base => this.#backend.remove([path], undefined, base),
				);
				return outcome ? { ...outcome, handle: entry.handle } : undefined;
			}
			try {
				await this.#enqueuePath(
					path,
					() => this.#withBase(undefined, base => this.#backend.remove([path], undefined, base)),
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
	): Promise<SessionDeleteOutcome | void> {
		if (this.#deferredOpen) await this.pendingOpen();
		const artifactsDir = sessionPath.slice(0, -6);
		const prefix = artifactsDir.endsWith("/") ? artifactsDir : `${artifactsDir}/`;
		const digest = payloadDigest("delete", sessionPath, prefix);
		// A retry answers its request's outcome before the missing-session preflight (CHAIN9 section 6); its local
		// cleanup ran with the call that got the outcome first, and runs again here only after a settle answered.
		if (options?.retry && this.#takesReceipts) {
			const entry = this.#retriedDelete(options.retry, sessionPath, digest);
			const wasConclusive = entry.state !== "ambiguous" && entry.state !== "fresh";
			const answer = await this.#answerRetry(entry);
			const journal = { outcome: answer.outcome, result: answer.result };
			if (wasConclusive) return { journal, handle: entry.handle };
			const reused = await this.#reusedAfterDelete(sessionPath, artifactsDir);
			if (reused) return { journal, handle: entry.handle, cleanup: reused };
			return {
				journal,
				handle: entry.handle,
				...(await this.#deleteCleanup(sessionPath, artifactsDir, this.#deleteContent.get(entry), options)),
			};
		}
		// The keys spelled under the session key's own stem, as the delete has always selected them (by the raw
		// prefix the backend's range delete takes, never by another spelling of the directory or the directory they
		// resolve to): a key of another spelling (`target.jsonl`, `./target.jsonl`, the absolute key) stays.
		const sessionPaths = (): string[] => [sessionPath, ...this.#keysWithPrefix(prefix)];
		// Its tokens are taken when the call is queued (CHAIN9 section 7; r6 section 13, 14:07Z): the session path's and
		// those of the target set known now that the owner pins.
		const queued = sessionPaths();
		const tokens = this.#takeTokens("remove", queued, options?.pinOwner);
		const reservation = this.#reserveAsyncWrite(queued);
		try {
			await reservation.turn;
			if (this.#takesReceipts) await this.#settleAhead(sessionPaths());
			// The refresh captures rows committed so far. SQL, and Redis with a done
			// path index, also remove directory rows found when deletion takes its
			// locks. Redis without a done index removes only the captured paths.
			await this.refresh({ prefixes: [prefix], paths: [sessionPath] });
			await this.#awaitPath(sessionPath);
			if (this.#takesReceipts) await this.#reconcileMarked(sessionPaths());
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
				this.#pushFrame(path, { mtimeMs: sessionEntry.mtimeMs, previous: entry, removal: true, leaves: null });
			}

			if (this.#takesReceipts) {
				const entry = this.#formRequest(
					"remove",
					paths,
					digest,
					options?.pinOwner,
					{ kind: "remove", paths },
					tokens,
				);
				this.#deleteContent.set(entry, content);
				const outcome = await this.#enqueueRequest(
					entry,
					[...previous.keys()].map(path => ({ path, mtimeMs: sessionEntry.mtimeMs })),
					{ trackDrain: false },
					base => this.#backend.remove(paths, prefix, base),
					deleteBase(options),
				);
				if (!outcome) throw new Error(`The delete of ${sessionPath} answered no outcome`);
				// A settle's answer is historical: the path may hold a session made again since the delete committed.
				const reused =
					outcome.outcome === "replayed" ? await this.#reusedAfterDelete(sessionPath, artifactsDir) : undefined;
				if (reused) return { journal: outcome, handle: entry.handle, cleanup: reused };
				return {
					journal: outcome,
					handle: entry.handle,
					...(await this.#deleteCleanup(sessionPath, artifactsDir, content, options)),
				};
			}

			let removeError: Error | undefined;
			try {
				await this.#enqueuePaths(
					paths,
					() => this.#withBase(deleteBase(options), base => this.#backend.remove(paths, prefix, base)),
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

	/** The transcript a delete request captured before it was sent, for its purge after a later settle. */
	readonly #deleteContent = new WeakMap<RequestEntry, string | undefined>();

	/** {@link #retried} of a delete: its handle names the session path first. */
	#retriedDelete(handle: SessionWriteHandle, sessionPath: string, digest: string): RequestEntry {
		const entry = this.#closed ? undefined : this.#requests.get(handle);
		if (!entry) throw new SessionWriteHandleForeignError();
		if (entry.kind !== "remove" || entry.paths[0] !== sessionPath) {
			throw new SessionWriteHandleMismatchError("another delete");
		}
		if (entry.digest !== digest) throw new SessionWriteHandleMismatchError("another payload");
		return entry;
	}

	/**
	 * A committed delete's local cleanup (CHAIN9 section 6): the purge of the session's dashboard rows, best-effort,
	 * then the artifacts directory's removal, whose failure is logged and answered in `cleanup`, never as a failure of
	 * the committed delete.
	 */
	async #deleteCleanup(
		sessionPath: string,
		artifactsDir: string,
		content: string | undefined,
		options: { historyDbPath?: string; statsDbPath?: string; recapJournalPath?: string } | undefined,
	): Promise<{ cleanup?: unknown }> {
		try {
			purgeDeletedSessionRows(sessionPath, {
				content,
				historyDbPath: options?.historyDbPath,
				statsDbPath: options?.statsDbPath,
				recapJournalPath: options?.recapJournalPath,
			});
		} catch {}
		try {
			await fs.promises.rm(artifactsDir, { recursive: true, force: true });
			return {};
		} catch (err) {
			const error = toError(err);
			logger.warn("Session deleted, but its artifacts directory could not be removed", {
				sessionPath,
				artifactsDir,
				error: error.message,
			});
			return { cleanup: error };
		}
	}

	/**
	 * Why a delete's cleanup after a settled answer must not run (CHAIN9 section 6): the session path holds a row
	 * again (a peer, or this store, made the session again after the delete committed), or that row could not be
	 * read. The artifacts directory and the dashboard rows may then be the new session's, so both stay, and the
	 * error, answered in `cleanup`, says so. `undefined` when the path holds no row.
	 */
	async #reusedAfterDelete(sessionPath: string, artifactsDir: string): Promise<Error | undefined> {
		let cause: unknown;
		try {
			const held = this.#backend.readStoredRevision
				? (await this.#backend.readStoredRevision(sessionPath)) !== "absent"
				: (await this.#backend.readFull(sessionPath)) !== null;
			if (!held) return undefined;
		} catch (err) {
			cause = err;
		}
		const error = new Error(
			`The delete of ${sessionPath} committed, but the path ${cause === undefined ? "holds a session again" : "could not be read"}; its artifacts directory ${artifactsDir} and dashboard rows stay`,
			cause === undefined ? undefined : { cause },
		);
		logger.warn("Session deleted, but its cleanup did not run: the path may hold a new session", {
			sessionPath,
			artifactsDir,
			error: error.message,
		});
		return error;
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
		this.#pushFrame(path, { mtimeMs, previous: this.#index.get(path), leaves: { size: 0, mtimeMs } });
		this.#setIndex(path, 0, mtimeMs);
		return mtimeMs;
	}

	_queueTruncate(path: string, mtimeMs: number, getError?: () => Error | undefined, pinOwner?: object): Promise<void> {
		if (this.#takesReceipts) {
			const entry = this.#formRequest("truncate", [path], payloadDigest("truncate", path), pinOwner, {
				kind: "truncate",
				path,
			});
			return this.#enqueueRequest(entry, [{ path, mtimeMs }], { trackDrain: true }, base => {
				const error = getError?.();
				if (error) throw error;
				return this.#backend.truncate(path, mtimeMs, base);
			}).then(() => undefined);
		}
		const tracked = this.#enqueuePath(
			path,
			async () => {
				const error = getError?.();
				if (error) throw error;
				await this.#withBase(undefined, base => this.#backend.truncate(path, mtimeMs, base));
			},
			{ trackDrain: true },
		);
		this.#trackFrame(path, mtimeMs, tracked);
		return tracked;
	}

	_appendForWriter(path: string, line: string): IndexAppend {
		const mtimeMs = this.#allocMtimeMs();
		const previous = this.#index.get(path);
		const bytes = byteLength(line);
		const size = (previous?.size ?? 0) + bytes;
		this.#setIndex(path, size, mtimeMs, previous);
		return { mtimeMs, previous, relative: true, bytes };
	}

	/**
	 * A writer's append retried with its handle (CHAIN9 section 2): the request's cached outcome, or its settle, with
	 * no new attempt and no index change.
	 */
	_retryAppend(path: string, line: string, handle: SessionWriteHandle): Promise<SessionWriteAnswer> {
		if (!this.#takesReceipts) return Promise.reject(new SessionWriteHandleForeignError());
		try {
			return this.#answerRetry(this.#retried(handle, "append", [path], payloadDigest("append", line)));
		} catch (err) {
			return Promise.reject(err);
		}
	}

	/**
	 * Queue the publish of `line` on `path`. On a storage that takes receipts it is one request of its own (U4, r6 section 13, 21:44Z:
	 * one request per `append`/`appendSync` call), whose handle this returns. Otherwise it joins the path's batch still
	 * gathering lines ({@link #gathering}), or starts one, which goes to the backend once the path's earlier operations
	 * settle. The promise is the line's own outcome; its index frame and its bytes of this store's queued appends
	 * ({@link AppendAdmission}) settle with it.
	 */
	_queueAppend(
		path: string,
		line: string,
		append: IndexAppend,
		getError?: () => Error | undefined,
		pinOwner?: object,
	): { settled: Promise<JournalOutcome | undefined>; handle: SessionWriteHandle | undefined } {
		const { mtimeMs } = append;
		const bytes = byteLength(line);
		this.#pushFrame(path, append);
		this.#appendAdmission.queue(bytes);
		if (this.#takesReceipts) {
			const entry = this.#formRequest("append", [path], payloadDigest("append", line), pinOwner, {
				kind: "append",
				path,
				text: line,
			});
			// Its frame is built on every earlier append of the path still pending (r6 section 13, 23:35Z).
			let pending = this.#pendingAppends.get(path);
			if (pending?.size) entry.dependsOn = [...pending];
			if (!pending) this.#pendingAppends.set(path, (pending = new Set()));
			pending.add(entry);
			const appends = pending;
			entry.terminal.promise
				.catch(() => {})
				.finally(() => {
					appends.delete(entry);
					if (appends.size === 0 && this.#pendingAppends.get(path) === appends) this.#pendingAppends.delete(path);
				});
			const settled = this.#enqueueRequest(
				entry,
				[{ path, mtimeMs }],
				// Chained on the caught tail (r6 section 13, 23:27Z): a request queued behind one whose call failed still runs
				// its own settle-first (U3), then its own attempt, which its base check refuses when the line before it is
				// absent.
				{ trackDrain: true, abortOnPredecessorFailure: false },
				// No writer error refuses it: each call is its own request (CHAIN9 section 2); an earlier ambiguous
				// request of the path is settled first, or refuses it as not sent (section 8; U3, r6 section 13, 21:44Z).
				base => this.#backend.append(path, line, mtimeMs, append.previous?.size ?? 0, base),
			);
			void settled.then(
				() => this.#appendAdmission.settle(bytes),
				() => this.#appendAdmission.settle(bytes),
			);
			return { settled, handle: entry.handle };
		}
		const queued: QueuedLine = { line, bytes, frame: append, getError, settled: Promise.withResolvers(), pinOwner };
		const gathering = this.#gathering.get(path);
		if (gathering) gathering.push(queued);
		else this.#queueBatch(path, [queued]);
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
		return { settled: settled.then(() => undefined), handle: undefined };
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
	 * Publish a batch's lines, in order: one backend `append` each, each line
	 * settling with its own write and the first failure failing the rest, as a
	 * path's queue fails the operations behind a failed one. A line lets go of
	 * its text as it lands: its bytes leave the store's queued appends then, so
	 * a later write of the batch that stalls keeps only the lines they still
	 * count. A store that takes receipts never gets here: each of its appends
	 * is its own request ({@link _queueAppend}).
	 */
	async #appendLines(path: string, lines: readonly QueuedLine[]): Promise<void> {
		for (const queued of lines) {
			const error = queued.getError?.();
			if (error) throw error;
			await this.#withBase(undefined, base =>
				this.#backend.append(path, queued.line, queued.frame.mtimeMs, queued.frame.previous?.size ?? 0, base),
			);
			queued.line = "";
			queued.settled.resolve();
		}
	}

	/** `owner`'s pin of `path` ({@link SessionStorage.pinRevision}); none for a write without an owner. */
	#pinOf(path: string, owner: object | undefined): Pin | undefined {
		return owner === undefined ? undefined : this.#pins.get(path)?.get(owner);
	}

	/**
	 * Set `owner`'s pin of `path` to `next`, or drop it, from the owner's own write path: the slot's token stays
	 * (CHAIN9 section 7: only a change from outside the owner's write path replaces it).
	 */
	#setPin(path: string, owner: object, next: Pin | undefined): void {
		const pins = this.#pins.get(path);
		if (next) {
			if (pins) pins.set(owner, next);
			else this.#pins.set(path, new Map([[owner, next]]));
			return;
		}
		if (!pins) return;
		pins.delete(owner);
		if (pins.size === 0) this.#pins.delete(path);
	}

	/** The token of `owner`'s slot of `path`, made on first use (CHAIN9 section 7). */
	#tokenOf(path: string, owner: object): PinToken {
		let slots = this.#tokens.get(owner);
		if (!slots) this.#tokens.set(owner, (slots = new Map()));
		let token = slots.get(path);
		if (!token) slots.set(path, (token = {}));
		return token;
	}

	/** Replace the token of `owner`'s slot of `path`: a change from outside the owner's write path. */
	#replaceToken(path: string, owner: object): void {
		let slots = this.#tokens.get(owner);
		if (!slots) this.#tokens.set(owner, (slots = new Map()));
		slots.set(path, {});
	}

	/** Whether every token `entry` froze is still its slot's ({@link JournalWriteBase.admit}). */
	#tokensHold(entry: RequestEntry): boolean {
		const owner = entry.owner;
		if (owner === undefined) return true;
		for (const [path, token] of entry.tokens) if (this.#tokenOf(path, owner) !== token) return false;
		return true;
	}

	/**
	 * Run a backend write of a storage that takes no receipts with the caller's base: such a backend compares no tag
	 * and keeps no pin, so the base is the caller's alone.
	 */
	#withBase<T>(
		callerBase: JournalWriteBase | undefined,
		write: (base: JournalWriteBase | undefined) => Promise<T>,
	): Promise<T> {
		return write(callerBase);
	}

	/**
	 * The tokens of the slots a request of `owner` may update (CHAIN9 section 7), taken when its call is queued, before
	 * its turn (r6 section 13, 14:07Z): a delete the slots the owner pins among its paths, and its session path's
	 * (the first); every other kind every slot it may update, an empty one too (a move's destination).
	 */
	#takeTokens(kind: RequestKind, paths: readonly string[], owner: object | undefined): Map<string, PinToken> {
		const tokens = new Map<string, PinToken>();
		if (owner === undefined || !this.comparesTags) return tokens;
		const slots =
			kind === "remove"
				? paths.filter((path, index) => index === 0 || this.#pinOf(path, owner) !== undefined)
				: paths;
		for (const path of slots) tokens.set(path, this.#tokenOf(path, owner));
		return tokens;
	}

	/**
	 * Form a request (CHAIN9 sections 1-3): a fresh id, the tokens its call took when it was queued (`tokens`; a call
	 * that forms its request in the same tick takes them here), its handle, bound to this storage, its kind, paths and
	 * payload digest. Its expectations are formed when its first attempt starts ({@link #runRequest}).
	 */
	#formRequest(
		kind: RequestKind,
		paths: readonly string[],
		digest: string,
		owner: object | undefined,
		effect: RequestEffect,
		tokens: Map<string, PinToken> = this.#takeTokens(kind, paths, owner),
	): RequestEntry {
		const expect = new Map<string, RequestExpectation>();
		const terminal = Promise.withResolvers<JournalOutcome>();
		const handle = new SessionWriteHandle(terminal.promise);
		const entry: RequestEntry = {
			kind,
			paths: uniquePaths(paths),
			digest,
			owner,
			tokens,
			expect,
			request: { id: newRequestId(), tokens, expect },
			handle,
			terminal,
			effect,
			frozenTargets: false,
			formed: false,
			state: "fresh",
			pinsBefore: new Map(),
		};
		this.#requests.set(handle, entry);
		return entry;
	}

	/**
	 * The request a call with `options.retry` names (CHAIN9 section 2), checked before any receipt read or statement:
	 * a handle this storage did not mint, or minted before it closed, is foreign; one whose kind, paths or payload
	 * digest differ from the call's is a mismatch.
	 */
	#retried(handle: SessionWriteHandle, kind: RequestKind, paths: readonly string[], digest: string): RequestEntry {
		const entry = this.#closed ? undefined : this.#requests.get(handle);
		if (!entry) throw new SessionWriteHandleForeignError();
		const named = uniquePaths(paths);
		if (entry.kind !== kind) throw new SessionWriteHandleMismatchError(`a ${kind} call with a ${entry.kind} handle`);
		if (entry.paths.length !== named.length || entry.paths.some((path, index) => path !== named[index])) {
			throw new SessionWriteHandleMismatchError("other paths");
		}
		if (entry.digest !== digest) throw new SessionWriteHandleMismatchError("another payload");
		return entry;
	}

	/**
	 * A retry's answer (CHAIN9 sections 2 and 6), before any preflight: a conclusive request's cached outcome with no
	 * statement (`written` or `replayed` answer `replayed`; `void` the same {@link SessionWriteVoidError}; a refusal the
	 * same error); an ambiguous one's settle, in its paths' queue order, never another attempt. A request still queued
	 * is waited for first.
	 */
	async #answerRetry(entry: RequestEntry): Promise<SessionWriteAnswer> {
		if (entry.state === "fresh") await Promise.all(entry.paths.map(path => this.#awaitPath(path).catch(() => {})));
		if (entry.state === "ambiguous") {
			await this.#enqueuePaths(entry.paths, () => this.#settle(entry), { trackDrain: false });
		}
		switch (entry.state) {
			case "done":
				return { outcome: "replayed", result: entry.answer!.result, handle: entry.handle };
			case "void":
			case "refused":
				throw entry.error!;
			case "ambiguous":
				throw entry.unknown ?? new SessionWriteOutcomeUnknownError(entry.paths[0]!, undefined, entry.handle);
			default:
				throw new SessionWriteNotSentError(
					entry.paths[0]!,
					new Error("the request was never attempted"),
					entry.handle,
				);
		}
	}

	/**
	 * Settle `earlier`, each request of `paths` that is ambiguous, in queue order, before a later request of those paths
	 * (CHAIN9 section 8). One that stays undecided refuses the later request (`entry`, when given) as not sent, with the
	 * earlier request's unknown answer as its cause (U3, r6 section 13, 21:44Z): nothing of the later request is sent.
	 */
	async #settleAhead(paths: readonly string[], entry?: RequestEntry): Promise<void> {
		for (const path of uniquePaths(paths)) {
			for (const earlier of Array.from(this.#ambiguous.get(path) ?? [])) {
				if (earlier === entry) continue;
				await this.#settle(earlier);
				if (earlier.state !== "ambiguous") continue;
				const cause =
					earlier.unknown ?? new SessionWriteOutcomeUnknownError(earlier.paths[0]!, undefined, earlier.handle);
				const refusal = new SessionWriteNotSentError(entry?.paths[0] ?? path, cause, entry?.handle);
				if (entry) this.#refuse(entry, refusal);
				throw refusal;
			}
		}
	}

	/** {@link SessionStorage.settleRequests}: settle every ambiguous request of `paths`, in their queue order. */
	async #settleRequestsOf(paths: readonly string[]): Promise<void> {
		const unique = uniquePaths(paths);
		await this.#enqueuePaths(
			unique,
			async () => {
				for (const path of unique) {
					for (const earlier of Array.from(this.#ambiguous.get(path) ?? [])) {
						await this.#settle(earlier);
						if (earlier.state === "ambiguous") {
							throw earlier.unknown ?? new SessionWriteOutcomeUnknownError(path, undefined, earlier.handle);
						}
					}
				}
			},
			{ trackDrain: false },
		);
	}

	/**
	 * Settle `entry` by its id ({@link SessionStorageBackend.settleRequest}) while it is ambiguous: `done` concludes it
	 * `replayed`, `void` concludes it void, `unknown` leaves it ambiguous with that answer. One settle runs at a time
	 * per request.
	 */
	#settle(entry: RequestEntry): Promise<void> {
		if (entry.state !== "ambiguous") return RESOLVED;
		const running = this.#settling.get(entry);
		if (running) return running;
		const settling = (async () => {
			let answer: RequestSettle;
			try {
				answer = await this.#backend.settleRequest!(entry.request);
			} catch (err) {
				answer = { state: "unknown", cause: err };
			}
			if (entry.state !== "ambiguous") return;
			const path = entry.paths[0]!;
			if (answer.state === "unknown") {
				entry.unknown = new SessionWriteOutcomeUnknownError(path, answer.cause, entry.handle);
				return;
			}
			// The mutation can no longer land: each path's mark stays until a read started after this clears it.
			for (const at of this.#namedPaths(entry)) this.#mark(at);
			if (answer.state === "void") this.#concludeVoid(entry, new SessionWriteVoidError(path, entry.handle));
			else this.#conclude(entry, { outcome: "replayed", result: answer.result });
		})().finally(() => this.#settling.delete(entry));
		this.#settling.set(entry, settling);
		return settling;
	}

	readonly #settling = new Map<RequestEntry, Promise<void>>();

	/** The append requests of each path not yet conclusive: a later append's dependencies ({@link RequestEntry.dependsOn}). */
	readonly #pendingAppends = new Map<string, Set<RequestEntry>>();

	/**
	 * Run `entry`'s first attempt (CHAIN9 sections 3, 7, 8), in its paths' queue turn: a request that is no longer
	 * fresh answers as a retry does. First the ambiguous requests of its paths settle ({@link #settleAhead}) and its
	 * unconfirmed paths reconcile; then its expectations form from its owner's pins and the attempt goes, with
	 * `admit` comparing its tokens at the `COMMIT` hand-off. The answer, or the error, is the call's own; the request's
	 * terminal outcome goes to its handle. `land` gets the attempt's index answer: `written` with its result, `marked`
	 * (replayed, void, unknown), or `failed` (not sent).
	 */
	async #runRequest(
		entry: RequestEntry,
		callerBase: JournalWriteBase | undefined,
		send: (base: JournalWriteBase) => Promise<JournalOutcome | void | boolean>,
		land: (how: "written" | "marked" | "failed", result?: RequestResult) => void,
	): Promise<JournalOutcome | false> {
		if (entry.state !== "fresh") {
			const answer = await this.#answerRetry(entry);
			return { outcome: answer.outcome, result: answer.result };
		}
		const path = entry.paths[0]!;
		const owner = entry.owner;
		try {
			await this.#settleAhead(entry.paths, entry);
			await this.#reconcileMarked(entry.paths);
		} catch (err) {
			if (entry.state === "fresh") this.#refuse(entry, toError(err));
			land("failed");
			throw err;
		}
		// An append whose frame holds a line that will never commit is not sent (r6 section 13, 23:35Z): nothing of it goes.
		// That is an earlier append it depends on that ended `void` (by its own settle or by the settle-first above), or
		// `not sent` (a known refusal before its `COMMIT`; r6 section 13, 02:44Z). Sent anyway it would land after the
		// gap the earlier line leaves, with no error of its own.
		const lost = entry.dependsOn?.find(earlier => earlier.state === "void" || earlier.state === "refused");
		if (lost) {
			const refusal = new SessionWriteNotSentError(path, lost.error, entry.handle);
			this.#refuse(entry, refusal);
			land("failed");
			throw refusal;
		}
		const pin = this.#pinOf(path, owner);
		if (!entry.formed) {
			entry.formed = true;
			for (const at of entry.tokens.keys()) entry.pinsBefore.set(at, this.#pinOf(at, owner));
			this.#formExpectations(entry, pin, callerBase);
		}
		const pinned = pin !== undefined && callerBase?.expectedTag === undefined && callerBase?.expectedSize !== null;
		let admitted = true;
		let guarded = false;
		const base: JournalWriteBase = {
			...callerBase,
			...(pinned ? { expectedSize: pin.size, expectedTag: pin.tag, pinned: true } : {}),
			request: entry.request,
			// The tokens, then the publish guard, in one synchronous step with the COMMIT hand-off (CHAIN9 section 7).
			admit: () => {
				admitted = this.#tokensHold(entry);
				if (admitted && entry.guard && !entry.guard()) guarded = true;
				return admitted && !guarded;
			},
			onBase: (at, revision) => {
				if (!entry.expect.has(at)) entry.expect.set(at, revision);
			},
			onTargets: () => {
				entry.frozenTargets = true;
			},
			// Read live: an attempt the backend runs again after a rollback before its `COMMIT` hand-off compares the
			// set the first attempt froze (CHAIN9 section 3; r6 section 13, 14:07Z).
			get frozenTargets() {
				return entry.frozenTargets;
			},
		};
		let answer: JournalOutcome | void | boolean;
		try {
			answer = await send(base);
		} catch (err) {
			if (err instanceof SessionWriteVoidError) {
				// The attempt handed its COMMIT over and the settle at once answered void: it never commits.
				const error = new SessionWriteVoidError(path, entry.handle, err.cause);
				this.#concludeVoid(entry, error);
				land("marked");
				throw error;
			}
			if (err instanceof SessionWriteOutcomeUnknownError) {
				err.handle = entry.handle;
				this.#becomeAmbiguous(entry, err);
				land("marked");
				throw err;
			}
			// Not sent: the attempt rolled back before its COMMIT hand-off. A guard that turned false there stops the
			// publish as it does before the statement goes (below). A refusal of the tokens at admission is the owner's
			// pinned refusal (CHAIN9 section 7).
			if (guarded) {
				if (err instanceof JournalAdmissionRefused) {
					this.#refuse(entry, new Error(`The publish of ${path} was cancelled by its commit guard at its COMMIT`));
					land("failed");
					return false;
				}
				// The guard refused the write at its COMMIT and the attempt rolled back, but the write then failed with an
				// error of its own (a streamed write's staging cleanup the database refused): the caller hears that
				// failure, not a clean refusal.
				this.#refuse(entry, toError(err));
				land("failed");
				throw err;
			}
			let error: unknown = err;
			if (!admitted) {
				const refusal = new SessionWriteConflictError(path, pin?.size ?? null, null, { tagged: true });
				refusal.pinned = true;
				error = refusal;
			} else if (err instanceof SessionWriteConflictError && pinned) {
				err.pinned = true;
			}
			this.#refuse(entry, toError(error));
			land("failed");
			throw error;
		}
		if (answer === false) {
			// A publish its commit guard cancelled before it sent anything.
			this.#refuse(entry, new Error(`The publish of ${path} was cancelled by its commit guard; nothing was sent`));
			land("failed");
			return false;
		}
		if (!answer || answer === true) throw new Error(`The session store answered no outcome for a request of ${path}`);
		land(answer.outcome === "written" ? "written" : "marked", answer.result);
		this.#conclude(entry, answer);
		return answer;
	}

	/**
	 * Form `entry`'s expectations from its owner's pin (CHAIN9 section 3), once, at its first attempt: the pin's
	 * revision for the path it writes (a pin that names no revision expects one no row has, so the write is refused
	 * until a read settles it); an unpinned append expects `any`; a create-only write `absent`; a caller's tagged base
	 * its revision; a no-replace move's destination `absent`. Any other row's expectation the first attempt captures
	 * under its lock ({@link JournalWriteBase.onBase}).
	 */
	#formExpectations(entry: RequestEntry, pin: Pin | undefined, callerBase: JournalWriteBase | undefined): void {
		const owner = entry.owner;
		const fromPin = (at: string, held: Pin | undefined): void => {
			if (held) entry.expect.set(at, { size: held.size, tag: held.tag });
		};
		const effect = entry.effect;
		switch (effect.kind) {
			case "append":
				if (pin) fromPin(effect.path, pin);
				else entry.expect.set(effect.path, "any");
				return;
			case "write":
			case "title":
			case "truncate":
				if (callerBase?.expectedSize === null) entry.expect.set(effect.path, "absent");
				else if (callerBase?.expectedTag !== undefined && callerBase.expectedSize !== undefined) {
					entry.expect.set(effect.path, { size: callerBase.expectedSize, tag: callerBase.expectedTag });
				} else fromPin(effect.path, pin);
				return;
			case "move":
				fromPin(effect.src, pin);
				if (effect.noReplace) entry.expect.set(effect.dst, "absent");
				else fromPin(effect.dst, this.#pinOf(effect.dst, owner));
				return;
			case "remove":
				// The target set is read under the first attempt's lock ({@link JournalWriteBase.onTargets}).
				return;
		}
	}

	/** `entry` was proved not sent before any attempt of it was ambiguous: a known refusal that ends it. */
	#refuse(entry: RequestEntry, error: Error): void {
		if (entry.state !== "fresh") return;
		entry.state = "refused";
		entry.error = error;
		entry.terminal.reject(error);
	}

	/**
	 * `entry`'s attempt handed its COMMIT over with no commit proof and the settle at once could not decide (CHAIN9
	 * section 8): settlement only from now. Its paths are marked, and each slot its owner pinned whose token still
	 * holds names no revision, with the pin before kept as its `unknown`.
	 */
	#becomeAmbiguous(entry: RequestEntry, err: SessionWriteOutcomeUnknownError): void {
		entry.state = "ambiguous";
		entry.unknown = err;
		for (const path of this.#namedPaths(entry)) {
			let pending = this.#ambiguous.get(path);
			if (!pending) this.#ambiguous.set(path, (pending = new Set()));
			pending.add(entry);
			this.#mark(path);
		}
		const owner = entry.owner;
		if (owner === undefined) return;
		for (const [path, token] of entry.tokens) {
			if (this.#tokenOf(path, owner) !== token) continue;
			const before = entry.pinsBefore.get(path);
			if (before)
				this.#setPin(path, owner, { size: before.size, tag: NO_JOURNAL_TAG, unknown: before.unknown ?? before });
		}
	}

	#leaveAmbiguous(entry: RequestEntry): void {
		for (const path of this.#namedPaths(entry)) {
			const pending = this.#ambiguous.get(path);
			if (!pending?.delete(entry)) continue;
			if (pending.size === 0) this.#ambiguous.delete(path);
		}
	}

	/**
	 * Every path `entry` names (CHAIN9 sections 1 and 5): its own paths, and for a delete each target its first attempt
	 * read under its lock ({@link JournalWriteBase.onBase}), a child committed after its preflight among them.
	 */
	#namedPaths(entry: RequestEntry): readonly string[] {
		return entry.effect.kind === "remove" ? uniquePaths([...entry.paths, ...entry.expect.keys()]) : entry.paths;
	}

	/** `entry` ended `done`: its pins follow CHAIN9 section 7, its handle resolves, and its receipt is released. */
	#conclude(entry: RequestEntry, answer: JournalOutcome): void {
		const wasAmbiguous = entry.state === "ambiguous";
		this.#leaveAmbiguous(entry);
		entry.state = "done";
		entry.answer = answer;
		entry.unknown = undefined;
		this.#applyPins(entry, answer, wasAmbiguous);
		entry.terminal.resolve(answer);
		this.#backend.releaseRequests?.([entry.request.id]);
	}

	/** `entry` ended `void`: it never commits; a slot it left ambiguous gets its pin before back. */
	#concludeVoid(entry: RequestEntry, error: SessionWriteVoidError): void {
		const wasAmbiguous = entry.state === "ambiguous";
		this.#leaveAmbiguous(entry);
		entry.state = "void";
		entry.error = error;
		entry.unknown = undefined;
		this.#applyPins(entry, undefined, wasAmbiguous);
		entry.terminal.reject(error);
		this.#backend.releaseRequests?.([entry.request.id]);
	}

	/**
	 * Apply a conclusive outcome to the owner's pins (CHAIN9 section 7), each slot only while its token is the one the
	 * request froze. No outcome gives authority the owner did not hold: from a pin with `stored`, `written` and
	 * `replayed` install the new revision with the bytes it leaves; from a tag-only pin `written` installs the new
	 * revision and `replayed` one that names nothing; with no pin, none, but for a `written` append that created the
	 * row (its payload is the row) and a create. A result that names no revision installs one that names nothing,
	 * pinned or not. `void` (`answer` undefined) puts back the pin a slot held before an ambiguous attempt.
	 */
	#applyPins(entry: RequestEntry, answer: JournalOutcome | undefined, wasAmbiguous: boolean): void {
		const owner = entry.owner;
		if (owner === undefined || !this.comparesTags) return;
		const holds = (path: string): boolean => {
			const token = entry.tokens.get(path);
			return token !== undefined && this.#tokenOf(path, owner) === token;
		};
		const before = (path: string): Pin | undefined => entry.pinsBefore.get(path);
		if (!answer) {
			if (!wasAmbiguous) return;
			for (const path of entry.tokens.keys()) if (holds(path)) this.#setPin(path, owner, before(path));
			return;
		}
		const written = answer.outcome === "written";
		const result = answer.result;
		// A conclusive result that names no revision (no tag, or none at all; r6 section 7 as amended, section 13
		// 02:42Z and 03:01Z): the slot takes a pin no row matches, whether or not the owner held one there, so the
		// owner's next write, and its next append, is a pinned refusal. The size is the result's, else the held pin's.
		// When the held pin had `stored`, the pin keeps the bytes the pinned rule proves (the held bytes plus the
		// payload) and its title: the conflict recovery reads the row back, and a byte match installs the read's
		// revision, so the session stays. Without them the recovery cannot match bytes and the session leaves, as at
		// d74. Dropping the pin here let the owner's next whole write replace another writer's change of the same length.
		const tagless = (
			held: Pin | undefined,
			left: RequestRevision | undefined,
			stored?: Bun.CryptoHasher,
		): Pin | undefined => {
			const size = left !== undefined && left.size >= 0 ? left.size : held?.size;
			if (size === undefined) return undefined;
			return {
				size,
				tag: NO_JOURNAL_TAG,
				...(stored ? { stored, ...(held?.title ? { title: held.title } : {}) } : {}),
			};
		};
		const authority = (
			held: Pin | undefined,
			left: RequestRevision | undefined,
			stored: Bun.CryptoHasher | undefined,
			title: JournalTitle | undefined,
		): Pin | undefined => {
			if (!left || left.tag === undefined) return tagless(held, left, held?.stored ? stored : undefined);
			if (!held || left.size < 0) return undefined;
			const kept = title ?? held.title;
			if (held.stored) {
				return { size: left.size, tag: left.tag, ...(stored ? { stored } : {}), ...(kept ? { title: kept } : {}) };
			}
			if (!written) return { size: left.size, tag: NO_JOURNAL_TAG };
			return { size: left.size, tag: left.tag, ...(kept ? { title: kept } : {}) };
		};
		// A create with no pin before it (r6 section 7 as amended, section 13 01:43Z): a whole write whose frozen
		// expectation of the path was "absent" and whose told size is its payload's byte length left a row that is
		// exactly its payload, so the payload is the whole row at that revision; `written` and `replayed` (the
		// receipt's size and tag) install it. A pin of a tag that is already history can only make a later write
		// refuse, never replace a row it did not see. A told size that differs proves no bytes: the pin names no
		// revision ({@link NO_JOURNAL_TAG}), so the owner's next write is refused and its conflict recovery reads the
		// row back before it writes again (r6 section 13, 01:51Z, option 2).
		const createdPin = (
			effect: Extract<RequestEffect, { kind: "write" }>,
			left: RequestRevision,
		): Pin | undefined => {
			if (left.tag === undefined) return tagless(undefined, left);
			if (entry.expect.get(effect.path) !== "absent") return undefined;
			if (!effect.stored || left.size !== effect.bytes) return { size: left.size, tag: NO_JOURNAL_TAG };
			return {
				size: left.size,
				tag: left.tag,
				stored: effect.stored.copy(),
				...(effect.title ? { title: effect.title } : {}),
			};
		};
		const effect = entry.effect;
		switch (effect.kind) {
			case "append": {
				if (!holds(effect.path)) return;
				const held = before(effect.path);
				let next = authority(
					held,
					result,
					held?.stored ? storedAfter(held.stored, [effect.text]) : undefined,
					undefined,
				);
				if (!held && written && result.tag !== undefined && result.size === byteLength(effect.text)) {
					next = {
						size: result.size,
						tag: result.tag,
						stored: new Bun.CryptoHasher("sha256").update(effect.text),
					};
				}
				this.#setPin(effect.path, owner, next);
				return;
			}
			case "write":
				if (holds(effect.path)) {
					const held = before(effect.path);
					this.#setPin(
						effect.path,
						owner,
						held ? authority(held, result, effect.stored?.copy(), effect.title) : createdPin(effect, result),
					);
				}
				return;
			case "title":
				if (holds(effect.path)) {
					const held = before(effect.path);
					this.#setPin(effect.path, owner, authority(held, result, held?.stored?.copy(), effect.title));
				}
				return;
			case "truncate":
				if (holds(effect.path)) {
					this.#setPin(
						effect.path,
						owner,
						authority(before(effect.path), result, new Bun.CryptoHasher("sha256"), undefined),
					);
				}
				return;
			case "move": {
				const held = before(effect.src);
				if (holds(effect.src)) this.#setPin(effect.src, owner, undefined);
				if (holds(effect.dst))
					this.#setPin(effect.dst, owner, authority(held, result.dst, held?.stored?.copy(), undefined));
				return;
			}
			case "remove":
				for (const path of result.paths ?? effect.paths) if (holds(path)) this.#setPin(path, owner, undefined);
				return;
		}
	}

	/** Mark `path` unconfirmed (CHAIN9 section 5): a ticket of its own, so no read that started before clears it. */
	#mark(path: string): void {
		this.#unconfirmed.add(path);
		const fence = this.#fence.get(path);
		const ticket = ++this.#ticket;
		if (fence) fence.changed = ticket;
		// With no read in flight no entry is needed: every later read takes a newer ticket.
		else if (this.#readsInFlight.size > 0) this.#fence.set(path, { changed: ticket, accepted: 0 });
	}

	/** `path`'s entry is a `written` transaction's own result: confirmed, and no older read replaces it. */
	#confirmWritten(path: string): void {
		this.#unconfirmed.delete(path);
		const fence = this.#fence.get(path);
		const ticket = ++this.#ticket;
		if (fence) fence.changed = ticket;
		// With no read in flight no entry is needed: every later read takes a newer ticket.
		else if (this.#readsInFlight.size > 0) this.#fence.set(path, { changed: ticket, accepted: 0 });
	}

	/**
	 * Whether a read with `ticket` may install its observation of `path` (CHAIN9 section 5): it started after the key's
	 * last change and after the last read installed, and no request of the key is ambiguous.
	 */
	#admitsRead(path: string, ticket: number): boolean {
		if (this.#ambiguous.has(path)) return false;
		const fence = this.#fence.get(path);
		return fence === undefined || (ticket > fence.changed && ticket > fence.accepted);
	}

	/** A read with `ticket` installed its observation of `path`: it is confirmed. */
	#accept(path: string, ticket: number): void {
		this.#unconfirmed.delete(path);
		const fence = this.#fence.get(path);
		if (fence) fence.accepted = ticket;
		// The read with `ticket` is in flight itself: with no other read in flight, no read can be refused by the entry.
		else if (this.#readsInFlight.size > 1) this.#fence.set(path, { changed: 0, accepted: ticket });
	}

	/**
	 * Drop each fence entry that no read can be refused by: its tickets are older than the oldest read in flight, and
	 * every later read takes a newer ticket. With no read in flight, every entry goes. Each read runs this as it ends.
	 */
	#pruneFence(): void {
		let oldest = Number.POSITIVE_INFINITY;
		for (const ticket of this.#readsInFlight) if (ticket < oldest) oldest = ticket;
		for (const [path, fence] of this.#fence) {
			if (fence.changed < oldest && fence.accepted < oldest) this.#fence.delete(path);
		}
	}

	/**
	 * Install `observed` as `path`'s durable entry under the frames still queued on it, then their entries on top, as
	 * each frame records what it leaves ({@link IndexAppend.bytes}, {@link IndexAppend.leaves}).
	 */
	#rebaseFrames(path: string, observed: IndexEntry | undefined): void {
		this.#touch(path);
		let current = observed;
		for (const frame of this.#pendingFrames.get(path) ?? []) {
			frame.previous = current;
			if (frame.leaves !== undefined) current = frame.leaves ?? undefined;
			else if (frame.removal) current = undefined;
			else if (frame.relative) {
				const bytes = frame.bytes ?? 0;
				current = current
					? { size: current.size + bytes, mtimeMs: frame.mtimeMs }
					: bytes > 0
						? { size: bytes, mtimeMs: frame.mtimeMs }
						: undefined;
			}
		}
		if (current) this.#index.set(path, current);
		else this.#index.delete(path);
	}

	/** A request's frame of `path` landed `written`: `entry` (from its result) is durable, and confirmed. */
	#landFrame(path: string, mtimeMs: number, entry: IndexEntry | null): void {
		this.#dropFrame(path, mtimeMs);
		this.#rebaseFrames(path, entry ?? undefined);
		this.#confirmWritten(path);
	}

	/**
	 * A request's frame of `path` whose outcome is not this storage's own observation (replayed, void after it was
	 * sent, unknown): the frame drops as a failed one does, and the key is marked unconfirmed (CHAIN9 section 5); the
	 * old restore of the pre-write entry as confirmed is gone.
	 */
	#markFrame(path: string, mtimeMs: number): void {
		const dropped = this.#dropFrame(path, mtimeMs);
		if (dropped) {
			if (dropped.next) dropped.next.previous = dropped.frame.previous;
			else {
				const current = this.#index.get(path);
				if (current === undefined || current.mtimeMs === mtimeMs) this.#restoreIndex(path, dropped.frame.previous);
			}
		}
		this.#mark(path);
	}

	/**
	 * Settle `frames`, one request's, by its attempt's index answer: `written` installs the transaction's own result
	 * (an append, a whole write, a title or a truncate its path's revision; a move its source removed and its
	 * destination's revision; a delete every path removed); `marked` marks each; `failed` (not sent) restores each as
	 * before the request.
	 */
	#settleFrames(
		entry: RequestEntry,
		frames: readonly { readonly path: string; readonly mtimeMs: number }[],
		how: "written" | "marked" | "failed",
		result: RequestResult | undefined,
	): void {
		for (const { path, mtimeMs } of frames) {
			if (how === "failed") this.#failFrame(path, mtimeMs);
			else if (how === "marked" || !result) this.#markFrame(path, mtimeMs);
			else if (entry.effect.kind === "move") {
				this.#landFrame(path, mtimeMs, path === entry.effect.src ? null : resultEntry(result.dst, mtimeMs));
			} else if (entry.effect.kind === "remove") this.#landFrame(path, mtimeMs, null);
			else this.#landFrame(path, mtimeMs, resultEntry(result, mtimeMs));
		}
		if (entry.effect.kind !== "remove" || how === "failed") return;
		// A delete's paths that no frame names: those its lock found after the preflight (CHAIN9 section 5). `written`
		// sets every path in its result absent and confirmed, with a ticket of its own, so a read that started before
		// cannot install it; any other answer marks every target it learned.
		const framed = new Set(frames.map(({ path }) => path));
		const landed = how === "written" && result !== undefined;
		for (const path of landed ? (result.paths ?? []) : this.#namedPaths(entry)) {
			if (framed.has(path)) continue;
			if (!landed) {
				this.#mark(path);
				continue;
			}
			this.#rebaseFrames(path, undefined);
			this.#confirmWritten(path);
		}
	}

	/** Reconcile those of `paths` that are unconfirmed and have no ambiguous request (CHAIN9 section 5). */
	async #reconcileMarked(paths: readonly string[]): Promise<void> {
		const marked = uniquePaths(paths).filter(path => this.#unconfirmed.has(path) && !this.#ambiguous.has(path));
		if (marked.length > 0) await this.#reconcile(marked);
	}

	/**
	 * {@link SessionStorage.reconcile}: one current read of `paths`, with a ticket taken when it starts, whose
	 * observations go in under the read fence, each under the frames still queued on its key.
	 */
	async #reconcile(paths: readonly string[]): Promise<void> {
		if (this.#deferredOpen) await this.pendingOpen();
		const unique = uniquePaths(paths);
		if (unique.length === 0) return;
		const ticket = ++this.#ticket;
		this.#readsInFlight.add(ticket);
		try {
			const rows = await this.#backend.loadIndex({ dirs: [], paths: unique });
			const found = new Map<string, IndexEntry>();
			for (const row of rows ?? []) found.set(row.path, { size: row.size, mtimeMs: row.mtimeMs });
			for (const path of unique) {
				if (!this.#admitsRead(path, ticket)) continue;
				const observed = found.get(path);
				this.#rebaseFrames(path, observed);
				if (observed && observed.mtimeMs > this.#nextMtimeMs) this.#nextMtimeMs = observed.mtimeMs;
				this.#accept(path, ticket);
				if (!this.#loadedAll) this.#loadedPaths.add(path);
			}
		} finally {
			this.#readsInFlight.delete(ticket);
			this.#pruneFence();
		}
	}

	/**
	 * Every handle this storage minted is foreign from now (CHAIN9 section 2): a retry with one sends nothing. Its
	 * requests that are still ambiguous stay, and its next write of their paths settles them first.
	 */
	close(): void {
		this.#closed = true;
		this.#requests = new WeakMap();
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

	#enqueuePath(path: string, task: () => Promise<unknown>, options: EnqueueOptions): Promise<void> {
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
		const size = byteLength(content);
		this.#setIndex(path, size, mtimeMs);
		this.#pushFrame(path, { mtimeMs, previous, leaves: { size, mtimeMs } });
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
	#enqueuePaths(paths: readonly string[], task: () => Promise<unknown>, options: EnqueueOptions): Promise<void> {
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
			// A task that wrote nothing (`false`) settles as one that wrote.
			.then(() => {});
		const tracked = operation.catch(err => {
			const error = toError(err);
			// A write the claim fence refused changed nothing, and its caller
			// republishes those entries elsewhere: no durable write is missing.
			if (options.trackDrain && !(error instanceof SessionLeaseLostError)) this.#noteDrainFailure(unique, error);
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
	 * What a read of `path` waits for: the writes queued on it now, settled either way (r6 section 13, 06:11Z). The
	 * read answers with the bytes the store holds after them, never with the refusal of one of them: the writer that
	 * queued that write hears it.
	 */
	#settledPath(path: string): Promise<void> {
		// A line queued after this goes in a batch of its own, as for {@link #awaitPath}.
		this.#gathering.delete(path);
		return this.#pathTails.get(path) ?? RESOLVED;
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
		void tail.then(() => {
			for (const path of unique) {
				if (this.#asyncWriteTail.get(path) === tail) this.#asyncWriteTail.delete(path);
				this._evictReleasedPath(path);
			}
		});
		// On a store that takes receipts each write waits for the caught tail and runs its own settle-first (CHAIN9
		// sections 6 and 8; r6 section 13, 23:27Z): an earlier write's failure is its own caller's, never this write's.
		const wait = (path: string): Promise<void> =>
			this.#takesReceipts ? this.#settledPath(path) : this.#awaitPath(path);
		const queued = (): Promise<void> =>
			unique.length === 1 ? wait(unique[0]) : Promise.all(unique.map(wait)).then(() => {});
		return {
			turn: ahead.length === 0 ? queued() : Promise.all(ahead).then(queued),
			release: () => settled.resolve(),
		};
	}

	/**
	 * {@link SessionStorage.holdWriteTurn}: until the returned release is called, a drain of `path` or of the whole store,
	 * a drain of its sessions, and the exit wait wait for `path` as for a write queued on it. It orders no write and
	 * blocks none. The caller queues the writes it held back before it releases the hold, so a wait that sees the hold
	 * end sees them. A second call of the release does nothing.
	 */
	holdWriteTurn(path: string): () => void {
		const hold = Promise.withResolvers<void>();
		let holds = this.#writeHolds.get(path);
		if (!holds) this.#writeHolds.set(path, (holds = new Set()));
		holds.add(hold.promise);
		this.#armExitWait();
		const held = holds;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			held.delete(hold.promise);
			if (held.size === 0 && this.#writeHolds.get(path) === held) this.#writeHolds.delete(path);
			hold.resolve();
			this._evictReleasedPath(path);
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
	 * whole store, or until the exit's bound ({@link exitWritesDeadline}), and then names each file whose write was not
	 * stored. It is no `afterOthers` callback, so a SQL store's lease release, which is, starts once this has settled.
	 * In an exit it is registered again by the next write once its wait ended, and postmortem runs a registration made
	 * during the exit at once and waits for it: a write queued later in the exit (a session that a teardown closes, or
	 * whose aborted run ends then) is waited for too, within the same bound. A close in a running process still waits
	 * for its own files alone (`SessionManager.close`): only the exit, when no session goes on, waits for every one.
	 */
	#armExitWait(): void {
		if (this.#cancelExitWait) return;
		const store = new WeakRef(this);
		const waitAtExit = (): Promise<void> | undefined => {
			const live = store.deref();
			return live === undefined ? undefined : live.#waitAtExit();
		};
		this.#cancelExitWait = postmortem.register("session-store-writes", waitAtExit, {
			exitOnly: true,
			deadlineMs: EXIT_WAIT_BOUND_MS,
		});
	}

	/** Whether any write is queued on the store, or holds its place in a path's write order. */
	#hasQueuedWrites(): boolean {
		return (
			this.#pathPending.size > 0 ||
			this.#asyncWriteTail.size > 0 ||
			this.#drainPending.size > 0 ||
			this.#writeHolds.size > 0
		);
	}

	/**
	 * The exit callback of {@link #armExitWait}: no promise when nothing is queued, so such an exit does not wait. The
	 * first exit callback of any store starts the exit's bound, also when it finds nothing queued.
	 */
	#waitAtExit(): Promise<void> | undefined {
		const until = exitWritesDeadline();
		if (!this.#hasQueuedWrites()) {
			this.#disarmExitWait();
			return undefined;
		}
		return this.#waitForQueuedWrites(until);
	}

	/**
	 * Cancel this store's exit wait, so the next write registers it again. Called in the same tick as the check that
	 * found the store idle or the bound spent, so no write queued in between goes without a wait.
	 */
	#disarmExitWait(): void {
		this.#cancelExitWait?.();
		this.#cancelExitWait = undefined;
	}

	/** Wait until no write is queued on the store, also one queued meanwhile, until `until`; then name what is left. */
	async #waitForQueuedWrites(until: number): Promise<void> {
		try {
			while (this.#hasQueuedWrites()) {
				const left = until - Date.now();
				const queued = [
					...this.#drainPending,
					...this.#pathPending.values(),
					...this.#asyncWriteTail.values(),
					...[...this.#writeHolds.values()].flatMap(holds => [...holds]),
				];
				if (left <= 0 || (await settledWithin(queued, left)) === "timeout") {
					reportUnstored(this._pathsWithQueuedWrites(), this.#namedAtExit);
					return;
				}
			}
		} finally {
			this.#disarmExitWait();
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
		// Its failure is recorded below, or an earlier one stands for it: never an unhandled rejection.
		promise.catch(() => {});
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

	/**
	 * On a storage that takes receipts: the append's request handle (CHAIN9 section 2), whose `outcome` settles once
	 * the request is conclusive. With `options.retry`, the handle's request is answered again (its cached outcome or
	 * its settle), with no new line in the index.
	 */
	appendSync(line: string, options?: SessionAppendOptions): SessionWriteHandle | void {
		if (this.#closed) throw new Error("Writer closed");
		// On a storage that takes receipts each call is its own request with its own result (CHAIN9 section 2): an
		// earlier call's error refuses no later call; the later request's settle-first decides (section 8).
		if (this.#error && !this.#storage.takesReceipts) throw this.#error;
		if (options?.retry) {
			void this.#trackPromise(this.#storage._retryAppend(this.#path, line, options.retry).then(() => undefined));
			return options.retry;
		}
		// Local index is updated immediately; remote publish stays ordered on the
		// path queue. Callers that need remote durability still await append()/flush().
		const append = this.#storage._appendForWriter(this.#path, line);
		const { settled, handle } = this.#storage._queueAppend(
			this.#path,
			line,
			append,
			() => this.#error,
			this.#pinOwner,
		);
		void this.#trackPromise(settled.then(() => undefined));
		return handle;
	}

	async append(line: string, options?: SessionAppendOptions): Promise<SessionWriteAnswer | void> {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error && !this.#storage.takesReceipts) throw this.#error;
		if (options?.retry) {
			// The retry's own answer (CHAIN9 section 2), never an earlier error the writer keeps.
			const answer = this.#storage._retryAppend(this.#path, line, options.retry);
			this.#trackPromise(answer.then(() => undefined)).catch(() => {});
			return answer;
		}
		const append = this.#storage._appendForWriter(this.#path, line);
		const { settled, handle } = this.#storage._queueAppend(
			this.#path,
			line,
			append,
			() => this.#error,
			this.#pinOwner,
		);
		const tracked = this.#trackPromise(settled.then(() => undefined));
		if (!handle) return tracked;
		// On a storage that takes receipts each call has its own result (CHAIN9 section 2): this request's answer, never
		// the error of an earlier append that the writer keeps.
		tracked.catch(() => {});
		const outcome = await settled;
		return outcome ? { ...outcome, handle } : undefined;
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
