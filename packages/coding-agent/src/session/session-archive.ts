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
import * as fsSync from "node:fs";
import * as fs from "@oh-my-pi/pi-utils/fs-promises";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { renameNoReplace } from "@oh-my-pi/pi-natives/fs-publication";
import {
	errorMessage,
	getAgentDir,
	getSessionsDir,
	isEexist,
	isEisdir,
	isEnoent,
	isEnotdir,
	pathExists,
} from "@oh-my-pi/pi-utils";
import { quotePosixArgument } from "../utils/shell-quote";
import { statIfPresent, withGcLock } from "./gc-lock";
import { readSessionHeaderPrefix, SessionContentHasher, type SessionContentSnapshot } from "./session-header-id";
import { relocateArtifactsDirectory, SESSION_STAGING_RE, sessionIdKey, sessionStagingPath } from "./session-storage";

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

/** Recovery must not begin unless its local protection can be durably published. */
export class ArchiveRestoreStateError extends Error {
	constructor(file: string, cause: unknown) {
		super(`Cannot durably record archive recovery at "${file}": ${errorMessage(cause)}`, { cause });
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
	/** Only a loader of these exact verified prefix bytes may extend the lineage. */
	lineage?: ArchiveRestoreLineage;
}

/**
 * A zlib failure on its own ("unexpected end of file") says nothing about
 * what the reader was holding. Name the archive and the command that reports
 * the same thing with a reason. A filesystem failure — the archive is gone,
 * or unreadable — is passed through untouched, `code` and all: it is not a
 * damaged archive and callers test it with `isEnoent`.
 * Failures to publish local recovery protection also pass through: they do
 * not mean the gzip is damaged.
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
 * produces. The temp file shares the destination's directory so exclusive
 * rename, or an exclusive hard link when rename is unsupported, can publish
 * complete bytes without replacing an arriving entry.
 */
export async function inflateArchivedTranscript(
	source: string,
	destination: string,
	beforePublish?: (tempPath: string) => Promise<void>,
): Promise<number> {
	await fs.mkdir(path.dirname(destination), { recursive: true });
	const tempPath = sessionStagingPath(destination);
	try {
		const handle = await fs.open(tempPath, "wx");
		await pipeline(Bun.file(source).stream(), createGunzip(), handle.createWriteStream());
		const { size } = await fs.stat(tempPath);
		await beforePublish?.(tempPath);
		const publication = await renameNoReplace(tempPath, destination);
		if (publication.outcome === "occupied") {
			throw Object.assign(new Error(`Archive restore destination appeared during publication: ${destination}`), {
				code: "EEXIST",
			});
		}
		if (publication.outcome === "unsupported") {
			// The same exclusive hard-link publication used for restored files.
			await fs.link(tempPath, destination);
			await fs.unlink(tempPath);
		}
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
	version: 3;
	/** Fresh per pending publication: ancillary proof records are bound to this one generation. */
	restoreId: string;
	sessionId: string;
	archive: string;
	/** SHA-256 of the complete, strictly inflated archive, including its header. */
	archiveDigest: string;
	initialPath: string;
	artifactsExpected: boolean;
	snapshot: SessionContentSnapshot;
}

export interface ArchiveRestoreLineage {
	key: string;
	restoreId: string;
	recordsKey: string;
	pending: SavedRestoreRecord;
	record: PendingSessionRestore;
	snapshot: SessionContentSnapshot;
}

export interface IncompleteSessionRestore {
	sessionId: string;
	sessionPaths: string[];
	archivePath: string;
	stagingPaths: string[];
}

/** Stable across title changes, rewrites and moves; ids use the ownership-lease naming rule. */
export function sessionRestoreKey(sessionId: string, agentDir?: string): string {
	return path.join(getSessionsDir(agentDir), ".restore", `${sessionIdKey(sessionId)}.jsonl`);
}

/** Ancillary records belong to one pending instance, never merely an id or archive digest. */
export function sessionRestoreGenerationKey(key: string, restoreId: string): string {
	const owner = new Bun.CryptoHasher("sha256").update(path.basename(key)).digest("hex");
	return path.join(path.dirname(key), `g-${owner}-${restoreId}.jsonl`);
}

function pendingRestorePath(sessionId: string, agentDir?: string): string {
	return `${sessionRestoreKey(sessionId, agentDir)}.restore-pending.json`;
}

/** A dangling link or invalid header is still an occupant, unlike a missing destination. */
async function hasRestoreOccupant(file: string): Promise<boolean> {
	try {
		await fs.lstat(file);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

async function readRestoreSessionId(file: string): Promise<string | undefined> {
	try {
		return (await readSessionHeaderPrefix(file))?.header.id;
	} catch (error) {
		if (isEnoent(error) || isEnotdir(error) || isEisdir(error)) return undefined;
		throw error;
	}
}

const RESTORE_RECORD_RE = /^(.*\.jsonl)\.restore-(?:pending|(?:mode|stage|create)-.*)\.json$/s;
const RESTORE_RECORD_GLOB = new Bun.Glob("**/*.jsonl.restore-*.json");

/** Match records owned by this transcript, optionally excluding its pending intent. */
function hasRestoreRecord(names: readonly string[], sessionFile: string, except?: string): boolean {
	const owner = path.basename(sessionFile);
	return names.some(name => name !== except && RESTORE_RECORD_RE.exec(name)?.[1] === owner);
}

/** Presence is durable evidence; an unlistable legacy-record directory is not. */
export async function inspectSessionRestoreState(
	sessionFile: string,
	agentDir?: string,
): Promise<{ state: "incomplete" | "absent" } | { state: "unknown"; path: string; error: unknown }> {
	const parent = path.dirname(sessionFile);
	const id = await readRestoreSessionId(sessionFile);
	if (id !== undefined) {
		const file = pendingRestorePath(id, agentDir);
		try {
			await fs.lstat(file);
			return { state: "incomplete" };
		} catch (error) {
			if (!isEnoent(error)) return { state: "unknown", path: file, error };
		}
		try {
			const key = sessionRestoreKey(id, agentDir);
			if (hasRestoreRecord(await fs.readdir(path.dirname(key)), key)) return { state: "incomplete" };
		} catch (error) {
			if (!isEnoent(error)) return { state: "unknown", path: path.dirname(file), error };
		}
	}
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
	return { state: hasRestoreRecord(names, sessionFile) ? "incomplete" : "absent" };
}

/** Collect only local restore records, using the same symlink-following glob convention as session GC. */
export async function listIncompleteSessionRestores(agentDir?: string): Promise<IncompleteSessionRestore[]> {
	const root = getSessionsDir(agentDir);
	const sessions: IncompleteSessionRestore[] = [];
	const orphanKeys = new Set<string>();
	try {
		for await (const name of RESTORE_RECORD_GLOB.scan({
			cwd: root,
			dot: true,
			followSymlinks: true,
			onlyFiles: false,
		})) {
			if (!name.endsWith(".restore-pending.json")) {
				// Orphaned mode/stage/create obligations are never an empty census.
				const owner = RESTORE_RECORD_RE.exec(path.basename(name))?.[1];
				if (owner && !(await pathExists(path.join(root, path.dirname(name), `${owner}.restore-pending.json`)))) {
					orphanKeys.add(path.join(root, path.dirname(name), owner));
				}
				continue;
			}
			const file = path.join(root, name);
			const raw = await readRestoreRecord(file);
			const legacy = raw.record as { version: number; archive: string };
			if (legacy?.version === 1) {
				const owner = file.slice(0, -".restore-pending.json".length);
				const archivePath =
					typeof legacy.archive === "string" ? path.join(getArchivedSessionsDir(agentDir), legacy.archive) : "";
				if (liveSessionPathForArchive(archivePath, agentDir) !== owner) {
					throw new Error(`Invalid pending archive restore record: ${file}`);
				}
				sessions.push({
					sessionId: (await readRestoreSessionId(owner)) ?? path.basename(owner),
					sessionPaths: [owner],
					archivePath,
					stagingPaths: await restoreStageLocations(owner, [owner]),
				});
				continue;
			}
			const saved = await readPendingRestoreFile(file, agentDir, raw);
			const sessionPaths = await restoreLocations(saved);
			sessions.push({
				sessionId: saved.record.sessionId,
				sessionPaths,
				archivePath: path.join(getArchivedSessionsDir(agentDir), saved.record.archive),
				stagingPaths: await restoreStageLocations(saved.key, sessionPaths),
			});
		}
		for (const restore of sessions) {
			for (const file of restore.sessionPaths) {
				if (!orphanKeys.has(file)) continue;
				restore.stagingPaths.push(...(await restoreStageLocations(file, restore.sessionPaths)));
				orphanKeys.delete(file);
			}
		}
		if (orphanKeys.size > 0) {
			for await (const name of new Bun.Glob("**/*.jsonl").scan({ cwd: root, followSymlinks: true })) {
				const file = path.join(root, name);
				const id = await readRestoreSessionId(file);
				if (id === undefined) continue;
				const key = sessionRestoreKey(id, agentDir);
				if (!orphanKeys.has(key) && !orphanKeys.has(file)) continue;
				const archivePath = archivedSessionPathForLive(file, agentDir);
				if (!archivePath) throw new Error(`Cannot locate archive for directory recovery: ${file}`);
				sessions.push({
					sessionId: id,
					sessionPaths: [file],
					archivePath,
					stagingPaths: await restoreStageLocations(orphanKeys.has(key) ? key : file, [file]),
				});
				orphanKeys.delete(key);
				orphanKeys.delete(file);
			}
			if (orphanKeys.size > 0) {
				throw new Error(`Cannot identify restore directory recovery: ${[...orphanKeys].join(", ")}`);
			}
		}
	} catch (error) {
		if (!isEnoent(error)) throw error;
		// A missing root is empty; a disappearing/invalid record is not.
		if (await pathExists(root)) throw error;
	}
	return sessions;
}

/** Directory stages are siblings of artifact roots, not descendants of them. */
async function restoreStageLocations(key: string, sessionPaths: readonly string[]): Promise<string[]> {
	const stages: string[] = [];
	const context: RestoreContext = {
		recordPath: key,
		artifacts: sessionPaths[0].slice(0, -SESSION_SUFFIX.length),
		artifactRoots: sessionPaths.map(file => file.slice(0, -SESSION_SUFFIX.length)),
	};
	const prefix = `${path.basename(key)}.restore-`;
	for (const name of await fs.readdir(path.dirname(key))) {
		if (!name.startsWith(prefix) || !/\.restore-(?:mode|stage|create)-.*\.json$/.test(name)) continue;
		const { record } = await readDirectoryRecovery(context, path.join(path.dirname(key), name));
		if (record.stage === undefined) continue;
		for (const root of context.artifactRoots) {
			stages.push(path.join(path.dirname(path.resolve(root, record.directory)), record.stage));
		}
	}
	return stages;
}

export function archiveRestoreCommand(archiveFile: string): string {
	const argument = process.platform === "win32" ? JSON.stringify(archiveFile) : quotePosixArgument(archiveFile);
	return `omp gc --restore ${argument} --apply`;
}

interface RestoreContext {
	artifacts: string;
	recordPath: string;
	artifactRoots: string[];
	/** Everything below an unpublished stage can be copied directly. */
	staging?: boolean;
	/** Devices that actually returned unsupported during this restore, never a global capability guess. */
	unsupportedDirectoryDevices?: Set<number>;
}

function directoryRecoveryPath(recordPath: string, directory: string, kind: "stage" | "mode" | "create"): string {
	const hash = new Bun.CryptoHasher("sha256").update(directory).digest("hex");
	return `${recordPath}.restore-${kind}-${hash}.json`;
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
		throw new Error(`Restore recovery file was replaced: ${file}`);
	}
	await fs.unlink(file);
	await syncDirectory(path.dirname(file));
}

/**
 * Immutable, exclusively published intent, outside the artifact tree. The file
 * and its directory entry are synced BEFORE owner write is added, a stage is
 * populated, or a fallback directory is created. Link refuses an occupied name.
 */
async function saveDirectoryRecovery(recordPath: string, record: DirectoryRecovery): Promise<SavedRestoreRecord> {
	const kind = record.create ? "create" : record.stage !== undefined ? "stage" : "mode";
	const file = directoryRecoveryPath(recordPath, record.directory, kind);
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
			throw new Error(`Not an owned restore recovery file: ${file}`);
		}
		return { record: JSON.parse(await saved.readFile("utf8")), identity };
	} finally {
		await saved.close();
	}
}

function validSnapshot(value: SessionContentSnapshot | undefined): value is SessionContentSnapshot {
	return (
		value !== undefined &&
		Number.isSafeInteger(value.bytes) &&
		value.bytes >= 0 &&
		typeof value.digest === "string" &&
		/^[0-9a-f]{64}$/.test(value.digest) &&
		typeof value.headerDigest === "string" &&
		/^[0-9a-f]{64}$/.test(value.headerDigest)
	);
}

async function readPendingRestoreFile(
	file: string,
	agentDir?: string,
	loaded?: { record: unknown; identity: { dev: number; ino: number } },
): Promise<ArchiveRestoreLineage> {
	const saved = loaded ?? (await readRestoreRecord(file));
	const record = saved.record as PendingSessionRestore;
	const archive =
		typeof record?.archive === "string" ? path.join(getArchivedSessionsDir(agentDir), record.archive) : "";
	if (
		record?.version !== 3 ||
		typeof record.restoreId !== "string" ||
		!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(record.restoreId) ||
		typeof record.sessionId !== "string" ||
		typeof record.initialPath !== "string" ||
		!path.isAbsolute(record.initialPath) ||
		record.initialPath !== liveSessionPathForArchive(archive, agentDir) ||
		typeof record.artifactsExpected !== "boolean" ||
		typeof record.archiveDigest !== "string" ||
		!/^[0-9a-f]{64}$/.test(record.archiveDigest) ||
		!validSnapshot(record.snapshot) ||
		pendingRestorePath(record.sessionId, agentDir) !== file ||
		!liveSessionPathForArchive(archive, agentDir)
	) {
		throw new Error(`Invalid pending archive restore record: ${file}`);
	}
	const key = sessionRestoreKey(record.sessionId, agentDir);
	return {
		key,
		restoreId: record.restoreId,
		recordsKey: sessionRestoreGenerationKey(key, record.restoreId),
		pending: { file, identity: saved.identity },
		record,
		snapshot: record.snapshot,
	};
}

async function readPendingRestore(sessionId: string, agentDir?: string): Promise<ArchiveRestoreLineage | undefined> {
	try {
		const saved = await readPendingRestoreFile(pendingRestorePath(sessionId, agentDir), agentDir);
		if (saved.record.sessionId !== sessionId)
			throw new Error(`Restore session-id key collision: ${saved.pending.file}`);
		await syncDirectory(path.dirname(saved.pending.file));
		return saved;
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/**
 * Retire proof metadata that no pending record roots (a kill after the pending
 * unlink). Mode/stage/create journals are obligations, so any of them keeps
 * every record untouched. Records of another session or malformed ones fail closed.
 */
async function retireOrphanRestoreRecords(key: string, sessionId: string): Promise<void> {
	const directory = path.dirname(key);
	const names = await fs.readdir(directory);
	if (hasRestoreRecord(names, key)) return;
	const cohort = path.basename(sessionRestoreGenerationKey(key, ""), ".jsonl");
	const retired: SavedRestoreRecord[] = [];
	for (const name of names) {
		const match = /^(g-.*\.jsonl)\.restore-(location-.*|snapshot-.*|complete)\.json$/s.exec(name);
		if (!match?.[1].startsWith(cohort)) continue;
		const file = path.join(directory, name);
		const saved = await readRestoreRecord(file);
		const record = saved.record as {
			version: number;
			sessionId: string;
			restoreId: string;
			archiveDigest: string;
			path?: string;
			sessionPath?: string;
			previous?: SessionContentSnapshot;
			snapshot?: SessionContentSnapshot;
		};
		const owner = path.join(directory, match[1]);
		let valid =
			record?.version === 1 &&
			record.sessionId === sessionId &&
			typeof record.restoreId === "string" &&
			sessionRestoreGenerationKey(key, record.restoreId) === owner &&
			/^[0-9a-f]{64}$/.test(record.archiveDigest);
		if (match[2] === "complete") {
			valid &&= typeof record.sessionPath === "string" && path.isAbsolute(record.sessionPath);
		} else if (match[2].startsWith("location-")) {
			valid &&=
				typeof record.path === "string" &&
				path.isAbsolute(record.path) &&
				locationRecordPath(owner, record.path) === file;
		} else {
			valid &&=
				validSnapshot(record.previous) &&
				validSnapshot(record.snapshot) &&
				snapshotRecordPath(owner, record.snapshot) === file;
		}
		if (!valid) throw new Error(`Invalid orphan archive recovery metadata: ${file}`);
		retired.push({ file, identity: saved.identity });
	}
	for (const saved of retired) await removeRestoreRecord(saved.file, saved.identity);
}

async function restoreLocations(lineage: ArchiveRestoreLineage): Promise<string[]> {
	const locations = new Set([lineage.record.initialPath]);
	const prefix = `${path.basename(lineage.recordsKey)}.restore-location-`;
	for (const name of await fs.readdir(path.dirname(lineage.key))) {
		if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
		const file = path.join(path.dirname(lineage.key), name);
		const { record: value } = await readRestoreRecord(file);
		const record = value as {
			version: number;
			sessionId: string;
			restoreId: string;
			archiveDigest: string;
			path: string;
		};
		if (
			record?.version !== 1 ||
			record.sessionId !== lineage.record.sessionId ||
			record.restoreId !== lineage.restoreId ||
			record.archiveDigest !== lineage.record.archiveDigest ||
			typeof record.path !== "string" ||
			!path.isAbsolute(record.path) ||
			locationRecordPath(lineage.recordsKey, record.path) !== file
		) {
			throw new Error(`Invalid restore location record: ${file}`);
		}
		locations.add(record.path);
	}
	// Every recorded location is protected, even when currently absent or occupied.
	return [...locations];
}

function locationRecordPath(key: string, file: string): string {
	return `${key}.restore-location-${new Bun.CryptoHasher("sha256").update(file).digest("hex")}.json`;
}

/** Called under gc.lock before moveTo changes either source pathname. */
export async function recordSessionRestoreMove(sessionId: string, source: string, destination: string): Promise<void> {
	const lineage = await readPendingRestore(sessionId);
	if (lineage) await saveRestoreLocation(lineage, destination);
	// A parent artifact rename moves nested sessions too. Their independent
	// by-id journals must name the new live trees before that rename can happen.
	const directory = path.dirname(sessionRestoreKey(sessionId));
	let names: string[];
	try {
		names = await fs.readdir(directory);
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	const sourceRoot = `${source.slice(0, -SESSION_SUFFIX.length)}${path.sep}`;
	const destinationRoot = `${destination.slice(0, -SESSION_SUFFIX.length)}${path.sep}`;
	for (const name of names) {
		if (!name.endsWith(".restore-pending.json") || name === path.basename(lineage?.pending.file ?? "")) continue;
		const nested = await readPendingRestoreFile(path.join(directory, name));
		for (const file of await restoreLocations(nested)) {
			if (file.startsWith(sourceRoot))
				await saveRestoreLocation(nested, destinationRoot + file.slice(sourceRoot.length));
		}
	}
}

async function saveRestoreLocation(lineage: ArchiveRestoreLineage, destination: string): Promise<void> {
	const file = locationRecordPath(lineage.recordsKey, destination);
	try {
		await saveRestoreRecord(
			file,
			JSON.stringify({
				version: 1,
				sessionId: lineage.record.sessionId,
				restoreId: lineage.restoreId,
				archiveDigest: lineage.record.archiveDigest,
				path: path.resolve(destination),
			}),
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		await restoreLocations(lineage);
		await syncDirectory(path.dirname(file));
	}
}

/**
 * Stable-id lookup, independent of the session's current bucket or transcript header path.
 * A missing original can still have archive-bound pending metadata after a move.
 */
export async function archiveForSessionRestore(sessionFile: string): Promise<string | undefined> {
	const id = await readRestoreSessionId(sessionFile);
	if (id === undefined) {
		const paired = archivedSessionPathForLive(sessionFile);
		if (!paired) return undefined;
		const saved = await restoreRecordForArchive(paired, undefined, sessionFile);
		return saved ? paired : undefined;
	}
	const saved = await readPendingRestore(id);
	if (saved) return path.join(getArchivedSessionsDir(), saved.record.archive);
	const file = `${sessionFile}.restore-pending.json`;
	try {
		const legacy = await readRestoreRecord(file);
		const record = legacy.record as { version: number; archive: string };
		const archive = typeof record?.archive === "string" ? path.join(getArchivedSessionsDir(), record.archive) : "";
		if (record?.version !== 1 || !liveSessionPathForArchive(archive)) {
			throw new Error(`Invalid pending archive restore record: ${file}`);
		}
		return archive;
	} catch (error) {
		if (isEnoent(error)) return undefined;
		const paired = archivedSessionPathForLive(sessionFile);
		throw new Error(
			`Cannot inspect local archive recovery state at "${file}": ${errorMessage(error)}.` +
				(paired ? ` Retry with \`${archiveRestoreCommand(paired)}\`.` : ""),
			{ cause: error },
		);
	}
}

function snapshotRecordPath(key: string, snapshot: SessionContentSnapshot): string {
	const digest = new Bun.CryptoHasher("sha256")
		.update(`${snapshot.bytes}\0${snapshot.digest}\0${snapshot.headerDigest}`)
		.digest("hex");
	return `${key}.restore-snapshot-${snapshot.bytes}-${digest}.json`;
}

interface RestoreSnapshotRecord {
	version: 1;
	sessionId: string;
	restoreId: string;
	archiveDigest: string;
	previous: SessionContentSnapshot;
	snapshot: SessionContentSnapshot;
}

/**
 * Extend only an already verified, loaded snapshot. This is the synchronous form
 * of saveRestoreRecord's exclusive staging/link/fsync protocol: sync rewrites
 * must not publish their new bytes before this small write-ahead proof exists.
 */
export function recordSessionRestoreRewrite(
	lineage: ArchiveRestoreLineage,
	sessionId: string,
	snapshot: SessionContentSnapshot,
): void {
	if (sessionId !== lineage.record.sessionId) return;
	let current: fsSync.Stats;
	try {
		current = fsSync.lstatSync(lineage.pending.file);
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	if (
		!current.isFile() ||
		current.dev !== lineage.pending.identity.dev ||
		current.ino !== lineage.pending.identity.ino
	) {
		throw new Error(`Restore recovery file was replaced: ${lineage.pending.file}`);
	}
	if (Bun.deepEquals(lineage.snapshot, snapshot)) return;
	const file = snapshotRecordPath(lineage.recordsKey, snapshot);
	const record: RestoreSnapshotRecord = {
		version: 1,
		sessionId,
		restoreId: lineage.restoreId,
		archiveDigest: lineage.record.archiveDigest,
		previous: lineage.snapshot,
		snapshot,
	};
	const temp = sessionStagingPath(file);
	const fd = fsSync.openSync(temp, "wx", 0o600);
	try {
		try {
			fsSync.writeFileSync(fd, JSON.stringify(record), "utf8");
			fsSync.fchmodSync(fd, 0o600);
			fsSync.fsyncSync(fd);
		} finally {
			fsSync.closeSync(fd);
		}
		try {
			fsSync.linkSync(temp, file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const flags = fsSync.constants.O_RDONLY;
			const existing = fsSync.openSync(
				file,
				process.platform === "win32" ? flags : flags | fsSync.constants.O_NOFOLLOW,
			);
			try {
				const identity = fsSync.fstatSync(existing);
				const saved = JSON.parse(fsSync.readFileSync(existing, "utf8")) as RestoreSnapshotRecord;
				if (
					!identity.isFile() ||
					(process.getuid && identity.uid !== process.getuid()) ||
					saved.version !== 1 ||
					saved.sessionId !== sessionId ||
					saved.archiveDigest !== record.archiveDigest ||
					saved.restoreId !== lineage.restoreId ||
					!Bun.deepEquals(saved.snapshot, snapshot)
				) {
					throw new Error(`Invalid restore snapshot record: ${file}`);
				}
			} finally {
				fsSync.closeSync(existing);
			}
		}
		if (process.platform !== "win32") {
			const parent = fsSync.openSync(path.dirname(file), fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY);
			try {
				fsSync.fsyncSync(parent);
			} finally {
				fsSync.closeSync(parent);
			}
		}
		lineage.snapshot = snapshot;
	} finally {
		fsSync.unlinkSync(temp);
	}
}

async function restoreSnapshots(lineage: ArchiveRestoreLineage): Promise<SessionContentSnapshot[]> {
	const records = new Map<string, RestoreSnapshotRecord>();
	const prefix = `${path.basename(lineage.recordsKey)}.restore-snapshot-`;
	for (const name of await fs.readdir(path.dirname(lineage.key))) {
		if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
		const file = path.join(path.dirname(lineage.key), name);
		const { record: value } = await readRestoreRecord(file);
		const record = value as RestoreSnapshotRecord;
		if (
			record?.version !== 1 ||
			record.sessionId !== lineage.record.sessionId ||
			record.restoreId !== lineage.restoreId ||
			record.archiveDigest !== lineage.record.archiveDigest ||
			!validSnapshot(record.previous) ||
			!validSnapshot(record.snapshot) ||
			snapshotRecordPath(lineage.recordsKey, record.snapshot) !== file
		) {
			throw new Error(`Invalid restore snapshot record: ${file}`);
		}
		records.set(file, record);
	}
	const verified = new Map([
		[snapshotRecordPath(lineage.recordsKey, lineage.record.snapshot), lineage.record.snapshot],
	]);
	while (records.size > 0) {
		let advanced = false;
		for (const [file, record] of records) {
			if (!verified.has(snapshotRecordPath(lineage.recordsKey, record.previous))) continue;
			verified.set(file, record.snapshot);
			records.delete(file);
			advanced = true;
		}
		if (!advanced) throw new Error(`Unbound restore snapshot lineage: ${lineage.recordsKey}`);
	}
	return [...verified.values()].reverse();
}

async function fingerprintLive(
	file: string,
	limit = Number.POSITIVE_INFINITY,
): Promise<{
	sessionId: string;
	snapshot: SessionContentSnapshot;
	digest: string;
}> {
	const fingerprint = new SessionContentHasher(limit);
	for await (const chunk of Bun.file(file).stream()) {
		fingerprint.update(chunk);
		if (fingerprint.complete) break;
	}
	return fingerprint.finish();
}

async function fingerprintArchive(file: string): Promise<{
	sessionId: string;
	snapshot: SessionContentSnapshot;
	digest: string;
}> {
	const fingerprint = new SessionContentHasher();
	try {
		await pipeline(Bun.file(file).stream(), createGunzip(), async (source: NodeJS.ReadableStream) => {
			for await (const chunk of source as AsyncIterable<Uint8Array>) fingerprint.update(chunk);
		});
		return fingerprint.finish();
	} catch (error) {
		throw archiveReadError(file, error);
	}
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
			context.recordPath,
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

/** Resolve an obligation by its recorded inode across every durably named move location. */
async function recoveryDirectory(context: RestoreContext, record: DirectoryRecovery): Promise<string> {
	let created: string | undefined;
	for (const root of context.artifactRoots) {
		const directory = path.resolve(root, record.directory);
		const target = record.stage === undefined ? directory : path.join(path.dirname(directory), record.stage);
		const current = await fs.lstat(target).catch(error => {
			if (isEnoent(error) || isEnotdir(error)) return undefined;
			throw error;
		});
		if (!current) continue;
		if (!record.create && current.dev === record.dev && current.ino === record.ino) return directory;
		if (record.create) {
			if (created && created !== directory) throw new Error("Ambiguous moved directory creation recovery");
			created = directory;
		}
	}
	return created ?? path.resolve(context.artifacts, record.directory);
}

/** A retry repairs recorded modes before treating temporary write access as a live mode. */
async function recoverDirectoryModes(context: RestoreContext): Promise<void> {
	const parent = path.dirname(context.recordPath);
	const modePrefix = `${path.basename(context.recordPath)}.restore-mode-`;
	const createPrefix = `${path.basename(context.recordPath)}.restore-create-`;
	for (const name of await fs.readdir(parent)) {
		if ((!name.startsWith(modePrefix) && !name.startsWith(createPrefix)) || !name.endsWith(".json")) continue;
		const file = path.join(parent, name);
		const { record, identity } = await readDirectoryRecovery(context, file);
		const directory = await recoveryDirectory(context, record);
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
	const file = directoryRecoveryPath(context.recordPath, path.relative(context.artifacts, destination), "stage");
	const saved = await readDirectoryRecovery(context, file).catch(error => {
		if (isEnoent(error)) return undefined;
		throw error;
	});
	if (!saved) return;
	if (saved.record.create || saved.record.stage === undefined) {
		throw new Error(`Invalid restore directory stage record: ${file}`);
	}
	const recordedDirectory = await recoveryDirectory(context, saved.record);
	const stage = path.join(path.dirname(recordedDirectory), saved.record.stage);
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
	const recovery = await saveDirectoryRecovery(context.recordPath, {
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
				recovery = await saveDirectoryRecovery(context.recordPath, {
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
						recovery = await saveDirectoryRecovery(context.recordPath, {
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

/** Establish initial lineage only from the complete, strict archived byte prefix. */
async function archiveIsPrefixOfLive(
	archiveFile: string,
	sessionPath: string,
	expectedDigest: string,
): Promise<boolean> {
	const live = await fs.open(sessionPath, "r");
	try {
		let offset = 0;
		let mismatch = false;
		const fingerprint = new Bun.CryptoHasher("sha256");
		const window = Buffer.allocUnsafe(64 * 1024);
		await pipeline(Bun.file(archiveFile).stream(), createGunzip(), async (source: NodeJS.ReadableStream) => {
			for await (const chunk of source as AsyncIterable<Uint8Array>) {
				fingerprint.update(chunk);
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
		return !mismatch && fingerprint.digest("hex") === expectedDigest;
	} catch (error) {
		throw archiveReadError(archiveFile, error);
	} finally {
		await live.close();
	}
}

async function restoreRecordForArchive(
	archiveFile: string,
	agentDir?: string,
	requestedLive?: string,
): Promise<ArchiveRestoreLineage | undefined> {
	if (requestedLive) {
		const id = await readRestoreSessionId(requestedLive);
		if (id !== undefined) return readPendingRestore(id, agentDir);
		if (await hasRestoreOccupant(requestedLive)) return undefined;
	}
	const directory = path.dirname(sessionRestoreKey("", agentDir));
	let names: string[];
	try {
		names = await fs.readdir(directory);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	const relative = path.relative(getArchivedSessionsDir(agentDir), archiveFile);
	let found: ArchiveRestoreLineage | undefined;
	for (const name of names) {
		if (!name.endsWith(".restore-pending.json")) continue;
		const saved = await readPendingRestoreFile(path.join(directory, name), agentDir);
		if (saved.record.archive !== relative) continue;
		if (found) throw new Error(`Multiple restore identities name archive: ${archiveFile}`);
		found = saved;
	}
	return found;
}

async function incompleteReadableRestore(
	lineage: ArchiveRestoreLineage,
	archiveFile: string,
	reason: unknown,
	requestedLive?: string,
): Promise<RestoredSession> {
	const candidates: string[] = [];
	for (const file of await restoreLocations(lineage)) {
		if ((await readRestoreSessionId(file)) === lineage.record.sessionId) candidates.push(file);
	}
	if (
		requestedLive &&
		!candidates.includes(requestedLive) &&
		(await readRestoreSessionId(requestedLive)) === lineage.record.sessionId
	) {
		candidates.push(requestedLive);
	}
	const sessionPath =
		requestedLive && candidates.includes(requestedLive)
			? requestedLive
			: candidates.length === 1
				? candidates[0]
				: undefined;
	if (!sessionPath) {
		if (await pathExists(lineage.record.initialPath))
			throw new ArchiveRestoreIdentityError(lineage.record.initialPath);
		throw new Error(`Cannot select a readable session for ${archiveFile}: ${errorMessage(reason)}`, {
			cause: reason,
		});
	}
	let verifiedLineage: ArchiveRestoreLineage | undefined;
	try {
		for (const snapshot of await restoreSnapshots(lineage)) {
			const current = await fingerprintLive(sessionPath, snapshot.bytes);
			if (current.sessionId === lineage.record.sessionId && Bun.deepEquals(current.snapshot, snapshot)) {
				verifiedLineage = { ...lineage, snapshot };
				break;
			}
		}
	} catch {
		// Readable identity remains available, but cannot extend an unverified proof.
	}
	if (verifiedLineage && !(await restoreLocations(lineage)).includes(sessionPath)) {
		await saveRestoreLocation(lineage, sessionPath);
	}
	return {
		sessionPath,
		archivePath: archiveFile,
		bytes: (await fs.stat(sessionPath)).size,
		artifactsRestored: false,
		notRestored: [
			`the artifact tree at ${archiveFile.slice(0, -ARCHIVED_SESSION_SUFFIX.length)}: ${errorMessage(reason)}`,
		],
		unrestoredArtifacts: [archiveFile.slice(0, -ARCHIVED_SESSION_SUFFIX.length)],
		lineage: verifiedLineage,
	};
}

async function finishCommittedRestore(
	lineage: ArchiveRestoreLineage,
	archiveFile: string,
): Promise<RestoredSession | undefined> {
	const complete = `${lineage.recordsKey}.restore-complete.json`;
	const saved = await readRestoreRecord(complete).catch(error => {
		if (isEnoent(error)) return undefined;
		throw error;
	});
	if (!saved) return undefined;
	const record = saved.record as {
		version: number;
		sessionId: string;
		restoreId: string;
		sessionPath: string;
		archiveDigest: string;
	};
	const locations = await restoreLocations(lineage);
	if (
		record?.version !== 1 ||
		record.sessionId !== lineage.record.sessionId ||
		record.restoreId !== lineage.restoreId ||
		record.archiveDigest !== lineage.record.archiveDigest ||
		!locations.includes(record.sessionPath)
	) {
		throw new Error(`Invalid completed archive restore record: ${complete}`);
	}
	if (
		hasRestoreRecord(await fs.readdir(path.dirname(lineage.key)), lineage.key, path.basename(lineage.pending.file))
	) {
		return incompleteReadableRestore(lineage, archiveFile, "directory recovery obligations remain after completion");
	}
	let matched = false;
	for (const snapshot of await restoreSnapshots(lineage)) {
		const current = await fingerprintLive(record.sessionPath, snapshot.bytes);
		if (current.sessionId === lineage.record.sessionId && Bun.deepEquals(current.snapshot, snapshot)) {
			matched = true;
			break;
		}
	}
	if (!matched) return incompleteReadableRestore(lineage, archiveFile, "completed live snapshot cannot be verified");
	try {
		const archived = await fingerprintArchive(archiveFile);
		if (archived.digest !== lineage.record.archiveDigest) {
			return incompleteReadableRestore(lineage, archiveFile, "archive identity changed after completion");
		}
	} catch (error) {
		if (!isEnoent(error)) return incompleteReadableRestore(lineage, archiveFile, error);
	}
	await syncDirectory(path.dirname(complete));
	const artifacts = archiveFile.slice(0, -ARCHIVED_SESSION_SUFFIX.length);
	if (await pathExists(artifacts)) {
		await makeArchivedDirectoriesRemovable(artifacts);
		await fs.rm(artifacts, { recursive: true, force: true });
	}
	await fs.rm(archiveFile, { force: true });
	await removeCompletedRestoreRecords(lineage);
	return {
		sessionPath: record.sessionPath,
		archivePath: archiveFile,
		bytes: (await fs.stat(record.sessionPath)).size,
		artifactsRestored: true,
		notRestored: [],
		unrestoredArtifacts: [],
	};
}

/** Upgrade path-keyed port records by publishing their by-id counterparts first. */
async function adoptPathRestoreRecords(
	lineage: ArchiveRestoreLineage,
	context: RestoreContext,
	locations: readonly string[],
): Promise<void> {
	for (const owner of locations) {
		let names: string[];
		try {
			names = await fs.readdir(path.dirname(owner));
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		for (const name of names) {
			if (RESTORE_RECORD_RE.exec(name)?.[1] !== path.basename(owner)) continue;
			const file = path.join(path.dirname(owner), name);
			if (name === `${path.basename(owner)}.restore-pending.json`) {
				const saved = await readRestoreRecord(file);
				const record = saved.record as { version: number; archive: string };
				if (record?.version !== 1 || record.archive !== lineage.record.archive) {
					throw new Error(`Invalid pending archive restore record: ${file}`);
				}
				await removeRestoreRecord(file, saved.identity);
				continue;
			}
			const saved = await readDirectoryRecovery({ ...context, recordPath: owner }, file);
			const kind = saved.record.create ? "create" : saved.record.stage === undefined ? "mode" : "stage";
			const destination = directoryRecoveryPath(lineage.key, saved.record.directory, kind);
			try {
				await saveRestoreRecord(destination, JSON.stringify(saved.record));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const existing = await readDirectoryRecovery(context, destination);
				if (!Bun.deepEquals(existing.record, saved.record)) throw error;
				await syncDirectory(path.dirname(destination));
			}
			await removeRestoreRecord(file, saved.identity);
		}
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
export async function restoreArchivedSessionLocked(
	archiveFile: string,
	agentDir?: string,
	requestedLive?: string,
): Promise<RestoredSession> {
	const originalPath = liveSessionPathForArchive(archiveFile, agentDir);
	if (!originalPath) {
		throw new Error(
			`"${archiveFile}" is not in this agent's session archive (${getArchivedSessionsDir(agentDir)}). ` +
				`Inflate it yourself with \`gunzip -c "${archiveFile}" > <file>.jsonl\`; omp does not move files outside its own storage.`,
		);
	}
	const archiveArtifacts = archiveFile.slice(0, -ARCHIVED_SESSION_SUFFIX.length);
	const prior = await restoreRecordForArchive(archiveFile, agentDir, requestedLive);
	if (prior) {
		if (prior.record.archive !== path.relative(getArchivedSessionsDir(agentDir), archiveFile)) {
			throw new Error(`Archive identity conflicts with local recovery: ${archiveFile}`);
		}
		const completed = await finishCommittedRestore(prior, archiveFile);
		if (completed) return completed;
	}
	const inspection = prior ? undefined : await inspectSessionRestoreState(requestedLive ?? originalPath, agentDir);
	if (inspection?.state === "unknown") throw inspection.error;
	let hasArchive: boolean;
	try {
		hasArchive = await pathExists(archiveFile);
	} catch (error) {
		if (prior) return incompleteReadableRestore(prior, archiveFile, error, requestedLive);
		throw error;
	}
	if (!hasArchive) {
		if (prior) {
			return incompleteReadableRestore(
				prior,
				archiveFile,
				`The incomplete restore's archive is unavailable: ${archiveFile}`,
				requestedLive,
			);
		}
		if (inspection?.state === "incomplete") {
			throw new Error(`The incomplete restore's archive is unavailable: ${archiveFile}`);
		}
		if (await pathExists(archiveArtifacts)) {
			throw new Error(`Cannot restore artifact sources without their archived transcript: ${archiveFile}`);
		}
		const sessionPath = requestedLive ?? originalPath;
		// A retry after completed cleanup keeps the original result: live artifacts are restored.
		return {
			sessionPath,
			archivePath: archiveFile,
			bytes: (await fs.stat(sessionPath)).size,
			artifactsRestored: await pathExists(sessionPath.slice(0, -SESSION_SUFFIX.length)),
			notRestored: [],
			unrestoredArtifacts: [],
		};
	}
	let archived: { sessionId: string; snapshot: SessionContentSnapshot; digest: string };
	try {
		archived = await fingerprintArchive(archiveFile);
	} catch (error) {
		if (prior) return incompleteReadableRestore(prior, archiveFile, error, requestedLive);
		throw error;
	}
	let lineage = prior ?? (await readPendingRestore(archived.sessionId, agentDir));
	if (
		lineage &&
		(lineage.record.archive !== path.relative(getArchivedSessionsDir(agentDir), archiveFile) ||
			lineage.record.archiveDigest !== archived.digest)
	) {
		return incompleteReadableRestore(lineage, archiveFile, "archive identity changed", requestedLive);
	}
	const locations = lineage ? await restoreLocations(lineage) : [originalPath];
	const requestedUnrecorded = requestedLive !== undefined && !locations.includes(requestedLive);
	if (requestedUnrecorded && (await readRestoreSessionId(requestedLive)) === archived.sessionId) {
		locations.push(requestedLive);
	}
	const sameSession: string[] = [];
	const verified: { file: string; snapshot: SessionContentSnapshot }[] = [];
	let snapshots: SessionContentSnapshot[];
	try {
		snapshots = lineage ? await restoreSnapshots(lineage) : [archived.snapshot];
	} catch (error) {
		if (lineage) return incompleteReadableRestore(lineage, archiveFile, error, requestedLive);
		throw error;
	}
	for (const file of locations) {
		const id = await readRestoreSessionId(file);
		if (id !== archived.sessionId) continue;
		sameSession.push(file);
		if (!lineage) {
			if (await archiveIsPrefixOfLive(archiveFile, file, archived.digest)) {
				verified.push({ file, snapshot: archived.snapshot });
			}
		} else {
			for (const snapshot of snapshots) {
				const actual = await fingerprintLive(file, snapshot.bytes);
				if (actual.sessionId === archived.sessionId && Bun.deepEquals(actual.snapshot, snapshot)) {
					verified.push({ file, snapshot });
					break;
				}
			}
		}
	}
	let sessionPath =
		requestedLive && sameSession.includes(requestedLive)
			? requestedLive
			: verified.length === 1
				? verified[0].file
				: (sameSession[0] ?? originalPath);
	if (sameSession.length === 0 && (await hasRestoreOccupant(originalPath))) {
		throw new ArchiveRestoreIdentityError(originalPath);
	}
	if (
		requestedLive &&
		(await readRestoreSessionId(requestedLive)) !== archived.sessionId &&
		(await hasRestoreOccupant(requestedLive))
	) {
		throw new ArchiveRestoreIdentityError(requestedLive);
	}
	const matched = verified.length === 1 && verified[0].file === sessionPath;
	let hasArtifacts = false;
	let artifactProbeError: unknown;
	try {
		hasArtifacts = await pathExists(archiveArtifacts);
	} catch (error) {
		artifactProbeError = error;
	}
	const expectedArtifacts =
		lineage?.record.artifactsExpected ??
		(hasArtifacts || artifactProbeError !== undefined || inspection?.state === "incomplete");
	const recordPending = async (force = false): Promise<void> => {
		if (lineage) {
			// Re-establish a killed link publisher's directory barrier before effects.
			await syncDirectory(path.dirname(lineage.pending.file));
			return;
		}
		if (!force && !expectedArtifacts && (sameSession.length === 0 || matched)) return;
		const key = sessionRestoreKey(archived.sessionId, agentDir);
		const file = pendingRestorePath(archived.sessionId, agentDir);
		try {
			await fs.mkdir(path.dirname(key), { recursive: true, mode: 0o700 });
			await syncDirectory(path.dirname(path.dirname(key)));
			await retireOrphanRestoreRecords(key, archived.sessionId);
			const restoreId = crypto.randomUUID();
			const recordsKey = sessionRestoreGenerationKey(key, restoreId);
			const record: PendingSessionRestore = {
				version: 3,
				restoreId,
				sessionId: archived.sessionId,
				archive: path.relative(getArchivedSessionsDir(agentDir), archiveFile),
				archiveDigest: archived.digest,
				initialPath: originalPath,
				artifactsExpected: expectedArtifacts,
				snapshot: archived.snapshot,
			};
			const pending = await saveRestoreRecord(file, JSON.stringify(record));
			lineage = { key, restoreId, recordsKey, record, pending, snapshot: archived.snapshot };
		} catch (cause) {
			throw new ArchiveRestoreStateError(file, cause);
		}
	};
	let bytes: number;
	if (sameSession.length === 0) {
		// A moved session with missing candidates must never recreate its old path.
		if (lineage && locations.length !== 1) {
			throw new Error(`No readable live candidate for moved incomplete restore: ${archiveFile}`);
		}
		sessionPath = originalPath;
		try {
			bytes = await inflateArchivedTranscript(archiveFile, sessionPath, async temp => {
				const inflated = await fingerprintLive(temp);
				if (inflated.sessionId !== archived.sessionId || inflated.digest !== archived.digest) {
					throw new Error(`Archive changed before transcript publication: ${archiveFile}`);
				}
				await recordPending();
			});
		} catch (error) {
			if (!isEexist(error)) throw error;
			const arrivingId = await readRestoreSessionId(sessionPath);
			if (arrivingId !== archived.sessionId) {
				if (await hasRestoreOccupant(sessionPath)) throw new ArchiveRestoreIdentityError(sessionPath);
				throw error;
			}
			// Never replace an arriving A either. Keep it readable, protected
			// and explicitly incomplete until the next verified recovery pass.
			await recordPending(true);
			return incompleteReadableRestore(
				lineage!,
				archiveFile,
				"the live destination appeared during transcript publication",
				sessionPath,
			);
		}
	} else {
		await recordPending();
		bytes = (await fs.stat(sessionPath)).size;
	}
	const liveArtifacts = sessionPath.slice(0, -SESSION_SUFFIX.length);
	if (sameSession.length > 0 && !matched) {
		return {
			sessionPath,
			archivePath: archiveFile,
			bytes,
			artifactsRestored: false,
			notRestored: [`the artifact tree at ${archiveArtifacts}: the live content has no unique verified snapshot`],
			unrestoredArtifacts: [archiveArtifacts],
		};
	}
	if (lineage && verified[0]) lineage.snapshot = verified[0].snapshot;
	if (lineage && requestedUnrecorded) await saveRestoreLocation(lineage, sessionPath);
	const notRestored: string[] = [];
	const unrestoredArtifacts: string[] = [];
	let artifactsRestored = false;
	const key = lineage?.key ?? sessionRestoreKey(archived.sessionId, agentDir);
	const context: RestoreContext = {
		artifacts: liveArtifacts,
		recordPath: key,
		artifactRoots: [...new Set([sessionPath, ...locations])].map(file => file.slice(0, -SESSION_SUFFIX.length)),
	};
	try {
		if (lineage) await adoptPathRestoreRecords(lineage, context, locations);
		if (lineage) await recoverDirectoryModes(context);
		if (artifactProbeError) throw artifactProbeError;
		if (expectedArtifacts && !hasArtifacts) {
			throw new Error(`The incomplete restore's artifact source is unavailable: ${archiveArtifacts}`);
		}
		if (hasArtifacts) {
			// Retain moved live trees, including collisions, just as moveTo does.
			// Recover stages before copying so private staging names never become artifacts.
			for (const name of await fs.readdir(path.dirname(key))) {
				if (!name.startsWith(`${path.basename(key)}.restore-stage-`) || !name.endsWith(".json")) continue;
				const saved = await readDirectoryRecovery(context, path.join(path.dirname(key), name));
				await recoverDirectoryStage(context, path.resolve(liveArtifacts, saved.record.directory));
			}
			for (const oldPath of locations) {
				if (oldPath === sessionPath) continue;
				const occupant = await readRestoreSessionId(oldPath);
				if (occupant !== undefined && occupant !== archived.sessionId) {
					throw new ArchiveRestoreIdentityError(oldPath);
				}
				const oldArtifacts = oldPath.slice(0, -SESSION_SUFFIX.length);
				if (await pathExists(oldArtifacts)) {
					await relocateArtifactsDirectory(oldArtifacts, liveArtifacts);
					if (await pathExists(oldArtifacts)) {
						throw new Error(`Moved live artifacts remain unresolved at ${oldArtifacts}`);
					}
				}
			}
			await copyTreeDereferenced(archiveArtifacts, liveArtifacts, context);
			artifactsRestored = true;
			if (hasRestoreRecord(await fs.readdir(path.dirname(key)), key, path.basename(lineage!.pending.file))) {
				throw new Error("Directory recovery records remain; the archive is retained for recovery");
			}
		} else {
			artifactsRestored = await pathExists(liveArtifacts);
		}
	} catch (error) {
		artifactsRestored = false;
		notRestored.push(
			`the artifact tree (subagent transcripts, tool output) at ${archiveArtifacts}: ${errorMessage(error)}`,
		);
		try {
			await listUnrestoredArtifacts(archiveArtifacts, liveArtifacts, unrestoredArtifacts);
		} catch (listingError) {
			notRestored.push(`the list of unrestored artifacts: ${errorMessage(listingError)}`);
		}
		if (unrestoredArtifacts.length === 0) unrestoredArtifacts.push(archiveArtifacts);
	}
	if (notRestored.length === 0) {
		let stillVerified = false;
		try {
			const source = await fingerprintArchive(archiveFile);
			if (source.digest === archived.digest) {
				if (lineage) {
					for (const snapshot of await restoreSnapshots(lineage)) {
						const current = await fingerprintLive(sessionPath, snapshot.bytes);
						if (current.sessionId === archived.sessionId && Bun.deepEquals(current.snapshot, snapshot)) {
							stillVerified = true;
							break;
						}
					}
				} else {
					stillVerified = await archiveIsPrefixOfLive(archiveFile, sessionPath, archived.digest);
				}
			}
		} catch {
			// Uncertainty keeps the readable transcript and every source.
		}
		if (!stillVerified) {
			await recordPending(true);
			return incompleteReadableRestore(lineage!, archiveFile, "completion snapshot cannot be verified", sessionPath);
		}
	}
	if (notRestored.length === 0 && (artifactsRestored || !hasArtifacts)) {
		// Retain the by-id locations until source cleanup finishes. The durable
		// completion marker distinguishes a killed cleanup from unfinished copying.
		if (lineage) {
			const complete = `${lineage.recordsKey}.restore-complete.json`;
			const completion = {
				version: 1,
				sessionId: lineage.record.sessionId,
				restoreId: lineage.restoreId,
				sessionPath,
				archiveDigest: archived.digest,
			};
			try {
				await saveRestoreRecord(complete, JSON.stringify(completion));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const saved = await readRestoreRecord(complete);
				if (!Bun.deepEquals(saved.record, completion)) throw error;
				await syncDirectory(path.dirname(complete));
			}
		}
		if (hasArtifacts) {
			await makeArchivedDirectoriesRemovable(archiveArtifacts);
			await fs.rm(archiveArtifacts, { recursive: true, force: true });
		}
		await fs.rm(archiveFile, { force: true });
		if (lineage) await removeCompletedRestoreRecords(lineage);
		lineage = undefined;
	}
	return {
		sessionPath,
		archivePath: archiveFile,
		bytes,
		artifactsRestored,
		notRestored,
		unrestoredArtifacts,
		lineage,
	};
}

export class ArchiveRestoreIdentityError extends Error {
	constructor(file: string) {
		super(`Refusing to restore over a different session file (identity conflict): ${file}`);
		this.name = "ArchiveRestoreIdentityError";
	}
}

async function removeCompletedRestoreRecords(lineage: ArchiveRestoreLineage): Promise<void> {
	const names = await fs.readdir(path.dirname(lineage.key));
	if (hasRestoreRecord(names, lineage.key, path.basename(lineage.pending.file))) {
		throw new Error(`Unresolved directory recovery must retain pending intent: ${lineage.key}`);
	}
	await removeRestoreRecord(lineage.pending.file, lineage.pending.identity);
	await retireOrphanRestoreRecords(lineage.key, lineage.record.sessionId);
}

async function listUnrestoredArtifacts(source: string, destination: string, missing: string[]): Promise<void> {
	const stat = await statIfPresent(source);
	if (!stat) return;
	const live = await fs.lstat(destination).catch(error => {
		if (isEnoent(error) || isEnotdir(error)) return undefined;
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
export async function restoreArchivedSession(
	archiveFile: string,
	agentDir?: string,
	requestedLive?: string,
): Promise<RestoredSession> {
	const dir = agentDir ?? getAgentDir();
	try {
		return await withGcLock(dir, () => restoreArchivedSessionLocked(archiveFile, dir, requestedLive), {
			waitMs: 30_000,
		});
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("GC already running")) {
			throw new Error(
				`Cannot finish restoring the transcript or artifacts from "${archiveFile}": storage maintenance is holding ${path.join(dir, "gc.lock")}. Retry once it finishes with \`${archiveRestoreCommand(archiveFile)}\`.`,
				{ cause: error },
			);
		}
		throw error;
	}
}
