/** Process-local rotating file sink: local-day and size rotation with bounded retention. */
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { localDay } from "../dirs";

/**
 * Runs a function in the async context this module was loaded in, before any caller's store was set. A timer keeps
 * the async context it is set in (the value of every `AsyncLocalStorage` store then) until it runs, and the batch flush
 * timer is set by whichever write starts a batch: set there, it would keep that writer's stores, and all they reach,
 * for up to a flush interval.
 */
const inLoadContext = AsyncLocalStorage.snapshot();

/** Write batching for {@link RotatingFileSink}. */
export interface RotatingFileBatchOptions {
	/** Longest a buffered record waits before an unref'd timer writes it. */
	readonly intervalMs: number;
	/** Buffered UTF-8 bytes at which the batch is written immediately. */
	readonly maxBytes: number;
}

/**
 * One side of a rotation handover: the part being left and the part that
 * continues it, by file name.
 */
export interface RotationContinuation {
	/** `"closing"`: written last in {@link previous}. `"opening"`: written first in {@link next}. */
	readonly kind: "closing" | "opening";
	/** File name, without its directory, of the part being left. */
	readonly previous: string;
	/** File name, without its directory, of the part that continues it. */
	readonly next: string;
}

/** Configuration for a process-local rotating file sink. */
export interface RotatingFileOptions {
	readonly directory: string;
	readonly filenamePrefix: string;
	readonly filenameSuffix: string;
	readonly maxBytes: number;
	readonly maxFiles: number;
	/**
	 * Buffer records and write them together instead of one write per record.
	 * Without it every record is written as it arrives.
	 */
	readonly batch?: RotatingFileBatchOptions;
	/**
	 * Called with the new active file path whenever the sink opens a different
	 * file — first write, local-day rotation, and size rotation alike.
	 *
	 * Consumers that hold their own descriptor on the active log (the macOS
	 * stderr guard dup2s it onto fd 2) use this to follow the sink instead of
	 * staying pinned to a file the sink later prunes.
	 */
	readonly onRotate?: (filePath: string) => void;
	/**
	 * Formats the record that marks a rotation, called once per side: the
	 * `"closing"` record is the last record this sink writes to the part being
	 * left and the `"opening"` record the first record of the part that follows
	 * it, so a reader who holds either part can reach the other. The returned
	 * line is written like any other record (no trailing EOL), and a sink
	 * without this option writes no rotation records at all.
	 *
	 * The first file a sink opens continues nothing and gets no record.
	 *
	 * The opening record is written before the closing one, so a process killed
	 * between them leaves a reader with no pointer rather than a pointer to a
	 * part that was never created. A reader should SCAN a part for its closing
	 * record instead of reading the last line: writes that bypass this sink
	 * (the stderr guard's duplicated fd 2) can land after it.
	 */
	readonly continuationRecord?: (continuation: RotationContinuation) => string;
	/**
	 * Formats the record that marks this sink's own retention: when `maxFiles`
	 * is passed, the parts it deleted are named in the oldest part left, so a
	 * reader whose `previousFile` is missing reads why. Pruning is
	 * oldest-first, so only the backward chain can be cut this way, and a sink
	 * without this option writes no such record.
	 */
	readonly retentionRecord?: (removedFiles: readonly string[]) => string;
}

/**
 * Synchronous append sink with local-day and size rotation plus bounded retention.
 *
 * Construction performs no filesystem I/O: the first file is created when the
 * first record is written out, so a process that never logs leaves nothing on
 * disk. Every file name embeds the owning process's suffix (its PID), so the
 * set of files this sink created is tracked in memory; files left by earlier
 * processes are pruned by name pattern in the logger, not by this sink.
 *
 * With {@link RotatingFileOptions.batch}, records are buffered and written in
 * one `write` per batch. Buffered bytes already count toward the active file's
 * size, and the buffer is written to its file before any rotation, so file
 * selection matches an unbatched sink record for record.
 */
export class RotatingFileSink {
	readonly #directory: string;
	readonly #filenamePrefix: string;
	readonly #filenameSuffix: string;
	readonly #maxBytes: number;
	readonly #maxFiles: number;
	readonly #batch: RotatingFileBatchOptions | undefined;
	readonly #onRotate: ((filePath: string) => void) | undefined;
	readonly #continuationRecord: ((continuation: RotationContinuation) => string) | undefined;
	readonly #retentionRecord: ((removedFiles: readonly string[]) => string) | undefined;
	/** Files this sink created, oldest first. */
	readonly #files: string[] = [];
	#activeDay: string | undefined;
	#activeIndex = 0;
	#activePath: string | undefined;
	/** Size of the active file including buffered records not yet written. */
	#activeBytes = 0;
	#closed = false;
	// Held append fd: one descriptor per active file instead of
	// open+write+close per line. It is reopened on rotation and closed on
	// close()/rotation (required for Windows delete-on-prune semantics).
	#fd: number | undefined;
	/** Records for the active file not yet written, each ending in EOL. */
	#pending = "";
	#pendingBytes = 0;
	#flushTimer: NodeJS.Timeout | undefined;

