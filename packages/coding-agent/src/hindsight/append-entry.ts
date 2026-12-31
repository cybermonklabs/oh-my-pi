/**
 * The session-file records of the append mode (`hindsight.retainMode: append`): one Hindsight
 * document for each session and scope, appended to.
 *
 * Before each write the client appends a claim (`hindsight_append_pending`): the window's first
 * entry (when the write adds a window) and last entry, its own transcript in parts, the document
 * and operation ids, whether the write replaces the document, and the metadata and entities it is
 * sent with. Once the bank answers, a marker (`hindsight_append`) names the window's last entry,
 * which is the scope's position, the document's last operation, the operations that no read has
 * shown final yet, whether the next write must send the document whole, and whether the bank
 * refused the write (storing the window's first entry when it did). A claim with no marker of its
 * scope after it is unfinished: the next retain sends it again, the same request, under its own
 * operation id, which the bank collapses into the original operation.
 *
 * The position of a scope is the entry that the newest marker of the scope names, so a session
 * resumed in a new process does not send again what an earlier process sent. A `last-turn` marker
 * (`hindsight_retain`) that an earlier release wrote names a position of its scope too.
 *
 * A replace is built from the claims, never from the entries: the joined parts of every earlier
 * claim of the document that the bank did not refuse, followed by its own. Every field that a
 * reader matches on or makes an id from is a number, a boolean or a list of UTF-16 code units, so
 * a store that rewrites the strings of a custom entry's data cannot change what they match.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import type { RetainEntity, UpdateMode } from "./client";
import { type AppendEntryRecord, type AppendExtractOptions, extractAppendRecords, isUserTurn } from "./transcript";

export const HINDSIGHT_APPEND_ENTRY_TYPE = "hindsight_append";

export const HINDSIGHT_APPEND_PENDING_ENTRY_TYPE = "hindsight_append_pending";

/** The `last-turn` marker of an earlier release; read for the scope's position only. */
const HINDSIGHT_RETAIN_ENTRY_TYPE = "hindsight_retain";

/** Namespace of the append mode's operation ids (UUID v5). */
const OPERATION_ID_NAMESPACE = "3d6a8f52-1c4e-4b7a-9e2d-5f0c8b1a7e64";

/** Separates the claims' texts in a replace, as a transcript separates its messages. */
const CLAIM_SEPARATOR = "\n\n";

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

function codesMatch(codes: readonly number[], text: string): boolean {
	if (codes.length !== text.length) return false;
	for (let index = 0; index < codes.length; index++) {
		if (codes[index] !== text.charCodeAt(index)) return false;
	}
	return true;
}

/** `text` cut into parts of at most {@link MAX_STORED_PART_CHARS} code units, never inside a surrogate pair. */
export function cutParts(text: string): string[] {
	if (text.length <= MAX_STORED_PART_CHARS) return [text];
	const parts: string[] = [];
	let start = 0;
	while (start < text.length) {
		let end = Math.min(start + MAX_STORED_PART_CHARS, text.length);
		if (end < text.length) {
			const prev = text.charCodeAt(end - 1);
			const next = text.charCodeAt(end);
			if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
		}
		parts.push(text.slice(start, end));
		start = end;
	}
	return parts;
}

function isCodes(value: unknown): value is number[] {
	return Array.isArray(value) && value.every(code => Number.isInteger(code) && code >= 0 && code <= 0xffff);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isStrings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(part => typeof part === "string");
}

/** A claim: one write of an append document, recorded before it is sent. */
export interface HindsightAppendPendingEntryData {
	version: 1;
	scopeCodes: number[];
	lastEntryCodes: number[];
	documentCodes: number[];
	operationCodes: number[];
	/** Whether the write replaces the document with every earlier claim's text and its own. */
	replace: boolean;
	/** The window's own transcript, cut into parts that each stay under the session's string cap. */
	parts: string[];
	sourceTime: number;
	/** The session header id the document belongs to (`session_id` metadata). */
	sessionIdCodes: number[];
	metadata: Record<string, string>;
	/** The window's own entities; a send adds those of the document's earlier claims. */
	entities: RetainEntity[];
	/** UTF-16 code units of the window's first entry id; omitted when the write adds no window. */
	firstEntryCodes?: number[];
}

