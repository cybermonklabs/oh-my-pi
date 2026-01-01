/**
 * The memory backends' readers of a session's transcript as one reducer: Hindsight's retain position, pending records,
 * next windows and append documents, the count of user turns, and the messages of a recall query. Its state is the
 * transcript as those readers read it (each message whole, each Hindsight record whole, any other entry by its id
 * only), and a read runs the readers themselves over it. A record stores it bounded by what the next reads can name,
 * by the settings the windows read, and without a body: a message as a frame of its id, its role and whether the
 * readers keep it, a pending record without the text it sends ({@link frameOf}). A read whose windows, unfinished
 * record or append document need such a body reads those entries, and only those, by id through the caller's
 * {@link SessionEntryReader}. A read that needs an entry the bound dropped, or a body the caller cannot read, throws
 * {@link SessionHistoryNotLoadedError}.
 */
import { isRecord, logger, stableStringifyJson, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { isSettingsInitialized, Settings } from "../config/settings";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { cfgMnemopiRecallContextTurns, cfgMnemopiRetainEveryNTurns } from "../mnemopi/settings";
import type { ResumeMaskPolicy, ResumeRecord, SessionEntry } from "../session/session-entries";
import { SessionHistoryNotLoadedError } from "../session/session-history-error";
import type { SessionJournalView } from "../session/session-manager";
import { sanitizeRehydratedOpenAIResponsesAssistantMessage } from "../session/messages";
import {
	coalesceStoredSessionLines,
	storedSessionLine,
	rememberStoredSessionLine,
	type StoredSessionLine,
} from "../session/session-entry-ranges";
import {
	decodeEncodedJson,
	decodeReducerState,
	encodeReducerState,
	pastReducerBound,
	positionOf,
	sessionReducersDigest,
	type SessionEntryReader,
	type SessionReducerWindowCache,
	type SessionReducer,
	type SessionReducerWindowPlan,
	unmatchedReducerBody,
} from "../session/session-reducers";
import { entryPatchesOf, isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import { toolResultPruneTargets } from "../session/tool-result-prunes";
import {
	type AppendDocumentState,
	appendClaimOf,
	appendDocumentEntities,
	appendMarkerOf,
	appendRequestText,
	findAppendState,
	HINDSIGHT_APPEND_ENTRY_TYPE,
	HINDSIGHT_APPEND_PENDING_ENTRY_TYPE,
	nextAppendWindow,
	type UnfinishedAppend,
	unfinishedAppendOf,
} from "./append-entry";
import { type HindsightMessage, sliceLastTurnsByUserBoundary } from "./content";
import {
	hindsightScopeOf,
	isMaskedScope,
	maskedScopeForms,
	maskedScopeOf,
	maskedScopesResolvable,
	maskedScopeSpelled,
	withHindsightScope,
} from "./masked-scope";
import type { RetainEntity } from "./client";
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
	type UnfinishedRetain,
	unfinishedRetainOf,
} from "./retain-entry";
import {
	cfgHindsightRecallContextTurns,
	cfgHindsightRetainEveryNTurns,
	cfgHindsightRetainMode,
	cfgHindsightRetainOverlapTurns,
} from "./settings";
import {
	type AppendEntryRecord,
	type AppendExtractOptions,
	extractMessagesFrom,
	type HindsightMessageEntry,
	isUserTurn,
	messageEntryAt,
} from "./transcript";

/** The settings the windows a bounded state keeps read: they are part of the reducers' digest. */
export interface MemoryTranscriptSettings {
	/** `hindsight.retainEveryNTurns`: the turns of a first retain, a forced one and an append without a position. */
	everyNTurns: number;
	/** `hindsight.retainOverlapTurns`: the turns a retain sends again from before its position. */
	overlapTurns: number;
	/** The turns a recall query reads: the larger of the backends' recall context turns. */
	recallTurns: number;
	mnemopiEnabled: boolean;
	mnemopiEveryNTurns: number;
	appendEnabled: boolean;
}

/** {@link MemoryTranscriptSettings} by this thread's settings; with settings nobody loaded, the defaults. */
export function memoryTranscriptSettings(): MemoryTranscriptSettings {
	if (!isSettingsInitialized()) {
		return {
			everyNTurns: cfgHindsightRetainEveryNTurns.default,
			overlapTurns: cfgHindsightRetainOverlapTurns.default,
			recallTurns: Math.max(cfgMnemopiRecallContextTurns.default, cfgHindsightRecallContextTurns.default),
			mnemopiEnabled: false,
			mnemopiEveryNTurns: cfgMnemopiRetainEveryNTurns.default,
			appendEnabled: false,
		};
	}
	const settings = Settings.instance;
	const backend = cfgMemoryBackend.get(settings);
	return {
		everyNTurns: cfgHindsightRetainEveryNTurns.get(settings),
		overlapTurns: cfgHindsightRetainOverlapTurns.get(settings),
		mnemopiEnabled: backend === "mnemopi",
		mnemopiEveryNTurns: cfgMnemopiRetainEveryNTurns.get(settings),
		appendEnabled: backend === "hindsight" && cfgHindsightRetainMode.get(settings) === "append",
		recallTurns:
			backend === "mnemopi"
				? cfgMnemopiRecallContextTurns.get(settings)
				: Math.max(cfgHindsightRecallContextTurns.get(settings), cfgMnemopiRecallContextTurns.get(settings)),
	};
}

const HINDSIGHT_TYPES: ReadonlySet<string> = new Set([
	HINDSIGHT_RETAIN_ENTRY_TYPE,
	HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE,
	HINDSIGHT_APPEND_ENTRY_TYPE,
	HINDSIGHT_APPEND_PENDING_ENTRY_TYPE,
]);

export const MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE = "mnemopi_retain_cursor";
/** The native size cases retain several MiB; 16 MiB leaves room for their pending requests without unbounded reads. */
export const MEMORY_TRANSCRIPT_RANGE_LIMIT = 16 * 1024 * 1024;
/** Coalesce adjacent named lines only, not unrelated history between them. */
export const MEMORY_TRANSCRIPT_RANGE_GAP = 0;
/**
 * Why a first append is refused when its window holds a call that a record's trimmed tool results cannot answer
 * ({@link MemoryTranscriptState.toolResultsKept}). The operation then reads the whole transcript once, and the session
 * manager counts that read under this refusal's message (`SessionManager.historyFallbacks`). It is a refusal past the
 * record's bound (`pastReducerBound`), so that read is logged at info as a planned whole read, not as a disagreement.
 */
export const FIRST_APPEND_PAST_KEPT_RESULTS = "a first append whose window reaches past the record's kept tool results";

export interface MemoryTranscriptItem {
	order: number;
	line?: StoredSessionLine;
	/** Hash of the effective memory body, not its serialized line or presentation-only metadata. */
	digest?: string;
}

interface MemoryMutation {
	id: string;
	customType: string;
	targets: string[];
}

interface MemoryClaim {
	id: string;
	scope: string;
	documentId: string;
}

/** State of {@link memoryTranscriptReducer}. */
export interface MemoryTranscriptState {
	/**
	 * Every entry of the file in order, a message or a Hindsight record whole and any other entry as a frame; its first
	 * {@link frames} entries are a stored state's, each without its body ({@link frameOf}).
	 */
	journal: SessionEntry[];
	/** File-order ordinals parallel to journal, retained across composed records. */
	orders: number[];
	nextOrder: number;
	/** How many entries from the journal's start a record stored without their bodies; 0 for a fold from `init()`. */
	frames: number;
	/**
	 * Where a bounded state's entries end that it kept from before its bound (records and the entries they name):
	 * every entry from this index on is whole history. Absent while no entry was dropped.
	 */
	bound?: number;
	/** User turns among the dropped entries. */
	userTurnsBefore: number;
	/** The newest document time a dropped record held. */
	documentTimeBefore?: number;
	/** Whether the bound dropped an append claim: a document's whole text is then not here. */
	claimsTrimmed: boolean;
	items: Record<string, MemoryTranscriptItem>;
	mutations: MemoryMutation[];
	/** Each tool call's newest result by its call id: what a first append reads for a call of its window. */
	toolResults: Record<string, string>;
	/** False once a bound ran with append mode off: the map is then empty, and every first append is refused. */
	toolResultsComplete: boolean;
	/**
	 * Set once a bound dropped a tool result ({@link trimToolResults}). `toolResults` then answers, by a call's newest
	 * result or by having none, only the calls of replies at file orders from `reach` (the first-append reach a bound
	 * kept, the largest of them) up to `until` (the first file order the first trimming bound did not fold). A first
	 * append whose window holds any other call with no result here is refused ({@link FIRST_APPEND_PAST_KEPT_RESULTS}).
	 */
	toolResultsKept?: { reach: number; until: number };
	claims: MemoryClaim[];
	/** Persisted cursors are metadata only; runtime reads still restore the authoritative bank cursor. */
	mnemopiCursors: Record<string, number>;
	/**
	 * The masked form of each Hindsight scope a record of this session stored masked ({@link maskedScopeOf}), which
	 * holds no part of the scope: a later record stores each such scope masked again, whatever the store mask then
	 * holds. Absent while no record stored one.
	 */
	maskedScopes?: string[];
	/**
	 * The memory-transcript version of the build that stored this state in a record with a scope masked
	 * ({@link MEMORY_TRANSCRIPT_VERSION}); absent where the record stores no scope masked. A build that refuses a
	 * record of a later version cannot tell which scopes it stores masked, so it stores every scope masked
	 * ({@link refusedRecordsMaskedScopes}).
	 */
	version?: number;
	/**
	 * Set where a record of this session could not be read for the scopes it stored masked (another key's, a later
	 * version's, one that does not decode): every scope is stored masked, in this record and in each later one.
	 */
	maskedEveryScope?: true;
}

/** {@link memoryTranscriptReducer}'s version, as a state a record stores names it. */
export const MEMORY_TRANSCRIPT_VERSION = 6;

/** The `customType` of a message a stored state keeps without its body ({@link frameOf}). */
const MESSAGE_FRAME_TYPE = "memory-transcript-message";

/** What a stored state keeps of a message the memory readers read, besides its position: none of its text. */
interface MessageFrameData {
	role: "user" | "assistant" | "toolResult";
	/** The Hindsight readers keep it (`messageEntryAt`): a user message that counts as a turn, a reply with text. */
	kept?: true;
	/** A tool result's call: the append mode reads a call's result by it. */
	toolCallId?: string;
	/** Tool call ids, never their arguments, allow the body plan to be captured before I/O. */
	toolCalls?: string[];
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
	/** Read only position/ownership metadata, not an unfinished request's body. */
	readonly metadataOnly?: boolean;
	readonly hasEntry?: string;
	readonly completing?: { readonly pendingEntryId: string; readonly lastEntryId: string };
	/**
	 * Loaded entries only, for validating and extending the full-session retention cache; never a full-transcript
	 * answer. `from` is the file order of the newest entry the cache covers, which the answer reaches back to where the
	 * fold's tail starts after it ({@link residentEntries}).
	 */
	readonly residentTail?: { readonly from?: number };
	readonly resolveAppendResults?: boolean;
	readonly resolveDocuments?: boolean;
	/** Ask for the document's whole text, as a replace sends it ({@link appendRequestText}). */
	readonly documentText?: boolean;
	readonly recallTurns?: number;
	/** Ask for the entry id of each recalled message ({@link MemoryTranscriptAnswer.recallEntryIds}). */
	readonly recallEntryIds?: boolean;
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
	/** `findUnfinishedRecord` of the scope. */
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
	/** `appendRequestText` of a replace of the document with no parts of its own. */
	documentText?: string;
	documentEntities?: RetainEntity[];
	hasEntry?: boolean;
	mayComplete?: boolean;
	/** The messages of the newest `recallTurns` user turns (`sliceLastTurnsByUserBoundary` of `extractMessages`). */
	recallMessages?: HindsightMessage[];
	/** {@link MemoryTranscriptQuery.recallEntryIds}: the session entry each of `recallMessages` came from, in order. */
	recallEntryIds?: string[];
	/** {@link MemoryTranscriptQuery.residentTail}: entries in file order, the first of them at file order `from`. */
	residentTail?: { entries: SessionEntry[]; from: number };
}

function isHindsightRecord(entry: SessionEntry): boolean {
	return entry.type === "custom" && HINDSIGHT_TYPES.has(entry.customType);
}

/**
 * `state` with each Hindsight scope `replace` gives another name for renamed, in its records' scope fields and its
 * append claims; `state` itself where it renames none. The entries it renames are copies.
 */
function withScopesReplaced(
	state: MemoryTranscriptState,
	replace: (scope: string) => string | undefined,
): MemoryTranscriptState {
	let journal: SessionEntry[] | undefined;
	state.journal.forEach((entry, index) => {
		const scope = hindsightScopeOf(entry);
		const replacement = scope === undefined ? undefined : replace(scope);
		if (replacement !== undefined)
			(journal ??= state.journal.slice())[index] = withHindsightScope(entry, replacement);
	});
	let claims: MemoryClaim[] | undefined;
	state.claims.forEach((claim, index) => {
		const replacement = replace(claim.scope);
		if (replacement !== undefined) (claims ??= state.claims.slice())[index] = { ...claim, scope: replacement };
	});
	return journal || claims ? { ...state, ...(journal && { journal }), ...(claims && { claims }) } : state;
}

/**
 * What the records a build refused stored masked ({@link refusedRecordsMaskedScopes}): `all` where the build cannot
 * tell which scopes one stored masked, so the record it writes stores every scope masked; else the masked forms of
 * this user's key they store, each of which stays masked.
 */
export interface RefusedMaskedScopes {
	readonly all: boolean;
	readonly forms: ReadonlySet<string>;
}

const NONE_REFUSED: RefusedMaskedScopes = { all: false, forms: new Set() };

/** Raised where a scope must be stored masked and no key can be read or made: the record is left out. */
export class MaskedScopeKeyUnavailableError extends Error {
	constructor() {
		super("a Hindsight scope must be stored masked, and no key to mask it can be read or made");
		this.name = "MaskedScopeKeyUnavailableError";
	}
}

/**
 * `state` as a resume record stores it: each Hindsight scope in its masked form ({@link maskedScopeOf}) where the
 * session store mask holds a value the scope holds, where a record of this session stored the scope masked before
 * (`maskedScopes`, and the forms of `refused`), and every scope where `refused.all`, whatever the mask now holds;
 * undefined where the record stores the state as it is. The record then holds no part of such a scope, and
 * `maskedScopes` lists every masked form it stores. A read of the scope finds its state again
 * ({@link withScopesRestored}). Where no key can be read or made, a scope only the mask holds stays as it is, and the
 * record's literal search finds it; a scope stored masked before, or any scope under `refused.all`, throws
 * {@link MaskedScopeKeyUnavailableError}, which leaves the record out: such a scope is never stored as it is.
 */
export function maskMemoryTranscriptScopes(
	state: MemoryTranscriptState,
	holds: (text: string) => boolean,
	refused: RefusedMaskedScopes = NONE_REFUSED,
): MemoryTranscriptState | undefined {
	const all = refused.all || state.maskedEveryScope === true;
	const stored = new Set([...(state.maskedScopes ?? []), ...refused.forms]);
	const written = new Set(stored);
	const forms = new Map<string, string | undefined>();
	const masked = withScopesReplaced(state, scope => {
		if (isMaskedScope(scope)) return undefined;
		if (!forms.has(scope)) {
			// A scope stored masked before has its form in `stored`; telling which scopes those are needs the key.
			const required = all || stored.size > 0;
			const form = holds(scope) || required ? maskedScopeOf(scope) : undefined;
			if (form === undefined && required) throw new MaskedScopeKeyUnavailableError();
			const kept = form !== undefined && (all || stored.has(form) || holds(scope)) ? form : undefined;
			forms.set(scope, kept);
			if (kept !== undefined) written.add(kept);
		}
		return forms.get(scope);
	});
	// A build that masked nothing stores the state as it is: no field of this fix is added to such a record.
	if (masked === state && written.size === 0 && !all) return undefined;
	return {
		...masked,
		...(written.size > 0 && { maskedScopes: [...written].sort() }),
		...(all && { maskedEveryScope: true as const }),
		version: MEMORY_TRANSCRIPT_VERSION,
	};
}

/** What one stored record or kept policy says it stored masked: every scope, or these masked forms, of any key. */
interface StoredMasking {
	readonly all: boolean;
	readonly forms: readonly string[];
}

const EVERY_SCOPE: StoredMasking = { all: true, forms: [] };

/**
 * What `record`, a resume record as stored, stored masked, read without the key: every scope where it cannot be read
 * (it holds no memory-transcript state that decodes to one of this shape), was stored by a build of a later
 * memory-transcript version, itself stored every scope masked, or spells a masked form anywhere in a state of other
 * reducers that names no version, whose fields this build cannot know; else the masked forms it stores.
 */
function recordMasking(record: unknown): StoredMasking {
	const stored = storedStateOf(record);
	if (stored === undefined) return EVERY_SCOPE;
	const { state, digest } = stored;
	const version = state.version ?? MEMORY_TRANSCRIPT_VERSION;
	const later = !Number.isSafeInteger(version) || version > MEMORY_TRANSCRIPT_VERSION;
	if (later || state.maskedEveryScope !== undefined) return EVERY_SCOPE;
	let forms: string[];
	try {
		forms = [...storedMaskedScopes(state)];
	} catch {
		return EVERY_SCOPE;
	}
	// This version's layout, by its reducers or by the version it names: every masked form is in a field read here.
	const known = digest === sessionReducersDigest() || state.version === MEMORY_TRANSCRIPT_VERSION;
	return !known && holdsMaskedScope(state) ? EVERY_SCOPE : { all: false, forms };
}

/**
 * What `policy`, a compaction's {@link ResumeMaskPolicy} as stored, keeps: every scope where it says so, or where it
 * is not of that shape (a field this build does not know, a list of anything but masked forms); else its forms.
 */
function policyMasking(policy: unknown): StoredMasking {
	if (!isRecord(policy) || Object.keys(policy).some(key => key !== "maskedScopes" && key !== "maskedEveryScope")) {
		return EVERY_SCOPE;
	}
	if (policy.maskedEveryScope !== undefined) return EVERY_SCOPE;
	const forms = policy.maskedScopes ?? [];
	if (!Array.isArray(forms) || !forms.every(form => typeof form === "string" && isMaskedScope(form))) {
		return EVERY_SCOPE;
	}
	return { all: false, forms };
}

/**
 * What `refused`, the records a build did not compose on as they are stored, and `policies`, what records a write or a
 * copy left out of compactions on the build's path stored masked ({@link ResumeMaskPolicy}), stored masked: `all`
 * where any of them tells every scope ({@link recordMasking}, {@link policyMasking}) or stores a masked form this
 * user's key does not resolve (another key's, an older unkeyed form, or any while there is no key), with no form: the
 * record then stores every scope masked under this user's key and lists no form of another, so this user's key
 * resolves every form it holds and a later open with that key takes it. Else the forms they store, all of this user's
 * key. One that stores no masked form adds none. Never makes a key.
 */
export function refusedRecordsMaskedScopes(
	refused: readonly unknown[],
	policies: readonly unknown[] = [],
): RefusedMaskedScopes {
	const forms = new Set<string>();
	const add = (masking: StoredMasking): boolean => {
		for (const form of masking.forms) forms.add(form);
		return !masking.all;
	};
	const told =
		refused.every(record => add(recordMasking(record))) && policies.every(policy => add(policyMasking(policy)));
	return told && maskedScopesResolvable(forms) ? { all: false, forms } : { all: true, forms: new Set() };
}

/**
 * What a compaction keeps in the place of `record`, its resume record as stored, which a write or a copy leaves out
 * ({@link ResumeMaskPolicy}): what the record stored masked ({@link recordMasking}), joined with `kept`, the policy the
 * compaction held before; undefined where neither stores a masked form. Never reads or makes a key: a build that reads
 * the policy tells whose key each form is of ({@link refusedRecordsMaskedScopes}).
 */
export function keptResumeMaskPolicy(record: unknown, kept: unknown): ResumeMaskPolicy | undefined {
	const maskings = kept === undefined ? [recordMasking(record)] : [recordMasking(record), policyMasking(kept)];
	if (maskings.some(masking => masking.all)) return { maskedEveryScope: true };
	const forms = new Set(maskings.flatMap(masking => masking.forms));
	return forms.size > 0 ? { maskedScopes: [...forms].sort() } : undefined;
}

/**
 * Whether `state` spells a masked form anywhere, as text or in the UTF-16 codes a stored scope is spelled in: a
 * record of reducers this build does not read may store one in a field of its own that {@link storedMaskedScopes}
 * does not know.
 */
function holdsMaskedScope(state: MemoryTranscriptState): boolean {
	const text = stringifyDeepJson(state) ?? "";
	return maskedScopeSpelled(text);
}

/**
 * The memory-transcript state `record` stores, decoded under no reducer, so one of another reducer digest is read
 * too, with the digest of the reducers it was stored under; undefined where it holds none of this shape: a journal
 * and claims as lists.
 */
function storedStateOf(record: unknown): { state: MemoryTranscriptState; digest: unknown } | undefined {
	if (!isRecord(record) || !isRecord(record.reducers) || !isRecord(record.reducers.states)) return undefined;
	const encoded = record.reducers.states[memoryTranscriptReducer.id];
	if (typeof encoded !== "string") return undefined;
	try {
		const state = decodeEncodedJson(encoded);
		if (!isRecord(state) || !Array.isArray(state.journal) || !Array.isArray(state.claims)) return undefined;
		return { state: state as unknown as MemoryTranscriptState, digest: record.reducers.digest };
	} catch {
		return undefined;
	}
}

/** Every masked form `state` holds: in `maskedScopes`, in its records' scope fields and in its append claims. */
function* storedMaskedScopes(state: MemoryTranscriptState): Generator<string> {
	if (state.maskedScopes) yield* state.maskedScopes;
	for (const entry of state.journal) {
		const scope = isRecord(entry) ? hindsightScopeOf(entry) : undefined;
		if (scope !== undefined && isMaskedScope(scope)) yield scope;
	}
	for (const claim of state.claims) {
		const scope = isRecord(claim) ? claim.scope : undefined;
		if (typeof scope === "string" && isMaskedScope(scope)) yield scope;
	}
}

/**
 * `state` with the masked form of each of `scopes` ({@link maskedScopeOf}) read as that scope again, so a record that
 * stores a scope masked answers a read of it as a full read does, and the entries a later fold adds join the scope's
 * stored ones. Never stored as it is: a record built on it masks each such scope again
 * ({@link maskMemoryTranscriptScopes}). A state that holds no masked form is returned as it is, and this user's key is
 * read only for one that does.
 */
function withScopesRestored(state: MemoryTranscriptState, scopes: Iterable<string>): MemoryTranscriptState {
	if (storedMaskedScopes(state).next().done) return state;
	const forms = maskedScopeForms(scopes);
	return forms && forms.size > 0 ? withScopesReplaced(state, scope => forms.get(scope)) : state;
}

/** What `entry` keeps of a message when it is a stored state's frame of one ({@link frameOf}). */
function messageFrameOf(entry: SessionEntry): MessageFrameData | undefined {
	return entry.type === "custom" && entry.customType === MESSAGE_FRAME_TYPE
		? (entry.data as MessageFrameData)
		: undefined;
}

/**
 * `entry` as a stored state keeps it, without its body: a user, assistant or tool result message as a frame of its
 * position, its role, whether the Hindsight readers keep it and a result's call; any other message as its position,
 * since no memory reader reads it; a pending record of either mode without the text it sends (a retain's transcript,
 * a claim's parts, metadata and entities), which leaves it the record it was to every reader that does not read that
 * text; any other entry as the journal holds it, a position or a record that holds no text.
 */
function frameOf(entry: SessionEntry): SessionEntry {
	if (entry.type === "message") {
		const { message } = entry;
		if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") {
			return positionOf(entry);
		}
		const data: MessageFrameData = { role: message.role };
		if (messageEntryAt([entry], 0)) data.kept = true;
		if (message.role === "toolResult") data.toolCallId = message.toolCallId;
		if (message.role === "assistant") {
			const calls = message.content.filter(block => block.type === "toolCall").map(block => block.id);
			if (calls.length > 0) data.toolCalls = calls;
		}
		const { id, parentId, timestamp } = entry;
		return { type: "custom", customType: MESSAGE_FRAME_TYPE, id, parentId, timestamp, data };
	}
	if (entry.type !== "custom") return entry;
	const pending =
		entry.customType === HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE ||
		entry.customType === HINDSIGHT_APPEND_PENDING_ENTRY_TYPE;
	if (!isRecord(entry.data) || !isCodes(entry.data.scopeCodes)) return pending ? positionOf(entry) : entry;
	const record = pendingRecordOf(entry, fromCodes(entry.data.scopeCodes));
	if (record?.kind === "retain") return { ...entry, data: { ...record.data, transcriptParts: [] } };
	if (record?.kind === "append") return { ...entry, data: { ...record.data, parts: [], metadata: {}, entities: [] } };
	return pending ? positionOf(entry) : entry;
}

