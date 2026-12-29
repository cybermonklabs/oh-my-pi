/**
 * Each session reducer's read equals the base's reader that it replaces (`base-readers.ts`, frozen as fork commit
 * `e0e4177f` has them), on the generated sessions of `resume-same-session.ts`: at every compaction on the leaf's path
 * whose record serves a read, each reducer is read from that record plus the entries from its cut on, and where that
 * read throws its typed fence the answer is the one the caller ends with after the history load the fence starts (the
 * reducer folded over every entry). Then the session is opened from its newest compaction as a resume opens it, every
 * reducer read through the session manager, and each read that fences is read again after the manager's own history
 * load. The base reader reads every entry. Where the settled design narrows an answer, both answers go through a
 * projection this file writes from the design's words: the session-facts tip's id and timestamp; the prompt-cache
 * reply's provider, model, api, timestamp, whole usage, promptCacheModelKey and requestedModel; the date-and-directory
 * placements of the conversation the query's root and digest name; the replay ledger's state for its `state` query; and
 * a rollover request the record keeps as a stub, by its id and time. Every core reducer is compared, and with
 * `OMP_TEST_RESUME_EXTENSIONS` every pi-envoy and pi-legion reducer, against the plugins' readers over every entry from
 * the tree that variable names. `RESUME_SAME_CASES` picks the sessions.
 */
