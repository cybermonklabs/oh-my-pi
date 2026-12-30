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
import type { IrcDeliveryReceipt, IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentAwaitsApi } from "../../registry/agent-awaits";
import {
	type AdoptedReviver,
	type AdoptOptions,
	type AgentLifecycleApi,
	type AgentLifecycleDisposeOptions,
	type AgentReleaseOptions,
	type AgentReviveState,
	type ColdReviveOptions,
	type CorpseReclaimOptions,
	type CorpseVerdict,
	type LiveAgentTarget,
	type LiveTargetOptions,
	type PersistedSubagentReviverFactory,
	runReviver,
	WarmReviveInputsMissingError,
} from "../../registry/agent-lifecycle";
import type {
	AgentHistorySummary,
	AgentReadQuery,
	AgentReadSnapshots,
	AgentRef,
	AgentRefExpectation,
	AgentRegistryApi,
	AgentStatus,
	ParkedRosterMetadata,
	ParkedRosterTarget,
	RegisterInput,
	RegistryEvent,
	RegistryListener,
} from "../../registry/agent-registry";
import { kPersistedRosterOwner, type PersistedRosterOwner } from "../../registry/persisted-agents";
import type {
	IrcBusApi,
	IrcSend,
	IrcWaitFilter,
	KeptMessageFate,
	QueuedSendOptions,
	ReplyRuns,
	UnansweredSend,
} from "../../irc/bus";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import { takePublishedMessages } from "../session-publisher";
import { onSessionWriterRelease } from "../../session/session-storage";
import type { RemoteObject } from "../rpc";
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
export class RemoteAgentAwaits implements AgentAwaitsApi {
	readonly #remote: RemoteObject<AgentRegistryProtocol>;
	readonly #listeners: ForwardedListeners<[]>;

	constructor(remote: RemoteObject<AgentRegistryProtocol>) {
		this.#remote = remote;
		this.#listeners = new ForwardedListeners("agent-awaits", forward => remote.callSync("awaitsSubscribe", forward));
	}

	hold(waiter: string, awaited: readonly string[], options: { interruptible: boolean }): () => void {
		return this.#remote.callSync("awaitsHold", waiter, awaited, options);
	}

	blocksOn(agent: string, target: string, sentAt: number): boolean {
		return this.#remote.callSync("awaitsBlocksOn", agent, target, sentAt);
	}

	onChange(listener: () => void): () => void {
		return this.#listeners.add(listener);
	}
}

/** Worker proxy of main's {@link AgentRegistryApi}. */
export class RemoteAgentRegistry implements AgentRegistryApi {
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
		this.#remote = remote;
		this.awaits = new RemoteAgentAwaits(remote);
		this.#listeners = new ForwardedListeners("agent-registry", forward => remote.callSync("subscribe", forward));
		this[kPersistedRosterOwner] = {
			ensure: (sessionFileHint, verifyDirectories) =>
				remote.call("rosterEnsure", sessionFileHint, verifyDirectories),
			lookupMark: () => remote.callSync("rosterLookupMark"),
			lookupWait: (scope, mark, waitMs) => remote.call("rosterLookupWait", scope, mark, waitMs),
			settledRevision: (rootSessionFile, verifyDirectories) =>
				remote.callSync("rosterSettledRevision", rootSessionFile, verifyDirectories),
			restorePending: (rootSessionFile, id) => remote.callSync("rosterRestorePending", rootSessionFile, id),
		};
		// Main's roster cannot see this thread's journal leases: report each
		// writer that stops or moves, once the lease is settled.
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

	reopen(id: string, expected: AgentRef): AgentRef | undefined {
		return this.#remote.callSync("reopen", id, expected);
	}

	reserveLaunch(id: string, token?: string): string | undefined {
		return this.#remote.callSync("reserveLaunch", id, token);
	}

	releaseLaunch(id: string, token: string): void {
		this.#remote.callSync("releaseLaunch", id, token);
	}

	setHistory(id: string, history: AgentHistorySummary, expectedSessionFile?: string): boolean {
		return this.#remote.callSync("setHistory", id, history, expectedSessionFile);
	}

	setParkedRosterMetadata(expected: ParkedRosterTarget, metadata: ParkedRosterMetadata): AgentRef | undefined {
		return this.#remote.callSync("setParkedRosterMetadata", expected, metadata);
	}

