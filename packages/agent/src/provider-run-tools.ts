import type { Model } from "@oh-my-pi/pi-ai";
import { isAnthropicMessagesModel } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { untilAborted } from "@oh-my-pi/pi-utils";

/**
 * Whether a request to `model` sends one of `tools` for the provider to run itself, never dispatching the call to the
 * client (a gateway's own web search on Anthropic Messages, which the request's headers switch on). Only a hard
 * `tool_choice: none` keeps such a tool from running: no client that declines the call can stop it.
 */
export async function providerRunsAttachedTool(
	model: Model,
	tools: readonly { name: string }[] | undefined,
	headers: Record<string, string> | undefined,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	if (!isAnthropicMessagesModel(model) || !tools?.length) return false;
	// Loaded on demand, as the provider registry loads the adapter for a request: a check alone must not load it.
	const { anthropicHostRunsTool } = await import("@oh-my-pi/pi-ai/providers/anthropic");
	const resolved = model.resolveHeaders
		? {
				...model,
				resolveHeaders: undefined,
				headers: (await untilAborted(signal, () => model.resolveHeaders!(signal))) ?? undefined,
			}
		: model;
	return tools.some(tool => anthropicHostRunsTool(resolved, tool.name, headers));
}
