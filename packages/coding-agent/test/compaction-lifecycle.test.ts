import { afterEach, describe, expect, it, vi } from "bun:test";
import { CompactionCancelledError, type CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";

afterEach(() => {
	vi.restoreAllMocks();
});

// `executeCompaction` must not leak transient UI on cancel or success.
describe("executeCompaction UI lifecycle", () => {
	function buildCtx(compact: () => Promise<unknown>, overrides: { session?: object; sessionManager?: object } = {}) {
		let working: string | undefined;
		// Working row at the instant the rebuild runs: proves cleanup happens BEFORE the rebuild.
		let workingAtRebuild: string | undefined | null = null;
		const ctx = {
			showWorking: vi.fn((kind: string) => {
				working = kind;
			}),
			clearWorking: vi.fn((kind?: string) => {
				if (working === undefined || (kind !== undefined && working !== kind)) return false;
				working = undefined;
				return true;
			}),
			maintenanceInterruptKey: () => "escape",
			present: vi.fn(),
			session: overrides.session ?? { compact },
			// handleCompactCommand compacts only a session with at least two messages.
			sessionManager: overrides.sessionManager ?? {
				isHistoryLoaded: () => true,
				getEntries: () => [{ type: "message" }, { type: "message" }],
			},
			rebuildChatFromMessages: vi.fn(() => {
				workingAtRebuild = working;
			}),
			statusLine: { refresh: vi.fn() },
			shell: { host: { replayHistory: vi.fn() } },
			showError: vi.fn(),
			flushCompactionQueue: vi.fn(async () => undefined),
			keybindings: { keysFor: () => ["escape"] },
			settings: Settings.isolated({ "display.collapseCompacted": true }),
		};
		const run = () => new CommandController(ctx as unknown as InteractiveModeContext).executeCompaction();
		return { ctx, run, working: () => working, workingAtRebuild: () => workingAtRebuild };
	}

	it("leaves the transcript untouched and drains the working row when cancelled", async () => {
		const { ctx, run, working } = buildCtx(async () => {
			throw new CompactionCancelledError();
		});

		expect(await run()).toBe("cancelled");
		expect(ctx.present).not.toHaveBeenCalled();
		expect(ctx.showWorking).toHaveBeenCalledWith(
			"maintenance",
			expect.objectContaining({ label: "Compacting context…" }),
		);
		expect(working()).toBeUndefined();
		expect(ctx.showError).toHaveBeenCalledWith("Compaction cancelled");
		expect(ctx.rebuildChatFromMessages).not.toHaveBeenCalled();
	});

	it("drains the working row before the rebuild after success", async () => {
		const { ctx, run, working, workingAtRebuild } = buildCtx(async () => ({
			summary: "",
			firstKeptEntryId: "",
			tokensBefore: 0,
		}));

		expect(await run()).toBe("ok");
		expect(working()).toBeUndefined();
		expect(ctx.rebuildChatFromMessages).toHaveBeenCalledTimes(1);
		expect(workingAtRebuild()).toBeUndefined();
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
			await new CommandController(buildCtx(compact).ctx as unknown as InteractiveModeContext).handleCompactCommand();
			expect(compact).toHaveBeenCalledTimes(1);
			expect(originOf(compact)).toBeUndefined();
		});

		it("a person's /compact carries outside", async () => {
			const compact = vi.fn(done);
			await new CommandController(buildCtx(compact).ctx as unknown as InteractiveModeContext).handleCompactCommand(
				"focus",
				undefined,
				undefined,
				{ origin: "outside" },
			);
			expect(originOf(compact)).toBe("outside");
		});

		it("an extension's ctx.compact() keeps its own origin, none included", async () => {
			const inside = vi.fn(done);
			await new CommandController(buildCtx(inside).ctx as unknown as InteractiveModeContext).executeCompaction(
				{ origin: "inside" },
				false,
			);
			expect(originOf(inside)).toBe("inside");

			const none = vi.fn(done);
			await new CommandController(buildCtx(none).ctx as unknown as InteractiveModeContext).executeCompaction(
				{},
				false,
			);
			expect(originOf(none)).toBeUndefined();
		});
	});

	it("hands a partially loaded session to the guarded compaction at once, so Esc during its read of older entries cancels", async () => {
		// A session read from its newest compaction on: its older entries are read inside `session.compact()`, which
		// reports compacting from the call on, and a cancel that came during the read ends it as a cancellation.
		const read = Promise.withResolvers<void>();
		const reading = Promise.withResolvers<void>();
		let loaded = false;
		const sessionManager = {
			isHistoryLoaded: () => loaded,
			loadHistory: vi.fn(async () => {
				reading.resolve();
				await read.promise;
				loaded = true;
			}),
			getEntries: () => {
				if (!loaded) throw new SessionHistoryNotLoadedError("list the session's entries");
				return [{ type: "message" }, { type: "message" }];
			},
		};
		let compacting = false;
		let cancelled = false;
		const session = {
			get isCompacting() {
				return compacting;
			},
			abortCompaction: () => {
				if (compacting) cancelled = true;
			},
			compact: vi.fn(async (): Promise<CompactionResult<unknown>> => {
				compacting = true;
				try {
					if (!sessionManager.isHistoryLoaded()) await sessionManager.loadHistory();
					if (cancelled) throw new CompactionCancelledError();
					return { summary: "", firstKeptEntryId: "", tokensBefore: 0 };
				} finally {
					compacting = false;
				}
			}),
		};
		const { ctx } = buildCtx(session.compact, { session, sessionManager });
		// Esc as InputController dispatches it: it cancels context maintenance while the session reports compacting.
		const escape = () => {
			if (session.isCompacting) session.abortCompaction();
		};

		const outcome = new CommandController(ctx as unknown as InteractiveModeContext).handleCompactCommand(
			undefined,
			undefined,
			undefined,
			{ origin: "outside" },
		);
		await reading.promise;
		escape();
		read.resolve();

		expect(await outcome).toBe("cancelled");
		expect(session.compact).toHaveBeenCalledTimes(1);
		expect(ctx.showError).toHaveBeenCalledWith("Compaction cancelled");
	});
});

