/**
 * Keeps the position of a session's last transcript retain with the session.
 *
 * Each successful retain appends a custom entry naming the bank scope it wrote to and the
 * id of the last session entry it sent. The next retain sends from the entry after that one,
 * so a session resumed in a new process does not send again what an earlier process sent,
 * and a turn that no user message started (a custom message such as a notification) is not
 * skipped. Entries are read in the session file's order (`getEntries()`), as the transcript
 * is extracted, so the marker is found across a `/clear` reset boundary and in a copy of the
 * file that keeps entry ids (a fork). The `last-turn` marker (`hindsight_retain`) and the
 * append mode's marker (`hindsight_append`, `append-entry.ts`) share one position per scope:
 * the newest marker of either type names it.
 *
 * Before a retain sends a window, it appends a pending record of it: the transcript it sends,
 * the parts of its document id and the window's first and last entries. A process can stop
 * between the send and the marker; the next retain then finds the record with no marker of
 * its scope after it and sends that transcript again under the same document id, which the
 * bank replaces, so no message lands in two documents. A record ends when a marker of its
 * scope, of either type, is written after it, and a record whose last entry the file no longer
 * holds is passed over. Only the newest record of a scope can be unfinished, whichever mode
 * wrote it; each is finished by its own mode's resend. Every field that a reader matches on or
 * builds an id from is a number or a list of UTF-16 code units, since a masked session store
 * rewrites the strings of a custom entry's data; a marker keeps its strings too, for clients
 * that read only those.
 *
 * A window the bank refuses with a definitive answer is completed by a marker that says
 * `refused` and stores the window's first entry, and no later window starts at or before its
 * last entry. A fork's copy holds no pending record: it gets a marker per scope naming its
 * newest copied message at or before the source's position, and a `refused` one (storing the
 * first copied message of the refused window) where it holds a message of a refused window
 * that its own markers do not cover, so the copy keeps the refusal too.
 *
 * A message that a recovery copied after a dropped turn (`copyOf`) counts as its origin
 * ({@link EntryOrigins}): no window holds a copy of a message that comes before it in the file,
 * which an earlier window sent or the bank refused, or the same window holds; and an entry id
 * that a marker or a record names is found at its first copy where the file holds only copies.
 */
import type { SessionEntry } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import {
	appendClaimOf,
	appendMarkerOf,
	HINDSIGHT_APPEND_ENTRY_TYPE,
	HINDSIGHT_APPEND_PENDING_ENTRY_TYPE,
	type HindsightAppendPendingEntryData,
	isHindsightAppendEntryData,
	isHindsightAppendPendingEntryData,
} from "./append-entry";
import type { HindsightMessage } from "./content";
import { EntryOrigins, type HindsightMessageEntry, messageEntryAt } from "./transcript";

export const HINDSIGHT_RETAIN_ENTRY_TYPE = "hindsight_retain";

export const HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE = "hindsight_retain_pending";
/**
 * Maximum UTF-16 code units per stored transcript part: stays below session persistence's
 * 500,000-character string cap even after a store mask lengthens masked values.
 */
const MAX_STORED_PART_CHARS = 200_000;

export function toCodes(text: string): number[] {
	const codes: number[] = [];
	for (let index = 0; index < text.length; index++) codes.push(text.charCodeAt(index));
	return codes;
}

export function fromCodes(codes: readonly number[]): string {
	return String.fromCharCode(...codes);
}

export function codesMatch(codes: readonly number[], text: string): boolean {
	if (codes.length !== text.length) return false;
	for (let index = 0; index < codes.length; index++) {
		if (codes[index] !== text.charCodeAt(index)) return false;
	}
	return true;
}
export function cutParts(text: string): string[] {
	if (text.length <= MAX_STORED_PART_CHARS) return [text];
	const parts: string[] = [];
	let start = 0;
	while (start < text.length) {
		let end = Math.min(start + MAX_STORED_PART_CHARS, text.length);
		if (end < text.length) {
			const prev = text.charCodeAt(end - 1);
			const next = text.charCodeAt(end);
			if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
				end -= 1;
			}
		}
		parts.push(text.slice(start, end));
		start = end;
	}
	return parts;
}

export function joinParts(parts: readonly string[]): string {
	return parts.join("");
}

export function isCodes(value: unknown): value is number[] {
	return Array.isArray(value) && value.every(code => Number.isInteger(code) && code >= 0 && code <= 0xffff);
}

