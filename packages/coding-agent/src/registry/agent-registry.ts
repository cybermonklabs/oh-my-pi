/**
 * AgentRegistry - Process-global registry of agents (the main session plus
 * every subagent), keyed by stable id.
 *
 * Tracks each agent's status and (when live) its AgentSession so peers can be
 * addressed by id (`agent://`, `task resume`, `history://`). Sessions are
 * registered explicitly at creation; finished agents stay registered as
 * `idle` (live) or `parked` (session disposed, ref + sessionFile retained for
 * revival) and are only removed on explicit release/teardown.
 */

import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import type { MCPToolGrant } from "../mcp/manager";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import type { SessionStorage } from "../session/session-storage";
import { mintSessionInstanceId } from "../session/session-instance";
import { AgentAwaits, type AgentAwaitsApi } from "./agent-awaits";
import { oneLineLabel } from "@oh-my-pi/pi-tui/tools/task";

import { MAIN_AGENT_ID, type AgentStatus, type AgentMetricsSummary } from "@oh-my-pi/pi-tui/overlays/agent-hub-types";
export { MAIN_AGENT_ID };
export type { AgentStatus, AgentMetricsSummary };

/**
 * - `main`/`sub`: the user-facing agent tree (driving agent + task subagents).
 * - `advisor`: a passive review transcript persisted like a subagent for usage
 *   attribution and Agent Hub observability, but never a peer — hidden from
 *   agent-facing rosters (`proc://`, `history://`) and not messageable/revivable.
 */
export type AgentKind = "main" | "sub" | "advisor";

/**
 * Run lifecycle milestones, stamped as they happen and scoped to the CURRENT
 * run: they are cleared when the ref re-enters `running` for a follow-up or
 * wake turn. Launch is the ref's `createdAt`; these are the post-launch
 * boundaries the parent needs to tell a genuinely working agent from one whose
 * accepted result never terminalized.
 */
export interface AgentRunLifecycle {
	/** When the run produced its final response (an accepted terminal `yield`). */
	responseAt?: number;
	/** When the run's final result was accepted by its driver. */
	acceptedAt?: number;
	/** When the ref last left `running` for a terminal status. */
	terminalAt?: number;
	/**
	 * When the run's drive ended, with or without a result (a failure, an
	 * aborted run kept for resuming): the run takes no further turn of its own,
	 * though its cleanup may still hold the session until its terminal frame.
	 */
	endedAt?: number;
}

/** Historical identity and telemetry that remain available after the live session is disposed. */
export interface AgentHistorySummary {
	/** Id of the main session whose subagent tree this agent belongs to, recorded at spawn or restore. */
	rootSessionId?: string;
	agent?: string;
	modelRole?: string;
	resolvedModel?: string;
	/** Whether the last resolved model was selected by retry fallback routing. */
	resolvedModelIsFallback?: boolean;
	metrics?: AgentMetricsSummary;
	/** Cumulative own-session assistant and model_usage cost, excluding nested task results. */
	directCost?: number;
	readOnly?: boolean;
	/**
	 * Durable task output artifact, when the executor wrote one. A record of a session file `<directory>/<id>.jsonl`
	 * keeps the one beside it (`<directory>/<id>.md`) as a getter that derives it ({@link historyAsKept}).
	 */
	outputPath?: string;
	/** Captured isolated-worktree patch, when patch capture succeeded. */
	patchPath?: string;
	/** Isolated branch identity, when branch-mode capture succeeded. */
	branchName?: string;
	/** Captured nested-repo patches (`<id>.nested-<n>-<path>.patch`), one per nested repository the agent changed. */
	nestedPatchPaths?: string[];
	/**
	 * The MCP tools the agent's view saw when its session last closed (see `MCPManagerApi.closeToolScope`);
	 * its revive reopens exactly that view. A view with none shares {@link NO_MCP_TOOL_GRANTS}.
	 */
	mcpToolGrants?: readonly MCPToolGrant[];
}

/** The grants of every record whose MCP view had none: one frozen array, not one per record. */
const NO_MCP_TOOL_GRANTS: readonly MCPToolGrant[] = Object.freeze([]);

export interface AgentRef {
	id: string;
	/** Unique per ref object, minted by the owning registry; `register`/`reopen` mint a new one. */
	readonly generation: number;
	displayName: string;
	kind: AgentKind;
	parentId?: string;
	/**
	 * The ids above this agent, nearest first, as its registry knew them when it minted this ref; an
	 * agent in between that is unregistered since (a one-shot subagent that ended) stays in them. Absent
	 * on a ref no registry minted. Read them through {@link agentAncestors}.
	 */
	readonly ancestors?: readonly string[];
	/**
	 * The ancestors that were registered when this ref was minted, nearest first, each with the session instance
	 * it then held ({@link lineageUnder}): the agents that may take a failure notice of this agent's messages, each
	 * only while its name still delivers into that instance. Absent on a ref no registry minted.
	 */
	readonly lineage?: readonly RecordedAncestor[];
	status: AgentStatus;
	/** Null exactly when parked/aborted. */
	session: AgentSessionHandle | null;
	/**
	 * The agent's transcript. A ref a registry minted keeps one of the form `<directory>/<id>.jsonl` as an accessor that
	 * derives it from its id and a directory it shares with the other refs there ({@link keptSessionFile}).
	 */
	sessionFile: string | null;
	createdAt: number;
	lastActivity: number;
	/** Short gist of what the agent is currently doing (latest intent or tool), for the work-aware roster. Display-only. */
	activity?: string;
	/** Persisted identity and telemetry restored after the live observer is gone. */
	history?: AgentHistorySummary;
	/** Run lifecycle milestones (launch is {@link createdAt}). */
	lifecycle?: AgentRunLifecycle;
	/**
	 * Session-instance id of the endpoint this record names (see `session/session-instance.ts`): the live
	 * session's while one is attached, and the parked endpoint's after it detaches, which a revive of this
	 * exact record hands to the session it builds. Read it through {@link refInstanceId}. Absent only on a
	 * ref no registry minted.
	 */
	instanceId?: string;
}

/**
 * On a ref copied across threads (a worker's snapshot of main's record): the instance `refInstanceId` computed on
 * main when that copy was taken, in the same call as the lookup that returned it. See {@link refInstanceId}.
 */
export const kCapturedInstance = Symbol("agent-registry.captured-instance");
/**
 * On a snapshot copied from another thread: whether its session was changing conversation when main captured its
 * instance ({@link kCapturedInstance}), read with it.
 */
