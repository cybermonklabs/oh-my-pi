import * as fs from "node:fs";
import * as path from "node:path";
import { ConcatSink, logger, toError } from "@oh-my-pi/pi-utils";
import { encodeLines, type FullBody, FullBodies } from "./session-body";
import {
	byteLimit,
	byteOffset,
	byteWindow,
	childDirNames,
	childKeyName,
	SessionLeaseLostError,
	SessionWriteConflictError,
	type SessionStorage,
	type SessionStorageStat,
	type SessionStorageWriter,
	type SessionStorageWriteOptions,
	type WriteTextAtomicOptions,
} from "./session-storage";
import { SESSION_TITLE_SLOT_BYTES } from "./session-entries";
import { eexist, enoent } from "./session-storage-errors";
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
 * The title metadata a backend read returns with the bytes it read, from the
 * same snapshot of the session: `undefined` when the session records none (no
 * title update or titled full write set it). A title update with an empty
 * title is a title (a clear), not `undefined`. The storage lays it over the
 * head of the bytes as the session's title slot.
 */
export type SessionStorageReadTitle = SessionTitleUpdate | undefined;

/** {@link SessionStorageBackend.readFull}: the stored text as it is, and the title metadata stored with it. */
export interface SessionStorageFullRead {
	text: string;
	title: SessionStorageReadTitle;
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
 * A store of session files under {@link IndexedSessionStorage}. Every read
 * returns the bytes as they are stored, with the title metadata the store
 * holds for the session from the same snapshot as those bytes: the storage
 * lays the title over the head it returns, so a reader never gets one
 * version's title with another's bytes, and keeps no title of its own.
 */
export interface SessionStorageBackend {
	init(): Promise<void>;
	/** Every session the store holds, with its size and time; no title. */
	loadIndex(): Promise<Iterable<SessionStorageIndexEntry>>;
	/** The stored text and its title metadata, from one read; `null` when `path` holds no session. */
	readFull(path: string): Promise<SessionStorageFullRead | null>;
	/**
	 * At most the first `prefixBytes` and the last `suffixBytes` of the
	 * stored bytes, as text, and the title metadata, from one read. Each count
	 * is one {@link normalizeByteLimit} gave: a whole number, 0 for no window.
	 */
	readSlices(
		path: string,
		prefixBytes: number,
		suffixBytes: number,
	): Promise<[prefix: string, suffix: string, title: SessionStorageReadTitle]>;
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
	 * The stored bytes from byte `fromByte` to the end, as chunks in order.
	 * Before yielding bytes (or finishing an empty read), report the title
	 * from the first window's snapshot to `onTitle`, when provided.
	 * Iterating rejects with ENOENT when `path` holds no session. Optional:
	 * without it the storage reads the whole session and cuts it.
	 */
	readChunks?(
		path: string,
		fromByte: number,
		onTitle?: (title: SessionStorageReadTitle) => void,
	): AsyncIterable<Uint8Array>;
	/**
	 * Replace content, atomically rejecting when the shared backend's current
	 * UTF-8 byte length differs from `expectedSize`.
	 */
	writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void>;
	/**
	 * {@link writeFull} of the UTF-8 bytes `chunks` yields, `byteLength` in all,
	 * without holding them whole; the same size check, and the content replaced
	 * all at once. Read the stream until it reports done before committing,
	 * also once `byteLength` bytes have come: the storage checks a guarded
	 * rewrite's commit guard again at that end, and fails the stream when the
	 * guard no longer passes. A stream that fails or yields a different byte
	 * count replaces nothing.
	 * Optional: without it the storage reads the spooled body back whole and
	 * calls {@link writeFull}, and a full rewrite whose spool cannot be used
	 * fails.
	 */
	writeFullStream?(
		path: string,
		chunks: AsyncIterable<Uint8Array>,
		byteLength: number,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void>;
	/**
	 * Append `line`. `expectedSize` is the size this store's index held for
	 * `path` before the append, which a backend that guards appends (SQL
	 * storage that claims sessions) checks the shared backend's size against,
	 * rejecting with `SessionWriteConflictError` when another writer changed
	 * the file since; others ignore it.
	 */
	append(path: string, line: string, mtimeMs: number, expectedSize?: number): Promise<void>;
	/**
	 * Append `lines`, in order, as one write that stores all of them or none.
	 * `expectedSize` is the size this store's index held for `path` before the
	 * first line, checked once as {@link append} checks it; `mtimeMs` is the
	 * last line's. Throw {@link SessionAppendBatchRolledBackError} only when
	 * the write is known to have stored none of them (its transaction rolled
	 * back before COMMIT): the storage then appends them again, one
	 * {@link append} each, each line taking its own outcome. Any other error
	 * fails every line, and none is appended again. Optional: without it the
	 * storage appends a path's queued lines one {@link append} each.
	 */
	appendBatch?(path: string, lines: readonly string[], mtimeMs: number, expectedSize?: number): Promise<void>;
	/**
	 * Set the session's title metadata and time; its stored bytes and size stay as they are. Rejects with
	 * `ENOENT`, writing nothing, when the store holds no session at `path`.
	 */
	updateSessionTitle(path: string, title: SessionTitleUpdate, mtimeMs: number): Promise<void>;
	truncate(path: string, mtimeMs: number): Promise<void>;
	/**
	 * Remove each of `paths` with its time and title metadata, and with `dir`
	 * (a key prefix ending in `/`) every key under it that the shared store
	 * holds when the removal runs, including ones another client committed
	 * after this store last refreshed.
	 */
	remove(paths: string[], dir?: string): Promise<void>;
	/**
	 * Move `src`'s bytes, time and title metadata to `dst`, replacing what
	 * `dst` held. With `noReplace` a `dst` the shared store holds, including
	 * one another client commits while the move runs, makes it reject with
	 * `EEXIST` naming `dst` and change neither path.
	 */
	move(src: string, dst: string, mtimeMs: number, noReplace?: boolean): Promise<void>;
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
	size: number;
	mtimeMs: number;
	/**
	 * Set on an entry restored after a failed removal: the backend may have
	 * removed the path before the removal reported its failure (a reply lost
	 * after the store ran it), so only a later full write confirms it again.
	 */
	unconfirmed?: true;
}

/**
 * What the listings of a store's keys find in each directory (a `path.resolve`d one): `files`, the keys
 * {@link childKeyName} names one segment inside it, and `dirs`, the names {@link childDirNames} gives inside it, each in
 * the order a scan of the index finds them. A directory no key lies in or below has neither.
 */
interface KeyListings {
	files: Map<string, string[]>;
	dirs: Map<string, Set<string>>;
}

/**
 * The index of a store's keys, with what the listings find in each directory ({@link KeyListings}), worked out on the
 * first ask after a key came or went. They are worked out only while every key resolves alike from any working
 * directory (an absolute path; on Windows one with a drive or a UNC root): while another key is held, there are none,
 * and the listings scan the keys.
 */
class KeyIndex extends Map<string, IndexEntry> {
	/** `undefined` until worked out since the keys last changed; `null` while a key resolves by context. */
	#listings: KeyListings | null | undefined;

