/**
 * One timer for each wait on the session store.
 *
 * A close, a flush, or a store wait that runs on its own (a drain, a writer flush) owns one timer from before
 * its first step until it settles. While it is pending it says, at each interval, what it waits for: the session
 * and path, how long it has waited, the phase it is in, and a sample of the work still pending. A store or a
 * manager step that runs inside that wait only names its phase; it cannot start a second timer or stop the first.
 * So a store subclass whose method waits after its base method returned is still said, as the outer phase.
 *
 * The phase stack follows the call through its awaits (AsyncLocalStorage). Work queued earlier by another call
 * runs in that call's context, so a wait on it is said under the phase of the caller that waits.
 *
 * A context outlives its wait: a callback registered inside a wait can run after the wait settled and its timer
 * stopped. A step there starts a timer of its own; joining the settled wait would leave it unsaid. A wait of
 * another session (a manager step whose `session` differs) also starts its own timer, so its lines name it.
 *
 * A wait that crosses to the session storage thread is timed by the thread that waits, from before it sends the
 * request: the storage thread names the phases it runs for that request to the caller's wait
 * ({@link annotateSessionStoreWaits}) and times none of them. A thread blocked in a synchronous call cannot run its
 * timers, so that call's own wait loop says the wait ({@link holdSessionStoreWait}).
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

class Invocation {
	static #next = 1;
	readonly id = Invocation.#next++;
	readonly started = performance.now();
	readonly phases: SessionStoreWaitStep[] = [];
	/** Set when the wait settles and its timer stops; a step that inherits this context later is not its phase. */
	settled = false;
	constructor(readonly root: SessionStoreWaitStep) {}

	say(): void {
		const phase = this.phases.at(-1) ?? this.root;
		// The innermost phase that can say what is pending, else the count is unknown, not zero.
		const reader = [...this.phases].reverse().find(step => step.pending) ?? this.root;
		let pending: SessionStoreWaitPending | undefined;
		try {
			pending = reader.pending?.();
		} catch {
			pending = undefined;
		}
		logger.warn("Still waiting for the session store", {
			waitId: this.id,
			wait: this.root.wait,
			session: this.root.session,
			path: this.root.path,
			waitedMs: Math.round(performance.now() - this.started),
			phase: phase.wait,
			phasePath: phase.path,
			pending: pending?.count ?? "unknown",
			pendingPaths: pending?.sample.slice(0, PENDING_SAMPLE),
		});
	}
}

/**
 * Where the phases of a wait go while another thread owns its timer: the session storage thread serving a client's
 * call names each phase it runs to that client's wait, by the call's invocation ({@link annotateSessionStoreWaits}).
 */
export interface SessionStoreWaitAnnotation {
	/** `step` began as a phase; the returned function ends it, and only its first call counts. */
	enter(step: SessionStoreWaitStep): () => void;
}

/** A call this thread serves for a wait another thread owns and times. */
class Annotated {
	live = true;
	constructor(readonly annotation: SessionStoreWaitAnnotation) {}
}

const current = new AsyncLocalStorage<Invocation | Annotated>();

/**
 * The wait whose timer still runs in the caller's context, if any: an invocation of this thread that has not settled,
 * or a call this thread still serves for a wait another thread times.
 */
function liveWait(): Invocation | Annotated | undefined {
	const outer = current.getStore();
	if (outer instanceof Annotated) return outer.live ? outer : undefined;
	return outer && !outer.settled ? outer : undefined;
}

/** Whether the caller runs inside a wait that already has a timer: a step there is a phase, not a wait of its own. */
export function insideSessionStoreWait(): boolean {
	return liveWait() !== undefined;
}

/** The interval at which a wait started now is said ({@link setSessionWaitSaysAfterMs}). */
export function sessionWaitSaysAfterMs(): number {
	return saysAfterMs;
}

