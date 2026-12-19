import type { FileEntry } from "./session-entries";

/** Exact physical bytes of a stored JSONL line, including its whitespace and line ending. */
export interface StoredSessionLine {
	readonly start: number;
	readonly bytes: number;
}

// Parsing keeps provenance off the JSON objects. Migration, patching and cold conversion keep the same object.
const parsedLines = new WeakMap<object, StoredSessionLine>();

export function rememberStoredSessionLine(entry: FileEntry, line: StoredSessionLine): void {
	parsedLines.set(entry, line);
}

export function storedSessionLine(entry: FileEntry): StoredSessionLine | undefined {
	return parsedLines.get(entry);
}

/** Proofs of stored lines are sums of their lines' terms modulo this: 52 bits, exact in a double. */
export const STORED_LINE_PROOF_MODULUS = 2 ** 52;
const LINE_HASH_MASK = BigInt(STORED_LINE_PROOF_MODULUS - 1);

/**
 * A stored line with the hash of its bytes in a private field: a state that stores a line's range stores no hash, and a
 * comparison of ranges sees none. The field costs a line 16 bytes, where a WeakMap entry or a symbol property costs 32.
 */
class HashedStoredLine implements StoredSessionLine {
	readonly #hash: number;
	constructor(
		readonly start: number,
		readonly bytes: number,
		hash: number,
	) {
		this.#hash = hash;
	}

	static hashOf(line: StoredSessionLine): number | undefined {
		return #hash in line ? line.#hash : undefined;
	}
}

/**
 * The stored line `[start, start + bytes)` whose bytes before its line ending are `content`, with the 52-bit wyhash of
 * that content ({@link storedLineHash}). Each reader and writer that records a line hashes the bytes it already holds.
 */
export function hashedStoredLine(start: number, bytes: number, content: string | Uint8Array): StoredSessionLine {
	return new HashedStoredLine(start, bytes, Number(Bun.hash.wyhash(content) & LINE_HASH_MASK));
}

export function storedLineHash(line: StoredSessionLine): number | undefined {
	return HashedStoredLine.hashOf(line);
}

/**
 * The term of the line at `start` of `bytes` bytes whose content hashes to `hash`, in a proof of a stretch of stored
 * lines: the hash bound to the line's place and size, so a proof changes when a line's bytes change, and when lines
 * of equal size trade places.
 */
export function storedLineTerm(start: number, bytes: number, hash: number): number {
	return Number(Bun.hash.wyhash(`${hash}:${bytes}`, BigInt(start)) & LINE_HASH_MASK);
}

/** `proof` with the term of one more line added. */
export function addStoredLineTerm(proof: number, term: number): number {
	return (proof + term) % STORED_LINE_PROOF_MODULUS;
}

/** Shared validation at the physical range-read boundary; never allow a rounded or wrapping byte budget. */
export function assertStoredSessionRange(start: number, bytes: number): void {
	if (
		!Number.isSafeInteger(start) ||
		start < 0 ||
		!Number.isSafeInteger(bytes) ||
		bytes < 0 ||
		!Number.isSafeInteger(start + bytes)
	) {
		throw new RangeError("Stored session ranges require nonnegative safe-integer offsets and lengths");
	}
}

/** Coalesce only the permitted gaps; the total is the exact physical byte budget, including those gaps. */
export function coalesceStoredSessionLines(
	lines: Iterable<StoredSessionLine>,
	maxGap: number,
): { ranges: StoredSessionLine[]; bytes: number } {
	assertStoredSessionRange(0, maxGap);
	const sorted = Array.from(lines).sort((a, b) => a.start - b.start);
	const ranges: StoredSessionLine[] = [];
	let bytes = 0;
	for (const line of sorted) {
		assertStoredSessionRange(line.start, line.bytes);
		const previous = ranges.at(-1);
		if (previous && line.start <= previous.start + previous.bytes + maxGap) {
			const end = Math.max(previous.start + previous.bytes, line.start + line.bytes);
			bytes += end - previous.start - previous.bytes;
			ranges[ranges.length - 1] = { start: previous.start, bytes: end - previous.start };
		} else {
			ranges.push(line);
			bytes += line.bytes;
		}
	}
	return { ranges, bytes };
}
