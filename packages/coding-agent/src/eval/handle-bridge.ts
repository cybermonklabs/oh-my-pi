import type { ToolCallReceipt } from "@oh-my-pi/pi-agent-core";
import { isRecord, truncate } from "@oh-my-pi/pi-utils";
import { type AsyncJob, type AsyncJobManagerApi, agentProgress } from "../async";
import {
	type JobIncarnation,
	type ResultId,
	type ResultIdentity,
	type ResultOwnerIdentity,
	type ResultPayload,
	sameResultOwner,
} from "../async/result-custody";
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import type { ToolSession } from "../tools";
import { ToolAbortError } from "../tools/tool-errors";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { claimEvalHandover, evalHandoverCall } from "./agent-job-records";
import { withBridgeTimeoutPause } from "./bridge-timeout";
import { type CompletionAttempt, getCompletionHandle, type CompletionHandleEntry } from "./completion-bridge";
import type { JsStatusEvent } from "./js/shared/types";
import type { EvalResultReplies } from "./result-replies";

/** Synthetic bridge name reserved for waiting on eval handles. */
export const EVAL_WAIT_BRIDGE_NAME = "__wait__";
/** Synthetic bridge name reserved for inspecting an eval handle. */
export const EVAL_STATUS_BRIDGE_NAME = "__status__";
/** Synthetic bridge name reserved for cancelling an eval handle. */
export const EVAL_CANCEL_BRIDGE_NAME = "__cancel__";

export type EvalHandleKind = "agent" | "completion";
export type EvalHandleState = "running" | "completed" | "failed" | "cancelled";

/** Stable process-local reference sent by eval runtimes. */
export interface EvalAgentHandleRef extends ResultIdentity {
	kind: "agent";
	id: string;
	agentId: string;
}

type EvalCompletionHandleRef = { kind: "completion"; id: string };
export type EvalHandleRef = EvalAgentHandleRef | EvalCompletionHandleRef;

/** Current or terminal state returned to an eval handle. */
export type EvalHandleSnapshot = EvalHandleRef & {
	status: EvalHandleState;
	text?: string;
	data?: unknown;
	error?: string;
	/** A settled result owned by another reply, or still pending delivery. */
	delivery?: string;
	/** Completion fallback attempts; only on `__status__` snapshots. */
	attempts?: CompletionAttempt[];
};

interface EvalHandleBridgeOptions {
	session: ToolSession;
	signal?: AbortSignal;
	emitStatus?: (event: JsStatusEvent) => void;
	toolCallReceipt?: ToolCallReceipt;
	resultReplies?: EvalResultReplies;
}

type ResolvedAgentHandle = {
	ref: EvalAgentHandleRef;
	job: AsyncJob;
	manager: AsyncJobManagerApi;
	owner: ResultOwnerIdentity;
};
type ResolvedHandle = ResolvedAgentHandle | { ref: EvalCompletionHandleRef; completion: CompletionHandleEntry };

function parseRef(value: unknown): EvalHandleRef {
	if (!isRecord(value)) throw new ToolError("handle must be an object with kind and id");
	const { kind, id } = value;
	if ((kind !== "agent" && kind !== "completion") || typeof id !== "string" || id.length === 0) {
		throw new ToolError("handle must contain kind agent|completion and a non-empty id");
	}
	if (kind === "completion") return { kind, id };
	const { agentId, jobIncarnation, resultId } = value;
	if (
		typeof agentId !== "string" ||
		!agentId ||
		typeof jobIncarnation !== "string" ||
		!jobIncarnation ||
		typeof resultId !== "string" ||
		!resultId
	) {
		throw new ToolError("agent handle requires its agent address and exact result identity");
	}
	return { kind, id, agentId, jobIncarnation: jobIncarnation as JobIncarnation, resultId: resultId as ResultId };
}

function parseRefs(args: unknown): { items: EvalHandleRef[]; timeoutMs?: number } {
	if (!isRecord(args) || !Array.isArray(args.items)) {
		throw new ToolError("wait() requires an items array");
	}
	const items = args.items.map(parseRef);
	const timeoutMs = args.timeoutMs;
	if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0)) {
		throw new ToolError("wait() timeoutMs must be a non-negative finite number");
	}
	return { items, ...(typeof timeoutMs === "number" ? { timeoutMs } : {}) };
}

function parseSingleRef(args: unknown): EvalHandleRef {
	if (!isRecord(args)) throw new ToolError("handle request requires an item");
	return parseRef(args.item);
}

