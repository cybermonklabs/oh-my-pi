/**
 * Small facts the readers that run at open take from a session's entries, as two folds: one over every entry of the
 * file ({@link sessionFactsReducer}) and one over the branch ({@link branchFactsReducer}). Each field names the reader
 * it replaces.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { CompletedRewindState } from "../tools/checkpoint";
import {
	checkpointStartedAtFromEntry,
	completedRewindFromEntry,
	isSuccessfulCheckpointEntry,
} from "./checkpoint-entries";
import { SYSTEM_PROMPT_CUSTOM_TYPE } from "./append-only-system-prompt";
import { setOwnField } from "./cold-entries";
import { approvedPlanFileOf, isEvalActivityEntry } from "./cold-message";
import { GOAL_MODE_CONTEXT_MESSAGE_TYPE, PLAN_MODE_CONTEXT_MESSAGE_TYPE } from "./messages";
import { type ModelCandidates, readModelCandidatesEntry } from "./retry-fallback-chains";
import {
	EPHEMERAL_MODEL_CHANGE_ROLE,
	MODEL_CANDIDATES_ENTRY_TYPE,
	type ModelChangeEntry,
	PREWALK_MODEL_CHANGE_ROLE,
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
}

/**
 * Custom session entry holding `{ version: 1, fallbacks: ProviderFallback[] }`: the fallbacks the session's provider
 * state keeps (an endpoint rejected part of a request with a 400, so the provider leaves it out of that model's
 * requests there), written each time they change, but a `cache_control` fallback (`provider-fallback-record.ts`). The
 * newest record on any branch is the session's: a process that reads the session puts those fallbacks back before it
 * sends anything.
 */
export const PROVIDER_FALLBACKS_ENTRY_TYPE = "provider-fallbacks";

/** Where the conversation stands: the newest entry that moves it, by its id and time. */
export interface ConversationTip {
	id: string;
	timestamp: string;
}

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
	branchTip?: ConversationTip;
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
	conversationTip: ConversationTip | undefined;
}

/** The readers at open of facts over every entry of the file, as one fold. */
export const sessionFactsReducer: SessionReducer<SessionFactsState, SessionFactsAnswer> = {
	id: "core.session-facts",
	version: 2,
	scope: "file",
	retains:
		"the newest session_init, transfer marker and provider fallbacks record, the cooldowns running at the build, the " +
		"compaction count, the conversation tip's id and time, and whether the file holds a conversation, a reply and a " +
		"mode change",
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
			if (onPath) state.branchTip = { id: entry.id, timestamp: entry.timestamp };
		}
	},
	// Every field in one order: a field the stored JSON leaves out while undefined, set again after the cut, would
	// otherwise take another place in a state built on the previous record than in one built from every entry.
	bound: (state, builtAt) => ({
		init: state.init,
		conversationalHistory: state.conversationalHistory,
		assistantWritten: state.assistantWritten,
		explicitMode: state.explicitMode,
		compactions: state.compactions,
		transfer: state.transfer,
		providerFallbacks: state.providerFallbacks,
		cooldowns: state.cooldowns.filter(({ data }) => data.untilMs > builtAt),
		fileTip: state.fileTip,
		branchTip: state.branchTip,
		builtAt,
	}),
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
			conversationTip: state.branchTip && state.branchTip.id === state.fileTip ? { ...state.branchTip } : undefined,
		};
	},
	validate: (state): state is SessionFactsState =>
		isRecord(state) &&
		typeof state.conversationalHistory === "boolean" &&
		typeof state.assistantWritten === "boolean" &&
		typeof state.explicitMode === "boolean" &&
		Number.isSafeInteger(state.compactions) &&
		Array.isArray(state.cooldowns) &&
		(state.branchTip === undefined ||
			(isRecord(state.branchTip) &&
				typeof state.branchTip.id === "string" &&
				typeof state.branchTip.timestamp === "string")),
};

/** The checkpoint a resume restores (`AgentSession.#rehydrateCheckpointRewindState`). */
export type RestoredCheckpoint =
	| { pending: { entryId: string; startedAt: string; messageCount: number } }
	| { completed: CompletedRewindState | undefined };

/** State of {@link branchFactsReducer}. */
export interface BranchFactsState {
	/** By provider, the newest credential pin and the last use of its account. */
	pins: Record<string, { hash: string; lastUsedAt: number }>;
	/** The newest model change, and the role of the newest that is no temporary switch. */
	modelChange?: ModelChangeEntry;
	assignedRole?: string;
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
	/** `lastModelChangeRole` with `skipEphemeral`. */
	assignedRole: string | undefined;
	/** `SessionManager.getSessionLocalModelChange`. */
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
	version: 2,
	scope: "path",
	retains:
		"per provider the newest credential pin, the newest model change and assigned role, the newest model candidates, " +
		"plan approval and checkpoint, the message count, per model the newest Responses reasoning boundary since the " +
		"newest /clear, and whether the branch holds eval activity, a thinking level change and a service tier change",
	init: () => ({
		pins: {},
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
			case "thinking_level_change":
				state.thinkingChange = true;
				break;
			case "service_tier_change":
				state.serviceTierChange = true;
				break;
			case "model_change": {
				state.modelChange = entry;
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
			case "custom":
				if (
					entry.customType === SYSTEM_PROMPT_CUSTOM_TYPE &&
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
	// Every field in one order, as the session facts' bound gives them.
	bound: state => ({
		pins: state.pins,
		modelChange: state.modelChange,
		assignedRole: state.assignedRole,
		evalHistory: state.evalHistory,
		thinkingChange: state.thinkingChange,
		serviceTierChange: state.serviceTierChange,
		planApproval: state.planApproval,
		modelCandidates: state.modelCandidates,
		messages: state.messages,
		responsesReasoningBoundaries: state.responsesReasoningBoundaries,
		checkpoint: state.checkpoint,
	}),
	read: state => ({
		credentialPins: new Map(Object.entries(state.pins).map(([provider, pin]) => [provider, { ...pin }])),
		lastModelChangeRole: state.modelChange && (state.modelChange.role ?? "default"),
		assignedRole: state.assignedRole,
		sessionLocalModelChange:
			state.modelChange?.role === "temporary" || state.modelChange?.role === PREWALK_MODEL_CHANGE_ROLE
				? state.modelChange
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
		typeof state.evalHistory === "boolean" &&
		typeof state.thinkingChange === "boolean" &&
		typeof state.serviceTierChange === "boolean" &&
		Number.isSafeInteger(state.messages) &&
		isRecord(state.checkpoint),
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
