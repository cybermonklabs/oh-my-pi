/**
 * Contract: with `display.collapseCompacted` off, the live transcript replay draws at most
 * `display.historyReplayMessages` stored messages from before the latest compaction's kept region,
 * from a turn's first entry, plus the collapsed transcript. A replay that entries persisted mid-replay
 * restart while the session streams runs synchronously; it is bounded the same way, and each new
 * entry reaches the chat exactly once. A rewind truncates the chat in place only while the window
 * keeps its start, and a running background task keeps its card when its call is older than the window.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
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
function liveChat(manager: SessionManager, settings: Record<string, unknown> = {}) {
	let streaming = false;
	const ctx = createInteractiveModeContext({
		sessionManager: manager,
		settings: Settings.isolated({ "composer.recallClearedDrafts": false, ...settings }),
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
		runToolCallIds: () => new Set(),
	});
	const helpers = new UiHelpers(ctx);
	const passes: { sync: boolean; messages: readonly AgentMessage[] }[] = [];
	let onFirstChunk: (() => void) | undefined;
	Object.assign(ctx, {
		addMessageToChat: helpers.addMessageToChat.bind(helpers),
		renderSessionContext: (context: SessionContext, options: Parameters<UiHelpers["renderSessionContext"]>[1]) => {
			passes.push({ sync: true, messages: context.messages });
			helpers.renderSessionContext(context, options);
		},
		renderSessionContextIncrementally: (
			context: SessionContext,
			options: Parameters<UiHelpers["renderSessionContextIncrementally"]>[1],
		) => {
			passes.push({ sync: false, messages: context.messages });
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

	it("draws the whole history when display.historyReplayMessages is 0", async () => {
		await initSettings({ "display.historyReplayMessages": 0 });
		const chat = liveChat(longSession());

		await chat.helpers.renderInitialMessages({ preserveExistingChat: true });

		expect(chat.passes.map(pass => pass.messages.length)).toEqual([2 * OLD_TURNS + BOUNDED_MESSAGES - 1000]);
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

			await chat.helpers.renderInitialMessages();

			expect(chat.ctx.pendingTools.has(call)).toBe(drawn);
			// The window does not move back to the call's turn: only the whole history draws its prompt.
			expect(chat.text().includes("START_BACKGROUND_END")).toBe(limit === 0);
			expect(chat.text().includes("LATER_TURN_PROGRESS_END")).toBe(drawn && frame === "running");
		},
	);

	/**
	 * A background task call far back, its job running or not, then ten runs that each open at `start` (an
	 * agent's assignment or a person's prompt) and end in one reply, a kept turn and a compaction, replayed with a
	 * window of two stored messages. Returns the replay, the call, and the drawn view of a run's reply.
	 */
	async function replayAfterOldCall(
		job: boolean,
		start: "assignment" | "prompt",
		settings: Record<string, unknown> = {},
	) {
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
			const attribution = start === "assignment" ? { attribution: "agent" as const } : {};
			manager.appendMessage({
				role: "user",
				content: `STEP_${index}_PROMPT_END`,
				...attribution,
				timestamp: Date.now(),
			});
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
		await chat.helpers.renderInitialMessages();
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
		"counts none of a running job's old reply in the totals of a run the window opens in at an agent's assignment (job: %p)",
		async job => {
			const { chat, call, firstRun } = await replayAfterOldCall(job, "assignment");

			// The call is drawn ahead of the window, its card parked, only while its job runs.
			expect(chat.ctx.pendingTools.has(call)).toBe(job);
			// The run's own reply: its input and cache writes, and its output.
			expect(firstRun.turnUsage.peek()).toMatchObject({ input: 50_010, output: 1 });
		},
	);

	it.each([
		{ job: true, start: "assignment" },
		{ job: true, start: "prompt" },
		{ job: false, start: "assignment" },
		{ job: false, start: "prompt" },
	] as const)(
		"marks no cache miss on the window's first reply against a running job's old reply (job: $job, start: $start)",
		async ({ job, start }) => {
			const { chat, call, firstRun } = await replayAfterOldCall(job, start, { "display.cacheMissMarker": true });

			expect(chat.ctx.pendingTools.has(call)).toBe(job);
			// The old reply read 200,000 tokens from the cache and the run's reply 1,000 while it wrote 50,000: a
			// miss against the old reply, which the full history does not place here.
			expect(firstRun.cacheInvalidation.peek()).toBeUndefined();
		},
	);
});
