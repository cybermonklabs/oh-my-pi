import type { SessionJournalView, SessionManager } from "./session-manager";

interface RecoveryHost {
	sessionManager: SessionJournalView;
	withBashBranchTransition(operation: () => void): void;
}

// A listed callback site whose callback no longer reads the field, and a read in a member WRITER_READS does not list.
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
		this.#leafWriter.branch(anchorId);
	}

	#jumpTo(entryId: string): void {
		this.#leafWriter.branch(entryId);
	}
}
