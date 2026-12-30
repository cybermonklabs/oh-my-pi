import { afterEach, expect, spyOn, test } from "bun:test";
import { LoopWatchdog, type LoopWatchdogOptions } from "@oh-my-pi/pi-tui/loop-watchdog";
import type { PauseVerdict } from "../src/loop-pause-witness";
import * as witness from "../src/loop-pause-witness";
import * as utils from "@oh-my-pi/pi-utils";
import { logger, popLoopPhase, pushLoopPhase } from "@oh-my-pi/pi-utils";

const active = new Set<LoopWatchdog>();
afterEach(() => {
	for (const wd of active) wd.stop();
	active.clear();
});

interface Timer {
	deliver: () => void;
	delay: number;
	cancelled: boolean;
	unrefed: boolean;
}

function probe(options: LoopWatchdogOptions = {}) {
	let now = 0;
	let reads = 0;
	const timers: Timer[] = [];
	const wd = new LoopWatchdog({
		now: () => {
			reads++;
			return now;
		},
		cpuNow: () => 0,
		schedule(deliver, delay) {
			const timer = { deliver, delay, cancelled: false, unrefed: false };
			timers.push(timer);
			return {
				cancel: () => {
					timer.cancelled = true;
				},
				unref: () => {
					timer.unrefed = true;
				},
			};
		},
		...options,
	});
	active.add(wd);
	return {
		wd,
		timers,
		get reads() {
			return reads;
		},
		set(time: number) {
			now = time;
		},
		tick(time: number) {
			now = time;
			timers.at(-1)!.deliver();
		},
	};
}

function capture() {
	const warnings: unknown[] = [];
	const spy = spyOn(logger, "warn").mockImplementation((event, fields) => {
		if (event === "ui.loop-blocked") warnings.push(fields);
	});
	return { warnings, spy };
}

test("every overdue callback reports even after a prior warning or a long zero-CPU wait", () => {
	const { warnings, spy } = capture();
	try {
		const p = probe({ intervalMs: 50, thresholdMs: 200 });
		p.wd.start();
		p.tick(650);
		p.tick(1_300);
		p.tick(66_300);
		expect(warnings).toMatchObject([{ blockedMs: 600 }, { blockedMs: 600 }, { blockedMs: 64_950 }]);
	} finally {
		spy.mockRestore();
	}
});

// Field report: a 274 ms warning followed by a 29 s zero-CPU freeze that logged nothing.
test("the default cadence reports a 29 s zero-CPU freeze right after a 274 ms one", () => {
	const { warnings, spy } = capture();
	try {
		const p = probe();
		p.wd.start();
		// D = 50, so the first callback at 324 overshoots by 274 and arms D' = 374.
		p.tick(324);
		p.tick(29_424);
		expect(warnings).toEqual([
			{ blockedMs: 274, cpuMs: 0, phase: "unknown", pause: "unknown" },
			{ blockedMs: 29_050, cpuMs: 0, phase: "unknown", pause: "unknown" },
		]);
	} finally {
		spy.mockRestore();
	}
});

test.each(["tick", "stop"] as const)("%s compares the unrounded overshoot with a strict threshold", path => {
	const { warnings, spy } = capture();
	try {
		for (const t of [300, 750, 750.25]) {
			const p = probe({ intervalMs: 500, thresholdMs: 250 });
			p.wd.start();
			p.set(t);
			expect(p.wd.isStalled()).toBe(t === 750.25);
			const admits = t === 750.25;
			if (path === "tick") {
				const beforeTick = warnings.length;
				p.tick(t);
				// The tick owes this warning; a stop at the same observation must not supply it.
				expect(warnings.length - beforeTick).toBe(admits ? 1 : 0);
			}
			const beforeStop = warnings.length;
			p.wd.stop();
			expect(warnings.length - beforeStop).toBe(path === "stop" && admits ? 1 : 0);
		}
		expect(warnings).toEqual([{ blockedMs: 250, cpuMs: 0, phase: "unknown", pause: "unknown" }]);
	} finally {
		spy.mockRestore();
	}
});

