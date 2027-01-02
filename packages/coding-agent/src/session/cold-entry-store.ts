/**
 * The store of cold entries' records (see `cold-entries.ts`): a temporary
 * file the account owns alone, or zstd-compressed blocks in memory, with the
 * records read back parsed and frozen through a small cache, and the pacing of
 * the collections that record reads and a load's writes share.
 */
import * as jsc from "bun:jsc";
import * as fs from "node:fs";
import { beginLoopDelegate, endLoopDelegate, logger, toError } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { openFreshPrivateTempFile, openPrivateTempFile, type PrivateTempFile } from "../utils/owner-private-dir";
import { BLOCK_ZSTD_LEVEL } from "./block-zstd-level";
import type { BlobStore } from "./blob-store";
import type { SessionEntry } from "./session-entries";
import { resolveBlobRefsInEntriesSync } from "./session-loader";

/** A record read or written here blocks for the code that called the store: `ui.loop-blocked` names that code too. */
const loopDelegate = beginLoopDelegate();

/** Materialized records a store keeps for the next field read of the same entries, after the first parse. */
const CACHE_ENTRIES = 8;
/**
 * Bytes the materialized records kept may hold together, each counted with
 * its images resolved ({@link freezeAndMeasure}): a record holds an image as
 * a blob reference, its materialized form as the whole base64 data. A
 * snapcompact frame stays a blob reference in both, read through
 * `lazyImageDataSync` when a context build selects it.
 */
const CACHE_BYTES = 16 * 1024 * 1024;
/**
 * Records parsed again after they left a store's cache, across every store in the process, kept in
 * {@link hotRecords}: the entries a redraw shows, whose fields every redraw reads. A count bound of a few records
 * made each redraw parse and deep-freeze each of them again; a record read once (a pass over every older entry) is
 * never kept here, so such a pass holds no more than {@link CACHE_BYTES} as before.
 */
const HOT_ENTRIES = 1024;
/**
 * Bytes the records parsed again may hold together across every store, each counted as {@link CACHE_BYTES} counts
 * it. One budget for all stores: a process running many sessions (inline subagents) keeps no more than this.
 */
export const HOT_RECORD_CACHE_BYTES = 32 * 1024 * 1024;
/** Offsets a store remembers having parsed ({@link materialize}), so it knows a record parsed again. */
const PARSED_OFFSETS = 8192;
/** The task reads run in, counted up once a task that read a record is over ({@link currentTask}). */
let task = 0;
let taskEnding = false;

/** Count {@link task} up: the callback that runs this is a later task than the one that read. */
function endTask(): void {
	if (!taskEnding) return;
	taskEnding = false;
	task++;
}

/**
 * The number of the task running now: a later task has a larger one. A record parsed again in a later task is an
 * entry a redraw shows again ({@link HOT_ENTRIES}); one parsed again in the same task, a pass that reads every entry
 * more than once, whose bodies must not stay in memory after it. The count moves on in whichever callback runs
 * first after the task that read, an immediate or a zero-delay timer: Bun can run the next `setImmediate` callback,
 * where a redraw can run, before a zero-delay timer.
 */
function currentTask(): number {
	if (!taskEnding) {
		taskEnding = true;
		setImmediate(endTask).unref();
		setTimeout(endTask, 0).unref();
	}
	return task;
}
/**
 * Records are written to the store's file, or compressed into one block when
 * the store keeps them in memory, in batches of at most this size: a batch
 * closes before the record that would take it past this size, so a larger
 * record goes alone and a read of a record near it decompresses no more than
 * this. A file store's read of a record still gathered writes the batch at
 * once, so a write can be smaller and so can the block a failed write leaves.
 */
const WRITE_BATCH_BYTES = 1024 * 1024;
const COLD_DIR_KIND = "cold";
const COLD_DIR_LABEL = "Older session entry store directory";
/**
 * Why an append fails when the store closed while the append wrote a batch: a sink of the failed write's warning
 * ran synchronously and closed it ({@link ColdEntryStore.close}). The record is not kept, and the caller is told.
 */
const CLOSED_DURING_APPEND = "A cold entry store closed while it took a record, so the record was not kept.";
/** Why a read of a record fails once its store closed, also when the read's own write let a sink close it. */
const READ_AFTER_CLOSE = "An older session entry was read after its session closed.";
/**
 * Free space a write to a store's file leaves on the file's filesystem: this
 * share of the filesystem, and at least {@link MIN_FREE_BYTES}. The filesystem
 * also holds what the session journal and the agent's tools write, and a full
 * one stops them; the store can keep its records compressed in memory instead.
 * So a write that would leave less moves the store to memory, as a failed
 * write does ({@link refuseNearlyFull}).
 */
const MIN_FREE_FRACTION = 0.05;
/** The least free space a write to a store's file leaves, for a small filesystem ({@link MIN_FREE_FRACTION}). */
const MIN_FREE_BYTES = 512 * 1024 * 1024;

