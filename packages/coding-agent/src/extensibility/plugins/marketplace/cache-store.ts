/**
 * Staging copies, published copies, pending and previous links, retirement records and legacy markers in
 * the marketplace cache. The marketplace manager changes them under its cache lock: `stagePluginCache`
 * prepares a copy before the lock, and its `publish()` runs under it. The marketplace index does not
 * export this module.
 *
 * Format. A key is `<cache>/<marketplace>___<plugin>___<version>`. This omp publishes each copy as the
 * key, `@_` and five hex digits, and makes the key a link to the current copy. Every other name it
 * derives from a key has a fixed length, `.<kind>-<hash>` or `.<kind>-<hash>-<generation>`, where the hash
 * is the first 16 hex digits of the SHA-256 of the key's name and the generation is the five hex digits
 * of the copy the entry belongs to:
 *   - `.stage-<hash>-<generation>`: a copy being prepared, with `….lock`, the lease its install holds;
 *   - `.link-<hash>-<generation>`: a link to a new copy, renamed over the key to publish it;
 *   - `.prev-<hash>` and `.prev-next-<hash>-<generation>`: a link to the copy before the current one;
 *   - `.trash-<hash>-<generation>`: a copy queued for deletion outside the lock;
 *   - `.retire-<hash>`: a file naming a key that a registry write may leave unreferenced;
 *   - `.legacy-<hash>`: a file naming a key that was an older omp's plain directory, and the copy its
 *     conversion keeps.
 * So every key of at most 248 bytes, the longest release 1 accepted, fits every name, and
 * collectCacheKeys recovers the key of an entry from its link target or its content.
 *
 * Provenance. Only a copy with this omp's suffix is ever deleted automatically, and never while a known
 * registry, runtime link or link record of the cache names it. Other copies stay: the fork's release 1
 * published same-version reinstall copies as the key, `@` and six letters or digits (from mkdtemp), the
 * upstream link-swap change as the key, `@` and six hex digits, and both named them directly in
 * registries and runtime links. A plain directory at the key, which older omps made for a first install,
 * stays too, and so do the link and the copy a conversion of it leaves. A project missing from the index
 * may still name any of these, and nothing can show that it stopped. The cost is disk space.
 */
import { createHash } from "node:crypto";
import type * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { renameExchange } from "@oh-my-pi/pi-natives/fs-publication";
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
	cacheKeyIsPublished,
	DEPENDENCY_INSTALL_ARGS,
	getCachedPluginPath,
	getPublishedCacheVersion,
	isValidVersionForCache,
	readDeclaredDependencies,
} from "./cache";
import { CACHE_BASENAME_RE, GENERATION_SUFFIX_RE, OWN_GENERATION_SUFFIX_RE } from "./cache-format";
import { isValidNameSegment } from "./types";

/** An auxiliary entry: its kind, its key's hash and, for the kinds one publication owns, its generation. */
const AUXILIARY_NAME_RE =
	/^\.(stage|link|prev-next|prev|trash|retire|legacy)-([0-9a-f]{16})(?:-([0-9a-f]{5}))?(\.lock)?$/;
/** A staging directory of release 1, from mkdtemp: `.`, the key and six letters or digits. */
const RELEASE_1_STAGING_RE = /^\.(.+)[a-zA-Z0-9]{6}$/;
/** How long a copy stays after it stops being current, for running sessions that still import from it. */
const REPLACED_COPY_GRACE_MS = 24 * 60 * 60 * 1000;
/** The suffix of a staging lease's lock file on Unix; Windows names a mutex instead and leaves no file. */
const LEASE_FILE_SUFFIX = ".lock";

/** The names derived from `key`, beside it in its cache directory. */
function cacheNames(key: string) {
	const dir = path.dirname(key);
	const hash = createHash("sha256").update(path.basename(key)).digest("hex").slice(0, 16);
	return {
		hash,
		staging: (generation: string) => path.join(dir, `.stage-${hash}-${generation}`),
		pending: (generation: string) => path.join(dir, `.link-${hash}-${generation}`),
		previous: path.join(dir, `.prev-${hash}`),
		pendingPrevious: (generation: string) => path.join(dir, `.prev-next-${hash}-${generation}`),
		trash: (generation: string) => path.join(dir, `.trash-${hash}-${generation}`),
		retirement: path.join(dir, `.retire-${hash}`),
		legacyMarker: path.join(dir, `.legacy-${hash}`),
	};
}

