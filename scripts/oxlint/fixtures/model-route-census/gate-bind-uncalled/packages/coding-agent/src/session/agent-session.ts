// The census's session, its return gate bound through `.bind` with the session's agent as `this` and handed on
// uncalled: the bound function is kept for disposal, so the gate is never added.
interface Agent {
	setRouteHook(hook: (() => void) | undefined, onRouteChange?: () => void): void;
	setSessionRouteHook(hook: { prepare(): unknown; commit(): unknown } | undefined): void;
	addBeforeModelCall(gate: (context: unknown, signal: unknown, call: unknown) => unknown): () => void;
}

export class AgentSession {
	readonly #disposers: Array<() => unknown> = [];

	constructor(readonly agent: Agent) {}

	install(): void {
		this.agent.addBeforeModelCall(() => undefined);
		this.#disposers.push(
			this.agent.addBeforeModelCall.bind(this.agent, async (_context, signal, call) =>
				this.#returnToRequestedModel(call, signal),
			),
		);
		this.agent.setSessionRouteHook({ prepare: () => undefined, commit: () => undefined });
		this.agent.setRouteHook(undefined);
	}

	async #returnToRequestedModel(_call: unknown, _signal: unknown): Promise<{ stop: true } | undefined> {
		return undefined;
	}
}
