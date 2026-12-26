/** Process-local rotating file sink: local-day and size rotation with bounded retention. */
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { localDay } from "../dirs";
import { isEnoent } from "../fs-error";

/**
 * Runs a function in the async context this module was loaded in, before any caller's store was set. A timer keeps
 * the async context it is set in (the value of every `AsyncLocalStorage` store then) until it runs, and the batch flush
 * timer is set by whichever write starts a batch: set there, it would keep that writer's stores, and all they reach,
 * for up to a flush interval.
 */
const inLoadContext = AsyncLocalStorage.snapshot();

/** The last byte of a record's terminator (`\n`, on Windows the `\n` of `\r\n`). */
const EOL_LAST_BYTE = os.EOL.charCodeAt(os.EOL.length - 1);

/**
 * `O_NONBLOCK` where the platform has it, and nothing where it does not (Windows defines no such
 * flag). Every open below carries it, because an open of a FIFO blocks until the other end is
 * there — the write open until a reader arrives, the read open until a writer does — and this
 * sink's whole subject is a pathname another process can re-point at one.
 *
 * It costs nothing where it is not needed: on a regular file the flag has no effect on Linux, so
 * the descriptor that the type check below accepts is the very descriptor this sink then uses.
 * That matters more than the flag does: a check that opened a second time to get a blocking
 * descriptor would put the name's window back where this file spends its whole length closing it.
 */
// `@types/node` declares every POSIX flag unconditionally; Windows's `fs.constants` has no
// `O_NONBLOCK` at runtime, so it is read through a type that lets it be absent.
const platformFlags: { O_NONBLOCK?: number } = fs.constants;
const O_NONBLOCK: number = platformFlags.O_NONBLOCK ?? 0;

/** Drop a descriptor this module opened and nothing else holds; a failed close decides nothing. */
function closeBestEffort(fd: number): void {
	try {
		fs.closeSync(fd);
	} catch {
		// The descriptor is this module's own, and it is being given up either way.
	}
}

/**
 * Where a record got on its way into the log file:
 *
 * - `"written"`: the whole record was appended to the descriptor this sink holds, and the active
 *   log pathname still named that descriptor's file when the append ended (nothing is checked
 *   before it; see {@link RotatingFileSink.flush}). IT IS NOT A GUARANTEE ABOUT THE
 *   NAME NOW, and no check inside this sink can make it one: another process can re-point the
 *   name after any check, before one, or between the two readings that compare them, and the
 *   record is then whole in a file nothing will open again. A caller that needs the guarantee
 *   must READ THE RECORD BACK from {@link RotatingFileSink.activePath}; nothing else establishes
 *   it.
 * - `"failed"`: the record is not in that file, or not whole. The write threw, took less than
 *   the whole record, or the sink is closed.
 * - `"unknown"`: nothing here can say at all — the record is buffered for a later batch, there
 *   is no file transport to ask, or a replacement was seen twice over and the sink gave up.
 *
 * So `"written"` is the best this sink can offer and still not proof. A caller that must not
 * stay silent about something treats `"failed"` and `"unknown"` as "not on disk", and treats
 * `"written"` as "worth reading back" — never as the reading itself.
 */
export type LogFileWrite = "written" | "failed" | "unknown";

/** Write batching for {@link RotatingFileSink}. */
export interface RotatingFileBatchOptions {
	/** Longest a buffered record waits before an unref'd timer writes it. */
	readonly intervalMs: number;
	/** Buffered UTF-8 bytes at which the batch is written immediately. */
	readonly maxBytes: number;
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
	/**
	 * The active file ends mid-record: a write took part of a record and stopped (a full disk).
	 * The next write starts a line of its own, so the record it carries is a line a reader can
	 * parse instead of a tail glued to the broken one.
	 */
	#endsMidRecord = false;

	constructor(options: RotatingFileOptions) {
		this.#directory = options.directory;
		this.#filenamePrefix = options.filenamePrefix;
		this.#filenameSuffix = options.filenameSuffix;
		this.#maxBytes = options.maxBytes;
		this.#maxFiles = options.maxFiles;
		this.#batch = options.batch;
		this.#onRotate = options.onRotate;
	}

