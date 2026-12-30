// The selection module is the writer the rule protects: its writes are outside the rule's scope.
interface Agent {
	state: { model: string | undefined; messages: string[]; thinkingLevel: string | undefined };
	setModel(model: string): void;
	replaceMessages(messages: string[]): void;
	setThinkingLevel(level: string | undefined): void;
	installPrepared(prepared: object): void;
}

export function commitSelection(host: { agent: Agent }, prepared: object, messages: string[]): void {
	host.agent.installPrepared(prepared);
	host.agent.setThinkingLevel("low");
	host.agent.replaceMessages(messages);
	host.agent.setModel("a/b");
	host.agent.state.messages = messages;
	host.agent.state.model = "a/b";
	host.agent.state.thinkingLevel = "low";
}
