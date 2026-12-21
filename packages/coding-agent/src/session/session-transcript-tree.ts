/**
 * A session's subagent transcripts nest in its artifacts directory
 * (`<session>/<Id>.jsonl`, `<session>/<Id>/<Id.Sub>.jsonl`, advisors as
 * `__advisor*.jsonl`). Under file storage they are files in that directory;
 * under a key-indexed storage (`session.storage: sql`) they are rows keyed by
 * the same paths, while the directory on disk holds only tool artifacts.
 * Copying, moving, or listing a session's children therefore goes through the
 * storage for the transcripts, whatever the filesystem does with the rest.
 * A key-indexed store keeps keys as given, so a session's own tree there is
 * the keys under its own key's stem as spelled ({@link artifactsKeyPrefix}):
 * the sessions at `target.jsonl`, `./target.jsonl` and the absolute key they
 * resolve to name one directory on disk and each write their new children
 * under their own prefix. A copy or a move takes the key ranges of four
 * spellings of the directory ({@link artifactsTreeStems}): its own, its
 * lexical normalization, its absolute spelling and its path from the cwd; a
 * key under any other spelling of the directory stays where it is. A listing
 * ({@link listTranscriptTree}) walks the directory, as it always has.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { SESSION_TITLE_SLOT_BYTES } from "./session-entries";
import { transcriptByteChunks } from "./session-loader";
import {
	absentExpectedFile,
	artifactsKeyPrefix,
	artifactsTreeKeys,
	artifactsTreeScope,
	artifactsTreeStems,
	type ExpectedFile,
	LINE_STREAM_CHUNK,
	namesFiles,
	retryRacedRead,
	SessionWriteConflictError,
	type SessionStorage,
	type SessionStorageWriter,
	sessionJournalLiveness,
	sessionStagingPath,
} from "./session-storage";
import { parseTitleSlotFromContent, titleUpdateFromSlot } from "./session-title-slot";

/**
 * Every file `storage` holds under `dir` whose name matches `pattern`
 * (default: transcripts, `*.jsonl`), at any depth, in walk order. The walk
 * lists each directory by its resolved path, so a key-indexed storage gives
 * every loaded key, whatever its spelling, whose directory resolves into the
 * tree. A copy and a move select their keys otherwise (see
 * {@link treePlacements}).
 */
export function listTranscriptTree(storage: SessionStorage, dir: string, pattern = "*.jsonl"): string[] {
	const found: string[] = [];
	const seen = new Set<string>();
	const walk = (current: string): void => {
		const resolved = path.resolve(current);
		if (seen.has(resolved)) return;
		seen.add(resolved);
		found.push(...storage.listFilesSync(current, pattern));
		for (const name of storage.listDirsSync(current)) walk(path.join(current, name));
	};
	walk(dir);
	return found;
}

/**
 * A transcript under `dir`, at any depth, that a live session writes, in this process or in another omp process
 * ({@link sessionJournalLiveness}: `here` or `elsewhere`); `undefined` when none does. A copy of a journal another
 * session here writes (`copy`) and a parked transcript (`free`) are not live.
 */
export function liveTranscriptUnder(storage: SessionStorage, dir: string): string | undefined {
	return listTranscriptTree(storage, dir).find(file => {
		const liveness = sessionJournalLiveness(file);
		return liveness === "here" || liveness === "elsewhere";
	});
}

/** A transcript a tree operation placed, as `from` → `to`. */
export interface TranscriptPlacement {
	from: string;
	to: string;
}

/**
 * What a copy or a move from `fromDir` to `toDir` takes, each placed under
 * `toDir`. A storage that lists keys by prefix gives the keys of the four
 * ranges {@link artifactsTreeKeys} reads, whichever session's key spells them,
 * each placed by its rest under `toDir`'s own prefix; a draft or draft-only
 * marker the session holds at its own key wins over another spelling's, which
 * stays where it is. File storage walks the directory, as it always has.
 */
function treePlacements(
	storage: SessionStorage,
	fromDir: string,
	toDir: string,
	pattern: string,
): TranscriptPlacement[] {
	const listUnder = storage.listUnderSync?.bind(storage);
	if (!listUnder) {
		return listTranscriptTree(storage, fromDir, pattern).map(from => ({
			from,
			to: path.join(toDir, path.relative(fromDir, from)),
		}));
	}
	const ownTo = artifactsKeyPrefix(toDir);
	return (
		artifactsTreeKeys(storage, fromDir, prefix => listUnder(prefix, pattern))
			.map(({ key, rest }) => ({ from: key, to: `${ownTo}${rest}` }))
			// A key already where it would go (a move from a relative key onto the absolute key it resolves to) stays.
			.filter(({ from, to }) => from !== to)
	);
}

