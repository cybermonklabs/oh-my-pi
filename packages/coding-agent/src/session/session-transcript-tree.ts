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
import { isEexist, isEnoent } from "@oh-my-pi/pi-utils";
import { SESSION_TITLE_SLOT_BYTES } from "./session-entries";
import { transcriptByteChunks } from "./session-loader";
import {
	artifactsKeyPrefix,
	artifactsTreeKeys,
	artifactsTreeScope,
	artifactsTreeStems,
	FileSessionStorage,
	LINE_STREAM_CHUNK,
	retryRacedRead,
	type SessionStorage,
	type SessionStorageWriter,
	sessionStagingPath,
} from "./session-storage";
import { eexist } from "./session-storage-errors";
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
 * placed, one written there since, also while this copy read its source, or
 * one an earlier placement of this copy took) wins, and that copy is dropped
 * ({@link copyTranscript}). Returns the files it copied.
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
		// Only a shortcut past a destination taken already: the copy's own publish is what refuses one taken later.
		if (await storage.exists(to)) continue;
		try {
			// Removed since the listing: nothing left to copy.
			if (!(await copyTranscript(storage, from, to))) continue;
		} catch (err) {
			// Taken while this copy read its source: the write that landed there was accepted, and it wins.
			if (isEexist(err)) continue;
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
 * head is set on the copy as a whole write would set it. A full rewrite or delete
 * of `from` between two chunks removes the partial copy and copies `from` again
 * from its start, as often as {@link retryRacedRead} allows.
 *
 * The copy is STAGED under a key of its own beside `to` ({@link sessionStagingPath})
 * and published at `to` only while `to` is absent, in one step no write comes
 * between ({@link publishNoReplace}). Writing `to` itself lost accepted writes: the
 * copy reads its source for as long as the source takes, a write that lands at `to`
 * meanwhile (a subagent of the new session, another client) was accepted, and
 * opening `to` for writing truncated it, while the cleanup of a failed copy
 * unlinked it. Returns false, leaving nothing at `to`, when `from` is gone;
 * rejects with EEXIST, leaving `to` as it is, when `to` is taken by the time the
 * copy publishes; any other failure removes the staged copy, never `to`, and throws.
 */
export async function copyTranscript(storage: SessionStorage, from: string, to: string): Promise<boolean> {
	const staging = sessionStagingPath(to);
	// A key-indexed store opens a writer only on a path it loaded: the staging key and the destination are loaded
	// by their keys first.
	await storage.load?.({ paths: [staging, to] });
	let head: string;
	try {
		// Each pass removes its partial copy when it fails, so a rerun after a race starts from nothing staged.
		head = await retryRacedRead(() => copyTranscriptPass(storage, from, staging));
	} catch (err) {
		if (isEnoent(err)) return false;
		throw err;
	}
	try {
		// The title goes on the staged copy: the publish carries it, so `to` never holds this body untitled.
		const title = titleUpdateFromSlot(parseTitleSlotFromContent(head));
		if (title) await storage.updateSessionTitle(staging, title);
		await publishNoReplace(storage, staging, to);
	} catch (err) {
		await storage.unlink(staging).catch(() => {});
		throw err;
	}
	return true;
}

/**
 * Publish the staged copy at `staging` as `to` only while `to` is absent, in one step no write comes between, and
 * reject with EEXIST otherwise, leaving `to` as it is. A key-indexed store's refusing rename does it, against this
 * store's view and against a row another client committed. File storage links: `link(2)` refuses an existing target
 * where `rename(2)` would replace it, and where hard links are unavailable an exclusive copy keeps the same
 * guarantee, as a session's artifact move does. Any other store (memory storage) checks and renames in one turn,
 * which is one step only while that store's rename moves within the call that made it
 * ({@link movedWithinCall}), as {@link SessionStorage.rename} asks of a store that implements no
 * {@link SessionStorage.renameNoReplace}. A move still in flight when its call returns is NOT one step: a write
 * that lands at `to` while it runs is accepted and then replaced, and the copy would report success over the
 * bytes it lost. So this publish reads the move in the turn that started it, and where it has not landed it
 * WITHDRAWS the staged copy at once: a store that has not taken those bytes yet then finds nothing to move and
 * leaves `to` as it is. What came of the withdrawal says what happened: a destination another write took
 * meanwhile wins (EEXIST, this copy is dropped, as for a destination taken before the publish), and a store that
 * published the staged copy anyway, or one that left `to` free, rejects naming `to` and the one method that makes
 * this publish one step again. It never reports a copy whose destination it cannot account for.
 */
async function publishNoReplace(storage: SessionStorage, staging: string, to: string): Promise<void> {
	if (storage.renameNoReplace) {
		await storage.renameNoReplace(staging, to);
		return;
	}
	if (storage instanceof FileSessionStorage) {
		try {
			await fs.promises.link(staging, to);
		} catch (err) {
			if (isEexist(err)) throw err;
			await fs.promises.copyFile(staging, to, fs.constants.COPYFILE_EXCL);
		}
		// The copy is published: a staged file left behind is not a failed copy, and `omp gc` reclaims it.
		await storage.unlink(staging).catch(() => {});
		return;
	}
	if (storage.existsSync(to)) throw eexist(to);
	const moving = storage.rename(staging, to);
	// Read in the turn that made the call, before any other write can be accepted: the check and the move were
	// one step only while this is true.
	if (movedWithinCall(storage, staging, to)) {
		await moving;
		return;
	}
	// The staged copy is this copy's own key, so withdrawing it takes nothing a session wrote.
	const withdrawing = storage.unlink(staging).then(
		() => true,
		() => false,
	);
	const published = await moving.then(
		() => true,
		() => false,
	);
	await withdrawing;
	// Taken while the move was in flight: that write was accepted, it stays, and this copy is dropped.
	if (!published && storage.existsSync(to)) throw eexist(to);
	throw new Error(
		`Cannot publish the transcript copy at ${to} without replacing it: this storage's rename had not moved ${staging} when its call returned, ${
			published
				? "and it published the staged copy after this publish withdrew it, over anything accepted at that key while it ran"
				: "and nothing had taken that key when it ran, so the staged copy was withdrawn unpublished"
		}. A storage whose rename does not move within its call must implement renameNoReplace.`,
	);
}

/**
 * Whether the move `storage.rename(from, to)` started has landed, read in the turn that made the call: `to` holds
 * it and `from` is gone, so no write could be accepted between the caller's check of `to` and the move. False
 * says the move is still in flight, whatever the promise it returned settles as later.
 */
function movedWithinCall(storage: SessionStorage, from: string, to: string): boolean {
	return storage.existsSync(to) && !storage.existsSync(from);
}

/**
 * One pass of {@link copyTranscript} into its staging key: the head of `from` it copied; on any failure it removes
 * the partial staged copy and throws.
 */
async function copyTranscriptPass(storage: SessionStorage, from: string, staging: string): Promise<string> {
	const decoder = new TextDecoder();
	let writer: SessionStorageWriter | undefined;
	let head = "";
	let batch = "";
	// Just past the batch's last newline, 0 while it holds none. Only each new chunk is searched for it, so a line
	// longer than a batch is not scanned again as each of its chunks arrives.
	let cut = 0;
	try {
		for await (const chunk of transcriptByteChunks(from, storage)) {
			writer ??= storage.openWriter(staging, { flags: "w" });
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
		writer ??= storage.openWriter(staging, { flags: "w" });
		batch += decoder.decode();
		if (batch) await writer.append(batch);
		await writer.close();
		return head;
	} catch (err) {
		if (writer) {
			await writer.close().catch(() => {});
			await storage.unlink(staging).catch(() => {});
		}
		throw err;
	}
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
 * taken stays where it is, whether it was taken before this move looked or
 * while the move ran ({@link moveNoReplace}).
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
				await (storage.renameNoReplace ? storage.renameNoReplace(from, to) : moveNoReplace(storage, from, to));
			} catch (err) {
				if (isEnoent(err)) continue;
				// Taken since this move looked, on a storage whose rename does not refuse one: that write was
				// accepted, it stays, and this transcript stays where it is, as one taken before the look does.
				// A refusing rename fails the move instead, so the tree is never left split.
				if (!storage.renameNoReplace && isEexist(err)) continue;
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
 * Move `from` onto `to` on a storage with no refusing rename, without replacing a transcript written at `to`
 * since {@link moveTranscriptTree} looked for one. File storage links: `link(2)` refuses a target that exists
 * where `rename(2)` replaces it, and the source is unlinked once the link holds, so the inode a live writer
 * appends to is the one at `to`; where hard links are unavailable (another device, a filesystem without them)
 * the replacing rename stays, because copying the transcript instead would leave the lines that writer appends
 * next in an unlinked file. Any other store checks and renames in one turn, which is one step only while its
 * rename moves within the call that made it ({@link movedWithinCall}): a move still in flight when the call
 * returns can replace a write accepted at `to` while it runs, and the source here is the session's own
 * transcript, which this move never withdraws as {@link publishNoReplace} withdraws a staged copy. So it reports
 * that move, naming `to`, rather than a move whose destination it cannot account for. Rejects with EEXIST when
 * `to` is taken.
 */
async function moveNoReplace(storage: SessionStorage, from: string, to: string): Promise<void> {
	if (storage instanceof FileSessionStorage) {
		try {
			await fs.promises.link(from, to);
		} catch (err) {
			if (isEexist(err) || isEnoent(err)) throw err;
			await storage.rename(from, to);
			return;
		}
		await storage.unlink(from);
		return;
	}
	if (storage.existsSync(to)) throw eexist(to);
	const moving = storage.rename(from, to);
	if (movedWithinCall(storage, from, to)) {
		await moving;
		return;
	}
	await moving.catch(() => {});
	throw new Error(
		`Cannot move the transcript ${from} to ${to} without replacing it: this storage's rename had not moved it when its call returned, so a write accepted at ${to} while it ran is replaced by it. A storage whose rename does not move within its call must implement renameNoReplace.`,
	);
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
