import { performance } from "node:perf_hooks";
import { logger, resetLoopPhaseWindow, takeLoopPhaseAttribution } from "@oh-my-pi/pi-utils";
import { createJscLoopSampler, type LoopSampler, summarizeBlock } from "./loop-sampler";

export interface LoopWatchdogOptions {
	/** How far ahead each probe tick is scheduled, in ms. Default 50. */
	intervalMs?: number;
	/** A tick later than this past its deadline counts as a block. Default 200. */
	thresholdMs?: number;
	/** Monotonic clock source; injectable for tests. Default `performance.now`. */
	now?: () => number;
	/** Process CPU time in ms; injectable for tests. Default `process.cpuUsage`. */
	cpuNow?: () => number;
	/** Timer source; injectable for tests. Default `setTimeout`. */
	schedule?: (cb: () => void, ms: number) => LoopWatchdogTimer;
	/** Stack sampler naming the code behind a block; null disables. Default {@link createJscLoopSampler}. */
	sampler?: LoopSampler | null;
}

/**
 * Timer handle the watchdog arms. `cancel`, when present, is invoked on stop()
 * so a stopped watchdog leaves no armed timer to wake the loop even once.
 */
interface LoopWatchdogTimer {
	unref?(): void;
	cancel?(): void;
}

// Bound the healthy CPU history included in a late tick's cpuMs: healthy ticks
// read CPU time at most once per window, and every late tick reads it.
const CPU_WINDOW_MS = 1000;

/**
 * Always-on event-loop lag probe. Each tick is scheduled `intervalMs` ahead,
 * with that target recorded as its deadline; a tick that fires `thresholdMs`
 * past its deadline means the loop was blocked that long. A block is seen only
 * once it outlasts the rest of the armed interval plus the threshold, and its
 * reported length leaves out the part before the deadline, so the interval is
 * the smaller of the two numbers: at the defaults every block past a quarter of
 * a second is both reported and known to {@link LoopWatchdog.isStalled}, which
 * is what tells the input path that a read holds keys a block batched rather
 * than a paste. Every late tick logs
 * one `ui.loop-blocked` line with its `blockedMs` and `cpuMs`, so a freeze made
 * of several blocks logs one line for each late tick. Attribution via
 * {@link takeLoopPhaseAttribution} totals each innermost phase only after the tick's
 * deadline. A phase is named, with `phaseMs`, only when its total outweighs all
 * unlabeled time in that late window; otherwise the block remains "unknown".
 *
 * The handle is `unref`'d so the probe never keeps the process alive, and stop()
 * cancels the armed timer when the handle exposes `cancel` (the default
 * `setTimeout` handle does, via `clearTimeout`). The `#generation` guard remains
 * as a fallback for injected handles that cannot cancel.
 *
 * No late tick is dropped, whatever its length or CPU time. A synchronous wait
 * that uses no CPU (a syscall in uninterruptible sleep, a synchronous child
 * process, `Atomics.wait`) blocks the loop as surely as a busy loop does, so
 * CPU time cannot tell a blocked loop from a suspended one. `cpuMs` on each
 * line lets a reader tell a busy loop from a wait. It is process-wide, so it
 * can include other threads, and it can include up to one window plus one
 * interval of CPU time from before the deadline.
 *
 * With a sampler, a logged block also carries `cause`, `causeShare` and `top`
 * from {@link summarizeBlock}: the stack frames that dominated the blocked
 * window, which name the culprit where no phase label does. Every valid tick
 * drains the sampler, logged or not, so its buffer never outgrows one interval,
 * and stop() stops it.
 */
