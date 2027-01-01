/**
 * Temporary artifacts a job's work keeps past its end (a detached spawn's in-memory artifacts directory, kept so a
 * delayed `agent://<id>` handle still resolves), bound to the job's row when the job registers.
 *
 * The job's work deposits a cleanup into its own {@link RetainedArtifactsSlot}; the manager that holds the row calls
 * {@link RetainedArtifacts.release} once, on eviction or disposal. Neither side looks the other up by job id, so a
 * row that is gone, or a later row that reuses the id, never receives another job's artifacts.
 */
import { errorText, logger } from "@oh-my-pi/pi-utils";

/** What a job row holds of its work's retained artifacts (see `AsyncJob.retainedArtifacts`). */
export interface RetainedArtifacts {
	/** Whether it holds artifacts not yet removed. */
	readonly held: boolean;
	/** Remove what it holds, and from then on anything deposited as it arrives. The manager calls it once. */
	release(): Promise<void>;
	/**
	 * Call `listener` once it first holds artifacts (now, if it does). A manager on another thread learns of them
	 * this way; a listener that throws is logged.
	 */
	watchHeld?(listener: () => void): void;
}

/** Log a failure of a retained-artifacts step; never throws, since the step's caller has nothing left to do. */
function warn(message: string, error: unknown, context: Record<string, unknown>): void {
	try {
		logger.warn(message, { ...context, error: errorText(error) });
	} catch {
		// Nothing is left to tell.
	}
}

/** Run `cleanup` now; a failure is logged, never thrown. */
export function runRetainedCleanup(cleanup: () => Promise<void>, context: Record<string, unknown>): void {
	try {
		cleanup().catch(error => warn("Retained artifacts cleanup failed", error, context));
	} catch (error) {
		warn("Retained artifacts cleanup failed", error, context);
	}
}

/**
 * The local slot of one job's retained artifacts. A deposit never throws. The release takes what the slot holds
 * once; a deposit after it is removed at once, since no row keeps it any more.
 */
export class RetainedArtifactsSlot implements RetainedArtifacts {
	readonly #cleanups: Array<() => Promise<void>> = [];
	#released = false;
	#onHeld: (() => void) | undefined;

	get held(): boolean {
		return this.#cleanups.length > 0;
	}

	watchHeld(listener: () => void): void {
		this.#onHeld = listener;
		if (this.held) this.#notifyHeld();
	}

	/** Keep `cleanup` until the release; after the release, run it now. */
	deposit(cleanup: () => Promise<void>): void {
		if (this.#released) {
			runRetainedCleanup(cleanup, { deposited: "after the release" });
			return;
		}
		this.#cleanups.push(cleanup);
		if (this.#cleanups.length === 1) this.#notifyHeld();
	}

	async release(): Promise<void> {
		this.#released = true;
		this.#onHeld = undefined;
		const failures: unknown[] = [];
		for (const cleanup of this.#cleanups.splice(0)) {
			try {
				await cleanup();
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) throw new AggregateError(failures, "Retained artifacts cleanups failed");
	}

	#notifyHeld(): void {
		try {
			this.#onHeld?.();
		} catch (error) {
			warn("Retained artifacts notice failed", error, {});
		}
	}
}
