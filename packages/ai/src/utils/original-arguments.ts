import type { AssistantMessage, Context, Message } from "../types";

/**
 * `content` without `ToolCall.originalArguments`, the arguments the model sent before a `beforeToolCall` hook revised
 * them: harness state for a retry that no provider reads. The same array when no call holds them.
 */
export function withoutOriginalArguments(content: AssistantMessage["content"]): AssistantMessage["content"] {
	if (!content.some(block => block.type === "toolCall" && block.originalArguments !== undefined)) return content;
	return content.map(block => {
		if (block.type !== "toolCall" || block.originalArguments === undefined) return block;
		const { originalArguments: _retryState, ...outbound } = block;
		return outbound;
	});
}

/**
 * `context` without `ToolCall.originalArguments`, for a transport that sends the context whole rather than mapping
 * the fields a provider reads. The same object when no call holds them.
 */
export function contextWithoutOriginalArguments(context: Context): Context {
	let messages: Message[] | undefined;
	for (const [index, message] of context.messages.entries()) {
		if (message.role !== "assistant") continue;
		const content = withoutOriginalArguments(message.content);
		if (content === message.content) continue;
		messages ??= context.messages.slice();
		messages[index] = { ...message, content };
	}
	return messages ? { ...context, messages } : context;
}
