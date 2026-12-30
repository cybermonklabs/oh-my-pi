/**
 * Worker-side proxies of the main-owned agent singletons, installed with
 * `installGlobal` at worker boot (see `./agents`).
 *
 * The APIs are synchronous wherever the main classes are, so those calls are
 * `callSync` round trips; async APIs use `call`, and results nobody reads
 * (`setActivity`, `recordReply`, `forgetAgent`, `adopt`) are ordered
 * notifications. Change listeners share one main-side forwarding
 * subscription per proxy, which is dropped once the last local listener
 * unsubscribes; events arrive asynchronously after the main-side change.
 *
 * A subagent this thread parks keeps its revive state in this thread's
 * token-keyed revive table. Main holds only the entry's plain-data identity
 * and uses shared functions to revive it or drop it.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentAwaitsApi } from "../../registry/agent-awaits";
import {
	type AdoptedReviver,
	type AdoptOptions,
	type AgentLifecycleApi,
	type AgentLifecycleDisposeOptions,
	type AgentReviveState,
	type PersistedSubagentReviverFactory,
	runReviver,
	WarmReviveInputsMissingError,
} from "../../registry/agent-lifecycle";
import type {
	AgentRefExpectation,
	AgentRef,
	AgentRegistryApi,
	RegisterInput,
	RegistryEvent,
	RegistryListener,
} from "../../registry/agent-registry";
import { kPersistedRosterOwner, type PersistedRosterOwner } from "../../registry/persisted-agents";
import type { IrcBusApi } from "../../irc/bus";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import { onSessionWriterRelease } from "../../session/session-storage";
import { type RemoteObject, remoteClass } from "../rpc";
import type { AgentLifecycleProtocol, AgentRegistryProtocol, IrcBusProtocol } from "./agents-protocol";

/**
 * No storage instance crosses the RPC: none encodes (RpcEncodeError, file
 * storage included). Main's side records file storage for every ref a worker
 * registers, since a worker run is always file-backed (see serveRegistry).
 */
function withoutStorage(input: RegisterInput): RegisterInput {
	if (input.storage === undefined) return input;
	const { storage: _storage, ...wire } = input;
	return wire;
}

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
		this.#close ??= this.#open((...args) => this.#emit(args));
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
	})
	implements AgentAwaitsApi
{
	readonly #listeners: ForwardedListeners<[]>;

	constructor(remote: RemoteObject<AgentRegistryProtocol>) {
		super(remote);
		this.#listeners = new ForwardedListeners("agent-awaits", forward => remote.callSync("awaitsSubscribe", forward));
	}

	onChange(listener: () => void): () => void {
		return this.#listeners.add(listener);
	}
}

