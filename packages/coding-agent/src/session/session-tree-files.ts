/**
 * The files of a session's tree that a session storage with a blob tier keeps beside the transcript.
 *
 * A session's tree is its artifacts directory, the session file without `.jsonl` (`<stem>/`): spilled tool output,
 * subagent outputs and their JSON sidecars, its subagents' transcripts, handoff documents, patches, drafts and any
 * other file omp or a tool writes there. Under file storage it shares the transcript's disk. Under SQL storage the
 * transcript lives in the database and the tree on whatever disk the process has, and a pod's disk goes with the pod.
 * So when the storage's blob tier keeps files:
 *
 * - The tier reconciles the tree with the store: it lists the tree on disk ({@link listSessionTree}), and stores each
 *   new or changed file as a blob referenced from its own path, and drops the reference of each file it saw on disk
 *   that is gone. It starts when the session is held for writing, claimed, written or drained in the process, then
 *   runs every 30 seconds until the session's last holder lets it go, and at every drain (a flush, a close). No
 *   writer has to name its files, so a process killed loses at most the files its trees got in the last 30 seconds
 *   before it (plus the time a reconcile takes), never a transcript line. It decides each file by the tree's sync record
 *   ({@link readSyncRecord}), so it brings a copy another machine left behind up to the store and never undoes a change
 *   made here ({@link writeStoredFiles}).
 * - A session opened where its tree is not on disk (a new pod, a session moved off another machine) gets back the
 *   files the tier keeps before anything allocates an artifact id or reads one ({@link restoreSessionTreeFiles}).
 * - `omp gc --blobs` keeps a tree file's reference while a transcript whose tree holds it is stored
 *   ({@link sessionTreeFileOwners}).
 *
 * Which files ({@link isKeptSessionTreeFile}): every regular file of the tree except transcripts (`*.jsonl`, which
 * the storage keeps as rows already), dotfiles (omp's lock and staging files), temporary files (`*.tmp`,
 * `*.tmp-<uuid>`), and the session's `local/` scratch, except the spill files directly in it (`local/<digits>.log`).
 * A symbolic link is never followed. The rule holds for this release's spill layout (`<stem>/<id>.<tool>.log`) and
 * for upstream's, where spills moved to the session's `local://` root (`<stem>/local/<id>.log`, can1357/oh-my-pi
 * b2795320363). Another program that stores a tree for omp to restore (theorem-labs/agent-infra's
 * `theorem-session launch --move`) uses the same rule.
 */
import type { Dirent } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { isEexist, isEnoent, isEnotdir, isEnotempty, logger, Snowflake, toError } from "@oh-my-pi/pi-utils";
import { placeFileWithoutReplacing } from "../utils/atomic-file";
import type { SessionBlobTier } from "./blob-store";
import { sessionLeaseRoot } from "./session-storage";

/** A file still being written: `writeArtifact`'s `<name>.tmp-<uuid>`, and `<name>.<pid>.<uuid>.tmp`. */
const TEMPORARY = /\.tmp(?:-[0-9a-f-]{36})?$/;
/** A spill file in the session's `local://` root, where upstream writes them. */
const LOCAL_SPILL = /^\d+\.log$/;
const JSONL = ".jsonl";
/** A restore's staging set beside its tree: `<tree>.restoring-<id>`. */
const STAGING = ".restoring-";
const SCRATCH = "local";

/**
 * Whether `rel`, a path relative to a session's tree (`/` or the platform separator between its parts), names a file
 * the tier keeps: see the module's comment for the rule.
 */
export function isKeptSessionTreeFile(rel: string): boolean {
	const parts = rel.split(/[\\/]/);
	const name = parts[parts.length - 1] ?? "";
	if (parts.some(part => part === "" || part === "." || part === ".." || part.startsWith("."))) return false;
	if (name.endsWith(JSONL) || TEMPORARY.test(name)) return false;
	return parts[0] !== SCRATCH || (parts.length === 2 && LOCAL_SPILL.test(name));
}

/**
 * The transcripts whose trees hold `file` as a file the tier keeps: `<dir>.jsonl` for each directory above `file`
 * under which the rule keeps it. gc keeps a reference at `file` while `file` or one of them is stored; a path the rule
 * keeps under none (a transcript, a parted blob's key) has none.
 */
