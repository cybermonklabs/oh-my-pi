/**
 * Contract: a transcript rebuild times what ran from history, as live: a tool card from its
 * persisted `tool_execution_start` to its result's time (playing none of the live result's
 * effects), wherever on the branch that marker lies, before the newest compaction's kept start
 * too, a thought by the duration the stream stamped on its block. Tern's work fold reads
 * those times as its steps' and runs'. A rebuild that yields between messages draws every card
 * from the session as it stood when the rebuild began.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import {
	TOOL_EXECUTION_START_CUSTOM_TYPE,
	toolExecutionStartTimes,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { isSettled, type UiNode } from "@oh-my-pi/pi-tui";
import { ZERO_USAGE } from "../../helpers/agent-session-9";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";

const STARTED = Date.parse("2026-12-01T07:57:31.070Z");

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	resetSettingsForTest();
});

/** One call `id` of `name` and its result 1.5s after `STARTED`, the request having begun 4s before it. */
function turn(name: string, args: Record<string, unknown>, details?: unknown, id = "call-1"): AgentMessage[] {
	return [
		{
			role: "assistant",
			content: [{ type: "toolCall", id, name, arguments: args }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: ZERO_USAGE,
			stopReason: "toolUse",
			timestamp: STARTED - 4_000,
		},
		{
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: [{ type: "text", text: "ok" }],
			details,
			isError: false,
			timestamp: STARTED + 1_500,
		},
	];
}

/** Rebuilds `messages`, the session holding the call's start marker when `started`; returns its card. */
function replay(messages: AgentMessage[], started: boolean): PendingTool {
	const ctx = createInteractiveModeContext();
	if (started) {
		ctx.viewSession.sessionManager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
			toolCallId: "call-1",
			toolName: "bash",
			startedAt: new Date(STARTED).toISOString(),
		});
	}
	new UiHelpers(ctx).renderSessionContext({ messages } as SessionContext);
	for (const block of ctx.shell.transcript.blocks()) {
		const entry = ctx.transcriptEntry(block);
		if (entry?.kind === "tool") return entry.tool;
	}
	throw new Error("The rebuild drew no tool card");
}

describe("replayed tool cards", () => {
	it("time their run from the persisted start to the result, and go untimed without a start", () => {
		const timed = replay(turn("bash", { command: "make" }), true);
		expect(timed.call?.state().elapsedMs).toBe(1_500);
		const untimed = replay(turn("bash", { command: "make" }), false);
		expect(untimed.call?.state().elapsedMs).toBeUndefined();
	});

	it("settle a todo that completed tasks at once, striking nothing", () => {
		const details = { phases: [], completedTasks: [{ content: "Ship it" }] };
		const todo = replay(turn("todo", { ops: [] }, details), true);
		expect(todo.call?.state().elapsedMs).toBe(1_500);
		expect(isSettled(todo.block.node)).toBe(true);
	});

	it("time a call whose start marker lies before the newest compaction's kept start", () => {
		const ctx = createInteractiveModeContext();
		const manager = ctx.sessionManager;
		manager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
			toolCallId: "call-1",
			toolName: "bash",
			startedAt: new Date(STARTED).toISOString(),
		});
		const kept = manager.appendMessage({ role: "user", content: "run it", timestamp: STARTED - 5_000 });
		manager.appendCompaction("Summary", undefined, kept, 1_000);
		const messages = turn("bash", { command: "make" });
		for (const message of messages) manager.appendMessage(message as Message);
		// Control: a walk over the transcript's window, from the kept start on, finds no start for the call.
		const branch = manager.getLoadedBranch();
		expect(toolExecutionStartTimes(branch.slice(branch.findIndex(entry => entry.id === kept))).has("call-1")).toBe(
			false,
		);
		expect(toolExecutionStartTimes(branch).get("call-1")).toBe(STARTED);

		new UiHelpers(ctx).renderSessionContext({ messages } as SessionContext);
		const elapsed: unknown[] = [];
		for (const block of ctx.shell.transcript.blocks()) {
			const entry = ctx.transcriptEntry(block);
			if (entry?.kind === "tool") elapsed.push(entry.tool.call?.state().elapsedMs);
		}
		expect(elapsed).toEqual([1_500]);
	});
});

describe("a rebuild that yields between messages", () => {
	it("times every card from the start markers as they stood when it began", () => {
		const ctx = createInteractiveModeContext();
		const manager = ctx.sessionManager;
		const startedAt = (at: number) => new Date(at).toISOString();
		for (const id of ["call-1", "call-2"]) {
			manager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
				toolCallId: id,
				toolName: "bash",
				startedAt: startedAt(STARTED),
			});
		}
		const second = manager.getEntries().at(-1)!.id;
		const messages = [
			...turn("bash", { command: "make" }, undefined, "call-1"),
			...turn("bash", { command: "test" }, undefined, "call-2"),
		];
		const steps = new UiHelpers(ctx).replaySteps(ctx, { messages });
		// The first step draws the first message, then yields; the session changes while the rebuild waits.
		steps.next();
		manager.updateEntryBody(second, entry => {
			if (entry.type === "custom")
				entry.data = { toolCallId: "call-2", toolName: "bash", startedAt: startedAt(STARTED - 60_000) };
		});
		while (!steps.next().done) {}
		const elapsed: unknown[] = [];
		for (const block of ctx.shell.transcript.blocks()) {
			const entry = ctx.transcriptEntry(block);
			if (entry?.kind === "tool") elapsed.push(entry.tool.call?.state().elapsedMs);
		}
		expect(elapsed).toEqual([1_500, 1_500]);
	});
});

describe("replayed thoughts", () => {
	it("read the time the stream stamped on them, and none without a stamp", () => {
		const reply = (duration?: number): AgentMessage => ({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Weighing the options.", ...(duration === undefined ? {} : { duration }) },
				{ type: "text", text: "Done." },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: ZERO_USAGE,
			stopReason: "stop",
			timestamp: STARTED,
		});
		/** The `took` the replayed thought's section sends Tern. */
		const took = (message: AgentMessage): unknown => {
			const ctx = createInteractiveModeContext();
			new UiHelpers(ctx).renderSessionContext({ messages: [message] } as SessionContext);
			const find = (node: UiNode): UiNode | undefined => {
				const props = node.props();
				if ("role" in props && props.role === "omp.thinking") return node;
				return node.children().reduce<UiNode | undefined>((found, child) => found ?? find(child), undefined);
			};
			for (const block of ctx.shell.transcript.blocks()) {
				const props = find(block.node)?.props();
				if (props) return "took" in props ? props.took : undefined;
			}
			throw new Error("The rebuild drew no thought");
		};
		expect(took(reply(12_400))).toBe(12_400);
		expect(took(reply())).toBeUndefined();
	});
});
