import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type ExtensionActions, ExtensionSendQueue } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { jsx } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";

const IDLE_NOTICE = "IDLE_EXTENSION_NOTICE";
const CARD_REPLY = "CARD_REPLY";

let tempDir: TempDir;
let authStorage: AuthStorage;

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterAll(() => {
	resetSettingsForTest();
});

beforeEach(async () => {
	tempDir = TempDir.createSync("pi-idle-initial-render-");
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	authStorage.keys.setRuntime("openai", "openai-test-key");
});

afterEach(() => {
	vi.restoreAllMocks();
	authStorage.close();
	tempDir.removeSync();
});

function createInteractiveTranscript(history: Message[] = []) {
	const sessionManager = SessionManager.inMemory(tempDir.path());
	for (const message of history) sessionManager.appendMessage(message);
	const mock = createMockModel({
		provider: "openai",
		id: "gpt-test",
		handler: () => ({ content: [CARD_REPLY] }),
	});
	const { model } = mock;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: history },
		convertToLlm,
		streamFn: mock.stream,
	});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"todo.enabled": false,
	});
	settings.setModelRole("default", `${model.provider}/${model.id}`);
	const created = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry: new ModelRegistry(authStorage),
		toolRegistry: new Map(),
	});
	const ctx = createInteractiveModeContext({
		session: created,
		sessionManager,
		initialChatRendered: false,
		setToolUIContext: vi.fn(),
		syncComposerShape: vi.fn(),
		syncExtensionLinks: vi.fn(),
	});
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
	ctx.renderSessionContext = helpers.renderSessionContext.bind(helpers);
	ctx.renderSessionContextIncrementally = helpers.renderSessionContextIncrementally.bind(helpers);
	const controller = new EventController(ctx);
	ctx.eventController = controller;
	const focus = new SessionFocusController(ctx);
	// As the mode routes it: the start replay is one link of the event dispatch chain.
	ctx.renderInitialMessages = options =>
		options?.preserveExistingChat && !options.inRebuild
			? focus.replayStart(options)
			: helpers.renderInitialMessages(options);
	created.subscribe(event => controller.dispatchSessionEvent(event));
	ctx.present(() => jsx("text", { spans: [{ t: "WELCOME_BANNER" }] }));
	return {
		ctx,
		created,
		[Symbol.asyncDispose]: () => created.dispose(),
		sendIdleDisplay: (body: string) =>
			created.sendCustomMessage(
				{
					customType: "idle-status",
					content: body,
					display: true,
					attribution: "agent",
				},
				{ triggerTurn: false },
			),
		copiesOf: (text: string) => renderTranscript(ctx).filter(line => line.includes(text)).length,
	};
}

describe("idle display messages during initial transcript render", () => {
	it.each(["before", "after"])("paints exactly once when sent %s initial render", async timing => {
		await using h = createInteractiveTranscript();
		if (timing === "before") await h.sendIdleDisplay("NOTICE");
		await h.ctx.renderInitialMessages({ preserveExistingChat: true });
		if (timing === "after") await h.sendIdleDisplay("NOTICE");
		expect(h.copiesOf("NOTICE")).toBe(1);
		expect(h.copiesOf("WELCOME_BANNER")).toBe(1);
	});

	it("paints exactly once when its event waits in the dispatch chain ahead of the start replay", async () => {
		await using h = createInteractiveTranscript();
		const events = h.ctx.eventController;
		const { promise: held, resolve: release } = Promise.withResolvers<void>();
		const holding = events.runSerialized(() => held);
		const { promise: arrived, resolve: arrive } = Promise.withResolvers<void>();
		// Subscribed after the controller: its event is numbered in the chain by the time this runs.
		h.created.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "custom") arrive();
		});
		const arrivals = events.viewArrivals;
		const sent = h.sendIdleDisplay("EARLY_NOTICE");
		await arrived;
		expect(events.viewArrivals).toBeGreaterThan(arrivals);
		const render = h.ctx.renderInitialMessages({ preserveExistingChat: true });
		release();
		await Promise.all([holding, sent, render]);
		expect(h.copiesOf("EARLY_NOTICE")).toBe(1);
		expect(h.copiesOf("WELCOME_BANNER")).toBe(1);
	});

	it.each([0, 1, 2, 3, 4, 5])("replays a message landing as the final pass ends (offset %s)", async offset => {
		await using h = createInteractiveTranscript();
		const render = h.ctx.renderSessionContextIncrementally;
		let sent: Promise<boolean> | undefined;
		h.ctx.renderSessionContextIncrementally = async (...args) => {
			await render(...args);
			if (sent) return;
			sent = h.sendIdleDisplay("FINAL_PASS_BODY");
			for (let tick = 0; tick < offset; tick++) await Promise.resolve();
		};
		await h.ctx.renderInitialMessages({ preserveExistingChat: true });
		await sent;
		expect(h.copiesOf("FINAL_PASS_BODY")).toBe(1);
	});
});

type SendOptions = Parameters<ExtensionActions["sendMessage"]>[1];

