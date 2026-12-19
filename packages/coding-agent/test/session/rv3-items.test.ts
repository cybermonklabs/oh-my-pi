/**
 * Regression cases comparing full-history readers with a compaction's reducer states plus its tail, or with its
 * carried extension entries plus that tail. Patch and prune records are applied before comparing answers.
 */
import { describe, expect, it } from "bun:test";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { isEvalActivity } from "@oh-my-pi/pi-coding-agent/eval/state";
import { composeRecallQuery, truncateRecallQuery } from "@oh-my-pi/pi-coding-agent/hindsight/content";
import { memoryTranscriptReducer } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import {
	findUnfinishedRecord,
	nextRetainWindow,
	persistRetainedThrough,
	persistRetainPending,
	retainedEntryId,
	toCodes,
} from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { extractMessagesFrom } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import {
	findConversationRecall,
	findPersistedRecall,
	isRecordedRecall,
	persistRecall,
	recallReducer,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import {
	type CarryRule,
	type CarryRuleSpec,
	registerCarryRule,
} from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { applyEntryPatches } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import {
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
	interruptedTurnAbortOf,
	readSessionExit,
	restorableTurnReducer,
	turnTailReducer,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { branchFactsReducer, sessionFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { observePromptCache, promptCacheReducer } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import { buildResumeRecord, readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { buildSessionContext, modelContextReducer } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	conversationTip,
	hasConversationalHistory,
	SessionManager,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { lastSessionTransfer } from "@oh-my-pi/pi-coding-agent/session/session-transfer-marker";
import { promptRecordsReducer } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { storedPromptOfEntry } from "@oh-my-pi/pi-coding-agent/session/stored-system-prompt";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { applyToolResultPrunes } from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { TempDir } from "@oh-my-pi/pi-utils";
import { activeModelUsage, readFromRecord, resumedReaderDifferences, resumeRead } from "./reducer-readers";
import { tokenTotals } from "./resumed-readers";

import { relayKinds, relayReads } from "./resume-record-relay-kinds";
const NOW = Date.now();
const HOUR = 3_600_000;
const MODEL = "anthropic/claude-sonnet-4-5";
const FALLBACK = { api: "anthropic-messages" as const, provider: "anthropic", model: "claude-sonnet-4-5" };
const NATIVE_KEPT_NONE = { anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true } };

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const user = (text: string, at = NOW) => ({ role: "user" as const, content: text, timestamp: at });
function assistant(
	text = "answer",
	options: { at?: number; call?: { id: string; name: string }; cache?: number; stop?: string } = {},
): AssistantMessage {
	return {
		role: "assistant",
		content: options.call
			? [{ type: "toolCall", id: options.call.id, name: options.call.name, arguments: {} }]
			: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: (options.stop ?? (options.call ? "toolUse" : "stop")) as AssistantMessage["stopReason"],
		timestamp: options.at ?? NOW,
		usage: {
			input: 3,
			output: 4,
			cacheRead: options.cache ?? 0,
			cacheWrite: options.cache ? 10 : 0,
			totalTokens: 7 + (options.cache ?? 0),
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
		},
	};
}
function toolResult(toolCallId: string, toolName: string, text: string, details?: unknown): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		details,
		timestamp: NOW,
	} as ToolResultMessage;
}
const usage = (total: number) => ({
	input: total - 10,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: total,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
});

/** The whole session beside what a resume from `compactionId`'s record holds. */
function view(session: SessionManager, compactionId: string) {
	const all = session.getEntries();
	const branch = session.getBranch();
	const index = branch.findIndex(entry => entry.id === compactionId);
	const compaction = branch[index] as CompactionEntry;
	const record = readResumeRecord(compaction, session.getSessionId());
	if (!record) throw new Error(`compaction ${compactionId} holds no record this build reads`);
	const pathCut = compactionKeptStart(branch, compaction, index);
	const fileCut = pathCut < branch.length ? all.indexOf(branch[pathCut]!) : all.length;
	const resumed = clone([...record.carried.map(carried => carried.entry), ...all.slice(fileCut)]);
	applyToolResultPrunes(resumed);
	applyEntryPatches(resumed);
	const onPath = new Set([
		...record.carried.filter(carried => carried.onPath).map(carried => carried.entry.id),
		...branch.slice(pathCut).map(entry => entry.id),
	]);
	return { all, path: branch, record, resumed, resumedPath: resumed.filter(entry => onPath.has(entry.id)) };
}

/** The record of `compaction` built from every entry before it, with no record to build on. */
function builtAnew(session: SessionManager, compaction: CompactionEntry) {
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
	});
}
const carriedIds = (record: { carried: readonly { entry: SessionEntry }[] } | undefined) =>
	record?.carried.map(carried => carried.entry.id);

