/**
 * `omp --restore`: a session goes on with what its last process left unfinished when
 * it ended ({@link restoreSession}): the turn it was in
 * ({@link AgentSession.restoreInterruptedTurn}) and the subagents it was running.
 *
 * The parent's latest activation before this restore limits recovery to
 * subagents active since that boundary, including revivals registered before
 * a second crash; older interrupted work is not restarted.
 * Every persisted subagent transcript under the session ({@link listSubSessionFiles}),
 * read one at a time, each before its own children, whose selected branch its process
 * left mid-turn ({@link hasRestorableTurn}), that was not killed (no tombstone), has no
 * subagent above it that was killed or stopped, nor one parked at a terminal `yield`
 * ({@link isParkedRun}), belongs to its parent's current conversation (not to work a
 * `/clear` or a move to another branch left behind, {@link spawnedInCurrentConversation}),
 * was not discarded by its parent (a worker of a stopped work pool) and can be revived (a
 * `session_init` contract, not isolated) runs one
 * more monitored turn as a background job of its parent: the lifecycle reviver
 * rebuilds it from its transcript, {@link runSubagentFollowUpTurn} goes on with the
 * cut-off turn and drives it to `yield` (then through the steps a stepped run had not
 * sent yet), and the parent receives the result as the
 * ordinary `async-result` of a job with the subagent's id, the id its first run's
 * job had, so a parent waiting on that job finds it again. A parent whose own
 * restored turn was cut off in the `task` call that spawned such subagents does not
 * replay that call ({@link ContinuingSubagents}): it would spawn them a second time.
 *
 * Most transcripts belong to subagents that finished. Restore reads only a bounded tail of
 * those, and only the header of a killed one, unless a subagent under it may go on
 * ({@link transcriptsToRead}).
 *
 * `/restart` relaunches with `--restore` after a teardown that cuts every running
 * turn off as a process exit does, so a restart and a crash go on the same way.
 */
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isRecord, logger, stringProperty } from "@oh-my-pi/pi-utils";
import { AsyncJobError, type AsyncJobManagerApi } from "../async";
import { EVAL_STATE_CONTEXT_TYPE, isEvalStateContext } from "../eval/state";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { type AgentRef, AgentRegistry, agentTranscriptStorage } from "../registry/agent-registry";
import { ensurePersistedRoster } from "../registry/persisted-agents";
import type { AgentSession } from "../session/agent-session";
import { ASYNC_RESULT_MESSAGE_TYPE } from "../session/async-job-delivery";
import { assistantToolCallContent } from "../session/cold-message";
import {
	type ContinuingSubagents,
	hasRestorableTurn,
	isInterruptedToolResult,
	isInterruptedTurnAbort,
	SESSION_ACTIVATION_CUSTOM_TYPE,
} from "../session/exit-diagnostics";
import { GENERIC_ABORT_SENTINEL, USER_INTERRUPT_LABEL } from "../session/messages";
import { activeBranch, type PersistedSessionInit, type SessionEntry } from "../session/session-entries";
import { extractSessionInit } from "../session/session-manager";
import { customSessionStorage, defaultSessionStorage } from "../session/session-storage";
import { listSubSessionFiles, loadSubSession, type SubSession } from "../session/sub-sessions";
import type { EventBus } from "../utils/event-bus";
import { runSubagentFollowUpTurn, softRequestBudgetFor } from "./executor";
import { persistedAgentDefinition, persistedAgentName } from "./persisted-revive";
import { transcriptsToRead } from "./restore-transcripts";
import { readStepProgress, type StepProgress } from "./steps";
import { formatTaskResultSummary } from "./result-summary";
import { readDiscardedLaunch } from "./speculative-launch";
import { cfgTaskMaxRuntimeMs } from "./settings";
import { isTaskToolDetails } from "./task-details";
import { buildWorkPoolOutputSchema } from "./workpool-yield";

const SUBAGENT_REACTIVATION_CUSTOM_TYPE = "subagent_reactivation";

