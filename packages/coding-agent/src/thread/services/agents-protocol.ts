/**
 * Remote-object protocols of the main-owned agent singletons, as spoken by a
 * worker's proxies to the main thread's instances (see `./agents`).
 */
import type { IrcDeliveryReceipt, IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import type {
	IrcSend,
	IrcWaitFilter,
	KeptMessageFate,
	QueuedSendOptions,
	ReplyRuns,
	UnansweredSend,
} from "../../irc/bus";
import type {
	AdoptOptions,
	AgentLifecycleDisposeOptions,
	AgentReleaseOptions,
	ColdReviveOptions,
	CorpseReclaimOptions,
	CorpseVerdict,
	LiveAgentTarget,
	LiveTargetOptions,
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
	RegistryListener,
} from "../../registry/agent-registry";
import type { RosterLookupMark, RosterWaitScope } from "../../registry/persisted-agents";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import type { RpcMethod } from "../rpc";
import type { SessionMessagesDelta } from "../session-mirror";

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
	setParkedRosterMetadata: RpcMethod<
		[expected: ParkedRosterTarget, metadata: ParkedRosterMetadata],
		AgentRef | undefined
	>;
	setStatus: RpcMethod<[id: string, status: AgentStatus, expected?: AgentRefExpectation], boolean>;
	markResultAccepted: RpcMethod<[id: string, expected?: AgentRefExpectation, responseAt?: number], boolean>;
	markRunEnded: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	startRun: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	staleAcceptedRuns: RpcMethod<[], AgentRef[]>;
	setActivity: RpcMethod<[id: string, activity: string], void>;
	/**
	 * A worker-homed session's attach carries its live messages (`messages`), which main applies to the session's
	 * mirror in the same step as the path: a main reader never finds the new path over the old messages.
	 */
	attachSession: RpcMethod<
		[
			id: string,
			session: AgentSessionHandle,
			sessionFile?: string | null,
			expected?: AgentRefExpectation,
			messages?: SessionMessagesDelta,
		],
		boolean
	>;
	detachSession: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	settleRunCost: RpcMethod<[id: string, cost: number, expected?: AgentRefExpectation], boolean>;
	unregister: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	bindLiveName: RpcMethod<[name: string, targetId: string, sessionFile: string], boolean>;
	get: RpcMethod<[id: string], AgentRef | undefined>;
	list: RpcMethod<[], AgentRef[]>;
	listVisibleTo: RpcMethod<[id: string], AgentRef[]>;
	isRunning: RpcMethod<[ref: AgentRef], boolean>;
	readSnapshot: RpcMethod<[query: AgentReadQuery], AgentReadSnapshots>;
	/** One forwarding subscription per worker; returns a sync unsubscribe. */
	subscribe: RpcMethod<[listener: RegistryListener], () => void>;
	awaitsHold: RpcMethod<[waiter: string, awaited: readonly string[], options: { interruptible: boolean }], () => void>;
	awaitsBlocksOn: RpcMethod<[agent: string, target: string, sentAt: number], boolean>;
	/** One forwarding subscription per worker; returns a sync unsubscribe. */
	awaitsSubscribe: RpcMethod<[listener: () => void], () => void>;
	/** The persisted roster main keeps for every thread (`PersistedRosterOwner`). */
	rosterEnsure: RpcMethod<[sessionFileHint: string | null, verifyDirectories?: boolean], string | undefined>;
	rosterLookupMark: RpcMethod<[], RosterLookupMark>;
	rosterLookupWait: RpcMethod<[scope: RosterWaitScope, mark: RosterLookupMark, waitMs: number], boolean>;
	rosterSettledRevision: RpcMethod<[rootSessionFile: string, verifyDirectories?: boolean], number | undefined>;
	rosterRestorePending: RpcMethod<[rootSessionFile: string, id: string], boolean>;
	/** A journal writer on the worker stopped or moved: main's roster is old. */
	rosterWriterChanged: RpcMethod<[before?: string, after?: string], void>;
};

/** `AgentLifecycleApi` over the link (the persisted reviver factory and the process exit's teardown stay main-only). */
export type AgentLifecycleProtocol = {
	adopt: RpcMethod<[id: string, opts: AdoptOptions, expected?: AgentRefExpectation], void>;
	has: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	reclaimDeadCorpse: RpcMethod<[id: string, expected: AgentRef], boolean>;
	reclaimDeadCorpseVerdict: RpcMethod<[id: string, expected: AgentRef, options?: CorpseReclaimOptions], CorpseVerdict>;
	abortParked: RpcMethod<[id: string, expected: AgentRef], boolean>;
	manages: RpcMethod<[registry: AgentRegistryApi], boolean>;
	isParking: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	isReleasing: RpcMethod<[id: string], boolean>;
	whenReleased: RpcMethod<[id: string], void>;
	park: RpcMethod<[id: string], void>;
	/** A `coldRevive` factory crosses as a callback into the thread that supplied it. */
	ensureLive: RpcMethod<[id: string, coldRevive?: ColdReviveOptions], AgentSessionHandle>;
	ensureLiveTarget: RpcMethod<
		[id: string, coldRevive?: ColdReviveOptions, options?: LiveTargetOptions],
		LiveAgentTarget
	>;
	release: RpcMethod<[id: string, expected?: AgentRefExpectation, options?: AgentReleaseOptions], boolean>;
	releaseUnder: RpcMethod<[ancestorId: string, options?: AgentLifecycleDisposeOptions], void>;
};

/** `IrcBusApi` over the link. */
export type IrcBusProtocol = {
	/** An `onKept` fate crosses as a callback into the thread that sent. */
	send: RpcMethod<[msg: IrcSend, signal?: AbortSignal, onKept?: KeptMessageFate], IrcDeliveryReceipt>;
	sentSince: RpcMethod<[from: string, to: string, sinceTs: number, toInstance?: string], boolean>;
	sentRunsSince: RpcMethod<
		[from: string, to: string, sinceTs: number, sessionKey: string, toInstance?: string],
		number[]
	>;
	unansweredSends: RpcMethod<[from: string, sinceTs: number, fromInstance?: string], UnansweredSend[]>;
	trackQueuedSend: RpcMethod<
		[from: string, targets: string[], settled: Promise<void>, options?: QueuedSendOptions],
		number
	>;
	pendingReplyDeliveries: RpcMethod<[from: string, to: string, sinceTs: number], Promise<void>[]>;
	repliesSince: RpcMethod<
		[from: string, to: string, sinceTs: number, sessionKey: string, toInstance?: string],
		ReplyRuns
	>;
	onQueuedSendSettled: RpcMethod<[to: string, listener: () => void], () => void>;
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
	take: RpcMethod<[agentId: string, from?: string, instanceId?: string], IrcMessage | undefined>;
	retract: RpcMethod<[agentId: string, messageId: string], boolean>;
	unreadCount: RpcMethod<[agentId: string], number>;
	recordReply: RpcMethod<[from: string, to: string, toInstance?: string], void>;
	forgetAgent: RpcMethod<[agentId: string], void>;
	/** Returns a sync release, which main also runs if the worker dies first. */
	holdSentMarks: RpcMethod<[agentId: string], () => void>;
};