export function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}
export function isStrings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(part => typeof part === "string");
}

interface HindsightRetainEntryData {
	version: 1;
	/** Server, bank and tags the retain wrote to; a marker counts only for the same ones. */
	scope: string;
	/** Id of the last session entry the retain sent. */
	lastEntryId: string;
	scopeCodes?: number[];
	lastEntryCodes?: number[];
	documentTime?: number;
	/** The bank refused the window with a definitive answer: no later window starts at or before its last entry. */
	refused?: boolean;
	/** UTF-16 code units of the refused window's first entry id; omitted on accepted markers and older records. */
	firstEntryCodes?: number[];
}

function isHindsightRetainEntryData(data: unknown): data is HindsightRetainEntryData {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		data.version === 1 &&
		"scope" in data &&
		typeof data.scope === "string" &&
		"lastEntryId" in data &&
		typeof data.lastEntryId === "string" &&
		(!("scopeCodes" in data) || isCodes(data.scopeCodes)) &&
		(!("lastEntryCodes" in data) || isCodes(data.lastEntryCodes)) &&
		(!("documentTime" in data) || isFiniteNumber(data.documentTime)) &&
		(!("refused" in data) || typeof data.refused === "boolean") &&
		(!("firstEntryCodes" in data) || isCodes(data.firstEntryCodes))
	);
}

function markerOf(entry: SessionEntry, scope: string): HindsightRetainEntryData | undefined {
	if (entry.type !== "custom" || entry.customType !== HINDSIGHT_RETAIN_ENTRY_TYPE) return undefined;
	const data = entry.data;
	if (!isHindsightRetainEntryData(data)) return undefined;
	const matches = data.scopeCodes ? codesMatch(data.scopeCodes, scope) : data.scope === scope;
	return matches ? data : undefined;
}

/** The entry a marker of `scope` names, of either type; undefined for any other entry. */
function markerPosition(entry: SessionEntry, scope: string): string | undefined {
	const marker = markerOf(entry, scope);
	if (marker) return marker.lastEntryCodes ? fromCodes(marker.lastEntryCodes) : marker.lastEntryId;
	const appendMarker = appendMarkerOf(entry, scope);
	return appendMarker ? fromCodes(appendMarker.lastEntryCodes) : undefined;
}

/** The entry a marker of `scope` names when it says the bank refused its window, of either type; undefined otherwise. */
function refusedPosition(entry: SessionEntry, scope: string): string | undefined {
	const marker = markerOf(entry, scope);
	if (marker) {
		if (!marker.refused) return undefined;
		return marker.lastEntryCodes ? fromCodes(marker.lastEntryCodes) : marker.lastEntryId;
	}
	const appendMarker = appendMarkerOf(entry, scope);
	return appendMarker?.refused ? fromCodes(appendMarker.lastEntryCodes) : undefined;
}

function refusedThrough(
	entries: readonly SessionEntry[],
	scope: string,
	from = 0,
	origins = new EntryOrigins(entries),
): number {
	let through = -1;
	for (let index = entries.length - 1; index >= from && index > through; index--) {
		const lastEntryId = refusedPosition(entries[index], scope);
		if (lastEntryId === undefined) continue;
		const named = origins.indexOf(lastEntryId);
		if (named >= from && named < index) through = Math.max(through, named);
	}
	return through;
}

/**
 * The position of `scope` in `entries`: the entry that the newest marker of `scope` whose entry
 * is still in `entries` names ({@link EntryOrigins.indexOf}), or `start` when a start marker
 * (`""`) comes first.
 */
export function retainedPosition(
	entries: readonly SessionEntry[],
	scope: string,
	origins = new EntryOrigins(entries),
): { index: number; start: boolean } {
	for (let index = entries.length - 1; index >= 0; index--) {
		const lastEntryId = markerPosition(entries[index], scope);
		if (lastEntryId === undefined) continue;
		if (lastEntryId === "") return { index: -1, start: true };
		const position = origins.indexOf(lastEntryId);
		if (position !== -1) return { index: position, start: false };
	}
	return { index: -1, start: false };
}

/**
 * Position in `entries` of the last entry an earlier retain to `scope` sent, from the newest
 * marker of `scope` whose entry is still in `entries`. A marker naming an entry the file no
 * longer holds (a branch copy that left it out) gives way to an older one, so the next retain
 * repeats a little rather than skipping anything. -1 when no such marker exists, or when a
 * start marker of `scope` comes first.
 */
