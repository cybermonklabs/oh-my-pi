/**
 * Small facts readers take from a session's entries, as folds: one over every entry of the file
 * ({@link sessionFactsReducer}), ones over the branch ({@link branchFactsReducer}, {@link requestedModelRoleReducer},
 * {@link newestThinkingLevelReducer}, {@link memorySnapshotReducer}, {@link compactionCountReducer}) and the newest
 * sampling snapshot ({@link samplingOverridesReducer}). Each field names the reader it replaces.
 */
import { extractHttpStatusFromError, isRecord } from "@oh-my-pi/pi-utils";
import type { CompletedRewindState } from "../tools/checkpoint";
import {
	checkpointStartedAtFromEntry,
	completedRewindFromEntry,
	isSuccessfulCheckpointEntry,
} from "./checkpoint-entries";
import { SYSTEM_PROMPT_CUSTOM_TYPE } from "./append-only-system-prompt";
import { setOwnField } from "./cold-entries";
import { approvedPlanFileOf, coldJournaledPrompt, isEvalActivityEntry } from "./cold-message";
import { GOAL_MODE_CONTEXT_MESSAGE_TYPE, MODEL_FALLBACK_NOTICE_TYPE, PLAN_MODE_CONTEXT_MESSAGE_TYPE } from "./messages";
import { type ModelCandidates, readModelCandidatesEntry } from "./retry-fallback-chains";
import {
	EPHEMERAL_MODEL_CHANGE_ROLE,
	MODEL_CANDIDATES_ENTRY_TYPE,
	isRouterModelChange,
	type ModelChangeEntry,
	PREWALK_MODEL_CHANGE_ROLE,
	SELECTOR_FALLBACK_SERVED_ENTRY_TYPE,
	type SamplingOverrides,
	TEMPORARY_MODEL_CHANGE_ROLE,
	type SessionEntry,
	type SessionInitEntry,
} from "./session-entries";
import { movesConversation } from "./session-listing";
import { pastReducerBound, type SessionReducer } from "./session-reducers";
import { type SessionTransferDetails, sessionTransferDetails } from "./session-transfer-marker";

/** A cooldown the session's router recorded, kept in its transcript so a resume in a new process keeps it. */
export const MODEL_COOLDOWN_ENTRY_TYPE = "model-cooldown";

export interface ModelCooldownEntryData {
	/** The cooling route (`provider/id` with its `@upstream`), if present. */
	route?: string;
	untilMs: number;
	cause?: string;
	/** Only walks read the route's cooldown (`RouteFailure.walkOnly`); absent for one that holds every request. */
	walkOnly?: true;
	/** A rate limit caused it (`RouteFailure.rateLimited`); absent for another cause and in files of older versions. */
	rateLimited?: true;
}

/** Whether a rate limit caused a stored cooldown; one of a version without the flag shows it in its cause's text. */
export function cooldownRateLimited({ rateLimited, cause }: ModelCooldownEntryData): true | undefined {
	if (rateLimited) return true;
	return cause?.startsWith("error: ") && extractHttpStatusFromError({ message: cause }) === 429 ? true : undefined;
}

/**
 * Custom session entry holding `{ version: 1, fallbacks: ProviderFallback[] }`: the fallbacks the session's provider
 * state keeps (an endpoint rejected part of a request with a 400, so the provider leaves it out of that model's
 * requests there), written each time they change, but a `cache_control` fallback (`provider-fallback-record.ts`). The
 * newest record on any branch is the session's: a process that reads the session puts those fallbacks back before it
 * sends anything.
 */
export const PROVIDER_FALLBACKS_ENTRY_TYPE = "provider-fallbacks";

/** State of {@link sessionFactsReducer}. */
export interface SessionFactsState {
	/** The newest `session_init` entry, whose contract `extractSessionInit` gives. */
	init?: SessionInitEntry;
	conversationalHistory: boolean;
	assistantWritten: boolean;
	explicitMode: boolean;
	compactions: number;
	transfer?: SessionTransferDetails;
	providerFallbacks?: { entryId: string; fallbacks: unknown[] };
	/** Each recorded cooldown, in file order; a bounded state drops those over by its build time. */
	cooldowns: { entryId: string; data: ModelCooldownEntryData }[];
	/** The id of the newest entry of the file that moves the conversation. */
	fileTip?: string;
	/** The newest entry on the branch that moves the conversation. */
	branchTip?: SessionEntry;
	/** A bounded state's build time: a read at an earlier time takes no cooldown from it. */
	builtAt?: number;
}

