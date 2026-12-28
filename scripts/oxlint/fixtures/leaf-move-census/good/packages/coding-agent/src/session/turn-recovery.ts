import type { SessionJournalView, SessionManager } from "./session-manager";

interface AssistantMessage {
	role: "assistant";
}

interface RecoveryHost {
	sessionManager: SessionJournalView;
	discardAssistantTurn?: (message: AssistantMessage) => void;
	dropPersistedAssistantTurn?: (message: AssistantMessage) => Promise<void>;
	dropPersistedAssistantTurnDurably?: (message: AssistantMessage) => Promise<void>;
	withBashBranchTransition(operation: () => void): void;
}

// Each member that moves the active leaf is in the census, and moves it through the writer field `#leafWriter`; the
// public members that only call them are not movers.
export class TurnRecovery {
	readonly #host: RecoveryHost;
	readonly #leafWriter: SessionManager;

	constructor(host: RecoveryHost, leafWriter: SessionManager) {
		this.#host = host;
		this.#leafWriter = leafWriter;
	}

	#branchPastAssistantTurn(parentId: string | null): void {
		this.#host.withBashBranchTransition(() => {
			if (parentId === null) this.#leafWriter.resetLeaf();
			else this.#leafWriter.branch(parentId);
		});
	}

	#discardAssistantTurn(_message: AssistantMessage): string | undefined {
		this.#leafWriter.appendEntryCopies([]);
		return undefined;
	}

	discardAssistantTurn(message: AssistantMessage): void {
		this.#discardAssistantTurn(message);
	}

	async dropPersistedAssistantTurn(message: AssistantMessage): Promise<void> {
		this.discardAssistantTurn(message);
	}

	async dropPersistedAssistantTurnDurably(_message: AssistantMessage): Promise<void> {
		await this.#leafWriter.discardEntryDurably("reply", []);
	}

	#restoreFailedAssistantTurn(): void {
		this.#leafWriter.appendEntryCopies([]);
	}

	async #dropRefusedTurn(entryId: string): Promise<void> {
		await this.#leafWriter.discardEntryDurably(entryId, [], { recordErrorMessage: false });
	}

	#stripForToolReplay(anchorId: string): void {
		this.#host.withBashBranchTransition(() => {
			this.#leafWriter.branch(anchorId);
		});
	}

	#discardAcceptedTerminalEmptyStop(parentId: string | null): void {
		this.#host.withBashBranchTransition(() => {
			if (parentId === null) this.#leafWriter.resetLeaf();
			else this.#leafWriter.branch(parentId);
		});
	}
}
