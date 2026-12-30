import type { SessionManager } from "./session/session-manager";

// One call at the listed keep, which counts two.
export async function claimStartupSession(manager: SessionManager): Promise<void> {
	await manager.claimOpenedSession();
}
