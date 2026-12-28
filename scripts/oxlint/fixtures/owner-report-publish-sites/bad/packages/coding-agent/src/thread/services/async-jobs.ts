// Not the forwarder's exact arguments: its options are renamed.
export function forward(manager: Manager, type: string, label: string, result: Result, opts: Options): string {
	return manager.publishCompleted(type, label, result, opts);
}
