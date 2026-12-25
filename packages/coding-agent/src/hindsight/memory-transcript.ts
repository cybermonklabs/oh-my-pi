/**
 * The memory backends' readers of a session's transcript as one reducer: Hindsight's retain position, pending records,
 * next windows and append documents, the count of user turns, and the messages of a recall query. Its state is the
 * transcript as those readers read it (each message whole, each Hindsight record whole, any other entry by its id
 * only), and a read runs the readers themselves over it.
 *
 * A record stores it bounded by a size that does not follow the session's length: the Hindsight records each scope's
 * position, unfinished record and markers need, without the text they send; the entries those records name while
 * they are held, and the newest message and newest user and assistant message with text, where a window that ends now
 * ends, by position; the newest user turns the configured windows count back to, by position; and a summary of each
 * append document. `step` decides what a bound keeps, so a fold from every entry and one on the previous record bound
 * to the same state. A read whose window reaches before the cut takes every stored line from the window's start (a
 * scope's position entry, a kept user turn, or for a replace a document's first claim) to the cut, through the
 * caller's {@link SessionEntryStreamReader}, keeping of each line only what the window's readers read; the pending
 * record and entity union it names it reads by id through its {@link SessionEntryReader}. A read whose window starts
 * at an entry the bound did not keep throws {@link SessionHistoryNotLoadedError} past the bound (`pastReducerBound`),
 * and so does one whose reader does not give the entries as the record names them.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { messageEstimateVersion } from "@oh-my-pi/pi-agent-core/compaction";
import { isRecord, logger, stableStringifyJson, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { entryPatchesOf, isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import { runToCompletion } from "@oh-my-pi/pi-utils/event-loop-slice";
import { isSettingsInitialized, Settings } from "../config/settings";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { cfgMnemopiRecallContextTurns, cfgMnemopiRetainEveryNTurns } from "../mnemopi/settings";
import { isColdMessage } from "../session/cold-message";
import { sanitizeRehydratedOpenAIResponsesAssistantMessage } from "../session/messages";
import type { ResumeRecord, SessionEntry, SessionMessageEntry } from "../session/session-entries";
import {
	addStoredLineTerm,
	coalesceStoredSessionLines,
	rememberStoredSessionLine,
	STORED_LINE_PROOF_MODULUS,
	type StoredSessionLine,
	storedSessionLine,
} from "../session/session-entry-ranges";
import type { FenceAnswerOwner } from "../session/session-history-error";
import type { SessionManager } from "../session/session-manager";
import {
	decodeReducerState,
	encodeReducerState,
	pastReducerBound,
	positionOf,
	type SessionEntryReader,
	type SessionEntryStreamReader,
	type SessionReducer,
	type SessionReducerStream,
	type SessionReducerWindowCache,
	type SessionReducerWindowPlan,
	unmatchedReducerBody,
} from "../session/session-reducers";
import { toolResultPruneTargets } from "../session/tool-result-prunes";
import {
	type AppendDocumentState,
	appendClaimCount,
	appendClaimOf,
	appendDocumentEntities,
	appendRequestText,
	findAppendState,
	HINDSIGHT_APPEND_ENTRY_TYPE,
	HINDSIGHT_APPEND_PENDING_ENTRY_TYPE,
	type HindsightAppendEntryData,
	type HindsightAppendPendingEntryData,
	isHindsightAppendEntryData,
	isHindsightAppendPendingEntryData,
	nextAppendWindow,
	type UnfinishedAppend,
	uniqueEntities,
	unfinishedAppendOf,
} from "./append-entry";
import type { RetainEntity } from "./client";
import { type HindsightMessage, sliceLastTurnsByUserBoundary } from "./content";
import {
	codesMatch,
	findUnfinishedRecord,
	fromCodes,
	HINDSIGHT_RETAIN_ENTRY_TYPE,
	HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE,
	isCodes,
	markerPosition,
	newestPendingRecord,
	nextDocumentTime,
	nextRetainWindow,
	type PendingRecord,
	pendingRecordOf,
	type RetainWindow,
	type RetainWindowOptions,
	retainedPosition,
	retainScopes,
	toCodes,
	type UnfinishedRetain,
	unfinishedRetainOf,
} from "./retain-entry";
import {
	cfgHindsightRecallContextTurns,
	cfgHindsightRetainEveryNTurns,
	cfgHindsightRetainOverlapTurns,
} from "./settings";
import {
	type AppendEntryRecord,
	type AppendExtractOptions,
	appendEntryPart,
	extractMessagesFrom,
	isUserTurn,
	messageEntryAt,
	rememberAppendEntryPart,
} from "./transcript";

/** The settings the windows a bounded state keeps read: they are part of the reducers' digest. */
export interface MemoryTranscriptSettings {
	/** `hindsight.retainEveryNTurns`: the turns of a first retain and a forced one. */
	everyNTurns: number;
	/** `hindsight.retainOverlapTurns`: the turns a retain sends again from before its position. */
	overlapTurns: number;
	/**
	 * The turns a recall query reads: the active backend's own recall context turns. None for Hindsight's 1 or less,
	 * whose query is the newest prompt alone, and none for a backend that recalls no transcript.
	 */
	recallTurns: number;
	mnemopiEnabled: boolean;
	mnemopiEveryNTurns: number;
}

/** {@link MemoryTranscriptSettings} by this thread's settings; with settings nobody loaded, the defaults. */
export function memoryTranscriptSettings(): MemoryTranscriptSettings {
	if (!isSettingsInitialized()) {
		return {
			everyNTurns: cfgHindsightRetainEveryNTurns.default,
			overlapTurns: cfgHindsightRetainOverlapTurns.default,
			recallTurns: 0,
			mnemopiEnabled: false,
			mnemopiEveryNTurns: cfgMnemopiRetainEveryNTurns.default,
		};
	}
	const settings = Settings.instance;
	const backend = cfgMemoryBackend.get(settings);
	const hindsightRecall = cfgHindsightRecallContextTurns.get(settings);
	return {
		everyNTurns: cfgHindsightRetainEveryNTurns.get(settings),
		overlapTurns: cfgHindsightRetainOverlapTurns.get(settings),
		recallTurns:
			backend === "mnemopi"
				? cfgMnemopiRecallContextTurns.get(settings)
				: backend === "hindsight" && hindsightRecall > 1
					? hindsightRecall
					: 0,
		mnemopiEnabled: backend === "mnemopi",
		mnemopiEveryNTurns: cfgMnemopiRetainEveryNTurns.get(settings),
	};
}

const HINDSIGHT_TYPES: ReadonlySet<string> = new Set([
	HINDSIGHT_RETAIN_ENTRY_TYPE,
	HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE,
	HINDSIGHT_APPEND_ENTRY_TYPE,
	HINDSIGHT_APPEND_PENDING_ENTRY_TYPE,
]);

export const MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE = "mnemopi_retain_cursor";
/**
 * The user turns, in retain cadences (`mnemopiEveryNTurns`), a record keeps the positions of for the next Mnemopi
 * retain: the newest two cadences, whatever the cursors say. A retain on cadence reads one cadence of turns, and each
 * failed retain before it one turn more, so this serves a retain up to a cadence late. A retain that waited longer
 * (no cursor yet with `autoRetain` off, or a store that keeps failing) reads its window in full.
 */
const MNEMOPI_KEPT_RETAIN_CADENCES = 2;
/**
 * The most stored bytes a memory read takes at once: the lines it reads by id together, and each window of the lines
 * it streams. The native size cases retain several MiB; 16 MiB leaves room for their pending requests.
 */
export const MEMORY_TRANSCRIPT_RANGE_LIMIT = 16 * 1024 * 1024;
/** Coalesce adjacent named lines only, not unrelated history between them. */
export const MEMORY_TRANSCRIPT_RANGE_GAP = 0;
/**
 * Why a read refuses the first append of a scope with no position: a whole read reads its window's tool results from
 * the session's start. The operation reads the whole transcript once, and its append gives the scope a position.
 */
export const MEMORY_FIRST_APPEND = "a first append, whose tool results reach back to the session's start";
/**
 * Why a read refuses an append document's entities where a marker without an entity union (a session written before
 * markers carried one) settled a claim the newest union does not cover: a one-time whole read for such a session.
 */
export const MEMORY_ENTITIES_UNSETTLED = "an append document's entities that a marker without their union settled";
/** Why a read refuses an append document's entities after a marker refused a claim an entity union already covers. */
export const MEMORY_ENTITIES_REFUSED = "an append document's entities after a refusal of a claim a union covers";
/** Why a read refuses the entities of a document's claims before a claim its newest entity union covers. */
export const MEMORY_ENTITIES_BEFORE_UNION = "an append document's entities before the claims its union covers";
/**
 * Why a read refuses an append document's summary while a claim of an operation that is not among its kept refused
 * operations, and that the filter of those that left them may hold, is pending ({@link PendingClaim.unsure}): whether
 * the document holds a written claim where only such claims say so, and the entities of claims after its union.
 */
export const MEMORY_REFUSED_DROPPED = "an append document's operation that a dropped refusal may name";
/**
 * Why a read refuses an append document's summary after a marker accepted an {@link PendingClaim.unsure} claim
 * ({@link MemoryDocument.refusedUnsure}): whether the document holds a written claim where only that acceptance says
 * so, and its entities while no newer union covers a later claim.
 */
export const MEMORY_ACCEPTED_UNSURE = "an append document's accepted claim that a dropped refusal may name";