/** A marker: the document's state after a write, and the scope's position. */
export interface HindsightAppendEntryData {
	version: 1;
	scopeCodes: number[];
	lastEntryCodes: number[];
	documentCodes: number[];
	lastOperationCodes: number[];
	/** Operation ids that no read has shown final yet. */
	openOperationCodes: number[][];
	/** The client cannot know what the document holds: its next write sends it whole. */
	replaceNext: boolean;
	/** The bank refused the write of the claim that `lastOperationCodes` names. */
	refused: boolean;
	/** UTF-16 code units of the refused window's first entry id; omitted on accepted markers. */
	firstEntryCodes?: number[];
}

function isMetadata(value: unknown): value is Record<string, string> {
	return isRecord(value) && isStrings(Object.values(value));
}

function isEntities(value: unknown): value is RetainEntity[] {
	return (
		Array.isArray(value) &&
		value.every(
			entity =>
				typeof entity === "object" &&
				entity !== null &&
				typeof entity.text === "string" &&
				typeof entity.type === "string",
		)
	);
}

function isHindsightAppendPendingEntryData(data: unknown): data is HindsightAppendPendingEntryData {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		data.version === 1 &&
		"scopeCodes" in data &&
		isCodes(data.scopeCodes) &&
		"lastEntryCodes" in data &&
		isCodes(data.lastEntryCodes) &&
		"documentCodes" in data &&
		isCodes(data.documentCodes) &&
		"operationCodes" in data &&
		isCodes(data.operationCodes) &&
		"replace" in data &&
		typeof data.replace === "boolean" &&
		"parts" in data &&
		isStrings(data.parts) &&
		"sourceTime" in data &&
		isFiniteNumber(data.sourceTime) &&
		"sessionIdCodes" in data &&
		isCodes(data.sessionIdCodes) &&
		"metadata" in data &&
		isMetadata(data.metadata) &&
		"entities" in data &&
		isEntities(data.entities) &&
		(!("firstEntryCodes" in data) || isCodes(data.firstEntryCodes))
	);
}

function isHindsightAppendEntryData(data: unknown): data is HindsightAppendEntryData {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		data.version === 1 &&
		"scopeCodes" in data &&
		isCodes(data.scopeCodes) &&
		"lastEntryCodes" in data &&
		isCodes(data.lastEntryCodes) &&
		"documentCodes" in data &&
		isCodes(data.documentCodes) &&
		"lastOperationCodes" in data &&
		isCodes(data.lastOperationCodes) &&
		"openOperationCodes" in data &&
		Array.isArray(data.openOperationCodes) &&
		data.openOperationCodes.every(isCodes) &&
		"replaceNext" in data &&
		typeof data.replaceNext === "boolean" &&
		"refused" in data &&
		typeof data.refused === "boolean" &&
		(!("firstEntryCodes" in data) || isCodes(data.firstEntryCodes))
	);
}

/** The data of `entry` when it is an append marker of `scope`. */
function appendMarkerOf(entry: SessionEntry, scope: string): HindsightAppendEntryData | undefined {
	if (entry.type !== "custom" || entry.customType !== HINDSIGHT_APPEND_ENTRY_TYPE) return undefined;
	const data = entry.data;
	return isHindsightAppendEntryData(data) && codesMatch(data.scopeCodes, scope) ? data : undefined;
}

/** The data of `entry` when it is an append claim of `scope`. */
function appendClaimOf(entry: SessionEntry, scope: string): HindsightAppendPendingEntryData | undefined {
	if (entry.type !== "custom" || entry.customType !== HINDSIGHT_APPEND_PENDING_ENTRY_TYPE) return undefined;
	const data = entry.data;
	return isHindsightAppendPendingEntryData(data) && codesMatch(data.scopeCodes, scope) ? data : undefined;
}

/** The entry that a `last-turn` marker of `scope` from an earlier release names; undefined for any other entry. */
function retainMarkerPosition(entry: SessionEntry, scope: string): string | undefined {
	if (entry.type !== "custom" || entry.customType !== HINDSIGHT_RETAIN_ENTRY_TYPE) return undefined;
	const data = entry.data;
	if (!isRecord(data) || data.version !== 1 || typeof data.scope !== "string") return undefined;
	if (typeof data.lastEntryId !== "string") return undefined;
	const scopeCodes = data.scopeCodes;
	const matches = isCodes(scopeCodes) ? codesMatch(scopeCodes, scope) : data.scope === scope;
	if (!matches) return undefined;
	return isCodes(data.lastEntryCodes) ? fromCodes(data.lastEntryCodes) : data.lastEntryId;
}

