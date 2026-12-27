/**
 * The messages sent with `sendCustomMessageConfirmed`, and the barrier that holds the session's model requests while
 * words the live context carries have no durable row.
 */
import { scheduler } from "node:timers/promises";
import { type AgentMessage, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { DispatchHold } from "@oh-my-pi/pi-ai";
import { raceWithSignal } from "@oh-my-pi/pi-ai/utils/abort";
import { toError } from "@oh-my-pi/pi-utils";
import type { MessageReceipt } from "./agent-session-types";
import { type DurableEntry, EntryChangedError, type JournalBinding, type SessionManager } from "./session-manager";

/** How long a row stays unconfirmed before a waiting request tells the person why it waits. */
const OUTAGE_NOTICE_MS = 5_000;
/** The first pause after a confirmation that failed, and the longest: each retry can write the whole journal again. */
const RETRY_MS = 250;
const MAX_RETRY_MS = 5_000;

/** A confirmed message was taken back before anything recorded it, and it never showed. That is no failure. */
export class MessageWithdrawnError extends Error {
	constructor(reason: string) {
		super(reason);
		this.name = "MessageWithdrawnError";
	}
}

/** What {@link ConfirmedMessages} needs of its session. */
export interface ConfirmedMessagesHost {
	readonly sessionManager: SessionManager;
	/** Aborts when the session begins to dispose. */
	readonly disposed: AbortSignal;
	warn(message: string): void;
	/** Take those of `messages` that wait in a queue out of it, and answer which those were. */
	unqueue(messages: ReadonlySet<AgentMessage>): ReadonlySet<AgentMessage>;
	/** Whether no turn, preparation or transition runs that could still record a message it took. */
	atRest(): boolean;
	/** Whether a queue, a take, a held set or a parked wake can still deliver `message`. */
	delivers(message: AgentMessage): boolean;
	/** Whether the live context carries `message`. */
	carries(message: AgentMessage): boolean;
}

interface Card {
	readonly binding: JournalBinding;
	readonly admitted: PromiseWithResolvers<void>;
	readonly durable: PromiseWithResolvers<DurableEntry>;
	/** Its send has not returned: that send can still queue or record the message. */
	sending: boolean;
	/** Absent until the session has prepared the message: no queue can hold it before. */
	message?: AgentMessage;
	/**
	 * `accepted`: in a queue, or taken by a take, a preparation or the loop. Only the queues can say which, since a
	 * taken message can go back to its queue ({@link ConfirmedMessagesHost.unqueue}). `emitted`: the live context
	 * carries its words, and its row is not written yet. `recorded`: its row is written, and not confirmed yet.
	 */
	state: "accepted" | "emitted" | "recorded";
	/** The row, once `recorded`. */
	entryId?: string;
	/** Why it ends when nothing records it: its send failed, or an abort wanted it back while a turn held it. */
	reason?: Error;
}

/** Shut from the first words without a durable row to the last. Rejects for the requests that must not go out at all. */
interface Gate extends PromiseWithResolvers<void> {
	readonly shutAt: number;
	noticed: boolean;
}

function shutGate(shutAt: number, noticed: boolean): Gate {
	const gate = { ...Promise.withResolvers<void>(), shutAt, noticed };
	gate.promise.catch(() => {});
	return gate;
}

export class ConfirmedMessages {
	readonly #host: ConfirmedMessagesHost;
	/** Each card by the payload it was sent with, then by the message the session made of it. */
	readonly #cards = new WeakMap<object, Card>();
	/** The cards whose end is not known yet. */
	readonly #open = new Set<Card>();
	#gate: Gate | undefined;
	#watching = false;
	#ended = false;

	constructor(host: ConfirmedMessagesHost) {
		this.#host = host;
	}

	/**
	 * Send what `prepare` gives, for the journal `binding` names. `dispatch` runs the send at once, or later when the
	 * host holds its sends.
	 */
	send(
		binding: JournalBinding,
		dispatch: (send: () => Promise<boolean>) => Promise<boolean>,
		prepare: () => { payload: object; submit: () => Promise<boolean> },
	): MessageReceipt {
		const card: Card = {
			binding,
			admitted: Promise.withResolvers<void>(),
			durable: Promise.withResolvers<DurableEntry>(),
			sending: true,
			state: "accepted",
		};
		for (const { promise } of [card.admitted, card.durable]) promise.catch(() => {});
		void this.#send(card, dispatch, prepare);
		return { admitted: card.admitted.promise, durable: card.durable.promise };
	}

	async #send(
		card: Card,
		dispatch: (send: () => Promise<boolean>) => Promise<boolean>,
		prepare: () => { payload: object; submit: () => Promise<boolean> },
	): Promise<void> {
		try {
			if (this.#host.disposed.aborted) throw new Error("The session was disposed before it accepted the message");
			this.#host.sessionManager.assertConfirms(card.binding);
			const { payload, submit } = prepare();
			this.#watch();
			this.#cards.set(payload, card);
			this.#open.add(card);
			let started = false;
			// No await comes before `dispatch`: a held send must keep its place among the caller's other sends.
			const sent = dispatch(() => {
				started = true;
				return submit();
			});
			// A held send counts as accepted: the host can be waiting for the very handler that awaits `admitted`.
			if (!started) card.admitted.resolve();
			await sent;
		} catch (error) {
			card.reason = toError(error);
		}
		card.sending = false;
		if (card.message) this.sweep();
		else this.#reject(card, card.reason ?? new Error("The confirmed message was dropped before the session took it"));
	}

	/** Follow the journal and the end of the session, from the first card on. */
	#watch(): void {
		if (this.#watching) return;
		this.#watching = true;
		const { disposed, sessionManager } = this.#host;
		const unsubscribe = sessionManager.onSessionFileChanged(() => {
			this.#unqueue(this.#accepted().filter(card => !sessionManager.holdsJournal(card.binding)));
			// A new session has cleared the context by now: its own requests owe nothing to a row left behind.
			this.#dropLost("recorded");
		});
		const onDispose = (): void => {
			unsubscribe();
			this.withdraw("The session was disposed before the confirmed message was recorded");
			// The gate stays shut: a turn that still unwinds must not send these words.
			const ended = new Error("The session was disposed before the confirmed message became durable");
			for (const card of this.#open) if (card.state !== "accepted") card.durable.reject(ended);
		};
		disposed.addEventListener("abort", onDispose, { once: true });
	}

	/**
	 * The session made `message` of `payload`. False for a card that was taken back meanwhile: its message must not show.
	 */
	accept(payload: object | string, message: AgentMessage): boolean {
		const card = typeof payload === "string" ? undefined : this.#cards.get(payload);
		if (!card) return true;
		if (!this.#open.has(card)) return false;
		card.message = message;
		this.#cards.set(message, card);
		card.admitted.resolve();
		return true;
	}

	/** The card of `message` while no row of it is written. */
	#unrecorded(message: AgentMessage): Card | undefined {
		const card = this.#cards.get(message);
		return card && card.state !== "recorded" && this.#open.has(card) ? card : undefined;
	}

	/** Whether `message` was sent confirmed and has no row yet. */
	readonly owesRow = (message: AgentMessage): boolean => this.#unrecorded(message) !== undefined;

	/** The live context carries the words of `message`, and its row follows. */
	emitted(message: AgentMessage): void {
		const card = this.#unrecorded(message);
		if (card) this.#shut(card, "emitted");
	}

	/** The row `entryId` of `message` is written, in whichever journal the session writes now. */
	recorded(message: AgentMessage, entryId: string): void {
		const card = this.#unrecorded(message);
		if (!card) return;
		card.entryId = entryId;
		this.#shut(card, "recorded");
		void this.#confirm(card, entryId);
	}

	#accepted(): Card[] {
		return [...this.#open].filter(card => card.state === "accepted");
	}

	/**
	 * Take every message that nothing has recorded back out of its queue. One that a turn has taken stays with that
	 * turn, and is taken back only if the turn returns it to a queue ({@link sweep}).
	 */
	withdraw(reason: string): void {
		const accepted = this.#accepted();
		for (const card of accepted) card.reason = new MessageWithdrawnError(reason);
		this.#unqueue(accepted);
	}

	/** The session took `message` out of its queue by itself. */
	withdrawn(message: AgentMessage, reason: string): void {
		const card = this.#unrecorded(message);
		if (card) this.#reject(card, new MessageWithdrawnError(reason));
	}

	/** Take back those of `cards` that no turn has taken. */
	#unqueue(cards: readonly Card[]): void {
		if (cards.length === 0) return;
		const unqueued = this.#host.unqueue(new Set(cards.flatMap(card => card.message ?? [])));
		for (const card of cards) {
			if (card.message && !unqueued.has(card.message)) continue;
			this.#reject(
				card,
				card.reason ?? new MessageWithdrawnError("The session left the journal the confirmed message was for"),
			);
		}
	}

	/**
	 * Settle each card that nothing records or confirms any more. The session calls it where a turn, a preparation or a
	 * transition has ended, so a path that drops a message needs no call of its own.
	 */
	sweep(): void {
		if (this.#open.size === 0 || !this.#host.atRest()) return;
		const settled = this.#accepted().filter(card => !card.sending);
		this.#unqueue(settled.filter(card => card.reason instanceof MessageWithdrawnError));
		for (const card of settled) {
			if (!this.#open.has(card) || (card.message && this.#host.delivers(card.message))) continue;
			this.#reject(card, card.reason ?? new Error("The confirmed message was dropped before it was recorded"));
		}
		this.#dropLost("emitted");
		this.#dropLost("recorded");
	}

	/**
	 * End each card in `state` that has no row in the journal the session writes now, and no words in the live context.
	 * It holds no later request. One that waits already was built while the context carried the words, so it ends too.
	 */
	#dropLost(state: Card["state"]): void {
		for (const card of this.#open) {
			const { message, entryId } = card;
			if (card.state !== state || (entryId && this.#holdsRow(entryId))) continue;
			if (message && this.#host.carries(message)) continue;
			const error = new Error("The session left the confirmed message before it became durable");
			const gate = this.#gate;
			if (gate) this.#gate = shutGate(gate.shutAt, gate.noticed);
			gate?.reject(error);
			this.#reject(card, error);
		}
	}

	/** Whether the journal the session writes now holds the row. */
	#holdsRow(entryId: string): boolean {
		try {
			return this.#host.sessionManager.getEntry(entryId) !== undefined;
		} catch {
			// It can be before the compaction that a reload read the journal from: only the whole history tells.
			return true;
		}
	}

	/** Confirm the card's row where it is now, until it is durable there. */
	async #confirm(card: Card, entryId: string): Promise<void> {
		const { sessionManager, disposed } = this.#host;
		for (let pause = RETRY_MS; this.#open.has(card); pause = Math.min(2 * pause, MAX_RETRY_MS)) {
			const startedAt = Date.now();
			let failure = new Error(`The session's journal does not hold the entry ${entryId}`);
			// A transition can leave the journal of the row and come back to it: its end decides (`sweep`).
			if (this.#holdsRow(entryId)) {
				try {
					await sessionManager.withHistory(() => sessionManager.getEntry(entryId));
					const { binding } = card;
					const kept = sessionManager.holdsJournal(binding);
					// The receipt named the journal the session left. The next request carries the row of the one it writes now.
					if (!kept) {
						card.durable.reject(
							new Error(
								`Journal ${binding.journalId} of session ${binding.sessionId} is no longer written here`,
							),
						);
					}
					const current = kept ? binding : sessionManager.getJournalBinding();
					card.durable.resolve(
						await sessionManager.confirmEntry(sessionManager.getEntryReference(current, entryId)),
					);
					this.#close(card);
					return;
				} catch (error) {
					if (error instanceof EntryChangedError) continue;
					failure = toError(error);
				}
			}
			if (disposed.aborted) {
				card.durable.reject(failure);
				return;
			}
			// An attempt that timed out has waited long enough.
			if (Date.now() - startedAt < pause) await scheduler.wait(pause, { signal: disposed }).catch(() => {});
		}
	}

	#reject(card: Card, error: Error): void {
		card.admitted.reject(error);
		card.durable.reject(error);
		this.#close(card);
	}

	/**
	 * Only words that the live context carries shut the gate. A message that a turn has just taken does not: the turn's
	 * preparation can need a request of its own, a compaction for one, and would wait for itself.
	 */
	#shut(card: Card, state: "emitted" | "recorded"): void {
		card.state = state;
		this.#gate ??= shutGate(Date.now(), false);
	}

	#close(card: Card): void {
		this.#open.delete(card);
		for (const other of this.#open) if (other.state !== "accepted") return;
		this.#gate?.resolve();
		this.#gate = undefined;
	}

	/**
	 * The session has ended its runs, and writes no more rows. A turn that was still being prepared can start after
	 * that, so {@link wait} stays with the agent and refuses its request while a card is open.
	 */
	end(): void {
		this.#ended = true;
	}

	/**
	 * Wait until the gate is open; `undefined` at once when it is. Rejects when `signal` aborts, as the signal of a run
	 * does when its session ends.
	 */
	readonly wait = (signal?: AbortSignal): Promise<void> | undefined => {
		if (this.#ended && this.#open.size > 0) return Promise.reject(this.#host.disposed.reason);
		return this.#gate ? this.#waitUntilOpen(signal) : undefined;
	};

	async #waitUntilOpen(signal: AbortSignal | undefined): Promise<void> {
		while (this.#gate) {
			const gate = this.#gate;
			const patience = gate.shutAt + OUTAGE_NOTICE_MS - Date.now();
			if (patience <= 0) this.#noticeOutage(gate);
			const outage = setTimeout(() => this.#noticeOutage(gate), Math.max(0, patience));
			try {
				await raceWithSignal(gate.promise, signal);
			} finally {
				clearTimeout(outage);
			}
		}
	}

	#noticeOutage(gate: Gate): void {
		if (gate.noticed || this.#host.disposed.aborted) return;
		gate.noticed = true;
		const store = this.#host.sessionManager.storeLabel;
		this.#host.warn(
			`Waiting for the ${store} to confirm a stored message before sending the next request. Your prompt is kept and will go out by itself once the ${store} answers; abort (Esc) ends the turn.`,
		);
	}

	/** The hold of one request: the process pause, this gate, and the caller's own `inner`. */
	hold(signal?: AbortSignal, inner?: DispatchHold): DispatchHold {
		const { disposed } = this.#host;
		const lifetime = signal ? AbortSignal.any([signal, disposed]) : disposed;
		const barrier: DispatchHold = () => {
			const wait = this.wait(lifetime);
			return wait ? wait.then(() => inner?.()) : inner?.();
		};
		barrier.isClosed = () => this.#gate !== undefined || inner?.isClosed?.() === true;
		const hold = agentPauseGate.dispatchHold(lifetime, barrier);
		if (inner?.onDispatch) hold.onDispatch = inner.onDispatch;
		if (inner?.onWireRequest) hold.onWireRequest = inner.onWireRequest;
		return hold;
	}
}
