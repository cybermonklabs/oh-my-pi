// A worker's copy of main's row, which carries no result, its manager's inspection asked of main by name, and a
// refused delivery's report.
export class RemoteAsyncJob {
	readonly id: string;
	readonly status: AsyncJob["status"];

	constructor(wire: AsyncJobWire) {
		this.id = wire.id;
		this.status = wire.status;
	}
}

export class RemoteAsyncJobManager {
	readonly #remote: RemoteObject<AsyncJobManagerProtocol>;

	constructor(remote: RemoteObject<AsyncJobManagerProtocol>) {
		this.#remote = remote;
	}

	getJob(id: string): RemoteAsyncJob | undefined {
		const wire = this.#remote.callSync("getJob", id);
		return wire ? new RemoteAsyncJob(wire) : undefined;
	}

	inspectResult(ref: AsyncJobResultRef, viewer: ResultViewer): ResultInspection {
		return this.#remote.callSync("inspectResult", ref, { instanceId: viewer.instanceId });
	}

	registerDeliverySink(sink: AsyncJobDeliverySink, ownerId: string): void {
		this.#remote.callSync("registerDeliverySink", (jobId: string, text: string) => {
			const row = this.getJob(jobId);
			if (row && !sinkTakesJob(row)) {
				reportUndeliveredOwnerResult({ ...row, ownerId: row.ownerId ?? ownerId }, this);
				return DELIVERY_REFUSED;
			}
			return sink(jobId, text, row);
		});
	}
}
