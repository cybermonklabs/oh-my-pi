import * as fs from "node:fs";
import type { Writable } from "node:stream";
import { isRecord, logger, TempDir, toError } from "@oh-my-pi/pi-utils";
import type { BunFile } from "bun";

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
 * may hold about N x 9 MiB before spilling. Past it, the newest undelivered
 * update of each tool call is held in memory too ({@link HeldUpdate}).
 */
const RPC_OUTPUT_MEMORY_BACKLOG_BYTES = 8 * 1024 * 1024;

/**
 * A `tool_execution_update` the reader has not begun. It carries the call's whole result so far, so the call's next
 * update replaces it and the call's end, which carries the final result, discards it: a long call would otherwise
 * spool the square of its output.
 */
interface HeldUpdate {
	/** Unset once the id starts another call, whose updates must not replace this one. */
	toolCallId: string | undefined;
	/** The spool offset the update is delivered at, which keeps its place among the spooled frames. */
	at: number;
	lines: Iterable<string>;
}

interface Spool {
	dir: TempDir;
	file: BunFile;
	fd: number;
	read: number;
	written: number;
	/** In delivery order. */
	updates: HeldUpdate[];
	/** The rest of an update whose delivery has begun; a chunk sequence must not be interrupted. */
	delivering: Iterator<string> | undefined;
}

/** Synchronous event producers spill to disk once the RPC reader falls a full memory backlog behind. */
export class RpcOutputWriter {
	#spool: Spool | undefined;
	#blocked = false;
	#pumping = false;
	#pendingWrites = 0;
	#queuedBytes = 0;
	#failure: Error | undefined;
	#closing = false;
	#completion: { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } | undefined;

	constructor(
		private readonly sink: Writable,
		private readonly onFailure: (error: Error) => void,
		private readonly memoryBacklogBytes = RPC_OUTPUT_MEMORY_BACKLOG_BYTES,
	) {
		sink.on("drain", this.#onDrain);
		sink.on("error", this.#onError);
		sink.on("close", this.#onClose);
		process.once("exit", this.#onExit);
	}

	/**
	 * Writes the physical `lines` that encode `frame`. While output is backlogged, a `tool_execution_update` that a
	 * later update or the end of its call supersedes is not delivered; without `frame`, `lines` always are. Delivered
	 * frames keep their order.
	 */
	write(lines: Iterable<string>, frame?: object): void {
		if (this.#failure || this.#closing) return;
		try {
			if (isRecord(frame) && typeof frame.toolCallId === "string") {
				const { type, toolCallId } = frame;
				if (type === "tool_execution_update" && this.#backlogged) {
					this.#hold(toolCallId, lines);
					return;
				}
				if (type === "tool_execution_end") this.#discardUpdate(toolCallId);
				else if (type === "tool_execution_start") {
					const earlier = this.#spool?.updates.find(update => update.toolCallId === toolCallId);
					if (earlier) earlier.toolCallId = undefined;
				}
			}
			for (const line of lines) {
				if (this.#backlogged) this.#append(line);
				else this.#write(line);
			}
		} catch (error) {
			this.#fail(error);
		}
	}

	async close(): Promise<void> {
		this.#closing = true;
		if (this.#failure) throw this.#failure;
		if (this.#pendingWrites || this.#spool || this.#pumping) {
			this.#completion ??= Promise.withResolvers<void>();
			await this.#completion.promise;
		}
		this.sink.off("drain", this.#onDrain);
		this.sink.off("error", this.#onError);
		this.sink.off("close", this.#onClose);
		process.off("exit", this.#onExit);
	}

	get #backlogged(): boolean {
		return this.#pumping || this.#spool !== undefined || this.#queuedBytes >= this.memoryBacklogBytes;
	}

	#write(bytes: string | Uint8Array): void {
		const size = typeof bytes === "string" ? Buffer.byteLength(bytes) : bytes.byteLength;
		this.#pendingWrites++;
		this.#queuedBytes += size;
		this.#blocked = !this.sink.write(bytes, error => {
			this.#pendingWrites--;
			this.#queuedBytes -= size;
			if (error) this.#fail(error);
			else this.#settle();
		});
	}

	#hold(toolCallId: string, lines: Iterable<string>): void {
		this.#discardUpdate(toolCallId);
		const spool = this.#openSpool();
		spool.updates.push({ toolCallId, at: spool.written, lines });
		this.#pumpUnlessBlocked();
	}

	#discardUpdate(toolCallId: string): void {
		if (this.#spool) this.#spool.updates = this.#spool.updates.filter(update => update.toolCallId !== toolCallId);
	}

	#append(line: string): void {
		const spool = this.#openSpool();
		const bytes = Buffer.from(line);
		let offset = 0;
		// Event callbacks cannot await a disk write without retaining an unbounded queue.
		while (offset < bytes.length) {
			const written = fs.writeSync(spool.fd, bytes, offset, bytes.length - offset, spool.written);
			if (written === 0) throw new Error("RPC output spool write made no progress");
			offset += written;
			spool.written += written;
		}
		this.#pumpUnlessBlocked();
	}

	#openSpool(): Spool {
		if (this.#spool) return this.#spool;
		const dir = TempDir.createSync("@omp-rpc-output-");
		try {
			const path = dir.join("output");
			const file = Bun.file(path);
			const fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
			this.#spool = { dir, file, fd, read: 0, written: 0, updates: [], delivering: undefined };
			return this.#spool;
		} catch (error) {
			dir.removeSync();
			throw error;
		}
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
			this.#removeSpool();
		} catch (error) {
			logger.warn("RPC output spool cleanup failed", { error: String(error) });
		}
	};

	async #pump(): Promise<void> {
		if (this.#pumping || this.#failure) return;
		this.#pumping = true;
		try {
			while (this.#spool && !this.#blocked && !this.#failure) {
				const spool = this.#spool;
				if (!spool.delivering && spool.updates[0]?.at === spool.read)
					spool.delivering = spool.updates.shift()?.lines[Symbol.iterator]();
				if (spool.delivering) {
					const line = spool.delivering.next();
					if (line.done) spool.delivering = undefined;
					else this.#write(line.value);
				} else {
					const end = Math.min(spool.updates[0]?.at ?? spool.written, spool.read + READ_BYTES);
					const bytes = await spool.file.slice(spool.read, end).bytes();
					if (this.#failure) break;
					if (bytes.length !== end - spool.read)
						throw new Error("RPC output spool ended before delivery completed");
					spool.read = end;
					this.#write(bytes);
				}
				if (spool.read === spool.written && !spool.updates.length && !spool.delivering) this.#removeSpool();
			}
		} catch (error) {
			this.#fail(error);
		} finally {
			this.#pumping = false;
			this.#settle();
		}
	}

	#removeSpool(): void {
		const spool = this.#spool;
		if (!spool) return;
		this.#spool = undefined;
		try {
			fs.closeSync(spool.fd);
		} finally {
			spool.dir.removeSync();
		}
	}

	#settle(): void {
		if (!this.#pendingWrites && !this.#spool && !this.#pumping && !this.#failure) this.#completion?.resolve();
	}

	#fail(error: unknown): void {
		if (this.#failure) return;
		this.#failure = toError(error);
		try {
			this.#removeSpool();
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
