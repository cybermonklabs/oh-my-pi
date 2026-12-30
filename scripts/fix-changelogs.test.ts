import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import {
	collapseChangelogTail,
	collectPromotableAddedItemLines,
	fixChangelogContent,
	runChangelogFixer,
	splitArchiveFooter,
} from "./fix-changelogs";

describe("collectPromotableAddedItemLines", () => {
	it("keeps new changelog item additions while ignoring moves and edits", () => {
		const diff = [
			"diff --git a/packages/example/CHANGELOG.md b/packages/example/CHANGELOG.md",
			"--- a/packages/example/CHANGELOG.md",
			"+++ b/packages/example/CHANGELOG.md",
			"@@ -10,0 +11,2 @@",
			"+",
			"+- Added after the latest tag in a released section.",
			"@@ -20 +22 @@",
			"-- Moved historical entry.",
			"+- Moved historical entry.",
			"@@ -30 +32,2 @@",
			"-- Historical entry with old wording.",
			"+- Historical entry with new wording.",
			"+- Another brand-new item in the same hunk.",
		].join("\n");

		const lines = collectPromotableAddedItemLines(
			diff,
			"packages/example/CHANGELOG.md",
			"packages/example/CHANGELOG.md",
		);

		expect(lines).toEqual(new Set([12, 33]));
	});

	it("lists items added with a release heading, whose section decides their promotion", () => {
		const diff = [
			"diff --git a/packages/example/CHANGELOG.md b/packages/example/CHANGELOG.md",
			"--- a/packages/example/CHANGELOG.md",
			"+++ b/packages/example/CHANGELOG.md",
			"@@ -1,0 +1,8 @@",
			"+# Changelog",
			"+",
			"+## [1.0.0] - 2026-01-01",
			"+",
			"+### Fixed",
			"+",
			"+- Released fix.",
			"+- Another released fix.",
		].join("\n");

		const lines = collectPromotableAddedItemLines(
			diff,
			"packages/example/CHANGELOG.md",
			"packages/example/CHANGELOG.md",
		);

		// Not by hunk: fixChangelogContent keeps them, as items of a release new since the baseline.
		expect(lines).toEqual(new Set([7, 8]));
	});

	it("reads a changelog's additions whatever its `---` and `+++` lines print", () => {
		for (const header of [
			"+++ b/packages/example/CHANGELOG.md",
			"+++ b/packages/new name/CHANGELOG.md\t",
			'+++ "b/packages/\\303\\274ber/CHANGELOG.md"',
		]) {
			const diff = [
				"diff --git a/packages/old/CHANGELOG.md b/packages/example/CHANGELOG.md",
				"similarity index 96%",
				"rename from packages/old/CHANGELOG.md",
				"rename to packages/example/CHANGELOG.md",
				"--- a/packages/old/CHANGELOG.md",
				header,
				"@@ -40,0 +41 @@",
				"+- A note added after the tag.",
			].join("\n");

			expect(
				collectPromotableAddedItemLines(diff, "packages/old/CHANGELOG.md", "packages/example/CHANGELOG.md"),
			).toEqual(new Set([41]));
		}
	});

	it("reads only the part whose `diff --git` line is the changelog's own", () => {
		const oldPath = "packages/z-old/CHANGELOG.md";
		const newPath = "packages/a-current/CHANGELOG.md";
		// Git's patch for a byte-identical rename after a directory took the former path.
		const renameWithNestedFile = [
			`diff --git a/${oldPath} b/${newPath}`,
			"similarity index 100%",
			`rename from ${oldPath}`,
			`rename to ${newPath}`,
			`diff --git a/${oldPath}/fixture.txt b/${oldPath}/fixture.txt`,
			"new file mode 100644",
			"index 0000000..7dfd328",
			"--- /dev/null",
			`+++ b/${oldPath}/fixture.txt`,
			"@@ -0,0 +1,9 @@",
			...Array.from({ length: 8 }, () => "+filler"),
			"+- Unrelated addition outside the changelog.",
		];
		expect(collectPromotableAddedItemLines(renameWithNestedFile.join("\n"), oldPath, newPath)).toEqual(new Set());

		const ownNoteAfterForeignFile = [
			...renameWithNestedFile.slice(4),
			`diff --git a/${oldPath} b/${newPath}`,
			"similarity index 97%",
			`rename from ${oldPath}`,
			`rename to ${newPath}`,
			`--- a/${oldPath}`,
			`+++ b/${newPath}`,
			"@@ -33,0 +34 @@",
			"+- A note added after the tag.",
			"diff --git a/packages/other/CHANGELOG.md b/packages/other/CHANGELOG.md",
			"--- a/packages/other/CHANGELOG.md",
			"+++ b/packages/other/CHANGELOG.md",
			"@@ -3,0 +4 @@",
			"+- A note of another changelog.",
		].join("\n");
		expect(collectPromotableAddedItemLines(ownNoteAfterForeignFile, oldPath, newPath)).toEqual(new Set([34]));
	});

	it("refuses a diff in which the changelog's own `diff --git` line opens two parts, or none, naming its paths", () => {
		// Two renames whose `diff --git` lines read the same, as Git prints them for paths with spaces.
		const header =
			"diff --git a/packages/original/CHANGELOG.md b/packages/segment/CHANGELOG.md b/packages/final/CHANGELOG.md";
		const sameHeaderTwice = [
			header,
			"similarity index 100%",
			header,
			"similarity index 98%",
			"@@ -8,0 +9 @@",
			"+- A note of the other changelog.",
		].join("\n");
		const from = "packages/original/CHANGELOG.md b/packages/segment/CHANGELOG.md";
		const to = "packages/final/CHANGELOG.md";
		expect(() => collectPromotableAddedItemLines(sameHeaderTwice, from, to)).toThrow(
			`Two parts of the diff of the changelog at ${from} (at the tag) and ${to} (now) open with its line \`${header}\``,
		);
		// Control: the same line once is the changelog's own part.
		expect(collectPromotableAddedItemLines(sameHeaderTwice.split("\n").slice(2).join("\n"), from, to)).toEqual(
			new Set([9]),
		);

		const ownPath = "packages/example/CHANGELOG.md";
		const otherOnly = [
			"diff --git a/packages/other/CHANGELOG.md b/packages/other/CHANGELOG.md",
			"@@ -3,0 +4 @@",
			"+- A note of another changelog.",
		].join("\n");
		// Also the changelog's own paths under a pair other than its own (here: renamed, not edited in place).
		for (const [diff, oldPath] of [
			[otherOnly, ownPath],
			["", ownPath],
			[otherOnly.replaceAll("packages/other/", "packages/example/"), "packages/old/CHANGELOG.md"],
		]) {
			expect(() => collectPromotableAddedItemLines(diff, oldPath, ownPath)).toThrow(
				`No part of the diff of the changelog at ${oldPath} (at the tag) and ${ownPath} (now) opens with its line \`diff --git a/${oldPath} b/${ownPath}\``,
			);
		}
	});

	it("matches a header whose paths Git quotes", () => {
		for (const [newPath, header] of [
			[
				"packages/über/CHANGELOG.md",
				'diff --git "a/packages/\\303\\274ber/CHANGELOG.md" "b/packages/\\303\\274ber/CHANGELOG.md"',
			],
			[
				'packages/quo"te/CHANGELOG.md',
				'diff --git "a/packages/quo\\"te/CHANGELOG.md" "b/packages/quo\\"te/CHANGELOG.md"',
			],
			[
				"packages/back\\slash/CHANGELOG.md",
				'diff --git "a/packages/back\\\\slash/CHANGELOG.md" "b/packages/back\\\\slash/CHANGELOG.md"',
			],
			[
				"packages/tab\there/CHANGELOG.md",
				'diff --git "a/packages/tab\\there/CHANGELOG.md" "b/packages/tab\\there/CHANGELOG.md"',
			],
			[
				"packages/new name/CHANGELOG.md",
				"diff --git a/packages/new name/CHANGELOG.md b/packages/new name/CHANGELOG.md",
			],
		]) {
			const diff = [header, "--- a/x", "+++ b/x", "@@ -5,0 +6 @@", "+- A note added after the tag."].join("\n");
			expect(collectPromotableAddedItemLines(diff, newPath, newPath)).toEqual(new Set([6]));
		}
	});
});

