/**
 * The cold archive `omp gc --archive` writes to, and the way back out of it.
 *
 * `gc --archive` gzips a transcript to
 * `<agentDir>/archive/sessions/<bucket>/<name>.jsonl.gz` and moves its
 * artifact tree beside it. Nothing else in the agent writes there. A session
 * stays resumable because every read path that misses in the live sessions
 * tree falls back to this module, and because a session is restored to its
 * original path before any component opens it for writing — a `.jsonl.gz` is
 * never handed to the session writer.
 *
 * The archive root is routinely a symlink onto another filesystem (it is one
 * on the machine this was written for), so every walk follows symlinks and
 * nothing here renames or hard-links across the two roots.
 *
 * A restore moves a session between the two trees in two steps (transcript,
 * then artifact tree), which is also what the archive phase does in reverse,
 * so both hold `<agentDir>/gc.lock` while they do it.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { getAgentDir, getSessionsDir, isEexist, isEnoent } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { withGcLock } from "./gc-lock";
import type { SpendFileIdentity } from "./session-spend";
import { carrySpendSidecar, heldJournalSpend, isSpendSidecarName, sessionStagingPath } from "./session-storage";

/** Suffix `gc --archive` gives a transcript it has compressed. */
export const ARCHIVED_SESSION_SUFFIX = ".jsonl.gz";
const SESSION_SUFFIX = ".jsonl";
const ARCHIVED_SESSION_GLOB = new Bun.Glob(`*/*${ARCHIVED_SESSION_SUFFIX}`);

/** `<agentDir>/archive/sessions`, the root `gc --archive` moves transcripts into. */
export function getArchivedSessionsDir(agentDir?: string): string {
	return path.join(path.dirname(getSessionsDir(agentDir)), "archive", "sessions");
}

export function isArchivedSessionPath(file: string): boolean {
	return file.endsWith(ARCHIVED_SESSION_SUFFIX);
}

/**
 * Live path of an archived transcript, or undefined when the file is not
 * omp's own archive copy. A `.jsonl.gz` from somewhere else is somebody's own
 * backup: omp reads and writes only inside its archive, so a caller holding
 * one is told to inflate it rather than having omp move their file.
 */
export function liveSessionPathForArchive(archiveFile: string, agentDir?: string): string | undefined {
	if (!isArchivedSessionPath(archiveFile)) return undefined;
	const relative = path.relative(getArchivedSessionsDir(agentDir), archiveFile);
	if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
	return path.join(getSessionsDir(agentDir), relative.slice(0, -".gz".length));
}

/**
 * Every archived transcript, as absolute paths, newest session first. Buckets
 * and the archive root itself are commonly symlinks onto another filesystem,
 * which `Bun.Glob` walks only when asked. The file name starts with the
 * session's own timestamp, so sorting by name orders sessions by when they
 * ran — unlike mtime, which records when gc happened to archive them.
 */
