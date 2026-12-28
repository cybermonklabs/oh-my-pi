import { performance } from "node:perf_hooks";
import { logger, resetLoopPhaseWindow, takeLoopPhaseAttribution, toError } from "@oh-my-pi/pi-utils";
import { HeapCensus, type HeapCensusOptions } from "./heap-census";
import {
	jscLoopProfiler,
	type LoopBlockProfile,
	type LoopProfiler,
	type LoopProfileSamples,
	summarizeLoopProfile,
} from "./loop-profiler";

export interface LoopWatchdogOptions {
	/** How far ahead each probe tick is scheduled, in ms. Default 250. */
	intervalMs?: number;
	/** A tick later than this past its deadline counts as a block. Default 250. */
	thresholdMs?: number;
	/** Overshoot beyond this is suppressed only when the process burned negligible CPU. Default 60_000. */
	sleepMs?: number;
	/** Monotonic clock source; injectable for tests. Default `performance.now`. */
	now?: () => number;
	/** Process CPU time in ms; injectable for tests. Default `process.cpuUsage`. */
	cpuNow?: () => number;
	/** Timer source; injectable for tests. Default `setTimeout`. */
	schedule?: (cb: () => void, ms: number) => LoopWatchdogTimer;
	/** A block at least this long, in ms, names the functions sampled during it. Default 2_000. */
	profileThresholdMs?: number;
	/** At most one profile per this many ms; a long block inside it says it was rate-limited. Default 30_000. */
	profileCooldownMs?: number;
	/**
	 * Stack sampler; injectable for tests. Default JavaScriptCore's (`bun:jsc`).
	 * `null`, or a runtime without the sampler, logs no `profile` field.
	 */
	profiler?: LoopProfiler | null;
	/**
	 * The `ui.heap-census` lines: at the first tick, every `intervalMs` (10
	 * minutes) and on a block of at least `profileThresholdMs`, at most one per
	 * `blockCooldownMs` (a minute) for blocks. `null`, or a runtime without
	 * `bun:jsc`'s `heapStats`, takes none.
	 */
	heapCensus?: HeapCensusOptions | null;
}

/**
 * Timer handle the watchdog arms. `cancel`, when present, is invoked on stop()
 * so a stopped watchdog leaves no armed timer to wake the loop even once.
 */
interface LoopWatchdogTimer {
	unref?(): void;
	cancel?(): void;
}

/**
 * Fraction of a missed interval that may be process CPU time while the gap is
 * still treated as system sleep. Keep this near zero: cgroup throttling and
 * scheduler contention can make a CPU-bound loop consume far less CPU than wall
 * time. One percent allows a little measurement/background jitter while erring
 * toward reporting a severe stall instead of hiding it.
 */
const CPU_BUSY_RATIO = 0.01;

/** A late tick logged even inside a run of late ticks: a block long enough that a person notices it. */
const LONG_BLOCK_MS = 1_000;

/** The `profile` field of a line: a block profile, or why the line has none. */
type ProfileField = { profile?: LoopBlockProfile | string };

