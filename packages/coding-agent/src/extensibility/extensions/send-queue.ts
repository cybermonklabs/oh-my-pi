import {
	type CustomMessagePayload,
	normalizeCustomMessagePayload,
	withdrawalTagOf,
} from "../../session/transcript/messages";

/** A tagged `sendMessage` card that a hold keeps from its session. */
interface HeldCard {
	readonly tag: string;
	readonly deliverAs: "steer" | "followUp" | "nextTurn" | "aside";
}

/**
 * Extension-originated `sendMessage`/`sendUserMessage` calls start an async
 * session send. The action wiring in runtime-init.ts (`initializeExtensions`,
 * which print mode, RPC mode and task subagents use), acp-agent.ts and
 * extension-ui-controller.ts dispatches through
 * {@link ExtensionSendQueue.dispatch} or
 * {@link ExtensionSendQueue.dispatchMessage}, so startup and a reload can hold
 * sends until discovery has given the session its skills. Only
 * `initializeExtensions` also tracks them, so a caller that prompts as soon as
 * startup returns can settle them via {@link ExtensionSendQueue.drain}.
 */
export class ExtensionSendQueue {
	/** Settled sends leave on their own, so a long-lived session does not retain one promise per send. */
	#pending = new Set<Promise<unknown>>();
	#holdDepth = 0;
	#hold: PromiseWithResolvers<void> | undefined;
	#holdFailed = false;
	readonly #heldCards = new Set<HeldCard>();

	/**
	 * Runs `task` with every {@link dispatch} deferred until it settles.
	 * Startup wraps `session_start` plus the startup `resources_discover` round,
	 * and a reload wraps its discovery round, so a handler-triggered turn never
	 * runs against the pre-discovery skill snapshot. When `task` succeeds the
	 * deferred sends dispatch in call order; when it throws they are rejected
	 * instead of starting turns on a session whose startup or reload failed.
	 * Holds nest; the outermost one decides.
	 */
	async withHeld<T>(task: () => Promise<T>): Promise<T> {
		if (this.#holdDepth++ === 0) {
			this.#hold = Promise.withResolvers<void>();
			// A discarded hold with no deferred sends must not surface as unhandled.
			this.#hold.promise.catch(() => {});
			this.#holdFailed = false;
		}
		try {
			return await task();
		} catch (error) {
			this.#holdFailed = true;
			throw error;
		} finally {
			if (--this.#holdDepth === 0) {
				const hold = this.#hold;
				this.#hold = undefined;
				if (this.#holdFailed) {
					hold?.reject(new Error("Extension send discarded: extension discovery did not complete"));
				} else {
					hold?.resolve();
				}
			}
		}
	}

	/**
	 * Whether a {@link withHeld} task runs, so a send {@link dispatch} starts now waits for it to settle. That task
	 * runs the extensions' own handlers: one that awaited such a send's delivery would wait on itself. The hosts'
	 * `sendMessage` therefore resolves a held send once it is accepted.
	 */
	get holding(): boolean {
		return this.#hold !== undefined;
	}

	/** Starts `send` now, or once the active {@link withHeld} task settles. */
	dispatch<T>(send: () => Promise<T>): Promise<T> {
		const hold = this.#hold;
		return hold ? hold.promise.then(send) : send();
	}

	/**
	 * {@link dispatch} for a `sendMessage` card: while a hold keeps a tagged one, {@link withdraw} takes it back. The
	 * send of a card taken back resolves `undefined` once the hold ends, and rejects like any held send when the
	 * startup or reload failed.
	 */
	async dispatchMessage<T>(
		message: CustomMessagePayload,
		deliverAs: HeldCard["deliverAs"] | undefined,
		send: () => Promise<T>,
	): Promise<T | undefined> {
		const tag = this.holding ? withdrawalTagOf(normalizeCustomMessagePayload(message)) : undefined;
		if (tag === undefined) return this.dispatch(send);
		const card: HeldCard = { tag, deliverAs: deliverAs ?? "steer" };
		this.#heldCards.add(card);
		try {
			return await this.dispatch(async () => (this.#heldCards.delete(card) ? send() : undefined));
		} finally {
			this.#heldCards.delete(card);
		}
	}

	/** Takes back the held cards with one of `tags`; none of them is sent. */
	withdraw(tags: ReadonlySet<string>): HeldCard[] {
		const withdrawn = [...this.#heldCards].filter(card => tags.has(card.tag));
		for (const card of withdrawn) this.#heldCards.delete(card);
		return withdrawn;
	}

	/** Tracks a send (already error-handled by the caller) so {@link drain} can settle it. */
	track(task: Promise<unknown>): void {
		this.#pending.add(task);
		const forget = (): void => {
			this.#pending.delete(task);
		};
		task.then(forget, forget);
	}

	/** Settles every tracked send, including sends started while draining. */
	async drain(): Promise<void> {
		while (this.#pending.size > 0) {
			await Promise.all(this.#pending);
		}
	}
}
