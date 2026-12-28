/**
 * The raw journal writes of a session store: every call here writes, moves or deletes a session journal (or a file
 * beside it) with no check of who may. Only `writer-lease.ts` imports this module (an `eslint/no-restricted-imports`
 * entry in `.oxlintrc.json` refuses it anywhere else): every journal write goes through that module's one write
 * function, which first checks that the caller's `WriterLease` is current, and hands that lease to the store with the
 * write: a store that takes no ownership lease checks the write against the lease's consent (`SessionStorage`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isEexist, isEnoent, isEnotempty, isFsError, logger, toError } from "@oh-my-pi/pi-utils";
import {
	artifactsTreeScope,
	artifactsTreeStems,
	FileSessionStorage,
	type SessionStorage,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
} from "./session-storage";
import type { SessionTitleUpdate } from "./session-title-slot";
import { copyTranscript, type TranscriptPlacement, treePlacements } from "./session-transcript-tree";
import type { WriterLease } from "./writer-lease";

/** Open the append writer of `file`: every write it makes goes under `lease`. */
export function rawOpenWriter(
	storage: SessionStorage,
	lease: WriterLease,
	file: string,
	options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
): SessionStorageWriter {
	return storage.openWriter(file, options, lease);
}

/** Replace `file` with `lines`, synchronously (a store without a line writer gets them joined). */
export function rawWriteLinesSync(
	storage: SessionStorage,
	lease: WriterLease,
	file: string,
	lines: Iterable<string>,
	options?: SessionStorageWriteOptions,
): void {
	if (storage.writeLinesSync) storage.writeLinesSync(file, lines, options, lease);
	else storage.writeTextSync(file, Array.from(lines).join(""), options, lease);
}

/** Replace `file` with `content`, synchronously. */
export function rawWriteTextSync(
	storage: SessionStorage,
	lease: WriterLease,
	file: string,
	content: string,
	options?: SessionStorageWriteOptions,
): void {
	storage.writeTextSync(file, content, options, lease);
}

/** Replace `file` with `lines` in one atomic publish (a store without a line writer gets them joined). */
export function rawWriteLinesAtomic(
	storage: SessionStorage,
	lease: WriterLease,
	file: string,
	lines: Iterable<string>,
	options?: WriteTextAtomicOptions,
): Promise<void> {
	return storage.writeLinesAtomic
		? storage.writeLinesAtomic(file, lines, options, lease)
		: storage.writeTextAtomic(file, Array.from(lines).join(""), options, lease);
}

/** Replace `file` with `content` in one atomic publish. */
export function rawWriteTextAtomic(
	storage: SessionStorage,
	lease: WriterLease,
	file: string,
	content: string,
	options?: WriteTextAtomicOptions,
): Promise<void> {
	return storage.writeTextAtomic(file, content, options, lease);
}

/** Write `file`'s title slot. */
export function rawUpdateSessionTitle(
	storage: SessionStorage,
	lease: WriterLease,
	file: string,
	update: SessionTitleUpdate,
): Promise<void> {
	return storage.updateSessionTitle(file, update, lease);
}

/** Move `file` to `to`; with `noReplace`, refused when `to` exists (on a store that can tell). */
export function rawRename(
	storage: SessionStorage,
	lease: WriterLease,
	file: string,
	to: string,
	noReplace: boolean,
): Promise<void> {
	return noReplace && storage.renameNoReplace
		? storage.renameNoReplace(file, to, lease)
		: storage.rename(file, to, lease);
}

/**
 * Move the journal `file` to `to` across devices, on file storage, whose rename cannot: stage a copy beside `to`,
 * flush it, then publish it with a link and remove the source synchronously, so no in-process writer lands between
 * the two. The source stays the journal while the copy runs; a source that changed during a copy is copied again.
 * `check` runs before each copy and again before the publish: when it throws, nothing is published, the staged copy
 * is removed and the source stays.
 */
export async function rawMoveAcrossDevices(file: string, to: string, check: () => void): Promise<void> {
	const staging = `${to}.${process.pid}.${crypto.randomUUID()}.move`;
	try {
		for (;;) {
			check();
			const before = fs.statSync(file, { bigint: true });
			await fs.promises.copyFile(file, staging);
			const after = fs.statSync(file, { bigint: true });
			if (before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs) continue;
			// Flush the completed copy before making it discoverable. Neither the staged copy nor an existing
			// destination is ever a live write target.
			const fd = fs.openSync(staging, "r+");
			try {
				fs.fsyncSync(fd);
			} finally {
				fs.closeSync(fd);
			}
			check();
			fs.linkSync(staging, to);
			try {
				fs.unlinkSync(file);
			} catch (error) {
				fs.unlinkSync(to);
				throw error;
			}
			return;
		}
	} finally {
		await fs.promises.unlink(staging).catch(error => {
			if (!isEnoent(error))
				logger.warn("Failed to remove staged move copy", { staging, error: toError(error).message });
		});
	}
}

