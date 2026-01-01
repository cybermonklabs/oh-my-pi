/**
 * The conversation that makes a call, read from the calling session itself where the call starts: the origin of
 * what a message is "from". A registry lookup of the caller's name is no such evidence: another conversation can
 * take the name before it, during a progress callback or an await, or between two registry lookups of a worker
 * (each is a separate call to the main thread, which can register another holder in between).
 */
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { IrcSessionName } from "@oh-my-pi/pi-tui/tools/irc";
import type { RecordedAncestor } from "../registry/agent-registry";
import { type AgentSessionHandle, isLocalAgentSession } from "../session/agent-session-handle";
import { type PeerStateField, readSessionFields, type SessionMirrorState } from "../thread/session-mirror";
import type { IrcSend } from "./bus";

/**
 * The conversation that makes a call, as {@link callingConversation} read it where the call started. Its
 * conversation fields are undefined when the origin cannot tell the conversation: the call's tool session gives no
 * session handle, the handle cannot be read, or the session is in a transition to another conversation. That
 * caller is unknown, and a message from it draws no automatic answer and counts for every caller of its name.
 */
export interface CallingConversation {
	/** Session-instance id of the conversation (`AgentSession.instanceId`). */
	instanceId?: string;
	/** The session id and title of the conversation. */
	session?: IrcSessionName;
	/**
	 * The run of the calling session that makes the call (`IrcSend.run`): read only on the session's own thread,
	 * inside the call, apart from the conversation (a run belongs to the session object, whichever conversation it
	 * runs). A call made on another thread runs in no run of the session.
	 */
	run?: IrcSend["run"];
	/**
	 * The calling session's recorded ancestors, nearest first, each with the session instance it held when the
	 * session was spawned, read with the conversation: the agents that may take a failure notice of its message,
	 * each only while its name still delivers into that instance, and no other. Undefined with the conversation (an
	 * unknown caller), whose notice goes to no ancestor: none of the agents now in the registry is known to be one.
	 */
	ancestors?: readonly RecordedAncestor[];
}

/** The fields of the calling session that {@link callingConversation} reads together. */
const IDENTITY_FIELDS = [
	"instanceId",
	"sessionId",
	"instanceChanging",
	"lineage",
] as const satisfies readonly PeerStateField[];

/**
 * {@link CallingConversation} of the tool session `session`, read now from its own session handle and nothing
 * else (no registry lookup), in one read: call it where the call starts, before any callback or await.
 */
export function callingConversation(session: {
	getAgentSession?: () => AgentSessionHandle | undefined;
}): CallingConversation {
	const self = session.getAgentSession?.();
	if (!self) return {};
	const local = isLocalAgentSession(self) ? self : undefined;
	const run = local ? Agent.executingRunOrdinal(local.agent) : undefined;
	const stamp = local && run !== undefined ? { run: { sessionKey: local.instanceKey, run } } : {};
	let identity: Partial<SessionMirrorState>;
	let title: string | undefined;
	try {
		// A handle homed on another thread reads every field in one call there, so a change of conversation there
		// (a `/new`) cannot fall between two of them; one homed here reads them and its title in one step.
		identity = self.readFields?.(IDENTITY_FIELDS) ?? readSessionFields(self, IDENTITY_FIELDS);
		if (local) {
			// The title alone, with no cast to the manager's type: a session double may have no `getSessionName`.
			const manager: { getSessionName?: () => string | undefined } = local.sessionManager;
			title = manager.getSessionName?.()?.trim();
		}
	} catch {
		return stamp;
	}
	// In a transition the instance id is the one the transition would install, which no conversation holds yet.
	if (identity.instanceChanging) return stamp;
	// The ancestors the session recorded when it was spawned, in this same read: never resolved later by name, where
	// a conversation that took the sender's name, or an ancestor's, would answer for them.
	const { instanceId, sessionId, lineage } = identity;
	return {
		...(instanceId !== undefined ? { instanceId } : {}),
		...(sessionId ? { session: title ? { sessionId, title } : { sessionId } } : {}),
		...stamp,
		ancestors: lineage ?? [],
	};
}
