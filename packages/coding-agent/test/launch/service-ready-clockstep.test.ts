// Integration tests of a service's ready wait when the client waits for readiness itself (`startService` with a
// ready interrupt): it asks the daemon to launch the service without waiting, then waits for what is left of the
// spec's timeout. Current replies provide a monotonic launch age. Legacy replies estimate it from wall time,
// clamped to the monotonic request duration: backward steps grant the full budget; forward steps can count
// pre-launch delay against it. Neither case may extend the ready wait past its configured budget.
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { Settings } from "../../src/config/settings";
import { daemonClient } from "../../src/daemon/client";
import type { DaemonClient, DaemonOp, OpenResult } from "../../src/daemon/protocol";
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

/**
 * Replacing a suspended Unix service consumes the real 2 s stop grace. A nonzero
 * delay instead holds the replacement's real open request before launch, giving
 * every platform the same request-versus-launch timing control without SIGSTOP.
 */
async function replaceTakes(
	session: ToolSession,
	client: DaemonClient,
	released: boolean,
	delayBeforeLaunchMs = 0,
): Promise<number> {
	const realRequest = client.request.bind(client);
	let opens = 0;
	const requestSpy =
		released || delayBeforeLaunchMs > 0
			? spyOn(client, "request").mockImplementation((async (operation: DaemonOp, signal?: AbortSignal) => {
					if (operation.op === "open" && ++opens > 1 && delayBeforeLaunchMs > 0)
						await Bun.sleep(delayBeforeLaunchMs);
					const result = await realRequest(operation, signal);
					if (released && operation.op === "open") delete (result as OpenResult).launchedMsAgo;
					return result;
				}) as typeof client.request)
			: undefined;
	try {
		const neverInterrupted = new AbortController();
		const replaced = await startService(
			session,
			{ name: NAME, command: "echo armed; sleep 600", pty: false, ready: { log: "armed", timeout: 60 } },
			undefined,
			neverInterrupted.signal,
		);
		expect(replaced.readyTimedOut).toBe(false);
		if (delayBeforeLaunchMs === 0) {
			const pid = replaced.daemon.pids[0];
			if (pid === undefined) throw new Error("the replaced service has no pid");
			expect(Process.fromPid(pid)?.signal(os.constants.signals.SIGSTOP)).toBe(true);
		}
		const requested = performance.now();
		const outcome = await startService(
			session,
			{ name: NAME, command: "sleep 600", pty: false, ready: { log: "never printed", timeout: 3 } },
			undefined,
			neverInterrupted.signal,
		);
		expect({ readyTimedOut: outcome.readyTimedOut, interrupted: outcome.readyInterrupted }).toEqual({
			readyTimedOut: true,
			interrupted: false,
		});
		return performance.now() - requested;
	} finally {
		requestSpy?.mockRestore();
	}
}