/**
 * How many of a document's refused operation ids a state keeps by id, by last touch (a refusal of one, or a claim of
 * one): the step that touches one more moves the oldest into a filter ({@link MemoryDocument.refusedDropped}).
 */
const KEPT_REFUSED = 16;
/** Bits of {@link MemoryDocument.refusedDropped}: 4 KiB. */
const REFUSED_DROPPED_BITS = 32_768;
/** The bits each operation id sets in {@link MemoryDocument.refusedDropped}. */
const REFUSED_DROPPED_HASHES = 7;

/** The {@link REFUSED_DROPPED_HASHES} bits of `operation`: 16-bit words of its SHA-256, each below the filter's size. */
function refusedBits(operation: string): number[] {
	const digest = new Uint8Array(new Bun.CryptoHasher("sha256").update(operation).digest());
	const bits: number[] = [];
	for (let index = 0; index < REFUSED_DROPPED_HASHES; index++) {
		bits.push(((digest[index * 2]! << 8) | digest[index * 2 + 1]!) % REFUSED_DROPPED_BITS);
	}
	return bits;
}

/** Whether `document`'s filter of dropped refused operations may hold `operation`: false where it has no filter. */
function mayHaveDroppedRefusal(document: MemoryDocument, operation: string): boolean {
	if (document.refusedDropped === undefined) return false;
	const filter = Buffer.from(document.refusedDropped, "base64");
	return refusedBits(operation).every(bit => (filter[bit >> 3]! & (1 << (bit & 7))) !== 0);
}

/**
 * A refusal of `operation`, or a claim of it while it is refused, touches it: it moves to the end of
 * {@link MemoryDocument.refused}, and the oldest past {@link KEPT_REFUSED} goes into the filter in the same step, so a
 * fold from every entry and one on a bounded state keep the same ids.
 */
function touchRefused(document: MemoryDocument, operation: string): void {
	const at = document.refused.indexOf(operation);
	if (at !== -1) document.refused.splice(at, 1);
	document.refused.push(operation);
	if (document.refused.length <= KEPT_REFUSED) return;
	const filter =
		document.refusedDropped === undefined
			? new Uint8Array(REFUSED_DROPPED_BITS / 8)
			: new Uint8Array(Buffer.from(document.refusedDropped, "base64"));
	for (const dropped of document.refused.splice(0, document.refused.length - KEPT_REFUSED)) {
		for (const bit of refusedBits(dropped)) filter[bit >> 3]! |= 1 << (bit & 7);
	}
	document.refusedDropped = Buffer.from(filter).toString("base64");
}

export interface MemoryTranscriptItem {
	order: number;
	line?: StoredSessionLine;
	/** Hash of the effective memory body of an entry a read reads by id, not its serialized line. */
	digest?: string;
	/**
	 * The proof of the stored lines from this entry's line to {@link MemoryTranscriptState.proofEnd}: the sum of their
	 * terms (`storedLineTerm`), which a stream from it checks the lines it reads against.
	 */
	proof?: number;
}

interface MemoryMutation {
	id: string;
	customType: string;
	targets: string[];
	/** It names an entry the file did not hold before it: a stream that holds that entry applies it from here. */
	forward?: true;
}

/** A claim of an append document that no marker named yet. */
interface PendingClaim {
	id: string;
	/** Its number among the document's claims, the first 1. */
	claim: number;
	operation: string;
	entities: RetainEntity[];
	/**
	 * Its operation is not in {@link MemoryDocument.refused} and the filter of those that left it may hold it: a full
	 * read may count the claim as refused. Every fold marks it alike, from the same filter; a refusal that settles it
	 * leaves the summary as a full read counts it.
	 */
	unsure?: true;
}

/**
 * What a read needs of one append document of one scope, folded from its claims and markers as they come, so that a
 * bounded state holds none of them: `findAppendState` and, from the newest entity union, `appendDocumentEntities`.
 */
interface MemoryDocument {
	scope: string;
	documentId: string;
	/** Its claims so far, refused ones included. */
	claims: number;
	/** Its first claim: a replace reads every claim from that claim's stored line on. */
	first?: string;
	/** Its newest claim, and that claim's operation id. */
	last?: string;
	lastOperation: string;
	/** The newest marker's open operation ids, and whether it says the next write replaces. */
	openOperations: string[];
	replaceNext: boolean;
	/**
	 * The newest {@link KEPT_REFUSED} operation ids a marker refused, by last touch ({@link touchRefused}). A claim of a
	 * refused operation counts as refused.
	 */
	refused: string[];
	/** A Bloom filter, base64, of the refused operation ids that left {@link refused}. */
	refusedDropped?: string;
	/**
	 * The newest claim a marker accepted while it was {@link PendingClaim.unsure}: a full read may count it as refused,
	 * so its own marker's entity union may hold entities a full read leaves out. A union that covers a later claim, which
	 * a writer computes as a full read does, ends it.
	 */
	refusedUnsure?: number;
	/** A marker that refused none of them settled one of its claims; unsure once a refusal named a settled one. */
	accepted: boolean;
	acceptedUnsure: boolean;
	pending: PendingClaim[];
	/** The marker whose entity union covers the most claims, and how many it covers. */
	union?: { id: string; claims: number };
	/** The newest claim that a marker without an entity union settled past the union: 0 for none. */
	unsettled: number;
	/** The claims an entity union covers that a later refusal may have taken out: 0 for none. */
	refusedCovered: number;
}

/**
 * One Hindsight scope's newest marker and newest pending record, and the entry each names where that entry was held
 * when the record came ({@link heldEntry}). Every bound keeps the held entries, so a record that names one finds it in
 * every fold. A record that names any other entry leaves its field out: the scope's position (or pending entry) is
 * unknown, no bound keeps the entry, and a bounded read of the scope throws past the bound.
 */
interface MemoryScope {
	/** The scope as UTF-16 code units, as its records name it: a masked store rewrites strings, never code units. */
	scopeCodes: number[];
	marker?: string;
	/** The entry {@link marker} names; "" for a start marker. */
	position?: string;
	/** The newest pending record of either mode. */
	pending?: string;
	/** The entry {@link pending} names as its window's last. */
	pendingEntry?: string;
}

/** State of {@link memoryTranscriptReducer}. */
export interface MemoryTranscriptState {
	/**
	 * Every entry of the file in order, a message or a Hindsight record whole and any other entry as a position; a
	 * bounded state's first {@link frames} entries are those it kept from before its cut ({@link frameOf}).
	 */
	journal: SessionEntry[];
	/** File-order ordinals parallel to journal, retained across composed records. */
	orders: number[];
	nextOrder: number;
	/** How many entries from the journal's start a record stored without their bodies; 0 for a fold from `init()`. */
	frames: number;
	/** A bounded state's cut: the file order of the first entry after the entries it bounded. */
	cutOrder?: number;
	/** The user turns before the cut. */
	userTurnsBefore: number;
	/** The newest document time a dropped record held. */
	documentTimeBefore?: number;
	/** The newest user turns before the cut, oldest first, by id: where a window counted in user turns starts. */
	userTurnIds: string[];
	/**
	 * A bounded state's first message entry before the cut, by id: where a window counted in more user turns than the
	 * session holds starts, since such a window reads every message from the session's start.
	 */
	firstMessage?: string;
	/** The newest user or assistant message: the last entry of an append window that ends now. */
	newestMessage?: string;
	/**
	 * The newest user message and the newest assistant message whose text holds a letter or a digit: the last entry of
	 * a `last-turn` window that ends now, which a newer message without text does not end.
	 */
	newestText: { user?: string; assistant?: string };
	/** Each Hindsight scope a record names, in the order of its first record. */
	scopes: MemoryScope[];
	/** The order and stored line of each entry a bounded read starts a stream at or reads by id. */
	items: Record<string, MemoryTranscriptItem>;
	/** The stored byte the items' proofs end at: where the line of the cut of the record that sealed them starts. */
	proofEnd?: number;
	mutations: MemoryMutation[];
	documents: MemoryDocument[];
	/** Persisted cursors are metadata only; runtime reads still restore the authoritative bank cursor. */
	mnemopiCursors: Record<string, number>;
}

/** What a read names: a Hindsight scope and the windows, document and recall turns it asks for. */
export interface MemoryTranscriptQuery {
	readonly scope?: string;
	readonly afterUserTurn?: number;
	readonly gate?: { readonly lastUserTurn: number; readonly everyNTurns: number; readonly forced?: boolean };
	readonly retain?: RetainWindowOptions;
	readonly append?: { readonly everyNTurns: number; readonly options: AppendExtractOptions };
	readonly documentId?: string;
	readonly documentRequest?: {
		readonly replace: boolean;
		readonly parts: readonly string[];
		readonly entities: readonly RetainEntity[];
		readonly before?: string;
	};
	/**
	 * Read only position/ownership metadata: the answer's {@link MemoryTranscriptAnswer.unfinished} holds none of the
	 * text the record sends (a retain's `transcriptParts`, a claim's `parts`, `metadata` and `entities` are empty), and
	 * the answer has no `unfinishedRetain` or `unfinishedAppend`.
	 */
	readonly metadataOnly?: boolean;
	readonly hasEntry?: string;
	readonly completing?: { readonly pendingEntryId: string; readonly lastEntryId: string };
	/**
	 * Loaded entries only, for validating and extending the full-session retention cache; never a full-transcript
	 * answer. `from` is the file order of the newest entry the cache covers and `id` that entry's id: the answer
	 * reaches back to it where the fold's tail starts after it and the caller holds the entries between
	 * ({@link residentEntries}).
	 */
	readonly residentTail?: { readonly from?: number; readonly id?: string };
	/** Ask for the document's text as its write sends it ({@link appendRequestText}); a replace reads every claim. */
	readonly documentText?: boolean;
	/** Ask for the entities the document's write carries ({@link appendDocumentEntities}). */
	readonly documentEntities?: boolean;
	readonly recallTurns?: number;
}

