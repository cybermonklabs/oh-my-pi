// A commented-out registration is no call: manager.register("task", id, run, { id });
export function restore(manager: Manager, id: string, ownerId: string): void {
	manager.register("task", id, run, { id, ownerId });
}
