/**
 * IrcBus - Process-global mailbox bus for agent-to-agent messaging.
 *
 * Replaces the old auto-reply model: a `send` never blocks on the recipient
 * generating anything. Delivery resolves the recipient via the global
 * AgentRegistry — parked and killed agents are revived through the
 * AgentLifecycleManager, idle agents are woken with a real turn, and busy
 * agents receive the message as a non-interrupting aside at the next step
 * boundary (see AgentSession.deliverIrcMessage). A broadcast leg starts no
 * agent: the bus refuses one whose recipient stopped running (see
 * {@link broadcastStoppedRefusal}).
 */

import { type BroadcastStopReason, type IrcDeliveryReceipt, type IrcMessage } from "./irc-types";
import { logger, Snowflake } from "@oh-my-pi/pi-utils";
import { type AgentLifecycleApi, AgentLifecycleManager } from "../registry/agent-lifecycle";
import {
	agentLineage,
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	MAIN_AGENT_ID,
} from "../registry/agent-registry";
import type { CustomMessage } from "../session/messages";
import { agentMesh } from "./mesh";
import { parsePeerAddress } from "./mesh-protocol";

interface IrcWaiter {
	filter: IrcWaitFilter;
	resolve: (msg: IrcMessage) => void;
	cancel: () => void;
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
	 * asked them something, so their news interrupts its wait without settling
	 * the outstanding direct question (see {@link IrcBusApi.unansweredSends}).
	 */
	repliesFrom?: readonly string[];
}

/** Whether a bus wait under `filter` consumes `msg`. */
function ircWaitAccepts(filter: IrcWaitFilter, msg: IrcMessage): boolean {
	if (filter.from !== undefined && msg.from !== filter.from) return false;
	if (!filter.directOnly || (!msg.broadcast && !msg.progress)) return true;
	return !msg.progress && (filter.repliesFrom?.includes(msg.from) ?? false);
}

/** When a send went out: wall-clock `ts`, and `seq` to order sends within one millisecond. */
interface SendMark {
	ts: number;
	seq: number;
	/** The message's opening text (see {@link excerptOf}), for notices that quote an ask or a promise. */
	excerpt: string;
}

/** Mailbox cap per agent; oldest messages are dropped beyond it. */
const MAILBOX_CAP = 100;
/** Longest message excerpt the bus keeps per sender → recipient pair. */
const EXCERPT_MAX_CHARS = 280;

/** `body` on one line, cut to {@link EXCERPT_MAX_CHARS}. */
function excerptOf(body: string): string {
	const text = body.replace(/\s+/g, " ").trim();
	return text.length <= EXCERPT_MAX_CHARS ? text : `${text.slice(0, EXCERPT_MAX_CHARS - 1)}…`;
}

/** Shortest wait before the bus delivers a held message again: a cooldown that already ended waits this long. */
const HELD_REDELIVERY_FLOOR_MS = 1_000;
/** The longest delay a timer takes (2^31 - 1 ms, about 24.8 days); a longer one fires at once. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Messages a recipient handed back after a model cooldown stopped its run; see {@link IrcBusApi.holdUntil}. */
interface HeldMessages {
	/** In the order they were sent ({@link bySendOrder}), one per message id. */
	messages: IrcMessage[];
	/**
	 * The recipient that handed them back, as the registry knew it then (undefined when it had no ref): another agent
	 * that takes the same id later gets none of them.
	 */
	recipient: { generation: number; lineage: number | undefined } | undefined;
	/** When the bus delivers them again (epoch ms). */
	atMs: number;
	timer: NodeJS.Timeout;
}

/**
 * Whether `ref` is the agent `held` was handed back by: the same registration, or the same agent reopened after a
 * kill ({@link agentLineage}). An agent registered afresh under the id is another, whatever its transcript says.
 */
function isHeldRecipient(held: HeldMessages, ref: AgentRef | undefined): boolean {
	if (!ref || !held.recipient) return ref === undefined && held.recipient === undefined;
	if (ref.generation === held.recipient.generation) return true;
	return held.recipient.lineage !== undefined && agentLineage(ref) === held.recipient.lineage;
}

/**
 * Send order: every message in this process gets its id from the bus's send (`IrcBus#nextId`, also the mesh's inbound
 * ones), and those ids grow with each send, whatever the wall clock does.
 */
