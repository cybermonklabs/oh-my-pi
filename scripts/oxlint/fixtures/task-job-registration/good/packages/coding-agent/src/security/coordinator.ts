export function scan(manager: Manager, scanId: string, host: Host): void {
	manager.register("task", `Security scan ${scanId}`, run, { id: scanId, ownerId: host.agentId });
	manager.register("bash", scanId, run, {});
}
