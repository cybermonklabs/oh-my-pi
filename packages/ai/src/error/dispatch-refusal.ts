/**
 * What a dispatch hold or its probe threw (`DispatchHold`): the refusal of its request. Nothing was sent for it, and
 * nothing sends it again: the request ends on it, and every retry layer of this package (a transport retry, a
 * provider's resend, a fallback, a stream retry) reads {@link isDispatchRefusal} before it sends anything again. A
 * refusal is kept as the object the hold threw; a thrown primitive is carried as the `cause` of an `Error` with its
 * text.
 */
const refusals = new WeakSet<object>();

/** Each failed reply a provider built from a refusal, and that refusal ({@link dispatchRefusalOf}). */
const replyRefusals = new WeakMap<object, object>();

/**
 * The refusal of a request whose dispatch hold must be read in the step that puts it on the wire
 * (`DispatchHold.requiresWireRead`), on a route that cannot read it there: nothing was sent, and nothing sends it
 * again ({@link isDispatchRefusal}).
 */
export class WireReadUnsupportedError extends Error {
	/** The route that cannot read the hold at the wire. */
	readonly route: string;

	constructor(route: string) {
		super(
			`${route} cannot read the dispatch hold in the step that sends the request, and the hold requires that: the request was refused, and nothing was sent`,
		);
		this.name = "WireReadUnsupportedError";
		this.route = route;
	}
}

/** Records `thrown`, what a dispatch hold or its probe threw, as the refusal of its request, and returns the refusal. */
export function markDispatchRefusal(thrown: unknown): object {
	const refusal: object =
		(typeof thrown === "object" && thrown !== null) || typeof thrown === "function"
			? thrown
			: new Error(String(thrown), { cause: thrown });
	refusals.add(refusal);
	return refusal;
}

/**
 * The refusal `value` carries, else `undefined`: what a dispatch hold or its probe threw, the same object. `value` is
 * that error, an error that wraps it as a `cause` (an SDK's connection error, a transport's network wrapper), or the
 * failed reply a provider built from it (an `AssistantMessage` whose `stopReason` is `"error"` or `"aborted"`).
 *
 * `stream`, `streamSimple`, `complete` and `completeSimple` fail with the refusal itself (the stream throws it, its
 * `result()` rejects with it), so their callers need this only for a reply a provider function returned directly.
 */
export function dispatchRefusalOf(value: unknown): object | undefined {
	const seen = new Set<object>();
	let link: unknown = value;
	while (link !== null && (typeof link === "object" || typeof link === "function") && !seen.has(link)) {
		if (refusals.has(link)) return link;
		const recorded = replyRefusals.get(link);
		if (recorded !== undefined) return recorded;
		seen.add(link);
		link = "cause" in link ? link.cause : undefined;
	}
	return undefined;
}

/** Whether `value` carries a dispatch hold's refusal ({@link dispatchRefusalOf}): its request is never sent again. */
export function isDispatchRefusal(value: unknown): boolean {
	return dispatchRefusalOf(value) !== undefined;
}

/** Records `reply`, a failed reply a provider built from `error`, as carrying the refusal `error` carries. */
export function recordReplyRefusal(reply: object, error: unknown): void {
	const refusal = dispatchRefusalOf(error);
	if (refusal !== undefined) replyRefusals.set(reply, refusal);
}
