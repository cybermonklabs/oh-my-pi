/**
 * The memory sampler test's two reads, 300 times, each after garbage of a size that moves the next collection to
 * another place: how often they differ without and with a full collection just before them. One JSON line.
 */
import { heapStats } from "bun:jsc";

const TIMES = 300;
const result: Record<string, { differ: number; largest: number }> = {};
for (const collect of [false, true]) {
	let differ = 0;
	let largest = 0;
	for (let n = 0; n < TIMES; n++) {
		let garbage: unknown[] | undefined = [];
		for (let k = 0; k < 1 + (n % 13); k++) garbage.push(Buffer.alloc(1024 * 1024, 1), new Array(20_000).fill({ k }));
		garbage = undefined;
		await Bun.sleep(0);
		const keep = Buffer.alloc(8 * 1024 * 1024, 1);
		if (collect) Bun.gc(true);
		const usage = process.memoryUsage();
		const stats = heapStats();
		const by = Math.abs(usage.external - stats.extraMemorySize);
		if (by !== 0) differ++;
		largest = Math.max(largest, by);
		if (keep.length !== 8 * 1024 * 1024) throw new Error("unreachable");
	}
	result[collect ? "after a full collection" : "as the test was"] = { differ, largest };
}
console.log(`READS ${JSON.stringify({ times: TIMES, ...result })}`);
