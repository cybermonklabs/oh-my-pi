// A worker's copy of main's row, and its manager's inspection asked of main by name.
export class RemoteAsyncJob {
	readonly resultText?: string;
	readonly errorText?: string;

	constructor(wire: JobWire) {
		this.resultText = wire.resultText;
		this.errorText = wire.errorText;
	}
}

export class RemoteAsyncJobManager {
	readonly #remote: RemoteObject<AsyncJobManagerProtocol>;

	constructor(remote: RemoteObject<AsyncJobManagerProtocol>) {
		this.#remote = remote;
	}

	inspectResult(ref: AsyncJobResultRef, viewer: ResultViewer): ResultInspection {
		return this.#remote.callSync("inspectResult", ref, { instanceId: viewer.instanceId });
	}
}