	setStatus(id: string, status: AgentStatus, expected?: AgentRefExpectation): boolean {
		return this.#remote.callSync("setStatus", id, status, expected);
	}

	markResultAccepted(id: string, expected?: AgentRefExpectation, responseAt?: number): boolean {
		return this.#remote.callSync("markResultAccepted", id, expected, responseAt);
	}

	markRunEnded(id: string, expected?: AgentRefExpectation): boolean {
		return this.#remote.callSync("markRunEnded", id, expected);
	}

	startRun(id: string, expected?: AgentRefExpectation): boolean {
		return this.#remote.callSync("startRun", id, expected);
	}

	staleAcceptedRuns(): AgentRef[] {
		return this.#remote.callSync("staleAcceptedRuns");
	}

	setActivity(id: string, activity: string): void {
		this.#remote.notify("setActivity", id, activity);
	}

	/**
	 * One call: a session homed on this thread sends its live messages with the path, so main's mirror and its
	 * registry take both in one step ({@link takePublishedMessages}).
	 */
	attachSession(
		id: string,
		session: AgentSessionHandle,
		sessionFile?: string | null,
		expected?: AgentRefExpectation,
	): boolean {
		return this.#remote.callSync("attachSession", id, session, sessionFile, expected, takePublishedMessages(session));
	}

	detachSession(id: string, expected?: AgentRefExpectation): boolean {
		return this.#remote.callSync("detachSession", id, expected);
	}

	settleRunCost(id: string, cost: number, expected?: AgentRefExpectation): boolean {
		return this.#remote.callSync("settleRunCost", id, cost, expected);
	}

	unregister(id: string, expected?: AgentRefExpectation): boolean {
		return this.#remote.callSync("unregister", id, expected);
	}

	bindLiveName(name: string, targetId: string, sessionFile: string): boolean {
		return this.#remote.callSync("bindLiveName", name, targetId, sessionFile);
	}

	get(id: string): AgentRef | undefined {
		return this.#remote.callSync("get", id);
	}

	list(): AgentRef[] {
		return this.#remote.callSync("list");
	}

	listVisibleTo(id: string): AgentRef[] {
		return this.#remote.callSync("listVisibleTo", id);
	}

	isRunning(ref: AgentRef): boolean {
		return this.#remote.callSync("isRunning", ref);
	}