/** Whether `entry` is a user message that counts as a user turn ({@link isUserTurn}), whole or as a frame. */
function countsAsUserTurn(entry: SessionEntry): boolean {
	const frame = messageFrameOf(entry);
	return frame ? frame.role === "user" && frame.kept === true : isUserTurn(entry);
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

/** The tool call ids of a reply, whole or as a frame ({@link MessageFrameData.toolCalls}); none for any other entry. */
function toolCallsOf(entry: SessionEntry): string[] {
	const frame = messageFrameOf(entry);
	if (frame) return frame.toolCalls ?? [];
	return entry.type === "message" && entry.message.role === "assistant"
		? entry.message.content.filter(block => block.type === "toolCall").map(block => block.id)
		: [];
}

/**
 * Bound `bounded.toolResults` to the results a first append can name from the record. The result of call `C` stays
 * where it is a frame of the bounded journal (`framed`), or where a reply at or after `reach` calls `C`. `reach` is
 * the first-append reach at this bound, the oldest of the last `everyNTurns` user turns: the same index for every
 * scope without a position. Every other result is dropped, and the map is marked trimmed with the file orders whose
 * calls it still answers ({@link MemoryTranscriptState.toolResultsKept}). A later bound narrows that range, never
 * widens it: a result dropped before cannot come back.
 */
function trimToolResults(
	source: MemoryTranscriptState,
	bounded: MemoryTranscriptState,
	reach: number,
	framed: ReadonlySet<string>,
): void {
	const { journal, orders } = source;
	const calls = new Set<string>();
	for (let index = reach; index < journal.length; index++) {
		for (const call of toolCallsOf(journal[index]!)) calls.add(call);
	}
	const kept: Record<string, string> = Object.create(null);
	let dropped = false;
	for (const [call, id] of Object.entries(source.toolResults)) {
		if (!framed.has(id) && !calls.has(call)) {
			dropped = true;
			continue;
		}
		Object.defineProperty(kept, call, { value: id, enumerable: true, writable: true, configurable: true });
	}
	bounded.toolResults = kept;
	if (!dropped) return;
	const reachOrder = reach < journal.length ? orders[reach]! : source.nextOrder;
	const prior = source.toolResultsKept;
	bounded.toolResultsKept = {
		reach: Math.max(prior?.reach ?? reachOrder, reachOrder),
		until: prior?.until ?? source.nextOrder,
	};
}

/**
 * Keep body-free provenance for the bounded journal and for the claims/results its reads can name. With append mode
 * on, the tool results are those of {@link trimToolResults} at the first-append reach `reach`; with it off, none.
 * A prune or patch record stays only while it names a kept id.
 */
function boundTranscriptItems(
	source: MemoryTranscriptState,
	bounded: MemoryTranscriptState,
	reach: number,
): MemoryTranscriptState {
	const bodyIds = new Set<string>();
	for (const entry of bounded.journal) {
		if (
			messageFrameOf(entry) ||
			(entry.type === "custom" &&
				(entry.customType === HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE ||
					entry.customType === HINDSIGHT_APPEND_PENDING_ENTRY_TYPE))
		)
			bodyIds.add(entry.id);
	}
	if (memoryTranscriptSettings().appendEnabled) {
		trimToolResults(source, bounded, reach, bodyIds);
	} else {
		bounded.toolResults = Object.create(null);
		bounded.toolResultsComplete = false;
		delete bounded.toolResultsKept;
	}
	for (const id of Object.values(bounded.toolResults)) bodyIds.add(id);
	for (const claim of bounded.claims) bodyIds.add(claim.id);
	bounded.mutations = source.mutations.filter(mutation => mutation.targets.some(id => bodyIds.has(id)));
	const ids = new Set([...bodyIds, ...bounded.mutations.map(mutation => mutation.id)]);
	const byId = new Map(source.journal.map((entry, index) => [entry.id, { entry, index }]));
	const items: Record<string, MemoryTranscriptItem> = Object.create(null);
	for (const id of ids) {
		const held = byId.get(id);
		const prior = source.items[id];
		const line = held ? (storedSessionLine(held.entry) ?? prior?.line) : prior?.line;
		const digest = bodyIds.has(id)
			? held && held.index >= source.frames
				? memoryTranscriptBodyDigest(held.entry)
				: prior?.digest
			: undefined;
		items[id] = {
			order: held ? source.orders[held.index]! : prior!.order,
			...(line && { line }),
			...(digest && { digest }),
		};
	}
	bounded.items = items;
	return bounded;
}

/** Whether `journal[index]` is a user message the Hindsight readers keep (`messageEntryAt`), whole or as a frame. */
function isUserMessageAt(journal: readonly SessionEntry[], index: number): boolean {
	const frame = messageFrameOf(journal[index]!);
	return frame
		? frame.role === "user" && frame.kept === true
		: messageEntryAt(journal, index)?.message.role === "user";
}

/** Index in `journal` of the `turns`-th entry from its end that `matches`, at or before `before`; 0 when fewer. */
function nthFromEnd(
	journal: readonly SessionEntry[],
	turns: number,
	matches: (index: number) => boolean,
	before = journal.length - 1,
): number {
	if (!(turns > 0)) return before + 1;
	let seen = 0;
	for (let index = before; index >= 0; index--) {
		if (!matches(index)) continue;
		if (++seen >= turns) return index;
	}
	return 0;
}

/** The documents a scope's append claims and markers name. */
function documentsOf(journal: readonly SessionEntry[], scope: string): Set<string> {
	const documents = new Set<string>();
	for (const entry of journal) {
		const claim = appendClaimOf(entry, scope);
		if (claim) documents.add(fromCodes(claim.documentCodes));
		const marker = appendMarkerOf(entry, scope);
		if (marker) documents.add(fromCodes(marker.documentCodes));
	}
	return documents;
}

/**
 * The bounded form of `state` a record stores: the entries from where the next windows can start (a retain's position
 * entry, or its overlap turns before it, the turns of a first or forced retain or append, the recall query's turns)
 * and, before that, each scope's marker the position comes from with every newer one, each scope's newest pending
 * record with the entry it names, and each append document's newest claim and newest marker; any other entry is
 * dropped. Every entry it keeps it keeps without its body ({@link frameOf}), so its size follows the count of those
 * entries, not their text.
 */
function boundMemoryTranscript(state: MemoryTranscriptState): MemoryTranscriptState {
	// A record stores a scope the store mask holds masked, and a fold since then holds the scope itself: both forms
	// would bound as two scopes, each keeping only its own markers. The scope's own form takes its stored entries back.
	state = withScopesRestored(state, [
		...retainScopes(state.journal).keys(),
		...state.claims.map(claim => claim.scope),
	]);
	const { journal } = state;
	const settings = memoryTranscriptSettings();
	const lastTurns = settings.everyNTurns + settings.overlapTurns;
	const userMessage = (index: number) => isUserMessageAt(journal, index);
	const userTurn = (index: number) => countsAsUserTurn(journal[index]!);
	// Where a first append's window starts: every scope without a position reads from here, so the tool results kept
	// for such appends are bounded by it too ({@link trimToolResults}).
	const reach = nthFromEnd(journal, settings.everyNTurns, userTurn);
	let start = Math.min(
		nthFromEnd(journal, lastTurns + 1, userMessage),
		reach,
		nthFromEnd(journal, settings.recallTurns, userMessage),
	);
	if (settings.mnemopiEnabled) {
		const cursors = Object.values(state.mnemopiCursors);
		if (cursors.length === 0) {
			start = 0;
		} else {
			let totalUserTurns = state.userTurnsBefore;
			for (const entry of journal) if (countsAsUserTurn(entry)) totalUserTurns++;
			const minCursor = Math.min(...cursors);
			const unretained = Math.max(0, totalUserTurns - minCursor);
			start = Math.min(start, nthFromEnd(journal, Math.max(settings.mnemopiEveryNTurns, unretained), userTurn));
		}
	}
	const picks = new Set<number>();
	for (const scope of retainScopes(journal).keys()) {
		const position = retainedPosition(journal, scope);
		if (position.start) start = 0;
		else if (position.index !== -1) {
			// The entry the position names stays even with no overlap turns, where the window starts after it: a record
			// built on this state finds the position by that entry, and without it drops the scope's markers.
			start = Math.min(
				start,
				position.index,
				nthFromEnd(journal, settings.overlapTurns, userMessage, position.index),
			);
			for (let index = journal.length - 1; index >= 0; index--) {
				const named = markerPosition(journal[index]!, scope);
				if (named === undefined) continue;
				picks.add(index);
				if (named === journal[position.index]!.id) break;
			}
		}
		const pending = findNewestPendingIndex(journal, scope);
		if (pending !== -1) {
			picks.add(pending);
			const record = pendingRecordOf(journal[pending]!, scope)!;
			const last = journal.findIndex(entry => entry.id === fromCodes(record.data.lastEntryCodes));
			if (last !== -1) picks.add(last);
		}
		for (const document of documentsOf(journal, scope)) {
			const claim = journal.findLastIndex(entry => {
				const data = appendClaimOf(entry, scope);
				return data !== undefined && codesMatch(data.documentCodes, document);
			});
			if (claim !== -1) picks.add(claim);
			const marker = journal.findLastIndex(entry => {
				const data = appendMarkerOf(entry, scope);
				return data !== undefined && codesMatch(data.documentCodes, document);
			});
			if (marker !== -1) picks.add(marker);
		}
	}
	if (start === 0)
		return boundTranscriptItems(state, { ...state, journal: journal.map(frameOf), frames: journal.length }, reach);
	let userTurnsBefore = state.userTurnsBefore;
	let documentTimeBefore = state.documentTimeBefore;
	let claimsTrimmed = state.claimsTrimmed;
	const kept: SessionEntry[] = [];
	const keptOrders: number[] = [];
	journal.forEach((entry, index) => {
		if (index >= start || (picks.has(index) && isHindsightRecord(entry))) {
			kept.push(frameOf(entry));
			keptOrders.push(state.orders[index]!);
			return;
		}
		if (countsAsUserTurn(entry)) userTurnsBefore++;
		if (picks.has(index)) {
			kept.push(positionOf(entry));
			keptOrders.push(state.orders[index]!);
			return;
		}
		const time = nextDocumentTime([entry], Number.NEGATIVE_INFINITY);
		if (Number.isFinite(time)) documentTimeBefore = Math.max(documentTimeBefore ?? time - 1, time - 1);
		if (entry.type === "custom" && entry.customType === HINDSIGHT_APPEND_PENDING_ENTRY_TYPE) claimsTrimmed = true;
	});
	const picked = kept.length - (journal.length - start);
	return boundTranscriptItems(
		state,
		{
			...state,
			journal: kept,
			orders: keptOrders,
			frames: kept.length,
			bound: picked,
			userTurnsBefore,
			...(documentTimeBefore !== undefined && { documentTimeBefore }),
			claimsTrimmed,
		},
		reach,
	);
}

/** Index of the newest pending record of `scope` whose last entry `journal` holds, as `newestPendingRecord` finds it. */
function findNewestPendingIndex(journal: readonly SessionEntry[], scope: string): number {
	const id = newestPendingRecord(journal, scope);
	return id === undefined ? -1 : journal.findIndex(entry => entry.id === id);
}

/** Whether every entry the `turns` newest entries that match need from the end lies at or after `bound`. */
function reaches(
	journal: readonly SessionEntry[],
	bound: number,
	turns: number,
	matches: (index: number) => boolean,
	before = journal.length - 1,
): boolean {
	if (!(turns > 0)) return true;
	let seen = 0;
	for (let index = before; index >= bound; index--) if (matches(index) && ++seen >= turns) return true;
	return false;
}

/**
 * Throws where a read for `query` names an entry the bound of a bounded state dropped: a position whose marker names
 * an entry the state does not hold, a pending record of the scope that names one, a window that reaches back past the
 * whole entries, an append document whose state or whole text needs a dropped claim, a recall query's turns.
 */
function checkMemoryTranscriptBound(state: MemoryTranscriptState, bound: number, query: MemoryTranscriptQuery): void {
	const { journal } = state;
	const ids = new Set(journal.map(entry => entry.id));
	const userMessage = (index: number) => isUserMessageAt(journal, index);
	const fail = (what: string): never => {
		throw pastReducerBound(memoryTranscriptReducer, what);
	};
	if (query.recallTurns !== undefined && !reaches(journal, bound, query.recallTurns, userMessage)) {
		fail("a recall query's turns from before the cut");
	}
	const { scope } = query;
	if (scope === undefined) return;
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
			if (lastTurns > 0 && !reaches(journal, bound, lastTurns + 1, userMessage)) {
				fail("a first retain's turns from before the cut");
			}
		} else {
			if (position.index < bound) fail("a retain position from before the cut");
			if (overlapTurns > 0 && !reaches(journal, bound, overlapTurns, userMessage, position.index)) {
				fail("a retain's overlap turns from before the cut");
			}
			if (forced && lastTurns > 0 && !reaches(journal, bound, lastTurns, userMessage)) {
				fail("a forced retain's turns from before the cut");
			}
		}
	}
	if (query.append) {
		if (position.start) fail("an append window from the session's start");
		if (position.index === -1) {
			const userTurn = (index: number) => countsAsUserTurn(journal[index]!);
			if (query.append.everyNTurns > 0 && !reaches(journal, bound, query.append.everyNTurns + 1, userTurn)) {
				fail("a first append's turns from before the cut");
			}
		} else if (position.index < bound - 1) fail("an append position from before the cut");
	}
	if (query.documentId !== undefined && state.claimsTrimmed && !query.resolveDocuments) {
		if (query.documentText) fail("a replace of the whole append document");
		const appendState = findAppendState(journal, scope, query.documentId);
		if (!appendState.written) fail("whether the bank kept an append claim from before the cut");
	}
}

