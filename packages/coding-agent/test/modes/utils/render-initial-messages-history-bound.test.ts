/**
 * Contract: with `display.collapseCompacted` off, the live transcript replay draws at most
 * `display.historyReplayMessages` stored messages from before the latest compaction's kept region,
 * from a turn's first entry, plus the collapsed transcript. An entry saved while the replay builds
 * starts no other pass: its event waits behind the replay and draws it once, after the history. A
 * rewind truncates the chat in place only while the new window
 * opens on a person's prompt still on screen, a window that opens at a card inside a run draws no totals
 * for that run, and a running background task keeps its card when its call is older than the window.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import type { PendingTool, RenderInitialMessagesOptions } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionProviderBoundary } from "@oh-my-pi/pi-coding-agent/session/session-provider-boundary";
import { getAssistantMessageLinkTargets } from "@oh-my-pi/pi-coding-agent/session/transcript/link-targets";
import type { BashExecutionMessage } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { ExecRun } from "../../../src/ui/transcript/exec-run";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ZERO_USAGE } from "../../helpers/agent-session-9";
import {
	approvalPreviewRunner,
	createInteractiveModeContext,
	renderTranscript,
	type SessionOverrides,
} from "../../helpers/interactive-mode-context";

const restoreTheme = currentTheme();
/** Turns stored before the kept region: 3,000 messages, three times the default bound. */
const OLD_TURNS = 1500;
const KEPT_TURNS = 3;
const AFTER_TURNS = 2;
/** The bounded replay: 1,000 stored messages, the kept turns, the compaction divider and the turns after it. */
const BOUNDED_MESSAGES = 1000 + 2 * KEPT_TURNS + 1 + 2 * AFTER_TURNS;

async function initSettings(overrides: Record<string, unknown> = {}): Promise<void> {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false, ...overrides } });
}

beforeEach(() => initSettings());

afterEach(() => {
	resetSettingsForTest();
	vi.restoreAllMocks();
	setCurrentTheme(restoreTheme);
});

function reply(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet",
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

/** A stored session: old turns, the kept turns, a compaction that keeps them, then newer turns. */
function longSession(): SessionManager {
	const manager = SessionManager.inMemory();
	const turn = (label: string): string => {
		const id = manager.appendMessage({ role: "user", content: `${label}_PROMPT_END`, timestamp: Date.now() });
		manager.appendMessage(reply(`${label}_REPLY_END`));
		return id;
	};
	for (let index = 0; index < OLD_TURNS; index++) turn(`OLD_${index}`);
	const firstKept = turn("KEPT_0");
	for (let index = 1; index < KEPT_TURNS; index++) turn(`KEPT_${index}`);
	manager.appendCompaction("The older turns.", "compacted", firstKept, 1000);
	for (let index = 0; index < AFTER_TURNS; index++) turn(`AFTER_${index}`);
	return manager;
}

/** A live chat over `manager` through the real provider boundary; records every replay pass's context. */
function liveChat(manager: SessionManager, settings: Record<string, unknown> = {}, session: SessionOverrides = {}) {
	let streaming = false;
	/** The calls the running turn made: a replay while it streams keeps those still without a result. */
	const runCalls = new Set<string>();
	const ctx = createInteractiveModeContext({
		sessionManager: manager,
		settings: Settings.isolated({ "composer.recallClearedDrafts": false, ...settings }),
		session: {
			...session,
			buildTranscriptSessionContext: options => boundary.buildTranscriptSessionContext(options),
			getQueuedMessages: () => ({ steering: [], followUp: [], liveSteered: 0 }),
			get isStreaming() {
				return streaming;
			},
		},
	});
	const boundary: SessionProviderBoundary = new SessionProviderBoundary({
		agent: ctx.session.agent,
		sessionManager: manager,
		settings: ctx.settings,
		model: () => undefined,
		localProtocolOptions: () => ({}),
		imageDescriptions: undefined,
		transformContext: messages => messages,
		convertToLlm,
		onPayload: undefined,
		onResponse: undefined,
		onSseEvent: undefined,
		obfuscator: () => undefined,
		runToolCallIds: () => runCalls,
	});
	const helpers = new UiHelpers(ctx);
	const events = new EventController(ctx);
	const focus = new SessionFocusController(ctx);
	const passes: { sync: boolean; messages: readonly AgentMessage[]; clipped?: boolean }[] = [];
	let onFirstChunk: (() => void) | undefined;
	Object.assign(ctx, {
		addMessageToChat: helpers.addMessageToChat.bind(helpers),
		renderSessionContext: (context: SessionContext, options: Parameters<UiHelpers["renderSessionContext"]>[1]) => {
			passes.push({ sync: true, messages: context.messages, clipped: context.clipped });
			helpers.renderSessionContext(context, options);
		},
		renderSessionContextIncrementally: (
			context: SessionContext,
			options: Parameters<UiHelpers["renderSessionContextIncrementally"]>[1],
		) => {
			passes.push({ sync: false, messages: context.messages, clipped: context.clipped });
			return helpers.renderSessionContextIncrementally(context, options, () => {
				const run = onFirstChunk;
				onFirstChunk = undefined;
				run?.();
			});
		},
		eventController: events,
		// As the mode routes it: the start replay is a rebuild of the view, one link of the event chain.
		renderInitialMessages: (options?: RenderInitialMessagesOptions) =>
			options?.preserveExistingChat && !options.inRebuild
				? focus.replayStart(options)
				: helpers.renderInitialMessages(options),
		updatePendingMessagesDisplay: helpers.updatePendingMessagesDisplay.bind(helpers),
		replaysSettled: () => helpers.replaysSettled(),
	});
	return {
		ctx,
		helpers,
		events,
		focus,
		passes,
		/** A prompt sent while the replay builds: saved, then announced, as the session does. */
		sendPrompt: (content: string) => {
			const message = { role: "user" as const, content, timestamp: Date.now() };
			manager.appendMessage(message);
			void events.dispatchSessionEvent({ type: "message_start", message });
			void events.dispatchSessionEvent({ type: "message_end", message });
		},
		runCalls,
		/** Runs `action` once, at the first yield of the next incremental pass. */
		atFirstChunk: (action: () => void) => {
			onFirstChunk = action;
		},
		startStreaming: () => {
			streaming = true;
		},
		text: () => renderTranscript(ctx).join("\n"),
		/** Every row of the transcript; `text` shows the last 1,000. */
		wholeText: () =>
			createTestTerminal(() => ({ main: ctx.shell.transcript.nodes }), { columns: 120, rows: 20_000 })
				.screen()
				.join("\n"),
	};
}

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe("UiHelpers.renderInitialMessages with compacted history inline", () => {
	it("draws the newest stored history and the collapsed transcript, not the whole history", async () => {
		const chat = liveChat(longSession());

		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });

		expect(chat.passes.map(pass => pass.messages.length)).toEqual([BOUNDED_MESSAGES]);
		const first = chat.passes[0]!.messages[0]!;
		expect(first).toMatchObject({ role: "user", content: `OLD_${OLD_TURNS - 500}_PROMPT_END` });
		expect(chat.passes[0]!.messages.filter(message => message.role === "compactionSummary")).toHaveLength(1);
		const text = chat.text();
		for (const marker of ["KEPT_0_PROMPT_END", "AFTER_1_REPLY_END"]) {
			expect(count(text, marker)).toBe(1);
		}
		expect(text).not.toContain(`OLD_${OLD_TURNS - 501}_REPLY_END`);
	});

	it("bounds the replay, and draws the entries saved while it built once, after the history", async () => {
		const manager = longSession();
		const chat = liveChat(manager);
		// A prompt sent while the resume replay yields, its provider error, and the automatic retry streaming.
		chat.atFirstChunk(() => {
			chat.sendPrompt("BURST_PROMPT_END");
			const error = reply("PROVIDER_ERROR_TEXT_END", { stopReason: "error", errorMessage: "connection refused" });
			void chat.events.dispatchSessionEvent({ type: "message_start", message: error });
			manager.appendMessage(error);
			void chat.events.dispatchSessionEvent({ type: "message_end", message: error });
			chat.startStreaming();
		});

		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });

		// One bounded pass: the entries saved meanwhile need no other, their events draw them.
		expect(chat.passes.map(pass => [pass.sync, pass.messages.length])).toEqual([[false, BOUNDED_MESSAGES]]);
		const text = chat.text();
		for (const marker of ["AFTER_1_REPLY_END", "BURST_PROMPT_END", "PROVIDER_ERROR_TEXT_END"]) {
			expect(count(text, marker)).toBe(1);
		}
		expect(text.indexOf("AFTER_1_REPLY_END")).toBeLessThan(text.indexOf("BURST_PROMPT_END"));
		expect(text.indexOf("BURST_PROMPT_END")).toBeLessThan(text.indexOf("PROVIDER_ERROR_TEXT_END"));
	});

	it("draws a reply that began while the resume replay built, once, below its prompt", async () => {
		const manager = longSession();
		const chat = liveChat(manager);
		const { events } = chat;
		const state = chat.ctx.session.agent.state as { streamMessage?: AgentMessage };
		const partial = reply("LIVE_REPLY_START");
		// A prompt sent while the resume replay yields, and its reply starting to stream.
		chat.atFirstChunk(() => {
			chat.sendPrompt("LIVE_PROMPT_END");
			chat.startStreaming();
			state.streamMessage = partial;
			void events.dispatchSessionEvent({ type: "message_start", message: partial });
		});

		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		const final = reply("LIVE_REPLY_START LIVE_REPLY_END");
		state.streamMessage = undefined;
		manager.appendMessage(final);
		await events.dispatchSessionEvent({ type: "message_end", message: final });

		expect(chat.passes.map(pass => pass.sync)).toEqual([false]);
		const text = chat.text();
		expect(count(text, "LIVE_PROMPT_END")).toBe(1);
		expect(count(text, "LIVE_REPLY_END")).toBe(1);
		expect(text.indexOf("LIVE_PROMPT_END")).toBeLessThan(text.indexOf("LIVE_REPLY_END"));
	});

	it("draws the whole history when display.historyReplayMessages is 0", async () => {
		await initSettings({ "display.historyReplayMessages": 0 });
		const chat = liveChat(longSession());

		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });

		expect(chat.passes.map(pass => pass.messages.length)).toEqual([2 * OLD_TURNS + BOUNDED_MESSAGES - 1000]);
	});
});

