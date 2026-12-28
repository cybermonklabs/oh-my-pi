/**
 * Preload (`bun --preload`) for the omp CLI process of test/task/running-subagent-heap.test.ts. It changes nothing
 * the CLI does: it serves, on 127.0.0.1 and on a port it writes to `$OMP_TEST_HEAP_HOOK_DIR/port`, readings of the
 * CLI process's own heap, so the test reads the process it measures and never its own.
 *
 * - `GET /heap`: forced collections from fresh event-loop turns for {@link SETTLE_MS}, keeping the smallest
 *   `heapStats().heapSize`; with that, the object counts by type, `RssAnon` and the subagents by registry status.
 * - `GET /snapshot?file=<path>`: writes `Bun.generateHeapSnapshot()` (JSC format) to `file` after the same
 *   collections.
 */
import { type HeapStats, heapStats } from "bun:jsc";
import { readFileSync } from "node:fs";
import * as path from "node:path";

const dir = process.env.OMP_TEST_HEAP_HOOK_DIR;
if (!dir) throw new Error("running-subagent-heap-hook: OMP_TEST_HEAP_HOOK_DIR is not set");

/** Shortest time a reading collects and polls for the heap to stop falling. */
const SETTLE_MS = 1_500;

/** This process's anonymous resident memory (`RssAnon`), in bytes; null when /proc/self/status has none. */
function rssAnon(): number | null {
	const match = /^RssAnon:\s+(\d+) kB$/m.exec(readFileSync("/proc/self/status", "utf8"));
	return match ? Number(match[1]) * 1024 : null;
}

async function collect(): Promise<void> {
	for (let round = 0; round < 4; round++) {
		await Bun.sleep(0);
		Bun.gc(true);
	}
}

/**
 * The CLI's own registry module: the same file main.ts imports, so the same instance. Imported at the first reading,
 * not statically: a preload's static import would load it, and everything it imports, before the CLI's entry.
 */
async function subagentStatuses(): Promise<Record<string, number>> {
	const { AgentRegistry } = await import(path.join(import.meta.dir, "../../src/registry/agent-registry.ts"));
	const statuses: Record<string, number> = {};
	for (const ref of AgentRegistry.global().list()) {
		if (ref.kind !== "sub") continue;
		statuses[ref.status] = (statuses[ref.status] ?? 0) + 1;
	}
	return statuses;
}

async function reading(): Promise<Record<string, unknown>> {
	const statuses = await subagentStatuses();
	let best: HeapStats | undefined;
	const deadline = Date.now() + SETTLE_MS;
	for (;;) {
		await collect();
		const stats = heapStats();
		if (!best || stats.heapSize < best.heapSize) best = stats;
		if (Date.now() >= deadline) break;
		await Bun.sleep(100);
	}
	if (!best) throw new Error("no heap reading");
	return {
		heapSize: best.heapSize,
		heapCapacity: best.heapCapacity,
		extraMemorySize: best.extraMemorySize,
		objectCount: best.objectCount,
		objectTypeCounts: best.objectTypeCounts,
		protectedObjectTypeCounts: best.protectedObjectTypeCounts,
		rss: process.memoryUsage().rss,
		rssAnon: rssAnon(),
		statuses,
	};
}

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	idleTimeout: 0,
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === "/heap") return Response.json(await reading());
		if (url.pathname === "/snapshot") {
			const file = url.searchParams.get("file");
			if (!file) return new Response("no file", { status: 400 });
			await collect();
			await Bun.write(file, JSON.stringify(Bun.generateHeapSnapshot()));
			return Response.json({ file });
		}
		return new Response("not found", { status: 404 });
	},
});
await Bun.write(path.join(dir, "port"), String(server.port));
