export function tanClone(manager: Manager, label: string, ownerId: string, cloneId: string): void {
	manager.register("task", label, run, { ownerId, agentId: cloneId });
}
