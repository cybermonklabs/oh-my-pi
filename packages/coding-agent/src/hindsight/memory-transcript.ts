/**
 * The memory backends' readers of a session's transcript as one reducer: Hindsight's retain position, pending records,
 * next windows and append documents, the count of user turns, and the messages of a recall query. Its state is the
 * transcript itself as those readers read it (each message whole, each Hindsight record whole, any other entry by its
 * id only), and a read runs the readers themselves over it. A record stores it bounded by what the next reads can
 * name, by the settings the windows read; a read that needs an entry the bound dropped throws
 * {@link SessionHistoryNotLoadedError}.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { isSettingsInitialized, Settings } from "../config/settings";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { cfgMnemopiRecallContextTurns } from "../mnemopi/settings";
import type { SessionEntry } from "../session/session-entries";
import { pastReducerBound, type SessionReducer } from "../session/session-reducers";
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

function defaultNumber(setting: { readonly definition: { readonly default?: unknown } }): number {
	return Number(setting.definition.default);
}

/** {@link MemoryTranscriptSettings} by this thread's settings; with settings nobody loaded, the defaults. */
export function memoryTranscriptSettings(): MemoryTranscriptSettings {
	if (!isSettingsInitialized()) {
		return {
			everyNTurns: defaultNumber(cfgHindsightRetainEveryNTurns),
			overlapTurns: defaultNumber(cfgHindsightRetainOverlapTurns),
			recallTurns: Math.max(
				defaultNumber(cfgMnemopiRecallContextTurns),
				defaultNumber(cfgHindsightRecallContextTurns),
			),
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

/** `customType` of an entry's frame in the journal: its id, parent and time, which the readers find by id only. */
const TRANSCRIPT_POSITION_TYPE = "resume-position";

const HINDSIGHT_TYPES: ReadonlySet<string> = new Set([
	HINDSIGHT_RETAIN_ENTRY_TYPE,
	HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE,
	HINDSIGHT_APPEND_ENTRY_TYPE,
	HINDSIGHT_APPEND_PENDING_ENTRY_TYPE,
]);

/** State of {@link memoryTranscriptReducer}. */
export interface MemoryTranscriptState {
	/** Every entry of the file in order, a message or a Hindsight record whole and any other entry as a frame. */
	journal: SessionEntry[];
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

function positionOf(entry: SessionEntry): SessionEntry {
	return {
		type: "custom",
		customType: TRANSCRIPT_POSITION_TYPE,
		id: entry.id,
		parentId: entry.parentId,
		timestamp: entry.timestamp,
	};
}

function isHindsightRecord(entry: SessionEntry): boolean {
	return entry.type === "custom" && HINDSIGHT_TYPES.has(entry.customType);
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
 * less its overlap turns, the turns of a first or forced retain or append, the recall query's turns) and, before that,
 * each scope's marker the position comes from with every newer one, each scope's newest pending record with the entry
 * it names, and each append document's newest claim and newest marker; any other entry is dropped.
 */
function boundMemoryTranscript(state: MemoryTranscriptState): MemoryTranscriptState {
	const { journal } = state;
	const settings = memoryTranscriptSettings();
	const lastTurns = settings.everyNTurns + settings.overlapTurns;
	const userMessage = (index: number) => messageEntryAt(journal, index)?.message.role === "user";
	const userTurn = (index: number) => isUserTurn(journal[index]!);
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
			start = Math.min(start, nthFromEnd(journal, settings.overlapTurns, userMessage, position.index));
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
	if (start === 0) return state;
	let userTurnsBefore = state.userTurnsBefore;
	let documentTimeBefore = state.documentTimeBefore;
	let claimsTrimmed = state.claimsTrimmed;
	const kept: SessionEntry[] = [];
	journal.forEach((entry, index) => {
		if (index >= start || (picks.has(index) && isHindsightRecord(entry))) {
			kept.push(entry);
			return;
		}
		if (isUserTurn(entry)) userTurnsBefore++;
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
	const userMessage = (index: number) => messageEntryAt(journal, index)?.message.role === "user";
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
			const userTurn = (index: number) => isUserTurn(journal[index]!);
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

/** The transcript readers of the memory backends as one fold over every entry of the file. */
export const memoryTranscriptReducer: SessionReducer<
	MemoryTranscriptState,
	MemoryTranscriptAnswer,
	MemoryTranscriptQuery
> = {
	id: "core.memory-transcript",
	version: 1,
	scope: "file",
	retains:
		"the messages and Hindsight records from where the next retain, append and recall windows can start, by the " +
		"memory settings; before that each scope's position marker and newer markers, newest pending record and " +
		"append documents' newest claim and marker",
	init: () => ({ journal: [], userTurnsBefore: 0, claimsTrimmed: false }),
	step(state, entry) {
		state.journal.push(entry.type === "message" || isHindsightRecord(entry) ? entry : positionOf(entry));
	},
	bound: boundMemoryTranscript,
	read(state, now, query) {
		if (state.bound !== undefined) checkMemoryTranscriptBound(state, state.bound, query);
		const { journal } = state;
		let userTurns = state.userTurnsBefore;
		for (const entry of journal) if (isUserTurn(entry)) userTurns++;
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
		Number.isSafeInteger(state.userTurnsBefore) &&
		typeof state.claimsTrimmed === "boolean" &&
		(state.bound === undefined || Number.isSafeInteger(state.bound)),
};
