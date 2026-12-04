import type { Context, Model } from "@oh-my-pi/pi-ai";
import { isAnthropicMessagesModel } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { untilAborted } from "@oh-my-pi/pi-utils";

/**
 * Resolves `model.resolveHeaders` once and strips the callback so downstream callers (provider-run tool checks and
 * the provider transport) all see the exact same headers.
 */
export async function withResolvedModelHeaders<T extends Model>(model: T, signal: AbortSignal | undefined): Promise<T> {
	const resolveHeaders = model.resolveHeaders;
	if (!resolveHeaders) return model;
	const headers = await untilAborted(signal, () => resolveHeaders(signal));
	signal?.throwIfAborted();
	return { ...model, resolveHeaders: undefined, headers: headers ? { ...headers } : undefined };
}

/**
 * Whether the request `context` makes to `model` declares a tool, active or not, for the provider to run itself,
 * never dispatching the call to the client (a gateway's own web search on Anthropic Messages, which the request's
 * headers switch on). Only a hard `tool_choice: none` keeps such a tool from running: no client that declines the
 * call can stop it. `model` must carry the headers the request is sent with, already resolved
 * ({@link withResolvedModelHeaders}), and the request must go out with that model, `context`'s tools and `headers`,
 * so the check and the request read the same headers.
 */
export async function providerRunsAttachedTool(
	model: Model,
	context: Pick<Context, "tools" | "inactiveTools">,
	headers: Record<string, string> | undefined,
): Promise<boolean> {
	if (!isAnthropicMessagesModel(model) || (!context.tools?.length && !context.inactiveTools?.length)) return false;
	// Loaded on demand, as the provider registry loads the adapter for a request: a check alone must not load it.
	const { anthropicHostRunsTool } = await import("@oh-my-pi/pi-ai/providers/anthropic");
	return [...(context.tools ?? []), ...(context.inactiveTools ?? [])].some(tool =>
		anthropicHostRunsTool(model, tool.name, headers),
	);
}
