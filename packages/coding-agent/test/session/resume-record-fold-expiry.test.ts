/**
 * A resume reads an extension's folded sequences and its entries with an end as a full read does: a native
 * compaction's replay-through entry is folded once when the kind's newest entry lies on another branch, a fresh entry
 * makes values readable again after the fold's own age rule hid them, and an end that passes between the compaction
 * and the resume is applied at the resume's time, not at the compaction's.
 */
import { afterEach, expect, it, setSystemTime } from "bun:test";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { registerSessionReducer, type SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { isRecord } from "@oh-my-pi/pi-utils";
import { sequenceReducer } from "./fixture-reducers";
import { readFromRecord } from "./reducer-readers";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const HOUR = 3_600_000;
const NATIVE = { anthropicCompaction: { provider: "anthropic", content: "summary", exactTail: true } };
const data = (e: SessionEntry): { n?: number; seq?: number[] } => (e.type === "custom" ? (e.data as never) : {});
const sequence = (entries: readonly SessionEntry[], kind: string) =>
	entries.flatMap(e => (e.type === "custom" && e.customType === kind ? (data(e).seq ?? [data(e).n!]) : []));
const seqOf = (value: unknown): number[] =>
	isRecord(value)
		? Array.isArray(value.seq)
			? (value.seq as number[])
			: typeof value.n === "number"
				? [value.n]
				: []
		: [];
/** A sequence an extension folds over its entries of every branch: once a carry rule's `fold`, now its reducer. */
const ORDER = "fold-expiry.fold-named";
const ORDER_REDUCER = sequenceReducer(ORDER, ORDER, "file", seqOf);
registerCarryRule(ORDER, "none");
registerSessionReducer(ORDER_REDUCER);
/** The same sequence, read only while its newest entry is under 72 hours old. */
const AGE = "fold-expiry.fold-aged";
const AGE_REDUCER: SessionReducer<{ seq: number[]; newest: number | null }, number[]> = {
	id: AGE,
	version: 1,
	scope: "file",
	retains: "every number the kind's entries hold, and the newest entry's time",
	init: () => ({ seq: [], newest: null }),
	step(state, entry) {
		if (entry.type !== "custom" || entry.customType !== AGE) return;
		state.seq.push(...seqOf(entry.data));
		state.newest = Date.parse(entry.timestamp);
	},
	read: (state, now) => (state.newest === null || state.newest + 72 * HOUR <= now ? [] : [...state.seq]),
	validate: (state): state is { seq: number[]; newest: number | null } => isRecord(state) && Array.isArray(state.seq),
};
registerCarryRule(AGE, "none");
registerSessionReducer(AGE_REDUCER);
const EXPIRY = "fold-expiry.expiry";
registerCarryRule(EXPIRY, "all", { untilField: "untilMs", maxAgeMs: HOUR });

function read(s: SessionManager, id: string) {
	const all = s.getEntries();
	const branch = s.getBranch();
	const c = s.getEntry(id) as CompactionEntry;
	const record = readResumeRecord(c, s.getSessionId());
	if (!record) throw new Error("missing readable record");
	const cut = compactionKeptStart(branch, c, branch.indexOf(c));
	const fileCut = all.indexOf(branch[cut]!);
	return { all, branch, record, resumed: [...record.carried.map(i => i.entry), ...all.slice(fileCut)] };
}

afterEach(() => setSystemTime());

it("does not count a replay-through entry twice when the newest entry of a folded kind lies on another branch", () => {
	setSystemTime(new Date(NOW));
	const s = SessionManager.inMemory();
	s.appendModelChange("anthropic/claude-sonnet-4-5");
	const root = s.appendMessage({ role: "user", content: "root", timestamp: NOW });
	s.appendCompaction("first", undefined, root, 100);
	const beforeFork = s.getLeafId()!;
	const through = s.appendCustomEntry(ORDER, { n: 1 });
	s.branch(beforeFork);
	s.appendCustomEntry(ORDER, { n: 2 });
	s.branch(through);
	s.appendMessage({ role: "user", content: "arrived while compacting", timestamp: NOW });
	const id = s.appendCompaction("native", undefined, "", 100, {
		preserveData: NATIVE,
		providerReplayThroughEntryId: through,
	});
	const v = read(s, id);
	const resumed = readFromRecord(s, id, ORDER_REDUCER, undefined);
	console.log("named fold full", sequence(v.all, ORDER), "resumed", resumed);
	expect(resumed).toEqual(sequence(v.all, ORDER));
});

it("a later live entry of a folded kind gives the same state after an earlier one expired", () => {
	setSystemTime(new Date(NOW - 100 * HOUR));
	const s = SessionManager.inMemory();
	s.appendModelChange("anthropic/claude-sonnet-4-5");
	s.appendCustomEntry(AGE, { n: 1 });
	s.appendCustomEntry(AGE, { n: 2 });
	setSystemTime(new Date(NOW - 10 * HOUR));
	const firstKept = s.appendMessage({ role: "user", content: "kept one", timestamp: NOW });
	s.appendCompaction("one", undefined, firstKept, 100);
	s.appendCustomEntry(AGE, { n: 3 });
	setSystemTime(new Date(NOW));
	const kept = s.appendMessage({ role: "user", content: "kept two", timestamp: NOW });
	const c2 = s.appendCompaction("two", undefined, kept, 100);
	const v = read(s, c2);
	const reader = (entries: readonly SessionEntry[]) => {
		const matching = entries.filter(e => e.type === "custom" && e.customType === AGE);
		if (!matching.length || Date.parse(matching.at(-1)!.timestamp) + 72 * HOUR <= NOW) return [];
		return sequence(matching, AGE);
	};
	const resumed = readFromRecord(s, c2, AGE_REDUCER, undefined, NOW);
	console.log("expired fold full", reader(v.all), "resumed", resumed);
	expect(reader(v.all)).toEqual([1, 2, 3]);
	expect(resumed).toEqual(reader(v.all));
});

it("agrees when expiry passes exactly at resume, not at the earlier compaction", () => {
	setSystemTime(new Date(NOW - HOUR));
	const s = SessionManager.inMemory();
	s.appendModelChange("anthropic/claude-sonnet-4-5");
	s.appendCustomEntry(EXPIRY, { n: 1, untilMs: NOW });
	setSystemTime(new Date(NOW - HOUR + 1));
	s.appendCustomEntry(EXPIRY, { n: 2, untilMs: NOW + 1 });
	setSystemTime(new Date(NOW - 1));
	const kept = s.appendMessage({ role: "user", content: "kept", timestamp: NOW - 1 });
	const c = s.appendCompaction("summary", undefined, kept, 100);
	setSystemTime(new Date(NOW));
	const v = read(s, c);
	const active = (entries: readonly SessionEntry[]) =>
		entries.flatMap(e => {
			if (e.type !== "custom" || e.customType !== EXPIRY) return [];
			const d = e.data as { n: number; untilMs: number };
			return Math.min(d.untilMs, Date.parse(e.timestamp) + HOUR) > Date.now() ? [d.n] : [];
		});
	console.log("resume-time expiry full", active(v.all), "resumed", active(v.resumed));
	expect(active(v.all)).toEqual([2]);
	expect(active(v.resumed)).toEqual(active(v.all));
});
