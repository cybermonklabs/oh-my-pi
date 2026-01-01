// The manager holds each row's result beside the row, in a map only this module reads: its claim and its inspection
// return it, its emptiness check reads it, a delivery's text comes from it, and a refused delivery's owner report
// takes the claim.
export interface AsyncJobManagerApi {
	getJob(id: string): AsyncJob | undefined;
	claimResult(ref: AsyncJobResultRef, claimant: ResultClaimant): ResultClaim;
	inspectResult(ref: AsyncJobResultRef, viewer: ResultViewer): ResultInspection;
}

const rowResults = new WeakMap<AsyncJob, RowResult>();

function recordResult(job: AsyncJob, result: RowResult): void {
	rowResults.set(job, { ...rowResults.get(job), ...result });
}

function payloadOf(job: AsyncJob): JobResultPayload {
	const result = rowResults.get(job);
	return { ...(result?.text !== undefined ? { text: result.text } : {}) };
}

export function reportUndeliveredOwnerResult(
	job: Pick<AsyncJob, "id" | "ownerId" | "ownerInstanceId"> & { registration?: string | undefined },
	manager: Pick<AsyncJobManagerApi, "claimResult">,
): void {
	if (job.ownerInstanceId === undefined || job.ownerId === undefined) return;
	const ref = { id: job.id, registration: job.registration };
	void sendUnconfirmedOwnerReport(job.ownerId, () => manager.claimResult(ref, REPORT_CLAIMANT));
}

export class AsyncJobManager implements AsyncJobManagerApi {
	readonly #jobs = new Map<string, AsyncJob>();
	readonly #deliveries: Array<{ jobId: string; text: string }> = [];

	publishCompleted(job: AsyncJob, result: AsyncJobRunResult): void {
		this.#jobs.set(job.id, job);
		recordResult(job, { text: result.text, structured: result.structured });
		this.#enqueueDelivery(job);
	}

	getJob(id: string): AsyncJob | undefined {
		return this.#jobs.get(id);
	}

	claimResult(ref: AsyncJobResultRef, _claimant: ResultClaimant): ResultClaim {
		const job = this.#jobs.get(ref.id);
		if (!job) return { won: false, reason: "gone" };
		const refusal = this.#resultRefusal(job);
		return refusal ? { won: false, reason: refusal } : { won: true, payload: payloadOf(job) };
	}

	inspectResult(ref: AsyncJobResultRef, _viewer: ResultViewer): ResultInspection {
		const job = this.#jobs.get(ref.id);
		if (!job) return { visible: false, reason: "gone" };
		const refusal = this.#resultRefusal(job);
		return refusal ? { visible: false, reason: refusal } : { visible: true, payload: payloadOf(job) };
	}

	#resultRefusal(job: AsyncJob): "empty" | undefined {
		const result = rowResults.get(job);
		return result?.text === undefined && result?.error === undefined ? "empty" : undefined;
	}

	#enqueueDelivery(job: AsyncJob): void {
		const result = rowResults.get(job);
		this.#deliveries.push({ jobId: job.id, text: (job.status === "completed" ? result?.text : result?.error) ?? "" });
	}
}
