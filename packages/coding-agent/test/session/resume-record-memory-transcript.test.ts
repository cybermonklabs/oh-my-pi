/**
 * The memory transcript reducer (`core.memory-transcript`) with a memory backend on. A compaction's resume record keeps
 * the entries the next retain, append and recall windows read by id, without their bodies: with Hindsight retaining in
 * `last-turn` and `append` mode, and with Mnemopi, the compaction entry is the same size whether the recent turns hold
 * a few bytes or megabytes (the bound of `agent-session-entry-patch-persistence.test.ts`, 1,024 bytes).
 *
 * A resume from the record (its state plus the entries from the compaction's cut on) reads the older entries a window
 * needs by id, through a reader of the session's entries that keeps each id it is asked for, and gives each memory
 * reader what the reader gives over a full open of the same file: the retain window, the unfinished retain, the append
 * window and document, the recall query's messages and the count of user turns. It asks for no entry of the turns no
 * window reads. A reader that holds only the entries from the cut on, or no reader, gets the typed error, never a
 * shorter answer; a session manager that holds every entry reads the older entries from its own index, each read
 * starting from the record's state, not from a fold of every entry.
 *
 * With Hindsight retaining every turn and no overlap turns, a record built on a previous record keeps a scope's retain
 * position, and a first append whose window calls a tool again whose only earlier result lies before the cut gets the
 * typed error, never an answer without that result. A call with no result in the user turn before a first append's
 * window, which the record keeps, is not one of the window's: a resume from the record answers as a full open does.
 * A record that names version 2 of the reducer is refused by that version alone: a resume from it gets the typed
 * error, and the session manager reads every entry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	appendDocumentId,
	appendRequestText,
	findAppendState,
	nextAppendWindow,
} from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import { composeRecallQuery, sliceLastTurnsByUserBoundary } from "@oh-my-pi/pi-coding-agent/hindsight/content";
import {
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
	fullReadSessionReducer,
	readSessionReducer,
	registerSessionReducer,
	type SessionEntryReader,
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
/** With Hindsight on, a recall query's turns are the larger of the backends' (`mnemopi.recallContextTurns`: 3). */
const HINDSIGHT_RECALL_TURNS = 3;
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

/** A reader of `entries` by id that keeps each id it is asked for. */
function recordingReader(entries: readonly SessionEntry[]): { read: SessionEntryReader; asked: string[] } {
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	const asked: string[] = [];
	return {
		asked,
		read: ids => {
			asked.push(...ids);
			return ids.map(id => byId.get(id));
		},
	};
}

/**
 * The reads of {@link memoryTranscriptReducer} until `stop()`: for each, whether it started from a record's state (one
 * with frames) and was given a reader, and every id it asked that reader for. A session manager whose reader does not
 * serve those ids answers from a fold of every entry instead, whose state has no frames and gets no reader.
 */