describe("the tool calls of a reply that began while the resume replay built", () => {
	const BASH: ToolCall = {
		type: "toolCall",
		id: "call_live_bash",
		name: "bash",
		arguments: { command: "echo LIVE_BASH_COMMAND" },
	};
	const READ: ToolCall = {
		type: "toolCall",
		id: "call_live_read",
		name: "read",
		arguments: { path: "LIVE_READ_PATH.md" },
	};
	const ASK: ToolCall = {
		type: "toolCall",
		id: "call_live_ask",
		name: "ask",
		arguments: {
			html: '<fieldset><legend>LIVE_ASK_QUESTION</legend><label><input type="radio" name="pick" value="yes"> LIVE_ASK_OPTION</label></fieldset>',
		},
	};

	const toolReply = (content: AssistantMessage["content"]) => reply("", { content, stopReason: "toolUse" });
	const text = (value: string) => ({ type: "text" as const, text: value });

	/**
	 * A resumed long session whose history replay yields: at its first yield a prompt is sent and its reply
	 * starts with `partial`; `during` sends what else happened while the replay built. Their events wait behind
	 * the replay. Every card drawn is recorded with the pass that drew it.
	 */
	async function replayWithReply(partial: AssistantMessage, during?: (live: LiveReply) => void): Promise<LiveReply> {
		const manager = longSession();
		const chat = liveChat(manager);
		const { events } = chat;
		const state = chat.ctx.session.agent.state as { streamMessage?: AgentMessage; isStreaming?: boolean };
		const cards: DrawnCard[] = [];
		const drawn = (id: string, tool: PendingTool) => {
			cards.push({ id, pass: chat.passes.length, staged: chat.ctx.shell.transcript.staged, tool });
			return tool;
		};
		const { presentToolCall, presentReadGroup } = chat.ctx;
		chat.ctx.presentToolCall = spec => drawn(spec.id, presentToolCall(spec));
		chat.ctx.presentReadGroup = options => drawn("read group", presentReadGroup(options));
		const send = (event: AgentSessionEvent) => events.dispatchSessionEvent(event);
		const live: LiveReply = {
			chat,
			cards,
			send,
			startReply: message => {
				state.streamMessage = message;
				void send({ type: "message_start", message });
				// The reply's first deltas.
				void events.runSerialized(() => events.syncAssistantMessage(message));
			},
			endReply: async final => {
				state.streamMessage = undefined;
				manager.appendMessage(final);
				await send({ type: "message_end", message: final });
			},
			saveResult: async (call, output, details) => {
				const message: ToolResultMessage = {
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [text(output)],
					details,
					isError: false,
					timestamp: Date.now(),
				};
				manager.appendMessage(message);
				await send({ type: "message_end", message });
			},
			start: call =>
				send({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments }),
			end: (call, output, details) =>
				send({
					type: "tool_execution_end",
					toolCallId: call.id,
					toolName: call.name,
					result: { content: [text(output)], details },
					isError: false,
				}),
		};
		chat.atFirstChunk(() => {
			chat.sendPrompt("LIVE_PROMPT_END");
			chat.startStreaming();
			state.isStreaming = true;
			live.startReply(partial);
			during?.(live);
		});
		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		return live;
	}

	/** The passes that drew a card for `id`: the pass number, and whether it was still off-screen. */
	const drawnFor = (live: LiveReply, id: string) =>
		live.cards.filter(card => card.id === id).map(card => [card.pass, card.staged ? "staged" : "shown"]);

	function expectOnceInOrder(shown: string, markers: readonly string[]): void {
		for (const marker of markers) expect({ marker, count: count(shown, marker) }).toEqual({ marker, count: 1 });
		const positions = markers.map(marker => shown.indexOf(marker));
		expect(positions).toEqual([...positions].sort((a, b) => a - b));
	}

	it("draws a call's card once, with its result, when the reply goes on after the replay", async () => {
		const partial = toolReply([text("LIVE_REPLY_START"), BASH]);
		const live = await replayWithReply(partial);
		await live.endReply(partial);
		await live.start(BASH);
		await live.end(BASH, "LIVE_BASH_OUTPUT");

		expect(drawnFor(live, BASH.id)).toEqual([[1, "shown"]]);
		expectOnceInOrder(live.chat.text(), [
			"LIVE_PROMPT_END",
			"LIVE_REPLY_START",
			"LIVE_BASH_COMMAND",
			"LIVE_BASH_OUTPUT",
		]);
	});

	it("draws a read in a read group once, with its result, when the reply goes on after the replay", async () => {
		const partial = toolReply([READ]);
		const live = await replayWithReply(partial);
		await live.endReply(partial);
		await live.start(READ);
		await live.end(READ, "LIVE_READ_OUTPUT");

		expect(drawnFor(live, "read group")).toEqual([[1, "shown"]]);
		expectOnceInOrder(live.chat.text(), ["LIVE_PROMPT_END", "LIVE_READ_PATH"]);
		expect(live.chat.ctx.pendingTools.size).toBe(0);
	});

	it("draws the reply's text after a call once, below the call's card", async () => {
		const partial = toolReply([text("LIVE_REPLY_START"), BASH, text("LIVE_AFTER_CALL_START")]);
		const live = await replayWithReply(partial);
		const final = toolReply([text("LIVE_REPLY_START"), BASH, text("LIVE_AFTER_CALL_START LIVE_AFTER_CALL_END")]);
		await live.endReply(final);
		await live.start(BASH);
		await live.end(BASH, "LIVE_BASH_OUTPUT");

		expectOnceInOrder(live.chat.text(), [
			"LIVE_PROMPT_END",
			"LIVE_REPLY_START",
			"LIVE_BASH_COMMAND",
			"LIVE_BASH_OUTPUT",
			"LIVE_AFTER_CALL_END",
		]);
	});

	it("draws the reply's text between two calls once, between their cards", async () => {
		const next: ToolCall = { ...BASH, id: "call_live_bash_next", arguments: { command: "echo LIVE_NEXT_COMMAND" } };
		const partial = toolReply([text("LIVE_REPLY_START"), BASH, text("LIVE_BETWEEN_CALLS"), next]);
		const live = await replayWithReply(partial);
		await live.endReply(partial);
		for (const call of [BASH, next]) {
			await live.start(call);
			await live.end(call, `${call.id}_OUTPUT`);
		}

		expectOnceInOrder(live.chat.text(), [
			"LIVE_PROMPT_END",
			"LIVE_REPLY_START",
			"LIVE_BASH_COMMAND",
			`${BASH.id}_OUTPUT`,
			"LIVE_BETWEEN_CALLS",
			"LIVE_NEXT_COMMAND",
			`${next.id}_OUTPUT`,
		]);
	});

	it("routes a running call's progress and result to the card the replay drew when the reply had ended", async () => {
		const partial = toolReply([text("LIVE_REPLY_START"), BASH]);
		const live = await replayWithReply(partial, ({ chat, endReply, start }) => {
			chat.runCalls.add(BASH.id);
			void endReply(partial);
			void start(BASH);
		});
		const rebuilt = live.cards.at(-1);
		// The saved reply's end, queued behind the replay, drew the call once after it committed, and its
		// events go to that card.
		expect(drawnFor(live, BASH.id)).toEqual([[1, "shown"]]);
		expect(live.chat.ctx.pendingTools.get(BASH.id)).toBe(rebuilt!.tool);

		await live.send({
			type: "tool_execution_update",
			toolCallId: BASH.id,
			toolName: BASH.name,
			args: BASH.arguments,
			partialResult: { content: [text("LIVE_BASH_PROGRESS")] },
		});
		expect(count(live.chat.text(), "LIVE_BASH_PROGRESS")).toBe(1);
		await live.end(BASH, "LIVE_BASH_OUTPUT");

		expect(drawnFor(live, BASH.id)).toHaveLength(1);
		expectOnceInOrder(live.chat.text(), [
			"LIVE_PROMPT_END",
			"LIVE_REPLY_START",
			"LIVE_BASH_COMMAND",
			"LIVE_BASH_OUTPUT",
		]);
	});

	it("draws a read whose reply had ended and which still ran when the replay committed, with its result", async () => {
		const partial = toolReply([READ]);
		const live = await replayWithReply(partial, ({ chat, endReply, start }) => {
			chat.runCalls.add(READ.id);
			void endReply(partial);
			void start(READ);
		});
		await live.end(READ, "LIVE_READ_OUTPUT");

		expectOnceInOrder(live.chat.text(), ["LIVE_PROMPT_END", "LIVE_READ_PATH"]);
	});

	it("draws an `ask` call's form while the reply streams, and its answer once it is answered", async () => {
		const partial = toolReply([text("LIVE_REPLY_START"), ASK]);
		const live = await replayWithReply(partial);
		expectOnceInOrder(live.chat.text(), ["LIVE_PROMPT_END", "LIVE_REPLY_START", "LIVE_ASK_QUESTION"]);

		await live.endReply(partial);
		await live.start(ASK);
		await live.end(ASK, "LIVE_ASK_RESULT", {
			answers: [{ name: "pick", question: "LIVE_ASK_QUESTION", answer: "LIVE_ASK_ANSWER" }],
		});

		expect(drawnFor(live, ASK.id)).toEqual([[1, "shown"]]);
		expectOnceInOrder(live.chat.text(), ["LIVE_PROMPT_END", "LIVE_REPLY_START", "LIVE_ASK_ANSWER"]);
	});

	it("draws the reply that follows an `ask` answered while the replay built", async () => {
		const partial = toolReply([text("LIVE_REPLY_START"), ASK]);
		const details = { answers: [{ name: "pick", question: "LIVE_ASK_QUESTION", answer: "LIVE_ASK_ANSWER" }] };
		const after = reply("LIVE_AFTER_ASK_START");
		const live = await replayWithReply(partial, ({ endReply, start, end, saveResult, startReply }) => {
			void endReply(partial);
			void start(ASK);
			void end(ASK, "LIVE_ASK_RESULT", details);
			void saveResult(ASK, "LIVE_ASK_RESULT", details);
			startReply(after);
		});
		await live.endReply(reply("LIVE_AFTER_ASK_START LIVE_AFTER_ASK_END"));

		expectOnceInOrder(live.chat.text(), [
			"LIVE_PROMPT_END",
			"LIVE_REPLY_START",
			"LIVE_ASK_ANSWER",
			"LIVE_AFTER_ASK_END",
		]);
	});

	it("draws a call that finished while the reply streamed and the replay built, with its result", async () => {
		const partial = toolReply([text("LIVE_REPLY_START"), BASH]);
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: BASH.id,
			toolName: BASH.name,
			content: [text("LIVE_BASH_OUTPUT")],
			isError: false,
			timestamp: Date.now(),
		};
		// A provider that runs the call itself returns its result while the reply still streams.
		const live = await replayWithReply(partial, ({ chat, start, end }) => {
			Object.assign(chat.ctx.session.agent, { getPendingToolResults: () => [result] });
			void start(BASH);
			void end(BASH, "LIVE_BASH_OUTPUT");
		});
		await live.endReply(partial);

		expectOnceInOrder(live.chat.text(), [
			"LIVE_PROMPT_END",
			"LIVE_REPLY_START",
			"LIVE_BASH_COMMAND",
			"LIVE_BASH_OUTPUT",
		]);
		expect(live.chat.ctx.pendingTools.size).toBe(0);
	});
});

