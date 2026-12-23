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
import { SYSTEM_PROMPT_CUSTOM_TYPE, SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE } from "./append-only-system-prompt";
import { DATE_CWD_REMINDER_CUSTOM_TYPE, dateCwdPlacementsReducer } from "./date-cwd-reminder";
import {
	restorableTurnReducer,
	SESSION_EXIT_CUSTOM_TYPE,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
	turnTailReducer,
} from "./exit-diagnostics";
import {
	GOAL_MODE_CONTEXT_MESSAGE_TYPE,
	MODEL_FALLBACK_NOTICE_TYPE,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	REWIND_REPORT_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
} from "./messages";
import { MODEL_MENTION_ENTRY_TYPE, modelMentionsReducer } from "./model-mentions";
import {
	branchFactsReducer,
	compactionCountReducer,
	MEMORY_SNAPSHOT_ENTRY_TYPE,
	MODEL_COOLDOWN_ENTRY_TYPE,
	memorySnapshotReducer,
	modeNotesReducer,
	newestThinkingLevelReducer,
	PROVIDER_FALLBACKS_ENTRY_TYPE,
	requestedModelRoleReducer,
	samplingOverridesReducer,
	sessionFactsReducer,
} from "./open-facts";
import { promptCacheReducer } from "./prompt-cache-observation";
import { imageDropsReducer } from "./provider-image-budget";
import { demotedReasoningRefusalsReducer, PROVIDER_REFUSAL_CUSTOM_TYPE } from "./provider-refusal";
import { SCHEDULED_PROMPTS_CUSTOM_TYPE, scheduledPromptsReducer } from "./scheduled-prompts";
import { modelContextReducer } from "./session-context";
import {
	MODEL_CANDIDATES_ENTRY_TYPE,
	SELECTOR_FALLBACK_SERVED_ENTRY_TYPE,
	TODO_HUD_STATE_CUSTOM_TYPE,
	USER_TODO_EDIT_CUSTOM_TYPE,
} from "./session-entries";
import { addSessionReducerLoader } from "./session-reducer-loaders";
import { type AnySessionReducer, registerSessionReducer, type SessionReducerOptions } from "./session-reducers";
import { promptHoldWritesReducer, promptRecordsReducer, toolDefinitionsReducer } from "./session-tools";
import { journaledPromptsReducer } from "./stored-system-prompt";
import { lastMessageReducer, turnPersistenceReducer } from "./turn-persistence";
import { usageReducer } from "./session-usage";

/**
 * The core reducers and their registration options. One without `reads` keeps entries or entry positions, which an
 * entry of any kind can change.
 */
