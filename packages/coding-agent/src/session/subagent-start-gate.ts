/**
 * A move of a session's directory and the subagent runs of that session, which write their transcripts under it. A
 * move holds the session's new runs ({@link holdSubagentStarts}) from before it checks for live children until it,
 * and any rollback of it, is over. A run waits out such a hold before it takes the directory it writes in
 * ({@link startSubagentRun}), and counts as under way until it ends ({@link subagentRunsUnderway}), so a move that
 * holds the session after a run started sees that run. A session is named by its session manager.
 */

interface Hold {
	count: number;
	readonly over: PromiseWithResolvers<void>;
}

const holds = new WeakMap<object, Hold>();
const runs = new WeakMap<object, number>();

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
 * Wait until no move holds the session `session` manages, then count a run of it as under way until the returned end
 * is called. The last check and the count are one synchronous step: a move that holds the session after it sees the
 * run, and a run that waited reads the session's directory once the move is over. An abort of `signal` ends the wait
 * with its reason, and nothing is counted.
 */
export async function startSubagentRun(session: object, signal?: AbortSignal): Promise<() => void> {
	for (let hold = holds.get(session); hold; hold = holds.get(session)) {
		signal?.throwIfAborted();
		if (!signal) {
			await hold.over.promise;
			continue;
		}
		const aborted = Promise.withResolvers<never>();
		const onAbort = (): void => aborted.reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			await Promise.race([hold.over.promise, aborted.promise]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}
	signal?.throwIfAborted();
	runs.set(session, (runs.get(session) ?? 0) + 1);
	let ended = false;
	return () => {
		if (ended) return;
		ended = true;
		const left = (runs.get(session) ?? 1) - 1;
		if (left > 0) runs.set(session, left);
		else runs.delete(session);
	};
}

/** How many subagent runs of the session `session` manages are under way ({@link startSubagentRun}). */
export function subagentRunsUnderway(session: object): number {
	return runs.get(session) ?? 0;
}
