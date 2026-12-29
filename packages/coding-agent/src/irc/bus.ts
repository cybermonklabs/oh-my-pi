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
 * Why a message reached nobody when the recipient is the session it was addressed to: that session admits
 * nothing now and said why ({@link AgentSession.deliverIrcMessage}), as a held write's refusal does.
 */
function admissionClosedRefusal(to: string, reason: string): IrcDeliveryReceipt {
	return { to, outcome: "failed", error: `"${to}" did not take the message: ${reason}` };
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

/**
 * The agent a message addressed to `name` reaches: the agent the registry resolves the name to, registered under
 * another id when `name` is a live alias of it (the transcript a pane runs, which peers know by its file name), else
 * `name` itself. The bus delivers under this id, and an `agent://` write reads what its send answers by it
 * ({@link IrcSend.answers}), so both name the same agent.
 */
export function ircRecipientId(registry: Pick<AgentRegistryApi, "get">, name: string): string {
	return registry.get(name)?.id ?? name;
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

/** A send awaiting its delivery, and whether the bus forgot either end meanwhile (see {@link IrcBus.forgetAgent}). */
interface InFlightSend {
	from: string;
	to: string;
	fromForgotten: boolean;
	toForgotten: boolean;
}

/** Mailbox cap per agent; oldest messages are dropped beyond it. */
const MAILBOX_CAP = 100;

/**
 * Answer marks kept per agent ({@link IrcBusApi.answered}), counted over every message and every agent and session
 * instance its answers reached; the oldest marks go beyond it. A run's end reads them for the messages that run took,
 * so only a run that took more messages than this can miss a mark: such a message is handed back or its sender told,
 * never dropped unanswered.
 */
const ANSWER_MARK_CAP = 1_000;

export type IrcSend = Omit<IrcMessage, "id" | "ts"> & {
	sequence?: number;
	run?: IrcSendRun;
	/**
	 * Ids of the messages from the agent `to` reaches ({@link ircRecipientId}) that the request context of the model
	 * step making this send held (the step whose tool call sends it). A direct send with no `replyTo` answers each of
	 * them ({@link IrcBusApi.answered}); one with a `replyTo` answers that message only. The recipient never gets this
	 * field.
	 */
	answers?: readonly string[];
};

/**
 * A message `from` answered ({@link IrcBusApi.answered}): the agent its answer reached, and the session instance of it
 * the answer was addressed to (none: addressed by name).
 */
interface AnswerMark {
	to: string;
	toInstance?: string;
	/** When the bus recorded it, in order (`#answerSeq`): the cap drops the lowest first. */
	seq: number;
}

export interface UnansweredSend {
	to: string;
	sentAt: number;
	promised: boolean;
	pendingReply?: boolean;
	/**
	 * The bus is delivering a held question to `to` again now (a parked `to` reviving for it): `to` can still answer.
	 */
	redelivering?: boolean;
	/**
	 * When the route stop of `to` ends (epoch ms): the bus holds a question `from` sent it, which `to` took but
	 * could not answer ({@link IrcBusApi.holdUndelivered}), and delivers it to `to` again then.
	 */
	heldUntil?: number;
}

export interface QueuedSendOptions {
	broadcast?: boolean;
	sessionFileHint?: string | null;
	lookupRoot?: () => Promise<string | undefined>;
	wakeRelay?: boolean;
}

interface AliasProbe {
	journal: string;
	wait: Promise<void>;
	missed: boolean;
}

interface QueuedRecipient {
	id: string;
	journal: string | null;
	done: PromiseWithResolvers<void>;
	matchAlias?: PersistedJournalAliasMatch;
	probes?: Map<string, AliasProbe>;
}

interface QueuedSend {
	from: string;
	at: number;
	broadcast: boolean;
	targets: Map<string, QueuedRecipient>;
	wakeRelay: boolean;
}

/** The longest delay `setTimeout` keeps; a later deadline re-arms when this one fires. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** Why a recipient's run could not answer the messages it hands back: its route stop. */
export interface HeldStop {
	/** When the stop ends (epoch ms): a `model_cooldown`'s `retryAtMs`. Undefined: the stop names no end. */
	retryAtMs?: number;
	/** The stop's owner-facing reason (`AgentRouteStop.reason`), quoted in the senders' notices. */
	reason: string;
	/**
	 * The session id of the conversation whose run stopped, read at the stop: the messages are held for it only. When
	 * the name runs another conversation once the hold lands (`/new` during the transcript write), they are dropped,
	 * and their senders told.
	 */
	conversation?: string;
	/** The transcript could not keep the messages (the write's error): the bus holds none, and tells each sender. */
	unsaved?: string;
	/** No route stopped: the turn ended on a run that failed or was aborted, and nothing retries it (`reason`). */
	errored?: boolean;
}

/** The conversation of a recipient that held messages are bound to (see {@link isHeldInstance}). */
interface HeldInstance {
	/** The session id of its conversation: a move of the transcript keeps it, `/new` makes another. */
	conversation: string | undefined;
	/** Its transcript where last seen, which a recipient with no live session is matched by. */
	sessionFile: string | null;
	/** Its registration, which a recipient with neither is matched by. */
	generation: number;
}

/** What {@link isHeldInstance} reads of a registry ref. */
interface HeldRef {
	generation: number;
	sessionFile: string | null;
	session: AgentSessionHandle | null;
}

/** The session id of the conversation `ref`'s live session runs; undefined without one. */
function conversationOf(ref: HeldRef): string | undefined {
	try {
		return ref.session?.sessionManager.getSessionId();
	} catch {
		return undefined;
	}
}

/** The conversation `ref` runs now, for messages held for it. */
function heldInstanceOf(ref: HeldRef): HeldInstance {
	return { conversation: conversationOf(ref), sessionFile: ref.sessionFile, generation: ref.generation };
}

/** Messages a recipient took and handed back undelivered (see {@link IrcBusApi.holdUndelivered}). */
interface HeldDelivery {
	/** The recipient instance that took them: no other is ever sent them. */
	instance: HeldInstance;
	/** Oldest first; a batch being sent again keeps those not sent yet. */
	messages: IrcMessage[];
	/** When the newest route stop that left them ends (epoch ms). */
	retryAtMs: number;
	/** That stop's reason. */
	reason: string;
	timer: NodeJS.Timeout | undefined;
}

/**
 * Whether `ref` runs the conversation `instance` that held messages are bound to. A live session is that conversation
 * when its session id is: a move of its transcript keeps the id, `/new` or another conversation attached under the name
 * has another. A match then records where the transcript is now and the registration, so the recipient is still found
 * once it parks. A recipient with no live session is matched by that transcript (a parent's reopen registers a child
 * again from it), or by its registration when it has none.
 */
function isHeldInstance(ref: HeldRef | undefined, instance: HeldInstance): boolean {
	if (!ref) return false;
	const conversation = conversationOf(ref);
	if (conversation !== undefined && instance.conversation !== undefined) {
		if (conversation !== instance.conversation) return false;
		instance.sessionFile = ref.sessionFile;
		instance.generation = ref.generation;
		return true;
	}
	const same =
		instance.sessionFile !== null ? ref.sessionFile === instance.sessionFile : ref.generation === instance.generation;
	if (same && conversation !== undefined) instance.conversation = conversation;
	return same;
}

/** Why the bus drops a held message, which its sender's notice says. */
type HeldDrop =
	| { kind: "untimed" }
	| { kind: "killed" }
	| { kind: "closed" }
	| { kind: "gone" }
	| { kind: "replaced" }
	| { kind: "failed"; error: string }
	| { kind: "unsaved"; error: string }
	| { kind: "errored" };

/**
 * The notice a held message's sender gets when the bus drops it (`reason`: the recipient's route stop): plain words
 * on what happened to the message and what the sender can do.
 */
function heldNotice(message: IrcMessage, drop: HeldDrop, reason: string): string {
	const to = `\`${message.to}\``;
	const head = `Automatic notice about your message ${message.id} to ${to}:`;
	// The message stays in the transcript of the conversation that took it, hidden from its model while this process
	// runs (the bus was to deliver it again): only a reopen of that conversation by a later process reads it.
	const later = `It stays in that conversation's transcript: if a later omp process reopens it, it reads the message then.`;
	switch (drop.kind) {
		case "untimed":
			return `${head} ${to} cannot answer it. Its model route stopped and names no time it ends: ${reason} The message is dropped: ${to} never reads it again. Send it again once that is fixed, or ask another agent.`;
		case "killed":
			return `${head} ${to} was killed before it answered (its model route had stopped: ${reason}). The bus does not deliver it again. ${later} Ask another agent.`;
		case "closed":
			return `${head} ${to} was closed before it answered (its model route had stopped: ${reason}). If ${to} is reopened, it gets the message then. Otherwise send it again or ask another agent.`;
		case "gone":
			return `${head} ${to} is not registered any more, so it cannot answer (its model route had stopped: ${reason}). The bus does not deliver it again. ${later} Ask another agent.`;
		case "replaced":
			return `${head} the name ${to} now runs another conversation, so the message was not delivered to it. ${later} Send it again to reach the agent that has the name now.`;
		case "failed":
			return `${head} it could not be delivered again after ${to}'s model route stop ended: ${drop.error} ${later} Send it again.`;
		case "unsaved":
			return `${head} ${to} took it, but its run stopped before it answered (${reason}), and its transcript could not keep the message: ${drop.error} The bus does not deliver it again. Send it again.`;
		case "errored":
			return `${head} ${to} took it, but its turn ended without an answer, and nothing retries it: ${reason} The message is dropped: ${to} never reads it again. Send it again once that is fixed, or ask another agent.`;
	}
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
	/** Fire-and-forget delivery; the receipt reports how the message reached the recipient. */
	send(msg: IrcSend, orderedSignal?: AbortSignal): Promise<IrcDeliveryReceipt>;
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
	 * Whether `from` answered `message`, a message sent to it, with a direct send that reached `message`'s sender: a
	 * send whose `replyTo` names `message`, or a send with no `replyTo` that a model step of `from` made with
	 * `message` in its request context ({@link IrcSend.answers}). No progress note, relay or broadcast leg answers,
	 * and neither does a send that names another message by its `replyTo`. A route stop hands back no message its run
	 * answered so.
	 */
	answered(from: string, message: IrcMessage): boolean;
	/** Agents `from` messaged directly at or after `sinceTs` that have not answered since. */
	unansweredSends(from: string, sinceTs: number): UnansweredSend[];
	/** Reserve one sequence for all legs before discovery or revival. */
	trackQueuedSend(from: string, targets: string[], settled: Promise<void>, options?: QueuedSendOptions): number;
	/** Pending explicit replies to this recipient from the turn starting at `sinceTs`. */
	pendingReplyDeliveries(from: string, to: string, sinceTs: number): Promise<void>[];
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
	/**
	 * Keep `messages`, which their recipient `to` took but whose run could not answer them (it ended on the route
	 * stop `stop`, which a wake turn now would meet again), and deliver them to it again, oldest first and once per
	 * message id, as a send delivers (a parked recipient revives): once `stop.retryAtMs` passes, when a run of the
	 * recipient finds a route ({@link deliverHeld}), or ahead of a fresh send to it. Meanwhile the recipient owes
	 * them nothing and may park. A stop with no end holds nothing: each sender is told at once that `to` cannot
	 * answer, and why. A sender is told too when its held message is dropped: the recipient was killed or closed, its
	 * name runs another session now, or the delivery failed.
	 */
	holdUndelivered(to: string, messages: IrcMessage[], stop: HeldStop): void;
	/** Deliver at once what {@link holdUndelivered} keeps for `to`: a run of it found a route. */
	deliverHeld(to: string): void;
	/**
	 * This process's held-delivery epoch: one value in every thread of the process, new at each process start. A
	 * session stamps the records it hands back ({@link holdUndelivered}) with it, and keeps a stamped record from the
	 * model while the epoch is the current one (the bus delivers that message again as a record of its own).
	 */
	heldEpoch(): string;
}

export class IrcBus implements IrcBusApi {
	static #global: IrcBusApi | undefined;

	/** The installed bus; lazily a local {@link IrcBus} unless a worker installed a proxy. */
	static global(): IrcBusApi {
		if (!IrcBus.#global) {
			IrcBus.#global = new IrcBus();
		}
		return IrcBus.#global;
	}

	/** Install the process-global bus. Worker bootstrap only. */
	static installGlobal(api: IrcBusApi): void {
		IrcBus.#replaceGlobal(api);
	}

	/** Reset the global bus. Test-only. */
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

	/**
	 * {@link IrcBusApi.deliverHeld} on the installed bus: a run of `agentId` found a route. With no bus yet nothing
	 * was held.
	 */
	static deliverHeld(agentId: string): void {
		IrcBus.#global?.deliverHeld(agentId);
	}

	/** What {@link holdUndelivered} keeps, by recipient, until a trigger claims it to be sent again. */
	readonly #held = new Map<string, HeldDelivery>();
	/** Claimed held batches still going out, by recipient, oldest first (see {@link deliverHeld}). */
	readonly #replays = new Map<string, HeldDelivery[]>();
	/** Held messages going out again now, each out of its batch ({@link #redeliver}). */
	readonly #redelivering = new Set<IrcMessage>();
	/**
	 * The order each held message's send took, read when the bus took it (a hand-back) or when the send arrived (a
	 * fresh send held behind them), before any transcript write: a batch goes out again in this order.
	 */
	readonly #heldOrder = new WeakMap<IrcMessage, number>();
	#heldSeq = 0;
	/** Each recipient's lane: its claimed held batches, and fresh sends queued behind them, go out in order. */
	readonly #heldTails = new Map<string, Promise<void>>();
	/**
	 * Held messages of recipients that were removed before they answered (a parent's teardown), by recipient: held
	 * again if the same instance registers again in this process, dropped if another does.
	 */
	readonly #orphans = new Map<string, HeldDelivery[]>();
	readonly #registry: AgentRegistryApi;
	readonly #lifecycle: () => AgentLifecycleApi;
	readonly #mailboxes = new Map<string, IrcMessage[]>();
	readonly #waiters = new Map<string, IrcWaiter[]>();
	/** The latest successful non-progress send per `from` → `to`; see {@link sentSince}. */
	readonly #lastSent = new Map<string, Map<string, SendMark>>();
	/** The latest direct (non-broadcast, non-progress) send per `from` → `to`; see {@link unansweredSends}. */
	readonly #lastDirect = new Map<string, Map<string, SendMark>>();
	/** The latest progress message per `from` → `to`: a promise that a reply will follow. */
	readonly #lastProgress = new Map<string, Map<string, SendMark>>();
	/** The latest job-carried reply per agent → owner; see {@link IrcBus.recordReply}. */
	readonly #lastJobReply = new Map<string, Map<string, SendMark>>();
	/**
	 * The messages each agent answered with a direct send, by agent, then by message id: one mark per agent and session
	 * instance the answers reached, so a later answer to another instance keeps this one's; see {@link answered}.
	 */
	readonly #answers = new Map<string, Map<string, AnswerMark[]>>();
	/** Last {@link AnswerMark.seq} handed out. */
	#answerSeq = 0;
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
		const unsubscribeRegistry = registry.onChange(event => {
			// Before forgetAgent: a notice to a dropped message's sender is then the send of an agent forgotten while it
			// goes out, which leaves no mark of the agent that is gone.
			if (event.type === "removed") this.#orphanHeld(event.ref.id);
			else if (event.type === "registered") this.#followRegistration(event.ref.id);
			else if (event.type === "metadata_changed") this.#followConversation(event.ref.id);
			else if (event.type === "status_changed" && event.ref.status === "aborted") {
				this.#dropHeld(event.ref.id, { kind: "killed" });
			}
			if (event.type !== "metadata_changed") this.forgetAgent(event.ref.id);
		});
		this.#unsubscribe = () => {
			unsubscribeRegistry();
			for (const held of this.#held.values()) clearTimeout(held.timer);
			this.#held.clear();
			this.#orphans.clear();
		};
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
	async send({ sequence, run, answers, ...msg }: IrcSend, orderedSignal?: AbortSignal): Promise<IrcDeliveryReceipt> {
		const queued = sequence === undefined ? undefined : this.#queuedSends.get(sequence);
		const leg = queued?.from === msg.from ? queued.targets.get(msg.to) : undefined;
		if (sequence !== undefined && !leg) {
			return { to: msg.to, outcome: "failed", error: "Message reservation has closed." };
		}
		try {
			// A caller that did not record the instance ids where its send started has them recorded here, as the
			// send enters the bus; resolving the name first repairs a record whose transcript a live session here runs.
			const addressed = msg.toInstance === undefined ? addressedRecord(this.#registry, msg.to) : undefined;
			const resolved = ircRecipientId(this.#registry, msg.to);
			if (resolved !== msg.to && resolved === msg.from) return ownTranscriptRefusal(msg.to, resolved);
			const toInstance = msg.toInstance ?? refInstanceId(addressed);
			const fromInstance = msg.fromInstance ?? refInstanceId(this.#registry.get(msg.from));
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
			const flight: InFlightSend = { from: message.from, to: message.to, fromForgotten: false, toForgotten: false };
			this.#inFlight.add(flight);
			let receipt: IrcDeliveryReceipt;
			try {
				if (leg) await this.#waitForEarlierSends(message, mark.seq, leg);
				receipt = await this.#deliverAfterHeld(message, flight, orderedSignal);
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
				if (!recipientForgotten && !message.broadcast && !message.wakeRelay) {
					this.#record(this.#lastDirect, message.from, receipt.to, mark);
					this.#recordAnswers(message.from, receipt.to, message.replyTo, answers, message.toInstance);
				}
			}
			return receipt;
		} finally {
			leg?.done.resolve();
		}
	}

	#recordSent(
		table: Map<string, Map<string, SendMark>>,
		from: string,
		to: string,
		mark: SendMark,
		hold: SentMarkHold | undefined,
	): void {
		this.#record(table, from, to, mark);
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

	#record(table: Map<string, Map<string, SendMark>>, from: string, to: string, mark: SendMark): void {
		let sent = table.get(from);
		if (!sent) {
			sent = new Map();
			table.set(from, sent);
		}
		// Deliveries can settle out of order; keep the latest send.
		if ((sent.get(to)?.seq ?? 0) < mark.seq) sent.set(to, mark);
	}

	/**
	 * Records what a direct send of `from` that reached `to` answered ({@link answered}): the message its `replyTo`
	 * names, else each message from `to` its model step had in context (`answers`); `toInstance`: the session instance
	 * of `to` the send was addressed to. A message keeps the marks of its answers to other agents or instances: the
	 * answer that reached the instance that asked stays recorded when a later one goes to another conversation.
	 */
	#recordAnswers(
		from: string,
		to: string,
		replyTo: string | undefined,
		answers: readonly string[] = [],
		toInstance?: string,
	): void {
		const ids = replyTo !== undefined ? [replyTo] : answers;
		if (ids.length === 0) return;
		let answered = this.#answers.get(from);
		if (!answered) {
			answered = new Map();
			this.#answers.set(from, answered);
		}
		for (const id of ids) {
			// Each list stays in recording order: its first mark is its oldest.
			const marks = (answered.get(id) ?? []).filter(mark => mark.to !== to || mark.toInstance !== toInstance);
			const seq = ++this.#answerSeq;
			marks.push(toInstance !== undefined ? { to, toInstance, seq } : { to, seq });
			answered.set(id, marks);
		}
		let count = 0;
		for (const marks of answered.values()) count += marks.length;
		for (; count > ANSWER_MARK_CAP; count--) {
			let oldest: [string, AnswerMark[]] | undefined;
			for (const entry of answered) if (!oldest || entry[1][0]!.seq < oldest[1][0]!.seq) oldest = entry;
			const [id, marks] = oldest!;
			marks.shift();
			if (marks.length === 0) answered.delete(id);
		}
	}

	/**
	 * Instance half of {@link IrcBus.recordReply}: records the job-carried reply on this bus; with `toInstance`,
	 * the owner instance the job's result was for (`AsyncJob.ownerInstanceId`).
	 */
	recordReply(from: string, to: string, toInstance?: string): void {
		this.#record(this.#lastJobReply, from, to, {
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
	 * its marks, mail and waits, as a turn of it may still read them: the
	 * wake-turn relay asks {@link sentSince} after the turn has gone idle. For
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
		// Like the direct marks, on both sides: what the agent answered, and the answers that reached it.
		this.#answers.delete(agentId);
		for (const [from, answered] of this.#answers) {
			for (const [id, marks] of answered) {
				const kept = marks.filter(mark => mark.to !== agentId);
				if (kept.length === 0) answered.delete(id);
				else if (kept.length < marks.length) answered.set(id, kept);
			}
			if (answered.size === 0) this.#answers.delete(from);
		}
		this.#mailboxes.delete(agentId);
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
	 * through a wake turn, whose relay asks {@link sentSince} once the turn's
	 * owned work has settled, and the idle TTL can park the agent before then.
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

	/** See {@link IrcBusApi.holdUndelivered}. */
	holdUndelivered(to: string, messages: IrcMessage[], stop: HeldStop): void {
		const { retryAtMs, reason, conversation } = stop;
		const ref = this.#registry.get(to);
		let drop: HeldDrop | undefined;
		if (stop.unsaved !== undefined) drop = { kind: "unsaved", error: stop.unsaved };
		else if (stop.errored) drop = { kind: "errored" };
		else if (retryAtMs === undefined) drop = { kind: "untimed" };
		else if (!ref) drop = { kind: "gone" };
		else if (ref.status === "aborted") drop = { kind: "killed" };
		else {
			// The conversation whose run stopped took them: once the name runs another one, none is held for it.
			const now = conversationOf(ref);
			if (conversation !== undefined && now !== undefined && now !== conversation) drop = { kind: "replaced" };
			else {
				this.#hold(to, ref, messages, retryAtMs, reason, conversation);
				return;
			}
		}
		// Nothing is held: each sender is told now.
		for (const message of messages) this.#notifySender(message, drop, reason);
	}

	/**
	 * Holds `messages` for `to` (registered as `ref`, its run of `conversation` stopped) until `retryAtMs`, after what is
	 * held for it already, once per message id: one held or claimed and not sent yet is not taken again. The newest
	 * stop says when.
	 */
	#hold(
		to: string,
		ref: HeldRef,
		messages: readonly IrcMessage[],
		retryAtMs: number,
		reason: string,
		conversation?: string,
	): void {
		let held = this.#held.get(to);
		// Held for an earlier conversation of the name (one attached on another journal): those senders are told.
		if (held && !isHeldInstance(ref, held.instance)) {
			this.#dropHeld(to, { kind: "replaced" });
			held = undefined;
		}
		const known = new Set<string>();
		for (const batch of [...(held ? [held] : []), ...(this.#replays.get(to) ?? [])]) {
			for (const message of batch.messages) known.add(message.id);
		}
		const fresh: IrcMessage[] = [];
		for (const message of messages) {
			if (known.has(message.id)) continue;
			known.add(message.id);
			if (!this.#heldOrder.has(message)) this.#heldOrder.set(message, ++this.#heldSeq);
			fresh.push(message);
		}
		if (!held) {
			if (fresh.length === 0) return;
			const instance = heldInstanceOf(ref);
			if (conversation !== undefined) instance.conversation = conversation;
			held = { instance, messages: [], retryAtMs, reason, timer: undefined };
			this.#held.set(to, held);
		}
		for (const message of fresh) this.#inSendOrder(held, message);
		held.retryAtMs = retryAtMs;
		held.reason = reason;
		this.#armHeldTimer(to, held);
	}

	/** Puts `message` into `held` by the order its send took ({@link #heldOrder}): replays go out oldest first. */
	#inSendOrder(held: HeldDelivery, message: IrcMessage): void {
		const order = this.#heldOrder.get(message) ?? Number.POSITIVE_INFINITY;
		const at = held.messages.findIndex(other => (this.#heldOrder.get(other) ?? 0) > order);
		if (at < 0) held.messages.push(message);
		else held.messages.splice(at, 0, message);
	}

	/** See {@link IrcBusApi.deliverHeld}. */
	deliverHeld(to: string): void {
		const held = this.#held.get(to);
		if (!held) return;
		this.#held.delete(to);
		clearTimeout(held.timer);
		held.timer = undefined;
		this.#replays.set(to, [...(this.#replays.get(to) ?? []), held]);
		void inOrder(this.#heldTails, to, () => this.#replay(to, held));
	}

	/**
	 * Sends the claimed batch `batch` to `to` again, oldest first. Before each message the recipient must still be the
	 * instance that took them: the rest of a removed one's are kept aside ({@link #orphans}), and a killed one's, or
	 * those of an instance the name no longer runs, are dropped. Their senders are told.
	 */
	async #replay(to: string, batch: HeldDelivery): Promise<void> {
		try {
			while (batch.messages.length > 0) {
				const ref = this.#registry.get(to);
				if (!ref) {
					this.#orphan(to, batch);
					return;
				}
				if (ref.status === "aborted" || !isHeldInstance(ref, batch.instance)) {
					const drop: HeldDrop = { kind: ref.status === "aborted" ? "killed" : "replaced" };
					for (const message of batch.messages) this.#notifySender(message, drop, batch.reason);
					return;
				}
				// It leaves the batch before it goes out: if the recipient cannot answer it yet, it comes back through
				// holdUndelivered and is held anew.
				const message = batch.messages.shift();
				if (message) await this.#redeliver(message, batch.reason);
			}
		} finally {
			batch.messages = [];
			const replays = this.#replays.get(to)?.filter(claimed => claimed !== batch) ?? [];
			if (replays.length > 0) this.#replays.set(to, replays);
			else this.#replays.delete(to);
		}
	}

	/**
	 * {@link #deliver} for a send, after what the bus holds for its recipient, which was sent earlier. A recipient that
	 * is not running gets the send held with those once its transcript has it on disk ({@link #keepHeld}), and the
	 * receipt says `held`; one that runs (it found a route) gets them claimed now and the send after them, as does one
	 * whose held messages are going out already, or whose transcript could not take the send. Messages held for a
	 * conversation the name no longer runs are dropped first, and their senders told.
	 */
	async #deliverAfterHeld(
		message: IrcMessage,
		flight: InFlightSend,
		orderedSignal?: AbortSignal,
	): Promise<IrcDeliveryReceipt> {
		const to = message.to;
		// A broadcast starts no agent: a leg whose recipient stopped running is refused here, before a hold for it
		// (which revives a parked recipient to write its transcript) can take the leg.
		const stopped = this.#broadcastStopRefusal(message);
		if (stopped) return stopped;
		const ref = this.#registry.get(to);
		let held = this.#held.get(to);
		// A send addressed to a session instance the name no longer runs is never held for it: delivery refuses it.
		if (held && !addressedTo(message, refInstanceId(ref))) return this.#deliver(message, flight, orderedSignal);
		if (held && !isHeldInstance(ref, held.instance)) {
			this.#dropHeld(to, { kind: "replaced" });
			held = undefined;
		}
		if (held && ref?.status !== "running") {
			// Its place in the batch is the send's, taken before the transcript write: a write that ends later does not
			// put it ahead of a later send.
			this.#heldOrder.set(message, ++this.#heldSeq);
			const kept = await this.#keepHeld(to, held, message);
			if (kept === true) return { to, outcome: "held", heldUntil: held.retryAtMs };
			// The transcript did not take it, or the recipient started another conversation before it took the write:
			// nothing holds it, and the send fails.
			if (kept !== false) return { to, outcome: "failed", error: kept.error };
			held = this.#held.get(to);
		}
		if (!held && !this.#heldTails.has(to)) return this.#deliver(message, flight, orderedSignal);
		if (held) this.deliverHeld(to);
		const parked = !isLive(ref);
		const receipt = await inOrder(this.#heldTails, to, () => this.#deliver(message, flight, orderedSignal));
		// A parked recipient that the held messages ahead of this one revived took it live: it was revived for it too.
		return parked && receipt.outcome !== "failed" ? { ...receipt, outcome: "revived" } : receipt;
	}

	/**
	 * Adds `message`, a send to `to` while the bus holds `held` for it, to `held` once the recipient's transcript has
	 * it on disk ({@link AgentSessionHandle.holdIrcMessages}; a parked recipient is revived for the write, and parks
	 * again): a process exit or kill then keeps it, and the next process reads it. True when it is held; false when no
	 * session of the same conversation took the write, or `held` was claimed or dropped meanwhile; the error the
	 * sender reads when the transcript failed to keep it, when the session refused the write because it runs
	 * another conversation than the one checked here (a `/new` while the write was on its way to the session's thread),
	 * or when the session kept nothing for a reason it gives (a `/clear` in progress, say).
	 */
	async #keepHeld(to: string, held: HeldDelivery, message: IrcMessage): Promise<boolean | { error: string }> {
		let session: AgentSessionHandle | undefined;
		try {
			session = this.#registry.get(to)?.session ?? undefined;
			if (!session) {
				const target = await this.#lifecycle().ensureLiveTarget(to);
				if (target.agentId !== to) return false;
				session = target.session;
			}
		} catch (error) {
			logger.warn("IrcBus: a held message's recipient could not take its write", {
				id: message.id,
				error: String(error),
			});
			return false;
		}
		if (!isHeldInstance(this.#registry.get(to), held.instance)) return false;
		try {
			// The session takes the write only while it runs the conversation checked above, checked on its own thread:
			// a `/new` while the write was on its way there leaves the new conversation without the message.
			const kept = await session.holdIrcMessages([message], held.instance.conversation);
			if (kept === "refused") {
				return {
					error: `"${to}" started another conversation before it kept the message, so nothing was delivered. Send it again to reach the conversation it runs now.`,
				};
			}
			if (kept !== "held") return { error: `"${to}" did not keep the message: ${kept.failed}` };
		} catch (error) {
			logger.warn("IrcBus: a held message's transcript write failed", { id: message.id, error: String(error) });
			return { error: `The recipient's transcript could not keep the message: ${String(error)}` };
		}
		if (this.#held.get(to) !== held) return false;
		this.#inSendOrder(held, message);
		return true;
	}

	/**
	 * Whether a message to `to` (to any agent when omitted) has yet to reach its recipient: held
	 * ({@link holdUndelivered}), claimed to be sent again, or a send still delivering (a parked recipient reviving).
	 * Messages kept for a removed recipient ({@link #orphans}) do not count. Main thread only; a host or test that
	 * waits for every agent to settle reads it.
	 */
	hasPendingDeliveries(to?: string): boolean {
		const matches = (agentId: string): boolean => to === undefined || agentId === to;
		for (const agentId of this.#held.keys()) if (matches(agentId)) return true;
		for (const agentId of this.#replays.keys()) if (matches(agentId)) return true;
		for (const flight of this.#inFlight) if (matches(flight.to)) return true;
		return false;
	}

	/**
	 * {@link unansweredSends}' rows, with the questions `from` sent at or after `sinceTs` that the bus holds for their
	 * recipients, has claimed to send again, or is sending again now ({@link holdUndelivered}); a held or claimed one's
	 * row says when its stop ends
	 * (`heldUntil`), also when the marks say answered (a stopped run's relay is no answer) or forgot the question (the
	 * recipient parked). A relay, a progress note or a broadcast leg asks nothing.
	 */
	#withHeldQuestions(from: string, sinceTs: number, unanswered: UnansweredSend[]): UnansweredSend[] {
		// One going out again (its recipient reviving) is an open question its recipient can still answer: the marks
		// forgot it when it parked, and the delivery under way gives it the question again (`redelivering`).
		for (const message of this.#redelivering) {
			if (message.from !== from || message.ts < sinceTs) continue;
			if (message.wakeRelay || message.progress || message.broadcast) continue;
			const row = unanswered.find(other => other.to === message.to);
			if (row) {
				row.sentAt = Math.max(row.sentAt, message.ts);
				row.redelivering = true;
			} else unanswered.push({ to: message.to, sentAt: message.ts, promised: false, redelivering: true });
		}
		const claimed = [...this.#replays].flatMap(([to, batches]) => batches.map(batch => [to, batch] as const));
		for (const [to, batch] of [...this.#held, ...claimed]) {
			for (const message of batch.messages) {
				if (message.from !== from || message.ts < sinceTs) continue;
				if (message.wakeRelay || message.progress || message.broadcast) continue;
				let row = unanswered.find(other => other.to === to);
				if (!row) {
					row = { to, sentAt: message.ts, promised: false };
					unanswered.push(row);
				}
				row.sentAt = Math.max(row.sentAt, message.ts);
				row.heldUntil = Math.max(row.heldUntil ?? 0, batch.retryAtMs);
			}
		}
		return unanswered;
	}

	/** Delivers what is held for `to` once its stop's end passes. */
	#armHeldTimer(to: string, held: HeldDelivery): void {
		clearTimeout(held.timer);
		const retryAtMs = held.retryAtMs;
		const timer = setTimeout(
			() => {
				if (this.#held.get(to) !== held) return;
				if (Date.now() < retryAtMs) this.#armHeldTimer(to, held);
				else this.deliverHeld(to);
			},
			Math.min(Math.max(0, retryAtMs - Date.now()), MAX_TIMER_DELAY_MS),
		);
		timer.unref?.();
		held.timer = timer;
	}

	/** Drops what is held for `to` and tells each sender why (`drop`). */
	#dropHeld(to: string, drop: HeldDrop): void {
		const held = this.#held.get(to);
		if (!held) return;
		this.#held.delete(to);
		clearTimeout(held.timer);
		for (const message of held.messages) this.#notifySender(message, drop, held.reason);
	}

	/** After `to` was removed: what is held for it is kept aside ({@link #orphans}), and each sender is told. */
	#orphanHeld(to: string): void {
		const held = this.#held.get(to);
		if (!held) return;
		this.#held.delete(to);
		clearTimeout(held.timer);
		this.#orphan(to, held);
	}

	/** Keeps `batch`, held for the removed recipient `to`, aside ({@link #orphans}), and tells each sender. */
	#orphan(to: string, batch: HeldDelivery): void {
		const orphans = this.#orphans.get(to) ?? [];
		orphans.push({ ...batch, messages: [...batch.messages], timer: undefined });
		this.#orphans.set(to, orphans);
		for (const message of batch.messages) this.#notifySender(message, { kind: "closed" }, batch.reason);
	}

	/**
	 * After a registration of `to`: messages held for an instance other than the one registered now are dropped, and
	 * their senders told. Those kept for a removed instance that registered again are held for it again (sent at once
	 * when their stop's end has passed); those of another instance are dropped, as their senders were told at the
	 * removal.
	 */
	#followRegistration(to: string): void {
		const ref = this.#registry.get(to);
		const held = this.#held.get(to);
		if (held && !isHeldInstance(ref, held.instance)) this.#dropHeld(to, { kind: "replaced" });
		const orphans = this.#orphans.get(to);
		if (!ref || !orphans) return;
		this.#orphans.delete(to);
		for (const batch of orphans) {
			if (isHeldInstance(ref, batch.instance)) this.#hold(to, ref, batch.messages, batch.retryAtMs, batch.reason);
		}
	}

	/**
	 * While `to` runs a live session, records where its conversation's transcript is now in what is held or claimed
	 * for it ({@link isHeldInstance}), so a move found here still matches once it parks. A session of another
	 * conversation changes nothing here; the next delivery drops what is held, and tells the senders.
	 */
	#followConversation(to: string): void {
		const ref = this.#registry.get(to);
		if (!ref?.session) return;
		for (const batch of [this.#held.get(to), ...(this.#replays.get(to) ?? [])]) {
			if (batch) isHeldInstance(ref, batch.instance);
		}
	}

	/**
	 * Tells `message`'s sender that the bus dropped it ({@link heldNotice}), as an answer from its recipient:
	 * `wakeRelay`, so it draws no automatic reply and asks nothing. None for a message that asked nothing (a relay, a
	 * progress note, a broadcast leg), and none to a sender that is gone or killed, which a notice must not reopen.
	 */
	#notifySender(message: IrcMessage, drop: HeldDrop, reason: string): void {
		if (message.wakeRelay || message.progress || message.broadcast) return;
		const sender = this.#registry.get(message.from);
		if (!sender || sender.status === "aborted") return;
		const body = heldNotice(message, drop, reason);
		void this.send({
			from: message.to,
			to: message.from,
			// The sender instance that sent it: a replacement under the sender's name never reads a notice about it.
			...(message.fromInstance !== undefined ? { toInstance: message.fromInstance } : {}),
			...(message.toInstance !== undefined ? { fromInstance: message.toInstance } : {}),
			body,
			replyTo: message.id,
			wakeRelay: true,
		}).then(
			receipt => {
				if (receipt.outcome !== "failed") return;
				logger.warn("IrcBus: a held message's notice was not delivered", { id: message.id, error: receipt.error });
			},
			(error: unknown) => {
				logger.warn("IrcBus: a held message's notice was not delivered", { id: message.id, error: String(error) });
			},
		);
	}

	/**
	 * Delivers a held message again, as {@link send} delivers it, and records its marks again: forgetting the parked
	 * recipient dropped them, so the question is open until the recipient answers. A failed delivery tells the sender,
	 * and never leaves the message in a mailbox.
	 */
	async #redeliver(message: IrcMessage, reason: string): Promise<void> {
		const flight: InFlightSend = { from: message.from, to: message.to, fromForgotten: false, toForgotten: false };
		this.#inFlight.add(flight);
		this.#redelivering.add(message);
		let receipt: IrcDeliveryReceipt;
		try {
			// A failed hand-off buffers nothing: the mailbox is the name's, and the name may run another conversation now.
			receipt = await this.#deliver(message, flight, undefined, false);
		} catch (error) {
			receipt = { to: message.to, outcome: "failed", error: error instanceof Error ? error.message : String(error) };
		} finally {
			this.#inFlight.delete(flight);
			this.#redelivering.delete(message);
		}
		if (receipt.outcome === "failed") {
			this.#notifySender(message, { kind: "failed", error: receipt.error ?? "The delivery failed." }, reason);
			return;
		}
		// As a send records them: an agent forgotten during the delivery records nothing unless its sent marks are held.
		if (flight.fromForgotten && !this.#keepsSentMarks(message.from)) return;
		const recipientForgotten = flight.toForgotten && !isLive(this.#registry.get(flight.to));
		if (recipientForgotten && !this.#keepsSentMarks(message.from)) return;
		// As a send's mark: the session instances it went from and to, so a reply toward another conversation of the
		// sender's name does not answer the replayed question ({@link markTo}).
		const mark: SendMark = {
			ts: message.ts,
			seq: ++this.#sendSeq,
			...(message.fromInstance !== undefined ? { fromInstance: message.fromInstance } : {}),
			...(message.toInstance !== undefined ? { toInstance: message.toInstance } : {}),
		};
		if (message.progress) {
			this.#record(this.#lastProgress, message.from, receipt.to, mark);
			return;
		}
		this.#record(this.#lastSent, message.from, receipt.to, mark);
		if (!recipientForgotten && !message.broadcast && !message.wakeRelay) {
			this.#record(this.#lastDirect, message.from, receipt.to, mark);
		}
	}

	/**
	 * Superseded for wake-turn ownership. This checks only sender, recipient, and time, including progress; with
	 * `toInstance`, only a send to that session instance of `to` (or one addressed by name) counts.
	 * At this revision, no production code in `src` calls it outside the RPC bridge. Older workers still call
	 * it over RPC, where removing the handler makes their calls fail. Use `sentRunsSince` with
	 * `isOwnRunEvent` to check whether a send belongs to the wake turn.
	 */
	sentSince(from: string, to: string, sinceTs: number, toInstance?: string): boolean {
		return [this.#lastSent, this.#lastProgress].some(table => {
			const mark = table.get(from)?.get(to);
			return markTo(mark, toInstance) && (mark?.ts ?? -1) >= sinceTs;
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

	/** See {@link IrcBusApi.answered}. */
	answered(from: string, message: IrcMessage): boolean {
		// To the sender, and to the session instance that asked: an answer to another conversation of its name is not one.
		const marks = this.#answers.get(from)?.get(message.id) ?? [];
		return marks.some(mark => mark.to === message.from && markTo(mark, message.fromInstance));
	}

	trackQueuedSend(
		from: string,
		targets: string[],
		settled: Promise<void>,
		{ broadcast = false, sessionFileHint, lookupRoot, wakeRelay = false }: QueuedSendOptions = {},
	): number {
		const legs = new Map<string, QueuedRecipient>();
		for (const target of targets) {
			const ref = this.#registry.get(target);
			legs.set(target, {
				id: ref?.id ?? target,
				journal: ref?.sessionFile ?? null,
				done: Promise.withResolvers<void>(),
				matchAlias:
					!ref && sessionFileHint ? persistedJournalAliasMatcher(sessionFileHint, target, lookupRoot) : undefined,
			});
		}
		const seq = ++this.#sendSeq;
		this.#queuedSends.set(seq, { from, at: Date.now(), broadcast, wakeRelay, targets: legs });
		const finish = () => {
			this.#queuedSends.delete(seq);
			for (const [target, leg] of legs) {
				leg.done.resolve();
				if (broadcast) continue;
				const recipients = new Set(leg.probes?.keys());
				recipients.add(ircRecipientId(this.#registry, target));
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

	#deliveryTo(
		from: string,
		target: string,
		leg: QueuedRecipient,
		to: string,
		journal: string | null,
		mayBeAlias: boolean,
	): Promise<void> | undefined {
		const ref = this.#registry.get(target);
		if (samePersistedPeer(ref?.id ?? leg.id, to, ref?.sessionFile ?? leg.journal, journal)) return leg.done.promise;
		const matchAlias = leg.matchAlias;
		if (ref || !mayBeAlias || !journal || !matchAlias) return undefined;
		const probes = (leg.probes ??= new Map());
		const cached = probes.get(to);
		if (cached?.journal === journal) return cached.missed ? undefined : cached.wait;
		const probe: AliasProbe = {
			journal,
			missed: false,
			wait: matchAlias(journal)
				.catch(() => false)
				.then(matches => {
					const bound = this.#registry.get(target);
					if (bound ? samePersistedPeer(bound.id, to, bound.sessionFile, journal) : matches) {
						return leg.done.promise;
					}
					probe.missed = true;
					this.#notifyQueuedSendChanged(from, to);
				}),
		};
		probes.set(to, probe);
		return probe.wait;
	}

	pendingReplyDeliveries(from: string, to: string, sinceTs: number): Promise<void>[] {
		return this.#replyDeliveries(from, to, sinceTs);
	}

	#replyDeliveries(from: string, to: string, sinceTs: number, afterSequence?: number): Promise<void>[] {
		const deliveries: Promise<void>[] = [];
		const ref = this.#registry.get(to);
		for (const [seq, queued] of this.#queuedSends) {
			if (queued.from !== from || queued.broadcast || queued.at < sinceTs) continue;
			if (afterSequence === undefined ? queued.wakeRelay : seq <= afterSequence) continue;
			for (const [target, leg] of queued.targets) {
				const wait = this.#deliveryTo(from, target, leg, to, ref?.sessionFile ?? null, Boolean(ref?.session));
				if (wait) deliveries.push(wait);
			}
		}
		return deliveries;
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
						: this.#deliveryTo(earlier.from, target, leg, message.to, journal, Boolean(ref?.session));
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
	 */
	unansweredSends(from: string, sinceTs: number): UnansweredSend[] {
		const sends = this.#lastDirect.get(from);
		if (!sends) return this.#withHeldQuestions(from, sinceTs, []);
		const unanswered: UnansweredSend[] = [];
		for (const [to, sent] of sends) {
			if (sent.ts < sinceTs) continue;
			// An answer counts only toward the session instance that asked (`markTo`).
			const after = (table: Map<string, Map<string, SendMark>>) => {
				const reply = table.get(to)?.get(from);
				return markTo(reply, sent.fromInstance) && (reply?.seq ?? 0) > sent.seq;
			};
			const promised = after(this.#lastProgress);
			if (after(this.#lastSent) || (!promised && after(this.#lastJobReply))) continue;
			const row: UnansweredSend = { to, sentAt: sent.ts, promised };
			if (this.#replyDeliveries(to, from, Number.NEGATIVE_INFINITY, sent.seq).length > 0) {
				row.pendingReply = true;
			}
			unanswered.push(row);
		}
		return this.#withHeldQuestions(from, sinceTs, unanswered);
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
		mailbox = true,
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

		if (!orderedSignal) return this.#handOff(message, flight, revived, live, mailbox);
		return inOrder(this.#deliveryTails, JSON.stringify([message.from, message.to]), () => {
			orderedSignal.throwIfAborted();
			return this.#handOff(message, flight, revived, live, mailbox);
		});
	}

	/**
	 * Hands `message` to a waiting `wait` of its recipient, or to its session (`live`, else the registry's). When the
	 * session refuses it and `mailbox` allows, it is buffered for that recipient to take later, only while the name
	 * still runs the same session: another conversation under the name never gets it.
	 */
	async #handOff(
		message: IrcMessage,
		flight: InFlightSend,
		revived: boolean,
		live: AgentSessionHandle | undefined,
		mailbox: boolean,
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
			if (typeof delivery === "object") {
				this.#reinstateWaiter(message.to, waiter);
				return admissionClosedRefusal(message.to, delivery.refused);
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
			// did not happen.
			if (!waiter.active()) {
				this.#enqueue(message);
				return {
					to: message.to,
					outcome: "failed",
					error: `Agent "${message.to}"'s wait ended before the message was delivered; it was kept for a later read.`,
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
			// Refused: nothing was delivered, and nothing is kept for a later holder of the name. A refusal that
			// names its reason comes from the session the message was addressed to, which still runs the
			// conversation it names: its sender reads that reason, not an instance change. Stopped: the session's
			// agent stopped running while the leg waited for admission, and a broadcast starts no agent.
			if (typeof delivery === "object") return admissionClosedRefusal(message.to, delivery.refused);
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
			// seen it. A recipient forgotten during this delivery and not live
			// again keeps no mailbox (see forgetAgent), so nothing is buffered.
			const current = this.#registry.get(message.to);
			const sameSession = current?.session === session;
			if (mailbox && sameSession && (!flight.toForgotten || isLive(current))) this.#enqueue(message);
			return {
				to: message.to,
				outcome: "failed",
				error: error instanceof Error ? error.message : String(error),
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

	#enqueue(message: IrcMessage): void {
		let mailbox = this.#mailboxes.get(message.to);
		if (!mailbox) {
			mailbox = [];
			this.#mailboxes.set(message.to, mailbox);
		}
		mailbox.push(message);
		if (mailbox.length > MAILBOX_CAP) {
			const dropped = mailbox.shift();
			logger.debug("IrcBus: mailbox full, dropped oldest message", {
				agentId: message.to,
				droppedId: dropped?.id,
				droppedFrom: dropped?.from,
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

	/** Made once per process on the main thread; workers read it through their proxy. */
	static readonly #heldEpoch = crypto.randomUUID();

	heldEpoch(): string {
		return IrcBus.#heldEpoch;
	}
}
