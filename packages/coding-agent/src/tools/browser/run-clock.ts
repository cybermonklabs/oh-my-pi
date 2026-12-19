/**
 * The clock a browser tab run's budget is measured on: the supervisor's dispatch deadline and watchdog, and the tab
 * worker's own timeout, the deadline it checks before the cell evaluates, and the time it waited for its realm turn.
 *
 * `now()` is `performance.now()`, the thread's monotonic clock: a wall-clock step or a suspend cannot end or stretch a
 * budget. Each thread's monotonic clock has its own origin (so do `process.hrtime` readings), so a reading is only
 * comparable within the thread that took it. The supervisor stamps each run with its dispatch deadline on this clock;
 * only an inline core, which runs on the supervisor's thread, reads that deadline. A tab worker on its own thread
 * measures its budget from the run's arrival on its own clock: the message reaches its thread when posted, so a stall
 * of the host's thread cannot delay it.
 */
export interface RunClock {
	/** Milliseconds on this thread's monotonic clock. */
	now(): number;
	/** A signal that aborts, with a `TimeoutError`, `ms` from now. */
	timeout(ms: number): AbortSignal;
	/** Calls `fn` `ms` from now; the returned function cancels it. */
	setTimer(fn: () => void, ms: number): () => void;
}

const realClock: RunClock = {
	now: () => performance.now(),
	timeout: ms => AbortSignal.timeout(Math.max(0, ms)),
	setTimer: (fn, ms) => {
		const timer = setTimeout(fn, Math.max(0, ms));
		return () => clearTimeout(timer);
	},
};

let clock: RunClock = realClock;

/** The run clock in use. */
export function runClock(): RunClock {
	return clock;
}

/** Test hook: measure runs on `testClock` until it is reset with `undefined`. Only reaches this thread's runs. */
export function setRunClockForTest(testClock: RunClock | undefined): void {
	clock = testClock ?? realClock;
}
