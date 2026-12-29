/**
 * The release formatter (scripts/fix-changelogs.ts) and `/changelog` (src/utils/changelog.ts) read
 * the same CHANGELOG.md: a release `/changelog` shows is a release to the formatter, so the
 * formatter neither drops its notes nor counts another heading in its place. A note stays under the
 * heading it sits under, whatever hunk git put it in, and a section that is no release (such as
 * `## Upgrade notes`) keeps its notes. These rows run in the gate (the coding-agent suite); the
 * formatter's own tests (scripts/fix-changelogs.test.ts) do not.
 */

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { fixChangelogContent, runChangelogFixer } from "../../../../scripts/fix-changelogs";
import { parseChangelog, RECENT_CHANGELOG_ENTRY_LIMIT } from "../../src/utils/changelog";

const changelogPath = "packages/coding-agent/CHANGELOG.md";

type Git = (...args: string[]) => Promise<{ text(): string }>;

/** A one-commit repository holding `content` at coding-agent's CHANGELOG path, tagged as a release. */
async function withChangelogRepo(content: string, run: (repoRoot: string, file: string, git: Git) => Promise<void>) {
	const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "changelog-parity-"));
	try {
		const git: Git = async (...args: string[]) =>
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
		await run(repoRoot, file, git);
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

	test("a release cut since the tag keeps its note, in one hunk with its heading and in another", async () => {
		const note = "- Upgrade a remote worker before restarting it.";
		const tagged = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Existing work.",
			"",
			"## [1.4.0]",
			"",
			"### Fixed",
			"",
			"- Old fix.",
			"",
		].join("\n");
		const cuts = [
			{ sameHunk: true, cut: tagged.replace("## [1.4.0]", `## 1.5.0\n\n### Fixed\n\n${note}\n\n## [1.4.0]`) },
			{
				sameHunk: false,
				cut: tagged
					.replace("### Fixed", "## 1.5.0\n\n### Fixed")
					.replace("- Existing work.", `- Existing work.\n${note}`),
			},
		];
		for (const { sameHunk, cut } of cuts) {
			await withChangelogRepo(tagged, async (repoRoot, file, git) => {
				await Bun.write(file, cut);
				await git("commit", "-am", "release 1.5.0");
				const hunks = (await git("diff", "--unified=0", "v1.5.0", "--", changelogPath)).text().split("\n@@ ");
				expect(hunks.find(hunk => hunk.includes(`+${note}`))?.includes("+## 1.5.0")).toBe(sameHunk);
				expect((await parseChangelog(file))[0]?.content).toContain(note);

				const result = await runChangelogFixer({ repoRoot });

				expect(result.changedFiles).toEqual([]);
				expect((await parseChangelog(file))[0]?.content).toContain(note);
			});
		}
	});

	test("a note under a heading that is no release stays there, bracketed or bare", async () => {
		const note = "- Upgrade a remote worker before restarting it.";
		for (const heading of ["## [Upgrade notes]", "## Upgrade notes"]) {
			const content = [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				heading,
				"",
				"### Fixed",
				"",
				note,
				"",
				"## [1.4.0]",
				"",
				"### Fixed",
				"",
				note,
				"",
			].join("\n");
			// The exported form with no baseline set counts every release as released; a note added
			// under the section that is none still stays (the CLI's baseline holds release titles only).
			const pure = fixChangelogContent(content, new Set([content.split("\n").indexOf(note) + 1]));
			expect(pure.promotedItems).toBe(0);
			expect(pure.content).toBe(content);

			await withChangelogRepo(content, async (repoRoot, file) => {
				const result = await runChangelogFixer({ repoRoot });

				expect(result.changedFiles).toEqual([]);
				const written = await Bun.file(file).text();
				expect(written.slice(written.indexOf(heading), written.indexOf("## [1.4.0]"))).toContain(note);
				expect(await versions(file)).toEqual(["1.4.0"]);
			});
		}
	});

	test("an [Unreleased] note stays when only a section that is no release holds the same note", async () => {
		const note = "- Upgrade a remote worker before restarting it.";
		for (const heading of ["## [Upgrade notes]", "## Upgrade notes"]) {
			const content = [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				note,
				"",
				heading,
				"",
				"### Fixed",
				"",
				note,
				"",
				"## [1.4.0]",
				"",
				"### Fixed",
				"",
				"- Old fix.",
				"",
			].join("\n");
			await withChangelogRepo(content, async (repoRoot, file) => {
				const result = await runChangelogFixer({ repoRoot });

				expect(result.changedFiles).toEqual([]);
				const written = await Bun.file(file).text();
				expect(written.slice(0, written.indexOf(heading))).toContain(note);
			});
		}
	});
});
