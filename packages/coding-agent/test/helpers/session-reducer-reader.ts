import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	fullReadSessionReducer,
	type SessionReducer,
	type SessionReducerWindowPlan,
	type SessionReducerWindowCache,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";

/** Reducer reads for a complete-history test double; partial-session tests must use a real SessionManager. */
export function sessionReducerReader(entries: () => readonly unknown[]) {
	function readReducer<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		query: Query,
		now = Date.now(),
	): Answer {
		const all = entries() as readonly SessionEntry[];
		return fullReadSessionReducer(reducer, all, all, now, query);
	}
	return {
		readReducer,
		isHistoryLoaded: () => true,
		async readReducerWindow<State, Answer, Query>(
			reducer: SessionReducer<State, Answer, Query>,
			query: Query,
			_plan: (state: State, query: Query) => SessionReducerWindowPlan,
			now = Date.now(),
			_cache?: SessionReducerWindowCache,
		): Promise<Answer> {
			return readReducer(reducer, query, now);
		},
	};
}
