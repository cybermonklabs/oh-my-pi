import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@oh-my-pi/pi-ai";
import { textContent } from "@oh-my-pi/pi-tui/chat/transcript-entry";
import type { SessionListing } from "@oh-my-pi/pi-tui/overlays/session-selector";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { ENTRY_PATCH_CUSTOM_TYPE, entryPatchRecordsIn, isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import { hasFsCode, isEacces, isEnoent, isEnotdir } from "@oh-my-pi/pi-utils/fs-error";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { parseJsonlLenient } from "@oh-my-pi/pi-utils/stream";
import { isRecord, toError } from "@oh-my-pi/pi-utils/type-guards";
import { EVAL_STATE_CONTEXT_TYPE } from "../eval/state";
import { mapWithConcurrencyLimit } from "../task/parallel";
import { invalidSummaryIds } from "./compaction-provenance";
import { findArchivedSessionFiles } from "./session-archive";
import type { CustomEntry, FileEntry, SessionHeader, SessionMessageEntry } from "./session-entries";
import { WHOLE_SESSION_ID_RE } from "./session-id-format";
import {
	readAdoptionSlices,
	readSessionHeaderId,
	readSessionReaderProjection,
	readWithheldDecisions,
	sessionHeaderAdoption,
	visitEntriesFromFile,
} from "./session-loader";
import { computeDefaultSessionDir } from "./session-paths";
import {
	defaultSessionStorage,
	FileSessionStorage,
	isCanonicalSessionIdPrefix,
	RACED_READ_RETRIES,
	readStoredSlices,
	retryRacedRead,
	SESSION_HEADER_PREFIX_BYTES,
	SessionReadConflictError,
	type SessionStorage,
	type SessionStorageStat,
	storedSessionHeaderRecord,
	sessionIdKey,
	sessionIdRowKey,
} from "./session-storage";
import { listSessionTitles, lookupSessionTitle, recordSessionTitle, recordSessionTitles } from "./session-index";
import { overlayTitleSlotPrefix, type SessionTitleUpdate, slottedTitle } from "./session-title-slot";
import { sortPinnedFirst } from "./session-pins";
import {
	applyRecordsForReader,
	isWithheldDecision,
	readerJournalLineage,
	WITHHELD_ENTRY_CUSTOM_TYPE,
	type WithheldState,
	withheldState,
} from "./withheld";

/**
 * Coarse lifecycle status of a session, derived from its last persisted message.
 *
 * - `complete` — the last assistant turn ended with no unanswered tool calls, i.e.
 *   the agent yielded control back to the user.
 * - `interrupted` — work was cut off mid-flight: a trailing assistant turn with
 *   pending tool calls, a trailing tool result the agent never continued from, or
 *   a length-truncated turn.
 * - `aborted` — the last assistant turn was cancelled by the user.
 * - `error` — the last assistant turn ended in an error.
 * - `pending` — a trailing user message with no assistant reply persisted after it.
 * - `unknown` — status could not be determined (empty/header-only session, or the
 *   final message was larger than the tail window that was read).
 */
export type SessionStatus = "complete" | "interrupted" | "aborted" | "error" | "pending" | "unknown";

/**
 * A session's file and its header: what a whole-id lookup reads of the session it finds
 * ({@link resolveResumableSession}), from the windows that hold the header alone. It holds no
 * entry's text, no message count and no status, so a caller of the lookup cannot read one it
 * did not read.
 */
export interface ResolvedSession {
	path: string;
	id: string;
	/** Working directory where the session was started. Empty string for old sessions. */
	cwd: string;
	title?: string;
	/** Path to the parent session (if this session was forked). */
	parentSessionPath?: string;
	/** Id of the session whose conversation this one continues in a new file (header `continuationOf`). */
	continuationOf?: string;
	created: Date;
	modified: Date;
	/**
	 * Persisted assistant turns; zero means the agent never replied (0-turn session).
	 * A whole-id lookup leaves this unset when the file runs past its first 4 KiB and the
	 * prefix holds no turn.
	 */
	assistantTurns?: number;
	/** File size in bytes on disk; used for compact list rendering. */
	size: number;
}

/**
 * A session as a listing shows it: its {@link ResolvedSession}, its message count, its entries' text
 * and its status.
 */
export interface SessionInfo extends ResolvedSession {
	messageCount: number;
	firstMessage: string;
	allMessagesText: string;
	/**
	 * Coarse lifecycle status from the session's last persisted message. Optional:
	 * synthesized {@link SessionInfo}s (cross-project stubs, tests) leave it unset.
	 */
	status?: SessionStatus;
}

export interface ResolvedSessionMatch {
	/** A whole id's match is its {@link ResolvedSession} alone; any other key's is read as a listing reads it. */
	session: ResolvedSession;
	/** `archive`: the match is a `gc --archive` copy and is restored when opened. */
	scope: "local" | "global" | "archive";
}

/** Lightweight metadata for a recent session, used in welcome/picker UI. */
export interface RecentSessionInfo {
	path: string;
	name: string;
	timeAgo: string;
}

const SESSION_LIST_PREFIX_BYTES = 4096;
/**
 * Tail window read to derive {@link SessionStatus}. Large enough to capture a
 * typical final assistant turn (thinking + text); when the final message exceeds
 * it the status falls back to `unknown` rather than misreporting.
 */
const SESSION_LIST_SUFFIX_BYTES = 32_768;
const SESSION_LIST_PARALLEL_THRESHOLD = 64;
const SESSION_LIST_MAX_WORKERS = 16;

/**
 * Memoizes {@link scanSessionFile} results keyed by stat identity so listing
 * refreshes (resume picker opens, startup recent-sessions, cross-project
 * scans) skip the open+read+parse for unchanged files. The `statSync` still
 * runs on every scan — it IS the invalidation check: a hit requires both
 * `mtimeMs` and `size` to match. This covers the two mutation paths:
 * - streaming appends grow `size` (and bump `mtimeMs`);
 * - `updateSessionTitle` rewrites the fixed-width title slot in place via
 *   `writeSync`, which leaves `size` unchanged but updates `mtimeMs`.
 * Negative results (unparseable files) are cached too, as `undefined` info.
 * Entries are small header objects, so a generous cap is cheap.
 *
 * A stat cannot tell a rewrite of the same size whose mtime matches: a
 * shared store's mtime is the millisecond its writer chose, and another
 * store's rewrite can choose the same one. So a scan that decides which file
 * opens ({@link resolveResumableSession}, the continuation searches such as
 * {@link findSessionContinuation}, {@link findMostRecentNonEmptySession})
 * takes no hit and leaves the cache as it is: it scans `fresh`, reading each
 * candidate's stored bytes again, with no title laid over their head, and
 * judges the header by the rule the id rows use
 * ({@link storedSessionHeaderRecord}), not by the listing's lenient read.
 */
const SESSION_SCAN_CACHE_MAX = 4096;

interface SessionScanCacheEntry {
	mtimeMs: number;
	size: number;
	info: SessionInfo | undefined;
}

type SessionScanCache = LRUCache<string, SessionScanCacheEntry>;

/** All {@link FileSessionStorage} instances view the same real filesystem, so they share one cache. */
const fileSessionScanCache: SessionScanCache = new LRUCache({ max: SESSION_SCAN_CACHE_MAX });
/** Other storages (in-memory test doubles) each carry their own cache to avoid cross-instance path collisions. */
const kScanCache = Symbol("session-listing.scanCache");

interface StorageWithScanCache extends SessionStorage {
	[kScanCache]?: SessionScanCache;
}

function getSessionScanCache(storage: SessionStorage): SessionScanCache {
	if (storage instanceof FileSessionStorage) return fileSessionScanCache;
	const holder = storage as StorageWithScanCache;
	if (!holder[kScanCache]) holder[kScanCache] = new LRUCache({ max: SESSION_SCAN_CACHE_MAX });
	return holder[kScanCache];
}

function sanitizeSessionName(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const firstLine = value.split(/\r?\n/)[0] ?? "";
	const stripped = firstLine.replace(/[\x00-\x1F\x7F]/g, "");
	const trimmed = stripped.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Format a time difference as a human-readable string */
function formatTimeAgo(date: Date): string {
	const now = Date.now();
	const diffMs = now - date.getTime();
	const diffMins = Math.floor(diffMs / 60000);
	const diffHours = Math.floor(diffMs / 3600000);
	const diffDays = Math.floor(diffMs / 86400000);

	if (diffMins < 1) return "just now";
	if (diffMins < 60) return `${diffMins}m ago`;
	if (diffHours < 24) return `${diffHours}h ago`;
	if (diffDays < 7) return `${diffDays}d ago`;
	return date.toLocaleDateString();
}

/**
 * Friendly display name for a session: explicit title, then first user prompt,
 * then a timestamp-based label. The raw UUID `id` is intentionally never used —
 * it is unfriendly and indistinguishable from neighboring sessions in the UI.
 */
export function sessionDisplayName(info: SessionInfo): string {
	const title = sanitizeSessionName(info.title);
	if (title) return title;
	const first =
		info.firstMessage && info.firstMessage !== "(no messages)" ? sanitizeSessionName(info.firstMessage) : undefined;
	if (first) return first;
	const created = info.created.getTime();
	const ts = Number.isFinite(created) ? created : info.modified.getTime();
	const date = new Date(ts);
	const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
	return `Untitled · ${time}`;
}

/**
 * Derive a {@link SessionStatus} from a tail window of a session file. Entries are
 * newline-terminated on write, so within the window only the first line can be a
 * partial fragment — it simply fails to parse and is skipped. We walk backwards to
 * the last `message` entry and classify by its role / stop reason, with the
 * fields `records` (the window's `entry_patch` records, in file order) set on it.
 */
function deriveSessionStatus(suffix: string, records: CustomEntry[], projection: ListingProjection): SessionStatus {
	if (!suffix) return "unknown";
	const lines = suffix.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		// Every persisted entry is `JSON.stringify(obj)` → starts with `{`. This
		// cheaply rejects blank lines and the leading partial fragment without
		// attempting to parse a multi-KB tail of a truncated line.
		if (line.charCodeAt(0) !== 123) continue;
		let entry: FileEntry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry?.type === "message" && entry.message) {
			const [effective] = applyRecordsForReader([entry, ...records], projection);
			return effective?.type === "message" ? statusFromTailMessage(effective.message) : "unknown";
		}
	}
	return "unknown";
}

interface TailMessage {
	role?: string;
	stopReason?: string;
	content?: unknown;
}

function isToolCallBlock(block: unknown): boolean {
	return typeof block === "object" && block !== null && (block as { type?: unknown }).type === "toolCall";
}

function statusFromTailMessage(message: TailMessage): SessionStatus {
	switch (message.role) {
		case "assistant": {
			switch (message.stopReason) {
				case "error":
					return "error";
				case "aborted":
					return "aborted";
				case "length":
					return "interrupted";
			}
			// A turn that ends without unanswered tool calls means the agent yielded
			// control back to the user — complete. Trailing tool calls (no tool
			// results after) mean the loop was cut off before running them.
			const content = message.content;
			if (Array.isArray(content) && content.some(isToolCallBlock)) return "interrupted";
			return "complete";
		}
		case "toolResult":
			// Tools ran but the agent never produced the following assistant turn.
			return "interrupted";
		case "user":
			// User message with no assistant reply persisted after it.
			return "pending";
		default:
			return "unknown";
	}
}

