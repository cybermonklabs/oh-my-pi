/**
 * The bounds of the session reducers' stored states. A read past what a record's state retains throws
 * `SessionHistoryNotLoadedError` from the reducer read, and the same read folded from `init()` over every entry gives
 * the full reader's answer: for the model context (a model that cannot replay the newest compaction, a compaction that
 * names an entry before the bound), the usage window (one that starts before the retained side calls), and the bounded
 * fixture reducers of a relay extension (a card, a record or a redelivered attempt after their window) and of its
 * branch-time reader. Then the record's size at every compaction of the 10-day relay fixture at 2, 6 and 12 cards an
 * hour, and with Hindsight's position 25, 50 and 125 turns behind (`-t 'record sizes'`; with
 * `REDUCER_SIZES_REPORT` naming a file, the rows are written there as JSON).
 */
import { afterAll, describe, expect, it, setSystemTime } from "bun:test";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { persistRetainedThrough } from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { RESUME_RECORD_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { buildSessionContext, modelContextReducer } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	decodeReducerState,
	foldSessionReducers,
	fullReadSessionReducer,
	registerSessionReducer,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { activeModelUsage, readFromRecord, resumedReaderDifferences } from "./reducer-readers";
import { BOUNDED, longSession } from "./resume-record-relay-fixture";
import { HOUR, relayKinds, relayReads, relayReducer, relayRules } from "./resume-record-relay-kinds";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { branchTimeReducer, branchTimesFullRead, branchTimesInWindow } from "./session-reducers-extension";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
/** An OpenAI remote compaction: only an OpenAI Responses model replays it (`canReplayRemoteCompaction`). */
const REMOTE = {
	openaiRemoteCompaction: {
		provider: "openai",
		replacementHistory: [],
		compactionItem: { type: "compaction_summary" },
	},
};
const OPENAI = { provider: "openai", api: "openai-responses" } as Model;
const ANTHROPIC = { provider: "anthropic", api: "anthropic-messages" } as Model;
afterAll(() => setSystemTime());

const user = (text: string, timestamp = NOW) => ({ role: "user" as const, content: text, timestamp });
function assistant(text: string, provider = "anthropic"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider,
		model: `${provider}-model`,
		stopReason: "stop",
		timestamp: NOW,
		usage: {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
		},
	};
}
function sideCall(session: SessionManager, input: number) {
	session.appendModelUsage(
		{
			purpose: "side",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "m",
			usage: { ...assistant("").usage, input },
			stopReason: "stop",
		},
		{ sessionId: session.getSessionId(), parentId: session.getLeafId() },
	);
}

/** The read `read` from the record throws the typed error; the same read over every entry gives `full`. */
function expectFencedThenFull<State, Answer, Query>(
	session: SessionManager,
	compactionId: string,
	reducer: SessionReducer<State, Answer, Query>,
	query: Query,
	full: Answer,
	now = Date.now(),
) {
	expect(() => readFromRecord(session, compactionId, reducer, query, now)).toThrow(SessionHistoryNotLoadedError);
	expect(fullReadSessionReducer(reducer, session.getEntries(), session.getBranch(), now, query)).toEqual(full);
}

/** `compactionId`'s record with every later compaction's left out: what a resume from it reads. */
function onlyThisRecord(session: SessionManager, compactionId: string) {
	for (const entry of session.getEntries()) {
		if (entry.type === "compaction" && entry.id !== compactionId) delete (entry as Partial<CompactionEntry>).resume;
	}
}

