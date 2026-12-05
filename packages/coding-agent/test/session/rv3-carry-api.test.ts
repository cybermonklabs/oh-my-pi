/**
 * Round 3 review: each option of `registerCarryRule` (`accepts`, `key` as a field, a function and several keys,
 * `limit`, `project`, `fold`, `maxAgeMs`, `untilField`, a tool's name) against what its doc says; a record built on
 * the previous record against one built from every entry, copies compared whole; and the refusal of a record built
 * under other rules.
 */
import { afterAll, describe, expect, it, setSystemTime } from "bun:test";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import {
	type CarryRuleSpec,
	carryRulesDigest,
	noteSessionReadingTool,
	registerCarryRule,
} from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { buildResumeRecord, readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, ResumeRecord, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const START = Date.parse("2026-12-01T00:00:00.000Z");
const HOUR = 3_600_000;
afterAll(() => setSystemTime());
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const user = (text: string) => ({ role: "user" as const, content: text, timestamp: Date.now() });

/** The record of `compaction` built from every entry before it, with no record to build on. */
function builtAnew(session: SessionManager, compaction: CompactionEntry, now: number) {
	const all = session.getEntries();
	const before = all.slice(0, all.indexOf(compaction)).map(entry => {
		if (entry.type !== "compaction") return entry;
		const { resume: _resume, ...rest } = entry;
		return rest as SessionEntry;
	});
	const byId = new Map(before.map(entry => [entry.id, entry]));
	return buildResumeRecord({
		sessionId: session.getSessionId(),
		entries: before,
		path: session.getBranch(compaction.parentId!).map(entry => byId.get(entry.id)!),
		compaction,
		copy: clone,
		now,
	});
}
/** The copies of a record, whole, without the record's other fields. */
const copies = (record: ResumeRecord | undefined) =>
	record && clone(record.carried).map(carried => JSON.stringify(carried));
const ofType = (record: ResumeRecord | undefined, customType: string) =>
	(record?.carried ?? [])
		.map(carried => carried.entry)
		.filter(entry => (entry.type === "custom" || entry.type === "custom_message") && entry.customType === customType);
const dataOf = (entry: SessionEntry) => (entry.type === "custom" ? (entry.data as Record<string, unknown>) : {});

/** Append `entries` an hour apart from `hour`, then compact keeping a new user message; returns the compaction. */
function compactAt(session: SessionManager, hour: number): CompactionEntry {
	setSystemTime(new Date(START + hour * HOUR));
	const kept = session.appendMessage(user(`kept ${hour}`));
	return session.getEntry(session.appendCompaction(`c${hour}`, undefined, kept, 100)) as CompactionEntry;
}
function at(hour: number) {
	setSystemTime(new Date(START + hour * HOUR));
}

describe("each option does what its doc says", () => {
	it("accepts: an entry its readers pass over is neither carried nor hides an older one", () => {
		const kind = "rv3.accepts";
		registerCarryRule(kind, { rule: "newest", accepts: entry => dataOf(entry).ok === true });
		at(0);
		const s = SessionManager.inMemory();
		const good = s.appendCustomEntry(kind, { ok: true, n: 1 });
		s.appendCustomEntry(kind, { ok: false, n: 2 });
		const c = compactAt(s, 1);
		expect(ofType(c.resume, kind).map(entry => entry.id)).toEqual([good]);
	});

	it("key: a field name keeps one newest per value; a function giving several keeps an entry while newest of any", () => {
		const byField = "rv3.key-field";
		const byKeys = "rv3.key-keys";
		registerCarryRule(byField, "newest", { key: "peer" });
		registerCarryRule(byKeys, { rule: "newest", key: entry => dataOf(entry).keys as string[] });
		at(0);
		const s = SessionManager.inMemory();
		s.appendCustomEntry(byField, { peer: "a", n: 1 });
		const a2 = s.appendCustomEntry(byField, { peer: "a", n: 2 });
		const b1 = s.appendCustomEntry(byField, { peer: "b", n: 1 });
		const xy = s.appendCustomEntry(byKeys, { keys: ["x", "y"] });
		const x = s.appendCustomEntry(byKeys, { keys: ["x"] });
		s.appendCustomEntry(byKeys, { keys: ["z"] });
		const z2 = s.appendCustomEntry(byKeys, { keys: ["z"] });
		const c = compactAt(s, 1);
		expect(ofType(c.resume, byField).map(entry => entry.id)).toEqual([a2, b1]);
		// xy is still the newest of y; x is the newest of x; of z only the newest.
		expect(ofType(c.resume, byKeys).map(entry => entry.id)).toEqual([xy, x, z2]);
	});

	it("limit: at most this many entries of the name, the newest", () => {
		const kind = "rv3.limit";
		registerCarryRule(kind, { rule: "all", limit: 3 });
		at(0);
		const s = SessionManager.inMemory();
		const ids = Array.from({ length: 7 }, (_, n) => s.appendCustomEntry(kind, { n }));
		const c = compactAt(s, 1);
		expect(ofType(c.resume, kind).map(entry => entry.id)).toEqual(ids.slice(-3));
	});

	it("project: the copy holds what it returns with the entry's frame; built again, it is unchanged", () => {
		const kind = "rv3.project";
		registerCarryRule(kind, {
			rule: "all",
			project: entry => ({ ...entry, data: { id: dataOf(entry).id } }) as SessionEntry,
		});
		at(0);
		const s = SessionManager.inMemory();
		const one = s.appendCustomEntry(kind, { id: "one", body: "x".repeat(5000) });
		const c1 = compactAt(s, 1);
		const copy = ofType(c1.resume, kind)[0]!;
		expect(copy).toMatchObject({ type: "custom", customType: kind, id: one, data: { id: "one" } });
		expect(JSON.stringify(copy)).not.toContain("xxxxx");
		s.appendCustomEntry(kind, { id: "two", body: "y".repeat(5000) });
		const c2 = compactAt(s, 2);
		expect(copies(c2.resume)).toEqual(copies(builtAnew(s, c2, Date.now())));
	});

	it("maxAgeMs and untilField: the earlier ends an entry; of a key, an ended newest carries nothing", () => {
		const kind = "rv3.expiry";
		registerCarryRule(kind, "all", { maxAgeMs: 10 * HOUR, untilField: "until" });
		const keyed = "rv3.expiry-keyed";
		registerCarryRule(keyed, "newest", { key: "peer", maxAgeMs: 10 * HOUR });
		at(0);
		const s = SessionManager.inMemory();
		const aged = s.appendCustomEntry(kind, { until: START + 100 * HOUR });
		s.appendCustomEntry(keyed, { peer: "p" });
		at(5);
		const ended = s.appendCustomEntry(kind, { until: START + 6 * HOUR });
		const live = s.appendCustomEntry(kind, { until: START + 100 * HOUR });
		const noUntil = s.appendCustomEntry(kind, {});
		const c = compactAt(s, 11);
		const kept = ofType(c.resume, kind).map(entry => entry.id);
		expect(kept).toEqual([live]);
		expect(kept).not.toContain(aged);
		expect(kept).not.toContain(ended);
		// An `untilField` rule whose entry holds no such field: out of force.
		expect(kept).not.toContain(noUntil);
		expect(ofType(c.resume, keyed)).toEqual([]);
	});

	it("a tool's name: its results by the declared rule; a session-reading tool's results with no rule, wherever they lie", () => {
		const declared = "rv3_declared_tool";
		const reading = "rv3_reading_tool";
		registerCarryRule(declared, "newest");
		noteSessionReadingTool(reading);
		at(0);
		const s = SessionManager.inMemory();
		const result = (name: string, n: number): ToolResultMessage =>
			({
				role: "toolResult",
				toolCallId: `${name}-${n}`,
				toolName: name,
				content: [{ type: "text", text: `${n}` }],
				isError: false,
				details: { n },
				timestamp: Date.now(),
			}) as ToolResultMessage;
		const root = s.appendMessage(user("start"));
		s.appendMessage(result(declared, 1));
		const declared2 = s.appendMessage(result(declared, 2));
		const r1 = s.appendMessage(result(reading, 1));
		s.branch(root);
		const r2 = s.appendMessage(result(reading, 2));
		const c = compactAt(s, 1);
		const tools = (name: string) =>
			(c.resume?.carried ?? [])
				.map(carried => carried.entry)
				.filter(
					entry =>
						entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === name,
				)
				.map(entry => entry.id);
		expect(tools(declared)).toEqual([declared2]);
		expect(tools(reading)).toEqual([r1, r2]);
	});
});

describe("a record built on the previous one equals the record built from every entry, copies compared whole", () => {
	const scenarios: [string, CarryRuleSpec][] = [
		[
			"a fold with no key (the doc's ledger)",
			{
				rule: "newest",
				fold: (kept, entry, context) => {
					const ledger = { ...((kept && dataOf(kept).ledger) as Record<string, number> | undefined) };
					const data = dataOf(entry);
					ledger[data.event as string] ??= data.at as number;
					for (const [event, time] of Object.entries(ledger))
						if (time <= context.now - 72 * HOUR) delete ledger[event];
					return { ...entry, data: { ledger } } as SessionEntry;
				},
			},
		],
		[
			"a fold keyed by a field, whose output keeps no such field",
			{
				rule: "newest",
				key: "peer",
				fold: (kept, entry) => {
					const count = ((kept && (dataOf(kept).count as number)) ?? 0) + 1;
					return { ...entry, data: { count } } as SessionEntry;
				},
			},
		],
		[
			"a fold with an untilField, whose output keeps no such field",
			{
				rule: "newest",
				untilField: "until",
				fold: (kept, entry) => {
					const count = ((kept && (dataOf(kept).count as number)) ?? 0) + 1;
					return { ...entry, data: { count } } as SessionEntry;
				},
			},
		],
		["an all rule with a limit and an untilField", { rule: "all", limit: 2, untilField: "until" }],
		[
			"a newest rule by a function key with a limit",
			{ rule: "newest", key: entry => String(dataOf(entry).peer), limit: 2, untilField: "until" },
		],
	];
	scenarios.forEach(([name, spec], index) => {
		it(name, () => {
			const kind = `rv3.compose-${index}`;
			registerCarryRule(kind, spec);
			at(0);
			const s = SessionManager.inMemory();
			// peer a: in force for 100 hours; b and c: two hours each, written later.
			s.appendCustomEntry(kind, { peer: "a", event: "e1", at: START, until: START + 100 * HOUR });
			at(1);
			s.appendCustomEntry(kind, { peer: "a", event: "e2", at: START + HOUR, until: START + 100 * HOUR });
			s.appendCustomEntry(kind, { peer: "b", event: "e3", at: START + HOUR, until: START + 3 * HOUR });
			s.appendCustomEntry(kind, { peer: "c", event: "e4", at: START + HOUR, until: START + 3 * HOUR });
			const c1 = compactAt(s, 2);
			expect(c1.resume).toBeDefined();
			at(5);
			s.appendCustomEntry(kind, { peer: "a", event: "e5", at: START + 5 * HOUR, until: START + 100 * HOUR });
			const c2 = compactAt(s, 6);
			expect(c2.resume).toBeDefined();
			const anew = builtAnew(s, c2, START + 6 * HOUR);
			expect(ofType(c2.resume, kind).map(entry => clone(entry))).toEqual(
				ofType(anew, kind).map(entry => clone(entry)),
			);
		});
	});
});

describe("a fold with an untilField, its derived copy the newest of its key at the next compaction", () => {
	it("keeps the fold of a key in force when no entry of the key came since the previous record", () => {
		const kind = "rv3.fold-until-idle";
		registerCarryRule(kind, {
			rule: "newest",
			untilField: "until",
			fold: (kept, entry) => {
				const count = ((kept && (dataOf(kept).count as number)) ?? 0) + 1;
				return { ...entry, data: { count } } as SessionEntry;
			},
		});
		at(0);
		const s = SessionManager.inMemory();
		s.appendCustomEntry(kind, { until: START + 100 * HOUR });
		s.appendCustomEntry(kind, { until: START + 100 * HOUR });
		const c1 = compactAt(s, 1);
		expect(ofType(c1.resume, kind).map(entry => dataOf(entry).count)).toEqual([2]);
		s.appendMessage(user("a turn"));
		const c2 = compactAt(s, 2);
		const anew = builtAnew(s, c2, START + 2 * HOUR);
		expect(ofType(anew, kind).map(entry => dataOf(entry).count)).toEqual([2]);
		expect(ofType(c2.resume, kind).map(entry => dataOf(entry).count)).toEqual([2]);
	});
});

describe("the context a rule's functions get for a previous record's copy", () => {
	it("gives accepts the pathTime of an entry on the path, also when it is a previous record's copy", () => {
		const kind = "rv3.path-time";
		const seen: (number | undefined)[] = [];
		registerCarryRule(kind, {
			rule: "newest-on-path",
			accepts: (_entry, context) => {
				seen.push(context.pathTime);
				return context.pathTime !== undefined;
			},
		});
		at(0);
		const s = SessionManager.inMemory();
		s.appendMessage(user("a message before it"));
		s.appendCustomEntry(kind, { n: 1 });
		const c1 = compactAt(s, 1);
		expect(ofType(c1.resume, kind).length).toBe(1);
		s.appendMessage(user("a turn"));
		const c2 = compactAt(s, 2);
		console.log(`pathTime seen by accepts: ${JSON.stringify(seen)}`);
		expect(ofType(c2.resume, kind).map(entry => entry.id)).toEqual(
			ofType(builtAnew(s, c2, START + 2 * HOUR), kind).map(entry => entry.id),
		);
	});
});

describe("a rule change refuses an older record", () => {
	it("refuses a record after a rule, an option, a function's text or a session-reading tool changes, and reads it again when the rules come back", () => {
		const kind = "rv3.refuse";
		registerCarryRule(kind, "newest");
		at(0);
		const s = SessionManager.inMemory();
		s.appendCustomEntry(kind, { n: 1 });
		const c = compactAt(s, 1);
		const id = s.getSessionId();
		const before = carryRulesDigest();
		expect(readResumeRecord(c, id)).toBeDefined();
		registerCarryRule(kind, "newest", { key: "n" });
		expect(readResumeRecord(c, id)).toBeUndefined();
		registerCarryRule(kind, { rule: "newest", accepts: () => true });
		expect(readResumeRecord(c, id)).toBeUndefined();
		registerCarryRule(kind, { rule: "newest", accepts: () => false });
		expect(readResumeRecord(c, id)).toBeUndefined();
		registerCarryRule(kind, "newest");
		expect(carryRulesDigest()).toBe(before);
		expect(readResumeRecord(c, id)).toBeDefined();
		noteSessionReadingTool("rv3_late_tool");
		expect(readResumeRecord(c, id)).toBeUndefined();
		// The next compaction builds from every entry, not on the refused record.
		const c2 = compactAt(s, 2);
		expect(copies(c2.resume)).toEqual(copies(builtAnew(s, c2, Date.now())));
	});
});
