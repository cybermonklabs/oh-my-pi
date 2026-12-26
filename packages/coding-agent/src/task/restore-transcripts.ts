import { isEnoent, isRecord, logger, tryParseJson } from "@oh-my-pi/pi-utils";
import { stripBom } from "../edit/normalize";
import { hasRestorableTurn, readSessionExit } from "../session/exit-diagnostics";
import {
	activeBranch,
	branchPath,
	type FileEntry,
	type SessionEntry,
	resolveSessionLeafId,
	sessionEntryLeafId,
} from "../session/session-entries";
import {
	parseSessionContent,
	readAdoptionSlices,
	sessionHeaderAdoption,
	visitSessionFile,
} from "../session/session-loader";
import { FileSessionStorage, retryRacedRead, type SessionStorage } from "../session/session-storage";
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
 * The transcript's last `suffixBytes`, and whether the full loader adopts a valid header from its head. Both come
 * from the bytes that loader parses ({@link readAdoptionSlices}: a key-indexed store's stored bytes, never the title
 * its display read lays over them; file storage's bytes with a byte-order mark as its load reads one), and the header
 * is judged by the parse that loader runs for a transcript of this size ({@link sessionHeaderAdoption}). Undefined
 * when the transcript is gone.
 */
async function readAdoptedSlices(
	file: string,
	storage: SessionStorage,
	suffixBytes: number,
): Promise<{ tail: string; header: boolean } | undefined> {
	try {
		return await retryRacedRead(async () => {
			// The parse follows the size, and a key-indexed store answers the synchronous stat only for a key it loaded.
			await storage.load?.({ paths: [file] });
			const size = storage.statSync(file).size;
			const [head, tail] = await readAdoptionSlices(storage, file, HEADER_BYTES, suffixBytes, size);
			const { header } = await sessionHeaderAdoption(file, storage, size, head, HEADER_BYTES);
			return { tail, header: header !== undefined };
		});
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/**
 * A suffix can rule out recovery only when it proves the selected branch has no open turn.
 * A reset cuts off the prefix. A normal exit after the last message settles it unless that
 * message is a credential error. Neither proof depends on the message content: a patch outside
 * the window can change the content of even an apparently terminal assistant reply.
 */
async function finishedTail(
	file: SubSessionFile,
	storage: SessionStorage,
	windowBytes = FIRST_TAIL_BYTES,
): Promise<{ spawnCall: SpawnCall } | undefined> {
	const read = await readAdoptedSlices(file.file, storage, windowBytes);
	// A settled tail cannot hide a missing or invalid header. If the bounded
	// prefix cannot validate it, the ordinary loader decides and warns.
	if (!read?.header) return undefined;
	const { tail } = read;
	if (!tail.endsWith("\n")) return undefined;
	const whole = Buffer.byteLength(tail) < windowBytes;
	const records: SessionEntry[] = [];
	if (whole) {
		// The whole transcript, as its whole-text load parses it: file storage's read drops one leading byte-order mark.
		const loaded = parseSessionContent(storage instanceof FileSessionStorage ? stripBom(tail).text : tail);
		if (loaded.invalidHeader || loaded.malformedRecords !== 0) return undefined;
		for (const entry of loaded.entries) {
			if (!isRecord(entry) || !validBranchEntry(entry)) return undefined;
			if (entry.type !== "session") records.push(entry);
		}
	} else {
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
		// the window. A second complete object forces the full parser to discard
		// the torn record at its first newline, before both objects.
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
	const spawnCall = init || whole ? { spawnCallId: init?.spawnCallId ?? init?.parentToolCallId } : {};
	const last = records.at(-1);
	if (!last) return undefined;
	const leafId = whole ? resolveSessionLeafId(records) : sessionEntryLeafId(last);
	if (leafId === null) return { spawnCall };
	const entries = new Map(records.map(entry => [entry.id, entry]));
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
 * Discover candidates first, in reverse tree order so a child can keep the summary of any ancestor
 * it needs before that ancestor is examined alone. Ambiguous tails use the same full loader as
 * export. Discard the entries of each journal as soon as its summary is ready.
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
) {
	const files = await listSubSessionFiles(sessionFile, { storage });
	const byKey = new Map(files.map(file => [file.key, file]));
	const parents = new Set(files.map(file => file.parent));
	const subSessions: Record<string, T> = Object.create(null);
	const spawnCalls = new Map<string, SpawnCall | null>();
	const load = async (file: SubSessionFile, isAncestor: boolean): Promise<T | undefined> => {
		const sub = await loadSubSession(file, storage, unreadable);
		const init = sub?.entries.findLast(entry => entry.type === "session_init");
		spawnCalls.set(file.key, sub ? { spawnCallId: init?.spawnCallId ?? init?.parentToolCallId } : null);
		if (!sub) return undefined;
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
			// Killed journals never resume, but still report a header the full reader cannot use.
			if ((await readAdoptedSlices(file.file, storage, 0))?.header) {
				spawnCalls.set(file.key, {});
				continue;
			}
			await load(file, false);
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
	return { files, byKey, subSessions, spawnCalls };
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
	if (owed && (await readAdoptedSlices(file.file, storage, 0))?.header) return owed;
	// For a short, invalid or unusual header, the full parser still decides
	// whether the transcript belongs in the earlier skip's result.
	let sawHeader = false;
	let spawnCallId: string | undefined;
	const visit = await retryRacedRead(() => {
		sawHeader = false;
		spawnCallId = undefined;
		return visitSessionFile(file.file, storage, entry => {
			if (entry.type === "session") sawHeader = true;
			if (entry.type === "session_init") spawnCallId = entry.spawnCallId ?? entry.parentToolCallId;
		});
	});
	if (visit.invalidHeader) unreadable(file.key);
	return sawHeader ? (owed ?? (spawnCallId === undefined ? [] : [spawnCallId])) : undefined;
}