/**
 * Copy every file the storage holds under `fromDir` whose name matches
 * `pattern` (default: transcripts) to the same relative path under `toDir`:
 * what {@link treePlacements} selects. A key-indexed storage passes `*` so
 * the session's draft row goes too. Never replaces: a file already at the
 * destination (one the filesystem copy of the artifacts directory already
 * placed, one written there since, or one an earlier placement of this copy
 * took) wins. Returns the files it copied. `check` runs before each copy: when it throws, nothing more is copied.
 */
export async function rawCopyTranscriptTree(
	storage: SessionStorage,
	fromDir: string,
	toDir: string,
	pattern: string,
	check: () => void,
): Promise<TranscriptPlacement[]> {
	const copied: TranscriptPlacement[] = [];
	// A shared store may hold rows another client committed since this one
	// loaded its view; a tree copy that missed them would drop children. It
	// reads every tree the copy selects from and the destination's.
	await storage.refresh?.(artifactsTreeScope(...artifactsTreeStems(fromDir), toDir));
	for (const { from, to } of treePlacements(storage, fromDir, toDir, pattern)) {
		if (await storage.exists(to)) continue;
		check();
		// Removed since the listing: nothing left to copy.
		if (!(await copyTranscript(storage, from, to))) continue;
		copied.push({ from, to });
	}
	return copied;
}

/**
 * Move every file the storage holds under `fromDir` whose name matches
 * `pattern` to the same relative path under `toDir`: what
 * {@link treePlacements} selects. A key-indexed storage passes `*`: it keeps
 * the session's unsent prompt draft (`draft.txt`) beside the subagent
 * transcripts, and no directory move carries its rows. Returns the files it
 * moved, so a later failed step can move them back with
 * {@link rawRestoreTranscripts}. All or nothing: when one move fails, the ones
 * before it are moved back before the error is thrown. A storage with a
 * refusing rename never replaces nor skips a taken destination, whether it
 * was taken before the move, by another client while the move runs, or by an
 * earlier placement of this move (two spellings' children of one name): that
 * move fails with `EEXIST` naming it, so the session's tree never ends up
 * split or holding another session's child. Under file storage the directory
 * move already placed what it could, and a transcript whose destination is
 * taken stays where it is. `check` runs before each move: when it throws, the moves before it are moved back.
 */
