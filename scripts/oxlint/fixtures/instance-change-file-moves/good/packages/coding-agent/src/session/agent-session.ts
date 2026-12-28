import type { SessionJournalView, SessionManager } from "./session-manager";

// Each file change is in a transition that begins an instance change, or is a listed keep (the whole-session fork,
// the /session delete). The changes go through the writer field `#journal`; the view `sessionManager` makes none.
export class AgentSession {
	readonly #journal: SessionManager;

	constructor(
		readonly sessionManager: SessionJournalView,
		journal: SessionManager,
	) {
		this.#journal = journal;
	}

	#beginInstanceChange(): void {}

	async #newSession(previous: string | undefined): Promise<void> {
		this.#beginInstanceChange();
		if (previous) await this.#journal.dropSession(previous);
		await this.#journal.newSession();
	}

	async #switchSession(path: string): Promise<void> {
		await this.#journal?.setSessionFile(path);
		this.#beginInstanceChange();
	}

	async #branchIntoNewSession(leafId: string): Promise<void> {
		this.#beginInstanceChange();
		this.#journal!.createBranchedSession(leafId);
	}

	async #fork(): Promise<void> {
		await this.#journal.fork();
	}

	async dropActiveSession(): Promise<void> {
		const file = this.sessionManager.getSessionFile();
		if (file !== undefined) await this.#journal.dropSession(file);
	}

	// Calls on a receiver that is no writer field: a session's own `fork`.
	async switchBack(session: { fork(): Promise<void> }): Promise<void> {
		await session.fork();
	}
}
