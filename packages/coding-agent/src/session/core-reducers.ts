/**
 * The core session reducers: one per group of readers that run when a session opens. Every process that builds or
 * reads a resume record registers this same list, so the digest a record stores is the same in each. Registration is
 * deferred to the first use of the registry: the reducers' modules can still be loading when this one loads.
 */
import { atomRefsReducer } from "../atoms/session-refs";
import { autoresearchControlReducer } from "../autoresearch/state";
import { memoryTranscriptReducer, memoryTranscriptSettings } from "../hindsight/memory-transcript";
import { recallReducer } from "../memory-backend/recall-entry";
import { secretIdsReducer } from "../secrets/session-secrets";
import { todoReducer } from "../tools/todo";
import { dateCwdPlacementsReducer } from "./date-cwd-reminder";
import { restorableTurnReducer, turnTailReducer } from "./exit-diagnostics";
import { modelMentionsReducer } from "./model-mentions";
import {
	branchFactsReducer,
	compactionCountReducer,
	memorySnapshotReducer,
	modeNotesReducer,
	newestThinkingLevelReducer,
	requestedModelRoleReducer,
	samplingOverridesReducer,
	sessionFactsReducer,
} from "./open-facts";
import { promptCacheReducer } from "./prompt-cache-observation";
import { imageDropsReducer } from "./provider-image-budget";
import { demotedReasoningRefusalsReducer } from "./provider-refusal";
import { scheduledPromptsReducer } from "./scheduled-prompts";
import { modelContextReducer } from "./session-context";
import { addSessionReducerLoader } from "./session-reducer-loaders";
import { type AnySessionReducer, registerSessionReducer, type SessionReducerOptions } from "./session-reducers";
import { promptHoldWritesReducer, promptRecordsReducer, toolDefinitionsReducer } from "./session-tools";
import { lastMessageReducer, turnPersistenceReducer } from "./turn-persistence";
import { usageReducer } from "./session-usage";

/** The core reducers, each with the options it registers with (the settings its bound reads). */
export function coreSessionReducers(): [AnySessionReducer, SessionReducerOptions][] {
	const reducers: [unknown, SessionReducerOptions][] = [
		[autoresearchControlReducer, {}],
		[turnPersistenceReducer, {}],
		[modeNotesReducer, {}],
		[promptHoldWritesReducer, {}],
		[modelContextReducer, {}],
		[usageReducer, {}],
		[restorableTurnReducer, {}],
		[turnTailReducer, {}],
		[lastMessageReducer, {}],
		[todoReducer, {}],
		[recallReducer, {}],
		[promptRecordsReducer, {}],
		[toolDefinitionsReducer, {}],
		[promptCacheReducer, {}],
		[sessionFactsReducer, {}],
		[branchFactsReducer, {}],
		[requestedModelRoleReducer, {}],
		[newestThinkingLevelReducer, {}],
		[memorySnapshotReducer, {}],
		[samplingOverridesReducer, {}],
		[compactionCountReducer, {}],
		[modelMentionsReducer, {}],
		[dateCwdPlacementsReducer, {}],
		[imageDropsReducer, {}],
		[demotedReasoningRefusalsReducer, {}],
		[atomRefsReducer, {}],
		[secretIdsReducer, {}],
		[scheduledPromptsReducer, {}],
		[memoryTranscriptReducer, { settings: memoryTranscriptSettings }],
	];
	return reducers as [AnySessionReducer, SessionReducerOptions][];
}

addSessionReducerLoader(() => {
	for (const [reducer, options] of coreSessionReducers()) registerSessionReducer(reducer, options);
});
