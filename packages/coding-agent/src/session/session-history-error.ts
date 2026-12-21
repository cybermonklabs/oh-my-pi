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
