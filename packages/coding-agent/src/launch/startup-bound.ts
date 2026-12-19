/**
 * The startup bound of a daemon broker process. A broker that has not listened within its bound,
 * counted from its own process start, serves nobody, and while it holds the scope lease every later
 * broker exits on it. So it ends itself: no client, not even the one that started it, has to stay
 * alive or kill anything for the scope to come free.
 *
 * - A timer exits the process with {@link DAEMON_BROKER_STARTUP_EXIT_CODE} after writing why to
 *   stderr, which the starting client reports.
 * - On Linux and macOS a kernel alarm ({@link DAEMON_BROKER_STARTUP_KERNEL_GRACE_MS} later) ends a
 *   broker whose event loop never runs that timer, one wedged in a synchronous call: SIGALRM's
 *   default action terminates the process, and nothing in omp handles it. Windows has no such alarm;
 *   there the timer alone bounds the start. A stopped process (SIGSTOP) ends only once it continues.
 *
 * Armed by the worker host (cli.ts) for the broker process alone, before it loads the broker's
 * modules, and never by an in-process broker, whose process-wide alarm would end its host.
 */
import { dlopen, FFIType } from "bun:ffi";
import * as fs from "node:fs";
import {
	DAEMON_BROKER_CONNECT_TIMEOUT_MS,
	DAEMON_BROKER_STARTUP_EXIT_CODE,
	DAEMON_BROKER_STARTUP_KERNEL_GRACE_MS,
	DAEMON_BROKER_STARTUP_TIMEOUT_ENV,
	DAEMON_BROKER_STARTUP_TIMEOUT_MS,
} from "./protocol";

export interface BrokerStartupBound {
	/** The broker listens: the bound no longer applies. */
	listening(): void;
}

/** The startup bound the starting client gave in the environment, removed from it for the broker's children. */
export function brokerStartupTimeoutFromEnvironment(): number {
	const raw = process.env[DAEMON_BROKER_STARTUP_TIMEOUT_ENV];
	delete process.env[DAEMON_BROKER_STARTUP_TIMEOUT_ENV];
	const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed >= DAEMON_BROKER_CONNECT_TIMEOUT_MS
		? parsed
		: DAEMON_BROKER_STARTUP_TIMEOUT_MS;
}

/**
 * End this process if it has not called {@link BrokerStartupBound.listening} `limitMs` after it
 * started (`performance.now()` counts from the process start). A bound already past when this runs
 * (the process took that long to get here) ends it at once.
 */
export function armBrokerStartupBound(limitMs: number): BrokerStartupBound {
	const exit = (): never => {
		try {
			// Written before the exit, past any buffering of the stream: the starting client quotes it.
			fs.writeSync(
				2,
				`omp daemon broker: did not listen within ${Math.round(limitMs / 1000)}s of its start; exiting\n`,
			);
		} finally {
			process.exit(DAEMON_BROKER_STARTUP_EXIT_CODE);
		}
	};
	const left = limitMs - performance.now();
	if (left <= 0) exit();
	const timer = setTimeout(exit, left);
	// A broker that loses the lease exits once its work is done; the bound must not hold it.
	timer.unref();
	const alarm = kernelAlarm();
	alarm?.(Math.ceil((left + DAEMON_BROKER_STARTUP_KERNEL_GRACE_MS) / 1000));
	return {
		listening() {
			clearTimeout(timer);
			alarm?.(0);
		},
	};
}

/** libc's `alarm(seconds)`, or nothing where there is none (Windows) or it cannot be loaded. */
function kernelAlarm(): ((seconds: number) => number) | undefined {
	if (process.platform === "win32") return undefined;
	const candidates =
		process.platform === "darwin" ? ["libSystem.B.dylib", "/usr/lib/libSystem.B.dylib"] : ["libc.so.6", "libc.so"];
	for (const candidate of candidates) {
		try {
			return dlopen(candidate, { alarm: { args: [FFIType.u32], returns: FFIType.u32 } }).symbols.alarm;
		} catch {
			// The next candidate; with none, the timer alone bounds the start.
		}
	}
	return undefined;
}