const messageTexts = (messages: readonly { role: string; content?: unknown }[]) =>
	messages.map(message => `${message.role}:${JSON.stringify("content" in message ? message.content : "")}`);
function contextTexts(branch: readonly SessionEntry[]) {
	const linked = branch.map((entry, index) => ({ ...entry, parentId: index ? branch[index - 1]!.id : null }));
	return messageTexts(buildSessionContext(linked, linked.at(-1)!.id).messages);
}
/** `composeRecallQuery` + `truncateRecallQuery` as a memory backend builds its query before the next prompt. */
function recallQuery(history: readonly { role: string; content: string }[]) {
	const latest = "the next prompt";
	return truncateRecallQuery(
		composeRecallQuery(latest, [...history, { role: "user", content: latest }], 3),
		latest,
		4000,
	);
}
/** The recall query over every entry of `entries`, and from the memory transcript reducer's last three turns. */
const fullRecallQuery = (entries: readonly SessionEntry[]) => recallQuery(extractMessagesFrom(entries, 0));
const resumedRecallQuery = (session: SessionManager, compactionId: string) =>
	recallQuery(readFromRecord(session, compactionId, memoryTranscriptReducer, { recallTurns: 3 }).recallMessages ?? []);

describe("a compaction that keeps no entry", () => {
	it("gives the interrupted-turn recovery a turn killed after its tool results (control: the compaction keeps it)", () => {
		for (const keepsTurn of [false, true]) {
			const s = SessionManager.inMemory();
			s.appendModelChange(MODEL);
			const first = s.appendMessage(user("deploy it"));
			s.appendMessage(assistant("", { call: { id: "c1", name: "bash" } }));
			s.appendMessage(toolResult("c1", "bash", "deployed"));
			s.appendMessage(assistant("", { call: { id: "c2", name: "read" } }));
			s.appendMessage(toolResult("c2", "read", "the log"));
			const c = s.appendCompaction("mid-turn", undefined, keepsTurn ? first : "", 100, {
				preserveData: keepsTurn ? undefined : NATIVE_KEPT_NONE,
			});
			s.appendCustomEntry("session_exit", {
				reason: "SIGKILL",
				kind: "signal",
				recordedAt: new Date(NOW).toISOString(),
			});
			const v = view(s, c);
			expect(hasRestorableTurn(v.path)).toBe(true);
			const restorable = readFromRecord(s, c, restorableTurnReducer, undefined);
			expect(restorable.restorable).toBe(true);
			expect(clone(interruptedTurnAbortOf(restorable, FALLBACK))).toEqual(
				clone(createInterruptedTurnAbortMessage(v.path, FALLBACK)),
			);
		}
	});

	it("gives both recall readers the recall of each of two scopes, each followed by a turn", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange(MODEL);
		persistRecall(s, "scope-a", { text: "recall a", memories: [] });
		s.appendMessage(user("q1"));
		s.appendMessage(assistant());
		persistRecall(s, "scope-b", { text: "recall b", memories: [] });
		s.appendMessage(user("q2"));
		s.appendMessage(assistant());
		const c = s.appendCompaction("all", undefined, "", 100, { preserveData: NATIVE_KEPT_NONE });
		const v = view(s, c);
		for (const scope of ["scope-a", "scope-b"]) {
			expect(findPersistedRecall({ getBranch: () => [...v.path] }, scope)).toBeDefined();
			const recall = readFromRecord(s, c, recallReducer, { scope, texts: [] });
			expect(recall.persisted).toEqual(findPersistedRecall({ getBranch: () => [...v.path] }, scope));
			expect(recall.conversation).toEqual(findConversationRecall(v.path, () => scope));
		}
	});

	it("gives the exit record's assistant check, the tip and the conversational-history check an off-path reply", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange(MODEL);
		const root = s.appendMessage(user("q1"));
		s.appendMessage(assistant("on the main line"));
		// A side branch answered later: the newest assistant reply and conversation entry lie off the path.
		s.branch(root);
		s.appendMessage(assistant("on a side branch"));
		s.branch(root);
		s.appendCustomEntry("review3.state", { x: 1 });
		const c = s.appendCompaction("all", undefined, "", 100, { preserveData: NATIVE_KEPT_NONE });
		const v = view(s, c);
		const isAssistant = (entry: SessionEntry) => entry.type === "message" && entry.message.role === "assistant";
		const facts = readFromRecord(s, c, sessionFactsReducer, undefined);
		expect(facts.assistantWritten).toBe(v.all.some(isAssistant));
		expect(facts.conversationTip?.id).toBe(conversationTip(v.all, v.path)?.id);
		expect(facts.conversationalHistory).toBe(hasConversationalHistory(v.all));
	});

	it("gives the prompt-cache observation the reply that read the cache", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange(MODEL);
		s.appendMessage(user("q1"));
		s.appendMessage(assistant("cached", { cache: 5000 }));
		s.appendMessage(user("q2"));
		s.appendMessage(assistant("not cached"));
		const c = s.appendCompaction("all", undefined, "", 100, { preserveData: NATIVE_KEPT_NONE });
		const v = view(s, c);
		expect(observePromptCache(v.path)).toBeDefined();
		expect(clone(readFromRecord(s, c, promptCacheReducer, undefined))).toEqual(clone(observePromptCache(v.path)));
	});

	it("gives the recall query the last turns of the conversation", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange(MODEL);
		for (let turn = 1; turn <= 5; turn++) {
			s.appendMessage(user(`question ${turn}`));
			s.appendMessage(assistant(`answer ${turn}`));
		}
		const c = s.appendCompaction("all", undefined, "", 100, { preserveData: NATIVE_KEPT_NONE });
		const v = view(s, c);
		expect(fullRecallQuery(v.all)).toContain("question 5");
		expect(resumedRecallQuery(s, c)).toBe(fullRecallQuery(v.all));
	});
});