function decodeJsonStringFragment(value: string): string {
	const safeValue = value.endsWith("\\") ? value.slice(0, -1) : value;
	try {
		return JSON.parse(`"${safeValue}"`) as string;
	} catch {
		return safeValue
			.replace(/\\n/g, "\n")
			.replace(/\\r/g, "\r")
			.replace(/\\t/g, "\t")
			.replace(/\\"/g, '"')
			.replace(/\\\\/g, "\\");
	}
}

function extractStringProperty(source: string, name: string, startIndex = 0): string | undefined {
	const propertyIndex = source.indexOf(`"${name}"`, startIndex);
	if (propertyIndex === -1) return undefined;

	const colonIndex = source.indexOf(":", propertyIndex + name.length + 2);
	if (colonIndex === -1) return undefined;

	let valueIndex = colonIndex + 1;
	while (valueIndex < source.length) {
		const char = source.charCodeAt(valueIndex);
		if (char !== 32 && char !== 9 && char !== 10 && char !== 13) break;
		valueIndex++;
	}
	if (source.charCodeAt(valueIndex) !== 34) return undefined;

	const valueStart = valueIndex + 1;
	let escaped = false;
	for (let i = valueStart; i < source.length; i++) {
		const char = source.charCodeAt(i);
		if (escaped) {
			escaped = false;
			continue;
		}
		if (char === 92) {
			escaped = true;
			continue;
		}
		if (char === 34) {
			return decodeJsonStringFragment(source.slice(valueStart, i));
		}
	}

	return decodeJsonStringFragment(source.slice(valueStart));
}

function countRoleMarkers(content: string, role: "assistant" | "user" | "message"): number {
	const key = role === "message" ? '"type"' : '"role"';
	const want = role === "message" ? "message" : role;
	let count = 0;
	let index = 0;
	while (index < content.length) {
		const keyIndex = content.indexOf(key, index);
		if (keyIndex === -1) break;
		const colonIndex = content.indexOf(":", keyIndex + key.length);
		if (colonIndex === -1) break;
		const value = extractStringProperty(content, role === "message" ? "type" : "role", keyIndex);
		if (value === want) count++;
		index = colonIndex + 1;
	}
	return count;
}

function countMessageMarkers(content: string): number {
	return countRoleMarkers(content, "message");
}

function countAssistantMarkers(content: string): number {
	return countRoleMarkers(content, "assistant");
}

type TurnEntry = SessionMessageEntry & { message: Message };

/**
 * The entry of a complete `message` record line when it is a user or
 * assistant turn. JSON escapes quotes inside strings, so a bare `"user"` or
 * `"assistant"` can only be a key or value: lines without either skip the
 * parse, and large non-turn records (memory recall, tool results) cost one
 * substring scan. Malformed or partial lines return undefined.
 */
function parseTurnLine(line: string): TurnEntry | undefined {
	if (!line.includes('"user"') && !line.includes('"assistant"')) return undefined;
	let record: FileEntry;
	try {
		record = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (record?.type !== "message") return undefined;
	const role = record.message?.role;
	return role === "user" || role === "assistant" ? (record as TurnEntry) : undefined;
}

/** The `entry_patch` record of a complete line; only a line that names the record's type is parsed. */
function parseEntryPatchLine(line: string): CustomEntry | undefined {
	if (!line.includes(ENTRY_PATCH_CUSTOM_TYPE)) return undefined;
	let value: CustomEntry;
	try {
		value = JSON.parse(line);
	} catch {
		return undefined;
	}
	return isRecord(value) && isEntryPatchRecord(value) ? value : undefined;
}

function extractFirstDisplayMessageFromPrefix(content: string): string | undefined {
	let fallback: string | undefined;
	let index = content.indexOf('"role"');

	while (index !== -1) {
		const role = extractStringProperty(content, "role", index);
		const text = extractStringProperty(content, "content", index) ?? extractStringProperty(content, "text", index);
		if (text) {
			if (role === "user") return text;
			if (!fallback && (role === "developer" || role === "assistant")) fallback = text;
		}
		index = content.indexOf('"role"', index + 6);
	}

	return fallback;
}

interface SessionListHeader {
	type: "session";
	id: string;
	cwd?: string;
	title?: string;
	hasTitleSlot: boolean;
	parentSession?: string;
	continuationOf?: string;
	timestamp?: string;
}

function normalizeTitleOverride(title: unknown): string | null | undefined {
	if (typeof title !== "string") return undefined;
	return title.trim() ? title : null;
}

function sessionListHeaderFromRecord(
	record: Record<string, unknown> | SessionHeader | undefined,
	titleOverride: string | null | undefined,
	hasTitleSlot: boolean,
): SessionListHeader | undefined {
	if (record?.type !== "session" || typeof record.id !== "string") return undefined;
	return {
		type: "session",
		id: record.id,
		cwd: typeof record.cwd === "string" ? record.cwd : undefined,
		title:
			titleOverride === null
				? undefined
				: (titleOverride ?? (typeof record.title === "string" ? record.title : undefined)),
		hasTitleSlot,
		parentSession: typeof record.parentSession === "string" ? record.parentSession : undefined,
		continuationOf: typeof record.continuationOf === "string" ? record.continuationOf : undefined,
		timestamp: typeof record.timestamp === "string" ? record.timestamp : undefined,
	};
}

/**
 * The header a scan that decides which file opens judges `file` by: its
 * stored header, by the rule the id rows use ({@link storedSessionHeaderRecord}),
 * from `head`, the file's first bytes as stored, or, when the header line
 * does not end within them and the file is longer, from a read of the header
 * window ({@link SESSION_HEADER_PREFIX_BYTES}). `undefined` when the file has
 * none: its header line is no session header, or does not end within the
 * window. Its title is the one the storage lays over the head for display
 * (`title`, from the read that gave the head), as the listing reads it, and
 * otherwise the stored title slot's; the title decides no header.
 */
async function storedListHeader(
	file: string,
	storage: SessionStorage,
	head: string,
	title: SessionTitleUpdate | undefined,
	size: number,
): Promise<SessionListHeader | undefined> {
	let stored = storedSessionHeaderRecord(head);
	if (stored === undefined && size > SESSION_LIST_PREFIX_BYTES) {
		const [window, , windowTitle] = await readStoredSlices(storage, file, SESSION_HEADER_PREFIX_BYTES, 0);
		stored = storedSessionHeaderRecord(window);
		title = windowTitle;
	}
	if (!stored?.header) return undefined;
	const slot = title ? slottedTitle(title) : stored.slot;
	return sessionListHeaderFromRecord(stored.header, normalizeTitleOverride(slot?.title), slot !== undefined);
}

/**
 * The adoption head a listing judges a file's identity from, with the title the storage lays over it for display,
 * if any (see {@link readListSlices}). Strict lookup reads physical bytes separately.
 */
interface AdoptionListHead {
	head: string;
	title?: SessionTitleUpdate;
}

/**
 * A listing's read of `file`: its first {@link SESSION_LIST_PREFIX_BYTES} and
 * last `suffixBytes` for display, and the adoption head {@link listedHeader}
 * judges its identity from. File storage uses its original three-argument
 * display read, restoring a removed BOM only when another remains; this
 * preserves legacy overrides and does not claim to recover physical bytes
 * for strict lookup. Other backends keep their stored head and separate
 * title, and may read the display head again when their BOM decoding differs.
 */
async function readListSlices(
	storage: SessionStorage,
	file: string,
	suffixBytes: number,
	size: number,
): Promise<[content: string, suffix: string, adoption: AdoptionListHead]> {
	const [head, suffix, title] = await readAdoptionSlices(storage, file, SESSION_LIST_PREFIX_BYTES, suffixBytes, size);
	const adoption = { head, title };
	if (head.startsWith("\uFEFF")) {
		if (storage instanceof FileSessionStorage) return [head.slice(1), suffix, adoption];
		const [content, shownSuffix] = await storage.readTextSlices(file, SESSION_LIST_PREFIX_BYTES, suffixBytes);
		return [content, shownSuffix, adoption];
	}
	return [title ? overlayTitleSlotPrefix(head, SESSION_LIST_PREFIX_BYTES, title) : head, suffix, adoption];
}

/**
 * The header a listing shows `file` under. The load's parser decides both the
 * identity and the title, including a physical slot, a late header title, and
 * stream-specific byte-order marks. A title kept beside an indexed transcript
 * overrides the stored slot just as during a load; a blank title clears the
 * display name. The display parse cannot supply an identity or override the
 * adopted title, even when it finds a different header or no header.
 */
async function listedHeader(
	file: string,
	storage: SessionStorage,
	adoption: AdoptionListHead,
	size: number,
): Promise<SessionListHeader | undefined> {
	const adopted = await sessionHeaderAdoption(file, storage, size, adoption.head, SESSION_LIST_PREFIX_BYTES);
	const title = adoption.title ? slottedTitle(adoption.title).title : adopted.header?.title;
	return sessionListHeaderFromRecord(
		adopted.header,
		normalizeTitleOverride(title) ?? null,
		adoption.title !== undefined || adopted.titleSlot !== undefined,
	);
}

/**
 * The header {@link listedHeader} names `file` under, from one read of its first {@link SESSION_LIST_PREFIX_BYTES}
 * bytes for adoption: no tail or line scan. Only a first record that does not end within them, or an ambiguous
 * streamed blank first line, is read further. `undefined` when the load adopts no header or the file cannot be read.
 */
async function adoptedListHeader(
	file: string,
	storage: SessionStorage,
	size: number,
): Promise<SessionListHeader | undefined> {
	try {
		return await retryRacedRead(async () => {
			const [head, , title] = await readAdoptionSlices(storage, file, SESSION_LIST_PREFIX_BYTES, 0, size);
			return listedHeader(file, storage, { head, title }, size);
		});
	} catch {
		return undefined;
	}
}

interface ListingProjection {
	window: true;
	state: WithheldState;
	decisions: readonly FileEntry[];
	invalid?: ReadonlySet<string>;
}

/** The decisions a journal the windows hold whole (`complete`) takes, read from it alone. */
function completeProjection(complete: FileEntry[]): ListingProjection {
	const journalLineage = readerJournalLineage(complete.find(entry => entry.type === "session"));
	return {
		window: true,
		decisions: complete.filter(entry => entry.type === "custom"),
		state: withheldState(complete),
		invalid: invalidSummaryIds(complete, { journalLineage }),
	};
}

/**
 * The decisions a listing's windows (`window`) take from the whole journal: from `complete`, the journal when the
 * windows hold all of it, else from a read of the journal.
 */
async function listingProjection(
	file: string,
	storage: SessionStorage,
	window: FileEntry[],
	complete?: FileEntry[],
): Promise<ListingProjection> {
	if (complete) return completeProjection(complete);
	const decisions = await readWithheldDecisions(file, storage);
	if (window.some(entry => entry.type === "compaction") || decisions.length > 0) {
		const projection = await readSessionReaderProjection(file, storage, window, { matchWindowRecords: true });
		return { window: true, ...projection };
	}
	return { window: true, decisions, state: withheldState(decisions) };
}

/**
 * The title a listing shows: the header's; without one, unless the header has a title slot (a cleared slot
 * suppresses the fallback), the short summary of the head's last compaction.
 */
function listedTitle(header: SessionListHeader, entries: FileEntry[]): string | undefined {
	if (header.title !== undefined || header.hasTitleSlot) return header.title;
	let shortSummary: string | undefined;
	for (const entry of entries) {
		if (entry.type === "compaction" && typeof entry.shortSummary === "string") shortSummary = entry.shortSummary;
	}
	return shortSummary;
}

function getSessionListWorkerCount(fileCount: number): number {
	if (fileCount <= SESSION_LIST_PARALLEL_THRESHOLD) return 1;
	return Math.min(
		SESSION_LIST_MAX_WORKERS,
		os.availableParallelism(),
		Math.ceil(fileCount / SESSION_LIST_PARALLEL_THRESHOLD),
	);
}

interface SessionScanOptions {
	withStatus: boolean;
	fresh?: boolean;
}

/**
 * Scan a single session file into a {@link SessionInfo}. Reads the 4 KB
 * prefix, plus the 32 KB tail when `withStatus` is set; a record the windows
 * miss is recovered by one {@link SessionStorage.scanLines} pass. A full
 * rewrite between two chunks of that pass fails it: the scan then runs again
 * from a new stat, so every field of the result, and the stat it is cached
 * under, come from one body. A whole-id lookup reads the windows alone
 * ({@link scanSessionHead}).
 *
 * `entry_patch` records apply as follows. The records of the prefix and of
 * the tail window apply to the entries the prefix holds and to the last turn
 * the status reads. The records the line pass read, from the file's start to
 * the line it stopped at, then the tail window's, apply to the prompt that
 * pass finds. A record past the prefix that the tail window misses and the
 * pass did not reach is not read. The text cut from the prefix's partial
 * line, which the prompt falls back to when no pass finds one (a storage
 * without `scanLines`, or a pass a full rewrite raced past the retries),
 * takes no record. The search text holds the messages of the file's first
 * 4 KB as stored, and the prompt the pass finds: a record that shortens an
 * entry brings no later text into it.
 */
async function scanSessionFile(
	file: string,
	storage: SessionStorage,
	{ withStatus, fresh = false }: SessionScanOptions,
	knownStat?: SessionStorageStat,
): Promise<SessionInfo | undefined> {
	let passes = 0;
	try {
		return await retryRacedRead(() => {
			passes++;
			return scanSessionFileOnce(file, storage, withStatus, passes === 1 ? knownStat : undefined, {
				lastPass: passes > RACED_READ_RETRIES,
				fresh,
			});
		});
	} catch {
		return undefined;
	}
}

/**
 * One pass of {@link scanSessionFile}. A full rewrite that races its line
 * scan fails the pass with `SessionReadConflictError`, except on the
 * `lastPass`, which keeps the bounded windows' evidence instead. A `fresh`
 * pass, for a scan that decides which file opens, reads the file's stored
 * bytes whatever the cache holds for its stat (another store can rewrite a
 * file to another session with its size and time unchanged), judges its
 * header by the stored-header rule ({@link storedListHeader}) instead of the
 * listing's lenient read, and caches nothing. Any other pass reads the
 * display bytes for prompt and status, cached by stat. Its row names the file
 * by the header and title its load adopts ({@link listedHeader}), judged from
 * the adoption head ({@link readListSlices}).
 */
async function scanSessionFileOnce(
	file: string,
	storage: SessionStorage,
	withStatus: boolean,
	knownStat: SessionStorageStat | undefined,
	options: { lastPass: boolean; fresh: boolean },
): Promise<SessionInfo | undefined> {
	let stat: SessionStorageStat;
	// A key-indexed store answers the synchronous stat only for a path it loaded.
	if (!knownStat) await storage.load?.({ paths: [file] });
	try {
		stat = knownStat ?? storage.statSync(file);
	} catch {
		// Missing/unstatable file: no stat identity to cache under.
		return undefined;
	}
	const cache = getSessionScanCache(storage);
	// `withStatus` (the tail window) changes what a scan reads and returns, so
	// each variant is cached under its own key.
	const cacheKey = `${withStatus ? "s" : "h"}\0${file}`;
	const cached = cache.get(cacheKey);
	if (!options.fresh && cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
		return cached.info ? { ...cached.info } : undefined;
	}
	try {
		const suffixBytes = withStatus ? SESSION_LIST_SUFFIX_BYTES : 0;
		let content: string;
		let suffix: string;
		let title: SessionTitleUpdate | undefined;
		let adoption: AdoptionListHead | undefined;
		if (options.fresh) {
			[content, suffix, title] = await readStoredSlices(storage, file, SESSION_LIST_PREFIX_BYTES, suffixBytes);
		} else {
			[content, suffix, adoption] = await readListSlices(storage, file, suffixBytes, stat.size);
		}
		const { size, mtime } = stat;
		const headEntries = parseJsonlLenient<FileEntry>(content).filter(isRecord);
		const tailRecords = entryPatchRecordsIn(suffix) as CustomEntry[];
		const header = options.fresh
			? await storedListHeader(file, storage, content, title, size)
			: adoption && (await listedHeader(file, storage, adoption, size));
		if (!header) {
			// Cache the negative result too: an unparseable file stays unparseable
			// until its stat identity changes.
			if (!options.fresh) cache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, info: undefined });
			return undefined;
		}
		const tailEntries = parseJsonlLenient<FileEntry>(suffix).filter(isRecord);
		const storedHead = adoption?.head ?? content;
		const complete =
			size <= suffixBytes && Buffer.byteLength(suffix) < suffixBytes
				? tailEntries
				: size <= SESSION_LIST_PREFIX_BYTES && Buffer.byteLength(storedHead) < SESSION_LIST_PREFIX_BYTES
					? parseJsonlLenient<FileEntry>(storedHead).filter(isRecord)
					: undefined;
		const projection = await listingProjection(file, storage, [...headEntries, ...tailEntries], complete);
		const entries = applyRecordsForReader([...headEntries, ...tailRecords], projection);

		let parsedMessageCount = 0;
		let assistantTurns = 0;
		let firstMessage = "";
		const allMessages: string[] = [];

		for (let i = 0; i < headEntries.length; i++) {
			const entry = entries[i]!;
			const raw = headEntries[i]!;
			if (raw.type === "message" && raw.message) {
				parsedMessageCount++;
				if (raw.message.role === "assistant") assistantTurns++;
			}
			const message = entry.type === "message" ? entry.message : undefined;
			const withheld = entry.type === "custom_message" && entry.customType === WITHHELD_ENTRY_CUSTOM_TYPE;
			const role = message?.role ?? (withheld && raw.type === "message" ? raw.message?.role : undefined);
			let messageText = "";
			if (withheld && (role === "user" || role === "assistant")) {
				messageText = textContent(entry.content, " ");
			} else if (message?.role === "user" || message?.role === "assistant") {
				messageText = textContent(message.content, " ");
			}
			if (!messageText) continue;
			allMessages.push(messageText);
			if (!firstMessage && role === "user") firstMessage = messageText;
		}

		assistantTurns = Math.max(assistantTurns, countAssistantMarkers(content), countAssistantMarkers(suffix));
		// Records between the bounded windows go unseen: a first prompt behind a
		// large leading entry (memory recall, attachment) or a reply (after a
		// `/skill:` invocation), and an assistant record that fits in neither
		// window. Recover both in one line-boundary pass rather than trusting the gap.
		const needPrompt = !firstMessage;
		const needTurn = assistantTurns === 0;
		if ((needPrompt || needTurn) && size > SESSION_LIST_PREFIX_BYTES && storage.scanLines) {
			let promptEntry: TurnEntry | undefined;
			// The records the scan read while it looked for the prompt, in file order.
			const scannedRecords: CustomEntry[] = [];
			let turn = false;
			try {
				await storage.scanLines(file, line => {
					const record = needPrompt ? parseEntryPatchLine(line) : undefined;
					if (record) {
						scannedRecords.push(record);
						return false;
					}
					const entry = parseTurnLine(line);
					if (entry?.message.role === "assistant" && needTurn) {
						turn = true;
					} else if (
						entry?.message.role === "user" &&
						needPrompt &&
						!promptEntry &&
						textContent(entry.message.content, " ")
					) {
						promptEntry = entry;
					}
					return (!needPrompt || promptEntry !== undefined) && (!needTurn || turn);
				});
			} catch (error) {
				// A full rewrite raced the scan, which may have read two bodies: read the
				// file again from a new stat (see scanSessionFile), or past the retries
				// keep only the bounded-window evidence. A backend that fails otherwise
				// keeps what the scan found before it failed.
				if (error instanceof SessionReadConflictError) {
					if (!options.lastPass) throw error;
					promptEntry = undefined;
					turn = false;
				}
			}
			if (turn) assistantTurns = 1;
			if (promptEntry) {
				const promptProjection = complete
					? projection
					: await listingProjection(file, storage, [promptEntry, ...scannedRecords, ...tailRecords]);
				const [effective] = applyRecordsForReader(
					[promptEntry, ...scannedRecords, ...tailRecords],
					promptProjection,
				);
				const projectedContent =
					effective?.type === "message" && effective.message.role === "user"
						? effective.message.content
						: effective?.type === "custom_message" && effective.customType === WITHHELD_ENTRY_CUSTOM_TYPE
							? effective.content
							: "";
				const prompt = textContent(projectedContent, " ").slice(0, SESSION_LIST_PREFIX_BYTES);
				if (prompt) {
					firstMessage = prompt;
					allMessages.unshift(prompt);
				}
			}
		}
		// A partial JSON line cannot be projected as an entry. Only use that
		// fallback when there are no decisions that could change its body.
		if (!projection.decisions.some(isWithheldDecision)) {
			firstMessage ||= extractFirstDisplayMessageFromPrefix(content) ?? "";
		}
		const messageCount = Math.max(parsedMessageCount, countMessageMarkers(content));
		const info: SessionInfo = {
			path: file,
			id: header.id,
			cwd: header.cwd ?? "",
			title: listedTitle(header, entries),
			parentSessionPath: header.parentSession,
			continuationOf: header.continuationOf,
			created: new Date(header.timestamp ?? ""),
			modified: mtime,
			messageCount,
			assistantTurns,
			size,
			firstMessage: firstMessage || "(no messages)",
			allMessagesText: allMessages.length > 0 ? allMessages.join(" ") : firstMessage,
			status: withStatus ? deriveSessionStatus(suffix, tailRecords, projection) : undefined,
		};
		// The cache keeps its own shallow copy; hits also hand out copies, so
		// callers can never mutate the shared cached object.
		if (!options.fresh) cache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, info: { ...info } });
		return info;
	} catch (error) {
		// A raced read runs the whole scan again from a new stat (see scanSessionFile).
		if (error instanceof SessionReadConflictError) throw error;
		return undefined;
	}
}