/** An unfinished record ({@link findUnfinishedRecord}) by entry ids. */
export type UnfinishedTranscriptRecord = PendingRecord & { entryId: string; lastEntryId: string };

/** What the transcript readers give for a {@link MemoryTranscriptQuery}. */
export interface MemoryTranscriptAnswer {
	/** `countUserTurns`. */
	userTurns: number;
	/** `nextDocumentTime` at the read's time. */
	documentTime: number;
	/** `retainedPosition` of the scope, by entry id. */
	retained?: { entryId: string | undefined; start: boolean };
	/** `findUnfinishedRecord` of the scope; without the text it sends for a `metadataOnly` query. */
	unfinished?: UnfinishedTranscriptRecord;
	unfinishedRetain?: UnfinishedRetain;
	unfinishedAppend?: UnfinishedAppend;
	/** `newestPendingRecord` of the scope. */
	newestPending?: string;
	/** `nextRetainWindow` of the scope. */
	retainWindow?: RetainWindow;
	/** `nextAppendWindow` of the scope, without positions. */
	appendWindow?: Omit<AppendEntryRecord, "index">[];
	/** `findAppendState` of the scope's document. */
	appendState?: AppendDocumentState;
	/** `appendRequestText` of the document's write. */
	documentText?: string;
	/** `appendDocumentEntities` of the document's write, with its own entities, and without them. */
	documentEntities?: RetainEntity[];
	documentPriorEntities?: RetainEntity[];
	/** The number among the document's claims of the claim the write is (`documentRequest.before`), or of a new one. */
	documentClaim?: number;
	hasEntry?: boolean;
	mayComplete?: boolean;
	/** The messages of the newest `recallTurns` user turns (`sliceLastTurnsByUserBoundary` of `extractMessages`). */
	recallMessages?: HindsightMessage[];
	/** {@link MemoryTranscriptQuery.residentTail}: entries in file order, the first of them at file order `from`. */
	residentTail?: { entries: SessionEntry[]; from: number };
}

function isHindsightRecord(entry: SessionEntry): boolean {
	return entry.type === "custom" && HINDSIGHT_TYPES.has(entry.customType);
}

/** `record` without the text it sends: a retain's transcript, and a claim's parts, metadata and entities. */
function withoutText(record: PendingRecord): PendingRecord {
	return record.kind === "retain"
		? { kind: "retain", data: { ...record.data, transcriptParts: [] } }
		: { kind: "append", data: { ...record.data, parts: [], metadata: {}, entities: [] } };
}

/**
 * `entry` as a stored state keeps it before its cut: a pending record of either mode without the text it sends
 * ({@link withoutText}) and an append marker without its entity union, which leaves each the record it was to every
 * reader that does not read that text; any other Hindsight record as it is; any other entry as its position.
 */
function frameOf(entry: SessionEntry): SessionEntry {
	if (!isHindsightRecord(entry) || entry.type !== "custom") return positionOf(entry);
	const pending =
		entry.customType === HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE ||
		entry.customType === HINDSIGHT_APPEND_PENDING_ENTRY_TYPE;
	if (!isRecord(entry.data) || !isCodes(entry.data.scopeCodes)) return pending ? positionOf(entry) : entry;
	if (entry.customType === HINDSIGHT_APPEND_ENTRY_TYPE) {
		const { entities: _entities, entityClaims: _claims, ...data } = entry.data;
		return { ...entry, data };
	}
	const record = pendingRecordOf(entry, fromCodes(entry.data.scopeCodes));
	if (record) return { ...entry, data: withoutText(record).data };
	return pending ? positionOf(entry) : entry;
}

/**
 * `entry`, a message, as a streamed read keeps it: a user message's text, a reply's text blocks, and with `options` (an
 * append window) a tool result too, each with what `extractAppendRecords` reads of its whole body
 * ({@link rememberAppendEntryPart}); any other message as its position, since no memory reader reads it.
 */
function slimMessage(entry: SessionEntry, options: AppendExtractOptions | undefined): SessionEntry {
	if (entry.type !== "message") return positionOf(entry);
	const { message } = entry;
	let slim: AgentMessage;
	if (message.role === "user") {
		const content =
			typeof message.content === "string" ? message.content : message.content.filter(block => block.type === "text");
		slim = { role: "user", content, timestamp: message.timestamp };
	} else if (message.role === "assistant") {
		slim = {
			role: "assistant",
			content: message.content.filter(block => block.type === "text"),
			api: message.api,
			provider: message.provider,
			model: message.model,
			usage: message.usage,
			stopReason: message.stopReason,
			timestamp: message.timestamp,
		};
	} else if (message.role === "toolResult" && options) {
		slim = {
			role: "toolResult",
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			content: [],
			isError: message.isError,
			timestamp: message.timestamp,
		};
	} else {
		return positionOf(entry);
	}
	const kept: SessionEntry = {
		type: "message",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
		message: slim,
	};
	if (options) rememberAppendEntryPart(kept, options, appendEntryPart(entry, options));
	return kept;
}

/** Canonical effective body: retain completion/error metadata, excluding usage completion and non-memory media. */
export function memoryTranscriptBodyDigest(entry: SessionEntry): string {
	let body: unknown;
	if (entry.type === "message") {
		const message = entry.message;
		if (message.role === "user") {
			body = {
				...message,
				content:
					typeof message.content === "string"
						? message.content
						: message.content.filter(block => block.type === "text"),
			};
		} else if (message.role === "assistant") {
			const { usage: _usage, content, ...metadata } = sanitizeRehydratedOpenAIResponsesAssistantMessage(message);
			body = { ...metadata, content: content.filter(block => block.type === "text" || block.type === "toolCall") };
		} else if (message.role === "toolResult") {
			body = { ...message, content: message.content.filter(block => block.type === "text") };
		}
	} else if (entry.type === "custom") {
		body = entry.data;
	}
	const payload = {
		type: entry.type,
		...(entry.type === "custom" && { customType: entry.customType }),
		timestamp: entry.timestamp,
		body,
	};
	let serialized: string;
	try {
		serialized = stableStringifyJson(payload);
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		const deep = stringifyDeepJson(payload);
		if (deep === undefined) throw new TypeError("A memory body is not JSON-serializable");
		serialized = deep;
	}
	return new Bun.CryptoHasher("sha256").update(serialized).digest("hex");
}

/** The ids each state's journal holds, kept beside it for `step` and reads, never stored. */
const journalIdSets = new WeakMap<MemoryTranscriptState, Set<string>>();

function journalIds(state: MemoryTranscriptState): Set<string> {
	let ids = journalIdSets.get(state);
	if (!ids) {
		ids = new Set(state.journal.map(entry => entry.id));
		journalIdSets.set(state, ids);
	}
	return ids;
}

function documentOf(state: MemoryTranscriptState, scope: string, documentId: string): MemoryDocument | undefined {
	return state.documents.find(document => document.scope === scope && document.documentId === documentId);
}

function newDocument(state: MemoryTranscriptState, scope: string, documentId: string): MemoryDocument {
	const document: MemoryDocument = {
		scope,
		documentId,
		claims: 0,
		lastOperation: "",
		openOperations: [],
		replaceNext: false,
		refused: [],
		accepted: false,
		acceptedUnsure: false,
		pending: [],
		unsettled: 0,
		refusedCovered: 0,
	};
	state.documents.push(document);
	return document;
}

function foldClaim(state: MemoryTranscriptState, id: string, data: HindsightAppendPendingEntryData): void {
	const scope = fromCodes(data.scopeCodes);
	const documentId = fromCodes(data.documentCodes);
	const document = documentOf(state, scope, documentId) ?? newDocument(state, scope, documentId);
	document.claims++;
	document.first ??= id;
	document.last = id;
	document.lastOperation = fromCodes(data.operationCodes);
	// A claim whose operation a marker refused already is refused too: no write of it counts.
	if (document.refused.includes(document.lastOperation)) {
		touchRefused(document, document.lastOperation);
		return;
	}
	document.pending.push({
		id,
		claim: document.claims,
		operation: document.lastOperation,
		entities: data.entities.map(({ text, type }) => ({ text, type })),
		...(mayHaveDroppedRefusal(document, document.lastOperation) && { unsure: true as const }),
	});
}

/**
 * A marker of an append document settles each pending claim of its operation: a refusal drops it, any other marker
 * keeps it, in the marker's entity union where the marker carries one. A refusal of a claim a union already covers,
 * or of an operation no pending claim has, may take entities out of that union: the union then answers no read until
 * a newer union covers that claim ({@link MemoryDocument.refusedCovered}).
 */
