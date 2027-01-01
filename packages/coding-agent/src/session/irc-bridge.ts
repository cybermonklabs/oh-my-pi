import {
	type Agent,
	type AgentMessage,
	ASIDE_MESSAGE_DISCARD,
	type CommittableAsideMessage,
} from "@oh-my-pi/pi-agent-core";
import { isRecord, logger, prompt } from "@oh-my-pi/pi-utils";
import { IrcBus } from "../irc/bus";
import { type IrcMessage, OPERATOR_SENDER_ID } from "../irc/irc-types";
import parentIrcSteerTemplate from "../prompts/steering/parent-irc.md" with { type: "text" };
import ircIncomingTemplate from "../prompts/system/irc-incoming.md" with { type: "text" };
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import type { AgentSessionEvent } from "./agent-session-events";
import type { IdleRecord } from "./agent-session-types";
import { escapeHarnessTags } from "./harness-tags";
import type { CustomMessage } from "./messages";
import { takeQueuedGroups } from "./queued-messages";
import type { SessionManager } from "./session-manager";

/** Capabilities the IRC bridge borrows from its owning session. */
export interface IrcBridgeHost {
	agent: Agent;
	sessionManager: SessionManager;
	isDisposed(): boolean;
	isStreaming(): boolean;
	planModeEnabled(): boolean;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	wakeForIrc(records: AgentMessage[]): void;
	recordIdle(record: IdleRecord): void;
	/** The address this agent takes messages for now (`AgentRef.address`), if the registry gave it one. */
	deliveryAddress(): number | undefined;
}

/** Every queued IRC record, by queue: what a session transition clears and a rollback restores. */
export interface IrcPendingSnapshot {
	interrupts: AgentMessage[];
	asides: AgentMessage[];
	deferredWakes: AgentMessage[];
	idleWakes: AgentMessage[];
}

/** Discard each record's delivery receipt when the record will never reach the transcript. */
export function discardRecordReceipts(records: readonly AgentMessage[], error: Error): void {
	for (const record of records) (record as CommittableAsideMessage)[ASIDE_MESSAGE_DISCARD]?.(error);
}

/**
 * Whether `record` is an incoming IRC message bound to another address than `address` (`IrcMessage.toAddress`): one
 * for a conversation its session has since left.
 */
export function isIrcRecordForOtherAddress(record: AgentMessage, address: number): boolean {
	if (record.role !== "custom" || record.customType !== "irc:incoming" || !isRecord(record.details)) return false;
	const to = record.details.toAddress;
	return typeof to === "number" && to !== address;
}

/** Longest quote of a dropped message in the notice its sender gets (see {@link noticeLeftConversation}). */
const NOTICE_EXCERPT_MAX_CHARS = 280;

/** Parent steers made from an automatic answer (a wake relay, or one of the notices below): they ask nothing. */
const automaticSteers = new WeakSet<AgentMessage>();

/** The id and the sender's address of the message each parent steer was made of: what its notice answers. */
const steerOrigins = new WeakMap<AgentMessage, { id: string; fromAddress?: number }>();

/** A message whose sender a notice tells of its loss. */
interface SentMessage {
	from: string;
	/** The sender's address when it sent: the notice goes to that agent alone. */
	fromAddress?: number;
	/** The message's id: the notice answers it. */
	id?: string;
	body: string;
	viaMesh: boolean;
}

/** Who sent `record` and what, for an IRC message or a parent steer; undefined for anything else. */
function sentMessage(record: AgentMessage): SentMessage | undefined {
	// An automatic answer (a wake relay, or one of these notices) asks nothing: a notice of its loss would only loop.
	if (record.role === "user" && record.parentIrc) {
		if (automaticSteers.has(record)) return undefined;
		return { from: record.parentIrc.from, body: record.parentIrc.body, viaMesh: false, ...steerOrigins.get(record) };
	}
	if (record.role !== "custom" || record.customType !== "irc:incoming" || !isRecord(record.details)) return undefined;
	const { from, message, viaMesh, wakeRelay, fromAddress, id } = record.details;
	if (typeof from !== "string" || typeof message !== "string" || wakeRelay === true) return undefined;
	return {
		from,
		body: message,
		viaMesh: viaMesh === true,
		...(typeof fromAddress === "number" ? { fromAddress } : {}),
		...(typeof id === "string" ? { id } : {}),
	};
}

