/**
 * Contract: with `display.collapseCompacted` off, the live transcript replay draws at most
 * `display.historyReplayMessages` stored messages from before the latest compaction's kept region,
 * from a turn's first entry, plus the collapsed transcript. A replay that entries persisted mid-replay
 * restart while the session streams runs synchronously; it is bounded the same way, and each new
 * entry reaches the chat exactly once. A rewind truncates the chat in place only while the new window
 * opens on a person's prompt still on screen, a window that opens at a card inside a run draws no totals
 * for that run, and a running background task keeps its card when its call is older than the window.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionProviderBoundary } from "@oh-my-pi/pi-coding-agent/session/session-provider-boundary";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ZERO_USAGE } from "../../helpers/agent-session-9";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";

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
function liveChat(manager: SessionManager) {
	let streaming = false;
	/** The calls the running turn made: a replay while it streams keeps those still without a result. */
	const runCalls = new Set<string>();
	const ctx = createInteractiveModeContext({
		sessionManager: manager,
		settings: Settings.isolated({ "composer.recallClearedDrafts": false }),
		session: {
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
		renderInitialMessages: helpers.renderInitialMessages.bind(helpers),
		updatePendingMessagesDisplay: helpers.updatePendingMessagesDisplay.bind(helpers),
	});
	return {
		ctx,
		helpers,
		passes,
		runCalls,
		/** Runs `action` once, at the first yield of the next incremental pass. */
		atFirstChunk: (action: () => void) => {
			onFirstChunk = action;
		},
		startStreaming: () => {
			streaming = true;
		},
		text: () => renderTranscript(ctx).join("\n"),
	};
}

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe("UiHelpers.renderInitialMessages with compacted history inline", () => {
	it("draws the newest stored history and the collapsed transcript, not the whole history", async () => {
		const chat = liveChat(longSession());

		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });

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

	it("bounds the synchronous replay that entries persisted mid-replay restart, and draws them once", async () => {
		const manager = longSession();
		const chat = liveChat(manager);
		// A prompt sent while the resume replay yields, its provider error, and the automatic retry streaming.
		chat.atFirstChunk(() => {
			manager.appendMessage({ role: "user", content: "BURST_PROMPT_END", timestamp: Date.now() });
			manager.appendMessage(
				reply("PROVIDER_ERROR_TEXT_END", { stopReason: "error", errorMessage: "connection refused" }),
			);
			chat.startStreaming();
		});

		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });

		expect(chat.passes.map(pass => [pass.sync, pass.messages.length])).toEqual([
			[false, BOUNDED_MESSAGES],
			[true, BOUNDED_MESSAGES + 2],
		]);
		const text = chat.text();
		for (const marker of ["AFTER_1_REPLY_END", "BURST_PROMPT_END", "PROVIDER_ERROR_TEXT_END"]) {
			expect(count(text, marker)).toBe(1);
		}
		expect(text.indexOf("AFTER_1_REPLY_END")).toBeLessThan(text.indexOf("BURST_PROMPT_END"));
		expect(text.indexOf("BURST_PROMPT_END")).toBeLessThan(text.indexOf("PROVIDER_ERROR_TEXT_END"));
	});

	it("draws a reply that began while the resume replay built, once, after the pass that drew it restarts", async () => {
		const manager = longSession();
		const chat = liveChat(manager);
		const events = new EventController(chat.ctx);
		Object.assign(chat.ctx, { eventController: events });
		const state = chat.ctx.session.agent.state as { streamMessage?: AgentMessage };
		const partial = reply("LIVE_REPLY_START");
		// A prompt sent while the resume replay yields, and its reply starting to stream.
		chat.atFirstChunk(() => {
			manager.appendMessage({ role: "user", content: "LIVE_PROMPT_END", timestamp: Date.now() });
			chat.startStreaming();
			state.streamMessage = partial;
			void events.dispatchSessionEvent({ type: "message_start", message: partial });
		});

		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });
		const final = reply("LIVE_REPLY_START LIVE_REPLY_END");
		state.streamMessage = undefined;
		manager.appendMessage(final);
		await events.dispatchSessionEvent({ type: "message_end", message: final });

		expect(chat.passes.map(pass => pass.sync)).toEqual([false, true]);
		const text = chat.text();
		expect(count(text, "LIVE_PROMPT_END")).toBe(1);
		expect(count(text, "LIVE_REPLY_END")).toBe(1);
		expect(text.indexOf("LIVE_PROMPT_END")).toBeLessThan(text.indexOf("LIVE_REPLY_END"));
	});

	it("draws the whole history when display.historyReplayMessages is 0", async () => {
		await initSettings({ "display.historyReplayMessages": 0 });
		const chat = liveChat(longSession());

		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });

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
	 * A resumed long session whose history replay yields: at its first yield a prompt is saved and its reply
	 * starts with `partial`, whose cards are drawn into that pass; `during` sends what else happened before the
	 * saved prompt restarted the pass. Every card drawn is recorded with the pass that drew it.
	 */
	async function replayWithReply(partial: AssistantMessage, during?: (live: LiveReply) => void): Promise<LiveReply> {
		const manager = longSession();
		const chat = liveChat(manager);
		const events = new EventController(chat.ctx);
		Object.assign(chat.ctx, { eventController: events });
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
			manager.appendMessage({ role: "user", content: "LIVE_PROMPT_END", timestamp: Date.now() });
			chat.startStreaming();
			state.isStreaming = true;
			live.startReply(partial);
			during?.(live);
		});
		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });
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

		expect(drawnFor(live, BASH.id)[0]).toEqual([1, "staged"]);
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

		expect(drawnFor(live, "read group")[0]).toEqual([1, "staged"]);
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
		// The replay drew the call again from the saved reply, and routes its events to that card.
		expect(drawnFor(live, BASH.id)).toEqual([
			[1, "staged"],
			[2, "staged"],
		]);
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

		expect(drawnFor(live, BASH.id)).toHaveLength(2);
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

		expect(drawnFor(live, ASK.id)[0]).toEqual([1, "staged"]);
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
		const events = new EventController(chat.ctx);
		Object.assign(chat.ctx, { eventController: events });
		const state = chat.ctx.session.agent.state as { streamMessage?: AgentMessage; isStreaming?: boolean };
		const queue = Promise.withResolvers<void>();
		const send = (event: AgentSessionEvent) => events.dispatchSessionEvent(event);
		return {
			manager,
			chat,
			events,
			prompt: () => {
				manager.appendMessage({ role: "user", content: "QUEUED_PROMPT", timestamp: Date.now() });
				chat.startStreaming();
				state.isStreaming = true;
			},
			hold: () => void events.runSerialized(() => queue.promise),
			release: () => queue.resolve(),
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
		await live.chat.helpers.renderInitialMessages({ preserveExistingChat: true });
		expect(live.chat.passes.map(pass => pass.sync)).toEqual([false, true]);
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
		await live.chat.helpers.renderInitialMessages({ preserveExistingChat: true });
		expect(live.chat.passes.map(pass => pass.sync)).toEqual([false, true]);
		expect(live.chat.ctx.streaming?.block.node.disposed).toBe(true);
		const final = reply("QUEUED_FINAL", { timestamp: partial.timestamp });
		const ended = live.end(final);
		live.release();
		await ended;
		expect(live.manager.getEntries().some(entry => entry.type === "message" && entry.message === final)).toBe(true);
		expect(count(live.chat.text(), "QUEUED_FINAL")).toBe(1);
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
		await chat.helpers.renderInitialMessages();

		expect(chat.helpers.truncateTranscriptFromMessage(rewindPastPrompt(manager, after1))).toBe(true);

		expect(chat.text()).toContain("AFTER_0_REPLY_END");
		expect(chat.text()).not.toContain("AFTER_1_PROMPT_END");
	});

	it("replays instead of truncating when a rewind across the compaction moves the window's start", async () => {
		await initSettings({ "display.historyReplayMessages": 2 });
		const { manager, kept } = shortHistory();
		const chat = liveChat(manager);
		await chat.helpers.renderInitialMessages();
		expect(chat.text()).toContain("BEFORE_2_PROMPT_END");
		expect(chat.text()).not.toContain("BEFORE_0_PROMPT_END");

		const truncated = chat.helpers.truncateTranscriptFromMessage(rewindPastPrompt(manager, kept));
		if (!truncated) await chat.helpers.renderInitialMessages({ clearTerminalHistory: true });

		expect(truncated).toBe(false);
		const fresh = liveChat(manager);
		await fresh.helpers.renderInitialMessages();
		for (const marker of ["BEFORE_0_PROMPT_END", "BEFORE_2_REPLY_END"]) {
			expect(fresh.text()).toContain(marker);
			expect(chat.text()).toContain(marker);
		}
		expect(chat.text()).not.toContain("STILL_KEPT_PROMPT_END");
	});

	it.each([
		{ limit: 0, running: true, pending: true },
		{ limit: 2, running: true, pending: true },
		// Control: with no job running, the window leaves the call out and draws no card for it.
		{ limit: 2, running: false, pending: false },
	])(
		"keeps the card of a running background task whose call is older than the window (limit $limit, running $running)",
		async ({ limit, running, pending }) => {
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
			Object.assign(chat.ctx.viewSession, {
				getAsyncJobSnapshot: () => ({ running: running ? [{ id: "job-0" }] : [] }),
			});

			await chat.helpers.renderInitialMessages();

			expect(chat.ctx.pendingTools.has(call)).toBe(pending);
			expect(chat.text().includes("START_BACKGROUND_END")).toBe(pending);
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
		await chat.helpers.renderInitialMessages();
		expect(chat.text()).toContain("OLDER_REPLY_END");
		expect(chat.text()).not.toContain("OLDEST_REPLY_END");

		// Back over the compaction: the whole path is the new window, from the oldest card on.
		const truncated = chat.helpers.truncateTranscriptFromMessage(rewindPastPrompt(manager, cutPrompt));
		if (!truncated) await chat.helpers.renderInitialMessages({ clearTerminalHistory: true });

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

		await chat.helpers.renderInitialMessages();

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

	it("does not mark a window clipped that opens at a person's prompt", async () => {
		await initSettings({ "display.historyReplayMessages": 2 });
		const { manager } = shortHistory();
		const chat = liveChat(manager);

		await chat.helpers.renderInitialMessages();

		expect(chat.passes.map(pass => pass.clipped)).toEqual([undefined]);
	});
});