/**
 * The first index `nextRetainWindow` reads back to for `options`, by `position` of its scope: every message after the
 * position and its overlap turns before it, the turns of a forced retain, or without a position the window's turns and
 * one user turn before them; `journal.length` where it reads none.
 */
function retainReach(
	journal: readonly SessionEntry[],
	position: { index: number; start: boolean },
	options: RetainWindowOptions,
): number {
	const userMessage = (index: number) => isUserMessageAt(journal, index);
	const lastTurns = options.everyNTurns + options.overlapTurns;
	if (position.start) return 0;
	if (position.index === -1) return lastTurns > 0 ? nthFromEnd(journal, lastTurns + 1, userMessage) : journal.length;
	let reach = position.index + 1;
	if (options.overlapTurns > 0) {
		reach = Math.min(reach, nthFromEnd(journal, options.overlapTurns, userMessage, position.index));
	}
	if (options.forced && lastTurns > 0) reach = Math.min(reach, nthFromEnd(journal, lastTurns, userMessage));
	return reach;
}

/**
 * The first index `nextAppendWindow` reads messages from: the entry after `position`, or without one the user turn
 * before its last `everyNTurns`; `journal.length` where it reads none.
 */
function appendReach(
	journal: readonly SessionEntry[],
	position: { index: number; start: boolean },
	everyNTurns: number,
): number {
	if (position.index !== -1 || position.start) return position.index + 1;
	if (!(everyNTurns > 0)) return journal.length;
	return nthFromEnd(journal, everyNTurns + 1, index => countsAsUserTurn(journal[index]!));
}

