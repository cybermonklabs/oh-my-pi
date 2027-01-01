import { describe, expect, it } from "bun:test";
import { Shell } from "@oh-my-pi/pi-natives";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { shellJobController, type ShellJobLaunch } from "@oh-my-pi/pi-coding-agent/exec/shell-job-controller";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { useSessionHarness } from "../helpers/agent-session-8";

// `service start pid=N` adopts a lone background program by the pid its shell job reports
// (`ShellJobController.prepareAdoption`). A URL in the program's environment (`REDIS_URL=redis://…`)
// makes the shell resolve it before the spawn; the job must still be adoptable by the program's pid, or the
// adoption is refused as a compound job.
describe.skipIf(process.platform === "win32")("service start pid=N with a URL in the environment", () => {
	const harness = useSessionHarness();
	it.each([
		"REDIS_URL=redis://127.0.0.1:6379 nohup /bin/sleep 120 >/dev/null 2>&1 &",
		"REDIS_URL=redis://127.0.0.1:6379 /bin/sleep 120 >/dev/null 2>&1 &",
	])("adopts the program %s started by its pid", async command => {
		// A daemon the session starts is this test's own, shut down at its end.
		await using _daemon = await IsolatedDaemon.create();
		const manager = new AsyncJobManager({ backgroundLifecycle: "interactive" });
		const sessionManager = SessionManager.inMemory(harness.cwd);
		const tools: ToolSession = {
			settings: Settings.isolated(),
			asyncJobManager: manager,
			backgroundLifecycle: "interactive",
			cwd: harness.cwd,
			hasUI: false,
			getAgentId: () => "Main",
			getSessionId: () => sessionManager.getSessionId(),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		};
		const { session } = harness.create({
			sessionManager,
			config: { agentId: "Main", asyncJobManager: manager, evalToolSession: tools },
		});
		try {
			await new BashTool(tools).execute("launch", { command });
			const [row] = manager.getRunningJobs({ ownerId: "Main" });
			expect(row?.origin).toBe("shellChild");
			const pid = await waitFor(() => row?.process?.pids()[0], "the program's pid", 10_000);
			// Before the fix: "pid N is part of a compound shell job; start the service with name instead".
			expect(await shellJobController(manager).prepareAdoption(pid, { ownerId: "Main" })).toBeFunction();
			expect(row?.process?.adoptablePid).toBe(pid);
		} finally {
			try {
				await session.dispose();
			} finally {
				// An interactive manager cancels the job's whole tree, however far the test got.
				await manager.dispose();
			}
		}
	});
});

function launchFor(manager: AsyncJobManager): ShellJobLaunch {
	return {
		manager,
		ownerId: "Main",
		sessionId: "adopt",
		toolCallId: "launch",
		cwd: process.cwd(),
		startedAt: Date.now(),
		timeout: { kind: "omitted" },
		strictScope: false,
		lifecycle: "interactive",
	};
}

describe.skipIf(process.platform === "win32")("service start pid=N for a shell job's program", () => {
	it("adopts a program by the pid the shell decides after it reported the job", async () => {
		await using _daemon = await IsolatedDaemon.create();
		// Every URL lookup waits for the gate, so the program's launch outlasts the run's wait for it.
		const gate = Promise.withResolvers<void>();
		const shell = new Shell({
			filesystem: {
				nativeLocalPaths: true,
				handler: async () => {
					await gate.promise;
					return {};
				},
			},
		});
		const manager = new AsyncJobManager({ backgroundLifecycle: "interactive" });
		const controller = shellJobController(manager);
		const launch = launchFor(manager);
		try {
			const admission = controller.admit(shell, launch);
			const { jobs } = await shell.run({
				command: "ROW_URL=gate://row /bin/sleep 120 >/dev/null 2>&1 &",
				observeJobs: true,
			});
			const [job] = controller.publish(shell, jobs, launch, admission);
			expect(job?.pid).toBeUndefined();
			gate.resolve();
			const [row] = manager.getRunningJobs({ ownerId: "Main" });
			const pid = await waitFor(() => row?.process?.pids()[0], "the program's pid", 10_000);
			// Before the fix: "pid N is part of a compound shell job; start the service with name instead".
			expect(await controller.prepareAdoption(pid, { ownerId: "Main" })).toBeFunction();
			expect(row?.process?.adoptablePid).toBe(pid);
		} finally {
			gate.resolve();
			await manager.dispose();
		}
	});

	it("refuses a program of a compound job without waiting", async () => {
		await using _daemon = await IsolatedDaemon.create();
		const shell = new Shell();
		const manager = new AsyncJobManager({ backgroundLifecycle: "interactive" });
		const controller = shellJobController(manager);
		const launch = launchFor(manager);
		try {
			const admission = controller.admit(shell, launch);
			const { jobs } = await shell.run({
				command: "/bin/sleep 120 | /bin/cat >/dev/null 2>&1 &",
				observeJobs: true,
			});
			controller.publish(shell, jobs, launch, admission);
			const [row] = manager.getRunningJobs({ ownerId: "Main" });
			const pid = await waitFor(() => row?.process?.pids()[0], "a pid of the pipeline", 10_000);
			const started = Date.now();
			// Sync at the join, where this refusal already held: an async call either way.
			const adoption = (async () => controller.prepareAdoption(pid, { ownerId: "Main" }))();
			await expect(adoption).rejects.toThrow("part of a compound shell job");
			expect(Date.now() - started).toBeLessThan(1_000);
		} finally {
			await manager.dispose();
		}
	});

	// While its command still runs (`o2ctl services add NAME PID` in the same command), the job has no row yet:
	// the adoption looks the pid up in the running shell, and still takes only a lone program's pid.
	it.each([
		["a lone program", "/bin/sleep 120 >/dev/null 2>&1 & /bin/sleep 3", true],
		["a program of a group", "{ /bin/sleep 120; } >/dev/null 2>&1 & /bin/sleep 3", false],
	] as const)("during its command, adopts only a lone program: %s", async (_name, command, adoptable) => {
		await using _daemon = await IsolatedDaemon.create();
		const shell = new Shell();
		const manager = new AsyncJobManager({ backgroundLifecycle: "interactive" });
		const controller = shellJobController(manager);
		const launch = launchFor(manager);
		const admission = controller.admit(shell, launch);
		const run = shell.run({ command, observeJobs: true });
		try {
			const pid = await waitFor(
				() => shell.heldProcesses().find(p => p.job !== undefined)?.pid,
				"the background program's pid",
				10_000,
			);
			const adoption = (async () => controller.prepareAdoption(pid, { ownerId: "Main" }))();
			// Before the fix, the group's program was adopted as well.
			if (adoptable) expect(await adoption).toBeFunction();
			else await expect(adoption).rejects.toThrow("part of a compound shell job");
		} finally {
			const { jobs } = await run;
			controller.publish(shell, jobs, launch, admission);
			await manager.dispose();
		}
	});
});
