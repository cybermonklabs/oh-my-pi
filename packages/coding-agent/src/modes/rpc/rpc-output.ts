import * as fs from "node:fs";
import type { Writable } from "node:stream";
import { isRecord, logger, TempDir, toError } from "@oh-my-pi/pi-utils";
import type { BunFile } from "bun";
import { isRpcFrameErrorLine } from "./rpc-frame";

const READ_BYTES = 64 * 1024;
/**
 * Bytes handed to the sink and not yet flushed before frames spill to disk.
 * The writer counts these itself: Bun's `process.stdout` on a pipe or socket
 * never charges `writableLength`, and `write()` returns false whenever a native
 * write is pending, so neither signal measures how far the reader is behind.
 *
 * 8 MiB keeps ordinary streamed replies off the disk while a client reads.
 * Queued output memory is bounded by the budget plus the frame that crosses it
 * (at most MAX_RPC_FRAME_BYTES, 1 MiB) plus one 64 KiB pump block: about 9 MiB
 * per RPC process, ~128x the old ~64 KiB high-water bound, so N RPC children
 * may hold about N x 9 MiB before spilling.
 */
const RPC_OUTPUT_MEMORY_BACKLOG_BYTES = 8 * 1024 * 1024;

// Undelivered bytes on disk; fits a maximum (64 MiB) v2 logical frame, about 87 MiB of chunk lines.
const DEFAULT_MAX_SPOOL_BYTES = 128 * 1024 * 1024;
// Appends move to a fresh spool file at this size, so delivered bytes are freed while a reader lags.
const DEFAULT_SEGMENT_BYTES = 16 * 1024 * 1024;
const DEFAULT_CLOSE_STALL_MS = 30_000;

export interface RpcOutputWriterOptions {
	/** Bytes awaiting sink write callbacks before later frames spill to disk. */
	memoryBacklogBytes?: number;
	/** Maximum undelivered bytes held on disk. */
	maxSpoolBytes?: number;
	/** Spool file size at which appends move to a new file. */
	segmentBytes?: number;
	/** Once closing, how long delivery may make no progress before it fails. */
	closeStallMs?: number;
}

/**
 * One streamed increment of a content block. Increments of the same block concatenate, so while the reader lags
 * consecutive ones collapse into a single frame instead of queueing a full message snapshot per token.
 */
export interface RpcStreamDelta {
	/** The message stream the increment belongs to; increments of different streams never merge. */
	key: string;
	type: string;
	contentIndex: number;
	delta: string;
	/** Encodes this increment's frame carrying `delta` in place of its own. */
	encode(delta: string): Iterable<string>;
}

interface HeldDelta {
	type: string;
	contentIndex: number;
	delta: string;
	lines: Iterable<string>;
}

function deltaEventOf(value: unknown): { type: string; contentIndex: number; delta: string } | undefined {
	if (!isRecord(value)) return undefined;
	const { type, contentIndex, delta } = value;
	if (type !== "text_delta" && type !== "thinking_delta" && type !== "toolcall_delta") return undefined;
	if (typeof contentIndex !== "number" || typeof delta !== "string") return undefined;
	return { type, contentIndex, delta };
}

/**
 * The streamed increment a session `message_update` or forwarded subagent `message_update` carries, or `undefined`
 * for any other frame. The returned `encode` rebuilds the same frame with a merged `delta`; every other field,
 * snapshots included, is this frame's.
 */
export function streamDeltaOf(frame: object, encode: (frame: object) => Iterable<string>): RpcStreamDelta | undefined {
	if (!isRecord(frame)) return undefined;
	if (frame.type === "message_update" && typeof frame.messageId === "string") {
		const event = frame.assistantMessageEvent;
		const increment = deltaEventOf(event);
		if (!increment || !isRecord(event)) return undefined;
		return {
			key: `message:${frame.messageId}`,
			...increment,
			encode: delta =>
				encode(delta === increment.delta ? frame : { ...frame, assistantMessageEvent: { ...event, delta } }),
		};
	}
	if (frame.type === "subagent_event" && isRecord(frame.payload) && typeof frame.payload.id === "string") {
		const payload = frame.payload;
		const update = payload.event;
		if (!isRecord(update) || update.type !== "message_update") return undefined;
		const event = update.assistantMessageEvent;
		const increment = deltaEventOf(event);
		if (!increment || !isRecord(event)) return undefined;
		return {
			key: `subagent:${payload.id}`,
			...increment,
			encode: delta =>
				encode(
					delta === increment.delta
						? frame
						: {
								...frame,
								payload: { ...payload, event: { ...update, assistantMessageEvent: { ...event, delta } } },
							},
				),
		};
	}
	return undefined;
}