export const kCapturedChanging = Symbol("agent-registry.captured-changing");

/**
 * The session-instance id `ref` names now: its live session's, else the one the record keeps. A killed
 * record names its own id, not its session's, whose endpoint the kill retired. A snapshot copied from another
 * thread names the instance captured with it ({@link kCapturedInstance}): reading its live session handle would be
 * a second call to the session's home thread, after the lookup, and could see a later conversation.
 */
export function refInstanceId(ref: AgentRef | undefined): string | undefined {
	if (ref && kCapturedInstance in ref) {
		const captured = ref[kCapturedInstance];
		return typeof captured === "string" ? captured : undefined;
	}
	if (ref?.status === "aborted") return ref.instanceId;
	return ref?.session?.instanceId ?? ref?.instanceId;
}

export type AgentRefExpectation = AgentRef | AgentSessionHandle;

/** An agent above another, as recorded when the lower one was spawned or registered. */
export interface RecordedAncestor {
	readonly id: string;
	/** Session-instance id the ancestor held then ({@link refInstanceId}); none while it was changing conversation. */
	readonly instanceId?: string;
	/** The ancestor was changing conversation then (`/new`, a switch): this entry takes no job. */
	readonly changing?: true;
}

/**
 * The {@link AgentRef.lineage} of an agent spawned by `parentId`, whose ref is `parent` now: the parent with the
 * session instance it holds, then the lineage the parent recorded. Empty without a registered parent: no agent that
 * holds a name later is known to be an ancestor. A parent that is changing conversation already names the instance
 * the change would install, which no conversation holds yet: its entry records the change, never that instance.
 */
export function lineageUnder(parentId: string | undefined, parent: AgentRef | undefined): RecordedAncestor[] {
	const instanceId = refInstanceId(parent);
	if (parentId === undefined || parent === undefined || instanceId === undefined) return [];
	// A worker's copy of the ref carries the flag main read with its instance; a live ref reads its session.
	const changing =
		kCapturedInstance in parent
			? Reflect.get(parent, kCapturedChanging) === true
			: parent.session?.instanceChanging === true;
	return [changing ? { id: parentId, changing: true } : { id: parentId, instanceId }, ...(parent.lineage ?? [])];
}

/** The extension of a subagent's transcript, `<artifacts dir>/<id>.jsonl`. */
export const SESSION_FILE_EXTENSION = ".jsonl";
/** The extension of the output artifact the executor writes beside it, `<artifacts dir>/<id>.md`. */
export const OUTPUT_FILE_EXTENSION = ".md";

/**
 * A directory minted refs' session files are in, as the prefix (the directory and its separator) of each such file,
 * `<prefix><id>.jsonl`: one object for each directory a ref names, which every ref there shares
 * ({@link sessionFileDirectory}).
 */
class SessionFileDirectory {
	constructor(readonly prefix: string) {}

	/** The path of the file `<id><extension>` in this directory. */
	fileOf(id: string, extension: string): string {
		return `${this.prefix}${id}${extension}`;
	}
}

/** The {@link SessionFileDirectory} of each prefix a live ref names; an entry goes once no ref holds it. */
const sessionFileDirectories = new Map<string, WeakRef<SessionFileDirectory>>();
const sessionFileDirectoryFinalizer = new FinalizationRegistry<string>(prefix => {
	if (!sessionFileDirectories.get(prefix)?.deref()) sessionFileDirectories.delete(prefix);
});

/** The one {@link SessionFileDirectory} of `prefix`, shared by every ref whose session file is in it. */
function sessionFileDirectory(prefix: string): SessionFileDirectory {
	const known = sessionFileDirectories.get(prefix)?.deref();
	if (known) return known;
	const directory = new SessionFileDirectory(prefix);
	sessionFileDirectories.set(prefix, new WeakRef(directory));
	sessionFileDirectoryFinalizer.register(directory, prefix);
	return directory;
}

/**
 * What the ref of agent `id` keeps of its session file `sessionFile`. Every subagent of a task call has its transcript
 * at `<artifacts dir>/<id>.jsonl`, so a ref keeps a path of that form as the directory it shares with them, and its own
 * id gives the path back; it keeps any other path as given.
 */
function keptSessionFile(sessionFile: string | null, id: string): SessionFileDirectory | string | null {
	if (sessionFile === null) return null;
	const prefixLength = sessionFile.length - id.length - SESSION_FILE_EXTENSION.length;
	const separator = prefixLength > 0 ? sessionFile[prefixLength - 1] : undefined;
	if ((separator !== "/" && separator !== path.sep) || !sessionFile.endsWith(`${id}${SESSION_FILE_EXTENSION}`)) {
		return sessionFile;
	}
	return sessionFileDirectory(sessionFile.slice(0, prefixLength));
}

/**
 * The session file a minted ref keeps ({@link keptSessionFile}), behind its `sessionFile` accessor. Only refs a
 * registry minted have it, which tells them apart ({@link isMintedAgentRef}).
 */
const kSessionFile = Symbol("agent-registry.session-file");

/** Whether `value` is a ref object minted by an {@link AgentRegistry} on this thread (thread bridges encode these). */
export function isMintedAgentRef(value: unknown): value is AgentRef {
	return typeof value === "object" && value !== null && Object.hasOwn(value, kSessionFile);
}

/** `sessionFile` of a minted ref: the path it keeps, or the one in the directory it keeps named by its id. */
function mintedSessionFile(this: AgentRef): string | null {
	const kept: unknown = Reflect.get(this, kSessionFile);
	if (kept instanceof SessionFileDirectory) return kept.fileOf(this.id, SESSION_FILE_EXTENSION);
	return typeof kept === "string" ? kept : null;
}

function setMintedSessionFile(this: AgentRef, sessionFile: string | null): void {
	Reflect.set(this, kSessionFile, keptSessionFile(sessionFile, this.id));
}

/**
 * A minted ref's `sessionFile`: an enumerable accessor, so a spread, JSON (RPC clients) or a structured clone of the ref
 * reads the same path a field would hold, and an assignment keeps it as {@link keptSessionFile} does.
 */
const SESSION_FILE_ACCESSOR: PropertyDescriptor = {
	get: mintedSessionFile,
	set: setMintedSessionFile,
	enumerable: true,
	configurable: true,
};

/** The directory and the id a history's derived `outputPath` names its artifact by; see {@link historyAsKept}. */
const kOutputPathDirectory = Symbol("agent-registry.output-path-directory");
const kOutputPathId = Symbol("agent-registry.output-path-id");

