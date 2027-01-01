/**
 * A subagent worker's dispose keeps the completed background results it owes the transcript, and asks main about them
 * by awaited calls. A queued result no take has claimed is claimed from main in one call and written before the
 * dispose detaches, and also where only the dispose's start runs; one main refuses is not written. A result still
 * formatting at a dispose for an ending process is checked against main by an awaited call too. Each row holds main
 * inside the call the dispose makes.
 */
import { expect, it } from "bun:test";
import { waitFor } from "../helpers/t-coding-agen-34";
import {
	deliveriesSettled,
	HOLD_MS,
	measured,
	ownedJob,
	queuedCount,
	ROW_TIMEOUT_MS,
	useOffMainWorker,
	WAITED_MS,
	WORKER_AGENT_ID,
} from "../helpers/worker-off-main";

const { start } = useOffMainWorker();

/** Longer than a result a follow-up carries inline, so its format step allocates an artifact. */
const LONG_OUTPUT = "x".repeat(128_000);

it(
	"control: a result a turn took is in the transcript already, and the dispose asks main about nothing",
	async () => {
		const { manager, probe, gate } = await start();
		expect(await probe("keepRealResultReceipts")).toBe(true);
		const job = ownedJob(manager, "result");
		job.finish("taken by a turn");
		await waitFor(async () => (await queuedCount(probe, "async-result", job.id)) === 1);
		await probe("prompt", "show result");
		await deliveriesSettled(manager, [job.id]);
		expect(await probe("deliveredResults")).toEqual([expect.stringContaining("taken by a turn")]);
		const before = gate.count("claimQueuedDeliveries");
		expect(await probe("disposeKeeping")).toEqual([]);
		expect(gate.count("claimQueuedDeliveries")).toBe(before);
	},
	ROW_TIMEOUT_MS,
);

it(
	"keeps at dispose a queued result no take claimed, claiming it from main without holding the worker",
	async () => {
		const { manager, probe, gate } = await start();
		expect(await probe("keepRealResultReceipts")).toBe(true);
		const job = ownedJob(manager, "result");
		job.finish("queued at dispose");
		await waitFor(async () => (await queuedCount(probe, "async-result", job.id)) === 1);
		const before = gate.count("claimQueuedDeliveries");
		gate.hold("claimQueuedDeliveries");
		gate.hold("isDeliverySuppressed");
		gate.hold("isJobResultConsumed");
		const disposal = await measured(probe, () => probe("disposeKeeping"));
		expect(disposal.value).toEqual([expect.stringContaining("queued at dispose")]);
		expect(gate.count("claimQueuedDeliveries")).toBe(before + 1);
		await deliveriesSettled(manager, [job.id]);
		// The dispose's own-job cleanup evicts the job after the claim consumed it: main records it as delivered.
		const evicted = manager.getEvictedJob(job.id);
		expect(evicted ? evicted.delivered : manager.isJobResultConsumed(job.id)).toBe(true);
		expect(disposal.longestGapMs).toBeLessThan(WAITED_MS);
	},
	ROW_TIMEOUT_MS,
);

it(
	"waits at dispose for main's late answer to its claim, and writes the held result before it detaches",
	async () => {
		const { manager, probe, gate } = await start();
		expect(await probe("keepRealResultReceipts")).toBe(true);
		const job = ownedJob(manager, "result");
		job.finish("answered late at dispose");
		await waitFor(async () => (await queuedCount(probe, "async-result", job.id)) === 1);
		const before = gate.count("claimQueuedDeliveries");
		// Main answers the claim after the dispose's other calls, its loop free: only a dispose that waits keeps it.
		gate.deferNext("claimQueuedDeliveries", HOLD_MS * 2);
		expect(await probe("disposeKeeping")).toEqual([expect.stringContaining("answered late at dispose")]);
		expect(gate.count("claimQueuedDeliveries")).toBe(before + 1);
	},
	ROW_TIMEOUT_MS,
);

