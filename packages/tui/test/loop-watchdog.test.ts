import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { fullGC, type HeapStats } from "bun:jsc";
import type {
	LoopBlockProfile,
	LoopProfileFrame,
	LoopProfiler,
	LoopProfileTrace,
} from "@oh-my-pi/pi-tui/loop-profiler";
import type { HeapCensusType } from "@oh-my-pi/pi-tui/heap-census";
import { LoopWatchdog, type LoopWatchdogOptions } from "@oh-my-pi/pi-tui/loop-watchdog";
import {
	currentLoopPhase,
	logger,
	popLoopPhase,
	pushLoopPhase,
	resetLoopPhaseWindow,
	takeLoopPhaseAttribution,
} from "@oh-my-pi/pi-utils";

/**
 * Contract: LoopWatchdog turns event-loop lag into exactly one
 * `logger.warn("ui.loop-blocked", { blockedMs, cpuMs, phase, phaseMs?, profile? })`
 * line per block. A tick more than `thresholdMs` past its deadline logs only on the
 * rising edge. Its phase must outweigh unlabeled time after that deadline;
 * only named phases include `phaseMs`. A block of at least `profileThresholdMs`
 * carries `profile`: the functions sampled during it, or why there are none.
 * A stopped watchdog emits nothing. The watchdog also logs `ui.heap-census`
 * lines (`logger.info`).
 *
 * Time and the timer are injected so the test drives elapsed time deterministically
 * instead of sleeping. `schedule` captures the armed callback so the test fires
 * ticks by hand; firing re-arms via schedule, so the captured callback always
 * advances to the next pending tick. Without a `profiler` or `heapCensus` option
 * the harness runs with neither, so those lines keep the shape they had before
 * profiles existed and no census runs.
 */
function harness(options: Omit<LoopWatchdogOptions, "now" | "schedule"> = {}) {
	let nowValue = 0;
	let scheduled: (() => void) | undefined;
	const now = () => nowValue;
	const schedule = (cb: () => void) => {
		scheduled = cb;
		return {};
	};
	const wd = new LoopWatchdog({ now, schedule, profiler: null, heapCensus: null, ...options });
	return {
		wd,
		setNow(value: number): void {
			nowValue = value;
		},
		fireTick(): void {
			const cb = scheduled;
			if (!cb) throw new Error("no tick was scheduled");
			cb();
		},
	};
}

function drain(): void {
	resetLoopPhaseWindow();
	while (currentLoopPhase() !== undefined) popLoopPhase();
}
beforeEach(drain);
afterEach(() => {
	vi.restoreAllMocks();
	drain();
});

