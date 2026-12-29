/**
 * The release formatter (scripts/fix-changelogs.ts) and `/changelog` (src/utils/changelog.ts) read
 * the same CHANGELOG.md: a release `/changelog` shows is a release to the formatter, so the
 * formatter neither drops its notes nor counts another heading in its place.
 */

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { runChangelogFixer } from "../../../../scripts/fix-changelogs";
import { parseChangelog, RECENT_CHANGELOG_ENTRY_LIMIT } from "../../src/utils/changelog";

const changelogPath = "packages/coding-agent/CHANGELOG.md";

/** A one-commit repository holding `content` at coding-agent's CHANGELOG path, tagged as a release. */
async function withChangelogRepo(content: string, run: (repoRoot: string, file: string) => Promise<void>) {
	const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "changelog-parity-"));
	try {
		const git = (...args: string[]) =>
			$`git ${args}`
				.cwd(repoRoot)
				.quiet()
				.env({
					...process.env,
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_SYSTEM: "/dev/null",
					GIT_AUTHOR_NAME: "t",
					GIT_AUTHOR_EMAIL: "t@t",
					GIT_COMMITTER_NAME: "t",
					GIT_COMMITTER_EMAIL: "t@t",
				});
		const file = path.join(repoRoot, changelogPath);
		await git("init", "-b", "main");
		await Bun.write(file, content);
		await git("add", "-A");
		await git("commit", "-m", "release");
		await git("tag", "v1.5.0");
		await run(repoRoot, file);
	} finally {
		await fs.rm(repoRoot, { recursive: true, force: true });
	}
}

async function versions(file: string): Promise<string[]> {
	return (await parseChangelog(file)).map(({ major, minor, patch }) => `${major}.${minor}.${patch}`);
}

describe("the release formatter and /changelog read the same releases", () => {
	test("a collapse keeps the releases /changelog needs when a non-release heading sits among them", async () => {
		const releases = ["1.5.0", "1.4.0", "1.3.0", "1.2.0", "1.1.0", "1.0.0"].flatMap(version => [
			`## [${version}] - 2026-01-01`,
			"",
			"### Fixed",
			"",
			`- Fix in ${version}. ${"x".repeat(70_000)}`,
			"",
		]);
		const content = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [Upgrade notes]",
			"",
			"Read before updating.",
			"",
			...releases,
		].join("\n");
		await withChangelogRepo(content, async (repoRoot, file) => {
			expect(await versions(file)).toEqual(["1.5.0", "1.4.0", "1.3.0", "1.2.0", "1.1.0", "1.0.0"]);

			await runChangelogFixer({ repoRoot });

			const kept = await versions(file);
			expect(kept).toEqual(["1.5.0", "1.4.0", "1.3.0", "1.2.0"]);
			expect(kept.length).toBeGreaterThan(RECENT_CHANGELOG_ENTRY_LIMIT);
			expect((await runChangelogFixer({ repoRoot, write: false })).changedFiles).toEqual([]);
		});
	});

	test("a release /changelog reads under a bare version heading keeps its notes", async () => {
		const content = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## 1.5.0",
			"",
			"### Fixed",
			"",
			"- Fix startup on Windows.",
			"",
			"## [1.4.0]",
			"",
			"### Fixed",
			"",
			"- Fix startup on Windows.",
			"",
		].join("\n");
		await withChangelogRepo(content, async (repoRoot, file) => {
			expect((await parseChangelog(file))[0]?.content).toContain("- Fix startup on Windows.");

			const result = await runChangelogFixer({ repoRoot });

			expect(result.changedFiles).toEqual([]);
			expect(await versions(file)).toEqual(["1.5.0", "1.4.0"]);
			expect((await parseChangelog(file))[0]?.content).toContain("- Fix startup on Windows.");
		});
	});
});