it(
	"keeps a held result when only the dispose's start runs, once main answers its claim",
	async () => {
		const { manager, probe, gate } = await start();
		expect(await probe("keepRealResultReceipts")).toBe(true);
		const job = ownedJob(manager, "result");
		job.finish("kept with no full dispose");
		await waitFor(async () => (await queuedCount(probe, "async-result", job.id)) === 1);
		const before = gate.count("claimQueuedDeliveries");
		gate.hold("claimQueuedDeliveries");
		const begun = await measured(probe, () => probe("beginDisposeKeeping", HOLD_MS * 4));
		expect(begun.value).toEqual([expect.stringContaining("kept with no full dispose")]);
		// Written by the dispose's claim, not by main's retry of a delivery the clear rejected.
		expect(gate.count("claimQueuedDeliveries")).toBe(before + 1);
		expect(await probe("deliveredResults")).toEqual([expect.stringContaining("kept with no full dispose")]);
		await deliveriesSettled(manager, [job.id]);
		expect(manager.isJobResultConsumed(job.id)).toBe(true);
		expect(begun.longestGapMs).toBeLessThan(WAITED_MS);
	},
	ROW_TIMEOUT_MS,
);

it(
	"does not write at dispose a queued result main consumed before the dispose claimed it",
	async () => {
		const { manager, probe, gate } = await start();
		expect(await probe("keepRealResultReceipts")).toBe(true);
		const job = ownedJob(manager, "result");
		job.finish("consumed before dispose");
		await waitFor(async () => (await queuedCount(probe, "async-result", job.id)) === 1);
		expect(manager.consumeJobResults([job.id])).toBe(1);
		const before = gate.count("claimQueuedDeliveries");
		expect(await probe("disposeKeeping")).toEqual([]);
		expect(gate.count("claimQueuedDeliveries")).toBe(before + 1);
	},
	ROW_TIMEOUT_MS,
);

it(
	"does not write at dispose a queued result whose job id main gave to a new run",
	async () => {
		const { manager, probe, gate } = await start();
		expect(await probe("keepRealResultReceipts")).toBe(true);
		const first = ownedJob(manager, "old", { id: "reused-at-dispose" });
		const oldGeneration = manager.getJob(first.id)!.generation;
		first.finish("old run's result");
		await waitFor(async () => (await queuedCount(probe, "async-result", first.id)) === 1);
		expect(manager.evictCompletedJobs({ ownerId: WORKER_AGENT_ID })).toBe(1);
		const next = ownedJob(manager, "new", { id: first.id });
		expect(manager.getJob(next.id)?.generation).not.toBe(oldGeneration);
		const before = gate.count("claimQueuedDeliveries");
		expect(await probe("disposeKeeping")).toEqual([]);
		expect(gate.count("claimQueuedDeliveries")).toBe(before + 1);
	},
	ROW_TIMEOUT_MS,
);

it(
	"keeps a result still formatting at a dispose for an ending process, reading main without holding the worker",
	async () => {
		const { manager, probe, gate } = await start();
		expect(await probe("holdArtifact")).toBe(true);
		const job = ownedJob(manager, "long");
		job.finish(`formatting at dispose\n${LONG_OUTPUT}`);
		expect(await probe("artifactHeld")).toBe(true);
		const before = gate.count("isDeliverySuppressed");
		gate.holdEvery("isDeliverySuppressed");
		const disposal = await measured(probe, () => probe("disposeKeeping", "sigterm"));
		expect(disposal.value).toEqual([
			expect.stringMatching(/formatting at dispose[\s\S]*\[Full output not saved: the session closed before/),
		]);
		expect(gate.count("isDeliverySuppressed")).toBeGreaterThan(before);
		expect(disposal.longestGapMs).toBeLessThan(WAITED_MS);
		expect(await probe("releaseArtifact")).toBe(true);
	},
	ROW_TIMEOUT_MS,
);