function expired(handle: EvalAgentHandleRef): string {
	return `unknown agent handle ${handle.id}; result expired — read agent://${handle.agentId}`;
}

function resolveHandle(ref: EvalHandleRef, options: EvalHandleBridgeOptions): ResolvedHandle {
	const ownerId = options.session.getAgentId?.() ?? MAIN_AGENT_ID;
	if (ref.kind === "agent") {
		const manager = options.session.asyncJobManager;
		const owner = options.session.captureResultOwnerBinding?.()?.owner;
		const job = owner && manager?.getJob(ref.id, { owner, identity: ref });
		if (!manager || !owner || !job || job.agentId !== ref.agentId) throw new ToolError(expired(ref));
		return { ref, job, manager, owner };
	}
	const completion = getCompletionHandle(ref.id);
	if (!completion || completion.ownerId !== ownerId) {
		throw new ToolError(`unknown completion handle ${ref.id}; result expired`);
	}
	return { ref, completion };
}

function agentSnapshot(ref: EvalAgentHandleRef, payload: ResultPayload): EvalHandleSnapshot {
	if (payload.status === "failed") return { ...ref, status: "failed", error: payload.text || "Agent failed" };
	const snapshot: EvalHandleSnapshot = { ...ref, status: "completed", text: payload.text };
	const evalResult = payload.latestDetails?.evalResult;
	if (isRecord(evalResult)) {
		if (typeof evalResult.text === "string") snapshot.text = evalResult.text;
		if (Object.hasOwn(evalResult, "data")) snapshot.data = evalResult.data;
	}
	return snapshot;
}

function completionSnapshot(ref: EvalHandleRef, entry: CompletionHandleEntry): EvalHandleSnapshot {
	if (!entry.settled) return { ...ref, status: "running" };
	if (entry.error) {
		return {
			...ref,
			status: entry.controller.signal.aborted ? "cancelled" : "failed",
			error: entry.error,
		};
	}
	const snapshot: EvalHandleSnapshot = { ...ref, status: "completed", text: entry.result?.text ?? "" };
	if (entry.result && Object.hasOwn(entry.result, "data")) snapshot.data = entry.result.data;
	return snapshot;
}

/**
 * Cancel a handle's work with `reason`. An agent's job aborts with it too, so its subagent
 * reads the kind of the abort ({@link turnAbortKind}): a cell stopped by its turn's stop, or
 * its own `cancel()`, stops it; a cell its parent's process exit cut off cuts it off.
 */
function cancelResolved(resolved: ResolvedHandle, reason?: unknown): boolean {
	if ("job" in resolved) {
		return resolved.manager.cancel(resolved.job.id, { owner: resolved.owner, identity: resolved.ref }, reason);
	}
	if (resolved.completion.settled) return false;
	resolved.completion.controller.abort(reason);
	return true;
}

/**
 * Longest string an `agent` status event keeps. Eval renderers show these fields on one line
 * (a native status row stops at 200 cells, an agent tree row at 48), while the eval result
 * persists every kept event in its details.
 */
const AGENT_STATUS_STRING_MAX = 256;

/**
 * The scalar fields of a subagent progress snapshot, long strings cut. Its nested data (tool
 * data, recent tools and output) stays with the job: no eval renderer reads it, and copying it
 * into each snapshot stored the full assignment and every extracted record with the eval result.
 * `assignment` and `task` are dropped too: the row shows `taskPreview` instead.
 */
function agentStatusFields(progress: Record<string, unknown>): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(progress)) {
		if (key === "assignment" || key === "task") continue;
		if (typeof value === "string") fields[key] = truncate(value, AGENT_STATUS_STRING_MAX);
		else if (typeof value === "number" || typeof value === "boolean") fields[key] = value;
	}
	return fields;
}

function emitProgress(
	resolved: ResolvedHandle,
	emitStatus: ((event: JsStatusEvent) => void) | undefined,
	previousProgress: unknown,
): unknown {
	if (!emitStatus || !("job" in resolved)) return previousProgress;
	const id = resolved.ref.agentId;
	const progress = agentProgress(resolved.job.latestDetails, id);
	if (!progress || progress === previousProgress) return previousProgress;
	const task = typeof progress.assignment === "string" ? progress.assignment : progress.task;
	const taskPreview = typeof task === "string" ? task.split("\n")[0]?.slice(0, 120) : undefined;
	emitStatus({
		...agentStatusFields(progress),
		op: "agent",
		id,
		taskPreview: taskPreview || undefined,
	});
	return progress;
}

