import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { EphemeralTurnResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IdleMaintenance, type IdleMaintenanceSession } from "@oh-my-pi/pi-coding-agent/session/idle-maintenance";
import {
	deliverHistoryFailure,
	HistoryGuardRevokedError,
	isHistoryFailureReported,
	SessionHistoryNotLoadedError,
	setOrphanedHistoryFailureSink,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * Regression coverage for the `#hasPendingAsyncWake()` gate on the idle
 * compaction pass. `runIdleCompaction()` is the standalone-turn compaction the
 * idle loop fires when the session goes quiet. But a background async job
 * (bash/task) owned by this agent re-wakes the loop when it completes — its
 * result delivery enqueues an async-result follow-up that continues the run.
 * A settle observed while such a job is in flight is a scheduling pause, not a
 * terminal idle: the session is WAITING on the job, so idle compaction must
 * defer, exactly as the todo-reminder and session_stop stop-time passes do.
 *
 * The contract these tests defend:
 * 1. A running job owned by this session's `agentId` (delivery not suppressed)
 *    defers idle compaction: `compact()` is not called.
 * 2. A job owned by a DIFFERENT agent does not defer — it never re-wakes this
 *    loop — so idle compaction proceeds and calls `compact()`. This pins the
 *    owner-scoping so the guard isn't over-broad.
 * 3. The deferral is temporary: once the owned job completes and its delivery
 *    drains, the next `runIdleCompaction()` call reaches `compact()`.
 *
 * The negative assertion in case 1 is only meaningful because the SAME harness
 * WITHOUT the running job DOES reach `compact()` — cases 2 and 3's post-drain
 * call establish that positive path. The harness seeds a multi-turn branch so
 * `prepareCompaction()` returns a non-empty preparation and the context-full
 * body reaches `compact()`.
 *
 * Determinism (rule://red-green-testing, rule://no-retries): jobs are held open
 * with `Promise.withResolvers` gates (no wall-clock sleeps), and `compact()` is
 * spied — no real LLM call. `session.waitForIdle()` drains any deferred
 * post-prompt work the idle pass scheduled before its result is inspected, and
 * `manager.waitForAll()` + `manager.drainDeliveries()` lift the deferral by
 * completing the job and clearing its delivery.
 */
describe("AgentSession idle compaction async-job deferral", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let manager: AsyncJobManager;
	let gates: Array<PromiseWithResolvers<string>>;

	function highUsage(input: number) {
		return {
			input,
			output: 100,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input + 100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
	}

	/** Register a job that stays running until the returned resolver fires. */
	function registerGatedJob(ownerId: string): { resolve: () => void } {
		const gate = Promise.withResolvers<string>();
		gates.push(gate);
		manager.register("bash", `gated job owned by ${ownerId}`, async () => await gate.promise, { ownerId });
		return { resolve: () => gate.resolve("done") };
	}

	/**
	 * Spy on the compaction module's `compact()` so we observe whether the idle
	 * pass reached the summary body without making an LLM call.
	 */
	function mockCompaction() {
		return vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "IDLE-COMPACTED",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
	}

	/**
	 * Seed enough conversational history that `prepareCompaction()` finds a valid
	 * cut point with a non-empty tail to summarize, so context-full idle
	 * compaction reaches `compact()`. `keepRecentTokens` is pinned to 1 (below) so
	 * the cut keeps only the newest turn and everything earlier is summarized.
	 */
	function seedBranch(): void {
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "first user turn" }],
			timestamp: Date.now(),
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "first assistant turn ".repeat(200) }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: highUsage(50_000),
			timestamp: Date.now(),
		});
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "second user turn" }],
			timestamp: Date.now(),
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "second assistant turn ".repeat(200) }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: highUsage(60_000),
			timestamp: Date.now(),
		});
	}

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-idle-compaction-async-wake-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		manager = new AsyncJobManager({ onJobComplete: async () => {} });
		gates = [];

		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");

		seedBranch();

		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});

		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.methodOrder": ["soft"],
				"compaction.enabled": true,
				"compaction.autoContinue": true,
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
			}),
			modelRegistry,
			agentId: "Main",
			asyncJobManager: manager,
		});
	});

	afterEach(async () => {
		// Unblock any still-gated job body so the manager can settle promptly.
		for (const gate of gates) gate.resolve("done");
		await session.dispose();
		manager.cancelAll();
		await manager.dispose();
		authStorage.close();
		try {
			await tempDir.remove();
		} catch {}
		vi.restoreAllMocks();
	});

	it("defers idle compaction while an owned async job is running", async () => {
		const compactSpy = mockCompaction();
		registerGatedJob("Main");

		await session.runIdleCompaction();
		await session.waitForIdle();

		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("does not defer for a running job owned by a different agent", async () => {
		const compactSpy = mockCompaction();
		registerGatedJob("OtherAgent");

		await session.runIdleCompaction();
		await session.waitForIdle();

		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("lifts the deferral once the owned job completes and its delivery drains", async () => {
		const compactSpy = mockCompaction();
		const job = registerGatedJob("Main");

		// While the owned job runs, the idle pass stays deferred.
		await session.runIdleCompaction();
		await session.waitForIdle();
		expect(compactSpy).not.toHaveBeenCalled();

		// Complete the job and fully settle its delivery generation: waiting for
		// the owner job, draining the queued result, AND letting the injected
		// async-result follow-up flush off the yield queue. `settleAsyncWork()` is
		// the session's own one-generation settle — it clears all three legs of
		// `#hasPendingAsyncWake()` (running job, pending delivery, queued
		// follow-up), so nothing is left to re-wake the loop and the deferral lifts.
		job.resolve();
		await session.settleAsyncWork();

		await session.runIdleCompaction();
		await session.waitForIdle();
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});
});

describe("idle maintenance history failures", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	/** Idle maintenance over a settled session whose turn ended with a generated reply, its timers fake. */
	function idleOver(members: Partial<IdleMaintenanceSession>, settings: Record<string, unknown>) {
		vi.useFakeTimers();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const reply = {
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "done" }],
			api: "anthropic-messages" as const,
			provider: "anthropic",
			model: model.id,
			stopReason: "stop" as const,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 1,
		};
		const notices: { level: string; message: string; source?: string; cause?: unknown }[] = [];
		let listener: ((event: { type: string; messages?: unknown[] }) => void) | undefined;
		const session = {
			settings: Settings.isolated(settings),
			sessionManager: { recordRecap: vi.fn(), getSessionName: () => undefined },
			isCompacting: false,
			isSessionTransitioning: false,
			isStreaming: false,
			hasAdmittedSubmission: false,
			queuedMessageCount: 0,
			isDisposed: false,
			model,
			messages: [reply],
			promptCacheEntry: undefined,
			subscribe: (next: typeof listener) => {
				listener = next;
				return () => {};
			},
			waitForIdle: async () => {},
			waitForAdmittedSubmissions: async () => {},
			hasPendingAsyncWork: () => false,
			settleAsyncWork: async () => {},
			getContextUsage: () => ({ tokens: 10 }),
			getGoalModeState: () => undefined,
			getTodoPhases: () => [],
			startIdleCompaction: async () => {},
			runEphemeralTurn: async () => ({ replyText: "" }),
			emitNotice: (level: string, message: string, source?: string, cause?: unknown) =>
				notices.push({ level, message, source, cause }),
			...members,
		} as unknown as IdleMaintenanceSession;
		const maintenance = new IdleMaintenance(session, {});
		listener?.({ type: "agent_end", messages: [reply] });
		return { maintenance, notices, session };
	}

	async function settle(): Promise<void> {
		for (let turn = 0; turn < 20; turn++) await Promise.resolve();
	}

	const failures = [
		["a fence met outside its counted guard", () => new SessionHistoryNotLoadedError("read idle history")],
		["an ended history guard", () => new HistoryGuardRevokedError("read idle history")],
	] as const;

	// If this regresses, idle compaction's fence or ended guard reaches only a warning in the log.
	it.each(failures)("reports %s from idle compaction while the session lives", async (_name, failure) => {
		const error = failure();
		const { maintenance, notices } = idleOver(
			{ startIdleCompaction: async () => Promise.reject(error) },
			{
				"recap.enabled": false,
				"compaction.idleEnabled": true,
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": 60,
			},
		);
		try {
			await settle();
			vi.advanceTimersByTime(60_000);
			await settle();
			expect(notices).toEqual([
				{ level: "error", message: `Idle compaction failed: ${error.message}`, source: "session", cause: error },
			]);
			// The host that shows the notice marks it delivered; emitting it marks nothing.
			expect(isHistoryFailureReported(error)).toBeFalse();
		} finally {
			maintenance.dispose();
		}
	});

	// If this regresses, an idle recap's fence or ended guard reaches only a debug log.
	it.each(failures)("reports %s from the idle recap while the session lives", async (_name, failure) => {
		const error = failure();
		const { maintenance, notices } = idleOver(
			{ runEphemeralTurn: async () => Promise.reject(error) },
			{ "recap.enabled": true, "recap.idleSeconds": 1, "compaction.idleEnabled": false },
		);
		try {
			await settle();
			vi.advanceTimersByTime(1_000);
			await settle();
			expect(notices).toEqual([
				{ level: "error", message: `Idle recap failed: ${error.message}`, source: "session", cause: error },
			]);
			expect(isHistoryFailureReported(error)).toBeFalse();
		} finally {
			maintenance.dispose();
		}
	});

	// If this regresses, a recap cancelled by new activity is shown as a failure.
	it("keeps a cancelled idle recap silent", async () => {
		const idle = idleOver(
			{
				runEphemeralTurn: async ({ signal }) => {
					idle.maintenance.invalidate();
					throw signal?.reason ?? new DOMException("cancelled", "AbortError");
				},
			},
			{ "recap.enabled": true, "recap.idleSeconds": 1, "compaction.idleEnabled": false },
		);
		try {
			await settle();
			vi.advanceTimersByTime(1_000);
			await settle();
			expect(idle.notices).toEqual([]);
		} finally {
			idle.maintenance.dispose();
		}
	});

	const recapSettings = { "recap.enabled": true, "recap.idleSeconds": 1, "compaction.idleEnabled": false };

	/** Collects what reaches the process's sink for guard failures whose owner ended, until `restore`. */
	function orphanedFailures() {
		const reports: Array<[string, Error]> = [];
		const restore = setOrphanedHistoryFailureSink((work, error) => reports.push([work, error]));
		return { reports, restore };
	}

	// If this regresses, a recap's fence or ended guard that settles once its owner has ended reaches nobody.
	describe.each([
		["the controller is disposed", (maintenance: IdleMaintenance) => maintenance.dispose()],
		[
			"the session's disposal begins",
			(_maintenance: IdleMaintenance, session: IdleMaintenanceSession) =>
				Object.assign(session, { isDisposed: true }),
		],
	] as const)("after %s", (_when, end) => {
		it.each(failures)("sends %s from the idle recap to the process sink only", async (_name, failure) => {
			const error = failure();
			const turn = Promise.withResolvers<EphemeralTurnResult>();
			const idle = idleOver({ runEphemeralTurn: () => turn.promise }, recapSettings);
			const orphaned = orphanedFailures();
			try {
				await settle();
				vi.advanceTimersByTime(1_000);
				await settle();
				end(idle.maintenance, idle.session);
				turn.reject(error);
				await settle();
				expect({ notices: idle.notices, orphaned: orphaned.reports }).toEqual({
					notices: [],
					orphaned: [["Idle recap", error]],
				});
			} finally {
				orphaned.restore();
				idle.maintenance.dispose();
			}
		});

		// If this regresses, a failure a route already delivered is sent to the sink again once the owner has ended.
		it.each(failures)(
			"does not send %s from the idle recap again once a route delivered it",
			async (_name, failure) => {
				const error = failure();
				deliverHistoryFailure(error, () => true);
				const turn = Promise.withResolvers<EphemeralTurnResult>();
				const idle = idleOver({ runEphemeralTurn: () => turn.promise }, recapSettings);
				const orphaned = orphanedFailures();
				try {
					await settle();
					vi.advanceTimersByTime(1_000);
					await settle();
					end(idle.maintenance, idle.session);
					turn.reject(error);
					await settle();
					expect({ notices: idle.notices, orphaned: orphaned.reports }).toEqual({ notices: [], orphaned: [] });
				} finally {
					orphaned.restore();
					idle.maintenance.dispose();
				}
			},
		);
	});

	// If this regresses, a recap that disposal cancelled is reported as a failure.
	it("keeps an idle recap that disposal aborted silent", async () => {
		let signal: AbortSignal | undefined;
		const turn = Promise.withResolvers<EphemeralTurnResult>();
		const idle = idleOver(
			{
				runEphemeralTurn: options => {
					signal = options.signal;
					return turn.promise;
				},
			},
			recapSettings,
		);
		const orphaned = orphanedFailures();
		try {
			await settle();
			vi.advanceTimersByTime(1_000);
			await settle();
			idle.maintenance.dispose();
			expect(signal?.aborted).toBeTrue();
			turn.reject(signal?.reason);
			await settle();
			expect({ notices: idle.notices, orphaned: orphaned.reports }).toEqual({ notices: [], orphaned: [] });
		} finally {
			orphaned.restore();
			idle.maintenance.dispose();
		}
	});
});
