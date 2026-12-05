/**
 * A message relay extension's answers-sent reader, replayed: on each model request it takes, of the branch's
 * answers-sent records (`{ after, blocks }`), those whose `after` names a message of the request by its role and time,
 * in branch order, and compares the newest with what it reads now. The request is the model context, which starts at
 * the compaction's cut, so the reader takes nothing from before the cut but a record whose anchor lies after it; such a
 * record can lie before its anchor (the request ends at a message not written yet). Under the extension's declared
 * rule (`all-on-path`, the newest four), the record carries it, and a resume reads what a full read reads.
 */
import { describe, expect, it } from "bun:test";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { relayKinds, relayRules } from "./resume-record-relay-kinds";

const KINDS = relayKinds("answers-relay-");
for (const [name, spec] of relayRules(KINDS)) registerCarryRule(name, spec);
const NOW = Date.parse("2026-12-05T12:00:00.000Z");

const key = (role: string, timestamp: number) => `${role}\n${timestamp}`;
const user = (text: string, timestamp: number) => ({ role: "user" as const, content: text, timestamp });

/** What the reader takes over `path`: the answers-sent records whose anchor is a message of the request, newest last. */
function answersRead(path: readonly SessionEntry[]) {
	const linked = path.map((entry, index) => ({ ...entry, parentId: index ? path[index - 1]!.id : null }));
	const request = buildSessionContext(linked, linked.at(-1)!.id).messages;
	const anchors = new Set(request.map(message => key(message.role, message.timestamp)));
	const rebuilt = path.flatMap(entry => {
		if (entry.type !== "custom" || entry.customType !== KINDS.answers) return [];
		const data = entry.data as { after?: unknown; blocks?: unknown };
		return typeof data.after === "string" && Array.isArray(data.blocks) && anchors.has(data.after)
			? [{ after: data.after, blocks: data.blocks }]
			: [];
	});
	return { rebuilt, newest: rebuilt.at(-1) };
}

/** The path a resume from `compactionId` builds: the record's copies on the path, then the path from the cut on. */
function resumedPath(session: SessionManager, compactionId: string): SessionEntry[] {
	const path = session.getBranch();
	const index = path.findIndex(entry => entry.id === compactionId);
	const compaction = path[index] as CompactionEntry;
	const record = readResumeRecord(compaction, session.getSessionId());
	if (!record) throw new Error("the compaction has no readable record");
	const cut = compactionKeptStart(path, compaction, index);
	return [...record.carried.filter(item => item.onPath).map(item => item.entry), ...path.slice(cut)];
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
		expect(answersRead(resumedPath(s, id))).toEqual(full);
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
		expect(answersRead(resumedPath(s, id))).toEqual(before);
		// A record after the cut, for the kept turn: the reader takes it on both reads.
		s.appendCustomEntry(KINDS.answers, { after: key("user", NOW + 100), blocks: ["after the cut"] });
		const full = answersRead(s.getBranch());
		expect(full.newest?.blocks).toEqual(["after the cut"]);
		expect(answersRead(resumedPath(s, id))).toEqual(full);
	});
});
