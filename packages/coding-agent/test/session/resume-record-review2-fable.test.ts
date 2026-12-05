/**
 * Second independent review of the resume record (round 2).
 *
 * Each case builds a session with the real `SessionManager`, takes the record of a compaction on the leaf's path,
 * and compares a real reader over the full session with the same reader over what a resume from that record would
 * hold: the record's copies, then every entry from the compaction's cut on (the model `resume-record.test.ts` uses).
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { type ReplicatedEntry, serializeReplicatedEntry } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import {
	findUnfinishedRecord,
	nextRetainWindow,
	persistRetainedThrough,
	persistRetainPending,
	retainedEntryId,
	toCodes,
} from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import {
	findConversationRecall,
	findPersistedRecall,
	isRecordedRecall,
	persistRecall,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { carryRulesDigest, registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { applyEntryPatches } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import {
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
	readSessionExit,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { buildResumeRecord, readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionStatsTracker, type SessionStatsTrackerHost } from "@oh-my-pi/pi-coding-agent/session/session-stats";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { lastSessionTransfer } from "@oh-my-pi/pi-coding-agent/session/session-transfer-marker";
import { applyToolResultPrunes } from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { TempDir } from "@oh-my-pi/pi-utils";

const NOW = Date.now();
const HOUR = 60 * 60 * 1000;
/** An extension's record of one peer: the newest for a peer is the one in force, until `untilMs`. */
const FOLLOW_TYPE = "review2.follow";
registerCarryRule(FOLLOW_TYPE, "newest", { key: "peer", untilField: "untilMs" });
/** An extension's ledger: every record counts until its `untilMs`. */
const LEDGER_TYPE = "review2.ledger";
registerCarryRule(LEDGER_TYPE, "all", { untilField: "untilMs" });

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const user = (text: string, at = NOW) => ({ role: "user" as const, content: text, timestamp: at });
function assistant(text = "answer", at = NOW, toolCall?: { id: string; name: string }): AssistantMessage {
	return {
		role: "assistant",
		content: toolCall
			? [{ type: "toolCall", id: toolCall.id, name: toolCall.name, arguments: {} }]
			: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: toolCall ? "toolUse" : "stop",
		timestamp: at,
		usage: {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.125 },
		},
	};
}
function todoResult(toolCallId: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "todo",
		content: [{ type: "text", text: "todo done" }],
		isError: false,
		details: { op: "replace", phases: [{ name: "work", tasks: [] }] },
		timestamp: NOW,
	};
}
/** A native Anthropic compaction that summarized every entry: it keeps none (`firstKeptEntryId: ""`). */
const NATIVE_KEPT_NONE = { anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true } };

/** What a resume from the record of `compactionId` holds, beside the full session: the model of resume-record.test.ts. */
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
	applyToolResultPrunes(resumed);
	applyEntryPatches(resumed);
	const onPath = new Set([
		...record.carried.filter(carried => carried.onPath).map(carried => carried.entry.id),
		...path.slice(pathCut).map(entry => entry.id),
	]);
	const resumedPath = resumed.filter(entry => onPath.has(entry.id));
	return { all, path, record, compaction, pathCut, fileCut, resumed, resumedPath };
}

/** The model context of `path`, each entry linked to the one before it, as a resume links the copies before the cut. */
function context(path: readonly SessionEntry[]) {
	const linked = path.map((entry, index) => ({ ...entry, parentId: index ? path[index - 1]!.id : null }));
	return buildSessionContext(linked, linked.at(-1)!.id);
}

/** The record of `compaction` built from every entry before it, with no previous record to build on. */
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

const texts = (entries: readonly { role: string; content?: unknown }[]) =>
	entries.map(message => `${message.role}:${JSON.stringify(message.content)}`);

describe("resume record, second review: the model context", () => {
	it("keeps the turns after a native Anthropic compaction's replay-through entry (firstKeptEntryId '')", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("first request"));
		const through = s.appendMessage(assistant("covered by the native summary"));
		// Turns appended while the speculative compaction ran: the summary does not cover them, the context replays them.
		s.appendMessage(user("appended while the compaction ran"));
		s.appendMessage(assistant("answer the summary does not cover"));
		const c = s.appendCompaction("native summary", undefined, "", 100, {
			providerReplayThroughEntryId: through,
			preserveData: NATIVE_KEPT_NONE,
		});
		const v = view(s, c);
		expect(texts(context(v.path).messages)).toContain('user:"appended while the compaction ran"');
		expect(texts(context(v.resumedPath).messages)).toEqual(texts(context(v.path).messages));
	});
});

