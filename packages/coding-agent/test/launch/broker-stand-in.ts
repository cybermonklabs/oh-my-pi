// A broker process for broker-client-start.test.ts, started in place of the real one with the
// environment the client gives a broker. OMP_TEST_STAND_IN picks what it does:
// - "late": takes the scope lease, holds it for OMP_TEST_STAND_IN_DELAY_MS without listening, then
//   runs the real broker, which takes the lease again and listens (a broker slowed past the
//   client's connect window, as a loaded machine slows one);
// - "crash": writes a line to stderr, waits OMP_TEST_STAND_IN_DELAY_MS (default 0), and exits with
//   code 3, before it takes the lease;
// - "noisy": writes a line to stderr every 5 ms and never takes the lease or listens, until killed;
// - "wedge": arms the broker's startup bound as the worker host does (cli.ts), takes the lease, and
//   then blocks its event loop in a synchronous loop, so only the bound's kernel alarm can end it;
// - "slow-bind": runs the broker process as the worker host does (runDaemonBrokerProcess), but the
//   broker's onListening reaches the bound only once OMP_TEST_STAND_IN_DELAY_MS have passed since
//   the process started, as when IpcServer.listen() resolves late: the endpoint listens, and serves,
//   from the real bind on;
// - "loser": runs the broker process as the worker host does, where the test holds the scope lease,
//   and then stays alive until OMP_TEST_STAND_IN_DELAY_MS have passed since the process started.
// A stand-in that finds the lease taken exits 0 at once, as the real broker does.
import { FileLock } from "@oh-my-pi/pi-natives";
import type { DaemonBrokerStartOptions } from "../../src/launch/broker";
import { daemonBrokerLockPath, startDaemonBrokerFromEnvironment } from "../../src/launch/broker";
import { DAEMON_RUNTIME_DIR_ENV } from "../../src/launch/protocol";

const mode = process.env.OMP_TEST_STAND_IN;
const delayMs = Number(process.env.OMP_TEST_STAND_IN_DELAY_MS ?? 0);
const runtimeDir = process.env[DAEMON_RUNTIME_DIR_ENV];
if (!runtimeDir) throw new Error("stand-in broker: no runtime dir");
if (mode === "crash") {
	process.stderr.write("stand-in broker: could not load its modules\n");
	await Bun.sleep(delayMs);
	process.exit(3);
}
if (mode === "slow-bind" || mode === "loser") {
	type Hooks = Pick<DaemonBrokerStartOptions, "onBinding" | "onListening">;
	// Hold the broker's onListening back until the delay has passed since the process started.
	const start = (hooks: Hooks): Promise<void> =>
		startDaemonBrokerFromEnvironment(
			mode === "slow-bind"
				? {
						onBinding: hooks.onBinding,
						onListening: () => setTimeout(() => hooks.onListening?.(), Math.max(0, delayMs - performance.now())),
					}
				: hooks,
		);
	// Imported here alone, as for "wedge". The worker host's broker path of this tree: through
	// runDaemonBrokerProcess where it exists, else as the tree's cli.ts did it (6f929eee and before),
	// so the tests' reds there are read for the behaviour, not a missing export.
	const bound: Record<string, unknown> = await import("../../src/launch/startup-bound");
	if (typeof bound.runDaemonBrokerProcess === "function") {
		await (bound.runDaemonBrokerProcess as (run: (hooks: Hooks) => Promise<void>) => Promise<void>)(start);
	} else {
		const arm = bound.armBrokerStartupBound as (ms: number) => { listening(): void };
		const armed = arm((bound.brokerStartupTimeoutFromEnvironment as () => number)());
		await start({ onListening: () => armed.listening() });
	}
	if (mode === "loser") setTimeout(() => process.exit(0), Math.max(0, delayMs - performance.now()));
} else if (mode === "noisy") {
	setInterval(() => process.stderr.write("stand-in broker: noise\n"), 5);
} else {
	if (mode === "wedge") {
		// Imported here alone (a static import cannot be conditional): the other modes also run against
		// trees that predate the startup bound, where the tests' reds are read.
		const { armBrokerStartupBound, brokerStartupTimeoutFromEnvironment } =
			await import("../../src/launch/startup-bound");
		armBrokerStartupBound(brokerStartupTimeoutFromEnvironment());
	}
	const lock = FileLock.tryAcquire(daemonBrokerLockPath(runtimeDir));
	if (!lock.acquired) process.exit(0);
	if (mode === "wedge") {
		for (;;) {
			// Blocks the event loop: no timer of this process runs again.
		}
	} else if (mode === "late") {
		await Bun.sleep(delayMs);
		lock.release();
		await startDaemonBrokerFromEnvironment();
	} else {
		throw new Error(`stand-in broker: unknown mode ${mode}`);
	}
}
