/**
 * Cases where a resumed read could differ from a full read, asked through the session API. A "resumed" answer is the
 * reducer read from the compaction's record plus the entries from its cut on (`readSessionReducer`), or, for the kinds
 * extensions still carry by rule, the record's copies plus the tail; the "full" answer is every entry. A read that
 * throws SessionHistoryNotLoadedError is reported as "fenced" (the open then reads every entry), never as an answer.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import * as path from "node:path";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import {
	bindPreparedExtensions,
	importExtensionModule,
	loadExtensions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { nextAppendWindow } from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import { memoryTranscriptReducer } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { persistRetainedThrough } from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { countUserTurns, extractMessages } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { carryRulesDigest, registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { hasRestorableTurn, restorableTurnReducer } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { buildResumeRecord, readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	fullReadSessionReducer,
	readSessionReducer,
	registerSessionReducer,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { TempDir } from "@oh-my-pi/pi-utils";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const HOUR = 3600000;
const NATIVE = { anthropicCompaction: { provider: "anthropic", content: "summary", exactTail: true } };
afterEach(() => setSystemTime());
const user = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** The reducer's answer from the newest usable record plus its tail, or "fenced" when no record serves it. */
function resumedRead<S, A, Q>(
	s: SessionManager,
	reducer: SessionReducer<S, A, Q>,
	query: Q,
	now: number,
): A | "fenced" {
	try {
		return readSessionReducer(reducer, s.getEntries(), s.getBranch(), now, query, s.getSessionId());
	} catch (error) {
		if (error instanceof SessionHistoryNotLoadedError) return "fenced";
		throw error;
	}
}
function fullRead<S, A, Q>(s: SessionManager, reducer: SessionReducer<S, A, Q>, query: Q, now: number): A {
	return fullReadSessionReducer(reducer, s.getEntries(), s.getBranch(), now, query);
}
function copiesView(s: SessionManager, c: CompactionEntry) {
	const all = s.getEntries();
	const branch = s.getBranch(c.id);
	const record = readResumeRecord(c, s.getSessionId());
	if (!record) throw new Error("Missing record");
	const cut = compactionKeptStart(branch, c, branch.indexOf(c));
	const fileCut = all.indexOf(branch[cut]!);
	return { all, record, partial: [...record.carried.map(i => i.entry), ...all.slice(fileCut)] };
}
function compact(s: SessionManager, name: string): CompactionEntry {
	const kept = s.appendMessage(user(name));
	return s.getEntry(s.appendCompaction(name, undefined, kept, 100)) as CompactionEntry;
}
/** The record `compaction` gets when built from every entry before it, at `now`. */
function builtAnew(s: SessionManager, compaction: CompactionEntry, now: number) {
	const all = s.getEntries();
	const before = all.slice(0, all.indexOf(compaction)).map(entry => {
		if (entry.type !== "compaction") return entry;
		const { resume: _resume, ...rest } = entry;
		return rest as SessionEntry;
	});
	const byId = new Map(before.map(entry => [entry.id, entry]));
	return buildResumeRecord({
		sessionId: s.getSessionId(),
		entries: before,
		path: s.getBranch(compaction.parentId!).map(entry => byId.get(entry.id)!),
		compaction,
		copy: clone,
		now,
	});
}

const TOOL = "resumed_reads_fold_tool";
const seq = (e: SessionEntry): number[] => {
	if (e.type !== "message" || e.message.role !== "toolResult" || e.message.toolName !== TOOL) return [];
	const details = e.message.details;
	if (!details || typeof details !== "object" || !("seq" in details) || !Array.isArray(details.seq)) return [];
	return details.seq.filter((n): n is number => typeof n === "number");
};
/** F1's fold, declared as the reducer API asks: a reducer over every result of the tool, on every branch. */
const toolFold: SessionReducer<{ seq: number[] }, number[]> = {
	id: "resumed-reads.tool-fold",
	version: 1,
	scope: "file",
	retains: "every value of the tool's results",
	init: () => ({ seq: [] }),
	step(state, entry) {
		state.seq.push(...seq(entry));
	},
	read: state => state.seq,
	validate: (state): state is { seq: number[] } =>
		typeof state === "object" && state !== null && "seq" in state && Array.isArray(state.seq),
};
registerSessionReducer(toolFold);