/** The drawn transcript of `history`, with an extension's actions wired to it and a rebuild that draws it anew. */
async function extensionTranscript(history: Message[]) {
	const h = createInteractiveTranscript(history);
	const { ctx, created } = h;
	const controller = ctx.eventController;
	let actions: ExtensionActions | undefined;
	const fakeRunner = {
		initialize: (a: ExtensionActions) => {
			actions = a;
		},
		onError: () => {},
		emit: async () => undefined,
		sends: new ExtensionSendQueue(),
		hasHandlers: () => false,
		setToolApprovalPreviewWaiter: () => () => {},
		getMessageRenderer: () => undefined,
		getAssistantThinkingRenderers: () => undefined,
		getAssistantTextRenderers: () => [],
		getComposerShapes: () => [],
	};
	Object.defineProperty(created, "extensionRunner", {
		value: fakeRunner,
		configurable: true,
	});
	const rebuild = vi.fn(() => {
		ctx.shell.transcript.retain(new Set());
		ctx.renderSessionContext(created.buildTranscriptSessionContext());
	});
	ctx.rebuildChatFromMessages = rebuild;
	await new ExtensionUiController(ctx).initHooksAndCustomTools();
	await ctx.renderInitialMessages({ preserveExistingChat: true });
	const send = vi.spyOn(created, "sendCustomMessage");
	return {
		...h,
		rebuild,
		/** Sends `content` from the extension; resolves once the controller has shown it. */
		send: async (content: string, options: SendOptions, display = true, tag?: string): Promise<void> => {
			actions!.sendMessage({ customType: "example.notice", content, display, attribution: "agent", tag }, options);
			// The controller registered its paint continuation before this await.
			await send.mock.results.at(-1)?.value;
		},
		/** Resolves once the turns that the sends started ended and the view drew every queued event. */
		settled: async (): Promise<void> => {
			await created.waitForIdle();
			await controller.runSerialized(async () => {});
		},
		/** The first line of the drawn transcript that holds each text. */
		linesOf: (...texts: string[]): number[] => {
			const lines = renderTranscript(ctx);
			return texts.map(text => lines.findIndex(line => line.includes(text)));
		},
	};
}

it.each([true, false])("keeps existing transcript blocks when an extension sends display:%s", async display => {
	await using h = await extensionTranscript([
		{ role: "user", content: "FIRST_PROMPT", timestamp: 1 },
		{
			...createAssistantMessage(""),
			content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo hi" } }],
			stopReason: "toolUse",
		},
		{
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: "hi" }],
			isError: false,
			timestamp: 3,
		},
		createAssistantMessage("FINAL_REPLY"),
	]);
	const { ctx } = h;
	const before = [...ctx.shell.transcript.blocks()];
	expect(before.some(block => ctx.transcriptEntry(block)?.kind === "tool")).toBe(true);

	await h.send(IDLE_NOTICE, { deliverAs: "nextTurn", triggerTurn: false }, display);
	await h.settled();

	const after = ctx.shell.transcript.blocks();
	expect(h.rebuild).not.toHaveBeenCalled();
	expect(after).toHaveLength(before.length + Number(display));
	for (const [index, block] of before.entries()) expect(after[index]).toBe(block);
	expect(h.copiesOf(IDLE_NOTICE)).toBe(Number(display));
	if (display) {
		const [reply, notice] = h.linesOf("FINAL_REPLY", IDLE_NOTICE);
		expect(reply).toBeLessThan(notice!);
	}
});