/**
 * Always-on event-loop lag probe. Each tick is scheduled `intervalMs` ahead,
 * with that target recorded as its deadline; a tick that fires `thresholdMs`
 * past its deadline means the loop was blocked that long. A run of late ticks
 * is logged once, on its rising edge (deduped via `#wasBlocked`), except that a
 * tick late by {@link LONG_BLOCK_MS} or more is always logged: back-to-back
 * blocks a person notices are separate blocks, and the first must not hide the
 * next. Attribution via
 * {@link takeLoopPhaseAttribution} totals each innermost phase only after the tick's
 * deadline. A phase is named, with `phaseMs`, only when its total outweighs all
 * unlabeled time in that late window; otherwise the block remains "unknown".
 *
 * A block of at least `profileThresholdMs` also carries `profile`, the
 * functions JavaScriptCore's sampling profiler saw during it. The sampler is
 * off until the first such block, whose line says `profile: "not armed…"`, and
 * cannot be stopped once started; from then on every tick drains it, and only
 * a late tick reads what it drained, so a profile holds the block's samples
 * (plus any JavaScript run since the tick before it) and the sampler never
 * holds more than one interval or one block of them. A long block the sampler
 * gave nothing for says `UNKNOWN` and why, never an empty profile. At most one
 * profile per `profileCooldownMs`.
 *
 * The watchdog also takes the {@link HeapCensus}: one `ui.heap-census` line
 * at its first tick, then every census interval, and after the line of a
 * block of at least `profileThresholdMs` when the census's block cooldown has
 * passed.
 *
 * The handle is `unref`'d so the probe never keeps the process alive, and stop()
 * cancels the armed timer when the handle exposes `cancel` (the default
 * `setTimeout` handle does, via `clearTimeout`). The `#generation` guard remains
 * as a fallback for injected handles that cannot cancel.
 *
 * A long overshoot is classified by CPU time rather than by duration. System
 * sleep and a CPU-bound wedge both produce an arbitrarily large gap, so duration
 * alone cannot tell them apart, and suppressing on duration discards exactly the
 * worst stalls. Only a gap the process spent negligible CPU on is treated as
 * sleep. CPU accounting is process-wide, so worker activity errs toward logging.
 */
export class LoopWatchdog {
	#intervalMs: number;
	#thresholdMs: number;
	#sleepMs: number;
	#now: () => number;
	#cpuNow: () => number;
	#schedule: (cb: () => void, ms: number) => LoopWatchdogTimer;
	#profiler: LoopProfiler | undefined;
	#profileThresholdMs: number;
	#profileCooldownMs: number;
	#profilerArmed = false;
	#lastProfileAt = Number.NEGATIVE_INFINITY;
	#census: HeapCensus | undefined;
	#expected = 0;
	#expectedCpu = 0;
	#wasBlocked = false;
	// When the most recent late tick ran — the moment a detected block ended.
	#stallEndedAt = Number.NEGATIVE_INFINITY;
	#running = false;
	// Bumped by stop(); each scheduled tick captures the generation it was armed
	// under and no-ops if it no longer matches, so a start()→stop()→start() cycle
	// cannot leave the pre-stop timer chain rescheduling itself in parallel.
	#generation = 0;
	#handle: LoopWatchdogTimer | undefined;

	constructor(options: LoopWatchdogOptions = {}) {
		this.#intervalMs = options.intervalMs ?? 250;
		this.#thresholdMs = options.thresholdMs ?? 250;
		this.#sleepMs = options.sleepMs ?? 60_000;
		this.#now = options.now ?? (() => performance.now());
		this.#cpuNow =
			options.cpuNow ??
			(() => {
				const usage = process.cpuUsage();
				return (usage.user + usage.system) / 1000;
			});
		this.#schedule =
			options.schedule ??
			((cb, ms) => {
				const timer = setTimeout(cb, ms);
				return { unref: () => timer.unref?.(), cancel: () => clearTimeout(timer) };
			});
		this.#profiler = options.profiler === undefined ? jscLoopProfiler : (options.profiler ?? undefined);
		this.#profileThresholdMs = options.profileThresholdMs ?? 2_000;
		this.#profileCooldownMs = options.profileCooldownMs ?? 30_000;
		this.#census = options.heapCensus === null ? undefined : HeapCensus.create(options.heapCensus);
	}