	constructor(options: RotatingFileOptions) {
		this.#directory = options.directory;
		this.#filenamePrefix = options.filenamePrefix;
		this.#filenameSuffix = options.filenameSuffix;
		this.#maxBytes = options.maxBytes;
		this.#maxFiles = options.maxFiles;
		this.#batch = options.batch;
		this.#onRotate = options.onRotate;
		this.#continuationRecord = options.continuationRecord;
		this.#retentionRecord = options.retentionRecord;
	}

	#openFd(filePath: string): void {
		this.#closeFd();
		this.#fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND);
		try {
			this.#onRotate?.(filePath);
		} catch {
			// A rotation observer must never break logging.
		}
	}

	#closeFd(): void {
		if (this.#fd !== undefined) {
			try {
				fs.closeSync(this.#fd);
			} catch {
				// Best-effort: the fd may already be invalid after rotation.
			}
			this.#fd = undefined;
		}
	}

	/**
	 * Append one already-formatted log record. A batching sink buffers it unless
	 * `flushNow` is set or the buffer reached its size threshold; either way the
	 * whole buffer, this record included, is then written in order. `day` is the
	 * record's `localDay` key, so callers that already took the record's `Date`
	 * reuse it.
	 */
	write(line: string, flushNow = false, day = localDay(new Date())): void {
		if (this.#closed) return;
		this.#selectFile(day);
		this.#buffer(line);
		const batch = this.#batch;
		if (flushNow || !batch || this.#pendingBytes >= batch.maxBytes) {
			this.flush();
		} else if (this.#flushTimer === undefined) {
			this.#flushTimer = inLoadContext(() => setTimeout(this.#flushFromTimer, batch.intervalMs));
			this.#flushTimer.unref();
		}
	}

	/** Buffer one record for the active file, with no file selection of its own. */
	#buffer(line: string): void {
		const record = `${line}${os.EOL}`;
		const bytes = Buffer.byteLength(record, "utf8");
		this.#pending += record;
		this.#pendingBytes += bytes;
		this.#activeBytes += bytes;
	}

	/** Write every buffered record to the active file now. */
	flush(): void {
		if (this.#flushTimer !== undefined) {
			clearTimeout(this.#flushTimer);
			this.#flushTimer = undefined;
		}
		const activePath = this.#activePath;
		if (this.#pendingBytes === 0 || !activePath) return;
		const buf = Buffer.from(this.#pending, "utf8");
		// Drop the batch even if the write below fails, so a broken file cannot
		// make the buffer grow without bound.
		this.#pending = "";
		this.#pendingBytes = 0;
		if (this.#fd === undefined) {
			this.#registerFile(activePath);
			this.#openFd(activePath);
		}
		writeAll(this.#fd!, buf);
	}

	#flushFromTimer = (): void => {
		this.#flushTimer = undefined;
		try {
			this.flush();
		} catch {
			// A background flush has no caller to report to; logging never throws.
		}
	};

	/** Write buffered records, then stop accepting records. */
	close(): void {
		if (this.#closed) return;
		try {
			this.flush();
		} catch {
			// Best-effort: a failed final write must not keep the descriptor open.
		}
		this.#closed = true;
		this.#closeFd();
	}

	#selectFile(day: string): void {
		const dayChanged = day !== this.#activeDay;
		if (!dayChanged && this.#activeBytes <= this.#maxBytes) return;
		// Resolve the destination BEFORE anything is written, so the record that
		// closes the part being left can name the part that continues it. The
		// active path must not move until the buffer has been written to it.
		const previousPath = this.#activePath;
		let index = dayChanged ? 0 : this.#activeIndex;
		let nextPath = this.#pathFor(day, index);
		let nextBytes = dayChanged ? this.#sizeOf(nextPath) : this.#activeBytes;
		while (nextBytes > this.#maxBytes) {
			index++;
			nextPath = this.#pathFor(day, index);
			nextBytes = this.#sizeOf(nextPath);
		}
		// A sink's first file continues nothing, and a part this sink never
		// wrote to has no reader to hand on.
		const format = this.#continuationRecord;
		const handover =
			format !== undefined &&
			previousPath !== undefined &&
			previousPath !== nextPath &&
			(this.#fd !== undefined || this.#pendingBytes > 0)
				? { previous: path.basename(previousPath), next: path.basename(nextPath) }
				: undefined;
		let marks: { opening: string; closing: string } | undefined;
		if (format && handover) {
			try {
				marks = {
					opening: format({ kind: "opening", ...handover }),
					closing: format({ kind: "closing", ...handover }),
				};
			} catch {
				// A formatter that fails must not stop the rotation.
			}
		}
		// The buffered records belong to the current file: write them there, then
		// close its descriptor BEFORE the next file is registered, because
		// registration prunes beyond maxFiles — on Windows the pruned
		// predecessor cannot be deleted while still open, which would leak it.
		this.flush();
		this.#closeFd();
		this.#activeDay = day;
		this.#activeIndex = index;
		this.#activePath = nextPath;
		this.#activeBytes = nextBytes;
		if (!marks || previousPath === undefined) return;
		// The successor must exist before the part being left names it: a process
		// killed between the two writes leaves a reader with no pointer, which it
		// can see, rather than a pointer to a file that never appeared. So the
		// opening record is written at once instead of riding the next batch.
		this.#buffer(marks.opening);
		this.flush();
		// Registering the new part may have pruned the one being left; naming it
		// then would recreate a file retention just removed.
		if (this.#files.includes(previousPath)) this.#appendRecord(previousPath, marks.closing);
	}

	/** Append one record to a part this sink wrote earlier; see {@link appendLogRecord}. */
	#appendRecord(filePath: string, line: string): void {
		appendLogRecord(filePath, line);
	}

	#pathFor(day: string, index: number): string {
		const suffix = index === 0 ? "" : `.${index}`;
		return path.join(this.#directory, `${this.#filenamePrefix}.${day}.${this.#filenameSuffix}.log${suffix}`);
	}

	#sizeOf(filePath: string): number {
		try {
			return fs.statSync(filePath).size;
		} catch {
			return 0;
		}
	}

	/** Active log file this sink is writing to, or `undefined` before the first record. */
	get activePath(): string | undefined {
		return this.#activePath;
	}

	/**
	 * Track a file this sink created and prune beyond `maxFiles`, oldest first.
	 * Pruning cuts the chain backwards, so the oldest part left is told what is
	 * gone — the same record the logger's shared sweep writes.
	 */
	#registerFile(filePath: string): void {
		if (this.#files.includes(filePath)) return;
		this.#files.push(filePath);
		const removed: string[] = [];
		while (this.#files.length > this.#maxFiles) {
			const gone = this.#files.shift();
			if (!gone) break;
			try {
				fs.rmSync(gone, { force: true });
				removed.push(path.basename(gone));
			} catch {
				// Retention is best-effort; the current record must still be written.
			}
		}
		const oldest = this.#files[0];
		if (removed.length === 0 || oldest === undefined || this.#retentionRecord === undefined) return;
		// A part this sink has not created yet cannot carry the note; the chain
		// it would describe is one file long anyway.
		this.#appendRecord(oldest, this.#retentionRecord(removed));
	}
}

/** Write every byte of `buf` to `fd`, which a single `writeSync` does not promise. */
function writeAll(fd: number, buf: Buffer): void {
	let off = 0;
	while (off < buf.length) {
		const written = fs.writeSync(fd, buf, off);
		if (written <= 0) break;
		off += written;
	}
}

/**
 * Append one record to a log file nothing holds open — a part a sink finished
 * with, or one a retention sweep kept. The ONE path for both, so neither can
 * lose what the other learned:
 *
 * - the file is never created (no `O_CREAT`), because a part a reader, an
 *   operator or a peer sweep removed must stay removed;
 * - the whole record is written, which one `writeSync` does not promise, since
 *   half a record is a line no reader can parse;
 * - the times are read and restored THROUGH THE SAME DESCRIPTOR, so a note
 *   about rotation or retention never reads as activity of the run that wrote
 *   the file. A debug bundle orders a day's parts by modification time, and
 *   that order decides which records its per-file limit keeps.
 */
export function appendLogRecord(filePath: string, line: string): void {
	let fd: number | undefined;
	try {
		fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_APPEND);
		const before = fs.fstatSync(fd);
		writeAll(fd, Buffer.from(`${line}${os.EOL}`, "utf8"));
		fs.futimesSync(fd, before.atime, before.mtime);
	} catch {
		// Best-effort: a part that cannot be reopened keeps its last records.
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// Nothing left to do with a descriptor that will not close.
			}
		}
	}
}
