import { performance } from "node:perf_hooks";
import { type LoopPhaseAttribution, logger, resetLoopPhaseWindow, takeLoopPhaseAttribution } from "@oh-my-pi/pi-utils";
import { type LoopBlockedFrames, mainThreadBlockedFrames } from "./loop-blocked-frames";
import {
	type PauseVerdict,
	type PauseWitnessFactory,
	type PauseWitnessLease,
	productionPauseWitness,
} from "./loop-pause-witness";

/**
 * The clock returns finite monotonic readings. The clock and scheduler return normally, and the
 * scheduler delivers callbacks on a later turn. Timer, CPU and lease hooks run synchronously without
 * logging, exiting, re-entering the watchdog lifecycle or changing the process-wide phase
 * helper. The witness factory may re-enter the lifecycle.
 */
export interface LoopWatchdogOptions {
	/** How far ahead each probe is due, in ms. Default 50. */
	intervalMs?: number;
	/** Strict deadline overshoot required for admission, in ms. Default 200. Infinity disables admission. */
	thresholdMs?: number;
	/** Monotonic clock source. Default `performance.now`. */
	now?: () => number;
	/** Process CPU time in ms. Default `process.cpuUsage` converted to ms. */
	cpuNow?: () => number;
	/** One-shot timer source. Default `setTimeout`. */
	schedule?: (cb: () => void, ms: number) => LoopWatchdogTimer;
	/** Optional heartbeat evidence. An injected clock requires an explicit compatible factory. */
	pauseWitness?: PauseWitnessFactory | null;
	/** A probe consumer for an injected clock. Production uses the main-thread recorder. */
	frameRecorder?: Pick<LoopBlockedFrames, "observe" | "reset">;
}

interface LoopWatchdogTimer {
	unref?(): void;
	cancel?(): void;
}

interface TickTimer {
	deadline: number;
	handle?: LoopWatchdogTimer;
}

interface WatchdogRun {
	timer: TickTimer;
	stallEndedAt?: number;
	phaseDeadline?: number;
	cpuAt: number;
	cpuBaseline?: number;
	lease?: PauseWitnessLease;
}

const CPU_WINDOW_MS = 1_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

const live = new Set<LoopWatchdog>();
let finiteRuns = 0;
let phaseOwner: LoopWatchdog | undefined;
let exitListenerInstalled = false;
let exiting = false;

function guard<T>(operation: string, fn: () => T): T | undefined {
	try {
		return fn();
	} catch (error) {
		// A synchronous log sink can re-enter the lifecycle or terminate the process.
		if (!exiting)
			queueMicrotask(() => {
				if (!exiting) logger.debug("ui.loop-watchdog-hook-failed", { operation, error });
			});
		return undefined;
	}
}

function releaseLease(run: WatchdogRun): void {
	const lease = run.lease;
	run.lease = undefined;
	if (lease) guard("witness.release", () => lease.release());
}

function cancelTimer(timer: TickTimer): void {
	guard("timer.cancel", () => timer.handle?.cancel?.());
}

/**
 * By default, the watchdog schedules a probe 50 ms ahead on the runtime’s monotonic clock. It
 * emits one `ui.loop-blocked` warning for each observed timer gap whose overshoot exceeds the
 * threshold, 200 ms by default. This includes gaps observed in `stop()` and at orderly exit.
 * `blockedMs` is the full overshoot rounded to milliseconds. One gap can include several blocks.
 * `cpuMs` describes process CPU consumption and can cover other threads and time outside the gap.
 *
 * `pause: "possible"` means a recorded worker heartbeat gap longer than the threshold overlapped
 * the measured timer gap. `possiblePauseMs` is a lower bound on that overlap, rounded down.
 * Worker scheduling delays can also produce this marker. `pause: "unknown"` means evidence was
 * insufficient. With `pause` omitted, the record covered both ends and ruled out overlap with its
 * recorded stretches. A short stop inside a longer gap can leave no recorded stretch. Pause
 * evidence never deducts time from `blockedMs`.
 *
 * On Linux, the clock excludes host suspend. The watchdog measures a post-resume wait on that
 * same clock. A verified clock that advances during suspend uses the ordinary evidence rules.
 * Exit delivery depends on an enabled, working transport and an exit handler that runs to completion.
 */
export class LoopWatchdog {
	readonly #intervalMs: number;
	readonly #thresholdMs: number;
	readonly #graceMs: number;
	readonly #now: () => number;
	readonly #cpuNow: () => number;
	readonly #schedule: (cb: () => void, ms: number) => LoopWatchdogTimer;
	readonly #witnessFactory: PauseWitnessFactory | null;
	readonly #frameRecorder: Pick<LoopBlockedFrames, "observe" | "reset"> | undefined;
	#run: WatchdogRun | undefined;

