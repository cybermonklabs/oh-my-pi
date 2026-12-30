/**
 * Route the Rust `log` and `tracing` records of the native addon into this process's logger.
 *
 * The addon installs one forwarder for both facades when it loads
 * (`crates/pi-natives/src/native_log.rs`) and queues every record at the level asked for here,
 * so a record logged before this module runs waits for it. This module registers the main
 * thread's callback; each record then lands in the same log file a `logger.warn` would, with
 * `source: "native"` and the crate's `target`. A record the native queue had to drop is never
 * silent: a count record of its own (`nativeLogDropped`) takes the dropped records' place.
 *
 * A record the log file refuses is written to stderr, except while the TUI's stderr guard holds
 * fd 2 (`stderr-guard.ts`): fd 2 is then the log file itself or `/dev/null`. Such records are
 * counted, and the count (`nativeLogRefused`) is written where they were logged once the log file
 * takes a record again, or to stderr once the guard lets fd 2 go. A log file that refuses every
 * record until the process exits with the guard on loses them and their count.
 *
 * Every logger flush takes the records still queued, and the process's last flush
 * (`flushForExit`: the `exit` event, or postmortem's exitProcess, whose exit skips that event)
 * closes the native log: the addon writes any record logged after it to stderr itself. A process
 * that never imports this module gets the queued records on stderr at exit from the addon. A
 * process killed by SIGKILL, or one that aborts, runs no exit code: the records still queued then
 * are lost, at most the native queue's 1024 records and a count.
 *
 * Importing `@oh-my-pi/pi-utils` runs {@link installNativeLogBridge}; worker threads skip it, as
 * their records already reach the main thread's queue.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import { isMainThread } from "node:worker_threads";
import {
	__ompCloseNativeLog,
	__ompSetNativeLogSink,
	__ompTakeNativeLogRecords,
	type NativeLogRecord,
} from "@oh-my-pi/pi-natives";
import { debug, emitForeign, flushForExit, type LogLevel, registerFlushSource } from "./logger";
import { isTerminalStderrSuppressed } from "./stderr-guard";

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

/** Native records the log file refused while the stderr guard held fd 2, not yet reported. */
let refusedWhileStderrHeld = 0;

function writeStderr(line: string): void {
	try {
		fs.writeSync(2, `${line}${os.EOL}`);
	} catch {
		// Nothing is left to report to.
	}
}

/**
 * Report the records {@link refusedWhileStderrHeld} counts, at the place they were logged: in the
 * log file once it takes a record, or on stderr once the guard no longer holds fd 2. The limit: a
 * log file that refuses every record until the process exits while the guard holds fd 2 gets
 * neither the records nor their count, and nothing else does.
 */
function reportRefused(): void {
	if (refusedWhileStderrHeld === 0) return;
	const count = refusedWhileStderrHeld;
	const message = `${count} native log record(s) logged here were not written: the log file refused them while the terminal UI held stderr`;
	const file = emitForeign({
		level: "warn",
		message,
		context: { source: "native", target: "native-log", nativeLogRefused: count },
		timestamp: new Date(),
	});
	if (file === "failed" && isTerminalStderrSuppressed()) return;
	refusedWhileStderrHeld = 0;
	if (file === "failed") writeStderr(`omp: ${message}`);
}

/**
 * Write one batch of native records through the logger, each with the time it was logged. A
 * record the log file could not take goes to stderr, or is counted while the stderr guard holds
 * fd 2 (see the module doc).
 */
function deliverNativeRecords(records: NativeLogRecord[]): void {
	for (const record of records) {
		reportRefused();
		const level: LogLevel =
			record.level === "error" || record.level === "warn" || record.level === "info" ? record.level : "debug";
		const context: Record<string, unknown> = { source: "native", target: record.target };
		// A count record: its message says how many records were dropped at its place.
		if (record.dropped > 0) context.nativeLogDropped = record.dropped;
		// emitForeign never throws; it says whether the log file took the record.
		const file = emitForeign({
			level,
			message: record.message,
			context,
			timestamp: new Date(record.timestampMs),
		});
		if (file !== "failed") continue;
		if (isTerminalStderrSuppressed()) {
			// fd 2 is the log file itself or /dev/null now: count the record for reportRefused. If the
			// log file refuses every record until exit with the guard on, the record and its count
			// are lost (see reportRefused).
			refusedWhileStderrHeld++;
			continue;
		}
		writeStderr(
			`omp: native log record the log file could not take: ${record.level} ${record.target}: ${record.message}`,
		);
	}
	reportRefused();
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
		__ompSetNativeLogSink(deliverNativeRecords, nativeLogLevel());
		installed = true;
	} catch (error) {
		debug("native log bridge unavailable: the loaded addon has no log sink", { error });
		return false;
	}
	// A take that throws is reported on stderr by the logger.
	registerFlushSource(final => deliverNativeRecords(final ? __ompCloseNativeLog() : __ompTakeNativeLogRecords()));
	// The logger flushes on exit by itself only once a file transport exists.
	process.on("exit", flushForExit);
	return true;
}

installNativeLogBridge();
