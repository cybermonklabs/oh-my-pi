import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isAscii, isUtf8 } from "node:buffer";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	ConcatSink,
	getBlobsDir,
	isEisdir,
	isEnoent,
	isEnotdir,
	isRecord,
<<<<<<< HEAD
	JSONL_PARSE_WINDOW,
	jsonlWindowEnd,
	parseJsonlLenient,
	parseJsonlLenientAsync,
||||||| 571236a1085b
	parseJsonlLenient,
=======
	logger,
	type NestedWalk,
	parseJsonlLenientSteps,
	restoreSymbolTags,
	runNested,
	runToCompletion,
	structuredCloneDeep,
>>>>>>> 0937feb22ad2
} from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { TRANSCRIPT_READ_CAP } from "../collab/protocol";
import { stripBom } from "../edit/normalize";
import { Semaphore } from "../task/parallel";
import { blobExtensionForImageMimeType } from "../utils/image-format";
import {
	type SessionStorageChunk,
	type SessionStorageFullRead,
	type SessionStorageReadTitle,
	titledBytes,
} from "./indexed-session-storage";
import { isArchivedSessionPath } from "./session-archive";
import {
	BlobStore,
	blobStagingPath,
	cachedBlobDisplayPath,
	isBlobRef,
	lazyImageDataSync,
	parseBlobRef,
	resolveImageData,
	resolveImageDataSync,
	resolveImageDataUrl,
	resolveImageDataUrlSync,
} from "./blob-store";
import { buildSessionContext } from "./session-context";
<<<<<<< HEAD
import type { FileEntry, SessionEntry, SessionHeader } from "./session-entries";
import { migrateToCurrentVersion } from "./session-migrations";
import { isExternalizableImagePosition, isPersistenceTruncatedString } from "./session-persistence";
import { customSessionStorage, FileSessionStorage, type SessionStorage } from "./session-storage";
import { enotdir } from "./session-storage-errors";
import { readSessionHeaderPrefix } from "./session-header-id";
||||||| 571236a1085b
import type { FileEntry, RawFileEntry, SessionEntry, SessionHeader } from "./session-entries";
import { migrateToCurrentVersion } from "./session-migrations";
import { isExternalizableImagePosition, isPersistenceTruncatedString } from "./session-persistence";
import { FileSessionStorage, type SessionStorage } from "./session-storage";
import { enotdir } from "./session-storage-errors";
import { readSessionHeaderPrefix } from "./session-header-id";
=======
>>>>>>> 0937feb22ad2
import {
	resolveSessionLeafId,
	type CompactionEntry,
	type FileEntry,
	type RawFileEntry,
	type SessionEntry,
	type SessionHeader,
} from "./session-entries";
import { migrateToCurrentVersion } from "./session-migrations";
import { imageAt, isPersistenceTruncatedString, resolvedImageSiteOf } from "./session-persistence";
import {
	defaultSessionStorage,
	FileSessionStorage,
	readStoredSlices,
	readStoredText,
	retryRacedRead,
	SessionReadConflictError,
	type SessionStorage,
} from "./session-storage";
import { enotdir } from "./session-storage-errors";
import {
	readSessionHeaderPrefix,
	SessionContentHasher,
	type SessionContentSnapshot,
	sessionIdFromContent,
} from "./session-header-id";
import {
	overlayTitleSlotContent,
	parseTitleSlotFromContent,
	parseTitleSlotLine,
	type SessionTitleUpdate,
	slottedTitle,
	titleUpdateFromSlot,
} from "./session-title-slot";
import { applyEntryPatches } from "./entry-patches";
import { applyToolResultPrunes } from "./tool-result-prunes";
import { dropOldResumeRecord, holdsOldResumeRecord } from "./old-resume-records";
import { keepStoredSize } from "./oversized-lines";

const LF = new Uint8Array([0x0a]);

const STREAM_LOAD_THRESHOLD_BYTES = 8 * 1024 * 1024;
const STREAM_YIELD_BYTES = 1 * 1024 * 1024;
const STREAM_YIELD_ENTRIES = 8_192;
const WHOLE_PARSE_CHARS = 256 * 1024;
const WHOLE_VISIT_ENTRIES = 1024;
/**
 * Bytes per read of the streaming loader: the first read is small so a scan
 * that stops after a few records parses little, and each later read doubles up
 * to the full size.
 */
const STREAM_FIRST_READ_BYTES = 64 * 1024;
const STREAM_READ_BYTES = 1 * 1024 * 1024;
const BLOB_READ_CONCURRENCY = 8;
/** Hash for snapshot freshness digests; collisions must not be producible by ordinary edits. */
export const SNAPSHOT_DIGEST_ALGORITHM = "sha256";

/**
 * Fill in the model id and accounting fields a persisted or imported assistant turn left out,
 * so every later reader can rely on them. Returns whether anything was missing.
 */
export function normalizeAssistantMessage(message: Extract<AgentMessage, { role: "assistant" }>): boolean {
	const missingModel = message.model === undefined;
	// The id the foreign-session importers record for a turn whose model is not known.
	if (missingModel) message.model = "unknown";
	return normalizeAssistantUsage(message) || missingModel;
}

/** Complete provider usage is left untouched; missing prices never discard reported tokens. */
function normalizeAssistantUsage(message: Extract<AgentMessage, { role: "assistant" }>): boolean {
	const usage = message.usage;
	if (
		usage &&
		usage.input !== undefined &&
		usage.output !== undefined &&
		usage.cacheRead !== undefined &&
		usage.cacheWrite !== undefined &&
		usage.totalTokens !== undefined &&
		usage.cost?.input !== undefined &&
		usage.cost.output !== undefined &&
		usage.cost.cacheRead !== undefined &&
		usage.cost.cacheWrite !== undefined &&
		usage.cost.total !== undefined
	) {
		return false;
	}
	const input = usage?.input ?? 0;
	const output = usage?.output ?? 0;
	const cacheRead = usage?.cacheRead ?? 0;
	const cacheWrite = usage?.cacheWrite ?? 0;
	const cost = usage?.cost;
	message.usage = {
		...usage,
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens:
			usage?.totalTokens ??
			input +
				output +
				cacheRead +
				cacheWrite +
				(usage?.orchestration?.input ?? 0) +
				(usage?.orchestration?.cacheRead ?? 0) +
				(usage?.orchestration?.output ?? 0),
		cost: {
			...cost,
			input: cost?.input ?? 0,
			output: cost?.output ?? 0,
			cacheRead: cost?.cacheRead ?? 0,
			cacheWrite: cost?.cacheWrite ?? 0,
			total:
				cost?.total ?? (cost?.input ?? 0) + (cost?.output ?? 0) + (cost?.cacheRead ?? 0) + (cost?.cacheWrite ?? 0),
		},
	};
	return true;
}

export interface VisitEntriesFromFileStreamOptions {
	/** Stop after the visitor returns `false`. */
	shouldContinue?: () => boolean;
	/** Stop after this many valid or malformed JSONL records have been consumed. */
	maxRecords?: number;
	/** Read at most this many bytes from the file's current prefix. */
	maxBytes?: number;
	/** Yield to the macrotask queue after this many bytes have been consumed. */
	yieldEveryBytes?: number;
	/** Yield to the macrotask queue after this many entries have been visited. */
	yieldEveryEntries?: number;
	/** Called once for every malformed JSONL record skipped by the stream. */
	onMalformedRecord?: () => void;
	/** Rethrow missing source instead of visiting nothing (fork backstop). */
	throwIfMissing?: boolean;
	/**
	 * Called synchronously with the display bytes consumed, including a storage's title slot, which the source may
	 * reuse after the call, for a digest that matches {@link sessionContentDigest}. Count size through
	 * {@link onStoredChunk}.
	 */
	onChunk?: (chunk: Uint8Array) => void;
	/** Called with the stored bytes consumed, before any display title overlay, for persisted-size accounting. */
	onStoredChunk?: (chunk: Uint8Array) => void;
	/**
	 * Storage holding the transcript. A storage with `readChunks` (file and
	 * key-indexed ones such as `session.storage: sql`) streams it; any other is
	 * read whole and fed through the same parser. Defaults to the configured
	 * storage, which is what a resumed session's own transcripts live in.
	 */
	storage?: SessionStorage;
	/**
	 * The transcript's bytes, read instead of `filePath`: a bounded prefix, a decompressed archive, or a storage's
	 * chunked read, such as a stored read ({@link SessionStorage.readChunks} with the `"stored"` view) whose start
	 * record gives the title.
	 */
	chunks?: AsyncIterable<SessionStorageChunk>;
}

/** Controls how a missing session file is handled. */
export interface LoadSessionOptions {
	/** @internal Only a first open may pause before adoption; a live manager can append or close meanwhile. */
	paced?: boolean;
	/** Propagate ENOENT instead of treating the path as a new empty session. */
	throwIfMissing?: boolean;
	/**
	 * Record {@link SessionLoadResult.sourceDigest} for a later {@link sessionContentDigest} comparison, and
	 * {@link SessionLoadResult.sourceFingerprint} for a later {@link sessionSnapshotFingerprint} one.
	 */
	digest?: boolean;
	/** Verify this many raw post-header bytes from the snapshot actually loaded. */
	contentSnapshotBytes?: number;
	/**
	 * Read the transcript's bytes afresh by its key, with reads that bring the storage's view of the path up to date
	 * from the same read (`readTextRefreshing`, `readChunksRefreshing`): only for a storage that
	 * {@link readsRefreshing}.
	 */
	refresh?: boolean;
}

/**
 * Whether `storage` reads a path afresh with its bytes, bringing its view of the path up to date from the same read
 * ({@link LoadSessionOptions.refresh}): a key-indexed store whose reads give the size and time with the bytes.
 */
export function readsRefreshing(storage: SessionStorage): boolean {
	return storage.readTextRefreshing !== undefined && storage.readChunksRefreshing !== undefined;
}

/** Parsed session entries plus corruption metadata needed by writable loaders. */
export interface SessionLoadResult {
	entries: FileEntry[];
	titleSlot: SessionTitleUpdate | undefined;
	malformedRecords: number;
	/** Byte length of the snapshot actually parsed, or `null` when the path did not exist. */
	sourceSize?: number | null;
	/** {@link sessionContentDigest} of the parsed snapshot, when the load was asked for one. */
	sourceDigest?: string;
	contentSnapshot?: SessionContentSnapshot;
	/**
	 * {@link sessionSnapshotFingerprint} of the parsed snapshot, when the load was asked for a digest: what
	 * a fail-closed open compares to tell whether this parse still describes the stored session.
	 */
	sourceFingerprint?: string;
	/** Whether non-empty session data was found without a valid leading session header. */
	invalidHeader: boolean;
}

function splitTitleSlot(content: string): { body: string; slot: SessionTitleUpdate | undefined } {
	const slot = titleUpdateFromSlot(parseTitleSlotFromContent(content));
	if (!slot) return { body: content, slot: undefined };
	const newlineIndex = content.indexOf("\n");
	return { body: content.slice(newlineIndex + 1), slot };
}

export function isValidSessionHeader(entry: FileEntry | undefined): entry is SessionHeader {
	return entry?.type === "session" && typeof entry.id === "string";
}

function applyTitleSlot(entry: FileEntry | undefined, slot: SessionTitleUpdate | undefined): void {
	if (!slot || !isValidSessionHeader(entry)) return;
	if (slot.title && slot.title.length > 0) {
		entry.title = slot.title;
	} else {
		delete entry.title;
	}
	if (slot.source) {
		entry.titleSource = slot.source;
	} else {
		delete entry.titleSource;
	}
}

