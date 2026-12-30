/**
 * Plugin cache management.
 *
 * Cache layout: `<cacheDir>/<marketplace>___<pluginName>___<version>/`
 * Further published copies of that version have an `@` generation suffix.
 *
 * All three components are validated before any filesystem operation:
 *   - marketplace / pluginName: isValidNameSegment (alnum + . - , max 64)
 *   - version: isValidVersionForCache (alnum + ._+-, max 128)
 *
 * This ensures cache paths cannot be crafted to escape the cache directory.
 */

import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { hasFsCode, isEnoent } from "@oh-my-pi/pi-utils";
import { runBunCli } from "../bun-cli";

import { isValidNameSegment } from "./types";

// Reject anything that could be used for path traversal or shell injection in
// version strings. Only printable, unambiguous characters are allowed.
const VERSION_RE = /^[a-zA-Z0-9._+-]+$/;
const GENERATION_SUFFIX_RE = /@[a-zA-Z0-9]{6}$/;

/** Return true when `version` is safe for use as a cache path component. */
export function isValidVersionForCache(version: string): boolean {
	// prevent path-traversal sequences like ".." or "1..2"
	return version.length > 0 && version.length <= 128 && VERSION_RE.test(version) && !version.includes("..");
}

/** The shared pathname prefix for every version of an exact marketplace/plugin tuple. */
export function getCachedPluginPrefix(cacheDir: string, marketplace: string, pluginName: string): string {
	if (!isValidNameSegment(marketplace)) {
		throw new Error(`Invalid marketplace name for cache: "${marketplace}"`);
	}
	if (!isValidNameSegment(pluginName)) {
		throw new Error(`Invalid plugin name for cache: "${pluginName}"`);
	}
	return path.join(cacheDir, `${marketplace}___${pluginName}___`);
}

/**
 * Return the legacy path for a logical cache key, not necessarily its published copy.
 * Throws if any component fails validation.
 */
export function getCachedPluginPath(
	cacheDir: string,
	marketplace: string,
	pluginName: string,
	version: string,
): string {
	const prefix = getCachedPluginPrefix(cacheDir, marketplace, pluginName);
	if (!isValidVersionForCache(version)) {
		throw new Error(`Invalid version for cache: "${version}"`);
	}
	return `${prefix}${version}`;
}

/** Strip the physical generation suffix from a published cache path. */
export function getLogicalCachePath(cachePath: string): string {
	return path.resolve(cachePath).replace(GENERATION_SUFFIX_RE, "");
}

/** Match only a legacy or generation path for this exact, absolute cache prefix. */
export function getPublishedCacheVersion(prefix: string, cachePath: string): string | undefined {
	const logicalPath = getLogicalCachePath(cachePath);
	if (!logicalPath.startsWith(prefix)) return undefined;
	const version = logicalPath.slice(prefix.length);
	return isValidVersionForCache(version) ? version : undefined;
}

