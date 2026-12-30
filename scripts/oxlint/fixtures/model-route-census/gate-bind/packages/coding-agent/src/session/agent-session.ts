// The census's session, its return gate added through `.bind` with the session's agent as `this`, called on the
// spot.
interface Agent {
	setRouteHook(hook: (() => void) | undefined, onRouteChange?: () => void): void;
	setSessionRouteHook(hook: { prepare(): unknown; commit(): unknown } | undefined): void;
	addBeforeModelCall(gate: (context: unknown, signal: unknown, call: unknown) => unknown): () => void;
}

export class AgentSession {
	constructor(
		readonly agent: Agent,
		readonly other: Agent,
	) {}

	install(): void {
		this.agent.addBeforeModelCall(() => undefined);
		this.agent.addBeforeModelCall.bind(this.agent)(async (_context, signal, call) =>
			this.#returnToRequestedModel(call, signal),
		);
		this.agent.setSessionRouteHook({ prepare: () => undefined, commit: () => undefined });
		this.agent.setRouteHook(undefined);
	}

	async #returnToRequestedModel(_call: unknown, _signal: unknown): Promise<{ stop: true } | undefined> {
		return undefined;
	}
}
