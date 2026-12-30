import { vi } from "bun:test";
import { scheduler } from "node:timers/promises";

/** Advance scheduler clocks, preserving a wall clock already controlled by the caller. */
export function mockSchedulerWaitWithClock({ freeze = false } = {}) {
	const now = performance.now.bind(performance);
	const wallNow = Date.now.bind(Date);
	const start = freeze ? now() : 0;
	const wallStart = freeze ? wallNow() : 0;
	let advancedMs = 0;
	vi.spyOn(performance, "now").mockImplementation(() => (freeze ? start : now()) + advancedMs);
	if (!("mock" in Date.now)) {
		vi.spyOn(Date, "now").mockImplementation(() => Math.floor((freeze ? wallStart : wallNow()) + advancedMs));
	}
	return vi.spyOn(scheduler, "wait").mockImplementation(async (delayMs, options) => {
		options?.signal?.throwIfAborted();
		advancedMs += delayMs;
		options?.signal?.throwIfAborted();
	});
}