test("rejects invalid numbers and clamps the timer delay without losing fractional intervals", () => {
	for (const value of [0, -1, -Infinity, NaN]) {
		expect(() => probe({ intervalMs: value })).toThrow(RangeError);
		expect(() => probe({ thresholdMs: value })).toThrow(RangeError);
	}
	for (const value of [null, "50", true]) {
		expect(() => Reflect.construct(LoopWatchdog, [{ intervalMs: value }])).toThrow(RangeError);
		expect(() => Reflect.construct(LoopWatchdog, [{ thresholdMs: value }])).toThrow(RangeError);
	}
	expect(() => probe({ intervalMs: Infinity })).toThrow(RangeError);
	const fractional = probe({ intervalMs: 0.125 });
	fractional.wd.start();
	expect(fractional.timers[0]!.delay).toBe(0.125);
	const long = probe({ intervalMs: 3_000_000_000 });
	long.wd.start();
	expect(long.timers[0]!.delay).toBe(2_147_483_647);
});

test.each([251, 275, 300])("measures the full overshoot for a %d ms wait", length => {
	const { warnings, spy } = capture();
	try {
		for (const offset of [0, 10, 50]) {
			const p = probe();
			p.wd.start();
			p.tick(offset + length);
			p.wd.stop();
		}
		expect(warnings).toMatchObject([{ blockedMs: length - 50 }, { blockedMs: length - 40 }, { blockedMs: length }]);
	} finally {
		spy.mockRestore();
	}
});

test("healthy successors preserve inclusive default and explicit input grace, which restart clears", () => {
	for (const [thresholdMs, grace] of [
		[undefined, 250],
		[100, 100],
	] as const) {
		const p = probe({ thresholdMs });
		p.wd.start();
		p.set(400);
		expect(p.wd.isStalled()).toBe(true);
		p.tick(400);
		for (let t = 450; t < 400 + grace; t += 50) p.tick(t);
		p.set(400 + grace - 25);
		expect(p.wd.isStalled()).toBe(true);
		p.tick(400 + grace);
		expect(p.wd.isStalled()).toBe(true);
		p.set(401 + grace);
		expect(p.wd.isStalled()).toBe(false);
		p.tick(900);
		p.wd.stop();
		p.wd.start();
		expect(p.wd.isStalled()).toBe(false);
		p.wd.stop();
	}
});

test("an early delivery preserves deadline and phase, and replays are inert", () => {
	const { warnings, spy } = capture();
	const p = probe();
	const inert = (replay: () => void) => {
		const reads = p.reads;
		const warned = warnings.length;
		replay();
		expect(p.reads).toBe(reads);
		expect(warnings.length).toBe(warned);
	};
	try {
		p.wd.start();
		const first = p.timers[0]!;
		pushLoopPhase("render");
		try {
			p.tick(49);
			const replacement = p.timers[1]!;
			expect(replacement.delay).toBe(1);
			inert(() => first.deliver());
			p.tick(400);
			expect(warnings).toMatchObject([{ blockedMs: 350, phase: "render", phaseMs: 350 }]);
			inert(() => replacement.deliver());
			const retired = p.timers[2]!;
			p.wd.stop();
			inert(() => retired.deliver());
			expect(retired.cancelled).toBe(true);
			expect(p.timers.every(timer => timer.unrefed)).toBe(true);
		} finally {
			popLoopPhase();
		}
	} finally {
		spy.mockRestore();
	}
});

test.each([400, 800])("a re-entering tick sink stops the already armed successor at %d", stopTime => {
	const p = probe({ intervalMs: 50, thresholdMs: 200 });
	const warnings: unknown[] = [];
	const unsubscribe = logger.registerLogSink(event => {
		if (event.message !== "ui.loop-blocked") return;
		warnings.push(event.context);
		if (warnings.length === 1) {
			p.set(stopTime);
			p.wd.stop();
		}
	});
	try {
		p.wd.start();
		p.tick(400);
		expect(p.timers[1]?.cancelled).toBe(true);
		expect(warnings).toMatchObject(Array.from({ length: stopTime === 400 ? 1 : 2 }, () => ({ blockedMs: 350 })));
	} finally {
		unsubscribe();
	}
});

