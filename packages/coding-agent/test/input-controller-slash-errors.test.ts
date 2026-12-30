/**
 * A slash command that throws in the TUI is shown to the user, and the promise the submission returns never rejects:
 * the Editor calls `onSubmit(result)` and drops that promise (packages/tui/src/components/editor.ts), so a rejection
 * reaches the process-wide handler, which ends omp with every agent in it (`postmortem.installProcessHandlers`). A
 * `/clear` or `/new` that the user's Esc or the session store's write bound stops throws so.
 *
 * The rows drive the real submit handler (`InputController.setupEditorSubmitHandler`), the real builtin slash dispatch,
 * the real `CommandController` handlers and the real Esc handler (`setupKeyHandlers`); the session's waits reject with
 * the texts `AgentSession` throws.
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { SpaceHoldGesture } from "@oh-my-pi/pi-tui/space-hold";
import type { InteractiveModeContext, SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";

type Spy = Mock<(...args: unknown[]) => unknown>;
type StartPendingSubmissionSpy = Mock<InteractiveModeContext["startPendingSubmission"]>;
type FakeEditor = {
	onEscape?: () => void;
	onSubmit?: (text: string) => Promise<void>;
	onClear?: () => void;
	onExit?: () => void;
	onSuspend?: () => void;
	onCycleThinkingLevel?: () => void;
	onCycleModelForward?: () => void;
	onCycleModelBackward?: () => void;
	onSelectModelTemporary?: () => void;
	onSelectModel?: () => void;
	onLeftAtStart?: () => void;
	onPasteImage?: () => void;
	onCopyPrompt?: () => void;
	onDequeue?: () => void;
	onChange?: (text: string) => void;
	setText(text: string): void;
	setCollapsedText(text: string): void;
	getText(): string;
	getExpandedText(): string;
	clearDraft(historyText?: string): void;
	addToHistory(text: string): void;
	setActionKeys(action: string, keys: string[]): void;
	setCustomKeyHandler(key: string, handler: () => void): void;
	clearCustomKeyHandlers(): void;
	spaceHold: SpaceHoldGesture;
	pendingImages: ImageContent[];
	pendingImageLinks: (string | undefined)[];
};

function createSubmission(input: {
	text: string;
	images?: ImageContent[];
	imageLinks?: (string | undefined)[];
}): SubmittedUserInput {
	return {
		text: input.text,
		images: input.images,
		imageLinks: input.imageLinks,
		cancelled: false,
		started: false,
	};
}

function createContext(): {
	ctx: InteractiveModeContext;
	editor: FakeEditor;
	spies: {
		abort: Spy;
		abortBash: Spy;
		abortEval: Spy;
		abortHandoff: Spy;
		addMessageToChat: Spy;
		cancelPendingSubmission: Spy;
		cancelStoreWaits: Mock<() => boolean>;
		clearEditor: Spy;
		clearQueue: Spy;
		flushSync: Spy;
		getQueuedMessages: Spy;
		ensureLoadingAnimation: Spy;
		handleBtwCommand: Spy;
		handleBtwEscape: Spy;
		handleOmfgEscape: Spy;
		hasActiveBtw: Spy;
		hasActiveOmfg: Spy;
		onInputCallback: Spy;
		prompt: Spy;
		requestRender: Spy;
		resetDisplay: Spy;
		shutdown: Spy;
		showStatus: Spy;
		startPendingSubmission: StartPendingSubmissionSpy;
		stopAwaitingAsyncWork: Spy;
		updatePendingMessagesDisplay: Spy;
		isAwaitingAsyncWork: Mock<() => boolean>;
	};
	inputListeners: Array<(data: string) => { consume?: boolean; data?: string } | undefined>;
	sessionListeners: Array<(event: { type: string }) => void>;
} {
	let editorText = "";
	const abort = vi.fn();
	const abortBash = vi.fn();
	const abortEval = vi.fn();
	const abortHandoff = vi.fn();
	const addMessageToChat = vi.fn();
	const cancelPendingSubmission = vi.fn(() => false);
	const cancelStoreWaits = vi.fn(() => false);
	const clearQueue = vi.fn(() => ({ steering: [], followUp: [] }));
	const getQueuedMessages = vi.fn(() => ({ steering: [], followUp: [] }));
	const onInputCallback = vi.fn();
	const requestRender = vi.fn();
	const resetDisplay = vi.fn();
	const showStatus = vi.fn();
	const inputListeners: Array<(data: string) => { consume?: boolean; data?: string } | undefined> = [];
	const sessionListeners: Array<(event: { type: string }) => void> = [];
	const handleBtwCommand = vi.fn(async () => true);
	const handleBtwEscape = vi.fn(() => true);
	const hasActiveBtw = vi.fn(() => false);
	const handleOmfgEscape = vi.fn(() => true);
	const hasActiveOmfg = vi.fn(() => false);
	const handleCleanseEscape = vi.fn(() => true);
	const hasActiveCleanse = vi.fn(() => false);
	const updatePendingMessagesDisplay = vi.fn();
	const prompt = vi.fn();
	const isAwaitingAsyncWork = vi.fn(() => false);
	const stopAwaitingAsyncWork = vi.fn(async () => {});
	const startPendingSubmission = vi.fn(
		(input: { text: string; images?: ImageContent[]; imageLinks?: (string | undefined)[] }) => {
			ensureLoadingAnimation();
			return createSubmission(input);
		},
	);
	const editor: FakeEditor = {
		setText(text: string) {
			editorText = text;
		},
		setCollapsedText(text: string) {
			editorText = text;
		},
		getText() {
			return editorText;
		},
		getExpandedText() {
			return editorText;
		},
		clearDraft(historyText?: string) {
			if (historyText !== undefined) this.addToHistory(historyText);
			editorText = "";
			this.pendingImages = [];
			this.pendingImageLinks = [];
		},
		addToHistory: vi.fn(),
		setActionKeys: vi.fn(),
		setCustomKeyHandler: vi.fn(),
		clearCustomKeyHandlers: vi.fn(),
		spaceHold: new SpaceHoldGesture(() => {}),
		pendingImages: [],
		pendingImageLinks: [],
	};

	const ensureLoadingAnimation = vi.fn(() => {
		ctx.loadingAnimation = {} as InteractiveModeContext["loadingAnimation"];
	});

	const ctx = {
		editor: editor as unknown as InteractiveModeContext["editor"],
		ui: {
			requestRender,
			resetDisplay,
			addInputListener: vi.fn(listener => {
				inputListeners.push(listener as (data: string) => { consume?: boolean; data?: string } | undefined);
				return () => {};
			}),
			addStartListener: vi.fn(),
		} as unknown as InteractiveModeContext["ui"],
		loadingAnimation: undefined,
		autoCompactionLoader: undefined,
		retryLoader: undefined,
		autoCompactionEscapeHandler: undefined,
		retryEscapeHandler: undefined,
		session: {
			isStreaming: false,
			isCompacting: false,
			isGeneratingHandoff: false,
			isBashRunning: false,
			isEvalRunning: false,
			queuedMessageCount: 0,
			messages: [],
			extensionRunner: undefined,
			customCommands: [],
			promptTemplates: [],
			abort,
			abortBash,
			abortEval,
			clearQueue,
			cancelStoreWaits,
			getQueuedMessages,
			prompt,
			subscribe: vi.fn((listener: (event: { type: string }) => void) => {
				sessionListeners.push(listener);
				return () => {
					const index = sessionListeners.indexOf(listener);
					if (index >= 0) sessionListeners.splice(index, 1);
				};
			}),
		} as unknown as InteractiveModeContext["session"],
		viewSession: {
			isCompacting: false,
			isGeneratingHandoff: false,
			isRetrying: false,
			abortCompaction: vi.fn(),
			abortHandoff,
			abortRetry: vi.fn(),
		} as unknown as InteractiveModeContext["viewSession"],
		eventController: {
			isAwaitingAsyncWork,
			stopAwaitingAsyncWork,
		} as unknown as InteractiveModeContext["eventController"],
		sessionManager: {
			getSessionName: () => "existing session",
			getSessionId: () => "session",
			getLeafId: () => null,
			flushSync: vi.fn(),
		} as unknown as InteractiveModeContext["sessionManager"],
		keybindings: {
			getKeys: () => [],
			matches: () => false,
		} as unknown as InteractiveModeContext["keybindings"],
		compactionQueuedMessages: [],
		mcpTestEscapeHandlers: new Set(),
		skillCommands: new Map(),
		fileSlashCommands: new Set<string>(),
		isBashMode: false,
		isPythonMode: false,
		optimisticUserMessageSignature: undefined,
		locallySubmittedUserSignatures: new Set<string>(),
		onInputCallback,
		addMessageToChat,
		cancelPendingSubmission,
		ensureLoadingAnimation,
		finishPendingSubmission: vi.fn(),
		flushPendingBashComponents: vi.fn(),
		markPendingSubmissionStarted: vi.fn(() => true),
		startPendingSubmission,
		updatePendingMessagesDisplay,
		updateEditorBorderColor: vi.fn(),
		showDebugSelector: vi.fn(),
		toggleTodoExpansion: vi.fn(),
		showAgentHub: vi.fn(),
		unfocusSession: vi.fn(async () => {}),
		focusParentSession: vi.fn(async () => {}),
		handleSTTToggle: vi.fn(),
		dictationSpaceHold: vi.fn(),
		handleBtwEscape,
		handleBtwCommand,
		hasActiveBtw,
		handleOmfgEscape,
		hasActiveOmfg,
		handleCleanseEscape,
		hasActiveCleanse,
		dismissCommandReport: vi.fn(() => false),
		showTreeSelector: vi.fn(),
		showUserMessageSelector: vi.fn(),
		showSessionSelector: vi.fn(),
		shutdown: vi.fn(async () => {}),
		clearEditor: vi.fn(),
		showStatus,
	} as unknown as InteractiveModeContext;

	return {
		ctx,
		editor,
		spies: {
			abort,
			abortBash,
			abortEval,
			abortHandoff,
			addMessageToChat,
			cancelPendingSubmission,
			cancelStoreWaits,
			clearQueue,
			clearEditor: ctx.clearEditor as Spy,
			getQueuedMessages,
			ensureLoadingAnimation,
			flushSync: ctx.sessionManager.flushSync as Spy,
			handleBtwCommand,
			handleBtwEscape,
			hasActiveBtw,
			handleOmfgEscape,
			hasActiveOmfg,
			onInputCallback,
			prompt,
			requestRender,
			resetDisplay,
			showStatus,
			shutdown: ctx.shutdown as Spy,
			startPendingSubmission,
			stopAwaitingAsyncWork,
			updatePendingMessagesDisplay,
			isAwaitingAsyncWork,
		},
		inputListeners,
		sessionListeners,
	};
}

beforeEach(async () => {
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
});

const CLEAR_CANCELLED =
	"/clear was cancelled while a peer message's write to the transcript had not persisted. The conversation is unchanged.";
const CLEAR_BOUND =
	"/clear stopped: a peer message's write to the transcript did not persist (the store did not finish within 30 s, its own write bound). The conversation is unchanged; run /clear again.";
const NEW_CANCELLED =
	"/new was cancelled while the transcript's writes had not persisted. The conversation is unchanged.";

type Outcome = "cancel" | "bound" | "ok";

/** The session's `/clear` and `/new` wait for its store: Esc ends the wait (`cancel`), or the bound does, or it answers. */
function storeWaitingSession(ctx: InteractiveModeContext) {
	const cancels = new Set<() => void>();
	const calls = { reset: 0, newSession: 0 };
	const state = { outcome: "cancel" as Outcome };
	const wait = <T>(text: string, value: T): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			if (state.outcome === "ok") {
				setTimeout(() => resolve(value), 20);
				return;
			}
			if (state.outcome === "bound") {
				setTimeout(() => reject(new Error(text)), 50);
				return;
			}
			const cancel = () => {
				cancels.delete(cancel);
				reject(new Error(text));
			};
			cancels.add(cancel);
		});
	const session = ctx.session as unknown as Record<string, unknown>;
	session.isCompacting = false;
	session.currentManualPass = undefined;
	session.cancelStoreWaits = vi.fn(() => {
		if (cancels.size === 0) return false;
		for (const cancel of [...cancels]) cancel();
		return true;
	});
	session.resetSessionContext = vi.fn(() => {
		calls.reset++;
		return wait(state.outcome === "bound" ? CLEAR_BOUND : CLEAR_CANCELLED, { droppedCount: 2 });
	});
	session.newSession = vi.fn(() => {
		calls.newSession++;
		return wait(NEW_CANCELLED, true);
	});
	return { calls, state };
}

