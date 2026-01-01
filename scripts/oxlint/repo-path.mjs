// The linted file's path from the repository root, with `/` separators, for rules whose verdict depends on
// which file they read. A rule test lints a fixture tree that mirrors the repository's paths and names that
// tree's root in the config's `settings.omp.root`.
import * as path from "node:path";

const REPOSITORY = path.resolve(import.meta.dirname, "../..");

/**
 * @param {{ filename: string, settings?: { omp?: { root?: string } } }} context an oxlint rule context
 * @returns {string} e.g. `packages/agent/src/agent.ts`
 */
export function repoPath(context) {
	const root = context.settings?.omp?.root ?? REPOSITORY;
	return path.relative(root, context.filename).split(path.sep).join("/");
}
