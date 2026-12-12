import * as path from "node:path";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { processStartTime } from "@oh-my-pi/pi-coding-agent/daemon/children";
import { TestDaemon } from "../daemon-proc-harness";

// This process inherits only environment(work), never the driver's credentials.
// Its imports use the same selected-source aliases as host.ts; the CLI must too.
const packageRoot = path.resolve(Bun.argv[2]);
let daemon: TestDaemon | undefined;
const errors: unknown[] = [];
const spawn = TestDaemon.prototype.spawn;
// Capture ownership before start() waits for readiness or enters its own disposal.
TestDaemon.prototype.spawn = function () {
	daemon = this;
	const pending = spawn.call(this);
	void pending.catch(() => {});
	const startedAt = processStartTime(this.pid);
	if (startedAt === undefined) throw new Error("Could not identify the owned source TUI daemon");
	process.send?.({ type: "daemon_spawned", pid: this.pid, startedAt });
	return pending;
};
try {
	try {
		await withTimeout(TestDaemon.start({ packageRoot }), 25_000, "Source TUI daemon startup did not finish");
	} finally {
		TestDaemon.prototype.spawn = spawn;
	}
	if (!daemon) throw new Error("Source TUI daemon was not spawned");
	process.send?.({
		type: "daemon_ready",
		pid: daemon.pid,
		dir: daemon.dir,
		entry: path.join(packageRoot, "src", "cli.ts"),
	});
	// The driver closes this pipe only after its host has exited, including on failure.
	await Bun.stdin.stream().getReader().read();
} catch (error) {
	errors.push(error);
} finally {
	try {
		if (daemon) {
			try {
				await withTimeout(daemon.dispose(), 15_000, "Source TUI daemon disposal did not finish");
			} catch (error) {
				errors.push(error);
				try {
					await withTimeout(daemon.kill(), 5_000, "Owned source TUI daemon did not stop after SIGKILL");
				} catch (killError) {
					errors.push(killError);
				}
			}
			process.send?.({
				type: "daemon_stopped",
				pid: daemon.pid,
				exitCode: await withTimeout(daemon.exited, 5_000, "Owned source TUI daemon was not reaped"),
			});
		}
	} catch (error) {
		errors.push(error);
	} finally {
		process.disconnect?.();
	}
}
if (errors.length) throw new AggregateError(errors, "Source TUI daemon lifecycle failed");