function foldMarker(state: MemoryTranscriptState, id: string, data: HindsightAppendEntryData): void {
	const scope = fromCodes(data.scopeCodes);
	const documentId = fromCodes(data.documentCodes);
	const document = documentOf(state, scope, documentId) ?? newDocument(state, scope, documentId);
	const operation = fromCodes(data.lastOperationCodes);
	const settled = document.pending.filter(claim => claim.operation === operation);
	document.pending = document.pending.filter(claim => claim.operation !== operation);
	const newest = settled.reduce((most, claim) => Math.max(most, claim.claim), 0);
	if (data.refused) {
		// A refusal of an operation the filter may hold needs no flag: the refusal it repeats settled each claim before
		// it, and this one settles each claim since, which its own step marked unsure.
		touchRefused(document, operation);
		if (settled.length === 0) {
			document.refusedCovered = Math.max(document.refusedCovered, document.claims);
			if (document.accepted) document.acceptedUnsure = true;
		} else if (document.union && newest <= document.union.claims) {
			document.refusedCovered = Math.max(document.refusedCovered, newest);
		}
	} else if (settled.length > 0) {
		if (settled.some(claim => !claim.unsure)) {
			document.accepted = true;
			document.acceptedUnsure = false;
		} else {
			// A full read may count every claim it settles as refused: written only where it was before.
			if (!document.accepted) document.acceptedUnsure = true;
			document.accepted = true;
		}
		if (data.entities === undefined && newest > (document.union?.claims ?? 0)) {
			document.unsettled = Math.max(document.unsettled, newest);
		}
	}
	if (data.entities !== undefined && data.entityClaims !== undefined) {
		if (!document.union || data.entityClaims >= document.union.claims) {
			document.union = { id, claims: data.entityClaims };
			if (document.unsettled <= data.entityClaims) document.unsettled = 0;
			if (document.refusedCovered <= data.entityClaims) document.refusedCovered = 0;
			if (document.refusedUnsure !== undefined && document.refusedUnsure < data.entityClaims) {
				delete document.refusedUnsure;
			}
		}
	}
	if (!data.refused) {
		const doubtful = settled.reduce((most, claim) => (claim.unsure ? Math.max(most, claim.claim) : most), 0);
		if (doubtful > 0) document.refusedUnsure = Math.max(document.refusedUnsure ?? 0, doubtful);
	}
	document.openOperations = data.openOperationCodes.map(fromCodes);
	document.replaceNext = data.replaceNext;
}

/**
 * Cold assistant message bodies {@link holdsText} read back from the cold store, and the JSON bytes of those messages:
 * what a fold from every entry pays for {@link MemoryTranscriptState.newestText}.
 */
export const memoryTranscriptTextReads = { bodies: 0, bytes: 0 };

/** Each assistant message's {@link holdsText} verdict, kept per message and estimate version as `isUserTurn` keeps it. */
const assistantTextVerdicts = new WeakMap<object, { version: number; text: boolean }>();

/**
 * Whether `entry`, a user or assistant message, holds text a `last-turn` window ends at: a letter or a digit. Both
 * folds read the message's content to decide, so a cold body is read back once per rewrite.
 */
function holdsText(entry: SessionMessageEntry): boolean {
	const { message } = entry;
	if (message.role === "user") return isUserTurn(entry);
	const version = messageEstimateVersion(message);
	let verdict = assistantTextVerdicts.get(message);
	if (verdict?.version !== version) {
		verdict = { version, text: messageEntryAt([entry], 0) !== undefined };
		assistantTextVerdicts.set(message, verdict);
		if (isColdMessage(message)) {
			memoryTranscriptTextReads.bodies++;
			memoryTranscriptTextReads.bytes += Buffer.byteLength(JSON.stringify(message));
		}
	}
	return verdict.text;
}

/**
 * Whether a record that names `id` finds it in every fold: the newest message, the newest user or assistant message
 * with text, or an entry a scope's position or pending record names, which every bound keeps.
 */
function heldEntry(state: MemoryTranscriptState, id: string): boolean {
	return (
		id !== "" &&
		(id === state.newestMessage ||
			id === state.newestText.user ||
			id === state.newestText.assistant ||
			state.scopes.some(scope => scope.position === id || scope.pendingEntry === id))
	);
}

/**
 * A marker or pending record of a scope supersedes the scope's previous one: the entry that one named stays held only
 * where another role holds it, and the entry this one names counts only where it is held now ({@link MemoryScope}).
 */
function foldScope(state: MemoryTranscriptState, entry: SessionEntry): void {
	for (const [scope, isMarker] of retainScopes([entry])) {
		let roles = state.scopes.find(candidate => codesMatch(candidate.scopeCodes, scope));
		if (!roles) {
			roles = { scopeCodes: toCodes(scope) };
			state.scopes.push(roles);
		}
		if (isMarker) {
			const named = markerPosition(entry, scope)!;
			const held = named === "" || heldEntry(state, named);
			roles.marker = entry.id;
			if (held) roles.position = named;
			else delete roles.position;
		} else {
			const named = fromCodes(pendingRecordOf(entry, scope)!.data.lastEntryCodes);
			const held = heldEntry(state, named);
			roles.pending = entry.id;
			if (held) roles.pendingEntry = named;
			else delete roles.pendingEntry;
		}
	}
}

/** A positive whole count of turns from a setting; 0 for any other value. */
function turnCount(value: number): number {
	return Number.isFinite(value) && value > 0 ? Math.ceil(value) : 0;
}

/**
 * The bounded form of `state` a record stores, as steps for `event-loop-slice`, one journal entry, mutation, document or
 * stored item a unit. Before the cut it keeps each scope's newest marker and newest pending record with the entries
 * they name where those are held ({@link MemoryScope}), and the newest messages, each Hindsight record without its body
 * ({@link frameOf}) and every other entry as its position; the newest user turns the configured windows count back to,
 * by id; the documents' summaries; the order and stored line of every entry a read starts a stream at or reads by id,
 * and the patch and prune records that name an entry read by id or an entry after themselves. Its size follows the
 * scopes, documents and settings, not the session's length. Every choice it makes is one `step` made, so a state
 * folded on from a bounded state bounds to the state a fold from every entry bounds to. Core registers it with the
 * reducer (`setCoreBoundSteps`, core-reducers.ts).
 */
export function* memoryTranscriptBoundSteps(
	state: MemoryTranscriptState,
): Generator<void, MemoryTranscriptState, undefined> {
	const { journal, orders, frames } = state;
	const settings = memoryTranscriptSettings();
	let keptTurns = Math.max(
		turnCount(settings.recallTurns),
		turnCount(settings.everyNTurns + settings.overlapTurns) + 1,
	);
	if (settings.mnemopiEnabled) {
		keptTurns = Math.max(keptTurns, MNEMOPI_KEPT_RETAIN_CADENCES * turnCount(settings.mnemopiEveryNTurns));
	}
	let userTurnsBefore = state.userTurnsBefore;
	const turns = [...state.userTurnIds];
	for (let index = frames; index < journal.length; index++) {
		if (isUserTurn(journal[index]!)) {
			userTurnsBefore++;
			turns.push(journal[index]!.id);
		}
		yield;
	}
	const userTurnIds = turns.slice(Math.max(0, turns.length - keptTurns));
	let firstMessage = state.firstMessage;
	for (let index = frames; firstMessage === undefined && index < journal.length; index++) {
		if (journal[index]!.type === "message") firstMessage = journal[index]!.id;
		yield;
	}
	const byId = new Map<string, number>();
	for (let index = 0; index < journal.length; index++) {
		byId.set(journal[index]!.id, index);
		yield;
	}
	const picks = new Set<number>();
	const bodies = new Set<string>();
	const starts = new Set<string>(userTurnIds);
	if (firstMessage !== undefined) starts.add(firstMessage);
	const pick = (id: string, start: boolean): void => {
		picks.add(byId.get(id)!);
		if (start) starts.add(id);
	};
	for (const { marker, position, pending, pendingEntry } of state.scopes) {
		if (marker !== undefined) pick(marker, false);
		if (position) pick(position, true);
		if (pending !== undefined) pick(pending, false);
		// The marker that finishes the record names this entry: from then on the scope's position, where its next
		// window's stream starts.
		if (pendingEntry !== undefined) {
			bodies.add(pending!);
			pick(pendingEntry, true);
		}
	}
	for (const id of [state.newestMessage, state.newestText.user, state.newestText.assistant]) {
		if (id !== undefined) pick(id, true);
	}
	// Each field in one order whichever fold set it first, so both folds encode alike.
	const documents: MemoryDocument[] = [];
	for (const document of state.documents) {
		documents.push({
			scope: document.scope,
			documentId: document.documentId,
			claims: document.claims,
			...(document.first !== undefined && { first: document.first }),
			...(document.last !== undefined && { last: document.last }),
			lastOperation: document.lastOperation,
			openOperations: [...document.openOperations],
			replaceNext: document.replaceNext,
			refused: [...document.refused],
			...(document.refusedDropped !== undefined && { refusedDropped: document.refusedDropped }),
			...(document.refusedUnsure !== undefined && { refusedUnsure: document.refusedUnsure }),
			accepted: document.accepted,
			acceptedUnsure: document.acceptedUnsure,
			pending: document.pending.map(claim => ({
				id: claim.id,
				claim: claim.claim,
				operation: claim.operation,
				entities: claim.entities.map(({ text, type }) => ({ text, type })),
				...(claim.unsure && { unsure: true as const }),
			})),
			...(document.union && { union: { id: document.union.id, claims: document.union.claims } }),
			unsettled: document.unsettled,
			refusedCovered: document.refusedCovered,
		});
		yield;
	}
	for (const document of documents) {
		if (document.first !== undefined) starts.add(document.first);
		if (document.union) bodies.add(document.union.id);
	}
	let documentTimeBefore = state.documentTimeBefore;
	const kept: SessionEntry[] = [];
	const keptOrders: number[] = [];
	for (let index = 0; index < journal.length; index++) {
		const entry = journal[index]!;
		if (picks.has(index)) {
			kept.push(frameOf(entry));
			keptOrders.push(orders[index]!);
		} else {
			const time = nextDocumentTime([entry], Number.NEGATIVE_INFINITY);
			if (Number.isFinite(time)) documentTimeBefore = Math.max(documentTimeBefore ?? time - 1, time - 1);
		}
		yield;
	}
	const mutations: MemoryTranscriptState["mutations"] = [];
	for (const mutation of state.mutations) {
		if (mutation.forward || mutation.targets.some(target => bodies.has(target))) mutations.push(mutation);
		yield;
	}
	const scopes = state.scopes.map(({ scopeCodes, marker, position, pending, pendingEntry }) => ({
		scopeCodes: [...scopeCodes],
		...(marker !== undefined && { marker }),
		...(position !== undefined && { position }),
		...(pending !== undefined && { pending }),
		...(pendingEntry !== undefined && { pendingEntry }),
	}));
	const items: Record<string, MemoryTranscriptItem> = Object.create(null);
	const orderOf = (id: string): number => {
		const at = byId.get(id);
		return at === undefined ? state.items[id]!.order : orders[at]!;
	};
	// In file order: the scopes and documents a bounded journal meets first are not those every entry meets first, so
	// any other order would set a composed record's items apart from those of the record built from every entry.
	const ids = [...new Set([...bodies, ...starts, ...mutations.map(mutation => mutation.id)])].sort(
		(a, b) => orderOf(a) - orderOf(b),
	);
	for (const id of ids) {
		const at = byId.get(id);
		const prior = state.items[id];
		const line = at === undefined ? prior?.line : (storedSessionLine(journal[at]!) ?? prior?.line);
		const digest = bodies.has(id)
			? at !== undefined && at >= frames
				? memoryTranscriptBodyDigest(journal[at]!)
				: prior?.digest
			: undefined;
		items[id] = {
			order: at === undefined ? prior!.order : orders[at]!,
			...(line && { line }),
			...(digest && { digest }),
			// A proof the previous record sealed ends at its cut; the next seal extends it to this one.
			...((at === undefined || at < frames) && prior?.proof !== undefined && { proof: prior.proof }),
		};
		yield;
	}
	return {
		journal: kept,
		orders: keptOrders,
		nextOrder: state.nextOrder,
		frames: kept.length,
		cutOrder: state.nextOrder,
		userTurnsBefore,
		...(documentTimeBefore !== undefined && { documentTimeBefore }),
		userTurnIds,
		...(firstMessage !== undefined && { firstMessage }),
		...(state.newestMessage !== undefined && { newestMessage: state.newestMessage }),
		newestText: {
			...(state.newestText.user !== undefined && { user: state.newestText.user }),
			...(state.newestText.assistant !== undefined && { assistant: state.newestText.assistant }),
		},
		scopes,
		items,
		...(state.proofEnd !== undefined && { proofEnd: state.proofEnd }),
		mutations: mutations.map(mutation => ({ ...mutation, targets: [...mutation.targets] })),
		documents,
		mnemopiCursors: { ...state.mnemopiCursors },
	};
}

