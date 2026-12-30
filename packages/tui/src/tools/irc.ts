/** Peer-message types and roster constants shared by messaging, `wait`, and child prompts. */

/** Maximum live peer rows embedded in child prompts. */
export const DEFAULT_PEER_ROSTER_LIMIT = 32;

/**
 * A conversation's session as a message names it: its session id, its title when it has one, and the entry the
 * conversation was at when the message was sent, when the session had one.
 */
export interface IrcSessionName {
	sessionId: string;
	title?: string;
	/**
	 * Id of the sender session's leaf entry as the send started: where in the conversation the message asked. A
	 * report for it is that conversation's only while the conversation's branch still holds the turn that asked.
	 */
	entryId?: string;
	/**
	 * The sender session's leaf was at the root as the send started (no entry yet, or a leaf reset to the root, as
	 * `resetLeaf` does, before the next entry): the message asked from before any entry of its branch, a place every
	 * branch of that conversation holds. Never set with {@link entryId}. A name with neither does not say where the
	 * message asked (the sender's leaf could not be read).
	 */
	beforeFirstEntry?: true;
}

/** Serializable peer message retained in coordination result snapshots. */
export interface IrcMessage {
	id: string;
	/** Sender agent id. */
	from: string;
	/** Recipient agent id (resolved; "all" is expanded by the tool, not stored). */
	to: string;
	body: string;
	ts: number;
	/** Message id being answered. */
	replyTo?: string;
	/**
	 * Automated wake-turn relay of a woken subagent's stop output (task executor
	 * `relayWakeTurnOutput`). Relays are answers, never wake sources: the
	 * recipient's own wake-turn relay must skip them or two idle peers
	 * ping-pong forever.
	 */
	wakeRelay?: boolean;
	/**
	 * On a wake-turn relay ({@link wakeRelay}) whose turn ended on a model-route stop: that stop's reason, as the
	 * subagent's session recorded it for the turn's own run. The relay answers the waking message ({@link replyTo})
	 * with no answer of the turn: a stop sends no request, so the turn wrote nothing, and no earlier run's text
	 * stands in for it.
	 */
	routeStop?: string;
	/**
	 * One leg of an `all` broadcast. Like relays, broadcasts never draw an
	 * automatic wake-turn reply: every woken idle peer would otherwise answer
	 * the broadcaster, mostly to say the message was not for it.
	 */
	broadcast?: boolean;
	/**
	 * Interim acknowledgement or progress on something the recipient asked
	 * (`agent://<id>?progress`): it neither answers that request nor asks one,
	 * so the recipient's `wait` keeps waiting for the actual reply.
	 */
	progress?: boolean;
	/**
	 * Session-instance id of the sender's conversation, taken from the sender's own session where the send
	 * started (coding-agent `session/session-instance.ts`). A wake-turn relay answering this message goes to
	 * it, never to whoever holds the sender's name later.
	 */
	fromInstance?: string;
	/**
	 * Whether {@link fromInstance} was not stamped where the send started, but read by the bus from whatever held
	 * the sender's name as the message entered it. Such an instance names no conversation for sure: a report owed
	 * to the sender's conversation never counts it as the one that asked.
	 */
	fromInstanceGuessed?: boolean;
	/**
	 * The sender's conversation as its own session named it where the send started, with {@link fromInstance}:
	 * its session id, and its title when it has one. A report for that conversation that can no longer reach
	 * it names the conversation by these.
	 */
	fromSession?: IrcSessionName;
	/**
	 * Session-instance id the recipient's name resolved to where the send started. Only an endpoint whose
	 * own id is this one admits the message; undefined only when the name had no holder yet, and then the
	 * name decides.
	 */
	toInstance?: string;
}

/** Delivery outcome for one peer recipient. */
export interface IrcDeliveryReceipt {
	to: string;
	/**
	 * `held`: the recipient holds earlier messages it took but could not answer (its model route is cooling down),
	 * and this one goes to it after them, once that ends.
	 */
	outcome: "injected" | "woken" | "revived" | "held" | "failed";
	error?: string;
	/**
	 * With `failed`: the recipient's session did not take the message, but the bus kept it in the recipient's mailbox,
	 * and the recipient's next `wait` or inbox read returns it. A sender that must not hand the same content over twice
	 * counts it as on its way, not as lost.
	 */
	kept?: true;
	/** With `held`: when the recipient's route stop ends (epoch ms) and its held messages go out. */
	heldUntil?: number;
}
/** Status ordering for peer rosters in child prompts. */
export const LIST_STATUS_ORDER: Record<string, number> = { running: 0, idle: 1, parked: 2 };
