// Planted: the session keeps its census counts, but its gate calls the return to the requested model only in a
// function nested in its callback, which runs after the gate has answered: no stop is held for the call it gated.
interface Agent {
	setRouteHook(hook: (() => void) | undefined, onRouteChange?: () => void): void;
	setSessionRouteHook(hook: { prepare(): unknown; commit(): unknown } | undefined): void;
	addBeforeModelCall(gate: (context: unknown, signal: unknown, call: unknown) => unknown): () => void;
}

export class AgentSession {
	constructor(readonly agent: Agent) {}

	install(): void {
		this.agent.addBeforeModelCall(() => undefined);
		this.agent.addBeforeModelCall((_context, signal, call) => {
			queueMicrotask(() => void this.#returnToRequestedModel(call, signal));
			return undefined;
		});
		this.agent.setSessionRouteHook({ prepare: () => undefined, commit: () => undefined });
		this.agent.setRouteHook(undefined);
	}

	async #returnToRequestedModel(_call: unknown, _signal: unknown): Promise<{ stop: true } | undefined> {
		return undefined;
	}
}
