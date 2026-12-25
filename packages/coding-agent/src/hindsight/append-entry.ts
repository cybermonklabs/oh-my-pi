/**
 * The session-file records of the append mode (`hindsight.retainMode: append`): one Hindsight
 * document for each session and scope, appended to.
 *
 * Before each write the client appends a claim (`hindsight_append_pending`): the window's first
 * entry (when the write adds a window) and last entry, its own transcript in parts, the document
 * and operation ids, whether the write replaces the document, and the metadata and entities it is
 * sent with. Once the bank answers, a marker (`hindsight_append`) names the window's last entry,
 * which is the scope's position (shared with `last-turn` markers, `retain-entry.ts`), the
 * document's last operation, the operations that no read has shown final yet, whether the bank
 * may lack an earlier write, and whether the bank refused the write (storing the window's first
 * entry when it did). A claim with no marker of its scope after it is unfinished: the next retain
 * sends it again, the same request, under its own operation id.
 *
 * A write's text is built from the claims, never from the entries. A replace sends the joined
 * parts of every earlier claim of the document that is not passed over ({@link documentLedger}),
 * followed by its own. An append sends its own parts, after those of each earlier claim it
 * carries: the claims whose operations the bank did not complete. Every field that a reader
 * matches on or makes an id from is a number, a boolean or a list of UTF-16 code units.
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

/** Separates the claims' texts in a write, as Hindsight joins an append to the stored text. */
const CLAIM_SEPARATOR = "\n";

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
	/** UTF-16 code units of the window's first entry id; omitted when the write adds no window and on older records. */
	firstEntryCodes?: number[];
	/** Operation ids of the earlier claims whose parts this append sends again, in file order. */
	carryCodes?: number[][];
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
	/** The bank may lack an earlier write: the next write sends again what it did not complete. */
	replaceNext: boolean;
	/** The bank refused the write of the claim that `lastOperationCodes` names. */
	refused: boolean;
	/**
	 * On a `refused` marker: the refusal passes the claim's own window over. An earlier client's
	 * markers lack it, and its refused replace passed nothing over ({@link documentLedger}).
	 */
	passedOver?: true;
	/**
	 * On a `refused` marker: the refused write was the last try for what it held of earlier claims, a
	 * carry with no window of its own or a replace on a bank that keeps no document text. Those claims
	 * are passed over for good ({@link documentLedger}).
	 */
	gaveUp?: true;
	/** UTF-16 code units of the refused window's first entry id; omitted on accepted markers and older records. */
	firstEntryCodes?: number[];
	/**
	 * The retain that wrote this marker does not write the document itself (a whole-file copy, its
	 * parent's), and the bank has not completed the document's writes: each retain tries the repair
	 * again until a later marker of the document says otherwise by leaving this out.
	 */
	repairPending?: true;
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
		(!("firstEntryCodes" in data) || isCodes(data.firstEntryCodes)) &&
		(!("carryCodes" in data) || (Array.isArray(data.carryCodes) && data.carryCodes.every(isCodes)))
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
		(!("passedOver" in data) || data.passedOver === true) &&
		(!("gaveUp" in data) || data.gaveUp === true) &&
		(!("firstEntryCodes" in data) || isCodes(data.firstEntryCodes)) &&
		(!("repairPending" in data) || data.repairPending === true)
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
	/** The bank may lack an earlier write of the document. */
	replaceNext: boolean;
	/** The last operation id sent for the document, refused and failed ones included; "" before the first. */
	lastOperationId: string;
	/** A claim of the document that the bank did not refuse exists, so a later write may append. */
	written: boolean;
	/** The document's newest marker says that this file still has its repair to do. */
	repairPending: boolean;
}

/** The `refused` marker of `scope` for each write of `documentId` that the bank refused, by operation id. */
function refusalMarkers(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
): Map<string, HindsightAppendEntryData> {
	const refusals = new Map<string, HindsightAppendEntryData>();
	for (const entry of entries) {
		const marker = appendMarkerOf(entry, scope);
		if (marker?.refused && codesMatch(marker.documentCodes, documentId)) {
			refusals.set(fromCodes(marker.lastOperationCodes), marker);
		}
	}
	return refusals;
}

