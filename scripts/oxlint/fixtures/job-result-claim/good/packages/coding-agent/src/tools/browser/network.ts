// A failed request's `errorText`, no job row.
export function recordFailure(record: NetworkRecord, request: Request): void {
	record.failureText ??= request.failure()?.errorText ?? "request failed";
}
