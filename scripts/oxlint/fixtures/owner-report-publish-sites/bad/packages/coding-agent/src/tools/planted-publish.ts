export function plantedPublish(jobs: Manager | undefined, id: string, ownerInstanceId: string): void {
	jobs?.publishCompleted("task", id, { text: "done" }, { id, ownerInstanceId });
}
