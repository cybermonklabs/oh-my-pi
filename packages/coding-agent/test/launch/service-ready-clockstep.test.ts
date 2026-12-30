// Integration tests of a service's ready wait when the client waits for readiness itself (`startService` with a
// ready interrupt): it asks the daemon to launch the service without waiting, then waits for what is left of the
// spec's timeout. Current replies provide a monotonic launch age. Legacy replies estimate it from wall time,
// clamped to the monotonic request duration: backward steps grant the full budget; forward steps can count
// pre-launch delay against it. Neither case may extend the ready wait past its configured budget. Real daemon IPC
// and real waits are required here: fake timers would not exercise a wall-clock step.
import { afterEach, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { Process } from "@oh-my-pi/pi-natives";
import { Settings } from "../../src/config/settings";
import * as daemonClients from "../../src/daemon/client";
import type { DaemonClient, DaemonOp, DaemonResult, OpenResult } from "../../src/daemon/protocol";
import { startDaemonFromEnvironment } from "../../src/daemon/server";
import { startService } from "../../src/launch/services";
import type { ToolSession } from "../../src/tools";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

const NAME = "never-ready";

/** The case whose daemon `withDaemon` set up last. */
let currentCase: object | undefined;

/** The session and its IPC client both reach the real in-process unified daemon. */
async function withDaemon(body: (session: ToolSession, client: DaemonClient) => Promise<void>): Promise<void> {
	const owner = {};
	currentCase = owner;
	const isolated = await IsolatedDaemon.create();
	const previousTitle = process.title;
	const finished = startDaemonFromEnvironment();
	let client: DaemonClient | undefined;
	let daemonFinished = false;
	void finished.then(() => {
		daemonFinished = true;
	});
	const session: ToolSession = {
		cwd: isolated.dir,
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getAgentId: () => "Main",
		getSessionId: () => "clock-session",
		queueLaunchCompletion: () => Promise.resolve(),
	};
	try {
		client = await waitFor(daemonClients.probeDaemon, "in-process daemon to listen");
		vi.spyOn(daemonClients, "daemonClient").mockResolvedValue(client);
		await Promise.resolve();
		expect(daemonFinished).toBe(false);
		await body(session, client);
	} finally {
		// A case that timed out resumes here once `afterEach` has ended the service it stopped, which can be after the
		// next case has set its mocks: those are the next case's to restore.
		if (currentCase === owner) vi.restoreAllMocks();
		await client?.request({ op: "stop", unit: NAME, timeoutMs: 2_000 }).catch(() => undefined);
		await client?.request({ op: "shutdown" }).catch(() => undefined);
		client?.close();
		await finished;
		process.title = previousTitle;
		await isolated.dispose();
	}
}

/**
 * Starts a service that never becomes ready, with a 1 s ready wait, and steps the wall clock by `stepMs` once the
 * broker has launched it. With `released`, the start answer loses `launchedMsAgo`, as a released broker's does.
 * Returns how long the start took from its request, or fails if the wait is still open after 15 s.
 */
async function waitAcrossAStep(
	session: ToolSession,
	client: DaemonClient,
	stepMs: number,
	released: boolean,
): Promise<number> {
	const realNow = Date.now.bind(Date);
	const realRequest = client.request.bind(client);
	vi.spyOn(client, "request").mockImplementation(
		async <O extends DaemonOp>(operation: O, signal?: AbortSignal): Promise<DaemonResult<O["op"]>> => {
			const result = await realRequest(operation, signal);
			if (operation.op === "open") {
				if (released) delete (result as OpenResult).launchedMsAgo;
				spyOn(Date, "now").mockImplementation(() => realNow() + stepMs);
			}
			return result;
		},
	);
	const neverInterrupted = new AbortController();
	const requested = performance.now();
	const started = startService(
		session,
		{ name: NAME, command: "sleep 600", ready: { log: "never printed", timeout: 1 } },
		undefined,
		neverInterrupted.signal,
	);
	// The bound is timed on the monotonic clock, which the step does not move.
	const held = Bun.sleep(15_000).then(() => "held" as const);
	const outcome = await Promise.race([started, held]);
	const took = performance.now() - requested;
	if (outcome === "held") throw new Error("the ready wait did not end");
	expect({ readyTimedOut: outcome.readyTimedOut, interrupted: outcome.readyInterrupted }).toEqual({
		readyTimedOut: true,
		interrupted: false,
	});
	return took;
}

// The whole 1 s wait, less the timers' own slack.
const WHOLE_WAIT_MS = 1_000 - 50;

it("times a service's ready wait on the monotonic clock: a backward step of the wall clock does not hold it", async () => {
	await withDaemon(async (session, client) => {
		// A wait measured from the broker's wall-clock start would last 60 s more.
		expect(await waitAcrossAStep(session, client, -60_000, false)).toBeGreaterThanOrEqual(WHOLE_WAIT_MS);
	});
}, 30_000);

it("does not hold a service's ready wait across a backward step with a broker that does not say when it launched", async () => {
	await withDaemon(async (session, client) => {
		// The time since `startedAt` reads -60 s: without its floor of 0 the wait would last 61 s.
		expect(await waitAcrossAStep(session, client, -60_000, true)).toBeGreaterThanOrEqual(WHOLE_WAIT_MS);
	});
}, 30_000);

it("does not cut a service's ready wait across a forward step with a broker that does not say when it launched", async () => {
	await withDaemon(async (session, client) => {
		// The time since `startedAt` reads 60 s: without its bound by the time since the request, nothing would be
		// left of the 1 s wait.
		expect(await waitAcrossAStep(session, client, 60_000, true)).toBeGreaterThanOrEqual(WHOLE_WAIT_MS);
	});
}, 30_000);

/**
 * Resolves once every thread of `pid` reads stopped (`T`) in `/proc/<pid>/task/<tid>/stat`. The daemon's stop walk
 * reads the same files and leaves a process whose threads all read stopped as it is; this accepts only `T`, where the
 * walk also takes `t`, `Z` and `X`. The walk stops a process with a thread that has not stopped yet (`R`, `S` or `D`)
 * itself, and resumes it right after the TERM, which then ends it at once. Rejects when `/proc/<pid>/task` cannot be
 * listed, which happens once the process is reaped. Bun has no API that reports a stop (a pidfd reports only the exit,
 * and `waitid(WSTOPPED)` needs FFI), so this reads `/proc` again until the stop shows: the pause between reads only
 * paces them, and the case's own timeout bounds the wait.
 */
async function untilEveryThreadStopped(pid: number): Promise<void> {
	const tasks = `/proc/${pid}/task`;
	while (true) {
		const listed = await fs.readdir(tasks);
		const states = await Promise.all(
			listed.map(tid =>
				fs.readFile(`${tasks}/${tid}/stat`, "latin1").then(
					// The state follows the thread's name, which may itself hold `)`.
					stat => stat.charAt(stat.lastIndexOf(")") + 2),
					// A thread that ended after the listing has no state left to read.
					() => undefined,
				),
			),
		);
		const stateOf = new Map(listed.map((tid, i) => [tid, states[i]]));
		// A thread that a clone finished after the first listing reads `R` until it first runs, and stopped threads make
		// no thread. So every thread of a second listing must have read `T` above: one that ended is gone from it, and
		// one that is new, or whose state could not be read, takes another pass.
		if ((await fs.readdir(tasks)).every(tid => stateOf.get(tid) === "T")) return;
		await Bun.sleep(5);
	}
}

/**
 * The services the cases stopped. A case whose wait for the stop never returns reaches no teardown of its own, so
 * `afterEach` ends each one: a stopped service would otherwise outlive the case and the test process.
 */
const stoppedServices: Process[] = [];

afterEach(() => {
	for (const service of stoppedServices.splice(0)) {
		// The daemon spawns each service as the leader of a process group of its own (`spawnManagedChild`: "Spawn spec in
		// its own process group"), so a KILL to that group also ends what the service started; a KILL ends a stopped
		// process too. While the pinned leader still exists, stopped or unreaped, no other group can have its id.
		if (service.signal(0)) Process.killGroup(service.pid, os.constants.signals.SIGKILL);
	}
});

/**
 * Replaces a running service with one that never becomes ready: the replace takes the daemon's 2 s stop grace before
 * the KILL, all before the new service's launch. Once ready, the replaced service is stopped (`SIGSTOP`), and the
 * replace goes out once every thread of it has stopped: its process shell cannot run the `SIGTERM` handler that cancels
 * its command, so the daemon's TERM stays pending through the grace.
 * Returns how long the second start took from its request. With `released`, the start answers lose `launchedMsAgo`, as
 * a released broker's do.
 * With `delayBeforeLaunchMs`, hold the replacement's real open request instead
 * of suspending a Unix process, so every platform can test the same deadline.
 */
async function replaceTakes(
	session: ToolSession,
	client: DaemonClient,
	released: boolean,
	delayBeforeLaunchMs = 0,
): Promise<number> {
	if (released || delayBeforeLaunchMs > 0) {
		const realRequest = client.request.bind(client);
		let opens = 0;
		vi.spyOn(client, "request").mockImplementation(
			async <O extends DaemonOp>(operation: O, signal?: AbortSignal): Promise<DaemonResult<O["op"]>> => {
				if (operation.op === "open" && ++opens > 1 && delayBeforeLaunchMs > 0) await Bun.sleep(delayBeforeLaunchMs);
				const result = await realRequest(operation, signal);
				if (released && operation.op === "open") delete (result as OpenResult).launchedMsAgo;
				return result;
			},
		);
	}
	const neverInterrupted = new AbortController();
	const replaced = await startService(
		session,
		{ name: NAME, command: "echo armed; sleep 600", pty: false, ready: { log: "armed", timeout: 60 } },
		undefined,
		neverInterrupted.signal,
	);
	expect(replaced.readyTimedOut).toBe(false);
	if (delayBeforeLaunchMs === 0) {
		const replacedPid = replaced.daemon.pids[0];
		if (replacedPid === undefined) throw new Error("the replaced service has no pid");
		const service = Process.fromPid(replacedPid);
		if (service) stoppedServices.push(service);
		expect(service?.signal(os.constants.signals.SIGSTOP)).toBe(true);
		// Outside Linux the walk stops no process itself, and there is no `/proc` to read.
		if (process.platform === "linux") await untilEveryThreadStopped(replacedPid);
	}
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
	return took;
}

// At least the 2 s stop and then the whole 3 s wait; a wait counted from the request ends about 1 s after the launch,
// 3 s after the request. 50 ms is the timers' own slack.
// Not on Windows: it has no stopped state, and its native kill terminates whatever the signal (the Windows
// `Process::kill` in `crates/shell/src/proctree.rs`), so no real service makes the replace stop take the grace there.
const STOP_THEN_WAIT_MS = 2_000 + 3_000 - 50;

it.skipIf(process.platform === "win32")(
	"counts a service's ready wait from its launch: the stop of the service it replaces does not use it up",
	async () => {
		await withDaemon(async (session, client) => {
			expect(await replaceTakes(session, client, false)).toBeGreaterThanOrEqual(STOP_THEN_WAIT_MS);
		});
	},
	30_000,
);

it.skipIf(process.platform === "win32")(
	"counts a service's ready wait from its launch with a broker that does not say when it launched",
	async () => {
		await withDaemon(async (session, client) => {
			expect(await replaceTakes(session, client, true)).toBeGreaterThanOrEqual(STOP_THEN_WAIT_MS);
		});
	},
	30_000,
);

for (const released of [false, true]) {
	it(`counts readiness from launch after a delayed replacement request (${released ? "legacy" : "current"} reply)`, async () => {
		await withDaemon(async (session, client) => {
			expect(await replaceTakes(session, client, released, 2_000)).toBeGreaterThanOrEqual(STOP_THEN_WAIT_MS);
		});
	}, 30_000);
}

it("bounds a legacy ready wait after both a delayed open and a forward clock step", async () => {
	await withDaemon(async (session, client) => {
		const realRequest = client.request.bind(client);
		const realNow = Date.now.bind(Date);
		let launchedAt: number | undefined;
		let readyWaitMs: number | undefined;
		vi.spyOn(client, "request").mockImplementation((async (operation: DaemonOp, signal?: AbortSignal) => {
			// The daemon answers over real IPC; fake timers cannot delay its open request.
			if (operation.op === "open") await Bun.sleep(2_000);
			if (operation.op === "wait" && operation.for === "ready") readyWaitMs = operation.timeoutMs;
			const result = await realRequest(operation, signal);
			if (operation.op === "open") {
				launchedAt = performance.now();
				delete (result as OpenResult).launchedMsAgo;
				spyOn(Date, "now").mockImplementation(() => realNow() + 60_000);
			}
			return result;
		}) as typeof client.request);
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
	});
}, 30_000);
