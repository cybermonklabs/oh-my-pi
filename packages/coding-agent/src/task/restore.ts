/**
 * `omp --restore`: a session goes on with what its last process left unfinished when
 * it ended ({@link restoreSession}): the turn it was in
 * ({@link AgentSession.restoreInterruptedTurn}) and the subagents it was running.
 *
 * The parent's latest activation before this restore limits recovery to
 * subagents active since that boundary, including revivals registered before
 * a second crash; older interrupted work is not restarted.
 * Every persisted subagent transcript under the session ({@link collectSubSessions})
 * that its process left mid-turn, or whose turn ended because its provider key could
 * not be resolved ({@link hasRestorableTurn}), was not killed (no tombstone), has no
 * subagent above it that was killed or stopped (see {@link restoreSubagents}), belongs
 * to its parent's current conversation (not to work a `/clear` or a move to another
 * branch left behind, {@link SpawnRecords}) and can be revived (a `session_init`
 * contract, not isolated) runs one
 * more monitored turn as a background job of its parent: the lifecycle reviver
 * rebuilds it from its transcript, {@link runSubagentFollowUpTurn} goes on with the
 * cut-off turn and drives it to `yield` (then through the steps a stepped run had not
 * sent yet), and the parent receives the result as the
 * ordinary `async-result` of a job with the subagent's id, the id its first run's
 * job had, so a parent waiting on that job finds it again. A parent whose own
 * restored turn was cut off in the `task` call that spawned such subagents does not
 * replay that call ({@link ContinuingSubagents}): it would spawn them a second time.
 * A credential-unavailable turn goes on only while its parent holds no result
 * that settles it since the turn began (`SpawnRecords.awaitedByParent`).
 *
 * `/restart` relaunches with `--restore` after a teardown that cuts every running
 * turn off as a process exit does, so a restart and a crash go on the same way.
 */
import * as path from "node:path";
import { isRecord, logger, stringProperty } from "@oh-my-pi/pi-utils";
import { AsyncJobError, type AsyncJobManagerApi } from "../async";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { type AgentRef, AgentRegistry } from "../registry/agent-registry";
import { ensurePersistedRoster } from "../registry/persisted-agents";
import type { AgentSession } from "../session/agent-session";
import { ASYNC_RESULT_MESSAGE_TYPE } from "../session/async-job-delivery";
import {
	type ContinuingSubagents,
	SESSION_ACTIVATION_CUSTOM_TYPE,
	conversationTail,
	endsOnCredentialUnavailableTurn,
	hasRestorableTurn,
	isInterruptedTurnAbort,
} from "../session/exit-diagnostics";
import { isReasonlessAbort, isUserInterruptAbort } from "../session/messages";
import { activeBranch, type PersistedSessionInit, type SessionEntry } from "../session/session-entries";
import { extractSessionInit, type SessionManager } from "../session/session-manager";
import type { SessionStorage } from "../session/session-storage";
import { collectSubSessions, type SubSession } from "../session/sub-sessions";
import { RETRY_CANCELLED } from "../session/turn-recovery";
import type { EventBus } from "../utils/event-bus";
import { runSubagentFollowUpTurn, softRequestBudgetFor } from "./executor";
import { persistedAgentDefinition, persistedAgentName, tighterLimit } from "./persisted-revive";
import { readStepProgress } from "./steps";
import { formatTaskResultSummary } from "./result-summary";
import { isTaskToolDetails, taskCardAgentIds } from "./task-details";
import { cfgTaskMaxRuntimeMs } from "./settings";
import { readSpawnSpec } from "./spawn-spec";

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

function lastMessageTime(entries: readonly SessionEntry[]): number | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "message") continue;
		const timestamp = Date.parse(entry.timestamp);
		return Number.isFinite(timestamp) ? timestamp : undefined;
	}
	return undefined;
}

