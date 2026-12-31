import { logger } from "@oh-my-pi/pi-utils";
import { BIOME_CLEANUP_DEADLINE_MS } from "./clients/biome-process";

/** Owns native linter requests, including work deferred past a tool result. */
export class LspSession {
	#controller = new AbortController();
	#requests = new AbortController();
	readonly #pending = new Set<Promise<unknown>>();

	/** Report lifetime, distinct from cancellation of the current request cohort. */
	get signal(): AbortSignal {
		return this.#controller.signal;
	}

	run<T>(signal: AbortSignal | undefined, request: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const combined = AbortSignal.any(
			signal ? [signal, this.signal, this.#requests.signal] : [this.signal, this.#requests.signal],
		);
		if (combined.aborted) return Promise.reject(combined.reason);
		const pending = request(combined);
		this.#pending.add(pending);
		void pending.then(
			() => this.#pending.delete(pending),
			() => this.#pending.delete(pending),
		);
		return pending;
	}

	/** Cancel the current native requests without invalidating their reports. */
	cancelRequests(): Promise<void> {
		const settled = this.#settle("cancellation");
		const requests = this.#requests;
		this.#requests = new AbortController();
		requests.abort(new Error("LSP requests cancelled"));
		return settled;
	}

	cancel(): void {
		if (this.signal.aborted) return;
		this.#controller.abort(new Error("LSP session changed"));
		this.#controller = new AbortController();
	}

	abort(): void {
		this.#controller.abort(new Error("LSP session disposed"));
	}

	dispose(): Promise<void> {
		const settled = this.#settle("disposal");
		this.abort();
		return settled;
	}

	/**
	 * Wait for the requests pending now, at most {@link BIOME_CLEANUP_DEADLINE_MS}. A request still pending then stays
	 * in this session: its signal is already aborted, so it starts no native work, and the clients that own its
	 * native runs keep them until their exit is confirmed.
	 */
	async #settle(reason: "cancellation" | "disposal"): Promise<void> {
		const pending = [...this.#pending];
		if (pending.length === 0) return;
		const { promise: elapsed, resolve } = Promise.withResolvers<true>();
		const timer = setTimeout(() => resolve(true), BIOME_CLEANUP_DEADLINE_MS);
		try {
			const late = await Promise.race([Promise.allSettled(pending).then(() => false), elapsed]);
			if (!late) return;
		} finally {
			clearTimeout(timer);
		}
		logger.warn(`LSP session ${reason} returned while native requests are still pending`, {
			pending: pending.filter(request => this.#pending.has(request)).length,
		});
	}
}

/** Modes cancel owned requests before draining accepted input on EOF. */
export const lspSessionOwners = new WeakMap<object, LspSession>();
