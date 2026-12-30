/**
 * Centralized logger for omp.
 *
 * Default: rotating `~/.omp/logs/omp.<DATE>.<PID>.log`, no console output (writing
 * to stdout/stderr would corrupt the TUI). Long-running headless services
 * (the auth broker, etc.) call {@link setTransports} to swap in a console
 * transport so a process supervisor (pm2, journald, k8s) captures the logs.
 *
 * Each entry includes `process.pid` so concurrent omp instances stay
 * traceable, and the fields of the enclosing {@link withContext} (a session's
 * `sessionId`) so sessions sharing one process stay apart. The file is created
 * on the first record written. Records are batched — one write per second or
 * per 64 KiB — while `warn`/`error` records are written at once together with
 * everything buffered before them; exit, fatal, and signal paths flush the
 * rest. `OMP_LOG_LEVEL` optionally limits the levels written to the file
 * (default: all).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isPromise } from "node:util/types";
import { getLogPath, getLogsDir, localDay } from "./dirs";
import {
	appendLogRecord,
	type LogFileWrite,
	type RotationContinuation,
	RotatingFileSink,
} from "./logger/rotating-file";
import { isPidAlive } from "./pid";
import { isTerminalStderrSuppressed, setStderrRedirectTarget } from "./stderr-guard";
import { drainModuleLoadEvents } from "./timing-buffer";
import { isRecord } from "./type-guards";
/** Severity names accepted by the centralized logger. */
export type LogLevel = "error" | "warn" | "info" | "debug";

/** Structured log event forwarded to out-of-band sinks such as OpenTelemetry. */
export interface LogEvent {
	readonly level: LogLevel;
	readonly message: string;
	readonly context: Record<string, unknown> | undefined;
	readonly timestamp: Date;
}

/**
 * Where a record got on its way to this process's log file ({@link RotatingFileSink}'s own
 * answer). Its full contract, and what it does NOT promise, is on the type itself; in short:
 *
 * - `"written"`: the whole record was appended to the descriptor the active log pathname named
 *   around the write. IT IS NOT A GUARANTEE THAT A READER OF THAT NAME WILL FIND IT — the name
 *   can be re-pointed around any check — so a caller needing that reads the record back from
 *   {@link activeLogPath}.
 * - `"failed"`: the record is not in that file, or not whole: the write threw (a directory that
 *   cannot be written, a full disk), took less than the whole record, or the sink is closed.
 * - `"unknown"`: nothing could be said. No file transport, a level the file does not take, a
 *   record still buffered, a thread that forwards its records, or a replacement the sink could
 *   neither confirm nor rule out.
 *
 * A caller that must not stay silent about something (a subagent's death) treats `"failed"` and
 * `"unknown"` as "not on disk", and `"written"` as "worth reading back" — never as the reading.
 *
 * The asymmetry is deliberate: any of the three can accompany a record that did land whole, and
 * a caller acting on that writes one duplicate, which is safe; silence is not. Only the file
 * transport's own outcome decides this — a console transport that fails after the file took the
 * record does not turn `"written"` into `"failed"`.
 */
export type { LogFileWrite } from "./logger/rotating-file";

/**
 * What a sink receives: the record, and where it got with this process's log file by the time the
 * sink runs ({@link LogFileWrite}). The file write is tried before the sinks, so `file` is its
 * outcome, not a prediction.
 */
export interface SinkLogEvent extends LogEvent {
	readonly file: LogFileWrite;
}

/** Receives each structured log event after the local transport path runs. */
export type LogSink = (event: SinkLogEvent) => void;

/**
 * Destination that takes this thread's log records in place of its own
 * transports and sinks (a worker thread routing records to the main thread's
 * logger); see {@link setLogForwarder}.
 */
export interface LogForwarder {
	/**
	 * Take one record. Its context is already merged over the enclosing
	 * {@link withContext} fields and reduced to plain JSON data, so it survives
	 * a structured clone; `timestamp` is when the record was logged.
	 */
	emit(event: LogEvent): void;
	/** Write every record emitted so far on the receiving side; backs {@link flush}. */
	flush(): void;
}

const logSinks = new Set<LogSink>();

/** Set by {@link setLogForwarder}: records go there instead of to local transports and sinks. */
let logForwarder: LogForwarder | undefined;

/**
 * Route every later record logged on this thread to `forwarder` instead of the
 * local transports and sinks, which then stay unused (no log file is opened);
 * {@link flush} asks the forwarder to flush. `undefined` restores local logging.
 * For worker threads, whose main thread owns the process log file.
 */
export function setLogForwarder(forwarder: LogForwarder | undefined): void {
	logForwarder = forwarder;
}

/**
 * Log a record another thread forwarded (see {@link setLogForwarder}): written
 * to the local transports with its own timestamp, then handed to the sinks. Its
 * context is taken as is; the caller's enclosing {@link withContext} is not
 * merged in. On a thread that forwards itself, the record is forwarded on.
 *
 * The sinks are told where the record got with this process's log file: a worker's record is
 * written here, so this is the only place that can say whether it reached the file. The caller is
 * told too ({@link LogFileWrite}); a forwarded record reads `"unknown"`.
 */
export function emitForeign(event: LogEvent): LogFileWrite {
	const forwarder = logForwarder;
	if (forwarder) {
		try {
			forwarder.emit(event);
		} catch {
			// Forwarding is as best-effort as local writes.
		}
		return "unknown";
	}
	let file: LogFileWrite = "failed";
	try {
		file = emitLocally(event.level, event.message, event.context, event.timestamp);
	} catch {
		// Silently ignore logging failures; the sinks still get the record, and `file` says the
		// log file does not hold it.
	}
	dispatchToSinks({ ...event, file });
	return file;
}

/** Forward one record logged on this thread; never throws. */
function forwardRecord(
	forwarder: LogForwarder,
	level: LogLevel,
	message: string,
	context: Record<string, unknown> | undefined,
): void {
	try {
		forwarder.emit({ level, message, context: forwardableContext(context), timestamp: new Date() });
	} catch {
		// Forwarding is as best-effort as local writes.
	}
}

/**
 * The call's context merged over the enclosing {@link withContext} fields (call
 * fields win, as for sinks), as plain JSON data: errors become
 * `{ name, message, stack, … }` exactly as in the log file. A context that
 * cannot be serialized (a cycle, a bigint) is dropped from the record.
 */
