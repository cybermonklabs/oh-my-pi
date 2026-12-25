/**
 * A session storage that counts the bytes it reads for chosen paths, at the storage layer: every method whose name
 * starts with `read` (whole reads, ranges, heads, slices, chunk streams, the synchronous ones) is counted by what it
 * returns for a path `counted` accepts. Strings count their UTF-8 bytes, byte arrays their length, a stream each chunk
 * as it is read, and a record, a list or a map the strings and bytes it holds.
 */
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

/** The bytes `value`, a read's answer, holds. */
function bytesOf(value: unknown): number {
	if (typeof value === "string") return Buffer.byteLength(value, "utf8");
	if (value instanceof Uint8Array) return value.byteLength;
	if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + bytesOf(item), 0);
	if (value instanceof Map) return [...value.values()].reduce((sum: number, item) => sum + bytesOf(item), 0);
	if (typeof value === "object" && value !== null) {
		const { text, bytes } = value as { text?: unknown; bytes?: unknown };
		return bytesOf(text) + bytesOf(bytes);
	}
	return 0;
}

/** `storage` behind a proxy whose reads of the paths `counted` accepts add to {@link CountingStorage.bytes}. */
export interface CountingStorage<T extends SessionStorage> {
	storage: T;
	/** The bytes read so far. */
	bytes(): number;
	/** The paths a counted read named, in order. */
	paths(): string[];
	reset(): void;
}

export function countingStorage<T extends SessionStorage>(
	storage: T,
	counted: (path: string) => boolean,
): CountingStorage<T> {
	let bytes = 0;
	const paths: string[] = [];
	const add = (value: unknown) => {
		bytes += bytesOf(value);
		return value;
	};
	const count = (value: unknown): unknown => {
		if (value instanceof Promise) return value.then(count);
		if (typeof value === "object" && value !== null && Symbol.asyncIterator in value) {
			const source = value as AsyncIterable<unknown>;
			return (async function* () {
				for await (const chunk of source) yield add(chunk);
			})();
		}
		return add(value);
	};
	const proxy = new Proxy(storage, {
		get(target, property) {
			const value = Reflect.get(target, property, target) as unknown;
			if (typeof value !== "function") return value;
			if (typeof property !== "string" || !property.startsWith("read")) return value.bind(target);
			return (...args: unknown[]) => {
				const result = value.apply(target, args) as unknown;
				const named = Array.isArray(args[0]) ? (args[0] as unknown[]) : [args[0]];
				const hit = named.filter((item): item is string => typeof item === "string" && counted(item));
				if (hit.length === 0) return result;
				paths.push(...hit);
				return count(result);
			};
		},
	});
	return {
		storage: proxy,
		bytes: () => bytes,
		paths: () => [...paths],
		reset: () => {
			bytes = 0;
			paths.length = 0;
		},
	};
}
