import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { CompactionCancelledError, type CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { conversationPosition } from "@oh-my-pi/pi-coding-agent/modes/utils/conversation-position";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { readResumeRecord, RESUME_RECORD_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SESSION_TAIL_FIRST_WINDOW_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { type Component, Container, Spacer } from "@oh-my-pi/pi-tui";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { getThemeByName, setThemeInstance, type Theme, theme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { deterministic, generateEveryKindSession } from "./session/resume-tail-fixture";

const COMMAND_COUNT_PADDING = "test.command-count.padding";
registerCarryRule(COMMAND_COUNT_PADDING, "none");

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
		session: { compact },
		// handleCompactCommand compacts only a session with at least two messages.
		sessionManager: { isHistoryLoaded: () => true, getEntries: () => [{ type: "message" }, { type: "message" }] },
		rebuildChatFromMessages,
		statusLine: { invalidate: vi.fn() },
		updateEditorTopBorder: vi.fn(),
		showError,
		flushCompactionQueue: vi.fn(async () => undefined),
		keybindings: KeybindingsManager.inMemory(),
		// executeCompaction consults display.collapseCompacted on the ok path to
		// decide whether the rebuild replaces the terminal transcript.
		settings: Settings.isolated({ "display.collapseCompacted": true }),
	} as unknown as InteractiveModeContext;

	return {
		ctx,
		chatContainer,
		statusContainer,
		rebuildChatFromMessages,
		showError,
		statusAtRebuild: () => statusChildrenAtRebuild,
	};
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
		const { ctx, chatContainer, statusContainer, rebuildChatFromMessages, showError } = buildCtx(compact);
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
	});

	it("drains the loader after a successful compaction resolves", async () => {
		const compact = vi.fn(async (): Promise<CompactionResult<unknown>> => ({
			summary: "",
			firstKeptEntryId: "",
			tokensBefore: 0,
		}));
		const { ctx, statusContainer, rebuildChatFromMessages, statusAtRebuild } = buildCtx(compact);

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
	/** `agentRun`: the agent loop streams; `promptSetup`: a prompt is in pre-dispatch setup (no agent run
	 *  yet); `retrying`: an auto-retry waits out its backoff; `transitioning`: a session switch is applying;
	 *  `compactingChecks`: how many `isCompacting` reads report a pass started elsewhere. */
	function buildYieldCtx(
		onWaitForIdle: (state: { agentRun: boolean; promptSetup: boolean; retrying: boolean }) => void = () => {},
	) {
		const state = { agentRun: false, promptSetup: false, retrying: false, transitioning: false, compactingChecks: 0 };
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
		};
		const compactingAtFlush: boolean[] = [];
		const flushCompactionQueue = vi.fn(async () => {
			compactingAtFlush.push(state.compactingChecks > 0);
		});
		const sessionManager = {
			branch: [{ id: "e1" }, { id: "e2" }],
			getSessionId: () => "s1",
			getLoadedBranch: () => sessionManager.branch,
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
		return { state, ctx, sessionManager, controller, handleCompactCommand, flushCompactionQueue, compactingAtFlush };
	}

	/**
	 * A session read from its newest compaction on whose held branch is `tip`: each read of the entries before the cut
	 * waits on its own entry of `reads` (`readStarted` resolves as it starts), and one that settles puts `older`, before
	 * the cut, on the branch.
	 */
	function readingManager() {
		const reads: PromiseWithResolvers<void>[] = [];
		const readStarted = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let loaded = false;
		const manager = {
			getSessionId: () => "s1",
			getLoadedBranch: () => (loaded ? [{ id: "older" }, { id: "tip" }] : [{ id: "tip" }]),
			hasLoadedEntry: (id: string) => id === "tip" || (loaded && id === "older"),
			isHistoryLoaded: () => loaded,
			loadHistory: vi.fn(() => {
				const read = Promise.withResolvers<void>();
				readStarted[reads.length]?.resolve();
				reads.push(read);
				return read.promise.then(() => {
					loaded = true;
				});
			}),
		};
		return { manager, reads, readStarted };
	}

	it("runs the queued compaction once the session is idle", async () => {
		const { ctx, controller, handleCompactCommand } = buildYieldCtx();
		handleCompactCommand.mockResolvedValue("ok");

		await controller.runYieldCompaction();

		expect(handleCompactCommand).toHaveBeenCalledWith(undefined, "soft", expect.any(Function), { origin: "outside" });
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
		const { state, controller, handleCompactCommand } = buildYieldCtx(current => {
			// The prompt bails before the second idle check.
			if (++idleWaits === 2) current.promptSetup = false;
		});
		handleCompactCommand.mockResolvedValue("ok");
		state.promptSetup = true;

		await controller.runYieldCompaction();

		expect(handleCompactCommand).toHaveBeenCalledWith(undefined, "soft", expect.any(Function), { origin: "outside" });
	});

	it("releases held follow-ups when there is nothing to compact", async () => {
		const { ctx, controller, flushCompactionQueue } = buildYieldCtx();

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

	it("compacts a request queued on a session opened from its newest compaction, reading older entries only for a leaf before the cut", async () => {
		using dir = TempDir.createSync("@omp-yield-compaction-partial-");
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		undo();
		const partial = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			const { ctx, controller, handleCompactCommand } = buildYieldCtx();
			handleCompactCommand.mockResolvedValue("ok");
			// Queued at the leaf, which the entries held hold.
			Object.assign(ctx, {
				sessionManager: partial,
				yieldCompaction: { text: "/compact soft", ...conversationPosition(partial), mode: "soft" },
			});

			await controller.runYieldCompaction();

			expect(handleCompactCommand).toHaveBeenCalledTimes(1);
			expect(partial.isHistoryLoaded()).toBe(false);

			// Queued at a request before the cut, on the branch.
			ctx.yieldCompaction = {
				text: "/compact soft",
				sessionId: partial.getSessionId(),
				leafId: fixture.olderRequest,
				mode: "soft",
			};

			await controller.runYieldCompaction();

			expect(handleCompactCommand).toHaveBeenCalledTimes(2);
			expect(ctx.restoreCompactionQueueToEditor).not.toHaveBeenCalled();
			expect(ctx.yieldCompaction).toBeUndefined();
			expect(partial.isHistoryLoaded()).toBe(true);
		} finally {
			await partial.close();
		}
	}, 120_000);

	it("serves the request that replaced one whose read of the older entries failed, returning no queue", async () => {
		const { ctx, controller, handleCompactCommand } = buildYieldCtx();
		handleCompactCommand.mockResolvedValue("ok");
		const { manager, reads, readStarted } = readingManager();
		const showError = vi.fn();
		Object.assign(ctx, {
			sessionManager: manager,
			showError,
			yieldCompaction: { text: "/compact soft", sessionId: "s1", leafId: "older", mode: "soft" },
		});

		const running = controller.runYieldCompaction();
		await readStarted[0]!.promise;
		// Dequeued, and another `/compact` queued at the held leaf, while the read ran.
		ctx.yieldCompaction = {
			text: "/compact the newer one",
			sessionId: "s1",
			leafId: "tip",
			instructions: "the newer one",
		};
		reads[0]!.reject(new Error("disk gone"));
		await running;

		expect(showError).not.toHaveBeenCalled();
		expect(ctx.restoreCompactionQueueToEditor).not.toHaveBeenCalled();
		expect(handleCompactCommand).toHaveBeenCalledTimes(1);
		expect(handleCompactCommand).toHaveBeenCalledWith("the newer one", undefined, expect.any(Function), {
			origin: "outside",
		});
	});

	it("judges the request again after a switch that began while its read of the older entries failed, returning no queue", async () => {
		const { state, ctx, controller, handleCompactCommand } = buildYieldCtx();
		handleCompactCommand.mockResolvedValue("ok");
		const { manager, reads, readStarted } = readingManager();
		const showError = vi.fn();
		Object.assign(ctx, {
			sessionManager: manager,
			showError,
			yieldCompaction: { text: "/compact soft", sessionId: "s1", leafId: "older", mode: "soft" },
		});

		const running = controller.runYieldCompaction();
		await readStarted[0]!.promise;
		state.transitioning = true;
		reads[0]!.reject(new Error("disk gone"));
		// The switch rolls back, and the request is judged again: its read succeeds this time.
		const next = await Promise.race([running.then(() => "settled"), readStarted[1]!.promise.then(() => "read")]);
		if (next === "read") reads[1]!.resolve();
		await running;

		expect(showError).not.toHaveBeenCalled();
		expect(ctx.restoreCompactionQueueToEditor).not.toHaveBeenCalled();
		expect(handleCompactCommand).toHaveBeenCalledWith(undefined, "soft", expect.any(Function), { origin: "outside" });
	});

	it("releases held follow-ups after a compaction started elsewhere ends", async () => {
		const { state, controller, handleCompactCommand, compactingAtFlush } = buildYieldCtx();
		state.compactingChecks = 3;

		await controller.runYieldCompaction();

		expect(handleCompactCommand).not.toHaveBeenCalled();
		expect(compactingAtFlush).toEqual([false]);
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

describe("command message count on a partially resumed session", () => {
	let priorTheme: Theme;

	beforeAll(async () => {
		priorTheme = theme;
		const dark = await getThemeByName("dark");
		if (!dark) throw new Error("Expected dark theme");
		setThemeInstance(dark);
	});

	afterAll(() => {
		setThemeInstance(priorTheme);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function writePartialSession(dir: string, shape: "two-held" | "sparse-suffix" | "off-leaf-older") {
		const storage = new FileSessionStorage();
		const writer = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
		const user = (content: string) => writer.appendMessage({ role: "user", content, timestamp: Date.now() });
		try {
			await writer.ensureOnDisk();
			let rootId = "";
			// Uncarried lines put the cut beyond the tail window without overflowing the resume record.
			for (let index = 0; index < 4; index++) {
				rootId = writer.appendCustomEntry(COMMAND_COUNT_PADDING, { value: "x".repeat(400_000) });
			}
			const olderId = user("older one");
			user("older two");
			if (shape === "off-leaf-older") writer.branch(rootId);
			const cutId = shape === "two-held" ? user("kept first") : writer.appendCustomEntry(COMMAND_COUNT_PADDING, {});
			let heldOffLeafId: string | undefined;
			if (shape === "two-held") {
				heldOffLeafId = writer.appendMessageToBranch(
					{
						role: "toolResult",
						toolCallId: "count-only-result",
						toolName: "read",
						content: [{ type: "text", text: "kept off leaf" }],
						isError: false,
						timestamp: Date.now(),
					},
					cutId,
				);
			}
			await writer.flush();
			const compactionId = writer.appendCompaction("summary", undefined, cutId, 100);
			if (shape !== "two-held") user("only held message");
			await writer.flush();
			const file = writer.getSessionFile();
			if (!file) throw new Error("Expected persisted session file");
			expect(Bun.file(file).size).toBeGreaterThan(2 * SESSION_TAIL_FIRST_WINDOW_BYTES);
			return { file, storage, compactionId, cutId, olderId, heldOffLeafId };
		} finally {
			await writer.close();
		}
	}

	function buildPartialCommandCtx(manager: SessionManager) {
		const compact = vi.fn(async (): Promise<CompactionResult<unknown>> => ({
			summary: "done",
			firstKeptEntryId: "",
			tokensBefore: 0,
		}));
		const handoff = vi.fn(async () => ({ document: "handoff doc" }));
		const { ctx: base, chatContainer, statusContainer } = buildCtx(compact);
		const warnings: string[] = [];
		const errors: string[] = [];
		const ctx = {
			...base,
			session: { compact, handoff, isStreaming: false, isCompacting: false },
			sessionManager: manager,
			clearTransientSessionUi: vi.fn(),
			renderInitialMessages: vi.fn(async () => {}),
			reloadTodos: vi.fn(async () => {}),
			updateEditorBorderColor: vi.fn(),
			maintenanceInterruptKey: () => undefined,
			interruptFromPointer: vi.fn(),
			showWarning: (message: string) => warnings.push(message),
			showError: (message: string) => errors.push(message),
			present: (content: Component | readonly Component[]) => {
				if (Array.isArray(content)) {
					for (const component of content) chatContainer.addChild(component);
				} else {
					chatContainer.addChild(content as Component);
				}
			},
		} as unknown as InteractiveModeContext;
		return { ctx, compact, handoff, warnings, errors, chatContainer, statusContainer };
	}

	const cases = [
		{
			name: "two-held avoids loading even when the second message is off-leaf",
			shape: "two-held",
			loads: false,
			fails: false,
		},
		{ name: "sparse-suffix loads older messages", shape: "sparse-suffix", loads: true, fails: false },
		{ name: "off-leaf-older messages satisfy the journal guard", shape: "off-leaf-older", loads: true, fails: false },
		{
			name: "read-failure refuses the command and reports the cause",
			shape: "sparse-suffix",
			loads: true,
			fails: true,
		},
	] as const;

	for (const command of ["compact", "handoff"] as const) {
		for (const fixture of cases) {
			it(`${command}: ${fixture.name}`, async () => {
				using dir = TempDir.createSync("@omp-command-count-");
				const { file, storage, compactionId, cutId, olderId, heldOffLeafId } = await writePartialSession(
					dir.path(),
					fixture.shape,
				);
				const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
				try {
					expect(manager.isHistoryLoaded()).toBe(false);
					const compaction = manager.getEntry(compactionId);
					if (compaction?.type !== "compaction") throw new Error("Expected stored compaction");
					const record = readResumeRecord(compaction, manager.getSessionId());
					if (!record) throw new Error("Expected readable resume record");
					expect(record.cutEntryId).toBe(cutId);
					expect(record.entryCount).toBe(6);
					expect(record.ids?.count).toBe(6);
					expect(record.carried).toEqual([]);
					expect(Buffer.byteLength(JSON.stringify(record))).toBeLessThanOrEqual(RESUME_RECORD_MAX_BYTES);
					expect(() => manager.getEntry(olderId)).toThrow(SessionHistoryNotLoadedError);
					const held = manager.getLoadedBranch();
					expect(held[0]?.id).toBe(cutId);
					expect(held.filter(entry => entry.type === "message")).toHaveLength(1);
					if (heldOffLeafId) {
						expect(manager.getEntry(heldOffLeafId)?.type).toBe("message");
						expect(held.some(entry => entry.id === heldOffLeafId)).toBe(false);
					}
					const load = vi.spyOn(manager, "loadHistory");
					const chunks = vi.spyOn(storage, "readChunks");
					if (fixture.fails) {
						chunks.mockImplementationOnce(() => {
							throw new Error("prefix read boom");
						});
					}
					const { ctx, compact, handoff, warnings, errors, chatContainer, statusContainer } =
						buildPartialCommandCtx(manager);
					const before = [...chatContainer.render(120)];
					const controller = new CommandController(ctx);

					if (command === "compact") {
						expect(await controller.handleCompactCommand()).toBe(fixture.fails ? "failed" : "ok");
					} else {
						await controller.handleHandoffCommand();
					}

					expect(load.mock.calls).toEqual(
						fixture.loads ? [[`count the messages before the cut for /${command}`]] : [],
					);
					expect(chunks).toHaveBeenCalledTimes(fixture.loads ? 1 : 0);
					expect(manager.isHistoryLoaded()).toBe(fixture.loads && !fixture.fails);
					expect(compact).toHaveBeenCalledTimes(command === "compact" && !fixture.fails ? 1 : 0);
					expect(handoff).toHaveBeenCalledTimes(command === "handoff" && !fixture.fails ? 1 : 0);
					expect(warnings).toEqual([]);
					expect(errors).toEqual(
						fixture.fails ? ["Failed to read the session's older entries: prefix read boom"] : [],
					);
					expect(statusContainer.children).toHaveLength(0);
					if (command === "handoff" && !fixture.fails) {
						expect(Bun.stripANSI(chatContainer.render(120).join("\n"))).toContain("Context handed off");
					} else {
						expect(chatContainer.render(120)).toEqual(before);
					}
					if (fixture.loads && !fixture.fails) {
						expect(manager.getEntries().filter(entry => entry.type === "message")).toHaveLength(3);
						expect(manager.getBranch().filter(entry => entry.type === "message")).toHaveLength(
							fixture.shape === "off-leaf-older" ? 1 : 3,
						);
					}
				} finally {
					await manager.close();
				}
			});
		}
	}
});
