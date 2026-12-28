import type { SessionManager } from "../../session/session-manager";

// File changes outside a transition: through receivers named for a session manager or any manager, through a name
// declared a session manager, and through a member taken off one.
export class PlantedController {
	constructor(readonly ctx: { sessionManager: SessionManager }) {}

	branchHere(leafId: string, jobManager: SessionManager): void {
		this.ctx.sessionManager.createBranchedSession(leafId);
		void jobManager["persistCopy"]();
	}

	restart(journal: SessionManager): Promise<void> {
		const drop = journal.dropSession.bind(journal);
		void drop("old");
		return journal.newSession();
	}
}
