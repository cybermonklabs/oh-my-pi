import {
	type Agent,
	type AgentMessage,
	ASIDE_MESSAGE_COMMIT,
	ASIDE_MESSAGE_DISCARD,
	type CommittableAsideMessage,
} from "@oh-my-pi/pi-agent-core";
import { isRecord, logger, prompt } from "@oh-my-pi/pi-utils";
import { type IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import parentIrcSteerTemplate from "../prompts/steering/parent-irc.md" with { type: "text" };
import ircIncomingTemplate from "../prompts/system/irc-incoming.md" with { type: "text" };
import { AgentRegistry, agentHasAncestor, MAIN_AGENT_ID } from "../registry/agent-registry";
import type { AgentSessionEvent } from "./agent-session-events";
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
	/** Why a wake for a record may not start now, as the session's IRC wake hold reads it; a test's host holds nothing. */
	wakeHold?(): IrcHoldReason | undefined;
	planModeEnabled(): boolean;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	wakeForIrc(records: AgentMessage[]): void;
}

/** Every IRC record queued at one moment: what `IrcBridge.clearPending` discards and
 *  `IrcBridge.restorePending` puts back when a session transition rolls back. */
export interface IrcPendingSnapshot {
	interrupts: AgentMessage[];
	asides: AgentMessage[];
	deferredWakes: AgentMessage[];
}

/** Settles, as delivered, the receipt each record carries (a yield-queue delivery's): call it once they are in the
 *  transcript. */
export function commitRecordReceipts(records: readonly AgentMessage[]): void {
	for (const record of records) (record as CommittableAsideMessage)[ASIDE_MESSAGE_COMMIT]?.();
}

/** Settles, as discarded, the receipt each record carries (a yield-queue delivery's): call it for records that will
 *  never reach the transcript. */
export function discardRecordReceipts(records: readonly AgentMessage[], error: Error): void {
	for (const record of records) (record as CommittableAsideMessage)[ASIDE_MESSAGE_DISCARD]?.(error);
}

/**
 * The gate that stopped an incoming IRC record from reaching a turn, at the moment a branch decided it. A held record
 * and a delivered one otherwise leave the same log: each branch that holds a record logs one of these
 * ({@link IrcBridge.logHold}).
 *
 * A line is true when it is written: its reason is what the deciding branch read, and its place is read from the
 * queues. It says nothing about later events. A queue's state can change under a record with no branch deciding, so
 * what holds or moves the record afterwards may leave no line, and a record with no later line may have moved. A record
 * the session discards from this bridge's custody logs {@link IRC_DISCARDED_MESSAGE}. `stop-poll-kept` names its own
 * moment: that stop poll left the peer record queued.
 */
export const IRC_HOLD_REASONS = [
	"streaming",
	"abort-in-progress",
	"stop-poll-kept",
	"mode-exit",
	"awaiting-assignment",
	"context-replacement",
	"admitted-submission",
	"wake-hold",
	"agent-disconnected",
	"session-transition",
	"pooled",
	"pool-rebuild",
	"turn-setup",
	"acp-defers-agent-turns",
	"route-stopped",
	"follow-up",
] as const;

/** A gate in {@link IRC_HOLD_REASONS}. */
export type IrcHoldReason = (typeof IRC_HOLD_REASONS)[number];

/**
 * Where a held record is, read from the queues themselves ({@link IrcBridge.logHold}), so an operator can see which
 * queue owns it: `bridge-interrupt` and `bridge-aside` are this bridge's queues, which a turn's boundary poll reads;
 * `parked-wake` is the deferred-wake queue, which no boundary poll reads; `rollback-snapshot` is the snapshot a
 * session transition that can still roll back took of them ({@link IrcBridge.clearPendingForRollback});
 * `wake-batch` is a record in the hands of a running wake, in no queue.
 */
export const IRC_HOLD_LOCATIONS = [
	"bridge-interrupt",
	"bridge-aside",
	"parked-wake",
	"rollback-snapshot",
	"wake-batch",
] as const;

/** A place in {@link IRC_HOLD_LOCATIONS}. */
export type IrcHoldLocation = (typeof IRC_HOLD_LOCATIONS)[number];

/** The event of a record held, and of the one record this bridge hands to another queue (a parent's steer). */
export const IRC_HELD_MESSAGE = "IRC records held";
export const IRC_HANDED_OFF_MESSAGE = "IRC record handed off";
/**
 * The event of records the session discarded before they reached the transcript ({@link IrcBridge.logDiscard}), and
 * what the discarding branch read: the generation the records were sent under has changed (a committed `/new` or
 * switch, or a context clear), the session is disposed, or the agent is disconnected (a transition, a manual compaction
 * or a dispose disconnects it). Like a hold's reason, it says what the branch read, not why.
 */
