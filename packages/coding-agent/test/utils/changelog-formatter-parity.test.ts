/**
 * The release formatter (scripts/fix-changelogs.ts) and `/changelog` (src/utils/changelog.ts) read
 * the same CHANGELOG.md: a release `/changelog` shows is a release to the formatter, so the
 * formatter neither drops its notes nor counts another heading in its place. A note stays under the
 * heading it sits under, whatever hunk git put it in, and a section that is no release (such as
 * `## Upgrade notes`) keeps its notes, also under `--recover`. A release is the same release when a
 * date on its heading is added or changed, and a changelog git sees as renamed keeps its releases.
 * A changelog's notes move only on its own lines of the diff: never on a line another file adds or
 * removes, also not a file below a directory that took a renamed changelog's former path or that
 * held its new path at the tag, and not a file whose `diff --git` line reads the same as the
 * changelog's. No git setting of the repository or the user changes which lines of the diff are
 * the changelog's or which hunk holds them.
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

const formerPath = "packages/z-old/CHANGELOG.md";
const lateNote = "- A note added after the release went out.";
/** A changelog whose release 1.4.0 holds 25 notes: enough text for Git to see the file as renamed. */
const shipped = [
	"# Changelog",
	"",
	"## [Unreleased]",
	"",
	"## [1.4.0] - 2026-01-01",
	"",
	"### Fixed",
	"",
	"- Already-shipped first note.",
	...Array.from(
		{ length: 24 },
		(_, index) => `- Already-shipped note ${index + 2} with enough text to make Git recognize a rename.`,
	),
	"",
].join("\n");
/** A file that is no changelog, with a list item on the line of {@link shipped}'s first note. */
const siblingWithItemOnFirstNoteLine = `${"filler\n".repeat(shipped.split("\n").indexOf("- Already-shipped first note."))}- Unrelated addition outside the changelog.\n`;
const withLateNote = shipped.replace(/(- Already-shipped note 25 [^\n]*\n)/, `$1${lateNote}\n`);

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
			['packages/quo"te/CHANGELOG.md', '+++ "b/packages/quo\\"te/CHANGELOG.md"'],
			["packages/back\\slash/CHANGELOG.md", '+++ "b/packages/back\\\\slash/CHANGELOG.md"'],
			["packages/tab\there/CHANGELOG.md", '+++ "b/packages/tab\\there/CHANGELOG.md"'],
			["packages/[glob]*name/CHANGELOG.md", "+++ b/packages/[glob]*name/CHANGELOG.md"],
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
					const patch = (
						await git(
							"diff",
							"-M",
							"--unified=0",
							"v1.5.0",
							"--",
							`:(literal)${taggedPath}`,
							`:(literal)${newPath}`,
						)
					).text();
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

	test("a renamed changelog's notes stay when a file below its former path adds a list item", async () => {
		for (const [sibling, withOwnNote] of [
			["packages/z-old/ordinary/fixture.txt", false],
			[`${formerPath}/fixture.txt`, false],
			[`${formerPath}/fixture.txt`, true],
		] as const) {
			await withChangelogRepo(
				shipped,
				async (repoRoot, file, git) => {
					await fs.mkdir(path.dirname(file), { recursive: true });
					await git("mv", formerPath, changelogPath);
					if (withOwnNote) await Bun.write(file, withLateNote);
					// The sibling's list item sits on the line of the first shipped note in the changelog.
					await Bun.write(path.join(repoRoot, sibling), siblingWithItemOnFirstNoteLine);
					await git("add", "-A");
					await git("commit", "-m", "rename the changelog and add a sibling");
					const renames = (await git("diff", "--name-status", "-M", "-z", "v1.5.0")).text().split("\0");
					expect(renames[0]).toMatch(/^R\d+$/);
					expect(renames.slice(1, 3)).toEqual([formerPath, changelogPath]);
					// A literal pathspec for the former path selects a file below it.
					const scoped = (
						await git(
							"diff",
							"--name-only",
							"-M",
							"-z",
							"v1.5.0",
							"--",
							`:(literal)${changelogPath}`,
							`:(literal)${formerPath}`,
						)
					)
						.text()
						.split("\0");
					expect(scoped.includes(sibling)).toBe(sibling.startsWith(`${formerPath}/`));

					const result = await runChangelogFixer({ repoRoot });

					const written = await Bun.file(file).text();
					if (withOwnNote) {
						expect(result.changedFiles.map(changed => [changed.path, changed.promotedItems])).toEqual([
							[changelogPath, 1],
						]);
						expect(written.split("## [1.4.0]")[0]).toContain(lateNote);
					} else {
						expect(result.changedFiles).toEqual([]);
					}
					expect(written.split("## [1.4.0]")[1]).toContain("- Already-shipped first note.");
				},
				formerPath,
			);
		}
	});

	test("a renamed changelog promotes its new note when a file below its new path at the tag held the same note", async () => {
		const below = `${changelogPath}/fixture.txt`;
		await withChangelogRepo(
			shipped,
			async (repoRoot, file, git) => {
				await fs.mkdir(path.dirname(path.join(repoRoot, below)), { recursive: true });
				await Bun.write(path.join(repoRoot, below), `${lateNote}\n`);
				await git("add", "-A");
				await git("commit", "--amend", "-m", "release");
				await git("tag", "-f", "v1.5.0");
				await git("rm", "-r", "--quiet", "--", file);
				await fs.mkdir(path.dirname(file), { recursive: true });
				await git("mv", formerPath, changelogPath);
				await Bun.write(file, withLateNote);
				await git("add", "-A");
				await git("commit", "-m", "rename the changelog onto the directory's path and add a note");
				const statuses = (await git("diff", "--name-status", "-M", "-z", "v1.5.0")).text().split("\0");
				expect([statuses.slice(0, 2), statuses.slice(3, 5)]).toContainEqual(["D", below]);
				expect(statuses).toContain(formerPath);
				// A literal pathspec for the new path selects the file that sat below it.
				const scoped = (
					await git("diff", "--name-only", "-z", "v1.5.0", "--", `:(literal)${changelogPath}`)
				).text();
				expect(scoped.split("\0")).toContain(below);

				const result = await runChangelogFixer({ repoRoot });

				const [unreleased, released] = (await Bun.file(file).text()).split("## [1.4.0]");
				expect(result.changedFiles.map(changed => [changed.path, changed.promotedItems])).toEqual([
					[changelogPath, 1],
				]);
				expect(unreleased).toContain(lateNote);
				expect(released).toContain("- Already-shipped first note.");
			},
			formerPath,
		);
	});

	test("a note one changelog adds moves no note of another changelog", async () => {
		const otherPath = "packages/other/CHANGELOG.md";
		const other = shipped.replaceAll("Already-shipped", "Other package's shipped");
		await withChangelogRepo(shipped, async (repoRoot, file, git) => {
			await Bun.write(path.join(repoRoot, otherPath), other);
			await git("add", "-A");
			await git("commit", "--amend", "-m", "release");
			await git("tag", "-f", "v1.5.0");
			// The other changelog's new note lands on the line of coding-agent's first shipped note.
			const otherNote = "- A note only the other package's changelog adds.";
			await Bun.write(
				path.join(repoRoot, otherPath),
				other.replace(
					"- Other package's shipped first note.",
					`${otherNote}\n- Other package's shipped first note.`,
				),
			);
			await git("commit", "-am", "note in the other changelog");

			const result = await runChangelogFixer({ repoRoot });

			expect(result.changedFiles.map(changed => [changed.path, changed.promotedItems])).toEqual([[otherPath, 1]]);
			expect(await Bun.file(file).text()).toBe(shipped);
		});
	});

	test("a renamed changelog keeps its released notes when another rename prints the same patch header", async () => {
		// Git leaves a space in a path unquoted, so these two renames can open their patches with one
		// `diff --git` line; with `separate` in place of `segment` the two lines differ (the control).
		for (const word of ["segment", "separate"]) {
			const changedOld = "packages/original/CHANGELOG.md";
			const unchangedOld = `packages/original/CHANGELOG.md b/packages/${word}/CHANGELOG.md`;
			const changedNew = "packages/segment/CHANGELOG.md b/packages/final/CHANGELOG.md";
			const unchangedNew = "packages/final/CHANGELOG.md";
			const alpha = shipped.replaceAll("Already-shipped", "Alpha package's shipped");
			const victim = shipped.replaceAll("Already-shipped", "Victim package's shipped");
			await withChangelogRepo(
				alpha,
				async (repoRoot, _file, git) => {
					await Bun.write(path.join(repoRoot, unchangedOld), victim);
					await git("add", "-A");
					await git("commit", "--amend", "-m", "release");
					await git("tag", "-f", "v1.5.0");
					await Bun.write(path.join(repoRoot, changedNew), alpha.replace("- Alpha", `${lateNote}\n- Alpha`));
					await Bun.write(path.join(repoRoot, unchangedNew), victim);
					await git("rm", "--quiet", "--", changedOld, unchangedOld);
					await git("add", "-A");
					await git("commit", "-m", "rename both changelogs and add a note to one");
					const statuses = (await git("diff", "--name-status", "-M", "-z", "v1.5.0")).text().split("\0");
					expect([statuses.slice(0, 3), statuses.slice(3, 6)]).toContainEqual([
						"R100",
						unchangedOld,
						unchangedNew,
					]);
					const headers = (await git("diff", "-M", "--unified=0", "v1.5.0")).text().match(/^diff --git .+$/gm);
					expect(new Set(headers).size).toBe(word === "segment" ? 1 : 2);

					const result = await runChangelogFixer({ repoRoot });

					expect(result.changedFiles).toEqual([]);
					expect(await Bun.file(path.join(repoRoot, unchangedNew)).text()).toBe(victim);
				},
				changedOld,
			);
		}
	});

	test("a changelog renamed twice since the tag promotes only its own new note, whatever its final path", async () => {
		const otherPath = "packages/other/CHANGELOG.md";
		for (const destination of ["ordinary", "new name", "über", "[glob]*name"]) {
			const finalPath = `packages/${destination}/CHANGELOG.md`;
			await withChangelogRepo(
				shipped,
				async (repoRoot, _file, git) => {
					await Bun.write(
						path.join(repoRoot, otherPath),
						shipped.replaceAll("Already-shipped", "Different released"),
					);
					await git("add", "-A");
					await git("commit", "--amend", "-m", "release");
					await git("tag", "-f", "v1.5.0");
					for (const [from, to] of [
						[formerPath, "packages/intermediate/CHANGELOG.md"],
						["packages/intermediate/CHANGELOG.md", finalPath],
					]) {
						await fs.mkdir(path.dirname(path.join(repoRoot, to)), { recursive: true });
						await git("mv", from, to);
						await git("commit", "-m", `rename to ${to}`);
					}
					await Bun.write(path.join(repoRoot, finalPath), withLateNote);
					await git("commit", "-am", "a note after both renames");
					const renames = (await git("diff", "--name-status", "-M", "-z", "v1.5.0")).text().split("\0");
					expect(renames.slice(1, 3)).toEqual([formerPath, finalPath]);

					const result = await runChangelogFixer({ repoRoot });

					expect(result.changedFiles.map(changed => [changed.path, changed.promotedItems])).toEqual([
						[finalPath, 1],
					]);
					const [unreleased, released] = (await Bun.file(path.join(repoRoot, finalPath)).text()).split(
						"## [1.4.0]",
					);
					expect(unreleased).toContain(lateNote);
					expect(released).toContain("- Already-shipped first note.");
				},
				formerPath,
			);
		}
	});

	test("a changelog whose diff is only a mode change promotes nothing, and one marked binary is read as text", async () => {
		for (const change of ["mode", "binary"] as const) {
			await withChangelogRepo(shipped, async (repoRoot, file, git) => {
				if (change === "mode") {
					await git("config", "core.filemode", "true");
					await fs.chmod(file, 0o755);
				} else {
					await Bun.write(path.join(repoRoot, ".gitattributes"), `${changelogPath} -diff\n`);
					await Bun.write(file, withLateNote);
				}
				await git("add", "-A");
				await git("commit", "-m", `a ${change} change`);
				const patch = (await git("diff", "--unified=0", "v1.5.0", "--", changelogPath)).text();
				expect(patch).toContain(change === "mode" ? "new mode 100755" : "Binary files");
				expect(patch).not.toContain("\n@@ ");

				const result = await runChangelogFixer({ repoRoot });

				const [unreleased, released] = (await Bun.file(file).text()).split("## [1.4.0]");
				expect(result.changedFiles.reduce((sum, changed) => sum + changed.promotedItems, 0)).toBe(
					change === "mode" ? 0 : 1,
				);
				expect(unreleased.includes(lateNote)).toBe(change === "binary");
				expect(released).toContain("- Already-shipped first note.");
			});
		}
	});

	test("the repository's diff prefix and path quoting settings change no promotion", async () => {
		const newPath = "packages/über/CHANGELOG.md";
		await withChangelogRepo(
			shipped,
			async (repoRoot, _file, git) => {
				await git("config", "diff.noprefix", "true");
				await git("config", "diff.mnemonicPrefix", "true");
				await git("config", "core.quotePath", "false");
				await fs.mkdir(path.dirname(path.join(repoRoot, newPath)), { recursive: true });
				await git("mv", formerPath, newPath);
				await Bun.write(path.join(repoRoot, newPath), withLateNote);
				await git("add", "-A");
				await git("commit", "-m", "rename the changelog and add a note");
				const patch = (await git("diff", "-M", "--unified=0", "v1.5.0")).text();
				expect(patch.split("\n")).toContain(`diff --git ${formerPath} ${newPath}`);

				const result = await runChangelogFixer({ repoRoot });

				expect(result.changedFiles.map(changed => [changed.path, changed.promotedItems])).toEqual([[newPath, 1]]);
				expect((await Bun.file(path.join(repoRoot, newPath)).text()).split("## [1.4.0]")[0]).toContain(lateNote);
			},
			formerPath,
		);
	});

	test("the repository's hunk settings fuse no hunks of a changelog's diff", async () => {
		// A late note four lines above a typo fix: two hunks, unless a setting fuses them into one.
		const lateAndTypo = shipped
			.replace("- Already-shipped note 3 with", `${lateNote}\n- Already-shipped note 3 with`)
			.replace("note 6 with", "note 6, typo fixed, with");
		for (const [config, fuses] of [
			[[], false],
			[[["diff.context", "5"]], false],
			[[["diff.interHunkContext", "5"]], true],
		] as const) {
			await withChangelogRepo(shipped, async (repoRoot, file, git) => {
				await Bun.write(file, lateAndTypo);
				await git("commit", "-am", "a late note and a typo fix");
				for (const [key, value] of config) await git("config", key, value);
				const hunks = (await git("diff", "--unified=0", "v1.5.0")).text().match(/^@@ /gm) ?? [];
				expect(hunks).toHaveLength(fuses ? 1 : 2);

				const result = await runChangelogFixer({ repoRoot });

				const [unreleased, released] = (await Bun.file(file).text()).split("## [1.4.0]");
				expect(result.changedFiles.map(changed => [changed.path, changed.promotedItems])).toEqual([
					[changelogPath, 1],
				]);
				expect(unreleased).toContain(lateNote);
				expect(released).toContain("note 6, typo fixed, with");
			});
		}
	});

	test("the repository's diff algorithm and slider settings change no promotion", async () => {
		const release = (sections: string[][]) =>
			[
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"## [1.4.0] - 2026-01-01",
				"",
				...sections.flat(),
				"## [1.3.0] - 2025-12-01",
				"",
				"### Fixed",
				"",
				"- Old fix.",
				"",
			].join("\n");
		const added = ["### Added", "", "- Add A.", ""];
		const tagged = release([["### Fixed", "", "- Fix A.", "- Fix B.", ""], added]);
		// The subsections swap places and a late note joins the fixes: Git's algorithms tell this apart.
		const current = release([added, ["### Fixed", "", "- Fix A.", lateNote, "- Fix B.", ""]]);
		const hunkLines = async (git: Git) =>
			(await git("diff", "--unified=0", "v1.5.0")).text().match(/^@@ .*$/gm) ?? [];
		await withChangelogRepo(tagged, async (repoRoot, file, git) => {
			await Bun.write(file, current);
			await git("commit", "-am", "swap the subsections and add a late note");
			const plain = await hunkLines(git);
			await git("config", "diff.algorithm", "patience");
			await git("config", "diff.indentHeuristic", "false");
			expect(await hunkLines(git)).not.toEqual(plain);

			const result = await runChangelogFixer({ repoRoot });

			const [unreleased, released] = (await Bun.file(file).text()).split("## [1.4.0]");
			expect(result.changedFiles.map(changed => [changed.path, changed.promotedItems])).toEqual([
				[changelogPath, 1],
			]);
			expect(unreleased).toContain(lateNote);
			expect(released).toContain("- Fix A.\n- Fix B.");
		});
	});

	test("the repository's settings that hide or rewrite a changelog's text change no promotion", async () => {
		const cases: [string, (repoRoot: string, git: Git) => Promise<void>, (patch: string) => boolean][] = [
			[
				"a binary attribute from core.attributesFile",
				async (repoRoot, git) => {
					const attributes = path.join(repoRoot, ".git", "user-attributes");
					await Bun.write(attributes, "*.md -diff\n");
					await git("config", "core.attributesFile", attributes);
				},
				patch => patch.includes("Binary files"),
			],
			[
				"a textconv driver that drops blank lines",
				async (repoRoot, git) => {
					await Bun.write(path.join(repoRoot, ".git", "info", "attributes"), "*.md diff=squeeze\n");
					await git("config", "diff.squeeze.textconv", "grep -v '^$'");
				},
				patch => patch.includes("@@ -29,0 +30 @@"),
			],
			[
				"an external diff",
				async (_repoRoot, git) => {
					await git("config", "diff.external", "true");
				},
				patch => !patch.includes("@@"),
			],
			[
				"colour",
				async (_repoRoot, git) => {
					await git("config", "color.ui", "always");
				},
				patch => patch.includes("\u001b["),
			],
		];
		for (const [, configure, changesPatch] of cases) {
			await withChangelogRepo(shipped, async (repoRoot, file, git) => {
				await Bun.write(file, withLateNote);
				await git("commit", "-am", "a late note");
				await configure(repoRoot, git);
				expect(changesPatch((await git("diff", "--unified=0", "v1.5.0")).text())).toBe(true);

				const result = await runChangelogFixer({ repoRoot });

				const [unreleased, released] = (await Bun.file(file).text()).split("## [1.4.0]");
				expect(result.changedFiles.map(changed => [changed.path, changed.promotedItems])).toEqual([
					[changelogPath, 1],
				]);
				expect(unreleased).toContain(lateNote);
				expect(released).toContain("- Already-shipped note 25 with");
			});
		}
	});

	test("the repository's rename limit loses no rename", async () => {
		const otherFormer = "packages/y-old/CHANGELOG.md";
		const renamedPath = "packages/a-new/CHANGELOG.md";
		const otherRenamed = "packages/b-new/CHANGELOG.md";
		const other = shipped.replaceAll("Already-shipped", "Other package's shipped");
		await withChangelogRepo(
			shipped,
			async (repoRoot, _file, git) => {
				await Bun.write(path.join(repoRoot, otherFormer), other);
				await git("add", "-A");
				await git("commit", "--amend", "-m", "release");
				await git("tag", "-f", "v1.5.0");
				// Two renames with an edit each, so Git must compare contents to find them.
				await git("rm", "--quiet", "--", formerPath, otherFormer);
				await Bun.write(path.join(repoRoot, renamedPath), withLateNote);
				await Bun.write(
					path.join(repoRoot, otherRenamed),
					other.replace("note 6 with", "note 6, typo fixed, with"),
				);
				await git("add", "-A");
				await git("commit", "-m", "rename both changelogs and edit each");
				await git("config", "diff.renameLimit", "1");
				expect((await git("diff", "--name-status", "-M", "v1.5.0")).text()).not.toMatch(/^R/m);

				const result = await runChangelogFixer({ repoRoot });

				expect(result.changedFiles.map(changed => [changed.path, changed.promotedItems])).toEqual([
					[renamedPath, 1],
				]);
				const [unreleased, released] = (await Bun.file(path.join(repoRoot, renamedPath)).text()).split(
					"## [1.4.0]",
				);
				expect(unreleased).toContain(lateNote);
				expect(released).toContain("- Already-shipped first note.");
			},
			formerPath,
		);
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