/**
 * A `tool_execution_update` the reader has not begun, in a spool of its own. It carries its call's whole result so
 * far, so the call's next update replaces it: a long call would otherwise spool the square of its output and fail at
 * the spool limit.
 */
interface HeldUpdate {
	/**
	 * Unset once the call starts or ends. Neither carries what the update does: a job can settle before its call
	 * returns with `running`, and an id can start another call. So the update stays, as any other frame does, and a
	 * later one takes a place of its own.
	 */
	toolCallId: string | undefined;
	/** The offset in the spool that lists the update where it is delivered: its place among the other frames. */
	at: number;
	spool: Spool;
}

interface Spool {
	dir: TempDir;
	file: BunFile;
	/** Open while the spool takes appends. Held updates can wait in any number, so theirs is open only for a write. */
	fd: number | undefined;
	read: number;
	written: number;
	/** Whether the bytes count towards the spool limit; those of an update that can still be replaced do not. */
	limited: boolean;
	/** In delivery order. */
	updates: HeldUpdate[];
}

/** Synchronous event producers spill to disk once the RPC reader falls a full memory backlog behind. */
export class RpcOutputWriter {
	/** Oldest first: the pump reads the head, appends go to the tail. */
	readonly #spools: Spool[] = [];
	#unread = 0;
	#blocked = false;
	#pumping = false;
	#pendingWrites = 0;
	#queuedBytes = 0;
	#failure: Error | undefined;
	#closing = false;
	/** Latest merged increment per stream, encoded, held back while output is backlogged. */
	readonly #held = new Map<string, HeldDelta>();
	readonly #maxSpoolBytes: number;
	readonly #segmentBytes: number;
	readonly #closeStallMs: number;
	readonly #memoryBacklogBytes: number;
	#closeTimer: NodeJS.Timeout | undefined;
	#completion: { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } | undefined;

