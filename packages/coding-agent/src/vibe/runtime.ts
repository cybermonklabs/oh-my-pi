import {
	type VibeSessionState,
	type VibeScreenSnapshot,
	type VibeSpawnOutcome,
	type VibeSendOutcome,
	type VibeKillOutcome,
	type VibeWaitOutcome,
} from "@oh-my-pi/pi-tui/tools/vibe";
/**
 * Vibe mode worker-session runtime.
 *
 * Owns the persistent, addressable worker sessions ("CLIs") the vibe director
 * drives. Each worker is a real task-executor subagent with full tool access:
 * spawned once through {@link runSubprocess} (keep-alive), continued
 * turn-by-turn through {@link runSubagentFollowUpTurn}. Between turns the
 * worker lives in the AgentRegistry / AgentLifecycleManager as an adopted idle
 * agent (TTL park + JSONL revive), so its conversation context survives across
 * turns and even across parking.
 *
 * Every turn runs as an AsyncJobManager job, so a completed turn self-delivers
 * into the director's conversation exactly like an async `task` result, and
 * `vibe_wait` can block on the first settling turn with `hub`-wait semantics.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger, prompt, Snowflake } from "@oh-my-pi/pi-utils";
import { callerConversation } from "../async/job-control";
import type { AsyncJob, AsyncJobManagerApi, AsyncJobRunResult } from "../async/job-manager";
import { validateAgentAccountPools } from "../config/account-pools";
import { resolveAgentModelSelection } from "../config/model-resolver";
import { spawnedSubagentSkills } from "../extensibility/skills";
import { sessionLocalProtocolOptions } from "../internal-urls/context";
import { registerArtifactsDir } from "../internal-urls/registry-helpers";
import { MCPManager } from "../mcp/manager";
import vibeTurnResultTemplate from "../prompts/tools/vibe-turn-result.md" with { type: "text" };
import { conversationOf, type OwnerConversation } from "../irc/owner-report";
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import { plainTurnAbortReason } from "../session/exit-diagnostics";
import { SessionManager, SessionPersistenceIndeterminateError } from "../session/session-manager";
import { defaultSessionStorage, type SessionStorage, sessionTreeStorage } from "../session/session-storage";
import { fullReadSessionReducer } from "../session/session-reducers";
import { getBundledAgent } from "../task/agents";
import { type ExecutorOptions, runSubagentFollowUpTurn, runSubprocess } from "../task/executor";
import { generateTaskName, sanitizeAgentId } from "../task/name-generator";
import { AgentOutputManager } from "../task/output-manager";
import { spawnRootSessionId } from "../task/root-session";
import { type AgentDefinition } from "../task/types";
import { type AgentProgress, oneLineLabel, type SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import type { ToolSession } from "../tools";
import { formatDuration } from "@oh-my-pi/pi-tui/render/render-utils";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { calculateTokensPerSecond } from "../utils/token-rate";

import {
	VIBE_LIFECYCLE_CUSTOM_TYPE,
	VIBE_LIFECYCLE_VERSION,
	type VibeLifecycleAnswer,
	type VibeLifecycleBase,
	type VibeLifecycleEvent,
	type VibeLifecycleScope,
	type VibeSpawnLifecycleEvent,
	type VibeTombstoneReason,
	vibeLifecycleReducer,
} from "./lifecycle";
import { type VibeCli } from "@oh-my-pi/pi-tui/tools/vibe";

import { cfgTaskAgentAccountPools, cfgTaskAgentModelOverrides, cfgTaskEnableLsp } from "../task/settings";
/**
 * CLI flavor → bundled agent type. This IS the model-tier mapping: `sonic`
 * carries `model: "@smol"` (the configured fast/low-latency role) and `task`
 * carries `model: "@task"` (inherits the session's strong model).
 * Resolution goes through {@link resolveAgentModelSelection} exactly like a
 * `task` spawn, so `task.agentModelOverrides` and model-role settings apply.
 */
export const VIBE_CLI_AGENT: Record<VibeCli, string> = {
	fast: "sonic",
	good: "task",
};

/** One completed tool call in the per-turn activity trace. */
interface VibeTraceEntry {
	tool: string;
	args: string;
	endMs: number;
}

/** Cap on trace entries retained per turn (the run monitor keeps 5; we widen the window). */
const TURN_TRACE_CAP = 40;
/** Cap on a single rendered trace line. */
const TRACE_LINE_MAX = 120;
/** Default `vibe_wait` window when no timeout was given (ms). */
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
/** Response text cap inside a delivered turn result; full output stays at agent://<id>. */
const RESPONSE_PREVIEW_MAX = 6000;
/** Grace period for Vibe cancellation/release cleanup before teardown detaches (ms). */
const VIBE_TEARDOWN_GRACE_MS = 5_000;

export interface VibeOwnerScope {
	ownerId: string;
	parentSessionId: string;
	parentSessionFile: string | null;
}

export interface VibeParentSession {
	getAgentId?: () => string | null;
	getSessionId?: () => string | null;
	getSessionFile: () => string | null;
	/**
	 * The parent session's transitions (a switch, a reload): while one is pending its manager may hold a provisional
	 * journal, and the committed one is the transition view's `publishedSessionFile`.
	 */
	getSessionTransitions?: ToolSession["getSessionTransitions"];
	sessionManager?: ToolSession["sessionManager"] &
		Partial<
			Pick<
				SessionManager,
				| "appendModeChange"
				| "appendEntriesAtomically"
				| "recoverPersistenceFromCurrentState"
				| "readReducer"
				| "withHistory"
			>
		>;
	asyncJobManager?: AsyncJobManagerApi;
	settings: ToolSession["settings"];
	getRequestedModelPatterns?: () => string[] | undefined;
	getRequestedModelRouting?: ToolSession["getRequestedModelRouting"];
	getModelString?: () => string | undefined;
}

/**
 * What the parent session's lifecycle records leave of `scope`'s workers ({@link vibeLifecycleReducer}): from the
 * reducer's stored state on a session a resume read from its newest compaction on, so no entry before the cut is read;
 * folded over every entry by a session manager without reducer reads, which always holds them all.
 */
async function persistedLifecycle(
	sessionManager: NonNullable<VibeParentSession["sessionManager"]>,
	scope: VibeLifecycleScope,
): Promise<VibeLifecycleAnswer> {
	const query = { ownerId: scope.ownerId, parentSessionId: scope.parentSessionId };
	if (!sessionManager.readReducer) {
		const entries = sessionManager.getEntries();
		return fullReadSessionReducer(vibeLifecycleReducer, entries, sessionManager.getBranch(), Date.now(), query);
	}
	const read = () => sessionManager.readReducer!(vibeLifecycleReducer, query);
	return sessionManager.withHistory ? await sessionManager.withHistory(read) : read();
}

interface ResolvedVibeWorker {
	agent: AgentDefinition;
	modelOverride?: string | string[];
	/** Pre-expansion role alias behind {@link modelOverride}, when the worker agent named one. */
	modelRole?: string;
	/** {@link modelOverride} is the parent session's model: no override or agent definition named one. */
	modelInherited?: true;
	inheritedModelRouting?: ExecutorOptions["inheritedModelRouting"];
}

interface VibeTurn {
	jobId: string;
	message: string;
	startedAt: number;
	/** Trace of tool calls completed during this turn, oldest first. */
	trace: VibeTraceEntry[];
	/** Total completed tool calls (trace may be narrower than this). */
	toolCount: number;
}

interface VibeRecord extends ResolvedVibeWorker {
	id: string;
	/** Whether {@link id} is this spawn's own allocation from the session's output manager (see `#spawn`). */
	allocatedId?: boolean;
	cli: VibeCli;
	ownerId: string;
	parentSessionId: string;
	parentSessionFile: string | null;
	childSessionFile?: string;
	/** Storage {@link childSessionFile} lives in: the parent session's (see {@link sessionTreeStorage}). */
	childStorage: SessionStorage;
	state: VibeSessionState;
	createdAt: number;
	lastActivityAt: number;
	/** One-line gist of the latest activity (intent, tool, or result preview). */
	lastActivity?: string;
	/** Resolved model display string once known. */
	resolvedModel?: string;
	turn?: VibeTurn;
	/** Live view of the in-flight turn (current tool, intent, streamed text tail). */
	live?: {
		currentTool?: string;
		currentToolArgs?: string;
		lastIntent?: string;
		/** Latest streamed assistant text lines, oldest first. */
		outputTail: string[];
	};
	/** Job id of the most recently settled turn (wait snapshots after settle). */
	lastJobId?: string;
	/** Messages queued while a turn was in flight; drained into the next turn. */
	queue: string[];
	turnCount: number;
	killed: boolean;
	/** True while a parent switch is detaching this process-local record without terminating it. */
	suspended: boolean;
	/** True only after a terminal lifecycle event has durably flushed. */
	terminalPersisted: boolean;
	/** Ends this worker's wait for its parent's transition (a suspension or kill does), one per waiting report. */
	parentWaits?: Set<() => void>;
}