export function sessionTreeFileOwners(file: string): string[] {
	const owners: string[] = [];
	for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
		if (isKeptSessionTreeFile(path.relative(dir, file))) owners.push(`${dir}${JSONL}`);
	}
	return owners;
}

/**
 * The version the store keeps of each file of a tree, from its reference rows: the hash a path's one reference names,
 * or `null` for a path with several, which name no one version of it.
 */
export function storedTreeFiles(rows: Iterable<{ path: string; sha256: string }>): Map<string, string | null> {
	const stored = new Map<string, string | null>();
	for (const { path: file, sha256 } of rows) stored.set(file, stored.has(file) ? null : sha256);
	return stored;
}

/**
 * The session transcript whose tree a write of the transcript `file` reconciles: the session the outermost
 * session-stem part of its path names (a subagent's transcript lies in its parent's tree), else `file` itself.
 * `undefined` for a path that is no transcript. The answer is a string of its own: a slice of a subagent's path would
 * keep that whole path alive in the tier's keys for as long as its parent session stays open.
 */
export function sessionTreeRoot(file: string): string | undefined {
	if (!file.endsWith(JSONL)) return undefined;
	const root = sessionLeaseRoot(file);
	return root ? Buffer.from(`${root.stem}${JSONL}`).toString() : path.resolve(file);
}

/** A file of a session tree on disk, as {@link listSessionTree} found it. */
export interface SessionTreeFileStat {
	size: number;
	mtimeMs: number;
}

/**
 * The files of the tree `dir` the rule keeps, by absolute path, with their size and modification time. Follows no
 * symbolic link, and enters no directory of the scratch, whose spill files lie directly in it. A tree not on disk
 * lists nothing; a directory that vanishes during the walk lists nothing of it.
 */
export async function listSessionTree(dir: string): Promise<Map<string, SessionTreeFileStat>> {
	const found = new Map<string, SessionTreeFileStat>();
	const walk = async (at: string, rel: string): Promise<void> => {
		let entries: Dirent[];
		try {
			entries = await fsp.readdir(at, { withFileTypes: true });
		} catch (error) {
			if (isEnoent(error) || isEnotdir(error)) return;
			throw error;
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
			const child = path.join(at, entry.name);
			if (entry.isDirectory()) {
				if (rel !== SCRATCH) await walk(child, childRel);
			} else if (entry.isFile() && isKeptSessionTreeFile(childRel)) {
				try {
					const info = await fsp.lstat(child);
					if (info.isFile()) found.set(child, { size: info.size, mtimeMs: info.mtimeMs });
				} catch (error) {
					if (!isEnoent(error)) throw error;
				}
			}
		}
	};
	await walk(dir, "");
	return found;
}

/** The restores in flight, by tree, so two opens of one session read the tier once; each leaves when it settles. */
const restoring = new Map<string, Promise<void>>();

/**
 * When `sessionFile`, a session's own transcript (not a subagent's, whose files are its parent's: see
 * {@link sessionTreeRoot}), opens where its tree is not on disk (a new pod, a session moved off another machine):
 * write the tree the tier keeps, each file checked against the SHA-256 its reference names, staged beside the tree
 * and moved into place in one rename; a staging set a killed restore left there is removed first. A tree on disk is
 * left as it is and costs no read of the tier. A file whose stored bytes do not hash to its reference, that the tier
 * holds no blob for, or that the disk refuses, is warned about and left out. Rejects when the tier fails or the tree
 * cannot be put in place, leaving no tree, so the next open tries again.
 */
export async function restoreSessionTreeFiles(sessionFile: string, tier: SessionBlobTier | undefined): Promise<void> {
	const files = tier?.files;
	if (!tier || !files || sessionTreeRoot(sessionFile) !== path.resolve(sessionFile)) return;
	const dir = path.resolve(sessionFile).slice(0, -JSONL.length);
	let restore = restoring.get(dir);
	if (!restore) {
		restore = (async () => {
			try {
				if (!(await onDisk(dir))) await restoreTree(dir, tier, await files.call(tier, dir));
			} finally {
				restoring.delete(dir);
			}
		})();
		restoring.set(dir, restore);
	}
	await restore;
}