/** The UI the `/clear` and `/new` handlers touch, with `showError` spied, and those handlers routed as the TUI routes them. */
function wireUi(ctx: InteractiveModeContext) {
	const c = ctx as unknown as Record<string, unknown>;
	const showError = vi.fn();
	c.showError = showError;
	c.showWarning = vi.fn();
	c.clearTransientSessionUi = vi.fn();
	c.resetTranscript = vi.fn();
	c.updateEditorBorderColor = vi.fn();
	c.present = vi.fn();
	c.reloadTodos = vi.fn(async () => {});
	c.resetObserverRegistry = vi.fn();
	c.eventController = {
		...(c.eventController as object),
		resetTranscriptAnchors: vi.fn(),
	};
	c.statusLine = { invalidate: vi.fn(), resetActiveTime: vi.fn() };
	c.focusedAgentId = undefined;
	c.collabGuest = undefined;
	(c.sessionManager as Record<string, unknown>).getCwd = () => process.cwd();
	(c.sessionManager as Record<string, unknown>).getSessionName = () => "existing session";
	const commands = new CommandController(ctx);
	// interactive-mode.ts: handleResetContextCommand() returns the command controller's; handleNewCommand() awaits
	// handleClearCommand(), which awaits the command controller's handleClearCommand().
	c.handleResetContextCommand = () => commands.handleResetContextCommand();
	c.handleNewCommand = async () => {
		await commands.handleClearCommand();
	};
	return { showError };
}