/**
 * `journal` with each entry at `indexes`, one a stored state keeps without its body, replaced by the entry `history`
 * reads under its id, in one read; `journal` itself when there is none. Throws ({@link unmatchedReducerBody}) where the
 * caller gives no reader, its reader holds no entry under the id or another kind of entry, or the entry's body digest
 * disagrees with the record: the read then needs the session's older entries as the transcript holds them.
 */
function readBodies(
	journal: readonly SessionEntry[],
	indexes: readonly number[],
	history: SessionEntryReader | undefined,
	items: Readonly<Record<string, MemoryTranscriptItem>>,
): readonly SessionEntry[] {
	if (indexes.length === 0) return journal;
	if (!history)
		throw unmatchedReducerBody(memoryTranscriptReducer, "an entry from before the cut, and no reader of them");
	const read = history(indexes.map(index => journal[index]!.id));
	const whole = [...journal];
	indexes.forEach((index, at) => {
		const frame = journal[index]!;
		const entry = read[at];
		const message = messageFrameOf(frame);
		const same =
			entry?.id === frame.id &&
			(message
				? entry.type === "message" && entry.message.role === message.role
				: entry.type === "custom" && frame.type === "custom" && entry.customType === frame.customType);
		if (!entry || !same)
			throw unmatchedReducerBody(memoryTranscriptReducer, "an entry from before the cut the reader lacks");
		if (items[frame.id]?.digest !== memoryTranscriptBodyDigest(entry)) {
			throw unmatchedReducerBody(
				memoryTranscriptReducer,
				"a stored body whose effective digest disagrees with the record",
			);
		}
		whole[index] = entry;
	});
	return whole;
}

