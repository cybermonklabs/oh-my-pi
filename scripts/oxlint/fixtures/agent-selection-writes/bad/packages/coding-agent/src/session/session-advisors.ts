// The advisors' holders: the retune's effort write is gone (short of the table), and an unlisted member writes a route.
interface Agent {
	setModel(model: string): void;
	setThinkingLevel(level: string | undefined): void;
	setDisableReasoning(disabled: boolean): void;
}
interface Advisor {
	agent: Agent;
	thinkingLevel: string | undefined;
}

export class SessionAdvisors {
	readonly #advisors: Advisor[] = [];

	#retuneAutoThinkingAdvisors(): void {
		for (const advisor of this.#advisors) advisor.agent.setDisableReasoning(false);
	}

	async #chooseAdvisorRoute(advisor: Advisor, level: string): Promise<{ model: string }> {
		const serve = (model: string) => {
			if (level !== advisor.thinkingLevel) {
				advisor.agent.setThinkingLevel(level);
				advisor.thinkingLevel = level;
			}
			return { model };
		};
		return serve("a/b");
	}

	#plantedRoute(advisor: Advisor): void {
		advisor.agent.setModel("a/b");
	}
}
