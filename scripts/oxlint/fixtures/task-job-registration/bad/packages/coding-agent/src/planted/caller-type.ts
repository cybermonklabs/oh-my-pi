export class PlantedForwarder {
	#asyncJobManager: Manager;

	constructor(asyncJobManager: Manager) {
		this.#asyncJobManager = asyncJobManager;
	}

	forward(type: string, label: string, jobManager: Manager): void {
		jobManager.register(type, label, run);
		this.#asyncJobManager.register(`${type}`, label, run);
	}
}
