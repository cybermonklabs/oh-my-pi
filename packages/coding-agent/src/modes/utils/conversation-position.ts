import type { SessionManager } from "../../session/session-manager";

/** The session, leaf and branch cutoff when input was submitted. */
export interface ConversationPosition {
	sessionId: string;
	leafId: string | null;
	branchCutoff: number;
}

export function conversationPosition(
	sessionManager: Pick<SessionManager, "getSessionId" | "getLeafId">,
	branchCutoff: number,
): ConversationPosition {
	return { sessionId: sessionManager.getSessionId(), leafId: sessionManager.getLeafId(), branchCutoff };
}

/**
 * Whether the session still holds the conversation at `position`, continued from that point. A session
 * switch or tree navigation, both of which may reuse the same `AgentSession`, fails it.
 */
export function continuesConversation(
	sessionManager: Pick<SessionManager, "getSessionId" | "getBranch">,
	position: ConversationPosition,
): boolean {
	if (sessionManager.getSessionId() !== position.sessionId) return false;
	const { leafId } = position;
	return leafId === null || sessionManager.getBranch().some(entry => entry.id === leafId);
}
