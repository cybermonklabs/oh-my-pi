// Integration tests of a service's ready wait when the client waits for readiness itself (`startService` with a
// ready interrupt): it asks the daemon to launch the service without waiting, then waits for what is left of the
// spec's timeout. What is left is counted from the launch, on monotonic clocks: a wait measured from the daemon's
// wall-clock `startedAt` would grow by a backward step of the wall clock (and be cut to nothing by a forward one), and
// one counted from the client's request would also spend the time the daemon took before the launch.
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { Settings } from "../../src/config/settings";
import { daemonClient } from "../../src/daemon/client";
import type { DaemonClient, DaemonOp } from "../../src/daemon/protocol";
import { startService, stopService } from "../../src/launch/services";
import type { ToolSession } from "../../src/tools";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

const NAME = "never-ready";

async function withDaemon(body: (session: ToolSession, client: DaemonClient) => Promise<void>): Promise<void> {
	const harness = await IsolatedDaemon.create();
	const projectDir = path.join(harness.dir, "project");
	await fs.mkdir(projectDir);
	const client = await daemonClient();
	harness.track(client.welcome.daemon.pid);
	const session: ToolSession = {
		cwd: projectDir,
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getAgentId: () => "Main",
		getSessionId: () => "clock-session",
		queueLaunchCompletion: () => Promise.resolve(),
	};
	try {
		await body(session, client);
	} finally {
		await stopService(session, NAME).catch(() => undefined);
		await harness.dispose();
	}
}

describe.skipIf(process.platform === "win32")("service ready wait on the monotonic clock", () => {
	it("times a service's ready wait on the monotonic clock: a backward step of the wall clock does not hold it", async () => {
		await withDaemon(async (session, client) => {
			const realNow = Date.now.bind(Date);
			let clockSpy: { mockRestore(): void } | undefined;
			const realRequest = client.request.bind(client);
			const reqSpy = spyOn(client, "request").mockImplementation((async (
				operation: DaemonOp,
				signal?: AbortSignal,
			) => {
				const result = await realRequest(operation, signal);
				// The wall clock steps back 60 s once the daemon has launched the service.
				if (operation.op === "open") {
					clockSpy = spyOn(Date, "now").mockImplementation(() => realNow() - 60_000);
				}
				return result;
			}) as typeof client.request);
			try {
				const neverInterrupted = new AbortController();
				const started = startService(
					session,
					{ name: NAME, command: "sleep 600", ready: { log: "never printed", timeout: 1 } },
					undefined,
					neverInterrupted.signal,
				);
				// The wait ends at the spec's 1 s timeout; one measured from the daemon's wall-clock start would wait
				// 60 s more. The bound is timed on the monotonic clock, which the step does not move.
				const held = Bun.sleep(15_000).then(() => "held" as const);
				const outcome = await Promise.race([started, held]);
				if (outcome === "held") throw new Error("the ready wait did not end");
				expect({ readyTimedOut: outcome.readyTimedOut, interrupted: outcome.readyInterrupted }).toEqual({
					readyTimedOut: true,
					interrupted: false,
				});
			} finally {
				reqSpy.mockRestore();
				clockSpy?.mockRestore();
			}
		});
	}, 30_000);

	it("counts a service's ready wait from its launch: the stop of the service it replaces does not use it up", async () => {
		await withDaemon(async session => {
			const neverInterrupted = new AbortController();
			// Replacing a service takes the daemon's 2 s stop grace before the KILL, all before the new service's launch.
			// Once ready, the replaced service is stopped (`SIGSTOP`): its process shell cannot run the `SIGTERM` handler
			// that cancels its command, so the daemon's TERM stays pending through the grace.
			const replaced = await startService(
				session,
				{ name: NAME, command: "echo armed; sleep 600", pty: false, ready: { log: "armed", timeout: 60 } },
				undefined,
				neverInterrupted.signal,
			);
			expect(replaced.readyTimedOut).toBe(false);
			const replacedPid = replaced.daemon.pids[0];
			if (replacedPid === undefined) throw new Error("the replaced service has no pid");
			expect(Process.fromPid(replacedPid)?.signal(os.constants.signals.SIGSTOP)).toBe(true);
			const requested = performance.now();
			const outcome = await startService(
				session,
				{ name: NAME, command: "sleep 600", pty: false, ready: { log: "never printed", timeout: 3 } },
				undefined,
				neverInterrupted.signal,
			);
			const took = performance.now() - requested;
			expect({ readyTimedOut: outcome.readyTimedOut, interrupted: outcome.readyInterrupted }).toEqual({
				readyTimedOut: true,
				interrupted: false,
			});
			// At least the 2 s stop and then the whole 3 s wait; a wait counted from the request ends about 1 s after
			// the launch, 3 s after the request. 50 ms is the timers' own slack.
			expect(took).toBeGreaterThanOrEqual(2_000 + 3_000 - 50);
		});
	}, 30_000);
});