import { afterAll, beforeAll, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { autoresearchControlReducer, reconstructControlState } from "@oh-my-pi/pi-coding-agent/autoresearch/state";
import { withoutResumeRecord } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import { coreSessionReducers } from "@oh-my-pi/pi-coding-agent/session/core-reducers";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { retainScopes } from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import {
	findUnfinishedRecord,
	fromCodes,
	newestPendingRecord,
	nextDocumentTime,
	nextRetainWindow,
	retainedPosition,
	unfinishedRetainOf,
} from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { sliceLastTurnsByUserBoundary } from "@oh-my-pi/pi-coding-agent/hindsight/content";
import { memoryTranscriptReducer } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import {
	findConversationRecall,
	findDeliveredRecall,
	findDeliveredRecallChanges,
	findPersistedRecall,
	isRecordedRecall,
	recallReducer,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import {
	type DateCwdReminderPlacement,
	dateCwdPlacementsReducer,
} from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import {
	GOAL_MODE_CONTEXT_MESSAGE_TYPE,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { modelMentionsReducer, readModelMentions } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import {
	MODEL_COOLDOWN_ENTRY_TYPE,
	modeNotesReducer,
	PROVIDER_FALLBACKS_ENTRY_TYPE,
	sessionFactsReducer,
} from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { promptCacheReducer } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import { imageDropsReducer, recordedImageDrops } from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";
import { lastSessionTransfer } from "@oh-my-pi/pi-coding-agent/session/session-transfer-marker";
import { modelContextReducer } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	type CompactionEntry,
	type SessionEntry,
	todoSnapshotPhases,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import {
	extractSessionInit,
	hasConversationalHistory,
	SessionManager,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionReducersModule from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import {
	type AnySessionReducer,
	decodeReducerState,
	entriesStreamReader,
	fullReadSessionReducer,
	readSessionReducer,
	reducerResumeBase,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { promptHoldWritesReducer, toolDefinitionsReducer } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import {
	lastMessageReducer,
	sessionMessagePersistenceKey,
	turnPersistenceReducer,
} from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { ircRostersReducer } from "@oh-my-pi/pi-coding-agent/task/irc-roster-records";
import { todoReducer } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { vibeLifecycleReducer } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle-records";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import {
	appendClaimOf,
	appendDocumentEntities,
	appendRequestText,
	findAppendState,
	nextAppendWindow,
	unfinishedAppendOf,
} from "./base-e0e4177f/append-entry";
import { observePromptCache } from "./base-e0e4177f/prompt-cache-observation";
import { buildSessionContext } from "./base-e0e4177f/session-context";
import { countUserTurns, extractMessagesFrom } from "./base-e0e4177f/transcript";
import {
	baseConversationTip,
	baseDateCwdPlacements,
	baseLatestTodoPhases,
	baseRecordedIrcRosters,
	baseTodoHudVisibility,
	baseUsageTotals,
	baseVibeLifecycle,
} from "./base-readers";
import { activeModelUsage, entriesReader, CASES as READER_CASES, recordTail } from "./reducer-readers";
import { PLUGIN_REDUCERS } from "./resume-replay/plugin-size-fixture";
import {
	forkPodSession,
	generatePodSession,
	type PodSession,
	registerPodRules,
	smallForkPodSession,
} from "./resume-same-session";
import {
	declareResumeExtensions,
	deterministic,
	FullReadStorage,
	type NewestCompaction,
	PLUGIN_ROWS_SKIPPED,
	registerFoldedCards,
	RESUME_EXTENSIONS,
	user,
} from "./resume-tail-fixture";
import { rolloverRequestOf } from "./resumed-readers";

const CASES: readonly {
	name: string;
	newest: NewestCompaction;
	fork?: "many origins" | "few origins";
	rollover?: boolean;
}[] = [
	{ name: "keeps", newest: "keeps" },
	{ name: "unreplayable", newest: "unreplayable" },
	{ name: "keeps-none-ended", newest: "keeps-none-ended" },
	{ name: "keeps-none-cut-off", newest: "keeps-none-cut-off" },
	{ name: "replay-through", newest: "replay-through" },
	{ name: "a fork of many usage origins", newest: "keeps", fork: "many origins" },
	{ name: "a fork of few usage origins", newest: "keeps", fork: "few origins" },
	{ name: "a rollover", newest: "keeps", rollover: true },
];
const PICKED = process.env.RESUME_SAME_CASES?.split(",");
/** The append window the memory reads ask for: the pods' settings. */
const APPEND = { everyNTurns: 1, options: { cwd: "/work", excludePatterns: [], editMode: "replace" as never } };
const RETAIN = { everyNTurns: 1, overlapTurns: 0 };
/** Reads by reducer: from the record, fenced (answered after the history load), and after the manager's own load. */
const reads: Record<string, { record: number; fenced: number; manager: number; managerLoaded: number }> = {};
/** An `experiments` record as pi-legion's launch reader writes one, which no generated session journals. */
const UNJOURNALED_TRIAL_RECORD = {
	v: 1,
	live: {
		experiment: "experiment-absent",
		arm: "old",
		issueKey: "POD-1",
		intendedText: "Instructions no launch carried.",
		surface: "system_prompt",
	},
};

/** The plugins' readers over every entry that their reducers replace, and the reducers they registered, by id. */
interface PluginReaders {
	registered: ReadonlyMap<string, AnySessionReducer>;
	replaySnapshot: (entries: readonly unknown[], now: number) => { state: unknown };
	heldReplayNotices: (entries: readonly unknown[]) => unknown;
	consumerSnapshot: (entries: readonly unknown[], session: string) => unknown;
	cardTimes: (branch: readonly unknown[], events: readonly string[]) => unknown;
	unreadCards: (branch: readonly unknown[], cards: ReadonlySet<string>, owed: ReadonlySet<string>) => unknown;
	commandReceipts: (entries: readonly unknown[], session: string) => unknown;
	transcriptRoleRecord: (branch: readonly unknown[]) => unknown;
	isLegionManagedEntry: (entry: unknown) => boolean;
	journalUserTurnIds: (entries: readonly unknown[]) => string[];
	transcriptBranchView: (branch: readonly unknown[]) => unknown;
	liveContext: (branch: readonly unknown[]) => readonly unknown[];
	transcriptPictures: (entries: readonly unknown[]) => string[];
	handledAttempts: (entries: readonly unknown[]) => Set<string>;
	handledMessages: (entries: readonly unknown[]) => Set<string>;
	restorePhaseStallEntry: (branch: readonly unknown[]) => unknown;
	branchHoldsWorkspaceRecreatedNotice: (branch: readonly unknown[], id: string) => boolean;
	hasPreparedTrialPolicy: (entries: readonly unknown[]) => boolean;
	isVendorBaseRecord: (data: unknown) => boolean;
	staleAskLedgerOf: (value: unknown) => { prompted: Readonly<Record<string, string>> } | undefined;
}
let plugins: PluginReaders | undefined;

beforeAll(async () => {
	if (RESUME_EXTENSIONS.length === 0) return;
	using dir = TempDir.createSync("@omp-reducers-base-plugins-");
	const registering = spyOn(sessionReducersModule, "registerSessionReducer");
	await declareResumeExtensions(dir.path());
	const registered = new Map(
		registering.mock.calls.map(([reducer]) => [(reducer as AnySessionReducer).id, reducer as AnySessionReducer]),
	);
	registering.mockRestore();
	const envoy = RESUME_EXTENSIONS.find(file => file.endsWith("pi-envoy/extensions/envoy.ts"));
	expect(envoy).toBeDefined();
	// The plugins are no dependency of this package: their readers come from the tree OMP_TEST_RESUME_EXTENSIONS names.
	const packages = envoy!.slice(0, -"pi-envoy/extensions/envoy.ts".length);
	const load = (file: string) => import(`${packages}${file}`);
	const [
		missed,
		cardAge,
		cardWake,
		receipts,
		records,
		transcript,
		branch,
		pictures,
		turns,
		stall,
		workspace,
		trial,
		staleAsks,
	] = await Promise.all([
		load("pi-envoy/src/missed-messages.ts"),
		load("pi-envoy/src/card-age.ts"),
		load("pi-envoy/src/card-wake.ts"),
		load("pi-envoy/src/dispatch-command-receipts.ts"),
		load("pi-envoy/src/session-records.ts"),
		load("pi-envoy/src/transcript-messages.ts"),
		load("pi-envoy/src/transcript-branch.ts"),
		load("pi-shared/src/delivery-pictures.ts"),
		load("pi-shared/src/dispatch-user-turn.ts"),
		load("pi-shared/src/phase-stall.ts"),
		load("pi-legion/src/workspace-recreated.ts"),
		load("pi-legion/src/arm-prompt-exposure.ts"),
		load("envoy-client/src/stale-asks.ts"),
	]);
	plugins = {
		registered,
		replaySnapshot: missed.replaySnapshot,
		heldReplayNotices: missed.heldReplayNotices,
		consumerSnapshot: missed.consumerSnapshot,
		cardTimes: cardAge.cardTimes,
		unreadCards: cardWake.unreadCards,
		commandReceipts: receipts.commandReceipts,
		transcriptRoleRecord: records.transcriptRoleRecord,
		isLegionManagedEntry: records.isLegionManagedEntry,
		journalUserTurnIds: transcript.journalUserTurnIds,
		transcriptBranchView: branch.transcriptBranchView,
		liveContext: pictures.liveContext,
		transcriptPictures: pictures.transcriptPictures,
		handledAttempts: turns.handledAttempts,
		handledMessages: turns.handledMessages,
		restorePhaseStallEntry: stall.restorePhaseStallEntry,
		branchHoldsWorkspaceRecreatedNotice: workspace.branchHoldsWorkspaceRecreatedNotice,
		hasPreparedTrialPolicy: trial.hasPreparedTrialPolicy,
		isVendorBaseRecord: trial.isVendorBaseRecord,
		staleAskLedgerOf: staleAsks.staleAskLedgerOf,
	};
}, 120_000);

afterAll(() => {
	setSystemTime();
	console.log(`reducers against the base's readers: ${JSON.stringify(reads)}`);
});

/** The session as a reader sees it: every entry in file order, the branch, the read's time. */
interface View {
	all: SessionEntry[];
	path: SessionEntry[];
	now: number;
}

/**
 * One reducer beside the base's reader it replaces and each query, by name. `adapt` puts the reducer's answer in the
 * reader's shape (a map as its entries, an entry as the contract read from it); `omits` says where the answer names part
 * of it as left out, which the caller answers after the history load; `project` is the design's narrowing, which both
 * answers go through.
 */
interface BaseCase {
	reducer: AnySessionReducer;
	queries: (view: View, session: PodSession) => Record<string, unknown>;
	base: (view: View, query: unknown, name: string) => unknown;
	adapt?: (answer: unknown, query: unknown, name: string, view: View) => unknown;
	omits?: (answer: unknown, query: unknown) => boolean;
	project?: (answer: unknown, query: unknown) => unknown;
}

/**
 * The base's reader where e0e4177f answers through this same reducer, whose step and whose read of a fold from every
 * entry the head has not changed since: the reducer folded over every entry.
 */
function overEveryEntry(reducer: AnySessionReducer): BaseCase["base"] {
	return ({ all, path, now }, query) => fullReadSessionReducer(reducer, all, path, now, query as never);
}

/**
 * The reference of `reducer-readers.ts` for the reducer `id`: the reader it replaced, or a copy of a private one, whose
 * sources and callees' sources the head has not changed since e0e4177f; `queries` replaces its own where the generated
 * sessions name other keys.
 */
function readerCase(id: string, queries?: BaseCase["queries"]): BaseCase {
	const item = READER_CASES.find(candidate => candidate.reducer.id === id);
	if (!item) throw new Error(`reducer-readers.ts has no reference of ${id}`);
	return {
		reducer: item.reducer,
		queries: queries ?? (view => item.queries(view)),
		base: (view, _query, name) => item.reference(view, name),
		adapt: (answer, _query, name, view) => item.project(answer as never, view, name),
	};
}

/** The custom data of `type` in `entries`, each a record. */
function customData(entries: readonly SessionEntry[], type: string): Record<string, unknown>[] {
	return entries.flatMap(entry =>
		entry.type === "custom" && entry.customType === type && isRecord(entry.data) ? [entry.data] : [],
	);
}

/** The prompt-cache reply as the design keeps it: provider, model, api, timestamp, whole usage, cache key, requested model. */
function projectedReply(answer: unknown): unknown {
	if (typeof answer !== "object" || answer === null || !("reply" in answer)) return answer;
	const reply = answer.reply as AssistantMessage & { requestedModel?: string };
	// The model the request asked for: a fallback block names the model the provider fell back from.
	const fallback = Array.isArray(reply.content) ? reply.content.find(block => block.type === "fallback") : undefined;
	const requestedModel = reply.requestedModel ?? (fallback?.type === "fallback" ? fallback.from.model : reply.model);
	return {
		...answer,
		reply: {
			provider: reply.provider,
			model: reply.model,
			api: reply.api,
			timestamp: reply.timestamp,
			usage: reply.usage,
			...(reply.promptCacheModelKey !== undefined && { promptCacheModelKey: reply.promptCacheModelKey }),
			requestedModel,
		},
	};
}

/**
 * The placements of the conversation a request continues, as the design names it: the conversation journaled under
 * the key `root` of its first turn, else the newest one whose first turn digests to `digest`; undefined for none.
 */
function conversationOf(placements: readonly DateCwdReminderPlacement[], query: { root: string; digest: string }) {
	const conversation = placements.some(
		placement => placement.conversation === query.root && placement.turn === query.root,
	)
		? query.root
		: placements.findLast(placement => placement.firstTurn === query.digest)?.conversation;
	return conversation === undefined
		? undefined
		: { conversation, placements: placements.filter(placement => placement.conversation === conversation) };
}

/** The append documents `scope`'s claims name in `entries`, as the base's claim reader finds them. */
function appendDocuments(entries: readonly SessionEntry[], scope: string): string[] {
	const documents = new Set<string>();
	for (const entry of entries) {
		const claim = appendClaimOf(entry, scope);
		if (claim) documents.add(fromCodes(claim.documentCodes));
	}
	return [...documents].sort();
}

const BASE_CASES: readonly BaseCase[] = [
	{
		reducer: modelContextReducer as unknown as AnySessionReducer,
		queries: () => ({ "": undefined }),
		base: ({ all, path }) => buildSessionContext([...all], path.at(-1)?.id ?? null),
	},
	{
		reducer: usageReducer as unknown as AnySessionReducer,
		queries: () => ({ "": undefined }),
		base: ({ all, path }) => ({ totals: baseUsageTotals(all), activeModelUsage: activeModelUsage(path) }),
	},
	{
		reducer: todoReducer as unknown as AnySessionReducer,
		queries: () => ({ "": undefined }),
		base: ({ path }) => {
			const phases = baseLatestTodoPhases([...path]);
			return { phases, hud: baseTodoHudVisibility([...path], phases) };
		},
	},
	{
		reducer: recallReducer as unknown as AnySessionReducer,
		queries: (_view, session) =>
			Object.fromEntries(session.recallScopes.map(scope => [scope, { scope, texts: session.recallTexts }])),
		base: ({ path }, query) => {
			const { scope, texts } = query as { scope: string; texts: string[] };
			return {
				persisted: findPersistedRecall({ getBranch: () => [...path] }, scope),
				conversation: findConversationRecall(path, () => scope),
				delivered: findDeliveredRecall(path, () => scope),
				newestDelivered: findDeliveredRecall(path),
				changes: findDeliveredRecallChanges(path, () => scope),
				recorded: texts.map(text => isRecordedRecall(path, text)),
			};
		},
	},
	{
		reducer: promptCacheReducer as unknown as AnySessionReducer,
		queries: () => ({ "": undefined }),
		base: ({ path }) => observePromptCache(path),
		project: projectedReply,
	},
	{
		reducer: sessionFactsReducer as unknown as AnySessionReducer,
		queries: () => ({ "": undefined }),
		base: ({ all, path, now }) => {
			let providerFallbacks: { entryId: string; fallbacks: unknown[] } | undefined;
			for (const entry of all) {
				if (entry.type !== "custom" || entry.customType !== PROVIDER_FALLBACKS_ENTRY_TYPE) continue;
				const data = entry.data as { version?: unknown; fallbacks?: unknown } | undefined;
				if (data?.version === 1 && Array.isArray(data.fallbacks))
					providerFallbacks = { entryId: entry.id, fallbacks: data.fallbacks };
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
				conversationTip: baseConversationTip(all, path),
			};
		},
		adapt: answer => {
			const facts = answer as { sessionInit?: SessionEntry; cooldowns: { entryId: string }[] };
			return {
				...facts,
				sessionInit: extractSessionInit(facts.sessionInit ? [facts.sessionInit] : []),
				cooldowns: facts.cooldowns.map(cooldown => cooldown.entryId),
			};
		},
		project: answer => {
			const tip = (answer as { conversationTip?: { id: string; timestamp: string } }).conversationTip;
			return { ...(answer as object), conversationTip: tip && { id: tip.id, timestamp: tip.timestamp } };
		},
	},
	{
		reducer: modelMentionsReducer as unknown as AnySessionReducer,
		queries: () => ({ "": undefined }),
		base: ({ path }) => readModelMentions(path),
	},
	{
		reducer: dateCwdPlacementsReducer as unknown as AnySessionReducer,
		queries: (_view, session) =>
			Object.fromEntries([
				...session.dateCwdRoots.map(root => [`root ${root}`, { root, digest: "never" }]),
				...session.dateCwdRoots.map(root => [`digest ${root}`, { root: "never", digest: `digest-${root}` }]),
				["none", { root: "never", digest: "never" }],
			]),
		base: ({ path }, query) => conversationOf(baseDateCwdPlacements(path), query as { root: string; digest: string }),
		project: (answer, query) =>
			answer === undefined
				? undefined
				: conversationOf(
						(answer as { placements: DateCwdReminderPlacement[] }).placements,
						query as { root: string; digest: string },
					),
	},
	{
		reducer: ircRostersReducer as unknown as AnySessionReducer,
		queries: (_view, session) => ({ "": [...new Set(session.rosterBlocks), "never-rendered"] }),
		base: ({ all }, query) => {
			const keys = query as string[];
			const { renders, recorded } = baseRecordedIrcRosters(all, keys);
			return {
				rosters: [...renders].sort(([a], [b]) => (a < b ? -1 : 1)),
				recorded: keys.map(key => recorded.has(key)),
			};
		},
		omits: (answer, query) =>
			(query as string[]).some(
				key => (answer as { recorded: { has(key: string): boolean | undefined } }).recorded.has(key) === undefined,
			),
		adapt: (answer, query) => {
			const { rosters, recorded } = answer as {
				rosters: Map<string, unknown>;
				recorded: { has(key: string): boolean | undefined };
			};
			return {
				rosters: [...rosters].sort(([a], [b]) => (a < b ? -1 : 1)),
				recorded: (query as string[]).map(key => recorded.has(key)),
			};
		},
	},
	{
		reducer: vibeLifecycleReducer as unknown as AnySessionReducer,
		queries: (_view, session) =>
			Object.fromEntries(
				session.vibeOwners.map(ownerId => [ownerId, { ownerId, parentSessionId: session.envoySession }]),
			),
		base: ({ all, path }, query) =>
			baseVibeLifecycle(all, path, query as { ownerId: string; parentSessionId: string }),
	},
	{
		reducer: memoryTranscriptReducer as unknown as AnySessionReducer,
		// `documentClaim` (the write's number among the document's claims) and `documentPriorEntities` (the union without
		// the write's own entities) feed the head's marker writer; the base's answer had neither field.
		adapt: answer => {
			const { documentClaim: _claim, documentPriorEntities: _prior, ...rest } = answer as Record<string, unknown>;
			return rest;
		},
		queries: ({ all }) => {
			const queries: Record<string, unknown> = { "": { recallTurns: 3 } };
			for (const scope of retainScopes(all).keys()) {
				queries[`${scope}:retain`] = { scope, retain: RETAIN };
				queries[`${scope}:append`] = { scope, append: APPEND };
				for (const documentId of appendDocuments(all, scope)) {
					queries[`${scope}:document:${documentId}`] = { scope, documentId, documentText: true };
				}
			}
			return queries;
		},
		base: ({ all, now }, query) => {
			const read = query as {
				recallTurns?: number;
				scope?: string;
				retain?: unknown;
				append?: unknown;
				documentId?: string;
			};
			const answer: Record<string, unknown> = {
				userTurns: countUserTurns({ getEntries: () => [...all] }),
				documentTime: nextDocumentTime(all, now),
			};
			if (read.scope === undefined) {
				answer.recallMessages = sliceLastTurnsByUserBoundary(extractMessagesFrom(all, 0), read.recallTurns ?? 0);
				return answer;
			}
			const scope = read.scope;
			const position = retainedPosition(all, scope);
			answer.retained = {
				entryId: position.index === -1 ? undefined : all[position.index]!.id,
				start: position.start,
			};
			const unfinished = findUnfinishedRecord(all, scope);
			if (unfinished) {
				const { index, lastIndex, ...record } = unfinished;
				answer.unfinished = { ...record, entryId: all[index]!.id, lastEntryId: all[lastIndex]!.id };
				if (unfinished.kind === "retain") answer.unfinishedRetain = unfinishedRetainOf(all, unfinished);
				else answer.unfinishedAppend = unfinishedAppendOf(all, unfinished);
			}
			answer.newestPending = newestPendingRecord(all, scope);
			if (read.retain) answer.retainWindow = nextRetainWindow(all, scope, RETAIN);
			if (read.append) {
				answer.appendWindow = nextAppendWindow(all, scope, APPEND.everyNTurns, APPEND.options).map(
					({ index: _index, ...record }) => record,
				);
			}
			if (read.documentId !== undefined) {
				answer.appendState = findAppendState(all, scope, read.documentId);
				answer.documentText = appendRequestText(all, scope, read.documentId, true, []);
				answer.documentEntities = appendDocumentEntities(all, scope, read.documentId, []);
			}
			return answer;
		},
	},
	{
		reducer: autoresearchControlReducer as unknown as AnySessionReducer,
		queries: () => ({ "": undefined }),
		base: ({ path }) => reconstructControlState([...path]),
	},
	{
		// e0e4177f's persistence checks read this reducer, whose fold from every entry the head changed only past its
		// bound (a stamp after every filtered message): its read over every entry is the base's reader.
		reducer: turnPersistenceReducer as unknown as AnySessionReducer,
		queries: ({ path }) => {
			const messages = path.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
			const asked = [messages[0]!, messages.at(-2)!, messages.at(-1)!, user("a request no entry holds")];
			return Object.fromEntries(
				asked.flatMap((message, index) => [
					[`message ${index}`, { message }],
					[`key ${index}`, { key: sessionMessagePersistenceKey(message), timestamp: message.timestamp }],
				]),
			);
		},
		base: overEveryEntry(turnPersistenceReducer as unknown as AnySessionReducer),
	},
	{
		reducer: modeNotesReducer as unknown as AnySessionReducer,
		queries: () => ({
			plan: PLAN_MODE_CONTEXT_MESSAGE_TYPE,
			goal: GOAL_MODE_CONTEXT_MESSAGE_TYPE,
			other: "other-note",
		}),
		base: overEveryEntry(modeNotesReducer as unknown as AnySessionReducer),
	},
	{
		reducer: promptHoldWritesReducer as unknown as AnySessionReducer,
		queries: ({ all }) => {
			const queries: Record<string, unknown> = {
				never: { digest: "never", since: 0, toldInFull: false, hold: "never" },
			};
			const names = new Set(customData(all, "system-prompt-held-settings").map(data => String(data.hold)));
			for (const hold of customData(all, "system-prompt-hold")) {
				for (const name of [...names, "never"]) {
					queries[`${hold.digest} ${hold.since} ${name}`] = {
						digest: hold.digest,
						since: hold.since,
						toldInFull: hold.toldInFull === true,
						hold: name,
					};
				}
			}
			return queries;
		},
		base: overEveryEntry(promptHoldWritesReducer as unknown as AnySessionReducer),
	},
	{
		reducer: lastMessageReducer as unknown as AnySessionReducer,
		queries: () => ({ "": undefined }),
		base: overEveryEntry(lastMessageReducer as unknown as AnySessionReducer),
	},
	{
		reducer: toolDefinitionsReducer as unknown as AnySessionReducer,
		queries: () => ({ "": undefined }),
		base: overEveryEntry(toolDefinitionsReducer as unknown as AnySessionReducer),
	},
	{
		reducer: imageDropsReducer as unknown as AnySessionReducer,
		queries: () => ({ "": undefined }),
		base: ({ all }) => recordedImageDrops(all),
	},
	readerCase("core.restorable-turn"),
	readerCase("core.turn-tail"),
	readerCase("core.branch-facts"),
	readerCase("core.prompt-records", ({ all }) =>
		Object.fromEntries(
			[...new Set(customData(all, "system-prompt").map(data => String(data.digest))), "never"].map(digest => [
				digest,
				digest,
			]),
		),
	),
];

/**
 * `value` as JSON with each compaction entry in it without its resume record, a map or a set as its entries: the
 * record is the storage's, which a branch view read from a resume leaves out of the entries it names.
 */
function withoutRecords(value: unknown): unknown {
	return JSON.parse(
		JSON.stringify(value, (_key, item: unknown) => {
			if (item instanceof Map || item instanceof Set) return [...item];
			return isRecord(item) && item.type === "compaction"
				? withoutResumeRecord(item as unknown as CompactionEntry)
				: item;
		}) ?? "null",
	);
}

/**
 * The reader `pi-envoy.todo-plan` replaced: `newestSnapshot` and `planOf` of pi-envoy's src/agent-stream-work.ts, over
 * the core's reader of the same snapshots. The lists of the generated sessions are short, so the state cuts none.
 */
function newestTodoPlan(path: readonly SessionEntry[]) {
	const at = path.findLastIndex(entry => todoSnapshotPhases(entry) !== undefined);
	const phases = at === -1 ? [] : (todoSnapshotPhases(path[at]!) as TodoPhase[]);
	const entries = phases.flatMap(({ name, tasks }) => tasks.map(task => ({ ...task, phase: name })));
	const finished =
		entries.length > 0 && entries.every(({ status }) => status === "completed" || status === "abandoned");
	const startsTurn = (entry: SessionEntry) =>
		entry.type === "custom_message"
			? entry.startedTurn === true
			: entry.type === "message" && entry.message.role === "user";
	return { plan: { entries, omitted: 0, finished }, followed: at !== -1 && path.slice(at).some(startsTurn) };
}

/** The reader `pi-legion.first-task` replaced, `hasTask` of pi-legion's src/first-reflection.ts over the branch. */
function hasFirstTask(path: readonly SessionEntry[]): boolean {
	return path.some(entry =>
		entry.type === "custom_message"
			? entry.customType === "legion-first-reflection" ||
				(entry.startedTurn === true && entry.attribution === "user")
			: entry.type === "message" && entry.message.role === "user",
	);
}

/**
 * Each pi-envoy and pi-legion reducer beside the plugins' reader over every entry it replaces, as the plugins' own tests
 * compare them, and `pi-envoy.stale-asks`, `pi-envoy.todo-plan`, the record query of `pi-legion.trial-journal`,
 * `pi-legion.vendor-base-record` and `pi-legion.first-task` each beside a copy of the reader it replaced, which the
 * plugins no longer hold.
 */
function pluginCases(readers: PluginReaders): BaseCase[] {
	const reducer = (id: string): AnySessionReducer => {
		const found = readers.registered.get(id);
		if (!found) throw new Error(`The plugins registered no reducer ${id}`);
		return found;
	};
	const one = () => ({ "": undefined });
	const cases: BaseCase[] = [
		{
			reducer: reducer("pi-envoy.replay-ledger"),
			queries: () => ({ state: "state" }),
			base: ({ all, now }) => readers.replaySnapshot(all, now).state,
			// The design keeps the replay state for the `state` query: the reducer's answer narrowed to it.
			project: answer =>
				typeof answer === "object" && answer !== null && "state" in answer && "ledger" in answer
					? answer.state
					: answer,
		},
		{
			reducer: reducer("pi-envoy.role-record"),
			queries: one,
			base: ({ path }) => readers.transcriptRoleRecord(path),
		},
		{ reducer: reducer("pi-envoy.branch-started"), queries: one, base: ({ path }) => path.length > 0 },
		{
			reducer: reducer("pi-envoy.legion-managed"),
			queries: one,
			base: ({ path }) => path.some(readers.isLegionManagedEntry),
		},
		{
			reducer: reducer("pi-envoy.handled-attempts"),
			queries: ({ all }) => {
				const messages = [
					...customData(all, "envoy-dispatch-handled-attempt").map(data => String(data.message_id)),
					"absent",
				];
				return { "": { attempts: messages.map(message => `${message}#1`), messages } };
			},
			base: ({ all }) => ({ attempts: readers.handledAttempts(all), messages: readers.handledMessages(all) }),
		},
		{
			reducer: reducer("pi-envoy.command-receipts"),
			queries: ({ all }, session) => {
				const keys = [
					...new Set(
						customData(all, "envoy-dispatch-command-receipt").map(data => `${data.message_id}#${data.attempt}`),
					),
					"absent#1",
				];
				return { own: { session: session.envoySession, keys }, other: { session: "other", keys } };
			},
			base: ({ all }, query) => readers.commandReceipts(all, (query as { session: string }).session),
		},
		{
			reducer: reducer("pi-envoy.consumer-state"),
			queries: (_view, session) => ({ own: session.envoySession, other: "other" }),
			base: ({ all }, query) => readers.consumerSnapshot(all, query as string),
		},
		{
			reducer: reducer("pi-envoy.stale-asks"),
			queries: (_view, session) => ({ own: session.envoySession, other: "other" }),
			// The reader the reducer replaced, `ledgerOf` of pi-envoy's src/stale-asks-stop.ts without the process's own
			// cooldowns: the `prompted` map of the newest entry among every entry that names the session and that
			// envoy-client's `staleAskLedgerOf` takes, else an empty map, where the reducer answers undefined.
			base: ({ all }, query) => {
				let prompted: Readonly<Record<string, string>> = {};
				for (const data of customData(all, "envoy-stale-asks-prompted")) {
					const ledger = data.session_id === query ? readers.staleAskLedgerOf(data) : undefined;
					if (ledger) prompted = ledger.prompted;
				}
				return prompted;
			},
			adapt: answer => (answer === undefined ? {} : answer),
		},
		{ reducer: reducer("pi-envoy.todo-plan"), queries: one, base: ({ path }) => newestTodoPlan(path) },
		{ reducer: reducer("pi-envoy.held-notices"), queries: one, base: ({ all }) => readers.heldReplayNotices(all) },
		{
			reducer: reducer("pi-envoy.card-times"),
			queries: (_view, session) => ({ "": [...session.events, "evt-absent"] }),
			base: ({ path }, query) => readers.cardTimes(path, query as string[]),
		},
		{
			reducer: reducer("pi-envoy.card-reads"),
			queries: (_view, session) => ({
				"": { cards: new Set([...session.cards, "card-absent"]), owed: new Set(session.cards.slice(0, 2)) },
			}),
			base: ({ path }, query) => {
				const { cards, owed } = query as { cards: ReadonlySet<string>; owed: ReadonlySet<string> };
				return readers.unreadCards(path, cards, owed);
			},
		},
		{
			reducer: reducer("pi-envoy.user-turn-origins"),
			queries: ({ all }) => {
				const turns = readers.journalUserTurnIds(all);
				return { "": [...turns.slice(0, 32), ...turns.slice(-32), "absent"] };
			},
			base: ({ all }, query) => {
				// The origins the user turns' records name, as the plugin's test reads them; a controller's origin is no turn's.
				const turns = readers.journalUserTurnIds(all);
				const recorded = new Map<string, unknown>();
				for (const data of customData(all, "envoy-user-turn-origin")) {
					if (typeof data.message_entry_id === "string" && data.origin !== "legion-controller") {
						recorded.set(data.message_entry_id, data.origin);
					}
				}
				return {
					turns: turns.length,
					of: new Map(
						(query as string[]).flatMap((id): [string, unknown][] => {
							const place = turns.indexOf(id);
							const origin = recorded.get(id);
							if (place === -1 && origin === undefined) return [];
							return [[id, { ...(place !== -1 && { place }), ...(origin !== undefined && { origin }) }]];
						}),
					),
				};
			},
		},
		{
			reducer: reducer("pi-envoy.live-context"),
			queries: one,
			base: ({ path }) => ({
				pictures: readers.transcriptPictures(readers.liveContext(path)),
				branch: readers.transcriptBranchView(path),
			}),
			project: withoutRecords,
		},
		{
			reducer: reducer("pi-legion.phase-stall"),
			queries: one,
			base: ({ path }) => readers.restorePhaseStallEntry(path),
		},
		{
			reducer: reducer("pi-legion.workspace-notices"),
			queries: (_view, session) =>
				Object.fromEntries([...session.workspaceNotices, "workspace-absent"].map(id => [id, id])),
			base: ({ path }, query) => readers.branchHoldsWorkspaceRecreatedNotice(path, query as string),
		},
		{
			reducer: reducer("pi-legion.trial-journal"),
			queries: ({ all }) => ({
				prepared: { prepared: true },
				...Object.fromEntries(
					[...customData(all, "experiments"), UNJOURNALED_TRIAL_RECORD].map((record, index) => [
						`record ${index}`,
						{ record },
					]),
				),
			}),
			base: ({ path }, query) => {
				if (!isRecord(query) || !("record" in query)) return readers.hasPreparedTrialPolicy(path);
				// The reader the record query replaced, `hasTrialJournalEntry` of pi-legion before dcf84b59, which the
				// tree no longer holds.
				return path.some(
					entry =>
						entry.type === "custom" &&
						entry.customType === "experiments" &&
						Bun.deepEquals(entry.data, query.record),
				);
			},
		},
		{
			reducer: reducer("pi-legion.vendor-base-record"),
			queries: (_view, session) =>
				Object.fromEntries(
					[...session.vendorExposures, UNJOURNALED_TRIAL_RECORD].map((record, index) => [
						`record ${index}`,
						record,
					]),
				),
			base: ({ path }, query) =>
				Bun.deepEquals(customData(path, "experiments").findLast(readers.isVendorBaseRecord), query),
		},
		{ reducer: reducer("pi-legion.first-task"), queries: one, base: ({ path }) => hasFirstTask(path) },
	];
	expect([...readers.registered.keys()].toSorted()).toEqual(PLUGIN_REDUCERS.toSorted());
	// A reducer a plugin registers that no case names fails here, so a new one is compared or named.
	const named = new Set(cases.map(item => item.reducer.id));
	expect([...readers.registered.keys()].filter(id => !named.has(id))).toEqual([]);
	return cases;
}

/**
 * Every case: the core reducers' and, where `OMP_TEST_RESUME_EXTENSIONS` names the plugins, theirs. A core reducer no
 * case names fails here, and so does a run whose named plugins gave no readers, whose comparisons would pass empty.
 */
function allCases(): BaseCase[] {
	const named = new Set(BASE_CASES.map(item => item.reducer.id));
	expect(
		coreSessionReducers()
			.map(([reducer]) => reducer.id)
			.filter(id => !named.has(id)),
	).toEqual([]);
	if (RESUME_EXTENSIONS.length === 0) return [...BASE_CASES];
	if (!plugins) {
		throw new Error("The plugins OMP_TEST_RESUME_EXTENSIONS names gave no readers: their rows would compare nothing");
	}
	return [...BASE_CASES, ...pluginCases(plugins)];
}

/** `value` as JSON text, a map or a set as its entries, for a failure message. */
function shown(value: unknown): string {
	return (
		JSON.stringify(value, (_key, item: unknown) =>
			item instanceof Map ? [...item] : item instanceof Set ? [...item] : item,
		) ?? "undefined"
	).slice(0, 300);
}

/** Where `a`, the reducer's answer, and `b`, the base's, first differ: the path and both values; undefined where equal. */
function firstDifference(a: unknown, b: unknown, at: string): string | undefined {
	if (Bun.deepEquals(a, b)) return undefined;
	if (
		typeof a === "object" &&
		a !== null &&
		typeof b === "object" &&
		b !== null &&
		!(a instanceof Map) &&
		Array.isArray(a) === Array.isArray(b)
	) {
		const keys = Array.isArray(a)
			? Array.from({ length: Math.max(a.length, (b as unknown[]).length) }, (_, index) => String(index))
			: [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
		for (const key of keys) {
			const found = firstDifference(
				(a as Record<string, unknown>)[key],
				(b as Record<string, unknown>)[key],
				`${at}.${key}`,
			);
			if (found) return found;
		}
	}
	return `at ${at || "the root"}: reducer ${shown(a)} | base ${shown(b)}`;
}

/** A reducer's answer to `query` against the base's reader over `view`, both in the base's shape and projected. */
function difference(item: BaseCase, view: View, name: string, query: unknown, head: unknown): string | undefined {
	const project = item.project ?? ((answer: unknown) => answer);
	const got = project(item.adapt ? item.adapt(head, query, name, view) : head, query);
	const want = project(item.base(view, query, name), query);
	const found = firstDifference(got, want, "");
	return found && `${item.reducer.id} / ${name}: ${found}`;
}

function countOf(id: string) {
	return (reads[id] ??= { record: 0, fenced: 0, manager: 0, managerLoaded: 0 });
}

/**
 * Each reducer's answer at `compactionId`'s record against the base's reader over the whole session `view`: the
 * differences, each named by reducer and query, and how many reads were compared. A read the record cannot serve takes
 * the answer after the history load; a record no read can start from is a difference.
 */
function differencesAt(
	view: View,
	sessionId: string,
	session: PodSession,
	compactionId: string,
): { differences: string[]; compared: number } {
	const { all, path, now } = view;
	const { tail, tailPath } = recordTail({ getEntries: () => all, getBranch: () => path }, compactionId);
	if (!reducerResumeBase(tail, tailPath, now, sessionId)) {
		return { differences: ["no read can start from its record"], compared: 0 };
	}
	const history = entriesReader(all);
	const stream = entriesStreamReader(all);
	const differences: string[] = [];
	let compared = 0;
	for (const item of allCases()) {
		const count = countOf(item.reducer.id);
		for (const [name, query] of Object.entries(item.queries(view, session))) {
			let head: unknown;
			try {
				head = readSessionReducer(item.reducer, tail, tailPath, now, query as never, sessionId, history, stream);
				if (item.omits?.(head, query))
					throw new SessionHistoryNotLoadedError(`${item.reducer.id} left part of its answer out`);
				count.record++;
			} catch (error) {
				if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
				head = fullReadSessionReducer(item.reducer, all, path, now, query as never);
				count.fenced++;
			}
			compared++;
			const found = difference(item, view, name, query, head);
			if (found) differences.push(found);
		}
	}
	return { differences, compared };
}

/**
 * Each reducer read through `opened`, the session opened from its newest compaction as a resume opens it, against the
 * base's reader over the whole session `view`. Every read the open's record can serve is made first; each that fences,
 * or names part of its answer as left out, is made again after the manager's own history load (`withHistory`), as its
 * caller does.
 */
async function differencesThroughManager(opened: SessionManager, view: View, session: PodSession): Promise<string[]> {
	const differences: string[] = [];
	const later: { item: BaseCase; name: string; query: unknown }[] = [];
	const read = (item: BaseCase, query: unknown) => {
		const answer = opened.readReducer(item.reducer, query as never, view.now);
		if (item.omits?.(answer, query))
			throw new SessionHistoryNotLoadedError(`${item.reducer.id} left part of its answer out`);
		return answer;
	};
	for (const item of allCases()) {
		for (const [name, query] of Object.entries(item.queries(view, session))) {
			let head: unknown;
			try {
				head = read(item, query);
			} catch (error) {
				if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
				later.push({ item, name, query });
				continue;
			}
			countOf(item.reducer.id).manager++;
			const found = difference(item, view, name, query, head);
			if (found) differences.push(`before the load: ${found}`);
		}
	}
	for (const { item, name, query } of later) {
		const head = await opened.withHistory(() => read(item, query));
		countOf(item.reducer.id).managerLoaded++;
		const found = difference(item, view, name, query, head);
		if (found) differences.push(`after the load: ${found}`);
	}
	return differences;
}

describe("session reducers against the base's readers they replace", () => {
	for (const item of CASES.filter(candidate => !PICKED || PICKED.includes(candidate.name))) {
		const title = `on the generated session where ${item.name}`;
		// Without the plugins the case checks the core rows alone, and the run's report names the plugins' as skipped.
		if (RESUME_EXTENSIONS.length === 0) it.skip(`${title}: ${PLUGIN_ROWS_SKIPPED}`, () => {});
		it(
			title,
			async () => {
				using dir = TempDir.createSync("@omp-reducers-base-");
				registerFoldedCards();
				registerPodRules();
				const undo = deterministic();
				let session: PodSession;
				try {
					session = await generatePodSession(dir.path(), item.newest, {
						copyAfterCut: item.fork === undefined && !item.rollover,
						rollover: item.rollover,
					});
					if (item.fork === "many origins") session = await forkPodSession(dir.path(), session);
					if (item.fork === "few origins") session = await smallForkPodSession(dir.path(), session);
				} finally {
					undo();
				}
				setSystemTime(new Date(session.endedAt + 60_000));
				const manager = await SessionManager.open(session.file, dir.path(), new FullReadStorage(), {
					suppressBreadcrumb: true,
				});
				const view: View = { all: [...manager.getEntries()], path: [...manager.getBranch()], now: Date.now() };
				try {
					const compactions = view.path.filter(
						(entry): entry is CompactionEntry => entry.type === "compaction" && entry.resume !== undefined,
					);
					expect(compactions.length).toBeGreaterThan(0);
					const results = compactions.map(entry => ({
						entry,
						...differencesAt(view, manager.getSessionId(), session, entry.id),
					}));
					expect(
						results.flatMap(({ entry, differences }) => differences.map(text => `${entry.id}: ${text}`)),
					).toEqual([]);
					// Every compaction's record served the comparisons: none passes for want of a read.
					expect(results.filter(({ compared }) => compared === 0).map(({ entry }) => entry.id)).toEqual([]);
					if (item.rollover) {
						// The product's writer wrote the newest compaction; its record keeps the request it recovers, over the
						// 16 KiB a bound keeps whole, as a stub with the id and time of the base's newest rollover request.
						const rollover = compactions.at(-1)!;
						expect(rollover.id).toBe(session.newest);
						expect(rollover.details).toMatchObject({ kind: "experimental-context-rollover" });
						const state = decodeReducerState(rollover.resume!.reducers, modelContextReducer.id) as {
							path: SessionEntry[];
						};
						const stubs = state.path.filter(
							entry => entry.type === "custom" && entry.customType === "resume-rollover-request",
						);
						const request = rolloverRequestOf(view.path.slice(0, view.path.indexOf(rollover)));
						if (!request) throw new Error("The rollover's branch holds no request a rollover takes");
						expect(stubs.map(({ id, timestamp }) => ({ id, timestamp }))).toEqual([request]);
					}
					// The base's readers read the whole-read manager's entries, whose older bodies it reads while open.
					const opened = await SessionManager.open(session.file, dir.path(), new FileSessionStorage(), {
						suppressBreadcrumb: true,
					});
					try {
						expect(await differencesThroughManager(opened, view, session)).toEqual([]);
					} finally {
						await opened.close();
					}
				} finally {
					await manager.close();
				}
			},
			300_000,
		);
	}
});