	override set(key: string, entry: IndexEntry): this {
		if (this.#listings !== undefined && !super.has(key)) this.#listings = undefined;
		return super.set(key, entry);
	}

	override delete(key: string): boolean {
		const deleted = super.delete(key);
		if (deleted) this.#listings = undefined;
		return deleted;
	}

	override clear(): void {
		this.#listings = undefined;
		super.clear();
	}

	/** What the listings find in each directory, or `undefined` while a key resolves by context. */
	listings(): KeyListings | undefined {
		if (this.#listings === undefined) {
			const files = new Map<string, string[]>();
			const dirs = new Map<string, Set<string>>();
			const resolvedDirs = new Map<string, string>();
			// The spelled directories whose names above them are in `dirs`: keys that share one add nothing more.
			const walked = new Set<string>();
			let alike = true;
			for (const key of super.keys()) {
				if (!keyResolvesAlike(key)) {
					alike = false;
					break;
				}
				const parent = path.dirname(key);
				let resolvedParent = resolvedDirs.get(parent);
				if (resolvedParent === undefined) {
					resolvedParent = path.resolve(parent);
					resolvedDirs.set(parent, resolvedParent);
				}
				const name = path.basename(key);
				if (name && !name.includes("/") && !name.includes("\\")) {
					const inDir = files.get(resolvedParent);
					if (inDir) inDir.push(key);
					else files.set(resolvedParent, [key]);
				}
				if (walked.has(parent)) continue;
				walked.add(parent);
				// As childDirNames: up from the key's directory to the first name it rejects, the first name each
				// resolved directory above gets.
				const named = new Set<string>();
				for (let child = parent; ;) {
					const up = path.dirname(child);
					if (up === child) break;
					const childName = path.basename(child);
					if (!childName || childName.includes("/") || childName.includes("\\")) break;
					const resolvedUp = path.resolve(up);
					if (!named.has(resolvedUp)) {
						named.add(resolvedUp);
						const names = dirs.get(resolvedUp);
						if (names) names.add(childName);
						else dirs.set(resolvedUp, new Set([childName]));
					}
					child = up;
				}
			}
			// Kept only once whole: a build that threw is done again on the next ask.
			this.#listings = alike ? { files, dirs } : null;
		}
		return this.#listings ?? undefined;
	}
}

/**
 * Whether `key` names the same file from any working directory under `paths`' rules: an absolute POSIX path, or on
 * Windows a path with a drive and a root, or a UNC path with its server and share. A key that is not depends on the
 * working directory, or on Windows on the current drive or a drive's own working directory.
 */
export function keyResolvesAlike(key: string, paths: typeof path = path): boolean {
	return paths.sep === "/" ? paths.isAbsolute(key) : /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)/.test(key);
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
}

/**
 * A line queued on a path's append batch: its optimistic index frame, the
 * error of the writer that queued it, and its own outcome, which settles its
 * frame and its bytes of its store's queued appends ({@link AppendAdmission}).
 */
interface QueuedLine {
	line: string;
	/** The line's UTF-8 byte length. */
	readonly bytes: number;
	readonly frame: IndexAppend;
	readonly getError: (() => Error | undefined) | undefined;
	readonly settled: PromiseWithResolvers<void>;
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

/**
 * Match a slash-joined index key remainder against a pattern of the same
 * shape (`"*.jsonl"`, or a wildcard project directory followed by
 * `"*.jsonl"` for the one-level cross-project case). Segment counts must
 * agree, so a direct child never matches a two-segment pattern and a
 * nested key never matches a one-segment one.
 */
function matchesGlob(name: string, pattern: string): boolean {
	const nameParts = name.split("/");
	const patternParts = pattern.split("/");
	if (nameParts.length !== patternParts.length) return false;
	return nameParts.every((part, i) => matchesGlobSegment(part, patternParts[i]));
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
 * the stored ones. A window across the slot's end takes the bytes after it as
 * readText's text holds them: readText lays the slot over the body's bytes and
 * decodes what follows it on its own (`overlayTitleSlotContent`), so a character
 * the slot's end splits reads there as U+FFFD.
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
	const rest = Buffer.from(utf8DecoderKeepingBom.decode(stored.subarray(slot.length - storedFrom)), "utf-8");
	return Buffer.concat([slot.subarray(start), rest.subarray(0, end - slot.length)]);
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

/**
 * The stored chunks from byte `fromByte` (below {@link SESSION_TITLE_SLOT_BYTES}),
 * `chunks`, as {@link overlayTitleSlotContent} lays the title slot over a whole
 * body: with a title, the slot from `fromByte`, then the stored bytes past it
 * (a body shorter than the slot reads as the slot alone); without one, as
 * stored. `title` is the read's title, which the backend reports before its
 * first chunk, so no stored byte before `fromByte` is fetched.
 */
async function* overlayTitleSlotChunks(
	chunks: AsyncIterable<Uint8Array>,
	title: () => SessionStorageReadTitle,
	fromByte: number,
): AsyncGenerator<Uint8Array> {
	// The stored bytes the slot stands for that the read still holds: from `fromByte` to the slot's end.
	let covered = SESSION_TITLE_SLOT_BYTES - fromByte;
	let slotSent = false;
	const slotFrom = (update: SessionTitleUpdate): Uint8Array => {
		slotSent = true;
		return Buffer.from(serializeTitleSlot(update), "utf-8").subarray(fromByte);
	};
	for await (const chunk of chunks) {
		const update = title();
		if (!update) {
			yield chunk;
			continue;
		}
		if (!slotSent) yield slotFrom(update);
		if (covered >= chunk.byteLength) {
			covered -= chunk.byteLength;
			continue;
		}
		yield covered > 0 ? chunk.subarray(covered) : chunk;
		covered = 0;
	}
	const update = title();
	if (update && !slotSent) yield slotFrom(update);
}

export class IndexedSessionStorage implements SessionStorage {
	/**
	 * Sync writes only update {@link #index} and queue the remote publish, so a
	 * caller tracking a durable byte size must wait for {@link drain}.
	 */
	readonly defersSyncPublish = true;
	/**
	 * The bytes from byte `fromByte`, read from the backend in chunks. Set only
	 * when the backend has its own {@link SessionStorageBackend.readChunks}, so a
	 * caller that finds it reads in bounded pieces; a caller that does not
	 * reads the session whole once. The bytes are those {@link readText} reads
	 * from there: the title slot is synthesized over the stored head, so a read
	 * that starts inside it takes the slot from there and the stored bytes past it.
	 */
	readonly readChunks?: (path: string, fromByte?: number) => AsyncIterable<Uint8Array>;
	readonly #backend: SessionStorageBackend;
	/** The bodies of this store's full writes. */
	readonly #bodies: FullBodies;
	readonly #index = new KeyIndex();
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
	#nextMtimeMs = 0;
	/** Paths changed locally while each in-flight {@link refresh} read the backend. */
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
	#deferredOpen: (() => Promise<void>) | undefined;
	/** The deferred open in flight, shared by every use that waits for it. */
	#opening: Promise<void> | undefined;
	#assertExpectedSize(path: string, expectedSize: number | null | undefined): void {
		if (expectedSize === undefined) return;
		const actualSize = this.#index.get(path)?.size ?? null;
		if (actualSize !== expectedSize) {
			throw new SessionWriteConflictError(path, expectedSize, actualSize);
		}
	}

	constructor(backend: SessionStorageBackend) {
		this.#backend = backend;
		this.#bodies = new FullBodies(backend, (path, maxBytes) => this.#storedChunks(path, maxBytes));
		if (backend.readChunks) this.readChunks = (path, fromByte = 0) => this.#readChunks(path, fromByte);
	}

	async initialize(): Promise<void> {
		await this.#backend.init();
		await this.#loadIndex();
	}

	/**
	 * Defer {@link initialize} to this storage's first use, for a process that
	 * may never touch the store (`omp --no-session`): until then nothing
	 * reaches the backend. The first asynchronous operation, queued write or
	 * {@link refresh} opens it and waits for it. A failed open is that use's
	 * error, as `describeFailure` words it, and the next use tries again.
	 * Synchronous reads before the open see only this process's own writes, as
	 * they see no row another process commits until the next refresh.
	 */
	openOnFirstUse(describeFailure: (err: unknown) => Error = toError): void {
		this.#deferredOpen = async () => {
			try {
				await this.#backend.init();
				await this.#loadIndex();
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
	 * `existsSync`, `statSync`, and the listings. A path this storage has an
	 * operation in flight for, or changes while the backend read runs, keeps
	 * its local entry: the read cannot describe a write it may predate. On a
	 * storage whose open was deferred and has not run, this is that open.
	 */
	async refresh(): Promise<void> {
		if (this.#deferredOpen) return this.pendingOpen();
		await this.#loadIndex();
	}

	async #loadIndex(): Promise<void> {
		const window = new Set<string>(this.#pendingFrames.keys());
		this.#refreshWindows.add(window);
		try {
			const rows = await this.#backend.loadIndex();
			const fresh = new Map<string, IndexEntry>();
			for (const row of rows) fresh.set(row.path, { size: row.size, mtimeMs: row.mtimeMs });
			const settled = (path: string): boolean => !window.has(path) && !this.#pendingFrames.has(path);
			for (const path of this.#index.keys()) {
				if (!fresh.has(path) && settled(path)) this.#index.delete(path);
			}
			for (const [path, entry] of fresh) {
				if (!settled(path)) continue;
				this.#index.set(path, entry);
				if (entry.mtimeMs > this.#nextMtimeMs) this.#nextMtimeMs = entry.mtimeMs;
			}
		} finally {
			this.#refreshWindows.delete(window);
		}
	}

	/** Record a local index change in every refresh whose backend read is in flight. */
	#touch(path: string): void {
		for (const window of this.#refreshWindows) window.add(path);
	}

	/**
	 * Quiesce every pending backend op, then report a failure of a drain-tracked op not reported before.
	 * With `path`: the first failure on `path`, else a failure on another path while no write has landed
	 * on the store since it (it may be the store refusing every write), once per path. Without `path`: the
	 * first failure on any path. A failure on another path after a write landed is never reported to
	 * `path`'s drain.
	 */
	async drain(path?: string): Promise<void> {
		// Quiesce EVERY pending backend operation, not just the drain-tracked
		// fire-and-forget publishes: an atomic write whose commit guard passed
		// just before a terminal seal is still on the wire with
		// `trackDrain: false`, and a graceful shutdown (SessionManager.close)
		// must not return while it can still publish under a reopened path.
		// Include writes still preparing a body or waiting for their place in the path's write order.
		while (this.#drainPending.size > 0 || this.#pathPending.size > 0 || this.#asyncWriteTail.size > 0) {
			await Promise.allSettled([
				...this.#drainPending,
				...this.#pathPending.values(),
				...this.#asyncWriteTail.values(),
			]);
		}
		if (path === undefined) {
			const first = this.#drainErrors.values().next().value;
			this.#drainErrors.clear();
			this.#unconfirmedFailure = undefined;
			if (first) throw first;
			return;
		}
		const own = this.#drainErrors.get(path);
		this.#drainErrors.delete(path);
		const unconfirmed = this.#unconfirmedFailure;
		if (own) {
			unconfirmed?.reportedTo.add(path);
			throw own;
		}
		if (unconfirmed && !unconfirmed.reportedTo.has(path)) {
			unconfirmed.reportedTo.add(path);
			throw unconfirmed.error;
		}
	}

	ensureDirSync(_dir: string): void {
		// Indexed backends are flat: directories are derived from key prefixes.
	}

	existsSync(path: string): boolean {
		return this.#index.has(path);
	}

	existsConfirmedSync(path: string): boolean {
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
		this.#assertExpectedSize(path, options?.expectedSize);
		this.#queueFullWrite(path, this.#bodies.text(path, content), options?.expectedSize);
	}

	/**
	 * Streaming {@link writeTextSync}: reads `lines` once, into a temporary
	 * file, or, where the platform has no account ids, into compressed blocks
	 * in memory, and publishes the body from there, so it is never one string.
	 * When the spool cannot be used it streams the lines to the backend instead
	 * (see {@link FullBodies.linesSync}). A subclass or spy that intercepts
	 * {@link writeTextSync} sees full rewrites joined and routed through it,
	 * unless it also intercepts the line writer, which keeps the streamed path.
	 */
	writeLinesSync(path: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void {
		if (
			this.writeTextSync !== IndexedSessionStorage.prototype.writeTextSync &&
			this.writeLinesSync === IndexedSessionStorage.prototype.writeLinesSync
		) {
			this.writeTextSync(path, Array.from(lines).join(""), options);
			return;
		}
		this.#assertExpectedSize(path, options?.expectedSize);
		this.#queueFullWrite(path, this.#bodies.linesSync(path, lines), options?.expectedSize);
	}

	/** Install `body` in the index and queue its publish, tracked by {@link drain}. */
	#queueFullWrite(path: string, body: FullBody, expectedSize: number | null | undefined): void {
		const previous = this.#index.get(path);
		const mtimeMs = this.#allocMtimeMs();
		this.#setIndex(path, body.byteLength, mtimeMs);
		this.#pushFrame(path, { mtimeMs, previous });
		const write = this.#enqueuePath(path, () => body.publish(mtimeMs, expectedSize), { trackDrain: true });
		this.#trackFrame(path, mtimeMs, write);
		if (body.release) void write.then(body.release, body.release);
	}

	/**
	 * Set `path`'s title in the backend's metadata. The index takes only the
	 * update's time: readers read the title with the bytes, from the backend.
	 */
	async updateSessionTitle(path: string, title: SessionTitleUpdate): Promise<void> {
		if (this.#deferredOpen) await this.pendingOpen();
		await this.#inAsyncWriteOrder([path], async () => {
			const previous = this.#index.get(path);
			if (!previous) throw enoent(path);
			const mtimeMs = this.#allocMtimeMs();
			this.#index.set(path, { ...previous, mtimeMs });
			this.#pushFrame(path, { mtimeMs, previous });
			const pending = this.#enqueuePath(path, () => this.#backend.updateSessionTitle(path, title, mtimeMs), {
				trackDrain: false,
			});
			this.#trackFrame(path, mtimeMs, pending);
			try {
				await pending;
			} catch (err) {
				throw toError(err);
			}
		});
	}

	statSync(path: string): SessionStorageStat {
		const entry = this.#index.get(path);
		if (!entry) throw enoent(path);
		return {
			size: entry.size,
			mtimeMs: entry.mtimeMs,
			mtime: new Date(entry.mtimeMs),
		};
	}

	listFilesSync(dir: string, pattern: string): string[] {
		const resolvedDir = path.resolve(dir);
		const segments = pattern.split("/").length;
		const listings = segments === 1 ? this.#index.listings() : undefined;
		if (listings) {
			return (listings.files.get(resolvedDir) ?? []).filter(key => matchesGlob(path.basename(key), pattern));
		}
		const out: string[] = [];
		for (const key of this.#index.keys()) {
			const name = childKeyName(resolvedDir, key, segments);
			if (name === undefined || !matchesGlob(name, pattern)) continue;
			out.push(key);
		}
		return out;
	}

	listDirsSync(dir: string): string[] {
		const resolvedDir = path.resolve(dir);
		const listings = this.#index.listings();
		return listings ? [...(listings.dirs.get(resolvedDir) ?? [])] : childDirNames(resolvedDir, this.#index.keys());
	}

	/**
	 * {@link SessionStorage.listsNothingSync}: no key lies in or below `dir`, so neither listing has one to name. A
	 * store whose listings are not this class's (a subclass's, or a stand-in's), or whose keys are not all absolute,
	 * answers false.
	 */
	listsNothingSync(dir: string): boolean {
		if (
			this.listFilesSync !== IndexedSessionStorage.prototype.listFilesSync ||
			this.listDirsSync !== IndexedSessionStorage.prototype.listDirsSync
		) {
			return false;
		}
		const listings = this.#index.listings();
		if (!listings) return false;
		const resolvedDir = path.resolve(dir);
		return !listings.files.has(resolvedDir) && !listings.dirs.has(resolvedDir);
	}

	listAllSync(): string[] {
		return [...this.#index.keys()];
	}

	exists(path: string): Promise<boolean> {
		const opening = this.pendingOpen();
		return opening ? opening.then(() => this.existsSync(path)) : Promise.resolve(this.existsSync(path));
	}

	/** The text, with the title slot the read's own title makes laid over the stored head ({@link overlayTitleSlotContent}). */
	async readText(path: string): Promise<string> {
		if (this.#deferredOpen) await this.pendingOpen();
		if (!this.#index.has(path)) throw enoent(path);
		await this.#awaitPath(path);
		const read = await this.#backend.readFull(path);
		if (read === null) throw enoent(path);
		return read.title ? overlayTitleSlotContent(read.text, read.title) : read.text;
	}

	/**
	 * The text's first `prefixBytes` and last `suffixBytes`, with the title
	 * slot the read's own title makes laid over the prefix
	 * ({@link overlayTitleSlotPrefix}); the suffix is the stored one.
	 */
	async readTextSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		if (this.#deferredOpen) await this.pendingOpen();
		if (!this.#index.has(path)) throw enoent(path);
		const prefixLimit = normalizeByteLimit(prefixBytes);
		const suffixLimit = normalizeByteLimit(suffixBytes);
		if (prefixLimit === 0 && suffixLimit === 0) return ["", ""];
		await this.#awaitPath(path);
		const [prefix, suffix, title] = await this.#backend.readSlices(path, prefixLimit, suffixLimit);
		return [title ? overlayTitleSlotPrefix(prefix, prefixLimit, title) : prefix, suffix];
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

	/** {@link readChunks}, also on a backend without its own: then one whole read, cut at `fromByte`. */
	async *#readChunks(path: string, fromByte: number): AsyncGenerator<Uint8Array> {
		if (this.#deferredOpen) await this.pendingOpen();
		if (!this.#index.has(path)) throw enoent(path);
		await this.#awaitPath(path);
		const start = Math.max(0, fromByte);
		if (start < SESSION_TITLE_SLOT_BYTES) {
			let title: SessionStorageReadTitle;
			const chunks = this.#backendChunks(path, start, update => {
				title = update;
			});
			yield* overlayTitleSlotChunks(chunks, () => title, start);
		} else {
			yield* this.#backendChunks(path, start);
		}
	}

	/** The stored bytes from `fromByte`: the backend's chunks, or its whole read cut there. */
	async *#backendChunks(
		path: string,
		fromByte: number,
		onTitle?: (title: SessionStorageReadTitle) => void,
	): AsyncGenerator<Uint8Array> {
		if (this.#backend.readChunks) {
			yield* this.#backend.readChunks(path, fromByte, onTitle);
			return;
		}
		const read = await this.#backend.readFull(path);
		if (read === null) throw enoent(path);
		onTitle?.(read.title);
		const bytes = Buffer.from(read.text, "utf-8");
		if (fromByte < bytes.byteLength) yield bytes.subarray(fromByte);
	}

	/** Read raw stored bytes for confirmation, stopping at the first chunk beyond the intended body's size. */
	async *#storedChunks(path: string, maxBytes: number): AsyncGenerator<Uint8Array> {
		let chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
		if (this.#backend.readChunks) {
			chunks = this.#backendChunks(path, 0);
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
		// Each line decodes on its own; only the first, the start of the text, drops a byte order mark.
		const rest = new TextDecoder("utf-8", { ignoreBOM: true });
		let decoder = new TextDecoder();
		const lines = new ConcatSink();
		for await (const chunk of this.#readChunks(path, 0)) {
			for (const line of lines.appendAndFlushLines(chunk)) {
				if (visit(decoder.decode(line))) return;
				decoder = rest;
			}
		}
		// The text after the last newline, "" when the file ends with one, as `split("\n")` yields it.
		visit(decoder.decode(lines.flush()));
	}

	async writeText(path: string, content: string): Promise<void> {
		if (this.#deferredOpen) await this.pendingOpen();
		await this.#inAsyncWriteOrder([path], async () => {
			const { mtimeMs, title } = this.#indexWrite(path, content);
			const pending = this.#enqueuePath(path, () => this.#backend.writeFull(path, content, mtimeMs, title), {
				trackDrain: false,
			});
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
	async writeLinesAtomic(path: string, lines: Iterable<string>, options?: WriteTextAtomicOptions): Promise<void> {
		if (
			this.writeTextAtomic !== IndexedSessionStorage.prototype.writeTextAtomic &&
			this.writeLinesAtomic === IndexedSessionStorage.prototype.writeLinesAtomic
		) {
			return this.writeTextAtomic(path, Array.from(lines).join(""), options);
		}
		await this.#publishAtomic(path, options, () => this.#bodies.lines(path, lines));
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
			if (commitGuard && !commitGuard()) return;
			this.#assertExpectedSize(path, options?.expectedSize);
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
						await ready.publish(mtimeMs, options?.expectedSize, mayPublish);
						if (refused) return false;
					},
					{ trackDrain: false },
				);
				this.#dropFrame(path, mtimeMs);
			} catch (err) {
				const error = toError(err);
				try {
					if (await ready.isStored()) {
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
		if (this.#deferredOpen) await this.pendingOpen();
		const reservation = this.#reserveAsyncWrite([src, dst]);
		try {
			await reservation.turn;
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
		} finally {
			reservation.release();
		}
	}

	async unlink(path: string): Promise<void> {
		if (this.#deferredOpen) await this.pendingOpen();
		const reservation = this.#reserveAsyncWrite([path]);
		try {
			await reservation.turn;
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
		} finally {
			reservation.release();
		}
	}

	async deleteSessionWithArtifacts(
		sessionPath: string,
		options?: { historyDbPath?: string; statsDbPath?: string; recapJournalPath?: string },
	): Promise<void> {
		if (this.#deferredOpen) await this.pendingOpen();
		const artifactsDir = sessionPath.slice(0, -6);
		const prefix = artifactsDir.endsWith("/") ? artifactsDir : `${artifactsDir}/`;
		const reservation = this.#reserveAsyncWrite([
			sessionPath,
			...[...this.#index.keys()].filter(key => key.startsWith(prefix)),
		]);
		try {
			await reservation.turn;
			// Rows another client committed under the artifacts directory (a
			// subagent transcript, a draft) go too: the refresh brings the ones
			// committed so far into this view, and the backend removes every key
			// under the directory it holds when the removal runs, so one committed
			// after the refresh goes as well.
			await this.refresh();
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

			const paths = [sessionPath];
			for (const key of this.#index.keys()) {
				if (key.startsWith(prefix)) paths.push(key);
			}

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
				await this.#enqueuePaths(paths, () => this.#backend.remove(paths, prefix), { trackDrain: false });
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

	openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }): SessionStorageWriter {
		const writer = new IndexedSessionStorageWriter(this, path, options);
		this.#writers.add(writer);
		return writer;
	}

	_writerClosed(writer: IndexedSessionStorageWriter): void {
		this.#writers.delete(writer);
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
		return { mtimeMs, previous };
	}

	/**
	 * Queue the publish of `line` on `path`: it joins the path's batch still
	 * gathering lines ({@link #gathering}), or starts one, which goes to the
	 * backend once the path's earlier operations settle. The promise is the
	 * line's own outcome; its index frame and its bytes of this store's
	 * queued appends ({@link AppendAdmission}) settle with it.
	 */
	_queueAppend(path: string, line: string, append: IndexAppend, getError?: () => Error | undefined): Promise<void> {
		const { mtimeMs } = append;
		const bytes = byteLength(line);
		this.#pushFrame(path, append);
		const queued: QueuedLine = { line, bytes, frame: append, getError, settled: Promise.withResolvers() };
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
	 * a failed one. A batch that fails otherwise fails every line: whether it
	 * stored them is unknown, so none is appended again.
	 */
	async #appendLines(path: string, lines: readonly QueuedLine[]): Promise<void> {
		if (this.#backend.appendBatch && lines.length > 1 && appendsChain(lines)) {
			try {
				await this.#backend.appendBatch(
					path,
					lines.map(queued => queued.line),
					lines[lines.length - 1].frame.mtimeMs,
					lines[0].frame.previous?.size ?? 0,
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
			await this.#backend.append(path, queued.line, queued.frame.mtimeMs, queued.frame.previous?.size ?? 0);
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
			() => this.#dropFrame(path, mtimeMs),
			() => this.#failFrame(path, mtimeMs),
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
		const tracked = operation.catch(err => {
			const error = toError(err);
			// A write the claim fence refused changed nothing, and its caller
			// republishes those entries elsewhere: no durable write is missing.
			if (options.trackDrain && !(error instanceof SessionLeaseLostError)) {
				for (const path of unique) if (!this.#drainErrors.has(path)) this.#drainErrors.set(path, error);
				this.#unconfirmedFailure ??= { error, reportedTo: new Set() };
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
			}
		});
		tracked
			.finally(() => {
				for (const path of unique) {
					if (this.#pathPending.get(path) === tracked) this.#pathPending.delete(path);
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
		void tail.then(() => {
			for (const path of unique) {
				if (this.#asyncWriteTail.get(path) === tail) this.#asyncWriteTail.delete(path);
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
}

class IndexedSessionStorageWriter implements SessionStorageWriter {
	#storage: IndexedSessionStorage;
	#path: string;
	#closed = false;
	#error: Error | undefined;
	#onError: ((err: Error) => void) | undefined;
	#pendingChain: Promise<void> = Promise.resolve();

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
		void this.#trackPromise(this.#storage._queueAppend(this.#path, line, append, () => this.#error));
	}

	async append(line: string): Promise<void> {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
		const append = this.#storage._appendForWriter(this.#path, line);
		await this.#trackPromise(this.#storage._queueAppend(this.#path, line, append, () => this.#error));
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