export const IRC_DISCARDED_MESSAGE = "IRC records discarded";
export const IRC_DISCARD_REASONS = ["transcript-replaced", "session-disposed", "agent-disconnected"] as const;
export type IrcDiscardReason = (typeof IRC_DISCARD_REASONS)[number];

/** The transcript an incoming IRC record was delivered to, read at receipt: a transition can re-key the session first. */
const ircRecordOwners = new WeakMap<object, string>();
/** The IRC message id of each record {@link IrcBridge.deliver} built, read once from the envelope at receipt. A record
 *  is logged only if it is in here, so a log line reads nothing a sender wrote and names no record this bridge did not
 *  make: an extension's own send carries any `details` it likes, and a session holds those too (not logged by this
 *  commit; see its message). */
const ircRecordIds = new WeakMap<object, string>();
/** What each record was last logged as held by, so a recheck that finds it in the same state stays quiet. */
const loggedHolds = new WeakMap<object, string>();
/** Records in a snapshot {@link IrcBridge.clearPendingForRollback} took, until {@link IrcBridge.restorePending} puts
 *  them back. A transition that commits discards them, so a mark left on one is never read again. */
const rollbackRecords = new WeakSet<object>();

/** Ends the logged holds of records a wake took out of their queue or their parked wait (the session's IRC wake):
 *  whatever holds them next is a new hold, so it logs, with the time its own wait began. */
export function forgetIrcHolds(records: readonly object[]): void {
	for (const record of records) loggedHolds.delete(record);
}

/** Owns incoming IRC queues and the session's non-interrupting aside queue. */
export class IrcBridge {
	/** Tracks parent IRC steers by object identity without trusting prompt text or publication on receipt. */
	readonly #parentSteers = new WeakSet<AgentMessage>();
	/** A subagent's records from anyone but its parent: answered in their own turn, never by
	 *  extending a finished one (whose text is the subagent's result). */
	readonly #peerMessages = new WeakSet<AgentMessage>();
	/** Queued broadcast legs and progress notes: they ask nothing of the recipient, so they
	 *  inject at the next step boundary like any record but never cut a `wait` short. */
	readonly #quietRecords = new WeakSet<AgentMessage>();

	readonly #host: IrcBridgeHost;
	#interrupts: AgentMessage[] = [];
	#asides: AgentMessage[] = [];
	/** Wake-intended records parked while a pooled yield contract owns the worker or a
	 *  driven run holds wakes (`AgentSession.holdIrcWakes`). Turns must not flush these
	 *  (no observer would reply to the sender); they resume into a monitored wake once
	 *  the contract clears or the hold is released. */
	#deferredWakes: AgentMessage[] = [];
	/** In-flight wake-turn relays owed to peers. */
	readonly #pendingReplies = new Set<Promise<void>>();

	constructor(host: IrcBridgeHost) {
		this.#host = host;
	}

	/** Identifies a consumed user-role steer as an actual parent IRC request, not another agent-authored steer. */
	isParentSteer(message: AgentMessage): boolean {
		return this.#parentSteers.has(message);
	}

	/** Whether `record` came to a subagent from anyone but its parent, or as a broadcast leg. */
	isPeerMessage(record: AgentMessage): boolean {
		return this.#peerMessages.has(record);
	}

	/** Whether an incoming message can interrupt a wait: anything queued but a broadcast or progress note. */
	hasInterrupts(): boolean {
		return this.#interrupts.some(record => !this.#quietRecords.has(record));
	}

	/** Whether an aside is ready for step-boundary injection (not a parked wake). */
	hasAsides(): boolean {
		return this.#asides.length > 0;
	}

	/** Whether any undelivered IRC record remains queued. */
	hasPending(): boolean {
		return this.#interrupts.length > 0 || this.#asides.length > 0 || this.#deferredWakes.length > 0;
	}

