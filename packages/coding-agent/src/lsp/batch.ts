import type { ToolCallContext } from "@oh-my-pi/pi-agent-core";
import type { ToolEffect } from "@oh-my-pi/pi-ai";

/** Tools whose calls of one message share an LSP writethrough batch, flushed by the last of them. */
const LSP_BATCH_TOOLS = new Set(["edit", "write"]);

/**
 * Whether a call of a batch shares its LSP writethrough batch: an edit or a write that changes a file. A message to
 * another agent (`write agent://<id>`, effect `read`) writes no file and never flushes, so it is not one; a call
 * whose effect its host left out counts by its name.
 */
export function isLspBatchCall(call: { name: string; effect?: ToolEffect }): boolean {
	return LSP_BATCH_TOOLS.has(call.name) && (call.effect ?? "write") === "write";
}

/** Identifies a shared edit/write batch and whether its diagnostics should flush. */
export interface LspBatchRequest {
	id: string;
	flush: boolean;
}

/** Resolve batching for edit/write calls sharing one model response. */
export function getLspBatchRequest(toolCall: ToolCallContext | undefined): LspBatchRequest | undefined {
	if (!toolCall) {
		return undefined;
	}
	const hasOtherWrites = toolCall.toolCalls.some((call, index) => index !== toolCall.index && isLspBatchCall(call));
	if (!hasOtherWrites) {
		return undefined;
	}
	const hasLaterWrites = toolCall.toolCalls.slice(toolCall.index + 1).some(isLspBatchCall);
	return { id: toolCall.batchId, flush: !hasLaterWrites };
}