describe("a reply whose events waited in the event queue while the resume replay committed", () => {
	const CALL: ToolCall = {
		type: "toolCall",
		id: "call_queued_bash",
		name: "bash",
		arguments: { command: "echo QUEUED_COMMAND" },
	};
	const text = (value: string) => ({ type: "text" as const, text: value });
	const RESULT: ToolResultMessage = {
		role: "toolResult",
		toolCallId: CALL.id,
		toolName: CALL.name,
		content: [text("QUEUED_OUTPUT")],
		details: undefined,
		isError: false,
		timestamp: Date.now(),
	};

	/** A resumed session whose event queue `hold` keeps busy until `release`. */
	function queuedReply() {
		const manager = longSession();
		const chat = liveChat(manager);
		const { events } = chat;
		const state = chat.ctx.session.agent.state as { streamMessage?: AgentMessage; isStreaming?: boolean };
		const queue = Promise.withResolvers<void>();
		const send = (event: AgentSessionEvent) => events.dispatchSessionEvent(event);
		return {
			manager,
			chat,
			events,
			prompt: () => {
				chat.sendPrompt("QUEUED_PROMPT");
				chat.startStreaming();
				state.isStreaming = true;
			},
			hold: () => void events.runSerialized(() => queue.promise),
			release: () => queue.resolve(),
			/**
			 * Start the resume replay; resolves once it committed and queued the restore of the live
			 * reply, which waits behind the busy queue. `done`: the replay and that restore.
			 */
			replay: async (): Promise<{ done: Promise<void> }> => {
				const queued = Promise.withResolvers<void>();
				// Called once the replay commits, in the tick that queues the restore of the live reply.
				const restore = events.restorePendingToolResults.bind(events);
				events.restorePendingToolResults = () => {
					restore();
					queued.resolve();
				};
				const done = chat.ctx.renderInitialMessages({ preserveExistingChat: true });
				await queued.promise;
				return { done };
			},
			start: (message: AssistantMessage) => {
				state.streamMessage = message;
				return send({ type: "message_start", message });
			},
			update: (message: AssistantMessage) => {
				state.streamMessage = message;
				return send({
					type: "message_update",
					message,
					assistantMessageEvent: {
						type: "toolcall_end",
						contentIndex: message.content.indexOf(CALL),
						toolCall: CALL,
						partial: message,
					},
				});
			},
			end: (message: AssistantMessage) => {
				state.streamMessage = undefined;
				manager.appendMessage(message);
				return send({ type: "message_end", message });
			},
			toolStart: () =>
				send({ type: "tool_execution_start", toolCallId: CALL.id, toolName: CALL.name, args: CALL.arguments }),
			toolEnd: () =>
				send({
					type: "tool_execution_end",
					toolCallId: CALL.id,
					toolName: CALL.name,
					result: RESULT,
					isError: false,
				}),
		};
	}

	it("draws a call's card once, with its result, when the reply started after the commit behind a busy queue", async () => {
		const live = queuedReply();
		live.chat.atFirstChunk(() => {
			live.prompt();
			live.hold();
		});
		const { done } = await live.replay();
		expect(live.chat.passes.map(pass => pass.sync)).toEqual([false]);
		expect(live.chat.ctx.streaming).toBeUndefined();
		live.events.watchRequests(live.chat.ctx.session);
		live.chat.ctx.session.requests.begin({ provider: "anthropic", id: "fixture-model" } as Model);
		const first = reply("", { content: [], stopReason: "toolUse" });
		const partial = reply("", {
			content: [text("QUEUED_REPLY"), CALL],
			stopReason: "toolUse",
			timestamp: first.timestamp,
		});
		// The reply starts and streams its call while the restore still waits in the queue.
		const started = live.start(first);
		void live.update(partial);
		live.release();
		await started;
		await done;
		await live.update(partial);
		await live.events.runSerialized(async () => {});
		live.chat.ctx.session.requests.finish(partial);
		await live.end(partial);
		await live.toolStart();
		await live.toolEnd();
		const shown = live.chat.text();
		expect(count(shown, "QUEUED_REPLY")).toBe(1);
		expect(count(shown, "QUEUED_COMMAND")).toBe(1);
		expect(count(shown, "QUEUED_OUTPUT")).toBe(1);
	});

	it("draws the final reply saved after the commit, before the queued restore ran", async () => {
		const live = queuedReply();
		const partial = reply("QUEUED_PARTIAL");
		live.chat.atFirstChunk(() => {
			live.prompt();
			void live.start(partial);
			live.hold();
		});
		const { done } = await live.replay();
		expect(live.chat.passes.map(pass => pass.sync)).toEqual([false]);
		// Nothing drew the reply yet: its start waits behind the replay, the restore behind the busy queue.
		expect(live.chat.ctx.streaming).toBeUndefined();
		const final = reply("QUEUED_FINAL", { timestamp: partial.timestamp });
		const ended = live.end(final);
		live.release();
		await Promise.all([ended, done]);
		expect(live.manager.getEntries().some(entry => entry.type === "message" && entry.message === final)).toBe(true);
		expect(count(live.chat.text(), "QUEUED_FINAL")).toBe(1);
	});
});

/**
 * A saved reply whose events waited behind the resume replay and a busy queue is drawn once, with its
 * card, result, usage and running tool's progress, when the queue drains. The replay draws the history
 * it read; what was saved while it built waits for its events.
 */
describe("a saved reply whose events waited behind the resume replay and a busy queue", () => {
	const CALL: ToolCall = {
		type: "toolCall",
		id: "held-call",
		name: "bash",
		arguments: { command: "echo HELD_COMMAND" },
	};
	const line = (value: string) => ({ type: "text" as const, text: value });
	const toolReply = (content: AssistantMessage["content"], overrides: Partial<AssistantMessage> = {}) =>
		reply("", { content, stopReason: "toolUse", ...overrides });
	const RESULT: ToolResultMessage = {
		role: "toolResult",
		toolCallId: CALL.id,
		toolName: CALL.name,
		content: [line("HELD_TOOL_OUTPUT")],
		details: undefined,
		isError: false,
		timestamp: Date.now(),
	};

	/**
	 * Resume a long session. At the replay's first yield a prompt is sent and `during` runs; `hold` keeps
	 * the queue busy from there. `before`: the screen once the replay committed; `after`: once the queue
	 * drained.
	 */
	async function replayWithHeldQueue(during: (live: HeldQueue) => void, settings: Record<string, unknown> = {}) {
		const manager = longSession();
		const chat = liveChat(manager, settings);
		const { events } = chat;
		const state = chat.ctx.session.agent.state as { streamMessage?: AgentMessage; isStreaming?: boolean };
		const gate = Promise.withResolvers<void>();
		const live: HeldQueue = {
			manager,
			chat,
			hold: () => void events.runSerialized(() => gate.promise),
			start: message => {
				state.streamMessage = message;
				return events.dispatchSessionEvent({ type: "message_start", message });
			},
			update: message => {
				state.streamMessage = message;
				return events.dispatchSessionEvent({
					type: "message_update",
					message,
					assistantMessageEvent: {
						type: "toolcall_end",
						contentIndex: message.content.indexOf(CALL),
						toolCall: CALL,
						partial: message,
					},
				});
			},
			end: message => {
				state.streamMessage = undefined;
				manager.appendMessage(message);
				return events.dispatchSessionEvent({ type: "message_end", message });
			},
			toolStart: (call = CALL) =>
				events.dispatchSessionEvent({
					type: "tool_execution_start",
					toolCallId: call.id,
					toolName: call.name,
					args: call.arguments,
				}),
			toolEnd: (call = CALL, result = RESULT) =>
				events.dispatchSessionEvent({
					type: "tool_execution_end",
					toolCallId: call.id,
					toolName: call.name,
					result,
					isError: false,
				}),
		};
		chat.atFirstChunk(() => {
			chat.sendPrompt("HELD_PROMPT");
			chat.startStreaming();
			state.isStreaming = true;
			during(live);
		});
		const queued = Promise.withResolvers<void>();
		// Called once the replay commits, in the tick that queues the restore of the live reply.
		const restore = events.restorePendingToolResults.bind(events);
		events.restorePendingToolResults = () => {
			restore();
			queued.resolve();
		};
		const done = chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		await queued.promise;
		const before = chat.text();
		gate.resolve();
		await done;
		await events.runSerialized(async () => {});
		return { before, after: chat.text() };
	}

	it("draws a saved reply once when its queued end runs after the replay", async () => {
		const partial = toolReply([line("HELD_PREFIX"), CALL]);
		const final = toolReply([...partial.content, line("HELD_AFTER_TOOL")], { timestamp: partial.timestamp });
		const { before, after } = await replayWithHeldQueue(live => {
			void live.start(partial);
			live.hold();
			live.chat.runCalls.add(CALL.id);
			void live.end(final);
		});
		expect(count(before, "HELD_AFTER_TOOL")).toBe(0);
		expect(count(after, "HELD_AFTER_TOOL")).toBe(1);
	});

	it("shows a call's result once when the saved call and result come before their queued execution events", async () => {
		const { before, after } = await replayWithHeldQueue(live => {
			const first = toolReply([]);
			void live.start(first);
			live.hold();
			void live.end(toolReply([CALL], { timestamp: first.timestamp }));
			void live.toolStart();
			void live.toolEnd();
			live.manager.appendMessage(RESULT);
		});
		expect(count(before, "HELD_TOOL_OUTPUT")).toBe(0);
		expect(count(after, "HELD_COMMAND")).toBe(1);
		expect(count(after, "HELD_TOOL_OUTPUT")).toBe(1);
	});

	it("shows a saved reply's request usage once when its queued end runs after the replay", async () => {
		const usage = { "display.usage.items": ["request.duration"] };
		await initSettings(usage);
		const first = reply("HELD_PARTIAL");
		const { before, after } = await replayWithHeldQueue(live => {
			void live.start(first);
			live.hold();
			void live.end(
				reply("HELD_BILLED_REPLY", {
					timestamp: first.timestamp,
					duration: 5160,
					usage: { ...ZERO_USAGE, input: 1 },
				}),
			);
		}, usage);
		const tookRows = (shown: string) => shown.split("\n").filter(row => row.includes("took "));
		expect(tookRows(before)).toHaveLength(0);
		expect(count(after, "HELD_BILLED_REPLY")).toBe(1);
		expect(tookRows(after)).toHaveLength(1);
	});

	it("shows the newest progress of a tool still running when the replay commits", async () => {
		const partial = toolReply([line("HELD_RUNNING_REPLY"), CALL]);
		const progress = {
			type: "tool_execution_update" as const,
			toolCallId: CALL.id,
			toolName: CALL.name,
			args: CALL.arguments,
			partialResult: { content: [line("HELD_LIVE_PROGRESS")], details: undefined },
		};
		const { after } = await replayWithHeldQueue(live => {
			Object.assign(live.chat.ctx.session, { activeToolExecutionUpdates: () => [progress] });
			void live.start(partial);
			void live.update(partial);
			live.chat.runCalls.add(CALL.id);
			void live.end(partial);
			void live.toolStart();
			void live.chat.events.dispatchSessionEvent(progress);
		});
		expect(count(after, "HELD_COMMAND")).toBe(1);
		expect(count(after, "HELD_LIVE_PROGRESS")).toBe(1);
	});

	it("draws a saved reply once when both its start and end waited in the queue", async () => {
		const { before, after } = await replayWithHeldQueue(live => {
			live.hold();
			const first = reply("");
			void live.start(first);
			void live.end(reply("HELD_WHOLE_REPLY", { timestamp: first.timestamp }));
		});
		expect(count(before, "HELD_WHOLE_REPLY")).toBe(0);
		expect(count(after, "HELD_WHOLE_REPLY")).toBe(1);
	});

	it("shows a saved grouped read once when its execution events waited in the queue", async () => {
		const read: ToolCall = {
			type: "toolCall",
			id: "held-read",
			name: "read",
			arguments: { path: "HELD_READ_PATH.txt" },
		};
		const readResult: ToolResultMessage = { ...RESULT, toolCallId: read.id, toolName: read.name };
		const { before, after } = await replayWithHeldQueue(live => {
			const first = toolReply([]);
			void live.start(first);
			live.hold();
			void live.end(toolReply([read], { timestamp: first.timestamp }));
			void live.toolStart(read);
			void live.toolEnd(read, readResult);
			live.manager.appendMessage(readResult);
		});
		expect(count(before, "HELD_READ_PATH")).toBe(0);
		expect(count(after, "HELD_READ_PATH")).toBe(1);
	});
});