describe("LoopWatchdog", () => {
	test("logs a named late-window phase with its duration and the rounded overshoot", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness();

		wd.start(); // deadline 250
		setNow(200);
		pushLoopPhase("render");
		setNow(560);
		popLoopPhase();
		fireTick();

		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy.mock.calls[0]).toEqual([
			"ui.loop-blocked",
			{ blockedMs: 310, cpuMs: expect.any(Number), phase: "render", phaseMs: 310 },
		]);
	});

	test("stays silent when a tick fires on its deadline", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness();

		wd.start(); // deadline at 250
		setNow(250); // blockedMs = 0, not a block
		fireTick();

		expect(warnSpy).not.toHaveBeenCalled();
	});

	test("dedupes a run of short blocks: two consecutive late ticks under a second log only once", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness();

		wd.start(); // deadline at 250
		setNow(250);
		pushLoopPhase("render");
		setNow(600);
		popLoopPhase();
		fireTick();
		setNow(850);
		pushLoopPhase("render");
		setNow(1200); // blockedMs = 350 again, but still blocked → no second log
		popLoopPhase();
		fireTick();

		expect(warnSpy).toHaveBeenCalledTimes(1);
	});

	test("logs a block of a second or more that follows another block with no on-time tick between", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness({ sleepMs: 120_000 });

		wd.start(); // deadline at 250
		setNow(1_950); // a 1.7 s block, logged; next deadline 2,200
		fireTick();
		setNow(34_700); // a 32.5 s block that starts before that deadline
		fireTick();

		expect(warnSpy.mock.calls).toEqual([
			["ui.loop-blocked", { blockedMs: 1_700, cpuMs: expect.any(Number), phase: "unknown" }],
			["ui.loop-blocked", { blockedMs: 32_500, cpuMs: expect.any(Number), phase: "unknown" }],
		]);
	});

	test("treats a long missed interval as system sleep, not an event-loop block", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness({ sleepMs: 5_000 });

		wd.start(); // deadline at 250
		setNow(10_250); // blockedMs = 10_000 exceeds the sleep cutoff, and no CPU was burned
		fireTick();

		expect(warnSpy).not.toHaveBeenCalled();

		setNow(10_760); // next deadline is 10_500 → a real 260ms stall still reports
		fireTick();
		expect(warnSpy).toHaveBeenCalledTimes(1);
		const [event, ctx] = warnSpy.mock.calls[0] as [string, { blockedMs: number; phase: string }];
		expect(event).toBe("ui.loop-blocked");
		expect(ctx.blockedMs).toBe(260);
	});

	test("emits nothing for a tick that fires after stop()", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness();

		wd.start(); // deadline at 250
		setNow(600); // first block logs once and re-arms a follow-up tick
		fireTick();
		expect(warnSpy).toHaveBeenCalledTimes(1);

		wd.stop();
		setNow(5000); // the already-armed follow-up tick would otherwise be a huge block
		fireTick();

		expect(warnSpy).toHaveBeenCalledTimes(1); // stop() short-circuits the stale tick
	});

	test("stopping the running watchdog disarms phase attribution", () => {
		const { wd, setNow } = harness();
		wd.start();
		wd.stop();
		setNow(250);
		pushLoopPhase("after-stop");
		setNow(600);
		popLoopPhase();
		expect(takeLoopPhaseAttribution()).toBeUndefined();
	});

	test("attributes a synchronous block whose phase was already popped before the tick", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness();

		wd.start(); // deadline 250
		// The balanced span finishes before the delayed tick runs.
		setNow(250);
		pushLoopPhase("ui.select-filter");
		setNow(600);
		popLoopPhase();
		fireTick();

		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy.mock.calls[0]![1]).toEqual({
			blockedMs: 350,
			cpuMs: expect.any(Number),
			phase: "ui.select-filter",
			phaseMs: 350,
		});
	});

	test("a restarted run's span finishing before its deadline leaves a later block unknown", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness();

		wd.start();
		wd.stop();
		pushLoopPhase("ui.transcript-retire");
		popLoopPhase();

		wd.start(); // fresh deadline 250
		pushLoopPhase("ui.select-filter");
		setNow(240);
		popLoopPhase();
		setNow(600);
		fireTick();

		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy.mock.calls[0]![1]).toEqual({
			blockedMs: 350,
			cpuMs: expect.any(Number),
			phase: "unknown",
		});
	});

	test("a restarted run attributes a fresh span covering the late window", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness();

		wd.start();
		wd.stop();
		pushLoopPhase("ui.transcript-retire");
		popLoopPhase();

		wd.start(); // fresh deadline 250
		setNow(250);
		pushLoopPhase("ui.select-filter");
		setNow(600);
		popLoopPhase();
		fireTick();

		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy.mock.calls[0]![1]).toEqual({
			blockedMs: 350,
			cpuMs: expect.any(Number),
			phase: "ui.select-filter",
			phaseMs: 350,
		});
	});

	test("does not misattribute a finished phase to a later phase-less block", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness();

		wd.start(); // deadline 250
		pushLoopPhase("ui.select-filter");
		setNow(240);
		popLoopPhase();
		setNow(250); // on-time tick consumes the window, logs nothing; re-arm 500
		fireTick();
		setNow(900); // block in the next interval with no phase active
		fireTick();

		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect((warnSpy.mock.calls[0]![1] as { phase: string }).phase).toBe("unknown");
	});

	test("re-arms after recovery: late then on-time then late logs twice", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness();

		wd.start(); // deadline 250
		setNow(250);
		pushLoopPhase("render");
		setNow(600); // block #1 (350) → logs; re-arm 850
		popLoopPhase();
		fireTick();
		setNow(850); // on-time → falling edge resets #wasBlocked; re-arm 1100
		fireTick();
		setNow(1100);
		pushLoopPhase("render");
		setNow(1450); // block #2 (350) → logs again
		popLoopPhase();
		fireTick();

		expect(warnSpy).toHaveBeenCalledTimes(2);
	});

	test("consumes different phases on deduped and recovery ticks before a phase-less block", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness();

		wd.start(); // deadline 250
		setNow(250);
		pushLoopPhase("A");
		setNow(600);
		popLoopPhase();
		fireTick(); // A logs; next deadline 850

		setNow(850);
		pushLoopPhase("B");
		setNow(1200);
		popLoopPhase();
		fireTick(); // B consumed without a warning; next deadline 1450

		setNow(1450);
		pushLoopPhase("C");
		setNow(1500);
		popLoopPhase();
		fireTick(); // recovery consumes C; next deadline 1750

		setNow(2100);
		fireTick();

		expect(warnSpy.mock.calls).toEqual([
			["ui.loop-blocked", { blockedMs: 350, cpuMs: expect.any(Number), phase: "A", phaseMs: 350 }],
			["ui.loop-blocked", { blockedMs: 350, cpuMs: expect.any(Number), phase: "unknown" }],
		]);
	});

	test("omits phaseMs when a tiny late label is outweighed by unlabeled work", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness();

		wd.start();
		setNow(599);
		pushLoopPhase("A");
		setNow(600);
		popLoopPhase();
		fireTick();

		expect(warnSpy.mock.calls).toEqual([
			["ui.loop-blocked", { blockedMs: 350, cpuMs: expect.any(Number), phase: "unknown" }],
		]);
	});

	test("stopping a watchdog that never started keeps a running watchdog's attribution", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness();
		const idle = harness().wd;

		wd.start(); // deadline 250
		idle.stop();
		setNow(250);
		pushLoopPhase("A");
		setNow(600);
		popLoopPhase();
		fireTick();

		expect(warnSpy.mock.calls).toEqual([
			["ui.loop-blocked", { blockedMs: 350, cpuMs: expect.any(Number), phase: "A", phaseMs: 350 }],
		]);
	});

	test("a pre-stop tick no-ops after start() -> stop() -> start() and arms no parallel chain", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		let nowValue = 0;
		const callbacks: Array<() => void> = [];
		const schedule = (cb: () => void) => {
			callbacks.push(cb);
			return {};
		};
		const wd = new LoopWatchdog({ now: () => nowValue, schedule });

		wd.start(); // arms callbacks[0] under generation 0
		const stale = callbacks[callbacks.length - 1]!;
		wd.stop(); // generation bumped
		wd.start(); // arms callbacks[1] under generation 1
		expect(callbacks).toHaveLength(2);

		nowValue = 5000; // the stale callback would otherwise be a huge block
		stale();

		expect(warnSpy).not.toHaveBeenCalled(); // generation mismatch short-circuits
		expect(callbacks).toHaveLength(2); // and it did NOT re-arm a parallel timer chain
	});

	test("unrefs every scheduled timer handle so the always-on probe never holds the process open", () => {
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const unref = vi.fn();
		let nowValue = 0;
		let cb: (() => void) | undefined;
		const schedule = (c: () => void) => {
			cb = c;
			return { unref };
		};
		const wd = new LoopWatchdog({ now: () => nowValue, schedule });

		wd.start();
		expect(unref).toHaveBeenCalledTimes(1); // armed on start
		nowValue = 600;
		cb?.(); // late tick logs and re-arms
		expect(unref).toHaveBeenCalledTimes(2); // the re-armed handle is unref'd too
	});

	test("stop() cancels the armed timer handle so no stale tick is left pending", () => {
		const cancel = vi.fn();
		const schedule = (_cb: () => void) => ({ cancel });
		const wd = new LoopWatchdog({ now: () => 0, schedule });

		wd.start(); // arms a handle exposing cancel()
		wd.stop();

		expect(cancel).toHaveBeenCalledTimes(1);
	});

	test("isStalled() reports a block while the tick is overdue and for thresholdMs after it runs late", () => {
		// StdinBuffer asks this when an unmarked multiline burst arrives: during
		// or right after a block it is batched typing (Enter must submit), on a
		// responsive loop an input-method commit (one paste). Both orders in which
		// a resumed loop runs the late tick and the stdin read must see the block.
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness(); // intervalMs=250, thresholdMs=250

		wd.start(); // deadline 250
		setNow(400); // 150ms overdue: a busy frame, not a stall
		expect(wd.isStalled()).toBe(false);
		setNow(560); // 310ms overdue and the tick has not run yet: blocked now
		expect(wd.isStalled()).toBe(true);

		fireTick(); // the late tick ends the block at 560 and re-arms for 810
		setNow(800); // 240ms after the block ended
		expect(wd.isStalled()).toBe(true);
		setNow(811); // past the grace window, next tick barely due
		expect(wd.isStalled()).toBe(false);

		wd.stop();
		setNow(5_000); // a stopped watchdog's stale deadline is not a stall
		expect(wd.isStalled()).toBe(false);
	});
});

