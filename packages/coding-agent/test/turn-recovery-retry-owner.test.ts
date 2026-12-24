import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { type ReplyReceipt, TaskRun } from "@oh-my-pi/pi-coding-agent/session/task-run";
import {
	type RecoveryCompactionResult,
	TurnRecovery,
	type TurnRecoveryHost,
} from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import * as piUtils from "@oh-my-pi/pi-utils";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

type ScheduledContinue = Parameters<TurnRecoveryHost["scheduleAgentContinue"]>[0];

const TRANSIENT = "503 service unavailable: overloaded_error";

function reply(model: Model, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "Served." }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

describe("TurnRecovery retry ownership", () => {
	const primary = getBundledModel("anthropic", "claude-sonnet-4-5");
	const fallback = getBundledModel("openai", "gpt-4o-mini");
	const nextFallback = getBundledModel("openai", "gpt-4o");
	if (!primary || !fallback || !nextFallback) throw new Error("Expected bundled test models");

	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-turn-recovery-retry-owner-");
		authStorage = await AuthStorage.create(tempDir.join("testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: Settings.isolated() });
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	/**
	 * A recovery over a model of the session's task bookkeeping: the current task, the run whose replies arrive now
	 * (bound to its task and that task's retry episode when it starts), and the receipt each reply carries back. The
	 * host records events and scheduled continuations, with hooks that can hold its awaits.
	 */
	function createRecovery() {
		const settings = Settings.isolated({
			"retry.baseDelayMs": 1,
			"retry.maxRetries": 3,
			"retry.modelFallback": false,
			"retry.fallbackNotice": true,
		});
		const router = new ModelRouter({ registry: modelRegistry, settings });
		vi.spyOn(router, "recordFailure").mockImplementation(() => 0);
		const live = { model: primary as Model, task: new TaskRun(1, "prompt"), tasks: 1 };
		let run: { task: TaskRun; episode: number } | undefined;
		const receipts = new Map<AssistantMessage, ReplyReceipt>();
		const agentState = { messages: [] as AgentMessage[] };
		const events: AgentSessionEvent[] = [];
		const scheduled: ScheduledContinue[] = [];
		const listeners: Array<(event: AgentSessionEvent) => void> = [];
		const hooks: {
			onEvent?: (event: AgentSessionEvent) => Promise<void>;
			onNotice?: () => Promise<void>;
			onPersist?: (message: AgentMessage) => Promise<void>;
		} = {};
		const host: TurnRecoveryHost = {
			agent: {
				state: agentState,
				replaceMessages(messages: AgentMessage[]) {
					agentState.messages = messages;
				},
			} as never,
			sessionManager: {
				getLastModelChangeRole: () => undefined,
				getBranch: () => [],
				getBranchView: () => [],
				getSessionId: () => "test-session",
			} as never,
			persistedAssistantEntryId: () => undefined,
			settings,
			modelRegistry,
			configWarnings: [],
			model: () => live.model,
			requestedModel: () => primary,
			modelRouter: () => router,
			contextFitsModel: () => true,
			getContextUsage: () => undefined,
			textOutputCommitted: () => true,
			thinkingLevel: () => undefined,
			configuredThinkingLevel: () => undefined,
			setThinkingLevel: () => {},
			thinkingLevelCeiling: () => undefined,
			isDisposed: () => false,
			isStreaming: () => false,
			isCompacting: () => false,
			streamingEditAbortTriggered: () => false,
			promptGeneration: () => 0,
			promptSequence: () => 0,
			currentTask: () => live.task,
			runTask: () => run?.task ?? live.task,
			receiptOf: message => receipts.get(message),
			sessionId: () => "test-session",
			emitSessionEvent: async event => {
				events.push(event);
				for (const listener of listeners) listener(event);
				await hooks.onEvent?.(event);
			},
			queueHiddenNextTurnMessage: async () => {
				await hooks.onNotice?.();
			},
			scheduleAgentContinue: options => {
				scheduled.push(options);
			},
			waitForSessionMessagePersistence: async message => {
				await hooks.onPersist?.(message);
			},
			appendSessionMessage: () => {},
			sessionMessageAlreadyPersisted: () => false,
			resolveActiveEditMode: () => "hashline",
			syncAfterModelChange: async () => {},
			resetCurrentResponsesProviderSession: () => {},
			maybeAutoRedeemReset: async () => ({ restored: false }),
			runAutoCompaction: async () => ({ continuationScheduled: false }) as RecoveryCompactionResult,
			shakeForRequestBodyReadTimeout: async () => false,
			withBashBranchTransition: <T>(operation: () => T): T => operation(),
		};
		const recovery = new TurnRecovery(host);
		const ofType = <T extends AgentSessionEvent["type"]>(type: T) =>
			events.filter((event): event is Extract<AgentSessionEvent, { type: T }> => event.type === type);
		/** Resolves at the next event of `type`; fails after five seconds without one. */
		function untilEvent(type: AgentSessionEvent["type"]): Promise<void> {
			const { promise, resolve } = Promise.withResolvers<void>();
			listeners.push(event => {
				if (event.type === type) resolve();
			});
			return withTimeout(promise, 5_000, `No ${type} event`);
		}
		/** A run of the current task starts: its replies go out under the task's retry episode of this moment. */
		function startRun(): void {
			run = { task: live.task, episode: live.task.retry.id };
		}
		/** A run started earlier, bound to `task` under its retry episode numbered `episode`, delivers replies now. */
		function resumeRun(task: TaskRun, episode: number): void {
			run = { task, episode };
		}
		/** A reply of the run in flight arrives, ahead of anything settling it. */
		function arrive(message: AssistantMessage): ReplyReceipt {
			const binding = run ?? { task: live.task, episode: live.task.retry.id };
			const receipt = binding.task.receive(message, binding.episode);
			receipts.set(message, receipt);
			return receipt;
		}
		/** A reply finished settling. */
		async function settled(receipt: ReplyReceipt): Promise<void> {
			receipt.task.settling.delete(receipt);
			await recovery.onReceiptSettled(receipt.task);
		}
		/** A run fails on the live model and the policy retries it; returns the retry's scheduled continuation. */
		async function failAndRetry(): Promise<ScheduledContinue> {
			startRun();
			const failed = reply(live.model, { content: [], stopReason: "error", errorMessage: TRANSIENT });
			const receipt = arrive(failed);
			expect(await recovery.handleRetryableError(failed)).toBe(true);
			await settled(receipt);
			const retry = scheduled.at(-1);
			if (retry?.source !== "automatic-retry") throw new Error("Expected a scheduled automatic retry");
			return retry;
		}
		/** A run answers on the live model, and its answer settles. */
		async function answer(): Promise<void> {
			startRun();
			const served = reply(live.model);
			const receipt = arrive(served);
			await recovery.onAssistantSettledSuccessfully(served);
			await settled(receipt);
		}
		/** Admits a new task in the live one's place. */
		function newTask(): TaskRun {
			live.task = new TaskRun(++live.tasks, "prompt", { previous: live.task });
			return live.task;
		}
		return {
			recovery,
			live,
			hooks,
			ofType,
			untilEvent,
			startRun,
			resumeRun,
			arrive,
			settled,
			failAndRetry,
			answer,
			newTask,
			scheduled,
		};
	}

	it("does not settle a retry with a reply sent before the request whose failure it retries", async () => {
		const { recovery, live, ofType, startRun, arrive, settled, answer } = createRecovery();
		// A reply that called a tool arrives; its settlement is held while the next request fails.
		startRun();
		const early = reply(live.model, { content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }] });
		const earlyReceipt = arrive(early);
		const failed = reply(live.model, { content: [], stopReason: "error", errorMessage: TRANSIENT });
		const failedReceipt = arrive(failed);
		expect(await recovery.handleRetryableError(failed)).toBe(true);
		await settled(failedReceipt);

		await recovery.onAssistantSettledSuccessfully(early);
		await settled(earlyReceipt);
		expect({ attempt: recovery.attempt, ends: ofType("auto_retry_end") }).toEqual({ attempt: 1, ends: [] });

		await answer();
		expect(ofType("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
	});

	it("does not settle a retry with a reply sent under an earlier retry of its task", async () => {
		const { recovery, live, ofType, startRun, resumeRun, arrive, failAndRetry, answer } = createRecovery();
		await failAndRetry();
		// The retry's run starts under the first episode; the episode then ends before its reply arrives.
		startRun();
		const firstEpisode = live.task.retry.id;
		await recovery.closeEpisode(live.task);
		expect(ofType("auto_retry_end")).toMatchObject([{ success: false, attempt: 1, finalError: "Retry cancelled" }]);
		// A later failure of the same task begins a second episode.
		await failAndRetry();
		// The first episode's reply arrives only now, after the second episode's failure.
		resumeRun(live.task, firstEpisode);
		const late = reply(live.model);
		arrive(late);
		await recovery.onAssistantSettledSuccessfully(late);
		expect({ attempt: recovery.attempt, ends: ofType("auto_retry_end").length }).toEqual({ attempt: 1, ends: 1 });

		await answer();
		expect(ofType("auto_retry_end")).toMatchObject([{ success: false }, { success: true, attempt: 1 }]);
	});

	it("does not let an older failure of its task advance a retry a newer failure armed", async () => {
		const { recovery, live, ofType, startRun, arrive } = createRecovery();
		startRun();
		const older = reply(live.model, { content: [], stopReason: "error", errorMessage: TRANSIENT });
		arrive(older);
		// A newer run of the same task fails, and its failure arms the retry first.
		startRun();
		const newer = reply(live.model, { content: [], stopReason: "error", errorMessage: TRANSIENT });
		arrive(newer);
		expect(await recovery.handleRetryableError(newer)).toBe(true);

		expect(await recovery.handleRetryableError(older)).toBe(false);
		expect({ attempt: recovery.attempt, starts: ofType("auto_retry_start").map(event => event.attempt) }).toEqual({
			attempt: 1,
			starts: [1],
		});
	});

	it("keeps no earlier task reachable from the current task once it runs, and hands back a released admission", () => {
		const reachable = (task: TaskRun): number[] => {
			const ids: number[] = [];
			for (let at: TaskRun | undefined = task; at; at = at.previous) ids.push(at.id);
			return ids;
		};
		const first = new TaskRun(1, "prompt");
		first.dispatch();
		const second = new TaskRun(2, "prompt", { previous: first });
		const third = new TaskRun(3, "wake", { previous: second });
		// The third task's admission ends without a run: the session goes back to the second.
		expect(third.release()).toBe(second);
		const superseded = second.dispatch();
		for (const task of superseded) task.close();
		expect({
			superseded: superseded.map(task => task.id),
			fromSecond: reachable(second),
			fromThird: reachable(third),
		}).toEqual({ superseded: [1], fromSecond: [2], fromThird: [3] });
	});

	it("announces no retry whose task a stop ended while the attempt was being recorded", async () => {
		const { recovery, live, hooks, ofType, startRun, arrive } = createRecovery();
		startRun();
		const failed = reply(live.model, { content: [], stopReason: "error", errorMessage: TRANSIENT });
		arrive(failed);
		const recording = Promise.withResolvers<void>();
		const releaseRecording = Promise.withResolvers<void>();
		hooks.onPersist = async message => {
			if (message !== failed || recovery.attempt === 0) return;
			recording.resolve();
			await releaseRecording.promise;
		};
		const handling = recovery.handleRetryableError(failed);
		await withTimeout(recording.promise, 5_000, "The attempt was not recorded");
		// The stop lands after the attempt began and before it was announced.
		const task = live.task;
		task.revocations.add("stop");
		await recovery.stopTask(task, { cutOff: false, keepOpen: false });
		releaseRecording.resolve();
		expect(await handling).toBe(false);
		expect(ofType("auto_retry_start")).toEqual([]);
	});

	it("retries a live task's failure while a stop of an earlier task is still ending", async () => {
		const { recovery, live, ofType, newTask } = createRecovery();
		// An earlier task was stopped; its stop has not finished ending it.
		const stopped = live.task;
		stopped.revocations.add("stop");
		const current = newTask();
		const failed = reply(live.model, { content: [], stopReason: "error", errorMessage: TRANSIENT });
		current.receive(failed, current.retry.id);
		expect(await recovery.handleRetryableError(failed)).toBe(true);
		expect(ofType("auto_retry_start").map(event => event.attempt)).toEqual([1]);
	});

	it("edits and schedules nothing for a retry whose task closed after its wait's timer fired", async () => {
		const { recovery, live, ofType, startRun, arrive, scheduled } = createRecovery();
		// The wait's timer has fired: the wait ends whatever its signal says from here.
		const waiting = Promise.withResolvers<void>();
		const timerFired = Promise.withResolvers<void>();
		vi.spyOn(piUtils, "sleepLong").mockImplementation(async () => {
			waiting.resolve();
			await timerFired.promise;
		});
		startRun();
		const failed = reply(live.model, { content: [], stopReason: "error", errorMessage: TRANSIENT });
		arrive(failed);
		const handling = recovery.handleRetryableError(failed);
		await withTimeout(waiting.promise, 5_000, "The retry did not wait");
		const scheduledBefore = scheduled.length;
		// A newer task closes this one before the woken wait resumes.
		const task = live.task;
		task.close();
		await recovery.closeEpisode(task);
		timerFired.resolve();
		expect(await handling).toBe(false);
		expect({
			scheduled: scheduled.slice(scheduledBefore).map(continuation => continuation.source),
			ends: ofType("auto_retry_end"),
		}).toEqual({
			scheduled: [],
			ends: [{ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" }],
		});
	});

	it("does not settle a task's retry with another task's reply", async () => {
		const { recovery, live, ofType, startRun, arrive, failAndRetry, newTask } = createRecovery();
		const first = live.task;
		await failAndRetry();
		// A new task starts; the first task's retry is still open.
		newTask();
		startRun();
		const other = reply(live.model);
		arrive(other);
		await recovery.onAssistantSettledSuccessfully(other);
		expect({ firstAttempt: first.retry.attempt, ends: ofType("auto_retry_end") }).toEqual({
			firstAttempt: 1,
			ends: [],
		});
	});

	it("does not continue a scheduled retry once its task is stopped or closed", async () => {
		const { live, failAndRetry } = createRecovery();
		const retry = await failAndRetry();
		expect(retry.shouldContinue?.()).toBe(true);

		live.task.revocations.add("stop");

		expect(retry.shouldContinue?.()).toBe(false);
		expect(live.task.retry.attempt).toBe(1);
	});

	it("closes the retry when its scheduled continuation is skipped without an abort", async () => {
		const { recovery, ofType, untilEvent, failAndRetry } = createRecovery();
		const retry = await failAndRetry();
		const retryEnded = untilEvent("auto_retry_end");

		// The session skips the continuation, for example while compaction rewrites history.
		retry.onSkip?.();
		await retryEnded;

		expect(recovery.attempt).toBe(0);
		expect(ofType("auto_retry_end")).toMatchObject([
			{ success: false, attempt: 1, finalError: expect.stringContaining("Scheduled retry was skipped") },
		]);
	});

	it("ends the retry as cancelled when its task closes", async () => {
		const { recovery, live, ofType, failAndRetry } = createRecovery();
		const retry = await failAndRetry();

		const task = live.task;
		task.close();
		await recovery.closeEpisode(task);
		expect(retry.shouldContinue?.()).toBe(false);
		retry.onSkip?.();

		expect(task.retry.attempt).toBe(0);
		expect(ofType("auto_retry_end")).toEqual([
			{ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" },
		]);
	});

	it("leaves a retry whose reply is still settling to that reply when its task closes", async () => {
		const { recovery, live, ofType, startRun, arrive, settled, failAndRetry } = createRecovery();
		await failAndRetry();
		startRun();
		const retried = reply(live.model);
		const receipt = arrive(retried);
		// The task closes while the retry's answer still settles: the answer closes the retry, once.
		await recovery.closeEpisode(live.task);
		expect(ofType("auto_retry_end")).toEqual([]);
		await recovery.onAssistantSettledSuccessfully(retried);
		await settled(receipt);
		expect(ofType("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
	});

	it.each(["answers", "fails", "fails and ends before its failure is handled", "ends without a reply"] as const)(
		"lets the prompt automatic compaction opened settle the retry it took over when that prompt %s",
		async outcome => {
			const { recovery, live, ofType, untilEvent, startRun, arrive, settled, failAndRetry, answer } =
				createRecovery();
			const task = live.task;
			const retry = await failAndRetry();
			// Automatic compaction opens a prompt that goes on with the turn; the scheduled retry stands down.
			const replacement = recovery.adoptReplacement(task);
			expect(retry.shouldContinue?.()).toBe(false);
			retry.onSkip?.();
			expect(recovery.attempt).toBe(1);
			expect(ofType("auto_retry_end")).toEqual([]);

			if (outcome === "answers") {
				await answer();
				expect(ofType("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
			} else if (outcome === "fails") {
				await failAndRetry();
				expect(ofType("auto_retry_start").map(event => event.attempt)).toEqual([1, 2]);
				expect(ofType("auto_retry_end")).toEqual([]);
			} else if (outcome === "fails and ends before its failure is handled") {
				// The failed reply arrives at once; the retry policy sees it only after the prompt ended.
				startRun();
				const failed = reply(live.model, { content: [], stopReason: "error", errorMessage: TRANSIENT });
				const receipt = arrive(failed);
				await recovery.onReplacementEnded(task, replacement);
				expect(recovery.attempt).toBe(1);
				expect(await recovery.handleRetryableError(failed)).toBe(true);
				await settled(receipt);
				expect(ofType("auto_retry_start").map(event => event.attempt)).toEqual([1, 2]);
				expect(ofType("auto_retry_end")).toEqual([]);
			} else {
				const retryEnded = untilEvent("auto_retry_end");
				await recovery.onReplacementEnded(task, replacement);
				await retryEnded;
				expect(ofType("auto_retry_end")).toMatchObject([
					{ success: false, attempt: 1, finalError: expect.stringContaining("ended without a reply") },
				]);
			}
			await recovery.onReplacementEnded(task, replacement);
			expect(ofType("auto_retry_end")).toHaveLength(
				outcome === "answers" || outcome === "ends without a reply" ? 1 : 0,
			);
		},
	);

	it("keeps a taken-over retry when its own continuation is skipped after the replacement ended and before the replacement's failure is handled", async () => {
		const { recovery, live, ofType, startRun, arrive, settled, failAndRetry } = createRecovery();
		const task = live.task;
		const retry = await failAndRetry();
		const replacement = recovery.adoptReplacement(task);
		// The replacement's request fails and the prompt ends; the retry policy has not seen the failure yet.
		startRun();
		const failed = reply(live.model, { content: [], stopReason: "error", errorMessage: TRANSIENT });
		const receipt = arrive(failed);
		await recovery.onReplacementEnded(task, replacement);
		// The retry's own scheduled continuation is skipped only now.
		expect(retry.shouldContinue?.()).toBe(false);
		retry.onSkip?.();
		expect(recovery.attempt).toBe(1);
		expect(ofType("auto_retry_end")).toEqual([]);

		expect(await recovery.handleRetryableError(failed)).toBe(true);
		await settled(receipt);
		expect(ofType("auto_retry_start").map(event => event.attempt)).toEqual([1, 2]);
		expect(ofType("auto_retry_end")).toEqual([]);
	});

	it("leaves a taken-over retry to the retry's own reply when the replacement ends while that reply settles", async () => {
		const { recovery, live, ofType, startRun, arrive, settled, failAndRetry } = createRecovery();
		const task = live.task;
		await failAndRetry();
		// The retry's own reply has arrived, and its settlement is still running when compaction opens a prompt.
		startRun();
		const retried = reply(live.model);
		const receipt = arrive(retried);
		const replacement = recovery.adoptReplacement(task);

		await recovery.onReplacementEnded(task, replacement);
		expect(recovery.attempt).toBe(1);
		await recovery.onAssistantSettledSuccessfully(retried);
		await settled(receipt);

		expect(ofType("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
	});

	it("fails a retry whose continuation failed locally only once no reply that could settle it still settles", async () => {
		const { recovery, live, ofType, startRun, arrive, settled, failAndRetry } = createRecovery();
		const retry = await failAndRetry();
		retry.onClaim?.();
		startRun();
		const retried = reply(live.model, { content: [], stopReason: "error", errorMessage: TRANSIENT });
		const receipt = arrive(retried);
		// The continuation reports a local failure while its run's failed reply is still being handled.
		retry.onError?.(new Error("The retry's run threw after its request"));
		await Promise.resolve();
		expect({ attempt: recovery.attempt, ends: ofType("auto_retry_end") }).toEqual({ attempt: 1, ends: [] });
		// The failure is handled: the policy retries it, which supersedes the local failure.
		expect(await recovery.handleRetryableError(retried)).toBe(true);
		await settled(receipt);
		expect({
			starts: ofType("auto_retry_start").map(event => event.attempt),
			ends: ofType("auto_retry_end"),
		}).toEqual({ starts: [1, 2], ends: [] });
	});

	it("keeps each task's result its own", async () => {
		const { live, startRun, arrive, newTask } = createRecovery();
		const first = live.task;
		startRun();
		const failed = reply(live.model, { content: [], stopReason: "error", errorMessage: TRANSIENT });
		arrive(failed);
		const second = newTask();
		first.close();
		expect({ first: first.result.outcome, second: second.result.outcome }).toEqual({
			first: failed,
			second: undefined,
		});
		// The first task's run in flight at its close ends with an aborted reply: the first task's outcome, not the second's.
		const aborted = reply(live.model, { content: [], stopReason: "aborted" });
		arrive(aborted);
		expect({ first: first.result.outcome, second: second.result.outcome }).toEqual({
			first: aborted,
			second: undefined,
		});
	});

	it("does not let a scheduled retry run after its retry closed", async () => {
		const { recovery, ofType, failAndRetry, answer } = createRecovery();
		const retry = await failAndRetry();
		// A later reply settles first and closes the retry.
		await answer();
		expect(ofType("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);

		expect(retry.shouldContinue?.()).toBe(false);
		expect(recovery.attempt).toBe(0);
	});

	it("does not let a replaced retry's continuation close the newer retry", async () => {
		const { recovery, ofType, failAndRetry } = createRecovery();
		const replaced = await failAndRetry();
		const newer = await failAndRetry();
		expect(recovery.attempt).toBe(2);

		// Closes take the episode before their first await, so a wrong close shows at once.
		replaced.onSkip?.();
		expect(recovery.attempt).toBe(2);
		replaced.onError?.(new Error("The replaced continuation failed"));
		expect(recovery.attempt).toBe(2);

		expect(ofType("auto_retry_end")).toEqual([]);
		expect(newer.shouldContinue?.()).toBe(true);
	});

	it("leaves the next fallback unproven when a request fails while a reply's model notice is queued", async () => {
		const { recovery, live, hooks, ofType, startRun, arrive, settled, failAndRetry } = createRecovery();
		await recovery.onRouteInstalled(primary, fallback, primary, () => true);
		live.model = fallback;
		startRun();
		const served = reply(fallback, { content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }] });
		const servedReceipt = arrive(served);
		const noticeQueued = Promise.withResolvers<void>();
		const releaseNotice = Promise.withResolvers<void>();
		hooks.onNotice = async () => {
			noticeQueued.resolve();
			await releaseNotice.promise;
		};

		const settling = recovery.onAssistantSettledSuccessfully(served);
		await noticeQueued.promise;
		// The next request fails, and its retry's run takes the next fallback before the notice is queued.
		await failAndRetry();
		await recovery.onRouteInstalled(fallback, nextFallback, primary, () => true);
		live.model = nextFallback;
		releaseNotice.resolve();
		await settling;
		await settled(servedReceipt);

		expect(ofType("retry_fallback_succeeded")).toEqual([]);
		expect(recovery.attempt).toBe(1);

		startRun();
		const recovered = reply(nextFallback);
		const recoveredReceipt = arrive(recovered);
		await recovery.onAssistantSettledSuccessfully(recovered);
		await settled(recoveredReceipt);

		expect(ofType("retry_fallback_succeeded")).toMatchObject([{ model: expect.stringContaining(nextFallback.id) }]);
		expect(ofType("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
	});

	it("keeps a retry that starts while an earlier reply announces its fallback", async () => {
		const { recovery, live, hooks, ofType, startRun, arrive, failAndRetry } = createRecovery();
		await recovery.onRouteInstalled(primary, fallback, primary, () => true);
		live.model = fallback;
		startRun();
		const served = reply(fallback, { content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }] });
		arrive(served);
		const announced = Promise.withResolvers<void>();
		const releaseAnnouncement = Promise.withResolvers<void>();
		hooks.onEvent = async event => {
			if (event.type !== "retry_fallback_succeeded") return;
			announced.resolve();
			await releaseAnnouncement.promise;
		};

		const settling = recovery.onAssistantSettledSuccessfully(served);
		await announced.promise;
		const retry = await failAndRetry();
		releaseAnnouncement.resolve();
		await settling;

		expect(recovery.attempt).toBe(1);
		expect(ofType("auto_retry_end")).toEqual([]);
		expect(retry.shouldContinue?.()).toBe(true);
	});
});
