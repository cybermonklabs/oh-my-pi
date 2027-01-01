import { errorText, logger } from "@oh-my-pi/pi-utils";

const pendingCleanups = new Set<Promise<void>>();

/** The text logged for a failed cleanup: an `Error`'s message, else the value's text. Never throws. */
function cleanupErrorText(error: unknown): string {
	try {
		return error instanceof Error ? error.message : errorText(error);
	} catch {
		return errorText(error);
	}
}

/**
 * Keep timed-out cleanup reachable until its resources really settle. A cleanup that fails is logged; logging it
 * cannot throw, so the tracked promise never rejects unobserved.
 */
export function trackLateCleanup(work: Promise<void>, context: Record<string, unknown>): void {
	const tracked = work
		.catch(error => {
			logger.warn("Deferred cleanup failed", { ...context, error: cleanupErrorText(error) });
		})
		.finally(() => pendingCleanups.delete(tracked));
	pendingCleanups.add(tracked);
}
