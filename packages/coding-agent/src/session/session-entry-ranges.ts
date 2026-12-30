import { entryRepresentation } from "./entry-ownership";

/** Exact physical bytes of a stored JSONL line, including its whitespace and line ending. */
export interface StoredSessionLine {
	readonly start: number;
	readonly bytes: number;
}

// Parsing keeps provenance off the JSON objects. Migration, patching and cold conversion keep the same object.
const parsedLines = new WeakMap<object, StoredSessionLine>();

export function rememberStoredSessionLine(entry: object, line: StoredSessionLine): void {
	parsedLines.set(entryRepresentation(entry), line);
}

export function storedSessionLine(entry: object): StoredSessionLine | undefined {
	return parsedLines.get(entryRepresentation(entry));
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
