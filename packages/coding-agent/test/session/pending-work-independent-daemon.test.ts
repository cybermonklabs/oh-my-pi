import { expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { closeDaemonClient, daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, projectScope } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { pidAlive, shProc, TestDaemon, until } from "../fixtures/daemon-proc-harness";
import { useSessionHarness } from "../helpers/agent-session-8";

const harness = useSessionHarness();
const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };

it.skipIf(process.platform === "win32")(
	"counts a project service when another client starts the daemon after the owner has probed",
	async () => {
		const { daemon } = await TestDaemon.start();
		const previousDir = process.env[DAEMON_DIR_ENV];
		const previousTcp = process.env[DAEMON_TCP_ENV];
		const jobs = new AsyncJobManager({});
		process.env[DAEMON_DIR_ENV] = daemon.dir;
		delete process.env[DAEMON_TCP_ENV];
		try {
			await daemon.kill();
			// The shared client is process-wide: one an earlier test left must not stand for this daemon dir.
			await closeDaemonClient();
			const sessionManager = SessionManager.inMemory(harness.cwd);
			const runner = new ExtensionRunner(
				[],
				new ExtensionRuntime(),
				harness.cwd,
				sessionManager,
				harness.modelRegistry,
			);
			harness.create({
				sessionManager,
				config: { extensionRunner: runner, ownedAsyncJobManager: jobs, agentId: "Main" },
			});
			const ctx = runner.createContext();
			const initial = await until(() => {
				const work = ctx.pendingWork();
				return work.turnRunning ? undefined : work;
			}, "initial probe to find no daemon");
			expect(initial).toEqual(idle);

			const conn = await daemon.spawn();
			const { unit } = await conn.openProc("independent", shProc("exec sleep 90", harness.cwd), {
				scope: projectScope(harness.cwd),
				policy: { hold: "persist" },
				lease: false,
			});
			const status = await conn.describe(unit.id);
			expect(status.state).toBe("running");
			expect(pidAlive(status.pids[0])).toBe(true);
			const counted = { ...idle, backgroundJobs: 1 };
			const withoutSharedConnection = await until(() => {
				const work = ctx.pendingWork();
				return Bun.deepEquals(work, counted) ? work : undefined;
			}, "the owner to count the service another client started");

			await daemonClient();
			await until(() => (ctx.pendingWork().turnRunning ? undefined : true), "the shared inventory to settle");
			const withSharedConnection = ctx.pendingWork();
			await conn.request({ op: "stop", unit: unit.id, timeoutMs: 1000 });
			const afterStop = await until(() => {
				const work = ctx.pendingWork();
				return work.backgroundJobs > 0 ? undefined : work;
			}, "the stopped service to clear");
			expect(afterStop).toEqual(idle);
			expect({ withoutSharedConnection, withSharedConnection }).toEqual({
				withoutSharedConnection: { ...idle, backgroundJobs: 1 },
				withSharedConnection: { ...idle, backgroundJobs: 1 },
			});
		} finally {
			await harness.disposeAll();
			await jobs.dispose({ timeoutMs: 1000 });
			await closeDaemonClient();
			if (previousDir === undefined) delete process.env[DAEMON_DIR_ENV];
			else process.env[DAEMON_DIR_ENV] = previousDir;
			if (previousTcp !== undefined) process.env[DAEMON_TCP_ENV] = previousTcp;
			await daemon.dispose();
		}
	},
	60_000,
);
