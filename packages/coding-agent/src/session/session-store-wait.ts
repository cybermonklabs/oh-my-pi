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

const current = new AsyncLocalStorage<Invocation>();

/** The wait whose timer still runs in the caller's context, if any. */
function liveWait(): Invocation | undefined {
	const invocation = current.getStore();
	return invocation && !invocation.settled ? invocation : undefined;
}

/** Whether the caller runs inside a wait that already has a timer: a step there is a phase, not a wait of its own. */
export function insideSessionStoreWait(): boolean {
	return liveWait() !== undefined;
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