function previousActivation(entries: readonly SessionEntry[]): { start: number; reactivated: Set<string> } | undefined {
	let current = false;
	const reactivated = new Set<string>();
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "custom") continue;
		if (entry.customType === SESSION_ACTIVATION_CUSTOM_TYPE) {
			if (!current) {
				current = true;
				continue;
			}
			const start = Date.parse(entry.timestamp);
			return Number.isFinite(start) ? { start, reactivated } : undefined;
		}
		if (current && entry.customType === SUBAGENT_REACTIVATION_CUSTOM_TYPE && typeof entry.data === "string") {
			reactivated.add(entry.data);
		}
	}
	return undefined;
}

/**
 * When the last message of `entries` was written. A later process that only opens a cut-off transcript runs exit
 * recovery on it, which writes results for the calls the cut left without one ({@link isInterruptedToolResult}), passed
 * over here, and the record that ends the turn ({@link isInterruptedTurnAbort}), which counts at the cut time it gives,
 * not at the time it was written: neither is work of the process that wrote it.
 */
function lastMessageTime(entries: readonly SessionEntry[]): number | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "message" || isInterruptedToolResult(entry.message)) continue;
		const timestamp = isInterruptedTurnAbort(entry.message) ? entry.message.timestamp : Date.parse(entry.timestamp);
		return Number.isFinite(timestamp) ? timestamp : undefined;
	}
	return undefined;
}

/** Where restored subagents' lifecycle and progress frames go, as a live run's do. */
export interface RestoreOptions {
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
}

/** What `omp --restore` went on with. */
export interface RestoreOutcome {
	/** The session's own interrupted turn goes on. */
	turn: boolean;
	/** Ids of the subagents that go on with theirs, parents before their children. */
	subagents: string[];
}

/**
 * Has `session` go on with what its last process left unfinished: its subagents'
 * interrupted turns, each as a background job of its parent (registered first, so
 * a resumed turn waiting on such a job finds it), then its own interrupted turn.
 */
export async function restoreSession(session: AgentSession, options: RestoreOptions = {}): Promise<RestoreOutcome> {
	const manager = session.asyncJobManager;
	let revivals: Revival[] = [];
	if (manager) {
		revivals = await findRevivals(session);
		for (const revival of revivals) await startRevival(session, manager, revival, revivals, options);
	}
	if (revivals.length > 0) logger.info("Restored interrupted subagents", { ids: revivals.map(r => r.id) });
	const turn = await session.restoreInterruptedTurn(continuingOf(MAIN_AGENT_ID, revivals));
	return { turn, subagents: revivals.map(revival => revival.id) };
}

/** A subagent its last process left mid-turn that can go on. */
interface Revival {
	/** Slash-joined path under the session ("Parent/Child"). */
	key: string;
	id: string;
	ref: AgentRef;
	sessionFile: string;
	init: PersistedSessionInit;
	steps: StepProgress | undefined;
}

/** The revivals `ownerId` spawned, keyed by its spawning call. */
function continuingOf(ownerId: string, revivals: readonly Revival[]): ContinuingSubagents {
	const calls: Record<string, string[]> = {};
	for (const { id, ref, init } of revivals) {
		if ((ref.parentId ?? MAIN_AGENT_ID) !== ownerId || !init.parentToolCallId) continue;
		(calls[init.parentToolCallId] ??= []).push(id);
	}
	return calls;
}

/**
 * What restore keeps of a subagent transcript after it releases the entries: what its children
 * are judged by. Only one transcript's entries are held at a time.
 */
interface RestoreSubject {
	agentId: string;
	parent: string | null;
	/** When its transcript began (its header's time), in epoch ms; NaN when unreadable. */
	spawnedAt: number;
	/** The parent's call its latest `session_init` names. */
	spawnCallId: string | undefined;
	/** It, or a subagent above it, was killed (tombstone) or its last turn ended on a stop ({@link endsOnStop}). */
	stoppedAtOrAbove: boolean;
	/** A subagent above it is parked at a terminal `yield` restore does not go on with ({@link isParkedRun}). */
	underParked: boolean;
	/** Its own run is parked so (read only for a subagent with children). */
	parked: boolean;
	/** What it records of its own subagents; only for a subagent with children. */
	spawned: SpawnRecords | undefined;
}

