/**
 * Round 3 review: the interrupted-turn recovery at open (`sdk.ts`: the abort record, then a result for each call of
 * the last assistant reply that no result answers) over a resume from a compaction that keeps no entry, after a batch
 * of several tool calls whose results were all recorded before the compaction: the readers over the whole session
 * against their reducers read from the record plus the entries from the cut on. Control: the same with a compaction
 * that keeps the turn.
 */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import {
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	interruptedTurnAbortOf,
	restorableTurnReducer,
	turnTailReducer,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { readFromRecord } from "./reducer-readers";

const NOW = Date.now();
const NATIVE_KEPT_NONE = { anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true } };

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

/** What the open appends before its first request (sdk.ts), from the readers over `branch`. */
function appendedAtOpen(branch: readonly SessionEntry[]) {
	if (!createInterruptedTurnAbortMessage(branch)) return [];
	return [...createInterruptedToolResults(branch).map(message => message.toolCallId), "abort"];
}

/** What the open appends, from the reducers read from `compactionId`'s record plus the entries from its cut on. */
function appendedAtResume(session: SessionManager, compactionId: string) {
	if (!interruptedTurnAbortOf(readFromRecord(session, compactionId, restorableTurnReducer, undefined))) return [];
	const tail = readFromRecord(session, compactionId, turnTailReducer, "process-exit");
	return [...tail.interruptedToolResults.map(message => message.toolCallId), "abort"];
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
			// Every call of the batch has its result: the open appends the abort record alone.
			expect(appendedAtOpen(s.getBranch())).toEqual(["abort"]);
			expect(appendedAtResume(s, c)).toEqual(appendedAtOpen(s.getBranch()));
		});
	}
});
