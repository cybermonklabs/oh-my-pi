// The census's session, its return gate a block that binds the stop and returns it, then returns again in a
// `finally` block, which replaces the stop.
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
			try {
				if (stop) return stop;
			} finally {
				return undefined;
			}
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
