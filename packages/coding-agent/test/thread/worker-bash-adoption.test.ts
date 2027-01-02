/** An `o2ctl services add` on a worker reads main's running shell jobs with an awaited call. */
import { expect, it } from "bun:test";
import { measured, ROW_TIMEOUT_MS, useOffMainWorker, WAITED_MS } from "../helpers/worker-off-main";

const { start } = useOffMainWorker();

it(
	"services add rejects another agent's shell job without blocking its worker",
	async () => {
		const { gate, manager, probe } = await start();
		const pid = process.pid + 10_000;
		const release = Promise.withResolvers<string>();
		const job = manager.register("bash", "other owner's shell job", () => release.promise, {
			origin: "shellChild",
			ownerId: "OtherOwner",
			process: { command: "test fixture", cwd: process.cwd(), adoptablePid: pid, pids: () => [pid] },
		});
		try {
			// The worker's first bash call loads and starts its shell; that work is not a read of main.
			expect(await probe("bashAdoption", "echo warm")).toContain("warm");
			gate.hold("getRunningJobs");
			const control = await measured(probe, () => probe("bashAdoption", "echo plain bash control"));
			expect(control.value).toContain("plain bash control");
			expect(gate.count("getRunningJobs")).toBe(0);
			expect(control.longestGapMs).toBeLessThan(WAITED_MS);
			const attempt = await measured(probe, () => probe("bashAdoption", `o2ctl services add adoption-check ${pid}`));
			expect(attempt.value).toContain("belongs to another agent's shell job");
			expect(manager.getJob(job)?.ownerId).toBe("OtherOwner");
			expect(gate.count("getRunningJobs")).toBeGreaterThan(0);
			expect(attempt.longestGapMs).toBeLessThan(WAITED_MS);
		} finally {
			release.resolve("test complete");
		}
	},
	ROW_TIMEOUT_MS,
);
