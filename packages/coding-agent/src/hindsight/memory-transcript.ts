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
import { isRecord } from "@oh-my-pi/pi-utils";
import { isSettingsInitialized, Settings } from "../config/settings";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { cfgMnemopiRecallContextTurns } from "../mnemopi/settings";
import type { SessionEntry } from "../session/session-entries";
import {
	pastReducerBound,
	positionOf,
	type SessionEntryReader,
	type SessionReducer,
} from "../session/session-reducers";
import {
	type AppendDocumentState,
	appendClaimOf,
	appendMarkerOf,
	appendRequestText,
	findAppendState,
	HINDSIGHT_APPEND_ENTRY_TYPE,
	HINDSIGHT_APPEND_PENDING_ENTRY_TYPE,
	nextAppendWindow,
} from "./append-entry";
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
} from "./retain-entry";
import {
	cfgHindsightRecallContextTurns,
	cfgHindsightRetainEveryNTurns,
	cfgHindsightRetainOverlapTurns,
} from "./settings";
import {
	type AppendEntryRecord,
	type AppendExtractOptions,
	extractMessagesFrom,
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
}

/** {@link MemoryTranscriptSettings} by this thread's settings; with settings nobody loaded, the defaults. */
export function memoryTranscriptSettings(): MemoryTranscriptSettings {
	if (!isSettingsInitialized()) {
		return {
			everyNTurns: cfgHindsightRetainEveryNTurns.default,
			overlapTurns: cfgHindsightRetainOverlapTurns.default,
			recallTurns: Math.max(cfgMnemopiRecallContextTurns.default, cfgHindsightRecallContextTurns.default),
		};
	}
	const settings = Settings.instance;
	const backend = cfgMemoryBackend.get(settings);
	return {
		everyNTurns: cfgHindsightRetainEveryNTurns.get(settings),
		overlapTurns: cfgHindsightRetainOverlapTurns.get(settings),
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

/** State of {@link memoryTranscriptReducer}. */
export interface MemoryTranscriptState {
	/**
	 * Every entry of the file in order, a message or a Hindsight record whole and any other entry as a frame; its first
	 * {@link frames} entries are a stored state's, each without its body ({@link frameOf}).
	 */
	journal: SessionEntry[];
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
}

/** The `customType` of a message a stored state keeps without its body ({@link frameOf}). */
const MESSAGE_FRAME_TYPE = "memory-transcript-message";

/** What a stored state keeps of a message the memory readers read, besides its position: none of its text. */
interface MessageFrameData {
	role: "user" | "assistant" | "toolResult";
	/** The Hindsight readers keep it (`messageEntryAt`): a user message that counts as a turn, a reply with text. */
	kept?: true;
	/** A tool result's call: the append mode reads a call's result by it. */
	toolCallId?: string;
}

/** What a read names: a Hindsight scope and the windows, document and recall turns it asks for. */
export interface MemoryTranscriptQuery {
	readonly scope?: string;
	readonly retain?: RetainWindowOptions;
	readonly append?: { readonly everyNTurns: number; readonly options: AppendExtractOptions };
	readonly documentId?: string;
	/** Ask for the document's whole text, as a replace sends it ({@link appendRequestText}). */
	readonly documentText?: boolean;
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
	/** `findUnfinishedRecord` of the scope. */
	unfinished?: UnfinishedTranscriptRecord;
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
	/** The messages of the newest `recallTurns` user turns (`sliceLastTurnsByUserBoundary` of `extractMessages`). */
	recallMessages?: HindsightMessage[];
}

function isHindsightRecord(entry: SessionEntry): boolean {
	return entry.type === "custom" && HINDSIGHT_TYPES.has(entry.customType);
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
		const { id, parentId, timestamp } = entry;
		return { type: "custom", customType: MESSAGE_FRAME_TYPE, id, parentId, timestamp, data };
	}
	if (entry.type !== "custom" || !isRecord(entry.data) || !isCodes(entry.data.scopeCodes)) return entry;
	const record = pendingRecordOf(entry, fromCodes(entry.data.scopeCodes));
	if (record?.kind === "retain") return { ...entry, data: { ...record.data, transcriptParts: [] } };
	if (record?.kind === "append") return { ...entry, data: { ...record.data, parts: [], metadata: {}, entities: [] } };
	return entry;
}

/** Whether `entry` is a user message that counts as a user turn ({@link isUserTurn}), whole or as a frame. */
function countsAsUserTurn(entry: SessionEntry): boolean {
	const frame = messageFrameOf(entry);
	return frame ? frame.role === "user" && frame.kept === true : isUserTurn(entry);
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
	const { journal } = state;
	const settings = memoryTranscriptSettings();
	const lastTurns = settings.everyNTurns + settings.overlapTurns;
	const userMessage = (index: number) => isUserMessageAt(journal, index);
	const userTurn = (index: number) => countsAsUserTurn(journal[index]!);
	let start = Math.min(
		nthFromEnd(journal, lastTurns + 1, userMessage),
		nthFromEnd(journal, settings.everyNTurns, userTurn),
		nthFromEnd(journal, settings.recallTurns, userMessage),
	);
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
	if (start === 0) return { ...state, journal: journal.map(frameOf), frames: journal.length };
	let userTurnsBefore = state.userTurnsBefore;
	let documentTimeBefore = state.documentTimeBefore;
	let claimsTrimmed = state.claimsTrimmed;
	const kept: SessionEntry[] = [];
	journal.forEach((entry, index) => {
		if (index >= start || (picks.has(index) && isHindsightRecord(entry))) {
			kept.push(frameOf(entry));
			return;
		}
		if (countsAsUserTurn(entry)) userTurnsBefore++;
		if (picks.has(index)) {
			kept.push(positionOf(entry));
			return;
		}
		const time = nextDocumentTime([entry], Number.NEGATIVE_INFINITY);
		if (Number.isFinite(time)) documentTimeBefore = Math.max(documentTimeBefore ?? time - 1, time - 1);
		if (entry.type === "custom" && entry.customType === HINDSIGHT_APPEND_PENDING_ENTRY_TYPE) claimsTrimmed = true;
	});
	const picked = kept.length - (journal.length - start);
	return {
		journal: kept,
		frames: kept.length,
		bound: picked,
		userTurnsBefore,
		...(documentTimeBefore !== undefined && { documentTimeBefore }),
		claimsTrimmed,
	};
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
	if (query.documentId !== undefined && state.claimsTrimmed) {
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
 * reads under its id, in one read; `journal` itself when there is none. Throws where the caller gives no reader, or its
 * reader holds no entry under the id or another kind of entry: the read then needs the session's older entries loaded.
 */
function readBodies(
	journal: readonly SessionEntry[],
	indexes: readonly number[],
	history: SessionEntryReader | undefined,
): readonly SessionEntry[] {
	if (indexes.length === 0) return journal;
	if (!history) throw pastReducerBound(memoryTranscriptReducer, "an entry from before the cut, and no reader of them");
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
		if (!same) throw pastReducerBound(memoryTranscriptReducer, "an entry from before the cut the reader lacks");
		whole[index] = entry;
	});
	return whole;
}

/**
 * The journal `query`'s readers run over: `state`'s, with the entries they read whole that a record stored without
 * their bodies read by id through `history`. Those are the Hindsight messages the recall query and the retain window
 * read back to, the messages and tool results of the append window (and, as a first append reads results from the
 * session's start, the newest result of a call in its window that has none in it), the scope's unfinished pending
 * record, and the claims of the document whose whole text it asks for; no other entry is read. Throws where such a
 * call has no result in a state whose bound dropped entries, as its result may be one of them.
 */
function readableJournal(
	state: MemoryTranscriptState,
	query: MemoryTranscriptQuery,
	history: SessionEntryReader | undefined,
): readonly SessionEntry[] {
	const { journal, frames } = state;
	if (frames === 0) return journal;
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
		if (unfinished && unfinished.index < frames) needed.add(unfinished.index);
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
	const whole = readBodies(journal, [...needed], history);
	if (firstAppendFrom === undefined) return whole;
	return readBodies(whole, firstAppendResults(whole, firstAppendFrom, state.bound !== undefined), history);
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
	version: 3,
	scope: "file",
	retains:
		"by id and without their bodies, the messages and Hindsight records from each scope's retain position entry " +
		"and from where the next retain, append and recall windows can start, by the memory settings; before that " +
		"each scope's position marker and newer markers, newest pending record and append documents' newest claim " +
		"and marker",
	init: () => ({ journal: [], frames: 0, userTurnsBefore: 0, claimsTrimmed: false }),
	step(state, entry) {
		state.journal.push(entry.type === "message" || isHindsightRecord(entry) ? entry : positionOf(entry));
	},
	bound: boundMemoryTranscript,
	read(state, now, query, history) {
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
			answer.recallMessages = sliceLastTurnsByUserBoundary(
				extractMessagesFrom(journal, state.bound ?? 0),
				query.recallTurns,
			);
		}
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
		}
		answer.newestPending = newestPendingRecord(journal, scope);
		if (query.retain) answer.retainWindow = nextRetainWindow(journal, scope, query.retain);
		if (query.append) {
			answer.appendWindow = nextAppendWindow(journal, scope, query.append.everyNTurns, query.append.options).map(
				({ index: _index, ...record }) => record,
			);
		}
		if (query.documentId !== undefined) {
			answer.appendState = findAppendState(journal, scope, query.documentId);
			if (query.documentText) answer.documentText = appendRequestText(journal, scope, query.documentId, true, []);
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
		(state.bound === undefined || Number.isSafeInteger(state.bound)),
};