	constructor(
		private readonly sink: Writable,
		private readonly onFailure: (error: Error) => void,
		options: RpcOutputWriterOptions = {},
	) {
		this.#maxSpoolBytes = options.maxSpoolBytes ?? DEFAULT_MAX_SPOOL_BYTES;
		this.#segmentBytes = options.segmentBytes ?? DEFAULT_SEGMENT_BYTES;
		this.#closeStallMs = options.closeStallMs ?? DEFAULT_CLOSE_STALL_MS;
		this.#memoryBacklogBytes = options.memoryBacklogBytes ?? RPC_OUTPUT_MEMORY_BACKLOG_BYTES;
		sink.on("drain", this.#onDrain);
		sink.on("error", this.#onError);
		sink.on("close", this.#onClose);
		process.once("exit", this.#onExit);
	}

	/**
	 * Writes the physical `lines` that encode `frame`. While output spills, a `tool_execution_update` is not delivered
	 * once another update of its call follows with no start or end of the call between them; without `frame`, `lines`
	 * always are. Delivered frames keep their order.
	 */
	write(lines: Iterable<string>, frame?: object): void {
		if (this.#failure || this.#closing) return;
		try {
			this.#releaseHeld();
			if (isRecord(frame) && frame.type === "tool_execution_update" && typeof frame.toolCallId === "string") {
				if (this.#spilling) {
					this.#holdUpdate(frame.toolCallId, lines);
					return;
				}
			} else if (frame) this.closeUpdate(frame);
			this.#emit(lines);
		} catch (error) {
			this.#fail(error);
		}
	}

	/**
	 * Closes the held update of the call that `frame` starts or ends, if it does either: later updates no longer
	 * replace it, and it counts towards the spool limit. `write` does this for its frames; a frame that the client's
	 * event filter excludes needs it too.
	 */
	closeUpdate(frame: object): void {
		if (!isRecord(frame) || typeof frame.toolCallId !== "string") return;
		if (frame.type !== "tool_execution_start" && frame.type !== "tool_execution_end") return;
		for (const { updates } of this.#spools) {
			const update = updates.find(update => update.toolCallId === frame.toolCallId);
			if (!update) continue;
			update.toolCallId = undefined;
			update.spool.limited = true;
			try {
				this.#reserve(update.spool.written);
			} catch (error) {
				this.#fail(error);
			}
			return;
		}
	}

	/**
	 * Writes a streamed increment. While output is backlogged, consecutive increments of the same block merge into
	 * one held frame (concatenated `delta`, latest snapshots) that is written before any other frame or once the
	 * backlog drains, so the spool never stores a full snapshot per token. Increments of different streams may be
	 * reordered relative to each other; order within a stream and against every other frame is kept.
	 */
	writeDelta(update: RpcStreamDelta): void {
		if (this.#failure || this.#closing) return;
		try {
			const held = this.#held.get(update.key);
			if (held && held.type === update.type && held.contentIndex === update.contentIndex) {
				held.delta += update.delta;
				// Superseded lines are dropped unread; nothing has been emitted from them.
				held.lines = update.encode(held.delta);
				return;
			}
			if (held) {
				this.#held.delete(update.key);
				this.#emit(held.lines);
			}
			if (this.#backlogged) {
				const { type, contentIndex, delta } = update;
				this.#held.set(update.key, { type, contentIndex, delta, lines: update.encode(delta) });
			} else {
				this.#emit(update.encode(update.delta));
			}
		} catch (error) {
			this.#fail(error);
		}
	}

	async close(): Promise<void> {
		this.#closing = true;
		if (this.#failure) throw this.#failure;
		try {
			this.#releaseHeld();
		} catch (error) {
			this.#fail(error);
		}
		if (this.#failure) throw this.#failure;
		if (this.#pendingWrites || this.#spools.length || this.#pumping) {
			if (!this.#completion) {
				this.#completion = Promise.withResolvers<void>();
				// Each completed write re-arms it: a slow reader finishes, one that stopped fails.
				this.#closeTimer = setTimeout(() => {
					this.#fail(new Error(`RPC output delivery made no progress for ${this.#closeStallMs}ms`));
				}, this.#closeStallMs);
			}
			await this.#completion.promise;
		}
		this.sink.off("drain", this.#onDrain);
		this.sink.off("error", this.#onError);
		this.sink.off("close", this.#onClose);
		process.off("exit", this.#onExit);
	}

	get #backlogged(): boolean {
		return this.#blocked || this.#pumping || this.#spools.length > 0;
	}

	/** Whether the next line goes to disk, behind the lines already there. */
	get #spilling(): boolean {
		return this.#pumping || this.#spools.length > 0 || this.#queuedBytes >= this.#memoryBacklogBytes;
	}

	#emit(frames: Iterable<string>): void {
		for (const line of frames) {
			// A write callback can fail the output mid-batch; nothing after that may be spooled.
			if (this.#failure) return;
			if (this.#spilling) this.#append(line);
			else this.#write(line);
		}
	}

	#holdUpdate(toolCallId: string, lines: Iterable<string>): void {
		let spool: Spool | undefined;
		try {
			for (const line of lines) {
				// Releasing held increments can fail the output; nothing after that may be spooled.
				if (this.#failure) return;
				if (!spool) {
					// The encoder's one-line answer to an update over the transport limit: the client gets each one, and
					// it does not replace the last update that fit.
					if (isRpcFrameErrorLine(line)) {
						this.#append(line);
						return;
					}
					const { updates, written } = this.#tailSpool();
					spool = this.#takeUpdate(toolCallId) ?? this.#createSpool(false);
					updates.push({ toolCallId, at: written, spool });
					const { O_WRONLY, O_CREAT, O_TRUNC } = fs.constants;
					spool.fd = fs.openSync(spool.dir.join("output"), O_WRONLY | O_CREAT | O_TRUNC, 0o600);
					spool.written = 0;
				}
				this.#writeSpool(spool, line);
			}
		} finally {
			if (spool?.fd !== undefined) {
				fs.closeSync(spool.fd);
				spool.fd = undefined;
			}
		}
		this.#pumpUnlessBlocked();
	}

	/** Takes the update that a newer one of its call replaces out of the backlog. */
	#takeUpdate(toolCallId: string): Spool | undefined {
		for (const { updates } of this.#spools) {
			const index = updates.findIndex(update => update.toolCallId === toolCallId);
			if (index !== -1) return updates.splice(index, 1)[0].spool;
		}
		return undefined;
	}

	#releaseHeld(): void {
		if (this.#held.size === 0) return;
		for (const held of this.#held.values()) this.#emit(held.lines);
		this.#held.clear();
	}

	#write(bytes: string | Uint8Array): void {
		const size = typeof bytes === "string" ? Buffer.byteLength(bytes) : bytes.byteLength;
		this.#pendingWrites++;
		this.#queuedBytes += size;
		this.#blocked = !this.sink.write(bytes, error => {
			this.#pendingWrites--;
			this.#queuedBytes -= size;
			if (error) {
				this.#fail(error);
				return;
			}
			this.#closeTimer?.refresh();
			this.#settle();
		});
	}

	#append(line: string): void {
		const bytes = Buffer.from(line);
		// Reserve before allocating or writing: a frame over the limit is never partly spooled.
		this.#reserve(bytes.length);
		this.#writeSpool(this.#tailSpool(), bytes);
		this.#pumpUnlessBlocked();
	}

	/** Counts `bytes` towards the spool limit until they are read. */
	#reserve(bytes: number): void {
		if (bytes > this.#maxSpoolBytes - this.#unread)
			throw new Error(`RPC output spool limit of ${this.#maxSpoolBytes} undelivered bytes exceeded`);
<<<<<<< HEAD
		let spool = this.#spools.at(-1);
		if (!spool || spool.written >= this.#segmentBytes) {
			const dir = TempDir.createSync("omp-rpc-output-");
			try {
				const file = dir.join("output");
				const handle = Bun.file(file);
				const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
				spool = { dir, file: handle, fd, read: 0, written: 0 };
			} catch (error) {
				dir.removeSync();
				throw error;
			}
			this.#spools.push(spool);
		}
||||||| 571236a1085b
		let spool = this.#spools.at(-1);
		if (!spool || spool.written >= this.#segmentBytes) {
			const dir = TempDir.createSync("@omp-rpc-output-");
			try {
				const file = dir.join("output");
				const handle = Bun.file(file);
				const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
				spool = { dir, file: handle, fd, read: 0, written: 0 };
			} catch (error) {
				dir.removeSync();
				throw error;
			}
			this.#spools.push(spool);
		}
=======
		this.#unread += bytes;
	}

	/** Appends to a spool whose descriptor is open. */
	#writeSpool(spool: Spool, line: string | Uint8Array): void {
		const bytes = typeof line === "string" ? Buffer.from(line) : line;
>>>>>>> 899836acd5f0
		let offset = 0;
		// Event callbacks cannot await a disk write without retaining an unbounded queue.
		while (offset < bytes.length) {
			const written = fs.writeSync(spool.fd!, bytes, offset, bytes.length - offset, spool.written);
			if (written === 0) throw new Error("RPC output spool write made no progress");
			offset += written;
			spool.written += written;
		}
	}

	/** The spool that takes the next append. */
	#tailSpool(): Spool {
		const tail = this.#spools.at(-1);
		if (tail && tail.written < this.#segmentBytes) return tail;
		const spool = this.#createSpool(true);
		const path = spool.dir.join("output");
		try {
			spool.fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
		} catch (error) {
			// Without a descriptor left, the open can fail after it made the file, and a recursive removal fails too.
			fs.rmSync(path, { force: true });
			fs.rmdirSync(spool.dir.path());
			throw error;
		}
		this.#spools.push(spool);
		return spool;
	}

	#createSpool(limited: boolean): Spool {
		const dir = TempDir.createSync("@omp-rpc-output-");
		const file = Bun.file(dir.join("output"));
		return { dir, file, fd: undefined, read: 0, written: 0, limited, updates: [] };
	}

	/** A spool opened while the last write() succeeded gets no `drain`; deliver it now. */
	#pumpUnlessBlocked(): void {
		if (!this.#blocked) void this.#pump();
	}

	#onDrain = (): void => {
		this.#blocked = false;
		void this.#pump();
	};

	#onError = (error: Error): void => this.#fail(error);
	#onClose = (): void => this.#fail(new Error("RPC output closed before delivery completed"));
	#onExit = (): void => {
		try {
			this.#removeSpools();
		} catch (error) {
			logger.warn("RPC output spool cleanup failed", { error: String(error) });
		}
	};

	async #pump(): Promise<void> {
		if (this.#pumping || this.#failure) return;
		this.#pumping = true;
		try {
			while (this.#spools.length && !this.#blocked && !this.#failure) {
				const spool = this.#spools[0];
				const update = spool.updates[0];
				if (update?.at === spool.read) {
					// Out of the list, nothing replaces it: a chunk sequence must not be interrupted.
					spool.updates.shift();
					this.#spools.unshift(update.spool);
					continue;
				}
				if (spool.read < spool.written) {
					const end = Math.min(update?.at ?? spool.written, spool.read + READ_BYTES);
					const bytes = await spool.file.slice(spool.read, end).bytes();
					if (this.#failure) break;
					if (bytes.length !== end - spool.read)
						throw new Error("RPC output spool ended before delivery completed");
					if (spool.limited) this.#unread -= end - spool.read;
					spool.read = end;
					this.#write(bytes);
				}
				if (spool.read === spool.written && !spool.updates.length) this.#removeSpool(spool);
			}
		} catch (error) {
			this.#fail(error);
		} finally {
			this.#pumping = false;
			// The backlog drained: held increments must not wait for the next frame.
			if (!this.#backlogged && !this.#failure) {
				try {
					this.#releaseHeld();
				} catch (error) {
					this.#fail(error);
				}
			}
			this.#settle();
		}
	}

	#removeSpool(spool: Spool): void {
		const index = this.#spools.indexOf(spool);
		if (index < 0) return;
		this.#spools.splice(index, 1);
		this.#deleteSpool(spool);
	}

	#removeSpools(): void {
		let failure: unknown;
		this.#unread = 0;
		for (const spool of this.#spools.splice(0)) {
			// The spool itself first: closing its descriptor leaves one for removing the held files.
			for (const each of [spool, ...spool.updates.map(update => update.spool)]) {
				try {
					this.#deleteSpool(each);
				} catch (error) {
					failure ??= error;
				}
			}
		}
		if (failure !== undefined) throw failure;
	}

	#deleteSpool(spool: Spool): void {
		try {
			if (spool.fd !== undefined) fs.closeSync(spool.fd);
		} finally {
			spool.dir.removeSync();
		}
	}

	#settle(): void {
		if (!this.#pendingWrites && !this.#spools.length && !this.#pumping && !this.#failure) {
			clearTimeout(this.#closeTimer);
			this.#closeTimer = undefined;
			this.#completion?.resolve();
		}
	}

	#fail(error: unknown): void {
		if (this.#failure) return;
		clearTimeout(this.#closeTimer);
		this.#closeTimer = undefined;
		this.#failure = toError(error);
		this.#held.clear();
		try {
			this.#removeSpools();
		} catch (cleanupError) {
			this.#failure = new AggregateError(
				[this.#failure, cleanupError],
				"RPC output failed and spool cleanup failed",
			);
		}
		this.#completion?.reject(this.#failure);
		process.off("exit", this.#onExit);
		this.onFailure(this.#failure);
	}
}
