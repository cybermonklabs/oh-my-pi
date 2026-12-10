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
