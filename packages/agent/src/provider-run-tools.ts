import type { Context, Model } from "@oh-my-pi/pi-ai";
import { isAnthropicMessagesModel } from "@oh-my-pi/pi-ai/providers/transform-messages";

/**
 * Whether the request `context` makes to `model` declares a tool for the provider to run itself, never dispatching
 * the call to the client (a gateway's own web search on Anthropic Messages, which the request's headers switch on):
 * the tools the adapter's own tool plan declares, not every tool `context` lists. Only a hard `tool_choice: none`
 * keeps such a tool from running: no client that declines the call can stop it. `model` must carry the headers the
 * request is sent with, already resolved (`withResolvedHeaders`), and the request must go out with that model,
 * `context` and `headers`, so the check and the request read the same headers and tools.
 */
export async function providerRunsAttachedTool(
	model: Model,
	context: Context,
	headers: Record<string, string> | undefined,
): Promise<boolean> {
	if (!isAnthropicMessagesModel(model) || (!context.tools?.length && !context.inactiveTools?.length)) return false;
	// Loaded on demand, as the provider registry loads the adapter for a request: a check alone must not load it.
	const { anthropicDeclaresHostRunTool } = await import("@oh-my-pi/pi-ai/providers/anthropic");
	return anthropicDeclaresHostRunTool(model, context, headers);
}