/**
 * Every subagent of `session` that its last process left mid-turn and that can go on
 * (see the module docs), parents before their children. None for a session without a file.
 * Reads the transcripts one at a time, each before its own children, and keeps of each only
 * a {@link RestoreSubject}, and the contract and step progress of the ones that go on.
 */
async function findRevivals(session: AgentSession): Promise<Revival[]> {
	const sessionFile = session.sessionManager.getSessionFile();
	if (!sessionFile) return [];
	const previous = previousActivation(session.sessionManager.getEntries());
	if (previous === undefined) {
		logger.debug("Previous session activation unknown; subagents not restored");
		return [];
	}
	const registry = AgentRegistry.global();
	const storage = customSessionStorage(session.sessionManager.getStorage?.());
	await ensurePersistedRoster(registry, sessionFile, storage);
	const files = await listSubSessionFiles(sessionFile, { storage });
	const withChildren = new Set(files.map(file => file.parent));
	// Read on the first subagent judged against it: a restore with no subagent to judge reads nothing
	// more of the session's own transcript, whose older entries a cold store keeps out of memory.
	let rootSpawns: SpawnRecords | undefined;
	const subjects = new Map<string, RestoreSubject>();
	const spawnsOf = (parent: string | null) =>
		parent === null
			? (rootSpawns ??= readSpawnRecords(session.sessionManager.getEntries(), session.sessionManager.getLeafId()))
			: subjects.get(parent)?.spawned;
	const toRead = await transcriptsToRead(files, storage ?? defaultSessionStorage());
	const revivals: Revival[] = [];
	for (const file of files) {
		// The others finished or were killed, and no subagent under them can go on: none of them is revived or judges one.
		if (!toRead.has(file.key)) continue;
		const sub = await loadSubSession(file, storage ?? defaultSessionStorage(), key =>
			logger.warn("Subagent transcript unreadable; not restored", { key }),
		);
		if (!sub) continue;
		const parent = sub.parent === null ? undefined : subjects.get(sub.parent);
		const branch = activeBranch(sub.entries, sub.leafId);
		const hasChildren = withChildren.has(file.key);
		const subject: RestoreSubject = {
			agentId: sub.agentId,
			parent: sub.parent,
			spawnedAt: sub.header ? Date.parse(sub.header.timestamp) : Number.NaN,
			spawnCallId: spawnCallOf(sub),
			stoppedAtOrAbove: sub.aborted || endsOnStop(branch) || parent?.stoppedAtOrAbove === true,
			underParked: parent !== undefined && (parent.underParked || parent.parked),
			parked: hasChildren && isParkedRun(branch),
			spawned: hasChildren ? readSpawnRecords(sub.entries, sub.leafId) : undefined,
		};
		subjects.set(file.key, subject);
		// A key outage's failed turn is left: the parent may hold that failure, and a revive would run the work twice.
		if (sub.aborted || !hasRestorableTurn(branch, { keyOutage: false })) continue;
		const id = sub.agentId;
		const lastMessage = lastMessageTime(branch);
		if (lastMessage === undefined || (lastMessage <= previous.start && !previous.reactivated.has(id))) continue;
		if (parent?.stoppedAtOrAbove) {
			logger.debug("Interrupted subagent is under a subagent that was killed or stopped; not restored", { id });
			continue;
		}
		if (subject.underParked) {
			logger.debug("Interrupted subagent is under a parked subagent restore leaves; not restored", { id });
			continue;
		}
		if (!inCurrentConversation(subject, subjects, spawnsOf)) {
			logger.debug("Interrupted subagent belongs to work its parent left; not restored", { id });
			continue;
		}
		if (stoppedWithPool(sub.entries, branch, subject, spawnsOf(sub.parent))) {
			logger.debug("Interrupted subagent was stopped with its work pool; not restored", { id });
			continue;
		}
		const ref = registry.get(id);
		const init = extractSessionInit(sub.entries);
		const expectedFile = path.resolve(sessionFile.slice(0, -6), `${file.key}.jsonl`);
		if (
			!ref?.sessionFile ||
			ref.kind !== "sub" ||
			agentTranscriptStorage(ref) !== storage ||
			path.resolve(ref.sessionFile) !== expectedFile ||
			!init ||
			init.isolated
		) {
			logger.debug("Interrupted subagent cannot be revived; not restored", { id });
			continue;
		}
		revivals.push({
			key: file.key,
			id,
			ref,
			sessionFile: ref.sessionFile,
			init,
			steps: readStepProgress(sub.entries),
		});
	}
	// Parents first: a child's result is delivered to its parent's session.
	return revivals.sort((a, b) => a.key.split("/").length - b.key.split("/").length);
}