/** The entry a marker of `scope` names, of either type; undefined for any other entry. */
function markerPosition(entry: SessionEntry, scope: string): string | undefined {
	const appendMarker = appendMarkerOf(entry, scope);
	if (appendMarker) return fromCodes(appendMarker.lastEntryCodes);
	return retainMarkerPosition(entry, scope);
}

/**
 * The position of `scope` in `entries`: the entry that the newest marker of `scope` whose entry
 * is still in `entries` names, or `start` when a start marker (`""`) comes first. A marker naming
 * an entry the file no longer holds gives way to an older one, so the next retain repeats a little
 * rather than skipping anything.
 */
function retainedPosition(entries: readonly SessionEntry[], scope: string): { index: number; start: boolean } {
	for (let index = entries.length - 1; index >= 0; index--) {
		const lastEntryId = markerPosition(entries[index], scope);
		if (lastEntryId === undefined) continue;
		if (lastEntryId === "") return { index: -1, start: true };
		const position = entries.findIndex(candidate => candidate.id === lastEntryId);
		if (position !== -1) return { index: position, start: false };
	}
	return { index: -1, start: false };
}

/** The id of the entry at `scope`'s position; undefined when there is none. */
export function retainedEntryId(entries: readonly SessionEntry[], scope: string): string | undefined {
	const index = retainedPosition(entries, scope).index;
	return index === -1 ? undefined : entries[index].id;
}

/**
 * A claim of `scope` counts only while the session still holds its window's last entry. Finding
 * the unfinished claim and completing one both read it, so they cannot disagree.
 */
function countedClaim(
	entry: SessionEntry,
	entries: readonly SessionEntry[],
	scope: string,
): { data: HindsightAppendPendingEntryData; lastIndex: number } | undefined {
	const data = appendClaimOf(entry, scope);
	if (!data) return undefined;
	const lastEntryId = fromCodes(data.lastEntryCodes);
	const lastIndex = entries.findIndex(candidate => candidate.id === lastEntryId);
	return lastIndex === -1 ? undefined : { data, lastIndex };
}

/** An append claim to send: one that a retain just made, or one left unfinished that it sends again. */
export interface UnfinishedAppend {
	data: HindsightAppendPendingEntryData;
	/** The claim's entry. */
	entryId: string;
	/** The id of its window's last entry. */
	lastEntryId: string;
	documentId: string;
	operationId: string;
}

/** The newest counted claim of `scope` when no marker of `scope` follows it, as a retain sends it again. */
export function findUnfinishedClaim(entries: readonly SessionEntry[], scope: string): UnfinishedAppend | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (markerPosition(entry, scope) !== undefined) return undefined;
		const claim = countedClaim(entry, entries, scope);
		if (claim) {
			return {
				data: claim.data,
				entryId: entry.id,
				lastEntryId: entries[claim.lastIndex].id,
				documentId: fromCodes(claim.data.documentCodes),
				operationId: fromCodes(claim.data.operationCodes),
			};
		}
	}
	return undefined;
}

/** The id of the newest counted claim of `scope`. */
export function newestClaim(entries: readonly SessionEntry[], scope: string): string | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		if (countedClaim(entries[index], entries, scope)) return entries[index].id;
	}
	return undefined;
}

/** Each scope that an append marker, an append claim or a `last-turn` marker of an earlier release names, and whether a marker names it. */
function positionScopes(entries: readonly SessionEntry[]): Map<string, boolean> {
	const scopes = new Map<string, boolean>();
	for (const entry of entries) {
		if (entry.type !== "custom") continue;
		const data = entry.data;
		if (entry.customType === HINDSIGHT_APPEND_ENTRY_TYPE && isHindsightAppendEntryData(data)) {
			scopes.set(fromCodes(data.scopeCodes), true);
		} else if (entry.customType === HINDSIGHT_APPEND_PENDING_ENTRY_TYPE && isHindsightAppendPendingEntryData(data)) {
			const scope = fromCodes(data.scopeCodes);
			if (!scopes.has(scope)) scopes.set(scope, false);
		} else if (
			entry.customType === HINDSIGHT_RETAIN_ENTRY_TYPE &&
			isRecord(data) &&
			data.version === 1 &&
			typeof data.scope === "string" &&
			typeof data.lastEntryId === "string"
		) {
			scopes.set(isCodes(data.scopeCodes) ? fromCodes(data.scopeCodes) : data.scope, true);
		}
	}
	return scopes;
}

/** A marker a fork's copy needs: the position of `scope` at `lastEntryId`, or at the copy's start for `""`. */
export interface CarriedPosition {
	scope: string;
	lastEntryId: string;
}

