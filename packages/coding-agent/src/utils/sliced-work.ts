/**
 * Long synchronous work run in slices between event-loop turns, so input and
 * rendering keep up while it runs. The work is a generator: each `yield` marks
 * a point where it may pause.
 */
import { EVENT_LOOP_SLICE_MS, nextSlice, runToCompletion, sliceExpired } from "@oh-my-pi/pi-utils/event-loop-slice";

/** Yielded by work before a step known to run long: that step then starts a fresh slice. */
export const END_SLICE = Symbol("sliced-work.endSlice");

/** Work run in slices: yields `undefined` where it may pause, {@link END_SLICE} where it must. */
export type SlicedWork = Iterator<void | typeof END_SLICE>;

/** Main-thread budget shared with model discovery and cache work. */
export const WORK_SLICE_MS = EVENT_LOOP_SLICE_MS;

/**
 * Advances `work` until it finishes or the slice has run {@link WORK_SLICE_MS};
 * true once it finished.
 */
function runSlice(work: SlicedWork): boolean {
	while (!sliceExpired()) {
		const step = work.next();
		if (step.done) return true;
		if (step.value === END_SLICE) return false;
	}
	return false;
}

/**
 * Runs `work` in slices of {@link WORK_SLICE_MS}, yielding one macrotask
 * between slices. The first slice runs synchronously: work that finishes
 * within it returns undefined and costs the caller no extra turn.
 */
export function runSlicedWork(work: SlicedWork): Promise<void> | undefined {
	return runSlice(work) ? undefined : finishSlicedWork(work);
}

/** The slices of {@link runSlicedWork} after the first, each behind a macrotask. */
async function finishSlicedWork(work: SlicedWork): Promise<void> {
	do {
		await nextSlice();
	} while (!runSlice(work));
}

/** Runs `work` to its end at once, ignoring its pause points; returns its result. */
export function drainWork<T>(work: Iterator<void | typeof END_SLICE, T>): T {
	return runToCompletion(work);
}
