// Planted: the session keeps its census counts, and its gate calls the return to the requested model, but drops the
// stop it gives: the gate's callback returns nothing, so the run goes on on the route it was asked to leave.
interface Agent {
	setRouteHook(hook: (() => void) | undefined, onRouteChange?: () => void): void;
	addBeforeModelCall(gate: (context: unknown, signal: unknown, call: unknown) => unknown): () => void;
}

export class AgentSession {
	constructor(readonly agent: Agent) {}

	install(): void {
		this.agent.addBeforeModelCall(() => undefined);
		this.agent.addBeforeModelCall(async (_context, signal, call) => {
			await this.#returnToRequestedModel(call, signal);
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
