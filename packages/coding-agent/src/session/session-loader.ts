import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isUtf8 } from "node:buffer";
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
	JSONL_PARSE_WINDOW,
	jsonlWindowEnd,
	logger,
	type NestedWalk,
	parseJsonlLenient,
	parseJsonlLenientAsync,
	restoreSymbolTags,
	runNested,
	structuredCloneDeep,
} from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { TRANSCRIPT_READ_CAP } from "../collab/protocol";
import { stripBom } from "../edit/normalize";
import { Semaphore } from "../task/parallel";
import { blobExtensionForImageMimeType } from "../utils/image-format";
import {
	type SessionStorageChunk,
	type SessionStorageChunksStart,
	type SessionStorageReadTitle,
	titledBytes,
} from "./indexed-session-storage";
import type { JournalRevision, JournalTitle } from "./journal-revision";
import { isArchivedSessionPath } from "./session-archive";
import {
	blobExtensionForAudioMimeType,
	BlobStore,
	isBlobRef,
	lazyImageDataSync,
	parseBlobRef,
	resolveImageData,
	resolveImageDataSync,
	resolveImageDataUrl,
	resolveImageDataUrlSync,
} from "./blob-store";
import { buildSessionContext } from "./session-context";
import {
	resolveSessionLeafId,
	type CompactionEntry,
	type FileEntry,
	type SessionEntry,
	type SessionHeader,
} from "./session-entries";
import { migrateToCurrentVersion } from "./session-migrations";
import { imageAt, isPersistenceTruncatedString, resolvedImageSiteOf } from "./session-persistence";
import {
	customSessionStorage,
	defaultSessionStorage,
	FileSessionStorage,
	readStoredSlices,
	readStoredText,
	retryRacedRead,
	SessionReadConflictError,
	type SessionStorage,
	statReconciled,
} from "./session-storage";
import { enotdir, SessionIndexUnconfirmedError } from "./session-storage-errors";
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
	 * reuse after the call. Count size through {@link onStoredChunk}.
	 */
	onChunk?: (chunk: Uint8Array) => void;
	/** Called with the stored bytes consumed, before any display title overlay, for persisted-size accounting. */
	onStoredChunk?: (chunk: Uint8Array) => void;
	/** Called with the start record of a storage's stored read, before any of its bytes. */
	onStart?: (start: SessionStorageChunksStart) => void;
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
	chunks?: AsyncIterable<SessionStorageChunk> | Iterable<SessionStorageChunk>;
}

/** Controls how a missing session file is handled. */
export interface LoadSessionOptions {
	/** Propagate ENOENT instead of treating the path as a new empty session. */
	throwIfMissing?: boolean;
	/** Record {@link SessionLoadResult.sourceFingerprint} for a later {@link sessionSnapshotFingerprint} comparison. */
	digest?: boolean;
	/** Verify this many raw post-header bytes from the snapshot actually loaded. */
	contentSnapshotBytes?: number;
	/**
	 * Read the transcript's bytes afresh by its key, with a read that brings the storage's view of the path up to
	 * date from the same read (`readTextRefreshing`): only for a storage that {@link readsRefreshing}.
	 */
	refresh?: boolean;
}

/**
 * Whether `storage` reads a path afresh with its bytes, bringing its view of the path up to date from the same read
 * ({@link LoadSessionOptions.refresh}): a key-indexed store whose reads give the size and time with the bytes.
 */
export function readsRefreshing(storage: SessionStorage): boolean {
	return storage.readTextRefreshing !== undefined;
}

/** Parsed session entries plus corruption metadata needed by writable loaders. */
export interface SessionLoadResult {
	entries: FileEntry[];
	titleSlot: SessionTitleUpdate | undefined;
	malformedRecords: number;
	/** Byte length of the snapshot actually parsed, or `null` when the path did not exist. */
	sourceSize?: number | null;
	/**
	 * The revision of the stored row the parsed bytes came from, as the read's statement returned it (SQL storage);
	 * unset elsewhere.
	 */
	sourceRevision?: JournalRevision;
	/**
	 * With {@link sourceRevision}: a SHA-256 hasher fed exactly the stored bytes the read parsed (`sourceSize` of them),
	 * never fed again, which a pin of that revision keeps as the bytes the row holds there.
	 */
	sourceStored?: Bun.CryptoHasher;
	/**
	 * With {@link sourceRevision}: the title metadata the read found beside the bytes, as the storage keeps it (none
	 * where the row records none), which a pin of that revision keeps as the row's title there.
	 */
	sourceTitle?: JournalTitle;
	/** The file at the path right before the read ({@link SessionStorageStat.identity}). */
	sourceIdentity?: string;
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

function sessionContentReader(content: string, title?: SessionTitleUpdate) {
	const { body, slot: storedSlot } = splitTitleSlot(content);
	const slot = title ? slottedTitle(title) : storedSlot;
	let malformedRecords = 0;
	return {
		body,
		onMalformedRecord: () => {
			malformedRecords++;
		},
		result(entries: FileEntry[]): SessionLoadResult {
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
			};
		},
	};
}