/** Every published copy (legacy path or generation) of every version of this exact marketplace plugin. */
export async function listPublishedCachePaths(
	cacheDir: string,
	marketplace: string,
	pluginName: string,
): Promise<string[]> {
	const prefix = path.resolve(getCachedPluginPrefix(cacheDir, marketplace, pluginName));
	const root = path.dirname(prefix);
	let entries: nodeFs.Dirent[];
	try {
		entries = await fs.readdir(root, { withFileTypes: true });
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
	return entries
		.filter(entry => entry.isDirectory())
		.map(entry => path.join(root, entry.name))
		.filter(copy => getPublishedCacheVersion(prefix, copy) !== undefined);
}

/** Use the requested spelling so the filesystem decides whether case aliases. */
function generationPath(entry: nodeFs.Dirent, canonicalPath: string, basename: string): string | undefined {
	if (!entry.isDirectory()) return undefined;
	const suffix = GENERATION_SUFFIX_RE.exec(entry.name)?.[0];
	if (suffix && entry.name.slice(0, -suffix.length).toLowerCase() === basename.toLowerCase()) {
		return `${canonicalPath}${suffix}`;
	}
}

async function pathExists(filePath: string): Promise<boolean> {
	try {
		await fs.lstat(filePath);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

/**
 * `bun install` arguments for a marketplace plugin's dependencies. `--production` leaves out its
 * devDependencies, and `--ignore-scripts` keeps its own lifecycle scripts from running at install,
 * upgrade or unattended auto-update.
 */
export const DEPENDENCY_INSTALL_ARGS = ["install", "--production", "--ignore-scripts"] as const;

/** Names of the runtime dependencies `dir/package.json` declares; none without a package.json. */
export async function readDeclaredDependencies(dir: string): Promise<string[]> {
	try {
		const manifest: { dependencies?: Record<string, string> } = await Bun.file(path.join(dir, "package.json")).json();
		return Object.keys(manifest.dependencies ?? {});
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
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
 * Make the private staging directory for a copy of `basename`. Its name,
 * `.<basename>XXXXXX`, is exactly as long as the generation name
 * `<basename>@XXXXXX` a later copy of this version publishes under, so a
 * name this filesystem cannot hold is refused before the first copy is
 * published, never at a reinstall.
 */
async function makeStagingDir(stagingPrefix: string, basename: string): Promise<string> {
	try {
		return await fs.mkdtemp(stagingPrefix);
	} catch (err) {
		if (hasFsCode(err, "ENAMETOOLONG")) {
			throw new Error(
				`Plugin cache name is too long for this filesystem to keep a reinstall copy: ${basename} (${Buffer.byteLength(basename)} bytes). Use shorter marketplace, plugin or version names.`,
			);
		}
		throw err;
	}
}

/**
 * Prepare a complete copy beside the final path, then publish it with one rename.
 * The first copy uses the legacy name. Existing copies stay in place until the
 * caller has repointed its registrations and checked whether it can remove them.
 * Declared dependencies are installed in the copy before it is published, so a
 * failed install leaves every existing copy as it was.
 */
export async function cachePlugin(
	sourcePath: string,
	cacheDir: string,
	marketplace: string,
	pluginName: string,
	version: string,
	prepare?: (stagingPath: string) => Promise<void>,
): Promise<string> {
	const canonicalPath = getCachedPluginPath(cacheDir, marketplace, pluginName, version);
	const basename = path.basename(canonicalPath);
	const stagingPrefix = path.join(cacheDir, `.${basename}`);
	await fs.mkdir(cacheDir, { recursive: true });

	const stagingPath = await makeStagingDir(stagingPrefix, basename);
	try {
		const mode = process.platform === "win32" ? undefined : (await fs.stat(sourcePath)).mode & 0o777;
		await fs.cp(sourcePath, stagingPath, { recursive: true });
		await installDeclaredDependencies(stagingPath, pluginName);
		await prepare?.(stagingPath);
		let hasCopies = await pathExists(canonicalPath);
		if (!hasCopies) {
			for (const entry of await fs.readdir(cacheDir, { withFileTypes: true })) {
				const generation = generationPath(entry, canonicalPath, basename);
				if (generation && (await pathExists(generation))) {
					hasCopies = true;
					break;
				}
			}
		}
		const targetPath = hasCopies ? `${canonicalPath}@${stagingPath.slice(stagingPrefix.length)}` : canonicalPath;
		if (hasCopies && (await pathExists(targetPath))) throw new Error(`Plugin cache generation exists: ${targetPath}`);
		if (mode !== undefined) await fs.chmod(stagingPath, mode);
		await fs.rename(stagingPath, targetPath);
		return targetPath;
	} catch (err) {
		await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
		throw err;
	}
}

/** Synchronous check for any published copy of this exact marketplace, plugin and version. */
export function isCached(cacheDir: string, marketplace: string, pluginName: string, version: string): boolean {
	const targetPath = getCachedPluginPath(cacheDir, marketplace, pluginName, version);
	if (nodeFs.existsSync(targetPath)) return true;
	const basename = path.basename(targetPath);
	try {
		return nodeFs.readdirSync(cacheDir, { withFileTypes: true }).some(entry => {
			const generation = generationPath(entry, targetPath, basename);
			return (
				generation !== undefined && nodeFs.lstatSync(generation, { throwIfNoEntry: false })?.isDirectory() === true
			);
		});
	} catch {
		return false;
	}
}

/** Explicitly remove published copies of this marketplace, plugin and version without checking registrations. */
export async function removeCachedPlugin(
	cacheDir: string,
	marketplace: string,
	pluginName: string,
	version: string,
): Promise<void> {
	const targetPath = getCachedPluginPath(cacheDir, marketplace, pluginName, version);
	await fs.rm(targetPath, { recursive: true, force: true });
	let entries: nodeFs.Dirent[];
	try {
		entries = await fs.readdir(cacheDir, { withFileTypes: true });
	} catch (err) {
		if (isEnoent(err)) return;
		throw err;
	}
	const basename = path.basename(targetPath);
	for (const entry of entries) {
		const generation = generationPath(entry, targetPath, basename);
		if (generation === undefined) continue;
		try {
			if ((await fs.lstat(generation)).isDirectory()) await fs.rm(generation, { recursive: true, force: true });
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
	}
}

/**
 * Remove all cache entries whose full path is not in `installedPaths`.
 *
 * Returns the count of removed directories. If `cacheDir` does not exist,
 * returns `{ removed: 0 }` rather than throwing.
 */
export async function cleanOrphanedCache(cacheDir: string, installedPaths: Set<string>): Promise<{ removed: number }> {
	let entries: string[];
	try {
		entries = await fs.readdir(cacheDir);
	} catch (err) {
		if (isEnoent(err)) return { removed: 0 };
		throw err;
	}

	let removed = 0;
	for (const entry of entries) {
		const fullPath = path.join(cacheDir, entry);
		if (!installedPaths.has(fullPath)) {
			await fs.rm(fullPath, { recursive: true, force: true });
			removed++;
		}
	}

	return { removed };
}