/**
 * The markers that `copy`, a fork or branch of `source`, needs so that it sends nothing that its
 * source sent or claimed. A copy starts with the source's entries from the start to the fork
 * point, and the marker of the fork point's own write is a child of that entry, so the copy does
 * not hold it. Per scope: a marker at the newest copied message at or before the source's
 * position or its unfinished claim's last entry, when the copy's own position is older; or a start
 * marker when the source has a position but the copy holds no message before it. Either marker
 * also ends each claim that the copy took from its source unfinished: the source's next retain
 * sends that claim again to the source's document, so the copy must not.
 */
export function carriedPositions(copy: readonly SessionEntry[], source: readonly SessionEntry[]): CarriedPosition[] {
	const scopes = positionScopes(source);
	if (scopes.size === 0) return [];
	const sourceIndex = new Map(source.map((entry, index) => [entry.id, index]));
	// The copied messages: the copy's leading entries that the source holds. A copy adds its own after them.
	const held: Array<{ entryId: string; index: number }> = [];
	for (const entry of copy) {
		const index = sourceIndex.get(entry.id);
		if (index === undefined) break;
		if (entry.type === "message") held.push({ entryId: entry.id, index });
	}
	if (held.length === 0) return [];
	const carried: CarriedPosition[] = [];
	for (const [scope, hasMarker] of scopes) {
		const unfinished = findUnfinishedClaim(source, scope);
		const furthest = Math.max(
			retainedPosition(source, scope).index,
			unfinished ? (sourceIndex.get(unfinished.lastEntryId) ?? -1) : -1,
		);
		const done = held.findLast(record => record.index <= furthest);
		const own = retainedPosition(copy, scope);
		if (done) {
			// The copy's own position in the source's order; one at an entry that the copy added is newer.
			const ownIndex = own.index === -1 ? -1 : (sourceIndex.get(copy[own.index].id) ?? Number.POSITIVE_INFINITY);
			if (ownIndex < done.index || (ownIndex === done.index && findUnfinishedClaim(copy, scope))) {
				carried.push({ scope, lastEntryId: done.entryId });
			}
		} else if ((hasMarker || unfinished) && own.index === -1 && !own.start) {
			carried.push({ scope, lastEntryId: "" });
		}
	}
	return carried;
}

/**
 * The document of a session's append retains to `scope`: the session header id (stable over
 * `/clear`, a resume and a switch back; a fork mints its own) and the first 32 hex digits of the
 * scope's SHA-256, so two scopes of one session never share a document.
 */
export function appendDocumentId(headerId: string, scope: string): string {
	const digest = new Bun.CryptoHasher("sha256").update(scope).digest("hex").slice(0, 32);
	return `${headerId}-a-${digest}`;
}

/**
 * The operation id of one write: a UUID v5 of the bank, the document, the update mode, the last
 * operation id sent for the document and the request's text, so two writes of the same text
 * after different predecessors get different ids. It is computed once, at the claim.
 */
export function appendOperationId(
	bankId: string,
	documentId: string,
	updateMode: UpdateMode,
	previousOperationId: string,
	text: string,
): string {
	return Bun.randomUUIDv5(
		[bankId, documentId, updateMode, previousOperationId, text].join("\n"),
		OPERATION_ID_NAMESPACE,
	);
}

export function persistAppendClaim(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	data: HindsightAppendPendingEntryData,
): string {
	return sessionManager.appendCustomEntry(HINDSIGHT_APPEND_PENDING_ENTRY_TYPE, data);
}

export function persistAppendMarker(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	data: HindsightAppendEntryData,
): void {
	sessionManager.appendCustomEntry(HINDSIGHT_APPEND_ENTRY_TYPE, data);
}

/** What the session file says about one append document. */
export interface AppendDocumentState {
	/** Operation ids that no read has shown final yet, from the document's newest marker. */
	openOperationIds: string[];
	/** The next write sends the document whole. */
	replaceNext: boolean;
	/** The last operation id sent for the document, refused and failed ones included; "" before the first. */
	lastOperationId: string;
	/** A claim of the document that the bank did not refuse exists, so a later write may append. */
	written: boolean;
}

/** The operation ids of `documentId` whose writes a marker of `scope` says the bank refused. */
function refusedOperations(entries: readonly SessionEntry[], scope: string, documentId: string): Set<string> {
	const refused = new Set<string>();
	for (const entry of entries) {
		const marker = appendMarkerOf(entry, scope);
		if (marker?.refused && codesMatch(marker.documentCodes, documentId)) {
			refused.add(fromCodes(marker.lastOperationCodes));
		}
	}
	return refused;
}