/**
 * Parse session JSONL while stripping and folding the optional fixed title slot. `title` is the title a storage
 * keeps beside `content`, its stored bytes, and lays over their head for display
 * ({@link readStoredText}): the session's title in place of the stored slot's, as a read of the
 * display bytes takes it from their slot. The entries, the header first, are the stored ones.
 */
export function parseSessionContent(content: string, title?: SessionTitleUpdate): SessionLoadResult {
	const reader = sessionContentReader(content, title);
	return reader.result(parseJsonlLenient<FileEntry>(reader.body, reader));
}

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
	storage: SessionStorage,
	size: number,
): Promise<SessionHeaderAdoption | undefined> {
	const [prefix, , title] = await readAdoptionSlices(storage, filePath, SESSION_HEADER_PROBE_BYTES, 0, size);
	// The transcript goes on past these bytes, so only the lines they end are whole.
	const lines = prefix.slice(0, prefix.lastIndexOf("\n") + 1);
	const first: { entry?: FileEntry; skipped: number } = { skipped: 0 };
	const titleSlot = await visitEntriesFromFileStream(
		filePath,
		entry => {
			first.entry = entry;
			return false;
		},
		{
			chunks: [{ title }, new TextEncoder().encode(lines)],
			onMalformedRecord: () => {
				first.skipped++;
			},
		},
	);
	return isValidSessionHeader(first.entry) && first.skipped === 0 ? { header: first.entry, titleSlot } : undefined;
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
	let first = await firstLoadedRecord(filePath, storage, head, streamed, size <= headBytes);
	if (first.entry === HEADER_INCOMPLETE && size > headBytes) {
		const [window] = await readAdoptionSlices(storage, filePath, SESSION_HEADER_READ_LIMIT, 0, size);
		first = await firstLoadedRecord(filePath, storage, window, streamed, size <= SESSION_HEADER_READ_LIMIT);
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
 * ({@link sessionHeaderAdoption}). The stream parse ({@link visitEntriesFromFileStream}) peels a title line its
 * decoder reads with a leading BOM dropped. The whole-text parse matches `storage`'s whole read
 * ({@link readStoredText}): on file storage it removes one leading BOM if `head` still has it; an
 * adoption-equivalent head may already omit it. This does not recover physical bytes for strict lookup. `final` says
 * `head` reaches the transcript's end. Only then does the stream parse get a trailing line `head` cuts: ending that
 * line there reads a cut multi-line header as malformed and the lines after its start as records of their own, such as
 * a scalar the whole transcript would never produce. {@link HEADER_INCOMPLETE} asks the caller to read more.
 */
async function firstLoadedRecord(
	filePath: string,
	storage: SessionStorage,
	head: string,
	streamed: boolean,
	final: boolean,
): Promise<{ entry: FileEntry | typeof HEADER_INCOMPLETE; titleSlot: SessionTitleUpdate | undefined }> {
	if (!streamed) {
		const text = storage instanceof FileSessionStorage ? stripBom(head).text : head;
		const loaded = parseSessionContent(text);
		return { entry: loaded.entries[0] ?? HEADER_INCOMPLETE, titleSlot: loaded.titleSlot };
	}
	const lines = final ? head : head.slice(0, head.lastIndexOf("\n") + 1);
	const first: { entry: FileEntry | typeof HEADER_INCOMPLETE } = { entry: HEADER_INCOMPLETE };
	const titleSlot = await visitEntriesFromFileStream(
		filePath,
		entry => {
			first.entry = entry;
			return false;
		},
		{ chunks: [new TextEncoder().encode(lines)] },
	);
	return { entry: first.entry, titleSlot };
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

/** Decodes with replacement characters and keeps a byte order mark, so a line keeps its line end and its place. */
const REPLACING_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

const withReplacements = (bytes: Uint8Array): Uint8Array => new TextEncoder().encode(REPLACING_DECODER.decode(bytes));

/**
 * The place in `bytes` of the offset `at` in `text`, which is `bytes` {@link withReplacements}: both hold the same line
 * ends, and the same line up to its first replacement. Past one, the parser stops only where the line's record ends,
 * and that line's end answers for it.
 */
function placeInBytes(bytes: Uint8Array, text: Uint8Array, at: number): number {
	let line = 0;
	let textLine = 0;
	for (let end = text.indexOf(0x0a); end !== -1 && end < at; end = text.indexOf(0x0a, textLine)) {
		textLine = end + 1;
		line = bytes.indexOf(0x0a, line) + 1;
	}
	const place = line + at - textLine;
	return isUtf8(bytes.subarray(line, place)) ? place : bytes.indexOf(0x0a, line);
}

function hasPayload(bytes: Uint8Array, start: number, end: number): boolean {
	for (let index = start; index < end; index++) {
		const byte = bytes[index];
		if (byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x20) return true;
	}
	return false;
}

/**
 * The lenient JSONL parse of a transcript's bytes behind {@link visitEntriesFromFileStream} and
 * {@link visitEntriesFromChunksSync}. Bytes, not text: a multibyte UTF-8 sequence straddling a chunk boundary stays
 * intact, and Bun.JSONL.parseChunk takes typed arrays directly. Only the unconsumed remainder is held (≤ one record +
 * a chunk), so the ≥8MiB memory guard holds — the file is never fully loaded.
 *
 * {@link push} and {@link finish} yield where a caller that can wait may give the loop back: before each native parse,
 * with its size in bytes, and after each visited entry, with 0.
 */
class TranscriptRecordParser {
	titleSlot: SessionTitleUpdate | undefined;
	/** The visitor declined an entry, or the record cap was reached: no further chunk is needed. */
	stopped = false;
	/** Valid and malformed records consumed. */
	#recordsSeen = 0;
	readonly #visit: (entry: FileEntry) => void | boolean;
	readonly #maxRecords: number;
	readonly #onMalformedRecord: (() => void) | undefined;
	readonly #sink = new ConcatSink();
	readonly #decoder = new TextDecoder();
	#sawFirstLine = false;
	#sawFirstEntry = false;

	constructor(
		visit: (entry: FileEntry) => void | boolean,
		options: Pick<VisitEntriesFromFileStreamOptions, "maxRecords" | "onMalformedRecord">,
	) {
		this.#visit = visit;
		this.#maxRecords = Math.max(0, options.maxRecords ?? Number.POSITIVE_INFINITY);
		this.#onMalformedRecord = options.onMalformedRecord;
	}

	/** Take the next chunk and visit the entries it completes. */
	*push(chunk: Uint8Array): Generator<number, void> {
		this.#sink.append(chunk);
		// Parsing before the chunk closes a line re-scans the unfinished record on every chunk, which is quadratic for
		// large records. The record cap holds here too: a delimiter-free file would otherwise be read and buffered in
		// full despite an exhausted budget.
		if (chunk.lastIndexOf(0x0a) === -1) {
			if (this.#recordsSeen >= this.#maxRecords) this.stopped = true;
			return;
		}
		this.#peelTitleSlot();
		yield* this.#drain(false);
	}

	/**
	 * A trailing record without a final newline: terminate it so the parser can complete it (readline yielded it;
	 * parseChunk needs the delimiter).
	 */
	*finish(): Generator<number, void> {
		if (this.stopped || this.#sink.isEmpty) return;
		this.#sink.append(LF);
		yield* this.#drain(true);
	}

	/**
	 * Peel the optional fixed-width title slot, a physical first line that is NOT JSON, before the parser would
	 * (correctly) reject it. The first line ends at a '\n' byte, so it is a complete UTF-8 sequence and safe to decode.
	 * A non-slot first line is a real entry and is left for the parser; a blank first line is left for the parser to
	 * skip.
	 */
	#peelTitleSlot(): void {
		if (this.#sawFirstLine) return;
		const buffered = this.#sink.flush()!;
		const newline = buffered.indexOf(0x0a);
		if (newline === -1) return;
		this.#sawFirstLine = true;
		const firstLine = this.#decoder.decode(buffered.subarray(0, newline)).trim();
		const slot = firstLine ? parseTitleSlotLine(firstLine) : undefined;
		if (!slot) return;
		this.titleSlot ??= titleUpdateFromSlot(slot);
		this.#sink.consume(newline + 1);
	}

	#skipMalformed(payload: boolean): void {
		if (payload) this.#onMalformedRecord?.();
		this.#recordsSeen++;
	}

	/**
	 * Visit each entry the held newline-terminated bytes complete. parseChunk can leave a value unfinished even after a
	 * newline; the remainder stays held for the next chunk, unless `endOfInput`, when it is a truncated record.
	 */
	*#drain(endOfInput: boolean): Generator<number, void> {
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
		// Bound the native parse itself, not just the subsequent visitor calls.
		let window = JSONL_PARSE_WINDOW;
		while (buffer.length > 0 && !this.stopped) {
			if (this.#recordsSeen >= this.#maxRecords) {
				this.stopped = true;
				break;
			}
			const end = jsonlWindowEnd(buffer, 0, window);
			const partial = end < buffer.length;
			const input = partial ? buffer.subarray(0, end) : buffer;
			yield input.length;
			// parseChunk counts a byte that is not UTF-8 as the three of its replacement, so in such input `read` names
			// another place: it gets the text with the replacements, and the place is looked up in the bytes.
			const text = isUtf8(input) ? input : withReplacements(input);
			const { values, error, read: readText, done } = Bun.JSONL.parseChunk(text);
			const read = text === input ? readText : placeInBytes(input, text, readText);
			if (input.length >= TRANSCRIPT_READ_CAP) keepOldRecordSizes(values, input, read);
			for (const value of values) {
				const entry = value as FileEntry;
				if (typeof entry === "object" && entry !== null) dropOldResumeRecord(entry);
				if (!this.#sawFirstEntry) {
					this.#sawFirstEntry = true;
					applyTitleSlot(entry, this.titleSlot);
				}
				if (this.#visit(entry) === false || ++this.#recordsSeen >= this.#maxRecords) {
					this.stopped = true;
					break;
				}
				yield 0;
			}
			if (this.stopped) break;
			if (error) {
				// Malformed record: skip past the next newline and continue.
				const nextNewline = buffer.indexOf(0x0a, read);
				if (nextNewline === -1) break; // rest of the bad line not yet received
				this.#skipMalformed(hasPayload(text, readText, text.indexOf(0x0a, readText)));
				advance(nextNewline + 1);
				window = 1;
				continue;
			}
			if (done) {
				// The parser reached the end of its input; whatever trails the last value is whitespace.
				advance(input.length);
			} else if (read > 0) {
				advance(read);
			} else if (partial) {
				// The record runs past the window, not past the buffered input.
				window = Math.max(window, input.length) * 2;
				continue;
			} else {
				// Incomplete value awaiting more bytes. Once the input has ended nothing more
				// is coming, so it is a truncated record (parseJsonlLenient counts it too).
				if (endOfInput) {
					this.#skipMalformed(hasPayload(buffer, 0, buffer.length));
					advance(buffer.length);
				}
				break;
			}
			if (partial) window = Math.min(JSONL_PARSE_WINDOW, Math.max(window, input.length) * 2);
		}
		this.#sink.consume(consumed);
	}
}

/**
 * Parse session JSONL and visit each entry without retaining prior entries.
 * Entries are visited as written: a `tool_result_prune` or `entry_patch`
 * record is visited as an entry, and the fields it sets on an earlier entry
 * are not set on it. Without `options.chunks` the entries are the stored
 * ones, read with the title the storage lays over their head
 * ({@link storedTranscriptChunks}); `options.onChunk` still gets the bytes
 * {@link transcriptByteChunks} gives.
 */
export async function visitEntriesFromFileStream(
	filePath: string,
	visit: (entry: FileEntry) => void | boolean,
	options: VisitEntriesFromFileStreamOptions = {},
): Promise<SessionTitleUpdate | undefined> {
	let bytesSinceYield = 0;
	let parseWorkSinceYield = 0;
	let entriesSinceYield = 0;
	let visitorThrew = false;
	const yieldEveryBytes = Math.max(0, options.yieldEveryBytes ?? STREAM_YIELD_BYTES);
	const yieldEveryEntries = Math.max(0, options.yieldEveryEntries ?? STREAM_YIELD_ENTRIES);
	const maxBytes = Math.max(0, options.maxBytes ?? Number.POSITIVE_INFINITY);
	const parser = new TranscriptRecordParser(entry => {
		if (options.shouldContinue && !options.shouldContinue()) return false;
		try {
			if (visit(entry) === false) return false;
		} catch (err) {
			visitorThrew = true;
			throw err;
		}
		entriesSinceYield++;
	}, options);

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
	const paced = async (steps: Generator<number, void>): Promise<void> => {
		for (const nextParse of steps) {
			const pause = yieldToMacrotask(nextParse);
			if (pause) await pause;
			parseWorkSinceYield += nextParse;
		}
	};

	try {
		const storage = options.storage ?? defaultSessionStorage();
		// File storage keeps its title in the transcript itself, so its stored bytes are its display bytes: an
		// unintercepted one reads them through one reused buffer, which the parse copies from.
		const chunks: AsyncIterable<SessionStorageChunk> | Iterable<SessionStorageChunk> =
			options.chunks ??
			(storage instanceof FileSessionStorage && storage.readChunks === fileStorageReadChunks
				? transcriptByteChunks(filePath, storage, maxBytes)
				: storedTranscriptChunks(filePath, storage));
		let unread = maxBytes;
		// The bytes `onChunk` gets: those a read without the stored view gives in place of each item.
		const shown = options.onChunk ? titledBytes(0) : undefined;
		for await (const item of chunks) {
			if (unread <= 0) break;
			if (!(item instanceof Uint8Array)) {
				// The stored read's start record: the title the storage lays over the head is the session's, cut to its
				// slot as a parse of the display bytes reads it.
				if (item.title) parser.titleSlot = slottedTitle(item.title);
				options.onStart?.(item);
				const slot = shown?.(item);
				if (slot) options.onChunk?.(slot);
				continue;
			}
			const chunk = item.byteLength > unread ? item.subarray(0, unread) : item;
			unread -= chunk.byteLength;
			bytesSinceYield += chunk.byteLength;
			options.onStoredChunk?.(chunk);
			const bytes = shown?.(chunk);
			if (bytes) options.onChunk?.(bytes);
			await paced(parser.push(chunk));
			// Stop before the loop pulls another chunk: a stopped visitor reads no further.
			if (parser.stopped) break;
			await yieldToMacrotask();
			if (unread === 0) break;
		}
		await paced(parser.finish());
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
 * {@link visitEntriesFromFileStream} for a caller that cannot wait: visit the entries of the transcript bytes `chunks`
 * yields, holding one chunk and the unfinished record at a time. Returns the title slot, if the first line is one.
 */
export function visitEntriesFromChunksSync(
	chunks: Iterable<Uint8Array>,
	visit: (entry: FileEntry) => void | boolean,
	options: Pick<VisitEntriesFromFileStreamOptions, "onMalformedRecord" | "onStoredChunk"> = {},
): SessionTitleUpdate | undefined {
	const parser = new TranscriptRecordParser(visit, options);
	const run = (steps: Generator<number, void>): void => {
		while (!steps.next().done);
	};
	for (const chunk of chunks) {
		options.onStoredChunk?.(chunk);
		run(parser.push(chunk));
		if (parser.stopped) break;
	}
	run(parser.finish());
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
	let sourceRevision: JournalRevision | undefined;
	let sourceStored: Bun.CryptoHasher | undefined;
	let sourceTitle: JournalTitle | undefined;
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
					sourceRevision = start.journalRevision;
					if (sourceRevision !== undefined) sourceStored = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM);
					sourceTitle = { title: start.title };
				},
				// Exactly the bytes parsed, before title folding, migrations or blob resolution.
				onStoredChunk: chunk => {
					storedSeen = true;
					bytesConsumed += chunk.byteLength;
					digests?.stored.update(chunk);
					sourceStored?.update(chunk);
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
	let sourceFingerprint: string | undefined;
	if (digests) {
		const stored = digests.stored.digest("hex");
		sourceFingerprint = snapshotFingerprint(stored, digests.display?.digest("hex") ?? stored);
	}
	return {
		entries,
		titleSlot,
		malformedRecords,
		sourceSize: bytesConsumed,
		...(sourceRevision !== undefined ? { sourceRevision, sourceStored, sourceTitle } : {}),
		sourceFingerprint,
		contentSnapshot: fingerprint?.finish().snapshot,
		invalidHeader: entries.length > 0 ? !isValidSessionHeader(entries[0]) : malformedRecords > 0,
	};
}
/** Exported for compaction.test.ts */
export function parseSessionEntries(content: string): FileEntry[] {
	return parseSessionContent(content).entries;
}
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
		// The view holds the path as absent, or holds it unconfirmed: the refreshing read finds the stored file, or its
		// absence, by key.
		if (isEnoent(caught) || caught instanceof SessionIndexUnconfirmedError) return undefined;
		throw caught;
	}
}

/**
 * The freshness fingerprint of one read of a session snapshot, from the
 * SHA-256 digests of its stored bytes and of its display bytes: the stored
 * bytes with the title the storage keeps beside them laid over their head. A load parses the stored bytes and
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

/**
 * Parse a whole-text load once, retaining the fingerprint and invalid-header policy of `loadSessionFile`: `text`, the
 * stored bytes, with `title`, the title the storage keeps beside them ({@link readStoredText}).
 */
async function loadSessionText(
	text: string,
	title: SessionStorageReadTitle,
	options?: LoadSessionOptions,
	sourceRevision?: JournalRevision,
): Promise<SessionLoadResult> {
	const reader = sessionContentReader(text, title);
	const loaded = reader.result(await parseJsonlLenientAsync<FileEntry>(reader.body, reader));
	if (sourceRevision !== undefined) {
		loaded.sourceRevision = sourceRevision;
		loaded.sourceStored = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM).update(text);
		loaded.sourceTitle = { title };
	}
	if (options?.digest) {
		const stored = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM).update(text).digest("hex");
		// A title can project a short stored transcript to a whole 256-byte slot, so the display bytes are not `text`.
		const display = title
			? new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM).update(overlayTitleSlotContent(text, title)).digest("hex")
			: stored;
		loaded.sourceFingerprint = snapshotFingerprint(stored, display);
	}
	return loaded.invalidHeader ? { ...loaded, entries: [] } : loaded;
}

