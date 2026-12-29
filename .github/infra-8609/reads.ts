/**
 * The memory sampler test's two reads (`process.memoryUsage().external`, then `heapStats().extraMemorySize`), with a
 * heap that takes some milliseconds to mark. Four ways, 200 rounds each, the ways taking turns in every round:
 * plain (as the test was), collected (a full collection just before the reads), and the same two after a request for
 * a full collection that nobody waits for (`Bun.gc(false)`), which is the state the failure is supposed to come from.
 * Prints how often the reads differ, in which rounds first, and which read was larger. One JSON line.
 */
import { heapStats } from "bun:jsc";

const ROUNDS = 200;
const held: unknown[] = [];
for (let n = 0; n < 200_000; n++) held.push({ n, next: held[n - 1] });
for (let n = 0; n < 200; n++) held.push(Buffer.alloc(128 * 1024, 1));

const ways = {
	plain: { request: false, collect: false },
	collected: { request: false, collect: true },
	"requested, plain": { request: true, collect: false },
	"requested, collected": { request: true, collect: true },
};
const result: Record<string, { differ: number; first: number[]; firstReadSmaller: number; largest: number }> = {};
for (const name in ways) result[name] = { differ: 0, first: [], firstReadSmaller: 0, largest: 0 };

for (let round = 0; round < ROUNDS; round++) {
	for (const [name, way] of Object.entries(ways)) {
		await Bun.sleep(0);
		if (way.request) Bun.gc(false);
		const keep = Buffer.alloc(8 * 1024 * 1024, 1);
		if (way.collect) Bun.gc(true);
		const usage = process.memoryUsage();
		const stats = heapStats();
		const by = stats.extraMemorySize - usage.external;
		if (keep.length !== 8 * 1024 * 1024) throw new Error("unreachable");
		if (by === 0) continue;
		const seen = result[name]!;
		seen.differ++;
		if (seen.first.length < 5) seen.first.push(round);
		if (by > 0) seen.firstReadSmaller++;
		seen.largest = Math.max(seen.largest, Math.abs(by));
	}
}
console.log(`READS ${JSON.stringify({ rounds: ROUNDS, held: held.length, ...result })}`);
