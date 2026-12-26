import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { CompactionCancelledError, type CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { getThemeByName, setThemeInstance, type Theme, theme } from "@oh-my-pi/pi-tui/theme";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import {
	MaintenanceBusyError,
	type ManualPass,
	ManualPassNoOpError,
} from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { Container, Spacer } from "@oh-my-pi/pi-tui";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { type BeginFakeManualPass, type FakeManualPass, fakeManualPasses } from "./helpers/fake-manual-pass";

/**
 * {@link fakeManualPasses}, plus the claim a fake session's `compact` makes on the record it is handed: a claimed
 * record ignores `abandonIfUnclaimed`, and its `release` runs the terminal's release walk once and then settles.
 */
function claimingManualPasses() {
	const fake = fakeManualPasses();
	const claimed = new Set<ManualPass>();
	const beginManualPass: BeginFakeManualPass = (kind, initiator, options) => {
		const pass = fake.beginManualPass(kind, initiator, options);
		const settle = pass.abandonIfUnclaimed.bind(pass);
		pass.abandonIfUnclaimed = outcome => {
			if (!claimed.has(pass)) settle(outcome);
		};
		pass.release = async walk => {
			if (!claimed.delete(pass)) return;
			try {
				await walk({
					signal: new AbortController().signal,
					stage: () => {},
					transferTo: () => {
						throw new Error("This fake hands no successor");
					},
				});
			} finally {
				settle("no-op");
			}
		};
		return pass;
	};
	return { fake, beginManualPass, claim: (pass: ManualPass | undefined) => pass && claimed.add(pass) };
}

/**
 * Contract under test: `CommandController.executeCompaction` must not leak
 * transient UI across either terminal state.
 *
 *  - A cancelled compaction (session.compact rejects with the real
 *    CompactionCancelledError the code branches on) must leave the chat
 *    transcript byte-for-byte as it was — no orphan Spacer pushed into
 *    chatContainer — and must drain the status container's loader.
 *  - A successful compaction must drain the status container's loader once it
 *    resolves.
 *
 * Exercised only through the public `executeCompaction` entrypoint with real
 * in-memory Container instances and a session stub whose `compact()` outcome we
 * drive.
 */
function buildCtx(compact: InteractiveModeContext["session"]["compact"]) {
	const passes = fakeManualPasses();
	const chatContainer = new Container();
	const statusContainer = new Container();
	// Pre-existing transcript content. The regression we defend leaked an extra
	// Spacer into this container on the cancel path, so we seed it with real
	// children and require the count to survive the call untouched.
	chatContainer.addChild(new Spacer(1));
	chatContainer.addChild(new Spacer(1));

	// Record the status container's state at the instant the transcript rebuild
	// runs, so a test can prove cleanup happens BEFORE the rebuild (the fix) and
	// not merely in the finally that runs after it.
	let statusChildrenAtRebuild: number | undefined;
	const rebuildChatFromMessages = vi.fn(() => {
		statusChildrenAtRebuild = statusContainer.children.length;
	});
	const showError = vi.fn();
	const ctx = {
		loadingAnimation: undefined,
		chatContainer,
		statusContainer,
		ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
		// The compaction takes its record first; this session's `compact` never claims it, so the terminal settles it.
		session: { compact, beginManualPass: passes.beginManualPass },
		rebuildChatFromMessages,
		statusLine: { invalidate: vi.fn() },
		updateEditorTopBorder: vi.fn(),
		showError,
		releaseCompactionQueue: vi.fn(async () => undefined),
		keybindings: KeybindingsManager.inMemory(),
		// executeCompaction consults display.collapseCompacted on the ok path to
		// decide whether the rebuild replaces the terminal transcript.
		settings: Settings.isolated({ "display.collapseCompacted": true }),
	} as unknown as InteractiveModeContext;

	return {
		ctx,
		passes,
		chatContainer,
		statusContainer,
		rebuildChatFromMessages,
		showError,
		statusAtRebuild: () => statusChildrenAtRebuild,
	};
}

/** The terminal record a compaction took, one only, settled by the time the call returned. */
function expectOneSettledTerminalRecord(passes: { passes: FakeManualPass[]; current: FakeManualPass | undefined }) {
	expect(passes.passes.map(pass => [pass.kind, pass.initiator, pass.releaseOwner])).toEqual([
		["compact", "terminal", "terminal"],
	]);
	expect(passes.current).toBeUndefined();
}

describe("executeCompaction UI lifecycle", () => {
	let priorTheme: Theme | undefined;

	beforeAll(async () => {
		// The compacting Loader colorizes through the active theme on construction.
		// Capture the prior global theme first so afterAll can restore it and not
		// couple later suites sharing this process to our dark override.
		priorTheme = theme;
		const dark = await getThemeByName("dark");
		if (!dark) throw new Error("Expected dark theme");
		setThemeInstance(dark);
	});

	afterAll(() => {
		if (priorTheme) setThemeInstance(priorTheme);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("leaves the transcript untouched and drains the loader when compaction is cancelled", async () => {
		const compact = vi.fn(async () => {
			throw new CompactionCancelledError();
		});
		const { ctx, passes, chatContainer, statusContainer, rebuildChatFromMessages, showError } = buildCtx(compact);
		const childrenBefore = chatContainer.children.length;

		const controller = new CommandController(ctx);
		const outcome = await controller.executeCompaction();

		expect(outcome).toBe("cancelled");
		// No orphan Spacer leaked into the chat transcript on the cancel path.
		expect(chatContainer.children).toHaveLength(childrenBefore);
		// The compacting loader was removed from the status container.
		expect(statusContainer.children).toHaveLength(0);
		// Proof the cancel branch ran instead of the success branch.
		expect(showError).toHaveBeenCalledWith("Compaction cancelled");
		expect(rebuildChatFromMessages).not.toHaveBeenCalled();
		expectOneSettledTerminalRecord(passes);
	});

	it("drains the loader after a successful compaction resolves", async () => {
		const compact = vi.fn(async (): Promise<CompactionResult<unknown>> => ({
			summary: "",
			firstKeptEntryId: "",
			tokensBefore: 0,
		}));
		const { ctx, passes, statusContainer, rebuildChatFromMessages, statusAtRebuild } = buildCtx(compact);

		const controller = new CommandController(ctx);
		const outcome = await controller.executeCompaction();

		expect(outcome).toBe("ok");
		// Status container is empty once compaction resolves.
		expect(statusContainer.children).toHaveLength(0);
		// Post-compaction rebuilds preserve settled components so their warmed
		// Markdown/layout caches survive the transcript reset.
		expect(rebuildChatFromMessages).toHaveBeenCalledWith({ reuseSettledComponents: true });
		// The loader was drained BEFORE the transcript rebuild, not only by the
		// finally that runs afterward: the status container was already empty at
		// the instant rebuildChatFromMessages ran (1 leaked loader without the fix).
		expect(statusAtRebuild()).toBe(0);
		expectOneSettledTerminalRecord(passes);
		// The session call got the record the terminal took.
		expect((compact.mock.calls[0] as unknown[] | undefined)?.[1]).toMatchObject({ pass: passes.passes[0] });
	});

	// A compaction takes its origin from its caller and never forces one.
	describe("the origin a compaction carries", () => {
		const done = async (): Promise<CompactionResult<unknown>> => ({
			summary: "",
			firstKeptEntryId: "",
			tokensBefore: 0,
		});
		const originOf = (compact: { mock: { calls: unknown[][] } }) =>
			(compact.mock.calls[0]?.[1] as { origin?: string } | undefined)?.origin;

		it("a /loop compaction (`loop.mode: compact`, `handleCompactCommand()` with no arguments) carries none", async () => {
			const compact = vi.fn(done);
			await new CommandController(buildCtx(compact).ctx).handleCompactCommand();
			expect(compact).toHaveBeenCalledTimes(1);
			expect(originOf(compact)).toBeUndefined();
		});

		it("a person's /compact carries outside", async () => {
			const compact = vi.fn(done);
			await new CommandController(buildCtx(compact).ctx).handleCompactCommand("focus", undefined, undefined, {
				origin: "outside",
			});
			expect(originOf(compact)).toBe("outside");
		});

		it("an extension's ctx.compact() keeps its own origin, none included", async () => {
			const inside = vi.fn(done);
			await new CommandController(buildCtx(inside).ctx).executeCompaction({ origin: "inside" }, false);
			expect(originOf(inside)).toBe("inside");

			const none = vi.fn(done);
			await new CommandController(buildCtx(none).ctx).executeCompaction({}, false);
			expect(originOf(none)).toBeUndefined();
		});
	});
});

describe("compaction queued for the next yield", () => {
	let priorTheme: Theme | undefined;

	beforeAll(async () => {
		// A compaction that runs builds the compacting Loader, which colorizes through the active theme.
		priorTheme = theme;
		const dark = await getThemeByName("dark");
		if (!dark) throw new Error("Expected dark theme");
		setThemeInstance(dark);
	});

	afterAll(() => {
		if (priorTheme) setThemeInstance(priorTheme);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** `agentRun`: the agent loop streams; `promptSetup`: a prompt is in pre-dispatch setup (no agent run
	 *  yet); `retrying`: an auto-retry waits out its backoff; `transitioning`: a session switch is applying. */
	function buildYieldCtx(
		onWaitForIdle: (state: { agentRun: boolean; promptSetup: boolean; retrying: boolean }) => void = () => {},
	) {
		const state = { agentRun: false, promptSetup: false, retrying: false, transitioning: false };
		const passes = claimingManualPasses();
		const session = {
			agent: {
				state: {
					get isStreaming() {
						return state.agentRun;
					},
				},
			},
			get isStreaming() {
				return state.agentRun || state.promptSetup;
			},
			get isRetrying() {
				return state.retrying;
			},
			hasAdmittedSubmission: false,
			queuedMessageCount: 0,
			hasPendingAsyncWork: () => false,
			settleAsyncWork: vi.fn(async () => {}),
			waitForIdle: vi.fn(async () => onWaitForIdle(state)),
			waitForAdmittedSubmissions: vi.fn(async () => {}),
			get isSessionTransitioning() {
				return state.transitioning;
			},
			// The switch rolls back: the session and the request survive.
			waitForSessionTransition: vi.fn(async () => {
				state.transitioning = false;
			}),
			onSessionTransitionsSettled: vi.fn((callback: () => void) => {
				state.transitioning = false;
				queueMicrotask(callback);
			}),
			beginManualPass: passes.beginManualPass,
			get currentManualPass() {
				return passes.fake.current;
			},
			// The session's pass claims the record it is handed; nothing to compact here is its no-op.
			compact: vi.fn(async (_instructions?: string, options?: { pass?: ManualPass }) => {
				passes.claim(options?.pass);
				throw new ManualPassNoOpError("Nothing to compact (session too small)");
			}),
		};
		const flushCompactionQueue = vi.fn(async () => {});
		const releaseCompactionQueue = vi.fn(
			async (_pass: ManualPass, _context: unknown, _options?: { returnToEditor?: boolean }) => undefined,
		);
		const sessionManager = {
			branch: [{ id: "e1" }, { id: "e2" }],
			getSessionId: () => "s1",
			getBranch: () => sessionManager.branch,
			getEntries: () => [{ type: "message" }],
			isHistoryLoaded: () => true,
		};
		const ctx = {
			session,
			sessionManager,
			yieldCompaction: { text: "/compact soft", sessionId: "s1", leafId: "e1", mode: "soft" },
			compactionQueuedMessages: [{ text: "held follow-up", mode: "followUp" }],
			compactionQueueOrigin: undefined,
			loadingAnimation: undefined,
			statusContainer: new Container(),
			keybindings: KeybindingsManager.inMemory(),
			ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
			statusLine: { invalidate: vi.fn() },
			rebuildChatFromMessages: vi.fn(),
			updatePendingMessagesDisplay: vi.fn(),
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError: vi.fn(),
			restoreCompactionQueueToEditor: vi.fn(),
			flushCompactionQueue,
			releaseCompactionQueue,
			waitForSubmissionDispatches: vi.fn(async () => {}),
			hasPendingSubmission: () => false,
		} as unknown as InteractiveModeContext;
		const controller = new CommandController(ctx);
		const handleCompactCommand = vi.spyOn(controller, "handleCompactCommand");
		return {
			state,
			ctx,
			session,
			passes: passes.fake,
			sessionManager,
			controller,
			handleCompactCommand,
			flushCompactionQueue,
			releaseCompactionQueue,
		};
	}

	/** The arguments a yield `/compact soft` runs with: no pre-release hook, the record the watcher took (R3.3). */
	function expectYieldCompactionCall(
		handleCompactCommand: { mock: { calls: unknown[][] } },
		passes: { passes: FakeManualPass[] },
	): void {
		expect(handleCompactCommand.mock.calls).toEqual([
			[undefined, "soft", undefined, { origin: "outside", pass: passes.passes[0] }],
		]);
		expect(passes.passes.map(pass => [pass.kind, pass.initiator, pass.releaseOwner])).toEqual([
			["compact", "terminal", "terminal"],
		]);
	}

	it("runs the queued compaction once the session is idle", async () => {
		const { ctx, passes, controller, handleCompactCommand } = buildYieldCtx();
		handleCompactCommand.mockResolvedValue("ok");

		await controller.runYieldCompaction();

		expectYieldCompactionCall(handleCompactCommand, passes);
		expect(ctx.yieldCompaction).toBeUndefined();
	});

	it("does not compact while the run can still continue on its own", async () => {
		let idleWaits = 0;
		const { state, controller, handleCompactCommand } = buildYieldCtx(current => {
			// The retry's backoff ends (and its turn finishes) before the second idle check.
			if (++idleWaits === 2) current.retrying = false;
		});
		state.retrying = true;
		const retryingAtCompact: boolean[] = [];
		handleCompactCommand.mockImplementation(async () => {
			retryingAtCompact.push(state.retrying);
			return "ok";
		});

		await controller.runYieldCompaction();

		expect(retryingAtCompact).toEqual([false]);
	});

	it("runs once a prompt still in setup bails without starting a run", async () => {
		let idleWaits = 0;
		const { state, passes, controller, handleCompactCommand } = buildYieldCtx(current => {
			// The prompt bails before the second idle check.
			if (++idleWaits === 2) current.promptSetup = false;
		});
		handleCompactCommand.mockResolvedValue("ok");
		state.promptSetup = true;

		await controller.runYieldCompaction();

		expectYieldCompactionCall(handleCompactCommand, passes);
	});

	// R4.3: the terminal counts no messages before the call; the session's pass reports the no-op, and the
	// record's release (not a flush) sends the held follow-ups.
	it("releases held follow-ups through its record's release when there is nothing to compact", async () => {
		const { ctx, session, passes, controller, flushCompactionQueue, releaseCompactionQueue } = buildYieldCtx();

		await controller.runYieldCompaction();

		expect(session.compact).toHaveBeenCalledTimes(1);
		expect(ctx.showWarning).toHaveBeenCalledWith("Nothing to compact (session too small)");
		expect(releaseCompactionQueue).toHaveBeenCalledTimes(1);
		expect(releaseCompactionQueue).toHaveBeenCalledWith(passes.passes[0], expect.anything(), {
			returnToEditor: false,
		});
		expect(flushCompactionQueue).not.toHaveBeenCalled();
		expect(passes.current).toBeUndefined();
		// The follow-ups stay for that release (here a stub): the yield itself touches none of them.
		expect(ctx.compactionQueuedMessages.map(message => message.text)).toEqual(["held follow-up"]);
	});

	// R3.3: the follow-ups go out with the release of the compaction's own record; the yield never flushes.
	it("leaves the follow-ups to the release of the compaction it ran", async () => {
		const { controller, handleCompactCommand, flushCompactionQueue } = buildYieldCtx();
		handleCompactCommand.mockResolvedValue("ok");

		await controller.runYieldCompaction();

		expect(handleCompactCommand).toHaveBeenCalledTimes(1);
		expect(flushCompactionQueue).not.toHaveBeenCalled();
	});

	it("hands the request back after the tree moved to another branch", async () => {
		const { ctx, passes, sessionManager, controller, handleCompactCommand, flushCompactionQueue } = buildYieldCtx();
		// Tree navigation reuses the session: the leaf the request was queued at is off the new branch.
		sessionManager.branch = [{ id: "e3" }];

		await controller.runYieldCompaction();

		expect(ctx.restoreCompactionQueueToEditor).toHaveBeenCalledTimes(1);
		expect(handleCompactCommand).not.toHaveBeenCalled();
		expect(flushCompactionQueue).not.toHaveBeenCalled();
		expect(passes.passes).toHaveLength(0);
	});

	// R3.3: a pass that already holds the session refuses the yield `/compact` (no wait loop, no flush); its
	// follow-ups stay queued, with the position they were queued at, for that pass's release.
	it("leaves held follow-ups to a pass that already holds the session", async () => {
		const { ctx, passes, controller, handleCompactCommand, flushCompactionQueue } = buildYieldCtx();
		passes.refuseWith = new MaintenanceBusyError("Compaction already in progress");

		await controller.runYieldCompaction();

		expect(ctx.showWarning).toHaveBeenCalledWith("Skipped queued compaction: Compaction already in progress");
		expect(handleCompactCommand).not.toHaveBeenCalled();
		expect(flushCompactionQueue).not.toHaveBeenCalled();
		expect(ctx.yieldCompaction).toBeUndefined();
		expect(ctx.compactionQueueOrigin).toEqual({ sessionId: "s1", leafId: "e1" });
		expect(ctx.compactionQueuedMessages.map(message => message.text)).toEqual(["held follow-up"]);
	});

	it("waits for a session switch to settle before compacting", async () => {
		const { state, controller, handleCompactCommand } = buildYieldCtx();
		state.transitioning = true;
		const transitioningAtCompact: boolean[] = [];
		handleCompactCommand.mockImplementation(async () => {
			transitioningAtCompact.push(state.transitioning);
			return "ok";
		});

		await controller.runYieldCompaction();

		expect(transitioningAtCompact).toEqual([false]);
	});

	it("lets a follow-up sent before it finish dispatching before compacting", async () => {
		const { ctx, controller, handleCompactCommand } = buildYieldCtx();
		// A Ctrl+Q skill sent before the `/compact` is still expanding when the run ends.
		const skillDispatch = Promise.withResolvers<void>();
		ctx.waitForSubmissionDispatches = () => skillDispatch.promise;
		handleCompactCommand.mockResolvedValue("ok");

		const running = controller.runYieldCompaction();
		// Every other wait settles at once; drain them so only the pending dispatch can hold the pass.
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(handleCompactCommand).not.toHaveBeenCalled();

		skillDispatch.resolve();
		await running;
		expect(handleCompactCommand).toHaveBeenCalledTimes(1);
	});
});
