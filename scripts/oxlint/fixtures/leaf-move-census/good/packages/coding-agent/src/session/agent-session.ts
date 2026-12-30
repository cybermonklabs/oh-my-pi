import type { SessionJournalView, SessionManager } from "./session-manager";
import { TurnRecovery } from "./turn-recovery";

interface AssistantMessage {
	role: "assistant";
}

interface BashRunner {
	withBranchTransition(operation: () => void): void;
}

// Each member that moves the active leaf is in the census, and each delegate still hands its movers on. The moves go
// through the writer field `#journal`; the view `sessionManager` moves nothing.
export class AgentSession {
	readonly #recovery: TurnRecovery;
	readonly #journal: SessionManager;
	readonly #bash: BashRunner;
	readonly #writeJournals = new Map<string, WeakRef<WriteJournal>>();

	constructor(
		readonly sessionManager: SessionJournalView,
		journal: SessionManager,
		bash: BashRunner,
	) {
		this.#journal = journal;
		this.#bash = bash;
		this.#recovery = new TurnRecovery(
			{
				sessionManager,
				discardAssistantTurn: (message: AssistantMessage) => this.#recovery.discardAssistantTurn(message),
				dropPersistedAssistantTurn: (message: AssistantMessage) =>
					this.#recovery.dropPersistedAssistantTurn(message),
				dropPersistedAssistantTurnDurably: (message: AssistantMessage) =>
					this.#recovery.dropPersistedAssistantTurnDurably(message),
				withBashBranchTransition: operation => this.#bash.withBranchTransition(operation),
			},
			this.#journal,
		);
	}

	async #navigateTreeInScope(targetId: string | null, summary: string | undefined): Promise<void> {
		if (summary !== undefined) this.#journal.branchWithSummary(targetId, summary);
		else if (targetId === null) this.#journal.resetLeaf();
		else this.#journal.branch(targetId);
		this.#journal.appendMessageToBranch({ role: "toolResult" }, targetId, { preserveActiveLeaf: false });
	}

	navigateTree(targetId: string): Promise<void> {
		return this.#navigateTreeInScope(targetId, undefined);
	}

	async #applyRewind(checkpointId: string | null, report: string): Promise<void> {
		this.#bash.withBranchTransition(() => {
			this.#journal.branchWithSummary(checkpointId, report);
		});
		this.#appendRetainedMessage({ role: "assistant" });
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

	async #fork(): Promise<void> {
		await this.#journal.fork();
	}

	#persistRebuiltEvalStateContext(persistedId: string | undefined): void {
		if (persistedId) this.#journal.branch(persistedId);
	}

	#putBackConversation(snapshot: unknown): void {
		this.#journal.restoreState(snapshot);
	}

	async rollBackMove(snapshot: unknown): Promise<void> {
		await this.#journal.rollbackMove(snapshot);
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

	// No leaf move: `branch` is a move only on a writer field, so this write journal's `branch` is no move.
	#messageWriteOrigin(): WriteJournal["branch"] {
		let journal = this.#writeJournals.get("key")?.deref();
		if (!journal) {
			journal = {};
			this.#writeJournals.set("key", new WeakRef(journal));
		}
		if (journal.branch?.version !== 1) journal.branch = { version: 1 };
		return journal.branch;
	}

	// No leaf move: the shell's own `branch`.
	#shellBranch(shell: { branch(): void }): void {
		shell.branch();
	}
}

interface WriteJournal {
	branch?: { version: number };
}

// A helper whose parameter `journal` is a part of the session manager: it reads the leaf only.
export function leafOf(journal: Pick<SessionManager, "branch" | "getLeafId">): string | null {
	return journal.getLeafId();
}

// The version of the branch an origin was written on: a property, not a call.
export function branchVersion(origin: { branch: { version: number } }): number {
	return origin.branch.version;
}