export function findRetainedThrough(entries: readonly SessionEntry[], scope: string): number {
	return retainedPosition(entries, scope).index;
}

/** The id of the entry at `scope`'s position ({@link findRetainedThrough}); undefined when there is none. */
export function retainedEntryId(entries: readonly SessionEntry[], scope: string): string | undefined {
	const index = findRetainedThrough(entries, scope);
	return index === -1 ? undefined : entries[index].id;
}

/** Records that a retain to `scope` sent everything up to and including `lastEntryId`. */
export function persistRetainedThrough(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	scope: string,
	lastEntryId: string,
	documentTime?: number,
	options?: { refused?: boolean; firstEntryId?: string },
): void {
	const data: HindsightRetainEntryData = {
		version: 1,
		scope,
		lastEntryId,
		scopeCodes: toCodes(scope),
		lastEntryCodes: toCodes(lastEntryId),
	};
	if (documentTime !== undefined) data.documentTime = documentTime;
	if (options?.refused) data.refused = true;
	if (options?.refused && options.firstEntryId !== undefined) data.firstEntryCodes = toCodes(options.firstEntryId);
	sessionManager.appendCustomEntry(HINDSIGHT_RETAIN_ENTRY_TYPE, data);
}

export interface HindsightRetainPendingEntryData {
	version: 1;
	scopeCodes: number[];
	firstEntryCodes: number[];
	lastEntryCodes: number[];
	transcriptParts: string[];
	documentTime: number;
	sourceTime: number;
	sessionIdCodes: number[];
}

function isHindsightRetainPendingEntryData(data: unknown): data is HindsightRetainPendingEntryData {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		data.version === 1 &&
		"scopeCodes" in data &&
		isCodes(data.scopeCodes) &&
		"firstEntryCodes" in data &&
		isCodes(data.firstEntryCodes) &&
		"lastEntryCodes" in data &&
		isCodes(data.lastEntryCodes) &&
		"transcriptParts" in data &&
		isStrings(data.transcriptParts) &&
		"documentTime" in data &&
		isFiniteNumber(data.documentTime) &&
		"sourceTime" in data &&
		isFiniteNumber(data.sourceTime) &&
		"sessionIdCodes" in data &&
		isCodes(data.sessionIdCodes)
	);
}

export function persistRetainPending(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	data: HindsightRetainPendingEntryData,
): string {
	return sessionManager.appendCustomEntry(HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE, data);
}

export interface UnfinishedRetain {
	documentId: string;
	sessionId: string;
	transcript: string;
	sourceTime: number;
	documentTime: number;
	lastEntryId: string;
	pendingEntryId: string;
	firstEntryId: string;
}

/** A pending record of either mode: a `last-turn` window or an append claim. */
export type PendingRecord =
	| { kind: "retain"; data: HindsightRetainPendingEntryData }
	| { kind: "append"; data: HindsightAppendPendingEntryData };

function countedPending(
	entry: SessionEntry,
	origins: EntryOrigins,
	scope: string,
): (PendingRecord & { lastIndex: number }) | undefined {
	let record: PendingRecord | undefined;
	if (entry.type === "custom" && entry.customType === HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE) {
		const data = entry.data;
		if (isHindsightRetainPendingEntryData(data) && codesMatch(data.scopeCodes, scope))
			record = { kind: "retain", data };
	} else {
		const data = appendClaimOf(entry, scope);
		if (data) record = { kind: "append", data };
	}
	if (!record) return undefined;
	const lastIndex = origins.indexOf(fromCodes(record.data.lastEntryCodes));
	return lastIndex === -1 ? undefined : { ...record, lastIndex };
}

/** The newest counted pending record of `scope`, of either mode, when no marker of `scope` follows it. */
export function findUnfinishedRecord(
	entries: readonly SessionEntry[],
	scope: string,
): (PendingRecord & { index: number; lastIndex: number }) | undefined {
	const origins = new EntryOrigins(entries);
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (markerPosition(entry, scope) !== undefined) return undefined;
		const pending = countedPending(entry, origins, scope);
		if (pending) return { index, ...pending };
	}
	return undefined;
}

/** The id of the newest counted pending record of `scope`, of either mode. */
export function newestPendingRecord(entries: readonly SessionEntry[], scope: string): string | undefined {
	const origins = new EntryOrigins(entries);
	for (let index = entries.length - 1; index >= 0; index--) {
		if (countedPending(entries[index], origins, scope)) return entries[index].id;
	}
	return undefined;
}

