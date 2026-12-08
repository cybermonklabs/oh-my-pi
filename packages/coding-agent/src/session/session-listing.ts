import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@oh-my-pi/pi-ai";
import { textContent } from "@oh-my-pi/pi-tui/chat/transcript-entry";
import type { SessionListing } from "@oh-my-pi/pi-tui/overlays/session-selector";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import {
	applyEntryPatches,
	ENTRY_PATCH_CUSTOM_TYPE,
	type EntryPatchRecord,
	entryPatchRecordsIn,
	isEntryPatchRecord,
} from "@oh-my-pi/pi-utils/entry-patches";
import { hasFsCode, isEacces, isEnoent, isEnotdir } from "@oh-my-pi/pi-utils/fs-error";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { parseJsonlLenient } from "@oh-my-pi/pi-utils/stream";
import { isRecord, toError } from "@oh-my-pi/pi-utils/type-guards";
import { EVAL_STATE_CONTEXT_TYPE } from "../eval/state";
import { findArchivedSessionFiles } from "./session-archive";
import type { SessionHeader } from "./session-entries";
import { WHOLE_SESSION_ID_RE } from "./session-id-format";
import { adoptedSessionHeader, readSessionHeaderId, visitEntriesFromFile } from "./session-loader";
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
	sessionIdKey,
	sessionIdRowKey,
	storedSessionHeaderRecord,
} from "./session-storage";
import { listSessionTitles, lookupSessionTitle, recordSessionTitle, recordSessionTitles } from "./session-index";
import { overlayTitleSlotPrefix, type SessionTitleUpdate, slottedTitle } from "./session-title-slot";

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

export interface SessionInfo {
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
	messageCount: number;
	/**
	 * Persisted assistant turns; zero means the agent never replied (0-turn session).
	 * A whole-id candidate scan in a project session directory leaves this unset when the file runs
	 * past its first 4 KiB and the prefix holds no turn.
	 */
	assistantTurns?: number;
	/** File size in bytes on disk; used for compact list rendering. */
	size: number;
	firstMessage: string;
	allMessagesText: string;
	/**
	 * Coarse lifecycle status from the session's last persisted message. Optional:
	 * synthesized {@link SessionInfo}s (cross-project stubs, tests) and the match a
	 * whole session id finds in the session directories leave it unset.
	 */
	status?: SessionStatus;
}

