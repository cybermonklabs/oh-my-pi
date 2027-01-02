import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import {
	createJscLoopSampler,
	type LoopBlockSummary,
	type LoopSample,
	type LoopSampleFrame,
	type LoopSampler,
	summarizeBlock,
} from "@oh-my-pi/pi-tui/diag/loop-sampler";
import { LoopWatchdog, type LoopWatchdogOptions } from "@oh-my-pi/pi-tui/diag/loop-watchdog";
import {
	currentLoopPhase,
	logger,
	popLoopPhase,
	pushLoopPhase,
	resetLoopPhaseWindow,
	takeLoopPhaseAttribution,
	TempDir,
} from "@oh-my-pi/pi-utils";
import { loadRecordInDelegateProbe } from "./fixtures/loop-delegate";

function harness(options: LoopWatchdogOptions = {}) {
	let now = 0;
	let cpu = 0;
	const timers: Array<() => void> = [];
	const handle = { cancel: vi.fn(), unref: vi.fn() };
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const wd = new LoopWatchdog({
		now: () => now,
		cpuNow: () => cpu,
		sampler: null,
		schedule: cb => {
			timers.push(cb);
			return handle;
		},
		...options,
	});
	return {
		wd,
		timers,
		handle,
		warn,
		setNow(value: number, cpuMs = 0) {
			now = value;
			cpu = cpuMs;
		},
		span(phase: string, from: number, to: number) {
			now = from;
			pushLoopPhase(phase);
			now = to;
			popLoopPhase();
		},
		tick(value: number) {
			now = value;
			timers.at(-1)!();
		},
	};
}

function warning(blockedMs: number, phase = "unknown", extra: object = {}): [string, Record<string, unknown>] {
	return ["ui.loop-blocked", { blockedMs, cpuMs: expect.any(Number), phase, ...extra }];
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
	test("logs every late tick with the post-deadline portion of its completed phase", () => {
		const h = harness();
		h.wd.start();
		h.tick(250);
		h.span("render", 470, 810);
		h.tick(810);
		h.span("again", 1060, 1370);
		h.tick(1370);
		h.span("recovery", 1620, 1670);
		h.tick(1670);
		h.tick(2230);
		expect(h.warn.mock.calls).toEqual([
			warning(310, "render", { phaseMs: 310 }),
			warning(310, "again", { phaseMs: 310 }),
			warning(310),
		]);
	});

	test.each([
		[0, 240, "unknown", {}],
		[250, 600, "render", { phaseMs: 350 }],
		[599, 600, "unknown", {}],
	] as const)("attributes only a dominant post-deadline phase after restart (%s–%s)", (from, to, phase, extra) => {
		const h = harness();
		h.wd.start();
		h.wd.stop();
		h.span("stopped", 0, 0);
		expect(takeLoopPhaseAttribution()).toBeUndefined();
		h.wd.start();
		h.span("render", from, to);
		h.tick(600);
		expect(h.warn.mock.calls).toEqual([warning(350, phase, extra)]);
	});

	test("stopping an idle watchdog does not disarm an active one's attribution", () => {
		const idle = harness().wd;
		const h = harness();
		h.wd.start();
		idle.stop();
		h.span("render", 250, 600);
		h.tick(600);
		expect(h.warn.mock.calls).toEqual([warning(350, "render", { phaseMs: 350 })]);
	});

	test("unrefs every arm, cancels on stop, and ignores a stale callback even after restart", () => {
		const h = harness();
		h.wd.start();
		h.tick(250);
		expect(h.handle.unref).toHaveBeenCalledTimes(2);
		const stale = h.timers[1]!;
		h.wd.stop();
		expect(h.handle.cancel).toHaveBeenCalledTimes(1);
		h.setNow(600);
		stale();
		h.wd.start();
		h.setNow(1160);
		stale();
		expect(h.timers).toHaveLength(3);
		expect(h.warn).not.toHaveBeenCalled();
	});

	test("isStalled covers an overdue tick and the grace window following it", () => {
		const h = harness();
		h.wd.start();
		for (const [time, stalled] of [
			[400, false],
			[560, true],
		] as const) {
			h.setNow(time);
			expect(h.wd.isStalled()).toBe(stalled);
		}
		h.tick(560);
		for (const [time, stalled] of [
			[800, true],
			[811, false],
		] as const) {
			h.setNow(time);
			expect(h.wd.isStalled()).toBe(stalled);
		}
		h.wd.stop();
		h.setNow(5000);
		expect(h.wd.isStalled()).toBe(false);
	});

	// #5372: duration cannot tell CPU work, even throttled, from a wait. Neither can CPU time: a
	// wait that uses no CPU blocks the loop as surely as a busy loop, so no late tick is dropped.
	test.each([
		["a wait in uninterruptible sleep", 65_000, 3],
		["a synchronous child process", 65_000, 617],
		["a busy loop", 65_000, 64_873],
		["a throttled busy loop", 82_391, 8_200],
		["a short wait in uninterruptible sleep", 3_000, 4],
	] as const)("logs %s that blocked the loop for %s ms with %s CPU ms", (_kind, blockedMs, cpuMs) => {
		const h = harness();
		h.wd.start();
		h.setNow(250 + blockedMs, cpuMs);
		expect(h.wd.isStalled()).toBe(true);
		h.tick(250 + blockedMs);
		expect(h.wd.isStalled()).toBe(true);
		expect(h.warn.mock.calls).toEqual([warning(blockedMs, "unknown", { cpuMs })]);
	});

	test("logs a long wait without CPU that directly follows another late tick", () => {
		const h = harness();
		h.wd.start();
		h.setNow(600, 340);
		h.tick(600);
		h.setNow(65_850, 343);
		h.tick(65_850);
		expect(h.warn.mock.calls).toEqual([
			warning(350, "unknown", { cpuMs: 340 }),
			warning(65_000, "unknown", { cpuMs: 3 }),
		]);
	});

	test("bounds healthy CPU reads per second and excludes prior windows from stall accounting", () => {
		let cpu = 0;
		const cpuNow = vi.fn(() => cpu);
		const h = harness({ intervalMs: 100, thresholdMs: 100, cpuNow });
		h.wd.start();
		const seconds = 3;
		for (let time = 100; time <= seconds * 1000; time += 100) {
			cpu += 50;
			h.tick(time);
		}
		expect(cpuNow.mock.calls.length).toBeLessThanOrEqual(1 + seconds);
		cpuNow.mockClear();
		cpu += 300;
		h.setNow(3500);
		expect(h.wd.isStalled()).toBe(true);
		expect(cpuNow).not.toHaveBeenCalled();
		h.tick(3500);
		expect(h.warn.mock.calls).toEqual([warning(400, "unknown", { cpuMs: 300 })]);
		// A later gap without CPU is logged, and its cpuMs counts none of the earlier window's CPU.
		h.setNow(20_000);
		expect(h.wd.isStalled()).toBe(true);
		h.tick(20_000);
		expect(h.warn.mock.calls).toEqual([
			warning(400, "unknown", { cpuMs: 300 }),
			warning(16_400, "unknown", { cpuMs: 0 }),
		]);
	});
});

