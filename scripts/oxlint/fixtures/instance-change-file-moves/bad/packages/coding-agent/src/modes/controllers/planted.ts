import type { SessionManager } from "../../session/session-manager";

// File changes outside a transition: an entry only the session manager declares, on any receiver, called by name or
// by a literal key, or taken off it.
export class PlantedController {
	constructor(readonly ctx: { sessionManager: SessionManager }) {}

	branchHere(leafId: string, jobManager: SessionManager): void {
		this.ctx.sessionManager.createBranchedSession(leafId);
		void jobManager["persistCopy"]();
	}

	restart(journal: SessionManager): Promise<void> {
		const drop = journal.dropSession.bind(journal);
		void drop("old");
		// A shared entry off a name that is no writer field and no manager's name: check:types holds this one.
		return journal.newSession();
	}
}