describe("resume record, second review: a compaction that keeps no entry, resumed before the next turn", () => {
	it("appends no interrupted-turn abort record for a turn that ended before the compaction", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("first request"));
		s.appendMessage(assistant("", NOW, { id: "call-1", name: "todo" }));
		s.appendMessage(todoResult("call-1"));
		s.appendMessage(assistant("the final answer of the turn"));
		const c = s.appendCompaction("native summary", undefined, "", 100, { preserveData: NATIVE_KEPT_NONE });
		// The process is stopped while idle (a pod restart): an exit that is not `normal`.
		s.appendCustomEntry("session_exit", {
			reason: "SIGTERM",
			kind: "signal",
			recordedAt: new Date(NOW).toISOString(),
		});
		const v = view(s, c);
		const model = { api: "anthropic-messages" as const, provider: "anthropic", model: "claude-sonnet-4-5" };
		// sdk.ts: the open appends what this returns to the session before it builds the first request.
		expect(createInterruptedTurnAbortMessage(v.path, model)).toBeUndefined();
		expect(createInterruptedTurnAbortMessage(v.resumedPath, model)).toBeUndefined();
		expect(hasRestorableTurn(v.resumedPath)).toBe(hasRestorableTurn(v.path));
	});

	it("restores the recorded memory recall", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		persistRecall(s, "memory", { text: "the recall the first request sent", memories: [] });
		s.appendMessage(user("first request"));
		s.appendMessage(assistant());
		const c = s.appendCompaction("native summary", undefined, "", 100, { preserveData: NATIVE_KEPT_NONE });
		const v = view(s, c);
		expect(findPersistedRecall({ getBranch: () => [...v.path] }, "memory")).toEqual({
			text: "the recall the first request sent",
			memories: [],
		});
		expect(findPersistedRecall({ getBranch: () => [...v.resumedPath] }, "memory")).toEqual(
			findPersistedRecall({ getBranch: () => [...v.path] }, "memory"),
		);
		expect(findConversationRecall(v.resumedPath, () => "memory")).toEqual(
			findConversationRecall(v.path, () => "memory"),
		);
	});
});

