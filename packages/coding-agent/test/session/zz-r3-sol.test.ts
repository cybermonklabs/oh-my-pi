import { afterEach, expect, it, setSystemTime } from "bun:test";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import { registerCarryRule, type CarryRuleSpec } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const HOUR = 3_600_000;
const NATIVE = { anthropicCompaction: { provider: "anthropic", content: "summary", exactTail: true } };
const data = (e: SessionEntry): { n?: number; seq?: number[] } => (e.type === "custom" ? (e.data as never) : {});
const sequence = (entries: readonly SessionEntry[], kind: string) =>
	entries.flatMap(e => (e.type === "custom" && e.customType === kind ? (data(e).seq ?? [data(e).n!]) : []));
const fold: CarryRuleSpec["fold"] = (kept, e) =>
	({
		...e,
		data: {
			seq: [...(kept ? (data(kept).seq ?? []) : []), ...(data(e).seq ?? [data(e).n!])],
		},
	}) as SessionEntry;
const ORDER = "sol.r3.fold-named";
const AGE = "sol.r3.fold-aged";
registerCarryRule(ORDER, { rule: "newest", fold });
registerCarryRule(AGE, { rule: "newest", fold, maxAgeMs: 72 * HOUR });
const EXPIRY = "sol.r3.expiry";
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

it("does not count a replay-through entry twice when the newest fold lies on another branch", () => {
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
	console.log("named fold full", sequence(v.all, ORDER), "resumed", sequence(v.resumed, ORDER));
	console.log(
		"named fold copies",
		JSON.stringify(v.record.carried.filter(i => i.entry.type === "custom" && i.entry.customType === ORDER)),
	);
	expect(sequence(v.resumed, ORDER)).toEqual(sequence(v.all, ORDER));
});

it("a later live fold gives the same state after an earlier fold expired", () => {
	setSystemTime(new Date(NOW - 100 * HOUR));
	const s = SessionManager.inMemory();
	s.appendModelChange("anthropic/claude-sonnet-4-5");
	s.appendCustomEntry(AGE, { n: 1 });
	s.appendCustomEntry(AGE, { n: 2 });
	setSystemTime(new Date(NOW - 10 * HOUR));
	const firstKept = s.appendMessage({ role: "user", content: "kept one", timestamp: NOW });
	const c1 = s.appendCompaction("one", undefined, firstKept, 100);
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
	console.log(
		"expired fold previous copies",
		readResumeRecord(s.getEntry(c1) as CompactionEntry, s.getSessionId())?.carried.filter(
			i => i.entry.type === "custom" && i.entry.customType === AGE,
		).length,
	);
	console.log("expired fold full", reader(v.all), "resumed", reader(v.resumed));
	expect(reader(v.resumed)).toEqual(reader(v.all));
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
