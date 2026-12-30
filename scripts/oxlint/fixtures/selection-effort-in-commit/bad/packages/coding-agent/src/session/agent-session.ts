// The tagged prewalk's withdrawal restoring its effort snapshot after the restore's selection, inside the callback it
// runs in.
interface SelectionOutcome {
	kind: "committed" | "superseded" | "cancelled" | "failed";
}
interface CommitPoint {
	select(intent: { model?: string; selection?: "automatic" }): Promise<SelectionOutcome>;
}
interface ModelControls {
	restoreThinkingSnapshot(snapshot: object): void;
}

export class AgentSession {
	readonly #commitPoint: CommitPoint;
	readonly #models: ModelControls;

	constructor(commitPoint: CommitPoint, models: ModelControls) {
		this.#commitPoint = commitPoint;
		this.#models = models;
	}

	#startTaggedPrewalkSwitch(previousModel: string, thinking: object): { withdraw: () => Promise<void> } {
		return {
			withdraw: async () => {
				const restored = await this.#commitPoint.select({ model: previousModel, selection: "automatic" });
				if (restored.kind !== "committed") return;
				this.#models.restoreThinkingSnapshot(thinking);
			},
		};
	}

	start(previousModel: string, thinking: object): Promise<void> {
		return this.#startTaggedPrewalkSwitch(previousModel, thinking).withdraw();
	}
}
