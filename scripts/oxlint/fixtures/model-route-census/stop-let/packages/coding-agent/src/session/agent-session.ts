// Planted: the gate returns a stop bound with `let`, which the rule does not read as the stop: it reads only a
// `const` that nothing assigns again.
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
			let stop = await this.#returnToRequestedModel(call, signal);
			return stop;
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
