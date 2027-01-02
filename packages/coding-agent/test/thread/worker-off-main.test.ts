/**
 * A subagent worker's session reads main's job manager and agent registry for result deliveries, job notices, its
 * run's end and hand-offs. Main's event loop can be busy then (a long synchronous task, a blocked loop), and a blocking
 * call to main holds the whole worker, with every subagent on it, until main is free. These rows hold main while it
 * serves one such read and measure the worker's own event loop: it must keep running, and the outcome must be the one
 * the blocking read gave. The first row is the control: a blocking call from the same worker waits out the hold.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AsyncJobManager } from "../../src/async/job-manager";
import type { LocalProtocolOptions } from "../../src/internal-urls/local-root";
import { IrcBus } from "../../src/irc/bus";
import { JobWidgets } from "../../src/job-widgets/registry";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { stalledWaiters } from "../../src/session/stalled-waiters";
import { waitFor } from "../helpers/t-coding-agen-34";
import {
	deliveriesSettled,
	FUNCTION_CALL,
	measured,
	ownedJob,
	queuedCount,
	ROW_TIMEOUT_MS,
	useOffMainWorker,
	WAITED_MS,
	WORKER_AGENT_ID,
} from "../helpers/worker-off-main";

const { start: startWorker } = useOffMainWorker();

/** A shell command whose background job ends after its own background child, which outlives it. */
const SURVIVING_CHILD = "( (/bin/sleep 3; echo late) & /bin/sleep 0.2; echo early ) & echo started";

/** A `notify` match of job `id` on main, for the row generation `generation` (its current one by default). */
function notify(manager: AsyncJobManager, id: string, generation = manager.getJob(id)?.generation ?? -1): void {
	manager.notifyJob({ id, generation, pattern: "hit", lines: ["hit"], omitted: 0, stopped: false });
}

