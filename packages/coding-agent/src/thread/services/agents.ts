/**
 * Agent registry, awaits, lifecycle, IRC bus, and agent sessions across
 * subagent worker links.
 *
 * Main side, per worker:
 * - exports the main `AgentRegistry`, `AgentLifecycleManager`, and `IrcBus`
 *   by reference; the worker installs proxies as its globals (see
 *   `./agents-remote`). Forwarding subscriptions, awaits holds, and IRC waits
 *   a worker opens are tracked and dropped when it dies.
 * - exports a session bridge: the worker's publishers report sessions homed
 *   there (main keeps one `RemoteAgentSession` per open session, strongly,
 *   and retains the worker from a session's open until its close has settled,
 *   or main stops waiting for that at the process teardown), and the worker's
 *   peer handles read and command sessions homed elsewhere through it.
 * - keeps each adoption of a subagent the worker parked as plain data that
 *   names the worker and the agent's entry in the worker's revive table
 *   ({@link WorkerAdoption}). One module-level reviver revives every such
 *   adoption through the table's functions, holding the worker while the
 *   revive runs; the worker keeps the revive state itself.
 * - on worker death: every adoption that names that worker drops its warm
 *   revive (the next `ensureLive` cold-revives through the persisted factory),
 *   the launch reservations it took are released, every registry ref holding
 *   a session homed there is detached and turns `parked` (session file on
 *   disk) or `aborted`, and the mirrors close, so in-flight commands reject
 *   with an error naming the worker. An agent whose session's word (see
 *   `SessionOpened.unsavedChange`) says it held a change its storage had not
 *   durably taken, as main reads it at the exit and again once the thread has
 *   ended, keeps that failure on its record: the change is not confirmed
 *   written. The record is the ref the session was attached to, while that
 *   ref is still registered, never a later agent of the same id. That holds
 *   for a crash and for every stop main makes. The thread
 *   holds each such agent's journal until it has stopped, so the lifecycle
 *   holds a ref with a session file as a park in flight until then
 *   (`AgentLifecycleManager.parkUntil`), and a revive waits for it.
 *
 * Worker side: proxies installed with `installGlobal`, the bridge handed to
 * peer handles, and a `SessionPublisher` for every session constructed here.
 */
import { isMainThread } from "node:worker_threads";
import { logger, withTimeout } from "@oh-my-pi/pi-utils";
import { IrcBus } from "../../irc/bus";
import {
	type AdoptOptions,
	AgentLifecycleManager,
	type AgentReviveState,
	ReleaseCleanupOwedError,
	WarmReviveInputsMissingError,
} from "../../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type RegisterInput, type RegistryListener } from "../../registry/agent-registry";
import {
	ensurePersistedRoster,
	noteRemoteWriterChange,
	rosterLookupMark,
	rosterLookupWait,
	rosterRestorePending,
	settledRosterRevision,
} from "../../registry/persisted-agents";
import { PromptDroppedError, SessionBusyError } from "../../session/agent-session";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import {
	type HistoryFailureSink,
	type HistoryGuardFailure,
	HistoryGuardRevokedError,
	reportOrphanedHistoryFailure,
	SessionHistoryNotLoadedError,
	setOrphanedHistoryFailureSink,
} from "../../session/session-history-error";
import { FileSessionStorage } from "../../session/session-storage";
import type { WorkerThreadLink } from "../protocol";
import { installPeerBridge } from "../peer-agent-session";
import {
	RemoteAgentSession,
	remoteDisposeTimeout,
	SessionHostClient,
	UNSAVED_CHANGE_LOST,
} from "../remote-agent-session";
import { isRpcProxy, RpcClosedError, registerRpcError, type RpcServe } from "../rpc";
import type { ThreadService, WorkerPeer } from "../services";
import { holdRemoteSession, onLocalSessionRegistered, releaseRemoteSession } from "../session-directory";
import {
	readSessionFields,
	SessionBridgeClient,
	type SessionBridgeProtocol,
	type SessionHostProtocol,
	type SessionOpened,
	toWireData,
} from "../session-mirror";
import { SESSION_HOST_SERVE, SessionPublisher } from "../session-publisher";
import {
	AGENT_LIFECYCLE_KIND,
	AGENT_REGISTRY_KIND,
	AGENT_SESSION_BRIDGE_KIND,
	AGENT_SESSION_HOST_KIND,
	type AgentLifecycleProtocol,
	type AgentRegistryProtocol,
	IRC_BUS_KIND,
	type IrcBusProtocol,
} from "./agents-protocol";
import { type ParkedReviveEntry, RemoteAgentLifecycle, RemoteAgentRegistry, RemoteIrcBus } from "./agents-remote";
import { ownWorkerToolScope } from "./integrations";
import { trackWorkerSubscription } from "./support";

