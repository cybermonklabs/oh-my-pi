// A failed request's `errorText`, no job row.
export class BrowserNetworkManager {
	readonly #records = new Map<string, NetworkRecord>();

	#onRequestFailed = (request: Request): void => {
		const record = this.#records.get(request.id);
		if (!record) return;
		record.failureText ??= request.failure()?.errorText ?? "request failed";
	};
}
