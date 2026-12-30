/** The `String` built-in as this module loaded it, so a thrown value that replaces the global cannot break the conversion. */
const nativeString = String;

/**
 * The text of a thrown value: exactly what `String(value)` returns whenever that works, for an `Error` too
 * ("TypeError: message"). Never throws: a value that `String()` cannot convert (a null-prototype object, a throwing
 * `toString` or `message` getter, a revoked Proxy) gives a fixed text.
 */
export function errorText(value: unknown): string {
	try {
		return nativeString(value);
	} catch {
		return "[unprintable thrown value]";
	}
}