/** Largest setTimeout delay before 32-bit overflow (Node/Bun warn and fire in ~1ms past this). */
const MAX_TIMER_MS = 2_147_483_647;

async function waitForSettlement(
	resolved: ResolvedHandle[],
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
): Promise<"settled" | "timeout" | "aborted"> {
	const waiting = Promise.allSettled(
		resolved.map(handle => ("job" in handle ? handle.job.promise : handle.completion.promise)),
	).then((): "settled" => "settled");
	const races: Array<Promise<"settled" | "timeout" | "aborted">> = [waiting];
	let timeout: NodeJS.Timeout | undefined;
	if (timeoutMs !== undefined) {
		const deferred = Promise.withResolvers<"timeout">();
		// setTimeout overflows past 2^31-1 ms (fires in ~1ms with a
		// TimeoutOverflowWarning): re-arm in max-size chunks (#12375).
		let remaining = timeoutMs;
		const arm = (): void => {
			timeout = setTimeout(
				() => {
					remaining -= MAX_TIMER_MS;
					if (remaining > 0) arm();
					else deferred.resolve("timeout");
				},
				Math.min(Math.max(0, remaining), MAX_TIMER_MS),
			);
			timeout.unref?.();
		};
		arm();
		races.push(deferred.promise);
	}
	let onAbort: (() => void) | undefined;
	if (signal) {
		const deferred = Promise.withResolvers<"aborted">();
		onAbort = () => deferred.resolve("aborted");
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		races.push(deferred.promise);
	}
	try {
		return await Promise.race(races);
	} finally {
		clearTimeout(timeout);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}

/** Wait for handles and prepare an exact handover for each available agent result. */
export async function runEvalWait(
	args: unknown,
	options: EvalHandleBridgeOptions,
): Promise<{ items: EvalHandleSnapshot[] }> {
	const { items, timeoutMs } = parseRefs(args);
	const ownerAtStart = options.session.captureResultOwnerBinding?.()?.owner;
	const seen = new Map<ResultId, number>();
	const snapshots: Array<EvalHandleSnapshot | null | undefined> = items.map((ref, index) => {
		if (ref.kind !== "agent" || !ownerAtStart) return undefined;
		// Resolve repeated handles once, while retaining their places in the reply.
		if (seen.has(ref.resultId)) return null;
		seen.set(ref.resultId, index);
		const callId = evalHandoverCall(options.session, ref, ownerAtStart);
		const retained = options.resultReplies?.readRetained(ref, ownerAtStart);
		return (
			retained ?? (callId ? { ...ref, status: "completed", delivery: `delivered in call ${callId}` } : undefined)
		);
	});
	const unresolved = items.flatMap((ref, index) =>
		snapshots[index] === undefined ? [{ index, handle: resolveHandle(ref, options) }] : [],
	);
	const resolved = unresolved.map(({ handle }) => handle);
	const agents = resolved.filter((handle): handle is ResolvedAgentHandle => "job" in handle);
	const alreadyClaimed = new Set<ResultId>();
	for (const { ref, manager } of agents) {
		// Keep this wait status-only if it entered while another attempt owned the result.
		if (manager.getResultCustodyState(ref)?.kind === "adopted") alreadyClaimed.add(ref.resultId);
	}
	const manager = options.session.asyncJobManager;
	const watched = agents.map(handle => handle.ref);
	if (watched.length > 0) manager?.watchJobs(watched);
	// A worker's row is a snapshot. Save the exact settled row before another handle outlives its retention.
	const refresh = (handle: ResolvedHandle): void => {
		if (!("job" in handle)) return;
		const next = handle.manager.getJob(handle.ref.id, { owner: handle.owner, identity: handle.ref });
		if (next?.agentId === handle.ref.agentId) handle.job = next;
	};
	for (const handle of agents)
		void handle.job.promise.then(
			() => refresh(handle),
			() => {},
		);
	const emittedProgress = new Map<string, unknown>();
	const emitLatestProgress = (handle: ResolvedHandle): void => {
		if (!options.emitStatus || !("job" in handle)) return;
		refresh(handle);
		const progress = emitProgress(handle, options.emitStatus, emittedProgress.get(handle.ref.jobIncarnation));
		if (progress) emittedProgress.set(handle.ref.jobIncarnation, progress);
	};
	try {
		return await withBridgeTimeoutPause(
			options.emitStatus,
			async () => {
				for (const handle of resolved) emitLatestProgress(handle);
				const interval = setInterval(() => {
					for (const handle of resolved) emitLatestProgress(handle);
				}, 1_000);
				interval.unref?.();
				let outcome: "settled" | "timeout" | "aborted";
				// An untimed wait keeps the eval call open until every awaited agent
				// finishes: no message to the caller lands before then.
				const waiter = options.session.getAgentId?.() ?? MAIN_AGENT_ID;
				const awaits = (options.session.agentRegistry ?? AgentRegistry.global()).awaits;
				const releaseHolds =
					timeoutMs === undefined
						? resolved.flatMap(handle =>
								"job" in handle && handle.job.agentId
									? [awaits.hold(waiter, [handle.job.agentId], { interruptible: false })]
									: [],
							)
						: [];
				try {
					outcome = await waitForSettlement(resolved, timeoutMs, options.signal);
				} finally {
					clearInterval(interval);
					for (const release of releaseHolds) release();
				}
				for (const handle of resolved) {
					refresh(handle);
					emitLatestProgress(handle);
				}
				if (outcome === "aborted") {
					for (const handle of resolved) cancelResolved(handle, options.signal?.reason);
					await Promise.allSettled(
						resolved.map(handle => ("job" in handle ? handle.job.promise : handle.completion.promise)),
					);
					throw new ToolAbortError(undefined, { cause: options.signal?.reason });
				}
				options.signal?.throwIfAborted();
				const currentOwner = options.session.captureResultOwnerBinding?.()?.owner;
				const current = !!ownerAtStart && !!currentOwner && sameResultOwner(ownerAtStart, currentOwner);
				const receipt = options.toolCallReceipt;
				const registered: ResultId[] = [];
				try {
					for (const { index, handle } of unresolved) {
						if ("completion" in handle) {
							snapshots[index] = completionSnapshot(handle.ref, handle.completion);
							continue;
						}
						const { ref, job, manager, owner } = handle;
						const { status } = job;
						if (status === "running" || status === "cancelled") {
							snapshots[index] = { ...ref, status };
							continue;
						}
						const callId = current ? evalHandoverCall(options.session, ref, owner) : undefined;
						const payload =
							current && !callId && !alreadyClaimed.has(ref.resultId)
								? claimEvalHandover(receipt, manager, ref, owner, job.id, "eval:wait")
								: undefined;
						if (!payload) {
							snapshots[index] = {
								...ref,
								status,
								delivery: callId ? `delivered in call ${callId}` : "Result pending delivery",
							};
							continue;
						}
						registered.push(ref.resultId);
						const snapshot = agentSnapshot(ref, payload);
						receipt?.present(ref.resultId, JSON.stringify(snapshot));
						snapshots[index] = snapshot;
					}
				} catch (error) {
					for (const id of registered) receipt?.unregister(id);
					throw error;
				}
				return {
					items: items.map((ref, index) => {
						if (ref.kind === "agent" && !current) {
							return { ...ref, status: "completed", delivery: "Result pending delivery" };
						}
						if (ref.kind === "agent" && snapshots[index] === null) {
							const original = snapshots[seen.get(ref.resultId)!]!;
							if (original.status === "running" || original.status === "cancelled") {
								return { ...ref, status: original.status };
							}
							return {
								...ref,
								status: original.status,
								delivery: original.delivery ?? "Result pending delivery",
							};
						}
						return snapshots[index]!;
					}),
				};
			},
			agents.length ? { deferExternalAbort: true } : undefined,
		);
	} finally {
		if (watched.length > 0) manager?.unwatchJobs(watched);
	}
}

/**
 * Return one handle's current state without waiting or consuming it. The cell's `status()`,
 * `done()` and `attempts()` read only the state and the attempts from it, never a result, so it
 * records no handover and reports no agent result.
 */
export function runEvalStatus(args: unknown, options: EvalHandleBridgeOptions): EvalHandleSnapshot {
	const resolved = resolveHandle(parseSingleRef(args), options);
	if ("job" in resolved) return { ...resolved.ref, status: resolved.job.status };
	const result = completionSnapshot(resolved.ref, resolved.completion);
	result.attempts = resolved.completion.attempts.map(attempt => ({ ...attempt }));
	return result;
}

/** Cancel one running eval handle owned by this session. */
export function runEvalCancel(args: unknown, options: EvalHandleBridgeOptions): { cancelled: boolean } {
	const resolved = resolveHandle(parseSingleRef(args), options);
	return { cancelled: cancelResolved(resolved, new ToolAbortError("Cancelled by eval handle")) };
}
