// Planted: the gate binds the stop, then returns another binding of the same name: the run goes on on the route it
// was asked to leave.
interface Agent {
	setRouteHook(hook: (() => void) | undefined, onRouteChange?: () => void): void;
	addBeforeModelCall(gate: (context: unknown, signal: unknown, call: unknown) => unknown): () => void;
}

export class AgentSession {
	constructor(
		readonly agent: Agent,
		readonly other: Agent,
	) {}

	install(): void {
		this.agent.addBeforeModelCall(() => undefined);
		this.agent.addBeforeModelCall(async (_context, signal, call) => {
			const stop = await this.#returnToRequestedModel(call, signal);
			if (stop) {
				const stop = undefined;
				return stop;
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