/**
 * The entries a full-session retain validates and extends its transcript cache over
 * ({@link MemoryTranscriptQuery.residentTail}): the fold's tail, which the manager holds whole. Where the newest entry
 * the cache covers, at file order `from`, lies before the tail (a compaction since moved the cut past it), the frames
 * from that entry to the tail come first, each message a Hindsight transcript keeps read whole through `history`, its
 * digest checked ({@link readBodies}). The tail alone where the state lacks a frame of that run (the bound dropped
 * one) or the reader cannot give a body as the record holds it: the retain cannot follow the cut, and reads the whole
 * transcript instead.
 */
function residentEntries(
	state: MemoryTranscriptState,
	from: number | undefined,
	history: SessionEntryReader | undefined,
): { entries: SessionEntry[]; from: number } {
	const { journal, frames, orders } = state;
	const tail = journal.slice(frames);
	const tailFrom = state.nextOrder - tail.length;
	if (from === undefined || from >= tailFrom || !history) return { entries: tail, from: tailFrom };
	// Back from the tail over frames that each hold the entry just before the next in file order, to the one at `from`.
	const offset = tailFrom - frames;
	let start = frames;
	while (start > 0 && offset + start > from && orders[start - 1] === offset + start - 1) start--;
	if (offset + start !== from) return { entries: tail, from: tailFrom };
	const run = journal.slice(start, frames);
	const kept: number[] = [];
	run.forEach((entry, index) => {
		if (messageFrameOf(entry)?.kept) kept.push(index);
	});
	try {
		return { entries: [...readBodies(run, kept, history, state.items), ...tail], from };
	} catch (error) {
		if (error instanceof SessionHistoryNotLoadedError) return { entries: tail, from: tailFrom };
		throw error;
	}
}

