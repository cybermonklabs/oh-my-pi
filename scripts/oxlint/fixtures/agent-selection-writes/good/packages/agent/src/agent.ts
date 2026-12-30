// Another package: out of the rule's scope. The core agent's plain route-hook path installs its own route, and a
// caller there writes an agent; the setRouteHook assert and the route-hook rows hold them, not this rule.
interface State {
	model: string | undefined;
	thinkingLevel: string | undefined;
}

export class Agent {
	readonly state: State = { model: undefined, thinkingLevel: undefined };

	setModel(model: string): void {
		this.state.model = model;
	}

	setThinkingLevel(level: string | undefined): void {
		this.state.thinkingLevel = level;
	}

	chooseRunRoute(other: { agent: Agent }, model: string): void {
		this.setModel(model);
		other.agent.setModel(model);
		other.agent.state.thinkingLevel = "low";
	}
}
