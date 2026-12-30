// The collab guest's holders with exactly the table's writes: #applyFrame's three context writes and
// #applyHostState's route and effort.
interface Agent {
	state: { messages: string[]; model: string | undefined };
	setModel(model: string): void;
	replaceMessages(messages: string[]): void;
	setThinkingLevel(level: string | undefined): void;
	setDisableReasoning(disabled: boolean): void;
}
interface Session {
	agent: Agent;
	buildDisplaySessionContext(): { messages: string[] };
}
type Frame = { t: "patch" } | { t: "message"; message: string } | { t: "other" };

export class CollabGuestLink {
	constructor(readonly ctx: { session: Session }) {}

	#applyFrame(frame: Frame): void {
		switch (frame.t) {
			case "patch":
				this.ctx.session.agent.replaceMessages(this.ctx.session.buildDisplaySessionContext().messages);
				break;
			case "message":
				this.ctx.session.agent.replaceMessages([...this.ctx.session.agent.state.messages, frame.message]);
				break;
			default:
				this.ctx.session.agent.replaceMessages(this.ctx.session.buildDisplaySessionContext().messages);
		}
	}

	#applyHostState(state: { model?: string; thinkingLevel?: string }): void {
		const session = this.ctx.session;
		if (state.model && session.agent.state.model !== state.model) {
			session.agent.setModel(state.model);
		}
		session.agent.setThinkingLevel(state.thinkingLevel);
		session.agent.setDisableReasoning(state.thinkingLevel === "off");
	}

	apply(frame: Frame, state: { model?: string; thinkingLevel?: string }): void {
		this.#applyFrame(frame);
		this.#applyHostState(state);
	}
}