describe("recalls since /clear and newest valid records", () => {
	it("finds each recall of three since /clear by its text, and none from before /clear", () => {
		const s = SessionManager.inMemory();
		persistRecall(s, "scope-a", { text: "before the clear", memories: [] });
		s.appendResetBoundary();
		persistRecall(s, "scope-a", { text: "first after", memories: [] });
		persistRecall(s, "scope-b", { text: "second after", memories: [] });
		persistRecall(s, "scope-a", { text: "third after", memories: [] });
		s.appendMessage(user("q"));
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		expect(isRecordedRecall(v.path, "first after")).toBe(true);
		// The record keeps the text of each scope's newest recall: those are read from it. A text it dropped, which its
		// filter of every text since /clear holds, throws the typed error, and the resume reads every entry. A text from
		// before /clear is in no filter: the record answers it.
		for (const [text, fenced] of [
			["before the clear", false],
			["first after", true],
			["second after", false],
			["third after", false],
		] as const) {
			const read = resumeRead(s, c, recallReducer, { scope: "scope-a", texts: [text] });
			expect({ text, recorded: read.answer.recorded, fenced: read.fenced }).toEqual({
				text,
				recorded: [isRecordedRecall(v.path, text)],
				fenced,
			});
		}
	});

	it("keeps the newest valid transfer marker behind a newer forked marker with no source", () => {
		const s = SessionManager.inMemory();
		s.appendCustomMessageEntry("session-transfer", "arrived", true, { kind: "arrived", fromCwd: "/a", cwd: "/b" });
		s.appendCustomMessageEntry("session-transfer", "forked", true, { kind: "forked", to: "/c" });
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		expect(lastSessionTransfer(v.all)).toEqual({ kind: "arrived", fromCwd: "/a", cwd: "/b" });
		expect(readFromRecord(s, c, sessionFactsReducer, undefined).transfer).toEqual(lastSessionTransfer(v.all));
	});

	it("keeps the newest exit record readSessionExit reads behind a newer one with no kind", () => {
		const s = SessionManager.inMemory();
		s.appendMessage(user("q"));
		s.appendCustomEntry("session_exit", {
			reason: "SIGTERM",
			kind: "signal",
			recordedAt: new Date(NOW).toISOString(),
		});
		s.appendCustomEntry("session_exit", { reason: "no kind" });
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		const newestExit = (branch: readonly SessionEntry[]) => clone(branch.map(readSessionExit).findLast(exit => exit));
		expect(newestExit(v.path)?.kind).toBe("signal");
		expect(clone(readFromRecord(s, c, turnTailReducer, "process-exit").exit)).toEqual(newestExit(v.path));
	});
});

