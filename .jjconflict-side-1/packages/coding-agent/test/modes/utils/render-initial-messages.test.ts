/**
 * Contract: renderInitialMessages renders the collapsed live DISPLAY TRANSCRIPT,
 * not the LLM context. The transcript comes from
 * `session.buildTranscriptSessionContext({ collapseCompactedHistory: true })`;
 * `sessionManager.buildSessionContext()` — the LLM-context builder — must not be
 * consulted for display.
 *
 * Also guards the cold-launch terminal cleanup: `omp` / `omp -c` leave the
 * previous run's transcript in native scrollback because the TUI's initial
 * paint preserves it, so the cold-launch render must request a
 * scrollback-clearing repaint (`clearTerminalHistory`).
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createCompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ImageContent, Usage } from "@oh-my-pi/pi-ai";
import { kStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AssistantMessageComponent } from "@oh-my-pi/pi-tui/chat/assistant-message";
import { setTableCharts } from "@oh-my-pi/pi-tui/chat/table-chart";
import { UserMessageComponent } from "@oh-my-pi/pi-tui/chat/user-message";
import type { HistoricalReplay } from "@oh-my-pi/pi-tui/prompt/composer";
import { setNativeRendering } from "@oh-my-pi/pi-tui/native/state";
import { refreshAssistantMessageLinkTargets } from "@oh-my-pi/pi-tui/prompt/interactive-context-helpers";
import { TranscriptContainer } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { InteractiveModeContext, RenderSessionContextOptions } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { SessionContext, StrippedToolCallsMarker } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type Component, Container, Image, ImageProtocol, setTerminalImageProtocol, TERMINAL } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";

beforeAll(() => {
	initTheme();
});

beforeEach(async () => {
	// afterEach resets Settings, but renderInitialMessages reads the global
	// Settings (display.collapseCompacted) — re-init before every test.
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

const originalImageProtocol = TERMINAL.imageProtocol;

afterEach(() => {
	resetSettingsForTest();
	setTerminalImageProtocol(originalImageProtocol);
	vi.restoreAllMocks();
});

function makeEmptyContext(): SessionContext {
	return {
		messages: [],
		thinkingLevel: "off",
		serviceTier: undefined,
		models: {},
		injectedTtsrRules: [],
		mode: "none",
	};
}

interface RenderInitialMessagesTestContext {
	ctx: InteractiveModeContext;
	transcriptSpy: Mock<(options?: { collapseCompactedHistory?: boolean }) => SessionContext>;
	llmContextSpy: Mock<() => SessionContext>;
	renderSessionContextSpy: Mock<(...args: unknown[]) => Promise<void>>;
}

/** Build a minimal InteractiveModeContext mock, returning spies for assertions. */
function makeCtx(): RenderInitialMessagesTestContext {
	const transcriptSpy = vi.fn(() => makeEmptyContext());
	const llmContextSpy = vi.fn(() => makeEmptyContext());
	const renderSessionContextSpy = vi.fn(async () => {});
	const chatContainer = new TranscriptContainer();

	const ctx = {
		chatContainer,
		pendingShellContainer: { clear: vi.fn(), disposeChildren: vi.fn() },
		pendingMessagesContainer: { clear: vi.fn(), disposeChildren: vi.fn() },
		updatePendingMessagesDisplay: vi.fn(),
		pendingBashComponents: [],
		pendingPythonComponents: [],
		transcriptMessageComponents: new WeakMap<AgentMessage, Component>(),
		pendingTools: new Map(),
		hideToolActivity: false,
		initialChatRendered: true,
		session: { buildTranscriptSessionContext: transcriptSpy },
		viewSession: {
			buildTranscriptSessionContext: transcriptSpy,
			hasBuiltInTool: () => true,
			sessionManager: {
				buildSessionContext: llmContextSpy,
				getEntries: vi.fn(() => []),
				getCwd: vi.fn(() => "/tmp"),
				getConversationTip: () => undefined,
			},
		},
		sessionManager: {
			buildSessionContext: llmContextSpy,
			getEntries: vi.fn(() => []),
			getCwd: vi.fn(() => "/tmp"),
		},
		renderSessionContextIncrementally: renderSessionContextSpy,
		showStatus: vi.fn(),
		ui: { requestRender: vi.fn() },
		resetTranscript: () => ctx.chatContainer.disposeChildren(),
	} as unknown as InteractiveModeContext;

	return { ctx, transcriptSpy, llmContextSpy, renderSessionContextSpy };
}

const emptyUsage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const pngImage: ImageContent = {
	type: "image",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
	mimeType: "image/png",
};

function assistantToolCall(id: string, name: string, args: Record<string, unknown>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet",
		usage: emptyUsage,
		stopReason: "toolUse",
		timestamp: 1,
	};
}

function transcriptWith(messages: AgentMessage[]): SessionContext {
	return { ...makeEmptyContext(), messages };
}

function countImageComponents(component: Component): number {
	const own = component instanceof Image ? 1 : 0;
	if (!("children" in component) || !Array.isArray(component.children)) return own;
	return own + component.children.reduce((count, child) => count + countImageComponents(child), 0);
}

function hasImageComponent(component: Component): boolean {
	return countImageComponents(component) > 0;
}

function makeRenderCtx(
	transcript: SessionContext,
	showImages = true,
	hideToolActivity = false,
): { ctx: InteractiveModeContext; chatContainer: TranscriptContainer } {
	const chatContainer = new TranscriptContainer();
	chatContainer.setToolActivityVisible(!hideToolActivity);
	const ctx = {
		chatContainer,
		pendingShellContainer: new Container(),
		pendingMessagesContainer: new Container(),
		updatePendingMessagesDisplay: () => helpers.updatePendingMessagesDisplay(),
		compactionQueuedMessages: [],
		keybindings: { getKeys: () => [] },
		pendingBashComponents: [],
		pendingPythonComponents: [],
		transcriptMessageComponents: new WeakMap<AgentMessage, Component>(),
		pendingTools: new Map(),
		statusLine: { invalidate: vi.fn() },
		updateEditorBorderColor: vi.fn(),
		updateEditorTopBorder: vi.fn(),
		ui: { requestRender: vi.fn(), requestComponentRender: vi.fn(), imageBudget: undefined },
		resetTranscript: () => {
			ctx.transcriptMessageComponents = new WeakMap<AgentMessage, Component>();
			ctx.chatContainer.disposeChildren();
		},
		present: (content: Component | readonly Component[]) => {
			const components = Array.isArray(content) ? content : [content];
			for (const component of components) ctx.chatContainer.addChild(component);
		},
		// Rebuild paths honor terminal.showImages since the native-image work;
		// keep it on so the image-replay contracts below stay meaningful.
		settings: Settings.isolated({
			"terminal.showImages": showImages,
			"display.hideToolActivity": hideToolActivity,
			"composer.recallClearedDrafts": false,
		}),
		toolOutputExpanded: false,
		hideToolActivity,
		hideThinkingBlock: false,
		assistantImagesVisible: showImages,
		tableChartsVisible: true,
		focusedAgentId: undefined,
		editor: { addToHistory: vi.fn() },
		viewSession: {
			getQueuedMessages: () => ({ steering: [], followUp: [] }),
			buildTranscriptSessionContext: () => transcript,
			getToolByName: () => undefined,
			hasBuiltInTool: () => true,
			extensionRunner: undefined,
			sessionManager: {
				getEntries: vi.fn(() => []),
				getCwd: vi.fn(() => "/tmp"),
				getConversationTip: () => undefined,
				putBlobSync: vi.fn(() => ({
					hash: "hash",
					path: "/tmp/hash",
					displayPath: "/tmp/hash.png",
					ref: "blob:sha256:hash",
				})),
			},
		},
		sessionManager: {
			getEntries: vi.fn(() => []),
			getCwd: vi.fn(() => "/tmp"),
			putBlobSync: vi.fn(() => ({
				hash: "hash",
				path: "/tmp/hash",
				displayPath: "/tmp/hash.png",
				ref: "blob:sha256:hash",
			})),
		},
		addMessageToChat: (message: AgentMessage, options?: { imageLinks?: readonly (string | undefined)[] }) =>
			helpers.addMessageToChat(message, options),
		renderSessionContext: (context: SessionContext, options?: RenderSessionContextOptions) =>
			helpers.renderSessionContext(context, options),
		renderSessionContextIncrementally: (
			context: SessionContext,
			options: RenderSessionContextOptions,
			renderChunk?: () => void,
		) => helpers.renderSessionContextIncrementally(context, options, renderChunk),
		showStatus: vi.fn(),
	} as unknown as InteractiveModeContext;
	const helpers = new UiHelpers(ctx);
	return { ctx, chatContainer };
}