/** `outputPath` of a history {@link historyAsKept} made: the artifact of its id in its directory. */
function derivedOutputPath(this: AgentHistorySummary): string | undefined {
	const directory: unknown = Reflect.get(this, kOutputPathDirectory);
	const id: unknown = Reflect.get(this, kOutputPathId);
	return directory instanceof SessionFileDirectory && typeof id === "string"
		? directory.fileOf(id, OUTPUT_FILE_EXTENSION)
		: undefined;
}

/**
 * `history` as the minted ref `ref` keeps it. The executor writes a subagent's output artifact beside its session
 * file, so when the ref keeps its session file as a shared directory ({@link keptSessionFile}), an `outputPath` equal
 * to the artifact of its id in that directory is kept as an enumerable getter that derives it from them, not as a path
 * string. Every read returns the same string, in a spread, JSON (RPC clients) or a structured clone (worker threads)
 * of the history too, and a later change of the ref's session file leaves it unchanged. Any other history is kept as
 * given.
 */
function historyAsKept(history: AgentHistorySummary | undefined, ref: AgentRef): AgentHistorySummary | undefined {
	const directory: unknown = Reflect.get(ref, kSessionFile);
	if (history === undefined || !(directory instanceof SessionFileDirectory)) return history;
	if (Reflect.get(history, kOutputPathDirectory) === directory && Reflect.get(history, kOutputPathId) === ref.id) {
		return history;
	}
	const outputPath = history.outputPath;
	if (outputPath === undefined || outputPath !== directory.fileOf(ref.id, OUTPUT_FILE_EXTENSION)) {
		return history;
	}
	const { outputPath: _outputPath, ...kept } = history;
	Object.defineProperty(kept, kOutputPathDirectory, { value: directory });
	Object.defineProperty(kept, kOutputPathId, { value: ref.id });
	Object.defineProperty(kept, "outputPath", { get: derivedOutputPath, enumerable: true, configurable: true });
	return kept;
}

/**
 * The storage holding each ref's transcript, when known: the storage of the
 * session that last attached to it, else the one its registration named (the
 * session being built, a persisted roster scan, a restored worker). Kept beside
 * the ref rather than on it, because refs cross the worker RPC boundary and a
 * storage holds a database client.
 */
const refStorages = new WeakMap<AgentRef, SessionStorage>();

/** Record the storage holding `ref`'s transcript; `undefined` keeps what was known. */
function recordRefSessionStorage(ref: AgentRef, storage: SessionStorage | undefined): void {
	if (storage) refStorages.set(ref, storage);
}

/** The storage holding `ref`'s transcript, when its session or its registration said. */
export function refSessionStorage(ref: AgentRef): SessionStorage | undefined {
	return refStorages.get(ref);
}

/**
 * Whether messaging `ref` resumes it: a live `idle` agent, or a `parked` or
 * killed one whose transcript is on disk. Task summaries use it to tell the
 * parent to resume a stopped agent instead of redoing its work.
 */
export function isResumable(ref: AgentRef | undefined): boolean {
	if (ref?.status === "idle") return true;
	return (ref?.status === "parked" || ref?.status === "aborted") && ref.sessionFile !== null;
}

/** Whether `ref` is a live agent: `running` or `idle`. */
export function isLive(ref: AgentRef | undefined): boolean {
	return ref?.status === "running" || ref?.status === "idle";
}

/** {@link agentAncestors}' ids one at a time: `registry` is read only once every recorded one is passed. */
function* ancestorIds(registry: AgentRegistryApi, ref: AgentRef | undefined): Generator<string> {
	const seen = new Set<string>();
	for (let next = ref; next;) {
		const recorded = next.ancestors ?? (next.parentId === undefined ? [] : [next.parentId]);
		for (const id of recorded) {
			if (seen.has(id)) return;
			seen.add(id);
			yield id;
		}
		const last = recorded.at(-1);
		next = last === undefined ? undefined : registry.get(last);
	}
}

/**
 * The ids above `ref`, nearest first: its recorded {@link AgentRef.ancestors}, so an agent in between
 * that was unregistered since does not cut them short, continued through `registry` from the last one
 * (whose own ref may know more: it registered after `ref`, or `ref` records only its parent). Stops at
 * a repeated id.
 */
export function agentAncestors(registry: AgentRegistryApi, ref: AgentRef | undefined): string[] {
	return [...ancestorIds(registry, ref)];
}

/**
 * Whether `ancestorId` is among the ids above `ref` ({@link agentAncestors}); looks no further up
 * the registry once it is found.
 */
export function agentHasAncestor(registry: AgentRegistryApi, ref: AgentRef | undefined, ancestorId: string): boolean {
	for (const id of ancestorIds(registry, ref)) {
		if (id === ancestorId) return true;
	}
	return false;
}

/** Whether `sessionFile` is the root transcript or lives in its artifacts tree. */
export function sessionFileBelongsToRoot(sessionFile: string, rootSessionFile: string): boolean {
	const file = path.resolve(sessionFile);
	const root = path.resolve(rootSessionFile);
	const artifactRoot = root.slice(0, -".jsonl".length);
	return file === root || file.startsWith(`${artifactRoot}${path.sep}`);
}

/**
 * One step of a read's precedence ({@link AgentReadQuery.choose}); the first step that names an agent
 * chooses it.
 * - `caller-exact`: the agent the registry answers the id with, when it is in the caller's tree.
 * - `exact`: the agent the registry answers the id with.
 * - `caller-loose`: the first other agent whose id matches case-insensitively and is in the caller's tree.
 * - `loose`: the first other agent whose id matches case-insensitively.
 * - `elsewhere`: the read answers from off the registry here (a transcript or an output it found): no agent.
 */
export type AgentReadStep = "caller-exact" | "exact" | "caller-loose" | "loose" | "elsewhere";

/** What {@link AgentRegistryApi.readSnapshot} reads: the agents a read of `id` can answer with. */
export interface AgentReadQuery {
	id: string;
	/** The caller's root transcript, which {@link AgentReadSnapshot.callerTree} is judged against. */
	rootSessionFile?: string;
	/** Also snapshot every other agent whose id matches `id` case-insensitively. */
	caseInsensitive?: boolean;
	/**
	 * The read's precedence, when this snapshot decides what it answers: the agent it chooses comes back as
	 * {@link AgentReadSnapshots.chosen}.
	 */
	choose?: readonly AgentReadStep[];
	/**
	 * The read renders the chosen agent's conversation: copy its live messages onto
	 * {@link AgentReadSnapshots.chosen} in the same step. Nothing else is ever copied, and a read that answers
	 * with a path only (`locate`) copies nothing.
	 */
	render?: boolean;
	/** List every non-advisor id, for a read that may report a miss. */
	ids?: boolean;
}

