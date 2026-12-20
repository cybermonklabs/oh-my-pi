/**
 * The memory transcript reducer (`core.memory-transcript`) with a memory backend on. A compaction's resume record keeps
 * no message: the Hindsight records each scope's position and unfinished record need without their text, the entries
 * they name and the newest user turns the windows count back to, by position, and each append document's summary.
 * With Hindsight retaining in `last-turn` and `append` mode, and with Mnemopi, the compaction entry is the same size
 * whether the recent turns hold a few bytes or megabytes (the bound of `agent-session-entry-patch-persistence.test.ts`,
 * 1,024 bytes), and its state is the same size whether the stretch since the last user turn holds 2,000 or 8,000
 * entries.
 *
 * A resume from the record (its state plus the entries from the compaction's cut on) streams the entries from a
 * window's start to the cut, reads by id the unfinished pending record, and gives each memory reader what the reader
 * gives over a full open of the same file: the retain window, the unfinished retain, the append window and document,
 * the recall query's messages and the count of user turns. It streams no entry of the turns no window reads. A reader
 * that holds only the entries from the cut on, or no reader, gets the typed error, never a shorter answer; a session
 * manager that holds every entry streams the older entries from its own, each read starting from the record's state.
 *
 * With Hindsight retaining every turn and no overlap turns, a record built on a previous record keeps a scope's retain
 * position and is the record built from every entry; a scope's first append, which reads tool results from the
 * session's start, gets the typed error. A record that names version 2 of the reducer is refused by that version
 * alone. Hindsight's recall with `recallContextTurns` 1 reads no history at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	appendClaimCount,
	appendClaimOf,
	appendDocumentEntities,
	appendDocumentId,
	appendMarkerOf,
	appendOperationId,
	appendRequestText,
	findAppendState,
	HINDSIGHT_APPEND_ENTRY_TYPE,
	HINDSIGHT_APPEND_PENDING_ENTRY_TYPE,
	type HindsightAppendPendingEntryData,
	nextAppendWindow,
	persistAppendClaim,
	persistAppendMarker,
	uniqueEntities,
} from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import { composeRecallQuery, sliceLastTurnsByUserBoundary } from "@oh-my-pi/pi-coding-agent/hindsight/content";
import {
	MEMORY_ACCEPTED_UNSURE,
	MEMORY_FIRST_APPEND,
	type MemoryTranscriptAnswer,
	type MemoryTranscriptQuery,
	type MemoryTranscriptState,
	memoryTranscriptReducer,
	memoryTranscriptSettings,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import {
	findUnfinishedRecord,
	fromCodes,
	markerPosition,
	nextRetainWindow,
	pendingRecordOf,
	persistRetainedThrough,
	persistRetainPending,
	retainedPosition,
	retainScopes,
	toCodes,
} from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import {
	type AppendExtractOptions,
	countUserTurns,
	extractMessages,
} from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager, WRITE_CONFLICT_READ } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { loadSessionReducers } from "@oh-my-pi/pi-coding-agent/session/session-reducer-loaders";
import {
	decodeEncodedJson,
	decodeReducerState,
	encodeReducerState,
	entriesStreamReader,
	fullReadSessionReducer,
	pastReducerBound,
	readSessionReducer,
	registerSessionReducer,
	type SessionEntryReader,
	type SessionEntryStreamReader,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage, SESSION_HEADER_PREFIX_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import {
	arrival,
	assistantMessage,
	cleanUp,
	FakeBank,
	heldRequest,
	holdAndStop,
	newSession,
	Process,
	reopen,
	sessionFileOf,
	settle,
	startClock,
	stopClock,
	tempDir,
} from "../hindsight-retain-harness";
import { CountingStorage } from "./counting-storage";
import { entriesReader, readFromRecord, recordTail } from "./reducer-readers";

type Size = "short" | "long";

/** Bytes of the question and of the tool result of each long turn: five turns hold more than 2 MiB of each. */
const LONG_BYTES = 450_000;
/** The window settings of the Hindsight case: the global settings the reducer reads, and the retaining states' config. */
const RETAIN = { everyNTurns: 1, overlapTurns: 1 };
const HINDSIGHT_SETTINGS = {
	"memory.backend": "hindsight",
	"hindsight.retainEveryNTurns": RETAIN.everyNTurns,
	"hindsight.retainOverlapTurns": RETAIN.overlapTurns,
	"hindsight.recallContextTurns": 2,
};
/** With Hindsight on, a recall query's turns are Hindsight's own (`hindsight.recallContextTurns`). */
const HINDSIGHT_RECALL_TURNS = 2;
const MNEMOPI_RECALL_TURNS = 2;
const MNEMOPI_SETTINGS = { "memory.backend": "mnemopi", "mnemopi.recallContextTurns": MNEMOPI_RECALL_TURNS };
const APPEND_OPTIONS: AppendExtractOptions = { cwd: "/work", excludePatterns: [], editMode: "replace" as never };
/** The bound the entry-patch test puts on the bytes a compaction writes, whatever the transcript's size. */
const SIZE_BOUND = 1024;

/** `label` alone for a short turn; for a long one, followed by lines of it up to {@link LONG_BYTES}. */
function text(label: string, size: Size): string {
	if (size === "short") return label;
	const line = `${label} line\n`;
	return `${label}\n${line.repeat(Math.ceil(LONG_BYTES / line.length))}`;
}

/** Turn `n` of `size`: the question, a read whose result is of the same size, and the answer; the ids it appended. */
function appendTurn(session: SessionManager, n: number, size: Size): string[] {
	const ids = [session.appendMessage({ role: "user", content: text(`question ${n}`, size), timestamp: Date.now() })];
	const callId = `call-${n}`;
	ids.push(
		session.appendMessage(
			assistantMessage(
				[{ type: "toolCall", id: callId, name: "read", arguments: { path: `/work/file-${n}.ts` } }],
				"toolUse",
			),
		),
	);
	ids.push(
		session.appendMessage({
			role: "toolResult",
			toolCallId: callId,
			toolName: "read",
			content: [{ type: "text", text: text(`result ${n}`, size) }],
			isError: false,
			timestamp: Date.now(),
		}),
	);
	ids.push(session.appendMessage(assistantMessage([{ type: "text", text: `answer ${n}` }], "stop")));
	return ids;
}

/**
 * Readers of `entries`: by id, keeping each id it is asked for, and by stream, keeping the id each stream starts at.
 */
function recordingReader(entries: readonly SessionEntry[]): {
	read: SessionEntryReader;
	stream: SessionEntryStreamReader;
	asked: string[];
	streams: string[];
} {
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	const streamOf = entriesStreamReader(entries);
	const asked: string[] = [];
	const streams: string[] = [];
	return {
		asked,
		streams,
		read: ids => {
			asked.push(...ids);
			return ids.map(id => byId.get(id));
		},
		stream: request => {
			streams.push(request.firstId);
			return streamOf(request);
		},
	};
}

/**
 * The reads of {@link memoryTranscriptReducer} until `stop()`: for each, whether it started from a record's state and
 * was given both readers, every id it asked the reader by id for, and the id each stream it read started at. A session
 * manager whose readers do not serve those reads answers from a fold of every entry instead, which gets no reader.
 */
function watchReads(): { throughReader: boolean[]; asked: string[]; streams: string[]; stop(): void } {
	const read = memoryTranscriptReducer.read;
	const throughReader: boolean[] = [];
	const asked: string[] = [];
	const streams: string[] = [];
	const spy = vi.spyOn(memoryTranscriptReducer, "read").mockImplementation((state, now, query, history, stream) => {
		throughReader.push(state.cutOrder !== undefined && history !== undefined && stream !== undefined);
		const counted: SessionEntryReader | undefined = history
			? ids => {
					asked.push(...ids);
					return history(ids);
				}
			: undefined;
		const streamed: SessionEntryStreamReader | undefined = stream
			? request => {
					streams.push(request.firstId);
					return stream(request);
				}
			: undefined;
		return read.call(memoryTranscriptReducer, state, now, query, counted, streamed);
	});
	return { throughReader, asked, streams, stop: () => spy.mockRestore() };
}

/**
 * `build()` with {@link memoryTranscriptReducer} registered as version 2: the same id, scope, retention, settings and
 * bound as this version, so a record it writes holds what this version's bound keeps, under a reducer digest that
 * names version 2. It tests the version's admission alone, not a state an older bound kept. The reducer of this
 * version is registered again after it, also where `build()` throws.
 */
function underVersion2<T>(build: () => T): T {
	// The core reducers register on the registry's first use: a first use after version 2 would replace it.
	loadSessionReducers();
	registerSessionReducer({ ...memoryTranscriptReducer, version: 2 }, { settings: memoryTranscriptSettings });
	try {
		return build();
	} finally {
		registerSessionReducer(memoryTranscriptReducer, { settings: memoryTranscriptSettings });
	}
}

/** `query` read as a resume from `compactionId`'s record reads it: the record's state, the entries from its cut on and `readers`. */
function resumedRead(
	session: SessionManager,
	compactionId: string,
	query: MemoryTranscriptQuery,
	readers?: { read: SessionEntryReader; stream: SessionEntryStreamReader },
) {
	const { tail, tailPath } = recordTail(session, compactionId);
	return readSessionReducer(
		memoryTranscriptReducer,
		tail,
		tailPath,
		Date.now(),
		query,
		session.getSessionId(),
		readers?.read,
		readers?.stream,
	);
}

/** The compaction entry's line in the session file, in bytes. */
async function storedBytes(session: SessionManager, compactionId: string): Promise<number> {
	await session.flush();
	const lines = (await fs.readFile(sessionFileOf(session), "utf8")).split("\n");
	const line = lines.find(
		candidate => candidate.includes(`"id":"${compactionId}"`) && candidate.includes('"compaction"'),
	);
	if (!line) throw new Error(`compaction ${compactionId} is not in the session file`);
	return Buffer.byteLength(line);
}

/** The memory transcript reducer's state the compaction's record stores, as JSON text. */
function storedState(session: SessionManager, compactionId: string): string {
	const compaction = session.getEntry(compactionId) as CompactionEntry;
	if (!compaction.resume) throw new Error(`compaction ${compactionId} has no resume record`);
	return JSON.stringify(decodeReducerState(compaction.resume.reducers, memoryTranscriptReducer.id));
}

interface Built {
	dir: TempDir;
	session: SessionManager;
	compactionId: string;
	/** The ids each turn appended, by turn number. */
	turns: Map<number, string[]>;
	bytes: number;
	stateBytes: number;
	stateJson: string;
	stop(): Promise<void>;
}

/**
 * Five turns of `size` with Hindsight on. One state retains each turn in `last-turn` mode (bank `bank-a`); its retain
 * of turn 4 is still in flight when the compaction is written, so its pending record, which holds the window's text,
 * has no marker after it. One retains in `append` mode (bank `bank-b`) from turn 3 on, and has not retained turn 4.
 * The compaction keeps turn 5 on: the next retain windows, the document's claim and the recall query's turns lie
 * before its cut, from turn 3 on.
 */