/**
 * A long overshoot is classified by CPU time, not by duration. System sleep and
 * a CPU-bound wedge both produce an arbitrarily large gap, so duration alone
 * cannot separate them — and suppressing on duration discards exactly the worst
 * stalls. Issue #5372 reported an 82,391ms block that older builds logged and
 * current builds drop silently.
 */
describe("LoopWatchdog long-block classification", () => {
	function cpuHarness(options: Partial<{ intervalMs: number; thresholdMs: number; sleepMs: number }> = {}) {
		let nowValue = 0;
		let cpuValue = 0;
		let scheduled: (() => void) | undefined;
		const wd = new LoopWatchdog({
			now: () => nowValue,
			cpuNow: () => cpuValue,
			schedule: (cb: () => void) => {
				scheduled = cb;
				return {};
			},
			profiler: null,
			heapCensus: null,
			...options,
		});
		return {
			wd,
			set(now: number, cpu: number): void {
				nowValue = now;
				cpuValue = cpu;
			},
			fireTick(): void {
				const cb = scheduled;
				if (!cb) throw new Error("no tick was scheduled");
				cb();
			},
		};
	}

	test("reports a CPU-bound wedge longer than sleepMs instead of discarding it", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const h = cpuHarness();

		h.wd.start(); // deadline 250, cpu baseline 0
		// 82,391ms of wall clock, essentially all of it burned on a core.
		h.set(82_641, 82_000);
		h.fireTick();

		expect(warnSpy).toHaveBeenCalledTimes(1);
		const ctx = warnSpy.mock.calls[0]![1] as { blockedMs: number; cpuMs: number };
		expect(ctx.blockedMs).toBe(82_391);
		expect(ctx.cpuMs).toBeGreaterThan(80_000);
	});

	test("still suppresses a suspend/resume gap of the same duration", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const h = cpuHarness();

		h.wd.start();
		// Same wall gap, but the process was suspended: no CPU consumed.
		h.set(82_641, 3);
		h.fireTick();

		expect(warnSpy).not.toHaveBeenCalled();
	});

	test("reports a long CPU-bound block when the process is CPU throttled", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const h = cpuHarness();

		h.wd.start();
		// Ten percent CPU is still real work, not suspension.
		h.set(82_641, 8_200);
		h.fireTick();

		expect(warnSpy).toHaveBeenCalledTimes(1);
	});

	test("isStalled() does not report a suspend/resume gap as a stall", () => {
		// A laptop waking from sleep is not batched typing: input read before or
		// after the resumed tick must still classify as a responsive loop.
		const h = cpuHarness();

		h.wd.start();
		h.set(82_641, 3); // same gap as a wedge, but no CPU consumed
		expect(h.wd.isStalled()).toBe(false);
		h.fireTick();
		expect(h.wd.isStalled()).toBe(false);
	});
});

