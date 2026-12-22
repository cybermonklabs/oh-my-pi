import * as fs from "node:fs";
import type { Writable } from "node:stream";
import { logger, TempDir, toError } from "@oh-my-pi/pi-utils";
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
 * may hold about N x 9 MiB before spilling.
 */
const RPC_OUTPUT_MEMORY_BACKLOG_BYTES = 8 * 1024 * 1024;

interface Spool {
	dir: TempDir;
	file: BunFile;
	fd: number;
	read: number;
	written: number;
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
	/** Bytes taken by {@link write}, in the order they reach the sink. */
	#taken = 0;
	/** Bytes whose sink write callback succeeded; the sink calls back in order. */
	#written = 0;
	/** Each {@link writeDelivered} still waiting: the byte its frames end at, and how to answer it. */
	readonly #deliveries: Array<{ end: number; settle: (delivered: boolean) => void }> = [];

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

	/** Writes or spools `frames`; does nothing once the writer failed or began closing. A write that throws fails the writer. */
	write(frames: Iterable<string>): void {
		this.#take(frames);
	}

	/**
	 * {@link write}, answering whether the sink wrote `frames`: true once its write callback for their last byte
	 * succeeded (spooled frames included, once the spool reached the sink), false when the writer had failed or begun
	 * closing, or fails before then.
	 */
	writeDelivered(frames: Iterable<string>): Promise<boolean> {
		if (!this.#take(frames)) return Promise.resolve(false);
		const end = this.#taken;
		if (this.#written >= end) return Promise.resolve(true);
		const { promise, resolve } = Promise.withResolvers<boolean>();
		this.#deliveries.push({ end, settle: resolve });
		return promise;
	}

	/** Writes or spools `frames`; answers whether the writer took them. */
	#take(frames: Iterable<string>): boolean {
		if (this.#failure || this.#closing) return false;
		try {
			for (const line of frames) {
				this.#taken += Buffer.byteLength(line);
				if (this.#pumping || this.#spool || this.#queuedBytes >= this.memoryBacklogBytes) this.#append(line);
				else this.#write(line);
			}
		} catch (error) {
			this.#fail(error);
			return false;
		}
		return this.#failure === undefined;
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
			this.#written += size;
			while (this.#deliveries.length > 0 && this.#deliveries[0]!.end <= this.#written) {
				this.#deliveries.shift()!.settle(true);
			}
			this.#settle();
		});
	}

	#append(line: string): void {
		const created = !this.#spool;
		if (!this.#spool) {
			const dir = TempDir.createSync("@omp-rpc-output-");
			try {
				const file = dir.join("output");
				const handle = Bun.file(file);
				const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
				this.#spool = { dir, file: handle, fd, read: 0, written: 0 };
			} catch (error) {
				dir.removeSync();
				throw error;
			}
		}
		const spool = this.#spool;
		const bytes = Buffer.from(line);
		let offset = 0;
		// Event callbacks cannot await a disk write without retaining an unbounded queue.
		while (offset < bytes.length) {
			const written = fs.writeSync(spool.fd, bytes, offset, bytes.length - offset, spool.written);
			if (written === 0) throw new Error("RPC output spool write made no progress");
			offset += written;
			spool.written += written;
		}
		// A spool opened while the last write() succeeded gets no `drain`; deliver it now.
		if (created && !this.#blocked) void this.#pump();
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
				const end = Math.min(spool.written, spool.read + READ_BYTES);
				const bytes = await spool.file.slice(spool.read, end).bytes();
				if (this.#failure) break;
				if (bytes.length !== end - spool.read) throw new Error("RPC output spool ended before delivery completed");
				spool.read = end;
				this.#write(bytes);
				if (spool.read === spool.written) this.#removeSpool();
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
		for (const delivery of this.#deliveries.splice(0)) delivery.settle(false);
		process.off("exit", this.#onExit);
		this.onFailure(this.#failure);
	}
}