type VibeTeardownStatus = "pending" | "settled" | "failed";

interface TrackedVibeTeardown {
	promise: Promise<void>;
	status: () => VibeTeardownStatus;
}

/** Observe cleanup without propagating a detached late rejection. */
function trackVibeTeardown(promise: Promise<unknown>, onError: (error: unknown) => void): TrackedVibeTeardown {
	let status: VibeTeardownStatus = "pending";
	return {
		promise: promise.then(
			() => {
				status = "settled";
			},
			error => {
				status = "failed";
				onError(error);
			},
		),
		status: () => status,
	};
}

/** Wait for cleanup only until the caller's shared absolute deadline. */
async function waitForVibeTeardown(tasks: readonly TrackedVibeTeardown[], deadline: number): Promise<boolean> {
	if (tasks.every(task => task.status() !== "pending")) return true;
	const remainingMs = deadline - Date.now();
	if (remainingMs <= 0) return false;
	const timeout = Promise.withResolvers<void>();
	const timer = setTimeout(timeout.resolve, remainingMs);
	timer.unref?.();
	try {
		return await Promise.race([
			Promise.allSettled(tasks.map(task => task.promise)).then(() => true),
			timeout.promise.then(() => false),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Normalize a text fragment to one bounded roster/trace line. */
function firstLine(text: string, max = 100): string {
	return oneLineLabel(text, max);
}

/**
 * The parent journal a lifecycle event may go to: the manager's, unless a transition of the parent is pending, whose
 * journal may be provisional (a rollback discards it); then the committed one.
 */
function committedParentFile(session: VibeParentSession): string | null {
	const transitions = session.getSessionTransitions?.();
	return transitions?.isSessionTransitioning ? (transitions.publishedSessionFile ?? null) : session.getSessionFile();
}

function scopeKey(scope: VibeOwnerScope, id: string): string {
	return `${scope.parentSessionId}\0${scope.parentSessionFile ?? ""}\0${scope.ownerId}\0${id}`;
}

function matchesScope(record: VibeRecord, scope: VibeOwnerScope): boolean {
	return (
		record.ownerId === scope.ownerId &&
		record.parentSessionId === scope.parentSessionId &&
		record.parentSessionFile === scope.parentSessionFile
	);
}
/** Merge the monitor's rolling `recentTools` window (newest first) into the per-turn trace (oldest first). */
function mergeTrace(turn: VibeTurn, progress: AgentProgress): void {
	turn.toolCount = progress.toolCount;
	for (let i = progress.recentTools.length - 1; i >= 0; i--) {
		const entry = progress.recentTools[i];
		if (turn.trace.some(seen => seen.endMs === entry.endMs && seen.tool === entry.tool && seen.args === entry.args)) {
			continue;
		}
		turn.trace.push({ tool: entry.tool, args: entry.args, endMs: entry.endMs });
		if (turn.trace.length > TURN_TRACE_CAP) turn.trace.shift();
	}
}

/** Thrown from a turn job body so the job manager marks the job failed while carrying the formatted result. */
export class VibeTurnError extends Error {}

/**
 * Process-global registry of vibe worker sessions, scoped by both owner agent
 * id and stable parent session id. Persisted lifecycle events rebuild idle
 * records after a process restart; live turn jobs remain process-local.
 */
export class VibeSessionRegistry {
	static #global: VibeSessionRegistry | undefined;

	static global(): VibeSessionRegistry {
		if (!VibeSessionRegistry.#global) {
			VibeSessionRegistry.#global = new VibeSessionRegistry();
		}
		return VibeSessionRegistry.#global;
	}

	/** Reset the global registry. Test-only. */
	static resetGlobalForTests(): void {
		VibeSessionRegistry.#global = undefined;
	}

	/**
	 * Insert a bare worker record without the spawn machinery. Test-only —
	 * lets focused runtime tests attach an optional synthetic in-flight job.
	 * Keyed like a real spawn in the `test-parent-session` scope (null file), so
	 * id lookups (`vibe_wait` with named sessions, `vibe_kill`) resolve.
	 */
	registerRecordForTests(record: {
		id: string;
		cli?: VibeCli;
		ownerId: string;
		state?: VibeSessionState;
		killed?: boolean;
		jobId?: string;
	}): void {
		const now = Date.now();
		const scope: VibeOwnerScope = {
			ownerId: record.ownerId,
			parentSessionId: "test-parent-session",
			parentSessionFile: null,
		};
		this.#records.set(scopeKey(scope, record.id), {
			id: record.id,
			cli: record.cli ?? "fast",
			ownerId: record.ownerId,
			parentSessionId: scope.parentSessionId,
			parentSessionFile: scope.parentSessionFile,
			childStorage: defaultSessionStorage(),
			agent: getBundledAgent("sonic")!,
			state: record.state ?? "running",
			createdAt: now,
			lastActivityAt: now,
			turn: record.jobId
				? { jobId: record.jobId, message: "test turn", startedAt: now, trace: [], toolCount: 0 }
				: undefined,
			queue: [],
			turnCount: 0,
			killed: record.killed ?? false,
			suspended: false,
			terminalPersisted: false,
		});
	}

	readonly #records = new Map<string, VibeRecord>();
	readonly #terminationTails = new Map<string, Promise<void>>();
	readonly #terminatedScopes = new Set<string>();
	#teardownGraceMs = VIBE_TEARDOWN_GRACE_MS;

	/** Override the teardown grace period for deterministic lifecycle tests. */
	setTeardownGraceForTesting(timeoutMs: number): void {
		this.#teardownGraceMs = Math.max(1, timeoutMs);
	}

	ownerScope(session: VibeParentSession): VibeOwnerScope {
		const parentSessionId = session.getSessionId?.();
		if (!parentSessionId) {
			throw new ToolError("Vibe sessions require a stable parent session id.");
		}
		const parentSessionFile = session.getSessionFile();
		return {
			ownerId: session.getAgentId?.() ?? MAIN_AGENT_ID,
			parentSessionId,
			parentSessionFile: parentSessionFile ? path.resolve(parentSessionFile) : null,
		};
	}

	/** Re-open spawn admission after an explicit Vibe-mode entry. */
	activateScope(scope: VibeOwnerScope): void {
		this.#terminatedScopes.delete(scopeKey(scope, ""));
	}

	async #withTerminationLock<T>(scope: VibeOwnerScope, operation: () => Promise<T>): Promise<T> {
		const key = scopeKey(scope, "");
		const predecessor = this.#terminationTails.get(key) ?? Promise.resolve();
		const released = Promise.withResolvers<void>();
		const tail = predecessor.then(() => released.promise);
		this.#terminationTails.set(key, tail);
		await predecessor;
		try {
			return await operation();
		} finally {
			released.resolve();
			if (this.#terminationTails.get(key) === tail) this.#terminationTails.delete(key);
		}
	}

	#resolveWorker(session: VibeParentSession, cli: VibeCli): ResolvedVibeWorker {
		const agentName = VIBE_CLI_AGENT[cli];
		const agent = getBundledAgent(agentName);
		if (!agent) {
			throw new ToolError(`Bundled agent "${agentName}" for vibe cli "${cli}" is unavailable.`);
		}
		const agentModelOverrides = cfgTaskAgentModelOverrides.get(session.settings);
		// Same contract as the task spawn path: the expansion discards the role
		// alias (`@task`, `@smol`), so patterns and role identity come from one
		// call — the child's inherited retry-fallback chain is keyed off the role.
		const { patterns, role, inherited } = resolveAgentModelSelection({
			settingsOverride: agentModelOverrides[agentName],
			agentModel: agent.model,
			settings: session.settings,
			activeModelPattern: session.getRequestedModelPatterns?.(),
			fallbackModelPattern: session.getModelString?.(),
		});
		return {
			agent,
			modelOverride: patterns,
			modelRole: role,
			modelInherited: inherited,
			inheritedModelRouting: inherited ? session.getRequestedModelRouting?.() : undefined,
		};
	}

	/**
	 * Writes `event` to the parent journal `expectedParentSessionFile` when it is both the committed journal and the one
	 * the manager holds; a journal a pending transition of the parent loaded is provisional (a rollback discards it).
	 *
	 * `worker` is set for what a worker reports from its own turn: the report waits out a transition of its parent
	 * ({@link #parentTransitionsSettled}), then goes to, or is refused by, the journal that transition published or
	 * rolled back to. Without it (a tool call or a mode exit) nothing waits, since a transition may be waiting for that
	 * caller (a switch aborts the running turn first).
	 */
	async #appendLifecycleEvent(
		session: VibeParentSession,
		event: VibeLifecycleEvent,
		expectedParentSessionFile: string | null,
		worker?: VibeRecord,
	): Promise<boolean> {
		const sessionManager = session.sessionManager;
		if (!expectedParentSessionFile || !sessionManager) return false;
		const matchesCommittedScope = (): boolean => {
			const committedFile = committedParentFile(session);
			const currentSessionFile = session.getSessionFile();
			return (
				session.getSessionId?.() === event.parentSessionId &&
				(session.getAgentId?.() ?? MAIN_AGENT_ID) === event.ownerId &&
				committedFile !== null &&
				path.resolve(committedFile) === expectedParentSessionFile &&
				currentSessionFile !== null &&
				path.resolve(currentSessionFile) === expectedParentSessionFile
			);
		};
		for (;;) {
			if (worker) {
				await this.#parentTransitionsSettled(session, worker);
				// A suspension or kill ended the wait while the parent's journal may still be provisional.
				if (session.getSessionTransitions?.()?.isSessionTransitioning) return false;
			}
			if (!matchesCommittedScope()) return false;
			await sessionManager.ensureOnDisk();
			// A transition began while the journal was made durable: the worker waits it out too.
			if (worker && session.getSessionTransitions?.()?.isSessionTransitioning) continue;
			if (!matchesCommittedScope()) return false;
			sessionManager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, event);
			await sessionManager.flush();
			return true;
		}
	}

	/**
	 * Waits until no transition of the parent session is pending, so what `worker` reports from its turn is decided
	 * by the journal the transition publishes or rolls back to: a rollback never ends a worker. A suspension or kill
	 * of `worker` ends the wait at once (both call {@link VibeRecord.parentWaits}), since the commit that suspends it
	 * waits for its turn.
	 */
	async #parentTransitionsSettled(session: VibeParentSession, worker: VibeRecord): Promise<void> {
		const transitions = session.getSessionTransitions?.();
		while (transitions?.isSessionTransitioning && !worker.killed && !worker.suspended) {
			const woken = Promise.withResolvers<void>();
			const waits = (worker.parentWaits ??= new Set());
			waits.add(woken.resolve);
			transitions.onSessionTransitionsSettled(woken.resolve);
			try {
				await woken.promise;
			} finally {
				waits.delete(woken.resolve);
			}
		}
	}

	#eventBase(record: VibeRecord): VibeLifecycleBase {
		return {
			version: VIBE_LIFECYCLE_VERSION,
			id: record.id,
			ownerId: record.ownerId,
			parentSessionId: record.parentSessionId,
		};
	}

	async #appendTombstone(
		session: VibeParentSession,
		record: VibeRecord,
		reason: VibeTombstoneReason,
		fromWorker = false,
	): Promise<boolean> {
		return this.#appendLifecycleEvent(
			session,
			{
				...this.#eventBase(record),
				action: "tombstone",
				reason,
			},
			record.parentSessionFile,
			fromWorker ? record : undefined,
		);
	}

	/** Whether the parent session's records leave a tombstone of `record`'s worker in force, on any branch. */
	async #hasInMemoryTombstone(session: VibeParentSession, record: VibeRecord): Promise<boolean> {
		if (!session.sessionManager) return false;
		return (await persistedLifecycle(session.sessionManager, record)).tombstones.has(record.id);
	}

	async #persistModeExit(
		session: VibeParentSession,
		scope: VibeOwnerScope,
		records: readonly VibeRecord[],
	): Promise<void> {
		const pending = records.filter(record => !record.terminalPersisted);
		const sessionManager = session.sessionManager;
		if (!sessionManager) {
			if (pending.some(record => record.childSessionFile)) {
				throw new ToolError("Vibe mode exit cannot persist worker tombstones without the parent session manager.");
			}
			for (const record of pending) record.terminalPersisted = true;
			return;
		}
		const currentScope = this.ownerScope(session);
		// A pending transition's journal is provisional: the committed one must be the scope's too.
		const committedFile = committedParentFile(session);
		if (
			currentScope.ownerId !== scope.ownerId ||
			currentScope.parentSessionId !== scope.parentSessionId ||
			currentScope.parentSessionFile !== scope.parentSessionFile ||
			(committedFile === null ? null : path.resolve(committedFile)) !== scope.parentSessionFile
		) {
			throw new ToolError("Vibe parent session changed before mode exit could be persisted.");
		}
		const parentSessionFile = currentScope.parentSessionFile;
		const persistedPending = pending.filter(record => record.childSessionFile !== undefined);
		for (const record of persistedPending) {
			if (
				!parentSessionFile ||
				path.resolve(parentSessionFile.slice(0, -6), `${record.id}.jsonl`) !== record.childSessionFile
			) {
				throw new ToolError(`Vibe session "${record.id}" changed parent scope before termination.`);
			}
		}
		const appendEntriesAtomically = sessionManager.appendEntriesAtomically;
		if (!appendEntriesAtomically) {
			throw new ToolError("Vibe mode exit requires atomic parent-session persistence.");
		}
		await appendEntriesAtomically.call(sessionManager, () => {
			for (const record of persistedPending) {
				sessionManager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
					...this.#eventBase(record),
					action: "tombstone",
					reason: "mode-exit",
				});
			}
			sessionManager.appendModeChange?.("none");
		});
		for (const record of pending) record.terminalPersisted = true;
	}

	#manager(session: ToolSession): AsyncJobManagerApi {
		const manager = session.asyncJobManager;
		if (!manager) {
			throw new ToolError("Vibe sessions require async execution (no background job manager is available).");
		}
		return manager;
	}

	#record(scope: VibeOwnerScope, id: string): VibeRecord {
		const record = this.#records.get(scopeKey(scope, id.trim()));
		if (!record || !matchesScope(record, scope)) {
			const roster = this.#listIds(scope);
			throw new ToolError(
				`Unknown vibe session "${id}".${roster.length > 0 ? ` Active sessions: ${roster.join(", ")}` : " No sessions — spawn one with vibe_spawn."}`,
			);
		}
		return record;
	}

	#registeredAgent(record: VibeRecord): AgentRef | undefined {
		const ref = AgentRegistry.global().get(record.id);
		if (ref?.kind !== "sub" || ref.parentId !== record.ownerId) return undefined;
		if (record.childSessionFile && ref.sessionFile !== record.childSessionFile) return undefined;
		return ref;
	}

	#listIds(scope: VibeOwnerScope): string[] {
		const ids: string[] = [];
		for (const record of this.#records.values()) {
			if (matchesScope(record, scope) && record.state !== "dead") ids.push(record.id);
		}
		return ids;
	}

	listIds(session: ToolSession): string[] {
		return this.#listIds(this.ownerScope(session));
	}

	/** Ids of every live worker owned by `ownerId`, across all parent scopes (status-line tok/s aggregation). */
	listIdsByOwner(ownerId: string): string[] {
		const ids: string[] = [];
		for (const record of this.#records.values()) {
			if (record.ownerId === ownerId && record.state !== "dead") ids.push(record.id);
		}
		return ids;
	}

	/**
	 * Live screen snapshots for rich rendering (the "TV wall"): one entry per
	 * session in creation order, carrying the in-flight turn's trace, current
	 * tool, and streamed text tail. All strings are one-line sanitized here so
	 * renderers can print them verbatim.
	 */
	screens(session: ToolSession, ids?: string[]): VibeScreenSnapshot[] {
		const scope = this.ownerScope(session);
		const wanted = ids?.length ? new Set(ids.map(id => id.trim())) : undefined;
		const records: VibeRecord[] = [];
		for (const record of this.#records.values()) {
			if (!matchesScope(record, scope)) continue;
			if (wanted && !wanted.has(record.id)) continue;
			records.push(record);
		}
		// Stable TV-wall ordering: spawn order, not activity order.
		records.sort((a, b) => a.createdAt - b.createdAt);
		return records.map(record => ({
			id: record.id,
			cli: record.cli,
			state: record.state,
			killed: record.killed,
			model: record.resolvedModel,
			turns: record.turnCount,
			queued: record.queue.length,
			turnStartedAt: record.turn?.startedAt,
			turnMessage: record.turn ? firstLine(record.turn.message, 80) : undefined,
			currentTool: record.live?.currentTool,
			currentToolArgs: record.live?.currentToolArgs ? firstLine(record.live.currentToolArgs, 60) : undefined,
			lastIntent: record.live?.lastIntent ? firstLine(record.live.lastIntent, 80) : undefined,
			trace: record.turn
				? record.turn.trace
						.slice(-6)
						.map(entry => firstLine(`${entry.tool}${entry.args ? `(${entry.args})` : ""}`, TRACE_LINE_MAX))
				: [],
			outputTail: (record.live?.outputTail ?? []).map(line => firstLine(line, 100)),
			lastActivity: record.lastActivity,
			lastActivityAt: record.lastActivityAt,
		}));
	}

	/** Every worker id `scope`'s records name, on any branch, and every live record's id in `scope`. */
	async #persistedIds(session: VibeParentSession, scope: VibeOwnerScope): Promise<Set<string>> {
		const ids = new Set(session.sessionManager ? (await persistedLifecycle(session.sessionManager, scope)).ids : []);
		for (const record of this.#records.values()) {
			if (matchesScope(record, scope)) ids.add(record.id);
		}
		return ids;
	}

	/**
	 * The worker transcript `spawn` names, under the parent's artifacts directory, when it exists. A restore reads none
	 * of its bytes: a worker's revive reads its session contract when the worker is first used, and refuses a
	 * transcript that holds none ("has no persisted session contract").
	 */
	async #resolvePersistedChild(
		parentSessionFile: string,
		spawn: VibeSpawnLifecycleEvent,
		storage: SessionStorage,
		options?: { requireAgentMatch?: boolean },
	): Promise<string | undefined> {
		if (options?.requireAgentMatch !== false && spawn.agent !== VIBE_CLI_AGENT[spawn.cli]) return undefined;
		if (!/^[A-Za-z0-9_-]+$/.test(spawn.id) || spawn.childSessionFile !== `${spawn.id}.jsonl`) return undefined;
		const artifactsDir = path.resolve(parentSessionFile.slice(0, -6));
		const childSessionFile = path.resolve(artifactsDir, spawn.childSessionFile);
		const relative = path.relative(artifactsDir, childSessionFile);
		if (!relative || path.isAbsolute(relative) || relative.startsWith(`..${path.sep}`) || relative === "..") {
			return undefined;
		}
		try {
			return (await storage.exists(childSessionFile)) ? childSessionFile : undefined;
		} catch {
			return undefined;
		}
	}

	/** Release a worker's session; its own jobs stop with it. */
	#trackAgentRelease(id: string, ref: AgentRef, action: "detach" | "release"): TrackedVibeTeardown {
		const release = AgentLifecycleManager.global().release(id, ref, { dispose: { ownedJobsEnd: "stop" } });
		return trackVibeTeardown(release, error => {
			logger.warn(`vibe: failed to ${action} worker session`, {
				id,
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	#finishAgentRelease(id: string, ref: AgentRef, task: TrackedVibeTeardown, action: "detach" | "release"): void {
		if (task.status() === "settled") return;
		if (task.status() === "pending") {
			logger.warn(`vibe: timed out waiting to ${action} worker session; detaching registry ref`, { id });
		}
		AgentRegistry.global().unregister(id, ref);
	}

	async #releaseRefWithinDeadline(
		id: string,
		ref: AgentRef,
		deadline: number,
		action: "detach" | "release",
	): Promise<void> {
		const task = this.#trackAgentRelease(id, ref, action);
		await waitForVibeTeardown([task], deadline);
		this.#finishAgentRelease(id, ref, task, action);
	}

	#trackJobSettlement(record: VibeRecord, job: AsyncJob): TrackedVibeTeardown {
		return trackVibeTeardown(job.promise, error => {
			logger.warn("vibe: cancelled worker turn cleanup failed", {
				id: record.id,
				jobId: job.id,
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	async #markTerminalRef(
		id: string,
		ownerId: string,
		childSessionFile: string,
		childStorage: SessionStorage,
		expected?: AgentRef | null,
		teardownDeadline?: number,
	): Promise<void> {
		const registry = AgentRegistry.global();
		const existing = registry.get(id);
		if (expected !== undefined && existing !== undefined && existing !== expected) return;
		if (
			existing &&
			(existing.kind !== "sub" || existing.parentId !== ownerId || existing.sessionFile !== childSessionFile)
		) {
			return;
		}
		if (existing?.status === "aborted" && !existing.session) return;
		if (existing && !registry.setStatus(id, "aborted", existing)) return;
		// A terminal worker was killed: its own jobs stop with it.
		if (existing && teardownDeadline !== undefined) {
			await this.#releaseRefWithinDeadline(id, existing, teardownDeadline, "release");
		} else if (existing && AgentLifecycleManager.global().has(id, existing)) {
			await AgentLifecycleManager.global().release(id, existing, { dispose: { ownedJobsEnd: "stop" } });
		} else if (existing?.session) {
			await existing.session.dispose({ ownedJobsEnd: "stop" });
		}
		const current = registry.get(id);
		if (current && current !== existing) return;
		if (current) registry.unregister(id, current);
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			parentId: ownerId,
			session: null,
			sessionFile: childSessionFile,
			status: "aborted",
			// A reopened worker carries it on, so a later kill writes its tombstone beside the transcript.
			storage: childStorage,
		});
	}

	/**
	 * Reconcile resumable and terminal workers from the persisted parent journal: its lifecycle records as the
	 * lifecycle reducer folds them ({@link persistedLifecycle}), which a session a resume read from its newest
	 * compaction on reads from the record's stored state. No worker transcript is read ({@link #resolvePersistedChild}).
	 */
	async rehydrate(session: VibeParentSession): Promise<number> {
		const sessionFile = session.getSessionFile();
		const sessionManager = session.sessionManager;
		if (!sessionFile || !sessionManager) return 0;
		const scope = this.ownerScope(session);
		const childStorage = sessionTreeStorage(session);
		const lifecycle = await persistedLifecycle(sessionManager, scope);

		for (const id of lifecycle.tombstones.keys()) {
			const spawn = lifecycle.spawns.get(id);
			if (!spawn) continue;
			const childSessionFile = await this.#resolvePersistedChild(sessionFile, spawn, childStorage, {
				requireAgentMatch: false,
			});
			if (!childSessionFile) continue;
			await this.#markTerminalRef(id, scope.ownerId, childSessionFile, childStorage);
			this.#records.delete(scopeKey(scope, id));
		}

		let restored = 0;
		for (const candidate of lifecycle.onBranch) {
			const { spawn } = candidate;
			if (candidate.tombstoneReason || lifecycle.tombstones.has(spawn.id) || candidate.turnCount < 1) continue;
			const childSessionFile = await this.#resolvePersistedChild(sessionFile, spawn, childStorage);
			if (!childSessionFile) continue;
			const key = scopeKey(scope, spawn.id);
			if (this.#records.has(key)) continue;
			const existing = AgentRegistry.global().get(spawn.id);
			const existingIsResumable =
				existing?.kind === "sub" &&
				existing.parentId === scope.ownerId &&
				existing.sessionFile === childSessionFile &&
				(existing.status === "idle" || existing.status === "parked");
			const blockedByCollision = Boolean(existing && !existingIsResumable);
			const worker = this.#resolveWorker(session, spawn.cli);
			if (!existing) {
				AgentRegistry.global().register({
					id: spawn.id,
					displayName: spawn.id,
					kind: "sub",
					parentId: scope.ownerId,
					session: null,
					sessionFile: childSessionFile,
					status: "parked",
					// A kill of the parked worker writes its tombstone beside the transcript this storage holds.
					storage: childStorage,
				});
			}
			this.#records.set(key, {
				id: spawn.id,
				cli: spawn.cli,
				ownerId: scope.ownerId,
				parentSessionId: scope.parentSessionId,
				parentSessionFile: scope.parentSessionFile,
				childSessionFile,
				childStorage,
				...worker,
				state: "idle",
				createdAt: spawn.createdAt,
				lastActivityAt: candidate.lastActivityAt,
				lastActivity: blockedByCollision
					? "blocked by an agent id collision"
					: candidate.inFlight
						? `turn ${candidate.turnCount} interrupted by process restart`
						: undefined,
				queue: [],
				turnCount: candidate.turnCount,
				killed: false,
				suspended: false,
				terminalPersisted: false,
			});
			restored++;
		}
		return restored;
	}

	/** Spawn a persistent worker session and start its first turn in the background. */
	async spawn(session: ToolSession, args: { cli: VibeCli; name?: string; prompt: string }): Promise<VibeSpawnOutcome> {
		const scope = this.ownerScope(session);
		// The conversation that spawns the worker, read from its own session where the spawn starts, before any
		// await: a change of conversation during one cannot make the spawn name the next one.
		const spawner = conversationOf(session.getAgentSession?.());
		return this.#withTerminationLock(scope, () => this.#spawnLocked(session, scope, args, spawner));
	}

	async #spawnLocked(
		session: ToolSession,
		scope: VibeOwnerScope,
		args: { cli: VibeCli; name?: string; prompt: string },
		spawner: OwnerConversation | undefined,
	): Promise<VibeSpawnOutcome> {
		if (this.#terminatedScopes.has(scopeKey(scope, ""))) {
			throw new ToolError("Vibe mode has exited; enter Vibe mode again before spawning a worker.");
		}
		const manager = this.#manager(session);
		const worker = this.#resolveWorker(session, args.cli);
		if (!session.agentOutputManager) {
			session.agentOutputManager = new AgentOutputManager(session.getArtifactsDir ?? (() => null), {
				storage: sessionTreeStorage(session),
			});
		}
		const reservedIds = await this.#persistedIds(session, scope);
		for (const ref of AgentRegistry.global().list()) reservedIds.add(ref.id);
		await session.agentOutputManager.reserve(reservedIds);
		const id = await session.agentOutputManager.allocate(sanitizeAgentId(args.name) || generateTaskName());
		const parentSessionFile = scope.parentSessionFile;
		const childSessionName = `${id}.jsonl`;
		const childSessionFile = parentSessionFile
			? path.resolve(parentSessionFile.slice(0, -6), childSessionName)
			: undefined;
		const createdAt = Date.now();
		const record: VibeRecord = {
			id,
			allocatedId: true,
			cli: args.cli,
			ownerId: scope.ownerId,
			parentSessionId: scope.parentSessionId,
			parentSessionFile,
			childSessionFile,
			childStorage: sessionTreeStorage(session),
			...worker,
			state: "starting",
			createdAt,
			lastActivityAt: createdAt,
			queue: [],
			turnCount: 0,
			killed: false,
			suspended: false,
			terminalPersisted: false,
		};
		const key = scopeKey(scope, id);
		this.#records.set(key, record);
		let spawnPersisted = false;
		try {
			if (childSessionFile) {
				spawnPersisted = await this.#appendLifecycleEvent(
					session,
					{
						...this.#eventBase(record),
						action: "spawn",
						cli: args.cli,
						agent: record.agent.name,
						childSessionFile: childSessionName,
						createdAt,
					},
					record.parentSessionFile,
				);
				if (!spawnPersisted) throw new ToolError("Vibe parent session changed before the worker could start.");
			}
			const jobId = this.#registerTurnJob(session, manager, record, args.prompt, { first: true, spawner });
			return { id, jobId };
		} catch (error) {
			record.killed = true;
			record.state = "dead";
			record.lastActivityAt = Date.now();
			record.lastActivity = "spawn failed";
			if (childSessionFile) {
				// A rejected terminal write leaves this dead record in the map so mode exit can retry it.
				record.terminalPersisted = await this.#appendTombstone(session, record, "spawn-failed");
				if (!record.terminalPersisted) {
					throw new ToolError("Vibe parent session changed before spawn failure could be persisted.");
				}
			}
			this.#records.delete(key);
			throw error;
		}
	}

	/**
	 * Send a message to a worker. Mid-turn and streaming → steering; mid-turn
	 * otherwise → queued for the next turn; idle/parked → starts a new
	 * background turn immediately.
	 */
	async send(session: ToolSession, args: { session: string; message: string }): Promise<VibeSendOutcome> {
		const scope = this.ownerScope(session);
		const record = this.#record(scope, args.session);
		if (record.state === "dead") {
			throw new ToolError(`Vibe session "${record.id}" is dead. Spawn a new one with vibe_spawn.`);
		}
		const message = args.message.trim();
		if (!message) throw new ToolError("Message must not be empty.");
		const registered = this.#registeredAgent(record);
		if (AgentRegistry.global().get(record.id) && !registered) {
			throw new ToolError(`Vibe session "${record.id}" no longer resolves to this parent session.`);
		}

		if (record.turn) {
			const live = registered?.session;
			if (live?.isStreaming) {
				await live.steer(message, undefined, { attribution: "agent" });
				record.lastActivityAt = Date.now();
				return { id: record.id, mode: "steered" };
			}
			record.queue.push(message);
			record.lastActivityAt = Date.now();
			return { id: record.id, mode: "queued" };
		}

		if (!registered || (registered.status !== "idle" && registered.status !== "parked")) {
			throw new ToolError(`Vibe session "${record.id}" no longer resolves to this parent session.`);
		}

		const manager = this.#manager(session);
		const jobId = this.#registerTurnJob(session, manager, record, message, { first: false });
		return { id: record.id, mode: "turn", jobId };
	}

	/**
	 * Block until one watched session's in-flight turn settles, the timeout
	 * elapses, or `signal` aborts — `hub` wait semantics. Settled turns are
	 * acknowledged against the job manager so their results are not delivered
	 * a second time as async follow-ups.
	 */
	async wait(
		session: ToolSession,
		args: { sessions?: string[]; timeoutMs?: number; signal?: AbortSignal },
	): Promise<VibeWaitOutcome> {
		const scope = this.ownerScope(session);
		const manager = this.#manager(session);
		// Named sessions are watched regardless of state (a just-settled turn is
		// reported from its retained job); the no-args form watches every
		// session with a turn actually in flight.
		const watched = args.sessions?.length
			? args.sessions.map(id => this.#record(scope, id))
			: [...this.#records.values()].filter(record => matchesScope(record, scope) && record.turn !== undefined);

		// Snapshot each watched turn's job at entry: #finishTurn installs a
		// queued follow-up turn inside the settling job's callback (before that
		// job's promise resolves), so re-reading record.turn after the race
		// would inspect the *next* running job and silently drop the settled
		// result — whose async delivery watchJobs is suppressing on our behalf.
		const snapshots: Array<{ record: VibeRecord; jobId: string }> = [];
		for (const record of watched) {
			const jobId = record.turn?.jobId ?? record.lastJobId;
			if (jobId) snapshots.push({ record, jobId });
		}

		const anySettled = (): boolean =>
			snapshots.some(({ jobId }) => {
				const job = manager.getJob(jobId);
				return job !== undefined && job.status !== "running";
			});
		// Each settled turn's result is this wait's only through the claim it takes on it, one compare-and-set
		// against every other route that hands a result over; a later wait on the same session reads its claim again.
		const caller = callerConversation(session);
		const collectSettled = (): VibeWaitOutcome["settled"] => {
			const settled: VibeWaitOutcome["settled"] = [];
			for (const { record, jobId } of snapshots) {
				const job = manager.getJob(jobId);
				if (!job || job.status === "running") continue;
				const claim = manager.claimResult(
					{ id: job.id, registration: job.registration },
					{ route: "snapshot", ...caller, holder: `vibe:${record.id}` },
				);
				settled.push({
					id: record.id,
					jobId,
					status: job.status,
					resultText: claim.won
						? (claim.payload.text ?? claim.payload.error ?? "(no output)")
						: claim.reason === "empty"
							? "(no output)"
							: `(result not handed over here: ${claim.reason})`,
				});
			}
			return settled;
		};

		const runningJobs: AsyncJob[] = [];
		for (const { jobId } of snapshots) {
			const job = manager.getJob(jobId);
			if (job?.status === "running") runningJobs.push(job);
		}

		let waitEndedByTimeout = false;
		if (runningJobs.length > 0 && !anySettled()) {
			const timeoutMs = Math.max(1, Math.trunc(args.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS));
			const watchedJobIds = runningJobs.map(job => job.id);
			manager.watchJobs(watchedJobIds);
			const { promise: timeoutPromise, resolve: timeoutResolve } = Promise.withResolvers<"timeout">();
			const timeoutHandle = setTimeout(() => timeoutResolve("timeout"), timeoutMs);
			const racePromises: Array<Promise<"settled" | "timeout" | "aborted">> = [
				...runningJobs.map(job => job.promise.then(() => "settled" as const)),
				timeoutPromise,
			];
			let abortCleanup: (() => void) | undefined;
			if (args.signal) {
				const { promise: abortPromise, resolve: abortResolve } = Promise.withResolvers<"aborted">();
				const onAbort = () => abortResolve("aborted");
				if (args.signal.aborted) {
					onAbort();
				} else {
					args.signal.addEventListener("abort", onAbort, { once: true });
					abortCleanup = () => args.signal?.removeEventListener("abort", onAbort);
				}
				racePromises.push(abortPromise);
			}
			try {
				waitEndedByTimeout = (await Promise.race(racePromises)) === "timeout";
			} finally {
				manager.unwatchJobs(watchedJobIds);
				clearTimeout(timeoutHandle);
				abortCleanup?.();
			}
		}

		const settled = collectSettled();
		// Current in-flight state, independent of the snapshot: a session whose
		// watched turn settled may already be mid queued follow-up.
		const stillRunning = watched.filter(record => record.turn !== undefined).map(record => record.id);
		return { settled, stillRunning, timedOut: waitEndedByTimeout && settled.length === 0 };
	}

	/**
	 * Detach one parent's process-local workers without tombstoning their persisted conversations.
	 * It stops the worker turns it cancels and the jobs each worker owns, so `omp --restore` does not
	 * relaunch a worker turn that the parent's teardown or a switch of the parent session interrupts
	 * (a vibe turn interrupted by a restart is not resumed).
	 */
	async suspendScope(scope: VibeOwnerScope, manager: AsyncJobManagerApi | undefined): Promise<number> {
		const turnAbortReason = plainTurnAbortReason("stop");
		const records = [...this.#records.values()].filter(record => matchesScope(record, scope));
		const teardown = records.map(record => ({
			record,
			ref: this.#registeredAgent(record),
			job: record.turn && manager ? manager.getJob(record.turn.jobId) : undefined,
		}));
		for (const { record } of teardown) {
			record.suspended = true;
			record.queue.length = 0;
			record.state = "dead";
			record.lastActivityAt = Date.now();
			record.lastActivity = "suspended for parent-session switch";
			this.#records.delete(scopeKey(scope, record.id));
			if (record.turn && manager) manager.cancel(record.turn.jobId, { ownerId: record.ownerId }, turnAbortReason);
			// A turn that ended while the parent transitions waits for it to settle: suspended, it ends now.
			for (const wake of record.parentWaits ?? []) wake();
		}
		const deadline = Date.now() + this.#teardownGraceMs;
		const cleanup = teardown.map(entry => ({
			...entry,
			releaseTask: entry.ref ? this.#trackAgentRelease(entry.record.id, entry.ref, "detach") : undefined,
			jobTask: entry.job ? this.#trackJobSettlement(entry.record, entry.job) : undefined,
		}));
		await waitForVibeTeardown(
			cleanup.flatMap(entry => [entry.releaseTask, entry.jobTask].filter(task => task !== undefined)),
			deadline,
		);
		for (const { record, ref, releaseTask, job, jobTask } of cleanup) {
			if (ref && releaseTask) this.#finishAgentRelease(record.id, ref, releaseTask, "detach");
			if (job && jobTask?.status() === "pending") {
				logger.warn("vibe: timed out waiting for cancelled worker turn; cleanup continues in the background", {
					id: record.id,
					jobId: job.id,
				});
				this.#continueSuspendedCleanup(scope, record, jobTask);
			}
			if (this.#records.has(scopeKey(scope, record.id))) continue;
			const lateRef = this.#registeredAgent(record);
			if (lateRef && lateRef !== ref) {
				await this.#releaseRefWithinDeadline(record.id, lateRef, deadline, "detach");
			}
		}
		return records.length;
	}

	#continueSuspendedCleanup(scope: VibeOwnerScope, record: VibeRecord, jobTask: TrackedVibeTeardown): void {
		void jobTask.promise
			.then(async () => {
				if (this.#records.has(scopeKey(scope, record.id))) return;
				const lateRef = this.#registeredAgent(record);
				if (!lateRef) return;
				await this.#releaseRefWithinDeadline(record.id, lateRef, Date.now() + this.#teardownGraceMs, "detach");
			})
			.catch(error => {
				logger.warn("vibe: failed to finish suspended worker cleanup", {
					id: record.id,
					error: error instanceof Error ? error.message : String(error),
				});
			});
	}

	/** Terminate one worker; a tombstone failure still tears it down before reconciliation and error delivery. */
	async kill(session: ToolSession, id: string): Promise<VibeKillOutcome> {
		const scope = this.ownerScope(session);
		return this.#withTerminationLock(scope, () => {
			const record = this.#record(scope, id);
			return this.#killRecord(record, session.asyncJobManager, session, "explicit-kill");
		});
	}

	/** Kill every live session in one parent scope after durably recording the complete mode-exit intent. */
	async killAll(session: VibeParentSession, ownerScope?: VibeOwnerScope): Promise<number> {
		const scope = ownerScope ?? this.ownerScope(session);
		return this.#withTerminationLock(scope, async () => {
			try {
				const killed = await this.#killAllLocked(session, scope);
				this.#terminatedScopes.add(scopeKey(scope, ""));
				return killed;
			} catch (error) {
				if (error instanceof SessionPersistenceIndeterminateError) {
					this.#terminatedScopes.add(scopeKey(scope, ""));
				}
				throw error;
			}
		});
	}

	async #killAllLocked(session: VibeParentSession, scope: VibeOwnerScope): Promise<number> {
		const records = [...this.#records.values()].filter(
			record => matchesScope(record, scope) && !(record.state === "dead" && record.terminalPersisted),
		);
		if (records.length === 0) {
			// The newest mode change on the branch can lie before the newest compaction's cut of a session a resume read
			// from there: this read, at a mode exit with no live worker, loads the history it needs.
			const manager = session.sessionManager;
			const newestMode = () => {
				const entries = manager?.getBranch() ?? [];
				for (let index = entries.length - 1; index >= 0; index--) {
					const entry = entries[index];
					if (entry.type === "mode_change") return entry.mode;
				}
				return undefined;
			};
			const mode = manager?.withHistory ? await manager.withHistory(newestMode) : newestMode();
			if (mode === "none") return 0;
		}
		try {
			await this.#persistModeExit(session, scope, records);
		} catch (error) {
			if (error instanceof SessionPersistenceIndeterminateError) {
				const teardownDeadline = Date.now() + this.#teardownGraceMs;
				await Promise.all(
					records.map(record =>
						this.#killRecord(record, session.asyncJobManager, session, "mode-exit", false, teardownDeadline),
					),
				);
			}
			throw error;
		}
		const teardownDeadline = Date.now() + this.#teardownGraceMs;
		await Promise.all(
			records.map(record =>
				this.#killRecord(record, session.asyncJobManager, session, "mode-exit", true, teardownDeadline),
			),
		);
		return records.length;
	}

	async #killRecord(
		record: VibeRecord,
		manager: AsyncJobManagerApi | undefined,
		session: VibeParentSession,
		reason: VibeTombstoneReason,
		persistTerminal = true,
		teardownDeadline?: number,
	): Promise<VibeKillOutcome> {
		const registered = this.#registeredAgent(record);
		const settlingJobs = new Set<AsyncJob>();
		if (record.turn && manager) {
			const job = manager.getJob(record.turn.jobId);
			if (job) settlingJobs.add(job);
		}
		let persistenceError: unknown;
		if (persistTerminal && !record.terminalPersisted) {
			try {
				if (record.killed) {
					const recover = session.sessionManager?.recoverPersistenceFromCurrentState;
					if (!recover) throw new ToolError("Vibe tombstone recovery requires parent-session persistence.");
					await recover.call(session.sessionManager);
				}
				if (!(await this.#hasInMemoryTombstone(session, record)) && record.childSessionFile) {
					if (!(await this.#appendTombstone(session, record, reason))) {
						throw new ToolError(`Vibe session "${record.id}" changed parent scope before termination.`);
					}
				}
				record.terminalPersisted = true;
			} catch (error) {
				persistenceError = error;
			}
		}
		record.killed = true;
		record.queue.length = 0;
		let cancelledTurn = false;
		if (record.turn && manager) {
			const job = manager.getJob(record.turn.jobId);
			if (job) settlingJobs.add(job);
			cancelledTurn = manager.cancel(record.turn.jobId, { ownerId: record.ownerId }, plainTurnAbortReason("stop"));
		}
		// A turn waiting out its parent's transition ends now; the kill waits for it below.
		for (const wake of record.parentWaits ?? []) wake();
		record.state = "dead";
		record.lastActivityAt = Date.now();
		record.lastActivity = "killed";
		const deadline = teardownDeadline ?? Date.now() + this.#teardownGraceMs;
		const releaseTask = registered ? this.#trackAgentRelease(record.id, registered, "release") : undefined;
		const jobCleanup = [...settlingJobs].map(job => ({ job, task: this.#trackJobSettlement(record, job) }));
		await waitForVibeTeardown(
			[releaseTask, ...jobCleanup.map(entry => entry.task)].filter(task => task !== undefined),
			deadline,
		);
		if (registered && releaseTask) this.#finishAgentRelease(record.id, registered, releaseTask, "release");
		const pendingJobs = jobCleanup.filter(entry => entry.task.status() === "pending");
		for (const { job } of pendingJobs) {
			logger.warn("vibe: timed out waiting for cancelled worker turn; cleanup continues in the background", {
				id: record.id,
				jobId: job.id,
			});
		}
		const terminalRef = registered ?? this.#registeredAgent(record) ?? null;
		await this.#markTerminalRecord(record, terminalRef, deadline);
		if (pendingJobs.length > 0) {
			this.#continueKilledCleanup(
				record,
				pendingJobs.map(entry => entry.task),
				registered,
			);
		}
		if (persistenceError) {
			let finalPersistenceError = persistenceError;
			const recover = session.sessionManager?.recoverPersistenceFromCurrentState;
			if (recover) {
				try {
					await recover.call(session.sessionManager);
					if (!(await this.#hasInMemoryTombstone(session, record)) && record.childSessionFile) {
						if (!(await this.#appendTombstone(session, record, reason))) {
							throw new ToolError(`Vibe session "${record.id}" changed parent scope before termination.`);
						}
					}
					record.terminalPersisted = true;
				} catch (recoveryError) {
					if (recoveryError instanceof SessionPersistenceIndeterminateError) {
						finalPersistenceError = recoveryError;
					}
					logger.warn("vibe: failed to reconcile explicit tombstone persistence", {
						id: record.id,
						error: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
					});
				}
			}
			throw finalPersistenceError;
		}
		return { id: record.id, cancelledTurn };
	}

	async #markTerminalRecord(
		record: VibeRecord,
		expected: AgentRef | null | undefined,
		teardownDeadline: number,
	): Promise<void> {
		if (!record.childSessionFile) return;
		try {
			const persisted = await SessionManager.peekSessionInit(record.childSessionFile, record.childStorage);
			if (persisted?.init) {
				await this.#markTerminalRef(
					record.id,
					record.ownerId,
					record.childSessionFile,
					record.childStorage,
					expected,
					teardownDeadline,
				);
			}
		} catch (error) {
			logger.warn("vibe: failed to retain terminal worker transcript", {
				id: record.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#continueKilledCleanup(
		record: VibeRecord,
		jobTasks: readonly TrackedVibeTeardown[],
		expected: AgentRef | undefined,
	): void {
		void Promise.allSettled(jobTasks.map(task => task.promise))
			.then(() => this.#markTerminalRecord(record, expected, Date.now() + this.#teardownGraceMs))
			.catch(error => {
				logger.warn("vibe: failed to finish killed worker cleanup", {
					id: record.id,
					error: error instanceof Error ? error.message : String(error),
				});
			});
	}

	/** Build the ExecutorOptions for a first spawn, mirroring the `task`/eval-bridge plumbing. */
	async #buildSpawnOptions(
		session: ToolSession,
		record: VibeRecord,
		message: string,
		signal: AbortSignal,
		onProgress: (progress: AgentProgress) => void,
		spawner: OwnerConversation | undefined,
	): Promise<ExecutorOptions> {
		const sessionFile = session.getSessionFile();
		const sessionArtifactsDir = sessionFile ? sessionFile.slice(0, -6) : null;
		const artifactsDir = sessionArtifactsDir ?? path.join(os.tmpdir(), `omp-vibe-${Snowflake.next()}`);
		await fs.mkdir(artifactsDir, { recursive: true });
		if (!sessionArtifactsDir) registerArtifactsDir(artifactsDir);
		const localProtocolOptions = sessionLocalProtocolOptions(session);
		// Same exact-name pool task dispatch and persisted revival apply, so a
		// worker is restricted from its first turn, not only after a revive.
		const agentAccountPools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(session.settings));
		return {
			cwd: session.cwd,
			costGate: session.costGate,
			agent: record.agent,
			task: message,
			assignment: message,
			description: `vibe ${record.cli} session`,
			index: 0,
			id: record.id,
			taskDepth: session.taskDepth ?? 0,
			detached: true,
			modelOverride: record.modelOverride,
			modelRole: record.modelRole,
			modelInherited: record.modelInherited,
			inheritedModelRouting: record.inheritedModelRouting,
			parentActiveModelPattern: session.getRequestedModelPatterns?.()?.[0],
			thinkingLevel: record.agent.thinkingLevel,
			sessionFile,
			sessionStorage: record.childStorage,
			persistArtifacts: Boolean(sessionFile),
			artifactsDir,
			// Only this spawn's own allocation names a path no earlier agent stored anything at: the record carries
			// the allocation `#spawn` took from the session's output manager for this worker.
			newTranscript: record.allocatedId === true,
			enableLsp: (session.enableLsp ?? true) && cfgTaskEnableLsp.get(session.settings),
			signal,
			eventBus: session.eventBus,
			subagentEventBus: session.subagentEventBus,
			onProgress,
			authStorage: session.authStorage,
			modelRegistry: session.modelRegistry,
			settings: session.settings,
			asyncJobManager: session.asyncJobManager,
			inheritedSessionAgents: session.getSessionAgents?.(),
			mcpManager: session.mcpManager ?? MCPManager.instance(),
			mcpToolScope: session.mcpToolScope,
			contextFiles: session.contextFiles,
			noContextFiles: session.noContextFiles,
			skills: spawnedSubagentSkills(session.skills),
			// Parent snapshot forwarded for perf; keep the child's own
			// resources_discover contributions mergeable (executor.ts).
			mergeDiscoveredSkillPaths: true,
			workspaceTree: session.workspaceTree,
			promptTemplates: session.promptTemplates,
			rules: session.rules,
			preloadedExtensionPaths: session.extensionPaths,
			preloadedPreparedExtensions: session.preparedExtensions,
			preloadedCustomToolPaths: session.customToolPaths,
			localProtocolOptions,
			parentArtifactManager: session.getArtifactManager?.() ?? undefined,
			parentHindsightSessionState: session.getHindsightSessionState?.(),
			parentMnemopiSessionState: session.getMnemopiSessionState?.(),
			parentTelemetry: session.getTelemetry?.(),
			parentAgentId: session.getAgentId?.() ?? MAIN_AGENT_ID,
			// The conversation that spawns the worker, read where the spawn started: its wake turns' reports are its.
			spawner,
			rootSessionId: spawnRootSessionId(session),
			parentPromptCacheKey: session.getPromptCacheKey?.(),
			parentServiceTier: session.getServiceTierByFamily ? (session.getServiceTierByFamily() ?? null) : undefined,
			oauthAccountPools: Object.hasOwn(agentAccountPools, record.agent.name)
				? agentAccountPools[record.agent.name]
				: undefined,
			keepAlive: true,
		};
	}

	/** Register one background job that runs a single worker turn and self-delivers its result. */
	#registerTurnJob(
		session: ToolSession,
		manager: AsyncJobManagerApi,
		record: VibeRecord,
		message: string,
		options: { first: boolean; spawner?: OwnerConversation },
	): string {
		const turnIndex = record.turnCount + 1;
		const turn: VibeTurn = {
			jobId: "",
			message,
			startedAt: Date.now(),
			trace: [],
			toolCount: 0,
		};
		const onProgress = (progress: AgentProgress): void => {
			mergeTrace(turn, progress);
			record.resolvedModel = progress.resolvedModel ?? record.resolvedModel;
			// recentOutput is newest-first; keep the latest lines oldest-first for display.
			record.live = {
				currentTool: progress.currentTool,
				currentToolArgs: progress.currentToolArgs,
				lastIntent: progress.lastIntent,
				outputTail: progress.recentOutput.slice(0, 3).reverse(),
			};
			const gist =
				progress.lastIntent ??
				(progress.currentTool ? `${progress.currentTool} ${progress.currentToolArgs ?? ""}` : undefined);
			if (gist) record.lastActivity = firstLine(gist);
			record.lastActivityAt = Date.now();
		};

		const jobId = manager.register(
			"task",
			`vibe ${record.cli} ${record.id}: ${firstLine(message, 60)}`,
			async ({ jobId: ownJobId, signal }) => {
				record.state = "running";
				record.turnCount = turnIndex;
				record.lastActivityAt = Date.now();
				try {
					const turnStartedPersisted = await this.#appendLifecycleEvent(
						session,
						{
							...this.#eventBase(record),
							action: "turn-started",
							turn: turnIndex,
						},
						record.parentSessionFile,
						record,
					);
					if (record.childSessionFile && !turnStartedPersisted) {
						throw new ToolError(`Vibe session "${record.id}" changed parent scope before its turn started.`);
					}
					const result = options.first
						? await runSubprocess(
								await this.#buildSpawnOptions(session, record, message, signal, onProgress, options.spawner),
							)
						: await runSubagentFollowUpTurn({
								id: record.id,
								agent: record.agent,
								message,
								description: `vibe ${record.cli} session`,
								signal,
								onProgress,
								eventBus: session.eventBus,
								subagentEventBus: session.subagentEventBus,
								artifactsDir: session.getSessionFile()?.slice(0, -6),
								storeMaskCwd: session.settings.getCwd(),
							});
					return await this.#settleTurn(session, manager, record, turn, ownJobId, turnIndex, result);
				} catch (error) {
					if (error instanceof VibeTurnError) throw error;
					// Decided before the bookkeeping, which can start a queued turn: a revive that cannot ever succeed.
					const retirement = options.first ? undefined : await this.#retirementOf(record);
					await this.#finishTurn(session, manager, record, ownJobId, retirement);
					const reason = error instanceof Error ? error.message : String(error);
					record.lastActivity = firstLine(`turn failed: ${reason}`);
					throw new VibeTurnError(
						`[vibe:${record.id} cli=${record.cli} turn=${turnIndex}] turn failed: ${reason}`,
					);
				}
			},
			{ id: `${record.id}-t${turnIndex}`, agentId: record.id, ownerId: record.ownerId },
		);
		turn.jobId = jobId;
		record.turn = turn;
		return jobId;
	}

	/**
	 * Whether `record`'s worker, parked when its follow-up turn failed, has a transcript that reads and holds no session
	 * contract (`session_init`): a revive of it can never succeed (persisted-revive refuses such a transcript), so the
	 * worker is retired ({@link #finishTurn}). `ref` is the parked ref to retire, unset where a revive took the ref
	 * while the transcript was read. Read only once a follow-up turn failed, never at a restore. Undefined for a worker
	 * that was not parked, a transcript that holds a contract, and an unreadable one, which may read again later.
	 */
	async #retirementOf(record: VibeRecord): Promise<{ ref: AgentRef | undefined } | undefined> {
		const registered = this.#registeredAgent(record);
		if (!record.childSessionFile || registered?.status !== "parked" || registered.session) return undefined;
		const peek = await SessionManager.peekSessionInit(record.childSessionFile, record.childStorage).catch(() => null);
		if (peek === null || peek.init !== null) return undefined;
		const now = this.#registeredAgent(record);
		return { ref: now === registered && now.status === "parked" && !now.session ? registered : undefined };
	}

	/**
	 * Post-turn bookkeeping shared by success and failure paths: clear the in-flight turn, flush the queue. A follow-up
	 * that failed for a worker that can never be revived (`retirement`, {@link #retirementOf}) ends the worker instead:
	 * its ref turns `aborted` in one step with the last check that no revive holds it
	 * ({@link AgentLifecycleManager.abortParked}), so no revive of the parked ref starts after, then an `unrecoverable`
	 * tombstone goes into the parent session, so a restore no longer lists it; its queued messages are not sent. A
	 * retirement that lost to a revive keeps the ref that revive made live.
	 */
	async #finishTurn(
		session: ToolSession,
		manager: AsyncJobManagerApi,
		record: VibeRecord,
		settledJobId: string,
		retirement?: { ref: AgentRef | undefined },
	): Promise<void> {
		// A turn that ends while its parent transitions (a switch, a reload) is settled by the journal the transition
		// publishes or rolls back to, not by the provisional one: a rollback keeps the worker and its report goes to the
		// parent it had. The turn stays the record's meanwhile, so a suspension at the commit cancels it and a send queues.
		await this.#parentTransitionsSettled(session, record);
		record.lastJobId = settledJobId;
		record.turn = undefined;
		record.live = undefined;
		record.lastActivityAt = Date.now();
		if (record.killed || record.suspended) {
			record.state = "dead";
			return;
		}
		if (
			retirement?.ref &&
			record.childSessionFile &&
			(await AgentLifecycleManager.global().abortParked(record.id, retirement.ref))
		) {
			record.state = "dead";
			record.terminalPersisted = await this.#appendTombstone(session, record, "unrecoverable");
			return;
		}
		// Only an idle/parked ref with this parent's exact child file is resumable. A retirement that lost to a revive
		// keeps the ref the revive made live, still `running` while the lifecycle finishes it.
		const registered = this.#registeredAgent(record);
		const revivedMeanwhile = retirement !== undefined && registered?.status === "running" && !!registered.session;
		record.state =
			registered && (registered.status === "idle" || registered.status === "parked" || revivedMeanwhile)
				? "idle"
				: "dead";
		if (record.state === "dead") {
			record.terminalPersisted = await this.#appendTombstone(session, record, "unrecoverable", true);
			return;
		}
		const settledPersisted = await this.#appendLifecycleEvent(
			session,
			{
				...this.#eventBase(record),
				action: "turn-settled",
				turn: record.turnCount,
			},
			record.parentSessionFile,
			record,
		);
		if (record.childSessionFile && !settledPersisted) {
			record.state = "dead";
			return;
		}
		if (record.queue.length === 0) return;
		const nextMessage = record.queue.splice(0, record.queue.length).join("\n\n");
		try {
			this.#registerTurnJob(session, manager, record, nextMessage, { first: false });
		} catch (error) {
			// Leave the messages recoverable: a later vibe_send flushes again.
			record.queue.unshift(nextMessage);
			logger.warn("vibe: failed to start queued follow-up turn", {
				id: record.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** Format a settled turn into the self-delivering result text (activity trace + response). */
	async #settleTurn(
		session: ToolSession,
		manager: AsyncJobManagerApi,
		record: VibeRecord,
		turn: VibeTurn,
		settledJobId: string,
		turnIndex: number,
		result: SingleResult,
	): Promise<AsyncJobRunResult> {
		await this.#finishTurn(session, manager, record, settledJobId);
		const failed = result.exitCode !== 0 || result.aborted === true;
		const status = result.aborted ? "aborted" : failed ? "failed" : "completed";
		record.lastActivity = firstLine(
			failed
				? `turn ${turnIndex} ${status}: ${result.abortReason ?? result.error ?? ""}`
				: (result.lastIntent ?? result.output),
		);

		const traceLines = turn.trace.map(entry =>
			firstLine(`${entry.tool}${entry.args ? `(${entry.args})` : ""}`, TRACE_LINE_MAX),
		);
		const traceOverflow = Math.max(0, turn.toolCount - turn.trace.length);
		let response = result.output.trim() || "(no output)";
		let responseTruncated = false;
		if (response.length > RESPONSE_PREVIEW_MAX) {
			const slice = response.slice(0, RESPONSE_PREVIEW_MAX);
			const lastNewline = slice.lastIndexOf("\n");
			response = lastNewline > 0 ? slice.slice(0, lastNewline) : slice;
			responseTruncated = true;
		}
		let text: string;
		try {
			text = prompt
				.render(vibeTurnResultTemplate, {
					id: record.id,
					cli: record.cli,
					turn: turnIndex,
					status,
					duration: formatDuration(result.durationMs),
					requests: result.requests,
					toolCount: turn.toolCount,
					model: result.resolvedModel ?? record.resolvedModel ?? "",
					trace: traceLines,
					traceOverflow: traceOverflow > 0 ? traceOverflow : undefined,
					response,
					responseTruncated,
					error: failed ? (result.abortReason ?? result.error ?? result.stderr ?? "") : "",
					alive: record.state !== "dead",
				})
				.trim();
		} catch (error) {
			// A formatting bug must never turn a finished worker turn into a false
			// failure — the work is done; degrade to a plain-text assembly.
			logger.warn("vibe: turn-result template render failed; using plain fallback", {
				id: record.id,
				error: error instanceof Error ? error.message : String(error),
			});
			text = [
				`[vibe:${record.id} cli=${record.cli} turn=${turnIndex} status=${status}]`,
				`Activity (${turn.toolCount} tool calls, ${result.requests} requests):`,
				...traceLines.map(line => `- ${line}`),
				"",
				"Response:",
				response,
			].join("\n");
		}
		if (failed) throw new VibeTurnError(text);
		// A vibe turn job's id is never the agent id, so the delivery names the
		// agent's handles. A follow-up turn that ends in prose writes no
		// `<id>.md`, leaving an earlier turn's output under `agent://<id>`.
		return { text, agentOutputPublished: result.outputPath !== undefined };
	}
}

/**
 * Aggregate tok/s across every live vibe worker session owned by `ownerId`.
 * Returns null when no workers are streaming (so callers can fall back to
 * their own rate unchanged). The director is often idle while workers stream,
 * so without this aggregation the status-line tok/s badge would show a stale
 * value while parallel work is actively generating tokens.
 *
 * Reads each worker's last assistant message via {@link calculateTokensPerSecond}
 * — the same leaf calculator the main status line uses — so worker rates are
 * computed identically to the main session's rate.
 */
export function aggregateVibeWorkerTokensPerSecond(ownerId: string): number | null {
	const ids = VibeSessionRegistry.global().listIdsByOwner(ownerId);
	if (ids.length === 0) return null;
	let total = 0;
	let any = false;
	const registry = AgentRegistry.global();
	for (const id of ids) {
		const workerSession = registry.get(id)?.session;
		if (!workerSession?.isStreaming) continue;
		const rate = calculateTokensPerSecond(workerSession.messages, true);
		if (rate !== null) {
			total += rate;
			any = true;
		}
	}
	return any ? total : null;
}