/** What a read takes beyond its state: the entries it reads by id, and the stream of the entries before the cut. */
interface TranscriptPlan {
	readonly bodies: readonly string[];
	readonly stream?: SessionReducerStream;
	/** The document whose claims the stream keeps whole, for a replace's text and its entities. */
	readonly claims?: MemoryDocument;
	/** Whether the read's transcript holds every claim of the query's document whole; else its summary answers. */
	readonly claimsHeld: boolean;
}

/**
 * The entries a read of a bounded state takes before its cut, decided from the state alone, before any storage I/O:
 * the stream from the earliest start its windows need, to the cut, and the bodies it reads by id. Throws past the
 * bound where a window starts at an entry the state did not keep: a scope's first append, a window from the session's
 * start, a window counted in user turns further back than the kept turns, or a position whose marker names an entry
 * the state does not hold.
 */
function transcriptPlan(state: MemoryTranscriptState, query: MemoryTranscriptQuery): TranscriptPlan {
	const { cutOrder, journal, frames, items } = state;
	if (cutOrder === undefined) return { bodies: [], claimsHeld: true };
	const fail = (what: string): never => {
		throw pastReducerBound(memoryTranscriptReducer, what);
	};
	const tailTurns: number[] = [];
	for (let index = frames; index < journal.length; index++) {
		if (isUserTurn(journal[index]!)) tailTurns.push(index);
	}
	let from: string | undefined;
	let messagesFrom = Number.POSITIVE_INFINITY;
	const start = (id: string, messages: boolean): void => {
		const order = items[id]?.order;
		if (order === undefined) fail("an entry the record names without its position");
		if (from === undefined || order! < items[from]!.order) from = id;
		if (messages) messagesFrom = Math.min(messagesFrom, order!);
	};
	/**
	 * The `count`-th newest user turn: in the tail, or a kept one the stream starts at. A session holding fewer user
	 * turns before the cut reads every message from its start.
	 */
	const turnBack = (count: number, what: string): void => {
		if (count <= tailTurns.length) return;
		const back = Number.isFinite(count) ? Math.ceil(count) - tailTurns.length : Number.POSITIVE_INFINITY;
		if (back <= state.userTurnIds.length) start(state.userTurnIds[state.userTurnIds.length - back]!, true);
		else if (back > state.userTurnsBefore) fromSessionStart();
		else fail(what);
	};
	const fromSessionStart = (): void => {
		if (state.firstMessage !== undefined) start(state.firstMessage, true);
	};
	const turns = query.recallTurns;
	// `sliceLastTurnsByUserBoundary` keeps no message for a count of 0 or less, and all for one that is not a number.
	if (turns !== undefined && !(turns <= 0)) {
		turnBack(Number.isNaN(turns) ? Number.POSITIVE_INFINITY : turns, "a recall query's turns from before the cut");
	}
	const bodies: string[] = [];
	let claims: MemoryDocument | undefined;
	let claimsHeld = true;
	const { scope } = query;
	if (scope !== undefined) {
		const ids = journalIds(state);
		for (let index = journal.length - 1; index >= 0; index--) {
			const named = markerPosition(journal[index]!, scope);
			if (named === undefined) continue;
			if (named === "" || ids.has(named)) break;
			fail(`a marker of ${scope} names an entry from before the cut`);
		}
		for (const entry of journal) {
			const record = pendingRecordOf(entry, scope);
			if (record && !ids.has(fromCodes(record.data.lastEntryCodes))) {
				fail(`a pending record of ${scope} names an entry from before the cut`);
			}
		}
		const position = retainedPosition(journal, scope);
		if (query.retain) {
			const { everyNTurns, overlapTurns, forced } = query.retain;
			const lastTurns = everyNTurns + overlapTurns;
			if (position.start) fail("a window from the session's start");
			if (position.index === -1) {
				if (lastTurns > 0) turnBack(lastTurns + 1, "a first retain's turns from before the cut");
			} else {
				const at = position.index;
				if (at < frames) start(journal[at]!.id, true);
				const tailBefore = tailTurns.filter(index => index <= at).length;
				if (overlapTurns > tailBefore) {
					const before = state.userTurnIds.filter(id => items[id]!.order <= state.orders[at]!);
					const back = Math.ceil(overlapTurns) - tailBefore;
					if (back <= before.length) start(before[before.length - back]!, true);
					// Every user turn before the cut is kept, so the session holds fewer than the overlap reads.
					else if (state.userTurnIds.length === state.userTurnsBefore) fromSessionStart();
					else fail("a retain's overlap turns from before the cut");
				}
				if (forced && lastTurns > 0) turnBack(lastTurns, "a forced retain's turns from before the cut");
			}
		}
		if (query.append) {
			if (position.start) fail("an append window from the session's start");
			if (position.index === -1) {
				if (query.append.everyNTurns > 0) fail(MEMORY_FIRST_APPEND);
			} else if (position.index < frames) {
				start(journal[position.index]!.id, true);
			}
		}
		if (!query.metadataOnly) {
			const unfinished = findUnfinishedRecord(journal, scope);
			if (unfinished && unfinished.index < frames) bodies.push(journal[unfinished.index]!.id);
		}
		const document = query.documentId === undefined ? undefined : documentOf(state, scope, query.documentId);
		// Whether the document holds a written claim, which every read of it answers: decided before any read of storage.
		if (document) summaryAppendState(document);
		if (document?.first !== undefined && !journal.slice(frames).some(entry => entry.id === document.first)) {
			if (query.documentText === true && (query.documentRequest?.replace ?? true)) {
				claims = document;
				start(document.first, false);
			} else {
				claimsHeld = false;
				if (query.documentEntities) {
					const claim = claimNumber(document, query.documentRequest?.before);
					if (document.unsettled > 0) fail(MEMORY_ENTITIES_UNSETTLED);
					if (document.refusedCovered > 0) fail(MEMORY_ENTITIES_REFUSED);
					if (document.pending.some(waiting => waiting.unsure)) fail(MEMORY_REFUSED_DROPPED);
					if (document.refusedUnsure !== undefined) fail(MEMORY_ACCEPTED_UNSURE);
					if (claim === undefined || (document.union?.claims ?? 0) > claim - 1) {
						fail(MEMORY_ENTITIES_BEFORE_UNION);
					}
					const union = document.union?.id;
					if (union !== undefined && !journal.slice(frames).some(entry => entry.id === union)) {
						bodies.push(union);
					}
				}
			}
		}
	}
	if (from === undefined) return { bodies, claimsHeld, ...(claims && { claims }) };
	const order = items[from]!.order;
	const options = query.append?.options;
	const kept = claims;
	return {
		bodies,
		claimsHeld,
		...(kept && { claims: kept }),
		stream: {
			firstId: from,
			order,
			...(items[from]!.line && { line: items[from]!.line }),
			...(items[from]!.proof !== undefined &&
				state.proofEnd !== undefined && { proof: { sum: items[from]!.proof!, end: state.proofEnd } }),
			count: cutOrder - order,
			...(frames < journal.length && { endId: journal[frames]!.id }),
			keep: (entry, at) => {
				if (entry.type === "message") return at >= messagesFrom ? slimMessage(entry, options) : positionOf(entry);
				if (kept) {
					const claim = appendClaimOf(entry, kept.scope);
					if (claim && codesMatch(claim.documentCodes, kept.documentId)) return entry;
				}
				return frameOf(entry);
			},
			// Every input `keep` reads besides the entry and its order.
			key: stableStringifyJson([
				Number.isFinite(messagesFrom) ? messagesFrom : null,
				options ?? null,
				kept ? [kept.scope, kept.documentId] : null,
			]),
		},
	};
}

