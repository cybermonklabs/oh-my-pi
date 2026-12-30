import { SessionManager } from "./session-manager";

// The census's two members here, each keyed `AgentSession.#name`: the writer field that holds the full type, and the
// member that opens the outgoing journal's file. The rule test reads them again written TypeScript's `private name`.
export class AgentSession {
	readonly #journal: SessionManager;

	async #appendToOutgoingJournal(file: string): Promise<void> {
		await SessionManager.open(file);
	}

	async flush(file: string): Promise<void> {
		await this.#appendToOutgoingJournal(file);
	}
}