describe("the carry API", () => {
	it("takes a validity filter, a computed key and several keys", () => {
		const kind = "review3.consumer";
		registerCarryRule(kind, {
			rule: "newest",
			accepts: (entry, context) =>
				entry.type === "custom" && (entry.data as { session?: string }).session === context.sessionId,
			key: entry => {
				const data = (entry as { data: Record<string, unknown> }).data;
				return [...("resume" in data ? ["resume"] : []), ...("follows" in data ? ["follows"] : [])];
			},
		} as CarryRuleSpec);
		const s = SessionManager.inMemory();
		const id = s.getSessionId();
		s.appendCustomEntry(kind, { session: id, resume: 1, follows: ["t1", "t2"] });
		for (let seq = 2; seq < 6; seq++) s.appendCustomEntry(kind, { session: id, resume: seq });
		s.appendCustomEntry(kind, { session: "another session", resume: 99, follows: [] });
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		const consumer = (entries: readonly SessionEntry[]) => {
			let resume: unknown;
			let follows: unknown;
			for (const entry of [...entries].reverse()) {
				if (entry.type !== "custom" || entry.customType !== kind) continue;
				const data = entry.data as Record<string, unknown>;
				if (data.session !== id) continue;
				resume ??= data.resume;
				if (follows === undefined && "follows" in data) follows = data.follows;
			}
			return { resume, follows };
		};
		expect(consumer(v.all)).toEqual({ resume: 5, follows: ["t1", "t2"] });
		expect(consumer(v.resumed)).toEqual(consumer(v.all));
		// Bounded: the records of seq 2-4 are not copied.
		expect(v.record.carried.filter(carried => carried.entry.type === "custom").length).toBe(2);
	});

	it("carries a tool's results by the rule declared for the tool's name", () => {
		const tool = "review3.counter";
		registerCarryRule(tool, "newest-on-path" as CarryRule);
		const s = SessionManager.inMemory();
		s.appendModelChange(MODEL);
		for (let n = 1; n <= 3; n++) {
			s.appendMessage(user(`count ${n}`));
			s.appendMessage(assistant("", { call: { id: `k${n}`, name: tool } }));
			s.appendMessage(toolResult(`k${n}`, tool, `count is ${n}`, { count: n }));
			s.appendMessage(assistant(`counted ${n}`));
		}
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		const newest = (entries: readonly SessionEntry[]) =>
			entries.findLast(
				entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === tool,
			)?.id;
		expect(newest(v.all)).toBeDefined();
		expect(newest(v.resumed)).toBe(newest(v.all));
	});
});

describe("the model context and the write at open", () => {
	it("replays the turns appended after the replay-through entry, a mode change among them", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange(MODEL);
		s.appendMessage(user("q1"));
		s.appendMessage(assistant("a1"));
		const through = s.appendMessage(user("q2, the last the native summary covers"));
		s.appendModeChange("plan");
		s.appendMessage(assistant("a2, appended while the compaction ran"));
		s.appendCustomMessageEntry("review3.visible", "a visible note", true);
		const c = s.appendCompaction("native", undefined, "", 100, {
			providerReplayThroughEntryId: through,
			preserveData: NATIVE_KEPT_NONE,
		});
		s.appendMessage(user("q3"));
		const v = view(s, c);
		expect(contextTexts(v.path).join("\n")).toContain("a2, appended while the compaction ran");
		expect(messageTexts(readFromRecord(s, c, modelContextReducer, undefined).messages)).toEqual(contextTexts(v.path));
	});

	it("writes no abort record at open for a turn that ended in a custom tool's result and a reply", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange(MODEL);
		s.appendMessage(user("q"));
		s.appendMessage(assistant("", { call: { id: "x1", name: "review3.unruled-tool" } }));
		s.appendMessage(toolResult("x1", "review3.unruled-tool", "done"));
		s.appendMessage(assistant("the turn's final answer"));
		const c = s.appendCompaction("all", undefined, "", 100, { preserveData: NATIVE_KEPT_NONE });
		s.appendCustomEntry("session_exit", {
			reason: "SIGTERM",
			kind: "signal",
			recordedAt: new Date(NOW).toISOString(),
		});
		const v = view(s, c);
		const now = Date.now();
		expect(createInterruptedTurnAbortMessage(v.path, FALLBACK)).toBeUndefined();
		const restorable = readFromRecord(s, c, restorableTurnReducer, undefined, now);
		expect(interruptedTurnAbortOf(restorable, FALLBACK)).toBeUndefined();
		expect(interruptedTurnAbortOf(restorable, FALLBACK, { assumeExit: true })).toEqual(
			createInterruptedTurnAbortMessage(v.path, FALLBACK, { assumeExit: true, now }),
		);
	});
});

