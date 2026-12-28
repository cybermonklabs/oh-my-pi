/**
 * Names the JavaScript functions that ran during a long event-loop block, from
 * JavaScriptCore's sampling profiler (`bun:jsc`).
 *
 * The sampler is one per process and cannot be stopped once started. The loop
 * watchdog starts it at the first long block and from then on drains it at
 * every tick, so it holds at most one tick interval (or one block) of samples.
 */
import * as jsc from "bun:jsc";
import type { SamplingProfileStackTraces } from "bun:jsc";

/** One sampled frame, as JavaScriptCore reports it. */
export interface LoopProfileFrame {
	/** `""` for an anonymous function. */
	name: string;
	/** Absent for native code. */
	sourceURL?: string;
	/** 1-based line the sample landed on; `4294967295` when unknown. */
	line: number;
	/** `"#<code hash>:<tier>:bc#<index>"`; the hash tells apart functions that share a name and a file. */
	location?: string;
}

/** One sample: the stack, innermost frame first. */
export interface LoopProfileTrace {
	frames: readonly LoopProfileFrame[];
}

/** What one drain returns: every sample taken since the previous drain. */
export interface LoopProfileSamples {
	/** The sampler's interval in ms: each sample stands for about this much JavaScript run. */
	intervalMs: number;
	traces: readonly LoopProfileTrace[];
}

/** The stack sampler the loop watchdog drives. */
export interface LoopProfiler {
	/** Start sampling. The watchdog calls it once, at its first long block. */
	start(): void;
	/**
	 * Take every sample since the previous call. `undefined` while another CPU
	 * profile holds the sampler (see {@link holdLoopProfiler}).
	 */
	drain(): LoopProfileSamples | undefined;
}

/** One function of a block profile. */
export interface LoopProfileEntry {
	fn: string;
	/** Absent for native code. */
	url?: string;
	/** The line most of its samples landed on; absent when JavaScriptCore did not know it. */
	line?: number;
	samples: number;
}

/** The `profile` field of a `ui.loop-blocked` line. */
export interface LoopBlockProfile {
	/** Samples drained at the late tick: the block, plus any JavaScript run since the tick before it. */
	samples: number;
	intervalMs: number;
	/** The functions most often innermost, that is, running their own code. */
	leaf: LoopProfileEntry[];
	/**
	 * The functions most often anywhere on the stack, each counted once per
	 * sample. Among equal counts the one nearer the leaf comes first, so a
	 * long common call chain names its innermost callers, not its outermost.
	 */
	inclusive: LoopProfileEntry[];
}

/** Entries kept in each list of a block profile. */
const TOP_FUNCTIONS = 5;

/** JavaScriptCore's line for a frame whose position it does not know. */
const UNKNOWN_LINE = 4294967295;

/**
 * About one sample per 10 ms of JavaScript run, so a 2 s block gets some 200.
 * The sampler stays on for the rest of the process once armed: at
 * JavaScriptCore's default of 1 ms, a JSON-heavy workload drained every 250 ms
 * used 7% more CPU than without the sampler; at 10 ms the difference was within
 * noise (+0.4%, five runs each).
 */
const SAMPLE_INTERVAL_US = 10_000;

interface Tally {
	fn: string;
	url: string | undefined;
	samples: number;
	depthTotal: number;
	lines: Map<number, number>;
}

function frameKey(frame: LoopProfileFrame): string {
	const hash = frame.location?.split(":", 1)[0];
	return `${frame.name}\u0000${frame.sourceURL ?? ""}\u0000${hash === "#<nil>" ? "" : (hash ?? "")}`;
}

function tally(tallies: Map<string, Tally>, key: string, frame: LoopProfileFrame, depth: number): void {
	let entry = tallies.get(key);
	if (!entry) {
		entry = { fn: frame.name || "(anonymous)", url: frame.sourceURL, samples: 0, depthTotal: 0, lines: new Map() };
		tallies.set(key, entry);
	}
	entry.samples++;
	entry.depthTotal += depth;
	if (frame.line > 0 && frame.line !== UNKNOWN_LINE) {
		entry.lines.set(frame.line, (entry.lines.get(frame.line) ?? 0) + 1);
	}
}

