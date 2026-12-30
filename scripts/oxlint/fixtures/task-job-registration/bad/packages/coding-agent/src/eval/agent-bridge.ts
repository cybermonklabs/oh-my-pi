export function evalAgent(manager: Manager, id: string, owned: Options): void {
	manager.register("task", id, run, { id, ...owned });
}