/**
 * Name `step` as a phase of the wait the caller runs inside; with none, run it untimed. For a step that is worth
 * naming inside a wait but is not a wait of its own, such as the publish of a rewrite.
 */
export async function inSessionStorePhase<T>(what: SessionStoreWaitStep, step: () => Promise<T> | T): Promise<T> {
	return liveWait() ? timeSessionStoreWait(what, step) : step();
}

/**
 * Run `step` as a wait on the session store. Inside another live wait of the same session (or a store step, which
 * names no session) it is a phase of that wait: named while it runs, with no timer of its own. Otherwise it is a
 * wait of its own, said at each interval until it settles, also when `step` throws before it returns a promise.
 */
export async function timeSessionStoreWait<T>(what: SessionStoreWaitStep, step: () => Promise<T> | T): Promise<T> {
	const outer = liveWait();
	if (outer instanceof Annotated) {
		// The owner of the wait runs on another thread, and its timer says it: name the phase there, time nothing here.
		const end = outer.annotation.enter(what);
		try {
			return await step();
		} finally {
			end();
		}
	}
	if (outer && (what.session === undefined || what.session === outer.root.session)) {
		outer.phases.push(what);
		try {
			return await step();
		} finally {
			const at = outer.phases.lastIndexOf(what);
			if (at !== -1) outer.phases.splice(at, 1);
		}
	}
	const invocation = new Invocation(what);
	const timer = setInterval(() => invocation.say(), saysAfterMs);
	timer.unref?.();
	try {
		return await current.run(invocation, step);
	} finally {
		invocation.settled = true;
		clearInterval(timer);
	}
}

/**
 * Run `step` for a wait another thread owns and times. Every wait inside it is a phase given to `annotation`, and no
 * timer starts here: the owner says one line per interval, with these phases. Once `step` settled, a wait that starts
 * in its context (work it queued) belongs to this thread alone and is a wait of its own, with its own timer. A phase
 * still open when `step` settled stays with `annotation`, whose owner must time it from then on, since the other
 * thread's wait ended with the call (the session storage thread's `ClientWait.settle`).
 */
export async function annotateSessionStoreWaits<T>(
	annotation: SessionStoreWaitAnnotation,
	step: () => Promise<T> | T,
): Promise<T> {
	const context = new Annotated(annotation);
	try {
		return await current.run(context, step);
	} finally {
		context.live = false;
	}
}

/** A synchronous wait its own wait loop says ({@link holdSessionStoreWait}). */
export interface SessionStoreSyncWait {
	/** Say the wait's line now. */
	say(): void;
	/** The wait ended; only the first call counts. */
	end(): void;
}

/**
 * A wait whose caller blocks synchronously (a synchronous call to another thread), so no timer of its thread can run
 * until it returns: its wait loop says it, at {@link sessionWaitSaysAfterMs}. Inside a live wait it may join (as
 * {@link timeSessionStoreWait} joins one), `step` is a phase of it and `say` says that wait's line, with its id;
 * otherwise it is a wait of its own, with an id of its own.
 */
export function holdSessionStoreWait(step: SessionStoreWaitStep): SessionStoreSyncWait {
	const outer = liveWait();
	let ended = false;
	if (outer instanceof Annotated) {
		// The owner of that wait runs on another thread, and its timer says it: name the phase, say nothing here.
		const end = outer.annotation.enter(step);
		return { say: () => {}, end };
	}
	if (outer && (step.session === undefined || step.session === outer.root.session)) {
		outer.phases.push(step);
		return {
			say: () => outer.say(),
			end: () => {
				if (ended) return;
				ended = true;
				const at = outer.phases.lastIndexOf(step);
				if (at !== -1) outer.phases.splice(at, 1);
			},
		};
	}
	const invocation = new Invocation(step);
	return {
		say: () => {
			if (!ended) invocation.say();
		},
		end: () => {
			ended = true;
			invocation.settled = true;
		},
	};
}
