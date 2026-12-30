import { isEnoent, isRecord, logger, tryParseJson } from "@oh-my-pi/pi-utils";
import {
	hasRestorableTurn,
	isInterruptedToolResult,
	isInterruptedTurnAbort,
	readSessionExit,
} from "../session/exit-diagnostics";
import {
	activeBranch,
	branchPath,
	type FileEntry,
	type SessionEntry,
	type SessionHeader,
	resolveSessionLeafId,
	sessionEntryLeafId,
} from "../session/session-entries";
import {
	parseSessionContent,
	readSessionReaderProjection,
	readWithheldDecisions,
	visitSessionFile,
} from "../session/session-loader";
import {
	readStoredSlices,
	retryRacedRead,
	sessionHeaderIdInPrefix,
	type SessionStorage,
} from "../session/session-storage";
import { listSubSessionFiles, loadSubSession, type SubSession, type SubSessionFile } from "../session/sub-sessions";
import {
	applyRecordsForReader,
	isForkConflictResolvedData,
	type SessionReaderProjection,
	withheldState,
} from "../session/withheld";

/** Share the first 4 KiB of I/O between header validation and the transcript tail. */
const HEADER_BYTES = 1024;
const FIRST_TAIL_BYTES = 3 * 1024;
const SECOND_TAIL_BYTES = 16 * 1024;
const MAX_TAIL_BYTES = 64 * 1024;

interface SpawnCall {
	/** Omitted when the header is known but the latest init may be outside the window. */
	spawnCallId?: string;
}

function unreadable(key: string): void {
	logger.warn("Subagent transcript unreadable; not restored", { key });
}

/** What a transcript's tail proves, read once ({@link finishedTail}). */
interface TailRead {
	/** The selected branch has no open turn: restore needs nothing more of this transcript. */
	spawnCall?: SpawnCall;
	/**
	 * The time restore judges this transcript by ({@link lastMessageTime}), when the window holds the branch's
	 * last message and so decides it: the same reading the full load gives. Undefined when the window cannot
	 * decide it — the last message lies before the window, no record parsed, or no clock could read its time —
	 * and then only the full load can answer.
	 */
	lastMessageAt?: number;
	/**
	 * What this read learned about the transcript's header: `"valid"` when it validated one, `"invalid"` when it
	 * read the whole transcript and found none, and undefined when it could not tell — it read a window rather
	 * than the file, the prefix it read holds no header it can validate, or the tail was torn mid-record. A
	 * caller that records a known header for a transcript it leaves unread must have `"valid"`; one that reports
	 * a transcript as unreadable must have `"invalid"`, since silence and a false alarm are both worse.
	 */
	header?: "valid" | "invalid";
}

/**
 * When the last message of `branch` was written, in epoch ms; undefined with none or an unreadable time. A later
 * process that only opens a subagent (to show it, say) runs exit recovery on a turn an earlier process cut off: it
 * writes interrupted results for the pending calls ({@link isInterruptedToolResult}), which are passed over, then the
 * interrupted-turn record ({@link isInterruptedTurnAbort}), which counts at the time it gives for the cut, not when it
 * was written. Either can be the last that process wrote.
 *
 * Restore decides a subagent's eligibility by this time (`activeInLastRun`), and the bounded discovery below leaves
 * a transcript unread by the same one, so the two cannot part ways: a record's own timestamp is not it.
 */
export function lastMessageTime(branch: readonly SessionEntry[]): number | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type !== "message" || isInterruptedToolResult(entry.message)) continue;
		const at = isInterruptedTurnAbort(entry.message) ? entry.message.timestamp : Date.parse(entry.timestamp);
		return Number.isFinite(at) ? at : undefined;
	}
	return undefined;
}

/**
 * A suffix can rule out recovery only when it proves the selected branch has no open turn.
 * A reset cuts off the prefix. A normal exit after the last message settles it unless that
 * message is a credential error. Neither proof depends on the message content: a patch outside
 * the window can change the content of even an apparently terminal assistant reply.
 *
 * A tail that proves neither still gives {@link TailRead.lastMessageAt} when the window holds the branch's last
 * message, which can leave the transcript unread for another reason: the run restore goes on with did not write it.
 */
