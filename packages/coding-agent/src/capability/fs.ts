import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent, isEnotdir } from "@oh-my-pi/pi-utils";

const contentCache = new Map<string, string | null>();
const dirCache = new Map<string, fs.Dirent[]>();

function resolvePath(filePath: string): string {
	return path.resolve(filePath);
}

/** Whether a failed read found nothing there: no such entry, or a non-directory on the way to it. */
function isAbsent(error: unknown): boolean {
	return isEnoent(error) || isEnotdir(error);
}

async function readRegularFile(abs: string): Promise<string | null> {
	// Gate on the file type first: discovery scans foreign config dirs
	// (~/.claude, ~/.cursor, project trees), and reading a FIFO/socket/char
	// device with `.text()` blocks until EOF — i.e. forever — hanging
	// startup with zero output. `stat` follows symlinks, so symlinked
	// context files (CLAUDE.md -> AGENTS.md) still resolve.
	const stats = await fs.promises.stat(abs);
	return stats.isFile() ? await Bun.file(abs).text() : null;
}

export function readFile(filePath: string): Promise<string | null> {
	return readCachedFile(filePath, readRegularFile);
}

/**
 * {@link readFile}, telling a file that is not there from one that is there and cannot be read: `null` when
 * there is no such file or it is not a regular file, and a throw when the read fails for another reason
 * (EACCES, EIO). The throw is not cached.
 */
export async function readFileOrThrow(filePath: string): Promise<string | null> {
	let failure: { error: unknown } | undefined;
	const content = await readCachedFile(filePath, async abs => {
		try {
			return await readRegularFile(abs);
		} catch (error) {
			failure = { error };
			throw error;
		}
	});
	if (failure && !isAbsent(failure.error)) throw failure.error;
	return content;
}

/**
 * The text of `filePath` from the content cache {@link readFile} fills, under the
 * same key and {@link invalidate}; on a miss `read` reads it (`null` or a throw:
 * unreadable). The answer is cached, and so is a throw for a file that is not
 * there (ENOENT, ENOTDIR); any other throw is not, so the next call reads the
 * file again instead of taking one failed read as "no file" until invalidated.
 */
export async function readCachedFile(
	filePath: string,
	read: (abs: string) => Promise<string | null>,
): Promise<string | null> {
	const abs = resolvePath(filePath);
	if (contentCache.has(abs)) {
		return contentCache.get(abs) ?? null;
	}

	let content: string | null;
	try {
		content = await read(abs);
	} catch (error) {
		if (!isAbsent(error)) return null;
		content = null;
	}
	contentCache.set(abs, content);
	return content;
}

/** The entries of `dirPath`, cached; `[]` when it cannot be listed. Only a listing, or a directory that is not there, is cached. */
export async function readDirEntries(dirPath: string): Promise<fs.Dirent[]> {
	const abs = resolvePath(dirPath);
	if (dirCache.has(abs)) {
		return dirCache.get(abs) ?? [];
	}

	try {
		const entries = await fs.promises.readdir(abs, { withFileTypes: true });
		dirCache.set(abs, entries);
		return entries;
	} catch (error) {
		if (isAbsent(error)) dirCache.set(abs, []);
		return [];
	}
}

export async function readDir(dirPath: string): Promise<string[]> {
	const entries = await readDirEntries(dirPath);
	return entries.map(entry => entry.name);
}

export async function walkUp(
	startDir: string,
	name: string,
	opts: { file?: boolean; dir?: boolean } = {},
): Promise<string | null> {
	const { file = true, dir = true } = opts;
	let current = resolvePath(startDir);

	while (true) {
		const entries = await readDirEntries(current);
		const entry = entries.find(e => e.name === name);
		if (entry) {
			if (file && entry.isFile()) return path.join(current, name);
			if (dir && entry.isDirectory()) return path.join(current, name);
		}
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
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
	contentCache.clear();
	dirCache.clear();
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
