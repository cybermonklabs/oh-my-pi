/**
 * Staging copies, published copies, current-copy records, pending links and retirement records in the
 * marketplace cache. The marketplace manager changes them under its cache lock: `stagePluginCache`
 * prepares a copy before the lock, and its `publish()` runs under it. The marketplace index does not
 * export this module.
 *
 * Format. A key is `<cache>/<marketplace>___<plugin>___<version>`. This omp publishes each copy as the
 * key, `@_` and five hex digits, and never changes it after that. The key's current-copy record (see
 * currentCopyRecordPath) names the current copy, and one rename of a regular file replaces it, which every
 * supported system does in one step: that rename is the publication. The key itself is made once, as a
 * link (a junction on Windows) to the first copy, and then stays as it is until nothing names it; or it is
 * an older omp's plain directory, which stays. Registries and runtime links name the key, and readers read
 * the copy the record names (see resolvePluginDirectory), so a reinstall switches every scope at once and
 * never replaces, moves or removes a name a reader may be resolving. An older omp, which knows no record,
 * keeps reading the key's first copy or plain directory, which stays loadable.
 *
 * Every other name derived from a key has a fixed length, `.<kind>-<hash>` or `.<kind>-<hash>-<generation>`,
 * where the hash is cacheKeyHash of the key's name and the generation is the five hex digits of the copy the
 * entry belongs to:
 *   - `.stage-<hash>-<generation>`: a copy being prepared, with `….lock`, the lease its install holds;
 *   - `.current-<hash>`: the current-copy record, and `.current-<hash>-<generation>`, the record a
 *     publication writes and then renames over it;
 *   - `.link-<hash>-<generation>`: a link to a copy, renamed to the key when the key is missing;
 *   - `.trash-<hash>-<generation>`: a copy queued for deletion outside the lock;
 *   - `.retire-<hash>`: a file naming a key that a registry write may leave unreferenced.
 * So every key of at most 248 bytes, the longest release 1 accepted, fits every name, and
 * collectCacheKeys recovers the key of an entry from its link target or its content.
 *
 * Provenance. Only a copy with this omp's suffix is ever deleted automatically, never while a known
 * registry or runtime link names it, never while the key links to it, and never for
 * {@link REPLACED_COPY_GRACE_MS} after it stopped being current. Other copies stay: the fork's release 1
 * published same-version reinstall copies as the key, `@` and six letters or digits (from mkdtemp), the
 * upstream link-swap change as the key, `@` and six hex digits, and both named them directly in
 * registries and runtime links. A project missing from the index may still name any of these, and nothing
 * can show that it stopped. The cost is disk space.
 */
import type * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
	type FileLockHandle,
	hasFsCode,
	isDeveloperPluginStateInTestRunner,
	isEnoent,
	renameWithRetries,
	tryAcquireFileLock,
} from "@oh-my-pi/pi-utils";
import { runBunCli } from "../bun-cli";
import { linkPluginDirectory, readPluginDirectoryLink } from "../directory-link";

import {
	assertCacheKeyFits,
	cacheKeyHash,
	cacheKeyIsPublished,
	currentCopyRecordPath,
	DEPENDENCY_INSTALL_ARGS,
	getCachedPluginPath,
	getPublishedCacheVersion,
	isCacheKeyName,
	readCurrentCopyRecord,
	readDeclaredDependencies,
} from "./cache";
import { GENERATION_SUFFIX_RE, OWN_GENERATION_SUFFIX_RE } from "./cache-format";

/** An auxiliary entry: its kind, its key's hash and, for the kinds one publication owns, its generation. */
const AUXILIARY_NAME_RE = /^\.(stage|link|current|trash|retire)-([0-9a-f]{16})(?:-([0-9a-f]{5}))?(\.lock)?$/;
/**
 * How long a copy stays after it stops being current, replaced by a reinstall or retired with its key: a
 * running session that read the plugin from it imports its files lazily, as late as this after the switch.
 */
const REPLACED_COPY_GRACE_MS = 24 * 60 * 60 * 1000;
/** The suffix of a staging lease's lock file on Unix; Windows names a mutex instead and leaves no file. */
const LEASE_FILE_SUFFIX = ".lock";

