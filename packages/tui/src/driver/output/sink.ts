import * as fs from "node:fs";
import * as tty from "node:tty";
import { STREAM_RESET } from "./ansi";
import type { OutputSink } from "./writer";

/** The stream surface a sink writes to (process.stdout satisfies it). */
export interface TtyStream {
	write(data: string): boolean;
	readonly isTTY?: boolean;
	readonly fd?: number;
	readonly writableNeedDrain?: boolean;
	/** Bytes queued and not yet handed to the terminal. */
	readonly writableLength?: number;
	once(event: "drain", listener: () => void): unknown;
}

/** Configuration of {@link streamSink}. */
export interface StreamSinkOptions {
	/**
	 * A Windows pseudoconsole reads the stream: writes larger than
	 * {@link CONPTY_CHUNK_BYTES} go out in line-bounded pieces (one oversized
	 * write makes conhost misplace its viewport).
	 */
	readonly conpty?: () => boolean;
	/** Append every write to this file (debugging; `PI_TUI_WRITE_LOG`). OSC 52 clipboard payloads are logged by length only. */
	readonly logPath?: string;
	/** Called when an fd write fails fatally (e.g. `EPIPE`/`EIO`/`EBADF`). */
	readonly onError?: (error: unknown) => void;
}

/** An {@link OutputSink} that also reports its backlog. */
export interface StreamSink extends OutputSink {
	/** Bytes written but not yet consumed by the terminal. */
	pending(): number;
	/** Run `callback` once the backlog drained (at once when there is none). */
	onDrain(callback: () => void): void;
	/**
	 * Write synchronously from now on, for teardown that cannot await (a crash, a hard exit).
	 * `"flush"` delivers every queued byte; `"drop"` discards a stale frame backlog
	 * (an idle tail of at most 8 KiB still goes out) and closes what it cut off
	 * ({@link STREAM_RESET}) before the next write. Neither leaves callback-owned writes behind.
	 */
	syncWrites?(queued: QueuedBytes): SyncWritesResult | void;
	/** Queue writes asynchronously again: the session restarted after {@link StreamSink.syncWrites}. */
	asyncWrites?(): void;
	/**
	 * Drop queued bytes without entering synchronous write mode or calling `fs.writeSync`.
	 * Returns `"flushed"` when the unsent tail is idle and small enough to keep.
	 */
	dropQueued?(): SyncWritesResult;
	/** Drain all queued output synchronously, without a deadline; a dead descriptor ends the wait. */
	flushSync?(): void;
	/** Permanently discard the backlog, without writing a reset or waiting. Later writes are no-ops. */
	discard?(): void;
	/** Release the sink's private nonblocking descriptor after its output drained. */
	close?(): void;
}

/** What {@link StreamSink.syncWrites} does with bytes queued but not yet handed to the OS. */
export type QueuedBytes = "flush" | "drop";

/** Outcome of {@link StreamSink.syncWrites}. */
export type SyncWritesResult = "flushed" | "dropped" | "in-flight";

/** Largest single write a ConPTY host gets. */
export const CONPTY_CHUNK_BYTES = 16 * 1024;

const OSC52 = /\x1b\]52;([^;\x07\x1b]*);([^\x07\x1b]*)(\x07|\x1b\\)/g;

/** Whether the ESC at `at` is a real one, not the second of a pair a tmux passthrough doubles. */
function realEsc(code: (i: number) => number, at: number): boolean {
	let run = 0;
	for (let i = at - 1; i >= 0 && code(i) === 0x1b; i--) run++;
	return run % 2 === 0;
}

/**
 * Whether a write may end right before `at` of the output `code` reads: past a line terminator
 * (`\n`, or a `\r` not opening `\r\n`), past a string terminator (`ESC \`), or before a CSI. The
 * terminal reads a write's end as nothing special, but another process writing to the same
 * terminal lands its bytes there: inside a row they garble it, inside an escape sequence they
 * corrupt it, and inside a TSP message the terminal rejects the whole message.
 */
function mayEndBefore(code: (i: number) => number, at: number): boolean {
	const prev = code(at - 1);
	if (prev === 0x0a) return true;
	if (prev === 0x0d) return code(at) !== 0x0a;
	if (prev === 0x5c) return code(at - 2) === 0x1b && realEsc(code, at - 2);
	return code(at) === 0x1b && code(at + 1) === 0x5b && realEsc(code, at);
}

/**
 * Split `data` into pieces of at most `max` UTF-8 bytes, each ending where a write may end
 * ({@link mayEndBefore}) so escape sequences and rows stay whole; a window without such a point is
 * cut at a code point boundary.
 */