describe("compaction queued for the next yield", () => {
	type YieldState = {
		agentRun: boolean;
		promptSetup: boolean;
		retrying: boolean;
		transitioning: boolean;
		/** How many `isCompacting` reads report a pass started elsewhere. */
		compactingChecks: number;
	};

	function buildYieldCtx(onWaitForIdle: (state: YieldState, idleWaits: number) => void = () => {}) {
		const state: YieldState = {
			agentRun: false,
			promptSetup: false,
			retrying: false,
			transitioning: false,
			compactingChecks: 0,
		};
		let idleWaits = 0;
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
			get isCompacting() {
				if (state.compactingChecks === 0) return false;
				state.compactingChecks--;
				return true;
			},
			hasAdmittedSubmission: false,
			queuedMessageCount: 0,
			isRunActive: false,
			waitForRunEnd: vi.fn(async () => {}),
			waitForIdle: vi.fn(async () => onWaitForIdle(state, ++idleWaits)),
			waitForAdmittedSubmissions: vi.fn(async () => {}),
			get isSessionTransitioning() {
				return state.transitioning;
			},
			// The switch rolls back: the session and the request survive.
			waitForSessionTransition: vi.fn(async () => {
				state.transitioning = false;
			}),
		};
		const compactingAtFlush: boolean[] = [];
		const flushCompactionQueue = vi.fn(async () => {
			compactingAtFlush.push(state.compactingChecks > 0);
		});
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
			compactionQueuedMessages: [],
			updatePendingMessagesDisplay: vi.fn(),
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			restoreCompactionQueueToEditor: vi.fn(),
			flushCompactionQueue,
			waitForSubmissionDispatches: vi.fn(async () => {}),
			hasPendingSubmission: () => false,
		} as unknown as InteractiveModeContext;
		const controller = new CommandController(ctx);
		const handleCompactCommand = vi.spyOn(controller, "handleCompactCommand");
		// Snapshot of `state` at the moment compaction runs.
		const stateAtCompact: YieldState[] = [];
		handleCompactCommand.mockImplementation(async () => {
			stateAtCompact.push({ ...state });
			return "ok";
		});
		return {
			state,
			ctx,
			sessionManager,
			controller,
			handleCompactCommand,
			flushCompactionQueue,
			compactingAtFlush,
			stateAtCompact,
		};
	}

	it("runs the queued compaction once the session is idle", async () => {
		const { ctx, controller, handleCompactCommand } = buildYieldCtx();
		await controller.runYieldCompaction();

		expect(handleCompactCommand).toHaveBeenCalledWith(undefined, "soft", expect.any(Function), { origin: "outside" });
		expect(ctx.yieldCompaction).toBeUndefined();
	});

	it.each([
		// The retry's backoff ends (and its turn finishes) before the second idle check.
		["an auto-retry backoff", "retrying"],
		// A prompt in pre-dispatch setup bails before the second idle check without starting a run.
		["a prompt still in setup", "promptSetup"],
	] as const)("waits out %s before compacting", async (_name, key) => {
		const { state, controller, stateAtCompact } = buildYieldCtx((s, idleWaits) => {
			if (idleWaits === 2) s[key] = false;
		});
		state[key] = true;
		await controller.runYieldCompaction();
		expect(stateAtCompact.map(s => s[key])).toEqual([false]);
	});

	it("waits for a session switch to settle before compacting", async () => {
		const { state, controller, stateAtCompact, handleCompactCommand } = buildYieldCtx();
		state.transitioning = true;
		await controller.runYieldCompaction();
		expect(stateAtCompact.map(s => s.transitioning)).toEqual([false]);

		expect(handleCompactCommand).toHaveBeenCalledWith(undefined, "soft", expect.any(Function), { origin: "outside" });
	});

	it("releases held follow-ups when there is nothing to compact", async () => {
		const { ctx, controller, flushCompactionQueue, handleCompactCommand } = buildYieldCtx();
		handleCompactCommand.mockRestore();
		await controller.runYieldCompaction();
		expect(ctx.showWarning).toHaveBeenCalledWith("Nothing to compact (no messages yet)");
		expect(flushCompactionQueue).toHaveBeenCalled();
	});

	it("leaves the flush to a compaction that ran", async () => {
		const { controller, handleCompactCommand, flushCompactionQueue } = buildYieldCtx();
		// `executeCompaction` runs the before-flush hook, then flushes (and on failure re-queues) the batch.
		handleCompactCommand.mockImplementation(async (_instructions, _mode, beforeFlush) => {
			await beforeFlush?.("ok");
			return "ok";
		});
		await controller.runYieldCompaction();
		expect(flushCompactionQueue).not.toHaveBeenCalled();
	});

	it("hands the request back after the tree moved to another branch", async () => {
		const { ctx, sessionManager, controller, handleCompactCommand, flushCompactionQueue } = buildYieldCtx();
		// Tree navigation reuses the session: the leaf the request was queued at is off the new branch.
		sessionManager.branch = [{ id: "e3" }];
		await controller.runYieldCompaction();
		expect(ctx.restoreCompactionQueueToEditor).toHaveBeenCalledTimes(1);
		expect(handleCompactCommand).not.toHaveBeenCalled();
		expect(flushCompactionQueue).not.toHaveBeenCalled();
	});

	it("releases held follow-ups after a compaction started elsewhere ends", async () => {
		const { state, controller, handleCompactCommand, compactingAtFlush } = buildYieldCtx();
		state.compactingChecks = 3;
		await controller.runYieldCompaction();
		expect(handleCompactCommand).not.toHaveBeenCalled();
		expect(compactingAtFlush).toEqual([false]);
	});

	it("lets a follow-up sent before it finish dispatching before compacting", async () => {
		const { ctx, controller, handleCompactCommand } = buildYieldCtx();
		// A Ctrl+Q skill sent before the `/compact` is still expanding when the run ends.
		const skillDispatch = Promise.withResolvers<void>();
		ctx.waitForSubmissionDispatches = () => skillDispatch.promise;

		const running = controller.runYieldCompaction();
		// Every other wait settles at once; drain them so only the pending dispatch can hold the pass.
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(handleCompactCommand).not.toHaveBeenCalled();

		skillDispatch.resolve();
		await running;
		expect(handleCompactCommand).toHaveBeenCalledTimes(1);
	});
});
