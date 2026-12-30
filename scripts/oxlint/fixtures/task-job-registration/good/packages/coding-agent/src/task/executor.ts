// The wake monitor's job is bound by the owner rule instead: no ownerId is required of it.
export function registerWakeJob(manager: Manager, id: string, ownerInstanceId: string): void {
	manager.register("task", id, run, { id, ownerInstanceId });
}