/** The names derived from `key`, beside it in its cache directory. */
function cacheNames(key: string) {
	const dir = path.dirname(key);
	const hash = cacheKeyHash(path.basename(key));
	const record = currentCopyRecordPath(dir, path.basename(key));
	return {
		hash,
		record,
		pendingRecord: (generation: string) => `${record}-${generation}`,
		staging: (generation: string) => path.join(dir, `.stage-${hash}-${generation}`),
		pending: (generation: string) => path.join(dir, `.link-${hash}-${generation}`),
		trash: (generation: string) => path.join(dir, `.trash-${hash}-${generation}`),
		retirement: path.join(dir, `.retire-${hash}`),
	};
}

/** Five random hex digits: the generation of a copy, of its staging directory and of its pending entries. */
function generationId(): string {
	return crypto.getRandomValues(new Uint8Array(3)).toHex().slice(0, 5);
}

/** What a link in the cache should store: the target's name, or its full path for a Windows junction. */
function linkTarget(copy: string): string {
	return process.platform === "win32" ? copy : path.basename(copy);
}

/** The key a copy in `dir` belongs to: the copy's path without its suffix. */
function keyOfCopy(dir: string, copy: string): string | undefined {
	if (path.dirname(copy) !== dir) return undefined;
	const name = path.basename(copy);
	const suffix = GENERATION_SUFFIX_RE.exec(name)?.[0];
	if (!suffix) return undefined;
	const key = name.slice(0, -suffix.length);
	return isCacheKeyName(key) ? path.join(dir, key) : undefined;
}

