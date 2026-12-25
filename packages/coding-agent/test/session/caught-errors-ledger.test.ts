/**
 * Contract: a history-guard failure that a plugin's component, provider, editor callback or session listener lets
 * escape into a TUI, controller or session catch, which keeps it from its caller, reaches the session's ledger and is
 * reported at the next flush. Core reaches such plugin code unbound where a plugin's own frame calls it (a raw member
 * read while plugin code runs), so the catch is the only route that sees the failure. The TUI's catches go to the
 * recorder that `InteractiveMode` installs (`setCaughtErrorRecorder`); these tests install the same one over the
 * session's manager.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { HistoryGuardFailure } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { setCaughtErrorRecorder } from "@oh-my-pi/pi-tui/caught-errors";
import { ToolExecutionComponent } from "@oh-my-pi/pi-tui/chat/tool-execution";
import { TranscriptContainer } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { Editor } from "@oh-my-pi/pi-tui/components/editor";
import { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import { SpaceHoldGesture } from "@oh-my-pi/pi-tui/space-hold";
import { getEditorTheme, initTheme } from "@oh-my-pi/pi-tui/theme";
import { type Component, TUI } from "@oh-my-pi/pi-tui/tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS as KINDS,
	type HistoryFailureKind,
	keepGuard,
	macrotask,
	type OpenedFromCut,
	openFromCut,
	openResumedSession,
	readPastNow,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";

let dir: TempDir;
let file: string;

beforeAll(async () => {
	await initTheme();
	dir = TempDir.createSync("@omp-caught-errors-ledger-");
	file = await writeSessionReadFromItsCut(dir.path());
});

afterAll(() => {
	dir.remove();
});

/**
 * Opens the session from its cut with the TUI's recorder over its manager, as `InteractiveMode.init` installs it, and
 * runs `body` with a read that meets `kind`'s failure through the plugin view. Answers the sink's reports after a flush.
 */
async function withLedger(
	kind: HistoryFailureKind,
	body: (readPast: () => never) => Promise<void>,
): Promise<{ reports: Array<{ work: string; error: HistoryGuardFailure }>; met: unknown[] }> {
	const opened: OpenedFromCut = await openFromCut(file, dir.path());
	const sink = captureHistoryFailureSink();
	const restoreRecorder = setCaughtErrorRecorder(error => opened.manager.recordExtensionHistoryFailure(error));
	const met: unknown[] = [];
	try {
		const view = opened.manager.extensionView();
		const kept = await keepGuard(view);
		await body(() => {
			try {
				readPastNow(kind, view, kept);
			} catch (error) {
				met.push(error);
				throw error;
			}
			throw new Error(`expected the ${kind} to throw`);
		});
		opened.manager.flushHistoryFailures();
		return { reports: [...sink.reports], met };
	} finally {
		restoreRecorder();
		sink.restore();
		await opened.manager.close();
	}
}

/** The reports the ledger makes of `met`, each a read a plugin let escape. */
function reportsOf(met: unknown[]): Array<{ work: string; error: HistoryGuardFailure }> {
	return met.map(error => ({
		work: expect.stringContaining("an extension did not catch"),
		error: error as HistoryGuardFailure,
	}));
}

