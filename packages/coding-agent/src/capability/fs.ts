import * as fs from "node:fs";
import * as path from "node:path";

// Replaced, not cleared, by `clearCache`: a read in flight across a clear writes to the map it
// started with, so it cannot republish bytes read before the clear.
let contentCache = new Map<string, string | null>();
let dirCache = new Map<string, fs.Dirent[]>();

function resolvePath(filePath: string): string {
	return path.resolve(filePath);
}

/** Read discovery files through a cache scoped to one scan. */
export function createFileReader(): (filePath: string) => Promise<string | null> {
	const cache = new Map<string, string | null>();
	return filePath => readFileWithCache(filePath, cache);
}

/** Read a discovery file through the process-local content cache. */
export function readFile(filePath: string): Promise<string | null> {
	return readFileWithCache(filePath, contentCache);
}

/**
 * Read a discovery file through the process-local content cache, telling a file that does not exist
 * (`null`) from one that exists but cannot be read as text (an `Error`: no permission, a directory, a
 * FIFO). Only text and missing files are cached.
 */
export function readFileOrError(filePath: string): Promise<string | null | Error> {
	return readFileChecked(filePath, contentCache);
}

async function readFileWithCache(filePath: string, cache: Map<string, string | null>): Promise<string | null> {
	const result = await readFileChecked(filePath, cache);
	return result instanceof Error ? null : result;
}

async function readFileChecked(filePath: string, cache: Map<string, string | null>): Promise<string | null | Error> {
	const abs = resolvePath(filePath);
	const cached = cache.get(abs);
	if (cached !== undefined) return cached;

	try {
		// Gate on the file type first: discovery scans foreign config dirs
		// (`.claude`, `.codex`, project trees), and reading a FIFO/socket/char
		// device with `.text()` blocks until EOF — i.e. forever — hanging
		// startup with zero output. `stat` follows symlinks, so symlinked
		// context files (CLAUDE.md -> AGENTS.md) still resolve.
		const stats = await fs.promises.stat(abs);
		if (!stats.isFile()) return new Error(`${abs} is not a regular file`);
		const content = await Bun.file(abs).text();
		cache.set(abs, content);
		return content;
	} catch (error) {
		if (isMissing(error)) {
			cache.set(abs, null);
			return null;
		}
		return error instanceof Error ? error : new Error(String(error));
	}
}

/** The path, or a directory on it, does not exist: the file is absent, not unreadable. */
function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

export async function readDirEntries(dirPath: string): Promise<fs.Dirent[]> {
	const abs = resolvePath(dirPath);
	const cache = dirCache;
	const cached = cache.get(abs);
	if (cached) return cached;

	try {
		const entries = await fs.promises.readdir(abs, { withFileTypes: true });
		cache.set(abs, entries);
		return entries;
	} catch {
		cache.set(abs, []);
		return [];
	}
}

/**
 * Walk up from startDir looking for a `.git` entry (file or directory).
 * Returns the directory containing `.git` (the repo root), or null if not in a git repo.
 * Results are based on the cached readDirEntries, so repeated calls are cheap.
 */
export async function findRepoRoot(startDir: string): Promise<string | null> {
	let current = resolvePath(startDir);
	while (true) {
		const entries = await readDirEntries(current);
		if (entries.some(e => e.name === ".git")) {
			return current;
		}
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

export function cacheStats(): { content: number; dir: number } {
	return {
		content: contentCache.size,
		dir: dirCache.size,
	};
}

export function clearCache(): void {
	contentCache = new Map();
	dirCache = new Map();
}

export function invalidate(filePath: string): void {
	const abs = resolvePath(filePath);
	contentCache.delete(abs);
	dirCache.delete(abs);
	const parent = path.dirname(abs);
	if (parent !== abs) {
		dirCache.delete(parent);
	}
}
