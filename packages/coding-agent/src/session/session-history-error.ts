/**
 * The fence of a session read from its newest compaction on: thrown where a read needs entries before that
 * compaction's cut that the session has not loaded. A session reducer whose read reaches past what its state retains
 * throws it too, naming the reducer and what it needed ({@link pastReducerBound} in `session-reducers.ts`): the
 * caller loads the older entries (a full read at open, an on-demand load later) and reads again, and never answers
 * from a shorter history.
 */
export class SessionHistoryNotLoadedError extends Error {
	constructor(operation: string) {
		super(
			`Cannot ${operation}: the session was read from its newest compaction on, and its older entries are not loaded (SessionManager.loadHistory).`,
		);
		this.name = "SessionHistoryNotLoadedError";
	}
}
