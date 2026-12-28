import { SessionManager } from "../session/session-manager";

// Neither is a running session's file change: a session's own fork, and a static member's manager of its own.
export async function forkAndOpen(session: { fork(): Promise<void> }): Promise<SessionManager> {
	await session.fork();
	return SessionManager.create();
}