async function finishedTail(
	file: SubSessionFile,
	storage: SessionStorage,
	windowBytes = FIRST_TAIL_BYTES,
): Promise<TailRead> {
	let tail: string;
	let head: string;
	try {
		[head, tail] = await readStoredSlices(storage, file.file, HEADER_BYTES, windowBytes);
	} catch (error) {
		if (isEnoent(error)) return {};
		throw error;
	}
	if (!tail.endsWith("\n")) return {};
	const whole = Buffer.byteLength(tail) < windowBytes;
	const records: SessionEntry[] = [];
	// What this read learns about the header. Nothing claims a header it did not read, and nothing calls a
	// transcript unreadable on a window that simply could not show it one.
	let header: "valid" | undefined;
	let journalHeader: SessionHeader | undefined;
	if (whole) {
		const loaded = parseSessionContent(tail);
		if (loaded.invalidHeader) return { header: "invalid" };
		// A file of no records has nothing a header could be invalid in, so the loader calls none invalid: that
		// is no header read, it is a file with none, which a worker whose session wrote nothing yet also has.
		// Only a header record that is really there is known good.
		journalHeader = loaded.entries.find(entry => isRecord(entry) && entry.type === "session") as
			| SessionHeader
			| undefined;
		if (!journalHeader) return {};
		header = "valid";
		if (loaded.malformedRecords !== 0) return { header };
		for (const entry of loaded.entries) {
			if (!isRecord(entry) || !validBranchEntry(entry)) return { header };
			if (entry.type !== "session") records.push(entry);
		}
	} else {
		// A settled tail cannot hide a missing or invalid header. If the bounded
		// prefix cannot validate it, the ordinary loader decides and warns.
		if (sessionHeaderIdInPrefix(head) === undefined) return {};
		header = "valid";
		const firstNewline = tail.indexOf("\n");
		let objects = 0;
		for (const line of tail.slice(firstNewline + 1).split("\n")) {
			if (!line.trim()) continue;
			const entry = tryParseJson<FileEntry>(line);
			if (!isRecord(entry) || !validBranchEntry(entry)) return { header };
			objects++;
			if (entry.type !== "session") records.push(entry);
		}
		// One object could be the value of an unfinished record that began outside
		// the window. Two adjacent objects cannot both be inside it: the second
		// forces a syntax error, and the full parser skips from the start of the
		// malformed record to its first newline. Both complete objects survive.
		if (objects < 2) {
			const last = records.at(-1);
			if (
				windowBytes < MAX_TAIL_BYTES &&
				(!last || last.type === "reset_boundary" || readSessionExit(last)?.kind === "normal")
			) {
				return finishedTail(file, storage, windowBytes === FIRST_TAIL_BYTES ? SECOND_TAIL_BYTES : MAX_TAIL_BYTES);
			}
			return { header };
		}
	}
	// A conflict or its resolution can be before the window. Ordinary patches in
	// this window still act on its entries, including after a released body was
	// replaced. Read the ordered effects when a resolution can replace a body.
	let outside: Partial<SessionReaderProjection> | undefined;
	if (!whole) {
		try {
			const decisions = await readWithheldDecisions(file.file, storage);
			const hasReplacement = decisions.some(
				({ data }) =>
					isForkConflictResolvedData(data) &&
					data.fields !== undefined &&
					records.some(entry => entry.id === data.entryId),
			);
			outside = hasReplacement
				? await readSessionReaderProjection(file.file, storage, records)
				: { decisions, state: withheldState(decisions) };
		} catch (error) {
			if (isEnoent(error)) return {};
			throw error;
		}
	}
	const window = journalHeader ? [journalHeader, ...records] : records;
	const effective = applyRecordsForReader(window, { ...outside, window: !whole }).filter(
		(entry): entry is SessionEntry => entry.type !== "session",
	);
	const init = effective.findLast(entry => entry.type === "session_init");
	const spawnCall = init || whole ? { spawnCallId: init?.spawnCallId } : {};
	const entries = new Map(effective.map(entry => [entry.id, entry]));
	const last = effective.at(-1);
	if (!last) return { header };
	const leafId = whole ? resolveSessionLeafId(effective) : sessionEntryLeafId(last);
	if (leafId === null) return { spawnCall, header };
	const leaf = entries.get(leafId);
	if (!leaf) return { header };
	// The window's branch is the selected branch from its leaf back to where the window starts, so the last
	// message on it, when the window holds one, is the one the full load reads too; with none, the time restore
	// judges by lies before the window and only that load can give it.
	const branch = branchPath(leaf, entries);
	const lastMessageAt = lastMessageTime(branch);
	let normalExit = false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type === "reset_boundary") return { spawnCall, lastMessageAt, header };
		if (entry.type === "message") {
			return normalExit && !hasRestorableTurn(branch)
				? { spawnCall, lastMessageAt, header }
				: { lastMessageAt, header };
		}
		if (readSessionExit(entry)?.kind === "normal") normalExit = true;
	}
	if (normalExit && !whole && windowBytes < MAX_TAIL_BYTES) {
		return finishedTail(file, storage, windowBytes === FIRST_TAIL_BYTES ? SECOND_TAIL_BYTES : MAX_TAIL_BYTES);
	}
	return { lastMessageAt, header };
}