test("logs synchronously without heartbeat evidence and never reports a correction", () => {
	const { warnings, spy } = capture();
	try {
		for (const stopTime of [400, 800]) {
			const p = probe({ intervalMs: 50, thresholdMs: 200 });
			const before = warnings.length;
			p.wd.start();
			p.tick(400);
			expect(warnings.slice(before)).toMatchObject([{ blockedMs: 350, pause: "unknown" }]);
			p.set(stopTime);
			p.wd.stop();
			expect(warnings.length - before).toBe(stopTime === 400 ? 1 : 2);
		}
		const p = probe();
		p.wd.start();
		p.tick(400);
		const before = warnings.length;
		p.tick(650);
		p.wd.stop();
		expect(warnings).toHaveLength(before);
	} finally {
		spy.mockRestore();
	}
});

test.each([
	{ order: "finite run first", disabledFirst: false },
	{ order: "disabled run first", disabledFirst: true },
])("disabled runs never take phase ownership or retain the exit listener ($order)", async ({ disabledFirst }) => {
	await Promise.resolve();
	const { warnings, spy } = capture();
	try {
		for (const disabledStopsFirst of [false, true]) {
			const baseline = process.listenerCount("exit");
			const calls: string[] = [];
			const d = probe({
				thresholdMs: Infinity,
				cpuNow: () => {
					calls.push("cpu");
					return 0;
				},
				pauseWitness() {
					calls.push("factory");
					throw new Error("disabled factory");
				},
			});
			const f = probe();
			if (disabledFirst) {
				d.wd.start();
				expect(process.listenerCount("exit")).toBe(baseline);
				f.wd.start();
			} else {
				f.wd.start();
				d.wd.start();
			}
			expect(process.listenerCount("exit")).toBe(baseline + 1);
			d.tick(65_000);
			const reads = d.reads;
			expect(d.wd.isStalled()).toBe(false);
			expect(d.reads).toBe(reads);
			if (disabledStopsFirst) d.wd.stop();
			pushLoopPhase("owner");
			try {
				f.tick(400);
			} finally {
				popLoopPhase();
			}
			f.wd.stop();
			await Promise.resolve();
			expect(process.listenerCount("exit")).toBe(baseline);
			d.wd.stop();
			expect(calls).toEqual([]);
		}
		expect(warnings).toMatchObject(
			Array.from({ length: 2 }, () => ({ blockedMs: 350, phase: "owner", phaseMs: 350 })),
		);
	} finally {
		spy.mockRestore();
	}
});

test.each(["tick", "stop"] as const)("passes the observation into phase take on %s", mode => {
	const { warnings, spy } = capture();
	let now = 0;
	const events: unknown[] = [];
	const realTake = utils.takeLoopPhaseAttribution;
	const take = spyOn(utils, "takeLoopPhaseAttribution").mockImplementation(t => {
		events.push(["take", t]);
		return realTake(t);
	});
	let callback: () => void;
	const p = probe({
		now: () => now,
		schedule(cb, delay) {
			callback = cb;
			events.push(["schedule", delay]);
			if (now === 400) now = 420;
			return {};
		},
	});
	try {
		p.wd.start();
		pushLoopPhase("render");
		try {
			now = 400;
			if (mode === "tick") callback!();
			else p.wd.stop();
		} finally {
			popLoopPhase();
		}
		expect(events).toEqual([["schedule", 50], ...(mode === "tick" ? [["schedule", 50]] : []), ["take", 400]]);
		expect(warnings).toMatchObject([{ blockedMs: 350, phase: "render", phaseMs: 350 }]);
	} finally {
		take.mockRestore();
		spy.mockRestore();
	}
});

test("scheduling subtracts elapsed hook time and a non-owner advances its own deadline", () => {
	const { warnings, spy } = capture();
	let now = 0;
	const p = probe({
		now: () => now,
		cpuNow: () => {
			now += 20;
			return 0;
		},
	});
	const newer = probe({ intervalMs: 10_000 });
	try {
		p.wd.start();
		expect(p.timers[0]!.delay).toBe(30);
		newer.wd.start();
		for (const t of [400, 800]) {
			now = t;
			p.timers.at(-1)!.deliver();
		}
		expect(p.timers.map(timer => timer.delay)).toEqual([30, 50, 50]);
		expect(warnings).toMatchObject([
			{ blockedMs: 350, phase: "unknown" },
			{ blockedMs: 350, phase: "unknown" },
		]);
	} finally {
		spy.mockRestore();
	}
});