describe("resume record, second review: Hindsight's readers", () => {
	it("keeps the entry that a marker after the cut names before the cut", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("turn one"));
		const retained = s.appendMessage(assistant("the last entry the retain sent"));
		const keptFirst = s.appendMessage(user("turn two, started while the retain ran"));
		// The retain of turn one ends now: its marker lies after the compaction's cut and names an entry before it.
		persistRetainedThrough(s, "bank", retained, NOW);
		s.appendMessage(assistant("answer two"));
		const c = s.appendCompaction("one", undefined, keptFirst, 100);
		const v = view(s, c);
		expect(retainedEntryId(v.all, "bank")).toBe(retained);
		expect(retainedEntryId(v.resumed, "bank")).toBe(retainedEntryId(v.all, "bank"));
	});

	it("builds the same record on the previous one as from every entry when a later marker names an older entry", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("turn one"));
		const retained = s.appendMessage(assistant("the last entry the retain sent"));
		const keptFirst = s.appendMessage(user("turn two"));
		persistRetainedThrough(s, "bank", retained, NOW);
		s.appendCompaction("one", undefined, keptFirst, 100);
		const keptSecond = s.appendMessage(assistant("answer two"));
		const c2 = s.getEntry(s.appendCompaction("two", undefined, keptSecond, 100)) as CompactionEntry;
		const anew = builtAnew(s, c2)!;
		expect(anew.carried.map(carried => carried.entry.id)).toContain(retained);
		expect(c2.resume!.carried.map(carried => carried.entry.id)).toEqual(
			anew.carried.map(carried => carried.entry.id),
		);
	});

	it("keeps the window of an unfinished retain record written after the previous record's cut", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const first = s.appendMessage(user("turn one"));
		const last = s.appendMessage(assistant("answer one"));
		const keptFirst = s.appendMessage(user("turn two"));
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
		s.appendCompaction("one", undefined, keptFirst, 100);
		const keptSecond = s.appendMessage(assistant("answer two"));
		const c2 = s.appendCompaction("two", undefined, keptSecond, 100);
		const v = view(s, c2);
		expect(findUnfinishedRecord(v.all, "bank")).toBeDefined();
		expect(findUnfinishedRecord(v.resumed, "bank")?.data).toEqual(findUnfinishedRecord(v.all, "bank")?.data);
	});

	it("sends the turns between the retained position and the cut in the next retain window", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("turn one"));
		const retained = s.appendMessage(assistant("answer one"));
		persistRetainedThrough(s, "bank", retained, NOW);
		// Not retained yet (`hindsight.retainEveryNTurns` above 1), and before the compaction's cut.
		s.appendMessage(user("turn two, not retained yet"));
		s.appendMessage(assistant("answer two, not retained yet"));
		const kept = s.appendMessage(user("turn three"));
		const c = s.appendCompaction("one", undefined, kept, 100);
		const v = view(s, c);
		const window = (entries: readonly SessionEntry[]) =>
			nextRetainWindow(entries, "bank", { everyNTurns: 3, overlapTurns: 0 })?.messages.map(m => m.content);
		expect(window(v.all)).toEqual(["turn two, not retained yet", "answer two, not retained yet", "turn three"]);
		expect(window(v.resumed)).toEqual(window(v.all));
	});

	it("keeps an older valid marker when a newer one of its scope is one no reader takes", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const retained = s.appendMessage(user("turn one"));
		persistRetainedThrough(s, "bank", retained, NOW);
		const later = s.appendMessage(assistant());
		// A record of another format version: `markerOf` passes over it, and the older marker still gives the position.
		s.appendCustomEntry("hindsight_retain", { version: 2, scope: "bank", lastEntryId: later });
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		expect(retainedEntryId(v.all, "bank")).toBe(retained);
		expect(retainedEntryId(v.resumed, "bank")).toBe(retainedEntryId(v.all, "bank"));
	});
});

describe("resume record, second review: readers that take the newest valid record", () => {
	it("keeps an older valid session-transfer marker behind a newer one no reader takes", () => {
		const s = SessionManager.inMemory();
		s.appendCustomMessageEntry("session-transfer", "left", true, { kind: "departed", to: "host-b" });
		// The shape resume-record.test.ts writes for this type: `sessionTransferDetails` reads it as no marker.
		s.appendCustomMessageEntry("session-transfer", "moved", true, { kind: "arrived", from: "host-1" });
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		expect(lastSessionTransfer(v.all)).toEqual({ kind: "departed", to: "host-b" });
		expect(lastSessionTransfer(v.resumed)).toEqual(lastSessionTransfer(v.all));
	});

	it("keeps an older valid exit record behind a newer one no reader takes", () => {
		const s = SessionManager.inMemory();
		s.appendCustomEntry("session_exit", {
			reason: "SIGTERM",
			kind: "signal",
			recordedAt: new Date(NOW).toISOString(),
		});
		s.appendCustomEntry("session_exit", { reason: "later build", kind: "a-kind-a-later-build-writes" });
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		const newestExit = (path: readonly SessionEntry[]) => path.map(readSessionExit).findLast(exit => exit)?.kind;
		expect(newestExit(v.path)).toBe("signal");
		expect(newestExit(v.resumedPath)).toBe(newestExit(v.path));
	});

	it("still finds an older recall of the scope by its text, as the stored prompt's restore asks", () => {
		const s = SessionManager.inMemory();
		persistRecall(s, "memory", { text: "the recall the stored prompt ends with", memories: [] });
		s.appendMessage(user("first request"));
		persistRecall(s, "memory", { text: "a later recall of the same scope", memories: [] });
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		// session-tools.ts `#restoreStoredPrompt`: a stored prompt whose last block is a recorded recall is not restored.
		expect(isRecordedRecall(v.path, "the recall the stored prompt ends with")).toBe(true);
		expect(isRecordedRecall(v.resumedPath, "the recall the stored prompt ends with")).toBe(
			isRecordedRecall(v.path, "the recall the stored prompt ends with"),
		);
	});

	it("gives a hidden recall after the cut to the scope of the recall it repeats before the cut", () => {
		const s = SessionManager.inMemory();
		persistRecall(s, "bank-b", { text: "a recall of bank b", memories: [] });
		s.appendMessage(user("first request"));
		// A newer recall of the same scope: the record keeps this one, and not the one above.
		persistRecall(s, "bank-b", { text: "a later recall of bank b", memories: [] });
		const kept = s.appendMessage(user("kept"));
		// Delivered as a hidden message after the cut: `hiddenRecallOf` finds its scope by the recall with its text.
		s.appendCustomMessageEntry("memory-recall", "a recall of bank b", false);
		s.appendMessage(assistant());
		const c = s.appendCompaction("one", undefined, kept, 100);
		const v = view(s, c);
		// A session whose backend now reads bank a: bank b's recall is not its conversation's.
		expect(findConversationRecall(v.path, () => "bank-a")).toBeUndefined();
		expect(findConversationRecall(v.resumedPath, () => "bank-a")).toEqual(
			findConversationRecall(v.path, () => "bank-a"),
		);
	});
});

