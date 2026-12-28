import type { SessionManager } from "./session-manager";
import { TurnRecovery } from "./turn-recovery";

interface AssistantMessage {
	role: "assistant";
}

// Each member that moves the active leaf is in the census, and each delegate still hands its movers on.
export class AgentSession {
	readonly #recovery: TurnRecovery;

	constructor(readonly sessionManager: SessionManager) {
		this.#recovery = new TurnRecovery({
			sessionManager,
			discardAssistantTurn: (message: AssistantMessage) => this.#recovery.discardAssistantTurn(message),
			dropPersistedAssistantTurn: (message: AssistantMessage) => this.#recovery.dropPersistedAssistantTurn(message),
			dropPersistedAssistantTurnDurably: (message: AssistantMessage) =>
				this.#recovery.dropPersistedAssistantTurnDurably(message),
		});
	}

	async #navigateTreeInScope(targetId: string | null, summary: string | undefined): Promise<void> {
		if (summary !== undefined) this.sessionManager.branchWithSummary(targetId, summary);
		else if (targetId === null) this.sessionManager.resetLeaf();
		else this.sessionManager.branch(targetId);
		this.sessionManager.appendMessageToBranch({ role: "toolResult" }, targetId, { preserveActiveLeaf: false });
	}

	navigateTree(targetId: string): Promise<void> {
		return this.#navigateTreeInScope(targetId, undefined);
	}

	async #applyRewind(checkpointId: string | null, report: string): Promise<void> {
		this.sessionManager.branchWithSummary(checkpointId, report);
		this.sessionManager.appendEntryCopies([]);
	}

	async #branchIntoNewSession(leafId: string): Promise<void> {
		this.sessionManager.createBranchedSession(leafId);
	}

	branch(entryId: string): Promise<void> {
		return this.#branchIntoNewSession(entryId);
	}

	async #branchFromBtw(leafId: string): Promise<void> {
		this.sessionManager.createBranchedSession(leafId);
	}

	async #fork(): Promise<void> {
		await this.sessionManager.fork();
	}

	#persistRebuiltEvalStateContext(persistedId: string | undefined): void {
		if (persistedId) this.sessionManager.branch(persistedId);
	}

	#holdConversation(snapshot: unknown): () => void {
		return () => this.sessionManager.restoreState(snapshot);
	}

	#createCommandContext(): { branch(id: string): Promise<void>; navigateTree(id: string): Promise<void> } {
		return {
			branch: async entryId => this.branch(entryId),
			navigateTree: async targetId => this.navigateTree(targetId),
		};
	}

	// No leaf move: a write to the branch a move left, the active leaf kept.
	async #appendKeptMessages(manager: SessionManager, leaf: string | null): Promise<void> {
		manager.appendMessageToBranch({ role: "assistant" }, leaf);
		manager.appendMessageToBranch({ role: "assistant" }, leaf, { preserveActiveLeaf: true });
	}
}
