/**
 * A normal turn — text, a call, the call's output, more text, the final reply — reaches the view
 * through the mode's session event dispatch and draws the same transcript rows, event by event, as
 * before the start replay joined the event chain, and the same rows again after that replay. A turn
 * that arrives while that replay builds draws once, below the history. The snapshot holds the rows
 * drawn before that change; fake timers fix where the streaming updates coalesce.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent, Message, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { transcriptText } from "./helpers/mode-terminal";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

/** Longer than the update coalescing window. */
const PAST_WINDOW_MS = 100;

afterEach(() => {
	vi.useRealTimers();
});

async function harness(): Promise<ModeHarness> {
	const h = await createModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key" },
		startTerminal: true,
		terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
	});
	const history: Message[] = [
		{ role: "user", content: "HISTORY_PROMPT", timestamp: 1 },
		{ ...createAssistantMessage("HISTORY_REPLY"), model: "claude-sonnet-4-5", timestamp: 2 },
	];
	for (const message of history) h.session.sessionManager.appendMessage(message);
	h.session.agent.replaceMessages(history);
	await h.mode.init({ suppressWelcomeIntro: true });
	return h;
}

function assistant(content: AssistantMessage["content"], timestamp: number): AssistantMessage {
	return {
		...createAssistantMessage(""),
		content,
		model: "claude-sonnet-4-5",
		stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp,
	};
}

/**
 * The events of one turn, as the session emits them: a reply streamed in pieces that ends on a
 * call, the call's progress and result, then a reply streamed in pieces that ends the run.
 */
function* turn(): Generator<AgentSessionEvent> {
	const prompt: Message = { role: "user", content: "NORMAL_PROMPT", timestamp: 10 };
	const call: ToolCall = {
		type: "toolCall",
		id: "toolu_normal_turn",
		name: "bash",
		arguments: { command: "print-two-lines" },
	};
	/** A reply streamed into one partial message, which grows between its events as a provider's does. */
	function* stream(
		timestamp: number,
		pieces: string[],
		endCall?: ToolCall,
	): Generator<AgentSessionEvent, AssistantMessage> {
		const partial = assistant([], timestamp);
		yield { type: "message_start", message: partial };
		const text = { type: "text" as const, text: "" };
		partial.content.push(text);
		const update = (assistantMessageEvent: AssistantMessageEvent): AgentSessionEvent => ({
			type: "message_update",
			message: partial,
			assistantMessageEvent,
		});
		yield update({ type: "text_start", contentIndex: 0, partial });
		for (const piece of pieces) {
			text.text += piece;
			yield update({ type: "text_delta", contentIndex: 0, delta: piece, partial });
		}
		yield update({ type: "text_end", contentIndex: 0, content: text.text, partial });
		if (endCall) {
			partial.content.push({ ...endCall, arguments: {} });
			yield update({ type: "toolcall_start", contentIndex: 1, partial });
			partial.content[1] = endCall;
			yield update({ type: "toolcall_delta", contentIndex: 1, delta: JSON.stringify(endCall.arguments), partial });
			yield update({ type: "toolcall_end", contentIndex: 1, toolCall: endCall, partial });
		}
		const final = assistant(structuredClone(partial.content), timestamp);
		yield { type: "message_end", message: final };
		return final;
	}

	yield { type: "agent_start" } as AgentSessionEvent;
	yield { type: "turn_start" };
	yield { type: "message_start", message: prompt };
	yield { type: "message_end", message: prompt };
	const first = yield* stream(11, ["TEXT_BEFORE", "_THE_CALL ", "streamed in pieces."], call);
	const { id: toolCallId, name: toolName, arguments: args } = call;
	const output = (text: string) => ({ content: [{ type: "text" as const, text }] });
	yield { type: "tool_execution_start", toolCallId, toolName, args };
	yield { type: "tool_execution_update", toolCallId, toolName, args, partialResult: output("CALL_OUTPUT_ONE\n") };
	const result = output("CALL_OUTPUT_ONE\nCALL_OUTPUT_TWO\n");
	yield { type: "tool_execution_update", toolCallId, toolName, args, partialResult: result };
	yield { type: "tool_execution_end", toolCallId, toolName, result, isError: false };
	const toolResult: ToolResultMessage = {
		role: "toolResult",
		toolCallId,
		toolName,
		content: result.content,
		isError: false,
		timestamp: 12,
	};
	yield { type: "message_start", message: toolResult };
	yield { type: "message_end", message: toolResult };
	yield { type: "turn_end", message: first, toolResults: [toolResult] };
	yield { type: "turn_start" };
	const last = yield* stream(13, ["TEXT_AFTER", "_THE_OUTPUT.\n\n", "FINAL_REPLY", " ends the turn."]);
	yield { type: "turn_end", message: last, toolResults: [] };
	yield { type: "agent_end", messages: [prompt, first, toolResult, last] } as AgentSessionEvent;
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 50; i++) await Promise.resolve();
}

