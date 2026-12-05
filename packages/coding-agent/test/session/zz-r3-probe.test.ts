import { describe, expect, it, setSystemTime } from "bun:test";
import * as path from "node:path";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import {
	appendRequestText,
	findAppendState,
	nextAppendWindow,
	persistAppendClaim,
	persistAppendMarker,
} from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import { toCodes } from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { countUserTurns } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	type CarryRuleSpec,
	carryRulesDigest,
	registerCarryRule,
} from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import {
	collectPendingToolCalls,
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import {
	buildResumeRecord,
	RESUME_RECORD_MAX_BYTES,
	readResumeRecord,
} from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CompactionEntry, ResumeRecord, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionStatsTracker, type SessionStatsTrackerHost } from "@oh-my-pi/pi-coding-agent/session/session-stats";
import { TempDir } from "@oh-my-pi/pi-utils";

const NOW = Date.now();
const HOUR = 3_600_000;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const user = (text: string, at = NOW) => ({ role: "user" as const, content: text, timestamp: at });
function usage(input = 1, cost = 0.125): Usage {
	return {
		input,
		output: 2,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}
function assistant(text = "answer", calls: string[] = [], name = "bash"): AssistantMessage {
	return {
		role: "assistant",
		content: calls.length
			? calls.map(id => ({ type: "toolCall" as const, id, name, arguments: { path: `/w/${id}.ts` } }))
			: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: calls.length ? "toolUse" : "stop",
		timestamp: NOW,
		usage: usage(),
	};
}
function result(toolCallId: string, toolName = "bash", details?: unknown): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: `${toolCallId} done` }],
		isError: false,
		details,
		timestamp: NOW,
	};
}
const NATIVE_KEPT_NONE = { anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true } };

// Rules declared before any record is built: a record is read only under the rules it was built under.
const CARD = "r3.card";
registerCarryRule(CARD, { rule: "all", limit: 2 });
const TOOL_PATH = "r3.tool.path";
registerCarryRule(TOOL_PATH, "newest-on-path");
const SEQ = "r3.seq";
/** A fold whose state depends on the order of its entries: the list of values in the order folded. */
const seqFold: CarryRuleSpec = {
	rule: "newest",
	fold: (kept, entry) => {
		const before = kept?.type === "custom" ? ((kept.data as { seq?: number[] }).seq ?? []) : [];
		const data = entry.type === "custom" ? (entry.data as { n?: number; seq?: number[] }) : {};
		return {
			...entry,
			data: { seq: [...before, ...(data.seq ?? (data.n === undefined ? [] : [data.n]))] },
		} as SessionEntry;
	},
};
registerCarryRule(SEQ, seqFold);
const SEQ_PATH = "r3.seq.path";
registerCarryRule(SEQ_PATH, { ...seqFold, rule: "newest-on-path" });
const AGED_FOLD = "r3.aged.fold";
registerCarryRule(AGED_FOLD, { ...seqFold, maxAgeMs: 72 * HOUR });
const LIMITED = "r3.limited";
registerCarryRule(LIMITED, { rule: "all", untilField: "untilMs", limit: 4 });
const UNTIL = "r3.until";
registerCarryRule(UNTIL, "all", { untilField: "untilMs" });
const AGED = "r3.aged";
registerCarryRule(AGED, "all", { maxAgeMs: HOUR });
const BIG = "r3.big";

