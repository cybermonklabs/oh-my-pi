import { isPromise } from "node:util/types";
import { describeThrown, warn } from "./logger";

export function logListenerFailure(warning: string | ((message: string) => void), error: unknown): void {
	try {
		const { message } = describeThrown(error);
		if (typeof warning === "string") warn(warning, { error: message });
		else warning(message);
	} catch {
		// A diagnostic must not interrupt observer delivery.
	}
}

type ObserverWarning<T> = string | ((message: string, listener: T) => void) | null;

function reportObserverFailure<T>(warning: ObserverWarning<T>, error: unknown, listener: T): void {
	if (warning === null) return;
	logListenerFailure(typeof warning === "string" ? warning : message => warning(message, listener), error);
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
	warning: ObserverWarning<T>,
): void {
	for (const listener of listeners) {
		try {
			const result = invoke(listener);
			if ((typeof result === "object" && result !== null) || typeof result === "function") {
				observeRejection(result, error => {
					reportObserverFailure(warning, error, listener);
				});
			}
		} catch (error) {
			reportObserverFailure(warning, error, listener);
		}
	}
}
