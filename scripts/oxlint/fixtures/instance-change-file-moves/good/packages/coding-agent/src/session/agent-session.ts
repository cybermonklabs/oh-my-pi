import type { SessionManager } from "./session-manager";

// Each file change is in a transition that begins an instance change, or is the listed whole-session fork.
export class AgentSession {
	readonly #sessionManager: SessionManager;

	constructor(readonly sessionManager: SessionManager) {
		this.#sessionManager = sessionManager;
	}

	#beginInstanceChange(): void {}

	async #newSession(previous: string | undefined): Promise<void> {
		this.#beginInstanceChange();
		if (previous) await this.sessionManager.dropSession(previous);
		await this.sessionManager.newSession();
	}

	async #switchSession(path: string): Promise<void> {
		await this.#sessionManager?.setSessionFile(path);
		this.#beginInstanceChange();
	}

	async #branchIntoNewSession(leafId: string): Promise<void> {
		this.#beginInstanceChange();
		const branch = async () => this.sessionManager!.createBranchedSession(leafId);
		await branch();
	}

	async #fork(): Promise<void> {
		await this.sessionManager.fork();
	}

	// Calls on a receiver named otherwise are not a session manager's.
	async switchBack(session: { fork(): Promise<void> }): Promise<void> {
		await session.fork();
	}
}