/** The parent's call the latest `session_init` names: `spawnCallId`, else the `task` call (`parentToolCallId`). */
function spawnCallOf(sub: SubSession): string | undefined {
	const init = sub.entries.findLast(entry => entry.type === "session_init");
	return init?.spawnCallId ?? init?.parentToolCallId;
}

/**
 * Whether `subject`'s parent stopped it with its work pool. A stop the parent wrote at or after the
 * subagent's last message (on any branch of either) stopped it. So did a discard that stands
 * ({@link SpawnRecords.discardedAt}) and that came after its spawn, though a tool call it had
 * running wrote its result after the stop; unless it took new input after the discard (someone
 * woke it after the stop).
 */
function stoppedWithPool(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
	subject: RestoreSubject,
	spawned: SpawnRecords | undefined,
): boolean {
	if (!spawned) return false;
	const lastMessage = lastMessageTime(entries);
	const lastStop = spawned.lastDiscardAt.get(subject.agentId);
	if (lastMessage !== undefined && lastStop !== undefined && lastStop >= lastMessage) return true;
	const discardedAt = spawned.discardedAt.get(subject.agentId);
	if (discardedAt === undefined || !Number.isFinite(subject.spawnedAt) || subject.spawnedAt > discardedAt)
		return false;
	return !branch.some(entry => isTurnInput(entry) && Date.parse(entry.timestamp) > discardedAt);
}

/**
 * Whether the branch's last message, after its last `/clear`, is a record only a stop
 * writes: a person's interrupt ({@link USER_INTERRUPT_LABEL}), or the record that ends a
 * turn whose retry was stopped (`Retry cancelled`).
 */
function endsOnStop(branch: readonly SessionEntry[]): boolean {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type === "reset_boundary") return false;
		if (entry.type !== "message") continue;
		const { message } = entry;
		return (
			message.role === "assistant" &&
			message.stopReason === "aborted" &&
			(AIError.is(message.errorId, AIError.Flag.UserInterrupt) ||
				message.errorMessage === USER_INTERRUPT_LABEL ||
				message.errorMessage === "Retry cancelled")
		);
	}
	return false;
}

/**
 * Whether the branch's last turn, after its last `/clear`, ended at a terminal `yield`
 * ({@link yieldEndsRun}) and is not restorable ({@link hasRestorableTurn}): the run is over or
 * parked on async work it had pending, and restore does not go on with it. Nothing takes the
 * results of the subagents under it.
 */
function isParkedRun(branch: readonly SessionEntry[]): boolean {
	if (hasRestorableTurn(branch)) return false;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type === "reset_boundary" || isTurnInput(entry)) return false;
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "toolResult") {
			if (message.toolName === "yield" && !message.isError && yieldEndsRun(message.details)) return true;
			continue;
		}
		// The executor's abort that stops a parked run, or a process exit, follows its `yield`.
		if (message.role === "assistant" && !isProcessExitRecord(message)) return false;
	}
	return false;
}

/**
 * Whether a `yield` tool result whose call succeeded ends its run: every yield but an incremental
 * section (`type` a non-empty string array) that does not complete its workpool batch.
 */
function yieldEndsRun(details: unknown): boolean {
	if (!isRecord(details)) return true;
	if (details.complete === true) return true;
	return !(
		details.status === "success" &&
		Array.isArray(details.type) &&
		details.type.length > 0 &&
		details.type.every(item => typeof item === "string")
	);
}

