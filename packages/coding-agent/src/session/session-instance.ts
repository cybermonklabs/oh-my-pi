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

/**
 * What a recipient session did with a message: queued it into a turn, woke for it, refused it as addressed to
 * another instance, refused a broadcast leg because its agent stopped running (`"stopped"`: killed, parked, or no
 * longer registered), since a broadcast starts no agent, or refused it with the reason it admits no message at all
 * ({@link IrcSessionRefusal}).
 */
export type IrcSessionDelivery = "injected" | "woken" | "refused" | "stopped" | IrcSessionRefusal;

/**
 * A refusal that names why the recipient admits nothing now, as its sender reads it: a pending transition, or a
 * `/clear` that could not write its reset boundary. The conversation the message was addressed to is still the
 * one the session runs, so the sender must not be told another session holds the name.
 */
export interface IrcSessionRefusal {
	readonly refused: string;
}

/**
 * What a recipient session did with a held write (`holdIrcMessages`): `held`, its records on disk; `refused`, the
 * session runs another conversation than the one the write was sent to; `{ failed }`, it did not keep the message, for
 * the reason the sender reads (a transition in progress, a `/clear` that could not write its boundary, a write a stop
 * discarded before it reached the transcript).
 */
export type IrcHoldOutcome = "held" | "refused" | { failed: string };
