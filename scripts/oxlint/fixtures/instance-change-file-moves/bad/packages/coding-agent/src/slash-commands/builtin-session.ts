import type { SessionManager } from "../session/session-manager";

// The listed keep, dropSession, has no call left here; a new session from a command is no keep.
export async function restartSession(runtime: { sessionManager: SessionManager }): Promise<void> {
	await runtime.sessionManager.newSession();
}