	/**
	 * Open the append descriptor on `filePath`, and REFUSE A DESCRIPTOR THAT IS NOT A REGULAR
	 * FILE. A sibling can put a FIFO under the active name, and both of its readings are losses
	 * this sink cannot otherwise see. With nothing reading the FIFO, the blocking open never
	 * returns and the process stops inside a log call. With something reading it, the open
	 * SUCCEEDS: every record then goes into that pipe, no file holds any of them, and
	 * {@link flush} answers `"written"` — the name and the descriptor are the same FIFO inode,
	 * which is all {@link #holdsPath} can compare. So `O_NONBLOCK` is not the guard; it only
	 * keeps the open from blocking. The guard is the `fstat` of the descriptor just opened, and
	 * it must be of the descriptor: a `stat` of the name before the open answers about whatever
	 * the name held then.
	 *
	 * A refused open throws, which is what an active pathname that cannot be opened has always
	 * done here (a directory that cannot be written, a name with no permission), and the caller
	 * reports the record as `"failed"` rather than as written somewhere. AN `fstat` THAT COULD
	 * NOT BE TAKEN REFUSES TOO: "I could not read what this is" is not "it is a file", and a
	 * descriptor kept on that reading is the unverified descriptor this check exists to refuse.
	 * It is the discipline {@link #markFromFileEnd} keeps one method down — every uncertainty is
	 * the mark — asked of this method's own question. No retry: a failed `fstat` of a descriptor
	 * just opened IS the uncertainty, and reopening to ask again would put back the window that
	 * one open closes.
	 */
	#openFd(filePath: string): void {
		this.#closeFd();
		const fd = fs.openSync(
			filePath,
			fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | O_NONBLOCK,
		);
		let opened: fs.Stats;
		try {
			opened = fs.fstatSync(fd);
		} catch (err) {
			closeBestEffort(fd);
			throw err;
		}
		if (!opened.isFile()) {
			closeBestEffort(fd);
			throw new Error(`log file ${filePath} is not a regular file`);
		}
		this.#fd = fd;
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

	/** The pathname this sink is writing, or `undefined` before it has chosen one. */
	get activePath(): string | undefined {
		return this.#activePath;
	}

