import { logger } from "@oh-my-pi/pi-utils";

/** Listener told the name of a provider whose credential selection changed. */
export type SelectionChangeListener = (provider: string) => void;

/**
 * The listeners of {@link KeysApi.onSelectionChange}, shared by every module
 * `AuthStorage` composes so subscriptions outlive `AuthStorage.replaceStore`.
 * An emit carries the provider name only.
 */
export class SelectionSignal {
	/** One entry per subscription, so the same function subscribed twice is told twice and unsubscribes apart. */
	readonly #entries = new Set<{ listener: SelectionChangeListener }>();

	/** Subscribe `listener`; the returned unsubscribe is idempotent. */
	subscribe(listener: SelectionChangeListener): () => void {
		const entry = { listener };
		this.#entries.add(entry);
		return () => {
			this.#entries.delete(entry);
		};
	}

	/**
	 * Tell every listener, in registration order, that `provider`'s selection changed.
	 * A listener that throws or rejects is logged and the rest still run. A listener
	 * that subscribes during the fan-out is told from the next change on; one that is
	 * unsubscribed during it is not called.
	 */
	emit(provider: string): void {
		for (const entry of Array.from(this.#entries)) {
			if (!this.#entries.has(entry)) continue;
			try {
				const result: unknown = entry.listener(provider);
				if (result instanceof Promise) result.catch((error: unknown) => logListenerError(provider, error));
			} catch (error) {
				logListenerError(provider, error);
			}
		}
	}
}

function logListenerError(provider: string, error: unknown): void {
	logger.warn("Auth selection listener threw", { provider, error: String(error) });
}