/**
 * What a whole-id lookup reads of `file` ({@link sessionHoldingId}): its stat, and its header judged by the
 * stored-header rule ({@link storedListHeader}) from the file's 4 KB prefix as stored now (the stored header
 * window only when the header line runs past it), with nothing cached. No other byte is read, so no entry's
 * text, no message count and no status is known, and the {@link ResolvedSession} holds none: `assistantTurns` is unset when the
 * prefix holds no turn of a file longer than it, and a compaction's title is taken only when the prefix holds
 * the whole journal. A full rewrite that races the read runs it again from a new stat.
 */
async function scanSessionHead(file: string, storage: SessionStorage): Promise<ResolvedSession | undefined> {
	try {
		return await retryRacedRead(async () => {
			// A key-indexed store answers the synchronous stat only for a path it loaded.
			await storage.load?.({ paths: [file] });
			let stat: SessionStorageStat;
			try {
				stat = storage.statSync(file);
			} catch {
				return undefined;
			}
			try {
				const [content, , title] = await readStoredSlices(storage, file, SESSION_LIST_PREFIX_BYTES, 0);
				const { size, mtime } = stat;
				const header = await storedListHeader(file, storage, content, title, size);
				if (!header) return undefined;
				const headEntries = parseJsonlLenient<FileEntry>(content).filter(isRecord);
				const complete =
					size <= SESSION_LIST_PREFIX_BYTES && Buffer.byteLength(content) < SESSION_LIST_PREFIX_BYTES;
				let assistantTurns = 0;
				for (const entry of headEntries) {
					if (entry.type === "message" && entry.message?.role === "assistant") assistantTurns++;
				}
				assistantTurns = Math.max(assistantTurns, countAssistantMarkers(content));
				return {
					path: file,
					id: header.id,
					cwd: header.cwd ?? "",
					title: listedTitle(
						header,
						complete ? applyRecordsForReader(headEntries, completeProjection(headEntries)) : [],
					),
					parentSessionPath: header.parentSession,
					continuationOf: header.continuationOf,
					created: new Date(header.timestamp ?? ""),
					modified: mtime,
					// A turn the prefix misses is unknown, not absent.
					assistantTurns: assistantTurns === 0 && size > SESSION_LIST_PREFIX_BYTES ? undefined : assistantTurns,
					size,
				};
			} catch (error) {
				// A raced read runs the whole scan again from a new stat.
				if (error instanceof SessionReadConflictError) throw error;
				return undefined;
			}
		});
	} catch {
		return undefined;
	}
}

async function collectSessionsFromFileStride<T>(
	files: readonly string[],
	scan: (file: string) => Promise<T | undefined>,
	startIndex: number,
	stride: number,
): Promise<T[]> {
	const sessions: T[] = [];

	for (let i = startIndex; i < files.length; i += stride) {
		const session = await scan(files[i]);
		if (session) sessions.push(session);
	}

	return sessions;
}

/** The rows `scan` returns for `files`, newest first, read by a bounded number of workers striding over `files`. */
async function collectSessions<T extends Pick<ResolvedSession, "modified" | "created" | "path">>(
	files: readonly string[],
	scan: (file: string) => Promise<T | undefined>,
): Promise<T[]> {
	const workerCount = getSessionListWorkerCount(files.length);
	const sessions =
		workerCount === 1
			? await collectSessionsFromFileStride(files, scan, 0, 1)
			: (
					await Promise.all(
						Array.from({ length: workerCount }, (_, workerIndex) =>
							collectSessionsFromFileStride(files, scan, workerIndex, workerCount),
						),
					)
				).flat();

	return sessions.sort(compareNewestFirst);
}

/**
 * The sessions `files` hold, newest first. `fresh` (a lookup that opens what it finds) reads each head as stored
 * now, judges stored headers and caches nothing ({@link scanSessionFileOnce}); a listing keeps the cache.
 */
function collectSessionsFromFiles(
	files: string[],
	storage: SessionStorage,
	options: SessionScanOptions,
): Promise<SessionInfo[]> {
	return collectSessions(files, file => scanSessionFile(file, storage, options));
}

/** Newest `modified` first; ties break on `created`, then path, so every listing orders alike. */
function compareNewestFirst(
	a: Pick<SessionInfo, "modified" | "created" | "path">,
	b: Pick<SessionInfo, "modified" | "created" | "path">,
): number {
	return (
		b.modified.getTime() - a.modified.getTime() ||
		b.created.getTime() - a.created.getTime() ||
		b.path.localeCompare(a.path)
	);
}

/**
 * `files` with their stats, newest modification time first, by the whole milliseconds of `modified` that
 * {@link compareNewestFirst} compares, or by `compare` when supplied. The stats come from the storage's
 * synchronous stat, so no file is read. A file that is gone is left out.
 */
function statNewestFirst(
	files: readonly string[],
	storage: SessionStorage,
	compare = (a: StatedSessionFile, b: StatedSessionFile) => b.stat.mtime.getTime() - a.stat.mtime.getTime(),
): StatedSessionFile[] {
	const stated: StatedSessionFile[] = [];
	for (const file of files) {
		try {
			stated.push({ file, stat: storage.statSync(file) });
		} catch {
			// Gone since the listing.
		}
	}
	return stated.sort(compare);
}

/** The index just past the files of `stated` from `start` on that share the modification time of `stated[start]`. */
function timeGroupEnd(stated: readonly StatedSessionFile[], start: number): number {
	const time = stated[start].stat.mtime.getTime();
	let end = start + 1;
	while (end < stated.length && stated[end].stat.mtime.getTime() === time) end++;
	return end;
}

/**
 * The sessions of `stated` from file `from` on, grouped by modification time and ordered as
 * {@link collectSessionsFromFiles}. `needed` bounds each batch by the minimum number of files the caller
 * must read to fill its remaining page, rounded up to whole time groups so ties keep their total order.
 * Without a page, only the next time group is read. A file that is no session is left out.
 */
async function* sessionGroups(
	stated: readonly StatedSessionFile[],
	storage: SessionStorage,
	withStatus: boolean,
	from = 0,
	fresh = false,
	needed: () => number = () => 1,
): AsyncGenerator<{ sessions: SessionInfo[]; start: number; end: number }> {
	for (let start = from; start < stated.length;) {
		let end = timeGroupEnd(stated, start);
		const minimum = needed();
		while (end < stated.length && end - start < minimum) end = timeGroupEnd(stated, end);
		const batch = stated.slice(start, end);
		const { results } = await mapWithConcurrencyLimit(
			batch,
			storage instanceof FileSessionStorage
				? getSessionListWorkerCount(batch.length)
				: Math.min(SESSION_LIST_MAX_WORKERS, batch.length),
			({ file, stat }) => scanSessionFile(file, storage, { withStatus, fresh }, stat),
		);
		for (let groupStart = start; groupStart < end;) {
			const groupEnd = timeGroupEnd(stated, groupStart);
			const sessions = results
				.slice(groupStart - start, groupEnd - start)
				.filter((session): session is SessionInfo => session !== undefined);
			yield { sessions: sessions.sort(compareNewestFirst), start: groupStart, end: groupEnd };
			groupStart = groupEnd;
		}
		start = end;
	}
}

/**
 * The first {@link SESSION_LIST_PREFIX_BYTES} of each readable file, as stored,
 * with a leading U+FEFF kept and no title projection: in batches where the storage
 * supports {@link SessionStorage.readStoredHeads}, else through {@link readStoredSlices}
 * for each file. A failed batch falls back to individual physical reads.
 */
async function readSessionHeads(files: readonly string[], storage: SessionStorage): Promise<Map<string, string>> {
	if (storage.readStoredHeads) {
		try {
			return await storage.readStoredHeads(files, SESSION_LIST_PREFIX_BYTES);
		} catch {
			// Isolate unreadable files as the per-file path does.
		}
	}
	const { results } = await mapWithConcurrencyLimit(
		[...files],
		getSessionListWorkerCount(files.length),
		async file => {
			try {
				return (await readStoredSlices(storage, file, SESSION_LIST_PREFIX_BYTES, 0))[0];
			} catch {
				return undefined;
			}
		},
	);
	const heads = new Map<string, string>();
	for (let i = 0; i < files.length; i++) {
		const head = results[i];
		if (head !== undefined) heads.set(files[i], head);
	}
	return heads;
}

/**
 * Promote orphaned `<basename>.jsonl.<snowflake>.bak` backups created by the
 * EPERM-rewrite path back to their primary path when the primary is missing.
 * This runs once per session-dir scan, before the main `*.jsonl` glob, so a
 * crash between the two renames in the EPERM-rewrite path does not leave the
 * user's last good state stranded outside the loader's view.
 *
 * Exported for testing.
 */
export async function recoverOrphanedBackups(sessionDir: string, storage: SessionStorage): Promise<void> {
	let backups: string[];
	try {
		backups = storage.listFilesSync(sessionDir, "*.bak");
	} catch {
		return;
	}
	if (backups.length === 0) return;
	// For each primary path, pick the newest backup (highest mtime) as the recovery source.
	const candidates = new Map<string, { backup: string; mtimeMs: number }>();
	for (const backup of backups) {
		const name = path.basename(backup);
		// Expect "<primary>.<snowflake>.bak" where <primary> ends in ".jsonl".
		if (!name.endsWith(".bak")) continue;
		const trimmed = name.slice(0, -".bak".length);
		const dotIdx = trimmed.lastIndexOf(".");
		if (dotIdx <= 0) continue;
		const primaryName = trimmed.slice(0, dotIdx);
		if (!primaryName.endsWith(".jsonl")) continue;
		// The primary is the backup's sibling: strip the suffix from the listed path instead of
		// re-joining `sessionDir`, so the key keeps the storage's own spelling of the directory.
		const primaryPath = backup.slice(0, backup.length - (name.length - primaryName.length));
		let mtimeMs = 0;
		try {
			mtimeMs = storage.statSync(backup).mtimeMs;
		} catch {
			continue;
		}
		const existing = candidates.get(primaryPath);
		if (!existing || mtimeMs > existing.mtimeMs) {
			candidates.set(primaryPath, { backup, mtimeMs });
		}
	}
	for (const [primaryPath, { backup }] of candidates) {
		if (storage.existsSync(primaryPath)) continue;
		try {
			await storage.rename(backup, primaryPath);
			logger.warn("Recovered orphaned session backup", {
				sessionFile: primaryPath,
				backupPath: backup,
			});
		} catch (err) {
			logger.warn("Failed to recover orphaned session backup", {
				sessionFile: primaryPath,
				backupPath: backup,
				error: toError(err).message,
			});
		}
	}
}

/**
 * Session files of `sessionDir` plus `siblingDirs`, after promoting
 * `sessionDir`'s orphaned backups. The siblings belong to other working
 * directories (see `worktreeSessionDirs`), so their backups stay theirs.
 */
async function listSessionDirFiles(
	sessionDir: string,
	storage: SessionStorage,
	siblingDirs: readonly string[] = [],
): Promise<string[]> {
	// A shared store (`session.storage: sql`) may hold sessions another
	// process wrote since this one loaded its view of these directories.
	await storage.refresh?.({ dirs: [sessionDir, ...siblingDirs] });
	return listLoadedSessionDirFiles(sessionDir, storage, siblingDirs);
}

/** {@link listSessionDirFiles} over directories the storage has already loaded. */
async function listLoadedSessionDirFiles(
	sessionDir: string,
	storage: SessionStorage,
	siblingDirs: readonly string[] = [],
): Promise<string[]> {
	await recoverOrphanedBackups(sessionDir, storage);
	return [sessionDir, ...siblingDirs].flatMap(dir => storage.listFilesSync(dir, "*.jsonl"));
}

async function scanSessionDir(
	sessionDir: string,
	storage: SessionStorage,
	withStatus: boolean,
	fresh = false,
): Promise<SessionInfo[]> {
	try {
		const files = await listSessionDirFiles(sessionDir, storage);
		return await collectSessionsFromFiles(files, storage, { withStatus, fresh });
	} catch {
		return [];
	}
}

async function scanSessionDirReadOnly(
	sessionDir: string,
	storage: SessionStorage,
	withStatus: boolean,
): Promise<SessionInfo[]> {
	try {
		await storage.refresh?.({ dirs: [sessionDir] });
		const files = storage.listFilesSync(sessionDir, "*.jsonl");
		return await collectSessionsFromFiles(files, storage, { withStatus });
	} catch {
		return [];
	}
}

/**
 * List sessions in a resolved session directory (newest first), reading each
 * file's lifecycle {@link SessionStatus}.
 */
export function listSessions(sessionDir: string, storage: SessionStorage): Promise<SessionInfo[]> {
	return scanSessionDir(sessionDir, storage, true);
}

/**
 * List sessions without repairing orphaned backups or mutating the directory.
 */
export function listSessionsReadOnly(sessionDir: string, storage: SessionStorage): Promise<SessionInfo[]> {
	return scanSessionDirReadOnly(sessionDir, storage, true);
}

/**
 * The session files of every project directory under `sessionsRoot`, after one load of every path a
 * shared store (`session.storage: sql`) holds: one read of the store's paths, sizes and times, no
 * content. File storage lists bucket by bucket and keeps one name per physical file.
 */
async function projectSessionFiles(storage: SessionStorage, sessionsRoot: string): Promise<string[]> {
	await storage.refresh?.();
	return storage instanceof FileSessionStorage
		? await dedupeRealPaths(await scanBucketFiles(sessionsRoot, "*.jsonl"))
		: storage.listFilesSync(sessionsRoot, "*/*.jsonl");
}