describe("the model context's bound", () => {
	it("throws the typed error for a model that cannot replay the newest compaction, and a full fold gives the full context", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("first task"));
		s.appendMessage(assistant("first answer"));
		s.appendCompaction("local summary", undefined, s.appendMessage(user("second task")), 10);
		s.appendMessage(assistant("second answer"));
		const remote = s.appendCompaction("remote summary", undefined, s.appendMessage(user("third task")), 10, {
			preserveData: REMOTE,
		});
		s.appendMessage(user("after the remote summary"));
		onlyThisRecord(s, remote);
		const path = s.getBranch();
		const full = buildSessionContext([...path], path.at(-1)!.id, undefined, { model: ANTHROPIC });
		// An Anthropic model reads the older compaction, whose kept entry lies before the remote record's cut.
		expect(full.messages.some(message => message.role === "user" && message.content === "second task")).toBe(true);
		expectFencedThenFull(s, remote, modelContextReducer, { model: ANTHROPIC }, full);
		// The model that can replay it reads from the record.
		expect(readFromRecord(s, remote, modelContextReducer, { model: OPENAI })).toEqual(
			buildSessionContext([...path], path.at(-1)!.id, undefined, { model: OPENAI }),
		);
	});

	it("throws the typed error for a later compaction that keeps an entry from before the cut, and a full fold gives the full context", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const early = s.appendMessage(user("an early request"));
		s.appendMessage(assistant("an early answer"));
		s.appendMessage(user("a middle request"));
		const first = s.appendCompaction("one", undefined, s.appendMessage(user("kept one")), 10);
		s.appendMessage(assistant("after the first"));
		// A compaction written from another view of the session: it keeps from an entry before the first's cut.
		const second = s.appendCompaction("two", undefined, early, 10);
		s.appendMessage(user("next"));
		onlyThisRecord(s, first);
		const path = s.getBranch();
		expect(path.some(entry => entry.id === second)).toBe(true);
		expectFencedThenFull(s, first, modelContextReducer, undefined, buildSessionContext([...path], path.at(-1)!.id));
	});

	it("reads the values a resume restores with no message and no entry from before the cut", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendModelChange("openai/gpt-5.4", "smol");
		s.appendThinkingLevelChange("high");
		s.appendServiceTierChange({ openai: "flex" });
		s.appendTtsrInjection(["early-rule"]);
		s.appendModeChange("plan");
		const early = s.appendMessage(user("an early request"));
		s.appendMessage(assistant("an early answer"));
		s.appendMessage(user("a middle request"));
		const first = s.appendCompaction("one", undefined, s.appendMessage(user("kept one")), 10);
		s.appendMessage(assistant("after the first"));
		// A later compaction keeps an entry from before the first's cut, which the first record's context needs.
		s.appendCompaction("two", undefined, early, 10);
		s.appendMessage(user("next"));
		onlyThisRecord(s, first);
		const path = s.getBranch();
		expect(() => readFromRecord(s, first, modelContextReducer, undefined)).toThrow(SessionHistoryNotLoadedError);
		const full = buildSessionContext([...path], path.at(-1)!.id);
		const { messages, ...values } = readFromRecord(s, first, modelContextReducer, { withoutMessages: true });
		expect(messages).toEqual([]);
		expect(values).toEqual({
			thinkingLevel: full.thinkingLevel,
			configuredThinkingLevel: full.configuredThinkingLevel,
			serviceTier: full.serviceTier,
			models: full.models,
			injectedTtsrRules: full.injectedTtsrRules,
			mode: full.mode,
			modeData: full.modeData,
		});
		expect(values.models).toEqual({ default: "anthropic/claude-sonnet-4-5", smol: "openai/gpt-5.4" });
	});

	// The default model a session without an explicit one gets from its newest assistant reply, and the explicit one
	// no later reply overrides, read from the record as from every entry.
	it.each([
		{
			name: "the newest reply before the cut",
			explicit: false,
			replyAfterCut: false,
			default: "anthropic/anthropic-model",
		},
		{ name: "a reply after the cut", explicit: false, replyAfterCut: true, default: "openai/openai-model" },
		{
			name: "an explicit default before the cut",
			explicit: true,
			replyAfterCut: true,
			default: "anthropic/claude-sonnet-4-5",
		},
	])("reads the default model from $name", ({ explicit, replyAfterCut, default: expected }) => {
		const s = SessionManager.inMemory();
		if (explicit) s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("first"));
		s.appendMessage(assistant("an older reply", "openai"));
		s.appendMessage(user("second"));
		s.appendMessage(assistant("the newest reply before the cut", "anthropic"));
		const first = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 10);
		if (replyAfterCut) s.appendMessage(assistant("a reply after the cut", "openai"));
		s.appendMessage(user("next"));
		onlyThisRecord(s, first);
		const path = s.getBranch();
		const full = buildSessionContext([...path], path.at(-1)!.id);
		expect(full.models.default).toBe(expected);
		expect(readFromRecord(s, first, modelContextReducer, { withoutMessages: true }).models).toEqual(full.models);
	});
});

