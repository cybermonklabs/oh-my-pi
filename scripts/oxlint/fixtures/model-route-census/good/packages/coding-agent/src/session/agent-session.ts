// The census's session: its own route hook, the plain hook's clear at dispose, and two added gates, one of them the
// return to the requested model.
interface Agent {
	setRouteHook(hook: (() => void) | undefined): void;
	setSessionRouteHook(hook: { prepare(): unknown; commit(): unknown } | undefined): void;
	addBeforeModelCall(gate: (context: unknown, signal: unknown, call: unknown) => unknown): () => void;
	addBeforeModelCallHook(hook: () => void): () => void;
}

export class AgentSession {
	constructor(readonly agent: Agent) {}

	install(): void {
		this.agent.addBeforeModelCallHook(() => undefined);
		this.agent.addBeforeModelCall(() => undefined);
		this.agent.addBeforeModelCall((_context, signal, call) => this.#returnToRequestedModel(call, signal));
		this.agent.setSessionRouteHook({ prepare: () => undefined, commit: () => undefined });
		this.agent.setRouteHook(undefined);
	}

	#returnToRequestedModel(_call: unknown, _signal: unknown): undefined {
		return undefined;
	}
}