/** What the readers of the whole file give at open. */
export interface SessionFactsAnswer {
	/** The newest `session_init` entry (`extractSessionInit` projects it). */
	sessionInit: SessionInitEntry | undefined;
	/** `hasConversationalHistory`. */
	conversationalHistory: boolean;
	/** Whether the file holds an assistant reply (`AgentSession.#recordSessionExit`). */
	assistantWritten: boolean;
	/** Whether the file holds a mode change (`shouldEnterPlanModeOnStartup`). */
	explicitMode: boolean;
	/** The compactions in the file ("Session compacted N times"). */
	compactions: number;
	/** `lastSessionTransfer`. */
	transfer: SessionTransferDetails | undefined;
	/** The newest well-formed provider fallbacks record (`ProviderFallbackRecord`), before its filters. */
	providerFallbacks: { entryId: string; fallbacks: unknown[] } | undefined;
	/** The recorded cooldowns still running at the read (`AgentSession.#restoreRecordedCooldowns`), in file order. */
	cooldowns: { entryId: string; data: ModelCooldownEntryData }[];
	/** `conversationTip`. */
	conversationTip: SessionEntry | undefined;
}

/** The readers at open of facts over every entry of the file, as one fold. */
export const sessionFactsReducer: SessionReducer<SessionFactsState, SessionFactsAnswer> = {
	id: "core.session-facts",
	version: 1,
	scope: "file",
	retains:
		"the newest session_init, transfer marker and provider fallbacks record, the cooldowns running at the build, the " +
		"compaction count, the conversation tip, and whether the file holds a conversation, a reply and a mode change",
	init: () => ({
		conversationalHistory: false,
		assistantWritten: false,
		explicitMode: false,
		compactions: 0,
		cooldowns: [],
	}),
	step(state, entry, { onPath }) {
		if (entry.type === "session_init") state.init = entry;
		else if (entry.type === "message") {
			const { role } = entry.message;
			if (role === "user" || role === "assistant") state.conversationalHistory = true;
			if (role === "assistant") state.assistantWritten = true;
		} else if (entry.type === "mode_change") state.explicitMode = true;
		else if (entry.type === "compaction") state.compactions++;
		const transfer = sessionTransferDetails(entry);
		if (transfer) state.transfer = transfer;
		if (entry.type === "custom" && entry.customType === PROVIDER_FALLBACKS_ENTRY_TYPE) {
			const data = entry.data;
			if (isRecord(data) && data.version === 1 && Array.isArray(data.fallbacks)) {
				state.providerFallbacks = { entryId: entry.id, fallbacks: data.fallbacks };
			}
		}
		if (entry.type === "custom" && entry.customType === MODEL_COOLDOWN_ENTRY_TYPE) {
			const data = entry.data as ModelCooldownEntryData | undefined;
			if (data && typeof data.untilMs === "number") state.cooldowns.push({ entryId: entry.id, data });
		}
		if (movesConversation(entry)) {
			state.fileTip = entry.id;
			if (onPath) state.branchTip = entry;
		}
	},
	bound(state, builtAt) {
		return { ...state, cooldowns: state.cooldowns.filter(({ data }) => data.untilMs > builtAt), builtAt };
	},
	read(state, now) {
		if (state.builtAt !== undefined && now < state.builtAt) {
			throw pastReducerBound(sessionFactsReducer, "cooldowns at a time before the record was built");
		}
		return {
			sessionInit: state.init,
			conversationalHistory: state.conversationalHistory,
			assistantWritten: state.assistantWritten,
			explicitMode: state.explicitMode,
			compactions: state.compactions,
			transfer: state.transfer,
			providerFallbacks: state.providerFallbacks,
			cooldowns: state.cooldowns.filter(({ data }) => data.untilMs > now),
			conversationTip: state.branchTip && state.branchTip.id === state.fileTip ? state.branchTip : undefined,
		};
	},
	validate: (state): state is SessionFactsState =>
		isRecord(state) &&
		typeof state.conversationalHistory === "boolean" &&
		typeof state.assistantWritten === "boolean" &&
		typeof state.explicitMode === "boolean" &&
		Number.isSafeInteger(state.compactions) &&
		Array.isArray(state.cooldowns),
};

