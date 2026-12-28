// The census's session, with nothing that leaves a `finally` block of a gate's callback: its return gate runs its
// cleanup in a `try` before it returns the stop, and that `finally` block holds only a function's own `return` and
// jumps (`break`, `continue`, a labeled `break`) whose targets lie inside the block; its cost cap is added inside a
// `finally` block of another function, and returns in its own body; and a method that is no gate returns in a
// `finally` block.
interface Agent {
	setRouteHook(hook: (() => void) | undefined, onRouteChange?: () => void): void;
	addBeforeModelCall(gate: (context: unknown, signal: unknown, call: unknown) => unknown): () => void;
}

export class AgentSession {
	constructor(readonly agent: Agent) {}

	install(): void {
		try {
			this.agent.setRouteHook(
				() => undefined,
				() => undefined,
			);
		} finally {
			this.agent.addBeforeModelCall(() => {
				return undefined;
			});
		}
		this.agent.addBeforeModelCall(async (_context, signal, call) => {
			const stop = await this.#returnToRequestedModel(call, signal);
			try {
				this.#log(() => "the gate's cleanup, before the stop is returned");
			} finally {
				this.#log(() => {
					return "the gate ran";
				});
				// Jumps whose targets lie inside the block are cleanup.
				for (const step of [1, 2]) {
					if (step === 1) continue;
					break;
				}
				logged: {
					break logged;
				}
				switch (signal) {
					case undefined:
						break;
				}
			}
			return stop;
		});
		this.agent.setRouteHook(undefined);
	}

	#log(_message: () => string): void {}

	#settled(): boolean {
		try {
			return false;
		} finally {
			return true;
		}
	}

	async #returnToRequestedModel(_call: unknown, _signal: unknown): Promise<{ stop: true } | undefined> {
		return this.#settled() ? undefined : { stop: true };
	}
}