function view(session: SessionManager, compactionId: string) {
	const all = session.getEntries();
	const path = session.getBranch();
	const index = path.findIndex(entry => entry.id === compactionId);
	const compaction = path[index] as CompactionEntry;
	const record = readResumeRecord(compaction, session.getSessionId());
	if (!record) throw new Error(`compaction ${compactionId} has no readable resume record`);
	const pathCut = compactionKeptStart(path, compaction, index);
	const fileCut = pathCut < path.length ? all.indexOf(path[pathCut]!) : all.length;
	const resumed = clone([...record.carried.map(carried => carried.entry), ...all.slice(fileCut)]);
	const onPath = new Set([
		...record.carried.filter(carried => carried.onPath).map(carried => carried.entry.id),
		...path.slice(pathCut).map(entry => entry.id),
	]);
	const resumedPath = resumed.filter(entry => onPath.has(entry.id));
	return { all, path, record, compaction, pathCut, fileCut, resumed, resumedPath };
}
function builtAnew(session: SessionManager, compaction: CompactionEntry, now?: number) {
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
const tokens = (path: readonly SessionEntry[]) =>
	new SessionStatsTracker({
		agent: { state: { messages: [] } },
		sessionManager: { getBranchView: () => path },
	} as unknown as SessionStatsTrackerHost).getTokenTotals();
const dataOf = (entries: readonly SessionEntry[], customType: string) =>
	entries.flatMap(entry => (entry.type === "custom" && entry.customType === customType ? [entry.data] : []));
const carriedData = (record: ResumeRecord | undefined, customType: string) =>
	dataOf(record?.carried.map(item => item.entry) ?? [], customType);

describe("P-A interrupted tool batch", () => {
	it("A2 replay-through mid-batch", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("go"));
		s.appendMessage(assistant("", ["call-1", "call-2", "call-3"]));
		s.appendMessage(result("call-1"));
		const through = s.appendMessage(result("call-2"));
		s.appendMessage(result("call-3"));
		const c = s.appendCompaction("native summary", undefined, "", 100, {
			preserveData: NATIVE_KEPT_NONE,
			providerReplayThroughEntryId: through,
		});
		s.appendCustomEntry("session_exit", {
			reason: "SIGTERM",
			kind: "signal",
			recordedAt: new Date(NOW).toISOString(),
		});
		const v = view(s, c);
		expect(hasRestorableTurn(v.resumedPath)).toBe(hasRestorableTurn(v.path));
		expect(createInterruptedTurnAbortMessage(v.resumedPath)?.stopReason).toBe(
			createInterruptedTurnAbortMessage(v.path)?.stopReason,
		);
		expect(createInterruptedToolResults(v.resumedPath).map(r => r.toolCallId)).toEqual(
			createInterruptedToolResults(v.path).map(r => r.toolCallId),
		);
	});
	it("A3 one call still running (its start marker before the compaction)", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("go"));
		s.appendMessage(assistant("", ["call-1", "call-2"]));
		s.appendCustomEntry("tool_execution_start", { toolCallId: "call-1", toolName: "bash", startedAt: "t1" });
		s.appendMessage(result("call-1"));
		s.appendCustomEntry("tool_execution_start", {
			toolCallId: "call-2",
			toolName: "bash",
			startedAt: "t2",
			intent: "x",
		});
		const c = s.appendCompaction("native summary", undefined, "", 100, { preserveData: NATIVE_KEPT_NONE });
		s.appendCustomEntry("session_exit", {
			reason: "SIGKILL",
			kind: "signal",
			recordedAt: new Date(NOW).toISOString(),
		});
		const v = view(s, c);
		expect(createInterruptedToolResults(v.resumedPath).map(r => r.toolCallId)).toEqual(
			createInterruptedToolResults(v.path).map(r => r.toolCallId),
		);
		expect(collectPendingToolCalls(v.resumedPath)).toEqual(collectPendingToolCalls(v.path));
	});
});

