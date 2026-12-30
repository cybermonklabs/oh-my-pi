import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MaintenanceBusyError, type ManualPass } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { FailuresAfterCommit } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";

const keybindings = { getKeys: () => ["escape"] };

/** A terminal-owned record a mocked session hands out: `release` runs the terminal's walk once. */
function fakePass(kind: "compact" | "handoff" = "handoff") {
	const pass = {
		id: 1,
		kind,
		initiator: "terminal",
		releaseOwner: "terminal",
		signal: new AbortController().signal,
		phase: "reserved",
		settled: Promise.resolve("committed"),
		outcome: undefined,
		abandonIfUnclaimed: vi.fn(),
		release: vi.fn(async (walk: (context: unknown) => Promise<void>) => {
			await walk({ signal: new AbortController().signal, stage: vi.fn(), transferTo: vi.fn() });
		}),
	};
	return pass as typeof pass & ManualPass;
}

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

describe("/handoff command", () => {
	beforeAll(async () => {
		const theme = await getThemeByName("dark");
		if (!theme) throw new Error("Expected dark theme");
		setThemeInstance(theme);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("shows a cancellable loader while handoff generation is running", async () => {
		const handoffStarted = Promise.withResolvers<void>();
		const handoffDone = Promise.withResolvers<{ document: string }>();
		let isGeneratingHandoff = false;
		const statusContainer = createContainer();
		const chatContainer = createContainer();
		const abortHandoff = vi.fn();
		// InputController installs the real Esc handler; CommandController should
		// leave it in place while showing the handoff loader.
		const originalOnEscape = vi.fn(() => {
			if (isGeneratingHandoff) abortHandoff();
		});
		const requestRender = vi.fn();
		const pass = fakePass();
		const ctx = {
			sessionManager: {
				isHistoryLoaded: () => true,
				getEntries: () => [{ type: "message" }, { type: "message" }],
			},
			session: {
				beginManualPass: vi.fn(() => pass),
				handoff: vi.fn(async () => {
					isGeneratingHandoff = true;
					handoffStarted.resolve();
					try {
						return await handoffDone.promise;
					} finally {
						isGeneratingHandoff = false;
					}
				}),
				abortHandoff,
			},
			loadingAnimation: undefined,
			statusContainer,
			keybindings,
			chatContainer,
			ui: { requestRender, requestComponentRender: vi.fn() },
			editor: { onEscape: originalOnEscape },
			rebuildChatFromMessages: vi.fn(),
			statusLine: { invalidate: vi.fn() },
			updateEditorTopBorder: vi.fn(),
			updateEditorBorderColor: vi.fn(),
			reloadTodos: vi.fn(async () => undefined),
			releaseCompactionQueue: vi.fn(async () => undefined),
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError: vi.fn(),
		} as unknown as InteractiveModeContext;
		const controller = new CommandController(ctx);

		const commandPromise = controller.handleHandoffCommand("focus on tests");
		await handoffStarted.promise;

		expect(statusContainer.children).toHaveLength(1);
		expect(ctx.editor.onEscape).toBe(originalOnEscape);
		ctx.editor.onEscape?.();
		expect(abortHandoff).toHaveBeenCalledTimes(1);

		handoffDone.resolve({ document: "## Goal\nContinue" });
		await commandPromise;

		expect(statusContainer.children).toHaveLength(0);
		expect(ctx.editor.onEscape).toBe(originalOnEscape);
		expect(ctx.session.beginManualPass).toHaveBeenCalledWith("handoff", "terminal", {
			signal: undefined,
			releaseOwner: "terminal",
		});
		expect(ctx.session.handoff).toHaveBeenCalledWith("focus on tests", {
			origin: "outside",
			pass,
			failuresAfterCommit: expect.any(FailuresAfterCommit),
		});
		expect(pass.release).toHaveBeenCalledTimes(1);
		expect(ctx.releaseCompactionQueue).toHaveBeenCalledTimes(1);
	});

	it("clears a working loader mounted while the completed handoff rebuilds the transcript", async () => {
		const statusContainer = createContainer();
		const lateWorkingLoader = { stop: vi.fn() };
		let loadingAnimation: { stop: () => void } | undefined;
		const ctx = {
			sessionManager: {
				isHistoryLoaded: () => true,
				getEntries: () => [{ type: "message" }, { type: "message" }],
			},
			session: {
				isStreaming: false,
				beginManualPass: vi.fn(() => fakePass()),
				handoff: vi.fn(async () => ({ document: "## Goal\nContinue" })),
			},
			get loadingAnimation() {
				return loadingAnimation;
			},
			set loadingAnimation(value: { stop: () => void } | undefined) {
				loadingAnimation = value;
			},
			statusContainer,
			keybindings,
			ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
			clearTransientSessionUi: vi.fn(() => {
				loadingAnimation?.stop();
				loadingAnimation = undefined;
				statusContainer.disposeChildren();
			}),
			renderInitialMessages: vi.fn(async () => {
				// Simulate a delayed agent_start event landing while transcript replay yields.
				loadingAnimation = lateWorkingLoader;
				statusContainer.addChild(lateWorkingLoader);
			}),
			statusLine: { invalidate: vi.fn() },
			updateEditorBorderColor: vi.fn(),
			reloadTodos: vi.fn(async () => undefined),
			releaseCompactionQueue: vi.fn(async () => undefined),
			present: vi.fn(),
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError: vi.fn(),
		} as unknown as InteractiveModeContext;
		const controller = new CommandController(ctx);

		await controller.handleHandoffCommand();

		expect(lateWorkingLoader.stop).toHaveBeenCalledTimes(1);
		expect(loadingAnimation).toBeUndefined();
		expect(statusContainer.children).toHaveLength(0);
	});

	it("recreates a fresh working loader when a new turn is streaming after handoff", async () => {
		const statusContainer = createContainer();
		const staleWorkingLoader = { stop: vi.fn() };
		const freshWorkingLoader = { stop: vi.fn() };
		let loadingAnimation: { stop: () => void } | undefined;
		let isStreaming = false;
		let loaderAtEnsureCall: { stop: () => void } | undefined | "unset" = "unset";
		const ctx = {
			sessionManager: {
				isHistoryLoaded: () => true,
				getEntries: () => [{ type: "message" }, { type: "message" }],
			},
			session: {
				get isStreaming() {
					return isStreaming;
				},
				beginManualPass: vi.fn(() => fakePass()),
				handoff: vi.fn(async () => ({ document: "## Goal\nContinue" })),
			},
			get loadingAnimation() {
				return loadingAnimation;
			},
			set loadingAnimation(value: { stop: () => void } | undefined) {
				loadingAnimation = value;
			},
			statusContainer,
			keybindings,
			ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
			clearTransientSessionUi: vi.fn(() => {
				loadingAnimation?.stop();
				loadingAnimation = undefined;
				statusContainer.disposeChildren();
			}),
			renderInitialMessages: vi.fn(async () => {
				// A new turn begins and a delayed agent_start mounts its loader while
				// handoff cleanup is still running.
				isStreaming = true;
				loadingAnimation = staleWorkingLoader;
				statusContainer.addChild(staleWorkingLoader);
			}),
			ensureLoadingAnimation: vi.fn(() => {
				loaderAtEnsureCall = loadingAnimation;
				loadingAnimation = freshWorkingLoader;
				statusContainer.addChild(freshWorkingLoader);
			}),
			statusLine: { invalidate: vi.fn() },
			updateEditorBorderColor: vi.fn(),
			reloadTodos: vi.fn(async () => undefined),
			releaseCompactionQueue: vi.fn(async () => undefined),
			present: vi.fn(),
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError: vi.fn(),
		} as unknown as InteractiveModeContext;
		const controller = new CommandController(ctx);

		await controller.handleHandoffCommand();

		// The frozen loader (its timer stopped by disposeChildren) must be dropped
		// before ensureLoadingAnimation runs, so it builds a fresh running loader
		// instead of reattaching the stale one.
		expect(staleWorkingLoader.stop).toHaveBeenCalledTimes(1);
		expect(loaderAtEnsureCall).toBeUndefined();
		expect(ctx.ensureLoadingAnimation).toHaveBeenCalledTimes(1);
		expect(loadingAnimation).toBe(freshWorkingLoader);
	});

	it("preserves a retry loader that replaces the handoff overlay during replay", async () => {
		const statusContainer = createContainer();
		const retryLoader = { stop: vi.fn() };
		let isStreaming = false;
		let activeRetryLoader: { stop: () => void } | undefined;
		const ensureLoadingAnimation = vi.fn();
		const ctx = {
			sessionManager: {
				isHistoryLoaded: () => true,
				getEntries: () => [{ type: "message" }, { type: "message" }],
			},
			session: {
				get isStreaming() {
					return isStreaming;
				},
				beginManualPass: vi.fn(() => fakePass()),
				handoff: vi.fn(async () => ({ document: "## Goal\nContinue" })),
			},
			loadingAnimation: undefined,
			autoCompactionLoader: undefined,
			get retryLoader() {
				return activeRetryLoader;
			},
			set retryLoader(value: { stop: () => void } | undefined) {
				activeRetryLoader = value;
			},
			statusContainer,
			keybindings,
			ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
			clearTransientSessionUi: vi.fn(() => {
				statusContainer.disposeChildren();
			}),
			renderInitialMessages: vi.fn(async () => {
				isStreaming = true;
				activeRetryLoader = retryLoader;
				statusContainer.addChild(retryLoader);
			}),
			ensureLoadingAnimation,
			statusLine: { invalidate: vi.fn() },
			updateEditorBorderColor: vi.fn(),
			reloadTodos: vi.fn(async () => undefined),
			releaseCompactionQueue: vi.fn(async () => undefined),
			present: vi.fn(),
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError: vi.fn(),
		} as unknown as InteractiveModeContext;
		const controller = new CommandController(ctx);

		await controller.handleHandoffCommand();

		expect(statusContainer.children).toEqual([retryLoader]);
		expect(activeRetryLoader).toBe(retryLoader);
		expect(ensureLoadingAnimation).not.toHaveBeenCalled();
	});

	it("surfaces a provider failure named AbortError as a real error, not a cancellation", async () => {
		// Regression: the catch used to map any name==="AbortError" error to
		// "Handoff cancelled". session.handoff() now normalizes genuine cancellations
		// to the exact "Handoff cancelled" message and re-throws real provider failures
		// verbatim, so the controller must report those as a failure.
		const providerError = new Error("Deepseek stream stalled");
		providerError.name = "AbortError";
		const showError = vi.fn();
		const statusContainer = createContainer();
		const ctx = {
			sessionManager: {
				isHistoryLoaded: () => true,
				getEntries: () => [{ type: "message" }, { type: "message" }],
			},
			session: {
				beginManualPass: vi.fn(() => fakePass()),
				handoff: vi.fn(async () => {
					throw providerError;
				}),
				abortHandoff: vi.fn(),
			},
			loadingAnimation: undefined,
			statusContainer,
			keybindings,
			chatContainer: createContainer(),
			ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
			editor: { onEscape: vi.fn() },
			showError,
			releaseCompactionQueue: vi.fn(async () => undefined),
			showStatus: vi.fn(),
			showWarning: vi.fn(),
		} as unknown as InteractiveModeContext;
		const controller = new CommandController(ctx);

		await controller.handleHandoffCommand();

		expect(showError).toHaveBeenCalledTimes(1);
		expect(showError).toHaveBeenCalledWith("Handoff failed: Deepseek stream stalled");
	});

	it("refuses to hand off while a response is streaming", async () => {
		// Bug: /handoff dispatches before the streaming-queue branch, so without a
		// guard it resets the agent mid-turn and the live stream keeps emitting into
		// the torn-down session. Streaming must short-circuit with a warning.
		const handoff = vi.fn();
		const showWarning = vi.fn();
		const statusContainer = createContainer();
		const ctx = {
			sessionManager: {
				isHistoryLoaded: () => true,
				getEntries: () => [{ type: "message" }, { type: "message" }],
			},
			session: { isStreaming: true, handoff },
			loadingAnimation: undefined,
			statusContainer,
			keybindings,
			ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
			showWarning,
			showError: vi.fn(),
			showStatus: vi.fn(),
		} as unknown as InteractiveModeContext;
		const controller = new CommandController(ctx);

		await controller.handleHandoffCommand();

		expect(handoff).not.toHaveBeenCalled();
		expect(showWarning).toHaveBeenCalledTimes(1);
		expect(statusContainer.children).toHaveLength(0);
	});

	it("preserves idle auto-compaction UI instead of starting handoff", async () => {
		const statusContainer = createContainer();
		const autoCompactionLoader = { stop: vi.fn() };
		statusContainer.addChild(autoCompactionLoader);
		const handoff = vi.fn(async () => {
			throw new Error("Compaction already in progress");
		});
		// The automatic pass installed its controller: the session refuses the record before any side effect.
		const beginManualPass = vi.fn(() => {
			throw new MaintenanceBusyError("Compaction already in progress");
		});
		const showWarning = vi.fn();
		const ctx = {
			sessionManager: {
				isHistoryLoaded: () => true,
				getEntries: () => [{ type: "message" }, { type: "message" }],
			},
			session: { isStreaming: false, isCompacting: true, handoff, beginManualPass },
			loadingAnimation: undefined,
			autoCompactionLoader,
			retryLoader: undefined,
			statusContainer,
			keybindings,
			ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
			showWarning,
			showError: vi.fn(),
			showStatus: vi.fn(),
		} as unknown as InteractiveModeContext;
		const controller = new CommandController(ctx);

		await controller.handleHandoffCommand();

		expect(handoff).not.toHaveBeenCalled();
		expect(beginManualPass).toHaveBeenCalledTimes(1);
		expect(statusContainer.children).toEqual([autoCompactionLoader]);
		expect(autoCompactionLoader.stop).not.toHaveBeenCalled();
		expect(showWarning).toHaveBeenCalledWith("Compaction already in progress; try /handoff again when it ends.");
	});
});

describe("/handoff and /compact on a session read from its newest compaction", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let sessionManager: SessionManager;
	let session: AgentSession;
	let models: ReturnType<typeof createMockModel>;

	beforeAll(async () => {
		const theme = await getThemeByName("dark");
		if (!theme) throw new Error("Expected dark theme");
		setThemeInstance(theme);
	});

	beforeEach(async () => {
		dir = TempDir.createSync("@pi-handoff-command-");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model");
		sessionManager = SessionManager.create(dir.path(), dir.path());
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
			modelRegistry: new ModelRegistry(authStorage),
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
		const mock = createMockModel({ responses: [{ content: ["next answer"] }] });
		session.agent.streamFn = mock.stream;
		session.agent.getApiKey = () => "test-key";
		models = mock;
	});

	afterEach(async () => {
		await session.dispose();
		authStorage.close();
		try {
			await dir.remove();
		} catch {}
		vi.restoreAllMocks();
	});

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

	/** The terminal's context, around the real session. */
	function terminal() {
		const showError = vi.fn();
		const showWarning = vi.fn();
		const statusContainer = createContainer();
		const releaseCompactionQueue = vi.fn(async () => undefined);
		const ctx = {
			session,
			sessionManager,
			loadingAnimation: undefined,
			autoCompactionLoader: undefined,
			retryLoader: undefined,
			statusContainer,
			chatContainer: createContainer(),
			keybindings,
			ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
			editor: { onEscape: vi.fn() },
			clearTransientSessionUi: vi.fn(),
			renderInitialMessages: vi.fn(async () => undefined),
			rebuildChatFromMessages: vi.fn(),
			statusLine: { invalidate: vi.fn() },
			updateEditorBorderColor: vi.fn(),
			reloadTodos: vi.fn(async () => undefined),
			present: vi.fn(),
			ensureLoadingAnimation: vi.fn(),
			releaseCompactionQueue,
			maintenanceInterruptKey: () => "escape",
			interruptFromPointer: vi.fn(),
			showStatus: vi.fn(),
			showWarning,
			showError,
		} as unknown as InteractiveModeContext;
		return {
			controller: new CommandController(ctx),
			showError,
			showWarning,
			statusContainer,
			releaseCompactionQueue,
		};
	}

	/** What the terminal's Esc does while the session compacts or hands off. */
	function pressEscape(): void {
		if (session.isCompacting) session.abortCompaction();
	}

	/** Sends a prompt and reports whether it still waits for maintenance after it entered admission. */
	async function promptWaits(text: string): Promise<{ prompt: Promise<boolean>; parked: boolean }> {
		const entered = Promise.withResolvers<void>();
		let settled = false;
		const waitForCleanup = SessionMaintenance.prototype.waitForMaintenanceCleanup;
		vi.spyOn(SessionMaintenance.prototype, "waitForMaintenanceCleanup").mockImplementation(
			function (this: SessionMaintenance) {
				const waiting = waitForCleanup.call(this);
				entered.resolve();
				void waiting.then(() => {
					settled = true;
				});
				return waiting;
			},
		);
		const prompt = session.prompt(text);
		await entered.promise;
		await Promise.resolve();
		await Promise.resolve();
		return { prompt, parked: !settled };
	}

	const compactions = () => sessionManager.getEntries().filter(entry => entry.type === "compaction");

	it("/handoff holds a prompt sent while the older entries are read, and the prompt reads the handoff", async () => {
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue from handoff");
		const read = holdHistoryRead();
		const { controller, showError } = terminal();

		const command = controller.handleHandoffCommand();
		const compacting = session.isCompacting;
		let waiting = { prompt: Promise.resolve(false), parked: false };
		try {
			await read.entered;
			waiting = await promptWaits("next task");
		} finally {
			read.release();
		}
		await command;
		await waiting.prompt;

		expect({ compacting, parked: waiting.parked }).toEqual({ compacting: true, parked: true });
		expect(showError).not.toHaveBeenCalled();
		expect(models.calls).toHaveLength(1);
		expect(JSON.stringify(models.calls[0]?.context)).toContain("Continue from handoff");
	});

	it("/handoff stops on Esc while the older entries are read", async () => {
		const generate = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue("## Goal\nContinue from handoff");
		const read = holdHistoryRead();
		const { controller, showError } = terminal();

		const command = controller.handleHandoffCommand();
		try {
			await read.entered;
			pressEscape();
		} finally {
			read.release();
		}
		await command;

		expect(showError).toHaveBeenCalledWith("Handoff cancelled");
		expect(generate).not.toHaveBeenCalled();
		expect(compactions()).toHaveLength(0);
	});

	it("/compact holds a prompt sent while the older entries are read, and the prompt reads the summary", async () => {
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "manual compaction summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const read = holdHistoryRead();
		const { controller, showError } = terminal();

		const command = controller.handleCompactCommand();
		const compacting = session.isCompacting;
		let waiting = { prompt: Promise.resolve(false), parked: false };
		try {
			await read.entered;
			waiting = await promptWaits("next task");
		} finally {
			read.release();
		}
		expect(await command).toBe("ok");
		await waiting.prompt;

		expect({ compacting, parked: waiting.parked }).toEqual({ compacting: true, parked: true });
		expect(showError).not.toHaveBeenCalled();
		expect(models.calls).toHaveLength(1);
		expect(JSON.stringify(models.calls[0]?.context)).toContain("manual compaction summary");
	});

	it("/compact stops on Esc while the older entries are read", async () => {
		const summarizer = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "manual compaction summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const read = holdHistoryRead();
		const { controller, showError } = terminal();

		const command = controller.handleCompactCommand();
		try {
			await read.entered;
			pressEscape();
		} finally {
			read.release();
		}

		expect(await command).toBe("cancelled");
		expect(showError).toHaveBeenCalledWith("Compaction cancelled");
		expect(summarizer).not.toHaveBeenCalled();
		expect(compactions()).toHaveLength(0);
	});

	it("refuses a second /compact while the first one runs, before it touches the first one's loader or queue", async () => {
		const summarizer = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "manual compaction summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const read = holdHistoryRead();
		const { controller, showWarning, statusContainer, releaseCompactionQueue } = terminal();

		const first = controller.handleCompactCommand();
		let second: compactionModule.CompactionOutcome | undefined;
		let rowDuringSecond: unknown[] = [];
		let releasesDuringSecond = -1;
		try {
			await read.entered;
			const firstLoader = statusContainer.children[0];
			second = await controller.handleCompactCommand();
			rowDuringSecond = statusContainer.children.filter(child => child === firstLoader);
			releasesDuringSecond = releaseCompactionQueue.mock.calls.length;
		} finally {
			read.release();
		}
		expect(await first).toBe("ok");

		expect({ second, rowDuringSecond: rowDuringSecond.length, releasesDuringSecond }).toEqual({
			second: "failed",
			rowDuringSecond: 1,
			releasesDuringSecond: 0,
		});
		expect(showWarning).toHaveBeenCalledWith("Compaction already in progress; try /compact again when it ends.");
		expect(releaseCompactionQueue).toHaveBeenCalledTimes(1);
		expect(summarizer).toHaveBeenCalledTimes(1);
		expect(compactions()).toHaveLength(1);
	});

	/**
	 * The terminal around the real session with its real queue: `/compact` and `/handoff` through the controller, and
	 * the input queued while a pass runs sent by the real release walk, `UiHelpers.releaseCompactionQueue` (a queued
	 * `/compact` hands the rest of the batch to a successor record).
	 */
	function terminalWithQueue() {
		const showWarning = vi.fn();
		const showError = vi.fn();
		const statusContainer = createContainer();
		const ctx = {
			session,
			sessionManager,
			loadingAnimation: undefined,
			autoCompactionLoader: undefined,
			retryLoader: undefined,
			statusContainer,
			chatContainer: createContainer(),
			keybindings,
			ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
			editor: { onEscape: vi.fn(), setText: vi.fn() },
			clearTransientSessionUi: vi.fn(),
			renderInitialMessages: vi.fn(async () => undefined),
			rebuildChatFromMessages: vi.fn(),
			statusLine: { invalidate: vi.fn() },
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
			skillCommands: new Map(),
			fileSlashCommands: new Set<string>(),
			locallySubmittedUserSignatures: new Set<string>(),
			recordLocalSubmission: () => () => {},
			withLocalSubmission: async (_text: string, send: () => Promise<unknown>) => send(),
			updatePendingMessagesDisplay: vi.fn(),
			restoreCompactionQueueToEditor: vi.fn(),
			returnQueuedInputToEditor: vi.fn(),
			loopPrompt: undefined,
			loopModeEnabled: false,
			armLoopAutoSubmit: vi.fn(),
			pauseLoop: vi.fn(),
		} as unknown as InteractiveModeContext;
		const helpers = new UiHelpers(ctx);
		const controller = new CommandController(ctx);
		ctx.isKnownSlashCommand = text => helpers.isKnownSlashCommand(text);
		ctx.flushCompactionQueue = options => helpers.flushCompactionQueue(options);
		ctx.releaseCompactionQueue = (pass, context, options) => helpers.releaseCompactionQueue(pass, context, options);
		ctx.handleCompactCommand = (instructions, mode, beforeFlush, options) =>
			controller.handleCompactCommand(instructions, mode, beforeFlush, options);
		return { ctx, controller, showWarning, statusContainer };
	}

	/** The text of each user message on the branch, in order. */
	const userTexts = () =>
		sessionManager
			.getBranch()
			.flatMap(entry =>
				entry.type === "message" && entry.message.role === "user" && Array.isArray(entry.message.content)
					? entry.message.content.flatMap(part => (part.type === "text" ? [part.text] : []))
					: [],
			);

	it("refuses a /compact while the previous pass's pre-release hook runs, and sends the input typed meanwhile after that hook", async () => {
		// Both typed messages reach the model, each in a turn of its own.
		const answered = Promise.withResolvers<void>();
		let turns = 0;
		models = createMockModel({
			handler: () => {
				if (++turns === 2) answered.resolve();
				return { content: ["answer"] };
			},
		});
		session.agent.streamFn = models.stream;
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "manual compaction summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const { ctx, controller, showWarning } = terminalWithQueue();
		const hookEntered = Promise.withResolvers<void>();
		const hookHeld = Promise.withResolvers<void>();

		const first = controller.handleCompactCommand(undefined, undefined, async () => {
			hookEntered.resolve();
			await hookHeld.promise;
		});
		let second: compactionModule.CompactionOutcome | undefined;
		let callsDuringHook = -1;
		try {
			await hookEntered.promise;
			ctx.compactionQueuedMessages.push(
				{ text: "typed first", mode: "followUp" },
				{ text: "typed second", mode: "followUp" },
			);
			// The first pass holds its record through its hook: a second /compact is refused and sends nothing.
			second = await controller.handleCompactCommand();
			callsDuringHook = models.calls.length;
		} finally {
			hookHeld.resolve();
		}
		expect(await first).toBe("ok");
		await answered.promise;
		await session.waitForIdle();

		expect({ second, callsDuringHook }).toEqual({ second: "failed", callsDuringHook: 0 });
		expect(showWarning).toHaveBeenCalledWith("Compaction already in progress; try /compact again when it ends.");
		expect(ctx.compactionQueuedMessages).toEqual([]);
		expect(userTexts().slice(-2)).toEqual(["typed first", "typed second"]);
	});

	it("replays a /compact queued while a pass ran once that pass has ended", async () => {
		const summarizer = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "manual compaction summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const { ctx, controller, showWarning } = terminalWithQueue();
		const compact = vi.spyOn(session, "compact");
		summarizer.mockImplementationOnce(async preparation => {
			ctx.compactionQueuedMessages.push({ text: "/compact", mode: "followUp" });
			return {
				summary: "manual compaction summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			};
		});

		expect(await controller.handleCompactCommand()).toBe("ok");

		expect(compact).toHaveBeenCalledTimes(2);
		expect(showWarning).not.toHaveBeenCalledWith("Compaction already in progress; try /compact again when it ends.");
		expect(ctx.compactionQueuedMessages).toEqual([]);
	});
});
