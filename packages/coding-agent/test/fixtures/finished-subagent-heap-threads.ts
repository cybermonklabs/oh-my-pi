/**
 * Worker thread of finished-subagent-heap-probe.ts: names the threads its process starts while a batch runs.
 *
 * On `begin` it lists the process's threads (`/proc/self/task`) and answers `begun`; from then on it lists them
 * again every {@link SAMPLE_MS} ms and reads the name (`comm`) of each thread not listed at `begin`. On `end` it lists
 * them once more, stops, and answers with a {@link ThreadCensus}. It runs on a thread of its own, so it also sees a
 * thread that starts and ends inside one synchronous native call of the probe's main thread, which a timer there
 * never sees; a thread that lives less than {@link SAMPLE_MS} ms may still be missed.
 */
import { readdirSync, readFileSync } from "node:fs";
import { parentPort } from "node:worker_threads";

/** What one batch started, as the worker saw it. */
export interface ThreadCensus {
	/** Whether `/proc/self/task` could be listed at `begin` and at every sample; when not, UNKNOWN. */
	listed: boolean;
	/** The threads seen that were not listed at `begin`. */
	started: number;
	/** Those threads by name; `<gone>` for one that ended before its name could be read. */
	names: Record<string, number>;
}

const SAMPLE_MS = 5;
/**
 * Reads of each new thread's name. A thread takes its name a moment after it starts: a first read may still show the
 * name of the thread that started it.
 */
const NAME_READS = 3;

let before: Set<string> | undefined;
let listed = true;
const started = new Map<string, { name: string; reads: number }>();
let timer: Timer | undefined;

function list(): string[] | undefined {
	try {
		return readdirSync("/proc/self/task");
	} catch {
		listed = false;
		return undefined;
	}
}

function sample(): void {
	const tids = list();
	if (!tids || !before) return;
	for (const tid of tids) {
		if (before.has(tid)) continue;
		const seen = started.get(tid) ?? { name: "<gone>", reads: 0 };
		started.set(tid, seen);
		if (seen.reads >= NAME_READS) continue;
		try {
			seen.name = readFileSync(`/proc/self/task/${tid}/comm`, "utf8").trim();
			seen.reads++;
		} catch {
			// The thread ended after the listing: keep the name read before, if any.
			seen.reads = NAME_READS;
		}
	}
}

parentPort?.on("message", (message: unknown) => {
	if (message === "begin") {
		started.clear();
		const tids = list();
		listed = tids !== undefined;
		before = new Set(tids ?? []);
		timer = setInterval(sample, SAMPLE_MS);
		parentPort?.postMessage("begun");
	} else if (message === "end") {
		clearInterval(timer);
		sample();
		const names: Record<string, number> = {};
		for (const { name } of started.values()) names[name] = (names[name] ?? 0) + 1;
		const census: ThreadCensus = { listed, started: started.size, names };
		parentPort?.postMessage(census);
	}
});
