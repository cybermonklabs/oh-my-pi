/**
 * The one path for an edit of the agent's conversation that keeps the session's selection (INFRA-3570 plan sections 2
 * and 4): a turn recovery's trim, a TTSR rewrite, a maintenance edit that keeps the compaction. Each replace moves the
 * conversation generation, so a selection prepared on the conversation before it prepares again. An install of the
 * journal's own context follows the journal ({@link ConversationEdits.follow}) and moves no generation.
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

	/**
	 * Install the journal's own context, rebuilt from it (a `/tree` move, a branch, a compaction's rebuild), for `cause`
	 * (named in the debug log). The conversation follows the journal, and a selection's commit compares the journal
	 * revision its context was built from, so this edit moves no conversation generation: after a journal move a
	 * decided choice prepares again rather than answering `superseded` (design section 1, "Commit" step 1, the owner's
	 * decision of 2026-12-28). While a transition holds the session's conversation, it edits the staged one only.
	 */
	follow(next: AgentMessage[], cause: string): void {
		this.#agent.replaceMessages(next);
		logger.debug("Conversation follows the journal", { cause, messages: next.length });
	}
}