export interface ResolvedSessionMatch {
	session: SessionInfo;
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
function deriveSessionStatus(suffix: string, records: readonly EntryPatchRecord[]): SessionStatus {
	if (!suffix) return "unknown";
	const lines = suffix.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		// Every persisted entry is `JSON.stringify(obj)` → starts with `{`. This
		// cheaply rejects blank lines and the leading partial fragment without
		// attempting to parse a multi-KB tail of a truncated line.
		if (line.charCodeAt(0) !== 123) continue;
		let entry: { type?: string; message?: TailMessage };
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry.type === "message" && entry.message) {
			// A record that sets the turn's content decides whether it ends in tool calls.
			if (records.length > 0) applyEntryPatches<object>([entry, ...records]);
			return statusFromTailMessage(entry.message);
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

/** A `message` entry whose message is a user or assistant turn, as its line holds it. */
interface TurnEntry {
	type: "message";
	message: Message;
}

/**
 * The entry of a complete `message` record line when it is a user or
 * assistant turn. JSON escapes quotes inside strings, so a bare `"user"` or
 * `"assistant"` can only be a key or value: lines without either skip the
 * parse, and large non-turn records (memory recall, tool results) cost one
 * substring scan. Malformed or partial lines return undefined.
 */
function parseTurnLine(line: string): TurnEntry | undefined {
	if (!line.includes('"user"') && !line.includes('"assistant"')) return undefined;
	let record: { type?: unknown; message?: Message };
	try {
		record = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (record.type !== "message") return undefined;
	const role = record.message?.role;
	return role === "user" || role === "assistant" ? (record as TurnEntry) : undefined;
}

/** The `entry_patch` record of a complete line; only a line that names the record's type is parsed. */
function parseEntryPatchLine(line: string): EntryPatchRecord | undefined {
	if (!line.includes(ENTRY_PATCH_CUSTOM_TYPE)) return undefined;
	let value: unknown;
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
	parentSession?: string;
	continuationOf?: string;
	timestamp?: string;
}

function normalizeTitleOverride(title: string | undefined): string | null | undefined {
	if (title === undefined) return undefined;
	return title.trim() ? title : null;
}

function sessionListHeaderFromRecord(
	record: Record<string, unknown> | SessionHeader | undefined,
	titleOverride?: string | null,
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
		parentSession: typeof record.parentSession === "string" ? record.parentSession : undefined,
		continuationOf: typeof record.continuationOf === "string" ? record.continuationOf : undefined,
		timestamp: typeof record.timestamp === "string" ? record.timestamp : undefined,
	};
}

function parseSessionListHeaderLine(line: string, titleOverride?: string | null): SessionListHeader | undefined {
	if (extractStringProperty(line, "type") !== "session") return undefined;
	const id = extractStringProperty(line, "id");
	if (!id) return undefined;
	return {
		type: "session",
		id,
		cwd: extractStringProperty(line, "cwd"),
		title: titleOverride === null ? undefined : (titleOverride ?? extractStringProperty(line, "title")),
		parentSession: extractStringProperty(line, "parentSession"),
		continuationOf: extractStringProperty(line, "continuationOf"),
		timestamp: extractStringProperty(line, "timestamp"),
	};
}

function parseSessionListHeader(
	content: string,
	entries: Array<Record<string, unknown>>,
): SessionListHeader | undefined {
	const firstEntry = entries[0];
	const parsedSlotTitle = normalizeTitleOverride(
		firstEntry?.type === "title" && typeof firstEntry.title === "string" ? firstEntry.title : undefined,
	);
	const parsedHeader = sessionListHeaderFromRecord(entries[firstEntry?.type === "title" ? 1 : 0], parsedSlotTitle);
	if (parsedHeader) return parsedHeader;

	let slotTitle: string | null | undefined;
	let firstNonEmpty = true;
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		if (firstNonEmpty && extractStringProperty(line, "type") === "title") {
			slotTitle = normalizeTitleOverride(extractStringProperty(line, "title"));
			firstNonEmpty = false;
			continue;
		}
		return parseSessionListHeaderLine(line, slotTitle);
	}
	return undefined;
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
	return sessionListHeaderFromRecord(stored.header, normalizeTitleOverride(slot?.title));
}

/** The stored head a listing read with the title the storage lays over it for display (see {@link readListSlices}). */
interface StoredListHead {
	head: string;
	title: SessionTitleUpdate;
}

/**
 * A listing's read of `file`: its first {@link SESSION_LIST_PREFIX_BYTES} and
 * last `suffixBytes`, as {@link SessionStorage.readTextSlices} gives them for
 * display, and, when the storage lays a title over the stored bytes, the
 * stored head with that title, for {@link listedHeader}. On a storage that
 * keeps a title beside the stored bytes ({@link SessionStorage.readStoredSlices})
 * one read gives the stored head and the title, and the display head is that
 * head with the title's slot laid over it, as `readTextSlices` lays it. A
 * stored head that starts with U+FEFF, which each backend decodes for display
 * in its own way, is read for display again; the stored head of the first
 * read is still the one {@link listedHeader} judges.
 */
async function readListSlices(
	storage: SessionStorage,
	file: string,
	suffixBytes: number,
): Promise<[content: string, suffix: string, stored: StoredListHead | undefined]> {
	if (!storage.readStoredSlices) {
		const [content, suffix] = await storage.readTextSlices(file, SESSION_LIST_PREFIX_BYTES, suffixBytes);
		return [content, suffix, undefined];
	}
	const [head, suffix, title] = await storage.readStoredSlices(file, SESSION_LIST_PREFIX_BYTES, suffixBytes);
	const stored = title ? { head, title } : undefined;
	if (head.startsWith("\uFEFF")) {
		const [content, shownSuffix] = await storage.readTextSlices(file, SESSION_LIST_PREFIX_BYTES, suffixBytes);
		return [content, shownSuffix, stored];
	}
	return [title ? overlayTitleSlotPrefix(head, SESSION_LIST_PREFIX_BYTES, title) : head, suffix, stored];
}

/**
 * The header a listing shows `file` under. The listing's lenient read of the
 * display head (`content`, parsed as `entries`) gives its title, and with no
 * title laid over the stored head its identity too: the display bytes are
 * then the stored bytes. A title laid over the stored head (`stored`) can
 * cover the header a load adopts and show another line as the header, so
 * then the identity (id, cwd, parent, continuation, created) is the header
 * the file's load adopts ({@link adoptedSessionHeader}): a row names the
 * session `SessionManager.open` opens the file as, the one ACP's load by the
 * listed id and the picker's claim of it meet. A file whose load adopts no
 * header is not listed, whatever the display bytes show.
 */
async function listedHeader(
	file: string,
	storage: SessionStorage,
	content: string,
	entries: Array<Record<string, unknown>>,
	stored: StoredListHead | undefined,
	size: number,
): Promise<SessionListHeader | undefined> {
	const display = parseSessionListHeader(content, entries);
	if (!display || !stored) return display;
	const adopted = sessionListHeaderFromRecord(
		await adoptedSessionHeader(file, storage, size, stored.head, SESSION_LIST_PREFIX_BYTES),
	);
	return adopted && { ...adopted, title: display.title };
}

function getSessionListWorkerCount(fileCount: number): number {
	if (fileCount <= SESSION_LIST_PARALLEL_THRESHOLD) return 1;
	return Math.min(
		SESSION_LIST_MAX_WORKERS,
		os.availableParallelism(),
		Math.ceil(fileCount / SESSION_LIST_PARALLEL_THRESHOLD),
	);
}

/**
 * Scan a single session file into a {@link SessionInfo}. Reads the 4 KB
 * prefix, plus the 32 KB tail when `withStatus` is set; unless `lineScan` is
 * false, a record the windows miss is recovered by one
 * {@link SessionStorage.scanLines} pass. A full rewrite between two chunks of
 * that pass fails it: the scan then runs again from a new stat, so every
 * field of the result, and the stat it is cached under, come from one body.
 * Without the pass, what the windows miss stays unknown: the prompt falls
 * back as on a storage without `scanLines`, and `assistantTurns` is unset
 * when the windows hold no turn of a file longer than the prefix.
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
	withStatus: boolean,
	knownStat?: SessionStorageStat,
	fresh = false,
	lineScan = true,
): Promise<SessionInfo | undefined> {
	let passes = 0;
	try {
		return await retryRacedRead(() => {
			passes++;
			return scanSessionFileOnce(file, storage, withStatus, passes === 1 ? knownStat : undefined, {
				lastPass: passes > RACED_READ_RETRIES,
				fresh,
				lineScan,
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
 * bytes whatever the cache holds for its stat, judges its header by the
 * stored-header rule ({@link storedListHeader}) instead of the listing's
 * lenient read, and caches nothing. Any other pass reads the display bytes
 * and keeps the lenient read, cached by stat, but where a title is laid over
 * the stored head names the file by the header its load adopts
 * ({@link listedHeader}), judged from the stored head ({@link readListSlices}).
 * Without `lineScan` the pass reads the windows alone.
 */
async function scanSessionFileOnce(
	file: string,
	storage: SessionStorage,
	withStatus: boolean,
	knownStat: SessionStorageStat | undefined,
	options: { lastPass: boolean; fresh: boolean; lineScan: boolean },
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
	// `withStatus` (the tail window) and `lineScan` (the line pass) change what a
	// scan reads and returns, so each variant is cached under its own key.
	const cacheKey = `${withStatus ? "s" : "h"}${options.lineScan ? "" : "w"}\0${file}`;
	const cached = cache.get(cacheKey);
	if (!options.fresh && cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
		return cached.info ? { ...cached.info } : undefined;
	}
	try {
		const suffixBytes = withStatus ? SESSION_LIST_SUFFIX_BYTES : 0;
		let content: string;
		let suffix: string;
		let title: SessionTitleUpdate | undefined;
		let stored: StoredListHead | undefined;
		if (options.fresh) {
			[content, suffix, title] = await readStoredSlices(storage, file, SESSION_LIST_PREFIX_BYTES, suffixBytes);
		} else {
			[content, suffix, stored] = await readListSlices(storage, file, suffixBytes);
		}
		const { size, mtime } = stat;
		const entries = parseJsonlLenient<Record<string, unknown>>(content);
		// The prefix's own records, then the tail's, in file order: a tail that overlaps the prefix repeats some, which changes nothing.
		const tailRecords = entryPatchRecordsIn(suffix);
		applyEntryPatches<object>(tailRecords.length > 0 ? [...entries, ...tailRecords] : entries);
		const header = options.fresh
			? await storedListHeader(file, storage, content, title, size)
			: await listedHeader(file, storage, content, entries, stored, size);
		if (!header) {
			// Cache the negative result too: an unparseable file stays unparseable
			// until its stat identity changes.
			if (!options.fresh) cache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, info: undefined });
			return undefined;
		}