/** The `last-turn` window `record` ({@link findUnfinishedRecord}) as a retain sends it again. */
export function unfinishedRetainOf(
	entries: readonly SessionEntry[],
	record: { data: HindsightRetainPendingEntryData; index: number; lastIndex: number },
): UnfinishedRetain {
	const { data } = record;
	const sessionId = fromCodes(data.sessionIdCodes);
	return {
		documentId: `${sessionId}-r-${data.documentTime}`,
		sessionId,
		transcript: joinParts(data.transcriptParts),
		sourceTime: data.sourceTime,
		documentTime: data.documentTime,
		lastEntryId: entries[record.lastIndex].id,
		pendingEntryId: entries[record.index].id,
		firstEntryId: fromCodes(data.firstEntryCodes),
	};
}

export function nextDocumentTime(entries: readonly SessionEntry[], now: number): number {
	let time = now;
	for (const entry of entries) {
		if (entry.type !== "custom") continue;
		const data = entry.data;
		let documentTime: number | undefined;
		if (entry.customType === HINDSIGHT_RETAIN_ENTRY_TYPE && isHindsightRetainEntryData(data)) {
			documentTime = data.documentTime;
		} else if (entry.customType === HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE && isHindsightRetainPendingEntryData(data)) {
			documentTime = data.documentTime;
		}
		if (documentTime !== undefined) time = Math.max(time, documentTime + 1);
	}
	return time;
}

/** Each scope that a marker or a pending record of either mode names, and whether a marker names it. */
function retainScopes(entries: readonly SessionEntry[]): Map<string, boolean> {
	const scopes = new Map<string, boolean>();
	for (const entry of entries) {
		if (entry.type !== "custom") continue;
		const data = entry.data;
		if (entry.customType === HINDSIGHT_RETAIN_ENTRY_TYPE && isHindsightRetainEntryData(data)) {
			scopes.set(data.scopeCodes ? fromCodes(data.scopeCodes) : data.scope, true);
		} else if (entry.customType === HINDSIGHT_APPEND_ENTRY_TYPE && isHindsightAppendEntryData(data)) {
			scopes.set(fromCodes(data.scopeCodes), true);
		} else if (
			(entry.customType === HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE && isHindsightRetainPendingEntryData(data)) ||
			(entry.customType === HINDSIGHT_APPEND_PENDING_ENTRY_TYPE && isHindsightAppendPendingEntryData(data))
		) {
			const scope = fromCodes(data.scopeCodes);
			if (!scopes.has(scope)) scopes.set(scope, false);
		}
	}
	return scopes;
}

/**
 * Each window of `scope` that a marker of `scope` says the bank refused, as the indexes in
 * `entries` of its first entry and of the last entry the marker names. Each marker's own stored
 * first entry is read first; only for a marker written before that field existed (or whose stored
 * entry is absent) does it fall back to the `last-turn` pending record's first entry, the entry
 * after the append claim's position, or the entries after the position before the marker.
 */
function refusedRanges(entries: readonly SessionEntry[], scope: string): Array<{ first: number; last: number }> {
	const ranges: Array<{ first: number; last: number }> = [];
	const origins = new EntryOrigins(entries);
	// Each entry's index, for the entries before the current one.
	const seen = new Map<string, number>();
	// The index of the entry the newest marker of `scope` names; -1 for none or a start marker.
	let position = -1;
	// The `last-turn` pending records of `scope` since its newest marker.
	const records: HindsightRetainPendingEntryData[] = [];
	// The position each append claim of `scope` was made at, by its operation id.
	const claimedAt = new Map<string, number>();
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		const named = markerPosition(entry, scope);
		if (named !== undefined) {
			const last = seen.get(named);
			if (last !== undefined && refusedPosition(entry, scope) !== undefined) {
				const marker = markerOf(entry, scope);
				const appendMarker = marker ? undefined : appendMarkerOf(entry, scope);
				const ownFirst = marker?.firstEntryCodes ?? appendMarker?.firstEntryCodes;
				let first = ownFirst ? seen.get(fromCodes(ownFirst)) : undefined;
				if (first === undefined) {
					if (marker) {
						const record = records.findLast(
							data =>
								origins.indexOf(fromCodes(data.lastEntryCodes)) === last &&
								(marker.documentTime === undefined || data.documentTime === marker.documentTime),
						);
						first = record && seen.get(fromCodes(record.firstEntryCodes));
					} else {
						const claimed = appendMarker && claimedAt.get(fromCodes(appendMarker.lastOperationCodes));
						first = claimed === undefined ? undefined : claimed + 1;
					}
				}
				ranges.push({ first: Math.min(first ?? position + 1, last), last });
			}
			position = named === "" ? -1 : (last ?? position);
			records.length = 0;
		} else if (entry.type === "custom" && entry.customType === HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE) {
			const data = entry.data;
			if (isHindsightRetainPendingEntryData(data) && codesMatch(data.scopeCodes, scope)) records.push(data);
		} else {
			const claim = appendClaimOf(entry, scope);
			if (claim) claimedAt.set(fromCodes(claim.operationCodes), position);
		}
		const originIndex = entry.type === "message" ? origins.indexOf(entry.id) : index;
		seen.set(entry.id, originIndex);
		if (entry.type === "message" && entry.copyOf !== undefined) seen.set(entry.copyOf, originIndex);
	}
	return ranges;
}

