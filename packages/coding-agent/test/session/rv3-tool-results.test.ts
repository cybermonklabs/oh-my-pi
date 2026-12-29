/**
 * Interrupted-turn recovery at open (`sdk.ts`: a result for each unanswered tool call, then the abort record) over
 * a resume from a compaction that keeps no entry, after a batch
 * of several tool calls whose results were all recorded before the compaction: the readers over the whole session
 * against their reducers read from the record plus the entries from the cut on. Control: the same with a compaction
 * that keeps the turn.
 */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import {
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	describePendingToolCalls,
	interruptedTurnAbortOf,
	restorableTurnReducer,
	turnTailReducer,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { decodeReducerState } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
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

/** `length` characters that hardly compress: 200,000 of them take 430 KB in a stored state, past the record's cap. */
function incompressible(length: number): string {
	let seed = 0x7923;
	return Array.from({ length }, () => {
		seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
		return String.fromCharCode(0x100 + ((seed >>> 8) % 0x6ff));
	}).join("");
}

describe("a tool call with long arguments before a compaction's cut", () => {
	const LONG = incompressible(200_000);
	const reply = (calls: { id: string; name: string; arguments: Record<string, unknown> }[]): AssistantMessage => ({
		...batch([]),
		content: calls.map(call => ({ type: "toolCall" as const, ...call })),
	});

	it("leaves the first record of a session within its cap", () => {
		const s = SessionManager.inMemory();
		// Turns the record drops: where nothing before the cut drops, the model context keeps those messages whole.
		for (const id of ["a1", "a2"]) {
			s.appendMessage({ role: "user", content: `read ${id}`, timestamp: NOW });
			s.appendMessage(batch([id]));
			s.appendMessage(result(id));
		}
		s.appendMessage({ role: "user", content: "write the file", timestamp: NOW });
		s.appendMessage(reply([{ id: "c1", name: "write", arguments: { path: "/long.ts", content: LONG } }]));
		s.appendMessage(result("c1"));
		const kept = s.appendMessage({ role: "user", content: "next", timestamp: NOW });
		const compaction = s.getEntry(s.appendCompaction("one", undefined, kept, 100)) as CompactionEntry;
		expect(compaction.resumeLeftOut).toBeUndefined();
		expect(readResumeRecord(compaction, s.getSessionId())).toBeDefined();
	});

	for (const cut of ["before", "after"] as const) {
		// A tool that renames a misnamed argument starts with a command its reply does not name.
		it(`takes no command from a start marker for a call with arguments of its own, the cut ${cut} the marker`, () => {
			const s = SessionManager.inMemory();
			s.appendMessage({ role: "user", content: "go", timestamp: NOW });
			s.appendMessage(reply([{ id: "c2", name: "bash", arguments: { cmd: "echo misnamed" } }]));
			const start = () =>
				s.appendCustomEntry("tool_execution_start", {
					toolCallId: "c2",
					toolName: "bash",
					startedAt: new Date(NOW).toISOString(),
					args: { command: "echo normalized" },
				});
			if (cut === "after") start();
			const id = s.appendCompaction("mid-turn", undefined, "", 100, { preserveData: NATIVE_KEPT_NONE });
			if (cut === "before") start();
			const tail = readFromRecord(s, id, turnTailReducer, "process-exit");
			expect(tail.pendingWarning).toBe(describePendingToolCalls(s.getBranch()));
			expect(tail.pendingWarning).not.toContain("echo normalized");
		});
	}

	for (const [open, call] of [
		["a command", { id: "c2", name: "bash", arguments: { command: LONG, i: "Running it" } }],
		["a path beside a long text", { id: "c2", name: "write", arguments: { path: "/long.ts", content: LONG } }],
		["neither a command nor a path", { id: "c2", name: "task", arguments: { assignment: LONG } }],
	] as const) {
		it(`gives an interrupted turn's warning and results alike from the record and the whole session: ${open}`, () => {
			const s = SessionManager.inMemory();
			s.appendModelChange("anthropic/claude-sonnet-4-5");
			s.appendMessage({ role: "user", content: "go", timestamp: NOW });
			s.appendMessage(reply([{ id: "c1", name: "read", arguments: { path: "/c1" } }, call]));
			s.appendMessage(result("c1"));
			// As a stop records the calls still open: with their whole arguments.
			s.appendCustomEntry("session_exit", {
				reason: "SIGTERM",
				kind: "signal",
				recordedAt: new Date(NOW).toISOString(),
				pendingToolCalls: [{ toolCallId: call.id, toolName: call.name, args: call.arguments }],
			});
			const id = s.appendCompaction("mid-turn", undefined, "", 100, { preserveData: NATIVE_KEPT_NONE });
			const branch = s.getBranch();
			const tail = readFromRecord(s, id, turnTailReducer, "process-exit");
			expect(tail.pendingWarning).toBe(describePendingToolCalls(branch));
			expect(tail.pendingWarning).toContain("c2");
			expect(tail.interruptedToolResults.map(({ timestamp: _at, ...message }) => message)).toEqual(
				createInterruptedToolResults(branch).map(({ timestamp: _at, ...message }) => message),
			);
			expect(appendedAtResume(s, id)).toEqual(["c2", "abort"]);
			const record = readResumeRecord(s.getEntry(id) as CompactionEntry, s.getSessionId())!;
			const state = JSON.stringify(decodeReducerState(record.reducers, turnTailReducer.id));
			expect(state.length).toBeLessThan(2_000);
		});
	}
});