async function hindsightSession(size: Size): Promise<Built> {
	const dir = tempDir();
	const session = newSession(dir);
	const lastTurnBank = new FakeBank();
	const appendBank = new FakeBank();
	const lastTurn = new Process(
		session,
		lastTurnBank,
		{ retainMode: "last-turn", retainEveryNTurns: RETAIN.everyNTurns, retainOverlapTurns: RETAIN.overlapTurns },
		{ bankId: "bank-a" },
	);
	const append = new Process(
		session,
		appendBank,
		{ retainMode: "append", retainEveryNTurns: RETAIN.everyNTurns },
		{ bankId: "bank-b" },
	);
	const turns = new Map<number, string[]>();
	for (let n = 1; n <= 3; n++) {
		turns.set(n, appendTurn(session, n, size));
		await lastTurn.endTurn();
	}
	await append.endTurn();
	turns.set(4, appendTurn(session, 4, size));
	const held = lastTurnBank.next("store-and-hold");
	lastTurn.emitEnd();
	await arrival(held, "the retain of turn 4");
	turns.set(5, appendTurn(session, 5, size));
	const compactionId = session.appendCompaction("summary", undefined, turns.get(5)![0]!, 1000);
	const bytes = await storedBytes(session, compactionId);
	const stateJson = storedState(session, compactionId);
	return {
		dir,
		session,
		compactionId,
		turns,
		bytes,
		stateBytes: Buffer.byteLength(stateJson),
		stateJson,
		// The process ends as SIGTERM ends it: the held retain is never answered, so its record stays unfinished.
		stop: async () => {
			lastTurn.state.dispose();
			append.state.dispose();
			await session.close();
		},
	};
}

/** Five turns of `size` with Mnemopi on, then a compaction that keeps turn 5 on. */
async function mnemopiSession(size: Size): Promise<Built> {
	const dir = tempDir();
	const session = newSession(dir);
	const turns = new Map<number, string[]>();
	for (let n = 1; n <= 5; n++) turns.set(n, appendTurn(session, n, size));
	const compactionId = session.appendCompaction("summary", undefined, turns.get(5)![0]!, 1000);
	const bytes = await storedBytes(session, compactionId);
	const stateJson = storedState(session, compactionId);
	return {
		dir,
		session,
		compactionId,
		turns,
		bytes,
		stateBytes: Buffer.byteLength(stateJson),
		stateJson,
		stop: () => session.close(),
	};
}

/** The scope the Hindsight state of `bankId` retains to, as the session's records name it. */
function scopeOf(entries: readonly SessionEntry[], bankId: string): string {
	const scope = [...retainScopes(entries).keys()].find(candidate => JSON.parse(candidate)[2] === bankId);
	if (!scope) throw new Error(`no record of ${bankId}`);
	return scope;
}

/** What the session's records and messages hold that a stored state must not: each turn's text. */
function expectNoTurnText(stateJson: string): void {
	for (const word of ["question", "result", "answer"]) expect(stateJson).not.toContain(word);
	expect(JSON.parse(stateJson).journal.some((entry: SessionEntry) => entry.type === "message")).toBe(false);
}

let settingsDir: TempDir | undefined;
async function initSettings(overrides: Record<string, unknown>): Promise<void> {
	resetSettingsForTest();
	settingsDir = TempDir.createSync("@omp-memory-transcript-settings-");
	await Settings.init({ agentDir: settingsDir.path(), inMemory: true, overrides });
}

beforeEach(startClock);
afterEach(async () => {
	vi.restoreAllMocks();
	stopClock();
	resetSettingsForTest();
	settingsDir?.removeSync();
	settingsDir = undefined;
	await cleanUp();
});

