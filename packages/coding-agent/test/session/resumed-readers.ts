/**
 * The core readers at open over a resume, as the generated-session tests (`zz-r3-fuzz.test.ts`,
 * `resume-record-review2-fable-fuzz.test.ts`) compare them with a full read: each from its session reducer, read from
 * one compaction's record plus the entries from its cut on, in the shape those tests' `readersAt` gives. A read past
 * what the record retains throws `SessionHistoryNotLoadedError`; it is reported as {@link FENCED}, not as an answer.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import { composeRecallQuery, truncateRecallQuery } from "@oh-my-pi/pi-coding-agent/hindsight/content";
import { memoryTranscriptReducer } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { recallReducer } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { getContextNotes } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import {
	type DateCwdConversationQuery,
	dateCwdPlacementsReducer,
} from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import {
	interruptedTurnAbortOf,
	restorableTurnReducer,
	turnTailReducer,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { modelMentionsReducer } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import { branchFactsReducer, sessionFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { promptCacheReducer } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import { isRolloverRequestEntry, modelContextReducer } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { ResumeRecord, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { extractSessionInit } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	foldSessionReducer,
	readSessionReducer,
	reducerResumeBase,
	type SessionEntryReader,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { promptRecordsReducer } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { todoReducer } from "@oh-my-pi/pi-coding-agent/tools/todo";

/** A read the record could not serve. */
export const FENCED = Symbol("fenced");

/** A resume from one compaction's record: the entries from its cut on, that compaction holding its record. */
export interface ResumedView {
	readonly tail: readonly SessionEntry[];
	readonly tailPath: readonly SessionEntry[];
	readonly record: ResumeRecord;
	/** The read's time: no earlier than the record's build. */
	readonly now: number;
	/** Reads by id the entries before the cut that the record's states name. */
	readonly history?: SessionEntryReader;
}

/** What both reads know beside the entries (the generated-session tests' `ReadContext`). */
export interface ResumedReadContext {
	readonly sessionId: string;
	readonly retainBanks: readonly string[];
}

/** The generators' constants the readers are asked about. */
export interface ResumedConstants {
	readonly scopes: readonly string[];
	readonly recallTexts: readonly string[];
	readonly digests: readonly string[];
	readonly banks: readonly string[];
	readonly fallbackModel: { api: AssistantMessage["api"]; provider: string; model: string };
	/** The read time a cooldown is in force at, as the full read takes it. */
	readonly cooldownNow: number;
	/** The conversations a date and cwd reminder journal is asked for, each as its own reader (`dateCwd<n>`). */
	readonly dateCwdQueries?: readonly DateCwdConversationQuery[];
}

/** `tail` with every compaction but `compactionId` without its record, so a read starts from that one's record. */
export function onlyRecordOf(entries: readonly SessionEntry[], compactionId: string): SessionEntry[] {
	return entries.map(entry => {
		if (entry.type !== "compaction" || entry.id === compactionId || !("resume" in entry)) return entry;
		const { resume: _resume, ...plain } = entry;
		return plain as SessionEntry;
	});
}

/** The recall query a memory backend builds before a prompt (`composeRecallQuery`, `truncateRecallQuery`). */
export function recallQuery(latest: string, messages: { role: string; content: string }[]): string {
	return truncateRecallQuery(composeRecallQuery(latest, messages, 3), latest, 4000);
}

/**
 * The newest request after `path`'s last `/clear` that a rollover compaction can take ({@link isRolloverRequestEntry}), by
 * the fields a bounded model context keeps of it: its id and time; undefined where there is none.
 */
export function rolloverRequestOf(path: readonly SessionEntry[]): { id: string; timestamp: string } | undefined {
	const reset = path.findLastIndex(entry => entry.type === "reset_boundary");
	const request = path.slice(reset + 1).findLast(isRolloverRequestEntry);
	return request && { id: request.id, timestamp: request.timestamp };
}

/** The token totals `SessionStatsTracker.getTokenTotals` gives with no agent messages: the window's side calls. */
export function tokenTotals(activeModelUsage: readonly Usage[]) {
	const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	for (const usage of activeModelUsage) {
		tokens.input += usage.input;
		tokens.output += usage.output;
		tokens.reasoning += usage.reasoningTokens ?? 0;
		tokens.cacheRead += usage.cacheRead;
		tokens.cacheWrite += usage.cacheWrite;
		tokens.total += usage.totalTokens;
	}
	return tokens;
}

/** `reducer`'s answer over the resume, or {@link FENCED}. */
export function resumedRead<State, Answer, Query>(
	view: ResumedView,
	reducer: SessionReducer<State, Answer, Query>,
	query: Query,
): Answer | typeof FENCED {
	if (!reducerResumeBase(view.tail, view.tailPath, view.now, view.record.sessionId)) return FENCED;
	try {
		return readSessionReducer(
			reducer,
			view.tail,
			view.tailPath,
			view.now,
			query,
			view.record.sessionId,
			view.history,
		);
	} catch (error) {
		if (error instanceof SessionHistoryNotLoadedError) return FENCED;
		throw error;
	}
}

export function messageText(message: AgentMessage): string {
	return `${message.role}:${JSON.stringify("content" in message ? message.content : "")}`;
}

/**
 * The core readers over the resume `view`, by the keys of the generated-session tests' `readersAt` (and the derived
 * checks: `usage`, `compactionCount`, `pins`, `checkpoint`); a key whose reducer could not serve the read is
 * {@link FENCED}.
 */
