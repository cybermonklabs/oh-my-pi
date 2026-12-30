import { AsyncJobManager, type AsyncJobManagerApi, type AsyncJobManagerView } from "../async/job-manager";
import type { SessionJournalView, SessionManager } from "./session-manager";

interface AgentSessionConfig {
	sessionManager: SessionManager;
	asyncJobManager?: AsyncJobManagerApi;
	ownedAsyncJobManager?: AsyncJobManager;
}

// A transition that ends the owner's jobs and keeps the instance, one that begins an instance change and leaves the
// jobs running, the listed disposal now beginning an instance change and no longer reading the process-wide manager,
// a listed job ender that no longer ends a job, and members that end the owner's jobs on a job writer field and keep
// the instance. Then the full managers reached other than through the fields.
export class AgentSession {
	readonly sessionManager: SessionJournalView;
	readonly #journal: SessionManager;
	#asyncJobManager: AsyncJobManagerView | undefined;
	#jobEnder: AsyncJobManagerApi | undefined;
	#ownedAsyncJobManager: AsyncJobManager | undefined;
	#agentId = "agent";
	#rollbacksAtStart = 0;

	constructor(config: AgentSessionConfig) {
		this.sessionManager = config.sessionManager;
		this.#journal = config.sessionManager;
		this.#asyncJobManager = config.asyncJobManager;
		this.#jobEnder = config.asyncJobManager;
		// The config's manager read other than whole: a reader of the full type that no field holds.
		this.#rollbacksAtStart = config.sessionManager.rollbackCount();
		const { ownedAsyncJobManager } = config;
		this.#ownedAsyncJobManager = ownedAsyncJobManager;
	}

	get asyncJobManager(): AsyncJobManagerApi | undefined {
		return this.#jobEnder;
	}

	#beginInstanceChange(): void {}

	#cancelOwnAsyncJobs(): void {
		this.#jobEnder?.cancelAll({ ownerId: this.#agentId });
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
		this.#jobEnder?.cancelAll({ ownerId: this.#agentId });
	}

	#stopDestructured(): void {
		const { cancelAll } = this.#jobEnder!;
		cancelAll.call(this.#jobEnder, { ownerId: this.#agentId });
	}

	async #closeOwned(): Promise<void> {
		await this.#ownedAsyncJobManager?.dispose();
	}

	// The view has no job ending: check:types holds this one.
	#stopOnTheView(): void {
		this.#asyncJobManager?.cancelAll({ ownerId: this.#agentId });
	}

	// Another session's getter, its config, the getter inside the class, and the process-wide manager.
	#adoptJobsOf(other: AgentSession, config: AgentSessionConfig): void {
		this.#jobEnder = other.asyncJobManager;
		const { asyncJobManager } = config;
		void asyncJobManager;
		void this.asyncJobManager;
		void AsyncJobManager.instance();
	}
}
