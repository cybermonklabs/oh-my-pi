/**
 * The subagent transcripts `omp --restore` reads ({@link readRestoreSubSessions}). A session can hold thousands of
 * them, gigabytes in all. Most belong to subagents that finished: for those a bounded tail of the transcript proves
 * there is no turn to go on with, so they are never read whole, and only what restore uses stays in memory.
 */
import { isEnoent, isRecord, tryParseJson } from "@oh-my-pi/pi-utils";
import { hasRestorableTurn, suffixSettlesTurn } from "../session/exit-diagnostics";
import type { FileEntry, SessionEntry } from "../session/session-entries";
import { readAdoptionSlices, sessionHeaderAdoption } from "../session/session-loader";
import { defaultSessionStorage, retryRacedRead, type SessionStorage } from "../session/session-storage";
import {
	listSubSessionFiles,
	loadSubSession,
	type SubSession,
	type UnreadableSubSessionHandler,
} from "../session/sub-sessions";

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
			const size = storage.statSync(file).size;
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
 * Whether the last `windowBytes` of `file` (up to {@link MAX_TAIL_BYTES}) prove that it holds no turn to go on with
 * ({@link suffixSettlesTurn}). False sends the transcript to the whole load, which decides: one with a header the
 * bounded prefix cannot validate (that load warns about it), one no longer than the window, and one whose tail does not
 * settle the question.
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
		if (entry.type !== "session") records.push(entry as SessionEntry);
	}
	const settled = suffixSettlesTurn(records);
	if (settled === false) return false;
	// One object could be the value of an unfinished record that began before the window: the full parser then
	// drops it with that record. A second complete object forces that parser to discard the torn record at its first
	// newline, before both objects.
	if (settled && objects >= 2) return true;
	if (windowBytes >= MAX_TAIL_BYTES) return false;
	return finishedTail(file, storage, windowBytes === FIRST_TAIL_BYTES ? SECOND_TAIL_BYTES : MAX_TAIL_BYTES);
}

/**
 * The subagent transcripts under `sessionFile` that restore reads, keyed and loaded as `collectSubSessions` keeps them,
 * in its order: each one that is not killed and has a turn to go on with ({@link hasRestorableTurn}), and the parent
 * of each such one (restore reads what its parent recorded). It holds no other: a killed transcript (a tombstone)
 * or one whose tail proves it finished is not read whole ({@link finishedTail}); another one is read whole and
 * dropped. An unreadable transcript is reported to `onUnreadable`, as `collectSubSessions` reports it.
 */
export async function readRestoreSubSessions(
	sessionFile: string,
	storage: SessionStorage = defaultSessionStorage(),
	onUnreadable?: UnreadableSubSessionHandler,
): Promise<Record<string, SubSession>> {
	const files = await listSubSessionFiles(sessionFile, { storage });
	const byKey = new Map(files.map(file => [file.key, file]));
	const kept = new Map<string, SubSession>();
	const read = new Set<string>();
	// Children before their parents: the listing puts each transcript before its own children.
	for (let index = files.length - 1; index >= 0; index--) {
		const file = files[index]!;
		if (read.has(file.key)) continue;
		read.add(file.key);
		if (file.aborted) {
			// A killed transcript never goes on, but the whole load still reports a header it cannot use.
			const head = await readAdoptedSlices(file.file, storage, 0);
			if (!head?.header) await loadSubSession(file, storage, onUnreadable);
			continue;
		}
		if (await finishedTail(file.file, storage)) continue;
		const sub = await loadSubSession(file, storage, onUnreadable);
		if (!sub || !hasRestorableTurn(sub.entries)) continue;
		kept.set(file.key, sub);
		// Keep its parent, and that one's parent in turn while each one kept can go on too.
		for (let child = file; child.parent !== null;) {
			const parent = byKey.get(child.parent);
			if (!parent || read.has(parent.key)) break;
			read.add(parent.key);
			const parentSub = await loadSubSession(parent, storage, onUnreadable);
			if (!parentSub) break;
			kept.set(parent.key, parentSub);
			if (parent.aborted || !hasRestorableTurn(parentSub.entries)) break;
			child = parent;
		}
	}
	const subSessions: Record<string, SubSession> = {};
	for (const file of files) {
		const sub = kept.get(file.key);
		if (sub) subSessions[file.key] = sub;
	}
	return subSessions;
}