export function resumedCoreReaders(
	view: ResumedView,
	read: ResumedReadContext,
	constants: ResumedConstants,
): Record<string, unknown> {
	// Where no reducer can start from the record (a patch or prune after its cut changed an entry before it), the
	// resume reads every entry: each read here is then the typed error's outcome, not an answer from the tail alone.
	const base = reducerResumeBase(view.tail, view.tailPath, view.now, read.sessionId);
	const get = <State, Answer, Query>(reducer: SessionReducer<State, Answer, Query>, query: Query) =>
		base ? resumedRead(view, reducer, query) : FENCED;
	const map = <T, R>(value: T | typeof FENCED, project: (value: T) => R): R | typeof FENCED =>
		value === FENCED ? FENCED : project(value);
	const context = get(modelContextReducer, undefined);
	const todo = get(todoReducer, undefined);
	const branch = get(branchFactsReducer, undefined);
	const facts = get(sessionFactsReducer, undefined);
	const restorable = get(restorableTurnReducer, undefined);
	const tail = get(turnTailReducer, "process-exit");
	const usage = get(usageReducer, undefined);
	const promptCache = get(promptCacheReducer, undefined);
	const memory = get(memoryTranscriptReducer, { recallTurns: 3 });
	const recalls = constants.scopes.map(scope => get(recallReducer, { scope, texts: constants.recallTexts }));
	const prompts = constants.digests.map(digest => get(promptRecordsReducer, digest));
	const hindsight = constants.banks.map(bank =>
		get(memoryTranscriptReducer, {
			scope: bank,
			...(read.retainBanks.includes(bank) && { retain: { everyNTurns: 3, overlapTurns: 2 } }),
		}),
	);
	const contextPath = base ? foldSessionReducer(modelContextReducer, view.tail, view.tailPath, base).path : undefined;
	const abort = (assumeExit: boolean) =>
		map(restorable, answer => {
			const message = interruptedTurnAbortOf(answer, constants.fallbackModel, { assumeExit });
			return message && { ...message, timestamp: assumeExit ? 0 : message.timestamp };
		});
	const allServed = <T>(values: readonly (T | typeof FENCED)[]): values is T[] =>
		values.every(value => value !== FENCED);
	return {
		context: map(context, value => ({
			messages: value.messages.map(messageText),
			models: value.models,
			thinkingLevel: value.thinkingLevel,
			serviceTier: value.serviceTier,
			mode: value.mode,
			modeData: value.modeData,
			ttsr: [...value.injectedTtsrRules].sort(),
		})),
		phases: map(todo, value => value.phases),
		hud: map(todo, value => value.hud),
		candidates: map(branch, value => value.modelCandidates),
		recalls: allServed(recalls)
			? recalls.map(value => [value.persisted, value.conversation, value.delivered, value.changes])
			: FENCED,
		recordedRecalls: map(recalls[0]!, value => value.recorded),
		notes: contextPath ? getContextNotes(contextPath) : FENCED,
		mentions: get(modelMentionsReducer, undefined),
		exit: map(tail, value => value.exit),
		interrupted:
			restorable === FENCED || tail === FENCED
				? FENCED
				: {
						restorable: restorable.restorable,
						abort: abort(false),
						restoreAbort: abort(true),
						exitFollows: tail.exitFollowsLastMessage,
					},
		interruptedResults: map(tail, value => value.interruptedToolResults.map(message => message.toolCallId)),
		pendingCalls: map(tail, value => value.pendingWarning),
		userTurns: map(memory, value => value.userTurns),
		tip: map(facts, value => value.conversationTip?.id),
		conversationalHistory: map(facts, value => value.conversationalHistory),
		exitRecordWritten: map(facts, value => value.assistantWritten),
		explicitMode: map(facts, value => value.explicitMode),
		evalHistory: map(branch, value => value.evalHistory),
		promptCache,
		promptCacheReply: map(promptCache, value => value?.reply),
		conversationTip: map(facts, value => value.conversationTip),
		rolloverRequest: contextPath ? rolloverRequestOf(contextPath) : FENCED,
		...Object.fromEntries(
			(constants.dateCwdQueries ?? []).map((query, index) => [
				`dateCwd${index}`,
				get(dateCwdPlacementsReducer, query),
			]),
		),
		tokens: map(usage, value => tokenTotals(value.activeModelUsage)),
		storedPrompts: allServed(prompts)
			? prompts.flatMap((value, index) =>
					value.storedPrompt ? [[constants.digests[index]!, value.storedPrompt]] : [],
				)
			: FENCED,
		hindsight: allServed(hindsight)
			? hindsight.map((value, index) => {
					const retained = read.retainBanks.includes(constants.banks[index]!);
					return {
						retained: value.retained?.entryId,
						unfinished: value.unfinished?.data,
						pending: value.newestPending,
						window: retained
							? value.retainWindow?.messages.map(message => `${message.role}:${message.content}`)
							: null,
					};
				})
			: FENCED,
		recallQuery: map(memory, value => {
			const history = (value.recallMessages ?? []) as { role: string; content: string }[];
			const lastUser = history.findLast(message => message.role === "user");
			return [
				recallQuery("the next prompt", [...history, { role: "user", content: "the next prompt" }]),
				lastUser ? recallQuery(lastUser.content, history) : null,
			];
		}),
		holds: allServed(prompts) ? prompts.map(value => value.hold?.since) : FENCED,
		init: map(facts, value => (value.sessionInit ? extractSessionInit([value.sessionInit]) : null)),
		transfer: map(facts, value => value.transfer),
		fallbacks: map(facts, value => value.providerFallbacks?.entryId),
		cooling: map(facts, value =>
			value.cooldowns
				.filter(cooldown => cooldown.data.untilMs > constants.cooldownNow)
				.map(cooldown => cooldown.entryId),
		),
		usage: map(usage, value => value.totals),
		compactionCount: map(facts, value => value.compactions),
		pins: map(branch, value => [...value.credentialPins]),
		checkpoint: map(branch, value => value.checkpoint),
	};
}
