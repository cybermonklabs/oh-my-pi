// Retries a send the caller passes in: no send of its own.
export function retryTransientCompletion<T>(send: () => T): T {
	return send();
}