function forwardableContext(context: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	// An Error passed as the context carries its fields as non-enumerable properties.
	let merged = context instanceof Error ? errorToRecord(context) : context;
	const scoped = logContextStorage.getStore();
	if (scoped) {
		try {
			merged = { ...scoped, ...merged };
		} catch {
			// A throwing getter must not turn a log call into a failure; keep the call's own fields.
		}
	}
	if (merged === undefined) return undefined;
	try {
		const parsed: unknown = JSON.parse(
			mayContainError(merged) ? JSON.stringify(merged, jsonReplacer) : JSON.stringify(merged),
		);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** Register an out-of-band log sink and return a disposer. */
export function registerLogSink(sink: LogSink): () => void {
	logSinks.add(sink);
	return () => {
		logSinks.delete(sink);
	};
}

function emitToSinks(
	level: LogLevel,
	message: string,
	context: Record<string, unknown> | undefined,
	file: LogFileWrite,
): void {
	if (logSinks.size === 0) return;
	// The enclosing {@link withContext} fields reach sinks as they reach the file;
	// call-site fields win, and a record outside any context keeps its own object.
	const scoped = logContextStorage.getStore();
	let merged = context;
	if (scoped) {
		try {
			merged = { ...scoped, ...context };
		} catch {
			// A throwing getter must not turn a log call into a failure; sinks get the call's own fields.
		}
	}
	dispatchToSinks({ level, message, context: merged, timestamp: new Date(), file });
}

function dispatchToSinks(event: SinkLogEvent): void {
	if (logSinks.size === 0) return;
	for (const sink of logSinks) {
		try {
			sink(event);
		} catch {
			// Sinks are side channels; they must never break local logging.
		}
	}
}

const PROCESS_LOG_PATTERN = /^omp\.(\d{4}-\d{2}-\d{2})\.(\d+)\.log(?:\.(\d+))?$/;
/** Per-process audit files written by earlier releases; current sinks track rotations in memory. */
const PROCESS_AUDIT_PATTERN = /^\.omp\.(\d+)-audit\.json$/;
/** Shared daily logs (plain, size-rolled, or gzipped) written by the winston-era logger. */
const LEGACY_LOG_PATTERN = /^omp\.(\d{4}-\d{2}-\d{2})\.log(?:\.\d+)?(?:\.gz)?$/;
/** Hash-named audit files written by winston-daily-rotate-file. */
const LEGACY_AUDIT_PATTERN = /^\.[0-9a-f]{8,}-audit\.json$/;
const RETAINED_STALE_LOGS_PER_PROCESS_DAY = 1;
const RETAINED_STALE_LOG_DAYS = 5;

/**
 * Retain one newest completed-process log per process/day within the current
 * and previous four local calendar days, remove completed-process audit files
 * left by earlier releases, and age out legacy shared daily logs and their
 * hash-named audits past the same window. Live PID namespaces are never
 * touched. The calendar-day boundary preserves daily diagnostic coverage while
 * bounding completed-process storage and scans.
 *
 * A run's parts name each other (see {@link rotationContinuationRecord}), and
 * this sweep can remove a part two survivors point at. Every file it keeps of
 * a run it took parts from therefore ends with one record naming what is gone,
 * so a reader follows a pointer into a stated gap instead of into nothing.
 */
function pruneStaleProcessLogs(dir: string): void {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	const current = new Date();
	const currentDate = localDay(current);
	const cutoff = new Date(current);
	cutoff.setDate(cutoff.getDate() - (RETAINED_STALE_LOG_DAYS - 1));
	const cutoffDate = localDay(cutoff);
	cutoff.setHours(0, 0, 0, 0);
	const cutoffMs = cutoff.getTime();

	const staleLogsByProcessDay = new Map<string, Array<{ path: string; rollover: number }>>();
	/** Parts this sweep removed, and parts it kept, by PID: a run's chain spans its days. */
	const removedByPid = new Map<string, string[]>();
	const keptByPid = new Map<string, string[]>();
	const noteRemoved = (pidText: string, filePath: string): void => {
		removedByPid.set(pidText, [...(removedByPid.get(pidText) ?? []), path.basename(filePath)]);
	};
	const noteKept = (pidText: string, filePath: string): void => {
		keptByPid.set(pidText, [...(keptByPid.get(pidText) ?? []), filePath]);
	};
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const entryPath = path.join(dir, entry.name);
		const legacyMatch = LEGACY_LOG_PATTERN.exec(entry.name);
		if (legacyMatch?.[1]) {
			if (legacyMatch[1] < cutoffDate) removeBestEffort(entryPath);
			continue;
		}
		if (LEGACY_AUDIT_PATTERN.test(entry.name)) {
			try {
				if (fs.statSync(entryPath).mtimeMs < cutoffMs) removeBestEffort(entryPath);
			} catch {
				// Another process may have pruned the same legacy audit.
			}
			continue;
		}
		const logMatch = PROCESS_LOG_PATTERN.exec(entry.name);
		const auditMatch = PROCESS_AUDIT_PATTERN.exec(entry.name);
		const pidText = logMatch?.[2] ?? auditMatch?.[1];
		if (!pidText || isPidAlive(Number(pidText))) continue;

		if (auditMatch) {
			removeBestEffort(entryPath);
			continue;
		}
		if (!logMatch?.[1]) continue;
		if (logMatch[1] < cutoffDate || logMatch[1] > currentDate) {
			// A peer sweep may have removed it first; only what this call removed is named.
			if (removeBestEffort(entryPath)) noteRemoved(pidText, entryPath);
			continue;
		}

		const key = `${pidText}:${logMatch[1]}`;
		const staleLogs = staleLogsByProcessDay.get(key) ?? [];
		staleLogs.push({
			path: entryPath,
			rollover: Number(logMatch[3] ?? 0),
		});
		staleLogsByProcessDay.set(key, staleLogs);
	}

	for (const [key, staleLogs] of staleLogsByProcessDay) {
		const pidText = key.slice(0, key.indexOf(":"));
		if (staleLogs.length <= RETAINED_STALE_LOGS_PER_PROCESS_DAY) {
			for (const stale of staleLogs) noteKept(pidText, stale.path);
			continue;
		}
		const ranked: Array<{ path: string; mtimeMs: number; rollover: number }> = [];
		for (const stale of staleLogs) {
			try {
				ranked.push({ ...stale, mtimeMs: fs.statSync(stale.path).mtimeMs });
			} catch {
				// Another process may have pruned the same stale namespace.
			}
		}
		ranked.sort(
			(a, b) => b.mtimeMs - a.mtimeMs || b.rollover - a.rollover || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
		);
		for (const stale of ranked.slice(0, RETAINED_STALE_LOGS_PER_PROCESS_DAY)) noteKept(pidText, stale.path);
		for (const stale of ranked.slice(RETAINED_STALE_LOGS_PER_PROCESS_DAY)) {
			if (removeBestEffort(stale.path)) noteRemoved(pidText, stale.path);
		}
	}

	for (const [pidText, removed] of removedByPid) {
		const kept = keptByPid.get(pidText);
		if (!kept || kept.length === 0 || removed.length === 0) continue;
		const line = retentionGapRecord(Number(pidText), removed);
		// The sink's own pruning note and this one take the same path, so neither
		// creates a file a reader removed, truncates its record, or moves an mtime.
		for (const filePath of kept) appendLogRecord(filePath, line);
	}
}

/** Most removed file names one gap record carries; a long window can remove many. */
const GAP_RECORD_NAMED_FILES = 10;

/**
 * The record a kept part ends with when retention removed other parts of the
 * same run: it names them, so a reader whose `nextFile` or `previousFile` is
 * missing reads why instead of finding nothing. Used by the shared sweep below
 * and by each sink's own `maxFiles` pruning.
 */
function retentionGapRecord(pid: number, removedFiles: readonly string[]): string {
	const named = removedFiles.slice(0, GAP_RECORD_NAMED_FILES);
	const rest = removedFiles.length - named.length;
	const list = rest > 0 ? `${named.join(", ")} and ${rest} more` : named.join(", ");
	return formatLogRecord(
		"warn",
		`retention removed ${removedFiles.length} other part(s) of this run: ${list}`,
		{ logRotation: "pruned", pid, removedCount: removedFiles.length, removedFiles: named },
		formatLocalTimestamp(new Date()),
		undefined,
	);
}

/** Remove `filePath`; `true` only when this call is the one that removed it. */
function removeBestEffort(filePath: string): boolean {
	try {
		fs.rmSync(filePath);
		return true;
	} catch {
		// Retention is best-effort; another process may have pruned the same file.
		return false;
	}
}

const scheduledPruneDirs = new Set<string>();

/** Run shared retention only after logger construction has returned to the event loop. */
function schedulePruneStaleProcessLogs(dir: string): void {
	if (scheduledPruneDirs.has(dir)) return;
	scheduledPruneDirs.add(dir);
	const immediate = setImmediate(() => {
		scheduledPruneDirs.delete(dir);
		pruneStaleProcessLogs(dir);
	});
	immediate.unref();
}

/** Ensure a logs directory exists; return the resolved path. */
function ensureDir(dir: string): string {
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
	}
	return dir;
}

