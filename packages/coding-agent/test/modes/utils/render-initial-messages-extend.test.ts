/**
 * Contract: entries persisted while the first transcript replay yields reach the chat once each, in order, with the
 * rows a full rebuild of the session draws. An idle replay draws entries that only add to it after what it drew
 * instead of starting over; a compaction, a branch move, an edit of a drawn entry or a turn still running at the end
 * of the pass replays the session again. The extensions are bounded like the restarts, and the replay commits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionProviderBoundary } from "@oh-my-pi/pi-coding-agent/session/session-provider-boundary";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ZERO_USAGE } from "../../helpers/agent-session-9";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";

const restoreTheme = currentTheme();
/** Enough history that the idle replay yields many times (32 messages or 8 ms a chunk). */
const TURNS = 150;

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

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

function readCall(id: string, path: string): AssistantMessage {
	return reply("", {
		content: [{ type: "toolCall", id, name: "read", arguments: { path } }],
		stopReason: "toolUse",
	});
}

function readResult(id: string, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: Date.now(),
	};
}

/** A stored session of `TURNS` turns; returns the manager and each turn's prompt and reply ids. */
function storedSession() {
	const manager = SessionManager.inMemory();
	const turns: { prompt: string; reply: string }[] = [];
	for (let index = 0; index < TURNS; index++) {
		const prompt = manager.appendMessage({
			role: "user",
			content: `TURN_${index}_PROMPT_END`,
			timestamp: Date.now(),
		});
		turns.push({ prompt, reply: manager.appendMessage(reply(`TURN_${index}_REPLY_END`)) });
	}
	return { manager, turns };
}

