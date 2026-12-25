/**
 * Contract: while the TUI runs, a history-guard failure whose owner has ended (a subagent's, a disposed session's, one
 * no route delivered) shows as an error in the TUI instead of a stderr line under it; once the TUI stops, the earlier
 * sink gets it again. A guard failure a TUI catch keeps from its caller goes to the session's ledger, and a plugin's
 * throw while the TUI stops still leaves the terminal restored before it surfaces.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { RpcSessionSettleWatcher } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-settle";
import {
	cfgMarketplaceAutoUpdate,
	cfgStartupChangelogMode,
	cfgStartupCheckUpdate,
	cfgStartupSetupWizard,
	cfgStartupShowSplash,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { conversationPosition } from "@oh-my-pi/pi-coding-agent/modes/utils/conversation-position";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { BashRunner } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { cfgCompactionEnabled, cfgCompactionMethodOrder } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import type { RouteAnswer, RouteCandidate, RouteRequest } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { cfgRetryEnabled } from "@oh-my-pi/pi-coding-agent/session/settings";
import {
	type FenceAnswerOwner,
	type HistoryGuardFailure,
	HistoryGuardRevokedError,
	reportOrphanedHistoryFailure,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import type { HistoryGuard } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { recordCaughtError, setCaughtErrorRecorder } from "@oh-my-pi/pi-tui/caught-errors";
import { Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TUI } from "@oh-my-pi/pi-tui/tui";
import { getProjectDir, setProjectDir, Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import * as utils from "@oh-my-pi/pi-utils";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { assistantMessage } from "./hindsight-retain-harness";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS,
	HISTORY_FAILURE_LABELS,
	meetHistoryFailure,
	openFromCut,
	openResumedSession,
	PendingWaits,
	writeSessionReadFromItsCut,
} from "./helpers/history-failure";
import { createTestSession, type TestSessionContext } from "./utilities";

let fixtureDir: TempDir;
let fixtureFile: string;

beforeAll(async () => {
	fixtureDir = TempDir.createSync("@omp-tui-history-sink-");
	fixtureFile = await writeSessionReadFromItsCut(fixtureDir.path());
	return () => fixtureDir.remove();
});

describe("the TUI's history-failure sink", () => {
	let tmp: string;
	let originalProject: string;
	let testSession: TestSessionContext | undefined;
	let mode: InteractiveMode | undefined;

	beforeEach(async () => {
		tmp = path.join(os.tmpdir(), `omp-tui-history-sink-${Snowflake.next()}`);
		await fs.mkdir(tmp, { recursive: true });
		originalProject = getProjectDir();
		setProjectDir(tmp);
		spyOn(utils, "getConfigRootDir").mockReturnValue(tmp);
		resetSettingsForTest();
		await initTheme();
		await Settings.init({ inMemory: true, cwd: tmp });
	});

	afterEach(async () => {
		mode?.stop();
		mode = undefined;
		if (testSession) {
			await testSession.cleanup();
			testSession = undefined;
		}
		vi.restoreAllMocks();
		resetSettingsForTest();
		setProjectDir(originalProject);
		AgentStorage.close();
		HistoryStorage.close();
		closeSessionIndex();
		closeModelCache();
		await fs.rm(tmp, { recursive: true, force: true });
	});

	/** A started InteractiveMode over `session`, or over a new test session. */
	async function startMode(session?: AgentSession): Promise<InteractiveMode> {
		if (!session) {
			testSession = await createTestSession();
			session = testSession.session;
		}
		cfgStartupCheckUpdate.override(session.settings, false);
		cfgStartupChangelogMode.override(session.settings, "hidden");
		cfgStartupSetupWizard.override(session.settings, false);
		cfgStartupShowSplash.override(session.settings, false);
		cfgMarketplaceAutoUpdate.override(session.settings, "off");
		const started = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			new Composer({ terminal: new VirtualTerminal(200, 60) }),
		);
		mode = started;
		spyOn(started.statusLine, "watchBranch").mockImplementation(() => {});
		await started.init({ suppressWelcomeIntro: true });
		return started;
	}

	// If this regresses, a failure whose owner ended prints on stderr under the TUI, or reaches no one.
	it.each(HISTORY_FAILURE_KINDS)("shows a %s no route delivered as a TUI error until the TUI stops", async kind => {
		const earlier = captureHistoryFailureSink();
		const opened = await openFromCut(fixtureFile, fixtureDir.path());
		try {
			const started = await startMode();
			const showError = spyOn(started, "showError");
			const shown = meetHistoryFailure(kind, opened);
			opened.manager.flushHistoryFailures();

			expect(showError.mock.calls).toEqual([
				[`Session ${opened.manager.getSessionId()}: ${HISTORY_FAILURE_LABELS[kind]} failed: ${shown.message}`],
			]);
			expect(earlier.reports).toEqual([]);

			started.stop();
			mode = undefined;
			const afterStop = meetHistoryFailure(kind, opened);
			opened.manager.flushHistoryFailures();
			expect(showError).toHaveBeenCalledTimes(1);
			expect(earlier.reports).toEqual([
				{ work: expect.stringContaining(HISTORY_FAILURE_LABELS[kind]), error: afterStop },
			]);
		} finally {
			earlier.restore();
			await opened.manager.close();
		}
	});

	const FAILURES = { fence: SessionHistoryNotLoadedError, revoked: HistoryGuardRevokedError } as const;

	// If this regresses, a guard failure a plugin's autocomplete provider factory throws past the boundary into the
	// TUI's catch, which skips that factory, reaches no one: the TUI installed no recorder for its catches.
	it.each(HISTORY_FAILURE_KINDS)(
		"shows a %s an autocomplete provider factory throws into the TUI's catch",
		async kind => {
			const started = await startMode();
			const showError = spyOn(started, "showError");
			const failure = new FAILURES[kind]("read a plugin provider's history");
			started.addAutocompleteProvider(() => {
				throw failure;
			});
			testSession!.session.sessionManager.flushHistoryFailures();
			expect(showError.mock.calls).toEqual([
				[expect.stringContaining(`a read an extension did not catch failed: ${failure.message}`)],
			]);
		},
	);

	// If this regresses, a guard failure a plugin component's member throws while the TUI rebuilds its transcript after
	// lost output (a raw call past the boundary) reaches no one: the rebuild's catch only shows that it failed.
	it.each(HISTORY_FAILURE_KINDS)("shows a %s the transcript rebuild after lost output meets", async kind => {
		const setOutputLostHandler = spyOn(TUI.prototype, "setOutputLostHandler");
		const started = await startMode();
		const rebuildAfterLostOutput = setOutputLostHandler.mock.calls.at(-1)?.[0];
		const failure = new FAILURES[kind]("rebuild the transcript from history");
		spyOn(started, "rebuildChatFromMessages").mockImplementation(() => {
			throw failure;
		});
		const showError = spyOn(started, "showError");
		// The transcript drew once, so lost output has it rebuilt.
		started.initialChatRendered = true;
		expect(rebuildAfterLostOutput?.()).toBe(false);
		testSession!.session.sessionManager.flushHistoryFailures();
		expect(showError.mock.calls.map(([message]) => message)).toContainEqual(
			expect.stringContaining(`a read an extension did not catch failed: ${failure.message}`),
		);
	});

	// If this regresses, a guard failure an editor's borderColor throws while the TUI stops skips the rest of the stop:
	// the UI keeps the terminal in raw mode, and the stopped TUI keeps the process's orphan sink and caught-error
	// recorder, so a later failure shows on a TUI no one sees.
	it.each(HISTORY_FAILURE_KINDS)(
		"stops the UI and restores the sinks before it throws a %s an editor's borderColor met during stop",
		async kind => {
			const earlier = captureHistoryFailureSink();
			const caught: unknown[] = [];
			const restoreRecorder = setCaughtErrorRecorder(error => caught.push(error));
			try {
				const started = await startMode();
				// The stop colors the next launch's border only for a session whose default model resolves.
				const model = testSession!.session.model!;
				testSession!.session.settings.setModelRole("default", `${model.provider}/${model.id}`);
				spyOn(testSession!.session.modelRegistry, "getAvailable").mockReturnValue([model]);
				const failure = new FAILURES[kind]("color the border from history");
				const coreBorderColor = started.editor.borderColor;
				started.editor.borderColor = () => {
					throw failure;
				};
				const uiStop = spyOn(started.ui, "stop");
				let thrown: unknown;
				try {
					started.stop();
				} catch (error) {
					thrown = error;
				}
				started.editor.borderColor = coreBorderColor;
				expect(thrown).toBe(failure);
				expect(uiStop).toHaveBeenCalledTimes(1);
				const later = new FAILURES[kind]("read after the TUI stopped");
				reportOrphanedHistoryFailure("a read after the stop", later);
				const laterCaught = new Error("a catch after the TUI stopped");
				recordCaughtError(laterCaught);
				expect({ earlier: earlier.reports.map(report => report.error), caught }).toEqual({
					earlier: [later],
					caught: [laterCaught],
				});
			} finally {
				restoreRecorder();
				earlier.restore();
			}
		},
	);

	/** A provider failure the session retries on its own, after 50 ms: the failed run's settle is not terminal. */
	const RETRYABLE: MockResponse = {
		stopReason: "error",
		errorMessage: "503 service unavailable: overloaded_error retry-after-ms=50",
	};

	/**
	 * A session over a copy of the fixture opened from its cut, compaction on with a summary that answers at once, whose
	 * model answers with `before`, then a context overflow. `prompt()` sends a prompt, `run()` starts a run at the core,
	 * as a turn the session starts on its own does, and `resume()` resumes the conversation; each answers once the
	 * overflowed turn's post-turn recovery holds its load of the older history: the recovery compaction's summary route
	 * choice met the fence, and the load waits until the session's manager has closed. With `backgroundJobs`, the session
	 * runs as an agent that owns an async job manager's jobs, and `background()` has a background job's follow-up turn
	 * overflow. `pendingAtClose(name)` answers whether a wait was still pending when the manager's close began: one
	 * `begin()` started, or a call of the session's `waitForIdle` or `settleAsyncWork`, named by where it was made
	 * ("waitForIdle from #armWhenQuiet (idle-maintenance.ts)", "settleAsyncWork from test"). `reported()` counts how
	 * often the fence reached the TUI's error display or the earlier sink.
	 */
	async function promptInRecovery(
		earlier: { reports: { error: unknown }[] },
		before: MockResponse[] = [],
		options: { backgroundJobs?: boolean } = {},
	) {
		spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "automatic summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const copy = path.join(tmp, "resumed.jsonl");
		await Bun.write(copy, Bun.file(fixtureFile));
		let overflowed = false;
		const asyncJobs = options.backgroundJobs ? { agentId: "Main", manager: new AsyncJobManager({}) } : undefined;
		const resumed = await openResumedSession(
			copy,
			tmp,
			[
				...before,
				() => {
					overflowed = true;
					return { stopReason: "error", errorMessage: "prompt is too long: 213462 tokens > 200000 maximum" };
				},
				{ content: ["again"] },
			],
			{ asyncJobs },
		);
		cfgCompactionEnabled.override(resumed.session.settings, true);
		cfgCompactionMethodOrder.override(resumed.session.settings, ["soft"]);
		// Turns after the cut give the compaction something to summarize.
		for (let n = 0; n < 6; n++) {
			resumed.manager.appendMessage({ role: "user", content: `turn ${n} `.repeat(400), timestamp: Date.now() });
			resumed.manager.appendMessage(assistantMessage([{ type: "text", text: `answer ${n} `.repeat(400) }], "stop"));
		}
		let fence: HistoryGuardFailure | undefined;
		const choose = TurnRecovery.prototype.chooseRoute;
		spyOn(TurnRecovery.prototype, "chooseRoute").mockImplementation(async function <T extends RouteCandidate>(
			this: TurnRecovery,
			build: (guard: HistoryGuard) => RouteRequest<T>,
			owner: FenceAnswerOwner,
		) {
			return choose.call<
				TurnRecovery,
				[(guard: HistoryGuard) => RouteRequest<T>, FenceAnswerOwner],
				Promise<RouteAnswer<T>>
			>(
				this,
				guard => {
					if (overflowed && !fence && !resumed.manager.isHistoryLoaded()) {
						fence = meetHistoryFailure("fence", resumed);
						throw fence;
					}
					return build(guard);
				},
				owner,
			);
		});
		const waits = new PendingWaits();
		waits.spy(resumed.session, "waitForIdle");
		waits.spy(resumed.session, "settleAsyncWork");
		const loading = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const load = resumed.manager.loadHistory.bind(resumed.manager);
		spyOn(resumed.manager, "loadHistory").mockImplementation(async reason => {
			if (fence) {
				loading.resolve();
				await closed.promise;
			}
			return load(reason);
		});
		const close = resumed.manager.close.bind(resumed.manager);
		spyOn(resumed.manager, "close").mockImplementation(async () => {
			waits.recordClose();
			try {
				await close();
			} finally {
				closed.resolve();
			}
		});
		const started: Promise<unknown>[] = [];
		const finishes: (() => void)[] = [];
		/** Starts tracking `wait` under `name`; its failure stays out of the test. */
		const begin = (name: string, wait: Promise<unknown>): void => {
			started.push(waits.track(name, wait).catch(() => false));
		};
		return {
			resumed,
			begin,
			prompt: async (): Promise<void> => {
				begin("prompt", resumed.session.prompt("go on"));
				await loading.promise;
			},
			run: async (): Promise<void> => {
				begin("run", resumed.session.agent.prompt("go on"));
				await loading.promise;
			},
			/** Resumes the conversation through `start`, by default the session's own `resume()`. */
			resume: async (start: () => Promise<unknown> = () => resumed.session.resume()): Promise<void> => {
				// A resume reads the conversation the session holds live, as a resumed session loads it.
				resumed.session.agent.replaceMessages(resumed.manager.buildSessionContext().messages);
				begin("resume", start());
				await loading.promise;
			},
			/**
			 * Registers a background job the session owns, runs `start`, and finishes the job once the wait named
			 * `settling` started: the job's delivery then runs a follow-up turn through the yield queue, which
			 * overflows. Answers once that turn's post-turn recovery holds its load. With `stillRunning`, a second owned
			 * job runs until the test ends, through the close and its cancel of the session's jobs, so a settle of
			 * the session's async work still waits for it there.
			 */
			background: async (
				settling: string,
				start: () => void = () => {},
				options: { stillRunning?: boolean } = {},
			): Promise<void> => {
				if (!asyncJobs) throw new Error("Expected a session that owns background jobs");
				const register = (label: string): (() => void) => {
					const finish = Promise.withResolvers<void>();
					finishes.push(finish.resolve);
					asyncJobs.manager.register(
						"bash",
						label,
						async () => {
							await finish.promise;
							return `${label} finished`;
						},
						{ ownerId: asyncJobs.agentId },
					);
					return finish.resolve;
				};
				const finish = register("a background job");
				if (options.stillRunning) register("a longer background job");
				start();
				await waits.reached(settling);
				finish();
				await loading.promise;
			},
			pendingAtClose: (name: string): boolean => waits.pendingAtClose(name),
			reported: (showError: { mock: { calls: unknown[][] } } | undefined): number =>
				earlier.reports.filter(report => report.error === fence).length +
				(showError?.mock.calls.filter(([message]) => String(message).includes(fence!.message)).length ?? 0),
			settled: async (): Promise<void> => {
				closed.resolve();
				for (const finish of finishes) finish();
				await Promise.all(started);
				await resumed.close();
			},
		};
	}

	/** Quits the started TUI as `/quit` and Ctrl+C do, the process's exit stubbed out. */
	async function quit(started: InteractiveMode): Promise<void> {
		spyOn(utils.postmortem, "quit").mockResolvedValue(undefined);
		spyOn(utils.postmortem, "exitProcess").mockImplementation(() => undefined as never);
		started.ui.terminal.drainInput = async () => {};
		await started.shutdown();
		mode = undefined;
	}

	// If this regresses, quitting the TUI while a prompt waits on its turn's post-turn compaction, whose load of the
	// older history is still running, shows that load's fence as an error, though the process ends with the session.
	it("shows no error for the fence of a prompt's post-turn recovery when the TUI quits", async () => {
		const earlier = captureHistoryFailureSink();
		const held = await promptInRecovery(earlier);
		try {
			const started = await startMode(held.resumed.session);
			const showError = spyOn(started, "showError");
			await held.prompt();
			await quit(started);
			expect({ promptWaits: held.pendingAtClose("prompt"), reported: held.reported(showError) }).toEqual({
				promptWaits: true,
				reported: 0,
			});
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, a quit ends every wait on the post-turn recovery, not only the prompts': a wait for idle that
	// still reads the outcome after the close loses the fence of the recovery's load.
	it("reports the fence of a post-turn recovery a wait for idle still waits on when the TUI quits", async () => {
		const earlier = captureHistoryFailureSink();
		const held = await promptInRecovery(earlier);
		try {
			const started = await startMode(held.resumed.session);
			const showError = spyOn(started, "showError");
			await held.prompt();
			void held.resumed.session.waitForIdle().catch(() => {});
			await quit(started);
			expect({
				idleWaits: held.pendingAtClose("waitForIdle from test"),
				reported: held.reported(showError),
			}).toEqual({ idleWaits: true, reported: 1 });
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, a close outside a quitting TUI (an SDK or print host disposing its session) ends the wait of a
	// prompt into the session that still waits on its post-turn recovery, and the fence of the recovery's load is lost.
	it("reports the fence of a post-turn recovery a prompt still waits on when its session is disposed", async () => {
		const earlier = captureHistoryFailureSink();
		const held = await promptInRecovery(earlier);
		try {
			await held.prompt();
			await held.resumed.session.dispose({ drainTimeoutMs: 50 });
			expect({ promptWaits: held.pendingAtClose("prompt"), reported: held.reported(undefined) }).toEqual({
				promptWaits: true,
				reported: 1,
			});
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, the TUI's settle watcher waits for idle as a caller the quit does not end: quitting while a
	// continuation's post-turn compaction it waits through still loads the older history shows that load's fence as an
	// error, though the process ends with the session.
	it("shows no error for the fence of a retried turn's post-turn recovery the settle watcher waits through when the TUI quits", async () => {
		const earlier = captureHistoryFailureSink();
		// The session retries the failed turn on its own: the run's settle is not terminal, so the TUI watches it settle.
		const held = await promptInRecovery(earlier, [RETRYABLE]);
		try {
			cfgRetryEnabled.override(held.resumed.session.settings, true);
			const started = await startMode(held.resumed.session);
			const showError = spyOn(started, "showError");
			const prompt = spyOn(held.resumed.session, "prompt");
			// A run started at the core: no prompt into the session waits on it.
			await held.run();
			const prompts = prompt.mock.calls.length;
			await quit(started);
			expect({
				prompts,
				watcherWaits: held.pendingAtClose("waitForIdle from #finishWhenRunSettles (event-controller.ts)"),
				reported: held.reported(showError),
			}).toEqual({ prompts: 0, watcherWaits: true, reported: 0 });
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, idle maintenance's wait for a quiet session counts as a caller of the recovery it sequences
	// behind: a close while a retried turn's post-turn compaction loads the older history reports that load's fence,
	// though arming its timers reads none of the recovery's answers.
	it("reports no fence of a post-turn recovery only idle maintenance waits through when the session is disposed", async () => {
		const earlier = captureHistoryFailureSink();
		// The retry's settle is not terminal: idle maintenance starts waiting for the session to be quiet.
		const held = await promptInRecovery(earlier, [RETRYABLE]);
		try {
			cfgRetryEnabled.override(held.resumed.session.settings, true);
			held.resumed.session.enableIdleMaintenance();
			// A run started at the core: no prompt into the session waits on it.
			await held.run();
			await held.resumed.session.dispose({ drainTimeoutMs: 50 });
			expect({
				idleMaintenanceWaits: held.pendingAtClose("waitForIdle from #armWhenQuiet (idle-maintenance.ts)"),
				reported: held.reported(undefined),
			}).toEqual({ idleMaintenanceWaits: true, reported: 0 });
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, a host's wait for idle that starts after the host ended its waits counts as a waiter at the
	// close: the sweep runs once, so the fence of a post-turn load still pending at the final flush is reported.
	it("reports no fence of a pending post-turn recovery for a wait for idle the host marks after it ended its waits", async () => {
		const earlier = captureHistoryFailureSink();
		const held = await promptInRecovery(earlier);
		const session = held.resumed.session;
		try {
			// A run started at the core: nothing waits on its recovery until the host's wait below.
			await held.run();
			session.endHostRecoveryWaits();
			void session.waitForIdle({ waiter: "host" }).catch(() => {});
			await session.dispose({ drainTimeoutMs: 50 });
			expect({
				hostWaits: held.pendingAtClose("waitForIdle from test"),
				reported: held.reported(undefined),
			}).toEqual({ hostWaits: true, reported: 0 });
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, a prompt admitted before the host ended its waits, and still in its setup then, takes a wait
	// that counts at the close: its run's post-turn load is pending at the final flush, and its fence is reported.
	it("reports no fence of the pending post-turn recovery of a prompt whose setup outlasted the host's end of its waits", async () => {
		const earlier = captureHistoryFailureSink();
		const held = await promptInRecovery(earlier);
		const session = held.resumed.session;
		// The prompt's setup flushes the idle bash rows before the prompt takes its wait.
		const flushing = Promise.withResolvers<void>();
		const releaseFlush = Promise.withResolvers<void>();
		const flush = BashRunner.prototype.flushPending;
		spyOn(BashRunner.prototype, "flushPending").mockImplementation(async function (this: BashRunner) {
			flushing.resolve();
			await releaseFlush.promise;
			return flush.call(this);
		});
		try {
			const prompting = held.prompt();
			await flushing.promise;
			session.endHostRecoveryWaits();
			releaseFlush.resolve();
			// The admitted prompt goes on: its run overflows and its post-turn load waits for the close.
			await prompting;
			await session.dispose({ drainTimeoutMs: 50 });
			expect({ promptWaits: held.pendingAtClose("prompt"), reported: held.reported(undefined) }).toEqual({
				promptWaits: true,
				reported: 0,
			});
		} finally {
			releaseFlush.resolve();
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, a resume of an answered conversation waits on its directive run's recovery only as the
	// directive prompt, whose wait a quitting host ends: the close then drops the fence of that recovery's load, though
	// the resume, the session's own continue, still waits on it.
	it("reports the fence of the post-turn recovery a resume of an answered conversation waits on when the host quits", async () => {
		const earlier = captureHistoryFailureSink();
		const held = await promptInRecovery(earlier);
		const session = held.resumed.session;
		try {
			// The conversation's last request is answered: the resume sends its directive prompt.
			await held.resume();
			session.endHostRecoveryWaits();
			await session.dispose({ drainTimeoutMs: 50 });
			expect({ resumeWaits: held.pendingAtClose("resume"), reported: held.reported(undefined) }).toEqual({
				resumeWaits: true,
				reported: 1,
			});
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, the TUI's continue (`.` or `c`) waits on its directive run's recovery as a caller the quit does
	// not end: quitting while that run's post-turn load is pending shows the load's fence as an error.
	it("shows no error for the fence of the post-turn recovery a TUI continue waits on when the TUI quits", async () => {
		const earlier = captureHistoryFailureSink();
		const held = await promptInRecovery(earlier);
		try {
			const started = await startMode(held.resumed.session);
			const showError = spyOn(started, "showError");
			// The interactive input loop's submission of a continue, as the TUI sends `.` or `c`.
			await held.resume(() =>
				submitInteractiveInput(started, held.resumed.session, {
					text: ".",
					images: undefined,
					cancelled: false,
					started: true,
					resume: true,
				}),
			);
			await quit(started);
			expect({ continueWaits: held.pendingAtClose("resume"), reported: held.reported(showError) }).toEqual({
				continueWaits: true,
				reported: 0,
			});
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, the TUI's settle watcher settles a background job's async work as a caller the quit does not
	// end: quitting while the job's follow-up turn's post-turn compaction loads the older history shows that load's
	// fence as an error, though the process ends with the session.
	it("shows no error for the fence of a background job's follow-up turn's post-turn recovery the settle watcher settles through when the TUI quits", async () => {
		const earlier = captureHistoryFailureSink();
		const held = await promptInRecovery(earlier, [{ content: ["the job runs in the background"] }], {
			backgroundJobs: true,
		});
		const watcher = "settleAsyncWork from #finishWhenRunSettles (event-controller.ts)";
		try {
			const started = await startMode(held.resumed.session);
			const showError = spyOn(started, "showError");
			// A run started at the core ends while the job runs: its settle is not terminal, so the TUI watches it settle.
			await held.background(watcher, () => held.begin("run", held.resumed.session.agent.prompt("go on")));
			await quit(started);
			expect({ watcherWaits: held.pendingAtClose(watcher), reported: held.reported(showError) }).toEqual({
				watcherWaits: true,
				reported: 0,
			});
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, a `/compact` queued for the next yield settles a background job's async work as a caller the
	// quit does not end: quitting while the job's follow-up turn's post-turn compaction loads the older history shows
	// that load's fence as an error.
	it("shows no error for the fence of a background job's follow-up turn's post-turn recovery a queued compaction settles through when the TUI quits", async () => {
		const earlier = captureHistoryFailureSink();
		const held = await promptInRecovery(earlier, [], { backgroundJobs: true });
		const queued = "settleAsyncWork from #watchYieldCompaction (command-controller.ts)";
		try {
			const started = await startMode(held.resumed.session);
			const showError = spyOn(started, "showError");
			await held.background(queued, () => {
				// `/compact` sent with the follow-up key: it waits for the session to yield.
				started.yieldCompaction = { text: "/compact", ...conversationPosition(held.resumed.manager) };
				started.runYieldCompaction();
			});
			await quit(started);
			expect({ queuedWaits: held.pendingAtClose(queued), reported: held.reported(showError) }).toEqual({
				queuedWaits: true,
				reported: 0,
			});
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, a `/compact` queued for the next yield waits for the session to go idle as a caller the quit
	// does not end: quitting while the running turn's post-turn compaction loads the older history shows that load's
	// fence as an error.
	it("shows no error for the fence of a turn's post-turn recovery a queued compaction waits for idle through when the TUI quits", async () => {
		const earlier = captureHistoryFailureSink();
		// No background work: the queued compaction's watcher never reaches its settle of async work.
		const held = await promptInRecovery(earlier);
		const queued = "waitForIdle from #watchYieldCompaction (command-controller.ts)";
		try {
			const started = await startMode(held.resumed.session);
			const showError = spyOn(started, "showError");
			// A run started at the core: no prompt into the session waits on it.
			const running = held.run();
			// `/compact` sent with the follow-up key while the turn runs: it waits for the session to yield.
			started.yieldCompaction = { text: "/compact", ...conversationPosition(held.resumed.manager) };
			started.runYieldCompaction();
			await running;
			await quit(started);
			expect({ queuedWaits: held.pendingAtClose(queued), reported: held.reported(showError) }).toEqual({
				queuedWaits: true,
				reported: 0,
			});
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, idle maintenance's settlement of a background job's async work counts as a caller of the
	// follow-up turn's recovery: a close while that recovery loads the older history reports its fence, though arming
	// timers reads none of the recovery's answers.
	it("reports no fence of a background job's follow-up turn's post-turn recovery only idle maintenance settles through when the session is disposed", async () => {
		const earlier = captureHistoryFailureSink();
		const held = await promptInRecovery(earlier, [{ content: ["the job runs in the background"] }], {
			backgroundJobs: true,
		});
		const settlement = "settleAsyncWork from waitForSessionSettlement (session-settle.ts)";
		try {
			held.resumed.session.enableIdleMaintenance();
			// The run's end arms idle maintenance, which waits for the job to settle.
			await held.background(settlement, () => held.begin("run", held.resumed.session.agent.prompt("go on")));
			await held.resumed.session.dispose({ drainTimeoutMs: 50 });
			expect({ settlementWaits: held.pendingAtClose(settlement), reported: held.reported(undefined) }).toEqual({
				settlementWaits: true,
				reported: 0,
			});
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, `settleAsyncWork()` waits for the follow-up turns of a background job without counting as
	// their caller: a close while such a turn's recovery loads the older history drops the fence the caller waits on.
	it("reports the fence of a background job's follow-up turn's post-turn recovery a caller's settle of async work waits on when the session is disposed", async () => {
		const earlier = captureHistoryFailureSink();
		const held = await promptInRecovery(earlier, [], { backgroundJobs: true });
		const settle = "settleAsyncWork from test";
		try {
			await held.background(settle, () => held.begin("settle", held.resumed.session.settleAsyncWork()));
			await held.resumed.session.dispose({ drainTimeoutMs: 50 });
			expect({ settleWaits: held.pendingAtClose(settle), reported: held.reported(undefined) }).toEqual({
				settleWaits: true,
				reported: 1,
			});
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, `settleAsyncWork()` holds its wait only once every owned job is done: the follow-up turn of a
	// job that finishes first runs while another job still runs, and a close while that turn's recovery loads the older
	// history drops the fence the caller waits on.
	it("reports the fence of the follow-up turn's post-turn recovery of a job that finished first a caller's settle of async work waits on when the session is disposed", async () => {
		const earlier = captureHistoryFailureSink();
		const held = await promptInRecovery(earlier, [], { backgroundJobs: true });
		const settle = "settleAsyncWork from test";
		try {
			await held.background(settle, () => held.begin("settle", held.resumed.session.settleAsyncWork()), {
				stillRunning: true,
			});
			await held.resumed.session.dispose({ drainTimeoutMs: 50 });
			expect({ settleWaits: held.pendingAtClose(settle), reported: held.reported(undefined) }).toEqual({
				settleWaits: true,
				reported: 1,
			});
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, the TUI's settle watcher holds its settle of async work as a caller the quit does not end: the
	// follow-up turn of a job that finished first, while another job still runs, shows its recovery load's fence as an
	// error when the TUI quits.
	it("shows no error for the fence of the follow-up turn's post-turn recovery of a job that finished first the settle watcher settles through when the TUI quits", async () => {
		const earlier = captureHistoryFailureSink();
		const held = await promptInRecovery(earlier, [{ content: ["the jobs run in the background"] }], {
			backgroundJobs: true,
		});
		const watcher = "settleAsyncWork from #finishWhenRunSettles (event-controller.ts)";
		try {
			const started = await startMode(held.resumed.session);
			const showError = spyOn(started, "showError");
			// A run started at the core ends while the jobs run: the TUI watches its settle.
			await held.background(watcher, () => held.begin("run", held.resumed.session.agent.prompt("go on")), {
				stillRunning: true,
			});
			await quit(started);
			expect({ watcherWaits: held.pendingAtClose(watcher), reported: held.reported(showError) }).toEqual({
				watcherWaits: true,
				reported: 0,
			});
		} finally {
			await held.settled();
			earlier.restore();
		}
	}, 30_000);

	// If this regresses, RPC's settle watcher waits out a background job's follow-up turns as their caller: a close while
	// such a turn's recovery loads the older history reports that load's fence, though the watcher only sequences behind
	// the session's work and writes no outcome of it.
	it.each([
		{
			leg: "its check",
			settle: "settleAsyncWork from waitForSessionSettlement (session-settle.ts)",
			start: (watcher: RpcSessionSettleWatcher): void => {
				watcher.markActive();
				void watcher.check();
			},
		},
		{
			leg: "its re-check of busy background work",
			settle: "settleAsyncWork from #recheckAfter (rpc-session-settle.ts)",
			start: (watcher: RpcSessionSettleWatcher): void => {
				watcher.isSettled();
			},
		},
	])(
		"reports no fence of a background job's follow-up turn's post-turn recovery only RPC's settle watcher waits through in $leg when the session is disposed",
		async ({ settle, start }) => {
			const earlier = captureHistoryFailureSink();
			const held = await promptInRecovery(earlier, [], { backgroundJobs: true });
			const watcher = new RpcSessionSettleWatcher(
				held.resumed.session,
				() => {},
				() => false,
			);
			try {
				await held.background(settle, () => start(watcher));
				await held.resumed.session.dispose({ drainTimeoutMs: 50 });
				expect({ watcherWaits: held.pendingAtClose(settle), reported: held.reported(undefined) }).toEqual({
					watcherWaits: true,
					reported: 0,
				});
			} finally {
				await held.settled();
				earlier.restore();
			}
		},
		30_000,
	);
});