describe("a resume record with Hindsight on", () => {
	it("holds a compaction entry of the same size whatever the size of the recent turns", async () => {
		await initSettings(HINDSIGHT_SETTINGS);
		const short = await hindsightSession("short");
		const long = await hindsightSession("long");
		try {
			const grown =
				(await fs.stat(sessionFileOf(long.session))).size - (await fs.stat(sessionFileOf(short.session))).size;
			console.log(
				`Hindsight on: session files grow by ${grown} bytes; compaction entry ${short.bytes} -> ${long.bytes} bytes; ` +
					`memory transcript state ${short.stateBytes} -> ${long.stateBytes} bytes of JSON`,
			);
			expect(grown).toBeGreaterThan(2 * 1024 * 1024);
			expect((long.session.getEntry(long.compactionId) as CompactionEntry).resume).toBeDefined();
			expect(Math.abs(long.bytes - short.bytes)).toBeLessThan(SIZE_BOUND);
			expectNoTurnText(long.stateJson);
		} finally {
			await short.stop();
			await long.stop();
		}
	}, 60_000);

	it("gives each Hindsight reader after a resume from the record what it gives after a full open", async () => {
		await initSettings(HINDSIGHT_SETTINGS);
		const built = await hindsightSession("long");
		await built.stop();
		const full = await reopen(built.dir, sessionFileOf(built.session));
		await full.loadHistory();
		try {
			const all = full.getEntries();
			const lastTurnScope = scopeOf(all, "bank-a");
			const appendScope = scopeOf(all, "bank-b");
			const documentId = appendDocumentId(full.getSessionId(), appendScope);
			expect(findUnfinishedRecord(all, lastTurnScope)).toBeDefined();
			const expected = {
				userTurns: countUserTurns(full),
				recallMessages: sliceLastTurnsByUserBoundary(extractMessages(full), HINDSIGHT_RECALL_TURNS),
				retainWindow: nextRetainWindow(all, lastTurnScope, RETAIN),
				forcedWindow: nextRetainWindow(all, lastTurnScope, { ...RETAIN, forced: true }),
				unfinished: findUnfinishedRecord(all, lastTurnScope)?.data,
				appendWindow: nextAppendWindow(all, appendScope, RETAIN.everyNTurns, APPEND_OPTIONS).map(
					({ index: _index, ...record }) => record,
				),
				appendState: findAppendState(all, appendScope, documentId),
				documentText: appendRequestText(all, appendScope, documentId, true, []),
			};
			// The windows reach back before the cut: turn 3 is the retain's overlap turn, turn 4 is in the next retain and
			// append windows, and the document holds the claim of turn 3.
			expect(expected.retainWindow?.messages.map(message => message.content.split("\n")[0])).toEqual([
				"question 3",
				"answer 3",
				"question 4",
				"answer 4",
				"question 5",
				"answer 5",
			]);
			expect(expected.documentText).toContain("question 3");
			// Each user and assistant message of turns 4 and 5: the question, the read and the answer.
			expect(expected.appendWindow.map(record => record.entryId)).toEqual(
				[4, 5].flatMap(n => [0, 1, 3].map(at => built.turns.get(n)![at])),
			);
			const queries = {
				recall: { recallTurns: HINDSIGHT_RECALL_TURNS },
				retain: { scope: lastTurnScope, retain: RETAIN },
				forced: { scope: lastTurnScope, retain: { ...RETAIN, forced: true } },
				append: { scope: appendScope, append: { everyNTurns: RETAIN.everyNTurns, options: APPEND_OPTIONS } },
				document: { scope: appendScope, documentId, documentText: true },
			} satisfies Record<string, MemoryTranscriptQuery>;
			const answers = (read: (query: MemoryTranscriptQuery) => MemoryTranscriptAnswer) => {
				const recall = read(queries.recall);
				const retain = read(queries.retain);
				const append = read(queries.append);
				const document = read(queries.document);
				return {
					userTurns: recall.userTurns,
					recallMessages: recall.recallMessages,
					retainWindow: retain.retainWindow,
					forcedWindow: read(queries.forced).retainWindow,
					unfinished: retain.unfinished?.data,
					appendWindow: append.appendWindow,
					appendState: document.appendState,
					documentText: document.documentText,
				};
			};
			const reader = recordingReader(all);
			expect(answers(query => resumedRead(full, built.compactionId, query, reader))).toEqual(expected);
			// By id it read the unfinished pending record only; it streamed from entries of turn 3 on (the retain's
			// overlap turn, the append position, the document's first claim, turn 4's user turn), never from turns 1 and 2.
			const fileIndex = new Map(all.map((entry, index) => [entry.id, index]));
			const from = fileIndex.get(built.turns.get(3)![0]!)!;
			const cut = fileIndex.get(built.turns.get(5)![0]!)!;
			const inWindows = (id: string) => fileIndex.get(id)! >= from && fileIndex.get(id)! < cut;
			console.log(
				`Hindsight on: the resumed reads asked for ${new Set(reader.asked).size} entries by id and ` +
					`streamed from ${new Set(reader.streams).size} starts`,
			);
			expect(reader.asked.length).toBeGreaterThan(0);
			expect(reader.asked.filter(id => !inWindows(id))).toEqual([]);
			expect(reader.streams.length).toBeGreaterThan(0);
			expect(reader.streams.filter(id => !inWindows(id))).toEqual([]);
			// The session manager of the full open streams the older entries from its own.
			const managed = watchReads();
			try {
				expect(answers(query => full.readReducer(memoryTranscriptReducer, query))).toEqual(expected);
			} finally {
				managed.stop();
			}
			// Each of its five reads started from the record and read the entries before the cut through its readers, the
			// ids and streams the resumed reads read: readers that do not serve them make a read fold every entry instead.
			expect(managed.throughReader).toEqual([true, true, true, true, true]);
			expect(new Set(managed.asked)).toEqual(new Set(reader.asked));
			expect(new Set(managed.streams)).toEqual(new Set(reader.streams));

			// Readers of the entries from the cut on only, and no readers, get the typed error.
			const { tail } = recordTail(full, built.compactionId);
			for (const query of [queries.recall, queries.retain, queries.document]) {
				expect(() => resumedRead(full, built.compactionId, query, recordingReader(tail))).toThrow(
					SessionHistoryNotLoadedError,
				);
				expect(() => resumedRead(full, built.compactionId, query)).toThrow(SessionHistoryNotLoadedError);
			}
			// The count of user turns reads nothing before the cut.
			const counted = recordingReader(all);
			expect(resumedRead(full, built.compactionId, {}, counted).userTurns).toBe(expected.userTurns);
			expect([counted.asked, counted.streams]).toEqual([[], []]);
		} finally {
			await full.close();
		}
	}, 60_000);

	// A full read counts no claim of a refused operation, while a record's summary of a document keeps each claim a
	// marker accepted, so no writer may claim an accepted operation again. A claim the bank stored before a stop is sent
	// again from its own entry, and each new claim's operation id chains on the document's newest claim's: the document
	// sent whole right after its first write, the same text as a replace again, gets an id of its own, which the bank
	// may refuse (413) or find in use (409).
	for (const status of [413, 409] as const) {
		it(`claims no accepted operation again, so a resend the bank answers ${status} reads from the record as from a full open`, async () => {
			await initSettings(HINDSIGHT_SETTINGS);
			const dir = tempDir();
			const bank = new FakeBank();
			const config = { retainMode: "append" as const, retainEveryNTurns: RETAIN.everyNTurns };
			/** Each read of `documentId` from `compactionId`'s record, as a full read gives it: one that counts a written claim. */
			const expectDocumentReadsAsFull = (session: SessionManager, compactionId: string, documentId: string) => {
				const all = session.getEntries();
				const scope = scopeOf(all, "bank");
				const queries = {
					state: { scope, documentId, metadataOnly: true },
					text: { scope, documentId, documentText: true },
					entities: {
						scope,
						documentId,
						documentEntities: true,
						documentRequest: { replace: false, parts: [], entities: [] },
					},
					append: { scope, append: { everyNTurns: RETAIN.everyNTurns, options: APPEND_OPTIONS } },
				} satisfies Record<string, MemoryTranscriptQuery>;
				const now = Date.now();
				const full = (query: MemoryTranscriptQuery) =>
					fullReadSessionReducer(memoryTranscriptReducer, all, session.getBranch(), now, query);
				expect(full(queries.state).appendState?.written).toBe(true);
				for (const query of Object.values(queries)) {
					expect(readFromRecord(session, compactionId, memoryTranscriptReducer, query, now)).toEqual(full(query));
				}
			};
			const first = new Process(newSession(dir), bank, config);
			first.userTurn("question 1");
			await first.endTurn();
			const accepted = bank.requests[0]!;
			const answered = bank.next(`status:${status}`);
			await first.enqueue();
			await arrival(answered, "the document sent whole");
			const whole = heldRequest(answered);
			const documentId = whole.documentId!;
			expect([accepted.updateMode, whole.updateMode, whole.content]).toEqual([
				"replace",
				"replace",
				accepted.content,
			]);
			expect(whole.operationId).toBe(
				appendOperationId("bank", documentId, "replace", accepted.operationId!, whole.content),
			);
			const later = first.sessionManager.appendCustomEntry("a-later-entry", {});
			expectDocumentReadsAsFull(
				first.sessionManager,
				first.sessionManager.appendCompaction("summary 1", undefined, later, 100),
				documentId,
			);

			const { request: stored, file } = await holdAndStop(first, "question 2");
			const session = await reopen(dir, file);
			const omp = new Process(session, bank, config);
			try {
				omp.userTurn("question 3");
				await omp.endTurn();
				await session.loadHistory();
				const all = session.getEntries();
				const scope = scopeOf(all, "bank");
				const claims = all.flatMap((entry, index) => {
					const claim = appendClaimOf(entry, scope);
					return claim ? [{ index, operation: fromCodes(claim.operationCodes) }] : [];
				});
				const operations = claims.map(claim => claim.operation);
				// After a 409 the same run sends the document whole once more, under the next chained id.
				expect(operations.slice(0, 2)).toEqual([accepted.operationId!, whole.operationId!]);
				expect(operations).toContain(stored.operationId!);
				expect(new Set(operations).size).toBe(operations.length);
				// The stored claim went to the bank twice, under its own id, from its one entry.
				expect(bank.requests.filter(request => request.operationId === stored.operationId)).toHaveLength(2);
				// The bank's answer to the document sent whole: the marker of its operation after its claim.
				const answer = all
					.slice(claims[1]!.index)
					.map(entry => appendMarkerOf(entry, scope))
					.find(marker => marker && fromCodes(marker.lastOperationCodes) === whole.operationId);
				expect({ refused: answer?.refused, replaceNext: answer?.replaceNext }).toEqual({
					refused: status === 413,
					replaceNext: status === 409,
				});
				const kept = session.appendMessage({ role: "user", content: "question 4", timestamp: Date.now() });
				expectDocumentReadsAsFull(session, session.appendCompaction("summary 2", undefined, kept, 100), documentId);
			} finally {
				await omp.exit();
			}
		});
	}

	/**
	 * The next process on `file`: it resumes the file, writes a record, and reads `documentId` from that record as a
	 * full read of every entry gives it, one that counts a written claim. The operation ids of the file's claims.
	 */
	const claimsOfNextProcess = async (dir: TempDir, file: string, documentId: string): Promise<string[]> => {
		const session = await reopen(dir, file);
		try {
			await session.loadHistory();
			const compactionId = session.appendCompaction(
				"summary",
				undefined,
				session.appendCustomEntry("a-later-entry", {}),
				100,
			);
			const all = session.getEntries();
			const scope = scopeOf(all, "bank");
			const queries = {
				state: { scope, documentId, metadataOnly: true },
				text: { scope, documentId, documentText: true },
				entities: {
					scope,
					documentId,
					documentEntities: true,
					documentRequest: { replace: false, parts: [], entities: [] },
				},
			} satisfies Record<string, MemoryTranscriptQuery>;
			const now = Date.now();
			const full = (query: MemoryTranscriptQuery) =>
				fullReadSessionReducer(memoryTranscriptReducer, all, session.getBranch(), now, query);
			expect(full(queries.state).appendState?.written).toBe(true);
			for (const query of Object.values(queries)) {
				expect(readFromRecord(session, compactionId, memoryTranscriptReducer, query, now)).toEqual(full(query));
			}
			return all.flatMap(entry => {
				const claim = appendClaimOf(entry, scope);
				return claim ? [fromCodes(claim.operationCodes)] : [];
			});
		} finally {
			await session.close();
		}
	};

	// A session file written by one process, or also by a second process that opened it while the first ran it:
	// opening claims nothing on file storage, so the second's entries stop at what it loaded. Before it claims a write
	// it takes the session's lease and keeps what the first appended since, reading the file's header and those bytes
	// alone, where one process reads nothing. Its claim then chains on the first's accepted write and sends that
	// write's window once, instead of repeating the first's operation, which a full read counts as refused once the
	// bank refuses the repeat. While the first holds the lease, the second sends nothing. The next process resumes the
	// file and writes a record of it.
	const WRITERS = [
		"one process",
		"a second process while the first holds the session",
		"a second process after the first exited",
	] as const;
	for (const writers of WRITERS) {
		it(`reads a document from the record as a full open does after /memory enqueue in ${writers}`, async () => {
			await initSettings(HINDSIGHT_SETTINGS);
			const dir = tempDir();
			const bank = new FakeBank();
			const config = { retainMode: "append" as const, retainEveryNTurns: RETAIN.everyNTurns };
			const storage = new CountingStorage();
			const one = new Process(
				SessionManager.create(dir.path(), dir.join("sessions"), writers === "one process" ? storage : undefined),
				bank,
				config,
			);
			// Past a header's read, so a whole read of the file shows apart from one of its header.
			one.sessionManager.appendCustomEntry("a-pad", { pad: "p".repeat(2 * SESSION_HEADER_PREFIX_BYTES) });
			one.userTurn("question 1");
			await one.sessionManager.flush();
			const file = sessionFileOf(one.sessionManager);
			const loaded = (await fs.stat(file)).size;
			const two =
				writers === "one process"
					? undefined
					: new Process(await SessionManager.open(file, dir.join("sessions"), storage), bank, config);
			await one.endTurn();
			const accepted = bank.requests[0]!;
			const documentId = accepted.documentId!;
			const whole = appendOperationId("bank", documentId, "replace", accepted.operationId!, accepted.content);
			const refused = bank.next("status:413");
			if (writers === "a second process while the first holds the session") {
				await two!.enqueue();
				// As a write there does: the second process moves to a sibling, before it claims anything.
				expect(two!.sessionManager.getSessionFile()).not.toBe(file);
				expect(
					two!.sessionManager
						.getEntries()
						.some(entry => entry.type === "custom" && entry.customType === HINDSIGHT_APPEND_PENDING_ENTRY_TYPE),
				).toBe(false);
				expect(bank.requests).toHaveLength(1);
				await two!.exit();
				await one.exit();
			} else {
				if (two) await one.exit();
				const appended = (await fs.stat(file)).size - loaded;
				const writer = two ?? one;
				const readBefore = storage.bytesOf(file);
				await writer.enqueue();
				await arrival(refused, "the document sent whole");
				expect(storage.bytesOf(file) - readBefore).toBe(two ? SESSION_HEADER_PREFIX_BYTES + appended : 0);
				expect([heldRequest(refused).operationId, heldRequest(refused).content]).toEqual([whole, accepted.content]);
				await writer.exit();
			}

			expect(await claimsOfNextProcess(dir, file, documentId)).toEqual(
				writers === "a second process while the first holds the session"
					? [accepted.operationId!]
					: [accepted.operationId!, whole],
			);
		});
	}

	// Another writer can rewrite the file whole once the first process exited, as an atomic rewrite does, renaming a new
	// file over the path at the size the second loaded: the size alone then shows nothing past what the second loaded.
	// The second's claim waits for the file to be read back, as for bytes it cannot keep; its next append reads it
	// back, counted, and keeps the first's entries, so no claim of the second repeats the first's accepted one.
	it("sends no claim built on what it loaded after a file of the size the second loaded was renamed over the first's, and its next append reads the file back", async () => {
		await initSettings(HINDSIGHT_SETTINGS);
		const dir = tempDir();
		const bank = new FakeBank();
		const config = { retainMode: "append" as const, retainEveryNTurns: RETAIN.everyNTurns };
		const one = new Process(SessionManager.create(dir.path(), dir.join("sessions")), bank, config);
		const pad = "p".repeat(64 * 1024);
		one.sessionManager.appendCustomEntry("a-pad", { pad });
		one.userTurn("question 1");
		await one.sessionManager.flush();
		const file = sessionFileOf(one.sessionManager);
		const loaded = (await fs.stat(file)).size;
		const two = new Process(
			await SessionManager.open(file, dir.join("sessions"), new FileSessionStorage()),
			bank,
			config,
		);
		const shared = one.sessionManager.getEntries().length;
		await one.endTurn();
		const accepted = bank.requests[0]!;
		const firstsOwn = one.sessionManager
			.getEntries()
			.slice(shared)
			.map(entry => entry.id);
		await one.exit();
		const written = await fs.readFile(file, "utf8");
		const shrunk = written.replace(
			JSON.stringify(pad),
			JSON.stringify(pad.slice(Buffer.byteLength(written) - loaded)),
		);
		expect(Buffer.byteLength(shrunk)).toBe(loaded);
		await fs.writeFile(`${file}.staged`, shrunk);
		await fs.rename(`${file}.staged`, file);
		const reads = SessionManager.historyFallbacks[WRITE_CONFLICT_READ] ?? 0;

		await two.enqueue();
		await settle();
		const sent = [...bank.requests];
		two.userTurn("question 2");
		await two.sessionManager.flush();
		const atAppend = {
			reads: (SessionManager.historyFallbacks[WRITE_CONFLICT_READ] ?? 0) - reads,
			kept: firstsOwn.filter(id => two.sessionManager.getEntry(id) !== undefined).length,
		};
		await two.exit();

		expect({ sent, firstsOwn: firstsOwn.length > 0, atAppend }).toEqual({
			sent: [accepted],
			firstsOwn: true,
			atAppend: { reads: 1, kept: firstsOwn.length },
		});
		expect(await claimsOfNextProcess(dir, file, accepted.documentId!)).toEqual([accepted.operationId!]);
	});

	/** Requests and replies of about 3 KB each until `manager`'s file holds `bytes` more: their ids. */
	const padTurns = (manager: SessionManager, bytes: number, label: string): string[] => {
		const file = sessionFileOf(manager);
		const until = Bun.file(file).size + bytes;
		const ids: string[] = [];
		for (let n = 0; Bun.file(file).size < until; n++) {
			const text = `${label} ${n} `.repeat(250);
			ids.push(
				manager.appendMessage(
					n % 2 === 0
						? { role: "user", content: text, timestamp: Date.now() }
						: assistantMessage([{ type: "text", text }], "stop"),
				),
			);
		}
		return ids;
	};

	// A second process that read the session from its newest compaction's cut on holds no entry before the cut, while
	// the first can append under one (a tree move's branch summary), or stop in the middle of a record. Before the
	// second claims a window it keeps what it can read past what it loaded, reading those bytes and the file's header
	// alone, an entry under a parent before its cut included: the first's accepted write then holds its window. A record
	// it cannot keep that way, it claims nothing on until its next write reads the file back.
	const APPENDED = ["a branch summary under an entry before the cut", "a torn record"] as const;
	for (const appended of APPENDED) {
		it(`sends nothing the first process sent, and reads the document from the record as a full open does, after it appended ${appended} to a session the second read from its cut on`, async () => {
			await initSettings(HINDSIGHT_SETTINGS);
			const dir = tempDir();
			const sessions = dir.join("sessions");
			const bank = new FakeBank();
			const config = { retainMode: "append" as const, retainEveryNTurns: RETAIN.everyNTurns };
			const one = new Process(SessionManager.create(dir.path(), sessions), bank, config);
			await one.sessionManager.ensureOnDisk();
			const older = padTurns(one.sessionManager, 900 * 1024, "older");
			one.userTurn("question before the cut");
			await one.endTurn();
			const recent = padTurns(one.sessionManager, 150 * 1024, "recent");
			one.sessionManager.appendCompaction("summary", undefined, recent.at(-12)!, 1000);
			one.userTurn("question 1");
			await one.sessionManager.flush();
			const file = sessionFileOf(one.sessionManager);
			const loaded = (await fs.stat(file)).size;
			const storage = new FileSessionStorage();
			const two = new Process(await SessionManager.open(file, sessions, storage), bank, config);
			expect(two.sessionManager.isHistoryLoaded()).toBe(false);
			// The first process's write of the window since its position, which the second loaded too.
			await one.endTurn();
			const [position, accepted] = bank.requests;
			const after =
				appended === "a torn record"
					? undefined
					: one.sessionManager.branchWithSummary(older[4]!, "the path left behind");
			await one.exit();
			if (appended === "a torn record") await fs.appendFile(file, '{"type":"custom","id":"torn","parentId"');
			const appendedBytes = (await fs.stat(file)).size - loaded;

			bank.next("status:413");
			const ranges = vi.spyOn(storage, "readTextRangeSync");
			const whole = vi.spyOn(storage, "readTextSync");
			await two.endTurn();
			expect(bank.requests).toEqual([position, accepted]);
			expect(two.sessionManager.isHistoryLoaded()).toBe(false);
			expect(whole).not.toHaveBeenCalled();
			expect(
				ranges.mock.results.reduce((bytes, result) => bytes + Buffer.byteLength(result.value as string), 0),
			).toBe(SESSION_HEADER_PREFIX_BYTES + appendedBytes);
			if (after !== undefined) expect(two.sessionManager.getEntry(after)?.parentId).toBe(older[4]);
			await two.exit();

			expect(await claimsOfNextProcess(dir, file, accepted!.documentId!)).toEqual([
				position!.operationId!,
				accepted!.operationId!,
			]);
		}, 60_000);
	}
});

