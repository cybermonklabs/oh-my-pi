/**
 * The header a project move writes for a session whose header names a moved path, and how that header replaces the
 * stored one. File storage rewrites the session file (`stageJournal` in project-move.ts); SQL storage rewrites the
 * parts of the session's row that hold the header and moves every later part by the bytes the header grew.
 */
import type { SessionHeader } from "./session-entries";
import { utf8PartEnd } from "./session-staging";

/** Where a project move puts a path: the path itself when the move does not touch it. */
export type MovePath = (value: string) => string;

/**
 * The largest part SQL storage stores for a full write, and for an append on MySQL, MariaDB and SQLite (`PART_BYTES`
 * in sql-session-storage.ts). The parts a header splice writes are no larger.
 */
export const HEADER_PART_BYTES = 1024 * 1024;

/** One stored part of a session: `bytes`, from byte `offset` of the session. */
export interface HeaderPart {
	offset: number;
	bytes: Uint8Array;
}

/**
 * The header a project move writes for a session whose stored header is `header`: `cwd` and each string entry of
 * `additionalDirectories` mapped by `rebase`, a string `parentSession` mapped by `moveFile`, every other field as it
 * is. No header when `cwd` is not a string, or when the move changes none of those fields.
 */
export function movedHeader(header: SessionHeader, rebase: MovePath, moveFile: MovePath): Buffer | undefined {
	if (typeof header.cwd !== "string") return undefined;
	const cwd = rebase(header.cwd);
	const additional = Array.isArray(header.additionalDirectories) ? header.additionalDirectories : undefined;
	const dirs = additional?.map(dir => (typeof dir === "string" ? rebase(dir) : dir));
	const parentSession =
		typeof header.parentSession === "string" ? moveFile(header.parentSession) : header.parentSession;
	if (
		cwd === header.cwd &&
		parentSession === header.parentSession &&
		!dirs?.some((dir, index) => dir !== additional?.[index])
	)
		return undefined;
	return Buffer.from(JSON.stringify({ ...header, cwd, parentSession, ...(dirs && { additionalDirectories: dirs }) }));
}

/**
 * The bytes every byte after the stored header range `start`..`end` moves by when `updated` replaces it: 0 when
 * `updated` fits the range (it is padded with spaces to the range's length), else how many bytes longer it is.
 */
export function headerDelta(updated: Uint8Array, start: number, end: number): number {
	return Math.max(0, updated.byteLength - (end - start));
}

/**
 * The parts of a session after `updated` replaces the stored header range `start`..`end`. `parts` must be contiguous,
 * in offset order, and hold the whole range. A header that fits the range is padded with spaces to its length, so no
 * offset changes; a longer one moves each later part by {@link headerDelta}. The parts the range touches are written
 * again as one run of parts of at most `partBytes`, each ending on a UTF-8 character boundary, from the first one's
 * offset. Every other part keeps its bytes.
 */
export function spliceHeader(
	parts: readonly HeaderPart[],
	start: number,
	end: number,
	updated: Uint8Array,
	partBytes = HEADER_PART_BYTES,
): HeaderPart[] {
	if (!Number.isSafeInteger(partBytes) || partBytes < 1) throw new RangeError(`Invalid part size ${partBytes}`);
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
		throw new RangeError(`Invalid session header range ${start}..${end}`);
	}
	for (let i = 1; i < parts.length; i++) {
		if (parts[i].offset !== parts[i - 1].offset + parts[i - 1].bytes.byteLength) {
			throw new Error(`Session parts are not contiguous at offset ${parts[i].offset}`);
		}
	}
	const first = parts.findIndex(part => part.offset + part.bytes.byteLength > start);
	const last = parts.findLastIndex(part => part.offset < end);
	const tail = parts.at(-1);
	if (first === -1 || parts[first].offset > start || !tail || tail.offset + tail.bytes.byteLength < end) {
		throw new Error(`Session parts do not hold the header range ${start}..${end}`);
	}
	const delta = headerDelta(updated, start, end);
	const header = Buffer.alloc(delta === 0 ? end - start : updated.byteLength, 0x20);
	header.set(updated);
	const from = parts[first].offset;
	const run = Buffer.concat(parts.slice(first, last + 1).map(part => part.bytes));
	const rewritten = Buffer.concat([run.subarray(0, start - from), header, run.subarray(end - from)]);
	const spliced: HeaderPart[] = parts.slice(0, first).map(part => ({ offset: part.offset, bytes: part.bytes }));
	for (let at = 0; at < rewritten.byteLength;) {
		const next = utf8PartEnd(rewritten, at, partBytes);
		spliced.push({ offset: from + at, bytes: rewritten.subarray(at, next) });
		at = next;
	}
	for (const part of parts.slice(last + 1)) spliced.push({ offset: part.offset + delta, bytes: part.bytes });
	return spliced;
}