/**
 * Throw when writing `bytes` to a file on the filesystem of `dir` would leave it less free space than
 * {@link MIN_FREE_FRACTION} keeps, or when that free space cannot be read: the floor cannot be kept on a filesystem
 * whose free space is unknown, so the records go where it is known, to a new file or to compressed memory.
 */
function refuseNearlyFull(dir: string, bytes: number): void {
	let stats: fs.StatsFs;
	try {
		stats = fs.statfsSync(dir);
	} catch (error) {
		throw new Error(`The free space on the filesystem of ${dir} cannot be read: ${toError(error).message}`, {
			cause: error,
		});
	}
	const floor = Math.max(MIN_FREE_BYTES, stats.blocks * stats.bsize * MIN_FREE_FRACTION);
	if (stats.bavail * stats.bsize - bytes < floor) {
		throw new Error(`Fewer than ${Math.ceil(floor)} bytes would stay free on the filesystem of ${dir}`);
	}
}
/**
 * Record bytes read back, or written by a load, between two paced collections.
 * One synchronous loop over many cold entries (an extension reading every
 * message's content at a session start) would otherwise pile up the parse
 * garbage of every record it reads before the engine collects any of it, and
 * a load the values of every entry it converts. Loading a 344 MiB transcript
 * and then running such a loop peaked at 1,227 MiB resident unpaced and at
 * about 620 MiB with this value, the loop about a second slower and the load
 * about two; 32 and 64 MiB peaked higher.
 */
const COLLECT_AFTER_RECORD_BYTES = 16 * 1024 * 1024;
/**
 * A full collection waits until the records read since the last one reach the heap in use after it, divided by this,
 * and at least {@link COLLECT_AFTER_RECORD_BYTES}; the paced collections between are eden collections. A full
 * collection marks the whole live heap: with 1.3 GiB live it took about 330 ms, an eden one 8-16 ms. At one full
 * collection per 16 MiB, a pass that read 3.9 GB of records in a session holding about 3 GiB spent more than half of a
 * 127 s block in them. Measured on the 344 MiB transcript above: eden collections alone peaked at about 830 MiB, this
 * pacing at about 610 MiB, as full ones did; with 1.3 GiB live besides, the load and loop took about 4 s this way
 * against 18 s with a full collection every 16 MiB.
 */
const FULL_COLLECTION_HEAP_DIVISOR = 4;
/** Pace collections by the bytes a transcript load or the cold store processes. */
export class CollectionPacer {
	#bytesSinceCollection = 0;
	#bytesSinceFullCollection = 0;
	#parsedBytesSinceCollection = 0;
	#fullCollectionAfterBytes: number;

	constructor(heapUsed = 0) {
		this.#fullCollectionAfterBytes = Math.max(COLLECT_AFTER_RECORD_BYTES, heapUsed / FULL_COLLECTION_HEAP_DIVISOR);
	}

	pace(bytes: number): void {
		this.#bytesSinceCollection += bytes;
		this.#bytesSinceFullCollection += bytes;
		if (this.#bytesSinceCollection >= COLLECT_AFTER_RECORD_BYTES) {
			this.#collect(this.#bytesSinceFullCollection >= this.#fullCollectionAfterBytes);
		}
	}

	noteParsed(bytes: number): void {
		this.#parsedBytesSinceCollection += bytes;
	}

	/** Reclaim the temporary data from a substantial final batch after the load releases it. */
	finish(): void {
		if (this.#parsedBytesSinceCollection >= COLLECT_AFTER_RECORD_BYTES / 2) this.#collect(true);
	}

	#collect(full: boolean): void {
		this.#bytesSinceCollection = 0;
		this.#parsedBytesSinceCollection = 0;
		if (!full) {
			// Bun.gc(false) lets the engine choose the scope, which can be a full collection.
			jsc.edenGC();
			return;
		}
		this.#bytesSinceFullCollection = 0;
		Bun.gc(true);
		this.#fullCollectionAfterBytes = Math.max(
			COLLECT_AFTER_RECORD_BYTES,
			process.memoryUsage().heapUsed / FULL_COLLECTION_HEAP_DIVISOR,
		);
	}
}

/** Count record reads and writes across cold stores. */
const coldStoreCollection = new CollectionPacer();
export function paceCollection(bytes: number): void {
	coldStoreCollection.pace(bytes);
}

/** Where one entry's record lives, read from the entry's hidden slots. */
export interface ColdRecord {
	readonly store: ColdEntryStore;
	readonly offset: number;
	readonly length: number;
}

/**
 * Deep-freeze `value` and return a lower bound of its JSON text's length,
 * counting each UTF-16 unit as one byte as `jsonFits` in `cold-entries.ts`
 * does. For a materialized record that is its size with each image resolved
 * to the base64 data its blob reference stands for; a snapcompact frame
 * counts as the blob reference it stays.
 */