export function chunkForConPTY(data: string, max: number = CONPTY_CHUNK_BYTES): string[] {
	if (Buffer.byteLength(data, "utf8") <= max) return [data];
	const code = (i: number): number => data.charCodeAt(i);
	const chunks: string[] = [];
	let pos = 0;
	while (pos < data.length) {
		// Furthest code point boundary `i` whose UTF-8 prefix from `pos` fits `max` (at least one code point).
		let bytes = 0;
		let i = pos;
		while (i < data.length) {
			const cu = data.charCodeAt(i);
			let unitBytes = 3;
			let units = 1;
			if (cu < 0x80) unitBytes = 1;
			else if (cu < 0x800) unitBytes = 2;
			else if (cu >= 0xd800 && cu < 0xdc00) {
				const next = data.charCodeAt(i + 1);
				if (next >= 0xdc00 && next < 0xe000) {
					unitBytes = 4;
					units = 2;
				}
			}
			if (bytes + unitBytes > max && i > pos) break;
			bytes += unitBytes;
			i += units;
		}
		if (i >= data.length) {
			chunks.push(data.slice(pos));
			break;
		}
		// Latest point a write may end at, searched back from the window's end: it sits near the end
		// for row-structured output. A split surrogate pair never qualifies, so every index is safe to probe.
		let cut = i;
		while (cut > pos && !mayEndBefore(code, cut)) cut--;
		let end = cut > pos ? cut : i;
		// A hard cut between `\r` and `\n` moves before the `\r`.
		if (end === i && data.charCodeAt(i) === 0x0a && data.charCodeAt(i - 1) === 0x0d && i - 1 > pos) end = i - 1;
		chunks.push(data.slice(pos, end));
		pos = end;
	}
	return chunks;
}

const ASYNC_WRITE_CHUNK_BYTES = 64 * 1024;

/**
 * Where an asynchronous write of `buf` from `from` ends when it cannot reach past `end`, short of
 * the buffer's end: at the last point a write may end ({@link mayEndBefore}), else at `end`.
 */
function asyncWriteEnd(buf: Uint8Array, from: number, end: number): number {
	const code = (i: number): number => buf[i] ?? -1;
	for (let at = end; at > from; at--) if (mayEndBefore(code, at)) return at;
	return end;
}

const EAGAIN_RETRY_MS = 4;
const SYNC_EAGAIN_SLEEP_MS = 2;
const SMALL_SYNC_TAIL_BYTES = 8 * 1024;
const SYNC_SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

function resolveWaiters(waiters: (() => void)[]): void {
	if (waiters.length === 0) return;
	const pending = waiters.splice(0, waiters.length);
	for (const cb of pending) cb();
}

function writeSyncAll(fd: number, buf: Buffer): void {
	let offset = 0;
	while (offset < buf.byteLength) {
		try {
			const written = fs.writeSync(fd, buf, offset, buf.byteLength - offset, null);
			if (written <= 0) throw new Error("fs.writeSync wrote 0 bytes");
			offset += written;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "EINTR") continue;
			if (code === "EAGAIN" || code === "EWOULDBLOCK") {
				Atomics.wait(SYNC_SLEEP_CELL, 0, 0, SYNC_EAGAIN_SLEEP_MS);
				continue;
			}
			throw err;
		}
	}
}

function appendWriteLog(logPath: string, data: string): void {
	try {
		fs.appendFileSync(
			logPath,
			data.replace(OSC52, (_seq, selection: string, payload: string, end: string) => {
				return `\x1b]52;${selection};<${payload.length} bytes>${end}`;
			}),
		);
	} catch {
		// Logging is best-effort.
	}
}

/**
<<<<<<< HEAD
 * An {@link OutputSink} over a tty stream; `flush` waits for a pending drain. On a TTY (a Windows
 * console included) writes queue and go out as asynchronous fd writes of up to 64 KiB, so a slow or
 * stalled terminal never blocks the event loop; elsewhere they go straight to the stream.
||||||| 571236a1085b
 * An {@link OutputSink} over a tty stream; `flush` waits for a pending drain. On a POSIX TTY writes
 * queue and go out as asynchronous fd writes of up to 64 KiB, so a slow terminal never blocks the
 * event loop; elsewhere they go straight to the stream.
=======
 * An {@link OutputSink} over a tty stream; `flush` waits for a pending drain. POSIX terminals
 * use a private nonblocking descriptor and timer-driven writes of up to 64 KiB. No write is
 * owned by an async callback, so exit can synchronously drain without needing the event loop.
>>>>>>> 899836acd5f0
 */