/** The text of the notice {@link noticeLeftConversation} sends for a message `recipient` dropped unread. */
export function leftConversationNotice(recipient: string, body: string): string {
	const text = body.replace(/\s+/g, " ").trim();
	const excerpt = text.length <= NOTICE_EXCERPT_MAX_CHARS ? text : `${text.slice(0, NOTICE_EXCERPT_MAX_CHARS - 1)}…`;
	return `Your message to ${recipient} was not delivered: ${recipient} started a new conversation before it read it: «${excerpt}»`;
}

/**
 * The error a wake turn observer's finish gets when the turn never ran: the agent started a new conversation while the
 * observer started, and the records that woke it were withdrawn. Their senders were told
 * ({@link noticeLeftConversation}); the observer owes them no answer of its own.
 */
export class IrcRecordsWithdrawnError extends Error {
	constructor(recipient: string) {
		super(`${recipient} started a new conversation before it read the messages that woke it.`);
		this.name = "IrcRecordsWithdrawnError";
	}
}

/**
 * Tells the sender of each of `records`, IRC messages and parent steers, that `recipient` dropped it unread because it
 * started a new conversation ({@link sendDropNotice}).
 */
export function noticeLeftConversation(records: readonly AgentMessage[], recipient: string): void {
	for (const record of records) {
		const sent = sentMessage(record);
		if (sent) sendDropNotice(sent, recipient);
	}
}

/**
 * Tells the sender of `msg`, a bus message `msg.to` had a successful receipt for, that it dropped it unread because it
 * started a new conversation: the notice {@link noticeLeftConversation} sends for a record.
 */
export function noticeDroppedMessage(msg: IrcMessage): void {
	if (msg.wakeRelay === true) return;
	sendDropNotice(
		{
			from: msg.from,
			body: msg.body,
			viaMesh: msg.viaMesh === true,
			id: msg.id,
			...(msg.fromAddress !== undefined ? { fromAddress: msg.fromAddress } : {}),
		},
		msg.to,
	);
}

/**
 * The notice goes to the agent that sent the message, at the address it sent from, not to another that took its id
 * since; another instance's sender gets it over the mesh alone. It answers the message (`replyTo`): a `wait` of the
 * sender ends on it, and a turn it wakes relays nothing back. A message the operator typed gets none.
 */
function sendDropNotice(sent: SentMessage, recipient: string): void {
	if (sent.from === OPERATOR_SENDER_ID) return;
	const body = leftConversationNotice(recipient, sent.body);
	const binding = sent.viaMesh
		? { remoteOnly: true }
		: { localOnly: true, ...(sent.fromAddress !== undefined ? { toAddress: sent.fromAddress } : {}) };
	IrcBus.global()
		.send({
			from: recipient,
			to: sent.from,
			body,
			wakeRelay: true,
			...(sent.id !== undefined ? { replyTo: sent.id } : {}),
			...binding,
		})
		.then(
			receipt => {
				if (receipt.outcome === "failed") {
					logger.debug("Notice of a dropped message not delivered", { to: sent.from, error: receipt.error });
				}
			},
			error => logger.warn("Notice of a dropped message failed", { to: sent.from, error: String(error) }),
		);
}

/** Owns incoming IRC queues and the session's non-interrupting aside queue. */
export class IrcBridge {
	/** Each parent steer, with the address of the agent that sent it: tracked by object identity, without trusting
	 *  prompt text or publication on receipt. */
	readonly #parentSteers = new WeakMap<AgentMessage, number | undefined>();
	/** Each parent steer bound to an address of this agent (`IrcMessage.toAddress`), with that address. */
	readonly #steerAddresses = new WeakMap<AgentMessage, number>();
	/** A subagent's records from anyone but its parent: answered in their own turn, never by
	 *  extending a finished one (whose text is the subagent's result). */
	readonly #peerMessages = new WeakSet<AgentMessage>();
	/** Queued peer broadcast legs and progress notes: they ask nothing of the recipient, so
	 *  they inject at the next step boundary like any record but never cut a `wait` short.
	 *  A broadcast leg from the recipient's ancestor does interrupt and is not kept here. */
	readonly #quietRecords = new WeakSet<AgentMessage>();
	/**
	 * Accepted records bound to an address of this agent (an IRC message's `toAddress`, or the parent steer made of it)
	 * that no prompt and no transcript has taken yet, wherever they wait: a queue, a reset window, a wake being prepared,
	 * a run's request being prepared. A new address withdraws those bound to another ({@link withdrawForAddress}).
	 */
	readonly #undelivered = new Set<AgentMessage>();
	/** Records withdrawn before anything took them: nothing delivers them after that. */
	readonly #withdrawn = new WeakSet<AgentMessage>();

