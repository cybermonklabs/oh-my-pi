import type { SessionJournalView, SessionManager } from "./session-manager";
import { TurnRecovery } from "./turn-recovery";

interface AssistantMessage {
	role: "assistant";
}

// The census gone stale: #fork and rollBackMove are gone, so their listings are reported at the class.
export class AgentSession {
	readonly #recovery: TurnRecovery;
	readonly #journal: SessionManager;

	constructor(
		readonly sessionManager: SessionJournalView,
		journal: SessionManager,
	) {
		this.#journal = journal;
		this.#recovery = new TurnRecovery({
			sessionManager,
			discardAssistantTurn: (message: AssistantMessage) => this.#recovery.discardAssistantTurn(message),
			dropPersistedAssistantTurn: (message: AssistantMessage) => this.#recovery.dropPersistedAssistantTurn(message),
		});
	}

	async #navigateTreeInScope(targetId: string): Promise<void> {
		this.#journal.branch(targetId);
	}

	navigateTree(targetId: string): Promise<void> {
		return this.#navigateTreeInScope(targetId);
	}

	async #applyRewind(checkpointId: string | null, report: string): Promise<void> {
		this.#journal.branchWithSummary(checkpointId, report);
	}

	#appendRetainedMessage(message: AssistantMessage): void {
		this.#journal.appendEntryCopies([message]);
	}

	async #branchIntoNewSession(leafId: string): Promise<void> {
		this.#journal.createBranchedSession(leafId);
	}

	branch(entryId: string): Promise<void> {
		return this.#branchIntoNewSession(entryId);
	}

	async #branchFromBtw(leafId: string): Promise<void> {
		this.#journal.createBranchedSession(leafId);
	}

	#persistRebuiltEvalStateContext(persistedId: string | undefined): void {
		if (persistedId) this.#journal.branch(persistedId);
	}

	// A listed keep that moves no leaf any more.
	#putBackConversation(_snapshot: unknown): void {}

	#createCommandContext(): { branch(id: string): Promise<void>; navigateTree(id: string): Promise<void> } {
		this.#journal.resetLeaf();
		return {
			branch: async entryId => this.branch(entryId),
			navigateTree: async targetId => this.navigateTree(targetId),
		};
	}

	#jumpBack(entryId: string): void {
		this.#journal.branch(entryId);
	}

	#rewindQuietly(): void {
		this.#journal!.branchWithSummary(null, "");
	}

	#reanswer(parentId: string | null): void {
		this.#journal.appendMessageToBranch({ role: "toolResult" }, parentId, { preserveActiveLeaf: false });
	}

	#appendWith(parentId: string | null, options: { preserveActiveLeaf?: boolean }): void {
		this.#journal.appendMessageToBranch({ role: "toolResult" }, parentId, options);
	}

	// A leaf move through the writer field under another local name: a name of MANAGER_ONLY is a move on any receiver.
	#resetThroughAlias(): void {
		const journal = this.#journal;
		journal.resetLeaf();
	}

	// A leaf-moving member taken off the manager rather than called.
	#takeTheMove(): () => void {
		const { resetLeaf } = this.#journal;
		return resetLeaf;
	}

	// A fork on the writer field: `fork` is the session manager's there.
	async #forkQuietly(): Promise<void> {
		await this.#journal.fork();
	}

	async moveSession(newCwd: string): Promise<void> {
		const state = this.#journal.captureState();
		try {
			await this.#journal.moveTo(newCwd);
		} catch (moveError) {
			await this.#journal.rollbackMove(state);
			throw moveError;
		}
	}

	#moveLeaf(leaf: string | null): void {
		if (leaf === null) this.#journal.resetLeaf();
		else this.#journal.branch(leaf);
	}
}

export function resetOutsideTheClass(journal: SessionManager): void {
	journal.resetLeaf();
}
