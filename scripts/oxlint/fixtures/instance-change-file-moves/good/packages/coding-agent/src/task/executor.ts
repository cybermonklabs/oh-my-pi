import type { SessionManager } from "../session/session-manager";

// The listed keep: the file of a subagent fork that never became ready.
export async function dropUnreadyFork(manager: SessionManager, file: string | undefined): Promise<void> {
	if (file) await manager.dropSession(file);
}