/**
 * Writes into a fork's copy, per scope, a marker naming the newest copied message at or before
 * the source's position, and when the copy holds a message of a window the bank refused that its
 * own markers do not cover, a marker that says `refused` naming the newest such message and
 * storing the first copied message of that refused window (in place of the first marker when both
 * name one message, else before it), so the copy keeps the refusal. A recovery copy must be
 * compared at its origin's position: its fresh id does not make it unsent.
 */
export function carryRetainPosition(
	sessionManager: Pick<SessionManager, "getEntries" | "appendCustomEntry">,
	sourceEntries: readonly SessionEntry[],
): void {
	const scopes = retainScopes(sourceEntries);
	if (scopes.size === 0) return;
	const copyEntries = sessionManager.getEntries();
	const copyIds = new Set(copyEntries.map(entry => entry.id));
	const origins = new EntryOrigins(sourceEntries);
	const inSource = (copyAt: number) => (copyAt === -1 ? -1 : origins.indexOf(copyEntries[copyAt].id));
	// Every copied message entry, a tool call's included: the append mode's window counts each one.
	const held = sourceEntries.flatMap(entry =>
		entry.type === "message" && copyIds.has(entry.id)
			? [{ entryId: entry.id, index: origins.indexOf(entry.id) }]
			: [],
	);
	for (const [scope, hasMarker] of scopes) {
		const pending = findUnfinishedRecord(sourceEntries, scope);
		const furthest = Math.max(retainedPosition(sourceEntries, scope, origins).index, pending?.lastIndex ?? -1);
		const done = held.findLast(record => record.index <= furthest);
		if (done) {
			const copyPosition = inSource(findRetainedThrough(copyEntries, scope));
			// The newest copied message of a window the bank refused: the copy needs a refused marker
			// for it when its own markers do not cover it. A message before every such window needs none.
			const ranges = refusedRanges(sourceEntries, scope);
			const refusedDone = held.findLast(record =>
				ranges.some(range => record.index >= range.first && record.index <= range.last),
			);
			const floor =
				refusedDone &&
				refusedDone.index > copyPosition &&
				inSource(refusedThrough(copyEntries, scope)) < refusedDone.index
					? refusedDone
					: undefined;
			const floorRange = floor && ranges.find(range => floor.index >= range.first && floor.index <= range.last);
			const firstEntryId = floorRange && held.find(record => record.index >= floorRange.first)?.entryId;
			if (floor && floor !== done) {
				persistRetainedThrough(sessionManager, scope, floor.entryId, undefined, { refused: true, firstEntryId });
			}
			if (copyPosition < done.index) {
				persistRetainedThrough(sessionManager, scope, done.entryId, undefined, {
					refused: floor === done,
					firstEntryId,
				});
			}
		} else if (hasMarker || pending) {
			persistRetainedThrough(sessionManager, scope, "");
		}
	}
}

export interface RetainWindow {
	/** Messages to send, in session order. */
	messages: HindsightMessage[];
	firstEntryId: string;
	/** Id of the entry of the last message in {@link messages}: the next marker. */
	lastEntryId: string;
}

export interface RetainWindowOptions {
	/** `hindsight.retainEveryNTurns`. */
	everyNTurns: number;
	/**
	 * `hindsight.retainOverlapTurns`: user turns sent again from before the first new message,
	 * never from at or before a window the bank refused.
	 */
	overlapTurns: number;
	/**
	 * `/memory enqueue`: also send the last `everyNTurns + overlapTurns` user turns again, even
	 * when an earlier retain sent them, never from at or before a window the bank refused.
	 */
	forced?: boolean;
}

