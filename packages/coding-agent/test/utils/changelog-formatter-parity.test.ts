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
 * The gate (`--check`) reads its late notes against refs/clog only when HEAD's history holds it,
 * else against the newest v* tag merged into HEAD, and reads UNKNOWN naming each changelog it could
 * not read that way, never clean. It reads the changelogs as committed, or where a file on disk
 * differs, the bytes on disk through a tree of them, so no clean filter changes what it reads; no
 * GIT_* variable but those that locate the repository reaches its git calls, and git reads no
 * replacement object. A changelog whose bytes are not UTF-8 text is UNKNOWN, and never rewritten,
 * also when its copy at a tag `--recover` reads is not UTF-8 text or a blob git cannot read (a tag
 * whose tree does not hold it has no copy), or when its diff since the baseline adds a note under a
 * release heading and its copy at the baseline is not UTF-8 text.
 * `--recover` takes refs/clog as the bound of its tags only when HEAD's history holds it, and reads
 * each tag as refs/tags/<name> exactly, or names it. A CRLF or a lone CR is a line break, as LF is,
 * write mode keeps a changelog's CRLF line breaks, and the size ceiling is that of the file as
 * written. A collapse's footer links a commit whose copy holds every line the collapse cuts (the
 * last that changed the file, or a tag `--recover` read); with none, the changelog is UNKNOWN and
 * left as it is. A `--recover` that leaves a changelog UNKNOWN does not advise `--pin`, which
 * would keep a later `--recover` from reading that changelog's older tags.
 * These rows run in the gate (the coding-agent suite); the formatter's own tests
 * (scripts/fix-changelogs.test.ts) do not.
 */

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import {
	collectPromotableAddedItemLines,
	fixChangelogContent,
	MAX_CHANGELOG_BYTES,
	runChangelogFixer,
} from "../../../../scripts/fix-changelogs";
import { parseChangelog, RECENT_CHANGELOG_ENTRY_LIMIT } from "../../src/utils/changelog";

const changelogPath = "packages/coding-agent/CHANGELOG.md";

type Git = (...args: string[]) => Promise<{ text(): string; stdout: Buffer }>;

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
	content: string | Uint8Array,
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

const formatterPath = path.join(import.meta.dir, "../../../../scripts/fix-changelogs.ts");

/** This process's environment without any `GIT_*` variable, plus `extra`. */
function environmentWith(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
	const environment: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined && !name.toUpperCase().startsWith("GIT_")) environment[name] = value;
	}
	return { ...environment, ...extra };
}

