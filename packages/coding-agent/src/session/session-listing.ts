import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@oh-my-pi/pi-ai";
import { singleLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { titleTextFromSkillPrompt } from "./transcript/skill-title-input";
import type { SessionListing } from "../modes/view-model/overlays/session-selector";
import {
	buildConversationTree,
	type ConversationNode,
	type ConversationPath,
	type ConversationStep,
	conversationStep,
	recordText,
} from "./conversation-tree";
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
import { mapWithConcurrencyLimit } from "../task/parallel";
import {
	parseSessionForkTrigger,
	parseSessionOrigin,
	type SessionEntry,
	type SessionForkTrigger,
	type SessionHeader,
	type SessionOrigin,
	resolveSessionLeafId,
} from "./session-entries";
import { CANONICAL_SESSION_ID_RE, WHOLE_SESSION_ID_RE } from "./session-id-format";
import { findArchivedSessionFiles, isArchivedSessionPath, liveSessionPathForArchive } from "./session-archive";
import { readAdoptionSlices, readSessionHeaderId, sessionHeaderAdoption, visitEntriesFromFile } from "./session-loader";
import { computeDefaultSessionDirAsync } from "./session-paths";
import {
	defaultSessionStorage,
	FileSessionStorage,
	isCanonicalSessionIdPrefix,
	isSessionLeaseHeld,
	RACED_READ_RETRIES,
	readStoredSlices,
	SESSION_HEADER_PREFIX_BYTES,
	SessionReadConflictError,
	SessionStoredBytesNotUtf8Error,
	retryRacedRead,
	type SessionStorage,
	type SessionStorageStat,
	storedSessionHeaderRecord,
	sessionIdRowKey,
	sessionIdTableKey,
	sessionLeaseRoot,
} from "./session-storage";
import { listSessionTitles, lookupSessionTitle, recordSessionTitle, recordSessionTitles } from "./session-index";
import { sortPinnedFirst } from "./session-pins";
import { overlayTitleSlotPrefix, type SessionTitleUpdate, slottedTitle } from "./session-title-slot";
import { overlapsWindow, type TimeWindow } from "./time-window";
import { fillIndexedSessionCwds } from "./transcript-index";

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
	/** Client other than the terminal that started the session (header `origin`); see {@link isForeignSession}. */
	origin?: SessionOrigin;
	/** Path to the parent session (if this session was forked). */
	parentSessionPath?: string;
	/** What created this session from its parent (header `forkTrigger`). */
	forkTrigger?: SessionForkTrigger;
	/** Id of the session a rewind, edit or retry branches off in the conversation (header `branchOf`). */
	branchOf?: string;
	/** One-line excerpt of the last prompt in the tail window, when a status scan read it. */
	lastPrompt?: string;
	/** One-line excerpt of the text the last prompt got back, when a status scan read it. */
	lastReply?: string;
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
	/**
	 * `provider/model` of the session's last persisted assistant reply. Unset
	 * when the session never replied, when the listing read no tail window, or
	 * when the reply lies outside it.
	 */
	model?: string;
}

export interface ResolvedSessionMatch {
	session: SessionInfo;
	/** `archive`: the match is a `gc --archive` copy and is restored when opened. */
	scope: "local" | "global" | "archive";
	/**
	 * Set when `session` is not the session the key matched but a newer stored copy of its conversation
	 * ({@link newestSessionCopy}); the caller reports it as it reports {@link findSessionContinuation}'s answer.
	 */
	continuation?: SessionContinuation;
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
 * scans) skip the open+read+parse for unchanged files. The stat still
 * runs on every scan — it IS the invalidation check: a hit requires both
 * `mtimeMs` and `size` to match. This covers the two mutation paths:
 * - streaming appends grow `size` (and bump `mtimeMs`);
 * - `updateSessionTitle` rewrites the fixed-width title slot in place via
 *   `writeSync`, which leaves `size` unchanged but updates `mtimeMs`.
 * Negative results (unparseable files) are cached too, as `undefined` info.
 * Budget the retained metadata and text rather than a fixed number of paths:
 * most rows are small, but first prompts and search excerpts vary in size.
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
const SESSION_SCAN_CACHE_BYTES = 96 * 1024 * 1024;

interface SessionScanCacheEntry {
	mtimeMs: number;
	size: number;
	info: SessionInfo | undefined;
}

type SessionScanCache = LRUCache<string, SessionScanCacheEntry>;

function createSessionScanCache(): SessionScanCache {
	return new LRUCache({
		maxSize: SESSION_SCAN_CACHE_BYTES,
		sizeCalculation: ({ info }, key) => {
			let chars = key.length;
			if (info) {
				chars += info.path.length + info.id.length + info.cwd.length + (info.title?.length ?? 0);
				chars += (info.parentSessionPath?.length ?? 0) + (info.continuationOf?.length ?? 0);
				chars += info.firstMessage.length + (info.lastPrompt?.length ?? 0) + (info.lastReply?.length ?? 0);
				if (info.allMessagesText !== info.firstMessage) chars += info.allMessagesText.length;
			}
			// Approximate object, map, date and string overhead plus UTF-16 payloads.
			return 512 + 2 * chars;
		},
	});
}

/** All {@link FileSessionStorage} instances view the same real filesystem, so they share one cache. */
const fileSessionScanCache = createSessionScanCache();
/** Other storages (in-memory test doubles) each carry their own cache to avoid cross-instance path collisions. */
const kScanCache = Symbol("session-listing.scanCache");

interface StorageWithScanCache extends SessionStorage {
	[kScanCache]?: SessionScanCache;
}

function getSessionScanCache(storage: SessionStorage): SessionScanCache {
	if (storage instanceof FileSessionStorage) return fileSessionScanCache;
	const holder = storage as StorageWithScanCache;
	if (!holder[kScanCache]) holder[kScanCache] = createSessionScanCache();
	return holder[kScanCache];
}

function validScanEntry(
	cache: SessionScanCache,
	key: string,
	stat: SessionStorageStat,
): SessionScanCacheEntry | undefined {
	const cached = cache.get(key);
	return cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size ? cached : undefined;
}

function sanitizeSessionName(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const newline = value.indexOf("\n");
	const firstLine = newline < 0 ? value : value.slice(0, newline);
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

interface SessionTail {
	status: SessionStatus;
	model?: string;
	lastPrompt?: string;
	lastReply?: string;
}

/** Characters of the last prompt and reply a listing keeps: enough to tell sibling branches apart. */
const LAST_EXCHANGE_CHARS = 240;

/**
 * The conversation tree of a fork family (`paths`: its sessions, root first, then oldest first), its leaves keyed
 * by session path: each session's current path (branches abandoned inside a session stay out) merged by
 * {@link buildConversationTree}. A session that cannot be read is left out.
 */
export async function readFamilyTree(
	paths: readonly string[],
	storage: SessionStorage = defaultSessionStorage(),
): Promise<ConversationNode | undefined> {
	return buildConversationTree(await readSessionPaths(paths, storage));
}

/**
 * The current path of each session in `paths` (the leaf a resume continues from, by the session manager's rule),
 * keyed by session path, in order; a session that cannot be read is left out.
 */
export async function readSessionPaths(
	paths: readonly string[],
	storage: SessionStorage = defaultSessionStorage(),
): Promise<ConversationPath[]> {
	const read = await Promise.all(
		paths.map(async (path): Promise<ConversationPath | undefined> => {
			const ordered: SessionEntry[] = [];
			try {
				await visitEntriesFromFile(
					path,
					entry => {
						if (entry.type !== "session") ordered.push(entry);
					},
					storage,
				);
			} catch (err) {
				logger.debug("Family session unreadable", { path, error: String(err) });
				return undefined;
			}
			applyEntryPatches(ordered);
			// The leaf a resume continues from, by the same rule as the session manager's load.
			const entries = new Map(ordered.map(entry => [entry.id, entry]));
			const steps: ConversationStep[] = [];
			for (let id = resolveSessionLeafId(ordered); id !== null && steps.length <= entries.size;) {
				const entry = entries.get(id);
				if (!entry) break;
				steps.push(conversationStep(entry));
				id = entry.parentId;
			}
			return { key: path, steps: steps.reverse() };
		}),
	);
	return read.filter(path => path !== undefined);
}

/**
 * Derive {@link SessionStatus}, the newest assistant reply's `provider/model`, and the last
 * prompt with the text of its reply (each a {@link LAST_EXCHANGE_CHARS} excerpt) from
 * a tail window of a session file. Entries are newline-terminated on write, so within
 * the window only the first line can be a partial fragment — it fails to parse and is
 * skipped. An assistant reply without an identity leaves the model unknown; nothing
 * older stands in for it.
 */
function deriveSessionTail(suffix: string, records: readonly EntryPatchRecord[]): SessionTail {
	const tail: SessionTail = { status: "unknown" };
	let statusFound = false;
	let modelFound = false;
	if (!suffix) return tail;
	// Transcript text reaches the terminal row and the search haystack: strip controls
	// whole (C1 and escape payloads included), not just C0 as sanitizeSessionName does.
	const excerpt = (content: unknown): string | undefined => {
		const text = singleLine(stripControl(recordText(content))).trim();
		return text ? text.slice(0, LAST_EXCHANGE_CHARS) : undefined;
	};
	const lines = suffix.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		// Every persisted entry is `JSON.stringify(obj)` → starts with `{`. This
		// cheaply rejects blank lines and the leading partial fragment without
		// attempting to parse a multi-KB tail of a truncated line.
		if (line.charCodeAt(0) !== 123) continue;
		// Past the newest reply only the last prompt (and a text reply, when the newest had none) is wanted:
		// skip tool results and the like unparsed.
		if (
			modelFound &&
			!line.includes('"role":"user"') &&
			(tail.lastReply !== undefined || !line.includes('"role":"assistant"'))
		)
			continue;
		let entry: { type?: string; message?: TailMessage };
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (records.length > 0 && entry.type === "message") applyEntryPatches<object>([entry, ...records]);
		const message = entry.type === "message" ? entry.message : undefined;
		if (!message) continue;
		if (!statusFound) {
			tail.status = statusFromTailMessage(message);
			statusFound = true;
		}
		if (message.role === "user") {
			tail.lastPrompt ??= excerpt(message.content);
			if (tail.lastPrompt && modelFound) break;
			continue;
		}
		if (message.role !== "assistant") continue;
		// Only a reply to the last prompt: a pending prompt has none.
		if (!tail.lastPrompt) tail.lastReply ??= excerpt(message.content);
		if (modelFound) continue;
		modelFound = true;
		const { provider, model } = message;
		if (typeof provider === "string" && provider && typeof model === "string" && model) {
			const label = singleLine(stripControl(`${provider}/${model}`)).trim();
			if (label) tail.model = label;
		}
		if (tail.lastPrompt) break;
	}
	return tail;
}

