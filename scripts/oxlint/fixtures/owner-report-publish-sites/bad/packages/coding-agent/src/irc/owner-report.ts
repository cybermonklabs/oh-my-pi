export function sendOwnerReport(bus: Bus, to: string, body: string): void {
	bus.send({ to, body });
}

// Arguments named as the forwarder's exempt nothing: unbound, in a file not listed.
export function plantedPublish(manager: Manager, id: string, text: string): void {
	const type = "task";
	const label = id;
	const result = { text };
	const options = { id, ownerId: id };
	manager.publishCompleted(type, label, result, options);
}