export function freezeAndMeasure(value: unknown): number {
	let units = 0;
	const pending: unknown[] = [value];
	while (pending.length > 0) {
		const item = pending.pop();
		if (typeof item === "string") units += item.length + 2;
		else if (typeof item !== "object" || item === null) units += 1;
		else if (!Object.isFrozen(item)) {
			Object.freeze(item);
			if (Array.isArray(item)) {
				units += item.length + 1;
				for (const element of item) pending.push(element);
			} else {
				units += 1;
				for (const key of Object.keys(item)) {
					units += key.length + 3;
					pending.push(Reflect.get(item, key));
				}
			}
		}
	}
	return units;
}

/** Records from store offset `start` to `end`, whole, kept compressed in memory. */
interface CompressedBlock {
	readonly start: number;
	readonly end: number;
	readonly data: Uint8Array;
}

/** A {@link CompressedBlock} decompressed: its records' bytes, from store offset `block.start`. */
interface DecompressedBlock {
	readonly block: CompressedBlock;
	readonly data: Buffer;
}

export type ColdStoreBacking = "primary" | "fallback" | "memory";

export interface ColdStoreNotice {
	readonly reason: "cold-store";
	readonly backing: ColdStoreBacking;
	readonly detail: string;
}

/** A file holding records from `start` up to the next file or memory block. */
interface StoreFile {
	readonly file: PrivateTempFile;
	readonly start: number;
}

/**
 * Whether a store whose file could not be made was reported; the cause is the
 * host's, so once per process is enough.
 */
let openFailureLogged = false;
let openFallbackLogged = false;

/**
 * Closes a store's file once no manager and no cold entry refers to the
 * store. The file registered refers to no store, so it does not keep the
 * store it closes alive.
 */
const storeRegistry = new FinalizationRegistry<PrivateTempFile>(file => file.close());

/** Whether a store whose rewrite failed was reported; once per process is enough. */
let rewriteFailureLogged = false;

/**
 * Run one full collection once the current task has ended. A store that a
 * rewrite replaced ({@link ColdEntryStore.rewrite}) closes its file when it is
 * collected, and only then is the file's disk free; the engine's own next full
 * collection can come much later. The collection runs outside the rewrite's
 * frames, which still refer to the store.
 */
function collectReplacedStoreSoon(): void {
	setTimeout(() => Bun.gc(true), 0).unref();
}

interface CachedRecord {
	readonly entry: Readonly<Record<string, unknown>>;
	/** The record's size with its images resolved ({@link freezeAndMeasure}), at least its bytes in the store. */
	readonly bytes: number;
}

/** A record in {@link hotRecords}, naming its store by id only: a store nothing else holds is still collected. */
interface HotRecord extends CachedRecord {
	readonly store: number;
}

/**
 * Records parsed again, of every store, by {@link hotKey} ({@link HOT_RECORD_CACHE_BYTES}); a record larger than that
 * budget is not kept.
 */
const hotRecords = new LRUCache<string, HotRecord>({
	max: HOT_ENTRIES,
	maxSize: HOT_RECORD_CACHE_BYTES,
	sizeCalculation: cached => cached.bytes,
});
let nextStoreId = 0;

function hotKey(store: number, offset: number): string {
	return `${store}:${offset}`;
}

/** The records parsed again that every store keeps together, and their bytes counted with images resolved. */
export function hotRecordCacheStats(): { records: number; bytes: number } {
	return { records: hotRecords.size, bytes: hotRecords.calculatedSize };
}

/**
 * One loaded manager's records of cold entries. They normally go to a private
 * file under the temporary directory. A write failure lets the store try a
 * new file once, while the old file keeps the records it already holds. A
 * write that would leave the file's filesystem less free space than
 * {@link MIN_FREE_FRACTION} keeps fails as a full disk does.
 * When no file can be used, new records are compressed in blocks of whole
 * records of at most {@link WRITE_BATCH_BYTES} (a larger record goes alone),
 * each block closed by the end of the pass that gathered its records at the
 * latest. A file store writes the records it gathered when that pass ends at
 * the latest too ({@link append}).
 * A synchronous read pass shares the decompressed block until it moves on
 * or yields. A record is the entry as the manager held it, with image data
 * replaced by blob references except for data URLs, whose text
 * can hold a secret no store may get unmasked. Every cold entry refers to
 * its store, so a clone sharing the entries keeps it open as long as it needs
 * it; the last manager holding it closes it when that manager closes
 * ({@link release}).
 */
