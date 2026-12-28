import { isEnoent, isRecord, logger, tryParseJson } from "@oh-my-pi/pi-utils";
import { hasRestorableTurn, readSessionExit } from "../session/exit-diagnostics";
import {
	activeBranch,
	branchPath,
	type FileEntry,
	type SessionEntry,
	resolveSessionLeafId,
	sessionEntryLeafId,
} from "../session/session-entries";
import { parseSessionContent, visitSessionFile } from "../session/session-loader";
import {
	readStoredSlices,
	retryRacedRead,
	sessionHeaderIdInPrefix,
	type SessionStorage,
} from "../session/session-storage";
import type { SessionStorageReads } from "../session/writer-lease";
import { listSubSessionFiles, loadSubSession, type SubSession, type SubSessionFile } from "../session/sub-sessions";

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

/**
 * A suffix can rule out recovery only when it proves the selected branch has no open turn.
 * A reset cuts off the prefix. A normal exit after the last message settles it unless that
 * message is a credential error. Neither proof depends on the message content: a patch outside
 * the window can change the content of even an apparently terminal assistant reply.
 */
async function finishedTail(
	file: SubSessionFile,
	storage: SessionStorageReads,
	windowBytes = FIRST_TAIL_BYTES,
): Promise<{ spawnCall: SpawnCall } | undefined> {
	let tail: string;
	let head: string;
	try {
		[head, tail] = await readStoredSlices(storage, file.file, HEADER_BYTES, windowBytes);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	if (!tail.endsWith("\n")) return undefined;
	const whole = Buffer.byteLength(tail) < windowBytes;
	const records: SessionEntry[] = [];
	if (whole) {
		const loaded = parseSessionContent(tail);
		if (loaded.invalidHeader || loaded.malformedRecords !== 0) return undefined;
		for (const entry of loaded.entries) {
			if (!isRecord(entry) || !validBranchEntry(entry)) return undefined;
			if (entry.type !== "session") records.push(entry);
		}
	} else {
		// A settled tail cannot hide a missing or invalid header. If the bounded
		// prefix cannot validate it, the ordinary loader decides and warns.
		if (sessionHeaderIdInPrefix(head) === undefined) return undefined;
		const firstNewline = tail.indexOf("\n");
		let objects = 0;
		for (const line of tail.slice(firstNewline + 1).split("\n")) {
			if (!line.trim()) continue;
			const entry = tryParseJson<FileEntry>(line);
			if (!isRecord(entry) || !validBranchEntry(entry)) return undefined;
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
			return undefined;
		}
	}
	const init = records.findLast(entry => entry.type === "session_init");
	const spawnCall = init || whole ? { spawnCallId: init?.spawnCallId } : {};
	const entries = new Map(records.map(entry => [entry.id, entry]));
	const last = records.at(-1);
	if (!last) return undefined;
	const leafId = whole ? resolveSessionLeafId(records) : sessionEntryLeafId(last);
	if (leafId === null) return { spawnCall };
	const leaf = entries.get(leafId);
	if (!leaf) return undefined;
	const branch = branchPath(leaf, entries);
	let normalExit = false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type === "reset_boundary") return { spawnCall };
		if (entry.type === "message") {
			return normalExit && !hasRestorableTurn(branch) ? { spawnCall } : undefined;
		}
		if (readSessionExit(entry)?.kind === "normal") normalExit = true;
	}
	if (normalExit && !whole && windowBytes < MAX_TAIL_BYTES) {
		return finishedTail(file, storage, windowBytes === FIRST_TAIL_BYTES ? SECOND_TAIL_BYTES : MAX_TAIL_BYTES);
	}
	return undefined;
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
 * Discover candidates first, in reverse tree order so a child can keep the full transcript of any
 * ancestor it needs before that ancestor is examined alone. Ambiguous tails use the same full
 * loader as export, but their entries are dropped immediately if no rule needs them.
 */
export async function readRestoreTranscripts<T extends object>(
	sessionFile: string,
	storage: SessionStorageReads,
	summarize: (
		sub: SubSession,
		branch: readonly SessionEntry[],
		restorable: boolean,
		hasChildren: boolean,
		transcript: string,
	) => T,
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
		const finished = await finishedTail(file, storage);
		if (finished) {
			spawnCalls.set(file.key, finished.spawnCall);
			continue;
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
async function hasRestoreHeader(file: SubSessionFile, storage: SessionStorageReads): Promise<boolean> {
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
	storage: SessionStorageReads,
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
