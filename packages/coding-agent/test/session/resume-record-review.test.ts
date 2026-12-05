import { describe, expect, it } from "bun:test";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	buildResumeRecord,
	addEntryUsage,
	emptyUsageStatistics,
	readResumeRecord,
	readResumeIdSet,
} from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { applyEntryPatches } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { applyToolResultPrunes } from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { getContextNotes } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import { readModelMentions } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import { getLatestTodoPhasesFromEntries } from "@oh-my-pi/pi-coding-agent/tools/todo";
import {
	findConversationRecall,
	findDeliveredRecallChanges,
	findPersistedRecall,
	persistRecall,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import {
	findUnfinishedRecord,
	persistRetainPending,
	persistRetainedThrough,
	retainedEntryId,
	toCodes,
} from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { SessionStoreMasker } from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import { readModelCandidatesEntry } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { promptDigestOfEntry } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { createTodoHudStateData, getTodoHudVisibility } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { maskSessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entry-mask";

const NOW = 1_800_000_000_000;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const user = (text: string) => ({ role: "user" as const, content: text, timestamp: NOW });
function assistant(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "answer" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "m",
		stopReason: "stop",
		timestamp: NOW,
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
function compact(session: SessionManager) {
	const kept = session.appendMessage(user("kept request"));
	return session.appendCompaction("summary", undefined, kept, 100);
}
function view(session: SessionManager, compactionId: string) {
	const all = session.getEntries();
	const path = session.getBranch();
	const c = session.getEntry(compactionId) as CompactionEntry;
	const cut = compactionKeptStart(path, c, path.indexOf(c));
	const fileCut = all.indexOf(path[cut]!);
	const r = c.resume!;
	expect(r).toBeDefined();
	const resumed = clone([...r.carried.map(x => x.entry), ...all.slice(fileCut)]);
	applyToolResultPrunes(resumed);
	applyEntryPatches(resumed);
	const onPath = new Set([...r.carried.filter(x => x.onPath).map(x => x.entry.id), ...path.slice(cut).map(x => x.id)]);
	const partialPath = resumed.filter(x => onPath.has(x.id));
	return { all, path, resumed, partialPath, r, fileCut };
}
function context(path: SessionEntry[]) {
	const linked = path.map((entry, i) => ({ ...entry, parentId: i ? path[i - 1]!.id : null }));
	return buildSessionContext(linked, linked.at(-1)!.id);
}

describe("independent resume-record equivalence review", () => {
	it("keeps an extension's unregistered custom_message for its session_start reader", () => {
		const s = SessionManager.inMemory();
		s.appendCustomMessageEntry("review.extension-state", "notification", false, { cursor: 42 });
		const v = view(s, compact(s));
		const read = (entries: SessionEntry[]) =>
			entries.filter(e => e.type === "custom_message" && e.customType === "review.extension-state");
		expect(read(v.resumed)).toEqual(read(v.all));
	});

	it("preserves a memory recall delivered as a hidden message", () => {
		const s = SessionManager.inMemory();
		persistRecall(s, "memory", { text: "old system recall", memories: [] });
		s.appendMessage(user("first prompt"));
		s.appendCustomMessageEntry("memory-recall", "new hidden recall", false);
		const v = view(s, compact(s));
		expect(findConversationRecall(v.partialPath, () => "memory")).toEqual(
			findConversationRecall(v.path, () => "memory"),
		);
	});

	it("preserves every delivered memory change report since the last recall", () => {
		const s = SessionManager.inMemory();
		persistRecall(s, "memory", { text: "recall", memories: [] });
		s.appendMessage(user("first prompt"));
		s.appendCustomMessageEntry("memory-recall-changes", "first change", false, { scope: "memory", memories: [] });
		s.appendCustomMessageEntry("memory-recall-changes", "second change", false, { scope: "memory", memories: [] });
		const v = view(s, compact(s));
		expect(findDeliveredRecallChanges(v.partialPath, () => "memory")).toEqual(
			findDeliveredRecallChanges(v.path, () => "memory"),
		);
	});

	it("keeps the target of an unfinished memory retain record before the cut", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/m");
		const last = s.appendMessage(user("unsent memory window"));
		persistRetainPending(s, {
			version: 1,
			scopeCodes: toCodes("memory"),
			firstEntryCodes: toCodes(last),
			lastEntryCodes: toCodes(last),
			transcriptParts: ["window"],
			documentTime: NOW,
			sourceTime: NOW,
			sessionIdCodes: toCodes(s.getSessionId()),
		});
		const v = view(s, compact(s));
		const full = findUnfinishedRecord(v.all, "memory");
		expect(full).toBeDefined();
		expect(findUnfinishedRecord(v.resumed, "memory")?.data).toEqual(full?.data);
	});

	it("keeps the id that an existing memory position names before the cut", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/m");
		const last = s.appendMessage(user("already retained"));
		persistRetainedThrough(s, "memory", last, NOW);
		const v = view(s, compact(s));
		expect(retainedEntryId(v.resumed, "memory")).toBe(retainedEntryId(v.all, "memory"));
	});

	it("keeps an older valid memory record when a newer malformed record is ignored", () => {
		const s = SessionManager.inMemory();
		persistRecall(s, "memory", { text: "valid recall", memories: [] });
		s.appendMessage(user("first prompt"));
		s.appendCustomEntry("memory_recall", { version: 99, scope: "memory", text: "bad", memories: [] });
		const v = view(s, compact(s));
		expect(findPersistedRecall({ getBranch: () => v.partialPath }, "memory")).toEqual(
			findPersistedRecall({ getBranch: () => v.path }, "memory"),
		);
	});

	it("preserves structural fields when a compaction record is persisted with store masking", () => {
		const s = SessionManager.inMemory();
		const provider = "synthetic-provider-value-4821";
		s.appendCredentialPin(provider, "account-hash");
		const c = s.getEntry(compact(s)) as CompactionEntry;
		const mask = new SessionStoreMasker({
			env: () => ({ SERVICE_API_KEY: provider }),
			agentDir: process.env.HOME!,
		}).snapshot(process.cwd());
		const stored = maskSessionEntry(clone(c), mask);
		const carried = stored.resume!.carried.find(x => x.entry.type === "credential_pin")!;
		const full = maskSessionEntry(clone(s.getEntries().find(e => e.type === "credential_pin")!), mask);
		expect(carried.entry).toEqual(full);
	});

	it("composes the same record from a previous snapshot after a new carry rule is declared", () => {
		const kind = "review.rule-change";
		registerCarryRule(kind, "newest-on-path");
		const s = SessionManager.inMemory();
		s.appendCustomEntry(kind, { value: 1 });
		s.appendCustomEntry(kind, { value: 2 });
		compact(s);
		registerCarryRule(kind, "all");
		const c2 = s.getEntry(compact(s)) as CompactionEntry;
		const full = s
			.getEntries()
			.slice(0, -1)
			.map(e => (e.type === "compaction" ? { ...e, resume: undefined } : e));
		const byId = new Map(full.map(e => [e.id, e]));
		const anew = buildResumeRecord({
			sessionId: s.getSessionId(),
			entries: full,
			path: s.getBranch(c2.parentId!).map(e => byId.get(e.id)!),
			compaction: c2,
			copy: clone,
		});
		expect(c2.resume).toEqual(anew);
	});

	it("carries both pins, cumulative mentions and TTSR, valid context notes, and a cleared todo", () => {
		const s = SessionManager.inMemory();
		s.appendCredentialPin("anthropic", "a");
		s.appendCredentialPin("openai", "b");
		s.appendTtsrInjection(["rule-a"]);
		s.appendTtsrInjection(["rule-b"]);
		s.appendCustomEntry("model_mention", { agent: "m1", selector: "anthropic/a", name: "A" });
		s.appendCustomEntry("model_mention", { agent: "m2", selector: "openai/b", name: "B" });
		s.appendCustomEntry("experimental_context_notes", { version: 1, text: "valid notes" });
		s.appendCustomEntry("experimental_context_notes", { version: 99, text: "bad notes" });
		s.appendCustomEntry("user_todo_edit", { phases: [{ name: "old", tasks: [] }] });
		s.appendCustomEntry("user_todo_edit", { phases: [] });
		const v = view(s, compact(s));
		expect(v.r.carried.filter(x => x.entry.type === "credential_pin")).toHaveLength(2);
		expect(context(v.partialPath)).toEqual(context(v.path));
		expect(readModelMentions(v.partialPath)).toEqual(readModelMentions(v.path));
		expect(getContextNotes(v.partialPath)).toEqual(getContextNotes(v.path));
		expect(getLatestTodoPhasesFromEntries(v.partialPath)).toEqual(getLatestTodoPhasesFromEntries(v.path));
	});

	it("preserves off-path usage, running cooldowns and newest-anywhere fallbacks through repeated compaction", () => {
		const s = SessionManager.inMemory();
		const root = s.appendMessage(user("root"));
		s.appendMessage(assistant());
		const tip = s.getLeafId()!;
		s.branch(root);
		s.appendMessage(assistant());
		const fallback = s.appendCustomEntry("provider-fallbacks", { version: 1, fallbacks: [] });
		const running = s.appendCustomEntry("model-cooldown", { route: "anthropic/m", untilMs: Date.now() + 60_000 });
		const expired = s.appendCustomEntry("model-cooldown", { route: "anthropic/old", untilMs: Date.now() - 60_000 });
		s.branch(tip);
		compact(s);
		const v = view(s, compact(s));
		const totals = emptyUsageStatistics();
		for (const entry of v.all.slice(0, v.fileCut)) addEntryUsage(totals, entry);
		expect(v.r.usage).toEqual(totals);
		expect(v.r.usage.cost).toBe(0.25);
		expect(v.r.carried.find(x => x.entry.id === fallback)?.onPath).toBe(false);
		expect(v.r.carried.find(x => x.entry.id === running)?.onPath).toBe(false);
		expect(v.r.carried.some(x => x.entry.id === expired)).toBe(false);
	});

	it("replays tail prune and patch records onto carried targets before the cut", async () => {
		const s = SessionManager.inMemory();
		s.appendMessage(user("start"));
		const todo = s.appendMessage({
			role: "toolResult",
			toolName: "todo",
			toolCallId: "todo",
			content: [{ type: "text", text: "old result" }],
			details: { phases: [] },
			isError: false,
			timestamp: NOW,
		});
		const note = s.appendCustomMessageEntry("session-transfer", "old content", false, { kind: "arrived" });
		const c = compact(s);
		s.appendCustomEntry("tool_result_prune", { results: [{ entryId: todo, notice: "pruned", prunedAt: NOW }] });
		await s.patchEntries([{ entryId: note, entry: { content: "patched" } }]);
		const v = view(s, c);
		const full = clone(v.all);
		applyToolResultPrunes(full);
		applyEntryPatches(full);
		expect(v.resumed.find(e => e.id === todo)).toEqual(full.find(e => e.id === todo));
		expect(v.resumed.find(e => e.id === note)).toEqual(full.find(e => e.id === note));
	});
	it("keeps the active branch's model candidates when a sibling has a newer list", () => {
		const s = SessionManager.inMemory();
		const root = s.appendMessage(user("root"));
		s.appendCustomEntry("model-candidates", {
			role: "default",
			primary: "anthropic/main",
			chain: ["anthropic/main"],
			tail: [],
		});
		const tip = s.getLeafId()!;
		s.branch(root);
		s.appendCustomEntry("model-candidates", {
			role: "default",
			primary: "openai/side",
			chain: ["openai/side"],
			tail: [],
		});
		s.branch(tip);
		const v = view(s, compact(s));
		expect(readModelCandidatesEntry(v.partialPath)).toEqual(readModelCandidatesEntry(v.path));
	});

	it("keeps the prompt transition that bounds a recorded settings hold", () => {
		const s = SessionManager.inMemory();
		s.appendCustomEntry("system-prompt-hold", { digest: "current-prompt", since: 100 });
		s.appendCustomEntry("system-prompt-digest", "other-prompt");
		s.appendCustomEntry("system-prompt-hold", { digest: "current-prompt", since: 200 });
		s.appendCustomEntry("system-prompt-digest", "current-prompt");
		const v = view(s, compact(s));
		// The boundary and minimum-time folds from SessionTools.#recordedHold.
		const holdSince = (branch: SessionEntry[], entries: SessionEntry[]) => {
			const other = branch.findLastIndex(entry => {
				const digest = promptDigestOfEntry(entry);
				return digest !== null && digest !== "current-prompt";
			});
			let since: number | undefined;
			for (let i = other < 0 ? 0 : entries.indexOf(branch[other]!) + 1; i < entries.length; i++) {
				const e = entries[i]!;
				if (e.type !== "custom" || e.customType !== "system-prompt-hold") continue;
				const data = e.data;
				if (
					data &&
					typeof data === "object" &&
					"digest" in data &&
					data.digest === "current-prompt" &&
					"since" in data &&
					typeof data.since === "number"
				) {
					since = Math.min(data.since, since ?? data.since);
				}
			}
			return since;
		};
		expect(holdSince(v.path, v.all)).toBe(200);
		expect(holdSince(v.partialPath, v.resumed)).toBe(holdSince(v.path, v.all));
	});

	it("retains an earlier applicable HUD choice when a later record has a different target", () => {
		const s = SessionManager.inMemory();
		const phases = [{ name: "work", tasks: [] }];
		const oldPhases = [{ name: "older", tasks: [] }];
		s.appendCustomEntry("user_todo_edit", { phases: oldPhases });
		const lateChoice = createTodoHudStateData(s.getBranch(), oldPhases, "revealed");
		s.appendCustomEntry("user_todo_edit", { phases });
		s.appendCustomEntry("todo_hud_state", createTodoHudStateData(s.getBranch(), phases, "dismissed"));
		s.appendCustomEntry("todo_hud_state", lateChoice);
		const v = view(s, compact(s));
		expect(getTodoHudVisibility(v.partialPath, phases)).toBe(getTodoHudVisibility(v.path, phases));
	});
	it("rejects an unreadable id filter instead of claiming an older id is free", () => {
		const s = SessionManager.inMemory();
		const older = s.appendMessage(user("older entry"));
		const c = clone(s.getEntry(compact(s)) as CompactionEntry);
		c.resume!.ids!.filters[0]!.bits = "";
		const r = readResumeRecord(c);
		expect(r === undefined || readResumeIdSet(r.ids!)(older)).toBe(true);
	});

	it("rejects invalid derived counts instead of composing them into a new record", () => {
		const s = SessionManager.inMemory();
		s.appendMessage(user("older entry"));
		const c1 = s.getEntry(compact(s)) as CompactionEntry;
		c1.resume!.entryCount = -1;
		const c2 = s.getEntry(compact(s)) as CompactionEntry;
		const v = view(s, c2.id);
		expect(c2.resume!.entryCount).toBe(v.fileCut);
	});
});
