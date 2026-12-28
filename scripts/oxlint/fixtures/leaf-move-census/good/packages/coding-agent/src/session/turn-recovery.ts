import type { SessionManager } from "./session-manager";

interface AssistantMessage {
	role: "assistant";
}

interface RecoveryHost {
	sessionManager: SessionManager;
	discardAssistantTurn?: (message: AssistantMessage) => void;
	dropPersistedAssistantTurn?: (message: AssistantMessage) => Promise<void>;
	dropPersistedAssistantTurnDurably?: (message: AssistantMessage) => Promise<void>;
}

// Each member that moves the active leaf is in the census; the public members that only call them are not movers.
export class TurnRecovery {
	readonly #host: RecoveryHost;

	constructor(host: RecoveryHost) {
		this.#host = host;
	}

	#branchPastAssistantTurn(parentId: string | null): void {
		if (parentId === null) this.#host.sessionManager.resetLeaf();
		else this.#host.sessionManager.branch(parentId);
	}

	#discardAssistantTurn(_message: AssistantMessage): string | undefined {
		this.#host.sessionManager.appendEntryCopies([]);
		return undefined;
	}

	discardAssistantTurn(message: AssistantMessage): void {
		this.#discardAssistantTurn(message);
	}

	async dropPersistedAssistantTurn(message: AssistantMessage): Promise<void> {
		this.discardAssistantTurn(message);
	}

	async dropPersistedAssistantTurnDurably(_message: AssistantMessage): Promise<void> {
		await this.#host.sessionManager.discardEntryDurably("reply", []);
	}

	#restoreFailedAssistantTurn(): void {
		this.#host.sessionManager.appendEntryCopies([]);
	}

	async #dropRefusedTurn(entryId: string): Promise<void> {
		await this.#host.sessionManager.discardEntryDurably(entryId, [], { recordErrorMessage: false });
	}

	#stripForToolReplay(anchorId: string): void {
		this.#host.sessionManager.branch(anchorId);
	}

	#discardAcceptedTerminalEmptyStop(parentId: string | null): void {
		if (parentId === null) this.#host.sessionManager.resetLeaf();
		else this.#host.sessionManager.branch(parentId);
	}
}
