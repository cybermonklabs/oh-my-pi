/**
 * Remote-object protocols of the main-owned agent singletons, as spoken by a
 * worker's proxies to the main thread's instances (see `./agents`).
 */
import type { IrcDeliveryReceipt, IrcMessage } from "../../irc/irc-types";
<<<<<<< HEAD
import type { IrcReceiver, IrcWaitFilter, UnansweredSend } from "../../irc/bus";
||||||| 571236a1085b
import type { IrcWaitFilter, UnansweredSend } from "../../irc/bus";
=======
import type { IrcSend, IrcWaitFilter, QueuedSendOptions, UnansweredSend } from "../../irc/bus";
>>>>>>> 899836acd5f0
import type { AwaitHoldOptions, AwaitWaiter } from "../../registry/agent-awaits";
import type {
	AdoptOptions,
	AgentLifecycleDisposeOptions,
	AgentReleaseOptions,
	ColdReviveOptions,
	LiveAgentTarget,
} from "../../registry/agent-lifecycle";
import type {
	AgentHistorySummary,
	AgentRef,
	AgentRefExpectation,
	AgentRegistryApi,
	AgentStatus,
	RegisterInput,
	RegistryListener,
} from "../../registry/agent-registry";
import type { RosterLookupMark, RosterReuse, RosterWaitScope } from "../../registry/persisted-agents";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import type { ProjectPathMove } from "../../session/move-control";
import type { RpcMethod } from "../rpc";

/** Remote-object kind of the main `AgentRegistry`. */
export const AGENT_REGISTRY_KIND = "agent-registry";
/** Remote-object kind of the main `AgentLifecycleManager`. */
export const AGENT_LIFECYCLE_KIND = "agent-lifecycle";
/** Remote-object kind of the main `IrcBus`. */
export const IRC_BUS_KIND = "irc-bus";
/** Remote-object kind of main's per-worker session bridge. */
export const AGENT_SESSION_BRIDGE_KIND = "agent-session-bridge";
/** Remote-object kind of a worker's session publisher. */
export const AGENT_SESSION_HOST_KIND = "agent-session-host";

/** `AgentRegistryApi` (with its `awaits`) over the link. */
export type AgentRegistryProtocol = {
	register: RpcMethod<[input: RegisterInput], AgentRef>;
	registerIfAvailable: RpcMethod<[input: RegisterInput, expected: AgentRef | null], AgentRef | undefined>;
	reopen: RpcMethod<[id: string, expected: AgentRef], AgentRef | undefined>;
	reserveLaunch: RpcMethod<[id: string, token?: string], string | undefined>;
	releaseLaunch: RpcMethod<[id: string, token: string], void>;
	setHistory: RpcMethod<[id: string, history: AgentHistorySummary, expectedSessionFile?: string], boolean>;
	adoptProjectPaths: RpcMethod<[token: string, paths: readonly ProjectPathMove[]], void>;
	setStatus: RpcMethod<[id: string, status: AgentStatus, expected?: AgentRefExpectation], boolean>;
	markResultAccepted: RpcMethod<[id: string, expected?: AgentRefExpectation, responseAt?: number], boolean>;
	markRunEnded: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	startRun: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	staleAcceptedRuns: RpcMethod<[], AgentRef[]>;
	setActivity: RpcMethod<[id: string, activity: string, expected?: AgentRefExpectation], void>;
	attachSession: RpcMethod<
		[id: string, session: AgentSessionHandle, sessionFile?: string | null, expected?: AgentRefExpectation],
		boolean
	>;
	detachSession: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	unregister: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	bindLiveName: RpcMethod<[name: string, targetId: string, sessionFile: string], boolean>;
	get: RpcMethod<[id: string], AgentRef | undefined>;
	list: RpcMethod<[], readonly AgentRef[]>;
	listVisibleTo: RpcMethod<[id: string], AgentRef[]>;
	isRunning: RpcMethod<[ref: AgentRef], boolean>;
	/** One forwarding subscription per worker; returns a sync unsubscribe. */
	subscribe: RpcMethod<[listener: RegistryListener], () => void>;
	awaitsHold: RpcMethod<[waiter: string, awaited: readonly string[], options: AwaitHoldOptions], () => void>;
	awaitsBlocksOn: RpcMethod<[agent: string, target: string, sentAt: number], boolean>;
	awaitsBlockedVia: RpcMethod<[agent: string, target: string, sentAt: number], readonly string[] | undefined>;
	awaitsWaitersOn: RpcMethod<[target: string], AwaitWaiter[]>;
	/** One forwarding subscription per worker; returns a sync unsubscribe. */
	awaitsSubscribe: RpcMethod<[listener: () => void], () => void>;
	/** The persisted roster main keeps for every thread (`PersistedRosterOwner`). */
	rosterEnsure: RpcMethod<[sessionFileHint: string | null, reuse?: RosterReuse], string | undefined>;
	rosterLookupMark: RpcMethod<[], RosterLookupMark>;
	rosterLookupWait: RpcMethod<[scope: RosterWaitScope, mark: RosterLookupMark, waitMs: number], boolean>;
	rosterSettledRevision: RpcMethod<[rootSessionFile: string, verify?: boolean], number | undefined>;
	rosterRestorePending: RpcMethod<[rootSessionFile: string, id: string], boolean>;
	/** A journal writer on the worker stopped or moved, from `before` (to `after`): main's roster is old. */
	rosterWriterChanged: RpcMethod<[before?: string, after?: string], void>;
};