describe("UiHelpers.renderInitialMessages — transcript source", () => {
	it("renders the collapsed live display transcript, never the LLM context", async () => {
		await Settings.init({ inMemory: true });
		const { ctx, transcriptSpy, llmContextSpy, renderSessionContextSpy } = makeCtx();
		const transcript = makeEmptyContext();
		transcriptSpy.mockReturnValue(transcript);

		await new UiHelpers(ctx).renderInitialMessages();

		expect(transcriptSpy).toHaveBeenCalledWith({ collapseCompactedHistory: true });
		expect(llmContextSpy).not.toHaveBeenCalled();
		expect(renderSessionContextSpy).toHaveBeenCalledWith(transcript, {
			updateFooter: true,
			// A transcript clear (/new) stops the replay through it.
			cancelled: expect.any(Function),
		});
	});
});

describe("UiHelpers.renderInitialMessages — clearTerminalHistory", () => {
	it("never clears scrollback when clearTerminalHistory is unset", async () => {
		await Settings.init({ inMemory: true });
		const { ctx } = makeCtx();
		await new UiHelpers(ctx).renderInitialMessages();
		const clearedCall = (ctx.ui.requestRender as Mock<(...a: unknown[]) => void>).mock.calls.find(
			([force, opts]) => force === true && (opts as { clearScrollback?: boolean } | undefined)?.clearScrollback,
		);
		expect(clearedCall).toBeUndefined();
	});
});

describe("UiHelpers.renderInitialMessages — queued messages", () => {
	it("keeps the queued-message bar after a mid-turn rebuild such as rewind (#13680)", async () => {
		const { ctx } = makeRenderCtx(makeEmptyContext());
		vi.spyOn(ctx.viewSession, "getQueuedMessages").mockReturnValue({
			steering: ["steer now"],
			followUp: ["queued one", "queued two"],
			liveSteered: 0,
		});

		await new UiHelpers(ctx).renderInitialMessages({ clearTerminalHistory: true });

		const pending = Bun.stripANSI(ctx.pendingMessagesContainer.render(100).join("\n"));
		expect(pending).toContain("steer now");
		expect(pending).toContain("queued one");
		expect(pending).toContain("queued two");
	});
});