describe("service ready wait on the monotonic clock", () => {
	for (const [stepMs, released] of [
		[-60_000, false],
		[-60_000, true],
		[60_000, true],
	] as const) {
		const title = released
			? `does not ${stepMs < 0 ? "hold" : "cut"} a service's ready wait across a ${stepMs < 0 ? "backward" : "forward"} step with a daemon that does not say when it launched`
			: "times a service's ready wait on the monotonic clock: a backward step of the wall clock does not hold it";
		it(
			title,
			async () => {
				await withDaemon(async (session, client) => {
					const realNow = Date.now.bind(Date);
					let clockSpy: { mockRestore(): void } | undefined;
					const realRequest = client.request.bind(client);
					const reqSpy = spyOn(client, "request").mockImplementation((async (
						operation: DaemonOp,
						signal?: AbortSignal,
					) => {
						const result = await realRequest(operation, signal);
						// Step after launch; legacy replies omit the daemon's monotonic age.
						if (operation.op === "open") {
							clockSpy = spyOn(Date, "now").mockImplementation(() => realNow() + stepMs);
							if (released) delete (result as OpenResult).launchedMsAgo;
						}
						return result;
					}) as typeof client.request);
					try {
						const neverInterrupted = new AbortController();
						const requested = performance.now();
						const started = startService(
							session,
							{ name: NAME, command: "sleep 600", ready: { log: "never printed", timeout: 1 } },
							undefined,
							neverInterrupted.signal,
						);
						// A backward step must not hold the wait; a forward one must not consume it.
						const held = Bun.sleep(15_000).then(() => "held" as const);
						const outcome = await Promise.race([started, held]);
						if (outcome === "held") throw new Error("the ready wait did not end");
						expect({ readyTimedOut: outcome.readyTimedOut, interrupted: outcome.readyInterrupted }).toEqual({
							readyTimedOut: true,
							interrupted: false,
						});
						expect(performance.now() - requested).toBeGreaterThanOrEqual(1_000 - 50);
					} finally {
						reqSpy.mockRestore();
						clockSpy?.mockRestore();
					}
				});
			},
			30_000,
		);
	}

	// Windows has no SIGSTOP; Process::kill terminates it whatever the signal.
	// Portable delayed-open controls below cover the same launch-relative deadline there.
	it.skipIf(process.platform === "win32")(
		"counts a service's ready wait from its launch: the stop of the service it replaces does not use it up",
		async () => {
			await withDaemon(async (session, client) => {
				expect(await replaceTakes(session, client, false)).toBeGreaterThanOrEqual(2_000 + 3_000 - 50);
			});
		},
		30_000,
	);

	for (const released of [false, true]) {
		it(`counts readiness from launch after a delayed replacement request (${released ? "legacy" : "current"} reply)`, async () => {
			await withDaemon(async (session, client) => {
				expect(await replaceTakes(session, client, released, 2_000)).toBeGreaterThanOrEqual(2_000 + 3_000 - 50);
			});
		}, 30_000);
	}

	it("bounds a legacy ready wait after both a delayed open and a forward clock step", async () => {
		await withDaemon(async (session, client) => {
			const realRequest = client.request.bind(client);
			const realNow = Date.now.bind(Date);
			let clockSpy: { mockRestore(): void } | undefined;
			let launchedAt: number | undefined;
			let readyWaitMs: number | undefined;
			const reqSpy = spyOn(client, "request").mockImplementation((async (
				operation: DaemonOp,
				signal?: AbortSignal,
			) => {
				// The real daemon runs in another process; fake timers cannot delay its open RPC.
				if (operation.op === "open") await Bun.sleep(2_000);
				if (operation.op === "wait" && operation.for === "ready") readyWaitMs = operation.timeoutMs;
				const result = await realRequest(operation, signal);
				if (operation.op === "open") {
					launchedAt = performance.now();
					delete (result as OpenResult).launchedMsAgo;
					clockSpy = spyOn(Date, "now").mockImplementation(() => realNow() + 60_000);
				}
				return result;
			}) as typeof client.request);
			try {
				const requestedAt = performance.now();
				const outcome = await startService(
					session,
					{ name: NAME, command: "sleep 600", pty: false, ready: { log: "never printed", timeout: 3 } },
					undefined,
					new AbortController().signal,
				);
				expect(outcome.readyTimedOut).toBe(true);
				expect(outcome.readyInterrupted).toBe(false);
				if (launchedAt === undefined) throw new Error("service was not launched");
				expect(launchedAt - requestedAt).toBeGreaterThanOrEqual(2_000 - 50);
				expect(performance.now() - requestedAt).toBeGreaterThanOrEqual(3_000 - 50);
				if (readyWaitMs === undefined) throw new Error("the client never requested readiness");
				expect(readyWaitMs).toBeGreaterThanOrEqual(0);
				expect(readyWaitMs).toBeLessThanOrEqual(1_000 + 50);
			} finally {
				reqSpy.mockRestore();
				clockSpy?.mockRestore();
			}
		});
	}, 30_000);
});
