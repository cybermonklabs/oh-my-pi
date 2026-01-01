export function forwardBash(manager: Manager, label: string): string {
	return manager.register("bash", label, run);
}
