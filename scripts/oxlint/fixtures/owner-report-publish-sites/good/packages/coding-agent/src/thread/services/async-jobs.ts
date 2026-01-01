// The worker wire's forwarder: the root serves a worker's call on its own manager, its arguments unchanged.
export function serveManager(threadId: string): Serve {
	return {
		threadId,
		publishCompleted: (manager, type, label, result, options) =>
			manager.publishCompleted(type, label, result, options),
	};
}

export function ping(bus: Bus, to: string): void {
	bus.send({ to, wakeRelay: false });
}