describe("resumed reads match full reads: folds, newest rules, exits, turn totals and Hindsight", () => {
	it("F1 a tool-result fold is not counted twice (reducer from the record, and an 'all' rule's copies plus the tail)", () => {
		setSystemTime(NOW);
		registerCarryRule(TOOL, "all");
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const root = s.appendMessage(user("root"));
		const reply: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call", name: TOOL, arguments: {} }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "toolUse",
			timestamp: NOW,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		s.appendMessage(reply);
		const result = (n: number): ToolResultMessage => ({
			role: "toolResult",
			toolName: TOOL,
			toolCallId: "call",
			content: [{ type: "text", text: "done" }],
			isError: false,
			details: { seq: [n] },
			timestamp: NOW,
		});
		const one = s.appendMessage(result(1));
		s.branch(root);
		s.appendMessage(result(2));
		s.branch(one);
		const c = s.getEntry(
			s.appendCompaction("native", undefined, "", 100, { preserveData: NATIVE }),
		) as CompactionEntry;
		const v = copiesView(s, c);
		const fold = { full: fullRead(s, toolFold, undefined, NOW), resumed: resumedRead(s, toolFold, undefined, NOW) };
		const copies = { full: v.all.flatMap(seq), partial: v.partial.flatMap(seq) };
		console.log("F1 head", JSON.stringify({ fold, copies }));
		expect(fold.resumed).toEqual(fold.full);
		expect(copies.partial).toEqual(copies.full);
	});

	it("F2 multi-key newest rule with an expiry: a third record built on the previous one, and the reader on its copies", () => {
		const kind = "resumed-reads.multikey";
		type Data = { keys?: string[]; value: number; until?: number };
		const data = (e: SessionEntry): Data => (e.type === "custom" ? (e.data as Data) : { value: 0 });
		registerCarryRule(kind, { rule: "newest", key: e => data(e).keys, untilField: "until" });
		setSystemTime(NOW);
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendCustomEntry(kind, { keys: ["x", "y"], value: 1, until: NOW + 100 * HOUR });
		s.appendCustomEntry(kind, { keys: ["x"], value: 2, until: NOW + HOUR });
		compact(s, "one");
		setSystemTime(NOW + 2 * HOUR);
		compact(s, "two");
		s.appendCustomEntry(kind, { keys: ["y"], value: 3, until: NOW + 100 * HOUR });
		const c = compact(s, "three");
		const v = copiesView(s, c);
		const read = (entries: readonly SessionEntry[]) => {
			const newest = new Map<string, Data>();
			for (const entry of entries) {
				if (entry.type !== "custom" || entry.customType !== kind) continue;
				for (const key of data(entry).keys ?? []) newest.set(key, data(entry));
			}
			return Object.fromEntries(
				[...newest].filter(([, d]) => (d.until ?? 0) > Date.now()).map(([key, d]) => [key, d.value]),
			);
		};
		const values = (record: { carried: { entry: SessionEntry }[] } | undefined) =>
			record?.carried.map(item => data(item.entry).value);
		const records = { builtOnPrevious: values(v.record), builtAnew: values(builtAnew(s, c, NOW + 2 * HOUR)) };
		const answers = { full: read(v.all), partial: read(v.partial) };
		console.log("F2 head", JSON.stringify({ records, answers }));
		expect(records.builtOnPrevious).toEqual(records.builtAnew);
		expect(answers.partial).toEqual(answers.full);
	});

	it("F5 a normal-exit barrier after the last message survives a newer signal exit (restorable-turn reducer)", () => {
		setSystemTime(NOW);
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("request"));
		s.appendCustomEntry("session_exit", { reason: "end", kind: "normal", recordedAt: new Date(NOW).toISOString() });
		s.appendCustomEntry("session_exit", {
			reason: "SIGTERM",
			kind: "signal",
			recordedAt: new Date(NOW).toISOString(),
		});
		s.appendCompaction("native", undefined, "", 100, { preserveData: NATIVE });
		const reader = hasRestorableTurn(s.getBranch());
		const resumed = resumedRead(s, restorableTurnReducer, undefined, NOW);
		const manager = s.readReducer(restorableTurnReducer, undefined, NOW);
		console.log("F5 head", JSON.stringify({ reader, resumed, manager }));
		expect(resumed).not.toBe("fenced");
		expect(resumed === "fenced" ? undefined : resumed.restorable).toBe(reader);
		expect(manager.restorable).toBe(reader);
	});

	it("F4 user-turn totals change when a message before the cut is patched", async () => {
		setSystemTime(NOW);
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const old = s.appendMessage(user("old substantive request"));
		compact(s, "one");
		await s.patchEntries([{ entryId: old, message: { content: "!!!" } }]);
		const raw = extractMessages(s).filter(m => m.role === "user").length;
		const count = countUserTurns(s);
		const manager = s.readReducer(memoryTranscriptReducer, {}, NOW).userTurns;
		const resumed = resumedRead(s, memoryTranscriptReducer, {}, NOW);
		console.log(
			"F4 head",
			JSON.stringify({ raw, count, manager, resumed: resumed === "fenced" ? resumed : resumed.userTurns }),
		);
		expect(count).toBe(raw);
		expect(manager).toBe(raw);
		expect(resumed === "fenced" ? raw : resumed.userTurns).toBe(raw);
	});

	it("F3 a Hindsight position first recorded after one compaction keeps tool actions at the next compaction", () => {
		setSystemTime(NOW);
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const position = s.appendMessage(user("already retained"));
		const reply: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "edit", name: "write", arguments: { path: "/w/src/parser.ts", content: "fixed" } },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "toolUse",
			timestamp: NOW,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		s.appendMessage(reply);
		s.appendMessage({
			role: "toolResult",
			toolName: "write",
			toolCallId: "edit",
			content: [{ type: "text", text: "done" }],
			isError: false,
			details: { resolvedPath: "/w/src/parser.ts" },
			timestamp: NOW,
		});
		s.appendMessage({ ...reply, content: [{ type: "text", text: "fixed parser" }], stopReason: "stop" });
		compact(s, "one");
		persistRetainedThrough(s, "bank", position, NOW);
		compact(s, "two");
		const options = { cwd: "/w", excludePatterns: [], editMode: "none" as const };
		const query = { scope: "bank", append: { everyNTurns: 3, options } };
		const shape = (records: { entryId: string; messages: { role: string; content: string }[]; files?: string[] }[]) =>
			records.map(r => ({ id: r.entryId, messages: r.messages.map(m => `${m.role}:${m.content}`), files: r.files }));
		const reader = shape(nextAppendWindow(s.getEntries(), "bank", 3, options));
		const resumed = resumedRead(s, memoryTranscriptReducer, query, NOW);
		const full = fullRead(s, memoryTranscriptReducer, query, NOW);
		console.log(
			"F3 head",
			JSON.stringify({
				reader,
				full: shape(full.appendWindow ?? []),
				resumed: resumed === "fenced" ? resumed : shape(resumed.appendWindow ?? []),
			}),
		);
		expect(shape(full.appendWindow ?? [])).toEqual(reader);
		expect(resumed === "fenced" ? reader : shape(resumed.appendWindow ?? [])).toEqual(reader);
	});
});

