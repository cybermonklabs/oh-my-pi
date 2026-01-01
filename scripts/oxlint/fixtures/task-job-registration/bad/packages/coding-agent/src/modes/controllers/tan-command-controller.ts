export function tanClone(manager: Manager | undefined, label: string, options: Options): void {
	manager?.register("task", label, run, options);
}
