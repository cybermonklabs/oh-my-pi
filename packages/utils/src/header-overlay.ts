/**
 * Set and remove header fields by name, case-insensitively, without changing
 * the container: custom fetches and request wrappers index plain objects and
 * pairs by name, so normalizing them into `Headers` would break them.
 *
 * - A plain object (or `undefined`) returns a plain-object copy. Untouched
 *   names keep their casing and insertion order; a set replaces the first
 *   case-insensitive match in place under the set's casing, drops the other
 *   casings, or appends; a remove deletes every casing.
 * - Pairs return new pairs by the same rules.
 * - `Headers` returns a new `Headers`.
 *
 * A name in both `set` and `remove` is set.
 */
export function overlayHeaders(headers: Headers, set?: Record<string, string>, remove?: readonly string[]): Headers;
export function overlayHeaders(
	headers: string[][],
	set?: Record<string, string>,
	remove?: readonly string[],
): string[][];
export function overlayHeaders(
	headers: Record<string, string> | undefined,
	set?: Record<string, string>,
	remove?: readonly string[],
): Record<string, string>;
export function overlayHeaders(
	headers: RequestInit["headers"],
	set?: Record<string, string>,
	remove?: readonly string[],
): NonNullable<RequestInit["headers"]>;
export function overlayHeaders(
	headers: RequestInit["headers"],
	set: Record<string, string> = {},
	remove: readonly string[] = [],
): NonNullable<RequestInit["headers"]> {
	if (headers instanceof Headers) {
		const result = new Headers(headers);
		for (const name of remove) result.delete(name);
		for (const name in set) result.set(name, set[name]);
		return result;
	}
	if (Array.isArray(headers)) {
		return overlayEntries(
			headers.map(([name, value]) => [name, value] as const),
			set,
			remove,
		);
	}
	return Object.fromEntries(overlayEntries(Object.entries(headers ?? {}), set, remove));
}

function overlayEntries<V>(
	entries: Iterable<readonly [string, V]>,
	set: Record<string, string>,
	remove: readonly string[],
): Array<[string, V | string]> {
	const pending = new Map<string, [string, string]>();
	for (const name in set) pending.set(name.toLowerCase(), [name, set[name]]);
	const dropped = new Set(remove.map(name => name.toLowerCase()));
	for (const lower of pending.keys()) dropped.add(lower);
	const result: Array<[string, V | string]> = [];
	for (const [name, value] of entries) {
		const lower = name.toLowerCase();
		const replacement = pending.get(lower);
		if (replacement) {
			result.push(replacement);
			pending.delete(lower);
		} else if (!dropped.has(lower)) {
			result.push([name, value]);
		}
	}
	result.push(...pending.values());
	return result;
}
