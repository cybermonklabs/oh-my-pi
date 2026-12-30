import {
	type Agent,
	type AgentMessage,
	ASIDE_MESSAGE_COMMIT,
	ASIDE_MESSAGE_DISCARD,
	type CommittableAsideMessage,
} from "@oh-my-pi/pi-agent-core";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import { type IrcMessage, type IrcSessionName } from "@oh-my-pi/pi-tui/tools/irc";
import parentIrcSteerTemplate from "../prompts/steering/parent-irc.md" with { type: "text" };
import ircIncomingTemplate from "../prompts/system/irc-incoming.md" with { type: "text" };
import { AgentRegistry, agentHasAncestor, MAIN_AGENT_ID } from "../registry/agent-registry";
import type { AgentSessionEvent } from "./agent-session-events";
import { escapeHarnessTags } from "./harness-tags";
import type { CustomMessage } from "./messages";
import { takeQueuedGroups } from "./queued-messages";
import type { SessionJournalView } from "./session-manager";

/** Capabilities the IRC bridge borrows from its owning session. */
export interface IrcBridgeHost {
	agent: Agent;
	sessionManager: SessionJournalView;
	isDisposed(): boolean;
	isStreaming(): boolean;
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
	/** The IRC input of a subagent's route-stopped run, kept for the bus ({@link IrcBridge.keepStoppedRunInput}). */
	stoppedRunInput: AgentMessage[];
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

/** The details of an `irc:incoming` record ({@link IrcBridge.deliver}'s); undefined for any other message. */
function ircRecordDetails(record: AgentMessage): Record<string, unknown> | undefined {
	if (record.role !== "custom" || record.customType !== "irc:incoming" || !isRecord(record.details)) return undefined;
	return record.details;
}

/** The message {@link IrcBridge.deliver} built `record` from, addressed to `to`; undefined for any other record. */
function incomingMessage(record: AgentMessage, to: string): IrcMessage | undefined {
	const details = ircRecordDetails(record);
	if (!details) return undefined;
	const { id, from, message, replyTo, broadcast, progress } = details;
	if (typeof id !== "string" || typeof from !== "string" || typeof message !== "string") return undefined;
	return {
		id,
		from,
		to,
		body: message,
		ts: record.timestamp,
		...(typeof replyTo === "string" ? { replyTo } : {}),
		// The flag of the message the record was built from, copied (owner-report-publish-sites reads it so).
		...(details.wakeRelay === true ? { wakeRelay: true } : {}),
		...(broadcast === true ? { broadcast: true } : {}),
		...(progress === true ? { progress: true } : {}),
	};
}

/** Custom type of the record a hand-back to the bus leaves in the transcript ({@link heldRecord}). */
const IRC_HELD_TYPE = "irc:held";

/**
 * The record a hand-back to the bus leaves in the transcript after the messages it handed back: their ids and the
 * process's `IrcBusApi.heldEpoch`. With `dropped`, the bus holds none of them and tells each sender it is dropped (a
 * stop that names no end, a turn that ended without an answer, a transcript that could not keep them), so no process
 * ever gives them to the model again. The model never reads this record ({@link ircRecordsForModel}); its text is for
 * any reader that is not the model's request (a summary, a side request).
 */
export function heldRecord(ids: readonly string[], heldEpoch: string, dropped = false): CustomMessage {
	return {
		role: "custom",
		customType: IRC_HELD_TYPE,
		content: dropped
			? `IRC messages ${ids.join(", ")} are dropped: this agent does not answer them, and their senders were told.`
			: `IRC messages ${ids.join(", ")} went back to the IRC bus, which delivers them again or tells their senders.`,
		display: false,
		details: dropped ? { ids: [...ids], heldEpoch, dropped: true } : { ids: [...ids], heldEpoch },
		attribution: "agent",
		timestamp: Date.now(),
	};
}

/**
 * `messages` as the model reads them: one copy of each IRC message. A hand-back record ({@link heldRecord}) never
 * goes. No `irc:incoming` record before it of a message it names goes either, when it says the message is dropped,
 * or while the process that wrote it runs (its `heldEpoch` is `epoch`): the bus delivers that message again as a
 * record of its own, or tells its sender. Of the records of one message that remain, only the last goes (a
 * route-stopped run's input, delivered again). The transcript keeps every record; in a new process the epoch differs,
 * so the next turn reads a message the bus held when the old process ended.
 */
export function ircRecordsForModel(messages: AgentMessage[], epoch: string): AgentMessage[] {
	const held = new Set<unknown>();
	const seen = new Set<string>();
	const kept: AgentMessage[] = [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === "custom" && message.customType === IRC_HELD_TYPE) {
			const details = isRecord(message.details) ? message.details : {};
			const hides = details.dropped === true || details.heldEpoch === epoch;
			if (hides && Array.isArray(details.ids)) for (const id of details.ids) held.add(id);
			continue;
		}
		const id = ircRecordDetails(message)?.id;
		if (typeof id === "string") {
			if (held.has(id) || seen.has(id)) continue;
			seen.add(id);
		}
		kept.push(message);
	}
	return kept.length === messages.length ? messages : kept.reverse();
}

