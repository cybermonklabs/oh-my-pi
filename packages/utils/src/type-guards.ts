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
 * Brand checks for the runtime's own error classes that `Error.isError` answers `false` for in Bun 1.4.5, though each
 * instance is `instanceof Error`: `DOMException` (the `AbortError` an aborted signal throws), `ResolveMessage` (what
 * `import()` or `require()` of a missing module throws) and `BuildMessage` (a build or transpile error). Each is the
 * class's own accessor, which throws for any receiver that is not a real instance, so a Proxy, a plain object or an
 * object made from the prototype fails it. A class or accessor the runtime does not have is left out.
 */
const runtimeErrorBrandChecks = (
	[
		["DOMException", "name"],
		["ResolveMessage", "message"],
		["BuildMessage", "message"],
	] as const
).flatMap(([className, key]) => {
	const ctor: unknown = Reflect.get(globalThis, className);
	const get = typeof ctor === "function" ? Object.getOwnPropertyDescriptor(ctor.prototype, key)?.get : undefined;
	return get ? [get] : [];
});

/** Whether `value` is an `Error` and a real instance of one of the classes {@link runtimeErrorBrandChecks} names. */
function isRuntimeError(value: unknown): boolean {
	if (!(value instanceof Error)) return false;
	return runtimeErrorBrandChecks.some(get => {
		try {
			get.call(value);
			return true;
		} catch {
			return false;
		}
	});
}

export function toError(value: unknown): Error {
	try {
		const isError =
			(Error.isError?.(value) ??
				(value instanceof Error && Object.prototype.toString.call(value) === "[object Error]")) ||
			isRuntimeError(value);
		return isError ? (value as Error) : new Error(String(value));
	} catch {
		return new Error("Thrown value cannot be converted to text", { cause: value });
	}
}