/**
 * JSON.stringify replacer that unwraps {@link Error} instances. Error's own
 * properties are non-enumerable, so a plain `JSON.stringify(err)` produces
 * `"{}"`. Without this, a context like `{ err }` lost every useful field and
 * forensic logs showed only an opaque empty object.
 */
function jsonReplacer(_key: string, value: unknown): unknown {
	return value instanceof Error ? errorToRecord(value) : value;
}

/** An Error's fields as a plain object: name, message, stack, enumerable extras, and `cause`. */
function errorToRecord(value: Error): Record<string, unknown> {
	const out: Record<string, unknown> = {
		name: value.name,
		message: value.message,
		stack: value.stack,
	};
	// Preserve `.cause` and any custom enumerable fields the caller attached.
	const errAsRecord = value as unknown as Record<string, unknown>;
	for (const k in errAsRecord) out[k] = errAsRecord[k];
	if (value.cause !== undefined) out.cause = value.cause;
	return out;
}

// Values visited by the Error pre-scan before falling back to the replacer.
const ERROR_SCAN_BUDGET = 128;

/**
 * Whether `value` may contain an {@link Error} that {@link jsonReplacer} must
 * unwrap. Walks what `JSON.stringify` serializes (arrays and own enumerable
 * keys); objects with a `toJSON` other than `Date` may return an Error, and an
 * exhausted budget answers true.
 */
function mayContainError(root: unknown): boolean {
	const stack: unknown[] = [root];
	let budget = ERROR_SCAN_BUDGET;
	while (stack.length > 0) {
		const value = stack.pop();
		if (value === null || typeof value !== "object") continue;
		if (value instanceof Error) return true;
		if (--budget < 0) return true;
		if (value instanceof Date) continue;
		if ("toJSON" in value && typeof value.toJSON === "function") return true;
		for (const child of Object.values(value)) stack.push(child);
	}
	return false;
}

function padTimestampPart(value: number, width = 2): string {
	return String(value).padStart(width, "0");
}

function formatLocalTimestamp(date: Date): string {
	const offsetMinutes = -date.getTimezoneOffset();
	const absoluteOffset = Math.abs(offsetMinutes);
	const offsetSign = offsetMinutes >= 0 ? "+" : "-";
	return (
		`${padTimestampPart(date.getFullYear(), 4)}-${padTimestampPart(date.getMonth() + 1)}-${padTimestampPart(date.getDate())}` +
		`T${padTimestampPart(date.getHours())}:${padTimestampPart(date.getMinutes())}:${padTimestampPart(date.getSeconds())}` +
		`.${padTimestampPart(date.getMilliseconds(), 3)}${offsetSign}${padTimestampPart(Math.floor(absoluteOffset / 60))}` +
		`:${padTimestampPart(absoluteOffset % 60)}`
	);
}

const FORMAT_TOKEN_PATTERN = /%[scdjifoO%]/;

const logContextStorage = new AsyncLocalStorage<Readonly<Record<string, unknown>>>();

/**
 * Run `fn` with `context`'s fields on every record logged while it runs,
 * including from the promises, timers and callbacks it starts. A nested call
 * replaces the enclosing context, as a subagent's session replaces its
 * parent's; a field passed to the log call itself wins. Fields are read as each
 * record is written, so a getter stays current.
 */
export function withContext<T>(context: Readonly<Record<string, unknown>>, fn: () => T): T {
	return logContextStorage.run(context, fn);
}

/**
 * Run `fn` outside any {@link withContext}: for process-wide work started on
 * behalf of one caller, such as a shared server's read loop, whose later
 * records belong to no single caller.
 */
export function withoutContext<T>(fn: () => T): T {
	return logContextStorage.exit(fn);
}

/**
 * Serialize one log record: timestamp, level, pid, message, then the `scoped`
 * ({@link withContext}) fields and the context fields.
 */
