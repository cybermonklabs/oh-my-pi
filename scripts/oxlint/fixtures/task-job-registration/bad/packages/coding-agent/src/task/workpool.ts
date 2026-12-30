export function startPool(manager: Manager, name: string, ownerId: string): string {
	return manager.register("task", name, run, { id: name, ownerId });
}
