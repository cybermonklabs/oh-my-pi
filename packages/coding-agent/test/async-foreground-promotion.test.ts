import { describe, expect, test } from "bun:test";
import { promoteRunningForegroundJob } from "@oh-my-pi/pi-coding-agent/async/auto-background";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";

describe("promoteRunningForegroundJob", () => {
	test("promotes a running foreground row and says how a refused row ended", async () => {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const gate = Promise.withResolvers<string>();
		const live = manager.register("bash", "live", () => gate.promise, { foreground: true });
		const cancelled = manager.register("bash", "cancelled", () => gate.promise, { foreground: true });
		const stopped = manager.register("bash", "stopped", () => gate.promise, { foreground: true });
		const settled = manager.register("bash", "settled", async () => "done", { foreground: true });
		await manager.getJob(settled)?.promise;
		expect(manager.cancel(cancelled)).toBeTrue();

		expect(promoteRunningForegroundJob(manager, live, { foregroundWindowSpent: true })).toBe("promoted");
		expect(manager.getJob(live)?.foregroundWindowSpent).toBeTrue();
		expect(promoteRunningForegroundJob(manager, cancelled, { foregroundWindowSpent: false })).toBe("ended");
		expect(promoteRunningForegroundJob(manager, settled, { foregroundWindowSpent: false })).toBe("settled");
		expect(promoteRunningForegroundJob(manager, "unknown", { foregroundWindowSpent: false })).toBe("ended");
		// A caller that knows its job is being stopped refuses it, and the row stops with it.
		expect(promoteRunningForegroundJob(manager, stopped, { foregroundWindowSpent: false, stopped: true })).toBe(
			"ended",
		);
		expect(manager.getJob(stopped)?.status).toBe("cancelled");
		// A refused row is released, so it never shows as a background job.
		expect(manager.getJob(settled)).toBeUndefined();

		gate.resolve("released");
		await manager.waitForAll();
		expect(manager.getAllJobs().map(job => job.id)).toEqual([live]);
		await manager.dispose();
	});
});
