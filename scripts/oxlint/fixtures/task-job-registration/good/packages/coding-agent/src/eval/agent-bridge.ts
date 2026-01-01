export function evalAgent(manager: Manager, id: string, ownerId: string): void {
	manager.register("task", id, run, { id, agentId: id, ownerId });
}
