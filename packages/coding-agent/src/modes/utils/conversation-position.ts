import type { SessionManager } from "../../session/session-manager";

/**
 * The {@link SessionManager.historyFallbacks} reason of a position check's read of the entries before the cut, where the
 * manager does not hold the position's leaf.
 */
const POSITION_LEAF_NOT_HELD = "judge a conversation position whose leaf the held branch does not hold";

/** Where a conversation stood when input was submitted: its session and the branch leaf. */
export interface ConversationPosition {
	sessionId: string;
	leafId: string | null;
}

export function conversationPosition(
	sessionManager: Pick<SessionManager, "getSessionId" | "getLeafId">,
): ConversationPosition {
	return { sessionId: sessionManager.getSessionId(), leafId: sessionManager.getLeafId() };
}

/**
 * Whether the session still holds the conversation at `position`, continued from that point. A session
 * switch or tree navigation, both of which may reuse the same `AgentSession`, fails it. The walk reads the branch as far
 * back as the manager holds it (`SessionManager.getLoadedBranch`), which is the whole branch once the history is
 * loaded, and the parent its first entry names. An entry's parent lies before it in the file, so a leaf the manager
 * holds off that part is not on the branch. Of a session read from its newest compaction on, a leaf the manager does not
 * hold may lie before the cut: the answer is then a promise that reads the entries before the cut and judges the
 * position again on the session the manager holds after that read, and rejects where the read fails. Every other answer
 * is given at once, not as a promise, so a caller that decides queue placement in submission order decides it without
 * waiting.
 */
export function continuesConversation(
	sessionManager: Pick<
		SessionManager,
		"getSessionId" | "getLoadedBranch" | "hasLoadedEntry" | "isHistoryLoaded" | "loadHistory"
	>,
	position: ConversationPosition,
): boolean | Promise<boolean> {
	if (sessionManager.getSessionId() !== position.sessionId) return false;
	const { leafId } = position;
	if (leafId === null) return true;
	if (sessionManager.getLoadedBranch().some(entry => entry.id === leafId || entry.parentId === leafId)) return true;
	if (sessionManager.isHistoryLoaded() || sessionManager.hasLoadedEntry(leafId)) return false;
	return sessionManager
		.loadHistory(POSITION_LEAF_NOT_HELD)
		.then(() => continuesConversation(sessionManager, position));
}
