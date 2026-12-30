import type { AssistantMessage, Message } from "../types";

/**
 * An error turn with no content to replay. A session rebuilt from its journal omits these turns.
 * Keep this rule identical to coding-agent's session/messages.ts `isEmptyErrorTurn`.
 */
export function isEmptyErrorTurn(message: Pick<AssistantMessage, "stopReason" | "content">): boolean {
	if (message.stopReason !== "error") return false;
	return !message.content.some(block => {
		switch (block.type) {
			case "text":
				return block.text.trim().length > 0;
			case "thinking":
				return block.thinking.trim().length > 0 || (block.thinkingSignature?.trim().length ?? 0) > 0;
			case "redactedThinking":
				return block.data.trim().length > 0;
			case "toolCall":
				return true;
			case "fallback":
				return false;
			// Unknown/new block kinds count as content: never silently discard a turn.
			default:
				return true;
		}
	});
}

/**
 * Whether a message index that a provider record stores counts `message`. The count skips empty error
 * turns, so a record keeps its index in the history a rebuilt session holds.
 */
export function countsTowardMessageIndex(message: Message): boolean {
	return message.role !== "assistant" || !isEmptyErrorTurn(message);
}
