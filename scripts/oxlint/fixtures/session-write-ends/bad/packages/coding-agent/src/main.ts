import type { SessionManager } from "./session/session-manager";

// The manager a live session is claimed for ends its writes.
export async function claimOpenedSession(manager: SessionManager): Promise<SessionManager> {
	manager.releaseRetainedEntries();
	return manager;
}

// Endings the rule reads: on a name declared with the full type, on a session manager's name, and one taken.
export function endings(journal: SessionManager, config: { sessionManager: { seal(): void } }, other: unknown): void {
	journal.seal();
	config.sessionManager.seal();
	const release = (other as SessionManager).releaseRetainedEntries;
	release();
}

// A `seal` of another class's object is its own.
export function sealBlock(block: { seal(): void }): void {
	block.seal();
}
