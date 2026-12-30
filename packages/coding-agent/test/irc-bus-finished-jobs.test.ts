import { afterEach, beforeEach, expect, it } from "bun:test";
import { heapStats } from "bun:jsc";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { commitOffer, resultOwner } from "./helpers/async-result-owner";

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

afterEach(() => {
	IrcBus.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** Live `Map` objects on the JS heap after a full collection. */
function liveMaps(): number {
	Bun.gc(true);
	return heapStats().objectTypeCounts.Map ?? 0;
}

// A session with IRC on keeps the process-wide bus. Once a subagent's task job has settled and been
// evicted, the process must hold nothing of that job beyond the subagent's registry record. Regressed: a
// long session that runs many subagents grows its memory with every finished subagent and never gets it back.
it("the IRC bus keeps no per-agent state for task jobs that have settled and been evicted", async () => {
	IrcBus.global();
	const manager = new AsyncJobManager({ retentionMs: 0, maxRunningJobs: 0 });
	const ownerBinding = resultOwner("0-Main");
	let accepted = 0;
	manager.registerDeliverySink(ownerBinding, (_id, _text, _job, receipt) => {
		const outcome = commitOffer(manager, receipt);
		if (outcome.kind === "adopted") accepted += 1;
		return outcome;
	});
	try {
		const jobs = 2_000;
		// One job first, so state created once per process is not counted against the jobs.
		manager.register("task", "warm-up", async () => ({ text: "done" }), { agentId: "WarmUp", ownerBinding });
		await manager.waitForAll();
		expect(await manager.drainDeliveries({ timeoutMs: 1000 })).toBe(true);
		expect(accepted).toBe(1);
		const before = liveMaps();

		for (let i = 0; i < jobs; i++) {
			manager.register("task", `job ${i}`, async () => ({ text: "done" }), {
				agentId: `Sub${i}`,
				ownerBinding,
			});
		}
		await manager.waitForAll();
		expect(await manager.drainDeliveries({ timeoutMs: 1000 })).toBe(true);
		expect(accepted).toBe(jobs + 1);

		expect(manager.getAllJobs()).toHaveLength(0);
		// Generous bound: one live Map per finished job means the bus remembers every job.
		expect(liveMaps() - before).toBeLessThan(jobs / 10);
	} finally {
		await manager.dispose();
	}
});