/** Worker proxy of main's {@link AgentRegistryApi}. */
export class RemoteAgentRegistry
	extends remoteClass<AgentRegistryProtocol>()({
		reopen: "callSync",
		reserveLaunch: "callSync",
		releaseLaunch: "callSync",
		setHistory: "callSync",
		adoptProjectPaths: "callSync",
		setStatus: "callSync",
		markResultAccepted: "callSync",
		markRunEnded: "callSync",
		startRun: "callSync",
		staleAcceptedRuns: "callSync",
		setActivity: "notify",
		attachSession: "callSync",
		detachSession: "callSync",
		unregister: "callSync",
		bindLiveName: "callSync",
		get: "callSync",
		list: "callSync",
		listVisibleTo: "callSync",
		isRunning: "callSync",
	})
	implements AgentRegistryApi
{
	readonly awaits: AgentAwaitsApi;
	readonly #remote: RemoteObject<AgentRegistryProtocol>;
	readonly #listeners: ForwardedListeners<[RegistryEvent]>;
	/** Stops reporting this thread's writer changes to main ({@link Symbol.dispose}). */
	readonly #stopWriterReports: () => void;
	/**
	 * Main keeps the persisted roster for every thread: a roster call here
	 * answers from main's latch, and this thread never scans the tree. Set in
	 * the constructor, so the module's load order cannot meet the key early.
	 */
	declare readonly [kPersistedRosterOwner]: PersistedRosterOwner;

	constructor(remote: RemoteObject<AgentRegistryProtocol>) {
		super(remote);
		this.#remote = remote;
		this.awaits = new RemoteAgentAwaits(remote);
		this.#listeners = new ForwardedListeners("agent-registry", forward => remote.callSync("subscribe", forward));
		this[kPersistedRosterOwner] = {
			ensure: (sessionFileHint, reuse) => remote.call("rosterEnsure", sessionFileHint, reuse),
			lookupMark: () => remote.callSync("rosterLookupMark"),
			lookupWait: (scope, mark, waitMs) => remote.call("rosterLookupWait", scope, mark, waitMs),
			settledRevision: (rootSessionFile, verify) =>
				remote.callSync("rosterSettledRevision", rootSessionFile, verify),
			restorePending: (rootSessionFile, id) => remote.callSync("rosterRestorePending", rootSessionFile, id),
		};
		// Main's roster cannot see this thread's journal leases: report each
		// writer that stops or moves, with its paths, once the lease is settled.
		this.#stopWriterReports = onSessionWriterRelease((before, after) =>
			remote.callSync("rosterWriterChanged", before, after),
		);
	}

	/** Stops reporting this thread's journal writer changes to main. */
	[Symbol.dispose](): void {
		this.#stopWriterReports();
	}
	register(input: RegisterInput): AgentRef {
		return this.#remote.callSync("register", withoutStorage(input));
	}

	registerIfAvailable(input: RegisterInput, expected: AgentRef | null): AgentRef | undefined {
		return this.#remote.callSync("registerIfAvailable", withoutStorage(input), expected);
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

/** Plain data naming one adoption's entry in this thread's revive table. */
export interface ParkedReviveEntry {
	readonly agentId: string;
	readonly token: number;
}

interface ParkedRevive {
	readonly agentId: string;
	readonly revive: AdoptedReviver;
}

/**
 * Entries are keyed by adoption token, not agent id: refusing a later adoption must leave the entry main holds.
 */
const parkedRevives = new Map<number, ParkedRevive>();
let nextParkedToken = 0;

/** Number of revive-table entries held for an agent; test seam. */
export function reviveTableEntriesForTests(id: string): number {
	let entries = 0;
	for (const parked of parkedRevives.values()) if (parked.agentId === id) entries++;
	return entries;
}

/** Revive from the named entry, or let main fall back to cold revival if it is gone. */
async function reviveParked(
	expected: AgentRef,
	entry: ParkedReviveEntry,
	wait?: AbortSignal,
): Promise<AgentSessionHandle> {
	const parked = parkedRevives.get(entry.token);
	if (parked?.agentId !== entry.agentId) {
		throw new WarmReviveInputsMissingError(`This worker keeps no revive state of ${entry.agentId}'s adoption`);
	}
	return runReviver(parked.revive, expected, wait);
}

/** Drop only the named adoption's entry. */
function dropParked(entry: ParkedReviveEntry): void {
	if (parkedRevives.get(entry.token)?.agentId === entry.agentId) parkedRevives.delete(entry.token);
}

/** Worker proxy of main's agent lifecycle; the reviver factory and teardown are main-only. */
export class RemoteAgentLifecycle
	extends remoteClass<AgentLifecycleProtocol>()({
		has: "callSync",
		reclaimDeadCorpse: "call",
		isParking: "callSync",
		isReleasing: "callSync",
		whenReleased: "call",
		park: "call",
		ensureLive: "call",
		ensureLiveTarget: "call",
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

	/** Keep revive state in the worker's table; send main only shared functions and the entry's identity. */
	adopt(id: string, opts: AdoptOptions, expected?: AgentRefExpectation): void {
		if (!opts.revive) {
			this.#remote.notify("adopt", id, opts, expected);
			return;
		}
		const token = nextParkedToken++;
		parkedRevives.set(token, { agentId: id, revive: opts.revive });
		const revive: AgentReviveState<ParkedReviveEntry> = {
			reviver: reviveParked,
			dropped: dropParked,
			state: { agentId: id, token },
		};
		this.#remote.notify("adopt", id, { ...opts, revive }, expected);
	}
	/** Identity across the link: only main's registry (this worker's proxy of it) is managed. */
	manages(registry: AgentRegistryApi): boolean {
		return registry instanceof RemoteAgentRegistry && this.#remote.callSync("manages", registry);
	}

	dispose(_options?: AgentLifecycleDisposeOptions): Promise<void> {
		return Promise.reject(new Error("The agent lifecycle is torn down by the main thread"));
	}

	/** Main's lifecycle releases the agents under `ancestorId` (a helper session hosted here that ends). */
	releaseUnder(ancestorId: string, options?: AgentLifecycleDisposeOptions): Promise<void> {
		return this.#remote.call("releaseUnder", ancestorId, options);
	}
}

/** Worker proxy of main's {@link IrcBusApi}. */
export class RemoteIrcBus
	extends remoteClass<IrcBusProtocol>()({
		send: "call",
		sentSince: "callSync",
		unansweredSends: "callSync",
		trackQueuedSend: "callSync",
		pendingReplyDeliveries: "callSync",
		onQueuedSendSettled: "callSync",
		lastMessageAt: "callSync",
		wait: "call",
		take: "callSync",
		park: "callSync",
		unreadCount: "callSync",
		recordReply: "notify",
<<<<<<< HEAD
		attachReceiver: "callSync",
		hasReceiver: "callSync",
		handToReceiver: "call",
||||||| 571236a1085b
=======
		forgetAgent: "notify",
		holdSentMarks: "callSync",
>>>>>>> 899836acd5f0
	})
	implements IrcBusApi {}