function bySendOrder(a: IrcMessage, b: IrcMessage): number {
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Why a held message did not reach `agentId`: the agent it was for ended, and another one took its id. */
function replacedRecipientError(agentId: string): string {
	return `the agent "${agentId}" it was for ended, and another agent took that name before the cooldown ended`;
}

/** Each {@link BroadcastStopReason} with the words its refusal gives it. */
const BROADCAST_STOP_CAUSES: Readonly<Record<BroadcastStopReason, string>> = {
	parked: "it parked",
	stopped: "it was stopped",
	removed: "its record was removed",
};

/**
 * The receipt of a broadcast leg whose recipient stopped running after the broadcast chose it, for `reason`: nothing
 * was delivered, nothing is kept for it, and the agent is not revived, since a broadcast starts no agent. Its
 * `stopReason` tells the sender this peer was left out, which is no failure of the send.
 */
function broadcastStoppedRefusal(to: string, reason: BroadcastStopReason): IrcDeliveryReceipt {
	return {
		to,
		outcome: "failed",
		error: `${to} stopped running before the broadcast reached it (${BROADCAST_STOP_CAUSES[reason]}), and a broadcast starts no agent; nothing was delivered.`,
		stopReason: reason,
	};
}

/** A direct message still waiting for its answer; see {@link IrcBusApi.unansweredSends}. */
export interface UnansweredSend {
	/** The agent asked. */
	to: string;
	/** When the latest unanswered message to it went out. */
	sentAt: number;
	/** The agent asked sent progress since: it promised a later reply. */
	promised: boolean;
	/** Opening text of that message. */
	ask: string;
	/** Opening text of the agent's latest progress note since, when `promised`. */
	promise?: string;
	/**
	 * The message is still being delivered (a parked agent is revived first): the agent has not seen it yet, but it
	 * will once the delivery ends. A failed delivery drops the row.
	 */
	delivering?: boolean;
}

/** A message awaiting delivery; local-only sends never fall through to a peer tunnel. */
export type IrcSend = Omit<IrcMessage, "id" | "ts"> & {
	localOnly?: boolean;
	/**
	 * On a broadcast leg: the registry generation of the recipient the broadcast chose. Another agent registered
	 * under the id since then is not that recipient, and the leg is refused as removed.
	 */
	recipientGeneration?: number;
};

/** Public surface of the process-global IRC bus, implemented locally on main and by a proxy in workers. */
export interface IrcBusApi {
	/** Fire-and-forget delivery; the receipt reports how the message reached the recipient. */
	send(msg: IrcSend): Promise<IrcDeliveryReceipt>;
	/**
	 * Deliver the bus's own notice about an earlier delivery, sent in the name of that delivery's recipient: as
	 * {@link send} delivers, but with no send marks, so it neither answers a message ({@link unansweredSends}) nor
	 * counts as a message of its sender's ({@link sentSince}, {@link lastMessageAt}).
	 */
	sendNotice(msg: IrcSend): Promise<IrcDeliveryReceipt>;
	/** Whether `from` successfully sent `to` anything, progress included, at or after `sinceTs`. */
	sentSince(from: string, to: string, sinceTs: number): boolean;
	/** {@link sentSince} as a promise: a worker's proxy sends it without holding the worker. */
	sentSinceAsync(from: string, to: string, sinceTs: number): Promise<boolean>;
	/** Agents `from` messaged directly at or after `sinceTs` that have not answered since. */
	unansweredSends(from: string, sinceTs: number): UnansweredSend[];
	/** When `from` last sent `to` a message that ends a wait of `to`'s (not broadcast, not progress); undefined if never. */
	lastMessageAt(from: string, to: string): number | undefined;
	/** Block until a message for `agentId` that `filter` accepts arrives; null on timeout. */
	wait(
		agentId: string,
		filter: IrcWaitFilter,
		timeoutMs: number,
		signal?: AbortSignal,
		options?: { drainPending?: boolean },
	): Promise<IrcMessage | null>;
	/** Consume the oldest pending message for `agentId` (optionally from `from`). */
	take(agentId: string, from?: string): IrcMessage | undefined;
	/** Hold a direct message for a spawned agent that has not started yet; its run takes it on start. */
	park(msg: Omit<IrcMessage, "id" | "ts">): IrcMessage;
	/** Unread count for the local Agent Hub overlay. */
	unreadCount(agentId: string): number;
	/** Count a settled job of agent `from` owned by `to` as `from`'s reply to `to`. */
	recordReply(from: string, to: string): void;
	/**
	 * Take back `messages`, which a run of `agentId` took and could not answer: the run ended on a model cooldown
	 * before it sent any request. Once `untilMs` passes (the cooldown's end), the bus delivers each again, in the
	 * order they were sent, as a send delivers: a parked recipient revives. A broadcast leg starts no agent: it
	 * goes to an idle recipient with no turn, and one that parked or stopped meanwhile does not get it. A message it
	 * cannot deliver then, or that another agent registered under `agentId` meanwhile would get, is reported to its
	 * sender instead.
	 */
	holdUntil(agentId: string, untilMs: number, messages: readonly IrcMessage[]): void;
	/**
	 * Route messages for `agentId`, an agent with no local session (one an extension runs elsewhere), to `receive`
	 * instead of a session. A send awaits it: resolving is an `injected` receipt, throwing a `failed` one carrying
	 * the error. One receiver per id; a second attach throws. Returns the detach.
	 */
	attachReceiver(agentId: string, receive: IrcReceiver): () => void;
	/** Whether a receiver is attached for `agentId`. */
	hasReceiver(agentId: string): boolean;
	/**
	 * Hand an operator's message straight to the receiver of `agentId`, outside peer messaging: no send marks, no
	 * relay into the main transcript, no mesh. Rejects with the receiver's error, or when none is attached.
	 */
	handToReceiver(agentId: string, message: Pick<IrcMessage, "from" | "body">): Promise<void>;
}

/** Takes messages for an agent with no local session; see {@link IrcBusApi.attachReceiver}. */
export type IrcReceiver = (message: IrcMessage) => void | Promise<void>;

export class IrcBus implements IrcBusApi {
	static #global: IrcBusApi | undefined;

	/** The installed bus; lazily a local {@link IrcBus} unless a worker installed a proxy. */
	static global(): IrcBusApi {
		if (!IrcBus.#global) {
			IrcBus.#global = new IrcBus();
		}
		return IrcBus.#global;
	}

	/** The process-global bus if one exists; never creates it (no bus means no message was ever held). */
	static existing(): IrcBusApi | undefined {
		return IrcBus.#global;
	}

	/** Install the process-global bus. Worker bootstrap only. */
	static installGlobal(api: IrcBusApi): void {
		IrcBus.#global = api;
	}

	/** Reset the global bus, dropping the messages it holds. Test-only. */
	static resetGlobalForTests(): void {
		if (IrcBus.#global instanceof IrcBus) IrcBus.#global.#dropHeld();
		IrcBus.#global = undefined;
	}

	/**
	 * Count a settled job of agent `from` owned by `to` as `from`'s reply to
	 * `to`: the job delivers that agent's outcome, so it answers what `to`
	 * asked it before now (see {@link unansweredSends}). With no bus yet no
	 * message was ever sent, so there is nothing to answer.
	 */
	static recordReply(from: string, to: string): void {
		IrcBus.#global?.recordReply(from, to);
	}

	readonly #registry: AgentRegistryApi;
	readonly #lifecycle: () => AgentLifecycleApi;
	readonly #mailboxes = new Map<string, IrcMessage[]>();
	readonly #waiters = new Map<string, IrcWaiter[]>();
	/** The latest successful non-progress send per `from` → `to`; see {@link sentSince}. */
	readonly #lastSent = new Map<string, Map<string, SendMark>>();
	/** The latest non-broadcast, non-progress reply per `from` → `to`, including wake relays. */
	readonly #lastReply = new Map<string, Map<string, SendMark>>();
	/** The latest direct (non-broadcast, non-progress, non-relay) send per `from` → `to`; see {@link unansweredSends}. */
	readonly #lastDirect = new Map<string, Map<string, SendMark>>();
	/** The latest progress message per `from` → `to`: a promise that a reply will follow. */
	readonly #lastProgress = new Map<string, Map<string, SendMark>>();
	/** The latest job-carried reply per agent → owner; see {@link IrcBus.recordReply}. */
	readonly #lastJobReply = new Map<string, Map<string, SendMark>>();
	/** Direct sends still being delivered, by {@link SendMark.seq}; see {@link unansweredSends}. */
	readonly #delivering = new Map<number, { from: string; to: string; mark: SendMark }>();
	/** Last {@link SendMark.seq} handed out, taken when a send starts. */
	#sendSeq = 0;
	readonly #receivers = new Map<string, IrcReceiver>();
	/** Messages handed back per recipient until a model cooldown ends; see {@link holdUntil}. */
	readonly #held = new Map<string, HeldMessages>();
	/** The last id {@link #nextId} handed out. */
	#lastId = "";

	constructor(registry: AgentRegistryApi = AgentRegistry.global(), lifecycle?: AgentLifecycleApi) {
		this.#registry = registry;
		// Lazy: the lifecycle global self-constructs against the global registry,
		// so only touch it when a parked recipient actually needs reviving.
		this.#lifecycle = () => lifecycle ?? AgentLifecycleManager.global();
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
	 */
	async send({ localOnly, recipientGeneration, ...msg }: IrcSend): Promise<IrcDeliveryReceipt> {
		const message: IrcMessage = { ...msg, id: this.#nextId(), ts: Date.now() };
		// Taken before delivery: a reply sent while this message is still being
		// delivered must still order after it.
		const mark: SendMark = { ts: message.ts, seq: ++this.#sendSeq, excerpt: excerptOf(message.body) };
		// A direct message counts as asked while it is delivered: a wait for its reply blocks meanwhile.
		const direct = !message.broadcast && !message.progress && !message.wakeRelay;
		if (direct) this.#delivering.set(mark.seq, { from: message.from, to: message.to, mark });
		let receipt: IrcDeliveryReceipt;
		try {
			receipt = await this.#deliver(message, { localOnly, recipientGeneration });
		} finally {
			if (direct) this.#delivering.delete(mark.seq);
		}
		if (receipt.outcome !== "failed") {
			if (message.progress) {
				this.#record(this.#lastProgress, message.from, message.to, mark);
			} else {
				this.#record(this.#lastSent, message.from, message.to, mark);
				if (!message.broadcast) {
					this.#record(this.#lastReply, message.from, message.to, mark);
					if (!message.wakeRelay) this.#record(this.#lastDirect, message.from, message.to, mark);
				}
			}
		}
		return receipt;
	}

	async sendNotice({ localOnly, recipientGeneration, ...msg }: IrcSend): Promise<IrcDeliveryReceipt> {
		return this.#deliver({ ...msg, id: Snowflake.next(), ts: Date.now() }, { localOnly, recipientGeneration });
	}

	attachReceiver(agentId: string, receive: IrcReceiver): () => void {
		if (this.#receivers.has(agentId)) throw new Error(`Agent "${agentId}" already has a message receiver.`);
		this.#receivers.set(agentId, receive);
		return () => {
			if (this.#receivers.get(agentId) === receive) this.#receivers.delete(agentId);
		};
	}

	hasReceiver(agentId: string): boolean {
		return this.#receivers.has(agentId);
	}

	async handToReceiver(agentId: string, message: Pick<IrcMessage, "from" | "body">): Promise<void> {
		const receive = this.#receivers.get(agentId);
		if (!receive) throw new Error(`Agent "${agentId}" has no message receiver.`);
		await receive({ ...message, to: agentId, id: this.#nextId(), ts: Date.now() });
	}

	park(msg: Omit<IrcMessage, "id" | "ts">): IrcMessage {
		const message: IrcMessage = { ...msg, id: this.#nextId(), ts: Date.now() };
		const mark: SendMark = { ts: message.ts, seq: ++this.#sendSeq, excerpt: excerptOf(message.body) };
		this.#enqueue(message);
		// Counts as sent: a reply wait on the recipient blocks for its answer.
		if (message.progress) {
			this.#record(this.#lastProgress, message.from, message.to, mark);
		} else {
			this.#record(this.#lastSent, message.from, message.to, mark);
			this.#record(this.#lastReply, message.from, message.to, mark);
			this.#record(this.#lastDirect, message.from, message.to, mark);
		}
		return message;
	}

	/**
	 * A snowflake later than every id this bus handed out before, so ids keep the order of the sends
	 * ({@link bySendOrder}): the shared generator's sequence wraps to 0, and a wall clock set back gives earlier ids.
	 */
	#nextId(): string {
		let id: string = Snowflake.next();
		if (id <= this.#lastId) id = (BigInt(`0x${this.#lastId}`) + 1n).toString(16).padStart(16, "0");
		this.#lastId = id;
		return id;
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

	/** Instance half of {@link IrcBus.recordReply}: records the job-carried reply on this bus. */
	recordReply(from: string, to: string): void {
		this.#record(this.#lastJobReply, from, to, { ts: Date.now(), seq: ++this.#sendSeq, excerpt: "" });
	}

	holdUntil(agentId: string, untilMs: number, messages: readonly IrcMessage[]): void {
		if (messages.length === 0) return;
		const atMs = Math.max(untilMs, Date.now() + HELD_REDELIVERY_FLOOR_MS);
		const ref = this.#registry.get(agentId);
		let held = this.#held.get(agentId);
		if (held && !isHeldRecipient(held, ref)) {
			// Held for an agent that ended: another agent took its id since, and its messages are not this one's.
			this.#held.delete(agentId);
			clearTimeout(held.timer);
			void this.#reportAllUndelivered(held.messages, replacedRecipientError(agentId));
			held = undefined;
		}
		if (!held) {
			const recipient = ref && { generation: ref.generation, lineage: agentLineage(ref) };
			held = { messages: [], recipient, atMs, timer: this.#armHeld(agentId, atMs) };
			this.#held.set(agentId, held);
		} else if (atMs > held.atMs) {
			// The later end stands: no held message goes before the last cooldown its recipient met has ended.
			clearTimeout(held.timer);
			held.atMs = atMs;
			held.timer = this.#armHeld(agentId, atMs);
		}
		for (const message of messages) {
			if (!held.messages.some(kept => kept.id === message.id)) held.messages.push(message);
		}
		// In the order they were sent, whichever stopped run handed each back: a later stop can return an older one.
		held.messages.sort(bySendOrder);
	}

	/**
	 * A held message never keeps the process alive. A cooldown past a timer's range ({@link MAX_TIMER_DELAY_MS})
	 * arms the timer again when it fires, until the cooldown has ended.
	 */
	#armHeld(agentId: string, atMs: number): NodeJS.Timeout {
		const timer = setTimeout(
			() => {
				const held = this.#held.get(agentId);
				if (held?.timer !== timer) return;
				if (Date.now() < held.atMs) {
					held.timer = this.#armHeld(agentId, held.atMs);
					return;
				}
				void this.#deliverHeld(agentId);
			},
			Math.min(MAX_TIMER_DELAY_MS, Math.max(0, atMs - Date.now())),
		);
		timer.unref?.();
		return timer;
	}

	/**
	 * Delivers again what `agentId` handed back, in the order it was sent, through the path a send takes (no new send
	 * marks: the sends were recorded when they went out), so a broadcast leg keeps the broadcast's rule. A run the
	 * same cooldown stops again hands the messages back again. A message whose recipient another agent replaced
	 * meanwhile, or a broadcast leg whose recipient no longer runs, goes to no one: its sender is told.
	 */
	async #deliverHeld(agentId: string): Promise<void> {
		const held = this.#held.get(agentId);
		if (!held) return;
		this.#held.delete(agentId);
		for (const message of held.messages) {
			const ref = this.#registry.get(agentId);
			let receipt: IrcDeliveryReceipt;
			if (ref && !isHeldRecipient(held, ref)) {
				receipt = { to: agentId, outcome: "failed", error: replacedRecipientError(agentId) };
			} else {
				try {
					// Checked again once a revival has settled: another agent can take the id while it runs.
					receipt = await this.#deliver(
						{ ...message, resent: true },
						{ localOnly: true, accepts: current => isHeldRecipient(held, current) },
					);
				} catch (error) {
					receipt = {
						to: agentId,
						outcome: "failed",
						error: error instanceof Error ? error.message : String(error),
					};
				}
			}
			if (receipt.outcome === "failed") await this.#reportUndelivered(message, receipt.error);
		}
	}

	async #reportAllUndelivered(messages: readonly IrcMessage[], error: string): Promise<void> {
		for (const message of messages) await this.#reportUndelivered(message, error);
	}

	/** Tells the sender of a held message that the bus could not deliver it once the cooldown ended. */
	async #reportUndelivered(message: IrcMessage, error: string | undefined): Promise<void> {
		const body =
			`\`${message.to}\` could not answer your message while every model it can use was cooling, so the message ` +
			`was held for it until the cooldown ended. Delivering it again then failed${error ? `: ${error}` : ""}. ` +
			`\`${message.to}\` has not answered it. The message began: "${excerptOf(message.body)}"`;
		try {
			// A relay: an answer to the sender's message, which never draws an automatic reply. The notice about a
			// broadcast leg is flagged as a broadcast too: like the broadcast it reports, it asks nothing, so it goes into
			// the sender's conversation and starts no turn there.
			const receipt = await this.send({
				from: message.to,
				to: message.from,
				body,
				replyTo: message.id,
				wakeRelay: true,
				...(message.broadcast === true ? { broadcast: true } : {}),
			});
			if (receipt.outcome === "failed") {
				logger.warn("IrcBus: could not tell a sender that its held message was not delivered", {
					from: message.from,
					to: message.to,
					error: receipt.error,
				});
			}
		} catch (error) {
			logger.warn("IrcBus: could not tell a sender that its held message was not delivered", {
				from: message.from,
				to: message.to,
				error: String(error),
			});
		}
	}

	#dropHeld(): void {
		for (const held of this.#held.values()) clearTimeout(held.timer);
		this.#held.clear();
	}

	/**
	 * Whether `from` successfully sent `to` anything, progress included, at or
	 * after `sinceTs`. The wake-turn relay uses it to skip agents that already
	 * answered their waker themselves, or promised it a later answer.
	 */
	sentSince(from: string, to: string, sinceTs: number): boolean {
		return [this.#lastSent, this.#lastProgress].some(table => (table.get(from)?.get(to)?.ts ?? -1) >= sinceTs);
	}

	/** {@link sentSince}; a worker's proxy sends it in `call` mode. */
	async sentSinceAsync(from: string, to: string, sinceTs: number): Promise<boolean> {
		return this.sentSince(from, to, sinceTs);
	}

	/**
	 * Agents `from` messaged directly at or after `sinceTs` that have not
	 * answered since, with when the latest of those messages went out: the
	 * replies a `wait` can block for. A non-broadcast message back answers, and
	 * so does a settled job of the agent `from` owns, which delivers its result.
	 * Progress answers nothing; it marks the request `promised`, and from then on only
	 * an explicit message answers it (a job settling the turn that sent the
	 * progress must not). "Since" is by send order, not timestamp, so an answer
	 * to an earlier question never settles a later one sent within the same
	 * millisecond. Each row quotes the asking message and, when promised, the
	 * latest progress note. A message still being delivered counts from when it
	 * went out, marked `delivering`.
	 */
	unansweredSends(from: string, sinceTs: number): UnansweredSend[] {
		const latest = new Map<string, { mark: SendMark; delivering: boolean }>();
		for (const [to, mark] of this.#lastDirect.get(from) ?? []) latest.set(to, { mark, delivering: false });
		for (const sending of this.#delivering.values()) {
			if (sending.from !== from) continue;
			if ((latest.get(sending.to)?.mark.seq ?? 0) < sending.mark.seq) {
				latest.set(sending.to, { mark: sending.mark, delivering: true });
			}
		}
		const unanswered: UnansweredSend[] = [];
		for (const [to, { mark: sent, delivering }] of latest) {
			if (sent.ts < sinceTs) continue;
			const after = (table: Map<string, Map<string, SendMark>>) => (table.get(to)?.get(from)?.seq ?? 0) > sent.seq;
			const promised = after(this.#lastProgress);
			if (after(this.#lastReply) || (!promised && after(this.#lastJobReply))) continue;
			const row: UnansweredSend = { to, sentAt: sent.ts, promised, ask: sent.excerpt };
			const promise = promised ? this.#lastProgress.get(to)?.get(from)?.excerpt : undefined;
			if (promise !== undefined) row.promise = promise;
			if (delivering) row.delivering = true;
			unanswered.push(row);
		}
		return unanswered;
	}

	/**
	 * When `from` last sent `to` a message that ends a wait of `to`'s: a
	 * non-broadcast message that is not progress (wake relays included). A
	 * block `to` took before then is ending, however long its release takes.
	 */
	lastMessageAt(from: string, to: string): number | undefined {
		return this.#lastReply.get(from)?.get(to)?.ts;
	}

	/**
	 * Why `to` no longer runs for a broadcast leg: it has no record, or another agent took its id since the broadcast
	 * chose it (`generation`, when given, differs: `removed`), it was killed (`aborted`: `stopped`), or it parked
	 * (`parked`). A park still in flight is waited out first ({@link #broadcastPark}). Undefined while it may still
	 * take the leg.
	 */
	#broadcastStop(to: string, generation: number | undefined): BroadcastStopReason | undefined {
		const ref = this.#registry.get(to);
		if (!ref || (generation !== undefined && ref.generation !== generation)) return "removed";
		if (ref.status === "aborted") return "stopped";
		if (ref.status === "parked") return "parked";
		return undefined;
	}

	/**
	 * For a broadcast leg, the wait for a park of its recipient in flight under the lifecycle that manages this bus's
	 * registry, or for a worker's retirement fence that holds the recipient until the worker ends or its deadline
	 * passes (AgentLifecycleManager.parkInFlight); undefined when there is none, and always for a direct message. A
	 * park decides only after a yield whether it takes the agent: it keeps one that is not idle, runs a turn or owes
	 * IRC wakes (AgentLifecycleManager.park). The wait neither cancels the park nor revives the agent, as the
	 * lifecycle gate's `ensureLive` would. Callers loop until this answers undefined and read the recipient with no
	 * await after that answer, so no park or fence can begin in between: a parked agent is refused, a kept one takes
	 * the leg.
	 */
	#broadcastPark(message: IrcMessage): Promise<void> | undefined {
		if (message.broadcast !== true) return undefined;
		const lifecycle = this.#lifecycle();
		if (!(lifecycle instanceof AgentLifecycleManager) || !lifecycle.manages(this.#registry)) return undefined;
		return lifecycle.parkInFlight(message.to);
	}

	/**
	 * The stop refusal of a broadcast leg whose recipient no longer runs ({@link #broadcastStop}). Undefined for a leg
	 * that goes on, and for any message that is not a broadcast.
	 */
	#broadcastStopRefusal(message: IrcMessage, generation: number | undefined): IrcDeliveryReceipt | undefined {
		if (message.broadcast !== true) return undefined;
		const reason = this.#broadcastStop(message.to, generation);
		return reason === undefined ? undefined : broadcastStoppedRefusal(message.to, reason);
	}

	/**
	 * `accepts` limits the recipient to one agent: once any revival has settled, and before the hand-off, a registered
	 * ref it refuses gets nothing, and the receipt fails.
	 */
	async #deliver(
		message: IrcMessage,
		options: { localOnly?: boolean; accepts?: (ref: AgentRef) => boolean; recipientGeneration?: number },
	): Promise<IrcDeliveryReceipt> {
		// A broadcast reaches only the agents that ran a turn when it was sent, and it starts none: a leg whose
		// recipient parked, was killed or was removed since then is refused here, before the lookup below answers an
		// unknown agent and before the lifecycle gate revives the recipient. A park in flight is waited out first.
		for (let park = this.#broadcastPark(message); park; park = this.#broadcastPark(message)) await park;
		const stopped = this.#broadcastStopRefusal(message, options.recipientGeneration);
		if (stopped) return stopped;
		const ref = this.#registry.get(message.to);
		const mesh = ref || options.localOnly ? undefined : agentMesh();
		const peer = mesh && parsePeerAddress(message.to);
		if (mesh && peer && peer.pid !== process.pid) {
			// Another omp instance (any project): the mesh forwards it, and the
			// recipient's own bus decides how it lands.
			return mesh.send(peer, message.from, message.body, message.progress);
		}
		if (!ref) {
			return {
				to: message.to,
				outcome: "failed",
				error: `Unknown agent "${message.to}" — check the subagent roster or read history:// for known peers.`,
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

		// An agent without a local session (an extension runs it elsewhere) takes messages through its receiver.
		const receive = this.#receivers.get(message.to);
		if (receive) {
			try {
				await receive(message);
			} catch (error) {
				return { to: message.to, outcome: "failed", error: error instanceof Error ? error.message : String(error) };
			}
			this.#relayToMainUi(message);
			return { to: message.to, outcome: "injected" };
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

		const priorSession = ref.session;
		let revived = false;
		if (needsLifecycleGate) {
			try {
				const liveSession = await lifecycle.ensureLive(message.to);
				// Revival = we did not keep the same live instance (parked start, or
				// park completed and a fresh session was rebuilt).
				revived = !priorSession || liveSession !== priorSession;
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

		const current = this.#registry.get(message.to);
		if (current && options.accepts && !options.accepts(current)) {
			return { to: message.to, outcome: "failed", error: replacedRecipientError(message.to) };
		}
		// A broadcast leg checks its recipient again after the gate's await: an Agent Hub kill, a park or another
		// agent registered under the id may have come meanwhile. No await comes between here and the hand-off below.
		const stoppedSinceGate = this.#broadcastStopRefusal(message, options.recipientGeneration);
		if (stoppedSinceGate) return stoppedSinceGate;

		// A pending bus wait from the recipient consumes the message directly
		// and never hits the inbox; the `wait` tool hands it to its own session,
		// which injects it as a user turn.
		const waiter = this.#takeMatchingWaiter(message);
		if (waiter) {
			waiter.resolve(message);
			this.#relayToMainUi(message);
			return { to: message.to, outcome: revived ? "revived" : "injected" };
		}

		const session = this.#registry.get(message.to)?.session;
		if (!session) {
			return { to: message.to, outcome: "failed", error: `Agent "${message.to}" has no live session.` };
		}

		try {
			const delivery = await session.deliverIrcMessage(message);
			// The session refused a broadcast leg: its agent stopped running while the leg waited for admission.
			if (delivery === "stopped") {
				return broadcastStoppedRefusal(
					message.to,
					this.#broadcastStop(message.to, options.recipientGeneration) ?? "stopped",
				);
			}
			// The session admitted the leg, but its agent may have stopped while the answer came back (a worker's
			// session answers over RPC, and a kill can land between its own check and its admission), or a park that
			// began meanwhile may take it: that agent does not run with the leg, which goes no further than its
			// disposed session or its transcript.
			for (let park = this.#broadcastPark(message); park; park = this.#broadcastPark(message)) await park;
			const stoppedAfterHandOff = this.#broadcastStopRefusal(message, options.recipientGeneration);
			if (stoppedAfterHandOff) return stoppedAfterHandOff;
			this.#relayToMainUi(message);
			return { to: message.to, outcome: revived ? "revived" : delivery };
		} catch (error) {
			// A broadcast leg the session rejected once its agent stopped running (an Agent Hub kill closed the
			// worker's link, or disposed the session during admission) is that stop: the leg is refused, and
			// nothing is kept for an agent that a broadcast does not start.
			for (let park = this.#broadcastPark(message); park; park = this.#broadcastPark(message)) await park;
			const stoppedAtHandOff = this.#broadcastStopRefusal(message, options.recipientGeneration);
			if (stoppedAtHandOff) return stoppedAtHandOff;
			// Live hand-off failed (e.g. recipient disposed mid-shutdown): buffer
			// the message so a later `wait`/`inbox` from the recipient can still
			// pick it up. The receipt stays "failed" — the recipient has not
			// seen it.
			this.#enqueue(message);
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

		const settle = (
			outcome: { kind: "message"; msg: IrcMessage } | { kind: "timeout" } | { kind: "abort"; error: Error },
		): void => {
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
			cancel: () => cleanup(),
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
	 * block without draining the entire backlog.
	 */
	take(agentId: string, from?: string): IrcMessage | undefined {
		return this.#takeFromMailbox(agentId, msg => from === undefined || msg.from === from);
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
	 * own `deliverIrcMessage` already shows the message, and as sender the
	 * irc send tool call already rendered the outbound body — relaying it
	 * again would duplicate it in the transcript. Skipped too for a message
	 * delivered again after a model cooldown: its first delivery drew the card.
	 */
	#relayToMainUi(message: IrcMessage): void {
		if (message.to === MAIN_AGENT_ID || message.from === MAIN_AGENT_ID || message.resent) return;
		const mainSession = this.#registry.get(MAIN_AGENT_ID)?.session;
		if (!mainSession) return;
		const record: CustomMessage = {
			role: "custom",
			customType: "irc:relay",
			content: `[IRC \`${message.from}\` → \`${message.to}\`]\n\n${message.body}`,
			display: true,
			details: {
				from: message.from,
				...(message.fromLabel ? { fromLabel: message.fromLabel } : {}),
				to: message.to,
				body: message.body,
			},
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
