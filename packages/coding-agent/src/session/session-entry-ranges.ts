import type { FileEntry } from "./session-entries";

/** Exact physical bytes of a stored JSONL line, including its whitespace and line ending. */
export interface StoredSessionLine {
	readonly start: number;
	readonly bytes: number;
}

// A line's digest is kept beside its record, by the record's identity: a record goes into resume records and other
// JSON a store writes, which a digest has no place in.
const lineDigests = new WeakMap<StoredSessionLine, bigint>();

/** The digest of a stored line's bytes, its line ending included: `bytes` as stored, or as UTF-8 text. */
export function lineBytesDigest(bytes: Uint8Array | string): bigint {
	return BigInt(Bun.hash.wyhash(typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes));
}

/** `line`, with the digest of `bytes` (the line's bytes as stored, its line ending included) kept for it. */
export function withLineDigest(line: StoredSessionLine, bytes: Uint8Array | string): StoredSessionLine {
	lineDigests.set(line, lineBytesDigest(bytes));
	return line;
}

/**
 * The digest kept for `line` ({@link withLineDigest}), where its reader or writer had its bytes: what tells a line
 * another writer rewrote in place from the one this manager knows. `undefined` when none was kept.
 */
export function storedLineDigest(line: StoredSessionLine): bigint | undefined {
	return lineDigests.get(line);
}

// Parsing keeps provenance off the JSON objects. Migration, patching and cold conversion keep the same object.
const parsedLines = new WeakMap<object, StoredSessionLine>();

export function rememberStoredSessionLine(entry: FileEntry, line: StoredSessionLine): void {
	parsedLines.set(entry, line);
}

export function storedSessionLine(entry: FileEntry): StoredSessionLine | undefined {
	return parsedLines.get(entry);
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