/** What becomes of the promise `onSubmit` returns, which the real Editor drops. */
function settle(promise: Promise<void> | undefined): Promise<string> {
	return (async () => {
		try {
			await promise;
			return "resolved";
		} catch (error) {
			return `rejected: ${error instanceof Error ? error.message : String(error)}`;
		}
	})();
}

async function within<T>(work: Promise<T>, ms: number): Promise<T | "pending"> {
	return Promise.race([work, Bun.sleep(ms).then(() => "pending" as const)]);
}

async function until(check: () => boolean, ms = 2_000): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return true;
		await Bun.sleep(5);
	}
	return check();
}

const errorsShown = (showError: Spy): string => showError.mock.calls.map(call => String(call[0])).join("\n");

describe("a slash command that throws in the TUI", () => {
	beforeEach(async () => {
		await initTheme();
	});

	for (const command of ["/clear", "/new"] as const) {
		it(`shows the error of a ${command} the user ends with Esc, and the promise the Editor drops does not reject`, async () => {
			const { ctx, editor } = createContext();
			const { calls } = storeWaitingSession(ctx);
			const { showError } = wireUi(ctx);
			const controller = new InputController(ctx);
			controller.setupKeyHandlers();
			controller.setupEditorSubmitHandler();
			const settled = settle(editor.onSubmit?.(command));
			const reached = await until(() => (command === "/clear" ? calls.reset : calls.newSession) === 1);
			editor.onEscape?.();
			const outcome = await within(settled, 2_000);
			const report = JSON.stringify({ command, reached, outcome, shown: errorsShown(showError as Spy) });
			expect(reached, report).toBe(true);
			expect(outcome, report).toBe("resolved");
			expect(errorsShown(showError as Spy), report).toContain("was cancelled");
			expect(errorsShown(showError as Spy), report).toContain("The conversation is unchanged");
		});
	}

	it("shows the error of a /clear the store's write bound stops, and the promise the Editor drops does not reject", async () => {
		const { ctx, editor } = createContext();
		const { calls, state } = storeWaitingSession(ctx);
		state.outcome = "bound";
		const { showError } = wireUi(ctx);
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();
		controller.setupEditorSubmitHandler();
		const outcome = await within(settle(editor.onSubmit?.("/clear")), 2_000);
		const report = JSON.stringify({ calls, outcome, shown: errorsShown(showError as Spy) });
		expect(calls.reset, report).toBe(1);
		expect(outcome, report).toBe("resolved");
		expect(errorsShown(showError as Spy), report).toContain("did not persist");
	});

	it("shows the error of another command whose handler throws (/fresh), and the promise the Editor drops does not reject", async () => {
		const { ctx, editor } = createContext();
		storeWaitingSession(ctx);
		const { showError } = wireUi(ctx);
		const fresh = vi.fn(async () => {
			throw new Error("fresh handler failed on purpose");
		});
		(ctx as unknown as Record<string, unknown>).handleFreshCommand = fresh;
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();
		controller.setupEditorSubmitHandler();
		const outcome = await within(settle(editor.onSubmit?.("/fresh")), 2_000);
		const report = JSON.stringify({ calls: fresh.mock.calls.length, outcome, shown: errorsShown(showError as Spy) });
		expect(fresh, report).toHaveBeenCalledTimes(1);
		expect(outcome, report).toBe("resolved");
		expect(errorsShown(showError as Spy), report).toContain("fresh handler failed on purpose");
	});

	it("control: a /clear whose store answers in time resolves with no error", async () => {
		const { ctx, editor } = createContext();
		const { calls, state } = storeWaitingSession(ctx);
		state.outcome = "ok";
		const { showError } = wireUi(ctx);
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();
		controller.setupEditorSubmitHandler();
		const outcome = await within(settle(editor.onSubmit?.("/clear")), 2_000);
		const report = JSON.stringify({ calls, outcome, shown: errorsShown(showError as Spy) });
		expect(calls.reset, report).toBe(1);
		expect(outcome, report).toBe("resolved");
		expect(showError, report).not.toHaveBeenCalled();
		expect((ctx as unknown as { present: Spy }).present, report).toHaveBeenCalled();
	});

	it("control: a draft-detached command (/btw) whose handler rejects is shown, and the promise the Editor drops does not reject", async () => {
		const { ctx, editor, spies } = createContext();
		storeWaitingSession(ctx);
		const { showError } = wireUi(ctx);
		spies.handleBtwCommand.mockImplementation(async () => {
			throw new Error("btw handler failed on purpose");
		});
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();
		controller.setupEditorSubmitHandler();
		const outcome = await within(settle(editor.onSubmit?.("/btw what now")), 2_000);
		const report = JSON.stringify({ outcome, shown: errorsShown(showError as Spy) });
		expect(spies.handleBtwCommand, report).toHaveBeenCalledTimes(1);
		expect(outcome, report).toBe("resolved");
		expect(errorsShown(showError as Spy), report).toContain("btw handler failed");
	});

	for (const handled of [false, true] as const) {
		it(`control: ${handled ? "a handled" : "a dropped"} rejection under the CLI's process handlers ${handled ? "keeps the process" : "ends the process"}`, async () => {
			// cli.ts installs these handlers in the omp process; an unhandled rejection ends it (postmortem.ts).
			const script = [
				'const postmortem = await import("@oh-my-pi/pi-utils/postmortem");',
				"postmortem.installProcessHandlers();",
				'const failed = Promise.reject(new Error("CHILD: /clear was cancelled. The conversation is unchanged."));',
				`if (${handled}) failed.catch(() => undefined);`,
				'setTimeout(() => { process.stdout.write("ALIVE\\n"); process.exit(0); }, 1500);',
			].join("\n");
			const child = Bun.spawn([process.execPath, "-e", script], {
				cwd: `${import.meta.dir}/..`,
				stdout: "pipe",
				stderr: "pipe",
				env: { ...process.env, NO_COLOR: "1" },
			});
			const code = await child.exited;
			const out = await new Response(child.stdout).text();
			const err = await new Response(child.stderr).text();
			const report = JSON.stringify({ code, out, err: err.slice(0, 800) });
			if (handled) {
				expect(code, report).toBe(0);
				expect(out, report).toContain("ALIVE");
			} else {
				expect(code, report).toBe(1);
				expect(out, report).not.toContain("ALIVE");
				expect(err, report).toContain("/clear was cancelled");
			}
		});
	}
});