describe("the usage window's bound", () => {
	it("throws the typed error for a window that starts before the retained side calls, and a full fold gives the full window", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const early = s.appendMessage(user("an early request"));
		sideCall(s, 100);
		s.appendMessage(assistant("an early answer"));
		sideCall(s, 200);
		const kept = s.appendMessage(user("kept"));
		const first = s.appendCompaction("one", undefined, kept, 10);
		sideCall(s, 300);
		// The window of this compaction starts at `early`, before the side calls the first record retains.
		s.appendCompaction("two", undefined, early, 10);
		sideCall(s, 400);
		onlyThisRecord(s, first);
		const path = s.getBranch();
		const index = s.getEntries();
		const totals = fullReadSessionReducer(usageReducer, index, path, Date.now(), undefined).totals;
		expect(activeModelUsage(path).map(usage => usage.input)).toEqual([100, 200, 300, 400]);
		expectFencedThenFull(s, first, usageReducer, undefined, { totals, activeModelUsage: activeModelUsage(path) });
	});

	it("reads a window that starts inside the retained side calls from the record", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("an early request"));
		sideCall(s, 100);
		const kept = s.appendMessage(user("kept"));
		sideCall(s, 200);
		const first = s.appendCompaction("one", undefined, kept, 10);
		sideCall(s, 300);
		const { differences, fenced } = resumedReaderDifferences(s, first);
		expect(differences).toEqual([]);
		expect(fenced).toEqual([]);
		expect(readFromRecord(s, first, usageReducer, undefined).activeModelUsage).toEqual(
			activeModelUsage(s.getBranch()),
		);
	});
});