		let parsedMessageCount = 0;
		let assistantTurns = 0;
		let firstMessage = "";
		const allMessages: string[] = [];
		let shortSummary: string | undefined;

		for (let i = 1; i < entries.length; i++) {
			const entry = entries[i] as { type?: string; message?: Message; shortSummary?: string };

			if (entry.type === "compaction" && typeof entry.shortSummary === "string") {
				shortSummary = entry.shortSummary;
			}

			if (entry.type === "message" && entry.message) {
				parsedMessageCount++;
				if (entry.message.role === "assistant") assistantTurns++;

				if (entry.message.role === "user" || entry.message.role === "assistant") {
					const messageText = textContent(entry.message.content, " ");

					if (messageText) {
						allMessages.push(messageText);

						if (!firstMessage && entry.message.role === "user") {
							firstMessage = messageText;
						}
					}
				}
			}
		}

		assistantTurns = Math.max(assistantTurns, countAssistantMarkers(content), countAssistantMarkers(suffix));
		// Records between the bounded windows go unseen: a first prompt behind a
		// large leading entry (memory recall, attachment) or a reply (after a
		// `/skill:` invocation), and an assistant record that fits in neither
		// window. Recover both in one line-boundary pass rather than trusting the gap.
		const needPrompt = !firstMessage;
		const needTurn = assistantTurns === 0;
		if ((needPrompt || needTurn) && size > SESSION_LIST_PREFIX_BYTES && options.lineScan && storage.scanLines) {
			let promptEntry: TurnEntry | undefined;
			// The records the scan read while it looked for the prompt, in file order.
			const scannedRecords: EntryPatchRecord[] = [];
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
				// The records the scan read, then the tail's, in file order: a tail the scan reached repeats some, which changes nothing.
				applyEntryPatches<object>([promptEntry, ...scannedRecords, ...tailRecords]);
				// Cap at what a prompt read from the prefix could hold.
				const prompt = textContent(promptEntry.message.content, " ").slice(0, SESSION_LIST_PREFIX_BYTES);
				if (prompt) {
					firstMessage = prompt;
					allMessages.unshift(prompt);
				}
			}
		}
		firstMessage ||= extractFirstDisplayMessageFromPrefix(content) ?? "";
		const messageCount = Math.max(parsedMessageCount, countMessageMarkers(content));
		const info: SessionInfo = {
			path: file,
			id: header.id,
			cwd: header.cwd ?? "",
			title: header.title ?? shortSummary,
			parentSessionPath: header.parentSession,
			continuationOf: header.continuationOf,
			created: new Date(header.timestamp ?? ""),
			modified: mtime,
			messageCount,
			// Without the line pass a turn the windows miss is unknown, not absent.
			assistantTurns: needTurn && size > SESSION_LIST_PREFIX_BYTES && !options.lineScan ? undefined : assistantTurns,
			size,
			firstMessage: firstMessage || "(no messages)",
			allMessagesText: allMessages.length > 0 ? allMessages.join(" ") : firstMessage,
			status: withStatus ? deriveSessionStatus(suffix, tailRecords) : undefined,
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

async function collectSessionsFromFileStride(
	files: readonly string[],
	storage: SessionStorage,
	startIndex: number,
	stride: number,
	withStatus: boolean,
	fresh: boolean,
	lineScan: boolean,
): Promise<SessionInfo[]> {
	const sessions: SessionInfo[] = [];

	for (let i = startIndex; i < files.length; i += stride) {
		const session = await scanSessionFile(files[i], storage, withStatus, undefined, fresh, lineScan);
		if (session) sessions.push(session);
	}

	return sessions;
}

/**
 * The sessions `files` hold, newest first; `fresh` reads stored headers and caches nothing, even at the same
 * size and time, and without `lineScan` no line pass reads past the windows (see {@link scanSessionFileOnce}).
 */
async function collectSessionsFromFiles(
	files: readonly string[],
	storage: SessionStorage,
	withStatus: boolean,
	fresh = false,
	lineScan = true,
): Promise<SessionInfo[]> {
	const workerCount = getSessionListWorkerCount(files.length);
	const sessions =
		workerCount === 1
			? await collectSessionsFromFileStride(files, storage, 0, 1, withStatus, fresh, lineScan)
			: (
					await Promise.all(
						Array.from({ length: workerCount }, (_, workerIndex) =>
							collectSessionsFromFileStride(
								files,
								storage,
								workerIndex,
								workerCount,
								withStatus,
								fresh,
								lineScan,
							),
						),
					)
				).flat();

	return sessions.sort(compareNewestFirst);
}

/** Newest `modified` first; ties break on `created`, then path, so every listing orders alike. */
function compareNewestFirst(a: SessionInfo, b: SessionInfo): number {
	return (
		b.modified.getTime() - a.modified.getTime() ||
		b.created.getTime() - a.created.getTime() ||
		b.path.localeCompare(a.path)
	);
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
		return await collectSessionsFromFiles(files, storage, withStatus, fresh);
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
		return await collectSessionsFromFiles(files, storage, withStatus);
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
		await storage.refresh?.();
		const files =
			storage instanceof FileSessionStorage
				? await dedupeRealPaths(await scanBucketFiles(sessionsRoot, "*.jsonl"))
				: storage.listFilesSync(sessionsRoot, "*/*.jsonl");
		return await collectSessionsFromFiles(files, storage, true, fresh);
	} catch {
		return [];
	}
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
 * title history.db indexes, built without reading a session file, so the
 * picker opens at once over thousands of sessions; `complete` settles with
 * the full scan, newest first, untitled empties dropped unless pinned. With
 * nothing indexed, `sessions` waits for the full scan.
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
	return pickerListing(files, storage, pinnedIds, () => collectSessionsFromFiles(files, storage, true));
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
		collectSessionsFromFiles(onDisk ? await dedupeRealPaths(files) : files, storage, true),
	);
}