/** The checkpoint a resume restores (`AgentSession.#rehydrateCheckpointRewindState`). */
export type RestoredCheckpoint =
	| { pending: { entryId: string; startedAt: string; messageCount: number } }
	| { completed: CompletedRewindState | undefined };

/** What the branch records after its newest model change that no router move made. */
export interface AfterModelChange {
	/**
	 * The selector's fallback the change recorded gave its first answer: a `selector-fallback-served` entry names the
	 * change. A reply after the change from a run that started before it is the earlier route's, and records nothing.
	 */
	served: boolean;
	/** A `model-fallback-notice` follows the change: a notice the session delivered to the model. */
	noticed: boolean;
}

/** State of {@link branchFactsReducer}. */
export interface BranchFactsState {
	/** By provider, the newest credential pin and the last use of its account. */
	pins: Record<string, { hash: string; lastUsedAt: number }>;
	/**
	 * The newest model change, the newest that no router move made ({@link isRouterModelChange}), and the role of the
	 * newest that is no temporary switch.
	 */
	modelChange?: ModelChangeEntry;
	nonRouterModelChange?: ModelChangeEntry;
	assignedRole?: string;
	/** What follows `nonRouterModelChange` on the branch; both false while the branch holds no such change. */
	afterModelChange: AfterModelChange;
	evalHistory: boolean;
	/** Whether the branch holds a thinking level change, and a service tier change. */
	thinkingChange: boolean;
	serviceTierChange: boolean;
	planApproval?: string;
	modelCandidates?: ModelCandidates;
	messages: number;
	responsesReasoningBoundaries?: Record<string, { through: number; epoch: string }>;
	checkpoint: RestoredCheckpoint;
}

/** What the readers of the branch give at open. */
export interface BranchFactsAnswer {
	/** `SessionManager.getCredentialPins`. */
	credentialPins: Map<string, { hash: string; lastUsedAt: number }>;
	/** `lastModelChangeRole`. */
	lastModelChangeRole: string | undefined;
	/** `SessionManager.getLastModelChange`: router moves are passed over. */
	lastModelChange: ModelChangeEntry | undefined;
	/** What follows `lastModelChange` on the branch (`TurnRecovery`'s announcement of a selector's fallback). */
	afterLastModelChange: AfterModelChange;
	/** `lastModelChangeRole` with `skipEphemeral`. */
	assignedRole: string | undefined;
	/** `SessionManager.getSessionLocalModelChange`: router moves are passed over. */
	sessionLocalModelChange: ModelChangeEntry | undefined;
	/** Whether the branch holds eval activity (`AgentSession.#buildEvalStateContextMessage`). */
	evalHistory: boolean;
	/** Whether the branch holds a thinking level change (`hasThinkingEntry` in sdk.ts). */
	hasThinkingEntry: boolean;
	/** Whether the branch holds a service tier change (`hasServiceTierEntry` in sdk.ts). */
	hasServiceTierEntry: boolean;
	/** The approved plan file the branch records (`AgentSession.#adoptPlanApprovalFromBranch`). */
	planApproval: string | undefined;
	/** `readModelCandidatesEntry`. */
	modelCandidates: ModelCandidates | undefined;
	responsesReasoningBoundaries: BranchFactsState["responsesReasoningBoundaries"];
	/** `AgentSession.#rehydrateCheckpointRewindState`. */
	checkpoint: RestoredCheckpoint;
}