describe("resumed reads match full reads: newest-until holders and a changed carry rule", () => {
	const KIND = "resumed-reads.holder-newest-until";
	registerCarryRule(KIND, { rule: "newest", key: "k", untilField: "until" });
	const START = Date.parse("2026-12-01T00:00:00.000Z");
	const payload = (entry: SessionEntry): Record<string, unknown> | undefined =>
		entry.type === "custom"
			? (entry.data as Record<string, unknown>)
			: entry.type === "custom_message"
				? (entry.details as Record<string, unknown>)
				: undefined;
	const isKind = (entry: SessionEntry) =>
		(entry.type === "custom" || entry.type === "custom_message") && entry.customType === KIND;
	const newestInForce = (entries: readonly SessionEntry[], t: number) => {
		const newest = new Map<unknown, SessionEntry>();
		for (const entry of entries) if (isKind(entry)) newest.set(payload(entry)?.k, entry);
		return [...newest.values()]
			.filter(entry => (payload(entry)?.until as number) > t)
			.map(entry => payload(entry)?.n);
	};

	it("C1 forward clock: the entry a newer one on another branch ended stays ended", () => {
		const now = START + 10 * HOUR;
		setSystemTime(new Date(START));
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const root = s.appendMessage({ role: "user", content: "root", timestamp: START });
		setSystemTime(new Date(START + HOUR));
		const holder = s.appendCustomMessageEntry(KIND, "older card", true, { n: 1, k: "a", until: now + 100 * HOUR });
		s.branch(root);
		setSystemTime(new Date(START + 2 * HOUR));
		s.appendCustomMessageEntry(KIND, "newer card, ended", true, { n: 2, k: "a", until: START + 3 * HOUR });
		s.branch(holder);
		setSystemTime(new Date(now));
		const kept = s.appendMessage({ role: "user", content: "kept", timestamp: now });
		const c = s.getEntry(s.appendCompaction("summary", undefined, kept, 100)) as CompactionEntry;
		const v = copiesView(s, c);
		console.log("C1 forward head: full", newestInForce(v.all, now), "resumed", newestInForce(v.partial, now));
		expect(newestInForce(v.partial, now)).toEqual(newestInForce(v.all, now));
	});

	it("C1 clock that went back: the entry a newer one ended stays ended", () => {
		const now = START + 40 * HOUR;
		setSystemTime(new Date(now + HOUR));
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage({ role: "user", content: "first", timestamp: now });
		s.appendCustomMessageEntry(KIND, "older card", true, { n: 1, k: "a", until: now + 100 * HOUR });
		setSystemTime(new Date(now - 30 * HOUR));
		s.appendCustomMessageEntry(KIND, "newer card, ended", true, { n: 2, k: "a", until: now - 29 * HOUR });
		s.appendMessage({ role: "user", content: "later", timestamp: now - 29 * HOUR });
		setSystemTime(new Date(now));
		const kept = s.appendMessage({ role: "user", content: "kept", timestamp: now });
		const c = s.getEntry(s.appendCompaction("summary", undefined, kept, 100)) as CompactionEntry;
		const v = copiesView(s, c);
		console.log("C1 back head: full", newestInForce(v.all, now), "resumed", newestInForce(v.partial, now));
		expect(newestInForce(v.partial, now)).toEqual(newestInForce(v.all, now));
	});

	it("C2 the module file changed between the import and the binding: the record is refused by the new code", async () => {
		const ENTRY = (type: string, helper: string) =>
			`const valid = ${helper};\n` +
			"export default function (pi: { registerCarryRule(name: string, rule: unknown): void }) {\n" +
			`\tpi.registerCarryRule(${JSON.stringify(type)}, { rule: "newest", accepts: (entry: unknown) => valid(entry) });\n` +
			"}\n";
		const V1 = `(entry: { type: string; data: { ok?: boolean; v2?: boolean } }) => entry.type === "custom" && entry.data.ok === true`;
		const V2 = `(entry: { type: string; data: { ok?: boolean; v2?: boolean } }) => entry.type === "custom" && (entry.data.ok === true || entry.data.v2 === true)`;
		const validV2 = (entry: SessionEntry) =>
			entry.type === "custom" &&
			((entry.data as { ok?: boolean }).ok === true || (entry.data as { v2?: boolean }).v2 === true);
		using dir = TempDir.createSync("@resume-record-hash-bind-");
		const type = "resumed-reads.hash-bind";
		const file = path.join(dir.path(), "live", "extension.ts");
		const fresh = path.join(dir.path(), "fresh", "extension.ts");
		await Bun.write(file, ENTRY(type, V1));
		const prepared = await importExtensionModule(file, dir.path());
		expect(prepared.error).toBeNull();
		await Bun.write(file, ENTRY(type, V2));
		expect((await bindPreparedExtensions([prepared], dir.path())).errors).toEqual([]);
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendCustomEntry(type, { n: 1, ok: true });
		s.appendCustomEntry(type, { n: 2, ok: false, v2: true });
		const kept = s.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
		const c = s.getEntry(s.appendCompaction("one", undefined, kept, 100)) as CompactionEntry;
		const underV1Code = carryRulesDigest();
		await Bun.write(fresh, ENTRY(type, V2));
		expect((await loadExtensions([fresh], dir.path())).errors).toEqual([]);
		const record = readResumeRecord(c, s.getSessionId());
		const all = s.getEntries();
		const resumed = record ? [...record.carried.map(item => item.entry), ...all.slice(all.indexOf(c) - 1)] : all;
		const newest = (entries: readonly SessionEntry[]) =>
			entries.filter(entry => entry.type === "custom" && entry.customType === type && validV2(entry)).at(-1);
		const n = (entry: SessionEntry | undefined) =>
			entry?.type === "custom" ? (entry.data as { n: number }).n : undefined;
		console.log(
			"C2 head: digest same",
			carryRulesDigest() === underV1Code,
			"record read",
			record !== undefined,
			"full",
			n(newest(all)),
			"resumed",
			n(newest(resumed)),
		);
		expect(n(newest(resumed))).toBe(n(newest(all)));
	});
});