interface HeldQueue {
	readonly manager: SessionManager;
	readonly chat: ReturnType<typeof liveChat>;
	/** Keep the event queue busy until the replay committed. */
	readonly hold: () => void;
	readonly start: (message: AssistantMessage) => Promise<void>;
	readonly update: (message: AssistantMessage) => Promise<void>;
	/** The reply is saved and its `message_end` sent. */
	readonly end: (message: AssistantMessage) => Promise<void>;
	readonly toolStart: (call?: ToolCall) => Promise<void>;
	readonly toolEnd: (call?: ToolCall, result?: ToolResultMessage) => Promise<void>;
}

const EDIT_ARGS = { path: "/tmp/held-edit.ts", old_string: "old", new_string: "HELD_PROPOSED_EDIT" };
const EDIT: ToolCall = { type: "toolCall", id: "held-edit", name: "edit", arguments: EDIT_ARGS };
/** The session's edit tool: its approval waits for the call's final diff preview. */
const editTool = (name: string) => (name === "edit" ? ({ mode: "replace" } as unknown as AgentTool) : undefined);
/** The edit's diff preview as it streams; `streaming: false` is the final diff. */
const editPreview = (generation: number, streaming: boolean) =>
	({
		type: "tool_stream_update",
		toolCallId: EDIT.id,
		toolName: EDIT.name,
		update: {
			generation,
			streaming,
			files: [{ path: EDIT_ARGS.path, diff: "@@ -1 +1 @@\n-old\n+HELD_PROPOSED_EDIT", firstChangedLine: 1 }],
		},
	}) as AgentSessionEvent;
const editCallDone = (message: AssistantMessage): AgentSessionEvent => ({
	type: "message_update",
	message,
	assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: EDIT, partial: message },
});
const editStart: AgentSessionEvent = {
	type: "tool_execution_start",
	toolCallId: EDIT.id,
	toolName: EDIT.name,
	args: EDIT_ARGS,
};

describe("the event chain around a rebuild", () => {
	it("asks a call's approval once the start replay commits, and shows its diff preview once", async () => {
		const approvals = approvalPreviewRunner();
		const chat = liveChat(longSession(), {}, { extensionRunner: approvals.extensionRunner, getToolByName: editTool });
		const { events } = chat;
		const state = chat.ctx.session.agent.state as { streamMessage?: AgentMessage; isStreaming?: boolean };
		let committed = false;
		let askedBeforeCommit: boolean | undefined;
		chat.atFirstChunk(() => {
			chat.sendPrompt("APPROVAL_PROMPT");
			chat.startStreaming();
			state.isStreaming = true;
			const message = reply("", { content: [EDIT], stopReason: "toolUse" });
			state.streamMessage = message;
			chat.runCalls.add(EDIT.id);
			void events.dispatchSessionEvent({ type: "message_start", message });
			void events.dispatchSessionEvent(editPreview(1, true));
			void events.dispatchSessionEvent(editCallDone(message));
			void events.dispatchSessionEvent(editPreview(2, false));
			void events.dispatchSessionEvent(editStart);
			void approvals.ask(EDIT.id).then(() => {
				askedBeforeCommit = !committed;
			});
		});

		await chat.ctx.renderInitialMessages({
			preserveExistingChat: true,
			onCommit: () => {
				committed = true;
			},
		});
		await events.runSerialized(async () => {});

		expect(askedBeforeCommit).toBe(false);
		const card = chat.ctx.pendingTools.get(EDIT.id);
		expect(JSON.stringify(card?.call?.state().renderContext?.streamPreview)).toContain("HELD_PROPOSED_EDIT");
		expect(count(chat.text(), "held-edit.ts")).toBe(1);
	});

	it("lets the chain go when the replay fails: the events behind it draw, and an approval waits for its diff preview again", async () => {
		const approvals = approvalPreviewRunner();
		const chat = liveChat(longSession(), {}, { extensionRunner: approvals.extensionRunner, getToolByName: editTool });
		const { events } = chat;
		chat.atFirstChunk(() => {
			chat.sendPrompt("BEHIND_FAILED_REPLAY");
			throw new Error("replay failed");
		});

		await expect(chat.ctx.renderInitialMessages({ preserveExistingChat: true })).rejects.toThrow("replay failed");
		await events.runSerialized(async () => {});
		expect(count(chat.text(), "BEHIND_FAILED_REPLAY")).toBe(1);

		const message = reply("", { content: [EDIT], stopReason: "toolUse" });
		await events.dispatchSessionEvent({ type: "message_start", message });
		await events.dispatchSessionEvent(editPreview(1, true));
		await events.dispatchSessionEvent(editCallDone(message));
		let asked = false;
		const asking = approvals.ask(EDIT.id).then(() => {
			asked = true;
		});
		await events.dispatchSessionEvent(editStart);
		await events.runSerialized(async () => {});
		expect(asked).toBe(false);
		await events.dispatchSessionEvent(editPreview(2, false));
		await asking;
		expect(asked).toBe(true);
	});

	it("lets the chain go when a newer rebuild supersedes the start replay: what arrived meanwhile draws once", async () => {
		const manager = longSession();
		const chat = liveChat(manager);
		const { events } = chat;
		const state = chat.ctx.session.agent.state as { streamMessage?: AgentMessage; isStreaming?: boolean };
		const partial = reply("NEWER_PARTIAL");
		const final = reply("NEWER_FINAL", { timestamp: partial.timestamp });
		let newer: Promise<void> | undefined;
		let ended: Promise<void> | undefined;
		chat.atFirstChunk(() => {
			// The reply ends while the newer rebuild builds.
			chat.atFirstChunk(() => {
				state.streamMessage = undefined;
				manager.appendMessage(final);
				ended = events.dispatchSessionEvent({ type: "message_end", message: final });
			});
			// A rebuild such as a rewind's or `/tree`'s: it replaces the chat the start replay draws.
			newer = chat.ctx.renderInitialMessages();
			chat.sendPrompt("BETWEEN_REBUILDS");
			chat.startStreaming();
			state.isStreaming = true;
			state.streamMessage = partial;
			void events.dispatchSessionEvent({ type: "message_start", message: partial });
		});

		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		await newer;
		await ended;
		await events.runSerialized(async () => {});

		expect(ended).toBeDefined();
		const shown = chat.text();
		expect(count(shown, "BETWEEN_REBUILDS")).toBe(1);
		expect(count(shown, "NEWER_FINAL")).toBe(1);
		expect(count(shown, "NEWER_PARTIAL")).toBe(0);
	});

	it("draws a reply still streaming when a newer rebuild commits once, below its prompt, and completes it", async () => {
		const manager = longSession();
		const chat = liveChat(manager);
		const { events } = chat;
		const state = chat.ctx.session.agent.state as { streamMessage?: AgentMessage; isStreaming?: boolean };
		const partial = reply("STREAMING_START");
		let newer: Promise<void> | undefined;
		chat.atFirstChunk(() => {
			// A rebuild such as a rewind's: it commits while the reply streams, not yet saved.
			newer = chat.ctx.renderInitialMessages();
			chat.sendPrompt("STREAMING_PROMPT");
			chat.startStreaming();
			state.isStreaming = true;
			state.streamMessage = partial;
			void events.dispatchSessionEvent({ type: "message_start", message: partial });
		});

		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		await newer;
		await events.runSerialized(async () => {});
		expect(
			manager.getBranch().some(e => e.type === "message" && e.message.role === "assistant" && e.message === partial),
		).toBe(false);
		const final = reply("STREAMING_START STREAMING_END", { timestamp: partial.timestamp });
		state.streamMessage = final;
		await events.dispatchSessionEvent({
			type: "message_update",
			message: final,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " STREAMING_END", partial: final },
		});
		state.streamMessage = undefined;
		manager.appendMessage(final);
		await events.dispatchSessionEvent({ type: "message_end", message: final });
		await events.runSerialized(async () => {});

		const shown = chat.text();
		expect(count(shown, "STREAMING_PROMPT")).toBe(1);
		expect(count(shown, "STREAMING_START")).toBe(1);
		expect(count(shown, "STREAMING_END")).toBe(1);
		expect(shown.indexOf("STREAMING_PROMPT")).toBeLessThan(shown.indexOf("STREAMING_START"));
	});
});

interface DrawnCard {
	readonly id: string;
	readonly pass: number;
	readonly staged: boolean;
	readonly tool: PendingTool;
}

interface LiveReply {
	readonly chat: ReturnType<typeof liveChat>;
	readonly cards: readonly DrawnCard[];
	readonly send: (event: AgentSessionEvent) => Promise<void>;
	/** A reply starts streaming: its `message_start` and its first deltas. */
	readonly startReply: (partial: AssistantMessage) => void;
	/** The reply is saved and its `message_end` sent. */
	readonly endReply: (final: AssistantMessage) => Promise<void>;
	/** A call's result is saved and its `message_end` sent. */
	readonly saveResult: (call: ToolCall, output: string, details?: unknown) => Promise<void>;
	readonly start: (call: ToolCall) => Promise<void>;
	readonly end: (call: ToolCall, output: string, details?: unknown) => Promise<void>;
}

