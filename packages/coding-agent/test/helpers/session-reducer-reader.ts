import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { FenceAnswerOwner, MaintenanceFenceOwner } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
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
	async function readReducerWindow<State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		query: Query,
		_plan: (state: State, query: Query) => SessionReducerWindowPlan,
		now = Date.now(),
		_cache?: SessionReducerWindowCache,
	): Promise<Answer> {
		return readReducer(reducer, query, now);
	}
	// The whole history is held, so no read meets a fence and the owner of its answer never matters.
	return {
		readReducer,
		readReducerAsync: async <State, Answer, Query>(
			reducer: SessionReducer<State, Answer, Query>,
			query: Query,
			now = Date.now(),
			_cache?: SessionReducerWindowCache,
			_owner?: FenceAnswerOwner,
		): Promise<Answer> => readReducer(reducer, query, now),
		isHistoryLoaded: () => true,
		readReducerWindow,
		readMaintenanceReducerWindow: <State, Answer, Query>(
			reducer: SessionReducer<State, Answer, Query>,
			query: Query,
			plan: (state: State, query: Query) => SessionReducerWindowPlan,
			_owner: MaintenanceFenceOwner,
			now = Date.now(),
			cache?: SessionReducerWindowCache,
		): Promise<Answer> => readReducerWindow(reducer, query, plan, now, cache),
	};
}
