// ownerId is named only inside the job's callback, not in its options.
export function spawn(manager: Manager, agentId: string, ownerId: string): string {
	return manager.register("task", agentId, () => run(ownerId), { id: agentId });
}
