import { AsyncJobManager, type AsyncJobManagerApi, type AsyncJobManagerView } from "../async/job-manager";
import { cancelOwnedAsyncJob } from "../async/owned-jobs";
import { cleanupEmptyMoveSession } from "./session-moves";
import type { SessionJournalView, SessionManager } from "./session-manager";
import { TurnRecovery } from "./turn-recovery";

interface AgentSessionConfig {
	sessionManager: SessionManager;
	asyncJobManager?: AsyncJobManagerApi;
	ownedAsyncJobManager?: AsyncJobManager;
}

interface BashRunner {
	withBranchTransition(operation: () => void): void;
}

/** The steps of a transition around its commit: each runs its step at once and keeps no reference to it. */
interface TransitionSteps {
	run(step: () => void): void;
	wait(step: () => Promise<unknown> | undefined): Promise<void>;
}

// Each read of a writer field is in a member WRITER_READS lists, as the object of a call, a test or a listed handoff;
// a read in a nested function is in a callback written directly as an argument of a listed call.
export class AgentSession {
	readonly sessionManager: SessionJournalView;
	readonly #journal: SessionManager;
	readonly #bash: BashRunner;
	readonly #recovery: TurnRecovery;
	#asyncJobManager: AsyncJobManagerView | undefined;
	#jobEnder: AsyncJobManagerApi | undefined;
	#ownedAsyncJobManager: AsyncJobManager | undefined;
	#rollbacksAtStart: number;
	#agentId = "agent";
	#movedFrom: string | undefined;

	constructor(config: AgentSessionConfig, bash: BashRunner) {
		this.sessionManager = config.sessionManager;
		this.#journal = config.sessionManager;
		this.#ownedAsyncJobManager = config.ownedAsyncJobManager;
		this.#asyncJobManager = config.asyncJobManager ?? config.ownedAsyncJobManager;
		this.#jobEnder = config.asyncJobManager ?? config.ownedAsyncJobManager;
		this.#bash = bash;
		this.#rollbacksAtStart = this.#journal.rollbackCount();
		this.#recovery = new TurnRecovery(
			{
				sessionManager: this.sessionManager,
				withBashBranchTransition: operation => bash.withBranchTransition(operation),
			},
			{},
			this.#journal,
		);
	}

	get asyncJobManager(): AsyncJobManagerApi | undefined {
		return this.#jobEnder;
	}

	cancelAsyncJob(id: string): boolean {
		return this.#jobEnder !== undefined && cancelOwnedAsyncJob(this.#jobEnder, this.#agentId, id);
	}

	#cancelOwnAsyncJobs(reason: unknown): void {
		this.#jobEnder?.cancelAll({ ownerId: this.#agentId }, reason);
		if (this.#jobEnder) {
			this.#jobEnder.retireRegistrations(this.#jobEnder.getOwnedRegistrations(this.#agentId), this.#agentId, reason);
		}
	}

	#retireOwnAsyncWork(registrations: string[], reason: unknown): void {
		if (registrations.length > 0) this.#jobEnder?.retireRegistrations(registrations, this.#agentId, reason);
	}

	async #disposeOwnedAsyncJobs(reason: unknown): Promise<void> {
		this.#cancelOwnAsyncJobs(reason);
		if (!this.#ownedAsyncJobManager) return;
		this.#ownedAsyncJobManager.cancelAll(undefined, reason);
		try {
			const drained = await this.#ownedAsyncJobManager.dispose({ timeoutMs: 3_000 });
			const deliveryState = this.#ownedAsyncJobManager.getDeliveryState();
			if (drained === false && deliveryState) this.#cancelOwnAsyncJobs(deliveryState);
		} finally {
			if (AsyncJobManager.instance() === this.#ownedAsyncJobManager) AsyncJobManager.setInstance(undefined);
		}
	}

	async #doDispose(): Promise<void> {
		await cleanupEmptyMoveSession(this.#journal, this.#movedFrom);
		this.#movedFrom = undefined;
	}

	#persistRebuiltEvalStateContext(persistedId: string | undefined): void {
		if (persistedId) this.#journal.branch(persistedId);
	}

	#holdConversation(snapshot: unknown): { restore(): void; [Symbol.dispose](): void } {
		return {
			restore: () => this.#putBackConversation(snapshot),
			[Symbol.dispose]: () => this.#putBackConversation(snapshot),
		};
	}

	#putBackConversation(snapshot: unknown): void {
		this.#journal.restoreState(snapshot);
	}

	async #newSession(previous: string | undefined, steps: TransitionSteps): Promise<void> {
		if (previous) await steps.wait(() => this.#journal.dropSession(previous));
		await this.#journal.newSession({});
	}

	async #fork(): Promise<void> {
		const bindingFailures: unknown[] = [];
		await this.#collectingBindingFailures(bindingFailures, () => this.#journal.fork());
	}

	async rollBackMove(snapshot: unknown): Promise<void> {
		await this.#journal.rollbackMove(snapshot);
	}

	async dropActiveSession(): Promise<void> {
		const file = this.sessionManager.getSessionFile();
		if (file !== undefined) await this.#journal.dropSession(file);
	}

	#applyRewind(checkpointId: string | null, report: string, kept: unknown[]): void {
		this.#bash.withBranchTransition(() => {
			this.#journal.branchWithSummary(checkpointId, report);
		});
		for (const message of kept) this.#appendRetainedMessage(message);
	}

	#appendRetainedMessage(message: unknown): void {
		this.#journal.appendEntryCopies([message]);
	}

	async #switchSession(path: string): Promise<void> {
		await this.#journal.setSessionFile(path, {});
	}

	async #branchIntoNewSession(leafId: string | undefined, previous: string): Promise<void> {
		if (!leafId) await this.#journal.newSession({ parentSession: previous });
		else this.#journal.createBranchedSession(leafId);
	}

	async #branchFromBtw(leafId: string): Promise<void> {
		this.#journal.createBranchedSession(leafId);
	}

	#navigateTreeInScope(targetId: string | null, summary: string | undefined, steps: TransitionSteps): void {
		const newLeafId = this.#journal.appendMessageToBranch({ role: "toolResult" }, targetId, {
			preserveActiveLeaf: false,
		});
		if (summary) steps.run(() => this.#journal.branchWithSummary(newLeafId, summary));
		else if (newLeafId === null) this.#journal.resetLeaf();
		else this.#journal.branch(newLeafId);
	}

	#releaseRetainedSessionMemory(): void {
		this.#journal.releaseRetainedEntries();
	}

	async #collectingBindingFailures<T>(failures: unknown[], move: () => Promise<T>): Promise<T> {
		try {
			return await move();
		} catch (error) {
			failures.push(error);
			throw error;
		}
	}

	async moveSession(newCwd: string): Promise<void> {
		const state = this.#journal.captureState();
		const bindingFailures: unknown[] = [];
		try {
			await this.#collectingBindingFailures(bindingFailures, () => this.#journal.moveTo(newCwd));
		} catch (moveError) {
			await this.#collectingBindingFailures(bindingFailures, () => this.#journal.rollbackMove(state));
			throw moveError;
		}
	}

	#moveLeaf(leaf: string | null): void {
		if (leaf === null) this.#journal.resetLeaf();
		else this.#journal.branch(leaf);
	}
}
