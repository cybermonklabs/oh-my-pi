import { afterEach, describe, expect, test, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { AsyncJobError, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { buildAsyncResultBatchMessage } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { plainTurnAbortReason } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";

async function waitForJobEviction(manager: AsyncJobManager, jobId: string): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (manager.getJob(jobId)) {
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for job eviction: ${jobId}`);
		await scheduler.yield();
	}
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
		await scheduler.yield();
	}
}

/** Resolve positive-duration sleeps immediately so grace-period waits don't cost real wall-clock time. */
function mockPositiveSleepsImmediate() {
	const realSleep = Bun.sleep.bind(Bun);
	return vi.spyOn(Bun, "sleep").mockImplementation((duration?: number | Date) => {
		if (typeof duration === "number" && duration > 0) return Promise.resolve();
		return realSleep(duration ?? 0);
	});
}

describe("AsyncJobManager", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("forwards progress updates and delivers completion", async () => {
		const progressEvents: Array<{ text: string; details?: Record<string, unknown> }> = [];
		const completions: Array<{ jobId: string; text: string }> = [];
		const manager = new AsyncJobManager({
			onJobComplete: async (jobId, text) => {
				completions.push({ jobId, text });
			},
		});

		const jobId = manager.register(
			"bash",
			"echo hi",
			async ({ reportProgress }) => {
				await reportProgress("running step", { async: { state: "running" } });
				return "final output";
			},
			{
				onProgress: async (text, details) => {
					progressEvents.push({ text, details });
				},
			},
		);

		await manager.waitForAll();
		await manager.drainDeliveries({ timeoutMs: 2_000 });

		expect(progressEvents).toEqual([{ text: "running step", details: { async: { state: "running" } } }]);
		expect(completions).toEqual([{ jobId, text: "final output" }]);
		expect(manager.getJob(jobId)?.status).toBe("completed");
	});

	test("swallows progress callback errors without failing the job", async () => {
		const completions: Array<{ jobId: string; text: string }> = [];
		const manager = new AsyncJobManager({
			onJobComplete: async (jobId, text) => {
				completions.push({ jobId, text });
			},
		});

		const jobId = manager.register(
			"task",
			"agent task",
			async ({ reportProgress }) => {
				await reportProgress("subagent started");
				return "task done";
			},
			{
				onProgress: async () => {
					throw new Error("progress renderer exploded");
				},
			},
		);

		await manager.waitForAll();
		await manager.drainDeliveries({ timeoutMs: 2_000 });

		expect(completions).toEqual([{ jobId, text: "task done" }]);
		expect(manager.getJob(jobId)?.status).toBe("completed");
	});

	test("delivers error text when run fails", async () => {
		const completions: Array<{ jobId: string; text: string }> = [];
		const manager = new AsyncJobManager({
			onJobComplete: async (jobId, text) => {
				completions.push({ jobId, text });
			},
		});

		const jobId = manager.register("bash", "bad command", async () => {
			throw new Error("command failed");
		});

		await manager.waitForAll();
		await manager.drainDeliveries({ timeoutMs: 2_000 });

		expect(completions).toEqual([{ jobId, text: "command failed" }]);
		expect(manager.getJob(jobId)?.status).toBe("failed");
		expect(manager.getJob(jobId)?.errorText).toBe("command failed");
	});

	test("retains structured output from a job body result", async () => {
		const completions: Array<{ jobId: string; text: string }> = [];
		const manager = new AsyncJobManager({
			onJobComplete: async (jobId, text) => {
				completions.push({ jobId, text });
			},
		});

		const jobId = manager.register("task", "agent task", async () => ({
			text: "task done",
			structured: { source: "caller", mode: "permissive", status: "valid", data: { count: 7 } },
		}));

		await manager.waitForAll();
		await manager.drainDeliveries({ timeoutMs: 2_000 });

		expect(completions).toEqual([{ jobId, text: "task done" }]);
		expect(manager.getJob(jobId)?.structured?.data).toEqual({ count: 7 });
	});

	test("keeps structured output and images when delivery succeeds after job eviction", async () => {
		const image: ImageContent = {
			type: "image",
			mimeType: "image/png",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
		};
		let sinkCalls = 0;
		const delivered: Array<{ jobId: string; structured: unknown; images: ImageContent[] | undefined }> = [];
		const manager = new AsyncJobManager({
			retentionMs: 25,
			onJobComplete: async (jobId, _text, job) => {
				sinkCalls += 1;
				if (sinkCalls === 1) throw new Error("simulated delivery failure");
				delivered.push({ jobId, structured: job?.structured, images: job?.latestDetails?.images });
			},
		});

		const jobId = manager.register("task", "agent task", async ({ reportProgress }) => {
			await reportProgress("rendered", { images: [image] });
			return {
				text: "task done",
				structured: { source: "caller", mode: "permissive", status: "valid", data: { count: 7 } },
			};
		});

		await manager.waitForAll();
		await waitForJobEviction(manager, jobId);
		await manager.drainDeliveries({ timeoutMs: 2_000 });

		// The job row is gone by the time the retried delivery lands, but the
		// delivery must still carry the structured payload it snapshotted at
		// enqueue time — not silently drop it because the row was evicted.
		expect(sinkCalls).toBe(2);
		expect(delivered).toEqual([
			{
				jobId,
				structured: { source: "caller", mode: "permissive", status: "valid", data: { count: 7 } },
				images: [image],
			},
		]);
	});

	test("preserves native metadata in a delayed delivery rebuilt after eviction", async () => {
		// A collision-suffixed job id still writes artifacts under the
		// unsuffixed agentId. Force the first delivery to fail, wait for the
		// short test-only retention to evict the live row, then inspect the
		// reconstructed AsyncJob received by the successful sink.
		let sinkCalls = 0;
		const delivered: Array<{
			jobId: string;
			reconstructedJobId: string | undefined;
			status: string | undefined;
			agentId: string | undefined;
			details: unknown;
		}> = [];
		const manager = new AsyncJobManager({
			retentionMs: 25,
			onJobComplete: async (jobId, text, job) => {
				sinkCalls += 1;
				if (sinkCalls === 1) throw new Error("simulated delivery failure");
				expect(manager.getJob(jobId)).toBeUndefined();
				const message = buildAsyncResultBatchMessage([
					{ jobId, result: text, job, durationMs: job ? Date.now() - job.startTime : undefined, epoch: 0 },
				]);
				delivered.push({
					jobId,
					reconstructedJobId: job?.id,
					status: job?.status,
					agentId: job?.agentId,
					details: message?.details?.jobs[0],
				});
			},
		});

		const jobId = manager.register("task", "agent task", async () => "task done", {
			id: "Foo-t1-2",
			agentId: "Foo-t1",
		});

		await manager.waitForAll();
		await waitForJobEviction(manager, jobId);
		await manager.drainDeliveries({ timeoutMs: 2_000 });

		expect(sinkCalls).toBe(2);
		expect(delivered).toEqual([
			{
				jobId: "Foo-t1-2",
				reconstructedJobId: "Foo-t1-2",
				status: "completed",
				agentId: "Foo-t1",
				details: {
					jobId: "Foo-t1-2",
					type: "task",
					status: "completed",
					agentId: "Foo-t1",
					label: "agent task",
					durationMs: expect.any(Number),
				},
			},
		]);
	});

	test("defers retained artifacts cleanup until this job's delivery settles", async () => {
		// Regression: job-row eviction runs on its own retention timer,
		// independent of delivery — a still-in-flight delivery sink (e.g. one
		// awaiting a yield-queue receipt) must not have its retained
		// artifacts deleted out from under it before the sink resolves (PR
		// #10625 review).
		const cleanupCalls: string[] = [];
		const deliveryGate = Promise.withResolvers<void>();
		const manager = new AsyncJobManager({
			retentionMs: 0,
			retainedArtifactsCleanupGraceMs: 0,
			onJobComplete: async () => {
				await deliveryGate.promise;
			},
		});

		const jobId = manager.register("task", "agent task", async () => "task done");
		const job = manager.getJob(jobId);
		job!.retainedArtifactsCleanup = async () => {
			cleanupCalls.push(jobId);
		};

		await manager.waitForAll();
		await waitForJobEviction(manager, jobId);

		// The job row is gone (retentionMs: 0), but the delivery sink is still
		// blocked on the gate — cleanup must not have run yet.
		await scheduler.yield();
		await scheduler.yield();
		expect(cleanupCalls).toEqual([]);

		deliveryGate.resolve();
		await manager.drainDeliveries({ timeoutMs: 2_000 });
		await waitForCondition(() => cleanupCalls.length > 0);

		expect(cleanupCalls).toEqual([jobId]);
	});

	test("waits out a grace period after delivery settles before cleanup, using the configured duration", async () => {
		// Regression: the settlement receipt resolves at `ASIDE_MESSAGE_COMMIT`
		// — when the follow-up is inserted into the transcript, but *before*
		// the next provider call that actually shows it to the model. Running
		// cleanup immediately on settlement raced ahead of the model's next
		// turn reading the advertised `agent://` pointer (PR #10625 review).
		const cleanupCalls: string[] = [];
		const sleepSpy = mockPositiveSleepsImmediate();
		const manager = new AsyncJobManager({
			retentionMs: 0,
			retainedArtifactsCleanupGraceMs: 45_000,
			onJobComplete: async () => {},
		});

		const jobId = manager.register("task", "agent task", async () => "task done");
		const job = manager.getJob(jobId);
		job!.retainedArtifactsCleanup = async () => {
			cleanupCalls.push(jobId);
		};

		await manager.waitForAll();
		await waitForJobEviction(manager, jobId);
		await manager.drainDeliveries({ timeoutMs: 2_000 });
		await waitForCondition(() => cleanupCalls.length > 0);

		expect(cleanupCalls).toEqual([jobId]);
		expect(sleepSpy.mock.calls.some(([duration]) => duration === 45_000)).toBe(true);
	});

	test("bypasses the retained-artifacts grace period during dispose", async () => {
		// Regression: dispose() previously ran retained-artifacts cleanup
		// through the full configured grace-period sleep even though every
		// delivery has already been drained/cancelled by that point —
		// leaking temp dirs for up to the grace window, or past process
		// exit since dispose does not await these cleanups (PR #10625
		// review).
		const cleanupCalls: string[] = [];
		const sleepSpy = mockPositiveSleepsImmediate();
		const manager = new AsyncJobManager({
			retainedArtifactsCleanupGraceMs: 45_000,
			onJobComplete: async () => {},
		});

		const jobId = manager.register("task", "agent task", async () => "task done");
		const job = manager.getJob(jobId);
		job!.retainedArtifactsCleanup = async () => {
			cleanupCalls.push(jobId);
		};

		await manager.waitForAll();
		await manager.dispose();
		await waitForCondition(() => cleanupCalls.length > 0);

		expect(cleanupCalls).toEqual([jobId]);
		expect(sleepSpy.mock.calls.some(([duration]) => duration === 45_000)).toBe(false);
	});

	test("bounds the wait for a hung delivery sink so retained artifacts cleanup still runs", async () => {
		// Regression: #waitForJobDeliverySettled loops forever awaiting an
		// in-flight delivery promise. A sink that never settles (e.g. a
		// yield-queue receipt whose owning session is gone) would leak the
		// retained temp directory for the process lifetime without a bound
		// (PR #10625 review).
		const cleanupCalls: string[] = [];
		const manager = new AsyncJobManager({
			retentionMs: 0,
			retainedArtifactsCleanupGraceMs: 0,
			retainedArtifactsCleanupMaxWaitMs: 20,
			onJobComplete: () => {},
		});
		manager.registerDeliverySink("Main", async () => {
			await Promise.withResolvers<never>().promise;
		});

		const jobId = manager.register("task", "agent task", async () => "task done", { ownerId: "Main" });
		const job = manager.getJob(jobId);
		job!.retainedArtifactsCleanup = async () => {
			cleanupCalls.push(jobId);
		};

		await manager.waitForAll();
		await waitForJobEviction(manager, jobId);
		await waitForCondition(() => cleanupCalls.length > 0, 2_000);

		expect(cleanupCalls).toEqual([jobId]);
	});

	test("fails the job but keeps structured output from AsyncJobError", async () => {
		const manager = new AsyncJobManager({
			onJobComplete: async () => {},
		});

		const jobId = manager.register("task", "agent task", async () => {
			throw new AsyncJobError("schema_violation: missing required fields: count", {
				source: "caller",
				mode: "strict",
				status: "invalid",
				error: "missing required fields: count",
				data: { summary: "ok" },
			});
		});

		await manager.waitForAll();
		await manager.drainDeliveries({ timeoutMs: 2_000 });

		const job = manager.getJob(jobId);
		expect(job?.status).toBe("failed");
		expect(job?.errorText).toBe("schema_violation: missing required fields: count");
		expect(job?.structured?.status).toBe("invalid");
	});

	test("cancels a running job by id", async () => {
		const completions: Array<{ jobId: string; text: string }> = [];
		const manager = new AsyncJobManager({
			onJobComplete: async (jobId, text) => {
				completions.push({ jobId, text });
			},
		});

		const jobId = manager.register("bash", "sleep", async ({ signal }) => {
			await new Promise<never>((_resolve, reject) => {
				signal.addEventListener(
					"abort",
					() => {
						reject(new Error("aborted"));
					},
					{ once: true },
				);
			});
			throw new Error("unreachable");
		});

		expect(manager.cancel(jobId)).toBe(true);
		expect(manager.cancel(jobId)).toBe(false);

		await manager.waitForAll();
		await manager.drainDeliveries({ timeoutMs: 2_000 });

		expect(manager.getJob(jobId)?.status).toBe("cancelled");
		expect(completions).toHaveLength(0);
	});

	test("bounds owner-job reap while preserving late settlement", async () => {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const release = Promise.withResolvers<void>();
		const jobId = manager.register(
			"task",
			"ignores abort",
			async () => {
				await release.promise;
				return "late result";
			},
			{ ownerId: "owner" },
		);

		const reap = await manager.cancelAndReapOwnerJobs("owner", Date.now(), plainTurnAbortReason("stop"));

		expect(reap.settled).toBe(false);
		expect(reap.pendingJobIds).toEqual([jobId]);
		expect(manager.getJob(jobId)?.status).toBe("cancelled");

		release.resolve();
		await reap.completion;
		expect(manager.getJob(jobId)?.resultText).toBe("late result");
	});

	test.each(["single", "bulk"] as const)("keeps %s cancelled work reapable past retention", async kind => {
		vi.useFakeTimers();
		const manager = new AsyncJobManager({ retentionMs: 25 });
		const release = Promise.withResolvers<void>();
		const jobId = manager.register(
			"bash",
			"pending cleanup",
			async () => {
				await release.promise;
				return "cleanup finished";
			},
			{ ownerId: "owner" },
		);
		try {
			if (kind === "single") manager.cancel(jobId);
			else manager.cancelAll({ ownerId: "owner" });
			vi.advanceTimersByTime(50);
			const reap = await manager.cancelAndReapOwnerJobs("owner", Date.now(), plainTurnAbortReason("stop"));
			expect(reap.settled).toBe(false);
			expect(reap.pendingJobIds).toEqual([jobId]);
			release.resolve();
			await reap.completion;
			expect(manager.getJob(jobId)?.resultText).toBe("cleanup finished");
			expect(await manager.waitForOwnerJobs("owner")).toBe(true);
			vi.advanceTimersByTime(25);
			expect(manager.getJob(jobId)).toBeUndefined();
		} finally {
			release.resolve();
			await manager.waitForAll();
			await manager.dispose();
			vi.useRealTimers();
		}
	});

	test("enforces maxRunningJobs cap", () => {
		const manager = new AsyncJobManager({
			maxRunningJobs: 1,
			onJobComplete: async () => {},
		});

		const firstJobId = manager.register("bash", "first", async ({ signal }) => {
			await new Promise<void>(resolve => {
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
			return "done";
		});

		expect(() =>
			manager.register("bash", "second", async () => {
				return "second";
			}),
		).toThrow(/Background job limit reached/);

		manager.cancel(firstJobId);
	});

	/** Registers `count` jobs that each run until `release` settles; returns their ids. */
	function registerHeldJobs(manager: AsyncJobManager, count: number, release: Promise<void>): string[] {
		const ids: string[] = [];
		for (let i = 0; i < count; i++) {
			ids.push(
				manager.register("bash", `held ${i}`, async () => {
					await release;
					return "done";
				}),
			);
		}
		return ids;
	}

	test("a cap of 0 means no limit: 101 jobs run at once", async () => {
		const manager = new AsyncJobManager({ maxRunningJobs: 0, onJobComplete: async () => {} });
		const release = Promise.withResolvers<void>();
		try {
			const ids = registerHeldJobs(manager, 101, release.promise);
			expect(manager.getRunningJobs().map(job => job.id)).toEqual(ids);
			expect(manager.atCapacity).toBe(false);
		} finally {
			release.resolve();
			await manager.waitForAll();
			await manager.dispose();
		}
	});

	test("a negative cap means no limit too", async () => {
		const manager = new AsyncJobManager({ maxRunningJobs: () => -1, onJobComplete: async () => {} });
		const release = Promise.withResolvers<void>();
		try {
			expect(registerHeldJobs(manager, 101, release.promise)).toHaveLength(101);
			expect(manager.atCapacity).toBe(false);
		} finally {
			release.resolve();
			await manager.waitForAll();
			await manager.dispose();
		}
	});

	test("a cap between 0 and 1 still allows one job, as before", async () => {
		const manager = new AsyncJobManager({ maxRunningJobs: () => 0.5, onJobComplete: async () => {} });
		const release = Promise.withResolvers<void>();
		try {
			registerHeldJobs(manager, 1, release.promise);
			expect(manager.atCapacity).toBe(true);
			expect(() => registerHeldJobs(manager, 1, release.promise)).toThrow("Background job limit reached (1)");
		} finally {
			release.resolve();
			await manager.waitForAll();
			await manager.dispose();
		}
	});

	test("a manager with the default cap of async.maxJobs, 100, still refuses the 101st job", async () => {
		const manager = new AsyncJobManager({ maxRunningJobs: () => 100, onJobComplete: async () => {} });
		const release = Promise.withResolvers<void>();
		try {
			registerHeldJobs(manager, 100, release.promise);
			expect(manager.atCapacity).toBe(true);
			expect(() => registerHeldJobs(manager, 1, release.promise)).toThrow("Background job limit reached (100)");
			expect(manager.getRunningJobs()).toHaveLength(100);
		} finally {
			release.resolve();
			await manager.waitForAll();
			await manager.dispose();
		}
	});

	test("queued jobs do not count toward the cap until markRunning", async () => {
		const manager = new AsyncJobManager({
			maxRunningJobs: 1,
			onJobComplete: async () => {},
		});

		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const queuedJobId = manager.register(
			"task",
			"queued",
			async ({ markRunning }) => {
				await gate.promise;
				markRunning();
				started.resolve();
				await release.promise;
				return "queued done";
			},
			{ queued: true },
		);

		// Queued job holds no slot: another job registers fine at cap 1.
		const runningJobId = manager.register("bash", "running", async ({ signal }) => {
			await new Promise<void>(resolve => {
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
			return "done";
		});

		// Free the slot, then let the queued job start: it now occupies the slot.
		manager.cancel(runningJobId);
		gate.resolve();
		await started.promise;
		expect(() => manager.register("bash", "third", async () => "third")).toThrow(/Background job limit reached/);

		release.resolve();
		await manager.waitForAll();
		expect(manager.getJob(queuedJobId)?.status).toBe("completed");
	});

	test("evicts completed jobs after retention period", async () => {
		const manager = new AsyncJobManager({
			retentionMs: 25,
			onJobComplete: async () => {},
		});

		const jobId = manager.register("task", "short", async () => "done");
		await manager.waitForAll();
		await manager.drainDeliveries({ timeoutMs: 2_000 });

		expect(manager.getJob(jobId)?.status).toBe("completed");
		await waitForJobEviction(manager, jobId);
		expect(manager.getJob(jobId)).toBeUndefined();
	});

	test("never recycles auto ids after settled jobs are evicted", async () => {
		const manager = new AsyncJobManager({ retentionMs: 0, onJobComplete: async () => {} });
		const first = manager.register("bash", "first", async () => "one");
		const second = manager.register("bash", "second", async () => "two");
		await manager.waitForAll();
		expect(manager.getJob(first)).toBeUndefined();
		expect(manager.getJob(second)).toBeUndefined();

		const third = manager.register("bash", "third", async () => "three");
		expect([first, second, third]).toEqual(["bg_1", "bg_2", "bg_3"]);
		await manager.dispose();
	});

	test("keeps a foreground-backed job out of listings and delivery unless promoted", async () => {
		const completions: string[] = [];
		const manager = new AsyncJobManager({
			onJobComplete: async jobId => {
				completions.push(jobId);
			},
		});

		// Released before its body settles (the foreground waiter wins the race).
		const pending = Promise.withResolvers<string>();
		const racing = manager.register("bash", "racing foreground", () => pending.promise, { foreground: true });
		expect(manager.getAllJobs()).toEqual([]);
		expect(manager.getRunningJobs()).toEqual([]);
		manager.releaseForegroundJob(racing);
		pending.resolve("done");
		await manager.waitForAll();
		expect(manager.getJob(racing)).toBeUndefined();

		// Settled before promotion: stays hidden until promoted, then delivers once.
		const promoted = manager.register("bash", "promoted", async () => "slow", { foreground: true });
		expect(promoted).toBe(racing);
		await manager.waitForAll();
		expect(manager.getRecentJobs()).toEqual([]);
		expect(manager.backgroundJob(promoted)).toBeTrue();
		expect(manager.getAllJobs().map(job => job.id)).toEqual([promoted]);
		await manager.drainDeliveries({ timeoutMs: 2_000 });
		expect(completions).toEqual([promoted]);
		await manager.dispose();
	});

	test("evicts a consumed settled row on the short grace instead of full retention", async () => {
		// A settled job whose result reached its consumer (sink delivery or a
		// foreground snapshot) must not linger in `hub jobs` reads for the full
		// 5-minute retention window — that lingering is the "background jobs
		// hang around after they complete" complaint. Delivery success marks
		// the result consumed, which re-arms eviction on the short grace.
		const manager = new AsyncJobManager({
			consumedResultEvictionMs: 25,
			onJobComplete: async () => {},
		});

		const jobId = manager.register("task", "delivered", async () => "done");
		await manager.waitForAll();
		await manager.drainDeliveries({ timeoutMs: 2_000 });

		expect(manager.isJobResultConsumed(jobId)).toBe(true);
		await waitForJobEviction(manager, jobId);
		expect(manager.getJob(jobId)).toBeUndefined();
	});

	test("keeps an unconsumed dead-lettered row inspectable until a snapshot consumes it", async () => {
		// No default sink and no owner sink: the delivery dead-letters, so the
		// result is never consumed. The row must outlive the consumed grace
		// (its result text is the only inspectable copy) and only evict once a
		// foreground snapshot consumes it. Fake timers drive the eviction
		// clocks deterministically — the survival half asserts an absence, which
		// polling cannot express.
		vi.useFakeTimers();
		try {
			const manager = new AsyncJobManager({
				retentionMs: 60_000,
				consumedResultEvictionMs: 25,
			});

			const jobId = manager.register("bash", "orphan", async () => "orphan result");
			await manager.waitForAll();
			await manager.drainDeliveries({ timeoutMs: 2_000 });

			vi.advanceTimersByTime(1_000);
			expect(manager.getJob(jobId)?.resultText).toBe("orphan result");

			expect(manager.consumeJobResults([jobId])).toBe(1);
			vi.advanceTimersByTime(25);
			expect(manager.getJob(jobId)).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	test("keeps the consumed row while its async-result delivery is still parked", async () => {
		// Regression (autoreview): a foreground snapshot consuming a result
		// whose delivery is parked on the owner's yield queue must NOT arm the
		// short consumed grace. Evicting would clear the suppression marker
		// (#evictJob) before the queue's isStale check drains the parked entry,
		// letting the already-consumed result inject a duplicate async-result
		// follow-up once the tool batch settles. Fake timers prove the absence
		// of eviction past the consumed grace deterministically.
		vi.useFakeTimers();
		try {
			const gate = Promise.withResolvers<void>();
			const manager = new AsyncJobManager({ consumedResultEvictionMs: 25 });
			manager.registerDeliverySink("Main", async () => {
				await gate.promise; // parked async-result entry (receipt pending)
			});

			const jobId = manager.register("task", "parked", async () => "done", { ownerId: "Main" });
			await manager.waitForAll();
			await waitForCondition(() => manager.getDeliveryState({ ownerId: "Main" }).delivering);

			// A foreground recovery read consumes the result mid-park.
			expect(manager.consumeJobResults([jobId])).toBe(1);
			vi.advanceTimersByTime(1_000);

			// Row and suppression marker both survive the consumed grace: the
			// parked entry's isStale check still resolves through the marker.
			expect(manager.getJob(jobId)?.status).toBe("completed");
			expect(manager.isDeliverySuppressed(jobId)).toBe(true);

			gate.resolve();
			await scheduler.yield();
			expect(await manager.drainDeliveries({ timeoutMs: 2_000 })).toBe(true);
			// Once the parked delivery settles, its suppression marker has served
			// its purpose and the already-consumed row starts the short grace.
			vi.advanceTimersByTime(25);
			expect(manager.getJob(jobId)).toBeUndefined();
			await manager.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	test("keeps a consumed result suppressed while its delivery stays parked past full retention", async () => {
		// Regression (#15625): an eval cell consumed results via handle.wait()
		// while their async-result entries sat parked on the busy owner's yield
		// queue for longer than the retention window. Retention eviction cleared
		// the suppression marker, so every consumed result was re-injected once
		// the tool call returned.
		vi.useFakeTimers();
		try {
			const gate = Promise.withResolvers<void>();
			const manager = new AsyncJobManager({ retentionMs: 60_000, consumedResultEvictionMs: 25 });
			manager.registerDeliverySink("Main", async () => {
				await gate.promise; // parked async-result entry (receipt pending)
			});

			const jobId = manager.register("task", "parked", async () => "done", { ownerId: "Main" });
			await manager.waitForAll();
			await waitForCondition(() => manager.getDeliveryState({ ownerId: "Main" }).delivering);

			expect(manager.consumeJobResults([jobId])).toBe(1);
			vi.advanceTimersByTime(120_000);
			expect(manager.isDeliverySuppressed(jobId)).toBe(true);

			gate.resolve();
			await scheduler.yield();
			expect(await manager.drainDeliveries({ timeoutMs: 2_000 })).toBe(true);
			vi.advanceTimersByTime(25);
			expect(manager.getJob(jobId)).toBeUndefined();
			await manager.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	test("still evicts an unconsumed row on retention while its delivery hangs", async () => {
		// A receipt that never settles (owner session gone) must not pin an
		// unsuppressed row forever: only a consumed result's parked delivery
		// defers retention eviction.
		vi.useFakeTimers();
		try {
			const manager = new AsyncJobManager({ retentionMs: 60_000, consumedResultEvictionMs: 25 });
			manager.registerDeliverySink("Main", () => new Promise<void>(() => {}));

			const jobId = manager.register("task", "hung", async () => "done", { ownerId: "Main" });
			await manager.waitForAll();
			await waitForCondition(() => manager.getDeliveryState({ ownerId: "Main" }).delivering);

			vi.advanceTimersByTime(60_000);
			expect(manager.getJob(jobId)).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	test("cancelAll does not clear retention timers for already completed jobs", async () => {
		let completedJobId = "";
		const completedDelivered = Promise.withResolvers<void>();
		const manager = new AsyncJobManager({
			retentionMs: 30,
			onJobComplete: async jobId => {
				if (jobId === completedJobId) completedDelivered.resolve();
			},
		});

		completedJobId = manager.register("task", "completed", async () => "done");
		const runningJobId = manager.register("bash", "running", async ({ signal }) => {
			await new Promise<void>(resolve => {
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
			throw new Error("aborted");
		});

		await completedDelivered.promise;
		manager.cancelAll();
		await manager.waitForAll();
		await manager.drainDeliveries({ timeoutMs: 2_000 });

		expect(manager.getJob(completedJobId)?.status).toBe("completed");
		expect(manager.getJob(runningJobId)?.status).toBe("cancelled");

		await Promise.all([waitForJobEviction(manager, completedJobId), waitForJobEviction(manager, runningJobId)]);
		expect(manager.getJob(completedJobId)).toBeUndefined();
		expect(manager.getJob(runningJobId)).toBeUndefined();
	});

	test("acknowledgeDeliveries suppresses pending retries for completed jobs", async () => {
		let failedJobId = "";
		let attempts = 0;
		const sentinelDelivered = Promise.withResolvers<void>();
		const firstAttempt = Promise.withResolvers<void>();
		const manager = new AsyncJobManager({
			onJobComplete: async jobId => {
				if (jobId !== failedJobId) {
					sentinelDelivered.resolve();
					return;
				}
				attempts += 1;
				firstAttempt.resolve();
				throw new Error("delivery failed");
			},
		});

		failedJobId = manager.register("task", "awaited-job", async () => "done");
		await manager.waitForAll();

		await firstAttempt.promise;
		while (!manager.hasPendingDeliveries()) await scheduler.yield();

		expect(manager.hasPendingDeliveries()).toBe(true);
		const removed = manager.acknowledgeDeliveries([failedJobId]);
		expect(removed).toBeGreaterThanOrEqual(1);

		const drained = await manager.drainDeliveries({ timeoutMs: 200 });
		expect(drained).toBe(true);
		expect(manager.hasPendingDeliveries()).toBe(false);

		const attemptsAfterAck = attempts;
		manager.register("task", "sentinel-job", async () => "sentinel");
		await manager.waitForAll();
		await sentinelDelivered.promise;
		expect(attempts).toBe(attemptsAfterAck);
	});

	test("dispose clears jobs and pending deliveries", async () => {
		const manager = new AsyncJobManager({
			onJobComplete: async () => {
				throw new Error("delivery failed");
			},
		});

		manager.register("bash", "will-complete", async () => "output");
		await manager.waitForAll();
		expect(manager.hasPendingDeliveries()).toBe(true);

		const drained = await manager.dispose({ timeoutMs: 25 });
		expect(drained).toBe(false);
		expect(manager.getAllJobs()).toHaveLength(0);
		expect(manager.hasPendingDeliveries()).toBe(false);
	});

	test("dispose honors timeout when a cancelled job never settles", async () => {
		const manager = new AsyncJobManager({
			onJobComplete: async () => {},
		});

		manager.register("bash", "ignores-abort", async () => {
			await Promise.withResolvers<never>().promise;
			return "unreachable";
		});

		const drained = await manager.dispose({ timeoutMs: 25 });

		expect(drained).toBe(false);
		expect(manager.getAllJobs()).toHaveLength(0);
	});

	test("starts queued deliveries while an earlier sink receipt is pending", async () => {
		const releaseDeliveries = Promise.withResolvers<void>();
		const bothStarted = Promise.withResolvers<void>();
		const started: string[] = [];
		const manager = new AsyncJobManager({});
		manager.registerDeliverySink("Main", async jobId => {
			started.push(jobId);
			if (started.length === 2) bothStarted.resolve();
			await releaseDeliveries.promise;
		});

		const firstId = manager.register("task", "first", async () => "first result", { ownerId: "Main" });
		const secondId = manager.register("task", "second", async () => "second result", { ownerId: "Main" });
		await manager.waitForAll();

		await bothStarted.promise;
		expect(started).toEqual([firstId, secondId]);

		releaseDeliveries.resolve();
		expect(await manager.drainDeliveries({ timeoutMs: 200 })).toBe(true);
	});

	test("scoped delivery drain returns once matching owner deliveries finish", async () => {
		let mainJobId = "";
		let releaseMainDelivery = (): void => {};
		let notifyMainDeliveryStarted = (): void => {};
		const mainDeliveryStarted = new Promise<void>(resolve => {
			notifyMainDeliveryStarted = resolve;
		});
		const mainDeliveryReleased = new Promise<void>(resolve => {
			releaseMainDelivery = resolve;
		});
		const mainDeliveryFinished = Promise.withResolvers<void>();
		const subagentCompletions: Array<{ jobId: string; text: string }> = [];
		const manager = new AsyncJobManager({ retentionMs: 0 });
		manager.registerDeliverySink("0-Main", async () => {
			notifyMainDeliveryStarted();
			await mainDeliveryReleased;
			mainDeliveryFinished.resolve();
		});
		manager.registerDeliverySink("3-AuthLoader", (jobId, text) => {
			subagentCompletions.push({ jobId, text });
		});

		mainJobId = manager.register("task", "main job", async () => "main result", { ownerId: "0-Main" });
		const targetJobId = manager.register("task", "subagent job", async () => "subagent result", {
			ownerId: "3-AuthLoader",
		});
		await manager.waitForAll();
		await mainDeliveryStarted;

		expect(manager.hasPendingDeliveries({ ownerId: "0-Main" })).toBe(true);
		const drained = await manager.drainDeliveries({ timeoutMs: 50, filter: { ownerId: "3-AuthLoader" } });

		expect(drained).toBe(true);
		expect(subagentCompletions).toEqual([{ jobId: targetJobId, text: "subagent result" }]);
		expect(manager.hasPendingDeliveries({ ownerId: "3-AuthLoader" })).toBe(false);

		expect(manager.acknowledgeDeliveries([mainJobId])).toBe(0);
		expect(manager.hasPendingDeliveries({ ownerId: "0-Main" })).toBe(false);
		releaseMainDelivery();
		await mainDeliveryFinished.promise;
		await manager.dispose();
	});

	test("scoped delivery drain times out while a matching delivery callback is in flight", async () => {
		let targetJobId = "";
		let releaseMainDelivery = (): void => {};
		let notifyMainDeliveryStarted = (): void => {};
		let releaseTargetDelivery = (): void => {};
		let notifyTargetDeliveryStarted = (): void => {};
		const mainDeliveryStarted = new Promise<void>(resolve => {
			notifyMainDeliveryStarted = resolve;
		});
		const mainDeliveryReleased = new Promise<void>(resolve => {
			releaseMainDelivery = resolve;
		});
		const targetDeliveryStarted = new Promise<void>(resolve => {
			notifyTargetDeliveryStarted = resolve;
		});
		const targetDeliveryReleased = new Promise<void>(resolve => {
			releaseTargetDelivery = resolve;
		});
		const completions: string[] = [];
		const manager = new AsyncJobManager({});
		manager.registerDeliverySink("0-Main", async () => {
			notifyMainDeliveryStarted();
			await mainDeliveryReleased;
		});
		manager.registerDeliverySink("3-AuthLoader", async jobId => {
			notifyTargetDeliveryStarted();
			await targetDeliveryReleased;
			completions.push(jobId);
		});

		manager.register("task", "main job", async () => "main result", { ownerId: "0-Main" });
		targetJobId = manager.register("task", "subagent job", async () => "subagent result", {
			ownerId: "3-AuthLoader",
		});
		await manager.waitForAll();
		await mainDeliveryStarted;

		const timedOut = await manager.drainDeliveries({ timeoutMs: 10, filter: { ownerId: "3-AuthLoader" } });
		await targetDeliveryStarted;

		expect(timedOut).toBe(false);
		expect(manager.hasPendingDeliveries({ ownerId: "3-AuthLoader" })).toBe(true);
		expect(completions).toEqual([]);

		releaseTargetDelivery();
		const drained = await manager.drainDeliveries({ timeoutMs: 200, filter: { ownerId: "3-AuthLoader" } });
		expect(drained).toBe(true);
		expect(completions).toEqual([targetJobId]);

		releaseMainDelivery();
		expect(await manager.drainDeliveries({ timeoutMs: 200 })).toBe(true);
	});

	test("cancelAll with ownerId only cancels matching jobs", async () => {
		const manager = new AsyncJobManager({
			onJobComplete: async () => {},
		});

		const hold = (signal: AbortSignal) =>
			new Promise<void>(resolve => {
				signal.addEventListener("abort", () => resolve(), { once: true });
			});

		const parentJobId = manager.register(
			"bash",
			"parent-job",
			async ({ signal }) => {
				await hold(signal);
				return "parent-cancelled";
			},
			{ ownerId: "0-Main" },
		);
		const subagentJobId = manager.register(
			"bash",
			"subagent-job",
			async ({ signal }) => {
				await hold(signal);
				return "subagent-cancelled";
			},
			{ ownerId: "3-AuthLoader" },
		);

		manager.cancelAll({ ownerId: "3-AuthLoader" });

		expect(manager.getJob(parentJobId)?.status).toBe("running");
		expect(manager.getJob(subagentJobId)?.status).toBe("cancelled");

		// Filtered query mirrors filtered cancel.
		expect(manager.getRunningJobs({ ownerId: "0-Main" }).map(j => j.id)).toEqual([parentJobId]);
		expect(manager.getRunningJobs({ ownerId: "3-AuthLoader" })).toEqual([]);
		expect(manager.getAllJobs({ ownerId: "0-Main" }).map(j => j.id)).toEqual([parentJobId]);

		// Unscoped cancelAll still cleans up everything.
		manager.cancelAll();
		await manager.waitForAll();
		expect(manager.getJob(parentJobId)?.status).toBe("cancelled");
	});

	test("routes owned deliveries to the owner's registered sink only", async () => {
		const mainDeliveries: string[] = [];
		const defaultDeliveries: string[] = [];
		const manager = new AsyncJobManager({
			onJobComplete: async jobId => {
				defaultDeliveries.push(jobId);
			},
		});
		manager.registerDeliverySink("Main", jobId => {
			mainDeliveries.push(jobId);
		});

		manager.register("bash", "owned", async () => "ok", { id: "owned-1", ownerId: "Main" });
		manager.register("bash", "unowned", async () => "ok", { id: "unowned-1" });
		await manager.waitForAll();
		await manager.drainDeliveries({ timeoutMs: 500 });

		expect(mainDeliveries).toEqual(["owned-1"]);
		expect(defaultDeliveries).toEqual(["unowned-1"]);
	});

	test("hands an accepted send to its original live ancestor when caller cleanup runs", async () => {
		const manager = new AsyncJobManager({});
		const release = Promise.withResolvers<void>();
		const notices: string[] = [];
		manager.registerDeliverySink("Parent", id => {
			notices.push(id);
		});
		const unregister = manager.registerDeliverySink("Sender", () => {
			throw new Error("Caller sink closed");
		});
		const id = manager.register(
			"message",
			"peer send",
			async ({ signal }) => {
				await release.promise;
				signal.throwIfAborted();
				throw new Error("peer refused delivery");
			},
			{ ownerId: "Sender", queued: true, messageFailureOwners: ["Parent"] },
		);
		try {
			unregister();
			manager.registerDeliverySink("Sender", () => {
				notices.push("unrelated sender session");
			});
			manager.cancelAll({ ownerId: "Sender" }, plainTurnAbortReason("stop"));
			manager.evictCompletedJobs({ ownerId: "Sender" });
			expect(manager.getJob(id)?.ownerId).toBe("Parent");
			release.resolve();
			await manager.waitForAll();
			await manager.drainDeliveries();
			expect(manager.getJob(id)?.status).toBe("failed");
			expect(notices).toEqual([id]);
		} finally {
			release.resolve();
			await manager.dispose();
		}
	});

	test("keeps a successful message silent after a result watcher leaves", async () => {
		const manager = new AsyncJobManager({});
		const notices: string[] = [];
		manager.registerDeliverySink("Sender", id => {
			notices.push(id);
		});
		try {
			const id = manager.register("message", "peer send", async () => ({ text: "delivered", silent: true }), {
				ownerId: "Sender",
			});
			manager.watchJobs([id]);
			await manager.waitForAll();
			expect(manager.getJob(id)).toMatchObject({ status: "completed", resultText: "delivered" });
			manager.unwatchJobs([id]);
			await manager.drainDeliveries();
			expect(notices).toEqual([]);
		} finally {
			await manager.dispose();
		}
	});

	test("delivers a completion that settled while a wait watched it but returned something else", async () => {
		const delivered: string[] = [];
		const manager = new AsyncJobManager({});
		manager.registerDeliverySink("Main", (_jobId, text) => {
			delivered.push(text);
		});
		const id = manager.register("task", "EchoPeer", async () => "received=kestrel42", { ownerId: "Main" });
		manager.watchJobs([id]);
		await manager.getJob(id)?.promise;
		await manager.drainDeliveries({ timeoutMs: 500 });
		expect(delivered).toEqual([]);

		// The wait returned a peer message instead of this job's result.
		manager.unwatchJobs([id]);
		await manager.drainDeliveries({ timeoutMs: 500 });
		expect(delivered).toEqual(["received=kestrel42"]);
	});

	test("dead-letters an owned delivery when its owner has no live sink", async () => {
		const defaultDeliveries: string[] = [];
		const manager = new AsyncJobManager({
			onJobComplete: async jobId => {
				defaultDeliveries.push(jobId);
			},
		});
		const unregister = manager.registerDeliverySink("Sub", () => {});
		unregister();

		manager.register("bash", "orphan", async () => "orphan result", { id: "orphan-1", ownerId: "Sub" });
		await manager.waitForAll();
		const drained = await manager.drainDeliveries({ timeoutMs: 500 });

		// Dead-letter drops the delivery (drain settles) without misrouting it
		// into the default sink; the outcome stays readable on the job row.
		expect(drained).toBe(true);
		expect(defaultDeliveries).toEqual([]);
		expect(manager.getJob("orphan-1")?.resultText).toBe("orphan result");
	});

	test("waitForOwnerJobs settles cancelled jobs and skips suppressed ones on request", async () => {
		const manager = new AsyncJobManager({});
		manager.register(
			"bash",
			"hung",
			async ({ signal }) => {
				await new Promise<void>(resolve => {
					if (signal.aborted) return resolve();
					signal.addEventListener("abort", () => resolve(), { once: true });
				});
				return "stopped";
			},
			{ id: "hung-1", ownerId: "Sub" },
		);

		// Quiescence-barrier contract: a watched (suppressed) job can never
		// re-wake a run, so the filtered wait treats it as settled.
		manager.watchJobs(["hung-1"]);
		await expect(manager.waitForOwnerJobs("Sub", { excludeSuppressed: true })).resolves.toBe(true);

		// Teardown-reap contract: the unfiltered wait blocks until the
		// cancelled job's body actually finishes.
		const reap = manager.waitForOwnerJobs("Sub", { timeoutMs: 1_000 });
		manager.cancelAll({ ownerId: "Sub" });
		await expect(reap).resolves.toBe(true);
		expect(manager.getJob("hung-1")?.status).toBe("cancelled");
	});

	// If this regresses, a job a wait watched and left without taking its result counts as delivered, though the result
	// is dead-lettered once the wait ends: a guard failure the result carries reaches no one.
	test("answers a watched job's delivery false when its wait ends untaken and its owner has no sink", async () => {
		const manager = new AsyncJobManager({});
		const id = manager.register("task", "watched", async () => "result", { ownerId: "Parked" });
		const delivery = manager.awaitDelivery(id);
		manager.watchJobs([id]);
		await manager.getJob(id)?.promise;
		manager.unwatchJobs([id]);
		await manager.drainDeliveries({ timeoutMs: 500 });
		expect(await delivery).toBe(false);
	});

	// If this regresses, a job whose result a wait took counts as undelivered, or stays unanswered until its row is
	// evicted, and a guard failure that result carries is reported again though the wait handed it over.
	test.each([
		["consumed", (manager: AsyncJobManager, id: string) => manager.consumeJobResults([id])],
		["acknowledged", (manager: AsyncJobManager, id: string) => manager.acknowledgeDeliveries([id])],
	] as const)("answers a watched job's delivery true when its wait %s the settled result", async (_how, take) => {
		const manager = new AsyncJobManager({});
		const id = manager.register("task", "watched", async () => "result", { ownerId: "Parked" });
		const delivery = manager.awaitDelivery(id);
		manager.watchJobs([id]);
		await manager.getJob(id)?.promise;
		take(manager, id);
		manager.unwatchJobs([id]);
		await manager.drainDeliveries({ timeoutMs: 500 });
		// A settled answer resolves within the microtasks before the next macrotask.
		expect(await Promise.race([delivery, scheduler.yield().then(() => "unanswered")])).toBe(true);
	});

	// If this regresses, a result the owner's sink dropped untaken (its session disposed, or replaced by `/new`) counts
	// as delivered, also to a caller that asks only after the attempt (a worker's call over its link), and a guard
	// failure it carries reaches no one.
	test.each([
		["at once", (): boolean => false],
		["through its promise", async (): Promise<boolean> => false],
	] as const)(
		"answers a delivery false when the owner's sink answers %s that it dropped the result",
		async (_how, sink) => {
			const manager = new AsyncJobManager({});
			manager.registerDeliverySink("Main", sink);
			const id = manager.register("task", "dropped", async () => "result", { ownerId: "Main" });
			const delivery = manager.awaitDelivery(id);
			await manager.getJob(id)?.promise;
			await manager.drainDeliveries({ timeoutMs: 500 });
			expect(await delivery).toBe(false);
			expect(await manager.awaitDelivery(id)).toBe(false);
		},
	);

	// If this regresses, a finished job whose result nobody took counts as delivered once `/new` or a session switch
	// evicts it, and a guard failure the result carries reaches no one.
	test("answers false for a finished job evicted before its result was taken", async () => {
		const manager = new AsyncJobManager({});
		const id = manager.register("task", "untaken", async () => "result", { ownerId: "Parked" });
		const delivery = manager.awaitDelivery(id);
		manager.watchJobs([id]);
		await manager.getJob(id)?.promise;
		expect(manager.evictCompletedJobs({ ownerId: "Parked" })).toBe(1);
		expect(await Promise.race([delivery, scheduler.yield().then(() => "unanswered")])).toBe(false);
	});

	// If this regresses, a job cancelled once its body had already returned or thrown stores its outcome where no one
	// reads it, and its delivery stays unanswered until the row is evicted: a guard failure that outcome carries waits
	// that long for the sink.
	test.each([
		["returned", async (): Promise<string> => "result"],
		[
			"threw",
			async (): Promise<string> => {
				throw new Error("the body failed");
			},
		],
	] as const)("answers false at once for a job cancelled after its body %s", async (_how, body) => {
		const manager = new AsyncJobManager({});
		const id = manager.register("task", "cancelled", body, { ownerId: "Main" });
		const delivery = manager.awaitDelivery(id);
		expect(manager.cancel(id)).toBe(true);
		await manager.getJob(id)?.promise;
		expect(manager.getJob(id)?.status).toBe("cancelled");
		expect(await Promise.race([delivery, scheduler.yield().then(() => "unanswered")])).toBe(false);
		expect(await Promise.race([manager.awaitDelivery(id), scheduler.yield().then(() => "unanswered")])).toBe(false);
	});

	// If this regresses, a foreground job's delivery counts as taken as soon as the job ends, before its call returned
	// the result: a guard failure the result carries counts as delivered though the call may still drop the result.
	test("answers a finished foreground job's delivery true only once its call releases the result", async () => {
		const manager = new AsyncJobManager({});
		const id = manager.register("task", "foreground", async () => "result", { ownerId: "Main", foreground: true });
		const delivery = manager.awaitDelivery(id);
		await manager.getJob(id)?.promise;
		expect(await Promise.race([delivery, scheduler.yield().then(() => "unanswered")])).toBe("unanswered");
		manager.releaseForegroundJob(id);
		expect(await Promise.race([delivery, scheduler.yield().then(() => "unanswered")])).toBe(true);
	});

	// If this regresses, a foreground job its call cancelled counts as delivered once the call releases it, though the
	// cancelled job's outcome reaches no one.
	test("answers false for a foreground job its call cancelled, also once it releases the job", async () => {
		const manager = new AsyncJobManager({});
		const id = manager.register("task", "foreground", async () => "result", { ownerId: "Main", foreground: true });
		const job = manager.getJob(id)!;
		const delivery = manager.awaitDelivery(id);
		expect(manager.cancel(id)).toBe(true);
		manager.releaseForegroundJob(id);
		await job.promise;
		expect(await Promise.race([delivery, scheduler.yield().then(() => "unanswered")])).toBe(false);
	});

	// If this regresses, a foreground job promoted to the background counts as delivered from when it ended in the
	// foreground, though the owner's sink then drops its result: a guard failure the result carries reaches no one.
	test.each([
		["takes", true],
		["drops", false],
	] as const)(
		"answers a promoted foreground job's delivery as the owner's sink %s the result",
		async (_how, taken) => {
			const manager = new AsyncJobManager({});
			const received: string[] = [];
			manager.registerDeliverySink("Main", (_jobId, text) => {
				received.push(text);
				return taken ? undefined : false;
			});
			const id = manager.register("task", "foreground", async () => "result", { ownerId: "Main", foreground: true });
			const delivery = manager.awaitDelivery(id);
			await manager.getJob(id)?.promise;
			expect(manager.backgroundJob(id)).toBe(true);
			await manager.drainDeliveries({ timeoutMs: 500 });
			expect(received).toEqual(["result"]);
			expect(await Promise.race([delivery, scheduler.yield().then(() => "unanswered")])).toBe(taken);
		},
	);

	/**
	 * A manager whose owner sink answers as a session's does: it pauses in formatting, then answers "suppressed" where
	 * the delivery is suppressed by then, and takes the result otherwise. `duringFormat` runs in the pause on the first
	 * delivery, `afterCheck` between the sink's last check and its answer.
	 */
	function heldDelivery(hooks: { duringFormat?: (id: string) => void; afterCheck?: (id: string) => void }) {
		const manager = new AsyncJobManager({});
		const formatting = Promise.withResolvers<void>();
		const received: string[] = [];
		manager.registerDeliverySink("Main", async (jobId, text) => {
			if (received.length === 0) {
				hooks.duringFormat?.(jobId);
				await formatting.promise;
			}
			const suppressed = manager.isDeliverySuppressed(jobId);
			if (received.length === 0) hooks.afterCheck?.(jobId);
			received.push(text);
			return suppressed ? "suppressed" : undefined;
		});
		const id = manager.register("task", "held", async () => "result", { ownerId: "Main" });
		return { manager, id, received, delivery: manager.awaitDelivery(id), endFormatting: formatting.resolve };
	}

	// If this regresses, a result a wait's watch held back while the owner's sink formatted it counts as delivered,
	// though the wait then ended without taking it: the owner never receives it, and a guard failure it carries counts
	// as delivered.
	test("delivers again a result a watch held back during formatting once the wait ends untaken", async () => {
		const held = heldDelivery({ duringFormat: jobId => held.manager.watchJobs([jobId]) });
		await held.manager.getJob(held.id)?.promise;
		held.endFormatting();
		await held.manager.drainDeliveries({ timeoutMs: 500 });
		expect(await Promise.race([held.delivery, scheduler.yield().then(() => "unanswered")])).toBe("unanswered");
		held.manager.unwatchJobs([held.id]);
		await held.manager.drainDeliveries({ timeoutMs: 500 });
		expect(held.received).toEqual(["result", "result"]);
		expect(await held.delivery).toBe(true);
	});

	// If this regresses, a wait that ends while the owner's sink is answering "suppressed" leaves the result held with
	// no unwatch left to deliver it again: the owner never receives it.
	test("delivers again a held result whose wait ended while the sink answered", async () => {
		const held = heldDelivery({
			duringFormat: jobId => held.manager.watchJobs([jobId]),
			afterCheck: jobId => held.manager.unwatchJobs([jobId]),
		});
		await held.manager.getJob(held.id)?.promise;
		held.endFormatting();
		await held.manager.drainDeliveries({ timeoutMs: 500 });
		// The held attempt queues the result again as it ends, after the drain above saw the queue empty.
		await held.manager.drainDeliveries({ timeoutMs: 500 });
		expect(held.received).toEqual(["result", "result"]);
		expect(await Promise.race([held.delivery, scheduler.yield().then(() => "unanswered")])).toBe(true);
	});

	// If this regresses, a result the owner's sink held for a wait goes back to the queue after its row went while the
	// sink ran: an evicted job's result reaches the default sink, and a row that took the job's id gets the old result
	// delivered to its own owner, which also answers that row's delivery.
	test.each(["evicted", "replaced by a new row"] as const)(
		"drops a held result whose row was %s while the owner's sink ran",
		async how => {
			const unowned: string[] = [];
			const manager = new AsyncJobManager({
				onJobComplete: (_jobId, text) => {
					unowned.push(text);
				},
			});
			const received: string[] = [];
			const other: string[] = [];
			let replacement: Promise<boolean> | undefined;
			manager.registerDeliverySink("Main", (jobId, text) => {
				received.push(text);
				// A wait watches the job while the sink formats its result, so the sink answers that the wait holds it.
				manager.watchJobs([jobId]);
				// Before the sink answers, the row goes: evicted, and in its place a new row under the same id.
				manager.evictCompletedJobs();
				if (how === "replaced by a new row") {
					manager.register("task", "replacement", () => new Promise<string>(() => {}), {
						id: jobId,
						ownerId: "Other",
					});
					replacement = manager.awaitDelivery(jobId);
				}
				return "suppressed";
			});
			manager.registerDeliverySink("Other", (_jobId, text) => {
				other.push(text);
			});
			const id = manager.register("task", "held", async () => "result", { ownerId: "Main" });
			await manager.getJob(id)?.promise;
			await manager.drainDeliveries({ timeoutMs: 500 });
			await manager.drainDeliveries({ timeoutMs: 500 });
			const answered =
				replacement && (await Promise.race([replacement, scheduler.yield().then(() => "unanswered")]));
			expect({ received, unowned, other, answered }).toEqual({
				received: ["result"],
				unowned: [],
				other: [],
				answered: how === "evicted" ? undefined : "unanswered",
			});
		},
	);

	// If this regresses, an evicted job's sink that answers after a new job took the same id acts on the new job: it
	// answers the new job's delivery, consumes its result, or queues the old result again under its id.
	test.each([
		["takes", (answer: PromiseWithResolvers<boolean>) => answer.resolve(true)],
		["drops", (answer: PromiseWithResolvers<boolean>) => answer.resolve(false)],
		["fails on", (answer: PromiseWithResolvers<boolean>) => answer.reject(new Error("the sink's host went away"))],
	] as const)(
		"leaves a new job under the same id alone when an evicted job's sink %s the old result late",
		async (_how, settle) => {
			const manager = new AsyncJobManager({});
			const answer = Promise.withResolvers<boolean>();
			const called = Promise.withResolvers<void>();
			const received: string[] = [];
			manager.registerDeliverySink("Main", (_jobId, text) => {
				received.push(text);
				called.resolve();
				return answer.promise;
			});
			const id = manager.register("task", "old", async () => "old result", { ownerId: "Main" });
			await called.promise;
			expect(manager.evictCompletedJobs()).toBe(1);
			manager.register("task", "new", () => new Promise<string>(() => {}), { id, ownerId: "Main" });
			const delivery = manager.awaitDelivery(id);
			settle(answer);
			await manager.drainDeliveries({ timeoutMs: 500 });
			expect({
				answered: await Promise.race([delivery, scheduler.yield().then(() => "unanswered")]),
				consumed: manager.isJobResultConsumed(id),
				pending: manager.hasPendingDeliveries(),
				received,
			}).toEqual({ answered: "unanswered", consumed: false, pending: false, received: ["old result"] });
		},
	);

	// If this regresses, a result the owner's sink holds for a wait while the manager is disposed goes back to the
	// queue, and the dispose's drain delivers it again: its delivery counts as taken, though the session it went to is
	// being torn down, and a guard failure the result carries counts as delivered.
	test("delivers no held result again once its manager is disposing", async () => {
		const manager = new AsyncJobManager({});
		const formatting = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const received: string[] = [];
		manager.registerDeliverySink("Main", async (_jobId, text) => {
			received.push(text);
			if (received.length === 1) {
				entered.resolve();
				await formatting.promise;
				// A wait held the result while the sink formatted it, and ended before the sink answered.
				return "suppressed";
			}
			return true;
		});
		const id = manager.register("task", "held", async () => "result", { ownerId: "Main" });
		const delivery = manager.awaitDelivery(id);
		await entered.promise;
		const disposing = manager.dispose({ timeoutMs: 500 });
		formatting.resolve();
		await disposing;
		expect({
			received,
			answered: await Promise.race([delivery, scheduler.yield().then(() => "unanswered")]),
		}).toEqual({ received: ["result"], answered: false });
	});

	// If this regresses, a delivery retry that runs after retention evicted its job and a new job took the id acts on
	// the new job: the sink gets the new job's row for the old result, and the retry's answer settles the new job's
	// delivery and consumes its result.
	test.each(["still running", "finished with its own result"] as const)(
		"leaves a new job under the same id alone when an evicted job's delivery retry runs while the new job is %s",
		async how => {
			const now = Date.now;
			let skipped = 0;
			// The retry's backoff is skipped below, so it runs well inside the new job's retention.
			vi.spyOn(Date, "now").mockImplementation(() => now() + skipped);
			const manager = new AsyncJobManager({ retentionMs: 100 });
			const ownAnswer = Promise.withResolvers<boolean>();
			const retried = Promise.withResolvers<void>();
			const oldAttempts: { label?: string; current: boolean }[] = [];
			manager.registerDeliverySink("Main", (jobId, text, job) => {
				if (text === "B's result") return ownAnswer.promise;
				oldAttempts.push({ label: job?.label, current: job !== undefined && job === manager.getJob(jobId) });
				if (oldAttempts.length === 1) return Promise.reject(new Error("the sink's host is busy"));
				retried.resolve();
				return true;
			});
			const id = manager.register("task", "A", async () => "A's result", { ownerId: "Main" });
			await waitForCondition(() => oldAttempts.length === 1);
			await waitForJobEviction(manager, id);
			skipped = 60_000;
			manager.register(
				"task",
				"B",
				how === "still running" ? () => new Promise<string>(() => {}) : async () => "B's result",
				{ id, ownerId: "Main" },
			);
			const delivery = manager.awaitDelivery(id);
			await retried.promise;
			await scheduler.yield();
			expect({
				answered: await Promise.race([delivery, scheduler.yield().then(() => "unanswered")]),
				consumed: manager.isJobResultConsumed(id),
				retry: oldAttempts[1],
			}).toEqual({ answered: "unanswered", consumed: false, retry: { label: "A", current: false } });
			if (how === "finished with its own result") {
				ownAnswer.resolve(false);
				expect(await delivery).toBe(false);
			}
			await manager.dispose({ timeoutMs: 500 });
		},
	);

	// If this regresses, a delivery retry that finds its owner's sink gone dead-letters under the id after retention
	// evicted its job and a new job took the id: the new job's delivery answers false, though nothing delivered it.
	test("leaves a new job's delivery unanswered when an evicted job's retry finds no sink", async () => {
		const manager = new AsyncJobManager({ retentionMs: 100 });
		const failed = Promise.withResolvers<void>();
		const unregister = manager.registerDeliverySink("Main", () => {
			failed.resolve();
			return Promise.reject(new Error("the sink's host is busy"));
		});
		const id = manager.register("task", "A", async () => "A's result", { ownerId: "Main" });
		await failed.promise;
		unregister();
		await waitForJobEviction(manager, id);
		manager.register("task", "B", () => new Promise<string>(() => {}), { id, ownerId: "Other" });
		const delivery = manager.awaitDelivery(id);
		await waitForCondition(() => !manager.hasPendingDeliveries());
		expect(await Promise.race([delivery, scheduler.yield().then(() => "unanswered")])).toBe("unanswered");
		await manager.dispose({ timeoutMs: 500 });
	});

	// If this regresses, a job whose body throws before its first await fails before its row is in place: its delivery
	// is queued with no row, so the default sink's take settles nothing, and with no retention the eviction misses the
	// row, which then stays with its delivery unanswered.
	test.each([
		["the default sink takes its error text", 60_000, true],
		["no retention evicts it at once", 0, false],
	] as const)(
		"answers the delivery of a job whose body throws before its first await once %s",
		async (_how, retentionMs, answered) => {
			const received: string[] = [];
			const manager = new AsyncJobManager({
				retentionMs,
				onJobComplete: (_jobId, text) => {
					received.push(text);
				},
			});
			const id = manager.register("task", "throws at once", () => {
				throw new Error("the body refused at once");
			});
			const delivery = manager.awaitDelivery(id);
			await manager.drainDeliveries({ timeoutMs: 500 });
			expect({
				received,
				answered: await Promise.race([delivery, scheduler.yield().then(() => "unanswered")]),
			}).toEqual({ received: ["the body refused at once"], answered });
			await manager.dispose({ timeoutMs: 500 });
		},
	);
});
