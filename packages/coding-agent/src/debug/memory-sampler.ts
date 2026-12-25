/**
 * One structured memory line a minute from every omp process, so a pod's memory can be read from its log after
 * the fact: process counters only, never a heap walk or a heap snapshot (both stop the process, and a snapshot
 * can hold secrets).
 */
import * as fs from "node:fs";
import { heapSize } from "bun:jsc";
import { logger } from "@oh-my-pi/pi-utils";
import { estimateEditStoreBytes, trackEditStores } from "../edit/store";
import { AgentRegistry, type AgentRegistryApi } from "../registry/agent-registry";

/** Time between two samples. */
export const MEMORY_SAMPLE_INTERVAL_MS = 60_000;
/** Names the file each sample is appended to as one JSON line; in a pod, `/proc/1/fd/1` (the container log). */
export const MEMORY_SAMPLE_FILE_ENV = "OMP_MEMORY_SAMPLE_FILE";
const SAMPLE_MESSAGE = "omp memory sample";

/** One sample; every value is a count at the moment it was taken. */
export interface MemorySample {
	rssBytes: number;
	heapUsedBytes: number;
	heapTotalBytes: number;
	/**
	 * JSC's extra memory size: Bun reports `heapStats().extraMemorySize` as `process.memoryUsage().external`, so
	 * `heapStats()`, which walks every object, is not called.
	 */
	externalBytes: number;
	arrayBuffersBytes: number;
	jscHeapSizeBytes: number;
	/** Agents in the registry that hold a live session: the main session, live subagents and advisors. */
	liveContexts: number;
	/** Bytes the read-snapshot stores created since the sampler started retain ({@link estimateEditStoreBytes}). */
	editSnapshotBytesEstimate: number;
}

/** Take one sample. */
export function takeMemorySample(registry: AgentRegistryApi = AgentRegistry.global()): MemorySample {
	const usage = process.memoryUsage();
	return {
		rssBytes: usage.rss,
		heapUsedBytes: usage.heapUsed,
		heapTotalBytes: usage.heapTotal,
		externalBytes: usage.external,
		arrayBuffersBytes: usage.arrayBuffers,
		jscHeapSizeBytes: heapSize(),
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
 * process alive. A file that cannot be written is reported once; sampling to the logger goes on.
 */
export function startMemorySampler(options: MemorySamplerOptions = {}): () => void {
	const { file, registry } = options;
	let fileFailed = false;
	const releaseTracking = trackEditStores();
	const timer = setInterval(() => {
		const sample = takeMemorySample(registry);
		logger.info(SAMPLE_MESSAGE, { ...sample });
		if (!file) return;
		// Cloud Logging reads `severity` and `message` from a JSON line on a container's stdout.
		const line = `${JSON.stringify({ severity: "INFO", message: SAMPLE_MESSAGE, time: new Date().toISOString(), pid: process.pid, ...sample })}\n`;
		try {
			writeWithoutBlocking(file, line);
			fileFailed = false;
		} catch (error) {
			if (fileFailed) return;
			fileFailed = true;
			logger.warn("Memory sample file cannot be written", {
				file,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}, MEMORY_SAMPLE_INTERVAL_MS);
	timer.unref?.();
	return () => {
		clearInterval(timer);
		releaseTracking();
	};
}

const APPEND_WITHOUT_BLOCKING =
	fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NONBLOCK;

/**
 * Append one line without ever waiting: a pipe nobody drains (a container log whose reader stalled) refuses the
 * write with EAGAIN, and the sample is dropped. A line shorter than PIPE_BUF goes into a pipe whole or not at all.
 */
function writeWithoutBlocking(file: string, line: string): void {
	const fd = fs.openSync(file, APPEND_WITHOUT_BLOCKING, 0o644);
	try {
		const written = fs.writeSync(fd, line);
		const bytes = Buffer.byteLength(line);
		if (written !== bytes) throw new Error(`Short write: ${written} of ${bytes} bytes`);
	} finally {
		fs.closeSync(fd);
	}
}