/**
 * Whether `message` is the record a turn ends on when its process goes away: the
 * interrupted-turn abort, or an abort that gives no reason of its own (a quit, `/restart`,
 * a signal). An abort that gives a reason (a stop) ended a turn that lived on.
 */
function isProcessExitRecord(message: AgentMessage): boolean {
	return (
		isInterruptedTurnAbort(message) ||
		(message.role === "assistant" &&
			message.stopReason === "aborted" &&
			(AIError.is(message.errorId, AIError.Flag.Abort) || message.errorMessage === GENERIC_ABORT_SENTINEL))
	);
}

/**
 * Whether a transcript entry is input that starts a turn: a message other than a reply or a tool
 * result, or a custom message, but for the eval runtime snapshot, which a process adds, not a sender.
 */
function isTurnInput(entry: SessionEntry): boolean {
	if (entry.type === "custom_message") return entry.customType !== EVAL_STATE_CONTEXT_TYPE;
	if (entry.type !== "message") return false;
	const { message } = entry;
	return message.role !== "assistant" && message.role !== "toolResult" && !isEvalStateContext(message);
}

/** What a parent's transcript (or the session's own) records of the subagents it spawned. */
interface SpawnRecords {
	/** Those any record of its current conversation (its selected branch after its last `/clear`) names. */
	inConversation: Set<string>;
	/** Those any record names, on any branch, before or after the last `/clear`. */
	named: Set<string>;
	/**
	 * Spawns it discarded (a launch nobody adopted, a worker of a work pool it stopped), each with when its
	 * discard was written (epoch ms), read on the selected branch from the root on: a discard stands until a
	 * later `task` result names the id again, or a handover of a run of it that was not aborted happened at
	 * or after the discard.
	 */
	discardedAt: Map<string, number>;
	/** When it last wrote a discard of each spawn, on any branch, in epoch ms. */
	lastDiscardAt: Map<string, number>;
	/** When its last `/clear` was written, in epoch ms; undefined without one. */
	clearedAt: number | undefined;
	/** Tool call ids the replies of its current conversation made. */
	conversationCalls: Set<string>;
	/** Tool call ids every saved reply made, on any branch. */
	savedCalls: Set<string>;
}

function readSpawnRecords(entries: readonly SessionEntry[], leafId: string | null): SpawnRecords {
	const branch = activeBranch(entries, leafId);
	const reset = branch.findLastIndex(entry => entry.type === "reset_boundary");
	const clearedAt = reset < 0 ? undefined : Date.parse(branch[reset]!.timestamp);
	// The current conversation, as the same entry objects `entries` holds.
	const conversation = new Set(branch.slice(reset + 1));
	const named = new Set<string>();
	const inConversation = new Set<string>();
	const savedCalls = new Set<string>();
	const conversationCalls = new Set<string>();
	const lastDiscardAt = new Map<string, number>();
	for (const entry of entries) {
		const current = conversation.has(entry);
		for (const id of recordedAgentIds(entry)) {
			named.add(id);
			if (current) inConversation.add(id);
		}
		// A cold reply's tool calls come from its mark, so its record is not read back.
		if (entry.type === "message") {
			for (const part of assistantToolCallContent(entry)) {
				if (part?.type !== "toolCall") continue;
				savedCalls.add(part.id);
				if (current) conversationCalls.add(part.id);
			}
		}
		const stopped = readDiscardedLaunch(entry);
		const writtenAt = Date.parse(entry.timestamp);
		if (stopped === undefined || Number.isNaN(writtenAt)) continue;
		if (writtenAt > (lastDiscardAt.get(stopped) ?? Number.NEGATIVE_INFINITY)) lastDiscardAt.set(stopped, writtenAt);
	}
	const discardedAt = new Map<string, number>();
	for (const entry of branch) {
		const writtenAt = Date.parse(entry.timestamp);
		const launch = readDiscardedLaunch(entry);
		if (launch !== undefined) {
			discardedAt.set(launch, writtenAt);
			continue;
		}
		if (discardedAt.size === 0) continue;
		for (const id of taskResultAgentIds(entry)) discardedAt.delete(id);
		for (const held of heldResults(entry, false)) {
			const discarded = discardedAt.get(held.id);
			if (discarded !== undefined && !((held.handedAt ?? writtenAt) < discarded)) discardedAt.delete(held.id);
		}
	}
	return { inConversation, named, discardedAt, lastDiscardAt, clearedAt, conversationCalls, savedCalls };
}