describe("UiHelpers.renderInitialMessages — bounded full transcript", () => {
	it("bounds history offers for alternating billed assistant turns", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const history: AgentMessage[] = [];
		for (let index = 0; index < 600; index++) {
			history.push({ role: "user", content: `question ${index}`, timestamp: index * 2 });
			history.push({
				role: "assistant",
				content: [{ type: "text", text: `answer ${index}` }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet",
				usage: { ...emptyUsage, input: 1, totalTokens: 1 },
				stopReason: "stop",
				timestamp: index * 2 + 1,
			});
		}
		const summary = createCompactionSummaryMessage("summary", 100, new Date(300).toISOString());
		const full = {
			...transcriptWith([...history, summary]),
			messageEntryIds: [...history.map((_, i) => `m${i}`), "c"],
		};
		const tail = { ...transcriptWith([summary]), messageEntryIds: ["c"] };
		const { ctx } = makeRenderCtx(full);
		Object.defineProperty(ctx, "settings", { value: Settings.isolated({ "display.showTokenUsage": true }) });
		vi.spyOn(ctx.viewSession, "buildTranscriptSessionContext").mockImplementation(options =>
			options?.collapseCompactedHistory ? tail : full,
		);
		let replay: HistoricalReplay | undefined;
		Object.defineProperty(ctx, "composer", {
			value: {
				setHistoricalReplay: (next: HistoricalReplay) => {
					replay = next;
				},
			},
		});
		await new UiHelpers(ctx).renderInitialMessages();
		await new Promise<void>(resolve => setImmediate(resolve));
		const offered: number[] = [];
		while (replay) {
			const batch = replay.peek(100);
			if (batch === null) break;
			if (batch === undefined) throw new Error("historical replay did not initialize");
			offered.push(batch.rows.length);
			replay.acknowledge(batch.id);
		}
		expect(offered.filter(count => count > 0).length).toBeGreaterThan(1);
		expect(Math.max(...offered)).toBeLessThanOrEqual(512);
		replay?.dispose();
	});

	it("bounds live historical components between writes for billed tool-call turns", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const turns = 200;
		const history: AgentMessage[] = [];
		for (let index = 0; index < turns; index++) {
			history.push({
				role: "assistant",
				content: [
					{ type: "text", text: `answer ${index}` },
					{ type: "toolCall", id: `call-${index}`, name: "bash", arguments: { command: `echo ${index}` } },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet",
				usage: { ...emptyUsage, input: 1, output: 1, totalTokens: 2 },
				stopReason: "toolUse",
				timestamp: index * 2,
			});
			history.push({
				role: "toolResult",
				toolCallId: `call-${index}`,
				toolName: "bash",
				content: [{ type: "text", text: `out ${index}` }],
				isError: false,
				timestamp: index * 2 + 1,
			});
		}
		const summary = createCompactionSummaryMessage("summary", 100, new Date(1000).toISOString());
		const full = {
			...transcriptWith([...history, summary]),
			messageEntryIds: [...history.map((_, i) => `m${i}`), "c"],
		};
		const tail = { ...transcriptWith([summary]), messageEntryIds: ["c"] };
		const { ctx } = makeRenderCtx(full);
		Object.defineProperty(ctx, "settings", {
			value: Settings.isolated({ "display.showTokenUsage": true, "terminal.showImages": true }),
		});
		vi.spyOn(ctx.viewSession, "buildTranscriptSessionContext").mockImplementation(options =>
			options?.collapseCompactedHistory ? tail : full,
		);
		let replay: HistoricalReplay | undefined;
		Object.defineProperty(ctx, "composer", {
			value: {
				setHistoricalReplay: (next: HistoricalReplay) => {
					replay = next;
				},
			},
		});
		const created: WeakRef<Component>[] = [];
		let recording = false;
		const addChild = TranscriptContainer.prototype.addChild;
		TranscriptContainer.prototype.addChild = function (component) {
			if (recording) created.push(new WeakRef(component));
			addChild.call(this, component);
		};
		const alive = (): number => {
			Bun.gc(true);
			return created.reduce((count, ref) => count + (ref.deref() ? 1 : 0), 0);
		};
		const rows: string[] = [];
		let peakAlive = 0;
		try {
			await new UiHelpers(ctx).renderInitialMessages();
			recording = true;
			await new Promise<void>(resolve => setImmediate(resolve));
			if (!replay) throw new Error("historical replay missing");
			for (;;) {
				const batch = replay.peek(100);
				if (batch === null) break;
				if (batch === undefined) throw new Error("historical replay did not initialize");
				rows.push(...batch.rows);
				replay.acknowledge(batch.id);
				peakAlive = Math.max(peakAlive, alive());
			}
		} finally {
			TranscriptContainer.prototype.addChild = addChild;
			replay?.dispose();
		}
		const text = Bun.stripANSI(rows.join("\n"));
		const answers = Array.from(text.matchAll(/answer (\d+)/g), match => Number(match[1]));
		expect(answers).toEqual(Array.from({ length: turns }, (_, index) => index));
		// Each turn builds an assistant block, a tool card and a usage row.
		expect(created.length).toBeGreaterThanOrEqual(turns * 3);
		expect(peakAlive).toBeLessThanOrEqual(96);
	});

	/**
	 * Replay `history` as the stored prefix before a compaction, the way the
	 * terminal drains it, and return the rows written plus the most historical
	 * components alive after any write. A `peek` of `undefined` means a block is
	 * still preparing its rows; the loop polls as the frame its update requests
	 * would. `configure` adjusts the host context first; `onWrite` sees the rows
	 * written so far after each acknowledged page.
	 */
	async function drainHistoricalPrefix(
		history: AgentMessage[],
		configure?: (ctx: InteractiveModeContext) => void,
		onWrite?: (rows: readonly string[]) => void,
	): Promise<{ rows: string[]; peakAlive: number }> {
		const summary = createCompactionSummaryMessage("summary", 100, new Date(100_000).toISOString());
		const full = {
			...transcriptWith([...history, summary]),
			messageEntryIds: [...history.map((_, i) => `m${i}`), "c"],
		};
		const tail = { ...transcriptWith([summary]), messageEntryIds: ["c"] };
		const { ctx } = makeRenderCtx(full);
		configure?.(ctx);
		vi.spyOn(ctx.viewSession, "buildTranscriptSessionContext").mockImplementation(options =>
			options?.collapseCompactedHistory ? tail : full,
		);
		let replay: HistoricalReplay | undefined;
		Object.defineProperty(ctx, "composer", {
			value: {
				setHistoricalReplay: (next: HistoricalReplay) => {
					replay = next;
				},
			},
		});
		const created: WeakRef<Component>[] = [];
		let recording = false;
		const addChild = TranscriptContainer.prototype.addChild;
		TranscriptContainer.prototype.addChild = function (component) {
			if (recording) created.push(new WeakRef(component));
			addChild.call(this, component);
		};
		const rows: string[] = [];
		let peakAlive = 0;
		try {
			await new UiHelpers(ctx).renderInitialMessages();
			recording = true;
			await new Promise<void>(resolve => setImmediate(resolve));
			if (!replay) throw new Error("historical replay missing");
			const deadline = Date.now() + 10_000;
			for (;;) {
				const batch = replay.peek(100);
				if (batch === null) break;
				if (batch === undefined) {
					if (Date.now() > deadline) throw new Error(`historical replay stalled after ${rows.length} rows`);
					await Bun.sleep(1);
					continue;
				}
				rows.push(...batch.rows);
				replay.acknowledge(batch.id);
				onWrite?.(rows);
				Bun.gc(true);
				peakAlive = Math.max(
					peakAlive,
					created.reduce((count, ref) => count + (ref.deref() ? 1 : 0), 0),
				);
			}
		} finally {
			TranscriptContainer.prototype.addChild = addChild;
			replay?.dispose();
		}
		return { rows, peakAlive };
	}

	const laterPrompts = (count: number): AgentMessage[] =>
		Array.from({ length: count }, (_, index) => ({ role: "user", content: `later ${index}`, timestamp: index + 1 }));

	const assistantText = (text: string, timestamp = 0): AssistantMessage => ({
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet",
		usage: emptyUsage,
		stopReason: "stop",
		timestamp,
	});

	it("replays history past a table chart that is picked on its first render", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		setTerminalImageProtocol(ImageProtocol.Kitty);
		let picks = 0;
		setTableCharts("smart", async () => {
			picks++;
			return null;
		});
		try {
			const table = [
				"| Category | Before | After |",
				"|---|---|---|",
				"| Dead files | 287 | 28 |",
				"| Orphan modules | 327 | 29 |",
				"| Package boundaries | 219 | 13 |",
			].join("\n");
			const { rows, peakAlive } = await drainHistoricalPrefix([assistantText(table), ...laterPrompts(300)]);
			const text = Bun.stripANSI(rows.join("\n"));
			expect(picks).toBe(1);
			expect(text).toContain("Dead files");
			expect(Array.from(text.matchAll(/later (\d+)/g), match => Number(match[1]))).toEqual(
				Array.from({ length: 300 }, (_, index) => index),
			);
			expect(peakAlive).toBeLessThanOrEqual(96);
		} finally {
			setTableCharts("off");
		}
	}, 30_000);

	it("replays history past an SVG figure that rasterizes after its first render", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		setTerminalImageProtocol(ImageProtocol.Kitty);
		const svg = [
			"```svg",
			'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="red"/></svg>',
			"```",
		].join("\n");
		const { rows, peakAlive } = await drainHistoricalPrefix([assistantText(svg), ...laterPrompts(300)]);
		const text = Bun.stripANSI(rows.join("\n"));
		expect(rows.some(row => TERMINAL.isImageLine(row))).toBeTrue();
		expect(Array.from(text.matchAll(/later (\d+)/g), match => Number(match[1]))).toEqual(
			Array.from({ length: 300 }, (_, index) => index),
		);
		expect(peakAlive).toBeLessThanOrEqual(96);
	}, 30_000);

	it("replays history when the block holding retirement back is still preparing a figure", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		setTerminalImageProtocol(ImageProtocol.Kitty);
		setTableCharts("smart", async () => null);
		try {
			const svg = [
				"```svg",
				'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="red"/></svg>',
				"```",
			].join("\n");
			const table = ["| Category | Before | After |", "|---|---|---|", "| Dead files | 287 | 28 |"].join("\n");
			for (const figure of [svg, table]) {
				// A reply that issues more reads than one replay chunk holds stays open
				// until its last read result, past the first chunk.
				const reads = Array.from({ length: 33 }, (_, index) => ({
					type: "toolCall" as const,
					id: `read-${index}`,
					name: "read",
					arguments: { path: `file-${index}.ts` },
				}));
				const opener: AssistantMessage = {
					...assistantText(figure),
					content: [{ type: "text", text: figure }, ...reads],
					stopReason: "toolUse",
				};
				const results: AgentMessage[] = reads.map((call, index) => ({
					role: "toolResult",
					toolCallId: call.id,
					toolName: "read",
					content: [{ type: "text", text: `result ${index}` }],
					isError: false,
					timestamp: index + 2,
				}));
				const { rows } = await drainHistoricalPrefix([
					opener,
					...results,
					{ role: "user", content: "AFTER-ALL-READS", timestamp: 100 },
				]);
				expect(Bun.stripANSI(rows.join("\n"))).toContain("AFTER-ALL-READS");
			}
		} finally {
			setTableCharts("off");
		}
	}, 60_000);

	it("keeps a reply's reaction on the prompt before it at a replay chunk boundary", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		for (const before of [31, 63]) {
			const history: AgentMessage[] = [
				...Array.from({ length: before }, (_, index) => ({
					role: "user" as const,
					content: `question ${index}`,
					timestamp: index,
				})),
				{ role: "user", content: "REACTION-TARGET", timestamp: before },
				assistantText("👍 REACTION-ANSWER", before + 1),
			];
			const sync = makeRenderCtx(transcriptWith(history));
			await new UiHelpers(sync.ctx).renderSessionContext(transcriptWith(history));
			const blocks = sync.chatContainer.children.map(child =>
				child
					.render(100)
					.map(row => Bun.stripANSI(row))
					.join("\n"),
			);
			const prompt = blocks.find(block => block.includes("REACTION-TARGET"));
			const reply = blocks.find(block => block.includes("REACTION-ANSWER"));
			// The synchronous transcript moves the emoji onto the prompt's bubble.
			expect(prompt).toContain("👍");
			expect(reply).not.toContain("👍");
			const { rows } = await drainHistoricalPrefix(history);
			const text = Bun.stripANSI(rows.join("\n"));
			expect(text).toContain(prompt!);
			expect(text).toContain(reply!);
		}
	});

	/** The transcript the synchronous rebuild draws for `history`, as plain text. */
	async function synchronousText(
		history: AgentMessage[],
		configure?: (ctx: InteractiveModeContext) => void,
	): Promise<string> {
		const sync = makeRenderCtx(transcriptWith(history));
		configure?.(sync.ctx);
		await new UiHelpers(sync.ctx).renderSessionContext(transcriptWith(history));
		return Bun.stripANSI(sync.chatContainer.render(100).join("\n")).trimEnd();
	}

	const notice = (text: string): AgentMessage =>
		({ role: "custom", customType: "review-notice", display: true, content: text, timestamp: 0 }) as AgentMessage;

	it("draws history held open past 256 blocks exactly as the synchronous rebuild does", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const reads = (count: number): AgentMessage[] =>
			Array.from({ length: count }, (_, index): AgentMessage[] => [
				{
					...assistantText("", index * 2),
					content: [
						{ type: "toolCall", id: `read-${index}`, name: "read", arguments: { path: `/work/FILE${index}.ts` } },
					],
					stopReason: "toolUse",
				},
				{
					role: "toolResult",
					toolCallId: `read-${index}`,
					toolName: "read",
					content: [{ type: "text", text: `result ${index}` }],
					isError: false,
					timestamp: index * 2 + 1,
				},
			]).flat();
		const cases: [string, AgentMessage[]][] = [
			// One read group spans more blocks than the open-block limit.
			["256 grouped reads", reads(256)],
			["300 grouped reads", reads(300)],
			// The prompt waits for its reply's reaction behind 255 notices.
			[
				"reaction after 255 notices",
				[
					{ role: "user", content: "REACTION-TARGET", timestamp: 0 },
					...Array.from({ length: 255 }, (_, index) => notice(`NOTICE${index}`)),
					assistantText("👍 REACTION-ANSWER"),
				],
			],
		];
		for (const [name, history] of cases) {
			const expected = await synchronousText(history);
			const { rows } = await drainHistoricalPrefix(history);
			expect({ name, text: Bun.stripANSI(rows.join("\n")).trimEnd() }).toEqual({ name, text: expected });
		}
	}, 60_000);

	it("keeps a billed waiting poll whose usage row turned into rows behind it", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const waitCall = (id: string, timestamp: number, billed: boolean): AgentMessage => ({
			...assistantText("", timestamp),
			content: [{ type: "toolCall", id, name: "wait", arguments: {} }],
			stopReason: "toolUse",
			...(billed ? { usage: { ...emptyUsage, input: 1, totalTokens: 1 } } : {}),
		});
		const waitResult = (id: string, timestamp: number, job: Record<string, unknown>): AgentMessage =>
			({
				role: "toolResult",
				toolCallId: id,
				toolName: "wait",
				content: [{ type: "text", text: "" }],
				isError: false,
				timestamp,
				details: { op: "wait", jobs: [job] },
			}) as AgentMessage;
		// The billed poll's usage row sits right below it, so the next poll may not displace it.
		const history: AgentMessage[] = [
			waitCall("wait-0", 0, true),
			waitResult("wait-0", 1, {
				id: "oldJob",
				type: "task",
				status: "running",
				label: "OLD-POLL",
				durationMs: 1000,
			}),
			...Array.from({ length: 300 }, (_, index) => notice(`NOTICE${index}`)),
			waitCall("wait-1", 2, false),
			waitResult("wait-1", 3, {
				id: "newJob",
				type: "task",
				status: "completed",
				label: "NEW-POLL",
				durationMs: 2000,
				preview: "new complete",
			}),
		];
		const configure = (ctx: InteractiveModeContext): void => {
			Object.defineProperty(ctx, "toolOutputExpanded", { value: true });
			Object.defineProperty(ctx, "settings", {
				value: Settings.isolated({ "display.showTokenUsage": true, "terminal.showImages": true }),
			});
		};
		const expected = await synchronousText(history, configure);
		expect(expected).toContain("OLD-POLL");
		const { rows } = await drainHistoricalPrefix(history, configure);
		expect(Bun.stripANSI(rows.join("\n")).trimEnd()).toEqual(expected);
	}, 60_000);

	it("bounds live components while a tool result arrives 1,000 blocks after its call", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const history: AgentMessage[] = [
			{
				...assistantText("CALL"),
				content: [
					{ type: "text", text: "CALL" },
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "sleep 60" } },
				],
				stopReason: "toolUse",
			},
			...Array.from({ length: 1000 }, (_, index) => notice(`NOTICE${index}`)),
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "bash",
				content: [{ type: "text", text: "RESULT" }],
				isError: false,
				timestamp: 2,
			},
		];
		const expected = await synchronousText(history);
		const { rows, peakAlive } = await drainHistoricalPrefix(history);
		expect(Bun.stripANSI(rows.join("\n")).trimEnd()).toEqual(expected);
		expect(peakAlive).toBeLessThanOrEqual(320);
	}, 60_000);

	it("frees deferred rows and image blocks once the open block before them is written", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		setTerminalImageProtocol(ImageProtocol.Iterm2);
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
		// A pending tool card holds 600 notices and 20 image replies behind it until its result.
		const history: AgentMessage[] = [
			{
				...assistantText("CALL"),
				content: [
					{ type: "text", text: "CALL" },
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "sleep 60" } },
				],
				stopReason: "toolUse",
			},
			...Array.from({ length: 600 }, (_, index) => notice(`NOTICE${index}`)),
			...Array.from({ length: 20 }, (_, index): AssistantMessage => ({
				...assistantText(`IMAGE ${index}`),
				content: [
					{ type: "image", mimeType: "image/png", data: png },
					{ type: "text", text: `IMAGE ${index}` },
				],
			})),
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "bash",
				content: [{ type: "text", text: "RESULT" }],
				isError: false,
				timestamp: 2,
			},
			...laterPrompts(300),
		];
		const deferred: WeakRef<Component>[] = [];
		const images: WeakRef<Component>[] = [];
		const freeze = TranscriptContainer.prototype.freezeSettledBehind;
		const addChild = TranscriptContainer.prototype.addChild;
		TranscriptContainer.prototype.freezeSettledBehind = function (open, width) {
			freeze.call(this, open, width);
			for (const child of this.children) {
				if (child.constructor.name === "FrozenTranscriptBlock") deferred.push(new WeakRef(child));
			}
		};
		TranscriptContainer.prototype.addChild = function (component) {
			addChild.call(this, component);
			if (
				component instanceof AssistantMessageComponent &&
				component.render(100).some(row => TERMINAL.isImageLine(row))
			) {
				images.push(new WeakRef(component));
			}
		};
		const alive = (refs: WeakRef<Component>[]): number => refs.filter(ref => ref.deref() !== undefined).length;
		let checked = false;
		try {
			const expected = await synchronousText(history);
			images.length = 0;
			const { rows } = await drainHistoricalPrefix(history, undefined, written => {
				if (checked || !Bun.stripANSI(written.join("\n")).includes("later 200")) return;
				checked = true;
				Bun.gc(true);
				expect({ deferred: alive(deferred), images: alive(images) }).toEqual({ deferred: 0, images: 0 });
			});
			expect(Bun.stripANSI(rows.join("\n")).trimEnd()).toEqual(expected);
		} finally {
			TranscriptContainer.prototype.freezeSettledBehind = freeze;
			TranscriptContainer.prototype.addChild = addChild;
		}
		// While the card was open, the replay kept rows for the notices and the image replies live.
		expect(deferred.length).toBeGreaterThan(0);
		expect(images).toHaveLength(20);
		expect(checked).toBeTrue();
	}, 60_000);

	it("collects acknowledged historical components before the replay ends", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const history: AgentMessage[] = Array.from({ length: 160 }, (_, i) => ({
			role: "user",
			content: `historical ${i}`,
			timestamp: i,
		}));
		const summary = createCompactionSummaryMessage("summary", 100, new Date(200).toISOString());
		const full = {
			...transcriptWith([...history, summary]),
			messageEntryIds: [...history.map((_, i) => `m${i}`), "c"],
		};
		const tail = { ...transcriptWith([summary]), messageEntryIds: ["c"] };
		const { ctx } = makeRenderCtx(full);
		vi.spyOn(ctx.viewSession, "buildTranscriptSessionContext").mockImplementation(options =>
			options?.collapseCompactedHistory ? tail : full,
		);
		let replay: HistoricalReplay | undefined;
		Object.defineProperty(ctx, "composer", {
			value: {
				setHistoricalReplay: (next: HistoricalReplay) => {
					replay = next;
				},
			},
		});
		let first: WeakRef<UserMessageComponent> | undefined;
		const addChild = TranscriptContainer.prototype.addChild;
		TranscriptContainer.prototype.addChild = function (component) {
			if (!first && component instanceof UserMessageComponent) first = new WeakRef(component);
			addChild.call(this, component);
		};
		try {
			await new UiHelpers(ctx).renderInitialMessages();
			await new Promise<void>(resolve => setImmediate(resolve));
			if (!replay) throw new Error("historical replay missing");
			const batch = replay.peek(100);
			if (!batch || batch.rows.length === 0) throw new Error("expected an initial historical batch");
			expect(first?.deref()).toBeDefined();
			replay.acknowledge(batch.id);
			for (let pass = 0; pass < 5; pass++) {
				await new Promise<void>(resolve => setImmediate(resolve));
				Bun.gc(true);
			}
			expect(first?.deref()).toBeUndefined();
			expect(replay.peek(100)).not.toBeNull();
			expect(history.length).toBe(160);
		} finally {
			TranscriptContainer.prototype.addChild = addChild;
			replay?.dispose();
		}
	});

	it("does not duplicate or drop historical text when resized after a partial batch", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const tokens = Array.from({ length: 10_000 }, (_, i) => `T${String(i).padStart(5, "0")}`);
		const history: AgentMessage[] = [
			{ role: "user", content: tokens.join(" "), timestamp: 1 },
			...Array.from({ length: 40 }, (_, i): AgentMessage => ({
				role: "user",
				content: `next ${i}`,
				timestamp: i + 2,
			})),
		];
		const summary = createCompactionSummaryMessage("summary", 100, new Date(100).toISOString());
		const full = {
			...transcriptWith([...history, summary]),
			messageEntryIds: [...history.map((_, i) => `m${i}`), "c"],
		};
		const tail = { ...transcriptWith([summary]), messageEntryIds: ["c"] };
		const { ctx } = makeRenderCtx(full);
		vi.spyOn(ctx.viewSession, "buildTranscriptSessionContext").mockImplementation(options =>
			options?.collapseCompactedHistory ? tail : full,
		);
		let replay: HistoricalReplay | undefined;
		Object.defineProperty(ctx, "composer", {
			value: {
				setHistoricalReplay: (next: HistoricalReplay) => {
					replay = next;
				},
			},
		});
		await new UiHelpers(ctx).renderInitialMessages();
		await new Promise<void>(resolve => setImmediate(resolve));
		if (!replay) throw new Error("historical replay missing");
		const first = replay.peek(100);
		if (!first) throw new Error("expected first historical batch");
		expect(first.rows).toHaveLength(512);
		const rows = [...first.rows];
		replay.acknowledge(first.id);
		for (;;) {
			const batch = replay.peek(40);
			if (batch === null) break;
			if (!batch) throw new Error("historical replay stalled");
			rows.push(...batch.rows);
			replay.acknowledge(batch.id);
		}
		replay.dispose();
		expect(Array.from(Bun.stripANSI(rows.join("\n")).match(/\bT\d{5}\b/g) ?? [])).toEqual(tokens);
	});

	it("does not populate the global link cache while replaying historical messages", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		let reads = 0;
		const message: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "text",
					get text() {
						reads++;
						return "[history](https://example.test/history)";
					},
				},
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: emptyUsage,
			stopReason: "stop",
			timestamp: 1,
		};
		const summary = createCompactionSummaryMessage("summary", 100, new Date(2).toISOString());
		const full = { ...transcriptWith([message, summary]), messageEntryIds: ["m", "c"] };
		const tail = { ...transcriptWith([summary]), messageEntryIds: ["c"] };
		const { ctx } = makeRenderCtx(full);
		vi.spyOn(ctx.viewSession, "buildTranscriptSessionContext").mockImplementation(options =>
			options?.collapseCompactedHistory ? tail : full,
		);
		Object.defineProperty(ctx, "resolveAssistantMessageLinkHrefs", {
			value: async () => new Map(),
			configurable: true,
		});
		Object.defineProperty(ctx, "showError", { value: vi.fn(), configurable: true });
		let replay: HistoricalReplay | undefined;
		Object.defineProperty(ctx, "composer", {
			value: {
				setHistoricalReplay: (next: HistoricalReplay) => {
					replay = next;
				},
			},
		});
		await new UiHelpers(ctx).renderInitialMessages();
		await new Promise<void>(resolve => setImmediate(resolve));
		if (!replay) throw new Error("historical replay missing");
		for (;;) {
			const batch = replay.peek(100);
			if (batch === null) break;
			if (!batch) throw new Error("historical replay stalled");
			replay.acknowledge(batch.id);
		}
		const before = reads;
		await refreshAssistantMessageLinkTargets(ctx, [message]);
		expect(reads - before).toBeGreaterThan(1);
		replay.dispose();
	});

	it("releases pre-compaction display components after replay", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const history: AgentMessage[] = Array.from({ length: 300 }, (_, index) => ({
			role: "user",
			content: `old-message-${index}`,
			timestamp: index,
		}));
		const summary = createCompactionSummaryMessage("summary", 100, new Date(300).toISOString());
		const live: AgentMessage = { role: "user", content: "live-message", timestamp: 301 };
		const transcript = {
			...transcriptWith([...history, summary, live]),
			messageEntryIds: [...history.map((_, index) => `old-${index}`), "compact", "live"],
		};
		const tail = { ...transcriptWith([summary, live]), messageEntryIds: ["compact", "live"] };
		const { ctx, chatContainer } = makeRenderCtx(transcript);
		vi.spyOn(ctx.viewSession, "buildTranscriptSessionContext").mockImplementation(options =>
			options?.collapseCompactedHistory ? tail : transcript,
		);
		let replay: HistoricalReplay | undefined;
		Object.defineProperty(ctx, "composer", {
			value: {
				setHistoricalReplay: (next: typeof replay) => {
					replay = next;
				},
			},
		});

		await new UiHelpers(ctx).renderInitialMessages();
		const initialized = Promise.withResolvers<void>();
		setImmediate(initialized.resolve);
		await initialized.promise;
		const historyRows: string[] = [];
		while (replay) {
			const batch = replay.peek(100);
			if (batch === null) break;
			if (batch === undefined) throw new Error("historical replay did not initialize");
			historyRows.push(...batch.rows);
			replay.acknowledge(batch.id);
		}
		expect(Bun.stripANSI(historyRows.join("\n"))).toContain("old-message-0");
		replay?.dispose();

		const retained = Bun.stripANSI(chatContainer.render(100).join("\n"));
		expect(retained).toContain("live-message");
		expect(retained).not.toContain("old-message-0");
		expect(chatContainer.children.length).toBeLessThan(100);
	});

	it("keeps pre-compaction history on a native terminal surface", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const old: AgentMessage = { role: "user", content: "NATIVE-OLD", timestamp: 1 };
		const summary = createCompactionSummaryMessage("summary", 100, new Date(2).toISOString());
		const full = { ...transcriptWith([old, summary]), messageEntryIds: ["old", "compact"] };
		const tail = { ...transcriptWith([summary]), messageEntryIds: ["compact"] };
		const { ctx, chatContainer } = makeRenderCtx(full);
		vi.spyOn(ctx.viewSession, "buildTranscriptSessionContext").mockImplementation(options =>
			options?.collapseCompactedHistory ? tail : full,
		);
		Object.defineProperty(ctx, "composer", { value: { setHistoricalReplay: () => {} } });
		setNativeRendering(true);
		try {
			await new UiHelpers(ctx).renderInitialMessages();
			expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).toContain("NATIVE-OLD");
		} finally {
			setNativeRendering(false);
		}
	});

	it("rebuilds the full history if native rendering starts during a replay", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const old: AgentMessage = { role: "user", content: "SWITCHED-OLD", timestamp: 1 };
		const summary = createCompactionSummaryMessage("summary", 100, new Date(2).toISOString());
		const full = { ...transcriptWith([old, summary]), messageEntryIds: ["old", "compact"] };
		const tail = { ...transcriptWith([summary]), messageEntryIds: ["compact"] };
		const { ctx, chatContainer } = makeRenderCtx(full);
		vi.spyOn(ctx.viewSession, "buildTranscriptSessionContext").mockImplementation(options =>
			options?.collapseCompactedHistory ? tail : full,
		);
		Object.defineProperty(ctx, "composer", { value: { setHistoricalReplay: () => {} } });
		const helpers = new UiHelpers(ctx);
		const render = ctx.renderSessionContextIncrementally;
		let first = true;
		ctx.renderSessionContextIncrementally = async (context, options) => {
			await render(context, options);
			if (first) {
				first = false;
				setNativeRendering(true);
				helpers.restartTranscriptReplay();
			}
		};
		try {
			await helpers.renderInitialMessages();
			expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).toContain("SWITCHED-OLD");
		} finally {
			setNativeRendering(false);
		}
	});

	it("rebuilds full history if native rendering starts while link targets resolve", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": false } });
		const old: AgentMessage = { role: "user", content: "LINK-SWITCH-OLD", timestamp: 1 };
		const summary = createCompactionSummaryMessage("summary", 100, new Date(2).toISOString());
		const linked: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "[link](https://example.test)" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: emptyUsage,
			stopReason: "stop",
			timestamp: 3,
		};
		const full = { ...transcriptWith([old, summary, linked]), messageEntryIds: ["old", "compact", "linked"] };
		const tail = { ...transcriptWith([summary, linked]), messageEntryIds: ["compact", "linked"] };
		const { ctx, chatContainer } = makeRenderCtx(full);
		vi.spyOn(ctx.viewSession, "buildTranscriptSessionContext").mockImplementation(options =>
			options?.collapseCompactedHistory ? tail : full,
		);
		Object.defineProperty(ctx, "composer", { value: { setHistoricalReplay: () => {} } });
		const helpers = new UiHelpers(ctx);
		let first = true;
		Object.defineProperty(ctx, "resolveAssistantMessageLinkHrefs", {
			value: async () => {
				if (first) {
					first = false;
					setNativeRendering(true);
					helpers.restartTranscriptReplay();
				}
				return new Map();
			},
		});
		try {
			await helpers.renderInitialMessages();
			expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).toContain("LINK-SWITCH-OLD");
		} finally {
			setNativeRendering(false);
		}
	});
});