function validBranchEntry(entry: FileEntry): boolean {
	return (
		typeof entry.type === "string" &&
		(entry.type === "session" ||
			(typeof entry.id === "string" &&
				(entry.parentId === null || typeof entry.parentId === "string") &&
				(entry.type !== "message" || isRecord(entry.message))))
	);
}

/**
 * The subagents a restore may still go on with: those active in the session's last run, as `restore.ts`
 * judges them (`activeInLastRun`). Restore passes it so a transcript no rule can reach is left at its tail.
 */
export interface RestoreActivity {
	/**
	 * When the session's last run began, in epoch ms; undefined when the session records no run, where restore
	 * goes on with nothing at all.
	 */
	lastRunStartedAt: number | undefined;
	/** The ids a restore in that run relaunched: their transcripts are read whatever their tail says. */
	relaunched: ReadonlySet<string>;
}

/**
 * Discover candidates first, in reverse tree order so a child can keep the full transcript of any
 * ancestor it needs before that ancestor is examined alone. Ambiguous tails use the same full
 * loader as export, but their entries are dropped immediately if no rule needs them.
 *
 * With `goesOnWith`, an ambiguous tail that proves the transcript was last written before that run
 * began ends the reading of it: nothing restore can do reaches such a subagent, so the file is left
 * unread rather than loaded whole. Without it every ambiguous tail is still followed by the full load.
 */
