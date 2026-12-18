import type { RenderScheduler, RenderTimer } from "@oh-my-pi/pi-tui/tui";

/**
 * A virtual clock advanced in steps as small as a test needs. Its timers, like
 * the runtime's, wait at least 1 ms. With `immediateDelayMs`, queued render
 * callbacks run that late, as on a busy event loop.
 */
export class ClockScheduler implements RenderScheduler {
	#timers = new Set<{ due: number; callback: () => void }>();
	t = 0;
	constructor(readonly immediateDelayMs = 0) {}
	now(): number {
		return this.t;
	}
	scheduleImmediate(callback: () => void): void {
		if (this.immediateDelayMs === 0) callback();
		else this.#timers.add({ due: this.t + this.immediateDelayMs, callback });
	}
	scheduleRender(callback: () => void, delayMs = 0): RenderTimer {
		const timer = { due: this.t + Math.max(1, delayMs), callback };
		this.#timers.add(timer);
		return { cancel: () => this.#timers.delete(timer) };
	}
	advance(ms: number): void {
		const end = this.t + ms;
		for (;;) {
			const next = [...this.#timers].sort((a, b) => a.due - b.due)[0];
			if (next === undefined || next.due > end) break;
			this.#timers.delete(next);
			this.t = Math.max(this.t, next.due);
			next.callback();
		}
		this.t = end;
	}
}