/**
 * A non-advisor agent as one read saw it, every field taken in one
 * synchronous step on the registry's own thread. It holds no live object: a
 * session handle that later moves to another conversation (a reattach on a
 * file change, `/new`) or a ref that moves to another transcript changes
 * nothing in it.
 */
export interface AgentReadSnapshot {
	readonly id: string;
	readonly kind: AgentKind;
	readonly status: AgentStatus;
	readonly createdAt: number;
	/** Its transcript then. */
	readonly sessionFile: string | null;
	/** Whether it had a live session then. */
	readonly live: boolean;
	/** That live session's messages then, copied: only on {@link AgentReadSnapshots.chosen}, the agent a read renders. */
	readonly messages?: readonly AgentMessage[];
	/** Whether it was running a turn then ({@link AgentRegistryApi.isRunning}). */
	readonly running: boolean;
	/**
	 * Whether it belonged to the caller's session tree: its transcript is in
	 * that tree, or, with no transcript yet, its nearest registered ancestor's
	 * that has one is. With no such ancestor it is in no tree we know: a
	 * missing path is not evidence of the caller's. Without a caller root,
	 * every agent belongs.
	 */
	readonly callerTree: boolean;
}

/** What {@link AgentRegistryApi.readSnapshot} saw. */
export interface AgentReadSnapshots {
	/** The agent the registry answers `id` with: its own ref, or a bound live name's agent. */
	exact?: AgentReadSnapshot;
	/** Other agents whose id matches `id` case-insensitively, when asked. */
	loose: AgentReadSnapshot[];
	/** The agent {@link AgentReadQuery.choose} chose, with its live messages when it had a live session. */
	chosen?: AgentReadSnapshot;
	/** Every non-advisor id, when asked. */
	ids: string[];
}

export type RegistryEvent =
	| { type: "registered"; ref: AgentRef }
	| { type: "status_changed"; ref: AgentRef }
	/**
	 * `settledCost`: the final spend of the run that ended last, once its session drained ({@link
	 * AgentRegistryApi.settleRunCost}); absent on every other metadata change.
	 */
	| { type: "metadata_changed"; ref: AgentRef; settledCost?: number }
	| { type: "removed"; ref: AgentRef };

/** Listener for {@link AgentRegistryApi.onChange}. */
export type RegistryListener = (event: RegistryEvent) => void;

export interface RegisterInput {
	id: string;
	displayName: string;
	kind: AgentKind;
	parentId?: string;
	session: AgentSessionHandle | null;
	sessionFile?: string | null;
	status?: AgentStatus;
	/** Last persisted task summary, when restoring a historical agent. */
	activity?: string;
	/** Original registration timestamp, when known from persisted history. */
	createdAt?: number;
	/** Last transcript activity timestamp, when known from persisted history. */
	lastActivity?: number;
	/** Persisted identity and telemetry restored after the live observer is gone. */
	history?: AgentHistorySummary;
	/** Run lifecycle milestones restored from persisted history, when known. */
	lifecycle?: AgentRunLifecycle;
	/**
	 * Storage holding the transcript at `sessionFile`, for a ref registered
	 * before or without a live session; a live session's own storage wins. It is
	 * recorded before the ref is published, so a kill at any point after (even
	 * from a `registered` listener) writes its tombstone where the transcript is.
	 */
	storage?: SessionStorage;
	/**
	 * Session-instance id of the endpoint the new record names: the one minted for the session being
	 * built for it. Omitted, the live session's, else a new one.
	 */
	instanceId?: string;
}

/** Public surface of the process-global agent registry, implemented locally on main and by a proxy in workers. */
export interface AgentRegistryApi {
	/** Which of these agents are blocked until others finish. */
	readonly awaits: AgentAwaitsApi;
	/** Register (or replace) the ref for `input.id`; always mints a new generation. */
	register(input: RegisterInput): AgentRef;
	/** Register an absent id, or reuse the exact detached `parked` ref `expected`. */
	registerIfAvailable(input: RegisterInput, expected: AgentRef | null): AgentRef | undefined;
	/** Start a fresh `parked` generation for the killed ref `expected`. */
	reopen(id: string, expected: AgentRef): AgentRef | undefined;
	/**
	 * Reserve `id` for a fresh launch in one step, or confirm a reservation. Without `token`: when no launch holds a
	 * reservation of `id` and no agent holds it, reserve it and return a new token; a parked agent without a session
	 * lets the reservation through, since only `freeAgentIdForSpawn`, which the launch runs while it holds the
	 * reservation, can tell a dead one it reclaims from one that is revivable (a refusal there releases the
	 * reservation). Else `undefined`. With `token`: `token` when it holds the reservation of `id`, else `undefined`.
	 */
	reserveLaunch(id: string, token?: string): string | undefined;
	/** Release the launch reservation of `id` when `token` holds it. */
	releaseLaunch(id: string, token: string): void;
	/** Attach transcript-derived identity and telemetry without changing lifecycle state. */
	setHistory(id: string, history: AgentHistorySummary, expectedSessionFile?: string): boolean;
	/** Transition `id` to `status` when it still matches `expected`. */
	setStatus(id: string, status: AgentStatus, expected?: AgentRefExpectation): boolean;
	/** Record that the current run handed over its final result. */
	markResultAccepted(id: string, expected?: AgentRefExpectation, responseAt?: number): boolean;
	/** Record that the current run's drive ended, whatever its outcome. */
	markRunEnded(id: string, expected?: AgentRefExpectation): boolean;
	/** Start a new run on an existing ref: drop the previous run's milestones. */
	startRun(id: string, expected?: AgentRefExpectation): boolean;
	/** Accepted-but-running refs whose run already finished. */
	staleAcceptedRuns(): AgentRef[];
	/** Record a short activity gist for the work-aware roster. */
	setActivity(id: string, activity: string): void;
	/** Attach a live session to `id` when it still matches `expected`; emits `metadata_changed`. */
	attachSession(
		id: string,
		session: AgentSessionHandle,
		sessionFile?: string | null,
		expected?: AgentRefExpectation,
	): boolean;
	/** Detach the live session of `id` when it still matches `expected`; emits `metadata_changed`. */
	detachSession(id: string, expected?: AgentRefExpectation): boolean;
	/**
	 * Record `cost` as the final spend of the run `id` ended (detached, and its session disposed, so it bills no
	 * more): the record's cost snapshot takes it, and `metadata_changed` carries it as `settledCost`. Refused when
	 * `id` no longer matches `expected`, a session is attached again, or `cost` is below the record's snapshot: a
	 * cumulative reading of the transcript that fell (a rollback) is no final spend, and the run stays unsettled.
	 */
	settleRunCost(id: string, cost: number, expected?: AgentRefExpectation): boolean;
	/** Remove `id` when it still matches `expected`. */
	unregister(id: string, expected?: AgentRefExpectation): boolean;
	/** Bind `name` to the live agent `targetId` running the journal at `sessionFile`, so {@link get} reaches it. */
	bindLiveName(name: string, targetId: string, sessionFile: string): boolean;
	/** The current ref for `id`. */
	get(id: string): AgentRef | undefined;
	/** Every registered ref. */
	list(): AgentRef[];
	/** Every alive non-advisor agent except `id`. */
	listVisibleTo(id: string): AgentRef[];
	/** Whether a ref's claimed running state is corroborated by its attached live session. */
	isRunning(ref: AgentRef): boolean;
	/**
	 * Snapshot what a read of `query.id` can answer with, in one synchronous step on
	 * the thread that owns the registry (a worker's proxy makes one call to main), so
	 * a transcript, a running state and a tree are never taken from two moments.
	 */
	readSnapshot(query: AgentReadQuery): AgentReadSnapshots;
	/** Mirror a session's run-state notifications into ref `id`; returns the unsubscribe function. */
	syncSessionStatus(id: string, session: AgentSessionHandle): () => void;
	/** Subscribe to registry events; returns the unsubscribe function. */
	onChange(listener: RegistryListener): () => void;
}