function watchReads(): { throughReader: boolean[]; asked: string[]; stop(): void } {
	const read = memoryTranscriptReducer.read;
	const throughReader: boolean[] = [];
	const asked: string[] = [];
	const spy = vi.spyOn(memoryTranscriptReducer, "read").mockImplementation((state, now, query, history) => {
		throughReader.push(state.frames > 0 && history !== undefined);
		const counted: SessionEntryReader | undefined = history
			? ids => {
					asked.push(...ids);
					return history(ids);
				}
			: undefined;
		return read.call(memoryTranscriptReducer, state, now, query, counted);
	});
	return { throughReader, asked, stop: () => spy.mockRestore() };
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

/** `query` read as a resume from `compactionId`'s record reads it: the record's state, the entries from its cut on and `history`. */
function resumedRead(
	session: SessionManager,
	compactionId: string,
	query: MemoryTranscriptQuery,
	history?: SessionEntryReader,
) {
	const { tail, tailPath } = recordTail(session, compactionId);
	return readSessionReducer(
		memoryTranscriptReducer,
		tail,
		tailPath,
		Date.now(),
		query,
		session.getSessionId(),
		history,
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
			expect(answers(query => resumedRead(full, built.compactionId, query, reader.read))).toEqual(expected);
			// It read by id only entries before the cut from turn 3 on (the windows' messages and tool results, the
			// document's claim, the unfinished pending record), and no entry of turns 1 and 2.
			const fileIndex = new Map(all.map((entry, index) => [entry.id, index]));
			const from = fileIndex.get(built.turns.get(3)![0]!)!;
			const cut = fileIndex.get(built.turns.get(5)![0]!)!;
			console.log(`Hindsight on: the resumed reads asked for ${new Set(reader.asked).size} entries by id`);
			expect(reader.asked.length).toBeGreaterThan(0);
			expect(reader.asked.filter(id => !(fileIndex.get(id)! >= from && fileIndex.get(id)! < cut))).toEqual([]);
			// The session manager of the full open reads the older entries from its own index.
			const managed = watchReads();
			try {
				expect(answers(query => full.readReducer(memoryTranscriptReducer, query))).toEqual(expected);
			} finally {
				managed.stop();
			}
			// Each of its five reads started from the record and read the entries before the cut through its reader, the
			// ids the resumed reads asked for: a reader that returns none makes a read fold every entry instead.
			expect(managed.throughReader).toEqual([true, true, true, true, true]);
			expect(new Set(managed.asked)).toEqual(new Set(reader.asked));

			// A reader of the entries from the cut on only, and no reader, get the typed error.
			const { tail } = recordTail(full, built.compactionId);
			for (const query of [queries.recall, queries.retain, queries.document]) {
				expect(() => resumedRead(full, built.compactionId, query, recordingReader(tail).read)).toThrow(
					SessionHistoryNotLoadedError,
				);
				expect(() => resumedRead(full, built.compactionId, query)).toThrow(SessionHistoryNotLoadedError);
			}
			// The count of user turns reads no body.
			const counted = recordingReader(all);
			expect(resumedRead(full, built.compactionId, {}, counted.read).userTurns).toBe(expected.userTurns);
			expect(counted.asked).toEqual([]);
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
			const resumed = resumedRead(full, built.compactionId, { recallTurns: MNEMOPI_RECALL_TURNS }, reader.read);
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
			// It read by id only the messages of turn 4 (turn 5 is after the cut), and no entry of turns 1 to 3.
			const fileIndex = new Map(all.map((entry, index) => [entry.id, index]));
			const from = fileIndex.get(built.turns.get(4)![0]!)!;
			const cut = fileIndex.get(built.turns.get(5)![0]!)!;
			console.log(`Mnemopi on: the resumed read asked for ${new Set(reader.asked).size} entries by id`);
			expect(reader.asked.length).toBeGreaterThan(0);
			expect(reader.asked.filter(id => !(fileIndex.get(id)! >= from && fileIndex.get(id)! < cut))).toEqual([]);
			const managed = watchReads();
			try {
				expect(
					full.readReducer(memoryTranscriptReducer, { recallTurns: MNEMOPI_RECALL_TURNS }).recallMessages,
				).toEqual(expected.recallMessages);
			} finally {
				managed.stop();
			}
			// The session manager read from the record, and the messages of turn 4 through its reader.
			expect(managed.throughReader).toEqual([true]);
			expect(new Set(managed.asked)).toEqual(new Set(reader.asked));

			const { tail } = recordTail(full, built.compactionId);
			expect(() =>
				resumedRead(full, built.compactionId, { recallTurns: MNEMOPI_RECALL_TURNS }, recordingReader(tail).read),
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
		"hindsight.retainEveryNTurns": RETAIN_EVERY_TURN.everyNTurns,
		"hindsight.retainOverlapTurns": RETAIN_EVERY_TURN.overlapTurns,
		"hindsight.recallContextTurns": 1,
		"mnemopi.recallContextTurns": 1,
	};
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

	it("keeps a scope's retain position through a record built on a previous record", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		const a1 = reply(s, "answer 1");
		// A retain sent turn 1: the scope's position is answer 1.
		persistRetainedThrough(s, "bank-a", a1, Date.now());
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

		const query = { scope: "bank-a", retain: RETAIN_EVERY_TURN };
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

	it("refuses a first append whose window calls a tool again whose only result lies before the cut", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		write(s, "/work/first.ts", "call-1");
		writeResult(s, "call-1", "/work/out-1.ts");
		reply(s, "answer 1");
		user(s, "question 2");
		reply(s, "answer 2");
		user(s, "question 3");
		reply(s, "answer 3");
		const compaction = s.appendCompaction("summary", undefined, user(s, "question 4"), 100);
		// The call id of turn 1 again, with no result after it: a whole-session read takes turn 1's result.
		write(s, "/work/again.ts", "call-1");

		const query = {
			scope: "bank-a",
			append: { everyNTurns: RETAIN_EVERY_TURN.everyNTurns, options: APPEND_OPTIONS },
		};
		const now = Date.now();
		const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
		expect(full.appendWindow?.flatMap(record => record.files)).toEqual(["out-1.ts"]);
		// The record's bound dropped that result: a read from the record gets the typed error, never a window without
		// it, and the session manager, which holds every entry, answers from all of them.
		expect(() => readFromRecord(s, compaction, memoryTranscriptReducer, query, now)).toThrow(
			SessionHistoryNotLoadedError,
		);
		expect(s.readReducer(memoryTranscriptReducer, query, now)).toEqual(full);
	});

	it("answers a first append where only the user turn before its window holds an unanswered call", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		reply(s, "answer 1");
		// The user turn before the window: its call has no result.
		const q2 = user(s, "question 2");
		write(s, "/work/interrupted.ts", "call-1");
		// The window's turn, whose call has its result; the cut lies before its answer, and no user turn follows it.
		user(s, "question 3");
		write(s, "/work/third.ts", "call-2");
		writeResult(s, "call-2", "/work/out-3.ts");
		const compaction = s.appendCompaction("summary", undefined, reply(s, "answer 3"), 100);

		const query = {
			scope: "bank-a",
			append: { everyNTurns: RETAIN_EVERY_TURN.everyNTurns, options: APPEND_OPTIONS },
		};
		const now = Date.now();
		const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
		expect(full.appendWindow?.flatMap(record => record.files)).toEqual(["out-3.ts"]);
		// The record dropped turn 1 and keeps the turn before the window from its first entry on, as far back as a first
		// append reads: that turn's call is not the window's, so a resume from the record answers as the full read does.
		const stored = JSON.parse(storedState(s, compaction));
		expect([stored.bound, stored.journal[0].id]).toEqual([0, q2]);
		expect(readFromRecord(s, compaction, memoryTranscriptReducer, query, now)).toEqual(full);
	});

	it("keeps in a record built on a previous record the tool results a record from every entry keeps", async () => {
		await initSettings({ ...EVERY_TURN_SETTINGS, "hindsight.retainMode": "append" });
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		write(s, "/work/first.ts", "call-1");
		writeResult(s, "call-1", "/work/out-1.ts");
		reply(s, "answer 1");
		user(s, "question 2");
		reply(s, "answer 2");
		user(s, "question 3");
		reply(s, "answer 3");
		// The first record's bound drops turn 1's result, which no reply of its window calls.
		const first = s.appendCompaction("summary 1", undefined, user(s, "question 4"), 100);
		reply(s, "answer 4");
		// The second record's window: its call was cut off and has no result. The second bound drops nothing.
		user(s, "question 5");
		write(s, "/work/interrupted.ts", "call-2");
		const kept = reply(s, "answer 5");
		const second = s.appendCompaction("summary 2", undefined, kept, 100);
		expect(JSON.parse(storedState(s, first)).toolResultsKept).toBeDefined();

		// A memory operation reads the window's results by the record's kept results (`readMemoryTranscript`).
		const query = {
			scope: "bank-a",
			append: { everyNTurns: RETAIN_EVERY_TURN.everyNTurns, options: APPEND_OPTIONS },
			resolveAppendResults: true,
		};
		const now = Date.now();
		const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
		// The window's call has no result in the whole session either: a resume from the record answers as the full read.
		expect(readFromRecord(s, second, memoryTranscriptReducer, query, now)).toEqual(full);
		const entries = s.getEntries();
		const whole = memoryTranscriptReducer.init();
		for (const entry of entries.slice(0, entries.findIndex(entry => entry.id === kept))) {
			memoryTranscriptReducer.step(whole, entry, { onPath: true });
		}
		expect(JSON.parse(storedState(s, second))).toEqual(
			JSON.parse(JSON.stringify(memoryTranscriptReducer.bound!(whole, now))),
		);
	});

	it("refuses a record built under reducer version 2, and the session manager reads every entry", async () => {
		await initSettings(EVERY_TURN_SETTINGS);
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		const a1 = reply(s, "answer 1");
		persistRetainedThrough(s, "bank-a", a1, Date.now());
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

		const query = { scope: "bank-a", retain: RETAIN_EVERY_TURN };
		const now = Date.now();
		const full = fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), now, query);
		expect(full.retained).toEqual({ entryId: a1, start: false });
		// This version refuses the version 2 record: a resume from it gets the typed error, never an answer from its
		// state, and the session manager, which holds every entry, answers from all of them.
		expect(readResumeRecord(s.getEntry(second) as CompactionEntry, s.getSessionId())).toBeUndefined();
		expect(() => resumedRead(s, second, query, entriesReader(s.getEntries()))).toThrow(SessionHistoryNotLoadedError);
		expect(s.readReducer(memoryTranscriptReducer, query, now)).toEqual(full);
	});
});
