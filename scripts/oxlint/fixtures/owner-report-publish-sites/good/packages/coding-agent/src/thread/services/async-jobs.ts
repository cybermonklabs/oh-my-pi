// The worker wire's forwarder passes its caller's arguments on unchanged.
export function forward(manager: Manager, type: string, label: string, result: Result, options: Options): string {
	return manager.publishCompleted(type, label, result, options);
}

export function ping(bus: Bus, to: string): void {
	bus.send({ to, wakeRelay: false });
}