function formatLogRecord(
	level: LogLevel,
	message: string,
	context: Record<string, unknown> | undefined,
	timestamp: string,
	scoped: Readonly<Record<string, unknown>> | undefined,
): string {
	const metadata =
		!FORMAT_TOKEN_PATTERN.test(message) && context !== null && typeof context === "object" ? context : undefined;
	const entry: Record<string, unknown> = {
		timestamp,
		level,
		pid: process.pid,
		// A context carrying its own `message` (an Error passed as the context) is folded into the
		// line's. Safe while the only scoped `withContext` field is `sessionId`: a forwarded record
		// merges those fields into its context, so a scoped field named `message` would reach here
		// as the context's and rewrite the line's message on that path and not on the local one.
		// Anyone adding a scoped field of that name has to deal with it there first.
		message: metadata?.message ? `${message} ${metadata.message}` : message,
	};
	if (scoped) {
		for (const key of Object.keys(scoped)) {
			if (key !== "level" && key !== "timestamp" && key !== "message") entry[key] = scoped[key];
		}
	}
	if (metadata) {
		for (const key of Object.keys(metadata)) {
			if (key !== "level" && key !== "timestamp" && key !== "message") entry[key] = metadata[key];
		}
		// An Error passed as the context carries these as non-enumerable fields.
		if (metadata.stack) entry.stack = metadata.stack;
		if (metadata.cause) entry.cause = metadata.cause;
	}
	return mayContainError(entry) ? JSON.stringify(entry, jsonReplacer) : JSON.stringify(entry);
}

/** Longest a buffered file record waits before it is written. */
const FILE_FLUSH_INTERVAL_MS = 1_000;
/** Buffered bytes at which the file batch is written immediately. */
const FILE_FLUSH_BYTES = 64 * 1024;

let exitFlushInstalled = false;
/** Set once the process is exiting: every later record is written immediately. */
let exiting = false;

/** Sources of records held outside this logger; see {@link registerFlushSource}. */
const flushSources = new Set<(final: boolean) => void>();
/** A source is handing over its records: a flush it causes must not ask the sources again. */
let drainingFlushSources = false;

/**
 * Register a source of records held outside this logger (the native addon's queue, see
 * `native-log.ts`). Every {@link flush} first asks each source to log what it holds, so those
 * records are written with the rest. `final` is true on the process's last flush
 * ({@link flushForExit}): nothing drains after it, so the source must stop holding records. A
 * source that throws is reported in the log file, or on stderr when the file refuses the report
 * and the TUI's stderr guard does not hold fd 2. Returns a disposer.
 */
export function registerFlushSource(source: (final: boolean) => void): () => void {
	flushSources.add(source);
	return () => {
		flushSources.delete(source);
	};
}

function drainFlushSources(final: boolean): void {
	if (drainingFlushSources) return;
	drainingFlushSources = true;
	try {
		for (const source of flushSources) {
			try {
				source(final);
			} catch (error) {
				// Its records are in no file. Under the stderr guard fd 2 is the log file itself or
				// /dev/null, so stderr is tried only when the guard is off. The limit: a log file that
				// refuses this report while the guard holds fd 2 loses it.
				const message = `a log source could not hand over its records: ${String(error)}`;
				const file = emitForeign({ level: "error", message, context: undefined, timestamp: new Date() });
				if (file === "failed" && !isTerminalStderrSuppressed()) {
					try {
						fs.writeSync(2, `omp: ${message}${os.EOL}`);
					} catch {
						// Nothing is left to report to.
					}
				}
			}
		}
	} finally {
		drainingFlushSources = false;
	}
}

/**
 * One rotation record, in the same shape as every other record so existing
 * readers parse it: `logRotation` is the side (`closing` in the part being
 * left, `opening` in the part that continues it), and `previousFile` /
 * `nextFile` name the two parts.
 */
function rotationContinuationRecord(continuation: RotationContinuation): string {
	const message =
		continuation.kind === "closing"
			? `log continues in ${continuation.next}`
			: `log continues from ${continuation.previous}`;
	return formatLogRecord(
		"info",
		message,
		{
			logRotation: continuation.kind,
			previousFile: continuation.previous,
			nextFile: continuation.next,
		},
		formatLocalTimestamp(new Date()),
		undefined,
	);
}

/** Build a rotating file sink with process-local rotation and shared retention. */
function makeFileTransport(dir?: string): RotatingFileSink {
	const logsDir = ensureDir(dir ?? getLogsDir());
	schedulePruneStaleProcessLogs(logsDir);
	if (!exitFlushInstalled) {
		exitFlushInstalled = true;
		// Natural exit and process.exit(); signal and fatal exits that bypass the
		// `exit` event call flushForExit() through postmortem's exitProcess().
		process.on("exit", flushForExit);
	}
	// The sink opens (and creates) its file on the first batch written.
	return new RotatingFileSink({
		directory: logsDir,
		filenamePrefix: "omp",
		filenameSuffix: String(process.pid),
		maxBytes: 10 * 1024 * 1024,
		maxFiles: 5,
		batch: { intervalMs: FILE_FLUSH_INTERVAL_MS, maxBytes: FILE_FLUSH_BYTES },
		// Keep the stderr guard's fd 2 on the file this sink is writing.
		onRotate: setStderrRedirectTarget,
		// A reader who holds one part must be able to reach the next: the part
		// that fills ends by naming its successor, the successor begins by
		// naming it. Without them a rotated file reads as a process that went
		// silent mid-run.
		continuationRecord: rotationContinuationRecord,
		// This sink's own `maxFiles` pruning cuts the chain backwards; the oldest
		// part left says which parts are gone, as the shared sweep does.
		retentionRecord: removed => retentionGapRecord(process.pid, removed),
	});
}

const LOG_LEVEL_RANK: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };
/** `warn` and `error` records are written at once, with everything buffered before them. */
const IMMEDIATE_FLUSH_RANK = LOG_LEVEL_RANK.warn;

/**
 * Rank of the most verbose level the file transport persists: `OMP_LOG_LEVEL`
 * (error|warn|info|debug, case-insensitive), default `debug` (everything).
 */
function resolveFileLevelRank(): number {
	const requested = process.env.OMP_LOG_LEVEL?.trim().toLowerCase();
	return requested && Object.hasOwn(LOG_LEVEL_RANK, requested)
		? LOG_LEVEL_RANK[requested as LogLevel]
		: LOG_LEVEL_RANK.debug;
}