interface TailMessage {
	role?: string;
	stopReason?: string;
	provider?: string;
	model?: string;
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

interface TurnEntry {
	type: "message";
	message: Message;
}

/** Parse only a line that can hold a patch record; malformed lines stay skipped. */
function parseEntryPatchLine(line: string): EntryPatchRecord | undefined {
	if (!line.includes(ENTRY_PATCH_CUSTOM_TYPE)) return undefined;
	try {
		const value: unknown = JSON.parse(line);
		return isRecord(value) && isEntryPatchRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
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

/**
 * The `/skill:<name> [args]` a user started with, from a persisted skill-prompt record; never the expanded
 * SKILL.md body (#16502).
 */
function skillInvocation(entry: {
	type?: unknown;
	customType?: string;
	attribution?: string;
	details?: unknown;
}): string | undefined {
	return entry.type === "custom_message" ? titleTextFromSkillPrompt({ ...entry, role: "custom" }) : undefined;
}

/** {@link skillInvocation} of one transcript line. */
function skillInvocationLine(line: string): string | undefined {
	if (!line.includes('"skill-prompt"')) return undefined;
	try {
		return skillInvocation(JSON.parse(line));
	} catch {
		return undefined;
	}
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
	origin?: SessionOrigin;
	hasTitleSlot: boolean;
	parentSession?: string;
	forkTrigger?: SessionForkTrigger;
	branchOf?: string;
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
		origin: parseSessionOrigin(record.origin),
		title:
			titleOverride === null
				? undefined
				: (titleOverride ?? (typeof record.title === "string" ? record.title : undefined)),
		hasTitleSlot,
		parentSession: typeof record.parentSession === "string" ? record.parentSession : undefined,
		forkTrigger: parseSessionForkTrigger(record.forkTrigger),
		branchOf: typeof record.branchOf === "string" ? record.branchOf : undefined,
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

/**
 * A listing read's head (`content`, the first {@link SESSION_LIST_PREFIX_BYTES}) and tail window as a
 * listing parses them: the head's entries, with the head's own `entry_patch` records and then the tail's
 * applied, in file order (a tail that overlaps the head repeats some, which changes nothing). The header
 * is the one its load adopts ({@link listedHeader}), or the stored one ({@link storedListHeader}).
 */
function parseListedHead(
	content: string,
	suffix: string,
): { entries: Array<Record<string, unknown>>; tailRecords: EntryPatchRecord[] } {
	const entries = parseJsonlLenient<Record<string, unknown>>(content);
	const tailRecords = entryPatchRecordsIn(suffix);
	applyEntryPatches<object>(tailRecords.length > 0 ? [...entries, ...tailRecords] : entries);
	return { entries, tailRecords };
}

/**
 * The title a listing shows: the header's; without one, unless the header has a title slot (a cleared slot
 * suppresses the fallback), the short summary of the head's last compaction.
 */
function listedTitle(header: SessionListHeader, entries: Array<Record<string, unknown>>): string | undefined {
	if (header.title !== undefined || header.hasTitleSlot) return header.title;
	let shortSummary: string | undefined;
	for (let i = 1; i < entries.length; i++) {
		const entry = entries[i] as { type?: string; shortSummary?: string };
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
	lineScan?: boolean | "nonempty";
	/** Hears a file whose read failed with anything but ENOENT; the scan skips it (see {@link SessionListingOptions}). */
	onUnreadableFile?: (file: string, error: unknown) => void;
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
	{ withStatus, fresh = false, lineScan = true, onUnreadableFile }: SessionScanOptions,
	knownStat?: SessionStorageStat,
): Promise<SessionInfo | undefined> {
	let passes = 0;
	try {
		return await retryRacedRead(() => {
			passes++;
			return scanSessionFileOnce(file, storage, withStatus, passes === 1 ? knownStat : undefined, {
				lastPass: passes > RACED_READ_RETRIES,
				fresh,
				lineScan,
				onUnreadableFile,
			});
		});
	} catch (error) {
		// A lookup that opens what it finds never passes over a copy it cannot read as stored: a resume would open an
		// older copy instead, and the turns of this one would be missing from it.
		if (fresh && error instanceof SessionStoredBytesNotUtf8Error) throw error;
		return undefined;
	}
}

/**
 * Hear what a step of {@link scanSessionFileOnce} before its read threw (the store's load of the file, the setup of
 * the store's scan cache, the cache lookup that reads the file's stat): it left the file unread, not absent, unless
 * the file is gone or the read raced a rewrite.
 * The pass throws it on, as it did before the report.
 */
function reportUnreadBeforeRead(
	file: string,
	error: unknown,
	onUnreadableFile: SessionScanOptions["onUnreadableFile"],
): void {
	if (!isEnoent(error) && !(error instanceof SessionReadConflictError)) onUnreadableFile?.(file, error);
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
 * the adoption head ({@link readListSlices}). Without `lineScan` the pass
 * reads the windows alone.
 */
async function scanSessionFileOnce(
	file: string,
	storage: SessionStorage,
	withStatus: boolean,
	knownStat: SessionStorageStat | undefined,
	options: {
		lastPass: boolean;
		fresh: boolean;
		lineScan: boolean | "nonempty";
		onUnreadableFile: SessionScanOptions["onUnreadableFile"];
	},
): Promise<SessionInfo | undefined> {
	let stat: SessionStorageStat;
	// A key-indexed store answers the synchronous stat only for a path it loaded.
	if (!knownStat) {
		try {
			await storage.load?.({ paths: [file] });
		} catch (error) {
			reportUnreadBeforeRead(file, error, options.onUnreadableFile);
			throw error;
		}
	}
	try {
		stat = knownStat ?? storage.statSync(file);
	} catch (error) {
		// Missing/unstatable file: no stat identity to cache under. One that is not gone is unread, not absent.
		if (!isEnoent(error)) options.onUnreadableFile?.(file, error);
		return undefined;
	}
	// `withStatus` (the tail window) and `lineScan` (the line pass) change what a
	// scan reads and returns, so each variant is cached under its own key.
	const cacheKey = `${withStatus ? "s" : "h"}${options.lineScan === true ? "" : options.lineScan ? "n" : "w"}\0${file}`;
	let cache: SessionScanCache;
	try {
		cache = getSessionScanCache(storage);
		const cached = options.fresh ? undefined : validScanEntry(cache, cacheKey, stat);
		if (cached) {
			return cached.info ? { ...cached.info } : undefined;
		}
	} catch (error) {
		reportUnreadBeforeRead(file, error, options.onUnreadableFile);
		throw error;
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
		const { entries, tailRecords } = parseListedHead(content, suffix);
		const header = options.fresh
			? await storedListHeader(file, storage, content, title, size)
			: adoption && (await listedHeader(file, storage, adoption, size));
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

		for (let i = 1; i < entries.length; i++) {
			const entry = entries[i] as {
				type?: string;
				message?: Message;
				customType?: string;
				attribution?: string;
				details?: unknown;
			};

			const invocation = firstMessage ? undefined : skillInvocation(entry);
			if (invocation) {
				firstMessage = invocation;
				allMessages.push(invocation);
			}

			if (entry.type === "message" && entry.message) {
				parsedMessageCount++;
				if (entry.message.role === "assistant") assistantTurns++;

				if (entry.message.role === "user" || entry.message.role === "assistant") {
					const messageText = recordText(entry.message.content);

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
		const untilNonempty = options.lineScan === "nonempty";
		const settled =
			untilNonempty && (!needTurn || hasNameText(firstMessage) || hasNameText(listedTitle(header, entries)));
		let turnUnknown = needTurn && size > SESSION_LIST_PREFIX_BYTES && (!options.lineScan || settled);
		if ((needPrompt || needTurn) && size > SESSION_LIST_PREFIX_BYTES && options.lineScan && !settled) {
			/** What one pass over the transcript's lines found: its first prompt and whether it holds a reply. */
			const found: { prompt: string; promptEntry?: TurnEntry; turn: boolean } = { prompt: "", turn: false };
			const scannedRecords: EntryPatchRecord[] = [];
			const recover = (line: string): boolean => {
				const record = needPrompt ? parseEntryPatchLine(line) : undefined;
				if (record) {
					scannedRecords.push(record);
					return false;
				}
				const wantPrompt = needPrompt && !found.prompt && !found.promptEntry;
				// A skill-started session's first record holds the whole SKILL.md, past the prefix window.
				const invocation = wantPrompt ? skillInvocationLine(line) : undefined;
				if (invocation) {
					found.prompt = invocation;
				} else {
					const entry = parseTurnLine(line);
					if (entry?.message.role === "assistant" && needTurn) {
						found.turn = true;
					} else if (entry?.message.role === "user" && wantPrompt && recordText(entry.message.content)) {
						found.promptEntry = entry;
					}
				}
				if (
					untilNonempty &&
					(found.turn ||
						hasNameText(found.prompt) ||
						hasNameText(found.promptEntry && listedPrompt(recordText(found.promptEntry.message.content))))
				) {
					turnUnknown = !found.turn;
					return true;
				}
				return (!needPrompt || found.prompt !== "" || found.promptEntry !== undefined) && (!needTurn || found.turn);
			};
			const apply = (): void => {
				if (found.turn) assistantTurns = 1;
				if (found.promptEntry) {
					applyEntryPatches<object>([found.promptEntry, ...scannedRecords, ...tailRecords]);
					found.prompt = listedPrompt(recordText(found.promptEntry.message.content));
				}
				if (found.prompt) {
					firstMessage = found.prompt;
					allMessages.unshift(found.prompt);
				}
			};
			if (withStatus && size <= SESSION_LIST_SUFFIX_BYTES) {
				// The tail already holds the entire transcript, including the first
				// prompt. A second open/line scan cannot uncover any more records.
				if ((needPrompt && suffix.includes('"user"')) || (needTurn && suffix.includes('"assistant"'))) {
					for (let start = 0; start < suffix.length;) {
						const newline = suffix.indexOf("\n", start);
						if (recover(newline < 0 ? suffix.slice(start) : suffix.slice(start, newline)) || newline < 0) break;
						start = newline + 1;
					}
				}
				apply();
			} else if (storage.scanLines) {
				const scanLines = storage.scanLines.bind(storage);
				try {
					await scanLines(file, recover);
				} catch (error) {
					if (error instanceof SessionReadConflictError) {
						if (!options.lastPass) throw error;
						found.prompt = "";
						found.promptEntry = undefined;
						found.turn = false;
						scannedRecords.length = 0;
					}
					// Other read errors keep what the scan found before it failed.
				}
				apply();
			}
		}
		firstMessage ||= extractFirstDisplayMessageFromPrefix(content) ?? "";
		const messageCount = Math.max(parsedMessageCount, countMessageMarkers(content));
		const info: SessionInfo = {
			path: file,
			id: header.id,
			cwd: header.cwd ?? "",
			origin: header.origin,
			title: listedTitle(header, entries),
			parentSessionPath: header.parentSession,
			forkTrigger: header.forkTrigger,
			branchOf: header.branchOf,
			continuationOf: header.continuationOf,
			created: new Date(header.timestamp ?? ""),
			modified: mtime,
			messageCount,
			// Without the line pass a turn the windows miss is unknown, not absent.
			assistantTurns: turnUnknown ? undefined : assistantTurns,
			size,
			firstMessage: firstMessage || "(no messages)",
			allMessagesText: allMessages.length > 0 ? allMessages.join(" ") : firstMessage,
			...(withStatus ? deriveSessionTail(suffix, tailRecords) : { status: undefined }),
		};
		// The cache keeps its own shallow copy; hits also hand out copies, so
		// callers can never mutate the shared cached object.
		if (!options.fresh) cache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, info: { ...info } });
		return info;
	} catch (error) {
		if (!isEnoent(error) && !(error instanceof SessionReadConflictError)) options.onUnreadableFile?.(file, error);
		if (error instanceof SessionReadConflictError) throw error;
		if (options.fresh && error instanceof SessionStoredBytesNotUtf8Error) throw error;
		return undefined;
	}
}

/**
 * `visit` applied to each of `files`, results in `files` order. Large lists
 * are split across {@link getSessionListWorkerCount} interleaved workers.
 */
async function mapSessionFiles<F, T>(
	files: readonly F[],
	visit: (file: F) => Promise<T>,
	start = 0,
	end = files.length,
): Promise<T[]> {
	const workerCount = Math.min(end - start, getSessionListWorkerCount(files.length));
	const results: T[] = [];
	await Promise.all(
		Array.from({ length: workerCount }, async (_, worker) => {
			for (let i = start + worker; i < end; i += workerCount) results[i - start] = await visit(files[i]);
		}),
	);
	return results;
}

/** The rows `scan` returns for `files`, newest first, read by a bounded number of workers ({@link mapSessionFiles}). */
async function collectSessions<F>(
	files: readonly F[],
	scan: (file: F) => Promise<SessionInfo | undefined>,
): Promise<SessionInfo[]> {
	const sessions = await mapSessionFiles(files, scan);
	return sessions.filter(session => session !== undefined).sort(compareNewestFirst);
}

/**
 * The sessions `files` hold, newest first. `fresh` (a lookup that opens what it finds) reads each head as stored
 * now, judges stored headers and caches nothing ({@link scanSessionFileOnce}); a listing keeps the cache. Without
 * `lineScan` no line pass reads past the windows.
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
function statNewestFirstSync(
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
	scan: SessionScanOptions,
	from = 0,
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
			({ file, stat }) => scanSessionFile(file, storage, scan, stat),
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
 * for each file. A failed batch falls back to individual physical reads. A file
 * whose stored bytes are not UTF-8 rejects the read: the continuation lookup that
 * reads these heads never passes over a copy it cannot read.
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
			} catch (error) {
				if (error instanceof SessionStoredBytesNotUtf8Error) throw error;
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

/** How {@link listSessions} and {@link listAllSessions} answer for a store they cannot list. */
export interface SessionListingOptions {
	/**
	 * Throw what the listing failed with (a directory read, or a shared store's refresh or list). Without it the
	 * listing has no sessions, which a caller that looks one session up cannot tell from a session never stored.
	 */
	throwOnError?: boolean;
	/**
	 * Hears each project directory {@link listAllSessions} skipped because it could not read it (the listing goes on
	 * without it, so one unreadable directory hides no other): a caller that looks one session up and does not find
	 * it can tell a session never stored from one the listing could not see.
	 */
	onUnreadableDir?: (dir: string, error: unknown) => void;
	/**
	 * Hears each session file the listing skipped because reading it failed (not one gone): the same caller can tell
	 * a session never stored from one whose file it could not read.
	 */
	onUnreadableFile?: (file: string, error: unknown) => void;
}

async function scanSessionDir(
	sessionDir: string,
	storage: SessionStorage,
	withStatus: boolean,
	fresh = false,
	options: SessionListingOptions = {},
): Promise<SessionInfo[]> {
	try {
		const files = await listSessionDirFiles(sessionDir, storage);
		return await collectSessionsFromFiles(files, storage, {
			withStatus,
			fresh,
			onUnreadableFile: options.onUnreadableFile,
		});
	} catch (error) {
		if (options.throwOnError) throw error;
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
 * List the terminal's sessions in a resolved session directory (newest first),
 * reading each file's lifecycle {@link SessionStatus}; {@link isForeignSession}s are skipped.
 */
export async function listSessions(
	sessionDir: string,
	storage: SessionStorage,
	options: SessionListingOptions = {},
): Promise<SessionInfo[]> {
	return (await scanSessionDir(sessionDir, storage, true, false, options)).filter(
		session => !isForeignSession(session),
	);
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
async function projectSessionFiles(
	storage: SessionStorage,
	sessionsRoot: string,
	onUnreadableDir?: (dir: string, error: unknown) => void,
): Promise<string[]> {
	await storage.refresh?.();
	return storage instanceof FileSessionStorage
		? await dedupeRealPaths(await scanBucketFiles(sessionsRoot, "*.jsonl", onUnreadableDir))
		: storedBucketFiles(storage, sessionsRoot, "*.jsonl");
}

/** List the terminal's sessions across all project directories (newest first); see {@link isForeignSession}. */
export async function listAllSessions(
	storage: SessionStorage = defaultSessionStorage(),
	sessionsRoot: string = getSessionsDir(),
	options: SessionListingOptions = {},
): Promise<SessionInfo[]> {
	return (await scanAllSessions(storage, sessionsRoot, false, options)).filter(session => !isForeignSession(session));
}

/**
 * Every session across all project directories (newest first), {@link isForeignSession}s included; `fresh`
 * reads stored headers and caches nothing (see {@link scanSessionFileOnce}).
 */
async function scanAllSessions(
	storage: SessionStorage,
	sessionsRoot: string,
	fresh: boolean,
	options: SessionListingOptions = {},
): Promise<SessionInfo[]> {
	try {
		const files = await projectSessionFiles(storage, sessionsRoot, options.onUnreadableDir);
		return await collectSessionsFromFiles(files, storage, {
			withStatus: true,
			fresh,
			onUnreadableFile: options.onUnreadableFile,
		});
	} catch (error) {
		if (options.throwOnError) throw error;
		return [];
	}
}

/**
 * True when another client started `session` (header `origin`, e.g. Chrome's side panel). Its sessions are that
 * client's to resume: the terminal's picker, `--continue`, recent sessions and ACP listings skip them, while an
 * explicit `--resume <id|path>` still opens one.
 */
export function isForeignSession(session: SessionInfo): boolean {
	return session.origin !== undefined;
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
 * `sessionsRoot` ({@link listAllSessions}), {@link isForeignSession}s skipped as those listings skip them,
 * and with `withoutEmpty` the {@link isEmptySession}s too: the page and its cursor count only the sessions kept.
 * They come in the order such a listing gives with `pinnedIds`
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
		withoutEmpty?: boolean;
	},
): Promise<SessionPage> {
	let stated: StatedSessionFile[];
	try {
		const files =
			options.sessionDir !== undefined
				? await listSessionDirFiles(options.sessionDir, storage)
				: await projectSessionFiles(storage, options.sessionsRoot ?? getSessionsDir());
		stated = statNewestFirstSync(files, storage);
	} catch {
		return { sessions: [], files: 0, next: undefined };
	}
	const sessions: SessionInfo[] = [];
	let skip = options.cursor?.skip ?? 0;
	for await (const group of sessionGroups(
		stated,
		storage,
		{ withStatus: true },
		options.cursor?.file ?? 0,
		() => skip + options.limit - sessions.length,
	)) {
		const kept = group.sessions.filter(
			session => !isForeignSession(session) && !(options.withoutEmpty && isEmptySession(session)),
		);
		const ordered = sortPinnedFirst(kept, options.pinnedIds);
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
	origin: SessionOrigin | undefined;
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
		const { entries } = parseListedHead(content, "");
		const header = await listedHeader(file, storage, adoption, stat.size);
		if (!header) return undefined;
		return {
			path: file,
			id: header.id,
			cwd: header.cwd ?? "",
			title: listedTitle(header, entries),
			origin: header.origin,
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
 * A session another client started ({@link isForeignSession}) names no project, as the listings skip it.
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
		const stated = statNewestFirstSync(
			dirFiles,
			storage,
			(a, b) => b.stat.mtime.getTime() - a.stat.mtime.getTime() || b.file.localeCompare(a.file),
		).filter(({ stat }) => stat.size > 0);
		sessions += stated.length;
		for (const { file, stat } of stated) {
			const head = await readListedHead(file, stat, storage);
			if (!head?.cwd || head.origin !== undefined) continue;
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
 * consumer (GC, ACP load/resume, `resolveResumableSession`) keeps the
 * unfiltered scan; ACP `session/list` skips them too.
 */
export function isEmptySession(session: SessionInfo): boolean {
	if (session.status !== undefined && session.status !== "pending" && session.status !== "unknown") return false;
	if ((session.assistantTurns ?? 1) > 0) return false;
	if (sanitizeSessionName(session.title)) return false;
	if (sanitizeSessionName(session.firstMessage === "(no messages)" ? undefined : session.firstMessage)) return false;
	return true;
}

function hasNameText(text: string | undefined): boolean {
	return text !== "(no messages)" && !!sanitizeSessionName(text);
}

function listedPrompt(prompt: string): string {
	return prompt.length <= SESSION_LIST_PREFIX_BYTES
		? prompt
		: Buffer.from(prompt.slice(0, SESSION_LIST_PREFIX_BYTES), "utf16le").toString("utf16le");
}

function visibleInPicker(session: SessionInfo, pinnedIds: ReadonlySet<string>): boolean {
	return !isForeignSession(session) && (pinnedIds.has(session.id) || !isEmptySession(session));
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
 * session directories in other worktrees). `sessions` holds validated cached
 * rows plus the rows whose title history.db indexes, validated against their
 * current header: a titled file longer than 4 KiB reads only that prefix, and
 * its prompt and status wait for `complete`. When neither yields a row, scan
 * newest files only until there is something to show. `complete` settles
 * with every eligible session, newest first, unpinned empties dropped.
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
	return pickerListing(files, storage, pinnedIds);
}

/** Warm session mentions from indexed titles without recovering backups or opening transcripts. */
export async function listIndexedSessions(sessionDir: string): Promise<SessionInfo[]> {
	const titles = listSessionTitles();
	if (titles.size === 0) return [];
	const files = await Array.fromAsync(
		new Bun.Glob("*.jsonl").scan({ cwd: sessionDir, absolute: true, followSymlinks: true }),
	);
	const titled = files.filter(file => titles.has(sessionIdFromSessionPath(file) ?? ""));
	return indexedSessions(await statNewestFirst(titled), titles).sort(compareNewestFirst);
}

/** {@link listSessionsForPicker} across every project directory under `sessionsRoot`. */
export async function listAllSessionsForPicker(
	storage: SessionStorage,
	pinnedIds: ReadonlySet<string>,
	sessionsRoot?: string,
): Promise<PickerListing> {
	const onDisk = storage instanceof FileSessionStorage;
	const root = sessionsRoot ?? getSessionsDir();
	// A custom `--session-dir` acts as its own sessions root: its project buckets
	// sit beside loose top-level transcripts, and both belong to the listing. The
	// default store has no loose transcripts, so only the buckets are scanned.
	let files: string[];
	try {
		// A shared store (`session.storage: sql`) may hold sessions another
		// process wrote since this one loaded its view; its rows are not files.
		await storage.refresh?.();
		files = onDisk ? await scanBucketFiles(root, "*.jsonl") : storedBucketFiles(storage, root, "*.jsonl");
		if (sessionsRoot !== undefined) files = files.concat(storage.listFilesSync(root, "*.jsonl"));
	} catch {
		return settledListing([]);
	}
	// Stored rows have no real path to dedupe; keep filesystem alias checks
	// confined to the on-disk listing.
	return pickerListing(files, storage, pinnedIds, onDisk);
}

/**
 * The sessions root an all-projects listing for a launch with `sessionDir` scans: `undefined`, the
 * whole default store, without one (in memory, too) or for one inside that store; anything else is a
 * custom `--session-dir` acting as its own root.
 */
export function allProjectsRootFor(sessionDir: string | undefined): string | undefined {
	if (!sessionDir) return undefined;
	const dir = path.resolve(sessionDir);
	const store = path.resolve(getSessionsDir());
	return dir === store || path.dirname(dir) === store ? undefined : dir;
}

function settledListing(sessions: SessionInfo[]): PickerListing {
	return { sessions, complete: Promise.resolve(sessions) };
}

/**
 * Stat each file once. Collect all cache hits before reading any misses so
 * a directory larger than the cache cannot evict its own hits mid-sweep.
 * This also makes the real cached prompt and status searchable at open.
 * Misses that the title index names are candidates whose current headers are
 * validated before they show; the full scan syncs the index with the current
 * titles it read, so sessions titled before the index existed become
 * candidates for the next listing.
 */
async function pickerListing(
	files: readonly string[],
	storage: SessionStorage,
	pinnedIds: ReadonlySet<string>,
	dedupeAliases = false,
): Promise<PickerListing> {
	const useIndex = storage instanceof FileSessionStorage;
	const titles = useIndex ? listSessionTitles() : new Map<string, string>();
	const cache = getSessionScanCache(storage);
	const visible: SessionInfo[] = [];
	const missing: StatedSessionFile[] = [];
	for (const entry of await statNewestFirst(files, storage, dedupeAliases)) {
		const cached = validScanEntry(cache, `s\0${entry.file}`, entry.stat);
		if (!cached) missing.push(entry);
		else if (cached.info && visibleInPicker(cached.info, pinnedIds)) visible.push({ ...cached.info });
	}

	const finish = (): SessionInfo[] => {
		visible.sort(compareNewestFirst);
		if (useIndex) indexScannedTitles(visible, titles);
		return visible;
	};
	const scan = async (start: number, end: number): Promise<void> => {
		const rows = await mapSessionFiles(
			missing,
			({ file, stat }) => scanSessionFile(file, storage, { withStatus: true }, stat),
			start,
			end,
		);
		for (const row of rows) {
			if (row && visibleInPicker(row, pinnedIds)) visible.push(row);
		}
	};
	let indexed = (await validatedIndexedSessions(missing, titles, storage)).filter(row =>
		visibleInPicker(row, pinnedIds),
	);
	if (dedupeAliases) {
		fillIndexedSessionCwds(indexed.filter(row => !row.cwd));
		// All projects needs a real grouping key. For files the index hasn't reached,
		// publish their rows as soon as their headers have been read instead of guessing
		// where the hyphens in e.g. `--work-design-system--` used to be slashes.
		indexed = indexed.filter(row => row.cwd);
	}
	let start = 0;
	while (!visible.length && !indexed.length && start < missing.length) {
		// The standalone picker treats empty initial rows as an empty scope.
		// Read enough recent files to populate the viewport, not the whole directory.
		const end = Math.min(start + SESSION_LIST_MAX_WORKERS, missing.length);
		await scan(start, end);
		start = end;
	}
	if (start === missing.length) return settledListing(finish());
	for (const row of visible) indexed.push(row);
	return { sessions: indexed.sort(compareNewestFirst), complete: scan(start, missing.length).then(finish) };
}

/**
 * Preliminary rows for the `files` whose session id has an indexed title,
 * from the file name, `stat`, and the title alone, with no file read. What
 * only a content read yields stays neutral: no `cwd`, first message, or
 * status. A titled session is never {@link isEmptySession} and each id gets
 * one row.
 */
function indexedSessions(files: readonly StatedSessionFile[], titles: ReadonlyMap<string, string>): SessionInfo[] {
	const sessions: SessionInfo[] = [];
	if (!titles.size) return sessions;
	const seen = new Set<string>();
	for (const { file, stat } of files) {
		const id = sessionIdFromSessionPath(file);
		if (!id || seen.has(id)) continue;
		const title = sanitizeSessionName(titles.get(id));
		if (!title) continue;
		seen.add(id);
		sessions.push({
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
		});
	}
	return sessions;
}

/**
 * Preliminary picker rows for files selected by the title index. The index selects candidates, never supplies
 * identity or title: validate their adopted headers with bounded concurrency, leaving body metadata to completion.
 * Keep one validated row per adopted session id.
 */
async function validatedIndexedSessions(
	files: readonly StatedSessionFile[],
	titles: ReadonlyMap<string, string>,
	storage: SessionStorage,
): Promise<SessionInfo[]> {
	if (titles.size === 0) return [];
	const candidates = files.filter(({ file }) => {
		const id = sessionIdFromSessionPath(file);
		return id !== undefined && sanitizeSessionName(titles.get(id)) !== undefined;
	});
	const sessions = await collectSessions(candidates, entry => scanIndexedSessionFile(entry, storage));
	const seen = new Set<string>();
	return sessions.filter(session => {
		if (seen.has(session.id)) return false;
		seen.add(session.id);
		return true;
	});
}

/** Read an indexed candidate's adopted header, retaining the full scan when its prefix already holds the file. */
async function scanIndexedSessionFile(
	{ file, stat }: StatedSessionFile,
	storage: SessionStorage,
): Promise<SessionInfo | undefined> {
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
		origin: header.origin,
		parentSessionPath: header.parentSession,
		forkTrigger: header.forkTrigger,
		branchOf: header.branchOf,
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
		// Indexed titles become picker rows without a header read.
		if (isForeignSession(session)) continue;
		const title = sanitizeSessionName(session.title);
		if (title && indexed.get(session.id) !== title) changed.set(session.id, title);
	}
	recordSessionTitles(changed);
}

/**
 * Most recent terminal session with resumable content, skipping 0-turn
 * empties and {@link isForeignSession}s: the file RPC `open_session` and
 * `SessionManager.continueRecent` open. The directory is loaded once and its
 * sessions are read newest first, one modification time at a time
 * ({@link sessionGroups}), until the first that qualifies, so the answer is
 * the one a full listing gives. It decides which file opens, so it reads each
 * candidate's stored bytes and judges its header by the stored-header rule,
 * never by what the listing's cache holds for a stat another store's rewrite
 * can leave unchanged (see {@link SESSION_SCAN_CACHE_BYTES}). Exported for
 * testing.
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
	id: string;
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
	return {
		path: picked.path,
		id: picked.id,
		continuation: await recentSessionContinuation(picked, storage, scanned),
	};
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
		for await (const { sessions } of sessionGroups(statNewestFirstSync(files, storage), storage, {
			withStatus: true,
			fresh: true,
			lineScan: "nonempty",
		})) {
			for (const session of sessions) scanned?.set(path.resolve(session.path), session);
			const found = sessions.find(session => !isForeignSession(session) && !isEmptySession(session));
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
	return sessions.find(session => !isForeignSession(session))?.path ?? null;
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
	 * conversation (`other`). {@link findRecentSessionContinuation} sets it, and
	 * {@link newestSessionCopy} sets `other` for a newer copy stored elsewhere.
	 */
	relation?: "earlier" | "other";
	/**
	 * Set when {@link newestSessionCopy} took `session`, a copy stored elsewhere, for its newer turn: the copy a resume
	 * opened before copies elsewhere counted. `from` can be a file named for the id that now holds another session.
	 */
	insteadOf?: SessionInfo;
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
 * compaction), and other than a `message` entry whose `message` is no object
 * (a malformed record no session replays): an entry that marks when the
 * conversation last moved.
 */
export function movesConversation(entry: { type?: unknown; customType?: unknown; message?: unknown }): boolean {
	if (typeof entry.type !== "string" || !Object.hasOwn(CONVERSATION_ENTRY_TYPES, entry.type)) return false;
	const message = typeof entry.message === "object" && entry.message !== null ? entry.message : undefined;
	if (entry.type === "message" && message === undefined) return false;
	const customType =
		entry.type === "custom_message"
			? entry.customType
			: message && "customType" in message
				? message.customType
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
		} catch (error) {
			// A copy whose stored bytes are not UTF-8 is refused, not ranked oldest: the resume would open another.
			if (error instanceof SessionStoredBytesNotUtf8Error) throw error;
			return { time: Number.NEGATIVE_INFINITY, id: undefined };
		}
		const lines = suffix.split("\n");
		let reachedHeader = false;
		for (let i = lines.length - 1; i >= 0 && !reachedHeader; i--) {
			const line = lines[i];
			// Same cheap rejection as deriveSessionTail: blank lines and the leading partial fragment.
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
	} catch (error) {
		// A copy whose stored bytes are not UTF-8 is refused, not passed over: the resume would open another.
		if (error instanceof SessionStoredBytesNotUtf8Error) throw error;
		return false;
	}
	return found;
}

/** Longest string field {@link EntryLineScanner} keeps; a longer one counts as missing. */
const SCANNED_FIELD_MAX = 256;
/** Longest number or literal token {@link EntryLineScanner} reads; a longer one makes its line invalid. */
const SCANNED_TOKEN_MAX = 1024;
const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
/** The code unit each JSON escape after `\` stands for, by the escape's code unit (`\u` aside). */
const JSON_ESCAPES: Record<number, number> = { 34: 34, 92: 92, 47: 47, 98: 8, 102: 12, 110: 10, 114: 13, 116: 9 };

/** What {@link EntryLineScanner} keeps of one transcript line. */
interface ScannedLine {
	/** The line is one JSON value and nothing more, as `JSON.parse` reads it (whitespace around it allowed). */
	valid: boolean;
	type?: string;
	id?: string;
	timestamp?: string;
	customType?: string;
	/** What the top-level `message` field holds. */
	message?: "object" | "other";
	/** The `customType` string of that object. */
	messageCustomType?: string;
}

/** The top-level string fields {@link EntryLineScanner} keeps, by key. */
type ScannedField = "type" | "id" | "timestamp" | "customType";
const SCANNED_FIELDS: Record<string, ScannedField> = {
	type: "type",
	id: "id",
	timestamp: "timestamp",
	customType: "customType",
};

/** What {@link EntryLineScanner} may read next. */
const EXPECT_VALUE = 0;
const EXPECT_KEY_OR_CLOSE = 1;
const EXPECT_KEY = 2;
const EXPECT_COLON = 3;
const EXPECT_COMMA_OR_CLOSE = 4;
const EXPECT_VALUE_OR_CLOSE = 5;
const EXPECT_NOTHING = 6;
/** Container kinds on {@link EntryLineScanner}'s stack. */
const OBJECT = 0;
const ARRAY = 1;

/** A code unit that can continue a JSON number or literal. */
function isTokenChar(c: number): boolean {
	return (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 43 || c === 45 || c === 46;
}

/** The value of a hexadecimal digit, else -1. */
function hexDigit(c: number): number {
	if (c >= 48 && c <= 57) return c - 48;
	if (c >= 97 && c <= 102) return c - 87;
	if (c >= 65 && c <= 70) return c - 55;
	return -1;
}

/**
 * Reads transcript text a line at a time without keeping any line. It checks that each line is one JSON value as
 * `JSON.parse` takes it, and keeps only the short fields that rank a copy of a session ({@link ScannedLine}). Text
 * comes in pieces of any size, split anywhere; memory stays at those fields and the nesting depth, however long a
 * line runs.
 */
class EntryLineScanner {
	readonly #onLine: (line: ScannedLine) => void;
	readonly #stack: number[] = [];
	#line: ScannedLine = { valid: false };
	#broken = false;
	#hasText = false;
	#expect = EXPECT_VALUE;
	#inString = false;
	#escape = false;
	#hexLeft = 0;
	#hexValue = 0;
	/** The string being read, when it is kept: a key where kept fields live, or a kept field's value. */
	#text: string | undefined;
	#stringIsKey = false;
	/** Where the string value being read goes. */
	#target: ScannedField | "messageCustomType" | undefined;
	#token = "";
	/** The last key read in the top-level object, and in its `message` object. */
	#topKey: string | undefined;
	#messageKey: string | undefined;
	#inMessage = false;
	#skipBom: boolean;

	/** `atFileStart`: the text starts the file, so a leading byte order mark is no part of the first line. */
	constructor(onLine: (line: ScannedLine) => void, atFileStart = false) {
		this.#onLine = onLine;
		this.#skipBom = atFileStart;
	}

	/** Reads `text` from index `from` on. */
	push(text: string, from = 0): void {
		for (let i = from; i < text.length; i++) this.#read(text.charCodeAt(i));
	}

	/** Ends the text: a last line with no newline after it is read too. */
	end(): void {
		if (this.#hasText) this.#endLine();
	}

	#read(c: number): void {
		if (this.#skipBom) {
			this.#skipBom = false;
			if (c === 0xfeff) return;
		}
		if (c === 10) {
			this.#endLine();
			return;
		}
		this.#hasText = true;
		if (this.#broken) return;
		if (this.#inString) {
			this.#readString(c);
			return;
		}
		if (this.#token) {
			if (isTokenChar(c)) {
				if (this.#token.length >= SCANNED_TOKEN_MAX) this.#broken = true;
				else this.#token += String.fromCharCode(c);
				return;
			}
			this.#endToken();
			if (this.#broken) return;
		}
		switch (c) {
			case 32:
			case 9:
			case 13:
				return;
			case 123:
				this.#open(OBJECT);
				return;
			case 91:
				this.#open(ARRAY);
				return;
			case 125:
				this.#close(OBJECT);
				return;
			case 93:
				this.#close(ARRAY);
				return;
			case 34:
				this.#openString();
				return;
			case 58:
				if (this.#expect === EXPECT_COLON) this.#expect = EXPECT_VALUE;
				else this.#broken = true;
				return;
			case 44:
				if (this.#expect !== EXPECT_COMMA_OR_CLOSE) this.#broken = true;
				else this.#expect = this.#stack.at(-1) === OBJECT ? EXPECT_KEY : EXPECT_VALUE;
				return;
		}
		// A number, `true`, `false` or `null`.
		const startsToken = c === 45 || (c >= 48 && c <= 57) || c === 116 || c === 102 || c === 110;
		if (!startsToken || !this.#startValue("scalar")) {
			this.#broken = true;
			return;
		}
		this.#token = String.fromCharCode(c);
	}

	/** A value starts here: false when none may. Notes what the value means for the fields kept. */
	#startValue(kind: "object" | "array" | "string" | "scalar"): boolean {
		if (this.#expect !== EXPECT_VALUE && this.#expect !== EXPECT_VALUE_OR_CLOSE) return false;
		this.#target = undefined;
		const depth = this.#stack.length;
		// The last occurrence of a key wins, as with `JSON.parse`.
		if (depth === 1 && this.#topKey !== undefined) {
			if (this.#topKey === "message") {
				this.#line.message = kind === "object" ? "object" : "other";
				this.#line.messageCustomType = undefined;
			} else if (Object.hasOwn(SCANNED_FIELDS, this.#topKey)) {
				const field = SCANNED_FIELDS[this.#topKey];
				this.#line[field] = undefined;
				if (kind === "string") this.#target = field;
			}
		} else if (depth === 2 && this.#inMessage && this.#messageKey === "customType") {
			this.#line.messageCustomType = undefined;
			if (kind === "string") this.#target = "messageCustomType";
		}
		return true;
	}

	#open(kind: number): void {
		if (!this.#startValue(kind === OBJECT ? "object" : "array")) {
			this.#broken = true;
			return;
		}
		// The top-level object's `message` object: its own keys are read too.
		if (kind === OBJECT && this.#stack.length === 1 && this.#topKey === "message") {
			this.#inMessage = true;
			this.#messageKey = undefined;
		}
		this.#stack.push(kind);
		this.#expect = kind === OBJECT ? EXPECT_KEY_OR_CLOSE : EXPECT_VALUE_OR_CLOSE;
	}

	#close(kind: number): void {
		const empty = kind === OBJECT ? EXPECT_KEY_OR_CLOSE : EXPECT_VALUE_OR_CLOSE;
		if ((this.#expect !== empty && this.#expect !== EXPECT_COMMA_OR_CLOSE) || this.#stack.at(-1) !== kind) {
			this.#broken = true;
			return;
		}
		this.#stack.pop();
		if (this.#stack.length === 1) this.#inMessage = false;
		this.#endValue();
	}

	#endValue(): void {
		this.#expect = this.#stack.length === 0 ? EXPECT_NOTHING : EXPECT_COMMA_OR_CLOSE;
	}

	#openString(): void {
		const key = this.#expect === EXPECT_KEY_OR_CLOSE || this.#expect === EXPECT_KEY;
		if (!key && !this.#startValue("string")) {
			this.#broken = true;
			return;
		}
		this.#inString = true;
		this.#stringIsKey = key;
		const depth = this.#stack.length;
		const kept = key ? depth === 1 || (depth === 2 && this.#inMessage) : this.#target !== undefined;
		this.#text = kept ? "" : undefined;
	}

	#readString(c: number): void {
		if (this.#hexLeft > 0) {
			const digit = hexDigit(c);
			if (digit < 0) {
				this.#broken = true;
				return;
			}
			this.#hexValue = this.#hexValue * 16 + digit;
			if (--this.#hexLeft === 0) this.#keep(this.#hexValue);
			return;
		}
		if (this.#escape) {
			this.#escape = false;
			if (c === 117) {
				this.#hexLeft = 4;
				this.#hexValue = 0;
			} else if (Object.hasOwn(JSON_ESCAPES, c)) {
				this.#keep(JSON_ESCAPES[c]);
			} else {
				this.#broken = true;
			}
			return;
		}
		if (c === 92) this.#escape = true;
		else if (c === 34) this.#closeString();
		else if (c < 0x20) this.#broken = true;
		else this.#keep(c);
	}

	#keep(c: number): void {
		// One code unit past the limit marks the string as too long; nothing more is kept.
		if (this.#text !== undefined && this.#text.length <= SCANNED_FIELD_MAX) this.#text += String.fromCharCode(c);
	}

	#closeString(): void {
		this.#inString = false;
		const text = this.#text !== undefined && this.#text.length <= SCANNED_FIELD_MAX ? this.#text : undefined;
		this.#text = undefined;
		if (this.#stringIsKey) {
			if (this.#stack.length === 1) this.#topKey = text;
			else if (this.#stack.length === 2 && this.#inMessage) this.#messageKey = text;
			this.#expect = EXPECT_COLON;
			return;
		}
		if (this.#target !== undefined && text !== undefined) this.#line[this.#target] = text;
		this.#target = undefined;
		this.#endValue();
	}

	#endToken(): void {
		const token = this.#token;
		this.#token = "";
		if (token !== "true" && token !== "false" && token !== "null" && !JSON_NUMBER_RE.test(token)) {
			this.#broken = true;
			return;
		}
		this.#endValue();
	}

	#endLine(): void {
		if (this.#inString) this.#broken = true;
		else if (this.#token && !this.#broken) this.#endToken();
		const line = this.#line;
		line.valid = !this.#broken && this.#expect === EXPECT_NOTHING;
		this.#line = { valid: false };
		this.#broken = false;
		this.#hasText = false;
		this.#expect = EXPECT_VALUE;
		this.#stack.length = 0;
		this.#inString = false;
		this.#escape = false;
		this.#hexLeft = 0;
		this.#text = undefined;
		this.#target = undefined;
		this.#token = "";
		this.#topKey = undefined;
		this.#messageKey = undefined;
		this.#inMessage = false;
		this.#onLine(line);
	}
}

/** {@link EntryLineScanner}'s reading of `text`, one line with no newline. */
function scanLine(text: string): ScannedLine {
	let scanned: ScannedLine = { valid: false };
	const scanner = new EntryLineScanner(line => {
		scanned = line;
	});
	scanner.push(text);
	scanner.end();
	return scanned;
}

/** True when `line` is the header of session `wanted` (lower case). */
function isHeaderOf(line: ScannedLine, wanted: string): boolean {
	return line.valid && line.type === "session" && line.id?.toLowerCase() === wanted;
}

/** True when `line` is a title slot, which stands before the header in a file omp began with one. */
function isTitleSlot(line: ScannedLine): boolean {
	return line.valid && line.type === "title";
}

/** When the entry on `line` moved the conversation ({@link movesConversation}), in epoch milliseconds; else `undefined`. */
function turnTime(line: ScannedLine): number | undefined {
	if (!line.valid) return undefined;
	const message = line.message === "object" ? { customType: line.messageCustomType } : line.message;
	if (!movesConversation({ type: line.type, customType: line.customType, message })) return undefined;
	const time = line.timestamp === undefined ? Number.NaN : Date.parse(line.timestamp);
	return Number.isFinite(time) ? time : undefined;
}

/** First head window {@link copyLastTurn} reads for a copy's header line; it grows with its tail window. */
const COPY_HEAD_BYTES = 4096;

/** Largest tail window {@link copyLastTurn} reads in one piece; past it, it reads the copy as a stream. */
const COPY_WINDOW_MAX_BYTES = 1 << 20;

/** The whole text of `file` as one chunk, for a storage with no chunked read (it holds every file in memory). */
async function* wholeTextChunk(storage: SessionStorage, file: string): AsyncGenerator<Uint8Array> {
	yield Buffer.from(await storage.readText(file), "utf-8");
}

/**
 * When the conversation in a stored copy last moved, in epoch milliseconds: `-Infinity` for a copy that holds no
 * conversation entry, and `"unread"` for one whose read failed.
 */
type CopyTurn = number | "unread";

/**
 * {@link copyLastTurn} by one pass over the stream `chunks()` gives, from the copy's first byte: its header, then
 * each line in turn, none of them kept. A full rewrite between two chunks of a stored copy fails the pass; it runs
 * again, up to {@link RACED_READ_RETRIES} times.
 */
async function streamLastTurn(wanted: string, chunks: () => AsyncIterable<Uint8Array>): Promise<CopyTurn | undefined> {
	for (let pass = 0; ; pass++) {
		let header: boolean | undefined;
		let first = true;
		let lastTurn = Number.NEGATIVE_INFINITY;
		const scanner = new EntryLineScanner(line => {
			if (header) lastTurn = turnTime(line) ?? lastTurn;
			else if (header === undefined && !(first && isTitleSlot(line))) header = isHeaderOf(line, wanted);
			first = false;
		}, true);
		const decoder = new TextDecoder();
		try {
			for await (const chunk of chunks()) {
				scanner.push(decoder.decode(chunk, { stream: true }));
				if (header === false) return undefined;
			}
			scanner.push(decoder.decode());
			scanner.end();
		} catch (error) {
			if (error instanceof SessionReadConflictError && pass < RACED_READ_RETRIES) continue;
			return isEnoent(error) ? undefined : "unread";
		}
		return header === true ? lastTurn : undefined;
	}
}

/**
 * When the conversation in the stored copy at `file` last moved: the newest entry that {@link movesConversation}
 * (the copy's creation time does not count). `undefined` when `file` is no copy of session `id`: its header does not
 * name `id`, or it is gone.
 *
 * The header and the entries always come from one read, so a file replaced meanwhile cannot mix two sessions. The
 * copy's head and tail are read in windows of at most {@link COPY_WINDOW_MAX_BYTES}; when they hold no answer, one
 * pass streams the copy from its start. A `gc --archive` copy, one gzip member on disk, is always streamed through
 * gunzip. No read keeps a whole record or a whole file: each line is checked and weighed by
 * {@link EntryLineScanner}.
 */
async function copyLastTurn(file: string, id: string, storage: SessionStorage): Promise<CopyTurn | undefined> {
	const wanted = id.toLowerCase();
	if (isArchivedSessionPath(file)) {
		return await streamLastTurn(wanted, () => Bun.file(file).stream().pipeThrough(new DecompressionStream("gzip")));
	}
	for (let scale = 1; ACTIVITY_TAIL_BYTES * scale <= COPY_WINDOW_MAX_BYTES; scale *= 4) {
		const head = COPY_HEAD_BYTES * scale;
		const tail = ACTIVITY_TAIL_BYTES * scale;
		let prefix: string;
		let suffix: string;
		try {
			[prefix, suffix] = await storage.readTextSlices(file, head, tail);
		} catch (error) {
			return isEnoent(error) ? undefined : "unread";
		}
		const lines = prefix.split("\n", 3);
		const at = isTitleSlot(scanLine(lines[0])) ? 1 : 0;
		// The header line runs past the head window: read larger windows.
		if (lines.length < at + 2 && Buffer.byteLength(prefix) >= head) continue;
		if (!isHeaderOf(scanLine(lines[at] ?? ""), wanted)) return undefined;
		// A tail shorter than its window is the whole file. Otherwise its first line is cut off, and is not read;
		// a tail that is all one cut line needs a larger window.
		const whole = Buffer.byteLength(suffix) < tail;
		const from = whole ? 0 : suffix.indexOf("\n") + 1;
		if (from === 0 && !whole) continue;
		let lastTurn = Number.NEGATIVE_INFINITY;
		const scanner = new EntryLineScanner(line => {
			lastTurn = turnTime(line) ?? lastTurn;
		}, whole);
		scanner.push(suffix, from);
		scanner.end();
		if (whole || Number.isFinite(lastTurn)) return lastTurn;
	}
	return await streamLastTurn(wanted, () => storage.readChunks?.(file, 0) ?? wholeTextChunk(storage, file));
}

/**
 * The stored copies of session `id`: the id table's rows at any path (SQL storage), from `tableRead` when
 * the lookup read them just before; on a storage with no id table, the files of `dir` that may hold it
 * ({@link sameDirectoryCopies}); and on file storage its `gc --archive` copies. Only file storage keeps archives
 * (`gc --archive` refuses any other) and only it restores one when it is opened, so no other storage counts them.
 */
async function storedCopies(
	id: string,
	dir: string,
	storage: SessionStorage,
	tableRead?: Pick<NonNullable<NewestSessionCopyOptions["tableRead"]>, "files">,
): Promise<string[]> {
	const rows = tableRead ? tableRead.files : (await storage.findPathsById?.(id))?.map(row => row.path);
	const copies = rows ? [...rows] : sameDirectoryCopies(id, dir, storage);
	if (!(storage instanceof FileSessionStorage)) return copies;
	// No archive tree, or one omp cannot read, holds no copy a resume could open.
	const archives = await findArchivedSessionFiles(id, undefined, true).catch((): string[] => []);
	return [...copies, ...archives];
}

/**
 * On a storage with no id table, the files of `dir` that may hold session `id`: those named for the id, and those
 * whose names hold no id (a session resumed by path keeps writing `current.jsonl`). Each one's header is read when
 * it is weighed, and a file that holds another session is passed over then.
 */
function sameDirectoryCopies(id: string, dir: string, storage: SessionStorage): string[] {
	const key = sessionIdTableKey(id);
	try {
		return storage.listFilesSync(dir, "*.jsonl").filter(file => {
			const named = parseSessionFileName(file);
			return named === undefined || sessionIdTableKey(named.id) === key;
		});
	} catch {
		// Unlistable: no copy to weigh.
		return [];
	}
}

/** Options for {@link newestSessionCopy}. */
export interface NewestSessionCopyOptions {
	/**
	 * Also weigh the copies that continue a copy (`continuationOf`, see {@link findSessionContinuation}), and their
	 * stored copies: a resume by a key, a picker, and `--continue` follow continuations.
	 */
	continuations?: boolean;
	/** `found` was matched by the session id in its file name (see {@link FindSessionContinuationOptions}). */
	matchedByFileName?: boolean;
	/**
	 * With `continuations`: the copy `found`'s own directory resumes, as the caller already found it (`null` for
	 * `found` itself), in place of {@link findSessionContinuation}'s answer.
	 */
	continuation?: SessionContinuation | null;
	/**
	 * The id table's answer for session id `id`, which the lookup that found `found` read just before: the copies of
	 * that id are taken from `files` (`undefined` where the store keeps no id table), and the table is not read again.
	 */
	tableRead?: { id: string; files: readonly string[] | undefined };
}

/** The copy of a session's conversation to open (see {@link newestSessionCopy}). */
export interface NewestSessionCopy {
	/** The copy to open. */
	session: SessionInfo;
	/**
	 * Set when `session` is not `found`: the continuation `found`'s own directory resumes, or, with `relation`
	 * `"other"`, a newer copy stored elsewhere. The caller reports it as it reports {@link findSessionContinuation}'s
	 * answer.
	 */
	continuation?: SessionContinuation;
}

/** A copy {@link newestSessionCopy} weighs. */
interface CopyCandidate {
	path: string;
	/** The session the copy holds. */
	id: string;
}

/** The time of a copy's last conversation entry, as {@link newestSessionCopy} logs it. */
function lastEntryLabel(lastTurn: CopyTurn): string {
	if (lastTurn === "unread") return lastTurn;
	return Number.isFinite(lastTurn) ? new Date(lastTurn).toISOString() : "none";
}

/**
 * The copy of `found`'s conversation a resume opens: the copy whose last conversation entry is the newest
 * ({@link copyLastTurn}). A shared store (`session.storage: sql`) can hold one copy of a session per machine or
 * project directory, and `gc --archive` keeps compressed copies on disk. Opening an older copy would go on from an
 * earlier point and leave the newer turns out.
 *
 * The copies weighed are `found`, the store's id table rows for its session at any path, the session's archives, and
 * with `options.continuations` the copy that continues each of those (as {@link findSessionContinuation} finds it)
 * with that session's own rows and archives. An archive paired with a live copy weighed already is no copy of its
 * own: opening that live copy restores it. A file found by the id in its name that now holds another session stands
 * for the session its name records: that session's copies elsewhere, and the copies that continue it, count; the file
 * itself does not.
 *
 * A tie, and every case with no copy elsewhere, keeps the answer a resume gave before copies elsewhere counted:
 * `found`'s continuation (`options.continuation` when given), else `found`. A copy that cannot be read, or whose
 * header names another session, is passed over; when `found` itself cannot be read now, the answer stays `found`'s,
 * and opening it reports what is wrong.
 *
 * Where a session has more than one stored copy, a tie included, one log line names every copy weighed, in the order
 * a tie goes by, with the time of its last conversation entry, and the copy to open. A file whose header names
 * another session, or that is gone, is no copy; a copy that continues a session is a session of its own.
 */
export async function newestSessionCopy(
	found: SessionInfo,
	storage: SessionStorage = defaultSessionStorage(),
	options: NewestSessionCopyOptions = {},
): Promise<NewestSessionCopy> {
	const matchedByFileName = options.matchedByFileName === true;
	const named = parseSessionFileName(found.path);
	const replaced = matchedByFileName && named !== undefined && named.id.toLowerCase() !== found.id.toLowerCase();
	const ownContinuation = !options.continuations
		? undefined
		: options.continuation !== undefined
			? (options.continuation ?? undefined)
			: await findSessionContinuation(found.path, storage, { matchedByFileName });
	const before: NewestSessionCopy = ownContinuation
		? { session: ownContinuation.session, continuation: ownContinuation }
		: { session: found };
	const candidates: CopyCandidate[] = [];
	const seen = new Set<string>();
	const add = (file: string, id: string): void => {
		const key = path.resolve(file);
		if (seen.has(key)) return;
		const live = liveSessionPathForArchive(key);
		if (live !== undefined && seen.has(path.resolve(live))) return;
		seen.add(key);
		candidates.push({ path: file, id });
	};
	const addWithCopies = async (session: SessionInfo): Promise<void> => {
		add(session.path, session.id);
		for (const copy of await storedCopies(session.id, path.dirname(session.path), storage)) add(copy, session.id);
	};
	// The answer from before comes first, so it wins a tie: the continuation over `found`, as
	// findSessionContinuation decides, and both over any copy elsewhere.
	if (ownContinuation) add(ownContinuation.session.path, ownContinuation.session.id);
	if (!replaced) add(found.path, found.id);
	const known = candidates.length;
	if (ownContinuation) await addWithCopies(ownContinuation.session);
	const firstCopy = candidates.length;
	const sessionId = replaced ? named.id : found.id;
	const tableRead =
		options.tableRead !== undefined && sessionIdTableKey(options.tableRead.id) === sessionIdTableKey(sessionId)
			? options.tableRead
			: undefined;
	for (const copy of await storedCopies(sessionId, path.dirname(found.path), storage, tableRead)) add(copy, sessionId);
	const lastTurns = new Map<string, Promise<CopyTurn | undefined>>();
	const lastTurnOf = (candidate: CopyCandidate): Promise<CopyTurn | undefined> => {
		const key = path.resolve(candidate.path);
		let lastTurn = lastTurns.get(key);
		if (!lastTurn) {
			lastTurn = copyLastTurn(candidate.path, candidate.id, storage);
			lastTurns.set(key, lastTurn);
		}
		return lastTurn;
	};
	if (options.continuations) {
		for (const copy of candidates.slice(firstCopy)) {
			// An archive's directory holds no continuation.
			if (isArchivedSessionPath(copy.path)) continue;
			// A file that holds another session (a row an older build left, a file whose name holds no id) is no copy,
			// and the files that continue it continue that other session.
			if (typeof (await lastTurnOf(copy)) !== "number") continue;
			const continuation = await findSessionContinuation(copy.path, storage);
			if (continuation) await addWithCopies(continuation.session);
		}
	}
	if (candidates.length === known) return before;
	const copies: Array<CopyCandidate & { lastTurn: CopyTurn }> = [];
	let foundPassedOver = false;
	let best: CopyCandidate | undefined;
	let bestTurn = Number.NEGATIVE_INFINITY;
	for (const candidate of candidates) {
		const lastTurn = await lastTurnOf(candidate);
		if (lastTurn !== undefined) copies.push({ ...candidate, lastTurn });
		if (typeof lastTurn !== "number") {
			if (!replaced && candidate.path === found.path) foundPassedOver = true;
			continue;
		}
		if (best === undefined || lastTurn > bestTurn) {
			best = candidate;
			bestTurn = lastTurn;
		}
	}
	const session =
		foundPassedOver || best === undefined || candidates.indexOf(best) < known
			? undefined
			: await scanSessionFile(best.path, storage, { withStatus: true, fresh: true });
	const sessionIds = new Set(copies.map(copy => sessionIdTableKey(copy.id)));
	if (copies.length > sessionIds.size) {
		logger.info("Found more than one stored copy of a session", {
			opened: (session ?? before.session).path,
			copies: copies.map(copy => ({ path: copy.path, lastEntry: lastEntryLabel(copy.lastTurn) })),
		});
	}
	if (!session) return before;
	return {
		session,
		continuation: { session, from: found.path, copies: 2, relation: "other", insteadOf: before.session },
	};
}

/** {@link newestSessionCopy} of the session stored at `file`; `undefined` when `file` does not read as a session now. */
export async function newestCopyOfFile(
	file: string,
	storage: SessionStorage = defaultSessionStorage(),
	options: NewestSessionCopyOptions = {},
): Promise<NewestSessionCopy | undefined> {
	const found = await scanSessionFile(file, storage, { withStatus: true, fresh: true });
	return found ? await newestSessionCopy(found, storage, options) : undefined;
}

/**
 * `continuation`, moved on to the newest stored copy of the conversation it resumes ({@link newestSessionCopy}): when
 * a copy elsewhere is newer, the answer names that copy as another copy of the conversation in `continuation.from`.
 */
export async function newestContinuation(
	continuation: SessionContinuation,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<SessionContinuation> {
	const newest = await newestSessionCopy(continuation.session, storage, { continuations: true });
	if (newest.session === continuation.session) return continuation;
	return {
		session: newest.session,
		from: continuation.from,
		copies: 2,
		relation: "other",
		insteadOf: continuation.session,
	};
}

/**
 * The copy to open of the conversation in `sessionPath`, when a picker or the terminal's record of its last session
 * picked that file: {@link findSessionContinuation}'s answer, moved on to the newest stored copy of that conversation
 * ({@link newestSessionCopy}). `undefined` when `sessionPath` itself is that copy.
 */
export async function findNewestSessionContinuation(
	sessionPath: string,
	storage: SessionStorage = defaultSessionStorage(),
	options: FindSessionContinuationOptions = {},
): Promise<SessionContinuation | undefined> {
	const local = await findSessionContinuation(sessionPath, storage, options);
	const found = await scanSessionFile(path.resolve(sessionPath), storage, { withStatus: true, fresh: true });
	// A file that no longer reads as a session stands for the session its name records, which its continuation found.
	if (!found) return local ? await newestContinuation(local, storage) : undefined;
	const newest = await newestSessionCopy(found, storage, {
		continuations: true,
		matchedByFileName: options.matchedByFileName,
		continuation: local ?? null,
	});
	return newest.continuation;
}

/**
 * The creation time (epoch milliseconds) and session id a generated
 * `<file-safe timestamp>_<id>.jsonl` name records
 * (`2026-10-26T18-29-27-740Z_…`, the ISO time with `:` and `.` replaced);
 * `undefined` for any other name.
 */
export function parseSessionFileName(file: string): { createdAt: number; id: string } | undefined {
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
	// Only the file's id and creation time count here: its prompt and replies can lie anywhere in it.
	const start = await scanSessionFile(target, storage, { withStatus: false, fresh: true, lineScan: false });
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
		// Each copy after the first holds its parent's newest turn, so a copy whose last
		// turn landed in the same millisecond still went on from it and wins the tie.
		if (time < newestTime) continue;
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
 * The session file a resume key (an id or filename prefix) opens: the
 * session {@link resolveResumableSession} matches, and of every stored copy
 * of that conversation and of the copies that continue it, the one that
 * moved last ({@link newestSessionCopy}). `undefined` when nothing matches.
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
	const storage = defaultSessionStorage();
	// The id table's answer for a prefix key is read once, by the lookup, and the continuation step reuses it.
	const prefixRead: PrefixRead = {};
	// The id table's answer for a whole id, read by the lookup, gives the copies the resolver weighs.
	const tableRead: SessionIdRead = {};
	const localSessionDir = sessionDir ?? (await computeDefaultSessionDirAsync(cwd, storage));
	const match = await findResumableMatch(
		sessionArg,
		localSessionDir,
		sessionDir,
		storage,
		options,
		prefixRead,
		tableRead,
	);
	if (match) {
		return await newestSessionCopy(match.session, storage, {
			continuations: true,
			matchedByFileName: matchedOnlyByFileName(match.session, sessionArg),
			tableRead: tableRead.read ? { id: sessionArg, files: tableRead.files } : undefined,
		});
	}
	const continuation = await findUnlistedContinuation(
		sessionArg,
		cwd,
		sessionDir,
		{ ...options, refresh: false },
		storage,
		prefixRead,
	);
	return continuation ? { session: continuation.session, continuation } : undefined;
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
	const localDir = sessionDir ?? (await computeDefaultSessionDirAsync(cwd, storage));
	const globalToo = options.exactId !== true && (!sessionDir || options.allowGlobalFallback === true);
	const exactOnly = options.exactId === true || WHOLE_SESSION_ID_RE.test(idPrefix);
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
		return exactOnly ? id === prefix : id?.startsWith(prefix) === true;
	};
	const followed = new Set<string>();
	for (const scope of globalToo ? ["local", "global"] : ["local"]) {
		const files =
			scope === "local"
				? storage.listFilesSync(localDir, "*.jsonl").filter(namedForKey)
				: (byId?.filter(namedForKey) ?? (await pickProjectSessionFiles(sessionsRoot, namedForKey, storage)));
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
			// The continuation stands for every stored copy of its own session.
			if (continuation) return await newestContinuation(continuation, storage);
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
 * ({@link findSessionInDirectory}). The copy taken then moves on to the
 * newest stored copy of its conversation ({@link newestSessionCopy}).
 */
export async function findRecentSessionContinuation(
	sessionPath: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<SessionContinuation | undefined> {
	const picked = await scanSessionFile(path.resolve(sessionPath), storage, {
		withStatus: false,
		fresh: true,
		lineScan: false,
	});
	return picked ? recentSessionContinuation(picked, storage) : undefined;
}

/**
 * The continuation of a fresh selection, moved on to the newest stored copy of its conversation; `scanned` belongs
 * only to the operation that made that selection.
 */
async function recentSessionContinuation(
	picked: SessionInfo,
	storage: SessionStorage,
	scanned?: ReadonlyMap<string, SessionInfo>,
): Promise<SessionContinuation | undefined> {
	const local = await familyContinuation(picked, storage, scanned);
	return (await newestSessionCopy(picked, storage, { continuations: true, continuation: local ?? null })).continuation;
}

/** {@link recentSessionContinuation} among the copies `picked`'s own directory links to it, before copies elsewhere count. */
async function familyContinuation(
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
 * the store's id table names for `id` (`findPathsById`, SQL storage) under `dir`, whatever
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
	const sessions = await collectSessionsFromFiles(continuing, storage, {
		withStatus: false,
		fresh: true,
		lineScan: false,
	});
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
async function resolveStableRealPath(file: string, realDirs: Map<string, Promise<string>>): Promise<string> {
	try {
		const linkStat = await fs.promises.lstat(file);
		if (linkStat.isSymbolicLink()) return await fs.promises.realpath(file);
		// Resolve the parent directory, not the file itself: on macOS F_GETPATH on a
		// hardlink can return a sibling hardlink's path when both are probed concurrently.
		const dir = path.dirname(file);
		let realDir = realDirs.get(dir);
		if (!realDir) {
			realDir = fs.promises.realpath(dir).catch(() => path.resolve(dir));
			realDirs.set(dir, realDir);
		}
		return path.join(await realDir, path.basename(file));
	} catch {
		return path.resolve(file);
	}
}

async function dedupeRealPaths(files: readonly string[]): Promise<string[]> {
	const realDirs = new Map<string, Promise<string>>();
	// Resolved concurrently: one realpath after another dominates a listing of every project.
	const keys = await Promise.all(files.map(file => resolveStableRealPath(file, realDirs)));
	const seen = new Set<string>();
	return files.filter((_, index) => {
		if (seen.has(keys[index])) return false;
		seen.add(keys[index]);
		return true;
	});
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
 * Unavailable buckets are skipped individually; `onUnreadableDir` hears each one skipped because it could not be read
 * (not one gone). Unexpected enumeration errors propagate so callers can distinguish a failed scan from an empty
 * result.
 *
 * A directory with a sibling `<name>.jsonl` is an artifact dir, not a bucket:
 * under a custom sessions root each transcript pairs with `<ts>_<id>/` beside
 * `<ts>_<id>.jsonl`, and its subagent transcripts (`<AgentId>.jsonl`,
 * `__advisor.jsonl`) are not resumable sessions. The default store has no such
 * file/directory pairs, so its buckets never hit this skip.
 */
async function scanBucketFiles(
	root: string,
	pattern: string,
	onUnreadableDir?: (dir: string, error: unknown) => void,
): Promise<string[]> {
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(root, { withFileTypes: true });
	} catch (err) {
		if (isEnoent(err) || isEnotdir(err)) return [];
		throw err;
	}
	const glob = new Bun.Glob(pattern);
	// readdir already enumerated the siblings: artifact dirs are found by name,
	// without one stat per directory.
	const siblings = new Set(entries.map(entry => entry.name));
	// Buckets scan concurrently: thousands of project directories listed one
	// after another dominate every cross-project listing.
	const buckets = await Promise.all(
		entries.map(async entry => {
			if (entry.isSymbolicLink() || !entry.isDirectory()) return [];
			if (siblings.has(`${entry.name}.jsonl`)) return [];
			const dir = path.join(root, entry.name);
			try {
				return await Array.fromAsync(glob.scan({ cwd: dir, followSymlinks: true }), name => path.join(dir, name));
			} catch (err) {
				if (isEnoent(err) || isEacces(err) || hasFsCode(err, "EPERM") || isEnotdir(err)) {
					if (isEacces(err) || hasFsCode(err, "EPERM")) onUnreadableDir?.(dir, err);
					return [];
				}
				throw err;
			}
		}),
	);
	return buckets.flat();
}

/**
 * {@link scanBucketFiles} over the loaded rows of a key-indexed store: a directory that lies beside its
 * `<name>.jsonl` holds that session's artifacts here too.
 */
function storedBucketFiles(storage: SessionStorage, root: string, pattern: string): string[] {
	const files = storage.listFilesSync(root, `*/${pattern}`);
	const siblings = new Set(storage.listFilesSync(root, "*.jsonl").map(file => path.basename(file)));
	if (siblings.size === 0) return files;
	return files.filter(file => !siblings.has(`${path.basename(path.dirname(file))}.jsonl`));
}

/** A session file with its stat identity, before any content scan. */
export interface StatedSessionFile {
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
	// A pattern that crosses buckets (`*/*.jsonl`) is scanned bucket by
	// bucket, so a symlinked bucket is skipped rather than followed; a
	// pattern within one directory has no bucket level to bound.
	const slash = pattern.lastIndexOf("/");
	let files: string[];
	try {
		// One directory's files need only that directory; a pattern across project directories needs every session.
		if (slash < 0) await storage.refresh?.({ dirs: [root] });
		else await (storage.refreshChanged ?? storage.refresh)?.call(storage);
		if (!(storage instanceof FileSessionStorage)) {
			files =
				slash >= 0
					? storedBucketFiles(storage, root, pattern.slice(slash + 1))
					: storage.listFilesSync(root, pattern);
		} else if (slash >= 0) files = await scanBucketFiles(root, pattern.slice(slash + 1));
		else {
			files = await Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: root, followSymlinks: true }), name =>
				path.join(root, name),
			);
		}
	} catch {
		return [];
	}
	if (slash >= 0 && storage instanceof FileSessionStorage) files = await dedupeRealPaths(files);
	return statNewestFirst(files, storage);
}

/** `files` with their stats, newest mtime first; a file gone before its stat is dropped. */
async function statNewestFirst(
	files: readonly string[],
	storage?: SessionStorage,
	dedupeAliases = false,
): Promise<StatedSessionFile[]> {
	if (storage && !(storage instanceof FileSessionStorage)) {
		const candidates = dedupeAliases ? await dedupeRealPaths(files) : files;
		// A key-indexed store answers the synchronous stat only for a path it loaded.
		await storage.load?.({ paths: candidates });
		const stated: StatedSessionFile[] = [];
		for (const file of candidates) {
			try {
				stated.push({ file, stat: storage.statSync(file) });
			} catch {}
		}
		return stated.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
	}
	const stated = await mapSessionFiles(files, file =>
		fs.promises.stat(file).then(
			stat => ({ file, stat }),
			() => undefined,
		),
	);
	let found = stated.filter(entry => entry !== undefined);
	if (dedupeAliases) {
		// Symlinks to the same transcript stat to the same inode. Resolve only
		// those candidates, not every path on every all-projects open. Inodes
		// alone cannot dedupe: distinct hardlinks keep their own realpaths.
		const firstByInode = new Map<number, string>();
		const candidates = new Set<string>();
		for (const { file, stat } of found) {
			const first = firstByInode.get(stat.ino);
			if (first === undefined) firstByInode.set(stat.ino, file);
			else {
				candidates.add(first);
				candidates.add(file);
			}
		}
		if (candidates.size) {
			for (const retained of await dedupeRealPaths([...candidates])) candidates.delete(retained);
			found = found.filter(({ file }) => !candidates.has(file));
		}
	}
	return found.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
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
	/**
	 * Exactly these session files, one name per transcript, sparing the
	 * directory scan; `sessionDir` and `sessionsRoot` are ignored.
	 */
	files?: readonly string[];
	/** Only sessions whose activity, from creation to last write, overlaps this window. */
	window?: TimeWindow;
	/** Only sessions this client started (header `origin`); see {@link isForeignSession}. */
	origin?: SessionOrigin;
}

/**
 * Newest non-empty sessions by mtime, with lifecycle status. Stats every
 * candidate file but content-scans only until `limit` sessions are found, so
 * it stays fast across tens of thousands of sessions where
 * {@link listAllSessions} scans everything.
 */
export async function listRecentSessions(query: RecentSessionsQuery): Promise<SessionInfo[]> {
	const storage = defaultSessionStorage();
	const files = query.files ? await statNewestFirst(query.files, storage) : await listStatedSessionFiles(query);
	const sessions: SessionInfo[] = [];
	for (const { file, stat } of files) {
		// Newest mtime first: every later file went quiet before the window opened.
		const since = query.window?.since;
		if (sessions.length >= query.limit || (since !== undefined && stat.mtimeMs < since)) break;
		// Another client's sessions are usually a few among many: rule them out on the prefix alone.
		if (query.origin !== undefined && (await adoptedListHeader(file, storage, stat.size))?.origin !== query.origin) {
			continue;
		}
		const info = await scanSessionFile(file, storage, { withStatus: true }, stat);
		if (info && !isEmptySession(info) && sessionInWindow(info, query.window)) sessions.push(info);
	}
	return sessions;
}

/**
 * Top-level session files of one project directory (`sessionDir`), or of every
 * project under `sessionsRoot` (default {@link getSessionsDir}), newest mtime
 * first. Stat-only: never reads content.
 */
export function listStatedSessionFiles(where: {
	sessionDir?: string;
	sessionsRoot?: string;
}): Promise<StatedSessionFile[]> {
	const storage = defaultSessionStorage();
	if (where.sessionDir) return newestSessionFiles(where.sessionDir, "*.jsonl", storage);
	return newestSessionFiles(where.sessionsRoot ?? getSessionsDir(), "*/*.jsonl", storage);
}

/** Whether `info`'s activity, from creation (else last write) to last write, overlaps `window`. */
function sessionInWindow(info: SessionInfo, window: TimeWindow | undefined): boolean {
	const modified = info.modified.getTime();
	const created = info.created.getTime();
	return overlapsWindow(Number.isNaN(created) ? modified : created, modified, window);
}

/**
 * Every top-level session file under `sessionsRoot` (subagent transcripts
 * nested below a session are not), newest mtime first. Stat-only; unlike the
 * session listings it skips the realpath dedupe, so a transcript linked into
 * the root under two names is listed under each.
 */
export async function listSessionFiles(sessionsRoot: string = getSessionsDir()): Promise<StatedSessionFile[]> {
	try {
		return await statNewestFirst(await scanBucketFiles(sessionsRoot, "*.jsonl"));
	} catch {
		return [];
	}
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

/** Where {@link listRecentProjects} looks. */
export interface RecentProjectsOptions {
	/** Root holding one directory per project. Default: {@link getSessionsDir}. */
	sessionsRoot?: string;
	/** Only sessions active within this window count: a project's `sessionCount` counts files written since `since`. */
	window?: TimeWindow;
}

/**
 * Projects by last activity, newest first. Stats every session file under
 * `sessionsRoot` but content-scans only the files needed to find each listed
 * project's newest non-empty session. Directories holding only empty sessions
 * are skipped; directories resolving to an already-listed cwd are not repeated.
 */
export async function listRecentProjects(
	limit: number,
	{ sessionsRoot = getSessionsDir(), window }: RecentProjectsOptions = {},
): Promise<ProjectSummary[]> {
	const storage = defaultSessionStorage();
	// Insertion order follows the newest-first file order, so directories come
	// out ordered by their newest session file.
	const byDir = new Map<string, StatedSessionFile[]>();
	for (const entry of await newestSessionFiles(sessionsRoot, "*/*.jsonl", storage)) {
		// Newest mtime first: every later file went quiet before the window opened.
		if (window?.since !== undefined && entry.stat.mtimeMs < window.since) break;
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
			if (!info || isEmptySession(info) || !sessionInWindow(info, window)) continue;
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

/** The files of `files` directly in a directory under `sessionsRoot`: a project's, or one that holds a session's artifacts ({@link sessionsInProjectDirs}). */
function inProjectDirs(files: readonly string[], sessionsRoot: string): string[] {
	const root = path.resolve(sessionsRoot);
	return files.filter(file => path.dirname(path.resolve(path.dirname(file))) === root);
}

/**
 * The files of `files` directly in a project directory under `sessionsRoot`, as a listing of every project's sessions
 * takes them: a directory beside its `<name>.jsonl` holds that session's artifacts, its subagents' transcripts among
 * them ({@link scanBucketFiles}). At most one read of the store finds those `<name>.jsonl` of all the directories.
 */
async function sessionsInProjectDirs(
	files: readonly string[],
	sessionsRoot: string,
	storage: SessionStorage,
): Promise<string[]> {
	const direct = inProjectDirs(files, sessionsRoot);
	if (direct.length === 0) return direct;
	const owners = new Set(direct.map(file => `${path.dirname(file)}.jsonl`));
	await storage.load?.({ paths: [...owners] });
	return direct.filter(file => !storage.existsSync(`${path.dirname(file)}.jsonl`));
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
	return files && sessionsInProjectDirs(files, sessionsRoot, storage);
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
			: storedBucketFiles(storage, sessionsRoot, "*.jsonl");
	// `*_` can also match an underscore inside an id; keep true id-prefix matches only.
	return files.filter(file => sessionIdFromSessionPath(file)?.startsWith(idPrefix));
}

/** A caller-chosen id for a new session that is not a lowercase UUID, or that a session already carries. */
export class SessionIdError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SessionIdError";
	}
}

/**
 * Fail unless `sessionId` is a lowercase UUID. Lookups that may also create the session check it first, so an id
 * prefix never opens another session.
 * @throws SessionIdError naming the malformed id.
 */
export function assertSessionIdFormat(sessionId: string): void {
	if (!CANONICAL_SESSION_ID_RE.test(sessionId)) {
		throw new SessionIdError(`Session id ${JSON.stringify(sessionId)} is not a lowercase UUID.`);
	}
}

/** Keep generated-name reservations and discover header ids in journals whose names record no id. */
async function hasExactSessionId(files: string[], sessionId: string, storage: SessionStorage): Promise<boolean> {
	if (files.some(file => parseSessionFileName(file)?.id.toLowerCase() === sessionId)) return true;
	const matches = await mapSessionFiles(
		files.filter(file => parseSessionFileName(file) === undefined),
		async file => {
			let size: number;
			try {
				size = storage.statSync(file).size;
			} catch {
				return false;
			}
			return (await adoptedListHeader(file, storage, size))?.id.toLowerCase() === sessionId;
		},
	);
	return matches.includes(true);
}

/**
 * Decide whether to resume an exact caller-chosen id or create it. Check the named directory before the other
 * project directories; `resume` controls which hits may be opened, never where collisions are rejected. In
 * `sessionDir`, a file named for the id holds it whatever its header names, and a file with no id in its name holds
 * it when its header does. On a store with an id table (`findPathsById`) only `sessionDir` is refreshed, or with
 * `refresh: false` loaded when the store has not loaded it, and the table is read once after it, as
 * {@link resolveWholeSessionId} reads it: a file it names for the id holds the id when its header does, counted in
 * `sessionDir` when it lies under it and otherwise in the other project directories, so no other path is loaded. A
 * store without one is refreshed (or loaded) whole, and every project directory's files are judged as
 * `sessionDir`'s are. The table's answer goes to `options.idRead`, so the lookup of the target that follows reads
 * the table no more ({@link ResolveResumableSessionOptions.idRead}).
 * @throws SessionIdError for a malformed id, a saved session outside the allowed scope, or an unwritten live session.
 */
export async function resolveExplicitSessionId(
	sessionId: string,
	options: { sessionDir?: string; resume: "never" | "local" | "global"; refresh?: boolean; idRead?: SessionIdRead },
	storage: SessionStorage = defaultSessionStorage(),
): Promise<"resume" | "create"> {
	assertSessionIdFormat(sessionId);
	const { sessionDir, resume } = options;
	const sessionsRoot = getSessionsDir();
	const rows = await explicitSessionIdRows(
		sessionId,
		sessionDir,
		sessionsRoot,
		storage,
		options.refresh !== false,
		options.idRead ?? {},
	);
	const ownDir = sessionDir === undefined ? undefined : `${path.resolve(sessionDir)}${path.sep}`;
	const root = `${path.resolve(sessionsRoot)}${path.sep}`;
	const rowsHere: string[] = [];
	const rowsElsewhere: string[] = [];
	for (const file of rows ?? []) {
		const resolved = path.resolve(file);
		if (ownDir !== undefined && resolved.startsWith(ownDir)) rowsHere.push(file);
		else if (resolved.startsWith(root)) rowsElsewhere.push(file);
	}
	if (
		sessionDir !== undefined &&
		((await hasExactSessionId(storage.listFilesSync(sessionDir, "*.jsonl"), sessionId, storage)) ||
			(await sessionHoldingId(sessionId, [rowsHere], storage)) !== undefined)
	) {
		if (resume !== "never") return "resume";
	} else if (
		rows === undefined
			? await hasExactSessionId(await pickProjectSessionFiles(sessionsRoot, () => true, storage), sessionId, storage)
			: (await sessionHoldingId(sessionId, [rowsElsewhere], storage)) !== undefined
	) {
		if (resume === "global") return "resume";
	} else if (isSessionLeaseHeld(sessionId) !== true) {
		return "create";
	}
	throw new SessionIdError(`Session id ${sessionId} is already in use.`);
}

/**
 * The files the store's id table names for `sessionId`, read after `sessionDir` is refreshed (without `refresh`,
 * loaded when the store has not loaded it), in one operation where the store reads both at once
 * (`refreshAndFindPathsById`), and recorded in `idRead`. `undefined` where the store keeps no id table for the id:
 * every path is then refreshed, or loaded, for a pick by name.
 */
async function explicitSessionIdRows(
	sessionId: string,
	sessionDir: string | undefined,
	sessionsRoot: string,
	storage: SessionStorage,
	refresh: boolean,
	idRead: SessionIdRead,
): Promise<string[] | undefined> {
	const dirs = sessionDir === undefined ? [] : [sessionDir];
	if (storage.findPathsById !== undefined && sessionIdRowKey(sessionId) !== undefined) {
		const combined = refresh && dirs.length > 0 ? storage.refreshAndFindPathsById : undefined;
		let rows: string[] | undefined;
		if (combined) {
			rows = (await combined.call(storage, { dirs }, sessionId, [sessionsRoot]))?.map(row => row.path);
		} else {
			if (dirs.length > 0) {
				if (refresh) await storage.refresh?.({ dirs });
				else await storage.load?.({ dirs });
			}
			rows = (await storage.findPathsById(sessionId))?.map(row => row.path);
		}
		idRead.read = true;
		idRead.files = rows;
		// Where no id table may be read, the combined operation refreshed the sessions root for the pick by name.
		if (rows !== undefined || combined) return rows;
	}
	if (refresh) await storage.refresh?.();
	else await storage.load?.({ dirs: [...dirs, sessionsRoot] });
	return undefined;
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
		others: await sessionsInProjectDirs(
			rows.filter(file => dirOf(file) !== ownDir),
			sessionsRoot,
			storage,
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
		if (!info || isForeignSession(info) || isEmptySession(info)) continue;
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
 * prefix of a canonical id, whose file name does. An exact id wins over a prefix match,
 * and a key that is a full session id matches only exactly, so it never opens another
 * session whose id extends it.
 */
function findResumeMatch(sessions: SessionInfo[], sessionArg: string, exactId: boolean): SessionInfo | undefined {
	const normalizedArg = sessionArg.toLowerCase();
	const exact = sessions.find(session => session.id.toLowerCase() === normalizedArg);
	if (exact || exactId || WHOLE_SESSION_ID_RE.test(sessionArg)) return exact;
	return sessions.find(session => sessionMatchesResumeArg(session, sessionArg));
}

/** How {@link resolveResumableSession} looks a resume key up. */
export interface ResolveResumableSessionOptions {
	/** Search default global session buckets after the active/custom session directory misses. */
	allowGlobalFallback?: boolean;
	/** Match only a header id equal to the key; a whole session id always matches this way. */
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
	/**
	 * The id table's answer for this whole id that the caller's check read moments ago, after the same load
	 * ({@link resolveExplicitSessionId}). With `refresh: false` the whole-id lookup takes it in place of reading
	 * the table again; a lookup that refreshes reads the table after its refresh.
	 */
	idRead?: SessionIdRead;
}

/** The id table's answer for a whole session id, once a check read it, for the lookup of the same id that follows. */
export interface SessionIdRead {
	read?: boolean;
	/** The files the table names for the id; `undefined` where the store keeps no id table. */
	files?: string[];
}

function isSessionStorage(value: SessionStorage | ResolveResumableSessionOptions): value is SessionStorage {
	return "listFilesSync" in value;
}

/** Project files selected by name alone, through the same storage as the caller's lookup. */
async function pickProjectSessionFiles(
	sessionsRoot: string,
	pick: (file: string) => boolean,
	storage: SessionStorage,
): Promise<string[]> {
	return storage instanceof FileSessionStorage
		? await dedupeRealPaths((await scanBucketFiles(sessionsRoot, "*.jsonl")).filter(pick))
		: storedBucketFiles(storage, sessionsRoot, "*.jsonl").filter(pick);
}

/**
 * The session the first of `groups` to hold one holds under the whole id
 * `sessionArg`: each file's stored header is read, and within a group the
 * session a listing puts first among those whose header holds the id wins.
 * A file whose header names another session, or no session, is no match. A
 * lookup reads no status and no line pass: only each file's 4 KB prefix (the
 * stored header window only when the header line runs past it), so a large
 * session costs no read past it before the open that follows reads it.
 */
async function sessionHoldingId(
	sessionArg: string,
	groups: ReadonlyArray<readonly string[]>,
	storage: SessionStorage,
	accept?: (session: SessionInfo) => boolean,
	onUnreadableFile?: (file: string, error: unknown) => void,
): Promise<SessionInfo | undefined> {
	for (const files of groups) {
		if (files.length === 0) continue;
		// The fresh scan judges the stored header, even when size and time match a cached listing.
		const sessions = await collectSessionsFromFiles([...files], storage, {
			withStatus: false,
			fresh: true,
			lineScan: false,
			onUnreadableFile,
		});
		const match = findResumeMatch(accept ? sessions.filter(accept) : sessions, sessionArg, true);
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
 * {@link listSessions} does. Redis storage has no id table: one operation
 * (`refreshAndFindPathsById`) refreshes `localDir` and loads the other
 * project directories for the pick by name, afresh at every call. With
 * `refresh: false`, an answer the caller's check read
 * (`options.idRead`) stands in for the id read. A store that fails a load, or
 * its id read, fails the lookup; a directory that cannot be listed holds no
 * match, as in a listing.
 */
async function resolveWholeSessionId(
	sessionArg: string,
	localDir: string,
	globalToo: boolean,
	storage: SessionStorage,
	options: ResolveResumableSessionOptions,
	tableRead?: SessionIdRead,
	accept?: (session: SessionInfo) => boolean,
	onUnreadableFile?: (file: string, error: unknown) => void,
): Promise<ResolvedSessionMatch | undefined> {
	const id = sessionIdTableKey(sessionArg);
	const namedForId = (file: string): boolean => {
		const named = parseSessionFileName(file)?.id;
		return named !== undefined && sessionIdTableKey(named) === id;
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
	// it, and loads each by its key. A failed load or id read fails the lookup: on an index that did not load, a
	// miss would let a launch start a second session under an id the store holds.
	let rows: string[] | undefined;
	const combined = !byName && options.refresh !== false && storage.refreshAndFindPathsById;
	if (combined) {
		rows = (await combined.call(storage, { dirs: [localDir] }, sessionArg, globalToo ? [sessionsRoot] : []))?.map(
			row => row.path,
		);
	} else {
		if (options.refresh !== false) await storage.refresh?.(wholeFirst ? undefined : { dirs: [localDir] });
		else await storage.load?.({ dirs: wholeFirst ? [localDir, sessionsRoot] : [localDir] });
		const checked = options.refresh === false && options.idRead?.read === true ? options.idRead : undefined;
		rows = byName
			? undefined
			: checked
				? checked.files
				: (await storage.findPathsById?.(sessionArg))?.map(row => row.path);
	}
	// The resolver takes the copies it weighs from this answer, and reads the table no more.
	if (!byName && tableRead) {
		tableRead.read = true;
		tableRead.files = rows;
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
		accept,
		onUnreadableFile,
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
				file => !inOwnDir(file) && (namedForId(file) || unnamed(file)),
				storage,
			);
		} catch {
			// Unlistable: nothing global to read.
		}
	}
	const global = await sessionHoldingId(
		sessionArg,
		[others.filter(namedForId), others.filter(file => !namedForId(file))],
		storage,
		accept,
		onUnreadableFile,
	);
	return global ? { session: global, scope: "global" } : undefined;
}

/** A stored-id lookup's session and whether ACP may try its legacy listings after a miss. */
export interface SessionByIdLookupResult {
	session: SessionInfo | undefined;
	allowListingFallback: boolean;
	/** With no session: the first error a candidate file's read failed with (not one gone), which may hold it. */
	unreadable?: unknown;
}

/**
 * Find a listing-visible session by the id table and own-directory candidates, then compare its newest copies.
 * A file's stored header must name `sessionId`; foreign sessions, backups and subagent transcripts do not match.
 * Own-directory files without id rows are compared even when the table answers. The storage's fallback policy
 * applies only after an eligible lookup gets an id-table answer; no table or an unsupported key allows listing.
 */
export async function findSessionByIdTable(
	sessionId: string,
	localDir: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<SessionByIdLookupResult> {
	const result: SessionByIdLookupResult = { session: undefined, allowListingFallback: true };
	if (storage.findPathsById === undefined || sessionIdRowKey(sessionId) === undefined) return result;
	const tableRead: SessionIdRead = {};
	const listed = (file: string): boolean =>
		file.endsWith(".jsonl") &&
		(path.dirname(path.resolve(file)) === path.resolve(localDir) ||
			inProjectDirs([file], getSessionsDir()).length > 0);
	const accept = (candidate: SessionInfo): boolean =>
		candidate.id === sessionId && !isForeignSession(candidate) && listed(candidate.path);
	// A table that names the session's file whose read failed is no answer that the session is not stored.
	let unreadable: unknown;
	const onUnreadableFile = (_file: string, error: unknown): void => {
		unreadable ??= error;
	};
	const session = (
		await resolveWholeSessionId(sessionId, localDir, true, storage, {}, tableRead, accept, onUnreadableFile)
	)?.session;
	result.allowListingFallback =
		storage.idLookupFallback !== "none" || tableRead.read !== true || tableRead.files === undefined;
	if (!session) {
		if (unreadable !== undefined) result.unreadable = unreadable;
		return result;
	}
	let files = tableRead.files;
	if (files) {
		const named = (await storage.findPathsNamedFor?.(sessionId)) ?? [];
		files = [
			...files,
			...named.map(entry => entry.path).filter(listed),
			...sameDirectoryCopies(sessionId, localDir, storage),
		];
	}
	const copies = files ?? sameDirectoryCopies(sessionId, path.dirname(session.path), storage);
	const ownRoot = `${path.resolve(localDir)}${path.sep}`;
	const sessionsRoot = `${path.resolve(getSessionsDir())}${path.sep}`;
	const candidates = [...new Set(copies)].filter(file => {
		if (file === session.path || file.endsWith(".bak")) return false;
		if (
			path.dirname(path.resolve(file)) === path.resolve(localDir) ||
			inProjectDirs([file], getSessionsDir()).length > 0
		)
			return true;
		const resolved = path.resolve(file);
		const lease = sessionLeaseRoot(file);
		if (lease && resolved.startsWith(`${lease.stem}${path.sep}`)) return false;
		return !resolved.startsWith(ownRoot) && !resolved.startsWith(sessionsRoot);
	});
	const eligible = new Set([session.path]);
	for (const candidate of await collectSessionsFromFiles(candidates, storage, {
		withStatus: false,
		fresh: true,
		lineScan: false,
	})) {
		if (candidate.id === sessionId && !isForeignSession(candidate)) eligible.add(candidate.path);
	}
	files = copies.filter(file => eligible.has(file));
	result.session = (await newestSessionCopy(session, storage, { tableRead: { id: sessionId, files } })).session;
	return result;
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
			const projectFiles = await sessionsInProjectDirs(files, sessionsRoot, storage);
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
 * An explicit key also opens {@link isForeignSession}s, which the listings hide.
 *
 * The match then stands for every stored copy of its session: the answer is the copy whose conversation moved last
 * ({@link newestSessionCopy}), the match itself on a tie. Its scope is that copy's.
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
	const localSessionDir = sessionDir ?? (await computeDefaultSessionDirAsync(cwd, storage));
	const tableRead: SessionIdRead = {};
	const match = await findResumableMatch(
		sessionArg,
		localSessionDir,
		sessionDir,
		storage,
		resolvedOptions,
		prefixRead,
		tableRead,
	);
	if (!match) return undefined;
	const newest = await newestSessionCopy(match.session, storage, {
		matchedByFileName: matchedOnlyByFileName(match.session, sessionArg),
		tableRead: tableRead.read ? { id: sessionArg, files: tableRead.files } : undefined,
	});
	if (newest.session === match.session) return match;
	return {
		session: newest.session,
		scope: matchScope(newest.session.path, localSessionDir),
		continuation: newest.continuation,
	};
}

/** The session {@link resolveResumable} matches before it weighs the session's other copies. */
async function findResumableMatch(
	sessionArg: string,
	localSessionDir: string,
	sessionDir: string | undefined,
	storage: SessionStorage,
	resolvedOptions: ResolveResumableSessionOptions,
	prefixRead: PrefixRead,
	tableRead?: SessionIdRead,
): Promise<ResolvedSessionMatch | undefined> {
	const globalToo = !sessionDir || resolvedOptions.allowGlobalFallback === true;
	const wholeId = resolvedOptions.exactId === true || WHOLE_SESSION_ID_RE.test(sessionArg);
	const match = wholeId
		? await resolveWholeSessionId(sessionArg, localSessionDir, globalToo, storage, resolvedOptions, tableRead)
		: await resolveKeyPrefix(sessionArg, localSessionDir, globalToo, storage, resolvedOptions, prefixRead);
	if (match || !globalToo) return match;
	return await resolveArchivedSession(sessionArg, storage, wholeId);
}

/** True when `session` matched `sessionArg` by its file name alone: its header's id does not start with the key. */
function matchedOnlyByFileName(session: SessionInfo, sessionArg: string): boolean {
	return !session.id.toLowerCase().startsWith(sessionArg.toLowerCase());
}

/** The scope of a match at `file`: an archive, a file in `localSessionDir`, or a file anywhere else. */
function matchScope(file: string, localSessionDir: string): ResolvedSessionMatch["scope"] {
	if (isArchivedSessionPath(file)) return "archive";
	return path.dirname(path.resolve(file)) === path.resolve(localSessionDir) ? "local" : "global";
}

/**
 * `gc --archive` moves cold transcripts out of the sessions tree. They stay
 * resumable: the match is restored to its original path when it is opened.
 * The archives come newest first. With `exactId` only an archive named for
 * the whole id whose header holds it matches, as a whole id matches only
 * exactly in the live tree; when none does, the newest of them that does not
 * read as a session is handed back by its name. Any other key takes the newest
 * archive it names. Each archive is read again, never taken from the
 * listing's scan cache.
 */
async function resolveArchivedSession(
	sessionArg: string,
	storage: SessionStorage,
	exactId: boolean,
): Promise<ResolvedSessionMatch | undefined> {
	const archivedId = (file: string): string => {
		const stem = path.basename(file, ".jsonl.gz");
		return stem.slice(stem.lastIndexOf("_") + 1);
	};
	const needle = sessionArg.toLowerCase();
	const archiveFiles = (await findArchivedSessionFiles(sessionArg)).filter(
		file => !exactId || archivedId(file).toLowerCase() === needle,
	);
	let damaged: string | undefined;
	for (const file of exactId ? archiveFiles : archiveFiles.slice(0, 1)) {
		const archived = await scanSessionFile(file, storage, { withStatus: true, fresh: true });
		if (!archived) damaged ??= file;
		else if (!exactId || archived.id.toLowerCase() === needle) return { session: archived, scope: "archive" };
	}
	if (!damaged) return undefined;
	// A damaged archive must not read as "no such session": the file is right
	// there under the id the caller named. Hand back what its name says and
	// let opening it report why it cannot be read.
	const session = {
		path: damaged,
		id: archivedId(damaged) || sessionArg,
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