	/** One call: main takes every field of the snapshot in one synchronous step. */
	readSnapshot(query: AgentReadQuery): AgentReadSnapshots {
		return this.#remote.callSync("readSnapshot", query);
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

/** Drop the table entry `entry` names, once main's adoption let go of it; every other adoption's entry stays. */
function dropParked(entry: ParkedReviveEntry): void {
	if (parkedRevives.get(entry.token)?.agentId === entry.agentId) parkedRevives.delete(entry.token);
}

/** Worker proxy of main's {@link AgentLifecycleApi}; the reviver factory and the process exit's teardown are main-only. */
export class RemoteAgentLifecycle implements AgentLifecycleApi {
	readonly #remote: RemoteObject<AgentLifecycleProtocol>;

	constructor(remote: RemoteObject<AgentLifecycleProtocol>) {
		this.#remote = remote;
	}

	setPersistedSubagentReviverFactory(_factory: PersistedSubagentReviverFactory, _idleTtlMs: () => number): void {
		throw new Error("The persisted subagent reviver factory is owned by the main thread");
	}

	addSessionReviverFactory(_factory: PersistedSubagentReviverFactory, _name: string): () => void {
		throw new Error("The persisted subagent reviver factories are owned by the main thread");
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

	has(id: string, expected?: AgentRefExpectation): boolean {
		return this.#remote.callSync("has", id, expected);
	}

	reclaimDeadCorpse(id: string, expected: AgentRef): Promise<boolean> {
		return this.#remote.call("reclaimDeadCorpse", id, expected);
	}

	reclaimDeadCorpseVerdict(id: string, expected: AgentRef, options?: CorpseReclaimOptions): Promise<CorpseVerdict> {
		return this.#remote.call("reclaimDeadCorpseVerdict", id, expected, options);
	}

	abortParked(id: string, expected: AgentRef): Promise<boolean> {
		return this.#remote.call("abortParked", id, expected);
	}

	/** Identity across the link: only main's registry (this worker's proxy of it) is managed. */
	manages(registry: AgentRegistryApi): boolean {
		return registry instanceof RemoteAgentRegistry && this.#remote.callSync("manages", registry);
	}

	isParking(id: string, expected?: AgentRefExpectation): boolean {
		return this.#remote.callSync("isParking", id, expected);
	}

	isReleasing(id: string): boolean {
		return this.#remote.callSync("isReleasing", id);
	}

	whenReleased(id: string): Promise<void> {
		return this.#remote.call("whenReleased", id);
	}

	park(id: string): Promise<void> {
		return this.#remote.call("park", id);
	}

	ensureLive(id: string, coldRevive?: ColdReviveOptions): Promise<AgentSessionHandle> {
		return this.#remote.call("ensureLive", id, coldRevive);
	}

	ensureLiveTarget(id: string, coldRevive?: ColdReviveOptions, options?: LiveTargetOptions): Promise<LiveAgentTarget> {
		return this.#remote.call("ensureLiveTarget", id, coldRevive, options);
	}

	release(id: string, expected?: AgentRefExpectation, options?: AgentReleaseOptions): Promise<boolean> {
		return this.#remote.call("release", id, expected, options);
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
export class RemoteIrcBus implements IrcBusApi {
	readonly #remote: RemoteObject<IrcBusProtocol>;

	constructor(remote: RemoteObject<IrcBusProtocol>) {
		this.#remote = remote;
	}

	send(msg: IrcSend, signal?: AbortSignal, onKept?: KeptMessageFate): Promise<IrcDeliveryReceipt> {
		return this.#remote.call("send", msg, signal, onKept);
	}

	sentSince(from: string, to: string, sinceTs: number, toInstance?: string): boolean {
		return this.#remote.callSync("sentSince", from, to, sinceTs, toInstance);
	}

	sentRunsSince(from: string, to: string, sinceTs: number, sessionKey: string, toInstance?: string): number[] {
		return this.#remote.callSync("sentRunsSince", from, to, sinceTs, sessionKey, toInstance);
	}

	unansweredSends(from: string, sinceTs: number, fromInstance?: string): UnansweredSend[] {
		return this.#remote.callSync("unansweredSends", from, sinceTs, fromInstance);
	}

	pendingReplyDeliveries(from: string, to: string, sinceTs: number): Promise<void>[] {
		return this.#remote.callSync("pendingReplyDeliveries", from, to, sinceTs);
	}

	repliesSince(from: string, to: string, sinceTs: number, sessionKey: string, toInstance?: string): ReplyRuns {
		return this.#remote.callSync("repliesSince", from, to, sinceTs, sessionKey, toInstance);
	}

	trackQueuedSend(from: string, targets: string[], settled: Promise<void>, options?: QueuedSendOptions): number {
		return this.#remote.callSync("trackQueuedSend", from, targets, settled, options);
	}

	onQueuedSendSettled(to: string, listener: () => void): () => void {
		return this.#remote.callSync("onQueuedSendSettled", to, listener);
	}

	wait(
		agentId: string,
		filter: IrcWaitFilter,
		timeoutMs: number,
		signal?: AbortSignal,
		options?: { drainPending?: boolean },
	): Promise<IrcMessage | null> {
		return this.#remote.call("wait", agentId, filter, timeoutMs, signal, options);
	}

	take(agentId: string, from?: string, instanceId?: string): IrcMessage | undefined {
		return this.#remote.callSync("take", agentId, from, instanceId);
	}

	retract(agentId: string, messageId: string): boolean {
		return this.#remote.callSync("retract", agentId, messageId);
	}

	unreadCount(agentId: string): number {
		return this.#remote.callSync("unreadCount", agentId);
	}

	recordReply(from: string, to: string, toInstance?: string): void {
		this.#remote.notify("recordReply", from, to, toInstance);
	}

	forgetAgent(agentId: string): void {
		this.#remote.notify("forgetAgent", agentId);
	}

	holdSentMarks(agentId: string): () => void {
		return this.#remote.callSync("holdSentMarks", agentId);
	}
}
