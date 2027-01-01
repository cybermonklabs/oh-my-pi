/**
 * The native job limit a subagent worker's shell run gets from main's free slots, read with an awaited call: a finite
 * count, 0 included, is a limit, and no cap (a configured cap of 0) gives the shell none.
 */
import { expect, it } from "bun:test";
import { measured, ownedJob, ROW_TIMEOUT_MS, useOffMainWorker, WAITED_MS } from "../helpers/worker-off-main";

const { start } = useOffMainWorker();

it(
	"keeps zero free slots as a limit when a finite job cap is full",
	async () => {
		const { manager, probe } = await start({ maxRunningJobs: 1 });
		ownedJob(manager, "fills the single slot");
		expect(manager.availableSlots).toBe(0);
		expect(await probe("shellLimit")).toEqual({ unlimited: false, slots: 0 });
	},
	ROW_TIMEOUT_MS,
);

it(
	"passes the shell no limit when the configured job cap is zero, without waiting for main",
	async () => {
		const { manager, probe, gate } = await start({ maxRunningJobs: 0 });
		ownedJob(manager, "already running");
		expect(manager.availableSlots).toBe(Number.POSITIVE_INFINITY);
		gate.hold("availableSlots");
		const limit = await measured(probe, () => probe("shellLimit"));
		expect(limit.value).toEqual({ unlimited: true, slots: null });
		expect(gate.count("availableSlots")).toBe(1);
		expect(limit.longestGapMs).toBeLessThan(WAITED_MS);
		const jobId = String(await probe("shellJob", "( /bin/sleep 1; echo child ) & echo started"));
		expect(manager.getJob(jobId)?.origin).toBe("shellChild");
		await manager.getJob(jobId)?.promise;
	},
	ROW_TIMEOUT_MS,
);
