// The census's session: two route-hook calls, two added gates, one of them the return to the requested model.
interface Agent {
	setRouteHook(hook: (() => void) | undefined, onRouteChange?: () => void): void;
	addBeforeModelCall(gate: (context: unknown, signal: unknown, call: unknown) => unknown): () => void;
	addBeforeModelCallHook(hook: () => void): () => void;
}

export class AgentSession {
	constructor(readonly agent: Agent) {}

	install(): void {
		this.agent.addBeforeModelCallHook(() => undefined);
		this.agent.addBeforeModelCall(() => undefined);
		this.agent.addBeforeModelCall((_context, signal, call) => this.#returnToRequestedModel(call, signal));
		this.agent.setRouteHook(
			() => undefined,
			() => undefined,
		);
		this.agent.setRouteHook(undefined);
	}

	#returnToRequestedModel(_call: unknown, _signal: unknown): undefined {
		return undefined;
	}
}
