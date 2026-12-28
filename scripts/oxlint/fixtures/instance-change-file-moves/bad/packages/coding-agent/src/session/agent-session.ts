import type { SessionManager } from "./session-manager";

// The listed keep "#fork fork" has no call left here: it is reported at line 1.
export class AgentSession {
	readonly #sessionManager: SessionManager;

	constructor(readonly sessionManager: SessionManager) {
		this.#sessionManager = sessionManager;
	}

	#beginInstanceChange(): void {}

	async #newSession(): Promise<void> {
		await this.sessionManager.newSession();
	}

	async #switchSession(path: string): Promise<void> {
		this.#beginInstanceChange();
		await this.#sessionManager.setSessionFile(path);
	}

	async #reloadFrom(path: string, previous: string): Promise<void> {
		await this.sessionManager?.setSessionFile(path);
		await this.#sessionManager!.dropSession(previous);
	}
}

export async function forkOutsideTheClass(manager: SessionManager): Promise<void> {
	await manager.fork();
}
