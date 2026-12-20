/**
 * Each session reducer's read equals the base's reader that it replaces (`base-readers.ts`, frozen as fork commit
 * `e0e4177f` has them), on the generated sessions of `resume-same-session.ts`: at every compaction on the leaf's path
 * whose record serves a read, each reducer is read from that record plus the entries from its cut on, and where that
 * read throws its typed fence the answer is the one the caller ends with after the history load the fence starts (the
 * reducer folded over every entry). The base reader reads every entry. Where the settled design narrows an answer, both
 * answers go through a projection this file writes from the design's words: the session-facts tip's id and timestamp;
 * the prompt-cache reply's provider, model, api, timestamp, whole usage, promptCacheModelKey and requestedModel; and the
 * date-and-directory placements of the conversation the query's root and digest name. The roster, Vibe and (with
 * `OMP_TEST_RESUME_EXTENSIONS`) the replay ledger's state are compared too. `RESUME_SAME_CASES` picks the sessions.
 */
import { afterAll, beforeAll, describe, expect, it, setSystemTime, spyOn } from "bun:test";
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
import { type DateCwdReminderPlacement, dateCwdPlacementsReducer } from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { modelMentionsReducer, readModelMentions } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import {
	MODEL_COOLDOWN_ENTRY_TYPE,
	PROVIDER_FALLBACKS_ENTRY_TYPE,
	sessionFactsReducer,
} from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { promptCacheReducer } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import { lastSessionTransfer } from "@oh-my-pi/pi-coding-agent/session/session-transfer-marker";
import { modelContextReducer } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { extractSessionInit, hasConversationalHistory, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionReducersModule from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import {
	type AnySessionReducer,
	entriesStreamReader,
	fullReadSessionReducer,
	readSessionReducer,
	reducerResumeBase,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { ircRostersReducer } from "@oh-my-pi/pi-coding-agent/task/irc-roster-records";
import { todoReducer } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { vibeLifecycleReducer } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle-records";
import { TempDir } from "@oh-my-pi/pi-utils";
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
import { activeModelUsage, entriesReader, recordTail } from "./reducer-readers";
import { forkPodSession, generatePodSession, type PodSession, registerPodRules, smallForkPodSession } from "./resume-same-session";
import { declareResumeExtensions, deterministic, FullReadStorage, type NewestCompaction, registerFoldedCards, RESUME_EXTENSIONS } from "./resume-tail-fixture";

const CASES: readonly { name: string; newest: NewestCompaction; fork?: "many origins" | "few origins" }[] = [
	{ name: "keeps", newest: "keeps" },
	{ name: "unreplayable", newest: "unreplayable" },
	{ name: "keeps-none-ended", newest: "keeps-none-ended" },
	{ name: "keeps-none-cut-off", newest: "keeps-none-cut-off" },
	{ name: "replay-through", newest: "replay-through" },
	{ name: "a fork of many usage origins", newest: "keeps", fork: "many origins" },
	{ name: "a fork of few usage origins", newest: "keeps", fork: "few origins" },
];
const PICKED = process.env.RESUME_SAME_CASES?.split(",");
/** The append window the memory reads ask for: the pods' settings. */
const APPEND = { everyNTurns: 1, options: { cwd: "/work", excludePatterns: [], editMode: "replace" as never } };
const RETAIN = { everyNTurns: 1, overlapTurns: 0 };
/** Reads by reducer: from the record, and fenced (answered after the history load). */
const reads: Record<string, { record: number; fenced: number }> = {};
/** The plugins' replay ledger reducer and pi-envoy's full-scan reader of its replay state, where they are loaded. */
let ledger: { reducer: AnySessionReducer; replaySnapshot: (entries: readonly unknown[], now: number) => { state: unknown } } | undefined;

beforeAll(async () => {
	if (RESUME_EXTENSIONS.length === 0) return;
	using dir = TempDir.createSync("@omp-reducers-base-plugins-");
	const registering = spyOn(sessionReducersModule, "registerSessionReducer");
	await declareResumeExtensions(dir.path());
	const registered = registering.mock.calls.map(([reducer]) => reducer as AnySessionReducer);
	registering.mockRestore();
	const envoy = RESUME_EXTENSIONS.find(file => file.endsWith("pi-envoy/extensions/envoy.ts"));
	const reducer = registered.find(item => item.id === "pi-envoy.replay-ledger");
	expect(envoy).toBeDefined();
	expect(reducer).toBeDefined();
	// pi-envoy is no dependency of this package: its full-scan reader comes from the tree OMP_TEST_RESUME_EXTENSIONS names.
	const { replaySnapshot } = await import(`${envoy!.slice(0, -"extensions/envoy.ts".length)}src/missed-messages.ts`);
	ledger = { reducer: reducer!, replaySnapshot };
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
 * One reducer beside the base's reader it replaces and each query. `adapt` puts the reducer's answer in the reader's
 * shape (a map as its entries, an entry as the contract read from it); `omits` says where the answer names part of it
 * as left out, which the caller answers after the history load; `project` is the design's narrowing, which both
 * answers go through.
 */
interface BaseCase {
	reducer: AnySessionReducer;
	queries: (view: View, session: PodSession) => Record<string, unknown>;
	base: (view: View, query: unknown) => unknown;
	adapt?: (answer: unknown, query: unknown) => unknown;
	omits?: (answer: unknown, query: unknown) => boolean;
	project?: (answer: unknown, query: unknown) => unknown;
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
	const conversation = placements.some(placement => placement.conversation === query.root && placement.turn === query.root)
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
				if (data?.version === 1 && Array.isArray(data.fallbacks)) providerFallbacks = { entryId: entry.id, fallbacks: data.fallbacks };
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
				: conversationOf((answer as { placements: DateCwdReminderPlacement[] }).placements, query as { root: string; digest: string }),
	},
	{
		reducer: ircRostersReducer as unknown as AnySessionReducer,
		queries: (_view, session) => ({ "": [...new Set(session.rosterBlocks), "never-rendered"] }),
		base: ({ all }, query) => {
			const keys = query as string[];
			const { renders, recorded } = baseRecordedIrcRosters(all, keys);
			return { rosters: [...renders].sort(([a], [b]) => (a < b ? -1 : 1)), recorded: keys.map(key => recorded.has(key)) };
		},
		omits: (answer, query) =>
			(query as string[]).some(key => (answer as { recorded: { has(key: string): boolean | undefined } }).recorded.has(key) === undefined),
		adapt: (answer, query) => {
			const { rosters, recorded } = answer as { rosters: Map<string, unknown>; recorded: { has(key: string): boolean | undefined } };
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
		base: ({ all, path }, query) => baseVibeLifecycle(all, path, query as { ownerId: string; parentSessionId: string }),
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
			const read = query as { recallTurns?: number; scope?: string; retain?: unknown; append?: unknown; documentId?: string };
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
			answer.retained = { entryId: position.index === -1 ? undefined : all[position.index]!.id, start: position.start };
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
];

/** `value` as JSON text, a map or a set as its entries, for a failure message. */
function shown(value: unknown): string {
	return (
		JSON.stringify(value, (_key, item: unknown) => (item instanceof Map ? [...item] : item instanceof Set ? [...item] : item)) ??
		"undefined"
	).slice(0, 300);
}

/** Where `a`, the reducer's answer, and `b`, the base's, first differ: the path and both values; undefined where equal. */
function firstDifference(a: unknown, b: unknown, at: string): string | undefined {
	if (Bun.deepEquals(a, b)) return undefined;
	if (typeof a === "object" && a !== null && typeof b === "object" && b !== null && !(a instanceof Map) && Array.isArray(a) === Array.isArray(b)) {
		const keys = Array.isArray(a)
			? Array.from({ length: Math.max(a.length, (b as unknown[]).length) }, (_, index) => String(index))
			: [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
		for (const key of keys) {
			const found = firstDifference((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${at}.${key}`);
			if (found) return found;
		}
	}
	return `at ${at || "the root"}: reducer ${shown(a)} | base ${shown(b)}`;
}

/**
 * Each reducer's answer at `compactionId`'s record against the base's reader over the whole session: the differences,
 * each named by reducer and query. A read the record cannot serve takes the answer after the history load.
 */
function differencesAt(manager: SessionManager, session: PodSession, compactionId: string): string[] {
	const all = manager.getEntries();
	const path = manager.getBranch();
	const now = Date.now();
	const view: View = { all, path, now };
	const { tail, tailPath } = recordTail({ getEntries: () => all, getBranch: () => path }, compactionId);
	if (!reducerResumeBase(tail, tailPath, now, manager.getSessionId())) return [];
	const history = entriesReader(all);
	const stream = entriesStreamReader(all);
	const differences: string[] = [];
	const cases: BaseCase[] = [...BASE_CASES];
	if (ledger) {
		cases.push({
			reducer: ledger.reducer,
			queries: () => ({ state: "state" }),
			base: ({ all: entries, now: at }) => ledger!.replaySnapshot(entries, at).state,
			// The design keeps the replay state for the `state` query: the reducer's answer narrowed to it.
			project: answer =>
				typeof answer === "object" && answer !== null && "state" in answer && "ledger" in answer ? answer.state : answer,
		});
	}
	for (const item of cases) {
		const count = (reads[item.reducer.id] ??= { record: 0, fenced: 0 });
		for (const [name, query] of Object.entries(item.queries(view, session))) {
			let head: unknown;
			try {
				head = readSessionReducer(item.reducer, tail, tailPath, now, query as never, manager.getSessionId(), history, stream);
				if (item.omits?.(head, query)) throw new SessionHistoryNotLoadedError(`${item.reducer.id} left part of its answer out`);
				count.record++;
			} catch (error) {
				if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
				head = fullReadSessionReducer(item.reducer, all, path, now, query as never);
				count.fenced++;
			}
			const project = item.project ?? ((answer: unknown) => answer);
			const got = project(item.adapt ? item.adapt(head, query) : head, query);
			const want = project(item.base(view, query), query);
			const difference = firstDifference(got, want, "");
			if (difference) differences.push(`${item.reducer.id} / ${name}: ${difference}`);
		}
	}
	return differences;
}

describe("session reducers against the base's readers they replace", () => {
	for (const item of CASES.filter(candidate => !PICKED || PICKED.includes(candidate.name))) {
		it(`on the generated session where ${item.name}`, async () => {
			using dir = TempDir.createSync("@omp-reducers-base-");
			registerFoldedCards();
			registerPodRules();
			const undo = deterministic();
			let session: PodSession;
			try {
				session = await generatePodSession(dir.path(), item.newest, { copyAfterCut: item.fork === undefined });
				if (item.fork === "many origins") session = await forkPodSession(dir.path(), session);
				if (item.fork === "few origins") session = await smallForkPodSession(dir.path(), session);
			} finally {
				undo();
			}
			setSystemTime(new Date(session.endedAt + 60_000));
			const manager = await SessionManager.open(session.file, dir.path(), new FullReadStorage(), { suppressBreadcrumb: true });
			try {
				const path = manager.getBranch();
				const compactions = path.filter((entry): entry is CompactionEntry => entry.type === "compaction" && entry.resume !== undefined);
				expect(compactions.length).toBeGreaterThan(0);
				const differences = compactions.flatMap(entry => differencesAt(manager, session, entry.id).map(text => `${entry.id}: ${text}`));
				expect(differences).toEqual([]);
			} finally {
				await manager.close();
			}
		}, 300_000);
	}
});
