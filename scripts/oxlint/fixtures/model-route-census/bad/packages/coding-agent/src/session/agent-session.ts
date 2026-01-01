// Planted: the session keeps its census counts, but neither added gate returns to the requested model.
interface Agent {
	setRouteHook(hook: (() => void) | undefined): void;
	addBeforeModelCall(gate: () => unknown): () => void;
}

export class AgentSession {
	constructor(readonly agent: Agent) {}

	install(): void {
		this.agent.addBeforeModelCall(() => undefined);
		this.agent.addBeforeModelCall(() => undefined);
		this.agent.setRouteHook(() => this.#returnToRequestedModel());
		this.agent.setRouteHook(undefined);
	}

	#returnToRequestedModel(): undefined {
		return undefined;
	}
}
