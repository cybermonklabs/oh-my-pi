// The worker wire's forwarder registers the type its worker's call named.
export function forwardRegister(manager: Manager, type: string, label: string): string {
	return manager.register(type, label, run);
}