/** Write the tree `dir` from `rows`, the tier's references of its files (see {@link SessionBlobTier.files}). */
async function restoreTree(
	dir: string,
	tier: SessionBlobTier,
	rows: ReadonlyArray<{ path: string; sha256: string }>,
): Promise<void> {
	const prefix = `${dir}${path.sep}`;
	const wanted = new Map<string, string[]>();
	for (const [file, hash] of storedTreeFiles(rows)) {
		if (hash === null) {
			logger.warn("A session file the session database references twice is not restored", { file });
			continue;
		}
		wanted.set(hash, [...(wanted.get(hash) ?? []), file]);
	}
	if (wanted.size === 0) return;
	await removeStaleStaging(dir);
	const staging = `${dir}${STAGING}${Snowflake.next()}`;
	const restored = new Map<string, string>();
	try {
		await tier.read([...wanted.keys()], async (hash, data) => {
			const files = wanted.get(hash) ?? [];
			wanted.delete(hash);
			if (new Bun.SHA256().update(data).digest("hex") !== hash) {
				logger.warn("A session file's bytes in the session database do not hash to its reference; left out", {
					files,
					hash,
				});
				return;
			}
			for (const file of files) {
				const at = path.join(staging, file.slice(prefix.length));
				try {
					await fsp.mkdir(path.dirname(at), { recursive: true });
					await fsp.writeFile(at, data, { flag: "wx" });
					restored.set(file, hash);
				} catch (error) {
					logger.warn("A session file the disk refuses is left out of its restored tree", {
						file,
						error: toError(error).message,
					});
				}
			}
		});
		if (wanted.size > 0) {
			logger.warn("Session files the session database references and holds no blob for are left out", {
				files: [...wanted.values()].flat(),
			});
		}
		if (restored.size > 0) {
			await placeTree(staging, dir);
			await writeSyncRecord(dir, restored);
		}
	} finally {
		await fsp.rm(staging, { recursive: true, force: true });
	}
	if (restored.size > 0) {
		logger.info("Restored a session's files from the session database", { dir, files: restored.size });
	}
}

/**
 * Write the stored version of each file of `wanted` (files by the hash of the bytes the store keeps for them) in the
 * tree `dir`, each checked against its hash, staged beside it and renamed into place. A file is written only while
 * it is as the caller found it (`expected`: its size and modification time, or `null` for a file that was missing),
 * so a change made meanwhile is never overwritten, and only where every folder between `dir` and it is a real folder,
 * not a link. Answers the files written.
 */
export async function writeStoredFiles(
	dir: string,
	wanted: ReadonlyMap<string, readonly string[]>,
	read: SessionBlobTier["read"],
	expected: ReadonlyMap<string, SessionTreeFileStat | null>,
): Promise<string[]> {
	const written: string[] = [];
	await read([...wanted.keys()], async (hash, data) => {
		const files = wanted.get(hash) ?? [];
		if (new Bun.SHA256().update(data).digest("hex") !== hash) {
			logger.warn("A session file's bytes in the session database do not hash to its reference; left out", {
				files,
				hash,
			});
			return;
		}
		for (const file of files) {
			const staged = path.join(path.dirname(file), `.${path.basename(file)}.${Snowflake.next()}.tmp`);
			try {
				if (!(await realFoldersTo(dir, file))) continue;
				const found = await fsp.lstat(file).catch(error => {
					if (isEnoent(error)) return undefined;
					throw error;
				});
				const was = expected.get(file);
				const unchanged = found
					? found.isFile() && was != null && found.size === was.size && found.mtimeMs === was.mtimeMs
					: was === null;
				if (!unchanged) continue;
				await fsp.writeFile(staged, data, { flag: "wx" });
				await fsp.rename(staged, file);
				written.push(file);
			} catch (error) {
				logger.warn("A session file the disk refuses is left as it is", { file, error: toError(error).message });
			} finally {
				await fsp.rm(staged, { force: true });
			}
		}
	});
	return written;
}

/**
 * Whether every folder from the tree `dir` down to `file`'s folder is a real folder (no link), making the missing
 * ones; a part that is a link or a file answers false.
 */
async function realFoldersTo(dir: string, file: string): Promise<boolean> {
	let at = dir;
	for (const part of path.relative(dir, path.dirname(file)).split(path.sep).filter(Boolean)) {
		at = path.join(at, part);
		const found = await fsp.lstat(at).catch(error => {
			if (isEnoent(error)) return undefined;
			throw error;
		});
		if (!found) await fsp.mkdir(at).catch(error => (isEexist(error) ? undefined : Promise.reject(error)));
		else if (!found.isDirectory()) return false;
	}
	return true;
}