/** Boot globals of {@link agentsThreadService}: main's singletons and this worker's session bridge. */
export interface AgentsThreadGlobals {
	readonly registry: AgentRegistry;
	readonly lifecycle: AgentLifecycleManager;
	readonly bus: IrcBus;
	readonly bridge: MainSessionBridge;
}

/** Retain a worker for a lifecycle call until its reply or the lifecycle's deadline. */
async function holdingWorker<T>(peer: WorkerPeer, call: () => Promise<T>, wait?: AbortSignal): Promise<T> {
	const release = peer.retain?.();
	if (release && wait) {
		if (wait.aborted) release();
		else wait.addEventListener("abort", release, { once: true });
	}
	try {
		return await call();
	} finally {
		if (release) wait?.removeEventListener("abort", release);
		release?.();
	}
}

function registerSessionErrors(): void {
	registerRpcError("PromptDroppedError", message => Object.assign(new PromptDroppedError(), { message }));
	registerRpcError("SessionBusyError", message => Object.assign(new SessionBusyError("continue"), { message }));
	// A worker's warm reviver throws it to main's lifecycle, which then revives cold.
	registerRpcError("WarmReviveInputsMissingError", message => new WarmReviveInputsMissingError(message));
	// A read of a session homed on a worker meets the fence or an ended guard there: main's checks of either class
	// (`isHistoryGuardFailure`) need the class back. `pastBound`, an own field, crosses with the error's fields.
	registerRpcError("SessionHistoryNotLoadedError", message =>
		Object.assign(new SessionHistoryNotLoadedError(""), { message }),
	);
	registerRpcError("HistoryGuardRevokedError", message =>
		Object.assign(new HistoryGuardRevokedError(""), { message }),
	);
}

// ─────────────────────────────────────────────────────────────────────────────
// Main side
// ─────────────────────────────────────────────────────────────────────────────

interface OpenSession {
	readonly session: RemoteAgentSession;
	readonly release: () => void;
}

/** A mirror whose close has not settled on its worker, and the ref it was attached to, the one its word is about. */
interface UnsettledSession {
	readonly session: RemoteAgentSession;
	owner?: { readonly registry: AgentRegistry; readonly ref: AgentRef };
}

/** Main's adoption of a subagent a worker parked: the worker, and the agent's entry in that worker's revive table. */
interface WorkerAdoption extends ParkedReviveEntry {
	readonly threadId: WorkerPeer["threadId"];
}

/** Whether a worker's adopt named an entry of its revive table (see `RemoteAgentLifecycle.adopt`). */
function isParkedReviveEntry(value: unknown): value is ParkedReviveEntry {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "agentId") === "string" &&
		typeof Reflect.get(value, "token") === "number"
	);
}

/**
 * The reviver of every worker-homed adoption: revives the agent on the worker its adoption names. A worker that
 * exited took the agent's revive state with it: the lifecycle then revives the agent cold.
 */
async function reviveOnWorker(
	expected: AgentRef,
	adoption: WorkerAdoption,
	wait?: AbortSignal,
): Promise<AgentSessionHandle> {
	const bridge = bridges.get(adoption.threadId);
	if (!bridge) {
		throw new WarmReviveInputsMissingError(`Subagent worker ${adoption.threadId} exited with ${adoption.agentId}`);
	}
	return bridge.revive(expected, adoption, wait);
}

/** The dropped hook of every worker-homed adoption: the worker drops its table entry; an exited worker has none. */
function dropOnWorker(adoption: WorkerAdoption): void {
	bridges.get(adoption.threadId)?.dropParked(adoption);
}

/**
 * Main-side endpoint of one worker's sessions: mirrors of the sessions homed
 * there, and the peer surface for sessions homed elsewhere. Also the
 * per-worker ledger of everything that must end when the worker dies.
 */
export class MainSessionBridge {
	readonly #peer: WorkerPeer;
	readonly #open = new Map<string, OpenSession>();
	/**
	 * Sessions whose dispose began here and has not settled: the close may still fail, or the worker die first, and each
	 * ends the mirror's dispose as it ends. Each keeps its hold of the worker until then, as its close still writes there.
	 */
	readonly #closing = new Map<string, OpenSession>();
	/** Every mirror opened here whose close has not settled on the worker, by key: what the exit reads the words of. */
	readonly #unsettled = new Map<string, UnsettledSession>();
	readonly #subscriptions = new Set<() => void>();
	/** The lifecycles this worker adopted agents into, where its exit forgets their warm revives. */
	readonly #lifecycles = new Set<AgentLifecycleManager>();
	/** The worker's revive table functions, which every adoption from it shares (see `RemoteAgentLifecycle.adopt`). */
	#reviveParked: AgentReviveState<ParkedReviveEntry>["reviver"] | undefined;
	#dropParked: ((entry: ParkedReviveEntry) => unknown) | undefined;
	/** Launch reservations this worker took and has not released, by id. */
	readonly #launches = new Map<string, { registry: AgentRegistry; token: string }>();
	/** Aborts IRC waits the worker parked on main. */
	readonly exited = new AbortController();