/**
 * The number among `document`'s claims of the claim `before` names, or of the claim after its newest where `before`
 * names none; undefined for a claim the document's summary cannot place.
 */
function claimNumber(document: MemoryDocument, before: string | undefined): number | undefined {
	if (before === undefined) return document.claims + 1;
	const pending = document.pending.find(claim => claim.id === before);
	if (pending) return pending.claim;
	return before === document.last ? document.claims : undefined;
}

/** Resolve cursor windows and cadence against this operation's captured fold, not a later append. */
function resolveMemoryTranscriptQuery(
	state: MemoryTranscriptState,
	query: MemoryTranscriptQuery,
): MemoryTranscriptQuery {
	if (query.afterUserTurn === undefined && query.gate === undefined) return query;
	const turns = userTurnsOf(state);
	if (query.gate && !query.gate.forced && turns - query.gate.lastUserTurn < query.gate.everyNTurns) {
		return { recallTurns: 0, metadataOnly: true };
	}
	return query.afterUserTurn === undefined
		? query
		: {
				...query,
				recallTurns: query.afterUserTurn <= 0 ? Number.POSITIVE_INFINITY : Math.max(0, turns - query.afterUserTurn),
			};
}

/** `countUserTurns` of the state's whole transcript. */
function userTurnsOf(state: MemoryTranscriptState): number {
	let turns = state.userTurnsBefore;
	for (let index = state.frames; index < state.journal.length; index++) {
		if (isUserTurn(state.journal[index]!)) turns++;
	}
	return turns;
}

/** Capture the complete id and stream plan, patches included, before the memory operation starts I/O. */
export function memoryTranscriptWindow(
	state: MemoryTranscriptState,
	query: MemoryTranscriptQuery,
): SessionReducerWindowPlan {
	const plan = transcriptPlan(state, resolveMemoryTranscriptQuery(state, query));
	const ids = new Set(plan.bodies);
	for (const mutation of state.mutations) {
		if ((plan.stream && mutation.forward) || mutation.targets.some(id => ids.has(id))) ids.add(mutation.id);
	}
	const mutations = new Map(state.mutations.map(mutation => [mutation.id, mutation]));
	return {
		entries: [...ids].map(id => {
			const mutation = mutations.get(id);
			return {
				id,
				line: state.items[id]?.line,
				...(mutation && { customType: mutation.customType, targets: mutation.targets }),
			};
		}),
		coalesceGap: MEMORY_TRANSCRIPT_RANGE_GAP,
		byteLimit: MEMORY_TRANSCRIPT_RANGE_LIMIT,
		...(plan.stream && { stream: plan.stream }),
	};
}

/**
 * The transcript a read runs its readers over: the state's whole journal, or for a bounded state its frames before the
 * stream, the streamed entries and its tail, each entry `plan` reads by id in its body. With the bodies it read by id.
 * Throws ({@link unmatchedReducerBody}) where the caller gives no reader, or its readers give entries that disagree
 * with the record.
 */
function readableJournal(
	state: MemoryTranscriptState,
	plan: TranscriptPlan,
	history: SessionEntryReader | undefined,
	stream: SessionEntryStreamReader | undefined,
): { journal: readonly SessionEntry[]; bodies: ReadonlyMap<string, SessionEntry> } {
	const bodies = new Map<string, SessionEntry>();
	if (state.cutOrder === undefined) return { journal: state.journal, bodies };
	const { journal, frames, orders } = state;
	if (plan.bodies.length > 0) {
		if (!history) {
			throw unmatchedReducerBody(memoryTranscriptReducer, "an entry from before the cut, and no reader of them");
		}
		const read = history(plan.bodies);
		plan.bodies.forEach((id, at) => {
			const entry = read[at];
			if (!entry || entry.id !== id || state.items[id]?.digest !== memoryTranscriptBodyDigest(entry)) {
				throw unmatchedReducerBody(memoryTranscriptReducer, "a stored body whose id or digest disagrees");
			}
			bodies.set(id, entry);
		});
	}
	let head = journal.slice(0, frames);
	let streamed: readonly SessionEntry[] = [];
	if (plan.stream) {
		if (!stream) {
			throw unmatchedReducerBody(memoryTranscriptReducer, "the entries from before the cut, and no reader of them");
		}
		const { firstId, order, count } = plan.stream;
		streamed = stream(plan.stream);
		const disagrees = () => {
			throw unmatchedReducerBody(memoryTranscriptReducer, "a stream of entries that disagrees with the record");
		};
		if (streamed.length !== count || streamed[0]?.id !== firstId) disagrees();
		head = head.filter((entry, index) => {
			if (orders[index]! < order) return true;
			if (streamed[orders[index]! - order]?.id !== entry.id) disagrees();
			return false;
		});
	}
	const whole = [...head, ...streamed, ...journal.slice(frames)];
	return { journal: bodies.size > 0 ? whole.map(entry => bodies.get(entry.id) ?? entry) : whole, bodies };
}

/**
 * The entries a full-session retain validates and extends its transcript cache over
 * ({@link MemoryTranscriptQuery.residentTail}): the fold's tail, which the manager holds whole. Where the newest entry
 * the cache covers lies before the tail (a compaction since moved the cut past it), the entries from it to the tail
 * come first, read by `stream` as the caller holds them. The tail alone where the caller does not hold them. A stream
 * that cannot read them throws its fence, for the retain to read the whole transcript under a counted reason.
 */
function residentEntries(
	state: MemoryTranscriptState,
	resident: NonNullable<MemoryTranscriptQuery["residentTail"]>,
	stream: SessionEntryStreamReader | undefined,
): { entries: SessionEntry[]; from: number } {
	const tail = state.journal.slice(state.frames);
	const tailFrom = state.nextOrder - tail.length;
	const { from, id } = resident;
	if (from === undefined || from >= tailFrom || id === undefined || !stream) return { entries: tail, from: tailFrom };
	const run = stream({
		firstId: id,
		order: from,
		count: tailFrom - from,
		...(tail.length > 0 && { endId: tail[0]!.id }),
		keep: entry => entry,
	});
	return { entries: [...run, ...tail], from };
}

/**
 * `findAppendState` from a bounded state's summary of the document. Whether it holds a written claim is sure where a
 * pending claim or an acceptance holds no doubt; otherwise a doubtful claim or acceptance answers no read.
 */
function summaryAppendState(document: MemoryDocument | undefined): AppendDocumentState {
	if (!document) return { openOperationIds: [], replaceNext: false, lastOperationId: "", written: false };
	const sure = document.pending.some(claim => !claim.unsure) || (document.accepted && !document.acceptedUnsure);
	if (!sure && document.pending.some(claim => claim.unsure)) {
		throw pastReducerBound(memoryTranscriptReducer, MEMORY_REFUSED_DROPPED);
	}
	if (!sure && document.acceptedUnsure) {
		throw pastReducerBound(
			memoryTranscriptReducer,
			document.refusedUnsure === undefined
				? "whether an append document holds a claim the bank kept"
				: MEMORY_ACCEPTED_UNSURE,
		);
	}
	return {
		openOperationIds: [...document.openOperations],
		replaceNext: document.replaceNext,
		lastOperationId: document.lastOperation,
		written: document.pending.length > 0 || document.accepted,
	};
}

/** The transcript readers of the memory backends as one fold over every entry of the file. */
export const memoryTranscriptReducer: SessionReducer<
	MemoryTranscriptState,
	MemoryTranscriptAnswer,
	MemoryTranscriptQuery
