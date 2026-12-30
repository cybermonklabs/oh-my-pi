import { isPromise } from "node:util/types";
import { describeThrown, warn } from "./logger";

export function logListenerFailure(warning: string, error: unknown): void {
	try {
		warn(warning, { error: describeThrown(error).message });
	} catch {
		// A diagnostic must not interrupt observer delivery.
	}
}

type RejectionReporter = (reason: unknown) => void;
const observerRejections = new WeakMap<Promise<unknown>, RejectionReporter[]>();

/** Report a rejection that could not be observed directly, keyed by the exact promise. */
export function consumeObserverRejection(promise: Promise<unknown>, reason: unknown): boolean {
	const reporters = observerRejections.get(promise);
	if (!reporters) return false;
	observerRejections.delete(promise);
	for (const report of reporters) report(reason);
	return true;
}

function observeRejection(result: object, report: RejectionReporter): void {
	if (!isPromise(result)) {
		void Promise.resolve(result).then(undefined, report);
		return;
	}
	try {
		void Promise.prototype.then.call(result, undefined, report);
	} catch (error) {
		// An own then is bypassed, but a hostile constructor or species can prevent attachment.
		const reporters = observerRejections.get(result);
		if (reporters) reporters.push(report);
		else observerRejections.set(result, [report]);
		report(error);
	}
}

/** Deliver on the caller's turn, preserving the supplied collection's iteration semantics. */
export function notifyObservers<T>(
	listeners: Iterable<T>,
	invoke: (listener: T) => unknown,
	warning: string | null,
): void {
	for (const listener of listeners) {
		try {
			const result = invoke(listener);
			if ((typeof result === "object" && result !== null) || typeof result === "function") {
				observeRejection(result, error => {
					if (warning !== null) logListenerFailure(warning, error);
				});
			}
		} catch (error) {
			if (warning !== null) logListenerFailure(warning, error);
		}
	}
}