describe("UiHelpers.renderInitialMessages — responsiveness", () => {
	// Count the chunk boundaries an idle rebuild produces: each boundary calls
	// `renderChunk` and then awaits a macrotask, so a positive count proves the
	// rebuild handed control back to the event loop mid-replay instead of
	// running as one uninterruptible turn. Drives `renderSessionContextIncrementally`
	// directly (the layer that owns the chunk counter) so the assertion is
	// deterministic and never races a timer.
	async function countRebuildChunks(messages: AgentMessage[]): Promise<number> {
		const transcript = transcriptWith(messages);
		const { ctx } = makeRenderCtx(transcript);
		let chunks = 0;
		await new UiHelpers(ctx).renderSessionContextIncrementally(transcript, { updateFooter: true }, () => {
			chunks++;
		});
		return chunks;
	}

	it("splits a large plain transcript rebuild across event-loop turns", async () => {
		await Settings.init({ inMemory: true });
		const messages: AgentMessage[] = Array.from({ length: 256 }, (_, index) => ({
			role: "user",
			content: `message ${index}`,
			timestamp: index,
		}));
		expect(await countRebuildChunks(messages)).toBeGreaterThan(0);
	});

	it("keeps the complete transcript visible until an incremental replacement is ready", async () => {
		await Settings.init({ inMemory: true });
		const messages: AgentMessage[] = Array.from({ length: 256 }, (_, index) => ({
			role: "user",
			content: `replacement ${index}`,
			timestamp: index,
		}));
		const { ctx, chatContainer } = makeRenderCtx(transcriptWith(messages));
		const helpers = new UiHelpers(ctx);
		helpers.addMessageToChat({
			role: "user",
			content: "VISIBLE_OLD_TRANSCRIPT",
			timestamp: -1,
		});
		const requestRender = ctx.ui.requestRender as Mock<(...args: unknown[]) => void>;

		const replay = helpers.renderInitialMessages({ clearTerminalHistory: true });

		const duringReplay = Bun.stripANSI(chatContainer.render(100).join("\n"));
		expect(duringReplay).toContain("VISIBLE_OLD_TRANSCRIPT");
		expect(duringReplay).not.toContain("replacement 0");
		expect(requestRender.mock.calls.some(([force]) => force === true)).toBeFalse();

		await replay;

		const afterReplay = Bun.stripANSI(chatContainer.render(100).join("\n"));
		expect(afterReplay).not.toContain("VISIBLE_OLD_TRANSCRIPT");
		expect(afterReplay).toContain("replacement 255");
		expect(requestRender.mock.calls.filter(([force]) => force === true)).toEqual([[true, { clearScrollback: true }]]);
	});

	it("commits only the latest replay when a second one starts mid-replay", async () => {
		// Leaving a focused subagent while its transcript is still replaying starts
		// the main session's replay on top of it. Overlapping replays captured each
		// other's staged container as the visible one, so the screen kept rows of
		// both sessions, lost the head of the older one, and cleared scrollback twice.
		await Settings.init({ inMemory: true });
		let current = transcriptWith(
			Array.from({ length: 320 }, (_, index) => ({ role: "user", content: `SUBAGENT-${index}`, timestamp: index })),
		);
		const { ctx, chatContainer } = makeRenderCtx(current);
		vi.spyOn(ctx.viewSession, "buildTranscriptSessionContext").mockImplementation(() => current);
		const helpers = new UiHelpers(ctx);
		const firstChunk = Promise.withResolvers<void>();
		const renderIncrementally = ctx.renderSessionContextIncrementally;
		ctx.renderSessionContextIncrementally = (context, options) =>
			renderIncrementally(context, options, () => firstChunk.resolve());
		const requestRender = ctx.ui.requestRender as Mock<(...args: unknown[]) => void>;

		const subagentReplay = helpers.renderInitialMessages({ clearTerminalHistory: true });
		await firstChunk.promise;
		current = transcriptWith(
			Array.from({ length: 3 }, (_, index) => ({ role: "user", content: `MAIN-${index}`, timestamp: index })),
		);
		const mainReplay = helpers.renderInitialMessages({ clearTerminalHistory: true });
		await Promise.all([subagentReplay, mainReplay]);

		const rendered = Bun.stripANSI(chatContainer.render(100).join("\n"));
		expect(ctx.chatContainer).toBe(chatContainer);
		expect(rendered).not.toContain("SUBAGENT-");
		expect(rendered.match(/MAIN-\d+/g)).toEqual(["MAIN-0", "MAIN-1", "MAIN-2"]);
		expect(requestRender.mock.calls.filter(([force]) => force === true)).toEqual([[true, { clearScrollback: true }]]);
		expect(ctx.initialChatRendered).toBeTrue();
	});

	it("reopens live display when a replay fails before it starts rebuilding", async () => {
		// The display gate closes when a replay is requested; a replay that throws
		// while reading the transcript must not leave live messages hidden.
		await Settings.init({ inMemory: true });
		const { ctx } = makeRenderCtx(transcriptWith([{ role: "user", content: "hello", timestamp: 0 }]));
		vi.spyOn(ctx.viewSession, "buildTranscriptSessionContext").mockImplementation(() => {
			throw new Error("transcript unavailable");
		});
		ctx.initialChatRendered = true;
		const helpers = new UiHelpers(ctx);

		await expect(helpers.renderInitialMessages()).rejects.toThrow("transcript unavailable");
		expect(ctx.initialChatRendered).toBeTrue();
	});

	it("yields across a large parallel read-result batch", async () => {
		// Regression: a single assistant turn whose results are all grouped `read`
		// toolResults replays entirely through the `isReadGroupResult` early
		// `continue`. A trailing per-message yield is skipped by every one of
		// those results, so the whole batch would rebuild in one uninterruptible
		// event-loop turn and the chunk counter would never trip (zero chunks).
		// The top-of-loop yield must still hand control back between results.
		await Settings.init({ inMemory: true });
		const readCalls = Array.from({ length: 128 }, (_, index) => ({
			type: "toolCall" as const,
			id: `read-${index}`,
			name: "read",
			arguments: { path: `src/file-${index}.ts` },
		}));
		const assistant: AssistantMessage = {
			role: "assistant",
			content: readCalls,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: emptyUsage,
			stopReason: "toolUse",
			timestamp: 1,
		};
		const messages: AgentMessage[] = [assistant];
		for (let index = 0; index < 128; index++) {
			messages.push({
				role: "toolResult",
				toolCallId: `read-${index}`,
				toolName: "read",
				content: [{ type: "text", text: `contents ${index}` }],
				isError: false,
				timestamp: index + 2,
			});
		}
		expect(await countRebuildChunks(messages)).toBeGreaterThan(0);
	});
});

