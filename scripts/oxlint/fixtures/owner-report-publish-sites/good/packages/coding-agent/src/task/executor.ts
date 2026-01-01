// The wake monitor publishes the owner report of a message result, bound by the owner rule. A comment that
// names ownerManager.publishCompleted("task", id, result) is no call.
export function publishOwnerReport(ownerManager: Manager, id: string, binding: Binding, text: string): void {
	ownerManager.publishCompleted("task", id, { text }, { id, ownerInstanceId: binding.ownerInstanceId });
}

export function relay(bus: Bus, to: string, body: string): void {
	bus.send({ to, body, wakeRelay: true });
}
