import type { SessionManager } from "./session-manager";
import { TurnRecovery } from "./turn-recovery";

interface AssistantMessage {
	role: "assistant";
}

// The census gone stale: #fork is gone, so its listing is reported at the class.
export class AgentSession {
	readonly #recovery: TurnRecovery;

	constructor(readonly sessionManager: SessionManager) {
		this.#recovery = new TurnRecovery({
			sessionManager,
			discardAssistantTurn: (message: AssistantMessage) => this.#recovery.discardAssistantTurn(message),
			dropPersistedAssistantTurn: (message: AssistantMessage) => this.#recovery.dropPersistedAssistantTurn(message),
		});
	}

	async #navigateTreeInScope(targetId: string): Promise<void> {
		this.sessionManager.branch(targetId);
	}

	navigateTree(targetId: string): Promise<void> {
		return this.#navigateTreeInScope(targetId);
	}

	async #applyRewind(checkpointId: string | null, report: string): Promise<void> {
		this.sessionManager.branchWithSummary(checkpointId, report);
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

	#persistRebuiltEvalStateContext(persistedId: string | undefined): void {
		if (persistedId) this.sessionManager.branch(persistedId);
	}

	#holdConversation(_snapshot: unknown): () => void {
		return () => undefined;
	}

	#createCommandContext(): { branch(id: string): Promise<void>; navigateTree(id: string): Promise<void> } {
		this.sessionManager.resetLeaf();
		return {
			branch: async entryId => this.branch(entryId),
			navigateTree: async targetId => this.navigateTree(targetId),
		};
	}

	#jumpBack(entryId: string): void {
		this.sessionManager.branch(entryId);
	}

	#rewindQuietly(): void {
		this.sessionManager?.branchWithSummary(null, "");
	}

	#reanswer(parentId: string | null): void {
		this.sessionManager.appendMessageToBranch({ role: "toolResult" }, parentId, { preserveActiveLeaf: false });
	}

	#appendWith(parentId: string | null, options: { preserveActiveLeaf?: boolean }): void {
		this.sessionManager.appendMessageToBranch({ role: "toolResult" }, parentId, options);
	}

	#jumpThroughAlias(entryId: string): void {
		const sm = this.sessionManager;
		sm.branch(entryId);
	}
}

export function resetOutsideTheClass(sessionManager: SessionManager): void {
	sessionManager.resetLeaf();
}
