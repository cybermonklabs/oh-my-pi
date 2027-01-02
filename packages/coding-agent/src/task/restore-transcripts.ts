/**
 * Which subagent transcripts `omp --restore` reads whole ({@link transcriptsToRead}). A session can hold thousands of
 * them, gigabytes in all. Most belong to subagents that finished: for those a bounded tail of the transcript proves
 * there is no turn to go on with, so restore reads them whole only when a subagent under one may go on.
 */
import { isEnoent, isRecord, tryParseJson } from "@oh-my-pi/pi-utils";
import { settlesTurn } from "../session/exit-diagnostics";
import { type FileEntry, type SessionEntry, sessionEntryLeafId } from "../session/session-entries";
import { readAdoptionSlices, sessionHeaderAdoption } from "../session/session-loader";
import { retryRacedRead, type SessionStorage, statReconciled } from "../session/session-storage";
import type { SubSessionFile } from "../session/sub-sessions";

/** Share the first 4 KiB of I/O between header validation and the transcript tail. */
const HEADER_BYTES = 1024;
const FIRST_TAIL_BYTES = 3 * 1024;
const SECOND_TAIL_BYTES = 16 * 1024;
const MAX_TAIL_BYTES = 64 * 1024;

/**
 * The transcript's last `suffixBytes`, its size, and whether the full loader adopts a valid header from its head.
 * Both come from the bytes that loader parses ({@link readAdoptionSlices}: a key-indexed store's stored bytes, never
 * the title its display read lays over them; file storage's bytes with a byte-order mark as its load reads one), and
 * the header is judged by the parse that loader runs for a transcript of this size ({@link sessionHeaderAdoption}).
 * Undefined when the transcript is gone.
 */
async function readAdoptedSlices(
	file: string,
	storage: SessionStorage,
	suffixBytes: number,
): Promise<{ tail: string; size: number; header: boolean } | undefined> {
	try {
		return await retryRacedRead(async () => {
			// The parse follows the size, and a key-indexed store answers the synchronous stat only for a key it loaded.
			await storage.load?.({ paths: [file] });
			const size = (await statReconciled(storage, file)).size;
			const [head, tail] = await readAdoptionSlices(storage, file, HEADER_BYTES, suffixBytes, size);
			const { header } = await sessionHeaderAdoption(file, storage, size, head, HEADER_BYTES);
			return { tail, size, header: header !== undefined };
		});
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/**
 * What the active branch of a transcript whose last entries are `records` proves ({@link settlesTurn}): `true` when,
 * walked back from its leaf, it reaches a reset boundary, a normal exit or its root before any `message`; `false`
 * when it reaches a `message` first; undefined when the walk leaves `records` first. The leaf is the one the last
 * entry selects ({@link sessionEntryLeafId}), as the whole load resolves it when that entry is among `records`.
 */
function branchSettlesTurn(records: readonly SessionEntry[]): boolean | undefined {
	const last = records.at(-1);
	if (!last) return undefined;
	const leafId = sessionEntryLeafId(last);
	// No leaf: a cleared transcript has no branch, so no turn.
	if (leafId === null) return true;
	const byId = new Map(records.map(entry => [entry.id, entry]));
	const seen = new Set<string>();
	let entry = byId.get(leafId);
	while (entry && !seen.has(entry.id)) {
		seen.add(entry.id);
		if (entry.type === "message") return false;
		if (settlesTurn(entry) || !entry.parentId) return true;
		entry = byId.get(entry.parentId);
	}
	// A repeat ends the branch as the whole load's walk ends it; a missing entry may lie before the window.
	return entry ? true : undefined;
}

/**
 * Whether the last `windowBytes` of `file` (up to {@link MAX_TAIL_BYTES}) prove that its active branch holds no turn
 * to go on with ({@link branchSettlesTurn}). False sends the transcript to the whole load, which decides: one with a
 * header the bounded prefix cannot validate (that load warns about it), one no longer than the window, and one whose
 * tail does not settle the question.
 */
async function finishedTail(file: string, storage: SessionStorage, windowBytes = FIRST_TAIL_BYTES): Promise<boolean> {
	const read = await readAdoptedSlices(file, storage, windowBytes);
	if (!read?.header || read.size <= windowBytes || !read.tail.endsWith("\n")) return false;
	const { tail } = read;
	const records: SessionEntry[] = [];
	let objects = 0;
	// The window's first line may begin before it: only the lines after its first newline are whole.
	for (const line of tail.slice(tail.indexOf("\n") + 1).split("\n")) {
		if (!line.trim()) continue;
		const entry = tryParseJson<FileEntry>(line);
		if (!isRecord(entry) || typeof entry.type !== "string") return false;
		objects++;
		if (entry.type === "session") continue;
		// The branch walk follows ids; a record without them (an older format the whole load migrates) needs that load.
		if (typeof entry.id !== "string" || (entry.parentId !== null && typeof entry.parentId !== "string")) return false;
		records.push(entry as SessionEntry);
	}
	const settled = branchSettlesTurn(records);
	if (settled === false) return false;
	// One object could be the value of an unfinished record that began before the window: the full parser then
	// drops it with that record. A second complete object forces that parser to discard the torn record at its first
	// newline, before both objects.
	if (settled && objects >= 2) return true;
	if (windowBytes >= MAX_TAIL_BYTES) return false;
	return finishedTail(file, storage, windowBytes === FIRST_TAIL_BYTES ? SECOND_TAIL_BYTES : MAX_TAIL_BYTES);
}

/**
 * The keys of the transcripts in `files` (as `listSubSessionFiles` lists them) that restore reads whole: each one
 * whose tail does not prove it finished ({@link finishedTail}), and every transcript above such a one, which judges
 * whether it goes on. A killed transcript never goes on: only one whose header the bounded prefix cannot validate is
 * read whole, so that the whole load reports it. Reads no transcript whole, and holds one tail at a time.
 */
export async function transcriptsToRead(
	files: readonly SubSessionFile[],
	storage: SessionStorage,
): Promise<Set<string>> {
	const byKey = new Map(files.map(file => [file.key, file]));
	const toRead = new Set<string>();
	for (const file of files) {
		if (file.aborted) {
			const head = await readAdoptedSlices(file.file, storage, 0);
			if (!head?.header) toRead.add(file.key);
			continue;
		}
		if (await finishedTail(file.file, storage)) continue;
		toRead.add(file.key);
		for (let parent = file.parent; parent !== null; parent = byKey.get(parent)?.parent ?? null) toRead.add(parent);
	}
	return toRead;
}
