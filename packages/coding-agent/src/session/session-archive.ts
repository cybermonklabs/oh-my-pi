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
import { renameNoReplace } from "@oh-my-pi/pi-natives/fs-publication";
import { getAgentDir, getSessionsDir, isEnoent } from "@oh-my-pi/pi-utils";
import { quotePosixArgument } from "../utils/shell-quote";
import { withGcLock } from "./gc-lock";
import { SESSION_STAGING_RE, sessionStagingPath } from "./session-storage";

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

/** Paired archive only for a transcript inside this agent's owned live sessions tree. */
export function archivedSessionPathForLive(sessionFile: string, agentDir?: string): string | undefined {
	if (!sessionFile.endsWith(SESSION_SUFFIX)) return undefined;
	const relative = path.relative(getSessionsDir(agentDir), sessionFile);
	const archiveFile = path.join(getArchivedSessionsDir(agentDir), `${relative}.gz`);
	return liveSessionPathForArchive(archiveFile, agentDir) === path.resolve(sessionFile) ? archiveFile : undefined;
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
 * newest session first. The name is `<timestamp>_<id>.jsonl.gz`, so this needs
 * no decompression and stays cheap with a large archive.
 */
export async function findArchivedSessionFiles(sessionArg: string, agentDir?: string): Promise<string[]> {
	const needle = sessionArg.toLowerCase();
	if (!needle) return [];
	const matches: string[] = [];
	for (const file of await listArchivedSessionFiles(agentDir)) {
		const name = path.basename(file, ARCHIVED_SESSION_SUFFIX).toLowerCase();
		const separator = name.lastIndexOf("_");
		const id = separator < 0 ? name : name.slice(separator + 1);
		if (name.startsWith(needle) || id.startsWith(needle)) matches.push(file);
	}
	return matches;
}

/** Recovery must not begin unless its local protection can be durably published. */
export class ArchiveRestoreStateError extends Error {
	constructor(file: string, cause: unknown) {
		super(
			`Cannot durably record archive recovery at "${file}": ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
		this.name = "ArchiveRestoreStateError";
	}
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
	/** Archived entries still missing or blocked on the live side. */
	unrestoredArtifacts: string[];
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
	if (cause instanceof ArchiveRestoreStateError) return cause;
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
 * Inflate `source` onto `destination` through a temp file in the destination's
 * own directory, and return the bytes written. A truncated archive or a full
 * disk then leaves the destination untouched instead of a zero-length
 * transcript — which is exactly what a hand-written `gunzip -c … > …`
 * produces. The temp file shares the destination's directory so the publish
 * is a rename, which the archive and the sessions tree being on different
 * filesystems would otherwise rule out.
 */
export async function inflateArchivedTranscript(
	source: string,
	destination: string,
	beforePublish?: () => Promise<void>,
): Promise<number> {
	await fs.mkdir(path.dirname(destination), { recursive: true });
	const tempPath = sessionStagingPath(destination);
	try {
		const handle = await fs.open(tempPath, "w");
		await pipeline(Bun.file(source).stream(), createGunzip(), handle.createWriteStream());
		const { size } = await fs.stat(tempPath);
		await beforePublish?.();
		await fs.rename(tempPath, destination);
		return size;
	} catch (error) {
		await fs.rm(tempPath, { force: true });
		throw archiveReadError(source, error);
	}
}

interface DirectoryRecoveryBase {
	version: 1;
	directory: string;
	mode: number;
}

interface ExistingDirectoryRecovery extends DirectoryRecoveryBase {
	dev: number;
	ino: number;
	/** Present only for an unpublished, destination-side directory stage. */
	stage?: string;
	create?: never;
}

/** Write-ahead intent for mkdir when exclusive directory rename is unsupported. */
interface CreatedDirectoryRecovery extends DirectoryRecoveryBase {
	create: true;
	dev?: never;
	ino?: never;
	stage?: never;
}

type DirectoryRecovery = ExistingDirectoryRecovery | CreatedDirectoryRecovery;

interface SavedRestoreRecord {
	file: string;
	identity: { dev: number; ino: number };
}

interface PendingSessionRestore {
	version: 1;
	archive: string;
}

const RESTORE_RECORD_RE = /^(.*\.jsonl)\.restore-(?:pending|(?:mode|stage|create)-.*)\.json$/s;
const RESTORE_RECORD_GLOB = new Bun.Glob("**/*.jsonl.restore-*.json");

/** Presence is durable evidence; an unlistable legacy-record directory is not. */
export async function inspectSessionRestoreState(
	sessionFile: string,
): Promise<{ state: "incomplete" | "absent" } | { state: "unknown"; path: string; error: unknown }> {
	const parent = path.dirname(sessionFile);
	let names: string[];
	try {
		names = await fs.readdir(parent);
	} catch (error) {
		if (isEnoent(error)) return { state: "absent" };
		// Search permission can allow lookup of this exact name without
		// allowing enumeration of the hashed legacy-record names.
		try {
			await fs.lstat(`${sessionFile}.restore-pending.json`);
		} catch {
			return { state: "unknown", path: parent, error };
		}
		return { state: "incomplete" };
	}
	const basename = path.basename(sessionFile);
	return { state: names.some(name => RESTORE_RECORD_RE.exec(name)?.[1] === basename) ? "incomplete" : "absent" };
}

/** Collect only local restore records, using the same symlink-following glob convention as session GC. */
export async function listIncompleteSessionRestores(agentDir?: string): Promise<string[]> {
	const root = getSessionsDir(agentDir);
	const sessions = new Set<string>();
	try {
		for await (const name of RESTORE_RECORD_GLOB.scan({
			cwd: root,
			dot: true,
			followSymlinks: true,
			onlyFiles: false,
		})) {
			const owner = RESTORE_RECORD_RE.exec(path.basename(name))?.[1];
			if (owner) sessions.add(path.join(root, path.dirname(name), owner));
		}
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	return [...sessions];
}

export function archiveRestoreCommand(archiveFile: string): string {
	const argument = process.platform === "win32" ? JSON.stringify(archiveFile) : quotePosixArgument(archiveFile);
	return `omp gc --restore ${argument} --apply`;
}

interface RestoreContext {
	sessionPath: string;
	artifacts: string;
	/** Everything below an unpublished stage can be copied directly. */
	staging?: boolean;
	/** Devices that actually returned unsupported during this restore, never a global capability guess. */
	unsupportedDirectoryDevices?: Set<number>;
}

function directoryRecoveryPath(sessionPath: string, directory: string, kind: "stage" | "mode" | "create"): string {
	const hash = new Bun.CryptoHasher("sha256").update(directory).digest("hex");
	return `${sessionPath}.restore-${kind}-${hash}.json`;
}

async function syncDirectory(directory: string): Promise<void> {
	if (process.platform === "win32") return;
	const handle = await fs.open(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/** Pin the inode before inspecting or changing permissions; never chmod a pathname. */
async function openRestoreDirectory(directory: string, identity: { dev: number; ino: number }): Promise<fs.FileHandle> {
	const flags = fs.constants.O_RDONLY;
	const handle = await fs.open(
		directory,
		process.platform === "win32" ? flags : flags | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY,
	);
	try {
		const current = await handle.stat();
		if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
			throw new Error(`Restore directory identity changed: ${directory}`);
		}
		return handle;
	} catch (error) {
		await handle.close();
		throw error;
	}
}

async function removeRestoreRecord(file: string, identity: { dev: number; ino: number }): Promise<void> {
	const current = await fs.lstat(file);
	if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino) {
		throw new Error(`Restore directory recovery file was replaced: ${file}`);
	}
	await fs.unlink(file);
	await syncDirectory(path.dirname(file));
}

/**
 * Immutable, exclusively published intent, outside the artifact tree. The file
 * and its directory entry are synced BEFORE owner write is added, a stage is
 * populated, or a fallback directory is created. Link refuses an occupied name.
 */
async function saveDirectoryRecovery(sessionPath: string, record: DirectoryRecovery): Promise<SavedRestoreRecord> {
	const kind = record.create ? "create" : record.stage !== undefined ? "stage" : "mode";
	const file = directoryRecoveryPath(sessionPath, record.directory, kind);
	return saveRestoreRecord(file, JSON.stringify(record));
}

async function saveRestoreRecord(file: string, content: string): Promise<SavedRestoreRecord> {
	const temp = sessionStagingPath(file);
	const handle = await fs.open(temp, "wx", 0o600);
	try {
		try {
			await handle.writeFile(content, "utf8");
			// Correct umask narrowing before syncing and exclusively publishing.
			await handle.chmod(0o600);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fs.link(temp, file);
		const identity = await fs.lstat(temp);
		await syncDirectory(path.dirname(file));
		return { file, identity };
	} finally {
		await fs.unlink(temp);
	}
}

async function readRestoreRecord(file: string): Promise<{ record: unknown; identity: { dev: number; ino: number } }> {
	const saved = await fs.open(
		file,
		process.platform === "win32" ? fs.constants.O_RDONLY : fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
	);
	try {
		const identity = await saved.stat();
		if (!identity.isFile() || (process.getuid && identity.uid !== process.getuid())) {
			throw new Error(`Not an owned restore directory recovery file: ${file}`);
		}
		return { record: JSON.parse(await saved.readFile("utf8")), identity };
	} finally {
		await saved.close();
	}
}

async function readPendingRestore(
	sessionPath: string,
	archiveFile: string,
	agentDir?: string,
): Promise<SavedRestoreRecord | undefined> {
	const file = `${sessionPath}.restore-pending.json`;
	const saved = await readRestoreRecord(file).catch(error => {
		if (isEnoent(error)) return undefined;
		throw error;
	});
	if (!saved) return undefined;
	const record = saved.record as PendingSessionRestore;
	if (record?.version !== 1 || record.archive !== path.relative(getArchivedSessionsDir(agentDir), archiveFile)) {
		throw new Error(`Invalid pending archive restore record: ${file}`);
	}
	// A killed publisher may have linked the complete file but not synced its
	// directory entry yet. Finish that barrier before retrying any effects.
	await syncDirectory(path.dirname(file));
	return { file, identity: saved.identity };
}

async function readDirectoryRecovery(
	context: RestoreContext,
	file: string,
): Promise<{ record: DirectoryRecovery; identity: { dev: number; ino: number } }> {
	const { record: value, identity } = await readRestoreRecord(file);
	const record = value as DirectoryRecovery;
	if (
		record?.version !== 1 ||
		typeof record.directory !== "string" ||
		typeof record.mode !== "number" ||
		!Number.isInteger(record.mode) ||
		record.mode < 0 ||
		record.mode > 0o7777 ||
		(record.create === true
			? record.dev !== undefined || record.ino !== undefined || record.stage !== undefined
			: record.create !== undefined ||
				typeof record.dev !== "number" ||
				!Number.isInteger(record.dev) ||
				typeof record.ino !== "number" ||
				!Number.isInteger(record.ino) ||
				(record.stage !== undefined && typeof record.stage !== "string")) ||
		directoryRecoveryPath(
			context.sessionPath,
			record.directory,
			record.create ? "create" : record.stage !== undefined ? "stage" : "mode",
		) !== file
	) {
		throw new Error(`Invalid restore directory recovery file: ${file}`);
	}
	const directory = path.resolve(context.artifacts, record.directory);
	const relative = path.relative(context.artifacts, directory);
	if (
		relative !== record.directory ||
		relative === ".." ||
		relative.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relative) ||
		(record.stage !== undefined &&
			(path.basename(record.stage) !== record.stage ||
				SESSION_STAGING_RE.exec(record.stage)?.[1] !== path.basename(directory)))
	) {
		throw new Error(`Invalid restore directory recovery path: ${file}`);
	}
	return { record, identity };
}

/** A retry repairs recorded modes before treating temporary write access as a live mode. */
async function recoverDirectoryModes(context: RestoreContext): Promise<void> {
	const parent = path.dirname(context.sessionPath);
	const modePrefix = `${path.basename(context.sessionPath)}.restore-mode-`;
	const createPrefix = `${path.basename(context.sessionPath)}.restore-create-`;
	for (const name of await fs.readdir(parent)) {
		if ((!name.startsWith(modePrefix) && !name.startsWith(createPrefix)) || !name.endsWith(".json")) continue;
		const file = path.join(parent, name);
		const { record, identity } = await readDirectoryRecovery(context, file);
		const directory = path.resolve(context.artifacts, record.directory);
		let expected: { dev: number; ino: number };
		if (record.create) {
			const current = await fs.lstat(directory).catch(error => {
				if (isEnoent(error)) return undefined;
				throw error;
			});
			if (!current) {
				// No directory needs a mode yet. A later mkdir must publish a
				// fresh write-ahead intent before it creates this name.
				await removeRestoreRecord(file, identity);
				continue;
			}
			// Creation intent predates mkdir, so it deliberately has no inode.
			// Even an arriving directory named by it receives the archived mode.
			expected = current;
		} else {
			// A missing original inode may have moved while still writable.
			// Retain that identity-bound obligation rather than forgetting it.
			expected = record;
		}
		const handle = await openRestoreDirectory(directory, expected);
		try {
			await handle.chmod(record.mode);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await removeRestoreRecord(file, identity);
	}
}

async function removeDirectoryStage(
	stage: string,
	identity: { dev: number; ino: number },
	prepareParent?: () => Promise<void>,
): Promise<void> {
	const current = await fs.lstat(stage).catch(error => {
		if (isEnoent(error)) return undefined;
		throw error;
	});
	if (!current) return; // Already published, or removed before a killed cleanup.
	if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
		throw new Error(`Restore staging directory identity changed: ${stage}`);
	}
	await prepareParent?.();
	await makeArchivedDirectoriesRemovable(stage);
	await fs.rm(stage, { recursive: true });
	await syncDirectory(path.dirname(stage));
}

/** Reclaim only a recorded staging inode, never a directory guessed from its name or mode. */
async function recoverDirectoryStage(
	context: RestoreContext,
	destination: string,
	prepareParent?: () => Promise<void>,
): Promise<void> {
	const file = directoryRecoveryPath(context.sessionPath, path.relative(context.artifacts, destination), "stage");
	const saved = await readDirectoryRecovery(context, file).catch(error => {
		if (isEnoent(error)) return undefined;
		throw error;
	});
	if (!saved) return;
	if (saved.record.create || saved.record.stage === undefined) {
		throw new Error(`Invalid restore directory stage record: ${file}`);
	}
	const stage = path.join(path.dirname(destination), saved.record.stage);
	await removeDirectoryStage(stage, saved.record, prepareParent);
	await removeRestoreRecord(file, saved.identity);
}

/**
 * An unsupported exclusive rename uses mkdir plus the ordinary exclusive-file
 * merge. The archived mode is durably recorded BEFORE mkdir: a killed creator
 * can be repaired without treating its temporary mode as a previously live one.
 * This pathname-bound intent also covers a directory arriving after the record.
 * An occupant is left for the caller to merge after retiring any active stage record.
 */
async function createAndMergeDirectory(
	source: string,
	destination: string,
	context: RestoreContext,
	prepareParent?: () => Promise<void>,
): Promise<boolean> {
	const occupied = await fs.lstat(destination).catch(error => {
		if (isEnoent(error)) return undefined;
		throw error;
	});
	if (occupied) return false;
	await prepareParent?.();
	const mode = (await fs.stat(source)).mode & 0o7777;
	const recovery = await saveDirectoryRecovery(context.sessionPath, {
		version: 1,
		directory: path.relative(context.artifacts, destination),
		mode,
		create: true,
	});
	try {
		await fs.mkdir(destination, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		// A completed failed mkdir proves we did not create the occupant.
		// Drop intent before merging so its live mode remains its own.
		await removeRestoreRecord(recovery.file, recovery.identity);
		return false;
	}
	const handle = await openRestoreDirectory(destination, await fs.lstat(destination));
	try {
		try {
			await handle.chmod(0o700);
			for (const entry of await fs.readdir(source)) {
				await copyEntryDereferenced(path.join(source, entry), path.join(destination, entry), context);
			}
		} finally {
			await handle.chmod(mode);
			await handle.sync();
			await syncDirectory(path.dirname(destination));
			await removeRestoreRecord(recovery.file, recovery.identity);
		}
	} finally {
		await handle.close();
	}
	return true;
}

/**
 * Copy one entry out of the archive, resolving symlinks into real files.
 *
 * Each file is copied to a temp beside its destination and exclusively linked
 * into place. Supporting filesystems publish a complete, final-mode subtree by
 * exclusive rename. Unsupported directory publication uses a write-ahead mkdir
 * record and the same exclusive-file merge, so a retry repairs the new mode
 * before merging and never mistakes a partial file for a finished live one.
 *
 * An entry the live tree already holds is left alone: when a restore is
 * finishing an interrupted attempt the live side is the newer one. A live
 * entry of a different kind (a directory where the archive holds a file) is
 * not something a restore may resolve, so it is reported instead.
 */
async function copyEntryDereferenced(
	source: string,
	destination: string,
	context: RestoreContext,
	prepareParent?: () => Promise<void>,
): Promise<void> {
	const stat = await fs.stat(source).catch(error => {
		// A link whose target is gone: nothing to carry, nothing to lose.
		if (isEnoent(error)) return undefined;
		throw error;
	});
	if (!stat) return;
	const existing = await fs.lstat(destination).catch(error => {
		if (isEnoent(error)) return undefined;
		throw error;
	});
	if (stat.isDirectory()) {
		if (existing && !existing.isDirectory()) {
			throw new Error(`${destination} is not a directory, so ${source} cannot be restored into it`);
		}
		if (context.staging) {
			if (!existing) await fs.mkdir(destination, { mode: 0o700 });
			// Restore owner access masked by umask, only within our private stage.
			await fs.chmod(destination, 0o700);
			const handle =
				process.platform === "win32"
					? undefined
					: await openRestoreDirectory(destination, await fs.lstat(destination));
			try {
				for (const entry of await fs.readdir(source)) {
					await copyEntryDereferenced(path.join(source, entry), path.join(destination, entry), context);
				}
				if (handle) {
					await handle.chmod(stat.mode & 0o7777);
					await handle.sync();
				} else {
					await fs.chmod(destination, stat.mode & 0o7777);
				}
			} finally {
				await handle?.close();
			}
			return;
		}
		await recoverDirectoryStage(context, destination, prepareParent);
		if (!existing) {
			const parentDevice = (await fs.stat(path.dirname(destination))).dev;
			if (context.unsupportedDirectoryDevices?.has(parentDevice)) {
				if (!(await createAndMergeDirectory(source, destination, context, prepareParent))) {
					await copyEntryDereferenced(source, destination, context, prepareParent);
				}
				return;
			}
			await prepareParent?.();
			const stage = sessionStagingPath(destination);
			await fs.mkdir(stage, { mode: 0o700 });
			const stageIdentity = await fs.lstat(stage);
			let recovery: SavedRestoreRecord | undefined;
			try {
				recovery = await saveDirectoryRecovery(context.sessionPath, {
					version: 1,
					directory: path.relative(context.artifacts, destination),
					dev: stageIdentity.dev,
					ino: stageIdentity.ino,
					mode: stat.mode & 0o7777,
					stage: path.basename(stage),
				});
				await copyEntryDereferenced(source, stage, { ...context, staging: true });
				// Finalize the private stage before attempting exclusive publication.
				const publication = await renameNoReplace(stage, destination);
				if (publication.outcome === "unsupported") {
					context.unsupportedDirectoryDevices ??= new Set();
					context.unsupportedDirectoryDevices.add(parentDevice);
				}
				if (publication.outcome === "moved") {
					await syncDirectory(path.dirname(destination));
				} else if (
					publication.outcome === "occupied" ||
					!(await createAndMergeDirectory(stage, destination, context, prepareParent))
				) {
					// Keep the arriving entry: drop this stage and its record, then
					// merge into it as a live directory, newer files first.
					await removeDirectoryStage(stage, stageIdentity);
					await removeRestoreRecord(recovery.file, recovery.identity);
					recovery = undefined;
					await copyEntryDereferenced(source, destination, context, prepareParent);
				}
			} finally {
				await removeDirectoryStage(stage, stageIdentity);
				if (recovery) await removeRestoreRecord(recovery.file, recovery.identity);
			}
			return;
		}
		const mode = existing.mode & 0o7777;
		let modeHandle: fs.FileHandle | undefined;
		let recovery: SavedRestoreRecord | undefined;
		const prepareChild =
			(mode & 0o200) === 0
				? async () => {
						if (modeHandle) return;
						modeHandle = await openRestoreDirectory(destination, existing);
						recovery = await saveDirectoryRecovery(context.sessionPath, {
							version: 1,
							directory: path.relative(context.artifacts, destination),
							dev: existing.dev,
							ino: existing.ino,
							mode,
						});
						await modeHandle.chmod(mode | 0o200);
					}
				: undefined;
		try {
			for (const entry of await fs.readdir(source)) {
				await copyEntryDereferenced(path.join(source, entry), path.join(destination, entry), context, prepareChild);
			}
		} finally {
			try {
				if (modeHandle && recovery) {
					await modeHandle.chmod(mode);
					await modeHandle.sync();
					await removeRestoreRecord(recovery.file, recovery.identity);
				}
			} finally {
				await modeHandle?.close();
			}
		}
		return;
	}
	if (!stat.isFile()) return;
	if (existing?.isDirectory()) {
		throw new Error(`${destination} is a directory, so the archived file ${source} cannot be restored over it`);
	}
	if (existing) return;
	if (context.staging) {
		await fs.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
		return;
	}
	await prepareParent?.();
	// Existing GC staging cleanup can reclaim an abandoned file copy.
	const tempPath = sessionStagingPath(destination);
	const handle = await fs.open(tempPath, "wx", 0o600);
	await handle.close();
	try {
		await fs.copyFile(source, tempPath);
		// A live file created during the copy wins too. Both names are
		// destination-side, never across the archive and live filesystems.
		await fs.link(tempPath, destination).catch(async error => {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			await copyEntryDereferenced(source, destination, context, prepareParent);
		});
	} finally {
		await fs.rm(tempPath, { force: true });
	}
}

/** Only after every artifact is live, allow removal of read-only archive directories. */
async function makeArchivedDirectoriesRemovable(source: string): Promise<void> {
	const stat = await fs.lstat(source);
	// Do not chmod a symlink's target outside the archive.
	if (!stat.isDirectory()) return;
	if ((stat.mode & 0o300) !== 0o300) {
		const handle = await openRestoreDirectory(source, stat);
		try {
			await handle.chmod((stat.mode & 0o7777) | 0o300);
		} finally {
			await handle.close();
		}
	}
	for (const entry of await fs.readdir(source, { withFileTypes: true })) {
		if (entry.isDirectory()) await makeArchivedDirectoriesRemovable(path.join(source, entry.name));
	}
}

/** Make artifacts live; the caller commits completion before deleting any archive source. */
async function copyTreeDereferenced(source: string, destination: string, context: RestoreContext): Promise<void> {
	await fs.mkdir(path.dirname(destination), { recursive: true });
	await copyEntryDereferenced(source, destination, context);
}

/**
 * Whether the live transcript starts with everything the archive holds — the
 * same session, possibly carried on since it was restored. A transcript only
 * ever grows at its end, so a prefix match is identity; it is what lets a
 * restore that was interrupted before its artifact tree arrived be finished
 * after the session has been resumed.
 *
 * Streamed on both sides: a transcript can be tens of megabytes, and this
 * runs with the gc lock held.
 */
async function archiveIsPrefixOfLive(archiveFile: string, sessionPath: string): Promise<boolean> {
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
		return !mismatch;
	} catch (error) {
		throw archiveReadError(archiveFile, error);
	} finally {
		await live.close();
	}
}

/**
 * Put an archived transcript back where it belongs, with its artifact tree,
 * and drop the archive copy so the session exists in exactly one place.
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
	let pending = await readPendingRestore(sessionPath, archiveFile, agentDir);
	const inspection = pending ? undefined : await inspectSessionRestoreState(sessionPath);
	if (inspection?.state === "unknown") throw inspection.error;
	const legacyIncomplete = inspection?.state === "incomplete";
	const hasArchive = await pathExists(archiveFile);
	if (!hasArchive && (pending || legacyIncomplete)) {
		throw new Error(`The incomplete restore's archive is unavailable: ${archiveFile}`);
	}
	let hasArtifacts = false;
	let artifactProbeError: { cause: unknown } | undefined;
	try {
		hasArtifacts = await pathExists(archiveArtifacts);
	} catch (cause) {
		artifactProbeError = { cause };
	}
	if (!hasArchive) {
		if (artifactProbeError) throw artifactProbeError.cause;
		if (hasArtifacts) {
			throw new Error(`Cannot restore artifact sources without their archived transcript: ${archiveFile}`);
		}
	}
	const expectedArtifacts =
		pending !== undefined || hasArtifacts || artifactProbeError !== undefined || legacyIncomplete;
	const recordPending =
		!pending && hasArchive && expectedArtifacts
			? async (): Promise<void> => {
					const file = `${sessionPath}.restore-pending.json`;
					try {
						pending = await saveRestoreRecord(
							file,
							JSON.stringify({
								version: 1,
								archive: path.relative(getArchivedSessionsDir(agentDir), archiveFile),
							} satisfies PendingSessionRestore),
						);
					} catch (cause) {
						throw new ArchiveRestoreStateError(file, cause);
					}
				}
			: undefined;
	let bytes: number;
	if (await pathExists(sessionPath)) {
		if (hasArchive && !(await archiveIsPrefixOfLive(archiveFile, sessionPath))) {
			throw new Error(`Refusing to restore over a different session file: ${sessionPath}`);
		}
		await recordPending?.();
		bytes = (await fs.stat(sessionPath)).size;
	} else {
		bytes = await inflateArchivedTranscript(archiveFile, sessionPath, recordPending);
	}

	const notRestored: string[] = [];
	const unrestoredArtifacts: string[] = [];
	let artifactsRestored = false;
	const context: RestoreContext = { sessionPath, artifacts: liveArtifacts };
	try {
		await recoverDirectoryModes(context);
		if (artifactProbeError) throw artifactProbeError.cause;
		if (expectedArtifacts && !hasArtifacts) {
			throw new Error(`The incomplete restore's artifact source is unavailable: ${archiveArtifacts}`);
		}
		if (hasArtifacts) {
			await copyTreeDereferenced(archiveArtifacts, liveArtifacts, context);
			artifactsRestored = true;
		} else {
			artifactsRestored = await pathExists(liveArtifacts);
		}
		const names = await fs.readdir(path.dirname(sessionPath));
		if (
			names.some(
				name =>
					name !== path.basename(pending?.file ?? "") &&
					RESTORE_RECORD_RE.exec(name)?.[1] === path.basename(sessionPath),
			)
		) {
			throw new Error("Directory recovery records remain; the archive is retained for recovery");
		}
	} catch (error) {
		artifactsRestored = false;
		notRestored.push(
			`the artifact tree (subagent transcripts, tool output) at ${archiveArtifacts}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		try {
			await listUnrestoredArtifacts(archiveArtifacts, liveArtifacts, unrestoredArtifacts);
		} catch (listingError) {
			notRestored.push(`Could not enumerate unrestored artifacts: ${String(listingError)}`);
		}
		if (unrestoredArtifacts.length === 0) unrestoredArtifacts.push(archiveArtifacts);
	}
	// Clearing this durable intent commits complete live bytes and modes BEFORE
	// deleting any archived artifact or gzip. A kill can leave only safe duplicates.
	if (notRestored.length === 0 && (artifactsRestored || !hasArtifacts)) {
		if (pending) await removeRestoreRecord(pending.file, pending.identity);
		if (hasArtifacts) {
			await makeArchivedDirectoriesRemovable(archiveArtifacts);
			await fs.rm(archiveArtifacts, { recursive: true, force: true });
		}
		await fs.rm(archiveFile, { force: true });
	}
	return { sessionPath, archivePath: archiveFile, bytes, artifactsRestored, notRestored, unrestoredArtifacts };
}

async function listUnrestoredArtifacts(source: string, destination: string, missing: string[]): Promise<void> {
	const stat = await fs.stat(source).catch(error => {
		if (isEnoent(error)) return undefined;
		throw error;
	});
	if (!stat) return;
	const live = await fs.lstat(destination).catch(error => {
		if (isEnoent(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
		throw error;
	});
	if (stat.isDirectory()) {
		const entries = await fs.readdir(source);
		if (entries.length === 0 && !live?.isDirectory()) missing.push(source);
		for (const entry of entries) {
			await listUnrestoredArtifacts(path.join(source, entry), path.join(destination, entry), missing);
		}
	} else if (stat.isFile() && (!live || live.isDirectory())) {
		missing.push(source);
	}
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
				`Cannot finish restoring the transcript or artifacts from "${archiveFile}": storage maintenance is holding ${path.join(dir, "gc.lock")}. Retry once it finishes with \`${archiveRestoreCommand(archiveFile)}\`.`,
			);
		}
		throw error;
	}
}
