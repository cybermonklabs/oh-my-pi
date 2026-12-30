// Efforts that are part of the selection, or no part of one: none is a finding.
interface SelectionOutcome {
	kind: "committed" | "superseded" | "cancelled" | "failed";
}
interface EffortChoice {
	kind: "set" | "snapshot";
	level?: string;
	snapshot?: object;
}
interface Session {
	select(intent: { model?: string; effort?: EffortChoice }): Promise<SelectionOutcome>;
	setModel(model: string, role?: string, options?: { effort?: string }): Promise<void>;
	setThinkingLevel(level: string): void;
	restoreThinkingSnapshot(snapshot: object): void;
	prompt(text: string): Promise<void>;
}

export class AgentSession {
	constructor(readonly session: Session) {}

	// The effort goes in the intent: the commit writes it with the model, or not at all.
	async restore(previousModel: string, thinking: object): Promise<boolean> {
		const outcome = await this.session.select({
			model: previousModel,
			effort: { kind: "snapshot", snapshot: thinking },
		});
		return outcome.kind === "committed";
	}

	// `/model <selector>:<level>`: the level passed into the selection.
	async setModelCommand(model: string, effort: string | undefined): Promise<void> {
		await this.session.setModel(model, "default", effort === undefined ? undefined : { effort });
	}

	// The effort set before the selection's await.
	async effortFirst(model: string): Promise<void> {
		this.session.setThinkingLevel("high");
		await this.session.select({ model });
	}

	// A function defined after the await runs on its own: its effort is its caller's new choice.
	async later(model: string): Promise<() => void> {
		await this.session.select({ model });
		return () => this.session.setThinkingLevel("high");
	}

	// An await that selects nothing, and a promise callback of something other than a selection.
	async afterPrompt(): Promise<void> {
		await this.session.prompt("go");
		this.session.setThinkingLevel("high");
		await this.session.prompt("again").then(() => this.session.setThinkingLevel("low"));
	}

	// Each function is read alone: this one awaits no selection.
	setEffort(level: string): void {
		this.session.setThinkingLevel(level);
	}

	// A selection awaited in a nested function is that function's.
	pick(models: string[]): void {
		void Promise.all(models.map(async model => this.session.select({ model })));
		this.session.setThinkingLevel("medium");
	}
}