describe("the bounded fixture reducers of a relay extension", () => {
	const KINDS = relayKinds("bounds-relay-");
	for (const [name, spec] of relayRules(KINDS)) registerCarryRule(name, spec);
	const RELAY = relayReducer(KINDS);
	registerSessionReducer(RELAY);
	const START = Date.parse("2026-12-01T00:00:00.000Z");

	/** A session with a card and its records at hour 0, compacted at hour 100: the record's bound drops them. */
	function aged() {
		setSystemTime(new Date(START));
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendCustomMessageEntry(KINDS.message, "relay:\n  card", true, { event_id: "old" });
		s.appendCustomEntry(KINDS.cardDelivered, { event_id: "old", at: START });
		s.appendCustomEntry(KINDS.replayDelivered, { event_id: "old", at: START });
		s.appendCustomEntry(KINDS.handled, { message_id: "msg-old", attempt: 1 });
		setSystemTime(new Date(START + 100 * HOUR));
		const id = s.appendCompaction("summary", undefined, s.appendMessage(user("kept", START + 100 * HOUR)), 10);
		return { s, id };
	}

	it("throws the typed error for a card of an event arriving after the window, and a full fold gives the full read", () => {
		const { s, id } = aged();
		s.appendCustomMessageEntry(KINDS.message, "relay:\n  the card again", true, { event_id: "old" });
		const now = START + 101 * HOUR;
		const full = relayReads(KINDS, s.getEntries(), s.getBranch(), now, s.getSessionId(), ["old"]);
		const query = { events: ["old"] };
		expect(() => readFromRecord(s, id, RELAY, query, now)).toThrow(SessionHistoryNotLoadedError);
		const folded = fullReadSessionReducer(RELAY, s.getEntries(), s.getBranch(), now, query);
		expect(folded.cardTimes).toEqual(full.cardTimes);
		expect(folded.ledger).toEqual(full.ledger);
	});

	it("throws the typed error for a replay record of an event arriving after the window, and a full fold gives the full ledger", () => {
		const { s, id } = aged();
		s.appendCustomEntry(KINDS.replayDelivered, { event_id: "old", at: START + 100 * HOUR });
		const now = START + 101 * HOUR;
		const full = relayReads(KINDS, s.getEntries(), s.getBranch(), now, s.getSessionId(), []);
		expect(full.ledger).toEqual([]);
		expect(() => readFromRecord(s, id, RELAY, { events: [] }, now)).toThrow(SessionHistoryNotLoadedError);
		expect(fullReadSessionReducer(RELAY, s.getEntries(), s.getBranch(), now, { events: [] }).ledger).toEqual(
			full.ledger,
		);
	});

	it("throws the typed error for a redelivered attempt handled before the window, and a full fold says it was handled", () => {
		const { s, id } = aged();
		const now = START + 101 * HOUR;
		const query = { events: [], attempts: ["msg-old#1", "msg-new#1"] };
		const full = relayReads(KINDS, s.getEntries(), s.getBranch(), now, s.getSessionId(), [], query);
		expect(full.attemptsHandled).toEqual([true, false]);
		expect(full.handledAttempts).toEqual([]);
		expect(() => readFromRecord(s, id, RELAY, query, now)).toThrow(SessionHistoryNotLoadedError);
		expect(fullReadSessionReducer(RELAY, s.getEntries(), s.getBranch(), now, query).attemptsHandled).toEqual(
			full.attemptsHandled,
		);
		// Inside the window the record answers.
		expect(readFromRecord(s, id, RELAY, { events: [] }, now).handledAttempts).toEqual(full.handledAttempts);
	});

	it("reads what the window holds from the record, as a full read does", () => {
		const { s, id } = aged();
		setSystemTime(new Date(START + 100 * HOUR + 1000));
		s.appendCustomMessageEntry(KINDS.message, "relay:\n  a new card", true, { event_id: "new" });
		s.appendCustomEntry(KINDS.cardDelivered, { event_id: "new", at: START + 100 * HOUR });
		s.appendCustomEntry(KINDS.replayDelivered, { event_id: "new", at: START + 100 * HOUR });
		const now = START + 101 * HOUR;
		const full = relayReads(KINDS, s.getEntries(), s.getBranch(), now, s.getSessionId(), ["new"]);
		const resumed = readFromRecord(s, id, RELAY, { events: ["new"] }, now);
		expect(resumed.cardTimes).toEqual(full.cardTimes);
		expect(resumed.ledger).toEqual(full.ledger);
	});
});

describe("the branch-time fixture's bound", () => {
	registerSessionReducer(branchTimeReducer, { owner: `${import.meta.dir}/session-reducers-extension.ts` });

	it("throws the typed error for a card of an event whose time the bound dropped, and a full fold gives the windowed read", () => {
		const START = Date.parse("2026-12-01T00:00:00.000Z");
		setSystemTime(new Date(START));
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendCustomMessageEntry("relay-message", "card", true, { event_id: "old" });
		setSystemTime(new Date(START + 100 * HOUR));
		const id = s.appendCompaction("summary", undefined, s.appendMessage(user("kept", START + 100 * HOUR)), 10);
		const now = START + 101 * HOUR;
		// A card of an event in the window reads from the record.
		s.appendCustomMessageEntry("relay-message", "a new card", true, { event_id: "new" });
		expect(readFromRecord(s, id, branchTimeReducer, undefined, now)).toEqual(
			branchTimesInWindow(branchTimesFullRead(s.getBranch()), now),
		);
		// The old event's card arrives again after the window the reader takes: its first time is gone from the record.
		s.appendCustomMessageEntry("relay-message", "the card again", true, { event_id: "old" });
		const full = branchTimesInWindow(branchTimesFullRead(s.getBranch()), now);
		expect([...full.keys()]).toEqual(["new"]);
		expectFencedThenFull(s, id, branchTimeReducer, undefined, full, now);
	});
});

