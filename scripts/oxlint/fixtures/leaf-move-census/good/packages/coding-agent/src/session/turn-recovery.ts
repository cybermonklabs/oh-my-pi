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

interface JournalGuard {
	owns(): boolean;
}

// Each member of the journal that moves the active leaf is in the census, and moves it through the writer field
// `#leafWriter`.
export class RecoveryJournal {
	readonly #host: RecoveryHost;
	readonly #leafWriter: SessionManager;

	constructor(host: RecoveryHost, leafWriter: SessionManager) {
		this.#host = host;
		this.#leafWriter = leafWriter;
	}

	appendTurnAt(guard: JournalGuard, parentId: string): boolean {
		if (!guard.owns()) return false;
		this.#moveLeaf(parentId);
		this.#leafWriter.appendEntryCopies([]);
		return true;
	}

	appendEntryCopies(guard: JournalGuard, entries: never[]): boolean {
		if (!guard.owns()) return false;
		this.#leafWriter.appendEntryCopies(entries);
		return true;
	}

	moveLeaf(guard: JournalGuard, parentId: string | null): boolean {
		if (!guard.owns()) return false;
		this.#moveLeaf(parentId);
		this.#leafWriter.appendEntryCopies([]);
		return true;
	}

	#moveLeaf(parentId: string | null): void {
		this.#host.withBashBranchTransition(() => {
			if (parentId === null) this.#leafWriter.resetLeaf();
			else this.#leafWriter.branch(parentId);
		});
	}

	discardTurn(guard: JournalGuard, entryId: string, durably: boolean): void {
		if (!guard.owns()) return;
		if (durably) void this.#leafWriter.discardEntryDurably(entryId, []);
		else this.#leafWriter.appendEntryCopies([]);
	}
}

// Each member of the recovery that moves the active leaf is in the census: through the journal's `appendEntryCopies`
// (read as a move), or as a delegate of the journal's movers. The public members that only call them are not movers.
export class TurnRecovery {
	readonly #journal: RecoveryJournal;
	readonly #guard: JournalGuard = { owns: () => true };

	constructor(host: RecoveryHost, leafWriter: SessionManager) {
		this.#journal = new RecoveryJournal(host, leafWriter);
	}

	#discardAssistantTurn(_message: AssistantMessage): string | undefined {
		this.#journal.discardTurn(this.#guard, "reply", false);
		return undefined;
	}

	discardAssistantTurn(message: AssistantMessage): void {
		this.#discardAssistantTurn(message);
	}

	async dropPersistedAssistantTurn(message: AssistantMessage): Promise<void> {
		this.discardAssistantTurn(message);
	}

	async dropPersistedAssistantTurnDurably(_message: AssistantMessage): Promise<void> {
		this.#journal.discardTurn(this.#guard, "reply", true);
	}

	#restoreFailedAssistantTurn(): void {
		this.#journal.appendEntryCopies(this.#guard, []);
	}

	async #dropRefusedTurn(entryId: string): Promise<void> {
		this.#journal.discardTurn(this.#guard, entryId, true);
	}

	#stripForToolReplay(anchorId: string): void {
		this.#journal.moveLeaf(this.#guard, anchorId);
	}

	#discardAcceptedTerminalEmptyStop(parentId: string | null): void {
		this.#journal.moveLeaf(this.#guard, parentId);
	}
}