> = {
	id: "core.memory-transcript",
	version: 7,
	scope: "file",
	retains:
		"before the cut, without their bodies, each scope's newest marker and newest pending record with the entries " +
		"they name while those are held (the newest message, the newest user and assistant message with text, or an " +
		"entry a scope's position or pending record names), and those newest messages; by stored position the first " +
		"message and the newest user turns the retain, recall and Mnemopi windows count back to, by the memory " +
		"settings; each append document's summary with its first claim, its newest entity union by position, and its " +
		"16 refused operations touched last with a fixed-size filter of the others; patch and prune records that name " +
		"a later entry",
	init: () => ({
		journal: [],
		orders: [],
		nextOrder: 0,
		frames: 0,
		userTurnsBefore: 0,
		userTurnIds: [],
		items: Object.create(null),
		mutations: [],
		documents: [],
		newestText: {},
		scopes: [],
		mnemopiCursors: Object.create(null),
	}),
	step(state, entry) {
		const ids = journalIds(state);
		if (entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant")) {
			state.newestMessage = entry.id;
			if (holdsText(entry)) state.newestText[entry.message.role] = entry.id;
		}
		const kept = entry.type === "message" || isHindsightRecord(entry) ? entry : positionOf(entry);
		const line = storedSessionLine(entry);
		if (line && kept !== entry) rememberStoredSessionLine(kept, line);
		state.journal.push(kept);
		state.orders.push(state.nextOrder++);
		if (entry.type === "custom") {
			const targets =
				(isEntryPatchRecord(entry) ? entryPatchesOf(entry)?.map(patch => patch.entryId) : undefined) ??
				toolResultPruneTargets(entry);
			if (targets.length > 0) {
				state.mutations.push({
					id: entry.id,
					customType: entry.customType,
					targets,
					...(targets.some(target => !ids.has(target)) && { forward: true as const }),
				});
			}
			if (isHindsightRecord(entry)) foldScope(state, entry);
			if (
				entry.customType === HINDSIGHT_APPEND_PENDING_ENTRY_TYPE &&
				isHindsightAppendPendingEntryData(entry.data)
			) {
				foldClaim(state, entry.id, entry.data);
			} else if (entry.customType === HINDSIGHT_APPEND_ENTRY_TYPE && isHindsightAppendEntryData(entry.data)) {
				foldMarker(state, entry.id, entry.data);
			} else if (
				entry.customType === MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE &&
				isRecord(entry.data) &&
				typeof entry.data.scope === "string" &&
				Number.isSafeInteger(entry.data.userTurns)
			) {
				Object.defineProperty(state.mnemopiCursors, entry.data.scope, {
					value: entry.data.userTurns,
					enumerable: true,
					writable: true,
					configurable: true,
				});
			}
		}
		ids.add(entry.id);
	},
	bound: state => runToCompletion(memoryTranscriptBoundSteps(state)),
	read(state, now, query, history, stream) {
		query = resolveMemoryTranscriptQuery(state, query);
		const plan = transcriptPlan(state, query);
		const bounded = state.cutOrder !== undefined;
		const { journal, bodies } = readableJournal(state, plan, history, stream);
		const answer: MemoryTranscriptAnswer = {
			userTurns: userTurnsOf(state),
			documentTime: Math.max(
				nextDocumentTime(state.journal, now),
				state.documentTimeBefore === undefined ? now : state.documentTimeBefore + 1,
			),
		};
		const fail = (what: string): never => {
			throw pastReducerBound(memoryTranscriptReducer, what);
		};
		if (query.recallTurns !== undefined) {
			answer.recallMessages = sliceLastTurnsByUserBoundary(extractMessagesFrom(journal, 0), query.recallTurns);
		}
		if (query.hasEntry !== undefined) {
			answer.hasEntry = journal.some(entry => entry.id === query.hasEntry);
			if (!answer.hasEntry && bounded) fail("whether the file holds an entry from before the cut");
		}
		if (query.residentTail) answer.residentTail = residentEntries(state, query.residentTail, stream);
		const { scope } = query;
		if (scope === undefined) return answer;
		const position = retainedPosition(journal, scope);
		answer.retained = {
			entryId: position.index === -1 ? undefined : journal[position.index]!.id,
			start: position.start,
		};
		const unfinished = findUnfinishedRecord(journal, scope);
		if (unfinished) {
			const { index, lastIndex, ...record } = unfinished;
			// A record keeps no text of a pending record before its cut, which a metadata-only read does not take by id:
			// every fold answers it without that text alike.
			answer.unfinished = {
				...(query.metadataOnly ? withoutText(record) : record),
				entryId: journal[index]!.id,
				lastEntryId: journal[lastIndex]!.id,
			};
			if (!query.metadataOnly) {
				if (unfinished.kind === "retain") answer.unfinishedRetain = unfinishedRetainOf(journal, unfinished);
				else answer.unfinishedAppend = unfinishedAppendOf(journal, unfinished);
			}
		}
		answer.newestPending = newestPendingRecord(journal, scope);
		if (query.completing) {
			const { pendingEntryId, lastEntryId } = query.completing;
			const last = journal.findIndex(entry => entry.id === lastEntryId);
			if (last === -1 && bounded) fail("the window a pending record completes, from before the cut");
			answer.mayComplete = answer.newestPending === pendingEntryId && last !== -1 && last >= position.index;
		}
		if (query.retain) answer.retainWindow = nextRetainWindow(journal, scope, query.retain);
		if (query.append) {
			answer.appendWindow = nextAppendWindow(journal, scope, query.append.everyNTurns, query.append.options).map(
				({ index: _index, ...record }) => record,
			);
		}
		const { documentId } = query;
		if (documentId === undefined) return answer;
		const document = bounded ? documentOf(state, scope, documentId) : undefined;
		answer.appendState = bounded ? summaryAppendState(document) : findAppendState(journal, scope, documentId);
		const request = query.documentRequest;
		const replace = request?.replace ?? true;
		const before = request?.before === undefined ? journal.length : journal.findIndex(e => e.id === request.before);
		if (query.documentText) {
			if (before === -1) fail("an append claim the reader lacks");
			answer.documentText = appendRequestText(journal, scope, documentId, replace, request?.parts ?? [], before);
		}
		if (query.documentEntities || (query.documentText && replace)) {
			const own = request?.entities ?? [];
			if (plan.claimsHeld) {
				if (before === -1) fail("an append claim the reader lacks");
				answer.documentPriorEntities = appendDocumentEntities(journal, scope, documentId, [], before);
				answer.documentClaim = appendClaimCount(journal, scope, documentId, before) + 1;
			} else {
				const claim = claimNumber(document!, request?.before)!;
				const through = document!.union?.claims ?? 0;
				const unionId = document!.union?.id;
				const union =
					unionId === undefined ? undefined : (bodies.get(unionId) ?? journal.find(e => e.id === unionId));
				const unionData =
					union?.type === "custom" && isHindsightAppendEntryData(union.data) ? union.data : undefined;
				if (unionId !== undefined && unionData?.entities === undefined) fail("an append document's entity union");
				answer.documentPriorEntities = uniqueEntities([
					...(unionData?.entities ?? []),
					...document!.pending
						.filter(pending => pending.claim > through && pending.claim < claim)
						.flatMap(pending => pending.entities),
				]);
				answer.documentClaim = claim;
			}
			answer.documentEntities = uniqueEntities([...answer.documentPriorEntities, ...own]);
		}
		return answer;
	},
	validate: (state): state is MemoryTranscriptState =>
		isRecord(state) &&
		Array.isArray(state.journal) &&
		state.journal.every(entry => isRecord(entry) && typeof entry.id === "string") &&
		typeof state.frames === "number" &&
		Number.isSafeInteger(state.frames) &&
		state.frames >= 0 &&
		state.frames <= state.journal.length &&
		// A record keeps no message whole.
		state.journal.slice(0, state.frames).every(entry => entry.type !== "message") &&
		Number.isSafeInteger(state.userTurnsBefore) &&
		Array.isArray(state.orders) &&
		state.orders.length === state.journal.length &&
		state.orders.every(
			(order, index, orders) =>
				Number.isSafeInteger(order) && order >= 0 && (index === 0 || order > orders[index - 1]),
		) &&
		Number.isSafeInteger(state.nextOrder) &&
		(state.cutOrder === undefined || Number.isSafeInteger(state.cutOrder)) &&
		(state.proofEnd === undefined || (Number.isSafeInteger(state.proofEnd) && (state.proofEnd as number) >= 0)) &&
		isRecord(state.items) &&
		Object.values(state.items).every(
			item =>
				isRecord(item) &&
				Number.isSafeInteger(item.order) &&
				(item.digest === undefined || (typeof item.digest === "string" && /^[0-9a-f]{64}$/.test(item.digest))) &&
				(item.proof === undefined ||
					(Number.isSafeInteger(item.proof) &&
						(item.proof as number) >= 0 &&
						(item.proof as number) < STORED_LINE_PROOF_MODULUS)) &&
				(item.line === undefined ||
					(isRecord(item.line) &&
						typeof item.line.start === "number" &&
						Number.isSafeInteger(item.line.start) &&
						item.line.start >= 0 &&
						typeof item.line.bytes === "number" &&
						Number.isSafeInteger(item.line.bytes) &&
						item.line.bytes > 0 &&
						Number.isSafeInteger(item.line.start + item.line.bytes))),
		) &&
		Array.isArray(state.userTurnIds) &&
		state.userTurnIds.every(id => typeof id === "string" && Object.hasOwn(state.items as object, id)) &&
		(state.firstMessage === undefined ||
			(typeof state.firstMessage === "string" && Object.hasOwn(state.items as object, state.firstMessage))) &&
		Array.isArray(state.mutations) &&
		state.mutations.every(
			mutation =>
				isRecord(mutation) &&
				typeof mutation.id === "string" &&
				typeof mutation.customType === "string" &&
				Array.isArray(mutation.targets) &&
				mutation.targets.every(id => typeof id === "string") &&
				(mutation.forward === undefined || mutation.forward === true),
		) &&
		Array.isArray(state.documents) &&
		state.documents.every(isMemoryDocument) &&
		heldInJournal(state) &&
		isRecord(state.mnemopiCursors) &&
		Object.values(state.mnemopiCursors).every(Number.isSafeInteger),
};

