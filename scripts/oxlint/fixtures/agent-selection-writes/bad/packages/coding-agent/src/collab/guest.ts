// The collab guest's holders, with one context write beyond #applyFrame's three.
interface Agent {
	state: { messages: string[]; model: string | undefined };
	setModel(model: string): void;
	replaceMessages(messages: string[]): void;
	setThinkingLevel(level: string | undefined): void;
}
interface Session {
	agent: Agent;
	buildDisplaySessionContext(): { messages: string[] };
}
type Frame = { t: "patch" } | { t: "message"; message: string } | { t: "other" } | { t: "reset" };

export class CollabGuestLink {
	constructor(readonly ctx: { session: Session }) {}

	#applyFrame(frame: Frame): void {
		const session = this.ctx.session;
		if (frame.t === "patch") session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		else if (frame.t === "message") session.agent.replaceMessages([...session.agent.state.messages, frame.message]);
		else if (frame.t === "other") session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		else session.agent.replaceMessages([]);
	}

	#applyHostState(state: { model?: string; thinkingLevel?: string }): void {
		const session = this.ctx.session;
		if (state.model && session.agent.state.model !== state.model) session.agent.setModel(state.model);
		session.agent.setThinkingLevel(state.thinkingLevel);
	}

	apply(frame: Frame, state: { model?: string; thinkingLevel?: string }): void {
		this.#applyFrame(frame);
		this.#applyHostState(state);
	}
}
