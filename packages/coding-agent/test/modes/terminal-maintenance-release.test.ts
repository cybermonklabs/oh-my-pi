/**
 * The terminal's side of the maintenance record: `/compact`, `/handoff`, a yield `/compact`, a model switch and an
 * extension's `ctx.compact()` take their record before any side effect, and the input queued while it is held goes
 * out once, in order, through the record's release walk (or back to the editor when the release fails or is revoked).
 *
 * Observables: the model requests (and the model each one went to), the session journal, the terminal's editor and
 * its compaction queue.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { RegisteredCommand } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { DroppedPrompt, ManualPass } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getThemeByName, initTheme, setThemeInstance } from "@oh-my-pi/pi-tui/theme";
import { setKeybindings } from "@oh-my-pi/pi-tui";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { fakeManualPasses } from "../helpers/fake-manual-pass";
import { TempDir } from "@oh-my-pi/pi-utils";

const keybindings = { getKeys: () => ["escape"] };

function createContainer() {
	return {
		children: [] as unknown[],
		addChild(child: unknown) {
			this.children.push(child);
		},
		clear() {
			this.children = [];
		},
		disposeChildren() {
			this.children = [];
		},
	};
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
		await Bun.sleep(5);
	}
}

/** Each marker appears exactly once in `text`, in the given order. */
function expectOnceInOrder(text: string, markers: string[]): void {
	expect(markers.map(marker => text.split(marker).length - 1)).toEqual(markers.map(() => 1));
	const positions = markers.map(marker => text.indexOf(marker));
	expect([...positions].sort((a, b) => a - b)).toEqual(positions);
}