/** The claims of `documentId` before index `before`, in file order. */
export function documentClaims(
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

/** A claim as a repair reads it: what the outcome of its operation says about the document. */
export interface AppendRepairClaim {
	operationId: string;
	replace: boolean;
	/** Neither a replace nor a carry: claimed only once every write before it was known stored or passed over. */
	plain: boolean;
	/** The earlier claims whose text this write holds, stored or lost with it. */
	holds: string[];
	/** An earlier client's refused replace that no write has held since. */
	owed: boolean;
}

/**
 * The claims of `documentId` before index `before`: `kept`, those whose text the document is to
 * hold, and `repair`, the same claims as a repair reads them.
 *
 * A refused write's claim is passed over, but for one: an earlier client's replace, which that
 * client passed over too (its marker has no `passedOver`). The bank refused the whole document
 * there, not the claim's window, so the window stays owed until a write holds it. A write refused
 * as the last try (`gaveUp`) passes over what it held too, so no later write sends it: every claim
 * it carried, or for a replace each such earlier replace that no write has held since.
 */
function documentLedger(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
	before: number,
): { kept: HindsightAppendPendingEntryData[]; repair: AppendRepairClaim[] } {
	const refusals = refusalMarkers(entries, scope, documentId);
	const claims = documentClaims(entries, scope, documentId, before);
	const passedOver = new Set<string>();
	const earlierRefused: string[] = [];
	const unheld = new Set<string>();
	const repair: AppendRepairClaim[] = [];
	for (const claim of claims) {
		const operationId = fromCodes(claim.operationCodes);
		const refusal = refusals.get(operationId);
		const holds = claim.replace
			? earlierRefused.filter(id => !passedOver.has(id))
			: (claim.carryCodes?.map(fromCodes) ?? []);
		if (refusal && (refusal.passedOver || !claim.replace)) {
			passedOver.add(operationId);
			if (refusal.gaveUp) {
				for (const held of holds) if (unheld.delete(held) || !claim.replace) passedOver.add(held);
			}
			continue;
		}
		if (refusal) {
			earlierRefused.push(operationId);
			unheld.add(operationId);
		} else {
			for (const held of holds) unheld.delete(held);
		}
		const plain = !claim.replace && claim.carryCodes === undefined;
		repair.push({ operationId, replace: claim.replace, plain, holds, owed: false });
	}
	for (const claim of repair) claim.owed = unheld.has(claim.operationId);
	return {
		kept: claims.filter(claim => !passedOver.has(fromCodes(claim.operationCodes))),
		repair: repair.filter(claim => !passedOver.has(claim.operationId)),
	};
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
	const { kept, repair } = documentLedger(entries, scope, documentId, entries.length);
	const last = documentClaims(entries, scope, documentId, entries.length).at(-1);
	return {
		openOperationIds: marker ? marker.openOperationCodes.map(fromCodes) : [],
		replaceNext: (marker?.replaceNext ?? false) || repair.some(claim => claim.owed),
		lastOperationId: last ? fromCodes(last.operationCodes) : "",
		written: kept.length > 0,
		repairPending: marker?.repairPending ?? false,
	};
}

/** The documents whose newest marker of `scope` says that this file still has their repair to do. */
export function pendingRepairDocuments(entries: readonly SessionEntry[], scope: string): string[] {
	const seen = new Set<string>();
	const pending: string[] = [];
	for (let index = entries.length - 1; index >= 0; index--) {
		const marker = appendMarkerOf(entries[index], scope);
		if (!marker) continue;
		const documentId = fromCodes(marker.documentCodes);
		if (seen.has(documentId)) continue;
		seen.add(documentId);
		if (marker.repairPending) pending.push(documentId);
	}
	return pending;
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

/** The claims of `documentId` before index `before` as a repair reads them, in file order. */
export function appendRepairClaims(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
	before: number = entries.length,
): AppendRepairClaim[] {
	return documentLedger(entries, scope, documentId, before).repair;
}

/**
 * The text of a write of `documentId` claimed at index `before` with its own `parts`. A replace
 * sends the joined parts of each earlier claim that is not passed over, an append those of
 * each earlier claim whose operation id `carry` names; both then send `parts`. The claim's
 * operation id is made from this text, and its send sends it.
 */
export function appendRequestText(
	entries: readonly SessionEntry[],
	scope: string,
	documentId: string,
	replace: boolean,
	parts: readonly string[],
	before: number = entries.length,
	carry: readonly string[] = [],
): string {
	const carried = new Set(carry);
	const earlier = documentLedger(entries, scope, documentId, before).kept.filter(
		claim => replace || carried.has(fromCodes(claim.operationCodes)),
	);
	return [...earlier.map(claim => joinParts(claim.parts)), joinParts(parts)]
		.filter(text => text !== "")
		.join(CLAIM_SEPARATOR);
}

/**
 * The entities a write of `documentId` claimed at index `before` carries: those of each earlier
 * claim of the document that is not passed over, then `ownEntities`, without repeats.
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
		...documentLedger(entries, scope, documentId, before).kept.flatMap(claim => claim.entities),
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
