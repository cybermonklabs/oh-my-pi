/** Eval job records link an owed parent entry to the result of that exact child turn. */
import type { ToolCallClaim, ToolCallReceipt } from "@oh-my-pi/pi-agent-core";
import { isRecord, stringProperty } from "@oh-my-pi/pi-utils";
import type { AsyncJobManagerApi } from "../async";
import {
	type ClaimToken,
	type JobIncarnation,
	type ResultId,
	type ResultIdentity,
	type ResultOwnerIdentity,
	type ResultPayload,
	sameResultOwner,
} from "../async/result-custody";
import type { SessionEntry } from "../session/session-entries";
import type { ToolSession } from "../tools";

export function readEvalAggregateHandovers(entry: SessionEntry): EvalResultMarker[] {
	if (
		entry.type !== "custom" ||
		entry.customType !== EVAL_AGENT_JOB_CUSTOM_TYPE ||
		!isRecord(entry.data) ||
		entry.data.state !== "delivered"
	)
		return [];
	const receipts: readonly unknown[] = Array.isArray(entry.data.receipts) ? entry.data.receipts : [entry.data];
	const handovers: EvalResultMarker[] = [];
	for (const receipt of receipts) {
		if (
			!isRecord(receipt) ||
			!stringProperty(receipt, "resultId") ||
			!stringProperty(receipt, "jobIncarnation") ||
			!Array.isArray(receipt.handovers)
		)
			return [];
		for (const record of receipt.handovers) {
			if (!isRecord(record)) return [];
			const agentId = stringProperty(record, "agentId");
			const durableRunId = stringProperty(record, "durableRunId");
			const handedAt = record.handedAt;
			if (!agentId || !durableRunId || typeof handedAt !== "number" || !Number.isFinite(handedAt)) return [];
			handovers.push({ agentId, durableRunId, handedAt });
		}
	}
	return handovers;
}

/** Custom entry type of an eval job record: an `agent()` job's, a bridged `tool.task` background spawn's, or a work pool worker's. */
export const EVAL_AGENT_JOB_CUSTOM_TYPE = "eval-agent-job";

/** `owed`: spawned, its result not yet handed to the session; `delivered`: handed over, or being handed over. */
export type EvalAgentJobState = "owed" | "delivered";

/** The exact child turn and handover time that an accepted eval reply records. */
export interface EvalResultMarker {
	readonly agentId: string;
	readonly durableRunId: string;
	readonly handedAt: number;
}

/** One state change of the eval job whose subagent is `agentId`. */
export interface EvalAgentJobRecord {
	agentId: string;
	state: EvalAgentJobState;
	/**
	 * With `owed`: the parent's top-level calls the run is owed for, when they differ from the one its
	 * spawn record names (a kept-alive work pool worker's later batch, whose items later `eval` calls
	 * pushed). `omp --restore` matches the run to a cut-off call by its latest `owed` record's calls.
	 */
	spawnCallIds?: string[];
	/** With a keyed `delivered` record, the entry ID of the matching `owed` record. */
	durableRunId?: string;
	/**
	 * With `delivered`: when the result was handed over (epoch ms), when that was earlier than the
	 * record: a work pool's drain, whose aggregate result a bridged `tool.wait` or kill takes later.
	 * `omp --restore` settles the run at this time, so a turn a kept-alive worker began after the
	 * drain stays owed.
	 */
	handedAt?: number;
}

/**
 * Appends `state` for each of `agentIds` to `session`'s transcript, then waits until the records
 * are on disk, and returns the appended entries' ids (a work pool keeps those of its `owed` records,
 * to find the sessions that hold its spawns). Nothing is written or flushed for no ids or a session
 * without a transcript. An `owed` record names `spawnCallIds` when given.
 */
export async function recordEvalAgentJobs(
	session: ToolSession,
	agentIds: readonly string[],
	state: EvalAgentJobState,
	spawnCallIds?: readonly string[],
	onAppended?: (entryIds: readonly string[]) => void,
): Promise<string[]> {
	return appendJobRecords(
		session,
		agentIds.map(agentId =>
			state === "owed" && spawnCallIds?.length
				? { agentId, state, spawnCallIds: [...spawnCallIds] }
				: { agentId, state },
		),
		onAppended,
	);
}

/** Appends `records` to `session`'s transcript and waits until they are on disk; returns the entries' ids. */
async function appendJobRecords(
	session: ToolSession,
	records: readonly EvalAgentJobRecord[],
	onAppended?: (entryIds: readonly string[]) => void,
): Promise<string[]> {
	const manager = session.sessionManager;
	if (!manager || records.length === 0) return [];
	const entryIds = records.map(record => manager.appendCustomEntry(EVAL_AGENT_JOB_CUSTOM_TYPE, record));
	onAppended?.(entryIds);
	await manager.flush();
	return entryIds;
}

const acceptedHandovers = new WeakMap<
	object,
	Map<ResultId, { owner: ResultOwnerIdentity; callId: string; jobIncarnation: JobIncarnation }>
>();

/** The call that published this result to the same owner. The cache holds no job data. */
export function evalHandoverCall(
	session: ToolSession,
	identity: ResultIdentity,
	owner: ResultOwnerIdentity,
): string | undefined {
	const accepted = acceptedHandovers.get(session.sessionManager ?? session)?.get(identity.resultId);
	return accepted && accepted.jobIncarnation === identity.jobIncarnation && sameResultOwner(accepted.owner, owner)
		? accepted.callId
		: undefined;
}