const UNKNOWN_LINE = 4294967295;

function frame(name: string, url: string, line: number): LoopSampleFrame {
	return { name, url, line };
}

/** `count` consecutive one-millisecond samples starting at `fromMs`; `stackAt(i)` is innermost first. */
function samplesFrom(fromMs: number, count: number, stackAt: (i: number) => LoopSampleFrame[]): LoopSample[] {
	return Array.from({ length: count }, (_, i) => ({ atMs: fromMs + i, frames: stackAt(i) }));
}

function sampled() {
	const pending: LoopSample[] = [];
	const drain = () => pending.splice(0);
	const sampler: LoopSampler = { start() {}, stop() {}, discard: drain, drain };
	return { ...harness({ sampler }), enqueue: (...samples: LoopSample[]) => pending.push(...samples) };
}

const MAIN = frame("main", "/work/pi/packages/coding-agent/src/main.ts", 5);
const RENDER = frame("render", "/work/pi/packages/tui/src/tui.ts", 20);

test("attributes a late tick only to samples in the blocked window", () => {
	const h = sampled();
	h.wd.start();
	h.enqueue(
		...samplesFrom(0, 5, () => [MAIN]),
		...samplesFrom(400, 4, i => [i === 3 ? MAIN : frame("hot", "/work/pi/packages/tui/src/new.ts", 42), RENDER]),
	);
	h.tick(560);
	expect(h.warn.mock.calls).toEqual([
		warning(310, "unknown", {
			cause: "hot (tui/src/new.ts:42)",
			causeShare: 0.75,
			top: ["render (tui/src/tui.ts:20) 100%"],
		}),
	]);
});

test.each([
	["a healthy tick", [250], 0, 810],
	["a long tick without CPU", [10_250], 1, 10_810],
	["two late ticks and a healthy one", [600, 1200, 1450], 2, 2010],
] as const)("drains samples on %s so the next warning carries none of them", (_kind, ticks, before, next) => {
	const h = sampled();
	h.wd.start();
	for (const time of ticks) {
		h.enqueue({ atMs: time, frames: [RENDER, MAIN] });
		h.tick(time);
	}
	expect(h.warn).toHaveBeenCalledTimes(before);
	h.tick(next);
	expect(h.warn.mock.calls.slice(before)).toEqual([warning(310)]);
});

