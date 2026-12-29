/**
 * IrcBus - Process-global mailbox bus for agent-to-agent messaging.
 *
 * Replaces the old auto-reply model: a `send` never blocks on the recipient
 * generating anything. Delivery resolves the recipient via the global
 * AgentRegistry — parked and killed agents are revived through the
 * AgentLifecycleManager, idle agents are woken with a real turn, and busy
 * agents receive the message as a non-interrupting aside at the next step
 * boundary (see AgentSession.deliverIrcMessage).
 */

import { type IrcDeliveryReceipt, type IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { logger, Snowflake } from "@oh-my-pi/pi-utils";
import { type AgentLifecycleApi, AgentLifecycleManager } from "../registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi, isLive, MAIN_AGENT_ID, refInstanceId } from "../registry/agent-registry";
import {
	addressedRecord,
	type PersistedJournalAliasMatch,
	persistedJournalAliasMatcher,
	samePersistedPeer,
	suppressedTranscriptNote,
} from "../registry/persisted-agents";
import type { IrcSessionDelivery } from "../session/session-instance";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import type { CustomMessage } from "../session/messages";

interface IrcWaiter {
	filter: IrcWaitFilter;
	resolve: (msg: IrcMessage) => void;
	/** End the wait with `null`, as a timeout does. */
	cancel: () => void;
	/** Whether the wait has not ended (by a message, a timeout or an abort). */
	active: () => boolean;
}

/**
 * Why a message addressed to a name the registry resolves to another agent
 * cannot be sent by that agent itself: a pane resumed on a subagent's
 * transcript runs it as its own session, so the transcript's name and the
 * sender are one agent.
 */
function ownTranscriptRefusal(to: string, agentId: string): IrcDeliveryReceipt {
	return {
		to,
		outcome: "failed",
		error: `"${to}" is this session's own transcript, running here as "${agentId}". Nothing to send it to.`,
	};
}

/**
 * Why a message reached nobody: the agent that holds the name now is not the session instance the send was
 * addressed to where it started (another tree's agent took the name, the agent was re-spawned or killed,
 * or it started a new conversation).
 */
function instanceChangedRefusal(to: string): IrcDeliveryReceipt {
	return {
		to,
		outcome: "failed",
		error: `"${to}" is no longer the agent session this message was addressed to; nothing was delivered. Send again to reach the agent that has the name now.`,
	};
}

/**
 * Whether `receipt` is an {@link instanceChangedRefusal}: the name's holder refused the message, so nothing was
 * delivered and nothing was kept for it, and a send again reaches whoever holds the name then.
 */
export function isInstanceChangedRefusal(receipt: IrcDeliveryReceipt): boolean {
	return receipt.outcome === "failed" && receipt.error === instanceChangedRefusal(receipt.to).error;
}

/**
 * Why a broadcast leg's recipient no longer runs ({@link broadcastStoppedRefusal}): it parked or began to park
 * (`parked`), it was killed or forgotten during the delivery (`stopped`), or its registry record is gone (`removed`).
 */
export type BroadcastStopReason = "parked" | "stopped" | "removed";

/** Each {@link BroadcastStopReason} with the words its refusal gives it. */
const BROADCAST_STOP_CAUSES: Readonly<Record<BroadcastStopReason, string>> = {
	parked: "it parked",
	stopped: "it was stopped",
	removed: "its record was removed",
};

/**
 * Why a broadcast leg reached nobody: its recipient stopped running after the send for `reason`, and a broadcast
 * starts no agent.
 */
function broadcastStoppedRefusal(to: string, reason: BroadcastStopReason): IrcDeliveryReceipt {
	return {
		to,
		outcome: "failed",
		error: `${to} stopped running before the broadcast reached it (${BROADCAST_STOP_CAUSES[reason]}), and a broadcast starts no agent; nothing was delivered.`,
	};
}

/**
 * The reason of `receipt` when it is a {@link broadcastStoppedRefusal}: the leg's recipient stopped running after the
 * broadcast chose it. Read from the receipt's own fields, so it holds for a receipt that crossed a thread.
 */
export function broadcastStopReason(receipt: IrcDeliveryReceipt): BroadcastStopReason | undefined {
	if (receipt.outcome !== "failed") return undefined;
	for (const reason of Object.keys(BROADCAST_STOP_CAUSES) as BroadcastStopReason[]) {
		if (receipt.error === broadcastStoppedRefusal(receipt.to, reason).error) return reason;
	}
	return undefined;
}

/** Whether `receipt` is a {@link broadcastStoppedRefusal}, for any reason. */
export function isBroadcastStoppedRefusal(receipt: IrcDeliveryReceipt): boolean {
	return broadcastStopReason(receipt) !== undefined;
}

/** Whether an endpoint of instance `instanceId` (undefined: unknown) may admit `msg`. */
function addressedTo(msg: IrcMessage, instanceId: string | undefined): boolean {
	return msg.toInstance === undefined || instanceId === undefined || msg.toInstance === instanceId;
}

/** Which messages a bus {@link IrcBusApi.wait} consumes. */
export interface IrcWaitFilter {
	/** Only messages from this agent. */
	from?: string;
	/**
	 * Skip broadcast legs and progress notes, which ask the waiter nothing: they
	 * reach it through ordinary delivery, a non-interrupting aside when it is busy.
	 */
	directOnly?: boolean;
	/**
	 * With `directOnly`, still take a broadcast from these agents: the waiter
	 * asked them something, and a broadcast answers it (see {@link IrcBusApi.unansweredSends}).
	 */
	repliesFrom?: readonly string[];
	/**
	 * Session-instance id of the waiting endpoint, taken from its own session when the wait starts: the wait
	 * consumes only messages addressed to it (or to the name alone).
	 */
	instanceId?: string;
	/**
	 * The waiting endpoint's hand-off to its own session, run on its thread: the wait consumes a message only
	 * once this admitted it, so a send's receipt reports delivery only after the session took the message
	 * under the instance it was addressed to. A refused message leaves the wait waiting.
	 */
	admit?: (msg: IrcMessage) => Promise<IrcSessionDelivery>;
}

/** Whether a bus wait under `filter` consumes `msg`. */
export function ircWaitAccepts(filter: IrcWaitFilter, msg: IrcMessage): boolean {
	if (!addressedTo(msg, filter.instanceId)) return false;
	if (filter.from !== undefined && msg.from !== filter.from) return false;
	if (!filter.directOnly || (!msg.broadcast && !msg.progress)) return true;
	return !msg.progress && (filter.repliesFrom?.includes(msg.from) ?? false);
}

/** A run ordinal is scoped to the session instance that issued it. */
interface IrcSendRun {
	readonly sessionKey: string;
	readonly run: number;
}

/** When a send went out: wall-clock `ts`, and `seq` to order sends within one millisecond. */
interface SendMark {
	ts: number;
	seq: number;
	run?: IrcSendRun;
	/** The session instances the send was addressed from and to (`IrcMessage.fromInstance`, `toInstance`). */
	fromInstance?: string;
	toInstance?: string;
}

interface SentMarkHold {
	count: number;
	afterSequence: number;
	marks: Map<string, Map<string, SendMark>>;
}

/**
 * Whether a mark addressed to `toInstance` (one without, by name) is to `instance`: answer bookkeeping counts an
 * answer only toward the session instance it went to, so a reply to one conversation of a name never counts as
 * the answer owed to another. Either side without an instance matches (a send addressed by name).
 */
function markTo(mark: Pick<SendMark, "toInstance"> | undefined, instance: string | undefined): boolean {
	return (
		mark !== undefined && (instance === undefined || mark.toInstance === undefined || mark.toInstance === instance)
	);
}

/**
 * Per `from` → `to`, the latest mark for each session instance the table is about, keyed by that instance (`""` when
 * the send recorded none): the recipient's `toInstance` in an answer table, the asker's `fromInstance` in the
 * question table. A later send for another conversation of the name never hides the latest one for this one.
 */
type InstanceMarkTable = Map<string, Map<string, Map<string, SendMark>>>;

/** The latest mark in `table` from `from` to `to` that counts for session instance `instance` ({@link markTo}). */
function latestMarkTo(
	table: InstanceMarkTable,
	from: string,
	to: string,
	instance: string | undefined,
): SendMark | undefined {
	let latest: SendMark | undefined;
	for (const mark of table.get(from)?.get(to)?.values() ?? []) {
		if (markTo(mark, instance) && (latest === undefined || latest.seq < mark.seq)) latest = mark;
	}
	return latest;
}

/**
 * The latest of a name pair's questions (one per asking instance) that a caller of session instance `instance`
 * owns: one it asked, or one that recorded no asker (a send by name). Without `instance`, the latest of all, the
 * question a table keyed by the name alone kept.
 */
function latestQuestionOf(byAsker: Map<string, SendMark>, instance: string | undefined): SendMark | undefined {
	let latest: SendMark | undefined;
	for (const mark of byAsker.values()) {
		const owned = instance === undefined || mark.fromInstance === undefined || mark.fromInstance === instance;
		if (owned && (latest === undefined || latest.seq < mark.seq)) latest = mark;
	}
	return latest;
}

/** A send awaiting its delivery, and whether the bus forgot either end meanwhile (see {@link IrcBus.forgetAgent}). */
interface InFlightSend {
	from: string;
	to: string;
	fromForgotten: boolean;
	toForgotten: boolean;
	/** What the sender is told of the message once the bus kept it for the recipient's next read. */
	onKept?: KeptMessageFate;
}

/**
 * Called once for a message the bus kept in the recipient's mailbox for its next read ({@link IrcDeliveryReceipt.kept}):
 * `true` when a read took it, `false` when the bus dropped it unread (it forgot the recipient, or the mailbox was full).
 */
export type KeptMessageFate = (read: boolean) => void;

/** Mailbox cap per agent; oldest messages are dropped beyond it. */
const MAILBOX_CAP = 100;

export type IrcSend = Omit<IrcMessage, "id" | "ts" | "fromInstance"> & {
	sequence?: number;
	run?: IrcSendRun;
	/**
	 * The session instance of the sender's conversation ({@link IrcMessage.fromInstance}), stamped where the send
	 * starts. Omitted: a reserved send takes the asker its reservation carries ({@link QueuedSendOptions.fromInstance});
	 * any other send's asker is unknown and counts for every caller by name. `null`: the sender is no conversation (a
	 * runtime that sends under an agent's name without being one of its conversations): no asker is recorded, and the
	 * send asks nothing a conversation of that name would be owed an answer to.
	 */
	fromInstance?: string | null;
};

export interface UnansweredSend {
	to: string;
	sentAt: number;
	promised: boolean;
	pendingReply?: boolean;
}

/** What runs of one session sent a recipient, and queued for it still in delivery, read in one step. */
export interface ReplyRuns {
	sent: number[];
	queued: number[];
}

export interface QueuedSendOptions {
	broadcast?: boolean;
	sessionFileHint?: string | null;
	lookupRoot?: () => Promise<string | undefined>;
	wakeRelay?: boolean;
	/** The run that queued the send, as its delivered message carries it ({@link IrcSend.run}). */
	run?: IrcSendRun;
	/**
	 * The session instance each leg was addressed to where the sender resolved the address as the send started
	 * (`captureAddress`), captured there once. A leg left out was not addressed yet: its address is the one its
	 * delivery carries ({@link IrcBus.send}).
	 */
	toInstances?: Record<string, string>;
	/**
	 * The session instance of the sending conversation, as the caller read it where the send started: the asker a
	 * send of this reservation that names none records. Omitted, that asker is unknown. The reservation never reads
	 * it from whatever holds `from`'s name, which can be a conversation that took the name after the send started.
	 */
	fromInstance?: string;
}

interface AliasProbe {
	journal: string;
	wait: Promise<void>;
	missed: boolean;
	/** The probe found the leg is an alias of the recipient it was asked about. */
	matched: boolean;
}

interface QueuedRecipient {
	id: string;
	journal: string | null;
	/**
	 * The session instance the sender addressed this leg to: captured where the sender resolved the address
	 * (`QueuedSendOptions.toInstances`), or the `toInstance` its delivery carries. Never read from the registry
	 * here. Undefined: not addressed (yet), and such a leg answers nobody.
	 */
	address: string | undefined;
	/**
	 * The leg's delivery ended: received (its sent mark is recorded in the same step), failed, or its reservation
	 * closed. An ended leg is no longer pending, so a reply is counted pending or sent, never both.
	 */
	ended: boolean;
	done: PromiseWithResolvers<void>;
	matchAlias?: PersistedJournalAliasMatch;
	probes?: Map<string, AliasProbe>;
}

interface QueuedSend {
	from: string;
	/**
	 * The asker the reserving caller read where the send started ({@link QueuedSendOptions.fromInstance}): what a
	 * send of this reservation that names none records. Undefined: unknown.
	 */
	fromInstance: string | undefined;
	at: number;
	broadcast: boolean;
	targets: Map<string, QueuedRecipient>;
	wakeRelay: boolean;
	run?: IrcSendRun;
}

function inOrder<T>(tails: Map<string, Promise<void>>, key: string, run: () => Promise<T>): Promise<T> {
	const result = (tails.get(key) ?? Promise.resolve()).then(run);
	const clear = () => {
		if (tails.get(key) === tail) tails.delete(key);
	};
	const tail = result.then(clear, clear);
	tails.set(key, tail);
	return result;
}

/** Public surface of the process-global IRC bus, implemented locally on main and by a proxy in workers. */
export interface IrcBusApi {
	/**
	 * Fire-and-forget delivery; the receipt reports how the message reached the recipient. With `onKept`, a message
	 * the bus kept for the recipient's next read reports, once, whether a read took it or the bus dropped it unread.
	 */
	send(msg: IrcSend, orderedSignal?: AbortSignal, onKept?: KeptMessageFate): Promise<IrcDeliveryReceipt>;
	/**
	 * Superseded for wake-turn ownership. This checks only sender, recipient, and time, including progress; with
	 * `toInstance`, only a send to that session instance of `to` (or one addressed by name) counts.
	 * At this revision, no production code in `src` calls it outside the RPC bridge. Older workers still call
	 * it over RPC, where removing the handler makes their calls fail. Use `sentRunsSince` with
	 * `isOwnRunEvent` to check whether a send belongs to the wake turn.
	 */
	sentSince(from: string, to: string, sinceTs: number, toInstance?: string): boolean;
	/**
	 * Runs in this session that sent `to` during a sent-mark hold, at or after `sinceTs`; with `toInstance`, only
	 * a run whose send went to that session instance of `to` (or was addressed by name) counts.
	 */
	sentRunsSince(from: string, to: string, sinceTs: number, sessionKey: string, toInstance?: string): number[];
	/**
	 * Agents `from` messaged directly at or after `sinceTs` that have not answered since; with `fromInstance`, only
	 * the questions that session instance of `from` asked (or that were sent by name), answered toward it.
	 */
	unansweredSends(from: string, sinceTs: number, fromInstance?: string): UnansweredSend[];
	/** Reserve one sequence for all legs before discovery or revival. */
	trackQueuedSend(from: string, targets: string[], settled: Promise<void>, options?: QueuedSendOptions): number;
	/**
	 * Every explicit reply `from` queued for `to` at or after `sinceTs` that is still being delivered, whatever run
	 * queued it: what a later message to `to` waits behind, so one sender's messages to one recipient keep their
	 * order. It does not say whether a reply is the wake turn's: use `repliesSince` with `isOwnRunEvent`.
	 */
	pendingReplyDeliveries(from: string, to: string, sinceTs: number): Promise<void>[];
	/**
	 * What runs in this session sent `to`, and queued for it still in delivery, at or after `sinceTs`, read in one
	 * step so no delivery lands between the two: `sent` is {@link sentRunsSince}; `queued` holds the runs whose
	 * reply to `to` is still in the queue, addressed to `to`'s session instance `toInstance` (or, without one, to
	 * any instance). A queued leg whose address was never resolved answers nobody, and a leg leaves `queued` in
	 * the step its sent mark is recorded. Check each run with `isOwnRunEvent`; a send queued with no run counts
	 * for none.
	 */
	repliesSince(from: string, to: string, sinceTs: number, sessionKey: string, toInstance?: string): ReplyRuns;
	onQueuedSendSettled(to: string, listener: () => void): () => void;
	/** Block until a message for `agentId` that `filter` accepts arrives; null on timeout. */
	wait(
		agentId: string,
		filter: IrcWaitFilter,
		timeoutMs: number,
		signal?: AbortSignal,
		options?: { drainPending?: boolean },
	): Promise<IrcMessage | null>;
	/**
	 * Consume the oldest pending message for `agentId` (optionally from `from`); with `instanceId`, the taker's
	 * own session-instance id, only one addressed to it (or to the name alone).
	 */
	take(agentId: string, from?: string, instanceId?: string): IrcMessage | undefined;
	/** Unread count for the local Agent Hub overlay. */
	unreadCount(agentId: string): number;
	/**
	 * Count a settled job of agent `from` owned by `to` as `from`'s reply to `to`; with `toInstance`, the owner
	 * instance the job's result was for (`AsyncJob.ownerInstanceId`).
	 */
	recordReply(from: string, to: string, toInstance?: string): void;
	/**
	 * Drop the marks of what `agentId` sent, the direct marks of what was sent
	 * to it, the other marks of what agents no longer live sent it, its
	 * buffered messages and its pending waits, which end with `null`, unless it
	 * is live; see {@link IrcBus.forgetAgent}.
	 */
	forgetAgent(agentId: string): void;
	/**
	 * Keep `agentId`'s sent and progress marks, which its wake turn's relay
	 * asks once the turn ends, through a park, kill or removal until the
	 * returned release runs; see {@link IrcBus.holdSentMarks}.
	 */
	holdSentMarks(agentId: string): () => void;
}

/**
 * The bus without `send`. It is a type of the same bus object, not a separate object: a holder of this type can
 * read marks, take and wait for messages, and hold sent marks, but cannot send a message.
 */
export type IrcBusReads = Omit<IrcBusApi, "send">;

export class IrcBus implements IrcBusApi {
	static #global: IrcBusApi | undefined;

	/** The installed bus; lazily a local {@link IrcBus} unless a worker installed a proxy. */
	static global(): IrcBusApi {
		if (!IrcBus.#global) {
			IrcBus.#global = new IrcBus();
		}
		return IrcBus.#global;
	}

	/**
	 * Install the process-global bus. Worker bootstrap only. A bus it replaces is read no more: each message it kept
	 * reached no one, so it drops them and tells each one's sender ({@link KeptMessageFate}), and it keeps nothing
	 * after that — a send still in flight through it when it is replaced tells its sender the same, instead of
	 * leaving the one copy of a report in a mailbox nobody reads.
	 */
	static installGlobal(api: IrcBusApi): void {
		const previous = IrcBus.#global;
		IrcBus.#replaceGlobal(api);
		if (previous instanceof IrcBus && previous !== api) previous.#retire();
	}

	/** Reset the global bus. Test-only: the bus it replaces keeps its mailboxes and tells no sender anything. */
	static resetGlobalForTests(): void {
		IrcBus.#replaceGlobal(undefined);
	}

	/**
	 * Make `next` the global bus. The bus it replaces stops following its
	 * registry; a worker's proxy follows none.
	 */
	static #replaceGlobal(next: IrcBusApi | undefined): void {
		const previous = IrcBus.#global;
		if (previous instanceof IrcBus && previous !== next) previous.#unsubscribe();
		IrcBus.#global = next;
	}

	/** Retire this bus: it keeps nothing from here on, and drops what it kept. */
	#retire(): void {
		this.#retired = true;
		this.#dropKept();
	}

	/** Drop every message this bus kept, each sender told it was dropped unread. */
	#dropKept(): void {
		const mailboxes = [...this.#mailboxes.values()];
		this.#mailboxes.clear();
		for (const message of mailboxes.flat()) this.#settleKept(message, false);
	}

	/**
	 * Count a settled job of agent `from` owned by `to` as `from`'s reply to
	 * `to`: the job delivers that agent's outcome, so it answers what `to`
	 * asked it before now (see {@link unansweredSends}). With no bus yet no
	 * message was ever sent, so there is nothing to answer.
	 */
	static recordReply(from: string, to: string, toInstance?: string): void {
		IrcBus.#global?.recordReply(from, to, toInstance);
	}

	/**
	 * Forget agent `agentId` once a job manager evicted the last job that ran
	 * it: the marks of what it sent, and of what was sent to it, answer nothing
	 * any more, and a later message to it (a revived agent) records fresh ones.
	 * A live sender keeps its mark of what it sent the agent, which its wake
	 * turn's relay still asks. An agent still live keeps everything until it is
	 * parked, killed or unregistered. With no bus yet nothing was recorded.
	 */
	static forgetAgent(agentId: string): void {
		IrcBus.#global?.forgetAgent(agentId);
	}

	readonly #registry: AgentRegistryApi;
	readonly #lifecycle: () => AgentLifecycleApi;
	readonly #mailboxes = new Map<string, IrcMessage[]>();
	/** Whether another bus replaced this one ({@link IrcBus.installGlobal}): it keeps no message after that. */
	#retired = false;
	/** What each kept message's sender is told once a read takes it or the bus drops it ({@link KeptMessageFate}). */
	readonly #keptFates = new WeakMap<IrcMessage, KeptMessageFate>();
	readonly #waiters = new Map<string, IrcWaiter[]>();
	/** The latest successful non-progress send per `from` → each session instance of `to`; see {@link sentSince}. */
	readonly #lastSent: InstanceMarkTable = new Map();
	/**
	 * The latest direct (non-broadcast, non-progress) send per `from` → `to`, for each asking session instance of
	 * `from`; see {@link unansweredSends}.
	 */
	readonly #lastDirect: InstanceMarkTable = new Map();
	/** The latest progress message per `from` → each session instance of `to`: a promise that a reply will follow. */
	readonly #lastProgress: InstanceMarkTable = new Map();
	/** The latest job-carried reply per agent → each session instance of its owner; see {@link IrcBus.recordReply}. */
	readonly #lastJobReply: InstanceMarkTable = new Map();
	/** Last {@link SendMark.seq} handed out, taken at reservation or inline send. */
	#sendSeq = 0;
	/** Sends awaiting their delivery; {@link forgetAgent} flags those from or to the agent it forgets. */
	readonly #inFlight = new Set<InFlightSend>();
	readonly #deliveryTails = new Map<string, Promise<void>>();
	readonly #queuedSends = new Map<number, QueuedSend>();
	readonly #queuedSendListeners = new Map<string, Set<() => void>>();
	/** Open {@link holdSentMarks} holds, by agent. */
	readonly #sentMarkHolds = new Map<string, SentMarkHold>();
	readonly #unsubscribe: () => void;

	constructor(registry: AgentRegistryApi = AgentRegistry.global(), lifecycle?: AgentLifecycleApi) {
		this.#registry = registry;
		// Lazy: the lifecycle global self-constructs against the global registry,
		// so only touch it when a parked recipient actually needs reviving.
		this.#lifecycle = () => lifecycle ?? AgentLifecycleManager.global();
		// An agent that stops being live (parked, killed, unregistered) keeps no
		// marks, so a parked agent keeps only its registry record. Every status
		// change asks; forgetAgent skips an agent that is still live.
		this.#unsubscribe = registry.onChange(event => {
			if (event.type !== "metadata_changed") this.forgetAgent(event.ref.id);
		});
	}

	/**
	 * Fire-and-forget delivery. Never blocks on the recipient generating
	 * anything: the receipt reports how the message reached the recipient
	 * (waiter/aside = "injected", idle wake = "woken", park revival =
	 * "revived"), not what they did with it.
	 *
	 * Mailbox semantics: a successfully delivered message never lingers in
	 * the recipient's mailbox — injection/wake puts the full body into their
	 * context, so buffering it too would double-deliver via a later
	 * `wait`/`inbox` and inflate unread counts. Only a failed live hand-off
	 * is buffered for the recipient to drain later.
	 *
	 * A name the registry resolves to an agent registered under another id —
	 * the transcript a pane is running, which peers know by its file name — is
	 * sent to that agent, so delivery, the receipt and the reply bookkeeping
	 * all name the agent that received it.
	 */
	async send(
		msg: IrcSend,
		orderedSignal?: AbortSignal,
		onKept?: KeptMessageFate,
		onReceipt?: (receipt: IrcDeliveryReceipt) => void,
	): Promise<IrcDeliveryReceipt> {
		const receipt = await this.#send(msg, orderedSignal, onKept);
		// Told on this thread before the send returns, so what it settles from the receipt is settled for anyone who
		// holds the receipt: the agents service settles a worker report's claim from it.
		try {
			onReceipt?.(receipt);
		} catch (error) {
			logger.warn("IrcBus: a send's receipt hook threw", {
				to: receipt.to,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return receipt;
	}

	async #send(
		{ sequence, run, fromInstance: sentFrom, ...msg }: IrcSend,
		orderedSignal?: AbortSignal,
		onKept?: KeptMessageFate,
	): Promise<IrcDeliveryReceipt> {
		const queued = sequence === undefined ? undefined : this.#queuedSends.get(sequence);
		const leg = queued?.from === msg.from ? queued.targets.get(msg.to) : undefined;
		if (sequence !== undefined && !leg) {
			return { to: msg.to, outcome: "failed", error: "Message reservation has closed." };
		}
		// The leg is addressed as its delivery says, which carries the address its sender captured.
		if (leg && msg.toInstance !== undefined) leg.address = msg.toInstance;
		try {
			// A caller that did not record the instance ids where its send started has them recorded here, as the
			// send enters the bus; resolving the name first repairs a record whose transcript a live session here runs.
			const addressed = msg.toInstance === undefined ? addressedRecord(this.#registry, msg.to) : undefined;
			const resolved = this.#registry.get(msg.to)?.id ?? msg.to;
			if (resolved !== msg.to && resolved === msg.from) return ownTranscriptRefusal(msg.to, resolved);
			const toInstance = msg.toInstance ?? refInstanceId(addressed);
			// The asker is recorded only from evidence captured where the send starts: the sender's own stamp, or,
			// for a reserved send, the asker its reservation carries. A send that enters the bus unstamped and
			// unreserved carries no proof of who sent it (another conversation may hold the name by now), so its asker
			// stays unknown and counts for every caller by name.
			const fromInstance = sentFrom === null ? undefined : (sentFrom ?? queued?.fromInstance);
			const message: IrcMessage = {
				...msg,
				to: resolved,
				...(toInstance !== undefined ? { toInstance } : {}),
				...(fromInstance !== undefined ? { fromInstance } : {}),
				id: Snowflake.next(),
				ts: queued?.at ?? Date.now(),
			};
			const mark: SendMark = {
				ts: message.ts,
				seq: sequence ?? ++this.#sendSeq,
				...(message.fromInstance !== undefined ? { fromInstance: message.fromInstance } : {}),
				...(message.toInstance !== undefined ? { toInstance: message.toInstance } : {}),
			};
			const hold = this.#sentMarkHolds.get(message.from);
			const flight: InFlightSend = {
				from: message.from,
				to: message.to,
				fromForgotten: false,
				toForgotten: false,
				...(onKept ? { onKept } : {}),
			};
			this.#inFlight.add(flight);
			let receipt: IrcDeliveryReceipt;
			try {
				if (leg) await this.#waitForEarlierSends(message, mark.seq, leg);
				receipt = await this.#deliver(message, flight, orderedSignal);
			} finally {
				this.#inFlight.delete(flight);
			}
			// An agent forgotten during delivery records nothing after it parks, unless its sent marks are held.
			if (receipt.outcome === "failed" || (flight.fromForgotten && !this.#keepsSentMarks(message.from))) {
				return receipt;
			}
			const recipientForgotten = flight.toForgotten && !isLive(this.#registry.get(flight.to));
			if (recipientForgotten && !this.#keepsSentMarks(message.from)) return receipt;
			// The receipt names who received it: the lifecycle can readdress the message.
			if (message.progress) {
				this.#recordSent(this.#lastProgress, message.from, receipt.to, { ...mark, run }, hold);
			} else {
				this.#recordSent(this.#lastSent, message.from, receipt.to, { ...mark, run }, hold);
				// A sender that is no conversation (`fromInstance: null`) asks no conversation's question.
				if (!recipientForgotten && !message.broadcast && !message.wakeRelay && sentFrom !== null) {
					this.#recordByInstance(this.#lastDirect, message.from, receipt.to, mark.fromInstance, mark);
				}
			}
			return receipt;
		} finally {
			if (leg) {
				leg.ended = true;
				leg.done.resolve();
			}
		}
	}

	#recordSent(
		table: InstanceMarkTable,
		from: string,
		to: string,
		mark: SendMark,
		hold: SentMarkHold | undefined,
	): void {
		this.#recordByInstance(table, from, to, mark.toInstance, mark);
		// A later run can overwrite the latest mark while the wake is still settling.
		if (!hold || mark.seq <= hold.afterSequence || !mark.run) return;
		let marks = hold.marks.get(to);
		if (!marks) {
			marks = new Map();
			hold.marks.set(to, marks);
		}
		// One mark per recipient instance within a sending run: a later send of the run to another conversation of
		// `to` must not hide its send to this one, which `sentRunsSince` asks about by instance.
		const key = `${mark.run.sessionKey}:${mark.run.run}:${mark.toInstance ?? ""}`;
		if ((marks.get(key)?.seq ?? 0) < mark.seq) marks.set(key, mark);
	}

	/** Keep `mark` as the latest send from `from` to `to` for session instance `instance` ({@link InstanceMarkTable}). */
	#recordByInstance(
		table: InstanceMarkTable,
		from: string,
		to: string,
		instance: string | undefined,
		mark: SendMark,
	): void {
		let sent = table.get(from);
		if (!sent) {
			sent = new Map();
			table.set(from, sent);
		}
		let byInstance = sent.get(to);
		if (!byInstance) {
			byInstance = new Map();
			sent.set(to, byInstance);
		}
		const key = instance ?? "";
		// Deliveries can settle out of order; keep the latest send for this instance.
		if ((byInstance.get(key)?.seq ?? 0) < mark.seq) byInstance.set(key, mark);
	}

	/**
	 * Instance half of {@link IrcBus.recordReply}: records the job-carried reply on this bus; with `toInstance`,
	 * the owner instance the job's result was for (`AsyncJob.ownerInstanceId`).
	 */
	recordReply(from: string, to: string, toInstance?: string): void {
		this.#recordByInstance(this.#lastJobReply, from, to, toInstance, {
			ts: Date.now(),
			seq: ++this.#sendSeq,
			...(toInstance !== undefined ? { toInstance } : {}),
		});
	}

	/**
	 * Instance half of {@link IrcBus.forgetAgent}: drops the agent's row from
	 * each mark table; its entry in every other agent's direct and job-reply
	 * rows, and in the sent and progress rows of every agent not live; each row
	 * left empty; its mailbox; and its pending waits, which end with `null` as a
	 * timeout does. A live agent (`running` or `idle`: it has a session) keeps
	 * its marks, mail and waits, as a turn of it may still read them after the
	 * turn has gone idle: the wake-turn relay asks {@link repliesSince} (a worker
	 * older than this bus asks {@link sentSince}). For
	 * the same reason a live sender keeps its sent and progress marks for the
	 * forgotten agent, so a waker that parked during the turn that answered it
	 * is not sent that answer again, which would revive it; those go once the
	 * sender itself is forgotten. An agent whose sent marks are held
	 * ({@link holdSentMarks}: its wake turn's relay has yet to ask them) keeps
	 * its sent and progress rows, and is a sender that keeps them for a
	 * forgotten agent too, until the hold is released. The direct marks go on
	 * both sides at once, so {@link unansweredSends} never meets a question
	 * whose answer was dropped, and a question the agent asks once revived
	 * orders after every mark kept for it ({@link SendMark.seq}). Nothing goes
	 * until this bus's registry reports the agent parked, aborted or gone. A
	 * send still delivering from it then records no mark unless its sent marks
	 * are held; one still delivering to it records only a live or held sender's
	 * sent or progress mark, no direct mark, and buffers nothing for it.
	 */
	forgetAgent(agentId: string): void {
		if (isLive(this.#registry.get(agentId))) return;
		const held = this.#sentMarkHolds.has(agentId);
		for (const table of [this.#lastSent, this.#lastDirect, this.#lastProgress, this.#lastJobReply]) {
			const sendersKeep = table === this.#lastSent || table === this.#lastProgress;
			if (!(held && sendersKeep)) table.delete(agentId);
			for (const [from, marks] of table) {
				if (sendersKeep && this.#keepsSentMarks(from)) continue;
				if (marks.delete(agentId) && marks.size === 0) table.delete(from);
			}
		}
		const mailbox = this.#mailboxes.get(agentId);
		this.#mailboxes.delete(agentId);
		// A kept message dropped unread reached no one: its sender learns that (a report hands its claim back).
		for (const message of mailbox ?? []) this.#settleKept(message, false);
		const waiters = this.#waiters.get(agentId);
		this.#waiters.delete(agentId);
		for (const waiter of waiters ?? []) waiter.cancel();
		for (const flight of this.#inFlight) {
			if (flight.from === agentId) flight.fromForgotten = true;
			if (flight.to === agentId) flight.toForgotten = true;
		}
	}

	/**
	 * Keep `agentId`'s sent and progress marks until the returned release
	 * runs, whether the agent stays live or not: the task executor holds them
	 * through a wake turn, whose relay asks {@link repliesSince} (an older
	 * worker's asks {@link sentSince}) once the turn's owned work has settled,
	 * and the idle TTL can park the agent before then.
	 * Without the hold, forgetting the parked agent drops its mark of the
	 * answer it sent its waker, and the relay sends that answer again, reviving
	 * a parked waker. The last release forgets what a forgotten agent kept;
	 * releasing twice does nothing.
	 */
	holdSentMarks(agentId: string): () => void {
		const hold = this.#sentMarkHolds.get(agentId) ?? { count: 0, afterSequence: this.#sendSeq, marks: new Map() };
		hold.count++;
		this.#sentMarkHolds.set(agentId, hold);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (--hold.count > 0) return;
			this.#sentMarkHolds.delete(agentId);
			this.forgetAgent(agentId);
		};
	}

	/** Whether `agentId` keeps its sent and progress marks: it is live, or they are held ({@link holdSentMarks}). */
	#keepsSentMarks(agentId: string): boolean {
		return this.#sentMarkHolds.has(agentId) || isLive(this.#registry.get(agentId));
	}

	/**
	 * Superseded for wake-turn ownership. This checks only sender, recipient, and time, including progress; with
	 * `toInstance`, only a send to that session instance of `to` (or one addressed by name) counts.
	 * At this revision, no production code in `src` calls it outside the RPC bridge. Older workers still call
	 * it over RPC, where removing the handler makes their calls fail. Use `sentRunsSince` with
	 * `isOwnRunEvent` to check whether a send belongs to the wake turn.
	 */
	sentSince(from: string, to: string, sinceTs: number, toInstance?: string): boolean {
		// No mark is no send, at every cutoff: a negative one must not read an absent mark as a timestamp.
		return [this.#lastSent, this.#lastProgress].some(table => {
			const mark = latestMarkTo(table, from, to, toInstance);
			return mark !== undefined && mark.ts >= sinceTs;
		});
	}

	sentRunsSince(from: string, to: string, sinceTs: number, sessionKey: string, toInstance?: string): number[] {
		// A run that sent several instances of `to` counts once.
		const runs = new Set<number>();
		for (const mark of this.#sentMarkHolds.get(from)?.marks.get(to)?.values() ?? []) {
			// A send to another session instance of `to` did not answer this one (`markTo`).
			if (mark.ts >= sinceTs && mark.run?.sessionKey === sessionKey && markTo(mark, toInstance)) {
				runs.add(mark.run.run);
			}
		}
		return [...runs];
	}

	trackQueuedSend(
		from: string,
		targets: string[],
		settled: Promise<void>,
		{
			broadcast = false,
			sessionFileHint,
			lookupRoot,
			wakeRelay = false,
			run,
			toInstances,
			fromInstance,
		}: QueuedSendOptions = {},
	): number {
		const legs = new Map<string, QueuedRecipient>();
		for (const target of targets) {
			const ref = this.#registry.get(target);
			legs.set(target, {
				id: ref?.id ?? target,
				journal: ref?.sessionFile ?? null,
				address: toInstances && Object.hasOwn(toInstances, target) ? toInstances[target] : undefined,
				ended: false,
				done: Promise.withResolvers<void>(),
				matchAlias:
					!ref && sessionFileHint ? persistedJournalAliasMatcher(sessionFileHint, target, lookupRoot) : undefined,
			});
		}
		const seq = ++this.#sendSeq;
		this.#queuedSends.set(seq, { from, fromInstance, at: Date.now(), broadcast, wakeRelay, targets: legs, run });
		const finish = () => {
			this.#queuedSends.delete(seq);
			for (const [target, leg] of legs) {
				leg.ended = true;
				leg.done.resolve();
				if (broadcast) continue;
				const recipients = new Set(leg.probes?.keys());
				recipients.add(this.#registry.get(target)?.id ?? target);
				for (const recipient of recipients) this.#notifyQueuedSendChanged(from, recipient);
			}
		};
		// A dead worker rejects its exported promise, which also ends the obligation.
		void settled.then(finish, finish);
		return seq;
	}

	#notifyQueuedSendChanged(from: string, to: string): void {
		for (const listener of this.#queuedSendListeners.get(to) ?? []) {
			try {
				listener();
			} catch (error) {
				logger.warn("IRC queued send listener failed", { from, to, error: String(error) });
			}
		}
	}

	/**
	 * Whether leg `target` of a queued send goes to `to`. `wait` is set while it may (ordering waits on it) and
	 * settles when the leg's delivery ends, also while an alias probe of it is still running. `resolved` is set once
	 * the leg is known to go to `to`: at once for a leg addressed to `to`, and for a leg that may be an alias of
	 * `to` only after its probe matched. Undefined: it does not go to `to`.
	 */
	#deliveryTo(
		from: string,
		target: string,
		leg: QueuedRecipient,
		to: string,
		journal: string | null,
		mayBeAlias: boolean,
	): { wait: Promise<void>; resolved: boolean } | undefined {
		const ref = this.#registry.get(target);
		if (samePersistedPeer(ref?.id ?? leg.id, to, ref?.sessionFile ?? leg.journal, journal)) {
			return { wait: leg.done.promise, resolved: true };
		}
		const matchAlias = leg.matchAlias;
		if (ref || !mayBeAlias || !journal || !matchAlias) return undefined;
		const probes = (leg.probes ??= new Map());
		const cached = probes.get(to);
		if (cached?.journal === journal)
			return cached.missed ? undefined : { wait: cached.wait, resolved: cached.matched };
		const probe: AliasProbe = {
			journal,
			missed: false,
			matched: false,
			// The leg's end ends the wait too: a settled leg is in flight no longer, whether or not its alias resolved.
			wait: Promise.race([
				leg.done.promise,
				matchAlias(journal)
					.catch(() => false)
					.then(matches => {
						const bound = this.#registry.get(target);
						if (bound ? samePersistedPeer(bound.id, to, bound.sessionFile, journal) : matches) {
							probe.matched = true;
							return leg.done.promise;
						}
						probe.missed = true;
						this.#notifyQueuedSendChanged(from, to);
					}),
			]),
		};
		probes.set(to, probe);
		return { wait: probe.wait, resolved: false };
	}

	pendingReplyDeliveries(from: string, to: string, sinceTs: number): Promise<void>[] {
		return this.#pendingReplies(from, to, sinceTs).map(reply => reply.wait);
	}

	repliesSince(from: string, to: string, sinceTs: number, sessionKey: string, toInstance?: string): ReplyRuns {
		// A run that queued several instances of `to` counts once.
		const queued = new Set<number>();
		for (const reply of this.#pendingReplies(from, to, sinceTs)) {
			const run = reply.queued.run;
			// A leg not known to go to `to` (a speculative alias wait), or never addressed, answers nobody; one
			// addressed to another session instance of `to` does not answer this one (`markTo`).
			if (run?.sessionKey !== sessionKey || !reply.resolved || reply.leg.address === undefined) continue;
			if (markTo({ toInstance: reply.leg.address }, toInstance)) queued.add(run.run);
		}
		return { sent: this.sentRunsSince(from, to, sinceTs, sessionKey, toInstance), queued: [...queued] };
	}

	/**
	 * Each leg of a queued explicit reply from `from` to `to` whose delivery has not ended ({@link #deliveryTo}). A
	 * leg that was received is in the sent tables instead ({@link QueuedRecipient.ended}). Ordering waits on every
	 * such leg; ownership asks only the resolved ones.
	 */
	#pendingReplies(
		from: string,
		to: string,
		sinceTs: number,
		afterSequence?: number,
	): Array<{ queued: QueuedSend; leg: QueuedRecipient; wait: Promise<void>; resolved: boolean }> {
		const replies: Array<{ queued: QueuedSend; leg: QueuedRecipient; wait: Promise<void>; resolved: boolean }> = [];
		const ref = this.#registry.get(to);
		for (const [seq, queued] of this.#queuedSends) {
			if (queued.from !== from || queued.broadcast || queued.at < sinceTs) continue;
			if (afterSequence === undefined ? queued.wakeRelay : seq <= afterSequence) continue;
			for (const [target, leg] of queued.targets) {
				if (leg.ended) continue;
				const delivery = this.#deliveryTo(from, target, leg, to, ref?.sessionFile ?? null, Boolean(ref?.session));
				if (delivery) replies.push({ queued, leg, ...delivery });
			}
		}
		return replies;
	}

	async #waitForEarlierSends(message: IrcMessage, sequence: number, recipient: QueuedRecipient): Promise<void> {
		const deliveries: Promise<void>[] = [];
		const ref = this.#registry.get(message.to);
		const journal = ref?.sessionFile ?? recipient.journal;
		for (const [seq, earlier] of this.#queuedSends) {
			if (seq >= sequence) break;
			if (earlier.from !== message.from) continue;
			for (const [target, leg] of earlier.targets) {
				const wait =
					leg.id === recipient.id
						? leg.done.promise
						: this.#deliveryTo(earlier.from, target, leg, message.to, journal, Boolean(ref?.session))?.wait;
				if (wait) deliveries.push(wait);
			}
		}
		await Promise.all(deliveries);
	}

	onQueuedSendSettled(to: string, listener: () => void): () => void {
		let listeners = this.#queuedSendListeners.get(to);
		if (!listeners) this.#queuedSendListeners.set(to, (listeners = new Set()));
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0) this.#queuedSendListeners.delete(to);
		};
	}

	/**
	 * Agents `from` messaged directly at or after `sinceTs` that have not
	 * answered since, with when the latest of those messages went out: the
	 * replies a `wait` can block for. A message back answers, and so does a
	 * settled job of the agent `from` owns, which delivers its result. Progress
	 * answers nothing; it marks the request `promised`, and from then on only
	 * an explicit message answers it (a job settling the turn that sent the
	 * progress must not). "Since" is by send order, not timestamp, so an answer
	 * to an earlier question never settles a later one sent within the same
	 * millisecond.
	 *
	 * With `fromInstance`, the asking session instance: each name pair answers
	 * with the latest question that instance asked (or that recorded no asker),
	 * not with one another conversation of `from`'s name asked, whose answer goes
	 * to that conversation. The questions are kept per asking instance, so one
	 * another conversation asks later never hides this caller's. A replacement's
	 * run can start in the same millisecond as its predecessor's question, so
	 * `sinceTs` cannot tell the two apart. An answer, a progress note or a reply
	 * in delivery addressed to another conversation of the name neither answers
	 * the question nor promises it a reply (`markTo`); a question sent by name is
	 * answered toward the caller. Without `fromInstance`, the latest question of
	 * the pair, as before.
	 */
	unansweredSends(from: string, sinceTs: number, fromInstance?: string): UnansweredSend[] {
		const sends = this.#lastDirect.get(from);
		if (!sends) return [];
		const unanswered: UnansweredSend[] = [];
		for (const [to, byAsker] of sends) {
			const sent = latestQuestionOf(byAsker, fromInstance);
			if (!sent || sent.ts < sinceTs) continue;
			// An answer counts only toward the session instance that asked: the latest answer to that instance, also
			// when the answerer has since messaged another conversation of the asker's name (`latestMarkTo`); a
			// question sent by name, only toward the asker's.
			const asker = sent.fromInstance ?? fromInstance;
			const after = (table: InstanceMarkTable) => {
				const reply = latestMarkTo(table, to, from, asker);
				return reply !== undefined && reply.seq > sent.seq;
			};
			const promised = after(this.#lastProgress);
			if (after(this.#lastSent) || (!promised && after(this.#lastJobReply))) continue;
			const row: UnansweredSend = { to, sentAt: sent.ts, promised };
			// A leg not addressed yet may still be for the asker (`markTo`).
			const inDelivery = this.#pendingReplies(to, from, Number.NEGATIVE_INFINITY, sent.seq);
			if (inDelivery.some(reply => markTo({ toInstance: reply.leg.address }, asker))) row.pendingReply = true;
			unanswered.push(row);
		}
		return unanswered;
	}

	/**
	 * Why `to` no longer runs for a broadcast leg: it has no record (`removed`), was killed (`aborted`: `stopped`), or
	 * parked or began to park under the lifecycle that manages this bus's registry (`parked`, see {@link #deliver}).
	 * Undefined while it may still take the leg.
	 */
	#broadcastStop(to: string): BroadcastStopReason | undefined {
		const ref = this.#registry.get(to);
		if (!ref) return "removed";
		if (ref.status === "aborted") return "stopped";
		if (ref.status === "parked") return "parked";
		const lifecycle = this.#lifecycle();
		return lifecycle.manages(this.#registry) && lifecycle.isParking(to) ? "parked" : undefined;
	}

	/**
	 * The stop refusal of a broadcast leg whose recipient no longer runs ({@link #broadcastStop}), or of one whose
	 * recipient a registry change left not live during this delivery (`flight.toForgotten`), even if a later revive
	 * made it live again. Undefined for a leg that goes on, and for any message that is not a broadcast.
	 */
	#broadcastStopRefusal(message: IrcMessage, flight?: InFlightSend): IrcDeliveryReceipt | undefined {
		if (message.broadcast !== true) return undefined;
		const reason = this.#broadcastStop(message.to) ?? (flight?.toForgotten ? "stopped" : undefined);
		return reason === undefined ? undefined : broadcastStoppedRefusal(message.to, reason);
	}

	async #deliver(
		incoming: IrcMessage,
		flight: InFlightSend,
		orderedSignal?: AbortSignal,
	): Promise<IrcDeliveryReceipt> {
		orderedSignal?.throwIfAborted();
		let message = incoming;
		// A broadcast reaches only the agents running when it is sent, and it starts none: a leg whose recipient
		// parked, began to park, was killed or was removed after the send is not revived, and nothing is kept for
		// it. Checked before the lookup below, so a removed recipient is a named skip, not an unknown agent.
		const stopped = this.#broadcastStopRefusal(message);
		if (stopped) return stopped;
		const ref = this.#registry.get(message.to);
		if (!ref) {
			return {
				to: message.to,
				outcome: "failed",
				error:
					suppressedTranscriptNote(message.to) ??
					`Unknown agent "${message.to}" — check the subagent roster or read history:// for known peers.`,
			};
		}
		// Advisor refs are observability-only transcripts, never messageable peers.
		if (ref.kind === "advisor") {
			return {
				to: message.to,
				outcome: "failed",
				error: `Agent "${message.to}" is a read-only advisor transcript and cannot be messaged.`,
			};
		}

		// A `parked` or killed (`aborted`) recipient always needs the lifecycle to
		// revive it from its transcript — this is read from *this* bus's registry,
		// so it holds for any registry. The mid-park / adopted checks below query
		// the lifecycle's own state, which only describes the registry it manages:
		// consult them only when the lifecycle owns this bus's registry, otherwise
		// a custom-registry bus (fallen back to the global manager) would gate a
		// live recipient on unrelated global park state. Main/non-adopted live
		// peers skip the gate, and pending waiters still win without a session.
		const lifecycle = this.#lifecycle();
		const lifecycleOwnsRegistry = lifecycle.manages(this.#registry);
		const needsLifecycleGate =
			ref.status === "parked" ||
			ref.status === "aborted" ||
			(lifecycleOwnsRegistry && (lifecycle.isParking(message.to) || lifecycle.has(message.to)));

		let revived = false;
		let live: AgentSessionHandle | undefined;
		if (needsLifecycleGate) {
			try {
				// Only the record the send was addressed to is reopened or revived, never one that took its name.
				const target = await lifecycle.ensureLiveTarget(message.to, undefined, { instanceId: message.toInstance });
				revived = target.revived;
				live = target.session;
				// The lifecycle can answer under another id: a ref left on the
				// journal of a session running here resolves to that session.
				if (target.agentId !== message.to) {
					if (target.agentId === message.from) return ownTranscriptRefusal(message.to, target.agentId);
					// The repair decided the endpoint: the name meant the agent running that journal, so the
					// message is bound to that session's instance from here, not to the record it was addressed to.
					const rebound = target.session.instanceId ?? refInstanceId(this.#registry.get(target.agentId));
					message = { ...message, to: target.agentId, ...(rebound !== undefined ? { toInstance: rebound } : {}) };
					// forgetAgent matches the agent the message now goes to.
					flight.to = target.agentId;
				}
			} catch (error) {
				// Not revivable / released / revive failed. Do not buffer: a permanent
				// failure must not inflate unread counts or pretend delivery is pending.
				return {
					to: message.to,
					outcome: "failed",
					error: error instanceof Error ? error.message : String(error),
				};
			}
		}

		if (!orderedSignal) return this.#handOff(message, flight, revived, live);
		return inOrder(this.#deliveryTails, JSON.stringify([message.from, message.to]), () => {
			orderedSignal.throwIfAborted();
			return this.#handOff(message, flight, revived, live);
		});
	}

	async #handOff(
		message: IrcMessage,
		flight: InFlightSend,
		revived: boolean,
		live?: AgentSessionHandle,
	): Promise<IrcDeliveryReceipt> {
		// A broadcast leg checks its recipient again after the awaits before this hand-off: an Agent Hub kill that
		// marked it `aborted` while the bus awaited its live handle has detached that handle. A registry change that
		// left it not live meanwhile (`toForgotten`) stops the leg too, even if a later revive made it live again.
		const stopped = this.#broadcastStopRefusal(message, flight);
		if (stopped) return stopped;
		// A pending `wait` from the recipient consumes the message directly —
		// it is returned from their irc tool call and never hits the inbox or
		// the session injection path. Only a wait of the instance the send was
		// addressed to takes it ({@link IrcWaitFilter.instanceId}), and one with a
		// hand-off ({@link IrcWaitFilter.admit}) takes it only once its session
		// admitted it there: the receipt waits for that.
		const waiter = this.#takeMatchingWaiter(message);
		if (waiter?.filter.admit) {
			let delivery: IrcSessionDelivery;
			try {
				delivery = await waiter.filter.admit(message);
			} catch (error) {
				this.#reinstateWaiter(message.to, waiter);
				return { to: message.to, outcome: "failed", error: error instanceof Error ? error.message : String(error) };
			}
			if (delivery === "refused" || delivery === "stopped") {
				this.#reinstateWaiter(message.to, waiter);
				return delivery === "stopped"
					? broadcastStoppedRefusal(message.to, this.#broadcastStop(message.to) ?? "stopped")
					: instanceChangedRefusal(message.to);
			}
			// The wait ended (timed out, aborted, or its signal fired) while admission was in flight: the message
			// never reached it, so `waiter.resolve` below would be a no-op and the body would be lost. Keep it in
			// the mailbox for a later wait/inbox and report failure, so the sender is not told of a delivery that
			// did not happen. The error says which it was: a bus another replaced keeps nothing, and a kept copy
			// the recipient's next read returns.
			if (!waiter.active()) {
				const kept = this.#enqueue(message, flight.onKept);
				return {
					to: message.to,
					outcome: "failed",
					error:
						`Agent "${message.to}"'s wait ended before the message was delivered; ` +
						(kept ? "it was kept for a later read." : "no mailbox kept it."),
					...(kept ? { kept: true as const } : {}),
				};
			}
			waiter.resolve(message);
			this.#relayToMainUi(message);
			return { to: message.to, outcome: revived ? "revived" : delivery };
		}
		if (waiter) {
			waiter.resolve(message);
			this.#relayToMainUi(message);
			return { to: message.to, outcome: revived ? "revived" : "injected" };
		}

		const holder = this.#registry.get(message.to);
		const session = live ?? holder?.session;
		if (!session) {
			return { to: message.to, outcome: "failed", error: `Agent "${message.to}" has no live session.` };
		}
		// A handle that reports no instance of its own (a mirror before its home thread's first state) is checked
		// here against its record, which keeps the id the session was created with.
		if (message.toInstance !== undefined && session.instanceId === undefined) {
			const recorded = holder?.session === session ? refInstanceId(holder) : undefined;
			if (recorded !== message.toInstance) return instanceChangedRefusal(message.to);
		}

		try {
			// The session admits the message only while it is the instance the send was addressed to,
			// checked on its own thread.
			const delivery = await session.deliverIrcMessage(message);
			// Refused: nothing was delivered, and nothing is kept for a later holder of the name. Stopped: the
			// session's agent stopped running while the leg waited for admission, and a broadcast starts no agent.
			if (delivery === "refused") return instanceChangedRefusal(message.to);
			if (delivery === "stopped") {
				return broadcastStoppedRefusal(message.to, this.#broadcastStop(message.to) ?? "stopped");
			}
			this.#relayToMainUi(message);
			return { to: message.to, outcome: revived ? "revived" : delivery };
		} catch (error) {
			// A broadcast leg the session rejected after its agent stopped running (an Agent Hub kill closed the
			// worker's link, or disposed the session while it admitted the leg) is that stop: the leg is a named skip,
			// the broadcast's other legs still deliver, and nothing is kept for it.
			const stopped = this.#broadcastStopRefusal(message, flight);
			if (stopped) return stopped;
			// Live hand-off failed (e.g. recipient disposed mid-shutdown): buffer
			// the message so a later `wait`/`inbox` from the recipient can still
			// pick it up. The receipt stays "failed" — the recipient has not
			// seen it — and says it was kept. A recipient forgotten during this
			// delivery and not live again keeps no mailbox (see forgetAgent), so
			// nothing is buffered; neither does a bus another replaced, which
			// nothing reads any more (see installGlobal).
			const kept = !this.#retired && (!flight.toForgotten || isLive(this.#registry.get(message.to)));
			if (kept) this.#enqueue(message, flight.onKept);
			return {
				to: message.to,
				outcome: "failed",
				error: error instanceof Error ? error.message : String(error),
				...(kept ? { kept: true as const } : {}),
			};
		}
	}

	/**
	 * Block until a message for `agentId` that `filter` accepts arrives;
	 * consume + return it. Null on timeout (`timeoutMs <= 0` waits
	 * forever). Rejects when `signal` aborts. By default, already-buffered
	 * mail satisfies the wait before parking a future waiter; callers that
	 * need a strictly future reply can disable that drain.
	 */
	async wait(
		agentId: string,
		filter: IrcWaitFilter,
		timeoutMs: number,
		signal?: AbortSignal,
		options?: { drainPending?: boolean },
	): Promise<IrcMessage | null> {
		if (signal?.aborted) {
			throw signal.reason instanceof Error ? signal.reason : new Error("IRC wait aborted");
		}

		if (options?.drainPending !== false) {
			// Already-pending mail satisfies the wait without parking a waiter.
			const pending = this.#takeFromMailbox(agentId, msg => ircWaitAccepts(filter, msg));
			if (pending) return pending;
		}

		const { promise, resolve, reject } = Promise.withResolvers<IrcMessage | null>();
		let timer: NodeJS.Timeout | undefined;
		let onAbort: (() => void) | undefined;

		let settled = false;
		const settle = (
			outcome: { kind: "message"; msg: IrcMessage } | { kind: "timeout" } | { kind: "abort"; error: Error },
		): void => {
			settled = true;
			cleanup();
			if (outcome.kind === "message") {
				resolve(outcome.msg);
			} else if (outcome.kind === "timeout") {
				resolve(null);
			} else {
				reject(outcome.error);
			}
		};

		const cleanup = (): void => {
			this.#removeWaiter(agentId, waiter);
			clearTimeout(timer);
			if (signal && onAbort) signal.removeEventListener("abort", onAbort);
		};

		const waiter: IrcWaiter = {
			filter,
			resolve: msg => settle({ kind: "message", msg }),
			cancel: () => settle({ kind: "timeout" }),
			active: () => !settled,
		};

		if (signal) {
			onAbort = () =>
				settle({
					kind: "abort",
					error: signal.reason instanceof Error ? signal.reason : new Error("IRC wait aborted"),
				});
			signal.addEventListener("abort", onAbort, { once: true });
		}
		if (timeoutMs > 0) {
			timer = setTimeout(() => settle({ kind: "timeout" }), timeoutMs);
			timer.unref?.();
		}

		let waiters = this.#waiters.get(agentId);
		if (!waiters) {
			waiters = [];
			this.#waiters.set(agentId, waiters);
		}
		waiters.push(waiter);

		return promise;
	}

	/**
	 * Consume the OLDEST pending message for `agentId` (optionally restricted
	 * to `from`), leaving the rest of the mailbox intact. This is the exact
	 * atomic step `wait` performs on entry, exposed for callers that must not
	 * block without draining the entire backlog. With `instanceId`, the taker's
	 * own session-instance id, a message addressed to another instance stays.
	 */
	take(agentId: string, from?: string, instanceId?: string): IrcMessage | undefined {
		return this.#takeFromMailbox(
			agentId,
			msg => (from === undefined || msg.from === from) && addressedTo(msg, instanceId),
		);
	}

	/** Unread count for the local Agent Hub overlay. */
	unreadCount(agentId: string): number {
		return this.#mailboxes.get(agentId)?.length ?? 0;
	}

	/**
	 * Keep `message` for `message.to`'s next read, and return whether this bus kept it. A bus another replaced keeps
	 * nothing ({@link IrcBus.installGlobal}): nothing reads it any more, so the sender is told at once that its copy
	 * reached no one, as it is for a copy this bus drops.
	 */
	#enqueue(message: IrcMessage, onKept?: KeptMessageFate): boolean {
		if (this.#retired) {
			if (onKept) {
				this.#keptFates.set(message, onKept);
				this.#settleKept(message, false);
			}
			return false;
		}
		let mailbox = this.#mailboxes.get(message.to);
		if (!mailbox) {
			mailbox = [];
			this.#mailboxes.set(message.to, mailbox);
		}
		mailbox.push(message);
		if (onKept) this.#keptFates.set(message, onKept);
		if (mailbox.length > MAILBOX_CAP) {
			const dropped = mailbox.shift();
			logger.debug("IrcBus: mailbox full, dropped oldest message", {
				agentId: message.to,
				droppedId: dropped?.id,
				droppedFrom: dropped?.from,
			});
			if (dropped) this.#settleKept(dropped, false);
		}
		return true;
	}

	/** Tell a kept message's sender, once, whether a read took it (`read`) or the bus dropped it unread. */
	#settleKept(message: IrcMessage, read: boolean): void {
		const fate = this.#keptFates.get(message);
		if (!fate) return;
		this.#keptFates.delete(message);
		try {
			fate(read);
		} catch (error) {
			logger.warn("IrcBus: a kept message's sender could not be told its fate", {
				id: message.id,
				read,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** Resolve the OLDEST waiter for the recipient whose filter accepts `message`. */
	#takeMatchingWaiter(message: IrcMessage): IrcWaiter | undefined {
		const waiters = this.#waiters.get(message.to);
		if (!waiters) return undefined;
		const index = waiters.findIndex(waiter => ircWaitAccepts(waiter.filter, message));
		if (index === -1) return undefined;
		const [waiter] = waiters.splice(index, 1);
		if (waiters.length === 0) this.#waiters.delete(message.to);
		return waiter;
	}

	/** Put back, first in line, a waiter whose session did not admit the message it was offered. */
	#reinstateWaiter(agentId: string, waiter: IrcWaiter): void {
		if (!waiter.active()) return;
		let waiters = this.#waiters.get(agentId);
		if (!waiters) this.#waiters.set(agentId, (waiters = []));
		waiters.unshift(waiter);
	}

	#removeWaiter(agentId: string, waiter: IrcWaiter): void {
		const waiters = this.#waiters.get(agentId);
		if (!waiters) return;
		const index = waiters.indexOf(waiter);
		if (index !== -1) waiters.splice(index, 1);
		if (waiters.length === 0) this.#waiters.delete(agentId);
	}

	#takeFromMailbox(agentId: string, accepts: (msg: IrcMessage) => boolean): IrcMessage | undefined {
		const mailbox = this.#mailboxes.get(agentId);
		if (!mailbox) return undefined;
		const index = mailbox.findIndex(accepts);
		if (index === -1) return undefined;
		const [message] = mailbox.splice(index, 1);
		if (mailbox.length === 0) this.#mailboxes.delete(agentId);
		if (message) this.#settleKept(message, true);
		return message;
	}

	/**
	 * Surface agent↔agent traffic as a display-only card on the main session
	 * UI. Skipped when the main agent is either endpoint: as recipient its
	 * own `deliverIrcMessage` (or `wait` tool result) already shows the
	 * message, and as sender the irc send tool call already rendered the
	 * outbound body — relaying it again would duplicate it in the transcript.
	 */
	#relayToMainUi(message: IrcMessage): void {
		if (message.to === MAIN_AGENT_ID || message.from === MAIN_AGENT_ID) return;
		const mainSession = this.#registry.get(MAIN_AGENT_ID)?.session;
		if (!mainSession) return;
		const record: CustomMessage = {
			role: "custom",
			customType: "irc:relay",
			content: `[IRC \`${message.from}\` → \`${message.to}\`]\n\n${message.body}`,
			display: true,
			details: { from: message.from, to: message.to, body: message.body },
			attribution: "agent",
			timestamp: message.ts,
		};
		try {
			mainSession.emitIrcRelayObservation(record);
		} catch (error) {
			// Display-only forwarding must never affect delivery semantics.
			logger.debug("IrcBus: main UI relay failed", { to: message.to, error: String(error) });
		}
	}
}

/** The process-global bus ({@link IrcBus.global}) as {@link IrcBusReads}: for code that reads the bus and does not send. */
export function ircBusReads(): IrcBusReads {
	return IrcBus.global();
}

/**
 * A sender for a woken subagent's relay to its waker: each call sends `msg` on the process-global bus that is
 * installed at the time of the call ({@link IrcBus.global}). The relay binds it once and sends only through it.
 */
export function wakeRelaySender(): IrcBusApi["send"] {
	return (msg, orderedSignal, onKept) => IrcBus.global().send(msg, orderedSignal, onKept);
}
