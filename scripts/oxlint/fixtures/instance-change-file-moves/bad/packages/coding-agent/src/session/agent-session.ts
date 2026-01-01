import type { SessionJournalView, SessionManager } from "./session-manager";

// The listed keep "#fork fork" has no call left here: it is reported at line 1.
export class AgentSession {
	readonly #journal: SessionManager;

	constructor(
		readonly sessionManager: SessionJournalView,
		journal: SessionManager,
	) {
		this.#journal = journal;
	}

	#beginInstanceChange(): void {}

	async #newSession(): Promise<void> {
		await this.#journal.newSession();
	}

	async #switchSession(path: string): Promise<void> {
		this.#beginInstanceChange();
		await this.#journal.setSessionFile(path);
	}

	async #reloadFrom(path: string, previous: string): Promise<void> {
		await this.#journal?.setSessionFile(path);
		await this.#journal!.dropSession(previous);
	}

	// The writer field under another local name: an entry only the session manager declares is its own on any
	// receiver, and a shared one is not (omp/writer-field-reads reports the alias).
	async #reloadThroughAlias(path: string): Promise<void> {
		const sm = this.#journal;
		await sm.setSessionFile(path);
		await sm.newSession();
	}

	// An entry taken off the writer field rather than called.
	#takeTheDrop(): (file: string) => Promise<void> {
		const { dropSession } = this.#journal;
		return dropSession;
	}

	async dropActiveSession(): Promise<void> {
		const file = this.sessionManager.getSessionFile();
		if (file !== undefined) await this.#journal.dropSession(file);
	}
}

export async function branchOutsideTheClass(manager: SessionManager, leafId: string): Promise<void> {
	await manager.createBranchedSession(leafId);
}
