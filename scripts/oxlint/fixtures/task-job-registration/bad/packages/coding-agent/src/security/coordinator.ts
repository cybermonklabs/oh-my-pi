export function scan(manager: Manager, scanId: string, ownerId: string): void {
	manager.register("task", scanId, run, { id: scanId, ownerId });
}