describe("a guard failure a TUI catch keeps from its caller", () => {
	// If this regresses, a plugin provider's getSuggestions that the editor calls raw (from the plugin editor's own
	// handleInput) loses its guard failure: the editor's catch only cancels the popup.
	it.each(KINDS)("reaches the ledger from an autocomplete provider the editor calls: %s", async kind => {
		const { reports, met } = await withLedger(kind, async readPast => {
			const editor = new Editor(getEditorTheme());
			const failed = Promise.withResolvers<void>();
			editor.onAutocompleteUpdate = () => failed.resolve();
			editor.setAutocompleteProvider({
				getSuggestions: async () => readPast(),
				applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
			});
			editor.handleInput("@");
			await failed.promise;
		});
		expect(met).toHaveLength(1);
		expect(reports).toEqual(reportsOf(met));
	});

	// If this regresses, a plugin tool's call component whose render throws loses its guard failure: the tool
	// block's catch draws the fallback label and only logs the error.
	it.each(KINDS)("reaches the ledger from a tool renderer's component the tool block draws: %s", async kind => {
		const { reports, met } = await withLedger(kind, async readPast => {
			const tool = {
				name: "probe_tool",
				label: "probe_tool",
				description: "probe",
				parameters: {},
				renderCall: () => ({ render: (): string[] => readPast(), invalidate() {} }),
			};
			const block = new ToolExecutionComponent(
				"probe_tool",
				{},
				{},
				tool as never,
				{ requestRender: vi.fn(), requestComponentRender: vi.fn(), resetDisplay: vi.fn() } as never,
				dir.path(),
			);
			block.render(80);
		});
		expect(met).toHaveLength(1);
		expect(reports).toEqual(reportsOf(met));
	});

	// If this regresses, a plugin editor's onPasteImage whose promise rejects loses its guard failure: the paste
	// tracker only drains the input queued behind the paste.
	it.each(KINDS)("reaches the ledger from an editor's onPasteImage that rejects: %s", async kind => {
		const { reports, met } = await withLedger(kind, async readPast => {
			const editor = new CustomEditor(getEditorTheme());
			const pasted = Promise.withResolvers<void>();
			editor.onPasteImage = async () => {
				pasted.resolve();
				return readPast();
			};
			editor.handleInput("\x1b[200~\x1b[201~");
			await pasted.promise;
			await macrotask();
		});
		expect(met).toHaveLength(1);
		expect(reports).toEqual(reportsOf(met));
	});

	/** A tool block whose plugin `renderCall` answers `component`. */
	function toolBlock(component: object): ToolExecutionComponent {
		const tool = {
			name: "probe_tool",
			label: "probe_tool",
			description: "probe",
			parameters: {},
			renderCall: () => component,
		};
		return new ToolExecutionComponent(
			"probe_tool",
			{},
			{},
			tool as never,
			{ requestRender: vi.fn(), requestComponentRender: vi.fn(), resetDisplay: vi.fn() } as never,
			dir.path(),
		);
	}

	// If this regresses, a plugin tool component whose releaseRenderCaches throws loses its guard failure: the tool
	// block's catch only logs it once.
	it.each(KINDS)("reaches the ledger from a tool component's releaseRenderCaches: %s", async kind => {
		const { reports, met } = await withLedger(kind, async readPast => {
			const block = toolBlock({ render: () => ["call"], invalidate() {}, releaseRenderCaches: () => readPast() });
			block.render(80);
			block.releaseRenderCaches();
		});
		expect(met).toHaveLength(1);
		expect(reports).toEqual(reportsOf(met));
	});

	// If this regresses, a plugin tool component that throws while the tool block mounts it (its wantsKeyRelease
	// getter) loses its guard failure: the block's catch mounts the fallback label and only logs.
	it.each(KINDS)("reaches the ledger from a tool component that throws while the block mounts it: %s", async kind => {
		const { reports, met } = await withLedger(kind, async readPast => {
			const block = toolBlock({
				render: () => ["call"],
				invalidate() {},
				get wantsKeyRelease(): boolean {
					return readPast();
				},
			});
			block.render(80);
		});
		expect(met).toHaveLength(1);
		expect(reports).toEqual(reportsOf(met));
	});

	// If this regresses, a committed transcript block whose releaseRenderCaches throws loses its guard failure: the
	// transcript's catch only logs it once.
	it.each(KINDS)("reaches the ledger from a committed transcript block's releaseRenderCaches: %s", async kind => {
		const { reports, met } = await withLedger(kind, async readPast => {
			const transcript = new TranscriptContainer();
			const block: Component = { render: () => ["block"], invalidate() {}, releaseRenderCaches: () => readPast() };
			transcript.addChild(block);
			transcript.renderViewport(80, 40, { tick: 0, now: 0 });
			const batch = transcript.peekFlushBatch(80);
			if (batch) transcript.acknowledgeFinalizedBatch(batch.id);
			transcript.render(80);
		});
		expect(met.length).toBeGreaterThan(0);
		expect(reports).toEqual(reportsOf(met));
	});

	// If this regresses, a start listener a plugin hands the TUI directly loses its guard failure: the TUI's catch
	// keeps one broken hook from stopping the start, and drops the error.
	it.each(KINDS)("reaches the ledger from a start listener the TUI runs: %s", async kind => {
		const { reports, met } = await withLedger(kind, async readPast => {
			const tui = new TUI(new VirtualTerminal(80, 24));
			tui.addStartListener(() => readPast());
			tui.start();
			tui.stop();
		});
		expect(met).toHaveLength(1);
		expect(reports).toEqual(reportsOf(met));
	});
});