/** The readers at open of facts over the branch, as one fold. */
export const branchFactsReducer: SessionReducer<BranchFactsState, BranchFactsAnswer> = {
	id: "core.branch-facts",
	version: 4,
	scope: "path",
	retains:
		"per provider the newest credential pin, the newest model change, the newest no router move made and the " +
		"assigned role, whether that change's selector fallback recorded its first answer and a model fallback notice " +
		"follows the change, the newest model candidates, plan approval and checkpoint, the message count, and whether " +
		"the branch holds eval activity, a thinking level change and a service tier change",
	init: () => ({
		pins: {},
		afterModelChange: { served: false, noticed: false },
		evalHistory: false,
		thinkingChange: false,
		serviceTierChange: false,
		messages: 0,
		checkpoint: { completed: undefined },
	}),
	step(state, entry) {
		switch (entry.type) {
			case "credential_pin":
				setOwnField(state.pins, entry.provider, {
					hash: entry.hash,
					lastUsedAt: new Date(entry.timestamp).getTime(),
				});
				break;
			case "message": {
				state.messages++;
				const { message } = entry;
				// A cold assistant turn's mark tells it, so its content stays in the store.
				if (isEvalActivityEntry(entry)) state.evalHistory = true;
				if (message.role === "assistant" && Object.hasOwn(state.pins, message.provider)) {
					const pin = state.pins[message.provider]!;
					pin.lastUsedAt = Math.max(pin.lastUsedAt, message.timestamp);
				}
				break;
			}
			case "custom":
				if (
					entry.customType === SELECTOR_FALLBACK_SERVED_ENTRY_TYPE &&
					state.nonRouterModelChange &&
					isRecord(entry.data) &&
					entry.data.entryId === state.nonRouterModelChange.id
				) {
					state.afterModelChange.served = true;
				}
				// A journal-only record holds no reasoning boundary. A cold one's mark says so, which keeps its body in the
				// store.
				if (
					entry.customType === SYSTEM_PROMPT_CUSTOM_TYPE &&
					!coldJournaledPrompt(entry)?.journalOnly &&
					isRecord(entry.data) &&
					isRecord(entry.data.reasoningBoundary) &&
					typeof entry.data.modelKey === "string" &&
					typeof entry.data.reasoningBoundary.through === "number" &&
					Number.isFinite(entry.data.reasoningBoundary.through) &&
					typeof entry.data.reasoningBoundary.epoch === "string"
				) {
					setOwnField((state.responsesReasoningBoundaries ??= {}), entry.data.modelKey, {
						through: entry.data.reasoningBoundary.through,
						epoch: entry.data.reasoningBoundary.epoch,
					});
				}
				break;
			case "custom_message":
				if (state.nonRouterModelChange && entry.customType === MODEL_FALLBACK_NOTICE_TYPE) {
					state.afterModelChange.noticed = true;
				}
				break;
			case "thinking_level_change":
				state.thinkingChange = true;
				break;
			case "service_tier_change":
				state.serviceTierChange = true;
				break;
			case "model_change": {
				state.modelChange = entry;
				if (!isRouterModelChange(entry)) {
					state.nonRouterModelChange = entry;
					state.afterModelChange = { served: false, noticed: false };
				}
				const role = entry.role ?? "default";
				if (role !== EPHEMERAL_MODEL_CHANGE_ROLE && role !== PREWALK_MODEL_CHANGE_ROLE) state.assignedRole = role;
				break;
			}
			case "mode_change":
				if (entry.mode === "plan" || entry.mode === "plan_paused") delete state.planApproval;
				else {
					const approved = approvedPlanFileOf(entry);
					if (approved !== null) state.planApproval = approved;
				}
				break;
			case "reset_boundary":
				delete state.responsesReasoningBoundaries;
				break;
		}
		if (entry.type === "custom" && entry.customType === MODEL_CANDIDATES_ENTRY_TYPE) {
			state.modelCandidates = readModelCandidatesEntry([entry]);
		}
		if (isSuccessfulCheckpointEntry(entry)) {
			state.checkpoint = {
				pending: {
					entryId: entry.id,
					startedAt: checkpointStartedAtFromEntry(entry) ?? entry.timestamp,
					messageCount: state.messages,
				},
			};
		} else {
			const completed = completedRewindFromEntry(entry);
			if (completed) state.checkpoint = { completed };
		}
	},
	read: state => ({
		credentialPins: new Map(Object.entries(state.pins).map(([provider, pin]) => [provider, { ...pin }])),
		lastModelChangeRole: state.modelChange && (state.modelChange.role ?? "default"),
		lastModelChange: state.nonRouterModelChange,
		afterLastModelChange: { ...state.afterModelChange },
		assignedRole: state.assignedRole,
		sessionLocalModelChange:
			state.nonRouterModelChange?.role === TEMPORARY_MODEL_CHANGE_ROLE ||
			state.nonRouterModelChange?.role === PREWALK_MODEL_CHANGE_ROLE
				? state.nonRouterModelChange
				: undefined,
		evalHistory: state.evalHistory,
		hasThinkingEntry: state.thinkingChange,
		hasServiceTierEntry: state.serviceTierChange,
		planApproval: state.planApproval,
		modelCandidates: state.modelCandidates,
		responsesReasoningBoundaries: state.responsesReasoningBoundaries,
		checkpoint: state.checkpoint,
	}),
	validate: (state): state is BranchFactsState =>
		isRecord(state) &&
		isRecord(state.pins) &&
		isRecord(state.afterModelChange) &&
		typeof state.afterModelChange.served === "boolean" &&
		typeof state.afterModelChange.noticed === "boolean" &&
		typeof state.evalHistory === "boolean" &&
		typeof state.thinkingChange === "boolean" &&
		typeof state.serviceTierChange === "boolean" &&
		Number.isSafeInteger(state.messages) &&
		isRecord(state.checkpoint),
};