export class AgentRegistry implements AgentRegistryApi {
	static #global: AgentRegistryApi | undefined;

	/** The installed registry; lazily a local {@link AgentRegistry} unless a worker installed a proxy. */
	static global(): AgentRegistryApi {
		if (!AgentRegistry.#global) {
			AgentRegistry.#global = new AgentRegistry();
		}
		return AgentRegistry.#global;
	}

	/** Install the process-global registry. Worker bootstrap only. */
	static installGlobal(registry: AgentRegistryApi): void {
		AgentRegistry.#global = registry;
	}

	/** Reset the global registry. Test-only. */
	static resetGlobalForTests(): void {
		AgentRegistry.#global = new AgentRegistry();
	}

	readonly #refs = new Map<string, AgentRef>();
	/**
	 * Names that resolve to a live agent registered under a different id, with
	 * the journal that made them one agent. A pane resumed on a subagent's
	 * transcript (`omp --resume <name>.jsonl`) runs that transcript as its own
	 * session, registered as `Main`; peers, the Agent Hub and `task` still know
	 * it as `<name>`, the name the roster scan derives from its file. Binding
	 * the name to the live ref is what makes those reach the running session
	 * instead of a transcript-derived ghost of it.
	 */
	readonly #aliases = new Map<string, { targetId: string; sessionFile: string }>();
	readonly #listeners = new Set<RegistryListener>();
	/** Last generation minted for a ref object of this registry. */
	#generation = 0;
	/** Launch reservations: the token of the launch holding each reserved id. */
	readonly #launches = new Map<string, string>();
	/** Which of these agents are blocked until others finish. */
	readonly awaits: AgentAwaitsApi = new AgentAwaits();