test("PI_LOOP_SAMPLER=0 disables the JSC sampler", () => {
	const previous = Bun.env.PI_LOOP_SAMPLER;
	Bun.env.PI_LOOP_SAMPLER = "0";
	try {
		expect(createJscLoopSampler()).toBeNull();
	} finally {
		if (previous === undefined) delete Bun.env.PI_LOOP_SAMPLER;
		else Bun.env.PI_LOOP_SAMPLER = previous;
	}
});

/** Burns the JS thread for `ms`; its name is what the real sampler must report. */
function blockLoopInSamplerProbe(ms: number): number {
	const end = performance.now() + ms;
	let acc = 0;
	while (performance.now() < end) {
		for (let i = 0; i < 1_000; i++) acc += Math.sqrt(i + (acc % 7));
	}
	return acc;
}

function askDelegateInSamplerProbe(ms: number): number {
	return loadRecordInDelegateProbe(ms) + 1;
}

describe("LoopWatchdog with the JSC sampler", () => {
	test("keeps the sampling interval when the last watchdog pauses the profiler", async () => {
		const samplerModule = Bun.resolveSync("@oh-my-pi/pi-tui/diag/loop-sampler", import.meta.dir);
		const script = [
			'import { spyOn } from "bun:test";',
			'import * as jsc from "bun:jsc";',
			`import { createJscLoopSampler } from ${JSON.stringify(samplerModule)};`,
			'const start = spyOn(jsc, "startSamplingProfiler");',
			'const pause = spyOn(jsc, "profile");',
			"const first = createJscLoopSampler();",
			"const second = createJscLoopSampler();",
			"first.start(); second.start(); first.stop(); second.stop();",
			"console.log(JSON.stringify([start.mock.calls, pause.mock.calls.map(call => call[1])]));",
		].join("\n");
		const proc = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", "--eval", script], {
			env: { ...process.env, PI_LOOP_SAMPLER: "1" },
		});
		expect(proc.exitCode, proc.stderr.toString()).toBe(0);
		const [starts, pauses] = JSON.parse(proc.stdout.toString());
		expect(starts).toHaveLength(1);
		expect(pauses).toEqual([starts[0][1]]);
	});

	test.skipIf(createJscLoopSampler() === null)("names the function that blocked the loop", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		let scheduled: (() => void) | undefined;
		const wd = new LoopWatchdog({
			intervalMs: 50,
			thresholdMs: 50,
			schedule: cb => {
				scheduled = cb;
				return {};
			},
		});
		try {
			wd.start();
			blockLoopInSamplerProbe(400);
			scheduled?.();
		} finally {
			wd.stop();
		}

		expect(warnSpy).toHaveBeenCalledTimes(1);
		const ctx = warnSpy.mock.calls[0]![1] as { cause?: string; top?: string[] };
		const named = [ctx.cause ?? "", ...(ctx.top ?? [])].join("\n");
		expect(named).toContain("blockLoopInSamplerProbe");
	});

	test.skipIf(createJscLoopSampler() === null)("names the code that asked a delegate module for what blocked", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		let scheduled: (() => void) | undefined;
		const wd = new LoopWatchdog({
			intervalMs: 50,
			thresholdMs: 50,
			schedule: cb => {
				scheduled = cb;
				return {};
			},
		});
		try {
			wd.start();
			askDelegateInSamplerProbe(400);
			scheduled?.();
		} finally {
			wd.stop();
		}

		expect(warnSpy).toHaveBeenCalledTimes(1);
		const ctx = warnSpy.mock.calls[0]![1] as { cause?: string; askedBy?: string };
		expect(ctx.cause).toContain("loadRecordInDelegateProbe");
		expect(ctx.askedBy).toMatch(/^askDelegateInSamplerProbe \(tui\/test\/diag\/loop-watchdog\.test\.ts:\d+\) \d+%$/);
	});

	test.skipIf(createJscLoopSampler() === null)(
		"names no caller under the npm bundle's minify options, where a delegate's marks share one line",
		async () => {
			const dir = TempDir.createSync("pi-loop-delegate-bundle-");
			try {
				const entry = path.join(dir.path(), "entry.ts");
				const samplerModule = Bun.resolveSync("@oh-my-pi/pi-tui/diag/loop-sampler", import.meta.dir);
				const fixtureModule = path.join(import.meta.dir, "fixtures", "loop-delegate.ts");
				await Bun.write(
					entry,
					[
						`import { createJscLoopSampler, summarizeBlock } from ${JSON.stringify(samplerModule)};`,
						`import { loadRecordInDelegateProbe } from ${JSON.stringify(fixtureModule)};`,
						blockLoopInSamplerProbe.toString(),
						"function askDelegateInBundleProbe(ms) { return loadRecordInDelegateProbe(ms) + 1; }",
						"const sampler = createJscLoopSampler();",
						"sampler.start();",
						"const rows = [];",
						// A block away from the store, then one in it. The minifier prints "\n" as a template
						// literal that ends a line, so the calls below start the next one: code on the marks'
						// line called from another line, as in `dist/cli.js`.
						"for (const block of [blockLoopInSamplerProbe, askDelegateInBundleProbe]) {",
						"	const label = `\\n` + block.name;",
						"	sampler.discard();",
						"	const start = performance.now();",
						"	block(300);",
						"	rows.push(summarizeBlock(sampler.drain(), performance.now() - start) ?? { label });",
						"}",
						"sampler.stop();",
						"process.stdout.write(JSON.stringify(rows));",
					].join("\n"),
				);
				// coding-agent's scripts/bundle-dist.ts minifies `dist/cli.js` so.
				const minify = { whitespace: true, syntax: true, identifiers: true, keepNames: true };
				// The probe takes from utils only the module the marks live in: the whole index loads the native addon.
				const loopPhase = path.join(
					path.dirname(Bun.resolveSync("@oh-my-pi/pi-utils", import.meta.dir)),
					"loop-phase.ts",
				);
				const utilsLoopPhase: Bun.BunPlugin = {
					name: "utils-loop-phase",
					setup(build) {
						build.onResolve({ filter: /^@oh-my-pi\/pi-utils$/ }, () => ({ path: loopPhase }));
					},
				};
				const built = await Bun.build({
					entrypoints: [entry],
					outdir: path.join(dir.path(), "out"),
					target: "bun",
					minify,
					plugins: [utilsLoopPhase],
				});
				expect(built.success, built.logs.join("\n")).toBe(true);
				const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", built.outputs[0]!.path], {
					env: { ...process.env, PI_LOOP_SAMPLER: "1" },
					stdout: "pipe",
					stderr: "pipe",
					timeout: 10_000,
					killSignal: "SIGKILL",
				});
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				expect(exitCode, stderr).toBe(0);
				const rows = JSON.parse(stdout) as LoopBlockSummary[];
				const lineOf = (frame: string | undefined) => frame?.match(/:(\d+)\)/)?.[1];
				// The layout the fault needs: the block away from the store runs on the line of the store
				// and its marks, and its caller is on another line. Both blocks were sampled, so no
				// `askedBy` is not a recorder that saw nothing.
				const storeLine = lineOf(rows[1]?.cause);
				expect(rows[1]?.cause).toStartWith("loadRecordInDelegateProbe ");
				expect(storeLine).toMatch(/^\d+$/);
				expect(rows[0]?.cause).toStartWith("blockLoopInSamplerProbe ");
				expect(lineOf(rows[0]?.cause)).toBe(storeLine);
				expect(rows[0]?.top.some(frame => lineOf(frame) !== storeLine)).toBe(true);
				expect(rows.map(row => row.askedBy)).toEqual([undefined, undefined]);
			} finally {
				dir.removeSync();
			}
		},
	);

	test.skipIf(createJscLoopSampler() === null)(
		"pauses the profiler once the last running watchdog stops",
		async () => {
			// The profiler and the count of running samplers are process-wide, and a watchdog
			// another test file left running would keep it sampling: run in a fresh process.
			const watchdogModule = Bun.resolveSync("@oh-my-pi/pi-tui/diag/loop-watchdog", import.meta.dir);
			const script = [
				'import { samplingProfilerStackTraces } from "bun:jsc";',
				`import { LoopWatchdog } from ${JSON.stringify(watchdogModule)};`,
				blockLoopInSamplerProbe.toString(),
				// Bounded, so a profiler that never records fails the test instead of hanging the child.
				"function recordsWhileBlocking() {",
				"	for (let i = 0; i < 100; i++) {",
				"		blockLoopInSamplerProbe(10);",
				"		if (samplingProfilerStackTraces().traces.length > 0) return true;",
				"	}",
				"	return false;",
				"}",
				"const schedule = () => ({});",
				"const first = new LoopWatchdog({ schedule });",
				"const second = new LoopWatchdog({ schedule });",
				"first.start();",
				"second.start();",
				"first.stop();",
				"const recordsWhileSecondRuns = recordsWhileBlocking();",
				"second.stop();",
				// A sample left in the buffer keeps the functions on its stack from being collected.
				"blockLoopInSamplerProbe(50);",
				"const samplesAfterLastStop = samplingProfilerStackTraces().traces.length;",
				"first.start();",
				"const recordsAfterRestart = recordsWhileBlocking();",
				"first.stop();",
				"process.stdout.write(JSON.stringify({ recordsWhileSecondRuns, samplesAfterLastStop, recordsAfterRestart }));",
			].join("\n");
			const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "--eval", script], {
				stdout: "pipe",
				stderr: "pipe",
				timeout: 4_000,
				killSignal: "SIGKILL",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);

			expect(exitCode, stderr).toBe(0);
			expect(JSON.parse(stdout)).toEqual({
				recordsWhileSecondRuns: true,
				samplesAfterLastStop: 0,
				recordsAfterRestart: true,
			});
		},
	);
});

