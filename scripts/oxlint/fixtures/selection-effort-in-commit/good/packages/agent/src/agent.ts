// Another package: out of the rule's scope.
interface Host {
	setModel(model: string): Promise<void>;
	setThinkingLevel(level: string): void;
}

export async function outOfScope(host: Host): Promise<void> {
	await host.setModel("a/b");
	host.setThinkingLevel("low");
}
