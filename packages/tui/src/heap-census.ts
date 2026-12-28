/**
 * A count of the JavaScript heap by JavaScriptCore cell type, logged as one
 * `ui.heap-census` line, so a process whose memory grows says which kind of
 * cell grows. The loop watchdog takes a census at its first tick, then
 * `intervalMs` after the last one, and on a long block once `blockCooldownMs`
 * has passed since the last one.
 *
 * `heapStats()` counts by cell type, not by class: every instance of a plain
 * JavaScript class counts as `Object`. Its type counts include cells allocated
 * since the last garbage collection, so a type's delta can hold garbage not yet
 * collected; `objectCount` and `heapSize` count only what survived it.
 */
import * as jsc from "bun:jsc";
import type { HeapStats } from "bun:jsc";
import { logger, toError } from "@oh-my-pi/pi-utils";

export interface HeapCensusOptions {
	/** Census cadence: ms since the last census. Default 600_000. */
	intervalMs?: number;
	/** A long block takes a census only when this many ms have passed since the last one. Default 60_000. */
	blockCooldownMs?: number;
	/** Heap statistics; injectable for tests. Default `bun:jsc`'s `heapStats`. */
	heapStats?: () => HeapStats;
	/** Resident set size in bytes; injectable for tests. Default `process.memoryUsage.rss()`. */
	rss?: () => number;
}

/** One cell type of a census line. `delta` is the change since the last census line. */
export interface HeapCensusType {
	type: string;
	count: number;
	delta: number | "baseline";
}

/** What a census line says when it has nothing to compare with yet. */
const BASELINE = "baseline";
/** What a census line says for a heap that reported no type counts. */
const NO_TYPE_COUNTS = "UNKNOWN: no type counts";
/** The most common cell types each line lists. */
const TOP_TYPES = 20;
/** The fastest-growing cell types each line lists. */
const TOP_GROWERS = 10;

type CensusReason = "start" | "interval" | "loop-block";

interface CensusReading {
	at: number;
	heapSize: number;
	extraMemorySize: number;
	objectCount: number;
	rss: number;
	/** `undefined` when the reading had no type counts to compare with. */
	objectTypeCounts: Record<string, number> | undefined;
}

// A runtime without `bun:jsc`'s `heapStats` (not Bun) takes no census and logs nothing.
const bunHeapStats: (() => HeapStats) | undefined = typeof jsc.heapStats === "function" ? jsc.heapStats : undefined;

export class HeapCensus {
	#intervalMs: number;
	#blockCooldownMs: number;
	#heapStats: () => HeapStats;
	#rss: () => number;
	// The last census, or its time alone when heapStats() failed and there is nothing to compare with.
	#last: CensusReading | { at: number } | undefined;

	/** A census, or `undefined` where there is no `heapStats` to take one with. */
	static create(options: HeapCensusOptions = {}): HeapCensus | undefined {
		const heapStats = options.heapStats ?? bunHeapStats;
		return heapStats ? new HeapCensus(heapStats, options) : undefined;
	}

	constructor(heapStats: () => HeapStats, options: HeapCensusOptions = {}) {
		this.#heapStats = heapStats;
		this.#intervalMs = options.intervalMs ?? 600_000;
		this.#blockCooldownMs = options.blockCooldownMs ?? 60_000;
		this.#rss = options.rss ?? (() => process.memoryUsage.rss());
	}

	/** Called at each watchdog tick, after its `ui.loop-blocked` line; `longBlock` asks for an early census. */
	tick(now: number, longBlock: boolean): void {
		if (!this.#last) {
			this.#take(now, "start");
			return;
		}
		const sinceMs = now - this.#last.at;
		if (longBlock && sinceMs >= this.#blockCooldownMs) this.#take(now, "loop-block");
		else if (sinceMs >= this.#intervalMs) this.#take(now, "interval");
	}

	#take(now: number, reason: CensusReason): void {
		const previous = this.#last && "heapSize" in this.#last ? this.#last : undefined;
		const startedAt = performance.now();
		let stats: HeapStats;
		try {
			stats = this.#heapStats();
		} catch (err) {
			// Keep the last reading to compare with; the time alone keeps a failing heapStats() from running every tick.
			this.#last = previous ? { ...previous, at: now } : { at: now };
			logger.info("ui.heap-census", { reason, error: `UNKNOWN: heapStats() failed: ${toError(err).message}` });
			return;
		}
		const censusMs = performance.now() - startedAt;
		const rss = this.#rss();
		const counts = Object.entries(stats.objectTypeCounts);
		const before = previous?.objectTypeCounts;
		const sizeDelta = (value: number, last: number | undefined): number | "baseline" =>
			last === undefined ? BASELINE : value - last;

		let grew: HeapCensusType[] | string = BASELINE;
		if (counts.length === 0) grew = NO_TYPE_COUNTS;
		else if (before) {
			const growers = counts
				.map(([type, count]) => ({ type, count, delta: count - (before[type] ?? 0) }))
				.filter(entry => entry.delta > 0)
				.sort((a, b) => b.delta - a.delta)
				.slice(0, TOP_GROWERS);
			grew = growers.length > 0 ? growers : "none grew";
		}

		logger.info("ui.heap-census", {
			reason,
			censusMs: Math.round(censusMs),
			heapSize: stats.heapSize,
			heapSizeDelta: sizeDelta(stats.heapSize, previous?.heapSize),
			extraMemorySize: stats.extraMemorySize,
			extraMemorySizeDelta: sizeDelta(stats.extraMemorySize, previous?.extraMemorySize),
			objectCount: stats.objectCount,
			objectCountDelta: sizeDelta(stats.objectCount, previous?.objectCount),
			rss,
			rssDelta: sizeDelta(rss, previous?.rss),
			types:
				counts.length === 0
					? NO_TYPE_COUNTS
					: counts
							.sort((a, b) => b[1] - a[1])
							.slice(0, TOP_TYPES)
							.map(([type, count]) => ({ type, count, delta: before ? count - (before[type] ?? 0) : BASELINE })),
			grew,
		});
		this.#last = {
			at: now,
			heapSize: stats.heapSize,
			extraMemorySize: stats.extraMemorySize,
			objectCount: stats.objectCount,
			rss,
			objectTypeCounts: counts.length === 0 ? undefined : stats.objectTypeCounts,
		};
	}
}