/** Five random hex digits: the generation of a copy, of its staging directory and of its pending links. */
function generationId(): string {
	return crypto.getRandomValues(new Uint8Array(3)).toHex().slice(0, 5);
}

/**
 * A free name for the copy a conversion keeps of an older omp's plain directory: the key, `@` and six hex
 * digits. That is an older omp's form, which nothing deletes automatically.
 */
async function freeLegacyCopyPath(key: string): Promise<string> {
	for (;;) {
		const copy = `${key}@${crypto.getRandomValues(new Uint8Array(3)).toHex()}`;
		if (!(await lstatIfPresent(copy))) return copy;
	}
}

/** What a link in the cache should store: the target's name, or its full path for a Windows junction. */
function linkTarget(copy: string): string {
	return process.platform === "win32" ? copy : path.basename(copy);
}

function isCacheKeyName(name: string): boolean {
	const parts = CACHE_BASENAME_RE.exec(name);
	return (
		parts !== null && isValidNameSegment(parts[1]) && isValidNameSegment(parts[2]) && isValidVersionForCache(parts[3])
	);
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

/** The lines of a retirement record or legacy marker; none when it is missing. */
async function readRecord(file: string): Promise<string[]> {
	try {
		return (await fs.readFile(file, "utf8")).split("\n");
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

/** Write a record and flush it to disk before anything that depends on it. */
async function writeRecord(file: string, lines: readonly string[], flag: "w" | "wx"): Promise<void> {
	const handle = await fs.open(file, flag);
	try {
		await handle.writeFile(`${lines.join("\n")}\n`);
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export interface CacheEntry {
	kind: "key" | "generation" | "pending" | "previous" | "pending-previous" | "displaced" | "retirement" | "legacy";
	path: string;
	/** A copy's suffix: `@_` and five hex digits, or an older omp's `@` and six letters or digits. */
	generation?: string;
	/** A link's target, resolved. */
	target?: string;
	/** For `pending` and `pending-previous`: the generation of the publication that made the link. */
	publication?: string;
	/** For `legacy`: the copy the conversion keeps of the plain directory. */
	legacyCopy?: string;
}

/**
 * Each key in `cacheDir` and the entries an interrupted operation on it can leave. An auxiliary entry's key
 * comes from its link target or its content, and counts only when its hash matches. A directory at a
 * pending link's name is the plain directory a stopped conversion traded for that link ("displaced"); it
 * belongs to the visible key with its hash. Staging, leases and trash are left to sweepCacheDirectory.
 */
export async function collectCacheKeys(cacheDir: string): Promise<Map<string, CacheEntry[]>> {
	const dir = path.resolve(cacheDir);
	const keys = new Map<string, CacheEntry[]>();
	const add = (key: string, entry: CacheEntry) => {
		const entries = keys.get(key);
		if (entries) entries.push(entry);
		else keys.set(key, [entry]);
	};
	const displaced: Array<{ hash: string; entry: CacheEntry }> = [];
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
		if (kind === "link" && publication && dirent.isDirectory()) {
			displaced.push({ hash, entry: { kind: "displaced", path: file } });
		} else if (
			dirent.isSymbolicLink() &&
			((kind === "link" && publication) ||
				(kind === "prev-next" && publication) ||
				(kind === "prev" && !publication))
		) {
			const target = await readPluginDirectoryLink(file);
			const key = typeof target === "string" ? ofHash(keyOfCopy(dir, target)) : undefined;
			if (!key || typeof target !== "string") continue;
			const linkKind = kind === "link" ? "pending" : kind === "prev" ? "previous" : "pending-previous";
			add(key, { kind: linkKind, path: file, target, generation: target.slice(key.length), publication });
		} else if ((kind === "retire" || kind === "legacy") && !publication && dirent.isFile()) {
			const [keyName = "", copyName] = await readRecord(file);
			const key = isCacheKeyName(keyName) ? ofHash(path.join(dir, keyName)) : undefined;
			if (!key) continue;
			const copy = copyName ? path.join(dir, copyName) : undefined;
			const legacyCopy = kind === "legacy" && copy && keyOfCopy(dir, copy) === key ? copy : undefined;
			add(key, { kind: kind === "retire" ? "retirement" : "legacy", path: file, legacyCopy });
		}
	}
	for (const { hash, entry } of displaced) {
		const key = [...keys.keys()].find(candidate => cacheNames(candidate).hash === hash);
		if (key) add(key, entry);
	}
	return keys;
}

/**
 * Queue earlier operations' trash for deletion, whatever its key, and remove staging nobody holds: this
 * omp's staging directories and lease files whose lease is free, and release 1's staging directories once
 * a day old. Release 1 took no lease, so age is the only sign that its install stopped.
 */
export async function sweepCacheDirectory(cacheDir: string, trash: Set<string>): Promise<void> {
	const dir = path.resolve(cacheDir);
	const cutoff = Date.now() - REPLACED_COPY_GRACE_MS;
	const staging = new Set<string>();
	for (const dirent of await readCacheDirectory(dir)) {
		const file = path.join(dir, dirent.name);
		const auxiliary = AUXILIARY_NAME_RE.exec(dirent.name);
		if (auxiliary) {
			const [, kind, hash, generation, lease] = auxiliary;
			if (kind === "trash" && generation && !lease && dirent.isDirectory()) trash.add(file);
			else if (kind === "stage" && generation && (lease ? dirent.isFile() : dirent.isDirectory())) {
				staging.add(path.join(dir, `.stage-${hash}-${generation}`));
			}
			continue;
		}
		const key = dirent.isDirectory() ? RELEASE_1_STAGING_RE.exec(dirent.name)?.[1] : undefined;
		if (key && isCacheKeyName(key) && (await fs.lstat(file)).mtimeMs <= cutoff) trash.add(file);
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
			await writeRecord(file, [path.basename(key)], "wx");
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
 * Repair the key's link from its durable records, then queue the copies nothing needs for deletion outside
 * the lock. `repair` runs for a registered key; `reclaim` for a key no known registry or runtime link
 * names, once a retirement record says a registry write left it.
 *
 * Only a copy with this omp's suffix ever goes, and never one a known registry or runtime link names. In
 * `repair` it also stays while it is the key's current or previous copy, and for
 * {@link REPLACED_COPY_GRACE_MS} after it stopped being current (its directory's modification time records
 * when), for running sessions that still import from it. In `reclaim` the key's link and previous record go
 * first and its copies after them, unless a runtime link names the key or the key is legacy: an older omp's
 * plain directory, or the link a conversion of one left (its legacy marker records that). Such a key stays
 * with its current and previous copies, as a project missing from the index may still name a legacy one;
 * the cost is disk space.
 */
export async function repairCachedPlugin(
	key: string,
	entries: readonly CacheEntry[],
	references: CacheKeyReferences,
	mode: "repair" | "reclaim",
	trash: Set<string>,
): Promise<void> {
	const names = cacheNames(key);
	const generations = new Set(entries.filter(entry => entry.kind === "generation").map(entry => entry.path));
	let previous = await readPluginDirectoryLink(names.previous);
	let live = await readPluginDirectoryLink(key);
	const marker = entries.find(entry => entry.kind === "legacy");
	// A conversion stopped after it traded the plain directory for the link: give the directory a copy name.
	for (const entry of entries) {
		if (entry.kind !== "displaced") continue;
		const recorded = marker?.legacyCopy;
		const legacyCopy = recorded && !(await lstatIfPresent(recorded)) ? recorded : await freeLegacyCopyPath(key);
		await renameWithRetries(entry.path, legacyCopy);
		generations.add(legacyCopy);
		if (previous === undefined && typeof live === "string") {
			await setPreviousCopy(key, legacyCopy, generationId());
			previous = legacyCopy;
		}
	}
	if (mode === "repair" && references.registered && !(await cacheKeyIsPublished(key))) {
		const pending = entries.filter(
			entry => entry.kind === "pending" && entry.target && generations.has(entry.target),
		);
		if (pending.length === 1 && pending[0].target) {
			if (process.platform === "win32" && live) await fs.unlink(key);
			await renameWithRetries(pending[0].path, key);
			live = pending[0].target;
		} else if (typeof previous === "string" && generations.has(previous)) {
			await publishCacheLink(previous, names.pending(generationId()), key);
			live = previous;
		}
	}
	for (const entry of entries) {
		if (entry.kind !== "pending-previous") continue;
		const publishedBy = entry.publication && live === `${key}@_${entry.publication}`;
		if (mode === "repair" && publishedBy && entry.target && generations.has(entry.target)) {
			if (process.platform === "win32" && previous) await fs.unlink(names.previous);
			await renameWithRetries(entry.path, names.previous);
			previous = entry.target;
		} else {
			await fs.rm(entry.path, { force: true });
		}
	}
	const legacy = live === null || marker !== undefined;
	const keepsLink = mode === "repair" || legacy || references.protects(key);
	if (!keepsLink && typeof live === "string") await fs.unlink(key);
	const graceCutoff = Date.now() - REPLACED_COPY_GRACE_MS;
	for (const entry of entries) {
		if (references.protects(entry.path)) continue;
		if (entry.kind === "pending" || (entry.kind === "previous" && !keepsLink)) {
			await fs.rm(entry.path, { force: true });
			continue;
		}
		const generation = entry.generation ?? "";
		if (entry.kind !== "generation" || !OWN_GENERATION_SUFFIX_RE.test(generation)) continue;
		if (keepsLink && (entry.path === live || entry.path === previous)) continue;
		if (mode === "repair" && (await fs.lstat(entry.path)).mtimeMs > graceCutoff) continue;
		const target = names.trash(generation.slice(2));
		await renameWithRetries(entry.path, target);
		trash.add(target);
	}
	if (mode === "reclaim") await removeAbandonedStagingCopies(key);
}

async function publishCacheLink(target: string, stagedLink: string, destination: string): Promise<void> {
	await linkPluginDirectory(linkTarget(target), stagedLink);
	if (process.platform === "win32" && (await readPluginDirectoryLink(destination))) await fs.unlink(destination);
	await renameWithRetries(stagedLink, destination);
}

/** Point the key's previous record at `copy`, through a pending link that one rename publishes. */
async function setPreviousCopy(key: string, copy: string, generation: string): Promise<void> {
	const names = cacheNames(key);
	await publishCacheLink(copy, names.pendingPrevious(generation), names.previous);
}

/**
 * Start the grace period of each of this omp's copies of `key` among `replaced`, the paths the scopes a
 * publication switches named before it: a copy's modification time records when it stopped being current.
 */
async function startGracePeriod(key: string, current: string, replaced: Iterable<string>): Promise<void> {
	const dir = path.dirname(key);
	const physicalDir = await fs.realpath(dir).catch(() => dir);
	const now = new Date();
	for (const file of new Set(replaced)) {
		const resolved = path.resolve(file);
		const parent = path.dirname(resolved);
		const spelled = parent === dir ? resolved : path.join(dir, path.basename(resolved));
		if (parent !== dir && (await fs.realpath(parent).catch(() => parent)) !== physicalDir) continue;
		if (spelled === current || keyOfCopy(dir, spelled) !== key) continue;
		if (!OWN_GENERATION_SUFFIX_RE.test(spelled.slice(key.length))) continue;
		await fs.utimes(spelled, now, now).catch(error => {
			if (!isEnoent(error)) throw error;
		});
	}
}

/**
 * Publish the staged copy as the key's current copy. Returns the path registries and runtime links should
 * name: the key, or the new copy itself where an older omp's plain directory stays at the key (see
 * publishBesideLegacyDirectory). `replaced` lists the paths that the scopes this install switches named.
 */
async function publishStagedCache(
	stagingPath: string,
	key: string,
	generation: string,
	replaced: Iterable<string>,
): Promise<string> {
	const names = cacheNames(key);
	const target = `${key}@_${generation}`;
	if (await lstatIfPresent(target)) throw new Error(`Plugin cache generation exists: ${target}`);
	const current = await readPluginDirectoryLink(key);
	if (current === null) return await publishBesideLegacyDirectory(stagingPath, key, generation, replaced);
	await renameWithRetries(stagingPath, target);
	await startGracePeriod(key, target, current ? [...replaced, current] : replaced);
	const pendingPrevious = names.pendingPrevious(generation);
	if (current) await linkPluginDirectory(linkTarget(current), pendingPrevious);
	const pending = names.pending(generation);
	await linkPluginDirectory(linkTarget(target), pending);
	// Windows replaces a junction by unlinking it first, so there the key is missing until the rename
	// below: a session starting in that moment does not find the plugin. A POSIX rename replaces the link
	// in one step.
	if (process.platform === "win32" && current) await fs.unlink(key);
	await renameWithRetries(pending, key);
	if (current) {
		if (process.platform === "win32" && (await readPluginDirectoryLink(names.previous))) {
			await fs.unlink(names.previous);
		}
		await renameWithRetries(pendingPrevious, names.previous);
	}
	return key;
}

/**
 * Publish beside an older omp's plain directory at the key. Where the system can trade two names in one
 * step (Linux `renameat2` with `RENAME_EXCHANGE`), a link to the new copy takes the directory's place in
 * that step, so every scope that names the key switches at once and finds the plugin at every moment. The
 * directory then moves to a copy name of an older omp's form, which the legacy marker, written and flushed
 * first, records. Elsewhere (Windows, macOS, a Linux filesystem without the flag) the directory never
 * moves, as any move would leave the key missing for a moment: the new copy is returned for the scopes
 * this install reaches to name directly, as release 1 did, and other scopes keep loading the directory.
 * A `bun test` process takes that path too for the developer's plugin state, which it never moves.
 */
async function publishBesideLegacyDirectory(
	stagingPath: string,
	key: string,
	generation: string,
	replaced: Iterable<string>,
): Promise<string> {
	const names = cacheNames(key);
	const target = `${key}@_${generation}`;
	const exchanges = process.platform !== "win32" && !isDeveloperPluginStateInTestRunner(names.legacyMarker);
	const legacyCopy = exchanges ? await recordLegacyKey(key) : undefined;
	await renameWithRetries(stagingPath, target);
	await startGracePeriod(key, target, replaced);
	if (!legacyCopy) return target;
	const pending = names.pending(generation);
	await linkPluginDirectory(linkTarget(target), pending);
	if ((await renameExchange(pending, key)).outcome !== "exchanged") {
		await fs.unlink(pending);
		return target;
	}
	await renameWithRetries(pending, legacyCopy);
	await setPreviousCopy(key, legacyCopy, generation);
	return key;
}

/**
 * Mark the key as legacy before its plain directory is converted, and return the free copy name the
 * directory will take, which the marker records. A marker an earlier conversion wrote keeps its name.
 */
async function recordLegacyKey(key: string): Promise<string> {
	const { legacyMarker } = cacheNames(key);
	const [keyName, copyName] = await readRecord(legacyMarker);
	if (keyName === path.basename(key) && copyName) {
		const recorded = path.join(path.dirname(key), copyName);
		if (keyOfCopy(path.dirname(key), recorded) === key && !(await lstatIfPresent(recorded))) return recorded;
	}
	const legacyCopy = await freeLegacyCopyPath(key);
	await writeRecord(legacyMarker, [path.basename(key), path.basename(legacyCopy)], "w");
	return legacyCopy;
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
	/**
	 * Publish the copy under the cache lock and return the path to register (see publishStagedCache).
	 * `replaced` lists the paths the scopes this install switches named before it.
	 */
	publish(replaced?: Iterable<string>): Promise<string>;
}

/** Prepare an unpublished copy before taking the marketplace write lock. */
export async function stagePluginCache(
	sourcePath: string,
	cacheDir: string,
	marketplace: string,
	pluginName: string,
	version: string,
	prepare?: (stagingPath: string) => Promise<void>,
): Promise<StagedPluginCache> {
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
		async publish(replaced = []) {
			const targetPath = await publishStagedCache(stagingPath, logicalPath, generation, replaced);
			published = true;
			return targetPath;
		},
		async [Symbol.asyncDispose]() {
			if (!published) await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
			await releaseStagingLease(stagingPath, lease).catch(() => {});
		},
	};
}
