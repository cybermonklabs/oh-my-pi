/**
 * A subagent worker's `wait`, `cancel` and `proc://` calls read main's job manager, agent registry and IRC bus. Main's
 * event loop can be busy then, and a blocking call to main holds the whole worker, with every subagent on it, until
 * main is free. Each row holds main while it serves every call of one method the worker makes, and checks that the
 * worker's event loop kept running, that the call's answer is the one the blocking reads gave, and that the worker
 * did make that call (so the hold had something to hold). The first row is the control: a blocking call from the same
 * worker waits out the hold.
 */
import { describe, expect, it, vi } from "bun:test";
import type { JobOutputSet } from "../../src/async/job-output";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { waitFor } from "../helpers/t-coding-agen-34";
import {
	HOLD_MS,
	measured,
	ownedJob,
	type Started,
	useOffMainWorker,
	WAITED_MS,
	WORKER_AGENT_ID,
} from "../helpers/worker-off-main";

const { start: startWorker, mainSession } = useOffMainWorker();

/** Per-row deadline: main is held once per call of the method, a few calls in all, with slack for a loaded host. */
const ROW_TIMEOUT_MS = 12 * HOLD_MS + 20_000;

/** Time a wait gets to report a job that settled while it set up; it reports one at once. */
const SETUP_WAKE_MS = 10_000;

/** One open output stream of one line, as a shell job's output set lists it; its lines are not read here. */
const ONE_STREAM: JobOutputSet = {
	list: async () => [
		{
			id: 0,
			kind: "output",
			label: "output",
			lines: 1,
			partial: false,
			firstKeptLine: 0,
			bytes: 6,
			open: true,
			binary: false,
		},
	],
	readLines: async () => undefined,
};

/** A running job of main owned by the worker's agent and run by the child agent `agentId`. */
function agentJob(started: Started, agentId: string): string {
	const done = Promise.withResolvers<string>();
	return started.manager.register("task", agentId, () => done.promise, { ownerId: WORKER_AGENT_ID, agentId });
}

describe("a subagent worker's job wait while main's event loop is held", () => {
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

	for (const method of [
		"getAllJobs",
		"getJob",
		"watchJobs",
		"awaitsHold",
		"get",
		"onJobsChanged",
		"hasWidgets",
		"isDeliverySuppressed",
		"consumeJobResultsAt",
		"isDeliverySuperseded",
	]) {
		it(
			`returns the job's result without waiting for main's answer to ${method}`,
			async () => {
				const { probe, gate, manager } = await startWorker();
				const job = ownedJob(manager, "build");
				gate.holdEvery(method);
				const { value, longestGapMs } = await measured(probe, async () => {
					const waited = probe("wait");
					// The wait's last step before it blocks is the hold it places on main.
					await waitFor(() => gate.count("awaitsHold") > 0, ROW_TIMEOUT_MS);
					job.finish("build done");
					return waited;
				});
				expect(gate.count(method)).toBeGreaterThan(0);
				expect(longestGapMs).toBeLessThan(WAITED_MS);
				expect(value).toContain("build done");
			},
			ROW_TIMEOUT_MS,
		);
	}

	it(
		"returns the result of a job that settles while the wait still sets up on main",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const job = ownedJob(manager, "build");
			// The job settles once main placed the wait's hold, before the wait reads the job again and blocks.
			gate.afterServing("awaitsHold", () => job.finish("build done"));
			const value = await Promise.race([probe("wait"), Bun.sleep(SETUP_WAKE_MS).then(() => "no wake")]);
			expect(value).toContain("build done");
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"spends a job's foreground window credit on main without waiting for main's answer",
		async () => {
			const { probe, gate, manager } = await startWorker();
			const job = ownedJob(manager, "build");
			const row = manager.getJob(job.id);
			if (!row) throw new Error("job row missing");
			row.foregroundWindowSpent = true;
			gate.holdEvery("setForegroundWindowSpent");
			const { value, longestGapMs } = await measured(probe, async () => {
				const waited = probe("wait", "ladder");
				await waitFor(() => gate.count("awaitsHold") > 0, ROW_TIMEOUT_MS);
				job.finish("build done");
				return waited;
			});
			expect(gate.count("setForegroundWindowSpent")).toBe(1);
			expect(row.foregroundWindowSpent).toBe(false);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
			expect(value).toContain("build done");
		},
		ROW_TIMEOUT_MS,
	);

	for (const method of ["lastMessageAt", "awaitsBlockedVia"]) {
		it(
			`reports a child blocked on the caller without waiting for main's answer to ${method}`,
			async () => {
				const started = await startWorker();
				const { probe, gate } = started;
				agentJob(started, "Kid");
				AgentRegistry.global().register({
					id: "Kid",
					displayName: "Kid",
					kind: "sub",
					parentId: WORKER_AGENT_ID,
					session: null,
					status: "running",
					runsElsewhere: true,
				});
				AgentRegistry.global().awaits.hold("Kid", [WORKER_AGENT_ID], { interruptible: true, message: true });
				gate.holdEvery(method);
				const { value, longestGapMs } = await measured(probe, () => probe("wait"));
				expect(gate.count(method)).toBeGreaterThan(0);
				expect(longestGapMs).toBeLessThan(WAITED_MS);
				expect(value).toContain("cannot finish before you act");
			},
			ROW_TIMEOUT_MS,
		);
	}
});

