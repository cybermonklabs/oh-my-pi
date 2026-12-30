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
import { artifactIdFromName } from "./artifact-filenames";
import { RESERVED_AGENT_IDS } from "./artifacts-dir-entries";
import { ARCHIVED_SESSION_SUFFIX, isArchivedSessionPath } from "./session-archive";
import { isValidSessionHeader, visitEntriesFromFileStream } from "./session-loader";
import {
	artifactsTreeScope,
	artifactsTreeStems,
	carrySpendSidecar,
	copyTreeJournals,
	FileSessionStorage,
	heldJournalSpend,
	isSpendSidecarName,
	markUncopiedJournals,
	moveSpendSidecar,
	notJournalOrSidecar,
	removeSpendSidecar,
	type SessionStorage,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
} from "./session-storage";
import type { SessionTitleUpdate } from "./session-title-slot";
import {
	type ArtifactRelocation,
	copyTranscript,
	copyTranscriptIfSize,
	sameTranscriptFile,
	type TranscriptPlacement,
	treePlacements,
} from "./session-transcript-tree";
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
 * the session's draft row goes too. A file already at the destination wins
 * unless it is an empty journal that the copy can fill with a guarded write
 * ({@link copyTranscriptIfSize}). A transcript that cannot be copied does not stop the others: each one is tried, so
 * a failure loses that transcript alone, whatever order the storage lists the tree in, and the failures are thrown
 * once all were tried. Returns the files it copied. `check` runs before each copy: when it throws, nothing more is
 * copied.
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
	const failures: unknown[] = [];
	for (const { from, to } of treePlacements(storage, fromDir, toDir, pattern)) {
		let taken: boolean;
		try {
			taken = await storage.exists(to);
		} catch (err) {
			failures.push(err);
			continue;
		}
		if (taken && !to.endsWith(".jsonl")) continue;
		// Outside the catch: a lease that is no longer current stops the whole copy, where a placement that
		// fails loses that transcript alone.
		check();
		try {
			if (await copyTranscriptIfSize(storage, from, to, taken ? 0 : null)) copied.push({ from, to });
		} catch (err) {
			failures.push(err);
		}
	}
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) {
		throw new AggregateError(
			failures,
			`${failures.length} transcripts were not copied: ${failures.map(err => toError(err).message).join("; ")}`,
		);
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
 * move already placed what it could. The recovery sweep takes remaining
 * transcripts with free, authorized destinations: given `relocation` (what that
 * directory move placed), each placement is checked for ownership against it
 * and earlier recovered files ({@link allowsTranscriptRecovery}). `check` runs before each move: when it throws, the
 * moves before it are moved back.
 */
export async function rawMoveTranscriptTree(
	storage: SessionStorage,
	fromDir: string,
	toDir: string,
	pattern: string,
	relocation: ArtifactRelocation | undefined,
	check: () => void,
): Promise<TranscriptPlacement[]> {
	const moved: TranscriptPlacement[] = [];
	const fileStorage = storage instanceof FileSessionStorage;
	const allowPlacement = relocation
		? (placement: TranscriptPlacement): Promise<boolean> =>
				allowsTranscriptRecovery(fromDir, toDir, placement.from, placement.to, relocation, moved)
		: undefined;
	await storage.refresh?.(artifactsTreeScope(...artifactsTreeStems(fromDir), toDir));
	try {
		for (const { from, to } of treePlacements(storage, fromDir, toDir, pattern)) {
			if (!fileStorage && !storage.renameNoReplace && (await storage.exists(to))) continue;
			if (allowPlacement && !(await allowPlacement({ from, to }))) continue;
			check();
			storage.ensureDirSync(path.dirname(to));
			// Parent creation follows the first guard. Resample the journals and the
			// alternate archive name before testing the exact destination entry.
			if (allowPlacement && !(await allowPlacement({ from, to }))) continue;
			let fileIdentity: fs.Stats | undefined;
			try {
				if (fileStorage) {
					fileIdentity = fs.lstatSync(from, { throwIfNoEntry: false });
					// Inspect the directory entry itself, after the async ownership check.
					// A dangling symlink is occupied too. The ordinary rename is not atomic with this check.
					if (!fileIdentity || fs.lstatSync(to, { throwIfNoEntry: false })) continue;
				}
				// The ownership checks above awaited: the lease is checked again right before the move.
				check();
				await (storage.renameNoReplace ? storage.renameNoReplace(from, to) : storage.rename(from, to));
			} catch (err) {
				if (isEnoent(err)) continue;
				throw err;
			}
			moved.push(fileIdentity ? { from, to, fileIdentity } : { from, to });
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

async function lstatMergeEntry(file: string): Promise<fs.Stats | undefined> {
	try {
		return await fs.promises.lstat(file);
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
}

/** Find the first journal the file collector would see, without following symlinks. */
async function findExistingJournal(
	dir: string,
	names: readonly string[],
): Promise<{ name: string; stat: fs.Stats } | undefined> {
	for (const name of names) {
		const stat = await lstatMergeEntry(path.join(dir, name));
		if (stat?.isFile()) return { name, stat };
	}
	return undefined;
}

/** Read only the first record, including from a compressed journal. */
async function readMoveJournalId(file: string): Promise<string | undefined> {
	let id: string | undefined;
	try {
		const stream = Bun.file(file).stream();
		const chunks = isArchivedSessionPath(file) ? stream.pipeThrough(new DecompressionStream("gzip")) : stream;
		await visitEntriesFromFileStream(
			file,
			entry => {
				if (isValidSessionHeader(entry)) id = entry.id;
				return false;
			},
			{ chunks, throwIfMissing: true, maxRecords: 1, maxBytes: 1024 * 1024 },
		);
	} catch {
		// An unreadable journal cannot establish that the destination holds the source session.
		return undefined;
	}
	return id;
}

async function ownsMoveJournal(
	source: string | undefined,
	destination: string,
	observed: fs.Stats,
	placed: fs.Stats | undefined,
): Promise<boolean> {
	if (sameTranscriptFile(placed, observed)) return true;
	if (source === undefined) return false;
	const [sourceId, destinationId] = await Promise.all([readMoveJournalId(source), readMoveJournalId(destination)]);
	return (
		sourceId !== undefined &&
		sourceId === destinationId &&
		sameTranscriptFile(observed, await lstatMergeEntry(destination))
	);
}

/** Follow directory edges owned by the source journal, including one already in the destination bucket. */
async function allowsTranscriptRecovery(
	sourceRoot: string,
	destinationRoot: string,
	from: string,
	to: string,
	relocation: ArtifactRelocation,
	recovered: readonly TranscriptPlacement[],
): Promise<boolean> {
	const placedAt = (file: string) =>
		recovered.findLast(placement => placement.to === file)?.fileIdentity ?? relocation.get(file);

	let source = path.normalize(sourceRoot);
	let destination = path.normalize(destinationRoot);
	const root = await lstatMergeEntry(destination);
	if (root && !root.isDirectory()) return false;
	const relative = path.relative(destination, path.dirname(to));
	let journalScope = true;
	for (const name of relative ? relative.split(path.sep) : []) {
		journalScope &&= !RESERVED_AGENT_IDS.includes(name.toLowerCase());
		if (journalScope) {
			const journals = [`${name}.jsonl`, `${name}${ARCHIVED_SESSION_SUFFIX}`];
			const destinationJournal = await findExistingJournal(destination, journals);
			const sourceJournal = await findExistingJournal(source, journals);
			if (destinationJournal === undefined) {
				// Parent transcripts are considered before their descendants.
				if (sourceJournal !== undefined) return false;
			} else {
				const journalFile = path.join(destination, destinationJournal.name);
				const sourceFile = sourceJournal ? path.join(source, sourceJournal.name) : undefined;
				if (!(await ownsMoveJournal(sourceFile, journalFile, destinationJournal.stat, placedAt(journalFile)))) {
					return false;
				}
			}
		}
		source = path.join(source, name);
		destination = path.join(destination, name);
		const occupant = await lstatMergeEntry(destination);
		if (occupant && !occupant.isDirectory()) return false;
	}
	if (journalScope) {
		// A live file would shadow a foreign archive even with a free .jsonl path.
		const archive = `${to}.gz`;
		const archiveStat = await lstatMergeEntry(archive);
		if (archiveStat?.isFile() && !(await ownsMoveJournal(from, archive, archiveStat, placedAt(archive))))
			return false;
	}
	return true;
}

/** Tie a copy's receipt to the bytes of the original journal without loading it whole. */
async function copiedJournalIdentity(
	from: string,
	to: string,
	original: fs.Stats | undefined,
): Promise<fs.Stats | undefined> {
	const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
	await using source = await fs.promises.open(from, flags);
	await using destination = await fs.promises.open(to, flags);
	const [sourceStat, destinationStat] = await Promise.all([source.stat(), destination.stat()]);
	if (
		!sameTranscriptFile(original, sourceStat) ||
		!destinationStat.isFile() ||
		sourceStat.size !== destinationStat.size
	)
		return undefined;
	const chunkSize = 64 * 1024;
	const sourceBytes = Buffer.allocUnsafe(chunkSize);
	const destinationBytes = Buffer.allocUnsafe(chunkSize);
	for (let offset = 0; offset < sourceStat.size; offset += chunkSize) {
		const bytes = Math.min(chunkSize, sourceStat.size - offset);
		const [left, right] = await Promise.all([
			source.read(sourceBytes, 0, bytes, offset),
			destination.read(destinationBytes, 0, bytes, offset),
		]);
		if (
			left.bytesRead !== bytes ||
			right.bytesRead !== bytes ||
			!sourceBytes.subarray(0, bytes).equals(destinationBytes.subarray(0, bytes))
		)
			return undefined;
	}
	return destinationStat;
}

/**
 * Move one directory entry without replacing anything that has appeared at
 * `to` since the caller listed the destination. `link(2)` refuses an existing
 * target where `rename(2)` would silently overwrite it; where hard links are
 * unavailable an exclusive copy keeps the same guarantee. A directory rename
 * only ever replaces an empty directory, which is harmless.
 */
async function moveEntryWithoutReplacing(
	from: string,
	to: string,
	isDirectory: boolean,
	journal = false,
): Promise<fs.Stats | undefined> {
	if (isDirectory) {
		await fs.promises.rename(from, to);
		return;
	}
	if (isSpendSidecarName(from)) {
		// Its journal's move binds it again (below); one with no journal beside it names nothing.
		if (!fs.existsSync(from.slice(0, -".spend".length))) await fs.promises.unlink(from).catch(() => undefined);
		return;
	}
	// A link moves the file's change time: the journal's summary, read before, is bound again after.
	const held = heldJournalSpend(from);
	// A hard link publishes the source inode. Do not infer it later from the destination pathname.
	let placed = journal ? await lstatMergeEntry(from) : undefined;
	let copied = false;
	try {
		await fs.promises.link(from, to);
	} catch (err) {
		if (isEexist(err)) throw err;
		await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
		copied = true;
		if (journal) placed = await copiedJournalIdentity(from, to, placed);
	}
	// The destination holds another file: the source stays where it is, and so does each side's summary —
	// the source's sidecar still names the source, and nothing of this move's is bound to a foreign file.
	if (journal && !sameTranscriptFile(placed, await lstatMergeEntry(to))) return undefined;
	if (copied) {
		// A copy is a new file: it takes the summary read of the source before the copy, while the source still is
		// what that reading named.
		carrySpendSidecar(from, to, held);
		await unlinkMovedSource(from, to);
		removeSpendSidecar(from);
		return placed;
	}
	await unlinkMovedSource(from, to);
	moveSpendSidecar(from, to, held);
	return placed;
}

async function unlinkMovedSource(from: string, to: string): Promise<void> {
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
		const id = entry.isDirectory() ? undefined : artifactIdFromName(entry.name);
		if (id !== undefined) takenIds.add(id);
	}
	return { occupants, takenIds };
}

/**
 * Move `source`'s entries into `destination`, recursing into directories that
 * exist on both sides, then remove `source` once it is empty. Nothing at the
 * destination is ever replaced: an entry whose name — or, for `<id>.<tool>.log`
 * artifact files, whose id — is already taken stays at the source, as does one
 * whose move fails. A child session's directory also stays at the source if
 * this merge did not place its journal at the destination. Once moving has
 * begun this never throws, so the caller is never left with a session file
 * rolled back away from artifacts that already moved. Returns the entries
 * left at the source, each with its reason.
 */
async function mergeDirectoryInto(
	source: string,
	destination: string,
	relocation: ArtifactRelocation,
	stranded: string[] = [],
	prefix = "",
): Promise<string[]> {
	let { occupants, takenIds } = await destinationOccupancy(destination);
	const strandedBefore = stranded.length;
	const entries = await fs.promises.readdir(source, { withFileTypes: true });
	const journalScope = !prefix.split("/").some(name => RESERVED_AGENT_IDS.includes(name.toLowerCase()));
	const sourceFiles = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
	// Place each journal before deciding whether its directory can follow it.
	entries.sort((a, b) => Number(a.isDirectory()) - Number(b.isDirectory()));
	for (const entry of entries) {
		const from = path.join(source, entry.name);
		const to = path.join(destination, entry.name);
		const label = prefix + entry.name;
		const id = entry.isDirectory() ? undefined : artifactIdFromName(entry.name);
		try {
			// A writer can publish another `<id>.*` file while earlier entries move,
			// and a different file name slips past link(2)'s EEXIST; list again right
			// before an id-bearing move so the check is one syscall old, not the
			// whole merge. Inside the boundary: a failed listing strands this entry
			// like a failed move would, instead of aborting a merge already under way.
			const isDirectory = entry.isDirectory();
			const otherJournal = !journalScope
				? undefined
				: isArchivedSessionPath(entry.name)
					? entry.name.slice(0, -".gz".length)
					: entry.name.endsWith(".jsonl")
						? `${entry.name}.gz`
						: undefined;
			if (id !== undefined) ({ occupants, takenIds } = await destinationOccupancy(destination));
			if (isDirectory && journalScope && !RESERVED_AGENT_IDS.includes(entry.name.toLowerCase())) {
				// The export collector associates a directory with its sibling journal,
				// preferring a live file over its archive.
				const journals = [`${entry.name}.jsonl`, `${entry.name}${ARCHIVED_SESSION_SUFFIX}`];
				const sourceJournal = journals.find(name => sourceFiles.has(name));
				const destinationJournal = await findExistingJournal(destination, journals);
				let owned = sourceJournal === undefined && destinationJournal === undefined;
				if (destinationJournal) {
					const journalFile = path.join(destination, destinationJournal.name);
					const sourceFile = sourceJournal ? path.join(source, sourceJournal) : undefined;
					owned = await ownsMoveJournal(
						sourceFile,
						journalFile,
						destinationJournal.stat,
						relocation.get(journalFile),
					);
				}
				if (!owned) {
					stranded.push(`${label} (journal did not move)`);
					continue;
				}
			} else if (entry.isFile() && otherJournal !== undefined) {
				// A live journal and its archive use the same child directory.
				const otherPath = path.join(destination, otherJournal);
				const other = await lstatMergeEntry(otherPath);
				if (other?.isFile() && !(await ownsMoveJournal(from, otherPath, other, relocation.get(otherPath)))) {
					stranded.push(`${label} (journal name taken)`);
					continue;
				}
			}
			// A writer can create a child directory after the initial listing.
			const occupant = isDirectory ? await lstatMergeEntry(to) : occupants.get(entry.name);
			if (occupant === undefined && (id === undefined || !takenIds.has(id))) {
				if (isDirectory) {
					try {
						await moveEntryWithoutReplacing(from, to, true);
					} catch (err) {
						if (!isFsError(err) || err.code !== "EXDEV") throw err;
						await fs.promises.mkdir(to);
						await mergeDirectoryInto(from, to, relocation, stranded, `${label}/`);
					}
				} else {
					const journal = entry.isFile() && otherJournal !== undefined;
					const placed = await moveEntryWithoutReplacing(from, to, false, journal);
					if (placed) relocation.set(to, placed);
					else if (journal) stranded.push(`${label} (journal changed during move)`);
				}
			} else if (occupant?.isDirectory() && isDirectory) {
				await mergeDirectoryInto(from, to, relocation, stranded, `${label}/`);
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
 * Relocate a session's artifacts directory for `SessionManager.moveTo`, recording in `relocation` each journal the
 * merge placed. `check` runs once, before anything moves: a merge, once begun, never throws (see
 * {@link mergeDirectoryInto}).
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
 * resolved: numeric artifact ids name tool logs within one directory, so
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
	relocation: ArtifactRelocation,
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
	const stranded = await mergeDirectoryInto(source, destination, relocation);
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
 * `local://`) makes the directory while the copy starts. The journals are copied by `copyTreeJournals`, not by `cp`,
 * so whether this copy wrote a given journal is known rather than inferred from its state: only a journal this copy
 * created takes its source's summary, and one already there keeps its own (session-storage.ts). Returns the journals
 * it could not copy. `check` runs first, and again before the journals are copied.
 */
export async function rawCopyArtifactsDirectory(
	source: string,
	destination: string,
	check: () => void,
): Promise<{ failed: string[] }> {
	check();
	await fs.promises.mkdir(destination, { recursive: true });
	await fs.promises.cp(source, destination, {
		recursive: true,
		force: false,
		errorOnExist: false,
		filter: notJournalOrSidecar,
	});
	check();
	return copyTreeJournals(source, destination, { replace: false });
}

/**
 * Leave an empty journal under `toDir` for each journal of `fromDir` a copy did not write, through the store the copy
 * used ({@link markUncopiedJournals}). Returns the marks it could not write. `check` runs first.
 */
export async function rawMarkUncopiedJournals(
	storage: SessionStorage,
	fromDir: string,
	toDir: string,
	check: () => void,
): Promise<{ unmarked: string[] }> {
	check();
	return markUncopiedJournals(storage, fromDir, toDir);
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