/**
 * `lastModelChangeRole` with `skipRouterMoves`: the role of the newest model change on the branch that no router move
 * made ({@link isRouterModelChange}), which a resume or a session switch restores. Kept out of the branch facts, whose
 * answer stays exactly the readers it replaced.
 */
export const requestedModelRoleReducer: SessionReducer<{ role?: string }, string | undefined> = {
	id: "core.requested-model-role",
	version: 1,
	scope: "path",
	retains: "the role of the newest model change no router move made",
	init: () => ({}),
	step(state, entry) {
		if (entry.type === "model_change" && !isRouterModelChange(entry)) state.role = entry.role ?? "default";
	},
	read: state => state.role,
	validate: (state): state is { role?: string } =>
		isRecord(state) && (state.role === undefined || typeof state.role === "string"),
};

/** The levels of the newest thinking level change on the branch, as {@link newestThinkingLevelReducer} gives them. */
export interface NewestThinkingLevel {
	thinkingLevel?: string;
	configured?: string;
}

/**
 * The newest thinking level change on the branch, which may lie before the newest compaction's cut: the entry a
 * recorded router move repeats (`TurnRecovery.#repeatThinkingAfterMove`). Undefined while the branch holds none.
 */
export const newestThinkingLevelReducer: SessionReducer<
	{ newest?: NewestThinkingLevel },
	NewestThinkingLevel | undefined
> = {
	id: "core.newest-thinking-level",
	version: 1,
	scope: "path",
	retains: "the levels of the newest thinking level change on the branch",
	init: () => ({}),
	step(state, entry) {
		if (entry.type !== "thinking_level_change") return;
		state.newest = { thinkingLevel: entry.thinkingLevel ?? undefined, configured: entry.configured ?? undefined };
	},
	read: state => state.newest,
	validate: (state): state is { newest?: NewestThinkingLevel } =>
		isRecord(state) &&
		(state.newest === undefined ||
			(isRecord(state.newest) &&
				(state.newest.thinkingLevel === undefined || typeof state.newest.thinkingLevel === "string") &&
				(state.newest.configured === undefined || typeof state.newest.configured === "string"))),
};

/**
 * Custom session entry holding a {@link MemorySnapshot}: the consolidated memory the session's prompt was built from,
 * so a resumed process reuses it instead of rereading files another session may have changed. An entry without one
 * (`/memory clear`) ends the recorded snapshot.
 */
export const MEMORY_SNAPSHOT_ENTRY_TYPE = "memory-snapshot";

/**
 * The consolidated memory a {@link MEMORY_SNAPSHOT_ENTRY_TYPE} entry records, with the memory root it was read under:
 * a session moved to another project must not reuse it.
 */
export interface MemorySnapshot {
	root: string;
	summary: string;
	learned: string;
}

