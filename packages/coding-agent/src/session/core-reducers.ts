/**
 * The core session reducers: one per group of readers that run when a session opens. Every process that builds or
 * reads a resume record registers this same list, so the digest a record stores is the same in each. Registration is
 * deferred to the first use of the registry: the reducers' modules can still be loading when this one loads.
 */
import { memoryTranscriptReducer, memoryTranscriptSettings } from "../hindsight/memory-transcript";
import { recallReducer } from "../memory-backend/recall-entry";
import { todoReducer } from "../tools/todo";
import { dateCwdPlacementsReducer } from "./date-cwd-reminder";
import { restorableTurnReducer, turnTailReducer } from "./exit-diagnostics";
import { modelMentionsReducer } from "./model-mentions";
import { branchFactsReducer, sessionFactsReducer } from "./open-facts";
import { promptCacheReducer } from "./prompt-cache-observation";
import { modelContextReducer } from "./session-context";
import { addSessionReducerLoader } from "./session-reducer-loaders";
import { type AnySessionReducer, registerSessionReducer, type SessionReducerOptions } from "./session-reducers";
import { promptRecordsReducer } from "./session-tools";
import { usageReducer } from "./session-usage";

/** The core reducers, each with the options it registers with (the settings its bound reads). */
export function coreSessionReducers(): [AnySessionReducer, SessionReducerOptions][] {
	const reducers: [unknown, SessionReducerOptions][] = [
		[modelContextReducer, {}],
		[usageReducer, {}],
		[restorableTurnReducer, {}],
		[turnTailReducer, {}],
		[todoReducer, {}],
		[recallReducer, {}],
		[promptRecordsReducer, {}],
		[promptCacheReducer, {}],
		[sessionFactsReducer, {}],
		[branchFactsReducer, {}],
		[modelMentionsReducer, {}],
		[dateCwdPlacementsReducer, {}],
		[memoryTranscriptReducer, { settings: memoryTranscriptSettings }],
	];
	return reducers as [AnySessionReducer, SessionReducerOptions][];
}

addSessionReducerLoader(() => {
	for (const [reducer, options] of coreSessionReducers()) registerSessionReducer(reducer, options);
});