/**
 * Copy every file the storage holds under `fromDir` whose name matches
 * `pattern` (default: transcripts) to the same relative path under `toDir`:
 * what {@link treePlacements} selects. A key-indexed storage passes `*` so
 * the session's draft row goes too. Never replaces: a file already at the
 * destination (one the filesystem copy of the artifacts directory already
 * placed, one written there since, or one an earlier placement of this copy
 * took) wins, also one another writer put there while that transcript was
 * copied ({@link copyTranscript}). Returns the files it copied.
 */
export async function copyTranscriptTree(
	storage: SessionStorage,
	fromDir: string,
	toDir: string,
	pattern = "*.jsonl",
): Promise<TranscriptPlacement[]> {
	const copied: TranscriptPlacement[] = [];
	// A shared store may hold rows another client committed since this one
	// loaded its view; a tree copy that missed them would drop children. It
	// reads every tree the copy selects from and the destination's.
	await storage.refresh?.(artifactsTreeScope(...artifactsTreeStems(fromDir), toDir));
	for (const { from, to } of treePlacements(storage, fromDir, toDir, pattern)) {
		if (await storage.exists(to)) continue;
		try {
			// Removed since the listing: nothing left to copy.
			if (!(await copyTranscript(storage, from, to))) continue;
		} catch (err) {
			if (err instanceof SessionWriteConflictError) continue;
			throw err;
		}
		copied.push({ from, to });
	}
	return copied;
}

/**
 * Copy `from` to `to` chunk by chunk, appending through a writer in batches of
 * whole lines of about {@link LINE_STREAM_CHUNK}, so a transcript on a store that
 * reads in chunks (file, SQL and Redis storage) is never held whole (a line at
 * most), and a store that yields a chunk per stored part (SQL: about one per
 * line) is not appended to once per part; a store without chunked reads (an SDK
 * store) yields its text as one chunk, which is appended whole. A title slot at its
 * head is set on `to` as a whole write would set it. Returns false, leaving
 * nothing at `to`, when `from` is gone; any other failure removes the partial
 * copy and throws. A full rewrite or delete of `from` between two chunks
 * removes the partial copy and copies `from` again from its start, as often
 * as {@link retryRacedRead} allows.
 *
 * On a store that names its files the copy changes only the file it made: it
 * makes `to` only where no file is, appends, sets the title and removes a
 * partial copy each under the path's publish lock and only while the file
 * there is the one its own last change left. A file another writer holds at
 * `to` (a session that opened it, such as an advisor recording into a sibling
 * whose artifacts copy is still running) is left as it is, and the copy throws
 * {@link SessionWriteConflictError}.
 */
export async function copyTranscript(storage: SessionStorage, from: string, to: string): Promise<boolean> {
	let copy: { head: string; file: ExpectedFile };
	// A key-indexed store opens a writer only on a path it loaded: the destination is loaded by its key first.
	await storage.load?.({ paths: [to] });
	try {
		// Each pass removes its partial copy when it fails, so a rerun after a race starts from nothing at `to`.
		copy = await retryRacedRead(() => copyTranscriptPass(storage, from, to));
	} catch (err) {
		if (isEnoent(err)) return false;
		throw err;
	}
	const title = titleUpdateFromSlot(parseTitleSlotFromContent(copy.head));
	if (title) {
		// A store that names no files gets no precondition: without `expected` its writer reports no append, so the
		// copy holds no size of `to` to expect.
		await storage.updateSessionTitle(
			to,
			title,
			namesFiles(storage) ? { expectedSize: copy.file.size, expectedIdentity: copy.file.identity } : undefined,
		);
	}
	return true;
}

/**
 * One pass of {@link copyTranscript}: the head of `from` it copied and the file its last change left at `to`; on any
 * failure it removes the partial copy and throws.
 */