/**
 * Write buffered file records to disk now, after the records the sources of
 * {@link registerFlushSource} hold. The file transport batches records (one
 * write per second or per 64 KiB) and writes `warn`/`error` records
 * immediately; process exit flushes on its own. Call this before handing the
 * log file to something that reads it in-process. Never throws.
 */
export function flush(): void {
	drainFlushSources(false);
	flushTransports();
}

/**
 * The process's last flush: every later record is written at once, each source of
 * {@link registerFlushSource} hands over its records and stops holding any, and the buffered
 * records are written. Runs on the `exit` event, and from postmortem's exitProcess(), whose exit
 * skips that event. Never throws.
 */
export function flushForExit(): void {
	exiting = true;
	drainFlushSources(true);
	flushTransports();
}

function flushTransports(): void {
	try {
		if (logForwarder) logForwarder.flush();
		else activeTransports?.file?.flush();
	} catch {
		// Flushing diagnostics must never mask the caller's own work or failure.
	}
}

/**
 * The log file this process is writing now: the part the rotating sink last
 * opened, which after a size or local-day rotation is NOT
 * {@link getLogPath}'s `omp.<day>.<pid>.log`. Falls back to that name while no
 * record has been written yet, or when the file transport is off.
 *
 * Anything that shows an owner "the log" must resolve it here, or it shows a
 * part the process left hours ago and reads as a process that went silent.
 *
 * It answers for a reader who wants to be pointed at the log, so it always
 * names something. A caller that must READ A RECORD BACK wants
 * {@link activeLogPath} instead: the fallback here is a name no record of this
 * process need be in, and a forwarding thread's records are in no file of its
 * own at all.
 */
export function currentLogPath(): string {
	return activeTransports?.file?.activePath ?? getLogPath();
}

/**
 * The pathname this process's file transport is writing, or `undefined` when no file transport
 * is configured, when this thread forwards its records, or before the transport has chosen a
 * name. The name is chosen before the file behind it is opened, so a record still buffered can
 * name a file that does not exist yet: a reader of it finds nothing, which is the safe answer.
 *
 * For a caller that must establish, and not assume, that the log a reader opens holds a record
 * it logged: {@link LogFileWrite} cannot say so (see its doc), and reading this file back is
 * the only thing that can.
 */
export function activeLogPath(): string | undefined {
	return logForwarder ? undefined : activeTransports?.file?.activePath;
}

/**
 * Desired transport configuration, applied when local logging is initialized.
 * Default: file ON (TUI-safe), console OFF.
 */
let transportOpts: { console?: boolean; file?: boolean | string } = { file: true };

interface LocalTransports {
	readonly file: RotatingFileSink | undefined;
	readonly console: boolean;
	/** Rank of the most verbose level written to {@link file}. */
	readonly fileLevelRank: number;
}

/** Local transports, constructed lazily on first log emission. */
let activeTransports: LocalTransports | undefined;

function buildTransports(opts: { console?: boolean; file?: boolean | string }): LocalTransports {
	return {
		file: opts.file ? makeFileTransport(typeof opts.file === "string" ? opts.file : undefined) : undefined,
		console: opts.console === true,
		fileLevelRank: resolveFileLevelRank(),
	};
}

function getLocalTransports(): LocalTransports {
	activeTransports ??= buildTransports(transportOpts);
	return activeTransports;
}

/**
 * Write one record to the local transports, and report where it got with the log
 * file ({@link LogFileWrite}). A `foreignTimestamp` marks a record another thread
 * logged ({@link emitForeign}): it keeps that time and gets no {@link withContext}
 * fields of this call stack, while the file still rotates by the current day so a
 * late record cannot reopen an earlier day's file.
 *
 * The answer is the file transport's own ({@link RotatingFileSink.write}), and only its own: a
 * console write that fails after the file took the record leaves the answer `"written"`, because
 * the claim is about the log file. A record with no file transport to take it, and one the
 * transport buffered for a later batch, both read `"unknown"`. A throw from the file write is
 * not caught here: it reaches the caller, which reads it as `"failed"`.
 */
function emitLocally(
	level: LogLevel,
	message: string,
	context: Record<string, unknown> | undefined,
	foreignTimestamp?: Date,
): LogFileWrite {
	const transports = getLocalTransports();
	const rank = LOG_LEVEL_RANK[level];
	const file = rank <= transports.fileLevelRank ? transports.file : undefined;
	if (!file && !transports.console) return "unknown";
	const now = new Date();
	const scoped = foreignTimestamp ? undefined : logContextStorage.getStore();
	const line = formatLogRecord(level, message, context, formatLocalTimestamp(foreignTimestamp ?? now), scoped);
	const flushNow = rank <= IMMEDIATE_FLUSH_RANK || exiting;
	const wrote = file?.write(line, flushNow, localDay(now)) ?? "unknown";
	if (transports.console) {
		try {
			fs.writeSync(1, `${line}${os.EOL}`);
		} catch {
			// The console is a side channel of its own: a broken pipe there says nothing about the
			// file, and must not turn a record the file holds into one reported as lost.
		}
	}
	return wrote;
}

/**
 * Replace the active log transports. Pass `console: true, file: false` for
 * long-running services (the auth broker, etc.) that want their structured
 * logs piped into a process supervisor instead of the rotating file.
 * The previous file transport writes its buffered records before closing, and
 * the file level (`OMP_LOG_LEVEL`) is re-read on each reconfiguration.
 */
export function setTransports(opts: { console?: boolean; file?: boolean | string }): void {
	transportOpts = opts;
	if (!activeTransports) return; // applied lazily when local logging is first initialized
	const previousTransports = activeTransports;
	activeTransports = { file: undefined, console: false, fileLevelRank: previousTransports.fileLevelRank };
	previousTransports.file?.close();
	activeTransports = buildTransports(opts);
}

/**
 * Log an error message.
 * @param message - The message to log.
 * @param context - The context to log.
 */
export function error(message: string, context?: Record<string, unknown>): void {
	if (logForwarder) return forwardRecord(logForwarder, "error", message, context);
	let file: LogFileWrite = "failed";
	try {
		file = emitLocally("error", message, context);
	} catch {
		// Silently ignore logging failures; the sinks still get the record, and `file` says the
		// log file does not hold it.
	}
	emitToSinks("error", message, context, file);
}

/**
 * Log a warning message.
 * @param message - The message to log.
 * @param context - The context to log.
 */
