import type { SessionManager } from "./session/session-manager";

// Startup claims the session it opened: the claim takes in what another writer wrote, so a call of it is no entry's.
export async function claimStartupSession(manager: SessionManager, again: boolean): Promise<void> {
	await manager.claimOpenedSession();
	if (again) await manager.claimOpenedSession();
}