/** Where restored subagents' lifecycle and progress frames go, as a live run's do. */
export interface RestoreOptions {
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	/** Storage the session's subagent transcripts live in (its manager's); default: the default session storage. */
	storage?: SessionStorage;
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
	// Without background jobs (the `async.enabled` setting off) no result could be delivered.
	const manager = session.asyncJobManager;
	let revivals: Revival[] = [];
	if (manager) {
		revivals = await findRevivals(session, options.storage);
		for (const revival of revivals) await startRevival(session, manager, revival, revivals, options);
	}
	if (revivals.length > 0) logger.info("Restored interrupted subagents", { ids: revivals.map(r => r.id) });
	const turn = await session.restoreInterruptedTurn(continuingOf(MAIN_AGENT_ID, revivals));
	return { turn, subagents: revivals.map(revival => revival.id) };
}

/** A subagent its last process left mid-turn that can go on. */
interface Revival {
	id: string;
	ref: AgentRef;
	sessionFile: string;
	init: PersistedSessionInit;
	entries: readonly SessionEntry[];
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
 * Every subagent of `session` that its last process left mid-turn and that can go on
 * (see the module docs), parents before their children. None for a session without a file.
 */
async function findRevivals(session: AgentSession, storage?: SessionStorage): Promise<Revival[]> {
	const sessionFile = session.sessionManager.getSessionFile();
	if (!sessionFile) return [];
	const previous = previousActivation(session.sessionManager.getEntries());
	if (previous === undefined) {
		logger.debug("Previous session activation unknown; subagents not restored");
		return [];
	}
	const registry = AgentRegistry.global();
	await ensurePersistedRoster(registry, sessionFile, storage);
	const subSessions = await collectSubSessions(sessionFile, {
		onUnreadable: key => logger.warn("Subagent transcript unreadable; not restored", { key }),
		storage,
	});
	// Parents first: a child's result is delivered to its parent's session.
	const keys = Object.keys(subSessions).sort((a, b) => a.split("/").length - b.split("/").length);
	const spawns = new SpawnRecords(session.sessionManager, subSessions);
	/**
	 * Per sub-session key, the nearest subagent at or above it that was killed (its tombstone,
	 * `SubSession.aborted`) or whose last turn a stop ended ({@link endsOnStop}); no entry when
	 * none was. The loop below fills it for every key before it skips any, a parent before its
	 * children. The jobs a subagent owns (its eval `agent()` handles, its workpool batches) end
	 * with it: a kill or a stop of its run stops their subagents, so `--restore` leaves them,
	 * even one that a cancel giving no reason cut off, which keeps its turn on its marked
	 * attempt; nor does `--restore` relaunch such an ancestor, which would receive their
	 * results. The session itself is no such ancestor: its own stop leaves its background jobs
	 * running. A process exit leaves neither mark (it writes the interrupted-turn record, or the
	 * abort without a reason, which a stop can write too), so the subagents of a chain it cut
	 * off go on. A subagent whose transcript was not collected has no entry, so it judges
	 * nothing above it.
	 */
	const stoppedAtOrAbove = new Map<string, SubSession>();
	const revivals: Revival[] = [];
	for (const key of keys) {
		const sub = subSessions[key]!;
		// The selected branch, as the subagent's own session reopens it: entries on other branches
		// (an abandoned turn, a `/clear` that was rolled back) are not its conversation.
		const branch = activeBranch(sub.entries, sub.leafId);
		const stopped = sub.parent === null ? undefined : stoppedAtOrAbove.get(sub.parent);
		const atOrAbove = sub.aborted || endsOnStop(branch) ? sub : stopped;
		if (atOrAbove) stoppedAtOrAbove.set(key, atOrAbove);
		if (sub.aborted || !hasRestorableTurn(branch)) continue;
		const lastMessage = lastMessageTime(branch);
		if (lastMessage === undefined || (lastMessage <= previous.start && !previous.reactivated.has(sub.agentId))) {
			continue;
		}
		const id = sub.agentId;
		if (stopped) {
			logger.debug("Interrupted subagent is under a subagent that was killed or stopped; not restored", {
				id,
				ancestor: stopped.agentId,
			});
			continue;
		}
		// A `/clear` or a move to another branch leaves the parent's earlier work behind: that work's
		// subagents are not the new conversation's, whose parent would get a result for a job it never started.
		if (!spawns.inCurrentConversation(sub)) {
			logger.debug("Interrupted subagent belongs to work its parent left; not restored", { id });
			continue;
		}
		if (endsOnCredentialUnavailableTurn(branch) && !spawns.awaitedByParent(sub, lastTurnStartedAt(branch))) {
			logger.debug("Subagent's parent holds its failed result; not restored", { id });
			continue;
		}
		const ref = registry.get(id);
		const init = extractSessionInit(branch);
		if (!ref?.sessionFile || ref.kind !== "sub" || !init || init.isolated) {
			logger.debug("Interrupted subagent cannot be revived; not restored", { id });
			continue;
		}
		revivals.push({ id, ref, sessionFile: ref.sessionFile, init, entries: branch });
	}
	return revivals;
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
	const steps = readStepProgress(revival.entries);
	const continuing = continuingOf(id, revivals);
	// Restore the spawn's wake contract without relaxing the restoring process's runtime limit.
	const wake = readSpawnSpec(init).wake;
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
				agent: wake?.agent ?? persistedAgentDefinition(ref.displayName, init),
				message: init.task,
				restore: true,
				index: wake?.index,
				description: wake?.description,
				parentToolCallId: wake?.parentToolCallId,
				continuing,
				steps,
				workPoolYieldItems: init.workPoolYieldItems,
				outputSchema: init.outputSchema,
				outputSchemaMode: init.outputSchemaMode,
				signal,
				eventBus: options.eventBus,
				subagentEventBus: options.subagentEventBus,
				artifactsDir: path.dirname(sessionFile),
				storeMaskCwd: session.settings.getCwd(),
				maxRuntimeMs: tighterLimit(wake?.maxRuntimeMs, cfgTaskMaxRuntimeMs.get(session.settings)),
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

/**
 * Whether the branch's last message, after its last `/clear`, is a record only a stop
 * writes: the user's interrupt ({@link isUserInterruptAbort}), or the record that ends a
 * turn whose retry was stopped ({@link RETRY_CANCELLED}, which carries no other mark).
 */
function endsOnStop(branch: readonly SessionEntry[]): boolean {
	const message = conversationTail(branch)?.message;
	return (
		message?.role === "assistant" &&
		message.stopReason === "aborted" &&
		(isUserInterruptAbort(message) || message.errorMessage === RETRY_CANCELLED)
	);
}

/**
 * What a parent transcript records of the subagents its `task` calls spawned:
 * `current`, those its `task` results name in the conversation on the active branch
 * after its last `/clear` (`reset_boundary`); `named`, those of every `task` result,
 * on any branch; `held`, those whose result that conversation holds
 * ({@link heldResultAgentIds}), each with when its latest such result was written, in epoch ms.
 */
interface SpawnedSubagents {
	current: Set<string>;
	named: Set<string>;
	held: Map<string, number>;
	/** When that last `/clear` was written, in epoch ms; undefined without one. */
	clearedAt: number | undefined;
}

/** The subagent ids a persisted `task` tool result names: its settled results and its spawns' progress. */
function taskResultAgentIds(entry: SessionEntry): string[] {
	if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "task") return [];
	return taskCardAgentIds(entry.message.details);
}

/**
 * The subagent ids whose result a parent's transcript entry hands it: a `task` result's
 * results that settle their runs (a sync spawn's; a background spawn's "started" result
 * names it only in its progress), and the settled jobs a background job's delivery
 * (`async-result`) or a `wait` returned. A run its abort ended (`aborted`) or that was lost
 * with its worker thread (`workerLost`) settles only when the parent took a turn after the
 * result (`wentOn`, {@link parentWentOn}), since it then read it, as after a worker crashed
 * while the parent ran on. When the parent's process goes away inside the call, the agent
 * loop still records such a result, but the parent takes no turn after it, and the
 * subagent's turn stays as its transcript left it (a stop of the run left an aborted record
 * there, which `--restore` leaves anyway).
 */
function heldResultAgentIds(entry: SessionEntry, wentOn: boolean): string[] {
	if (entry.type === "custom_message") {
		return entry.customType === ASYNC_RESULT_MESSAGE_TYPE ? settledJobAgentIds(entry.details) : [];
	}
	if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
	const { toolName, details } = entry.message;
	if (toolName === "task") {
		if (!isTaskToolDetails(details)) return [];
		return details.results
			.filter(result => wentOn || (!result.aborted && !result.workerLost))
			.map(result => result.id);
	}
	return toolName === "wait" ? settledJobAgentIds(details) : [];
}

/**
 * Whether a parent's transcript entry is a turn it took, so it read the results before it
 * on its branch: an assistant message, other than the record that ends a turn when its
 * process goes away. That is the interrupted-turn abort ({@link isInterruptedTurnAbort}),
 * which exit recovery writes and a dispose for the process exit leaves, or the abort
 * without a reason ({@link isReasonlessAbort}) that a dispose for anything else leaves
 * (a quit, `/restart`, a signal). A stop the session makes itself (`/new`, the task
 * executor ending a parent subagent's run) leaves that record too, but it stops the turn's
 * sync subagents with it, and `--restore` leaves their turns anyway. The user's stop gives
 * its own reason: the parent lived on and chose to stop there.
 */
function parentWentOn(entry: SessionEntry): boolean {
	if (entry.type !== "message" || entry.message.role !== "assistant") return false;
	const { message } = entry;
	const reasonlessAbort = message.stopReason === "aborted" && isReasonlessAbort(message);
	return !isInterruptedTurnAbort(message) && !reasonlessAbort;
}

/**
 * The agent ids of the settled jobs a job report lists: an `async-result` delivery's
 * (`agentId`, else `jobId`) or a `wait` snapshot's (`agentUrlId`, else `id`), whose
 * running jobs it hands over no result of.
 */
function settledJobAgentIds(details: unknown): string[] {
	if (!isRecord(details) || !Array.isArray(details.jobs)) return [];
	const ids: string[] = [];
	for (const job of details.jobs) {
		if (!isRecord(job) || job.status === "running") continue;
		const id =
			stringProperty(job, "agentId") ??
			stringProperty(job, "agentUrlId") ??
			stringProperty(job, "jobId") ??
			stringProperty(job, "id");
		if (id) ids.push(id);
	}
	return ids;
}

/**
 * When the branch's last turn began, in epoch ms: when the input that started it was
 * written (the task prompt, or the message that woke the subagent again), the last entry
 * before that turn's own replies and tool results. Undefined without one.
 */
function lastTurnStartedAt(branch: readonly SessionEntry[]): number | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		const input =
			entry.type === "custom_message" ||
			(entry.type === "message" && entry.message.role !== "assistant" && entry.message.role !== "toolResult");
		if (input) return Date.parse(entry.timestamp);
	}
	return undefined;
}

