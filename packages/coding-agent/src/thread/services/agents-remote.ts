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
 * A subagent this thread parks keeps its revive state here, in this thread's
 * one revive table, keyed by adoption token: main's adoption of it names its
 * entry as plain data, and main revives it and drops the entry through two
 * module-level functions (see `RemoteAgentLifecycle.adopt`).
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentAwaitsApi } from "../../registry/agent-awaits";
import {
	type AdoptedReviver,
	type AdoptOptions,
	type AgentLifecycleApi,
	type AgentReviveState,
	type PersistedSubagentReviverFactory,
	runReviver,
	WarmReviveInputsMissingError,
} from "../../registry/agent-lifecycle";
import type {
	AgentRef,
	AgentRefExpectation,
	AgentRegistryApi,
	RegistryEvent,
	RegistryListener,
} from "../../registry/agent-registry";
import type { IrcBusApi } from "../../irc/bus";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import { type RemoteObject, remoteClass } from "../rpc";
import type { AgentLifecycleProtocol, AgentRegistryProtocol, IrcBusProtocol } from "./agents-protocol";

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
		register: "callSync",
		registerIfAvailable: "callSync",
		reopen: "callSync",
		setHistory: "callSync",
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
	})
	implements AgentRegistryApi
{
	readonly awaits: AgentAwaitsApi;
	readonly #remote: RemoteObject<AgentRegistryProtocol>;
	readonly #listeners: ForwardedListeners<[RegistryEvent]>;

	constructor(remote: RemoteObject<AgentRegistryProtocol>) {
		super(remote);
		this.#remote = remote;
		this.awaits = new RemoteAgentAwaits(remote);
		this.#listeners = new ForwardedListeners("agent-registry", forward => remote.callSync("subscribe", forward));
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

/** Plain data naming one entry of this thread's revive table: the parked agent, and which adoption of it. */
export interface ParkedReviveEntry {
	readonly agentId: string;
	/** The adoption's key in the table: each adopt of an agent id takes a new one. */
	readonly token: number;
}

/** A table entry: the agent an adopt handed this thread the revive state of, and that revive state. */
interface ParkedRevive {
	readonly agentId: string;
	readonly revive: AdoptedReviver;
}

/**
 * This thread's revive table, by adoption token: an entry stays until main drops that adoption's token, so main
 * refusing a later adopt of the same agent id leaves the entry of the adoption it holds.
 */
const parkedRevives = new Map<number, ParkedRevive>();
let nextParkedToken = 0;

/** How many entries this thread's revive table holds for the agent `id`; test seam. */
export function reviveTableEntriesForTests(id: string): number {
	let entries = 0;
	for (const parked of parkedRevives.values()) if (parked.agentId === id) entries++;
	return entries;
}

/**
 * Revive `expected` from the table entry `entry` names. Main calls it for every adoption of this thread's agents.
 * An entry that is gone leaves nothing to revive warm: main's lifecycle then revives cold.
 */
async function reviveParked(expected: AgentRef, entry: ParkedReviveEntry): Promise<AgentSessionHandle> {
	const parked = parkedRevives.get(entry.token);
	if (parked?.agentId !== entry.agentId) {
		throw new WarmReviveInputsMissingError(`This worker keeps no revive state of ${entry.agentId}'s adoption`);
	}
	return runReviver(parked.revive, expected);
}

/** Drop the table entry `entry` names, once main's adoption let go of it; every other adoption's entry stays. */
function dropParked(entry: ParkedReviveEntry): void {
	if (parkedRevives.get(entry.token)?.agentId === entry.agentId) parkedRevives.delete(entry.token);
}

/** Worker proxy of main's {@link AgentLifecycleApi}; the reviver factory and teardown are main-only. */
export class RemoteAgentLifecycle
	extends remoteClass<AgentLifecycleProtocol>()({
		has: "callSync",
		reclaimDeadCorpse: "call",
		isParking: "callSync",
		park: "call",
		ensureLive: "call",
		release: "call",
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

	/**
	 * A reviver stays on this thread with the session it rebuilds, in the revive table; main's adoption names its
	 * entry, as plain data revived by {@link reviveParked} and dropped by {@link dropParked}.
	 */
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

	dispose(_deadlineAt?: number): Promise<void> {
		return Promise.reject(new Error("The agent lifecycle is torn down by the main thread"));
	}
}

/** Worker proxy of main's {@link IrcBusApi}. */
export class RemoteIrcBus
	extends remoteClass<IrcBusProtocol>()({
		send: "call",
		sentSince: "callSync",
		unansweredSends: "callSync",
		lastMessageAt: "callSync",
		wait: "call",
		take: "callSync",
		park: "callSync",
		unreadCount: "callSync",
		recordReply: "notify",
		forgetAgent: "notify",
		holdSentMarks: "callSync",
	})
	implements IrcBusApi {}
