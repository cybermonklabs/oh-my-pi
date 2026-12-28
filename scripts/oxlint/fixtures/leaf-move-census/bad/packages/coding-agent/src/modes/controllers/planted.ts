import type { SessionManager } from "../../session/session-manager";

// Leaf moves made around AgentSession, through a nested session-manager receiver.
export class PlantedController {
	constructor(readonly ctx: { sessionManager: SessionManager }) {}

	jump(entryId: string, parentId: string | null): void {
		this.ctx.sessionManager.branch(entryId);
		this.ctx.sessionManager.appendMessageToBranch({ role: "user" }, parentId, { preserveActiveLeaf: false });
	}
}
