/**
 * A subagent worker takes its queued job results and notices by asking main once, awaited, at the take; and the
 * reads a run's close, a bash `local://` path, an interactive dispose and a `wait` make of main are awaited too.
 * Each row holds main inside the read the worker used to block on, or races main's state against the take.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveLocalRoot } from "../../src/internal-urls/local-root";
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

const { start } = useOffMainWorker();

it(
	"control: an unconsumed queued result reaches the worker's transcript once",
	async () => {
		const { manager, probe } = await start();
		expect(await probe("keepRealResultReceipts")).toBe(true);
		const job = ownedJob(manager, "result");
		job.finish("receipt control result");
		await waitFor(async () => (await queuedCount(probe, "async-result", job.id)) === 1);
		expect(manager.isDeliveryPending(job.id)).toBe(true);
		await probe("prompt", "show result");
		await deliveriesSettled(manager, [job.id]);
		expect(await probe("deliveredResults")).toEqual([expect.stringContaining("receipt control result")]);
		expect(manager.isJobResultConsumed(job.id)).toBe(true);
	},
	ROW_TIMEOUT_MS,
);

it(
	"takes a queued result without waiting on main's stale reads",
	async () => {
		const { manager, probe, gate } = await start();
		expect(await probe("keepRealResultReceipts")).toBe(true);
		const job = ownedJob(manager, "result");
		job.finish("held-take result");
		await waitFor(async () => (await queuedCount(probe, "async-result", job.id)) === 1);
		gate.hold("isDeliverySuppressed");
		gate.hold("isJobResultConsumed");
		const taken = await measured(probe, () => probe("prompt", "show result"));
		expect(taken.value).toBe(true);
		await deliveriesSettled(manager, [job.id]);
		expect(await probe("deliveredResults")).toEqual([expect.stringContaining("held-take result")]);
		expect(taken.longestGapMs).toBeLessThan(WAITED_MS);
	},
	ROW_TIMEOUT_MS,
);

it(
	"drops a result main consumes after it queues and before the turn takes it",
	async () => {
		const { manager, probe } = await start();
		expect(await probe("keepRealResultReceipts")).toBe(true);
		const job = ownedJob(manager, "result");
		job.finish("only foreground sees this result");
		await waitFor(async () => (await queuedCount(probe, "async-result", job.id)) === 1);
		expect(manager.isDeliveryPending(job.id)).toBe(true);
		expect(manager.consumeJobResults([job.id])).toBe(1);
		await probe("prompt", "show result");
		await deliveriesSettled(manager, [job.id]);
		expect(await probe("deliveredResults")).toEqual([]);
	},
	ROW_TIMEOUT_MS,
);

it(
	"control: a staged notice builds once while the worker still owns its job",
	async () => {
		const { manager, probe } = await start();
		const job = ownedJob(manager, "notice");
		const row = manager.getJob(job.id)!;
		manager.notifyJob({ ...notice(row, "control hit") });
		await waitFor(async () => (await queuedCount(probe, "async-notify", job.id)) === 1);
		expect(await probe("stageNotices")).toBe(true);
		expect(await probe("buildStagedNotices")).toEqual([expect.stringContaining("control hit")]);
		expect(await probe("buildStagedNotices")).toEqual([]);
	},
	ROW_TIMEOUT_MS,
);

it(
	"never builds a notice for the old owner once main has handed its job off",
	async () => {
		const { manager, probe, gate } = await start();
		const job = ownedJob(manager, "notice");
		const row = manager.getJob(job.id)!;
		manager.notifyJob({ ...notice(row, "handoff hit") });
		await waitFor(async () => (await queuedCount(probe, "async-notify", job.id)) === 1);
		let built: Promise<unknown> | undefined;
		// The take runs after main served the hand-off and before its answer reaches the worker.
		gate.afterServing("transferJobs", () => {
			expect(manager.getJob(job.id)?.ownerId).toBe("Parent");
			built = probe("stageNotices").then(() => probe("buildStagedNotices"));
		});
		expect(await probe("handOff", "Parent")).toEqual([job.id]);
		expect(built).toBeDefined();
		expect(await built).toEqual([]);
	},
	ROW_TIMEOUT_MS,
);

it(
	"never builds an old run's notice once main gave its id to a new run",
	async () => {
		const { manager, probe } = await start();
		const first = ownedJob(manager, "old", { id: "notice-reused" });
		const row = manager.getJob(first.id)!;
		first.finish("done");
		await deliveriesSettled(manager, [first.id]);
		manager.notifyJob({ ...notice(row, "old hit") });
		await waitFor(async () => (await queuedCount(probe, "async-notify", first.id)) === 1);
		expect(manager.evictCompletedJobs({ ownerId: WORKER_AGENT_ID })).toBe(1);
		const next = ownedJob(manager, "new", { id: first.id });
		expect(manager.getJob(next.id)?.generation).not.toBe(row.generation);
		const [, built] = await Promise.all([probe("stageNotices"), probe("buildStagedNotices")]);
		expect(built).toEqual([]);
		// Where the take awaits main, the build above ran before the take landed: build what the take staged.
		expect(await probe("buildStagedNotices")).toEqual([]);
	},
	ROW_TIMEOUT_MS,
);

it.each(["handoff", "reuse"] as const)(
	"never builds a notice whose job main changes by a %s after it answered the take, before the worker builds it",
	async change => {
		const { manager, probe, gate } = await start();
		const job = ownedJob(manager, "notice", { id: `late-${change}` });
		const row = manager.getJob(job.id)!;
		if (change === "reuse") {
			job.finish("done");
			await deliveriesSettled(manager, [job.id]);
		}
		manager.notifyJob({ ...notice(row, "late change hit") });
		await waitFor(async () => (await queuedCount(probe, "async-notify", job.id)) === 1);
		let changed = false;
		// Main said take; it changes the job before the worker builds the notice it took.
		gate.afterServing("claimQueuedDeliveries", () => {
			if (change === "handoff") {
				expect(manager.transferJobs(WORKER_AGENT_ID, "Parent").map(moved => moved.id)).toEqual([job.id]);
			} else {
				expect(manager.evictCompletedJobs({ ownerId: WORKER_AGENT_ID })).toBe(1);
				const next = ownedJob(manager, "replacement", { id: job.id });
				expect(manager.getJob(next.id)?.generation).not.toBe(row.generation);
			}
			changed = true;
		});
		expect(await probe("stageNotices")).toBe(true);
		expect(changed).toBe(true);
		expect(await probe("buildStagedNotices")).toEqual([]);
	},
	ROW_TIMEOUT_MS,
);

it(
	"control: a worker wait consumes the result of the run it returns",
	async () => {
		const { manager, probe } = await start();
		const receipt = Promise.withResolvers<void>();
		const remove = manager.registerDeliverySink(WORKER_AGENT_ID, () => receipt.promise);
		try {
			const first = ownedJob(manager, "old", { id: "reusable-bash" });
			first.finish("first result");
			await waitFor(() => manager.getJob(first.id)?.status === "completed");
			expect(await probe("wait")).toContain("first result");
			expect(manager.isJobResultConsumed(first.id)).toBe(true);
		} finally {
			receipt.resolve();
			remove();
		}
	},
	ROW_TIMEOUT_MS,
);

it(
	"a wait that returns an old run leaves the result of the run that reused its id to be delivered",
	async () => {
		const { manager, probe, gate } = await start();
		const receipt = Promise.withResolvers<void>();
		const remove = manager.registerDeliverySink(WORKER_AGENT_ID, () => receipt.promise);
		try {
			const first = ownedJob(manager, "old", { id: "reusable-bash" });
			const oldGeneration = manager.getJob(first.id)!.generation;
			first.finish("first result");
			await waitFor(() => manager.getJob(first.id)?.status === "completed");
			let next: string | undefined;
			gate.afterServing("getJob", () => {
				expect(manager.evictCompletedJobs({ ownerId: WORKER_AGENT_ID })).toBe(1);
				next = ownedJob(manager, "replacement", { id: first.id }).id;
				expect(manager.getJob(first.id)?.generation).not.toBe(oldGeneration);
			});
			expect(await probe("wait")).toContain("first result");
			expect(next).toBeDefined();
			expect(manager.isDeliverySuppressed(first.id)).toBe(false);
		} finally {
			receipt.resolve();
			remove();
		}
	},
	ROW_TIMEOUT_MS,
);

it(
	"a wait does not report another owner's run that took its job's id after the wait chose the job",
	async () => {
		const { manager, probe, gate } = await start();
		const held = Promise.withResolvers<void>();
		const off = manager.registerDeliverySink(WORKER_AGENT_ID, () => held.promise);
		const offOther = manager.registerDeliverySink("OtherOwner", () => held.promise);
		try {
			const first = ownedJob(manager, "old", { id: "reused-after-choice" });
			const generation = manager.getJob(first.id)!.generation;
			first.finish("first result");
			await waitFor(() => manager.getJob(first.id)?.status === "completed");
			let replaced = false;
			// The wait chose the job: main answers its undelivered check, then gives the id to another owner's run.
			gate.afterServing("isDeliverySuppressed", () => {
				expect(manager.evictCompletedJobs({ ownerId: WORKER_AGENT_ID })).toBe(1);
				const other = manager.register("bash", "replacement", async () => "replacement result sentinel", {
					id: first.id,
					ownerId: "OtherOwner",
				});
				expect(other).toBe(first.id);
				expect(manager.getJob(other)?.generation).not.toBe(generation);
				gate.afterServing("getJob", () => {
					expect(manager.getJob(other)).toMatchObject({ status: "completed", ownerId: "OtherOwner" });
					replaced = true;
				});
			});
			const value = await probe("wait");
			expect(replaced).toBe(true);
			expect(value).toContain("first result");
			expect(value).not.toContain("replacement result sentinel");
			expect(manager.isDeliverySuppressed(first.id)).toBe(false);
		} finally {
			held.resolve();
			off();
			offOther();
		}
	},
	ROW_TIMEOUT_MS,
);

it(
	"a wait does not add the terminal tail of a run that took its job's id after the wait read the job",
	async () => {
		const { manager, probe, gate } = await start();
		const receipt = Promise.withResolvers<void>();
		const run = Promise.withResolvers<string>();
		const stop = manager.registerDeliverySink(WORKER_AGENT_ID, () => receipt.promise);
		try {
			const first = ownedJob(manager, "old", { id: "reused-with-tail" });
			const generation = manager.getJob(first.id)!.generation;
			first.finish("first result");
			await waitFor(() => manager.getJob(first.id)?.status === "completed");
			let reread = false;
			gate.afterServing("getJob", () => {
				expect(manager.evictCompletedJobs({ ownerId: WORKER_AGENT_ID })).toBe(1);
				const id = manager.register("bash", "replacement shell", () => run.promise, {
					id: first.id,
					ownerId: "OtherOwner",
					origin: "shellChild",
				});
				const row = manager.getJob(id)!;
				expect(id).toBe(first.id);
				expect(row.generation).not.toBe(generation);
				void manager.recordJobEndAsync(id, row.generation, {
					endTime: undefined,
					resultTail: {
						from: 1,
						streamId: 1,
						uri: "proc://reused-with-tail/stdout",
						lines: ["replacement terminal sentinel"],
					},
				});
				gate.afterServing("getJob", () => {
					expect(manager.getJob(id)?.ownerId).toBe("OtherOwner");
					expect(manager.getJob(id)?.resultTail?.lines).toEqual(["replacement terminal sentinel"]);
					reread = true;
				});
			});
			const value = await probe("wait");
			expect(reread).toBe(true);
			expect(value).toContain("first result");
			expect(value).not.toContain("replacement terminal sentinel");
			expect(manager.isDeliverySuppressed(first.id)).toBe(false);
		} finally {
			receipt.resolve();
			run.resolve("done");
			stop();
		}
	},
	ROW_TIMEOUT_MS,
);

it(
	"a wait does not report a job main handed to another owner after the wait chose it",
	async () => {
		const { manager, probe, gate } = await start();
		const held = Promise.withResolvers<void>();
		const off = manager.registerDeliverySink(WORKER_AGENT_ID, () => held.promise);
		const offParent = manager.registerDeliverySink("Parent", () => held.promise);
		try {
			const done = ownedJob(manager, "done", { id: "chosen-done" });
			done.finish("done result");
			await waitFor(() => manager.getJob(done.id)?.status === "completed");
			const moving = ownedJob(manager, "moving", { id: "chosen-moving" });
			const generation = manager.getJob(moving.id)!.generation;
			let moved = false;
			// The wait chose both jobs: main answers the undelivered check of the finished one, then hands the running one
			// to the parent, where it finishes. Its run is the one the wait chose; its owner is not.
			gate.afterServing("isDeliverySuppressed", () => {
				expect(manager.transferJobs(WORKER_AGENT_ID, "Parent").map(job => job.id)).toEqual([moving.id]);
				moving.finish("handed-off result sentinel");
				moved = true;
			});
			const value = await probe("wait");
			expect(moved).toBe(true);
			expect(manager.getJob(moving.id)).toMatchObject({ generation, ownerId: "Parent", status: "completed" });
			expect(value).toContain("done result");
			expect(value).not.toContain("handed-off result sentinel");
		} finally {
			held.resolve();
			off();
			offParent();
		}
	},
	ROW_TIMEOUT_MS,
);

it(
	"control: a plain prompt keeps the worker responsive",
	async () => {
		const { probe } = await start();
		const control = await measured(probe, () => probe("prompt", "control"));
		expect(control.value).toBe(true);
		expect(control.longestGapMs).toBeLessThan(WAITED_MS);
	},
	ROW_TIMEOUT_MS,
);

it(
	"a run's close reads main's newest job generation without holding the worker",
	async () => {
		const { probe, gate } = await start();
		gate.hold("latestGeneration");
		const result = await measured(probe, () => probe("prompt", "status?"));
		expect(result.value).toBe(true);
		await waitFor(async () => (await probe("runActive")) === false);
		expect(gate.count("latestGeneration")).toBeGreaterThan(0);
		expect(result.longestGapMs).toBeLessThan(WAITED_MS);
	},
	ROW_TIMEOUT_MS,
);

it(
	"a bash `local://` read awaits main's artifacts dir instead of holding the worker",
	async () => {
		const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "worker-bash-local-")));
		try {
			const { gate, probe } = await start();
			const root = resolveLocalRoot({ getArtifactsDir: () => dir });
			await fs.mkdir(root, { recursive: true });
			await fs.writeFile(path.join(root, "probe.txt"), "local-url-payload\n");
			const options = { getArtifactsDir: () => dir };
			// The worker's first shell starts before main is held: its start is no call to main, and under load it can
			// hold the worker's loop by itself.
			expect(await probe("bashLocal", options, dir, "echo warm")).toContain("warm");
			const first = gate.count(FUNCTION_CALL);
			const blocking = gate.blocking.length;
			gate.holdEvery(FUNCTION_CALL);
			const plain = await measured(probe, () => probe("bashLocal", options, dir, "echo control"));
			expect(plain.value).toContain("control");
			expect(gate.blocking.slice(blocking)).toEqual([]);
			expect(plain.longestGapMs).toBeLessThan(WAITED_MS);
			expect(gate.count(FUNCTION_CALL)).toBeGreaterThan(first);
			const beforeLocal = gate.count(FUNCTION_CALL);
			const local = await measured(probe, () => probe("bashLocal", options, dir, "cat local://probe.txt"));
			expect(local.value).toContain("local-url-payload");
			expect(gate.count(FUNCTION_CALL)).toBeGreaterThan(beforeLocal);
			expect(gate.blocking.slice(blocking)).toEqual([]);
			expect(local.longestGapMs).toBeLessThan(WAITED_MS);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	},
	ROW_TIMEOUT_MS,
);

it(
	"control: an external-host worker disposes without reading the shell reaper's running jobs",
	async () => {
		const { probe, gate } = await start();
		expect(await probe("lifecycle")).toBe("externalHost");
		const before = gate.count("getRunningJobs");
		gate.hold("getRunningJobs");
		const dispose = await measured(probe, () => probe("dispose"));
		expect(dispose.value).toBe(true);
		expect(gate.count("getRunningJobs")).toBe(before);
		expect(dispose.longestGapMs).toBeLessThan(WAITED_MS);
	},
	ROW_TIMEOUT_MS,
);

it(
	"an interactive worker's dispose awaits the shell reaper's running-jobs read",
	async () => {
		const { probe, gate } = await start({ interactive: true });
		expect(await probe("lifecycle")).toBe("interactive");
		const before = gate.count("getRunningJobs");
		gate.hold("getRunningJobs");
		const dispose = await measured(probe, () => probe("dispose"));
		expect(dispose.value).toBe(true);
		expect(gate.count("getRunningJobs")).toBeGreaterThan(before);
		expect(dispose.longestGapMs).toBeLessThan(WAITED_MS);
	},
	ROW_TIMEOUT_MS,
);

/** A `notify` batch for `row` carrying one matched line. */
function notice(row: { id: string; generation: number }, line: string) {
	return {
		id: row.id,
		generation: row.generation,
		command: "echo hit",
		pattern: "hit",
		lines: [line],
		omitted: 0,
		stopped: false,
	};
}