describe("Hindsight and record composition", () => {
	it("restores a pending record after the cut whose window lies before it", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange(MODEL);
		const first = s.appendMessage(user("turn one"));
		const last = s.appendMessage(assistant("answer one"));
		const kept = s.appendMessage(user("turn two"));
		s.appendMessage(assistant("answer two"));
		const c = s.appendCompaction("one", undefined, kept, 100);
		// The retain of turn one starts only now, after the compaction.
		persistRetainPending(s, {
			version: 1,
			scopeCodes: toCodes("bank"),
			firstEntryCodes: toCodes(first),
			lastEntryCodes: toCodes(last),
			transcriptParts: ["window"],
			documentTime: NOW,
			sourceTime: NOW,
			sessionIdCodes: toCodes(s.getSessionId()),
		});
		const v = view(s, c);
		expect(findUnfinishedRecord(v.all, "bank")).toBeDefined();
		expect(clone(readFromRecord(s, c, memoryTranscriptReducer, { scope: "bank" }).unfinished?.data)).toEqual(
			clone(findUnfinishedRecord(v.all, "bank")?.data),
		);
	});

	it("a newer marker that names no entry the session holds hides no older valid one", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange(MODEL);
		const retained = s.appendMessage(user("turn one"));
		persistRetainedThrough(s, "bank", retained, NOW);
		s.appendMessage(assistant());
		persistRetainedThrough(s, "bank", "an-id-no-entry-has", NOW);
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		const retain = { everyNTurns: 1, overlapTurns: 1 };
		// A record cannot tell an entry the file never held from one a bound dropped: the newest marker leaves the
		// scope's position unknown, and the read answers from every entry, as a full read does.
		const resumed = resumeRead(s, c, memoryTranscriptReducer, { scope: "bank", retain });
		expect(resumed.fenced).toBe(true);
		expect(resumed.answer.retained?.entryId).toBe(retainedEntryId(v.all, "bank"));
		expect(resumed.answer.retainWindow?.messages.map(m => m.content)).toEqual(
			nextRetainWindow(v.all, "bank", retain)?.messages.map(m => m.content),
		);
	});

	it("restores three compactions, a hidden recall and a marker naming entries before the first cut", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange(MODEL);
		persistRecall(s, "scope-a", { text: "the old recall", memories: [] });
		const named = s.appendMessage(user("turn one"));
		s.appendMessage(assistant());
		persistRecall(s, "scope-a", { text: "a newer recall", memories: [] });
		const k1 = s.appendMessage(user("turn two"));
		s.appendCompaction("one", undefined, k1, 100);
		const k2 = s.appendMessage(assistant("answer two"));
		s.appendCompaction("two", undefined, k2, 100);
		// After two records: a hidden recall repeats the old recall, a marker names turn one.
		s.appendCustomMessageEntry("memory-recall", "the old recall", false);
		persistRetainedThrough(s, "bank", named, NOW);
		const k3 = s.appendMessage(user("turn three"));
		s.appendMessage(assistant("answer three"));
		const c3 = s.getEntry(s.appendCompaction("three", undefined, k3, 100)) as CompactionEntry;
		expect(carriedIds(c3.resume)).toEqual(carriedIds(builtAnew(s, c3)));
		const v = view(s, c3.id);
		// The old recall's text is still held when the hidden recall repeats it (texts leave only at a recall step), so the
		// hidden recall resolves to its scope and the read answers from the record.
		const recall = resumeRead(s, c3.id, recallReducer, { scope: "scope-a", texts: [] });
		expect(recall).toEqual({ answer: expect.anything(), fenced: false });
		expect(recall.answer.conversation).toEqual(findConversationRecall(v.path, () => "scope-a"));
		// The marker names turn one, which newer messages had displaced when it came: its scope's position is unknown,
		// and the read answers from every entry.
		const retained = resumeRead(s, c3.id, memoryTranscriptReducer, { scope: "bank" });
		expect(retained.fenced).toBe(true);
		expect(retained.answer.retained?.entryId).toBe(retainedEntryId(v.all, "bank"));
		expect(resumedReaderDifferences(s, c3.id).differences).toEqual([]);
	});
});