	/**
	 * Append one already-formatted log record. A batching sink buffers it unless
	 * `flushNow` is set or the buffer reached its size threshold; either way the
	 * whole buffer, this record included, is then written in order. `day` is the
	 * record's `localDay` key, so callers that already took the record's `Date`
	 * reuse it.
	 *
	 * Reports where the record got ({@link LogFileWrite}). A write that fails throws, as before.
	 */
	write(line: string, flushNow = false, day = localDay(new Date())): LogFileWrite {
		if (this.#closed) return "failed";
		this.#selectFile(day);
		const record = `${line}${os.EOL}`;
		const bytes = Buffer.byteLength(record, "utf8");
		this.#pending += record;
		this.#pendingBytes += bytes;
		this.#activeBytes += bytes;
		const batch = this.#batch;
		if (flushNow || !batch || this.#pendingBytes >= batch.maxBytes) {
			return this.flush();
		}
		if (this.#flushTimer === undefined) {
			this.#flushTimer = inLoadContext(() => setTimeout(this.#flushFromTimer, batch.intervalMs));
			this.#flushTimer.unref();
		}
		return "unknown";
	}

	/**
	 * Whether the held descriptor writes the file `filePath` names right now: `true` it does,
	 * `false` it does not, `undefined` the question could not be answered. An append descriptor
	 * outlives the name: another process that renames or removes the file leaves this one writing
	 * an inode nothing will open again, and every record it takes is lost while the write returns
	 * as it always did.
	 *
	 * The third answer matters as much as the other two. A `stat` can fail for reasons that say
	 * nothing about which file the name holds — no descriptors left (EMFILE), an I/O fault, a
	 * directory whose permissions changed — and reading those as "a different file" makes this
	 * sink write a record it has already written again, into the very file a reader opens. Only
	 * `ENOENT`, the name holding no file at all, is a definite "not this descriptor's".
	 *
	 * This is a reading of one moment and nothing more: the name can be re-pointed after it, so
	 * `true` is no promise about any later moment either (see {@link LogFileWrite}).
	 */
	#holdsPath(filePath: string): boolean | undefined {
		if (this.#fd === undefined) return false;
		let named: fs.Stats;
		try {
			named = fs.statSync(filePath);
		} catch (err) {
			// The name holds no file, so it does not hold this descriptor's; anything else is a
			// question this call could not ask.
			return isEnoent(err) ? false : undefined;
		}
		try {
			const held = fs.fstatSync(this.#fd);
			return named.dev === held.dev && named.ino === held.ino;
		} catch {
			return undefined;
		}
	}

	/**
	 * Reopen on `filePath`, for a descriptor that is not the file that name holds. The file behind
	 * the name is another one, so this sink's count of the active file's size is another file's:
	 * it is taken from the replacement, and `pendingBytes`, which {@link write} already counted
	 * into that total and which this flush is about to write, is counted into it again. Without
	 * that the bytes this flush writes drop out of the total, and the file grows past its limit
	 * before rotation fires.
	 *
	 * Whoever put that file there decided how it ends, and a file whose last byte is not a line
	 * terminator would take this sink's next record into its last line. So the mark is set from
	 * what the file holds, not cleared because this sink has not written to it.
	 */
	#reopenOnPath(filePath: string, pendingBytes: number): void {
		this.#openFd(filePath);
		let size = 0;
		try {
			size = this.#fd === undefined ? 0 : fs.fstatSync(this.#fd).size;
			this.#activeBytes = size + pendingBytes;
		} catch {
			// The size could not be read, so how the file ends is unknown, which is the mark.
			this.#activeBytes = pendingBytes;
			this.#endsMidRecord = true;
			return;
		}
		this.#markFromFileEnd(filePath, this.#fd);
	}

	/**
	 * Set the mid-record mark from how the file at `filePath` ends, so this sink does not write
	 * its next record into a line another writer left unfinished.
	 *
	 * ONE OPEN. The size and the last byte are both taken from the descriptor opened here, so
	 * there is no window between them for the name to be re-pointed: a size by name and a byte
	 * by name can describe two different files. `boundTo` is the descriptor this sink will write
	 * with, and the file read here is compared with it, because the name can also be re-pointed
	 * between that open and this one.
	 *
	 * EVERY UNCERTAINTY IS THE MARK. A file that cannot be opened or measured, a last byte that
	 * cannot be read, a read that returns nothing, a reader the write descriptor does not match,
	 * a name that is not a regular file at all: none says the file ends whole, and taking them
	 * as that glues this sink's record onto a line a reader then parses as neither. A name that
	 * holds no file is the one reading that is not the mark — it ends nowhere, and this sink
	 * starts it — and only with nothing bound to that name. Both call sites pass the append
	 * descriptor, so for them an `ENOENT` here means the name was taken away between the two
	 * opens, and is the mark like the rest. The mark costs one blank line when it was not owed.
	 */
	#markFromFileEnd(filePath: string, boundTo?: number): void {
		let reader: number | undefined;
		try {
			reader = fs.openSync(filePath, fs.constants.O_RDONLY | O_NONBLOCK);
			const seen = fs.fstatSync(reader);
			if (!seen.isFile()) {
				// A FIFO a sibling put under the name in the window this doc names above. It ends
				// nowhere a record can be appended to, and the blocking open this once used never
				// came back from one that nothing writes.
				this.#endsMidRecord = true;
				return;
			}
			if (boundTo !== undefined) {
				const held = fs.fstatSync(boundTo);
				if (seen.dev !== held.dev || seen.ino !== held.ino) {
					this.#endsMidRecord = true;
					return;
				}
			}
			if (seen.size === 0) {
				this.#endsMidRecord = false;
				return;
			}
			const last = Buffer.allocUnsafe(1);
			const read = fs.readSync(reader, last, 0, 1, seen.size - 1);
			this.#endsMidRecord = read !== 1 || last[0] !== EOL_LAST_BYTE;
		} catch (err) {
			// A name holding no file ends nowhere — but only when nothing is bound to it. With a
			// descriptor already open on that name, an `ENOENT` here means the name was taken
			// away between the two opens, and says nothing about the file the descriptor writes.
			this.#endsMidRecord = boundTo !== undefined || !isEnoent(err);
		} finally {
			if (reader !== undefined) {
				try {
					fs.closeSync(reader);
				} catch {
					// This function's own descriptor; a failed close changes nothing it decided.
				}
			}
		}
	}