function readSpawnedSubagents(entries: readonly SessionEntry[], leafId: string | null): SpawnedSubagents {
	const named = new Set<string>();
	for (const entry of entries) for (const id of taskResultAgentIds(entry)) named.add(id);
	const current = new Set<string>();
	const held = new Map<string, number>();
	let clearedAt: number | undefined;
	// Whether the parent took a turn after the entry being read ({@link parentWentOn}).
	let wentOn = false;
	const branch = activeBranch(entries, leafId);
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type === "reset_boundary") {
			clearedAt = Date.parse(entry.timestamp);
			break;
		}
		for (const id of taskResultAgentIds(entry)) current.add(id);
		// Read from the leaf back: the first result naming a subagent is its latest.
		for (const id of heldResultAgentIds(entry, wentOn)) if (!held.has(id)) held.set(id, Date.parse(entry.timestamp));
		if (parentWentOn(entry)) wentOn = true;
	}
	return { current, named, held, clearedAt };
}

/**
 * Whether `sub` was spawned in its parent's current conversation, judged by `spawned`,
 * the parent's `task` results: one after the parent's last `/clear` on its active branch
 * names it. A result anywhere else (before that `/clear`, or on a branch the parent
 * left) places it in work the parent left behind. When no result names it, the parent's
 * process ended inside the call that spawned it, before the result was written: the
 * subagent's transcript then says when it was spawned, which must be after that `/clear`.
 */