/** List all sessions across all project directories (newest first). */
export function listAllSessions(
	storage: SessionStorage = defaultSessionStorage(),
	sessionsRoot: string = getSessionsDir(),
): Promise<SessionInfo[]> {
	return scanAllSessions(storage, sessionsRoot, false);
}

/** {@link listAllSessions}; `fresh` reads stored headers and caches nothing (see {@link scanSessionFileOnce}). */
async function scanAllSessions(storage: SessionStorage, sessionsRoot: string, fresh: boolean): Promise<SessionInfo[]> {
	try {
		return await collectSessionsFromFiles(await projectSessionFiles(storage, sessionsRoot), storage, {
			withStatus: true,
			fresh,
		});
	} catch {
		return [];
	}
}

/**
 * Where a {@link listSessionPage} page starts: the first file, in the listing's newest-first file order, of
 * the modification time it starts in, and how many sessions from there earlier pages gave (it may reach
 * past that time: `{ file: 0, skip: n }` starts after the listing's first `n` sessions).
 */
export interface SessionPageCursor {
	file: number;
	skip: number;
}

/** A page of a listing ({@link listSessionPage}). */
export interface SessionPage {
	sessions: SessionInfo[];
	/** The session files the listing holds, read or not. */
	files: number;
	/** Where the next page starts; `undefined` once this page reached the listing's last file. */
	next: SessionPageCursor | undefined;
}

/**
 * At most `limit` sessions of a listing, from `cursor` on: the sessions of `sessionDir`, its orphaned
 * backups recovered first ({@link listSessions}), or without it those of every project directory under
 * `sessionsRoot` ({@link listAllSessions}). They come in the order such a listing gives with `pinnedIds`
 * first among the sessions of one modification time, and only the files of the times the page reaches
 * are read, each with its status, one time at a time ({@link sessionGroups}): a session older than the
 * page is never read. The files are counted from the store's paths and times alone, so `files` counts a
 * file that does not read as a session too.
 */
export async function listSessionPage(
	storage: SessionStorage,
	options: {
		sessionDir?: string;
		sessionsRoot?: string;
		cursor?: SessionPageCursor;
		limit: number;
		pinnedIds: ReadonlySet<string>;
	},
): Promise<SessionPage> {
	let stated: StatedSessionFile[];
	try {
		const files =
			options.sessionDir !== undefined
				? await listSessionDirFiles(options.sessionDir, storage)
				: await projectSessionFiles(storage, options.sessionsRoot ?? getSessionsDir());
		stated = statNewestFirst(files, storage);
	} catch {
		return { sessions: [], files: 0, next: undefined };
	}
	const sessions: SessionInfo[] = [];
	let skip = options.cursor?.skip ?? 0;
	for await (const group of sessionGroups(
		stated,
		storage,
		true,
		options.cursor?.file ?? 0,
		false,
		() => skip + options.limit - sessions.length,
	)) {
		const ordered = sortPinnedFirst(group.sessions, options.pinnedIds);
		if (skip >= ordered.length) {
			skip -= ordered.length;
			continue;
		}
		const taken = ordered.slice(skip, skip + options.limit - sessions.length);
		sessions.push(...taken);
		if (sessions.length >= options.limit) {
			const used = skip + taken.length;
			const next =
				used < ordered.length
					? { file: group.start, skip: used }
					: group.end < stated.length
						? { file: group.end, skip: 0 }
						: undefined;
			return { sessions, files: stated.length, next };
		}
		skip = 0;
	}
	return { sessions, files: stated.length, next: undefined };
}

/** A working directory's sessions, as `_omp/projects/list` reports them ({@link listProjectsByCwd}). */
export interface CwdProject {
	cwd: string;
	sessionCount: number;
	/** The newest session's `modified`, epoch milliseconds. */
	lastActivityAt: number;
	/** The newest session's title, `""` without one. */
	lastTitle: string;
}

/** A session file's header as a listing reads it, for {@link listProjectsByCwd}. */
interface ListedHead {
	path: string;
	id: string;
	cwd: string;
	title: string | undefined;
	created: Date;
	modified: Date;
}

/**
 * The header of `file` (its id, `cwd` and the title a listing shows) from one read of its head,
 * as {@link scanSessionFile} parses it, with no pass over its lines; `undefined` when it does
 * not read as a session.
 */
async function readListedHead(
	file: string,
	stat: SessionStorageStat,
	storage: SessionStorage,
): Promise<ListedHead | undefined> {
	try {
		const [content, , adoption] = await readListSlices(storage, file, 0, stat.size);
		const entries = parseJsonlLenient<FileEntry>(content).filter(isRecord);
		const header = await listedHeader(file, storage, adoption, stat.size);
		if (!header) return undefined;
		let effective = entries;
		if (header.title === undefined && !header.hasTitleSlot && entries.some(entry => entry.type === "compaction")) {
			const complete =
				stat.size <= SESSION_LIST_PREFIX_BYTES && Buffer.byteLength(adoption.head) < SESSION_LIST_PREFIX_BYTES
					? parseJsonlLenient<FileEntry>(adoption.head).filter(isRecord)
					: undefined;
			const projection = await listingProjection(file, storage, entries, complete);
			effective = applyRecordsForReader(entries, projection);
		}
		return {
			path: file,
			id: header.id,
			cwd: header.cwd ?? "",
			title: listedTitle(header, effective),
			created: new Date(header.timestamp ?? ""),
			modified: stat.mtime,
		};
	} catch {
		return undefined;
	}
}

/**
 * Every project directory's sessions under `sessionsRoot`, grouped by their working directory, newest
 * activity first, from one load of the store's paths, sizes and times. In each project directory the heads
 * of its non-empty files are read newest first (by modification time, then by name, so the newest-created
 * of generated names) until one reads as a session naming a `cwd`: one header read per directory, plus one
 * for each newer non-empty file that is no session (an empty file holds no header and is not read). That
 * newest session gives the directory's project (the `cwd` its header names), its time and its title, and
 * every non-empty file of the directory counts toward that project; a directory with no such session makes
 * no project. So a non-empty file that is no session counts, and a session whose header names another
 * `cwd` than its directory's newest session counts toward that session's project and gives its own `cwd`
 * no time, title or place. `sessions` counts the non-empty files of every directory. Of two directories of
 * one `cwd` with the same newest time, the one whose newest session is pinned (`pinnedIds`) gives the title.
 */
export async function listProjectsByCwd(
	storage: SessionStorage,
	pinnedIds: ReadonlySet<string>,
	sessionsRoot: string = getSessionsDir(),
): Promise<{ projects: CwdProject[]; sessions: number }> {
	let files: string[];
	try {
		files = await projectSessionFiles(storage, sessionsRoot);
	} catch {
		return { projects: [], sessions: 0 };
	}
	const byDir = Map.groupBy(files, file => path.dirname(file));
	let sessions = 0;
	const newest: Array<{ head: ListedHead; count: number }> = [];
	await mapWithConcurrencyLimit([...byDir.values()], getSessionListWorkerCount(files.length), async dirFiles => {
		const stated = statNewestFirst(
			dirFiles,
			storage,
			(a, b) => b.stat.mtime.getTime() - a.stat.mtime.getTime() || b.file.localeCompare(a.file),
		).filter(({ stat }) => stat.size > 0);
		sessions += stated.length;
		for (const { file, stat } of stated) {
			const head = await readListedHead(file, stat, storage);
			if (!head?.cwd) continue;
			newest.push({ head, count: stated.length });
			break;
		}
	});
	// As a listing with pins first is walked: of two directories of one `cwd` with the same newest time, the first wins.
	newest.sort(
		(a, b) =>
			Number(pinnedIds.has(b.head.id)) - Number(pinnedIds.has(a.head.id)) || compareNewestFirst(a.head, b.head),
	);
	const projects = new Map<string, CwdProject>();
	for (const { head, count } of newest) {
		const at = head.modified.getTime();
		const project = projects.get(head.cwd);
		if (!project) {
			projects.set(head.cwd, {
				cwd: head.cwd,
				sessionCount: count,
				lastActivityAt: at,
				lastTitle: head.title ?? "",
			});
			continue;
		}
		project.sessionCount += count;
		if (at > project.lastActivityAt) {
			project.lastActivityAt = at;
			project.lastTitle = head.title ?? "";
		}
	}
	return { projects: [...projects.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt), sessions };
}
/**
 * True when a scanned session is a 0-turn stub with no display name: the tail
 * lifecycle shows no assistant activity (pending user-only or unscannable)
 * and neither a title nor a first prompt worth showing. Covers header-only
 * records (`newSession()` boundaries, `ensureOnDisk()` stubs, drafts) and
 * user-only sessions with no prompt text. A title or first prompt is user
 * intent worth resuming, so named 0-turn sessions stay discoverable. The
 * bounded windows plus the gap scan — not the 4 KB prefix alone — decide
 * answered-ness, so a transcript whose first assistant record starts past the
 * prefix is never elided. The picker and `--continue` skip these; every other
 * consumer (GC, ACP, `resolveResumableSession`) keeps the unfiltered scan.
 */
export function isEmptySession(session: SessionInfo): boolean {
	if (session.status !== undefined && session.status !== "pending" && session.status !== "unknown") return false;
	if ((session.assistantTurns ?? 1) > 0) return false;
	if (sanitizeSessionName(session.title)) return false;
	if (sanitizeSessionName(session.firstMessage === "(no messages)" ? undefined : session.firstMessage)) return false;
	return true;
}

/** Picker-facing view of a session list: empties dropped, pinned sessions kept. */
function filterSessionsForPicker(sessions: SessionInfo[], pinnedIds: ReadonlySet<string>): SessionInfo[] {
	return sessions.filter(session => pinnedIds.has(session.id) || !isEmptySession(session));
}

/**
 * A resume-picker listing in two passes (see {@link listSessionsForPicker}):
 * `sessions` to show at once, `complete` with the full content scan.
 */
export interface PickerListing extends SessionListing<SessionInfo> {
	/** The full scan's rows; resolves to `sessions` itself when those already are the full scan. */
	complete: Promise<SessionInfo[]>;
}

/**
 * Resume-picker listing of `sessionDir` plus `siblingDirs` (the folder's
 * session directories in other worktrees). `sessions` holds the rows whose
 * title history.db indexes, validated against their current header. A titled
 * file longer than 4 KiB reads only that prefix; prompt and status wait for
 * `complete`. The full scan settles newest first, untitled empties dropped
 * unless pinned, and keeps its stat-keyed cache. With no validated indexed
 * rows, `sessions` waits for the full scan.
 */
export async function listSessionsForPicker(
	sessionDir: string,
	storage: SessionStorage,
	pinnedIds: ReadonlySet<string>,
	siblingDirs: readonly string[] = [],
): Promise<PickerListing> {
	let files: string[];
	try {
		files = await listSessionDirFiles(sessionDir, storage, siblingDirs);
	} catch {
		return settledListing([]);
	}
	return pickerListing(files, storage, pinnedIds, () =>
		collectSessionsFromFiles(files, storage, { withStatus: true }),
	);
}

/** {@link listSessionsForPicker} across every project directory under `sessionsRoot`. */
export async function listAllSessionsForPicker(
	storage: SessionStorage,
	pinnedIds: ReadonlySet<string>,
	sessionsRoot: string = getSessionsDir(),
): Promise<PickerListing> {
	const onDisk = storage instanceof FileSessionStorage;
	let files: string[];
	try {
		// A shared store (`session.storage: sql`) may hold sessions another
		// process wrote since this one loaded its view; its rows are not files.
		await storage.refresh?.();
		files = onDisk
			? await scanBucketFiles(sessionsRoot, "*.jsonl")
			: storage.listFilesSync(sessionsRoot, "*/*.jsonl");
	} catch {
		return settledListing([]);
	}
	// Realpath dedupe costs a syscall per file, so only the full scan pays it;
	// the indexed rows keep one row per session id instead. Stored rows have no
	// real path to dedupe.
	return pickerListing(files, storage, pinnedIds, async () =>
		collectSessionsFromFiles(onDisk ? await dedupeRealPaths(files) : files, storage, { withStatus: true }),
	);
}

function settledListing(sessions: SessionInfo[]): PickerListing {
	return { sessions, complete: Promise.resolve(sessions) };
}

/**
 * Two-pass listing over `files`: validated indexed candidates now, `scan`'s rows later.
 * The full scan syncs the index with the current titles it read, so sessions
 * titled before the index existed become candidates for the next listing.
 */
async function pickerListing(
	files: readonly string[],
	storage: SessionStorage,
	pinnedIds: ReadonlySet<string>,
	scan: () => Promise<SessionInfo[]>,
): Promise<PickerListing> {
	// The index is keyed by real session ids; in-memory test storages must not
	// touch the process-wide history.db.
	const useIndex = storage instanceof FileSessionStorage;
	const titles = useIndex ? listSessionTitles() : new Map<string, string>();
	const sessions = filterSessionsForPicker(await indexedSessions(files, titles, storage), pinnedIds);
	// Start completion after header validation; header-only rows leave its full-scan cache untouched.
	const complete = scan().then(scanned => {
		if (useIndex) indexScannedTitles(scanned, titles);
		return filterSessionsForPicker(scanned, pinnedIds);
	});
	return sessions.length > 0 ? { sessions, complete } : settledListing(await complete);
}

/**
 * Preliminary picker rows for files selected by the title index. The index selects candidates, never supplies
 * identity or title: validate their adopted headers with bounded concurrency, leaving body metadata to completion.
 * Keep one validated row per adopted session id.
 */
async function indexedSessions(
	files: readonly string[],
	titles: ReadonlyMap<string, string>,
	storage: SessionStorage,
): Promise<SessionInfo[]> {
	if (titles.size === 0) return [];
	const candidates = files.filter(file => {
		const id = sessionIdFromSessionPath(file);
		return id !== undefined && sanitizeSessionName(titles.get(id)) !== undefined;
	});
	const sessions = await collectSessions(candidates, file => scanIndexedSessionFile(file, storage));
	const seen = new Set<string>();
	return sessions.filter(session => {
		if (seen.has(session.id)) return false;
		seen.add(session.id);
		return true;
	});
}

/** Read an indexed candidate's adopted header, retaining the full scan when its prefix already holds the file. */
async function scanIndexedSessionFile(file: string, storage: SessionStorage): Promise<SessionInfo | undefined> {
	let stat: SessionStorageStat;
	try {
		stat = storage.statSync(file);
	} catch {
		return undefined;
	}
	// When the whole file fits in the prefix, file storage slices the tail from those same bytes, without another
	// read. Keep the existing full scan and cache for that case, including its prompt, status and empty filtering.
	if (stat.size <= SESSION_LIST_PREFIX_BYTES) return scanSessionFile(file, storage, { withStatus: true }, stat);
	const header = await adoptedListHeader(file, storage, stat.size);
	if (!header) return undefined;
	// A cleared title needs the usual prompt/turn evidence before the picker can decide whether the row is empty.
	if (!sanitizeSessionName(header.title)) return scanSessionFile(file, storage, { withStatus: true }, stat);
	return {
		path: file,
		id: header.id,
		cwd: header.cwd ?? "",
		title: header.title,
		parentSessionPath: header.parentSession,
		continuationOf: header.continuationOf,
		created: new Date(header.timestamp ?? ""),
		modified: stat.mtime,
		messageCount: 0,
		size: stat.size,
		firstMessage: "",
		allMessagesText: "",
	};
}

/**
 * Upsert the scanned titles history.db lacks or holds differently, so a later
 * listing can select those files as candidates for current-header validation.
 */
