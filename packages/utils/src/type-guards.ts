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
 * Whether `value` is a native error, from this realm or another (a `node:vm` context, a worker): the
 * engine's `Error.isError` where it has one, else an `Error` instance that also brands as one. A plain
 * `instanceof Error` misses an error made in another realm, whose `Error` is another constructor.
 */
export function isError(value: unknown): value is Error {
	return (
		Error.isError?.(value) ?? (value instanceof Error && Object.prototype.toString.call(value) === "[object Error]")
	);
}

export function toError(value: unknown): Error {
	try {
		return isError(value) ? value : new Error(String(value));
	} catch {
		return new Error("Thrown value cannot be converted to text", { cause: value });
	}
}