/**
 * The tree's sync record: a dotfile in the tree, never itself a kept file, holding for each file the hash of the
 * bytes this machine last stored or restored for it. It tells this machine's own changes from the store's: a file
 * whose bytes still match the record and the store has a newer version is brought up to the store; a file that
 * differs from the record was changed here and is stored; a missing file the record names was deleted here.
 */
const SYNC_RECORD = ".omp-tree-sync.json";

/** The tree `dir`'s sync record, by absolute path; empty when there is none or it cannot be read as one. */
export async function readSyncRecord(dir: string): Promise<Map<string, string>> {
	const record = new Map<string, string>();
	let parsed: unknown;
	try {
		parsed = JSON.parse(await fsp.readFile(path.join(dir, SYNC_RECORD), "utf8"));
	} catch (error) {
		if (!isEnoent(error) && !isEnotdir(error) && !(error instanceof SyntaxError)) throw error;
		return record;
	}
	const files = (parsed as { files?: unknown } | null)?.files;
	if (!files || typeof files !== "object") return record;
	for (const [rel, hash] of Object.entries(files)) {
		if (typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) && isKeptSessionTreeFile(rel)) {
			record.set(path.join(dir, ...rel.split("/")), hash);
		}
	}
	return record;
}

/** Write the tree `dir`'s sync record from `record` (files by absolute path), whole or not at all. */
export async function writeSyncRecord(dir: string, record: ReadonlyMap<string, string>): Promise<void> {
	const files = Object.fromEntries(
		[...record]
			.map(([file, hash]) => [path.relative(dir, file).split(path.sep).join("/"), hash] as const)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
	);
	const staged = path.join(dir, `${SYNC_RECORD}.${Snowflake.next()}.tmp`);
	try {
		await fsp.writeFile(staged, `${JSON.stringify({ v: 1, files })}\n`, { flag: "wx" });
		await fsp.rename(staged, path.join(dir, SYNC_RECORD));
	} catch (error) {
		if (!isEnoent(error)) throw error;
	} finally {
		await fsp.rm(staged, { force: true });
	}
}

/**
 * Move the tree staged at `staging` to `dir` in one rename. Where `dir` appeared meanwhile (a writer of the session
 * got there first), each staged file `dir` lacks is placed, never replacing one.
 */
async function placeTree(staging: string, dir: string): Promise<void> {
	try {
		await fsp.rename(staging, dir);
		return;
	} catch (error) {
		if (!isEexist(error) && !isEnotempty(error)) throw error;
	}
	for (const entry of await fsp.readdir(staging, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const from = path.join(entry.parentPath, entry.name);
		const to = path.join(dir, path.relative(staging, from));
		await fsp.mkdir(path.dirname(to), { recursive: true });
		try {
			await placeFileWithoutReplacing(from, to);
		} catch (error) {
			if (!isEexist(error)) throw error;
		}
	}
}

/** A staging set older than this is one a killed restore left: a live restore's is far younger. */
const STALE_STAGING_MS = 10 * 60_000;

/**
 * Remove the staging sets of `dir`'s restores that a killed process left beside it (`<dir>.restoring-<id>`, untouched
 * for {@link STALE_STAGING_MS}); a younger one may be another process's restore in progress.
 */
async function removeStaleStaging(dir: string): Promise<void> {
	const name = `${path.basename(dir)}${STAGING}`;
	let siblings: string[];
	try {
		siblings = await fsp.readdir(path.dirname(dir));
	} catch (error) {
		if (isEnoent(error) || isEnotdir(error)) return;
		throw error;
	}
	for (const sibling of siblings) {
		if (!sibling.startsWith(name)) continue;
		const staging = path.join(path.dirname(dir), sibling);
		const info = await fsp.lstat(staging).catch(() => undefined);
		if (info && Date.now() - info.mtimeMs > STALE_STAGING_MS) await fsp.rm(staging, { recursive: true, force: true });
	}
}

/** Whether something is at `file`; a path through a missing directory or a file is nothing there. */
async function onDisk(file: string): Promise<boolean> {
	try {
		await fsp.lstat(file);
		return true;
	} catch (error) {
		if (isEnoent(error) || isEnotdir(error)) return false;
		throw error;
	}
}