/**
 * The messages the next `last-turn` retain to `scope` sends. With a marker, every message
 * after the entry it names, preceded by `overlapTurns` user turns from before it. Without
 * one, the last `everyNTurns + overlapTurns` user turns, as before markers existed, or the
 * whole session when it holds no more user turns than that, so a session's first retain
 * keeps what came before its first user message. In every case, and for `forced` too, no
 * window starts at or before the last entry of a window that a marker of `scope`, of either
 * type, says the bank refused ({@link refusedThrough}): the bank would refuse that text again,
 * and the new messages sent with it. A message that a recovery copied counts once, at its first
 * entry in the file ({@link EntryOrigins}), so no window holds a copy of a message that it or an
 * earlier window holds, and a copy is no user turn of its own. Undefined when there is nothing to send.
 *
 * The messages are read back from the newest entry, no further than the window reaches
 * (without a marker, to one user turn before it, which tells whether the session holds more
 * user turns than the window), so a body the session keeps out of memory is not read back.
 */
export function nextRetainWindow(
	entries: readonly SessionEntry[],
	scope: string,
	options: RetainWindowOptions,
): RetainWindow | undefined {
	const origins = new EntryOrigins(entries);
	const retained = retainedPosition(entries, scope, origins);
	const lastTurns = options.everyNTurns + options.overlapTurns;
	const back = new MessagesFromEnd(origins);
	let size: number;
	if (retained.index === -1 && !retained.start) {
		if (lastTurns <= 0) return undefined;
		size = back.reachUserTurn(lastTurns + 1) ? back.sizeThroughUserTurn(lastTurns) : back.records.length;
	} else {
		back.readAfter(retained.index);
		size = back.records.length;
		if (!options.forced && size === 0) return undefined;
		if (options.overlapTurns > 0) size = back.sizeThroughUserTurn(back.userTurnsRead + options.overlapTurns);
		if (options.forced && lastTurns > 0) size = Math.max(size, back.sizeThroughUserTurn(lastTurns));
	}
	if (size === 0) return undefined;
	// No window starts at or before the last entry of a window the bank refused: the floor is read
	// from the window's first entry on.
	const refused = refusedThrough(entries, scope, back.records[size - 1]!.index, origins);
	if (refused !== -1) {
		let kept = 0;
		while (kept < size && back.records[kept]!.index > refused) kept++;
		size = kept;
		if (size === 0) return undefined;
	}
	const window = back.records.slice(0, size).reverse();
	return {
		messages: window.map(record => record.message),
		firstEntryId: back.records[size - 1]!.entryId,
		lastEntryId: back.records[0]!.entryId,
	};
}

class MessagesFromEnd {
	/** The messages read, newest first, each with its index in `entries`. */
	readonly records: (HindsightMessageEntry & { index: number })[] = [];
	/** Positions in {@link records} of the user messages, newest first. */
	readonly #userPositions: number[] = [];
	/** Position in `entries` of the next entry to read. */
	#next: number;

	constructor(readonly origins: EntryOrigins) {
		this.#next = origins.entries.length - 1;
	}

	/** User messages read so far. */
	get userTurnsRead(): number {
		return this.#userPositions.length;
	}

	/** Reads every message after `entries[index]`. */
	readAfter(index: number): void {
		while (this.#next > index) this.#readOne();
	}

	/** Reads back to the `turns`-th user message from the newest; false when the session holds fewer. */
	reachUserTurn(turns: number): boolean {
		while (this.#userPositions.length < turns && this.#next >= 0) this.#readOne();
		return this.#userPositions.length >= turns;
	}

	/**
	 * How many of the newest messages reach back to the `turns`-th user message from the
	 * newest; every message, read back to the session's start, when it holds fewer.
	 */
	sizeThroughUserTurn(turns: number): number {
		return this.reachUserTurn(turns) ? this.#userPositions[turns - 1]! + 1 : this.records.length;
	}

	#readOne(): void {
		const index = this.#next--;
		if (this.origins.isRepeat(index)) return;
		const record = messageEntryAt(this.origins.entries, index);
		if (!record) return;
		if (record.message.role === "user") this.#userPositions.push(this.records.length);
		this.records.push({ ...record, index });
	}
}