export async function readRestoreTranscripts<T extends object>(
	sessionFile: string,
	storage: SessionStorage,
	summarize: (
		sub: SubSession,
		branch: readonly SessionEntry[],
		restorable: boolean,
		hasChildren: boolean,
		transcript: string,
	) => T,
	goesOnWith?: RestoreActivity,
) {
	const files = await listSubSessionFiles(sessionFile, storage);
	const byKey = new Map(files.map(file => [file.key, file]));
	const parents = new Set(files.map(file => file.parent));
	const subSessions: Record<string, T> = Object.create(null);
	const spawnCalls = new Map<string, SpawnCall | null>();
	const load = async (file: SubSessionFile, isAncestor: boolean): Promise<T | undefined> => {
		const sub = await loadSubSession(file, storage, unreadable);
		const init = sub?.entries.findLast(entry => entry.type === "session_init");
		spawnCalls.set(file.key, sub ? { spawnCallId: init?.spawnCallId } : null);
		if (!sub || (sub.aborted && !isAncestor)) return undefined;
		const branch = activeBranch(sub.entries, sub.leafId);
		const restorable = !sub.aborted && hasRestorableTurn(branch);
		return isAncestor || restorable
			? summarize(sub, branch, restorable, parents.has(file.key), file.file)
			: undefined;
	};
	for (let i = files.length - 1; i >= 0; i--) {
		const file = files[i]!;
		if (spawnCalls.has(file.key)) continue;
		if (file.aborted) {
			// A kill decides eligibility, not whether the transcript is readable.
			if (await hasRestoreHeader(file, storage)) spawnCalls.set(file.key, {});
			else await load(file, false);
			continue;
		}
		const tail = await retryRacedRead(() => finishedTail(file, storage));
		if (tail.spawnCall) {
			spawnCalls.set(file.key, tail.spawnCall);
			continue;
		}
		// Restore goes on only with a subagent of the session's last run, judged by the time of its branch's last
		// message ({@link lastMessageTime}, `activeInLastRun`). The tail gives that same time when it holds that
		// message; when it is not past the run's start, and that run relaunched no agent of this id, no rule of
		// restore's reaches this transcript, so it is left here. An ancestor of a transcript that is reached is
		// still loaded, by the walk below.
		if (goesOnWith && !goesOnWith.relaunched.has(file.agentId)) {
			const since = goesOnWith.lastRunStartedAt;
			// A session that records no run goes on with nothing at all, whatever any transcript says.
			if (since === undefined || (tail.lastMessageAt !== undefined && tail.lastMessageAt <= since)) {
				// Only a header this read proved is recorded as known; with none, the reader of the spawn call
				// checks the header itself and warns when it cannot, as a full load of the transcript would. A
				// read that already saw the whole transcript and found no header says so here, at no further
				// read: an operator hears of a corrupt transcript whether or not anything goes on to use it.
				if (tail.header === "valid") spawnCalls.set(file.key, {});
				else if (tail.header === "invalid") unreadable(file.key);
				continue;
			}
		}
		const sub = await load(file, false);
		if (!sub) continue;
		subSessions[file.key] = sub;
		for (let parent = file.parent; parent !== null;) {
			const ancestor = byKey.get(parent);
			if (!ancestor || subSessions[parent] || spawnCalls.get(parent) === null) break;
			const parentSub = await load(ancestor, true);
			if (!parentSub) break;
			subSessions[parent] = parentSub;
			parent = ancestor.parent;
		}
	}
	return { files, subSessions, spawnCalls };
}

/** A cheap proof of a valid header; uncommon or corrupt prefixes need the full parser. */
async function hasRestoreHeader(file: SubSessionFile, storage: SessionStorage): Promise<boolean> {
	try {
		const [head] = await readStoredSlices(storage, file.file, HEADER_BYTES, 0);
		return sessionHeaderIdInPrefix(head) !== undefined;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

/** Use a known init or the parent's owed record; otherwise read the transcript for its latest init. */
export async function readRestoreSpawnCall(
	file: SubSessionFile,
	storage: SessionStorage,
	known: SpawnCall | null | undefined,
	owed: readonly string[] | undefined,
): Promise<readonly string[] | undefined> {
	if (known === null) return undefined;
	if (known && (owed || "spawnCallId" in known)) {
		return owed ?? (known.spawnCallId === undefined ? [] : [known.spawnCallId]);
	}
	if (owed && (await hasRestoreHeader(file, storage))) return owed;
	// For a short, invalid or unusual header, the full parser still decides
	// whether the transcript belongs in the earlier skip's result.
	let sawHeader = false;
	let spawnCallId: string | undefined;
	const visit = await retryRacedRead(() => {
		sawHeader = false;
		spawnCallId = undefined;
		return visitSessionFile(file.file, storage, entry => {
			if (entry.type === "session") sawHeader = true;
			if (entry.type === "session_init") spawnCallId = entry.spawnCallId;
		});
	});
	if (visit.invalidHeader) unreadable(file.key);
	return sawHeader ? (owed ?? (spawnCallId === undefined ? [] : [spawnCallId])) : undefined;
}
