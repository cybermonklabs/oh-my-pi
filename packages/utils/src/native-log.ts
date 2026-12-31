/**
 * Route the Rust `log` and `tracing` records of the native addon into this process's logger.
 *
 * The addon installs one forwarder for both facades when it loads
 * (`crates/natives/src/native_log.rs`) and queues every record at the level asked for here, so a
 * record logged before this module runs waits for it. This module registers the main thread's
 * callback; each record then lands in the same log file a `logger.warn` would, with
 * `source: "native"` and the crate's `target`. A record the native queue had to drop is never
 * silent: a count record of its own (`nativeLogDropped`) takes the dropped records' place.
 *
 * A record the log file refuses is written to stderr, except while the TUI's terminal output guard
 * holds fd 2 (`terminal-output-guard.ts`): fd 2 is then the log file itself or `/dev/null`. Such
 * records are counted, and the count (`nativeLogRefused`) is written where they were logged once
 * the log file takes a record again, or to stderr once the guard lets fd 2 go. A refused count
 * record adds the records it counts (`nativeLogDropped` on the report), so the report counts every
 * record lost there. When the process's last flush finds the count still unwritten and the guard
 * still holding fd 2, it lets fd 2 go back to the terminal and writes the count there. Every such
 * report, and every count record, is written whatever level `OMP_LOG_LEVEL` asks for.
 *
 * This module's stderr lines go through the addon's stderr path (`__ompNativeLogWriteStderr`),
 * which never waits for stderr: each line waits in a bounded queue for the addon's writer thread.
 * Every logger flush takes the records still queued, and the process's last flush (`flushForExit`:
 * the `exit` event, or postmortem's exitProcess, whose exit skips that event) closes the native
 * log: the addon writes any record logged after it to stderr itself. That flush then gives stderr
 * at most 500 ms in all to take the lines the addon holds. When stderr did not take every line
 * whole, output was lost: the flush logs how many lines and bytes, and an exit that would report
 * success exits 1. A process that never imports this module gets the queued records on stderr at
 * exit from the addon.
 * A process killed by SIGKILL, or one that aborts, runs no exit code: the records still queued
 * then are lost, at most the native queue's 1024 records with their attached and trailing drop
 * counts, and so are the lines the addon's stderr path holds: the one being written and at most 256
 * queued, with their attached and trailing drop counts. The exit reads the stderr loss once, in the
 * first `flushForExit` (later calls reuse its answer): only a loss in that reading can turn an exit
 * status of 0 into 1, and a line first lost after it, such as a native record that a later `exit`
 * listener logs, cannot change the status.
 *
 * Importing `@oh-my-pi/pi-utils` runs {@link installNativeLogBridge}; worker threads skip it, as
 * their records already reach the main thread's queue.
 */
import { isMainThread } from "node:worker_threads";
import {
	__ompCloseNativeLog,
	__ompFinishNativeLogStderr,
	__ompNativeLogWriteStderr,
	__ompSetNativeLogSink,
	__ompTakeNativeLogRecords,
	type NativeLogRecord,
} from "@oh-my-pi/pi-natives";
import { debug, emitForeign, installExitFlush, type LogLevel, registerFlushSource } from "./logger";
import { isTerminalOutputGuarded, releaseTerminalOutput } from "./terminal-output-guard";

/** The most verbose native level the addon forwards. */
export type NativeLogLevel = "error" | "warn" | "info";

/**
 * The native level forwarded for an `OMP_LOG_LEVEL` value: warn and above by default, info too
 * when the variable asks for info or debug, and errors alone when it asks for error.
 */
export function nativeLogLevel(requested: string | undefined = process.env.OMP_LOG_LEVEL): NativeLogLevel {
	switch (requested?.trim().toLowerCase()) {
		case "error":
			return "error";
		case "info":
		case "debug":
			return "info";
		default:
			return "warn";
	}
}

/** Native records the log file refused while the guard held fd 2, not yet reported. */
let refusedWhileStderrHeld = 0;
/**
 * Records the native queue dropped whose count record the log file refused while the guard held
 * fd 2, not yet reported.
 */
let droppedWhileStderrHeld = 0;

/** Write `line` to stderr through the addon's stderr path, which never waits for stderr. */
function writeStderr(line: string): void {
	try {
		__ompNativeLogWriteStderr(line);
	} catch {
		// Nothing is left to report to.
	}
}

/**
 * Report the records {@link refusedWhileStderrHeld} and {@link droppedWhileStderrHeld} count, at
 * the place they were logged: in the log file once it takes a record, or on stderr once the guard
 * no longer holds fd 2. On the process's last flush (`final`) a guard that still holds fd 2 is
 * let go first, so the count reaches the terminal.
 */
