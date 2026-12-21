/**
 * A move of a session's directory and the subagent runs of that session, which write their transcripts under it. A
 * move holds the session's new runs ({@link holdSubagentStarts}) from before it checks for live children until it,
 * and any rollback of it, is over. A run waits out such a hold before it takes the directory it writes in
 * ({@link startSubagentRun}), and counts as under way until it ends ({@link subagentRunsUnderway}), so a move that
 * holds the session after a run started sees that run. A session is named by its session manager, and a run by the
 * directory it writes under: a session manager outlives a switch to another session file (`/new`, `/resume`), and a run
 * of the file it left writes nothing under the directory of the file it holds now.
 */
import * as path from "node:path";

interface Hold {
	count: number;
	readonly over: PromiseWithResolvers<void>;
}

const holds = new WeakMap<object, Hold>();
/** Per session, the runs under way by the resolved directory each writes under. */
const runs = new WeakMap<object, Map<string, number>>();

/** Hold the new subagent runs of the session `session` manages until the returned release; holds nest. */
export function holdSubagentStarts(session: object): () => void {
	let hold = holds.get(session);
	if (!hold) {
		hold = { count: 0, over: Promise.withResolvers<void>() };
		holds.set(session, hold);
	}
	const held = hold;
	held.count++;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		if (--held.count > 0) return;
		holds.delete(session);
		held.over.resolve();
	};
}

/**
 * The end of the move that holds the new subagent runs of the session `session` manages now, or `undefined` when
 * none does. A caller that finds none counts its run ({@link countSubagentRun}) in the same synchronous step.
 */
export function subagentStartsHeld(session: object): Promise<void> | undefined {
	return holds.get(session)?.over.promise;
}

/**
 * Count a run of the session `session` manages, which writes under `dir`, as under way until the returned end is
 * called; a run with no directory (no session file) counts for no move. Only for a caller that found no hold
 * ({@link subagentStartsHeld}) with nothing awaited since, or whose run another count still holds (a kept-alive agent
 * past its first run); {@link startSubagentRun} waits and counts.
 */
export function countSubagentRun(session: object, dir: string | undefined): () => void {
	if (dir === undefined) return () => {};
	const key = path.resolve(dir);
	let counts = runs.get(session);
	if (!counts) {
		counts = new Map();
		runs.set(session, counts);
	}
	counts.set(key, (counts.get(key) ?? 0) + 1);
	let ended = false;
	return () => {
		if (ended) return;
		ended = true;
		const current = runs.get(session);
		if (!current) return;
		const left = (current.get(key) ?? 1) - 1;
		if (left > 0) current.set(key, left);
		else current.delete(key);
		if (current.size === 0) runs.delete(session);
	};
}

/**
 * Wait until no move holds the session `session` manages, then count a run of it, which writes under the directory
 * `dir` names then, as under way until the returned end is called. The last check and the count are one synchronous
 * step: a move that holds the session after it sees the run, and a run that waited reads the session's directory once
 * the move is over. An abort of `signal` ends the wait with its reason, and nothing is counted.
 */
export async function startSubagentRun(
	session: object,
	dir: () => string | undefined,
	signal?: AbortSignal,
): Promise<() => void> {
	for (let held = subagentStartsHeld(session); held; held = subagentStartsHeld(session)) {
		signal?.throwIfAborted();
		if (!signal) {
			await held;
			continue;
		}
		const aborted = Promise.withResolvers<never>();
		const onAbort = (): void => aborted.reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			await Promise.race([held, aborted.promise]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}
	signal?.throwIfAborted();
	return countSubagentRun(session, dir());
}

/**
 * How many subagent runs of the session `session` manages are under way ({@link startSubagentRun}) and write under
 * `dir`, at any depth.
 */
export function subagentRunsUnderway(session: object, dir: string): number {
	const counts = runs.get(session);
	if (!counts) return 0;
	const root = path.resolve(dir);
	let underway = 0;
	for (const [written, count] of counts) {
		if (written === root || written.startsWith(`${root}${path.sep}`)) underway += count;
	}
	return underway;
}