	constructor(options: LoopWatchdogOptions = {}) {
		const { intervalMs = 50, thresholdMs = 200 } = options;
		this.#intervalMs = intervalMs;
		this.#thresholdMs = thresholdMs;
		this.#graceMs = options.thresholdMs ?? 250;
		if (!Number.isFinite(this.#intervalMs) || this.#intervalMs <= 0) {
			throw new RangeError("intervalMs must be finite and positive");
		}
		if (typeof thresholdMs !== "number" || !(thresholdMs > 0)) throw new RangeError("thresholdMs must be positive");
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
				return { unref: () => timer.unref(), cancel: () => clearTimeout(timer) };
			});
		this.#witnessFactory =
			options.pauseWitness !== undefined ? options.pauseWitness : options.now ? null : productionPauseWitness;
		this.#frameRecorder = options.frameRecorder ?? (options.now ? undefined : mainThreadBlockedFrames);
	}

	start(): void {
		if (this.#run || exiting) return;
		const now = this.#now();
		const timer = { deadline: now + this.#intervalMs };
		const run: WatchdogRun = { timer, cpuAt: now };
		this.#run = run;
		live.add(this);
		if (this.#thresholdMs === Infinity) {
			this.#scheduleTick(run, timer);
			return;
		}
		finiteRuns++;
		const priorOwner = phaseOwner;
		if (!exitListenerInstalled) {
			exitListenerInstalled = true;
			const registered = guard("exit.listen", () => {
				process.on("exit", LoopWatchdog.#onExit);
				return true;
			});
			// Let a later start register again rather than leave orderly-exit capture off.
			if (!registered) exitListenerInstalled = false;
			// A `newListener` observer runs inside registration and can stop or replace this run or start a newer one.
			if (this.#run !== run) return;
		}
		// A newer run started during registration keeps the phase window.
		if (phaseOwner === priorOwner) {
			phaseOwner = this;
			this.#armPhase(run);
		}
		run.cpuBaseline = this.#readCpu();
		this.#scheduleTick(run, timer);

		const factory = this.#witnessFactory;
		if (!factory) return;
		const lease = guard("witness.create", () =>
			factory({ intervalMs: this.#intervalMs, thresholdMs: this.#thresholdMs, now: this.#now }),
		);
		if (this.#run === run) run.lease = lease;
		else if (lease) guard("witness.release", () => lease.release());
	}

	stop(): void {
		const run = this.#run;
		if (!run) return;
		const finite = this.#thresholdMs !== Infinity;
		const observed = finite ? this.#now() : undefined;
		const ownsPhase = phaseOwner === this;
		this.#detach(run);
		live.delete(this);
		if (finite && --finiteRuns === 0) queueMicrotask(LoopWatchdog.#removeExitListener);

		const fields = this.#captureTerminal(run, observed, ownsPhase);
		cancelTimer(run.timer);
		releaseLease(run);
		if (ownsPhase) {
			LoopWatchdog.#promotePhase();
			if (!phaseOwner || phaseOwner.#frameRecorder !== this.#frameRecorder) this.#frameRecorder?.reset();
		}
		if (fields) logger.warn("ui.loop-blocked", fields);
	}

	/** Whether the probe is overdue or a recent admitted tick may have batched keystrokes. */
	isStalled(): boolean {
		const run = this.#run;
		if (!run || this.#thresholdMs === Infinity) return false;
		const now = this.#now();
		return (
			this.#admits(run.timer.deadline, now) ||
			(run.stallEndedAt !== undefined && now - run.stallEndedAt <= this.#graceMs)
		);
	}

	#admits(deadline: number, observed: number): boolean {
		return observed - deadline > this.#thresholdMs;
	}

	#scheduleTick(run: WatchdogRun, timer: TickTimer): void {
		const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, timer.deadline - this.#now()));
		const handle = this.#schedule(() => this.#tick(run, timer), delay);
		timer.handle = handle;
		guard("timer.unref", () => handle.unref?.());
	}

	#tick(run: WatchdogRun, timer: TickTimer): void {
		if (this.#run !== run || run.timer !== timer) return;
		const observed = this.#now();
		const { deadline } = timer;
		const early = observed < deadline;
		const nextDeadline = early ? deadline : observed + this.#intervalMs;
		const successor = { deadline: nextDeadline };
		run.timer = successor;
		this.#scheduleTick(run, successor);
		if (this.#thresholdMs === Infinity) return;
		if (early) return;

		const admitted = this.#admits(deadline, observed);
		if (admitted) run.stallEndedAt = observed;
		const phase = this.#takePhase(run, deadline, observed, phaseOwner === this);
		if (phaseOwner === this) {
			this.#frameRecorder?.observe(deadline, observed, nextDeadline, this.#thresholdMs);
			this.#armPhase(run);
		}
		if (!admitted) {
			if (observed - run.cpuAt >= CPU_WINDOW_MS) {
				run.cpuBaseline = this.#readCpu();
				run.cpuAt = observed;
			}
			return;
		}
		const fields = this.#capture(run, deadline, observed, phase, nextDeadline);
		logger.warn("ui.loop-blocked", fields);
	}

	#captureTerminal(
		run: WatchdogRun,
		observed: number | undefined,
		ownsPhase: boolean,
	): Record<string, unknown> | undefined {
		const { deadline } = run.timer;
		if (observed === undefined || !this.#admits(deadline, observed)) return undefined;
		const phase = this.#takePhase(run, deadline, observed, ownsPhase);
		return this.#capture(run, deadline, observed, phase);
	}

	#capture(
		run: WatchdogRun,
		deadline: number,
		observed: number,
		phase: LoopPhaseAttribution | undefined,
		nextDeadline?: number,
	): Record<string, unknown> {
		const blockedMs = observed - deadline;
		const cpuSample = this.#readCpu();
		const cpuMs = cpuSample !== undefined && run.cpuBaseline !== undefined ? cpuSample - run.cpuBaseline : undefined;
		if (nextDeadline !== undefined) {
			run.cpuBaseline = cpuSample;
			run.cpuAt = observed;
		}
		const lease = run.lease;
		let verdict: PauseVerdict = { pause: "unknown" };
		if (lease) {
			verdict =
				guard("witness.classify", () =>
					nextDeadline === undefined
						? lease.classifySnapshot(deadline, observed)
						: lease.classifyTick(deadline, observed, nextDeadline),
				) ?? verdict;
		}
		return {
			blockedMs: Math.round(blockedMs),
			...(cpuMs !== undefined && Number.isFinite(cpuMs) && cpuMs >= 0 ? { cpuMs: Math.round(cpuMs) } : {}),
			phase: phase?.label ?? "unknown",
			...(phase ? { phaseMs: Math.round(phase.ms) } : {}),
			...(verdict.pause === undefined ? {} : verdict),
		};
	}

	#readCpu(): number | undefined {
		const ms = guard("cpuNow", this.#cpuNow);
		return ms !== undefined && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
	}

	#armPhase(run: WatchdogRun): void {
		const { deadline } = run.timer;
		const handover = this.#now();
		run.phaseDeadline = guard("phase.reset", () => {
			resetLoopPhaseWindow(Math.max(deadline, handover), this.#now);
			return handover <= deadline ? deadline : undefined;
		});
	}

	#takePhase(
		run: WatchdogRun,
		deadline: number,
		observed: number,
		ownsPhase: boolean,
	): LoopPhaseAttribution | undefined {
		if (ownsPhase && run.phaseDeadline === deadline) {
			return guard("phase.take", () => takeLoopPhaseAttribution(observed));
		}
	}

	#detach(run: WatchdogRun): void {
		this.#run = undefined;
		run.stallEndedAt = undefined;
	}

	static #promotePhase(): void {
		phaseOwner = undefined;
		for (const watchdog of live) if (watchdog.#thresholdMs !== Infinity) phaseOwner = watchdog;
		if (phaseOwner) phaseOwner.#armPhase(phaseOwner.#run!);
		else guard("phase.disarm", () => resetLoopPhaseWindow());
	}

	static #removeExitListener(): void {
		if (finiteRuns === 0 && exitListenerInstalled) {
			process.removeListener("exit", LoopWatchdog.#onExit);
			exitListenerInstalled = false;
		}
	}

	static #onExit(): void {
		if (exiting) return;
		exiting = true;
		const owner = phaseOwner;
		const snapshots = Array.from(live)
			.reverse()
			.map(watchdog => ({
				watchdog,
				run: watchdog.#run!,
				observed: watchdog.#thresholdMs !== Infinity ? watchdog.#now() : undefined,
			}));
		for (const { watchdog, run } of snapshots) watchdog.#detach(run);
		live.clear();
		finiteRuns = 0;
		const records = snapshots.map(({ watchdog, run, observed }) =>
			watchdog.#captureTerminal(run, observed, watchdog === owner),
		);
		for (const { run } of snapshots) cancelTimer(run.timer);
		phaseOwner = undefined;
		if (owner) guard("phase.disarm", () => resetLoopPhaseWindow());
		for (const { run } of snapshots) releaseLease(run);
		for (const fields of records) if (fields) logger.warn("ui.loop-blocked", fields);
	}
}
