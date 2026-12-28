import type { SessionManager } from "./session-manager";

// No leaf move: a write to the branch the command started on, the active leaf kept.
export function appendToStartBranch(destination: { manager: SessionManager; parentId: string | null }): void {
	destination.parentId = destination.manager.appendMessageToBranch({ role: "bashExecution" }, destination.parentId);
}