interface SizeRow {
	rate: number;
	hour: number;
	/** The record as its compaction holds it, in bytes of JSON text; null where it was left out. */
	storedBytes: number | null;
	/** Each reducer's stored state, base64 of its compressed JSON, in bytes. */
	states: Record<string, number>;
	carriedBytes: number;
	idsBytes: number;
	fenced: string[];
}

describe("record sizes", () => {
	it("on the 10-day relay fixture at 2, 6 and 12 cards an hour, and with Hindsight 25, 50 and 125 turns behind", async () => {
		const rows: SizeRow[] = [];
		const lags: unknown[] = [];
		for (const rate of [2, 6, 12]) {
			const rateRows: SizeRow[] = [];
			// longSession compares every reducer's reads from each record with its reader (`compareRecordReads`).
			const { session, sizes } = longSession(BOUNDED, rate, 240, (s, id, hour) => {
				const record = (s.getEntry(id) as CompactionEntry).resume;
				const states = Object.fromEntries(
					Object.entries(record?.reducers.states ?? {}).map(([key, value]) => [key, Buffer.byteLength(value)]),
				);
				rateRows.push({
					rate,
					hour,
					storedBytes: record ? Buffer.byteLength(JSON.stringify(record)) : null,
					states,
					carriedBytes: Buffer.byteLength(JSON.stringify(record?.carried ?? [])),
					idsBytes: Buffer.byteLength(JSON.stringify(record?.ids ?? null)),
					fenced: [],
				});
			});
			expect(sizes).toHaveLength(60);
			expect(sizes.flatMap(size => size.differences)).toEqual([]);
			for (const size of sizes) expect(size.reads).toBeGreaterThan(0);
			for (const row of rateRows) {
				row.fenced = sizes.find(size => size.hour === row.hour)?.fences ?? [];
				console.log(JSON.stringify(row));
			}
			rows.push(...rateRows);
			// Hindsight `lag` user turns behind: a retain marker naming that turn, written right after it, as a Hindsight
			// that stopped there leaves it. Every record from then on carries the messages since that position forward, so
			// the state is folded from `init()` over the entries before the last record's cut (which a record built on the
			// previous one equals, by the comparisons), and measured alone and in that record.
			const last = session.getEntries().findLast(entry => entry.type === "compaction") as CompactionEntry;
			const record = last.resume!;
			const entries = session.getEntries();
			const cut = entries.findIndex(entry => entry.id === record.cutEntryId);
			const pathIds = new Set(session.getBranch().map(entry => entry.id));
			const turns = entries
				.slice(0, cut)
				.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.id] : []));
			for (const lag of [25, 50, 125]) {
				const target = turns.at(-lag)!;
				persistRetainedThrough(session, `bank-lag-${lag}`, target);
				const marker = session.getEntries().at(-1)!;
				const at = entries.findIndex(entry => entry.id === target);
				const lagged = [...entries.slice(0, at + 1), marker, ...entries.slice(at + 1, cut)];
				const states = foldSessionReducers(lagged, new Set([...pathIds, marker.id]), record.builtAt);
				const transcript = states.states["core.memory-transcript"]!;
				const recordBytes = Buffer.byteLength(JSON.stringify({ ...record, reducers: states }));
				const row = {
					rate,
					lag,
					memoryTranscriptBytes: Buffer.byteLength(transcript),
					memoryTranscriptRawBytes: Buffer.byteLength(
						JSON.stringify(decodeReducerState(states, "core.memory-transcript")),
					),
					recordBytes,
					underCap: recordBytes <= RESUME_RECORD_MAX_BYTES,
				};
				lags.push(row);
				console.log(JSON.stringify(row));
			}
			Bun.gc(true);
		}
		if (process.env.REDUCER_SIZES_REPORT) {
			await Bun.write(
				process.env.REDUCER_SIZES_REPORT,
				`${JSON.stringify({ cap: RESUME_RECORD_MAX_BYTES, rows, lags }, null, 1)}\n`,
			);
		}
		for (const row of rows) expect(row.storedBytes).not.toBeNull();
	}, 1_800_000);
});