describe("a resume record with Mnemopi on", () => {
	it("holds a compaction entry of the same size whatever the size of the recent turns", async () => {
		await initSettings(MNEMOPI_SETTINGS);
		const short = await mnemopiSession("short");
		const long = await mnemopiSession("long");
		try {
			const grown =
				(await fs.stat(sessionFileOf(long.session))).size - (await fs.stat(sessionFileOf(short.session))).size;
			console.log(
				`Mnemopi on: session files grow by ${grown} bytes; compaction entry ${short.bytes} -> ${long.bytes} bytes; ` +
					`memory transcript state ${short.stateBytes} -> ${long.stateBytes} bytes of JSON`,
			);
			expect(grown).toBeGreaterThan(2 * 1024 * 1024);
			expect((long.session.getEntry(long.compactionId) as CompactionEntry).resume).toBeDefined();
			expect(Math.abs(long.bytes - short.bytes)).toBeLessThan(SIZE_BOUND);
			expectNoTurnText(long.stateJson);
		} finally {
			await short.stop();
			await long.stop();
		}
	}, 60_000);

	it("gives Mnemopi's readers after a resume from the record what they give after a full open", async () => {
		await initSettings(MNEMOPI_SETTINGS);
		const built = await mnemopiSession("long");
		await built.stop();
		const full = await reopen(built.dir, sessionFileOf(built.session));
		await full.loadHistory();
		try {
			const history = extractMessages(full);
			const latest = "the next prompt";
			const expected = {
				userTurns: countUserTurns(full),
				recallMessages: sliceLastTurnsByUserBoundary(history, MNEMOPI_RECALL_TURNS),
				// `MnemopiSessionState`'s recall query: the latest prompt after the history's last turns.
				query: composeRecallQuery(latest, [...history, { role: "user", content: latest }], MNEMOPI_RECALL_TURNS),
			};
			expect(expected.recallMessages.map(message => message.content.split("\n")[0])).toEqual([
				"question 4",
				"answer 4",
				"question 5",
				"answer 5",
			]);
			const all = full.getEntries();
			const reader = recordingReader(all);
			const resumed = resumedRead(full, built.compactionId, { recallTurns: MNEMOPI_RECALL_TURNS }, reader);
			const recallMessages = resumed.recallMessages ?? [];
			expect({
				userTurns: resumed.userTurns,
				recallMessages,
				query: composeRecallQuery(
					latest,
					[...recallMessages, { role: "user", content: latest }],
					MNEMOPI_RECALL_TURNS,
				),
			}).toEqual(expected);
			// It read nothing by id, and streamed from turn 4's question (turn 5 is after the cut), not from turns 1 to 3.
			expect(reader.asked).toEqual([]);
			expect(reader.streams).toEqual([built.turns.get(4)![0]!]);
			const managed = watchReads();
			try {
				expect(
					full.readReducer(memoryTranscriptReducer, { recallTurns: MNEMOPI_RECALL_TURNS }).recallMessages,
				).toEqual(expected.recallMessages);
			} finally {
				managed.stop();
			}
			// The session manager read from the record, and the messages of turn 4 through its stream reader.
			expect(managed.throughReader).toEqual([true]);
			expect(managed.streams).toEqual(reader.streams);

			const { tail } = recordTail(full, built.compactionId);
			expect(() =>
				resumedRead(full, built.compactionId, { recallTurns: MNEMOPI_RECALL_TURNS }, recordingReader(tail)),
			).toThrow(SessionHistoryNotLoadedError);
		} finally {
			await full.close();
		}
	}, 60_000);
});