describe("a subagent worker's reply wait while main's event loop is held", () => {
	for (const method of [
		"get",
		"unansweredSends",
		"awaitsBlockedVia",
		"awaitsBlocksOn",
		"read",
		"take",
		"subscribeRunState",
		"awaitsHold",
	]) {
		it(
			`ends once the agent asked can no longer reply, without waiting for main's answer to ${method}`,
			async () => {
				const { probe, gate } = await startWorker();
				const registry = AgentRegistry.global();
				// The worker's agent in main's registry, with its session, as a subagent homed on a worker is.
				await probe("register");
				const peer = await mainSession("Peer");
				registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: peer, status: "running" });
				// `Peer` holds the question `Worker` asked for a turn of its own, so it can still answer.
				let holdsQuestion = true;
				vi.spyOn(peer, "hasQueuedIrcFrom").mockImplementation(() => holdsQuestion);
				IrcBus.global().park({ from: WORKER_AGENT_ID, to: "Peer", body: "which codeword?" });
				gate.holdEvery(method);
				const { value, longestGapMs } = await measured(probe, async () => {
					const waited = probe("replyWait");
					await waitFor(() => registry.awaits.blocksOn(WORKER_AGENT_ID, "Peer", 0), ROW_TIMEOUT_MS);
					// `Peer` drops the question and starts waiting on someone else: no reply can come.
					holdsQuestion = false;
					registry.awaits.hold("Peer", ["Other"], { interruptible: true });
					return waited;
				});
				expect(gate.count(method)).toBeGreaterThan(0);
				expect(longestGapMs).toBeLessThan(WAITED_MS);
				expect(value).toContain("`Peer`");
			},
			ROW_TIMEOUT_MS,
		);
	}
});

describe("a subagent worker's cancel and proc:// calls while main's event loop is held", () => {
	for (const method of [
		"getAllJobs",
		"getJob",
		"watchJobs",
		"cancel",
		"consumeJobResultsAt",
		"isDeliverySuperseded",
	]) {
		it(
			`cancels its job without waiting for main's answer to ${method}`,
			async () => {
				const { probe, gate, manager } = await startWorker();
				const job = ownedJob(manager, "build");
				gate.holdEvery(method);
				const { value, longestGapMs } = await measured(probe, () => probe("cancel", job.id));
				expect(gate.count(method)).toBeGreaterThan(0);
				expect(longestGapMs).toBeLessThan(WAITED_MS);
				expect(value).toContain(`Cancelled background job ${job.id}`);
				expect(manager.getJob(job.id)?.status).toBe("cancelled");
			},
			ROW_TIMEOUT_MS,
		);
	}

	it(
		"kills a jobless agent registration without waiting for main's registry reads or its unregister",
		async () => {
			const { probe, gate } = await startWorker();
			AgentRegistry.global().register({
				id: "Idle",
				displayName: "Idle",
				kind: "sub",
				parentId: WORKER_AGENT_ID,
				session: null,
				status: "idle",
				runsElsewhere: true,
			});
			const blocking = gate.blocking.length;
			const reads = gate.count("list");
			gate.holdEvery("get");
			gate.holdEvery("list");
			gate.holdEvery("unregister");
			const { value, longestGapMs } = await measured(probe, () => probe("cancel", "Idle"));
			expect(value).toContain("Idle");
			expect(value).not.toContain("not found");
			expect(gate.count("list")).toBeGreaterThan(reads);
			expect(gate.blocking.slice(blocking)).toEqual([]);
			expect(longestGapMs).toBeLessThan(WAITED_MS);
		},
		ROW_TIMEOUT_MS,
	);

	for (const method of ["getAllJobs", "list", "staleAcceptedRuns", "getJob", "cancel"]) {
		it(
			`kills its job through proc:// without waiting for main's answer to ${method}`,
			async () => {
				const { probe, gate, manager } = await startWorker();
				const job = ownedJob(manager, "build");
				gate.holdEvery(method);
				const { value, longestGapMs } = await measured(probe, () => probe("procKill", job.id));
				expect(gate.count(method)).toBeGreaterThan(0);
				expect(longestGapMs).toBeLessThan(WAITED_MS);
				expect(value).toContain(`Cancelled background job ${job.id}`);
				expect(manager.getJob(job.id)?.status).toBe("cancelled");
			},
			ROW_TIMEOUT_MS,
		);
	}

	for (const method of ["getAllJobs", "getJob"]) {
		it(
			`reads its job through proc:// without waiting for main's answer to ${method}`,
			async () => {
				const { probe, gate, manager } = await startWorker();
				const job = ownedJob(manager, "build");
				gate.holdEvery(method);
				const { value, longestGapMs } = await measured(probe, () => probe("procRead", job.id));
				expect(gate.count(method)).toBeGreaterThan(0);
				expect(longestGapMs).toBeLessThan(WAITED_MS);
				expect(value).toContain(job.id);
			},
			ROW_TIMEOUT_MS,
		);
	}

	for (const method of ["getAllJobs", "getJob"]) {
		it(
			`lists its job's streams through proc:// without waiting for main's answer to ${method}`,
			async () => {
				const { probe, gate, manager } = await startWorker();
				const job = ownedJob(manager, "build", { outputs: ONE_STREAM });
				gate.holdEvery(method);
				const { value, longestGapMs } = await measured(probe, () => probe("procStreams", job.id));
				expect(gate.count(method)).toBeGreaterThan(0);
				expect(longestGapMs).toBeLessThan(WAITED_MS);
				expect(value).toContain(`proc://${job.id}/streams/0 output open 1 lines`);
			},
			ROW_TIMEOUT_MS,
		);
	}
});
