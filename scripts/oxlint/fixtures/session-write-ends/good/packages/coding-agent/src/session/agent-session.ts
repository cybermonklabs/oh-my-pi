import type { SessionJournalView, SessionManager } from "./session-manager";

// Disposal ends the session's writes through its full journal, in the listed members.
export class AgentSession {
	readonly sessionManager: SessionJournalView;
	readonly #journal: SessionManager;

	constructor(journal: SessionManager) {
		this.sessionManager = journal;
		this.#journal = journal;
	}

	async #doDispose(): Promise<void> {
		this.#journal.seal({ keepEntries: false });
		this.#releaseRetainedSessionMemory();
	}

	#releaseRetainedSessionMemory(): void {
		this.#journal.releaseRetainedEntries();
	}
}
