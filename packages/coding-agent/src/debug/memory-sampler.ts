/**
 * One structured memory line a minute from every omp process, so a pod's memory can be read from its log after
 * the fact: process counters only, never a heap walk or a heap snapshot (both stop the process, and a snapshot
 * can hold secrets).
 */
import * as fs from "node:fs";
import { heapSize } from "bun:jsc";
import { logger } from "@oh-my-pi/pi-utils";
import { estimateEditStoreBytes } from "../edit/store";
import { AgentRegistry, type AgentRegistryApi } from "../registry/agent-registry";

/** Time between two samples. */
export const MEMORY_SAMPLE_INTERVAL_MS = 60_000;
/** Names the file each sample is appended to as one JSON line; in a pod, `/proc/1/fd/1` (the container log). */
export const MEMORY_SAMPLE_FILE_ENV = "OMP_MEMORY_SAMPLE_FILE";
const SAMPLE_MESSAGE = "omp memory sample";

/**
 * One sample; every value is a count at the moment it was taken. `rssBytes` and the store bytes cover the whole
 * process. The `mainThread*` counters come from the JS engine of the thread that takes the sample, which is the main
 * thread (`main.ts` starts the sampler there): a worker thread's heap, a worker-thread subagent's included, is in
 * `rssBytes` and in none of them.
 */
export interface MemorySample {
	rssBytes: number;
	mainThreadHeapUsedBytes: number;
	mainThreadHeapTotalBytes: number;
	/**
	 * JSC's extra memory size: Bun reports `heapStats().extraMemorySize` as `process.memoryUsage().external`, so
	 * `heapStats()`, which walks every object, is not called.
	 */
	mainThreadExternalBytes: number;
	mainThreadArrayBuffersBytes: number;
	mainThreadJscHeapSizeBytes: number;
	/** Agents in the registry that hold a live session: the main session, live subagents and advisors. */
	liveContexts: number;
	/**
	 * Bytes every live read-snapshot store of the process retains, on every thread ({@link estimateEditStoreBytes});
	 * `null` when the loaded native addon cannot count them.
	 */
	editSnapshotBytesEstimate: number | null;
}

/** Take one sample. */
export function takeMemorySample(registry: AgentRegistryApi = AgentRegistry.global()): MemorySample {
	const usage = process.memoryUsage();
	return {
		rssBytes: usage.rss,
		mainThreadHeapUsedBytes: usage.heapUsed,
		mainThreadHeapTotalBytes: usage.heapTotal,
		mainThreadExternalBytes: usage.external,
		mainThreadArrayBuffersBytes: usage.arrayBuffers,
		mainThreadJscHeapSizeBytes: heapSize(),
		liveContexts: registry.list().filter(ref => ref.session).length,
		editSnapshotBytesEstimate: estimateEditStoreBytes(),
	};
}

export interface MemorySamplerOptions {
	/** File each sample is appended to as one JSON line; the logger gets every sample either way. */
	file?: string;
	registry?: AgentRegistryApi;
}

/**
 * Sample every {@link MEMORY_SAMPLE_INTERVAL_MS} until the returned function is called. The timer never keeps the
 * process alive. A sample that cannot be taken, or a file that cannot be written, is reported once; sampling goes on.
 */
export function startMemorySampler(options: MemorySamplerOptions = {}): () => void {
	const { file, registry } = options;
	let sampleFailed = false;
	let fileFailed = false;
	// A short write leaves a line without its end: the next sample starts on a new line, or it would join that line.
	let lineOpen = false;
	const timer = setInterval(() => {
		let sample: MemorySample;
		try {
			sample = takeMemorySample(registry);
			sampleFailed = false;
		} catch (error) {
			// The timer runs outside every handler: a throw here would end the process.
			if (sampleFailed) return;
			sampleFailed = true;
			logger.warn("Memory sample cannot be taken", {
				error: error instanceof Error ? error.message : String(error),
			});
			return;
		}
		logger.info(SAMPLE_MESSAGE, { ...sample });
		if (!file) return;
		// Cloud Logging reads `severity` and `message` from a JSON line on a container's stdout.
		const line = `${lineOpen ? "\n" : ""}${JSON.stringify({ severity: "INFO", message: SAMPLE_MESSAGE, time: new Date().toISOString(), pid: process.pid, ...sample })}\n`;
		try {
			writeWithoutBlocking(file, line);
			fileFailed = false;
			lineOpen = false;
		} catch (error) {
			if (error instanceof ShortWriteError && error.written > 0) lineOpen = true;
			if (fileFailed) return;
			fileFailed = true;
			logger.warn("Memory sample file cannot be written", {
				file,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}, MEMORY_SAMPLE_INTERVAL_MS);
	timer.unref?.();
	return () => clearInterval(timer);
}

const APPEND_WITHOUT_BLOCKING =
	fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NONBLOCK;

/** A write that put only part of a line in the file; with `written` above 0, the line has no end. */
class ShortWriteError extends Error {
	constructor(
		readonly written: number,
		bytes: number,
	) {
		super(`Short write: ${written} of ${bytes} bytes`);
	}
}

/**
 * Append one line without ever waiting: a pipe nobody drains (a container log whose reader stalled) refuses the
 * write with EAGAIN, and the sample is dropped. A line shorter than PIPE_BUF goes into a pipe whole or not at all;
 * a regular file at a size limit or on a full device can take part of it ({@link ShortWriteError}).
 */
function writeWithoutBlocking(file: string, line: string): void {
	const fd = fs.openSync(file, APPEND_WITHOUT_BLOCKING, 0o644);
	try {
		const written = fs.writeSync(fd, line);
		const bytes = Buffer.byteLength(line);
		if (written !== bytes) throw new ShortWriteError(written, bytes);
	} finally {
		fs.closeSync(fd);
	}
}
