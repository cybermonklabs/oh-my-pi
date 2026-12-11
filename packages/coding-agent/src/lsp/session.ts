/** Owns native linter requests, including work deferred past a tool result. */
export class LspSession {
	#controller = new AbortController();
	readonly #pending = new Set<Promise<unknown>>();

	get signal(): AbortSignal {
		return this.#controller.signal;
	}

	run<T>(signal: AbortSignal | undefined, request: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const combined = signal ? AbortSignal.any([signal, this.signal]) : this.signal;
		if (combined.aborted) return Promise.reject(combined.reason);
		const pending = request(combined);
		this.#pending.add(pending);
		void pending.then(
			() => this.#pending.delete(pending),
			() => this.#pending.delete(pending),
		);
		return pending;
	}

	cancel(): void {
		if (this.signal.aborted) return;
		this.#controller.abort(new Error("LSP session changed"));
		this.#controller = new AbortController();
	}

	abort(): void {
		this.#controller.abort(new Error("LSP session disposed"));
	}

	async dispose(): Promise<void> {
		this.abort();
		await Promise.allSettled(this.#pending);
	}
}

/** Session modes can cancel LSP before draining accepted work on EOF. */
export const lspSessionOwners = new WeakMap<object, LspSession>();
