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
	appendDocumentId,
	appendRequestText,
	findAppendState,
	nextAppendWindow,
	persistAppendClaim,
	persistAppendMarker,
} from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import { composeRecallQuery, sliceLastTurnsByUserBoundary } from "@oh-my-pi/pi-coding-agent/hindsight/content";
import {
	MEMORY_FIRST_APPEND,
	MEMORY_REFUSED_DROPPED,
	type MemoryTranscriptAnswer,
	type MemoryTranscriptQuery,
	memoryTranscriptReducer,
	memoryTranscriptSettings,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import {
	findUnfinishedRecord,
	nextRetainWindow,
	persistRetainedThrough,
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
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { loadSessionReducers } from "@oh-my-pi/pi-coding-agent/session/session-reducer-loaders";
import {
	decodeReducerState,
	entriesStreamReader,
	fullReadSessionReducer,
	pastReducerBound,
	readSessionReducer,
	registerSessionReducer,
	type SessionEntryReader,
	type SessionEntryStreamReader,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	arrival,
	assistantMessage,
	cleanUp,
	FakeBank,
	newSession,
	Process,
	reopen,
	sessionFileOf,
	startClock,
	stopClock,
	tempDir,
} from "../hindsight-retain-harness";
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
		// The second record folds on the first's states, which the reducer takes as exact.
		const exact = vi.spyOn(memoryTranscriptReducer, "exact");
		const second = s.appendCompaction("summary 2", undefined, kept, 100);
		expect(exact.mock.results.map(result => result.value)).toEqual([true]);
		exact.mockRestore();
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
		const exact = vi.spyOn(memoryTranscriptReducer, "exact");
		const second = s.appendCompaction("summary 2", undefined, kept, 100);
		expect(exact.mock.results.map(result => result.value)).toEqual([true]);
		exact.mockRestore();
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
	// filter only: a claim of it the bank then accepts, or another refusal of it.
	for (const shape of ["a claim", "a refusal"] as const) {
		it(`refuses a document after ${shape} of an operation its dropped refusals may hold, and builds the next record from every entry`, async () => {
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
			expect(() => readFromRecord(s, first, memoryTranscriptReducer, query, now)).toThrow(
				pastReducerBound(memoryTranscriptReducer, MEMORY_REFUSED_DROPPED).message,
			);
			expect(s.readReducer(memoryTranscriptReducer, query, now)).toEqual(full);
			const kept = user(s, "question 3");
			const exact = vi.spyOn(memoryTranscriptReducer, "exact");
			const second = s.appendCompaction("summary 2", undefined, kept, 100);
			expect(exact.mock.results.map(result => result.value)).toEqual([false]);
			exact.mockRestore();
			expect(JSON.parse(storedState(s, second))).toEqual(boundFromEveryEntry(s, kept, now));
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