describe("summarizeBlock", () => {
	test("returns undefined without samples", () => {
		expect(summarizeBlock([], 300)).toBeUndefined();
	});

	test("skips native frames for the cause, falling back to the innermost named frame", () => {
		const native = frame("now", "", UNKNOWN_LINE);
		const spin = frame("spin", "/work/pi/packages/tui/src/spin.ts", 12);
		expect(
			summarizeBlock(
				samplesFrom(0, 10, () => [native, spin]),
				100,
			),
		).toEqual({
			cause: "spin (tui/src/spin.ts:12)",
			share: 1,
			top: [],
		});

		const allNative = samplesFrom(0, 10, () => [frame("", "", UNKNOWN_LINE), frame("sort", "", UNKNOWN_LINE)]);
		expect(summarizeBlock(allNative, 100)?.cause).toBe("sort");
	});

	test("shortens packages, node_modules and other paths", () => {
		const cause = (url: string) =>
			summarizeBlock(
				samplesFrom(0, 1, () => [frame("fn", url, 3)]),
				10,
			)?.cause;
		expect(cause("/work/pi/packages/coding-agent/src/session/agent-session.ts")).toBe(
			"fn (coding-agent/src/session/agent-session.ts:3)",
		);
		expect(cause("/home/u/proj/node_modules/marked/lib/marked.esm.js")).toBe("fn (nm/marked/lib/marked.esm.js:3)");
		expect(cause("/tmp/scratch/run.ts")).toBe("fn (run.ts:3)");
	});

	test("lists callers present in at least half the window, outermost first, at the hottest line", () => {
		const url = "/work/pi/packages/tui/src/x.ts";
		const lines = [10, 10, 11, 10];
		const samples = samplesFrom(0, 4, i => [
			frame("hot", url, lines[i]!),
			...(i < 2 ? [frame("mid", url, 30)] : i === 2 ? [frame("other", url, 40)] : []),
			frame("entry", url, 50),
		]);

		expect(summarizeBlock(samples, 100)).toEqual({
			cause: "hot (tui/src/x.ts:10)",
			share: 1,
			top: ["entry (tui/src/x.ts:50) 100%", "mid (tui/src/x.ts:30) 50%"],
		});
	});

	test("keeps the entry point and the callers nearest the cause when more than four qualify", () => {
		const url = "/work/pi/packages/tui/src/x.ts";
		const names = ["hot", "c1", "c2", "c3", "c4", "c5", "entry"];
		const samples = samplesFrom(0, 2, () => names.map((name, line) => frame(name, url, line + 1)));

		expect(summarizeBlock(samples, 100)?.top).toEqual([
			"entry (tui/src/x.ts:7) 100%",
			"c3 (tui/src/x.ts:4) 100%",
			"c2 (tui/src/x.ts:3) 100%",
			"c1 (tui/src/x.ts:2) 100%",
		]);
	});

	test("names the function that called a delegate module most, at its commonest line", () => {
		// Inside the fixture's marks (lines 3 to 15), which its import above registered.
		const store = frame("load", path.join(import.meta.dir, "fixtures", "loop-delegate.ts"), 8);
		const url = "/work/pi/packages/tui/src/reader.ts";
		const lines = [10, 10, 11, 12, 13, 14];
		const samples = [
			...samplesFrom(0, 6, i => [store, frame("big", url, lines[i]!), MAIN]),
			...samplesFrom(6, 4, () => [store, frame("small", url, 20), MAIN]),
		];
		expect(summarizeBlock(samples, 100)?.askedBy).toBe("big (tui/src/reader.ts:10) 60%");
	});
});
