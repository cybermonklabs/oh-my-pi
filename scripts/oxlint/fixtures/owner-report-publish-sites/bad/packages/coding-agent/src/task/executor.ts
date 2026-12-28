// Two publish calls where the census lists one; the first names no conversation.
export function publishTwice(ownerManager: Manager, id: string, binding: Binding): void {
	ownerManager.publishCompleted("task", id, { text: "a" }, { id, ownerId: id });
	ownerManager.publishCompleted("task", id, { text: "b" }, { id, ownerInstanceId: binding.ownerInstanceId });
}

export function relay(bus: Bus, to: string): void {
	bus.send({ to, wakeRelay: true });
}