test("final-stop sink sees a retired run and can restart once without reviving its old timer", () => {
	const p = probe();
	let count = 0;
	const unsubscribe = logger.registerLogSink(event => {
		if (event.message !== "ui.loop-blocked") return;
		count++;
		if (count > 1) return;
		p.wd.stop();
		p.wd.start();
	});
	try {
		p.wd.start();
		const old = p.timers[0]!;
		p.set(400);
		p.wd.stop();
		expect(count).toBe(1);
		expect(old.cancelled).toBe(true);
		const reads = p.reads;
		old.deliver();
		expect(p.reads).toBe(reads);
		expect(p.timers).toHaveLength(2);
		p.tick(800);
		expect(count).toBe(2);
	} finally {
		unsubscribe();
	}
});

test.each(["stop", "return", "throw", "throw-current"] as const)(
	"factory %s preserves run and lease identity",
	mode => {
		const { warnings, spy } = capture();
		const calls: string[] = [];
		let starts = 0;
		const makeLease = (name: string) => ({
			classifyTick(): PauseVerdict {
				calls.push(`tick ${name}`);
				return {};
			},
			classifySnapshot(): PauseVerdict {
				calls.push(`snapshot ${name}`);
				return {};
			},
			release() {
				calls.push(`release ${name}`);
			},
		});
		const p = probe({
			pauseWitness() {
				calls.push("factory");
				if (++starts > 1) return makeLease("new");
				if (mode !== "throw-current") p.wd.stop();
				if (mode === "throw" || mode === "return") p.wd.start();
				if (mode === "throw" || mode === "throw-current") throw new Error("factory fault");
				return makeLease("old");
			},
		});
		try {
			p.wd.start();
			expect(calls.slice(0, 1)).toEqual(["factory"]);
			expect(p.timers[0]!.cancelled).toBe(mode !== "throw-current");
			const reads = p.reads;
			if (mode !== "throw-current") {
				p.timers[0]!.deliver();
				expect(p.reads).toBe(reads);
			}
			p.set(400);
			p.wd.stop();
			expect(calls.filter(call => call.startsWith("release"))).toEqual(
				mode === "return"
					? ["release old", "release new"]
					: mode === "stop"
						? ["release old"]
						: mode === "throw"
							? ["release new"]
							: [],
			);
			expect(p.timers.filter(timer => timer.cancelled)).toHaveLength(mode === "return" || mode === "throw" ? 2 : 1);
			if (mode === "stop") expect(warnings).toEqual([]);
			else if (mode === "throw-current") expect(warnings).toMatchObject([{ blockedMs: 350, pause: "unknown" }]);
			else {
				expect(warnings).toMatchObject([{ blockedMs: 350 }]);
				expect(warnings[0]).not.toHaveProperty("pause");
				expect(calls).toContain("snapshot new");
			}
		} finally {
			spy.mockRestore();
		}
	},
);

test.each(["unknown", "possible", "plain", "fault"] as const)(
	"routes only admitted tick and stop to their lease methods (%s)",
	outcome => {
		const { warnings, spy } = capture();
		const calls: unknown[] = [];
		let verdict: PauseVerdict =
			outcome === "possible"
				? { pause: "possible", possiblePauseMs: 49 }
				: outcome === "plain"
					? {}
					: { pause: "unknown" };
		const p = probe({
			intervalMs: 150,
			pauseWitness: () => ({
				classifyTick(d, t, next) {
					calls.push(["tick", d, t, next]);
					if (outcome === "fault") throw new Error("classifier fault");
					return verdict;
				},
				classifySnapshot(d, t) {
					calls.push(["snapshot", d, t]);
					return outcome === "plain" ? {} : { pause: "possible", possiblePauseMs: 0 };
				},
				release() {
					calls.push("release");
				},
			}),
		});
		try {
			p.wd.start();
			p.tick(100);
			p.set(650);
			expect(p.wd.isStalled()).toBe(true);
			expect(calls).toEqual([]);
			p.tick(650);
			expect(p.wd.isStalled()).toBe(true);
			expect(warnings).toEqual([{ blockedMs: 500, cpuMs: 0, phase: "unknown", ...verdict }]);
			verdict = { pause: "possible", possiblePauseMs: 300 };
			p.tick(900);
			expect(warnings).toHaveLength(1);
			p.set(1_600);
			p.wd.stop();
			expect(calls).toEqual([["tick", 150, 650, 800], ["snapshot", 1_050, 1_600], "release"]);
			expect(warnings[1]).toHaveProperty("blockedMs", 550);
			if (outcome === "plain") {
				expect(warnings[1]).not.toHaveProperty("pause");
				expect(warnings[1]).not.toHaveProperty("possiblePauseMs");
			} else {
				expect(warnings[1]).toMatchObject({ pause: "possible", possiblePauseMs: 0 });
			}
		} finally {
			spy.mockRestore();
		}
	},
);

