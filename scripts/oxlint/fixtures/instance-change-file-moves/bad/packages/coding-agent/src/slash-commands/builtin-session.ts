import type { SessionManager } from "../session/session-manager";

// /session delete ends the file through the session (`dropActiveSession`): a command that drops it itself is no keep.
// A new session from a command on a receiver named for the session manager is a file change too, whatever its type.
export async function restartSession(runtime: { sessionManager: SessionManager }, file: string): Promise<void> {
	await runtime.sessionManager.dropSession(file);
	await runtime.sessionManager.newSession();
}