describe("totals and extension rules", () => {
	it("counts the side calls between the last message and the first kept entry, past a custom message", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange(MODEL);
		s.appendMessage(user("q1"));
		const answer = s.appendMessage(assistant("a1"));
		s.appendModelUsage(
			{
				purpose: "title",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "m",
				usage: usage(500),
				stopReason: "stop",
			},
			{ sessionId: s.getSessionId(), parentId: answer },
		);
		s.appendModelUsage(
			{
				purpose: "recap",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "m",
				usage: usage(300),
				stopReason: "stop",
			},
			{ sessionId: s.getSessionId(), parentId: answer },
		);
		s.appendCustomEntry("review3.between", { x: 1 });
		const kept = s.appendMessage(user("q2"));
		const c = s.appendCompaction("one", undefined, kept, 100);
		const v = view(s, c);
		// `getTokenTotals` with no agent messages: the usage of the active window the usage reducer replaced.
		const full = tokenTotals(activeModelUsage(v.path));
		expect(full.total).toBeGreaterThan(0);
		expect(tokenTotals(readFromRecord(s, c, usageReducer, undefined).activeModelUsage)).toEqual(full);
	});

	it("with untilField and a key, an expired newest entry does not revive an older entry", () => {
		const kind = "review3.lease";
		registerCarryRule(kind, "newest", { key: "peer", untilField: "until" });
		const s = SessionManager.inMemory();
		s.appendCustomEntry(kind, { peer: "p", until: NOW + 10 * HOUR });
		s.appendCustomEntry(kind, { peer: "p", until: NOW - HOUR });
		s.appendCustomEntry(kind, { peer: "q", until: NOW + HOUR });
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		const live = (entries: readonly SessionEntry[]) => {
			const newest = new Map<string, number>();
			for (const entry of entries) {
				if (entry.type !== "custom" || entry.customType !== kind) continue;
				const data = entry.data as { peer: string; until: number };
				newest.set(data.peer, data.until);
			}
			return [...newest].filter(([, until]) => until > NOW).map(([peer]) => peer);
		};
		expect(live(v.all)).toEqual(["q"]);
		expect(live(v.resumed)).toEqual(live(v.all));
	});

	it("a reader refuses a record built before the rule of a kind it copies changed", () => {
		const kind = "review3.changed";
		registerCarryRule(kind, "newest");
		const s = SessionManager.inMemory();
		s.appendCustomEntry(kind, { n: 1 });
		s.appendCustomEntry(kind, { n: 2 });
		const c = s.getEntry(s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100)) as CompactionEntry;
		expect(readResumeRecord(c, s.getSessionId())).toBeDefined();
		registerCarryRule(kind, "all");
		expect(readResumeRecord(c, s.getSessionId())).toBeUndefined();
		registerCarryRule(kind, "newest");
	});
});

