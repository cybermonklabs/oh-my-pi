// Each transition that ends the owner's jobs begins an instance change, and each instance change ends them; disposal
// is the listed one that ends them and keeps the instance.
export class AgentSession {
	#beginInstanceChange(): void {}

	#cancelOwnAsyncJobs(): void {}

	#retireOwnAsyncWork(): Promise<void> {
		return Promise.resolve();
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

	#disposeOwnedAsyncJobs(): void {
		this.#cancelOwnAsyncJobs();
	}

	// Neither ends the owner's jobs nor begins an instance change.
	dispose(): void {
		this.#disposeOwnedAsyncJobs();
	}
}