interface TranscriptBodyPlan {
	readonly needed: Set<number>;
	readonly firstAppendFrom: number | undefined;
}

/** The body positions a query reads, decided only from its captured state, before any storage I/O. */
function transcriptBodyPlan(state: MemoryTranscriptState, query: MemoryTranscriptQuery): TranscriptBodyPlan {
	const { journal, frames } = state;
	const needed = new Set<number>();
	let keptFrom = frames;
	let appendFrom = frames;
	/**
	 * Where a first append's window starts: the oldest of its last `everyNTurns` user turns, not the user turn before
	 * them that `appendFrom` reaches back to. With no more user turns than that the window starts at 0; the bound check
	 * then refuses a state that dropped entries, and for one that dropped none `appendFrom` is 0, so its results are all
	 * read whole.
	 */
	let firstAppendFrom: number | undefined;
	const turns = query.recallTurns;
	// `sliceLastTurnsByUserBoundary` keeps no message for a count of 0 or less, and all for one that is not a number.
	if (turns !== undefined && !(turns <= 0)) {
		keptFrom = turns > 0 ? nthFromEnd(journal, turns, index => isUserMessageAt(journal, index)) : 0;
	}
	const { scope } = query;
	if (scope !== undefined) {
		const position = retainedPosition(journal, scope);
		if (query.retain) keptFrom = Math.min(keptFrom, retainReach(journal, position, query.retain));
		if (query.append) {
			const { everyNTurns } = query.append;
			appendFrom = appendReach(journal, position, everyNTurns);
			if (position.index === -1 && !position.start) {
				firstAppendFrom = nthFromEnd(journal, everyNTurns, index => countsAsUserTurn(journal[index]!));
			}
		}
		const unfinished = findUnfinishedRecord(journal, scope);
		if (unfinished && unfinished.index < frames && !query.metadataOnly) needed.add(unfinished.index);
		const { documentId } = query;
		if (documentId !== undefined && query.documentText) {
			for (let index = 0; index < frames; index++) {
				const claim = appendClaimOf(journal[index]!, scope);
				if (claim && codesMatch(claim.documentCodes, documentId)) needed.add(index);
			}
		}
	}
	for (let index = Math.min(keptFrom, appendFrom); index < frames; index++) {
		const frame = messageFrameOf(journal[index]!);
		if (frame && (index >= appendFrom || (index >= keptFrom && frame.kept))) needed.add(index);
	}
	return { needed, firstAppendFrom };
}

/**
 * Ancillary bodies are selected from ids/flags captured in the record, never discovered by a storage scan. A first
 * append reads each call of its window's replies by `toolResults`. Where a bound trimmed that map, a call it holds no
 * result for is answered (it has none) only in a reply whose file order the map still answers
 * ({@link MemoryTranscriptState.toolResultsKept}); any other such call may have lost its result to the trim, and the
 * read is refused ({@link FIRST_APPEND_PAST_KEPT_RESULTS}), so the operation answers from a whole read.
 */
