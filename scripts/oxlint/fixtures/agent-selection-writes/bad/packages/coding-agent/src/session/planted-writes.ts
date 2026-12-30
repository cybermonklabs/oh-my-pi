// Planted: each form of a selection write on the agent, one per line, in a file no holder is listed for.
interface State {
	model: string | undefined;
	messages: string[];
	thinkingLevel: string | undefined;
	other: number;
}
interface Agent {
	state: State;
	setModel(model: string): void;
	replaceMessages(messages: string[]): void;
	setThinkingLevel(level: string | undefined): void;
	installPrepared(prepared: object): void;
	setDisableReasoning(disabled: boolean): void;
}
declare const session: { agent: Agent; state: State; setModel(model: string): void };
declare const maybe: { agent?: Agent } | undefined;
declare const nullable: { agent: Agent } | undefined;
declare const installer: { installPrepared(prepared: object): void };

export function planted(): void {
	session.agent.setModel("a/b");
	maybe?.agent?.replaceMessages([]);
	nullable?.agent.setThinkingLevel("low");
	session.agent["installPrepared"]({});
	session["agent"].setModel("a/b");
	session.agent[`replaceMessages`]([]);
	session.agent.setModel.call(session.agent, "a/b");
	session.agent.setThinkingLevel.apply(session.agent, ["low"]);
	session.agent.replaceMessages.bind(session.agent);
	(session.agent as Agent).setModel("a/b");
	(session.agent.setThinkingLevel satisfies (level: string | undefined) => void)("low");
	(0, session.agent.replaceMessages)([]);
	installer.installPrepared({});
	installer.installPrepared.call(installer, {});
	session.state.model = "a/b";
	session.state["messages"] = [];
	session.state.thinkingLevel ??= "low";
	session.state.model ||= "a/b";
	(session.state as State).messages = [];
	session.agent.state.thinkingLevel = "high";
	session.agent!.state.model = "a/b";
}

// Not selection writes: another method of the agent, a session method of the same name, another field of a state,
// and reads of the agent's state.
export function notWrites(): string | undefined {
	session.agent.setDisableReasoning(true);
	session.setModel("a/b");
	session.state.other = 1;
	const read = session.agent.state.model;
	return read ?? session.agent.state.thinkingLevel;
}