/** An IRC message a model step's request context held ({@link ircMessagesInContext}): its id and its sender. */
export interface IrcContextMessage {
	id: string;
	from: string;
}

/**
 * The IRC messages `context` holds as `irc:incoming` records, in order: each one's id and sender. Read from the
 * context a model step's request sent (`AgentSession.ircMessagesAnsweredBy`), so a record a `context` hook removed is
 * not there, and none that reached the session after that request is.
 */
export function ircMessagesInContext(context: readonly AgentMessage[]): IrcContextMessage[] {
	const messages: IrcContextMessage[] = [];
	for (const record of context) {
		const details = ircRecordDetails(record);
		if (typeof details?.id === "string" && typeof details.from === "string") {
			messages.push({ id: details.id, from: details.from });
		}
	}
	return messages;
}

/**
 * The `irc:incoming` record of `msg` as a subagent's transcript keeps a message the bus holds for it: one an idle
 * delivery would build ({@link IrcBridge.deliver}), for the turn of a later process that reads it.
 */
export function heldIncomingRecord(msg: IrcMessage): CustomMessage {
	return {
		role: "custom",
		customType: "irc:incoming",
		content: prompt.render(ircIncomingTemplate, {
			from: msg.from,
			message: escapeHarnessTags(msg.body),
			replyTo: msg.replyTo ?? "",
			progress: msg.progress === true,
			interrupting: false,
			relayOnStop: false,
		}),
		display: true,
		details: {
			id: msg.id,
			from: msg.from,
			message: msg.body,
			...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
			...(msg.wakeRelay ? { wakeRelay: true } : {}),
			...(msg.broadcast ? { broadcast: true } : {}),
			...(msg.progress ? { progress: true } : {}),
		},
		attribution: "agent",
		timestamp: msg.ts,
	};
}

/** Owns incoming IRC queues and the session's non-interrupting aside queue. */
export class IrcBridge {
	/** Tracks parent IRC steers by object identity without trusting prompt text or publication on receipt. */
	readonly #parentSteers = new WeakSet<AgentMessage>();
	/**
	 * The parent conversation each parent steer's message came from, as the send captured it: its instance
	 * (`fromInstance`) and its session's id and title (`fromSession`).
	 */
	readonly #parentSteerOrigins = new WeakMap<AgentMessage, Pick<IrcMessage, "fromInstance" | "fromSession">>();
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
	/** The IRC records among a subagent's route-stopped run's input ({@link keepStoppedRunInput}). */
	#stoppedRunInput: AgentMessage[] = [];
	/** The message {@link deliver} received for each record it built, so a hand-back to the bus returns that object. */
	readonly #deliveredMessages = new WeakMap<AgentMessage, IrcMessage>();
	/** In-flight wake-turn relays owed to peers. */
	readonly #pendingReplies = new Set<Promise<void>>();

	constructor(host: IrcBridgeHost) {
		this.#host = host;
	}