	/** Every undelivered IRC record still queued: interrupts, asides, then parked wakes. */
	pendingRecords(): AgentMessage[] {
		return [...this.#interrupts, ...this.#asides, ...this.#deferredWakes];
	}

	/** Whether any undelivered IRC record (interrupt, aside or parked wake) satisfies `predicate`. */
	somePending(predicate: (record: AgentMessage) => boolean): boolean {
		return this.#interrupts.some(predicate) || this.#asides.some(predicate) || this.#deferredWakes.some(predicate);
	}

	/** Whether an IRC message from `from` is still queued for a turn yet to run. */
	hasQueuedFrom(from: string): boolean {
		return [this.#interrupts, this.#asides, this.#deferredWakes].some(queue =>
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
		for (const queue of [this.#interrupts, this.#asides, this.#deferredWakes]) {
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

	/**
	 * Logs the IRC records among `records` that this bridge built ({@link deliver}), held at `reason`: one line per
	 * transcript they were delivered to and place they are in, read from the queues themselves ({@link #locationOf}).
	 * A record whose last line names the same gate and place adds nothing; a wake that takes a record out of its queue
	 * clears that ({@link forgetIrcHolds}).
	 */
	logHold(reason: IrcHoldReason, records: readonly AgentMessage[]): void {
		const groups = new Map<string, { transcript: string | undefined; location: IrcHoldLocation; ids: string[] }>();
		for (const record of records) {
			const id = ircRecordIds.get(record);
			if (id === undefined) continue;
			const location = this.#locationOf(record);
			const hold = `${reason} ${location}`;
			if (loggedHolds.get(record) === hold) continue;
			loggedHolds.set(record, hold);
			// A batch can hold messages delivered before and after a transition re-keyed the session: one line per
			// transcript.
			const transcript = ircRecordOwners.get(record);
			const key = `${transcript ?? ""} ${location}`;
			const group = groups.get(key);
			if (group) group.ids.push(id);
			else groups.set(key, { transcript, location, ids: [id] });
		}
		for (const { transcript, location, ids } of groups.values()) {
			logger.debug(IRC_HELD_MESSAGE, {
				// A host without a session manager records no transcript; the enclosing log context names the session.
				...(transcript === undefined ? {} : { sessionId: transcript }),
				reason,
				location,
				records: ids.length,
				ids,
			});
		}
	}

	/**
	 * Logs the IRC records among `records` that this bridge built ({@link deliver}), discarded before they reached the
	 * transcript, with what the discarding branch read: one line per transcript.
	 */
	logDiscard(reason: IrcDiscardReason, records: readonly AgentMessage[]): void {
		const groups = new Map<string | undefined, string[]>();
		for (const record of records) {
			const id = ircRecordIds.get(record);
			if (id === undefined) continue;
			const transcript = ircRecordOwners.get(record);
			const ids = groups.get(transcript);
			if (ids) ids.push(id);
			else groups.set(transcript, [id]);
		}
		for (const [transcript, ids] of groups) {
			logger.debug(IRC_DISCARDED_MESSAGE, {
				...(transcript === undefined ? {} : { sessionId: transcript }),
				reason,
				records: ids.length,
				ids,
			});
		}
	}

	/** Which of this bridge's queues holds `record`, or the rollback snapshot; one in none is in the hands of a running
	 *  wake. */
	#locationOf(record: AgentMessage): IrcHoldLocation {
		if (this.#interrupts.includes(record)) return "bridge-interrupt";
		if (this.#asides.includes(record)) return "bridge-aside";
		if (this.#deferredWakes.includes(record)) return "parked-wake";
		if (rollbackRecords.has(record)) return "rollback-snapshot";
		return "wake-batch";
	}

	/** This session's transcript id, for the records it receives. A host built for a test can carry no session manager
	 *  (the `as unknown as IrcBridgeHost` hosts), and a log without the id is better than a throw on delivery. */
	#transcriptId(): string | undefined {
		return (this.#host.sessionManager as SessionManager | undefined)?.getSessionId();
	}

	/** Takes queued IRC records in interrupt-before-aside order; `keepPeerMessages` leaves a
	 *  subagent's non-parent messages queued for their own wake turn. */
	drainPending(options?: { keepPeerMessages?: boolean }): AgentMessage[] {
		if (options?.keepPeerMessages) {
			const isPeer = (record: AgentMessage) => this.isPeerMessage(record);
			const records = [...this.#interrupts, ...this.#asides].filter(record => !isPeer(record));
			this.#interrupts = this.#interrupts.filter(isPeer);
			this.#asides = this.#asides.filter(isPeer);
			this.logHold("stop-poll-kept", [...this.#interrupts, ...this.#asides]);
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
	 *  ordinary prompt's fold. Deferred wakes ride along: without them a later
	 *  contract clear could wake the new transcript with a peer message belonging to the
	 *  previous session. Pass the snapshot to `restorePending` to undo the clear
	 *  if the transition is rolled back. */
	clearPending(): IrcPendingSnapshot {
		const snapshot = { interrupts: this.#interrupts, asides: this.#asides, deferredWakes: this.#deferredWakes };
		this.#interrupts = [];
		this.#asides = [];
		this.#deferredWakes = [];
		return snapshot;
	}

	/** {@link clearPending} for a session transition that can still roll back: the records are in its snapshot until it
	 *  restores them ({@link restorePending}) or commits and discards them, and their hold names that place. */
	clearPendingForRollback(): IrcPendingSnapshot {
		const snapshot = this.clearPending();
		const records = [...snapshot.interrupts, ...snapshot.asides, ...snapshot.deferredWakes];
		for (const record of records) rollbackRecords.add(record);
		this.logHold("session-transition", records);
		return snapshot;
	}

	/** Restores a snapshot taken by `clearPending`, for a rolled-back session transition. Merges
	 *  ahead of whatever queued in the meantime (e.g. an in-flight IRC auto-reply appending while
	 *  the rolled-back switch's async load/hooks were still running) instead of overwriting it, so
	 *  those newly arrived records aren't silently discarded — snapshot records precede them since
	 *  they arrived first. The transition that restores them has not settled yet, and it still holds
	 *  them, now in the queue each is back in. */
	restorePending(snapshot: IrcPendingSnapshot): void {
		const records = [...snapshot.interrupts, ...snapshot.asides, ...snapshot.deferredWakes];
		for (const record of records) rollbackRecords.delete(record);
		this.#interrupts = [...snapshot.interrupts, ...this.#interrupts];
		this.#asides = [...snapshot.asides, ...this.#asides];
		this.#deferredWakes = [...snapshot.deferredWakes, ...this.#deferredWakes];
		this.logHold("session-transition", records);
	}

	/** Take matching asides and their hidden companions, leaving unrelated IRC records queued. */
	withdrawAsides(matches: (record: AgentMessage) => boolean): AgentMessage[] {
		const removed = takeQueuedGroups(this.#asides, matches);
		removed.push(...takeQueuedGroups(this.#deferredWakes, matches));
		return removed;
	}

	/** Queues records for the next step-boundary aside injection: IRC wakes deferred by a
	 *  session transition, and extension `deliverAs: "aside"` sends. */
	queueAside(records: AgentMessage[]): void {
		this.#asides.push(...records);
	}

	/** Parks wake-intended records while a pooled contract owns the worker. Unlike
	 *  asides, these are invisible to turn injection and transcript folds and resume into a
	 *  monitored wake once the contract clears or the hold is released. */
	queueDeferredWake(records: AgentMessage[]): void {
		this.#deferredWakes.push(...records);
	}

	/** Takes parked wake records for a post-clear monitored wake, oldest first. */
	drainDeferredWakes(): AgentMessage[] {
		const records = this.#deferredWakes;
		this.#deferredWakes = [];
		return records;
	}

	/** Surfaces and consumes every queued incoming record before automatic injection; with
	 *  `ifAny`, takes nothing unless at least one of them satisfies it. */
	drainInboxMessages(agentId: string, opts?: { ifAny?: (msg: IrcMessage) => boolean }): IrcMessage[] {
		const messages: IrcMessage[] = [];
		const remainingInterrupts: AgentMessage[] = [];
		const remainingAsides: AgentMessage[] = [];
		const queues = [
			{ records: this.#interrupts, remaining: remainingInterrupts },
			{ records: this.#asides, remaining: remainingAsides },
		];
		for (const queue of queues) {
			for (const record of queue.records) {
				if (record.role !== "custom") {
					queue.remaining.push(record);
					continue;
				}
				if (record.customType !== "irc:incoming") {
					queue.remaining.push(record);
					continue;
				}
				const details = record.details;
				if (!details || typeof details !== "object") {
					queue.remaining.push(record);
					continue;
				}
				const id = Reflect.get(details, "id");
				const from = Reflect.get(details, "from");
				const body = Reflect.get(details, "message");
				const replyTo = Reflect.get(details, "replyTo");
				const broadcast = Reflect.get(details, "broadcast") === true;
				const progress = Reflect.get(details, "progress") === true;
				if (typeof id !== "string" || typeof from !== "string" || typeof body !== "string") {
					queue.remaining.push(record);
					continue;
				}
				messages.push({
					id,
					from,
					to: agentId,
					body,
					ts: record.timestamp,
					...(typeof replyTo === "string" ? { replyTo } : {}),
					...(broadcast ? { broadcast: true } : {}),
					...(progress ? { progress: true } : {}),
				});
			}
		}
		if (opts?.ifAny && !messages.some(opts.ifAny)) return [];
		this.#interrupts = remainingInterrupts;
		this.#asides = remainingAsides;
		return messages;
	}

	/** Delivers an IRC message into the recipient session without awaiting any wake turn. */
	async deliver(msg: IrcMessage): Promise<"injected" | "woken"> {
		if (this.#host.isDisposed()) throw new Error("Recipient session is disposed.");
		const streaming = this.#host.isStreaming();
		const planModeIdle = !streaming && this.#host.planModeEnabled();
		const registry = AgentRegistry.global();
		const parentId = registry.get(msg.to)?.parentId;
		const fromParent = parentId === msg.from;
		// A subagent's result answers its parent, and its run may be waiting on its
		// own descendants, whose questions it must see in-run, also one under a
		// subagent that has ended since. Anyone else's message, or a broadcast leg
		// (which asks no one in particular), gets a turn of its own.
		const fromDescendant = agentHasAncestor(registry, registry.get(msg.from), msg.to);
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
		// A broadcast leg or progress note asks nothing of the recipient, so a
		// busy one reads it at its next step boundary without being interrupted.
		const quiet = msg.broadcast === true || msg.progress === true;
		// The body is agent-authored (a peer's message, or a wake relay's
		// `<task-result>` around a subagent's output), so it must not close the
		// harness envelope it is rendered into or open a forged one, e.g. a parent
		// steer. `details.message` keeps the raw body for the transcript card and inbox.
		const envelopeBody = escapeHarnessTags(msg.body);
		const content = prompt.render(ircIncomingTemplate, {
			from: msg.from,
			message: envelopeBody,
			replyTo: msg.replyTo ?? "",
			progress: msg.progress === true,
			interrupting: streaming && !quiet,
			relayOnStop,
		});
		// Read once, where the record has always read it: the sender's envelope decides what the record carries, and a
		// second read of the same field could answer differently, or throw where the first did not, after the record is
		// already queued. An earlier read would change which of the envelope's fields the rendered content sees first.
		const id = msg.id;
		const record: CustomMessage = {
			role: "custom",
			customType: "irc:incoming",
			content,
			// The parent steer becomes the transcript card when consumed; keep this
			// observation available to listeners without also painting a live card.
			display: !(streaming && fromParent && !peerMessage),
			details: {
				id,
				from: msg.from,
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
		const transcript = this.#transcriptId();
		if (transcript !== undefined) ircRecordOwners.set(record, transcript);
		ircRecordIds.set(record, id);
		if (peerMessage) this.#peerMessages.add(record);
		void this.#host.emitSessionEvent({ type: "irc_message", message: record });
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
				this.#parentSteers.add(steer);
				this.#host.agent.steer(steer);
				// The steer is in the agent's steering queue from here on, out of this bridge: this is its only line.
				// Whatever takes it from that queue or clears it, a turn or a transition's reset, logs nothing here. A
				// queue subscriber can take it out again inside `steer()`; then nothing holds it, and nothing logs.
				if (this.#host.agent.peekSteeringQueue().includes(steer)) {
					logger.debug(IRC_HANDED_OFF_MESSAGE, {
						...(transcript === undefined ? {} : { sessionId: transcript }),
						reason: "parent-steer",
						location: "agent-steering",
						records: 1,
						ids: [id],
					});
				}
			} else {
				if (quiet) this.#quietRecords.add(record);
				this.#interrupts.push(record);
				this.logHold("streaming", [record]);
			}
			return "injected";
		}
		if (this.#host.planModeEnabled()) {
			this.#host.agent.appendMessage(record);
			this.#host.sessionManager.appendCustomMessage(record);
			return "injected";
		}
		// A route stop, or input admitted beside a stalled bracket: the record waits in the queue for whatever ends it.
		const hold = this.#host.wakeHold?.();
		if (hold !== undefined) {
			this.queueAside([record]);
			this.logHold(hold, [record]);
			return "injected";
		}
		this.#host.wakeForIrc([record]);
		return "woken";
	}

	/** Emits an IRC relay observation for rendering without persisting it. */
	emitRelayObservation(record: CustomMessage): void {
		void this.#host.emitSessionEvent({ type: "irc_message", message: record });
	}
}