describe("P-B hindsight append mode / user turn counts", () => {
	it("B1 nextAppendWindow after a position before the cut", () => {
		const s = SessionManager.inMemory();
		const bank = "bank-a";
		const doc = `${s.getSessionId()}-a-doc`;
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("first request"));
		const last = s.appendMessage(assistant("first answer"));
		persistAppendClaim(s, {
			version: 1,
			scopeCodes: toCodes(bank),
			lastEntryCodes: toCodes(last),
			documentCodes: toCodes(doc),
			operationCodes: toCodes("op-1"),
			replace: false,
			parts: ["window one"],
			sourceTime: NOW,
			sessionIdCodes: toCodes(s.getSessionId()),
			metadata: {},
			entities: [{ text: "parser", type: "topic" }],
		});
		persistAppendMarker(s, {
			version: 1,
			scopeCodes: toCodes(bank),
			lastEntryCodes: toCodes(last),
			documentCodes: toCodes(doc),
			lastOperationCodes: toCodes("op-1"),
			openOperationCodes: [],
			replaceNext: false,
			refused: false,
		});
		s.appendMessage(user("second request"));
		s.appendMessage(assistant("", ["edit-1"], "write"));
		s.appendMessage(result("edit-1", "write", { resolvedPath: "/w/src/parser.ts" }));
		s.appendMessage(assistant("second answer"));
		const kept = s.appendMessage(user("kept"));
		const c = s.appendCompaction("summary", undefined, kept, 100);
		const v = view(s, c);
		const options = { cwd: "/w", excludePatterns: [], editMode: "none" as const };
		const window = (entries: readonly SessionEntry[]) =>
			nextAppendWindow(entries, bank, 3, options).map(record => ({
				id: record.entryId,
				messages: record.messages.map(m => `${m.role}:${m.content}`),
				files: record.files,
			}));
		console.log("B1 full", JSON.stringify(window(v.all)));
		console.log("B1 resumed", JSON.stringify(window(v.resumed)));
		expect(window(v.resumed)).toEqual(window(v.all));
		expect(findAppendState(v.resumed, bank, doc)).toEqual(findAppendState(v.all, bank, doc));
		expect(appendRequestText(v.resumed, bank, doc, true, ["own"])).toBe(
			appendRequestText(v.all, bank, doc, true, ["own"]),
		);
	});
	it("B2 countUserTurns", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		for (let turn = 1; turn <= 6; turn++) {
			s.appendMessage(user(`request ${turn}`));
			s.appendMessage(assistant(`answer ${turn}`));
		}
		const kept = s.appendMessage(user("kept"));
		const c = s.appendCompaction("summary", undefined, kept, 100);
		const v = view(s, c);
		console.log(
			"B2 full",
			countUserTurns({ getEntries: () => [...v.all] }),
			"resumed",
			countUserTurns({ getEntries: () => [...v.resumed] }),
		);
		expect(countUserTurns({ getEntries: () => [...v.resumed] })).toBe(
			countUserTurns({ getEntries: () => [...v.all] }),
		);
	});
});

describe("P-D limit over named entries", () => {
	it("D1 usage-window boundary of a limited kind, newer ones off the path", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const root = s.appendMessage(user("root"));
		s.appendMessage(assistant("a1"));
		// A side call counted before it, then the boundary card, then the side call the window counts.
		s.appendModelUsage(
			{
				purpose: "side",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "m",
				usage: usage(700, 1),
				stopReason: "stop",
			},
			{ sessionId: s.getSessionId(), parentId: s.getLeafId() },
		);
		s.appendCustomMessageEntry(CARD, "boundary card", true, { n: 0 });
		s.appendModelUsage(
			{
				purpose: "side",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "m",
				usage: usage(70, 1),
				stopReason: "stop",
			},
			{ sessionId: s.getSessionId(), parentId: s.getLeafId() },
		);
		const tip = s.getLeafId()!;
		s.branch(root);
		s.appendCustomMessageEntry(CARD, "off path 1", true, { n: 1 });
		s.appendCustomMessageEntry(CARD, "off path 2", true, { n: 2 });
		s.branch(tip);
		const kept = s.appendMessage(user("kept"));
		const c = s.appendCompaction("summary", undefined, kept, 100);
		const v = view(s, c);
		console.log("D1 tokens full", JSON.stringify(tokens(v.path)), "resumed", JSON.stringify(tokens(v.resumedPath)));
		expect(tokens(v.resumedPath)).toEqual(tokens(v.path));
	});
});

