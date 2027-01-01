/**
 * Steps a task run's outcome does not depend on: progress reports, snapshots, callbacks, a follow-up hint. Each runs
 * through {@link runOptionalStep}, which neither throws nor leaves a rejection unobserved, so a failing step is logged
 * and the outcome, and every other step, stay as they are.
 */
import { errorText, logger } from "@oh-my-pi/pi-utils";

/** Log that `step` failed with `error`. Never throws: the caller has nothing left to do about it. */
export function warnOptionalStep(step: string, error: unknown, context?: Record<string, unknown>): void {
	try {
		logger.warn(`task: ${step} failed`, { ...context, error: errorText(error) });
	} catch {
		// The log itself failed; the step's failure has nowhere else to go.
	}
}

/** Most thenables {@link settlementOf} adopts one after another: a thenable that fulfils with itself must end. */
const MAX_ADOPTIONS = 32;
const TOO_MANY_ADOPTIONS = `more than ${MAX_ADOPTIONS} thenables in a row fulfilled with a thenable`;

/**
 * A promise of our own that resolves, with no value, once `value` settles (at once when `value` is no thenable), and
 * rejects with `value`'s rejection. Never throws: `value` is read (its `then`, and on a native promise its
 * `constructor`) only inside a `try`, so a getter that throws there rejects this promise instead. `Promise.resolve`
 * and Bun's `Promise.try` do not: both can throw a `constructor` getter's error to their caller. As a native promise
 * would, it waits for a thenable that `value` fulfils with, and heeds only the first call `value` makes back. Unlike
 * one, it rejects after {@link MAX_ADOPTIONS} such thenables in a row, so a cycle cannot hold the thread.
 */
export function settlementOf(value: unknown): Promise<void> {
	return settleWithin(value, MAX_ADOPTIONS);
}

/** `adoptions`: how many more thenables, after `value`, this chain may adopt; a thenable past that rejects. */
function settleWithin(value: unknown, adoptions: number): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	let answered = false;
	const onFulfilled = (inner: unknown): void => {
		if (answered) return;
		answered = true;
		if (inner === null || (typeof inner !== "object" && typeof inner !== "function")) resolve();
		else {
			// In a microtask, as a native promise adopts a thenable, so the stack does not grow with the chain.
			queueMicrotask(() => {
				void settleWithin(inner, adoptions - 1).then(resolve, reject);
			});
		}
	};
	const onRejected = (error: unknown): void => {
		if (answered) return;
		answered = true;
		reject(error);
	};
	try {
		const thenable: { readonly then?: unknown } = Object(value);
		const then = thenable.then;
		if (typeof then !== "function") resolve();
		else if (adoptions < 0) reject(new Error(TOO_MANY_ADOPTIONS));
		else Reflect.apply(then, value, [onFulfilled, onRejected]);
	} catch (error) {
		onRejected(error);
	}
	return promise;
}

/**
 * Observe `value` if it is a promise: a rejection is logged as `step` failing, never left unhandled. Never throws: a
 * `value` that cannot be read (a `then` or `constructor` getter that throws) is logged the same way.
 */
export function observeOptionalStep(step: string, value: unknown, context?: Record<string, unknown>): void {
	if (value === null || (typeof value !== "object" && typeof value !== "function")) return;
	void settlementOf(value).catch(error => warnOptionalStep(step, error, context));
}

/** Run `step` now. A synchronous throw and a rejected promise are both logged; neither reaches the caller. */
export function runOptionalStep(step: string, run: () => unknown, context?: Record<string, unknown>): void {
	try {
		observeOptionalStep(step, run(), context);
	} catch (error) {
		warnOptionalStep(step, error, context);
	}
}
