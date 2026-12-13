/**
 * The session-file records of the append mode (`hindsight.retainMode: append`): one Hindsight
 * document for each session and scope, appended to.
 *
 * Before each write the client appends a claim (`hindsight_append_pending`): the window's first
 * entry (when the write adds a window) and last entry, its own transcript in parts, the document
 * and operation ids, whether the write replaces the document, and the metadata and entities it is
 * sent with. Once the bank answers, a marker (`hindsight_append`) names the window's last entry,
 * which is the scope's position (shared with `last-turn` markers, `retain-entry.ts`), the
 * document's last operation, the operations that no read has shown final yet, whether the next
 * write must send the document whole, and whether the bank refused the write (storing the
 * window's first entry when it did). A claim with no marker of its scope after it is unfinished:
 * the next retain sends it again, the same request, under its own operation id.
 *
 * A replace is built from the claims, never from the entries: the joined parts of every earlier
 * claim of the document that the bank did not refuse, followed by its own. Every field that a
 * reader matches on or makes an id from is a number, a boolean or a list of UTF-16 code units.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import type { RetainEntity, UpdateMode } from "./client";
import { codesMatch, fromCodes, isCodes, isFiniteNumber, isStrings, joinParts, retainedPosition } from "./retain-entry";
import { type AppendEntryRecord, type AppendExtractOptions, extractAppendRecords, isUserTurn } from "./transcript";

export const HINDSIGHT_APPEND_ENTRY_TYPE = "hindsight_append";

export const HINDSIGHT_APPEND_PENDING_ENTRY_TYPE = "hindsight_append_pending";

/** Namespace of the append mode's operation ids (UUID v5). */
const OPERATION_ID_NAMESPACE = "3d6a8f52-1c4e-4b7a-9e2d-5f0c8b1a7e64";

/** Separates the claims' texts in a replace, as a transcript separates its messages. */
const CLAIM_SEPARATOR = "\n\n";

/** The entity type of a file that a window's tool actions changed or read. */
export const FILE_ENTITY_TYPE = "file";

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
	/**
	 * This window's entities and, on a replace, the files of each earlier window that no completed
	 * write secured: Hindsight attaches them to each fact it extracts from this write.
	 */
	entities: RetainEntity[];
	/** UTF-16 code units of the window's first entry id; omitted when the write adds no window and on older records. */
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
	/** UTF-16 code units of the refused window's first entry id; omitted on accepted markers and older records. */
	firstEntryCodes?: number[];
	/**
	 * Operation ids that ended without their write applied: a read showed them lost, or the bank
	 * answered 409, which writes nothing. Omitted when none and on older records.
	 */
	lostOperationCodes?: number[][];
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

export function isHindsightAppendPendingEntryData(data: unknown): data is HindsightAppendPendingEntryData {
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

export function isHindsightAppendEntryData(data: unknown): data is HindsightAppendEntryData {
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
		(!("firstEntryCodes" in data) || isCodes(data.firstEntryCodes)) &&
		(!("lostOperationCodes" in data) ||
			(Array.isArray(data.lostOperationCodes) && data.lostOperationCodes.every(isCodes)))
	);
}

/** The data of `entry` when it is an append marker of `scope`. */
export function appendMarkerOf(entry: SessionEntry, scope: string): HindsightAppendEntryData | undefined {
	if (entry.type !== "custom" || entry.customType !== HINDSIGHT_APPEND_ENTRY_TYPE) return undefined;
	const data = entry.data;
	return isHindsightAppendEntryData(data) && codesMatch(data.scopeCodes, scope) ? data : undefined;
}