describe("UiHelpers.renderInitialMessages — image replay", () => {
	it("restores eval image blocks onto rebuilt tool output", async () => {
		await Settings.init({ inMemory: true, overrides: { "terminal.showImages": true } });
		setTerminalImageProtocol(ImageProtocol.Sixel);
		const transcript = transcriptWith([
			assistantToolCall("eval-image", "eval", { language: "py", code: "print(image)" }),
			{
				role: "toolResult",
				toolCallId: "eval-image",
				toolName: "eval",
				content: [{ type: "text", text: "(1 image; no text output)" }, pngImage],
				details: {
					language: "python",
					cells: [{ index: 0, code: "print(image)", output: "image 1: 1x1", status: "complete" }],
				},
				isError: false,
				timestamp: 2,
			},
		]);

		const { ctx, chatContainer } = makeRenderCtx(transcript);

		await new UiHelpers(ctx).renderInitialMessages();

		expect(hasImageComponent(chatContainer)).toBe(true);
		expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).toContain("image 1: 1x1");
	});

	it("restores manual Bash image blocks from persisted message content", async () => {
		await Settings.init({ inMemory: true, overrides: { "terminal.showImages": true } });
		setTerminalImageProtocol(ImageProtocol.Sixel);
		const transcript = transcriptWith([
			{
				role: "bashExecution",
				command: "emit-image",
				output: "generated",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				images: [pngImage],
				timestamp: 1,
			},
		]);
		const { ctx, chatContainer } = makeRenderCtx(transcript);

		await new UiHelpers(ctx).renderInitialMessages();

		expect(countImageComponents(chatContainer)).toBe(1);
		expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).toContain("$ emit-image");
	});

	it("preserves hidden read images so enabling them later can replay the image", async () => {
		await Settings.init({ inMemory: true, overrides: { "terminal.showImages": false } });
		setTerminalImageProtocol(ImageProtocol.Sixel);
		const transcript = transcriptWith([
			assistantToolCall("read-hidden", "read", { path: "hidden.png" }),
			{
				role: "toolResult",
				toolCallId: "read-hidden",
				toolName: "read",
				content: [{ type: "text", text: "Read image: hidden.png" }, pngImage],
				isError: false,
				timestamp: 2,
			},
		]);
		const { ctx, chatContainer } = makeRenderCtx(transcript, false);

		await new UiHelpers(ctx).renderInitialMessages();

		expect(hasImageComponent(chatContainer)).toBe(false);
		const assistant = chatContainer.children.find(
			(child): child is AssistantMessageComponent => child instanceof AssistantMessageComponent,
		);
		expect(assistant).toBeDefined();
		assistant?.setImagesVisible(true);
		expect(hasImageComponent(chatContainer)).toBe(true);
	});

	it("preserves tool-result images while tool activity is hidden so revealing it can replay the image", async () => {
		await Settings.init({ inMemory: true, overrides: { "terminal.showImages": true } });
		setTerminalImageProtocol(ImageProtocol.Sixel);
		const transcript = transcriptWith([
			assistantToolCall("read-tool-hidden", "read", { path: "tool-hidden.png" }),
			{
				role: "toolResult",
				toolCallId: "read-tool-hidden",
				toolName: "read",
				content: [{ type: "text", text: "Read image: tool-hidden.png" }, pngImage],
				isError: false,
				timestamp: 2,
			},
		]);
		const { ctx, chatContainer } = makeRenderCtx(transcript, true, true);

		await new UiHelpers(ctx).renderInitialMessages();

		expect(hasImageComponent(chatContainer)).toBe(false);
		const assistant = chatContainer.children.find(
			(child): child is AssistantMessageComponent => child instanceof AssistantMessageComponent,
		);
		expect(assistant).toBeDefined();
		assistant?.setToolResultImagesVisible(true);
		expect(hasImageComponent(chatContainer)).toBe(true);
	});

	it("replays reopened session image blocks through the cold-start rebuild path", async () => {
		await Settings.init({ inMemory: true, overrides: { "terminal.showImages": true } });
		setTerminalImageProtocol(ImageProtocol.Sixel);
		using tempDir = TempDir.createSync("@pi-render-initial-image-replay-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		session.appendMessage(assistantToolCall("read-reopened", "read", { path: "reopened.png" }));
		session.appendMessage({
			role: "toolResult",
			toolCallId: "read-reopened",
			toolName: "read",
			content: [{ type: "text", text: "Read image: reopened.png" }, pngImage],
			isError: false,
			timestamp: 2,
		});
		session.appendMessage(assistantToolCall("eval-reopened", "eval", { language: "py", code: "print(image)" }));
		session.appendMessage({
			role: "toolResult",
			toolCallId: "eval-reopened",
			toolName: "eval",
			content: [{ type: "text", text: "(displayed 1 image; no text output)" }, pngImage],
			details: {
				language: "python",
				cells: [{ index: 0, code: "print(image)", output: "image 1: 1x1", status: "complete" }],
			},
			isError: false,
			timestamp: 4,
		});
		await session.flush();
		const sessionFile = session.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		const reloaded = await SessionManager.open(sessionFile);
		const transcript = reloaded.buildSessionContext({ transcript: true });
		const { ctx, chatContainer } = makeRenderCtx(transcript);

		await new UiHelpers(ctx).renderInitialMessages({ clearTerminalHistory: true });

		expect(countImageComponents(chatContainer)).toBe(2);
		expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).toContain("Read reopened.png");
		expect(ctx.ui.requestRender).toHaveBeenCalledWith(true, { clearScrollback: true });
	});
});

