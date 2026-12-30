/**
 * The wait lines of the session store: each wait is said at its interval until it settles.
 *
 * A close, a flush, or a store wait that runs on its own (a drain, a writer flush, a store call) is one wait
 * from before its first step until it settles. While it is pending it says, at each interval, what it waits for: the session
 * and path, how long it has waited, the phase it is in, and a sample of the work still pending. A store step that
 * runs inside that wait only names its phase; it cannot start a second wait or end the first. So a store
 * subclass whose method waits after its base method returned is still said, as the outer phase.
 *
 * The unit is a frame: one running step, in its own async context (AsyncLocalStorage), linked to the frame it
 * started in. Ownership follows the frame, not the wait: a context outlives its step, so a callback registered
 * inside a step can run after that step ended, and siblings run side by side under one wait.
 * - A manager call (a step that names its session) always starts a wait of its own, with its own id, also inside
 *   another call: a call that its caller does not await is a separate operation, and it is said under its own
 *   session and path, not as a step of the call it started in.
 * - A store step joins the nearest frame on its own chain that has not ended, under that frame's wait. With
 *   none (a callback that an ended step registered after its wait's root settled), it starts a wait of its own:
 *   joining the wait of a live sibling would say it under a step it is not part of.
 * - A wait whose root settles while frames under it still run is still said, under its id, until the last of them
 *   ends, a grandchild whose parent ended first included. A second wait for the same held operation would say it
 *   twice, under two ids.
 * - A line describes frames that still run: the newest one's phase, and the pending work of the nearest frame up
 *   its own chain that can read it. A sibling's or an ended frame's queue is not this step's, so with no reader
 *   the count is unknown, not zero. Once the root settled, the line names the oldest frame still running.
 * - A named step outside any running frame ({@link inSessionStorePhase}), such as the rewrite of a session's first
 *   write to disk, is a wait of its own: no call covers it, and untimed it would hold its caller unsaid.
 *
 * Timing changes nothing the caller can observe. Each wrapper returns its step's own result, the same promise
 * object, and attaches no handler to it. An async wrapper adds turns to every await of it: a flush then queued its
 * store drain later than without the timer, and a rewrite started a few microtasks after the flush landed ahead
 * of that drain, so the flush waited for the rewrite and another caller's drain took the flush's error. A handler
 * would also mark a rejection that nobody awaits as handled. So a frame ends when its promise settles, read
 * without a handler (`Bun.peek.status`) whenever the scheduler looks or a step asks for its frame. One shared
 * timer looks at every running wait at least every 100 ms, says each wait at its interval, and drops a wait once
 * its root settled and no frame of it still runs; an ended frame keeps nothing but its parent link.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { logger } from "@oh-my-pi/pi-utils";

/** How long a wait runs before it is said, and the interval at which it is said again. */
export const SESSION_WAIT_SAYS_AFTER_MS = 5_000;

let saysAfterMs = SESSION_WAIT_SAYS_AFTER_MS;

/** Set the interval of every wait line started from now on; `undefined` restores {@link SESSION_WAIT_SAYS_AFTER_MS}. */
export function setSessionWaitSaysAfterMs(ms?: number): void {
	saysAfterMs = ms === undefined || !(ms > 0) ? SESSION_WAIT_SAYS_AFTER_MS : ms;
}

/** The work a phase is waiting on, read when a line is said; `undefined` says the count could not be read. */
export interface SessionStoreWaitPending {
	readonly count: number;
	readonly sample: readonly string[];
}

/** What a wait, or one phase of it, is waiting for. */
export interface SessionStoreWaitStep {
	/** What is being waited for, in words: "the flush of the session", "the drain of <path>". */
	readonly wait: string;
	readonly session?: string;
	readonly path?: string;
	/** Read only when a line is said; it must not block or call out. */
	readonly pending?: () => SessionStoreWaitPending | undefined;
}

const PENDING_SAMPLE = 5;