function spawnedInCurrentConversation(sub: SubSession, spawned: SpawnedSubagents): boolean {
	if (spawned.current.has(sub.agentId)) return true;
	if (spawned.named.has(sub.agentId)) return false;
	if (spawned.clearedAt === undefined || !sub.header) return true;
	// An unreadable time judges nothing, and the subagent goes on.
	return !(Date.parse(sub.header.timestamp) < spawned.clearedAt);
}

/**
 * What each parent in a session's subagent tree records of its subagents
 * ({@link SpawnedSubagents}), read when first needed: the session's own from its open
 * session manager (the parent is already loaded, from whatever storage holds it), and
 * each subagent's from the entries {@link collectSubSessions} collected. A parent whose
 * transcript was not collected judges nothing.
 */
class SpawnRecords {
	readonly #sessionManager: SessionManager;
	readonly #subSessions: Record<string, SubSession>;
	#session: SpawnedSubagents | undefined;
	readonly #bySubagent = new Map<string, SpawnedSubagents>();

	constructor(sessionManager: SessionManager, subSessions: Record<string, SubSession>) {
		this.#sessionManager = sessionManager;
		this.#subSessions = subSessions;
	}

	/**
	 * Whether `sub` belongs to the session's current conversation: it, and each subagent
	 * above it, was spawned in its parent's current conversation
	 * ({@link spawnedInCurrentConversation}), since the subagents of work a `/clear` left
	 * behind are that work too.
	 */
	inCurrentConversation(sub: SubSession): boolean {
		let current: SubSession | undefined = sub;
		while (current) {
			const parentKey: string | null = current.parent;
			const spawned = this.#ofParent(parentKey);
			if (spawned && !spawnedInCurrentConversation(current, spawned)) return false;
			current = parentKey === null ? undefined : this.#subSessions[parentKey];
		}
		return true;
	}

