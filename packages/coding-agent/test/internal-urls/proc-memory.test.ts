import { afterEach, describe, expect, it } from "bun:test";
import { Settings } from "../../src/config/settings";
import { InternalUrlRouter } from "../../src/internal-urls/router";
import type { ToolSession } from "../../src/tools";

function toolSession(): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getAgentId: () => "Main",
		getSessionId: () => "Main",
		getSessionFile: () => null,
		settings: Settings.isolated({ "launch.enabled": false }),
	} as unknown as ToolSession;
}

const originalGc = Bun.gc;
/** The `force` argument of each `Bun.gc` call made while the counter is installed. */
let gcCalls: unknown[] = [];

function countGc(): void {
	gcCalls = [];
	Bun.gc = ((force?: boolean) => {
		gcCalls.push(force);
		return originalGc(force);
	}) as typeof Bun.gc;
}

afterEach(() => {
	Bun.gc = originalGc;
});

interface MemoryReport {
	gc: boolean;
	process: Record<string, number>;
	heap: Record<string, number>;
}

async function readMemory(url: string): Promise<MemoryReport> {
	const resource = await new InternalUrlRouter().resolve(url, { session: toolSession() });
	expect(resource.contentType).toBe("text/plain");
	return JSON.parse(resource.content) as MemoryReport;
}

function expectCounters(report: MemoryReport): void {
	for (const key of ["rss", "heapUsed", "heapTotal", "external", "arrayBuffers"]) {
		expect(typeof report.process[key]).toBe("number");
	}
	expect(report.process.rss).toBeGreaterThan(0);
	for (const key of ["heapSize", "heapCapacity", "extraMemorySize", "objectCount"]) {
		expect(typeof report.heap[key]).toBe("number");
	}
	expect(report.heap.heapSize).toBeGreaterThan(0);
	expect(report.heap.objectCount).toBeGreaterThan(0);
}

describe("proc://memory", () => {
	it("reports heap and RSS counters after one full collection", async () => {
		countGc();
		const report = await readMemory("proc://memory");
		expect(report.gc).toBe(true);
		expect(gcCalls).toEqual([true]);
		expectCounters(report);
	});

	it("reports the same counters without a collection when ?gc=0", async () => {
		countGc();
		const report = await readMemory("proc://memory?gc=0");
		expect(report.gc).toBe(false);
		expect(gcCalls).toEqual([]);
		expectCounters(report);
	});

	it("refuses any other query, path or fragment and runs no collection", async () => {
		countGc();
		const invalid = [
			"proc://memory?gc=2",
			"proc://memory?full=1",
			"proc://memory?gc=0&gc=1",
			"proc://memory/x",
			"proc://memory#a",
		];
		for (const url of invalid) {
			await expect(readMemory(url)).rejects.toThrow("Invalid proc://memory URL");
		}
		expect(gcCalls).toEqual([]);
	});
});
