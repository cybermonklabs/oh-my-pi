/**
 * Small pieces the runtime thread services share: callback and unsubscribe
 * shapes as they cross a link, quiet settling of fire-and-forget calls, and
 * per-worker cleanup of registrations workers made on main objects.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { ThreadId } from "../identity";
import { rpcNote } from "../rpc";

/** Fire-and-forget callback the other thread may implement asynchronously. */
export type WireCallback<A extends unknown[]> = (...args: A) => void | Promise<void>;

/** Unsubscribe handed back across the link; may return a promise on the receiving side. */
export type WireUnsubscribe = () => void | Promise<void>;

/** Swallow a rejection of a fire-and-forget cross-thread call (closed link, dead receiver). */
export function ignoreSettle(result: unknown): void {
	if (result instanceof Promise) result.catch(() => {});
}

/** Wrap an unsubscribe received from main as a plain sync one. */
export function localUnsubscribe(unsubscribe: WireUnsubscribe): () => void {
	return () => ignoreSettle(unsubscribe());
}

/**
 * The unsubscribe of a subscription a worker opens on main with an awaited call (`open`), for the worker at once: it
 * does not wait for main. Main serves a worker's frames in the order the worker sent them, so the subscription is in
 * place on main before main serves any later call or notification of this worker. An unsubscribe before main answered
 * runs once the answer lands. A failed open (a closed link) leaves nothing to undo; it is logged with `label`.
 */
export function openedOnMain(label: string, open: Promise<WireUnsubscribe>): () => void {
	let closed = false;
	let opened: WireUnsubscribe | undefined;
	open.then(
		unsubscribe => {
			if (closed) ignoreSettle(unsubscribe());
			else opened = unsubscribe;
		},
		(error: unknown) =>
			logger.warn("Could not open a subscription on main", { subscription: label, error: String(error) }),
	);
	return () => {
		if (closed) return;
		closed = true;
		const unsubscribe = opened;
		opened = undefined;
		if (unsubscribe) ignoreSettle(unsubscribe());
	};
}

/**
 * `off` as a run-once function that forgets `off` after it ran. A worker that subscribed
 * keeps its proxy of the returned function for as long as its own listener's scope
 * lives, while `off` usually holds main's proxy of that listener: each thread's export
 * would keep the other's alive forever (neither GC sees the cycle) unless main lets go
 * of `off` once the subscription ended.
 */
export function releasingOnce(off: () => void): () => void {
	let pending: (() => void) | undefined = off;
	return () => {
		const run = pending;
		pending = undefined;
		run?.();
	};
}

/**
 * Track a subscription a worker holds on a main object in `subscriptions` (released when
 * the worker exits); returns its unsubscribe, run-once. The worker calls it with a
 * notification (`rpcNote`): the call returns at once, and main runs it in the order of the
 * worker's frames, so nothing the worker sends after it reaches the subscription.
 */
export function trackWorkerSubscription(subscriptions: Set<() => void>, off: () => void): () => void {
	return rpcNote(trackWorkerRelease(subscriptions, off));
}

/**
 * {@link trackWorkerSubscription} whose unsubscribe a worker calls without waiting for main: the call posts its
 * request and returns, for code inside a turn (see {@link localUnsubscribe}).
 */
export function trackWorkerRelease(subscriptions: Set<() => void>, off: () => void): () => void {
	const unsubscribe = releasingOnce(() => {
		subscriptions.delete(unsubscribe);
		off();
	});
	subscriptions.add(unsubscribe);
	return unsubscribe;
}

/**
 * Undo functions of one service's worker registrations (listeners, sinks,
 * subscriptions), by worker; released when the worker exits so main never
 * calls into a closed link forever.
 */
export class PeerCleanups {
	readonly #name: string;
	readonly #byPeer = new Map<ThreadId, Set<() => void>>();

	constructor(name: string) {
		this.#name = name;
	}

	/** Track `off` for `threadId`'s lifetime; the returned function runs it at most once. */
	track(threadId: ThreadId, off: () => void): () => void {
		let cleanups = this.#byPeer.get(threadId);
		if (!cleanups) {
			cleanups = new Set();
			this.#byPeer.set(threadId, cleanups);
		}
		const owner = cleanups;
		const stop = releasingOnce(() => {
			owner.delete(stop);
			off();
		});
		owner.add(stop);
		return stop;
	}

	/** Run and forget every cleanup tracked for `threadId`. */
	release(threadId: ThreadId): void {
		const cleanups = this.#byPeer.get(threadId);
		if (!cleanups) return;
		this.#byPeer.delete(threadId);
		for (const stop of cleanups) {
			try {
				stop();
			} catch (error) {
				logger.warn("Thread service cleanup failed", { service: this.#name, threadId, error: String(error) });
			}
		}
	}
}
