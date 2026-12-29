/**
 * Every omp process writes one structured memory line a minute: to the file `OMP_MEMORY_SAMPLE_FILE` names (in a
 * pod, PID 1's stdout, which is the container log) and to the logger. Counters only: no heap walk, no snapshot.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { heapStats } from "bun:jsc";
import {
	MEMORY_SAMPLE_INTERVAL_MS,
	startMemorySampler,
	takeMemorySample,
} from "@oh-my-pi/pi-coding-agent/debug/memory-sampler";
import { estimateEditStoreBytes, getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EditStore } from "@oh-my-pi/pi-natives";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

/** FIFOs: Windows has none. */
const itWithFifo = it.skipIf(process.platform === "win32");

const FIELDS = [
	"rssBytes",
	"mainThreadHeapUsedBytes",
	"mainThreadHeapTotalBytes",
	"mainThreadExternalBytes",
	"mainThreadArrayBuffersBytes",
	"mainThreadJscHeapSizeBytes",
	"liveContexts",
	"editSnapshotBytesEstimate",
] as const;

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("memory sampler", () => {
	it("writes one JSON line a minute to the named file and the same sample to the logger", () => {
		using tempDir = TempDir.createSync("@pi-memory-sampler-");
		const file = path.join(tempDir.path(), "container.log");
		const logged: Record<string, unknown>[] = [];
		vi.spyOn(logger, "info").mockImplementation((message, context) => {
			if (message === "omp memory sample") logged.push(context ?? {});
		});
		vi.useFakeTimers();
		const stop = startMemorySampler({ file });
		const readLines = () =>
			fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : ([] as string[]);
		try {
			expect(MEMORY_SAMPLE_INTERVAL_MS).toBe(60_000);
			vi.advanceTimersByTime(MEMORY_SAMPLE_INTERVAL_MS - 1);
			expect(readLines().length).toBe(0);
			vi.advanceTimersByTime(MEMORY_SAMPLE_INTERVAL_MS + 1);
		} finally {
			stop();
		}
		const lines = readLines();
		expect(lines.length).toBe(2);
		for (const line of lines) {
			const sample = JSON.parse(line) as Record<string, unknown>;
			expect(sample.message).toBe("omp memory sample");
			expect(sample.severity).toBe("INFO");
			expect(sample.pid).toBe(process.pid);
			for (const field of FIELDS) expect(typeof sample[field]).toBe("number");
			expect(sample.rssBytes as number).toBeGreaterThan(0);
			expect(sample.mainThreadJscHeapSizeBytes as number).toBeGreaterThan(0);
		}
		expect(logged.length).toBe(2);
		for (const field of FIELDS) expect(typeof logged[0]?.[field]).toBe("number");
		// Stopped: no line after stop.
		vi.advanceTimersByTime(3 * MEMORY_SAMPLE_INTERVAL_MS);
		expect(readLines().length).toBe(2);
	});

	it("keeps sampling to the logger when the file cannot be written, and warns once", () => {
		using tempDir = TempDir.createSync("@pi-memory-sampler-");
		const file = path.join(tempDir.path(), "missing-dir", "container.log");
		let samples = 0;
		vi.spyOn(logger, "info").mockImplementation(message => {
			if (message === "omp memory sample") samples++;
		});
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.useFakeTimers();
		const stop = startMemorySampler({ file });
		try {
			vi.advanceTimersByTime(3 * MEMORY_SAMPLE_INTERVAL_MS);
		} finally {
			stop();
		}
		expect(samples).toBe(3);
		expect(warn.mock.calls.filter(([message]) => message === "Memory sample file cannot be written").length).toBe(1);
	});

	itWithFifo("drops a sample rather than wait on a pipe nobody drains, and writes again once it drains", () => {
		using tempDir = TempDir.createSync("@pi-memory-sampler-");
		const fifo = path.join(tempDir.path(), "container.log");
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
		const writer = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
		const drain = () => {
			const buffer = Buffer.alloc(65_536);
			let text = "";
			for (;;) {
				try {
					const read = fs.readSync(reader, buffer);
					if (read === 0) return text;
					text += buffer.toString("utf8", 0, read);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EAGAIN") return text;
					throw error;
				}
			}
		};
		let samples = 0;
		vi.spyOn(logger, "info").mockImplementation(message => {
			if (message === "omp memory sample") samples++;
		});
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.useFakeTimers();
		const stop = startMemorySampler({ file: fifo });
		try {
			// Fill the pipe the way a stalled log reader leaves it.
			const chunk = Buffer.alloc(4096, 120);
			for (;;) {
				try {
					fs.writeSync(writer, chunk);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EAGAIN") break;
					throw error;
				}
			}
			vi.advanceTimersByTime(2 * MEMORY_SAMPLE_INTERVAL_MS);
			expect(samples).toBe(2);
			expect(warn.mock.calls.filter(([message]) => message === "Memory sample file cannot be written").length).toBe(
				1,
			);
			expect(drain().includes("omp memory sample")).toBe(false);
			vi.advanceTimersByTime(MEMORY_SAMPLE_INTERVAL_MS);
			const lines = drain().split("\n").filter(Boolean);
			expect(lines.length).toBe(1);
			expect((JSON.parse(lines[0] ?? "{}") as Record<string, unknown>).message).toBe("omp memory sample");
		} finally {
			stop();
			fs.closeSync(writer);
			fs.closeSync(reader);
		}
	});

	it("reports a short write as a failed write", () => {
		using tempDir = TempDir.createSync("@pi-memory-sampler-");
		const file = path.join(tempDir.path(), "container.log");
		vi.spyOn(logger, "info").mockImplementation(() => {});
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		// A file size limit or a full device can take part of the line.
		vi.spyOn(fs, "writeSync").mockImplementation(() => 64);
		vi.useFakeTimers();
		const stop = startMemorySampler({ file });
		try {
			vi.advanceTimersByTime(2 * MEMORY_SAMPLE_INTERVAL_MS);
		} finally {
			stop();
		}
		const failures = warn.mock.calls.filter(([message]) => message === "Memory sample file cannot be written");
		expect(failures.length).toBe(1);
		expect(String((failures[0]?.[1] as { error?: string } | undefined)?.error)).toContain("Short write: 64 of");
	});

	it("starts the next sample on a new line after a short write left a line without its end", () => {
		using tempDir = TempDir.createSync("@pi-memory-sampler-");
		const file = path.join(tempDir.path(), "container.log");
		vi.spyOn(logger, "info").mockImplementation(() => {});
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const writeSync = fs.writeSync;
		let writes = 0;
		// The first write puts only 64 bytes of its line in the file, as a file size limit can.
		vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, data: string) =>
			writeSync(fd, ++writes === 1 ? data.slice(0, 64) : data)) as typeof fs.writeSync);
		vi.useFakeTimers();
		const stop = startMemorySampler({ file });
		try {
			vi.advanceTimersByTime(3 * MEMORY_SAMPLE_INTERVAL_MS);
		} finally {
			stop();
		}
		const [fragment, ...samples] = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
		expect(fragment?.length).toBe(64);
		expect(samples.length).toBe(2);
		for (const line of samples) {
			expect((JSON.parse(line) as Record<string, unknown>).message).toBe("omp memory sample");
		}
	});

	it("reports JSC's extra memory as `external`: Bun's memoryUsage().external is heapStats().extraMemorySize", () => {
		const keep = Buffer.alloc(8 * 1024 * 1024, 1);
		// A collection between the two reads changes the number: one that the allocation, or a test file before this
		// one in the process, made due runs now.
		Bun.gc(true);
		const usage = process.memoryUsage();
		const stats = heapStats();
		expect(usage.external).toBe(stats.extraMemorySize);
		expect(keep.length).toBe(8 * 1024 * 1024);
	});

	it("counts the registry's agents that hold a live session", () => {
		const registry = new AgentRegistry();
		const handle = {} as AgentSessionHandle;
		registry.register({ id: "Main", displayName: "Main", kind: "main", session: handle });
		registry.register({ id: "Child", displayName: "Child", kind: "sub", parentId: "Main", session: handle });
		registry.register({ id: "Parked", displayName: "Parked", kind: "sub", parentId: "Main", session: null });
		expect(takeMemorySample(registry).liveContexts).toBe(2);
	});

	it("reports a sample it cannot take once, and goes on sampling", () => {
		let failing = true;
		const registry = {
			list: () => {
				if (failing) throw new Error("registry unavailable");
				return [];
			},
		} as unknown as AgentRegistryApi;
		let samples = 0;
		vi.spyOn(logger, "info").mockImplementation(message => {
			if (message === "omp memory sample") samples++;
		});
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.useFakeTimers();
		const stop = startMemorySampler({ registry });
		try {
			vi.advanceTimersByTime(3 * MEMORY_SAMPLE_INTERVAL_MS);
			failing = false;
			vi.advanceTimersByTime(MEMORY_SAMPLE_INTERVAL_MS);
		} finally {
			stop();
		}
		expect(warn.mock.calls.filter(([message]) => message === "Memory sample cannot be taken").length).toBe(1);
		expect(samples).toBe(1);
	});
});