describe("fixChangelogContent", () => {
	it("moves added released-section items to Unreleased and merges duplicate category headings", () => {
		const content = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"### Fixed",
			"",
			"- Existing fix.",
			"",
			"### Fixed",
			"",
			"- Second fix.",
			"",
			"## [1.0.0] - 2026-01-01",
			"",
			"### Added",
			"",
			"- Historical addition.",
			"- New addition in released section.",
			"",
			"### Fixed",
			"",
			"- Historical fix.",
			"- New fix in released section.",
			"",
		].join("\n");

		const result = fixChangelogContent(content, new Set([17, 22]));

		expect(result.promotedItems).toBe(2);
		expect(result.mergedDuplicateHeadings).toBe(1);
		expect(result.content).toBe(
			[
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Added",
				"",
				"- New addition in released section.",
				"",
				"### Fixed",
				"",
				"- Existing fix.",
				"- Second fix.",
				"- New fix in released section.",
				"",
				"## [1.0.0] - 2026-01-01",
				"",
				"### Added",
				"",
				"- Historical addition.",
				"",
				"### Fixed",
				"",
				"- Historical fix.",
				"",
			].join("\n"),
		);
	});

	it("drops Unreleased items that already appear verbatim in a released section", () => {
		const content = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Added",
			"",
			"- Brand-new unreleased feature.",
			"- Added fullscreen settings mouse-event handling.",
			"",
			"## [1.1.0] - 2026-02-01",
			"",
			"### Added",
			"",
			"- Added fullscreen settings mouse-event handling.",
			"",
		].join("\n");

		const result = fixChangelogContent(content, new Set());

		expect(result.droppedReleasedDuplicates).toBe(1);
		expect(result.promotedItems).toBe(0);
		expect(result.content).toBe(
			[
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Added",
				"",
				"- Brand-new unreleased feature.",
				"",
				"## [1.1.0] - 2026-02-01",
				"",
				"### Added",
				"",
				"- Added fullscreen settings mouse-event handling.",
				"",
			].join("\n"),
		);
	});

	it("can recover Unreleased by dropping bullets known to be historically released", () => {
		const content = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Historical fix still stranded in Unreleased.",
			"- Brand-new fix.",
			"",
			"## [1.1.0] - 2026-02-01",
			"",
		].join("\n");

		const result = fixChangelogContent(
			content,
			new Set(),
			new Set(["- Historical fix still stranded in Unreleased."]),
		);

		expect(result.droppedReleasedDuplicates).toBe(1);
		expect(result.content).toBe(
			[
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Brand-new fix.",
				"",
				"## [1.1.0] - 2026-02-01",
				"",
			].join("\n"),
		);
	});

	it("compacts blank separators between adjacent bullet items", () => {
		const content = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- First fix.",
			"",
			"- Second fix.",
			"",
			"## [1.1.0] - 2026-02-01",
			"",
		].join("\n");

		const result = fixChangelogContent(content, new Set());

		expect(result.content).toBe(
			[
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- First fix.",
				"- Second fix.",
				"",
				"## [1.1.0] - 2026-02-01",
				"",
			].join("\n"),
		);
	});

	it("leaves a clean changelog untouched", () => {
		const content = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Added",
			"",
			"- Only an unreleased feature.",
			"",
			"## [1.1.0] - 2026-02-01",
			"",
			"### Added",
			"",
			"- A released feature.",
			"",
		].join("\n");

		const result = fixChangelogContent(content, new Set());

		expect(result.droppedReleasedDuplicates).toBe(0);
		expect(result.content).toBe(content);
	});

	it("reads a bare version heading as a release, as /changelog does, and keeps its notes", () => {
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

		const result = fixChangelogContent(content, new Set());

		expect(result.droppedReleasedDuplicates).toBe(0);
		expect(result.removedEmptyHeadings).toBe(0);
		expect(result.content).toBe(content);
	});

	it("promotes an added item by the release it sits under, not by the hunk that added it", () => {
		const content = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## 1.5.0",
			"",
			"### Fixed",
			"",
			"- Fix in the release cut since the baseline.",
			"",
			"## [1.4.0]",
			"",
			"### Fixed",
			"",
			"- Fix added to a release that was already out.",
			"",
		].join("\n");

		const result = fixChangelogContent(content, new Set([9, 15]), new Set(), new Set(["1.4.0"]));

		expect(result.promotedItems).toBe(1);
		expect(result.content).toBe(
			[
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Fix added to a release that was already out.",
				"",
				"## 1.5.0",
				"",
				"### Fixed",
				"",
				"- Fix in the release cut since the baseline.",
				"",
				"## [1.4.0]",
				"",
			].join("\n"),
		);
	});

	it("keeps a note under a heading that is no release, whatever a release holds", () => {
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

			// No baseline set: every release counts as released, and still the section that is none keeps its note.
			const result = fixChangelogContent(content, new Set([9]));

			expect(result.droppedReleasedDuplicates).toBe(0);
			expect(result.promotedItems).toBe(0);
			expect(result.content).toBe(content);
		}
	});

	it("keeps an Unreleased note that only a section that is no release also holds", () => {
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
			].join("\n");

			const result = fixChangelogContent(content, new Set());

			expect(result.droppedReleasedDuplicates).toBe(0);
			expect(result.content).toBe(content);
		}
	});
});