async function readCacheDirectory(cacheDir: string): Promise<nodeFs.Dirent[]> {
	try {
		return await fs.readdir(cacheDir, { withFileTypes: true });
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

/** The first line of a retirement or current-copy record; none when it is missing. */
async function readRecordKey(file: string): Promise<string> {
	try {
		return (await fs.readFile(file, "utf8")).split("\n", 1)[0];
	} catch (error) {
		if (isEnoent(error)) return "";
		throw error;
	}
}

/** Write a new record and flush it to disk before anything that depends on it. */
async function writeNewRecord(file: string, lines: readonly string[]): Promise<void> {
	const handle = await fs.open(file, "wx");
	try {
		await handle.writeFile(`${lines.join("\n")}\n`);
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export interface CacheEntry {
	kind: "key" | "generation" | "pending" | "record" | "retirement";
	path: string;
	/** A copy's suffix: `@_` and five hex digits, or an older omp's `@` and six letters or digits. */
	generation?: string;
	/** A pending link's target, resolved. */
	target?: string;
}

/**
 * Each key in `cacheDir` and the entries an interrupted operation on it can leave. An auxiliary entry's key
 * comes from its link target or its content, and counts only when its hash matches. Staging, leases,
 * pending records and trash are left to sweepCacheDirectory.
 */
export async function collectCacheKeys(cacheDir: string): Promise<Map<string, CacheEntry[]>> {
	const dir = path.resolve(cacheDir);
	const keys = new Map<string, CacheEntry[]>();
	const add = (key: string, entry: CacheEntry) => {
		const entries = keys.get(key);
		if (entries) entries.push(entry);
		else keys.set(key, [entry]);
	};
	for (const dirent of await readCacheDirectory(dir)) {
		const file = path.join(dir, dirent.name);
		const auxiliary = AUXILIARY_NAME_RE.exec(dirent.name);
		if (!auxiliary) {
			if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
			const generation = GENERATION_SUFFIX_RE.exec(dirent.name)?.[0];
			const key = generation ? dirent.name.slice(0, -generation.length) : dirent.name;
			if (isCacheKeyName(key))
				add(path.join(dir, key), { kind: generation ? "generation" : "key", path: file, generation });
			continue;
		}
		const [, kind, hash, publication, lease] = auxiliary;
		if (lease) continue;
		const ofHash = (key: string | undefined) => (key && cacheNames(key).hash === hash ? key : undefined);
		if (kind === "link" && publication && dirent.isSymbolicLink()) {
			const target = await readPluginDirectoryLink(file);
			const key = typeof target === "string" ? ofHash(keyOfCopy(dir, target)) : undefined;
			if (key && typeof target === "string") add(key, { kind: "pending", path: file, target });
		} else if ((kind === "retire" || kind === "current") && !publication && dirent.isFile()) {
			const keyName = await readRecordKey(file);
			const key = isCacheKeyName(keyName) ? ofHash(path.join(dir, keyName)) : undefined;
			if (key) add(key, { kind: kind === "retire" ? "retirement" : "record", path: file });
		}
	}
	return keys;
}

/**
 * Queue earlier operations' trash for deletion, whatever its key; remove the records a publication
 * stopped before renaming, and the staging directories and lease files no install holds. Only call it
 * under the cache lock, which every publication holds. Staging that older omps left (release 1's
 * `.<key>` and six letters or digits) stays: they took no lease, so nothing shows that their install
 * stopped, and a directory's modification time does not follow the files written inside it.
 */
export async function sweepCacheDirectory(cacheDir: string, trash: Set<string>): Promise<void> {
	const dir = path.resolve(cacheDir);
	const staging = new Set<string>();
	for (const dirent of await readCacheDirectory(dir)) {
		const auxiliary = AUXILIARY_NAME_RE.exec(dirent.name);
		if (!auxiliary) continue;
		const file = path.join(dir, dirent.name);
		const [, kind, hash, generation, lease] = auxiliary;
		if (!generation) continue;
		if (kind === "trash" && !lease && dirent.isDirectory()) trash.add(file);
		else if (kind === "current" && !lease && dirent.isFile()) await fs.rm(file, { force: true });
		else if (kind === "stage" && (lease ? dirent.isFile() : dirent.isDirectory())) {
			staging.add(path.join(dir, `.stage-${hash}-${generation}`));
		}
	}
	await removeUnheldStaging(staging);
}

/** Record which keys a registry write may leave unreferenced. */
export async function recordCacheRetirement(cachePrefix: string, keys: ReadonlySet<string>): Promise<string[]> {
	const records = [];
	for (const key of keys) {
		if (getPublishedCacheVersion(cachePrefix, key) === undefined) continue;
		const file = cacheNames(key).retirement;
		// A `bun test` process never writes the developer's plugin state (see isDeveloperPluginStateInTestRunner).
		if (isDeveloperPluginStateInTestRunner(file)) continue;
		try {
			await writeNewRecord(file, [path.basename(key)]);
		} catch (error) {
			if (!hasFsCode(error, "EEXIST")) throw error;
		}
		records.push(file);
	}
	return records;
}

/** What the known registries and runtime links say about a key. */
export interface CacheKeyReferences {
	/** Whether a known registry names the key or a copy of it. */
	registered: boolean;
	/** Whether a known registry or runtime link names `file`, in any spelling. */
	protects(file: string): boolean;
}

/**
 * Start the grace period of one of this omp's copies: its modification time records when it stopped
 * being current. A missing copy needs none.
 */
async function startGracePeriod(copy: string): Promise<void> {
	if (!OWN_GENERATION_SUFFIX_RE.test(GENERATION_SUFFIX_RE.exec(copy)?.[0] ?? "")) return;
	const now = new Date();
	await fs.utimes(copy, now, now).catch(error => {
		if (!isEnoent(error)) throw error;
	});
}

/**
 * Make the key a link to `target` through the pending link `stagedLink`. Only for a key that is missing or
 * a link to a missing copy, which no reader can load, as Windows cannot rename over a junction.
 */
async function publishCacheLink(target: string, stagedLink: string, key: string): Promise<void> {
	await linkPluginDirectory(linkTarget(target), stagedLink);
	if (process.platform === "win32" && (await readPluginDirectoryLink(key))) await fs.unlink(key);
	await renameWithRetries(stagedLink, key);
}

/**
 * Repair the key from its durable records, then queue the copies nothing needs for deletion outside the
 * lock. `repair` runs for a registered key; `reclaim` for a key no known registry or runtime link names,
 * once a retirement record says a registry write left it. Returns false while a reclaim must run again:
 * a known runtime link still names one of the key's entries, or a copy waits out its grace period.
 *
 * Only a copy with this omp's suffix ever goes, and never one a known registry or runtime link names, the
 * key links to, or the current-copy record names while the key stays, nor one that stopped being current
 * less than {@link REPLACED_COPY_GRACE_MS} ago (its directory's modification time records when), for
 * running sessions that still import from it. A reclaim retires the key itself unless a runtime link names
 * it or it is an older omp's plain directory: it starts the grace period of the copies a reader may have
 * pinned (the key's link target and the current copy), removes the key's link, then its record.
 */
export async function repairCachedPlugin(
	key: string,
	entries: readonly CacheEntry[],
	references: CacheKeyReferences,
	mode: "repair" | "reclaim",
	trash: Set<string>,
): Promise<boolean> {
	const names = cacheNames(key);
	const dir = path.dirname(key);
	const generations = new Set(entries.filter(entry => entry.kind === "generation").map(entry => entry.path));
	const record = await readCurrentCopyRecord(dir, path.basename(key));
	let live = await readPluginDirectoryLink(key);
	if (mode === "repair" && references.registered && !(await cacheKeyIsPublished(key))) {
		// The key is missing, or links to a missing copy: link it to the copy a stopped first publication
		// staged a link to, else to the current copy.
		const pending = entries.filter(
			entry => entry.kind === "pending" && entry.target && generations.has(entry.target),
		);
		if (pending.length === 1 && pending[0].target) {
			if (process.platform === "win32" && live) await fs.unlink(key);
			await renameWithRetries(pending[0].path, key);
			live = pending[0].target;
		} else if (record && generations.has(record.current)) {
			await publishCacheLink(record.current, names.pending(generationId()), key);
			live = record.current;
		}
	}
	// A missing key keeps nothing: a runtime link that names it loads nothing already. An older omp's plain
	// directory stays as the key, since a registry this omp cannot see may name it, but its record goes, so
	// its copies wait out their grace period like any other.
	const keepsRecord = mode === "repair" || (live !== undefined && references.protects(key));
	if (!keepsRecord) {
		for (const copy of new Set([live, record?.current])) if (typeof copy === "string") await startGracePeriod(copy);
		if (typeof live === "string") await fs.unlink(key);
		await fs.rm(names.record, { force: true });
	}
	const graceCutoff = Date.now() - REPLACED_COPY_GRACE_MS;
	// Whether a later reclaim must finish this one: an entry stays that a known runtime link names (the key is
	// one of the entries when present), or a copy waits out its grace period.
	let held = false;
	for (const entry of entries) {
		if (references.protects(entry.path)) {
			held = true;
			continue;
		}
		if (entry.kind === "pending") {
			await fs.rm(entry.path, { force: true });
			continue;
		}
		const generation = entry.generation ?? "";
		if (entry.kind !== "generation" || !OWN_GENERATION_SUFFIX_RE.test(generation)) continue;
		if (keepsRecord && (entry.path === live || entry.path === record?.current || entry.path === record?.previous)) {
			continue;
		}
		if ((await fs.lstat(entry.path)).mtimeMs > graceCutoff) {
			held = true;
			continue;
		}
		const target = names.trash(generation.slice(2));
		await renameWithRetries(entry.path, target);
		trash.add(target);
	}
	if (mode === "reclaim") await removeAbandonedStagingCopies(key);
	return mode === "repair" || !held;
}

/**
 * Publish the staged copy as the key's current copy and return the key, the path registries and runtime
 * links name. The copy takes its name, the copy readers pinned until now starts its grace period, and the
 * current-copy record is replaced in one rename: from that moment every reader of the key reads the new
 * copy. A key that is missing, or links to a missing copy, is then made a link to the new copy; a key that
 * loads, a link or an older omp's plain directory, stays as it is.
 */
async function publishStagedCache(stagingPath: string, key: string, generation: string): Promise<string> {
	const names = cacheNames(key);
	const keyName = path.basename(key);
	const copy = `${key}@_${generation}`;
	if (await lstatIfPresent(copy)) throw new Error(`Plugin cache generation exists: ${copy}`);
	const record = await readCurrentCopyRecord(path.dirname(key), keyName);
	const live = await readPluginDirectoryLink(key);
	await renameWithRetries(stagingPath, copy);
	const replaced = record?.current ?? (typeof live === "string" ? live : undefined);
	if (replaced) await startGracePeriod(replaced);
	const replacedName = replaced ? path.basename(replaced) : "";
	const isOwnCopy =
		replacedName.startsWith(keyName) && OWN_GENERATION_SUFFIX_RE.test(replacedName.slice(keyName.length));
	const pendingRecord = names.pendingRecord(generation);
	await writeNewRecord(pendingRecord, [keyName, path.basename(copy), isOwnCopy ? replacedName : ""]);
	try {
		// Windows refuses this rename while an antivirus scanner or another process holds the record without
		// shared delete access; it is retried in place, never by moving the record away first.
		await renameWithRetries(pendingRecord, names.record);
	} catch (error) {
		await fs.rm(pendingRecord, { force: true }).catch(() => {});
		throw error;
	}
	if (live !== null && !(await cacheKeyIsPublished(key))) await publishCacheLink(copy, names.pending(generation), key);
	return key;
}

async function lstatIfPresent(filePath: string): Promise<nodeFs.Stats | undefined> {
	try {
		return await fs.lstat(filePath);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/** Install the dependencies that `dir/package.json` declares, when it declares any. */
async function installDeclaredDependencies(dir: string, pluginName: string): Promise<void> {
	if ((await readDeclaredDependencies(dir)).length === 0) return;
	const { exitCode, stderr } = await runBunCli(DEPENDENCY_INSTALL_ARGS, dir);
	if (exitCode !== 0) {
		throw new Error(`Failed to install dependencies for ${pluginName}: ${stderr}`);
	}
}

/**
 * Release a staging directory's lease and remove its lock file. Nothing names the directory any more:
 * it was published, removed, or never created.
 */
async function releaseStagingLease(stagingPath: string, lease: FileLockHandle): Promise<void> {
	lease.release();
	await fs.rm(`${stagingPath}${LEASE_FILE_SUFFIX}`, { force: true });
}

/**
 * Remove each staging directory and lease file that no install still holds. An install takes its
 * directory's lease before it creates the directory and keeps it until it publishes or removes it, so a
 * directory or lease file whose lease is free belongs to an install that stopped.
 */
async function removeUnheldStaging(stagingPaths: Iterable<string>): Promise<void> {
	for (const stagingPath of stagingPaths) {
		const lease = tryAcquireFileLock(stagingPath);
		if (!lease) continue;
		try {
			await fs.rm(stagingPath, { recursive: true, force: true });
		} finally {
			await releaseStagingLease(stagingPath, lease);
		}
	}
}

/** Remove each staging directory and lease file of `logicalPath`'s key that no install still holds. */
export async function removeAbandonedStagingCopies(logicalPath: string): Promise<void> {
	const dir = path.dirname(path.resolve(logicalPath));
	const { hash } = cacheNames(logicalPath);
	const stagingPaths = new Set<string>();
	// An install that stopped after it published, or before it created its directory, leaves only the lease file.
	for (const dirent of await readCacheDirectory(dir)) {
		const auxiliary = AUXILIARY_NAME_RE.exec(dirent.name);
		if (auxiliary?.[1] !== "stage" || auxiliary[2] !== hash || !auxiliary[3]) continue;
		if (auxiliary[4] ? dirent.isFile() : dirent.isDirectory()) {
			stagingPaths.add(path.join(dir, `.stage-${hash}-${auxiliary[3]}`));
		}
	}
	await removeUnheldStaging(stagingPaths);
}

export interface StagedPluginCache extends AsyncDisposable {
	readonly logicalPath: string;
	/** Publish the copy under the cache lock and return the path to register (see publishStagedCache). */
	publish(): Promise<string>;
}

/**
 * Prepare an unpublished copy before taking the marketplace write lock. A `bun test` process is refused
 * the developer's plugin cache before anything is written there (see isDeveloperPluginStateInTestRunner):
 * an install cannot go ahead without writing that cache.
 */
export async function stagePluginCache(
	sourcePath: string,
	cacheDir: string,
	marketplace: string,
	pluginName: string,
	version: string,
	prepare?: (stagingPath: string) => Promise<void>,
): Promise<StagedPluginCache> {
	if (isDeveloperPluginStateInTestRunner(cacheDir)) {
		throw new Error(`A bun test process does not install into the developer's plugin cache: ${cacheDir}`);
	}
	const logicalPath = getCachedPluginPath(cacheDir, marketplace, pluginName, version);
	// Before anything is created, the cache directory included: only the copy's name grows with the key.
	assertCacheKeyFits(logicalPath);
	await fs.mkdir(cacheDir, { recursive: true });
	const generation = generationId();
	const stagingPath = cacheNames(logicalPath).staging(generation);
	// The lease comes first, so the directory is never visible without a live owner.
	const lease = tryAcquireFileLock(stagingPath);
	if (!lease) throw new Error(`Plugin cache staging directory is in use: ${stagingPath}`);
	try {
		await fs.mkdir(stagingPath);
		const mode = process.platform === "win32" ? undefined : (await fs.stat(sourcePath)).mode & 0o777;
		await fs.cp(sourcePath, stagingPath, { recursive: true });
		await installDeclaredDependencies(stagingPath, pluginName);
		await prepare?.(stagingPath);
		if (mode !== undefined) await fs.chmod(stagingPath, mode);
	} catch (error) {
		await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
		await releaseStagingLease(stagingPath, lease).catch(() => {});
		throw error;
	}

	let published = false;
	return {
		logicalPath,
		async publish() {
			const targetPath = await publishStagedCache(stagingPath, logicalPath, generation);
			published = true;
			return targetPath;
		},
		async [Symbol.asyncDispose]() {
			if (!published) await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
			await releaseStagingLease(stagingPath, lease).catch(() => {});
		},
	};
}
