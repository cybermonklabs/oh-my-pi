/**
 * The work under way in this thread and when it next starts work on its own: what `ctx.pendingWork()` of the
 * session that owns the async job manager reports for its actor. A supervisor reads it to decide whether the
 * actor may be suspended; a false idle or a missing deadline would freeze work or sleep past a wake.
 *
 * Each source of autonomous work joins for as long as it can run or start work, and leaves only once it can do
 * neither: a session from its construction until its disposal has finished, a managed timer registry while it
 * holds a timer or a running callback, a subagent worker thread from its spawn until the thread has stopped. Model
 * calls are read at the process's model-call checkpoint, which every call passes, whoever makes it.
 *
 * Every source is read synchronously on this thread, the thread that runs its work, so nothing changes between the
 * read and the report. A worker thread's own work is not read: main cannot read it synchronously, and a copy sent
 * across the thread boundary can be stale by the time it is read. Each live worker thread counts as one background
 * job instead, so the actor never reads idle while one runs.
 */
import { modelCallsInFlight } from "@oh-my-pi/pi-ai";
import { readHostWork } from "@oh-my-pi/pi-utils/host-work";

/** What one source has under way. */
export interface ActorWorkReading {
	/** Work runs now: a turn or its tail, a callback, a side request, a compaction, a teardown. */
	busy: boolean;
	/** Live work outside a turn that can start one when it ends: owned services, worker threads. */
	backgroundJobs: number;
	/** Epoch ms at which the source next starts work on its own, or undefined when nothing is scheduled. */
	wakeAt: number | undefined;
}

export interface ActorWorkSource {
	actorWork(): ActorWorkReading;
}

export const NO_ACTOR_WORK: ActorWorkReading = Object.freeze({ busy: false, backgroundJobs: 0, wakeAt: undefined });

const sources = new Set<{ readonly source: ActorWorkSource }>();

/** Counts `source` in this thread's actor until the returned release, which is idempotent. */
export function joinActorWork(source: ActorWorkSource): () => void {
	const entry = { source };
	sources.add(entry);
	return () => {
		sources.delete(entry);
	};
}

const RUNNING: ActorWorkSource = { actorWork: () => ({ busy: true, backgroundJobs: 0, wakeAt: undefined }) };

/** Counts one piece of work under way in this thread's actor until the returned release, which is idempotent. */
export function holdActorWork(): () => void {
	return joinActorWork(RUNNING);
}

/** Keeps the hold with the operation even when its original caller stops waiting. */
export function runActorOperation<T>(start: () => T): T {
	const release = holdActorWork();
	let pending = false;
	try {
		const result = start();
		if (result instanceof Promise) {
			void result.then(release, release);
			pending = true;
		}
		return result;
	} finally {
		if (!pending) release();
	}
}

/** The earlier of two wake times, either of which may be unset. */
export function earlierWake(a: number | undefined, b: number | undefined): number | undefined {
	if (a === undefined) return b;
	return b === undefined || b > a ? a : b;
}

/** Folds `readings` into one: busy if any is, their background jobs summed, their earliest wake. */
export function combineActorWork(readings: Iterable<ActorWorkReading>): ActorWorkReading {
	let busy = false;
	let backgroundJobs = 0;
	let wakeAt: number | undefined;
	for (const reading of readings) {
		busy ||= reading.busy;
		backgroundJobs += reading.backgroundJobs;
		wakeAt = earlierWake(wakeAt, reading.wakeAt);
	}
	return { busy, backgroundJobs, wakeAt };
}

/** Everything under way in this thread's actor. */
export function readActorWork(): ActorWorkReading {
	const joined = combineActorWork([readHostWork(), ...Array.from(sources, entry => entry.source.actorWork())]);
	return modelCallsInFlight() > 0 ? { ...joined, busy: true } : joined;
}