export class LoopWatchdog {
	#intervalMs: number;
	#thresholdMs: number;
	#now: () => number;
	#cpuNow: () => number;
	#schedule: (cb: () => void, ms: number) => LoopWatchdogTimer;
	#expected = 0;
	#cpuBaseline = 0;
	#nextCpuSample = 0;
	// When the most recent late tick ran — the moment a detected block ended.
	#stallEndedAt = Number.NEGATIVE_INFINITY;
	#running = false;
	// Bumped by stop(); each scheduled tick captures the generation it was armed
	// under and no-ops if it no longer matches, so a start()→stop()→start() cycle
	// cannot leave the pre-stop timer chain rescheduling itself in parallel.
	#generation = 0;
	#handle: LoopWatchdogTimer | undefined;
	#sampler: LoopSampler | null;

	constructor(options: LoopWatchdogOptions = {}) {
		this.#intervalMs = options.intervalMs ?? 50;
		this.#thresholdMs = options.thresholdMs ?? 200;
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
		this.#sampler = options.sampler === undefined ? createJscLoopSampler() : options.sampler;
	}

	start(): void {
		if (this.#running) return;
		this.#running = true;
		this.#stallEndedAt = Number.NEGATIVE_INFINITY;
		if (this.#sampler) {
			this.#sampler.start();
			// Samples from before this run would be blamed on its first block.
			this.#sampler.discard();
		}
		this.#armTick(this.#cpuNow());
	}

	stop(): void {
		// Attribution state is process-global: a watchdog that is not running must not disarm another's window.
		if (!this.#running) return;
		this.#running = false;
		this.#stallEndedAt = Number.NEGATIVE_INFINITY;
		this.#generation++;
		this.#handle?.cancel?.();
		this.#handle = undefined;
		this.#sampler?.stop();
		resetLoopPhaseWindow();
	}

	/**
	 * Whether the loop is blocked right now — the armed tick is already more
	 * than `thresholdMs` overdue — or a detected block ended within the last
	 * `thresholdMs`. Input read at such a moment may be keystrokes the block
	 * batched into one read. Resolves both orders in which a resumed loop can
	 * run the late tick and the queued stdin read. A stopped watchdog never
	 * reports one.
	 */
	isStalled(): boolean {
		if (!this.#running) return false;
		const now = this.#now();
		return now - this.#stallEndedAt <= this.#thresholdMs || now - this.#expected > this.#thresholdMs;
	}

	#armTick(cpuSample?: number): void {
		const generation = this.#generation;
		const now = this.#now();
		this.#expected = now + this.#intervalMs;
		resetLoopPhaseWindow(this.#expected, this.#now);
		if (cpuSample !== undefined || now >= this.#nextCpuSample) {
			this.#cpuBaseline = cpuSample ?? this.#cpuNow();
			this.#nextCpuSample = now + CPU_WINDOW_MS;
		}
		this.#handle = this.#schedule(() => this.#tick(generation), this.#intervalMs);
		this.#handle.unref?.();
	}

	#tick(generation: number): void {
		if (!this.#running || generation !== this.#generation) return;
		const now = this.#now();
		const blockedMs = now - this.#expected;
		// Consume every valid tick, even without a warning, so no phase carries
		// forward into a later, phase-less block.
		const phase = takeLoopPhaseAttribution(now);
		if (blockedMs <= this.#thresholdMs) {
			this.#sampler?.discard();
			this.#armTick();
			return;
		}
		// Close the CPU window on every late tick.
		const cpuSample = this.#cpuNow();
		const cpuMs = cpuSample - this.#cpuBaseline;
		this.#stallEndedAt = now;
		const samples = this.#sampler?.drain();
		const block = samples?.length ? summarizeBlock(samples, blockedMs) : undefined;
		logger.warn("ui.loop-blocked", {
			blockedMs: Math.round(blockedMs),
			cpuMs: Math.round(cpuMs),
			phase: phase?.label ?? "unknown",
			...(phase ? { phaseMs: Math.round(phase.ms) } : {}),
			...(block ? { cause: block.cause, causeShare: Math.round(block.share * 100) / 100, top: block.top } : {}),
		});
		this.#armTick(cpuSample);
	}
}
