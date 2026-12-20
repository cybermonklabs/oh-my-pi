import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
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
import { memoryTranscriptReducer } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { countUserTurns } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { carryRulesDigest, registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import {
	collectPendingToolCalls,
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
	interruptedTurnAbortOf,
	restorableTurnReducer,
	turnTailReducer,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { sessionFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import {
	buildResumeRecord,
	buildResumeRecordCandidate,
	RESUME_RECORD_MAX_BYTES,
	readResumeRecord,
} from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CompactionEntry, ResumeRecord, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { modelContextReducer } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	decodeReducerState,
	fullReadSessionReducer,
	registerSessionReducer,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { USAGE_ORIGIN_BUCKET, usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { sequenceReducer } from "./fixture-reducers";
import { activeModelUsage, readFromRecord } from "./reducer-readers";
import { tokenTotals } from "./resumed-readers";

afterEach(() => setSystemTime());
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

// Rules and reducers declared before any record is built: a record is read only under the ones it was built under.
/** A custom message kind that bounds the usage window (it took a `limit` before reducers; no reader reads it). */
const CARD = "r3.card";
registerCarryRule(CARD, "none");
const TOOL_PATH = "r3.tool.path";
registerCarryRule(TOOL_PATH, "newest-on-path");
const seqOf = (value: unknown): number[] =>
	isRecord(value)
		? Array.isArray(value.seq)
			? (value.seq as number[])
			: typeof value.n === "number"
				? [value.n]
				: []
		: [];
/** Sequences whose answer depends on the order of their entries (each once a carry rule's `fold`), and its reducer. */
const SEQ = "r3.seq";
const SEQ_REDUCER = sequenceReducer(SEQ, SEQ, "file", seqOf);
registerCarryRule(SEQ, "none");
registerSessionReducer(SEQ_REDUCER);
const SEQ_PATH = "r3.seq.path";
const SEQ_PATH_REDUCER = sequenceReducer(SEQ_PATH, SEQ_PATH, "path", seqOf);
registerCarryRule(SEQ_PATH, "none");
registerSessionReducer(SEQ_PATH_REDUCER);
/** The sequence of a kind, read only while its newest entry is under 72 hours old. */
const AGED_FOLD = "r3.aged.fold";
const AGED_FOLD_REDUCER: SessionReducer<{ seq: number[]; newest: number | null }, number[]> = {
	id: AGED_FOLD,
	version: 1,
	scope: "file",
	retains: "every number the kind's entries hold, and the newest entry's time",
	init: () => ({ seq: [], newest: null }),
	step(state, entry) {
		if (entry.type !== "custom" || entry.customType !== AGED_FOLD) return;
		state.seq.push(...seqOf(entry.data));
		state.newest = Date.parse(entry.timestamp);
	},
	read: (state, now) => (state.newest === null || state.newest + 72 * HOUR <= now ? [] : [...state.seq]),
	validate: (state): state is { seq: number[]; newest: number | null } => isRecord(state) && Array.isArray(state.seq),
};
registerCarryRule(AGED_FOLD, "none");
registerSessionReducer(AGED_FOLD_REDUCER);
/** The newest four entries of a kind still in force (once a `limit` with an `untilField`): the reducer keeps those in force. */
const LIMITED = "r3.limited";
const LIMITED_REDUCER: SessionReducer<{ entries: { n: number; untilMs: number }[] }, number[]> = {
	id: LIMITED,
	version: 1,
	scope: "file",
	retains: "the kind's entries still in force",
	init: () => ({ entries: [] }),
	step(state, entry) {
		if (entry.type !== "custom" || entry.customType !== LIMITED || !isRecord(entry.data)) return;
		state.entries.push({ n: entry.data.n as number, untilMs: entry.data.untilMs as number });
	},
	bound: (state, builtAt) => ({ entries: state.entries.filter(item => item.untilMs > builtAt) }),
	read: (state, now) =>
		state.entries
			.filter(item => item.untilMs > now)
			.slice(-4)
			.map(item => item.n),
	validate: (state): state is { entries: { n: number; untilMs: number }[] } =>
		isRecord(state) && Array.isArray(state.entries),
};
registerCarryRule(LIMITED, "none");
registerSessionReducer(LIMITED_REDUCER);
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
/** The token totals of the usage window over `path` (`SessionStatsTracker.getTokenTotals` with no agent messages). */
const tokens = (path: readonly SessionEntry[]) => tokenTotals(activeModelUsage(path));
/** The same, read from `compactionId`'s record plus the entries from its cut on. */
const resumedTokens = (session: SessionManager, compactionId: string) =>
	tokenTotals(readFromRecord(session, compactionId, usageReducer, undefined).activeModelUsage);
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
		const restorable = readFromRecord(s, c, restorableTurnReducer, undefined);
		expect(restorable.restorable).toBe(hasRestorableTurn(v.path));
		expect(interruptedTurnAbortOf(restorable)?.stopReason).toBe(
			createInterruptedTurnAbortMessage(v.path)?.stopReason,
		);
		expect(
			readFromRecord(s, c, turnTailReducer, "process-exit").interruptedToolResults.map(r => r.toolCallId),
		).toEqual(createInterruptedToolResults(v.path).map(r => r.toolCallId));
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
		const tail = readFromRecord(s, c, turnTailReducer, "process-exit");
		expect(tail.interruptedToolResults.map(r => r.toolCallId)).toEqual(
			createInterruptedToolResults(v.path).map(r => r.toolCallId),
		);
		expect(tail.pendingToolCalls).toEqual(collectPendingToolCalls(v.path));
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
		const shape = (
			records: readonly { entryId: string; messages: { role: string; content: string }[]; files: unknown }[],
		) =>
			records.map(record => ({
				id: record.entryId,
				messages: record.messages.map(m => `${m.role}:${m.content}`),
				files: record.files,
			}));
		const appendWindow = readFromRecord(s, c, memoryTranscriptReducer, {
			scope: bank,
			append: { everyNTurns: 3, options },
		}).appendWindow;
		expect(shape(appendWindow ?? [])).toEqual(shape(nextAppendWindow(v.all, bank, 3, options)));
		const document = readFromRecord(s, c, memoryTranscriptReducer, {
			scope: bank,
			documentId: doc,
			documentText: true,
		});
		expect(document.appendState).toEqual(findAppendState(v.all, bank, doc));
		expect(document.documentText).toBe(appendRequestText(v.all, bank, doc, true, []));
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
		expect(readFromRecord(s, c, memoryTranscriptReducer, {}).userTurns).toBe(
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
		console.log("D1 tokens full", JSON.stringify(tokens(v.path)), "resumed", JSON.stringify(resumedTokens(s, c)));
		expect(resumedTokens(s, c)).toEqual(tokens(v.path));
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
		console.log("D2 tokens full", JSON.stringify(tokens(v.path)), "resumed", JSON.stringify(resumedTokens(s, c)));
		expect(resumedTokens(s, c)).toEqual(tokens(v.path));
	});
});

describe("P-U a copy whose origin is older than the kept usage origins", () => {
	it("U1 a read from the record throws past the bound, a fold of every entry counts the copy once, and the next record equals the one built from every entry", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("first"));
		const original = s.appendMessage(assistant("first answer"));
		// Two buckets of origins after it: the first record keeps none of the bucket that holds it.
		for (let n = 0; n < 2 * USAGE_ORIGIN_BUCKET; n++) {
			s.appendModelUsage(
				{
					purpose: "side",
					api: "anthropic-messages",
					provider: "anthropic",
					model: "m",
					usage: usage(1),
					stopReason: "stop",
				},
				{ sessionId: s.getSessionId(), parentId: s.getLeafId() },
			);
		}
		const c1 = s.appendCompaction("one", undefined, s.appendMessage(user("kept one")), 100);
		s.appendEntryCopies([s.getEntry(original)!]);
		// The copy's usage counts once: the original's and every side call's. The record holds no origin of the bucket
		// that holds the original, so a read from it throws past the bound, and the session answers from every entry.
		const atCopy = fullReadSessionReducer(usageReducer, s.getEntries(), s.getBranch(), Date.now(), undefined);
		expect(atCopy.totals.cost).toBe((1 + 2 * USAGE_ORIGIN_BUCKET) * 0.125);
		expect(() => readFromRecord(s, c1, usageReducer, undefined)).toThrow(SessionHistoryNotLoadedError);
		expect(s.getUsageStatistics()).toEqual(atCopy.totals);
		const c2 = s.getEntry(
			s.appendCompaction("two", undefined, s.appendMessage(user("kept two")), 100),
		) as CompactionEntry;
		expect(decodeReducerState(c2.resume!.reducers, usageReducer.id)).toEqual(
			decodeReducerState(builtAnew(s, c2)!.reducers, usageReducer.id),
		);
		const full = fullReadSessionReducer(usageReducer, s.getEntries(), s.getBranch(), Date.now(), undefined);
		expect(full.totals.cost).toBe((1 + 2 * USAGE_ORIGIN_BUCKET) * 0.125);
		expect(readFromRecord(s, c2.id, usageReducer, undefined)).toEqual(full);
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
		expect(readFromRecord(s, c1.id, SEQ_REDUCER, undefined)).toEqual([1, 2, 3]);
		expect(readFromRecord(s, c1.id, SEQ_PATH_REDUCER, undefined)).toEqual([1, 3]);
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
		expect(readFromRecord(s, c2.id, SEQ_REDUCER, undefined)).toEqual([1, 2, 3, 4, 5]);
		expect(readFromRecord(s, c2.id, SEQ_PATH_REDUCER, undefined)).toEqual([1, 3, 5]);
		for (const id of [SEQ, SEQ_PATH]) {
			expect(decodeReducerState(c2.resume!.reducers, id)).toEqual(decodeReducerState(anew!.reducers, id));
		}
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
		expect(decodeReducerState(c2.resume!.reducers, AGED_FOLD)).toEqual(decodeReducerState(anew!.reducers, AGED_FOLD));
		const reader = (entries: readonly SessionEntry[]) => {
			const matching = entries.filter(e => e.type === "custom" && e.customType === AGED_FOLD);
			if (!matching.length || Date.parse(matching.at(-1)!.timestamp) + 72 * HOUR <= NOW) return [];
			return matching.flatMap(e => seqOf(e.type === "custom" ? e.data : undefined));
		};
		expect(readFromRecord(s, c2.id, AGED_FOLD_REDUCER, undefined, NOW)).toEqual(reader(s.getEntries()));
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
		const resumed = readFromRecord(s, c2, LIMITED_REDUCER, undefined, NOW);
		console.log("J3 full", read(v.all), "resumed", resumed);
		expect(resumed).toEqual(read(v.all));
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
		for (const type of [UNTIL, AGED]) {
			expect(inForce(v.resumed, type, NOW)).toEqual(inForce(v.all, type, NOW));
		}
		// The cooldowns are the session facts reducer's, read from the record at the compaction's time.
		const routes: unknown[] = readFromRecord(s, c, sessionFactsReducer, undefined, NOW).cooldowns.map(
			cooldown => cooldown.data.route,
		);
		expect(routes).toEqual(inForce(v.all, "model-cooldown", NOW));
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
	/** {@link size} of `record` with its id set left out, as the writer measures it before it leaves the set out. */
	const withoutIds = (record: ResumeRecord) => size({ ...record, ids: undefined });
	/** The `n`th of a fixed sequence of UUIDs: entry ids are their last 8 characters. */
	const fixedUuid = (n: number): `${string}-${string}-${string}-${string}-${string}` =>
		`00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
	/**
	 * `compaction`'s record as the writer builds it before its size cap ({@link buildResumeRecordCandidate}): from the
	 * entries before it, built on the newest record before it, at the session's fixed time.
	 */
	function uncapped(s: SessionManager, compaction: CompactionEntry): ResumeRecord {
		const all = s.getEntries();
		const record = buildResumeRecordCandidate({
			sessionId: s.getSessionId(),
			entries: all.slice(0, all.indexOf(compaction)),
			path: s.getBranch(compaction.parentId!),
			compaction,
			copy: clone,
			held: id => s.getEntry(id),
			now: NOW,
		});
		if (!record) throw new Error(`compaction ${compaction.id} has no record to measure`);
		return record;
	}
	/**
	 * Many small entries so the id set has weight, then big unruled entries up to near the cap (`c1`, under it with its
	 * id set); then a big unruled entry of `text` characters (`c2`) and a small one (`c3`), each compaction keeping the
	 * newest user turn. The entry ids and the time are fixed, so two such sessions differ only by `text`: the reducers'
	 * compressed states hold entry ids, and their stored size moves by a base64 step or two with them.
	 */
	function nearCap(text: number) {
		setSystemTime(new Date(NOW));
		let next = 0;
		const ids = spyOn(crypto, "randomUUID").mockImplementation(() => fixedUuid(next++));
		try {
			const s = SessionManager.inMemory();
			s.appendModelChange("anthropic/claude-sonnet-4-5");
			for (let n = 0; n < 3000; n++)
				s.appendCustomEntry("tool_execution_start", { toolCallId: `c${n}`, toolName: "bash" });
			for (let n = 0; n < 19; n++) s.appendCustomEntry(BIG, { n, text: blob(9_700) });
			const kept1 = s.appendMessage(user("kept 1"));
			const c1 = s.getEntry(s.appendCompaction("one", undefined, kept1, 100)) as CompactionEntry;
			s.appendCustomEntry(BIG, { n: 100, text: blob(text) });
			const kept2 = s.appendMessage(user("kept 2"));
			const c2 = s.getEntry(s.appendCompaction("two", undefined, kept2, 100)) as CompactionEntry;
			s.appendCustomEntry(BIG, { n: 101, text: blob(10) });
			const kept3 = s.appendMessage(user("kept 3"));
			const c3 = s.getEntry(s.appendCompaction("three", undefined, kept3, 100)) as CompactionEntry;
			return { s, c1, c2, c3 };
		} finally {
			ids.mockRestore();
		}
	}
	it("L1 records just under and just over the cap, with and without the id set", () => {
		// The text of c2's big entry, measured on a session where it is empty: each character adds one byte to
		// c2's record and to c3's, which is built on it. The text takes the middle of the span where c2's record
		// passes the cap with its id set only, and c3's record, without one, still fits it. The reducers' states
		// and the carried copies are as they are now: no fixed size of theirs is assumed.
		const probe = nearCap(0);
		const second = uncapped(probe.s, probe.c2);
		const thirdGrowth = withoutIds(uncapped(probe.s, probe.c3)) - withoutIds(second);
		const fewest = Math.max(0, RESUME_RECORD_MAX_BYTES + 1 - size(second));
		const most = RESUME_RECORD_MAX_BYTES - withoutIds(second) - Math.max(0, thirdGrowth);
		console.log("L1 probe c2 bytes", size(second), "without ids", withoutIds(second), "c3 growth", thirdGrowth);
		expect(fewest, "the id set outweighs c3's growth").toBeLessThanOrEqual(most);
		const { s, c1, c2, c3 } = nearCap(Math.floor((fewest + most) / 2));
		console.log("L1 c1 bytes", size(c1.resume), "ids", c1.resume?.ids?.count, "cap", RESUME_RECORD_MAX_BYTES);
		expect(c1.resume?.ids).toBeDefined();
		// Over only with the id set: before the cap, c2's record passes it, and fits it without its id set.
		const c2Uncapped = uncapped(s, c2);
		console.log("L1 c2 bytes before the cap", size(c2Uncapped), "without ids", withoutIds(c2Uncapped));
		expect(size(c2Uncapped)).toBeGreaterThan(RESUME_RECORD_MAX_BYTES);
		expect(withoutIds(c2Uncapped)).toBeLessThanOrEqual(RESUME_RECORD_MAX_BYTES);
		console.log("L1 c2 bytes", size(c2.resume), "has ids", c2.resume?.ids !== undefined);
		expect(c2.resume).toBeDefined();
		expect(c2.resume?.ids).toBeUndefined();
		// One more: is a record without ids built on, and does a reader over it agree?
		console.log("L1 c3 bytes", size(c3.resume), "has ids", c3.resume?.ids !== undefined);
		for (const c of [c1, c2, c3]) {
			expect(c.resume, `compaction ${c.id} must retain a record`).toBeDefined();
			expect(size(c.resume)).toBeLessThanOrEqual(RESUME_RECORD_MAX_BYTES);
			const v = view(s, c.id);
			expect(dataOf(v.resumed, BIG).length).toBe(dataOf(v.all, BIG).length);
			const anew = builtAnew(s, c);
			expect(c.resume!.carried.map(i => i.entry.id)).toEqual(anew?.carried.map(i => i.entry.id) ?? []);
			expect(c.resume!.entryCount).toBe(v.fileCut);
		}
		// Over the cap without the id set: no record, and the next compaction's record still counts every entry.
		for (let n = 0; n < 3; n++) s.appendCustomEntry(BIG, { n: 200 + n, text: blob(10_000) });
		const kept4 = s.appendMessage(user("kept 4"));
		const c4 = s.getEntry(s.appendCompaction("four", undefined, kept4, 100)) as CompactionEntry;
		expect(withoutIds(uncapped(s, c4))).toBeGreaterThan(RESUME_RECORD_MAX_BYTES);
		expect(c4.resume).toBeUndefined();
	}, 60_000);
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
			expect(
				readFromRecord(s, c, modelContextReducer, undefined).messages.map(
					m => `${m.role}:${JSON.stringify("content" in m ? m.content : "")}`,
				),
			).toEqual(texts(v.path));
			expect(readFromRecord(s, c, restorableTurnReducer, undefined).restorable).toBe(hasRestorableTurn(v.path));
			expect(resumedTokens(s, c)).toEqual(tokens(v.path));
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
		expect(carryRulesDigest()).not.toBe(before);
		expect(readResumeRecord(s.getEntry(c) as CompactionEntry, s.getSessionId())).toBeUndefined();
		const next = s.getEntry(s.appendCompaction("updated rule", undefined, kept, 100)) as CompactionEntry;
		const v = view(s, next.id);
		const newest = (entries: readonly SessionEntry[]) => dataOf(entries.filter(valid), TYPE).at(-1);
		expect(newest(v.resumed)).toEqual(newest(v.all));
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
		expect(decodeReducerState(c2.resume!.reducers, usageReducer.id)).toEqual(
			decodeReducerState(anew!.reducers, usageReducer.id),
		);
	});
});