describe("the hold of the start replay", () => {
	/** Whether a reply's update, sent once the replay is done, waits to merge with the next, as before the replay. */
	async function updatesMerge(chat: ReturnType<typeof liveChat>): Promise<boolean> {
		const { events } = chat;
		const message = reply("AFTER_HOLD");
		await events.dispatchSessionEvent({ type: "message_start", message });
		const handled: AgentSessionEvent[] = [];
		const handle = events.handleEvent.bind(events);
		events.handleEvent = async (event: AgentSessionEvent) => {
			handled.push(event);
			await handle(event);
		};
		const update: AgentSessionEvent = {
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "AFTER_HOLD", partial: message },
		};
		await events.dispatchSessionEvent(update);
		return !handled.includes(update);
	}

	it("ends when the start replay fails", async () => {
		const chat = liveChat(longSession());
		chat.atFirstChunk(() => {
			throw new Error("START_REPLAY_FAILED");
		});

		await expect(chat.ctx.renderInitialMessages({ preserveExistingChat: true })).rejects.toThrow(
			"START_REPLAY_FAILED",
		);

		expect(await updatesMerge(chat)).toBe(true);
	});

	it("ends when a newer replay supersedes the start replay", async () => {
		const chat = liveChat(longSession());
		let newer: Promise<void> | undefined;
		chat.atFirstChunk(() => {
			newer = chat.ctx.renderInitialMessages();
		});

		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		await newer;
		await chat.events.runSerialized(async () => {});

		expect(await updatesMerge(chat)).toBe(true);
	});

	it("draws a reply that restarted and streamed while the start replay built once, below its prompt", async () => {
		const chat = liveChat(longSession());
		const { events } = chat;
		const state = chat.ctx.session.agent.state as { streamMessage?: AgentMessage; isStreaming?: boolean };
		chat.atFirstChunk(() => {
			chat.sendPrompt("TEXT_PROMPT");
			chat.startStreaming();
			state.isStreaming = true;
			const partial = reply("");
			state.streamMessage = partial;
			void events.dispatchSessionEvent({ type: "message_start", message: partial });
			// The provider starts the reply over, as a replayed stream does.
			const restarted = reply("", { timestamp: partial.timestamp });
			state.streamMessage = restarted;
			void events.dispatchSessionEvent({
				type: "message_update",
				message: restarted,
				assistantMessageEvent: { type: "start", partial: restarted },
			});
			const grown = reply("STREAMED_TEXT", { timestamp: partial.timestamp });
			state.streamMessage = grown;
			void events.dispatchSessionEvent({
				type: "message_update",
				message: grown,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "STREAMED_TEXT", partial: grown },
			});
		});

		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		// The transcript shows a reply's text once the reply ends.
		const final = reply("STREAMED_TEXT FINAL_TEXT");
		state.streamMessage = undefined;
		chat.ctx.sessionManager.appendMessage(final);
		await events.dispatchSessionEvent({ type: "message_end", message: final });
		await events.runSerialized(async () => {});

		const text = chat.text();
		expect(count(text, "TEXT_PROMPT")).toBe(1);
		expect(count(text, "STREAMED_TEXT")).toBe(1);
		expect(count(text, "FINAL_TEXT")).toBe(1);
		expect(text.indexOf("TEXT_PROMPT")).toBeLessThan(text.indexOf("STREAMED_TEXT"));
	});

	it("ends when a newer attachment skips the start replay's restore", async () => {
		const chat = liveChat(longSession());
		const { events } = chat;
		const gate = Promise.withResolvers<void>();
		// A link still running when the replay commits: the restore queues behind it.
		chat.atFirstChunk(() => void events.runSerialized(() => gate.promise));
		const queued = Promise.withResolvers<void>();
		const restore = events.restorePendingToolResults.bind(events);
		events.restorePendingToolResults = () => {
			restore();
			queued.resolve();
		};
		const done = chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		await queued.promise;
		// As a teardown or a focus request does before it attaches.
		chat.focus.dispose();
		gate.resolve();
		await done;
		await events.runSerialized(async () => {});

		expect(await updatesMerge(chat)).toBe(true);
	});

	it("ends, and lets go of what the start replay showed, after the link of an event held behind it fails", async () => {
		const chat = liveChat(longSession());
		const { events } = chat;
		// While held events wait, each later replay's commit adds its transcript to what the start replay showed.
		let collected = 0;
		const holdShown = events.holdShown.bind(events);
		events.holdShown = (shown, collect) =>
			holdShown(shown, context => {
				collected++;
				collect(context);
			});
		const handle = events.handleEvent.bind(events);
		const failing: AgentSessionEvent = { type: "agent_start" };
		events.handleEvent = async (event: AgentSessionEvent) => {
			if (event === failing) throw new Error("HELD_LINK_FAILED");
			await handle(event);
		};
		let failed: Promise<unknown> | undefined;
		chat.atFirstChunk(() => {
			failed = events.dispatchSessionEvent(failing).catch((error: unknown) => error);
		});
		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		await events.runSerialized(async () => {});

		expect(String(await failed)).toContain("HELD_LINK_FAILED");
		events.handleEvent = handle;
		expect(await updatesMerge(chat)).toBe(true);
		await chat.ctx.renderInitialMessages();
		expect(collected).toBe(0);
	});

	it("resolves, and later events draw as before, when the restore after its commit fails", async () => {
		const chat = liveChat(longSession());
		chat.events.restorePendingReply = () => {
			throw new Error("RESTORE_FAILED");
		};

		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		await chat.events.runSerialized(async () => {});

		expect(await updatesMerge(chat)).toBe(true);
	});
});

describe("the start replay and a rewrite of the session", () => {
	it("starts over when a branch summary moves the leaf while it builds, and draws the old branch nowhere", async () => {
		const manager = SessionManager.inMemory();
		const root = manager.appendMessage({ role: "user", content: "SHARED_ROOT", timestamp: 1 });
		manager.appendMessage({ role: "user", content: "OLD_BRANCH", timestamp: 2 });
		const chat = liveChat(manager);
		const draw = chat.ctx.renderSessionContextIncrementally;
		let armed = true;
		chat.ctx.renderSessionContextIncrementally = async (...args) => {
			await draw(...args);
			if (!armed) return;
			armed = false;
			manager.branchWithSummary(root, "NEW_BRANCH_SUMMARY");
		};

		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		await chat.events.runSerialized(async () => {});

		expect(chat.passes).toHaveLength(2);
		expect(chat.text()).not.toContain("OLD_BRANCH");
		expect(count(chat.text(), "SHARED_ROOT")).toBe(1);
	});
});

describe("the start replay and the entries saved while it builds", () => {
	/** Runs the start replay with `meanwhile` at its first chunk; returns the transcript text once all events drew. */
	async function startWith(chat: ReturnType<typeof liveChat>, meanwhile: () => void): Promise<string> {
		chat.atFirstChunk(meanwhile);
		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		await chat.events.runSerialized(async () => {});
		return chat.wholeText();
	}

	it("draws a `!` run that ended while it built once, below the history", async () => {
		const manager = longSession();
		const chat = liveChat(manager);
		const text = await startWith(chat, () => {
			// As the `!` command does: the card now, the record when it ends, and no session event.
			const run = new ExecRun({ kind: "bash", source: "echo BANG_CMD", excluded: false });
			const presentation = chat.ctx.presentExecRun(run, { deferred: false });
			const message: BashExecutionMessage = {
				role: "bashExecution",
				command: "echo BANG_CMD",
				output: "BANG_OUTPUT",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: Date.now(),
			};
			manager.appendMessage(message);
			presentation.record(message);
			run.setComplete(0, false);
		});

		expect(count(text, "echo BANG_CMD")).toBe(1);
		expect(text.indexOf("AFTER_1_REPLY_END")).toBeLessThan(text.indexOf("echo BANG_CMD"));
	});

	it("draws a row saved with no event while it built (a fleet row) once, below the history", async () => {
		const manager = longSession();
		const chat = liveChat(manager);
		const text = await startWith(chat, () => {
			// As a fleet row is recorded: saved, then drawn by its writer, and no session event.
			const timestamp = Date.now();
			manager.appendCustomMessageEntry("fleet-probe", "FLEET_ROW_END", true, undefined, "agent", timestamp, true);
			chat.helpers.addMessageToChat({
				role: "custom",
				customType: "fleet-probe",
				content: "FLEET_ROW_END",
				display: true,
				details: undefined,
				excludeFromContext: true,
				timestamp,
			} as AgentMessage);
		});

		expect(count(text, "FLEET_ROW_END")).toBe(1);
		expect(text.indexOf("AFTER_1_REPLY_END")).toBeLessThan(text.indexOf("FLEET_ROW_END"));
	});

	it("makes one pass when only a prompt and a setting change were saved while it built", async () => {
		const manager = longSession();
		const chat = liveChat(manager);
		const text = await startWith(chat, () => {
			chat.sendPrompt("HELD_PROMPT_END");
			manager.appendThinkingLevelChange("high");
		});

		expect(chat.passes).toHaveLength(1);
		expect(count(text, "HELD_PROMPT_END")).toBe(1);
		expect(text.indexOf("AFTER_1_REPLY_END")).toBeLessThan(text.indexOf("HELD_PROMPT_END"));
	});
});