const ARCHIVE_LINK =
	"Older entries are archived in [packages/foo/CHANGELOG.md@abc123def456](https://github.com/can1357/oh-my-pi/blob/abc123def456abc123def456abc123def456abc1/packages/foo/CHANGELOG.md).";

const FOUR_SECTIONS = [
	"# Changelog",
	"",
	"## [Unreleased]",
	"",
	"### Added",
	"",
	"- New feature.",
	"",
	"## [1.2.0] - 2026-03-01",
	"",
	"### Fixed",
	"",
	"- Fix three.",
	"",
	"## [1.1.0] - 2026-02-01",
	"",
	"### Fixed",
	"",
	"- Fix two.",
	"",
	"## [1.0.0] - 2026-01-01",
	"",
	"### Fixed",
	"",
	"- Fix one.",
	"",
].join("\n");

const SIX_RELEASES = [
	"# Changelog",
	"",
	"## [Unreleased]",
	"",
	"### Added",
	"",
	"- New feature.",
	"",
	...["1.5.0", "1.4.0", "1.3.0", "1.2.0", "1.1.0", "1.0.0"].flatMap(version => [
		`## [${version}] - 2026-01-01`,
		"",
		"### Fixed",
		"",
		`- Fix in ${version}.`,
		"",
	]),
].join("\n");

/** SIX_RELEASES up to, not including, the blank lines before `## [version]`, with its trailing newline. */
function sixReleasesBefore(version: string): string {
	return `${SIX_RELEASES.slice(0, SIX_RELEASES.indexOf(`\n\n## [${version}]`))}\n`;
}