	/**
	 * Whether `sub`'s own parent still waits on its turn that began at `turnStartedAt`
	 * (epoch ms): its current conversation holds no result that settles `sub`'s run
	 * ({@link heldResultAgentIds}) written since. A sync spawn's parent whose process ended
	 * inside the call has none: the call got no result, or the agent loop recorded the
	 * result of the run that exit cut off, or of one lost with its worker thread, and the
	 * parent took no turn after it. Nor has the parent of a background spawn whose job
	 * result was never delivered. A result written before the turn began answered an
	 * earlier turn, one the parent then messaged `sub` to go on from.
	 */
	awaitedByParent(sub: SubSession, turnStartedAt: number | undefined): boolean {
		const heldAt = this.#ofParent(sub.parent)?.held.get(sub.agentId);
		if (heldAt === undefined) return true;
		// An unreadable or unknown time judges nothing, and the result stands.
		return turnStartedAt !== undefined && heldAt < turnStartedAt;
	}

	/** What the parent `key` records (`null`: the session itself); undefined for a parent not collected. */
	#ofParent(key: string | null): SpawnedSubagents | undefined {
		if (key === null) {
			this.#session ??= readSpawnedSubagents(this.#sessionManager.getEntries(), this.#sessionManager.getLeafId());
			return this.#session;
		}
		const parent = this.#subSessions[key];
		if (!parent) return undefined;
		let spawned = this.#bySubagent.get(key);
		if (!spawned) {
			spawned = readSpawnedSubagents(parent.entries, parent.leafId);
			this.#bySubagent.set(key, spawned);
		}
		return spawned;
	}
}