describe("the start replay and the first frame of the history", () => {
	/** Turns of a prompt, a bash call with its output and a reply. */
	function history(): SessionManager {
		const manager = SessionManager.inMemory();
		for (let index = 0; index < 20; index++) {
			manager.appendMessage({ role: "user", content: `PROMPT_${index}`, timestamp: Date.now() });
			const call: ToolCall = { type: "toolCall", id: `call_${index}`, name: "bash", arguments: { command: "ls" } };
			manager.appendMessage(reply("", { content: [call], stopReason: "toolUse" }));
			const content = [{ type: "text" as const, text: `OUTPUT_${index}` }];
			manager.appendMessage({
				role: "toolResult",
				toolCallId: call.id,
				toolName: "bash",
				content,
				isError: false,
				timestamp: 1,
			});
			manager.appendMessage(reply(`REPLY_${index}`));
		}
		return manager;
	}

	for (const screen of ["inline", "fullscreen"] as const) {
		it(`paints every history block before it commits, so the first frame paints none (${screen})`, async () => {
			const chat = liveChat(history());
			const term = createTestTerminal(() => ({ main: chat.ctx.shell.transcript.nodes }), {
				columns: 100,
				rows: 40,
				screen: () => screen,
			});
			const { backend } = term;
			// As the terminal host attaches the transcript.
			chat.ctx.shell.transcript.attach({
				retired: node => backend.retired(node),
				contentInHistory: node => backend.contentInHistory(node),
				replayHistory: options => backend.replayHistory(options),
				redescribe: () => {},
				renew: () => {},
				paintAhead: node => backend.paintAhead(node),
			});
			// A block's painter reads its content once per paint: count those reads from the commit on.
			let painted = 0;
			const count = () => {
				for (const node of chat.ctx.shell.transcript.nodes()) {
					const children = node.children;
					Object.defineProperty(node, "children", { value: () => (painted++, children()) });
				}
			};
			await chat.ctx.renderInitialMessages({ preserveExistingChat: true, onCommit: count });
			term.render();

			expect(painted).toBe(0);
			expect((term.fullscreen() ?? term.screen()).join("\n")).toContain("REPLY_19");
			// Another width paints them again, and the count sees it.
			term.resize(90, 40);
			expect(painted).toBeGreaterThan(0);
			term.dispose();
		});
	}

	/** Attaches a host that counts the blocks painted ahead in each pass (by `chat.passes`); `onPaint` gets the total. */
	function countPaints(chat: ReturnType<typeof liveChat>, onPaint: (total: number) => void = () => {}) {
		const term = createTestTerminal(() => ({ main: chat.ctx.shell.transcript.nodes }), { columns: 100, rows: 40 });
		const perPass: number[] = [];
		let total = 0;
		chat.ctx.shell.transcript.attach({
			retired: node => term.backend.retired(node),
			contentInHistory: node => term.backend.contentInHistory(node),
			replayHistory: options => term.backend.replayHistory(options),
			redescribe: () => {},
			renew: () => {},
			paintAhead: node => {
				const pass = chat.passes.length - 1;
				perPass[pass] = (perPass[pass] ?? 0) + 1;
				term.backend.paintAhead(node);
				onPaint(++total);
			},
		});
		return { term, perPass };
	}

	it("paints no block of a pass that starts over", async () => {
		const manager = history();
		const chat = liveChat(manager);
		const { term, perPass } = countPaints(chat);
		// A row saved with no event while the first pass builds starts that pass over.
		chat.atFirstChunk(() => {
			manager.appendCustomMessageEntry("fleet-probe", "FLEET_ROW_END", true, undefined, "agent", Date.now(), true);
		});
		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });

		expect(chat.passes).toHaveLength(2);
		expect(perPass[0] ?? 0).toBe(0);
		expect(perPass[1]).toBeGreaterThan(0);
		term.dispose();
	});

	it("paints ahead in one pass only: a row saved while the first pass paints starts a pass that paints nothing", async () => {
		const manager = history();
		const chat = liveChat(manager);
		const { term, perPass } = countPaints(chat, total => {
			if (total === 1) {
				manager.appendCustomMessageEntry(
					"fleet-probe",
					"FLEET_ROW_END",
					true,
					undefined,
					"agent",
					Date.now(),
					true,
				);
			}
		});
		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		term.render();

		expect(chat.passes).toHaveLength(2);
		expect(perPass[0]).toBeGreaterThan(1);
		expect(perPass[1] ?? 0).toBe(0);
		expect(count(chat.wholeText(), "FLEET_ROW_END")).toBe(1);
		term.dispose();
	});

	it("stops painting a replay that a newer one replaced, before its next block", async () => {
		const chat = liveChat(history());
		let newer: Promise<void> | undefined;
		// A newer replay of the same session, asked for when the start replay has painted 5 blocks.
		const { term, perPass } = countPaints(chat, total => {
			if (total === 5) newer = chat.ctx.renderInitialMessages();
		});
		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		await newer;

		expect(perPass[0]).toBe(5);
		expect(chat.passes).toHaveLength(2);
		expect(perPass[1]).toBeGreaterThan(0);
		expect(chat.wholeText()).toContain("REPLY_19");
		term.dispose();
	});

	/** Saves a row without events at the first yield of each pass that yields; gives the count saved. */
	function saveEachPass(chat: ReturnType<typeof liveChat>, manager: SessionManager): () => number {
		let saved = 0;
		let pass = -1;
		const save = () => {
			if (pass !== chat.passes.length) {
				pass = chat.passes.length;
				manager.appendCustomMessageEntry(
					"fleet-probe",
					`FLEET_${saved++}_END`,
					true,
					undefined,
					"agent",
					Date.now(),
					true,
				);
			}
			chat.atFirstChunk(save);
		};
		chat.atFirstChunk(save);
		return () => saved;
	}

	for (const [name, options] of [
		["the start replay", { preserveExistingChat: true }],
		["a replay", {}],
	] as const) {
		it(`draws the last pass in one piece when each pass meets a row saved without events, so none stays hidden (${name})`, async () => {
			const manager = history();
			const chat = liveChat(manager);
			const saved = saveEachPass(chat, manager);
			await chat.ctx.renderInitialMessages(options);

			const text = chat.wholeText();
			// How often each saved row shows: once each.
			expect(Array.from({ length: saved() }, (_, row) => count(text, `FLEET_${row}_END`))).toEqual([1, 1, 1, 1]);
			expect(count(text, "REPLY_19")).toBe(1);
			expect(chat.passes.map(pass => pass.sync)).toEqual([false, false, false, false, true]);
		});
	}

	it("lets input run between the start replay's context build and its first chunk; a row saved then shows once", async () => {
		const manager = history();
		const chat = liveChat(manager);
		const view = chat.ctx.viewSession;
		const build = view.buildTranscriptSessionContext.bind(view);
		// The passes begun when the first macrotask after the first context build runs (-1: it did not run).
		let passesAtYield: number | undefined;
		view.buildTranscriptSessionContext = options => {
			const context = build(options);
			if (passesAtYield === undefined) {
				passesAtYield = -1;
				setImmediate(() => {
					passesAtYield = chat.passes.length;
					manager.appendCustomMessageEntry(
						"fleet-probe",
						"YIELD_ROW_END",
						true,
						undefined,
						"agent",
						Date.now(),
						true,
					);
				});
			}
			return context;
		};
		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });

		const text = chat.wholeText();
		expect(passesAtYield).toBe(0);
		expect(chat.passes.map(pass => pass.sync)).toEqual([false, false]);
		expect(count(text, "YIELD_ROW_END")).toBe(1);
		expect(count(text, "REPLY_19")).toBe(1);
	});

	for (const [name, options] of [
		["the start replay", { preserveExistingChat: true }],
		["a replay", {}],
	] as const) {
		it(`draws every row a writer saves at each turn of input from the first context build to the commit (${name})`, async () => {
			const manager = history();
			const chat = liveChat(manager);
			const transcript = chat.ctx.shell.transcript;
			const commit = transcript.commit.bind(transcript);
			let committed = false;
			transcript.commit = (...args: Parameters<typeof commit>) => {
				committed = true;
				return commit(...args);
			};
			// The passes begun at each save: the first save is the turn after the first context build.
			const passesAtSave: number[] = [];
			const write = () => {
				if (committed) return;
				manager.appendCustomMessageEntry(
					"fleet-probe",
					`WRITER_${passesAtSave.length}_END`,
					true,
					undefined,
					"agent",
					Date.now(),
					true,
				);
				passesAtSave.push(chat.passes.length);
				setImmediate(write);
			};
			const view = chat.ctx.viewSession;
			const build = view.buildTranscriptSessionContext.bind(view);
			let started = false;
			view.buildTranscriptSessionContext = buildOptions => {
				const context = build(buildOptions);
				if (!started) {
					started = true;
					setImmediate(write);
				}
				return context;
			};
			await chat.ctx.renderInitialMessages(options);

			const text = chat.wholeText();
			expect(passesAtSave[0]).toBe(0);
			expect(chat.passes.map(pass => pass.sync)).toEqual([false, false, false, false, true]);
			// How often each saved row shows: once each.
			expect(passesAtSave.map((_, row) => count(text, `WRITER_${row}_END`))).toEqual(passesAtSave.map(() => 1));
			expect(count(text, "REPLY_19")).toBe(1);
		});
	}

	for (const [name, options, withEvents] of [
		["the start replay", { preserveExistingChat: true }, true],
		["a replay", {}, false],
	] as const) {
		it(`resolves the link of a reply saved during the fourth link-resolve call before the one-piece pass draws it (${name})`, async () => {
			const manager = history();
			manager.appendMessage(reply("EARLY_LINK_END see [a](./EARLY.md)"));
			const chat = liveChat(manager);
			const saved = saveEachPass(chat, manager);
			const late = reply("LATE_LINK_END see [u](./LATE.md)");
			const asked: string[][] = [];
			Object.assign(chat.ctx, {
				resolveAssistantMessageLinkHrefs: async (hrefs: readonly string[]) => {
					asked.push([...hrefs]);
					if (asked.length === 4) {
						manager.appendMessage(late);
						if (withEvents) {
							void chat.events.dispatchSessionEvent({ type: "message_start", message: late });
							void chat.events.dispatchSessionEvent({ type: "message_end", message: late });
						}
					}
					return new Map(hrefs.map(href => [href, `/abs/${href}`]));
				},
			});
			await chat.ctx.renderInitialMessages(options);
			await chat.events.runSerialized(async () => {});

			expect(asked).toHaveLength(5);
			expect(asked[4]).toContain("./LATE.md");
			expect(getAssistantMessageLinkTargets(chat.ctx).get("./LATE.md")).toBe("/abs/./LATE.md");
			expect(chat.passes.map(pass => pass.sync)).toEqual([false, false, false, false, true]);
			const text = chat.wholeText();
			expect(count(text, "LATE_LINK_END")).toBe(1);
			expect(Array.from({ length: saved() }, (_, row) => count(text, `FLEET_${row}_END`))).toEqual([1, 1, 1, 1]);
		});
	}
});