/**
 * Whether `subject` belongs to the session's current conversation: it, and each subagent above
 * it, was spawned in its parent's current conversation ({@link spawnedInCurrentConversation}),
 * since the subagents of work a `/clear` left behind are that work too. A parent whose
 * transcript was not read judges nothing.
 */
function inCurrentConversation(
	subject: RestoreSubject,
	subjects: ReadonlyMap<string, RestoreSubject>,
	spawnsOf: (parent: string | null) => SpawnRecords | undefined,
): boolean {
	let current: RestoreSubject | undefined = subject;
	while (current) {
		const spawned = spawnsOf(current.parent);
		if (spawned && !spawnedInCurrentConversation(current, spawned)) return false;
		current = current.parent === null ? undefined : subjects.get(current.parent);
	}
	return true;
}

/**
 * Whether `subject` was spawned in its parent's current conversation. One whose `session_init`
 * names the call it was spawned under belongs to the conversation whose reply made that call. One
 * whose call no saved reply made, or that names none, is placed by the records: a record of the
 * current conversation names it; one anywhere else places it in work the parent left. When no
 * record names it, its transcript must have begun after the last `/clear`.
 */
function spawnedInCurrentConversation(subject: RestoreSubject, spawned: SpawnRecords): boolean {
	const { spawnCallId } = subject;
	if (spawnCallId !== undefined && spawned.conversationCalls.has(spawnCallId)) return true;
	if (spawnCallId !== undefined && spawned.savedCalls.has(spawnCallId)) return false;
	if (spawned.inConversation.has(subject.agentId)) return true;
	if (spawned.named.has(subject.agentId)) return false;
	// An unreadable time judges nothing, and the subagent goes on.
	return spawned.clearedAt === undefined || !(subject.spawnedAt < spawned.clearedAt);
}

/** The subagent ids a parent's transcript entry names: a `task` result's, and those whose result it hands over. */
function recordedAgentIds(entry: SessionEntry): string[] {
	return [...taskResultAgentIds(entry), ...heldResults(entry, true).map(held => held.id)];
}

/** The subagent ids a persisted `task` tool result names: its settled results and its spawns' progress. */
function taskResultAgentIds(entry: SessionEntry): string[] {
	if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "task") return [];
	const { details } = entry.message;
	if (!isRecord(details)) return [];
	const ids: string[] = [];
	for (const list of [details.progress, details.results]) {
		if (!Array.isArray(list)) continue;
		for (const item of list) {
			const id = isRecord(item) ? stringProperty(item, "id") : undefined;
			if (id && !ids.includes(id)) ids.push(id);
		}
	}
	return ids;
}

/** A subagent whose result a parent's transcript entry hands it, and when it was handed over when the entry says (epoch ms). */
interface HeldResult {
	id: string;
	handedAt?: number;
}

/**
 * The subagents whose result a parent's transcript entry hands it: a `task` result's settled
 * results, and the settled jobs a background job's delivery (`async-result`), a `wait` or a kill
 * of a settled job returned, with the subagents such a job reports (a work pool's workers, its
 * `agentResults`). A run its abort ended, or that was lost with its worker, counts only with
 * `wentOn` (the parent took a turn after it, so it read it).
 */
