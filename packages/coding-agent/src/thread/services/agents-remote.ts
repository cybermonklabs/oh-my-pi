/**
 * Worker-side proxies of the main-owned agent singletons, installed with
 * `installGlobal` at worker boot (see `./agents`).
 *
 * The APIs are synchronous wherever the main classes are, so those calls are
 * `callSync` round trips; async APIs use `call`, and results nobody reads
 * (`setActivity`, `recordReply`, `adopt`) are ordered notifications. Change
 * listeners share one main-side forwarding subscription per proxy, which is
 * dropped once the last local listener unsubscribes; events arrive
 * asynchronously after the main-side change.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentAwaitsApi } from "../../registry/agent-awaits";
import type { AgentLifecycleApi, PersistedSubagentReviverFactory } from "../../registry/agent-lifecycle";
import type { AgentRegistryApi, RegistryEvent, RegistryListener } from "../../registry/agent-registry";
import type { IrcBusApi } from "../../irc/bus";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import { type RemoteObject, remoteClass } from "../rpc";
import type { AgentLifecycleProtocol, AgentRegistryProtocol, IrcBusProtocol } from "./agents-protocol";
import { openedOnMain } from "./support";

/** Local listeners fed by one lazily opened remote subscription. */
class ForwardedListeners<A extends unknown[]> {
	readonly #listeners = new Set<(...args: A) => void>();
	readonly #open: (forward: (...args: A) => void) => () => void;
	readonly #label: string;
	#close: (() => void) | undefined;

	constructor(label: string, open: (forward: (...args: A) => void) => () => void) {
		this.#label = label;
		this.#open = open;
	}

