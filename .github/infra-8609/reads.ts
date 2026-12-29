/**
 * The memory sampler test's two reads (`process.memoryUsage().external`, then `heapStats().extraMemorySize`) in a
 * process whose live heap takes long to mark and which makes garbage, so the engine starts collections by itself.
 * Phases of 400 rounds: plain (as the test was), collected (a full collection just before the reads), plain again.
 * Each round reads nothing but the two counters. Prints how often they differ, which was larger, and how long
 * `Bun.gc(false)` and `Bun.gc(true)` block, which says whether the first one waits. One JSON line.
 */
import { heapStats } from "bun:jsc";

const ROUNDS = 400;
const held: unknown[] = [];
for (let n = 0; n < 1_500_000; n++) held.push({ n, text: `entry ${n}` });
for (let n = 0; n < 400; n++) held.push(Buffer.alloc(64 * 1024, 1));

function blocks(sync: boolean): number {
	const start = performance.now();
	Bun.gc(sync);
	return Math.round((performance.now() - start) * 10) / 10;
}

function phase(collect: boolean) {
	const seen = { differ: 0, firstReadSmaller: 0, largest: 0, examples: [] as number[][] };
	for (let round = 0; round < ROUNDS; round++) {
		let garbage: unknown[] | undefined = [];
		for (let k = 0; k < 1_000 + ((round * 7_919) % 30_000); k++) garbage.push({ k, text: `garbage ${k}` });
		garbage = undefined;
		const keep = Buffer.alloc(8 * 1024 * 1024, 1);
		if (collect) Bun.gc(true);
		const usage = process.memoryUsage();
		const stats = heapStats();
		const by = stats.extraMemorySize - usage.external;
		if (keep.length !== 8 * 1024 * 1024) throw new Error("unreachable");
		if (by === 0) continue;
		seen.differ++;
		if (by > 0) seen.firstReadSmaller++;
		seen.largest = Math.max(seen.largest, Math.abs(by));
		if (seen.examples.length < 4) seen.examples.push([usage.external, stats.extraMemorySize]);
	}
	return seen;
}

const waits = { "gc(false) ms": blocks(false), "gc(true) ms": blocks(true) };
const plain = phase(false);
const collected = phase(true);
const plainAgain = phase(false);
console.log(`READS ${JSON.stringify({ rounds: ROUNDS, held: held.length, waits, plain, collected, plainAgain })}`);