export async function rawMoveTranscriptTree(
	storage: SessionStorage,
	fromDir: string,
	toDir: string,
	pattern: string,
	check: () => void,
): Promise<TranscriptPlacement[]> {
	const moved: TranscriptPlacement[] = [];
	await storage.refresh?.(artifactsTreeScope(...artifactsTreeStems(fromDir), toDir));
	try {
		for (const { from, to } of treePlacements(storage, fromDir, toDir, pattern)) {
			if (!storage.renameNoReplace && (await storage.exists(to))) continue;
			check();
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
			await rawRestoreTranscripts(storage, moved, check);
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
 * Move transcripts {@link rawMoveTranscriptTree} moved back to where they were,
 * newest move first. With a refusing rename, a key another client wrote at an
 * old path since is kept: the restore fails with `EEXIST` there, leaving that
 * transcript at its new path. `check` runs before each move back.
 */
export async function rawRestoreTranscripts(
	storage: SessionStorage,
	moved: readonly TranscriptPlacement[],
	check: () => void,
): Promise<void> {
	for (const { from, to } of [...moved].reverse()) {
		check();
		await (storage.renameNoReplace ? storage.renameNoReplace(to, from) : storage.rename(to, from));
	}
}

/** The numeric id an artifact file name (`<id>.<tool>.log`) carries, if any. */
function artifactIdOf(name: string): string | undefined {
	return /^(\d+)\./.exec(name)?.[1];
}

/**
 * Move one directory entry without replacing anything that has appeared at
 * `to` since the caller listed the destination. `link(2)` refuses an existing
 * target where `rename(2)` would silently overwrite it; where hard links are
 * unavailable an exclusive copy keeps the same guarantee. A directory rename
 * only ever replaces an empty directory, which is harmless.
 */
async function moveEntryWithoutReplacing(from: string, to: string, isDirectory: boolean): Promise<void> {
	if (isDirectory) {
		await fs.promises.rename(from, to);
		return;
	}
	try {
		await fs.promises.link(from, to);
	} catch (err) {
		if (isEexist(err)) throw err;
		await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
	}
	try {
		await fs.promises.unlink(from);
	} catch (err) {
		// The entry has landed; a second copy left behind is not a failed move.
		if (!isEnoent(err)) logger.debug("Artifact placed but its source copy could not be removed", { from, to });
	}
}

/** What `destination` currently holds: entries by name, and the artifact ids (`<id>.<tool>.log`) already in use. */
async function destinationOccupancy(
	destination: string,
): Promise<{ occupants: Map<string, fs.Dirent>; takenIds: Set<string> }> {
	const present = await fs.promises.readdir(destination, { withFileTypes: true });
	const occupants = new Map(present.map(entry => [entry.name, entry]));
	const takenIds = new Set<string>();
	for (const entry of present) {
		const id = artifactIdOf(entry.name);
		if (id !== undefined) takenIds.add(id);
	}
	return { occupants, takenIds };
}

/**
 * Move `source`'s entries into `destination`, recursing into directories that
 * exist on both sides, then remove `source` once it is empty. Nothing at the
 * destination is ever replaced: an entry whose name — or, for `<id>.<tool>.log`
 * artifact files, whose id — is already taken stays at the source, as does one
 * whose move fails. Once moving has begun this never throws, so the caller is
 * never left with a session file rolled back away from artifacts that already
 * moved. Returns the entries left at the source, each with its reason.
 */
async function mergeDirectoryInto(
	source: string,
	destination: string,
	stranded: string[] = [],
	prefix = "",
): Promise<string[]> {
	let { occupants, takenIds } = await destinationOccupancy(destination);
	const strandedBefore = stranded.length;
	for (const entry of await fs.promises.readdir(source, { withFileTypes: true })) {
		const from = path.join(source, entry.name);
		const to = path.join(destination, entry.name);
		const label = prefix + entry.name;
		const id = artifactIdOf(entry.name);
		try {
			// A writer can publish another `<id>.*` file while earlier entries move,
			// and a different file name slips past link(2)'s EEXIST; list again right
			// before an id-bearing move so the check is one syscall old, not the
			// whole merge. Inside the boundary: a failed listing strands this entry
			// like a failed move would, instead of aborting a merge already under way.
			if (id !== undefined) ({ occupants, takenIds } = await destinationOccupancy(destination));
			const occupant = occupants.get(entry.name);
			if (occupant === undefined && (id === undefined || !takenIds.has(id))) {
				if (entry.isDirectory()) {
					try {
						await moveEntryWithoutReplacing(from, to, true);
					} catch (err) {
						if (!isFsError(err) || err.code !== "EXDEV") throw err;
						await fs.promises.mkdir(to);
						await mergeDirectoryInto(from, to, stranded, `${label}/`);
					}
				} else {
					await moveEntryWithoutReplacing(from, to, false);
				}
			} else if (occupant?.isDirectory() && entry.isDirectory()) {
				await mergeDirectoryInto(from, to, stranded, `${label}/`);
			} else {
				stranded.push(`${label} (${occupant === undefined ? "id" : "name"} taken)`);
			}
		} catch (err) {
			// ENOENT: the entry vanished under us (a writer's temp file); nothing to move.
			if (!isEnoent(err)) stranded.push(`${label} (${isFsError(err) ? err.code : String(err)})`);
		}
	}
	try {
		await fs.promises.rmdir(source);
	} catch (err) {
		// Still occupied by a collision recorded above, by an entry a writer landed
		// mid-merge, or held open (EBUSY): the directory stays behind.
		if (!isEnoent(err) && (stranded.length === strandedBefore || !isEnotempty(err))) {
			stranded.push(`${prefix || "."} (${isFsError(err) ? err.code : String(err)})`);
		}
	}
	return stranded;
}

/**
 * Relocate a session's artifacts directory for `SessionManager.moveTo`. `check` runs once, before anything moves:
 * a merge, once begun, never throws (see {@link mergeDirectoryInto}).
 *
 * The destination may already exist: a session moving back into a bucket it
 * lived in before finds its own `<id>/` there whenever a writer that captured
 * the old path — subagents adopt the parent's `ArtifactManager`, eval
 * subprocesses inherit `PI_ARTIFACTS_DIR` — kept writing after the move away.
 * Renaming onto an existing directory fails with a platform-specific code
 * (ENOTEMPTY, EEXIST, EPERM on Windows), so the fallback is decided by what is
 * there, not by the code: an existing directory is merged into.
 *
 * A name or artifact id taken on both sides is left at the source rather than
 * resolved: artifact ids resolve by `<id>.` prefix against one directory, so
 * overwriting the destination copy or parking a renamed duplicate beside it
 * would each destroy or misdirect a referenced artifact. The copy already at
 * the destination keeps the id; the session's own copy stays at the source,
 * retained on disk under the path the header's `previousSessionFiles` records
 * but not reachable through `artifact://` — two writers that shared one id
 * space cannot both be.
 */
export async function rawRelocateArtifactsDirectory(
	source: string,
	destination: string,
	check: () => void,
): Promise<"renamed" | "merged"> {
	check();
	try {
		await fs.promises.rename(source, destination);
		return "renamed";
	} catch (err) {
		// lstat on both sides: a symlink is never merged through, whichever end it
		// is on — the destination's target is not this session's directory, and a
		// symlinked source would have its target's contents moved out from under
		// it. Only a real directory on each side is a merge.
		const [occupant, origin] = await Promise.all([
			fs.promises.lstat(destination).catch((statErr: unknown) => {
				if (isEnoent(statErr)) return null;
				throw err;
			}),
			fs.promises.lstat(source),
		]);
		if (occupant === null && origin.isDirectory() && isFsError(err) && err.code === "EXDEV") {
			await fs.promises.mkdir(destination);
		} else if (occupant === null || !occupant.isDirectory() || !origin.isDirectory()) {
			throw err;
		}
	}
	const stranded = await mergeDirectoryInto(source, destination);
	if (stranded.length > 0) {
		logger.warn("Merged session artifacts into an existing directory; some entries left at source", {
			source,
			destination,
			stranded,
		});
	} else {
		logger.info("Merged session artifacts into an existing directory", { source, destination });
	}
	return "merged";
}

/** Rename the directory `from` to `to` (an artifacts directory moved back); `check` runs first. */
export async function rawRenameDirectory(from: string, to: string, check: () => void): Promise<void> {
	check();
	await fs.promises.rename(from, to);
}

/**
 * Copy the directory `source` into `destination`, never replacing an entry already there. The destination is made
 * first and merged into: Bun's `cp` fails with EEXIST when another writer (the moved session's artifact manager,
 * `local://`) makes the directory while the copy starts. `check` runs first.
 */
export async function rawCopyArtifactsDirectory(source: string, destination: string, check: () => void): Promise<void> {
	check();
	await fs.promises.mkdir(destination, { recursive: true });
	await fs.promises.cp(source, destination, { recursive: true, force: false, errorOnExist: false });
}

/** Delete the session journal `file` and its artifacts; `undefined` for a journal no session lease covers. */
export function rawDeleteSessionWithArtifacts(
	storage: SessionStorage,
	lease: WriterLease | undefined,
	file: string,
): Promise<void> {
	return storage.deleteSessionWithArtifacts(file, lease);
}

/**
 * Copy the journal `from` to `to`: a file copy under file storage, else chunk by chunk through the store
 * (`copyTranscript`). False, leaving nothing at `to`, when `from` is gone.
 */
export async function rawCopyJournal(storage: SessionStorage, from: string, to: string): Promise<boolean> {
	if (!(storage instanceof FileSessionStorage)) return copyTranscript(storage, from, to);
	try {
		await fs.promises.copyFile(from, to);
		return true;
	} catch (err) {
		if (isEnoent(err)) return false;
		throw err;
	}
}

/**
 * Delete the session journal `file` and its artifacts when `shouldDelete` accepts its content, on a store that can
 * decide that atomically; `undefined` on one that cannot.
 */
export function rawDeleteSessionWithArtifactsIf(
	storage: SessionStorage,
	lease: WriterLease,
	file: string,
	shouldDelete: (content: string) => boolean,
): Promise<boolean> | undefined {
	return storage.deleteSessionWithArtifactsIf?.(file, shouldDelete, lease);
}

/**
 * Write the whole file `file`: a new journal's first bytes under its `lease`, or a file beside a journal, which takes
 * none.
 */
export function rawWriteText(
	storage: SessionStorage,
	file: string,
	content: string,
	lease?: WriterLease,
): Promise<void> {
	return storage.writeText(file, content, lease);
}

/** Remove the file `file`. */
export function rawUnlink(storage: SessionStorage, file: string): Promise<void> {
	return storage.unlink(file);
}