	readonly #host: IrcBridgeHost;
	#interrupts: AgentMessage[] = [];
	#asides: AgentMessage[] = [];
	/** Wake-intended records parked while a pooled yield contract owns the worker or a
	 *  driven run holds wakes (`AgentSession.holdIrcWakes`). Turns must not flush these
	 *  (no observer would reply to the sender); they resume into a monitored wake once
	 *  the contract clears or the hold is released. */
	#deferredWakes: AgentMessage[] = [];
	/** Wake records waiting out the session's idle delivery window, after which they start a turn
	 *  together with whatever else was delivered meanwhile. Invisible to turn injection, as
	 *  {@link #deferredWakes} are. */
	#idleWakes: AgentMessage[] = [];
	/** In-flight wake-turn relays owed to peers. */
	readonly #pendingReplies = new Set<Promise<void>>();

	constructor(host: IrcBridgeHost) {
		this.#host = host;
	}

	/** Identifies a consumed user-role steer as an actual parent IRC request, not another agent-authored steer. */
	isParentSteer(message: AgentMessage): boolean {
		return this.#parentSteers.has(message);
	}

	/** The address of the agent that sent the parent steer `message`: the agent that held the parent's id then. */
	parentSteerAddress(message: AgentMessage): number | undefined {
		return this.#parentSteers.get(message);
	}

	/** Whether `record` came to a subagent from anyone but its parent, or as a broadcast leg. */
	isPeerMessage(record: AgentMessage): boolean {
		return this.#peerMessages.has(record);
	}

	/** Whether an incoming message can interrupt a wait: anything queued but a peer
	 *  broadcast or progress note. */
	hasInterrupts(): boolean {
		return this.#interrupts.some(record => !this.#quietRecords.has(record));
	}

	/** Whether an aside is ready for step-boundary injection (not a parked wake). */
	hasAsides(): boolean {
		return this.#asides.length > 0;
	}

	/**
	 * Whether a queued record wakes a turn once the session idles. Parked deferred wakes do
	 * not: they wait for a turn of their own after the driven run or pooled contract that
	 * parked them.
	 */
	hasWakeable(): boolean {
		return this.#interrupts.length > 0 || this.#asides.length > 0 || this.#idleWakes.length > 0;
	}

	/** Whether a record that {@link hasWakeable} counts passes `predicate`. */
	someWakeable(predicate: (record: AgentMessage) => boolean): boolean {
		return this.#interrupts.some(predicate) || this.#asides.some(predicate) || this.#idleWakes.some(predicate);
	}

	/** Whether any undelivered IRC record remains queued. */
	hasPending(): boolean {
		return this.hasWakeable() || this.#deferredWakes.length > 0;
	}

	/** Whether an IRC message from `from` is still queued for a turn yet to run. */
	hasQueuedFrom(from: string): boolean {
		return [this.#interrupts, this.#asides, this.#deferredWakes, this.#idleWakes].some(queue =>
			queue.some(
				record =>
					record.role === "custom" &&
					record.customType === "irc:incoming" &&
					isRecord(record.details) &&
					record.details.from === from,
			),
		);
	}

