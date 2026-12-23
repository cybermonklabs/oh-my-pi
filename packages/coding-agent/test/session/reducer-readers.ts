/**
 * The core session reducers beside the readers they replace, for tests: for each reducer, the reader's answer over a
 * whole session (the reference, the reader itself or, where the reader is a private method, a copy of it) and the
 * reducer's answer in the same shape, for each query the reducer serves. A test compares a reducer read from a record
 * plus the entries from its cut on with the reference; a read past what the record retains throws
 * `SessionHistoryNotLoadedError`, which {@link reducerAnswers} reports as {@link Fenced}.
 */
import { expect, vi } from "bun:test";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import { collectSecretIdsFromRichText } from "@oh-my-pi/pi-coding-agent/atoms/transform";
import { withoutResumeRecord } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import type { Usage } from "@oh-my-pi/pi-ai";
import { isEvalActivity } from "@oh-my-pi/pi-coding-agent/eval/state";
import {
	type AppendExtractOptions,
	countUserTurns,
	extractMessages,
} from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import {
	appendClaimOf,
	appendDocumentEntities,
	appendRequestText,
	findAppendState,
	nextAppendWindow,
	unfinishedAppendOf,
} from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import { sliceLastTurnsByUserBoundary } from "@oh-my-pi/pi-coding-agent/hindsight/content";
import { memoryTranscriptReducer } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import {
	findUnfinishedRecord,
	fromCodes,
	newestPendingRecord,
	nextDocumentTime,
	nextRetainWindow,
	retainedPosition,
	retainScopes,
	unfinishedRetainOf,
} from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import {
	findConversationRecall,
	findDeliveredRecall,
	findDeliveredRecallChanges,
	findPersistedRecall,
	isRecordedRecall,
	recallReducer,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { secretIdsReducer } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import {
	checkpointStartedAtFromEntry,
	completedRewindFromEntry,
	isSuccessfulCheckpointEntry,
} from "@oh-my-pi/pi-coding-agent/session/checkpoint-entries";
import { approvedPlanFileOf } from "@oh-my-pi/pi-coding-agent/session/cold-message";
import { dateCwdPlacementsReducer, placementOfEntry } from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import {
	MODEL_FALLBACK_NOTICE_TYPE,
	readSkillPromptDetails,
	SKILL_PROMPT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	collectPendingToolCalls,
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	describePendingToolCalls,
	hasRestorableTurn,
	interruptedTurnAbortOf,
	readSessionExit,
	restorableTurnReducer,
	sessionExitFollowsLastMessage,
	turnTailReducer,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { modelMentionsReducer, readModelMentions } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import {
	branchFactsReducer,
	compactionCountReducer,
	MODEL_COOLDOWN_ENTRY_TYPE,
	PROVIDER_FALLBACKS_ENTRY_TYPE,
	requestedModelRoleReducer,
	type SessionFactsAnswer,
	samplingOverridesReducer,
	sessionFactsReducer,
} from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { observePromptCache, promptCacheReducer } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import { readModelCandidatesEntry } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import {
	SCHEDULED_PROMPTS_CUSTOM_TYPE,
	type ScheduledPromptsEntryData,
	scheduledPromptsOf,
	scheduledPromptsReducer,
} from "@oh-my-pi/pi-coding-agent/session/scheduled-prompts";
import {
	buildSessionContext,
	getLatestCompactionEntry,
	modelContextReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	type CompactionEntry,
	entriesAfterLatestReset,
	isRouterModelChange,
	PREWALK_MODEL_CHANGE_ROLE,
	type ResumeRecord,
	type SamplingOverrides,
	SELECTOR_FALLBACK_SERVED_ENTRY_TYPE,
	type SessionEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import {
	conversationTip,
	extractSessionInit,
	hasConversationalHistory,
	lastModelChangeRole,
	SessionEntryIndex,
	type SessionManager,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type AnySessionReducer,
	foldSessionReducers,
	fullReadSessionReducer,
	readSessionReducer,
	reducerResumeBase,
	type SessionEntryReader,
	type SessionReducer,
	type SessionReducerWindowCache,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import {
	promptDigestOfEntry,
	type PromptRecordsAnswer,
	promptRecordsReducer,
	toolsDigestOfEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-tools";
import {
	journaledPromptDigestOf,
	journaledPromptsReducer,
	storedPromptOfEntry,
} from "@oh-my-pi/pi-coding-agent/session/stored-system-prompt";
import { lastSessionTransfer } from "@oh-my-pi/pi-coding-agent/session/session-transfer-marker";
import { isUsageWindowBoundary, usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import {
	getLatestTodoPhasesFromEntries,
	getTodoHudVisibility,
	todoReducer,
} from "@oh-my-pi/pi-coding-agent/tools/todo";
import { cloneJsonTree, structuredCloneDeep } from "@oh-my-pi/pi-utils";
import { branchTimeReducer, branchTimesFullRead, branchTimesInWindow } from "./session-reducers-extension";

/** The scopes, texts, digests and banks the generators write, and one each that they never write. */
export const RECALL_SCOPES = ["scope-a", "scope-b", "scope-z", "memory"];
export const RECALL_TEXTS = ["recall one", "recall two", "recall three", "recall never"];
export const PROMPT_DIGESTS = ["d0", "d1", "d2", "dz"];
export const RETAIN_BANKS = ["bank-a", "bank-b", "bank-z"];
const FALLBACK_MODEL = { api: "anthropic-messages" as const, provider: "anthropic", model: "m" };
const APPEND_OPTIONS: AppendExtractOptions = { cwd: "/work", excludePatterns: [], editMode: "replace" as never };
/** The retain window settings the reads ask for: the defaults of `hindsight.retainEveryNTurns` and overlap turns. */
const RETAIN = { everyNTurns: 3, overlapTurns: 2 };

/** A read a reducer could not serve from a record: it threw `SessionHistoryNotLoadedError`. */
export interface Fenced {
	readonly fenced: string;
}

export function isFenced(value: unknown): value is Fenced {
	return typeof value === "object" && value !== null && "fenced" in value;
}

/** A session as a reader sees it: every entry in file order, the branch, and the read's time. */
export interface ReaderView {
	readonly all: readonly SessionEntry[];
	readonly path: readonly SessionEntry[];
	readonly now: number;
}

/** One reducer, with each of its queries, the reference reader for each, and the reducer's answer in its shape. */
export interface ReducerCase {
	readonly reducer: AnySessionReducer;
	/** The query of each read, by name; a reducer with one read has the name "". */
	readonly queries: (view: ReaderView) => Record<string, unknown>;
	readonly reference: (view: ReaderView, name: string) => unknown;
	readonly project: (answer: never, view: ReaderView, name: string) => unknown;
}

const one = () => ({ "": undefined });

/** `forEachActiveModelUsage` of session-stats.ts, as the usage reducer replaced it. */
export function activeModelUsage(branch: readonly SessionEntry[]): Usage[] {
	const latestCompaction = getLatestCompactionEntry(branch);
	const compactionIndex = latestCompaction ? branch.lastIndexOf(latestCompaction) : -1;
	let resetIndex = -1;
	for (let index = branch.length - 1; index > compactionIndex; index--) {
		if (branch[index]!.type === "reset_boundary") {
			resetIndex = index;
			break;
		}
	}
	let startIndex = 0;
	if (resetIndex > compactionIndex) {
		startIndex = resetIndex + 1;
	} else if (latestCompaction) {
		const firstKeptIndex = branch.findIndex(entry => entry.id === latestCompaction.firstKeptEntryId);
		startIndex = firstKeptIndex >= 0 ? firstKeptIndex : compactionIndex + 1;
		while (startIndex > 0 && !isUsageWindowBoundary(branch[startIndex - 1]!)) startIndex--;
	}
	const usage: Usage[] = [];
	for (let index = startIndex; index < branch.length; index++) {
		const entry = branch[index]!;
		if (entry.type === "model_usage") usage.push(entry.usage);
	}
	return usage;
}

/** `SessionTools.#recordedHold`, as the prompt records reducer replaced it. */
function recordedHold(branch: readonly SessionEntry[], entries: readonly SessionEntry[], digest: string) {
	const other = branch.findLastIndex(entry => {
		const recorded = promptDigestOfEntry(entry);
		return recorded !== null && recorded !== digest;
	});
	let since: number | undefined;
	let boundSince: number | undefined;
	let settings = new Map<string, unknown>();
	let holds = new Set<string>();
	for (let index = other < 0 ? 0 : entries.indexOf(branch[other]!) + 1; index < entries.length; index++) {
		const entry = entries[index]!;
		if (entry.type !== "custom") continue;
		const data = entry.data as Record<string, unknown> | undefined;
		if (entry.customType === "system-prompt-hold-end" && data?.digest === digest) {
			since = undefined;
			boundSince = undefined;
			settings = new Map();
			holds = new Set();
			continue;
		}
		if (entry.customType === "system-prompt-hold" && data?.digest === digest && typeof data.since === "number") {
			since = Math.min(data.since, since ?? data.since);
			if (data.toldInFull !== true) boundSince = Math.min(data.since, boundSince ?? data.since);
		}
		if (
			entry.customType === "system-prompt-held-settings" &&
			data?.digest === digest &&
			typeof data.hold === "string" &&
			Array.isArray(data.settings)
		) {
			holds.add(data.hold);
			for (const record of data.settings as { id: string }[])
				if (!settings.has(record.id)) settings.set(record.id, record);
		}
	}
	if (since === undefined) return undefined;
	return { since: boundSince ?? since, settings, holds, toldInFull: boundSince === undefined && settings.size === 0 };
}

/** `SessionManager.getCredentialPins` over `branch`. */
export function credentialPins(branch: readonly SessionEntry[]) {
	const pins = new Map<string, { hash: string; lastUsedAt: number }>();
	for (const entry of branch) {
		if (entry.type === "credential_pin") {
			pins.set(entry.provider, { hash: entry.hash, lastUsedAt: new Date(entry.timestamp).getTime() });
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			const pin = pins.get(entry.message.provider);
			if (pin) pin.lastUsedAt = Math.max(pin.lastUsedAt, entry.message.timestamp);
		}
	}
	return pins;
}

/** `AgentSession.#rehydrateCheckpointRewindState` over `branch`. */
function checkpoint(branch: readonly SessionEntry[]) {
	let completed: unknown;
	let pending: { entryId: string; startedAt: string; messageCount: number } | undefined;
	let messageCount = 0;
	for (const entry of branch) {
		if (entry.type === "message") messageCount++;
		if (isSuccessfulCheckpointEntry(entry)) {
			completed = undefined;
			pending = {
				entryId: entry.id,
				startedAt: checkpointStartedAtFromEntry(entry) ?? entry.timestamp,
				messageCount,
			};
			continue;
		}
		const done = completedRewindFromEntry(entry);
		if (done) {
			completed = done;
			pending = undefined;
		}
	}
	return pending ? { pending } : { completed };
}

/** `AgentSession.#adoptPlanApprovalFromBranch` over `branch`. */
function planApproval(branch: readonly SessionEntry[]): string | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type !== "mode_change") continue;
		if (entry.mode === "plan" || entry.mode === "plan_paused") return undefined;
		const approved = approvedPlanFileOf(entry);
		if (approved !== null) return approved;
	}
	return undefined;
}

/** The append documents `bank`'s claims name in `entries`. */
function appendDocuments(entries: readonly SessionEntry[], bank: string): string[] {
	const documents = new Set<string>();
	for (const entry of entries) {
		const claim = appendClaimOf(entry, bank);
		if (claim) documents.add(fromCodes(claim.documentCodes));
	}
	return [...documents].sort();
}

/** The saved secret ids `SessionSecrets.load` collected from `branch` before `core.secret-ids` answered it. */
export function referencedSecretIds(branch: readonly SessionEntry[]): string[] {
	const ids = new Set<string>();
	for (const entry of branch) {
		if (entry.type === "message" && entry.message.role === "user" && entry.message.richText) {
			for (const id of collectSecretIdsFromRichText(entry.message.richText)) ids.add(id);
		} else if (
			entry.type === "custom_message" &&
			entry.customType === SKILL_PROMPT_MESSAGE_TYPE &&
			entry.attribution === "user"
		) {
			const details = readSkillPromptDetails(entry.details);
			if (!details) continue;
			for (const rich of [details.richText, details.argsRichText]) {
				if (!rich) continue;
				for (const id of collectSecretIdsFromRichText(rich)) ids.add(id);
			}
		}
	}
	return [...ids];
}

/** The newest scheduled-prompt snapshot among `entries` (the whole file), as `PromptScheduler` read it before. */
export function newestScheduledPrompts(entries: readonly SessionEntry[]): ScheduledPromptsEntryData {
	const newest = entries.findLast(
		entry => entry.type === "custom" && entry.customType === SCHEDULED_PROMPTS_CUSTOM_TYPE,
	);
	return newest?.type === "custom" ? scheduledPromptsOf(newest.data) : { nextId: 1, prompts: [] };
}

/**
 * The newest sampling snapshot among `entries` (the whole file, every branch), as `SessionManager.getSamplingOverrides`
 * read it before.
 */
export function newestSamplingOverrides(entries: readonly SessionEntry[]): SamplingOverrides | undefined {
	const newest = entries.findLast(entry => entry.type === "sampling_change");
	return newest?.type === "sampling_change" ? newest.sampling : undefined;
}

/** The compactions on `path`, as `SessionManager.getCompactionCount` counted them before (`SessionEntryIndex`). */
export function branchCompactionCount(path: readonly SessionEntry[]): number {
	return path.filter(entry => entry.type === "compaction").length;
}

const CASES: readonly ReducerCase[] = [
	{
		reducer: modelContextReducer as unknown as AnySessionReducer,
		queries: one,
		reference: ({ all, path }) => buildSessionContext([...all], path.at(-1)?.id ?? null),
		project: answer => answer,
	},
	{
		reducer: usageReducer as unknown as AnySessionReducer,
		queries: one,
		reference: ({ all, path }) => {
			const index = new SessionEntryIndex();
			for (const entry of all) index.insert(entry);
			return { totals: index.usageSnapshot(), activeModelUsage: activeModelUsage(path) };
		},
		project: answer => answer,
	},
	{
		reducer: restorableTurnReducer as unknown as AnySessionReducer,
		queries: one,
		reference: ({ path, now }) => ({
			restorable: hasRestorableTurn(path),
			abort: createInterruptedTurnAbortMessage(path, FALLBACK_MODEL, { now }),
			assumedAbort: createInterruptedTurnAbortMessage(path, FALLBACK_MODEL, { assumeExit: true, now }),
		}),
		project: (answer: Parameters<typeof interruptedTurnAbortOf>[0]) => ({
			restorable: answer.restorable,
			abort: interruptedTurnAbortOf(answer, FALLBACK_MODEL),
			assumedAbort: interruptedTurnAbortOf(answer, FALLBACK_MODEL, { assumeExit: true }),
		}),
	},
	{
		reducer: turnTailReducer as unknown as AnySessionReducer,
		queries: () => ({ "process-exit": "process-exit", fork: "fork" }),
		reference: ({ path, now }, name) => ({
			pendingToolCalls: collectPendingToolCalls(path),
			pendingWarning: describePendingToolCalls(path),
			interruptedToolResults: createInterruptedToolResults(path, name as "process-exit" | "fork", now),
			exitFollowsLastMessage: sessionExitFollowsLastMessage(path),
			exit: path.map(readSessionExit).findLast(exit => exit),
		}),
		project: answer => answer,
	},
	{
		reducer: todoReducer as unknown as AnySessionReducer,
		queries: one,
		reference: ({ path }) => {
			const phases = getLatestTodoPhasesFromEntries([...path]);
			return { phases, hud: getTodoHudVisibility([...path], phases) };
		},
		project: answer => answer,
	},
	{
		reducer: recallReducer as unknown as AnySessionReducer,
		queries: () =>
			Object.fromEntries(
				RECALL_SCOPES.map(scope => [scope, { scope, texts: scope === "memory" ? [] : RECALL_TEXTS }]),
			),
		reference: ({ path }, scope) => ({
			persisted: findPersistedRecall({ getBranch: () => [...path] }, scope),
			conversation: findConversationRecall(path, () => scope),
			delivered: findDeliveredRecall(path, () => scope),
			newestDelivered: findDeliveredRecall(path),
			changes: findDeliveredRecallChanges(path, () => scope),
			recorded: (scope === "memory" ? [] : RECALL_TEXTS).map(text => isRecordedRecall(path, text)),
		}),
		project: answer => answer,
	},
	{
		reducer: promptRecordsReducer as unknown as AnySessionReducer,
		queries: () => Object.fromEntries(PROMPT_DIGESTS.map(digest => [digest, digest])),
		reference: ({ all, path }, digest) => {
			const stored = new Map<string, unknown>();
			for (const entry of path) {
				const prompt = storedPromptOfEntry(entry);
				if (prompt) stored.set(prompt.digest, prompt);
			}
			const newest = (read: (entry: SessionEntry) => string | undefined | null) => {
				for (let index = path.length - 1; index >= 0; index--) {
					const value = read(path[index]!);
					if (value !== null) return value;
				}
				return undefined;
			};
			return {
				recordedPromptDigest: newest(promptDigestOfEntry),
				recordedToolsDigest: newest(toolsDigestOfEntry),
				storedPrompt: stored.get(digest),
				hold: recordedHold(path, all, digest),
			};
		},
		project: answer => answer,
	},
	{
		reducer: journaledPromptsReducer as unknown as AnySessionReducer,
		queries: () => Object.fromEntries(PROMPT_DIGESTS.map(digest => [digest, digest])),
		// A scan of every record of the file, on any branch, for one that stores the digest's blocks.
		reference: ({ all }, digest) => all.some(entry => journaledPromptDigestOf(entry) === digest),
		project: answer => answer,
	},
	{
		reducer: promptCacheReducer as unknown as AnySessionReducer,
		queries: one,
		reference: ({ path }) => observePromptCache(path),
		project: answer => answer,
	},
	{
		reducer: sessionFactsReducer as unknown as AnySessionReducer,
		queries: one,
		reference: ({ all, path, now }) => {
			let providerFallbacks: { entryId: string; fallbacks: unknown[] } | undefined;
			for (const entry of all) {
				if (entry.type !== "custom" || entry.customType !== PROVIDER_FALLBACKS_ENTRY_TYPE) continue;
				const data = entry.data as { version?: unknown; fallbacks?: unknown } | undefined;
				if (data?.version === 1 && Array.isArray(data.fallbacks)) {
					providerFallbacks = { entryId: entry.id, fallbacks: data.fallbacks };
				}
			}
			return {
				sessionInit: extractSessionInit(all),
				conversationalHistory: hasConversationalHistory(all),
				assistantWritten: all.some(entry => entry.type === "message" && entry.message.role === "assistant"),
				explicitMode: all.some(entry => entry.type === "mode_change"),
				compactions: all.filter(entry => entry.type === "compaction").length,
				transfer: lastSessionTransfer(all),
				providerFallbacks,
				cooldowns: all.flatMap(entry => {
					if (entry.type !== "custom" || entry.customType !== MODEL_COOLDOWN_ENTRY_TYPE) return [];
					const data = entry.data as { untilMs?: unknown } | undefined;
					return data && typeof data.untilMs === "number" && data.untilMs > now ? [entry.id] : [];
				}),
				conversationTip: conversationTip(all, path)?.id,
			};
		},
		project: (answer: {
			sessionInit: SessionEntry | undefined;
			cooldowns: { entryId: string }[];
			conversationTip: SessionEntry | undefined;
		}) => ({
			...answer,
			sessionInit: answer.sessionInit ? extractSessionInit([answer.sessionInit]) : null,
			cooldowns: answer.cooldowns.map(cooldown => cooldown.entryId),
			conversationTip: answer.conversationTip?.id,
		}),
	},
	{
		reducer: branchFactsReducer as unknown as AnySessionReducer,
		queries: one,
		reference: ({ path }) => {
			let sessionLocalModelChange: SessionEntry | undefined;
			for (let index = path.length - 1; index >= 0; index--) {
				const entry = path[index]!;
				if (entry.type !== "model_change") continue;
				sessionLocalModelChange =
					entry.role === "temporary" || entry.role === PREWALK_MODEL_CHANGE_ROLE ? entry : undefined;
				break;
			}
			// The newest model change no router move made, and what the branch records after it.
			let lastModelChange: SessionEntry | undefined;
			const servedChanges = new Set<unknown>();
			let noticed = false;
			for (let index = path.length - 1; index >= 0; index--) {
				const entry = path[index]!;
				if (entry.type === "model_change") {
					if (isRouterModelChange(entry)) continue;
					lastModelChange = entry;
					break;
				}
				if (entry.type === "custom" && entry.customType === SELECTOR_FALLBACK_SERVED_ENTRY_TYPE) {
					servedChanges.add((entry.data as { entryId?: unknown } | undefined)?.entryId);
				} else if (entry.type === "custom_message" && entry.customType === MODEL_FALLBACK_NOTICE_TYPE) {
					noticed = true;
				}
			}
			return {
				credentialPins: credentialPins(path),
				lastModelChangeRole: lastModelChangeRole(path),
				lastModelChange,
				// Both false while the branch holds no model change.
				afterLastModelChange: lastModelChange
					? { served: servedChanges.has(lastModelChange.id), noticed }
					: { served: false, noticed: false },
				assignedRole: lastModelChangeRole(path, { skipEphemeral: true }),
				sessionLocalModelChange,
				evalHistory: path.some(entry => entry.type === "message" && isEvalActivity(entry.message)),
				hasThinkingEntry: path.some(entry => entry.type === "thinking_level_change"),
				hasServiceTierEntry: path.some(entry => entry.type === "service_tier_change"),
				planApproval: planApproval(path),
				modelCandidates: readModelCandidatesEntry(path),
				checkpoint: checkpoint(path),
			};
		},
		project: answer => answer,
	},
	{
		reducer: requestedModelRoleReducer as unknown as AnySessionReducer,
		queries: one,
		reference: ({ path }) => lastModelChangeRole(path, { skipRouterMoves: true }),
		project: answer => answer,
	},
	{
		reducer: samplingOverridesReducer as unknown as AnySessionReducer,
		queries: one,
		reference: ({ all }) => newestSamplingOverrides(all),
		project: answer => answer,
	},
	{
		reducer: compactionCountReducer as unknown as AnySessionReducer,
		queries: one,
		reference: ({ path }) => branchCompactionCount(path),
		project: answer => answer,
	},
	{
		reducer: modelMentionsReducer as unknown as AnySessionReducer,
		queries: one,
		reference: ({ path }) => readModelMentions(path),
		project: answer => answer,
	},
	{
		reducer: dateCwdPlacementsReducer as unknown as AnySessionReducer,
		queries: one,
		reference: ({ path }) => entriesAfterLatestReset(path).flatMap(entry => placementOfEntry(entry) ?? []),
		project: answer => answer,
	},
	{
		reducer: secretIdsReducer as unknown as AnySessionReducer,
		queries: one,
		reference: ({ path }) => referencedSecretIds(path),
		project: answer => answer,
	},
	{
		reducer: scheduledPromptsReducer as unknown as AnySessionReducer,
		queries: one,
		reference: ({ all }) => newestScheduledPrompts(all),
		project: answer => answer,
	},
	{
		reducer: memoryTranscriptReducer as unknown as AnySessionReducer,
		queries: ({ all }) => {
			const queries: Record<string, unknown> = { "": { recallTurns: 3 } };
			const banks = new Set([...RETAIN_BANKS, ...retainScopes(all).keys()]);
			for (const scope of banks) {
				queries[`${scope}:retain`] = { scope, retain: RETAIN };
				queries[`${scope}:forced`] = { scope, retain: { ...RETAIN, forced: true } };
				queries[`${scope}:append`] = {
					scope,
					append: { everyNTurns: RETAIN.everyNTurns, options: APPEND_OPTIONS },
				};
				for (const documentId of appendDocuments(all, scope)) {
					queries[`${scope}:document:${documentId}`] = { scope, documentId, documentText: true };
				}
			}
			return queries;
		},
		reference: ({ all, now }, name) => {
			const answer: Record<string, unknown> = {
				userTurns: countUserTurns(all),
				documentTime: nextDocumentTime(all, now),
			};
			if (name === "") {
				answer.recallMessages = sliceLastTurnsByUserBoundary(extractMessages(all, 0), 3);
				return answer;
			}
			const [scope, kind, ...rest] = name.split(":") as [string, string, ...string[]];
			const position = retainedPosition(all, scope);
			answer.retained = {
				entryId: position.index === -1 ? undefined : all[position.index]!.id,
				start: position.start,
			};
			const unfinished = findUnfinishedRecord(all, scope);
			if (unfinished) {
				const { index, lastIndex, ...record } = unfinished;
				answer.unfinished = { ...record, entryId: all[index]!.id, lastEntryId: all[lastIndex]!.id };
				// The window a retain sends again, as Hindsight's retain read it from the whole session before the
				// reducer answered it.
				if (unfinished.kind === "retain") answer.unfinishedRetain = unfinishedRetainOf(all, unfinished);
				else answer.unfinishedAppend = unfinishedAppendOf(all, unfinished);
			}
			answer.newestPending = newestPendingRecord(all, scope);
			if (kind === "retain") answer.retainWindow = nextRetainWindow(all, scope, RETAIN);
			if (kind === "forced") answer.retainWindow = nextRetainWindow(all, scope, { ...RETAIN, forced: true });
			if (kind === "append") {
				answer.appendWindow = nextAppendWindow(all, scope, RETAIN.everyNTurns, APPEND_OPTIONS).map(
					({ index: _index, ...record }) => record,
				);
			}
			if (kind === "document") {
				const documentId = rest.join(":");
				answer.appendState = findAppendState(all, scope, documentId);
				answer.documentText = appendRequestText(all, scope, documentId, true, []);
				answer.documentEntities = appendDocumentEntities(all, scope, documentId, []);
			}
			return answer;
		},
		project: answer => answer,
	},
];

/**
 * The branch-time reader of a relay extension (`session-reducers-extension.ts`) beside its reducer, which a test
 * compares as an extension's reducer once it registers it: the first time of each event on the branch, in the window
 * the reader's consumer reads.
 */
export const BRANCH_TIME_CASE: ReducerCase = {
	reducer: branchTimeReducer as unknown as AnySessionReducer,
	queries: one,
	reference: ({ path, now }) => branchTimesInWindow(branchTimesFullRead(path), now),
	project: answer => answer,
};

/** The model a session runs, which the call sites pass as an abort's model when the branch has no reply. */
const SESSION_MODEL = { api: "openai-responses" as const, provider: "openai", model: "session-model" };

/** A read of `reducer` for `query`, as one way of reading a session gives it. */
export type ReducerRead = <State, Answer, Query>(reducer: SessionReducer<State, Answer, Query>, query: Query) => Answer;

/**
 * What the open-time call sites that read through reducers give, from `read`: `AgentSession.restoreInterruptedTurn`
 * (whether a turn is restorable, its abort with an assumed exit, the results of its cut-off calls) and
 * `AgentSession.switchSession` (the abort after a recorded exit, the model candidates, whether the branch changed
 * the thinking level and the service tier, and the saved secret ids it authorizes, as the SDK's open does), with the
 * session's model as the abort's fallback.
 */
export function callSiteAnswers(read: ReducerRead) {
	const restorable = read(restorableTurnReducer, undefined);
	const facts = read(branchFactsReducer, undefined);
	return {
		restorable: restorable.restorable,
		restoreAbort: interruptedTurnAbortOf(restorable, SESSION_MODEL, { assumeExit: true }),
		restoreResults: read(turnTailReducer, undefined).interruptedToolResults,
		switchAbort: interruptedTurnAbortOf(restorable, SESSION_MODEL),
		modelCandidates: facts.modelCandidates,
		hasThinkingEntry: facts.hasThinkingEntry,
		hasServiceTierEntry: facts.hasServiceTierEntry,
		secretIds: read(secretIdsReducer, undefined),
	};
}

/** The same answers from the readers those call sites read before, over `branch` at `now`. */
export function callSiteReaders(branch: readonly SessionEntry[], now: number) {
	return {
		restorable: hasRestorableTurn(branch),
		restoreAbort: createInterruptedTurnAbortMessage(branch, SESSION_MODEL, { assumeExit: true, now }),
		restoreResults: createInterruptedToolResults(branch, "process-exit", now),
		switchAbort: createInterruptedTurnAbortMessage(branch, SESSION_MODEL, { now }),
		modelCandidates: readModelCandidatesEntry(branch),
		hasThinkingEntry: branch.some(entry => entry.type === "thinking_level_change"),
		hasServiceTierEntry: branch.some(entry => entry.type === "service_tier_change"),
		secretIds: referencedSecretIds(branch),
	};
}

/** Every reference answer over `view`, by `reducer id / query name`, of the core reducers and `extensions`. */
export function referenceAnswers(view: ReaderView, extensions: readonly ReducerCase[] = []): Map<string, unknown> {
	const answers = new Map<string, unknown>();
	for (const item of [...CASES, ...extensions]) {
		for (const name of Object.keys(item.queries(view)))
			answers.set(`${item.reducer.id}/${name}`, item.reference(view, name));
	}
	return answers;
}

/**
 * Every reducer's answer by `reducer id / query name`, of the core reducers and `extensions`, for the queries of `view`
 * (the whole session, which names the queries): from the newest record on `path` that serves it plus the entries from
 * its cut on, reading an older entry a stored state names by id from `view` (`full` false), or folded from `init()`
 * over every entry (`full` true). A read the record cannot serve gives {@link Fenced}.
 */
export function reducerAnswers(
	view: ReaderView,
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	full: boolean,
	sessionId: string,
	extensions: readonly ReducerCase[] = [],
): Map<string, unknown> {
	const answers = new Map<string, unknown>();
	const history = entriesReader(view.all);
	for (const item of [...CASES, ...extensions]) {
		for (const [name, query] of Object.entries(item.queries(view))) {
			let answer: unknown;
			try {
				const value = full
					? fullReadSessionReducer(item.reducer, entries, path, view.now, query as never)
					: readSessionReducer(item.reducer, entries, path, view.now, query as never, sessionId, history);
				answer = item.project(value as never, view, name);
			} catch (error) {
				if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
				answer = { fenced: error.message.split(" (")[1]?.split(")")[0] ?? error.message } satisfies Fenced;
			}
			answers.set(`${item.reducer.id}/${name}`, answer);
		}
	}
	return answers;
}

function withoutResume(entry: SessionEntry): SessionEntry {
	if (entry.type !== "compaction" || !("resume" in entry)) return entry;
	const { resume: _resume, ...plain } = entry;
	return plain;
}

/** Raw entry comparisons can also check their semantic content without a compaction's storage-only resume payload. */
export function semanticSessionValue(value: unknown): unknown {
	const text = JSON.stringify(value, (_key, item) => (item?.type === "compaction" ? withoutResumeRecord(item) : item));
	return text === undefined ? undefined : JSON.parse(text);
}

export interface FullHistoryReadChecks {
	check(): void;
	restore(): void;
}

/**
 * `answer` of the reducer `reducerId` as its callers read it, for the comparison with the record-free full fold; the
 * answer of any other reducer whole. `core.prompt-records`: a `{ record }` read by its live digest and id with the
 * prompt resolved through the same body reader consumers use. Physical ranges and stored-form digests are storage
 * provenance, not consumer prompt content. `core.session-facts`: the conversation tip by its own enumerable
 * string-keyed values (`cloneJsonTree`). A stored state holds a JSON copy of the tip, without the symbol-keyed tags of
 * a live message (`kPersistedSessionEntryId`, its request's provider and image placeholder), which `Bun.deepEquals`
 * compares and no caller reads: `getConversationTip` gives the tip to `ui-helpers.ts`, which reads its timestamp.
 */
function callerAnswer(reducerId: string, answer: unknown, entries: readonly SessionEntry[], now: number): unknown {
	if (reducerId === promptRecordsReducer.id) {
		const prompts = answer as PromptRecordsAnswer;
		const record = prompts.storedPromptRecord;
		if (!record) return answer;
		const resolvedPrompt = promptRecordsReducer.read(
			{ stored: [record], holds: {} },
			now,
			record.digest,
			entriesReader(entries),
		).storedPrompt;
		return { ...prompts, storedPromptRecord: { digest: record.digest, id: record.id, resolvedPrompt } };
	}
	if (reducerId === sessionFactsReducer.id) {
		const facts = answer as SessionFactsAnswer;
		return { ...facts, conversationTip: cloneJsonTree(facts.conversationTip) };
	}
	return answer;
}

/**
 * Check the semantic reads of an independently opened whole-history manager without changing their returned answers.
 * Each oracle folds its complete parsed entries from init, with every resume base removed, at the actual query's
 * branch and time, and both answers are compared as their callers read them ({@link callerAnswer}). This also checks
 * reads after the operation writes another compaction. Assertions are deferred so a hook's error handler cannot
 * swallow them; the caller checks before restoring the spy.
 */
export function watchFullHistoryReads(manager: SessionManager): FullHistoryReadChecks {
	const read = manager.readReducer.bind(manager);
	const differences: Array<{ reducer: string; actual: unknown; expected: unknown }> = [];
	const checked: typeof manager.readReducer = <State, Answer, Query>(
		reducer: SessionReducer<State, Answer, Query>,
		query?: Query,
		now = Date.now(),
		cache?: SessionReducerWindowCache,
	): Answer => {
		const entries = manager
			.getEntries()
			.map((entry): SessionEntry => (entry.type === "compaction" ? withoutResumeRecord(entry) : entry));
		const byId = new Map(entries.map(entry => [entry.id, entry]));
		const path = manager.getBranch().map(entry => byId.get(entry.id)!);
		let expected: unknown;
		let refused = false;
		try {
			expected = fullReadSessionReducer(reducer, entries, path, now, query as Query);
		} catch (error) {
			expected = error;
			refused = true;
		}
		const actual = read(reducer, query as Query, now, cache);
		const got = callerAnswer(reducer.id, actual, entries, now);
		const want = refused ? expected : callerAnswer(reducer.id, expected, entries, now);
		if (refused || !Bun.deepEquals(got, want)) {
			differences.push({
				reducer: reducer.id,
				actual: structuredCloneDeep(got),
				expected: structuredCloneDeep(want),
			});
		}
		return actual;
	};
	const spy = vi.spyOn(manager, "readReducer").mockImplementation(checked);
	return {
		check() {
			expect(differences, "semantic reads against the record-free full fold").toEqual([]);
			for (const entry of manager.getEntries()) {
				if (entry.type === "compaction" && entry.resume) {
					compareRecordReads(
						{
							getEntries: () => manager.getEntries(),
							getBranch: () => manager.getBranch(entry.id),
							getEntry: id => manager.getEntry(id),
							getSessionId: () => manager.getSessionId(),
						},
						entry.id,
						"stored record against whole-history readers",
					);
				}
			}
		},
		restore: () => spy.mockRestore(),
	};
}

/** Independent full-history comparisons and record outcomes, by reducer/query answer. */
export const readerComparisons = new Map<string, { full: number; resumed: number; fenced: number }>();

/**
 * Each reducer's answer for each of its queries at `compactionId`'s record (`record`, by default its own), against the
 * reader it replaces over the whole session, read three ways: folded from `init()` over every entry; from the record
 * (which the session built on its previous record) plus the entries from the cut on (`composed`); and from a record
 * built from every entry before the cut plus the same entries (`anew`). The first must equal the reader; a record read
 * equals the reader or throws `SessionHistoryNotLoadedError`. Fails the test on any other answer; returns the count
 * of record reads and each typed error as `reducer / reason / mode`, `(record) / serves no read / mode` where no
 * reducer can start from the record (a patch or prune after its cut changed an entry before it).
 */
export function compareRecordReads(
	session: {
		getEntries(): SessionEntry[];
		getBranch(): SessionEntry[];
		getEntry(id: string): SessionEntry | undefined;
		getSessionId(): string;
	},
	compactionId: string,
	label: string,
	options: { record?: ResumeRecord; extensions?: readonly ReducerCase[] } = {},
): { reads: number; fences: string[] } {
	const all = session.getEntries();
	const path = session.getBranch();
	const compaction = session.getEntry(compactionId) as CompactionEntry;
	const record = options.record ?? compaction.resume;
	if (!record) throw new Error(`${label}: no record`);
	const extensions = options.extensions ?? [];
	const cut = compactionKeptStart(path, compaction, path.indexOf(compaction));
	const fileCut = all.findIndex(entry => entry.id === record.cutEntryId);
	expect(fileCut, `${label}: cut`).toBeGreaterThanOrEqual(0);
	const view: ReaderView = { all, path, now: Date.now() };
	const expected = referenceAnswers(view, extensions);
	const plainAll = all.map(withoutResume);
	const plainPath = path.map(withoutResume);
	const full = reducerAnswers(view, plainAll, plainPath, true, session.getSessionId(), extensions);
	for (const [key, answer] of expected) {
		const coverage = readerComparisons.get(key) ?? { full: 0, resumed: 0, fenced: 0 };
		coverage.full++;
		readerComparisons.set(key, coverage);
		if (!Bun.deepEquals(full.get(key), answer)) expect(full.get(key), `${label}: full fold ${key}`).toEqual(answer);
	}
	const prefixPath = new Set(path.slice(0, cut).map(entry => entry.id));
	const fresh = foldSessionReducers(plainAll.slice(0, fileCut), prefixPath, record.builtAt);
	let reads = 0;
	const fences: string[] = [];
	for (const [mode, reducers] of [
		["anew", fresh],
		["composed", record.reducers],
	] as const) {
		const resume: ResumeRecord = { ...record, reducers };
		const tail = all
			.slice(fileCut)
			.map(entry => (entry.id === compactionId ? { ...compaction, resume } : withoutResume(entry)));
		const byId = new Map(tail.map(entry => [entry.id, entry]));
		const tailPath = path.slice(cut).map(entry => byId.get(entry.id)!);
		if (!reducerResumeBase(tail, tailPath, view.now, session.getSessionId())) {
			fences.push(`(record) / serves no read / ${mode}`);
			continue;
		}
		const resumed = reducerAnswers(view, tail, tailPath, false, session.getSessionId(), extensions);
		for (const [key, answer] of expected) {
			const got = resumed.get(key);
			reads++;
			if (isFenced(got)) {
				readerComparisons.get(key)!.fenced++;
				fences.push(`${key.split("/")[0]} / ${got.fenced.replace(/\b[0-9a-f]{8}\b/g, "<id>")} / ${mode}`);
				continue;
			}
			readerComparisons.get(key)!.resumed++;
			if (!Bun.deepEquals(got, answer)) expect(got, `${label}: ${mode} ${key}`).toEqual(answer);
		}
	}
	return { reads, fences };
}

/** JSON text of `value`, a map as its entries, for a failure message. */
function shown(value: unknown): string {
	return (JSON.stringify(value, (_key, item) => (item instanceof Map ? [...item] : item)) ?? "undefined").slice(
		0,
		300,
	);
}

/**
 * The entries a resume from `compactionId`'s record reads: every entry from its cut on, the other compactions'
 * records left out so a read starts from that one, and the branch from the cut on.
 */
export function recordTail(
	session: { getEntries(): SessionEntry[]; getBranch(): SessionEntry[] },
	compactionId: string,
): { all: SessionEntry[]; path: SessionEntry[]; tail: SessionEntry[]; tailPath: SessionEntry[] } {
	const all = session.getEntries();
	const path = session.getBranch();
	const compaction = path.find(entry => entry.id === compactionId);
	if (compaction?.type !== "compaction" || !compaction.resume)
		throw new Error(`compaction ${compactionId} has no record`);
	const cut = all.findIndex(entry => entry.id === compaction.resume!.cutEntryId);
	const tail = all.slice(cut).map(entry => {
		if (entry.type !== "compaction" || entry.id === compactionId || !("resume" in entry)) return entry;
		const { resume: _resume, ...plain } = entry;
		return plain as SessionEntry;
	});
	const byId = new Map(tail.map(entry => [entry.id, entry]));
	return { all, path, tail, tailPath: path.slice(path.indexOf(all[cut]!)).map(entry => byId.get(entry.id)!) };
}

/** A reader of `entries` by id: how a resume reads the older entries a record's states name by id. */
export function entriesReader(entries: readonly SessionEntry[]): SessionEntryReader {
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	return ids => ids.map(id => byId.get(id));
}

/**
 * `reducer`'s answer for `query` read from `compactionId`'s record plus the entries from its cut on, reading an older
 * entry its state names by id from the session. Throws where no reducer can start from the record (a patch or prune
 * after its cut changed an entry before it, a clock behind its build): a resume then reads every entry, which this
 * read of the tail alone is not.
 */
export function readFromRecord<State, Answer, Query>(
	session: { getEntries(): SessionEntry[]; getBranch(): SessionEntry[]; getSessionId(): string },
	compactionId: string,
	reducer: SessionReducer<State, Answer, Query>,
	query: Query,
	now = Date.now(),
): Answer {
	const { all, tail, tailPath } = recordTail(session, compactionId);
	if (!reducerResumeBase(tail, tailPath, now, session.getSessionId())) {
		throw new Error(`compaction ${compactionId} serves no read`);
	}
	return readSessionReducer(reducer, tail, tailPath, now, query, session.getSessionId(), entriesReader(all));
}

/**
 * `reducer`'s answer for `query` as a resume from `compactionId`'s record reads it: from the record plus the entries
 * from its cut on, or, where that read reaches past what the record retains (`SessionHistoryNotLoadedError`), folded
 * from `init()` over every entry. `fenced` says whether the read from the record threw.
 */
export function resumeRead<State, Answer, Query>(
	session: { getEntries(): SessionEntry[]; getBranch(): SessionEntry[]; getSessionId(): string },
	compactionId: string,
	reducer: SessionReducer<State, Answer, Query>,
	query: Query,
	now = Date.now(),
): { answer: Answer; fenced: boolean } {
	try {
		return { answer: readFromRecord(session, compactionId, reducer, query, now), fenced: false };
	} catch (error) {
		if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
		const answer = fullReadSessionReducer(reducer, session.getEntries(), session.getBranch(), now, query);
		return { answer, fenced: true };
	}
}

/**
 * Every core reducer, read from `compactionId`'s record plus the entries from its cut on, against the reader it
 * replaces over the whole session: `differences` names each read that answers otherwise, `fenced` each read the
 * record could not serve (`reducer/query: reason`).
 */
export function resumedReaderDifferences(
	session: { getEntries(): SessionEntry[]; getBranch(): SessionEntry[]; getSessionId(): string },
	compactionId: string,
	now = Date.now(),
): { differences: string[]; fenced: string[] } {
	const { all, path, tail, tailPath } = recordTail(session, compactionId);
	if (!reducerResumeBase(tail, tailPath, now, session.getSessionId()))
		return { differences: [], fenced: ["(record): serves no read"] };
	const view: ReaderView = { all, path, now };
	const expected = referenceAnswers(view);
	const got = reducerAnswers(view, tail, tailPath, false, session.getSessionId());
	const differences: string[] = [];
	const fenced: string[] = [];
	for (const [key, answer] of expected) {
		const value = got.get(key);
		if (isFenced(value)) fenced.push(`${key}: ${value.fenced}`);
		else if (!Bun.deepEquals(value, answer))
			differences.push(`${key}: full ${shown(answer)} | resumed ${shown(value)}`);
	}
	return { differences, fenced };
}