async function copyTranscriptPass(
	storage: SessionStorage,
	from: string,
	to: string,
): Promise<{ head: string; file: ExpectedFile }> {
	const decoder = new TextDecoder();
	let writer: SessionStorageWriter | undefined;
	let file = absentExpectedFile(to);
	const open = (): SessionStorageWriter =>
		storage.openWriter(to, {
			flags: "w",
			expected: namesFiles(storage) ? () => file : undefined,
			onAppended: next => {
				file = next;
			},
		});
	let head = "";
	let batch = "";
	// Just past the batch's last newline, 0 while it holds none. Only each new chunk is searched for it, so a line
	// longer than a batch is not scanned again as each of its chunks arrives.
	let cut = 0;
	try {
		for await (const chunk of transcriptByteChunks(from, storage)) {
			writer ??= open();
			const text = decoder.decode(chunk, { stream: true });
			if (head.length < SESSION_TITLE_SLOT_BYTES) head += text.slice(0, SESSION_TITLE_SLOT_BYTES - head.length);
			const newline = text.lastIndexOf("\n");
			if (newline !== -1) cut = batch.length + newline + 1;
			batch += text;
			if (batch.length < LINE_STREAM_CHUNK) continue;
			// Whole lines only: a store that records the blobs each append names (SQL storage's references) then
			// finds every reference whole, as a reference never spans lines.
			if (cut === 0) continue;
			await writer.append(batch.slice(0, cut));
			batch = batch.slice(cut);
			cut = 0;
		}
		writer ??= open();
		batch += decoder.decode();
		if (batch) await writer.append(batch);
		await writer.close();
		return { head, file };
	} catch (err) {
		if (writer) {
			await writer.close().catch(() => {});
			await removeCopy(storage, file).catch(() => {});
		}
		throw err;
	}
}

/**
 * Remove the partial copy `copy` names. On a store that names its files only that very file goes: it is moved, under
 * the publish locks of its path and of a staging name only this call knows, to that staging name and removed there
 * before the locks are let go, so the move leaves no file, and no lock sidecar, at either name; a file another writer
 * put at the path stays.
 */
async function removeCopy(storage: SessionStorage, copy: ExpectedFile): Promise<void> {
	if (!namesFiles(storage)) {
		await storage.unlink(copy.path);
		return;
	}
	await storage.rename(copy.path, sessionStagingPath(copy.path), {
		expected: () => copy,
		onMoved: moved => fs.unlinkSync(moved.path),
	});
}

/**
 * Move every file the storage holds under `fromDir` whose name matches
 * `pattern` to the same relative path under `toDir`: what
 * {@link treePlacements} selects. A key-indexed storage passes `*`: it keeps
 * the session's unsent prompt draft (`draft.txt`) beside the subagent
 * transcripts, and no directory move carries its rows. Returns the files it
 * moved, so a later failed step can move them back with
 * {@link restoreTranscripts}. All or nothing: when one move fails, the ones
 * before it are moved back before the error is thrown. A storage with a
 * refusing rename never replaces nor skips a taken destination, whether it
 * was taken before the move, by another client while the move runs, or by an
 * earlier placement of this move (two spellings' children of one name): that
 * move fails with `EEXIST` naming it, so the session's tree never ends up
 * split or holding another session's child. Under file storage the directory
 * move already placed what it could, and a transcript whose destination is
 * taken stays where it is.
 */
export async function moveTranscriptTree(
	storage: SessionStorage,
	fromDir: string,
	toDir: string,
	pattern = "*.jsonl",
): Promise<TranscriptPlacement[]> {
	const moved: TranscriptPlacement[] = [];
	await storage.refresh?.(artifactsTreeScope(...artifactsTreeStems(fromDir), toDir));
	try {
		for (const { from, to } of treePlacements(storage, fromDir, toDir, pattern)) {
			if (!storage.renameNoReplace && (await storage.exists(to))) continue;
			storage.ensureDirSync(path.dirname(to));
			try {
				await (storage.renameNoReplace ? storage.renameNoReplace(from, to) : storage.rename(from, to));
			} catch (err) {
				if (isEnoent(err)) continue;
				throw err;
			}
			moved.push({ from, to });
		}
	} catch (err) {
		try {
			await restoreTranscripts(storage, moved);
		} catch (rollbackErr) {
			// Not the move's own error: some transcripts stay at their new paths.
			throw new Error(
				`Failed to move subagent transcripts and rollback: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
				{ cause: rollbackErr },
			);
		}
		throw err;
	}
	return moved;
}

/**
 * Move transcripts {@link moveTranscriptTree} moved back to where they were,
 * newest move first. With a refusing rename, a key another client wrote at an
 * old path since is kept: the restore fails with `EEXIST` there, leaving that
 * transcript at its new path.
 */
export async function restoreTranscripts(
	storage: SessionStorage,
	moved: readonly TranscriptPlacement[],
): Promise<void> {
	for (const { from, to } of [...moved].reverse()) {
		await (storage.renameNoReplace ? storage.renameNoReplace(to, from) : storage.rename(to, from));
	}
}
