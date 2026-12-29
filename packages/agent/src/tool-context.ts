import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { AgentMessage, AgentToolCallingOptions } from "./types";

/** One invocation's authorization, never a later invocation reusing the same tool-call id. */
export interface ToolExecution {
	readonly owner: object | undefined;
	readonly toolCallId: string;
	readonly finished: boolean;
	/** Input this particular response accepted live, valid only while its run has not aborted. */
	readonly acceptedSteering?: { messages: readonly AgentMessage[]; signal?: AbortSignal };
}

interface MutableToolExecution extends ToolExecution {
	finished: boolean;
	acceptedSteering?: ToolExecution["acceptedSteering"];
}

const executingToolCall = new AsyncLocalStorage<MutableToolExecution>();

/** Bind response-local steering only while this invocation runs. */
export async function runToolExecution<T>(execution: ToolExecution, run: () => Promise<T>): Promise<T> {
	const scope = execution as MutableToolExecution;
	if (scope.finished) throw new Error(`tool execution for ${scope.toolCallId} is over and cannot be entered again`);
	try {
		return await executingToolCall.run(scope, run);
	} finally {
		retireToolExecution(scope);
	}
}

/**
 * Retire a run whose executor stopped waiting for it at its deadline while its body still runs: the
 * call is over for every holder, so work the body does later answers for no live call.
 */
export function expireToolExecution(execution: ToolExecution): void {
	retireToolExecution(execution as MutableToolExecution);
}

function retireToolExecution(scope: MutableToolExecution): void {
	scope.finished = true;
	scope.acceptedSteering = undefined;
}

/** The live invocation on this async chain, restricted to its owning agent when requested. */
export function currentToolExecution(owner?: object): ToolExecution | undefined {
	const execution = executingToolCall.getStore();
	if (!execution || execution.finished || (owner !== undefined && execution.owner !== owner)) return undefined;
	return execution;
}

/**
 * Symbol-keyed carrier for passive context reported by a tool executed outside
 * the agent loop (Cursor exec-channel dispatch). The executor attaches the
 * joined context to the {@link ToolResultMessage} it returns; `Agent` reads it
 * when the provider hands the result back and injects it after the buffered
 * results. Symbol keys never serialize, so the context cannot leak into the
 * persisted tool result.
 */
export const TOOL_RESULT_ADDITIONAL_CONTEXT = Symbol("tool-result-additional-context");

/** A tool result optionally carrying {@link TOOL_RESULT_ADDITIONAL_CONTEXT}. */
export type ToolResultWithAdditionalContext = ToolResultMessage & { [TOOL_RESULT_ADDITIONAL_CONTEXT]?: string };

/** Apply the output boundary to a result created outside normal tool dispatch. */
export function transformToolResultMessage(
	message: ToolResultWithAdditionalContext,
	transformResult: AgentToolCallingOptions["transformToolResult"],
	sanitizeText?: AgentToolCallingOptions["sanitizeToolText"],
): ToolResultWithAdditionalContext {
	const transformed = transformResult?.(message, message.toolName) ?? message;
	const context = message[TOOL_RESULT_ADDITIONAL_CONTEXT];
	const safeContext = context !== undefined && sanitizeText ? sanitizeText(context) : context;
	if (transformed === message && safeContext === context) return message;
	return {
		...message,
		content: transformed.content,
		details: transformed.details,
		providerMetadata: transformed.providerMetadata,
		isError: transformed.isError ?? message.isError,
		useless: transformed.useless,
		noop: transformed.noop,
		...(safeContext !== undefined ? { [TOOL_RESULT_ADDITIONAL_CONTEXT]: safeContext } : {}),
	};
}

/**
 * True for a passive-context value worth delivering: a string with at least
 * one non-whitespace character. Shared by every producer and aggregation site
 * so blank values never produce a developer message.
 */
export function isNonBlankContext(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * Join passive context values in order, dropping blanks and repeats of an
 * earlier value (compared without surrounding whitespace; the first original
 * is kept). Returns undefined when nothing remains.
 */
export function joinAdditionalContext(values: Iterable<string | undefined>): string | undefined {
	const seen = new Set<string>();
	const kept: string[] = [];
	for (const value of values) {
		if (!isNonBlankContext(value)) continue;
		const key = value.trim();
		if (seen.has(key)) continue;
		seen.add(key);
		kept.push(value);
	}
	return kept.length > 0 ? kept.join("\n\n") : undefined;
}

/**
 * Build the developer message that carries passive tool context to the next
 * provider request. Emitted after the tool results it belongs to.
 */
export function createAdditionalContextMessage(text: string): AgentMessage {
	return {
		role: "developer",
		content: [{ type: "text", text }],
		attribution: "agent",
		timestamp: Date.now(),
	};
}