function reportRefused(final: boolean): void {
	const refused = refusedWhileStderrHeld;
	const dropped = droppedWhileStderrHeld;
	if (refused === 0 && dropped === 0) return;
	const message =
		dropped === 0
			? `${refused} native log record(s) logged here were not written: the log file refused them while the terminal UI held stderr`
			: `${refused + dropped} native log record(s) logged here were not written: the log file refused ${refused} while the terminal UI held stderr, and the native queue dropped ${dropped}, whose count the log file refused too`;
	const context: Record<string, unknown> = { source: "native", target: "native-log", nativeLogRefused: refused };
	if (dropped > 0) context.nativeLogDropped = dropped;
	const file = emitForeign({ level: "warn", message, context, timestamp: new Date() }, { lossReport: true });
	if (file === "failed" && isTerminalOutputGuarded("stderr")) {
		if (!final) return;
		// The process exits and nothing will take the count later: fd 2 goes back to the terminal.
		releaseTerminalOutput();
	}
	refusedWhileStderrHeld = 0;
	droppedWhileStderrHeld = 0;
	if (file === "failed") writeStderr(`omp: ${message}`);
}

/**
 * Write one batch of native records through the logger, each with the time it was logged. A
 * record the log file could not take goes to stderr, or is counted while the guard holds fd 2
 * (see the module doc). A count record is written whatever level `OMP_LOG_LEVEL` asks for.
 */
function deliverNativeRecords(records: NativeLogRecord[], final = false): void {
	for (const record of records) {
		reportRefused(false);
		const level: LogLevel =
			record.level === "error" || record.level === "warn" || record.level === "info" ? record.level : "debug";
		const context: Record<string, unknown> = { source: "native", target: record.target };
		// A count record: its message says how many records were dropped at its place.
		const isCount = record.dropped > 0;
		if (isCount) context.nativeLogDropped = record.dropped;
		// emitForeign never throws; it says whether the log file took the record.
		const file = emitForeign(
			{ level, message: record.message, context, timestamp: new Date(record.timestampMs) },
			{ lossReport: isCount },
		);
		if (file !== "failed") continue;
		if (isTerminalOutputGuarded("stderr")) {
			// fd 2 is the log file itself or /dev/null now: count what is lost for reportRefused, a
			// count record as the records it counts.
			if (isCount) droppedWhileStderrHeld += record.dropped;
			else refusedWhileStderrHeld++;
			continue;
		}
		writeStderr(
			`omp: native log record the log file could not take: ${record.level} ${record.target}: ${record.message}`,
		);
	}
	reportRefused(final);
}

/**
 * The process's last flush found that stderr never took every line of the addon's stderr path
 * whole: log how many, whatever level `OMP_LOG_LEVEL` asks for. Returns whether output was lost.
 */
function reportStderrLoss(lines: number, bytes: number): boolean {
	if (lines <= 0) return false;
	emitForeign(
		{
			level: "error",
			message: `${lines} native log line(s), ${bytes} bytes, were not written to stderr: stderr did not take them whole within 500 ms of the exit, or refused them`,
			context: {
				source: "native",
				target: "native-log",
				nativeStderrLostLines: lines,
				nativeStderrLostBytes: bytes,
			},
			timestamp: new Date(),
		},
		{ lossReport: true },
	);
	return true;
}

let installed = false;

/**
 * Register this process's logger as the native addon's log sink, once, on the main thread, and
 * make every logger flush take the records still queued: the drain the addon asked for runs on
 * an event loop turn that a flush before reading the log, or an exiting process, does not wait
 * for. Returns whether the sink is registered. An addon from before the sink existed has no
 * forwarder at all, and is noted at debug level.
 */
export function installNativeLogBridge(): boolean {
	if (installed || !isMainThread) return installed;
	try {
		__ompSetNativeLogSink(records => deliverNativeRecords(records), nativeLogLevel());
		installed = true;
	} catch (error) {
		debug("native log bridge unavailable: the loaded addon has no log sink", { error });
		return false;
	}
	// The process's last flush closes the native log, then gives stderr its bounded time to take
	// the lines the addon holds and says whether it lost any. A take that throws is reported by the
	// logger in the log file, or through writeStderr when the file refuses the report.
	registerFlushSource(final => {
		if (!final) {
			deliverNativeRecords(__ompTakeNativeLogRecords());
			return false;
		}
		let lost = false;
		try {
			deliverNativeRecords(__ompCloseNativeLog(), true);
		} finally {
			const loss = __ompFinishNativeLogStderr();
			lost = reportStderrLoss(loss.lines, loss.bytes);
		}
		return lost;
	}, writeStderr);
	// The logger flushes on exit by itself only once a file transport exists.
	installExitFlush();
	return true;
}

installNativeLogBridge();
