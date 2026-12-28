import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { closeDaemonClient, daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, projectScope } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { describeHostWork } from "@oh-my-pi/pi-utils/host-work";
import { pidAlive, shProc, TestDaemon } from "../fixtures/daemon-proc-harness";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };

function pointAtDaemon(dir: string, tcp?: string): () => void {
	const previousDir = process.env[DAEMON_DIR_ENV];
	const previousTcp = process.env[DAEMON_TCP_ENV];
	process.env[DAEMON_DIR_ENV] = dir;
	if (tcp === undefined) delete process.env[DAEMON_TCP_ENV];
	else process.env[DAEMON_TCP_ENV] = tcp;
	return () => {
		if (previousDir === undefined) delete process.env[DAEMON_DIR_ENV];
		else process.env[DAEMON_DIR_ENV] = previousDir;
		if (previousTcp === undefined) delete process.env[DAEMON_TCP_ENV];
		else process.env[DAEMON_TCP_ENV] = previousTcp;
	};
}

for (const mode of ["shared client closure and daemon replacement", "late runtime directory creation"] as const) {
	it.skipIf(process.platform === "win32")(
		`counts an independent daemon after ${mode}`,
		async () => {
			const { daemon } = await TestDaemon.start();
			const restore = pointAtDaemon(daemon.dir);
			await using kit = new LeanSessionKit("@pi-daemon-ledger-", { keys: ["openai"] });
			try {
				await closeDaemonClient();
				if (mode === "late runtime directory creation") {
					await daemon.kill();
					fs.renameSync(daemon.dir, path.join(daemon.root, "previous-daemon"));
					expect(fs.existsSync(daemon.dir)).toBe(false);
				}
				const session = await kit.startAfterModelDiscovery({
					extensions: [pi => pi.on("session_start", () => {})],
				});
				const ctx = session.extensionRunner?.createContext();
				if (!ctx) throw new Error("Missing the owner extension context");
				if (mode === "shared client closure and daemon replacement") {
					const firstPid = daemon.pid;
					const shared = await daemonClient();
					await shared.request({ op: "list", kind: "proc" });
					await closeDaemonClient();
					await daemon.kill();
					expect(pidAlive(firstPid)).toBe(false);
				} else {
					expect(fs.existsSync(daemon.dir)).toBe(false);
				}

				const conn = await daemon.spawn();
				const { unit } = await conn.openProc("ledger-probe", shProc("exec sleep 90", kit.dir.path()), {
					scope: projectScope(kit.dir.path()),
					policy: { hold: "persist" },
					lease: false,
				});
				const reading = ctx.pendingWork();
				const pendingAtRead = Bun.inspect(describeHostWork());
				const status = await conn.describe(unit.id);
				expect(status.state).toBe("running");
				expect(pidAlive(status.pids[0])).toBe(true);
				await conn.request({ op: "stop", unit: unit.id, timeoutMs: 1_000 });
				expect(reading, pendingAtRead).toEqual({ ...idle, backgroundJobs: 1 });
				expect(ctx.pendingWork(), Bun.inspect(describeHostWork())).toEqual(idle);
			} finally {
				await kit.disposeSessions();
				await closeDaemonClient();
				restore();
				await daemon.dispose();
			}
		},
		60_000,
	);
}

it("reports a named busy reason for a TCP daemon when its local store is absent", async () => {
	await using kit = new LeanSessionKit("@pi-remote-daemon-", { keys: ["openai"] });
	const dir = kit.dir.join("daemon");
	const restore = pointAtDaemon(dir, "127.0.0.1:1");
	try {
		await closeDaemonClient();
		const session = await kit.startAfterModelDiscovery({ extensions: [pi => pi.on("session_start", () => {})] });
		const ctx = session.extensionRunner?.createContext();
		if (!ctx) throw new Error("Missing the owner extension context");
		expect(fs.existsSync(dir)).toBe(false);
		expect(ctx.pendingWork(), Bun.inspect(describeHostWork())).toEqual({
			...idle,
			turnRunning: true,
			unknown: ["daemon state unreadable: remote daemon"],
		});
	} finally {
		await kit.disposeSessions();
		await closeDaemonClient();
		restore();
	}
});