describe("resume record, second review: totals", () => {
	it("counts a side call's usage that lies right before the first kept entry in the active window's tokens", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("turn one"));
		const answer = s.appendMessage(assistant("answer one"));
		// A title or other side call recorded after the turn's answer, before the next turn starts.
		s.appendModelUsage(
			{
				purpose: "title",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "m",
				usage: {
					input: 700,
					output: 70,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 770,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
				},
				stopReason: "stop",
			},
			{ sessionId: s.getSessionId(), parentId: answer },
		);
		const kept = s.appendMessage(user("turn two"));
		const c = s.appendCompaction("one", undefined, kept, 100);
		const v = view(s, c);
		// `getTokenTotals` reads the agent's messages and the branch alone of its host.
		const totals = (path: readonly SessionEntry[]) =>
			new SessionStatsTracker({
				agent: { state: { messages: [] } },
				sessionManager: { getBranchView: () => path },
			} as unknown as SessionStatsTrackerHost).getTokenTotals();
		expect(totals(v.path).total).toBe(770);
		expect(totals(v.resumedPath)).toEqual(totals(v.path));
	});
});

describe("resume record, second review: extension rules", () => {
	/** An extension's reader: the newest record of each peer, in force while its `untilMs` is later than now. */
	function followsInForce(entries: readonly SessionEntry[]): string[] {
		const newest = new Map<string, number>();
		for (const entry of entries) {
			if (entry.type !== "custom" || entry.customType !== FOLLOW_TYPE) continue;
			const data = entry.data as { peer: string; untilMs: number };
			newest.set(data.peer, data.untilMs);
		}
		return [...newest].filter(([, untilMs]) => untilMs > Date.now()).map(([peer]) => peer);
	}

	it("does not put back in force a record that a newer record of its key ended", () => {
		const s = SessionManager.inMemory();
		s.appendCustomEntry(FOLLOW_TYPE, { peer: "a", untilMs: NOW + HOUR });
		// The follow is ended: the newest record of the peer is out of force.
		s.appendCustomEntry(FOLLOW_TYPE, { peer: "a", untilMs: NOW - 1 });
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		expect(followsInForce(v.all)).toEqual([]);
		expect(followsInForce(v.resumed)).toEqual(followsInForce(v.all));
	});

	it("gives no reader a record that was built under other rules than the ones declared now", () => {
		const kind = "review2.rule-change";
		registerCarryRule(kind, "newest");
		const s = SessionManager.inMemory();
		s.appendCustomEntry(kind, { value: 1 });
		s.appendCustomEntry(kind, { value: 2 });
		const c = s.getEntry(s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100)) as CompactionEntry;
		// A later version of the extension reads every record of the type, and declares it so.
		registerCarryRule(kind, "all");
		const record = readResumeRecord(c, s.getSessionId());
		const read = (entries: readonly SessionEntry[]) =>
			entries.filter(entry => entry.type === "custom" && entry.customType === kind).length;
		expect(read(s.getEntries())).toBe(2);
		expect(record === undefined || record.rules === carryRulesDigest()).toBe(true);
	});
});

