// The rule's documented blind spots: none of these writes is a finding. An alias of the agent, a destructured or held
// method, a computed key that is not a string, a destructuring assignment, Object.assign, Reflect.set, and a mutation
// of the array the state holds.
interface State {
	model: string | undefined;
	messages: string[];
	thinkingLevel: string | undefined;
}
interface Agent {
	state: State;
	setModel(model: string): void;
	replaceMessages(messages: string[]): void;
	setThinkingLevel(level: string | undefined): void;
}
declare const session: { agent: Agent };
declare const name: "setModel";

export function unseen(): void {
	const agent = session.agent;
	agent.setModel("a/b");
	const { replaceMessages } = session.agent;
	replaceMessages([]);
	const setThinkingLevel = session.agent.setThinkingLevel;
	setThinkingLevel("low");
	session.agent[name]("a/b");
	[session.agent.state.model] = ["a/b"];
	Object.assign(session.agent.state, { thinkingLevel: "low" });
	Reflect.set(session.agent.state, "messages", []);
	session.agent.state.messages.push("hello");
}
