import { logger } from "@oh-my-pi/pi-utils";

/**
 * A read needs history that its stored reducer state or loaded entries do not retain. The caller must obtain the
 * complete history and retry; it must never answer by folding only the loaded tail from init.
 */
export class SessionHistoryNotLoadedError extends Error {
	/**
	 * Whether the read reached past what a stored reducer state keeps by its bound (`pastReducerBound` in
	 * session-reducers.ts): a refusal the record plans for, which reading the older entries answers. False where the
	 * bodies a caller gives do not match what the state names, and where the loaded entries lack the history.
	 */
	readonly pastBound: boolean;

	constructor(operation: string, pastBound = false) {
		super(
			`Cannot ${operation}: the stored state or loaded entries do not retain the required history. Read the complete session history and retry.`,
		);
		this.name = "SessionHistoryNotLoadedError";
		this.pastBound = pastBound;
	}
}

/**
 * A read was given a history guard (`HistoryGuard`, session-manager.ts) after the guard's callback settled: a fence
 * it met there would reach no counted load of the entries before the cut.
 */
export class HistoryGuardRevokedError extends Error {
	constructor(operation: string) {
		super(`Cannot ${operation}: its history guard ended when the guard's callback settled.`);
		this.name = "HistoryGuardRevokedError";
	}
}

/**
 * Whether `error` is a read of the cut that met the fence with no counted guard left to catch it, or one handed an
 * ended guard: a catch that turns other errors into an answer (a route's cooldown, a refused turn) passes these on.
 */
export function isHistoryGuardFailure(
	error: unknown,
): error is SessionHistoryNotLoadedError | HistoryGuardRevokedError {
	return error instanceof SessionHistoryNotLoadedError || error instanceof HistoryGuardRevokedError;
}

/** Either typed history-guard failure. */
export type HistoryGuardFailure = SessionHistoryNotLoadedError | HistoryGuardRevokedError;

/** Where a guard failure goes once the owner that would have reported it has ended. */
export type HistoryFailureSink = (work: string, error: HistoryGuardFailure) => void;

const reportedFailures = new WeakSet<Error>();

// ACP's stdout carries its protocol and print mode's carries its answer, so the default is stderr.
const writeToStderr: HistoryFailureSink = (work, error) => {
	process.stderr.write(`${work} failed: ${error.message}\n`);
};

let orphanedFailureSink: HistoryFailureSink = writeToStderr;

/**
 * Records that `error` reached a route that reports it (an error notice, a client error, a rejected caller promise,
 * a failed result), so the ledger's flush does not send it to the sink again. Answers whether it is a guard failure.
 */
export function markHistoryFailureReported(error: unknown): error is HistoryGuardFailure {
	if (!isHistoryGuardFailure(error)) return false;
	reportedFailures.add(error);
	return true;
}

/** Whether a route already reported `error` ({@link markHistoryFailureReported}). */
export function isHistoryFailureReported(error: HistoryGuardFailure): boolean {
	return reportedFailures.has(error);
}

/**
 * Installs the process's sink for guard failures whose owner has ended, in place of stderr, and answers the function
 * that puts the earlier sink back.
 */
export function setOrphanedHistoryFailureSink(sink: HistoryFailureSink): () => void {
	const previous = orphanedFailureSink;
	orphanedFailureSink = sink;
	return () => {
		if (orphanedFailureSink === sink) orphanedFailureSink = previous;
	};
}

/** Reports a guard failure of `work` whose owner has ended, through the process's sink. */
export function reportOrphanedHistoryFailure(work: string, error: HistoryGuardFailure): void {
	reportedFailures.add(error);
	orphanedFailureSink(work, error);
}

/**
 * Watches `promise`, which a race, a timeout, a disposal or a caller that does not await it can abandon: a guard
 * failure it settles with goes to `report`, whose route marks it reported; any other rejection of `work` is logged.
 * The promise and its awaiters are unchanged.
 */
export function observeHistoryFailure(
	promise: PromiseLike<unknown>,
	work: string,
	report: (error: HistoryGuardFailure) => void,
): void {
	void Promise.resolve(promise).catch((error: unknown) => {
		if (isHistoryGuardFailure(error)) {
			report(error);
			return;
		}
		logger.warn(`${work} failed`, { error: error instanceof Error ? error.message : String(error) });
	});
}

/** The two members of a session {@link abortDetached} calls. */
interface DetachedAbortSession<Options> {
	abort(options?: Options): Promise<void>;
	emitNotice(level: "error", message: string, source?: string): void;
}

/**
 * Aborts `session` for a caller that cannot receive the abort's result (an `abort()` whose contract returns nothing,
 * a key handler): a fence or an ended guard the abort meets is reported as the error it is; any other failure rejects
 * the returned promise, as the abort's does.
 */
export function abortDetached<Options>(session: DetachedAbortSession<Options>, options?: Options): Promise<void> {
	return session.abort(options).catch((error: unknown) => {
		if (!markHistoryFailureReported(error)) throw error;
		session.emitNotice("error", `Aborting the turn failed: ${error.message}`, "session");
	});
}
