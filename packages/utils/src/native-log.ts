/**
 * Route the Rust `log` and `tracing` records of the native addon into this process's logger.
 *
 * The addon installs one forwarder for both facades when it loads
 * (`crates/pi-natives/src/native_log.rs`) and queues every record at the level asked for here,
 * so a record logged before this module runs waits for it. This module registers the main
 * thread's callback; each record then lands in the same log file a `logger.warn` would, with
 * `source: "native"` and the crate's `target`. A record the native queue had to drop is never
 * silent: the next record delivered carries the count (`nativeLogDropped`, and in its message).
 * A record the log file cannot take is written to stderr instead.
 *
 * Every logger flush takes the records still queued, and the process's last flush
 * (`flushForExit`: the `exit` event, or postmortem's exitProcess, whose exit skips that event)
 * closes the native log: the addon writes any record logged after it to stderr itself.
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

/**
 * Write one batch of native records through the logger, each with the time it was logged. A
 * record the log file could not take goes to stderr, the one place left that a person reads.
 */
function deliverNativeRecords(records: NativeLogRecord[]): void {
	for (const record of records) {
		const level: LogLevel =
			record.level === "error" || record.level === "warn" || record.level === "info" ? record.level : "debug";
		const context: Record<string, unknown> = { source: "native", target: record.target };
		let message = record.message;
		if (record.dropped > 0) {
			context.nativeLogDropped = record.dropped;
			message = `${message} (${record.dropped} earlier native log record(s) dropped: the queue was full)`;
		}
		// emitForeign never throws; it says whether the log file took the record.
		const file = emitForeign({ level, message, context, timestamp: new Date(record.timestampMs) });
		if (file === "failed") {
			try {
				fs.writeSync(
					2,
					`omp: native log record the log file could not take: ${record.level} ${record.target}: ${message}${os.EOL}`,
				);
			} catch {
				// Nothing is left to report to.
			}
		}
	}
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