/** A live chat over `manager` through the real provider boundary; records each replay pass and context build. */
function liveChat(manager: SessionManager) {
	let streaming = false;
	let afterBuild: (() => void) | undefined;
	const builds: number[] = [];
	const ctx = createInteractiveModeContext({
		sessionManager: manager,
		settings: Settings.isolated({ "composer.recallClearedDrafts": false }),
		session: {
			buildTranscriptSessionContext: options => {
				const context = boundary.buildTranscriptSessionContext(options);
				builds.push(context.messages.length);
				afterBuild?.();
				return context;
			},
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
		runToolCallIds: () => new Set(),
	});
	const helpers = new UiHelpers(ctx);
	const passes: { sync: boolean; messages: number }[] = [];
	let onFirstChunk: (() => void) | undefined;
	Object.assign(ctx, {
		addMessageToChat: helpers.addMessageToChat.bind(helpers),
		renderSessionContext: (context: SessionContext, options: Parameters<UiHelpers["renderSessionContext"]>[1]) => {
			passes.push({ sync: true, messages: context.messages.length });
			helpers.renderSessionContext(context, options);
		},
		renderSessionContextIncrementally: (
			context: SessionContext,
			options: Parameters<UiHelpers["renderSessionContextIncrementally"]>[1],
		) => {
			passes.push({ sync: false, messages: context.messages.length });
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
		builds,
		/** Runs `action` once, at the first yield of the next incremental pass. */
		atFirstChunk: (action: () => void) => {
			onFirstChunk = action;
		},
		/** Runs `action` after every context build from now on. */
		afterEachBuild: (action: (() => void) | undefined) => {
			afterBuild = action;
		},
		setStreaming: (value: boolean) => {
			streaming = value;
		},
		rows: () => renderTranscript(ctx),
		text: () => renderTranscript(ctx).join("\n"),
	};
}

/** The rows a full replay of the session as it stands now draws, in a chat of its own. */
async function fullRebuildRows(manager: SessionManager, streaming = false): Promise<string[]> {
	const fresh = liveChat(manager);
	fresh.setStreaming(streaming);
	await fresh.helpers.renderInitialMessages();
	expect(fresh.passes).toHaveLength(1);
	return fresh.rows();
}

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

/** Each marker drawn exactly once, in this order. */
function expectOnceInOrder(text: string, markers: readonly string[]): void {
	let at = -1;
	for (const marker of markers) {
		expect({ marker, copies: count(text, marker) }).toEqual({ marker, copies: 1 });
		const next = text.indexOf(marker);
		expect({ marker, after: next > at }).toEqual({ marker, after: true });
		at = next;
	}
}

describe("UiHelpers.renderInitialMessages with entries persisted during the first replay", () => {
	it("draws a card sent during the pass after it, once, without starting over", async () => {
		const { manager } = storedSession();
		const chat = liveChat(manager);
		chat.atFirstChunk(() => {
			manager.appendCustomMessageEntry("probe-card", "PROBE_CARD_END", true);
		});

		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });

		expect(chat.passes).toEqual([{ sync: false, messages: 2 * TURNS }]);
		expect(chat.builds).toEqual([2 * TURNS, 2 * TURNS + 1]);
		expect(chat.ctx.initialChatRendered).toBe(true);
		expect(chat.rows()).toEqual(await fullRebuildRows(manager));
		expectOnceInOrder(chat.text(), ["TURN_0_PROMPT_END", `TURN_${TURNS - 1}_REPLY_END`, "PROBE_CARD_END"]);
	});

	it("takes out a reply a turn drew live during the pass and draws it once from its entry", async () => {
		const { manager } = storedSession();
		const chat = liveChat(manager);
		const live = reply("LIVE_TURN_REPLY_END");
		chat.atFirstChunk(() => {
			// The card starts a turn; its reply is drawn live into the staged transcript, then persisted.
			manager.appendCustomMessageEntry("probe-card", "PROBE_CARD_END", true);
			chat.setStreaming(true);
			chat.ctx.addMessageToChat(live);
			manager.appendMessage(live);
			chat.setStreaming(false);
		});

		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });

		expect(chat.passes).toEqual([{ sync: false, messages: 2 * TURNS }]);
		expect(chat.builds).toHaveLength(2);
		expect(chat.rows()).toEqual(await fullRebuildRows(manager));
		expectOnceInOrder(chat.text(), [`TURN_${TURNS - 1}_REPLY_END`, "PROBE_CARD_END", "LIVE_TURN_REPLY_END"]);
	});

	it("starts over, all at once, when a turn still runs at the end of the pass", async () => {
		const { manager } = storedSession();
		const chat = liveChat(manager);
		chat.atFirstChunk(() => {
			manager.appendMessage({ role: "user", content: "RUNNING_PROMPT_END", timestamp: Date.now() });
			chat.setStreaming(true);
		});

		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });

		expect(chat.passes).toEqual([
			{ sync: false, messages: 2 * TURNS },
			{ sync: true, messages: 2 * TURNS + 1 },
		]);
		expect(chat.builds).toHaveLength(2);
		expect(chat.rows()).toEqual(await fullRebuildRows(manager, true));
		expectOnceInOrder(chat.text(), [`TURN_${TURNS - 1}_REPLY_END`, "RUNNING_PROMPT_END"]);
	});

	it("draws a tool result persisted during the pass on its call's card", async () => {
		const { manager } = storedSession();
		manager.appendMessage({ role: "user", content: "READ_PROMPT_END", timestamp: Date.now() });
		manager.appendMessage(readCall("read-late", "late.txt"));
		const chat = liveChat(manager);
		chat.atFirstChunk(() => {
			manager.appendMessage(readResult("read-late", "LATE_CONTENT"));
			manager.appendMessage(reply("AFTER_READ_END"));
		});

		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });

		// An idle replay drew the call without its result as stripped: the call's card is new, so it starts over.
		expect(chat.passes.map(pass => pass.messages)).toEqual([2 * TURNS + 2, 2 * TURNS + 4]);
		expect(chat.builds).toHaveLength(2);
		expect(chat.rows()).toEqual(await fullRebuildRows(manager));
		expectOnceInOrder(chat.text(), ["READ_PROMPT_END", "late.txt", "AFTER_READ_END"]);
	});

	it("keeps a read group that spans the seam as one group, as a full rebuild draws it", async () => {
		const { manager } = storedSession();
		manager.appendMessage({ role: "user", content: "READS_PROMPT_END", timestamp: Date.now() });
		manager.appendMessage(readCall("read-a", "first.txt"));
		manager.appendMessage(readResult("read-a", "FIRST_CONTENT"));
		const chat = liveChat(manager);
		chat.atFirstChunk(() => {
			manager.appendMessage(readCall("read-b", "second.txt"));
			manager.appendMessage(readResult("read-b", "SECOND_CONTENT"));
			manager.appendMessage(reply("READS_DONE_END"));
		});

		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });

		expect(chat.passes).toHaveLength(1);
		expect(chat.builds).toHaveLength(2);
		const rows = chat.rows();
		expect(rows).toEqual(await fullRebuildRows(manager));
		expectOnceInOrder(rows.join("\n"), ["READS_PROMPT_END", "first.txt", "second.txt", "READS_DONE_END"]);
	});

	it("starts over when a compaction lands during the pass", async () => {
		const { manager, turns } = storedSession();
		const chat = liveChat(manager);
		chat.atFirstChunk(() => {
			manager.appendCompaction("The older turns.", "compacted", turns[TURNS - 2]!.prompt, 1000);
			manager.appendMessage({ role: "user", content: "AFTER_COMPACTION_PROMPT_END", timestamp: Date.now() });
		});

		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });

		expect(chat.passes).toHaveLength(2);
		// The context built to check the extension is the one the second pass draws.
		expect(chat.builds).toHaveLength(2);
		const rows = chat.rows();
		expect(rows).toEqual(await fullRebuildRows(manager));
		expect(rows.join("\n")).not.toContain("TURN_0_PROMPT_END");
		expectOnceInOrder(rows.join("\n"), [`TURN_${TURNS - 1}_REPLY_END`, "AFTER_COMPACTION_PROMPT_END"]);
	});

	it("starts over when the branch moves during the pass", async () => {
		const { manager, turns } = storedSession();
		const chat = liveChat(manager);
		chat.atFirstChunk(() => {
			manager.branch(turns[TURNS - 3]!.reply);
			manager.appendMessage({ role: "user", content: "BRANCHED_PROMPT_END", timestamp: Date.now() });
		});

		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });

		expect(chat.passes).toHaveLength(2);
		const rows = chat.rows();
		expect(rows).toEqual(await fullRebuildRows(manager));
		const text = rows.join("\n");
		expect(text).not.toContain(`TURN_${TURNS - 1}_PROMPT_END`);
		expectOnceInOrder(text, [`TURN_${TURNS - 3}_REPLY_END`, "BRANCHED_PROMPT_END"]);
	});

	it.each([
		{ append: false, label: "alone" },
		{ append: true, label: "with a card" },
	])("starts over when a drawn entry is edited during the pass ($label)", async ({ append }) => {
		const { manager, turns } = storedSession();
		const chat = liveChat(manager);
		chat.atFirstChunk(() => {
			const entry = manager.getEntry(turns[1]!.prompt)!;
			if (entry.type !== "message" || entry.message.role !== "user") throw new Error("expected a prompt");
			// An in-place edit of a drawn entry, announced as the session manager requires.
			Object.assign(entry.message, { content: "EDITED_PROMPT_END" });
			manager.notifyBodyMutated();
			if (append) manager.appendCustomMessageEntry("probe-card", "PROBE_CARD_END", true);
		});

		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });

		expect(chat.passes).toHaveLength(2);
		const rows = chat.rows();
		expect(rows).toEqual(await fullRebuildRows(manager));
		const text = rows.join("\n");
		expect(text).not.toContain("TURN_1_PROMPT_END");
		expectOnceInOrder(text, ["TURN_0_REPLY_END", "EDITED_PROMPT_END", "TURN_1_REPLY_END"]);
		if (append) expectOnceInOrder(text, [`TURN_${TURNS - 1}_REPLY_END`, "PROBE_CARD_END"]);
	});

	it("bounds the extensions when entries keep arriving, and commits the chat", async () => {
		const { manager } = storedSession();
		const chat = liveChat(manager);
		let sent = 0;
		const send = () => manager.appendCustomMessageEntry("probe-card", `PROBE_CARD_${sent++}_END`, true);
		chat.atFirstChunk(() => {
			send();
			// A source that persists another entry right after every build of the transcript.
			chat.afterEachBuild(send);
		});

		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });
		chat.afterEachBuild(undefined);

		expect(chat.passes).toHaveLength(1);
		// The first build, then one per extension: four, as many as the restarts allowed.
		expect(chat.builds).toHaveLength(5);
		expect(chat.ctx.initialChatRendered).toBe(true);
		const text = chat.text();
		expectOnceInOrder(text, [`TURN_${TURNS - 1}_REPLY_END`, ...[0, 1, 2, 3].map(n => `PROBE_CARD_${n}_END`)]);
		// The card persisted after the last accepted build waits for the next rebuild, as before.
		expect(text).not.toContain("PROBE_CARD_4_END");
		expect(sent).toBe(5);
	});
});
