// `/model <selector>:<level>` writing its level in a promise callback of the selection, and the forms around it.
interface Session {
	setModel(model: string, role?: string): Promise<void>;
	cycleModel(): Promise<string | undefined>;
	setThinkingLevel(level: string): void;
	restoreThinkingLevel(level: string | undefined): void;
}
declare const runtime: { session: Session };

// Sol's escape: the effort in a `.then` callback of the selection, written once it settles.
export async function setModelCommand(match: string, level: string | undefined): Promise<void> {
	await runtime.session.setModel(match).then(() => {
		if (level !== undefined) runtime.session.setThinkingLevel(level);
	});
}

// The promise forms of the same: `.catch` (a try/catch), `.finally`, and further down a chain of them.
export function promiseForms(match: string, level: string): void {
	void runtime.session.setModel(match).catch(() => runtime.session.setThinkingLevel(level));
	void runtime.session.cycleModel().finally(() => runtime.session.restoreThinkingLevel(level));
	void runtime.session
		.setModel(match)
		.then(() => undefined)
		.finally(() => {
			runtime.session.setThinkingLevel(level);
		});
}

// Awaiting a chain that starts at a selection is the selection's await.
export async function awaitedChain(match: string, level: string): Promise<void> {
	await runtime.session.setModel(match).then(() => undefined);
	runtime.session.setThinkingLevel(level);
}