describe("an extension's message that the session announces", () => {
	const finishedTurn = (): Message[] => [
		{ role: "user", content: "FIRST_PROMPT", timestamp: 1 },
		createAssistantMessage("FINAL_REPLY"),
	];

	it.each([
		["starts no turn", false],
		["starts a turn", true],
	])("is drawn once, with no rebuild, when it %s", async (_case, triggerTurn) => {
		await using h = await extensionTranscript(finishedTurn());
		const before = [...h.ctx.shell.transcript.blocks()];

		await h.send(IDLE_NOTICE, { triggerTurn });

		expect(h.rebuild).not.toHaveBeenCalled();
		const after = h.ctx.shell.transcript.blocks();
		for (const [index, block] of before.entries()) expect(after[index]).toBe(block);
		expect(h.copiesOf(IDLE_NOTICE)).toBe(1);
		expect(h.copiesOf(CARD_REPLY)).toBe(Number(triggerTurn));
		const lines = h.linesOf("FINAL_REPLY", IDLE_NOTICE, ...(triggerTurn ? [CARD_REPLY] : []));
		expect(lines).toEqual(lines.toSorted((a, b) => a - b));
	});

	it("is drawn once, with no rebuild, when the turn it starts replaces the history", async () => {
		await using h = await extensionTranscript(finishedTurn());
		const { created } = h;
		const before = created.messages;
		created.subscribe(event => {
			// As a prune after the turn does.
			if (event.type !== "agent_end") return;
			created.replaceMessagesFromSessionContext(created.buildDisplaySessionContext().messages);
		});

		await h.send(IDLE_NOTICE, { triggerTurn: true });

		expect(created.messages).not.toBe(before);
		expect(h.rebuild).not.toHaveBeenCalled();
		expect(h.copiesOf(IDLE_NOTICE)).toBe(1);
		expect(h.copiesOf(CARD_REPLY)).toBe(1);
	});

	it.each([
		["start no turn", 28, { deliverAs: "steer", triggerTurn: false }],
		["wait for the next turn", 28, { deliverAs: "nextTurn", triggerTurn: false }],
		["ask for a turn, which the first of them starts", 50, { deliverAs: "aside", triggerTurn: true }],
	] as const)(
		"is drawn once, in order and with no rebuild, among others of one tick that %s",
		async (_case, count, options) => {
			await using h = await extensionTranscript(finishedTurn());
			const texts = Array.from({ length: count }, (_, i) => `NOTICE_${i}_END`);
			const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
			try {
				await Promise.all(texts.map(text => h.send(text, options)));
			} finally {
				now.mockRestore();
			}
			await h.settled();

			expect(h.rebuild).not.toHaveBeenCalled();
			for (const text of texts) expect(h.copiesOf(text)).toBe(1);
			const lines = h.linesOf("FINAL_REPLY", ...texts);
			expect(lines).toEqual(lines.toSorted((a, b) => a - b));
		},
	);

	it("is drawn once when a rebuild that shows it runs before its event", async () => {
		await using h = await extensionTranscript(finishedTurn());
		const { eventController } = h.ctx;
		const { promise: held, resolve: release } = Promise.withResolvers<void>();
		void eventController.runSerialized(() => held);
		void eventController.runSerialized(async () => h.rebuild());

		await h.send(IDLE_NOTICE, { triggerTurn: false });
		release();
		await h.settled();

		expect(h.rebuild).toHaveBeenCalledTimes(1);
		expect(h.copiesOf(IDLE_NOTICE)).toBe(1);
	});

	it.each([
		["silent", { deliverAs: "nextTurn", triggerTurn: false }],
		["announced", { triggerTurn: false }],
	] as const)("is announced whole before the next one of its tick when it is %s", async (_case, options) => {
		await using h = await extensionTranscript(finishedTurn());
		const events: string[] = [];
		h.created.subscribe(event => {
			if (event.type !== "message_start" && event.type !== "message_end") return;
			if (event.message.role === "custom") events.push(`${event.type} ${event.message.content}`);
		});

		await Promise.all([h.send("A", options), h.send("B", options)]);

		expect(events).toEqual(["message_start A", "message_end A", "message_start B", "message_end B"]);
	});

	it.each([
		["silent", { deliverAs: "nextTurn", triggerTurn: false }],
		["announced", { triggerTurn: false }],
	] as const)("is drawn once after a withdrawn send when it is %s", async (_case, options) => {
		await using h = await extensionTranscript(finishedTurn());

		const withdrawn = h.send("WITHDRAWN_NOTICE", { deliverAs: "nextTurn", triggerTurn: false }, true, "taken-back");
		const kept = h.send("KEPT_NOTICE", options);
		h.created.withdrawQueued(["taken-back"]);
		await Promise.all([withdrawn, kept]);
		await h.settled();

		expect(h.copiesOf("WITHDRAWN_NOTICE")).toBe(0);
		expect(h.copiesOf("KEPT_NOTICE")).toBe(1);
	});

	it.each([
		["after the newest one stored, however far that is ahead of the clock", 60_000],
		["of its own when the newest one stored has a damaged time", Number.NaN],
	])("gets a time %s", async (_case, ahead) => {
		await using h = await extensionTranscript(finishedTurn());
		const stored = Date.now() + ahead;
		h.created.agent.appendMessage({
			role: "custom",
			customType: "example.notice",
			content: "STORED_BY_AN_EARLIER_PROCESS",
			display: true,
			timestamp: stored,
		});

		await h.send(IDLE_NOTICE, { triggerTurn: false });
		await h.settled();

		expect(h.copiesOf(IDLE_NOTICE)).toBe(1);
		const sent = h.created.messages.at(-1)!;
		expect(sent).toMatchObject({ content: IDLE_NOTICE });
		if (Number.isFinite(stored)) expect(sent.timestamp).toBe(stored + 1);
		else expect(Number.isFinite(sent.timestamp)).toBe(true);
	});

	it.each([0, 1, 2, 3, 4, 5])(
		"is drawn once, after the history, when it lands in a replay (offset %s)",
		async offset => {
			await using h = await extensionTranscript(finishedTurn());

			const replay = h.ctx.renderInitialMessages({ clearTerminalHistory: true });
			for (let tick = 0; tick < offset; tick++) await Promise.resolve();
			await h.send(IDLE_NOTICE, { triggerTurn: false });
			await replay;

			expect(h.copiesOf(IDLE_NOTICE)).toBe(1);
			const [reply, notice] = h.linesOf("FINAL_REPLY", IDLE_NOTICE);
			expect(reply).toBeLessThan(notice!);
		},
	);
});
