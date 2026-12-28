import { afterEach, describe, expect, it, vi } from "bun:test";
import { startCpuProfile } from "@oh-my-pi/pi-coding-agent/debug/profiler";
import { LoopWatchdog } from "@oh-my-pi/pi-tui/loop-watchdog";
import { logger } from "@oh-my-pi/pi-utils";

function busyFor(ms: number): number {
	const end = performance.now() + ms;
	let acc = 0;
	while (performance.now() < end) {
		for (let i = 0; i < 10_000; i++) acc = (acc + i * 7) % 1_000_003;
	}
	return acc;
}

// Named busy loops each profile must show; each runs its own loop, so its name is the sampled leaf.
function debugProfileWork(ms: number): number {
	const end = performance.now() + ms;
	let acc = 0;
	while (performance.now() < end) {
		for (let i = 0; i < 10_000; i++) acc = (acc + i * 5) % 1_000_003;
	}
	return acc;
}

function loopBlockAfterDebugProfile(ms: number): number {
	const end = performance.now() + ms;
	let acc = 0;
	while (performance.now() < end) {
		for (let i = 0; i < 10_000; i++) acc = (acc + i * 3) % 1_000_003;
	}
	return acc;
}

/**
 * Real timers are the subject, so this polls for the watchdog's own late tick
 * instead of driving time, bounded so a missing line fails the test.
 */
async function until(condition: () => boolean, what: string): Promise<void> {
	const deadline = performance.now() + 5_000;
	while (!condition()) {
		if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(20);
	}
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("startCpuProfile", () => {
	// Regression: `node:v8` `setFlagsFromString` throws on Bun
	// (oven-sh/bun#1702). The profiler used to call it unconditionally and
	// crash before connecting the inspector session. Running this test under
	// Bun guarantees the guard is in place — without it the call below would
	// reject with "node:v8 setFlagsFromString is not yet implemented in Bun".
	it("starts and stops successfully even when v8.setFlagsFromString is unavailable", async () => {
		const session = await startCpuProfile();
		// Run a tiny bit of work so the profile has at least one sample.
		let acc = 0;
		for (let i = 0; i < 10_000; i++) acc += i;
		expect(acc).toBeGreaterThan(0);

		const profile = await session.stop();
		const parsed = JSON.parse(profile.data) as { nodes: unknown[] };
		expect(Array.isArray(parsed.nodes)).toBe(true);
		expect(parsed.nodes.length).toBeGreaterThan(0);
		expect(typeof profile.markdown).toBe("string");
		expect(profile.markdown.length).toBeGreaterThan(0);
	});

	// The inspector's profiler and the event-loop watchdog's block profiler read
	// JavaScriptCore's one sampler. Unheld, each watchdog tick drains it, and the
	// debug report's CPU profile comes back nearly empty; the inspector's stop
	// also leaves the sampler stopped, and the watchdog's later blocks unprofiled.
	it("keeps its samples while the loop watchdog's block profiler is armed, and the watchdog profiles again after", async () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const lines = () => warnSpy.mock.calls.filter(([event]) => event === "ui.loop-blocked").map(([, ctx]) => ctx);
		const watchdog = new LoopWatchdog({ profileThresholdMs: 400 });

		watchdog.start();
		try {
			busyFor(800); // the first tick runs about 550 ms late and arms the watchdog's sampler
			await until(() => lines().length >= 1, "the arming line");

			const session = await startCpuProfile();
			// Slices with pauses between them, so the watchdog's on-time ticks run during the profile.
			for (let i = 0; i < 4; i++) {
				debugProfileWork(100);
				await Bun.sleep(300);
			}
			const cpuProfile = await session.stop();
			const { nodes } = JSON.parse(cpuProfile.data) as {
				nodes: Array<{ callFrame?: { functionName?: string }; hitCount?: number }>;
			};
			const workHits = nodes
				.filter(node => node.callFrame?.functionName === "debugProfileWork")
				.reduce((total, node) => total + (node.hitCount ?? 0), 0);
			// 400 ms of work sampled every 100 µs; with the watchdog draining, a handful at most.
			expect(workHits).toBeGreaterThan(100);

			loopBlockAfterDebugProfile(1_000);
			await until(() => lines().length >= 2, "the profiled line");
			expect(lines()[1]).toMatchObject({
				profile: {
					// The watchdog's own interval again, not the inspector's 100 µs.
					intervalMs: 10,
					inclusive: expect.arrayContaining([expect.objectContaining({ fn: "loopBlockAfterDebugProfile" })]),
				},
			});
		} finally {
			watchdog.stop();
		}
	});
});