/**
 * Whether each entry `state` holds by role ({@link MemoryTranscriptState.newestMessage},
 * {@link MemoryTranscriptState.newestText}, {@link MemoryTranscriptState.scopes}) is one its journal holds, which a
 * bound picks by id.
 */
function heldInJournal(state: Record<string, unknown>): boolean {
	const ids = new Set((state.journal as { id: string }[]).map(entry => entry.id));
	const held = (id: unknown): boolean => id === undefined || (typeof id === "string" && ids.has(id));
	return (
		held(state.newestMessage) &&
		isRecord(state.newestText) &&
		held(state.newestText.user) &&
		held(state.newestText.assistant) &&
		Array.isArray(state.scopes) &&
		state.scopes.every(
			scope =>
				isRecord(scope) &&
				isCodes(scope.scopeCodes) &&
				held(scope.marker) &&
				(scope.position === "" || held(scope.position)) &&
				(scope.position === undefined || scope.marker !== undefined) &&
				held(scope.pending) &&
				held(scope.pendingEntry) &&
				(scope.pendingEntry === undefined || scope.pending !== undefined),
		)
	);
}

function isMemoryDocument(value: unknown): value is MemoryDocument {
	const isStrings = (list: unknown): boolean => Array.isArray(list) && list.every(item => typeof item === "string");
	const isCount = (count: unknown): boolean => Number.isSafeInteger(count) && (count as number) >= 0;
	return (
		isRecord(value) &&
		typeof value.scope === "string" &&
		typeof value.documentId === "string" &&
		isCount(value.claims) &&
		(value.first === undefined || typeof value.first === "string") &&
		(value.last === undefined || typeof value.last === "string") &&
		typeof value.lastOperation === "string" &&
		isStrings(value.openOperations) &&
		typeof value.replaceNext === "boolean" &&
		isStrings(value.refused) &&
		(value.refused as string[]).length <= KEPT_REFUSED &&
		(value.refusedDropped === undefined ||
			(typeof value.refusedDropped === "string" &&
				Buffer.from(value.refusedDropped, "base64").length === REFUSED_DROPPED_BITS / 8 &&
				Buffer.from(value.refusedDropped, "base64").toString("base64") === value.refusedDropped)) &&
		(value.refusedUnsure === undefined || (isCount(value.refusedUnsure) && (value.refusedUnsure as number) > 0)) &&
		typeof value.accepted === "boolean" &&
		typeof value.acceptedUnsure === "boolean" &&
		Array.isArray(value.pending) &&
		value.pending.every(
			claim =>
				isRecord(claim) &&
				typeof claim.id === "string" &&
				isCount(claim.claim) &&
				typeof claim.operation === "string" &&
				Array.isArray(claim.entities) &&
				claim.entities.every(
					entity => isRecord(entity) && typeof entity.text === "string" && typeof entity.type === "string",
				) &&
				(claim.unsure === undefined || claim.unsure === true),
		) &&
		(value.union === undefined ||
			(isRecord(value.union) && typeof value.union.id === "string" && isCount(value.union.claims))) &&
		isCount(value.unsettled) &&
		isCount(value.refusedCovered)
	);
}

/**
 * Fill physical provenance from the writer's observed lines, and reapply admission after adding range metadata. The
 * lines a read takes by id together must fit one read ({@link MEMORY_TRANSCRIPT_RANGE_LIMIT}); a line a stream starts
 * at is a position only. Each item's proof runs to the cut's line: `proofs(end, starts)` gives the proof of the stored
 * lines from each of `starts` to `end`, where the writer holds every such line whole. A proof the previous record
 * sealed is extended by the lines since its cut; a whole rewrite moved every line, so its proofs are made anew. An
 * item left without a proof (a line the writer does not hold) starts no stream.
 */
export function sealMemoryTranscriptRanges(
	record: ResumeRecord,
	lineOf: (id: string) => StoredSessionLine | undefined,
	complete: boolean,
	proofs?: (end: number, starts: readonly number[]) => ReadonlyMap<number, number>,
): ResumeRecord | undefined {
	if (!Object.hasOwn(record.reducers.states, memoryTranscriptReducer.id)) return record;
	const decoded = decodeReducerState(record.reducers, memoryTranscriptReducer.id);
	if (!memoryTranscriptReducer.validate(decoded)) return record;
	const cut = lineOf(record.cutEntryId);
	if (!cut) return undefined;
	const items: Record<string, MemoryTranscriptItem> = Object.create(null);
	const mutations = new Set(decoded.mutations.map(mutation => mutation.id));
	const read: StoredSessionLine[] = [];
	let changed = false;
	for (const [id, item] of Object.entries(decoded.items)) {
		const line = lineOf(id) ?? (complete ? undefined : item.line);
		if (!line || line.bytes <= 0 || line.start < 0 || line.start + line.bytes > cut.start) {
			logger.warn("Compaction written without its resume record: a named memory line has no stored provenance", {
				entryId: id,
				cutEntryId: record.cutEntryId,
			});
			return undefined;
		}
		items[id] = { ...item, line };
		if (item.digest !== undefined || mutations.has(id)) read.push(line);
		if (line.start !== item.line?.start || line.bytes !== item.line?.bytes) changed = true;
	}
	const plan = coalesceStoredSessionLines(read, MEMORY_TRANSCRIPT_RANGE_GAP);
	if (plan.bytes > MEMORY_TRANSCRIPT_RANGE_LIMIT) {
		logger.warn("Compaction written without its resume record: memory ranges exceed the physical read limit", {
			bytes: plan.bytes,
			limit: MEMORY_TRANSCRIPT_RANGE_LIMIT,
			cutEntryId: record.cutEntryId,
		});
		return undefined;
	}
	const end = cut.start;
	const starts = new Set<number>();
	const keeps = new Map<string, boolean>();
	for (const [id, item] of Object.entries(items)) {
		const keep =
			!complete &&
			item.proof !== undefined &&
			decoded.proofEnd !== undefined &&
			decoded.proofEnd <= end &&
			item.line!.start === decoded.items[id]!.line?.start;
		keeps.set(id, keep);
		if (!keep) starts.add(item.line!.start);
		else if (decoded.proofEnd !== end) starts.add(decoded.proofEnd!);
	}
	const sums = starts.size > 0 && proofs ? proofs(end, [...starts]) : new Map<number, number>();
	for (const [id, item] of Object.entries(items)) {
		let proof: number | undefined;
		if (keeps.get(id)) {
			const span = decoded.proofEnd === end ? 0 : sums.get(decoded.proofEnd!);
			proof = span === undefined ? undefined : addStoredLineTerm(item.proof!, span);
		} else {
			proof = sums.get(item.line!.start);
		}
		if (proof === item.proof) continue;
		changed = true;
		const { proof: _stale, ...rest } = item;
		items[id] = proof === undefined ? rest : { ...rest, proof };
	}
	if (decoded.proofEnd !== end) changed = true;
	if (!changed) return record;
	// `proofEnd` right after `items`, where the bound writes it: a state the previous record sealed has it there, and
	// one built from every entry gets it here, so both encode alike.
	const sealed: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(decoded)) {
		if (key === "proofEnd") continue;
		sealed[key] = key === "items" ? items : value;
		if (key === "items") sealed.proofEnd = end;
	}
	return {
		...record,
		reducers: {
			...record.reducers,
			states: { ...record.reducers.states, [memoryTranscriptReducer.id]: encodeReducerState(sealed) },
		},
	};
}

/** A partial file open may use only records whose memory items have genuine writer/loader ranges. */
export function hasStoredMemoryTranscriptRanges(record: ResumeRecord): boolean {
	try {
		const state = decodeReducerState(record.reducers, memoryTranscriptReducer.id);
		return (
			memoryTranscriptReducer.validate(state) &&
			Object.values(state.items).every(
				item =>
					item.line !== undefined &&
					Number.isSafeInteger(item.line.start) &&
					item.line.start >= 0 &&
					Number.isSafeInteger(item.line.bytes) &&
					item.line.bytes > 0 &&
					Number.isSafeInteger(item.line.start + item.line.bytes),
			)
		);
	} catch {
		return false;
	}
}

/**
 * A memory operation's synchronous reducer answer, with only its captured older entries read asynchronously. `owner`
 * is who awaits a whole read a refused window runs: a caller, or the session's automatic maintenance alone.
 */
export function readMemoryTranscript(
	session: SessionManager,
	query: MemoryTranscriptQuery,
	cache: SessionReducerWindowCache | undefined,
	owner: FenceAnswerOwner,
): Promise<MemoryTranscriptAnswer> {
	return owner === "caller"
		? session.readReducerWindow(memoryTranscriptReducer, query, memoryTranscriptWindow, undefined, cache)
		: session.readMaintenanceReducerWindow(
				memoryTranscriptReducer,
				query,
				memoryTranscriptWindow,
				owner,
				undefined,
				cache,
			);
}
