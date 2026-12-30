/**
 * The release formatter (scripts/fix-changelogs.ts) and `/changelog` (src/utils/changelog.ts) read
 * the same CHANGELOG.md: a release `/changelog` shows is a release to the formatter, so the
 * formatter neither drops its notes nor counts another heading in its place. A note stays under the
 * heading it sits under, whatever hunk git put it in, and a section that is no release (such as
 * `## Upgrade notes`) keeps its notes, also under `--recover`. A release is the same release when a
 * date on its heading is added or changed, and a changelog git sees as renamed keeps its releases.
 * These rows run in the gate (the coding-agent suite); the formatter's own tests
 * (scripts/fix-changelogs.test.ts) do not.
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

/**
 * A one-commit repository holding `content` at `taggedPath` (coding-agent's CHANGELOG path unless
 * given), tagged as a release; `file` is coding-agent's CHANGELOG path in it.
 */
async function withChangelogRepo(
	content: string,
	run: (repoRoot: string, file: string, git: Git) => Promise<void>,
	taggedPath = changelogPath,
) {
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
		await Bun.write(path.join(repoRoot, taggedPath), content);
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

	test("a note added since the tag leaves a release whose heading's date was added or changed", async () => {
		const note = "- A note added after the release went out.";
		for (const [before, after] of [
			["## [1.4.0]", "## [1.4.0] - 2026-01-01"],
			["## 1.4.0", "## 1.4.0 - 2026-01-01"],
			["## 1.4.0 - 2025-12-31", "## 1.4.0 - 2026-01-01"],
		]) {
			const tagged = ["# Changelog", "", "## [Unreleased]", "", before, "", "### Fixed", "", "- Old fix.", ""].join(
				"\n",
			);
			await withChangelogRepo(tagged, async (repoRoot, file, git) => {
				await Bun.write(file, tagged.replace(before, after).replace("- Old fix.", `- Old fix.\n${note}`));
				await git("commit", "-am", "date the release and add a note");
				expect(await versions(file)).toEqual(["1.4.0"]);

				const result = await runChangelogFixer({ repoRoot });

				expect(result.changedFiles.map(changed => changed.promotedItems)).toEqual([1]);
				expect((await Bun.file(file).text()).split(after)[0]).toContain(note);
			});
		}
	});

	test("a changelog git sees as renamed keeps the releases it was tagged with, whatever its new path", async () => {
		const taggedPath = "packages/old-name/CHANGELOG.md";
		const note = "- A note added after the release went out.";
		const released = Array.from({ length: 30 }, (_, index) => `- Shipped fix number ${index}.`).join("\n");
		const tagged = ["# Changelog", "", "## [Unreleased]", "", "## [1.4.0]", "", "### Fixed", "", released, ""].join(
			"\n",
		);
		for (const [newPath, header] of [
			[changelogPath, `+++ b/${changelogPath}`],
			["packages/new name/CHANGELOG.md", "+++ b/packages/new name/CHANGELOG.md\t"],
			["packages/über/CHANGELOG.md", '+++ "b/packages/\\303\\274ber/CHANGELOG.md"'],
		]) {
			await withChangelogRepo(
				tagged,
				async (repoRoot, _file, git) => {
					const file = path.join(repoRoot, newPath);
					await fs.rm(path.join(repoRoot, taggedPath));
					await Bun.write(file, tagged.replace(released, `${released}\n${note}`));
					await git("add", "-A");
					await git("commit", "-m", "rename the package and add a note");
					const renames = (await git("diff", "--name-status", "-M", "-z", "v1.5.0")).text().split("\0");
					expect(renames.slice(1, 3)).toEqual([taggedPath, newPath]);
					const patch = (await git("diff", "-M", "--unified=0", "v1.5.0", "--", taggedPath, newPath)).text();
					expect(patch.split("\n")).toContain(header);

					const result = await runChangelogFixer({ repoRoot });

					expect(result.changedFiles.map(changed => changed.promotedItems)).toEqual([1]);
					const written = await Bun.file(file).text();
					expect(written.split("## [1.4.0]")[0]).toContain(note);
					expect(written.split("## [1.4.0]")[1]).toContain("- Shipped fix number 29.");
				},
				taggedPath,
			);
		}
	});

	test("--recover drops an [Unreleased] note that a tagged release holds", async () => {
		const note = "- Restart the remote worker.";
		const tagged = ["# Changelog", "", "## [Unreleased]", "", "## [1.3.0]", "", "### Fixed", "", note, ""].join("\n");
		const current = ["# Changelog", "", "## [Unreleased]", "", "### Fixed", "", note, ""].join("\n");
		await withChangelogRepo(tagged, async (repoRoot, file, git) => {
			await Bun.write(file, current);
			await git("commit", "-am", "add an unreleased note");

			const result = await runChangelogFixer({ repoRoot, recover: true });

			expect(result.changedFiles.map(changed => changed.droppedReleasedDuplicates)).toEqual([1]);
			expect((await Bun.file(file).text()).split("## [1.3.0]")[0]).not.toContain(note);
		});
	});

	test("--recover takes no note from a tagged section that is no release, to drop or to restore", async () => {
		const note = "- Restart the remote worker.";
		const later = "- Drain the queue before an upgrade.";
		const release = ["## [1.4.0]", "", "### Fixed", "", "- Old fix.", ""];
		const tagged = ["# Changelog", "", "## [Unreleased]", "", "## Upgrade notes", "", "### Fixed", "", note, ""];
		const current = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			note,
			"",
			"## Upgrade notes",
			"",
			"### Fixed",
			"",
			note,
			later,
			"",
		];
		await withChangelogRepo([...tagged, ...release].join("\n"), async (repoRoot, file, git) => {
			await Bun.write(file, [...current, ...release].join("\n"));
			await git("commit", "-am", "add an unreleased note and an upgrade note");

			const result = await runChangelogFixer({ repoRoot, recover: true });

			expect(result.changedFiles.map(changed => changed.droppedReleasedDuplicates)).toEqual([]);
			const written = await Bun.file(file).text();
			expect(written.split("## Upgrade notes")[0]).toContain(note);
			expect(written.split("## Upgrade notes")[1]?.split("## [1.4.0]")[0]).toContain(later);
		});
	});
});