export function recordEvalHandoverCalls(
	session: ToolSession,
	claims: readonly ToolCallClaim[],
	owner: ResultOwnerIdentity,
	callId: string,
): void {
	const key = session.sessionManager ?? session;
	let accepted = acceptedHandovers.get(key);
	if (!accepted) acceptedHandovers.set(key, (accepted = new Map()));
	const recordedOwner = { ...owner, conversation: { ...owner.conversation } };
	for (const claim of claims) {
		const { resultId, jobIncarnation } = claim.token as ClaimToken;
		accepted.set(resultId, { owner: recordedOwner, callId, jobIncarnation });
	}
}

/** Register an exact claim immediately so any exit can release it. Only its receipt gets the payload. */
export function claimEvalHandover(
	receipt: ToolCallReceipt | undefined,
	manager: AsyncJobManagerApi,
	identity: ResultIdentity,
	owner: ResultOwnerIdentity,
	jobId: string,
	receiver: string,
): ResultPayload | undefined {
	if (!receipt || receipt.closed) return undefined;
	const claim = manager.claim(identity, receiver, owner);
	if (!claim) return undefined;
	const { token, payload } = claim;
	if (
		receipt.register({
			resultId: identity.resultId,
			jobId,
			token,
			abandon: () => manager.abandon(token),
			confirm: claims => manager.confirmClaims(claims.map(claim => claim.token as ClaimToken)),
		})
	) {
		return payload;
	}
	manager.abandon(token);
	return undefined;
}

/**
 * A subagent run a job report hands its caller, with its exact owed ID when present and its run-end
 * flags it records and, for a work pool's worker, when the pool drained (`handedAt`).
 */
export interface HandedRun {
	agentId: string;
	jobId: string;
	durableRunId?: string;
	aborted?: boolean;
	workerLost?: boolean;
	handedAt?: number;
}

/**
 * The settled subagent jobs a job report hands its caller: a `wait` tool result, or a kill's
 * (`write proc://<id>/kill` of a job that had settled, whose report lists the jobs as a `wait`
 * does). Each listed job that is no longer running and has a subagent (`agentUrlId`), with its job
 * id, and the subagents such a job's result hands over (its `agentResults`: a work pool's workers),
 * each keyed by the job, with its run-end flags and the time the report gives it (the drain's).
 */
export function waitHandedSubagents(details: unknown): HandedRun[] {
	if (!isRecord(details) || !Array.isArray(details.jobs)) return [];
	const handed: HandedRun[] = [];
	for (const job of details.jobs) {
		if (!isRecord(job) || job.status === "running") continue;
		const durableRunId = stringProperty(job, "durableRunId");
		const agentId =
			stringProperty(job, "agentId") ??
			(durableRunId || !Array.isArray(job.agentResults) ? stringProperty(job, "agentUrlId") : undefined);
		const jobId = stringProperty(job, "id");
		if (agentId && jobId) {
			handed.push({ agentId, jobId, ...(durableRunId ? { durableRunId } : {}) });
		}
		if (!jobId || !Array.isArray(job.agentResults)) continue;
		for (const result of job.agentResults) {
			if (!isRecord(result)) continue;
			const id = stringProperty(result, "id");
			if (!id) continue;
			const durableRunId = stringProperty(result, "durableRunId");
			handed.push({
				agentId: id,
				jobId,
				...(durableRunId ? { durableRunId } : {}),
				...(result.aborted === true ? { aborted: true } : {}),
				...(result.workerLost === true ? { workerLost: true } : {}),
				...(typeof result.handedAt === "number" && Number.isFinite(result.handedAt)
					? { handedAt: result.handedAt }
					: {}),
			});
		}
	}
	return handed;
}

/** The eval `agent()` job record `entry` holds; undefined for any other entry. */
export function readEvalAgentJobRecord(entry: SessionEntry): EvalAgentJobRecord | undefined {
	if (entry.type !== "custom" || entry.customType !== EVAL_AGENT_JOB_CUSTOM_TYPE) return undefined;
	const { data } = entry;
	if (!isRecord(data) || typeof data.agentId !== "string") return undefined;
	if (data.state !== "owed" && data.state !== "delivered") return undefined;
	const record: EvalAgentJobRecord = { agentId: data.agentId, state: data.state };
	if (data.state === "delivered") {
		const durableRunId = stringProperty(data, "durableRunId");
		if (durableRunId) {
			if (
				!stringProperty(data, "resultId") ||
				!stringProperty(data, "jobIncarnation") ||
				typeof data.handedAt !== "number" ||
				!Number.isFinite(data.handedAt)
			)
				return undefined;
			record.durableRunId = durableRunId;
		}
	}
	const calls = Array.isArray(data.spawnCallIds)
		? data.spawnCallIds.filter((call): call is string => typeof call === "string")
		: [];
	if (calls.length > 0) record.spawnCallIds = calls;
	if (data.state === "delivered" && typeof data.handedAt === "number" && Number.isFinite(data.handedAt)) {
		record.handedAt = data.handedAt;
	}
	return record;
}
