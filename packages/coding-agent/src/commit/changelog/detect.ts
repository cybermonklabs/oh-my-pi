import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { ChangelogBoundary } from "../../commit/types";

const CHANGELOG_NAME = "CHANGELOG.md";

export async function detectChangelogBoundaries(cwd: string, stagedFiles: string[]): Promise<ChangelogBoundary[]> {
	const repoRoot = vcs.requireGit(cwd).info().repoRoot;
	const boundaries = new Map<string, string[]>();
	for (const file of stagedFiles) {
		if (file.toLowerCase().endsWith("changelog.md")) continue;
		const changelogPath = await findNearestChangelog(repoRoot, file);
		if (!changelogPath) continue;
		const list = boundaries.get(changelogPath) ?? [];
		list.push(file);
		boundaries.set(changelogPath, list);
	}

	return Array.from(boundaries.entries()).map(([changelogPath, files]) => ({
		changelogPath,
		files,
	}));
}

async function findNearestChangelog(repoRoot: string, filePath: string): Promise<string | null> {
	let current = path.resolve(repoRoot, path.dirname(filePath));
	const root = path.resolve(repoRoot);
	while (true) {
		const candidate = path.resolve(current, CHANGELOG_NAME);
		try {
			await fs.promises.access(candidate);
			return candidate;
		} catch {
			// not found, continue traversal
		}
		if (current === root) return null;
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}