/**
 * How often the scheduler looks at the running waits, at most. A wait whose frames have all ended is dropped at the
 * next look, so a store call that settled keeps its store and its result reachable for this long, not for a whole
 * says interval: one interval kept every listing read of a startup (up to a megabyte of journal each) for 5 s.
 */
const SWEEP_MS = 100;

/** One running step: the root of a wait, or a store step under it. */
class Frame {
	// Dropped when the frame ends. An async context that a step left behind (a pooled connection opened inside it,
	// a timer it set) keeps its frame for as long as that context lives; it must not keep the session's paths, its
	// store (which a pending reader closes over) or the step's result.
	#step: SessionStoreWaitStep | undefined;
	#wait: Wait | undefined;
	/** The step's promise, once its synchronous part returned one; a step that returned no promise has ended. */
	#result: Promise<unknown> | undefined;
	#ended = false;
	constructor(
		step: SessionStoreWaitStep,
		readonly parent: Frame | undefined,
		wait: Wait,
	) {
		this.#step = step;
		this.#wait = wait;
	}

	/** What this frame waits for. Read only while the frame runs. */
	get step(): SessionStoreWaitStep {
		return this.#step!;
	}

	/** The wait this frame is part of. Read only while the frame runs. */
	get wait(): Wait {
		return this.#wait!;
	}

	/** The step returned: a promise keeps the frame running until it settles; anything else ends it now. */
	returned(result: unknown): void {
		if (result instanceof Promise) this.#result = result;
		else this.#end();
	}

	/** The step threw before it returned. */
	threw(): void {
		this.#end();
	}

	/** Read without a handler, so a rejection nobody awaits stays unhandled, as it was without the timer. */
	get ended(): boolean {
		if (!this.#ended && this.#result && Bun.peek.status(this.#result) !== "pending") this.#end();
		return this.#ended;
	}

	#end(): void {
		this.#ended = true;
		this.#step = undefined;
		this.#wait = undefined;
		this.#result = undefined;
	}

	/** This frame if it still runs, else its nearest ancestor that does. */
	nearestLive(): Frame | undefined {
		let frame: Frame | undefined = this;
		while (frame?.ended) frame = frame.parent;
		return frame;
	}
}

class Wait {
	static #next = 1;
	readonly id = Wait.#next++;
	readonly started = performance.now();
	/** The interval this wait is said at, fixed when it starts. */
	readonly every = saysAfterMs;
	/** The frames started under this wait, in the order they started; the root first. Ended ones leave at a sweep. */
	readonly live = new Set<Frame>();
	#nextSay = this.every;

	/** The frame of the step this wait was started for. */
	readonly root: Frame;

	constructor(
		step: SessionStoreWaitStep,
		readonly session: string | undefined,
	) {
		this.root = new Frame(step, undefined, this);
		this.live.add(this.root);
	}

	/** Drop the frames that ended; whether any still runs. */
	prune(): boolean {
		for (const frame of this.live) if (frame.ended) this.live.delete(frame);
		return this.live.size > 0;
	}