export function streamSink(stream: TtyStream = process.stdout, options: StreamSinkOptions = {}): StreamSink {
	const { conpty, logPath, onError } = options;
<<<<<<< HEAD
	let useAsyncFd = stream.isTTY === true && typeof stream.fd === "number";
	const fd = stream.fd ?? -1;
||||||| 571236a1085b
	let useAsyncFd = process.platform !== "win32" && stream.isTTY === true && typeof stream.fd === "number";
	const fd = stream.fd ?? -1;
=======
	const useFd = process.platform !== "win32" && stream.isTTY === true && typeof stream.fd === "number";
	const sourceFd = stream.fd ?? -1;
	const reopenFd = useFd && tty.isatty(sourceFd);
	let privateFd: number | undefined;
	let dead = false;
>>>>>>> 899836acd5f0

	const close = (): void => {
		if (privateFd === undefined) return;
		fs.closeSync(privateFd);
		privateFd = undefined;
	};
	const fd = (): number => {
		// Reopening a tty does not alter the shell's descriptor flags. Synthetic file sinks already
		// complete writes synchronously and keep their caller-owned descriptor and file position.
		if (!reopenFd) return sourceFd;
		privateFd ??= fs.openSync(`/dev/fd/${sourceFd}`, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
		return privateFd;
	};
	const drained = (callback: () => void): void => {
		if (dead || !stream.writableNeedDrain) callback();
		else stream.once("drain", callback);
	};

	if (!useFd) {
		const waiters: (() => void)[] = [];
		return {
			write(data) {
				if (dead) return;
				if (data.length > CONPTY_CHUNK_BYTES / 4 && conpty?.()) {
					for (const chunk of chunkForConPTY(data)) stream.write(chunk);
				} else {
					stream.write(data);
				}
				if (logPath) appendWriteLog(logPath, data);
			},
			flush() {
				if (dead || !stream.writableNeedDrain) return Promise.resolve();
				const { promise, resolve } = Promise.withResolvers<void>();
				waiters.push(resolve);
				stream.once("drain", () => resolveWaiters(waiters));
				return promise;
			},
			pending: () => (dead ? 0 : (stream.writableLength ?? 0)),
			onDrain: drained,
			discard() {
				dead = true;
				resolveWaiters(waiters);
			},
		};
	}

	const queue: Buffer[] = [];
	let headOffset = 0;
	let queuedBytes = 0;
	let syncMode = false;
	let needsSyncReset = false;
	let writeError: unknown;
	let retryTimer: Timer | undefined;
	const drainWaiters: (() => void)[] = [];
	const flushWaiters: (() => void)[] = [];

	const cancelRetry = (): void => {
		if (retryTimer === undefined) return;
		clearTimeout(retryTimer);
		retryTimer = undefined;
	};
	const notifyDrained = (): void => {
		const flushes = flushWaiters.splice(0);
		resolveWaiters(drainWaiters);
		for (const callback of flushes) callback();
	};
	const clearQueue = (): void => {
		queue.length = 0;
		headOffset = 0;
		queuedBytes = 0;
	};
	const fail = (error: unknown): void => {
		cancelRetry();
		writeError = error;
		// Report before clearing: the owner samples the undelivered byte count on disconnect.
		try {
			onError?.(error);
		} finally {
			clearQueue();
			notifyDrained();
			close();
		}
	};
	const schedule = (ms: number): void => {
		retryTimer ??= setTimeout(() => {
			retryTimer = undefined;
			pump();
		}, ms);
	};
	const advance = (written: number): void => {
		queuedBytes -= written;
		headOffset += written;
		if (headOffset === queue[0]!.byteLength) {
			queue.shift();
			headOffset = 0;
		}
	};
	const pump = (): void => {
		if (dead || syncMode || writeError !== undefined || queue.length === 0) return;
		const firstRemaining = queue[0]!.byteLength - headOffset;
		if (!conpty?.() && queue.length > 1 && firstRemaining + queue[1]!.byteLength <= ASYNC_WRITE_CHUNK_BYTES) {
			const parts: Buffer[] = [headOffset === 0 ? queue[0]! : queue[0]!.subarray(headOffset)];
			let total = firstRemaining;
			let removeCount = 1;
			for (let i = 1; i < queue.length && total + queue[i]!.byteLength <= ASYNC_WRITE_CHUNK_BYTES; i++) {
				parts.push(queue[i]!);
				total += queue[i]!.byteLength;
				removeCount++;
			}
			queue.splice(0, removeCount, Buffer.concat(parts, total));
			headOffset = 0;
		}
		const first = queue[0]!;
		const end = headOffset + ASYNC_WRITE_CHUNK_BYTES;
		const len = (end < first.byteLength ? asyncWriteEnd(first, headOffset, end) : first.byteLength) - headOffset;
		try {
			const written = fs.writeSync(fd(), first, headOffset, len, null);
			if (written <= 0) throw new Error("fs.writeSync wrote 0 bytes");
			advance(written);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EAGAIN" || code === "EWOULDBLOCK" || code === "EINTR") {
				schedule(EAGAIN_RETRY_MS);
				return;
			}
			fail(error);
			return;
		}
		if (queuedBytes === 0) notifyDrained();
		else schedule(0);
	};
	const flushSync = (): void => {
		cancelRetry();
		if (dead || writeError !== undefined) return;
		try {
			while (queue.length > 0) {
				const first = queue[0]!;
				const remaining = headOffset === 0 ? first : first.subarray(headOffset);
				writeSyncAll(fd(), remaining);
				advance(remaining.byteLength);
			}
		} catch (error) {
			fail(error);
			return;
		}
		notifyDrained();
	};
	const drop = (): SyncWritesResult => {
		if (queuedBytes === 0) return "flushed";
		cancelRetry();
		needsSyncReset = true;
		clearQueue();
		notifyDrained();
		return "dropped";
	};
	return {
		write(data) {
			if (dead) return;
			if (writeError !== undefined) throw writeError;
			if (logPath) appendWriteLog(logPath, data);
			if (data.length === 0) return;
			const prefix = needsSyncReset ? STREAM_RESET : "";
			needsSyncReset = false;
			const payload = prefix ? `${prefix}${data}` : data;
			const chunks = payload.length > CONPTY_CHUNK_BYTES / 4 && conpty?.() ? chunkForConPTY(payload) : [payload];
			if (syncMode) {
				try {
					for (const chunk of chunks) writeSyncAll(fd(), Buffer.from(chunk, "utf8"));
				} catch (error) {
					fail(error);
					throw error;
				}
				return;
			}
			for (const chunk of chunks) {
				const buf = Buffer.from(chunk, "utf8");
				queue.push(buf);
				queuedBytes += buf.byteLength;
			}
			if (retryTimer === undefined) pump();
		},
		flush() {
			if (dead || queuedBytes === 0) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			flushWaiters.push(resolve);
			return promise;
		},
		pending: () => queuedBytes,
		onDrain(callback) {
			if (queuedBytes === 0 || writeError !== undefined) callback();
			else drainWaiters.push(callback);
		},
		syncWrites(queued) {
			syncMode = true;
			if (dead) return "flushed";
			if (queued === "drop" && (headOffset > 0 || queuedBytes > SMALL_SYNC_TAIL_BYTES)) return drop();
			const reset = queuedBytes > 0 && headOffset > 0;
			if (reset) {
				try {
					writeSyncAll(fd(), Buffer.from(STREAM_RESET, "utf8"));
				} catch (error) {
					fail(error);
					return "flushed";
				}
			}
			flushSync();
			if (reset && !dead && writeError === undefined) {
				try {
					writeSyncAll(fd(), Buffer.from(STREAM_RESET, "utf8"));
				} catch (error) {
					fail(error);
				}
			}
			return "flushed";
		},
		dropQueued() {
			if (headOffset === 0 && queuedBytes <= SMALL_SYNC_TAIL_BYTES) return "flushed";
			return drop();
		},
		flushSync,
		discard() {
			if (dead) return;
			dead = true;
			cancelRetry();
			needsSyncReset = false;
			clearQueue();
			notifyDrained();
			close();
		},
		close,
		asyncWrites() {
			syncMode = false;
			needsSyncReset = false;
		},
	};
}

