import { setSystemTime, vi } from "bun:test";

/** A wall clock that keeps a run on one calendar day ({@link pinWallClock}). */
export interface PinnedWallClock {
	/** The pinned instant plus the real time since the pin: what `Date.now()` returns before any {@link advance}. */
	real(): number;
	/** Moves `Date.now()` `ms` ahead of {@link real}; `new Date()` stays at the pinned instant. */
	advance(ms: number): void;
	/** Gives `Date.now()` and `new Date()` back the system clock. */
	restore(): void;
}

/**
 * Pins the calendar date at `start`, so no request depends on the time of day the test runs at.
 *
 * `new Date()` stands at `start`: the date/cwd reminder takes its date from there (`formatLocalCalendarDate()`), and a
 * date that changes between two requests of one session places the reminder again on the later one. `Date.now()`
 * moves on from `start` by the real time since the pin, so message timestamps, deadlines and polls still advance (Bun's
 * `setSystemTime` alone would stop it too). Throws when the runtime does not pin `new Date()`.
 */
export function pinWallClock(start: number): PinnedWallClock {
	setSystemTime(new Date(start));
	if (new Date().getTime() !== start) {
		setSystemTime();
		throw new Error(`setSystemTime did not pin new Date() at ${new Date(start).toISOString()}`);
	}
	const pinnedAt = performance.now();
	const real = () => start + Math.floor(performance.now() - pinnedAt);
	const now = vi.spyOn(Date, "now").mockImplementation(real);
	return {
		real,
		advance(ms) {
			now.mockImplementation(() => real() + ms);
		},
		restore() {
			now.mockRestore();
			setSystemTime();
		},
	};
}