	/** Say the wait if an interval passed since it was last said; once, however many passed (a blocked loop). */
	sayIfDue(now: number): void {
		const waited = now - this.started;
		if (waited < this.#nextSay) return;
		while (this.#nextSay <= waited) this.#nextSay += this.every;
		this.say();
	}

	say(): void {
		const frames = [...this.live];
		const newest = frames.at(-1)!;
		// While the root runs it is frames[0]; after it ended, the oldest frame still running is what is waited for.
		const named = frames[0].step;
		let pending: SessionStoreWaitPending | undefined;
		for (let frame: Frame | undefined = newest; frame; frame = frame.parent) {
			if (frame.ended || !frame.step.pending) continue;
			try {
				pending = frame.step.pending();
			} catch {
				pending = undefined;
			}
			break;
		}
		logger.warn("Still waiting for the session store", {
			waitId: this.id,
			wait: named.wait,
			session: this.session,
			path: named.path,
			waitedMs: Math.round(performance.now() - this.started),
			phase: newest.step.wait,
			phasePath: newest.step.path,
			pending: pending?.count ?? "unknown",
			pendingPaths: pending?.sample.slice(0, PENDING_SAMPLE),
		});
	}
}

/**
 * The waits with a frame still running, and the one timer that looks at them. One timer for all waits, not one per
 * wait: a startup that lists a thousand journals starts a thousand store calls outside any wait, each a wait of its
 * own. The timer runs only while some wait is scheduled, and does not keep the process alive.
 */
const scheduled = new Set<Wait>();
let sweeper: ReturnType<typeof setInterval> | undefined;
let sweepEvery = 0;

function schedule(wait: Wait): void {
	scheduled.add(wait);
	const every = Math.min(SWEEP_MS, wait.every);
	// A shorter says interval than the timer's period would be said late: look as often as the shortest one needs.
	if (sweeper !== undefined && every >= sweepEvery) return;
	if (sweeper !== undefined) clearInterval(sweeper);
	sweepEvery = every;
	sweeper = setInterval(sweep, every);
	sweeper.unref?.();
}

function sweep(): void {
	const now = performance.now();
	for (const wait of scheduled) {
		// The root has ended and no frame under it still runs: the wait is over, and nothing is said.
		if (!wait.prune()) scheduled.delete(wait);
		else wait.sayIfDue(now);
	}
	if (scheduled.size === 0) {
		clearInterval(sweeper);
		sweeper = undefined;
	}
}

const current = new AsyncLocalStorage<Frame>();

/** The nearest running frame of the caller's context, if any. */
function liveFrame(): Frame | undefined {
	return current.getStore()?.nearestLive();
}

/** Whether the caller runs inside a running wait: a step there is a phase, not a wait of its own. */
export function insideSessionStoreWait(): boolean {
	return liveFrame() !== undefined;
}

/** Run `step` in `frame`'s context and return exactly what it returned or threw. */
function runIn<T>(frame: Frame, step: () => T): T {
	let result: T;
	try {
		result = current.run(frame, step);
	} catch (error) {
		frame.threw();
		throw error;
	}
	frame.returned(result);
	return result;
}

/**
 * Name `step` as a phase of the wait the caller runs inside, also when `what` names that wait's session. With no
 * running frame, or inside another session's wait, it is a wait of its own under `what`'s session: a step no call
 * covers (a rewrite that `ensureOnDisk()` or `rollbackMove()` starts) would otherwise hold its caller with no line.
 */
export function inSessionStorePhase<T>(what: SessionStoreWaitStep, step: () => T): T {
	const parent = liveFrame();
	// Another session's step inside this wait is that session's own wait: said under this one, it would name the
	// wrong session.
	if (parent && (what.session === undefined || what.session === parent.wait.session)) {
		return timeSessionStoreWait({ ...what, session: undefined }, step);
	}
	return timeSessionStoreWait(what, step);
}

/**
 * Run `step` as a wait on the session store, and return what it returned. A store step (one that names no session)
 * inside a running frame is a phase of that frame's wait: named while it runs, never said as a wait of its own. Otherwise,
 * and always for a manager call, it is a wait of its own, said at each interval until its promise settles and the
 * frames under it have ended. A wait none of whose frames still runs when `step` returns or throws starts no
 * interval: nothing can join it later, since a step joins only a frame that runs.
 */
export function timeSessionStoreWait<T>(what: SessionStoreWaitStep, step: () => T): T {
	const parent = liveFrame();
	if (parent && what.session === undefined) {
		const phase = new Frame(what, parent, parent.wait);
		parent.wait.live.add(phase);
		return runIn(phase, step);
	}
	const wait = new Wait(what, what.session);
	try {
		return runIn(wait.root, step);
	} finally {
		// A step that returned nothing to await can still have started steps that run on (a drain it did not await).
		if ([...wait.live].some(frame => !frame.ended)) schedule(wait);
	}
}