/**
 * Tells a stalled terminal (a reader that stopped consuming for good) from a
 * slow one draining a huge write. An episode starts once the backlog exceeds
 * `armBytes` and ends when it drains to `clearBytes`; during it, the terminal
 * counts as gone only after `stallMs` without a new low-water mark.
 */
export class StallWatchdog {
	#armed = false;
	#lowWater = Number.POSITIVE_INFINITY;
	#since = 0;

	constructor(
		readonly armBytes = 64 * 1024 * 1024,
		readonly clearBytes = 256 * 1024,
		readonly stallMs = 60_000,
	) {}

	/** An episode is running: keep sampling until it ends. */
	get armed(): boolean {
		return this.#armed;
	}

	/** Feed the backlog at `now`; true once the terminal stalled. */
	sample(pending: number, now: number): boolean {
		if (!this.#armed) {
			if (pending <= this.armBytes) return false;
			this.#armed = true;
			this.#lowWater = pending;
			this.#since = now;
			return false;
		}
		if (pending <= this.clearBytes) {
			this.reset();
			return false;
		}
		if (pending < this.#lowWater) {
			this.#lowWater = pending;
			this.#since = now;
			return false;
		}
		return now - this.#since >= this.stallMs;
	}

	reset(): void {
		this.#armed = false;
		this.#lowWater = Number.POSITIVE_INFINITY;
		this.#since = 0;
	}
}
