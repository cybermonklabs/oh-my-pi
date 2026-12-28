import { expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { closeDaemonClient, daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, projectScope } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { readLines, withTimeout } from "@oh-my-pi/pi-utils";
import { pidAlive, shProc, TestDaemon, until } from "../fixtures/daemon-proc-harness";
import { useSessionHarness } from "../helpers/agent-session-8";

const harness = useSessionHarness();

it.skipIf(process.platform === "win32")(
	"counts a project process opened through the shared client after the startup probe found no daemon",
	async () => {
		const { daemon } = await TestDaemon.start();
		const previousDir = process.env[DAEMON_DIR_ENV];
		const previousTcp = process.env[DAEMON_TCP_ENV];
		const jobs = new AsyncJobManager({});
		process.env[DAEMON_DIR_ENV] = daemon.dir;
		delete process.env[DAEMON_TCP_ENV];
		try {
			await daemon.kill();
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
			const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };
			expect(ctx.pendingWork().turnRunning).toBe(true);
			const afterProbe = await until(() => {
				const pending = ctx.pendingWork();
				return pending.turnRunning ? undefined : pending;
			}, "the startup probe with no daemon");
			expect(afterProbe).toEqual(idle);

			const conn = await daemon.spawn();
			const client = await daemonClient();
			const { unit } = await client.open({
				kind: "proc",
				scope: projectScope(harness.cwd),
				key: "later",
				proc: shProc("exec sleep 90", harness.cwd),
				policy: { hold: "persist" },
				lease: false,
			});
			const status = await conn.describe(unit.id);
			expect(status.state).toBe("running");
			expect(pidAlive(status.pids[0])).toBe(true);
			expect(ctx.pendingWork().backgroundJobs).toBe(1);

			await conn.request({ op: "stop", unit: unit.id, timeoutMs: 1_000 });
			const afterStop = await until(() => {
				const pending = ctx.pendingWork();
				return pending.backgroundJobs === 0 ? pending : undefined;
			}, "the stopped unit to leave the board");
			expect(afterStop).toEqual(idle);
		} finally {
			await harness.disposeAll();
			await jobs.dispose({ timeoutMs: 1_000 });
			await closeDaemonClient();
			if (previousDir === undefined) delete process.env[DAEMON_DIR_ENV];
			else process.env[DAEMON_DIR_ENV] = previousDir;
			if (previousTcp !== undefined) process.env[DAEMON_TCP_ENV] = previousTcp;
			await daemon.dispose();
		}
	},
	90_000,
);

it.skipIf(process.platform === "win32")(
	"exits naturally after the service board has counted a daemon process",
	async () => {
		const { daemon, conn } = await TestDaemon.start();
		try {
			await conn.openProc("survivor", shProc("exec sleep 90", daemon.root), {
				scope: projectScope(daemon.root),
				policy: { hold: "persist" },
				lease: false,
			});
			const env: NodeJS.ProcessEnv = { ...process.env, [DAEMON_DIR_ENV]: daemon.dir };
			delete env[DAEMON_TCP_ENV];
			for (const mode of ["list", "watch"]) {
				const child = Bun.spawn([process.execPath, `${import.meta.dir}/../fixtures/service-board-exit.ts`, mode], {
					env,
					stdin: "ignore",
					stdout: "pipe",
					stderr: "inherit",
				});
				const lines = readLines(child.stdout, AbortSignal.timeout(25_000));
				try {
					const line = await lines.next();
					expect(line.done ? undefined : new TextDecoder().decode(line.value)).toBe("ready:1");
					expect(
						await withTimeout(child.exited, 2_000, `${mode} process remained alive after reporting one service`),
					).toBe(0);
				} finally {
					if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
					await child.exited;
					await lines.return(undefined);
				}
			}
		} finally {
			await daemon.dispose();
		}
	},
	90_000,
);
