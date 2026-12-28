// Each transition that ends the owner's jobs begins an instance change, and each instance change ends them; disposal
// is the listed one that ends them and keeps the instance, and the listed job enders end jobs on the job manager.
export class AgentSession {
	#asyncJobManager: AsyncJobManager | undefined;
	#agentId = "agent";

	#beginInstanceChange(): void {}

	#cancelOwnAsyncJobs(): void {
		const manager = this.#asyncJobManager;
		manager?.cancelAll({ ownerId: this.#agentId });
	}

	#retireOwnAsyncWork(): Promise<void> {
		return this.#asyncJobManager?.retireRegistrations(this.#agentId) ?? Promise.resolve();
	}

	async #newSession(): Promise<void> {
		this.#beginInstanceChange();
		this.#cancelOwnAsyncJobs();
	}

	async #switchSession(): Promise<void> {
		const retire = async () => this.#retireOwnAsyncWork();
		this.#beginInstanceChange();
		await retire();
	}

	async #resetSessionContext(): Promise<void> {
		this.#beginInstanceChange();
		this.#asyncJobManager?.cancelAll({ ownerId: this.#agentId });
	}

	#disposeOwnedAsyncJobs(): void {
		this.#cancelOwnAsyncJobs();
	}

	// Neither ends the owner's jobs nor begins an instance change.
	dispose(): void {
		this.#disposeOwnedAsyncJobs();
	}
}
