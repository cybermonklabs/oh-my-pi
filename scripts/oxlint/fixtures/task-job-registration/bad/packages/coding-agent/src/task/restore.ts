export function restore(manager: Manager, id: string, ownerId: string): void {
	manager.register("task", id, run, { id, ownerId });
	manager.register("task", `${id}-again`, run, { id, ownerId });
}