	start(): void {
		if (this.#running) return;
		this.#running = true;
		this.#wasBlocked = false;
		this.#stallEndedAt = Number.NEGATIVE_INFINITY;
		// Samples taken while stopped belong to no block this run sees.
		this.#drainProfiler();
		this.#armTick();
	}

	stop(): void {
		// Attribution state is process-global: a watchdog that is not running must not disarm another's window.
		if (!this.#running) return;
		this.#running = false;
		this.#wasBlocked = false;
		this.#stallEndedAt = Number.NEGATIVE_INFINITY;
		this.#generation++;
		this.#handle?.cancel?.();
		this.#handle = undefined;
		resetLoopPhaseWindow();
		this.#drainProfiler();
	}

	/**
	 * Whether the loop is blocked right now — the armed tick is already more
	 * than `thresholdMs` overdue — or a detected block ended within the last
	 * `thresholdMs`. Input read at such a moment may be keystrokes the block
	 * batched into one read. Resolves both orders in which a resumed loop can
	 * run the late tick and the queued stdin read. A suspended-process gap is
	 * not a stall, and a stopped watchdog never reports one.
	 */
	isStalled(): boolean {
		if (!this.#running) return false;
		const now = this.#now();
		if (now - this.#stallEndedAt <= this.#thresholdMs) return true;
		const overdueMs = now - this.#expected;
		return overdueMs > this.#thresholdMs && !this.#isSuspension(overdueMs, this.#cpuNow() - this.#expectedCpu);
	}

	/** A long gap the process spent negligible CPU on: it was suspended, not blocked. */
	#isSuspension(blockedMs: number, cpuMs: number): boolean {
		return blockedMs > this.#sleepMs && cpuMs < blockedMs * CPU_BUSY_RATIO;
	}

	#armTick(): void {
		const generation = this.#generation;
		this.#expected = this.#now() + this.#intervalMs;
		resetLoopPhaseWindow(this.#expected, this.#now);
		this.#expectedCpu = this.#cpuNow();
		this.#handle = this.#schedule(() => this.#tick(generation), this.#intervalMs);
		this.#handle.unref?.();
	}

	#tick(generation: number): void {
		if (!this.#running || generation !== this.#generation) return;
		const now = this.#now();
		const blockedMs = now - this.#expected;
		const cpuMs = this.#cpuNow() - this.#expectedCpu;
		// Consume every valid tick, even without a warning, so no phase carries
		// forward into a later, phase-less block.
		const phase = takeLoopPhaseAttribution(now);
		// Drain every valid tick too, so the sampler holds at most one interval of
		// samples and a late tick reads only its own block's.
		const samples = this.#drainProfiler();
		let longBlock = false;
		if (blockedMs > this.#thresholdMs) {
			if (this.#isSuspension(blockedMs, cpuMs)) {
				this.#wasBlocked = false;
			} else {
				this.#stallEndedAt = now;
				if (!this.#wasBlocked || blockedMs >= LONG_BLOCK_MS) {
					this.#wasBlocked = true;
					longBlock = blockedMs >= this.#profileThresholdMs;
					logger.warn("ui.loop-blocked", {
						blockedMs: Math.round(blockedMs),
						cpuMs: Math.round(cpuMs),
						phase: phase?.label ?? "unknown",
						...(phase ? { phaseMs: Math.round(phase.ms) } : {}),
						...(longBlock ? this.#profileField(samples, now) : {}),
					});
				}
			}
		} else {
			this.#wasBlocked = false;
		}
		this.#census?.tick(now, longBlock);
		this.#armTick();
	}

	/** Every sample since the last drain, or why none could be read; `undefined` while the sampler is not armed. */
	#drainProfiler(): LoopProfileSamples | string | undefined {
		if (!this.#profiler || !this.#profilerArmed) return undefined;
		try {
			return this.#profiler.drain() ?? "the sampler is held by a CPU profile";
		} catch (err) {
			return `the sampler's drain failed: ${toError(err).message}`;
		}
	}

	/** A long block's `profile` field; the first long block arms the sampler instead. */
	#profileField(samples: LoopProfileSamples | string | undefined, now: number): ProfileField {
		if (!this.#profiler) return {};
		if (!this.#profilerArmed) {
			try {
				this.#profiler.start();
			} catch (err) {
				return { profile: `UNKNOWN: the sampler did not start: ${toError(err).message}` };
			}
			this.#profilerArmed = true;
			return { profile: "not armed: sampling starts now, so the next long block carries a profile" };
		}
		if (typeof samples === "string") return { profile: `UNKNOWN: ${samples}` };
		if (!samples || samples.traces.length === 0) return { profile: "UNKNOWN: no samples drained" };
		const sinceMs = now - this.#lastProfileAt;
		if (sinceMs < this.#profileCooldownMs) {
			return { profile: `rate-limited: the last profile was ${Math.round(sinceMs / 1000)} s ago` };
		}
		this.#lastProfileAt = now;
		return { profile: summarizeLoopProfile(samples) };
	}
}
