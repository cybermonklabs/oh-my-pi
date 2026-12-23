/**
 * Path filters for pi-vcs git calls. pi-vcs reads a path filter relative to the
 * process's directory, and a staged (cached) diff with no filter covers only
 * that directory, so from a subdirectory of the repository both miss changes
 * elsewhere. The `top` magic reads a filter from the repository root instead.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** Filter for a diff of the whole repository. */
export const REPOSITORY_PATHSPEC = [":/"];

/**
 * Anchor a repository-relative path at the root. The long form `:(top)` keeps
 * the path out of magic parsing; the short form `:/` would read a leading `_`,
 * `!` or `(` of the path as magic. A path that starts with `:` carries its own
 * magic and is kept.
 */
export function topPathspec(file: string): string {
	return file.startsWith(":") ? file : `:(top)${file}`;
}

/** Path of `file` relative to `repoRoot` with `/` separators, as Git writes repository paths. */
export function repositoryPath(repoRoot: string, file: string, paths: typeof path.posix = path): string {
	return paths.relative(repoRoot, file).replaceAll(paths.sep, "/");
}

/**
 * Rewrite repository-relative paths relative to the process's directory for
 * pi-vcs `clean`. It wraps each path in `:(literal)`, so `top` cannot anchor
 * it, and reads it relative to the process's directory when that directory is
 * inside the worktree. gix compares the process's directory as the system
 * reports it with the resolved worktree, so only the root is resolved here.
 */
export function processRelativePaths(repoRoot: string, files: string[]): string[] {
	return relativeToDirectory(fs.realpathSync(repoRoot), process.cwd(), files);
}

/**
 * Repository-relative `files` under `root`, rewritten relative to `dir` with
 * `/` separators when `dir` is strictly inside `root`; at the root or outside
 * it they are returned unchanged.
 */
export function relativeToDirectory(
	root: string,
	dir: string,
	files: string[],
	paths: typeof path.posix = path,
): string[] {
	const prefix = paths.relative(root, dir);
	if (prefix === "" || prefix === ".." || prefix.startsWith(`..${paths.sep}`) || paths.isAbsolute(prefix))
		return files;
	return files.map(file => paths.relative(dir, paths.join(root, file)).replaceAll(paths.sep, "/"));
}
