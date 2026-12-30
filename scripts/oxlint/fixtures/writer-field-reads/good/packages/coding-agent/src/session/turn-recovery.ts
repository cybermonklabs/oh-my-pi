import type { SessionJournalView, SessionManager } from "./session-manager";

interface RecoveryHost {
	sessionManager: SessionJournalView;
	withBashBranchTransition(operation: () => void): void;
}

// Each read of `#leafWriter` is in a listed mover, as the object of a call, directly or in a callback the host runs at
// once.
export class TurnRecovery {
	readonly #host: RecoveryHost;
	readonly #leafWriter: SessionManager;

	constructor(host: RecoveryHost, _options: object, leafWriter: SessionManager) {
		this.#host = host;
		this.#leafWriter = leafWriter;
	}

	async dropPersistedAssistantTurnDurably(entryId: string, kept: unknown[]): Promise<void> {
		await this.#leafWriter.discardEntryDurably(entryId, kept);
	}

	#restoreFailedAssistantTurn(entry: object): void {
		this.#leafWriter.appendEntryCopies([entry]);
	}

	#discardAcceptedTerminalEmptyStop(parentId: string | null): void {
		this.#host.withBashBranchTransition(() => {
			if (parentId === null) {
				this.#leafWriter.resetLeaf();
			} else {
				this.#leafWriter.branch(parentId);
			}
		});
	}

	#discardAssistantTurn(kept: unknown[]): void {
		if (kept.length > 0) this.#leafWriter.appendEntryCopies(kept);
	}

	#branchPastAssistantTurn(parentId: string | null): void {
		this.#host.withBashBranchTransition(() => {
			if (parentId === null) {
				this.#leafWriter.resetLeaf();
			} else {
				this.#leafWriter.branch(parentId);
			}
		});
	}

	async #dropRefusedTurn(entryId: string, kept: unknown[]): Promise<void> {
		await this.#leafWriter.discardEntryDurably(entryId, kept, { recordErrorMessage: false });
	}

	#stripForToolReplay(anchorId: string): void {
		this.#host.withBashBranchTransition(() => {
			this.#leafWriter.branch(anchorId);
		});
	}
}