/**
 * A long block's `profile`. In the deterministic rows a fake sampler stands in
 * for JavaScriptCore's: `sample(count, ...frames)` records `count` samples of
 * one stack (innermost frame first) for the next drain, and records nothing
 * until the watchdog starts it, as the real sampler does.
 */
describe("LoopWatchdog block profiles", () => {
	const APP = "/repo/src/app.ts";
	const frame = (name: string, line: number): LoopProfileFrame => ({ name, line, sourceURL: APP });

	function fakeProfiler() {
		let pending: LoopProfileTrace[] = [];
		let starts = 0;
		let held = false;
		const profiler: LoopProfiler = {
			start: () => {
				starts++;
			},
			drain: () => {
				if (held) return undefined;
				const traces = pending;
				pending = [];
				return { intervalMs: 10, traces };
			},
		};
		return {
			profiler,
			starts: () => starts,
			hold: () => {
				held = true;
			},
			sample(count: number, ...frames: LoopProfileFrame[]): void {
				if (starts === 0) return;
				for (let i = 0; i < count; i++) pending.push({ frames });
			},
		};
	}

	test("the first long block arms the sampler and says so; the next names the functions sampled during it", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const fake = fakeProfiler();
		const { wd, setNow, fireTick } = harness({ profiler: fake.profiler });

		wd.start(); // deadline 250
		fake.sample(50, frame("beforeArming", 1)); // the sampler is off: nothing recorded
		setNow(2_750); // a 2.5 s block arms the sampler; next deadline 3,000
		fireTick();
		expect(fake.starts()).toBe(1);

		const onTick = frame("onTick", 7);
		fake.sample(60, frame("parseRows", 12), frame("render", 40), onTick);
		fake.sample(25, frame("parseRows", 13), frame("render", 40), onTick);
		fake.sample(15, frame("", 88), frame("render", 41), onTick);
		// A native leaf (no source, no line) under a recursive render: render counts once per sample.
		fake.sample(5, { name: "now", line: 4294967295 }, frame("render", 50), frame("render", 40), onTick);
		setNow(6_000); // a 3 s block
		fireTick();

		expect(warnSpy.mock.calls).toEqual([
			[
				"ui.loop-blocked",
				{
					blockedMs: 2_500,
					cpuMs: expect.any(Number),
					phase: "unknown",
					profile: expect.stringMatching(/^not armed/),
				},
			],
			[
				"ui.loop-blocked",
				{
					blockedMs: 3_000,
					cpuMs: expect.any(Number),
					phase: "unknown",
					profile: {
						samples: 105,
						intervalMs: 10,
						leaf: [
							{ fn: "parseRows", url: APP, line: 12, samples: 85 },
							{ fn: "(anonymous)", url: APP, line: 88, samples: 15 },
							{ fn: "now", samples: 5 },
						],
						// render and onTick are on every stack; render, nearer the leaf, comes first.
						inclusive: [
							{ fn: "render", url: APP, line: 40, samples: 105 },
							{ fn: "onTick", url: APP, line: 7, samples: 105 },
							{ fn: "parseRows", url: APP, line: 12, samples: 85 },
							{ fn: "(anonymous)", url: APP, line: 88, samples: 15 },
							{ fn: "now", samples: 5 },
						],
					},
				},
			],
		]);
	});

	test("after arming, a short block keeps its old line, and a block's profile holds no sample from before its interval", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const fake = fakeProfiler();
		const { wd, setNow, fireTick } = harness({ profiler: fake.profiler });

		wd.start();
		setNow(2_750); // arms; next deadline 3,000
		fireTick();
		fake.sample(40, frame("beforeOnTimeTick", 1));
		setNow(3_000); // on time: drained and dropped; next deadline 3,250
		fireTick();
		fake.sample(30, frame("shortBlockWork", 2));
		setNow(3_650); // a 400 ms block: drained and dropped; next deadline 3,900
		fireTick();
		fake.sample(70, frame("longBlockWork", 3));
		setNow(6_400); // a 2.5 s block
		fireTick();

		const longBlockWork = { fn: "longBlockWork", url: APP, line: 3, samples: 70 };
		expect(warnSpy.mock.calls.slice(1)).toEqual([
			["ui.loop-blocked", { blockedMs: 400, cpuMs: expect.any(Number), phase: "unknown" }],
			[
				"ui.loop-blocked",
				{
					blockedMs: 2_500,
					cpuMs: expect.any(Number),
					phase: "unknown",
					profile: { samples: 70, intervalMs: 10, leaf: [longBlockWork], inclusive: [longBlockWork] },
				},
			],
		]);
	});

	test("logs at most one profile per cooldown; a long block inside it says rate-limited", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const fake = fakeProfiler();
		const { wd, setNow, fireTick } = harness({ profiler: fake.profiler, profileCooldownMs: 30_000 });

		wd.start();
		setNow(2_750); // arms; next deadline 3,000
		fireTick();
		fake.sample(10, frame("first", 1));
		setNow(6_000); // profiled at 6,000; next deadline 6,250
		fireTick();
		fake.sample(10, frame("second", 2));
		setNow(9_250); // 3.25 s after that profile: rate-limited, its samples dropped; next deadline 9,500
		fireTick();
		fake.sample(10, frame("third", 3));
		setNow(36_500); // 30.5 s after that profile
		fireTick();

		const profiles = warnSpy.mock.calls.map(([, ctx]) => ctx?.profile);
		expect(profiles.slice(1)).toEqual([
			expect.objectContaining({ leaf: [{ fn: "first", url: APP, line: 1, samples: 10 }] }),
			expect.stringMatching(/^rate-limited/),
			expect.objectContaining({ leaf: [{ fn: "third", url: APP, line: 3, samples: 10 }] }),
		]);
	});

	test("a long block the sampler gave nothing for says UNKNOWN and why, never an empty profile", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const fake = fakeProfiler();
		const { wd, setNow, fireTick } = harness({ profiler: fake.profiler });

		wd.start();
		setNow(2_750); // arms; next deadline 3,000
		fireTick();
		setNow(6_000); // nothing sampled; next deadline 6,250
		fireTick();
		fake.hold(); // as during a node:inspector CPU profile
		fake.sample(10, frame("duringHold", 1));
		setNow(9_250);
		fireTick();

		const profiles = warnSpy.mock.calls.map(([, ctx]) => ctx?.profile);
		expect(profiles.slice(1)).toEqual([
			expect.stringMatching(/^UNKNOWN: no samples drained/),
			expect.stringMatching(/^UNKNOWN: .*held/),
		]);
	});
});

