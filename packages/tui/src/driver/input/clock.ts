/** Time source for the input pipeline; injectable so decoder tests are deterministic. */
export interface Clock {
	now(): number;
	/** Run `fn` after `ms`; returns a canceller. */
	schedule(ms: number, fn: () => void): () => void;
}

/**
 * A timer that runs this late ran on a blocked loop, before the input that had come in time was read: a wait for
 * input goes on this long for it, once. Longer than the decoder holds a line end for a paste.
 */
export const LATE_READ_MS = 20;

export const systemClock: Clock = {
	now: () => performance.now(),
	schedule(ms, fn) {
		const timer = setTimeout(fn, ms);
		return () => clearTimeout(timer);
	},
};
