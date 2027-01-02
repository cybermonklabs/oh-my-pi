import { describe, expect, it, spyOn, vi } from "bun:test";
import { Shell, type ShellJobPid } from "@oh-my-pi/pi-natives";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as daemonClient from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { DaemonClient, DaemonOp } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { shellJobController, type ShellJobLaunch } from "@oh-my-pi/pi-coding-agent/exec/shell-job-controller";
import { adoptService } from "@oh-my-pi/pi-coding-agent/launch/services";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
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
			expect((await shellJobController(manager).prepareAdoption(pid, { ownerId: "Main" }))?.retire).toBeFunction();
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
			expect((await controller.prepareAdoption(pid, { ownerId: "Main" }))?.retire).toBeFunction();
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
			if (adoptable) expect((await adoption)?.retire).toBeFunction();
			else await expect(adoption).rejects.toThrow("part of a compound shell job");
		} finally {
			const { jobs } = await run;
			controller.publish(shell, jobs, launch, admission);
			await manager.dispose();
		}
	});
});

const PID = 4_321;
const TOKEN = 7;

/** A shell whose job `TOKEN` holds program `PID` and decides its pid by `decide`; nothing here reaches the OS. */
function fakeShell(decide: () => ShellJobPid | null): { shell: Shell; exit(): void } {
	let held = [{ pid: PID, job: TOKEN, detached: false }];
	const shell = { onJobEvent() {}, heldProcesses: () => held, jobPid: decide } as unknown as Shell;
	return {
		shell,
		exit: () => {
			held = [];
		},
	};
}

// During its command (the job has no row yet), against a shell that decides the job's pid as a test says.
describe("service start pid=N against the shell's decision", () => {
	it("reports a decision still pending after the wait as such, on a wall clock that stands still", async () => {
		const manager = new AsyncJobManager({ backgroundLifecycle: "interactive" });
		const controller = shellJobController(manager);
		const admission = controller.admit(fakeShell(() => ({ pending: true })).shell, launchFor(manager));
		// The wait ends by a monotonic clock: a wall clock that stands still or steps back does not hold it.
		const now = spyOn(Date, "now").mockReturnValue(Date.now());
		try {
			const adoption = (async () => controller.prepareAdoption(PID, { ownerId: "Main" }))();
			await expect(adoption).rejects.toThrow(
				`the shell is still deciding whether pid ${PID} is its job's lone program`,
			);
		} finally {
			now.mockRestore();
			admission.release();
			await manager.dispose();
		}
	}, 10_000);

	it("refuses once the job stops running the pid while its decision is awaited", async () => {
		const manager = new AsyncJobManager({ backgroundLifecycle: "interactive" });
		const controller = shellJobController(manager);
		let asked = 0;
		const { shell, exit } = fakeShell(() => (++asked < 3 ? { pending: true } : { pid: PID, pending: false }));
		const admission = controller.admit(shell, launchFor(manager));
		try {
			const adoption = (async () => controller.prepareAdoption(PID, { ownerId: "Main" }))();
			exit();
			await expect(adoption).rejects.toThrow(`pid ${PID} is no longer a running program of its shell job`);
		} finally {
			admission.release();
			await manager.dispose();
		}
	});

	it.each([
		["its program exited", (exit: () => void, _release: () => void) => exit()],
		["its command ended without a row for it", (_exit: () => void, release: () => void) => release()],
	] as const)("a confirm refuses once the job no longer runs the pid: %s", async (_name, change) => {
		const manager = new AsyncJobManager({ backgroundLifecycle: "interactive" });
		const controller = shellJobController(manager);
		const { shell, exit } = fakeShell(() => ({ pid: PID, pending: false }));
		const admission = controller.admit(shell, launchFor(manager));
		try {
			const adoption = await controller.prepareAdoption(PID, { ownerId: "Main" });
			expect(adoption?.retire).toBeFunction();
			adoption?.confirm();
			change(exit, () => admission.release());
			expect(() => adoption?.confirm()).toThrow(`pid ${PID} is no longer a running program of its shell job`);
		} finally {
			admission.release();
			await manager.dispose();
		}
	});

	it("looks at the job again as the adopt request goes out, after the daemon connection", async () => {
		const manager = new AsyncJobManager({ backgroundLifecycle: "interactive" });
		const retire = vi.fn(() => undefined);
		// The job changes hands while the daemon connection is made.
		let owned = true;
		const prepare = spyOn(shellJobController(manager), "prepareAdoption").mockResolvedValue({
			confirm: () => {
				if (!owned) throw new ToolError(`pid ${PID} is no longer a running program of its shell job`);
			},
			retire,
		});
		const ops: DaemonOp["op"][] = [];
		const client = {
			onCompletion: () => () => {},
			onNotify: () => () => {},
			onReconnect: () => () => {},
			close() {},
			// As the real client: the check runs right before the request is written.
			request: async (operation: DaemonOp, _signal?: AbortSignal, beforeSend?: () => void) => {
				beforeSend?.();
				ops.push(operation.op);
				throw new Error(`unexpected daemon op ${operation.op}`);
			},
		} as unknown as DaemonClient;
		const daemon = spyOn(daemonClient, "daemonClient").mockImplementation(async () => {
			owned = false;
			return client;
		});
		const session = {
			cwd: process.cwd(),
			hasUI: false,
			getAgentId: () => "Main",
			getSessionId: () => "Main",
			getSessionFile: () => null,
			asyncJobManager: manager,
			settings: Settings.isolated({ "launch.enabled": true }),
		} as unknown as ToolSession;
		try {
			await expect(adoptService(session, "adopted", PID)).rejects.toThrow(
				`pid ${PID} is no longer a running program of its shell job`,
			);
			expect(ops).toEqual([]);
			expect(retire).not.toHaveBeenCalled();
		} finally {
			daemon.mockRestore();
			prepare.mockRestore();
			await manager.dispose();
		}
	});
});

// The adoption's last look runs inside the daemon client, between the connection and the write of the request.
describe.skipIf(process.platform === "win32")("daemon requests with a check as they go out", () => {
	it("sends nothing when the check throws on a live connection, and sends once it passes", async () => {
		await using _daemon = await IsolatedDaemon.create();
		const client = await daemonClient.daemonClient();
		const scope = { kind: "session", id: "adopt-check" } as const;
		const registration = { op: "register", kind: "external", scope, label: "row", pid: process.pid } as const;
		// Read at the check: the welcome exists only on a connection.
		let daemonAtCheck: number | undefined;
		const refused = client.request({ ...registration, key: "refused" }, undefined, () => {
			daemonAtCheck = client.welcome.daemon.pid;
			throw new ToolError("the job changed hands");
		});
		await expect(refused).rejects.toThrow("the job changed hands");
		let checks = 0;
		await client.request({ ...registration, key: "sent" }, undefined, () => {
			checks++;
		});
		const { units } = await client.request({ op: "list", scope });
		expect(daemonAtCheck).toBeGreaterThan(0);
		expect(checks).toBe(1);
		expect(units.map(unit => unit.key)).toEqual(["sent"]);
	});
});
