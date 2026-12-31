import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { stringProperty } from "@oh-my-pi/pi-utils";
import type { CompletedRewindState } from "../tools/checkpoint";
import { TOOL_COMMAND_TRANSPORT_TOOLS, type ToolCommandDispatch, toolCommandDispatches } from "../tools/tool-commands";
import { coldCheckpointToolMark } from "./cold-message";
import { REWIND_REPORT_MESSAGE_TYPE } from "./messages";
import type { SessionEntry } from "./session-entries";

/** Extracts text from custom message content. */
export function customMessageContentText(content: string | (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const part of content) {
		if (part.type === "text") parts.push(part.text);
	}
	return parts.join("\n");
}

/** Extracts the report body from persisted rewind-report content. */
export function reportFromRewindReportContent(content: string): string {
	const marker = "\nReport:\n";
	const index = content.lastIndexOf(marker);
	const report = index >= 0 ? content.slice(index + marker.length) : content;
	return report.trim();
}

/** Checkpoint-domain tool names normalized from direct calls and `bash` tool commands. */
export type SemanticCheckpointToolName = "checkpoint" | "rewind";

/** Normalized checkpoint-domain tool result. */
export interface SemanticToolResult {
	toolName: SemanticCheckpointToolName;
	details?: unknown;
}

function isCommittedCheckpointCommand(
	dispatch: ToolCommandDispatch,
): dispatch is ToolCommandDispatch & { tool: SemanticCheckpointToolName } {
	return (
		dispatch.mode === "execute" &&
		dispatch.exitCode === 0 &&
		(dispatch.tool === "checkpoint" || dispatch.tool === "rewind")
	);
}

/**
 * Normalizes successful checkpoint and rewind results: a direct call's own
 * non-error result, or the last `checkpoint`/`rewind` tool command a `bash` run
 * executed with exit status 0, with that command's details, whatever the
 * outer `bash` status. Session state changes only when the result is
 * committed, so within one run every successful command saw the same state
 * and the last one stands for the run. Undefined for anything else.
 */
export function semanticToolResult(toolName: string | undefined, result: unknown): SemanticToolResult | undefined {
	if (toolName === "checkpoint" || toolName === "rewind") {
		if (!result || typeof result !== "object") return undefined;
		if ("isError" in result && result.isError === true) return undefined;
		return { toolName, details: "details" in result ? result.details : undefined };
	}
	if (toolName === undefined) return undefined;
	const dispatch = toolCommandDispatches(toolName, result).findLast(isCommittedCheckpointCommand);
	return dispatch ? { toolName: dispatch.tool, details: dispatch.inner } : undefined;
}

/** Restores completed rewind state from a persisted session entry. */
export function completedRewindFromEntry(entry: SessionEntry): CompletedRewindState | undefined {
	if (entry.type !== "custom_message" || entry.customType !== REWIND_REPORT_MESSAGE_TYPE) return undefined;
	const details = entry.details;
	if (!details || typeof details !== "object") return undefined;
	const startedAt = stringProperty(details, "startedAt");
	const rewoundAt = stringProperty(details, "rewoundAt");
	if (!startedAt || !rewoundAt) return undefined;
	const report =
		stringProperty(details, "report")?.trim() ||
		reportFromRewindReportContent(customMessageContentText(entry.content));
	return report.length > 0 ? { report, startedAt, rewoundAt } : undefined;
}

/**
 * Whether an entry is a successful checkpoint tool result. A direct call answers from its `toolName` and `isError` as
 * they are now; a command transport's result reports its checkpoint in its `details`, which a cold result answers
 * from its mark, so no record is read.
 */
export function isSuccessfulCheckpointEntry(
	entry: SessionEntry,
): entry is SessionEntry & { type: "message"; message: Extract<AgentMessage, { role: "toolResult" }> } {
	if (entry.type !== "message" || entry.message.role !== "toolResult") return false;
	const { toolName } = entry.message;
	if (toolName === "checkpoint" || toolName === "rewind") {
		return toolName === "checkpoint" && entry.message.isError !== true;
	}
	if (toolName === undefined || !Object.hasOwn(TOOL_COMMAND_TRANSPORT_TOOLS, toolName)) return false;
	const mark = coldCheckpointToolMark(entry);
	if (mark !== undefined) return mark === "checkpoint";
	return semanticToolResult(toolName, entry.message)?.toolName === "checkpoint";
}

/** Returns the checkpoint start timestamp represented by an entry. */
export function checkpointStartedAtFromEntry(entry: SessionEntry): string | undefined {
	if (!isSuccessfulCheckpointEntry(entry)) return undefined;
	const details = semanticToolResult(entry.message.toolName, entry.message)?.details;
	if (details && typeof details === "object") {
		const startedAt = stringProperty(details, "startedAt");
		if (startedAt) return startedAt;
	}
	return entry.timestamp;
}
