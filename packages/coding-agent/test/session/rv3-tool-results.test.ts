/**
 * Round 3 review: the interrupted-turn recovery at open (`sdk.ts`: `createInterruptedTurnAbortMessage`, then
 * `createInterruptedToolResults` appends a result for each call of the last assistant reply that no result answers)
 * over a resume from a compaction that keeps no entry, after a batch of several tool calls whose results were all
 * recorded before the compaction. Control: the same with a compaction that keeps the turn.
 */
import { describe, expect, it } from "bun:test";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import {
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const NOW = Date.now();
const NATIVE_KEPT_NONE = { anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true } };
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

function batch(calls: string[]): AssistantMessage {
	return {
		role: "assistant",
		content: calls.map(id => ({ type: "toolCall" as const, id, name: "read", arguments: { path: `/${id}` } })),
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
}
const result = (id: string): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "read",
	content: [{ type: "text", text: `contents of ${id}` }],
	isError: false,
	timestamp: NOW,
});

/** What the open appends before its first request (sdk.ts), over `branch`. */
function appendedAtOpen(branch: Parameters<typeof createInterruptedToolResults>[0]) {
	const abort = createInterruptedTurnAbortMessage(branch);
	if (!abort) return [];
	return [...createInterruptedToolResults(branch).map(message => message.toolCallId), "abort"];
}

describe("the tool results the open appends after a batch, across a compaction that keeps no entry", () => {
	for (const keepsTurn of [true, false]) {
		it(keepsTurn ? "control: the compaction keeps the turn" : "the compaction keeps no entry", () => {
			const s = SessionManager.inMemory();
			s.appendModelChange("anthropic/claude-sonnet-4-5");
			const first = s.appendMessage({ role: "user", content: "read three files", timestamp: NOW });
			s.appendMessage(batch(["c1", "c2", "c3"]));
			for (const id of ["c1", "c2", "c3"]) s.appendMessage(result(id));
			// An auto-compaction before the next request, then the pod is stopped.
			const c = s.appendCompaction("mid-turn", undefined, keepsTurn ? first : "", 100, {
				preserveData: keepsTurn ? undefined : NATIVE_KEPT_NONE,
			});
			s.appendCustomEntry("session_exit", {
				reason: "SIGTERM",
				kind: "signal",
				recordedAt: new Date(NOW).toISOString(),
			});
			const all = s.getEntries();
			const branch = s.getBranch();
			const index = branch.findIndex(entry => entry.id === c);
			const compaction = branch[index] as CompactionEntry;
			const record = readResumeRecord(compaction, s.getSessionId())!;
			const pathCut = compactionKeptStart(branch, compaction, index);
			const fileCut = pathCut < branch.length ? all.indexOf(branch[pathCut]!) : all.length;
			const resumed = clone([...record.carried.map(carried => carried.entry), ...all.slice(fileCut)]);
			const onPath = new Set([
				...record.carried.filter(carried => carried.onPath).map(carried => carried.entry.id),
				...branch.slice(pathCut).map(entry => entry.id),
			]);
			const resumedPath = resumed.filter(entry => onPath.has(entry.id));
			// Every call of the batch has its result: the open appends the abort record alone.
			expect(appendedAtOpen(branch)).toEqual(["abort"]);
			expect(appendedAtOpen(resumedPath)).toEqual(appendedAtOpen(branch));
		});
	}
});
