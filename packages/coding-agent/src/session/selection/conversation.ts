/**
 * The one path for an edit of the agent's conversation that keeps the session's selection (INFRA-3570 plan sections 2
 * and 4): a turn recovery's trim, a TTSR rewrite, a maintenance edit that keeps the compaction. Each replace moves the
 * conversation generation, so a selection prepared on the conversation before it prepares again.
 */
import type { Agent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";

export class ConversationEdits {
	readonly #agent: Agent;
	readonly #moved: () => void;

	/**
	 * @param agent The session's agent, whose message list the edits replace.
	 * @param moved Moves the commit point's conversation generation; called once per replace.
	 */
	constructor(agent: Agent, moved: () => void) {
		this.#agent = agent;
		this.#moved = moved;
	}

	/**
	 * Replace the agent's conversation with `next`, for `cause` (named in the debug log). While a transition holds the
	 * session's conversation, the agent holds the staged one, so the edit changes that one only: the conversation
	 * readers were given stays published until the transition publishes or restores.
	 */
	replace(next: AgentMessage[], cause: string): void {
		this.#agent.replaceMessages(next);
		this.#moved();
		logger.debug("Conversation replaced", { cause, messages: next.length });
	}
}
