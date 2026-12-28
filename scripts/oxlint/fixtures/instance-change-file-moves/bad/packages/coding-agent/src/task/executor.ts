import type { SessionManager } from "../session/session-manager";

// A second call at the listed keep, which counts one.
export async function dropUnreadyFork(manager: SessionManager, file: string, other: string): Promise<void> {
	await manager.dropSession(file);
	await manager.dropSession(other);
}
