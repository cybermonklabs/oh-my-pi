import type { SessionManager } from "../../session/session-manager";

// File changes outside a transition, through receivers named for a session manager or any manager.
export class PlantedController {
	constructor(readonly ctx: { sessionManager: SessionManager }) {}

	branchHere(leafId: string, jobManager: SessionManager): void {
		this.ctx.sessionManager.createBranchedSession(leafId);
		void jobManager["persistCopy"]();
	}
}
