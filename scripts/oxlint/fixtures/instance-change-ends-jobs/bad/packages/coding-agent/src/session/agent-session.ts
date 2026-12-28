// A transition that ends the owner's jobs and keeps the instance, one that begins an instance change and leaves the
// jobs running, the listed disposal now beginning an instance change, a listed job ender that no longer ends a job,
// and two members that cancel the owner's jobs on the job manager directly, one through an alias, and keep the
// instance; one takes `cancelAll` off the job manager by a destructuring, one reaches it through a method declared
// without a return type.
export class AgentSession {
	#asyncJobManager: AsyncJobManager | undefined;
	#agentId = "agent";

	#beginInstanceChange(): void {}

	#cancelOwnAsyncJobs(): void {
		this.#asyncJobManager?.cancelAll({ ownerId: this.#agentId });
	}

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

	#stopOwnJobs(): void {
		this.#asyncJobManager?.cancelAll({ ownerId: this.#agentId });
	}

	#stopThroughAlias(): void {
		const jobs = this.#asyncJobManager;
		jobs?.cancelAll({ ownerId: this.#agentId });
	}

	#importedJobs!: OwnerJobs;
	#warmer!: CacheWarmer;

	#stopThroughHelper(): void {
		if (this.#asyncJobManager) reviewEndJobs(this.#asyncJobManager, this.#agentId);
	}

	#stopImportedJobs(): void {
		this.#importedJobs.cancelAll({ ownerId: this.#agentId });
	}

	#stopWarmer(): void {
		this.#warmer.cancel();
	}

	#stopDestructured(): void {
		const { cancelAll } = this.#asyncJobManager!;
		cancelAll.call(this.#asyncJobManager, { ownerId: this.#agentId });
	}

	#jobsOf() {
		return this.#asyncJobManager;
	}

	#stopThroughUntypedHelper(): void {
		this.#jobsOf()?.cancelAll({ ownerId: this.#agentId });
	}
}

// The job manager handed to a helper typed with a part of it: the helper ends the owner's jobs where no member is.
function reviewEndJobs(jobs: Pick<AsyncJobManagerApi, "cancelAll">, ownerId: string): void {
	jobs.cancelAll({ ownerId });
}

import type { OwnerJobs } from "../async/owner-jobs";
import type { CacheWarmer } from "./cache-warmer";