function indexScannedTitles(sessions: readonly SessionInfo[], indexed: ReadonlyMap<string, string>): void {
	const changed = new Map<string, string>();
	for (const session of sessions) {
		const title = sanitizeSessionName(session.title);
		if (title && indexed.get(session.id) !== title) changed.set(session.id, title);
	}
	recordSessionTitles(changed);
}

/**
 * Most recent session with resumable content, skipping 0-turn empties: the
 * file RPC `open_session` and `SessionManager.continueRecent` open. The
 * directory is loaded once and its sessions are read newest first, one
 * modification time at a time ({@link sessionGroups}), until the first that
 * is not empty, so the answer is the one a full listing gives. It decides
 * which file opens, so it reads each candidate's stored bytes and judges its
 * header by the stored-header rule, never by what the listing's cache holds
 * for a stat another store's rewrite can leave unchanged (see
 * {@link SESSION_SCAN_CACHE_MAX}). Exported for testing.
 */
export async function findMostRecentNonEmptySession(
	sessionDir: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<string | null> {
	return (await mostRecentNonEmptySession(sessionDir, storage))?.path ?? null;
}

/** One recent-session selection, including the copy its conversation continued in, when it moved. */
export interface RecentSessionSelection {
	path: string;
	continuation: SessionContinuation | undefined;
}

/**
 * Select and follow the most recent non-empty session as one operation.
 * Each candidate is read fresh. Only this operation's own scans are shared
 * with the continuation search; no stat-keyed cache entry is trusted.
 */
export async function findMostRecentSessionWithContinuation(
	sessionDir: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<RecentSessionSelection | undefined> {
	const scanned = new Map<string, SessionInfo>();
	const picked = await mostRecentNonEmptySession(sessionDir, storage, scanned);
	if (!picked) return undefined;
	return { path: picked.path, continuation: await recentSessionContinuation(picked, storage, scanned) };
}

/** The fresh scans of this selection only, optionally retained for its continuation step. */
async function mostRecentNonEmptySession(
	sessionDir: string,
	storage: SessionStorage,
	scanned?: Map<string, SessionInfo>,
): Promise<SessionInfo | undefined> {
	// A store that cannot read the directory fails the selection: answering "no session" would start a new
	// conversation in place of the one `--continue` or `open_session` asked for.
	await storage.refresh?.({ dirs: [sessionDir] });
	try {
		const files = await listLoadedSessionDirFiles(sessionDir, storage);
		// Status comes from the tail lifecycle, not just the head. A reply past
		// the head window must keep a session from being skipped as empty.
		for await (const { sessions } of sessionGroups(statNewestFirst(files, storage), storage, true, 0, true)) {
			for (const session of sessions) scanned?.set(path.resolve(session.path), session);
			const found = sessions.find(session => !isEmptySession(session));
			if (found) return found;
		}
	} catch {
		// An unlistable directory holds no session, as in a listing.
	}
	return undefined;
}

/** Exported for testing */
export async function findMostRecentSession(
	sessionDir: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<string | null> {
	const sessions = await scanSessionDir(sessionDir, storage, false);
	return sessions[0]?.path ?? null;
}

/** Where the conversation of a resumed session file went on (see {@link findSessionContinuation}). */
export interface SessionContinuation {
	/** The copy of the conversation to resume: the one with the newest turn. */
	session: SessionInfo;
	/** The session file that was asked for, or that `--continue` picked. */
	from: string;
	/**
	 * Set when `session` is not a file `from` went on in: an older copy that
	 * `from` continues (`earlier`), or a copy on another branch of the same
	 * conversation (`other`). Only {@link findRecentSessionContinuation} sets it.
	 */
	relation?: "earlier" | "other";
	/**
	 * Copies `from`'s conversation went on in, `from` and `session` included;
	 * a copy left behind by one that went on after it does not count.
	 */
	copies: number;
}

/** First tail window {@link lastActivity} reads; it grows when one large entry fills it. */
const ACTIVITY_TAIL_BYTES = 65_536;

/**
 * Entry types that move the conversation: its turns, and the reset boundary
 * `/clear` leaves, after which a resume rebuilds no earlier turn. Everything
 * else a process appends can land long after the last turn without moving it:
 * the `session_exit` record every exiting process writes, the usage of cache
 * refreshes sent while idle, an idle compaction (it only summarizes entries
 * every copy already holds), settings changes, labels and extension state.
 */
const CONVERSATION_ENTRY_TYPES: Record<string, true> = {
	message: true,
	custom_message: true,
	branch_summary: true,
	reset_boundary: true,
};

/**
 * True for an entry whose type is in {@link CONVERSATION_ENTRY_TYPES}, other than
 * an eval-state snapshot (a `custom_message` at startup, a `message` after a
 * compaction): an entry that marks when the conversation last moved.
 */
export function movesConversation(entry: { type?: unknown; customType?: unknown; message?: object }): boolean {
	if (typeof entry.type !== "string" || !Object.hasOwn(CONVERSATION_ENTRY_TYPES, entry.type)) return false;
	const customType =
		entry.type === "custom_message"
			? entry.customType
			: entry.message && "customType" in entry.message
				? entry.message.customType
				: undefined;
	return customType !== EVAL_STATE_CONTEXT_TYPE;
}

/** The newest conversation entry of a session file. */
interface SessionActivity {
	/** Epoch milliseconds of the entry. */
	time: number;
	/** The entry's id; `undefined` when the file holds no such entry. */
	id: string | undefined;
}

/**
 * The newest entry in `session` that {@link movesConversation}: when the
 * conversation last moved, not when a process last wrote. Falls back to the
 * header's creation time, and to `-Infinity` for an unreadable file.
 */
async function lastActivity(session: SessionInfo, storage: SessionStorage): Promise<SessionActivity> {
	for (let window = ACTIVITY_TAIL_BYTES; ; window *= 4) {
		let suffix: string;
		try {
			[, suffix] = await storage.readTextSlices(session.path, 0, window);
		} catch {
			return { time: Number.NEGATIVE_INFINITY, id: undefined };
		}
		const lines = suffix.split("\n");
		let reachedHeader = false;
		for (let i = lines.length - 1; i >= 0 && !reachedHeader; i--) {
			const line = lines[i];
			// Same cheap rejection as deriveSessionStatus: blank lines and the leading partial fragment.
			if (line.charCodeAt(0) !== 123) continue;
			let entry: {
				type?: unknown;
				timestamp?: unknown;
				id?: unknown;
				customType?: unknown;
				message?: { role?: unknown; customType?: unknown };
			};
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			// The header carries the session id, not an entry id; the creation time below covers it.
			reachedHeader = entry.type === "session";
			if (!movesConversation(entry)) continue;
			const time = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
			if (Number.isFinite(time)) return { time, id: typeof entry.id === "string" ? entry.id : undefined };
		}
		if (reachedHeader || window >= session.size) {
			const created = session.created.getTime();
			return { time: Number.isFinite(created) ? created : Number.NEGATIVE_INFINITY, id: undefined };
		}
	}
}

/** True when the session file at `file` holds an entry with id `id`. */
async function holdsEntry(file: string, id: string, storage: SessionStorage): Promise<boolean> {
	let found = false;
	try {
		// A full rewrite between two chunks of a long transcript fails the read: look again from its start.
		await retryRacedRead(() => {
			found = false;
			return visitEntriesFromFile(
				file,
				entry => {
					// The header's id is the session's, never an entry's.
					if (entry.type === "session" || entry.id !== id) return;
					found = true;
					return false;
				},
				storage,
			);
		});
	} catch {
		return false;
	}
	return found;
}

/**
 * The creation time (epoch milliseconds) and session id a generated
 * `<file-safe timestamp>_<id>.jsonl` name records
 * (`2026-10-26T18-29-27-740Z_…`, the ISO time with `:` and `.` replaced);
 * `undefined` for any other name.
 */
function parseSessionFileName(file: string): { createdAt: number; id: string } | undefined {
	const match = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z_(.+)\.jsonl$/.exec(path.basename(file));
	if (!match) return undefined;
	const createdAt = Date.parse(`${match[1]}:${match[2]}:${match[3]}.${match[4]}Z`);
	return Number.isFinite(createdAt) ? { createdAt, id: match[5] } : undefined;
}

/** Options for {@link findSessionContinuation}. */
export interface FindSessionContinuationOptions {
	/**
	 * The file was asked for by its name's session id (`--resume <id>` that
	 * matched the file name, not the session the file holds): when the file
	 * now holds another session, follow the session its name records.
	 */
	matchedByFileName?: boolean;
}

/**
 * The copy of `sessionPath`'s conversation to resume, when that conversation
 * went on in other files of the same directory; `undefined` when
 * `sessionPath` itself is the copy to resume.
 *
 * A session that cannot keep writing its file (another live omp process
 * holds it, or the file changed under it) continues in a sibling whose
 * header names the old session in `continuationOf`, and that sibling can
 * move on the same way. Resuming the
 * old file again would revive the conversation as it was before the move,
 * so resume follows those links and takes the copy with the newest turn,
 * keeping `sessionPath` on a tie. A link is followed only when the copy holds
 * the newest turn of the copy it continues: when that copy went on after the
 * move (its own process kept writing it), both hold turns the other lacks,
 * so the one it continues stays the one resumed, as `sessionPath` would.
 * Forks never set `continuationOf`, so a deliberate fork is never followed.
 *
 * A file that no longer holds the session its generated name records was
 * replaced under that session, which went on in a sibling and left the file
 * as it found it (`SessionPersistenceNotice` reason `replaced`). The file
 * then holds none of that conversation, so the copies that continue the
 * session its name records are followed instead, and the file itself is
 * never returned. This applies when the file no longer reads as a session at
 * all, and, with `matchedByFileName`, when it holds another session; a file
 * named by path that holds another session resumes as that session. A file
 * without a generated name records no session id, so it is never taken as replaced.
 *
 * A continuation is named `<move time>_<id>.jsonl` and moves only after the
 * session it continues was created, so only files named after that creation
 * time are read: resuming a recent session reads almost nothing. Each file
 * is read again, never taken from the listing's scan cache, so the links
 * followed are those of the bytes stored now.
 */
export async function findSessionContinuation(
	sessionPath: string,
	storage: SessionStorage = defaultSessionStorage(),
	options: FindSessionContinuationOptions = {},
): Promise<SessionContinuation | undefined> {
	const target = path.resolve(sessionPath);
	const start = await scanSessionFile(target, storage, { withStatus: false, fresh: true });
	const named = parseSessionFileName(target);
	const replaced =
		named !== undefined &&
		(start ? options.matchedByFileName === true && start.id !== named.id : storage.existsSync(target));
	let rootId: string;
	let since: number;
	if (replaced) {
		rootId = named.id;
		since = named.createdAt;
	} else if (start) {
		rootId = start.id;
		since = start.created.getTime();
	} else {
		return undefined;
	}
	// A shared store (`session.storage: sql`) may hold copies another process wrote since this one loaded the directory.
	await storage.refresh?.({ dirs: [path.dirname(target)] });
	const continuations = await continuationsAfter(target, since, storage);
	const children = continuations.get(rootId);
	if (!children) return undefined;
	const activityOf = activityReader(storage);
	// A replaced file holds no turn of the session its name records, so every
	// copy that continues that session counts; otherwise the file is the first copy.
	const copies = replaced || !start ? [...children] : [start];
	const seen = new Set([target, ...copies.map(copy => copy.path)]);
	for (let i = 0; i < copies.length; i++) {
		const next = continuations.get(copies[i].id);
		if (!next) continue;
		const { id: newestTurn } = await activityOf(copies[i]);
		for (const copy of next) {
			if (seen.has(copy.path)) continue;
			seen.add(copy.path);
			if (newestTurn !== undefined && !(await holdsEntry(copy.path, newestTurn, storage))) continue;
			copies.push(copy);
		}
	}
	let newest = replaced ? undefined : start;
	let newestTime = newest ? (await activityOf(newest)).time : Number.NEGATIVE_INFINITY;
	for (const copy of copies) {
		const { time } = await activityOf(copy);
		if (time <= newestTime) continue;
		newest = copy;
		newestTime = time;
	}
	if (!newest || newest.path === target) return undefined;
	// The replaced file counts as the copy the others went on from, so the notice counts the same way.
	const count = replaced ? copies.length + 1 : copies.length;
	logger.info("Resuming the newest copy of a session that continued in another file", {
		from: target,
		to: newest.path,
		copies: count,
		replaced,
	});
	return { session: newest, from: target, copies: count };
}

/** The session a resume key names, and the copy of its conversation to open (see {@link resolveResumeTarget}). */
export interface ResumeTarget {
	/** The copy to open: `match`, or the copy its conversation went on in. */
	session: ResolvedSession;
	/** Set when `session` is not the session the key named; the caller reports it to the user. */
	continuation?: SessionContinuation;
}

/**
 * The session file a resume key (an id or filename prefix) opens:
 * {@link resolveResumableSession}, then the copy of that conversation to
 * resume ({@link findSessionContinuation}). `undefined` when nothing matches.
 *
 * A key that matched only a file's name asks for the session that name
 * records, so a file that now holds another session is followed to the copies
 * that continue the named one. A file that no longer reads as a session is
 * not listed at all, and a whole id or a prefix of a canonical id matches no
 * file that holds another session; such a file is found here by its generated
 * name, in the same scopes the lookup searched. That step reads the store's
 * index as the lookup left it: the lookup refreshed it, or `options.refresh`
 * said not to.
 */
export async function resolveResumeTarget(
	sessionArg: string,
	cwd: string,
	sessionDir?: string,
	options: ResolveResumableSessionOptions = {},
): Promise<ResumeTarget | undefined> {
	// The id table's answer for a prefix key is read once, by the lookup, and the continuation step reuses it.
	const prefixRead: PrefixRead = {};
	const match = await resolveResumable(sessionArg, cwd, sessionDir, defaultSessionStorage(), options, prefixRead);
	const continuation = match
		? await findSessionContinuation(match.session.path, undefined, {
				matchedByFileName: !match.session.id.toLowerCase().startsWith(sessionArg.toLowerCase()),
			})
		: await findUnlistedContinuation(
				sessionArg,
				cwd,
				sessionDir,
				{ ...options, refresh: false },
				defaultSessionStorage(),
				prefixRead,
			);
	const session = continuation?.session ?? match?.session;
	return session ? { session, continuation } : undefined;
}

/** The id table's answer for a prefix key, once a lookup read it ({@link resolveResumeTarget} shares it between its steps). */
interface PrefixRead {
	read?: boolean;
	files?: string[];
}

/**
 * For a resume key that matched no listed session: the copy to resume of a
 * session whose file, found by `idPrefix` in its generated name, no longer
 * holds that session (it was replaced; see {@link findSessionContinuation}).
 * The session listing skips such a file, but the copies that continue it
 * still name its id. Looks in `sessionDir` (else `cwd`'s default session
 * directory) and then, when the global fallback applies and the key is no
 * exact id, in every project directory, as {@link resolveResumableSession}
 * does. An exact id (`options.exactId`, `--session-id`) is looked for in that
 * directory alone: a replaced file in another project's directory is not
 * followed, since no key finds a file named for the id that holds another
 * session there without reading every project's names. The files are picked
 * by name, case aside, from the store's index or directory listing: with
 * `options.exactId`, those named for exactly `idPrefix`. In the other project
 * directories, a key that is a prefix of a canonical id is looked for only
 * among the files the store's id table names for it (`findPathsByIdPrefix`,
 * by a range of its index), as {@link resolveResumableSession} looks there,
 * so no list of every session is loaded; a file there whose header names
 * another id is not followed. Any other key, and any storage without an id
 * table, picks those files by name from every path. The directories it looks
 * in are refreshed first unless `options.refresh` is false (then only loaded
 * when the store has not loaded them).
 */
export function findUnlistedSessionContinuation(
	idPrefix: string,
	cwd: string,
	sessionDir: string | undefined,
	options: ResolveResumableSessionOptions = {},
	storage: SessionStorage = defaultSessionStorage(),
): Promise<SessionContinuation | undefined> {
	return findUnlistedContinuation(idPrefix, cwd, sessionDir, options, storage, {});
}

/** {@link findUnlistedSessionContinuation}, taking the id table's answer for the key from `prefixRead` once a lookup read it. */
async function findUnlistedContinuation(
	idPrefix: string,
	cwd: string,
	sessionDir: string | undefined,
	options: ResolveResumableSessionOptions,
	storage: SessionStorage,
	prefixRead: PrefixRead,
): Promise<SessionContinuation | undefined> {
	const prefix = idPrefix.toLowerCase();
	if (!/^[\w-]+$/.test(prefix)) return undefined;
	const localDir = sessionDir ?? computeDefaultSessionDir(cwd, storage);
	const globalToo = options.exactId !== true && (!sessionDir || options.allowGlobalFallback === true);
	const sessionsRoot = getSessionsDir();
	const byId = !globalToo
		? undefined
		: prefixRead.read
			? prefixRead.files
			: await idTableSessionFiles(prefix, sessionsRoot, storage);
	const wholeToo = globalToo && byId === undefined;
	if (options.refresh !== false) await storage.refresh?.(wholeToo ? undefined : { dirs: [localDir] });
	else await storage.load?.({ dirs: wholeToo ? [localDir, sessionsRoot] : [localDir] });
	// Key-indexed storages match only `*`, `*.ext` and exact names, so the id is matched here.
	const namedForKey = (file: string): boolean => {
		const id = parseSessionFileName(file)?.id.toLowerCase();
		return options.exactId === true ? id === prefix : id?.startsWith(prefix) === true;
	};
	const followed = new Set<string>();
	for (const scope of globalToo ? ["local", "global"] : ["local"]) {
		const files =
			scope === "local"
				? storage.listFilesSync(localDir, "*.jsonl").filter(namedForKey)
				: (byId?.filter(namedForKey) ?? (await pickProjectSessionFiles(sessionsRoot, storage, namedForKey)));
		for (const file of files) {
			// The sessions root holds the local directory too.
			const key = path.resolve(file);
			if (followed.has(key)) continue;
			followed.add(key);
			if (scope === "global" && byId !== undefined) {
				const id = await readSessionHeaderId(file, storage);
				if (!id?.toLowerCase().startsWith(prefix)) continue;
			}
			const continuation = await findSessionContinuation(file, storage, { matchedByFileName: true });
			if (continuation) return continuation;
		}
	}
	return undefined;
}

/**
 * The copy of the conversation in `sessionPath` to continue when `--continue`
 * or auto-resume picked `sessionPath` as the most recently written session
 * (or RPC `open_session` did): `undefined` when `sessionPath` itself is that copy.
 *
 * Unlike {@link findSessionContinuation}, nobody chose `sessionPath`, not
 * even through the terminal's record of its last session; it won on file
 * time, and a process writes its exit record or an idle cache refresh long
 * after its last turn, so the pick can be any copy, an older one included.
 * This looks at every copy linked to it by `continuationOf`, in both
 * directions, drops each copy a continuation of it holds entirely (the
 * continuation holds its newest turn), and takes the remaining copy with the
 * newest turn, keeping `sessionPath` on a tie. Two copies that both went on
 * after the move both remain, and the one with the later turn wins. As in
 * {@link findSessionContinuation}, each file is read again, never taken from
 * the listing's scan cache.
 *
 * The directory is read as the listing that picked `sessionPath` left it
 * (loaded once more only when nothing loaded it), so a `--continue` loads it
 * once. The copies are found by the heads of the later files, read together
 * ({@link continuationsAfter}), and each ancestor through the id lookup
 * ({@link findSessionInDirectory}).
 */
export async function findRecentSessionContinuation(
	sessionPath: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<SessionContinuation | undefined> {
	const picked = await scanSessionFile(path.resolve(sessionPath), storage, { withStatus: false, fresh: true });
	return picked ? recentSessionContinuation(picked, storage) : undefined;
}

/** The continuation of a fresh selection; `scanned` belongs only to the operation that made that selection. */
async function recentSessionContinuation(
	picked: SessionInfo,
	storage: SessionStorage,
	scanned?: ReadonlyMap<string, SessionInfo>,
): Promise<SessionContinuation | undefined> {
	const target = path.resolve(picked.path);
	// Walk the links up to the first copy.
	let root = picked;
	const ancestors = new Set([root.path]);
	while (root.continuationOf) {
		const parent = await findSessionInDirectory(path.dirname(target), root.continuationOf, storage);
		if (!parent || ancestors.has(parent.path)) break;
		ancestors.add(parent.path);
		root = parent;
	}
	const continuations = await continuationsAfter(root.path, root.created.getTime(), storage, scanned);
	if (root === picked && !continuations.has(root.id)) return undefined;
	const activityOf = activityReader(storage);
	const copies = [root];
	const seen = new Set([root.path]);
	const parentOf = new Map<string, SessionInfo>();
	const remaining: SessionInfo[] = [];
	for (let i = 0; i < copies.length; i++) {
		const copy = copies[i];
		const children = (continuations.get(copy.id) ?? []).filter(child => !seen.has(child.path));
		for (const child of children) {
			seen.add(child.path);
			parentOf.set(child.path, copy);
			copies.push(child);
		}
		const { id: newestTurn } = await activityOf(copy);
		let superseded = false;
		for (const child of children) {
			if (newestTurn === undefined || (await holdsEntry(child.path, newestTurn, storage))) {
				superseded = true;
				break;
			}
		}
		if (!superseded) remaining.push(copy);
	}
	let newest = remaining.find(copy => copy.path === picked.path);
	let newestTime = newest ? (await activityOf(newest)).time : Number.NEGATIVE_INFINITY;
	for (const copy of remaining) {
		const { time } = await activityOf(copy);
		if (time <= newestTime) continue;
		newest = copy;
		newestTime = time;
	}
	if (!newest || newest.path === picked.path) return undefined;
	// How the copy taken relates to the pick: a file the pick went on in (the
	// walk up from it reaches the pick), an older copy the pick continues, or a
	// copy on another branch of the family.
	let wentOnIn = 0;
	let step: SessionInfo | undefined = newest;
	while (step && step.path !== picked.path) {
		wentOnIn++;
		step = parentOf.get(step.path);
	}
	const relation = step ? undefined : ancestors.has(newest.path) ? "earlier" : "other";
	logger.info("Continuing the copy of a session with the newest turn", {
		from: picked.path,
		to: newest.path,
		relation: relation ?? "continuation",
	});
	return { session: newest, from: picked.path, copies: relation ? 2 : wentOnIn + 1, relation };
}

/**
 * The session with id `id` in directory `dir`, the directory as it is loaded (loaded first when it is
 * not), judged by its stored header: the files of `dir` named `<time>_<id>.jsonl` first, then the files
 * the store's id table names for `id` (`findPathsById`, SQL and Redis storage) under `dir`, whatever
 * their names say and whether or not the store's view held them (a row is a hint, each confirmed by its
 * header), then the other files whose names hold no id (a session resumed by path keeps writing
 * `current.jsonl`, and an older build wrote no row). No other file named for another id is read. A
 * continuation check is no candidate selection: each file keeps the listing's line pass.
 */
async function findSessionInDirectory(
	dir: string,
	id: string,
	storage: SessionStorage,
): Promise<SessionInfo | undefined> {
	await storage.load?.({ dirs: [dir] });
	const own = path.resolve(dir);
	// The id table holds a row only for an id its rule keys (`sessionIdRowKey`).
	const rows = sessionIdRowKey(id) === undefined ? undefined : await storage.findPathsById?.(id);
	const rowed = new Set((rows ?? []).map(row => row.path).filter(file => path.dirname(path.resolve(file)) === own));
	const files = [...new Set([...storage.listFilesSync(dir, "*.jsonl"), ...rowed])];
	const key = id.toLowerCase();
	const named = files.filter(file => parseSessionFileName(file)?.id.toLowerCase() === key);
	const scan = async (candidates: string[]): Promise<SessionInfo | undefined> =>
		findResumeMatch(
			await collectSessionsFromFiles(candidates, storage, { withStatus: false, fresh: true }),
			id,
			true,
		);
	const others = files.filter(file => !named.includes(file));
	return (
		(await scan(named)) ??
		(await scan(others.filter(file => rowed.has(file)))) ??
		(await scan(others.filter(file => !rowed.has(file) && !parseSessionFileName(file))))
	);
}

/**
 * The sessions in the directory of `sessionFile`, other than it, that continue
 * another session, keyed by the id they continue, the directory as it is
 * loaded (loaded first when it is not). A continuation is named
 * `<move time>_<id>.jsonl` and moves only after the session it continues was
 * created (`since`, epoch milliseconds), so only files named after that time
 * are looked at: their heads, as stored now, are read together
 * ({@link readSessionHeads}), never taken from the listing's scan cache, and
 * only files whose head continues a session or is incomplete are read again as sessions.
 */
async function continuationsAfter(
	sessionFile: string,
	since: number,
	storage: SessionStorage,
	scanned?: ReadonlyMap<string, SessionInfo>,
): Promise<Map<string, SessionInfo[]>> {
	const self = path.resolve(sessionFile);
	await storage.load?.({ dirs: [path.dirname(self)] });
	const after = Number.isFinite(since) ? since : Number.NEGATIVE_INFINITY;
	const later = storage.listFilesSync(path.dirname(self), "*.jsonl").filter(file => {
		const name = parseSessionFileName(file);
		return name !== undefined && name.createdAt >= after && path.resolve(file) !== self;
	});
	const unread = later.filter(file => !scanned?.has(path.resolve(file)));
	const heads = await readSessionHeads(unread, storage);
	const continuing = unread.filter(file => {
		const head = heads.get(file);
		if (head === undefined) return false;
		const stored = storedSessionHeaderRecord(head);
		// The fresh scan resolves incomplete heads with its bounded header window.
		return stored === undefined || stored.header?.continuationOf !== undefined;
	});
	const sessions = await collectSessionsFromFiles(continuing, storage, { withStatus: false, fresh: true });
	for (const file of later) {
		const session = scanned?.get(path.resolve(file));
		if (session?.continuationOf) sessions.push(session);
	}
	sessions.sort(compareNewestFirst);
	const continuations = new Map<string, SessionInfo[]>();
	for (const session of sessions) {
		if (!session.continuationOf) continue;
		const siblings = continuations.get(session.continuationOf);
		if (siblings) siblings.push(session);
		else continuations.set(session.continuationOf, [session]);
	}
	return continuations;
}

/** {@link lastActivity}, read once per session file. */
function activityReader(storage: SessionStorage): (copy: SessionInfo) => Promise<SessionActivity> {
	const activities = new Map<string, SessionActivity>();
	return async copy => {
		let activity = activities.get(copy.path);
		if (!activity) {
			activity = await lastActivity(copy, storage);
			activities.set(copy.path, activity);
		}
		return activity;
	};
}

/** Session id embedded in a `<file-safe-timestamp>_<id>.jsonl` filename, if present. */
function sessionIdFromSessionPath(file: string): string | undefined {
	const base = path.basename(file);
	if (!base.endsWith(".jsonl")) return undefined;
	const sep = base.lastIndexOf("_");
	if (sep <= 0) return undefined;
	return base.slice(sep + 1, -".jsonl".length) || undefined;
}

/**
 * The files with each physical file kept once, in first-seen order.
 *
 * A scan that follows symlinks reaches one transcript by more than one name
 * when a symlink and the file it points at both sit inside the sessions root,
 * under one bucket or two: each name is a match, so the session would be
 * counted twice and an id-prefix lookup would report an ambiguous match.
 * `realpath` collapses the aliases onto the transcript, while a second,
 * genuinely distinct copy keeps its own entry. A name that cannot be resolved
 * (removed between the scan and this call) is kept as it is: it was listed a
 * moment ago.
 */
async function dedupeRealPaths(files: readonly string[]): Promise<string[]> {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const file of files) {
		let key: string;
		try {
			key = await fs.promises.realpath(file);
		} catch {
			key = path.resolve(file);
		}
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(file);
	}
	return out;
}

/**
 * Session files matching `pattern` (a leaf pattern such as `*.jsonl`) under
 * every project bucket of `root`.
 *
 * A bucket that is itself a symlink is skipped rather than followed. Following
 * it does two things the fix must not: it lets a scan leave the sessions root
 * through a directory alias (`sessionsRoot/alias -> ../outside` would list
 * `outside/escaped.jsonl`), and it lists every session inside the real bucket
 * twice when one bucket aliases another (#5385). The leaf scan inside a real
 * bucket does follow symlinks, which is what #15878 asks for: a transcript
 * staged in as a symlink is a transcript.
 *
 * Unavailable buckets are skipped individually. Unexpected enumeration errors
 * propagate so callers can distinguish a failed scan from an empty result.
 */
async function scanBucketFiles(root: string, pattern: string): Promise<string[]> {
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(root, { withFileTypes: true });
	} catch (err) {
		if (isEnoent(err) || isEnotdir(err)) return [];
		throw err;
	}
	const out: string[] = [];
	for (const entry of entries) {
		if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
		const dir = path.join(root, entry.name);
		const bucketStart = out.length;
		try {
			for await (const name of new Bun.Glob(pattern).scan({ cwd: dir, followSymlinks: true })) {
				out.push(path.join(dir, name));
			}
		} catch (err) {
			if (isEnoent(err) || isEacces(err) || hasFsCode(err, "EPERM") || isEnotdir(err)) {
				out.length = bucketStart;
				continue;
			}
			throw err;
		}
	}
	return out;
}

/**
 * The session files `pick` keeps from every project directory of
 * `sessionsRoot`, chosen from the store's index or directory listing alone:
 * no file is read, and the index is used as it stands. File storage lists
 * bucket by bucket ({@link scanBucketFiles}), so a symlinked bucket is
 * skipped, and keeps one name per physical file ({@link dedupeRealPaths}), as
 * {@link listAllSessions} does.
 */
async function pickProjectSessionFiles(
	sessionsRoot: string,
	storage: SessionStorage,
	pick: (file: string) => boolean,
): Promise<string[]> {
	if (!(storage instanceof FileSessionStorage)) return storage.listFilesSync(sessionsRoot, "*/*.jsonl").filter(pick);
	return await dedupeRealPaths((await scanBucketFiles(sessionsRoot, "*.jsonl")).filter(pick));
}

/** A session file with its stat identity, before any content scan. */
interface StatedSessionFile {
	file: string;
	stat: SessionStorageStat;
}

/**
 * Files matching `pattern` under `root`, newest mtime first. Stat-only: costs
 * one glob plus one stat per file, never a content read. Files that vanish
 * between discovery and stat are dropped.
 */
async function newestSessionFiles(
	root: string,
	pattern: string,
	storage: SessionStorage,
): Promise<StatedSessionFile[]> {
	let files: string[];
	try {
		// One directory's files need only that directory; a pattern across project directories needs every session.
		await storage.refresh?.(pattern.includes("/") ? undefined : { dirs: [root] });
		if (storage instanceof FileSessionStorage) {
			// A pattern that crosses buckets (`*/*.jsonl`) is scanned bucket by
			// bucket, so a symlinked bucket is skipped rather than followed; a
			// pattern within one directory has no bucket level to bound.
			const slash = pattern.lastIndexOf("/");
			files =
				slash >= 0
					? await dedupeRealPaths(await scanBucketFiles(root, pattern.slice(slash + 1)))
					: await Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: root, followSymlinks: true }), name =>
							path.join(root, name),
						);
		} else {
			files = storage.listFilesSync(root, pattern);
		}
	} catch {
		return [];
	}
	const stated: StatedSessionFile[] = [];
	if (storage instanceof FileSessionStorage) {
		const stats = await Promise.all(
			files.map(async file => {
				try {
					return { file, stat: await fs.promises.stat(file) };
				} catch {
					return undefined;
				}
			}),
		);
		for (const entry of stats) {
			if (entry) stated.push(entry);
		}
	} else {
		return statNewestFirst(files, storage, (a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
	}
	return stated.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
}

/** Header-level {@link SessionInfo} with status for one session file; undefined when unreadable or not a session. */
export function readSessionInfo(file: string): Promise<SessionInfo | undefined> {
	return scanSessionFile(file, defaultSessionStorage(), { withStatus: true });
}

/** Selects which session files {@link listRecentSessions} considers. */
export interface RecentSessionsQuery {
	/** Maximum sessions returned. */
	limit: number;
	/** One project's session directory; omitted spans every project under `sessionsRoot`. */
	sessionDir?: string;
	/** Root holding one directory per project. Default: {@link getSessionsDir}. */
	sessionsRoot?: string;
}

/**
 * Newest non-empty sessions by mtime, with lifecycle status. Stats every
 * candidate file but content-scans only until `limit` sessions are found, so
 * it stays fast across tens of thousands of sessions where
 * {@link listAllSessions} scans everything.
 */
export async function listRecentSessions(query: RecentSessionsQuery): Promise<SessionInfo[]> {
	const storage = defaultSessionStorage();
	const files = query.sessionDir
		? await newestSessionFiles(query.sessionDir, "*.jsonl", storage)
		: await newestSessionFiles(query.sessionsRoot ?? getSessionsDir(), "*/*.jsonl", storage);
	const sessions: SessionInfo[] = [];
	for (const { file, stat } of files) {
		if (sessions.length >= query.limit) break;
		const info = await scanSessionFile(file, storage, { withStatus: true }, stat);
		if (info && !isEmptySession(info)) sessions.push(info);
	}
	return sessions;
}

/** One project directory summarized from its session files. */
export interface ProjectSummary {
	/** Working directory recorded by the project's newest non-empty session. */
	cwd: string;
	/** Session files in the project's directory, 0-turn empties included. */
	sessionCount: number;
	/** Newest non-empty session; its `modified` is the project's last activity. */
	latest: SessionInfo;
}

/**
 * Projects by last activity, newest first. Stats every session file under
 * `sessionsRoot` but content-scans only the files needed to find each listed
 * project's newest non-empty session. Directories holding only empty sessions
 * are skipped; directories resolving to an already-listed cwd are not repeated.
 */
export async function listRecentProjects(
	limit: number,
	sessionsRoot: string = getSessionsDir(),
): Promise<ProjectSummary[]> {
	const storage = defaultSessionStorage();
	// Insertion order follows the newest-first file order, so directories come
	// out ordered by their newest session file.
	const byDir = new Map<string, StatedSessionFile[]>();
	for (const entry of await newestSessionFiles(sessionsRoot, "*/*.jsonl", storage)) {
		const dir = path.dirname(entry.file);
		const files = byDir.get(dir);
		if (files) files.push(entry);
		else byDir.set(dir, [entry]);
	}
	const projects: ProjectSummary[] = [];
	const listed = new Set<string>();
	for (const files of byDir.values()) {
		if (projects.length >= limit) break;
		for (const { file, stat } of files) {
			const info = await scanSessionFile(file, storage, { withStatus: true }, stat);
			if (!info || isEmptySession(info)) continue;
			if (info.cwd && !listed.has(info.cwd)) {
				listed.add(info.cwd);
				projects.push({ cwd: info.cwd, sessionCount: files.length, latest: info });
			}
			break;
		}
	}
	// A directory's newest file may be an empty stub; order by the activity actually listed.
	return projects.sort((a, b) => b.latest.modified.getTime() - a.latest.modified.getTime());
}

/**
 * The session files (`*.jsonl`) whose header the store's id table read as an
 * id starting with `idPrefix`, anywhere, by one read of a range of its index
 * (`findPathsByIdPrefix`). `undefined` on a storage without an id table, and
 * for a key that is no lower-case prefix of a canonical session id: a caller
 * then locates the files another way.
 */
async function idTablePrefixFiles(idPrefix: string, storage: SessionStorage): Promise<string[] | undefined> {
	const rows = await storage.findPathsByIdPrefix?.(idPrefix);
	return rows?.map(row => row.path).filter(file => file.endsWith(".jsonl"));
}

/** The files of `files` directly in a project directory under `sessionsRoot`, as a listing of every project's sessions takes them. */
function inProjectDirs(files: readonly string[], sessionsRoot: string): string[] {
	const root = path.resolve(sessionsRoot);
	return files.filter(file => path.dirname(path.resolve(path.dirname(file))) === root);
}

/**
 * The session files directly in a project directory under `sessionsRoot` that
 * {@link idTablePrefixFiles} names for `idPrefix`; `undefined` where it answers
 * `undefined`.
 */
async function idTableSessionFiles(
	idPrefix: string,
	sessionsRoot: string,
	storage: SessionStorage,
): Promise<string[] | undefined> {
	const files = await idTablePrefixFiles(idPrefix, storage);
	return files && inProjectDirs(files, sessionsRoot);
}

/** Validate id-table hints with the strict stored-header reader, never the lenient listing parser. */
async function storedHeaderFiles(
	files: readonly string[],
	key: string,
	storage: SessionStorage,
	exact: boolean,
): Promise<string[]> {
	const matching: string[] = [];
	const normalized = key.toLowerCase();
	for (const file of files) {
		const id = (await readSessionHeaderId(file, storage))?.toLowerCase();
		if (id !== undefined && (exact ? id === normalized : id.startsWith(normalized))) matching.push(file);
	}
	return matching;
}

/**
 * Session files under every project directory whose session id starts with
 * `idPrefix`. Prefixes outside `[A-Za-z0-9_-]` match nothing, so the prefix
 * is never interpreted as a glob. A storage with an id table
 * (`findPathsByIdPrefix`) reads it by a range of its index for a lower-case
 * prefix of a canonical id, and matches the id each file's session header
 * names (a file named for one id whose header names another is found by its
 * header's id, a `current.jsonl` by the id its header names); any other key,
 * and any other storage, locates the files by name without reading content.
 */
export async function findSessionFiles(
	idPrefix: string,
	sessionsRoot: string = getSessionsDir(),
	storage: SessionStorage = defaultSessionStorage(),
): Promise<string[]> {
	if (!/^[\w-]+$/.test(idPrefix)) return [];
	const byHeader = await idTableSessionFiles(idPrefix, sessionsRoot, storage);
	if (byHeader) return storedHeaderFiles(byHeader, idPrefix, storage, false);
	await storage.refresh?.();
	// Key-indexed storages match only `*`, `*.ext` and exact names, so they
	// list every session and leave the id match to the filter below.
	const files =
		storage instanceof FileSessionStorage
			? await dedupeRealPaths(await scanBucketFiles(sessionsRoot, `*_${idPrefix}*.jsonl`))
			: storage.listFilesSync(sessionsRoot, "*/*.jsonl");
	// `*_` can also match an underscore inside an id; keep true id-prefix matches only.
	return files.filter(file => sessionIdFromSessionPath(file)?.startsWith(idPrefix));
}

/**
 * The files that hold a session whose header id starts with `prefix` (case aside), by the scopes of a
 * listing of `sessionDir` ({@link listSessionsReadOnly}) and of every project directory under
 * `sessionsRoot` ({@link listAllSessions}), found through the store's id table in one read of a range of
 * its index instead of a read of every session: `local` holds the files of `sessionDir` the table names,
 * and those it does not name that are named for a matching id or have no id in their names (a row is a
 * hint, and an older build wrote none); `others` the files the table names directly in the other project
 * directories. Each is a candidate whose header the caller reads ({@link readSessionIds}). `undefined`
 * where the store keeps no id table or `prefix` is no prefix its index ranges over (a canonical id's):
 * the caller then lists, as before.
 */
export async function sessionFilesForIdPrefix(
	prefix: string,
	sessionDir: string,
	storage: SessionStorage,
	sessionsRoot: string = getSessionsDir(),
): Promise<{ local: string[]; others: string[] } | undefined> {
	const key = prefix.toLowerCase();
	const rows = await idTablePrefixFiles(key, storage);
	if (rows === undefined) return undefined;
	let localFiles: string[] = [];
	try {
		await storage.refresh?.({ dirs: [sessionDir] });
		localFiles = storage.listFilesSync(sessionDir, "*.jsonl");
	} catch {
		// Unlistable: only the files the table names there.
	}
	const ownDir = path.resolve(sessionDir);
	const rowed = new Set(rows);
	const dirOf = (file: string): string => path.resolve(path.dirname(file));
	return {
		local: [
			...rows.filter(file => dirOf(file) === ownDir),
			...localFiles.filter(file => {
				if (rowed.has(file)) return false;
				const named = parseSessionFileName(file);
				return named === undefined || named.id.toLowerCase().startsWith(key);
			}),
		],
		others: inProjectDirs(
			rows.filter(file => dirOf(file) !== ownDir),
			sessionsRoot,
		),
	};
}

/**
 * The session id each of `files` holds in its header, from one read of its head with no pass over its
 * lines; a file that does not read as a session is left out.
 */
export async function readSessionIds(
	files: readonly string[],
	storage: SessionStorage,
): Promise<Array<{ id: string; path: string }>> {
	const { results } = await mapWithConcurrencyLimit(
		[...files],
		storage instanceof FileSessionStorage ? getSessionListWorkerCount(files.length) : SESSION_LIST_MAX_WORKERS,
		async file => {
			try {
				const head = await readListedHead(file, storage.statSync(file), storage);
				return head ? { id: head.id, path: head.path } : undefined;
			} catch {
				return undefined;
			}
		},
	);
	return results.filter((head): head is { id: string; path: string } => head !== undefined);
}

/**
 * Get recent sessions for display in the welcome screen.
 *
 * Lists files by mtime and reads them newest first only until `limit` non-empty sessions are listed. A file whose
 * name's session id has a title in history.db reads its first {@link SESSION_LIST_PREFIX_BYTES} bytes for header
 * adoption ({@link adoptedListHeader}); on file storage those are display bytes, not necessarily the stored bytes.
 * An ordinary eligible header needs only that one 4 KiB read; a header that does not end within it, or a streamed
 * blank first line, can need further reads. The file is listed only when its load adopts a header, and under that
 * header's title, so an indexed title never lists a rejected file or overrides the current one. A file without an
 * index row, or whose adopted header has no title, takes the listing scan (cached for unchanged files) for its first
 * prompt and the empty-session filter; that scan backfills the current title into history.db.
 */
export async function getRecentSessions(
	sessionDir: string,
	limit = 4,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<RecentSessionInfo[]> {
	// The index is keyed by real session ids; in-memory test storages must not
	// touch the process-wide history.db.
	const useIndex = storage instanceof FileSessionStorage;
	const recent: RecentSessionInfo[] = [];
	for (const { file, stat } of await newestSessionFiles(sessionDir, "*.jsonl", storage)) {
		if (recent.length >= limit) break;
		const id = useIndex ? sessionIdFromSessionPath(file) : undefined;
		const indexed = id === undefined ? undefined : sanitizeSessionName(lookupSessionTitle(id));
		if (indexed !== undefined) {
			// The index row selects the header read; the header the load adopts decides the row and its title.
			const header = await adoptedListHeader(file, storage, stat.size);
			if (!header) continue;
			const current = sanitizeSessionName(header.title);
			if (current) {
				if (header.id && (header.id !== id || current !== indexed)) recordSessionTitle(header.id, current);
				recent.push({ path: file, name: current, timeAgo: formatTimeAgo(stat.mtime) });
				continue;
			}
		}
		const info = await scanSessionFile(file, storage, { withStatus: true }, stat);
		if (!info || isEmptySession(info)) continue;
		const title = sanitizeSessionName(info.title);
		if (useIndex && title && info.id) recordSessionTitle(info.id, title);
		recent.push({ path: file, name: sessionDisplayName(info), timeAgo: formatTimeAgo(info.modified) });
	}
	return recent;
}

function sessionMatchesResumeArg(session: SessionInfo, sessionArg: string): boolean {
	const normalizedArg = sessionArg.toLowerCase();
	const normalizedId = session.id.toLowerCase();
	if (normalizedId.startsWith(normalizedArg)) {
		return true;
	}

	// A prefix of a canonical id matches only the id a header names, never a file's name: the file may hold another
	// session now. An id table's lookup of the prefix judges a file the same way.
	if (isCanonicalSessionIdPrefix(normalizedArg)) {
		return false;
	}

	const fileName = path.basename(session.path, ".jsonl").toLowerCase();
	if (fileName.startsWith(normalizedArg)) {
		return true;
	}

	const separator = fileName.lastIndexOf("_");
	if (separator < 0) {
		return false;
	}

	const fileSessionId = fileName.slice(separator + 1);
	return fileSessionId.startsWith(normalizedArg);
}

/**
 * The session a resume key selects in one scope's listing: the one whose id is the key,
 * else (unless `exactId`) the first whose id starts with it or, for a key that is no
 * prefix of a canonical id, whose file name does. An exact id wins over a prefix match
 * that the listing puts first.
 */
function findResumeMatch(sessions: SessionInfo[], sessionArg: string, exactId: boolean): SessionInfo | undefined {
	const normalizedArg = sessionArg.toLowerCase();
	const exact = sessions.find(session => session.id.toLowerCase() === normalizedArg);
	if (exact || exactId) return exact;
	return sessions.find(session => sessionMatchesResumeArg(session, sessionArg));
}

/** How {@link resolveResumableSession} looks a resume key up. */
export interface ResolveResumableSessionOptions {
	/** Search default global session buckets after the active/custom session directory misses. */
	allowGlobalFallback?: boolean;
	/**
	 * Match only a session whose id is the key, never one whose id or file name starts with it. A
	 * whole session id matches so without it.
	 */
	exactId?: boolean;
	/**
	 * `false`: a whole-id lookup, and {@link findUnlistedSessionContinuation},
	 * read the store's index as it stands, for a caller whose store loaded or
	 * refreshed it moments ago. Default `true`: each refreshes it once first
	 * (on `session.storage: sql`, a load of the whole index). A lookup by any
	 * other key lists the sessions through {@link listSessions}, which always
	 * refreshes.
	 */
	refresh?: boolean;
}

function isSessionStorage(value: SessionStorage | ResolveResumableSessionOptions): value is SessionStorage {
	return "listFilesSync" in value;
}

/**
 * The session the first of `groups` to hold one holds under the whole id
 * `sessionArg`: each file's stored header is read, and within a group the
 * session a listing puts first among those whose header holds the id wins.
 * A file whose header names another session, or no session, is no match. A
 * lookup reads only each file's 4 KB prefix (the stored header window only
 * when the header line runs past it), so a large session costs no read past
 * it before the open that follows reads it, and its match is the session's
 * {@link ResolvedSession}: no entry's text and no status ({@link scanSessionHead}).
 */
async function sessionHoldingId(
	sessionArg: string,
	groups: ReadonlyArray<readonly string[]>,
	storage: SessionStorage,
): Promise<ResolvedSession | undefined> {
	const id = sessionArg.toLowerCase();
	for (const files of groups) {
		if (files.length === 0) continue;
		// The fresh read judges the stored header, even when size and time match a cached listing.
		const sessions = await collectSessions(files, file => scanSessionHead(file, storage));
		const match = sessions.find(session => session.id.toLowerCase() === id);
		if (match) return match;
	}
	return undefined;
}

/**
 * {@link resolveResumableSession}'s lookup of a whole session id, before the
 * archive. Only a session whose header holds the id matches, and only these
 * files are read, in this order:
 * 1. in `localDir`, the role's own directory: the files named for the id,
 *    whether or not the store's id table names them (a build that kept no id
 *    table wrote no row), then the files with no id in their names (a
 *    session resumed by path keeps writing `current.jsonl`) together with
 *    the other files under the directory that the table names for the id,
 *    whatever their names say: the table read their header, so a generated
 *    file named for another id whose header holds this one is found;
 * 2. with `globalToo`, the other files under the sessions root that the table
 *    names, those named for the id first, then the others.
 *
 * The table is read after the directory's load, and each file it names is
 * read by its key, whether or not that load held it, so a file committed
 * between the two is found. No other file named for another id is read, and
 * outside `localDir` no file the table does not name: a file of another
 * project's directory that the table does not name is not found. A row is a
 * hint: a file it names that holds another session, or no longer exists,
 * costs one read and is passed over. On a storage without an id table (file
 * storage, a SQL store that runs without one) the files of `localDir` are
 * picked by name (named for the id, then unnamed), and those of every other
 * project directory by name too, from a whole load. `localDir` is refreshed
 * once unless `options.refresh` is false (then loaded only when the store has
 * not loaded it), and its orphaned backups are recovered first, as
 * {@link listSessions} does. A store that refreshes a directory and reads its
 * id table in one operation (`refreshAndFindPathsById`, Redis storage) does
 * the refresh and the id read in it, which reads the table afresh at every
 * call. A store that fails a load, or its id read, fails the lookup; a
 * directory that cannot be listed holds no match, as in a listing.
 */
async function resolveWholeSessionId(
	sessionArg: string,
	localDir: string,
	globalToo: boolean,
	storage: SessionStorage,
	options: ResolveResumableSessionOptions,
): Promise<ResolvedSessionMatch | undefined> {
	const id = sessionIdKey(sessionArg);
	const namedForId = (file: string): boolean => {
		const named = parseSessionFileName(file)?.id;
		return named !== undefined && sessionIdKey(named) === id;
	};
	const unnamed = (file: string): boolean => parseSessionFileName(file) === undefined;
	const sessionsRoot = getSessionsDir();
	// The id table holds a row only for an id its rule keys (`sessionIdRowKey`); for any other id, and on a storage
	// with no id read (file and memory storage), the lookup picks every project directory's files by name, so one
	// load of every path serves both steps, as before.
	const byName = storage.findPathsById === undefined || sessionIdRowKey(sessionArg) === undefined;
	const wholeFirst = byName && globalToo;
	// A shared store (`session.storage: sql`) may hold sessions another process wrote since this one loaded its
	// view of the directory. Read after the load, or in the same read, the table names each file committed before
	// it, and loads each by its key.
	let rows: string[] | undefined;
	const combined = !byName && options.refresh !== false && storage.refreshAndFindPathsById;
	if (combined) {
		rows = (await combined.call(storage, { dirs: [localDir] }, sessionArg, globalToo ? [sessionsRoot] : []))?.map(
			row => row.path,
		);
	} else {
		if (options.refresh !== false) await storage.refresh?.(wholeFirst ? undefined : { dirs: [localDir] });
		else await storage.load?.({ dirs: wholeFirst ? [localDir, sessionsRoot] : [localDir] });
		rows = byName ? undefined : (await storage.findPathsById?.(sessionArg))?.map(row => row.path);
	}
	if (rows === undefined && globalToo && !wholeFirst && !combined) {
		// A store that runs without an id table: the global step picks the files by name, from a load of every path.
		if (options.refresh !== false) await storage.refresh?.();
		else await storage.load?.({ dirs: [sessionsRoot] });
	}
	let localFiles: string[] = [];
	try {
		await recoverOrphanedBackups(localDir, storage);
		localFiles = storage.listFilesSync(localDir, "*.jsonl");
	} catch {
		// Unlistable: nothing local to read.
	}
	const ownDir = path.resolve(localDir);
	const inOwnDir = (file: string): boolean => path.resolve(path.dirname(file)) === ownDir;
	const underOwnDir = (file: string): boolean => path.resolve(file).startsWith(`${ownDir}${path.sep}`);
	// The files whose header the id table read as the id, a generated name for another id among them: each one
	// counts whether or not the listing holds it.
	const rowed = new Set(rows?.map(file => path.resolve(file)));
	const listed = new Set(localFiles.map(file => path.resolve(file)));
	const localCandidates = [
		...localFiles,
		...(rows ?? []).filter(file => underOwnDir(file) && !listed.has(path.resolve(file))),
	];
	const local = await sessionHoldingId(
		sessionArg,
		[
			localCandidates.filter(namedForId),
			localCandidates.filter(file => !namedForId(file) && (unnamed(file) || rowed.has(path.resolve(file)))),
		],
		storage,
	);
	if (local) return { session: local, scope: "local" };
	if (!globalToo) return undefined;
	let others: string[] = [];
	if (rows !== undefined) {
		const root = `${path.resolve(sessionsRoot)}${path.sep}`;
		others = rows.filter(file => !underOwnDir(file) && path.resolve(file).startsWith(root));
	} else {
		try {
			// The local directory was looked in already.
			others = await pickProjectSessionFiles(
				sessionsRoot,
				storage,
				file => !inOwnDir(file) && (namedForId(file) || unnamed(file)),
			);
		} catch {
			// Unlistable: nothing global to read.
		}
	}
	const global = await sessionHoldingId(
		sessionArg,
		[others.filter(namedForId), others.filter(file => !namedForId(file))],
		storage,
	);
	return global ? { session: global, scope: "global" } : undefined;
}

/**
 * The session the first of `files` in a listing's order holds whose header,
 * read now, names an id starting with `prefix` (lower case); a file whose
 * name records the id but whose header names another is no match.
 */
async function sessionWithIdPrefix(
	prefix: string,
	files: readonly string[],
	storage: SessionStorage,
): Promise<SessionInfo | undefined> {
	if (files.length === 0) return undefined;
	// Judged by the head stored now, never a cached entry another store's equal-size rewrite would leave stale.
	const matching = await storedHeaderFiles(files, prefix, storage, false);
	const sessions = await collectSessionsFromFiles(matching, storage, { withStatus: true, fresh: true });
	return (
		findResumeMatch(sessions, prefix, true) ?? sessions.find(session => session.id.toLowerCase().startsWith(prefix))
	);
}

/**
 * {@link resolveResumableSession}'s lookup of a key that is no whole session
 * id, before the archive. A prefix of a canonical session id (case aside), on
 * a storage with an id table, reads that table once, by a range of its index
 * ({@link idTablePrefixFiles}), and matches only a file whose header, read
 * now, names an id starting with the key, among the files the table names
 * and, directly in `localDir`, the files whose generated names carry an id
 * starting with the key, which the directory's load holds already (a build
 * that kept no id table wrote no row for them), as the whole-id lookup takes
 * them ({@link resolveWholeSessionId}): those under `localDir` first, those
 * directly in it before those deeper (a subagent transcript under a session's
 * artifacts directory), then, with `globalToo`, those elsewhere under the
 * sessions root, those directly in a project directory first; within each,
 * newest first. No other session is read, and a file named for the key whose
 * header names another id is not matched;
 * {@link resolveResumeTarget}'s continuation step follows it in `localDir`,
 * from the copies that continue the session its name records. `localDir` is
 * refreshed first unless `options.refresh` is false (then loaded only when
 * the store has not loaded it), and its orphaned backups are recovered, as
 * {@link listSessions} does. The table's answer for the files directly in a
 * project directory goes to `prefixRead`. Any other key, and a storage
 * without an id table, is matched against every session the local scope
 * lists, and then against every session: by id or file name, but a prefix
 * of a canonical id only by the id a header names, whether or not the store
 * has an id table.
 */
async function resolveKeyPrefix(
	sessionArg: string,
	localDir: string,
	globalToo: boolean,
	storage: SessionStorage,
	options: ResolveResumableSessionOptions,
	prefixRead: PrefixRead,
): Promise<ResolvedSessionMatch | undefined> {
	const prefix = sessionArg.toLowerCase();
	if (storage.findPathsByIdPrefix !== undefined && isCanonicalSessionIdPrefix(prefix)) {
		if (options.refresh !== false) await storage.refresh?.({ dirs: [localDir] });
		else await storage.load?.({ dirs: [localDir] });
		let namedForPrefix: string[] = [];
		try {
			await recoverOrphanedBackups(localDir, storage);
			namedForPrefix = storage
				.listFilesSync(localDir, "*.jsonl")
				.filter(file => parseSessionFileName(file)?.id.toLowerCase().startsWith(prefix));
		} catch {
			// Unlistable: the table still names the directory's files.
		}
		const files = await idTablePrefixFiles(prefix, storage);
		if (files) {
			const ownDir = path.resolve(localDir);
			const inOwnDir = (file: string): boolean => path.resolve(path.dirname(file)) === ownDir;
			const underOwnDir = (file: string): boolean => path.resolve(file).startsWith(`${ownDir}${path.sep}`);
			const rowed = new Set(files.map(file => path.resolve(file)));
			const local =
				(await sessionWithIdPrefix(
					prefix,
					[...files.filter(inOwnDir), ...namedForPrefix.filter(file => !rowed.has(path.resolve(file)))],
					storage,
				)) ??
				(await sessionWithIdPrefix(
					prefix,
					files.filter(file => underOwnDir(file) && !inOwnDir(file)),
					storage,
				));
			if (local) return { session: local, scope: "local" };
			if (!globalToo) return undefined;
			const sessionsRoot = getSessionsDir();
			const projectFiles = inProjectDirs(files, sessionsRoot);
			prefixRead.read = true;
			prefixRead.files = projectFiles;
			const direct = new Set(projectFiles);
			const root = `${path.resolve(sessionsRoot)}${path.sep}`;
			const global =
				(await sessionWithIdPrefix(
					prefix,
					projectFiles.filter(file => !inOwnDir(file)),
					storage,
				)) ??
				(await sessionWithIdPrefix(
					prefix,
					files.filter(file => !direct.has(file) && !underOwnDir(file) && path.resolve(file).startsWith(root)),
					storage,
				));
			return global ? { session: global, scope: "global" } : undefined;
		}
	}
	// Each file is judged by the head stored now, never the listing's scan cache.
	const localMatch = findResumeMatch(await scanSessionDir(localDir, storage, true, true), sessionArg, false);
	if (localMatch) return { session: localMatch, scope: "local" };
	if (!globalToo) return undefined;
	// A store that runs without an id table, or a key that is no id prefix, loads every session.
	prefixRead.read = true;
	prefixRead.files = undefined;
	const globalMatch = findResumeMatch(await scanAllSessions(storage, getSessionsDir(), true), sessionArg, false);
	return globalMatch ? { session: globalMatch, scope: "global" } : undefined;
}

/**
 * The session a resume key names: looked for in `sessionDir` (else `cwd`'s
 * default session directory), then, unless `sessionDir` is given without
 * `allowGlobalFallback`, in every project directory under the sessions root,
 * then among the `gc --archive` copies. In a scope, the session whose id is
 * the key wins over one whose id or file name only starts with it; `exactId`
 * takes only the former.
 *
 * A whole session id ({@link WHOLE_SESSION_ID_RE}, or any key under
 * `exactId`) is found in the project directories by the file name that
 * records it, or by the store's id table, reading no other session and of
 * that one only the 4 KB that hold its header, or its stored header window
 * when the header line runs past them ({@link resolveWholeSessionId}), so a
 * match there has no `status`. There and among the archive copies only the
 * session whose id is that id matches it, with or without `exactId`: the
 * newest archive named for the id whose header holds it. When none does, the
 * newest of them that does not read as a session is handed back by its name.
 * A prefix of a canonical id is matched only by the id a session header
 * names, whether or not the store has an id table: through that table, in
 * the local scope and then in the other project directories
 * ({@link resolveKeyPrefix}, by a range of its index, case aside), else
 * against every session the local scope lists, and then against every
 * session. Any other key is matched by id or file name against every
 * session the local scope lists, and then against every session. It takes the
 * newest archive it names. Each file a scope or the archive search reads
 * is read again, never taken from the listing's scan cache, so a match is
 * judged by the header of the bytes stored now. `storageOrOptions` is the
 * storage to read (default {@link defaultSessionStorage}) or, in its place,
 * the options.
 */
export function resolveResumableSession(
	sessionArg: string,
	cwd: string,
	sessionDir?: string,
	storageOrOptions: SessionStorage | ResolveResumableSessionOptions = defaultSessionStorage(),
	options: ResolveResumableSessionOptions = {},
): Promise<ResolvedSessionMatch | undefined> {
	const storage = isSessionStorage(storageOrOptions) ? storageOrOptions : defaultSessionStorage();
	return resolveResumable(
		sessionArg,
		cwd,
		sessionDir,
		storage,
		isSessionStorage(storageOrOptions) ? options : storageOrOptions,
		{},
	);
}

/** {@link resolveResumableSession}, recording the id table's answer for a prefix key in `prefixRead`. */
async function resolveResumable(
	sessionArg: string,
	cwd: string,
	sessionDir: string | undefined,
	storage: SessionStorage,
	resolvedOptions: ResolveResumableSessionOptions,
	prefixRead: PrefixRead,
): Promise<ResolvedSessionMatch | undefined> {
	const localSessionDir = sessionDir ?? computeDefaultSessionDir(cwd, storage);
	const globalToo = !sessionDir || resolvedOptions.allowGlobalFallback === true;
	const wholeId = resolvedOptions.exactId === true || WHOLE_SESSION_ID_RE.test(sessionArg);
	if (wholeId) {
		const match = await resolveWholeSessionId(sessionArg, localSessionDir, globalToo, storage, resolvedOptions);
		if (match) return match;
	} else {
		const match = await resolveKeyPrefix(
			sessionArg,
			localSessionDir,
			globalToo,
			storage,
			resolvedOptions,
			prefixRead,
		);
		if (match) return match;
	}

	if (!globalToo) {
		return undefined;
	}

	// `gc --archive` moves cold transcripts out of the sessions tree. They stay
	// resumable: the match is restored to its original path when it is opened.
	// The archives come newest first.
	const archiveFiles = await findArchivedSessionFiles(sessionArg, undefined, wholeId);
	let damaged: string | undefined;
	for (const file of wholeId ? archiveFiles : archiveFiles.slice(0, 1)) {
		const archived = await scanSessionFile(file, storage, { withStatus: true, fresh: true });
		if (!archived) damaged ??= file;
		else if (!wholeId || archived.id.toLowerCase() === sessionArg.toLowerCase()) {
			return { session: archived, scope: "archive" };
		}
	}
	if (!damaged) return undefined;
	// A damaged archive must not read as "no such session": the file is right
	// there under the id the caller named. Hand back what its name says and
	// let opening it report why it cannot be read.
	const stem = path.basename(damaged, ".jsonl.gz");
	const session = {
		path: damaged,
		id: stem.slice(stem.lastIndexOf("_") + 1) || sessionArg,
		cwd: "",
		created: new Date(0),
		modified: new Date(0),
		size: 0,
	};
	return { session, scope: "archive" };
}