describe("resume record, second review: replication", () => {
	it("sends a collab guest no copy of an entry the host does not replicate", () => {
		const s = SessionManager.inMemory();
		// `custom` entries are extension and runtime state: the host sends guests none but the context notebook.
		s.appendCustomEntry("review2.extension-state", { secret: "state-the-host-keeps-from-guests" });
		s.appendSessionInit({ systemPrompt: ["the-host's-system-prompt"], task: "task", tools: ["read"] });
		const c = s.getEntry(s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100)) as CompactionEntry;
		// collab/host.ts sends each wire entry, a compaction among them, as this JSON.
		const sent = serializeReplicatedEntry(c as ReplicatedEntry).json;
		expect(sent).not.toContain("state-the-host-keeps-from-guests");
		expect(sent).not.toContain("the-host's-system-prompt");
	});
});

describe("resume record, second review: a full rewrite after the compaction", () => {
	it("reads the patched entry in full without using the stale record", async () => {
		using dir = TempDir.createSync("@omp-resume-record-review2-");
		const storage = new FileSessionStorage();
		const s = SessionManager.create(dir.path(), dir.path(), storage, { suppressBreadcrumb: true });
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		const note = s.appendCustomMessageEntry("review2.note", "old content", true);
		s.appendMessage(user("turn one"));
		s.appendMessage(assistant());
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		await s.patchEntries([{ entryId: note, entry: { content: "patched" } }]);
		// A full rewrite writes the patch into the entry's line and empties the patch record (`withoutEntryPatches`).
		await s.rewriteEntries();
		await s.flush();
		const file = s.getSessionFile()!;
		await s.close();
		const fullLoads = SessionManager.transcriptLoads.full;
		const reopened = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		// Spec version 7: a patch before the cut invalidates its record, so the next open reads in full.
		expect(readResumeRecord(reopened.getEntry(c) as CompactionEntry, reopened.getSessionId())).toBeUndefined();
		expect(SessionManager.transcriptLoads.full).toBe(fullLoads + 1);
		expect(reopened.isHistoryLoaded()).toBe(true);
		const content = (entries: readonly SessionEntry[]) => {
			const entry = entries.find(candidate => candidate.id === note);
			return entry?.type === "custom_message" ? entry.content : undefined;
		};
		expect(content(reopened.getEntries())).toBe("patched");
		await reopened.close();
	});
});

describe("resume record, second review: what holds", () => {
	it("gives a reader of running records the same when their end passes between the compaction and the resume", () => {
		const s = SessionManager.inMemory();
		s.appendCustomEntry(LEDGER_TYPE, { id: "over at the compaction", untilMs: NOW - HOUR });
		s.appendCustomEntry(LEDGER_TYPE, { id: "over by the resume", untilMs: NOW + HOUR });
		s.appendCustomEntry(LEDGER_TYPE, { id: "running at the resume", untilMs: NOW + 3 * HOUR });
		s.appendCustomEntry("model-cooldown", { route: "anthropic/over-by-the-resume", untilMs: NOW + HOUR });
		s.appendCustomEntry("model-cooldown", { route: "anthropic/running", untilMs: NOW + 3 * HOUR });
		const c = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		const v = view(s, c);
		const runningAt = (entries: readonly SessionEntry[], now: number) =>
			entries.flatMap(entry => {
				if (entry.type !== "custom" || (entry.customType !== LEDGER_TYPE && entry.customType !== "model-cooldown"))
					return [];
				const data = entry.data as { untilMs: number };
				return data.untilMs > now ? [entry.id] : [];
			});
		for (const now of [NOW, NOW + 2 * HOUR, NOW + 4 * HOUR]) {
			expect(runningAt(v.resumed, now)).toEqual(runningAt(v.all, now));
		}
	});

	it("refuses the source's records in a fork, and a fork's next record is built from every entry", async () => {
		using dir = TempDir.createSync("@omp-resume-record-review2-");
		const storage = new FileSessionStorage();
		const s = SessionManager.create(dir.path(), dir.path(), storage, { suppressBreadcrumb: true });
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendCustomEntry("review2.state", { n: 1 });
		s.appendMessage(user("turn one"));
		s.appendMessage(assistant());
		const c1 = s.appendCompaction("one", undefined, s.appendMessage(user("kept")), 100);
		await s.flush();
		const file = s.getSessionFile()!;
		await s.close();

		const forkDir = path.join(dir.path(), "fork");
		const fork = await SessionManager.forkFrom(file, dir.path(), forkDir, storage, { suppressBreadcrumb: true });
		const copied = fork.getEntry(c1) as CompactionEntry;
		expect(copied.resume?.sessionId).not.toBe(fork.getSessionId());
		expect(readResumeRecord(copied, fork.getSessionId())).toBeUndefined();
		fork.appendMessage(assistant("in the fork"));
		const c2 = fork.getEntry(
			fork.appendCompaction("two", undefined, fork.appendMessage(user("kept two")), 100),
		) as CompactionEntry;
		expect(c2.resume!.sessionId).toBe(fork.getSessionId());
		expect(c2.resume!.carried.map(carried => carried.entry.id)).toEqual(
			builtAnew(fork, c2)!.carried.map(carried => carried.entry.id),
		);
		expect(c2.resume!.entryCount).toBe(builtAnew(fork, c2)!.entryCount);
		await fork.close();

		const cheap = await SessionManager.forkFrom(file, dir.path(), path.join(dir.path(), "cheap"), storage, {
			suppressBreadcrumb: true,
			resetInheritedCost: true,
		});
		expect((cheap.getEntry(c1) as CompactionEntry).resume).toBeUndefined();
		await cheap.close();
	});
});