/** The data of `entry` when it is an append claim of `scope`. */
export function appendClaimOf(entry: SessionEntry, scope: string): HindsightAppendPendingEntryData | undefined {
	if (entry.type !== "custom" || entry.customType !== HINDSIGHT_APPEND_PENDING_ENTRY_TYPE) return undefined;
	const data = entry.data;
	return isHindsightAppendPendingEntryData(data) && codesMatch(data.scopeCodes, scope) ? data : undefined;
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

/** The operation ids of `documentId` that a marker of `scope` records as lost. */
function lostOperations(entries: readonly SessionEntry[], scope: string, documentId: string): Set<string> {
	const lost = new Set<string>();
	for (const entry of entries) {
		const marker = appendMarkerOf(entry, scope);
		if (marker?.lostOperationCodes && codesMatch(marker.documentCodes, documentId)) {
			for (const codes of marker.lostOperationCodes) lost.add(fromCodes(codes));
		}
	}
	return lost;
}

/**
 * The file entities, each once, of each window of `documentId` whose text no completed write
 * secured: a claim whose operation ended lost, unless a later replace that was not lost carried
 * its text. A failed operation may have stored part of its text, and the replace that sends it
 * again is the write whose facts the files must reach.
 */
export function unsecuredWindowFiles(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
): RetainEntity[] {
	const lost = lostOperations(entries, scope, documentId);
	let files: RetainEntity[] = [];
	for (const claim of keptClaims(entries, scope, documentId, entries.length)) {
		if (!lost.has(fromCodes(claim.operationCodes))) {
			if (claim.replace) files = [];
			continue;
		}
		files.push(...claim.entities.filter(entity => entity.type === FILE_ENTITY_TYPE));
	}
	return distinctEntities(files);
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

/** The append claim `record` (`findUnfinishedRecord`) as a retain sends it again. */
export function unfinishedAppendOf(
	entries: readonly SessionEntry[],
	record: { data: HindsightAppendPendingEntryData; index: number; lastIndex: number },
): UnfinishedAppend {
	return {
		data: record.data,
		entryId: entries[record.index].id,
		lastEntryId: entries[record.lastIndex].id,
		documentId: fromCodes(record.data.documentCodes),
		operationId: fromCodes(record.data.operationCodes),
	};
}

/**
 * The text of a replace of `documentId` claimed at index `before`: the joined parts of each
 * earlier claim of the document that the bank did not refuse, in file order, then `ownParts`.
 */
function appendDocumentText(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
	ownParts: readonly string[],
	before: number,
): string {
	return [...keptClaims(entries, scope, documentId, before).map(claim => joinParts(claim.parts)), joinParts(ownParts)]
		.filter(text => text !== "")
		.join(CLAIM_SEPARATOR);
}

/**
 * The text of a write of `documentId` claimed at index `before` with its own `parts`: a replace
 * sends {@link appendDocumentText}, an append its own joined parts. The claim's operation id is
 * made from this text, and its send sends it.
 */
export function appendRequestText(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
	replace: boolean,
	parts: readonly string[],
	before: number = entries.length,
): string {
	return replace ? appendDocumentText(entries, scope, documentId, parts, before) : joinParts(parts);
}

/** `entities` with each type and text once, in first-seen order. */
export function distinctEntities(entities: readonly RetainEntity[]): RetainEntity[] {
	const seen = new Set<string>();
	const distinct: RetainEntity[] = [];
	for (const entity of entities) {
		const key = `${entity.type}\n${entity.text}`;
		if (seen.has(key)) continue;
		seen.add(key);
		distinct.push({ text: entity.text, type: entity.type });
	}
	return distinct;
}

/**
 * The entries the next append retain to `scope` sends: each one after the position. Without a
 * position, the last `everyNTurns` user turns, or the whole session when it holds no more user
 * turns than that, as `last-turn`'s first window; only those entries are read. `retainOverlapTurns`
 * does not apply: a window holds only what no claim of the document holds.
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
		// results are still read from the session's start, as a whole-session read reads them.
		if (seen >= everyNTurns) return extractAppendRecords(entries, start, options, 0);
		seen++;
		start = index;
	}
	return extractAppendRecords(entries, 0, options);
}
