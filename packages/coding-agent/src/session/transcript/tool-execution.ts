import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";

/** Resolves the canonical renderer key while retaining the provider's wire name in message history. */
export function toolRenderName(wireName: string, tool: AgentTool | undefined): string {
	return tool?.name ?? wireName;
}

/** The background job a tool card's result started, if any (`details.async.jobId`). */
export function asyncJobId(details: unknown): string | undefined {
	if (!isRecord(details) || !isRecord(details.async)) return undefined;
	return typeof details.async.jobId === "string" ? details.async.jobId : undefined;
}

/** The background job state a tool result reports (`details.async.state`: running, completed, failed, cancelled). */
export function asyncJobState(details: unknown): string | undefined {
	if (!isRecord(details) || !isRecord(details.async)) return undefined;
	return typeof details.async.state === "string" ? details.async.state : undefined;
}

/** Whether a frame is a background job's last one: it completed, failed or was cancelled. */
export function isSettledJobFrame(details: unknown): boolean {
	const state = asyncJobState(details);
	return state === "completed" || state === "failed" || state === "cancelled";
}

/**
 * Whether a background job call's `details`, its stored result or a frame, name `job`: by the job they record
 * (`details.async.jobId`), or by one of their spawns' agents (`details.progress[].id`), which a batch's other jobs
 * run as.
 */
export function detailsNameJob(details: unknown, job: { readonly id: string; readonly agentId?: string }): boolean {
	if (!isRecord(details)) return false;
	if (isRecord(details.async) && details.async.jobId === job.id) return true;
	return (
		job.agentId !== undefined &&
		Array.isArray(details.progress) &&
		details.progress.some(spawn => isRecord(spawn) && spawn.id === job.agentId)
	);
}

/** A job as a job snapshot lists it, with what the parked-card rule reads. */
interface SnapshotJob {
	readonly id: string;
	readonly agentId?: string;
	readonly status: string;
	readonly endTime?: number;
}

/**
 * What a parked card's own jobs (the ones `names` picks) leave it showing: `running` while one is in the snapshot's
 * running list; `cancelled` while none is and one was cancelled but has not ended, so the card still takes that job's
 * frames; else undefined, as every one has ended or is gone. The live job pass and the rebuild must agree on it.
 */
export function ownJobsState(
	snapshot: { readonly running?: readonly SnapshotJob[]; readonly recent?: readonly SnapshotJob[] } | null | undefined,
	names: (job: SnapshotJob) => boolean,
): "running" | "cancelled" | undefined {
	if (snapshot?.running?.some(names)) return "running";
	const cancelled = snapshot?.recent?.some(
		job => names(job) && job.status === "cancelled" && job.endTime === undefined,
	);
	return cancelled ? "cancelled" : undefined;
}

/**
 * The calls of `unsettled` that ended while their session saw none of their events, as a session away from its
 * agent sees none: each one the agent no longer executes (`executing`) whose kept frame (`frameOf`) names no job of
 * `running`.
 */
export function callsSettledUnseen(
	unsettled: Iterable<string>,
	frameOf: (toolCallId: string) => { readonly partialResult?: { readonly details?: unknown } } | undefined,
	executing: ReadonlySet<string>,
	running: readonly { readonly id: string; readonly agentId?: string }[],
): string[] {
	const settled: string[] = [];
	for (const toolCallId of unsettled) {
		if (executing.has(toolCallId)) continue;
		const details = frameOf(toolCallId)?.partialResult?.details;
		if (!running.some(job => detailsNameJob(details, job))) settled.push(toolCallId);
	}
	return settled;
}

/**
 * How a returned call's card follows the background job it started: `always` on every surface,
 * `native` only on Tern, `viewport` on Tern and, on a plain terminal, until the card's first content
 * row enters scrollback (see {@link followsViewportOnly}).
 */
const JOB_CARD_TOOLS: Record<string, "always" | "native" | "viewport"> = {
	task: "always",
	bash: "viewport",
	eval: "native",
};

/**
 * Whether a running background job of `toolName` keeps a card subscribed to its frames on this
 * surface (`native`): `always` and `viewport` tools everywhere, `native` ones only on Tern.
 */
export function jobCardParks(toolName: string, native: boolean): boolean {
	const mode = JOB_CARD_TOOLS[toolName];
	return mode !== undefined && (mode !== "native" || native);
}