export function warn(message: string, context?: Record<string, unknown>): void {
	if (logForwarder) return forwardRecord(logForwarder, "warn", message, context);
	let file: LogFileWrite = "failed";
	try {
		file = emitLocally("warn", message, context);
	} catch {
		// Silently ignore logging failures; the sinks still get the record, and `file` says so.
	}
	emitToSinks("warn", message, context, file);
}

/**
 * Log an informational message.
 * @param message - The message to log.
 * @param context - The context to log.
 */
export function info(message: string, context?: Record<string, unknown>): void {
	if (logForwarder) return forwardRecord(logForwarder, "info", message, context);
	let file: LogFileWrite = "failed";
	try {
		file = emitLocally("info", message, context);
	} catch {
		// Silently ignore logging failures; the sinks still get the record, and `file` says so.
	}
	emitToSinks("info", message, context, file);
}

/**
 * Log a debug message.
 * @param message - The message to log.
 * @param context - The context to log.
 */
export function debug(message: string, context?: Record<string, unknown>): void {
	if (logForwarder) return forwardRecord(logForwarder, "debug", message, context);
	let file: LogFileWrite = "failed";
	try {
		file = emitLocally("debug", message, context);
	} catch {
		// Silently ignore logging failures; the sinks still get the record, and `file` says so.
	}
	emitToSinks("debug", message, context, file);
}

/**
 * Streaming startup markers, enabled by `PI_DEBUG_STARTUP`. Unlike the
 * PI_TIMING tree (printed only after startup completes), these write one
 * synchronous stderr line as each phase begins/ends, so a hard hang still
 * shows the last phase that started. `fs.writeSync(2)` is used deliberately:
 * it cannot be reordered or buffered past a synchronous block of the event
 * loop (dlopen, sync fs on a dead mount, spawnSync).
 */
export function startupMarker(text: string): void {
	if (!process.env.PI_DEBUG_STARTUP) return;
	try {
		fs.writeSync(2, `[startup] ${text}\n`);
	} catch {
		// stderr unavailable; markers are best-effort
	}
}

const LOGGED_TIMING_THRESHOLD_MS = 0.5;

interface Span {
	op: string;
	start: number;
	end?: number;
	parent?: Span;
	children: Span[];
	/** Marker / point event without a duration. */
	point?: boolean;
	/** Absolute module path for module-load spans. */
	modulePath?: string;
	/** Own top-level module body / TLA duration for module-load spans. */
	moduleBodyMs?: number;
	/** Resolved static imports for module-load spans. */
	moduleImports?: string[];
}
const spanStorage = new AsyncLocalStorage<Span>();
let gRootSpan: Span | undefined;
let gRecordTimings = false;

export function timingModeIncludes(option: "full" | "x"): boolean {
	const value = process.env.PI_TIMING;
	if (!value) return false;
	if (value === option) return true;
	let start = 0;
	for (let i = 0; i <= value.length; i++) {
		const code = i === value.length ? 44 : value.charCodeAt(i);
		const separator = code === 44 || code === 58 || code === 59 || code === 43 || code <= 32;
		if (!separator) continue;
		if (i > start && value.slice(start, i) === option) return true;
		start = i + 1;
	}
	return false;
}

export function shouldExitAfterTimings(): boolean {
	return timingModeIncludes("x") || timingModeIncludes("full");
}

/**
 * Print collected timings as an indented tree.
 * Each span shows wall duration; parents with children also show "(self)" for unattributed time.
 * Sibling spans are sorted by start time. Spans whose intervals overlap with siblings ran in parallel.
 */
export function printTimings(): void {
	if (!gRecordTimings || !gRootSpan) {
		console.error("\n--- Startup Timings ---\n(no markers)\n");
		return;
	}

	gRootSpan.end = performance.now();
	// Splice any preload-captured module-load events into the tree as root
	// children and back-extend the root window over them, so the static-import
	// phase that ran before the first explicit marker becomes visible (the
	// `(modules)` summary below) instead of being lumped into the opaque
	// `(before instrumentation)` figure.
	spliceModuleLoadBuffer();
	const lines: string[] = [];
	lines.push("");
	lines.push("--- Startup timings (hierarchical) ---");
	// performance.now() shares the process-start origin, so the root span's start
	// is the wall time before the first marker — runtime init plus any module
	// loads not captured below. With the module-load preload active this shrinks
	// to ~runtime init because the load phase is back-folded into the window.
	if (gRootSpan.start > LOGGED_TIMING_THRESHOLD_MS) {
		lines.push(`(before instrumentation): ${fmtMs(gRootSpan.start)} [runtime init + module load]`);
	}
	const work: Span[] = [];
	const loads: Span[] = [];
	for (const child of gRootSpan.children) {
		if (isModuleLoadSpan(child)) loads.push(child);
		else work.push(child);
	}
	for (const child of work.sort((a, b) => a.start - b.start)) {
		printSpan(child, 0, lines);
	}
	if (loads.length > 0) {
		printModuleLoadSummary(loads, 0, lines);
	}
	// Surface the root's own unattributed time so the gap between the visible
	// top-level spans and Total isn't silently swallowed.
	const rootSelf = selfTimeOf(gRootSpan);
	if (gRootSpan.children.length > 0 && rootSelf > LOGGED_TIMING_THRESHOLD_MS) {
		lines.push(`(unattributed self): ${fmtMs(rootSelf)}`);
	}
	const totalMs = (gRootSpan.end - gRootSpan.start).toFixed(1);
	lines.push(`Total: ${totalMs}ms (since first marker)`);
	lines.push("--------------------------------------");
	lines.push("");
	console.error(lines.join("\n"));
	gRootSpan.end = undefined;
}

/**
 * Begin recording startup timings under a new root span.
 * Idempotent: a second call while already recording is a no-op, so an explicit
 * starter (main.ts) and any future early starter can coexist.
 */
export function startTiming(): void {
	if (gRecordTimings) return;
	gRootSpan = {
		op: "(root)",
		start: performance.now(),
		parent: undefined,
		children: [],
	};
	gRecordTimings = true;
}

/**
 * Record an externally-measured span as a leaf child of the active span (or root
 * when no span is active). Used by {@link spliceModuleLoadBuffer} to fold
 * preload-captured module windows into the tree.
 */
export function recordModuleLoadSpan(
	path: string,
	start: number,
	durationMs: number,
	bodyMs?: number,
	imports: string[] = [],
): void {
	if (!gRecordTimings || !gRootSpan) return;
	const parent = spanStorage.getStore() ?? gRootSpan;
	const span: Span = {
		op: `load:${shortenLoadPath(path)}`,
		start,
		end: start + durationMs,
		parent,
		children: [],
		modulePath: path,
		moduleBodyMs: bodyMs,
		moduleImports: imports,
	};
	parent.children.push(span);
}