function settledListing(sessions: SessionInfo[]): PickerListing {
	return { sessions, complete: Promise.resolve(sessions) };
}

/**
 * Two-pass listing over `files`: indexed-title rows now, `scan`'s rows later.
 * The full scan also syncs the index with the titles it read, so sessions
 * titled before the index existed pre-populate the next listing.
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
	const sessions = await indexedSessions(files, titles);
	// Start the scan only now: its reads would otherwise queue ahead of the stats above.
	const complete = scan().then(scanned => {
		if (useIndex) indexScannedTitles(scanned, titles);
		return filterSessionsForPicker(scanned, pinnedIds);
	});
	return sessions.length > 0 ? { sessions, complete } : settledListing(await complete);
}

/**
 * Preliminary picker rows for the `files` whose session id has an indexed
 * title, from the file name, `stat`, and the title alone. What only a content
 * read yields stays neutral: no `cwd`, first message, or status. A titled
 * session is never {@link isEmptySession} and each id gets one row, so the
 * rows are a subset of the full scan's.
 */
async function indexedSessions(files: readonly string[], titles: ReadonlyMap<string, string>): Promise<SessionInfo[]> {
	if (titles.size === 0) return [];
	const titled = new Map<string, { file: string; title: string }>();
	for (const file of files) {
		const id = sessionIdFromSessionPath(file);
		if (!id || titled.has(id)) continue;
		const title = sanitizeSessionName(titles.get(id));
		if (title) titled.set(id, { file, title });
	}
	const sessions = await Promise.all(
		Array.from(titled, async ([id, { file, title }]): Promise<SessionInfo | undefined> => {
			let stat: fs.Stats;
			try {
				stat = await fs.promises.stat(file);
			} catch {
				return undefined;
			}
			return {
				path: file,
				id,
				cwd: "",
				title,
				created: sessionCreatedFromSessionPath(file) ?? stat.mtime,
				modified: stat.mtime,
				messageCount: 0,
				size: stat.size,
				firstMessage: "",
				allMessagesText: "",
			};
		}),
	);
	return sessions.filter(session => session !== undefined).sort(compareNewestFirst);
}

