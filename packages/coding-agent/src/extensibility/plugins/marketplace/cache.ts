import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { getPluginsDir, hasFsCode, isEnoent } from "@oh-my-pi/pi-utils";

import {
	CACHE_BASENAME_RE,
	GENERATION_SUFFIX_RE,
	MAX_CACHE_KEY_BYTES,
	MAX_CACHE_NAME_BYTES,
	OWN_GENERATION_SUFFIX_RE,
} from "./cache-format";
import { isValidNameSegment } from "./types";

const VERSION_RE = /^[a-zA-Z0-9._+-]+$/;

/** Return true when `version` is safe for use as a cache path component. */
export function isValidVersionForCache(version: string): boolean {
	// prevent path-traversal sequences like ".." or "1..2"
	return version.length > 0 && version.length <= 128 && VERSION_RE.test(version) && !version.includes("..");
}

/** The absolute cache pathname prefix for every version of one marketplace plugin. */
export function getCachedPluginPrefix(cacheDir: string, marketplace: string, pluginName: string): string {
	if (!isValidNameSegment(marketplace)) {
		throw new Error(`Invalid marketplace name for cache: "${marketplace}"`);
	}
	if (!isValidNameSegment(pluginName)) {
		throw new Error(`Invalid plugin name for cache: "${pluginName}"`);
	}
	return path.resolve(cacheDir, `${marketplace}___${pluginName}___`);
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

/**
 * Refuse a key whose copies would not fit a file name: a copy adds a 7-byte suffix to the key, and
 * every other name the cache derives from a key has a fixed length. Call it before the cache changes,
 * including before its directory is created. Release 1 allowed the same 248 bytes.
 */
export function assertCacheKeyFits(logicalPath: string): void {
	const basename = path.basename(logicalPath);
	const bytes = Buffer.byteLength(basename);
	if (bytes > MAX_CACHE_KEY_BYTES) {
		throw new Error(
			`Plugin cache name is too long: ${basename} (${bytes} bytes, at most ${MAX_CACHE_KEY_BYTES}). A copy adds ` +
				`7 bytes to it and a file name holds ${MAX_CACHE_NAME_BYTES}. Use shorter marketplace, plugin or version names.`,
		);
	}
}

/** Remove a physical generation suffix when comparing logical cache keys. */
export function logicalCachePath(cachePath: string): string {
	return path.resolve(cachePath).replace(GENERATION_SUFFIX_RE, "");
}

/** Return the version only for a published pathname in this exact marketplace/plugin namespace. */
export function getPublishedCacheVersion(prefix: string, cachePath: string): string | undefined {
	const logicalPath = logicalCachePath(cachePath);
	if (!logicalPath.startsWith(prefix)) return undefined;
	const version = logicalPath.slice(prefix.length);
	return isValidVersionForCache(version) ? version : undefined;
}

/** Normalize only the generation component of a path in the marketplace cache. */
export async function pluginPathIdentity(
	filename: string,
	options: { home?: string; fallback?: "lexical" | "realpath" } = {},
): Promise<string> {
	const lexical = path.resolve(filename);
	const cache = path.resolve(getPluginsDir(options.home), "cache", "plugins");
	const physicalCache = await fs.realpath(cache).catch(() => cache);
	let missing = false;
	const physical = await fs.realpath(lexical).catch(error => {
		missing = isEnoent(error);
		if (options.fallback === "lexical" || missing) return lexical;
		throw error;
	});
	// A missing file keys on its real directory, so a file one copy of a cache key lacks keys on the key too.
	const located = missing ? await realpathOfMissingFile(lexical) : physical;
	const cachePrefix = `${physicalCache}${path.sep}`;
	if (located.startsWith(cachePrefix)) {
		const [root, ...rest] = located.slice(cachePrefix.length).split(path.sep);
		const logical = root.replace(GENERATION_SUFFIX_RE, "");
		if (CACHE_BASENAME_RE.test(logical)) return path.join(cache, logical, ...rest);
	}
	return options.fallback === "lexical" ? lexical : physical;
}

/** `file` with its deepest existing directory resolved; `file` itself when no directory of it resolves. */
async function realpathOfMissingFile(file: string): Promise<string> {
	const tail: string[] = [];
	for (let dir = file; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
		tail.unshift(path.basename(dir));
		const real = await fs.realpath(path.dirname(dir)).catch(() => undefined);
		if (real !== undefined) return path.join(real, ...tail);
	}
	return file;
}

export async function cacheKeyIsPublished(key: string): Promise<boolean> {
	try {
		return (await fs.stat(key)).isDirectory();
	} catch (error) {
		if (isEnoent(error) || hasFsCode(error, "ENOTDIR")) return false;
		throw error;
	}
}

/** Whether `name` is a cache key's basename: `<marketplace>___<plugin>___<version>`, each part valid. */
export function isCacheKeyName(name: string): boolean {
	const parts = CACHE_BASENAME_RE.exec(name);
	return (
		parts !== null && isValidNameSegment(parts[1]) && isValidNameSegment(parts[2]) && isValidVersionForCache(parts[3])
	);
}

/**
 * The hash in the fixed-length names the cache derives from a key (see cache-store): the first 16 hex
 * digits of the SHA-256 of the key's basename.
 */
export function cacheKeyHash(keyName: string): string {
	return createHash("sha256").update(keyName).digest("hex").slice(0, 16);
}

/**
 * The current-copy record of the key `keyName` in `cacheDir`: `.current-<hash>`, a regular file of three
 * lines, the key's basename, its current copy's basename and its previous copy's basename (empty when
 * there is none), each ending in a newline. A publication replaces the record in one rename.
 */
export function currentCopyRecordPath(cacheDir: string, keyName: string): string {
	return path.join(cacheDir, `.current-${cacheKeyHash(keyName)}`);
}

/** A complete current-copy record's copies, or undefined for a missing, torn or foreign record. */
export async function readCurrentCopyRecord(
	cacheDir: string,
	keyName: string,
): Promise<{ current: string; previous?: string } | undefined> {
	let text: string;
	try {
		text = await fs.readFile(currentCopyRecordPath(cacheDir, keyName), "utf8");
	} catch (error) {
		if (isEnoent(error) || hasFsCode(error, "ENOTDIR") || hasFsCode(error, "EISDIR")) return undefined;
		throw error;
	}
	const [recorded, current, previous, rest, ...extra] = text.split("\n");
	const isCopy = (name: string | undefined): name is string =>
		name?.startsWith(keyName) === true && OWN_GENERATION_SUFFIX_RE.test(name.slice(keyName.length));
	if (recorded !== keyName || !isCopy(current) || rest !== "" || extra.length > 0) return undefined;
	if (previous !== "" && !isCopy(previous)) return undefined;
	return {
		current: path.join(cacheDir, current),
		previous: previous ? path.join(cacheDir, previous) : undefined,
	};
}

/**
 * The directory to read a plugin from, pinned for the whole read: a reader reads the manifest there and
 * resolves and imports every entry it names from the same directory. For a marketplace cache entry, the
 * key or any copy of it, directly or through a runtime link, that is the copy the key's current-copy
 * record names, which nothing changes after it is published. Without a complete record naming an existing
 * copy (an older omp's cache, or a record torn by a crash) it is the entry's real path: the key's first copy
 * or an older omp's plain directory, which stays. Any other directory is returned as given.
 */
export async function resolvePluginDirectory(dir: string): Promise<string> {
	let real: string;
	try {
		real = await fs.realpath(dir);
	} catch {
		return dir;
	}
	const keyName = path.basename(real).replace(GENERATION_SUFFIX_RE, "");
	if (!isCacheKeyName(keyName)) return dir;
	try {
		const record = await readCurrentCopyRecord(path.dirname(real), keyName);
		if (record && (await fs.lstat(record.current)).isDirectory()) return record.current;
	} catch {
		// An unreadable record or a missing copy: the entry's real path still holds a complete copy.
	}
	return real;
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