/** The claims of `documentId` before index `before`, in file order. */
function documentClaims(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
	before: number,
): HindsightAppendPendingEntryData[] {
	const claims: HindsightAppendPendingEntryData[] = [];
	for (let index = 0; index < before; index++) {
		const claim = appendClaimOf(entries[index], scope);
		if (claim && codesMatch(claim.documentCodes, documentId)) claims.push(claim);
	}
	return claims;
}

/** The claims of `documentId` before index `before` that the bank did not refuse, in file order. */
function keptClaims(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
	before: number,
): HindsightAppendPendingEntryData[] {
	const refused = refusedOperations(entries, scope, documentId);
	return documentClaims(entries, scope, documentId, before).filter(
		claim => !refused.has(fromCodes(claim.operationCodes)),
	);
}

/** The state of `documentId`: its newest marker of `scope`, and the claims the file holds. */
export function findAppendState(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
): AppendDocumentState {
	let marker: HindsightAppendEntryData | undefined;
	for (let index = entries.length - 1; index >= 0 && !marker; index--) {
		const candidate = appendMarkerOf(entries[index], scope);
		if (candidate && codesMatch(candidate.documentCodes, documentId)) marker = candidate;
	}
	const claims = documentClaims(entries, scope, documentId, entries.length);
	const refused = refusedOperations(entries, scope, documentId);
	const last = claims.at(-1);
	return {
		openOperationIds: marker ? marker.openOperationCodes.map(fromCodes) : [],
		replaceNext: marker?.replaceNext ?? false,
		lastOperationId: last ? fromCodes(last.operationCodes) : "",
		written: claims.some(claim => !refused.has(fromCodes(claim.operationCodes))),
	};
}

/**
 * The text of a write of `documentId` claimed at index `before` with its own `parts`: a replace
 * sends the joined parts of each earlier claim of the document that the bank did not refuse, in
 * file order, then its own; an append sends its own joined parts. The claim's operation id is made
 * from this text, and its send sends it.
 */
export function appendRequestText(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
	replace: boolean,
	parts: readonly string[],
	before: number = entries.length,
): string {
	if (!replace) return parts.join("");
	return [...keptClaims(entries, scope, documentId, before).map(claim => claim.parts.join("")), parts.join("")]
		.filter(text => text !== "")
		.join(CLAIM_SEPARATOR);
}

/**
 * The entities a write of `documentId` claimed at index `before` carries: those of each earlier
 * claim of the document that the bank did not refuse, then `ownEntities`, without repeats.
 * Hindsight keeps a document's entities from its last write, so each write names them all.
 */
export function appendDocumentEntities(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
	ownEntities: readonly RetainEntity[],
	before: number = entries.length,
): RetainEntity[] {
	const seen = new Set<string>();
	const entities: RetainEntity[] = [];
	for (const entity of [
		...keptClaims(entries, scope, documentId, before).flatMap(claim => claim.entities),
		...ownEntities,
	]) {
		const key = `${entity.type}\n${entity.text}`;
		if (seen.has(key)) continue;
		seen.add(key);
		entities.push({ text: entity.text, type: entity.type });
	}
	return entities;
}

/**
 * The entries the next append retain to `scope` sends: each one after the position. Without a
 * position, the last `everyNTurns` user turns, or the whole session when it holds no more user
 * turns than that; only those entries are read. `retainOverlapTurns` does not apply: a window
 * holds only what no claim of the document holds.
 */
export function nextAppendWindow(
	entries: readonly SessionEntry[],
	scope: string,
	everyNTurns: number,
	options: AppendExtractOptions,
): AppendEntryRecord[] {
	const position = retainedPosition(entries, scope);
	if (position.index !== -1 || position.start) return extractAppendRecords(entries, position.index + 1, options);
	// No turn to send for a count that is not positive, `NaN` included.
	if (!(everyNTurns > 0)) return [];
	let start = entries.length;
	let seen = 0;
	for (let index = entries.length - 1; index >= 0; index--) {
		if (!isUserTurn(entries[index])) continue;
		// A user turn before the last `everyNTurns`: the window starts at the oldest of those. Tool
		// results are still read from the session's start, so a call before the window finds its result.
		if (seen >= everyNTurns) return extractAppendRecords(entries, start, options, 0);
		seen++;
		start = index;
	}
	return extractAppendRecords(entries, 0, options);
}
