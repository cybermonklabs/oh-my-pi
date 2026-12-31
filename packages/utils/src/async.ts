import { AsyncLocalStorage } from "node:async_hooks";
import { scheduler } from "node:timers/promises";

/**
 * Runs a function, with any arguments after it, in the async context in which this file was first evaluated, and
 * returns what it returns. A timer keeps the async context it is armed in (the value of every `AsyncLocalStorage` store
 * at that moment: the logger's context, a session's scopes) until it runs or is cleared. A timer that one caller arms
 * for later, for an agent that may finish first, keeps that caller's stores, and all they reach, as long. Armed inside
 * this, it keeps the context of this file's first evaluation instead of its caller's; its callback carries what it
 * needs from the caller as plain values.
 *
 * Limit: the context is taken once, when this file (src/async.ts) is first evaluated in the realm (a process or a
 * worker thread). It is empty only when that evaluation runs outside every store: when the first module that imports
 * this file is loaded by a static import at process or worker start, or, as in the CLI and its worker entries, by an
 * import at start before anything enters a store. A host that first loads pi-utils (its root, or any module that
 * imports this file) inside a store of its own keeps that store's value here for the life of the realm, and every
 * timer armed through this runs in that store.
 */
export const inEmptyContext: <R, TArgs extends unknown[]>(fn: (...args: TArgs) => R, ...args: TArgs) => R =
	AsyncLocalStorage.snapshot();

/**
 * Largest delay `setTimeout` (and `timers/promises` `scheduler.wait`)
 * accepts without 32-bit signed overflow: larger values wrap and fire
 * almost immediately instead of sleeping. Chunk day-scale provider waits
 * (e.g. a monthly quota reset parsed from an error hint) so the full
 * duration elapses instead of overflowing the timer.
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Abortable sleep for arbitrarily long delays. Waits longer than
 * {@link MAX_TIMER_DELAY_MS} chunk the sleep into back-to-back timer waits
 * so no single timer overflows; an abort during any chunk rejects like
 * `scheduler.wait`.
 *
 * Uses a monotonic deadline so a timer that wakes prematurely is re-armed for
 * the unelapsed duration instead of shortening the requested sleep.
 */
export async function sleepLong(delayMs: number, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	const deadline = performance.now() + delayMs;
	while (true) {
		const remaining = deadline - performance.now();
		if (!(remaining > 0)) return;
		await scheduler.wait(Math.min(remaining, MAX_TIMER_DELAY_MS), { signal });
		signal?.throwIfAborted();
	}
}

/**
 * Wait for a wall-clock deadline, including time spent suspended. Some platforms
 * exclude suspend from relative timers, so recheck at least once per second.
 */
export async function sleepUntil(deadlineMs: number, signal?: AbortSignal): Promise<void> {
	while (true) {
		signal?.throwIfAborted();
		const remaining = deadlineMs - Date.now();
		if (!(remaining > 0)) return;
		await scheduler.wait(Math.min(remaining, 1_000), { signal });
	}
}

/**
 * Wrap a promise with a timeout and optional abort signal.
 * Rejects with the given error or a new error containing the given message if
 * the timeout fires first. Cleans up all listeners on settlement and keeps
 * `promise` observed even when `signal` is already aborted, so a later
 * rejection is never unhandled.
 */
export function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	timeout: string | Error,
	signal?: AbortSignal,
): Promise<T> {
	if (signal?.aborted) {
		void promise.catch(() => {});
		const reason = signal.reason instanceof Error ? signal.reason : new Error("Aborted");
		return Promise.reject(reason);
	}

	const { promise: wrapped, resolve, reject } = Promise.withResolvers<T>();
	let settled = false;
	const timeoutId = setTimeout(() => {
		if (settled) return;
		settled = true;
		if (signal) signal.removeEventListener("abort", onAbort);
		reject(typeof timeout === "string" ? new Error(timeout) : timeout);
	}, ms);

	const onAbort = () => {
		if (settled) return;
		settled = true;
		clearTimeout(timeoutId);
		reject(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
	};

	if (signal) {
		signal.addEventListener("abort", onAbort, { once: true });
	}

	promise.then(
		value => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutId);
			if (signal) signal.removeEventListener("abort", onAbort);
			resolve(value);
		},
		err => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutId);
			if (signal) signal.removeEventListener("abort", onAbort);
			reject(err);
		},
	);

	return wrapped;
}

/**
 * Coalesces rapid-fire writes into one deferred batch. `push` queues a value
 * and returns a promise for the batch flush; the first push of a batch arms a
 * timer (`delayMs`, or a microtask at 0), and every push before it fires joins
 * the same batch and shares the same promise. Used to keep hot paths off
 * synchronous storage (prompt history, model perf).
 *
 * `unref` lets a long batch window not hold the process open; the owner must
 * then {@link flush} on shutdown or the pending batch is lost.
 */
export class AsyncDrain<T> {
	#queue?: T[];
	#promise = Promise.resolve();
	#flush?: () => void;
	readonly #unref: boolean;

	constructor(
		readonly delayMs: number = 0,
		options?: { unref?: boolean },
	) {
		this.#unref = options?.unref === true;
	}

	/** Queue `value`; `hnd` receives the whole batch when the window closes. */
	push(value: T, hnd: (values: T[]) => Promise<void> | void): Promise<void> {
		let queue = this.#queue;
		if (!queue) {
			const batch: T[] = [];
			this.#queue = batch;
			queue = batch;
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const exec = (): void => {
				if (this.#queue !== batch) return;
				this.#queue = undefined;
				this.#flush = undefined;
				try {
					resolve(hnd(batch));
				} catch (error) {
					reject(error);
				}
			};
			if (this.delayMs > 0) {
				const timer = setTimeout(exec, this.delayMs);
				if (this.#unref) timer.unref();
				this.#flush = () => {
					clearTimeout(timer);
					exec();
				};
			} else {
				this.#flush = exec;
				queueMicrotask(exec);
			}
			this.#promise = promise;
		}
		queue.push(value);
		return this.#promise;
	}

	/** Runs the pending batch handler immediately and returns its completion promise. */
	flush(): Promise<void> {
		this.#flush?.();
		return this.#promise;
	}
}

/**
 * Runs async operations one at a time in call order. Each `run` starts after
 * the previous operation settles (success or failure) and returns that
 * operation's own promise, so a rejected step never poisons the queue. Used by
 * stateful cursors whose concurrent pulls must not interleave.
 */
export class Serial {
	#tail: Promise<unknown> = Promise.resolve();

	run<T>(op: () => Promise<T>): Promise<T> {
		const result = this.#tail.then(op, op);
		this.#tail = result.catch(() => {});
		return result;
	}
}
