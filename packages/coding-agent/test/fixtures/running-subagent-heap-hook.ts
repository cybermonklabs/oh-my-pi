/**
 * Preload (`bun --preload`) for the omp CLI process of test/task/running-subagent-heap.test.ts. It changes nothing
 * the CLI does: it serves, on 127.0.0.1 and on a port it writes to `$OMP_TEST_HEAP_HOOK_DIR/port`, readings of the
 * CLI process's own heap, so the test reads the process it measures and never its own.
 *
 * - `GET /heap`: waits until the process is quiet ({@link settle}), then forces two collections and reads
 *   `heapStats()`; with that, the object counts by type, `RssAnon`, the subagents by registry status, and whether
 *   and after how long the process went quiet. With `OMP_TEST_HEAP_HOOK_SETTLE=0` (the control) it does not wait:
 *   it keeps the smallest `heapSize` of forced collections over {@link MIN_WINDOW_MS}, work in flight included.
 * - `GET /snapshot?file=<path>`: writes `Bun.generateHeapSnapshot()` (JSC format) to `file` after forced collections.
 */
import { type HeapStats, heapStats } from "bun:jsc";
import { readFileSync } from "node:fs";
import * as path from "node:path";

const dir = process.env.OMP_TEST_HEAP_HOOK_DIR;
if (!dir) throw new Error("running-subagent-heap-hook: OMP_TEST_HEAP_HOOK_DIR is not set");

/** Whether a reading waits for the process to go quiet first; `0` is the control that reads work in flight. */
const SETTLE = process.env.OMP_TEST_HEAP_HOOK_SETTLE !== "0";
/** The control's window of forced collections, keeping the smallest heap. */
const MIN_WINDOW_MS = 1_500;
/** Polls, {@link QUIET_POLL_MS} apart, whose live Promise and Function counts after collections must agree. */
const QUIET_POLLS = 3;
/**
 * How far those counts may spread over the polls: the bash calls the subagents wait in poll their traces every
 * 80 ms, a few objects each; a turn, tool or write still in flight holds hundreds.
 */
const QUIET_SPREAD = 64;
const QUIET_POLL_MS = 250;
/** Longest a reading waits to go quiet; a reading past it says it is not settled. */
const QUIET_MAX_MS = 60_000;

/** This process's anonymous resident memory (`RssAnon`), in bytes; null when /proc/self/status has none. */
function rssAnon(): number | null {
	const match = /^RssAnon:\s+(\d+) kB$/m.exec(readFileSync("/proc/self/status", "utf8"));
	return match ? Number(match[1]) * 1024 : null;
}

/** Forced full collections, each from a fresh event-loop turn so settled promises and timers can let go first. */
async function collect(rounds = 4): Promise<void> {
	for (let round = 0; round < rounds; round++) {
		await Bun.sleep(0);
		Bun.gc(true);
	}
}

/**
 * Waits until no work is in flight that the process's heap shows: a pending turn, tool, timer or write holds
 * promises and closures, so the live Promise and Function counts after collections stop moving once it ends.
 * Returns whether they did within {@link QUIET_MAX_MS}, and after how long.
 */
async function settle(): Promise<{ settled: boolean; settleMs: number }> {
	const start = Date.now();
	const polls: number[][] = [];
	while (Date.now() - start < QUIET_MAX_MS) {
		await collect();
		const counts = heapStats().objectTypeCounts;
		polls.push([counts.Promise ?? 0, counts.Function ?? 0]);
		if (polls.length > QUIET_POLLS) polls.shift();
		const spread = (index: number): number => {
			const values = polls.map(poll => poll[index] ?? 0);
			return Math.max(...values) - Math.min(...values);
		};
		if (polls.length === QUIET_POLLS && spread(0) <= QUIET_SPREAD && spread(1) <= QUIET_SPREAD)
			return { settled: true, settleMs: Date.now() - start };
		await Bun.sleep(QUIET_POLL_MS);
	}
	return { settled: false, settleMs: Date.now() - start };
}

/** The control's reading: the smallest heap of forced collections over {@link MIN_WINDOW_MS}, without waiting. */
async function smallestInWindow(): Promise<HeapStats> {
	let best: HeapStats | undefined;
	const deadline = Date.now() + MIN_WINDOW_MS;
	for (;;) {
		await collect();
		const stats = heapStats();
		if (!best || stats.heapSize < best.heapSize) best = stats;
		if (Date.now() >= deadline) return best;
		await Bun.sleep(100);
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
	let stats: HeapStats;
	let quiet: { settled: boolean; settleMs: number } | undefined;
	if (SETTLE) {
		quiet = await settle();
		await collect(2);
		stats = heapStats();
	} else {
		stats = await smallestInWindow();
	}
	return {
		heapSize: stats.heapSize,
		heapCapacity: stats.heapCapacity,
		extraMemorySize: stats.extraMemorySize,
		objectCount: stats.objectCount,
		objectTypeCounts: stats.objectTypeCounts,
		protectedObjectTypeCounts: stats.protectedObjectTypeCounts,
		rss: process.memoryUsage().rss,
		rssAnon: rssAnon(),
		statuses,
		...quiet,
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