/**
 * Upsert the scanned titles history.db lacks or holds differently, e.g. of
 * sessions titled before the index existed, so the next listing pre-populates them.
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
 * file RPC `open_session` and `SessionManager.continueRecent` open. It
 * decides which file opens, so it reads each candidate's stored bytes and
 * judges its header by the stored-header rule, never by what the listing's
 * cache holds for a stat another store's rewrite can leave unchanged (see
 * {@link SESSION_SCAN_CACHE_MAX}). Exported for testing.
 */
export async function findMostRecentNonEmptySession(
	sessionDir: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<string | null> {
	// Status on: answered-ness comes from the tail lifecycle, not the 4 KB
	// prefix, so a transcript whose first assistant record starts past the
	// prefix is never skipped.
	const sessions = await scanSessionDir(sessionDir, storage, true, true);
	return sessions.find(session => !isEmptySession(session))?.path ?? null;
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
	const start = await scanSessionFile(target, storage, false, undefined, true);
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
	session: SessionInfo;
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
 * not listed at all, and a whole id matches no file that holds another
 * session; such a file is found here by its generated name, in the same
 * scopes the lookup searched. That step reads the store's index as the
 * lookup left it: the lookup refreshed it, or `options.refresh` said not to.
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
 */
export async function findRecentSessionContinuation(
	sessionPath: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<SessionContinuation | undefined> {
	const target = path.resolve(sessionPath);
	const picked = await scanSessionFile(target, storage, false, undefined, true);
	if (!picked) return undefined;
	// Walk the links up to the first copy.
	let root = picked;
	const ancestors = new Set([root.path]);
	while (root.continuationOf) {
		const parent = await findSessionInDirectory(path.dirname(target), root.continuationOf, storage);
		if (!parent || ancestors.has(parent.path)) break;
		ancestors.add(parent.path);
		root = parent;
	}
	const continuations = await continuationsAfter(root.path, root.created.getTime(), storage);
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
 * The session with id `id` in directory `dir`, judged by its stored header
 * ({@link sessionHoldingId}): the files of `dir` named `<time>_<id>.jsonl`
 * first, matched by name here (indexed storage's listing matches only `*`,
 * `*.ext` and exact names), then the files whose names hold no id (a session
 * resumed by path keeps writing `current.jsonl`), with each file of `dir`
 * the store's id table names for `id` (`findPathsById`, SQL and Redis
 * storage), whatever its name says. A continuation check is no candidate
 * selection: each file keeps the listing's line pass.
 */
async function findSessionInDirectory(
	dir: string,
	id: string,
	storage: SessionStorage,
): Promise<SessionInfo | undefined> {
	await storage.refresh?.({ dirs: [dir] });
	const own = path.resolve(dir);
	const indexed = new Set(
		((await storage.findPathsById?.(id)) ?? [])
			.map(entry => entry.path)
			.filter(file => path.dirname(path.resolve(file)) === own),
	);
	const namedForId = (file: string): boolean => parseSessionFileName(file)?.id.toLowerCase() === id.toLowerCase();
	const files = [...new Set([...storage.listFilesSync(dir, "*.jsonl"), ...indexed])];
	return sessionHoldingId(
		id,
		[
			files.filter(namedForId),
			files.filter(file => !namedForId(file) && (!parseSessionFileName(file) || indexed.has(file))),
		],
		storage,
		true,
	);
}

/**
 * The sessions in the directory of `sessionFile`, other than it, that continue
 * another session, keyed by the id they continue. A continuation is named
 * `<move time>_<id>.jsonl` and moves only after the session it continues was
 * created (`since`, epoch milliseconds), so only files named after that time are read.
 */
async function continuationsAfter(
	sessionFile: string,
	since: number,
	storage: SessionStorage,
): Promise<Map<string, SessionInfo[]>> {
	const self = path.resolve(sessionFile);
	await storage.refresh?.({ dirs: [path.dirname(self)] });
	const after = Number.isFinite(since) ? since : Number.NEGATIVE_INFINITY;
	const later = storage.listFilesSync(path.dirname(self), "*.jsonl").filter(file => {
		const name = parseSessionFileName(file);
		return name !== undefined && name.createdAt >= after && path.resolve(file) !== self;
	});
	const continuations = new Map<string, SessionInfo[]>();
	for (const session of await collectSessionsFromFiles(later, storage, false, true)) {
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

/** Creation time encoded in a `<file-safe-timestamp>_<id>.jsonl` filename (`2026-01-02T03-04-05-678Z_…`), if present. */
function sessionCreatedFromSessionPath(file: string): Date | undefined {
	const match = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/.exec(path.basename(file));
	if (!match) return undefined;
	const created = new Date(`${match[1]}:${match[2]}:${match[3]}.${match[4]}Z`);
	return Number.isNaN(created.getTime()) ? undefined : created;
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
		for (const file of files) {
			try {
				stated.push({ file, stat: storage.statSync(file) });
			} catch {}
		}
	}
	return stated.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
}

/** Header-level {@link SessionInfo} with status for one session file; undefined when unreadable or not a session. */
export function readSessionInfo(file: string): Promise<SessionInfo | undefined> {
	return scanSessionFile(file, defaultSessionStorage(), true);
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
		const info = await scanSessionFile(file, storage, true, stat);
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
			const info = await scanSessionFile(file, storage, true, stat);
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
 * Get recent sessions for display in the welcome screen.
 *
 * Deliberately avoids {@link scanSessionDir}'s full-directory content scan
 * (multi-hundred-ms with thousands of sessions): lists files, sorts by mtime,
 * and resolves names for the newest `limit` files from the history.db title
 * index. Files without an indexed title (legacy sessions, branch/fork copies)
 * fall back to a per-file header scan whose title — when present — is
 * backfilled into the index so the next launch skips the read.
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
		const indexed = id ? lookupSessionTitle(id) : undefined;
		if (indexed) {
			recent.push({ path: file, name: indexed, timeAgo: formatTimeAgo(stat.mtime) });
			continue;
		}
		const info = await scanSessionFile(file, storage, true, stat);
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
 * else (unless `exactId`) the first whose id or file name starts with it. An exact id
 * wins over a prefix match that the listing puts first.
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
 * A file whose header names another session, or no session, is no match.
 * Each read uses the 4 KB prefix (the stored header window only when the
 * header line runs past it), with no tail window or status. Without
 * `lineScan`, no line pass reads through a large first entry or prompt.
 */
async function sessionHoldingId(
	sessionArg: string,
	groups: ReadonlyArray<readonly string[]>,
	storage: SessionStorage,
	lineScan: boolean,
): Promise<SessionInfo | undefined> {
	for (const files of groups) {
		if (files.length === 0) continue;
		// The fresh scan judges the stored header, even when size and time match a cached listing.
		const sessions = await collectSessionsFromFiles(files, storage, false, true, lineScan);
		const match = findResumeMatch(sessions, sessionArg, true);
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
 * {@link listSessions} does. A store that fails a load, or its id read, fails
 * the lookup; a directory that cannot be listed holds no match, as in a
 * listing.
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
	// view of the directory.
	if (options.refresh !== false) await storage.refresh?.(wholeFirst ? undefined : { dirs: [localDir] });
	else await storage.load?.({ dirs: wholeFirst ? [localDir, sessionsRoot] : [localDir] });
	// Read after the load, the table names each file committed before it, and loads each by its key.
	const rows = byName ? undefined : (await storage.findPathsById?.(sessionArg))?.map(row => row.path);
	if (rows === undefined && globalToo && !wholeFirst) {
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
		false,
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
		false,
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
	const sessions = await collectSessionsFromFiles(matching, storage, true, true);
	return (
		findResumeMatch(sessions, prefix, true) ?? sessions.find(session => session.id.toLowerCase().startsWith(prefix))
	);
}

/**
 * {@link resolveResumableSession}'s lookup of a key that is no whole session
 * id, before the archive. A prefix of a canonical session id (case aside), on
 * a storage with an id table, reads that table once, by a range of its index
 * ({@link idTablePrefixFiles}), and matches only a file it names whose
 * header, read now, names an id starting with the key, as the whole-id lookup
 * takes every file the table names ({@link resolveWholeSessionId}): those
 * under `localDir` first, those directly in it before those deeper (a
 * subagent transcript under a session's artifacts directory), then, with
 * `globalToo`, those elsewhere under the sessions root, those directly in a
 * project directory first. No other session is read, and a file named for the
 * key whose header names another id is not matched;
 * {@link resolveResumeTarget}'s continuation step follows it in `localDir`,
 * from the copies that continue the session its name records. `localDir` is
 * refreshed first unless `options.refresh` is false (then loaded only when
 * the store has not loaded it), and its orphaned backups are recovered, as
 * {@link listSessions} does. The table's answer for the files directly in a
 * project directory goes to `prefixRead`. Any other key, and a
 * storage without an id table, is matched by id or file name against every
 * session the local scope lists, and then against every session.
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
		try {
			await recoverOrphanedBackups(localDir, storage);
		} catch {
			// Unlistable: the table still names the directory's files.
		}
		const files = await idTablePrefixFiles(prefix, storage);
		if (files) {
			const ownDir = path.resolve(localDir);
			const inOwnDir = (file: string): boolean => path.resolve(path.dirname(file)) === ownDir;
			const underOwnDir = (file: string): boolean => path.resolve(file).startsWith(`${ownDir}${path.sep}`);
			const local =
				(await sessionWithIdPrefix(prefix, files.filter(inOwnDir), storage)) ??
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
 * A prefix of a canonical id is looked up through the store's id table and
 * matched by the id a session header names, in the local scope and then in
 * the other project directories ({@link resolveKeyPrefix}, by a range of
 * its index, case aside); any other key is matched against every session
 * the local scope lists, and then against every session. It takes the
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
		const archived = await scanSessionFile(file, storage, true, undefined, true);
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
		messageCount: 0,
		size: 0,
		firstMessage: "",
		allMessagesText: "",
	};
	return { session, scope: "archive" };
}