	/** Identifies a consumed user-role steer as an actual parent IRC request, not another agent-authored steer. */
	isParentSteer(message: AgentMessage): boolean {
		return this.#parentSteers.has(message);
	}

	/** The session instance of the parent conversation that sent the steer `message`, when its message named one. */
	parentSteerInstance(message: AgentMessage): string | undefined {
		return this.#parentSteerOrigins.get(message)?.fromInstance;
	}

	/** The session id and title of the parent conversation that sent the steer `message`, when its message named them. */
	parentSteerSession(message: AgentMessage): IrcSessionName | undefined {
		return this.#parentSteerOrigins.get(message)?.fromSession;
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

	/** Whether any undelivered IRC record remains queued, or a route-stopped run's IRC input waits for the bus. */
	hasPending(): boolean {
		return (
			this.#interrupts.length > 0 ||
			this.#asides.length > 0 ||
			this.#deferredWakes.length > 0 ||
			this.#stoppedRunInput.length > 0
		);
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
	 *  ordinary prompt's fold. Deferred wakes ride along: without them a later
	 *  contract clear could wake the new transcript with a peer message belonging to the
	 *  previous session. Pass the snapshot to `restorePending` to undo the clear
	 *  if the transition is rolled back. */
	clearPending(): IrcPendingSnapshot {
		const snapshot = {
			interrupts: this.#interrupts,
			asides: this.#asides,
			deferredWakes: this.#deferredWakes,
			stoppedRunInput: this.#stoppedRunInput,
		};
		this.#interrupts = [];
		this.#asides = [];
		this.#deferredWakes = [];
		this.#stoppedRunInput = [];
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
		this.#stoppedRunInput = [...snapshot.stoppedRunInput, ...this.#stoppedRunInput];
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

	/**
	 * Keeps the IRC records among `input`, what a subagent's run recorded in the transcript and answered none of (its
	 * waking message, a peer interrupt it took), for {@link takeHandBack} to give back first. Each run of a turn adds
	 * to what the runs before it kept: a retry run after a failed request has the earlier run's input in its context
	 * only, so a stop that ends the retry leaves all of it unanswered. {@link answeredRunInput} empties the list.
	 */
	keepStoppedRunInput(input: readonly AgentMessage[]): void {
		for (const record of input) {
			if (record.role !== "custom" || record.customType !== "irc:incoming") continue;
			if (!this.#stoppedRunInput.includes(record)) this.#stoppedRunInput.push(record);
		}
	}

	/** A run answered: its context held what {@link keepStoppedRunInput} kept, so nothing of it goes back to the bus. */
	answeredRunInput(): void {
		this.#stoppedRunInput = [];
	}

	/**
	 * Drops from what {@link keepStoppedRunInput} kept each message `answered` says its agent answered
	 * (`IrcBusApi.answered`: a peer message naming it by `replyTo`, or sent by a model step that had it in context):
	 * a run that answered it before its route stopped owes it nothing more, so it goes back to no one.
	 */
	forgetAnsweredRunInput(agentId: string, answered: (message: IrcMessage) => boolean): void {
		this.#stoppedRunInput = this.#stoppedRunInput.filter(record => {
			const message = this.#deliveredMessages.get(record) ?? incomingMessage(record, agentId);
			return !message || !answered(message);
		});
	}

	/**
	 * Takes what {@link keepStoppedRunInput} kept, as the messages {@link deliver} received (or rebuilt, addressed to
	 * `agentId`), oldest first, and empties the list: the turn ended with no route stop and no retry, so no later run
	 * answers them. The queued records stay for their own turn.
	 */
	takeStoppedRunInput(agentId: string): { messages: IrcMessage[]; kept: AgentMessage[] } {
		const kept = this.#stoppedRunInput;
		const messages: IrcMessage[] = [];
		for (const record of kept) {
			const message = this.#deliveredMessages.get(record) ?? incomingMessage(record, agentId);
			if (message) messages.push(message);
		}
		this.#stoppedRunInput = [];
		return { messages, kept };
	}

	/**
	 * Takes everything held here for a subagent whose last run its route stop ended, for the hand-back to the bus
	 * (`IrcBusApi.holdUndelivered`). `messages`, oldest first: the stopped run's IRC input ({@link keepStoppedRunInput}),
	 * then the queued IRC records, wake-parked ones first, then interrupts, then asides (the order the stranded-aside
	 * resume takes them in), each as the message {@link deliver} received or, for a record it did not build, rebuilt
	 * from its details and addressed to `agentId`. `unrecorded`: every queued record in that order, IRC or not (an
	 * extension aside), none of which the transcript holds yet, for the session to record without a turn first.
	 */
	takeHandBack(agentId: string): { messages: IrcMessage[]; unrecorded: AgentMessage[]; kept: AgentMessage[] } {
		const kept = this.#stoppedRunInput;
		const unrecorded = [...this.#deferredWakes, ...this.#interrupts, ...this.#asides];
		const messages: IrcMessage[] = [];
		for (const record of [...this.#stoppedRunInput, ...unrecorded]) {
			const message = this.#deliveredMessages.get(record) ?? incomingMessage(record, agentId);
			if (message) messages.push(message);
		}
		this.#stoppedRunInput = [];
		this.#deferredWakes = [];
		this.#interrupts = [];
		this.#asides = [];
		return { messages, unrecorded, kept };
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
				if (!isRecord(details)) {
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
					// A relay's typed fields: a `wait` that reads the record gets the relay as it was sent.
					...(details.wakeRelay === true ? { wakeRelay: true } : {}),
					...(typeof details.routeStop === "string" ? { routeStop: details.routeStop } : {}),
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
				message: msg.body,
				...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
				// A wake-turn relay answering this record goes to this session instance of the sender only.
				...(msg.fromInstance ? { fromInstance: msg.fromInstance } : {}),
				...(msg.fromInstanceGuessed ? { fromInstanceGuessed: true } : {}),
				// The sender's session, which a report for that conversation names when it cannot reach it.
				...(msg.fromSession ? { fromSession: msg.fromSession } : {}),
				...(msg.wakeRelay ? { wakeRelay: true } : {}),
				// A relay's route stop stays typed in the recipient's transcript, apart from the body's prose.
				...(msg.routeStop !== undefined ? { routeStop: msg.routeStop } : {}),
				...(msg.broadcast ? { broadcast: true } : {}),
				...(msg.progress ? { progress: true } : {}),
				...(fromParent ? { fromParent: true } : {}),
			},
			attribution: "agent",
			timestamp: msg.ts,
		};
		if (peerMessage) this.#peerMessages.add(record);
		this.#deliveredMessages.set(record, msg);
		void this.#host.emitSessionEvent({ type: "irc_message", message: record });
		if (streaming) {
			if (fromParent && !peerMessage) {
				const steer: AgentMessage = {
					role: "user",
					content: prompt.render(parentIrcSteerTemplate, { from: msg.from, message: envelopeBody }),
					parentIrc: {
						from: msg.from,
						body: msg.body,
						...(msg.routeStop !== undefined ? { routeStop: msg.routeStop } : {}),
					},
					attribution: "agent",
					timestamp: msg.ts,
					steering: true,
				};
				this.#parentSteers.add(steer);
				// The conversation the steer came from, as its send stamped it: an instance the bus read from the
				// sender's name as the message entered it names none for sure.
				const fromInstance = msg.fromInstanceGuessed ? undefined : msg.fromInstance;
				if (fromInstance || msg.fromSession) {
					this.#parentSteerOrigins.set(steer, { fromInstance, fromSession: msg.fromSession });
				}
				this.#host.agent.steer(steer);
			} else {
				if (quiet) this.#quietRecords.add(record);
				this.#interrupts.push(record);
			}
			return "injected";
		}
		if (this.#host.planModeEnabled()) {
			// Admission into the context decides the message's fate, so it is the last step: a journal write that throws
			// admitted nothing, and the bus keeps the message for a later read; once admitted, nothing after it can throw
			// and make the bus keep (and later deliver) a second copy.
			this.#host.sessionManager.appendCustomMessage(record);
			this.#host.agent.appendMessage(record);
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