describe("a newer replay that takes the start replay's place before it commits", () => {
	/**
	 * A prompt is saved and announced at the start replay's first chunk, then `then` asks for a newer
	 * replay. Returns the transcript text once both replays and the held events are done.
	 */
	async function heldThen(chat: ReturnType<typeof liveChat>, then: () => Promise<unknown>): Promise<string> {
		let newer: Promise<unknown> | undefined;
		chat.atFirstChunk(() => {
			chat.sendPrompt("HELD_PROMPT_END");
			newer = then();
		});
		await chat.ctx.renderInitialMessages({ preserveExistingChat: true });
		await newer;
		await chat.events.runSerialized(async () => {});
		return chat.wholeText();
	}

	it("draws a prompt the newer replay's branch move left behind nowhere", async () => {
		const manager = longSession();
		const chat = liveChat(manager);
		const early = manager.getEntries()[40]?.id;
		if (!early) throw new Error("no entry 40");
		const text = await heldThen(chat, () => {
			manager.branch(early);
			chat.events.resetTranscriptAnchors();
			return chat.ctx.renderInitialMessages({ clearTerminalHistory: true });
		});

		expect(text).toContain("OLD_19_REPLY_END");
		expect(text).not.toContain("AFTER_1_REPLY_END");
		expect(text).not.toContain("HELD_PROMPT_END");
	});

	for (const startsWhile of ["the reply streams", "the reply ended"] as const) {
		it(`draws a call the newer replay's branch move left behind nowhere (it starts while ${startsWhile})`, async () => {
			const manager = longSession();
			const chat = liveChat(manager);
			const early = manager.getEntries()[40]?.id;
			if (!early) throw new Error("no entry 40");
			const state = chat.ctx.session.agent.state as { streamMessage?: AgentMessage };
			const call: ToolCall = {
				type: "toolCall",
				id: "held-call",
				name: "bash",
				arguments: { command: "echo HELD_COMMAND_END" },
			};
			const send = (event: AgentSessionEvent) => void chat.events.dispatchSessionEvent(event);
			const start: AgentSessionEvent = {
				type: "tool_execution_start",
				toolCallId: call.id,
				toolName: call.name,
				args: call.arguments,
			};
			const text = await heldThen(chat, () => {
				const partial = reply("", {
					content: [{ type: "text", text: "HELD_REPLY_END" }, call],
					stopReason: "toolUse",
				});
				state.streamMessage = partial;
				send({ type: "message_start", message: partial });
				if (startsWhile === "the reply streams") send(start);
				state.streamMessage = undefined;
				manager.appendMessage(partial);
				send({ type: "message_end", message: partial });
				if (startsWhile === "the reply ended") send(start);
				send({
					type: "tool_execution_update",
					toolCallId: call.id,
					toolName: call.name,
					args: call.arguments,
					partialResult: { content: [{ type: "text", text: "HELD_PROGRESS_END" }] },
				});
				send({
					type: "tool_execution_end",
					toolCallId: call.id,
					toolName: call.name,
					result: { content: [{ type: "text", text: "HELD_OUTPUT_END" }] },
					isError: false,
				});
				manager.branch(early);
				chat.events.resetTranscriptAnchors();
				return chat.ctx.renderInitialMessages({ clearTerminalHistory: true });
			});

			expect(text).toContain("OLD_19_REPLY_END");
			for (const held of [
				"HELD_PROMPT_END",
				"HELD_REPLY_END",
				"HELD_COMMAND_END",
				"HELD_PROGRESS_END",
				"HELD_OUTPUT_END",
			]) {
				expect(text).not.toContain(held);
			}
		});
	}

	for (const moved of [true, false]) {
		it(`keeps one card, with its progress and result, for a call that runs across a newer replay of the same conversation (${moved ? "the rewrite mark moves" : "no rewrite"})`, async () => {
			type Update = Extract<AgentSessionEvent, { type: "tool_execution_update" }>;
			let frames: Update[] = [];
			const manager = longSession();
			const chat = liveChat(manager, {}, { activeToolExecutionUpdates: () => frames });
			const state = chat.ctx.session.agent.state as { streamMessage?: AgentMessage; isStreaming?: boolean };
			const send = (event: AgentSessionEvent) => chat.events.dispatchSessionEvent(event);
			const call: ToolCall = {
				type: "toolCall",
				id: "running-call",
				name: "bash",
				arguments: { command: "echo RUNNING_COMMAND_END" },
			};
			const progress = (text: string): Update => ({
				type: "tool_execution_update",
				toolCallId: call.id,
				toolName: call.name,
				args: call.arguments,
				partialResult: { content: [{ type: "text", text }] },
			});
			let newer: Promise<unknown> | undefined;
			// The run starts while the start replay builds; a newer replay of the same conversation takes its place.
			chat.atFirstChunk(() => {
				void send({ type: "agent_start" });
				chat.sendPrompt("RUN_PROMPT_END");
				chat.startStreaming();
				state.isStreaming = true;
				const toolReply = reply("", {
					content: [{ type: "text", text: "RUN_REPLY_END" }, call],
					stopReason: "toolUse",
				});
				state.streamMessage = toolReply;
				void send({ type: "message_start", message: toolReply });
				state.streamMessage = undefined;
				manager.appendMessage(toolReply);
				void send({ type: "message_end", message: toolReply });
				chat.runCalls.add(call.id);
				void send({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
				frames = [progress("RUN_PROGRESS_ONE_END")];
				void send(frames[0]!);
				if (moved) manager.branch(manager.getLeafId()!);
				newer = chat.ctx.renderInitialMessages({ clearTerminalHistory: true });
			});
			await chat.ctx.renderInitialMessages({ preserveExistingChat: true });
			await newer;
			await chat.events.runSerialized(async () => {});
			frames = [progress("RUN_PROGRESS_TWO_END")];
			await send(frames[0]!);
			expect(count(chat.wholeText(), "RUN_PROGRESS_TWO_END")).toBe(1);
			frames = [];
			const result: ToolResultMessage = {
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: "RUN_OUTPUT_END" }],
				isError: false,
				timestamp: Date.now(),
			};
			await send({ type: "tool_execution_end", toolCallId: call.id, toolName: call.name, result, isError: false });
			manager.appendMessage(result);
			await send({ type: "message_start", message: result });
			await send({ type: "message_end", message: result });

			const text = chat.wholeText();
			expect(count(text, "RUN_PROMPT_END")).toBe(1);
			expect(count(text, "RUNNING_COMMAND_END")).toBe(1);
			expect(count(text, "RUN_OUTPUT_END")).toBe(1);
		});
	}

	it("draws the prompt once when a reload replays the same transcript", async () => {
		const chat = liveChat(longSession());
		const text = await heldThen(chat, () => {
			chat.events.resetTranscriptAnchors();
			return chat.ctx.renderInitialMessages({ clearTerminalHistory: true });
		});

		expect(count(text, "HELD_PROMPT_END")).toBe(1);
	});

	it("draws the prompt once when a rewind replays the same transcript", async () => {
		const chat = liveChat(longSession());
		const text = await heldThen(chat, () => chat.ctx.renderInitialMessages({ clearTerminalHistory: true }));

		expect(count(text, "HELD_PROMPT_END")).toBe(1);
	});

	it("draws the prompt once when the newer replay fails", async () => {
		const chat = liveChat(longSession());
		const draw = chat.ctx.renderSessionContextIncrementally;
		let calls = 0;
		chat.ctx.renderSessionContextIncrementally = async (...args) => {
			await draw(...args);
			if (++calls === 2) throw new Error("NEWER_REPLAY_FAILED");
		};
		let failure: unknown;
		const text = await heldThen(chat, () =>
			chat.ctx.renderInitialMessages({ clearTerminalHistory: true }).catch((error: unknown) => {
				failure = error;
			}),
		);

		expect(String(failure)).toContain("NEWER_REPLAY_FAILED");
		expect(count(text, "HELD_PROMPT_END")).toBe(1);
	});

	it("draws a prompt sent while a reload's replay builds once, below the held one", async () => {
		const chat = liveChat(longSession());
		const draw = chat.ctx.renderSessionContextIncrementally;
		let calls = 0;
		chat.ctx.renderSessionContextIncrementally = async (...args) => {
			if (++calls === 2) chat.atFirstChunk(() => chat.sendPrompt("LATER_PROMPT_END"));
			await draw(...args);
		};
		const text = await heldThen(chat, () => {
			chat.events.resetTranscriptAnchors();
			return chat.ctx.renderInitialMessages({ clearTerminalHistory: true });
		});

		expect(count(text, "HELD_PROMPT_END")).toBe(1);
		expect(count(text, "LATER_PROMPT_END")).toBe(1);
		expect(text.indexOf("HELD_PROMPT_END")).toBeLessThan(text.indexOf("LATER_PROMPT_END"));
	});
});

