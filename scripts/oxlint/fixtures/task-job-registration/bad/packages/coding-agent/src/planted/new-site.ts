export class PlantedJobs {
	#jobs: Manager;

	constructor(jobs: Manager) {
		this.#jobs = jobs;
	}

	start(id: string, ownerId: string): string {
		return this.#jobs.register("task", id, run, { id, ownerId });
	}
}