/**
 * Drain the preload's module-load buffer (see module-timer.ts) into the tree as
 * `load:` children of the root, then back-extend the root window to the earliest
 * captured read so the pre-marker load phase is counted in Total rather than
 * hidden as `(before instrumentation)`. No-op when nothing was captured (e.g. no
 * `--preload`, or a compiled binary where module reads are not interceptable).
 */
function spliceModuleLoadBuffer(): void {
	if (!gRootSpan) return;
	const events = drainModuleLoadEvents();
	if (events.length === 0) return;
	let earliest = gRootSpan.start;
	for (const event of events) {
		recordModuleLoadSpan(event.path, event.start, event.durationMs, event.bodyMs, event.imports);
		if (event.start < earliest) earliest = event.start;
	}
	gRootSpan.start = earliest;
}

function shortenLoadPath(p: string): string {
	const cwd = process.cwd();
	if (p.startsWith(`${cwd}/`)) return p.slice(cwd.length + 1);
	const home = process.env.HOME;
	if (home && p.startsWith(`${home}/`)) return `~/${p.slice(home.length + 1)}`;
	return p;
}

/**
 * End timing window and clear buffers.
 */
export function endTiming(): void {
	gRootSpan = undefined;
	gRecordTimings = false;
}

/**
 * Ops of the currently-open span chain (root → deepest), following the most
 * recently started unfinished child at each level. Lets a startup watchdog
 * name the phase a stalled startup is stuck in.
 */
export function openSpanPath(): string[] {
	const ops: string[] = [];
	let node = gRootSpan;
	while (node) {
		let next: Span | undefined;
		for (let i = node.children.length - 1; i >= 0; i--) {
			if (node.children[i].end === undefined) {
				next = node.children[i];
				break;
			}
		}
		if (!next) break;
		ops.push(next.op);
		node = next;
	}
	return ops;
}

function durationOf(span: Span): number {
	if (span.point || span.end === undefined) return 0;
	return span.end - span.start;
}

/** Self time = total - union of child intervals (handles parallel children correctly). */
function selfTimeOf(span: Span): number {
	const dur = durationOf(span);
	if (span.children.length === 0 || span.point) return dur;
	const intervals = span.children
		.filter(c => !c.point && c.end !== undefined)
		.map(c => [c.start, c.end as number] as const)
		.sort((a, b) => a[0] - b[0]);
	if (intervals.length === 0) return dur;
	let union = 0;
	let curStart = intervals[0][0];
	let curEnd = intervals[0][1];
	for (let i = 1; i < intervals.length; i++) {
		const [s, e] = intervals[i];
		if (s > curEnd) {
			union += curEnd - curStart;
			curStart = s;
			curEnd = e;
		} else if (e > curEnd) {
			curEnd = e;
		}
	}
	union += curEnd - curStart;
	return Math.max(0, dur - union);
}

function fmtMs(ms: number): string {
	if (ms < 1) return `${ms.toFixed(2)}ms`;
	if (ms < 100) return `${ms.toFixed(1)}ms`;
	return `${ms.toFixed(0)}ms`;
}

const MODULE_LOAD_PREFIX = "load:";
const MODULE_LOAD_VERBOSE_TOP = 10;
const MODULE_TREE_MAX_DEPTH = 5;
const MODULE_TREE_ROOT_TOP = 5;
const MODULE_TREE_CHILD_TOP = 8;

interface ModuleTimingNode {
	span: Span;
	children: ModuleTimingNode[];
	parents: number;
	body: number;
}

function isModuleLoadSpan(span: Span): boolean {
	return span.op.startsWith(MODULE_LOAD_PREFIX);
}

function printSpan(span: Span, depth: number, lines: string[]): void {
	const indent = "  ".repeat(depth);
	if (span.point) {
		lines.push(`${indent}• ${span.op}`);
		return;
	}
	const dur = durationOf(span);
	if (dur < LOGGED_TIMING_THRESHOLD_MS && span.children.length === 0) return;
	const parallel = isParallel(span);
	const tag = parallel ? " [parallel]" : "";
	const self = selfTimeOf(span);
	const selfStr = span.children.length > 0 && self > LOGGED_TIMING_THRESHOLD_MS ? ` (self ${fmtMs(self)})` : "";
	// Start offset from process origin: gaps between consecutive siblings are
	// the parent's own (unspanned) work, which duration alone cannot locate.
	lines.push(`${indent}${span.op}: ${fmtMs(dur)}${selfStr}${tag} @${span.start.toFixed(0)}ms`);

	// Split children into work spans and module-load spans for summarization.
	const work: Span[] = [];
	const loads: Span[] = [];
	for (const child of span.children) {
		if (isModuleLoadSpan(child)) loads.push(child);
		else work.push(child);
	}
	for (const child of work.sort((a, b) => a.start - b.start)) {
		printSpan(child, depth + 1, lines);
	}
	if (loads.length > 0) {
		printModuleLoadSummary(loads, depth + 1, lines);
	}
}

/** Render module-load spans as a dependency-aware DAG/tree. */
function printModuleLoadSummary(loads: Span[], depth: number, lines: string[]): void {
	const childIndent = "  ".repeat(depth);
	const grandIndent = "  ".repeat(depth + 1);
	let unionStart = Number.POSITIVE_INFINITY;
	let unionEnd = 0;
	for (const span of loads) {
		if (span.end === undefined) continue;
		if (span.start < unionStart) unionStart = span.start;
		if (span.end > unionEnd) unionEnd = span.end;
	}
	const wall = unionEnd > unionStart ? unionEnd - unionStart : 0;
	const nodes = buildModuleTimingGraph(loads);
	lines.push(`${childIndent}(modules): ${loads.length} loaded, wall ${fmtMs(wall)}`);
	if (nodes.length === 0) return;

	const showAll = timingModeIncludes("full");
	const byBody = [...nodes].sort(compareModuleNodes);
	const topBody = showAll ? byBody : byBody.slice(0, MODULE_LOAD_VERBOSE_TOP);
	lines.push(`${grandIndent}top body/TLA:`);
	for (const node of topBody) {
		if (!showAll && node.body < LOGGED_TIMING_THRESHOLD_MS) break;
		lines.push(`${grandIndent}  ${node.span.op}: body ${fmtMs(node.body)} (total ${fmtMs(durationOf(node.span))})`);
	}
	if (!showAll && byBody.length > MODULE_LOAD_VERBOSE_TOP) {
		lines.push(`${grandIndent}  … ${byBody.length - MODULE_LOAD_VERBOSE_TOP} more (PI_TIMING=full to show all)`);
	}

	const roots = nodes.filter(node => node.parents === 0);
	const treeRoots = (roots.length > 0 ? roots : nodes).sort((a, b) => durationOf(b.span) - durationOf(a.span));
	const visibleRoots = showAll ? treeRoots : treeRoots.slice(0, MODULE_TREE_ROOT_TOP);
	lines.push(`${grandIndent}tree:`);
	const rendered = new Set<string>();
	for (const node of visibleRoots) {
		renderModuleTimingNode(node, depth + 2, lines, rendered, new Set<string>(), showAll);
	}
	if (!showAll && treeRoots.length > MODULE_TREE_ROOT_TOP) {
		lines.push(
			`${grandIndent}  … ${treeRoots.length - MODULE_TREE_ROOT_TOP} more roots (PI_TIMING=full to show all)`,
		);
	}
}

