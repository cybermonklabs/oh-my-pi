import type { SessionManager } from "./session/session-manager";

// The listed keep: startup claims the session it opened, before any session runs on it.
export async function claimStartupSession(manager: SessionManager, again: boolean): Promise<void> {
	await manager.claimOpenedSession();
	if (again) await manager.claimOpenedSession();
}
