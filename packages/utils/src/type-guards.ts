export function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Whether `value` is an array of strings (an empty one included). */
export function isStringList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

/** Whether `value` is an object or an array, not `null`: what a walk over JSON-shaped data goes into. */
export function isNonNullObject(value: unknown): value is object {
	return typeof value === "object" && value !== null;
}

/** Whether `value`'s prototype is `Object.prototype` or `null`: an object as `JSON.parse` makes one, not a class instance, `Date` or `Map`. */
export function isJsonRecord(value: object): value is Record<string, unknown> {
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/** Reads an own string-valued property without invoking accessors. */
export function stringProperty(value: object, key: string): string | undefined {
	const field = Object.getOwnPropertyDescriptor(value, key)?.value;
	return typeof field === "string" ? field : undefined;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
	return isRecord(value) ? value : null;
}

/**
 * Message text of a thrown value: `Error.message` for errors, `String(value)` otherwise.
 * `String()` can itself throw (a null-prototype object, a throwing `toString`); that error propagates.
 */
export function errorMessage(value: unknown): string {
	return value instanceof Error ? value.message : String(value);
}

/** The `Error` and `String` built-ins as this module loaded them, so a thrown value that replaces a global cannot break the conversion. */
const NativeError = Error;
const nativeString = String;

/**
 * A thrown value as an `Error`. Never throws itself: a value `String()` rejects (a null-prototype object,
 * a throwing `toString`) becomes a generic error, so a catch block converting it cannot mask the original.
 */
export function toError(value: unknown): Error {
	try {
		return value instanceof NativeError ? value : new NativeError(nativeString(value));
	} catch {
		return new NativeError("Non-error value thrown");
	}
}

/**
 * The message of a thrown value, for a log line or a report. Never throws: reading a message can itself throw (a getter
 * that throws, a value that `String()` rejects), and that must not replace the error being reported.
 */
export function safeErrorMessage(value: unknown): string {
	try {
		return nativeString(toError(value).message);
	} catch {
		return "(the error's message could not be read)";
	}
}

/**
 * The errors in `error` that `matches` accepts: `error` itself, what an AggregateError holds (`errors`) and each
 * `cause`, at any depth, depth first, an AggregateError's errors before its cause. A teardown that runs several steps
 * rejects with one AggregateError of what they threw, and an error can carry another as its `cause`: a check for one
 * failure finds it wherever it is. A match is not searched further. Never throws: a value met again (a cycle) is
 * skipped, and a property that cannot be read, or a `matches` that throws, counts as nothing found there.
 */
export function findErrors(error: unknown, matches: (candidate: unknown) => boolean): unknown[] {
	const found: unknown[] = [];
	const seen = new Set<unknown>();
	const pending: unknown[] = [error];
	while (pending.length > 0) {
		const candidate = pending.pop();
		if (seen.has(candidate)) continue;
		seen.add(candidate);
		let matched = false;
		try {
			matched = matches(candidate);
		} catch {
			// A check that throws found nothing here; what the candidate holds is still searched.
		}
		if (matched) {
			found.push(candidate);
			continue;
		}
		const inner = innerErrors(candidate);
		for (let index = inner.length - 1; index >= 0; index--) pending.push(inner[index]);
	}
	return found;
}

/** What `value` holds, for {@link findErrors}: an AggregateError's `errors`, then a `cause`. Never throws. */
function innerErrors(value: unknown): unknown[] {
	if (!isNonNullObject(value)) return [];
	const inner: unknown[] = [];
	try {
		if (value instanceof AggregateError && Array.isArray(value.errors)) inner.push(...value.errors);
	} catch {
		// Errors that cannot be read hold nothing to search.
	}
	try {
		if ("cause" in value) inner.push(value.cause);
	} catch {
		// Nor does a cause that cannot be read.
	}
	return inner;
}