function buildModuleTimingGraph(loads: Span[]): ModuleTimingNode[] {
	const nodes = new Map<string, ModuleTimingNode>();
	for (const span of loads) {
		if (!span.modulePath || span.end === undefined) continue;
		nodes.set(span.modulePath, { span, children: [], parents: 0, body: span.moduleBodyMs ?? 0 });
	}
	for (const node of nodes.values()) {
		for (const childPath of node.span.moduleImports ?? []) {
			const child = nodes.get(childPath);
			if (!child || child === node) continue;
			node.children.push(child);
			child.parents++;
		}
	}
	for (const node of nodes.values()) {
		node.children.sort(compareModuleNodes);
	}
	return [...nodes.values()];
}

function compareModuleNodes(a: ModuleTimingNode, b: ModuleTimingNode): number {
	const bodyDiff = b.body - a.body;
	if (Math.abs(bodyDiff) > 0.001) return bodyDiff;
	return durationOf(b.span) - durationOf(a.span);
}

function renderModuleTimingNode(
	node: ModuleTimingNode,
	depth: number,
	lines: string[],
	rendered: Set<string>,
	ancestors: Set<string>,
	showAll: boolean,
): void {
	const path = node.span.modulePath;
	if (!path) return;
	const indent = "  ".repeat(depth);
	const total = durationOf(node.span);
	if (!showAll && total < LOGGED_TIMING_THRESHOLD_MS && node.children.length === 0) return;
	const wait = Math.max(0, total - node.body);
	const shared = node.parents > 1 ? " [shared]" : "";
	const timing =
		node.body > LOGGED_TIMING_THRESHOLD_MS || node.children.length > 0
			? ` (body ${fmtMs(node.body)}, wait ${fmtMs(wait)})`
			: "";
	const alreadyRendered = rendered.has(path);
	const cycle = ancestors.has(path);
	const suffix = cycle ? " [cycle]" : alreadyRendered ? " [already shown]" : "";
	lines.push(`${indent}${node.span.op}: ${fmtMs(total)}${timing}${shared}${suffix}`);
	if (cycle || alreadyRendered) return;
	rendered.add(path);
	ancestors.add(path);
	if (!showAll && ancestors.size >= MODULE_TREE_MAX_DEPTH) {
		if (node.children.length > 0) {
			lines.push(`${indent}  … ${node.children.length} imports deeper (PI_TIMING=full to show all)`);
		}
		ancestors.delete(path);
		return;
	}
	const visibleChildren = showAll ? node.children : node.children.slice(0, MODULE_TREE_CHILD_TOP);
	for (const child of visibleChildren) {
		renderModuleTimingNode(child, depth + 1, lines, rendered, ancestors, showAll);
	}
	if (!showAll && node.children.length > MODULE_TREE_CHILD_TOP) {
		lines.push(
			`${indent}  … ${node.children.length - MODULE_TREE_CHILD_TOP} more imports (PI_TIMING=full to show all)`,
		);
	}
	ancestors.delete(path);
}

/** A span is parallel if it overlaps a sibling that started before it. */
function isParallel(span: Span): boolean {
	const parent = span.parent;
	if (!parent || span.end === undefined) return false;
	for (const sibling of parent.children) {
		if (sibling === span || sibling.end === undefined || sibling.point) continue;
		// Overlap test: A overlaps B iff A.start < B.end && B.start < A.end
		if (sibling.start < span.end && span.start < sibling.end) return true;
	}
	return false;
}

/**
 * Time a span. Three forms:
 *   time(op)                    — point event (zero-duration breadcrumb)
 *   time(op, fn, ...args)        — wrap fn in a span; returns fn's return value (sync or Promise)
 *
 * Spans nest hierarchically via AsyncLocalStorage: a child started inside another span's fn
 * (even across awaits) becomes that span's child. Parallel children are recorded as siblings
 * with overlapping intervals.
 */
export function time(op: string): void;
export function time<T, A extends unknown[]>(op: string, fn: (...args: A) => T, ...args: A): T;
export function time<T, A extends unknown[]>(op: string, fn?: (...args: A) => T, ...args: A): T | undefined {
	const recording = gRecordTimings && gRootSpan !== undefined;

	if (fn === undefined) {
		startupMarker(op);
		if (!recording) return undefined as T;
		const parent = spanStorage.getStore() ?? gRootSpan!;
		const now = performance.now();
		parent.children.push({ op, start: now, end: now, parent, children: [], point: true });
		return undefined as T;
	}

	if (!recording && !process.env.PI_DEBUG_STARTUP) {
		return fn(...args);
	}

	startupMarker(`${op}:start`);
	let span: Span | undefined;
	if (recording) {
		const parent = spanStorage.getStore() ?? gRootSpan!;
		span = { op, start: performance.now(), parent, children: [] };
		parent.children.push(span);
	}

	const finish = (ok: boolean): void => {
		if (span) span.end = performance.now();
		startupMarker(ok ? `${op}:done` : `${op}:fail`);
	};
	try {
		const result = span ? spanStorage.run(span, () => fn(...args)) : fn(...args);
		if (isPromise(result)) {
			return result.then(
				value => {
					finish(true);
					return value;
				},
				error => {
					finish(false);
					throw error;
				},
			) as T;
		}
		finish(true);
		return result;
	} catch (error) {
		finish(false);
		throw error;
	}
}