test("injected clocks and explicit null do not acquire production leases", () => {
	const factory = spyOn(witness, "productionPauseWitness").mockImplementation(() => ({
		classifySnapshot: () => ({}),
		classifyTick: () => ({}),
		release() {},
	}));
	try {
		for (const options of [{}, { now: undefined, pauseWitness: null }, { now: undefined }] as const) {
			const p = probe(options);
			p.wd.start();
			p.wd.stop();
		}
		expect(factory).toHaveBeenCalledTimes(1);
	} finally {
		factory.mockRestore();
	}
});

test("passes the exact successor deadline and the injected clock to the lease", () => {
	let now = 0;
	let callback: () => void;
	const calls: unknown[] = [];
	const p = probe({
		intervalMs: 1,
		thresholdMs: 0.25,
		now: () => now,
		schedule(cb) {
			callback = cb;
			if (now === 1.5) now = 2.3125;
			return {};
		},
		pauseWitness: ({ intervalMs, thresholdMs, now: read }) => {
			calls.push([intervalMs, thresholdMs, read()]);
			return {
				classifyTick(d, t, next) {
					calls.push([d, t, next, read()]);
					return { pause: "unknown" };
				},
				classifySnapshot() {
					throw new Error("healthy stop must not classify");
				},
				release() {
					calls.push("release");
				},
			};
		},
	});
	p.wd.start();
	now = 1.5;
	callback!();
	p.wd.stop();
	expect(calls).toEqual([[1, 0.25, 0], [1, 1.5, 2.5, 2.3125], "release"]);
});

test("stopping a non-owner leaves the surviving render window open", () => {
	const { warnings, spy } = capture();
	const a = probe({ intervalMs: 1_000 });
	const b = probe();
	try {
		a.wd.start();
		b.wd.start();
		b.set(50);
		pushLoopPhase("render");
		try {
			a.set(390);
			b.set(390);
			a.wd.stop();
			b.tick(400);
		} finally {
			popLoopPhase();
		}
		expect(warnings).toMatchObject([{ blockedMs: 350, phase: "render", phaseMs: 350 }]);
	} finally {
		spy.mockRestore();
	}
});

test.each(["unref", "cancel", "take", "reset", "disarm", "cpu", "classify", "release"] as const)(
	"%s failure leaves a full warning and permits normal retirement",
	fault => {
		const boom = () => {
			throw new Error(`fault in ${fault}`);
		};
		const extra = { release: 0, cancel: 0 };
		const restore: Array<() => void> = [];
		const { warnings, spy } = capture();
		if (fault === "take") {
			const take = spyOn(utils, "takeLoopPhaseAttribution").mockImplementationOnce(boom);
			restore.push(() => take.mockRestore());
		}
		if (fault === "reset" || fault === "disarm") {
			const actual = utils.resetLoopPhaseWindow;
			const reset = spyOn(utils, "resetLoopPhaseWindow").mockImplementation((start, now) => {
				if ((fault === "reset") === (start !== undefined)) boom();
				actual(start, now);
			});
			restore.push(() => reset.mockRestore());
		}
		let now = 0;
		let callback: () => void;
		const p = probe({
			now: () => now,
			schedule(cb) {
				callback = cb;
				return {
					unref() {
						if (fault === "unref") boom();
					},
					cancel() {
						extra.cancel++;
						if (fault === "cancel") boom();
					},
				};
			},
			cpuNow() {
				if (fault === "cpu") boom();
				return 1;
			},
			pauseWitness: () => ({
				classifyTick() {
					if (fault === "classify") boom();
					return { pause: "possible", possiblePauseMs: 1 };
				},
				classifySnapshot() {
					if (fault === "classify") boom();
					return { pause: "possible", possiblePauseMs: 1 };
				},
				release() {
					extra.release++;
					if (fault === "release") boom();
				},
			}),
		});
		try {
			p.wd.start();
			pushLoopPhase("render");
			try {
				now = 400;
				callback!();
				now = 800;
				p.wd.stop();
				p.wd.stop();
			} finally {
				popLoopPhase();
			}
			expect(warnings).toMatchObject([
				{ blockedMs: 350, pause: fault === "classify" ? "unknown" : "possible" },
				{ blockedMs: 350, pause: fault === "classify" ? "unknown" : "possible" },
			]);
			expect(extra).toEqual({ release: 1, cancel: 1 });
			if (fault === "cpu") expect(warnings[0]).not.toHaveProperty("cpuMs");
			if (fault === "take" || fault === "reset") expect(warnings[0]).not.toHaveProperty("phaseMs");
			expect(p.wd.isStalled()).toBe(false);
		} finally {
			for (const fn of restore) fn();
			utils.resetLoopPhaseWindow();
			spy.mockRestore();
		}
	},
);