describe("UiHelpers.renderInitialMessages — hidden tool activity", () => {
	it("hides replayed tool cards without discarding them from the persisted transcript", async () => {
		const toolCallId = "replayed-hidden-tool";
		const toolArgumentMarker = "REPLAYED TOOL ARGUMENT MARKER";
		const toolResultMarker = "REPLAYED TOOL RESULT MARKER";
		const narrationMarker = "ASSISTANT NARRATION STAYS VISIBLE";
		const finalMarker = "FINAL ASSISTANT RESPONSE STAYS VISIBLE";
		const transcript = transcriptWith([
			{
				...assistantToolCall(toolCallId, "contract_probe", { value: toolArgumentMarker }),
				content: [
					{ type: "text", text: narrationMarker },
					{ type: "toolCall", id: toolCallId, name: "contract_probe", arguments: { value: toolArgumentMarker } },
				],
			},
			{
				role: "toolResult",
				toolCallId,
				toolName: "contract_probe",
				content: [{ type: "text", text: toolResultMarker }],
				isError: false,
				timestamp: 2,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: finalMarker }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet",
				usage: emptyUsage,
				stopReason: "stop",
				timestamp: 3,
			},
		]);

		const hidden = makeRenderCtx(transcript, true, true);
		await new UiHelpers(hidden.ctx).renderInitialMessages();
		const hiddenRender = Bun.stripANSI(hidden.chatContainer.render(120).join("\n"));
		expect(hiddenRender).toContain(narrationMarker);
		expect(hiddenRender).toContain(finalMarker);
		expect(hiddenRender).not.toContain(toolArgumentMarker);
		expect(hiddenRender).not.toContain(toolResultMarker);

		const visible = makeRenderCtx(transcript, true, false);
		await new UiHelpers(visible.ctx).renderInitialMessages();
		const visibleRender = Bun.stripANSI(visible.chatContainer.render(120).join("\n"));
		expect(visibleRender).toContain(toolArgumentMarker);
		expect(visibleRender).toContain(toolResultMarker);
	});

	it("hides and restores persisted internal activity blocks", async () => {
		const transcript = transcriptWith([
			{
				role: "custom",
				customType: "async-result",
				content: "",
				display: true,
				details: { jobId: "ASYNC_JOB_MARKER", type: "bash", label: "async marker" },
				timestamp: 1,
			},
			{
				role: "custom",
				customType: "lsp-late-diagnostic",
				content: "",
				display: true,
				details: {
					files: [
						{
							path: "/tmp/internal.ts",
							summary: "1 error(s)",
							errored: true,
							messages: ["internal.ts:1:1 [error] [typescript] LATE_DIAGNOSTIC_MARKER (2322)"],
						},
					],
				},
				timestamp: 2,
			},
			{
				role: "custom",
				customType: "launch-completion",
				content: "LAUNCH_COMPLETION_MARKER",
				display: true,
				timestamp: 3,
			},
		]);

		const hidden = makeRenderCtx(transcript, true, true);
		await new UiHelpers(hidden.ctx).renderInitialMessages();
		const hiddenRender = Bun.stripANSI(hidden.chatContainer.render(120).join("\n"));
		expect(hiddenRender).not.toContain("ASYNC_JOB_MARKER");
		expect(hiddenRender).not.toContain("LATE_DIAGNOSTIC_MARKER");
		expect(hiddenRender).not.toContain("LAUNCH_COMPLETION_MARKER");

		const visible = makeRenderCtx(transcript, true, false);
		await new UiHelpers(visible.ctx).renderInitialMessages();
		const visibleRender = Bun.stripANSI(visible.chatContainer.render(120).join("\n"));
		expect(visibleRender).toContain("ASYNC_JOB_MARKER");
		expect(visibleRender).toContain("LATE_DIAGNOSTIC_MARKER");
		expect(visibleRender).toContain("LAUNCH_COMPLETION_MARKER");
	});

	it("keeps normal warnings visible and hides warnings tied to tool activity", () => {
		const hidden = makeRenderCtx(makeEmptyContext(), true, true);
		const hiddenHelpers = new UiHelpers(hidden.ctx);
		hiddenHelpers.showWarning("NORMAL_WARNING_MARKER");
		hiddenHelpers.showWarning("TODO_WARNING_MARKER", { hideWithToolActivity: true });
		const hiddenRender = Bun.stripANSI(hidden.chatContainer.render(120).join("\n"));
		expect(hiddenRender).toContain("NORMAL_WARNING_MARKER");
		expect(hiddenRender).not.toContain("TODO_WARNING_MARKER");

		const visible = makeRenderCtx(makeEmptyContext(), true, false);
		new UiHelpers(visible.ctx).showWarning("TODO_WARNING_MARKER", { hideWithToolActivity: true });
		expect(Bun.stripANSI(visible.chatContainer.render(120).join("\n"))).toContain("TODO_WARNING_MARKER");
	});

	it("hides the stripped-tool-calls placeholder with tool activity and restores it on reveal", async () => {
		const strippedAssistant: AgentMessage & StrippedToolCallsMarker = {
			role: "assistant",
			content: [{ type: "text", text: "narration" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: emptyUsage,
			stopReason: "stop",
			timestamp: 1,
			strippedToolCalls: 2,
		};
		const transcript = transcriptWith([strippedAssistant]);

		const hidden = makeRenderCtx(transcript, true, true);
		await new UiHelpers(hidden.ctx).renderInitialMessages();
		expect(Bun.stripANSI(hidden.chatContainer.render(120).join("\n"))).not.toContain(
			"elided — no result on this branch",
		);

		// A live reveal must restore the placeholder without a transcript rebuild.
		hidden.chatContainer.setToolActivityVisible(true);
		expect(Bun.stripANSI(hidden.chatContainer.render(120).join("\n"))).toContain(
			"2 tool calls elided — no result on this branch",
		);
	});
});

describe("UiHelpers.renderSessionContext — error-stop tool calls", () => {
	it("keeps the synthetic assistant error result instead of replaying a later tool result", async () => {
		await Settings.init({ inMemory: true });
		const transcript = transcriptWith([
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "error-tool",
						name: "eval",
						arguments: { language: "py", code: "raise RuntimeError('boom')" },
					},
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet",
				usage: emptyUsage,
				stopReason: "error",
				errorMessage: "synthetic assistant stop error",
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "error-tool",
				toolName: "eval",
				content: [{ type: "text", text: "late tool result must not replace the assistant stop error" }],
				isError: false,
				timestamp: 2,
			},
		]);
		const { ctx, chatContainer } = makeRenderCtx(transcript);

		await new UiHelpers(ctx).renderInitialMessages();

		const rendered = Bun.stripANSI(chatContainer.render(120).join("\n"));
		expect(rendered).toContain("synthetic assistant stop error");
		expect(rendered).not.toContain("late tool result must not replace the assistant stop error");
	});
});

