// The manager's own rows: the payload its claim and its inspection return, its emptiness check, a skipped
// delivery's text queued again, the outcomes and snapshots it records, and a refused delivery copied to the
// owner's report, which takes the claim.
export interface AsyncJobManagerApi {
	getJob(id: string): AsyncJob | undefined;
	getRunningJobs(filter?: AsyncJobFilter): AsyncJob[];
	getRecentJobs(limit?: number, filter?: AsyncJobFilter): AsyncJob[];
	getAllJobs(filter?: AsyncJobFilter): AsyncJob[];
	getDeliveryState(filter?: AsyncJobFilter): AsyncJobDeliveryState;
	claimResult(ref: AsyncJobResultRef, claimant: ResultClaimant): ResultClaim;
	inspectResult(ref: AsyncJobResultRef, viewer: ResultViewer): ResultInspection;
}

interface AsyncJobDelivery {
	jobId: string;
	registration: string | undefined;
	text: string;
	ownerId?: string;
	ownerInstanceId?: string;
	jobSnapshot: Pick<AsyncJob, "type" | "status" | "structured" | "agentId">;
}

export function reportUndeliveredOwnerResult(
	job: Pick<AsyncJob, "id" | "ownerId" | "ownerInstanceId" | "agentId"> & { registration?: string | undefined },
	manager: Pick<AsyncJobManagerApi, "claimResult">,
): void {
	if (job.ownerInstanceId === undefined || job.ownerId === undefined) return;
	const ref = { id: job.id, registration: job.registration };
	void sendUnconfirmedOwnerReport(job.ownerId, () => manager.claimResult(ref, REPORT_CLAIMANT));
}

function payloadOf(job: AsyncJob): JobResultPayload {
	return {
		...(job.resultText !== undefined ? { text: job.resultText } : {}),
		...(job.errorText !== undefined ? { error: job.errorText } : {}),
		...(job.structured ? { structured: job.structured } : {}),
	};
}

export class AsyncJobManager implements AsyncJobManagerApi {
	readonly #jobs = new Map<string, AsyncJob>();
	readonly #claims = new Map<string, ResultClaimRoute>();
	readonly #deliveries: AsyncJobDelivery[] = [];

	register(job: AsyncJob, run: () => Promise<string | AsyncJobRunResult>): void {
		void run().then(
			outcome => {
				const text = typeof outcome === "string" ? outcome : outcome.text;
				const structured = typeof outcome === "string" ? undefined : outcome.structured;
				if (structured) job.structured = structured;
				job.resultText = text;
				this.#enqueueDelivery(job, text);
			},
			error => {
				if (error instanceof AsyncJobError && error.structured) job.structured = error.structured;
				const errorText = error instanceof Error ? error.message : String(error);
				job.errorText = errorText;
				this.#enqueueDelivery(job, errorText);
			},
		);
	}

	publishCompleted(id: string, result: AsyncJobRunResult): void {
		this.#jobs.set(id, { id, status: "completed", resultText: result.text, structured: result.structured });
	}

	backgroundJob(job: AsyncJob): void {
		this.#enqueueDelivery(job, job.status === "completed" ? (job.resultText ?? "") : (job.errorText ?? ""));
	}

	unwatchJobs(job: AsyncJob): void {
		this.#enqueueDelivery(job, job.status === "completed" ? (job.resultText ?? "") : (job.errorText ?? ""));
	}

	getJob(id: string): AsyncJob | undefined {
		return this.#jobs.get(id);
	}

	claimResult(ref: AsyncJobResultRef, claimant: ResultClaimant): ResultClaim {
		const job = this.#jobs.get(ref.id);
		if (!job || this.#resultRefusal(job)) return { won: false, reason: "empty" };
		this.#claims.set(job.id, claimant.route);
		const won = (): ResultClaim => ({ won: true, payload: payloadOf(job) });
		return won();
	}

	inspectResult(ref: AsyncJobResultRef, _viewer: ResultViewer): ResultInspection {
		const job = this.#jobs.get(ref.id);
		return job && !this.#resultRefusal(job) ? { visible: true, payload: payloadOf(job) } : { visible: false };
	}

	#resultRefusal(job: AsyncJob): "empty" | undefined {
		return job.resultText === undefined && job.errorText === undefined ? "empty" : undefined;
	}

	#enqueueDelivery(job: AsyncJob, text: string): void {
		this.#deliveries.push({ jobId: job.id, text, jobSnapshot: { type: job.type, structured: job.structured } });
	}

	#deliverDelivery(delivery: AsyncJobDelivery, sink: AsyncJobDeliverySink | undefined): Promise<void> {
		if (delivery.ownerId !== undefined && delivery.ownerInstanceId === undefined) {
			reportUndeliveredOwnerResult({ ...delivery, id: delivery.jobId, agentId: delivery.jobSnapshot.agentId }, this);
			return Promise.resolve();
		}
		if (!sink) {
			reportUndeliveredOwnerResult({ ...delivery, id: delivery.jobId, agentId: delivery.jobSnapshot.agentId }, this);
			return Promise.resolve();
		}
		return sink(delivery);
	}

	#reconstructEvictedJob(delivery: AsyncJobDelivery): AsyncJob {
		const snapshot = delivery.jobSnapshot;
		return { id: delivery.jobId, status: "completed", resultText: delivery.text, structured: snapshot.structured };
	}
}
