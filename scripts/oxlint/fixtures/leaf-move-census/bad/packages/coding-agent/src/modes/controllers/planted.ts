import type { SessionManager } from "../../session/session-manager";

// Leaf moves made around AgentSession, on any receiver: the names of MANAGER_ONLY are the session manager's alone.
export class PlantedController {
	constructor(readonly ctx: { sessionManager: SessionManager }) {}

	jump(entryId: string, parentId: string | null): void {
		// `branch` is a move on a writer field or a receiver named as a session manager: AgentSession declares it too.
		this.ctx.sessionManager.branch(entryId);
		this.ctx.sessionManager.appendMessageToBranch({ role: "user" }, parentId, { preserveActiveLeaf: false });
	}

	appendThrough(destination: { manager: SessionManager; parentId: string | null }): void {
		const journal = destination.manager;
		destination.parentId = journal.appendMessageToBranch({ role: "user" }, destination.parentId, {
			preserveActiveLeaf: false,
		});
	}

	jumpThrough(history: SessionManager): void {
		history.resetLeaf();
		const rewind = history.branchWithSummary.bind(history);
		rewind(null, "");
	}
}