describe("read-snapshot store bytes", () => {
	it("sum what every live native store retains; a lookup adds nothing and a closed store reports zero", () => {
		const stop = startMemorySampler();
		const before = estimateEditStoreBytes() ?? 0;
		const store = getEditStore(toolSession());
		try {
			const megabyte = `${"x".repeat(1024 * 1024 - 1)}\n`;
			store.recordSnapshot("/tmp/omp-estimate-0.txt", megabyte);
			store.recordSnapshot("/tmp/omp-estimate-1.txt", megabyte);
			const held = store.retainedBytes();
			expect(held).toBeGreaterThanOrEqual(2 * 1024 * 1024);
			expect(held).toBeLessThan(3 * 1024 * 1024);
			expect(estimateEditStoreBytes()).toBe(before + held);
			expect(store.headHash("/tmp/omp-estimate-0.txt")).not.toBeNull();
			expect(estimateEditStoreBytes()).toBe(before + held);
		} finally {
			store.close();
			stop();
		}
		expect(store.retainedBytes()).toBe(0);
		expect(estimateEditStoreBytes()).toBe(before);
	});

	it("counts a session's own store, and a store made before any sampler started", () => {
		const before = estimateEditStoreBytes() ?? 0;
		const own = new EditStore();
		own.recordSnapshot("/tmp/omp-mention-store.txt", "m".repeat(64 * 1024));
		const stop = startMemorySampler();
		const tools = getEditStore(toolSession());
		try {
			tools.recordSnapshot("/tmp/omp-tool-store.txt", "t".repeat(64 * 1024));
			expect(own.retainedBytes()).toBeGreaterThan(0);
			expect(estimateEditStoreBytes()).toBe(before + tools.retainedBytes() + own.retainedBytes());
		} finally {
			stop();
			tools.close();
			own.close();
		}
	});

	it("counts the stores a worker thread makes, as a worker-thread subagent's are", async () => {
		const stop = startMemorySampler();
		const before = estimateEditStoreBytes() ?? 0;
		const worker = new Worker(new URL("./fixtures/edit-store-worker.ts", import.meta.url).href);
		const reply = (): Promise<number> => {
			const { promise, resolve, reject } = Promise.withResolvers<number>();
			worker.onmessage = event => resolve(event.data as number);
			worker.onerror = event => reject(new Error(event.message));
			return promise;
		};
		try {
			const held = await reply();
			expect(held).toBeGreaterThanOrEqual(64 * 1024);
			expect(estimateEditStoreBytes()).toBe(before + held);
			const closed = reply();
			worker.postMessage("close");
			expect(await closed).toBe(0);
			expect(estimateEditStoreBytes()).toBe(before);
		} finally {
			worker.terminate();
			stop();
		}
	});

	it("reports null when the native addon cannot count its stores", () => {
		// An addon built before the count: its stores have neither the process count nor their own.
		class StaleEditStore {
			recordSnapshot(): string {
				return "0000";
			}
			close(): void {}
		}
		expect(estimateEditStoreBytes(StaleEditStore as unknown as typeof EditStore)).toBeNull();
		expect(estimateEditStoreBytes()).toEqual(expect.any(Number));
	});
});

/** A tool session that holds only its conversation state: all `getEditStore` reads. */
function toolSession(): ToolSession {
	return {} as ToolSession;
}