function heldResults(entry: SessionEntry, wentOn: boolean): HeldResult[] {
	if (entry.type === "custom_message") {
		return entry.customType === ASYNC_RESULT_MESSAGE_TYPE ? settledJobResults(entry.details, wentOn) : [];
	}
	if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
	const { toolName } = entry.message;
	// Each read of a cold result's `details` reads its record back from the store: read them once,
	// and only of a result that can hand a subagent's result over.
	if (toolName !== "task" && toolName !== "eval" && toolName !== "wait" && toolName !== "write") return [];
	const { details } = entry.message;
	if (toolName === "task") return isTaskToolDetails(details) ? agentResultsHeld(details.results, wentOn) : [];
	if (toolName === "eval") return isRecord(details) ? agentResultsHeld(details.agentResults, wentOn) : [];
	if (toolName === "wait") return settledJobResults(details, wentOn);
	// A `write` to `proc://<id>/kill` of a settled job hands its result over.
	if (toolName !== "write" || !isRecord(details) || !isRecord(details.proc) || details.proc.op !== "cancel") return [];
	return settledJobResults(details.proc, wentOn);
}

/** The results a job report's settled jobs hand over: each job's own agent's and its `agentResults`. */
function settledJobResults(details: unknown, wentOn: boolean): HeldResult[] {
	if (!isRecord(details) || !Array.isArray(details.jobs)) return [];
	const held: HeldResult[] = [];
	for (const job of details.jobs) {
		if (!isRecord(job) || job.status === "running") continue;
		const id =
			stringProperty(job, "agentId") ??
			stringProperty(job, "agentUrlId") ??
			stringProperty(job, "jobId") ??
			stringProperty(job, "id");
		if (id) held.push({ id });
		held.push(...agentResultsHeld(job.agentResults, wentOn));
	}
	return held;
}

/**
 * The subagents a list of results names (a `task` result's `results`, an `eval` result's or a settled
 * job's `agentResults`), with the handover times it gives. A run its abort ended, or that was lost with
 * its worker, counts only with `wentOn`.
 */
function agentResultsHeld(results: unknown, wentOn: boolean): HeldResult[] {
	if (!Array.isArray(results)) return [];
	const held: HeldResult[] = [];
	for (const result of results) {
		if (!isRecord(result)) continue;
		const id = stringProperty(result, "id");
		if (!id || (!wentOn && (result.aborted === true || result.workerLost === true))) continue;
		held.push(typeof result.handedAt === "number" ? { id, handedAt: result.handedAt } : { id });
	}
	return held;
}

/**
 * Register `revival`'s interrupted turn as a background job of its parent, telling it
 * which of its own children in `revivals` go on beside it.
 */
async function startRevival(
	session: AgentSession,
	manager: AsyncJobManagerApi,
	revival: Revival,
	revivals: readonly Revival[],
	options: RestoreOptions,
): Promise<void> {
	const { id, ref, sessionFile, init } = revival;
	const agentName = persistedAgentName(ref.displayName, init);
	const { steps } = revival;
	const continuing = continuingOf(id, revivals);
	// Persist ownership before launching a revival: its transcript may remain
	// unchanged if the process dies inside ensureLive or restoreInterruptedTurn.
	session.sessionManager.appendCustomEntry(SUBAGENT_REACTIVATION_CUSTOM_TYPE, id);
	await session.sessionManager.flush();
	manager.register(
		"task",
		id,
		async ({ signal }) => {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: persistedAgentDefinition(ref.displayName, init),
				message: init.task,
				restore: true,
				continuing,
				steps,
				workPoolYieldItems: init.workPoolYieldItems,
				// A workpool worker's `session_init` keeps its first batch's keyed schema; the batch
				// it was cut off in is the one its items name, and its yields are keyed to those.
				outputSchema: init.workPoolYieldItems
					? buildWorkPoolOutputSchema(init.workPoolYieldItems)
					: init.outputSchema,
				outputSchemaMode: init.outputSchemaMode,
				signal,
				eventBus: options.eventBus,
				subagentEventBus: options.subagentEventBus,
				artifactsDir: path.dirname(sessionFile),
				maxRuntimeMs: cfgTaskMaxRuntimeMs.get(session.settings),
				...softRequestBudgetFor(agentName, session.settings),
			});
			const text = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });
			const structuredOutput = result.structuredOutput;
			if (result.aborted || result.exitCode !== 0 || result.error !== undefined) {
				throw new AsyncJobError(text, structuredOutput);
			}
			return structuredOutput ? { text, structured: structuredOutput } : text;
		},
		{ id, agentId: id, ownerId: ref.parentId },
	);
}
