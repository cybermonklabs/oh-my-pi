import type { SessionManager } from "../../session/session-manager";

// Leaf moves made around AgentSession: through a nested session-manager receiver, then through the session manager
// under other local names and a name declared one.
export class PlantedController {
	constructor(readonly ctx: { sessionManager: SessionManager }) {}

	jump(entryId: string, parentId: string | null): void {
		this.ctx.sessionManager.branch(entryId);
		this.ctx.sessionManager.appendMessageToBranch({ role: "user" }, parentId, { preserveActiveLeaf: false });
	}

	appendThrough(destination: { manager: SessionManager; parentId: string | null }): void {
		const journal = destination.manager;
		destination.parentId = journal.appendMessageToBranch({ role: "user" }, destination.parentId, {
			preserveActiveLeaf: false,
		});
	}

	jumpThrough(entryId: string, history: SessionManager): void {
		const sm = this.ctx.sessionManager;
		sm.branch(entryId);
		void history.fork();
	}
}
