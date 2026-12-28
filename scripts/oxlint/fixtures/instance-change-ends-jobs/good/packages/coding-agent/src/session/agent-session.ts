import { AsyncJobManager, type AsyncJobManagerApi, type AsyncJobManagerView } from "../async/job-manager";
import { cancelOwnedAsyncJob } from "../async/owned-jobs";
import type { SessionJournalView, SessionManager } from "./session-manager";

interface AgentSessionConfig {
	sessionManager: SessionManager;
	asyncJobManager?: AsyncJobManagerApi;
	ownedAsyncJobManager?: AsyncJobManager;
}

// Each transition that ends the owner's jobs begins an instance change, and each instance change ends them; disposal
// is the listed one that ends them and keeps the instance, and the listed job enders end jobs on the job writer field.
// The constructor assigns each full manager of its config whole to the field that holds it.
export class AgentSession {
	readonly sessionManager: SessionJournalView;
	readonly #journal: SessionManager;
	#asyncJobManager: AsyncJobManagerView | undefined;
	#jobEnder: AsyncJobManagerApi | undefined;
	#ownedAsyncJobManager: AsyncJobManager | undefined;
	#agentId = "agent";
	#rollbacksAtStart: number;

	constructor(config: AgentSessionConfig) {
		this.sessionManager = config.sessionManager;
		this.#journal = config.sessionManager;
		this.#ownedAsyncJobManager = config.ownedAsyncJobManager;
		this.#asyncJobManager = config.asyncJobManager ?? config.ownedAsyncJobManager;
		this.#jobEnder = config.asyncJobManager ?? config.ownedAsyncJobManager;
		this.#rollbacksAtStart = this.#journal.rollbackCount();
	}

	get asyncJobManager(): AsyncJobManagerApi | undefined {
		return this.#jobEnder;
	}

	cancelAsyncJob(id: string): boolean {
		return this.#jobEnder !== undefined && cancelOwnedAsyncJob(this.#jobEnder, this.#agentId, id);
	}

	#beginInstanceChange(): void {}

	#cancelOwnAsyncJobs(): void {
		this.#jobEnder?.cancelAll({ ownerId: this.#agentId });
		if (this.#jobEnder) {
			this.#jobEnder.retireRegistrations(this.#jobEnder.getOwnedRegistrations(this.#agentId), this.#agentId);
		}
	}

	#retireOwnAsyncWork(): Promise<void> {
		return this.#jobEnder?.retireRegistrations([], this.#agentId) ?? Promise.resolve();
	}

	async #newSession(): Promise<void> {
		this.#beginInstanceChange();
		this.#cancelOwnAsyncJobs();
	}

	async #switchSession(): Promise<void> {
		this.#beginInstanceChange();
		await this.#retireOwnAsyncWork();
	}

	async #resetSessionContext(): Promise<void> {
		this.#beginInstanceChange();
		this.#jobEnder?.cancelAll({ ownerId: this.#agentId });
	}

	async #disposeOwnedAsyncJobs(): Promise<void> {
		this.#cancelOwnAsyncJobs();
		if (!this.#ownedAsyncJobManager) return;
		this.#ownedAsyncJobManager.cancelAll(undefined);
		try {
			await this.#ownedAsyncJobManager.dispose({ timeoutMs: 3_000 });
		} finally {
			if (AsyncJobManager.instance() === this.#ownedAsyncJobManager) AsyncJobManager.setInstance(undefined);
		}
	}

	// Neither ends the owner's jobs nor begins an instance change: it reads the view.
	jobCount(): number {
		return this.#asyncJobManager?.getRunningJobs().length ?? 0;
	}

	async dispose(): Promise<void> {
		await this.#disposeOwnedAsyncJobs();
	}
}