function extraBodyIds(
	state: MemoryTranscriptState,
	query: MemoryTranscriptQuery,
	firstAppendFrom: number | undefined,
): Set<string> {
	const ids = new Set<string>();
	if (query.resolveAppendResults && firstAppendFrom !== undefined) {
		if (!state.toolResultsComplete)
			throw pastReducerBound(memoryTranscriptReducer, "an append whose result index is incomplete");
		const kept = state.toolResultsKept;
		for (let index = firstAppendFrom; index < state.journal.length; index++) {
			const calls = toolCallsOf(state.journal[index]!);
			if (calls.length === 0) continue;
			const order = state.orders[index]!;
			const answered = kept === undefined || (order >= kept.reach && order < kept.until);
			for (const call of calls) {
				const id = state.toolResults[call];
				if (typeof id === "string") ids.add(id);
				else if (!answered) throw pastReducerBound(memoryTranscriptReducer, FIRST_APPEND_PAST_KEPT_RESULTS);
			}
		}
	}
	if (query.resolveDocuments && query.documentId !== undefined && query.documentText) {
		for (const claim of state.claims) {
			if (claim.scope === query.scope && claim.documentId === query.documentId) ids.add(claim.id);
		}
	}
	return ids;
}

/** Resolve cursor windows and cadence against this operation's captured fold, not a later append. */
function resolveMemoryTranscriptQuery(
	state: MemoryTranscriptState,
	query: MemoryTranscriptQuery,
): MemoryTranscriptQuery {
	if (query.afterUserTurn === undefined && query.gate === undefined) return query;
	let turns = state.userTurnsBefore;
	for (const entry of state.journal) if (countsAsUserTurn(entry)) turns++;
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

/** Capture the complete id/range plan, patches included, before the memory operation starts I/O. */
export function memoryTranscriptWindow(
	state: MemoryTranscriptState,
	query: MemoryTranscriptQuery,
): SessionReducerWindowPlan {
	query = resolveMemoryTranscriptQuery(state, query);
	if (query.scope !== undefined) state = withScopesRestored(state, [query.scope]);
	if (state.bound !== undefined) checkMemoryTranscriptBound(state, state.bound, query);
	const { needed, firstAppendFrom } = transcriptBodyPlan(state, query);
	const ids = new Set([...needed].map(index => state.journal[index]!.id));
	for (const id of extraBodyIds(state, query, firstAppendFrom)) ids.add(id);
	for (const mutation of state.mutations) if (mutation.targets.some(id => ids.has(id))) ids.add(mutation.id);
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
	};
}

/** The member's synchronous refusal is unchanged; the release adapter explicitly resolves ancillary bodies. */
function readableJournal(
	state: MemoryTranscriptState,
	query: MemoryTranscriptQuery,
	history: SessionEntryReader | undefined,
): readonly SessionEntry[] {
	if (state.frames === 0) return state.journal;
	const { needed, firstAppendFrom } = transcriptBodyPlan(state, query);
	const extra = extraBodyIds(state, query, firstAppendFrom);
	const byId = new Map(state.journal.map((entry, index) => [entry.id, index]));
	const outside: string[] = [];
	for (const id of extra) {
		const at = byId.get(id);
		if (at === undefined) outside.push(id);
		else if (at < state.frames) needed.add(at);
	}
	let whole = readBodies(state.journal, [...needed], history, state.items);
	if (outside.length > 0) {
		if (!history) throw unmatchedReducerBody(memoryTranscriptReducer, "an ancillary body with no reader");
		const fetched = history(outside);
		const additions = outside
			.map((id, at) => {
				const entry = fetched[at];
				if (!entry || entry.id !== id || state.items[id]?.digest !== memoryTranscriptBodyDigest(entry)) {
					throw unmatchedReducerBody(memoryTranscriptReducer, "an ancillary body whose id or digest disagrees");
				}
				return entry;
			})
			.sort((a, b) => state.items[a.id]!.order - state.items[b.id]!.order);
		const merged: SessionEntry[] = [];
		let added = 0;
		whole.forEach((entry, index) => {
			while (added < additions.length && state.items[additions[added]!.id]!.order < state.orders[index]!)
				merged.push(additions[added++]!);
			merged.push(entry);
		});
		merged.push(...additions.slice(added));
		whole = merged;
	}
	if (firstAppendFrom === undefined || query.resolveAppendResults) return whole;
	return readBodies(
		whole,
		firstAppendResults(whole, firstAppendFrom, state.bound !== undefined),
		history,
		state.items,
	);
}

/**
 * The indexes before `from` of the results a first append reads that a record stored without their bodies: for each
 * call of a reply of its window (from `from` on) that no result from `from` on answers, the newest earlier result of
 * that call. Where the bound dropped entries (`dropped`), throws for such a call with no earlier result: a
 * whole-session read reads results from the session's start, so a dropped entry may hold it (a call id seen again
 * after its result).
 */
function firstAppendResults(journal: readonly SessionEntry[], from: number, dropped: boolean): number[] {
	const open = new Set<string>();
	for (let index = from; index < journal.length; index++) {
		const entry = journal[index]!;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		for (const block of entry.message.content) if (block.type === "toolCall") open.add(block.id);
	}
	for (let index = from; index < journal.length; index++) {
		const entry = journal[index]!;
		if (entry.type === "message" && entry.message.role === "toolResult") open.delete(entry.message.toolCallId);
	}
	const results: number[] = [];
	for (let index = from - 1; index >= 0 && open.size > 0; index--) {
		const entry = journal[index]!;
		const frame = messageFrameOf(entry);
		const callId =
			frame?.toolCallId ??
			(entry.type === "message" && entry.message.role === "toolResult" ? entry.message.toolCallId : undefined);
		if (callId === undefined || !open.delete(callId)) continue;
		if (frame) results.push(index);
	}
	if (dropped && open.size > 0) {
		throw pastReducerBound(memoryTranscriptReducer, "a first append's tool result from before the cut");
	}
	return results;
}

/** The transcript readers of the memory backends as one fold over every entry of the file. */
export const memoryTranscriptReducer: SessionReducer<
	MemoryTranscriptState,
	MemoryTranscriptAnswer,
	MemoryTranscriptQuery