describe("a full rewrite", () => {
	it("leaves out the record of a compaction whose earlier entry a patch changed, so a resume reads every entry", async () => {
		using dir = TempDir.createSync("@omp-rv3-rewrite-");
		const storage = new FileSessionStorage();
		const s = SessionManager.create(dir.path(), dir.path(), storage, { suppressBreadcrumb: true });
		s.appendModelChange(MODEL);
		const question = s.appendMessage(user("a secret question"));
		s.appendMessage(assistant("answer"));
		const c = s.appendCompaction("all", undefined, "", 100, { preserveData: NATIVE_KEPT_NONE });
		await s.patchEntries([{ entryId: question, message: { content: "a redacted question" } }]);
		await s.rewriteEntries();
		await s.flush();
		const file = s.getSessionFile()!;
		await s.close();
		const text = await Bun.file(file).text();
		const fullLoads = SessionManager.transcriptLoads.full;
		const reopened = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		expect((reopened.getEntry(c) as CompactionEntry).resume).toBeUndefined();
		expect(readResumeRecord(reopened.getEntry(c) as CompactionEntry, reopened.getSessionId())).toBeUndefined();
		expect(SessionManager.transcriptLoads.full).toBe(fullLoads + 1);
		expect(reopened.isHistoryLoaded()).toBe(true);
		expect(recallQuery(reopened.readReducer(memoryTranscriptReducer, { recallTurns: 3 }).recallMessages ?? [])).toBe(
			fullRecallQuery(reopened.getEntries()),
		);
		expect(fullRecallQuery(reopened.getEntries())).toContain("a redacted question");
		expect(text).not.toContain("a secret question");
		await reopened.close();
	});
});

describe("open-time eval and stored-prompt readers", () => {
	it("historyHasEval: eval activity before a cut that keeps the newest request", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange(MODEL);
		s.appendMessage(user("run it"));
		s.appendMessage(assistant("", { call: { id: "e1", name: "eval" } }));
		s.appendMessage(toolResult("e1", "eval", "42"));
		s.appendMessage(user("next"));
		s.appendMessage(assistant("done"));
		const c = s.appendCompaction("all", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		const hasEval = (branch: readonly SessionEntry[]) =>
			branch.some(entry => entry.type === "message" && isEvalActivity(entry.message));
		expect(hasEval(v.path)).toBe(true);
		expect(readFromRecord(s, c, branchFactsReducer, undefined).evalHistory).toBe(hasEval(v.path));
	});

	it("a stored prompt behind a newer append-only record of the same digest", () => {
		const s = SessionManager.inMemory();
		const prompt = { digest: "d1", blocks: ["b"], toolNames: [], xdevNames: [], skills: [], operatorDigest: "o" };
		s.appendCustomEntry("system-prompt", prompt);
		s.appendCustomEntry("system-prompt", { ...prompt, modelKey: "anthropic/claude-sonnet-4-5" });
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		// Resident and range-based stored-prompt readers select the newest valid entry on the path for the digest.
		const stored = (branch: readonly SessionEntry[]) =>
			branch.findLast(
				entry =>
					entry.type === "custom" &&
					entry.customType === "system-prompt" &&
					(entry.data as { modelKey?: string; digest: string }).modelKey === undefined &&
					(entry.data as { digest: string }).digest === "d1",
			);
		expect(stored(v.path)).toBeDefined();
		expect(readFromRecord(s, c, promptRecordsReducer, "d1").storedPrompt).toEqual(
			storedPromptOfEntry(stored(v.path)!) ?? undefined,
		);
	});
});

describe("relay readers when a compaction keeps no entry", () => {
	it("preserves card delivery times from before the cut alongside cards in the tail", () => {
		const kinds = relayKinds("kept-none-relay-");
		const s = SessionManager.inMemory();
		s.appendMessage(user("before"));
		s.appendCustomMessageEntry(kinds.message, "before card", true, { event_id: "before" });
		const id = s.appendCompaction("native", undefined, "", 100, { preserveData: NATIVE_KEPT_NONE });
		s.appendCustomMessageEntry(kinds.message, "after card", true, { event_id: "after" });
		const v = view(s, id);
		const compaction = s.getEntry(id) as CompactionEntry;
		expect(compactionKeptStart(v.path, compaction, v.path.indexOf(compaction))).toBe(v.path.indexOf(compaction));
		const full = relayReads(kinds, v.all, v.path, Date.now(), s.getSessionId(), ["before", "after"]);
		expect(full.cardTimes.every(([, , at]) => at !== null)).toBe(true);
		expect(relayReads(kinds, v.resumed, v.resumedPath, Date.now(), s.getSessionId(), ["before", "after"])).toEqual(
			full,
		);
	});
});