function topEntries(tallies: Map<string, Tally>): LoopProfileEntry[] {
	return [...tallies.values()]
		.sort((a, b) => b.samples - a.samples || a.depthTotal / a.samples - b.depthTotal / b.samples)
		.slice(0, TOP_FUNCTIONS)
		.map(entry => {
			let line: number | undefined;
			let lineSamples = 0;
			for (const [candidate, count] of entry.lines) {
				if (count > lineSamples) {
					line = candidate;
					lineSamples = count;
				}
			}
			return {
				fn: entry.fn,
				...(entry.url === undefined ? {} : { url: entry.url }),
				...(line === undefined ? {} : { line }),
				samples: entry.samples,
			};
		});
}

/**
 * The functions that ran most in `samples`. A function the optimizing compiler
 * inlined can show up as the function it was inlined into.
 */
export function summarizeLoopProfile(samples: LoopProfileSamples): LoopBlockProfile {
	const leaf = new Map<string, Tally>();
	const inclusive = new Map<string, Tally>();
	const seen = new Set<string>();
	for (const { frames } of samples.traces) {
		seen.clear();
		for (let depth = 0; depth < frames.length; depth++) {
			const frame = frames[depth]!;
			const key = frameKey(frame);
			if (depth === 0) tally(leaf, key, frame, 0);
			// A recursive function counts once per sample, at its innermost frame.
			if (seen.has(key)) continue;
			seen.add(key);
			tally(inclusive, key, frame, depth);
		}
	}
	return {
		samples: samples.traces.length,
		intervalMs: samples.intervalMs,
		leaf: topEntries(leaf),
		inclusive: topEntries(inclusive),
	};
}

interface JscSampler {
	start(optionalDirectory?: string, sampleInterval?: number): void;
	read(): SamplingProfileStackTraces;
}

// `samplingProfilerStackTraces` is missing from bun-types 1.4.2, and a runtime without the sampler lacks both.
const bunJsc: {
	startSamplingProfiler?: JscSampler["start"];
	samplingProfilerStackTraces?: JscSampler["read"];
} = jsc;
const jscSampler: JscSampler | undefined =
	bunJsc.startSamplingProfiler && bunJsc.samplingProfilerStackTraces
		? { start: bunJsc.startSamplingProfiler, read: bunJsc.samplingProfilerStackTraces }
		: undefined;

let holds = 0;
// A watchdog asked for samples. During a hold the start waits for the release.
let sampling = false;

/** (Re)start sampling at the watchdog's interval, and drop what an inspector session left behind. */
function startSampling(sampler: JscSampler): void {
	sampler.start(undefined, SAMPLE_INTERVAL_US);
	sampler.read();
}

/**
 * JavaScriptCore's sampler, shared by every watchdog in the process because
 * the sampler is one per process; `undefined` when this runtime's `bun:jsc`
 * has none.
 */
export const jscLoopProfiler: LoopProfiler | undefined = jscSampler && {
	start(): void {
		if (sampling) return;
		sampling = true;
		if (holds === 0) startSampling(jscSampler);
	},
	drain(): LoopProfileSamples | undefined {
		if (holds > 0) return undefined;
		const { interval, traces } = jscSampler.read();
		return { intervalMs: interval * 1000, traces };
	},
};

/**
 * Keep the watchdog's drains off JavaScriptCore's sampler until the returned
 * release runs, for a CPU profile through `node:inspector`, which takes its
 * samples from the same sampler: without a hold each drain would take that
 * profile's samples. While held, a long block's line says the sampler was
 * held. The inspector's stop leaves the sampler stopped, at the inspector's
 * interval, so the last release restarts it at the watchdog's. Releasing twice
 * is harmless.
 */
export function holdLoopProfiler(): () => void {
	// The profile starts from an empty buffer.
	if (holds++ === 0 && sampling) jscSampler?.read();
	let released = false;
	return () => {
		if (released) return;
		released = true;
		if (--holds === 0 && sampling && jscSampler) startSampling(jscSampler);
	};
}