/**
 * The newest {@link MEMORY_SNAPSHOT_ENTRY_TYPE} entry on the branch, read for a memory root: its summary and lessons
 * when it records them under that root; undefined when it records another root or none, and when the branch holds no
 * such entry. The session's first prompt build writes it, so it usually lies before the newest compaction's cut.
 */
export const memorySnapshotReducer: SessionReducer<
	{ snapshot?: MemorySnapshot },
	Omit<MemorySnapshot, "root"> | undefined,
	string
> = {
	id: "core.memory-snapshot",
	version: 1,
	scope: "path",
	retains: "the root, summary and lessons of the newest memory snapshot on the branch",
	init: () => ({}),
	step(state, entry) {
		if (entry.type !== "custom" || entry.customType !== MEMORY_SNAPSHOT_ENTRY_TYPE) return;
		const data = entry.data;
		if (
			isRecord(data) &&
			typeof data.root === "string" &&
			typeof data.summary === "string" &&
			typeof data.learned === "string"
		) {
			state.snapshot = { root: data.root, summary: data.summary, learned: data.learned };
		} else {
			delete state.snapshot;
		}
	},
	read: (state, _now, root) =>
		state.snapshot?.root === root ? { summary: state.snapshot.summary, learned: state.snapshot.learned } : undefined,
	validate: (state): state is { snapshot?: MemorySnapshot } =>
		isRecord(state) &&
		(state.snapshot === undefined ||
			(isRecord(state.snapshot) &&
				typeof state.snapshot.root === "string" &&
				typeof state.snapshot.summary === "string" &&
				typeof state.snapshot.learned === "string")),
};

/** State of {@link samplingOverridesReducer}. */
interface SamplingOverridesState {
	sampling?: SamplingOverrides;
}

/**
 * `SessionManager.getSamplingOverrides`: the newest sampling snapshot in the file, on any branch, so a move to another
 * branch keeps the session's sampling.
 */
export const samplingOverridesReducer: SessionReducer<SamplingOverridesState, SamplingOverrides | undefined> = {
	id: "core.sampling-overrides",
	version: 1,
	scope: "file",
	retains: "the newest sampling snapshot in the session file, on any branch",
	init: () => ({}),
	step(state, entry) {
		if (entry.type === "sampling_change") state.sampling = entry.sampling;
	},
	read: state => state.sampling,
	validate: (state): state is SamplingOverridesState =>
		isRecord(state) &&
		(state.sampling === undefined ||
			(isRecord(state.sampling) && Object.values(state.sampling).every(value => typeof value === "number"))),
};

/** `SessionManager.getCompactionCount`: the compactions on the branch, which the status line shows. */
export const compactionCountReducer: SessionReducer<{ count: number }, number> = {
	id: "core.compaction-count",
	version: 1,
	scope: "path",
	retains: "the count of compactions on the branch",
	init: () => ({ count: 0 }),
	step(state, entry) {
		if (entry.type === "compaction") state.count++;
	},
	read: state => state.count,
	validate: (state): state is { count: number } =>
		isRecord(state) && Number.isSafeInteger(state.count) && (state.count as number) >= 0,
};

/** Mode notes survive compaction, but not a conversation reset. Only these two core note kinds are queried. */
export const modeNotesReducer: SessionReducer<{ plan: boolean; goal: boolean }, boolean, string> = {
	id: "core.mode-notes",
	version: 1,
	scope: "path",
	retains: "whether the current conversation has carried a plan or goal mode note",
	init: () => ({ plan: false, goal: false }),
	step(state, entry) {
		if (entry.type === "reset_boundary") {
			state.plan = false;
			state.goal = false;
		} else if (entry.type === "custom_message") {
			if (entry.customType === PLAN_MODE_CONTEXT_MESSAGE_TYPE) state.plan = true;
			if (entry.customType === GOAL_MODE_CONTEXT_MESSAGE_TYPE) state.goal = true;
		}
	},
	read: (state, _now, kind) => (kind === PLAN_MODE_CONTEXT_MESSAGE_TYPE ? state.plan : state.goal),
	validate: (state): state is { plan: boolean; goal: boolean } =>
		isRecord(state) && typeof state.plan === "boolean" && typeof state.goal === "boolean",
};
