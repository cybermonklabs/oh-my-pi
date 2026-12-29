/** Saved models were exhausted without permission to substitute another model. */
export class SessionModelRestoreError extends Error {
	constructor(modelSelector: string, removedProvider = false) {
		super(sessionModelRestoreMessage(modelSelector, removedProvider));
		this.name = "SessionModelRestoreError";
	}
}

/** Refusal text with remedies appropriate to the saved provider's presence. */
export function sessionModelRestoreMessage(modelSelector: string, removedProvider: boolean): string {
	const base = `Could not restore model ${modelSelector}. Use --model to choose a model`;
	return removedProvider
		? `${base}, or add a retry.fallbackChains key that maps the old selector to the new one.`
		: `${base}.`;
}
