// The manager's own rows: the payload its claim and its inspection return, its emptiness check, and a skipped
// delivery's text queued again.
function payloadOf(job: AsyncJob): JobResultPayload {
	return {
		...(job.resultText !== undefined ? { text: job.resultText } : {}),
		...(job.errorText !== undefined ? { error: job.errorText } : {}),
		...(job.structured ? { structured: job.structured } : {}),
	};
}

export class AsyncJobManager {
	readonly #jobs = new Map<string, AsyncJob>();
	readonly #claims = new Map<string, ResultClaimRoute>();
	readonly #deliveries: Array<{ jobId: string; text: string }> = [];

	settle(job: AsyncJob, outcome: string | Error): void {
		if (typeof outcome === "string") job.resultText = outcome;
		else job.errorText = outcome.message;
		this.#enqueueDelivery(job, typeof outcome === "string" ? outcome : outcome.message);
	}

	backgroundJob(job: AsyncJob): void {
		this.#enqueueDelivery(job, job.status === "completed" ? (job.resultText ?? "") : (job.errorText ?? ""));
	}

	unwatchJobs(job: AsyncJob): void {
		this.#enqueueDelivery(job, job.status === "completed" ? (job.resultText ?? "") : (job.errorText ?? ""));
	}

	claimResult(ref: AsyncJobResultRef, claimant: ResultClaimant): ResultClaim {
		const job = this.#jobs.get(ref.id);
		if (!job || this.#resultRefusal(job)) return { won: false, reason: "empty" };
		this.#claims.set(job.id, claimant.route);
		return { won: true, payload: payloadOf(job) };
	}

	inspectResult(ref: AsyncJobResultRef, _viewer: ResultViewer): ResultInspection {
		const job = this.#jobs.get(ref.id);
		return job && !this.#resultRefusal(job) ? { visible: true, payload: payloadOf(job) } : { visible: false };
	}

	#enqueueDelivery(job: AsyncJob, text: string): void {
		this.#deliveries.push({ jobId: job.id, text });
	}

	#resultRefusal(job: AsyncJob): "empty" | undefined {
		return job.resultText === undefined && job.errorText === undefined ? "empty" : undefined;
	}
}
