import { describe, expect, it } from "bun:test";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	findConversationRecall,
	findDeliveredRecallChanges,
	findPersistedRecall,
	persistRecall,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import {
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { isRecordedRecall } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { lastSessionTransfer } from "@oh-my-pi/pi-coding-agent/session/session-transfer-marker";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";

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

/** The record of `compactionId` plus every entry from its cut on, as a resume reads them, beside the full read. */
function view(session: SessionManager, compactionId: string) {
	const all = session.getEntries();
	const path = session.getBranch();
	const c = session.getEntry(compactionId) as CompactionEntry;
	const cut = compactionKeptStart(path, c, path.indexOf(c));
	const fileCut = all.indexOf(path[cut]!);
	const r = c.resume!;
	expect(r).toBeDefined();
	const resumed = clone([...r.carried.map(x => x.entry), ...all.slice(fileCut)]);
	const onPath = new Set([...r.carried.filter(x => x.onPath).map(x => x.entry.id), ...path.slice(cut).map(x => x.id)]);
	const partialPath = resumed.filter(x => onPath.has(x.id));
	return { all, path, resumed, partialPath, r, fileCut };
}

describe("resume record, round 2 review", () => {
	it("keeps the turn after a memory recall when the compaction keeps no entry", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/m");
		persistRecall(s, "memory", { text: "the recall", memories: [] });
		s.appendMessage(user("first prompt"));
		s.appendMessage(assistant());
		// An Anthropic native compaction that summarizes everything keeps no entry: its cut is the compaction itself.
		const c = s.appendCompaction("summary", undefined, "", 100);
		const v = view(s, c);
		const full = findPersistedRecall({ getBranch: () => v.path }, "memory");
		expect(full).toEqual({ text: "the recall", memories: [] });
		expect(findPersistedRecall({ getBranch: () => v.partialPath }, "memory")).toEqual(full);
	});

	it("keeps the recall the conversation carries when the compaction keeps no entry", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/m");
		persistRecall(s, "memory", { text: "the recall", memories: [] });
		s.appendMessage(user("first prompt"));
		s.appendMessage(assistant());
		const c = s.appendCompaction("summary", undefined, "", 100);
		const v = view(s, c);
		const full = findConversationRecall(v.path, () => "memory");
		expect(full).toEqual({ text: "the recall", hidden: false });
		expect(findConversationRecall(v.partialPath, () => "memory")).toEqual(full);
	});

	it("finds the turn a killed process left unfinished across a compaction that keeps no entry", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/m");
		s.appendMessage(user("go"));
		s.appendMessage({
			...assistant(),
			content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "make" } }],
			stopReason: "toolUse",
		});
		s.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: "built" }],
			isError: false,
			timestamp: NOW,
		});
		// An auto-compaction inside the turn that keeps no entry, then the pod stops the process.
		const c = s.appendCompaction("summary", undefined, "", 100);
		s.appendCustomEntry("session_exit", {
			reason: "SIGTERM",
			kind: "signal",
			recordedAt: new Date(NOW).toISOString(),
		});
		const v = view(s, c);
		expect(hasRestorableTurn(v.path)).toBe(true);
		expect(hasRestorableTurn(v.partialPath)).toBe(hasRestorableTurn(v.path));
		expect(createInterruptedTurnAbortMessage(v.partialPath)?.stopReason).toBe(
			createInterruptedTurnAbortMessage(v.path)?.stopReason,
		);
	});

	it("control: the unfinished turn is found when the compaction keeps the turn", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/m");
		const kept = s.appendMessage(user("go"));
		s.appendMessage({
			...assistant(),
			content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "make" } }],
			stopReason: "toolUse",
		});
		s.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: "built" }],
			isError: false,
			timestamp: NOW,
		});
		const c = s.appendCompaction("summary", undefined, kept, 100);
		s.appendCustomEntry("session_exit", {
			reason: "SIGTERM",
			kind: "signal",
			recordedAt: new Date(NOW).toISOString(),
		});
		const v = view(s, c);
		expect(hasRestorableTurn(v.path)).toBe(true);
		expect(hasRestorableTurn(v.partialPath)).toBe(true);
	});

	it("keeps every recall a stored prompt may end with since /clear", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/m");
		persistRecall(s, "memory", { text: "first recall", memories: [] });
		s.appendMessage(user("q1"));
		persistRecall(s, "memory", { text: "second recall", memories: [] });
		const kept = s.appendMessage(user("q2"));
		const c = s.appendCompaction("summary", undefined, kept, 100);
		const v = view(s, c);
		expect(isRecordedRecall(v.path, "first recall")).toBe(true);
		expect(isRecordedRecall(v.partialPath, "first recall")).toBe(isRecordedRecall(v.path, "first recall"));
	});

	it("keeps the newest valid transfer marker when a newer one does not read", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/m");
		s.appendCustomMessageEntry("session-transfer", "moved", false, { kind: "departed", to: "/other/cwd" });
		s.appendCustomMessageEntry("session-transfer", "moved", false, { kind: "arrived", from: "older build field" });
		const kept = s.appendMessage(user("q"));
		const c = s.appendCompaction("summary", undefined, kept, 100);
		const v = view(s, c);
		expect(lastSessionTransfer(v.all)).toEqual({ kind: "departed", to: "/other/cwd" });
		expect(lastSessionTransfer(v.resumed)).toEqual(lastSessionTransfer(v.all));
	});

	it("control: the same recall is found when the compaction keeps the turn", () => {
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/m");
		persistRecall(s, "memory", { text: "the recall", memories: [] });
		const kept = s.appendMessage(user("first prompt"));
		s.appendMessage(assistant());
		const c = s.appendCompaction("summary", undefined, kept, 100);
		const v = view(s, c);
		expect(findPersistedRecall({ getBranch: () => v.partialPath }, "memory")).toEqual(
			findPersistedRecall({ getBranch: () => v.path }, "memory"),
		);
		expect(findDeliveredRecallChanges(v.partialPath, () => "memory")).toEqual(
			findDeliveredRecallChanges(v.path, () => "memory"),
		);
	});

	it("lets a custom tool that rebuilds its state from its own results at session start declare what it carries", () => {
		// custom-tools/types.ts documents `onSession`: "Reconstruct state from ctx.sessionManager.getEntries()".
		registerCarryRule("review.counter", "newest");
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/m");
		s.appendMessage({
			...assistant(),
			content: [{ type: "toolCall", id: "call-c", name: "review.counter", arguments: {} }],
			stopReason: "toolUse",
		});
		s.appendMessage({
			role: "toolResult",
			toolCallId: "call-c",
			toolName: "review.counter",
			content: [{ type: "text", text: "3" }],
			details: { count: 3 },
			isError: false,
			timestamp: NOW,
		});
		const kept = s.appendMessage(user("next"));
		const c = s.appendCompaction("summary", undefined, kept, 100);
		const v = view(s, c);
		const count = (entries: SessionEntry[]) =>
			entries.findLast(
				e => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "review.counter",
			);
		expect(count(v.all)).toBeDefined();
		expect(count(v.resumed)?.id).toBe(count(v.all)?.id);
	});
});