describe("a resume record with Hindsight retaining every turn and no overlap turns", () => {
	const RETAIN_EVERY_TURN = { everyNTurns: 1, overlapTurns: 0 };
	const EVERY_TURN_SETTINGS = {
		"memory.backend": "hindsight",
		"hindsight.retainMode": "append",
		"hindsight.retainEveryNTurns": RETAIN_EVERY_TURN.everyNTurns,
		"hindsight.retainOverlapTurns": RETAIN_EVERY_TURN.overlapTurns,
		"hindsight.recallContextTurns": 1,
		"mnemopi.recallContextTurns": 1,
	};
	const SCOPE = "bank-a";
	const user = (session: SessionManager, text: string) =>
		session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	const reply = (session: SessionManager, text: string) =>
		session.appendMessage(assistantMessage([{ type: "text", text }], "stop"));
	/** A reply that calls `write` on `target` under the call id `callId`. */
	const write = (session: SessionManager, target: string, callId: string) =>
		session.appendMessage(
			assistantMessage([{ type: "toolCall", id: callId, name: "write", arguments: { path: target } }], "toolUse"),
		);
	/** The result of the `write` call `callId`: it wrote `resolvedPath`. */
	const writeResult = (session: SessionManager, callId: string, resolvedPath: string) =>
		session.appendMessage({
			role: "toolResult",
			toolCallId: callId,
			toolName: "write",
			content: [{ type: "text", text: "written" }],
			details: { resolvedPath },
			isError: false,
			timestamp: Date.now(),
		});
	/**
	 * An append of the window up to `last` to the scope's document: its claim, with `files` as its entities, and its
	 * marker, which carries the document's entity union through it (`union`) where given, and says the bank refused the
	 * write where `refused`.
	 */
	const append = (
		session: SessionManager,
		last: string,
		operation: string,
		files: string[],
		union?: { entities: string[]; claims: number },
		refused = false,
	) => {
		const document = appendDocumentId(session.getSessionId(), SCOPE);
		const common = {
			version: 1 as const,
			scopeCodes: toCodes(SCOPE),
			lastEntryCodes: toCodes(last),
			documentCodes: toCodes(document),
		};
		persistAppendClaim(session, {
			...common,
			operationCodes: toCodes(operation),
			replace: false,
			parts: [`window through ${last}`],
			sourceTime: Date.now(),
			sessionIdCodes: toCodes(session.getSessionId()),
			metadata: {},
			entities: files.map(file => ({ text: file, type: "file" })),
		});
		persistAppendMarker(session, {
			...common,
			lastOperationCodes: toCodes(operation),
			openOperationCodes: [],
			replaceNext: false,
			refused,
			...(union && {
				entities: union.entities.map(file => ({ text: file, type: "file" })),
				entityClaims: union.claims,
			}),
		});
	};

	/**
	 * `build()`, and for each bound of the reducer while it runs whether the state it bounded was folded on from a
	 * record's state: a record built on the previous record, not from every entry.
	 */
	const foldedOnRecord = <T>(build: () => T): { value: T; onRecord: boolean[] } => {
		const bound = vi.spyOn(memoryTranscriptReducer as Required<typeof memoryTranscriptReducer>, "bound");
		try {
			const value = build();
			return { value, onRecord: bound.mock.calls.map(([state]) => state.cutOrder !== undefined) };
		} finally {
			bound.mockRestore();
		}
	};

	it("keeps a scope's retain position through a record built on a previous record", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		const a1 = reply(s, "answer 1");
		// A retain sent turn 1: the scope's position is answer 1.
		persistRetainedThrough(s, SCOPE, a1, Date.now());
		user(s, "question 2");
		reply(s, "answer 2");
		user(s, "question 3");
		reply(s, "answer 3");
		const q4 = user(s, "question 4");
		const first = s.appendCompaction("summary 1", undefined, q4, 100);
		reply(s, "answer 4");
		user(s, "question 5");
		reply(s, "answer 5");
		const q6 = user(s, "question 6");
		const second = s.appendCompaction("summary 2", undefined, q6, 100);
		reply(s, "answer 6");

		const query = { scope: SCOPE, retain: RETAIN_EVERY_TURN };
		const now = Date.now();
		const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
		expect(full.retained).toEqual({ entryId: a1, start: false });

		// The first record, and the record built on it, give the full read's position and window.
		const fromFirst = readFromRecord(s, first, memoryTranscriptReducer, query, now);
		expect(fromFirst.retained).toEqual(full.retained);
		expect(fromFirst.retainWindow).toEqual(full.retainWindow);
		const fromSecond = readFromRecord(s, second, memoryTranscriptReducer, query, now);
		expect(fromSecond.retained).toEqual(full.retained);
		expect(fromSecond.retainWindow).toEqual(full.retainWindow);
		expect(s.readReducer(memoryTranscriptReducer, query, now)).toEqual(full);
	});

	it("answers a metadata-only read without the text an unfinished record sends, after a full open as from the record", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		const RETAIN_SCOPE = "bank-b";
		user(s, "question 1");
		const a1 = reply(s, "answer 1");
		persistRetainedThrough(s, SCOPE, a1, Date.now());
		persistRetainedThrough(s, RETAIN_SCOPE, a1, Date.now());
		const q2 = user(s, "question 2");
		const a2 = reply(s, "answer 2");
		const document = appendDocumentId(s.getSessionId(), SCOPE);
		const claim: HindsightAppendPendingEntryData = {
			version: 1,
			scopeCodes: toCodes(SCOPE),
			lastEntryCodes: toCodes(a2),
			documentCodes: toCodes(document),
			operationCodes: toCodes("op-1"),
			replace: false,
			parts: ["question 2, answer 2"],
			sourceTime: Date.now(),
			sessionIdCodes: toCodes(s.getSessionId()),
			metadata: { session_id: s.getSessionId() },
			entities: [{ text: "lib/edit-2.ts", type: "file" }],
			firstEntryCodes: toCodes(q2),
		};
		const claimId = persistAppendClaim(s, claim);
		const retain = {
			version: 1 as const,
			scopeCodes: toCodes(RETAIN_SCOPE),
			firstEntryCodes: toCodes(q2),
			lastEntryCodes: toCodes(a2),
			transcriptParts: ["question 2, answer 2"],
			documentTime: Date.now(),
			sourceTime: Date.now(),
			sessionIdCodes: toCodes(s.getSessionId()),
		};
		const retainId = persistRetainPending(s, retain);
		// Both unfinished records lie before the cut.
		const compaction = s.appendCompaction("summary", undefined, user(s, "question 3"), 100);
		reply(s, "answer 3");

		const now = Date.now();
		const cases: { query: MemoryTranscriptQuery; unfinished: MemoryTranscriptAnswer["unfinished"] }[] = [
			{
				query: { scope: SCOPE, documentId: document, metadataOnly: true },
				unfinished: {
					kind: "append",
					data: { ...claim, parts: [], metadata: {}, entities: [] },
					entryId: claimId,
					lastEntryId: a2,
				},
			},
			{
				query: { scope: RETAIN_SCOPE, metadataOnly: true },
				unfinished: {
					kind: "retain",
					data: { ...retain, transcriptParts: [] },
					entryId: retainId,
					lastEntryId: a2,
				},
			},
		];
		for (const { query, unfinished } of cases) {
			const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
			expect(full.unfinished).toEqual(unfinished);
			expect(readFromRecord(s, compaction, memoryTranscriptReducer, query, now)).toEqual(full);
			expect(s.readReducer(memoryTranscriptReducer, query, now)).toEqual(full);
		}
		// A read that is not metadata-only answers with the text.
		const query = { scope: SCOPE, documentId: document };
		const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
		expect(full.unfinished?.data).toEqual(claim);
		expect(readFromRecord(s, compaction, memoryTranscriptReducer, query, now).unfinished).toEqual(full.unfinished);
	});

	it("streams from the session's first message a window that counts more user turns than the session holds", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		const first = reply(s, "greeting one");
		const greeting = reply(s, "greeting two");
		// A retain of bank-b sent the greetings: its position is the second.
		persistRetainedThrough(s, "bank-b", greeting, Date.now());
		const compaction = s.appendCompaction("summary", undefined, user(s, "question 1"), 100);
		reply(s, "answer 1");

		const now = Date.now();
		const queries = {
			// A first retain reads every message when the session holds no more user turns than it sends.
			first: { scope: SCOPE, retain: RETAIN_EVERY_TURN },
			// An overlap turn the session does not hold before the position: every message from the start.
			overlap: { scope: "bank-b", retain: { everyNTurns: 1, overlapTurns: 1 } },
		};
		for (const query of Object.values(queries)) {
			const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
			expect(full.retainWindow?.messages.map(message => message.content)).toEqual([
				"greeting one",
				"greeting two",
				"question 1",
				"answer 1",
			]);
			const watch = watchReads();
			try {
				expect(readFromRecord(s, compaction, memoryTranscriptReducer, query, now).retainWindow).toEqual(
					full.retainWindow,
				);
				expect(watch.streams).toEqual([first]);
			} finally {
				watch.stop();
			}
		}
	});

	it("streams from a position that the marker of a write unfinished before the cut names after it", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		const a1 = reply(s, "answer 1");
		append(s, a1, "op-1", ["one.ts"], { entities: ["one.ts"], claims: 1 });
		user(s, "question 2");
		const a2 = reply(s, "answer 2");
		const document = appendDocumentId(s.getSessionId(), SCOPE);
		// The write of turn 2 claimed, then the process stopped before its marker.
		persistAppendClaim(s, {
			version: 1,
			scopeCodes: toCodes(SCOPE),
			lastEntryCodes: toCodes(a2),
			documentCodes: toCodes(document),
			operationCodes: toCodes("op-2"),
			replace: false,
			parts: ["window through answer 2"],
			sourceTime: Date.now(),
			sessionIdCodes: toCodes(s.getSessionId()),
			metadata: {},
			entities: [{ text: "two.ts", type: "file" }],
		});
		const compaction = s.appendCompaction("summary", undefined, user(s, "question 3"), 100);
		// After the resume the write is sent again and its marker names answer 2: the scope's position.
		persistAppendMarker(s, {
			version: 1,
			scopeCodes: toCodes(SCOPE),
			lastEntryCodes: toCodes(a2),
			documentCodes: toCodes(document),
			lastOperationCodes: toCodes("op-2"),
			openOperationCodes: [],
			replaceNext: false,
			refused: false,
			entities: [
				{ text: "one.ts", type: "file" },
				{ text: "two.ts", type: "file" },
			],
			entityClaims: 2,
		});
		reply(s, "answer 3");

		const query = { scope: SCOPE, append: { everyNTurns: RETAIN_EVERY_TURN.everyNTurns, options: APPEND_OPTIONS } };
		const now = Date.now();
		const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
		expect(full.retained).toEqual({ entryId: a2, start: false });
		const watch = watchReads();
		try {
			expect(readFromRecord(s, compaction, memoryTranscriptReducer, query, now)).toEqual(full);
			expect(watch.streams).toEqual([a2]);
		} finally {
			watch.stop();
		}
	});

	it("refuses a scope's first append, which reads tool results from the session's start, and reads every entry", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		write(s, "/work/first.ts", "call-1");
		writeResult(s, "call-1", "/work/out-1.ts");
		reply(s, "answer 1");
		user(s, "question 2");
		reply(s, "answer 2");
		const compaction = s.appendCompaction("summary", undefined, user(s, "question 3"), 100);
		// The call id of turn 1 again, with no result after it: a whole-session read takes turn 1's result.
		write(s, "/work/again.ts", "call-1");

		const query = { scope: SCOPE, append: { everyNTurns: RETAIN_EVERY_TURN.everyNTurns, options: APPEND_OPTIONS } };
		const now = Date.now();
		const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
		expect(full.appendWindow?.flatMap(record => record.files)).toEqual(["out-1.ts"]);
		// A read from the record gets the typed error past the bound, never a window without that result, and the
		// session manager, which holds every entry, answers from all of them.
		expect(() => readFromRecord(s, compaction, memoryTranscriptReducer, query, now)).toThrow(
			pastReducerBound(memoryTranscriptReducer, MEMORY_FIRST_APPEND).message,
		);
		expect(s.readReducer(memoryTranscriptReducer, query, now)).toEqual(full);
	});

	it("builds on a previous record the record a build from every entry gives, across appends, a union and a patch", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		write(s, "/work/first.ts", "call-1");
		writeResult(s, "call-1", "/work/out-1.ts");
		const a1 = reply(s, "answer 1");
		append(s, a1, "op-1", ["out-1.ts"], { entities: ["out-1.ts"], claims: 1 });
		user(s, "question 2");
		const a2 = reply(s, "answer 2");
		append(s, a2, "op-2", ["two.ts"], { entities: ["out-1.ts", "two.ts"], claims: 2 });
		const first = s.appendCompaction("summary 1", undefined, user(s, "question 3"), 100);
		write(s, "/work/third.ts", "call-3");
		writeResult(s, "call-3", "/work/out-3.ts");
		const a3 = reply(s, "answer 3");
		await s.patchEntries([{ entryId: a3, message: { content: [{ type: "text", text: "patched answer 3" }] } }]);
		append(s, a3, "op-3", ["out-3.ts"]);
		user(s, "question 4");
		const kept = reply(s, "answer 4");
		// The second record folds on the first's states.
		const { value: second, onRecord } = foldedOnRecord(() => s.appendCompaction("summary 2", undefined, kept, 100));
		expect(onRecord).toEqual([true]);
		expect(readResumeRecord(s.getEntry(first) as CompactionEntry, s.getSessionId())).toBeDefined();

		const entries = s.getEntries();
		const whole = memoryTranscriptReducer.init();
		for (const entry of entries.slice(
			0,
			entries.findIndex(entry => entry.id === kept),
		)) {
			memoryTranscriptReducer.step(whole, entry, { onPath: true });
		}
		const now = Date.now();
		expect(JSON.parse(storedState(s, second))).toEqual(
			JSON.parse(JSON.stringify(memoryTranscriptReducer.bound!(whole, now))),
		);
		// A marker without a union settled op-3 past the newest union: an append's entities read every entry.
		const document = appendDocumentId(s.getSessionId(), SCOPE);
		const query = { scope: SCOPE, documentId: document, documentText: true, documentEntities: true };
		const fullRead = fullReadSessionReducer(memoryTranscriptReducer, entries, s.getBranch(), now, {
			...query,
			documentRequest: { replace: false, parts: [], entities: [] },
		});
		expect(fullRead.documentEntities).toEqual(
			["out-1.ts", "two.ts", "out-3.ts"].map(file => ({ text: file, type: "file" })),
		);
		expect(() =>
			readFromRecord(s, second, memoryTranscriptReducer, {
				...query,
				documentRequest: { replace: false, parts: [], entities: [] },
			}),
		).toThrow(SessionHistoryNotLoadedError);
	});

	/** The bytes of `compactionId`'s record holds `core.memory-transcript`'s state in: base64 of zstd. */
	const encodedState = (session: SessionManager, compactionId: string): number =>
		(session.getEntry(compactionId) as CompactionEntry).resume!.reducers.states[memoryTranscriptReducer.id]!.length;

	/** `session`'s entries folded from `init()` up to `kept`, then bounded: the state a record built from every entry holds. */
	const boundFromEveryEntry = (session: SessionManager, kept: string, now: number) => {
		const entries = session.getEntries();
		const whole = memoryTranscriptReducer.init();
		for (const entry of entries.slice(
			0,
			entries.findIndex(entry => entry.id === kept),
		)) {
			memoryTranscriptReducer.step(whole, entry, { onPath: true });
		}
		return JSON.parse(JSON.stringify(memoryTranscriptReducer.bound!(whole, now)));
	};

	/** The `n`-th operation id a test writes: a UUID v5, as the writer's ids are, the same on every run. */
	const operationId = (n: number) => Bun.randomUUIDv5(String(n), "6ba7b810-9dad-11d1-80b4-00c04fd430c8");

	it("keeps a document's refused operations within a fixed size, and builds on a previous record the record a build from every entry gives", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		const a1 = reply(s, "answer 1");
		// The bank refused every window (a 413 passes each one over): 4,000 refused appends of one document.
		for (let n = 1; n <= 2_000; n++) append(s, a1, operationId(n), [], undefined, true);
		const first = s.appendCompaction("summary 1", undefined, user(s, "question 2"), 100);
		const a2 = reply(s, "answer 2");
		// None of these ids is a false positive of the first record's filter: the second record folds on the first's.
		for (let n = 2_001; n <= 2_005; n++) append(s, a2, operationId(n), [], undefined, true);
		const kept = user(s, "question 3");
		const { value: second, onRecord } = foldedOnRecord(() => s.appendCompaction("summary 2", undefined, kept, 100));
		expect(onRecord).toEqual([true]);
		const now = Date.now();
		expect(JSON.parse(storedState(s, second))).toEqual(boundFromEveryEntry(s, kept, now));
		const a3 = reply(s, "answer 3");
		for (let n = 2_006; n <= 4_000; n++) append(s, a3, operationId(n), [], undefined, true);
		// Composed on the second, or from every entry where an id is a false positive of its filter: the same record.
		const last = user(s, "question 4");
		const third = s.appendCompaction("summary 3", undefined, last, 100);
		expect(JSON.parse(storedState(s, third))).toEqual(boundFromEveryEntry(s, last, now));
		// The newest refused operations by id and a 4 KiB filter of the others, whatever the number of refusals.
		console.log(
			`memory transcript state after 2,000 / 4,000 refusals: ${encodedState(s, first)} / ${encodedState(s, third)} bytes`,
		);
		expect(encodedState(s, first)).toBeLessThan(10_240);
		expect(encodedState(s, third)).toBeLessThan(10_240);
		const query = { scope: SCOPE, documentId: appendDocumentId(s.getSessionId(), SCOPE), metadataOnly: true };
		const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
		expect(full.appendState).toMatchObject({ written: false, lastOperationId: operationId(4_000) });
		expect(readFromRecord(s, third, memoryTranscriptReducer, query, now).appendState).toEqual(full.appendState);
	});

	// What a second writer can append after the cut for the oldest refused operation, which the record keeps in its
	// filter only: a claim of it the bank then accepts, which a full read counts as refused, so the document's summary
	// cannot say whether it holds a written claim; or another refusal of it, which touches it again and the summary reads.
	for (const shape of ["a claim", "a refusal"] as const) {
		it(`reads a document after ${shape} of an operation its dropped refusals may hold as a full read does or past the bound, and builds the next record on the previous one`, async () => {
			await initSettings(EVERY_TURN_SETTINGS);
			const s = SessionManager.inMemory("/work");
			user(s, "question 1");
			const a1 = reply(s, "answer 1");
			for (let n = 1; n <= 40; n++) append(s, a1, operationId(n), ["refused.ts"], undefined, true);
			const first = s.appendCompaction("summary 1", undefined, user(s, "question 2"), 100);
			const a2 = reply(s, "answer 2");
			if (shape === "a claim") append(s, a2, operationId(1), ["again.ts"]);
			else {
				persistAppendMarker(s, {
					version: 1,
					scopeCodes: toCodes(SCOPE),
					lastEntryCodes: toCodes(a2),
					documentCodes: toCodes(appendDocumentId(s.getSessionId(), SCOPE)),
					lastOperationCodes: toCodes(operationId(1)),
					openOperationCodes: [],
					replaceNext: false,
					refused: true,
				});
			}
			const query = { scope: SCOPE, documentId: appendDocumentId(s.getSessionId(), SCOPE), metadataOnly: true };
			const now = Date.now();
			const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
			// A full read counts no claim of an operation a marker refused, wherever the refusal lies.
			expect(full.appendState?.written).toBe(false);
			const acceptedUnsure = pastReducerBound(memoryTranscriptReducer, MEMORY_ACCEPTED_UNSURE).message;
			if (shape === "a claim") {
				expect(() => readFromRecord(s, first, memoryTranscriptReducer, query, now)).toThrow(acceptedUnsure);
			} else {
				expect(readFromRecord(s, first, memoryTranscriptReducer, query, now)).toEqual(full);
			}
			expect(s.readReducer(memoryTranscriptReducer, query, now)).toEqual(full);
			const kept = user(s, "question 3");
			const { value: second, onRecord } = foldedOnRecord(() =>
				s.appendCompaction("summary 2", undefined, kept, 100),
			);
			expect(onRecord).toEqual([true]);
			expect(JSON.parse(storedState(s, second))).toEqual(boundFromEveryEntry(s, kept, now));
			// No later claim's acceptance ended that doubt yet: the next record's summary answers no read either.
			if (shape === "a claim") {
				expect(() => readFromRecord(s, second, memoryTranscriptReducer, query, now)).toThrow(acceptedUnsure);
			} else {
				const later = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
				expect(readFromRecord(s, second, memoryTranscriptReducer, query, now)).toEqual(later);
			}
		});
	}

	/** A document's reads: whether it holds a written claim, its text as a replace sends it, and its entities. */
	const documentQueries = (session: SessionManager) => {
		const documentId = appendDocumentId(session.getSessionId(), SCOPE);
		return {
			state: { scope: SCOPE, documentId, metadataOnly: true },
			text: { scope: SCOPE, documentId, documentText: true },
			entities: {
				scope: SCOPE,
				documentId,
				documentEntities: true,
				documentRequest: { replace: false, parts: [], entities: [] },
			},
		} satisfies Record<string, MemoryTranscriptQuery>;
	};

	it("ends the doubt about an accepted claim of a dropped refused operation at the next accepted claim's union, and reads the document without history", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		const a1 = reply(s, "answer 1");
		for (let n = 1; n <= 40; n++) append(s, a1, operationId(n), ["refused.ts"], undefined, true);
		const first = s.appendCompaction("summary 1", undefined, user(s, "question 2"), 100);
		// A second writer's claim of the oldest refused operation, which the bank accepts; its union holds its own file.
		append(s, reply(s, "answer 2"), operationId(1), ["again.ts"], { entities: ["again.ts"], claims: 41 });
		const queries = documentQueries(s);
		const now = Date.now();
		const doubt = pastReducerBound(memoryTranscriptReducer, MEMORY_ACCEPTED_UNSURE).message;
		for (const query of Object.values(queries)) {
			expect(() => readFromRecord(s, first, memoryTranscriptReducer, query, now)).toThrow(doubt);
		}
		// The next window, accepted with the union a writer computes as a full read does: a full read counts the claim of
		// operation 1 as refused, and so does the summary from here on.
		append(s, reply(s, "answer 3"), "op-new", ["new.ts"], { entities: ["new.ts"], claims: 42 });
		const full = (query: MemoryTranscriptQuery) =>
			fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
		expect(full(queries.entities).documentEntities).toEqual([{ text: "new.ts", type: "file" }]);
		for (const query of Object.values(queries)) {
			expect(readFromRecord(s, first, memoryTranscriptReducer, query, now)).toEqual(full(query));
		}
		const kept = user(s, "question 4");
		const { value: second, onRecord } = foldedOnRecord(() => s.appendCompaction("summary 2", undefined, kept, 100));
		expect(onRecord).toEqual([true]);
		const stored = JSON.parse(storedState(s, second));
		expect(stored).toEqual(boundFromEveryEntry(s, kept, now));
		expect(stored.documents[0].refusedUnsure).toBeUndefined();
		for (const query of Object.values(queries)) {
			expect(readFromRecord(s, second, memoryTranscriptReducer, query, now)).toEqual(full(query));
		}
	});

	it("answers the reads of a document that an accepted claim of a dropped refused operation cannot change", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		const a1 = reply(s, "answer 1");
		// A window the bank kept: the document holds a written claim whatever a later claim's operation was.
		append(s, a1, "op-0", ["kept.ts"], { entities: ["kept.ts"], claims: 1 });
		for (let n = 1; n <= 40; n++) append(s, a1, operationId(n), ["refused.ts"], undefined, true);
		const first = s.appendCompaction("summary 1", undefined, user(s, "question 2"), 100);
		append(s, reply(s, "answer 2"), operationId(1), ["again.ts"], { entities: ["kept.ts", "again.ts"], claims: 42 });
		const queries = documentQueries(s);
		const now = Date.now();
		const full = (query: MemoryTranscriptQuery) =>
			fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
		// Its written state, and its text, which the record streams from the document's first claim.
		expect(readFromRecord(s, first, memoryTranscriptReducer, queries.state, now)).toEqual(full(queries.state));
		expect(readFromRecord(s, first, memoryTranscriptReducer, queries.text, now)).toEqual(full(queries.text));
		// Its entities come from the accepting marker's union, which holds the doubtful claim's file.
		expect(full(queries.entities).documentEntities).toEqual([{ text: "kept.ts", type: "file" }]);
		expect(() => readFromRecord(s, first, memoryTranscriptReducer, queries.entities, now)).toThrow(
			pastReducerBound(memoryTranscriptReducer, MEMORY_ACCEPTED_UNSURE).message,
		);
	});

	it("keeps a refused operation that each of 100 other refusals follows a touch of, and reads a later claim of it from the record", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		const a1 = reply(s, "answer 1");
		const inUse = operationId(0);
		append(s, a1, inUse, ["refused.ts"], undefined, true);
		for (let n = 1; n <= 100; n++) {
			append(s, a1, operationId(n), [], undefined, true);
			// The refused window sent again: its claim and the bank's refusal touch the operation.
			append(s, a1, inUse, ["refused.ts"], undefined, true);
		}
		const first = s.appendCompaction("summary 1", undefined, user(s, "question 2"), 100);
		const [document] = JSON.parse(storedState(s, first)).documents;
		expect(document.refused).toHaveLength(16);
		expect(document.refused.at(-1)).toBe(inUse);
		expect(document.refusedUnsure).toBeUndefined();
		// A claim of it after the cut, which the bank accepts: a full read counts it as refused, and so does the summary.
		append(s, reply(s, "answer 2"), inUse, ["again.ts"]);
		const query = { scope: SCOPE, documentId: appendDocumentId(s.getSessionId(), SCOPE), metadataOnly: true };
		const now = Date.now();
		const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
		expect(full.appendState).toMatchObject({ written: false, lastOperationId: inUse });
		expect(readFromRecord(s, first, memoryTranscriptReducer, query, now)).toEqual(full);
	});

	it("keeps a scope's position that each of 100 later turns, each retained to another scope, follows a marker of, and reads its window from the record", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		const a1 = reply(s, "answer 1");
		persistRetainedThrough(s, SCOPE, a1, Date.now());
		for (let n = 2; n <= 101; n++) {
			user(s, `question ${n}`);
			persistRetainedThrough(s, "bank-b", reply(s, `answer ${n}`), Date.now());
			// The scope writes its state at its position again (`#writeAppendState`): a marker naming the same entry.
			persistRetainedThrough(s, SCOPE, a1, Date.now());
		}
		const first = s.appendCompaction("summary 1", undefined, user(s, "question 102"), 100);
		persistRetainedThrough(s, SCOPE, a1, Date.now());
		reply(s, "answer 102");
		const query = { scope: SCOPE, retain: RETAIN_EVERY_TURN };
		const now = Date.now();
		const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
		expect(full.retained).toEqual({ entryId: a1, start: false });
		const watch = watchReads();
		try {
			expect(readFromRecord(s, first, memoryTranscriptReducer, query, now)).toEqual(full);
			expect(watch.streams).toEqual([a1]);
		} finally {
			watch.stop();
		}
	});

	// A claim made after the cut for a window whose last entry lies before it: the generator's every refusal began so.
	// The newest message before the cut, with text or a tool call without, is held, so the record keeps it; an older
	// message that no record named is not.
	const CLAIMED = [
		"the newest message",
		"the newest message, a tool call",
		"a message a newer one displaced",
	] as const;
	for (const named of CLAIMED) {
		it(`reads a scope whose claim after the cut names ${named} before it as a full read does or past the bound, and builds the next record on the previous one`, async () => {
			await initSettings(EVERY_TURN_SETTINGS);
			const s = SessionManager.inMemory("/work");
			user(s, "question 1");
			const a1 = reply(s, "answer 1");
			append(s, a1, "op-1", [], { entities: [], claims: 1 });
			user(s, "question 2");
			const a2 = reply(s, "answer 2");
			const q3 = user(s, "question 3");
			const a3 = reply(s, "answer 3");
			const call = named === "the newest message, a tool call" ? write(s, "/work/c.ts", "call-3") : undefined;
			const first = s.appendCompaction("summary 1", undefined, s.appendCustomEntry("a-later-entry", {}), 100);
			const held = named !== "a message a newer one displaced";
			const last = held ? (call ?? a3) : a2;
			append(s, last, "op-2", [], { entities: [], claims: 2 });
			user(s, "question 4");
			const query = {
				scope: SCOPE,
				append: { everyNTurns: RETAIN_EVERY_TURN.everyNTurns, options: APPEND_OPTIONS },
			};
			const now = Date.now();
			const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
			expect(full.retained).toEqual({ entryId: last, start: false });
			if (held) {
				expect(readFromRecord(s, first, memoryTranscriptReducer, query, now)).toEqual(full);
			} else {
				expect(() => readFromRecord(s, first, memoryTranscriptReducer, query, now)).toThrow(
					pastReducerBound(memoryTranscriptReducer, `a marker of ${SCOPE} names an entry from before the cut`)
						.message,
				);
			}
			expect(s.readReducer(memoryTranscriptReducer, query, now)).toEqual(full);
			const kept = s.appendCustomEntry("a-later-entry", {});
			const { value: second, onRecord } = foldedOnRecord(() =>
				s.appendCompaction("summary 2", undefined, kept, 100),
			);
			expect(onRecord).toEqual([true]);
			expect(JSON.parse(storedState(s, second))).toEqual(boundFromEveryEntry(s, kept, now));
			const { journal } = JSON.parse(storedState(s, second));
			expect(journal.some((entry: SessionEntry) => entry.id === last)).toBe(held);
			expect(journal.some((entry: SessionEntry) => entry.id === q3)).toBe(false);
		});
	}

	/** A uniform draw in [0, 1) from `seed` on (mulberry32). */
	const draws = (seed: number): (() => number) => {
		let state = seed;
		return () => {
			state = (state + 0x6d2b79f5) | 0;
			let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
			mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
			return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
		};
	};

	const GENERATED_SCOPES = [SCOPE, "bank-b", "bank-c"];

	/**
	 * `steps` steps from `seed` of a session that retains to three scopes in both modes: turns with tool calls; markers
	 * and pending records naming the newest message, the scope's position, or an older message; append claims, a quarter
	 * of them of an operation the bank refused before, and their markers, half of them refusals, with the document's
	 * entity union as a writer computes it; and refusals of operations no pending claim has, new or refused before.
	 * `cuts` are the entry counts a compaction cuts at, some between a message and the claim that names it.
	 */
	const generatedSession = (seed: number, steps: number) => {
		const next = draws(seed);
		const int = (count: number) => Math.floor(next() * count);
		const s = SessionManager.inMemory("/work");
		const messages: string[] = [];
		const refusedOf = new Map<string, string[]>(GENERATED_SCOPES.map(scope => [scope, []]));
		const open = new Map<string, { data: HindsightAppendPendingEntryData; id: string }>();
		const claimed = new Set<string>();
		const cuts: number[] = [];
		let operations = 0;
		for (let step = 0; step < steps; step++) {
			const scope = GENERATED_SCOPES[int(GENERATED_SCOPES.length)]!;
			const document = appendDocumentId(s.getSessionId(), scope);
			const refused = refusedOf.get(scope)!;
			const named = (): string => {
				const roll = next();
				if (roll < 0.6) return messages.at(-1)!;
				if (roll < 0.8) {
					const entries = s.getEntries();
					const { index } = retainedPosition(entries, scope);
					if (index !== -1) return entries[index]!.id;
				}
				return messages[int(messages.length)]!;
			};
			const roll = next();
			if (messages.length === 0 || roll < 0.2) messages.push(user(s, `question ${step}`));
			else if (roll < 0.34) messages.push(reply(s, `answer ${step}`));
			else if (roll < 0.4) {
				messages.push(write(s, `/work/in-${step}.ts`, `call-${step}`));
				writeResult(s, `call-${step}`, `/work/out-${step}.ts`);
			} else if (roll < 0.47) {
				const refusal = next() < 0.2 ? { refused: true } : undefined;
				persistRetainedThrough(s, scope, next() < 0.05 ? "" : named(), Date.now(), refusal);
			} else if (roll < 0.52) {
				persistRetainPending(s, {
					version: 1,
					scopeCodes: toCodes(scope),
					firstEntryCodes: toCodes(messages[0]!),
					lastEntryCodes: toCodes(named()),
					transcriptParts: [`window ${step}`],
					documentTime: Date.now(),
					sourceTime: Date.now(),
					sessionIdCodes: toCodes(s.getSessionId()),
				});
			} else if (roll < 0.72) {
				const operation =
					refused.length > 0 && next() < 0.25 ? refused[int(refused.length)]! : `op-${++operations}`;
				const data: HindsightAppendPendingEntryData = {
					version: 1,
					scopeCodes: toCodes(scope),
					lastEntryCodes: toCodes(named()),
					documentCodes: toCodes(document),
					operationCodes: toCodes(operation),
					replace: next() < 0.2,
					parts: [`window ${step}`],
					sourceTime: Date.now(),
					sessionIdCodes: toCodes(s.getSessionId()),
					metadata: {},
					entities: [{ text: `file-${int(20)}.ts`, type: "file" }],
				};
				open.set(scope, { data, id: persistAppendClaim(s, data) });
				claimed.add(scope);
			} else if (roll < 0.88) {
				const claim = open.get(scope);
				if (claim) {
					open.delete(scope);
					const entries = s.getEntries();
					const before = entries.findIndex(entry => entry.id === claim.id);
					const refusal = next() < 0.5;
					if (refusal) refused.push(fromCodes(claim.data.operationCodes));
					const union = appendDocumentEntities(entries, scope, document, [], before);
					persistAppendMarker(s, {
						version: 1,
						scopeCodes: claim.data.scopeCodes,
						lastEntryCodes: claim.data.lastEntryCodes,
						documentCodes: claim.data.documentCodes,
						lastOperationCodes: claim.data.operationCodes,
						openOperationCodes: [],
						replaceNext: false,
						refused: refusal,
						...(next() < 0.7 && {
							entities: refusal ? union : uniqueEntities([...union, ...claim.data.entities]),
							entityClaims: appendClaimCount(entries, scope, document, before) + 1,
						}),
					});
				}
			} else if (claimed.has(scope)) {
				// A refusal of an operation no pending claim has, as writers write one only after the document's first
				// claim: a new operation, or one the bank refused before.
				const operation = refused.length > 0 && next() < 0.5 ? refused[int(refused.length)]! : `op-${++operations}`;
				if (!refused.includes(operation)) refused.push(operation);
				persistAppendMarker(s, {
					version: 1,
					scopeCodes: toCodes(scope),
					lastEntryCodes: toCodes(named()),
					documentCodes: toCodes(document),
					lastOperationCodes: toCodes(operation),
					openOperationCodes: [],
					replaceNext: false,
					refused: true,
				});
			}
			if (next() < 0.04) cuts.push(s.getEntries().length);
		}
		return { entries: s.getEntries(), cuts, sessionId: s.getSessionId() };
	};

	/** Every window, document and recall read the generated session's scopes ask for. */
	const generatedQueries = (sessionId: string): Record<string, MemoryTranscriptQuery> => {
		const asked: Record<string, MemoryTranscriptQuery> = { recall: { recallTurns: 3 } };
		for (const scope of GENERATED_SCOPES) {
			const documentId = appendDocumentId(sessionId, scope);
			asked[`${scope}:retain`] = { scope, retain: RETAIN_EVERY_TURN };
			asked[`${scope}:forced`] = { scope, retain: { ...RETAIN_EVERY_TURN, forced: true } };
			asked[`${scope}:append`] = { scope, append: { everyNTurns: 1, options: APPEND_OPTIONS } };
			asked[`${scope}:state`] = { scope, documentId };
			asked[`${scope}:text`] = { scope, documentId, documentText: true };
		}
		return asked;
	};

	/** The entry a Hindsight marker or pending record names; undefined for any other entry. */
	const namedBy = (entry: SessionEntry): string | undefined => {
		for (const [scope, marker] of retainScopes([entry])) {
			return marker ? markerPosition(entry, scope) : fromCodes(pendingRecordOf(entry, scope)!.data.lastEntryCodes);
		}
		return undefined;
	};

	/**
	 * Records built at each of `cuts` (entry counts, rising), each on the previous record: bounded, encoded, decoded and
	 * folded on. `mismatches` names each whose bytes differ from the bound of a fold from every entry before its cut,
	 * and `refusals` each that `exact` refused. At each, every query of `asked` is read from the state folded on from
	 * the previous record and from the new record, with readers of the entries before the cut: `wrong` names each read
	 * that answers otherwise than the full read, or throws anything but the typed error past the bound; `fenced` counts
	 * the others that throw, by reason. `namedBeforeCut` counts the records after a cut that name an entry the state
	 * folded on does not hold, and `returns` the claims and refusals after a cut of an operation refused before it that
	 * the document's kept refused operations leave out: each cause of a refusal of the previous rule. `acceptedDoubts`
	 * and `pendingDoubts` count the records with a document doubtful of an accepted claim or a pending one.
	 */
	const chain = (
		entries: readonly SessionEntry[],
		cuts: readonly number[],
		asked: Record<string, MemoryTranscriptQuery>,
	) => {
		const reducer = memoryTranscriptReducer;
		const now = Date.now();
		const mismatches: number[] = [];
		const refusals: number[] = [];
		const wrong: string[] = [];
		const fenced: Record<string, number> = {};
		let answered = 0;
		let namedBeforeCut = 0;
		let returns = 0;
		let acceptedDoubts = 0;
		let pendingDoubts = 0;
		let record: string | undefined;
		let from = 0;
		for (const cut of cuts) {
			const stored = record === undefined ? reducer.init() : decodeEncodedJson(record);
			if (!reducer.validate(stored)) throw new Error(`the record before entry ${from} is not valid`);
			let onward = stored;
			const refusedBefore = new Set<string>();
			for (const entry of entries.slice(0, from)) {
				if (entry.type === "custom" && entry.customType === HINDSIGHT_APPEND_ENTRY_TYPE && isRecord(entry.data)) {
					if (entry.data.refused === true) refusedBefore.add(fromCodes(entry.data.lastOperationCodes as number[]));
				}
			}
			for (const entry of entries.slice(from, cut)) {
				const named = namedBy(entry);
				if (record !== undefined && named && !onward.journal.some(held => held.id === named)) namedBeforeCut++;
				if (record !== undefined && entry.type === "custom" && isRecord(entry.data)) {
					const operationCodes =
						entry.customType === HINDSIGHT_APPEND_PENDING_ENTRY_TYPE
							? entry.data.operationCodes
							: entry.customType === HINDSIGHT_APPEND_ENTRY_TYPE && entry.data.refused === true
								? entry.data.lastOperationCodes
								: undefined;
					const operation = operationCodes === undefined ? undefined : fromCodes(operationCodes as number[]);
					const kept = onward.documents.flatMap(document => document.refused);
					if (operation !== undefined && refusedBefore.has(operation) && !kept.includes(operation)) returns++;
				}
				reducer.step(onward, entry, { onPath: true });
			}
			const before = entries.slice(0, cut);
			if (record !== undefined && reducer.exact?.(onward) === false) {
				refusals.push(cut);
				onward = reducer.init();
				for (const entry of before) reducer.step(onward, entry, { onPath: true });
			}
			const full = reducer.init();
			for (const entry of before) reducer.step(full, entry, { onPath: true });
			const encoded = encodeReducerState(reducer.bound!(onward, now));
			if (encoded !== encodeReducerState(reducer.bound!(full, now))) mismatches.push(cut);
			const states = { onward, record: decodeEncodedJson(encoded) as MemoryTranscriptState };
			if (states.record.documents.some(document => document.refusedUnsure !== undefined)) acceptedDoubts++;
			if (states.record.documents.some(document => document.pending.some(claim => claim.unsure))) pendingDoubts++;
			const history = entriesReader(before);
			const stream = entriesStreamReader(before);
			for (const [name, query] of Object.entries(asked)) {
				const reference = reducer.read(full, now, query);
				for (const [source, state] of Object.entries(states)) {
					try {
						if (Bun.deepEquals(reducer.read(state, now, query, history, stream), reference)) answered++;
						else wrong.push(`${cut}/${source}/${name}`);
					} catch (error) {
						if (!(error instanceof SessionHistoryNotLoadedError) || !error.pastBound) {
							wrong.push(`${cut}/${source}/${name}: ${String(error)}`);
						} else {
							const reason = /\((.*)\): the stored state/.exec(error.message)?.[1] ?? error.message;
							fenced[reason] = (fenced[reason] ?? 0) + 1;
						}
					}
				}
			}
			record = encoded;
			from = cut;
		}
		return { mismatches, refusals, wrong, fenced, answered, namedBeforeCut, returns, acceptedDoubts, pendingDoubts };
	};

	it("builds every record on the previous one as the record from every entry, across drops, returns and claims after the cut, and reads each window as a full read does or past the bound", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		expect(memoryTranscriptReducer.exact).toBeUndefined();
		const totals = {
			cuts: 0,
			answered: 0,
			fences: 0,
			namedBeforeCut: 0,
			returns: 0,
			acceptedDoubts: 0,
			pendingDoubts: 0,
		};
		const fenced: Record<string, number> = {};
		for (const seed of [1, 2, 3, 4]) {
			const { entries, cuts, sessionId } = generatedSession(seed, 900);
			const result = chain(entries, cuts, generatedQueries(sessionId));
			expect({ seed, mismatches: result.mismatches, refusals: result.refusals, wrong: result.wrong }).toEqual({
				seed,
				mismatches: [],
				refusals: [],
				wrong: [],
			});
			totals.cuts += cuts.length;
			totals.answered += result.answered;
			totals.namedBeforeCut += result.namedBeforeCut;
			totals.returns += result.returns;
			totals.acceptedDoubts += result.acceptedDoubts;
			totals.pendingDoubts += result.pendingDoubts;
			for (const [reason, count] of Object.entries(result.fenced)) {
				fenced[reason] = (fenced[reason] ?? 0) + count;
				totals.fences += count;
			}
		}
		console.log(
			`generated memory transcript chains: ${JSON.stringify(totals)}; fenced by reason: ${JSON.stringify(fenced)}`,
		);
		// The causes of the previous rule's refusals occur, and most reads answer.
		expect(totals.namedBeforeCut).toBeGreaterThan(0);
		expect(totals.returns).toBeGreaterThan(0);
		expect(totals.answered).toBeGreaterThan(totals.fences);
	}, 120_000);

	// A `last-turn` window ends at the newest message with text, which is not the newest message where a tool call
	// without text, or a user message, came after it: a marker after the cut names it, as the window's last entry.
	const TEXT_SHAPES: Record<string, (session: SessionManager) => string> = {
		"an older user message with text while the newest message has none": session => {
			const named = user(session, "question 1");
			write(session, "/work/a.ts", "call-1");
			return named;
		},
		"an older assistant message with text while the newest message has none": session => {
			user(session, "question 1");
			const named = reply(session, "answer 1");
			write(session, "/work/a.ts", "call-1");
			return named;
		},
		"an assistant message with text while a newer user message has text": session => {
			user(session, "question 1");
			const named = reply(session, "answer 1");
			user(session, "question 2");
			return named;
		},
	};
	for (const [shape, before] of Object.entries(TEXT_SHAPES)) {
		it(`keeps the position a marker after the cut names at ${shape}, and builds the next record on the previous one byte for byte`, async () => {
			await initSettings(EVERY_TURN_SETTINGS);
			const s = SessionManager.inMemory("/work");
			const named = before(s);
			const cut = s.getEntries().length;
			persistRetainedThrough(s, SCOPE, named, Date.now());
			user(s, "question 3");
			reply(s, "answer 3");
			const entries = s.getEntries();
			expect(retainedPosition(entries, SCOPE).index).toBe(entries.findIndex(entry => entry.id === named));
			// At each cut, the state folded on and the record read the retain window from the position as a full read does.
			const result = chain(entries, [cut, entries.length], { retain: { scope: SCOPE, retain: RETAIN_EVERY_TURN } });
			expect(result).toMatchObject({ mismatches: [], refusals: [], wrong: [], fenced: {}, answered: 4 });
		});
	}

	it("refuses a record built under reducer version 2, and the session manager reads every entry", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		const a1 = reply(s, "answer 1");
		persistRetainedThrough(s, SCOPE, a1, Date.now());
		user(s, "question 2");
		reply(s, "answer 2");
		user(s, "question 3");
		reply(s, "answer 3");
		// Both records, the second built on the first, name version 2; they hold what this version's bound keeps.
		const second = underVersion2(() => {
			s.appendCompaction("summary 1", undefined, user(s, "question 4"), 100);
			reply(s, "answer 4");
			user(s, "question 5");
			reply(s, "answer 5");
			const id = s.appendCompaction("summary 2", undefined, user(s, "question 6"), 100);
			// The version that built the record reads it.
			expect(readResumeRecord(s.getEntry(id) as CompactionEntry, s.getSessionId())).toBeDefined();
			return id;
		});
		reply(s, "answer 6");

		const query = { scope: SCOPE, retain: RETAIN_EVERY_TURN };
		const now = Date.now();
		const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
		expect(full.retained).toEqual({ entryId: a1, start: false });
		// This version refuses the version 2 record: a resume from it gets the typed error, never an answer from its
		// state, and the session manager, which holds every entry, answers from all of them.
		expect(readResumeRecord(s.getEntry(second) as CompactionEntry, s.getSessionId())).toBeUndefined();
		const all = s.getEntries();
		expect(() =>
			resumedRead(s, second, query, { read: entriesReader(all), stream: entriesStreamReader(all) }),
		).toThrow(SessionHistoryNotLoadedError);
		expect(s.readReducer(memoryTranscriptReducer, query, now)).toEqual(full);
	});

	/**
	 * The encoded memory-transcript state of a session with one user turn, whose append (claim and marker with its
	 * entity union) set the scope's position at its answer, followed by `entries` entries of tool calls, their results
	 * and replies, then a compaction that keeps from the next user turn.
	 */
	const stretchState = (entries: number): string => {
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		const a1 = reply(s, "answer 1");
		append(s, a1, "op-1", [], { entities: [], claims: 1 });
		for (let call = 0; entries - 3 * call >= 3; call++) {
			const id = `call-${call}`;
			s.appendMessage(
				assistantMessage(
					[{ type: "toolCall", id, name: "read", arguments: { path: `/work/f-${call}.ts` } }],
					"toolUse",
				),
			);
			s.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				content: [{ type: "text", text: `result ${call}` }],
				isError: false,
				timestamp: Date.now(),
			});
			reply(s, `reply ${call}`);
		}
		const id = s.appendCompaction("summary", undefined, user(s, "question 2"), 100);
		const compaction = s.getEntry(id) as CompactionEntry;
		if (!compaction.resume) throw new Error(`the compaction after ${entries} entries has no resume record`);
		return compaction.resume.reducers.states[memoryTranscriptReducer.id]!;
	};

	it("keeps the encoded state of a long stretch since a user turn at a size the stretch's length does not change", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const short = stretchState(2_000);
		const long = stretchState(8_000);
		console.log(
			`memory transcript state over a stretch of 2,000 / 8,000 entries: ${short.length} / ${long.length} bytes`,
		);
		// Base64 of zstd: a fixed set of ids, counts and positions whatever the stretch holds.
		expect(long.length).toBeLessThan(2048);
		expect(Math.abs(long.length - short.length)).toBeLessThan(64);
	});

	it("recalls with `recallContextTurns` 1 from the newest prompt alone, reading no history", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		for (let n = 1; n <= 3; n++) {
			user(s, `question ${n}`);
			reply(s, `answer ${n}`);
		}
		const bank = new FakeBank();
		const omp = new Process(s, bank, { autoRecall: true, recallContextTurns: 1 });
		const windows = vi.spyOn(s, "readReducerWindow");
		const read = vi.spyOn(memoryTranscriptReducer, "read");
		const prompt = "the next prompt";
		await omp.state.beforeAgentStartPrompt(prompt);
		omp.state.dispose();
		expect(bank.recallRequests.map(request => request.query)).toEqual([prompt]);
		expect(windows).not.toHaveBeenCalled();
		expect(read.mock.calls.filter(([, , query]) => query.recallTurns !== undefined)).toEqual([]);
	});
});
