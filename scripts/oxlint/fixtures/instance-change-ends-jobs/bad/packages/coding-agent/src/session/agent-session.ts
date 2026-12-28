// A transition that ends the owner's jobs and keeps the instance, one that begins an instance change and leaves the
// jobs running, and the listed disposal now beginning an instance change.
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

	async #resetSessionContext(): Promise<void> {
		await this.#retireOwnAsyncWork();
	}

	async #branchFromBtw(): Promise<void> {
		this.#beginInstanceChange();
	}

	#disposeOwnedAsyncJobs(): void {
		this.#beginInstanceChange();
		this.#cancelOwnAsyncJobs();
	}
}