/** An extension that registers `commands` and nothing else. */
function commandExtension(commands: RegisteredCommand[]): Extension {
	const extensionPath = "/test/release-commands.ts";
	return {
		path: extensionPath,
		resolvedPath: extensionPath,
		handlers: new Map(),
		tools: new Map(),
		assistantThinkingRenderers: [],
		assistantTextRenderers: [],
		transcriptPresenters: [],
		linkSchemes: [],
		fileWriteFallbackHandlers: [],
		fileDeleteFallbackHandlers: [],
		messageRenderers: new Map(),
		composerShapes: new Map(),
		commands: new Map(commands.map(command => [command.name, command])),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

type PassKind = "compact" | "handoff";

describe("terminal maintenance record release", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let sessionManager: SessionManager;
	let session: AgentSession;
	let models: MockModel;
	/** The model each request went to, in order. */
	let requestModels: string[];
	/** Local commands and model requests, in the order they happened. */
	let events: string[];

	beforeAll(async () => {
		const theme = await getThemeByName("dark");
		if (!theme) throw new Error("Expected dark theme");
		setThemeInstance(theme);
	});

	/** Route the session's requests to `mock`, recording the model and the moment of each. */
	function useModel(mock: MockModel): void {
		models = mock;
		session.agent.streamFn = (model, context, options) => {
			requestModels.push(model.id);
			events.push("request");
			return mock.stream(model, context, options);
		};
		session.agent.getApiKey = () => "test-key";
	}

	/**
	 * A session over two seed messages, with `commands` registered as extension slash commands (the session runs
	 * them locally, as `prompt` routes them).
	 */
	function setUp(commands: RegisteredCommand[] = []): void {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model");
		sessionManager = SessionManager.create(dir.path(), dir.path());
		const modelRegistry = new ModelRegistry(authStorage);
		const extensionRunner =
			commands.length > 0
				? new ExtensionRunner(
						[commandExtension(commands)],
						new ExtensionRuntime(),
						dir.path(),
						sessionManager,
						modelRegistry,
					)
				: undefined;
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm: compactionModule.defaultConvertToLlm,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["soft"],
			}),
			modelRegistry,
			extensionRunner,
		});
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "seed response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 16,
				output: 8,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 24,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		});
		useModel(createMockModel({ handler: () => ({ content: ["answer"] }) }));
	}

	beforeEach(async () => {
		dir = TempDir.createSync("@pi-terminal-maintenance-release-");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		requestModels = [];
		events = [];
		setUp();
	});

	afterEach(async () => {
		await session.dispose();
		authStorage.close();
		try {
			await dir.remove();
		} catch {}
		vi.restoreAllMocks();
	});

	/**
	 * The terminal around the real session: the real controller and release walk, an editor that records what is
	 * handed back to it, and Enter / Ctrl+Enter as the input controller routes them (into the compaction queue while
	 * a record holds the session, otherwise to the session).
	 */
	function terminal() {
		const editor: string[] = [];
		const showWarning = vi.fn();
		const showError = vi.fn();
		const statusContainer = createContainer();
		const handleHotkeysCommand = vi.fn(() => {
			events.push("hotkeys");
		});
		const ctx = {
			session,
			sessionManager,
			loadingAnimation: undefined,
			autoCompactionLoader: undefined,
			retryLoader: undefined,
			focusedAgentId: undefined,
			collabGuest: undefined,
			statusContainer,
			chatContainer: createContainer(),
			keybindings,
			ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
			editor: { onEscape: vi.fn(), setText: vi.fn(), getText: () => "", addToHistory: vi.fn() },
			renderInitialMessages: vi.fn(async () => undefined),
			rebuildChatFromMessages: vi.fn(),
			statusLine: { invalidate: vi.fn(), resetActiveTime: vi.fn() },
			updateEditorBorderColor: vi.fn(),
			reloadTodos: vi.fn(async () => undefined),
			present: vi.fn(),
			ensureLoadingAnimation: vi.fn(),
			maintenanceInterruptKey: () => "escape",
			interruptFromPointer: vi.fn(),
			showStatus: vi.fn(),
			showWarning,
			showError,
			compactionQueuedMessages: [] as CompactionQueuedMessage[],
			compactionQueueOrigin: undefined,
			yieldCompaction: undefined,
			skillCommands: new Map<string, Skill>(),
			fileSlashCommands: new Set<string>(),
			locallySubmittedUserSignatures: new Set<string>(),
			recordLocalSubmission: () => () => {},
			withLocalSubmission: async (_text: string, send: () => Promise<unknown>) => send(),
			updatePendingMessagesDisplay: vi.fn(),
			returnQueuedInputToEditor: vi.fn((entries: readonly { text: string }[]) => {
				editor.push(...entries.map(entry => entry.text));
			}),
			waitForSubmissionDispatches: async () => {},
			hasPendingSubmission: () => false,
			loopPrompt: undefined,
			loopModeEnabled: false,
			armLoopAutoSubmit: vi.fn(),
			pauseLoop: vi.fn(),
			handleHotkeysCommand,
			renderOptimisticSkillMessage: vi.fn(),
			clearOptimisticSkillMessage: vi.fn(),
			optimisticSkillMessagePending: false,
			restoreDroppedPrompt: vi.fn(),
			unfocusSession: vi.fn(async () => {}),
			eventController: { resetTranscriptAnchors: vi.fn() },
			resetObserverRegistry: vi.fn(),
			resetTranscript: vi.fn(),
		} as unknown as InteractiveModeContext;
		/** The input controller's hand-back: a queued `/compact` and the compaction queue go to the editor. */
		const restoreQueue = (): void => {
			const request = ctx.yieldCompaction;
			ctx.yieldCompaction = undefined;
			ctx.compactionQueueOrigin = undefined;
			if (request) editor.push(request.text);
			editor.push(...ctx.compactionQueuedMessages.map(message => message.text));
			ctx.compactionQueuedMessages = [];
		};
		ctx.restoreCompactionQueueToEditor = vi.fn(() => restoreQueue());
		ctx.clearTransientSessionUi = vi.fn((options?: { viewOnly?: boolean; preserveQueue?: boolean }) => {
			if (!options?.viewOnly && !options?.preserveQueue) restoreQueue();
		});
		const helpers = new UiHelpers(ctx);
		const controller = new CommandController(ctx);
		ctx.isKnownSlashCommand = text => helpers.isKnownSlashCommand(text);
		ctx.flushCompactionQueue = options => helpers.flushCompactionQueue(options);
		ctx.releaseCompactionQueue = (pass, context, options) => helpers.releaseCompactionQueue(pass, context, options);
		ctx.handleCompactCommand = (instructions, mode, beforeFlush, options) =>
			controller.handleCompactCommand(instructions, mode, beforeFlush, options);
		ctx.handleHandoffCommand = (instructions, options) => controller.handleHandoffCommand(instructions, options);
		ctx.runYieldCompaction = () => {
			void controller.runYieldCompaction();
		};
		// As the interactive mode wires them.
		session.onManualPassSettled(pass => helpers.onManualPassSettled(pass));
		const dropped = (prompt: DroppedPrompt): void => {
			if (!helpers.claimsDroppedReleasePrompt(prompt)) editor.push(prompt.text);
		};
		session.setPromptDropped(dropped);
		const enter = (text: string): void => {
			if (session.isCompacting) ctx.compactionQueuedMessages.push({ text, mode: "steer" });
			else void session.prompt(text, { streamingBehavior: "steer", origin: "outside" });
		};
		const ctrlEnter = (text: string): void => {
			if (session.isCompacting) ctx.compactionQueuedMessages.push({ text, mode: "followUp" });
			else void session.followUp(text, undefined, { origin: "outside" });
		};
		const queued = (): string[] => ctx.compactionQueuedMessages.map(message => message.text);
		return { ctx, controller, editor, showWarning, showError, statusContainer, enter, ctrlEnter, queued, dropped };
	}

	/** Holds the summarizer's first call until `release`; later calls answer at once. */
	function holdSummarizer() {
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const spy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			entered.resolve();
			await held.promise;
			return {
				summary: "manual compaction summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			};
		});
		return { entered: entered.promise, release: () => held.resolve(), spy };
	}

	/** Holds the handoff document's generation until `release`. */
	function holdHandoffGeneration() {
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const spy = vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async () => {
			entered.resolve();
			await held.promise;
			return "## Goal\nContinue from handoff";
		});
		return { entered: entered.promise, release: () => held.resolve(), spy };
	}

	/** Starts a terminal pass of `kind` whose summary or document is held until `release`. */
	function startHeldPass(controller: CommandController, kind: PassKind) {
		const held = kind === "compact" ? holdSummarizer() : holdHandoffGeneration();
		const command: Promise<unknown> =
			kind === "compact" ? controller.handleCompactCommand() : controller.handleHandoffCommand();
		return { command, entered: held.entered, release: held.release };
	}

	/** Holds the terminal's transcript replay until `release`. */
	function holdReplay(ctx: InteractiveModeContext) {
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		ctx.renderInitialMessages = vi.fn(async () => {
			entered.resolve();
			await held.promise;
		});
		return { entered: entered.promise, release: () => held.resolve() };
	}

	/** Holds the read of the entries before the newest compaction's cut until `release`. */
	function holdHistoryRead() {
		const held = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		let loaded = false;
		vi.spyOn(sessionManager, "isHistoryLoaded").mockImplementation(() => loaded);
		vi.spyOn(sessionManager, "loadHistory").mockImplementation(() => {
			entered.resolve();
			return held.promise.then(() => {
				loaded = true;
			});
		});
		return { entered: entered.promise, release: () => held.resolve() };
	}

	const journal = (): string => JSON.stringify(sessionManager.getBranch());
	const request = (index: number): string => JSON.stringify(models.calls.at(index)?.context.messages ?? []);
	const journalHas =
		(...markers: string[]) =>
		(): boolean =>
			markers.every(marker => journal().includes(marker));

	it("refuses a second /compact before it touches the first one's loader or queue; the queue goes out once, in order", async () => {
		const summarizer = holdSummarizer();
		const t = terminal();

		const first = t.controller.handleCompactCommand();
		await summarizer.entered;
		const firstLoader = t.statusContainer.children[0];
		t.enter("qa-first-41");
		t.ctrlEnter("qa-second-42");
		const second = await t.controller.handleCompactCommand();
		const during = {
			second,
			loaderKept: t.statusContainer.children.includes(firstLoader),
			queued: t.queued(),
			calls: models.calls.length,
		};
		summarizer.release();
		expect(await first).toBe("ok");
		await waitUntil(journalHas("qa-first-41", "qa-second-42"), "both queued messages");
		await session.waitForIdle();

		expect(during).toEqual({ second: "failed", loaderKept: true, queued: ["qa-first-41", "qa-second-42"], calls: 0 });
		expect(t.showWarning).toHaveBeenCalledWith("Compaction already in progress; try /compact again when it ends.");
		expect(summarizer.spy).toHaveBeenCalledTimes(1);
		expectOnceInOrder(journal(), ["qa-first-41", "qa-second-42"]);
		expectOnceInOrder(request(-1), ["qa-first-41", "qa-second-42"]);
		expect(request(0)).not.toContain("qa-second-42");
	});

	it("refuses /compact during an extension's compaction without sending its queue; that pass sends it in order", async () => {
		const summarizer = holdSummarizer();
		const t = terminal();

		const extension = t.controller.executeCompaction({}, false, undefined, undefined, undefined, undefined, {
			initiator: "extension",
		});
		await summarizer.entered;
		const holder = session.currentManualPass;
		const extensionLoader = t.statusContainer.children[0];
		t.enter("ext-one-51");
		t.enter("ext-two-52");
		const refused = await t.controller.handleCompactCommand();
		const during = {
			refused,
			loaderKept: t.statusContainer.children.includes(extensionLoader),
			queued: t.queued(),
			calls: models.calls.length,
		};
		summarizer.release();
		expect(await extension).toBe("ok");
		await waitUntil(journalHas("ext-one-51", "ext-two-52"), "both queued messages");
		await session.waitForIdle();

		expect({ initiator: holder?.initiator, releaseOwner: holder?.releaseOwner }).toEqual({
			initiator: "extension",
			releaseOwner: "terminal",
		});
		expect(during).toEqual({ refused: "failed", loaderKept: true, queued: ["ext-one-51", "ext-two-52"], calls: 0 });
		expect(t.showWarning).toHaveBeenCalledWith("Compaction already in progress; try /compact again when it ends.");
		expectOnceInOrder(journal(), ["ext-one-51", "ext-two-52"]);
		expectOnceInOrder(request(-1), ["ext-one-51", "ext-two-52"]);
	});

	it("joins Enter and Ctrl+Enter during a held handoff replay to the batch, sent after the replay on the new history", async () => {
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue from handoff");
		const t = terminal();
		const replay = holdReplay(t.ctx);

		const command = t.controller.handleHandoffCommand();
		await replay.entered;
		t.enter("replay-enter-61");
		t.ctrlEnter("replay-ctrl-62");
		const during = { compacting: session.isCompacting, queued: t.queued(), calls: models.calls.length };
		replay.release();
		await command;
		await waitUntil(journalHas("replay-enter-61", "replay-ctrl-62"), "both queued messages");
		await session.waitForIdle();

		expect(during).toEqual({ compacting: true, queued: ["replay-enter-61", "replay-ctrl-62"], calls: 0 });
		expect(t.editor).toEqual([]);
		expect(request(0)).toContain("Continue from handoff");
		expectOnceInOrder(journal(), ["replay-enter-61", "replay-ctrl-62"]);
		expectOnceInOrder(request(-1), ["replay-enter-61", "replay-ctrl-62"]);
	});

	it("sends nothing while a model switch's pre-release hook is held, then the terminal message, then the SDK steer, on the new model", async () => {
		const target = getBundledModel("anthropic", "claude-sonnet-4-6");
		if (!target) throw new Error("Expected built-in anthropic model");
		const summarizer = holdSummarizer();
		const t = terminal();
		const hookEntered = Promise.withResolvers<void>();
		const hookHeld = Promise.withResolvers<void>();
		let callsBeforeSwitch = -1;

		const command = t.controller.handleCompactCommand(
			undefined,
			undefined,
			async outcome => {
				hookEntered.resolve();
				await hookHeld.promise;
				callsBeforeSwitch = models.calls.length;
				if (outcome === "ok") await session.setModelTemporary(target);
			},
			{ readerModel: target, origin: "outside" },
		);
		await summarizer.entered;
		t.enter("switch-terminal-71");
		const steer = session.steer("switch-steer-72");
		summarizer.release();
		await hookEntered.promise;
		// A real delay on purpose: a drain the hold failed to stop is scheduled on a timer, so the event loop must
		// turn for it to show.
		await Bun.sleep(20);
		hookHeld.resolve();
		expect(await command).toBe("ok");
		await steer;
		await waitUntil(journalHas("switch-terminal-71", "switch-steer-72"), "the message and the steer");
		await session.waitForIdle();

		expect(callsBeforeSwitch).toBe(0);
		expect(requestModels.length).toBeGreaterThan(0);
		expect(requestModels.every(id => id === target.id)).toBe(true);
		expect(request(0)).toContain("switch-terminal-71");
		expect(request(0)).not.toContain("switch-steer-72");
		expectOnceInOrder(journal(), ["switch-terminal-71", "switch-steer-72"]);
		expectOnceInOrder(request(-1), ["switch-terminal-71", "switch-steer-72"]);
	});

	it.each(["compact", "handoff"] as const)(
		"sends A (Enter), B (Ctrl+Enter), then an SDK steer queued during a %s, each once",
		async kind => {
			const t = terminal();
			const pass = startHeldPass(t.controller, kind);
			await pass.entered;
			t.enter("order-a-81");
			t.ctrlEnter("order-b-82");
			const steer = session.steer("order-steer-83");
			pass.release();
			await pass.command;
			await steer;
			await waitUntil(journalHas("order-a-81", "order-b-82", "order-steer-83"), "A, B and the steer");
			await session.waitForIdle();

			expect(request(0)).toContain("order-a-81");
			expect(request(0)).not.toContain("order-b-82");
			expect(request(0)).not.toContain("order-steer-83");
			expectOnceInOrder(journal(), ["order-a-81", "order-b-82", "order-steer-83"]);
			expectOnceInOrder(request(-1), ["order-a-81", "order-b-82", "order-steer-83"]);
		},
	);

	it("runs a local command at the head of the batch first and keeps a suffix skill ahead of an SDK steer", async () => {
		const skillPath = path.join(dir.path(), "release-skill.md");
		await Bun.write(skillPath, "---\nname: release-skill\n---\nskill-body-92\n");
		const t = terminal();
		t.ctx.skillCommands.set("skill:release-skill", {
			name: "release-skill",
			description: "",
			filePath: skillPath,
			baseDir: dir.path(),
			source: "test",
		} as Skill);
		const summarizer = holdSummarizer();

		const command = t.controller.handleCompactCommand();
		await summarizer.entered;
		t.ctrlEnter("/hotkeys");
		t.enter("skill-head-91");
		t.ctrlEnter("/skill:release-skill");
		const steer = session.steer("skill-steer-93");
		summarizer.release();
		await command;
		await steer;
		await waitUntil(journalHas("skill-head-91", "skill-body-92", "skill-steer-93"), "the batch and the steer");
		await session.waitForIdle();

		expect(events[0]).toBe("hotkeys");
		expect(events.filter(event => event === "hotkeys")).toHaveLength(1);
		expectOnceInOrder(journal(), ["skill-head-91", "skill-body-92", "skill-steer-93"]);
		expectOnceInOrder(request(-1), ["skill-head-91", "skill-body-92", "skill-steer-93"]);
	});

	it("hands the batch behind a queued /compact to its successor: the successor runs, then the text, then the steer", async () => {
		const summarizer = holdSummarizer();
		const t = terminal();
		const compact = vi.spyOn(session, "compact");

		const command = t.controller.handleCompactCommand();
		await summarizer.entered;
		const firstPass = session.currentManualPass;
		t.ctrlEnter("/compact");
		t.enter("successor-text-101");
		const steer = session.steer("successor-steer-102");
		summarizer.release();
		expect(await command).toBe("ok");
		await steer;
		await waitUntil(journalHas("successor-text-101", "successor-steer-102"), "the text and the steer");
		await session.waitForIdle();

		expect(compact).toHaveBeenCalledTimes(2);
		const successor = compact.mock.calls[1]?.[1]?.pass;
		expect(successor).toBeDefined();
		expect(successor).not.toBe(firstPass);
		expect(successor?.initiator).toBe("terminal");
		// The text went out after the successor's pass: after the last compaction entry, on its history.
		const branch = sessionManager.getBranch();
		const lastCompaction = branch.findLastIndex(entry => entry.type === "compaction");
		const text = branch.findIndex(entry => JSON.stringify(entry).includes("successor-text-101"));
		expect(lastCompaction).toBeGreaterThanOrEqual(0);
		expect(text).toBeGreaterThan(lastCompaction);
		expect(request(0)).toContain("successor-text-101");
		expect(request(0)).not.toContain("successor-steer-102");
		expectOnceInOrder(journal(), ["successor-text-101", "successor-steer-102"]);
	});

	it("/new during a held handoff replay puts the batch back in the editor once, and the old release sends nothing", async () => {
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue from handoff");
		const t = terminal();
		const replay = holdReplay(t.ctx);
		const settled: number[] = [];
		session.onManualPassSettled(pass => settled.push(pass.id));

		const command = t.controller.handleHandoffCommand();
		await replay.entered;
		const pass = session.currentManualPass;
		t.enter("new-held-111");
		t.ctrlEnter("new-held-112");
		await t.controller.handleClearCommand();
		const afterNew = { editor: [...t.editor], queued: t.queued(), held: session.currentManualPass };
		replay.release();
		await command;
		await session.waitForIdle();

		expect(afterNew).toEqual({ editor: ["new-held-111", "new-held-112"], queued: [], held: undefined });
		expect(t.editor).toEqual(["new-held-111", "new-held-112"]);
		expect(models.calls).toHaveLength(0);
		expect(journal()).not.toContain("new-held-111");
		expect(settled.filter(id => id === pass?.id)).toHaveLength(1);
	});

	it("returns both drafts in order when the held first admission fails after a later Enter joined the batch", async () => {
		const summarizer = holdSummarizer();
		const t = terminal();
		const admissionEntered = Promise.withResolvers<void>();
		const admissionHeld = Promise.withResolvers<void>();
		const prompt = vi.spyOn(session, "prompt").mockImplementationOnce(async () => {
			admissionEntered.resolve();
			await admissionHeld.promise;
			throw new Error("refused before admission");
		});

		const command = t.controller.handleCompactCommand();
		await summarizer.entered;
		t.enter("draft-first-121");
		summarizer.release();
		await admissionEntered.promise;
		t.enter("draft-later-122");
		const queuedDuringAdmission = t.queued();
		admissionHeld.resolve();
		expect(await command).toBe("ok");

		expect(queuedDuringAdmission).toEqual(["draft-later-122"]);
		expect(t.editor).toEqual(["draft-first-121", "draft-later-122"]);
		expect(t.showError).toHaveBeenCalledWith("Failed to send queued message: refused before admission");
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(models.calls).toHaveLength(0);
		expect(session.currentManualPass).toBeUndefined();
	});

	it("settles the record when the handoff's replay rejects: the batch goes back, a parked SDK prompt is answered once", async () => {
		const generation = holdHandoffGeneration();
		const t = terminal();
		t.ctx.renderInitialMessages = vi.fn(async () => {
			throw new Error("replay failed");
		});

		const command = t.controller.handleHandoffCommand();
		await generation.entered;
		t.enter("replay-batch-131");
		const parked = session.prompt("replay-parked-132");
		generation.release();
		await command;
		await parked;
		await waitUntil(journalHas("replay-parked-132"), "the parked prompt");
		await session.waitForIdle();

		// The replay runs after the handoff published its compaction: its failure is a failure after the commit.
		expect(t.showError).toHaveBeenCalledWith(
			"Handed off the session, but finishing the handoff failed: replay failed",
		);
		expect(t.editor).toEqual(["replay-batch-131"]);
		expect(session.currentManualPass).toBeUndefined();
		expect(models.calls).toHaveLength(1);
		expectOnceInOrder(journal(), ["replay-parked-132"]);
		expect(journal()).not.toContain("replay-batch-131");
	});

	it("settles the record when the pre-release hook rejects: the batch goes back, a parked SDK prompt is answered once", async () => {
		const summarizer = holdSummarizer();
		const t = terminal();

		const command = t.controller.handleCompactCommand(undefined, undefined, async () => {
			throw new Error("hook failed");
		});
		await summarizer.entered;
		t.enter("hook-batch-141");
		const parked = session.prompt("hook-parked-142");
		summarizer.release();
		await expect(command).rejects.toThrow("hook failed");
		await parked;
		await waitUntil(journalHas("hook-parked-142"), "the parked prompt");
		await session.waitForIdle();

		expect(t.editor).toEqual(["hook-batch-141"]);
		expect(session.currentManualPass).toBeUndefined();
		expect(models.calls).toHaveLength(1);
		expectOnceInOrder(journal(), ["hook-parked-142"]);
		expect(journal()).not.toContain("hook-batch-141");
	});

	/** A `/compact` queued for the next yield, with follow-ups held behind it. */
	function queueYieldCompaction(ctx: InteractiveModeContext, followUps: string[]): void {
		ctx.yieldCompaction = {
			sessionId: sessionManager.getSessionId(),
			leafId: sessionManager.getLeafId(),
			text: "/compact",
		};
		ctx.compactionQueuedMessages.push(...followUps.map(text => ({ text, mode: "followUp" as const })));
	}

	it("skips a yield /compact while a handoff replays; the handoff's release sends its follow-ups once, in order", async () => {
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue from handoff");
		const t = terminal();
		const replay = holdReplay(t.ctx);
		const compact = vi.spyOn(session, "compact");

		const command = t.controller.handleHandoffCommand();
		await replay.entered;
		queueYieldCompaction(t.ctx, ["yield-one-151", "yield-two-152"]);
		await t.controller.runYieldCompaction();
		const during = { queued: t.queued(), calls: models.calls.length };
		replay.release();
		await command;
		await waitUntil(journalHas("yield-one-151", "yield-two-152"), "both follow-ups");
		await session.waitForIdle();

		expect(t.showWarning).toHaveBeenCalledWith("Skipped queued compaction: A handoff is already in progress");
		expect(during).toEqual({ queued: ["yield-one-151", "yield-two-152"], calls: 0 });
		expect(compact).not.toHaveBeenCalled();
		expectOnceInOrder(journal(), ["yield-one-151", "yield-two-152"]);
		expectOnceInOrder(request(-1), ["yield-one-151", "yield-two-152"]);
	});

	it("skips a yield /compact while an extension compacts; that pass's release sends its follow-ups once, in order", async () => {
		const summarizer = holdSummarizer();
		const t = terminal();

		const extension = t.controller.executeCompaction({}, false, undefined, undefined, undefined, undefined, {
			initiator: "extension",
		});
		await summarizer.entered;
		queueYieldCompaction(t.ctx, ["yield-ext-161", "yield-ext-162"]);
		await t.controller.runYieldCompaction();
		const during = { queued: t.queued(), calls: models.calls.length };
		summarizer.release();
		await extension;
		await waitUntil(journalHas("yield-ext-161", "yield-ext-162"), "both follow-ups");
		await session.waitForIdle();

		expect(t.showWarning).toHaveBeenCalledWith("Skipped queued compaction: Compaction already in progress");
		expect(during).toEqual({ queued: ["yield-ext-161", "yield-ext-162"], calls: 0 });
		expect(summarizer.spy).toHaveBeenCalledTimes(1);
		expectOnceInOrder(journal(), ["yield-ext-161", "yield-ext-162"]);
		expectOnceInOrder(request(-1), ["yield-ext-161", "yield-ext-162"]);
	});

	it("releases a warm-history yield /compact's follow-ups once when there is nothing to compact", async () => {
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);
		const t = terminal();

		queueYieldCompaction(t.ctx, ["noop-one-171", "noop-two-172"]);
		await t.controller.runYieldCompaction();
		await waitUntil(journalHas("noop-one-171", "noop-two-172"), "both follow-ups");
		await session.waitForIdle();

		expect(t.showWarning).toHaveBeenCalledWith("Nothing to compact (session too small)");
		expect(t.queued()).toEqual([]);
		expect(session.currentManualPass).toBeUndefined();
		expectOnceInOrder(journal(), ["noop-one-171", "noop-two-172"]);
		expectOnceInOrder(request(-1), ["noop-one-171", "noop-two-172"]);
	});

	it("settles a record whose setup throws before the session call: no prompt parks, the next /compact runs, the record is stale", async () => {
		// R3.2: every acquirer releases a record the session body never claimed.
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "manual compaction summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const t = terminal();
		const settled: ManualPass[] = [];
		session.onManualPassSettled(pass => settled.push(pass));
		const compact = vi.spyOn(session, "compact");
		// The terminal's setup between taking the record and calling the session throws, once.
		const disposeChildren = t.statusContainer.disposeChildren.bind(t.statusContainer);
		let failSetup = true;
		t.statusContainer.disposeChildren = () => {
			if (failSetup) {
				failSetup = false;
				throw new Error("setup failed");
			}
			disposeChildren();
		};

		await expect(t.controller.handleCompactCommand()).rejects.toThrow("setup failed");
		const first = settled[0];
		const afterFailure = {
			settled: settled.map(pass => [pass.kind, pass.releaseOwner, pass.outcome]),
			held: session.currentManualPass,
			compacting: session.isCompacting,
			sessionCalls: compact.mock.calls.length,
		};

		const next = session.prompt("r32-next-191");
		await waitUntil(() => models.calls.length === 1, "the next prompt's request");
		await next;
		const nextCompaction = await t.controller.handleCompactCommand();

		expect(afterFailure).toEqual({
			settled: [["compact", "terminal", "cancelled"]],
			held: undefined,
			compacting: false,
			sessionCalls: 0,
		});
		expect(request(0)).toContain("r32-next-191");
		expect(nextCompaction).toBe("ok");
		expect(compact).toHaveBeenCalledTimes(1);
		expect(compact.mock.calls[0]?.[1]?.pass).not.toBe(first);
		await expect(session.compact(undefined, { pass: first })).rejects.toThrow("Stale maintenance pass");
	});

	it("runs a local extension command at the head in place, so a queued /handoff behind it still hands off", async () => {
		await session.dispose();
		setUp([
			{
				name: "release-local",
				handler: async () => {
					events.push("extension command");
				},
			},
		]);
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue from handoff");
		const summarizer = holdSummarizer();
		const t = terminal();
		const handoff = vi.spyOn(session, "handoff");

		const command = t.controller.handleCompactCommand();
		await summarizer.entered;
		t.ctrlEnter("/release-local");
		t.ctrlEnter("/handoff");
		summarizer.release();
		expect(await command).toBe("ok");
		await session.waitForIdle();

		expect(events).toEqual(["extension command"]);
		expect(t.showWarning).not.toHaveBeenCalledWith(
			"Wait for the current response to finish or abort it before handing off.",
		);
		expect(handoff).toHaveBeenCalledTimes(1);
		expect(handoff.mock.calls[0]?.[1]?.pass?.initiator).toBe("terminal");
		expect(models.calls).toHaveLength(0);
	});

	it("runs a local extension command at the head in place, so the next message starts the turn itself", async () => {
		await session.dispose();
		setUp([
			{
				name: "release-local",
				handler: async () => {
					events.push("extension command");
				},
			},
		]);
		const summarizer = holdSummarizer();
		const t = terminal();
		const prompt = vi.spyOn(session, "prompt");
		const steer = vi.spyOn(session, "steer");

		const command = t.controller.handleCompactCommand();
		await summarizer.entered;
		t.ctrlEnter("/release-local");
		t.enter("after-local-211");
		summarizer.release();
		await command;
		await waitUntil(journalHas("after-local-211"), "the message");
		await session.waitForIdle();

		expect(events).toEqual(["extension command", "request"]);
		expect(prompt.mock.calls.map(call => call[0])).toEqual(["/release-local", "after-local-211"]);
		expect(steer).not.toHaveBeenCalled();
		expectOnceInOrder(request(0), ["after-local-211"]);
	});

	it("admits what a queued extension command's handler sends while the release runs: no hang, its message first", async () => {
		await session.dispose();
		setUp([
			{
				name: "release-send",
				// A plain send, as `pi.sendUserMessage` makes it: no release token of its own.
				handler: async () => {
					await session.sendUserMessage("ext-send-241");
				},
			},
		]);
		const summarizer = holdSummarizer();
		const t = terminal();

		const command = t.controller.handleCompactCommand();
		let commandDone = false;
		void command.then(() => {
			commandDone = true;
		});
		await summarizer.entered;
		t.ctrlEnter("/release-send");
		t.enter("after-send-242");
		summarizer.release();
		await waitUntil(() => commandDone, "the release to end instead of waiting on its own record");
		await waitUntil(journalHas("ext-send-241", "after-send-242"), "the handler's message and the next item");
		await session.waitForIdle();

		expect(request(0)).toContain("ext-send-241");
		expect(request(0)).not.toContain("after-send-242");
		expectOnceInOrder(journal(), ["ext-send-241", "after-send-242"]);
		expectOnceInOrder(request(-1), ["ext-send-241", "after-send-242"]);
		expect(session.currentManualPass).toBeUndefined();
	});

	it("claims only the release's own dropped prompt: another prompt with the same text goes back to the editor once", async () => {
		const requestStarted = Promise.withResolvers<void>();
		const responseHeld = Promise.withResolvers<void>();
		useModel(
			createMockModel({
				handler: async () => {
					requestStarted.resolve();
					await responseHeld.promise;
					return { content: ["answer"] };
				},
			}),
		);
		const summarizer = holdSummarizer();
		const t = terminal();
		const prompt = vi.spyOn(session, "prompt");

		const command = t.controller.handleCompactCommand();
		let releaseKey: object | undefined;
		let editorDuringTurn: string[] = [];
		try {
			await summarizer.entered;
			t.enter("same-text-351");
			summarizer.release();
			await requestStarted.promise;
			releaseKey = prompt.mock.calls[0]?.[1]?.dropKey;
			// A person's second message with the same text, sent during A's turn and then dropped by the session.
			t.dropped({ text: "same-text-351" });
			// The release's own prompt, were the session to drop it: the walk hands that one back itself.
			t.dropped({ text: "same-text-351", dropKey: releaseKey });
			editorDuringTurn = [...t.editor];
		} finally {
			responseHeld.resolve();
		}
		await command;
		await session.waitForIdle();

		expect(releaseKey).toBeDefined();
		expect(editorDuringTurn).toEqual(["same-text-351"]);
		expect(t.editor).toEqual(["same-text-351"]);
		expectOnceInOrder(journal(), ["same-text-351"]);
	});

	it("returns the rest of the batch when the conversation changes between two items of the walk", async () => {
		const summarizer = holdSummarizer();
		const t = terminal();
		// What the terminal sees of the conversation: a session switch that lands while the record is still walking.
		let switched = false;
		const terminalView = new Proxy(sessionManager, {
			get(target, property) {
				if (property === "getSessionId" && switched) return () => "switched-session-361";
				const value: unknown = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		Object.defineProperty(t.ctx, "sessionManager", { configurable: true, value: terminalView });
		const realPrompt = session.prompt.bind(session);
		vi.spyOn(session, "prompt").mockImplementationOnce((text, options) =>
			realPrompt(text, {
				...options,
				// The switch lands as A is admitted, before the walk takes B; nobody cancels the record.
				onPromptAdmitted: () => {
					switched = true;
					options?.onPromptAdmitted?.();
				},
			}),
		);

		const command = t.controller.handleCompactCommand();
		await summarizer.entered;
		t.enter("switch-a-361");
		t.ctrlEnter("switch-b-362");
		summarizer.release();
		expect(await command).toBe("ok");
		await waitUntil(journalHas("switch-a-361"), "A");
		await session.waitForIdle();

		expect(switched).toBe(true);
		expect(t.editor).toEqual(["switch-b-362"]);
		expect(t.queued()).toEqual([]);
		expect(journal()).not.toContain("switch-b-362");
		expect(models.calls.some(call => JSON.stringify(call.context.messages).includes("switch-b-362"))).toBe(false);
	});

	it("stops the walk at a revoke while a queued admission is still in preparation, and reports nothing for it", async () => {
		const requestStarted = Promise.withResolvers<void>();
		const responseHeld = Promise.withResolvers<void>();
		useModel(
			createMockModel({
				handler: async () => {
					requestStarted.resolve();
					await responseHeld.promise;
					return { content: ["answer"] };
				},
			}),
		);
		const summarizer = holdSummarizer();
		const t = terminal();
		const stagingEntered = Promise.withResolvers<void>();
		const stagingHeld = Promise.withResolvers<void>();
		// B's admission is still being prepared (before it reaches a queue) when the release is revoked, and then fails.
		vi.spyOn(session, "followUp").mockImplementationOnce(async () => {
			stagingEntered.resolve();
			await stagingHeld.promise;
			throw new Error("stale admission");
		});
		const settled: ManualPass[] = [];
		session.onManualPassSettled(pass => settled.push(pass));

		const command = t.controller.handleCompactCommand();
		let commandDone = false;
		void command.then(() => {
			commandDone = true;
		});
		try {
			await summarizer.entered;
			t.enter("revoke-a-201");
			t.ctrlEnter("revoke-b-202");
			summarizer.release();
			await requestStarted.promise;
			await stagingEntered.promise;
			// The terminal's Esc while the release walks: the session holds the record, so Esc cancels maintenance.
			session.abortCompaction();
			await waitUntil(() => commandDone, "the command to end while B's admission is still held");
		} finally {
			stagingHeld.resolve();
			responseHeld.resolve();
		}
		await session.waitForIdle();

		expect(t.editor.filter(text => text === "revoke-b-202")).toHaveLength(1);
		expect(t.showError).not.toHaveBeenCalledWith(expect.stringContaining("Failed to send queued message"));
		expect(journal()).not.toContain("revoke-b-202");
		expect(settled.map(pass => pass.outcome)).toEqual(["cancelled"]);
		expect(session.currentManualPass).toBeUndefined();
	});

	it("refuses snapcompact with focus before it takes a record, from the terminal and from an extension's ctx.compact", async () => {
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "manual compaction summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const t = terminal();
		const read = holdHistoryRead();
		const begin = vi.spyOn(session, "beginManualPass");
		const compact = vi.spyOn(session, "compact");
		// An idle pass is reading the older entries.
		const idle = session.runIdleCompaction();
		let idleDone = false;
		void idle.then(() => {
			idleDone = true;
		});
		let outcomes: string[] = [];
		try {
			await read.entered;
			outcomes = [
				await t.controller.handleCompactCommand("keep the tests", "snapcompact"),
				await t.controller.executeCompaction(
					{ mode: "snapcompact", internalGuidance: "keep the tests" },
					false,
					undefined,
					undefined,
					undefined,
					undefined,
					{ initiator: "extension" },
				),
			];
			for (let i = 0; i < 20; i++) await Promise.resolve();
		} finally {
			const idleStoppedBeforeRelease = idleDone;
			read.release();
			await idle;
			expect(idleStoppedBeforeRelease).toBe(false);
		}

		expect(outcomes).toEqual(["failed", "failed"]);
		expect(t.showError.mock.calls).toEqual([
			["Compaction failed: /compact snapcompact does not take focus instructions."],
			["Compaction failed: /compact snapcompact does not take focus instructions."],
		]);
		expect(begin).not.toHaveBeenCalled();
		expect(compact).not.toHaveBeenCalled();
	});

	it("admits input typed during another surface's pass in order: B waits while A is still being prepared", async () => {
		const summarizer = holdSummarizer();
		const t = terminal();
		const realPrompt = session.prompt.bind(session);
		const admissionEntered = Promise.withResolvers<void>();
		const admissionHeld = Promise.withResolvers<void>();
		vi.spyOn(session, "prompt").mockImplementationOnce(async (text, options) => {
			admissionEntered.resolve();
			await admissionHeld.promise;
			return realPrompt(text, options);
		});
		const steer = vi.spyOn(session, "steer");

		// An SDK compaction: its record releases the session's queues itself.
		const sdk = session.compact();
		await summarizer.entered;
		const holder = session.currentManualPass;
		t.enter("owned-a-221");
		t.enter("owned-b-222");
		let during: { steers: number; queued: string[] } | undefined;
		try {
			summarizer.release();
			await sdk;
			await admissionEntered.promise;
			for (let i = 0; i < 20; i++) await Promise.resolve();
			during = { steers: steer.mock.calls.length, queued: t.queued() };
		} finally {
			admissionHeld.resolve();
		}
		await waitUntil(journalHas("owned-a-221", "owned-b-222"), "both messages");
		await session.waitForIdle();

		expect(holder?.releaseOwner).toBe("record");
		expect(during).toEqual({ steers: 0, queued: ["owned-b-222"] });
		expectOnceInOrder(journal(), ["owned-a-221", "owned-b-222"]);
		expectOnceInOrder(request(-1), ["owned-a-221", "owned-b-222"]);
	});

	it("admits input queued after the walk's last look at its empty queue and before the record settled", async () => {
		const summarizer = holdSummarizer();
		const t = terminal();
		// The terminal queue, watched: the walk's read that finds it empty is when a pending input hook resolves.
		let queue: CompactionQueuedMessage[] = [];
		let lateInput: string | undefined;
		let enteredWhileHeld: boolean | undefined;
		Object.defineProperty(t.ctx, "compactionQueuedMessages", {
			configurable: true,
			get: () => {
				if (queue.length === 0 && lateInput !== undefined) {
					const text = lateInput;
					lateInput = undefined;
					queueMicrotask(() => {
						enteredWhileHeld = session.isCompacting;
						t.enter(text);
					});
				}
				return queue;
			},
			set: (value: CompactionQueuedMessage[]) => {
				queue = value;
			},
		});

		const command = t.controller.handleCompactCommand();
		await summarizer.entered;
		t.enter("gap-first-231");
		lateInput = "gap-late-232";
		summarizer.release();
		expect(await command).toBe("ok");
		await waitUntil(journalHas("gap-first-231", "gap-late-232"), "the first and the late message");
		await session.waitForIdle();

		expect(enteredWhileHeld).toBe(true);
		expect(queue).toEqual([]);
		expectOnceInOrder(journal(), ["gap-first-231", "gap-late-232"]);
	});

	it("leaves the live turn running when Esc cancels the record plan approval took while it left plan mode", async () => {
		const requestStarted = Promise.withResolvers<void>();
		const responseHeld = Promise.withResolvers<void>();
		let providerSignal: AbortSignal | undefined;
		useModel(
			createMockModel({
				handler: async (_context, options) => {
					providerSignal = options?.signal;
					requestStarted.resolve();
					await responseHeld.promise;
					return { content: ["answer"] };
				},
			}),
		);
		const summarizer = holdSummarizer();
		const t = terminal();

		const turn = session.prompt("live-turn-181");
		await requestStarted.promise;
		// Plan approval takes the record before it leaves plan mode.
		const pass = t.controller.acquireTerminalPass("compact", {
			busyNotice: busy => `${busy}; approve the plan again when it ends.`,
		});
		if (typeof pass === "string") throw new Error(`Expected a record, got ${pass}`);
		const compactingAfterAcquire = session.isCompacting;
		// The terminal's Esc while plan mode is being left: the session compacts, so Esc cancels maintenance.
		session.abortCompaction();
		const outcome = await t.controller.handleCompactCommand(undefined, undefined, undefined, {
			internalGuidance: "distill the plan",
			pass,
		});
		const after = {
			outcome,
			compactingAfterAcquire,
			streaming: session.isStreaming,
			providerAborted: providerSignal?.aborted,
			held: session.currentManualPass,
		};
		responseHeld.resolve();
		await turn;

		expect(after).toEqual({
			outcome: "cancelled",
			compactingAfterAcquire: true,
			streaming: true,
			providerAborted: false,
			held: undefined,
		});
		expect(t.showError).toHaveBeenCalledWith("Compaction cancelled");
		expect(summarizer.spy).not.toHaveBeenCalled();
		expect(journal()).toContain("live-turn-181");
	});
});

describe("the real interactive mode: returned input and the queue across a conversation change", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-release-returned-input-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			// The handoff keeps only the newest turn, so a seeded conversation has something to hand off.
			settings: Settings.isolated({ "compaction.keepRecentTokens": 1 }),
			modelRegistry,
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		mode = undefined as unknown as InteractiveMode;
		await session.dispose();
		authStorage.close();
		tempDir.removeSync();
		resetSettingsForTest();
		setKeybindings(KeybindingsManager.inMemory());
	});

	// R8.4, second miss: the session hands back what a release staged and its runs left queued.
	it("puts input a release's runs left queued back with its text and image, ahead of a newer draft", () => {
		const listen = vi.spyOn(session, "onManualPassReturnedInput");
		mode = new InteractiveMode(session, "test");
		const returnInput = listen.mock.calls[0]?.[0];
		const image: ImageContent = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
		const returned: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "returned-text-311" }, image],
			timestamp: Date.now(),
		};
		mode.editor.setText("newer-draft-312");

		expect(returnInput).toBeDefined();
		returnInput?.(fakeManualPasses().beginManualPass("compact", "terminal", { releaseOwner: "terminal" }), [
			returned,
		]);

		const text = mode.editor.getText();
		expect(text.indexOf("returned-text-311")).toBeGreaterThanOrEqual(0);
		expect(text.indexOf("returned-text-311")).toBeLessThan(text.indexOf("newer-draft-312"));
		expect(mode.editor.pendingImages).toEqual([image]);
	});

	/** Two seed messages, so a handoff has something to hand off. */
	function seedConversation(): void {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model");
		session.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		});
		session.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "seed response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 16,
				output: 8,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 24,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		});
	}

	// R4.2: `/new` restores the input queued for the old conversation to the editor; nothing keeps it queued.
	it("/new hands the compaction queue back to the editor, in order", async () => {
		mode = new InteractiveMode(session, "test");
		mode.compactionQueuedMessages.push(
			{ text: "new-queued-331", mode: "steer" },
			{ text: "new-queued-332", mode: "followUp" },
		);

		await mode.handleClearCommand();

		const text = mode.editor.getText();
		expect(mode.compactionQueuedMessages).toEqual([]);
		expect(text.indexOf("new-queued-331")).toBeGreaterThanOrEqual(0);
		expect(text.indexOf("new-queued-331")).toBeLessThan(text.indexOf("new-queued-332"));
	});

	// R4.2: only a handoff's own replay keeps the input queued during the handoff, for the record's release.
	it("keeps the input queued during a handoff through its transcript replay, then releases it", async () => {
		seedConversation();
		mode = new InteractiveMode(session, "test");
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async () => {
			// Typed while the handoff holds the session.
			mode.compactionQueuedMessages.push({ text: "replay-kept-341", mode: "followUp" });
			return "## Goal\nContinue from handoff";
		});
		let atReplay: { queued: string[]; editor: string } | undefined;
		vi.spyOn(mode, "renderInitialMessages").mockImplementation(async () => {
			atReplay = {
				queued: mode.compactionQueuedMessages.map(message => message.text),
				editor: mode.editor.getText(),
			};
		});
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);

		await mode.handleHandoffCommand();

		expect(atReplay).toEqual({ queued: ["replay-kept-341"], editor: "" });
		expect(prompt.mock.calls.map(call => call[0])).toEqual(["replay-kept-341"]);
		expect(mode.compactionQueuedMessages).toEqual([]);
		expect(mode.editor.getText()).not.toContain("replay-kept-341");
	});
});