	add(listener: (...args: A) => void): () => void {
		this.#listeners.add(listener);
		try {
			this.#close ??= this.#open((...args) => this.#emit(args));
		} catch (error) {
			// A failed add returns no unsubscribe, so nothing else could remove the listener: it would stay for the
			// thread's life and hear every event once a later add opens the subscription.
			this.#listeners.delete(listener);
			throw error;
		}
		return () => {
			if (!this.#listeners.delete(listener) || this.#listeners.size > 0) return;
			const close = this.#close;
			this.#close = undefined;
			close?.();
		};
	}

	#emit(args: A): void {
		// oxlint-disable-next-line unicorn/no-useless-spread -- snapshot: the loop body may add or remove listeners
		for (const listener of [...this.#listeners]) {
			try {
				listener(...args);
			} catch (error) {
				logger.debug("Forwarded listener threw", { source: this.#label, error: String(error) });
			}
		}
	}
}

/** Worker proxy of main's agent awaits table. */
export class RemoteAgentAwaits
	extends remoteClass<AgentRegistryProtocol>()({
		hold: ["callSync", "awaitsHold"],
		blocksOn: ["callSync", "awaitsBlocksOn"],
		blockedVia: ["callSync", "awaitsBlockedVia"],
		waitersOn: ["callSync", "awaitsWaitersOn"],
		// The same protocol methods in `call` mode: a `wait` on a worker awaits main instead of parking on it.
		holdAsync: ["call", "awaitsHold"],
		blocksOnAsync: ["call", "awaitsBlocksOn"],
		blockedViaAsync: ["call", "awaitsBlockedVia"],
	})
	implements AgentAwaitsApi
{
	readonly #listeners: ForwardedListeners<[]>;

	constructor(remote: RemoteObject<AgentRegistryProtocol>) {
		super(remote);
		// Opened by an awaited call main serves before any later frame of this worker.
		this.#listeners = new ForwardedListeners("agent-awaits", forward =>
			openedOnMain("agent-awaits", remote.call("awaitsSubscribe", forward)),
		);
	}

	onChange(listener: () => void): () => void {
		return this.#listeners.add(listener);
	}
}

/** Worker proxy of main's {@link AgentRegistryApi}. */
export class RemoteAgentRegistry
	extends remoteClass<AgentRegistryProtocol>()({
		register: "callSync",
		registerIfAvailable: "callSync",
		reopen: "callSync",
		reserveLaunch: "callSync",
		releaseLaunch: "callSync",
		setHistory: "callSync",
		adoptProjectPaths: "callSync",
		setStatus: "callSync",
		markResultAccepted: "callSync",
		staleAcceptedRuns: "callSync",
		setActivity: "notify",
		attachSession: "callSync",
		detachSession: "callSync",
		unregister: "callSync",
		get: "callSync",
		list: "callSync",
		listVisibleTo: "callSync",
		isRunning: "callSync",
		// The same protocol methods in `call` mode: the worker awaits main's answer instead of parking on it.
		getAsync: ["call", "get"],
		setStatusAsync: ["call", "setStatus"],
		markResultAcceptedAsync: ["call", "markResultAccepted"],
		setHistoryAsync: ["call", "setHistory"],
		releaseLaunchAsync: ["call", "releaseLaunch"],
		detachSessionAsync: ["call", "detachSession"],
		unregisterAsync: ["call", "unregister"],
		/** Main's `stalledWaiters(registry, agentId)` over its registry and IRC bus, awaited. */
		stalledWaitersAsync: ["call", "stalledWaiters"],
		// Reads of a `wait` or a `proc://` read or kill on a worker.
		listAsync: ["call", "list"],
		staleAcceptedRunsAsync: ["call", "staleAcceptedRuns"],
		isRunningAsync: ["call", "isRunning"],
	})
	implements AgentRegistryApi
{
	readonly awaits: RemoteAgentAwaits;
	readonly #remote: RemoteObject<AgentRegistryProtocol>;
	readonly #listeners: ForwardedListeners<[RegistryEvent]>;

	constructor(remote: RemoteObject<AgentRegistryProtocol>) {
		super(remote);
		this.#remote = remote;
		this.awaits = new RemoteAgentAwaits(remote);
		// Opened by an awaited call main serves before any later frame of this worker.
		this.#listeners = new ForwardedListeners("agent-registry", forward =>
			openedOnMain("agent-registry", remote.call("subscribe", forward)),
		);
	}

	/** Subscribes on the session's own thread view and reports each transition to main in order. */
	syncSessionStatus(id: string, session: AgentSessionHandle): () => void {
		return session.subscribeRunState(status => {
			this.#remote.notify("setStatus", id, status, session);
		});
	}

	onChange(listener: RegistryListener): () => void {
		return this.#listeners.add(listener);
	}
}

/** Worker proxy of main's {@link AgentLifecycleApi}; the reviver factory and teardown are main-only. */
export class RemoteAgentLifecycle
	extends remoteClass<AgentLifecycleProtocol>()({
		adopt: "notify",
		has: "callSync",
		reclaimDeadCorpse: "call",
		isParking: "callSync",
		isReleasing: "callSync",
		whenReleased: "call",
		park: "call",
		ensureLive: "call",
		release: "call",
		releaseDescendants: "call",
	})
	implements AgentLifecycleApi
{
	readonly #remote: RemoteObject<AgentLifecycleProtocol>;

	constructor(remote: RemoteObject<AgentLifecycleProtocol>) {
		super(remote);
		this.#remote = remote;
	}

	setPersistedSubagentReviverFactory(_factory: PersistedSubagentReviverFactory, _idleTtlMs: () => number): void {
		throw new Error("The persisted subagent reviver factory is owned by the main thread");
	}

	/** Identity across the link: only main's registry (this worker's proxy of it) is managed. */
	manages(registry: AgentRegistryApi): boolean {
		return registry instanceof RemoteAgentRegistry && this.#remote.callSync("manages", registry);
	}

	dispose(_deadlineAt?: number): Promise<void> {
		return Promise.reject(new Error("The agent lifecycle is torn down by the main thread"));
	}
}

/** Worker proxy of main's {@link IrcBusApi}. */
export class RemoteIrcBus
	extends remoteClass<IrcBusProtocol>()({
		send: "call",
		sendNotice: "call",
		sentSince: "callSync",
		sentSinceAsync: ["call", "sentSince"],
		unansweredSends: "callSync",
		unansweredSendsAsync: ["call", "unansweredSends"],
		lastMessageAt: "callSync",
		lastMessageAtAsync: ["call", "lastMessageAt"],
		wait: "call",
		take: "callSync",
		takeAsync: ["call", "take"],
		park: "callSync",
		unreadCount: "callSync",
		recordReply: "notify",
		holdUntil: "notify",
		attachReceiver: "callSync",
		hasReceiver: "callSync",
		handToReceiver: "call",
	})
	implements IrcBusApi {}
