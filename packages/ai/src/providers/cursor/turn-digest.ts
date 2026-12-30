/**
 * What a Cursor turn's server records stand for: the digest the Cursor provider stores beside the records
 * (`CursorHistoryPayload.digest`) and compares before it sends them back, and the check the provider boundary runs to
 * leave out records whose turn has changed since.
 */
import type { AssistantMessage, ImageContent, Message, TextContent, ToolResultMessage } from "../../types";

/** What a turn's server records stand for; replay requires all of it unchanged. */
export interface CursorTurnBinding {
	/** The wire route (requested model, details id, max mode, parameters) the records were written under. */
	wireRoute: string;
	/** The user message that opened the turn. */
	userMessage: Message | undefined;
	content: AssistantMessage["content"];
	toolResults: ReadonlyMap<string, ToolResultMessage>;
}

/** Chains `Bun.hash` over message parts from `seed`, without copying them. */
function hashCursorParts(
	parts: string | readonly (TextContent | ImageContent)[],
	seed: number | bigint,
): number | bigint {
	if (typeof parts === "string") return Bun.hash(parts, seed);
	let hash = seed;
	for (const item of parts) {
		hash = Bun.hash(item.type, hash);
		if (item.type === "text") hash = Bun.hash(item.text, hash);
		else hash = Bun.hash(item.data, Bun.hash(item.mimeType, hash));
	}
	return hash;
}

/** Hash of a tool result's error state and content, chained from `seed`. */
export function hashCursorToolResult(result: ToolResultMessage, seed: number | bigint = 0): number | bigint {
	return hashCursorParts(result.content, Bun.hash(result.isError ? "error" : "ok", seed));
}

/** Hash of the user or developer message that opened a turn, chained from `seed`. */
export function hashCursorUserMessage(message: Message | undefined, seed: number | bigint = 0): number | bigint {
	return message?.role === "user" || message?.role === "developer" ? hashCursorParts(message.content, seed) : seed;
}

/**
 * Digest of an assistant turn as its server records stand for it: the user
 * message that opened it, its content, and the result persisted for each call.
 * Pruning, snapcompact, secret redaction or an edit changes it, and the turn
 * then rebuilds from content. Each field seeds the next one's hash, so no copy
 * of the turn is built.
 */
export function cursorTurnDigest({ userMessage, content, toolResults }: Omit<CursorTurnBinding, "wireRoute">): string {
	let digest = hashCursorUserMessage(userMessage);
	for (const block of content) {
		digest = Bun.hash(block.type, digest);
		if (block.type === "text") digest = Bun.hash(block.text, digest);
		else if (block.type === "thinking") digest = Bun.hash(block.thinking, digest);
		else if (block.type === "toolCall") {
			digest = Bun.hash(JSON.stringify(block.arguments), Bun.hash(block.name, Bun.hash(block.id, digest)));
			const result = toolResults.get(block.id);
			digest = result === undefined ? Bun.hash("unpaired", digest) : hashCursorToolResult(result, digest);
		}
	}
	return digest.toString(36);
}

/**
 * The indexes of the assistant turns in `messages` whose Cursor server records no longer stand for the turn: the
 * opening user message, the content or a paired result changed after the records were written (a host that redacts
 * the question while the turn runs, a prune, an edit). Their records speak about what the turn was, so no request may
 * carry them; the Cursor provider already rebuilds such a turn from its content.
 */
export function staleCursorRecordTurns(messages: readonly Message[]): Set<number> {
	const stale = new Set<number>();
	if (!messages.some(message => message.role === "assistant" && message.providerPayload?.type === "cursorHistory")) {
		return stale;
	}
	const toolResults = new Map<string, ToolResultMessage>();
	for (const message of messages) {
		if (message.role === "toolResult") toolResults.set(message.toolCallId, message);
	}
	let userMessage: Message | undefined;
	for (const [index, message] of messages.entries()) {
		if (message.role === "user" || message.role === "developer") userMessage = message;
		if (message.role !== "assistant" || message.providerPayload?.type !== "cursorHistory") continue;
		if (cursorTurnDigest({ userMessage, content: message.content, toolResults }) !== message.providerPayload.digest) {
			stale.add(index);
		}
	}
	return stale;
}