	/**
	 * Take how the file this sink just opened ends, once that descriptor exists. The append
	 * descriptor is `O_WRONLY`, so the end is read through a reader of its own and that reader is
	 * checked against it ({@link #markFromFileEnd}): what makes the reading trustworthy is that it
	 * is taken AFTER the open, not that it uses the same descriptor. The first append is where a
	 * file another writer left unfinished is inherited, and a `stat` from before the open
	 * describes whatever the name held then, while a `stat` that failed describes nothing.
	 */
	#adoptFileEnd(filePath: string): void {
		this.#markFromFileEnd(filePath, this.#fd);
	}

	/**
	 * Append `buf` from `off` while the descriptor keeps taking bytes; returns how far it got.
	 *
	 * A write can block on a descriptor that is not a regular file — a pipe whose buffer is full
	 * waits for a reader — and nothing here guards against it, because {@link #openFd} has
	 * already refused every such descriptor: `#fd` is assigned in one place, and a descriptor is
	 * bound to the inode it was opened on, so re-pointing the name afterwards cannot change what
	 * this writes to. That forecloses THE FIFO AND DEVICE CLASS a sibling can put under the log
	 * name, and nothing wider: a `writeSync` to a regular file can still block on a hung network
	 * mount, which is another class, is not settable from the log directory, and is addressed
	 * nowhere in this file.
	 */
	#appendAll(buf: Buffer): number {
		let off = 0;
		while (off < buf.length) {
			const written = fs.writeSync(this.#fd!, buf, off);
			if (written <= 0) break;
			off += written;
		}
		return off;
	}

	/**
	 * Write every buffered record to the active file now, and report where they got
	 * ({@link LogFileWrite}). A write that fails throws; `"failed"` is the quiet failure — no file
	 * is selected yet, or the descriptor took less than the whole buffer and stopped taking more,
	 * which leaves a record half in the file and no reader able to parse it.
	 *
	 * `"written"` is decided AFTER the append, by asking whether the descriptor written to is the
	 * file the active pathname names. There is no check before the append, and adding one would
	 * not help: it would say only that the two matched a moment earlier, and a rename landing in
	 * that window sends the bytes to a file nothing will open again while every call returns
	 * success — the shape this whole answer exists to refuse. It also keeps the cost at two
	 * `stat` calls a flush rather than four. On a definite mismatch the records are written once
	 * more, on the name itself: they are then in the file a reader opens, and the renamed file
	 * keeps the copy its orphaned descriptor took, which costs a duplicate line there and no
	 * silence. A reading that could not be taken at all, and a second mismatch in the same
	 * breath, both answer `"unknown"` and write nothing again — a record already in the active
	 * log must not be written into it twice because a `stat` failed — and the caller treats
	 * `"unknown"` as a record still owed to disk.
	 */
	flush(): LogFileWrite {
		if (this.#flushTimer !== undefined) {
			clearTimeout(this.#flushTimer);
			this.#flushTimer = undefined;
		}
		const activePath = this.#activePath;
		if (this.#pendingBytes === 0) return "written";
		if (!activePath) return "failed";
		// Drop the batch even if the write below fails, so a broken file cannot
		// make the buffer grow without bound.
		const pending = this.#pending;
		const pendingBytes = this.#pendingBytes;
		this.#pending = "";
		this.#pendingBytes = 0;
		for (let attempt = 0; attempt < 2; attempt++) {
			if (this.#fd === undefined) {
				this.#registerFile(activePath);
				this.#openFd(activePath);
				this.#adoptFileEnd(activePath);
			} else if (attempt > 0) {
				// The append below went to a file the active name no longer holds: open the name.
				this.#reopenOnPath(activePath, pendingBytes);
			}
			// A record left half in the file ends it mid-line: start a new line, so this write's
			// records are lines of their own rather than a tail glued to the broken one. The mark
			// stays set until a write has carried that separator out: a recovery write that takes
			// nothing has not repaired anything, and clearing the mark for entering the write path
			// would leave the record after it glued to the broken line all the same.
			const separated = this.#endsMidRecord;
			const buf = Buffer.from(separated ? `${os.EOL}${pending}` : pending, "utf8");
			let off = 0;
			try {
				off = this.#appendAll(buf);
			} catch (err) {
				// A call that throws does not say how much of the record it took first, and a full
				// disk can take some: assume the file now ends mid-record. The cost of being wrong
				// is one blank line before the next record; the cost of the other reading is that
				// record written into a broken line, where no reader will parse it.
				this.#endsMidRecord = true;
				throw err;
			}
			if (off < buf.length) {
				// Nothing taken leaves the file exactly as it was, mark and all.
				this.#endsMidRecord = off === 0 ? separated : endsMidRecord(buf, off);
				return "failed";
			}
			this.#endsMidRecord = false;
			// The bytes are whole, but in which file? Only now can that be answered, and only
			// `false`, a reading that says this is another file, is worth writing again for.
			const held = this.#holdsPath(activePath);
			if (held === true) return "written";
			if (held === undefined) return "unknown";
		}
		return "unknown";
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
		// The buffered records belong to the current file: write them there, then
		// close its descriptor BEFORE the next file is registered, because
		// registration prunes beyond maxFiles — on Windows the pruned
		// predecessor cannot be deleted while still open, which would leak it.
		this.flush();
		this.#closeFd();
		if (dayChanged) {
			this.#activeDay = day;
			this.#activeIndex = 0;
			this.#setActivePath(day, 0);
		}
		while (this.#activeBytes > this.#maxBytes) {
			this.#activeIndex++;
			this.#setActivePath(day, this.#activeIndex);
		}
	}

	#setActivePath(day: string, index: number): void {
		const suffix = index === 0 ? "" : `.${index}`;
		this.#activePath = path.join(
			this.#directory,
			`${this.#filenamePrefix}.${day}.${this.#filenameSuffix}.log${suffix}`,
		);
		// A record this sink left half-written belongs to the file it was written to, not to this
		// one. How THIS one ends is not decided here: the file may not be open yet, it may not
		// exist yet, and the one that does may be replaced before the append descriptor opens on
		// the name. It is read once that descriptor exists, in {@link #adoptFileEnd}, through a
		// reader of its own that is checked against it.
		this.#endsMidRecord = false;
		try {
			this.#activeBytes = fs.statSync(this.#activePath).size;
		} catch {
			// Nothing to measure: the size is for rotation only, and a stat that failed does not
			// say the file is empty — which is why it no longer says how the file ends either.
			this.#activeBytes = 0;
		}
	}

	#registerFile(filePath: string): void {
		if (this.#files.includes(filePath)) return;
		this.#files.push(filePath);
		while (this.#files.length > this.#maxFiles) {
			const removed = this.#files.shift();
			if (!removed) break;
			try {
				fs.rmSync(removed, { force: true });
			} catch {
				// Retention is best-effort; the current record must still be written.
			}
		}
	}
}

/**
 * Whether `off` bytes of `buf`, the part a write took, leave the file ending inside a record.
 * Every record ends in `os.EOL`, so a prefix that ends on its last byte left whole records
 * behind and anything else ended mid-record. Nothing written at all leaves the file as it was.
 */
function endsMidRecord(buf: Buffer, off: number): boolean {
	return off > 0 && buf[off - 1] !== EOL_LAST_BYTE;
}