/** A named busy loop for JavaScriptCore's sampler to find. */
function loopBlockProfilerBusyTarget(ms: number): number {
	const end = performance.now() + ms;
	let acc = 0;
	while (performance.now() < end) {
		for (let i = 0; i < 10_000; i++) acc = (acc + i * 7) % 1_000_003;
	}
	return acc;
}

function loopBlockProfilerArmingBlock(ms: number): number {
	const end = performance.now() + ms;
	let acc = 0;
	while (performance.now() < end) {
		for (let i = 0; i < 10_000; i++) acc = (acc + i * 3) % 1_000_003;
	}
	return acc;
}

/**
 * Real timers are the subject here, so this polls for the watchdog's own late
 * tick instead of driving time, bounded so a missing line fails the test.
 */
async function until(condition: () => boolean, what: string): Promise<void> {
	const deadline = performance.now() + 5_000;
	while (!condition()) {
		if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(20);
	}
}

describe("LoopWatchdog with JavaScriptCore's sampler", () => {
	// Real timers, clock and sampler: the profile must come from bun:jsc, of a block the loop really had.
	test("names the function that ran during a long block", async () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const lines = () => warnSpy.mock.calls.filter(([event]) => event === "ui.loop-blocked").map(([, ctx]) => ctx);
		const wd = new LoopWatchdog({ profileThresholdMs: 1_000, heapCensus: null });

		wd.start();
		try {
			loopBlockProfilerArmingBlock(1_500); // the first tick runs about 1.25 s late and arms the sampler
			await until(() => lines().length >= 1, "the arming line");
			loopBlockProfilerBusyTarget(2_500);
			await until(() => lines().length >= 2, "the profiled line");
		} finally {
			wd.stop();
		}

		const [armed, profiled] = lines();
		expect(armed?.profile).toEqual(expect.stringMatching(/^not armed/));
		// A copy: bun's toMatchObject replaces the values it matched in the object it checks with its matchers.
		expect(structuredClone(profiled)).toMatchObject({
			profile: {
				leaf: expect.arrayContaining([expect.objectContaining({ fn: "loopBlockProfilerBusyTarget" })]),
				inclusive: expect.arrayContaining([
					expect.objectContaining({
						fn: "loopBlockProfilerBusyTarget",
						url: expect.stringContaining("loop-watchdog.test"),
					}),
				]),
			},
		});
		// The toMatchObject above checked this shape.
		const profile = profiled?.profile as LoopBlockProfile;
		const target = profile.inclusive.find(entry => entry.fn === "loopBlockProfilerBusyTarget")!;
		// The block is most of what its late tick drained.
		expect(target.samples * 2).toBeGreaterThanOrEqual(profile.samples);
	});
});