describe("P-D2 limit over a named boundary with a carried refresh before it", () => {
	it("D2", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const root = s.appendMessage(user("root"));
		// A reply that used the prompt cache, and a warm refresh after it: the record carries both.
		s.appendMessage({ ...assistant("cached"), usage: { ...usage(), cacheRead: 50 } });
		s.appendModelUsage(
			{
				purpose: "cache-refresh",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: usage(900, 1),
				stopReason: "stop",
				cacheRefresh: { sentAt: NOW, hit: true },
			},
			{ sessionId: s.getSessionId(), parentId: s.getLeafId() },
		);
		s.appendCustomMessageEntry(CARD, "boundary card", true, { n: 0 });
		s.appendModelUsage(
			{
				purpose: "side",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "m",
				usage: usage(70, 1),
				stopReason: "stop",
			},
			{ sessionId: s.getSessionId(), parentId: s.getLeafId() },
		);
		const tip = s.getLeafId()!;
		s.branch(root);
		s.appendCustomMessageEntry(CARD, "off path 1", true, { n: 1 });
		s.appendCustomMessageEntry(CARD, "off path 2", true, { n: 2 });
		s.branch(tip);
		const kept = s.appendMessage(user("kept"));
		const c = s.appendCompaction("summary", undefined, kept, 100);
		const v = view(s, c);
		console.log(
			"D2 carried",
			v.record.carried
				.map(i => `${i.entry.type}:${"customType" in i.entry ? i.entry.customType : ""}:${i.onPath}`)
				.join(" "),
		);
		console.log("D2 tokens full", JSON.stringify(tokens(v.path)), "resumed", JSON.stringify(tokens(v.resumedPath)));
		expect(tokens(v.resumedPath)).toEqual(tokens(v.path));
	});
});

describe("P-I tool rule by name, two branches", () => {
	it("I1 newest-on-path tool results with results on two branches, through two compactions", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const root = s.appendMessage(user("root"));
		s.appendMessage(assistant("", ["t-a1"], TOOL_PATH));
		const a1 = s.appendMessage(result("t-a1", TOOL_PATH, { count: 1 }));
		const tipA = s.getLeafId()!;
		s.branch(root);
		s.appendMessage(assistant("", ["t-b1"], TOOL_PATH));
		const b1 = s.appendMessage(result("t-b1", TOOL_PATH, { count: 10 }));
		s.appendMessage(assistant("b done"));
		const keptB = s.appendMessage(user("kept b"));
		const cB = s.appendCompaction("summary b", undefined, keptB, 100);
		const newest = (entries: readonly SessionEntry[]) =>
			entries.findLast(
				e => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === TOOL_PATH,
			)?.id;
		let v = view(s, cB);
		expect(newest(v.path)).toBe(b1);
		expect(newest(v.resumedPath)).toBe(newest(v.path));
		// Back to branch A: its own result is the newest on its path, though B's is newer in the file.
		s.branch(tipA);
		s.appendMessage(assistant("a done"));
		const keptA = s.appendMessage(user("kept a"));
		const cA = s.appendCompaction("summary a", undefined, keptA, 100);
		v = view(s, cA);
		expect(newest(v.path)).toBe(a1);
		expect(newest(v.resumedPath)).toBe(newest(v.path));
		// A second compaction on A, built on the first one's record.
		s.appendMessage(assistant("more"));
		const keptA2 = s.appendMessage(user("kept a2"));
		const cA2 = s.appendCompaction("summary a2", undefined, keptA2, 100);
		v = view(s, cA2);
		expect(newest(v.resumedPath)).toBe(newest(v.path));
		expect(v.record.carried.map(i => i.entry.id)).toEqual(
			builtAnew(s, s.getEntry(cA2) as CompactionEntry)!.carried.map(i => i.entry.id),
		);
	});
});

