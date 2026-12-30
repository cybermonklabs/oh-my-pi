import { afterEach, describe, expect, it, vi } from "bun:test";
import * as timers from "node:timers/promises";
import { MAX_TIMER_DELAY_MS, sleepLong, withTimeout } from "@oh-my-pi/pi-utils/async";

function mockMonotonicScheduler(elapsedForWait: (delayMs: number) => number = delayMs => delayMs) {
	const startedAt = 10_000;
	let now = startedAt;
	vi.spyOn(performance, "now").mockImplementation(() => now);
	const wait = vi.spyOn(timers.scheduler, "wait").mockImplementation(async (delayMs, options) => {
		options?.signal?.throwIfAborted();
		now += elapsedForWait(delayMs);
		options?.signal?.throwIfAborted();
	});
	const unreferenced = vi.spyOn(timers, "setTimeout").mockImplementation(async (delayMs, _value, options) => {
		await wait(delayMs ?? 0, options);
		return undefined as never;
	});
	return { elapsed: () => now - startedAt, wait, unreferenced };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("sleepLong", () => {
	it("waits until the requested monotonic deadline", async () => {
		const clock = mockMonotonicScheduler();

		await sleepLong(60_000);

		expect(clock.elapsed()).toBe(60_000);
	});

	it("waits across the native timer boundary without overflowing a timer", async () => {
		const clock = mockMonotonicScheduler(delayMs => {
			if (delayMs > MAX_TIMER_DELAY_MS) throw new RangeError("timer overflow");
			return delayMs;
		});
		const delayMs = MAX_TIMER_DELAY_MS + 1_000;

		await sleepLong(delayMs);

		expect(clock.elapsed()).toBe(delayMs);
	});

	it("re-arms after early wakes until the full delay has elapsed", async () => {
		const clock = mockMonotonicScheduler(delayMs => Math.max(1, delayMs / 2));

		await sleepLong(60_000);

		expect(clock.elapsed()).toBeGreaterThanOrEqual(60_000);
	});

	it("propagates an abort during a wait", async () => {
		const controller = new AbortController();
		mockMonotonicScheduler(delayMs => {
			controller.abort(new Error("cancelled"));
			return delayMs;
		});

		await expect(sleepLong(MAX_TIMER_DELAY_MS + 1_000, controller.signal)).rejects.toThrow("cancelled");
	});

	it("rejects a pre-aborted zero-length sleep without arming a timer", async () => {
		const clock = mockMonotonicScheduler();
		const controller = new AbortController();
		controller.abort();

		await expect(sleepLong(0, controller.signal)).rejects.toThrow("The operation was aborted");
		expect(clock.wait).not.toHaveBeenCalled();
	});

	it("arms every chunk unreferenced when ref is false", async () => {
		const clock = mockMonotonicScheduler();

		await sleepLong(MAX_TIMER_DELAY_MS + 1_000, undefined, { ref: false });

		expect(clock.unreferenced.mock.calls.map(([, , options]) => options?.ref)).toEqual([false, false]);
	});

	it("lets a process exit while an unreferenced long sleep is pending", async () => {
		// The reserve-prompt deadline must never be the only reason a finished
		// process stays alive, and only the real event loop can show that: a
		// mocked timer proves nothing about the platform's ref semantics.
		const source = `
			import { sleepLong } from "@oh-my-pi/pi-utils/async";
			void sleepLong(30 * 24 * 60 * 60 * 1000, undefined, { ref: false });
			console.log("armed");
		`;
		const proc = Bun.spawn([process.execPath, "-e", source], {
			cwd: new URL("../", import.meta.url).pathname,
			stdout: "pipe",
			stderr: "pipe",
		});
		try {
			expect(await withTimeout(proc.exited, 10_000, "Child stayed alive for its unreferenced sleep")).toBe(0);
			expect(await new Response(proc.stdout).text()).toContain("armed");
		} finally {
			if (proc.exitCode === null) proc.kill();
			await proc.exited;
		}
	}, 20_000);
});

describe("withTimeout with an already-aborted signal", () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};

	afterEach(() => {
		process.off("unhandledRejection", onUnhandled);
		unhandled.length = 0;
	});

	it("keeps observing a passed promise that rejects after returning", async () => {
		process.on("unhandledRejection", onUnhandled);
		const work = Promise.withResolvers<never>();
		const raced = withTimeout(work.promise, 1_000, "timed out", AbortSignal.abort(new Error("stop")));
		work.reject(new Error("late failure"));
		await expect(raced).rejects.toThrow("stop");
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		expect(unhandled).toEqual([]);
	});

	it("keeps observing a passed promise that was already rejected", async () => {
		process.on("unhandledRejection", onUnhandled);
		const rejected = Promise.reject(new Error("already failed"));
		const raced = withTimeout(rejected, 1_000, "timed out", AbortSignal.abort("cancelled"));
		await expect(raced).rejects.toThrow("Aborted");
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		expect(unhandled).toEqual([]);
	});
});
