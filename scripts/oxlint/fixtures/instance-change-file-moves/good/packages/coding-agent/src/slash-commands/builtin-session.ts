import type { SessionManager } from "../session/session-manager";

// The listed keep: /session delete ends the file, and the session goes on in memory.
export async function deleteSession(runtime: { sessionManager: SessionManager }, file: string): Promise<void> {
	await runtime.sessionManager.dropSession(file);
}
