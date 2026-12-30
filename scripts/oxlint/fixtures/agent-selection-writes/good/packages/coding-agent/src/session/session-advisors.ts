// The advisors' holders with exactly the table's writes: each writes an advisor's own agent, the route choice's from
// a callback it defines.
interface Agent {
	setThinkingLevel(level: string | undefined): void;
	setDisableReasoning(disabled: boolean): void;
}
interface Advisor {
	agent: Agent;
	thinkingLevel: string | undefined;
}

export class SessionAdvisors {
	readonly #advisors: Advisor[] = [];

	#retuneAutoThinkingAdvisors(level: string): void {
		for (const advisor of this.#advisors) {
			if (advisor.thinkingLevel === level) continue;
			advisor.agent.setThinkingLevel(level);
			advisor.thinkingLevel = level;
		}
	}

	async #chooseAdvisorRoute(advisor: Advisor, level: string): Promise<{ model: string }> {
		const serve = (model: string) => {
			if (level !== advisor.thinkingLevel) {
				advisor.agent.setThinkingLevel(level);
				advisor.agent.setDisableReasoning(level === "off");
				advisor.thinkingLevel = level;
			}
			return { model };
		};
		return serve("a/b");
	}

	retune(advisor: Advisor, level: string): Promise<{ model: string }> {
		this.#retuneAutoThinkingAdvisors(level);
		return this.#chooseAdvisorRoute(advisor, level);
	}
}