> = {
	id: "core.memory-transcript",
	// 5: a bound trims the tool results to what a first append can name and marks the map (`toolResultsKept`).
	// 6: a record stores a Hindsight scope the store mask holds in a keyed masked form (`maskedScopes`). A reader of 5
	// would read that form as another scope and find no state for the scope; the new digest makes it refuse the record.
	version: MEMORY_TRANSCRIPT_VERSION,
	scope: "file",
	retains:
		"by id and without their bodies, the messages and Hindsight records from each scope's retain position entry " +
		"and from where the next retain, append and recall windows can start, by the memory settings; before that " +
		"each scope's position marker and newer markers, newest pending record and append documents' newest claim " +
		"and marker",
	init: () => ({
		journal: [],
		orders: [],
		nextOrder: 0,
		frames: 0,
		userTurnsBefore: 0,
		claimsTrimmed: false,
		items: Object.create(null),
		mutations: [],
		toolResults: Object.create(null),
		toolResultsComplete: true,
		claims: [],
		mnemopiCursors: Object.create(null),
	}),
	step(state, entry) {
		const kept = entry.type === "message" || isHindsightRecord(entry) ? entry : positionOf(entry);
		const line = storedSessionLine(entry);
		if (line && kept !== entry) rememberStoredSessionLine(kept, line);
		state.journal.push(kept);
		state.orders.push(state.nextOrder++);
		if (entry.type === "custom") {
			const targets =
				(isEntryPatchRecord(entry) ? entryPatchesOf(entry)?.map(patch => patch.entryId) : undefined) ??
				toolResultPruneTargets(entry);
			if (targets.length > 0) state.mutations.push({ id: entry.id, customType: entry.customType, targets });
		}
		if (entry.type === "message" && entry.message.role === "toolResult") {
			Object.defineProperty(state.toolResults, entry.message.toolCallId, {
				value: entry.id,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
		if (
			entry.type === "custom" &&
			entry.customType === HINDSIGHT_APPEND_PENDING_ENTRY_TYPE &&
			isRecord(entry.data) &&
			isCodes(entry.data.scopeCodes)
		) {
			const scope = fromCodes(entry.data.scopeCodes);
			const claim = appendClaimOf(entry, scope);
			if (claim) state.claims.push({ id: entry.id, scope, documentId: fromCodes(claim.documentCodes) });
		}
		if (
			entry.type === "custom" &&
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
	},
	bound: boundMemoryTranscript,
	read(state, now, query, history) {
		query = resolveMemoryTranscriptQuery(state, query);
		if (query.scope !== undefined) state = withScopesRestored(state, [query.scope]);
		if (state.bound !== undefined) checkMemoryTranscriptBound(state, state.bound, query);
		const journal = readableJournal(state, query, history);
		let userTurns = state.userTurnsBefore;
		for (const entry of journal) if (countsAsUserTurn(entry)) userTurns++;
		const documentTime = Math.max(
			nextDocumentTime(journal, now),
			state.documentTimeBefore === undefined ? now : state.documentTimeBefore + 1,
		);
		const answer: MemoryTranscriptAnswer = { userTurns, documentTime };
		if (query.recallTurns !== undefined) {
			const from = state.bound ?? 0;
			if (query.recallEntryIds) {
				const kept: HindsightMessageEntry[] = [];
				for (let index = from; index < journal.length; index++) {
					const message = messageEntryAt(journal, index);
					if (message) kept.push(message);
				}
				// The slice is a suffix of what it was given.
				const recallMessages = sliceLastTurnsByUserBoundary(
					kept.map(entry => entry.message),
					query.recallTurns,
				);
				answer.recallMessages = recallMessages;
				answer.recallEntryIds = kept.slice(kept.length - recallMessages.length).map(entry => entry.entryId);
			} else {
				answer.recallMessages = sliceLastTurnsByUserBoundary(extractMessagesFrom(journal, from), query.recallTurns);
			}
		}
		if (query.hasEntry !== undefined) answer.hasEntry = journal.some(entry => entry.id === query.hasEntry);
		if (query.residentTail) answer.residentTail = residentEntries(state, query.residentTail.from, history);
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
			answer.unfinished = { ...record, entryId: journal[index]!.id, lastEntryId: journal[lastIndex]!.id };
			if (!query.metadataOnly) {
				if (unfinished.kind === "retain") answer.unfinishedRetain = unfinishedRetainOf(journal, unfinished);
				else answer.unfinishedAppend = unfinishedAppendOf(journal, unfinished);
			}
		}
		answer.newestPending = newestPendingRecord(journal, scope);
		if (query.completing) {
			const { pendingEntryId, lastEntryId } = query.completing;
			const last = journal.findIndex(entry => entry.id === lastEntryId);
			answer.mayComplete = answer.newestPending === pendingEntryId && last !== -1 && last >= position.index;
		}
		if (query.retain) answer.retainWindow = nextRetainWindow(journal, scope, query.retain);
		if (query.append) {
			answer.appendWindow = nextAppendWindow(journal, scope, query.append.everyNTurns, query.append.options).map(
				({ index: _index, ...record }) => record,
			);
		}
		if (query.documentId !== undefined) {
			answer.appendState = findAppendState(journal, scope, query.documentId);
			if (query.documentText) {
				const request = query.documentRequest;
				const before =
					request?.before === undefined ? journal.length : journal.findIndex(entry => entry.id === request.before);
				if (before === -1) throw pastReducerBound(memoryTranscriptReducer, "an append claim the reader lacks");
				answer.documentText = appendRequestText(
					journal,
					scope,
					query.documentId,
					request?.replace ?? true,
					request?.parts ?? [],
					before,
				);
				answer.documentEntities = appendDocumentEntities(
					journal,
					scope,
					query.documentId,
					request?.entities ?? [],
					before,
				);
			}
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
		typeof state.claimsTrimmed === "boolean" &&
		Array.isArray(state.orders) &&
		state.orders.length === state.journal.length &&
		state.orders.every(
			(order, index, orders) =>
				Number.isSafeInteger(order) && order >= 0 && (index === 0 || order > orders[index - 1]),
		) &&
		Number.isSafeInteger(state.nextOrder) &&
		isRecord(state.items) &&
		Object.values(state.items).every(
			item =>
				isRecord(item) &&
				Number.isSafeInteger(item.order) &&
				(item.digest === undefined || (typeof item.digest === "string" && /^[0-9a-f]{64}$/.test(item.digest))) &&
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
		Array.isArray(state.mutations) &&
		state.mutations.every(
			mutation =>
				isRecord(mutation) &&
				typeof mutation.id === "string" &&
				typeof mutation.customType === "string" &&
				Array.isArray(mutation.targets) &&
				mutation.targets.every(id => typeof id === "string"),
		) &&
		isRecord(state.toolResults) &&
		Object.values(state.toolResults).every(id => typeof id === "string") &&
		typeof state.toolResultsComplete === "boolean" &&
		(state.toolResultsKept === undefined ||
			(isRecord(state.toolResultsKept) &&
				Number.isSafeInteger(state.toolResultsKept.reach) &&
				Number.isSafeInteger(state.toolResultsKept.until))) &&
		Array.isArray(state.claims) &&
		state.claims.every(
			claim =>
				isRecord(claim) &&
				typeof claim.id === "string" &&
				typeof claim.scope === "string" &&
				typeof claim.documentId === "string",
		) &&
		isRecord(state.mnemopiCursors) &&
		Object.values(state.mnemopiCursors).every(Number.isSafeInteger) &&
		(state.bound === undefined || Number.isSafeInteger(state.bound)) &&
		(state.maskedScopes === undefined ||
			(Array.isArray(state.maskedScopes) &&
				state.maskedScopes.every(form => typeof form === "string" && isMaskedScope(form)))) &&
		(state.version === undefined || state.version === MEMORY_TRANSCRIPT_VERSION) &&
		(state.maskedEveryScope === undefined || state.maskedEveryScope === true) &&
		// A masked form this user's key does not resolve names a scope no read here can find: such a record is refused,
		// and the session is read whole, as with no record.
		maskedScopesResolvable(storedMaskedScopes(state as unknown as MemoryTranscriptState)),
};

/** Fill physical provenance from the writer's observed lines, and reapply admission after adding range metadata. */
export function sealMemoryTranscriptRanges(
	record: ResumeRecord,
	lineOf: (id: string) => StoredSessionLine | undefined,
	complete: boolean,
): ResumeRecord | undefined {
	if (!Object.hasOwn(record.reducers.states, memoryTranscriptReducer.id)) return record;
	const decoded = decodeReducerState(record.reducers, memoryTranscriptReducer.id);
	if (!memoryTranscriptReducer.validate(decoded)) return record;
	const cut = lineOf(record.cutEntryId);
	if (!cut) return undefined;
	const items: Record<string, MemoryTranscriptItem> = Object.create(null);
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
		if (line.start !== item.line?.start || line.bytes !== item.line?.bytes) changed = true;
	}
	const plan = coalesceStoredSessionLines(
		Object.values(items).map(item => item.line!),
		MEMORY_TRANSCRIPT_RANGE_GAP,
	);
	if (plan.bytes > MEMORY_TRANSCRIPT_RANGE_LIMIT) {
		logger.warn("Compaction written without its resume record: memory ranges exceed the physical read limit", {
			bytes: plan.bytes,
			limit: MEMORY_TRANSCRIPT_RANGE_LIMIT,
			cutEntryId: record.cutEntryId,
		});
		return undefined;
	}
	if (!changed) return record;
	decoded.items = items;
	return {
		...record,
		reducers: {
			...record.reducers,
			states: { ...record.reducers.states, [memoryTranscriptReducer.id]: encodeReducerState(decoded) },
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

/** A memory operation's synchronous reducer answer, with only its captured older bodies read asynchronously. */
export function readMemoryTranscript(
	session: SessionJournalView,
	query: MemoryTranscriptQuery,
	cache?: SessionReducerWindowCache,
): Promise<MemoryTranscriptAnswer> {
	return session.readReducerWindow(
		memoryTranscriptReducer,
		{ ...query, resolveAppendResults: true, resolveDocuments: true },
		memoryTranscriptWindow,
		undefined,
		cache,
	);
}
