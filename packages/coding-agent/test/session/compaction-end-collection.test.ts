/**
 * What this checks after a compaction of a long session: the process's memory comes back down near what it held just
 * before the compaction within 5 s of `compact()`'s return and stays there to 10 s, and a heap snapshot after two
 * full collections then finds no marked older body reachable. It does not show that the compaction never loads an
 * older body: one loaded and dropped again before the deadline, or held only under the memory budget, passes.
 *
 * The probe runs a real compaction in its own process and reads the process's memory, starting no collection, from
 * the compaction's end event to 10 s after `compact()` returns. The readings must cover that window, from the end
 * event on, with no long gap between two consecutive readings, or a stall of the process could hide what it holds.
 * The floor is the live memory after two full collections just before `compact()`: opening the file leaves garbage
 * that only a full collection takes, which is no part of the compaction, and an older body the compaction keeps
 * reachable stays above that floor, where a floor taken after the compaction would include it.
 *
 * After the window and two more full collections, a heap snapshot must name none of the older bodies, each marked at
 * its start, so the test fails on bodies kept from before the compaction or loaded late, even a few of them. The
 * store's own cache of the last few records it read back is emptied of them first, by reading filler entries that
 * hold no message body, and each of those reads must load its record from the store. What it cannot see: memory held
 * only through a stall shorter than {@link MAX_GAP_MS}, or bodies held for a while inside the window under the memory
 * budget; a body kept as bytes or past the first 1,024 characters of a longer string, which the snapshot does not
 * name; the few strings in thousands the snapshot misses, so a single kept body can go unseen; and whether the filler
 * entries are kept.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const probePath = path.join(import.meta.dir, "../fixtures/compaction-end-collection-probe.ts");
const MIB = 1024 * 1024;
/** What may stay in memory above the floor after the compaction: the file's bodies are four times as much. */
const LEFT_OVER_BYTES = 32 * MIB;
/** How long after `compact()` returns the memory may take to come down to that. */
const WITHIN_MS = 5_000;
/** How long after `compact()` returns the readings must go on, and the memory stay down. */
const WATCHED_MS = 10_000;
/** The longest time between two consecutive readings, from the end event's reading on: ten of the probe's intervals. */
const MAX_GAP_MS = 1_000;

interface Memory {
	heapUsed: number;
	external: number;
	rss: number;
}

interface ProbeResult {
	entries: number;
	/** Custom entries of filler data, cold like the older messages. */
	fillers: number;
	/** Records the store loaded for the probe's reads of the fillers just before the snapshot. */
	fillerLoads: number;
	fileBytes: number;
	coldEntries: number;
	before: Memory;
	atEnd: Memory | undefined;
	endToReturnMs: number;
	samples: (Memory & { ms: number })[];
	live: Memory;
	/** The snapshot named most of the probe's own marked strings, so it can name an older body. */
	snapshotNamesBodies: boolean;
	controlsNamed: number;
	olderBodiesHeld: number;
	olderBodiesHeldFirst: number[];
}

async function probe(root: string): Promise<{ output: string; result: ProbeResult }> {
	const child = Bun.spawn([process.execPath, probePath, root], {
		cwd: path.join(import.meta.dir, "../../../.."),
		env: {
			...process.env,
			HOME: path.join(root, "home"),
			USERPROFILE: path.join(root, "home"),
			PI_CODING_AGENT_DIR: path.join(root, "agent"),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	const output = stdout.trim();
	return { output, result: JSON.parse(output) as ProbeResult };
}

it("leaves no marked older body for a heap snapshot after the compaction, and its memory comes down within seconds and stays down", async () => {
	using tempDir = TempDir.createSync("@omp-compaction-end-collection-");
	const { output, result } = await probe(tempDir.path());
	console.log(`COMPACTION_END_COLLECTION ${output}`);
	const held = (memory: Memory): number => memory.heapUsed + memory.external;
	const floor = held(result.before);
	const overBudget = (memory: Memory): boolean => held(memory) - floor > LEFT_OVER_BYTES;
	// The precondition: the older bodies and the fillers are in the store.
	expect(result.coldEntries, output).toBeGreaterThanOrEqual(result.entries - 2 + result.fillers);
	// The readings cover the window, which starts at the end event: that event's reading, then those after the
	// return, the last at WATCHED_MS or later, and no two consecutive readings more than MAX_GAP_MS apart.
	expect(result.atEnd, output).toBeDefined();
	const times = [-result.endToReturnMs, ...result.samples.map(sample => sample.ms)];
	expect(times.at(-1) ?? 0, output).toBeGreaterThanOrEqual(WATCHED_MS);
	const longGaps = times
		.slice(1)
		.flatMap((ms, index) => (ms - times[index] > MAX_GAP_MS ? [{ from: times[index], to: ms }] : []));
	expect(longGaps, output).toEqual([]);
	const released = result.samples.find(sample => !overBudget(sample));
	expect(released?.ms ?? Number.POSITIVE_INFINITY, output).toBeLessThanOrEqual(WITHIN_MS);
	// The milliseconds of each reading from the deadline to the end of the window that is over the budget.
	const late = result.samples.filter(sample => sample.ms >= WITHIN_MS && overBudget(sample)).map(sample => sample.ms);
	expect(late, output).toEqual([]);
	// Each filler read loaded its record from the store, so the store's cache holds no older body.
	expect(result.fillerLoads, output).toBe(result.fillers);
	expect(result.snapshotNamesBodies, output).toBe(true);
	expect(result.olderBodiesHeld, output).toBe(0);
}, 240_000);