describe("P-J fold order", () => {
	it("J1 order-dependent fold over two branches, record built on the previous one", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const root = s.appendMessage(user("root"));
		s.appendCustomEntry(SEQ, { n: 1 });
		s.appendCustomEntry(SEQ_PATH, { n: 1 });
		const tipA = s.getLeafId()!;
		s.branch(root);
		s.appendCustomEntry(SEQ, { n: 2 });
		s.appendCustomEntry(SEQ_PATH, { n: 2 });
		s.branch(tipA);
		s.appendCustomEntry(SEQ, { n: 3 });
		s.appendCustomEntry(SEQ_PATH, { n: 3 });
		const kept1 = s.appendMessage(user("kept 1"));
		const c1 = s.getEntry(s.appendCompaction("one", undefined, kept1, 100)) as CompactionEntry;
		expect(carriedData(c1.resume, SEQ)).toEqual([{ seq: [1, 2, 3] }]);
		expect(carriedData(c1.resume, SEQ_PATH)).toEqual([{ seq: [1, 3] }]);
		// A side branch from the kept entry gets entries, then the main line goes on.
		const tip1 = s.getLeafId()!;
		s.branch(kept1);
		s.appendCustomEntry(SEQ, { n: 4 });
		s.appendCustomEntry(SEQ_PATH, { n: 4 });
		s.branch(tip1);
		s.appendCustomEntry(SEQ, { n: 5 });
		s.appendCustomEntry(SEQ_PATH, { n: 5 });
		const kept2 = s.appendMessage(user("kept 2"));
		const c2 = s.getEntry(s.appendCompaction("two", undefined, kept2, 100)) as CompactionEntry;
		const anew = builtAnew(s, c2);
		console.log(
			"J1 composed",
			JSON.stringify(carriedData(c2.resume, SEQ)),
			JSON.stringify(carriedData(c2.resume, SEQ_PATH)),
		);
		console.log("J1 anew", JSON.stringify(carriedData(anew, SEQ)), JSON.stringify(carriedData(anew, SEQ_PATH)));
		expect(carriedData(c2.resume, SEQ)).toEqual([{ seq: [1, 2, 3, 4, 5] }]);
		expect(carriedData(c2.resume, SEQ_PATH)).toEqual([{ seq: [1, 3, 5] }]);
		expect(carriedData(c2.resume, SEQ)).toEqual(carriedData(anew, SEQ));
		expect(carriedData(c2.resume, SEQ_PATH)).toEqual(carriedData(anew, SEQ_PATH));
		// The derived copies' flags.
		const flags = (record: ResumeRecord | undefined) =>
			record?.carried
				.filter(i => i.entry.type === "custom" && (i.entry.customType === SEQ || i.entry.customType === SEQ_PATH))
				.map(i => `${i.entry.id}:${i.onPath}:${i.derived}`);
		expect(flags(c2.resume)).toEqual(flags(anew));
	});
	it("J2 a fold whose newest entry went out of force at the first compaction", () => {
		setSystemTime(new Date(NOW - 100 * HOUR));
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendCustomEntry(AGED_FOLD, { n: 1 });
		s.appendCustomEntry(AGED_FOLD, { n: 2 });
		setSystemTime(new Date(NOW - 10 * HOUR));
		const kept1 = s.appendMessage(user("kept 1"));
		const c1 = s.getEntry(s.appendCompaction("one", undefined, kept1, 100)) as CompactionEntry;
		s.appendCustomEntry(AGED_FOLD, { n: 3 });
		setSystemTime(new Date(NOW));
		const kept2 = s.appendMessage(user("kept 2"));
		const c2 = s.getEntry(s.appendCompaction("two", undefined, kept2, 100)) as CompactionEntry;
		const anew = builtAnew(s, c2, NOW);
		setSystemTime();
		console.log(
			"J2 c1",
			JSON.stringify(carriedData(c1.resume, AGED_FOLD)),
			"composed",
			JSON.stringify(carriedData(c2.resume, AGED_FOLD)),
			"anew",
			JSON.stringify(carriedData(anew, AGED_FOLD)),
		);
		expect(carriedData(c2.resume, AGED_FOLD)).toEqual(carriedData(anew, AGED_FOLD));
	});
	it("J3 limit over entries in force, some of which end between two compactions", () => {
		setSystemTime(new Date(NOW - 10 * HOUR));
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		for (let n = 1; n <= 4; n++) s.appendCustomEntry(LIMITED, { n, untilMs: NOW + 100 * HOUR });
		for (let n = 5; n <= 6; n++) s.appendCustomEntry(LIMITED, { n, untilMs: NOW - 5 * HOUR });
		const kept1 = s.appendMessage(user("kept 1"));
		s.appendCompaction("one", undefined, kept1, 100);
		setSystemTime(new Date(NOW));
		const kept2 = s.appendMessage(user("kept 2"));
		const c2 = s.appendCompaction("two", undefined, kept2, 100);
		const v = view(s, c2);
		setSystemTime();
		// The reader: the newest four still in force.
		const read = (entries: readonly SessionEntry[]) =>
			dataOf(entries, LIMITED)
				.filter(d => (d as { untilMs: number }).untilMs > NOW)
				.slice(-4)
				.map(d => (d as { n: number }).n);
		console.log("J3 full", read(v.all), "resumed", read(v.resumed));
		expect(read(v.resumed)).toEqual(read(v.all));
	});
});

