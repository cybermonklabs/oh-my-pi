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

/** Who sent `record` and what, for an IRC message or a parent steer; undefined for anything else. */
function sentMessage(record: AgentMessage): { from: string; body: string; viaMesh: boolean } | undefined {
	if (record.role === "user" && record.parentIrc) {
		return { from: record.parentIrc.from, body: record.parentIrc.body, viaMesh: false };
	}
	if (record.role !== "custom" || record.customType !== "irc:incoming" || !isRecord(record.details)) return undefined;
	const { from, message, viaMesh, wakeRelay } = record.details;
	// An automatic answer (a wake relay, or one of these notices) asks nothing: a notice of its loss would only loop.
	if (typeof from !== "string" || typeof message !== "string" || wakeRelay === true) return undefined;
	return { from, body: message, viaMesh: viaMesh === true };
}

/**
 * Tells the sender of each of `records`, IRC messages and parent steers, that `recipient` dropped it unread because it
 * started a new conversation. The notice is bound to no address, so it reaches the agent that holds the sender's id
 * now, whatever conversation that agent is in. It is an answer: a `wait` of the sender ends on it, and a turn it wakes
 * relays nothing back. A message the operator typed gets none, nor does an automatic answer.
 */
export function noticeLeftConversation(records: readonly AgentMessage[], recipient: string): void {
	for (const record of records) {
		const sent = sentMessage(record);
		if (!sent || sent.from === OPERATOR_SENDER_ID) continue;
		const text = sent.body.replace(/\s+/g, " ").trim();
		const excerpt =
			text.length <= NOTICE_EXCERPT_MAX_CHARS ? text : `${text.slice(0, NOTICE_EXCERPT_MAX_CHARS - 1)}…`;
		const body = `Your message to ${recipient} was not delivered: ${recipient} started a new conversation before it read it: «${excerpt}»`;
		IrcBus.global()
			.send({
				from: recipient,
				to: sent.from,
				body,
				wakeRelay: true,
				...(sent.viaMesh ? { remoteOnly: true } : { localOnly: true }),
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
}

/** Owns incoming IRC queues and the session's non-interrupting aside queue. */
export class IrcBridge {
	/** Tracks parent IRC steers by object identity without trusting prompt text or publication on receipt. */
	/** Each parent steer, with the address of the agent that sent it. */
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

	/** Whether `message` is a parent steer bound to another address of this agent than `address`. */
	isSteerForOtherAddress(message: AgentMessage, address: number): boolean {
		const to = this.#steerAddresses.get(message);
		return to !== undefined && to !== address;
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
		// Another instance's agent also names its own sender id and reply id.
		const envelopeBody = escapeHarnessTags(msg.body);
		const record: CustomMessage = {
			role: "custom",
			customType: "irc:incoming",
			content: prompt.render(ircIncomingTemplate, {
				from: escapeHarnessTags(msg.from),
				message: envelopeBody,
				replyTo: escapeHarnessTags(msg.replyTo ?? ""),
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
				// Another instance's agent: an automatic answer goes back over the mesh alone, to the sender's address there,
				// naming its id of the message.
				...(msg.viaMesh ? { viaMesh: true } : {}),
				...(msg.viaMesh && msg.peerFromAddress !== undefined ? { peerFromAddress: msg.peerFromAddress } : {}),
				...(msg.viaMesh && msg.peerMessageId !== undefined ? { peerMessageId: msg.peerMessageId } : {}),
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
				if (msg.toAddress !== undefined) this.#steerAddresses.set(steer, msg.toAddress);
				this.#host.agent.steer(steer);
			} else {
				if (quiet) this.#quietRecords.add(record);
				this.#interrupts.push(record);
			}
			return "injected";
		}
		if (this.#host.planModeEnabled()) {
			// Recorded when the window that holds it closes, in the conversation the agent is in then: only if that is
			// the one the message was bound to. Else its sender is told.
			let current = true;
			this.#host.recordIdle({
				make: () => {
					const address = this.#host.deliveryAddress();
					current = address === undefined || !isIrcRecordForOtherAddress(record, address);
					if (current) this.#host.agent.appendMessage(record);
					else noticeLeftConversation([record], msg.to);
				},
				save: () => {
					if (current) this.#host.sessionManager.appendCustomMessage(record);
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
			this.#host.agent.emitExternalEvent({ type: "message_start", message: record });
			this.#host.agent.emitExternalEvent({ type: "message_end", message: record });
		}
	}
}