/** Writes `session` whole, and as the record of `compactionId` plus the entries from its cut on, as resume-record.test.ts does. */
async function writeOpenedFiles(root: string, session: SessionManager, compactionId: string) {
	const v = view(session, compactionId);
	const lines = (entries: readonly object[]) =>
		[session.getHeader(), ...entries].map(entry => `${JSON.stringify(entry)}\n`).join("");
	const carried: SessionEntry[] = [];
	let lastOnPath: string | null = null;
	for (const item of v.record.carried) {
		carried.push(item.onPath ? { ...item.entry, parentId: lastOnPath } : item.entry);
		if (item.onPath) lastOnPath = item.entry.id;
	}
	const cutId = v.path[v.pathCut]!.id;
	const tail = v.all.slice(v.fileCut).map(entry => (entry.id === cutId ? { ...entry, parentId: lastOnPath } : entry));
	const full = path.join(root, "full", "session.jsonl");
	const partial = path.join(root, "partial", "session.jsonl");
	await Bun.write(full, lines(v.all));
	await Bun.write(partial, lines([...carried, ...tail]));
	return { full, partial };
}

/** Runs the member's `resume-record-open-probe.ts` on `file` in a process of its own, as resume-record.test.ts does. */
async function openProbe(file: string): Promise<{ context: { messages: { role: string; content?: unknown }[] } }> {
	const home = path.join(path.dirname(file), "home");
	const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "resume-record-open-probe.ts"), file], {
		cwd: path.join(import.meta.dir, "../../../.."),
		env: {
			PATH: process.env.PATH ?? "",
			HOME: home,
			TMPDIR: path.dirname(file),
			PI_CODING_AGENT_DIR: path.join(home, "agent"),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout.trim().split("\n").at(-1)!);
}

describe("resume record, second review: the member's own open probe", () => {
	it("gives the same model context for a native compaction with a replay-through entry", async () => {
		using dir = TempDir.createSync("@omp-resume-record-review2-");
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/claude-sonnet-4-5");
		s.appendMessage(user("first request"));
		const through = s.appendMessage(assistant("covered by the native summary"));
		s.appendMessage(user("appended while the compaction ran"));
		s.appendMessage(assistant("answer the summary does not cover"));
		const c = s.appendCompaction("native summary", undefined, "", 100, {
			providerReplayThroughEntryId: through,
			preserveData: NATIVE_KEPT_NONE,
		});
		const { full, partial } = await writeOpenedFiles(dir.path(), s, c);
		const whole = await openProbe(full);
		const resumed = await openProbe(partial);
		expect(texts(whole.context.messages)).toContain('user:"appended while the compaction ran"');
		expect(texts(resumed.context.messages)).toEqual(texts(whole.context.messages));
	}, 120_000);
});
