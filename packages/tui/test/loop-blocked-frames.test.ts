import { expect, test } from "bun:test";
import type { Profiler } from "node:inspector";
import { tryStartCpuSampling } from "@oh-my-pi/pi-utils/cpu-sampling";
import { LoopBlockedFrames } from "../src/loop-blocked-frames";
import { LoopWatchdog } from "../src/loop-watchdog";

test("forwards overdue and ordinary probes with the real timer deadlines", () => {
	let now = 0;
	let tick = () => {};
	const probes: number[][] = [];
	const watchdog = new LoopWatchdog({
		now: () => now,
		schedule(deliver) {
			tick = deliver;
			return {};
		},
		frameRecorder: {
			observe(...probe) {
				probes.push(probe);
			},
			reset() {},
		},
	});
	try {
		watchdog.start();
		now = 650;
		tick();
		now = 700;
		tick();
		expect(probes).toEqual([
			[50, 650, 700, 200],
			[700, 700, 750, 200],
		]);
	} finally {
		watchdog.stop();
	}
});

function profile(samples: number[], timeDeltas: number[]): Profiler.Profile {
	return {
		startTime: 0,
		endTime: 0,
		samples,
		timeDeltas,
		nodes: [
			{
				id: 1,
				children: [2],
				callFrame: {
					functionName: "caller",
					url: "file:///$bunfs/root/cli.js",
					scriptId: "1",
					lineNumber: 8,
					columnNumber: 1,
				},
			},
			{
				id: 2,
				callFrame: {
					functionName: "plantedBlock",
					url: "file:///$bunfs/root/chunks/fixture.js",
					scriptId: "2",
					lineNumber: 20,
					columnNumber: 4,
				},
			},
		],
	};
}

test("requires over half of the last minute, clips a late stop, and rests for ten minutes", async () => {
	let now = 0;
	let starts = 0;
	const reports: unknown[] = [];
	const recorder = new LoopBlockedFrames({
		now: () => now,
		startSampling: async () => {
			starts++;
			const startedAt = now;
			return {
				startedAt,
				async stop() {
					return {
						profile: profile([2, 2, 2, 2, 2], [200_000, 650_000, 1_000_000, 17_800_000, 500_000]),
						elapsedMs: now - startedAt,
						stopMs: 11,
					};
				},
			};
		},
		report: fields => reports.push(fields),
	});
	const observe = (deadline: number, observed: number) => {
		now = observed;
		recorder.observe(deadline, observed, observed + 50, 200);
	};
	try {
		observe(0, 0);
		observe(30_000, 60_000);
		expect(starts).toBe(0);
		observe(60_050, 60_350);
		await Promise.resolve();
		expect(starts).toBe(1);
		observe(61_000, 61_800);
		observe(62_100, 62_350);
		observe(79_100, 80_450);
		await Promise.resolve();
		expect(reports).toHaveLength(1);
		const leaf = { functionName: "plantedBlock", bundle: "chunks/fixture.js", line: 21, column: 5 };
		const caller = { functionName: "caller", bundle: "cli.js", line: 9, column: 2 };
		expect(reports[0]).toEqual({
			status: "ok",
			durationMs: 20_100,
			stopMs: 11,
			blockedMs: 2_300,
			sampleCount: 4,
			gapSampleCount: 2,
			expectedGapSamples: 205,
			unmappedSampleCount: 0,
			topLeafFrames: [{ frame: leaf, count: 2 }],
			topCallerChains: [{ frames: [leaf, caller], count: 2 }],
		});
		observe(600_000, 680_449);
		expect(starts).toBe(1);
		observe(680_499, 680_500);
		expect(starts).toBe(2);
	} finally {
		recorder.reset();
	}
});

test("a recording cannot take or stop a sampler already owned by /debug", async () => {
	const active = tryStartCpuSampling(10_000);
	expect(active).toBeDefined();
	const user = await active!;
	let now = 0;
	const reports: unknown[] = [];
	const recorder = new LoopBlockedFrames({ now: () => now, report: fields => reports.push(fields) });
	try {
		recorder.observe(0, now, 50, 200);
		now = 60_000;
		recorder.observe(10_000, now, 60_050, 200);
		recorder.reset();
		expect(reports).toEqual([]);
		expect(tryStartCpuSampling(10_000)).toBeUndefined();
	} finally {
		await user.stop();
	}
	const next = tryStartCpuSampling(10_000);
	expect(next).toBeDefined();
	await (await next!).stop();
});

test("keeps short file positions and native names while counting unmapped samples", async () => {
	const locations = [
		["plantedExtension", "file:///private/session/extensions/running%20script-guard.ts%3Fmtime=123"],
		["plainFile", "/private/session/addons/check#source.ts?mtime=123&note=sensitive fixture"],
		["stringify", ""],
		["(garbage collector)", ""],
		["cell", "eval at /private/session/script.ts"],
		["data", "data:text/javascript,sensitive fixture"],
		["arbitrary session text", "file:///private/session/extensions/script.ts"],
	];
	const sampled = profile(
		[1, 2, 3, 4, 5, 6, 7, 7],
		[60_000, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 1_000_000],
	);
	sampled.nodes = locations.map(([functionName, url], index) => ({
		id: index + 1,
		callFrame: { functionName: functionName!, url: url!, scriptId: "1", lineNumber: 9, columnNumber: 2 },
	}));
	let now = 0;
	const records: unknown[] = [];
	const recorder = new LoopBlockedFrames({
		now: () => now,
		startSampling: async () => ({
			startedAt: now,
			stop: async () => ({ profile: sampled, elapsedMs: 20_000, stopMs: 0 }),
		}),
		report: fields => records.push(fields),
	});
	try {
		recorder.observe(0, 0, 50, 200);
		now = 60_000;
		recorder.observe(10_000, now, 60_050, 200);
		await Promise.resolve();
		now = 61_000;
		recorder.observe(60_050, now, 61_050, 200);
		now = 80_000;
		recorder.observe(now, now, 80_050, 200);
		await Promise.resolve();
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			sampleCount: 8,
			gapSampleCount: 7,
			expectedGapSamples: 95,
			unmappedSampleCount: 4,
			topLeafFrames: [
				{ frame: { functionName: "(unmapped)" }, count: 3 },
				{
					frame: {
						functionName: "plantedExtension",
						file: "extensions/running script-guard.ts",
						line: 10,
						column: 3,
					},
					count: 1,
				},
				{ frame: { functionName: "plainFile", file: "addons/check#source.ts", line: 10, column: 3 }, count: 1 },
				{ frame: { functionName: "stringify", native: true }, count: 1 },
				{ frame: { functionName: "(garbage collector)", native: true }, count: 1 },
			],
		});
		expect(JSON.stringify(records)).not.toMatch(/private\/session|sensitive fixture|arbitrary session text/);
	} finally {
		recorder.reset();
	}
});