describe("P-H expiry exactly at the compaction's time", () => {
	it("H1 until == now is dropped, until == now + 1 kept; max age to the millisecond", () => {
		setSystemTime(new Date(NOW - HOUR));
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendCustomEntry(UNTIL, { n: 1, untilMs: NOW });
		s.appendCustomEntry(UNTIL, { n: 2, untilMs: NOW + 1 });
		s.appendCustomEntry(AGED, { n: 1 }); // ends exactly at NOW
		s.appendCustomEntry("model-cooldown", { route: "anthropic/r1", untilMs: NOW, cause: "rate" });
		s.appendCustomEntry("model-cooldown", { route: "anthropic/r2", untilMs: NOW + 1, cause: "rate" });
		setSystemTime(new Date(NOW - HOUR + 1));
		s.appendCustomEntry(AGED, { n: 2 }); // ends at NOW + 1
		const kept = s.appendMessage(user("kept"));
		setSystemTime(new Date(NOW));
		const c = s.appendCompaction("one", undefined, kept, 100);
		const v = view(s, c);
		setSystemTime();
		// Readers that take an entry while its end is later than now, at the compaction's own time (a fixed clock).
		const inForce = (entries: readonly SessionEntry[], customType: string, at: number) =>
			entries.flatMap(e => {
				if (e.type !== "custom" || e.customType !== customType) return [];
				const d = e.data as { n?: number; route?: string; untilMs?: number };
				const until = d.untilMs ?? Date.parse(e.timestamp) + HOUR;
				return until > at ? [d.n ?? d.route] : [];
			});
		for (const type of [UNTIL, AGED, "model-cooldown"]) {
			expect(inForce(v.resumed, type, NOW)).toEqual(inForce(v.all, type, NOW));
		}
		// A reader that takes an entry through its last millisecond (end >= now) differs at exactly that time.
		const inclusive = (entries: readonly SessionEntry[]) =>
			dataOf(entries, UNTIL)
				.filter(d => (d as { untilMs: number }).untilMs >= NOW)
				.map(d => (d as { n: number }).n);
		console.log("H1 inclusive full", inclusive(v.all), "resumed", inclusive(v.resumed));
	});
});

