// Planted: the session keeps its census counts, but neither added gate calls the return to the requested model; the
// route hook does, which is no gate.
interface Agent {
	setRouteHook(hook: (() => void) | undefined): void;
	setSessionRouteHook(hook: (() => void) | undefined): void;
	addBeforeModelCall(gate: () => unknown): () => void;
}

export class AgentSession {
	constructor(readonly agent: Agent) {}

	install(): void {
		this.agent.addBeforeModelCall(() => undefined);
		this.agent.addBeforeModelCall(() => undefined);
		this.agent.setSessionRouteHook(() => this.#returnToRequestedModel());
		this.agent.setRouteHook(undefined);
	}

	#returnToRequestedModel(): undefined {
		return undefined;
	}
}
