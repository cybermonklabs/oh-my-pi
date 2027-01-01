/** Peer-message types and roster constants shared by messaging, `wait`, and child prompts. */

/** Maximum live peer rows embedded in child prompts. */
export const DEFAULT_PEER_ROSTER_LIMIT = 32;

/** Serializable peer message retained in coordination result snapshots. */
export interface IrcMessage {
	id: string;
	/** Sender agent id. */
	from: string;
	/** Display name of a sender in another omp instance (its session title, see `AgentMesh.label`); replies still go to `from`. */
	fromLabel?: string;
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
	 * The address (`AgentRef.address`) of the agent the sender resolved `to` to: only that agent takes the message, at
	 * every point a message reaches an agent (see {@link isAddressedTo}). Unset: whichever agent holds `to`.
	 */
	toAddress?: number;
	/** The sender's address when it sent: an automatic answer to this message goes to that agent alone. */
	fromAddress?: number;
	/**
	 * Sent by another omp instance over the mesh: `from` is that instance's address (`<pid>` or `<pid>/<id>`), no agent
	 * of this process sent it, and an automatic answer goes back over the mesh alone.
	 */
	viaMesh?: boolean;
	/**
	 * Of a message over the mesh: the sender's address in its own instance, when it sent. An automatic answer goes to
	 * that agent alone (the far instance binds it, as `toAddress` there).
	 */
	peerFromAddress?: number;
	/** Of a message over the mesh: its id in the sender's instance, which an automatic answer names in `replyTo`. */
	peerMessageId?: string;
	/**
	 * Of a message over the mesh: the random token of the sender's instance, which an automatic answer names in
	 * `toInstance`. A later process can have the pid and the address the sender had; it has another token.
	 */
	peerFromInstance?: string;
	/**
	 * Of an answer to another instance's agent, bound to its address there (`toAddress`): the token of the instance that
	 * agent is in ({@link peerFromInstance} of the message answered). An instance takes it only when the token is its own.
	 */
	toInstance?: string;
}

/**
 * Whether `message` may reach the agent whose address is `address` (`AgentRef.address`; undefined for an agent the
 * registry does not hold): a message bound to no agent reaches whichever agent holds its `to`, a bound one only the
 * agent it is bound to. Every point that hands a message to an agent asks it of the agent that takes the message.
 */
export function isAddressedTo(message: Pick<IrcMessage, "toAddress">, address: number | undefined): boolean {
	return message.toAddress === undefined || message.toAddress === address;
}

/** Delivery outcome for one peer recipient. */
export interface IrcDeliveryReceipt {
	to: string;
	outcome: "injected" | "woken" | "revived" | "failed";
	error?: string;
}

/**
 * Sender of a message the operator typed to an agent (Agent Hub chat, collab chat, RPC `steer_subagent`). Agent ids
 * are `A-Za-z0-9_-` (and `.`-joined), so this never names an agent.
 */
export const OPERATOR_SENDER_ID = "@user";

/** Status ordering for peer rosters in child prompts. */
export const LIST_STATUS_ORDER: Record<string, number> = { running: 0, idle: 1, parked: 2 };