test("captures each fully owned gap across a promotion before the incoming deadline", () => {
	const { warnings, spy } = capture();
	const a = probe({ intervalMs: 1_000 });
	const b = probe();
	try {
		a.wd.start();
		b.wd.start();
		pushLoopPhase("render");
		try {
			a.set(400);
			b.set(400);
			b.wd.stop();
			a.tick(1_400);
		} finally {
			popLoopPhase();
		}
		expect(warnings).toMatchObject([
			{ blockedMs: 350, phase: "render", phaseMs: 350 },
			{ blockedMs: 400, phase: "render", phaseMs: 400 },
		]);
	} finally {
		spy.mockRestore();
	}
});

test("a late promotion, a non-owner tick under a newer run, then promotion before A's next deadline", () => {
	const { warnings, spy } = capture();
	const a = probe();
	const b = probe({ intervalMs: 1_000 });
	const c = probe({ intervalMs: 1_000 });
	const at = (time: number) => {
		for (const p of [a, b, c]) p.set(time);
	};
	try {
		a.wd.start();
		b.wd.start();
		// Late promotion: A's deadline 50 passed before B's stop handed it the window.
		at(390);
		b.wd.stop();
		a.tick(400);
		// A newer run takes the window, and A advances from deadline 450 as a non-owner.
		at(410);
		c.wd.start();
		at(700);
		a.tick(700);
		// C stops before A's next deadline 750, so A arms that window and owns the whole next gap.
		at(720);
		c.wd.stop();
		pushLoopPhase("render");
		try {
			a.tick(1_100);
		} finally {
			popLoopPhase();
		}
		expect(warnings).toMatchObject([
			{ blockedMs: 350, phase: "unknown" },
			{ blockedMs: 250, phase: "unknown" },
			{ blockedMs: 350, phase: "render", phaseMs: 350 },
		]);
		expect(warnings[0]).not.toHaveProperty("phaseMs");
		expect(warnings[1]).not.toHaveProperty("phaseMs");
	} finally {
		spy.mockRestore();
	}
});

test.each([
	{ baseline: NaN, final: 10, expected: undefined },
	{ baseline: 10, final: Infinity, expected: undefined },
	{ baseline: 10, final: 5, expected: undefined },
	{ baseline: 10, final: 13.6, expected: 4 },
])("includes CPU context only for a valid nonnegative delta ($baseline to $final)", ({ baseline, final, expected }) => {
	const { warnings, spy } = capture();
	let cpu = baseline;
	const p = probe({ cpuNow: () => cpu });
	try {
		p.wd.start();
		cpu = final;
		p.set(400);
		p.wd.stop();
		expect(warnings).toMatchObject([{ blockedMs: 350 }]);
		if (expected === undefined) expect(warnings[0]).not.toHaveProperty("cpuMs");
		else expect(warnings[0]).toHaveProperty("cpuMs", expected);
	} finally {
		spy.mockRestore();
	}
});
