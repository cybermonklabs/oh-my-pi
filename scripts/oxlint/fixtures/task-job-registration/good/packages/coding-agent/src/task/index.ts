export function spawn(manager: Manager, agentId: string, session: Session): string {
	return manager.register("task", agentId, run, { id: agentId, ownerId: session.getAgentId() });
}

// A renderer registry's registration starts no job: it is not counted.
subprocessToolRegistry.register<TaskToolDetails>("task", { render });