/**
 * Whether a call that returned with `details.async.state === "running"` keeps its card subscribed
 * to job frames ({@link jobCardParks}). Shared by the live event path and the rebuild.
 */
export function parksAsBackground(toolName: string, details: unknown, native: boolean): boolean {
	return jobCardParks(toolName, native) && asyncJobState(details) === "running";
}

/**
 * Whether a parked card of `toolName` takes job frames only while none of its content is in plain
 * terminal scrollback. Such a card stays settled (its rows may retire) and draws each frame as a
 * static result, so the rows it leaves in history match what it showed. A rebuild replays history
 * and draws the card from the job's latest frame, following it again while it is in view.
 */
export function followsViewportOnly(toolName: string, native: boolean): boolean {
	return !native && JOB_CARD_TOOLS[toolName] === "viewport";
}

/** A tool result frame as the session reports it. */
export interface ToolResultFrame {
	readonly content: readonly {
		readonly type: string;
		readonly text?: string;
		readonly data?: string;
		readonly mimeType?: string;
	}[];
	readonly details?: unknown;
	readonly isError?: boolean;
}

/**
 * A job's last frame ({@link isSettledJobFrame}) as its call's result: a completed or failed job is
 * final; a cancelled one keeps the output it got to, unfinished (`partial`).
 */
export function jobFrameResult(frame: ToolResultFrame): {
	result: ToolResultFrame & { isError: boolean };
	partial: boolean;
} {
	const state = asyncJobState(frame.details);
	return state === "cancelled"
		? { result: { ...frame, isError: frame.isError ?? false }, partial: true }
		: { result: { ...frame, isError: state === "failed" }, partial: false };
}

/**
 * Settle a parked card ({@link parksAsBackground}) with its job's last frame ({@link jobFrameResult}),
 * sealing a cancelled job's card.
 */
export function settleWithJobFrame(
	tool: {
		updateResult(result: ToolResultFrame & { isError: boolean }, partial: boolean, toolCallId: string): void;
		seal(): void;
	},
	frame: ToolResultFrame,
	toolCallId: string,
): void {
	const { result, partial } = jobFrameResult(frame);
	tool.updateResult(result, partial, toolCallId);
	if (partial) tool.seal();
}

/**
 * `customType` of the session entry holding the last frame of a job that settled after its call
 * returned. The call's persisted result is the job's "running" start, so this frame is the call's final
 * state: transcripts rebuilt from the session settle its card with it and draw the files it changed.
 * `AgentSession` writes it.
 */
export const JOB_RESULT_CUSTOM_TYPE = "job_result";

/** A {@link JOB_RESULT_CUSTOM_TYPE} entry's data. */
export interface JobResultData {
	toolCallId: string;
	toolName: string;
	/** The job's last frame ({@link isSettledJobFrame}). */
	result: ToolResultFrame;
}

/** `entry`'s data when it holds a job's last frame ({@link JOB_RESULT_CUSTOM_TYPE}). */
export function jobResultOf(entry: {
	readonly type: string;
	readonly customType?: string;
	readonly data?: unknown;
}): JobResultData | undefined {
	if (entry.type !== "custom" || entry.customType !== JOB_RESULT_CUSTOM_TYPE || !isRecord(entry.data)) {
		return undefined;
	}
	const { toolCallId, toolName, result } = entry.data;
	if (typeof toolCallId !== "string" || typeof toolName !== "string") return undefined;
	if (!isRecord(result) || !Array.isArray(result.content)) return undefined;
	return {
		toolCallId,
		toolName,
		result: { content: result.content, details: result.details, isError: result.isError === true },
	};
}

/** The last frames of jobs that settled after their calls returned, by call id, as `entries` recorded them. */
export function jobResults(
	entries: readonly { readonly type: string; readonly customType?: string; readonly data?: unknown }[],
): Map<string, JobResultData> {
	const recorded = new Map<string, JobResultData>();
	for (const entry of entries) {
		const data = jobResultOf(entry);
		if (data) recorded.set(data.toolCallId, data);
	}
	return recorded;
}

/** The disk file a tool result's image was read from (`read` details `mediaPath`), when it has one. */
export function readMediaPath(details: unknown): string | undefined {
	if (!isRecord(details)) return undefined;
	const mediaPath = details.mediaPath;
	return typeof mediaPath === "string" && mediaPath.length > 0 ? mediaPath : undefined;
}
