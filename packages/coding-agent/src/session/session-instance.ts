/**
 * Session-instance ids: the identity of one conversation endpoint, which IRC delivery addresses.
 *
 * A send records the recipient's id where it starts, and only an endpoint that still has that id
 * admits the message, so a message never reaches a newer holder of the recipient's name: another
 * tree's agent, a re-spawn, or the same session object after `/new`. An id is never derived from a
 * name, a transcript path or a registry generation, and no value is minted twice.
 *
 * Distinct from `AgentSessionHandle.instanceKey`, which names the session OBJECT for thread
 * routing and never changes while that object lives.
 */

/** A new session-instance id. */
export function mintSessionInstanceId(): string {
	return crypto.randomUUID();
}

/** What a recipient session did with a message: queued it into a turn, woke for it, or refused it as addressed to another instance. */
export type IrcSessionDelivery = "injected" | "woken" | "refused";
