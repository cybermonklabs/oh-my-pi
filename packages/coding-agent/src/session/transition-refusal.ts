/**
 * A refused session transition reaching a worker's unhandled-rejection handler. The main thread's process-wide handler
 * consults the interceptor `refuseSessionTransition` registers (agent-session.ts); a worker thread has its own handler,
 * which ends the worker by default, so it applies the same narrow rule itself.
 */
import { logger } from "@oh-my-pi/pi-utils";

/**
 * Whether `reason` is a refused session transition (`SessionTransitionReentryError`). Read by name, so a worker entry
 * point need not load the session runtime to tell.
 */
export function isSessionTransitionRefusal(reason: unknown): reason is Error {
	return reason instanceof Error && reason.name === "SessionTransitionReentryError";
}

/**
 * Install a worker's unhandled-rejection handling (a Bun worker ends on an unhandled rejection unless a `process`
 * listener takes it; a `globalThis` event's `preventDefault()` does not keep it): a refused session transition that a
 * caller dropped (an async wrapper's derived promise) is logged and keeps the worker; any other rejection is logged and
 * rethrown, so it still ends the worker as before.
 */
export function installWorkerRefusalHandling(): void {
	process.on("unhandledRejection", (reason: unknown) => {
		if (isSessionTransitionRefusal(reason)) {
			logger.warn("Session transition refused, and no caller handled the refusal", { error: reason.message });
			return;
		}
		logger.error("Unhandled rejection in subagent worker", { err: reason });
		throw reason;
	});
}
