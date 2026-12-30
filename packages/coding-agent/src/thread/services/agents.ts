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
 *   and retains the worker while an open session or a pending command needs it), and
 *   the worker's peer handles read and command sessions homed elsewhere through it.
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
 *   with an error naming the worker. The thread
 *   holds each such agent's journal until it has stopped, so the lifecycle
 *   holds a ref with a session file as a park in flight until then
 *   (`AgentLifecycleManager.parkUntil`), and a revive waits for it.
 *
 * Worker side: proxies installed with `installGlobal`, the bridge handed to
 * peer handles, and a `SessionPublisher` for every session constructed here.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { ReportCustody } from "../../async/job-manager";
import { IrcBus } from "../../irc/bus";
import {
	type AdoptOptions,
	AgentLifecycleManager,
	type AgentReviveState,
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
import { FileSessionStorage } from "../../session/session-storage";
import type { WorkerThreadLink } from "../protocol";
import { installPeerBridge } from "../peer-agent-session";
import { RemoteAgentSession, SessionHostClient } from "../remote-agent-session";
import { isRpcProxy, registerRpcError, type RpcServe } from "../rpc";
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
}

// ─────────────────────────────────────────────────────────────────────────────
// Main side
// ─────────────────────────────────────────────────────────────────────────────

interface OpenSession {
	readonly session: RemoteAgentSession;
	readonly release: () => void;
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
			retainHome: this.#peer.retain?.bind(this.#peer),
		});
		holdRemoteSession(opened.key, session);
		this.#open.set(opened.key, { session, release: this.#peer.retain?.() ?? (() => {}) });
		if (opened.agentId !== undefined) ownWorkerToolScope(this.#peer.link, opened.state.sessionId, opened.agentId);
	}

	/**
	 * A publisher closed its session (dispose began). A dispose main has in flight holds the worker on its own,
	 * through the command's hold, until its reply arrives with the run's final usage or the lifecycle's teardown
	 * deadline drops it.
	 */
	closed(key: string, reason = "disposed"): void {
		const open = this.#open.get(key);
		if (!open) return;
		this.#open.delete(key);
		releaseRemoteSession(key);
		open.session.close(reason);
		open.release();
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
	 * dropped by {@link dropOnWorker}. A release hook that runs on this worker keeps it alive while main waits.
	 */
	adopted(lifecycle: AgentLifecycleManager, id: string, opts: AdoptOptions): AdoptOptions {
		const peer = this.#peer;
		const onRelease = opts.onRelease;
		const held =
			onRelease && isRpcProxy(onRelease)
				? { ...opts, onRelease: (wait?: AbortSignal) => holdingWorker(peer, () => onRelease(wait), wait) }
				: opts;
		const sent = held.revive;
		if (!sent) return held;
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
		return { ...held, revive };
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
		for (const ref of registry.list()) {
			const session = ref.session;
			if (!(session instanceof RemoteAgentSession) || session.home !== this.#peer.threadId) continue;
			// The thread holds the agent's journal until it has stopped; a revive waits for that. Held
			// before the ref turns parked, so even a listener that revives at that change waits.
			if (ended && ref.sessionFile && mainLifecycle instanceof AgentLifecycleManager) {
				mainLifecycle.parkUntil(ref.id, ref, ended);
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
		for (const key of [...this.#open.keys()]) this.closed(key, why);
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
		waitForIrcAdmission: (_bridge, session) => session.waitForIrcAdmission(),
		holdsEntry: async (_bridge, session, entryId) =>
			session.holdsEntry?.(entryId) ?? (await session.readHoldsEntry?.(entryId)) ?? true,
		holdIrcMessages: (_bridge, session, messages, conversation) => session.holdIrcMessages(messages, conversation),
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
		staleAcceptedRuns: registry => registry.staleAcceptedRuns(),
		setActivity: (registry, id, activity) => registry.setActivity(id, activity),
		attachSession: (registry, id, session, sessionFile, expected, messages) => {
			// The worker session's messages and its path land in one step: no main reader runs between them.
			if (messages && session instanceof RemoteAgentSession) session.applyMessages(messages);
			return registry.attachSession(id, session, sessionFile, expected);
		},
		detachSession: (registry, id, expected) => registry.detachSession(id, expected),
		settleRunCost: (registry, id, cost, expected) => registry.settleRunCost(id, cost, expected),
		unregister: (registry, id, expected) => registry.unregister(id, expected),
		bindLiveName: (registry, name, targetId, sessionFile) => registry.bindLiveName(name, targetId, sessionFile),
		get: (registry, id) => registry.get(id),
		list: registry => registry.list(),
		listVisibleTo: (registry, id) => registry.listVisibleTo(id),
		isRunning: (registry, ref) => registry.isRunning(ref),
		readSnapshot: (registry, query) => registry.readSnapshot(query),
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
		ensureLiveTarget: (lifecycle, id, coldRevive, options) => lifecycle.ensureLiveTarget(id, coldRevive, options),
		release: (lifecycle, id, expected, options) => lifecycle.release(id, expected, options),
		releaseUnder: (lifecycle, ancestorId, options) => lifecycle.releaseUnder(ancestorId, options),
	};
}

function serveBus(bridge: MainSessionBridge): RpcServe<IrcBus, IrcBusProtocol> {
	return {
		// A kept message's fate goes back to the sending worker; a worker that died meanwhile is told nothing. A fate the
		// worker gave as a function of main (a report claim's `rowThreadFate`, its `ReportCustody`) crosses back as that
		// function and runs here, also after the worker is gone. Main counts each such copy in its custody and settles
		// the claim from the receipt too, before the bus returns it: a delivered copy reached the owner, and a failed one
		// the bus did not keep is lost once the worker is gone. A copy of a report whose claim settled is not sent.
		send: async (bus, msg, signal, onKept) => {
			const custody = ReportCustody.of(onKept);
			if (custody?.ended) {
				return { to: msg.to, outcome: "failed", error: "The report's claim settled before this copy was sent." };
			}
			custody?.sending();
			try {
				return await bus.send(
					msg,
					signal ? AbortSignal.any([signal, bridge.exited.signal]) : undefined,
					onKept &&
						(read => {
							Promise.resolve(onKept(read)).catch(() => undefined);
						}),
					custody && (receipt => custody.received(receipt)),
				);
			} catch (error) {
				custody?.received(undefined);
				throw error;
			}
		},
		sentSince: (bus, from, to, sinceTs, toInstance) => bus.sentSince(from, to, sinceTs, toInstance),
		sentRunsSince: (bus, from, to, sinceTs, sessionKey, toInstance) =>
			bus.sentRunsSince(from, to, sinceTs, sessionKey, toInstance),
		answered: (bus, from, message) => bus.answered(from, message),
		unansweredSends: (bus, from, sinceTs, fromInstance) => bus.unansweredSends(from, sinceTs, fromInstance),
		trackQueuedSend: (bus, from, targets, settled, options) => bus.trackQueuedSend(from, targets, settled, options),
		pendingReplyDeliveries: (bus, from, to, sinceTs) => bus.pendingReplyDeliveries(from, to, sinceTs),
		repliesSince: (bus, from, to, sinceTs, sessionKey, toInstance) =>
			bus.repliesSince(from, to, sinceTs, sessionKey, toInstance),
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
		take: (bus, agentId, from, instanceId) => bus.take(agentId, from, instanceId),
		retract: (bus, agentId, from, bodyIncludes) => bus.retract(agentId, from, bodyIncludes),
		unreadCount: (bus, agentId) => bus.unreadCount(agentId),
		recordReply: (bus, from, to, toInstance) => bus.recordReply(from, to, toInstance),
		forgetAgent: (bus, agentId) => bus.forgetAgent(agentId),
		// A hold a dead worker took must not keep its agent's marks for the rest of the session.
		holdSentMarks: (bus, agentId) => bridge.track(bus.holdSentMarks(agentId)),
		holdUndelivered: (bus, to, messages, stop) => bus.holdUndelivered(to, messages, stop),
		deliverHeld: (bus, to) => bus.deliverHeld(to),
		heldEpoch: bus => bus.heldEpoch(),
	};
}

const bridges = new Map<WorkerPeer["threadId"], MainSessionBridge>();

function installMain(peer: WorkerPeer): void {
	registerSessionErrors();
	const bridge = new MainSessionBridge(peer);
	bridges.set(peer.threadId, bridge);
	const { link } = peer;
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

// ─────────────────────────────────────────────────────────────────────────────
// Worker side
// ─────────────────────────────────────────────────────────────────────────────

function installWorker(link: WorkerThreadLink): void {
	registerSessionErrors();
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
