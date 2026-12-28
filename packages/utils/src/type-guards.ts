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
 * `DOMException`'s own `name` getter. As a Web IDL attribute getter it throws for any receiver that is not a real
 * DOMException.
 */
const domExceptionNameGetter =
	typeof DOMException === "function"
		? Object.getOwnPropertyDescriptor(DOMException.prototype, "name")?.get
		: undefined;

/**
 * Whether `value` is a real `DOMException`, such as the `AbortError` an aborted signal throws. Web IDL makes it a
 * native error, but `Error.isError` answers `false` for it in Bun, and its `Object.prototype.toString` tag is
 * `[object DOMException]`. A Proxy or an object made from its prototype fails the getter's brand check.
 */
function isDOMException(value: unknown): boolean {
	if (!domExceptionNameGetter || typeof value !== "object" || value === null) return false;
	try {
		domExceptionNameGetter.call(value);
		return true;
	} catch {
		return false;
	}
}

export function toError(value: unknown): Error {
	try {
		const isError =
			(Error.isError?.(value) ??
				(value instanceof Error && Object.prototype.toString.call(value) === "[object Error]")) ||
			isDOMException(value);
		return isError ? (value as Error) : new Error(String(value));
	} catch {
		return new Error("Thrown value cannot be converted to text", { cause: value });
	}
}
