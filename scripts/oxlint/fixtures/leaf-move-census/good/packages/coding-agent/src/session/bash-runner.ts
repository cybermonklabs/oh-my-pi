import type { SessionJournalView, SessionManager } from "./session-manager";

// No leaf move: a write to the branch the command started on, the active leaf kept, under any name of the manager.
export function appendToStartBranch(destination: { manager: SessionManager; parentId: string | null }): void {
	destination.parentId = destination.manager.appendMessageToBranch({ role: "bashExecution" }, destination.parentId);
	const journal = destination.manager;
	destination.parentId = journal.appendMessageToBranch({ role: "bashExecution" }, destination.parentId);
}

// No leaf move: a read of the branch through the view.
export function startLeaf(view: SessionJournalView): string | null {
	return view.getLeafId();
}
