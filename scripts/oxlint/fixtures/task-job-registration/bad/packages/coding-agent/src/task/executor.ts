export function registerWakeJob(manager: Manager, id: string, ownerInstanceId: string): void {
	manager.register("task", id, run, { id, ownerInstanceId });
}