	constructor(peer: WorkerPeer) {
		this.#peer = peer;
	}

	/** Worker the bridge serves. */
	get threadId(): WorkerPeer["threadId"] {
		return this.#peer.threadId;
	}

	/** Mirror of the open session `key` homed on this worker. */
	session(key: string): RemoteAgentSession | undefined {
		return this.#open.get(key)?.session;
	}

	/**
	 * A publisher opened a session: create and hold its canonical mirror, and make its agent the owner of the MCP
	 * tool view the worker opened for it (the session's id), whose grants the worker's exit keeps on the record.
	 */
	opened(opened: SessionOpened): void {
		if (!(opened.host instanceof SessionHostClient)) throw new Error("Session opened without a host");
		const session = new RemoteAgentSession({
			key: opened.key,
			home: this.#peer.threadId,
			agentId: opened.agentId,
			host: opened.host,
			state: opened.state,
			messages: opened.messages,
			modelRegistry: opened.modelRegistry,
			asyncJobManager: opened.asyncJobManager,
			abandon: reason => this.abandon(opened.key, reason, opened.agentId),
			homeEnded: () => this.#peer.ended,
			releaseHome: () => (this.#open.get(opened.key) ?? this.#closing.get(opened.key))?.release(),
			unsavedChange: opened.unsavedChange,
		});
		holdRemoteSession(opened.key, session);
		this.#open.set(opened.key, { session, release: this.#peer.retain?.() ?? (() => {}) });
		this.#unsettled.set(opened.key, { session });
		if (opened.agentId !== undefined) ownWorkerToolScope(this.#peer.link, opened.state.sessionId, opened.agentId);
	}

	/**
	 * A publisher closed its session (dispose began), or the session's close is not to be counted on (`lost`): the
	 * worker died with it open or before its dispose settled, or a dispose of it got no answer in time
	 * ({@link abandon}), which may leave the worker running with the session.
	 */
	closed(key: string, reason = "disposed", lost = false): void {
		const open = this.#open.get(key);
		if (!open) return;
		this.#open.delete(key);
		releaseRemoteSession(key);
		open.session.close(reason, lost);
		if (lost) open.release();
		else this.#closing.set(key, open);
	}

	/** The dispose a publisher's `closed` announced settled, also after an {@link abandon}; `error` is how its close failed. */
	disposed(key: string, error: string | undefined): void {
		this.#unsettled.delete(key);
		const closing = this.#closing.get(key);
		if (!closing) return;
		this.#closing.delete(key);
		closing.session.homeDisposed(error);
		closing.release();
	}

	/**
	 * `session` became the session of agent `id`'s ref in `registry`: the one ref the mirror's word is about. A later ref
	 * of that id is another agent, which no word of this mirror's describes.
	 */
	attached(registry: AgentRegistry, id: string, session: AgentSessionHandle): void {
		if (!(session instanceof RemoteAgentSession)) return;
		const unsettled = this.#unsettled.get(session.instanceKey);
		const ref = registry.get(id);
		if (unsettled?.session === session && ref?.session === session) unsettled.owner = { registry, ref };
	}

	/** The mirrors {@link exit} would read the words of now; for tests. */
	unsettledForTests(): RemoteAgentSession[] {
		return [...this.#unsettled.values()].map(({ session }) => session);
	}

	/**
	 * A dispose of `key`, the session of agent `agentId`, got no answer in time: drop its mirror as lost. The worker's
	 * thread may still hold the session's journal, so it is stopped, but only while it hosts no other session or run
	 * (the agent's own hold and run, which the dispose ends, do not count): a pooled worker's other sessions may be
	 * mid-turn, or still closing and writing their transcripts, and stopping it would end them. Returns the stopped
	 * worker's end, which settles once its thread let go of what it held; a kept worker still holds the session.
	 */
	abandon(key: string, reason: string, agentId?: string): Promise<void> | undefined {
		this.closed(key, reason, true);
		const closing = this.#closing.get(key);
		this.#closing.delete(key);
		closing?.release();
		const load = this.#peer.load;
		const ownRuns = agentId === undefined ? 0 : (this.#peer.runsOf?.(agentId) ?? 0);
		if (load === undefined || load - ownRuns > 0 || !this.#peer.terminate) return undefined;
		this.#peer.terminate(reason);
		return this.#peer.ended;
	}

	/**
	 * Keep `stop` until it runs or the worker dies; returns it marked sync so
	 * the worker can unsubscribe without a round trip of its own.
	 */
	track(stop: () => void): () => void {
		return trackWorkerSubscription(this.#subscriptions, stop);
	}

	/**
	 * Wrap a worker function as a main-side listener: delivery is async, and a
	 * failed delivery (closed link, collected receiver) ends the subscription.
	 */
	forward<A extends unknown[]>(
		deliver: (...args: A) => unknown,
		subscribe: (listener: (...args: A) => void) => () => void,
	): () => void {
		let stop: () => void = () => {};
		const listener = (...args: A): void => {
			Promise.resolve(deliver(...args)).catch(() => stop());
		};
		stop = this.track(subscribe(listener));
		return stop;
	}

	/**
	 * Main's form of an adoption this worker sent for `id` into `lifecycle`: in place of the worker's revive table
	 * functions, plain data naming this worker and the agent's table entry, revived by {@link reviveOnWorker} and
	 * dropped by {@link dropOnWorker}; and its release hook, bounded when a worker holds it ({@link #heldCleanup}).
	 * That is this worker, or, for a nested child, the worker its parent runs on, which sent the hook with the run. A
	 * hook main sent with the run comes back as main's own function, which no worker holds: it runs here as a hook
	 * adopted on main does.
	 */
	adopted(lifecycle: AgentLifecycleManager, id: string, opts: AdoptOptions): AdoptOptions {
		const onRelease =
			opts.onRelease && (isRpcProxy(opts.onRelease) ? this.#heldCleanup(id, opts.onRelease) : opts.onRelease);
		const sent = opts.revive;
		if (!sent) return { ...opts, onRelease };
		if (typeof sent === "function" || !sent.dropped || !isParkedReviveEntry(sent.state)) {
			throw new Error(`Subagent worker ${this.#peer.threadId} adopted ${id} without an entry of its revive table`);
		}
		this.#reviveParked = sent.reviver;
		this.#dropParked = sent.dropped;
		this.#lifecycles.add(lifecycle);
		const revive: AgentReviveState<WorkerAdoption> = {
			reviver: reviveOnWorker,
			dropped: dropOnWorker,
			state: { threadId: this.#peer.threadId, agentId: id, token: sent.state.token },
		};
		return { ...opts, revive, onRelease };
	}

	/**
	 * A release hook of `id` that a worker holds, bounded as a dispose of its sessions is: a release waits for the hook,
	 * so a worker that does not answer would hold the release, and the counts it ends, for good. This worker is kept
	 * alive meanwhile, until `wait` aborts. The hook may be held by a worker other than this one (see {@link adopted}),
	 * so the failures name none. On the bound the hook fails with {@link ReleaseCleanupOwedError}, the cleanup still
	 * owed where it runs, and that worker is kept: it may host other live sessions. A worker that exited before the
	 * hook finished leaves the cleanup owed too, and the closed link names it.
	 */
	#heldCleanup(id: string, onRelease: NonNullable<AdoptOptions["onRelease"]>): AdoptOptions["onRelease"] {
		return async wait => {
			const timeoutMs = remoteDisposeTimeout();
			try {
				await withTimeout(
					holdingWorker(this.#peer, () => onRelease(wait), wait),
					timeoutMs,
					new ReleaseCleanupOwedError(
						`The release cleanup of ${id} did not finish within ${timeoutMs}ms; the worker that holds it still owes it`,
					),
				);
			} catch (error) {
				if (!(error instanceof RpcClosedError)) throw error;
				throw new ReleaseCleanupOwedError(
					`The worker that holds the release cleanup of ${id} exited before it finished; that cleanup is still owed: ${error.message}`,
				);
			}
		};
	}

	/** Revive `expected` on this worker, holding it while main waits for its reply. */
	async revive(expected: AgentRef, adoption: WorkerAdoption, wait?: AbortSignal): Promise<AgentSessionHandle> {
		const revive = this.#reviveParked;
		if (!revive) throw new WarmReviveInputsMissingError(`Subagent worker ${this.#peer.threadId} parked no agent`);
		return holdingWorker(this.#peer, () => revive(expected, adoption, wait), wait);
	}

	/** Tell the worker its revive table entry `adoption` names is no longer adopted. */
	dropParked(adoption: WorkerAdoption): void {
		const drop = this.#dropParked;
		if (!drop) return;
		Promise.resolve(drop(adoption)).catch(error => {
			logger.debug("Dropping a worker's revive table entry failed", { error: String(error) });
		});
	}

	/**
	 * Reserve `id` in `registry` for a launch on this worker (see {@link AgentRegistry.reserveLaunch}); a new
	 * reservation is kept here until the worker releases it or exits. A confirmation of a token another thread holds
	 * records nothing here: that reservation stays its holder's.
	 */
	reserveLaunch(registry: AgentRegistry, id: string, token?: string): string | undefined {
		const reserved = registry.reserveLaunch(id, token);
		if (reserved !== undefined && token === undefined) this.#launches.set(id, { registry, token: reserved });
		return reserved;
	}

	/** Release this worker's launch reservation of `id` when `token` holds it. */
	releaseLaunch(registry: AgentRegistry, id: string, token: string): void {
		registry.releaseLaunch(id, token);
		if (this.#launches.get(id)?.token === token) this.#launches.delete(id);
	}

	/** The worker died: see the module doc for the ordering. */
	exit(reason: string): void {
		this.exited.abort(new Error(`Subagent worker ${this.#peer.threadId} exited: ${reason}`));
		for (const stop of [...this.#subscriptions]) {
			try {
				stop();
			} catch (error) {
				logger.debug("Dropping a dead worker's subscription failed", { error: String(error) });
			}
		}
		const threadId = this.#peer.threadId;
		for (const lifecycle of this.#lifecycles) {
			lifecycle.forgetRevivers(reviveOnWorker, adoption => adoption.threadId === threadId);
		}
		for (const [id, launch] of this.#launches) launch.registry.releaseLaunch(id, launch.token);
		this.#launches.clear();
		const registry = AgentRegistry.global();
		const mainLifecycle = AgentLifecycleManager.global();
		const ended = this.#peer.ended;
		// Read now, before any ref below turns parked, and again once the thread has ended, when no write of it can
		// still set a word: registered before the parks below, so it runs before a revive that waits for that end. Each
		// word goes only on the ref its mirror was attached to, while that ref is still registered.
		const unsettled = [...this.#unsettled.values()];
		this.#unsettled.clear();
		const recordUnsaved = (): void => {
			const failure = `Subagent worker ${threadId} ${UNSAVED_CHANGE_LOST}`;
			for (const { session: mirror, owner } of unsettled) {
				if (!owner || !mirror.holdsUnsavedChange) continue;
				const { registry: held, ref } = owner;
				if (held.get(ref.id) !== ref || (ref.session !== null && ref.session !== mirror)) continue;
				if (ref.parkError === failure) continue;
				held.setParkError(ref.id, failure, ref);
				logger.error("Subagent worker exited with a change of its session not confirmed written", {
					id: ref.id,
					error: failure,
					reason,
				});
			}
		};
		recordUnsaved();
		void ended?.then(recordUnsaved);
		for (const ref of registry.list()) {
			const session = ref.session;
			if (!(session instanceof RemoteAgentSession) || session.home !== this.#peer.threadId) continue;
			// The thread holds the agent's journal until it has stopped; a revive waits for that. Held
			// before the ref turns parked, so even a listener that revives at that change waits.
			if (ended && ref.sessionFile && mainLifecycle instanceof AgentLifecycleManager) {
				mainLifecycle.parkUntil(ref, ended, `Subagent worker ${threadId}`, session.sessionManager.getSessionId());
			}
			registry.detachSession(ref.id, ref);
			if (ref.status !== "aborted") registry.setStatus(ref.id, ref.sessionFile ? "parked" : "aborted", ref);
		}
		// Every journal the worker held is free once the thread has stopped, also
		// one it took and never reported: the main thread's roster is old then.
		const rosterOld = () => noteRemoteWriterChange(registry);
		if (ended) void ended.then(rosterOld, rosterOld);
		else rosterOld();
		const why = `worker ${this.#peer.threadId} exited: ${reason}`;
		for (const key of [...this.#open.keys()]) this.closed(key, why, true);
		for (const closing of this.#closing.values()) {
			closing.session.close(why, true);
			closing.release();
		}
		this.#closing.clear();
	}
}

/** Publisher notifications for this worker's sessions, and peer reads/commands main routes to a session's home. */
function serveBridge(): RpcServe<MainSessionBridge, SessionBridgeProtocol> {
	return {
		opened: (bridge, opened) => bridge.opened(opened),
		patch: (bridge, key, patch) => bridge.session(key)?.applyPatch(patch),
		messages: (bridge, key, delta) => bridge.session(key)?.applyMessages(delta),
		event: (bridge, key, event) => bridge.session(key)?.applyEvent(event),
		runState: (bridge, key, state) => bridge.session(key)?.applyRunState(state),
		view: (bridge, key, state, entries) => bridge.session(key)?.applyView(state, entries),
		viewPatch: (bridge, key, patch) => bridge.session(key)?.applyViewPatch(patch),
		claimQueued: (bridge, key, ids) => bridge.session(key)?.claimQueued(ids) ?? [],
		entries: (bridge, key, delta) => bridge.session(key)?.applyEntries(delta),
		closed: (bridge, key) => bridge.closed(key),
		disposed: (bridge, key, error) => bridge.disposed(key, error),
		read: (_bridge, session, fields) => readSessionFields(session, fields),
		readMessages: (_bridge, session) => toWireData(session.messages),
		hasQueuedIrcFrom: (_bridge, session, from) => session.hasQueuedIrcFrom(from),
		subscribe: (bridge, session, listener) =>
			bridge.forward(listener, forward => session.subscribe(event => forward(toWireData(event)))),
		subscribeRunState: (bridge, session, listener) =>
			bridge.forward(listener, forward => session.subscribeRunState(forward)),
		prompt: (_bridge, session, text, options) => session.prompt(text, options),
		steer: (_bridge, session, text, images, options) => session.steer(text, images, options),
		removeQueuedMessage: (_bridge, session, target, queue) => session.removeQueuedMessage(target, queue),
		abort: (_bridge, session, options) => session.abort(options),
		dispose: (_bridge, session, options) => session.dispose(options),
		deliverIrcMessage: (_bridge, session, msg) => session.deliverIrcMessage(msg),
		waitForIrcReplies: (_bridge, session) => session.waitForIrcReplies(),
		setWorkPoolYieldItems: (_bridge, session, items) => session.setWorkPoolYieldItems(items),
		emitIrcRelayObservation: (_bridge, session, record) => session.emitIrcRelayObservation(record),
	};
}

/**
 * A worker agent's transcript is always a file: a worker run is given no
 * session storage (integrations.ts drops it) and any other storage stays on
 * main (subagent-worker.ts). No storage instance crosses the RPC, so main
 * records file storage for every ref a worker registers or reuses; a kill of
 * that agent then writes its tombstone as file storage does, whatever main's
 * own default is.
 */
const workerTranscriptStorage = new FileSessionStorage();

/** The registration a worker asked for, naming the storage its transcript is in. */
export function workerRegistration(input: RegisterInput): RegisterInput {
	return { ...input, storage: workerTranscriptStorage };
}

/** Main's side of the worker registry proxy; exported for tests. */
export function serveRegistry(bridge: MainSessionBridge): RpcServe<AgentRegistry, AgentRegistryProtocol> {
	return {
		register: (registry, input) => registry.register(workerRegistration(input)),
		registerIfAvailable: (registry, input, expected) =>
			registry.registerIfAvailable(workerRegistration(input), expected),
		reopen: (registry, id, expected) => registry.reopen(id, expected),
		reserveLaunch: (registry, id, token) => bridge.reserveLaunch(registry, id, token),
		releaseLaunch: (registry, id, token) => bridge.releaseLaunch(registry, id, token),
		setHistory: (registry, id, history, expectedSessionFile) => registry.setHistory(id, history, expectedSessionFile),
		setStatus: (registry, id, status, expected) => registry.setStatus(id, status, expected),
		markResultAccepted: (registry, id, expected, responseAt) => registry.markResultAccepted(id, expected, responseAt),
		markRunEnded: (registry, id, expected) => registry.markRunEnded(id, expected),
		startRun: (registry, id, expected) => registry.startRun(id, expected),
		setParkError: (registry, id, error, expected) => registry.setParkError(id, error, expected),
		staleAcceptedRuns: registry => registry.staleAcceptedRuns(),
		setActivity: (registry, id, activity) => registry.setActivity(id, activity),
		attachSession: (registry, id, session, sessionFile, expected) => {
			const attached = registry.attachSession(id, session, sessionFile, expected);
			if (attached) bridge.attached(registry, id, session);
			return attached;
		},
		detachSession: (registry, id, expected) => registry.detachSession(id, expected),
		unregister: (registry, id, expected) => registry.unregister(id, expected),
		bindLiveName: (registry, name, targetId, sessionFile) => registry.bindLiveName(name, targetId, sessionFile),
		relocateTranscripts: (registry, fromDir, toDir) => registry.relocateTranscripts(fromDir, toDir),
		get: (registry, id) => registry.get(id),
		list: registry => registry.list(),
		listVisibleTo: (registry, id) => registry.listVisibleTo(id),
		isRunning: (registry, ref) => registry.isRunning(ref),
		subscribe: (registry, listener: RegistryListener) =>
			bridge.forward(listener, forward => registry.onChange(forward)),
		awaitsHold: (registry, waiter, awaited, options) => bridge.track(registry.awaits.hold(waiter, awaited, options)),
		awaitsBlocksOn: (registry, agent, target, sentAt) => registry.awaits.blocksOn(agent, target, sentAt),
		awaitsSubscribe: (registry, listener) => bridge.forward(listener, forward => registry.awaits.onChange(forward)),
		// A worker's transcripts are files: main reads its roster calls through
		// the storage it records for every ref a worker registers.
		rosterEnsure: (registry, sessionFileHint, verifyDirectories) =>
			ensurePersistedRoster(registry, sessionFileHint, workerTranscriptStorage, verifyDirectories),
		rosterLookupMark: registry => rosterLookupMark(registry),
		rosterLookupWait: (registry, scope, mark, waitMs) =>
			rosterLookupWait(registry, { ...scope, storage: workerTranscriptStorage }, mark, waitMs),
		rosterSettledRevision: (registry, rootSessionFile, verifyDirectories) =>
			settledRosterRevision(registry, rootSessionFile, verifyDirectories ? workerTranscriptStorage : undefined),
		rosterRestorePending: (registry, rootSessionFile, id) => rosterRestorePending(registry, rootSessionFile, id),
		rosterWriterChanged: (registry, before, after) => noteRemoteWriterChange(registry, before, after),
	};
}

function serveLifecycle(bridge: MainSessionBridge): RpcServe<AgentLifecycleManager, AgentLifecycleProtocol> {
	return {
		adopt: (lifecycle, id, opts, expected) => lifecycle.adopt(id, bridge.adopted(lifecycle, id, opts), expected),
		has: (lifecycle, id, expected) => lifecycle.has(id, expected),
		reclaimDeadCorpse: (lifecycle, id, expected) => lifecycle.reclaimDeadCorpse(id, expected),
		manages: (lifecycle, registry) => lifecycle.manages(registry),
		isParking: (lifecycle, id, expected) => lifecycle.isParking(id, expected),
		isReleasing: (lifecycle, id) => lifecycle.isReleasing(id),
		whenReleased: (lifecycle, id) => lifecycle.whenReleased(id),
		park: (lifecycle, id) => lifecycle.park(id),
		ensureLive: (lifecycle, id, coldRevive) => lifecycle.ensureLive(id, coldRevive),
		ensureLiveTarget: (lifecycle, id, coldRevive) => lifecycle.ensureLiveTarget(id, coldRevive),
		release: (lifecycle, id, expected, options) => lifecycle.release(id, expected, options),
		releaseUnder: (lifecycle, ancestorId, options) => lifecycle.releaseUnder(ancestorId, options),
	};
}

function serveBus(bridge: MainSessionBridge): RpcServe<IrcBus, IrcBusProtocol> {
	return {
		send: (bus, msg, signal) => bus.send(msg, signal ? AbortSignal.any([signal, bridge.exited.signal]) : undefined),
		sentSince: (bus, from, to, sinceTs) => bus.sentSince(from, to, sinceTs),
		unansweredSends: (bus, from, sinceTs) => bus.unansweredSends(from, sinceTs),
		trackQueuedSend: (bus, from, targets, settled, options) => bus.trackQueuedSend(from, targets, settled, options),
		pendingReplyDeliveries: (bus, from, to, sinceTs) => bus.pendingReplyDeliveries(from, to, sinceTs),
		onQueuedSendSettled: (bus, to, listener) =>
			bridge.forward(listener, forward => bus.onQueuedSendSettled(to, forward)),
		// A wait parked by a dead worker must not swallow the next message for its agent.
		wait: (bus, agentId, filter, timeoutMs, signal, options) =>
			bus.wait(
				agentId,
				filter,
				timeoutMs,
				signal ? AbortSignal.any([signal, bridge.exited.signal]) : bridge.exited.signal,
				options,
			),
		take: (bus, agentId, from) => bus.take(agentId, from),
		unreadCount: (bus, agentId) => bus.unreadCount(agentId),
		recordReply: (bus, from, to) => bus.recordReply(from, to),
		forgetAgent: (bus, agentId) => bus.forgetAgent(agentId),
		// A hold a dead worker took must not keep its agent's marks for the rest of the session.
		holdSentMarks: (bus, agentId) => bridge.track(bus.holdSentMarks(agentId)),
	};
}

const bridges = new Map<WorkerPeer["threadId"], MainSessionBridge>();

function installMain(peer: WorkerPeer): void {
	registerSessionErrors();
	const bridge = new MainSessionBridge(peer);
	bridges.set(peer.threadId, bridge);
	const { link } = peer;
	// A worker's guard failure whose owner there ended goes to main's sink: the TUI's error display, RPC's notice.
	link.handle("reportHistoryFailure", (work, error) => reportOrphanedHistoryFailure(work, error));
	link.exportClass(
		AGENT_SESSION_BRIDGE_KIND,
		(value): value is MainSessionBridge => value instanceof MainSessionBridge,
		serveBridge(),
	);
	link.exportClass(
		AGENT_REGISTRY_KIND,
		(value): value is AgentRegistry => value instanceof AgentRegistry,
		serveRegistry(bridge),
	);
	link.exportClass(
		AGENT_LIFECYCLE_KIND,
		(value): value is AgentLifecycleManager => value instanceof AgentLifecycleManager,
		serveLifecycle(bridge),
	);
	link.exportClass(IRC_BUS_KIND, (value): value is IrcBus => value instanceof IrcBus, serveBus(bridge));
	link.importClass<SessionHostClient, SessionHostProtocol>(
		AGENT_SESSION_HOST_KIND,
		remote => new SessionHostClient(remote),
	);
}

function mainGlobals(peer: WorkerPeer): AgentsThreadGlobals {
	const bridge = bridges.get(peer.threadId);
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	const bus = IrcBus.global();
	if (!bridge) throw new Error(`No agent session bridge for ${peer.threadId}`);
	if (
		!(registry instanceof AgentRegistry) ||
		!(lifecycle instanceof AgentLifecycleManager) ||
		!(bus instanceof IrcBus)
	) {
		throw new Error("Agent singletons must be main-thread instances to bridge them into a worker");
	}
	return { registry, lifecycle, bus, bridge };
}

function onWorkerExit(peer: WorkerPeer, reason: string): void {
	const bridge = bridges.get(peer.threadId);
	bridges.delete(peer.threadId);
	bridge?.exit(reason);
}

/** The mirrors worker `threadId`'s exit would read the words of now; for tests. */
export function unsettledSessionsForTests(threadId: WorkerPeer["threadId"]): RemoteAgentSession[] {
	return bridges.get(threadId)?.unsettledForTests() ?? [];
}

// ─────────────────────────────────────────────────────────────────────────────
// Worker side
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A worker's sink for orphaned guard failures: each goes to main's sink through `send`. A failure `send` cannot
 * deliver (main gone, the link closed) is written to the worker's stderr, which lands under main's TUI.
 */
export function workerHistoryFailureSink(
	send: (work: string, error: HistoryGuardFailure) => Promise<unknown>,
): HistoryFailureSink {
	return (work, error) => {
		send(work, error).catch((sendError: unknown) => {
			logger.warn("Sending a history-guard failure to the main thread failed", {
				work,
				error: error.message,
				sendError: String(sendError),
			});
			process.stderr.write(`${work} failed: ${error.message}\n`);
		});
	};
}

function installWorker(link: WorkerThreadLink): void {
	registerSessionErrors();
	// A worker's stderr lands under main's TUI, so the worker's sink hands each failure to main's. On the main thread
	// (links within one thread) the process's sink is main's own already.
	if (!isMainThread) {
		setOrphanedHistoryFailureSink(
			workerHistoryFailureSink((work, error) => link.call("reportHistoryFailure", work, error)),
		);
	}
	link.importClass<RemoteAgentRegistry, AgentRegistryProtocol>(
		AGENT_REGISTRY_KIND,
		remote => new RemoteAgentRegistry(remote),
	);
	link.importClass<RemoteAgentLifecycle, AgentLifecycleProtocol>(
		AGENT_LIFECYCLE_KIND,
		remote => new RemoteAgentLifecycle(remote),
	);
	link.importClass<RemoteIrcBus, IrcBusProtocol>(IRC_BUS_KIND, remote => new RemoteIrcBus(remote));
	link.importClass<SessionBridgeClient, SessionBridgeProtocol>(
		AGENT_SESSION_BRIDGE_KIND,
		remote => new SessionBridgeClient(remote),
	);
	link.exportClass<SessionPublisher, SessionHostProtocol>(
		AGENT_SESSION_HOST_KIND,
		(value): value is SessionPublisher => value instanceof SessionPublisher,
		SESSION_HOST_SERVE,
	);
}

interface WorkerAgentsGlobals {
	readonly registry: RemoteAgentRegistry;
	readonly lifecycle: RemoteAgentLifecycle;
	readonly bus: RemoteIrcBus;
	readonly bridge: SessionBridgeClient;
}

function isWorkerGlobals(value: unknown): value is WorkerAgentsGlobals {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "registry") instanceof RemoteAgentRegistry &&
		Reflect.get(value, "lifecycle") instanceof RemoteAgentLifecycle &&
		Reflect.get(value, "bus") instanceof RemoteIrcBus &&
		Reflect.get(value, "bridge") instanceof SessionBridgeClient
	);
}

let stopPublishing: (() => void) | undefined;

function bootWorker(globals: unknown): void {
	if (!isWorkerGlobals(globals)) throw new Error("Malformed agents thread globals");
	AgentRegistry.installGlobal(globals.registry);
	AgentLifecycleManager.installGlobal(globals.lifecycle);
	IrcBus.installGlobal(globals.bus);
	installPeerBridge(globals.bridge);
	stopPublishing?.();
	const bridge = globals.bridge;
	stopPublishing = onLocalSessionRegistered(session => {
		new SessionPublisher(session, bridge);
	});
}

/** Registry, awaits, lifecycle, IRC bus, and agent-session bridging; see the module doc. */
export const agentsThreadService: ThreadService = {
	name: "agents",
	installMain,
	globals: mainGlobals,
	onWorkerExit,
	installWorker,
	boot: bootWorker,
};