	#matchesExpected(ref: AgentRef, expected?: AgentRefExpectation): boolean {
		return expected === undefined || ref === expected || ref.session === expected;
	}

	#rejectStatusUpdate(id: string, status: AgentStatus, reason: string): false {
		logger.debug("Agent registry status update rejected", { id, status, reason });
		return false;
	}

	register(input: RegisterInput): AgentRef {
		const parent = input.parentId === undefined ? undefined : this.#refs.get(input.parentId);
		const ancestors = input.parentId === undefined ? [] : [input.parentId, ...agentAncestors(this, parent)];
		return this.#mint(input, ancestors, lineageUnder(input.parentId, parent));
	}

	/** Mint and register the ref for `input.id`, with the ancestry it records. */
	#mint(input: RegisterInput, ancestors: readonly string[], lineage: readonly RecordedAncestor[]): AgentRef {
		const now = Date.now();
		// Built in a ref's field order, which a spread or JSON of it lists; its session file is an accessor
		// ({@link keptSessionFile}).
		const ref = {
			id: input.id,
			generation: ++this.#generation,
			displayName: input.displayName,
			kind: input.kind,
			parentId: input.parentId,
			ancestors,
			lineage,
			status: input.status ?? "running",
			session: input.session,
		} as AgentRef;
		Object.defineProperty(ref, kSessionFile, {
			value: keptSessionFile(input.sessionFile ?? null, input.id),
			writable: true,
		});
		Object.defineProperty(ref, "sessionFile", SESSION_FILE_ACCESSOR);
		ref.createdAt = input.createdAt ?? now;
		ref.lastActivity = input.lastActivity ?? now;
		ref.activity = input.activity;
		ref.history = historyAsKept(input.history, ref);
		ref.lifecycle = input.lifecycle;
		ref.instanceId = input.instanceId ?? input.session?.instanceId ?? mintSessionInstanceId();
		// Before the ref is published. Test doubles and remote proxies may carry no session manager.
		recordRefSessionStorage(ref, input.session?.sessionManager?.getStorage?.() ?? input.storage);
		this.#refs.set(ref.id, ref);
		// A real agent under this id shadows any name bound to a live session,
		// so the binding is stale from here on.
		this.#aliases.delete(ref.id);
		this.#emit({ type: "registered", ref });
		return ref;
	}

	/**
	 * Register a new id only when it is absent, or reuse the exact detached
	 * `parked` ref a revival was authorized to revive. A missing, replaced, or
	 * terminal expected ref is a failed CAS: delayed revivers must never claim an
	 * id after its prior generation disappeared or was hard-killed.
	 */
	registerIfAvailable(input: RegisterInput, expected: AgentRef | null): AgentRef | undefined {
		const current = this.#refs.get(input.id);
		if (expected === null) return current ? undefined : this.register(input);
		if (current !== expected || current.status !== "parked" || current.session) return undefined;
		// The reused ref keeps its generation; the session being built for it names its storage.
		recordRefSessionStorage(current, input.storage);
		return current;
	}

	reserveLaunch(id: string, token?: string): string | undefined {
		const held = this.#launches.get(id);
		if (token !== undefined) return held === token ? token : undefined;
		if (held !== undefined) return undefined;
		const current = this.#refs.get(id);
		if (current && (current.status !== "parked" || current.session)) return undefined;
		const reserved = crypto.randomUUID();
		this.#launches.set(id, reserved);
		return reserved;
	}

	releaseLaunch(id: string, token: string): void {
		if (this.#launches.get(id) === token) this.#launches.delete(id);
	}

	/**
	 * Start a fresh `parked` generation for a killed (`aborted`, detached) ref so
	 * {@link AgentLifecycleManager.ensureLive} can rebuild it from its transcript.
	 * The killed ref object is retired, not mutated, so delayed work bound to it
	 * still fails every expected-ref check. Returns undefined when `expected` is
	 * no longer this id's detached tombstone.
	 */
	reopen(id: string, expected: AgentRef): AgentRef | undefined {
		const current = this.#refs.get(id);
		if (current !== expected || current.status !== "aborted" || current.session) return undefined;
		// The killed generation's ancestry, recorded while its parents were registered: they may be gone since.
		return this.#mint(
			{
				id,
				displayName: current.displayName,
				kind: current.kind,
				parentId: current.parentId,
				session: null,
				sessionFile: current.sessionFile,
				status: "parked",
				createdAt: current.createdAt,
				history: current.history,
				storage: refSessionStorage(current),
				// Reopening this exact record is a deliberate revival of its endpoint, as a revive of a parked one is.
				instanceId: current.instanceId,
			},
			agentAncestors(this, current),
			current.lineage ?? [],
		);
	}

	/** Attach transcript-derived identity and telemetry without changing lifecycle state. */
	setHistory(id: string, history: AgentHistorySummary, expectedSessionFile?: string): boolean {
		const ref = this.#refs.get(id);
		if (!ref || (expectedSessionFile !== undefined && ref.sessionFile !== expectedSessionFile)) return false;
		const definedHistory = Object.fromEntries(
			Object.entries(history).filter(([, value]) => value !== undefined),
		) as AgentHistorySummary;
		const previousDirectCost = ref.history?.directCost;
		const incomingDirectCost = definedHistory.directCost;
		// Both writes are cumulative snapshots of this exact transcript. A delayed
		// scan must not replace a newer park-time snapshot; unscoped updates retain
		// their normal last-write semantics.
		if (
			expectedSessionFile !== undefined &&
			typeof previousDirectCost === "number" &&
			Number.isFinite(previousDirectCost) &&
			previousDirectCost >= 0 &&
			typeof incomingDirectCost === "number" &&
			Number.isFinite(incomingDirectCost) &&
			incomingDirectCost >= 0
		) {
			definedHistory.directCost = Math.max(previousDirectCost, incomingDirectCost);
		}
		// Every empty grant list, a worker's copy included, becomes the one shared array.
		if (definedHistory.mcpToolGrants?.length === 0) definedHistory.mcpToolGrants = NO_MCP_TOOL_GRANTS;
		ref.history = historyAsKept({ ...ref.history, ...definedHistory }, ref);
		this.#emit({ type: "metadata_changed", ref });
		return true;
	}

	setStatus(id: string, status: AgentStatus, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref) return this.#rejectStatusUpdate(id, status, "missing-ref");
		if (!this.#matchesExpected(ref, expected)) {
			return this.#rejectStatusUpdate(id, status, "session-ownership-changed");
		}
		// `aborted` is terminal for its generation: delayed progress/revival work
		// from the killed ref must never transition it back to a live status. A
		// deliberate revival goes through `reopen`, which mints a new ref.
		if (ref.status === "aborted") {
			return status === "aborted" || this.#rejectStatusUpdate(id, status, "aborted-is-terminal");
		}
		if (ref.status === status) return true;
		const leftRunning = ref.status === "running";
		ref.status = status;
		// A kill retires the endpoint: a send addressed to it before the kill reaches nothing, while the killed
		// record gets an id of its own, which `reopen` hands on when a send revives this exact record.
		if (status === "aborted") ref.instanceId = mintSessionInstanceId();
		// Activity describes current work; it is meaningless once the agent
		// leaves `running`, so drop it to avoid showing stale work in rosters.
		if (status !== "running") ref.activity = undefined;
		ref.lastActivity = Date.now();
		if (status === "running") {
			// Milestones are run-scoped. A ref reused by a follow-up or wake
			// turn must not carry the previous run's response/acceptance into
			// the new run, or a later yield-less turn would look accepted.
			ref.lifecycle = undefined;
		} else if (leftRunning) {
			ref.lifecycle = { ...ref.lifecycle, terminalAt: ref.lastActivity };
		}
		this.#emit({ type: "status_changed", ref });
		return true;
	}

	/**
	 * Record that this agent's run produced and handed over its final result,
	 * and terminalize the ref when no turn is in flight. Acceptance is the
	 * executor's run boundary: the result is settled, so a ref still `running`
	 * with nothing streaming is a missed terminal transition the parent's
	 * `wait` would otherwise keep blocking on. A ref with a genuinely
	 * streaming session (a wake turn started at the boundary) stays `running`
	 * and is surfaced by {@link staleAcceptedRuns} instead.
	 *
	 * Milestones are run-scoped: `responseAt` is the CURRENT call's response
	 * time (never a previous run's, which {@link setStatus} cleared when the
	 * ref re-entered `running`).
	 *
	 * Returns false when the id is gone, aborted, or no longer owned by
	 * `expected`; those cases must not stamp a newer generation.
	 */
	markResultAccepted(id: string, expected?: AgentRefExpectation, responseAt?: number): boolean {
		const ref = this.#refs.get(id);
		if (!ref || ref.status === "aborted" || !this.#matchesExpected(ref, expected)) return false;
		const now = Date.now();
		ref.lifecycle = {
			...ref.lifecycle,
			responseAt: responseAt ?? now,
			acceptedAt: now,
		};
		if (ref.status === "running" && ref.session?.isStreaming !== true) {
			this.setStatus(id, "idle", ref);
		} else {
			this.#emit({ type: "metadata_changed", ref });
		}
		return true;
	}

	/**
	 * Stamp `lifecycle.endedAt`: the current run's drive ended, whatever its
	 * outcome, so the ref takes no further turn for this run even while its
	 * cleanup still holds the session. Run-scoped like the other milestones:
	 * {@link setStatus} clears it when the ref re-enters `running`, and
	 * {@link startRun} when the next run starts before its first turn does.
	 *
	 * Returns false when the id is gone, aborted, or no longer owned by
	 * `expected`.
	 */
	markRunEnded(id: string, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref || ref.status === "aborted" || !this.#matchesExpected(ref, expected)) return false;
		ref.lifecycle = { ...ref.lifecycle, endedAt: Date.now() };
		this.#emit({ type: "metadata_changed", ref });
		return true;
	}

	/**
	 * Start a new run (a follow-up turn) on an existing ref: drop the previous
	 * run's milestones (its acceptance, its ended drive), as re-entering
	 * `running` does, but without a status change. The run announces itself
	 * before its first turn starts; between those, the idle ref must read as this
	 * run's, not as the previous run that ended or was accepted.
	 *
	 * Returns false when the id is gone, aborted, or no longer owned by
	 * `expected`.
	 */
	startRun(id: string, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref || ref.status === "aborted" || !this.#matchesExpected(ref, expected)) return false;
		if (ref.lifecycle === undefined) return true;
		ref.lifecycle = undefined;
		this.#emit({ type: "metadata_changed", ref });
		return true;
	}

	/**
	 * Accepted-but-running refs: the run's final result was handed over but the
	 * ref never left `running`, and no turn is in flight. This is the lifecycle
	 * leak the `proc://` running-agents roster reports so the parent can cancel it
	 * instead of waiting on a run that already finished.
	 */
	staleAcceptedRuns(): AgentRef[] {
		return this.list().filter(
			ref => ref.status === "running" && ref.lifecycle?.acceptedAt !== undefined && !this.isRunning(ref),
		);
	}

	/**
	 * Record a short activity gist for the work-aware roster. Display-only and
	 * read on demand (`irc list`, peer roster), so it emits no event — keeping
	 * the per-tool-call update rate off the registry listener path. (`attachSession`
	 * bumps `lastActivity` too, and does emit: whoever accounts for an agent's spend
	 * must hear that it can bill.) Only a
	 * `running` agent has current work: a heartbeat for any other status is
	 * dropped, so a late progress flush can't resurrect activity on a ref that
	 * `setStatus` just cleared. Every running heartbeat refreshes `lastActivity`
	 * — even when the gist text is unchanged — so the roster's "active … ago" and
	 * recency sort track real work, not just the last status change.
	 * The gist is normalized to one bounded line (`oneLineLabel`) so model-derived
	 * intent text can neither break the roster nor smuggle terminal escapes —
	 * every caller is safe without sanitizing at its own call site.
	 */
	setActivity(id: string, activity: string): void {
		const ref = this.#refs.get(id);
		if (!ref) return;
		if (ref.status !== "running") return;
		const gist = oneLineLabel(activity);
		ref.lastActivity = Date.now();
		if (ref.activity === gist) return;
		ref.activity = gist;
	}

	attachSession(
		id: string,
		session: AgentSessionHandle,
		sessionFile?: string | null,
		expected?: AgentRefExpectation,
	): boolean {
		const ref = this.#refs.get(id);
		// Never attach a late-created session to a hard-killed tombstone. This
		// closes the race between a parked reviver claiming the ref and finishing
		// createAgentSession after an explicit kill.
		if (!ref || ref.status === "aborted" || !this.#matchesExpected(ref, expected)) return false;
		ref.session = session;
		// A test double or a mirror that has not heard from its home yet keeps the record's id.
		ref.instanceId = session.instanceId ?? ref.instanceId;
		recordRefSessionStorage(ref, session.sessionManager?.getStorage?.());
		if (sessionFile !== undefined) {
			// A replacement transcript starts a new cumulative-cost identity.
			if (ref.sessionFile !== sessionFile && ref.history?.directCost !== undefined) {
				ref.history = { ...ref.history, directCost: undefined };
			}
			ref.sessionFile = sessionFile;
		}
		ref.lastActivity = Date.now();
		// The agent can bill from here on: whoever accounts for its spend hears it now, not at a later sample.
		this.#emit({ type: "metadata_changed", ref });
		return true;
	}

	detachSession(id: string, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref || !this.#matchesExpected(ref, expected)) return false;
		// The record goes on naming the endpoint that parked, for a revive of it; a killed one keeps its own.
		if (ref.status !== "aborted") ref.instanceId = ref.session?.instanceId ?? ref.instanceId;
		ref.session = null;
		// Whoever accounts for its spend reads it now; the run is settled only by settleRunCost.
		this.#emit({ type: "metadata_changed", ref });
		return true;
	}

	settleRunCost(id: string, cost: number, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref || !this.#matchesExpected(ref, expected) || ref.session !== null) return false;
		if (!Number.isFinite(cost) || cost < 0) return false;
		const previous = ref.history?.directCost;
		// A cumulative reading of the same transcript below an earlier one lost entries: its spend is not known.
		if (typeof previous === "number" && Number.isFinite(previous) && cost + 1e-9 < previous) return false;
		const settledCost = cost;
		ref.history = historyAsKept({ ...ref.history, directCost: settledCost }, ref);
		this.#emit({ type: "metadata_changed", ref, settledCost });
		return true;
	}

	unregister(id: string, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref || !this.#matchesExpected(ref, expected)) return false;
		this.#refs.delete(id);
		this.#emit({ type: "removed", ref });
		return true;
	}

	/**
	 * Bind `name` to the live agent `targetId`, which runs the journal at
	 * `sessionFile`: everything that resolves an agent through {@link get} — a
	 * peer's `agent://<name>`, Agent Hub focus, a `task` resume,
	 * `history://<name>` — then reaches the running session under that name.
	 * Used by the roster scan for the transcript this process is itself
	 * running, which is a live agent, not a revivable one.
	 *
	 * Refused while a real agent holds the name (that agent is the recipient)
	 * and when the target is not a live session on that journal.
	 */
	bindLiveName(name: string, targetId: string, sessionFile: string): boolean {
		if (name === targetId || this.#refs.has(name)) return false;
		const target = this.#refs.get(targetId);
		if (!target?.session || target.sessionFile !== sessionFile) return false;
		this.#aliases.set(name, { targetId, sessionFile });
		return true;
	}

	get(id: string): AgentRef | undefined {
		const ref = this.#refs.get(id);
		if (ref) return ref;
		const alias = this.#aliases.get(id);
		if (!alias) return undefined;
		// The binding holds only while that agent still runs that journal: a
		// released ref, or one that switched session file, is no longer the
		// agent this name meant.
		const target = this.#refs.get(alias.targetId);
		if (target?.sessionFile === alias.sessionFile) return target;
		this.#aliases.delete(id);
		return undefined;
	}

	list(): AgentRef[] {
		return [...this.#refs.values()];
	}

	/**
	 * Returns every alive agent (running | idle) except the caller. Advisor refs
	 * are observability-only transcripts, never peers, so they are excluded.
	 * Flat namespace: every other agent is visible.
	 */
	listVisibleTo(id: string): AgentRef[] {
		return this.list().filter(ref => ref.id !== id && ref.kind !== "advisor" && isLive(ref));
	}

	/** Whether a ref's claimed running state is corroborated by its attached live session. */
	isRunning(ref: AgentRef): boolean {
		if (ref.status !== "running") return false;
		return ref.session?.isStreaming === true;
	}

	readSnapshot(query: AgentReadQuery): AgentReadSnapshots {
		const named = this.get(query.id);
		const exactRef = named && named.kind !== "advisor" ? named : undefined;
		const lower = query.id.toLowerCase();
		const wantsLoose =
			query.caseInsensitive === true || query.choose?.some(step => step === "loose" || step === "caller-loose");
		const refs = wantsLoose || query.ids ? this.list().filter(ref => ref.kind !== "advisor") : [];
		const looseRefs = wantsLoose
			? refs.filter(ref => ref !== exactRef && ref.id !== query.id && ref.id.toLowerCase() === lower)
			: [];
		const exact = exactRef && this.#readSnapshotOf(exactRef, query.rootSessionFile);
		const loose = looseRefs.map(ref => this.#readSnapshotOf(ref, query.rootSessionFile));
		// The answer is decided here, and only the agent it renders has its messages copied, in this same step.
		let chosenRef: AgentRef | undefined;
		let chosen: AgentReadSnapshot | undefined;
		for (const step of query.choose ?? []) {
			if (step === "elsewhere") break;
			if (step === "exact" || step === "caller-exact") {
				if (exact && (step === "exact" || exact.callerTree)) [chosenRef, chosen] = [exactRef, exact];
			} else {
				const index = loose.findIndex(candidate => step === "loose" || candidate.callerTree);
				if (index >= 0) [chosenRef, chosen] = [looseRefs[index], loose[index]];
			}
			if (chosen) break;
		}
		const session = query.render ? chosenRef?.session : undefined;
		return {
			exact,
			loose,
			chosen: chosen && session ? Object.freeze({ ...chosen, messages: [...session.messages] }) : chosen,
			ids: query.ids ? refs.map(ref => ref.id) : [],
		};
	}

	#readSnapshotOf(ref: AgentRef, rootSessionFile: string | undefined): AgentReadSnapshot {
		const sessionFile = ref.sessionFile;
		return Object.freeze({
			id: ref.id,
			kind: ref.kind,
			status: ref.status,
			createdAt: ref.createdAt,
			sessionFile,
			live: ref.session !== null,
			running: this.isRunning(ref),
			callerTree: this.#inCallerTree(ref, sessionFile, rootSessionFile),
		});
	}

	/** {@link AgentReadSnapshot.callerTree} of `ref`, whose transcript is `sessionFile`. */
	#inCallerTree(ref: AgentRef, sessionFile: string | null, rootSessionFile: string | undefined): boolean {
		if (!rootSessionFile) return true;
		if (sessionFile) return sessionFileBelongsToRoot(sessionFile, rootSessionFile);
		for (const ancestorId of agentAncestors(this, ref)) {
			const ancestorFile = this.get(ancestorId)?.sessionFile;
			if (ancestorFile) return sessionFileBelongsToRoot(ancestorFile, rootSessionFile);
		}
		return false;
	}

	/** Mirror a session's authoritative run-state notifications into its owned registry ref. */
	syncSessionStatus(id: string, session: AgentSessionHandle): () => void {
		const unsubscribe = session.subscribeRunState(status => {
			this.setStatus(id, status, session);
		});
		return unsubscribe;
	}

	onChange(listener: RegistryListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emit(event: RegistryEvent): void {
		for (const listener of this.#listeners) {
			try {
				listener(event);
			} catch {
				// listeners must not break the dispatch loop
			}
		}
	}
}

/** Every id transitively reachable from `rootId` by following `AgentRef.parentId` links, plus `rootId` itself. */
export function collectAgentFamily(registry: AgentRegistryApi, rootId: string): ReadonlySet<string> {
	const childrenByParent = new Map<string, string[]>();
	for (const ref of registry.list()) {
		if (ref.parentId === undefined) continue;
		const siblings = childrenByParent.get(ref.parentId);
		if (siblings) siblings.push(ref.id);
		else childrenByParent.set(ref.parentId, [ref.id]);
	}
	const family = new Set<string>([rootId]);
	const queue = [rootId];
	for (let i = 0; i < queue.length; i++) {
		for (const childId of childrenByParent.get(queue[i]) ?? []) {
			if (family.has(childId)) continue;
			family.add(childId);
			queue.push(childId);
		}
	}
	return family;
}

/**
 * Disambiguated registry key for a persisted agent id that collides with an
 * unrelated owner's identically-named entry. `AgentRegistry` is a flat,
 * process-global map keyed by the bare id, but a subagent name is only
 * guaranteed unique within its own owning top-level session's tree
 * (`AgentOutputManager` allocates names per-session) — a host running several
 * concurrent top-level sessions (ACP) can otherwise have two unrelated
 * sessions each persist a child under the same bare filename.
 */
export function qualifyPersistedAgentId(ownerId: string, bareId: string): string {
	return `${ownerId}/${bareId}`;
}

/**
 * Inverse of {@link qualifyPersistedAgentId}: recovers the bare, path-safe id
 * an owner-qualified registry key was built from. Consumers that hand a
 * revived ref's id onward as a naming basis for FUTURE ids — `parentTaskPrefix`
 * → `AgentOutputManager` → `runSubprocess`'s `path.join(artifactsDir,
 * \`${id}.jsonl\`)` — must use this instead of the raw registry key, or a
 * disambiguated `owner/bareId` id writes its descendants below an unexpected
 * intermediate directory that the persisted-agent scan never looks inside.
 * Returns `id` unchanged when it was never qualified against `ownerId` (the
 * common case, and every case where `ownerId` is undefined).
 */
export function bareAgentId(id: string, ownerId: string | undefined): string {
	if (ownerId === undefined) return id;
	const prefix = `${ownerId}/`;
	return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}
