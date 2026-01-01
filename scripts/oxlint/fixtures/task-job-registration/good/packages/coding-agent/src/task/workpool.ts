export class WorkPool {
	#manager: Manager;
	ownerId: string;

	constructor(manager: Manager, ownerId: string) {
		this.#manager = manager;
		this.ownerId = ownerId;
	}

	start(name: string): string {
		return this.#manager.register("task", name, run, { id: name, ownerId: this.ownerId, queued: true });
	}

	batch(id: string): string {
		return this.#manager.register(`task`, id, run, { id, ownerId: this.ownerId });
	}
}