export function coreSessionReducers(): [AnySessionReducer, SessionReducerOptions][] {
	const promptHolds = [
		`custom:${SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE}`,
		"custom:system-prompt-hold",
		"custom:system-prompt-held-settings",
		"custom:system-prompt-hold-end",
	];
	const reducers: [unknown, SessionReducerOptions][] = [
		[autoresearchControlReducer, { reads: ["custom:autoresearch-control"] }],
		[turnPersistenceReducer, {}],
		[
			modeNotesReducer,
			{
				reads: [
					"reset_boundary",
					`custom_message:${PLAN_MODE_CONTEXT_MESSAGE_TYPE}`,
					`custom_message:${GOAL_MODE_CONTEXT_MESSAGE_TYPE}`,
				],
			},
		],
		[promptHoldWritesReducer, { reads: promptHolds }],
		[modelContextReducer, {}],
		[usageReducer, {}],
		[
			restorableTurnReducer,
			{ reads: ["message", "custom_message", "reset_boundary", `custom:${SESSION_EXIT_CUSTOM_TYPE}`] },
		],
		[
			turnTailReducer,
			{ reads: ["message", `custom:${SESSION_EXIT_CUSTOM_TYPE}`, `custom:${TOOL_EXECUTION_START_CUSTOM_TYPE}`] },
		],
		[lastMessageReducer, { reads: ["message", "custom_message"] }],
		[
			todoReducer,
			{
				reads: [
					"message:toolResult",
					`custom:${USER_TODO_EDIT_CUSTOM_TYPE}`,
					`custom:${TODO_HUD_STATE_CUSTOM_TYPE}`,
				],
			},
		],
		[recallReducer, {}],
		[
			promptRecordsReducer,
			{ reads: [...promptHolds, `custom:${SYSTEM_PROMPT_CUSTOM_TYPE}`, "custom:tool-definitions-digest"] },
		],
		[journaledPromptsReducer, { reads: [`custom:${SYSTEM_PROMPT_CUSTOM_TYPE}`] }],
		[toolDefinitionsReducer, { reads: ["custom:tool-definitions"] }],
		[
			promptCacheReducer,
			{
				reads: [
					"message:assistant",
					"model_usage",
					"compaction",
					"reset_boundary",
					`custom:${SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE}`,
					"custom:tool-definitions-digest",
				],
			},
		],
		[
			sessionFactsReducer,
			{
				reads: [
					"session_init",
					"message",
					"custom_message",
					"branch_summary",
					"mode_change",
					"compaction",
					"reset_boundary",
					`custom:${PROVIDER_FALLBACKS_ENTRY_TYPE}`,
					`custom:${MODEL_COOLDOWN_ENTRY_TYPE}`,
				],
			},
		],
		[
			branchFactsReducer,
			{
				reads: [
					"message",
					"credential_pin",
					"model_change",
					"thinking_level_change",
					"service_tier_change",
					"mode_change",
					"reset_boundary",
					`custom:${SELECTOR_FALLBACK_SERVED_ENTRY_TYPE}`,
					`custom:${SYSTEM_PROMPT_CUSTOM_TYPE}`,
					`custom:${MODEL_CANDIDATES_ENTRY_TYPE}`,
					`custom_message:${MODEL_FALLBACK_NOTICE_TYPE}`,
					`custom_message:${REWIND_REPORT_MESSAGE_TYPE}`,
				],
			},
		],
		[requestedModelRoleReducer, { reads: ["model_change"] }],
		[newestThinkingLevelReducer, { reads: ["thinking_level_change"] }],
		[memorySnapshotReducer, { reads: [`custom:${MEMORY_SNAPSHOT_ENTRY_TYPE}`] }],
		[samplingOverridesReducer, { reads: ["sampling_change"] }],
		[compactionCountReducer, { reads: ["compaction"] }],
		[modelMentionsReducer, { reads: [`custom:${MODEL_MENTION_ENTRY_TYPE}`] }],
		[dateCwdPlacementsReducer, { reads: ["reset_boundary", `custom:${DATE_CWD_REMINDER_CUSTOM_TYPE}`] }],
		[imageDropsReducer, { reads: ["custom:provider-image-drop"] }],
		[demotedReasoningRefusalsReducer, { reads: [`custom:${PROVIDER_REFUSAL_CUSTOM_TYPE}`] }],
		[atomRefsReducer, { reads: ["message:user", "message:custom"] }],
		[secretIdsReducer, { reads: ["message:user", `custom_message:${SKILL_PROMPT_MESSAGE_TYPE}`] }],
		[scheduledPromptsReducer, { reads: [`custom:${SCHEDULED_PROMPTS_CUSTOM_TYPE}`] }],
		[memoryTranscriptReducer, { settings: memoryTranscriptSettings }],
	];
	return reducers as [AnySessionReducer, SessionReducerOptions][];
}

let coreReducerList: readonly AnySessionReducer[] | undefined;

/** The core reducers alone ({@link coreSessionReducers}), listed on first use, once their modules have loaded. */
export function coreReducers(): readonly AnySessionReducer[] {
	coreReducerList ??= coreSessionReducers().map(([reducer]) => reducer);
	return coreReducerList;
}

let coreReducerSet: ReadonlySet<object> | undefined;

/**
 * Whether `reducer` is a core reducer. Each was checked to read neither field a prune changes (a tool result's
 * `content` and `prunedAt`), so a prune reaches it as its appended record alone; no other reducer promises that.
 */
export function isCoreReducer(reducer: object): boolean {
	coreReducerSet ??= new Set(coreReducers());
	return coreReducerSet.has(reducer);
}

addSessionReducerLoader(() => {
	for (const [reducer, options] of coreSessionReducers()) registerSessionReducer(reducer, options);
});