describe("UiHelpers with a bounded transcript window", () => {
	/** Four turns, a compaction keeping the last of them, two turns after it. */
	function shortHistory() {
		const manager = SessionManager.inMemory();
		const turn = (label: string) => {
			const prompt = manager.appendMessage({ role: "user", content: `${label}_PROMPT_END`, timestamp: Date.now() });
			manager.appendMessage(reply(`${label}_REPLY_END`));
			return prompt;
		};
		turn("BEFORE_0");
		turn("BEFORE_1");
		turn("BEFORE_2");
		const kept = turn("STILL_KEPT");
		manager.appendCompaction("The older turns.", "compacted", kept, 1000);
		turn("AFTER_0");
		const after1 = turn("AFTER_1");
		return { manager, kept, after1 };
	}

	/** Rewind the session to the entry before prompt `id`, as esc-esc and `/tree` do; returns the cut message. */
	function rewindPastPrompt(manager: SessionManager, id: string): AgentMessage {
		const entry = manager.getEntry(id)!;
		if (entry.type !== "message" || entry.parentId === null) throw new Error("expected a non-root prompt");
		manager.branch(entry.parentId);
		return entry.message;
	}

	it("truncates a rewind in place while the window keeps its start", async () => {
		await initSettings({ "display.historyReplayMessages": 2 });
		const { manager, after1 } = shortHistory();
		const chat = liveChat(manager);
		await chat.ctx.renderInitialMessages();

		expect(chat.helpers.truncateTranscriptFromMessage(rewindPastPrompt(manager, after1))).toBe(true);

		expect(chat.text()).toContain("AFTER_0_REPLY_END");
		expect(chat.text()).not.toContain("AFTER_1_PROMPT_END");
	});

	it("replays instead of truncating when a rewind across the compaction moves the window's start", async () => {
		await initSettings({ "display.historyReplayMessages": 2 });
		const { manager, kept } = shortHistory();
		const chat = liveChat(manager);
		await chat.ctx.renderInitialMessages();
		expect(chat.text()).toContain("BEFORE_2_PROMPT_END");
		expect(chat.text()).not.toContain("BEFORE_0_PROMPT_END");

		const truncated = chat.helpers.truncateTranscriptFromMessage(rewindPastPrompt(manager, kept));
		if (!truncated) await chat.ctx.renderInitialMessages({ clearTerminalHistory: true });

		expect(truncated).toBe(false);
		const fresh = liveChat(manager);
		await fresh.ctx.renderInitialMessages();
		for (const marker of ["BEFORE_0_PROMPT_END", "BEFORE_2_REPLY_END"]) {
			expect(fresh.text()).toContain(marker);
			expect(chat.text()).toContain(marker);
		}
		expect(chat.text()).not.toContain("STILL_KEPT_PROMPT_END");
	});

	it.each([
		{ name: "the whole history", limit: 0, job: "started by the call", frame: undefined, drawn: true },
		{ name: "a job the call started", limit: 2, job: "started by the call", frame: undefined, drawn: true },
		// An agent's later turn, or the agent revived after a restart: a job of the id the call's result names.
		{ name: "a job of the call's job id", limit: 2, job: "of its id", frame: undefined, drawn: false },
		{ name: "a later turn that reports on the call", limit: 2, job: "of its id", frame: "running", drawn: false },
		{ name: "a job that reported, then settled", limit: 2, job: undefined, frame: "completed", drawn: false },
		// Control: with no job running, the window leaves the call out and draws no card for it.
		{ name: "no job", limit: 2, job: undefined, frame: undefined, drawn: false },
		// Inside the window the card of a later turn still shows that turn's progress.
		{ name: "a later turn, whole history", limit: 0, job: "of its id", frame: "running", drawn: true },
	] as const)(
		"draws the card of a background task call older than the window only for a job the call started, and no turn of it ($name)",
		async ({ limit, job, frame, drawn }) => {
			await initSettings({ "display.historyReplayMessages": limit });
			const manager = SessionManager.inMemory();
			const call = "background-call";
			manager.appendMessage({ role: "user", content: "START_BACKGROUND_END", timestamp: Date.now() });
			manager.appendMessage(
				reply("Launching", {
					content: [{ type: "toolCall", id: call, name: "task", arguments: {} }],
					stopReason: "toolUse",
				}),
			);
			manager.appendMessage({
				role: "toolResult",
				toolCallId: call,
				toolName: "task",
				isError: false,
				content: [{ type: "text", text: "Still running" }],
				details: { async: { state: "running", jobId: "job-0" } },
				timestamp: Date.now(),
			});
			manager.appendMessage(reply("It is running"));
			const turn = (label: string) => {
				const id = manager.appendMessage({ role: "user", content: label, timestamp: Date.now() });
				manager.appendMessage(reply(label));
				return id;
			};
			turn("RECENT_END");
			manager.appendCompaction("compact history", "compacted", turn("KEPT_END"), 1000);
			const chat = liveChat(manager);
			const running =
				job === "started by the call"
					? [{ id: "job-0", toolCallId: call }]
					: job === "of its id"
						? [{ id: "job-0" }]
						: [];
			const frames = frame
				? [
						{
							type: "tool_execution_update" as const,
							toolCallId: call,
							toolName: "task",
							args: {},
							partialResult: {
								content: [{ type: "text" as const, text: "LATER_TURN_PROGRESS_END" }],
								details: { async: { state: frame, jobId: "job-0" } },
							},
						},
					]
				: [];
			Object.assign(chat.ctx.viewSession, {
				getAsyncJobSnapshot: () => ({ running }),
				activeToolExecutionUpdates: () => frames,
			});

			await chat.ctx.renderInitialMessages();

			expect(chat.ctx.pendingTools.has(call)).toBe(drawn);
			// The window does not move back to the call's turn: only the whole history draws its prompt.
			expect(chat.text().includes("START_BACKGROUND_END")).toBe(limit === 0);
			expect(chat.text().includes("LATER_TURN_PROGRESS_END")).toBe(drawn && frame === "running");
		},
	);

	/** An agent's card a run took as its input. */
	const card = (manager: SessionManager, label: string) =>
		manager.appendCustomMessageEntry("envoy-message", `${label}_CARD_END`, true);

	it("replays a rewind whose new window opens at a card, though its first prompt is still on screen", async () => {
		await initSettings({ "display.historyReplayMessages": 1 });
		const manager = SessionManager.inMemory();
		card(manager, "OLDEST");
		manager.appendMessage(reply("OLDEST_REPLY_END"));
		card(manager, "OLDER");
		manager.appendMessage(reply("OLDER_REPLY_END"));
		const keptPrompt = manager.appendMessage({ role: "user", content: "KEPT_A_PROMPT_END", timestamp: Date.now() });
		manager.appendMessage(reply("KEPT_A_REPLY_END"));
		const cutPrompt = manager.appendMessage({ role: "user", content: "KEPT_B_PROMPT_END", timestamp: Date.now() });
		manager.appendMessage(reply("KEPT_B_REPLY_END"));
		manager.appendCompaction("The older turns.", "compacted", keptPrompt, 1000);
		manager.appendMessage({ role: "user", content: "AFTER_PROMPT_END", timestamp: Date.now() });
		manager.appendMessage(reply("AFTER_REPLY_END"));
		const chat = liveChat(manager);
		await chat.ctx.renderInitialMessages();
		expect(chat.text()).toContain("OLDER_REPLY_END");
		expect(chat.text()).not.toContain("OLDEST_REPLY_END");

		// Back over the compaction: the whole path is the new window, from the oldest card on.
		const truncated = chat.helpers.truncateTranscriptFromMessage(rewindPastPrompt(manager, cutPrompt));
		if (!truncated) await chat.ctx.renderInitialMessages({ clearTerminalHistory: true });

		expect(truncated).toBe(false);
		expect(chat.text()).toContain("OLDEST_REPLY_END");
		expect(chat.text()).toContain("KEPT_A_REPLY_END");
		expect(chat.text()).not.toContain("KEPT_B_PROMPT_END");
	});

	it("draws no totals for a run whose start lies before a window that opens at a card inside it", async () => {
		await initSettings({ "display.historyReplayMessages": 2 });
		const manager = SessionManager.inMemory();
		const usage = { ...ZERO_USAGE, input: 10, output: 1, totalTokens: 11 };
		manager.appendMessage({ role: "user", content: "HUMAN_PROMPT_END", timestamp: Date.now() });
		for (let index = 0; index < 10; index++) {
			card(manager, `STEP_${index}`);
			manager.appendMessage(
				reply(`STEP_${index}_CALL`, {
					content: [{ type: "toolCall", id: `call-${index}`, name: "read", arguments: {} }],
					stopReason: "toolUse",
					usage,
				}),
			);
			manager.appendMessage({
				role: "toolResult",
				toolCallId: `call-${index}`,
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: `STEP_${index}_RESULT_END` }],
				timestamp: Date.now(),
			});
		}
		manager.appendMessage(reply("RUN_DONE_END", { usage }));
		const kept = manager.appendMessage({ role: "user", content: "KEPT_PROMPT_END", timestamp: Date.now() });
		manager.appendMessage(reply("KEPT_REPLY_END", { usage }));
		manager.appendCompaction("The older turns.", "compacted", kept, 1000);
		const chat = liveChat(manager);

		await chat.ctx.renderInitialMessages();

		expect(chat.passes.map(pass => pass.clipped)).toEqual([true]);
		const [first] = chat.passes[0]!.messages;
		expect(first?.role === "custom" && String(first.content)).toMatch(/^STEP_\d_CARD_END$/);
		expect(chat.text()).not.toContain("STEP_0_CARD_END");
		const totals = (label: string) => {
			const message = chat.passes[0]!.messages.find(
				candidate =>
					candidate.role === "assistant" &&
					candidate.content.some(part => part.type === "text" && part.text === label),
			);
			const block = message && chat.ctx.transcriptBlocks.get(message);
			const entry = block && chat.ctx.transcriptEntry(block);
			if (entry?.kind !== "assistant") throw new Error(`no drawn reply ${label}`);
			return entry.view.turnUsage.peek();
		};
		// The run's tally covers only the steps in view: no totals rather than a part of them.
		expect(totals("RUN_DONE_END")).toBeUndefined();
		// Control: the turn that starts in view gets its totals.
		expect(totals("KEPT_REPLY_END")).toMatchObject({ input: 10, output: 1 });
	});

	/**
	 * A background task call far back, its job running or not, then ten runs that each open at `start` (an
	 * agent's card or a person's prompt) and end in one reply, a kept turn and a compaction, replayed with a
	 * window of two stored messages. Returns the replay, the call, and the drawn view of a run's reply.
	 */
	async function replayAfterOldCall(job: boolean, start: "card" | "prompt", settings: Record<string, unknown> = {}) {
		await initSettings({ "display.historyReplayMessages": 2 });
		const manager = SessionManager.inMemory();
		const call = "background-call";
		// The old reply read much from the cache; each run's reply reads little and writes much.
		const old = { ...ZERO_USAGE, input: 700_000, output: 7, cacheRead: 200_000, totalTokens: 900_007 };
		const step = { ...ZERO_USAGE, input: 10, output: 1, cacheRead: 1_000, cacheWrite: 50_000, totalTokens: 51_011 };
		manager.appendMessage({ role: "user", content: "START_BACKGROUND_END", timestamp: Date.now() });
		const launch = { type: "toolCall" as const, id: call, name: "task", arguments: {} };
		manager.appendMessage(reply("", { content: [launch], stopReason: "toolUse", usage: old }));
		manager.appendMessage({
			role: "toolResult",
			toolCallId: call,
			toolName: "task",
			isError: false,
			content: [{ type: "text", text: "STILL_RUNNING_END" }],
			details: { async: { state: "running", jobId: "job-0" } },
			timestamp: Date.now(),
		});
		manager.appendMessage(reply("IT_RUNS_END"));
		for (let index = 0; index < 10; index++) {
			if (start === "card") card(manager, `STEP_${index}`);
			else manager.appendMessage({ role: "user", content: `STEP_${index}_PROMPT_END`, timestamp: Date.now() });
			manager.appendMessage(reply(`STEP_${index}_DONE_END`, { usage: step }));
		}
		const kept = manager.appendMessage({ role: "user", content: "KEPT_PROMPT_END", timestamp: Date.now() });
		manager.appendMessage(reply("KEPT_REPLY_END", { usage: step }));
		manager.appendCompaction("The older turns.", "compacted", kept, 1000);
		const chat = liveChat(manager, settings);
		Object.assign(chat.ctx.viewSession, {
			getAsyncJobSnapshot: () => ({ running: job ? [{ id: "job-0", toolCallId: call }] : [] }),
			activeToolExecutionUpdates: () => [],
		});
		await chat.ctx.renderInitialMessages();
		const messages = chat.passes.at(-1)!.messages;
		const firstRun = messages.find(
			message =>
				message.role === "assistant" &&
				message.content.some(part => part.type === "text" && /^STEP_\d_DONE_END$/.test(part.text)),
		);
		const block = firstRun && chat.ctx.transcriptBlocks.get(firstRun);
		const entry = block && chat.ctx.transcriptEntry(block);
		if (entry?.kind !== "assistant") throw new Error("no drawn reply of a run");
		return { chat, call, firstRun: entry.view };
	}

	it.each([true, false])(
		"counts none of a running job's old reply in the totals of a run the window opens in at a card (job: %p)",
		async job => {
			const { chat, call, firstRun } = await replayAfterOldCall(job, "card");

			// The call is drawn ahead of the window, its card parked, only while its job runs.
			expect(chat.ctx.pendingTools.has(call)).toBe(job);
			// The run's own reply: its input and cache writes, and its output.
			expect(firstRun.turnUsage.peek()).toMatchObject({ input: 50_010, output: 1 });
		},
	);

	it.each([
		{ job: true, start: "card" },
		{ job: true, start: "prompt" },
		{ job: false, start: "card" },
		{ job: false, start: "prompt" },
	] as const)(
		"marks no cache miss on the window's first reply against a running job's old reply (job: $job, at a $start)",
		async ({ job, start }) => {
			const { chat, call, firstRun } = await replayAfterOldCall(job, start, { "display.cacheMissMarker": true });

			expect(chat.ctx.pendingTools.has(call)).toBe(job);
			// The old reply read 200,000 tokens from the cache and the run's reply 1,000 while it wrote 50,000: a
			// miss against the old reply, which the full history does not place here.
			expect(firstRun.cacheInvalidation.peek()).toBeUndefined();
		},
	);

	it("does not mark a window clipped that opens at a person's prompt", async () => {
		await initSettings({ "display.historyReplayMessages": 2 });
		const { manager } = shortHistory();
		const chat = liveChat(manager);

		await chat.ctx.renderInitialMessages();

		expect(chat.passes.map(pass => pass.clipped)).toEqual([undefined]);
	});
});