export async function listArchivedSessionFiles(agentDir?: string): Promise<string[]> {
	const archiveRoot = getArchivedSessionsDir(agentDir);
	try {
		const files = await Array.fromAsync(
			ARCHIVED_SESSION_GLOB.scan({ cwd: archiveRoot, followSymlinks: true }),
			name => path.join(archiveRoot, name),
		);
		files.sort((left, right) => path.basename(right).localeCompare(path.basename(left)));
		return files;
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

/**
 * Archived transcripts whose file name carries `sessionArg` as an id prefix,
 * newest session first. With `exact`, only the archive whose id is exactly
 * `sessionArg`. The name is `<timestamp>_<id>.jsonl.gz`, so this needs no
 * decompression and stays cheap with a large archive.
 */
export async function findArchivedSessionFiles(
	sessionArg: string,
	agentDir?: string,
	exact = false,
): Promise<string[]> {
	const needle = sessionArg.toLowerCase();
	if (!needle) return [];
	const matches: string[] = [];
	for (const file of await listArchivedSessionFiles(agentDir)) {
		const name = path.basename(file, ARCHIVED_SESSION_SUFFIX).toLowerCase();
		const separator = name.lastIndexOf("_");
		const id = separator < 0 ? name : name.slice(separator + 1);
		if (exact ? id === needle : name.startsWith(needle) || id.startsWith(needle)) matches.push(file);
	}
	return matches;
}

export interface RestoredSession {
	/** Live path the transcript now occupies. */
	sessionPath: string;
	archivePath: string;
	/** Bytes of the restored transcript. */
	bytes: number;
	/** The artifact tree (subagent transcripts, tool output) came back too. */
	artifactsRestored: boolean;
	/** What restoring could not bring back, in words a caller can print. */
	notRestored: string[];
}

async function pathExists(target: string): Promise<boolean> {
	try {
		await fs.stat(target);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

/**
 * A zlib failure on its own ("unexpected end of file") says nothing about
 * what the reader was holding. Name the archive and the command that reports
 * the same thing with a reason. A filesystem failure — the archive is gone,
 * or unreadable — is passed through untouched, `code` and all: it is not a
 * damaged archive and callers test it with `isEnoent`.
 */
function archiveReadError(file: string, cause: unknown): unknown {
	// zlib failures carry a `Z_`-prefixed code; an errno is the filesystem's.
	if (cause instanceof Error && "code" in cause && /^E[A-Z]+$/.test(String(cause.code))) return cause;
	const stem = path.basename(file, ARCHIVED_SESSION_SUFFIX);
	const id = stem.slice(stem.lastIndexOf("_") + 1) || stem;
	return new Error(
		`Cannot read the archived session "${file}": ${cause instanceof Error ? cause.message : String(cause)}. ` +
			`The archive is damaged; \`omp gc --restore ${id}\` reports the same without touching it.`,
		{ cause },
	);
}

/**
 * Bytes an archived transcript inflates to. Deliberately the same strict
 * inflate the restore and the archive verification use: a reader that
 * tolerates a truncated or appended archive would show a short transcript as
 * a whole one.
 */
export async function inflateArchivedBytes(file: string): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let length = 0;
	try {
		await pipeline(Bun.file(file).stream(), createGunzip(), async (source: NodeJS.ReadableStream) => {
			for await (const chunk of source as AsyncIterable<Uint8Array>) {
				chunks.push(chunk);
				length += chunk.byteLength;
			}
		});
	} catch (error) {
		throw archiveReadError(file, error);
	}
	const bytes = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/**
 * Whether two readings name one file: one inode of one device. The size is
 * deliberately not part of it — a session carried on since it was published
 * is still the file this restore published.
 */
function sameFile(a: SpendFileIdentity, b: SpendFileIdentity): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

/**
 * A name this restore published no longer holds the file it put there: a
 * writer replaced it, and owns it now. It carries `EEXIST` because that is
 * the one thing a caller does with a destination somebody else holds —
 * leave it alone, and look at what it holds before going on.
 */
function destinationReplaced(destination: string): NodeJS.ErrnoException {
	const error: NodeJS.ErrnoException = new Error(`${destination} was replaced while it was restored`);
	error.code = "EEXIST";
	return error;
}

/**
 * Stage the inflated transcript beside `destination` and then publish it
 * without replacing a live file, returning the state of the published file.
 * Staging in the live tree allows a hard link even when the archive lives on
 * a separate filesystem.
 *
 * Both ends of that are exclusive, and either alone is no protection. The
 * stage is created with `O_EXCL`: a staging name another publisher already
 * holds may be a hard link to a live transcript, and a truncating open would
 * write these archived bytes straight into it — the live bytes gone before
 * the no-replace publish is even reached. A name this restore did not create
 * is left exactly as it was found, the staging sweep's to reclaim.
 *
 * The publish is a hard link, which refuses an occupied name, and the
 * reading after it proves the name still holds this restore's own file: a
 * writer that replaced it owns it now, and this restore may neither count
 * its bytes nor delete the archive on the strength of a link that no longer
 * names what it linked.
 */
export async function inflateArchivedTranscript(source: string, destination: string): Promise<SpendFileIdentity> {
	await fs.mkdir(path.dirname(destination), { recursive: true });
	const tempPath = sessionStagingPath(destination);
	let handle: fs.FileHandle;
	try {
		handle = await fs.open(tempPath, "wx");
	} catch (error) {
		throw archiveReadError(source, error);
	}
	try {
		await pipeline(Bun.file(source).stream(), createGunzip(), handle.createWriteStream());
		const staged = await fs.stat(tempPath, { bigint: true });
		await fs.link(tempPath, destination);
		const published = await fs.stat(destination, { bigint: true }).catch(() => undefined);
		if (!published || !sameFile(published, staged)) throw destinationReplaced(destination);
		return staged;
	} catch (error) {
		throw archiveReadError(source, error);
	} finally {
		await removeStaging(tempPath);
	}
}

/**
 * Drop a staging name this restore created. A failure to remove it belongs to the staging sweep, which
 * reclaims an aged one: it may not replace what the caller is returning, nor stop what the caller does next.
 */
async function removeStaging(tempPath: string): Promise<void> {
	try {
		await fs.rm(tempPath, { force: true });
	} catch (error) {
		logger.debug("Restore staging file not removed", { tempPath, error: String(error) });
	}
}

/**
 * Copy one entry out of the archive, resolving symlinks into real files.
 *
 * Stage each file beside its destination so a restore that stops mid-copy
 * cannot leave incomplete bytes where a retry would see a finished file.
 *
 * An entry the live tree already holds is left alone: when a restore is
 * finishing an interrupted attempt the live side is the newer one. A live
 * entry of a different kind (a directory where the archive holds a file) is
 * not something a restore may resolve, so it is reported instead.
 */
async function copyEntryDereferenced(source: string, destination: string): Promise<void> {
	const stat = await fs.stat(source).catch(error => {
		// A link whose target is gone: nothing to carry, nothing to lose.
		if (isEnoent(error)) return undefined;
		throw error;
	});
	if (!stat) return;
	const existing = await fs.lstat(destination).catch(() => undefined);
	if (stat.isDirectory()) {
		if (existing && !existing.isDirectory()) {
			throw new Error(`${destination} is not a directory, so ${source} cannot be restored into it`);
		}
		// `mkdir` reports the first directory it made, and the mode is applied to a directory this copy
		// created: `mkdir` applies the umask, so a tree deliberately tightened below it would otherwise
		// come back readable to more than it was, while a directory the live tree already holds keeps the
		// mode its owner gave it.
		const made = await fs.mkdir(destination, { recursive: true });
		if (made !== undefined) await fs.chmod(destination, stat.mode & 0o7777);
		for (const entry of await fs.readdir(source)) {
			await copyEntryDereferenced(path.join(source, entry), path.join(destination, entry));
		}
		return;
	}
	if (!stat.isFile()) return;
	// A journal's spend summary names the file it was published for ({@link carrySpendSidecar}), so a copy
	// of it at another inode is never valid and is nothing to carry: the cost is republished for the bytes
	// that land here, and a name this copy leaves free is one no publish has to replace.
	if (isSpendSidecarName(destination)) return;
	if (existing?.isDirectory()) {
		throw new Error(`${destination} is a directory, so the archived file ${source} cannot be restored over it`);
	}
	if (existing) return;
	// Named so `omp gc` reclaims it: a killed copy leaves it behind, and the
	// staging sweep already clears a writer's abandoned temps.
	const tempPath = sessionStagingPath(destination);
	// Read the archived journal's summary before its bytes are copied: it may only be carried to those bytes.
	const held = heldJournalSpend(source);
	let written: SpendFileIdentity | undefined;
	// Exclusive, for the reason the transcript's stage is: a staging name another publisher holds may be a
	// hard link to a live file, and a plain copy writes these archived bytes through it. A name this copy
	// did not create is also not its to remove, so the cleanup below covers only the one it made.
	await fs.copyFile(source, tempPath, fs.constants.COPYFILE_EXCL);
	try {
		const staged = await fs.stat(tempPath, { bigint: true });
		if (destination.endsWith(SESSION_SUFFIX)) written = staged;
		try {
			await fs.link(tempPath, destination);
		} catch (error) {
			if (!isEexist(error)) throw error;
			// Somebody else holds the name, and what they hold decides. A reading that fails, or finds
			// nothing there, decides nothing: an absence this copy could not read is unknown, and an
			// unknown is reported rather than returned as a finished entry. Only a reading that found
			// something is the live side, which a restore leaves alone.
			const taken = await fs.lstat(destination).then(
				state => ({ state }),
				(reason: unknown) => ({ reason }),
			);
			if ("state" in taken) {
				if (!taken.state.isDirectory()) return;
				throw new Error(`${destination} is a directory, so the archived file ${source} cannot be restored over it`);
			}
			throw new Error(
				`${destination} was taken by another writer and could not be read, so ${source} stays in the archive: ${
					taken.reason instanceof Error ? taken.reason.message : String(taken.reason)
				}`,
			);
		}
		// The link refused an occupied name, and this says the name still holds what was linked there.
		// It is a guard on what follows — the artifact tree attaches to this file — and no proof of
		// content: an inode can be truncated and rewritten, and a number can be reused. Nothing is
		// deleted on the strength of it.
		const published = await fs.stat(destination, { bigint: true }).catch(() => undefined);
		if (!published || !sameFile(published, staged)) throw destinationReplaced(destination);
	} finally {
		await removeStaging(tempPath);
	}
	carrySpendSidecar(source, destination, held, written);
}

/**
 * Bring an archived artifact tree home. The archive's copy stays: see
 * {@link restoreArchivedSessionLocked} for who removes it and when.
 */
async function copyTreeDereferenced(source: string, destination: string): Promise<void> {
	await fs.mkdir(path.dirname(destination), { recursive: true });
	await copyEntryDereferenced(source, destination);
}

/**
 * The state of the live transcript when it starts with everything the
 * archive holds — the same session, possibly carried on since it was
 * restored — and nothing when it does not. A transcript only ever grows at
 * its end, so a prefix match is identity; it is what lets a restore that was
 * interrupted before its artifact tree arrived be finished after the session
 * has been resumed.
 *
 * The state is the open file's own, read from the descriptor that just
 * compared it: a reading of the path taken after the comparison can already
 * name a file somebody else put there, and the archive is deleted on the
 * strength of this one.
 *
 * Streamed on both sides: a transcript can be tens of megabytes, and this
 * runs with the gc lock held.
 */
async function liveStateHoldingArchive(
	archiveFile: string,
	sessionPath: string,
): Promise<SpendFileIdentity | undefined> {
	const live = await fs.open(sessionPath, "r");
	try {
		let offset = 0;
		let mismatch = false;
		const window = Buffer.allocUnsafe(64 * 1024);
		await pipeline(Bun.file(archiveFile).stream(), createGunzip(), async (source: NodeJS.ReadableStream) => {
			for await (const chunk of source as AsyncIterable<Uint8Array>) {
				if (mismatch) continue;
				for (let at = 0; at < chunk.byteLength; at += window.byteLength) {
					const want = Math.min(window.byteLength, chunk.byteLength - at);
					const { bytesRead } = await live.read(window, 0, want, offset);
					if (bytesRead !== want || !window.subarray(0, want).equals(chunk.subarray(at, at + want))) {
						mismatch = true;
						break;
					}
					offset += want;
				}
			}
		});
		return mismatch ? undefined : await live.stat({ bigint: true });
	} catch {
		return undefined;
	} finally {
		await live.close();
	}
}

/** Whether the live transcript at `sessionPath` holds everything `archiveFile` holds. */
export async function liveHoldsArchive(archiveFile: string, sessionPath: string): Promise<boolean> {
	return (await liveStateHoldingArchive(archiveFile, sessionPath)) !== undefined;
}

/**
 * Drop an archived transcript and its tree, for a caller that holds the session's ownership lease and
 * has proved with {@link liveHoldsArchive} that the live transcript holds the archived bytes.
 *
 * A restore may not do this itself, which is why it is here rather than at the end of one. The gc lock
 * a restore holds keeps maintenance out and says nothing about session writers, and no reading of the
 * live transcript can be made to hold across the removal: `FileSessionStorage.openWriter(file, { flags:
 * "w" })` opens the live path with `O_TRUNC` and an append writes through a descriptor it already has,
 * and neither takes the publish lock, so a writer may replace or empty the live transcript between any
 * check and the `rm`. The archive is then the only copy of those bytes, and deleting it loses the
 * session. A holder of the ownership lease has no such window: no omp writer owns the session while it
 * holds the lease.
 */
export async function dropArchivedSession(archiveFile: string): Promise<void> {
	await fs.rm(archiveFile.slice(0, -ARCHIVED_SESSION_SUFFIX.length), { recursive: true, force: true });
	await fs.rm(archiveFile, { force: true });
}

/**
 * Put an archived transcript back where it belongs, with its artifact tree.
 *
 * The archive copy stays. A restore cannot prove, at the moment it would
 * delete, that the live transcript still holds the archived bytes: it holds
 * no name a session writer respects, so a writer may truncate or replace the
 * live file between any reading and the `rm`, and the archive is the only
 * other copy. {@link dropArchivedSession} is where the archive goes, for a
 * caller holding the session's ownership lease — `omp gc`, which takes that
 * lease for the restore it was asked for and for every session it archives.
 *
 * The caller must hold the gc lock: between the transcript landing and the
 * artifact tree following it, the session exists in both trees, and an
 * archive phase running in that window would move the halves past each other.
 */
export async function restoreArchivedSessionLocked(archiveFile: string, agentDir?: string): Promise<RestoredSession> {
	const sessionPath = liveSessionPathForArchive(archiveFile, agentDir);
	if (!sessionPath) {
		throw new Error(
			`"${archiveFile}" is not in this agent's session archive (${getArchivedSessionsDir(agentDir)}). ` +
				`Inflate it yourself with \`gunzip -c "${archiveFile}" > <file>.jsonl\`; omp does not move files outside its own storage.`,
		);
	}
	const archiveArtifacts = archiveFile.slice(0, -ARCHIVED_SESSION_SUFFIX.length);
	const liveArtifacts = sessionPath.slice(0, -SESSION_SUFFIX.length);
	let bytes: number | undefined;
	// The live transcript this restore published, or found and read as this session carried on.
	let published: SpendFileIdentity | undefined;
	if (!(await pathExists(sessionPath))) {
		try {
			published = await inflateArchivedTranscript(archiveFile, sessionPath);
			bytes = Number(published.size);
		} catch (error) {
			if (!isEexist(error)) throw error;
		}
	}
	if (bytes === undefined) {
		// A live transcript can include later entries, but its archived prefix
		// must match before this restore can attach the archived artifact tree.
		// The state of the file that matched comes from the comparison itself:
		// a reading of the path taken after it can name a replacement.
		if (await pathExists(archiveFile)) {
			published = await liveStateHoldingArchive(archiveFile, sessionPath);
			if (!published) throw new Error(`Refusing to restore over a different session file: ${sessionPath}`);
		} else {
			published = await fs.stat(sessionPath, { bigint: true });
		}
		bytes = Number(published.size);
	}

	const notRestored: string[] = [];
	const hasArtifacts = await pathExists(archiveArtifacts);
	let artifactsRestored = !hasArtifacts && (await pathExists(liveArtifacts));
	if (hasArtifacts) {
		try {
			await copyTreeDereferenced(archiveArtifacts, liveArtifacts);
			artifactsRestored = true;
		} catch (error) {
			notRestored.push(
				`the artifact tree (subagent transcripts, tool output) at ${archiveArtifacts}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}
	// Nothing here deletes the archive: see the note above the function.
	return { sessionPath, archivePath: archiveFile, bytes, artifactsRestored, notRestored };
}

/**
 * {@link restoreArchivedSessionLocked}, taking the gc lock for the caller.
 * Queues behind a maintenance run rather than failing: the caller here is
 * someone opening a session, who never asked to compete with `omp gc`.
 */
export async function restoreArchivedSession(archiveFile: string, agentDir?: string): Promise<RestoredSession> {
	const dir = agentDir ?? getAgentDir();
	try {
		return await withGcLock(dir, () => restoreArchivedSessionLocked(archiveFile, dir), { waitMs: 30_000 });
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("GC already running")) {
			throw new Error(
				`Cannot open "${archiveFile}": an omp storage maintenance run is holding ${path.join(dir, "gc.lock")}, so the session cannot come out of the archive yet. Retry once it finishes.`,
			);
		}
		throw error;
	}
}
