import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { blobExtensionForImageMimeType } from "@oh-my-pi/pi-tui/prompt/image-format";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	ConcatSink,
	getBlobsDir,
	isEisdir,
	isEnoent,
	isEnotdir,
	jsonContainerEnd,
	logger,
	type NestedWalk,
	parseJsonlLenient,
	peekFile,
	runNested,
	tryParseJson,
	visitJsonlValueRanges,
} from "@oh-my-pi/pi-utils";
import { entryPatchesOf, isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { stripBom } from "../edit/normalize";
import { Semaphore } from "../task/parallel";
import {
	type SessionCoverItem,
	type SessionReadCover,
	type SessionStorageChunk,
	type SessionStorageChunksStart,
	type SessionStorageFullRead,
	type SessionStorageReadTitle,
	type SessionStoredCover,
	titledBytes,
} from "./indexed-session-storage";
import { isArchivedSessionPath } from "./session-archive";
import {
	BlobStore,
	externalizeImageData,
	isBlobRef,
	lazyImageDataSync,
	parseBlobRef,
	resolveImageData,
	resolveImageDataSync,
	resolveImageDataUrl,
	resolveImageDataUrlSync,
} from "./blob-store";
import { buildSessionContext } from "./session-context";
import { compactionRecordTargets, invalidSummaryIds } from "./compaction-provenance";
import {
	activeBranch,
	type CompactionEntry,
	type CustomEntry,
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
	overlayTitleSlotContent,
	parseTitleSlotFromContent,
	parseTitleSlotLine,
	type SessionTitleUpdate,
	slottedTitle,
	titleUpdateFromSlot,
} from "./session-title-slot";
import { isToolResultPruneData, TOOL_RESULT_PRUNE_CUSTOM_TYPE } from "./tool-result-prunes";
import {
	applyRecordsForReader,
	COMPACTION_INVALIDATED_CUSTOM_TYPE,
	isWithheldDecision,
	readerJournalLineage,
	type SessionReaderProjection,
	withheldState,
} from "./withheld";
import { observeSessionRead } from "./session-reader-census";
import { rememberStoredSessionLine, type StoredSessionLine, withLineDigest } from "./session-entry-ranges";

/** The line ending a stored line's digest includes (see `storedLineDigest`). */
const LINE_FEED = Buffer.from("\n");

const LF = new Uint8Array([0x0a]);

const STREAM_LOAD_THRESHOLD_BYTES = 8 * 1024 * 1024;
const STREAM_YIELD_BYTES = 1 * 1024 * 1024;
const STREAM_YIELD_ENTRIES = 8_192;
/** Initial parse window after a malformed record; see the recovery note in visitEntriesFromFileStream. */
const RECOVERY_PARSE_WINDOW = 64 * 1024;
/** Bytes of the UTF-8 byte-order mark (EF BB BF) a line can start with. */
const BYTE_ORDER_MARK_BYTES = 3;
const BLOB_READ_CONCURRENCY = 8;
/** Hash for snapshot freshness digests; collisions must not be producible by ordinary edits. */
export const SNAPSHOT_DIGEST_ALGORITHM = "sha256";

/**
 * Complete optional accounting fields from persisted/imported assistant turns.
 * Complete provider usage is left untouched; missing prices never discard reported tokens.
 */
export function normalizeAssistantUsage(message: Extract<AgentMessage, { role: "assistant" }>): boolean {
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
	/**
	 * How the parse takes a record whose line starts with a byte-order mark ({@link MarkedRecords}): as the stream
	 * parse does (`"streamed"`), by default, or as the whole-text parse does (`"skipped"`), for a read of part of a
	 * transcript whose full load parses its whole text ({@link fullLoadMarkedRecords}).
	 */
	markedRecords?: MarkedRecords;
	/** Called once for every record whose line starts with a byte-order mark, whether the parse read it or skipped it. */
	onMarkedRecord?: () => void;
	/** Rethrow missing source instead of visiting nothing (fork backstop). */
	throwIfMissing?: boolean;
	/**
	 * Called with the display bytes consumed, including a storage's title slot,
	 * for a digest that matches {@link sessionContentDigest}. Count size through {@link onStoredChunk}.
	 */
	onChunk?: (chunk: Uint8Array) => void;
	/** Called with the stored bytes consumed, before any display title overlay, for persisted-size accounting. */
	onStoredChunk?: (chunk: Uint8Array) => void;
	/** Called with a stored read's start record, before any byte ({@link SessionStorage.readChunks} with `"stored"`). */
	onStart?: (start: SessionStorageChunksStart) => void;
	/**
	 * Storage holding the transcript. A storage with `readChunks` (file and
	 * key-indexed ones such as `session.storage: sql`) streams it; any other is
	 * read whole and fed through the same parser. Defaults to the configured
	 * storage, which is what a resumed session's own transcripts live in.
	 */
	storage?: SessionStorage;
	/**
	 * The transcript's bytes, read instead of `filePath`: a decompressed archive, or a storage's chunked read, such
	 * as a stored read ({@link SessionStorage.readChunks} with the `"stored"` view) whose start record gives the title.
	 */
	chunks?: AsyncIterable<SessionStorageChunk>;
}

/** Controls how a missing session file is handled. */
export interface LoadSessionOptions {
	/** Propagate ENOENT instead of treating the path as a new empty session. */
	throwIfMissing?: boolean;
	/**
	 * Record {@link SessionLoadResult.sourceDigest} for a later {@link sessionContentDigest} comparison, and
	 * {@link SessionLoadResult.sourceFingerprint} for a later {@link sessionSnapshotFingerprint} one.
	 */
	digest?: boolean;
	/** Storage holding the transcript; defaults to the configured storage. */
	storage?: SessionStorage;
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
	/** Whether the last byte parsed is a line end; unset when the read parsed no byte. */
	endsWithLineEnd?: boolean;
	/** {@link sessionContentDigest} of the parsed snapshot, when the load was asked for one. */
	sourceDigest?: string;
	/**
	 * {@link sessionSnapshotFingerprint} of the parsed snapshot, when the load was asked for a digest: what
	 * a fail-closed open compares to tell whether this parse still describes the stored session.
	 */
	sourceFingerprint?: string;
	/**
	 * How the read that took {@link sourceFingerprint} read the session: `"text"`, one whole-text read whose
	 * fingerprint is of the text it decoded ({@link readStoredText}); `"chunks"`, one stored chunked read, whose
	 * fingerprint is of the stored bytes ({@link sessionSnapshotFingerprint}). Only a read of the same kind tells
	 * whether the session still holds that snapshot ({@link sessionSnapshotHolds}).
	 */
	sourceFingerprintRead?: "text" | "chunks";
	/**
	 * With {@link LoadSessionOptions.digest}, on a storage that checks reads by what they covered
	 * ({@link SessionStorage.readStoredCover}): what this read covered, complete and of the size it parsed, which
	 * {@link sessionSnapshotHolds} compares with what the store holds when asked (a `"cover"` proof).
	 */
	sourceCover?: SessionReadCover;
	/**
	 * The revision of the session this read was of, where the storage names revisions
	 * ({@link SessionStorageStat.revision}): set by a caller that stated the path right before and right after the read
	 * and found the same revision both times.
	 */
	revision?: string;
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

/**
 * Parse session JSONL while stripping and folding the optional fixed title slot. `title` is the title a storage
 * keeps beside `content`, its stored bytes, and lays over their head for display
 * ({@link readStoredText}): the session's title in place of the stored slot's, as a read of the
 * display bytes takes it from their slot. The entries, the header first, are the stored ones.
 */
export function parseSessionContent(content: string, title?: SessionTitleUpdate): SessionLoadResult {
	const { body, slot: storedSlot } = splitTitleSlot(content);
	const slot = title ? slottedTitle(title) : storedSlot;
	let malformedRecords = 0;
	let rangedThrough = 0;
	let byteAt = Buffer.byteLength(content, "utf8") - Buffer.byteLength(body, "utf8");
	let previousLine: { start: number; end: number; range: StoredSessionLine } | undefined;
	const entries = parseJsonlLenient<RawFileEntry>(body, {
		onMalformedRecord: () => {
			malformedRecords++;
		},
		onRecord: (entry, start, end) => {
			if (typeof entry !== "object" || entry === null) return;
			const lineStart = body.lastIndexOf("\n", start - 1) + 1;
			const newline = body.indexOf("\n", end);
			const lineEnd = newline === -1 ? body.length : newline + 1;
			if (lineStart < rangedThrough) {
				if (previousLine?.start === lineStart && previousLine.end === lineEnd) {
					rememberStoredSessionLine(entry as FileEntry, previousLine.range);
				}
				return;
			}
			byteAt += Buffer.byteLength(body.slice(rangedThrough, lineStart), "utf8");
			const line = body.slice(lineStart, lineEnd);
			const range = withLineDigest({ start: byteAt, bytes: Buffer.byteLength(line, "utf8") }, line);
			rememberStoredSessionLine(entry as FileEntry, range);
			previousLine = { start: lineStart, end: lineEnd, range };
			rangedThrough = lineEnd;
			byteAt += range.bytes;
		},
	}) as FileEntry[];
	applyTitleSlot(entries[0], slot);
	return {
		entries,
		titleSlot: slot,
		malformedRecords,
		sourceSize: Buffer.byteLength(content, "utf8"),
		endsWithLineEnd: content.length > 0 ? content.endsWith("\n") : undefined,
		invalidHeader: entries.length > 0 ? !isValidSessionHeader(entries[0]) : malformedRecords > 0,
	};
}

/** Upper bound on the bytes read to find a header: real headers (and the title slot before them) are far smaller. */
const SESSION_HEADER_READ_LIMIT = 1024 * 1024;
/** First read; holds the title slot and any real header, so the full limit is read only for outliers. */
const SESSION_HEADER_FIRST_READ = 16 * 1024;
/**
 * The prefix {@link probeSessionFile} reads of a streamed transcript for its header: the 256-byte title slot and
 * an ordinary header fit, where a first page of the storage's chunks is a megabyte or more.
 */
const SESSION_HEADER_PROBE_BYTES = 4096;

/** {@link sessionHeaderIdFromPrefix} result when the window ends inside the first record. */
const HEADER_INCOMPLETE = Symbol("header-incomplete");

/**
 * The session id in `filePath`'s header, or `undefined` when the storage holds
 * nothing there or it does not start with a valid session header. A file
 * backend reads {@link SESSION_HEADER_FIRST_READ} bytes, and up to
 * {@link SESSION_HEADER_READ_LIMIT} only when the first record runs past them;
 * a key-indexed backend reads the same prefix window through the storage, as
 * stored ({@link SessionStorage.readStoredSlices}): the header a load adopts
 * ({@link loadSessionFile}), not one a title laid over the head shows.
 */
export async function readSessionHeaderId(
	filePath: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<string | undefined> {
	try {
		if (!(storage instanceof FileSessionStorage)) {
			const [prefix] = await readStoredSlices(storage, filePath, SESSION_HEADER_READ_LIMIT, 0);
			const id = sessionHeaderIdFromPrefix(new TextEncoder().encode(prefix), true);
			return id === HEADER_INCOMPLETE ? undefined : id;
		}
		const id = await peekFile(filePath, SESSION_HEADER_FIRST_READ, prefix =>
			sessionHeaderIdFromPrefix(prefix, prefix.length < SESSION_HEADER_FIRST_READ),
		);
		if (id !== HEADER_INCOMPLETE) return id;
		const full = await peekFile(filePath, SESSION_HEADER_READ_LIMIT, prefix =>
			sessionHeaderIdFromPrefix(prefix, true),
		);
		return full === HEADER_INCOMPLETE ? undefined : full;
	} catch (err) {
		if (isEnoent(err) || isEnotdir(err) || isEisdir(err)) return undefined;
		throw err;
	}
}

/**
 * The header id from a file's leading bytes, past the optional title slot
 * line. Parses only the first record, which may span lines (a pretty-printed
 * header). {@link HEADER_INCOMPLETE} when that record runs past `prefix` and
 * `final` is false (more of the file can be read).
 */
function sessionHeaderIdFromPrefix(prefix: Uint8Array, final: boolean): string | undefined | typeof HEADER_INCOMPLETE {
	const first = firstRecordFromPrefix(prefix, final);
	if (first === HEADER_INCOMPLETE) return first;
	return isValidSessionHeader(first.entry) ? first.entry.id : undefined;
}

/**
 * The first record of a file's leading bytes and the title slot before it,
 * if the first line is one. Parses only that record, which may span lines (a
 * pretty-printed header); `entry` is undefined when the first record is no
 * JSON object. {@link HEADER_INCOMPLETE} when that record runs past `prefix`
 * and `final` is false (more of the file can be read).
 */
function firstRecordFromPrefix(
	prefix: Uint8Array,
	final: boolean,
): { entry: FileEntry | undefined; slot: SessionTitleUpdate | undefined } | typeof HEADER_INCOMPLETE {
	let records = prefix;
	let slot: SessionTitleUpdate | undefined;
	const newline = prefix.indexOf(0x0a);
	if (newline !== -1) {
		const firstLine = new TextDecoder().decode(prefix.subarray(0, newline)).trim();
		const slotEntry = firstLine ? parseTitleSlotLine(firstLine) : undefined;
		if (slotEntry) {
			slot = titleUpdateFromSlot(slotEntry);
			records = prefix.subarray(newline + 1);
		}
	}
	// Like the full parser, skip blank lines (and other JSON whitespace) before the first record.
	let start = 0;
	while (start < records.length) {
		const byte = records[start];
		if (byte !== 0x20 && byte !== 0x0a && byte !== 0x0d && byte !== 0x09) break;
		start++;
	}
	records = records.subarray(start);
	if (records.length === 0) return final ? { entry: undefined, slot } : HEADER_INCOMPLETE;
	// A header is an object; anything else is not a session file.
	if (records[0] !== 0x7b) return { entry: undefined, slot };
	const text = new TextDecoder().decode(records);
	const end = jsonContainerEnd(text, 0);
	if (end === -1) return final ? { entry: undefined, slot } : HEADER_INCOMPLETE;
	return { entry: tryParseJson<FileEntry>(text.slice(0, end)) ?? undefined, slot };
}

/**
 * Bytes from the end a resume's first suffix window reads ({@link visitSessionSuffix}); each later pass reads
 * {@link SESSION_TAIL_WINDOW_GROWTH} times the one before.
 */
export const SESSION_TAIL_FIRST_WINDOW_BYTES = 512 * 1024;
/** How much larger each suffix window of a resume is than the one before. */
export const SESSION_TAIL_WINDOW_GROWTH = 4;

/**
 * Whether a resume may read the session at `filePath`, of `size` bytes, from its newest compaction on
 * (`SessionManager.open`'s partial read): the storage reads one revision's head with the bytes from an offset
 * ({@link SessionStorage.readChunksWithHead}: file, SQL and Redis storage; not memory storage) and reads in chunks
 * and ranges for the entries before the cut, the path is no archived `.jsonl.gz` copy, and the first suffix window
 * starts no earlier than half the session.
 */
export function canReadSessionTail(storage: SessionStorage, filePath: string, size: number): boolean {
	return (
		storage.readChunksWithHead !== undefined &&
		storage.readChunks !== undefined &&
		storage.readBytesRange !== undefined &&
		!isArchivedSessionPath(filePath) &&
		size >= 2 * SESSION_TAIL_FIRST_WINDOW_BYTES
	);
}

/**
 * How a load's parse takes a record whose line starts with a byte-order mark (U+FEFF). `"skipped"`: as the
 * whole-text parse ({@link parseSessionContent}) takes it, a malformed record wherever it is: Bun's JSONL parse of
 * text never drops a mark. `"streamed"`: as the stream parse ({@link visitEntriesFromFileStream}) takes it, by where
 * its line falls: Bun's JSONL parse of bytes drops a mark only at the start of the bytes it is given, so the stream
 * parse reads the record, the mark dropped, where its line starts one of the parse's inputs (the line a chunk of the
 * read ends in, the line after a malformed one, the next line of a recovery window), and skips it as malformed
 * anywhere else. Which lines start an input follows the chunks of the read and the records before them.
 */
export type MarkedRecords = "streamed" | "skipped";

/**
 * The {@link MarkedRecords} of a full load of the transcript at `filePath`, of `size` bytes (the whole transcript's),
 * from `storage`: `"streamed"` where that load streams it, else `"skipped"`. A resume's read of the entries before a
 * compaction's cut takes such records as the full load of the whole would, under `"streamed"` from the chunks that
 * load reads. Its suffix windows cannot tell where the full load's inputs start, so they count every marked line
 * malformed ({@link visitSessionSuffix}) and the session is read whole.
 */
export function fullLoadMarkedRecords(storage: SessionStorage, filePath: string, size: number): MarkedRecords {
	return shouldStreamEntries(storage, filePath, size) ? "streamed" : "skipped";
}

/** Whether `bytes` start with the UTF-8 byte-order mark. */
function startsWithByteOrderMark(bytes: Uint8Array): boolean {
	return bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

/** A session header and the title slot before it, read from the session's first bytes ({@link readSessionHead}). */
export interface SessionHead {
	header: SessionHeader;
	titleSlot: SessionTitleUpdate | undefined;
}

/**
 * The header a load of the session at `filePath`, of `size` bytes, adopts, with the title slot folded in, and that
 * slot, from the first {@link SESSION_HEADER_PROBE_BYTES} of its bytes as that load adopts them and the title the
 * storage keeps beside them, from one read ({@link readAdoptionSlices}: the stored bytes on a key-indexed store, no
 * title laid over them, and on file storage bytes adoption-equivalent to the stored ones): no title laid over the
 * head can hide the header the load adopts, or show another. The lines those bytes end are parsed by the parse the
 * load runs ({@link headOfLines}), the stream parse for a transcript {@link shouldStreamEntries} streams, else the
 * whole-text parse, so a title slot of any size, a byte-order mark and a blank first line read as the load reads
 * them. Undefined, for the load to read the header itself, when those lines hold no whole valid header, or a
 * malformed record before it, or, under the whole-text parse, after it among them. A missing path rejects as the
 * storage's read does.
 */
export async function readSessionHead(
	filePath: string,
	storage: SessionStorage,
	size: number,
): Promise<SessionHead | undefined> {
	const [prefix, , title] = await readAdoptionSlices(storage, filePath, SESSION_HEADER_PROBE_BYTES, 0, size);
	// The transcript goes on past these bytes, so only the lines they end are whole.
	const lines = prefix.slice(0, prefix.lastIndexOf("\n") + 1);
	const head = headOfLines(lines, title, shouldStreamEntries(storage, filePath, size));
	return head && isValidSessionHeader(head.header) ? { header: head.header, titleSlot: head.titleSlot } : undefined;
}

/**
 * The first record and the title slot a load's parse reads from `lines`, whole lines of a transcript's stored head,
 * with `title`, the title its storage keeps beside them (as a load's start record gives it): the stream parse
 * ({@link visitEntriesFromChunksSync}, the parse of {@link visitEntriesFromFileStream}) when `streamed`, else
 * {@link parseSessionContent}. Undefined when the lines hold no record, or a malformed record comes before the first
 * one, which a load would then take from a later line; under the whole-text parse also when one comes after it, as
 * that parse counts every line, where the stream parse stops at its first record.
 */
function headOfLines(
	lines: string,
	title: SessionTitleUpdate | undefined,
	streamed: boolean,
): { header: FileEntry; titleSlot: SessionTitleUpdate | undefined } | undefined {
	if (!lines) return undefined;
	if (!streamed) {
		const loaded = parseSessionContent(lines, title);
		const [header] = loaded.entries;
		return header && loaded.malformedRecords === 0 ? { header, titleSlot: loaded.titleSlot } : undefined;
	}
	const read: { header?: FileEntry; skipped: number } = { skipped: 0 };
	// The parse stops at its first record: whatever it skipped came before it.
	const titleSlot = visitEntriesFromChunksSync(
		[new TextEncoder().encode(lines)],
		entry => {
			read.header = entry;
			return false;
		},
		{
			title,
			onMalformedRecord: () => {
				read.skipped++;
			},
		},
	);
	return read.header && read.skipped === 0 ? { header: read.header, titleSlot } : undefined;
}

/** What {@link visitSessionSuffix} read besides the records it visited. */
export interface SessionSuffixVisit {
	/** The session's size as the read observed it: where its last byte ends. */
	size: number;
	/** Lines after the first that held no JSON object. */
	malformedRecords: number;
	/** Start byte of the proof range, including the byte before the requested line window. */
	from: number;
	/**
	 * SHA-256 of the raw bytes in `[from, size)`, for a later snapshot proof: the proof of a cut read where its storage
	 * names no revision ({@link SessionCutVisit.proof}), and on every storage the window a later read of the entries
	 * before a resume's cut checks the session still holds when the full parse recovers them (`SessionHistory.basis`
	 * in session-manager.ts), whatever was appended since.
	 */
	sha256: string;
	/** Whether the last byte read is a line end; unset when the read gave no byte. */
	endsWithLineEnd?: boolean;
}

/**
 * Visit the records of the session at `filePath` whose lines start at byte `from` or later, each with the byte
 * offset its line starts at, in file order, from one chunked read ({@link SessionStorage.readChunks}) to the end:
 * the read a storage checks against a full rewrite that replaced the session meanwhile
 * (`SessionReadConflictError`), as every chunked read. The line `from` falls inside is not visited, nor are blank
 * lines; a last line without a newline is. A line that starts with a byte-order mark counts as malformed: whether the
 * full load of the whole session reads it depends on where its line falls in that load ({@link MarkedRecords}), which
 * a read of the suffix cannot tell, so a resume reads the session whole. Returns the raw window's byte range and
 * SHA-256 as snapshot evidence.
 * A path removed after bytes were read rejects with `SessionReadConflictError`; a missing one with ENOENT.
 */
export async function visitSessionSuffix(
	filePath: string,
	storage: SessionStorage,
	from: number,
	visit: (entry: FileEntry, offset: number) => void,
): Promise<SessionSuffixVisit> {
	if (!storage.readChunks) throw new Error("visitSessionSuffix: the storage cannot read from an offset");
	// From the byte before `from`: a line that starts at `from` follows the newline there, and is visited.
	const start = Math.max(0, from - 1);
	return visitSuffixChunks(filePath, storage.readChunks(filePath, start), start, visit);
}

/** {@link visitSessionSuffix} of `chunks`, the session's bytes from byte `start`, the byte before the window. */
async function visitSuffixChunks(
	filePath: string,
	chunks: AsyncIterable<Uint8Array>,
	start: number,
	visit: (entry: FileEntry, offset: number) => void,
): Promise<SessionSuffixVisit> {
	const lines = new ConcatSink();
	const decoder = new TextDecoder();
	let position = start;
	let skipping = start > 0;
	let size = start;
	let malformedRecords = 0;
	const hasher = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM);
	let last: number | undefined;
	const take = (line: Uint8Array, offset: number, terminated = true): void => {
		if (!hasPayload(line, 0, line.length)) return;
		if (startsWithByteOrderMark(line)) {
			malformedRecords++;
			return;
		}
		const entry = tryParseJson<FileEntry>(decoder.decode(line));
		if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
			malformedRecords++;
			return;
		}
		rememberStoredSessionLine(
			entry,
			withLineDigest(
				{ start: offset, bytes: line.byteLength + (terminated ? 1 : 0) },
				terminated ? Buffer.concat([line, LINE_FEED]) : line,
			),
		);
		visit(entry, offset);
	};
	try {
		for await (const chunk of chunks) {
			size += chunk.byteLength;
			hasher.update(chunk);
			if (chunk.byteLength > 0) last = chunk[chunk.byteLength - 1];
			for (const line of lines.appendAndFlushLines(chunk)) {
				const offset = position;
				position += line.byteLength + 1;
				if (skipping) {
					skipping = false;
					continue;
				}
				take(line, offset);
			}
		}
	} catch (err) {
		throwIfReadCutShort(err, filePath, size - start);
		throw err;
	}
	const rest = lines.flush();
	if (rest && !skipping) take(rest, position, false);
	return {
		size,
		malformedRecords,
		from: start,
		sha256: hasher.digest("hex"),
		endsWithLineEnd: last === undefined ? undefined : last === 0x0a,
	};
}

/** What {@link readSessionCut} read: the suffix, with the head and the revision of the session it came from. */
export interface SessionCutVisit extends SessionSuffixVisit {
	/** The header and title slot the revision's head gives a load, as {@link readSessionHead} reads them, if any. */
	head: SessionHead | undefined;
	/** The revision read, where the storage names revisions ({@link SessionStorageStat.revision}). */
	revision: string | undefined;
	/**
	 * What tells whether a store that names no revision still holds what this read read ({@link sessionSnapshotHolds}):
	 * what the read covered, on a storage that checks that ({@link SessionStorage.readStoredCover}), else the read's
	 * own head and bytes. Undefined for a read of a revision the storage names on a storage that does not check
	 * covers: the revision binds it, and the caller compares the revision the path holds instead.
	 */
	proof: (SessionSnapshotProof & { kind: "cut" | "cover" }) | undefined;
}

/**
 * {@link visitSessionSuffix} of one revision of the session at `filePath`, with that revision's head: one
 * {@link SessionStorage.readChunksWithHead}, whose start record gives the head and whose bytes give the suffix, so
 * the header a resume adopts and the entries it reads are one revision's bytes, whatever replaces the session
 * meanwhile. The head's lines are taken as {@link readSessionHead} takes the bytes it reads ({@link adoptedHead}).
 * Undefined, for the caller to read the session whole, where the storage gives no head (a backend that cannot) or
 * the read fails before its start record (a path removed since the caller found it, which the whole load's
 * missing-file rules then judge); a conflict (`SessionReadConflictError`) rejects, for the caller to read again.
 */
export async function readSessionCut(
	filePath: string,
	storage: SessionStorage,
	from: number,
	visit: (entry: FileEntry, offset: number) => void,
): Promise<SessionCutVisit | undefined> {
	if (!storage.readChunksWithHead) return undefined;
	const start = Math.max(0, from - 1);
	let chunks: AsyncIterator<SessionStorageChunk>;
	let first: IteratorResult<SessionStorageChunk>;
	try {
		chunks = storage.readChunksWithHead(filePath, start, SESSION_HEADER_PROBE_BYTES)[Symbol.asyncIterator]();
		first = await chunks.next();
	} catch (err) {
		if (err instanceof SessionReadConflictError) throw err;
		return undefined;
	}
	const record = first.done ? undefined : first.value;
	if (record === undefined || record instanceof Uint8Array || record.head === undefined) {
		await chunks.return?.();
		return undefined;
	}
	const suffix = await visitSuffixChunks(filePath, bytesAfterStart(chunks), start, visit);
	const cover = provedCover(storage, record.cover, suffix.size);
	return {
		...suffix,
		// The size of the revision read: the suffix's size is where its last byte ends, the `start` bytes before it
		// counted, so the head is judged by the parse the load of a session of that size runs.
		head: adoptedHead(storage, filePath, suffix.size, record.head, record.title),
		revision: record.revision,
		proof: cover
			? { kind: "cover", cover }
			: record.revision !== undefined
				? undefined
				: {
						kind: "cut",
						from: suffix.from,
						size: suffix.size,
						sha256: suffix.sha256,
						head: cutHeadDigest(record.head, record.title),
					},
	};
}

/**
 * `cover`, what a read that parsed `size` bytes of a session on `storage` covered, as the proof of that read: only a
 * complete one of that size, on a storage that can tell whether it still holds it
 * ({@link SessionStorage.readStoredCover}).
 */
function provedCover(
	storage: SessionStorage,
	cover: SessionReadCover | undefined,
	size: number,
): SessionReadCover | undefined {
	return cover?.complete && cover.size === size && storage.readStoredCover ? cover : undefined;
}

/** The stored bytes of a chunked read whose start record was taken already; the read closes with this one. */
async function* bytesAfterStart(chunks: AsyncIterator<SessionStorageChunk>): AsyncGenerator<Uint8Array> {
	let ended = false;
	try {
		for (let next = await chunks.next(); !next.done; next = await chunks.next()) {
			if (next.value instanceof Uint8Array) yield next.value;
		}
		ended = true;
	} finally {
		if (!ended) await chunks.return?.();
	}
}

/**
 * The header and title slot a load of the session at `filePath`, of `size` bytes, adopts from `raw`, its first
 * stored bytes, with `title`, the title its storage keeps beside them: the head {@link readAdoptionSlices} gives
 * read from those bytes rather than read again, then parsed as {@link readSessionHead} parses it. On file storage
 * the display view drops one byte-order mark, a second one stays as the physical head's, and a streamed load's
 * blank first line reads the bytes as stored; on other storage the bytes as stored, with the title beside them.
 */
function adoptedHead(
	storage: SessionStorage,
	filePath: string,
	size: number,
	raw: Uint8Array,
	title: SessionStorageReadTitle,
): SessionHead | undefined {
	const streamed = shouldStreamEntries(storage, filePath, size);
	const stored = new TextDecoder("utf-8", { ignoreBOM: true }).decode(raw);
	let prefix = stored;
	let beside = title;
	if (storage instanceof FileSessionStorage) {
		// File storage keeps its title in the transcript itself.
		beside = undefined;
		const display = new TextDecoder().decode(raw);
		const newline = display.indexOf("\n");
		const blankFirstLine = streamed && newline !== -1 && !display.slice(0, newline).trim();
		prefix = display.startsWith("\uFEFF") ? `\uFEFF${display}` : blankFirstLine ? stored : display;
	}
	// The transcript goes on past these bytes, so only the lines they end are whole.
	const lines = prefix.slice(0, prefix.lastIndexOf("\n") + 1);
	const head = headOfLines(lines, beside, streamed);
	return head && isValidSessionHeader(head.header) ? { header: head.header, titleSlot: head.titleSlot } : undefined;
}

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

/** The header {@link sessionHeaderAdoption} adopts, without its title slot. */
export async function adoptedSessionHeader(
	filePath: string,
	storage: SessionStorage,
	size: number,
	head: string,
	headBytes: number,
): Promise<SessionHeader | undefined> {
	return (await sessionHeaderAdoption(filePath, storage, size, head, headBytes)).header;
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
 * The transcript's display bytes, as chunks: the storage's own chunks where
 * it has `readChunks`, and otherwise its whole text as one chunk.
 * A missing transcript raises ENOENT.
 */
export async function* transcriptByteChunks(filePath: string, storage: SessionStorage): AsyncGenerator<Uint8Array> {
	if (storage.readChunks) {
		yield* storage.readChunks(filePath);
		return;
	}
	yield new TextEncoder().encode(await storage.readText(filePath));
}

/**
 * The transcript's bytes for a load, from one read: as stored, after a start
 * record with the title the storage lays over their head for display
 * ({@link SessionStorage.readChunks} with the `"stored"` view, else
 * {@link readStoredText}); on a storage that lays no title, as
 * {@link transcriptByteChunks} gives them. So a load reads the header the id
 * rows read, and a title over the head is presentation, not a header. With
 * `maxBytes`, a storage with `readChunks` yields at most that many stored
 * bytes, and fetches past them only as {@link SessionStorage.readChunks}
 * says; one without it reads the whole text, so a caller that needs the
 * bound caps what it parses too ({@link VisitEntriesFromFileStreamOptions.maxBytes}).
 */
export async function* storedTranscriptChunks(
	filePath: string,
	storage: SessionStorage,
	maxBytes?: number,
): AsyncGenerator<SessionStorageChunk> {
	if (storage.readChunks) {
		yield* storage.readChunks(filePath, 0, "stored", maxBytes);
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
 * The lenient JSONL parse of a transcript's bytes behind
 * {@link visitEntriesFromFileStream} and {@link visitEntriesFromChunksSync}.
 * Bytes, not text: a multibyte UTF-8 sequence straddling a chunk boundary
 * stays intact, and Bun.JSONL.parseChunk takes typed arrays directly. Only the
 * unconsumed remainder is held (≤ one record + a chunk), so the ≥8MiB memory
 * guard holds — the file is never fully loaded. A record whose line starts
 * with a byte-order mark is taken as {@link MarkedRecords} says: by default
 * by where its line falls among the inputs parseChunk is given, else skipped.
 */
class TranscriptRecordParser {
	titleSlot: SessionTitleUpdate | undefined;
	/** Valid and malformed records consumed; the visitor counts the valid ones it accepts. */
	recordsSeen = 0;
	/** Set to stop the parse: the visitor declined an entry, or the record cap was reached. */
	stopped = false;
	readonly #maxRecords: number;
	readonly #onMalformedRecord: (() => void) | undefined;
	readonly #onMarkedRecord: (() => void) | undefined;
	readonly #skipsMarkedRecords: boolean;
	readonly #sink = new ConcatSink();
	readonly #decoder = new TextDecoder();
	#sawFirstLine = false;
	#sawFirstEntry = false;
	#bytesReceived = 0;
	#bytesConsumed = 0;

	constructor(
		maxRecords: number,
		options: Pick<VisitEntriesFromFileStreamOptions, "onMalformedRecord" | "onMarkedRecord" | "markedRecords">,
	) {
		this.#maxRecords = maxRecords;
		this.#onMalformedRecord = options.onMalformedRecord;
		this.#onMarkedRecord = options.onMarkedRecord;
		this.#skipsMarkedRecords = options.markedRecords === "skipped";
	}

	append(chunk: Uint8Array): void {
		this.#bytesReceived += chunk.byteLength;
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
		this.#bytesConsumed += newline + 1;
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
		// parseChunk costs time proportional to its whole input even when it stops at
		// the first bad line, so recovering line by line over the full buffer is
		// quadratic. After a malformed record, parse a newline-cut window that grows
		// while the input keeps parsing and resets on the next error.
		let window = Number.POSITIVE_INFINITY;
		// A marked line is met at the start of an input, or where parseChunk fails on it inside one: heard once.
		let markedAt = -1;
		const noteMarked = (at: number): void => {
			if (at === markedAt) return;
			markedAt = at;
			this.#onMarkedRecord?.();
		};
		try {
			while (buffer.length > 0 && !this.stopped) {
				if (this.recordsSeen >= this.#maxRecords) {
					this.stopped = true;
					break;
				}
				if (startsWithByteOrderMark(buffer)) {
					noteMarked(consumed);
					// At the start of the input parseChunk drops the mark and reads the record, where the whole-text
					// parse's rule skips it. The first record is the header, which the head read judges by the full
					// load's own parse.
					if (this.#skipsMarkedRecords && this.#sawFirstEntry) {
						const nextNewline = buffer.indexOf(0x0a);
						if (hasPayload(buffer, BYTE_ORDER_MARK_BYTES, nextNewline)) this.#onMalformedRecord?.();
						this.recordsSeen++;
						advance(nextNewline + 1);
						window = RECOVERY_PARSE_WINDOW;
						continue;
					}
				}
				let input = buffer;
				if (window < buffer.length) {
					const cut = buffer.indexOf(0x0a, window - 1);
					if (cut !== -1) input = buffer.subarray(0, cut + 1);
				}
				const partial = input.length < buffer.length;
				const { values, error, read, done } = Bun.JSONL.parseChunk(input);
				visitJsonlValueRanges(input, values, 0, (value, start, end) => {
					if (typeof value !== "object" || value === null) return;
					const lineStart = start === 0 ? 0 : input.lastIndexOf(0x0a, start - 1) + 1;
					const newline = input.indexOf(0x0a, end);
					const lineEnd = newline === -1 ? input.length : newline + 1;
					const from = this.#bytesConsumed + consumed + lineStart;
					const to = Math.min(this.#bytesReceived, this.#bytesConsumed + consumed + lineEnd);
					rememberStoredSessionLine(
						value as FileEntry,
						withLineDigest({ start: from, bytes: to - from }, input.subarray(lineStart, lineStart + (to - from))),
					);
				});
				for (const value of values) {
					if (this.recordsSeen >= this.#maxRecords) {
						this.stopped = true;
						break;
					}
					const entry = value as FileEntry;
					if (!this.#sawFirstEntry) {
						this.#sawFirstEntry = true;
						applyTitleSlot(entry, this.titleSlot);
					}
					yield entry;
					if (this.stopped) break;
				}
				if (this.stopped) break;
				if (error) {
					// Malformed record: skip past the next newline and continue. A marked line inside the input is one.
					const nextNewline = buffer.indexOf(0x0a, read);
					if (nextNewline === -1) break; // rest of the bad line not yet received
					const marked = startsWithByteOrderMark(buffer.subarray(read));
					if (marked) noteMarked(consumed + read);
					// The whole-text parse counts a marked line malformed only when more than whitespace follows the mark.
					const from = marked && this.#skipsMarkedRecords ? read + BYTE_ORDER_MARK_BYTES : read;
					if (hasPayload(buffer, from, nextNewline)) this.#onMalformedRecord?.();
					this.recordsSeen++;
					advance(nextNewline + 1);
					window = RECOVERY_PARSE_WINDOW;
					if (this.recordsSeen >= this.#maxRecords) {
						this.stopped = true;
						break;
					}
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
		} finally {
			this.#sink.consume(consumed);
			this.#bytesConsumed += consumed;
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
	observeSessionRead("visitEntriesFromFileStream", filePath);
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
		await Bun.sleep(0);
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
		}
	};

	try {
		// Capped by hand, not with `file.slice(0, maxBytes)`: on Bun 1.3.14 a slice's
		// stream over a file that continues past the slice either stays pending after
		// delivering its bytes (macOS) or ignores the bound and streams the whole
		// file (Windows).
		let unread = maxBytes;
		const chunks: AsyncIterable<SessionStorageChunk> =
			options.chunks ?? storedTranscriptChunks(filePath, options.storage ?? defaultSessionStorage());
		// The bytes `onChunk` gets: those a read without the stored view gives in place of each item.
		const shown = options.onChunk ? titledBytes(0) : undefined;
		for await (const item of chunks) {
			if (!(item instanceof Uint8Array)) {
				options.onStart?.(item);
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
	options: Pick<
		VisitEntriesFromFileStreamOptions,
		"onMalformedRecord" | "onChunk" | "onStoredChunk" | "markedRecords"
	> & {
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
 * ENOENT after bytes were read raises `SessionReadConflictError` (see
 * {@link throwIfReadCutShort}), which {@link loadSessionFile} answers by
 * reading again from the start, never returning the prefix read.
 */
export async function loadEntriesFromFileStream(
	filePath: string,
	options?: Pick<LoadSessionOptions, "throwIfMissing" | "digest" | "storage"> &
		Pick<VisitEntriesFromFileStreamOptions, "chunks">,
): Promise<SessionLoadResult> {
	observeSessionRead("loadEntriesFromFileStream", filePath);
	const entries: FileEntry[] = [];
	let malformedRecords = 0;
	let bytesConsumed = 0;
	let lastStored: number | undefined;
	// The stored bytes' digest, and the display bytes' once the read's start record lays a title slot over their head
	// (`onChunk` gets that slot before any stored byte); without one the display bytes are the stored bytes, hashed
	// once (see {@link snapshotFingerprint}).
	const digests: { stored: Bun.CryptoHasher; display?: Bun.CryptoHasher } | undefined = options?.digest
		? { stored: new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM) }
		: undefined;
	let storedSeen = false;
	let titleSlot: SessionTitleUpdate | undefined;
	// What the stored read covered, from its start record (SessionStorageChunksStart.cover).
	let cover: SessionReadCover | undefined;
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
				onStart: start => {
					cover = start.cover;
				},
				onStoredChunk: chunk => {
					storedSeen = true;
					bytesConsumed += chunk.byteLength;
					if (chunk.byteLength > 0) lastStored = chunk[chunk.byteLength - 1];
					digests?.stored.update(chunk);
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
		throwIfReadCutShort(err, filePath, bytesConsumed);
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
		endsWithLineEnd: lastStored === undefined ? undefined : lastStored === 0x0a,
		sourceDigest,
		sourceFingerprint,
		sourceFingerprintRead: sourceFingerprint === undefined ? undefined : "chunks",
		sourceCover: digests ? provedCover(options?.storage ?? defaultSessionStorage(), cover, bytesConsumed) : undefined,
		invalidHeader: entries.length > 0 ? !isValidSessionHeader(entries[0]) : malformedRecords > 0,
	};
}
/**
 * ENOENT from a streamed read that had already read `bytesRead` bytes means a
 * delete or replacement cut it short: throw `SessionReadConflictError`, so the
 * caller reads again from the start instead of keeping the prefix or reading
 * the path as missing.
 */
function throwIfReadCutShort(err: unknown, filePath: string, bytesRead: number): void {
	if (bytesRead > 0 && isEnoent(err)) throw new SessionReadConflictError(filePath);
}
/** Exported for compaction.test.ts */
export function parseSessionEntries(content: string): FileEntry[] {
	return parseSessionContent(content).entries;
}
/**
 * A transcript of {@link STREAM_LOAD_THRESHOLD_BYTES} or more is streamed from any storage that can stream it.
 * The streaming path reads raw bytes straight off the file, so an archived
 * (gzipped) transcript always takes the whole-text path, which inflates it.
 */
function shouldStreamEntries(storage: SessionStorage, filePath: string, size: number): boolean {
	return storage.readChunks !== undefined && size >= STREAM_LOAD_THRESHOLD_BYTES && !isArchivedSessionPath(filePath);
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
	if (isArchivedSessionPath(filePath)) {
		// An archived (gzipped) transcript loads through `readText`, which inflates it.
		hasher.update(await storage.readText(filePath));
	} else {
		for await (const chunk of transcriptByteChunks(filePath, storage)) hasher.update(chunk);
	}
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
		const hex = await hashTranscriptPass(filePath, storage);
		return snapshotFingerprint(hex, hex);
	}
	const hasher = new SessionSnapshotHasher();
	for await (const item of storedTranscriptChunks(filePath, storage)) hasher.update(item);
	return hasher.digest();
}

/**
 * The {@link snapshotFingerprint} of one whole-text read of a session (`text`, decoded from its stored bytes, with
 * `title`, the title the storage keeps beside them): of the text, and of the text with that title laid over its head.
 */
function textFingerprint(text: string, title: SessionStorageReadTitle): { fingerprint: string; display: string } {
	const stored = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM).update(text).digest("hex");
	const display = title
		? new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM).update(overlayTitleSlotContent(text, title)).digest("hex")
		: stored;
	return { fingerprint: snapshotFingerprint(stored, display), display };
}

/**
 * What tells whether a store that names no revision ({@link SessionStorageStat.revision}) still holds the snapshot
 * of a session one read read ({@link sessionSnapshotHolds}). `"cover"`: a read on a storage that checks reads by what
 * they covered ({@link SessionStorage.readStoredCover}), by its size, its title and the digest of each stored unit it
 * covered, as its client computed them from the bytes it read ({@link SessionReadCover}). `"cut"`: a read from a
 * compaction's cut ({@link readSessionCut}) on another storage, by the digest of the head and title its start record
 * gave ({@link cutHeadDigest}) and by the size and SHA-256 of its bytes from `from` on. `"text"` and `"chunks"`: a
 * whole read on another storage, by the {@link SessionLoadResult.sourceFingerprint} of the read of that kind.
 */
export type SessionSnapshotProof =
	| { kind: "cover"; cover: SessionReadCover }
	| { kind: "cut"; from: number; size: number; sha256: string; head: string }
	| { kind: "text"; fingerprint: string }
	| { kind: "chunks"; fingerprint: string };

/**
 * The digest of a cut read's start record: the session's first bytes it gave and the title the storage keeps beside
 * them, which is where a title lives on a store that lays it over the head, and what a title write changes there.
 */
function cutHeadDigest(head: Uint8Array, title: SessionStorageReadTitle): string {
	return new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM)
		.update(JSON.stringify([title?.title ?? null, title?.source ?? null, title?.updatedAt ?? null]))
		.update(head)
		.digest("hex");
}

/**
 * Whether the session at `filePath` still holds the snapshot `proof` names. A `"cover"` proof asks the store what it
 * holds now for the same read ({@link SessionStorage.readStoredCover}: one statement or script, whose server digests
 * the stored units, so none of the session's bytes cross a wire), and the session holds the snapshot exactly where
 * the size, the title and every unit's digest are the ones the read computed. This compare is the one place a
 * store's revision (the SQL revision design's, which every write changes) takes the place of the cover. Any other
 * proof is checked by one more read of the kind that took it, on the machine that holds the store: for a cut, one
 * more {@link SessionStorage.readChunksWithHead} from the same byte, whose head and title, size and bytes must be
 * the ones the cut read gave; for a whole read, one more whole read of its kind, whose fingerprint must be the one
 * the load took. False for a session gone, cut short or rewritten during this read (`SessionReadConflictError`);
 * another error rejects.
 */
export async function sessionSnapshotHolds(
	filePath: string,
	storage: SessionStorage,
	proof: SessionSnapshotProof,
): Promise<boolean> {
	try {
		if (proof.kind === "cover") {
			const read = proof.cover;
			const byRevision = read.items.some(item => item.kind === "v");
			const stored = await storage.readStoredCover?.(filePath, read.from, read.head, byRevision);
			return stored !== undefined && sameCover(read, stored);
		}
		if (proof.kind === "text") {
			const { text, title } = await readStoredText(storage, filePath);
			return textFingerprint(text, title).fingerprint === proof.fingerprint;
		}
		if (proof.kind === "chunks") return (await sessionSnapshotFingerprint(filePath, storage)) === proof.fingerprint;
		if (!storage.readChunksWithHead) return false;
		const hasher = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM);
		let size = proof.from;
		let head: string | undefined;
		for await (const item of storage.readChunksWithHead(filePath, proof.from, SESSION_HEADER_PROBE_BYTES)) {
			if (!(item instanceof Uint8Array)) {
				head = item.head ? cutHeadDigest(item.head, item.title) : undefined;
				continue;
			}
			size += item.byteLength;
			// A session grown past the size read holds bytes the read did not.
			if (size > proof.size) return false;
			hasher.update(item);
		}
		return head === proof.head && size === proof.size && hasher.digest("hex") === proof.sha256;
	} catch (err) {
		if (err instanceof SessionReadConflictError || isEnoent(err)) return false;
		throw err;
	}
}

/**
 * Whether `stored`, what a store holds of a session ({@link SessionStorage.readStoredCover}), is what a read covered
 * (`read`): the same size, the same title metadata, and the same items, each of the same kind and start with the
 * same digest, whatever order the store gave them in.
 */
function sameCover(read: SessionStoredCover, stored: SessionStoredCover): boolean {
	if (read.size !== stored.size || read.items.length !== stored.items.length) return false;
	if (
		read.title?.title !== stored.title?.title ||
		read.title?.source !== stored.title?.source ||
		read.title?.updatedAt !== stored.title?.updatedAt
	) {
		return false;
	}
	const key = (item: SessionCoverItem): string => `${item.kind}:${item.at}:${item.digest}`;
	const held = new Set(stored.items.map(key));
	return held.size === stored.items.length && read.items.every(item => held.has(key(item)));
}

/**
 * Parse a whole-text load once, retaining the digest and invalid-header policy of `loadSessionFile`: `text`, the
 * stored bytes, with `title`, the title the storage keeps beside them ({@link readStoredText}).
 */
function loadSessionText(
	read: SessionStorageFullRead,
	storage: SessionStorage,
	options?: LoadSessionOptions,
): { loaded: SessionLoadResult; sourceSize: number } {
	const { text, title } = read;
	// Parse and count the stored bytes, with the title the storage keeps beside them. The digest is that of the
	// display bytes, as `sessionContentDigest` reads them (a title can project a short stored transcript to a whole
	// 256-byte slot); the fingerprint covers the stored bytes too, as `sessionSnapshotFingerprint` reads them; what
	// the read covered, where the storage checks that, is what tells whether the store still holds them.
	const loaded = parseSessionContent(text, title);
	if (options?.digest) {
		const { fingerprint, display } = textFingerprint(text, title);
		loaded.sourceDigest = display;
		loaded.sourceFingerprint = fingerprint;
		loaded.sourceFingerprintRead = "text";
		loaded.sourceCover = provedCover(storage, read.cover, loaded.sourceSize ?? 0);
	}
	return {
		loaded: loaded.invalidHeader ? { ...loaded, entries: [] } : loaded,
		sourceSize: loaded.sourceSize ?? 0,
	};
}

async function loadWithKnownSize(
	filePath: string,
	storage: SessionStorage,
	size: number,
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
	if (shouldStreamEntries(storage, filePath, size)) {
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
	}
	read ??=
		options?.refresh && storage.readTextRefreshing
			? await storage.readTextRefreshing(filePath, "stored")
			: await readStoredText(storage, filePath);
	return loadSessionText(read, storage, options);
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
 * The entries are the file's lines, with records unapplied. A caller that
 * displays or sends them uses {@link applyRecordsForReader}.
 */
export async function loadSessionFile(
	filePath: string,
	storage: SessionStorage = defaultSessionStorage(),
	options: LoadSessionOptions = {},
): Promise<SessionLoadResult> {
	observeSessionRead("loadSessionFile", filePath);
	try {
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
	} catch (caught) {
		return { entries: [], ...(await missingSessionVisit(caught, filePath, storage, options)) };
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
	/** Whether the last byte read is a line end; unset when the read gave no byte. */
	endsWithLineEnd?: boolean;
	/** Non-empty session data without a valid leading session header: nothing was visited. */
	invalidHeader: boolean;
	/** With {@link LoadSessionOptions.digest}: the read's {@link SessionLoadResult.sourceFingerprint}. */
	sourceFingerprint?: string;
	/** With {@link LoadSessionOptions.digest}: the read's {@link SessionLoadResult.sourceFingerprintRead}. */
	sourceFingerprintRead?: "text" | "chunks";
	/** With {@link LoadSessionOptions.digest}: the read's {@link SessionLoadResult.sourceCover}. */
	sourceCover?: SessionReadCover;
}

/**
 * The visit of a session whose path could not be read, for
 * {@link loadSessionFile} and {@link visitSessionFile}: none for a missing
 * path, unless `throwIfMissing` asks for its error; any other error is thrown.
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
): SessionFileVisit {
	for (const entry of loaded.invalidHeader ? [] : loaded.entries) {
		if (visit(entry) === false) break;
	}
	return {
		titleSlot: loaded.titleSlot,
		malformedRecords: loaded.malformedRecords,
		sourceSize: loaded.sourceSize ?? null,
		endsWithLineEnd: loaded.endsWithLineEnd,
		invalidHeader: loaded.invalidHeader,
		sourceFingerprint: loaded.sourceFingerprint,
		sourceFingerprintRead: loaded.sourceFingerprintRead,
		sourceCover: loaded.sourceCover,
	};
}

/**
 * Visit a session's entries in file order, the header first, from any
 * storage. A transcript of 8 MiB or more streams from file storage or a
 * storage with `readChunks`, so it is never held whole; a smaller one is read
 * whole, as {@link loadSessionFile} reads it. Missing files and headers follow
 * {@link loadSessionFile}: a missing path visits nothing (or throws with
 * `throwIfMissing`), and a file whose first record is not a valid header
 * visits nothing. `visit` returning `false` stops the visit. With `options.digest` the visit reads every stored
 * byte, a file without a valid header too, for its fingerprint (see {@link SessionLoadResult.sourceFingerprint}).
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
			const { loaded, sourceSize } = loadSessionText(read, storage, options);
			return visitLoadedSession({ ...loaded, sourceSize }, visit);
		}
		size = Number.POSITIVE_INFINITY;
	}
	if (!shouldStreamEntries(storage, filePath, size))
		return visitLoadedSession(await loadSessionFile(filePath, storage, options), visit);

	let malformedRecords = 0;
	let sourceSize = 0;
	let lastStored: number | undefined;
	let sawEntry = false;
	let invalidHeader = false;
	let visitorError: { error: unknown } | undefined;
	// As loadEntriesFromFileStream digests a streamed read: the stored bytes, and the display bytes once a start
	// record lays a title over their head.
	const digests: { stored: Bun.CryptoHasher; display?: Bun.CryptoHasher } | undefined = options.digest
		? { stored: new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM) }
		: undefined;
	let storedSeen = false;
	// What the stored read covered, from its start record (SessionStorageChunksStart.cover).
	let cover: SessionReadCover | undefined;
	try {
		const titleSlot = await visitEntriesFromFileStream(
			filePath,
			entry => {
				if (invalidHeader) return true;
				if (!sawEntry) {
					sawEntry = true;
					if (!isValidSessionHeader(entry)) {
						invalidHeader = true;
						// A digest is of the whole snapshot: read on, visiting nothing.
						return digests !== undefined;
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
				onStart: start => {
					cover = start.cover;
				},
				onStoredChunk: chunk => {
					storedSeen = true;
					sourceSize += chunk.byteLength;
					if (chunk.byteLength > 0) lastStored = chunk[chunk.byteLength - 1];
					digests?.stored.update(chunk);
				},
				onChunk: digests
					? chunk => {
							if (!storedSeen) digests.display ??= new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM);
							digests.display?.update(chunk);
						}
					: undefined,
				chunks: options.refresh ? storage.readChunksRefreshing?.(filePath, "stored") : undefined,
			},
		);
		let sourceFingerprint: string | undefined;
		if (digests) {
			const stored = digests.stored.digest("hex");
			sourceFingerprint = snapshotFingerprint(stored, digests.display?.digest("hex") ?? stored);
		}
		return {
			titleSlot,
			malformedRecords,
			sourceSize,
			endsWithLineEnd: lastStored === undefined ? undefined : lastStored === 0x0a,
			invalidHeader: invalidHeader || (!sawEntry && malformedRecords > 0),
			sourceFingerprint,
			sourceFingerprintRead: sourceFingerprint === undefined ? undefined : "chunks",
			sourceCover: digests ? provedCover(storage, cover, sourceSize) : undefined,
		};
	} catch (caught) {
		if (visitorError) throw visitorError.error;
		throwIfReadCutShort(caught, filePath, sourceSize);
		return missingSessionVisit(caught, filePath, storage, options);
	}
}

/**
 * The header and title slot of the session at `filePath`, read the cheapest way: a
 * transcript {@link visitSessionFile} would read whole is loaded and returned
 * too, so a caller need not read it twice; of a streamed one only its first
 * {@link SESSION_HEADER_PROBE_BYTES} are read as a load adopts them
 * ({@link readSessionHead}, through {@link readAdoptionSlices}), which hold the
 * title slot and any ordinary header, with the title a storage lays over their
 * head, judged by the parse its load runs.
 * With `tail`, so is a transcript a resume may read from its newest compaction
 * on ({@link canReadSessionTail}), which that read then reads in part. A header
 * that is not whole and valid in them is read as the load reads it: streamed
 * from a transcript the load streams, which yields its header and slot alone,
 * read again from its start when a full rewrite or delete raced it
 * (`SessionReadConflictError`), and otherwise loaded whole and returned too,
 * since the partial read judges the same prefix and would leave that
 * transcript to a whole read as well. Missing files follow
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
	options: LoadSessionOptions & { tail?: boolean } = {},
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
			const { loaded, sourceSize } = loadSessionText(read, storage, options);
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
	if (size !== undefined && (streamed || (options.tail === true && canReadSessionTail(storage, filePath, size)))) {
		try {
			// The transcript is 1 MiB or more, so the prefix is never the whole of it.
			const head = await readSessionHead(filePath, storage, size);
			if (head) return { header: head.header, titleSlot: head.titleSlot, loaded: undefined };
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
				// Only the header is read, and returned: no digest of a snapshot this visit does not read whole.
				{ ...options, digest: false },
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
	await visitSessionFile(filePath, storage, visit, { throwIfMissing: true });
}

/** Deciding records may be outside the byte window that a journal reader will display. */
export async function readWithheldDecisions(filePath: string, storage: SessionStorage): Promise<CustomEntry[]> {
	const decisions: CustomEntry[] = [];
	if (storage.scanLines) {
		await storage.scanLines(filePath, line => {
			if (line.includes("fork_conflict") || line.includes("\\u")) {
				const entry = tryParseJson<FileEntry>(line);
				if (entry && isWithheldDecision(entry)) decisions.push(entry);
			}
			return false;
		});
		return decisions;
	}
	await visitEntriesFromFileStream(
		filePath,
		entry => {
			if (isWithheldDecision(entry)) decisions.push(entry);
		},
		{ storage, throwIfMissing: true },
	);
	return decisions;
}

interface TranscriptPage {
	fromByte: number;
	text: string;
}

/** Verify that this page's text also occurs in the stream supplying its decisions. */
function verifyTranscriptPage(filePath: string, page: TranscriptPage) {
	const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
	let skip = Math.max(0, page.fromByte);
	let matched = 0;

	function compare(decoded: string): void {
		const prefix = decoded.slice(0, page.text.length - matched);
		if (!page.text.startsWith(prefix, matched)) throw new SessionReadConflictError(filePath);
		matched += prefix.length;
	}

	return {
		onChunk(chunk: Uint8Array) {
			if (matched === page.text.length) return;
			const start = Math.min(skip, chunk.length);
			skip -= start;
			if (start < chunk.length) compare(decoder.decode(chunk.subarray(start), { stream: true }));
		},
		finish() {
			compare(decoder.decode());
			if (matched !== page.text.length) throw new SessionReadConflictError(filePath);
		},
	};
}

/** Match the identifiable records used by readers whose slices may omit or overlay the title slot. */
function verifyTranscriptRecords(filePath: string, records: readonly FileEntry[]) {
	const pending = new Map<string, Set<string>>();
	for (const entry of records) {
		if (entry.type === "session" || typeof entry.id !== "string") continue;
		const versions = pending.get(entry.id) ?? new Set<string>();
		versions.add(JSON.stringify(entry));
		pending.set(entry.id, versions);
	}
	return {
		observe(entry: FileEntry) {
			const versions = pending.get(entry.id);
			if (versions?.delete(JSON.stringify(entry)) && versions.size === 0) pending.delete(entry.id);
		},
		finish() {
			if (pending.size > 0) throw new SessionReadConflictError(filePath);
		},
	};
}

/** Read only the metadata and record effects a bounded transcript window needs from the rest of its journal. */
export async function readSessionReaderProjection(
	filePath: string,
	storage: SessionStorage,
	window: readonly FileEntry[],
	verify?: TranscriptPage | { matchWindowRecords: true },
): Promise<SessionReaderProjection> {
	const journalShape: FileEntry[] = [];
	const decisions: FileEntry[] = [];
	const windowIds = new Set(window.map(entry => entry.id));
	let journalLineage: readonly string[] = [];
	const page = verify && "text" in verify ? verifyTranscriptPage(filePath, verify) : undefined;
	const records = verify && "matchWindowRecords" in verify ? verifyTranscriptRecords(filePath, window) : undefined;
	await visitEntriesFromFileStream(
		filePath,
		entry => {
			records?.observe(entry);
			if (entry.type === "session") {
				journalLineage = readerJournalLineage(entry);
				return;
			}
			const { id, parentId, timestamp } = entry;
			const identity = { id, parentId, timestamp };
			if (isWithheldDecision(entry)) {
				decisions.push(entry);
				journalShape.push(entry);
			} else if (entry.type === "compaction" || entry.type === "branch_summary") {
				const provenance = "provenance" in entry ? { provenance: entry.provenance } : {};
				if (entry.type === "compaction") {
					journalShape.push({
						...identity,
						...provenance,
						type: "compaction",
						summary: "",
						firstKeptEntryId: entry.firstKeptEntryId,
						tokensBefore: entry.tokensBefore,
						providerReplayThroughEntryId: entry.providerReplayThroughEntryId,
						preserveData:
							entry.preserveData?.openaiRemoteCompaction === undefined
								? undefined
								: { openaiRemoteCompaction: true },
					});
				} else {
					journalShape.push({
						...identity,
						...provenance,
						type: "branch_summary",
						summary: "",
						fromId: entry.fromId,
					});
				}
			} else if (
				entry.type === "reset_boundary" ||
				(entry.type === "custom" && entry.customType === COMPACTION_INVALIDATED_CUSTOM_TYPE)
			) {
				journalShape.push(entry);
			} else {
				const targets = compactionRecordTargets(entry);
				journalShape.push({
					...identity,
					type: "custom",
					customType: targets.length ? "entry_patch" : "reader_entry",
					...(targets.length ? { data: { patches: targets.map(entryId => ({ entryId })) } } : {}),
				});
				if (isEntryPatchRecord(entry)) {
					const patches = entryPatchesOf(entry)?.filter(patch => windowIds.has(patch.entryId));
					if (patches?.length)
						decisions.push({ ...identity, type: "custom", customType: "entry_patch", data: { patches } });
				} else if (
					entry.type === "custom" &&
					entry.customType === TOOL_RESULT_PRUNE_CUSTOM_TYPE &&
					isToolResultPruneData(entry.data)
				) {
					const results = entry.data.results.filter(result => windowIds.has(result.entryId));
					if (results.length)
						decisions.push({ ...identity, type: "custom", customType: entry.customType, data: { results } });
				}
			}
		},
		{ storage, throwIfMissing: true, onChunk: page?.onChunk },
	);
	page?.finish();
	records?.finish();
	return {
		state: withheldState(journalShape),
		invalid: invalidSummaryIds(journalShape, { journalLineage }),
		decisions,
	};
}

/** A persisted blob reference and the place that holds it. */
interface BlobRefSite {
	/** The object whose field `key` holds the reference, or the array whose element `key` holds it. */
	holder: Record<string, unknown> | unknown[];
	key: string | number;
	ref: string;
	/** Provider image URLs persist the whole data URL; image payloads persist bare base64. */
	asDataUrl: boolean;
}

/**
 * Collect the blob references in `value` and below it, wherever persistence
 * externalizes an image and a load resolves it ({@link resolvedImageSiteOf}),
 * in the order a depth-first walk meets them. An array's elements, a string
 * one too, sit under the array's key. Snapcompact frames stay as references
 * until context rebuilding selects them. The walk keeps its own stack
 * ({@link runNested}), so it reads a value as deep as `JSON.parse` reads
 * (about ten times what a recursive walk's stack allows): the record of a
 * cold entry is one. A container met again inside itself (a cycle, never in
 * parsed JSON) is not walked again.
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
				sites.push({ holder: node, key: index, ref: item, asDataUrl: true });
			}
		}
		open.delete(node);
		return;
	}
	const holder = node as Record<string, unknown>;
	const site = resolvedImageSiteOf(holder, key);
	const ref = site === undefined ? undefined : imageAt(holder, site);
	if (site !== undefined && typeof ref === "string" && isBlobRef(ref)) {
		sites.push({ holder, key: site, ref, asDataUrl: false });
		// An image payload's other fields hold no image.
		if (site === "data") return;
	}
	open.add(holder);
	for (const childKey in holder) {
		const child = holder[childKey];
		if (typeof child === "object" && child !== null) yield blobRefSitesIn(child, childKey, sites, open);
		else if (typeof child === "string" && resolvedImageSiteOf(child, childKey) !== undefined && isBlobRef(child)) {
			// A provider image's URL: its blob holds the whole data URL.
			sites.push({ holder, key: childKey, ref: child, asDataUrl: true });
		}
	}
	open.delete(holder);
}

/**
 * Cheap synchronous precheck: does this value's tree contain any `blob:sha256:` string?
 * Early-exits on the first hit, so blob-free entries skip the
 * {@link collectBlobRefSites} descent entirely. Conservative — a blob ref in a
 * non-resolved position still returns true, which only costs an extra (no-op) walk.
 * Like that walk it keeps its own stack, so it checks a value of any depth
 * `JSON.parse` reads; it reads each container once, so a cycle ends.
 */
function containsBlobRef(value: unknown): boolean {
	if (typeof value === "string") return isBlobRef(value);
	if (typeof value !== "object" || value === null) return false;
	const seen = new Set<object>();
	const pending: object[] = [value];
	// Whether `member` is a blob reference; a container is left to walk.
	const isRef = (member: unknown): boolean => {
		if (typeof member === "string") return isBlobRef(member);
		if (typeof member === "object" && member !== null) pending.push(member);
		return false;
	};
	while (pending.length > 0) {
		const container = pending.pop()!;
		if (seen.has(container)) continue;
		seen.add(container);
		if (Array.isArray(container)) {
			for (const member of container) if (isRef(member)) return true;
		} else {
			for (const key in container) if (isRef(Reflect.get(container, key))) return true;
		}
	}
	return false;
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
		const hash = parseBlobRef(site.ref);
		if (!hash || into.has(hash)) continue;
		const mimeType = Array.isArray(site.holder) ? undefined : site.holder.mimeType;
		into.set(hash, typeof mimeType === "string" ? mimeType : undefined);
	}
}

/**
 * Add to `into` the blobs `entry` names, as {@link resolveBlobRefsInEntries}
 * finds them, for a caller that lets go of the entry before that runs.
 */
export function collectBlobRefNames(entry: FileEntry, into: Map<string, string | undefined>): void {
	if (entry.type !== "session") addBlobRefNames([entry], into);
}

async function resolveBlobRefs(values: readonly unknown[], blobStore: BlobStore): Promise<void> {
	const semaphore = new Semaphore(BLOB_READ_CONCURRENCY);
	const resolved = new Map<string, Promise<string>>();
	await Promise.all(
		blobRefSites(values).map(async site => {
			const key = blobSiteKey(site);
			let data = resolved.get(key);
			if (!data) {
				data = (async () => {
					await semaphore.acquire();
					try {
						return await (site.asDataUrl
							? resolveImageDataUrl(blobStore, site.ref)
							: resolveImageData(blobStore, site.ref));
					} finally {
						semaphore.release();
					}
				})();
				resolved.set(key, data);
			}
			Reflect.set(site.holder, site.key, await data);
		}),
	);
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
	const compaction = activeBranch(sessionEntries).findLast(
		(entry): entry is CompactionEntry => entry.type === "compaction",
	);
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
			await externalizeImageData(blobStore, data, frame.mimeType);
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
 * Write to the local blob store each blob the references in `values` name
 * that it lacks and the store's tier holds (the SQL session storage's blob
 * table): a session resumed on another machine brings its references but not
 * the blob store that held them. A row whose bytes do not hash to its key is
 * left out and warned about. With `writeBack`, each blob this machine holds
 * and the tier lacks (one written before the tier, or whose write never
 * landed) is queued for the tier, so it lands before the session's next
 * transcript write, and each row whose bytes do not hash to its key is
 * rewritten from this machine's bytes; the tier stores no bytes that do not
 * hash to their key, whichever of the two hands them over. Each blob
 * queued lands in the turn of the session at `writeBackPath` (see
 * `SessionBlobTier.store`), one at a time with that session's other image
 * writes: `sessionPath` unless the caller names the transcript whose write
 * will name the blobs, and with neither, in the turn of no session's. With
 * `sessionPath` too, the session at that path then gets its reference rows
 * for every blob it names that the tier holds, so another session's delete
 * keeps them (a session written before the tier has none). Snapcompact frames
 * are not in the tier; they are drawn again from their archive's text. Each
 * of `collected`'s blobs counts as one the references in `values` name.
 * Answers whether it wrote a blob to the local store.
 */
async function restoreTierBlobs(
	values: readonly unknown[],
	blobStore: BlobStore,
	writeBack: boolean,
	sessionPath?: string,
	collected?: ReadonlyMap<string, string | undefined>,
	writeBackPath = sessionPath,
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
			tier.store(hash, data, mimeType, writeBackPath);
			named.push(hash);
			writtenBack++;
		}
		if (writtenBack > 0) {
			logger.info("Writing local session blobs the session database lacks back to it", { blobs: writtenBack });
		}
		// A row whose bytes do not hash to its key is rewritten from this machine's bytes, when they hash to it.
		if (writeBack && heldHere.length > 0) await tier.repair(heldHere, hash => blobStore.get(hash));
		await tier.read(missing, async (hash, data) => {
			if (new Bun.SHA256().update(data).digest("hex") !== hash) {
				logger.warn("A session blob in the session database does not hash to its key; left missing", { hash });
				return;
			}
			await blobStore.put(data, { hash, extension: blobExtensionForImageMimeType(mimeTypes.get(hash)) });
			restored = true;
			logger.info("Restored a session blob from the session database", { hash, bytes: data.byteLength });
		});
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
 * given), then the references. Then draw again, from its text, each frame of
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
 *
 * `writeBackPath` is the transcript whose next write names the blobs written
 * back, when that is not `sessionPath`: a fork's file, or the session that
 * takes in another writer's entries. They land in that session's turn, and
 * that write, not this call, gives them their reference rows.
 */
export async function resolveBlobRefsInEntries(
	entries: FileEntry[],
	blobStore: BlobStore,
	sessionPath?: string,
	options?: {
		collected?: ReadonlyMap<string, string | undefined>;
		transcript?: readonly FileEntry[];
		writeBackPath?: string;
	},
): Promise<void> {
	const sessionEntries = entriesForBlobResolution(entries);
	await restoreTierBlobs(sessionEntries, blobStore, true, sessionPath, options?.collected, options?.writeBackPath);
	await resolveBlobRefs(sessionEntries, blobStore);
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
 */
export function resolveBlobRefsInEntriesSync(
	entries: FileEntry[],
	blobStore: BlobStore,
	onRestored?: () => void,
): void {
	const sessionEntries = entriesForBlobResolution(entries);
	const resolved = new Map<string, string>();
	let unresolved = false;
	for (const site of blobRefSites(sessionEntries)) {
		const key = blobSiteKey(site);
		let data = resolved.get(key);
		if (data === undefined) {
			data = site.asDataUrl
				? resolveImageDataUrlSync(blobStore, site.ref)
				: resolveImageDataSync(blobStore, site.ref);
			resolved.set(key, data);
		}
		Reflect.set(site.holder, site.key, data);
		if (containsBlobRef(data)) unresolved = true;
	}
	if (!unresolved || !blobStore.tier) return;
	void restoreTierBlobs(sessionEntries, blobStore, false)
		.then(restored => {
			if (!onRestored) return resolveBlobRefs(sessionEntries, blobStore);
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
export async function loadSessionMessagesReadOnly(
	filePath: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<AgentMessage[]> {
	const entries = await loadEntriesFromFile(filePath, storage);
	if (entries.length === 0) return [];
	migrateToCurrentVersion(entries);
	const projected = applyRecordsForReader(entries);
	for (const entry of projected) repairTruncatedSnapcompactFrames(entry);
	const blobs = new BlobStore(getBlobsDir(), storage.blobTier);
	const sessionEntries = projected.filter((e): e is SessionEntry => e.type !== "session");
	// Frames resolve lazily below, so the ones this machine lacks are drawn first.
	await restoreSnapcompactFrames(sessionEntries, blobs);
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
	await resolveBlobRefs(displayMessages, blobs);
	return displayMessages;
}