describe("P-L near the cap", () => {
	const blob = (bytes: number) => "x".repeat(bytes);
	const size = (record: ResumeRecord | undefined) => Buffer.byteLength(JSON.stringify(record) ?? "", "utf8");
	it("L1 records just under and just over the cap, with and without the id set", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		// Many small entries so the id set has weight, then big unruled entries up to near the cap.
		for (let n = 0; n < 3000; n++)
			s.appendCustomEntry("tool_execution_start", { toolCallId: `c${n}`, toolName: "bash" });
		for (let n = 0; n < 25; n++) s.appendCustomEntry(BIG, { n, text: blob(9_700) });
		const kept1 = s.appendMessage(user("kept 1"));
		const c1 = s.getEntry(s.appendCompaction("one", undefined, kept1, 100)) as CompactionEntry;
		console.log(
			"L1 c1 bytes",
			size(c1.resume),
			"ids",
			c1.resume?.ids?.filters.map(f => f.count),
			"cap",
			RESUME_RECORD_MAX_BYTES,
		);
		expect(c1.resume?.ids).toBeDefined();
		// Push it over only with the id set.
		s.appendCustomEntry(BIG, { n: 100, text: blob(6_000) });
		const kept2 = s.appendMessage(user("kept 2"));
		const c2 = s.getEntry(s.appendCompaction("two", undefined, kept2, 100)) as CompactionEntry;
		console.log("L1 c2 bytes", size(c2.resume), "has ids", c2.resume?.ids !== undefined);
		// One more: is a record without ids built on, and does a reader over it agree?
		s.appendCustomEntry(BIG, { n: 101, text: blob(10) });
		const kept3 = s.appendMessage(user("kept 3"));
		const c3 = s.getEntry(s.appendCompaction("three", undefined, kept3, 100)) as CompactionEntry;
		console.log("L1 c3 bytes", size(c3.resume), "has ids", c3.resume?.ids !== undefined);
		for (const c of [c1, c2, c3]) {
			if (!c.resume) continue;
			expect(size(c.resume)).toBeLessThanOrEqual(RESUME_RECORD_MAX_BYTES);
			const v = view(s, c.id);
			expect(dataOf(v.resumed, BIG).length).toBe(dataOf(v.all, BIG).length);
			const anew = builtAnew(s, c);
			expect(c.resume.carried.map(i => i.entry.id)).toEqual(anew?.carried.map(i => i.entry.id) ?? []);
			expect(c.resume.entryCount).toBe(v.fileCut);
		}
		// Over the cap without the id set: no record, and the next compaction's record still counts every entry.
		for (let n = 0; n < 3; n++) s.appendCustomEntry(BIG, { n: 200 + n, text: blob(10_000) });
		const kept4 = s.appendMessage(user("kept 4"));
		const c4 = s.getEntry(s.appendCompaction("four", undefined, kept4, 100)) as CompactionEntry;
		console.log("L1 c4 has record", c4.resume !== undefined);
	});
});

describe("P-C context after a compaction right after /clear", () => {
	const texts = (path: readonly SessionEntry[]) => {
		const linked = path.map((entry, index) => ({ ...entry, parentId: index ? path[index - 1]!.id : null }));
		return buildSessionContext(linked, linked.at(-1)!.id).messages.map(
			m => `${m.role}:${JSON.stringify("content" in m ? m.content : "")}`,
		);
	};
	it("C1 kept-none right after /clear, and a kept entry before the /clear", () => {
		for (const mode of ["none", "before-clear", "through"] as const) {
			const s = SessionManager.inMemory();
			s.appendModelChange("anthropic/claude-sonnet-4-5");
			s.appendMessage(user("before clear"));
			const a = s.appendMessage(assistant("answer before clear"));
			s.appendResetBoundary();
			if (mode === "through") s.appendMessage(user("after clear, while it ran"));
			const c =
				mode === "none"
					? s.appendCompaction("s", undefined, "", 100, { preserveData: NATIVE_KEPT_NONE })
					: mode === "through"
						? s.appendCompaction("s", undefined, "", 100, {
								preserveData: NATIVE_KEPT_NONE,
								providerReplayThroughEntryId: a,
							})
						: s.appendCompaction("s", undefined, a, 100);
			s.appendMessage(user("next"));
			const v = view(s, c);
			expect(texts(v.resumedPath)).toEqual(texts(v.path));
			expect(hasRestorableTurn(v.resumedPath)).toBe(hasRestorableTurn(v.path));
			expect(tokens(v.resumedPath)).toEqual(tokens(v.path));
		}
	});
});

