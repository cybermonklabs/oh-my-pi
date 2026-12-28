// The census's session, its return gate a block that binds the stop and returns it from `try` blocks whose
// `finally` blocks jump out of themselves: a labeled `break`, a `continue` and a `break` of a loop around the
// `try`, and a `break` of a `switch` around it. Each cancels the stop the `try` returned.
interface Agent {
	setRouteHook(hook: (() => void) | undefined, onRouteChange?: () => void): void;
	addBeforeModelCall(gate: (context: unknown, signal: unknown, call: unknown) => unknown): () => void;
}

export class AgentSession {
	constructor(readonly agent: Agent) {}

	install(): void {
		this.agent.addBeforeModelCall(() => undefined);
		this.agent.addBeforeModelCall(async (_context, signal, call) => {
			const stop = await this.#returnToRequestedModel(call, signal);
			done: try {
				if (stop) return stop;
			} finally {
				break done;
			}
			for (const _ of [0]) {
				try {
					if (stop) return stop;
				} finally {
					continue;
				}
			}
			while (stop) {
				try {
					return stop;
				} finally {
					break;
				}
			}
			switch (stop) {
				case undefined:
					try {
						return stop;
					} finally {
						break;
					}
			}
			return undefined;
		});
		this.agent.setRouteHook(
			() => undefined,
			() => undefined,
		);
		this.agent.setRouteHook(undefined);
	}

	async #returnToRequestedModel(_call: unknown, _signal: unknown): Promise<{ stop: true } | undefined> {
		return undefined;
	}
}
