// The census's session, its return gate a callback that calls the return to the requested model and drops what it
// answers: the return holds its stop on the call, which the agent loop takes whatever the callback returns.
interface Agent {
	setRouteHook(hook: (() => void) | undefined, onRouteChange?: () => void): void;
	setSessionRouteHook(hook: { prepare(): unknown; commit(): unknown } | undefined): void;
	addBeforeModelCall(gate: (context: unknown, signal: unknown, call: unknown) => unknown): () => void;
}

export class AgentSession {
	constructor(readonly agent: Agent) {}

	install(): void {
		this.agent.addBeforeModelCall(() => undefined);
		this.agent.addBeforeModelCall(async (_context, signal, call) => {
			await this.#returnToRequestedModel(call, signal);
		});
		this.agent.setSessionRouteHook({ prepare: () => undefined, commit: () => undefined });
		this.agent.setRouteHook(undefined);
	}

	async #returnToRequestedModel(_call: unknown, _signal: unknown): Promise<{ stop: true } | undefined> {
		return undefined;
	}
}