async function loadWithKnownSize(
	filePath: string,
	storage: SessionStorage,
	size: number,
	options?: LoadSessionOptions,
): Promise<SessionLoadResult> {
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
			}),
		);
		return loaded.invalidHeader ? { ...loaded, entries: [] } : loaded;
	}
	const read =
		options?.refresh && storage.readTextRefreshing
			? await storage.readTextRefreshing(filePath, "stored")
			: await readStoredText(storage, filePath);
	return loadSessionText(read.text, read.title, options, read.journalRevision);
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
		if (options.refresh) {
			// The size chooses a read strategy, not whether a refreshing read reaches the backend.
			const viewSize = refreshingViewSize(storage, filePath) ?? Number.POSITIVE_INFINITY;
			return await loadWithKnownSize(filePath, storage, viewSize, options);
		}
		// A key-indexed store answers the synchronous stat only for a path it loaded.
		await storage.load?.({ paths: [filePath] });
		// An unconfirmed key is reconciled first: the read strategy needs a size the store holds and the stat of an
		// unconfirmed key throws.
		const { size, identity } = await statReconciled(storage, filePath);
		const loaded = await loadWithKnownSize(filePath, storage, size, options);
		loaded.sourceIdentity = identity;
		return loaded;
	} catch (caught) {
		const err = await restorePathComponentError(caught, filePath, storage);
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
		customSessionStorage(storage) === undefined &&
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
	/** See {@link SessionLoadResult.sourceRevision}. */
	sourceRevision?: JournalRevision;
	/** See {@link SessionLoadResult.sourceStored}. */
	sourceStored?: Bun.CryptoHasher;
	/** See {@link SessionLoadResult.sourceTitle}. */
	sourceTitle?: JournalTitle;
	/** See {@link SessionLoadResult.sourceIdentity}. */
	sourceIdentity?: string;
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

/**
 * Visit the entries of a session read whole, as {@link visitSessionFile} visits a streamed one, giving up the thread
 * between batches as its parse does.
 */
export async function visitLoadedSession(
	loaded: SessionLoadResult,
	visit: (entry: FileEntry) => void | boolean,
): Promise<SessionFileVisit> {
	let visited = 0;
	for (const entry of loaded.invalidHeader ? [] : loaded.entries) {
		if (visit(entry) === false) break;
		if (++visited % WHOLE_VISIT_ENTRIES === 0) await setImmediate();
	}
	return {
		titleSlot: loaded.titleSlot,
		malformedRecords: loaded.malformedRecords,
		sourceSize: loaded.sourceSize ?? null,
		...(loaded.sourceRevision !== undefined
			? { sourceRevision: loaded.sourceRevision, sourceStored: loaded.sourceStored, sourceTitle: loaded.sourceTitle }
			: {}),
		sourceIdentity: loaded.sourceIdentity,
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
	let sourceIdentity: string | undefined;
	if (options.refresh) {
		// A refreshing stream reads even a path the view holds as absent or has not loaded.
		size = refreshingViewSize(storage, filePath) ?? Number.POSITIVE_INFINITY;
	} else {
		try {
			await storage.load?.({ paths: [filePath] });
			({ size, identity: sourceIdentity } = await statReconciled(storage, filePath));
		} catch (caught) {
			return missingSessionVisit(caught, filePath, storage, options);
		}
	}
	if (!shouldStreamEntries(storage, filePath, size))
		return visitLoadedSession(await loadSessionFile(filePath, storage, options), visit);

	let malformedRecords = 0;
	let sourceSize = 0;
	let sourceRevision: JournalRevision | undefined;
	let sourceStored: Bun.CryptoHasher | undefined;
	let sourceTitle: JournalTitle | undefined;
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
				onStart: start => {
					sourceRevision = start.journalRevision;
					if (sourceRevision !== undefined) sourceStored = new Bun.CryptoHasher(SNAPSHOT_DIGEST_ALGORITHM);
					sourceTitle = { title: start.title };
				},
				onStoredChunk: chunk => {
					sourceSize += chunk.byteLength;
					sourceStored?.update(chunk);
					fingerprint?.update(chunk);
				},
			},
		);
		return {
			titleSlot,
			malformedRecords,
			sourceSize,
			...(sourceRevision !== undefined ? { sourceRevision, sourceStored, sourceTitle } : {}),
			sourceIdentity,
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
 * it (`SessionReadConflictError`).
 * Missing files follow {@link loadSessionFile}. With `options.refresh`, the
 * bytes and the storage's view of this path come from the same fresh backend
 * read, even when the view held the path absent. Without it, a key-indexed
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
			size = (await statReconciled(storage, filePath)).size;
			streamed = shouldStreamEntries(storage, filePath, size);
		} catch {
			// A missing or unreadable path: the read below applies loadSessionFile's rules.
		}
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
		// The stream skips malformed records as a load does. A full rewrite or delete can race it between its chunks.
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
	// A transcript its load reads whole: that one read, for the caller to parse instead of reading the transcript again.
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

/** A persisted blob reference and the place that holds it. */
interface BlobRefSite {
	ref: string;
	/** Provider image URLs and text records persist the whole string; image payloads persist bare base64. */
	asDataUrl: boolean;
	/** MIME type of an image or audio payload; absent for provider URLs and text records. */
	mimeType?: string;
	/** Whether persistence mirrors this image, audio or provider URL to the blob tier. */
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
 * Collect blob references in images, audio, provider URLs and Cursor server records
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
				// An image's or audio's URL in a list under its key: its blob holds the whole data URL.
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
	if (holder.role === "assistant") collectCursorRecordSites(holder, sites);
	open.add(holder);
	for (const childKey in holder) {
		const child = holder[childKey];
		if (typeof child === "object" && child !== null) yield blobRefSitesIn(child, childKey, sites, open);
		else if (typeof child === "string" && resolvedImageSiteOf(child, childKey) !== undefined && isBlobRef(child)) {
			// An image's or audio's URL: its blob holds the whole data URL.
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

/**
 * Restore images for detached consumers without changing tier contents or reference ownership: each of `values` that
 * names an image or audio comes back as a copy with all its references resolved, any other one as itself. A blob that
 * neither this machine nor the tier holds stays a reference.
 */
export async function resolveSessionReadOnlyImages<T extends object>(values: T[], blobStore: BlobStore): Promise<T[]> {
	const copies: T[] = [];
	const replay = values.map(value => {
		if (!blobRefSites([value]).some(site => site.mirror)) return value;
		const copy = structuredCloneDeep(value);
		restoreSymbolTags(value, copy);
		copies.push(copy);
		return copy;
	});
	if (copies.length === 0) return values;
	if (blobStore.tier && (await hasMissingLocalBlob(copies, blobStore))) {
		await restoreTierBlobs(copies, blobStore, false);
	}
	await resolveBlobRefs(copies, blobStore);
	return replay;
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
 * Write to the local blob store each image or audio blob the references in `values`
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
 * `revision` gives the revision of the transcript `values` came from, which the
 * tier compares under the session row's lock before it inserts a reference (a
 * row that is gone or at another revision takes no reference and the call
 * answers `stale`, so a late retry never puts back a reference a rewrite
 * removed), and how to read the session again: on a `stale` answer (the row
 * moved since the load), the session's hashes and revision are read again and
 * the references written at the new revision, at most
 * {@link REFERENCE_STALE_RETRIES} more times; past that, the failure is logged
 * as any reference failure.
 * Answers whether it wrote a blob to the local store.
 */
async function restoreTierBlobs(
	values: readonly unknown[],
	blobStore: BlobStore,
	writeBack: boolean,
	sessionPath?: string,
	collected?: ReadonlyMap<string, string | undefined>,
	revision?: BlobReferenceRevision,
): Promise<boolean> {
	const tier = blobStore.tier;
	if (!tier) return false;
	const mimeTypes = new Map(collected);
	addBlobRefNames(values, mimeTypes);
	if (mimeTypes.size === 0) return false;
	const extensionOf = (hash: string): string | undefined => {
		const mimeType = mimeTypes.get(hash);
		return blobExtensionForImageMimeType(mimeType) ?? blobExtensionForAudioMimeType(mimeType);
	};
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
		await tier.read(missing, async (hash, data) => {
			if (new Bun.SHA256().update(data).digest("hex") !== hash) {
				logger.warn("A session blob in the session database does not hash to its key; left missing", { hash });
				return;
			}
			await blobStore.put(data, { hash, extension: extensionOf(hash) });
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
		let hashes: readonly string[] = named;
		let at = revision?.at;
		// A load that gave no revision reads the session again for one, where the storage keeps revisions.
		if (at === undefined && revision) {
			const again = await revision.reread();
			if (!again) return restored;
			({ hashes, at } = again);
		}
		for (let stale = 0; hashes.length > 0;) {
			if ((await tier.reference(sessionPath, hashes, at)) !== false) break;
			if (++stale > REFERENCE_STALE_RETRIES || !revision) {
				throw new Error(`the session changed under each of ${stale} tries`);
			}
			const again = await revision.reread();
			if (!again) break;
			({ hashes, at } = again);
		}
	} catch (error) {
		logger.warn("Writing a session's blob references to the session database failed", {
			sessionPath,
			blobs: named.length,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return restored;
}

/** How many times a load reads a session again after a `stale` reference answer (the row moved since the read). */
const REFERENCE_STALE_RETRIES = 3;

/**
 * The revision a load read a session at, for its blob references (compared under the session row's lock before each
 * insert), and how to read the session's blob hashes and revision again: `undefined` once the session is gone.
 */
export interface BlobReferenceRevision {
	at: JournalRevision | undefined;
	reread: () => Promise<{ hashes: string[]; at: JournalRevision | undefined } | undefined>;
}

/**
 * The blob hashes `filePath`'s stored transcript names and the revision of the row they came from, from one read
 * ({@link storedTranscriptChunks}); `undefined` when the session is gone.
 */
export async function readBlobHashesAt(
	filePath: string,
	storage: SessionStorage,
): Promise<{ hashes: string[]; at: JournalRevision | undefined } | undefined> {
	return retryRacedRead(async () => {
		const decoder = new TextDecoder();
		const lines = new ConcatSink();
		const found = new Map<string, string | undefined>();
		let at: JournalRevision | undefined;
		const visit = (line: Uint8Array): void => {
			const text = decoder.decode(line);
			if (!text.includes("sha256")) return;
			try {
				addBlobRefNames([JSON.parse(text)], found);
			} catch {
				// A line that does not parse names no blob the load reads either.
			}
		};
		try {
			for await (const chunk of storedTranscriptChunks(filePath, storage)) {
				if (!(chunk instanceof Uint8Array)) {
					at = chunk.journalRevision;
					continue;
				}
				for (const line of lines.appendAndFlushLines(chunk)) visit(line);
			}
		} catch (error) {
			if (isEnoent(error)) return undefined;
			throw error;
		}
		const tail = lines.flush();
		if (tail) visit(tail);
		return { hashes: [...found.keys()], at };
	});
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
 */
export async function resolveBlobRefsInEntries(
	entries: FileEntry[],
	blobStore: BlobStore,
	sessionPath?: string,
	options?: {
		collected?: ReadonlyMap<string, string | undefined>;
		transcript?: readonly FileEntry[];
		/** See {@link restoreTierBlobs}. */
		revision?: BlobReferenceRevision;
	},
): Promise<void> {
	const sessionEntries = entriesForBlobResolution(entries);
	await restoreTierBlobs(sessionEntries, blobStore, true, sessionPath, options?.collected, options?.revision);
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
		site.settle(data);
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
	const sessionEntries = await loadSessionEntriesReadOnly(filePath, storage);
	if (sessionEntries.length === 0) return [];
	const blobs = new BlobStore(getBlobsDir(), storage.blobTier);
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

/**
 * A session file's entries, migrated to the current version, its prune and entry patch records applied, legacy
 * snapcompact frames repaired.
 */
async function loadSessionEntriesReadOnly(filePath: string, storage?: SessionStorage): Promise<SessionEntry[]> {
	const entries = await loadEntriesFromFile(filePath, storage);
	if (entries.length === 0) return [];
	migrateToCurrentVersion(entries);
	applyToolResultPrunes(entries);
	applyEntryPatches(entries);
	for (const entry of entries) repairTruncatedSnapcompactFrames(entry);
	return entries.filter((e): e is SessionEntry => e.type !== "session");
}