	/** Distinct senders with an IRC message still queued for a turn yet to run (see {@link hasQueuedFrom}). */
	queuedSenders(): string[] {
		const senders = new Set<string>();
		for (const queue of [this.#interrupts, this.#asides, this.#deferredWakes, this.#idleWakes]) {
			for (const record of queue) {
				if (record.role !== "custom" || record.customType !== "irc:incoming" || !isRecord(record.details)) continue;
				const from = record.details.from;
				if (typeof from === "string") senders.add(from);
			}
		}
		return [...senders];
	}

	/** Waits until every in-flight wake-turn relay has settled. */
	async waitForReplies(): Promise<void> {
		while (this.#pendingReplies.size > 0) {
			await Promise.all(this.#pendingReplies);
		}
	}

	/** Registers a reply obligation that {@link waitForReplies} must outlast. */
	trackReply(pending: Promise<void>): void {
		this.#pendingReplies.add(pending);
		void pending.finally(() => this.#pendingReplies.delete(pending));
	}

	/** Takes queued IRC records in interrupt-before-aside order; `keepPeerMessages` leaves a
	 *  subagent's non-parent messages queued for their own wake turn. */
	drainPending(options?: { keepPeerMessages?: boolean }): AgentMessage[] {
		if (options?.keepPeerMessages) {
			const isPeer = (record: AgentMessage) => this.isPeerMessage(record);
			const records = [...this.#interrupts, ...this.#asides].filter(record => !isPeer(record));
			this.#interrupts = this.#interrupts.filter(isPeer);
			this.#asides = this.#asides.filter(isPeer);
			return records;
		}
		const records = [...this.#interrupts, ...this.#asides];
		this.#interrupts = [];
		this.#asides = [];
		return records;
	}

	/** Snapshots and discards every queued IRC record — used when a session-boundary transition
	 *  (new/switch) begins, since an aborted turn skips its final aside poll and would otherwise
	 *  leak the outgoing transcript's extension/peer content into the next session via the first
	 *  ordinary prompt's `flushPending()`. Deferred wakes ride along: without them a later
	 *  contract clear could wake the new transcript with a peer message belonging to the
	 *  previous session; idle wakes likewise. Pass the snapshot to `restorePending` to undo
	 *  the clear if the transition is rolled back. */
	clearPending(): IrcPendingSnapshot {
		const snapshot = {
			interrupts: this.#interrupts,
			asides: this.#asides,
			deferredWakes: this.#deferredWakes,
			idleWakes: this.#idleWakes,
		};
		this.#interrupts = [];
		this.#asides = [];
		this.#deferredWakes = [];
		this.#idleWakes = [];
		return snapshot;
	}

	/** Snapshots and discards what {@link clearPending} does, for an in-place context reset
	 *  (`/clear`), except a peer's deferred wake: it waits on a wake hold or on a turn of its
	 *  own, not on the cleared transcript, so it stays queued. */
	clearPendingForContextReset(): IrcPendingSnapshot {
		const snapshot = this.clearPending();
		const isPeer = (record: AgentMessage) => this.isPeerMessage(record);
		this.#deferredWakes = snapshot.deferredWakes.filter(isPeer);
		snapshot.deferredWakes = snapshot.deferredWakes.filter(record => !isPeer(record));
		return snapshot;
	}

	/** Restores a snapshot taken by `clearPending`, for a rolled-back session transition. Merges
	 *  ahead of whatever queued in the meantime (e.g. an in-flight IRC auto-reply appending while
	 *  the rolled-back switch's async load/hooks were still running) instead of overwriting it, so
	 *  those newly arrived records aren't silently discarded — snapshot records precede them since
	 *  they arrived first. */
	restorePending(snapshot: IrcPendingSnapshot): void {
		this.#interrupts = [...snapshot.interrupts, ...this.#interrupts];
		this.#asides = [...snapshot.asides, ...this.#asides];
		this.#deferredWakes = [...snapshot.deferredWakes, ...this.#deferredWakes];
		this.#idleWakes = [...snapshot.idleWakes, ...this.#idleWakes];
	}

	/** Queues records for the next step-boundary aside injection: IRC wakes deferred by a
	 *  session transition, and extension `deliverAs: "aside"` sends. */
	queueAside(records: AgentMessage[]): void {
		this.#asides.push(...records);
	}

	/** Parks wake-intended records while a pooled contract owns the worker. Unlike
	 *  asides, these are invisible to turn injection (`flushPending`, the loop
	 *  aside poll) and resume into a monitored wake once the contract clears. */
	queueDeferredWake(records: AgentMessage[]): void {
		this.#deferredWakes.push(...records);
	}

	/** Takes parked wake records for a post-clear monitored wake, oldest first. */
	drainDeferredWakes(): AgentMessage[] {
		const records = this.#deferredWakes;
		this.#deferredWakes = [];
		return records;
	}

	/** Holds wake records until the idle delivery window closes (see {@link drainIdleWakes}). */
	queueIdleWake(records: AgentMessage[]): void {
		this.#idleWakes.push(...records);
	}

	/** Takes the records held for the idle delivery window, oldest first. */
	drainIdleWakes(): AgentMessage[] {
		const records = this.#idleWakes;
		this.#idleWakes = [];
		return records;
	}

	/** Takes matching records, with their companions, out of every queue a tagged input can wait in. */
	withdrawAsides(matches: (record: AgentMessage) => boolean): AgentMessage[] {
		const removed = takeQueuedGroups(this.#asides, matches);
		removed.push(...takeQueuedGroups(this.#deferredWakes, matches));
		removed.push(...takeQueuedGroups(this.#idleWakes, matches));
		return removed;
	}

	/** Takes every queued record that `matches` out of every queue, in queue order. */
	takeRecords(matches: (record: AgentMessage) => boolean): AgentMessage[] {
		const taken: AgentMessage[] = [];
		const keep = (queue: AgentMessage[]): AgentMessage[] =>
			queue.filter(record => {
				if (!matches(record)) return true;
				taken.push(record);
				return false;
			});
		this.#interrupts = keep(this.#interrupts);
		this.#asides = keep(this.#asides);
		this.#deferredWakes = keep(this.#deferredWakes);
		this.#idleWakes = keep(this.#idleWakes);
		return taken;
	}

	/** The address of this agent that `record` is bound to: an IRC message's `toAddress`, or a parent steer's. */
	boundAddress(record: AgentMessage): number | undefined {
		const steer = this.#steerAddresses.get(record);
		if (steer !== undefined) return steer;
		if (record.role !== "custom" || record.customType !== "irc:incoming" || !isRecord(record.details))
			return undefined;
		const to = record.details.toAddress;
		return typeof to === "number" ? to : undefined;
	}

	/** Whether `record` was withdrawn before a prompt or a transcript took it: nothing delivers it now. */
	isWithdrawn(record: AgentMessage): boolean {
		return this.#withdrawn.has(record);
	}

	/** `records` reached a prompt or a transcript, or left for another reason: a new address no longer withdraws them. */
	release(records: Iterable<AgentMessage>): void {
		for (const record of records) this.#undelivered.delete(record);
	}

	/** A send refused after {@link release}: those of `records` bound to an address are undelivered again. */
	restore(records: Iterable<AgentMessage>): void {
		for (const record of records) {
			if (!this.#withdrawn.has(record) && this.boundAddress(record) !== undefined) this.#undelivered.add(record);
		}
	}

	/**
	 * The agent takes messages for `address` now: withdraws every undelivered record bound to another address, wherever
	 * it waits, and takes those still queued out of the queues. A record `delivered` names, one a transcript already
	 * holds by a path that did not release it, stays delivered. Returns the withdrawn in the order they were accepted;
	 * their senders are owed the notice ({@link noticeLeftConversation}).
	 */
	withdrawForAddress(address: number, delivered?: (record: AgentMessage) => boolean): AgentMessage[] {
		const withdrawn: AgentMessage[] = [];
		for (const record of this.#undelivered) {
			const to = this.boundAddress(record);
			if (to === undefined || to === address) continue;
			if (delivered?.(record)) this.#undelivered.delete(record);
			else withdrawn.push(record);
		}
		// All are marked before anything is told: a listener that the notices or the queue changes reach sees them gone.
		for (const record of withdrawn) {
			this.#undelivered.delete(record);
			this.#withdrawn.add(record);
		}
		this.takeRecords(record => this.#withdrawn.has(record));
		return withdrawn;
	}

	/**
	 * A rewind forgets every undelivered record: withdrawn with no notice, and taken out of the queues. Returns them, so
	 * that their unwritten receipts are discarded.
	 */
	withdrawAllUndelivered(): AgentMessage[] {
		const withdrawn = [...this.#undelivered];
		for (const record of withdrawn) this.#withdrawn.add(record);
		this.#undelivered.clear();
		this.takeRecords(record => this.#withdrawn.has(record));
		return withdrawn;
	}

	/**
	 * The last check before a prompt or a transcript takes `records`, with `address` the one the agent takes messages
	 * for now. Removes from `records`, in place, each one withdrawn before, and withdraws and removes each one bound to
	 * another address. Returns those withdrawn here, whose senders are owed the notice.
	 */
	takeLeft(records: AgentMessage[], address: number | undefined): AgentMessage[] {
		const left: AgentMessage[] = [];
		let kept = 0;
		for (const record of records) {
			if (this.#withdrawn.has(record)) continue;
			const to = this.boundAddress(record);
			if (address !== undefined && to !== undefined && to !== address) {
				this.#undelivered.delete(record);
				this.#withdrawn.add(record);
				left.push(record);
				continue;
			}
			records[kept++] = record;
		}
		records.length = kept;
		return left;
	}

	/** Delivers an IRC message into the recipient session without awaiting any wake turn. */
	async deliver(msg: IrcMessage): Promise<"injected" | "woken"> {
		if (this.#host.isDisposed()) throw new Error("Recipient session is disposed.");
		const streaming = this.#host.isStreaming();
		const planModeIdle = !streaming && this.#host.planModeEnabled();
		const registry = AgentRegistry.global();
		const parentId = registry.get(msg.to)?.parentId;
		// Another instance's agent is none of this process's agents, whatever its id.
		const local = msg.viaMesh !== true;
		// The agent that holds the parent's id as the message arrives, read once: listeners of the message's event may
		// replace the parent, and the steer belongs to the agent checked here.
		const parentAddress = parentId === undefined ? undefined : registry.get(parentId)?.address;
		// From the parent: the agent that holds the parent's id now sent it (by the address the message carries, if any).
		const fromParent =
			local && parentId === msg.from && (msg.fromAddress === undefined || parentAddress === msg.fromAddress);
		// A subagent's result answers its parent, and its run may be waiting on its
		// own descendants, whose questions it must see in-run. Anyone else's
		// message, or a broadcast leg, gets a turn of its own: a broadcast asks
		// everyone, so answering it must never replace a finished report.
		let fromDescendant = false;
		const seen = new Set<string>();
		for (
			let id = local ? registry.get(msg.from)?.parentId : undefined;
			id !== undefined && !seen.has(id);
			id = registry.get(id)?.parentId
		) {
			if (id === msg.to) {
				fromDescendant = true;
				break;
			}
			seen.add(id);
		}
		// The recipient's ancestor: its parent, grandparent, and so on. The main
		// agent is the only broadcaster and every subagent descends from it, so a
		// broadcast leg from it interrupts a busy descendant (ending its `wait`)
		// rather than waiting quietly for the next step boundary.
		let fromAncestor = false;
		const walked = new Set<string>();
		for (let id = parentId; id !== undefined && !walked.has(id); id = registry.get(id)?.parentId) {
			if (id === msg.from) {
				fromAncestor = true;
				break;
			}
			walked.add(id);
		}
		const peerMessage = parentId !== undefined && (msg.broadcast === true || (!fromParent && !fromDescendant));
		// An idle subagent runs a monitored wake turn whose output is relayed
		// back to the sender (task executor `relayWakeTurnOutput`); the main
		// agent, mid-turn asides, relays, broadcast legs and progress notes have no such relay.
		const relayOnStop =
			!streaming &&
			!planModeIdle &&
			msg.to !== MAIN_AGENT_ID &&
			msg.wakeRelay !== true &&
			msg.broadcast !== true &&
			msg.progress !== true;
		// A progress note, or a broadcast leg from a peer rather than the
		// recipient's ancestor, asks nothing of the recipient, so a busy one reads
		// it at its next step boundary without being interrupted.
		const quiet = msg.progress === true || (msg.broadcast === true && !fromAncestor);
		// The body is agent-authored (a peer's message, or a wake relay's
		// `<task-result>` around a subagent's output), so it must not close the
		// harness envelope it is rendered into or open a forged one, e.g. a parent
		// steer. `details.message` keeps the raw body for the transcript card and inbox.
		const envelopeBody = escapeHarnessTags(msg.body);
		const record: CustomMessage = {
			role: "custom",
			customType: "irc:incoming",
			content: prompt.render(ircIncomingTemplate, {
				from: msg.from,
				message: envelopeBody,
				replyTo: msg.replyTo ?? "",
				progress: msg.progress === true,
				interrupting: streaming && !quiet,
				relayOnStop,
			}),
			// The parent steer becomes the transcript card when consumed; keep this
			// observation available to listeners without also painting a live card.
			display: !(streaming && fromParent && !peerMessage),
			details: {
				id: msg.id,
				from: msg.from,
				// This process's address of the sender: an automatic answer goes to that agent alone.
				...(msg.fromAddress !== undefined ? { fromAddress: msg.fromAddress } : {}),
				// The address of this agent the message was bound to: a new conversation of the agent does not take it.
				...(msg.toAddress !== undefined ? { toAddress: msg.toAddress } : {}),
				// Another instance's agent: an automatic answer goes back over the mesh alone.
				...(msg.viaMesh ? { viaMesh: true } : {}),
				...(msg.fromLabel ? { fromLabel: msg.fromLabel } : {}),
				message: msg.body,
				...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
				...(msg.wakeRelay ? { wakeRelay: true } : {}),
				...(msg.broadcast ? { broadcast: true } : {}),
				...(msg.progress ? { progress: true } : {}),
				...(fromParent ? { fromParent: true } : {}),
			},
			attribution: "agent",
			timestamp: msg.ts,
		};
		if (peerMessage) this.#peerMessages.add(record);
		void this.#host.emitSessionEvent({ type: "irc_message", message: record });
		// A listener of the event can start a new conversation of this agent: the message is for the one it left.
		const address = this.#host.deliveryAddress();
		if (address !== undefined && isIrcRecordForOtherAddress(record, address)) {
			throw new Error(`${msg.to} started a new conversation; the message was not delivered.`);
		}
		if (streaming) {
			if (fromParent && !peerMessage) {
				const steer: AgentMessage = {
					role: "user",
					content: prompt.render(parentIrcSteerTemplate, { from: msg.from, message: envelopeBody }),
					parentIrc: { from: msg.from, body: msg.body },
					attribution: "agent",
					timestamp: msg.ts,
					steering: true,
				};
				this.#parentSteers.set(steer, parentAddress);
				steerOrigins.set(steer, {
					id: msg.id,
					...(msg.fromAddress !== undefined ? { fromAddress: msg.fromAddress } : {}),
				});
				if (msg.wakeRelay) automaticSteers.add(steer);
				if (msg.toAddress !== undefined) {
					this.#steerAddresses.set(steer, msg.toAddress);
					this.#undelivered.add(steer);
				}
				this.#host.agent.steer(steer);
			} else {
				if (quiet) this.#quietRecords.add(record);
				if (msg.toAddress !== undefined) this.#undelivered.add(record);
				this.#interrupts.push(record);
			}
			return "injected";
		}
		if (msg.toAddress !== undefined) this.#undelivered.add(record);
		if (this.#host.planModeEnabled()) {
			// Bound to an address, it waits out a reset window whole and is recorded in the conversation the agent is in
			// then, only if that is the one it was bound to: else its sender is told. The save follows the make at once.
			let current = false;
			this.#host.recordIdle({
				...(msg.toAddress !== undefined ? { bound: record } : {}),
				make: () => {
					const kept = [record];
					noticeLeftConversation(this.takeLeft(kept, this.#host.deliveryAddress()), msg.to);
					current = kept.length > 0;
					if (current) this.#host.agent.appendMessage(record);
				},
				save: () => {
					if (!current) return;
					this.#host.sessionManager.appendCustomMessage(record);
					this.release([record]);
				},
			});
			return "injected";
		}
		this.#host.wakeForIrc([record]);
		return "woken";
	}

	/** Emits an IRC relay observation for rendering without persisting it. */
	emitRelayObservation(record: CustomMessage): void {
		void this.#host.emitSessionEvent({ type: "irc_message", message: record });
	}

	/** Persists queued IRC records that missed their step-boundary injection, idle wakes included. */
	flushPending(): void {
		for (const record of [...this.drainPending(), ...this.drainIdleWakes()]) {
			if (this.#withdrawn.has(record)) continue;
			this.#host.agent.emitExternalEvent({ type: "message_start", message: record });
			// A listener of the start can give the agent a new address, which withdraws the record and tells its sender.
			if (this.#withdrawn.has(record)) continue;
			this.#host.agent.emitExternalEvent({ type: "message_end", message: record });
			this.#undelivered.delete(record);
		}
	}
}
