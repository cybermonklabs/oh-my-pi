/**
 * Carry rules (`accepts`, field and computed keys, expiry and tool names), record composition from a previous cut,
 * and rejection after a rule change. Reducers cover bounded counts, projections and folds.
 */
import { afterAll, describe, expect, it, setSystemTime } from "bun:test";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import {
	carryRulesDigest,
	noteSessionReadingTool,
	registerCarryRule,
} from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { buildResumeRecord, readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, ResumeRecord, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	decodeReducerState,
	fullReadSessionReducer,
	registerSessionReducer,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { isRecord } from "@oh-my-pi/pi-utils";
import { readFromRecord } from "./reducer-readers";
import { branchTimeReducer, type BranchTimeState } from "./session-reducers-extension";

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

/** Compact at `hour`, keeping a new user message; return the compaction. */
function compactAt(session: SessionManager, hour: number): CompactionEntry {
	setSystemTime(new Date(START + hour * HOUR));
	const kept = session.appendMessage(user(`kept ${hour}`));
	return session.getEntry(session.appendCompaction(`c${hour}`, undefined, kept, 100)) as CompactionEntry;
}
function at(hour: number) {
	setSystemTime(new Date(START + hour * HOUR));
}

/** A reducer over the `custom` entries of `kind`, of every branch, whose state is `fold` of their data in order. */
function kindReducer<State, Answer>(
	kind: string,
	spec: {
		init: () => State;
		fold: (state: State, data: Record<string, unknown>, entry: SessionEntry) => void;
		read: (state: State, now: number) => Answer;
		bound?: (state: State, builtAt: number) => State;
		retains: string;
	},
): SessionReducer<State, Answer> {
	return {
		id: kind,
		version: 1,
		scope: "file",
		retains: spec.retains,
		init: spec.init,
		step(state, entry) {
			if (entry.type === "custom" && entry.customType === kind) spec.fold(state, dataOf(entry), entry);
		},
		...(spec.bound && { bound: spec.bound }),
		read: spec.read,
		validate: (state): state is State => isRecord(state),
	};
}

describe("each option does what its doc says", () => {
	it("accepts: an entry its readers pass over is neither carried nor hides an older one", () => {
		const kind = "carry.accepts";
		registerCarryRule(kind, { rule: "newest", accepts: entry => dataOf(entry).ok === true });
		at(0);
		const s = SessionManager.inMemory();
		const good = s.appendCustomEntry(kind, { ok: true, n: 1 });
		s.appendCustomEntry(kind, { ok: false, n: 2 });
		const c = compactAt(s, 1);
		expect(ofType(c.resume, kind).map(entry => entry.id)).toEqual([good]);
	});

	it("key: a field name keeps one newest per value; a function giving several keeps an entry while newest of any", () => {
		const byField = "carry.key-field";
		const byKeys = "carry.key-keys";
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

	it("a reducer in place of limit: the newest three of the name, from the record as from every entry", () => {
		const kind = "carry.limit";
		registerCarryRule(kind, "none");
		const reducer = kindReducer(kind, {
			retains: "the ids of the newest three entries of the kind",
			init: () => ({ ids: [] as string[] }),
			fold: (state, _data, entry) => {
				state.ids.push(entry.id);
			},
			bound: state => ({ ids: state.ids.slice(-3) }),
			read: state => state.ids.slice(-3),
		});
		registerSessionReducer(reducer);
		at(0);
		const s = SessionManager.inMemory();
		const ids = Array.from({ length: 7 }, (_, n) => s.appendCustomEntry(kind, { n }));
		const c = compactAt(s, 1);
		expect(readFromRecord(s, c.id, reducer, undefined)).toEqual(ids.slice(-3));
		expect(ofType(c.resume, kind)).toEqual([]);
		expect(decodeReducerState(c.resume!.reducers, kind)).toEqual({ ids: ids.slice(-3) });
	});

	it("a reducer in place of project: its state holds what the reader takes; built again, it is unchanged", () => {
		const kind = "carry.project";
		registerCarryRule(kind, "none");
		const reducer = kindReducer(kind, {
			retains: "the id field of each entry of the kind",
			init: () => ({ ids: [] as unknown[] }),
			fold: (state, data) => {
				state.ids.push(data.id);
			},
			read: state => [...state.ids],
		});
		registerSessionReducer(reducer);
		at(0);
		const s = SessionManager.inMemory();
		s.appendCustomEntry(kind, { id: "one", body: "x".repeat(5000) });
		const c1 = compactAt(s, 1);
		expect(readFromRecord(s, c1.id, reducer, undefined)).toEqual(["one"]);
		expect(JSON.stringify(decodeReducerState(c1.resume!.reducers, kind))).not.toContain("xxxxx");
		s.appendCustomEntry(kind, { id: "two", body: "y".repeat(5000) });
		const c2 = compactAt(s, 2);
		const anew = builtAnew(s, c2, c2.resume!.builtAt)!;
		expect(decodeReducerState(c2.resume!.reducers, kind)).toEqual(decodeReducerState(anew.reducers, kind));
		expect(readFromRecord(s, c2.id, reducer, undefined)).toEqual(["one", "two"]);
	});

	it("maxAgeMs and untilField: the earlier ends an entry; of a key, an ended newest carries nothing", () => {
		const kind = "carry.expiry";
		registerCarryRule(kind, "all", { maxAgeMs: 10 * HOUR, untilField: "until" });
		const keyed = "carry.expiry-keyed";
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
		const declared = "carry_declared_tool";
		const reading = "carry_reading_tool";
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

interface Scenario {
	/** The reader over every entry of the kind at `now`. */
	reader: (entries: readonly SessionEntry[], now: number) => unknown;
	reducer: (kind: string) => SessionReducer<unknown, unknown>;
}

/** The entries of `kind`, as their data, in file order. */
const dataOfKind = (entries: readonly SessionEntry[], kind: string) =>
	entries.flatMap(entry => (entry.type === "custom" && entry.customType === kind ? [dataOf(entry)] : []));

describe("a reducer in place of a fold or a limit: built on the previous record, the record gives what one built from every entry gives", () => {
	const scenarios: [string, Scenario][] = [
		[
			"a ledger with no key: each event's first time, of the last 72 hours",
			{
				reader: (entries, now) => {
					const ledger: Record<string, number> = {};
					for (const data of entries.flatMap(entry => (entry.type === "custom" ? [dataOf(entry)] : []))) {
						if (typeof data.event === "string") ledger[data.event] ??= data.at as number;
					}
					return Object.entries(ledger).filter(([, time]) => time > now - 72 * HOUR);
				},
				reducer: kind =>
					({
						...branchTimeReducer,
						id: kind,
						step(state: BranchTimeState, entry: SessionEntry) {
							if (entry.type !== "custom" || entry.customType !== kind) return;
							const data = dataOf(entry);
							branchTimeReducer.step(
								state,
								{
									...entry,
									customType: "relay-replay-delivered",
									data: { event_id: data.event, at: data.at },
								},
								{ onPath: true },
							);
						},
						read: (state: BranchTimeState, now: number) => [...branchTimeReducer.read(state, now, undefined)],
					}) as SessionReducer<unknown, unknown>,
			},
		],
		[
			"a count per key",
			{
				reader: entries => {
					const counts: Record<string, number> = {};
					for (const data of entries.flatMap(entry => (entry.type === "custom" ? [dataOf(entry)] : []))) {
						counts[String(data.peer)] = (counts[String(data.peer)] ?? 0) + 1;
					}
					return Object.entries(counts);
				},
				reducer: kind =>
					kindReducer(kind, {
						retains: "the count of entries per peer",
						init: () => ({ counts: [] as [string, number][] }),
						fold: (state, data) => {
							const at = state.counts.findIndex(([peer]) => peer === String(data.peer));
							if (at === -1) state.counts.push([String(data.peer), 1]);
							else state.counts[at] = [String(data.peer), state.counts[at]![1] + 1];
						},
						read: state => state.counts,
					}) as SessionReducer<unknown, unknown>,
			},
		],
		[
			"the newest two entries in force",
			{
				reader: (entries, now) =>
					entries
						.flatMap(entry => (entry.type === "custom" ? [dataOf(entry)] : []))
						.slice(-2)
						.filter(data => (data.until as number) > now)
						.map(data => data.event),
				reducer: kind =>
					kindReducer(kind, {
						retains: "the newest two entries",
						init: () => ({ newest: [] as Record<string, unknown>[] }),
						fold: (state, data) => {
							state.newest = [...state.newest, { event: data.event, until: data.until }].slice(-2);
						},
						read: (state, now) =>
							state.newest.filter(data => (data.until as number) > now).map(data => data.event),
					}) as SessionReducer<unknown, unknown>,
			},
		],
		[
			"the newest of each key, of the two newest keys, in force",
			{
				reader: (entries, now) => {
					const newest = new Map<string, Record<string, unknown>>();
					for (const data of entries.flatMap(entry => (entry.type === "custom" ? [dataOf(entry)] : []))) {
						newest.delete(String(data.peer));
						newest.set(String(data.peer), data);
					}
					return [...newest.values()]
						.slice(-2)
						.filter(data => (data.until as number) > now)
						.map(data => data.event);
				},
				reducer: kind =>
					kindReducer(kind, {
						retains: "the newest entry of each of the two newest peers",
						init: () => ({ newest: [] as Record<string, unknown>[] }),
						fold: (state, data) => {
							state.newest = [
								...state.newest.filter(item => item.peer !== String(data.peer)),
								{ peer: String(data.peer), event: data.event, until: data.until },
							].slice(-2);
						},
						read: (state, now) =>
							state.newest.filter(data => (data.until as number) > now).map(data => data.event),
					}) as SessionReducer<unknown, unknown>,
			},
		],
	];
	scenarios.forEach(([name, scenario], index) => {
		it(name, () => {
			const kind = `carry.compose-${index}`;
			registerCarryRule(kind, "none");
			const reducer = scenario.reducer(kind);
			registerSessionReducer(reducer);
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
			const anew = builtAnew(s, c2, c2.resume!.builtAt)!;
			expect(decodeReducerState(c2.resume!.reducers, kind)).toEqual(decodeReducerState(anew.reducers, kind));
			const now = START + 6 * HOUR;
			const entries = s.getEntries().filter(entry => entry.type === "custom" && entry.customType === kind);
			expect(dataOfKind(entries, kind).length).toBe(5);
			expect(readFromRecord(s, c2.id, reducer, undefined, now)).toEqual(scenario.reader(entries, now));
			expect(fullReadSessionReducer(reducer, s.getEntries(), s.getBranch(), now, undefined)).toEqual(
				scenario.reader(entries, now),
			);
			expect(ofType(c2.resume, kind)).toEqual([]);
			if (index === 0) {
				at(80);
				s.appendCustomEntry(kind, { event: "fresh", at: START + 80 * HOUR });
				const c3 = compactAt(s, 80);
				const fresh = builtAnew(s, c3, c3.resume!.builtAt)!;
				const state = decodeReducerState(c3.resume!.reducers, kind);
				if (!branchTimeReducer.validate(state)) throw new Error("Expected the bounded ledger state");
				expect(state.ledger.order).toEqual(["fresh"]);
				expect(state.ledger.times).toEqual({ fresh: START + 80 * HOUR });
				expect(decodeReducerState(fresh.reducers, kind)).toEqual(state);
				expect(readFromRecord(s, c3.id, reducer, undefined)).toEqual([["fresh", START + 80 * HOUR]]);
			}
		});
	});
});

describe("a reducer in place of a fold with an untilField, built on the previous record with no entry of its kind since", () => {
	it("keeps the count of a key in force when no entry of the key came since the previous record", () => {
		const kind = "carry.fold-until-idle";
		registerCarryRule(kind, "none");
		const reducer = kindReducer(kind, {
			retains: "the count of the kind's entries and the newest one's end",
			init: () => ({ count: 0, until: 0 }),
			fold: (state, data) => {
				state.count++;
				state.until = data.until as number;
			},
			read: (state, now) => (state.until > now ? state.count : undefined),
		});
		registerSessionReducer(reducer);
		at(0);
		const s = SessionManager.inMemory();
		s.appendCustomEntry(kind, { until: START + 100 * HOUR });
		s.appendCustomEntry(kind, { until: START + 100 * HOUR });
		const c1 = compactAt(s, 1);
		expect(readFromRecord(s, c1.id, reducer, undefined)).toBe(2);
		s.appendMessage(user("a turn"));
		const c2 = compactAt(s, 2);
		const anew = builtAnew(s, c2, c2.resume!.builtAt)!;
		expect(decodeReducerState(anew.reducers, kind)).toEqual({ count: 2, until: START + 100 * HOUR });
		expect(decodeReducerState(c2.resume!.reducers, kind)).toEqual({ count: 2, until: START + 100 * HOUR });
		expect(readFromRecord(s, c2.id, reducer, undefined)).toBe(2);
	});

	it("preserves an expiry whose folded output and stored state have no untilField property", () => {
		const kind = "carry.fold-without-until-field";
		registerCarryRule(kind, "none");
		const reducer = kindReducer(kind, {
			retains: "the count and its expiry, not the raw entry's until field",
			init: () => ({ count: 0, expiresAt: 0 }),
			fold(state, data) {
				state.count++;
				state.expiresAt = data.until as number;
			},
			read: (state, now) => (state.expiresAt > now ? state.count : undefined),
		});
		registerSessionReducer(reducer);
		at(0);
		const session = SessionManager.inMemory();
		session.appendCustomEntry(kind, { until: START + 3 * HOUR });
		session.appendCustomEntry(kind, { until: START + 3 * HOUR });
		const first = compactAt(session, 1);
		expect(readFromRecord(session, first.id, reducer, undefined)).toBe(2);
		const second = compactAt(session, 2);
		expect(decodeReducerState(second.resume!.reducers, kind)).toEqual({ count: 2, expiresAt: START + 3 * HOUR });
		expect(readFromRecord(session, second.id, reducer, undefined)).toBe(2);
		const ended = compactAt(session, 4);
		expect(readFromRecord(session, ended.id, reducer, undefined)).toBeUndefined();
		expect(
			fullReadSessionReducer(reducer, session.getEntries(), session.getBranch(), Date.now(), undefined),
		).toBeUndefined();
		expect(decodeReducerState(ended.resume!.reducers, kind)).toEqual(
			decodeReducerState(builtAnew(session, ended, Date.now())!.reducers, kind),
		);
	});
});

describe("the context a rule's functions get for a previous record's copy", () => {
	it("gives accepts whether an entry lies on the path, also when it is a previous record's copy", () => {
		const kind = "carry.on-path";
		const seen: (boolean | undefined)[] = [];
		registerCarryRule(kind, {
			rule: "newest-on-path",
			accepts: (_entry, context) => {
				seen.push(context.onPath);
				return context.onPath === true;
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
		console.log(`onPath seen by accepts: ${JSON.stringify(seen)}`);
		expect(ofType(c2.resume, kind).map(entry => entry.id)).toEqual(
			ofType(builtAnew(s, c2, START + 2 * HOUR), kind).map(entry => entry.id),
		);
	});
});

describe("a rule change refuses an older record", () => {
	it("refuses a record after a rule, an option, a function's text or a session-reading tool changes, and reads it again when the rules come back", () => {
		const kind = "carry.refuse";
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
		noteSessionReadingTool("carry_late_tool");
		expect(readResumeRecord(c, id)).toBeUndefined();
		// The next compaction builds from every entry, not on the refused record.
		const c2 = compactAt(s, 2);
		expect(copies(c2.resume)).toEqual(copies(builtAnew(s, c2, Date.now())));
	});
});