describe("collapseChangelogTail", () => {
	const footerBytes = Buffer.byteLength(`\n${ARCHIVE_LINK}\n`, "utf8");

	it("drops the oldest release sections until the file plus footer fits the budget", () => {
		const keptThroughOneOne = sixReleasesBefore("1.0.0");
		const maxBytes = Buffer.byteLength(keptThroughOneOne, "utf8") + footerBytes;

		const result = collapseChangelogTail(SIX_RELEASES, ARCHIVE_LINK, maxBytes);

		expect(result.collapsedReleases).toBe(1);
		expect(result.content).toBe(keptThroughOneOne);
		expect(Buffer.byteLength(result.content, "utf8") + footerBytes).toBeLessThanOrEqual(maxBytes);
	});

	it("keeps only Unreleased plus the newest release by default even when still over budget", () => {
		const result = collapseChangelogTail(SIX_RELEASES, ARCHIVE_LINK, 16);

		expect(result.collapsedReleases).toBe(5);
		expect(result.content).toBe(sixReleasesBefore("1.4.0"));
	});

	it("keeps Unreleased plus the given number of newest releases even when still over budget", () => {
		const result = collapseChangelogTail(SIX_RELEASES, ARCHIVE_LINK, 16, 4);

		expect(result.collapsedReleases).toBe(2);
		expect(result.content).toBe(sixReleasesBefore("1.1.0"));
	});

	it("collapses nothing from a changelog with no more releases than the number kept", () => {
		const result = collapseChangelogTail(FOUR_SECTIONS, ARCHIVE_LINK, 16, 3);

		expect(result.collapsedReleases).toBe(0);
		expect(result.content).toBe(FOUR_SECTIONS);
	});

	it("leaves content under the budget untouched", () => {
		const result = collapseChangelogTail(FOUR_SECTIONS, ARCHIVE_LINK, 1024 * 1024);

		expect(result.collapsedReleases).toBe(0);
		expect(result.content).toBe(FOUR_SECTIONS);
	});

	it("counts only release headings toward the releases it keeps by default", () => {
		const withNotes = SIX_RELEASES.replace("## [1.5.0]", "## [Upgrade notes]\n\nRead before updating.\n\n## [1.5.0]");

		const result = collapseChangelogTail(withNotes, ARCHIVE_LINK, 16);

		expect(result.content).toBe(`${withNotes.slice(0, withNotes.indexOf("\n\n## [1.4.0]"))}\n`);
		expect(result.collapsedReleases).toBe(5);
	});

	it("counts only release headings toward a given number of kept releases", () => {
		const withNotes = SIX_RELEASES.replace("## [1.5.0]", "## [Upgrade notes]\n\nRead before updating.\n\n## [1.5.0]");

		const result = collapseChangelogTail(withNotes, ARCHIVE_LINK, 16, 4);

		expect(result.content).toBe(`${withNotes.slice(0, withNotes.indexOf("\n\n## [1.1.0]"))}\n`);
		expect(result.collapsedReleases).toBe(2);
	});

	it("collapses releases under bare version headings as releases", () => {
		const bare = SIX_RELEASES.replaceAll(/^## \[(\d+\.\d+\.\d+)\]/gm, "## $1");

		const result = collapseChangelogTail(bare, ARCHIVE_LINK, 16);

		expect(result.content).toBe(`${bare.slice(0, bare.indexOf("\n\n## 1.4.0"))}\n`);
		expect(result.collapsedReleases).toBe(5);
	});
});

describe("splitArchiveFooter", () => {
	it("strips a trailing archive footer so it is not parsed as section body", () => {
		const withFooter = `${FOUR_SECTIONS}\n${ARCHIVE_LINK}\n`;

		const result = splitArchiveFooter(withFooter);

		expect(result.archiveLink).toBe(ARCHIVE_LINK);
		expect(result.body).toBe(FOUR_SECTIONS);
	});

	it("passes through content without a footer", () => {
		const result = splitArchiveFooter(FOUR_SECTIONS);

		expect(result.archiveLink).toBeUndefined();
		expect(result.body).toBe(FOUR_SECTIONS);
	});
});

const RELEASED_ONLY = `# Changelog

## [Unreleased]

## [1.0.0] - 2025-01-01

### Fixed

- Old released bullet.
`;

const RELEASED_PLUS_RECOVERED = `# Changelog

## [Unreleased]

## [1.0.0] - 2025-01-01

### Fixed

- Old released bullet.
- Recovered bullet.
`;

describe("runChangelogFixer baseline pin", () => {
	it("uses the clog baseline ref as the diff floor so a recovered released bullet is not re-promoted", async () => {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-fix-"));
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
		try {
			const changelogPath = path.join(repoRoot, "packages/foo/CHANGELOG.md");
			await git("init", "-b", "main");
			await Bun.write(changelogPath, RELEASED_ONLY);
			await git("add", "-A");
			await git("commit", "-m", "release 1.0.0");
			await git("tag", "v1.0.0");

			// Simulate a `--recover` restoring a historically released bullet that the
			// v1.0.0 snapshot no longer carries.
			await Bun.write(changelogPath, RELEASED_PLUS_RECOVERED);
			await git("add", "-A");
			await git("commit", "-m", "recover dropped bullet");

			// No baseline tag: the floor is the latest version tag, which predates the
			// recovery, so the restored released bullet reads as added-in-a-released
			// section and is wrongly promoted back into [Unreleased].
			const withoutPin = await runChangelogFixer({ repoRoot, write: false });
			expect(withoutPin.since).toBe("v1.0.0");
			const promoted = withoutPin.changedFiles.find(file => file.path === "packages/foo/CHANGELOG.md");
			expect(promoted?.promotedItems).toBe(1);

			// Pin `clog` (a custom ref, not a tag — see resolveSince) to the recovery
			// commit: the plain run now diffs against it and leaves the bullet untouched.
			await git("update-ref", "refs/clog", "HEAD");
			const withPin = await runChangelogFixer({ repoRoot, write: false });
			expect(withPin.since).toBe("refs/clog");
			expect(withPin.changedFiles).toHaveLength(0);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});
describe("runChangelogFixer size limit", () => {
	it("collapses oversized changelogs behind a link to the last commit containing them, idempotently", async () => {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-collapse-"));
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
		try {
			const changelogPath = path.join(repoRoot, "packages/foo/CHANGELOG.md");
			await git("init", "-b", "main");
			// The oldest section must outweigh the footer for a collapse to shrink the file.
			const content = SIX_RELEASES.replace("- Fix in 1.0.0.", `- Fix in 1.0.0. ${"x".repeat(400)}`);
			await Bun.write(changelogPath, content);
			await git("add", "-A");
			await git("commit", "-m", "release 1.5.0");
			await git("tag", "v1.5.0");
			const head = (await git("rev-parse", "HEAD")).text().trim();
			const repo = process.env.OMP_REPO ?? process.env.GITHUB_REPOSITORY ?? "can1357/oh-my-pi";
			const expectedLink = `Older entries are archived in [packages/foo/CHANGELOG.md@${head.slice(0, 12)}](https://github.com/${repo}/blob/${head}/packages/foo/CHANGELOG.md).`;

			// Budget only fits Unreleased + the five newest releases; 1.0.0 collapses.
			const maxBytes = content.indexOf("\n\n## [1.0.0]") + 1 + Buffer.byteLength(`\n${expectedLink}\n`, "utf8");
			const first = await runChangelogFixer({ repoRoot, maxBytes });
			expect(first.changedFiles).toEqual([
				{
					path: "packages/foo/CHANGELOG.md",
					promotedItems: 0,
					mergedDuplicateHeadings: 0,
					droppedReleasedDuplicates: 0,
					removedEmptyHeadings: 0,
					collapsedReleases: 1,
				},
			]);

			const collapsed = await Bun.file(changelogPath).text();
			expect(collapsed).not.toContain("## [1.0.0]");
			expect(collapsed).toContain("## [1.1.0]");
			expect(collapsed).toEndWith(`\n${expectedLink}\n`);
			expect(Buffer.byteLength(collapsed, "utf8")).toBeLessThanOrEqual(maxBytes);

			// The footer survives a second run verbatim and nothing is re-collapsed.
			const second = await runChangelogFixer({ repoRoot, maxBytes });
			expect(second.changedFiles).toHaveLength(0);
			expect(await Bun.file(changelogPath).text()).toBe(collapsed);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

/** A changelog with an empty `[Unreleased]` and `count` releases of about 70 KB each, newest first. */
function seventyKilobyteReleases(count: number): string {
	const releases = Array.from({ length: count }, (_, index) => {
		const version = `1.${count - 1 - index}.0`;
		return [`## [${version}] - 2026-01-01`, "", "### Fixed", "", `- Fix in ${version}. ${"x".repeat(70_000)}`, ""];
	});
	return ["# Changelog", "", "## [Unreleased]", "", ...releases.flat()].join("\n");
}

/** `git` in `repoRoot`, with no user configuration and a fixed identity. */
function gitIn(repoRoot: string) {
	return (...args: string[]) =>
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
}

/** A one-commit repository holding `content` at `changelogPath`, tagged as a release. */
async function changelogRepo(changelogPath: string, content: string): Promise<string> {
	const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-floor-"));
	const git = gitIn(repoRoot);
	await git("init", "-b", "main");
	await Bun.write(path.join(repoRoot, changelogPath), content);
	await git("add", "-A");
	await git("commit", "-m", "release");
	await git("tag", "v1.0.0");
	return repoRoot;
}

/** `bun scripts/fix-changelogs.ts --check` against `repoRoot`, as the changelog row runs it. */
async function runCheck(repoRoot: string): Promise<{ exitCode: number; stdout: string }> {
	const result =
		await $`${process.execPath} ${path.join(import.meta.dir, "fix-changelogs.ts")} --check --repo-root ${repoRoot}`
			.quiet()
			.nothrow();
	return { exitCode: result.exitCode, stdout: result.stdout.toString() };
}

const SHIPPED_OLD_PATH = "packages/z-old/CHANGELOG.md";
const SHIPPED_NEW_PATH = "packages/a-current/CHANGELOG.md";
const LATE_NOTE = "- A note added after the release went out.";
/** A changelog whose release 1.0.0 holds 25 notes: enough text for Git to see the file as renamed. */
const SHIPPED = [
	"# Changelog",
	"",
	"## [Unreleased]",
	"",
	"## [1.0.0] - 2026-01-01",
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
/** A file that is no changelog, with a list item on the line of {@link SHIPPED}'s first shipped note. */
const SIBLING_WITH_ITEM_ON_FIRST_NOTE_LINE = `${"filler\n".repeat(SHIPPED.split("\n").indexOf("- Already-shipped first note."))}- Unrelated addition outside the changelog.\n`;

/** `changelog` with {@link LATE_NOTE} after the last note of its release. */
function withNoteAfterLastShipped(changelog: string): string {
	return changelog.replace(/(- Already-shipped note 25 [^\n]*\n)/, `$1${LATE_NOTE}\n`);
}

describe("runChangelogFixer release floor", () => {
	it("fails --check on a package CHANGELOG over the ceiling whose oldest release would bring it under", async () => {
		const repoRoot = await changelogRepo("packages/foo/CHANGELOG.md", seventyKilobyteReleases(4));
		try {
			const check = await runCheck(repoRoot);

			expect(check.stdout).toContain("packages/foo/CHANGELOG.md:");
			expect(check.stdout).toContain("1 collapsed release(s)");
			expect(check.exitCode).toBe(1);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("passes --check on coding-agent's CHANGELOG over the ceiling with only four releases", async () => {
		const repoRoot = await changelogRepo("packages/coding-agent/CHANGELOG.md", seventyKilobyteReleases(4));
		try {
			const check = await runCheck(repoRoot);

			expect(check.stdout).toContain("Changelogs already clean");
			expect(check.exitCode).toBe(0);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("keeps coding-agent's four newest releases when a collapse cannot fit the ceiling", async () => {
		const changelogPath = "packages/coding-agent/CHANGELOG.md";
		const content = seventyKilobyteReleases(6);
		const repoRoot = await changelogRepo(changelogPath, content);
		try {
			const result = await runChangelogFixer({ repoRoot });

			expect(result.changedFiles.map(file => [file.path, file.collapsedReleases])).toEqual([[changelogPath, 2]]);
			const written = splitArchiveFooter(await Bun.file(path.join(repoRoot, changelogPath)).text());
			expect(written.body).toBe(`${content.slice(0, content.indexOf("\n\n## [1.1.0]"))}\n`);
			expect(written.archiveLink).toBeDefined();
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("runChangelogFixer release headings", () => {
	it("keeps a release cut under a bare version heading since the tag, with its items", async () => {
		const changelogPath = "packages/foo/CHANGELOG.md";
		const tagged = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Fix still pending.",
			"",
			"## [1.0.0]",
			"",
			"### Fixed",
			"",
			"- Fix one.",
			"",
		].join("\n");
		const cut = tagged.replace("## [1.0.0]", "## 1.1.0\n\n### Added\n\n- Add two.\n\n## [1.0.0]");
		const repoRoot = await changelogRepo(changelogPath, tagged);
		try {
			await Bun.write(path.join(repoRoot, changelogPath), cut);
			await gitIn(repoRoot)("commit", "-am", "release 1.1.0");

			const result = await runChangelogFixer({ repoRoot });

			expect(result.changedFiles).toEqual([]);
			expect(await Bun.file(path.join(repoRoot, changelogPath)).text()).toBe(cut);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("keeps a release cut's note when git puts the release heading in an earlier hunk", async () => {
		const changelogPath = "packages/foo/CHANGELOG.md";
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
		const cut = tagged
			.replace("### Fixed", "## 1.5.0\n\n### Fixed")
			.replace("- Existing work.", `- Existing work.\n${note}`);
		const repoRoot = await changelogRepo(changelogPath, tagged);
		try {
			await Bun.write(path.join(repoRoot, changelogPath), cut);
			const git = gitIn(repoRoot);
			await git("commit", "-am", "release 1.5.0");
			const hunks = (await git("diff", "--unified=0", "v1.0.0", "--", changelogPath)).text().split("\n@@ ").slice(1);
			expect(hunks.filter(hunk => hunk.includes("+## 1.5.0"))).toHaveLength(1);
			expect(hunks.find(hunk => hunk.includes(`+${note}`))).not.toContain("+## 1.5.0");

			const result = await runChangelogFixer({ repoRoot });

			expect(result.changedFiles).toEqual([]);
			expect(await Bun.file(path.join(repoRoot, changelogPath)).text()).toBe(cut);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("still promotes an item added since the tag to a release that was already out", async () => {
		const changelogPath = "packages/foo/CHANGELOG.md";
		const tagged = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [1.0.0]",
			"",
			"### Fixed",
			"",
			"- Fix one.",
			"",
		].join("\n");
		const repoRoot = await changelogRepo(changelogPath, tagged);
		try {
			await Bun.write(path.join(repoRoot, changelogPath), tagged.replace("- Fix one.", "- Fix one.\n- Late fix."));
			await gitIn(repoRoot)("commit", "-am", "late fix");

			const result = await runChangelogFixer({ repoRoot });

			expect(result.changedFiles.map(file => file.promotedItems)).toEqual([1]);
			expect(await Bun.file(path.join(repoRoot, changelogPath)).text()).toBe(
				[
					"# Changelog",
					"",
					"## [Unreleased]",
					"",
					"### Fixed",
					"",
					"- Late fix.",
					"",
					"## [1.0.0]",
					"",
					"### Fixed",
					"",
					"- Fix one.",
					"",
				].join("\n"),
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	for (const [kind, before, after] of [
		["bracketed release whose heading gained a date", "## [1.0.0]", "## [1.0.0] - 2026-01-01"],
		["bare release whose heading gained a date", "## 1.0.0", "## 1.0.0 - 2026-01-01"],
		["bare release whose heading's date changed", "## 1.0.0 - 2025-12-31", "## 1.0.0 - 2026-01-01"],
	] as const) {
		it(`promotes a note added under a ${kind}`, async () => {
			const changelogPath = "packages/foo/CHANGELOG.md";
			const note = "- A note added after the release went out.";
			const tagged = ["# Changelog", "", "## [Unreleased]", "", before, "", "### Fixed", "", "- Fix one.", ""].join(
				"\n",
			);
			const repoRoot = await changelogRepo(changelogPath, tagged);
			try {
				await Bun.write(
					path.join(repoRoot, changelogPath),
					tagged.replace(before, after).replace("- Fix one.", `- Fix one.\n${note}`),
				);
				await gitIn(repoRoot)("commit", "-am", "date the release and add a note");

				const result = await runChangelogFixer({ repoRoot });

				expect(result.changedFiles.map(file => file.promotedItems)).toEqual([1]);
				const written = await Bun.file(path.join(repoRoot, changelogPath)).text();
				expect(written.split(after)[0]).toContain(note);
			} finally {
				await fs.rm(repoRoot, { recursive: true, force: true });
			}
		});
	}

	for (const [destination, newPath, header] of [
		["a plain path", "packages/new-name/CHANGELOG.md", "+++ b/packages/new-name/CHANGELOG.md"],
		["a path with a space", "packages/new name/CHANGELOG.md", "+++ b/packages/new name/CHANGELOG.md\t"],
		["a non-ASCII path", "packages/über/CHANGELOG.md", '+++ "b/packages/\\303\\274ber/CHANGELOG.md"'],
		["a path with a double quote", 'packages/quo"te/CHANGELOG.md', '+++ "b/packages/quo\\"te/CHANGELOG.md"'],
		["a path with a backslash", "packages/back\\slash/CHANGELOG.md", '+++ "b/packages/back\\\\slash/CHANGELOG.md"'],
		["a path with a tab", "packages/tab\there/CHANGELOG.md", '+++ "b/packages/tab\\there/CHANGELOG.md"'],
		["a path with glob characters", "packages/[glob]*name/CHANGELOG.md", "+++ b/packages/[glob]*name/CHANGELOG.md"],
	] as const) {
		it(`reads the baseline through a rename git recognizes to ${destination}, promoting only the new note`, async () => {
			const oldPath = "packages/old-name/CHANGELOG.md";
			const note = "- A note added after the release went out.";
			const released = Array.from({ length: 30 }, (_, index) => `- Shipped fix number ${index}.`).join("\n");
			const tagged = [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"## [1.0.0]",
				"",
				"### Fixed",
				"",
				released,
				"",
			].join("\n");
			const repoRoot = await changelogRepo(oldPath, tagged);
			const git = gitIn(repoRoot);
			try {
				await fs.mkdir(path.dirname(path.join(repoRoot, newPath)), { recursive: true });
				await fs.rename(path.join(repoRoot, oldPath), path.join(repoRoot, newPath));
				await Bun.write(path.join(repoRoot, newPath), tagged.replace(released, `${released}\n${note}`));
				await git("add", "-A");
				await git("commit", "-m", "rename the package and add a note");
				const renames = (await git("diff", "--name-status", "-M", "-z", "v1.0.0")).text().split("\0");
				expect(renames.slice(1, 3)).toEqual([oldPath, newPath]);
				const patch = (
					await git("diff", "-M", "--unified=0", "v1.0.0", "--", `:(literal)${oldPath}`, `:(literal)${newPath}`)
				).text();
				expect(patch.split("\n")).toContain(header);

				const result = await runChangelogFixer({ repoRoot });

				expect(result.changedFiles.map(file => file.promotedItems)).toEqual([1]);
				const written = await Bun.file(path.join(repoRoot, newPath)).text();
				expect(written.split("## [1.0.0]")[0]).toContain(note);
				expect(written.split("## [1.0.0]")[1]).toContain("- Shipped fix number 29.");
			} finally {
				await fs.rm(repoRoot, { recursive: true, force: true });
			}
		});
	}

	for (const [kind, sibling] of [
		["beside it", "packages/z-old/ordinary/fixture.txt"],
		["below a directory that took its former path", `${SHIPPED_OLD_PATH}/fixture.txt`],
	] as const) {
		it(`keeps a renamed changelog's shipped notes when a file ${kind} adds a list item`, async () => {
			const repoRoot = await changelogRepo(SHIPPED_OLD_PATH, SHIPPED);
			const git = gitIn(repoRoot);
			try {
				await fs.mkdir(path.dirname(path.join(repoRoot, SHIPPED_NEW_PATH)), { recursive: true });
				await git("mv", SHIPPED_OLD_PATH, SHIPPED_NEW_PATH);
				// The sibling's list item sits on the line that holds the first shipped note in the changelog.
				await Bun.write(path.join(repoRoot, sibling), SIBLING_WITH_ITEM_ON_FIRST_NOTE_LINE);
				await git("add", "-A");
				await git("commit", "-m", "rename the changelog and add a sibling");
				const renames = (await git("diff", "--name-status", "-M", "-z", "v1.0.0")).text().split("\0");
				expect(renames.slice(0, 3)).toEqual(["R100", SHIPPED_OLD_PATH, SHIPPED_NEW_PATH]);
				// A literal pathspec for the former path selects a file below it: the patch holds a second file.
				const scoped = (
					await git(
						"diff",
						"--name-only",
						"-M",
						"-z",
						"v1.0.0",
						"--",
						`:(literal)${SHIPPED_NEW_PATH}`,
						`:(literal)${SHIPPED_OLD_PATH}`,
					)
				)
					.text()
					.split("\0");
				expect(scoped.includes(sibling)).toBe(sibling.startsWith(`${SHIPPED_OLD_PATH}/`));

				const result = await runChangelogFixer({ repoRoot });

				expect(result.changedFiles).toEqual([]);
				expect(await Bun.file(path.join(repoRoot, SHIPPED_NEW_PATH)).text()).toBe(SHIPPED);
			} finally {
				await fs.rm(repoRoot, { recursive: true, force: true });
			}
		});
	}

	it("promotes only a renamed changelog's own new note when a directory took its former path", async () => {
		const repoRoot = await changelogRepo(SHIPPED_OLD_PATH, SHIPPED);
		const git = gitIn(repoRoot);
		try {
			await fs.mkdir(path.dirname(path.join(repoRoot, SHIPPED_NEW_PATH)), { recursive: true });
			await git("mv", SHIPPED_OLD_PATH, SHIPPED_NEW_PATH);
			await Bun.write(path.join(repoRoot, SHIPPED_NEW_PATH), withNoteAfterLastShipped(SHIPPED));
			await Bun.write(path.join(repoRoot, SHIPPED_OLD_PATH, "fixture.txt"), SIBLING_WITH_ITEM_ON_FIRST_NOTE_LINE);
			await git("add", "-A");
			await git("commit", "-m", "rename the changelog, add a note and a sibling");

			const result = await runChangelogFixer({ repoRoot });

			expect(result.changedFiles.map(file => [file.path, file.promotedItems])).toEqual([[SHIPPED_NEW_PATH, 1]]);
			const [unreleased, released] = (await Bun.file(path.join(repoRoot, SHIPPED_NEW_PATH)).text()).split(
				"## [1.0.0]",
			);
			expect(unreleased).toContain(LATE_NOTE);
			expect(released).toContain("- Already-shipped first note.");
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("takes no line of one changelog's diff for another changelog", async () => {
		const otherPath = "packages/other/CHANGELOG.md";
		const other = SHIPPED.replaceAll("Already-shipped", "Other package's shipped");
		const repoRoot = await changelogRepo(SHIPPED_OLD_PATH, SHIPPED);
		const git = gitIn(repoRoot);
		try {
			await Bun.write(path.join(repoRoot, otherPath), other);
			await git("add", "-A");
			await git("commit", "--amend", "-m", "release");
			await git("tag", "-f", "v1.0.0");
			// The other changelog's new note lands on the line of this changelog's first shipped note.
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

			expect(result.changedFiles.map(file => [file.path, file.promotedItems])).toEqual([[otherPath, 1]]);
			expect(await Bun.file(path.join(repoRoot, SHIPPED_OLD_PATH)).text()).toBe(SHIPPED);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	for (const destination of ["ordinary", "new name", "über", "[glob]*name"]) {
		it(`promotes the own new note of a changelog renamed twice since the tag, to ${destination}`, async () => {
			const otherPath = "packages/other/CHANGELOG.md";
			const repoRoot = await changelogRepo(SHIPPED_OLD_PATH, SHIPPED);
			const git = gitIn(repoRoot);
			const finalPath = `packages/${destination}/CHANGELOG.md`;
			try {
				await Bun.write(
					path.join(repoRoot, otherPath),
					SHIPPED.replaceAll("Already-shipped", "Different released"),
				);
				await git("add", "-A");
				await git("commit", "--amend", "-m", "release");
				await git("tag", "-f", "v1.0.0");
				for (const [from, to] of [
					[SHIPPED_OLD_PATH, "packages/intermediate/CHANGELOG.md"],
					["packages/intermediate/CHANGELOG.md", finalPath],
				]) {
					await fs.mkdir(path.dirname(path.join(repoRoot, to)), { recursive: true });
					await git("mv", from, to);
					await git("commit", "-m", `rename to ${to}`);
				}
				await Bun.write(path.join(repoRoot, finalPath), withNoteAfterLastShipped(SHIPPED));
				await git("commit", "-am", "a note after both renames");
				const renames = (await git("diff", "--name-status", "-M", "-z", "v1.0.0")).text().split("\0");
				expect(renames.slice(1, 3)).toEqual([SHIPPED_OLD_PATH, finalPath]);

				const result = await runChangelogFixer({ repoRoot });

				expect(result.changedFiles.map(file => [file.path, file.promotedItems])).toEqual([[finalPath, 1]]);
				const [unreleased, released] = (await Bun.file(path.join(repoRoot, finalPath)).text()).split("## [1.0.0]");
				expect(unreleased).toContain(LATE_NOTE);
				expect(released).toContain("- Already-shipped first note.");
			} finally {
				await fs.rm(repoRoot, { recursive: true, force: true });
			}
		});
	}

	for (const change of ["mode", "binary"] as const) {
		it(`promotes ${change === "mode" ? "nothing from a changelog whose diff is a mode change" : "the note of a changelog marked binary, read as text"}`, async () => {
			const repoRoot = await changelogRepo(SHIPPED_OLD_PATH, SHIPPED);
			const git = gitIn(repoRoot);
			const file = path.join(repoRoot, SHIPPED_OLD_PATH);
			try {
				if (change === "mode") {
					await git("config", "core.filemode", "true");
					await fs.chmod(file, 0o755);
				} else {
					await Bun.write(path.join(repoRoot, ".gitattributes"), `${SHIPPED_OLD_PATH} -diff\n`);
					await Bun.write(file, withNoteAfterLastShipped(SHIPPED));
				}
				await git("add", "-A");
				await git("commit", "-m", `a ${change} change`);
				const patch = (await git("diff", "--unified=0", "v1.0.0", "--", SHIPPED_OLD_PATH)).text();
				expect(patch).toContain(change === "mode" ? "new mode 100755" : "Binary files");
				expect(patch).not.toContain("\n@@ ");

				const result = await runChangelogFixer({ repoRoot });

				const [unreleased, released] = (await Bun.file(file).text()).split("## [1.0.0]");
				expect(result.changedFiles.reduce((sum, changed) => sum + changed.promotedItems, 0)).toBe(
					change === "mode" ? 0 : 1,
				);
				expect(unreleased.includes(LATE_NOTE)).toBe(change === "binary");
				expect(released).toContain("- Already-shipped first note.");
			} finally {
				await fs.rm(repoRoot, { recursive: true, force: true });
			}
		});
	}

	it("reads its own diff whatever the repository's diff prefix and path quoting settings", async () => {
		const newPath = "packages/über/CHANGELOG.md";
		const repoRoot = await changelogRepo(SHIPPED_OLD_PATH, SHIPPED);
		const git = gitIn(repoRoot);
		try {
			await git("config", "diff.noprefix", "true");
			await git("config", "diff.mnemonicPrefix", "true");
			await git("config", "core.quotePath", "false");
			await fs.mkdir(path.dirname(path.join(repoRoot, newPath)), { recursive: true });
			await git("mv", SHIPPED_OLD_PATH, newPath);
			await Bun.write(path.join(repoRoot, newPath), withNoteAfterLastShipped(SHIPPED));
			await git("add", "-A");
			await git("commit", "-m", "rename the changelog and add a note");
			const patch = (await git("diff", "-M", "--unified=0", "v1.0.0")).text();
			expect(patch.split("\n")).toContain(`diff --git ${SHIPPED_OLD_PATH} ${newPath}`);

			const result = await runChangelogFixer({ repoRoot });

			expect(result.changedFiles.map(file => [file.path, file.promotedItems])).toEqual([[newPath, 1]]);
			expect((await Bun.file(path.join(repoRoot, newPath)).text()).split("## [1.0.0]")[0]).toContain(LATE_NOTE);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("keeps every release of a changelog that is new, promoting nothing out of it", async () => {
		const taggedPath = "packages/foo/CHANGELOG.md";
		const newPath = "packages/bar/CHANGELOG.md";
		const tagged = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [1.0.0]",
			"",
			"### Fixed",
			"",
			"- Fix one.",
			"",
		].join("\n");
		const repoRoot = await changelogRepo(taggedPath, tagged);
		try {
			await Bun.write(path.join(repoRoot, newPath), tagged);
			await gitIn(repoRoot)("add", "-A");
			await gitIn(repoRoot)("commit", "-m", "add a second package");

			const result = await runChangelogFixer({ repoRoot });

			expect(result.changedFiles).toEqual([]);
			expect(await Bun.file(path.join(repoRoot, newPath)).text()).toBe(tagged);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("runChangelogFixer --recover", () => {
	const repeated = "- Restart the remote worker.";
	const changelogPath = "packages/foo/CHANGELOG.md";
	const withHistory = (heading: string) =>
		["# Changelog", "", "## [Unreleased]", "", heading, "", "### Fixed", "", repeated, ""].join("\n");
	const current = [
		"# Changelog",
		"",
		"## [Unreleased]",
		"",
		"### Fixed",
		"",
		repeated,
		"",
		"## [2.0.0]",
		"",
		"### Fixed",
		"",
		"- Fix two.",
		"",
	].join("\n");

	it("drops an Unreleased note a tagged release holds", async () => {
		const repoRoot = await changelogRepo(changelogPath, withHistory("## [1.4.0]"));
		try {
			await Bun.write(path.join(repoRoot, changelogPath), current);
			await gitIn(repoRoot)("commit", "-am", "add an unreleased note");

			const result = await runChangelogFixer({ repoRoot, recover: true });

			expect(result.changedFiles.map(file => file.droppedReleasedDuplicates)).toEqual([1]);
			expect((await Bun.file(path.join(repoRoot, changelogPath)).text()).split("## [1.4.0]")[0]).not.toContain(
				repeated,
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("keeps an Unreleased note that only a tagged section which is no release holds", async () => {
		const repoRoot = await changelogRepo(changelogPath, withHistory("## Upgrade notes"));
		try {
			await Bun.write(path.join(repoRoot, changelogPath), current);
			await gitIn(repoRoot)("commit", "-am", "add an unreleased note");

			const result = await runChangelogFixer({ repoRoot, recover: true });

			expect(result.changedFiles.map(file => file.droppedReleasedDuplicates)).toEqual([]);
			expect((await Bun.file(path.join(repoRoot, changelogPath)).text()).split("## [2.0.0]")[0]).toContain(repeated);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("keeps the current notes of a section which is no release, not its tagged copy", async () => {
		const later = "- Drain the queue before an upgrade.";
		const tagged = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## Upgrade notes",
			"",
			"### Fixed",
			"",
			repeated,
			"",
			"## [1.0.0]",
			"",
			"### Fixed",
			"",
			"- Fix one.",
			"",
		].join("\n");
		const repoRoot = await changelogRepo(changelogPath, tagged);
		try {
			await Bun.write(path.join(repoRoot, changelogPath), tagged.replace(repeated, `${repeated}\n${later}`));
			await gitIn(repoRoot)("commit", "-am", "add an upgrade note");

			const result = await runChangelogFixer({ repoRoot, recover: true });

			expect(result.changedFiles.map(file => file.droppedReleasedDuplicates)).toEqual([]);
			const written = await Bun.file(path.join(repoRoot, changelogPath)).text();
			expect(written.split("## Upgrade notes")[1]?.split("## [1.0.0]")[0]).toContain(later);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	/** A changelog holding `versions` as releases, newest first, each with one note; `archiveLink` is its footer. */
	const releases = (versions: readonly string[], archiveLink?: string) => {
		const body = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			...versions.flatMap(version => [`## [${version}]`, "", "### Fixed", "", `- Fix in ${version}.`, ""]),
		].join("\n");
		return archiveLink === undefined ? body : `${body}\n${archiveLink}\n`;
	};
	const footer = `Older entries are archived in [${changelogPath}@0123456789ab](https://github.com/cybermonklabs/oh-my-pi/blob/0123456789abcdef0123456789abcdef01234567/${changelogPath}).`;

	it("takes no release from a tag on another line of history", async () => {
		const repoRoot = await changelogRepo(changelogPath, releases(["1.0.0"]));
		try {
			const git = gitIn(repoRoot);
			await git("checkout", "-b", "side");
			await Bun.write(path.join(repoRoot, changelogPath), releases(["9.9.9", "1.0.0"]));
			await git("commit", "-am", "a release on another line of history");
			await git("tag", "evidence/side");
			await git("checkout", "main");

			const result = await runChangelogFixer({ repoRoot, recover: true });

			expect(result.changedFiles).toEqual([]);
			expect(await Bun.file(path.join(repoRoot, changelogPath)).text()).toBe(releases(["1.0.0"]));
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("keeps the releases behind an archive footer collapsed and restores one missing above them", async () => {
		const repoRoot = await changelogRepo(changelogPath, releases(["1.0.0", "0.9.0"]));
		try {
			const git = gitIn(repoRoot);
			await Bun.write(path.join(repoRoot, changelogPath), releases(["1.1.0", "1.0.0", "0.9.0"]));
			await git("commit", "-am", "release 1.1.0");
			await git("tag", "v1.1.0");
			await Bun.write(path.join(repoRoot, changelogPath), releases(["1.2.0", "1.0.0"], footer));
			await git("commit", "-am", "release 1.2.0, 1.1.0 lost and 0.9.0 collapsed");

			const result = await runChangelogFixer({ repoRoot, recover: true });

			expect(result.changedFiles.map(file => file.collapsedReleases)).toEqual([0]);
			expect(await Bun.file(path.join(repoRoot, changelogPath)).text()).toBe(
				releases(["1.2.0", "1.1.0", "1.0.0"], footer),
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("changes no changelog with an archive footer that misses no release", async () => {
		const current = releases(["1.2.0", "1.1.0", "1.0.0"], footer);
		const repoRoot = await changelogRepo(changelogPath, releases(["1.0.0", "0.9.0", "0.8.0"]));
		try {
			const git = gitIn(repoRoot);
			await Bun.write(path.join(repoRoot, changelogPath), releases(["1.1.0", "1.0.0", "0.9.0", "0.8.0"]));
			await git("commit", "-am", "release 1.1.0");
			await git("tag", "v1.1.0");
			await Bun.write(path.join(repoRoot, changelogPath), current);
			await git("commit", "-am", "release 1.2.0");

			const result = await runChangelogFixer({ repoRoot, recover: true });

			expect(result.changedFiles).toEqual([]);
			expect(await Bun.file(path.join(repoRoot, changelogPath)).text()).toBe(current);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});
