import { logger } from "@oh-my-pi/pi-utils";

const pendingCleanups = new Set<Promise<void>>();

/** Keep timed-out cleanup reachable until its resources really settle. */
export function trackLateCleanup(work: Promise<void>, context: Record<string, unknown>): void {
	const tracked = work
		.catch(error => {
			logger.warn("Deferred cleanup failed", {
				...context,
				error: error instanceof Error ? error.message : String(error),
			});
		})
		.finally(() => pendingCleanups.delete(tracked));
	pendingCleanups.add(tracked);
}

/**
 * Test seam: settles once every cleanup tracked so far has ended, including those a cleanup starts. A test that
 * waits for this rather than for a duration reads the cleanup's own end, so it cannot pass by sleeping long enough.
 */
export async function whenLateCleanupSettled(): Promise<void> {
	while (pendingCleanups.size > 0) await Promise.allSettled([...pendingCleanups]);
}