describe("UiHelpers.renderSessionContext — mid-stream tool call rebuild", () => {
	it("decodes streamed write content from partialJson, not the provider's stale parsed arguments", async () => {
		// A transcript rebuild (theme change, settings edit, focus replay) can land
		// while a write's args still stream. The provider re-parses `arguments`
		// only every STREAMING_JSON_PARSE_MIN_GROWTH bytes, so the parsed snapshot
		// lags the raw buffer. The rebuilt preview must decode from the buffer —
		// exactly like the live reveal path — or the write body freezes at the
		// last throttled parse until more bytes arrive.
		await Settings.init({ inMemory: true });
		const staleContent = "line one of the streamed write";
		const grownBuffer = `{"path":"/tmp/mid.ts","content":"${staleContent}\\nGROWN_TAIL_SENTINEL`;
		const transcript = transcriptWith([
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "write-mid",
						name: "write",
						// Provider-parsed snapshot from BEFORE the buffer grew.
						arguments: { path: "/tmp/mid.ts", content: staleContent },
						[kStreamingPartialJson]: grownBuffer,
					},
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet",
				usage: emptyUsage,
				stopReason: "toolUse",
				timestamp: 1,
			},
		]);
		const { ctx, chatContainer } = makeRenderCtx(transcript);

		await new UiHelpers(ctx).renderInitialMessages();

		const rendered = Bun.stripANSI(chatContainer.render(120).join("\n"));
		expect(rendered).toContain("GROWN_TAIL_SENTINEL");
	});
});