describe("a subagent worker's reads of main while main's event loop is held", () => {
	it(
		"control: a blocking call from the worker waits out the hold",
		async () => {
			const { probe, gate } = await startWorker();
			gate.hold("list");
			const { longestGapMs } = await measured(probe, () => probe("listAgents"));
			expect(longestGapMs).toBeGreaterThanOrEqual(WAITED_MS);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"delivers a finished job's result once without waiting for main's answer on its delivery state",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const job = ownedJob(manager, "build");
			gate.hold("isDeliverySuppressed");
			const { longestGapMs } = await measured(probe, async () => {
				job.finish("build done");
				await deliveriesSettled(manager, [job.id]);
			});
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			expect(await queuedCount(probe, "async-result", job.id)).toBe(1);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"delivers each member of a released wave once while the first member's read of main is held",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const first = ownedJob(manager, "first", { deliveryGroup: "wave" });
			const second = ownedJob(manager, "second", { deliveryGroup: "wave" });
			first.finish("first done");
			// The first member's push waits for its sibling: the wave releases both back to back.
			await waitFor(() => manager.getJob(first.id)?.status === "completed");
			gate.hold("getAllJobs");
			const { longestGapMs } = await measured(probe, async () => {
				second.finish("second done");
				// A second leader would queue its copies before the deliveries it serves settle.
				await deliveriesSettled(manager, [first.id, second.id]);
			});
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			expect(await queuedCount(probe, "async-result", first.id)).toBe(1);
			expect(await queuedCount(probe, "async-result", second.id)).toBe(1);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"delivers each member of a wave once when the first member's read of main fails",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const first = ownedJob(manager, "first", { deliveryGroup: "wave" });
			const second = ownedJob(manager, "second", { deliveryGroup: "wave" });
			first.finish("first done");
			await waitFor(() => manager.getJob(first.id)?.status === "completed");
			// The first of the worker's reads of the wave's rows is held, then fails; its delivery retries.
			const getAllJobs = manager.getAllJobs.bind(manager);
			let failed = false;
			vi.spyOn(manager, "getAllJobs").mockImplementation(filter => {
				if (gate.serving === "getAllJobs" && !failed) {
					failed = true;
					throw new Error("read failed");
				}
				return getAllJobs(filter);
			});
			gate.hold("getAllJobs");
			const { longestGapMs } = await measured(probe, async () => {
				second.finish("second done");
				// The failed member's delivery retries after the back-off (500 ms and up) and settles too.
				await deliveriesSettled(manager, [first.id, second.id]);
			});
			expect(failed).toBe(true);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			expect(await queuedCount(probe, "async-result", first.id)).toBe(1);
			expect(await queuedCount(probe, "async-result", second.id)).toBe(1);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"delivers each member of a wave once when the first member finds its result held back as it leads",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const first = ownedJob(manager, "first", { deliveryGroup: "wave" });
			const second = ownedJob(manager, "second", { deliveryGroup: "wave" });
			first.finish("first done");
			await waitFor(() => manager.getJob(first.id)?.status === "completed");
			// The worker asks main twice whether a `wait` holds the first member's result back: at the delivery's first
			// check, then as that member leads the wave. The second answer says it does; the delivery retries.
			const isDeliverySuppressed = manager.isDeliverySuppressed.bind(manager);
			let asked = 0;
			vi.spyOn(manager, "isDeliverySuppressed").mockImplementation(jobId => {
				if (gate.serving === "isDeliverySuppressed" && jobId === first.id && ++asked === 2) return true;
				return isDeliverySuppressed(jobId);
			});
			gate.hold("getAllJobs");
			const { longestGapMs } = await measured(probe, async () => {
				second.finish("second done");
				await deliveriesSettled(manager, [first.id, second.id]);
			});
			expect(asked).toBeGreaterThanOrEqual(2);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			expect(await queuedCount(probe, "async-result", first.id)).toBe(1);
			expect(await queuedCount(probe, "async-result", second.id)).toBe(1);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"queues a job's notice without waiting for main's answer on the job's row",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const job = ownedJob(manager, "watch");
			gate.hold("getJob");
			const { longestGapMs } = await measured(probe, async () => {
				notify(manager, job.id);
				await waitFor(async () => (await queuedCount(probe, "async-notify", job.id)) > 0);
			});
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			expect(await queuedCount(probe, "async-notify", job.id)).toBe(1);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"opens a job's notify channel without waiting for main's answer, and routes its batch through main",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const job = ownedJob(manager, "watch");
			gate.hold("getJob");
			const { longestGapMs } = await measured(probe, async () => {
				await probe("openNotify", job.id);
				await waitFor(async () => (await queuedCount(probe, "async-notify", job.id)) > 0);
			});
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			expect(await queuedCount(probe, "async-notify", job.id)).toBe(1);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"reads its run's wake sources and running jobs without waiting for main",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const job = ownedJob(manager, "build");
			// Main's wake answer, and the stalled-waiter read a worker once made on its own.
			gate.hold("ownerWake");
			gate.hold("awaitsWaitersOn");
			const sources = await measured(probe, () => probe("readWakeSources"));
			expect(sources.value).toEqual([job.id]);
			expect(sources.longestGapMs).toBeLessThan(WAITED_MS);
			// The rows read now, or the running rows a worker once read.
			gate.hold("getAllJobs");
			gate.hold("getRunningJobs");
			const running = await measured(probe, () => probe("readRunningJobs"));
			expect(running.value).toEqual([job.id]);
			expect(running.longestGapMs).toBeLessThan(WAITED_MS);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"starts a wake turn without waiting for main, and registers its job with main",
		async () => {
			const { probe, gate, manager } = await startWorker();
			await probe("armWakeMonitor", "Owner");
			// The start reads the agent's ref (its parent) and registers the job the owner's wake turn reports through.
			gate.hold("get");
			gate.hold("register");
			const { value, longestGapMs } = await measured(probe, () => probe("wakeTurnStart", "Owner"));
			expect(value).toBe(true);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			const jobs = manager.getAllJobs().filter(job => job.ownerId === "Owner");
			expect(jobs.map(job => [job.type, job.agentId])).toEqual([["task", WORKER_AGENT_ID]]);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"publishes a shell run's background job and its surviving child, and ends both, without waiting for main",
		async () => {
			const { probe, gate, manager } = await startWorker();
			// The run's free-slot read; each job's register; the parent's read of its row at its end, the child's read of
			// its parent's row as it is published, and the child's read of its own row at its end.
			gate.holdEvery("availableSlots");
			gate.holdEvery("register");
			gate.holdEvery("getJob");
			const { value: ids, longestGapMs } = await measured(probe, async () => {
				const parentId = String(await probe("shellJob", SURVIVING_CHILD));
				await manager.getJob(parentId)?.promise;
				const owned = manager.getAllJobs().filter(job => job.type === "bash" && job.ownerId === WORKER_AGENT_ID);
				await Promise.all(owned.map(job => job.promise));
				return owned.map(job => job.id);
			});
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			expect(ids.map(id => manager.getJob(id)?.status)).toEqual(["completed", "completed"]);
			expect(gate.count("getJob")).toBeGreaterThanOrEqual(3);
		},
		2 * ROW_TIMEOUT_MS,
	);

	it(
		"hands its jobs to its parent without waiting for main",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const job = ownedJob(manager, "build");
			gate.hold("transferJobs");
			const { value, longestGapMs } = await measured(probe, () => probe("handOff", "Parent"));
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			expect(value).toEqual([job.id]);
			expect(manager.getJob(job.id)?.ownerId).toBe("Parent");
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"closes its jobs and then evicts its finished rows as its session ends, without waiting for main",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const running = ownedJob(manager, "running");
			const finished = ownedJob(manager, "finished");
			finished.finish("done");
			await waitFor(() => manager.getJob(finished.id)?.status === "completed");
			gate.hold("closeOwnerJobs");
			const { longestGapMs } = await measured(probe, () => probe("dispose"));
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			expect(manager.getJob(running.id)?.status).toBe("cancelled");
			expect(manager.getJob(finished.id)).toBeUndefined();
			const closed = gate.served.indexOf("closeOwnerJobs");
			expect(closed).toBeGreaterThanOrEqual(0);
			expect(gate.served.indexOf("evictCompletedJobs", closed)).toBeGreaterThan(closed);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"reads the wake at its final answer's stop boundary without waiting for main",
		async () => {
			const { probe, gate } = await startWorker();
			// The stop boundary's asides read the wake first; the stop pass reads it again after.
			gate.hold("ownerWake");
			const { longestGapMs } = await measured(probe, () => probe("prompt", "status?"));
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			expect(gate.count("ownerWake")).toBeGreaterThanOrEqual(2);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"reads the wake in its stop pass without waiting for main",
		async () => {
			const { probe, gate } = await startWorker();
			// The stop pass's read is the run end's second: the stop boundary's asides read the wake first.
			gate.hold("ownerWake", 2);
			const { longestGapMs } = await measured(probe, () => probe("prompt", "status?"));
			expect(gate.count("ownerWake")).toBeGreaterThanOrEqual(2);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"reads the wake before an idle compaction without waiting for main",
		async () => {
			const { probe, gate, manager } = await startWorker();
			// A running job of the agent's: the wake read finds it, and the compaction waits for the run.
			ownedJob(manager, "build");
			gate.hold("ownerWake");
			const { longestGapMs } = await measured(probe, () => probe("idleCompaction"));
			expect(gate.count("ownerWake")).toBe(1);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"keeps a paused run open when a wake lands on main while the run check's read is in flight",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const job = ownedJob(manager, "build");
			await probe("prompt", "start");
			// The running job holds the run open, paused.
			expect(await probe("runActive")).toBe(true);
			// Main answers the check's read, then a child of the worker's agent starts running before the reply leaves.
			gate.afterServing("ownerWake", () => {
				AgentRegistry.global().register({
					id: "Kid",
					displayName: "Kid",
					kind: "sub",
					parentId: WORKER_AGENT_ID,
					session: null,
					status: "running",
					runsElsewhere: true,
				});
			});
			const reads = gate.count("ownerWake");
			manager.cancel(job.id);
			// The check reads main once; the child's start comes in while that read is in flight, so it reads again.
			// A check that decides on the first answer ends the run instead.
			await waitFor(async () => gate.count("ownerWake") >= reads + 2 || (await probe("runActive")) === false);
			// Main's replies reach the worker ahead of this call: the check has decided by the time it answers.
			expect(await probe("runActive")).toBe(true);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"control: a paused run closes once nothing can wake it",
		async () => {
			const { probe, manager } = await startWorker();
			const job = ownedJob(manager, "build");
			await probe("prompt", "start");
			expect(await probe("runActive")).toBe(true);
			manager.cancel(job.id);
			await waitFor(async () => (await probe("runActive")) === false);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"answers the stalled waiters as main's own read does, with a waiter added and removed between reads",
		async () => {
			const { probe, gate } = await startWorker();
			const registry = AgentRegistry.global();
			registry.register({
				id: "Kid",
				displayName: "Kid",
				kind: "sub",
				parentId: WORKER_AGENT_ID,
				session: null,
				status: "running",
				runsElsewhere: true,
			});
			const ids = () => stalledWaiters(registry, WORKER_AGENT_ID).map(waiter => waiter.id);
			expect(ids()).toEqual([]);
			expect(await probe("stalledWaiters", WORKER_AGENT_ID)).toEqual(ids());
			// A reply wait of the child on this agent: its turn's end does not release it.
			const release = registry.awaits.hold("Kid", [WORKER_AGENT_ID], { interruptible: true, message: true });
			expect(ids()).toEqual(["Kid"]);
			// Main's answer, or the awaits read a worker once made to work it out on its own.
			gate.hold("stalledWaiters");
			gate.hold("awaitsWaitersOn");
			const held = await measured(probe, () => probe("stalledWaiters", WORKER_AGENT_ID));
			expect(held.value).toEqual(ids());
			expect(held.longestGapMs).toBeLessThan(WAITED_MS);
			release();
			expect(ids()).toEqual([]);
			expect(await probe("stalledWaiters", WORKER_AGENT_ID)).toEqual(ids());
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"reads a shell run's file-change privacy without waiting for main's artifacts dir",
		async () => {
			const { probe, gate } = await startWorker();
			const artifactsDir = path.resolve("off-main-artifacts");
			// Main's `local://` options, as a subagent launched from main gets them: the worker reads their getter
			// on main.
			const options: LocalProtocolOptions = { getArtifactsDir: () => artifactsDir };
			const reads = gate.count(FUNCTION_CALL);
			gate.hold(FUNCTION_CALL);
			const { value, longestGapMs } = await measured(probe, () => probe("filePrivacy", options, artifactsDir));
			expect(gate.count(FUNCTION_CALL)).toBe(reads + 1);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			expect(value).toBe(true);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"starts a new session without waiting for main's count of its running jobs",
		async () => {
			const { probe, gate } = await startWorker();
			const reads = gate.count("getAllJobs");
			const blocking = gate.blocking.length;
			// Awaited, the count is `getAllJobs` narrowed to running rows; blocking, it is `getRunningJobs`.
			gate.hold("getAllJobs");
			gate.hold("getRunningJobs");
			const { value, longestGapMs } = await measured(probe, () => probe("newSession"));
			expect(value).toBe(true);
			expect(gate.count("getAllJobs")).toBe(reads + 1);
			expect(gate.blocking.slice(blocking)).toEqual([]);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"refuses a broadcast leg once its agent parked, without waiting for main's registry",
		async () => {
			const { probe, gate } = await startWorker();
			await probe("register");
			expect(AgentRegistry.global().setStatus(WORKER_AGENT_ID, "parked")).toBe(true);
			const reads = gate.count("get");
			const blocking = gate.blocking.length;
			gate.hold("get");
			const { value, longestGapMs } = await measured(probe, () => probe("deliverBroadcast", "parked"));
			expect(value).toBe("stopped");
			expect(gate.count("get")).toBe(reads + 1);
			expect(gate.blocking.slice(blocking)).toEqual([]);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"ends a kept-alive run without waiting for main: its ref read and its idle status",
		async () => {
			const { probe, gate } = await startWorker();
			await probe("register");
			const reads = gate.count("get");
			const writes = gate.count("setStatus");
			gate.hold("get");
			gate.hold("setStatus");
			const { longestGapMs } = await measured(probe, () => probe("finalize"));
			expect(gate.count("get")).toBe(reads + 1);
			expect(gate.count("setStatus")).toBe(writes + 1);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			// The answer the blocking calls gave: main's ref is idle, in main's lifecycle.
			const ref = AgentRegistry.global().get(WORKER_AGENT_ID);
			expect(ref?.status).toBe("idle");
			expect(ref && AgentLifecycleManager.global().has(WORKER_AGENT_ID, ref)).toBe(true);
		},
		ROW_TIMEOUT_MS,
	);
});

/**
 * A worker opens its subscriptions on main (a session's job results and settles, the agent registry and awaits; a watch
 * of main's job changes or job widgets) with awaited calls, and drops them with notifications. Main serves a worker's
 * frames in the order the worker sent them, so each subscription is in place on main before main serves anything the
 * worker sends after it, and gone before anything sent after the drop.
 */
describe("a subagent worker's subscriptions on main while main's event loop is held", () => {
	it.each(["registerDeliverySink", "onJobSettled", "onDeliverySettled", "subscribe", "awaitsSubscribe"])(
		"opens its session without waiting for main to serve %s",
		async method => {
			let before = 0;
			const { gate, openGapMs } = await startWorker({
				atOpen: held => {
					before = held.count(method);
					held.hold(method);
				},
			});
			expect(gate.count(method)).toBeGreaterThan(before);
			expect(gate.blocking).not.toContain(method);
			expect(openGapMs).toBeLessThan(WAITED_MS);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"disposes its session without waiting for main to drop its subscriptions",
		async () => {
			const { probe, gate } = await startWorker();
			const blocking = gate.blocking.length;
			const notes = gate.notes.length;
			gate.holdEvery(FUNCTION_CALL);
			const { longestGapMs } = await measured(probe, () => probe("dispose"));
			expect(gate.blocking.slice(blocking)).toEqual([]);
			// The agent registry's and the awaits' unsubscribes reached main, as notifications.
			expect(gate.notes.slice(notes).filter(method => method === FUNCTION_CALL).length).toBeGreaterThanOrEqual(2);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"watches main's job changes without waiting for main to open the watch",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const blocking = gate.blocking.length;
			const opens = gate.count("onJobsChanged");
			gate.hold("onJobsChanged");
			const { longestGapMs } = await measured(probe, () => probe("watchJobs"));
			expect(gate.count("onJobsChanged")).toBe(opens + 1);
			expect(gate.blocking.slice(blocking)).toEqual([]);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			// The watch is in place on main: a job that ends there reaches it.
			ownedJob(manager, "build").finish("build done");
			await waitFor(async () => Number(await probe("jobChanges")) > 0);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"watches main's job widgets without waiting for main to open the watch",
		async () => {
			const { probe, gate, manager } = await startWorker();
			manager.widgets = new JobWidgets();
			const blocking = gate.blocking.length;
			const opens = gate.count("widgetSubscribe");
			gate.hold("widgetSubscribe");
			const { longestGapMs } = await measured(probe, () => probe("watchWidgets"));
			expect(gate.count("widgetSubscribe")).toBe(opens + 1);
			expect(gate.blocking.slice(blocking)).toEqual([]);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"detaches its agent's message receiver without waiting for main",
		async () => {
			const { probe, gate } = await startWorker();
			await probe("attachReceiver");
			expect(IrcBus.global().hasReceiver(WORKER_AGENT_ID)).toBe(true);
			const blocking = gate.blocking.length;
			gate.holdEvery(FUNCTION_CALL);
			const { longestGapMs } = await measured(probe, () => probe("detachReceiver"));
			expect(gate.blocking.slice(blocking)).toEqual([]);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			// Main ran the detach before it served the worker's answer to the probe.
			expect(IrcBus.global().hasReceiver(WORKER_AGENT_ID)).toBe(false);
		},
		ROW_TIMEOUT_MS,
	);
});

/**
 * A job notice on a worker is built from the worker's copy of main's row, which can be one change behind: such a
 * notice may only come late or show an older status. A result's delivery reads main at the point it decides. Each row
 * puts a change on main while the worker's copy or read is behind, and checks that no notice or result is lost,
 * delivered twice, or reaches an agent that no longer owns the job.
 */
describe("a subagent worker's job notices and results while main's state changes before the take", () => {
	it(
		"reads a notice's job as ended when main ended the job before the take",
		async () => {
			const { probe, manager } = await startWorker();
			const job = ownedJob(manager, "watch");
			notify(manager, job.id);
			await waitFor(async () => (await queuedCount(probe, "async-notify", job.id)) === 1);
			manager.cancel(job.id);
			// The take asks main, which answers that the job no longer runs.
			expect(await probe("stageNotices")).toBe(true);
			expect(await probe("noticeRunning", job.id)).toBe(false);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"drops a notice queued before its job moved to the parent",
		async () => {
			const { probe, manager } = await startWorker();
			const job = ownedJob(manager, "watch");
			notify(manager, job.id);
			await waitFor(async () => (await queuedCount(probe, "async-notify", job.id)) === 1);
			expect(await probe("handOff", "Parent")).toEqual([job.id]);
			expect(manager.getJob(job.id)?.ownerId).toBe("Parent");
			expect(await probe("stageNotices")).toBe(true);
			expect(await probe("buildStagedNotices")).toEqual([]);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"drops a notice of a job whose id main reused for a new job after it answered the notice's read",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const id = "bash-reused";
			manager.register("bash", "first", async () => "first done", { id, ownerId: WORKER_AGENT_ID });
			await deliveriesSettled(manager, [id]);
			const first = manager.getJob(id)?.generation ?? -1;
			let second: { id: string; finish(text: string): void } | undefined;
			// Main answers the notice's row read with the first job, then ends its row and starts a new job under its id.
			gate.afterServing("getJob", () => {
				manager.evictCompletedJobs({ ownerId: WORKER_AGENT_ID });
				second = ownedJob(manager, "second", { id });
			});
			notify(manager, id, first);
			await waitFor(() => second !== undefined);
			const reused = manager.getJob(id)?.generation;
			expect(reused).not.toBe(first);
			notify(manager, id);
			await waitFor(async () => (await queuedCount(probe, "async-notify", id)) === 2);
			// The take keeps only the new job's notice: main says the first one's row is gone.
			expect(await probe("stageNotices")).toBe(true);
			expect(await probe("noticeGeneration", id)).toBe(reused);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"delivers a result once when a watch on it begins while the delivery reads main and ends later",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const job = ownedJob(manager, "build");
			// A `wait` starts watching the result after main answered the delivery's row read, before its watch read.
			gate.afterServing("getJob", () => manager.watchJobs([job.id]));
			job.finish("build done");
			await deliveriesSettled(manager, [job.id]);
			expect(await queuedCount(probe, "async-result", job.id)).toBe(0);
			// The watch ends without taking the result: its delivery comes back.
			manager.unwatchJobs([job.id]);
			await deliveriesSettled(manager, [job.id]);
			expect(await queuedCount(probe, "async-result", job.id)).toBe(1);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"does not deliver a result that was taken on main while the delivery read main",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const job = ownedJob(manager, "build");
			// A foreground snapshot takes the result after main answered the delivery's row read.
			gate.afterServing("getJob", () => manager.consumeJobResults([job.id]));
			job.finish("build done");
			await deliveriesSettled(manager, [job.id]);
			expect(manager.isJobResultConsumed(job.id)).toBe(true);
			expect(await queuedCount(probe, "async-result", job.id)).toBe(0);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"takes a queued result at a turn with one awaited claim instead of blocking reads of main",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const job = ownedJob(manager, "build");
			job.finish("build done");
			await deliveriesSettled(manager, [job.id]);
			expect(await queuedCount(probe, "async-result", job.id)).toBe(1);
			gate.hold("isDeliverySuppressed");
			gate.hold("claimQueuedDeliveries");
			const { longestGapMs } = await measured(probe, () => probe("prompt", "status?"));
			expect(gate.count("claimQueuedDeliveries")).toBeGreaterThan(0);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
		},
		ROW_TIMEOUT_MS,
	);
});