<<<<<<< HEAD
function sessionContentReader(content: string) {
	const { body, slot } = splitTitleSlot(content);
||||||| 571236a1085b
/** Parse session JSONL while stripping and folding the optional fixed title slot. */
export function parseSessionContent(content: string): SessionLoadResult {
	const { body, slot } = splitTitleSlot(content);
=======
/**
 * Keep the stored size ({@link keepStoredSize}) of each compaction among `values` that holds an older build's resume
 * record, before the record comes off. `values` are what `raw` parsed to up to `read`. Bun gives a parsed value no
 * position, so a line of the cap or more, unless it is the first, is parsed again by itself: its id says whose it is.
 * One that is no entry by itself, such as a line inside a pretty-printed entry, counts for each of them: to take a line
 * for too long costs one whole write, and to miss one leaves a collab guest stuck before it.
 */
function keepOldRecordSizes(values: readonly unknown[], raw: string | Uint8Array, read: number): void {
	const held = values.filter(
		(value): value is Record<string, unknown> => isRecord(value) && holdsOldResumeRecord(value),
	);
	if (held.length === 0) return;
	/** By the id of the line's entry, undefined for a line that is none. */
	const longLines = new Map<unknown, number>();
	for (let start = 0; start < read;) {
		const newline = typeof raw === "string" ? raw.indexOf("\n", start) : raw.indexOf(0x0a, start);
		const next = newline === -1 ? raw.length : newline + 1;
		const line = typeof raw === "string" ? raw.slice(start, next) : raw.subarray(start, next);
		const lineBytes = Buffer.byteLength(line) - (newline === -1 ? 0 : 1);
		if (lineBytes >= TRANSCRIPT_READ_CAP) {
			const own = start === 0 ? values[0] : Bun.JSONL.parseChunk(line).values[0];
			longLines.set(isRecord(own) ? own.id : undefined, lineBytes);
		}
		start = next;
	}
	for (const entry of held) keepStoredSize(entry, longLines.get(entry.id) ?? longLines.get(undefined) ?? 0);
}

/**
 * Parse session JSONL while stripping and folding the optional fixed title slot. `title` is the title a storage
 * keeps beside `content`, its stored bytes, and lays over their head for display
 * ({@link readStoredText}): the session's title in place of the stored slot's, as a read of the
 * display bytes takes it from their slot. The entries, the header first, are the stored ones.
 */
export function parseSessionContent(content: string, title?: SessionTitleUpdate): SessionLoadResult {
	return runToCompletion(parseSessionContentSteps(content, title));
}

function* parseSessionContentSteps(
	content: string,
	title?: SessionTitleUpdate,
	maxChars?: number,
): Generator<void, SessionLoadResult> {
	const { body, slot: storedSlot } = splitTitleSlot(content);
	const slot = title ? slottedTitle(title) : storedSlot;
>>>>>>> 0937feb22ad2
	let malformedRecords = 0;
<<<<<<< HEAD
	return {
		body,
		onMalformedRecord: () => {
			malformedRecords++;
||||||| 571236a1085b
	const entries = parseJsonlLenient<RawFileEntry>(body, {
		onMalformedRecord: () => {
			malformedRecords++;
=======
	const entries = (yield* parseJsonlLenientSteps<RawFileEntry>(
		body,
		{
			onMalformedRecord: () => {
				malformedRecords++;
			},
>>>>>>> 0937feb22ad2
		},
<<<<<<< HEAD
		result(entries: FileEntry[]): SessionLoadResult {
			applyTitleSlot(entries[0], slot);
			return {
				entries,
				titleSlot: slot,
				malformedRecords,
				sourceSize: Buffer.byteLength(content, "utf8"),
				invalidHeader: entries.length > 0 ? !isValidSessionHeader(entries[0]) : malformedRecords > 0,
			};
		},
||||||| 571236a1085b
	}) as FileEntry[];
	applyTitleSlot(entries[0], slot);
	return {
		entries,
		titleSlot: slot,
		malformedRecords,
		sourceSize: Buffer.byteLength(content, "utf8"),
		invalidHeader: entries.length > 0 ? !isValidSessionHeader(entries[0]) : malformedRecords > 0,
=======
		maxChars,
	)) as FileEntry[];
	const sourceSize = Buffer.byteLength(content, "utf8");
	if (sourceSize >= TRANSCRIPT_READ_CAP) keepOldRecordSizes(entries, body, body.length);
	for (const entry of entries) if (typeof entry === "object" && entry !== null) dropOldResumeRecord(entry);
	applyTitleSlot(entries[0], slot);
	return {
		entries,
		titleSlot: slot,
		malformedRecords,
		sourceSize,
		invalidHeader: entries.length > 0 ? !isValidSessionHeader(entries[0]) : malformedRecords > 0,
>>>>>>> 0937feb22ad2
	};
}

<<<<<<< HEAD
/** Parse session JSONL while stripping and folding the optional fixed title slot. */
export function parseSessionContent(content: string): SessionLoadResult {
	const reader = sessionContentReader(content);
	return reader.result(parseJsonlLenient<FileEntry>(reader.body, reader));
}

/** Read the session id from the header without parsing the rest of the transcript. */
export async function readSessionHeaderId(filePath: string): Promise<string | undefined> {
||||||| 571236a1085b
/** Read the session id from the header without parsing the rest of the transcript. */
export async function readSessionHeaderId(filePath: string): Promise<string | undefined> {
=======
/** Upper bound on the bytes read to find a header: real headers (and the title slot before them) are far smaller. */
const SESSION_HEADER_READ_LIMIT = 1024 * 1024;
/**
 * The prefix {@link probeSessionFile} reads of a streamed transcript for its header: the 256-byte title slot and
 * an ordinary header fit, where a first page of the storage's chunks is a megabyte or more.
 */
const SESSION_HEADER_PROBE_BYTES = 4096;

/** {@link firstLoadedRecord} result when the window ends inside the first record. */
const HEADER_INCOMPLETE = Symbol("header-incomplete");

/**
 * Read the session id from a bounded header prefix in the storage holding it: a key-indexed backend reads that
 * prefix as stored ({@link readStoredSlices}), so the id is that of the header a load adopts
 * ({@link loadSessionFile}), not of one a title laid over the head shows.
 */
export async function readSessionHeaderId(
	filePath: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<string | undefined> {
>>>>>>> 0937feb22ad2
	try {
		if (storage instanceof FileSessionStorage) return (await readSessionHeaderPrefix(filePath))?.header.id;
		const [prefix] = await readStoredSlices(storage, filePath, SESSION_HEADER_READ_LIMIT, 0);
		return sessionIdFromContent(prefix);
	} catch (err) {
		if (isEnoent(err) || isEnotdir(err) || isEisdir(err)) return undefined;
		throw err;
	}
}

/** File storage's own chunk reader, taken at load, so an interception of it, on the prototype too, is recognised. */
const fileStorageReadChunks = FileSessionStorage.prototype.readChunks;

/**
 * The header and title slot of a transcript of `size` bytes that its load streams ({@link shouldStreamEntries}), from
 * its first {@link SESSION_HEADER_PROBE_BYTES} as that load adopts them ({@link readAdoptionSlices}), with the title
 * the storage keeps beside them, judged by the parse the load runs. Undefined, for the load to read the header
 * itself, when the lines those bytes end hold no whole valid header, or a malformed record before it.
 */
async function readStreamedHead(
	filePath: string,
<<<<<<< HEAD
	visit: (entry: FileEntry) => void | boolean,
	options: VisitEntriesFromFileStreamOptions = {},
): Promise<SessionTitleUpdate | undefined> {
	let titleSlot: SessionTitleUpdate | undefined;
	let sawFirstLine = false;
	let sawFirstEntry = false;
	let bytesSinceYield = 0;
	let parseWorkSinceYield = 0;
	let entriesSinceYield = 0;
	let recordsSeen = 0;
	const maxRecords = Math.max(0, options.maxRecords ?? Number.POSITIVE_INFINITY);
	let stopped = false;
	let visitorThrew = false;
	const yieldEveryBytes = Math.max(0, options.yieldEveryBytes ?? STREAM_YIELD_BYTES);
	const yieldEveryEntries = Math.max(0, options.yieldEveryEntries ?? STREAM_YIELD_ENTRIES);
	const maxBytes = Math.max(0, options.maxBytes ?? Number.POSITIVE_INFINITY);
	// Bytes, not text: a multibyte UTF-8 sequence straddling a chunk boundary
	// stays intact, and Bun.JSONL.parseChunk takes typed arrays directly. Only
	// the unconsumed remainder is held (≤ one record + a chunk), so the ≥8MiB
	// memory guard holds — the file is never fully loaded.
	const sink = new ConcatSink();
	const decoder = new TextDecoder();
||||||| 571236a1085b
	visit: (entry: FileEntry) => void | boolean,
	options: VisitEntriesFromFileStreamOptions = {},
): Promise<SessionTitleUpdate | undefined> {
	let titleSlot: SessionTitleUpdate | undefined;
	let sawFirstLine = false;
	let sawFirstEntry = false;
	let bytesSinceYield = 0;
	let entriesSinceYield = 0;
	let recordsSeen = 0;
	const maxRecords = Math.max(0, options.maxRecords ?? Number.POSITIVE_INFINITY);
	let stopped = false;
	let visitorThrew = false;
	const yieldEveryBytes = Math.max(0, options.yieldEveryBytes ?? STREAM_YIELD_BYTES);
	const yieldEveryEntries = Math.max(0, options.yieldEveryEntries ?? STREAM_YIELD_ENTRIES);
	const maxBytes = Math.max(0, options.maxBytes ?? Number.POSITIVE_INFINITY);
	// Bytes, not text: a multibyte UTF-8 sequence straddling a chunk boundary
	// stays intact, and Bun.JSONL.parseChunk takes typed arrays directly. Only
	// the unconsumed remainder is held (≤ one record + a chunk), so the ≥8MiB
	// memory guard holds — the file is never fully loaded.
	const sink = new ConcatSink();
	const decoder = new TextDecoder();
=======
	storage: SessionStorage,
	size: number,
): Promise<SessionHeaderAdoption | undefined> {
	const [prefix, , title] = await readAdoptionSlices(storage, filePath, SESSION_HEADER_PROBE_BYTES, 0, size);
	// The transcript goes on past these bytes, so only the lines they end are whole.
	const lines = prefix.slice(0, prefix.lastIndexOf("\n") + 1);
	const first: { entry?: FileEntry; skipped: number } = { skipped: 0 };
	const titleSlot = visitEntriesFromChunksSync(
		[new TextEncoder().encode(lines)],
		entry => {
			first.entry = entry;
			return false;
		},
		{
			title,
			onMalformedRecord: () => {
				first.skipped++;
			},
		},
	);
	return isValidSessionHeader(first.entry) && first.skipped === 0 ? { header: first.entry, titleSlot } : undefined;
}
>>>>>>> 0937feb22ad2

<<<<<<< HEAD
	const yieldToMacrotask = (nextParse = 0): Promise<void> | undefined => {
		const bytesReady = yieldEveryBytes === 0 || bytesSinceYield < yieldEveryBytes;
		const entriesReady = yieldEveryEntries === 0 || entriesSinceYield < yieldEveryEntries;
		const parseReady = parseWorkSinceYield === 0 || parseWorkSinceYield + nextParse <= JSONL_PARSE_WINDOW;
		if (bytesReady && entriesReady && parseReady) return;
		bytesSinceYield = 0;
		entriesSinceYield = 0;
		parseWorkSinceYield = 0;
		return setImmediate();
	};
||||||| 571236a1085b
	const yieldToMacrotask = async (): Promise<void> => {
		if (yieldEveryBytes === 0 && yieldEveryEntries === 0) return;
		const bytesReady = yieldEveryBytes === 0 || bytesSinceYield < yieldEveryBytes;
		const entriesReady = yieldEveryEntries === 0 || entriesSinceYield < yieldEveryEntries;
		if (bytesReady && entriesReady) {
			return;
		}
		bytesSinceYield = 0;
		entriesSinceYield = 0;
		await setImmediate();
	};
=======
/**
 * Slices for the load's header adoption, not strict physical-header validation. Non-file storage keeps its stored
 * view and separate title. File storage goes through the original three-argument display read: if a BOM remains,
 * restoring the one its decoder removed gives the physical head. Otherwise zero and one original BOM are
 * adoption-equivalent for an ordinary first record. A streamed blank first line uses physical bytes instead,
 * because the display prefix cannot distinguish a BOM before that line from no BOM.
 */
export async function readAdoptionSlices(
	storage: SessionStorage,
	filePath: string,
	prefixBytes: number,
	suffixBytes: number,
	size: number,
): Promise<[head: string, tail: string, title: SessionStorageReadTitle]> {
	if (!(storage instanceof FileSessionStorage)) return readStoredSlices(storage, filePath, prefixBytes, suffixBytes);
	const [head, tail] = await storage.readTextSlices(filePath, prefixBytes, suffixBytes);
	if (head.startsWith("\uFEFF")) return [`\uFEFF${head}`, tail, undefined];
	if (shouldStreamEntries(storage, filePath, size)) {
		const newline = head.indexOf("\n");
		if (newline !== -1 && !head.slice(0, newline).trim()) {
			return readStoredSlices(storage, filePath, prefixBytes, suffixBytes);
		}
	}
	return [head, tail, undefined];
}
>>>>>>> 0937feb22ad2

/** The header and title slot adopted by the same load parse. */
export interface SessionHeaderAdoption {
	header: SessionHeader | undefined;
	titleSlot: SessionTitleUpdate | undefined;
}

/**
 * The header and title slot a load of `filePath` adopts ({@link loadSessionFile}, {@link probeSessionFile}), judged from the first
 * `headBytes` bytes supplied as `head`. Listings use {@link readAdoptionSlices}: on file storage its head is
 * adoption-equivalent, not necessarily the physical stored text. A physical head from {@link readStoredSlices},
 * with no title laid over it and a leading byte-order mark kept, is also accepted.
 * The load uses the stream parse for a transcript of `size` bytes that {@link shouldStreamEntries} streams,
 * otherwise the whole-text parse ({@link parseSessionContent}). A load adopts its first parsed record when that
 * is a session header; otherwise `header` is `undefined`. The whole-text file parse removes one leading BOM,
 * which an adoption-equivalent head may already omit.
 * A head is the transcript's end only when the transcript is no longer than it. A first record that runs past
 * `head` in a longer transcript is read again through {@link readAdoptionSlices}, up to
 * {@link SESSION_HEADER_READ_LIMIT} bytes. If that window is also incomplete, the probe `SessionManager.open`
 * runs ({@link probeSessionFile}) reads the whole transcript for a whole-text load, or streams to its first record.
 */
export async function sessionHeaderAdoption(
	filePath: string,
	storage: SessionStorage,
	size: number,
	head: string,
	headBytes: number,
): Promise<SessionHeaderAdoption> {
	const streamed = shouldStreamEntries(storage, filePath, size);
	let first = firstLoadedRecord(head, streamed, storage, size <= headBytes);
	if (first.entry === HEADER_INCOMPLETE && size > headBytes) {
		const [window] = await readAdoptionSlices(storage, filePath, SESSION_HEADER_READ_LIMIT, 0, size);
		first = firstLoadedRecord(window, streamed, storage, size <= SESSION_HEADER_READ_LIMIT);
		if (first.entry === HEADER_INCOMPLETE && size > SESSION_HEADER_READ_LIMIT) {
			const { header, titleSlot } = await probeSessionFile(filePath, storage);
			return { header, titleSlot };
		}
	}
	return {
		header: first.entry !== HEADER_INCOMPLETE && isValidSessionHeader(first.entry) ? first.entry : undefined,
		titleSlot: first.titleSlot,
	};
}

/**
 * The first record and title slot the load's parse reads from the adoption-equivalent or physical `head`
 * ({@link sessionHeaderAdoption}). The stream parse ({@link TranscriptRecordParser}, as
 * {@link visitEntriesFromChunksSync} runs it) peels a title line its decoder reads with a leading BOM dropped.
 * The whole-text parse matches `storage`'s whole read ({@link readStoredText}): on file storage it removes one
 * leading BOM if `head` still has it; an adoption-equivalent head may already omit it. This does not recover
 * physical bytes for strict lookup. `final` says `head` reaches the transcript's end. Only then does the stream
 * parse finish its trailing record: finishing one that continues past a prefix reads a cut multi-line header as
 * malformed and the lines after its cut as records of their own, such as a scalar the whole transcript would
 * never produce. {@link HEADER_INCOMPLETE} asks the caller to read more.
 */
function firstLoadedRecord(
	head: string,
	streamed: boolean,
	storage: SessionStorage,
	final: boolean,
): { entry: FileEntry | typeof HEADER_INCOMPLETE; titleSlot: SessionTitleUpdate | undefined } {
	if (!streamed) {
		const text = storage instanceof FileSessionStorage ? stripBom(head).text : head;
		const loaded = parseSessionContent(text);
		return { entry: loaded.entries[0] ?? HEADER_INCOMPLETE, titleSlot: loaded.titleSlot };
	}
	const parser = new TranscriptRecordParser(Number.POSITIVE_INFINITY, {});
	const bytes = new TextEncoder().encode(head);
	parser.append(bytes);
	if (bytes.includes(0x0a)) {
		parser.peelTitleSlot();
		for (const entry of parser.drain()) return { entry, titleSlot: parser.titleSlot };
	}
	if (final) {
		for (const entry of parser.finish()) return { entry, titleSlot: parser.titleSlot };
	}
	return { entry: HEADER_INCOMPLETE, titleSlot: parser.titleSlot };
}

/**
 * The transcript's display bytes, as chunks. A file is read through one reused
 * buffer, stopping at its opened size and byte budget. Other backends supply
 * their transcript through the storage API, as does a file storage whose
 * `readChunks` a subclass or spy intercepts (on the instance or on
 * `FileSessionStorage.prototype`), so that interception still sees every
 * chunked read: the storage's own chunks where it has `readChunks`, and
 * otherwise its whole text as one chunk. A missing transcript raises ENOENT.
 */
export async function* transcriptByteChunks(
	filePath: string,
	storage: SessionStorage,
	maxBytes = Number.POSITIVE_INFINITY,
): AsyncGenerator<Uint8Array> {
	if (!(storage instanceof FileSessionStorage) || storage.readChunks !== fileStorageReadChunks) {
		if (storage.readChunks) {
			let unread = maxBytes;
			if (unread <= 0) return;
			for await (const streamed of storage.readChunks(filePath)) {
				const chunk = streamed.byteLength > unread ? streamed.subarray(0, unread) : streamed;
				unread -= chunk.byteLength;
				yield chunk;
				if (unread <= 0) break;
			}
		} else {
			yield new TextEncoder().encode(await storage.readText(filePath)).subarray(0, maxBytes);
		}
		return;
	}
	const handle = await fs.open(filePath, "r");
	try {
		let unread = Math.min(maxBytes, (await handle.stat()).size);
		const buffer = Buffer.allocUnsafe(Math.min(STREAM_READ_BYTES, unread));
		let readSize = STREAM_FIRST_READ_BYTES;
		while (unread > 0) {
			const { bytesRead } = await handle.read(buffer, 0, Math.min(readSize, unread), null);
			if (bytesRead === 0) break;
			readSize = Math.min(readSize * 2, STREAM_READ_BYTES);
			unread -= bytesRead;
			yield buffer.subarray(0, bytesRead);
		}
	} finally {
		await handle.close();
	}
}

/**
 * The transcript's bytes for a load, from one read: as stored, after a start
 * record with the title the storage lays over their head for display
 * ({@link SessionStorage.readChunks} with the `"stored"` view, else
 * {@link readStoredText}); on a storage that lays no title, as
 * {@link transcriptByteChunks} gives them. So a load reads the header the id
 * rows read, and a title over the head is presentation, not a header.
 */
export async function* storedTranscriptChunks(
	filePath: string,
	storage: SessionStorage,
): AsyncGenerator<SessionStorageChunk> {
	if (storage.readChunks) {
		yield* storage.readChunks(filePath, 0, "stored");
		return;
	}
	const { text, title } = await readStoredText(storage, filePath);
	if (title !== undefined) yield { title };
	yield new TextEncoder().encode(text);
}

function hasPayload(bytes: Uint8Array, start: number, end: number): boolean {
	for (let index = start; index < end; index++) {
		const byte = bytes[index];
		if (byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x20) return true;
	}
	return false;
}

/**
 * The offset where each run of `input`'s lines starts, the first at 0, where lines that are all ASCII and lines that
 * hold a non-ASCII byte fall in runs of their own. `input` is halved at a line break until each part is ASCII or one
 * line, so a run costs native scans in proportion to the depth of its halving: no step per byte, nor a call per line
 * of an ASCII stretch. Undefined when a line is not valid UTF-8.
 */
function lineRunStarts(input: Uint8Array): number[] | undefined {
	const starts: number[] = [];
	let wide: boolean | undefined;
	const mark = (start: number, lineWide: boolean): void => {
		if (wide === lineWide) return;
		wide = lineWide;
		starts.push(start);
	};
	const split = (start: number, end: number): boolean => {
		const part = input.subarray(start, end);
		if (isAscii(part)) {
			mark(start, false);
			return true;
		}
		const middle = start + ((end - start) >>> 1);
		let cut = input.indexOf(0x0a, middle) + 1;
		if (cut === 0 || cut >= end) cut = input.lastIndexOf(0x0a, middle - 1) + 1;
		if (cut > start) return split(start, cut) && split(cut, end);
		if (!isUtf8(part)) return false;
		mark(start, true);
		return true;
	};
	return split(0, input.length) ? starts : undefined;
}

/**
 * `Bun.JSONL.parseChunk(input)`: the same values, `read`, `done` and error. When the content left after the input's
 * leading byte-order mark is non-ASCII, parseChunk decodes the input as UTF-16, so ASCII and non-ASCII line runs are
 * parsed separately. Each run is parsed at its offset in `input`, so only the input's leading byte-order mark is
 * stripped. An incomplete value is parsed again with the rest of `input`. An input that is not valid UTF-8 is parsed
 * whole, to keep the offsets of replacement decoding.
 */
export function parseTranscriptInput(input: Uint8Array): Bun.JSONL.ParseChunkResult {
	if (isAscii(input)) return Bun.JSONL.parseChunk(input);
	const starts = lineRunStarts(input);
	if (!starts || starts.length === 1) return Bun.JSONL.parseChunk(input);
	const values: unknown[] = [];
	let read = 0;
	for (let run = 0; run < starts.length; run++) {
		const start = starts[run];
		const end = run + 1 < starts.length ? starts[run + 1] : input.length;
		const parsed = Bun.JSONL.parseChunk(input, start, end);
		for (const value of parsed.values) values.push(value);
		// The whole input's `read` is where its last value ends; with none, past a byte-order mark at its start.
		if (run === 0 || parsed.values.length > 0) read = parsed.read;
		if (parsed.done) continue;
		if (parsed.error || end === input.length) return { values, read, done: false, error: parsed.error };
		const rest = Bun.JSONL.parseChunk(input, parsed.values.length > 0 ? parsed.read : start);
		for (const value of rest.values) values.push(value);
		return { values, read: rest.values.length > 0 ? rest.read : read, done: rest.done, error: rest.error };
	}
	return { values, read, done: true, error: null };
}

/**
 * The lenient JSONL parse of a transcript's bytes behind
 * {@link visitEntriesFromFileStream} and {@link visitEntriesFromChunksSync}.
 * Bytes, not text: a multibyte UTF-8 sequence straddling a chunk boundary
 * stays intact, and Bun.JSONL.parseChunk takes typed arrays directly. Only the
 * unconsumed remainder is held (≤ one record + a chunk), so the ≥8MiB memory
 * guard holds — the file is never fully loaded. A record whose line starts
 * with a byte-order mark is read, the mark dropped, where its line starts one
 * of the inputs {@link parseTranscriptInput} is given, and skipped as malformed
 * anywhere else.
 */
class TranscriptRecordParser {
	titleSlot: SessionTitleUpdate | undefined;
	/** Valid and malformed records consumed; the visitor counts the valid ones it accepts. */
	recordsSeen = 0;
	/** Set to stop the parse: the visitor declined an entry, or the record cap was reached. */
	stopped = false;
	readonly #maxRecords: number;
	readonly #onMalformedRecord: (() => void) | undefined;
	readonly #sink = new ConcatSink();
	readonly #decoder = new TextDecoder();
	#sawFirstLine = false;
	#sawFirstEntry = false;

	constructor(maxRecords: number, options: Pick<VisitEntriesFromFileStreamOptions, "onMalformedRecord">) {
		this.#maxRecords = maxRecords;
		this.#onMalformedRecord = options.onMalformedRecord;
	}

	append(chunk: Uint8Array): void {
		this.#sink.append(chunk);
	}

	/**
	 * Take `title`, the title a storage lays over the head of the stored
	 * bytes this parse reads, as the session's, in place of the stored slot's
	 * (which is still peeled), as a parse of the display bytes takes it from
	 * their slot. Call before the first chunk. Reuse `slot` when the display projection already made it.
	 */
	showTitle(title: SessionTitleUpdate, slot?: Uint8Array): void {
		this.titleSlot = slot
			? (titleUpdateFromSlot(parseTitleSlotFromContent(this.#decoder.decode(slot))) ?? title)
			: slottedTitle(title);
	}

	/**
	 * Peel the optional fixed-width title slot, a physical first line that is
	 * NOT JSON, before the parser would (correctly) reject it. Call once a held
	 * chunk ends a line: the first line ends at a '\n' byte, so it is a complete
	 * UTF-8 sequence and safe to decode. A non-slot first line is a real entry
	 * and is left for the parser; a blank first line is left for the parser to skip.
	 */
	peelTitleSlot(): void {
		if (this.#sawFirstLine) return;
		const buffered = this.#sink.flush()!;
		const newline = buffered.indexOf(0x0a);
		if (newline === -1) return;
		this.#sawFirstLine = true;
		const firstLine = this.#decoder.decode(buffered.subarray(0, newline)).trim();
		if (!firstLine) return;
		const slot = parseTitleSlotLine(firstLine);
		if (!slot) return;
		this.titleSlot ??= titleUpdateFromSlot(slot);
		this.#sink.consume(newline + 1);
	}

	/**
	 * Yield each entry the held newline-terminated bytes complete, the parse
	 * waiting at each until the visitor took it (or set {@link stopped}).
	 * parseChunk can leave a value unfinished even after a newline; the
	 * remainder stays held for the next chunk, unless `endOfInput`, when it is
	 * a truncated record.
	 */
	*drain(endOfInput = false): Generator<FileEntry> {
		const view = this.#sink.flush();
		if (!view) return;
		// Only newline-terminated bytes may reach the parser: a trailing fragment
		// in the same call turns an end-of-input `done` into a syntax error at the
		// preceding newline, which would then be miscounted as a malformed record.
		const lastNewline = view.lastIndexOf(0x0a);
		if (lastNewline === -1) return;
		let buffer: Uint8Array = view.subarray(0, lastNewline + 1);
		let consumed = 0;
		const advance = (count: number): void => {
			consumed += count;
			buffer = buffer.subarray(count);
		};
<<<<<<< HEAD
		// Bound the native parse itself, not just the subsequent visitor calls.
		let window = JSONL_PARSE_WINDOW;
		while (buffer.length > 0 && !stopped) {
			if (recordsSeen >= maxRecords) {
				stopped = true;
				break;
			}
			const end = jsonlWindowEnd(buffer, 0, window);
			const partial = end < buffer.length;
			const input = partial ? buffer.subarray(0, end) : buffer;
			const pause = yieldToMacrotask(input.length);
			if (pause) await pause;
			parseWorkSinceYield += input.length;
			const { values, error, read, done } = Bun.JSONL.parseChunk(input);
			for (const value of values) {
				if (recordsSeen >= maxRecords) {
					stopped = true;
||||||| 571236a1085b
		// parseChunk costs time proportional to its whole input even when it stops at
		// the first bad line, so recovering line by line over the full buffer is
		// quadratic. After a malformed record, parse a newline-cut window that grows
		// while the input keeps parsing and resets on the next error.
		let window = Number.POSITIVE_INFINITY;
		while (buffer.length > 0 && !stopped) {
			if (recordsSeen >= maxRecords) {
				stopped = true;
				break;
			}
			let input = buffer;
			if (window < buffer.length) {
				const cut = buffer.indexOf(0x0a, window - 1);
				if (cut !== -1) input = buffer.subarray(0, cut + 1);
			}
			const partial = input.length < buffer.length;
			const { values, error, read, done } = Bun.JSONL.parseChunk(input);
			for (const value of values) {
				if (recordsSeen >= maxRecords) {
					stopped = true;
=======
		// parseChunk costs time proportional to its whole input even when it stops at
		// the first bad line, so recovering line by line over the full buffer is
		// quadratic. After a malformed record, parse a newline-cut window that grows
		// while the input keeps parsing and resets on the next error.
		let window = Number.POSITIVE_INFINITY;
		try {
			while (buffer.length > 0 && !this.stopped) {
				if (this.recordsSeen >= this.#maxRecords) {
					this.stopped = true;
>>>>>>> 0937feb22ad2
					break;
				}
				let input = buffer;
				if (window < buffer.length) {
					const cut = buffer.indexOf(0x0a, window - 1);
					if (cut !== -1) input = buffer.subarray(0, cut + 1);
				}
				const partial = input.length < buffer.length;
				const { values, error, read, done } = parseTranscriptInput(input);
				if (input.length >= TRANSCRIPT_READ_CAP) keepOldRecordSizes(values, input, read);
				for (const value of values) {
					if (this.recordsSeen >= this.#maxRecords) {
						this.stopped = true;
						break;
					}
					const entry = value as FileEntry;
					if (typeof entry === "object" && entry !== null) dropOldResumeRecord(entry);
					if (!this.#sawFirstEntry) {
						this.#sawFirstEntry = true;
						applyTitleSlot(entry, this.titleSlot);
					}
					yield entry;
					if (this.stopped) break;
				}
				if (this.stopped) break;
				if (error) {
					// Malformed record: skip past the next newline and continue.
					const nextNewline = buffer.indexOf(0x0a, read);
					if (nextNewline === -1) break; // rest of the bad line not yet received
					if (hasPayload(buffer, read, nextNewline)) this.#onMalformedRecord?.();
					this.recordsSeen++;
					advance(nextNewline + 1);
					window = RECOVERY_PARSE_WINDOW;
					if (this.recordsSeen >= this.#maxRecords) {
						this.stopped = true;
						break;
					}
<<<<<<< HEAD
				} catch (err) {
					visitorThrew = true;
					throw err;
				}
				const pause = yieldToMacrotask();
				if (pause) await pause;
			}
			if (stopped) break;
			if (error) {
				// Malformed record: skip past the next newline and continue.
				const nextNewline = buffer.indexOf(0x0a, read);
				if (nextNewline === -1) break; // rest of the bad line not yet received
				if (hasPayload(buffer, read, nextNewline)) options.onMalformedRecord?.();
				recordsSeen++;
				advance(nextNewline + 1);
				window = 1;
				if (recordsSeen >= maxRecords) {
					stopped = true;
					break;
				}
				continue;
			}
			if (read === 0) {
				if (done && partial) {
					// An entire window of whitespace is consumed without producing a value.
					advance(input.length);
					window = JSONL_PARSE_WINDOW;
					continue;
				}
				if (partial) {
					// The record runs past the window, not past the buffered input.
					window = Math.max(window, input.length) * 2;
||||||| 571236a1085b
				} catch (err) {
					visitorThrew = true;
					throw err;
				}
				await yieldToMacrotask();
			}
			if (stopped) break;
			if (error) {
				// Malformed record: skip past the next newline and continue.
				const nextNewline = buffer.indexOf(0x0a, read);
				if (nextNewline === -1) break; // rest of the bad line not yet received
				if (hasPayload(buffer, read, nextNewline)) options.onMalformedRecord?.();
				recordsSeen++;
				advance(nextNewline + 1);
				window = RECOVERY_PARSE_WINDOW;
				if (recordsSeen >= maxRecords) {
					stopped = true;
					break;
				}
				continue;
			}
			if (read === 0) {
				if (partial) {
					// The record runs past the window, not past the buffered input.
					window *= 2;
=======
>>>>>>> 0937feb22ad2
					continue;
				}
				if (read === 0) {
					if (partial) {
						// The record runs past the window, not past the buffered input.
						window *= 2;
						continue;
					}
					// Incomplete value awaiting more bytes. Once the input has ended nothing more
					// is coming, so it is a truncated record (parseJsonlLenient counts it too).
					if (endOfInput) {
						if (hasPayload(buffer, 0, buffer.length)) this.#onMalformedRecord?.();
						this.recordsSeen++;
						advance(buffer.length);
					}
					break;
				}
				advance(read);
				if (done) {
					// The parser reached the end of its input; whatever trails the last value is whitespace.
					advance(input.length - read);
					if (!partial) break;
				}
				if (partial) window *= 2;
			}
<<<<<<< HEAD
			advance(read);
			if (done) {
				// The parser reached the end of its input; whatever trails the last value is whitespace.
				advance(input.length - read);
				if (!partial) break;
			}
			if (partial) window = Math.min(JSONL_PARSE_WINDOW, Math.max(window, input.length) * 2);
||||||| 571236a1085b
			advance(read);
			if (done) {
				// The parser reached the end of its input; whatever trails the last value is whitespace.
				advance(input.length - read);
				if (!partial) break;
			}
			if (partial) window *= 2;
=======
		} finally {
			this.#sink.consume(consumed);
		}
	}

	/**
	 * A trailing record without a final newline: terminate it so the parser
	 * can complete it (readline yielded it; parseChunk needs the delimiter).
	 */
	*finish(): Generator<FileEntry> {
		if (this.stopped || this.#sink.isEmpty) return;
		this.#sink.append(LF);
		yield* this.drain(true);
	}
}

/**
 * Parse session JSONL and visit each entry without retaining prior entries.
 * Entries are visited as written: a `tool_result_prune` or `entry_patch`
 * record is visited as an entry, and the fields it sets on an earlier entry
 * are not set on it. Without `options.chunks` the entries are the stored
 * ones, read with the title the storage lays over their head
 * ({@link storedTranscriptChunks}); `options.onChunk` still gets the bytes
 * {@link transcriptByteChunks} gives, those `sessionContentDigest` reads.
 */
export async function visitEntriesFromFileStream(
	filePath: string,
	visit: (entry: FileEntry) => void | boolean,
	options: VisitEntriesFromFileStreamOptions = {},
): Promise<SessionTitleUpdate | undefined> {
	let bytesSinceYield = 0;
	let entriesSinceYield = 0;
	const maxRecords = Math.max(0, options.maxRecords ?? Number.POSITIVE_INFINITY);
	let visitorThrew = false;
	const yieldEveryBytes = Math.max(0, options.yieldEveryBytes ?? STREAM_YIELD_BYTES);
	const yieldEveryEntries = Math.max(0, options.yieldEveryEntries ?? STREAM_YIELD_ENTRIES);
	const maxBytes = Math.max(0, options.maxBytes ?? Number.POSITIVE_INFINITY);
	const parser = new TranscriptRecordParser(maxRecords, options);

	const yieldToMacrotask = async (): Promise<void> => {
		if (yieldEveryBytes === 0 && yieldEveryEntries === 0) return;
		const bytesReady = yieldEveryBytes === 0 || bytesSinceYield < yieldEveryBytes;
		const entriesReady = yieldEveryEntries === 0 || entriesSinceYield < yieldEveryEntries;
		if (bytesReady && entriesReady) {
			return;
		}
		bytesSinceYield = 0;
		entriesSinceYield = 0;
		await setImmediate();
	};

	const visitParsed = async (entries: Iterable<FileEntry>): Promise<void> => {
		for (const entry of entries) {
			if (options.shouldContinue && !options.shouldContinue()) {
				parser.stopped = true;
				break;
			}
			try {
				if (visit(entry) === false) {
					parser.stopped = true;
					break;
				}
				parser.recordsSeen++;
				entriesSinceYield++;
				if (parser.recordsSeen >= maxRecords) {
					parser.stopped = true;
					break;
				}
			} catch (err) {
				visitorThrew = true;
				throw err;
			}
			await yieldToMacrotask();
>>>>>>> 0937feb22ad2
		}
	};

	try {
		const storage = options.storage ?? defaultSessionStorage();
		// File storage keeps its title in the transcript itself, so its stored bytes are its display bytes: an
		// unintercepted one reads them through one reused buffer, which the parse copies from.
		const chunks: AsyncIterable<SessionStorageChunk> =
			options.chunks ??
			(storage instanceof FileSessionStorage && storage.readChunks === fileStorageReadChunks
				? transcriptByteChunks(filePath, storage, maxBytes)
				: storedTranscriptChunks(filePath, storage));
		let unread = maxBytes;
		// The bytes `onChunk` gets: those a read without the stored view gives in place of each item.
		const shown = options.onChunk ? titledBytes(0) : undefined;
		for await (const item of chunks) {
			if (parser.stopped || unread <= 0) break;
			if (!(item instanceof Uint8Array)) {
				// The stored read's start record: the title the storage lays over the head is the session's.
				const slot = shown?.(item);
				if (item.title) parser.showTitle(item.title, slot);
				if (slot) options.onChunk?.(slot);
				continue;
			}
			const chunk = item.byteLength > unread ? item.subarray(0, unread) : item;
			unread -= chunk.byteLength;
			bytesSinceYield += chunk.byteLength;
			options.onStoredChunk?.(chunk);
			const bytes = shown?.(chunk);
			if (bytes) options.onChunk?.(bytes);
			// Parsing before the chunk closes a line re-scans the unfinished record
			// on every chunk, which is quadratic for large records.
			if (chunk.lastIndexOf(0x0a) === -1) {
				// Skipping the parse also skips the only enforcement of the record cap,
				// so re-check it here: a delimiter-free file would otherwise be read
				// and buffered in full despite an exhausted budget.
				if (parser.recordsSeen >= maxRecords) {
					parser.stopped = true;
					break;
				}
				parser.append(chunk);
				await yieldToMacrotask();
				if (unread === 0) break;
				continue;
			}
			parser.append(chunk);
			parser.peelTitleSlot();
			await visitParsed(parser.drain());
			// Stop before the loop pulls another chunk: a stopped visitor reads no further.
			if (parser.stopped) break;
			await yieldToMacrotask();
			if (unread === 0) break;
		}
		await visitParsed(parser.finish());
	} catch (err) {
		if (visitorThrew) throw err;
		if (options.throwIfMissing && (isEnoent(err) || isEnotdir(err))) {
			throw err;
		}
		if (isEnoent(err)) {
			return undefined;
		}
		throw err;
	}

	return parser.titleSlot;
}

/**
 * {@link visitEntriesFromFileStream} for a caller that cannot wait: visit the
 * entries of the transcript bytes `chunks` yields, holding one chunk and the
 * unfinished record at a time. Returns the title slot, if the first line is
 * one. With `options.title`, the title a storage keeps beside these stored
 * bytes, that title is the session's and makes the slot returned, as a stored
 * read's start record does for {@link visitEntriesFromFileStream}; `onChunk`
 * still gets each chunk as given.
 */
export function visitEntriesFromChunksSync(
	chunks: Iterable<Uint8Array>,
	visit: (entry: FileEntry) => void | boolean,
	options: Pick<VisitEntriesFromFileStreamOptions, "onMalformedRecord" | "onChunk" | "onStoredChunk"> & {
		title?: SessionTitleUpdate;
	} = {},
): SessionTitleUpdate | undefined {
	const parser = new TranscriptRecordParser(Number.POSITIVE_INFINITY, options);
	if (options.title) parser.showTitle(options.title);
	const visitParsed = (entries: Iterable<FileEntry>): void => {
		for (const entry of entries) {
			if (visit(entry) === false) {
				parser.stopped = true;
				return;
			}
			parser.recordsSeen++;
		}
	};
	for (const chunk of chunks) {
		options.onChunk?.(chunk);
		options.onStoredChunk?.(chunk);
		parser.append(chunk);
		// Parsing before the chunk closes a line re-scans the unfinished record.
		if (chunk.lastIndexOf(0x0a) === -1) continue;
		parser.peelTitleSlot();
		visitParsed(parser.drain());
		if (parser.stopped) break;
	}
	visitParsed(parser.finish());
	return parser.titleSlot;
}

/**
 * The ≥8MiB streaming load (works on any size), of `filePath` or of `options.chunks`.
 * ENOENT after bytes were read means a delete or replacement cut the read
 * short: it raises `SessionReadConflictError`, which {@link loadSessionFile}
 * answers by reading again from the start, never returning the prefix read.
 */
export async function loadEntriesFromFileStream(
	filePath: string,
	options?: Pick<LoadSessionOptions, "throwIfMissing" | "digest" | "contentSnapshotBytes"> &
		Pick<VisitEntriesFromFileStreamOptions, "storage" | "chunks">,
): Promise<SessionLoadResult> {
	const entries: FileEntry[] = [];
	let malformedRecords = 0;
	let bytesConsumed = 0;
	// The stored bytes' digest, and the display bytes' once the read's start record lays a title slot over their head
	// (`onChunk` gets that slot before any stored byte); without one the display bytes are the stored bytes, hashed
	// once (see {@link snapshotFingerprint}).
	const digests: { stored: Bun.CryptoHasher; display?: Bun.CryptoHasher } | undefined = options?.digest
		? { stored: new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM) }
		: undefined;
	let storedSeen = false;
	const fingerprint =
		options?.contentSnapshotBytes === undefined ? undefined : new SessionContentHasher(options.contentSnapshotBytes);
	let titleSlot: SessionTitleUpdate | undefined;
	try {
		titleSlot = await visitEntriesFromFileStream(
			filePath,
			entry => {
				entries.push(entry);
			},
			{
				onMalformedRecord: () => {
					malformedRecords++;
				},
				throwIfMissing: true,
				chunks: options?.chunks,
				// Exactly the bytes parsed, before title folding, migrations or blob resolution.
				onStoredChunk: chunk => {
					storedSeen = true;
					bytesConsumed += chunk.byteLength;
					digests?.stored.update(chunk);
					fingerprint?.update(chunk);
				},
				onChunk: digests
					? chunk => {
							if (!storedSeen) digests.display ??= new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM);
							digests.display?.update(chunk);
						}
					: undefined,
				storage: options?.storage,
			},
		);
	} catch (err) {
		if (bytesConsumed > 0 && isEnoent(err)) throw new SessionReadConflictError(filePath);
		if (options?.throwIfMissing || !isEnoent(err)) throw err;
	}
	let sourceDigest: string | undefined;
	let sourceFingerprint: string | undefined;
	if (digests) {
		const stored = digests.stored.digest("hex");
		sourceDigest = digests.display?.digest("hex") ?? stored;
		sourceFingerprint = snapshotFingerprint(stored, sourceDigest);
	}
	return {
		entries,
		titleSlot,
		malformedRecords,
		sourceSize: bytesConsumed,
		sourceDigest,
		sourceFingerprint,
		contentSnapshot: fingerprint?.finish().snapshot,
		invalidHeader: entries.length > 0 ? !isValidSessionHeader(entries[0]) : malformedRecords > 0,
	};
}
/** Exported for compaction.test.ts */
export function parseSessionEntries(content: string): FileEntry[] {
	return parseSessionContent(content).entries;
}
<<<<<<< HEAD
function shouldStreamEntries(storage: SessionStorage, size: number): boolean {
	return customSessionStorage(storage) === undefined && size >= STREAM_LOAD_THRESHOLD_BYTES;
||||||| 571236a1085b
function shouldStreamEntries(storage: SessionStorage, size: number): boolean {
	return storage instanceof FileSessionStorage && size >= STREAM_LOAD_THRESHOLD_BYTES;
=======
/**
 * The streaming path reads raw bytes straight off the file, so an archived
 * (gzipped) transcript always takes the whole-text path, which inflates it.
 */
function shouldStreamEntries(storage: SessionStorage, filePath: string, size: number): boolean {
	return (
		(storage instanceof FileSessionStorage || storage.readChunks !== undefined) &&
		size >= STREAM_LOAD_THRESHOLD_BYTES &&
		!isArchivedSessionPath(filePath)
	);
}

/**
 * The size the storage's view holds for `filePath`, for a refreshing read ({@link LoadSessionOptions.refresh}),
 * which loads nothing first: `undefined` for a path the view holds as absent or has not loaded. It asks
 * {@link SessionStorage.isLoaded} before the synchronous stat, so a path the store has not loaded gets no
 * synchronous call, which the store would refuse with `SessionIndexScopeError`. Any other error is thrown.
 */
function refreshingViewSize(storage: SessionStorage, filePath: string): number | undefined {
	if (storage.isLoaded?.(filePath) === false) return undefined;
	try {
		return storage.statSync(filePath).size;
	} catch (caught) {
		// The view holds the path as absent: the refreshing read finds the stored file, or its absence, by key.
		if (isEnoent(caught)) return undefined;
		throw caught;
	}
}

/**
 * Digest of `filePath`'s current display bytes, hashed chunk by chunk as
 * {@link transcriptByteChunks} yields them, so a transcript the storage
 * streams is never held whole: a load's {@link SessionLoadResult.sourceDigest}
 * while those bytes are unchanged. On SQL and Redis storage they are the
 * stored bytes with the title the store keeps beside them laid over the first
 * 256, so a change to stored bytes the title slot covers leaves this digest as
 * it was; a fail-closed open compares {@link sessionSnapshotFingerprint},
 * which covers the stored bytes too. Throws ENOENT when the session is gone,
 * including a row an indexed backend no longer holds.
 *
 * A full rewrite or delete that races the read (`SessionReadConflictError`)
 * is hashed again from its start through {@link retryRacedRead}, never as one
 * whole-text read.
 */
export async function sessionContentDigest(filePath: string, storage: SessionStorage): Promise<string> {
	return retryRacedRead(() => hashTranscriptPass(filePath, storage));
}

/** One read of {@link sessionContentDigest}, from the transcript's start. */
async function hashTranscriptPass(filePath: string, storage: SessionStorage): Promise<string> {
	const hasher = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM);
	for await (const chunk of transcriptByteChunks(filePath, storage)) hasher.update(chunk);
	return hasher.digest("hex");
}

/**
 * The freshness fingerprint of one read of a session snapshot, from the
 * SHA-256 digests of its stored bytes and of its display bytes: the stored
 * bytes with the title the storage keeps beside them laid over their head
 * ({@link SessionLoadResult.sourceDigest}). A load parses the stored bytes and
 * takes its title from that title ({@link storedTranscriptChunks}), so the
 * two digests cover all a parse reads: a change to a header the title slot
 * hides from the display bytes changes the first, and a title update that
 * leaves the stored bytes as they are changes the second. A storage that
 * keeps no title beside its bytes reads the same bytes both ways.
 */
export function snapshotFingerprint(storedSha256: string, displaySha256: string): string {
	return `${storedSha256}:${displaySha256}`;
}

/**
 * The {@link snapshotFingerprint} of one stored read ({@link storedTranscriptChunks}), hashed item by item
 * without holding any: the stored bytes, and, once its start record lays a title over their head, the display
 * bytes ({@link titledBytes}); without one those are the stored bytes.
 */
export class SessionSnapshotHasher {
	readonly #stored = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM);
	/** The display bytes' hasher, made by a start record with a title. */
	#display: Bun.CryptoHasher | undefined;
	readonly #shown = titledBytes(0);
	#bytes = 0;

	/** The stored bytes hashed so far. */
	get bytes(): number {
		return this.#bytes;
	}

	/** Hash the read's next item. */
	update(item: SessionStorageChunk): void {
		const shown = this.#shown(item);
		if (!(item instanceof Uint8Array)) {
			if (shown) {
				const display = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM);
				display.update(shown);
				this.#display = display;
			}
			return;
		}
		this.#bytes += item.byteLength;
		this.#stored.update(item);
		if (shown) this.#display?.update(shown);
	}

	/** The fingerprint of the items hashed; call it once, after the read's last item. */
	digest(): string {
		const stored = this.#stored.digest("hex");
		return snapshotFingerprint(stored, this.#display?.digest("hex") ?? stored);
	}
}

/**
 * The {@link SessionLoadResult.sourceFingerprint} `filePath` has now, from
 * one read of its stored bytes and the title the storage keeps beside them,
 * in the parts {@link storedTranscriptChunks} yields, holding one part at a
 * time. Equal to a load's only while neither changed since, so a fail-closed
 * open that compares it trusts no size, mtime or inode, nor display bytes
 * that a title slot keeps as they were over a changed stored header. Throws
 * ENOENT when the session is gone, including a row an indexed backend no
 * longer holds.
 *
 * A transcript under the 8 MiB streaming threshold is fingerprinted at load
 * from the text its whole read decodes, which differs from the stored bytes
 * only when they start with a byte-order mark or hold invalid UTF-8. Such a
 * transcript reads as changed here and costs one extra parse, never a wrong
 * answer.
 *
 * A full rewrite or delete that races the read (`SessionReadConflictError`)
 * is read again from its start through {@link retryRacedRead}, never as one
 * whole-text read.
 */
export async function sessionSnapshotFingerprint(filePath: string, storage: SessionStorage): Promise<string> {
	return retryRacedRead(() => fingerprintTranscriptPass(filePath, storage));
}

/** One read of {@link sessionSnapshotFingerprint}, from the transcript's start. */
async function fingerprintTranscriptPass(filePath: string, storage: SessionStorage): Promise<string> {
	if (isArchivedSessionPath(filePath)) {
		// An archived (gzipped) transcript loads through `readText`, which inflates it; it keeps no title beside it.
		const hex = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM)
			.update(await storage.readText(filePath))
			.digest("hex");
		return snapshotFingerprint(hex, hex);
	}
	const hasher = new SessionSnapshotHasher();
	for await (const item of storedTranscriptChunks(filePath, storage)) hasher.update(item);
	return hasher.digest();
}

async function runPaced<T>(steps: Iterator<void, T>): Promise<T> {
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value;
		await setImmediate();
	}
}

/**
 * Parse a whole-text load once, retaining the digest and invalid-header policy of `loadSessionFile`: `text`, the
 * stored bytes, with `title`, the title the storage keeps beside them ({@link readStoredText}).
 */
async function loadSessionText(
	text: string,
	title: SessionStorageReadTitle,
	options?: LoadSessionOptions,
): Promise<{ loaded: SessionLoadResult; sourceSize: number }> {
	// Parse and count the stored bytes, with the title the storage keeps beside them. The digest is that of the
	// display bytes, as `sessionContentDigest` reads them (a title can project a short stored transcript to a whole
	// 256-byte slot); the fingerprint covers the stored bytes too, as `sessionSnapshotFingerprint` reads them.
	const loaded = options?.paced
		? await runPaced(parseSessionContentSteps(text, title, WHOLE_PARSE_CHARS))
		: parseSessionContent(text, title);
	if (options?.digest) {
		const stored = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM).update(text).digest("hex");
		const display = title
			? new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM).update(overlayTitleSlotContent(text, title)).digest("hex")
			: stored;
		loaded.sourceDigest = display;
		loaded.sourceFingerprint = snapshotFingerprint(stored, display);
	}
	return {
		loaded: loaded.invalidHeader ? { ...loaded, entries: [] } : loaded,
		sourceSize: loaded.sourceSize ?? 0,
	};
>>>>>>> 0937feb22ad2
}

async function loadWithKnownSize(
	filePath: string,
	storage: SessionStorage,
	size: number,
<<<<<<< HEAD
	options?: { throwIfMissing?: boolean },
): Promise<SessionLoadResult> {
	let loaded: SessionLoadResult;
	if (shouldStreamEntries(storage, size)) {
		loaded = await loadEntriesFromFileStream(filePath, { throwIfMissing: options?.throwIfMissing });
	} else {
		const reader = sessionContentReader(await storage.readText(filePath));
		loaded = reader.result(await parseJsonlLenientAsync<FileEntry>(reader.body, reader));
||||||| 571236a1085b
	options?: { throwIfMissing?: boolean },
): Promise<{ loaded: SessionLoadResult; sourceSize: number }> {
	if (shouldStreamEntries(storage, size)) {
		const loaded = await loadEntriesFromFileStream(filePath, { throwIfMissing: options?.throwIfMissing });
		const sourceSize = loaded.sourceSize ?? 0;
		return { loaded: loaded.invalidHeader ? { ...loaded, entries: [] } : loaded, sourceSize };
=======
	options?: LoadSessionOptions,
): Promise<{ loaded: SessionLoadResult; sourceSize: number }> {
	let read: SessionStorageFullRead | undefined;
	if (
		options?.refresh &&
		storage.readTextRefreshingCapped &&
		!shouldStreamEntries(storage, filePath, size) &&
		shouldStreamEntries(storage, filePath, Number.POSITIVE_INFINITY)
	) {
		read = await storage.readTextRefreshingCapped(filePath, STREAM_LOAD_THRESHOLD_BYTES, "stored");
		if (read === undefined) size = Number.POSITIVE_INFINITY;
	}
	if (
		shouldStreamEntries(storage, filePath, size) ||
		(options?.contentSnapshotBytes !== undefined && storage instanceof FileSessionStorage)
	) {
		// A full rewrite or delete raced the stream (another process, or this one's queued writes, which
		// reads do not wait for): stream it again from its start, never as one whole-text read. A path an
		// attempt finds missing throws ENOENT, so loadSessionFile applies the caller's missing-file policy.
		const loaded = await retryRacedRead(() =>
			loadEntriesFromFileStream(filePath, {
				...options,
				throwIfMissing: true,
				storage,
				chunks: options?.refresh ? storage.readChunksRefreshing?.(filePath, "stored") : undefined,
			}),
		);
		const sourceSize = loaded.sourceSize ?? 0;
		return { loaded: loaded.invalidHeader ? { ...loaded, entries: [] } : loaded, sourceSize };
>>>>>>> 0937feb22ad2
	}
<<<<<<< HEAD
	return loaded.invalidHeader ? { ...loaded, entries: [] } : loaded;
||||||| 571236a1085b
	const content = await storage.readText(filePath);
	const loaded = parseSessionContent(content);
	return {
		loaded: loaded.invalidHeader ? { ...loaded, entries: [] } : loaded,
		sourceSize: Buffer.byteLength(content, "utf8"),
	};
=======
	read ??=
		options?.refresh && storage.readTextRefreshing
			? await storage.readTextRefreshing(filePath, "stored")
			: await readStoredText(storage, filePath);
	return loadSessionText(read.text, read.title, options);
>>>>>>> 0937feb22ad2
}

/**
 * Windows reports ENOENT when a path component is a regular file, where POSIX
 * yields ENOTDIR. Inspecting the leaf itself and then climbing to the first
 * existing ancestor distinguishes that path error from a genuinely missing
 * file.
 */
export async function hasFileAsPathComponent(filePath: string): Promise<boolean> {
	let current = path.resolve(filePath);
	for (;;) {
		try {
			return !(await fs.stat(current)).isDirectory();
		} catch {
			// Missing component: climb to the first existing ancestor.
		}
		const parent = path.dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

/**
 * Load and validate a session while retaining malformed-record diagnostics.
 * The entries are the file's lines, raw: its `tool_result_prune` and
 * `entry_patch` records are among them, unapplied. A caller that shows or
 * derives from the entries migrates them, then calls `applyToolResultPrunes`
 * and `applyEntryPatches`, as `loadSessionMessagesReadOnly` does.
 */
export async function loadSessionFile(
	filePath: string,
	storage: SessionStorage = defaultSessionStorage(),
	options: LoadSessionOptions = {},
): Promise<SessionLoadResult> {
	try {
<<<<<<< HEAD
		const statSize = storage.statSync(filePath).size;
		return await loadWithKnownSize(filePath, storage, statSize, options);
||||||| 571236a1085b
		const statSize = storage.statSync(filePath).size;
		const { loaded, sourceSize } = await loadWithKnownSize(filePath, storage, statSize, options);
		return { ...loaded, sourceSize };
=======
		let statSize: number;
		if (options.refresh) {
			// The size chooses a read strategy, not whether a refreshing read reaches the backend.
			statSize = refreshingViewSize(storage, filePath) ?? Number.POSITIVE_INFINITY;
		} else {
			// A key-indexed store answers the synchronous stat only for a path it loaded.
			await storage.load?.({ paths: [filePath] });
			statSize = storage.statSync(filePath).size;
		}
		const { loaded, sourceSize } = await loadWithKnownSize(filePath, storage, statSize, options);
		return { ...loaded, sourceSize };
>>>>>>> 0937feb22ad2
	} catch (caught) {
<<<<<<< HEAD
		// Windows reports ENOENT where POSIX reports ENOTDIR for a path running
		// through a regular file; restore ENOTDIR so that path error is never
		// masked as a missing session.
		const err =
			isEnoent(caught) &&
			process.platform === "win32" &&
			customSessionStorage(storage) === undefined &&
			(await hasFileAsPathComponent(filePath))
				? enotdir(filePath)
				: caught;
||||||| 571236a1085b
		// Windows reports ENOENT where POSIX reports ENOTDIR for a path running
		// through a regular file; restore ENOTDIR so that path error is never
		// masked as a missing session.
		const err =
			isEnoent(caught) &&
			process.platform === "win32" &&
			storage instanceof FileSessionStorage &&
			(await hasFileAsPathComponent(filePath))
				? enotdir(filePath)
				: caught;
=======
		const err = await restorePathComponentError(caught, filePath, storage);
>>>>>>> 0937feb22ad2
		if (options?.throwIfMissing && (isEnoent(err) || isEnotdir(err))) {
			throw err;
		}
		if (isEnoent(err)) {
			return {
				entries: [],
				titleSlot: undefined,
				malformedRecords: 0,
				sourceSize: null,
				invalidHeader: false,
			};
		}
		throw err;
	}
}

/**
 * Windows reports ENOENT where POSIX reports ENOTDIR for a path running
 * through a regular file; restore ENOTDIR so that path error is never masked
 * as a missing session.
 */
async function restorePathComponentError(caught: unknown, filePath: string, storage: SessionStorage): Promise<unknown> {
	return isEnoent(caught) &&
		process.platform === "win32" &&
		storage instanceof FileSessionStorage &&
		(await hasFileAsPathComponent(filePath))
		? enotdir(filePath)
		: caught;
}

/** What {@link visitSessionFile} read besides the entries it visited. */
export interface SessionFileVisit {
	titleSlot: SessionTitleUpdate | undefined;
	malformedRecords: number;
	/** Bytes read, or `null` when the path did not exist. */
	sourceSize: number | null;
	/** Raw post-header prefix fingerprint of the bytes visited, when requested. */
	contentSnapshot?: SessionContentSnapshot;
	/** Non-empty session data without a valid leading session header: nothing was visited. */
	invalidHeader: boolean;
}

/**
 * The visit of a session whose path could not be read, following
 * {@link loadSessionFile}: none for a missing path, unless `throwIfMissing`
 * asks for its error; any other error is thrown.
 */
async function missingSessionVisit(
	caught: unknown,
	filePath: string,
	storage: SessionStorage,
	options: LoadSessionOptions,
): Promise<SessionFileVisit> {
	const err = await restorePathComponentError(caught, filePath, storage);
	if (options.throwIfMissing && (isEnoent(err) || isEnotdir(err))) throw err;
	if (isEnoent(err)) return { titleSlot: undefined, malformedRecords: 0, sourceSize: null, invalidHeader: false };
	throw err;
}

/** Visit the entries of a session read whole, as {@link visitSessionFile} visits a streamed one. */
export function visitLoadedSession(
	loaded: SessionLoadResult,
	visit: (entry: FileEntry) => void | boolean,
	paced?: false,
): SessionFileVisit;
export function visitLoadedSession(
	loaded: SessionLoadResult,
	visit: (entry: FileEntry) => void | boolean,
	paced: boolean | undefined,
): SessionFileVisit | Promise<SessionFileVisit>;
export function visitLoadedSession(
	loaded: SessionLoadResult,
	visit: (entry: FileEntry) => void | boolean,
	paced = false,
): SessionFileVisit | Promise<SessionFileVisit> {
	const steps = visitLoadedSessionSteps(loaded, visit);
	return paced ? runPaced(steps) : runToCompletion(steps);
}

function* visitLoadedSessionSteps(
	loaded: SessionLoadResult,
	visit: (entry: FileEntry) => void | boolean,
): Generator<void, SessionFileVisit> {
	let visited = 0;
	for (const entry of loaded.invalidHeader ? [] : loaded.entries) {
		if (visit(entry) === false) break;
		if (++visited % WHOLE_VISIT_ENTRIES === 0) yield;
	}
	return {
		titleSlot: loaded.titleSlot,
		malformedRecords: loaded.malformedRecords,
		sourceSize: loaded.sourceSize ?? null,
		contentSnapshot: loaded.contentSnapshot,
		invalidHeader: loaded.invalidHeader,
	};
}

/**
 * Visit a session's entries in file order, the header first, from any
 * storage. A transcript of 8 MiB or more streams from file storage or a
 * storage with `readChunks`, so it is never held whole; a smaller one is read
 * whole, as {@link loadSessionFile} reads it. An initially missing path visits
 * nothing (or throws with `throwIfMissing`). A file whose first record is not a
 * valid header visits nothing. `visit` returning `false` stops the visit.
 *
 * Disappearance after bytes were read raises `SessionReadConflictError`, even
 * without `throwIfMissing`. Callers that retry raced reads must use
 * {@link retryRacedRead}. Errors thrown by `visit` propagate unchanged.
 */
export async function visitSessionFile(
	filePath: string,
	storage: SessionStorage,
	visit: (entry: FileEntry) => void | boolean,
	options: LoadSessionOptions = {},
): Promise<SessionFileVisit> {
	let size: number;
	if (options.refresh) {
		// A refreshing stream reads even a path the view holds as absent or has not loaded.
		size = refreshingViewSize(storage, filePath) ?? Number.POSITIVE_INFINITY;
	} else {
		try {
			await storage.load?.({ paths: [filePath] });
			size = storage.statSync(filePath).size;
		} catch (caught) {
			return missingSessionVisit(caught, filePath, storage, options);
		}
	}
	if (
		options.refresh &&
		storage.readTextRefreshingCapped &&
		!shouldStreamEntries(storage, filePath, size) &&
		shouldStreamEntries(storage, filePath, Number.POSITIVE_INFINITY)
	) {
		let read: SessionStorageFullRead | undefined;
		try {
			read = await storage.readTextRefreshingCapped(filePath, STREAM_LOAD_THRESHOLD_BYTES, "stored");
		} catch (caught) {
			return missingSessionVisit(caught, filePath, storage, options);
		}
		if (read !== undefined) {
			const { loaded, sourceSize } = await loadSessionText(read.text, read.title, options);
			return visitLoadedSession({ ...loaded, sourceSize }, visit, options.paced);
		}
		size = Number.POSITIVE_INFINITY;
	}
	if (!shouldStreamEntries(storage, filePath, size))
		return visitLoadedSession(await loadSessionFile(filePath, storage, options), visit, options.paced);

	let malformedRecords = 0;
	let sourceSize = 0;
	let sawEntry = false;
	let invalidHeader = false;
	let visitorError: { error: unknown } | undefined;
	const fingerprint =
		options.contentSnapshotBytes === undefined ? undefined : new SessionContentHasher(options.contentSnapshotBytes);
	try {
		const titleSlot = await visitEntriesFromFileStream(
			filePath,
			entry => {
				if (!sawEntry) {
					sawEntry = true;
					if (!isValidSessionHeader(entry)) {
						invalidHeader = true;
						return false;
					}
				}
				try {
					return visit(entry);
				} catch (error) {
					visitorError = { error };
					throw error;
				}
			},
			{
				storage,
				throwIfMissing: true,
				onMalformedRecord: () => {
					malformedRecords++;
				},
				onStoredChunk: chunk => {
					sourceSize += chunk.byteLength;
					fingerprint?.update(chunk);
				},
				chunks: options.refresh ? storage.readChunksRefreshing?.(filePath, "stored") : undefined,
			},
		);
		return {
			titleSlot,
			malformedRecords,
			sourceSize,
			contentSnapshot: fingerprint?.finish().snapshot,
			invalidHeader: invalidHeader || (!sawEntry && malformedRecords > 0),
		};
	} catch (caught) {
		if (visitorError) throw visitorError.error;
		if (sourceSize > 0 && isEnoent(caught)) throw new SessionReadConflictError(filePath);
		return missingSessionVisit(caught, filePath, storage, options);
	}
}

/**
 * The header and title slot of the session at `filePath`, read the cheapest way: a
 * transcript {@link visitSessionFile} would read whole is loaded and returned
 * too, so a caller need not read it twice; of a streamed one only its first
 * {@link SESSION_HEADER_PROBE_BYTES} are read ({@link readStreamedHead}), which
 * hold the title slot and any ordinary header. A header that is not whole and
 * valid in them is streamed from the transcript's start, which yields its
 * header and slot alone, and is read again when a full rewrite or delete raced
 * it (`SessionReadConflictError`). Missing files follow
 * {@link loadSessionFile}. With `options.refresh`, the bytes and the
 * storage's view of this path come from the same fresh backend read, even
 * when the view held the path absent, so a streamed one is streamed by its
 * key from its start, with no prefix read first. Without it, a key-indexed
 * store refreshes this exact key before the stat or parse, anew even when an
 * earlier load of its directory holds it: that load may predate a file
 * another process committed since, and its view of the path as absent is no
 * proof that the path is missing. A failed refresh rejects before missing-file
 * handling.
 */
export async function probeSessionFile(
	filePath: string,
	storage: SessionStorage,
	options: LoadSessionOptions = {},
): Promise<SessionHeaderAdoption & { loaded: SessionLoadResult | undefined }> {
	let streamed = false;
	let size: number | undefined;
	if (options.refresh) {
		// A path the view does not hold streams by key: the stream's first window gives its stored row.
		const viewSize = refreshingViewSize(storage, filePath);
		streamed = viewSize === undefined || shouldStreamEntries(storage, filePath, viewSize);
	} else {
		await storage.refresh?.({ paths: [filePath] });
		try {
			size = storage.statSync(filePath).size;
			streamed = shouldStreamEntries(storage, filePath, size);
		} catch {
			// A missing or unreadable path: the read below applies loadSessionFile's rules.
		}
	}
	if (
		!streamed &&
		options.refresh &&
		storage.readTextRefreshingCapped &&
		shouldStreamEntries(storage, filePath, Number.POSITIVE_INFINITY)
	) {
		let read: SessionStorageFullRead | undefined;
		try {
			read = await storage.readTextRefreshingCapped(filePath, STREAM_LOAD_THRESHOLD_BYTES, "stored");
		} catch (caught) {
			return {
				header: undefined,
				titleSlot: undefined,
				loaded: { entries: [], ...(await missingSessionVisit(caught, filePath, storage, options)) },
			};
		}
		if (read !== undefined) {
			const { loaded, sourceSize } = await loadSessionText(read.text, read.title, options);
			const first = loaded.entries[0];
			return {
				header: isValidSessionHeader(first) ? first : undefined,
				titleSlot: loaded.titleSlot,
				loaded: { ...loaded, sourceSize },
			};
		}
		streamed = true;
	}
	// A refreshing probe has no size here: it takes the header from the refreshing stream below, whose first window
	// gives the view its row.
	if (size !== undefined && streamed) {
		try {
			const head = await readStreamedHead(filePath, storage, size);
			if (head) return { ...head, loaded: undefined };
		} catch (caught) {
			await missingSessionVisit(caught, filePath, storage, options);
			return { header: undefined, titleSlot: undefined, loaded: undefined };
		}
	}
	if (streamed) {
		// A header past the prefix, or a first record that is none, of a transcript its load streams: the stream skips
		// malformed records as a load does. A full rewrite or delete can race the stream between its chunks.
		return retryRacedRead(async () => {
			const probe: { header?: SessionHeader } = {};
			const visited = await visitSessionFile(
				filePath,
				storage,
				entry => {
					probe.header = entry as SessionHeader;
					return false;
				},
				options,
			);
			return { header: probe.header, titleSlot: visited.titleSlot, loaded: undefined };
		});
	}
	// A transcript its load reads whole, one whose prefix gave no head included: that one read, for the caller to
	// parse instead of reading the transcript again.
	const loaded = await loadSessionFile(filePath, storage, options);
	const first = loaded.entries[0];
	return { header: isValidSessionHeader(first) ? first : undefined, titleSlot: loaded.titleSlot, loaded };
}

/**
 * Load the valid entries from a session file, skipping malformed records.
 * Each call returns freshly parsed entries owned by the caller, raw as
 * {@link loadSessionFile} returns them: records unapplied.
 */
export async function loadEntriesFromFile(
	filePath: string,
	storage: SessionStorage = defaultSessionStorage(),
	options?: { throwIfMissing?: boolean },
): Promise<FileEntry[]> {
	return (await loadSessionFile(filePath, storage, options)).entries;
}

/**
 * Visit session entries, streaming large journals from any storage that has
 * `readChunks`: a {@link visitSessionFile} whose missing path throws.
 */
export async function visitEntriesFromFile(
	filePath: string,
	visit: (entry: FileEntry) => void | boolean,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<void> {
<<<<<<< HEAD
	const size = storage.statSync(filePath).size;
	if (shouldStreamEntries(storage, size)) {
		let sawFirstEntry = false;
		await visitEntriesFromFileStream(filePath, entry => {
			if (!sawFirstEntry) {
				sawFirstEntry = true;
				if (!isValidSessionHeader(entry)) return false;
			}
			return visit(entry);
		});
		return;
	}

	for (const entry of (await loadWithKnownSize(filePath, storage, size)).entries) {
		if (visit(entry) === false) return;
	}
||||||| 571236a1085b
	const size = storage.statSync(filePath).size;
	if (shouldStreamEntries(storage, size)) {
		let sawFirstEntry = false;
		await visitEntriesFromFileStream(filePath, entry => {
			if (!sawFirstEntry) {
				sawFirstEntry = true;
				if (!isValidSessionHeader(entry)) return false;
			}
			return visit(entry);
		});
		return;
	}

	for (const entry of (await loadWithKnownSize(filePath, storage, size)).loaded.entries) {
		if (visit(entry) === false) return;
	}
=======
	await visitSessionFile(filePath, storage, visit, { throwIfMissing: true });
>>>>>>> 0937feb22ad2
}

<<<<<<< HEAD
function hasImageUrl(value: unknown): value is { image_url: string } {
	return typeof value === "object" && value !== null && "image_url" in value && typeof value.image_url === "string";
}

function hasAudioUrl(value: unknown): value is { audio_url: string } {
	return typeof value === "object" && value !== null && "audio_url" in value && typeof value.audio_url === "string";
}

/** A persisted blob reference and the field that holds it. */
||||||| 571236a1085b
function hasImageUrl(value: unknown): value is { image_url: string } {
	return typeof value === "object" && value !== null && "image_url" in value && typeof value.image_url === "string";
}

/** A persisted blob reference and the field that holds it. */
=======
/** A persisted blob reference and the place that holds it. */
>>>>>>> 0937feb22ad2
interface BlobRefSite {
	ref: string;
	/** Provider image URLs and text records persist the whole string; image payloads persist bare base64. */
	asDataUrl: boolean;
	/** MIME type of an image field; absent for provider URLs and text records. */
	mimeType?: string;
	/** Whether persistence mirrors this image or provider URL to the blob tier. */
	mirror?: boolean;
	/** Store the resolved data in place; a blob that is gone resolves to `ref` itself. */
	settle(data: string): void;
}

function fieldSite(
	holder: Record<string, unknown> | unknown[],
	key: string | number,
	ref: string,
	asDataUrl: boolean,
): BlobRefSite {
	return {
		ref,
		asDataUrl,
		mimeType: !Array.isArray(holder) && typeof holder.mimeType === "string" ? holder.mimeType : undefined,
		mirror: true,
		settle: data => {
			Reflect.set(holder, key, data);
		},
	};
}

/**
 * Sites for a Cursor assistant turn's externalized server records. A record whose blob is gone voids the turn's
 * payload: the provider then rebuilds the turn from its content, rather than sending a storage ref as a record.
 */
function collectCursorRecordSites(message: Record<string, unknown>, sites: BlobRefSite[]): void {
	const payload = message.providerPayload;
	if (!isRecord(payload) || payload.type !== "cursorHistory" || !Array.isArray(payload.records)) return;
	const records: unknown[] = payload.records;
	for (let index = 0; index < records.length; index++) {
		const ref = records[index];
		if (typeof ref !== "string" || !isBlobRef(ref)) continue;
		sites.push({
			ref,
			asDataUrl: true,
			settle: data => {
				if (isBlobRef(data)) delete message.providerPayload;
				else records[index] = data;
			},
		});
	}
}

/**
 * Collect blob references in images, provider URLs and Cursor server records
 * in depth-first order. Image positions follow `resolvedImageSiteOf`; array
 * elements inherit their array's key. Snapcompact frames stay as references
 * until context rebuilding selects them. `runNested` keeps the walk off the
 * call stack, and a container met inside itself is not walked again.
 */
function collectBlobRefSites(value: unknown, sites: BlobRefSite[]): void {
	if (typeof value === "object" && value !== null) runNested(blobRefSitesIn(value, undefined, sites, new Set()));
}

/** {@link collectBlobRefSites} of `node`, under `key` of its holder, skipping a container in `open`, which it is inside. */
function* blobRefSitesIn(
	node: object,
	key: string | undefined,
	sites: BlobRefSite[],
	open: Set<object>,
): NestedWalk<void> {
	if (open.has(node)) return;
	if (Array.isArray(node)) {
		open.add(node);
		for (let index = 0; index < node.length; index++) {
			const item: unknown = node[index];
			if (typeof item === "object" && item !== null) yield blobRefSitesIn(item, key, sites, open);
			else if (typeof item === "string" && resolvedImageSiteOf(item, key) !== undefined && isBlobRef(item)) {
				// A provider image's URL listed under `image_url`: its blob holds the whole data URL.
				sites.push(fieldSite(node, index, item, true));
			}
		}
		open.delete(node);
		return;
	}
	const holder = node as Record<string, unknown>;
	const site = resolvedImageSiteOf(holder, key);
	const ref = site === undefined ? undefined : imageAt(holder, site);
	if (site !== undefined && typeof ref === "string" && isBlobRef(ref)) {
		sites.push(fieldSite(holder, site, ref, false));
		// An image payload's other fields hold no image.
		if (site === "data") return;
	}
<<<<<<< HEAD

	if (typeof value !== "object" || value === null) return;
	const holder = value as Record<string, unknown>;
	if (holder.type === "image_generation_call" && typeof holder.result === "string" && isBlobRef(holder.result)) {
		sites.push(fieldSite(holder, "result", holder.result, false));
	}

	if (hasImageUrl(value) && isBlobRef(value.image_url)) {
		sites.push(fieldSite(holder, "image_url", value.image_url, true));
	}
	if (hasAudioUrl(value) && isBlobRef(value.audio_url)) {
		sites.push(fieldSite(holder, "audio_url", value.audio_url, true));
	}

||||||| 571236a1085b

	if (typeof value !== "object" || value === null) return;
	const holder = value as Record<string, unknown>;
	if (holder.type === "image_generation_call" && typeof holder.result === "string" && isBlobRef(holder.result)) {
		sites.push(fieldSite(holder, "result", holder.result, false));
	}

	if (hasImageUrl(value) && isBlobRef(value.image_url)) {
		sites.push(fieldSite(holder, "image_url", value.image_url, true));
	}

=======
>>>>>>> 0937feb22ad2
	if (holder.role === "assistant") collectCursorRecordSites(holder, sites);
	open.add(holder);
	for (const childKey in holder) {
		const child = holder[childKey];
		if (typeof child === "object" && child !== null) yield blobRefSitesIn(child, childKey, sites, open);
		else if (typeof child === "string" && resolvedImageSiteOf(child, childKey) !== undefined && isBlobRef(child)) {
			// A provider image's URL: its blob holds the whole data URL.
			sites.push(fieldSite(holder, childKey, child, true));
		}
	}
	open.delete(holder);
}

/**
 * Each string in `value`'s tree that is a blob reference (`blob:sha256:…`), in any position, until `visit` answers
 * true. It keeps its own stack, so it walks a value of any depth `JSON.parse` reads, and it reads each container
 * once, so a cycle ends. Answers whether `visit` stopped it.
 */
function eachBlobRefString(value: unknown, visit: (ref: string) => boolean): boolean {
	if (typeof value === "string") return isBlobRef(value) && visit(value);
	if (typeof value !== "object" || value === null) return false;
	const seen = new Set<object>();
	const pending: object[] = [value];
	// Whether `member` is a blob reference `visit` stopped at; a container is left to walk.
	const stops = (member: unknown): boolean => {
		if (typeof member === "string") return isBlobRef(member) && visit(member);
		if (typeof member === "object" && member !== null) pending.push(member);
		return false;
	};
	while (pending.length > 0) {
		const container = pending.pop()!;
		if (seen.has(container)) continue;
		seen.add(container);
		if (Array.isArray(container)) {
			for (const member of container) if (stops(member)) return true;
		} else {
			for (const key in container) if (stops(Reflect.get(container, key))) return true;
		}
	}
	return false;
}

/**
 * Cheap synchronous precheck: does this value's tree contain any `blob:sha256:` string?
 * Early-exits on the first hit, so blob-free entries skip the
 * {@link collectBlobRefSites} descent entirely. Conservative — a blob ref in a
 * non-resolved position still returns true, which only costs an extra (no-op) walk.
 */
function containsBlobRef(value: unknown): boolean {
	return eachBlobRefString(value, () => true);
}

/**
 * Add to `into` the hash of every blob reference in `value`, a parsed transcript line, in any position: each string
 * the loader reads as a reference, parsed as the loader parses it ({@link parseBlobRef}). That covers every blob the
 * loader resolves from the line, now (images, provider URLs, Cursor records) or when context rebuilding draws a
 * snapcompact frame, and the line's JSON escapes are already decoded, so `blob\u003asha256:…` counts. `omp gc` keeps
 * the blobs this finds.
 */
export function collectBlobRefHashes(value: unknown, into: Set<string>): void {
	eachBlobRefString(value, ref => {
		const hash = parseBlobRef(ref);
		if (hash) into.add(hash);
		return false;
	});
}

/**
 * Older persistence versions truncated oversized frame base64 in place. Recover
 * those archives from their retained source text so an already-wedged session
 * resumes as text instead of sending malformed image data to the provider.
 */
export function repairTruncatedSnapcompactFrames(entry: FileEntry): void {
	if (entry.type !== "compaction") return;
	const archive = snapcompact.getPreservedArchive(entry.preserveData);
	if (!archive?.frames.some(frame => isPersistenceTruncatedString(frame.data))) return;
	const slot = entry.preserveData?.[snapcompact.PRESERVE_KEY];
	if (typeof slot !== "object" || slot === null) return;

	if (archive.text) {
		Object.assign(slot, { frames: [], textHead: archive.text, textTail: "" });
		return;
	}
	Object.assign(slot, {
		frames: archive.frames.filter(frame => !isPersistenceTruncatedString(frame.data)),
	});
}

function blobRefSites(values: readonly unknown[]): BlobRefSite[] {
	const sites: BlobRefSite[] = [];
	for (const value of values) {
		if (containsBlobRef(value)) collectBlobRefSites(value, sites);
	}
	return sites;
}

function blobSiteKey(site: BlobRefSite): string {
	return `${site.asDataUrl ? "url" : "base64"}:${site.ref}`;
}

/** Add to `into` the hash of each blob `values` reference where a resolve finds one, with its holder's MIME type. */
function addBlobRefNames(values: readonly unknown[], into: Map<string, string | undefined>): void {
	for (const site of blobRefSites(values)) {
		if (!site.mirror) continue;
		const hash = parseBlobRef(site.ref);
		if (!hash || into.has(hash)) continue;
		into.set(hash, site.mimeType);
	}
}

/**
 * Add to `into` the blobs `entry` names, as {@link resolveBlobRefsInEntries}
 * finds them, for a caller that lets go of the entry before that runs.
 */
export function collectBlobRefNames(entry: FileEntry, into: Map<string, string | undefined>): void {
	if (entry.type !== "session") addBlobRefNames([entry], into);
}

async function resolveBlobRefs(
	values: readonly unknown[],
	blobStore: BlobStore,
	keepTierImages = false,
	verifyHashes = false,
): Promise<void> {
	const semaphore = new Semaphore(BLOB_READ_CONCURRENCY);
	const resolved = new Map<string, Promise<string>>();
	await Promise.all(
		blobRefSites(values).map(async site => {
			if (keepTierImages && site.mirror) return;
			const key = blobSiteKey(site);
			let data = resolved.get(key);
			if (!data) {
				data = (async () => {
					await semaphore.acquire();
					try {
						return await (site.asDataUrl
							? resolveImageDataUrl(blobStore, site.ref, verifyHashes)
							: resolveImageData(blobStore, site.ref, verifyHashes));
					} finally {
						semaphore.release();
					}
				})();
				resolved.set(key, data);
			}
			site.settle(await data);
		}),
	);
}

async function hasMissingLocalBlob(values: readonly unknown[], blobStore: BlobStore): Promise<boolean> {
	const names = new Map<string, string | undefined>();
	addBlobRefNames(values, names);
	for (const hash of names.keys()) {
		if (!(await blobStore.has(hash))) return true;
	}
	return false;
}

async function resolveDetachedImages<T extends object>(
	values: T[],
	blobStore: BlobStore,
	restoreReadOnly: boolean,
): Promise<T[]> {
	let replay: T[] | undefined;
	let copies: T[] | undefined;
	for (const [index, value] of values.entries()) {
		if (!containsBlobRef(value)) continue;
		replay ??= values.slice();
		const copy = structuredCloneDeep(value);
		restoreSymbolTags(value, copy);
		replay[index] = copy;
		(copies ??= []).push(copy);
	}
	if (!replay || !copies) return values;
	if (restoreReadOnly && blobStore.tier && (await hasMissingLocalBlob(copies, blobStore))) {
		await restoreTierBlobs(copies, blobStore, false);
	}
	await resolveBlobRefs(copies, blobStore, false, true);
	return replay;
}

/** Materialize cached images without retaining their bytes in session history. */
export async function resolveSessionRequestImages<T extends object>(values: T[], blobStore: BlobStore): Promise<T[]> {
	if (!blobStore.tier?.readToFile) return values;
	return resolveDetachedImages(values, blobStore, false);
}

/** Restore images for detached consumers without changing tier contents or reference ownership. */
export async function resolveSessionReadOnlyImages<T extends object>(values: T[], blobStore: BlobStore): Promise<T[]> {
	return resolveDetachedImages(values, blobStore, true);
}

/** The non-header entries, with legacy truncated snapcompact frames repaired before their blobs resolve. */
function entriesForBlobResolution(entries: FileEntry[]): SessionEntry[] {
	const sessionEntries = entries.filter((entry): entry is SessionEntry => entry.type !== "session");
	for (const entry of sessionEntries) repairTruncatedSnapcompactFrames(entry);
	return sessionEntries;
}

/**
 * The newest compaction on the active branch, when it holds a snapcompact
 * archive: the one a rebuilt context draws frames from, its legacy truncated
 * frames repaired. Finding it reads only the entries' tree fields (`type`,
 * `id`, `parentId`, `activeLeafId`), which a cold entry keeps as data.
 */
function activeSnapcompactCompaction(
	entries: readonly FileEntry[],
): { entry: CompactionEntry; archive: snapcompact.Archive } | undefined {
	const sessionEntries = entries.filter((entry): entry is SessionEntry => entry.type !== "session");
	const byId = new Map(sessionEntries.map(entry => [entry.id, entry]));
	const seen = new Set<string>();
	const leafId = resolveSessionLeafId(sessionEntries);
	let current = leafId === null ? undefined : byId.get(leafId);
	let compaction: CompactionEntry | undefined;
	while (current && !seen.has(current.id)) {
		seen.add(current.id);
		if (current.type === "compaction") {
			compaction = current;
			break;
		}
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	if (!compaction) return undefined;
	repairTruncatedSnapcompactFrames(compaction);
	const archive = snapcompact.getPreservedArchive(compaction.preserveData);
	return archive ? { entry: compaction, archive } : undefined;
}

/**
 * Draw again, from the archive's kept source text, each frame whose blob this
 * machine lacks, and store each one whose bytes hash to its reference. A
 * frame that does not draw so keeps its missing blob, which the rebuilt
 * context reports as unavailable.
 */
async function restoreArchiveFrames(
	archive: snapcompact.Archive,
	blobStore: BlobStore,
	entryId: string,
): Promise<void> {
	const missing: number[] = [];
	for (const [index, frame] of archive.frames.entries()) {
		const hash = parseBlobRef(frame.data);
		if (hash && !(await blobStore.has(hash))) missing.push(index);
	}
	if (missing.length === 0) return;
	const redrawn = await snapcompact.redrawFrames(
		archive,
		missing,
		(index, data) =>
			new Bun.SHA256().update(Buffer.from(data, "base64")).digest("hex") ===
			parseBlobRef(archive.frames[index]?.data ?? ""),
	);
	for (const index of missing) {
		const frame = archive.frames[index];
		const data = redrawn.get(index);
		if (frame && data !== undefined) {
			await blobStore.put(Buffer.from(data, "base64"), {
				extension: blobExtensionForImageMimeType(frame.mimeType),
			});
			continue;
		}
		logger.warn("Snapcompact frame blob is missing, and the archive text does not draw it again", {
			entryId,
			frame: index + 1,
			frames: archive.frames.length,
			ref: frame?.data,
		});
	}
}

/**
 * Restore the frames of the active snapcompact archive whose blobs this
 * machine lacks: a session resumed on another machine brings its frame
 * references but not the blob store that held them.
 */
async function restoreSnapcompactFrames(entries: readonly FileEntry[], blobStore: BlobStore): Promise<void> {
	const active = activeSnapcompactCompaction(entries);
	if (!active) return;
	for (const archive of [active.archive, active.archive.withoutThinking?.archive]) {
		if (!archive) continue;
		try {
			await restoreArchiveFrames(archive, blobStore, active.entry.id);
		} catch (error) {
			logger.warn("Restoring missing snapcompact frames failed", {
				entryId: active.entry.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

/**
 * Write to the local blob store each image blob the references in `values`
 * name that it lacks and the store's tier holds (the SQL session storage's blob
 * table): a session resumed on another machine brings its references but not
 * the blob store that held them. A row whose bytes do not hash to its key is
 * left out and warned about. With `writeBack`, each blob this machine holds
 * and the tier lacks (one written before the tier, or whose write never
 * landed) is queued for the tier, so it lands before the session's next
 * transcript write, and each row whose bytes do not hash to its key is
 * rewritten from this machine's bytes; the tier stores no bytes that do not
 * hash to their key, whichever of the two hands them over. With
 * `sessionPath` too, the session at that path then gets its reference rows
 * for every blob it names that the tier holds, so another session's delete
 * keeps them (a session written before the tier has none). Snapcompact frames
 * are not in the tier; they are drawn again from their archive's text.
 * Cursor records stay local-only, matching their persistence path. Each of
 * `collected`'s blobs counts as one the references in `values` name.
 * Answers whether it wrote a blob to the local store.
 */
async function restoreTierBlobs(
	values: readonly unknown[],
	blobStore: BlobStore,
	writeBack: boolean,
	sessionPath?: string,
	collected?: ReadonlyMap<string, string | undefined>,
): Promise<boolean> {
	const tier = blobStore.tier;
	if (!tier) return false;
	const mimeTypes = new Map(collected);
	addBlobRefNames(values, mimeTypes);
	if (mimeTypes.size === 0) return false;
	const named: string[] = [];
	let restored = false;
	try {
		const held = await tier.sizes([...mimeTypes.keys()]);
		const missing: string[] = [];
		const heldHere: string[] = [];
		let writtenBack = 0;
		for (const [hash, mimeType] of mimeTypes) {
			if (held.has(hash)) {
				named.push(hash);
				if (await blobStore.has(hash)) heldHere.push(hash);
				else missing.push(hash);
				continue;
			}
			if (!writeBack) continue;
			const data = await blobStore.get(hash);
			if (!data) continue;
			tier.store(hash, data, mimeType);
			named.push(hash);
			writtenBack++;
		}
		if (writtenBack > 0) {
			logger.info("Writing local session blobs the session database lacks back to it", { blobs: writtenBack });
		}
		// A row whose bytes do not hash to its key is rewritten from this machine's bytes, when they hash to it.
		if (writeBack && heldHere.length > 0) await tier.repair(heldHere, hash => blobStore.get(hash));
		if (tier.readToFile) {
			for (const hash of heldHere) {
				const extension = blobExtensionForImageMimeType(mimeTypes.get(hash));
				if (!extension) continue;
				try {
					if (await blobStore.restoreDisplayPath(hash, extension)) {
						restored = true;
						logger.info("Restored a session blob's display file", { hash });
					}
				} catch (error) {
					logger.warn("Restoring a session blob's display file failed", {
						hash,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			if (missing.length > 0) await fs.mkdir(blobStore.dir, { recursive: true });
			for (const hash of missing) {
				const temporary = blobStagingPath(blobStore.blobPath(hash));
				try {
					const bytes = await tier.readToFile(hash, temporary);
					await blobStore.putFile(temporary, {
						hash,
						extension: blobExtensionForImageMimeType(mimeTypes.get(hash)),
					});
					restored = true;
					logger.info("Restored a session blob from the session database", { hash, bytes });
				} catch (error) {
					logger.warn("Restoring a session blob from the session database failed", {
						hash,
						error: error instanceof Error ? error.message : String(error),
					});
				} finally {
					await fs.rm(temporary, { force: true });
				}
			}
		} else {
			await tier.read(missing, async (hash, data) => {
				if (new Bun.SHA256().update(data).digest("hex") !== hash) {
					logger.warn("A session blob in the session database does not hash to its key; left missing", { hash });
					return;
				}
				await blobStore.put(data, { hash, extension: blobExtensionForImageMimeType(mimeTypes.get(hash)) });
				restored = true;
				logger.info("Restored a session blob from the session database", { hash, bytes: data.byteLength });
			});
		}
	} catch (error) {
		logger.warn("Reading missing session blobs from the session database failed", {
			blobs: mimeTypes.size,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	if (!writeBack || !sessionPath || named.length === 0) return restored;
	try {
		await tier.reference(sessionPath, named);
	} catch (error) {
		logger.warn("Writing a session's blob references to the session database failed", {
			sessionPath,
			blobs: named.length,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return restored;
}

/**
 * Restore in place the image data that persistence externalized to the blob
 * store: first each blob the local store lacks from the store's tier (and
 * each one the tier lacks back to it, referenced from `sessionPath` when it is
 * given), then the references. Images from file-capable tiers stay references
 * until a request needs their bytes. Then draw again, from its text, each frame of
 * the active snapcompact archive whose blob the local store lacks, and store
 * there each one whose bytes hash to its reference; the frames stay
 * references, which a context build reads when it selects them.
 *
 * `collected` adds blobs, by hash with their MIME types, that entries the caller
 * no longer holds whole name (a streamed load's entries moved out of memory),
 * found with {@link collectBlobRefNames} while it held them: the tier pass
 * (restore, write-back and references) covers them too.
 *
 * `transcript`, every entry of the session with `entries` among them (a
 * streamed load's cold entries too), is where the active snapcompact archive
 * is found; only `entries` are walked for references.
 */
export async function resolveBlobRefsInEntries(
	entries: FileEntry[],
	blobStore: BlobStore,
	sessionPath?: string,
	options?: {
		collected?: ReadonlyMap<string, string | undefined>;
		transcript?: readonly FileEntry[];
	},
): Promise<void> {
	const sessionEntries = entriesForBlobResolution(entries);
	await restoreTierBlobs(sessionEntries, blobStore, true, sessionPath, options?.collected);
	await resolveBlobRefs(sessionEntries, blobStore, blobStore.tier?.readToFile !== undefined);
	await restoreSnapcompactFrames(options?.transcript ?? sessionEntries, blobStore);
}

/**
 * Synchronous {@link resolveBlobRefsInEntries}: it resolves the references
 * whose blobs the local store holds and leaves the others. When it leaves one
 * and the store has a tier, an asynchronous pass then restores from the tier
 * the blobs it holds, resolves in place the references they answer, and draws
 * again the active snapcompact archive's missing frames, storing their blobs;
 * the frames stay references, which a context build reads. With `onRestored`
 * (a caller that freezes `entries`), the pass writes nothing into `entries`:
 * it calls `onRestored` once it has restored a blob to the local store, where
 * the caller's next parse of the entries finds it.
 * File-capable tiers leave image references intact and notify after restoring
 * the canonical file or a missing display file.
 */
export function resolveBlobRefsInEntriesSync(
	entries: FileEntry[],
	blobStore: BlobStore,
	onRestored?: () => void,
): void {
	const sessionEntries = entriesForBlobResolution(entries);
	const resolved = new Map<string, string>();
	let unresolved = false;
	const keepTierImages = blobStore.tier?.readToFile !== undefined;
	for (const site of blobRefSites(sessionEntries)) {
		if (keepTierImages && site.mirror) {
			if (!unresolved && !cachedBlobDisplayPath(site.ref, site.mimeType, blobStore.dir)) unresolved = true;
			continue;
		}
		const key = blobSiteKey(site);
		let data = resolved.get(key);
		if (data === undefined) {
			data = site.asDataUrl
				? resolveImageDataUrlSync(blobStore, site.ref)
				: resolveImageDataSync(blobStore, site.ref);
			resolved.set(key, data);
		}
		site.settle(data);
		if (containsBlobRef(data)) unresolved = true;
	}
	if (!unresolved || !blobStore.tier) return;
	void restoreTierBlobs(sessionEntries, blobStore, false)
		.then(restored => {
			if (!onRestored) return resolveBlobRefs(sessionEntries, blobStore, keepTierImages);
			if (restored) onRestored();
		})
		.then(() => restoreSnapcompactFrames(sessionEntries, blobStore))
		.catch(error => {
			logger.warn("Restoring the missing blobs of adopted session entries failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
}

/**
 * Read-only transcript view of a session file: load entries, migrate to the
 * current version, apply prune and entry patch records, resolve blob refs,
 * and build the display transcript along the persisted leaf path (last
 * entry). Uses transcript mode (collapsed to the latest compaction) so
 * failed/aborted tail turns stay visible, unlike the provider-context builder
 * which drops them. Does NOT create a writer or take the session lock — safe
 * to call against a file another session is writing.
 * Reads through `storage`, the storage holding the transcript.
 */
<<<<<<< HEAD
export async function loadSessionMessagesReadOnly(filePath: string, storage?: SessionStorage): Promise<AgentMessage[]> {
	const sessionEntries = await loadSessionEntriesReadOnly(filePath, storage);
	if (sessionEntries.length === 0) return [];
	const blobs = new BlobStore(getBlobsDir());
||||||| 571236a1085b
export async function loadSessionMessagesReadOnly(filePath: string): Promise<AgentMessage[]> {
	const entries = await loadEntriesFromFile(filePath);
	if (entries.length === 0) return [];
	migrateToCurrentVersion(entries);
	for (const entry of entries) repairTruncatedSnapcompactFrames(entry);
	const blobs = new BlobStore(getBlobsDir());
	const sessionEntries = entries.filter((e): e is SessionEntry => e.type !== "session");
=======
export async function loadSessionMessagesReadOnly(
	filePath: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<AgentMessage[]> {
	const entries = await loadEntriesFromFile(filePath, storage);
	if (entries.length === 0) return [];
	migrateToCurrentVersion(entries);
	applyToolResultPrunes(entries);
	applyEntryPatches(entries);
	for (const entry of entries) repairTruncatedSnapcompactFrames(entry);
	const blobs = new BlobStore(getBlobsDir(), storage.blobTier);
	const sessionEntries = entries.filter((e): e is SessionEntry => e.type !== "session");
	// Frames resolve lazily below, so the ones this machine lacks are drawn first.
	await restoreSnapcompactFrames(sessionEntries, blobs);
>>>>>>> 0937feb22ad2
	const { messages } = buildSessionContext(sessionEntries, undefined, undefined, {
		transcript: true,
		collapseCompactedHistory: true,
		resolveFrameData: data => lazyImageDataSync(blobs, data),
	});
	// A collapsed summary carries the remote-compaction replacement history for
	// provider replay only; this transcript is never replayed, and the renderer
	// reads just the summary. Dropping it keeps hydration off every image blob
	// buried in that hidden history.
	const displayMessages = messages.map(message =>
		message.role === "compactionSummary" && message.providerPayload !== undefined
			? { ...message, providerPayload: undefined }
			: message,
	);
	// Read only: a blob the tier lacks is not written back from here.
	await restoreTierBlobs(displayMessages, blobs, false);
	await resolveBlobRefs(displayMessages, blobs, blobs.tier?.readToFile !== undefined);
	return displayMessages;
}

/**
 * Whole text transcript of a session file along the persisted leaf path: every
 * turn, each compaction inline as its summary, so turns number as in the file
 * however often the context was compacted. Image blob refs stay unresolved; the
 * transcript renders text only. No writer, no session lock.
 */
export async function loadSessionTranscriptReadOnly(
	filePath: string,
	storage?: SessionStorage,
): Promise<AgentMessage[]> {
	const sessionEntries = await loadSessionEntriesReadOnly(filePath, storage);
	if (sessionEntries.length === 0) return [];
	return buildSessionContext(sessionEntries, undefined, undefined, { transcript: true }).messages;
}

/** A session file's entries, migrated to the current version, legacy snapcompact frames repaired. */
async function loadSessionEntriesReadOnly(filePath: string, storage?: SessionStorage): Promise<SessionEntry[]> {
	const entries = await loadEntriesFromFile(filePath, storage);
	if (entries.length === 0) return [];
	migrateToCurrentVersion(entries);
	for (const entry of entries) repairTruncatedSnapcompactFrames(entry);
	return entries.filter((e): e is SessionEntry => e.type !== "session");
}