describe("UiHelpers.renderInitialMessages — replay convergence (issue #7811)", () => {
	/** getEntries mock whose returned array grows on every call, simulating a
	 * source that persists a new session entry during every replay pass. */
	function growingEntriesCtx(): RenderInitialMessagesTestContext {
		const made = makeCtx();
		let calls = 0;
		const getEntries = vi.fn(() => {
			calls++;
			return Array.from({ length: calls }, () => ({ type: "message" }));
		});
		(made.ctx.viewSession.sessionManager as unknown as { getEntries: unknown }).getEntries = getEntries;
		(made.ctx.sessionManager as unknown as { getEntries: unknown }).getEntries = getEntries;
		return made;
	}

	it("terminates when entries are persisted during every replay pass", async () => {
		// Regression: the replay restart loop was unbounded. A source persisting
		// one entry per pass made the entry-count check permanently false, so a
		// large resumed session replayed from scratch forever at 100% CPU
		// (issue #7811). The loop must give up after a bounded number of
		// restarts and accept the transcript it just replayed.
		await Settings.init({ inMemory: true });
		const { ctx, transcriptSpy } = growingEntriesCtx();

		await new UiHelpers(ctx).renderInitialMessages();

		// The initial pass plus four retries reaches the five-attempt cap.
		expect(transcriptSpy).toHaveBeenCalledTimes(5);
		expect(ctx.initialChatRendered).toBeTrue();
	});

	it("still replays once more when a single entry lands mid-replay", async () => {
		// The intended reconciliation must survive the cap: one entry persisted
		// during the first pass triggers exactly one restart against the fresh
		// context, then the stable entry count exits the loop.
		await Settings.init({ inMemory: true });
		const { ctx, transcriptSpy } = makeCtx();
		const lengths = [0, 1, 1, 1, 1, 1, 1, 1];
		let call = 0;
		const getEntries = vi.fn(() => {
			const length = lengths[Math.min(call, lengths.length - 1)]!;
			call++;
			return Array.from({ length }, () => ({ type: "message" }));
		});
		(ctx.viewSession.sessionManager as unknown as { getEntries: unknown }).getEntries = getEntries;
		(ctx.sessionManager as unknown as { getEntries: unknown }).getEntries = getEntries;

		await new UiHelpers(ctx).renderInitialMessages();

		// Initial context build + exactly one reconciliation restart.
		expect(transcriptSpy).toHaveBeenCalledTimes(2);
		expect(ctx.initialChatRendered).toBeTrue();
	});
});
describe("UiHelpers.renderInitialMessages — prompt history isolation", () => {
	it("never calls editor.addToHistory when rendering past user messages", async () => {
		await Settings.init({ inMemory: true });
		const transcript = transcriptWith([
			{ role: "user", content: "first user prompt", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "reply 1" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet",
				usage: emptyUsage,
				stopReason: "stop",
				timestamp: 2,
			},
			{ role: "user", content: "second user prompt", timestamp: 3 },
			{
				role: "assistant",
				content: [{ type: "text", text: "reply 2" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet",
				usage: emptyUsage,
				stopReason: "stop",
				timestamp: 4,
			},
		]);
		const { ctx } = makeRenderCtx(transcript);

		await new UiHelpers(ctx).renderInitialMessages();

		expect(ctx.editor.addToHistory).not.toHaveBeenCalled();
	});
});
