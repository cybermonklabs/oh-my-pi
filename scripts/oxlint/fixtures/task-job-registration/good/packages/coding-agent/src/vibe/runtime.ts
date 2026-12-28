export function vibeTurn(manager: Manager | undefined, record: VibeRecord): void {
	manager?.register("task", record.id, run, { id: record.id, ownerId: record.ownerId });
}
