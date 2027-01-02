/**
 * Whether a main request to a model that reads its input append-only keeps the prefix its head describes, judged
 * from the request body as the `before_provider_request` hook left it. A request that keeps none writes no head.
 */
import { isRecord } from "@oh-my-pi/pi-utils";

/** An MCP declaration carries credentials in `authorization` or `headers`. A session record must not hold them. */
export function carriesToolCredentials(tools: unknown): boolean {
	return (
		Array.isArray(tools) &&
		tools.some(
			tool =>
				isRecord(tool) &&
				tool.type === "mcp" &&
				(typeof tool.authorization === "string" ||
					(isRecord(tool.headers) && Object.keys(tool.headers).length > 0)),
		)
	);
}

/** The text of a developer item, in the short form or the explicit `message` form with one `input_text` part. */
function developerItemText(item: unknown): string | undefined {
	if (!isRecord(item) || item.role !== "developer" || (item.type !== undefined && item.type !== "message")) {
		return undefined;
	}
	if (typeof item.content === "string") return item.content;
	const [part, ...rest] = Array.isArray(item.content) ? item.content : [];
	return rest.length === 0 && isRecord(part) && part.type === "input_text" && typeof part.text === "string"
		? part.text
		: undefined;
}

/**
 * Whether a Responses request `body` keeps the prefix of a head whose system prompt is `systemPrompt`: its tools
 * carry no MCP credentials, and a full request (one without `previous_response_id`) still sends a developer run for
 * the system prompt, found by a block's text anywhere in its input or as the developer items in front.
 */
export function payloadKeepsHead(body: unknown, systemPrompt: readonly string[]): boolean {
	if (!isRecord(body)) return true;
	if (carriesToolCredentials(body.tools)) return false;
	if (body.previous_response_id != null || !Array.isArray(body.input) || systemPrompt.length === 0) return true;
	const texts = body.input.map(developerItemText);
	return texts[0] !== undefined || texts.some(text => text !== undefined && systemPrompt.includes(text));
}
