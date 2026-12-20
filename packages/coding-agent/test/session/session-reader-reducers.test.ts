import { describe, expect, it } from "bun:test";
import { autoresearchControlReducer } from "@oh-my-pi/pi-coding-agent/autoresearch/state";
import {
	GOAL_MODE_CONTEXT_MESSAGE_TYPE,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { modeNotesReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	decodeReducerState,
	encodeReducerState,
	fullReadSessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { promptHoldWritesReducer } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import {
	sessionMessagePersistenceKey,
	turnPersistenceReducer,
} from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { readFromRecord } from "./reducer-readers";

const user = (content: string, timestamp: number) => ({ role: "user" as const, content, timestamp });

const reply = (text: string, timestamp: number, responseId: string) => ({
	role: "assistant" as const,
	content: [{ type: "text" as const, text }],
	api: "openai-responses" as const,
	provider: "openai",
	model: "replay-model",
	usage: {
		input: 10,
		output: 2,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 12,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop" as const,
	responseId,
	timestamp,
});

/** Sets every bit of `core.turn-persistence`'s filters in `compaction`'s record, as a long session fills them. */
function fillPersistenceFilters(compaction: CompactionEntry): void {
	const states = compaction.resume!.reducers.states;
	const state = decodeReducerState(compaction.resume!.reducers, turnPersistenceReducer.id);
	if (!turnPersistenceReducer.validate(state)) throw new Error("Expected a stored persistence state");
	const full = Buffer.alloc(Buffer.from(state.keys, "base64").length, 0xff).toString("base64");
	states[turnPersistenceReducer.id] = encodeReducerState({ ...state, keys: full, contents: full });
}

describe("readers migrated for partial SDK startup and its first turn", () => {
	it("distinguishes same-key different-content messages and fences possible pre-cut duplicates", () => {
		const session = SessionManager.inMemory();
		const older = user("an older request", 10);
		const recent = user("a kept request", 20);
		session.appendMessage(older);
		const kept = session.appendMessage(recent);
		const compaction = session.appendCompaction("summary", undefined, kept, 100);
		const path = session.getBranch();
		for (const message of [recent, user("different text at the same time", 20), user("new request", 30)]) {
			const query = { message };
			const reference = path.some(
				entry =>
					entry.type === "message" &&
					sessionMessagePersistenceKey(entry.message) === sessionMessagePersistenceKey(message) &&
					JSON.stringify(entry.message.role === "user" ? entry.message.content : undefined) ===
						JSON.stringify(message.content),
			);
			expect(
				fullReadSessionReducer(turnPersistenceReducer, session.getEntries(), path, Date.now(), query).present,
			).toBe(reference);
			expect(readFromRecord(session, compaction, turnPersistenceReducer, query).present).toBe(reference);
		}
		expect(() => readFromRecord(session, compaction, turnPersistenceReducer, { message: older })).toThrow(
			SessionHistoryNotLoadedError,
		);
		expect(session.readReducer(turnPersistenceReducer, { message: older }).present).toBe(true);
		expect(readFromRecord(session, compaction, turnPersistenceReducer, { cutEntryId: kept }).beforeCut).toBe(10);
	});

	// If this regresses, persisting a message after a resume loads older history for a message no older entry can
	// equal, or answers absent for an exact older duplicate.
	it("answers an exact persistence query from stored filters unless both its key and content may be older", () => {
		const older = user("an older request", 10);
		const unrelated = user("another older request", 9);
		const [withOlder, withUnrelated] = [older, unrelated].map(message => {
			const state = turnPersistenceReducer.init();
			const entry = { type: "message", id: "older", parentId: null, timestamp: "", message } as SessionEntry;
			turnPersistenceReducer.step(state, entry, { onPath: true });
			return turnPersistenceReducer.bound!(state, 0);
		});
		// An exact older duplicate set both filters: only complete history can answer it.
		expect(() => turnPersistenceReducer.read(withOlder!, 0, { message: older })).toThrow(
			SessionHistoryNotLoadedError,
		);
		// The same key with other content, as a prompt in the same millisecond and attribution has.
		const sameKey = user("other text in the same millisecond", 10);
		expect(turnPersistenceReducer.read(withOlder!, 0, { message: sameKey }).present).toBe(false);
		// Content bits without key bits cannot belong to one older message.
		const spliced = { ...withOlder!, contents: withUnrelated!.contents };
		expect(turnPersistenceReducer.read(spliced, 0, { message: unrelated }).present).toBe(false);
	});

	it("keeps every pre-cut duplicate fenced when packed persistence states compose through JSON", () => {
		const session = SessionManager.inMemory();
		const older = Array.from({ length: 256 }, (_, index) => user(`older ${index}`, index + 1));
		for (const message of older.slice(0, 128)) session.appendMessage(message);
		const firstKept = session.appendMessage(user("first kept", 1_000));
		const first = session.getEntry(session.appendCompaction("one", undefined, firstKept, 100)) as CompactionEntry;
		first.resume = JSON.parse(JSON.stringify(first.resume));
		for (const message of older.slice(128)) session.appendMessage(message);
		const secondKept = session.appendMessage(user("second kept", 2_000));
		const second = session.getEntry(session.appendCompaction("two", undefined, secondKept, 100)) as CompactionEntry;
		second.resume = JSON.parse(JSON.stringify(second.resume));
		for (const message of older) {
			expect(() => readFromRecord(session, second.id, turnPersistenceReducer, { message })).toThrow(
				SessionHistoryNotLoadedError,
			);
			expect(() =>
				readFromRecord(session, second.id, turnPersistenceReducer, {
					key: sessionMessagePersistenceKey(message)!,
					timestamp: message.timestamp,
				}),
			).toThrow(SessionHistoryNotLoadedError);
		}
		expect(readFromRecord(session, second.id, turnPersistenceReducer, { cutEntryId: secondKept }).beforeCut).toBe(
			1_000,
		);
		expect(session.readReducer(turnPersistenceReducer, { message: older[0]! }).present).toBe(true);
	});

	// If this regresses, after a compaction this process wrote, a reply stamped no later than a message between the
	// open's cut and the new cut (a fixed clock stamps them alike) loads the whole session to check that it is not
	// stored yet, whenever a long session's filters are full, though no message folded into them is stamped as late.
	it("answers a persistence query stamped after every filtered message from the loaded tail, filters full", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(user("an older request", 10));
		session.appendMessage(user("the newest older request", 20));
		const kept = session.appendMessage(user("a kept request", 30));
		const compaction = session.getEntry(session.appendCompaction("summary", undefined, kept, 100)) as CompactionEntry;
		fillPersistenceFilters(compaction);
		const now = 1_000;
		session.appendMessage(user("the turn's request", now));
		const answered = session.appendMessage(reply("the turn's reply", now, "turn"));
		session.appendCompaction("a summary this process wrote", undefined, answered, 100);
		session.appendMessage({ role: "developer", content: "continue", attribution: "agent", timestamp: now });
		const next = reply("the reply after the compaction", now, "next");
		// The turn's request lies before the new cut: the caller's index of the keys from that cut on cannot answer.
		expect(readFromRecord(session, compaction.id, turnPersistenceReducer, { cutEntryId: answered }).beforeCut).toBe(
			now,
		);
		const queries = [{ message: next }, { key: sessionMessagePersistenceKey(next)!, timestamp: now }];
		const path = session.getBranch();
		const answers = queries.map(query => {
			const full = fullReadSessionReducer(turnPersistenceReducer, session.getEntries(), path, Date.now(), query);
			try {
				return {
					full: full.present,
					resumed: readFromRecord(session, compaction.id, turnPersistenceReducer, query).present,
				};
			} catch (error) {
				if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
				return { full: full.present, resumed: "fenced" };
			}
		});
		expect(answers).toEqual([
			{ full: false, resumed: false },
			{ full: false, resumed: false },
		]);
		// Stamped at the newest filtered stamp, or without a stamp, a query may match a filtered message: it fences.
		const atNewest = { ...next, timestamp: 20 };
		for (const query of [
			{ message: atNewest },
			{ key: sessionMessagePersistenceKey(atNewest)!, timestamp: 20 },
			{ key: sessionMessagePersistenceKey(next)!, timestamp: Number.NaN },
		]) {
			expect(() => readFromRecord(session, compaction.id, turnPersistenceReducer, query)).toThrow(
				SessionHistoryNotLoadedError,
			);
		}
	});

	it("refuses a record with malformed packed persistence state and answers from complete history", () => {
		const session = SessionManager.inMemory();
		const older = user("older", 10);
		session.appendMessage(older);
		const kept = session.appendMessage(user("kept", 20));
		const compaction = session.getEntry(session.appendCompaction("summary", undefined, kept, 100)) as CompactionEntry;
		const record = structuredClone(compaction.resume!);
		const state = turnPersistenceReducer.init();
		for (const fields of [
			{ keys: "" },
			{ contents: state.contents.slice(1) },
			{ keys: "?".repeat(state.keys.length) },
			{ keys: Array(8192).fill(0), contents: Array(8192).fill(0) },
		]) {
			compaction.resume = {
				...record,
				reducers: {
					...record.reducers,
					states: {
						...record.reducers.states,
						[turnPersistenceReducer.id]: Buffer.from(
							Bun.zstdCompressSync(Buffer.from(JSON.stringify({ ...state, ...fields, bounded: true }))),
						).toString("base64"),
					},
				},
			};
			expect(readResumeRecord(compaction, session.getSessionId())).toBeUndefined();
			expect(session.readReducer(turnPersistenceReducer, { message: older }).present).toBe(true);
		}
	});

	it("keeps mode notes across compaction and clears them only at the same conversation reset as a full scan", () => {
		const session = SessionManager.inMemory();
		session.appendCustomMessageEntry(PLAN_MODE_CONTEXT_MESSAGE_TYPE, "plan", false);
		session.appendCustomMessageEntry(GOAL_MODE_CONTEXT_MESSAGE_TYPE, "goal", false);
		const kept = session.appendMessage(user("kept", 20));
		const first = session.appendCompaction("one", undefined, kept, 100);
		for (const kind of [PLAN_MODE_CONTEXT_MESSAGE_TYPE, GOAL_MODE_CONTEXT_MESSAGE_TYPE]) {
			expect(readFromRecord(session, first, modeNotesReducer, kind)).toBe(true);
		}
		session.appendResetBoundary();
		session.appendCustomMessageEntry(GOAL_MODE_CONTEXT_MESSAGE_TYPE, "new goal", false);
		const second = session.appendCompaction("two", undefined, session.appendMessage(user("next", 30)), 100);
		const path = session.getBranch();
		const from = path.findLastIndex(entry => entry.type === "reset_boundary") + 1;
		for (const kind of [PLAN_MODE_CONTEXT_MESSAGE_TYPE, GOAL_MODE_CONTEXT_MESSAGE_TYPE]) {
			const reference = path.slice(from).some(entry => entry.type === "custom_message" && entry.customType === kind);
			expect(readFromRecord(session, second, modeNotesReducer, kind)).toBe(reference);
		}
	});

	it("composes the built-in extension's effective mode and goal rather than replaying its startup hook", () => {
		const session = SessionManager.inMemory();
		session.appendCustomEntry("autoresearch-control", { mode: "on", goal: "the first goal" });
		const first = session.appendCompaction("one", undefined, session.appendMessage(user("kept", 20)), 100);
		expect(readFromRecord(session, first, autoresearchControlReducer, undefined)).toEqual({
			autoresearchMode: true,
			goal: "the first goal",
			lastMode: "on",
		});
		session.appendCustomEntry("autoresearch-control", { mode: "off" });
		const second = session.appendCompaction("two", undefined, session.appendMessage(user("next", 30)), 100);
		expect(readFromRecord(session, second, autoresearchControlReducer, undefined)).toEqual({
			autoresearchMode: false,
			goal: "the first goal",
			lastMode: "off",
		});
		session.appendCustomEntry("autoresearch-control", { mode: "clear" });
		expect(readFromRecord(session, second, autoresearchControlReducer, undefined)).toEqual({
			autoresearchMode: false,
			goal: null,
			lastMode: "clear",
		});
	});

	it("suppresses only hold writes already recorded on this branch, including prototype-named holds", () => {
		const session = SessionManager.inMemory();
		session.appendCustomEntry("system-prompt-hold", { digest: "p", since: 10 });
		session.appendCustomEntry("system-prompt-held-settings", {
			digest: "p",
			hold: "__proto__",
			settings: [{ id: "a" }],
		});
		const tip = session.getLeafId()!;
		session.appendCustomEntry("system-prompt-held-settings", {
			digest: "p",
			hold: "__proto__",
			settings: [{ id: "side" }],
		});
		session.branch(tip);
		const cut = session.appendMessage(user("kept", 20));
		const first = session.appendCompaction("one", undefined, cut, 100);
		const query = { digest: "p", since: 10, toldInFull: false, hold: "__proto__" };
		expect(readFromRecord(session, first, promptHoldWritesReducer, query)).toEqual({ dated: true, named: ["a"] });
		session.appendCustomEntry("system-prompt-hold-end", { digest: "p" });
		expect(readFromRecord(session, first, promptHoldWritesReducer, query)).toEqual({ dated: false, named: [] });
	});
});