describe("P-E rules registered or changed between compactions (last: they change the digest)", () => {
	it("E1 a rule whose helper changed in the extension's next build keeps its own text", async () => {
		const TYPE = "r3.helper";
		using dir = TempDir.createSync("@r3-e1-");
		/** Loads the extension's build `name`, whose rule's `accepts` calls `helper` and has the same text in every build. */
		const load = async (name: string, helper: string) => {
			const file = path.join(dir.path(), name, "extension.ts");
			await Bun.write(
				file,
				`const valid = ${helper};\n` +
					"export default function (pi: { registerCarryRule(name: string, rule: unknown): void }) {\n" +
					`\tpi.registerCarryRule(${JSON.stringify(TYPE)}, { rule: "newest", accepts: (entry: unknown) => valid(entry) });\n` +
					"}\n",
			);
			expect((await loadExtensions([file], dir.path())).errors).toEqual([]);
		};
		const entryType = "{ type: string; data: { ok?: boolean; v2?: boolean } }";
		await load("v1", `(entry: ${entryType}) => entry.type === "custom" && entry.data.ok === true`);
		const before = carryRulesDigest();
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendCustomEntry(TYPE, { n: 1, ok: true });
		s.appendCustomEntry(TYPE, { n: 2, ok: false, v2: true });
		const kept = s.appendMessage(user("kept"));
		const c = s.appendCompaction("one", undefined, kept, 100);
		// The extension's next build takes `v2` records too; the rule's own text is the same.
		const valid = (entry: SessionEntry) =>
			entry.type === "custom" &&
			((entry.data as { ok?: boolean }).ok === true || (entry.data as { v2?: boolean }).v2 === true);
		await load(
			"v2",
			`(entry: ${entryType}) => entry.type === "custom" && (entry.data.ok === true || entry.data.v2 === true)`,
		);
		console.log("E1 digest same", carryRulesDigest() === before);
		const record = readResumeRecord(s.getEntry(c) as CompactionEntry, s.getSessionId());
		console.log("E1 record read under the changed rule", record !== undefined);
		if (record) {
			const v = view(s, c);
			const newest = (entries: readonly SessionEntry[]) => dataOf(entries.filter(valid), TYPE).at(-1);
			console.log("E1 full", JSON.stringify(newest(v.all)), "resumed", JSON.stringify(newest(v.resumed)));
			expect(newest(v.resumed)).toEqual(newest(v.all));
		}
	});
	it("E2 a rule registered between two compactions", () => {
		const TYPE = "r3.late";
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendCustomEntry(TYPE, { peer: "a", n: 1 });
		s.appendCustomEntry(TYPE, { peer: "a", n: 2 });
		const kept1 = s.appendMessage(user("kept 1"));
		const c1 = s.getEntry(s.appendCompaction("one", undefined, kept1, 100)) as CompactionEntry;
		expect(carriedData(c1.resume, TYPE).length).toBe(2);
		registerCarryRule(TYPE, "newest", { key: "peer" });
		expect(readResumeRecord(c1, s.getSessionId())).toBeUndefined();
		s.appendCustomEntry(TYPE, { peer: "b", n: 3 });
		const kept2 = s.appendMessage(user("kept 2"));
		const c2 = s.getEntry(s.appendCompaction("two", undefined, kept2, 100)) as CompactionEntry;
		expect(carriedData(c2.resume, TYPE)).toEqual([
			{ peer: "a", n: 2 },
			{ peer: "b", n: 3 },
		]);
		const anew = builtAnew(s, c2);
		expect(c2.resume?.carried.map(i => i.entry.id)).toEqual(anew?.carried.map(i => i.entry.id));
		expect(c2.resume?.entryCount).toBe(anew?.entryCount);
		expect(JSON.stringify(c2.resume?.usage)).toBe(JSON.stringify(anew?.usage));
	});
});
