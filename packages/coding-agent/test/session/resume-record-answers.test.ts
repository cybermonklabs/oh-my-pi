/**
 * A message relay extension's answers-sent reader, replayed: on each model request it takes, of the branch's
 * answers-sent records (`{ after, blocks }`), those whose `after` names a message of the request by its role and time,
 * in branch order, and compares the newest with what it reads now. The request is the model context, which starts at
 * the compaction's cut, so the reader takes nothing from before the cut but a record whose anchor lies after it; such a
 * record can lie before its anchor (the request ends at a message not written yet). The extension's reducer
 * (`relayReducer`) keeps the newest four answers sent from before a record's cut, and a resume reads what a full read
 * reads; a request that names a message a dropped record names throws the typed error, and a full fold answers it.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { buildSessionContext, modelContextReducer } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	fullReadSessionReducer,
	registerSessionReducer,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { readFromRecord } from "./reducer-readers";
import { ANSWERS_KEPT, relayKinds, relayReducer, relayRules } from "./resume-record-relay-kinds";

const KINDS = relayKinds("answers-relay-");
for (const [name, spec] of relayRules(KINDS)) registerCarryRule(name, spec);
const REDUCER = relayReducer(KINDS);
registerSessionReducer(REDUCER);
const NOW = Date.parse("2026-12-05T12:00:00.000Z");
/**
 * The clock while each session is written and when it is read: after every message time the cases write, as in a
 * session, so the compaction's summary message is newer than the messages before it. A read whose clock is behind a
 * record's build starts from no record.
 */
const AT = NOW + 1_000;
beforeEach(() => setSystemTime(new Date(AT)));
afterEach(() => setSystemTime());

const key = (role: string, timestamp: number) => `${role}\n${timestamp}`;
const user = (text: string, timestamp: number) => ({ role: "user" as const, content: text, timestamp });

/** The request's messages, as the reader keys them. */
function anchorsOf(messages: readonly { role: string; timestamp: number }[]): string[] {
	return messages.map(message => key(message.role, message.timestamp));
}

/** What the reader takes over `path`: the answers-sent records whose anchor is a message of the request, newest last. */
function answersRead(path: readonly SessionEntry[]) {
	const linked = path.map((entry, index) => ({ ...entry, parentId: index ? path[index - 1]!.id : null }));
	const anchors = new Set(anchorsOf(buildSessionContext(linked, linked.at(-1)!.id).messages));
	const rebuilt = path.flatMap(entry => {
		if (entry.type !== "custom" || entry.customType !== KINDS.answers) return [];
		const data = entry.data as { after?: unknown; blocks?: unknown };
		return typeof data.after === "string" && Array.isArray(data.blocks) && anchors.has(data.after)
			? [{ after: data.after, blocks: data.blocks }]
			: [];
	});
	return { rebuilt, newest: rebuilt.at(-1) };
}

/**
 * The reader over a resume from `compactionId`'s record: the request from the model context reducer, the records
 * from the relay's reducer, each read from the record plus the entries from its cut on, which throws where no reducer
 * can start from the record (`full`: folded from every entry).
 */
function resumedAnswers(session: SessionManager, compactionId: string, full = false) {
	const read = <State, Answer, Query>(reducer: SessionReducer<State, Answer, Query>, query: Query): Answer =>
		full
			? fullReadSessionReducer(reducer, session.getEntries(), session.getBranch(), AT, query)
			: readFromRecord(session, compactionId, reducer, query, AT);
	const anchors = anchorsOf(read(modelContextReducer, undefined).messages);
	const rebuilt = read(REDUCER, { events: [], anchors }).answers;
	return { rebuilt, newest: rebuilt.at(-1) };
}

describe("the answers-sent reader over a resume", () => {
	it("takes a record that lies before the cut and whose anchor is the first kept message", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		for (let turn = 0; turn < 6; turn++) {
			s.appendMessage(user(`turn ${turn}`, NOW + turn));
			s.appendCustomEntry(KINDS.answers, { after: key("user", NOW + turn), blocks: [`old ${turn}`] });
		}
		// The request ended at a message not written yet: the record comes first, then its anchor, the cut.
		s.appendCustomEntry(KINDS.answers, { after: key("user", NOW + 100), blocks: ["for the kept turn"] });
		const kept = s.appendMessage(user("the kept turn", NOW + 100));
		const id = s.appendCompaction("summary", undefined, kept, 10);
		s.appendCustomEntry(KINDS.answers, { after: key("user", NOW + 100), blocks: ["after the cut"] });
		const full = answersRead(s.getBranch());
		expect(full.rebuilt.map(item => item.blocks[0])).toEqual(["for the kept turn", "after the cut"]);
		expect(resumedAnswers(s, id)).toEqual(full);
	});

	it("takes nothing from before the cut where the newest record there names a message before the cut", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		for (let turn = 0; turn < 6; turn++) {
			s.appendMessage(user(`turn ${turn}`, NOW + turn));
			s.appendCustomEntry(KINDS.answers, { after: key("user", NOW + turn), blocks: [`old ${turn}`] });
		}
		const kept = s.appendMessage(user("the kept turn", NOW + 100));
		const id = s.appendCompaction("summary", undefined, kept, 10);
		const before = answersRead(s.getBranch());
		expect(before).toEqual({ rebuilt: [], newest: undefined });
		expect(resumedAnswers(s, id)).toEqual(before);
		// A record after the cut, for the kept turn: the reader takes it on both reads.
		s.appendCustomEntry(KINDS.answers, { after: key("user", NOW + 100), blocks: ["after the cut"] });
		const full = answersRead(s.getBranch());
		expect(full.newest?.blocks).toEqual(["after the cut"]);
		expect(resumedAnswers(s, id)).toEqual(full);
	});

	it(`throws the typed error where the request names a message a record past the newest ${ANSWERS_KEPT} names, and a full fold gives the full read`, () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		// Five records before the cut, all for the kept turn: the bound keeps the newest four.
		for (let n = 0; n <= ANSWERS_KEPT; n++) {
			s.appendCustomEntry(KINDS.answers, { after: key("user", NOW + 100), blocks: [`for the kept turn ${n}`] });
		}
		const kept = s.appendMessage(user("the kept turn", NOW + 100));
		const id = s.appendCompaction("summary", undefined, kept, 10);
		const full = answersRead(s.getBranch());
		expect(full.rebuilt.length).toBe(ANSWERS_KEPT + 1);
		expect(() => resumedAnswers(s, id)).toThrow(SessionHistoryNotLoadedError);
		expect(resumedAnswers(s, id, true)).toEqual(full);
	});
});