/** Dispatch the turn as the session does and record each distinct transcript, below `above` rows. */
async function drawTurn(h: ModeHarness, above = 0): Promise<{ event: string; rows: string[] }[]> {
	let streaming = false;
	Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => streaming });
	vi.useFakeTimers();
	const frames: { event: string; rows: string[] }[] = [];
	const frame = (event: string) => {
		const rows = transcriptText(h.mode.shell).split("\n").slice(above);
		const previous = frames.at(-1);
		if (previous && previous.rows.join("\n") === rows.join("\n")) return;
		frames.push({ event, rows });
	};
	for (const event of turn()) {
		if (event.type === "agent_start") streaming = true;
		// The session saves a message before it announces its end.
		if (event.type === "message_end") h.session.sessionManager.appendMessage(event.message as Message);
		if (event.type === "agent_end") streaming = false;
		const label = event.type === "message_update" ? `${event.type}:${event.assistantMessageEvent.type}` : event.type;
		await h.mode.eventController.dispatchSessionEvent(event);
		await flushMicrotasks();
		frame(`${label} (dispatched)`);
		vi.advanceTimersByTime(PAST_WINDOW_MS);
		await flushMicrotasks();
		frame(`${label} (after the window)`);
	}
	vi.useRealTimers();
	return frames;
}

describe("a normal turn with no rebuild", () => {
	it("draws the rows it drew before rebuilds joined the event chain, event by event", async () => {
		const h = await harness();
		try {
			const frames = await drawTurn(h);
			const last = frames.at(-1)!.rows.join("\n");
			for (const marker of [
				"NORMAL_PROMPT",
				"TEXT_BEFORE_THE_CALL",
				"CALL_OUTPUT_TWO",
				"TEXT_AFTER_THE_OUTPUT",
				"FINAL_REPLY",
			]) {
				expect({ marker, shown: last.split(marker).length - 1 }).toEqual({ marker, shown: 1 });
			}
			expect(frames).toMatchSnapshot();
		} finally {
			vi.useRealTimers();
			await h.dispose();
		}
	});

	it("draws the same rows, event by event, below the history after the start replay", async () => {
		const before = await harness();
		let expected: { event: string; rows: string[] }[];
		try {
			expected = await drawTurn(before);
		} finally {
			vi.useRealTimers();
			await before.dispose();
		}
		const h = await harness();
		try {
			await h.mode.renderInitialMessages({ preserveExistingChat: true });
			await h.mode.eventController.runSerialized(async () => {});
			const history = transcriptText(h.mode.shell).split("\n");
			expect(history.join("\n")).toContain("HISTORY_REPLY");
			const frames = await drawTurn(h, history.length);
			// The history's last row and the turn's first are apart by a blank row the replay drew.
			const below = (list: typeof frames) =>
				list.map(({ event, rows }) => ({ event, rows: rows.join("\n").replace(/^\n+/, "").split("\n") }));
			expect(below(frames)).toEqual(below(expected));
		} finally {
			vi.useRealTimers();
			await h.dispose();
		}
	});
});

describe("a turn whose events arrive while the start replay builds", () => {
	it("draws once, below the history, and the history draws in one pass", async () => {
		const h = await harness();
		try {
			let streaming = false;
			Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => streaming });
			const dispatched: Promise<void>[] = [];
			const draw = h.mode.renderSessionContextIncrementally.bind(h.mode);
			let passes = 0;
			h.mode.renderSessionContextIncrementally = async (...args) => {
				passes++;
				await draw(...args);
				if (passes > 1) return;
				// The whole turn arrives, and is saved, while the pass that read the history is open.
				for (const event of turn()) {
					if (event.type === "agent_start") streaming = true;
					if (event.type === "message_end") h.session.sessionManager.appendMessage(event.message as Message);
					if (event.type === "agent_end") streaming = false;
					dispatched.push(h.mode.eventController.dispatchSessionEvent(event));
				}
			};

			await h.mode.renderInitialMessages({ preserveExistingChat: true });
			await Promise.all(dispatched);
			await h.mode.eventController.runSerialized(async () => {});

			const text = transcriptText(h.mode.shell);
			expect(passes).toBe(1);
			for (const marker of [
				"HISTORY_REPLY",
				"NORMAL_PROMPT",
				"TEXT_BEFORE_THE_CALL",
				"CALL_OUTPUT_TWO",
				"TEXT_AFTER_THE_OUTPUT",
				"FINAL_REPLY",
			]) {
				expect({ marker, shown: text.split(marker).length - 1 }).toEqual({ marker, shown: 1 });
			}
			expect(text.indexOf("HISTORY_REPLY")).toBeLessThan(text.indexOf("NORMAL_PROMPT"));
			expect(text.indexOf("NORMAL_PROMPT")).toBeLessThan(text.indexOf("TEXT_BEFORE_THE_CALL"));
			expect(text.indexOf("CALL_OUTPUT_TWO")).toBeLessThan(text.indexOf("FINAL_REPLY"));
		} finally {
			await h.dispose();
		}
	});
});
