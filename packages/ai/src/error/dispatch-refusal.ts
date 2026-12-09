/** Errors with which a dispatch hold refused a live request's send ({@link isDispatchRefusal}). */
const dispatchRefusals = new WeakSet<object>();

/**
 * Marks `error`, a dispatch hold's rejection of a send while its request was live, as that hold's refusal. A refusal
 * is the caller's answer, not a transport failure: no retry layer and no transport fallback sends the request again,
 * whatever its message reads like.
 */
export function markDispatchRefusal(error: unknown): void {
	if (typeof error === "object" && error !== null) dispatchRefusals.add(error);
}

/** Whether `error` is a dispatch hold's refusal of a send ({@link markDispatchRefusal}). */
export function isDispatchRefusal(error: unknown): boolean {
	return typeof error === "object" && error !== null && dispatchRefusals.has(error);
}
