// The yield queue's injection takes the result's claim as it builds the message, and reads only its payload; an
// entry whose claim it did not win is refused, never read from the delivery's snapshot.
export class AgentSession {
	readonly #queue: YieldQueue;

	constructor(manager: AsyncJobManagerApi, instanceId: string) {
		this.#queue = new YieldQueue({
			build: (entries, refuse) =>
				buildAsyncResultBatchMessage(
					entries.flatMap(entry => {
						const claim = manager.claimResult(
							{ id: entry.jobId, registration: entry.job?.registration },
							{ route: "delivery", instanceId },
						);
						if (claim.won) {
							return [claim.payload.structured ? { ...entry, structured: claim.payload.structured } : entry];
						}
						if (claim.reason === "empty") return [entry];
						refuse(entry, new Error(claim.reason));
						return [];
					}),
				),
		});
	}
}