/** The formatter's command line, as the gate runs it, in `repoRoot` with `extra` in its environment. */
async function runFormatter(repoRoot: string, args: readonly string[], extra: Readonly<Record<string, string>> = {}) {
	const child = Bun.spawn([process.execPath, formatterPath, ...args], {
		cwd: repoRoot,
		env: environmentWith(extra),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { exitCode, stdout, stderr };
}

/**
 * Gives `file` a later mtime (same bytes), so that git reads it again, through any clean filter,
 * rather than taking the index's copy of a file whose stat matches the index. Without it, git's
 * view of a file committed in the same second differs from that of one committed earlier.
 */
async function restat(file: string) {
	const later = new Date(Date.now() + 10_000);
	await fs.utimes(file, later, later);
}

/** Git in `repoRoot` with `extra` in its environment and no user or system config; never throws. */
async function gitWith(repoRoot: string, extra: Readonly<Record<string, string>>, ...args: string[]) {
	return $`git ${args}`
		.cwd(repoRoot)
		.env(environmentWith({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...extra }))
		.quiet()
		.nothrow();
}

/** Commits on a branch off HEAD a changelog that holds `content`, points refs/clog at it, and returns to main. */
async function pinOffHistory(file: string, git: Git, content: string) {
	await git("checkout", "--quiet", "-b", "side");
	await Bun.write(file, content);
	await git("commit", "-am", "a rewrite on another line of history");
	await git("update-ref", "refs/clog", "HEAD");
	await git("checkout", "--quiet", "main");
}

/** {@link withLateNote} with a release 9.9.9 above 1.4.0: what refs/clog holds on another line of history. */
const withSideRelease = withLateNote.replace(
	"## [1.4.0]",
	"## [9.9.9] - 2026-02-01\n\n### Fixed\n\n- Side fix.\n\n## [1.4.0]",
);

describe("the gate's late-note baseline and what it reads", () => {
	test("a refs/clog off HEAD's history is no baseline: the newest tag merged into HEAD is, and a late note reads red", async () => {
		await withChangelogRepo(shipped, async (repoRoot, file, git) => {
			await pinOffHistory(file, git, withSideRelease);
			await Bun.write(file, withLateNote);
			await git("commit", "-am", "a late note");
			expect((await gitWith(repoRoot, {}, "merge-base", "--is-ancestor", "refs/clog", "HEAD")).exitCode).toBe(1);

			const checked = await runFormatter(repoRoot, ["--check"]);

			expect(checked.exitCode).toBe(1);
			expect(checked.stdout).toMatch(
				/^Late-note baseline: v1\.5\.0 \(the newest v\* tag merged into HEAD; refs\/clog [0-9a-f]{12} is not in HEAD's history\)\.$/m,
			);
			expect(checked.stdout).toContain(`  ${changelogPath}: 1 promoted item(s)`);
			expect((await runChangelogFixer({ repoRoot, write: false })).since).toBe("v1.5.0");
		});
	}, 60_000);

	test("a refs/clog in HEAD's history and newer than the tag is the baseline: a note before it stays, one after it moves", async () => {
		const restored = "- Restored by a recovery.";
		const later = "- A note added after the recovery.";
		const recovered = shipped.replace(
			"- Already-shipped first note.\n",
			`- Already-shipped first note.\n${restored}\n`,
		);
		await withChangelogRepo(shipped, async (repoRoot, file, git) => {
			await Bun.write(file, recovered);
			await git("commit", "-am", "a recovery");
			await git("update-ref", "refs/clog", "HEAD");
			await Bun.write(file, recovered.replace(/(- Already-shipped note 25 [^\n]*\n)/, `$1${later}\n`));
			await git("commit", "-am", "a note added after the recovery");

			const checked = await runFormatter(repoRoot, ["--check"]);
			const result = await runChangelogFixer({ repoRoot });

			expect(checked.exitCode).toBe(1);
			expect(checked.stdout).toContain(`  ${changelogPath}: 1 promoted item(s)`);
			expect(result.since).toBe("refs/clog");
			expect(result.changedFiles.map(changed => [changed.path, changed.promotedItems])).toEqual([
				[changelogPath, 1],
			]);
			const [unreleased, released] = (await Bun.file(file).text()).split("## [1.4.0]");
			expect(unreleased).toContain(later);
			expect(released).toContain(restored);
		});
	}, 60_000);

	test("with no baseline the gate reads UNKNOWN naming each changelog, and never clean", async () => {
		const duplicateHeading = withLateNote.replace("### Fixed\n", "### Fixed\n\n### Fixed\n");
		const cases: [string, ((file: string, git: Git) => Promise<void>) | null, string[], RegExp, string][] = [
			[
				"no tag and no refs/clog",
				async (_file, git) => {
					await git("tag", "-d", "v1.5.0");
				},
				[],
				/there is no refs\/clog and no v\* tag is merged into HEAD/,
				withLateNote,
			],
			[
				"a refs/clog off HEAD's history and no tag",
				async (file, git) => {
					await pinOffHistory(file, git, withSideRelease);
					await git("tag", "-d", "v1.5.0");
				},
				[],
				/refs\/clog [0-9a-f]{12} is not in HEAD's history and no v\* tag is merged into HEAD/,
				withLateNote,
			],
			["--since naming no commit", null, ["--since", "v9.9.9"], /--since v9\.9\.9 names no commit/, withLateNote],
			[
				"no tag, and an empty heading to remove",
				async (_file, git) => {
					await git("tag", "-d", "v1.5.0");
				},
				[],
				/there is no refs\/clog and no v\* tag is merged into HEAD/,
				duplicateHeading,
			],
		];
		for (const [, unpin, args, reason, current] of cases) {
			await withChangelogRepo(shipped, async (repoRoot, file, git) => {
				if (unpin) await unpin(file, git);
				await Bun.write(file, current);
				await git("commit", "-am", "a late note");

				const checked = await runFormatter(repoRoot, ["--check", ...args]);
				const result = await runChangelogFixer({ repoRoot, since: args[1], write: false });

				const unknown = checked.stdout.split("\n").filter(line => line.startsWith("UNKNOWN: "));
				expect(unknown).toHaveLength(1);
				expect(unknown[0]).toStartWith(`UNKNOWN: ${changelogPath}: late notes not read: `);
				expect(unknown[0]).toMatch(reason);
				expect(checked.stdout).not.toContain("already clean");
				expect(checked.exitCode).toBe(current === duplicateHeading ? 1 : 2);
				expect(result.unreadChangelogs.map(unread => unread.path)).toEqual([changelogPath]);
				expect(result.since).toBeUndefined();
			});
		}
	}, 60_000);

	test("a changelog with no file at the baseline reads UNKNOWN by name, beside the changelogs read", async () => {
		const newPackage = "packages/new-package/CHANGELOG.md";
		await withChangelogRepo(shipped, async (repoRoot, file, git) => {
			await Bun.write(path.join(repoRoot, newPackage), withLateNote.replaceAll("Already-shipped", "New package's"));
			await git("add", "-A");
			await git("commit", "-m", "a package new since the release");

			const clean = await runFormatter(repoRoot, ["--check"]);
			await Bun.write(file, withLateNote);
			await git("commit", "-am", "a late note");
			const late = await runFormatter(repoRoot, ["--check"]);

			for (const [checked, exitCode] of [
				[clean, 2],
				[late, 1],
			] as const) {
				expect(checked.stdout.split("\n").filter(line => line.startsWith("UNKNOWN: "))).toEqual([
					`UNKNOWN: ${newPackage}: late notes not read: it has no file at v1.5.0.`,
				]);
				expect(checked.stdout).not.toContain("already clean");
				expect(checked.exitCode).toBe(exitCode);
			}
			expect(late.stdout).toContain(`  ${changelogPath}: 1 promoted item(s)`);
		});
	}, 60_000);

	test("a clean filter changes nothing the formatter reads: the commit, or the bytes on disk where they differ from it", async () => {
		// One filter hides the late note from git's view of the working tree, one shifts its line.
		for (const [clean, seen] of [
			["sed '/went out/d'", (patch: string) => !patch.includes(`+${lateNote}`)],
			["grep -v '^$'", (patch: string) => /^@@ -\S+ \+30 @@/m.test(patch)],
		] as const) {
			const filter = async (repoRoot: string, git: Git) => {
				await Bun.write(path.join(repoRoot, ".git", "info", "attributes"), "*.md filter=fixture\n");
				await git("config", "filter.fixture.clean", clean);
			};
			await withChangelogRepo(shipped, async (repoRoot, file, git) => {
				await Bun.write(file, withLateNote);
				await git("commit", "-am", "a late note");
				await filter(repoRoot, git);
				await restat(file);
				expect(seen((await git("diff", "--unified=0", "v1.5.0")).text())).toBe(true);

				const checked = await runFormatter(repoRoot, ["--check"]);

				expect(checked.exitCode).toBe(1);
				expect(checked.stdout).toContain(`  ${changelogPath}: 1 promoted item(s)`);
			});
			await withChangelogRepo(shipped, async (repoRoot, file, git) => {
				await filter(repoRoot, git);
				await Bun.write(file, withLateNote);
				expect(seen((await git("diff", "--unified=0", "v1.5.0")).text())).toBe(true);

				const checked = await runFormatter(repoRoot, ["--check"]);
				const written = await runFormatter(repoRoot, []);

				expect(checked.exitCode).toBe(1);
				expect(checked.stdout).toContain(`  ${changelogPath}: 1 promoted item(s)`);

				expect(written.exitCode).toBe(0);
				const [unreleased, released] = (await Bun.file(file).text()).split("## [1.4.0]");
				expect(unreleased).toContain(lateNote);
				expect(released).toContain("- Already-shipped note 25 with");
				expect(released).not.toContain(lateNote);
			});
		}
	}, 60_000);

	test("--check names each changelog it read from the working copy, and none when the disk equals HEAD", async () => {
		const otherPath = "packages/tui/CHANGELOG.md";
		const secondNote = "- A second note, not committed.";
		await withChangelogRepo(shipped, async (repoRoot, file, git) => {
			// Another changelog in the release, unchanged since: it is never named.
			await Bun.write(path.join(repoRoot, otherPath), shipped);
			await git("add", "-A");
			await git("commit", "--amend", "--no-edit");
			await git("tag", "-f", "v1.5.0");
			await Bun.write(file, withLateNote);
			await git("commit", "-am", "a late note");

			const committed = await runFormatter(repoRoot, ["--check"]);
			await Bun.write(file, withLateNote.replace(`${lateNote}\n`, `${lateNote}\n${secondNote}\n`));
			const uncommitted = await runFormatter(repoRoot, ["--check"]);

			const named = (stdout: string) =>
				stdout.split("\n").filter(line => line.startsWith("Read from the working copy"));
			expect(committed.exitCode).toBe(1);
			expect(committed.stdout).toContain(`  ${changelogPath}: 1 promoted item(s)`);
			expect(named(committed.stdout)).toEqual([]);
			expect(uncommitted.exitCode).toBe(1);
			expect(uncommitted.stdout).toContain(`  ${changelogPath}: 2 promoted item(s)`);
			expect(named(uncommitted.stdout)).toEqual([
				`Read from the working copy (differs from HEAD): ${changelogPath}`,
			]);
		});
	}, 60_000);

	test("--check reads a changelog missing on disk from HEAD: a late note there fails, a clean copy passes", async () => {
		const otherPath = "packages/tui/CHANGELOG.md";
		for (const [committedText, exitCode] of [
			[withLateNote, 1],
			[shipped, 0],
		] as const) {
			await withChangelogRepo(shipped, async (repoRoot, file, git) => {
				// Another changelog in the release stays on disk, so a run that skipped the missing one
				// would read clean.
				await Bun.write(path.join(repoRoot, otherPath), shipped);
				await git("add", "-A");
				await git("commit", "--amend", "--no-edit");
				await git("tag", "-f", "v1.5.0");
				if (committedText !== shipped) {
					await Bun.write(file, committedText);
					await git("commit", "-am", "a late note");
				}
				await fs.rm(file);

				const checked = await runFormatter(repoRoot, ["--check"]);

				expect(checked.stdout).toContain(`Read from HEAD (missing in the working copy): ${changelogPath}`);
				expect(checked.exitCode).toBe(exitCode);
				expect(checked.stdout).toContain(
					exitCode === 1 ? `  ${changelogPath}: 1 promoted item(s)` : "Changelogs already clean since v1.5.0.",
				);
			});
		}
	}, 60_000);

	test("--check reads UNKNOWN, exit 2, when HEAD's copy cannot be read: a blob gone from the object store, no HEAD", async () => {
		await withChangelogRepo(shipped, async (repoRoot, file, git) => {
			await Bun.write(file, withLateNote);
			await git("commit", "-am", "a late note");
			const blob = (await git("rev-parse", `HEAD:${changelogPath}`)).text().trim();
			await fs.rm(file);
			await fs.rm(path.join(repoRoot, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
			// The instrument: git itself cannot read HEAD's copy.
			expect((await gitWith(repoRoot, {}, "cat-file", "blob", `HEAD:${changelogPath}`)).exitCode).not.toBe(0);

			const checked = await runFormatter(repoRoot, ["--check"]);

			expect(checked.exitCode).toBe(2);
			expect(checked.stdout).toMatch(
				new RegExp(`^UNKNOWN: ${changelogPath}: late notes not read: its text could not be read: `, "m"),
			);
			expect(checked.stdout).not.toContain("already clean");
		});
		const unborn = await fs.mkdtemp(path.join(os.tmpdir(), "changelog-parity-unborn-"));
		try {
			await gitWith(unborn, {}, "init", "-b", "main");
			await Bun.write(path.join(unborn, changelogPath), withLateNote);
			expect((await gitWith(unborn, {}, "rev-parse", "--verify", "HEAD")).exitCode).not.toBe(0);

			const checked = await runFormatter(unborn, ["--check"]);

			expect(checked.exitCode).toBe(2);
			expect(checked.stdout).not.toContain("already clean");
		} finally {
			await fs.rm(unborn, { recursive: true, force: true });
		}
	}, 60_000);

	test("no replacement object (git replace) changes what --check reads: the tag's commit, or HEAD's blob", async () => {
		// A local replacement for the tag's commit, whose tree holds the late note, so git sees no change
		// since the tag: the note committed, or only on disk. Or for HEAD's blob of the changelog, the
		// shipped text. Each also with the caller's GIT_NO_REPLACE_OBJECTS, which the formatter drops.
		for (const replaced of [
			"the tag's commit, a committed note",
			"the tag's commit, a note on disk",
			"HEAD's blob",
		]) {
			await withChangelogRepo(shipped, async (repoRoot, file, git) => {
				await Bun.write(file, withLateNote);
				let lateTree: string;
				if (replaced === "the tag's commit, a note on disk") {
					await git("add", changelogPath);
					lateTree = (await git("write-tree")).text().trim();
					await git("reset", "--quiet");
				} else {
					await git("commit", "-am", "a late note");
					lateTree = (await git("rev-parse", "HEAD^{tree}")).text().trim();
				}
				if (replaced === "HEAD's blob") {
					const lateBlob = (await git("rev-parse", `HEAD:${changelogPath}`)).text().trim();
					await git("replace", lateBlob, (await git("rev-parse", `v1.5.0:${changelogPath}`)).text().trim());
					// The instrument: git reads the shipped text as HEAD's.
					expect((await git("cat-file", "blob", `HEAD:${changelogPath}`)).text()).not.toContain(lateNote);
				} else {
					const alternate = (await git("commit-tree", lateTree, "-m", "an alternate release")).text().trim();
					await git("replace", (await git("rev-parse", "v1.5.0")).text().trim(), alternate);
					// The instrument: git reads the late note as the tag's.
					expect((await git("show", `v1.5.0:${changelogPath}`)).text()).toContain(lateNote);
				}
				expect((await git("--no-replace-objects", "show", `v1.5.0:${changelogPath}`)).text()).not.toContain(
					lateNote,
				);

				const environments: Record<string, string>[] = [{}, { GIT_NO_REPLACE_OBJECTS: "1" }];
				for (const extra of environments) {
					const checked = await runFormatter(repoRoot, ["--check"], extra);

					expect(checked.exitCode).toBe(1);
					expect(checked.stdout).toContain(`  ${changelogPath}: 1 promoted item(s)`);
				}
			});
		}
	}, 60_000);

	test("a changelog whose bytes are not UTF-8 text is UNKNOWN and never rewritten: a working-tree-encoding of UTF-16LE or ISO-8859-1", async () => {
		// UTF-16LE writes this ASCII text with a NUL in every other byte, which is valid UTF-8;
		// ISO-8859-1 writes the é of this note as one byte, which is not.
		const accented = withLateNote.replace(lateNote, "- A note added after the release went out, for the café.");
		for (const [encoding, bytesOf, committedText] of [
			["UTF-16LE", "utf16le", withLateNote],
			["ISO-8859-1", "latin1", accented],
		] as const) {
			await withChangelogRepo(shipped, async (repoRoot, file, git) => {
				await Bun.write(file, committedText);
				await git("commit", "-am", "a late note");
				await Bun.write(
					path.join(repoRoot, ".git", "info", "attributes"),
					`${changelogPath} working-tree-encoding=${encoding}\n`,
				);
				await fs.rm(file);
				await git("checkout", "HEAD", "--", changelogPath);
				const before = await Bun.file(file).bytes();
				// The instrument: the file on disk is the committed text in that encoding, and git sees it as HEAD's.
				expect(Buffer.from(before).equals(Buffer.from(committedText, bytesOf))).toBe(true);
				expect(Buffer.from(before).equals(Buffer.from(committedText, "utf8"))).toBe(false);
				expect((await git("hash-object", `--path=${changelogPath}`, changelogPath)).text().trim()).toBe(
					(await git("rev-parse", `HEAD:${changelogPath}`)).text().trim(),
				);

				const checked = await runFormatter(repoRoot, ["--check"]);
				const written = await runFormatter(repoRoot, []);

				for (const run of [checked, written]) {
					expect(run.exitCode).toBe(2);
					expect(run.stdout).toMatch(
						new RegExp(`^UNKNOWN: ${changelogPath}: late notes not read: its text could not be read: `, "m"),
					);
					expect(run.stdout).not.toContain("already clean");
				}
				expect(await Bun.file(file).bytes()).toEqual(before);
			});
		}
	}, 60_000);

	test("--recover bounds its tags by refs/clog only when HEAD's history holds it: one off it hides no release", async () => {
		// The release 1.4.0 the tag holds is gone from the changelog committed since.
		const lost = "# Changelog\n\n## [Unreleased]\n";
		for (const pin of ["no refs/clog", "a refs/clog in HEAD's history", "a refs/clog off HEAD's history"]) {
			await withChangelogRepo(shipped, async (repoRoot, file, git) => {
				if (pin === "a refs/clog in HEAD's history") await git("update-ref", "refs/clog", "v1.5.0");
				if (pin === "a refs/clog off HEAD's history") await pinOffHistory(file, git, withSideRelease);
				await Bun.write(file, lost);
				await git("commit", "-am", "release 1.4.0 lost");
				// The instrument: a refs/clog off HEAD's history is in no tag HEAD holds.
				const contains = pin === "no refs/clog" ? [] : ["--contains=refs/clog"];
				const bounded = await git(
					"for-each-ref",
					"--merged=HEAD",
					...contains,
					"--format=%(refname)",
					"refs/tags/",
				);
				expect(bounded.text().trim()).toBe(pin === "a refs/clog off HEAD's history" ? "" : "refs/tags/v1.5.0");

				const checked = await runFormatter(repoRoot, ["--recover", "--check"]);
				const result = await runChangelogFixer({ repoRoot, recover: true });

				expect(checked.exitCode).toBe(1);
				expect(checked.stdout).toContain(`  ${changelogPath}: `);
				expect(checked.stdout).not.toContain("already clean");
				expect(result.changedFiles.map(changed => changed.path)).toEqual([changelogPath]);
				expect(await Bun.file(file).text()).toContain("## [1.4.0] - 2026-01-01");
			});
		}
	}, 60_000);

	const withCrlf = (text: string) => text.replaceAll("\n", "\r\n");
	// A late note four lines above a typo fix: two hunks with LF line breaks, and only the late note is
	// promoted. One hunk for the whole file pairs the late note with the typo fix's removal instead.
	const lateAboveTypo = (text: string) =>
		text
			.replace("- Already-shipped note 3 with", `${lateNote}\n- Already-shipped note 3 with`)
			.replace("note 6 with", "note 6, typo fixed, with");
	const withLoneCr = shipped.replace("note 2 with", "note 2\rwith");
	const commitChangelog = async (file: string, git: Git, text: string) => {
		await Bun.write(file, text);
		await git("add", "-A");
		await git("commit", "-m", "a late note and a typo fix");
	};
	const lineBreakCases: [string, string, (repoRoot: string, file: string, git: Git) => Promise<void>, boolean][] = [
		["LF (the control)", shipped, (_root, file, git) => commitChangelog(file, git, lateAboveTypo(shipped)), false],
		[
			"CRLF written by an editor, with the repository's `* text=auto eol=lf`",
			shipped,
			async (repoRoot, file, git) => {
				await Bun.write(path.join(repoRoot, ".gitattributes"), "* text=auto eol=lf\n");
				await commitChangelog(file, git, lateAboveTypo(shipped));
				await Bun.write(file, withCrlf(lateAboveTypo(shipped)));
			},
			true,
		],
		[
			"CRLF written by git's checkout, with core.autocrlf=true",
			shipped,
			async (_root, file, git) => {
				await commitChangelog(file, git, lateAboveTypo(shipped));
				await git("config", "core.autocrlf", "true");
				await fs.rm(file);
				await git("checkout", "HEAD", "--", changelogPath);
			},
			true,
		],
		[
			"a lone CR in a shipped note above the late note, at the tag and now",
			withLoneCr,
			(_root, file, git) => commitChangelog(file, git, lateAboveTypo(withLoneCr)),
			false,
		],
		[
			"CRLF at the tag, LF now",
			withCrlf(shipped),
			(_root, file, git) => commitChangelog(file, git, lateAboveTypo(shipped)),
			false,
		],
	];
	for (const [name, tagged, prepare, keepsCrlf] of lineBreakCases) {
		test(`a CRLF or a lone CR is a line break, as LF is: only the late note moves, and write mode keeps CRLF: ${name}`, async () => {
			await withChangelogRepo(tagged, async (repoRoot, file, git) => {
				await prepare(repoRoot, file, git);
				// The instrument: the line breaks on disk and at the tag are the case's.
				expect((await Bun.file(file).text()).includes("\r\n")).toBe(keepsCrlf);
				expect((await git("cat-file", "blob", `v1.5.0:${changelogPath}`)).text()).toBe(tagged);

				const checked = await runFormatter(repoRoot, ["--check"]);
				const result = await runChangelogFixer({ repoRoot });

				expect(checked.exitCode).toBe(1);
				expect(checked.stdout).toContain(`  ${changelogPath}: 1 promoted item(s)`);
				expect(result.unreadChangelogs).toEqual([]);
				expect(result.changedFiles.map(changed => [changed.path, changed.promotedItems])).toEqual([
					[changelogPath, 1],
				]);
				const written = await Bun.file(file).text();
				const [unreleased, released = ""] = written.replace(/\r\n?/g, "\n").split("## [1.4.0]");
				expect(unreleased).toContain(lateNote);
				expect(released).not.toContain(lateNote);
				expect(released).toContain("- Already-shipped note 6, typo fixed, with");
				expect(released).toContain("- Already-shipped note 25 with");
				// CRLF line breaks stay CRLF; otherwise each line break is LF (a lone CR is one).
				expect(keepsCrlf ? /\r(?!\n)|(?<!\r)\n/.test(written) : written.includes("\r")).toBe(false);
			});
		}, 60_000);
	}

	test("a CRLF copy of a clean changelog is no change", async () => {
		await withChangelogRepo(shipped, async (repoRoot, file, git) => {
			await git("config", "core.autocrlf", "true");
			await fs.rm(file);
			await git("checkout", "HEAD", "--", changelogPath);
			expect((await Bun.file(file).text()).includes("\r\n")).toBe(true);

			const checked = await runFormatter(repoRoot, ["--check"]);

			expect(checked.exitCode).toBe(0);
			expect(checked.stdout).toContain("Changelogs already clean since v1.5.0.");
		});
	}, 60_000);

	test("no GIT_* variable changes which note the formatter promotes, in --check or write mode", async () => {
		// A late note four lines above a typo fix: two hunks, and only the late note is promoted.
		const lateAndTypo = shipped
			.replace("- Already-shipped note 3 with", `${lateNote}\n- Already-shipped note 3 with`)
			.replace("note 6 with", "note 6, typo fixed, with");
		const families: [string, (attributes: string) => Record<string, string>, ((patch: string) => boolean) | null][] =
			[
				[
					"GIT_DIFF_OPTS",
					() => ({ GIT_DIFF_OPTS: "--unified=4" }),
					patch => (patch.match(/^@@ /gm) ?? []).length === 1,
				],
				["GIT_LITERAL_PATHSPECS", () => ({ GIT_LITERAL_PATHSPECS: "1" }), patch => patch === ""],
				["GIT_NOGLOB_PATHSPECS", () => ({ GIT_NOGLOB_PATHSPECS: "1" }), patch => patch === ""],
				["GIT_GLOB_PATHSPECS", () => ({ GIT_GLOB_PATHSPECS: "1" }), null],
				["GIT_ICASE_PATHSPECS", () => ({ GIT_ICASE_PATHSPECS: "1" }), null],
				[
					"GIT_CONFIG_COUNT",
					attributes => ({
						GIT_CONFIG_COUNT: "2",
						GIT_CONFIG_KEY_0: "filter.fixture.clean",
						GIT_CONFIG_VALUE_0: "sed '/went out/d'",
						GIT_CONFIG_KEY_1: "core.attributesFile",
						GIT_CONFIG_VALUE_1: attributes,
					}),
					patch => !patch.includes(`+${lateNote}`),
				],
				[
					"GIT_CONFIG_PARAMETERS",
					attributes => ({
						GIT_CONFIG_PARAMETERS: `'filter.fixture.clean'='sed /went.out/d' 'core.attributesfile'='${attributes}'`,
					}),
					patch => !patch.includes(`+${lateNote}`),
				],
				["GIT_EXTERNAL_DIFF", () => ({ GIT_EXTERNAL_DIFF: "true" }), patch => patch === ""],
			];
		for (const [, variables, changesGit] of families) {
			await withChangelogRepo(shipped, async (repoRoot, file, git) => {
				await Bun.write(file, lateAndTypo);
				await git("commit", "-am", "a late note and a typo fix");
				await restat(file);
				const attributes = path.join(repoRoot, ".git", "env-attributes");
				await Bun.write(attributes, "packages/*/CHANGELOG.md filter=fixture\n");
				const extra = variables(attributes);
				// The instrument: git itself, under the variable, sees the changelog's diff otherwise.
				const patch = (
					await gitWith(
						repoRoot,
						extra,
						"diff",
						"--unified=0",
						"--inter-hunk-context=0",
						"v1.5.0",
						"--",
						"packages/*/CHANGELOG.md",
					)
				).stdout.toString();
				if (changesGit) expect(changesGit(patch)).toBe(true);

				const checked = await runFormatter(repoRoot, ["--check"], extra);
				const written = await runFormatter(repoRoot, [], extra);

				expect(checked.exitCode).toBe(1);
				expect(checked.stdout).toContain(`  ${changelogPath}: 1 promoted item(s)`);
				expect(written.exitCode).toBe(0);
				const [unreleased, released] = (await Bun.file(file).text()).split("## [1.4.0]");
				expect(unreleased).toContain(lateNote);
				expect(released).toContain("note 6, typo fixed, with");
			});
		}
	}, 60_000);

	test("a diff whose lines are not the changelog's text is refused, naming the changelog", () => {
		const diff = [
			`diff --git a/${changelogPath} b/${changelogPath}`,
			`--- a/${changelogPath}`,
			`+++ b/${changelogPath}`,
			"@@ -4,0 +5 @@",
			`+${lateNote}`,
			"",
		].join("\n");
		const withNoteOnLine5 = shipped.replace("## [Unreleased]\n\n", `## [Unreleased]\n\n${lateNote}\n`);
		expect(withNoteOnLine5.split("\n")[4]).toBe(lateNote);

		expect(collectPromotableAddedItemLines(diff, changelogPath, changelogPath, withNoteOnLine5)).toEqual(
			new Set([5]),
		);
		expect(() => collectPromotableAddedItemLines(diff, changelogPath, changelogPath, shipped)).toThrow(
			`Line 5 of the diff of the changelog at ${changelogPath} reads \`${lateNote}\`, but that line of the file reads \`## [1.4.0] - 2026-01-01\``,
		);
	});
});

/** `head`, `marker` and `tail` as one file's bytes: `marker` may be bytes that are not UTF-8 text. */
function bytesWith(head: string, marker: Uint8Array, tail: string): Buffer {
	return Buffer.concat([Buffer.from(head), marker, Buffer.from(tail)]);
}

describe("a changelog whose history is not UTF-8 text is UNKNOWN, and stays as it is", () => {
	const markers: [string, Uint8Array, string | undefined][] = [
		["valid UTF-8 (the control)", Buffer.from("é"), undefined],
		["not UTF-8", Buffer.from([0xff]), "it is not valid UTF-8"],
		["a NUL byte", Buffer.from([0]), "it holds a NUL byte"],
	];

	for (const [name, marker, refusal] of markers) {
		test(`--recover reads each tagged snapshot as it reads the changelog: ${name}`, async () => {
			const header = "# Changelog\n\n## [Unreleased]\n\n## [1.4.0] - 2026-01-01\n\n### Fixed\n\n";
			const tagged = bytesWith(`${header}- Historical marker `, marker, ".\n");
			const current = `${header}- Current release marker.\n`;
			await withChangelogRepo(tagged, async (repoRoot, file, git) => {
				await Bun.write(file, current);
				await git("commit", "-am", "a valid current changelog");
				// The instrument: the tag holds the marker's bytes.
				expect((await git("cat-file", "blob", `v1.5.0:${changelogPath}`)).stdout.equals(tagged)).toBe(true);

				const result = await runChangelogFixer({ repoRoot, recover: true });

				const written = await Bun.file(file).text();
				if (refusal === undefined) {
					expect(result.unreadChangelogs).toEqual([]);
					expect(written).toContain("- Historical marker é.");
				} else {
					expect(
						result.unreadChangelogs.map(({ path, reason }) => [
							path,
							reason.startsWith("its text at v1.5.0 "),
							reason.includes(refusal),
						]),
					).toEqual([[changelogPath, true, true]]);
					expect(result.changedFiles).toEqual([]);
					expect(written).toBe(current);
				}
			});
		}, 60_000);

		test(`a late note's baseline copy is read as the changelog is: ${name}`, async () => {
			// The tag's note 10 holds the marker; HEAD writes it as UTF-8 and adds a late note above note 3.
			const [head, tail = ""] = shipped.split("note 10 with");
			const tagged = bytesWith(`${head}note 10 `, marker, ` with${tail}`);
			const current = shipped
				.replace("note 10 with", "note 10 é with")
				.replace("- Already-shipped note 3 with", `${lateNote}\n- Already-shipped note 3 with`);
			await withChangelogRepo(tagged, async (repoRoot, file, git) => {
				await Bun.write(file, current);
				await git("commit", "-am", "a late note, and note 10 as UTF-8");
				expect((await git("cat-file", "blob", `v1.5.0:${changelogPath}`)).stdout.equals(tagged)).toBe(true);

				const checked = await runFormatter(repoRoot, ["--check"]);
				const result = await runChangelogFixer({ repoRoot });

				const written = await Bun.file(file).text();
				if (refusal === undefined) {
					expect(checked.exitCode).toBe(1);
					expect(checked.stdout).toContain(`  ${changelogPath}: 1 promoted item(s)`);
					expect(result.unreadChangelogs).toEqual([]);
					expect(written.split("## [1.4.0]")[0]).toContain(lateNote);
				} else {
					expect(checked.exitCode).toBe(2);
					expect(checked.stdout).toContain(
						`UNKNOWN: ${changelogPath}: late notes not read: its text at v1.5.0 could not be read: ${refusal}`,
					);
					expect(checked.stdout).not.toContain("promoted item(s)");
					expect(result.unreadChangelogs.map(({ path }) => path)).toEqual([changelogPath]);
					expect(result.changedFiles).toEqual([]);
					expect(written).toBe(current);
				}
			});
		}, 60_000);

		test(`a baseline copy is read only for a note added under a release heading, never for one under [Unreleased]: ${name}`, async () => {
			// The tag's note 10 holds the marker; HEAD writes it as UTF-8 and adds a note under
			// [Unreleased] only, so no added note sits under a release heading.
			const unreleasedNote = "- A note for the next release.";
			const [head, tail = ""] = shipped.split("note 10 with");
			const tagged = bytesWith(`${head}note 10 `, marker, ` with${tail}`);
			const current = shipped
				.replace("note 10 with", "note 10 é with")
				.replace("## [Unreleased]\n", `## [Unreleased]\n\n### Added\n\n${unreleasedNote}\n`);
			await withChangelogRepo(tagged, async (repoRoot, file, git) => {
				await Bun.write(file, current);
				await git("commit", "-am", "an [Unreleased] note, and note 10 as UTF-8");
				// The instrument: the tag holds the marker's bytes, and the diff since it adds the note.
				expect((await git("cat-file", "blob", `v1.5.0:${changelogPath}`)).stdout.equals(tagged)).toBe(true);
				expect((await git("diff", "--text", "v1.5.0", "HEAD")).text()).toContain(`+${unreleasedNote}\n`);

				const checked = await runFormatter(repoRoot, ["--check"]);
				const result = await runChangelogFixer({ repoRoot });

				expect([checked.exitCode, checked.stdout.includes("UNKNOWN")]).toEqual([0, false]);
				expect(checked.stdout).toContain("Changelogs already clean since v1.5.0.");
				expect(result.unreadChangelogs).toEqual([]);
				expect(result.changedFiles).toEqual([]);
				expect(await Bun.file(file).text()).toBe(current);
			});
		}, 60_000);

		test(`--recover advises --pin only when it read every changelog: ${name}`, async () => {
			// coding-agent's snapshot at the tag holds the marker; tui's changelog lost the release the
			// tag holds, so --recover rewrites tui in each case.
			const tuiPath = "packages/tui/CHANGELOG.md";
			const header = "# Changelog\n\n## [Unreleased]\n\n## [1.4.0] - 2026-01-01\n\n### Fixed\n\n";
			const tagged = bytesWith(`${header}- Historical marker `, marker, ".\n");
			const current = `${header}- Current release marker.\n`;
			await withChangelogRepo(tagged, async (repoRoot, file, git) => {
				const tuiFile = path.join(repoRoot, tuiPath);
				await Bun.write(tuiFile, `${header}- Shipped tui note.\n`);
				await git("add", "-A");
				await git("commit", "--amend", "--no-edit");
				await git("tag", "-f", "v1.5.0");
				await Bun.write(file, current);
				await Bun.write(tuiFile, "# Changelog\n\n## [Unreleased]\n");
				await git("commit", "-am", "coding-agent's current release; tui lost its release");

				const recovered = await runFormatter(repoRoot, ["--recover"]);

				// The instrument: --recover rewrote tui.
				expect(await Bun.file(tuiFile).text()).toContain("- Shipped tui note.");
				if (refusal === undefined) {
					expect(recovered.exitCode).toBe(0);
					expect(recovered.stdout).toContain("Authoritative rewrite written.");
					expect(recovered.stdout).not.toContain("Do not run --pin");
				} else {
					expect(recovered.exitCode).toBe(2);
					expect(recovered.stdout).toContain(
						`UNKNOWN: ${changelogPath}: late notes not read: its text at v1.5.0 `,
					);
					expect(recovered.stdout).toContain("Do not run --pin yet: 1 changelog(s) are UNKNOWN (named above)");
					expect(recovered.stdout).not.toContain("Authoritative rewrite written.");
					expect(await Bun.file(file).text()).toBe(current);
				}
			});
		}, 60_000);
	}
});

describe("the size ceiling is that of the file as written, in its line break", () => {
	// A changelog whose retention floor is one release (coding-agent's keeps four).
	const aiChangelogPath = "packages/ai/CHANGELOG.md";
	const oldNote = "- A note of an old release.";
	const withOldRelease = `${shipped}\n## [0.9.0] - 2025-02-01\n\n### Fixed\n\n${oldNote}\n${"A paragraph on release history.\n".repeat(160)}`;
	// LF: 3 bytes below the file. CRLF: 3 bytes above the file's LF copy, so only a collapse fits.
	const cases: [string, "\n" | "\r\n", number][] = [
		["LF (the control)", "\n", Buffer.byteLength(withOldRelease) - 3],
		["CRLF", "\r\n", Buffer.byteLength(withOldRelease) + 3],
		["CRLF, below the retention floor: only the old release goes", "\r\n", 100],
	];
	for (const [name, lineBreak, maxBytes] of cases) {
		test(`a file over the ceiling collapses its oldest release: ${name}`, async () => {
			const input = withOldRelease.replaceAll("\n", lineBreak);
			expect(Buffer.byteLength(input)).toBeGreaterThan(maxBytes);
			await withChangelogRepo(
				input,
				async repoRoot => {
					const result = await runChangelogFixer({ repoRoot, maxBytes });

					const written = await Bun.file(path.join(repoRoot, aiChangelogPath)).text();
					expect({
						collapsed: result.changedFiles.map(changed => [changed.path, changed.collapsedReleases]),
						withinCeiling: Buffer.byteLength(written) <= maxBytes,
						oldRelease: written.includes(oldNote),
						keptRelease: written.includes("- Already-shipped note 25 with"),
						footer: written.includes("Older entries are archived in"),
					}).toEqual({
						collapsed: [[aiChangelogPath, 1]],
						withinCeiling: maxBytes > 100,
						oldRelease: false,
						keptRelease: true,
						footer: true,
					});
					expect(lineBreak === "\r\n" ? /\r(?!\n)|(?<!\r)\n/.test(written) : written.includes("\r")).toBe(false);
				},
				aiChangelogPath,
			);
		}, 60_000);
	}
});

/** An empty repository with no tag; `git` commits as `t`, with no user or system config. */
async function withRepo(run: (repoRoot: string, git: Git) => Promise<void>) {
	const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "changelog-tags-"));
	try {
		const identity = {
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@t",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@t",
		};
		const git: Git = async (...args: string[]) =>
			$`git ${args}`
				.cwd(repoRoot)
				.quiet()
				.env(environmentWith({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...identity }));
		await git("init", "-b", "main");
		await run(repoRoot, git);
	} finally {
		await fs.rm(repoRoot, { recursive: true, force: true });
	}
}

describe("--recover reads each tag's snapshot, or names the tag", () => {
	const aiPath = "packages/ai/CHANGELOG.md";
	const tuiPath = "packages/tui/CHANGELOG.md";
	const intro = "# Changelog\n\n## [Unreleased]\n\n";
	const release = (note: string) => `${intro}## [2.0.0] - 2025-01-01\n\n### Fixed\n\n- ${note}\n`;

	for (const [name, unreadable] of [
		["a tag whose tree does not hold the changelog (the control)", false],
		["a tag whose tree holds a blob git cannot read", true],
	] as const) {
		test(`a snapshot is absent only when the tag's tree does not hold it: ${name}`, async () => {
			await withRepo(async (repoRoot, git) => {
				const file = path.join(repoRoot, aiPath);
				await Bun.write(path.join(repoRoot, tuiPath), release("tui"));
				if (unreadable) await Bun.write(file, release("inaccessible"));
				await git("add", "-A");
				await git("commit", "-m", "v2.0.0");
				await git("tag", "v2.0.0");
				await Bun.write(file, release("fallback"));
				await git("add", "-A");
				await git("commit", "-m", "v2.1.0");
				await git("tag", "v2.1.0");
				await Bun.write(file, release("current"));
				await git("commit", "-am", "the current changelog");
				const entry = (await git("ls-tree", "v2.0.0", "--", aiPath)).text();
				if (unreadable) {
					const blob = entry.split(/\s+/)[2] ?? "";
					const object = path.join(repoRoot, ".git", "objects", blob.slice(0, 2), blob.slice(2));
					await fs.rename(object, `${object}.held`);
				}
				// The instrument: the tag's tree holds the changelog only in the unreadable case, and git
				// reads no blob of it at that tag in either case.
				expect(entry.includes(aiPath)).toBe(unreadable);
				expect((await gitWith(repoRoot, {}, "cat-file", "blob", `v2.0.0:${aiPath}`)).exitCode).not.toBe(0);

				const recovered = await runFormatter(repoRoot, ["--recover"]);

				const written = await Bun.file(file).text();
				if (!unreadable) {
					expect(recovered.exitCode).toBe(0);
					expect(written).toContain("- fallback");
					return;
				}
				expect([
					recovered.exitCode,
					recovered.stdout.includes(`UNKNOWN: ${aiPath}: late notes not read: its text at v2.0.0 `),
					written.includes("- fallback"),
					written === release("current"),
				]).toEqual([2, true, false, true]);
			});
		}, 60_000);
	}

	// Each tag's snapshot holds a byte that is not UTF-8, so a run that reads it names it UNKNOWN.
	const notUtf8Name = Buffer.from([...Buffer.from("v2.0.0"), 0xff]);
	for (const [name, tagName, beside] of [
		["v2.0.0 (the control)", "v2.0.0", false],
		["a name that ends in U+00A0", "v2.0.0\u00a0", false],
		["a name that ends in U+00A0, beside a valid v2.0.0", "v2.0.0\u00a0", true],
		["HEAD", "HEAD", false],
		["a name whose bytes are not UTF-8", undefined, false],
	] as const) {
		test(`a tag is read as refs/tags/<name> exactly, or named: ${name}`, async () => {
			await withRepo(async (repoRoot, git) => {
				const file = path.join(repoRoot, aiPath);
				const snapshot = bytesWith(release("bad ").slice(0, -1), Buffer.from([0xff]), "\n");
				if (beside) {
					await Bun.write(file, release("valid"));
					await git("add", "-A");
					await git("commit", "-m", "a valid v2.0.0");
					await git("tag", "v2.0.0");
				}
				await Bun.write(file, snapshot);
				await git("add", "-A");
				await git("commit", "-m", "a snapshot that is not UTF-8");
				if (tagName === undefined) {
					const head = (await git("rev-parse", "HEAD")).text().trim();
					await $`git update-ref --stdin < ${Buffer.concat([Buffer.from("create refs/tags/"), notUtf8Name, Buffer.from(` ${head}\n`)])}`
						.cwd(repoRoot)
						.quiet()
						.env(environmentWith({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }));
				} else {
					// A lightweight tag, made as `git tag` makes one but without its name check: a git newer
					// than 2.47 (the CI runner's) refuses `git tag HEAD`, and a tag of that name still comes
					// from an older git, a fetch or another tool.
					await git("update-ref", `refs/tags/${tagName}`, "HEAD");
				}
				await Bun.write(file, release("current"));
				await git("commit", "-am", "the current changelog");
				// The instrument: the tag's exact ref holds the snapshot.
				if (tagName === undefined) {
					expect(
						(await git("for-each-ref", "--format=%(refname)", "refs/tags/")).stdout.includes(notUtf8Name),
					).toBe(true);
				} else {
					expect((await git("cat-file", "blob", `refs/tags/${tagName}:${aiPath}`)).stdout.equals(snapshot)).toBe(
						true,
					);
				}

				const recovered = await runFormatter(repoRoot, ["--recover"]);

				expect([
					recovered.exitCode,
					recovered.stdout.includes(`UNKNOWN: ${aiPath}: `),
					recovered.stdout.includes("already clean"),
					(await Bun.file(file).text()) === release("current"),
				]).toEqual([2, true, false, true]);
				if (tagName === undefined) expect(recovered.stdout).toContain("cannot be read as refs/tags/v2.0.0");
			});
		}, 60_000);
	}
});

describe("a collapse's footer links a commit that holds every line it cuts, or names the changelog", () => {
	const aiPath = "packages/ai/CHANGELOG.md";
	const intro = "# Changelog\n\n## [Unreleased]\n\n";
	const section = (version: string, note: string) => `## [${version}] - 2025-01-01\n\n### Fixed\n\n- ${note}\n`;
	const current = `${intro}${section("2.0.0", "current")}`;
	/** `current` and a 1.0.0 release holding `note`, padded to one byte below the ceiling with LF. */
	const belowCeiling = (note: string, pad: string) => {
		const seed = `${current}\n${section("1.0.0", note)}`;
		return `${seed}${pad.repeat(MAX_CHANGELOG_BYTES - 1 - Buffer.byteLength(seed) - 1)}\n`;
	};
	/** Whether `key` is in `written`, or in the copy at the commit its footer links. */
	async function reachable(git: Git, written: string, key: string): Promise<boolean> {
		const linked = written.match(/\/blob\/([0-9a-f]{40})\//)?.[1];
		const archived = linked === undefined ? "" : (await git("cat-file", "blob", `${linked}:${aiPath}`)).text();
		return written.includes(key) || archived.includes(key);
	}

	for (const [name, lineBreak] of [
		["LF, below the ceiling (the control)", "\n"],
		["CRLF, over the ceiling", "\r\n"],
	] as const) {
		test(`a release --recover restores stays reachable: ${name}`, async () => {
			await withRepo(async (repoRoot, git) => {
				const key = "historical-only-671";
				const restored = belowCeiling(key, "x");
				const file = path.join(repoRoot, aiPath);
				await Bun.write(file, `${intro}${restored.slice(current.length + 1)}`);
				await git("add", "-A");
				await git("commit", "-m", "v1.0.0");
				await git("tag", "v1.0.0");
				await Bun.write(file, current.replaceAll("\n", lineBreak));
				await git("commit", "-am", "v2.0.0");
				await git("tag", "v2.0.0");
				// The instrument: only v1.0.0 holds the release, and restored it is at the ceiling with
				// LF (one byte below it) and over it with CRLF.
				expect((await git("status", "--porcelain")).text()).toBe("");
				expect((await git("cat-file", "blob", `v1.0.0:${aiPath}`)).text()).toContain(key);
				expect(await Bun.file(file).text()).not.toContain(key);
				expect(Buffer.byteLength(restored)).toBe(MAX_CHANGELOG_BYTES - 1);

				const recovered = await runFormatter(repoRoot, ["--recover"]);

				const written = await Bun.file(file).text();
				expect({
					exitCode: recovered.exitCode,
					collapsed: written.includes("Older entries are archived in"),
					reachable: await reachable(git, written, key),
				}).toEqual({ exitCode: 0, collapsed: lineBreak === "\r\n", reachable: true });
			});
		}, 60_000);
	}

	for (const [name, committed] of [
		["the commit holds the text it cuts (the control)", true],
		["only the file on disk holds an edit to the text it cuts", false],
	] as const) {
		test(`a CRLF collapse cuts no text the linked commit lacks: ${name}`, async () => {
			await withRepo(async (repoRoot, git) => {
				const key = "only-copy-8942";
				const input = belowCeiling(key, "z").replaceAll("\n", "\r\n");
				const file = path.join(repoRoot, aiPath);
				await Bun.write(file, committed ? input : input.replace(key, "other-copy-098"));
				await git("add", "-A");
				await git("commit", "-m", "v2.0.0");
				await git("tag", "v2.0.0");
				await Bun.write(file, input);
				// The instrument: the file is over the ceiling, and the commit holds the edit only in the
				// control.
				expect(Buffer.byteLength(input)).toBeGreaterThan(MAX_CHANGELOG_BYTES);
				expect((await git("cat-file", "blob", `HEAD:${aiPath}`)).text().includes(key)).toBe(committed);

				const formatted = await runFormatter(repoRoot, []);

				const written = await Bun.file(file).text();
				expect({
					exitCode: formatted.exitCode,
					collapsed: written.includes("Older entries are archived in"),
					reachable: await reachable(git, written, key),
					unknown: formatted.stdout.includes(`UNKNOWN: ${aiPath}: `),
					unchanged: written === input,
				}).toEqual(
					committed
						? { exitCode: 0, collapsed: true, reachable: true, unknown: false, unchanged: false }
						: { exitCode: 2, collapsed: false, reachable: true, unknown: true, unchanged: true },
				);
			});
		}, 60_000);
	}
});
