// heap-ext.ts: a measuring extension for the payload lane (INFRA-8609, SmallLossesTester). It changes nothing in the
// program: once per process, every 2 s, it runs a full garbage collection and appends the live memory of this
// thread's JavaScript heap and of the process to HEAP_LOG (one JSON line per sample).
import { appendFileSync, readFileSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
import { heapStats, memoryUsage } from "bun:jsc";

const KEY = Symbol.for("slt.payload.heapProbe");

export default function heapProbe(): void {
	const file = process.env.HEAP_LOG;
	const holder = globalThis as unknown as Record<symbol, boolean>;
	if (!file || holder[KEY]) return;
	holder[KEY] = true;
	const sample = () => {
		const t0 = Date.now();
		Bun.gc(true);
		const stats = heapStats();
		const jsc = memoryUsage();
		const proc = process.memoryUsage();
		const vmRss = /VmRSS:\s+(\d+) kB/.exec(readFileSync("/proc/self/status", "utf8"))?.[1];
		appendFileSync(
			file,
			`${JSON.stringify({
				t: Date.now(),
				gcMs: Date.now() - t0,
				mainThread: isMainThread,
				heapSize: stats.heapSize,
				extraMemorySize: stats.extraMemorySize,
				objectCount: stats.objectCount,
				jscCurrent: jsc.current,
				rss: proc.rss,
				vmRssKb: vmRss === undefined ? undefined : Number(vmRss),
			})}\n`,
		);
	};
	sample();
	setInterval(sample, 2000).unref();
}
