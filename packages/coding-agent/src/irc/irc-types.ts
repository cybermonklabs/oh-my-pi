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
	 * One leg of an `all` broadcast. A broadcast goes only to the agents that run a
	 * turn when it is sent, and it starts no turn: it wakes no idle agent and
	 * revives no parked or killed one. Like relays, broadcasts never draw an
	 * automatic wake-turn reply.
	 */
	broadcast?: boolean;
	/**
	 * Interim acknowledgement or progress on something the recipient asked
	 * (`agent://<id>?progress`): it neither answers that request nor asks one,
	 * so the recipient's `wait` keeps waiting for the actual reply.
	 */
	progress?: boolean;
	/**
	 * Delivered again by the bus after a model cooldown: the recipient took it during the cooldown, and the run that
	 * took it ended before any request, so no turn answered it (see `IrcBusApi.holdUntil`).
	 */
	resent?: boolean;
}

/**
 * Why a broadcast leg reached nobody: its recipient stopped running after the broadcast chose it. It parked or began
 * to park (`parked`), it was killed (`stopped`), or its registry record is gone (`removed`). A broadcast starts no
 * agent, so the leg is not delivered and the agent is not revived.
 */
export type BroadcastStopReason = "parked" | "stopped" | "removed";

/**
 * What a recipient session did with a message: queued it for its running turn (`injected`), woke for it (`woken`), or
 * refused a broadcast leg because its agent stopped running (`stopped`).
 */
export type IrcSessionDelivery = "injected" | "woken" | "stopped";

/** Delivery outcome for one peer recipient. */
export interface IrcDeliveryReceipt {
	to: string;
	outcome: "injected" | "woken" | "revived" | "failed";
	error?: string;
	/**
	 * Set on a `failed` broadcast leg whose recipient stopped running before the leg reached it, for this reason. The
	 * broadcast left that peer out; it is not a failure of the send.
	 */
	stopReason?: BroadcastStopReason;
}

/**
 * Sender of a message the operator typed to an agent (Agent Hub chat, collab chat, RPC `steer_subagent`). Agent ids
 * are `A-Za-z0-9_-` (and `.`-joined), so this never names an agent.
 */
export const OPERATOR_SENDER_ID = "@user";

/** Status ordering for peer rosters in child prompts. */
export const LIST_STATUS_ORDER: Record<string, number> = { running: 0, idle: 1, parked: 2 };