describe("a guard failure a session listener lets escape", () => {
	// If this regresses, a listener that throws a guard failure, or whose promise rejects with one (a plugin component
	// it reaches unbound), loses it to the session's catch, which only logs it.
	it.each(KINDS)("reaches the ledger from a listener's throw and from its rejection: %s", async kind => {
		const resumed = await openResumedSession(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			const view = resumed.manager.extensionView();
			const kept = await keepGuard(view);
			const met: unknown[] = [];
			const readPast = (): void => {
				try {
					readPastNow(kind, view, kept);
				} catch (error) {
					met.push(error);
					throw error;
				}
			};
			let threw = false;
			let rejected = false;
			resumed.session.subscribe((_event: AgentSessionEvent) => {
				if (threw) return;
				threw = true;
				readPast();
			});
			resumed.session.subscribe(async (_event: AgentSessionEvent) => {
				if (rejected) return;
				rejected = true;
				readPast();
			});
			await resumed.session.prompt("hello");
			await macrotask();
			resumed.manager.flushHistoryFailures();
			expect(met).toHaveLength(2);
			expect(sink.reports).toEqual(reportsOf(met));
		} finally {
			sink.restore();
			await resumed.close();
		}
	});
});

describe("a guard failure an input controller catch keeps from its caller", () => {
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});
	afterAll(() => {
		resetSettingsForTest();
	});

	/** An input controller over a context whose `members` replace the defaults, its key handlers set up. */
	function controllerWith(members: Record<string, unknown>): {
		ctx: InteractiveModeContext;
		controller: InputController;
	} {
		const ctx = {
			ui: {
				addInputListener: () => {},
				getMutableViewport: () => ({ top: 0, length: 5 }),
				hasOverlay: () => false,
				requestRender: () => {},
				addStartListener: () => {},
				getFocused: () => undefined,
			},
			handlesBtwBranchKey: () => false,
			editor: {
				getText: () => "",
				setActionKeys: () => {},
				setCustomKeyHandler: () => {},
				clearCustomKeyHandlers: () => {},
				insertTextAttachment: () => {},
				spaceHold: new SpaceHoldGesture(() => {}),
			},
			keybindings: KeybindingsManager.inMemory(),
			settings,
			dictationSpaceHold: () => undefined,
			session: { extensionRunner: undefined },
			focusedAgentId: undefined,
			invalidatePendingFocus: () => {},
			showStatus: () => {},
			...members,
		} as unknown as InteractiveModeContext;
		const controller = new InputController(ctx);
		controller.setupKeyHandlers();
		return { ctx, controller };
	}

	// If this regresses, a guard failure that focusing an agent rejects with (a plugin editor's getText it reaches raw
	// while the view moves) loses it: the focus catch only shows a status line.
	it.each(KINDS)("reaches the ledger from a focus the editor's onFocusAgent starts: %s", async kind => {
		const { reports, met } = await withLedger(kind, async readPast => {
			const focused = Promise.withResolvers<void>();
			const { ctx } = controllerWith({
				focusAgentSession: async () => {
					focused.resolve();
					return readPast();
				},
			});
			ctx.editor.onFocusAgent?.("Worker");
			await focused.promise;
			await macrotask();
		});
		expect(met).toHaveLength(1);
		expect(reports).toEqual(reportsOf(met));
	});

	// If this regresses, a guard failure the large-paste menu's selector rejects with (a plugin overlay's focus member
	// it reaches raw) loses it: the menu's catch logs it and pastes inline.
	it.each(KINDS)("reaches the ledger from a large-paste menu whose selector fails: %s", async kind => {
		const { reports, met } = await withLedger(kind, async readPast => {
			const { controller } = controllerWith({ showHookSelector: async () => readPast() });
			await controller.presentLargePasteMenu("one\ntwo", 2);
		});
		expect(met).toHaveLength(1);
		expect(reports).toEqual(reportsOf(met));
	});
});