/**
 * The `ui.heap-census` line. A fake `heapStats` drives the deterministic rows;
 * the last row reads the real heap.
 */
describe("LoopWatchdog heap census", () => {
	function stats(objectTypeCounts: Record<string, number>, heapSize: number): HeapStats {
		const objectCount = Object.values(objectTypeCounts).reduce((total, count) => total + count, 0);
		return {
			heapSize,
			heapCapacity: heapSize * 2,
			extraMemorySize: heapSize / 10,
			objectCount,
			protectedObjectCount: 0,
			globalObjectCount: 1,
			protectedGlobalObjectCount: 0,
			objectTypeCounts,
			protectedObjectTypeCounts: {},
		};
	}

	function censusLines(infoSpy: { mock: { calls: Array<[string, Record<string, unknown>?]> } }) {
		return infoSpy.mock.calls.filter(([event]) => event === "ui.heap-census").map(([, ctx]) => ctx);
	}

	test("the first census says its deltas are a baseline; the next gives each type's change, the 20 most common and the largest growers", () => {
		const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});
		// 25 types, t01 the most common: only the 20 most common are listed.
		const first: Record<string, number> = {};
		for (let i = 1; i <= 25; i++) first[`t${String(i).padStart(2, "0")}`] = 2_600 - i * 100;
		const second = { ...first, t01: first.t01! + 10, t25: first.t25! + 5_000, fresh: 30 };
		const readings = [stats(first, 1_000_000), stats(second, 1_500_000)];
		let rss = 50_000_000;
		const { wd, setNow, fireTick } = harness({
			heapCensus: { intervalMs: 1_000, heapStats: () => readings.shift()!, rss: () => rss },
		});

		wd.start();
		setNow(250); // first tick: the baseline census
		fireTick();
		rss = 80_000_000;
		for (let now = 500; now <= 1_250; now += 250) {
			setNow(now); // on time; the census at 1,250 is 1,000 ms after the first
			fireTick();
		}

		const [baseline, next] = censusLines(infoSpy);
		expect(censusLines(infoSpy)).toHaveLength(2);
		expect(baseline).toMatchObject({
			reason: "start",
			heapSize: 1_000_000,
			heapSizeDelta: "baseline",
			objectCountDelta: "baseline",
			rss: 50_000_000,
			rssDelta: "baseline",
			grew: "baseline",
		});
		expect((baseline?.types as HeapCensusType[]).slice(0, 2)).toEqual([
			{ type: "t01", count: 2_500, delta: "baseline" },
			{ type: "t02", count: 2_400, delta: "baseline" },
		]);
		expect(baseline?.types).toHaveLength(20);
		expect(next).toMatchObject({
			reason: "interval",
			heapSize: 1_500_000,
			heapSizeDelta: 500_000,
			objectCountDelta: 5_040,
			rssDelta: 30_000_000,
			grew: [
				{ type: "t25", count: 5_100, delta: 5_000 },
				{ type: "fresh", count: 30, delta: 30 },
				{ type: "t01", count: 2_510, delta: 10 },
			],
		});
		expect((next?.types as HeapCensusType[]).slice(0, 3)).toEqual([
			{ type: "t25", count: 5_100, delta: 5_000 },
			{ type: "t01", count: 2_510, delta: 10 },
			{ type: "t02", count: 2_400, delta: 0 },
		]);
	});

	test("a long block takes a census only once its cooldown has passed since the last census", () => {
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness({
			sleepMs: 120_000,
			heapCensus: { intervalMs: 600_000, blockCooldownMs: 60_000, heapStats: () => stats({ Object: 1 }, 1) },
		});

		wd.start();
		setNow(250); // the baseline census
		fireTick();
		setNow(3_000); // a 2.5 s block, 2.75 s after that census: none
		fireTick();
		setNow(3_250); // on time
		fireTick();
		setNow(4_000); // a 500 ms block, under the profile threshold: none
		fireTick();
		setNow(4_250); // on time
		fireTick();
		setNow(66_000); // a 61.5 s block, 65.75 s after the last census: one
		fireTick();
		setNow(69_000); // a 2.75 s block, 3 s after that census: none
		fireTick();

		expect(censusLines(infoSpy).map(line => line?.reason)).toEqual(["start", "loop-block"]);
	});

	test("a heap that reports no type counts says UNKNOWN, never an empty list", () => {
		const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness({ heapCensus: { intervalMs: 250, heapStats: () => stats({}, 1) } });

		wd.start();
		setNow(250);
		fireTick();
		setNow(500);
		fireTick();

		expect(censusLines(infoSpy).map(line => [line?.types, line?.grew])).toEqual([
			["UNKNOWN: no type counts", "UNKNOWN: no type counts"],
			["UNKNOWN: no type counts", "UNKNOWN: no type counts"],
		]);
	});

	class HeapCensusGrowthProbe {
		constructor(readonly index: number) {}
	}

	test("50,000 new instances of a class show as +50,000 Object in the next census: heapStats() counts by cell type, not by class", () => {
		const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});
		const { wd, setNow, fireTick } = harness({ heapCensus: { intervalMs: 250 } }); // the real heapStats()

		fullGC(); // so the baseline holds no garbage that a collection between the censuses would subtract
		wd.start();
		setNow(250); // the baseline census
		fireTick();
		const kept = Array.from({ length: 50_000 }, (_, index) => new HeapCensusGrowthProbe(index));
		fullGC(); // and none in the next: what grew is what is kept
		setNow(500); // the next census
		fireTick();
		wd.stop();

		const lines = censusLines(infoSpy);
		expect(lines).toHaveLength(2);
		const grew = lines[1]?.grew;
		const objectGrowth = Array.isArray(grew)
			? (grew as HeapCensusType[]).find(entry => entry.type === "Object")
			: undefined;
		expect(objectGrowth?.delta).toBeGreaterThanOrEqual(50_000);
		expect(kept).toHaveLength(50_000);
	});
});