/** `AgentLifecycleApi` over the link (the persisted reviver factory and the process exit's teardown stay main-only). */
export type AgentLifecycleProtocol = {
	adopt: RpcMethod<[id: string, opts: AdoptOptions, expected?: AgentRefExpectation], void>;
	has: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	reclaimDeadCorpse: RpcMethod<[id: string, expected: AgentRef], boolean>;
	manages: RpcMethod<[registry: AgentRegistryApi], boolean>;
	isParking: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	isReleasing: RpcMethod<[id: string], boolean>;
	whenReleased: RpcMethod<[id: string], void>;
	park: RpcMethod<[id: string], void>;
	/** A `coldRevive` factory crosses as a callback into the thread that supplied it. */
	ensureLive: RpcMethod<[id: string, coldRevive?: ColdReviveOptions], AgentSessionHandle>;
	ensureLiveTarget: RpcMethod<[id: string, coldRevive?: ColdReviveOptions], LiveAgentTarget>;
	release: RpcMethod<[id: string, expected?: AgentRefExpectation, options?: AgentReleaseOptions], boolean>;
<<<<<<< HEAD
	releaseDescendants: RpcMethod<[rootId: string], void>;
||||||| 571236a1085b
=======
	releaseUnder: RpcMethod<[ancestorId: string, options?: AgentLifecycleDisposeOptions], void>;
>>>>>>> 899836acd5f0
};

/** `IrcBusApi` over the link. */
export type IrcBusProtocol = {
	send: RpcMethod<[msg: IrcSend, orderedSignal?: AbortSignal], IrcDeliveryReceipt>;
	sentSince: RpcMethod<[from: string, to: string, sinceTs: number], boolean>;
	unansweredSends: RpcMethod<[from: string, sinceTs: number], UnansweredSend[]>;
	trackQueuedSend: RpcMethod<
		[from: string, targets: string[], settled: Promise<void>, options?: QueuedSendOptions],
		number
	>;
	pendingReplyDeliveries: RpcMethod<[from: string, to: string, sinceTs: number], Promise<void>[]>;
	onQueuedSendSettled: RpcMethod<[to: string, listener: () => void], () => void>;
	lastMessageAt: RpcMethod<[from: string, to: string], number | undefined>;
	wait: RpcMethod<
		[
			agentId: string,
			filter: IrcWaitFilter,
			timeoutMs: number,
			signal?: AbortSignal,
			options?: { drainPending?: boolean },
		],
		IrcMessage | null
	>;
	take: RpcMethod<[agentId: string, from?: string], IrcMessage | undefined>;
	park: RpcMethod<[msg: Omit<IrcMessage, "id" | "ts">], IrcMessage>;
	unreadCount: RpcMethod<[agentId: string], number>;
	recordReply: RpcMethod<[from: string, to: string], void>;
<<<<<<< HEAD
	attachReceiver: RpcMethod<[agentId: string, receive: IrcReceiver], () => void>;
	hasReceiver: RpcMethod<[agentId: string], boolean>;
	handToReceiver: RpcMethod<[agentId: string, message: Pick<IrcMessage, "from" | "body">], void>;
||||||| 571236a1085b
=======
	forgetAgent: RpcMethod<[agentId: string], void>;
	/** Returns a sync release, which main also runs if the worker dies first. */
	holdSentMarks: RpcMethod<[agentId: string], () => void>;
>>>>>>> 899836acd5f0
};