export class ColdEntryStore {
	readonly #blobs: BlobStore;
	readonly #uid: number | undefined;
	readonly #files: StoreFile[] = [];
	#backing: ColdStoreBacking;
	#retriedWrite = false;
	/** The notices from opening the store and its bounded write recovery, in order. */
	readonly #notices: ColdStoreNotice[] = [];
	/** A cold entry can keep the store alive after its manager is collected. */
	readonly #noticeListeners = new Set<WeakRef<(notice: ColdStoreNotice) => void>>();
	#loadCollection: CollectionPacer | undefined;
	#closed = false;
	/** Bytes handed out to records. */
	#bytes = 0;
	/** Bytes in the files. Every later record is in a block or in `#pending`. */
	#written = 0;
	/** Records past the files, compressed in memory in offset order. */
	readonly #blocks: CompressedBlock[] = [];
	/**
	 * The block the latest read decompressed, for the reads of the same
	 * synchronous pass (a full rewrite, a walk of every entry); dropped in a
	 * microtask, so nothing of it outlives the pass ({@link #readBlock}).
	 */
	#decompressed: DecompressedBlock | undefined;
	/**
	 * Records after the files and the blocks, gathered for the next write or
	 * block, in offset order; written or compressed when the synchronous pass
	 * that gathered them ends at the latest ({@link append}).
	 */
	#pending: Buffer[] = [];
	#pendingBytes = 0;
	/** Set while {@link #flush} writes or compresses a batch that is still among the gathered records. */
	#flushing = false;
	/** Managers holding the store ({@link retain}). */
	#holders = 0;
	/** Whether an entry that stayed whole because its record could not be made was reported. */
	#recordFailureLogged = false;
	/**
	 * Materialized records by offset, each counted with its images resolved; a
	 * record larger than {@link CACHE_BYTES} so counted is not kept.
	 */
	readonly #cache = new LRUCache<number, CachedRecord>({
		max: CACHE_ENTRIES,
		maxSize: CACHE_BYTES,
		sizeCalculation: cached => cached.bytes,
	});
	#materializations = 0;
	/** This store's part of {@link hotKey}. */
	readonly #id = nextStoreId++;
	/**
	 * Offsets of records this store parsed for a field read and counts as read once, with the task of that parse
	 * ({@link PARSED_OFFSETS}, {@link currentTask}).
	 */
	readonly #parsed = new LRUCache<number, number>({ max: PARSED_OFFSETS });
	#hydrations = 0;
	/**
	 * The entries made whole and not yet taken by their manager ({@link takeHydrated}), held weakly: a store can
	 * outlive the manager that took its entries (a snapshot taken to roll a switch back still reads it), and must not
	 * keep them.
	 */
	#hydrated: WeakRef<object>[] = [];
	#recordFailures = 0;

	/**
	 * A new store over a private temporary file, or in compressed memory if
	 * the platform has no account ID or neither directory yields a file.
	 */
	static open(blobs: BlobStore): ColdEntryStore {
		// Without an account id there is no owner to check the store directory
		// against, and a file takes its directory's access list (Windows): the
		// records, which hold the entries unmasked, stay in memory instead.
		const uid = process.getuid?.();
		if (uid === undefined) return new ColdEntryStore(blobs, uid);
		let file: PrivateTempFile;
		try {
			file = openPrivateTempFile(COLD_DIR_KIND, uid, COLD_DIR_LABEL);
		} catch (error) {
			const store = new ColdEntryStore(blobs, uid);
			const detail = toError(error).message;
			store.#setNotice("memory", detail);
			if (!openFailureLogged) {
				openFailureLogged = true;
				logger.warn(
					"Older session entries are kept compressed in memory: their store cannot be made under the temporary directory",
					{ error: detail },
				);
			}
			return store;
		}
		const store = new ColdEntryStore(blobs, uid, file);
		if (file.fallbackReason !== undefined) {
			store.#setNotice("fallback", file.fallbackReason);
			if (!openFallbackLogged) {
				openFallbackLogged = true;
				logger.warn("Older session entries use a fresh private temporary directory", {
					error: file.fallbackReason,
				});
			}
		}
		return store;
	}

	private constructor(blobs: BlobStore, uid: number | undefined, file?: PrivateTempFile) {
		this.#blobs = blobs;
		this.#uid = uid;
		this.#backing = file ? (file.fallbackReason === undefined ? "primary" : "fallback") : "memory";
		if (file) {
			this.#files.push({ file, start: 0 });
			storeRegistry.register(this, file, this);
		}
	}

	/** Whether the store takes new records: it is open. */
	get writable(): boolean {
		return !this.#closed;
	}

	/** Bytes of records written to the store. */
	get bytes(): number {
		return this.#bytes;
	}

	/** Managers holding the store ({@link retain}). */
	get holders(): number {
		return this.#holders;
	}

	/** Whether new records are kept compressed in memory. */
	get inMemory(): boolean {
		return this.#backing === "memory";
	}

	get backing(): ColdStoreBacking {
		return this.#backing;
	}

	get notices(): readonly ColdStoreNotice[] {
		return this.#notices;
	}

	/** Observe backing changes while the caller holds the listener. */
	onNotice(listener: (notice: ColdStoreNotice) => void): () => void {
		const ref = new WeakRef(listener);
		this.#noticeListeners.add(ref);
		return () => {
			this.#noticeListeners.delete(ref);
		};
	}

	#setNotice(backing: ColdStoreBacking, detail: string): void {
		const notice: ColdStoreNotice = { reason: "cold-store", backing, detail };
		this.#notices.push(notice);
		for (const ref of this.#noticeListeners) {
			const listener = ref.deref();
			if (listener) listener(notice);
			else this.#noticeListeners.delete(ref);
		}
	}

	/** Bytes of the compressed blocks the store keeps in memory. */
	get compressedBytes(): number {
		let bytes = 0;
		for (const block of this.#blocks) bytes += block.data.byteLength;
		return bytes;
	}

	/** Records read and parsed to serve an accessor read (cache misses). */
	get materializations(): number {
		return this.#materializations;
	}

	/** Cold entries made whole again. */
	get hydrations(): number {
		return this.#hydrations;
	}

	/** Records that could not be made ({@link noteRecordFailure}). */
	get recordFailures(): number {
		return this.#recordFailures;
	}

	/** The blob store image data of this store's records live in. */
	get blobs(): BlobStore {
		return this.#blobs;
	}

	/** Share the in-flight load's collection budget until the store is handed over to the session. */
	setLoadCollection(collection: CollectionPacer | undefined): void {
		this.#loadCollection = collection;
	}

	paceRecord(bytes: number): void {
		(this.#loadCollection ?? coldStoreCollection).pace(bytes);
	}

	/**
	 * The record parsed fresh and unfrozen, its blob references resolved when
	 * `resolveBlobs`. Its bytes count toward the next paced collection
	 * ({@link COLLECT_AFTER_RECORD_BYTES}). With `onRestored`, a blob the
	 * store's tier restores later is not resolved into the parsed record:
	 * `onRestored` runs instead ({@link resolveBlobRefsInEntriesSync}).
	 */
	parse(record: ColdRecord, resolveBlobs: boolean, onRestored?: () => void): Record<string, unknown> {
		const entry = JSON.parse(this.#read(record).toString("utf8")) as Record<string, unknown>;
		if (resolveBlobs) resolveBlobRefsInEntriesSync([entry as unknown as SessionEntry], this.#blobs, onRestored);
		this.#loadCollection?.noteParsed(record.length);
		this.paceRecord(record.length);
		return entry;
	}

	/**
	 * The record parsed, its blob references resolved and deep-frozen. After
	 * its first parse the store keeps it among its 8 most recent while together
	 * they hold at most {@link CACHE_BYTES}; a record parsed again in a later
	 * task goes to {@link hotRecords}, where the records so parsed across every
	 * store stay while together they hold at most
	 * {@link HOT_RECORD_CACHE_BYTES}. A blob the store's tier restores after the
	 * parse is not written into the frozen record: the record leaves both, and
	 * the next read parses it again with the blob in the local store. A read
	 * during which a log sink closes the store (a warning of the blob
	 * resolution) throws, as a read of a closed store does, and keeps nothing.
	 */
	materialize(record: ColdRecord): Readonly<Record<string, unknown>> {
		const key = hotKey(this.#id, record.offset);
		const hot = hotRecords.get(key);
		if (hot) return hot.entry;
		const cached = this.#cache.get(record.offset);
		if (cached) return cached.entry;
		const entry = this.parse(record, true, () => {
			this.#cache.delete(record.offset);
			hotRecords.delete(key);
		});
		if (this.#closed) throw new Error(READ_AFTER_CLOSE);
		const bytes = Math.max(record.length, freezeAndMeasure(entry));
		this.#materializations++;
		const now = currentTask();
		const firstParse = this.#parsed.get(record.offset);
		if (firstParse !== undefined && firstParse !== now) {
			this.#parsed.delete(record.offset);
			hotRecords.set(key, { entry, bytes, store: this.#id });
		} else {
			if (firstParse === undefined) this.#parsed.set(record.offset, now);
			this.#cache.set(record.offset, { entry, bytes });
		}
		return entry;
	}

	/** Whether the materialized record is among those kept for the next field read ({@link materialize}). */
	keepsMaterialized(record: ColdRecord): boolean {
		return this.#cache.has(record.offset) || hotRecords.has(hotKey(this.#id, record.offset));
	}

	/**
	 * Stop keeping the materialized record for the next field read: no field read follows the read that parsed it, and
	 * that parse does not count as a read ({@link hotRecords}).
	 */
	forgetMaterialized(record: ColdRecord): void {
		this.#cache.delete(record.offset);
		this.#parsed.delete(record.offset);
		hotRecords.delete(hotKey(this.#id, record.offset));
	}

	/** Count a hydration of one of this store's entries, and keep `entry` for {@link takeHydrated}. */
	noteHydration(entry: object): void {
		this.#hydrations++;
		this.#hydrated.push(new WeakRef(entry));
	}

	/**
	 * The entries made whole that `owns` claims and that are still alive: the ones a write can have left whole. The
	 * managers that share this store (a persistent copy, a snapshot) each take only their own; the others stay for
	 * their manager.
	 */
	takeHydrated(owns: (entry: object) => boolean): ReadonlySet<object> {
		const taken = new Set<object>();
		const others: WeakRef<object>[] = [];
		for (const ref of this.#hydrated) {
			const entry = ref.deref();
			if (!entry) continue;
			if (owns(entry)) taken.add(entry);
			else others.push(ref);
		}
		this.#hydrated = others;
		return taken;
	}

	/** Report an entry that stays whole because its record could not be made; logged once per store. */
	noteRecordFailure(error: unknown): void {
		this.#recordFailures++;
		if (this.#recordFailureLogged) return;
		this.#recordFailureLogged = true;
		logger.warn("An older session entry stays in memory: its record could not be made", {
			error: error instanceof Error ? error.message : String(error),
		});
	}

	/** Count one more manager holding the store. */
	retain(): void {
		this.#holders++;
	}

	/**
	 * Drop one manager's hold. With `close` (the manager closes) the store
	 * closes at once when no other manager holds it; a store a manager let go
	 * of otherwise (a switch to another session) closes once it is collected,
	 * since a snapshot taken to roll that switch back can still read it.
	 */
	release(close: boolean): void {
		this.#holders = Math.max(0, this.#holders - 1);
		if (close && this.#holders === 0) this.close();
	}

	/** Close the store now; a later read of one of its records throws. */
	close(): void {
		this.#closed = true;
		this.#cache.clear();
		this.#parsed.clear();
		const hotKeys: string[] = [];
		for (const [key, hot] of hotRecords.entries()) if (hot.store === this.#id) hotKeys.push(key);
		for (const key of hotKeys) hotRecords.delete(key);
		this.#hydrated = [];
		this.#pending = [];
		this.#pendingBytes = 0;
		this.#blocks.length = 0;
		this.#decompressed = undefined;
		this.#noticeListeners.clear();
		storeRegistry.unregister(this);
		for (const { file } of this.#files) file.close();
		this.#files.length = 0;
	}

	/**
	 * Write one record; its entry becomes cold through `convertToColdEntry` (cold-entries.ts). Only while
	 * {@link writable}. The record is gathered with the others of the same synchronous pass and written with
	 * them when the pass ends, in a microtask, or sooner when the batch fills or one of them is read. An append
	 * that writes a batch whose failed write's warning closes the store (a sink that ends the session) throws:
	 * a closed store cannot read the record back, so the caller is not handed one.
	 */
	append(data: Buffer): ColdRecord {
		if (!this.writable) throw new Error("A cold entry store that closed cannot take a record.");
		// A record that would take the batch past its size starts the next one,
		// so a block holds one record larger than that alone.
		if (this.#pendingBytes > 0 && this.#pendingBytes + data.length > WRITE_BATCH_BYTES) {
			this.#flushOrFail(CLOSED_DURING_APPEND);
		}
		const record: ColdRecord = { store: this, offset: this.#bytes, length: data.length };
		this.#pending.push(data);
		this.#pendingBytes += data.length;
		this.#bytes += data.length;
		// A record a log sink appends while a write of this store runs ({@link #flush}) waits for the end of its pass.
		if (this.#pendingBytes >= WRITE_BATCH_BYTES && !this.#flushing) {
			this.#flushOrFail(CLOSED_DURING_APPEND);
		} else {
			if (ColdEntryStore.#gatheredInPass.size === 0) queueMicrotask(ColdEntryStore.#flushPass);
			ColdEntryStore.#gatheredInPass.add(this);
		}
		return record;
	}

	/** The stores the current synchronous pass gathered records in, each written when the pass ends ({@link append}). */
	static readonly #gatheredInPass = new Set<ColdEntryStore>();

	/**
	 * Write the records each store gathered in the pass that just ended, so their bytes, which hold the entries
	 * as they were, do not stay in memory until a later pass fills the batch, and a file store writes them while
	 * the disk that took the records' pass still has room, not at a later read, when a failed write's warning
	 * can let a sink close the store under a record its caller already holds. One callback for every store, and
	 * no store in it: a store nothing else refers to stays collectable, and its file closes with it. The set is
	 * emptied before any store is written: a record appended while this runs (by a sink of the warnings below)
	 * is gathered in a pass of its own, and the callback that pass queues writes it when it ends.
	 */
	static readonly #flushPass = (): void => {
		const stores = [...ColdEntryStore.#gatheredInPass];
		ColdEntryStore.#gatheredInPass.clear();
		for (const store of stores) {
			if (store.#closed) continue;
			try {
				store.#flush();
			} catch (error) {
				// A sink of the failed write's warning closed the store: no record is left to report.
				if (store.#closed) continue;
				// The records stay gathered and are read from there; the next batch tries again.
				logger.warn("Older session entries could not be compressed; they stay in memory as they are", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	};

	/**
	 * A new store with a copy of each record in `records`, which are records
	 * of this store in offset order. The result maps the offset of each record
	 * here to its copy. A compaction uses this to drop the records that no
	 * entry names (`compactColdStore` in cold-entries.ts). The new store is
	 * made as {@link open} makes one, so its writes leave the free space that
	 * {@link refuseNearlyFull} keeps, and go to compressed memory where its file
	 * cannot take them. The entries made whole and not yet taken
	 * ({@link takeHydrated}) move to the new store, whose entries they now are.
	 * When a record cannot be read, the new store closes, the result is
	 * undefined, and this store stays as it was. When the copy is made and this
	 * store has a file, a full collection runs after the current task. So when
	 * nothing else refers to this store, it closes its file soon.
	 */
	rewrite(records: readonly ColdRecord[]): { store: ColdEntryStore; moved: Map<number, ColdRecord> } | undefined {
		if (this.#closed) return undefined;
		const store = ColdEntryStore.open(this.#blobs);
		const moved = new Map<number, ColdRecord>();
		try {
			for (const record of records) moved.set(record.offset, store.append(this.#read(record)));
		} catch (error) {
			store.close();
			if (!rewriteFailureLogged) {
				rewriteFailureLogged = true;
				logger.warn("Older session entries stay in their store: copying the records the entries name failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return undefined;
		}
		store.#hydrated = this.#hydrated;
		this.#hydrated = [];
		if (this.#files.length > 0) collectReplacedStoreSoon();
		return { store, moved };
	}

	/** Whether `record` of this store holds exactly `data`, so an entry that goes cold unchanged can take it back. */
	holds(record: ColdRecord, data: Buffer): boolean {
		return record.store === this && record.length === data.length && this.#read(record).equals(data);
	}

	/**
	 * Write the gathered records or put them into a compressed block. A write
	 * that {@link refuseNearlyFull} refuses before it starts fails as any other.
	 * The records leave the gathered ones only once they are written (to the
	 * current file or the new one a failed write tries) or compressed, so a
	 * compression that throws loses none.
	 *
	 * The batch is the records gathered when this starts (in batches of at most
	 * {@link WRITE_BATCH_BYTES} when they fill more), each fixed by count, bytes
	 * and first offset, and only those leave the gathered ones: a record
	 * appended while this runs follows the batch. The failed write's notice and
	 * warning, whose sinks run synchronously and may append to this store or
	 * close it, are given only once the batch is in the new file or its block,
	 * or still gathered when the compression threw. A caller that hands out or
	 * reads a record goes through {@link #flushOrFail}, which tells a store that
	 * closed there by name.
	 */
	#flush(): void {
		// A write that runs already owns the gathered records: a log sink it reaches (the open of the retry's file logs
		// at debug level) appends after its batch, and its record waits for the end of its pass ({@link append}).
		if (this.#pendingBytes === 0 || this.#flushing) return;
		// The records gathered now go in batches of at most WRITE_BATCH_BYTES (a larger record alone), in offset order.
		// `append` keeps them to one batch, but for the records such a sink appended, which can fill more than one.
		const end = this.#bytes;
		while (!this.#closed && this.#pendingBytes > 0 && this.#bytes - this.#pendingBytes < end) {
			let count = 0;
			let bytes = 0;
			let offset = this.#bytes - this.#pendingBytes;
			while (count < this.#pending.length && offset < end) {
				const length = this.#pending[count]!.length;
				if (count > 0 && bytes + length > WRITE_BATCH_BYTES) break;
				bytes += length;
				offset += length;
				count++;
			}
			this.#flushBatch(count, bytes);
		}
	}

	/** {@link #flush} of the first `count` gathered records, `bytes` long. */
	#flushBatch(count: number, bytes: number): void {
		const start = this.#bytes - this.#pendingBytes;
		const data = count === 1 ? this.#pending[0]! : Buffer.concat(this.#pending.slice(0, count), bytes);
		const current = this.#files.at(-1);
		let failure: string | undefined;
		/** The backing the retry's new file gave the store, once that file took the batch. */
		let movedTo: ColdStoreBacking | undefined;
		this.#flushing = true;
		try {
			if (current && !this.inMemory) {
				try {
					this.#writeBatch(current.file, data, this.#written - current.start);
					this.#written += bytes;
					this.#pending.splice(0, count);
					this.#pendingBytes -= bytes;
					return;
				} catch (error) {
					failure = toError(error).message;
				}
				if (this.#written === 0) {
					current.file.close();
					this.#files.pop();
					storeRegistry.unregister(this);
				}
				if (!this.#retriedWrite && this.#uid !== undefined) {
					this.#retriedWrite = true;
					let replacement: PrivateTempFile | undefined;
					try {
						replacement =
							this.#backing === "fallback"
								? openFreshPrivateTempFile(COLD_DIR_KIND, this.#uid, COLD_DIR_LABEL, failure)
								: openPrivateTempFile(COLD_DIR_KIND, this.#uid, COLD_DIR_LABEL);
						this.#writeBatch(replacement, data, 0);
					} catch (error) {
						replacement?.close();
						replacement = undefined;
						failure = `${failure}. Retrying with a new temporary file failed: ${toError(error).message}`;
					}
					// A sink of the open's log closed the store: nothing is left to write or tell.
					if (this.#closed) {
						replacement?.close();
						return;
					}
					if (replacement) {
						this.#files.push({ file: replacement, start: this.#written });
						storeRegistry.register(this, replacement, this);
						this.#written += bytes;
						this.#pending.splice(0, count);
						this.#pendingBytes -= bytes;
						const reason = replacement.fallbackReason;
						const wasPrimary = this.#backing === "primary";
						this.#backing = reason === undefined ? "primary" : "fallback";
						if (wasPrimary && reason !== undefined) failure = `${failure}. ${reason}`;
						movedTo = this.#backing;
						return;
					}
				}
				this.#backing = "memory";
			}
			const block: CompressedBlock = {
				start,
				end: start + bytes,
				data: Bun.zstdCompressSync(data, { level: BLOCK_ZSTD_LEVEL }),
			};
			this.#pending.splice(0, count);
			this.#pendingBytes -= bytes;
			this.#blocks.push(block);
		} finally {
			this.#flushing = false;
			// Told once the batch is in the new file or its block, or still gathered when the compression threw: a
			// sink of the notice or the warning appends after it.
			if (failure !== undefined && !this.#closed) {
				if (movedTo !== undefined) {
					this.#setNotice(movedTo, failure);
					logger.warn("Older session entries use a new temporary file after a write failed", { error: failure });
				} else {
					this.#setNotice("memory", failure);
					logger.warn("Older session entries are kept compressed in memory: writing their store failed", {
						error: failure,
					});
				}
			}
		}
	}

	#writeBatch(file: PrivateTempFile, data: Buffer, offset: number): void {
		refuseNearlyFull(file.filesystemDir, data.length);
		const fd = file.fd;
		let done = 0;
		while (done < data.length) {
			const written = fs.writeSync(fd, data, done, data.length - done, offset + done);
			if (written === 0) throw new Error("Writing the older session entry store made no progress");
			done += written;
		}
	}

	/**
	 * {@link #flush}, and throw `closedError` when a sink of its failed write's notice or warning closed the store:
	 * also when the compression threw after that write, whose error is then the cause. A closed store reads no record
	 * back, so the append or read that started the write fails as a closed store's, whatever else went wrong in it.
	 */
	#flushOrFail(closedError: string): void {
		try {
			this.#flush();
		} catch (error) {
			if (this.#closed) throw new Error(closedError, { cause: error });
			throw error;
		}
		if (this.#closed) throw new Error(closedError);
	}

	#read(record: ColdRecord): Buffer {
		if (this.#closed) throw new Error(READ_AFTER_CLOSE);
		const pendingStart = this.#bytes - this.#pendingBytes;
		if (record.offset >= pendingStart) {
			// A file store writes the batch the record is in, and reads it back
			// from where that left it; a store in memory reads the gathered bytes,
			// as does a read a log sink makes while a write of this store runs.
			if (!this.inMemory && !this.#flushing) this.#flushOrFail(READ_AFTER_CLOSE);
			else return this.#readPending(record, pendingStart);
		}
		if (record.offset < this.#written) return this.#readFile(record);
		return this.#readBlock(record);
	}

	/** `record` among the gathered records, which start at store offset `start`. */
	#readPending(record: ColdRecord, start: number): Buffer {
		let offset = start;
		for (const data of this.#pending) {
			if (offset === record.offset && data.length === record.length) return data;
			offset += data.length;
		}
		throw new Error("A cold session entry's record is missing from its store.");
	}

	#readFile(record: ColdRecord): Buffer {
		const latest = this.#files.at(-1);
		const segment = latest && record.offset >= latest.start ? latest : this.#files[0];
		if (!segment) throw new Error("A cold session entry's record is missing from its store.");
		const fd = segment.file.fd;
		const offset = record.offset - segment.start;
		const data = Buffer.allocUnsafe(record.length);
		let done = 0;
		while (done < record.length) {
			const read = fs.readSync(fd, data, done, record.length - done, offset + done);
			if (read === 0) throw new Error("A cold session entry's record is truncated.");
			done += read;
		}
		return data;
	}

	/**
	 * `record` from the block that holds it: the block the latest read
	 * decompressed when the record is in it, else its block decompressed and
	 * kept for the reads of the same synchronous pass, which drops it once the
	 * pass ends.
	 */
	#readBlock(record: ColdRecord): Buffer {
		let decompressed = this.#decompressed;
		if (!decompressed || record.offset < decompressed.block.start || record.offset >= decompressed.block.end) {
			const block = this.#blockOf(record);
			decompressed = { block, data: Bun.zstdDecompressSync(block.data) };
			this.#decompressed = decompressed;
			queueMicrotask(() => {
				this.#decompressed = undefined;
			});
		}
		const at = record.offset - decompressed.block.start;
		return decompressed.data.subarray(at, at + record.length);
	}

	/** The block that holds `record`. */
	#blockOf(record: ColdRecord): CompressedBlock {
		const blocks = this.#blocks;
		let low = 0;
		let high = blocks.length - 1;
		while (low <= high) {
			const middle = (low + high) >>> 1;
			const block = blocks[middle]!;
			if (record.offset < block.start) high = middle - 1;
			else if (record.offset >= block.end) low = middle + 1;
			else return block;
		}
		throw new Error("A cold session entry's record is missing from its store.");
	}
}

endLoopDelegate(loopDelegate);
