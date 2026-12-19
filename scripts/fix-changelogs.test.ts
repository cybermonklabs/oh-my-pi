import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import {
	bulletMultisetChanges,
	collapseChangelogTail,
	collectPromotableAddedItemLines,
	fixChangelogContent,
	parseChangelog,
	parseItems,
	releaseBaseline,
	releaseChangelogContent,
	runChangelogFixer,
	runSamiSectionBackfill,
	splitArchiveFooter,
	verifyCompose,
} from "./fix-changelogs";
import type { ComposeVerification } from "./fix-changelogs";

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

		const lines = collectPromotableAddedItemLines(diff);

		expect(lines).toEqual(new Set([12, 33]));
	});

	it("does not promote items from newly added release sections", () => {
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

		const lines = collectPromotableAddedItemLines(diff);

		expect(lines).toEqual(new Set());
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

	it("keeps an added sami-section item whose text [Unreleased] also holds, and keeps both copies", () => {
		const content = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Dup.",
			"",
			"## [1.0.0-sami.20260103-010000] - 2026-01-03",
			"",
			"### Fixed",
			"",
			"- Dup.",
			"- Misplaced.",
			"",
		].join("\n");

		// Both section items read as added since the baseline (lines 13 and 14).
		const result = fixChangelogContent(content, new Set([13, 14]));

		expect(result.promotedItems).toBe(1);
		expect(result.content).toBe(
			content
				.replace("- Dup.\n- Misplaced.", "- Dup.")
				.replace("- Dup.\n\n## [1.0.0", "- Dup.\n- Misplaced.\n\n## [1.0.0"),
		);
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

/** A one-commit repository holding `content` at `changelogPath`, tagged as a release. */
async function changelogRepo(changelogPath: string, content: string): Promise<string> {
	const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-floor-"));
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

/** A git runner for a fixture repository with a fixed identity and no user config. */
function fixtureGit(repoRoot: string, env: Record<string, string> = {}) {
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
				...env,
			});
}

const FOO = "packages/foo/CHANGELOG.md";
const BAR = "packages/bar/CHANGELOG.md";

/** `[Unreleased]` with the given category blocks, then the released 1.0.0 section. */
function fooChangelog(...categories: [title: string, bullets: string[]][]): string {
	const blocks = categories.flatMap(([title, bullets]) => [`### ${title}`, "", ...bullets, ""]);
	return [
		"# Changelog",
		"",
		"## [Unreleased]",
		"",
		...blocks,
		"## [1.0.0] - 2025-01-01",
		"",
		"### Fixed",
		"",
		"- Old.",
		"",
	].join("\n");
}

function barChangelog(...bullets: string[]): string {
	const body = bullets.length > 0 ? ["### Fixed", "", ...bullets, ""] : [];
	return ["# Changelog", "", "## [Unreleased]", "", ...body].join("\n").replace(/\n+$/, "\n");
}

/** The released commit's changelogs by default: foo's [Unreleased] holds `- A.`, a two-line `- B.` and `- Dup.` twice; bar's holds `- C.`. */
const RELEASED = {
	foo: fooChangelog(["Added", ["- A.", "- Dup.", "- Dup."]], ["Fixed", ["- B.", "  second line of B."]]),
	bar: barChangelog("- C."),
};

/** v1.0.0 (both [Unreleased] empty), then the released commit (returned, tagged as the published release), then the candidate. */
async function releaseRepo(
	candidate: { foo: string; bar: string },
	releasedFiles: { foo: string; bar: string } = RELEASED,
): Promise<{ repoRoot: string; released: string }> {
	const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-release-"));
	const git = fixtureGit(repoRoot, { GIT_COMMITTER_DATE: "2026-01-05T23:30:00-05:00" });
	await git("init", "-b", "main");
	await Bun.write(path.join(repoRoot, FOO), fooChangelog());
	await Bun.write(path.join(repoRoot, BAR), barChangelog());
	await git("add", "-A");
	await git("commit", "-m", "1.0.0");
	await git("tag", "v1.0.0");
	await Bun.write(path.join(repoRoot, FOO), releasedFiles.foo);
	await Bun.write(path.join(repoRoot, BAR), releasedFiles.bar);
	await git("add", "-A");
	await git("commit", "-m", "released");
	const released = (await git("rev-parse", "HEAD")).text().trim();
	// The published release's tag, as `git fetch --tags` brings it; "1.1.0" is the unstamped version one test gives.
	await git("tag", RELEASE_VERSION);
	await git("tag", "v1.1.0");
	await Bun.write(path.join(repoRoot, FOO), candidate.foo);
	await Bun.write(path.join(repoRoot, BAR), candidate.bar);
	await git("add", "-A");
	await git("commit", "--allow-empty", "-m", "candidate");
	return { repoRoot, released };
}

/** The candidate: the released bullets plus `- New.` (Added) and `- Newer fix.` (Fixed) from later members. */
const CANDIDATE = {
	foo: fooChangelog(
		["Added", ["- A.", "- Dup.", "- New.", "- Dup."]],
		["Fixed", ["- B.", "  second line of B.", "- Newer fix."]],
	),
	bar: barChangelog("- C."),
};

/** The fixer's command line against `repoRoot`, reading no user or system git config, with `env` added. */
async function runFixer(repoRoot: string, env: Record<string, string>, args: readonly string[]) {
	const result =
		await $`${process.execPath} ${path.join(import.meta.dir, "fix-changelogs.ts")} --repo-root ${repoRoot} ${args}`
			.env({ ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...env })
			.quiet()
			.nothrow();
	return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

async function runRelease(repoRoot: string, ...args: string[]) {
	return runFixer(repoRoot, {}, args);
}

/** `--verify-compose <merge> <args>` on the checkout as it is: OMP_REPO the fork, as for the collapse. */
async function runVerifyAsIs(repoRoot: string, merge: string, ...args: string[]) {
	return runFixer(repoRoot, { OMP_REPO: FORK_REPO }, ["--verify-compose", merge, ...args]);
}

/**
 * `--verify-compose <merge> <args>` as the release owner runs it: the step's output committed first (a commit only
 * when the checkout differs from HEAD), then the verifier on that commit.
 */
async function runVerify(repoRoot: string, merge: string, ...args: string[]) {
	const git = fixtureGit(repoRoot);
	await git("add", "-A");
	if ((await git("diff", "--cached", "--quiet").nothrow()).exitCode !== 0) await git("commit", "-m", "composed");
	return runVerifyAsIs(repoRoot, merge, ...args);
}

/** `text` as one POSIX shell word, the way the fixer prints a suggested `--edit`. */
function shellQuoted(text: string): string {
	return `'${text.replaceAll("'", `'\\''`)}'`;
}

/**
 * Every bullet of a changelog as a sorted list of item texts: each section in the file, then each section
 * that only the archive link's target still holds, following that file's own link in turn (what a
 * collapse archived).
 */
async function bulletsThroughArchive(repoRoot: string, changelogPath: string, content: string): Promise<string[]> {
	const bullets: string[] = [];
	const seen = new Set<string>();
	let current: string | undefined = content;
	while (current !== undefined) {
		const { body, archiveLink } = splitArchiveFooter(current);
		for (const section of parseChangelog(body).sections) {
			if (seen.has(section.title)) continue;
			seen.add(section.title);
			for (const subsection of section.subsections) {
				for (const item of parseItems(subsection.lines)) bullets.push(item.lines.join("\n"));
			}
		}
		const commit = archiveLink?.match(/\/blob\/([0-9a-f]{40})\//)?.[1];
		current = commit ? (await fixtureGit(repoRoot)("show", `${commit}:${changelogPath}`)).text() : undefined;
	}
	return bullets.sort();
}

/** CANDIDATE's foo once the released commit's bullets moved out of [Unreleased]. */
const RELEASED_FOO = [
	"# Changelog",
	"",
	"## [Unreleased]",
	"",
	"### Added",
	"",
	"- New.",
	"",
	"### Fixed",
	"",
	"- Newer fix.",
	"",
	"## [1.1.0-sami.20260106-043000] - 2026-01-06",
	"",
	"### Added",
	"",
	"- A.",
	"- Dup.",
	"- Dup.",
	"",
	"### Fixed",
	"",
	"- B.",
	"  second line of B.",
	"",
	"## [1.0.0] - 2025-01-01",
	"",
	"### Fixed",
	"",
	"- Old.",
	"",
].join("\n");

describe("fix-changelogs --release", () => {
	const version = "v1.1.0-sami.20260106-043000";

	it("moves exactly the released commit's [Unreleased] bullets into the release's section", async () => {
		const { repoRoot, released } = await releaseRepo(CANDIDATE);
		try {
			const run = await runRelease(repoRoot, "--release", version, "--released-at", released);

			expect(run.exitCode).toBe(0);
			expect(await Bun.file(path.join(repoRoot, FOO)).text()).toBe(RELEASED_FOO);
			expect(await Bun.file(path.join(repoRoot, BAR)).text()).toBe(
				[
					"# Changelog",
					"",
					"## [Unreleased]",
					"",
					"## [1.1.0-sami.20260106-043000] - 2026-01-06",
					"",
					"### Fixed",
					"",
					"- C.",
					"",
				].join("\n"),
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("prints the number of bullets moved for each changelog", async () => {
		const { repoRoot, released } = await releaseRepo(CANDIDATE);
		try {
			const run = await runRelease(repoRoot, "--release", version, "--released-at", released);

			expect(run.stdout).toContain(`  ${BAR}: 1 bullet(s) moved`);
			expect(run.stdout).toContain(`  ${FOO}: 4 bullet(s) moved`);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses, naming the file, the whole bullet and its diff hunk, when a released bullet was deleted or changed", async () => {
		// A later member dropped one copy of Dup (its own hunk, nothing added there) and reworded B's second
		// line (its own hunk too: Newer fix went in above B, as unrelated additions mostly land elsewhere).
		const candidate = {
			foo: fooChangelog(
				["Added", ["- New.", "- A.", "- Dup."]],
				["Fixed", ["- Newer fix.", "- B.", "  second line of B, reworded."]],
			),
			bar: barChangelog("- C."),
		};
		const { repoRoot, released } = await releaseRepo(candidate);
		try {
			const run = await runRelease(repoRoot, "--release", version, "--released-at", released);

			expect(run.exitCode).not.toBe(0);
			expect(run.stderr).toContain(`${FOO}: - Dup.`);
			// The hunk that removed it, as `git diff <commit>` prints it.
			expect(run.stderr).toMatch(/@@ -\d+(,\d+)? \+\d+(,\d+)? @@\n\s+-- Dup\./);
			// B's rewording is refused too: the diff only suggests it, with the --edit that would move it.
			expect(run.stderr).toContain(`${FOO}: - B.\n`);
			expect(run.stderr).toContain(
				`--edit ${FOO} Fixed '- B.\n  second line of B.' Fixed '- B.\n  second line of B, reworded.'`,
			);
			expect(run.stderr).not.toContain(`${FOO}: - A.`);
			// Nothing is written, not even the changelog that could be released.
			expect(await Bun.file(path.join(repoRoot, FOO)).text()).toBe(candidate.foo);
			expect(await Bun.file(path.join(repoRoot, BAR)).text()).toBe(candidate.bar);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses a release whose section a changelog already has, and writes nothing", async () => {
		const { repoRoot, released } = await releaseRepo(CANDIDATE);
		try {
			const first = await runRelease(repoRoot, "--release", version, "--released-at", released);
			expect(first.exitCode).toBe(0);
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();
			const bar = await Bun.file(path.join(repoRoot, BAR)).text();

			const again = await runRelease(repoRoot, "--release", version, "--released-at", released);

			expect(again.exitCode).not.toBe(0);
			expect(again.stderr).toContain(`${BAR}: a [1.1.0-sami.20260106-043000] section already exists`);
			expect(await Bun.file(path.join(repoRoot, FOO)).text()).toBe(foo);
			expect(await Bun.file(path.join(repoRoot, BAR)).text()).toBe(bar);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("names the section for --released-on when given", async () => {
		const { repoRoot, released } = await releaseRepo(CANDIDATE);
		try {
			await runRelease(repoRoot, "--release", version, "--released-at", released, "--released-on", "2026-02-03");

			expect(await Bun.file(path.join(repoRoot, BAR)).text()).toContain(
				"## [1.1.0-sami.20260106-043000] - 2026-02-03\n",
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("dates a version without a sami stamp by the released commit's UTC commit date", async () => {
		const { repoRoot, released } = await releaseRepo(CANDIDATE);
		try {
			await runRelease(repoRoot, "--release", "1.1.0", "--released-at", released);

			// Committed 2026-01-05T23:30:00-05:00, which is 2026-01-06 in UTC.
			expect(await Bun.file(path.join(repoRoot, BAR)).text()).toContain("## [1.1.0] - 2026-01-06\n");
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("keeps every bullet through a collapse, counting archived sections through the archive link", async () => {
		// The archived section must outweigh the footer for a collapse to shrink the file.
		const old = `- Old. ${"x".repeat(400)}`;
		const { repoRoot, released } = await releaseRepo({ ...CANDIDATE, foo: CANDIDATE.foo.replace("- Old.", old) });
		try {
			const before = await Bun.file(path.join(repoRoot, FOO)).text();
			const head = (await fixtureGit(repoRoot)("rev-parse", "HEAD")).text().trim();
			const repo = process.env.OMP_REPO ?? process.env.GITHUB_REPOSITORY ?? "can1357/oh-my-pi";
			const link = `Older entries are archived in [${FOO}@${head.slice(0, 12)}](https://github.com/${repo}/blob/${head}/${FOO}).`;
			// Budget for everything but the 1.0.0 section, which the collapse archives.
			const maxBytes = RELEASED_FOO.indexOf("\n\n## [1.0.0]") + 1 + Buffer.byteLength(`\n${link}\n`, "utf8");
			const result = await runChangelogFixer({ repoRoot, maxBytes, release: { version, commit: released } });
			const after = await Bun.file(path.join(repoRoot, FOO)).text();

			expect(result.changedFiles.find(file => file.path === FOO)?.collapsedReleases).toBe(1);
			expect(after).not.toContain("## [1.0.0]");
			expect(await bulletsThroughArchive(repoRoot, FOO, after)).toEqual(
				await bulletsThroughArchive(repoRoot, FOO, before),
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("changes nothing without --release", async () => {
		const { repoRoot } = await releaseRepo(CANDIDATE);
		try {
			const run = await runRelease(repoRoot, "--check");

			expect(run.stdout).toContain("Changelogs already clean");
			expect(run.exitCode).toBe(0);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("keeps a newer copy of a released bullet in [Unreleased] through the plain runs after it", async () => {
		// The released commit's [Unreleased] holds `- Dup.` twice; a later member added a third copy.
		const candidate = {
			...CANDIDATE,
			foo: fooChangelog(
				["Added", ["- A.", "- Dup.", "- New.", "- Dup.", "- Dup."]],
				["Fixed", ["- B.", "  second line of B.", "- Newer fix."]],
			),
		};
		const { repoRoot, released } = await releaseRepo(candidate);
		try {
			expect((await runRelease(repoRoot, "--release", version, "--released-at", released)).exitCode).toBe(0);
			const afterRelease = await Bun.file(path.join(repoRoot, FOO)).text();
			const unreleased = parseChangelog(afterRelease).sections[0]!;
			expect(
				unreleased.subsections.flatMap(subsection =>
					parseItems(subsection.lines).map(item => item.lines.join("\n")),
				),
			).toEqual(["- New.", "- Dup.", "- Newer fix."]);

			const check = await runRelease(repoRoot, "--check");
			expect(check.stdout).toContain("Changelogs already clean");
			expect(check.exitCode).toBe(0);
			expect((await runRelease(repoRoot)).exitCode).toBe(0);
			expect(await Bun.file(path.join(repoRoot, FOO)).text()).toBe(afterRelease);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("keeps the new release's section when a tight budget collapses, also below a newer section", async () => {
		const old = `- Old. ${"x".repeat(400)}`;
		const foo = CANDIDATE.foo
			.replace("- Old.", old)
			.replace(
				"## [1.0.0] - 2025-01-01",
				"## [1.2.0] - 2026-02-01\n\n### Fixed\n\n- Twelve.\n\n## [1.0.0] - 2025-01-01",
			);
		const { repoRoot, released } = await releaseRepo({ ...CANDIDATE, foo });
		try {
			const before = await Bun.file(path.join(repoRoot, FOO)).text();
			// Room for less than [Unreleased] and [1.2.0]: everything a collapse may take, it takes.
			const result = await runChangelogFixer({ repoRoot, maxBytes: 200, release: { version, commit: released } });
			const after = await Bun.file(path.join(repoRoot, FOO)).text();

			expect(parseChangelog(splitArchiveFooter(after).body).sections.map(section => section.title)).toEqual([
				"Unreleased",
				"1.2.0",
				"1.1.0-sami.20260106-043000",
			]);
			expect(result.changedFiles.find(file => file.path === FOO)?.collapsedReleases).toBe(1);
			expect(await bulletsThroughArchive(repoRoot, FOO, after)).toEqual(
				await bulletsThroughArchive(repoRoot, FOO, before),
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("moves a released bullet a later member edited only under --edit, after printing the diff's suggestion", async () => {
		// ea8ec0653dc extended the last bullet of coding-agent's [Unreleased] Fixed after 9ae88b95 released it. In
		// `git diff 9ae88b95 917b9ddd` that edit is a hunk of its own (`@@ -742 +756 @@`); the new bullets went in
		// elsewhere, as Newer fix does here.
		const [releasedBullets, editedBullets] = await Promise.all(
			["ea8ec0653dc-released.md", "ea8ec0653dc-edited.md"].map(async name =>
				(await Bun.file(path.join(import.meta.dir, "fixtures/fix-changelogs", name)).text()).trimEnd().split("\n"),
			),
		);
		const releasedBullet = releasedBullets.at(-1)!;
		const editedBullet = editedBullets.at(-1)!;
		const candidate = { foo: fooChangelog(["Fixed", ["- Newer fix.", ...editedBullets]]), bar: barChangelog("- C.") };
		const { repoRoot, released } = await releaseRepo(candidate, {
			foo: fooChangelog(["Fixed", releasedBullets]),
			bar: barChangelog("- C."),
		});
		try {
			const refused = await runRelease(repoRoot, "--release", version, "--released-at", released);

			expect(refused.exitCode).not.toBe(0);
			expect(refused.stderr).toContain(`${FOO}: ${releasedBullet}`);
			expect(refused.stderr).toContain("suggested, word overlap 0.93");
			expect(refused.stderr).toContain(
				`--edit ${FOO} Fixed ${shellQuoted(releasedBullet)} Fixed ${shellQuoted(editedBullet)}`,
			);
			expect(await Bun.file(path.join(repoRoot, FOO)).text()).toBe(candidate.foo);

			const run = await runRelease(
				repoRoot,
				"--release",
				version,
				"--released-at",
				released,
				"--edit",
				FOO,
				"Fixed",
				releasedBullet,
				"Fixed",
				editedBullet,
			);

			expect(run.exitCode).toBe(0);
			expect(run.stdout).toContain(`  ${FOO}: 6 bullet(s) moved, 1 of them edited since ${released.slice(0, 12)}:`);
			expect(run.stdout).toContain(`    was: ${releasedBullet}\n    now: ${editedBullet}\n    (paired by --edit)\n`);
			const sections = parseChangelog(await Bun.file(path.join(repoRoot, FOO)).text()).sections;
			const items = (title: string) =>
				sections
					.find(section => section.title === title)!
					.subsections.flatMap(subsection => parseItems(subsection.lines).map(item => item.lines.join("\n")));
			expect(items("1.1.0-sami.20260106-043000")).toEqual(editedBullets);
			expect(items("Unreleased")).toEqual(["- Newer fix."]);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("the collapse's archive target", () => {
	it("refuses a collapse that would archive a section the archive target does not hold, and writes nothing", async () => {
		const committed = fooChangelog(["Fixed", ["- Pending."]]);
		const repoRoot = await changelogRepo(FOO, committed);
		try {
			// An older release added in the working tree only: the last commit touching the file lacks it.
			const uncommitted = `${committed}\n## [0.9.0] - 2024-01-01\n\n### Fixed\n\n- Uncommitted. ${"x".repeat(400)}\n`;
			await Bun.write(path.join(repoRoot, FOO), uncommitted);
			const maxBytes = Buffer.byteLength(committed, "utf8") + 400;

			await expect(runChangelogFixer({ repoRoot, maxBytes })).rejects.toThrow(
				`${FOO}: the collapse would archive [0.9.0], which`,
			);
			expect(await Bun.file(path.join(repoRoot, FOO)).text()).toBe(uncommitted);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("release section order", () => {
	it("orders two sami releases of one day by their time stamp", () => {
		const content = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [1.1.0-sami.20260106-010000] - 2026-01-06",
			"",
			"### Fixed",
			"",
			"- Earlier.",
			"",
			"## [1.1.0-sami.20260106-090000] - 2026-01-06",
			"",
			"### Fixed",
			"",
			"- Later.",
			"",
			"## [1.1.0] - 2026-01-05",
			"",
			"### Fixed",
			"",
			"- Upstream.",
			"",
		].join("\n");

		const sections = parseChangelog(fixChangelogContent(content, new Set()).content).sections.map(s => s.title);

		expect(sections).toEqual(["Unreleased", "1.1.0-sami.20260106-090000", "1.1.0-sami.20260106-010000", "1.1.0"]);
	});
});

/** A changelog with `unreleased` lines under [Unreleased], then the released 1.0.0 section. */
function samiChangelog(...unreleased: string[]): string {
	return [
		"# Changelog",
		"",
		"## [Unreleased]",
		"",
		...unreleased,
		"",
		"## [1.0.0] - 2025-01-01",
		"",
		"### Fixed",
		"",
		"- Old.",
		"",
	]
		.join("\n")
		.replace(/\n{3,}/g, "\n\n");
}

/** The composed tree the backfill reads: what three sami releases carried, plus a newer bullet, a newer copy, an edit. */
const COMPOSED = samiChangelog(
	"- Loose.",
	"",
	"### Added",
	"",
	"- A.",
	"- Dup.",
	"- Dup.",
	"- New.",
	"",
	"### Fixed",
	"",
	"- B.",
	"  second line of B.",
	"- Edited B2.",
);

/**
 * v1.0.0 and an empty sami release, a sami release carrying `- A.`, one carrying A, Dup and B (tagged twice,
 * as one commit can be), then the composed tree, committed. bar has no fork bullets.
 */
async function backfillRepo(composed = COMPOSED): Promise<string> {
	const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-backfill-"));
	const git = fixtureGit(repoRoot);
	const commit = async (foo: string, ...tags: string[]) => {
		await Bun.write(path.join(repoRoot, FOO), foo);
		await git("add", "-A");
		await git("commit", "-m", tags[0] ?? "composed");
		for (const tag of tags) await git("tag", tag);
	};
	await git("init", "-b", "main");
	await Bun.write(path.join(repoRoot, BAR), barChangelog());
	await commit(samiChangelog(), "v1.0.0", "v1.0.0-sami.20260101-000000");
	await commit(samiChangelog("### Added", "", "- A."), "v1.0.0-sami.20260102-010000");
	await commit(
		samiChangelog("### Added", "", "- A.", "- Dup.", "", "### Fixed", "", "- B.", "  second line of B.", "- B2."),
		"v1.0.0-sami.20260104-000000",
		"v1.0.0-sami.20260103-010000",
	);
	await commit(composed);
	return repoRoot;
}

describe("fix-changelogs --backfill-sami-sections", () => {
	it("moves each [Unreleased] bullet into the section of the earliest sami release that carried it", async () => {
		const repoRoot = await backfillRepo();
		try {
			const run = await runRelease(repoRoot, "--backfill-sami-sections");

			expect(run.exitCode).toBe(0);
			expect(await Bun.file(path.join(repoRoot, FOO)).text()).toBe(
				[
					"# Changelog",
					"",
					"## [Unreleased]",
					"",
					"- Loose.",
					"",
					"### Added",
					"",
					"- Dup.",
					"- New.",
					"",
					"### Fixed",
					"",
					"- Edited B2.",
					"",
					"## [1.0.0-sami.20260103-010000] - 2026-01-03",
					"",
					"### Added",
					"",
					"- Dup.",
					"",
					"### Fixed",
					"",
					"- B.",
					"  second line of B.",
					"",
					"## [1.0.0-sami.20260102-010000] - 2026-01-02",
					"",
					"### Added",
					"",
					"- A.",
					"",
					"## [1.0.0] - 2025-01-01",
					"",
					"### Fixed",
					"",
					"- Old.",
					"",
				].join("\n"),
			);
			expect(await Bun.file(path.join(repoRoot, BAR)).text()).toBe(barChangelog());
			expect(run.stdout).toContain(`  ${FOO}: 3 bullet(s) into 2 section(s), 4 left in [Unreleased]:\n`);
			expect(run.stdout).toContain("    - Edited B2.\n");
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("keeps every bullet through the backfill and the collapse after it, and leaves --check clean", async () => {
		// The oldest sections must outweigh the footer for a collapse to shrink the file.
		const repoRoot = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
		try {
			const before = await Bun.file(path.join(repoRoot, FOO)).text();
			expect((await runRelease(repoRoot, "--backfill-sami-sections")).exitCode).toBe(0);
			await fixtureGit(repoRoot)("commit", "-am", "backfill");
			const backfilled = await Bun.file(path.join(repoRoot, FOO)).text();
			const head = (await fixtureGit(repoRoot)("rev-parse", "HEAD")).text().trim();
			const repo = process.env.OMP_REPO ?? process.env.GITHUB_REPOSITORY ?? "can1357/oh-my-pi";
			const link = `Older entries are archived in [${FOO}@${head.slice(0, 12)}](https://github.com/${repo}/blob/${head}/${FOO}).`;
			// Budget for [Unreleased] and the newest sami section: the older one and 1.0.0 collapse.
			const maxBytes =
				backfilled.indexOf("\n\n## [1.0.0-sami.20260102-010000]") + 1 + Buffer.byteLength(`\n${link}\n`, "utf8");

			const collapse = await runChangelogFixer({ repoRoot, maxBytes });
			const after = await Bun.file(path.join(repoRoot, FOO)).text();

			expect(collapse.changedFiles.find(file => file.path === FOO)?.collapsedReleases).toBe(2);
			expect(await bulletsThroughArchive(repoRoot, FOO, after)).toEqual(
				await bulletsThroughArchive(repoRoot, FOO, before),
			);
			await fixtureGit(repoRoot)("commit", "-am", "collapse");
			const check = await runCheck(repoRoot);
			expect(check.stdout).toContain("Changelogs already clean");
			expect(check.exitCode).toBe(0);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses a changelog that already has a sami section, and writes nothing", async () => {
		const repoRoot = await backfillRepo();
		try {
			expect((await runRelease(repoRoot, "--backfill-sami-sections")).exitCode).toBe(0);
			const once = await Bun.file(path.join(repoRoot, FOO)).text();

			const again = await runRelease(repoRoot, "--backfill-sami-sections");

			expect(again.exitCode).not.toBe(0);
			expect(again.stderr).toContain(`${FOO}: already has the sami section [1.0.0-sami.20260103-010000]`);
			expect(await Bun.file(path.join(repoRoot, FOO)).text()).toBe(once);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("bulletMultisetChanges", () => {
	it("is empty when bullets only moved between sections", () => {
		expect(
			bulletMultisetChanges(
				COMPOSED,
				COMPOSED.replace("- A.\n", "").replace("- Old.", "- Old.\n\n### Added\n\n- A."),
			),
		).toEqual([]);
	});

	it("names a dropped copy and a bullet that changed category", () => {
		const after = COMPOSED.replace("- Dup.\n", "")
			.replace("- New.\n", "")
			.replace("- Edited B2.", "- Edited B2.\n- New.");

		expect(bulletMultisetChanges(COMPOSED, after)).toEqual([
			"(Added) - Dup.: 2 before, 1 after",
			"(Added) - New.: 1 before, 0 after",
			"(Fixed) - New.: 0 before, 1 after",
		]);
	});
});

/** Each bullet of `content`'s `[title]` section as `(category) text`, in file order; `()` above any category heading. */
function sectionBullets(content: string, title: string): string[] {
	const section = parseChangelog(splitArchiveFooter(content).body).sections.find(
		candidate => candidate.title === title,
	);
	if (!section) return [];
	return [
		["", section.leadingLines] as const,
		...section.subsections.map(subsection => [subsection.title, subsection.lines] as const),
	].flatMap(([category, lines]) => parseItems(lines).map(item => `(${category}) ${item.lines.join("\n")}`));
}

/** foo with a Fixed block of `bullets` (one line each) under [Unreleased]; bar holding `- C.`. */
function fixedOnly(...bullets: string[]): { foo: string; bar: string } {
	return { foo: fooChangelog(["Fixed", bullets]), bar: barChangelog("- C.") };
}

const ALPHA = "- Alpha parser fix keeps long inputs whole when the stream splits them.";
const ALPHA_EDITED = "- Alpha parser fix keeps long inputs whole when the stream splits them mid-token.";
const BETA = "- Beta renderer fix keeps wide tables aligned when their columns wrap.";
const BETA_EDITED = "- Beta renderer fix keeps wide tables aligned when their columns wrap twice.";
const BRAND_NEW = "- Brand new renderer fix (new).";
const RELEASE_VERSION = "v1.1.0-sami.20260106-043000";
const RELEASE_TITLE = "1.1.0-sami.20260106-043000";

/** `--release` on a repository whose released commit's foo Fixed block is `released` and whose tree's is `tree`. */
async function releaseFixed(released: string[], tree: string[], ...extra: string[]) {
	const repo = await releaseRepo(fixedOnly(...tree), fixedOnly(...released));
	const run = await runRelease(repo.repoRoot, "--release", RELEASE_VERSION, "--released-at", repo.released, ...extra);
	const foo = await Bun.file(path.join(repo.repoRoot, FOO)).text();
	return { ...repo, run, foo };
}

describe("fix-changelogs --release edit pairing", () => {
	it("refuses a hunk that adds a new bullet beside a released bullet's edit (S1)", async () => {
		const { repoRoot, run, foo } = await releaseFixed([ALPHA], [BRAND_NEW, ALPHA_EDITED]);
		try {
			expect(run.exitCode).not.toBe(0);
			expect(run.stderr).toContain(`${FOO}: ${ALPHA}`);
			expect(foo).toBe(fixedOnly(BRAND_NEW, ALPHA_EDITED).foo);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("moves the bullet --edit names for a refused hunk, and leaves the new one (S1)", async () => {
		const { repoRoot, run, foo } = await releaseFixed(
			[ALPHA],
			[BRAND_NEW, ALPHA_EDITED],
			"--edit",
			FOO,
			"Fixed",
			ALPHA,
			"Fixed",
			ALPHA_EDITED,
		);
		try {
			expect(run.exitCode).toBe(0);
			expect(sectionBullets(foo, RELEASE_TITLE)).toEqual([`(Fixed) ${ALPHA_EDITED}`]);
			expect(sectionBullets(foo, "Unreleased")).toEqual([`(Fixed) ${BRAND_NEW}`]);
			expect(run.stdout).toContain(`    was: ${ALPHA}\n    now: ${ALPHA_EDITED}\n`);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses a deleted bullet whose hunk adds one unrelated bullet (S2)", async () => {
		const deleted = "- Deleted bullet about the cache.";
		const { repoRoot, run, foo } = await releaseFixed([deleted], [BRAND_NEW]);
		try {
			expect(run.exitCode).not.toBe(0);
			expect(run.stderr).toContain(`${FOO}: ${deleted}`);
			expect(foo).toBe(fixedOnly(BRAND_NEW).foo);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses an edit whose hunk also adds a new bullet before it (S3)", async () => {
		const two = "- Two: the parser keeps a trailing comment.";
		const { repoRoot, run, foo } = await releaseFixed(
			["- One.", two],
			["- One.", "- New.", "- Two: the parser keeps a trailing comment, edited."],
		);
		try {
			expect(run.exitCode).not.toBe(0);
			expect(run.stderr).toContain(`${FOO}: ${two}`);
			expect(sectionBullets(foo, RELEASE_TITLE)).toEqual([]);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses a deletion beside an unrelated addition that shares a word", async () => {
		const { repoRoot, run, foo } = await releaseFixed(
			["- Published documentation fix."],
			["- Unrelated new parser fix."],
		);
		try {
			expect(run.exitCode).not.toBe(0);
			expect(run.stderr).toContain(`${FOO}: - Published documentation fix.`);
			expect(foo).toBe(fixedOnly("- Unrelated new parser fix.").foo);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses a two-for-two hunk, and moves each edit --edit maps", async () => {
		const refused = await releaseFixed([ALPHA, BETA], [BETA_EDITED, ALPHA_EDITED]);
		try {
			expect(refused.run.exitCode).not.toBe(0);
			expect(refused.run.stderr).toContain(`${FOO}: ${ALPHA}`);
			expect(refused.run.stderr).toContain(`${FOO}: ${BETA}`);
		} finally {
			await fs.rm(refused.repoRoot, { recursive: true, force: true });
		}
		const mapped = await releaseFixed(
			[ALPHA, BETA],
			[BETA_EDITED, ALPHA_EDITED],
			"--edit",
			FOO,
			"Fixed",
			ALPHA,
			"Fixed",
			ALPHA_EDITED,
			"--edit",
			FOO,
			"Fixed",
			BETA,
			"Fixed",
			BETA_EDITED,
		);
		try {
			expect(mapped.run.exitCode).toBe(0);
			expect(mapped.run.stdout).toContain(`    was: ${ALPHA}\n    now: ${ALPHA_EDITED}\n`);
			expect(mapped.run.stdout).toContain(`    was: ${BETA}\n    now: ${BETA_EDITED}\n`);
			expect(sectionBullets(mapped.foo, RELEASE_TITLE)).toEqual([
				`(Fixed) ${BETA_EDITED}`,
				`(Fixed) ${ALPHA_EDITED}`,
			]);
			expect(sectionBullets(mapped.foo, "Unreleased")).toEqual([]);
		} finally {
			await fs.rm(mapped.repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses an --edit that maps no missing released bullet, and writes nothing", async () => {
		const { repoRoot, run, foo } = await releaseFixed(
			[ALPHA],
			[ALPHA, BRAND_NEW],
			"--edit",
			FOO,
			"Fixed",
			"- Nope.",
			"Fixed",
			BRAND_NEW,
		);
		try {
			expect(run.exitCode).not.toBe(0);
			expect(run.stderr).toContain(
				`--edit ${FOO} Fixed '- Nope.' Fixed '${BRAND_NEW}': no released bullet of that category and text is left unmatched in ${FOO}`,
			);
			expect(foo).toBe(fixedOnly(ALPHA, BRAND_NEW).foo);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

const HTML_NOTE = "- The HTML preview keeps embedded images when the page reloads.";
const PDF_NOTE = "- The PDF preview keeps embedded images when the page reloads.";

describe("fix-changelogs --release moves a changed released bullet only under an explicit --edit", () => {
	it("refuses a deletion beside a near-copy addition in one hunk, printing the pair, its score and the --edit", async () => {
		// One commit deleted the HTML note, the next added the PDF note: `git diff <released>` shows one hunk.
		const { repoRoot, run, foo } = await releaseFixed([HTML_NOTE], [PDF_NOTE]);
		try {
			expect(run.exitCode).not.toBe(0);
			expect(run.stderr).toContain(`${FOO}: ${HTML_NOTE}`);
			expect(run.stderr).toMatch(/@@ -\d+(,\d+)? \+\d+(,\d+)? @@\n\s+-- The HTML preview/);
			expect(run.stderr).toContain("suggested, word overlap 0.90");
			expect(run.stderr).toContain(`--edit ${FOO} Fixed '${HTML_NOTE}' Fixed '${PDF_NOTE}'`);
			expect(foo).toBe(fixedOnly(PDF_NOTE).foo);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("moves the pair once the release owner gives that --edit", async () => {
		const { repoRoot, run, foo } = await releaseFixed(
			[HTML_NOTE],
			[PDF_NOTE],
			"--edit",
			FOO,
			"Fixed",
			HTML_NOTE,
			"Fixed",
			PDF_NOTE,
		);
		try {
			expect(run.exitCode).toBe(0);
			expect(run.stdout).toContain(`    was: ${HTML_NOTE}\n    now: ${PDF_NOTE}\n    (paired by --edit)\n`);
			expect(sectionBullets(foo, RELEASE_TITLE)).toEqual([`(Fixed) ${PDF_NOTE}`]);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("fix-changelogs --release binds each --edit to one file and one occurrence", () => {
	/** foo's [Unreleased] Fixed and bar's [Unreleased] Removed hold HTML_NOTE at the released commit; the tree changed both. */
	async function twoFileRepo(fooTree: string[], barTree: [category: string, bullets: string[]]) {
		return releaseRepo(
			{ foo: fooChangelog(["Fixed", fooTree]), bar: fooChangelog(barTree) },
			{ foo: fooChangelog(["Fixed", [HTML_NOTE]]), bar: fooChangelog(["Removed", [HTML_NOTE]]) },
		);
	}

	it("pairs only in the file it names: the same texts in another file, across categories, stay refused", async () => {
		const { repoRoot, released } = await twoFileRepo([PDF_NOTE], ["Added", [PDF_NOTE]]);
		try {
			const before = await Promise.all([FOO, BAR].map(file => Bun.file(path.join(repoRoot, file)).text()));
			const run = await runRelease(
				repoRoot,
				"--release",
				RELEASE_VERSION,
				"--released-at",
				released,
				"--edit",
				FOO,
				"Fixed",
				HTML_NOTE,
				"Fixed",
				PDF_NOTE,
			);

			expect(run.exitCode).not.toBe(0);
			expect(run.stderr).toContain(`${BAR}: ${HTML_NOTE}\n    (under ### Removed)`);
			expect(run.stderr).not.toContain(`${FOO}: ${HTML_NOTE}`);
			expect(await Promise.all([FOO, BAR].map(file => Bun.file(path.join(repoRoot, file)).text()))).toEqual(before);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("moves a category change only when the --edit names both categories", async () => {
		const { repoRoot, released } = await twoFileRepo([PDF_NOTE], ["Added", [PDF_NOTE]]);
		try {
			const fooEdit = ["--edit", FOO, "Fixed", HTML_NOTE, "Fixed", PDF_NOTE];
			const release = ["--release", RELEASE_VERSION, "--released-at", released];
			const sameCategory = await runRelease(
				repoRoot,
				...release,
				...fooEdit,
				"--edit",
				BAR,
				"Removed",
				HTML_NOTE,
				"Removed",
				PDF_NOTE,
			);
			expect(sameCategory.exitCode).not.toBe(0);
			expect(sameCategory.stderr).toContain(
				`--edit ${BAR} Removed '${HTML_NOTE}' Removed '${PDF_NOTE}': no [Unreleased] bullet of that category and text is left to take in ${BAR}`,
			);

			const run = await runRelease(
				repoRoot,
				...release,
				...fooEdit,
				"--edit",
				BAR,
				"Removed",
				HTML_NOTE,
				"Added",
				PDF_NOTE,
			);
			expect(run.exitCode).toBe(0);
			expect(run.stdout).toContain("    category: Removed -> Added\n");
			const bar = await Bun.file(path.join(repoRoot, BAR)).text();
			expect(sectionBullets(bar, RELEASE_TITLE)).toEqual([`(Added) ${PDF_NOTE}`]);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses an --edit whose tree bullet is two occurrences, or whose file is not a changelog", async () => {
		const { repoRoot, released } = await twoFileRepo([PDF_NOTE, PDF_NOTE], ["Removed", [HTML_NOTE]]);
		try {
			const release = ["--release", RELEASE_VERSION, "--released-at", released];
			const twice = await runRelease(repoRoot, ...release, "--edit", FOO, "Fixed", HTML_NOTE, "Fixed", PDF_NOTE);
			expect(twice.exitCode).not.toBe(0);
			expect(twice.stderr).toContain(
				`--edit ${FOO} Fixed '${HTML_NOTE}' Fixed '${PDF_NOTE}': 2 [Unreleased] bullets of that category and text are left to take in ${FOO}; it must name exactly one`,
			);

			const elsewhere = await runRelease(
				repoRoot,
				...release,
				"--edit",
				"packages/foo/README.md",
				"Fixed",
				HTML_NOTE,
				"Fixed",
				PDF_NOTE,
			);
			expect(elsewhere.exitCode).not.toBe(0);
			expect(elsewhere.stderr).toContain(
				`--edit packages/foo/README.md Fixed '${HTML_NOTE}' Fixed '${PDF_NOTE}': not a changelog`,
			);
			expect(await Bun.file(path.join(repoRoot, FOO)).text()).toBe(fooChangelog(["Fixed", [PDF_NOTE, PDF_NOTE]]));
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("fix-changelogs --release categories", () => {
	it("moves a released bullet above the first category heading", async () => {
		const released = samiChangelog("- Loose published note.", "", "### Fixed", "", "- Fixed published.");
		const tree = samiChangelog("- Loose published note.", "", "### Fixed", "", "- Fixed published.", "- Newer fix.");
		const { repoRoot, released: commit } = await releaseRepo(
			{ foo: tree, bar: barChangelog("- C.") },
			{ foo: released, bar: barChangelog("- C.") },
		);
		try {
			const run = await runRelease(repoRoot, "--release", RELEASE_VERSION, "--released-at", commit);
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();

			expect(run.exitCode).toBe(0);
			expect(run.stdout).toContain(`  ${FOO}: 2 bullet(s) moved`);
			expect(sectionBullets(foo, RELEASE_TITLE)).toEqual([
				"() - Loose published note.",
				"(Fixed) - Fixed published.",
			]);
			expect(sectionBullets(foo, "Unreleased")).toEqual(["(Fixed) - Newer fix."]);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("moves the released category's bullet, not a newer one of the same text in another category", async () => {
		const same = "- Same words in both categories.";
		const { repoRoot, released } = await releaseRepo(
			{ foo: fooChangelog(["Added", [same]], ["Fixed", [same]]), bar: barChangelog("- C.") },
			{ foo: fooChangelog(["Fixed", [same]]), bar: barChangelog("- C.") },
		);
		try {
			const run = await runRelease(repoRoot, "--release", RELEASE_VERSION, "--released-at", released);
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();

			expect(run.exitCode).toBe(0);
			expect(sectionBullets(foo, RELEASE_TITLE)).toEqual([`(Fixed) ${same}`]);
			expect(sectionBullets(foo, "Unreleased")).toEqual([`(Added) ${same}`]);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("sub-bullets", () => {
	it("--release moves a released bullet with its sub-bullet, not another bullet's sub-bullet of the same text", async () => {
		const { repoRoot, released } = await releaseRepo(
			fixedOnly("- B.", "  - Linux only.", "- A.", "  - Linux only."),
			fixedOnly("- A.", "  - Linux only."),
		);
		try {
			const run = await runRelease(repoRoot, "--release", RELEASE_VERSION, "--released-at", released);
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();

			expect(run.exitCode).toBe(0);
			expect(run.stdout).toContain(`  ${FOO}: 1 bullet(s) moved`);
			expect(sectionBullets(foo, RELEASE_TITLE)).toEqual(["(Fixed) - A.\n  - Linux only."]);
			expect(sectionBullets(foo, "Unreleased")).toEqual(["(Fixed) - B.\n  - Linux only."]);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("the backfill places a bullet with its sub-bullet", async () => {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-backfill-sub-"));
		const git = fixtureGit(repoRoot);
		try {
			await git("init", "-b", "main");
			await Bun.write(path.join(repoRoot, BAR), barChangelog());
			await Bun.write(path.join(repoRoot, FOO), samiChangelog("### Added", "", "- A.", "  - Linux only."));
			await git("add", "-A");
			await git("commit", "-m", "sami");
			await git("tag", "v1.0.0-sami.20260101-000000");
			await Bun.write(
				path.join(repoRoot, FOO),
				samiChangelog("### Added", "", "- B.", "  - Linux only.", "- A.", "  - Linux only."),
			);
			await git("commit", "-am", "composed");

			const run = await runRelease(repoRoot, "--backfill-sami-sections");
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();

			expect(run.exitCode).toBe(0);
			expect(sectionBullets(foo, "1.0.0-sami.20260101-000000")).toEqual(["(Added) - A.\n  - Linux only."]);
			expect(sectionBullets(foo, "Unreleased")).toEqual(["(Added) - B.\n  - Linux only."]);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("the backfill matches a bullet's whole text, wherever it sits", () => {
	it("places a bullet above the first category heading that a sami release carried there", async () => {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-backfill-loose-"));
		const git = fixtureGit(repoRoot);
		try {
			await git("init", "-b", "main");
			await Bun.write(path.join(repoRoot, BAR), barChangelog());
			await Bun.write(path.join(repoRoot, FOO), samiChangelog("- Loose.", "", "### Added", "", "- A."));
			await git("add", "-A");
			await git("commit", "-m", "sami");
			await git("tag", "v1.0.0-sami.20260101-000000");
			await Bun.write(path.join(repoRoot, FOO), samiChangelog("- Loose.", "", "### Added", "", "- A.", "- New."));
			await git("commit", "-am", "composed");

			const run = await runRelease(repoRoot, "--backfill-sami-sections");
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();

			expect(run.exitCode).toBe(0);
			expect(sectionBullets(foo, "1.0.0-sami.20260101-000000")).toEqual(["() - Loose.", "(Added) - A."]);
			expect(sectionBullets(foo, "Unreleased")).toEqual(["(Added) - New."]);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("places a bullet a later member moved to another category in the release that first carried its text", async () => {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-backfill-moved-"));
		const git = fixtureGit(repoRoot);
		try {
			await git("init", "-b", "main");
			await Bun.write(path.join(repoRoot, BAR), barChangelog());
			await Bun.write(path.join(repoRoot, FOO), samiChangelog("### Fixed", "", "- Moved."));
			await git("add", "-A");
			await git("commit", "-m", "first");
			await git("tag", "v1.0.0-sami.20260101-000000");
			await Bun.write(path.join(repoRoot, FOO), samiChangelog("### Changed", "", "- Moved."));
			await git("commit", "-am", "second");
			await git("tag", "v1.0.0-sami.20260102-000000");
			await git("commit", "--allow-empty", "-m", "composed");

			const run = await runRelease(repoRoot, "--backfill-sami-sections");
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();

			expect(run.exitCode).toBe(0);
			expect(sectionBullets(foo, "1.0.0-sami.20260101-000000")).toEqual(["(Changed) - Moved."]);
			expect(sectionBullets(foo, "1.0.0-sami.20260102-000000")).toEqual([]);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("gives a release's copy to the bullet of the category it carried, before a newer copy in another category", async () => {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-backfill-copies-"));
		const git = fixtureGit(repoRoot);
		try {
			await git("init", "-b", "main");
			await Bun.write(path.join(repoRoot, BAR), barChangelog());
			await Bun.write(path.join(repoRoot, FOO), samiChangelog("### Fixed", "", "- Same."));
			await git("add", "-A");
			await git("commit", "-m", "first");
			await git("tag", "v1.0.0-sami.20260101-000000");
			// A later member added an identical bullet under Added, above the released Fixed one.
			await Bun.write(
				path.join(repoRoot, FOO),
				samiChangelog("### Added", "", "- Same.", "", "### Fixed", "", "- Same."),
			);
			await git("commit", "-am", "composed");

			const run = await runRelease(repoRoot, "--backfill-sami-sections");
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();

			expect(run.exitCode).toBe(0);
			expect(sectionBullets(foo, "1.0.0-sami.20260101-000000")).toEqual(["(Fixed) - Same."]);
			expect(sectionBullets(foo, "Unreleased")).toEqual(["(Added) - Same."]);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("the collapse's archive target, exactly", () => {
	it("refuses a collapse whose archive target holds an archived section with a bullet more", async () => {
		// v1.0.0 releases Old; a later commit adds Late to [1.0.0]. The plain run promotes Late to [Unreleased],
		// so the [1.0.0] it would archive lacks Late, while the link's target (the last commit) still holds it.
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-archive-equal-"));
		const git = fixtureGit(repoRoot);
		const changelog = (...oldBullets: string[]) =>
			[
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"## [1.1.0] - 2025-06-01",
				"",
				"### Fixed",
				"",
				"- Eleven.",
				"",
				"## [1.0.0] - 2025-01-01",
				"",
				"### Fixed",
				"",
				...oldBullets,
				"",
			].join("\n");
		try {
			await git("init", "-b", "main");
			await Bun.write(path.join(repoRoot, FOO), changelog(`- Old. ${"x".repeat(400)}`));
			await git("add", "-A");
			await git("commit", "-m", "1.1.0");
			await git("tag", "v1.1.0");
			const late = changelog(`- Old. ${"x".repeat(400)}`, "- Late.");
			await Bun.write(path.join(repoRoot, FOO), late);
			await git("commit", "-am", "late");

			await expect(runChangelogFixer({ repoRoot, maxBytes: 200 })).rejects.toThrow(
				`${FOO}: the collapse would archive [1.0.0], which`,
			);
			expect(await Bun.file(path.join(repoRoot, FOO)).text()).toBe(late);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

const FORK_REPO = "cybermonklabs/oh-my-pi";

/**
 * The backfill compose on backfillRepo: the composed commit is the merge; backfill, commit, collapse with a budget
 * for [Unreleased], the sections above the oldest sami section and the newest sami section, commit. Returns what
 * --verify-compose takes after it: the merge, then the step's arguments, the collapse's budget among them.
 */
async function backfillCompose(repoRoot: string): Promise<[merge: string, ...step: string[]]> {
	const git = fixtureGit(repoRoot);
	const merge = (await git("rev-parse", "HEAD")).text().trim();
	expect((await runRelease(repoRoot, "--backfill-sami-sections")).exitCode).toBe(0);
	await git("commit", "-am", "backfill");
	const backfilled = await Bun.file(path.join(repoRoot, FOO)).text();
	const head = (await git("rev-parse", "HEAD")).text().trim();
	const link = `Older entries are archived in [${FOO}@${head.slice(0, 12)}](https://github.com/${FORK_REPO}/blob/${head}/${FOO}).`;
	const maxBytes =
		backfilled.indexOf("\n\n## [1.0.0-sami.20260102-010000]") + 1 + Buffer.byteLength(`\n${link}\n`, "utf8");
	const collapse = await runChangelogFixer({ repoRoot, maxBytes, archiveRepo: FORK_REPO });
	expect(collapse.changedFiles.find(file => file.path === FOO)?.collapsedReleases).toBe(2);
	await git("commit", "-am", "collapse");
	return [merge, "--backfill-sami-sections", "--max-bytes", String(maxBytes)];
}

describe("fix-changelogs --verify-compose", () => {
	it("passes the backfill compose: sections kept or archived exactly, bullets conserved, footer the only addition", async () => {
		const repoRoot = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
		try {
			const verify = await backfillCompose(repoRoot);

			const run = await runVerify(repoRoot, ...verify);

			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
			// COMPOSED's 7: Dup and B stay in the kept newest sami section, A is archived with the older one, 4 stay.
			expect(run.stdout).toContain(
				`  ${FOO}: [Unreleased] 7 at the merge = 2 in kept new sections + 4 in [Unreleased] + 1 archived; 0 of 1 earlier section(s) kept, 1 archived exactly;`,
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("names every difference and exits 1: a bullet copied, an upstream section edited, a file other than a changelog", async () => {
		const repoRoot = await backfillRepo(
			COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`).replace(
				"## [1.0.0] - 2025-01-01",
				"## [1.1.0] - 2025-06-01\n\n### Fixed\n\n- Upstream eleven.\n\n## [1.0.0] - 2025-01-01",
			),
		);
		try {
			const verify = await backfillCompose(repoRoot);
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();
			await Bun.write(
				path.join(repoRoot, FOO),
				foo.replace("- New.", "- New.\n- New.").replace("- Upstream eleven.", "- Upstream eleven!"),
			);
			await Bun.write(path.join(repoRoot, BAR.replace("CHANGELOG.md", "notes.txt")), "x\n");
			await fixtureGit(repoRoot)("add", "-A");

			const run = await runVerify(repoRoot, ...verify);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(`${FOO}: (Added) - New.: 1 at the merge, 2 after`);
			expect(run.stderr).toContain(`${FOO}: [1.1.0] differs from the merge's`);
			expect(run.stderr).toContain("packages/bar/notes.txt: changed, and is not a package CHANGELOG.md");
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses an archived section the archive target holds with other bytes than the merge", async () => {
		const repoRoot = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
		const git = fixtureGit(repoRoot);
		try {
			const merge = (await git("rev-parse", "HEAD")).text().trim();
			expect((await runRelease(repoRoot, "--backfill-sami-sections")).exitCode).toBe(0);
			// The commit the collapse will link carries an edited upstream [1.0.0].
			const backfilled = await Bun.file(path.join(repoRoot, FOO)).text();
			await Bun.write(path.join(repoRoot, FOO), backfilled.replace("- Old. x", "- Old, edited. x"));
			await git("commit", "-am", "backfill");
			expect((await runChangelogFixer({ repoRoot, maxBytes: 400 })).changedFiles.length).toBe(1);

			const run = await runVerify(repoRoot, merge, "--backfill-sami-sections", "--max-bytes", "400");

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(`${FOO}: [1.0.0] is archived with other bytes than the merge's`);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("fix-changelogs --verify-compose structure", () => {
	/** backfillCompose's tree with each planted fault in turn: --verify-compose exits 0 on the clean tree, 1 on each. */
	async function plantFaults(faults: [fault: (foo: string) => string, problem: string][]) {
		const repoRoot = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
		try {
			const verify = await backfillCompose(repoRoot);
			const clean = await Bun.file(path.join(repoRoot, FOO)).text();
			const control = await runVerify(repoRoot, ...verify);
			expect(control.stderr).toBe("");
			expect(control.exitCode).toBe(0);
			for (const [fault, problem] of faults) {
				const planted = fault(clean);
				expect(planted).not.toBe(clean);
				await Bun.write(path.join(repoRoot, FOO), planted);
				const run = await runVerify(repoRoot, ...verify);
				expect(run.exitCode).toBe(1);
				expect(run.stderr).toContain(problem);
			}
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	}

	it("requires a live [Unreleased], a new heading a sami tag placed, and the archive footer naming the fork", async () => {
		await plantFaults([
			[
				foo =>
					foo.slice(0, foo.indexOf("## [Unreleased]")) + foo.slice(foo.indexOf("## [1.0.0-sami.20260103-010000]")),
				`${FOO}: [Unreleased] is in the merge, not in the tree`,
			],
			[
				foo =>
					foo.replace(
						"## [1.0.0-sami.20260103-010000] - 2026-01-03",
						"## [99.0.0-sami.20990101-000000] - 2099-01-01",
					),
				`${FOO}: new section [99.0.0-sami.20990101-000000]: no tag v99.0.0-sami.20990101-000000 here`,
			],
			[
				foo => foo.replace("https://github.com/cybermonklabs/oh-my-pi/", "https://github.com/can1357/oh-my-pi/"),
				`${FOO}: the archive footer links https://github.com/can1357/oh-my-pi, not https://github.com/${FORK_REPO}`,
			],
		]);
	});

	it("requires the archive footer to link the last commit before the tree that changed the file", async () => {
		const repoRoot = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
		try {
			const verify = await backfillCompose(repoRoot);
			const git = fixtureGit(repoRoot);
			const backfill = (await git("rev-parse", "HEAD^")).text().trim();
			// A commit holding the same tree as the backfill commit, which no branch has.
			const twin = (await git("commit-tree", `${backfill}^{tree}`, "-p", `${backfill}^`, "-m", "twin"))
				.text()
				.trim();
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();
			await Bun.write(
				path.join(repoRoot, FOO),
				foo.replace(backfill, twin).replace(backfill.slice(0, 12), twin.slice(0, 12)),
			);

			const run = await runVerify(repoRoot, ...verify);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				`${FOO}: the archive footer links ${twin.slice(0, 12)}, not ${backfill.slice(0, 12)} (the last commit to change the file before the collapse)`,
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("compares bytes exactly: a CR byte or an extra blank line between sections fails", async () => {
		await plantFaults([
			[foo => foo.replace("# Changelog\n", "# Changelog\r\n"), `${FOO}: holds a CR byte`],
			[
				foo => foo.replace("\n## [1.0.0-sami.20260103-010000]", "\n\n## [1.0.0-sami.20260103-010000]"),
				`${FOO}: not laid out as the fixer writes a changelog`,
			],
		]);
	});

	it("with --release, holds the new section to the released [Unreleased] with the --edit pairs, bullet for bullet", async () => {
		const { repoRoot, released } = await releaseRepo(
			fixedOnly(ALPHA, PDF_NOTE, BRAND_NEW),
			fixedOnly(ALPHA, HTML_NOTE),
		);
		try {
			const merge = (await fixtureGit(repoRoot)("rev-parse", "HEAD")).text().trim();
			const release = ["--release", RELEASE_VERSION, "--released-at", released];
			const edit = ["--edit", FOO, "Fixed", HTML_NOTE, "Fixed", PDF_NOTE];
			expect((await runRelease(repoRoot, ...release, ...edit)).exitCode).toBe(0);
			const control = await runVerify(repoRoot, merge, ...release, ...edit);
			expect(control.stderr).toBe("");
			expect(control.exitCode).toBe(0);

			const withoutEdit = await runVerify(repoRoot, merge, ...release);
			expect(withoutEdit.exitCode).toBe(1);
			expect(withoutEdit.stderr).toContain(
				`${FOO}: [${RELEASE_TITLE}] holds (Fixed) ${PDF_NOTE} 1 time(s), expected 0`,
			);

			// A published bullet swapped with the one left in [Unreleased]: the same count, other bullets.
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();
			await Bun.write(
				path.join(repoRoot, FOO),
				foo.replace(ALPHA, "<alpha>").replace(BRAND_NEW, ALPHA).replace("<alpha>", BRAND_NEW),
			);
			const swapped = await runVerify(repoRoot, merge, ...release, ...edit);
			expect(swapped.exitCode).toBe(1);
			expect(swapped.stderr).toContain(
				`${FOO}: [${RELEASE_TITLE}] holds (Fixed) ${BRAND_NEW} 1 time(s), expected 0`,
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("a changelog with a CR byte", () => {
	it("the fixer refuses it, writes nothing and fails --check, rather than rewrite it", async () => {
		const crlf = fooChangelog(["Fixed", ["- Pending."]]).replaceAll("\n", "\r\n");
		const repoRoot = await changelogRepo(FOO, crlf);
		try {
			const run = await runRelease(repoRoot);
			expect(run.exitCode).not.toBe(0);
			expect(run.stderr).toContain(`${FOO}: holds a CR byte`);
			expect(await Bun.file(path.join(repoRoot, FOO)).text()).toBe(crlf);
			expect((await runCheck(repoRoot)).exitCode).not.toBe(0);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("fix-changelogs --backfill-sami-sections --tags-remote", () => {
	it("refuses when the clone's sami tags are not the remote's, and names the tag", async () => {
		const remote = await backfillRepo();
		const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-clone-"));
		try {
			await fixtureGit(clone)("clone", "--quiet", remote, ".");
			await fixtureGit(clone)("tag", "-d", "v1.0.0-sami.20260102-010000");

			const refused = await runRelease(clone, "--backfill-sami-sections", "--dry-run", "--tags-remote", "origin");
			expect(refused.exitCode).not.toBe(0);
			expect(refused.stderr).toContain("v1.0.0-sami.20260102-010000");

			await fixtureGit(clone)("fetch", "--quiet", "--tags", "origin");
			const passed = await runRelease(clone, "--backfill-sami-sections", "--dry-run", "--tags-remote", "origin");
			expect(passed.exitCode).toBe(0);
			expect(passed.stdout).toContain("from 4 sami tag(s), the same 4 as origin");
		} finally {
			await fs.rm(remote, { recursive: true, force: true });
			await fs.rm(clone, { recursive: true, force: true });
		}
	});

	it("refuses a tag of the same name that points at another commit, and takes an annotated tag by its commit", async () => {
		const remote = await backfillRepo();
		const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-clone-"));
		try {
			await fixtureGit(remote)("tag", "-a", "-m", "annotated", "v1.0.0-sami.20260105-000000", "HEAD^");
			await fixtureGit(clone)("clone", "--quiet", remote, ".");
			const passed = await runRelease(clone, "--backfill-sami-sections", "--dry-run", "--tags-remote", "origin");
			expect(passed.stderr).toBe("");
			expect(passed.stdout).toContain("from 5 sami tag(s), the same 5 as origin");

			const local = (await fixtureGit(clone)("rev-parse", "HEAD")).text().trim();
			const remoteTarget = (await fixtureGit(clone)("rev-parse", "v1.0.0-sami.20260102-010000^{commit}"))
				.text()
				.trim();
			await fixtureGit(clone)("tag", "-f", "v1.0.0-sami.20260102-010000", "HEAD");
			const refused = await runRelease(clone, "--backfill-sami-sections", "--dry-run", "--tags-remote", "origin");
			expect(refused.exitCode).not.toBe(0);
			expect(refused.stderr).toContain(
				`  v1.0.0-sami.20260102-010000: ${local.slice(0, 12)} in this clone, ${remoteTarget.slice(0, 12)} on origin`,
			);
		} finally {
			await fs.rm(remote, { recursive: true, force: true });
			await fs.rm(clone, { recursive: true, force: true });
		}
	});
});

const FOO2 = "packages/foo2/CHANGELOG.md";
/** The `[Unreleased]` CANDIDATE's foo shares with RELEASED's: 4 bullets (A, Dup twice, B). */
const RELEASED_FOO_BULLETS = 4;

/** releaseRepo(CANDIDATE), then a member's commit that deletes foo (`rename` false) or moves it to FOO2. */
async function changelogGoneRepo(rename: boolean): Promise<{ repoRoot: string; released: string; merge: string }> {
	const { repoRoot, released } = await releaseRepo(CANDIDATE);
	const git = fixtureGit(repoRoot);
	if (rename) {
		await fs.mkdir(path.dirname(path.join(repoRoot, FOO2)), { recursive: true });
		await git("mv", FOO, FOO2);
	} else {
		await git("rm", "--quiet", FOO);
	}
	await git("commit", "--quiet", "-m", rename ? "a member moves foo" : "a member deletes foo");
	return { repoRoot, released, merge: (await git("rev-parse", "HEAD")).text().trim() };
}

describe("--release and --verify-compose check every changelog the published commit had", () => {
	const release = (released: string) => ["--release", RELEASE_VERSION, "--released-at", released];
	const gone = (released: string) =>
		`${FOO}: ${released.slice(0, 12)}'s [Unreleased] holds ${RELEASED_FOO_BULLETS} bullet(s), and this tree has no such changelog`;

	it("--release refuses a changelog deleted since the release that held published bullets, and writes nothing", async () => {
		const { repoRoot, released } = await changelogGoneRepo(false);
		try {
			const bar = await Bun.file(path.join(repoRoot, BAR)).text();
			const run = await runRelease(repoRoot, ...release(released));
			expect(run.exitCode).not.toBe(0);
			expect(run.stderr).toContain(gone(released));
			expect(await Bun.file(path.join(repoRoot, BAR)).text()).toBe(bar);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("--release moves a renamed changelog's published bullets only under --renamed", async () => {
		const { repoRoot, released } = await changelogGoneRepo(true);
		try {
			const refused = await runRelease(repoRoot, ...release(released));
			expect(refused.exitCode).not.toBe(0);
			expect(refused.stderr).toContain(gone(released));

			const unknown = await runRelease(
				repoRoot,
				...release(released),
				"--renamed",
				"packages/nope/CHANGELOG.md",
				FOO2,
			);
			expect(unknown.exitCode).not.toBe(0);
			expect(unknown.stderr).toContain(
				`--renamed packages/nope/CHANGELOG.md ${FOO2}: packages/nope/CHANGELOG.md is not a changelog of ${released.slice(0, 12)}`,
			);

			const run = await runRelease(repoRoot, ...release(released), "--renamed", FOO, FOO2);
			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
			expect(run.stdout).toContain(`  ${FOO2}: ${RELEASED_FOO_BULLETS} bullet(s) moved`);
			expect(await Bun.file(path.join(repoRoot, FOO2)).text()).toBe(RELEASED_FOO);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("--verify-compose names a published changelog the merge deleted", async () => {
		const { repoRoot, released, merge } = await changelogGoneRepo(false);
		try {
			// bar released as --release releases it; foo, deleted before the merge, released nothing.
			const bar = await Bun.file(path.join(repoRoot, BAR)).text();
			await Bun.write(
				path.join(repoRoot, BAR),
				releaseChangelogContent(bar, [{ category: "Fixed", text: "- C." }], RELEASE_TITLE, "2026-01-06").content,
			);

			const run = await runVerify(repoRoot, merge, ...release(released));

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(gone(released));
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("--verify-compose takes a renamed changelog's release section only under the same --renamed", async () => {
		const { repoRoot, released, merge } = await changelogGoneRepo(true);
		try {
			expect((await runRelease(repoRoot, ...release(released), "--renamed", FOO, FOO2)).exitCode).toBe(0);

			const control = await runVerify(repoRoot, merge, ...release(released), "--renamed", FOO, FOO2);
			expect(control.stderr).toBe("");
			expect(control.exitCode).toBe(0);

			const run = await runVerify(repoRoot, merge, ...release(released));
			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(gone(released));
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("--verify-compose checks each --edit as --release does", () => {
	it("refuses --edit values --release refuses, though the release's section holds what they say", async () => {
		// GPT's case: two published HTML notes, two PDF notes in the merge, the one mapping given twice.
		const { repoRoot, released } = await releaseRepo(fixedOnly(PDF_NOTE, PDF_NOTE), fixedOnly(HTML_NOTE, HTML_NOTE));
		try {
			const merge = (await fixtureGit(repoRoot)("rev-parse", "HEAD")).text().trim();
			const release = ["--release", RELEASE_VERSION, "--released-at", released];
			const edit = ["--edit", FOO, "Fixed", HTML_NOTE, "Fixed", PDF_NOTE];
			const refusal = `--edit ${FOO} Fixed '${HTML_NOTE}' Fixed '${PDF_NOTE}': 2 [Unreleased] bullets of that category and text are left to take in ${FOO}; it must name exactly one`;
			expect((await runRelease(repoRoot, ...release, ...edit, ...edit)).exitCode).not.toBe(0);
			// The two PDF notes put in the release's section by hand; bar released as --release releases it.
			for (const [file, bullet] of [
				[FOO, PDF_NOTE],
				[BAR, "- C."],
			] as const) {
				const bullets = file === FOO ? [bullet, bullet] : [bullet];
				const content = await Bun.file(path.join(repoRoot, file)).text();
				const items = bullets.map(text => ({ category: "Fixed", text }));
				await Bun.write(
					path.join(repoRoot, file),
					releaseChangelogContent(content, items, RELEASE_TITLE, "2026-01-06").content,
				);
			}

			const run = await runVerify(repoRoot, merge, ...release, ...edit, ...edit);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(`${FOO}: ${refusal}`);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

/** The backfill compose without a collapse on backfillRepo: backfill, commit. Returns the merge and the step's arguments. */
async function backfillOnly(repoRoot: string): Promise<[merge: string, ...step: string[]]> {
	const git = fixtureGit(repoRoot);
	const merge = (await git("rev-parse", "HEAD")).text().trim();
	expect((await runRelease(repoRoot, "--backfill-sami-sections")).exitCode).toBe(0);
	await git("commit", "-am", "backfill");
	return [merge, "--backfill-sami-sections"];
}

/**
 * backfillRepo(`composed`) after `compose` (which returns --verify-compose's arguments), with each planted fault in
 * foo in turn: --verify-compose exits 0 on the clean tree, and 1 naming each of the fault's problems on each.
 */
async function verifyPlantedFaults(
	compose: (repoRoot: string) => Promise<[merge: string, ...step: string[]]>,
	faults: [fault: (foo: string) => string, problems: string | string[]][],
	composed = COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`),
): Promise<void> {
	const repoRoot = await backfillRepo(composed);
	try {
		const verify = await compose(repoRoot);
		const clean = await Bun.file(path.join(repoRoot, FOO)).text();
		const control = await runVerify(repoRoot, ...verify);
		expect(control.stderr).toBe("");
		expect(control.exitCode).toBe(0);
		for (const [fault, problems] of faults) {
			const planted = fault(clean);
			expect(planted).not.toBe(clean);
			await Bun.write(path.join(repoRoot, FOO), planted);
			const run = await runVerify(repoRoot, ...verify);
			expect(run.exitCode).toBe(1);
			for (const problem of [problems].flat()) expect(run.stderr).toContain(problem);
		}
	} finally {
		await fs.rm(repoRoot, { recursive: true, force: true });
	}
}

/** The backfill's [1.0.0-sami.20260103-010000] on backfillRepo: one Dup copy and B, which that tag first carried. */
const SECTION_0103 =
	"## [1.0.0-sami.20260103-010000] - 2026-01-03\n\n### Added\n\n- Dup.\n\n### Fixed\n\n- B.\n  second line of B.\n";
/** The backfill's [1.0.0-sami.20260102-010000]: A. */
const SECTION_0102 = "## [1.0.0-sami.20260102-010000] - 2026-01-02\n\n### Added\n\n- A.\n";

describe("--verify-compose holds the backfill to the earliest sami tag that carried each copy", () => {
	it("refuses a bullet moved to a later tag that also carried it, and a placed bullet moved back into [Unreleased]", async () => {
		await verifyPlantedFaults(backfillCompose, [
			[
				foo =>
					foo.replace(
						SECTION_0103,
						"## [1.0.0-sami.20260104-000000] - 2026-01-04\n\n### Fixed\n\n- B.\n  second line of B.\n\n" +
							"## [1.0.0-sami.20260103-010000] - 2026-01-03\n\n### Added\n\n- Dup.\n",
					),
				`${FOO}: [1.0.0-sami.20260104-000000] holds - B.\n  second line of B. 1 time(s); the earliest sami tag that carried each copy puts 0 there`,
			],
			[
				foo =>
					foo
						.replace("### Added\n\n- Dup.\n- New.\n", "### Added\n\n- Dup.\n- Dup.\n- New.\n")
						.replace(SECTION_0103, SECTION_0103.replace("### Added\n\n- Dup.\n\n", "")),
				`${FOO}: [1.0.0-sami.20260103-010000] holds - Dup. 0 time(s); the earliest sami tag that carried each copy puts 1 there`,
			],
		]);
	});
});

describe("--verify-compose checks the whole section order", () => {
	it("refuses new sections out of order, and a second [Unreleased]", async () => {
		await verifyPlantedFaults(backfillOnly, [
			[
				foo => foo.replace(`${SECTION_0103}\n${SECTION_0102}\n`, `${SECTION_0102}\n${SECTION_0103}\n`),
				`${FOO}: the sections are not in the fixer's order ([Unreleased], then newest first): [Unreleased], [1.0.0-sami.20260102-010000], [1.0.0-sami.20260103-010000], [1.0.0]`,
			],
			[
				foo =>
					foo
						.replace("## [Unreleased]\n\n- Loose.\n\n", "## [Unreleased]\n\n")
						.replace("## [1.0.0] - 2025-01-01", "## [Unreleased]\n\n- Loose.\n\n## [1.0.0] - 2025-01-01"),
				`${FOO}: 2 [Unreleased] sections, not one`,
			],
		]);
	});
});

describe("--verify-compose compares the bytes between sections", () => {
	it("refuses a step that rewrote the blank lines between untouched releases", async () => {
		const repoRoot = await backfillRepo(
			COMPOSED.replace(
				"## [1.0.0] - 2025-01-01",
				"## [1.1.0] - 2025-06-01\n\n### Fixed\n\n- Upstream eleven.\n\n\n\n## [1.0.0] - 2025-01-01",
			),
		);
		try {
			const verify = await backfillOnly(repoRoot);

			const run = await runVerify(repoRoot, ...verify);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				`${FOO}: the merge's file is not laid out as the fixer writes a changelog, so the step rewrote bytes between its sections`,
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("--verify-compose checks the --release heading's date", () => {
	it("requires the version's stamp date or the released commit's UTC commit date", async () => {
		const { repoRoot, released } = await releaseRepo(CANDIDATE);
		try {
			const merge = (await fixtureGit(repoRoot)("rev-parse", "HEAD")).text().trim();
			const release = ["--release", RELEASE_VERSION, "--released-at", released];
			expect((await runRelease(repoRoot, ...release)).exitCode).toBe(0);
			const control = await runVerify(repoRoot, merge, ...release);
			expect(control.stderr).toBe("");
			expect(control.exitCode).toBe(0);
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();
			await Bun.write(
				path.join(repoRoot, FOO),
				foo.replace(`## [${RELEASE_TITLE}] - 2026-01-06`, `## [${RELEASE_TITLE}] - 2026-01-01`),
			);

			const run = await runVerify(repoRoot, merge, ...release);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				`${FOO}: new section [${RELEASE_TITLE}]: heading "## [${RELEASE_TITLE}] - 2026-01-01", not "## [${RELEASE_TITLE}] - <date>" with <date> 2026-01-06`,
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("fix-changelogs --release pairs the first of identical released copies", () => {
	const PDF_FONTS = "- The PDF preview keeps embedded fonts when the page reloads.";

	it("moves two identical released copies, each under its own --edit", async () => {
		const { repoRoot, run, foo } = await releaseFixed(
			[HTML_NOTE, HTML_NOTE],
			[PDF_NOTE, PDF_FONTS],
			"--edit",
			FOO,
			"Fixed",
			HTML_NOTE,
			"Fixed",
			PDF_NOTE,
			"--edit",
			FOO,
			"Fixed",
			HTML_NOTE,
			"Fixed",
			PDF_FONTS,
		);
		try {
			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
			expect(sectionBullets(foo, RELEASE_TITLE)).toEqual([`(Fixed) ${PDF_NOTE}`, `(Fixed) ${PDF_FONTS}`]);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("still refuses the second copy when it was deleted", async () => {
		const { repoRoot, run, foo } = await releaseFixed(
			[HTML_NOTE, HTML_NOTE],
			[PDF_NOTE],
			"--edit",
			FOO,
			"Fixed",
			HTML_NOTE,
			"Fixed",
			PDF_NOTE,
		);
		try {
			expect(run.exitCode).not.toBe(0);
			expect(run.stderr).toContain(`: 1 bullet(s) of `);
			expect(run.stderr).toContain(`${FOO}: ${HTML_NOTE}\n    (under ### Fixed)`);
			expect(run.stderr).not.toContain(`--edit ${FOO} Fixed '${HTML_NOTE}' Fixed '${PDF_NOTE}': `);
			expect(foo).toBe(fixedOnly(PDF_NOTE).foo);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("fix-changelogs --tags-remote peels a local tag fully", () => {
	it("takes a sami tag that points at another annotated tag by its commit", async () => {
		const remote = await backfillRepo();
		const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-clone-"));
		try {
			await fixtureGit(remote)("tag", "-a", "-m", "inner", "inner-annotated", "HEAD^");
			await fixtureGit(remote)("tag", "-a", "-m", "outer", "v1.0.0-sami.20260105-000000", "inner-annotated");
			await fixtureGit(clone)("clone", "--quiet", remote, ".");

			const run = await runRelease(clone, "--backfill-sami-sections", "--dry-run", "--tags-remote", "origin");

			expect(run.stderr).toBe("");
			expect(run.stdout).toContain("from 5 sami tag(s), the same 5 as origin");
		} finally {
			await fs.rm(remote, { recursive: true, force: true });
			await fs.rm(clone, { recursive: true, force: true });
		}
	});
});

/** --verify-compose's problem for a changelog the compose step, rerun on the merge, writes otherwise. */
const REPRODUCED = `${FOO}: is not the fixer's output`;

/** --verify-compose's problem for a line of a new section that is neither a bullet nor a `###` heading. */
function notABullet(title: string, line: string): string {
	return `${FOO}: new section [${title}]: holds ${JSON.stringify(line)}, which is not a bullet or a ### heading`;
}

/** A repository of `changelogPath` alone, one commit per entry of `commits` (its content, then its tags). */
async function taggedChangelogRepo(changelogPath: string, commits: [content: string, ...tags: string[]][]) {
	const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-tagged-"));
	const git = fixtureGit(repoRoot);
	await git("init", "-b", "main");
	for (const [content, ...tags] of commits) {
		await Bun.write(path.join(repoRoot, changelogPath), content);
		await git("add", "-A");
		await git("commit", "-m", tags[0] ?? "composed");
		for (const tag of tags) await git("tag", tag);
	}
	return repoRoot;
}

const SECTION_0103_TITLE = "1.0.0-sami.20260103-010000";
const SECTION_0103_HEADING = `## [${SECTION_0103_TITLE}] - 2026-01-03\n\n`;

describe("--verify-compose reruns the backfill and the collapse on the merge", () => {
	it("refuses lines that are not bullets in a new section or [Unreleased], an empty heading, a blank line between bullets", async () => {
		await verifyPlantedFaults(backfillCompose, [
			[
				foo => foo.replace(SECTION_0103_HEADING, `${SECTION_0103_HEADING}A planted paragraph.\n\n`),
				[REPRODUCED, notABullet(SECTION_0103_TITLE, "A planted paragraph.")],
			],
			[
				foo =>
					foo.replace(
						SECTION_0103,
						SECTION_0103.replace("### Added\n\n", "### Added\n\nA planted paragraph.\n\n"),
					),
				[REPRODUCED, notABullet(SECTION_0103_TITLE, "A planted paragraph.")],
			],
			[
				foo => foo.replace(SECTION_0103_HEADING, `${SECTION_0103_HEADING}<!-- planted: publish me -->\n\n`),
				[REPRODUCED, notABullet(SECTION_0103_TITLE, "<!-- planted: publish me -->")],
			],
			[
				foo => foo.replace("## [Unreleased]\n\n- Loose.", "## [Unreleased]\n\nA planted paragraph.\n\n- Loose."),
				[
					REPRODUCED,
					`${FOO}: [Unreleased] holds "A planted paragraph." above the first category heading, a line that is not a bullet, 1 time(s); the merge's [Unreleased] holds it 0 time(s)`,
				],
			],
			[
				foo => foo.replace(SECTION_0103, `${SECTION_0103}\n### Security\n`),
				[REPRODUCED, `${FOO}: new section [${SECTION_0103_TITLE}]: ### Security holds no bullet`],
			],
			[foo => foo.replace("- Dup.\n- New.\n", "- Dup.\n\n- New.\n"), REPRODUCED],
		]);
	});

	it("refuses two bullets of a new section swapped", async () => {
		// Composed with B2 too, which [1.0.0-sami.20260103-010000] carried after B.
		await verifyPlantedFaults(
			backfillCompose,
			[
				[
					foo => foo.replace("- B.\n  second line of B.\n- B2.\n", "- B2.\n- B.\n  second line of B.\n"),
					`${REPRODUCED} (--backfill-sami-sections, its commit, then the collapse, on the merge); the first difference, at line`,
				],
			],
			COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`).replace("- Edited B2.", "- B2.\n- Edited B2."),
		);
	});

	it("refuses an archive footer that archives the newest new section and keeps an older one", async () => {
		await verifyPlantedFaults(backfillCompose, [
			[
				foo => foo.replace(SECTION_0103, SECTION_0102),
				[
					REPRODUCED,
					`${FOO}: the archive footer archives [${SECTION_0103_TITLE}], newer than [1.0.0-sami.20260102-010000], which the tree keeps: a collapse archives only the oldest sections`,
				],
			],
		]);
	});

	it("refuses a release's copy swapped with a newer identical copy in another category", async () => {
		// Only 1.0.0-sami.20260102-010000 carried `- Same.`, under Fixed; the merge holds it under Added and Fixed.
		const repoRoot = await taggedChangelogRepo(FOO, [
			[samiChangelog(), "v1.0.0", "v1.0.0-sami.20260101-000000"],
			[samiChangelog("### Fixed", "", "- Same."), "v1.0.0-sami.20260102-010000"],
			[samiChangelog("### Added", "", "- Same.", "", "### Fixed", "", "- Same.")],
		]);
		try {
			const verify = await backfillOnly(repoRoot);
			const clean = await Bun.file(path.join(repoRoot, FOO)).text();
			const placed =
				"## [Unreleased]\n\n### Added\n\n- Same.\n\n## [1.0.0-sami.20260102-010000] - 2026-01-02\n\n### Fixed\n\n- Same.\n";
			expect(clean).toContain(placed);
			const control = await runVerify(repoRoot, ...verify);
			expect(control.stderr).toBe("");
			expect(control.exitCode).toBe(0);
			const swapped = placed
				.replace("### Added", "<added>")
				.replace("### Fixed", "### Added")
				.replace("<added>", "### Fixed");
			await Bun.write(path.join(repoRoot, FOO), clean.replace(placed, swapped));

			const run = await runVerify(repoRoot, ...verify);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(REPRODUCED);
			expect(run.stderr).toContain(
				`${FOO}: [1.0.0-sami.20260102-010000] holds 0 copy(ies) of - Same. under a category its tag carried that text under (Fixed); the backfill puts 1 there first`,
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("--verify-compose reruns --release on the merge", () => {
	/** releaseRepo(`candidate`, `releasedFiles`) after `--release`: --verify-compose exits 0, then 1 naming each problem of each fault planted in foo. */
	async function releaseFaults(
		candidate: { foo: string; bar: string },
		releasedFiles: { foo: string; bar: string },
		faults: [fault: (foo: string) => string, problems: string[]][],
	) {
		const { repoRoot, released } = await releaseRepo(candidate, releasedFiles);
		try {
			const merge = (await fixtureGit(repoRoot)("rev-parse", "HEAD")).text().trim();
			const release = ["--release", RELEASE_VERSION, "--released-at", released];
			expect((await runRelease(repoRoot, ...release)).exitCode).toBe(0);
			const clean = await Bun.file(path.join(repoRoot, FOO)).text();
			const control = await runVerify(repoRoot, merge, ...release);
			expect(control.stderr).toBe("");
			expect(control.exitCode).toBe(0);
			for (const [fault, problems] of faults) {
				const planted = fault(clean);
				expect(planted).not.toBe(clean);
				await Bun.write(path.join(repoRoot, FOO), planted);
				const run = await runVerify(repoRoot, merge, ...release);
				expect(run.exitCode).toBe(1);
				for (const problem of problems) expect(run.stderr).toContain(problem);
			}
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	}
	const heading = `## [${RELEASE_TITLE}] - 2026-01-06\n\n`;

	it("refuses a paragraph in the release's section, and a member's note the step dropped from [Unreleased]", async () => {
		const note = "Ships behind a flag.";
		await releaseFaults(
			{ ...CANDIDATE, foo: CANDIDATE.foo.replace("### Added\n\n", `### Added\n\n${note}\n\n`) },
			RELEASED,
			[
				[
					foo => foo.replace(heading, `${heading}A planted paragraph.\n\n`),
					[REPRODUCED, notABullet(RELEASE_TITLE, "A planted paragraph.")],
				],
				[
					foo => foo.replace(`${note}\n\n`, ""),
					[
						REPRODUCED,
						`${FOO}: [Unreleased] holds "${note}" under ### Added, a line that is not a bullet, 0 time(s); the merge's [Unreleased] holds it 1 time(s)`,
					],
				],
			],
		);
	});

	it("keys a bullet by its category and text apart: a category and text that print alike are another bullet", async () => {
		const published = "- Published) - Replacement.";
		await releaseFaults(fixedOnly(published, BRAND_NEW), fixedOnly(published), [
			[
				foo =>
					foo.replace(`${heading}### Fixed\n\n${published}`, `${heading}### Fixed) - Published\n\n- Replacement.`),
				[REPRODUCED, `${FOO}: [${RELEASE_TITLE}] holds (Fixed) ${published} 0 time(s), expected 1`],
			],
		]);
	});
});

describe("--release needs the published release's tag", () => {
	it("refuses, in --release and --verify-compose, a tag that is missing or on another commit", async () => {
		const { repoRoot, released } = await releaseRepo(CANDIDATE);
		const git = fixtureGit(repoRoot);
		try {
			const merge = (await git("rev-parse", "HEAD")).text().trim();
			const release = ["--release", RELEASE_VERSION, "--released-at", released];
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();
			await git("tag", "-d", RELEASE_VERSION);
			const missing = `--release ${RELEASE_VERSION}: no tag ${RELEASE_VERSION} in this clone; fetch the published release's tags first`;
			const moved = `--release ${RELEASE_VERSION}: tag ${RELEASE_VERSION} is on ${merge.slice(0, 12)}, not on --released-at ${released.slice(0, 12)}`;

			for (const [prepare, problem] of [
				[async () => {}, missing],
				[async () => void (await git("tag", RELEASE_VERSION, "HEAD")), moved],
			] as const) {
				await prepare();
				const run = await runRelease(repoRoot, ...release);
				expect(run.exitCode).not.toBe(0);
				expect(run.stderr).toContain(problem);
				expect(await Bun.file(path.join(repoRoot, FOO)).text()).toBe(foo);
				const verify = await runVerify(repoRoot, merge, ...release);
				expect(verify.exitCode).toBe(1);
				expect(verify.stderr).toContain(problem);
			}
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

const CAFE = "packages/café/CHANGELOG.md";

describe("a changelog path that git quotes (not ASCII)", () => {
	it("--release and --verify-compose refuse a deleted published changelog", async () => {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-cafe-"));
		const git = fixtureGit(repoRoot);
		try {
			await git("init", "-b", "main");
			await Bun.write(path.join(repoRoot, FOO), fooChangelog());
			await Bun.write(path.join(repoRoot, CAFE), barChangelog());
			await git("add", "-A");
			await git("commit", "-m", "1.0.0");
			await git("tag", "v1.0.0");
			await Bun.write(path.join(repoRoot, CAFE), barChangelog("- Café fix."));
			await git("commit", "-am", "released");
			const released = (await git("rev-parse", "HEAD")).text().trim();
			await git("tag", RELEASE_VERSION);
			await git("rm", "--quiet", CAFE);
			await git("commit", "-m", "a member deletes café");
			const merge = (await git("rev-parse", "HEAD")).text().trim();
			const release = ["--release", RELEASE_VERSION, "--released-at", released];
			const gone = `${CAFE}: ${released.slice(0, 12)}'s [Unreleased] holds 1 bullet(s), and this tree has no such changelog`;

			const run = await runRelease(repoRoot, ...release);
			expect(run.exitCode).not.toBe(0);
			expect(run.stderr).toContain(gone);

			const verify = await runVerify(repoRoot, merge, ...release);
			expect(verify.exitCode).toBe(1);
			expect(verify.stderr).toContain(gone);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("the plain run promotes a bullet added to its released section", async () => {
		const repoRoot = await changelogRepo(CAFE, fooChangelog());
		try {
			await Bun.write(path.join(repoRoot, CAFE), fooChangelog().replace("- Old.", "- Old.\n- Late."));

			const run = await runRelease(repoRoot);

			expect(run.exitCode).toBe(0);
			expect(await Bun.file(path.join(repoRoot, CAFE)).text()).toBe(fooChangelog(["Fixed", ["- Late."]]));
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("the backfill places its bullets, and --verify-compose passes the compose", async () => {
		const repoRoot = await taggedChangelogRepo(CAFE, [
			[samiChangelog(), "v1.0.0", "v1.0.0-sami.20260101-000000"],
			[samiChangelog("### Fixed", "", "- Café fix."), "v1.0.0-sami.20260102-010000"],
			[samiChangelog("### Fixed", "", "- Café fix.", "- Newer.")],
		]);
		try {
			const verify = await backfillOnly(repoRoot);
			const cafe = await Bun.file(path.join(repoRoot, CAFE)).text();
			expect(sectionBullets(cafe, "1.0.0-sami.20260102-010000")).toEqual(["(Fixed) - Café fix."]);
			expect(sectionBullets(cafe, "Unreleased")).toEqual(["(Fixed) - Newer."]);

			const run = await runVerify(repoRoot, ...verify);

			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

/** The layout remedy's verify: the plain run, which may leave a file it cannot shrink over the ceiling. */
const LAYOUT_ONLY = ["--plain", "--layout-only"];

describe("--verify-compose --plain reruns the plain fixer: the layout commit before a compose", () => {
	it("passes a commit that is exactly the fixer's output and refuses one with more; the backfill compose on it passes", async () => {
		const repoRoot = await backfillRepo(
			COMPOSED.replace(
				"## [1.0.0] - 2025-01-01",
				"## [1.1.0] - 2025-06-01\n\n### Fixed\n\n- Upstream eleven.\n\n\n\n## [1.0.0] - 2025-01-01",
			),
		);
		const git = fixtureGit(repoRoot);
		try {
			const merge = (await git("rev-parse", "HEAD")).text().trim();
			expect((await runRelease(repoRoot, "--check")).exitCode).toBe(1);
			expect((await runRelease(repoRoot)).exitCode).toBe(0);
			const laidOut = await Bun.file(path.join(repoRoot, FOO)).text();
			await Bun.write(path.join(repoRoot, FOO), laidOut.replace("- New.", "- New, edited."));
			const edited = await runVerify(repoRoot, merge, ...LAYOUT_ONLY);
			expect(edited.exitCode).toBe(1);
			expect(edited.stderr).toContain(REPRODUCED);
			await Bun.write(path.join(repoRoot, FOO), laidOut);
			await git("commit", "-am", "layout");
			const layout = (await git("rev-parse", "HEAD")).text().trim();

			const control = await runVerify(repoRoot, merge, ...LAYOUT_ONLY);

			expect(control.stderr).toBe("");
			expect(control.exitCode).toBe(0);
			expect((await runRelease(repoRoot, "--check")).exitCode).toBe(0);
			const verify = await backfillOnly(repoRoot);
			expect(verify[0]).toBe(layout);
			const compose = await runVerify(repoRoot, ...verify);
			expect(compose.stderr).toBe("");
			expect(compose.exitCode).toBe(0);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("--plain keeps the ceiling; --layout-only passes a file the plain run cannot shrink, not one it grew", async () => {
		// coding-agent keeps four releases, so 917b9ddd's 334,803-byte file is the plain run's output too.
		const changelogPath = "packages/coding-agent/CHANGELOG.md";
		const content = seventyKilobyteReleases(4);
		const repoRoot = await changelogRepo(changelogPath, content);
		try {
			const merge = (await fixtureGit(repoRoot)("rev-parse", "HEAD")).text().trim();
			const bytes = Buffer.byteLength(content);
			expect(bytes).toBeGreaterThan(262_144);
			const over = `${changelogPath}: ${bytes} bytes, over the 262144-byte ceiling`;

			const plain = await runVerify(repoRoot, merge, "--plain");
			expect(plain.exitCode).toBe(1);
			expect(plain.stderr).toContain(over);

			const layout = await runVerify(repoRoot, merge, ...LAYOUT_ONLY);
			expect(layout.stderr).toBe("");
			expect(layout.exitCode).toBe(0);
			expect(layout.stdout).toContain(
				`${changelogPath}: footer unchanged; ${bytes} bytes, over the 262144-byte ceiling: not a finished compose`,
			);

			await Bun.write(
				path.join(repoRoot, changelogPath),
				content.replace("## [Unreleased]\n", "## [Unreleased]\n\n### Fixed\n\n- A grown bullet.\n"),
			);
			const grown = await runVerify(repoRoot, merge, ...LAYOUT_ONLY);
			expect(grown.exitCode).toBe(1);
			expect(grown.stderr).toContain(`${changelogPath}: ${bytes + 30} bytes, over the 262144-byte ceiling`);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("--verify-compose names its step", () => {
	it("refuses the bare form and --layout-only outside --plain with exit 2, naming the forms it takes", async () => {
		const changelogPath = "packages/coding-agent/CHANGELOG.md";
		const repoRoot = await changelogRepo(changelogPath, seventyKilobyteReleases(4));
		try {
			for (const args of [
				[],
				["--layout-only"],
				["--backfill-sami-sections", "--layout-only"],
				["--plain", "--backfill-sami-sections"],
			]) {
				const run = await runVerify(repoRoot, "HEAD", ...args);
				expect(run.exitCode).toBe(2);
				expect(run.stderr).toContain("--verify-compose <merge> takes its step:");
				for (const form of [
					"--plain [--layout-only]",
					"--backfill-sami-sections [--tags-remote <remote>]",
					"--release <version> --released-at <commit>",
				]) {
					expect(run.stderr).toContain(form);
				}
			}
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("bulletMultisetChanges keys a bullet by category and text", () => {
	it("counts a category and text that print alike as another bullet", () => {
		const before = fooChangelog(["Fixed", ["- Published) - Replacement."]]);
		const after = fooChangelog(["Fixed) - Published", ["- Replacement."]]);

		expect(bulletMultisetChanges(before, after)).toHaveLength(2);
	});
});

describe("--verify-compose checks a commit, not the checkout", () => {
	/** backfillRepo's compose with README.md committed before the merge: the verify's arguments and the composed commit. */
	async function composedWithReadme(repoRoot: string) {
		const git = fixtureGit(repoRoot);
		await Bun.write(path.join(repoRoot, "README.md"), "readme\n");
		await git("add", "README.md");
		await git("commit", "-m", "readme");
		const verify = await backfillCompose(repoRoot);
		return { git, verify, composed: (await git("rev-parse", "HEAD")).text().trim() };
	}

	it("refuses a committed change whatever the checkout shows, and takes --commit", async () => {
		const repoRoot = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
		try {
			const { git, verify, composed } = await composedWithReadme(repoRoot);
			const clean = await Bun.file(path.join(repoRoot, FOO)).text();

			// GPT's round-6 case: README.md edited in the commit, its working copy put back.
			await Bun.write(path.join(repoRoot, "README.md"), "readme, edited\n");
			await git("commit", "-am", "a README.md edit in the release commit");
			await Bun.write(path.join(repoRoot, "README.md"), "readme\n");
			const readme = await runVerifyAsIs(repoRoot, ...verify);
			expect(readme.exitCode).toBe(1);
			expect(readme.stderr).toContain("README.md: changed, and is not a package CHANGELOG.md");

			// A hand edit committed in the changelog, its working copy put back.
			await git("reset", "--quiet", "--hard", composed);
			await Bun.write(path.join(repoRoot, FOO), clean.replace("- New.", "- New, by hand."));
			await git("commit", "-am", "a hand edit in the release commit");
			await Bun.write(path.join(repoRoot, FOO), clean);
			const committed = await runVerifyAsIs(repoRoot, ...verify);
			expect(committed.exitCode).toBe(1);
			expect(committed.stderr).toContain(REPRODUCED);

			// HEAD still the hand edit: --commit names the composed commit.
			const explicit = await runVerifyAsIs(repoRoot, ...verify, "--commit", composed);
			expect(explicit.stderr).toBe("");
			expect(explicit.exitCode).toBe(0);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("passes a right compose whatever the checkout holds: untracked files, unstaged and staged edits", async () => {
		const repoRoot = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
		try {
			const { git, verify } = await composedWithReadme(repoRoot);
			await Bun.write(path.join(repoRoot, "notes.txt"), "untracked, and no ignore rule hides it\n");
			await Bun.write(path.join(repoRoot, "packages/stray/CHANGELOG.md"), barChangelog("- An untracked changelog."));
			await Bun.write(path.join(repoRoot, "README.md"), "readme, edited in the checkout only\n");
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();
			await Bun.write(path.join(repoRoot, FOO), foo.replace("- New.", "- New, by hand, not committed."));
			await Bun.write(path.join(repoRoot, BAR), barChangelog("- Staged, not committed."));
			await git("add", BAR);

			const run = await runVerifyAsIs(repoRoot, ...verify);

			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("passes a right compose with a TMPDIR it cannot write: the backfill, and --release of a moved changelog", async () => {
		const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "clog-notmp-"));
		const blocker = path.join(scratch, "a-file");
		await Bun.write(blocker, "a regular file\n");
		// Nobody can make a directory under a regular file, root included.
		const tmp = path.join(blocker, "tmp");
		const backfill = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
		const moved = await changelogGoneRepo(true);
		try {
			const verify = await backfillCompose(backfill);
			const run = await runFixer(backfill, { OMP_REPO: FORK_REPO, TMPDIR: tmp }, ["--verify-compose", ...verify]);
			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);

			const release = ["--release", RELEASE_VERSION, "--released-at", moved.released, "--renamed", FOO, FOO2];
			expect((await runRelease(moved.repoRoot, ...release)).exitCode).toBe(0);
			await fixtureGit(moved.repoRoot)("commit", "-qam", "release");
			const released = await runFixer(moved.repoRoot, { TMPDIR: tmp }, [
				"--verify-compose",
				moved.merge,
				...release,
			]);
			expect(released.stderr).toBe("");
			expect(released.exitCode).toBe(0);
		} finally {
			for (const directory of [scratch, backfill, moved.repoRoot]) {
				await fs.rm(directory, { recursive: true, force: true });
			}
		}
	});
});

describe("--verify-compose starts the backfill's collapse at the commit of exactly the backfill's output", () => {
	const noCommit = "the backfill's output on the merge is in no commit on the ancestry path from the merge to";
	/** backfillRepo with README.md at the merge; the backfill written, `change` applied, committed; the collapse, `restore`, committed. */
	async function composeWith(
		change: (repoRoot: string) => Promise<void>,
		restore: (repoRoot: string) => Promise<void>,
	) {
		const repoRoot = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
		const git = fixtureGit(repoRoot);
		await Bun.write(path.join(repoRoot, "README.md"), "readme\n");
		await git("add", "README.md");
		await git("commit", "-m", "readme");
		const merge = (await git("rev-parse", "HEAD")).text().trim();
		expect((await runRelease(repoRoot, "--backfill-sami-sections")).exitCode).toBe(0);
		await change(repoRoot);
		await git("commit", "-am", "backfill");
		expect((await runChangelogFixer({ repoRoot, maxBytes: 400, archiveRepo: FORK_REPO })).changedFiles.length).toBe(
			1,
		);
		await restore(repoRoot);
		await git("commit", "-am", "collapse");
		return { repoRoot, verify: [merge, "--backfill-sami-sections", "--max-bytes", "400"] as const };
	}
	const unchanged = async () => {};
	const readme = (text: string) => async (repoRoot: string) => {
		await Bun.write(path.join(repoRoot, "README.md"), text);
	};

	it("passes the backfill committed alone (the control)", async () => {
		const { repoRoot, verify } = await composeWith(unchanged, unchanged);
		try {
			const run = await runVerifyAsIs(repoRoot, ...verify);
			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses a backfill commit whose changelog the release owner edited", async () => {
		const handEdit = async (repoRoot: string) => {
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();
			await Bun.write(path.join(repoRoot, FOO), foo.replace("- Loose.", "- Loose, by hand."));
		};
		const { repoRoot, verify } = await composeWith(handEdit, unchanged);
		try {
			const run = await runVerifyAsIs(repoRoot, ...verify);
			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(noCommit);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses a backfill commit that changed another file, though the collapse's commit puts it back", async () => {
		const { repoRoot, verify } = await composeWith(readme("readme, edited\n"), readme("readme\n"));
		try {
			const run = await runVerifyAsIs(repoRoot, ...verify);
			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(noCommit);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses a backfill and collapse made on a side branch and merged in (GPT's shape), and a commit off the merge", async () => {
		const repoRoot = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
		const git = fixtureGit(repoRoot);
		try {
			const base = (await git("rev-parse", "HEAD")).text().trim();
			await readme("readme\n")(repoRoot);
			await git("add", "README.md");
			await git("commit", "-m", "readme");
			const merge = (await git("rev-parse", "HEAD")).text().trim();
			// The backfill and its collapse on a branch from the merge's parent, with the merge's README: each tree
			// there is the merge's with the step's output, but neither commit descends from the merge.
			await git("checkout", "--quiet", "-b", "side", base);
			await readme("readme\n")(repoRoot);
			expect((await runRelease(repoRoot, "--backfill-sami-sections")).exitCode).toBe(0);
			await git("add", "-A");
			await git("commit", "-m", "backfill on a side branch");
			expect(
				(await runChangelogFixer({ repoRoot, maxBytes: 400, archiveRepo: FORK_REPO })).changedFiles.length,
			).toBe(1);
			await git("commit", "-am", "collapse on a side branch");
			const side = (await git("rev-parse", "HEAD")).text().trim();
			await git("checkout", "--quiet", "main");
			await git("merge", "--quiet", "--no-ff", "--no-edit", "side");
			const verify = [merge, "--backfill-sami-sections", "--max-bytes", "400"] as const;

			const merged = await runVerifyAsIs(repoRoot, ...verify);
			expect(merged.exitCode).toBe(1);
			expect(merged.stderr).toContain(noCommit);

			const offMerge = await runVerifyAsIs(repoRoot, ...verify, "--commit", side);
			expect(offMerge.exitCode).toBe(1);
			expect(offMerge.stderr).toContain(
				`the commit checked (${side.slice(0, 12)}) does not descend from the merge ${merge.slice(0, 12)}`,
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses a backfill commit whose only fault the collapse archives: two bullets swapped in an archived section", async () => {
		const big = (...lines: string[]) => samiChangelog(...lines).replace("- Old.", `- Old. ${"x".repeat(400)}`);
		const repoRoot = await taggedChangelogRepo(FOO, [
			[big(), "v1.0.0", "v1.0.0-sami.20260101-000000"],
			[big("### Added", "", "- A.", "- A2."), "v1.0.0-sami.20260102-010000"],
			[big("### Added", "", "- A.", "- A2.", "- B."), "v1.0.0-sami.20260103-010000"],
			[big("### Added", "", "- A.", "- A2.", "- B.", "- New.")],
		]);
		const git = fixtureGit(repoRoot);
		try {
			const merge = (await git("rev-parse", "HEAD")).text().trim();
			expect((await runRelease(repoRoot, "--backfill-sami-sections")).exitCode).toBe(0);
			const backfilled = await Bun.file(path.join(repoRoot, FOO)).text();
			const section = "## [1.0.0-sami.20260102-010000] - 2026-01-02\n\n### Added\n\n- A.\n- A2.\n";
			expect(backfilled).toContain(section);
			await Bun.write(
				path.join(repoRoot, FOO),
				backfilled.replace(section, section.replace("- A.\n- A2.", "- A2.\n- A.")),
			);
			await git("commit", "-am", "the backfill, two bullets swapped by hand");
			// Room for [Unreleased] and the newest sami section: the collapse archives the swapped section and [1.0.0].
			const head = (await git("rev-parse", "HEAD")).text().trim();
			const link = `Older entries are archived in [${FOO}@${head.slice(0, 12)}](https://github.com/${FORK_REPO}/blob/${head}/${FOO}).`;
			const swapped = await Bun.file(path.join(repoRoot, FOO)).text();
			const maxBytes =
				swapped.indexOf("\n\n## [1.0.0-sami.20260102-010000]") + 1 + Buffer.byteLength(`\n${link}\n`, "utf8");
			const collapse = await runChangelogFixer({ repoRoot, maxBytes, archiveRepo: FORK_REPO });
			expect(collapse.changedFiles.find(file => file.path === FOO)?.collapsedReleases).toBe(2);
			// The commit checked holds no trace of the swap: only the backfill commit's bytes show it.
			expect(await Bun.file(path.join(repoRoot, FOO)).text()).not.toContain("- A2.");
			await git("commit", "-am", "collapse");

			const run = await runVerifyAsIs(repoRoot, merge, "--backfill-sami-sections", "--max-bytes", String(maxBytes));

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(noCommit);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("refuses a backfill made off the merge and merged into it, whose collapse links the side commit (both reviewers' shape)", async () => {
		const repoRoot = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
		const git = fixtureGit(repoRoot);
		try {
			const base = (await git("rev-parse", "HEAD")).text().trim();
			await readme("readme\n")(repoRoot);
			await git("add", "README.md");
			await git("commit", "-m", "readme");
			const merge = (await git("rev-parse", "HEAD")).text().trim();
			// The backfill on a branch from the merge's parent, merged in: the merge commit is the merge with exactly the
			// backfill's output, but the collapse's `rev-list -1` walks past it to the side commit.
			await git("checkout", "--quiet", "-b", "side", base);
			await readme("readme\n")(repoRoot);
			expect((await runRelease(repoRoot, "--backfill-sami-sections")).exitCode).toBe(0);
			await git("add", "-A");
			await git("commit", "-m", "backfill on a side branch");
			const side = (await git("rev-parse", "HEAD")).text().trim();
			await git("checkout", "--quiet", "main");
			await git("merge", "--quiet", "--no-ff", "--no-edit", "side");
			expect(
				(await runChangelogFixer({ repoRoot, maxBytes: 400, archiveRepo: FORK_REPO })).changedFiles.length,
			).toBe(1);
			expect(await Bun.file(path.join(repoRoot, FOO)).text()).toContain(`/blob/${side}/`);
			await git("commit", "-am", "collapse");

			const run = await runVerifyAsIs(repoRoot, merge, "--backfill-sami-sections", "--max-bytes", "400");

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				`the archive footer links ${side.slice(0, 12)}, which does not descend from the merge ${merge.slice(0, 12)}`,
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	// GPT's two-package fixture and Claude's `bar` probe: the backfill changes foo only, and the collapse archives part
	// of bar, whose last change is before the merge, so bar's footer rightly links a commit the merge descends from.
	for (const [name, barAtMerge] of [
		[
			"passes a collapse that archives part of a file the backfill leaves as it is, last changed before the merge",
			false,
		],
		[
			"passes a collapse that archives part of a file the backfill leaves as it is, last changed by the merge (the control)",
			true,
		],
	] as const) {
		it(name, async () => {
			const repoRoot = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
			const git = fixtureGit(repoRoot);
			try {
				const bar = `# Changelog\n\n## [Unreleased]\n\n## [1.1.0] - 2025-06-01\n\n### Fixed\n\n- Bar newer.\n\n## [1.0.0] - 2025-01-01\n\n### Fixed\n\n- Bar old. ${"y".repeat(400)}\n`;
				await Bun.write(path.join(repoRoot, BAR), bar);
				await git("commit", "-qam", "bar grows");
				const barCommit = (await git("rev-parse", "HEAD")).text().trim();
				if (!barAtMerge) {
					await readme("readme\n")(repoRoot);
					await git("add", "README.md");
					await git("commit", "-qm", "readme");
				}
				const merge = (await git("rev-parse", "HEAD")).text().trim();
				expect((await runRelease(repoRoot, "--backfill-sami-sections")).exitCode).toBe(0);
				expect((await git("status", "--porcelain")).text()).toBe(` M ${FOO}\n`);
				await git("commit", "-qam", "backfill");
				const collapse = await runChangelogFixer({ repoRoot, maxBytes: 400, archiveRepo: FORK_REPO });
				expect(collapse.changedFiles.map(file => file.path).sort()).toEqual([BAR, FOO]);
				expect(await Bun.file(path.join(repoRoot, BAR)).text()).toContain(`/blob/${barCommit}/`);
				await git("commit", "-qam", "collapse");

				const run = await runVerifyAsIs(repoRoot, merge, "--backfill-sami-sections", "--max-bytes", "400");

				expect(run.stderr).toBe("");
				expect(run.exitCode).toBe(0);
			} finally {
				await fs.rm(repoRoot, { recursive: true, force: true });
			}
		});
	}
});

describe("--verify-compose runs the plain fixer once more on the commit checked, as --check would", () => {
	it("refuses a compose that a plain run on that commit changes again", async () => {
		// The release's section sits below the newer [1.2.0], and its collapse keeps it: the room is for less than
		// [Unreleased] and [1.2.0], so a plain run after it, which keeps no new section, archives that section too.
		const foo = CANDIDATE.foo
			.replace("- Old.", `- Old. ${"x".repeat(400)}`)
			.replace(
				"## [1.0.0] - 2025-01-01",
				"## [1.2.0] - 2026-02-01\n\n### Fixed\n\n- Twelve.\n\n## [1.0.0] - 2025-01-01",
			);
		const { repoRoot, released } = await releaseRepo({ ...CANDIDATE, foo });
		try {
			const merge = (await fixtureGit(repoRoot)("rev-parse", "HEAD")).text().trim();
			const release = ["--release", RELEASE_VERSION, "--released-at", released, "--max-bytes", "200"];
			expect((await runFixer(repoRoot, { OMP_REPO: FORK_REPO }, release)).exitCode).toBe(0);

			const run = await runVerify(repoRoot, merge, ...release);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(`${FOO}: a plain run on the commit checked changes it, so --check fails there;`);
			expect(run.stderr).not.toContain(REPRODUCED);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

/** foo with a UTF-8 byte-order mark first and an empty `### Added` heading, which the plain run removes. */
const MARKED_FOO = `\uFEFF${fooChangelog(["Fixed", ["- A."]], ["Added", []])}`;

describe("--verify-compose names a footer whose commit this clone lacks", () => {
	it("reports the archive footer's commit as not here, beside the other checks, not as a bare git error (Claude's case)", async () => {
		const repoRoot = await changelogRepo(FOO, seventyKilobyteReleases(4));
		const git = fixtureGit(repoRoot);
		try {
			const merge = (await git("rev-parse", "HEAD")).text().trim();
			expect((await runFixer(repoRoot, { OMP_REPO: FORK_REPO }, [])).exitCode).toBe(0);
			const collapsed = await Bun.file(path.join(repoRoot, FOO)).text();
			expect(collapsed).toContain(`/blob/${merge}/`);
			// A full commit id with no object behind it, in both places the footer names the commit.
			const absent = "0123456789abcdef0123456789abcdef01234567";
			await Bun.write(
				path.join(repoRoot, FOO),
				collapsed.replaceAll(merge, absent).replaceAll(merge.slice(0, 12), absent.slice(0, 12)),
			);
			await git("commit", "-qam", "the collapse, its footer pointing at a commit nobody has");

			const run = await runVerifyAsIs(repoRoot, merge, "--plain");

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(`${FOO}: the archive footer's commit ${absent.slice(0, 12)} is not here`);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("names a footer that links an object that is no commit as such, not as missing (Claude's case)", async () => {
		const repoRoot = await changelogRepo(FOO, seventyKilobyteReleases(4));
		const git = fixtureGit(repoRoot);
		try {
			const merge = (await git("rev-parse", "HEAD")).text().trim();
			expect((await runFixer(repoRoot, { OMP_REPO: FORK_REPO }, [])).exitCode).toBe(0);
			const collapsed = await Bun.file(path.join(repoRoot, FOO)).text();
			// The merge's tree: present, 40 hex, and no commit.
			const tree = (await git("rev-parse", `${merge}^{tree}`)).text().trim();
			await Bun.write(
				path.join(repoRoot, FOO),
				collapsed.replaceAll(merge, tree).replaceAll(merge.slice(0, 12), tree.slice(0, 12)),
			);
			await git("commit", "-qam", "the collapse, its footer pointing at a tree");

			const run = await runVerifyAsIs(repoRoot, merge, "--plain");

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(`${FOO}: the archive footer links ${tree.slice(0, 12)}, a tree, not a commit`);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("--verify-compose checks only a commit that descends from the merge", () => {
	it("refuses a --plain commit off the merge whose tree is the plain run's output on the merge", async () => {
		const repoRoot = await changelogRepo(FOO, fooChangelog(["Fixed", ["- A."]], ["Added", []]));
		const git = fixtureGit(repoRoot);
		try {
			const base = (await git("rev-parse", "HEAD")).text().trim();
			await Bun.write(path.join(repoRoot, "README.md"), "readme\n");
			await git("add", "README.md");
			await git("commit", "-m", "readme");
			const merge = (await git("rev-parse", "HEAD")).text().trim();
			// The merge's README and the plain run's output, on a branch from the merge's parent.
			await git("checkout", "--quiet", "-b", "side", base);
			await Bun.write(path.join(repoRoot, "README.md"), "readme\n");
			expect((await runRelease(repoRoot)).exitCode).toBe(0);
			await git("add", "-A");
			await git("commit", "-m", "the layout commit, off the merge");
			const side = (await git("rev-parse", "HEAD")).text().trim();
			await git("checkout", "--quiet", "main");

			const run = await runVerifyAsIs(repoRoot, merge, "--plain", "--commit", side);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				`the commit checked (${side.slice(0, 12)}) does not descend from the merge ${merge.slice(0, 12)}`,
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("a changelog that starts with a UTF-8 byte-order mark", () => {
	/** Each shape of a marked file, each with an empty `### Added` heading, which the plain run removes. */
	const shapes: [name: string, content: string][] = [
		["before `# Changelog` (the control)", MARKED_FOO],
		[
			"directly before `## [Unreleased]` (GPT's case: it hid the heading)",
			"\uFEFF## [Unreleased]\n\n### Fixed\n\n- A.\n\n### Added\n\n## [1.0.0] - 2025-01-01\n\n### Fixed\n\n- Old.\n",
		],
		[
			"alone on the first line (GPT's case: the prefix trimming dropped it)",
			`\uFEFF\n${fooChangelog(["Fixed", ["- A."]], ["Added", []])}`,
		],
	];
	for (const [name, content] of shapes) {
		it(`${name}: the plain run keeps the mark and fixes the rest, --check passes on its commit, and --verify-compose --plain passes it`, async () => {
			const repoRoot = await changelogRepo(FOO, content);
			const git = fixtureGit(repoRoot);
			try {
				const merge = (await git("rev-parse", "HEAD")).text().trim();
				const plain = await runRelease(repoRoot);
				expect(plain.exitCode).toBe(0);
				expect(plain.stdout).toContain("1 removed empty heading(s)");
				const bytes = new Uint8Array(await Bun.file(path.join(repoRoot, FOO)).arrayBuffer());
				expect(Array.from(bytes.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
				expect(Buffer.from(bytes).toString("utf8")).not.toContain("### Added");
				await git("commit", "-qam", "layout");
				expect((await runCheck(repoRoot)).exitCode).toBe(0);

				const verify = await runVerifyAsIs(repoRoot, merge, "--plain");

				expect(verify.stderr).toBe("");
				expect(verify.exitCode).toBe(0);
			} finally {
				await fs.rm(repoRoot, { recursive: true, force: true });
			}
		});
	}

	it("--release reads the released commit's [Unreleased] behind a mark directly before its heading", async () => {
		const marked = (...bullets: string[]) =>
			`\uFEFF${fooChangelog(["Fixed", bullets]).replace("# Changelog\n\n", "")}`;
		const { repoRoot, released } = await releaseRepo(
			{ foo: marked("- A.", "- B."), bar: barChangelog("- C.") },
			{ foo: marked("- A."), bar: barChangelog("- C.") },
		);
		try {
			const run = await runRelease(repoRoot, "--release", RELEASE_VERSION, "--released-at", released);
			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
			expect(run.stdout).toContain(`  ${FOO}: 1 bullet(s) moved`);
			const bytes = Buffer.from(await Bun.file(path.join(repoRoot, FOO)).arrayBuffer());
			expect(Array.from(bytes.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
			expect(sectionBullets(bytes.toString("utf8"), RELEASE_TITLE)).toEqual(["(Fixed) - A."]);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("names a byte-order mark the compose dropped, in a check of its own beside the reproduction", async () => {
		const repoRoot = await changelogRepo(FOO, MARKED_FOO);
		const git = fixtureGit(repoRoot);
		try {
			const merge = (await git("rev-parse", "HEAD")).text().trim();
			expect((await runRelease(repoRoot)).exitCode).toBe(0);
			const written = Buffer.from(await Bun.file(path.join(repoRoot, FOO)).arrayBuffer()).toString("utf8");
			await Bun.write(path.join(repoRoot, FOO), written.slice(1));
			await git("commit", "-qam", "layout, the mark dropped");

			const run = await runVerifyAsIs(repoRoot, merge, "--plain");

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				`${FOO}: starts with no byte-order mark, but the merge's file does: the fixer keeps one`,
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("--verify-compose fetches no object", () => {
	it("in a partial clone it names a changelog blob the clone lacks and exits 1, and the clone's packs stay as they were", async () => {
		const repoRoot = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
		const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-partial-"));
		try {
			const verify = await backfillCompose(repoRoot);
			const control = await runVerifyAsIs(repoRoot, ...verify);
			expect(control.stderr).toBe("");
			expect(control.exitCode).toBe(0);
			await fixtureGit(repoRoot)("config", "uploadpack.allowFilter", "true");
			const git = fixtureGit(clone);
			await git("clone", "--quiet", "--filter=blob:none", "--no-checkout", `file://${repoRoot}`, ".");
			const blob = (await git("rev-parse", `${verify[0]}:${BAR}`)).text().trim();
			const absent = async () =>
				(await fixtureGit(clone, { GIT_NO_LAZY_FETCH: "1" })("cat-file", "-e", blob).nothrow()).exitCode !== 0;
			const packs = async () =>
				(await fs.readdir(path.join(clone, ".git", "objects", "pack")))
					.filter(name => name.endsWith(".pack"))
					.sort();
			expect(await absent()).toBe(true);
			const before = await packs();

			const run = await runVerifyAsIs(clone, ...verify);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(blob);
			expect(await packs()).toEqual(before);
			expect(await absent()).toBe(true);
		} finally {
			for (const directory of [repoRoot, clone]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	/**
	 * A partial clone of a repository whose plain run diffs from v1.0.0, holding both endpoints' blobs but not the
	 * baseline v1.0.0's: the merge, the baseline blob, and reads of the clone's packs and of that blob.
	 */
	async function baselineClone() {
		const repoRoot = await changelogRepo(FOO, fooChangelog(["Fixed", ["- A."]]));
		const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-partial-"));
		const source = fixtureGit(repoRoot);
		// A bullet added to the released section since v1.0.0: the plain run's diff from v1.0.0 promotes it.
		await Bun.write(path.join(repoRoot, FOO), fooChangelog(["Fixed", ["- A."]]).replace("- Old.", "- Old.\n- Late."));
		await source("commit", "-qam", "a late bullet in the released section");
		const merge = (await source("rev-parse", "HEAD")).text().trim();
		expect((await runRelease(repoRoot)).exitCode).toBe(0);
		await source("commit", "-qam", "layout");
		expect((await runVerifyAsIs(repoRoot, merge, "--plain")).exitCode).toBe(0);
		await source("config", "uploadpack.allowFilter", "true");
		const git = fixtureGit(clone);
		await git("clone", "--quiet", "--filter=blob:none", "--no-checkout", `file://${repoRoot}`, ".");
		// Both endpoints' blobs fetched (a read that may fetch); the baseline v1.0.0's is not.
		for (const revision of [merge, "HEAD"]) await git("cat-file", "blob", `${revision}:${FOO}`);
		const baseline = (await git("rev-parse", `v1.0.0:${FOO}`)).text().trim();
		const absent = async () =>
			(await fixtureGit(clone, { GIT_NO_LAZY_FETCH: "1" })("cat-file", "-e", baseline).nothrow()).exitCode !== 0;
		const packs = async () =>
			(await fs.readdir(path.join(clone, ".git", "objects", "pack"))).filter(name => name.endsWith(".pack")).sort();
		expect(await absent()).toBe(true);
		return { repoRoot, clone, merge, baseline, absent, packs, before: await packs() };
	}

	it("in a partial clone that holds both endpoints' blobs, it names the baseline blob its diff needs, and fetches it not", async () => {
		const fixture = await baselineClone();
		try {
			const run = await runVerifyAsIs(fixture.clone, fixture.merge, "--plain");

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(`this clone does not have the object(s) ${fixture.baseline}`);
			expect(await fixture.packs()).toEqual(fixture.before);
			expect(await fixture.absent()).toBe(true);
		} finally {
			for (const directory of [fixture.repoRoot, fixture.clone])
				await fs.rm(directory, { recursive: true, force: true });
		}
	});

	/**
	 * Writes `shims/git`: each git call in `held` (a real path) waits until `shims/release` exists, polling `ticks`
	 * times 0.05 s apart; every other call runs at once. A wait that runs out writes `shims/expired` and fails the call
	 * (exit 97), so no call runs out of the order a test proves.
	 */
	async function gateShim(shims: string, held: string, ticks: number): Promise<void> {
		const release = path.join(shims, "release");
		await Bun.write(
			path.join(shims, "git"),
			`#!/bin/sh\nif [ "$(pwd -P)" = "${held}" ]; then\n\tn=0\n\twhile [ ! -e "${release}" ] && [ "$n" -lt ${ticks} ]; do sleep 0.05; n=$((n + 1)); done\n\tif [ ! -e "${release}" ]; then : > "${path.join(shims, "expired")}"; exit 97; fi\nfi\nexec "${Bun.which("git")}" "$@"\n`,
		);
		await fs.chmod(path.join(shims, "git"), 0o755);
	}

	it("the overlap test's gate fails a call whose wait runs out, rather than letting it run out of order (the control)", async () => {
		const repoRoot = await changelogRepo(FOO, fooChangelog(["Fixed", ["- A."]]));
		const shims = await fs.mkdtemp(path.join(os.tmpdir(), "clog-shim-"));
		const savedPath = process.env.PATH;
		try {
			// One 0.05 s tick and no release: the gate runs out at the verify's first git call.
			await gateShim(shims, await fs.realpath(repoRoot), 1);
			process.env.PATH = `${shims}:${savedPath}`;
			const run = verifyCompose({ repoRoot, merge: "HEAD", step: { kind: "plain", layoutOnly: false } });

			await expect(run).rejects.toThrow("exited 97");
			expect(await Bun.file(path.join(shims, "expired")).exists()).toBe(true);
		} finally {
			process.env.PATH = savedPath;
			for (const directory of [repoRoot, shims]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it("keeps its own no-fetch policy while another verify runs to its end in the same process (GPT's overlapping calls)", async () => {
		const fixture = await baselineClone();
		const shims = await fs.mkdtemp(path.join(os.tmpdir(), "clog-shim-"));
		const savedPath = process.env.PATH;
		const release = path.join(shims, "release");
		const expired = path.join(shims, "expired");
		let first: Promise<ComposeVerification> | undefined;
		try {
			// Each git call in the partial clone waits for the release, for at most 60 s ({@link gateShim}). The
			// finally block releases the gate before cleanup, whatever happened.
			await gateShim(shims, await fs.realpath(fixture.clone), 1200);
			process.env.PATH = `${shims}:${savedPath}`;
			const step = { kind: "plain", layoutOnly: false } as const;
			first = verifyCompose({ repoRoot: fixture.clone, merge: fixture.merge, step });

			const second = await verifyCompose({ repoRoot: fixture.repoRoot, merge: fixture.merge, step });
			await Bun.write(release, "");
			const firstResult = await first;
			process.env.PATH = savedPath;

			expect(await Bun.file(expired).exists()).toBe(false);
			expect(second.problems).toEqual([]);
			expect(firstResult.problems.join("\n")).toContain(
				`this clone does not have the object(s) ${fixture.baseline}`,
			);
			expect(await fixture.packs()).toEqual(fixture.before);
			expect(await fixture.absent()).toBe(true);
		} finally {
			await Bun.write(release, "");
			await first?.catch(() => undefined);
			process.env.PATH = savedPath;
			for (const directory of [fixture.repoRoot, fixture.clone, shims]) {
				await fs.rm(directory, { recursive: true, force: true });
			}
		}
	});

	/** A git that answers `--no-lazy-fetch` as git before 2.45 does, in a directory of its own. */
	async function oldGit(): Promise<string> {
		const shims = await fs.mkdtemp(path.join(os.tmpdir(), "clog-shim-"));
		await Bun.write(
			path.join(shims, "git"),
			`#!/bin/sh\nif [ "$1" = "--no-lazy-fetch" ]; then echo "unknown option: --no-lazy-fetch" >&2; exit 129; fi\nexec "${Bun.which("git")}" "$@"\n`,
		);
		await fs.chmod(path.join(shims, "git"), 0o755);
		return shims;
	}
	const needs245 = "--verify-compose runs every git call as git --no-lazy-fetch, which needs git 2.45 or later";

	it("on a git without --no-lazy-fetch, says the verify needs git 2.45 or later, with --repo-root (Claude's shim)", async () => {
		const repoRoot = await changelogRepo(FOO, fooChangelog(["Fixed", ["- A."]]));
		const shims = await oldGit();
		try {
			const merge = (await fixtureGit(repoRoot)("rev-parse", "HEAD")).text().trim();

			const run = await runFixer(repoRoot, { PATH: `${shims}:${process.env.PATH}` }, [
				"--verify-compose",
				merge,
				"--plain",
			]);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(needs245);
			expect(run.stderr).toContain("unknown option: --no-lazy-fetch");
		} finally {
			for (const directory of [repoRoot, shims]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it("on a git without --no-lazy-fetch, says the verify needs git 2.45 or later in the guard's form, run in the clone with no --repo-root", async () => {
		const repoRoot = await changelogRepo(FOO, fooChangelog(["Fixed", ["- A."]]));
		const shims = await oldGit();
		try {
			const merge = (await fixtureGit(repoRoot)("rev-parse", "HEAD")).text().trim();

			const run =
				await $`${process.execPath} ${path.join(import.meta.dir, "fix-changelogs.ts")} --verify-compose ${merge} --plain`
					.cwd(repoRoot)
					.env({ ...process.env, PATH: `${shims}:${process.env.PATH}`, OMP_REPO: FORK_REPO })
					.quiet()
					.nothrow();

			expect(run.exitCode).toBe(1);
			expect(run.stderr.toString()).toContain(needs245);
		} finally {
			for (const directory of [repoRoot, shims]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it("says nothing of git 2.45 when the check fails for another reason: a --repo-root that does not exist (the control)", async () => {
		const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "clog-gone-"));
		try {
			const run = await runFixer(path.join(scratch, "no-such-checkout"), {}, [
				"--verify-compose",
				"HEAD",
				"--plain",
			]);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).not.toContain("2.45");
			expect(run.stderr).toContain("ENOENT");
		} finally {
			await fs.rm(scratch, { recursive: true, force: true });
		}
	});

	it("--check in a partial clone that lacks a commit git describe walks stops naming describe's error, not passing on the pin's baseline (GPT's case)", async () => {
		const plain = fooChangelog(["Fixed", ["- A."]]);
		const withLate = plain.replace("- Old.", "- Old.\n- Late.");
		// P, the pin: `- Late.` in the released section. Then v1.0.0 without it, an intermediate commit, and the merge,
		// which adds `- Late.` back: from v1.0.0 the plain run moves it to [Unreleased]; from the pin it moves nothing.
		const repoRoot = await changelogRepo(FOO, withLate);
		const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-partial-"));
		try {
			const source = fixtureGit(repoRoot);
			await source("tag", "-d", "v1.0.0");
			const pin = (await source("rev-parse", "HEAD")).text().trim();
			await source("update-ref", "refs/clog", pin);
			// A branch, so that a clone has the pin as a ref tip.
			await source("branch", "pin", pin);
			await Bun.write(path.join(repoRoot, FOO), plain);
			await source("commit", "-qam", "1.0.0");
			await source("tag", "v1.0.0");
			await Bun.write(path.join(repoRoot, "README.md"), "readme\n");
			await source("add", "README.md");
			await source("commit", "-qm", "an intermediate commit");
			const intermediate = (await source("rev-parse", "HEAD")).text().trim();
			await Bun.write(path.join(repoRoot, FOO), withLate);
			await source("commit", "-qam", "a late bullet in the released section");
			const merge = (await source("rev-parse", "HEAD")).text().trim();
			// The control: in the full clone the baseline is v1.0.0 (the pin is older), so --check fails on the merge.
			const full = await runCheck(repoRoot);
			expect(full.exitCode).toBe(1);
			await source("config", "uploadpack.allowFilter", "true");
			const git = fixtureGit(clone);
			// Only trees, the ref tips and the checkout's blobs come; the intermediate commit does not.
			await git("clone", "--quiet", "--filter=object:type=tree", `file://${repoRoot}`, ".");
			for (const revision of [merge, "v1.0.0", pin]) await git("cat-file", "blob", `${revision}:${FOO}`);
			await git("update-ref", "refs/clog", pin);
			await git("remote", "set-url", "origin", path.join(clone, "no-such-remote"));
			const absent = await fixtureGit(clone, { GIT_NO_LAZY_FETCH: "1" })("cat-file", "-e", intermediate).nothrow();
			expect(absent.exitCode).not.toBe(0);

			const partial = await runRelease(clone, "--check");

			expect(partial.stdout).not.toContain("already clean");
			expect(partial.exitCode).toBe(1);
			expect(partial.stderr).toContain("git describe");
		} finally {
			for (const directory of [repoRoot, clone]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	/**
	 * A merge whose first parent's history holds v1.0.0 (`- Late.` taken out of its released section) behind an
	 * intermediate commit, and whose second parent reaches v0.9.0 (`- Late.` in it); the head puts `- Late.` back. From
	 * v1.0.0 the plain run moves it to [Unreleased]; from v0.9.0 nothing changes. git describe that cannot read the
	 * intermediate commit prints "error: Could not read" and exits 0 with v0.9.0. Each commit is a day after the one
	 * before: describe walks by commit date, and commits made in one second can tie, so that even a full clone's
	 * describe gives v0.9.0.
	 */
	async function describeMergeRepo() {
		const plain = fooChangelog(["Fixed", ["- A."]]);
		const withLate = plain.replace("- Old.", "- Old.\n- Late.");
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-describe-"));
		let day = 0;
		const source = (...args: string[]) => {
			const date = `2025-02-${String(++day).padStart(2, "0")}T00:00:00Z`;
			return fixtureGit(repoRoot, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })(...args);
		};
		await source("init", "-q", "-b", "main");
		await Bun.write(path.join(repoRoot, FOO), withLate);
		await source("add", "-A");
		await source("commit", "-qm", "0.9.0");
		await source("tag", "v0.9.0");
		await source("branch", "side");
		await Bun.write(path.join(repoRoot, FOO), plain);
		await source("commit", "-qam", "1.0.0");
		await source("tag", "v1.0.0");
		await Bun.write(path.join(repoRoot, "README.md"), "readme\n");
		await source("add", "README.md");
		await source("commit", "-qm", "an intermediate commit");
		const intermediate = (await source("rev-parse", "HEAD")).text().trim();
		await source("checkout", "-q", "side");
		await Bun.write(path.join(repoRoot, "NOTES.md"), "notes\n");
		await source("add", "NOTES.md");
		await source("commit", "-qm", "a side commit");
		await source("checkout", "-q", "main");
		await source("merge", "-q", "--no-ff", "--no-edit", "side");
		await source("branch", "merged");
		await Bun.write(path.join(repoRoot, FOO), withLate);
		await source("commit", "-qam", "a late bullet in the released section");
		const head = (await source("rev-parse", "HEAD")).text().trim();
		return { repoRoot, intermediate, head };
	}

	it("--check and the verify in a clone that lacks a commit stop on describe's error, though describe exits 0 with an older tag (both reviewers' merge)", async () => {
		const { repoRoot, intermediate, head } = await describeMergeRepo();
		const damaged = await fs.mkdtemp(path.join(os.tmpdir(), "clog-damaged-"));
		try {
			// The control: in the full clone the baseline is v1.0.0, so --check and the verify fail on the head.
			expect((await runCheck(repoRoot)).exitCode).toBe(1);
			expect((await runVerifyAsIs(repoRoot, head, "--plain")).exitCode).toBe(1);
			// A copy with the intermediate commit's loose object taken out.
			await fs.cp(repoRoot, damaged, { recursive: true });
			const object = path.join(damaged, ".git", "objects", intermediate.slice(0, 2), intermediate.slice(2));
			expect(await Bun.file(object).exists()).toBe(true);
			await fs.rm(object);
			const describe = await fixtureGit(damaged)(
				"describe",
				"--tags",
				"--abbrev=0",
				"--match",
				"v*",
				head,
			).nothrow();
			expect(describe.exitCode).toBe(0);
			expect(describe.stderr.toString()).toContain("Could not read");

			const check = await runRelease(damaged, "--check");
			const verify = await runVerifyAsIs(damaged, head, "--plain");

			expect(check.stdout).not.toContain("already clean");
			expect(check.exitCode).toBe(1);
			expect(check.stderr).toContain("git describe");
			expect(verify.exitCode).toBe(1);
			expect(verify.stderr).toContain("git describe");
		} finally {
			for (const directory of [repoRoot, damaged]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it("--check in an object:type=tree partial clone that lacks a commit stops on describe's error, though describe exits 0 with an older tag (GPT's clone)", async () => {
		const { repoRoot, intermediate, head } = await describeMergeRepo();
		const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-partial-"));
		try {
			expect((await runCheck(repoRoot)).exitCode).toBe(1);
			await fixtureGit(repoRoot)("config", "uploadpack.allowFilter", "true");
			const git = fixtureGit(clone);
			// Trees, the ref tips (head, the merge, the side commit, the tags) and the checkout's blobs come; the
			// intermediate commit does not.
			await git("clone", "--quiet", "--filter=object:type=tree", `file://${repoRoot}`, ".");
			for (const branch of ["merged", "side"]) await git("branch", branch, `origin/${branch}`);
			for (const revision of [head, "v1.0.0", "v0.9.0"]) await git("cat-file", "blob", `${revision}:${FOO}`);
			await git("remote", "set-url", "origin", path.join(clone, "no-such-remote"));
			const absent = await fixtureGit(clone, { GIT_NO_LAZY_FETCH: "1" })("cat-file", "-e", intermediate).nothrow();
			expect(absent.exitCode).not.toBe(0);

			const check = await runRelease(clone, "--check");

			expect(check.stdout).not.toContain("already clean");
			expect(check.exitCode).toBe(1);
			expect(check.stderr).toContain("git describe");
		} finally {
			for (const directory of [repoRoot, clone]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it("reads git's messages in English whatever the caller's language: a translated git with no version tag still means no tag (GPT's probe)", async () => {
		const repoRoot = await changelogRepo(FOO, fooChangelog(["Fixed", ["- A."]]));
		const shims = await fs.mkdtemp(path.join(os.tmpdir(), "clog-shim-"));
		try {
			const git = fixtureGit(repoRoot);
			await git("tag", "-d", "v1.0.0");
			await git("update-ref", "refs/clog", "HEAD");
			// A git that speaks French, as gettext does, unless LC_ALL=C: describe's "No names found" and its error
			// prefix, translated. Not every machine's git carries French messages (this box's does, a CI image's may
			// not), so the shim makes the run a translated one everywhere.
			await Bun.write(
				path.join(shims, "git"),
				`#!/bin/sh\nfor a in "$@"; do [ "$a" = describe ] && d=1; done\nif [ -z "$d" ] || [ "\${LC_ALL-}" = C ]; then exec "${Bun.which("git")}" "$@"; fi\n"${Bun.which("git")}" "$@" 2>"${shims}/err"; rc=$?\nsed -e 's/^fatal: No names found, cannot describe anything\\./fatal : Aucun nom trouvé, impossible de décrire quoi que ce soit./' -e 's/^error: /erreur : /' "${shims}/err" >&2\nexit $rc\n`,
			);
			await fs.chmod(path.join(shims, "git"), 0o755);
			const env = { PATH: `${shims}:${process.env.PATH}`, LC_ALL: "en_US.UTF-8", LANGUAGE: "fr" };
			// The control: through the shim, describe answers in French.
			const french = await fixtureGit(repoRoot, env)("describe", "--tags").nothrow();
			expect(french.stderr.toString()).toContain("Aucun nom");

			const run = await runFixer(repoRoot, env, ["--check"]);

			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
		} finally {
			for (const directory of [repoRoot, shims]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	/**
	 * A linear history, each commit a day after the one before: v0.9.0 with `- Late.` in its released section, a filler
	 * commit, v1.0.0 without it, and a head that puts it back; the pin at v0.9.0. From v1.0.0 the plain run moves
	 * `- Late.` to [Unreleased]; from the pin nothing changes. Then a clone of depth 1 with the tags and the pin.
	 */
	async function shallowRepo(pin: boolean) {
		const plain = fooChangelog(["Fixed", ["- A."]]);
		const withLate = plain.replace("- Old.", "- Old.\n- Late.");
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-shallow-src-"));
		const shallow = await fs.mkdtemp(path.join(os.tmpdir(), "clog-shallow-"));
		let day = 0;
		const source = (...args: string[]) => {
			const date = `2025-03-${String(++day).padStart(2, "0")}T00:00:00Z`;
			return fixtureGit(repoRoot, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })(...args);
		};
		await source("init", "-q", "-b", "main");
		await Bun.write(path.join(repoRoot, FOO), withLate);
		await source("add", "-A");
		await source("commit", "-qm", "0.9.0");
		await source("tag", "v0.9.0");
		await Bun.write(path.join(repoRoot, "README.md"), "readme\n");
		await source("add", "README.md");
		await source("commit", "-qm", "a filler commit");
		await Bun.write(path.join(repoRoot, FOO), plain);
		await source("commit", "-qam", "1.0.0");
		await source("tag", "v1.0.0");
		await Bun.write(path.join(repoRoot, FOO), withLate);
		await source("commit", "-qam", "a late bullet in the released section");
		if (pin) await source("update-ref", "refs/clog", "v0.9.0");
		const git = fixtureGit(shallow);
		await git("clone", "--quiet", "--depth=1", `file://${repoRoot}`, ".");
		await git("fetch", "--quiet", "--tags", "origin");
		if (pin) await git("update-ref", "refs/clog", (await source("rev-parse", "v0.9.0")).text().trim());
		expect((await git("rev-parse", "--is-shallow-repository")).text().trim()).toBe("true");
		return { repoRoot, shallow };
	}

	it("refuses a shallow clone with the tags and the pin, on --check and on the verify: git describe stops at its boundary (both reviewers' case)", async () => {
		const { repoRoot, shallow } = await shallowRepo(true);
		try {
			// The control: the full clone's baseline is v1.0.0, so --check and the verify fail on the head.
			expect((await runCheck(repoRoot)).exitCode).toBe(1);
			expect((await runVerifyAsIs(repoRoot, "HEAD", "--plain")).exitCode).toBe(1);

			const check = await runRelease(shallow, "--check");
			const verify = await runVerifyAsIs(shallow, "HEAD", "--plain");

			for (const run of [check, verify]) {
				expect(run.exitCode).toBe(1);
				expect(run.stderr).toContain("is a shallow clone");
				expect(run.stderr).toContain("git fetch --unshallow");
			}
			expect(check.stdout).not.toContain("already clean");
		} finally {
			for (const directory of [repoRoot, shallow]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it("names a shallow clone with no pin too, rather than a bare `bad revision ''`", async () => {
		const { repoRoot, shallow } = await shallowRepo(false);
		try {
			const check = await runRelease(shallow, "--check");

			expect(check.exitCode).toBe(1);
			expect(check.stderr).toContain("is a shallow clone");
		} finally {
			for (const directory of [repoRoot, shallow]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it("reads the commits' own history in a clone whose info/grafts makes the head a root, on --check and on the verify (GPT's case)", async () => {
		const { repoRoot, shallow } = await shallowRepo(true);
		try {
			const git = fixtureGit(repoRoot);
			const head = (await git("rev-parse", "HEAD")).text().trim();
			await Bun.write(path.join(repoRoot, ".git", "info", "grafts"), `${head}\n`);
			// The control: git itself now walks no further than the head, and the clone is not shallow.
			expect((await git("rev-parse", "--is-shallow-repository")).text().trim()).toBe("false");
			const grafted = await git("describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD").nothrow();
			expect(grafted.stderr.toString()).toContain("No tags can describe");

			const check = await runRelease(repoRoot, "--check");
			const verify = await runVerifyAsIs(repoRoot, "HEAD", "--plain");

			// As the full history without the graft: v1.0.0 is the baseline, and `- Late.` moves to [Unreleased].
			expect(check.stdout).toContain("since v1.0.0");
			expect(check.exitCode).toBe(1);
			expect(verify.exitCode).toBe(1);
			expect(verify.stderr).toContain("is not the fixer's output");
		} finally {
			for (const directory of [repoRoot, shallow]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it("reads the commits' own history whatever a replace ref says, on --check and on the verify", async () => {
		const { repoRoot, shallow } = await shallowRepo(true);
		try {
			const git = fixtureGit(repoRoot);
			// A replacement that gives the head no parents, as the graft above does.
			await git("replace", "--graft", "HEAD");
			const replaced = await git("describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD").nothrow();
			expect(replaced.stderr.toString()).toContain("No tags can describe");

			const check = await runRelease(repoRoot, "--check");
			const verify = await runVerifyAsIs(repoRoot, "HEAD", "--plain");

			expect(check.stdout).toContain("since v1.0.0");
			expect(check.exitCode).toBe(1);
			expect(verify.exitCode).toBe(1);
			expect(verify.stderr).toContain("is not the fixer's output");
		} finally {
			for (const directory of [repoRoot, shallow]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	/**
	 * `bun scripts/release.ts <bump>` in `clone`, with bazel on PATH and `sd` (step 2's first working-tree write) only
	 * recording that it was called: the exit, stderr, and whether the release reached its first write.
	 */
	async function releasePatch(clone: string, bump = "patch") {
		const shims = await fs.mkdtemp(path.join(os.tmpdir(), "clog-shim-"));
		try {
			const steps = path.join(shims, "steps");
			await Bun.write(path.join(shims, "bazelisk"), "#!/bin/sh\nexit 0\n");
			await Bun.write(path.join(shims, "sd"), `#!/bin/sh\necho sd >> "${steps}"\nexit 1\n`);
			for (const tool of ["bazelisk", "sd"]) await fs.chmod(path.join(shims, tool), 0o755);
			const run = await $`${process.execPath} ${path.join(import.meta.dir, "release.ts")} ${bump}`
				.cwd(clone)
				.env({
					...process.env,
					PATH: `${shims}:${process.env.PATH}`,
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_SYSTEM: "/dev/null",
				})
				.quiet()
				.nothrow();
			return { exitCode: run.exitCode, stderr: run.stderr.toString(), wrote: await Bun.file(steps).exists() };
		} finally {
			await fs.rm(shims, { recursive: true, force: true });
		}
	}

	/** A repository at `origin` on main: v1.0.0 (foo's package.json and changelog), then `commits` more commits. */
	async function releaseOrigin(origin: string, commits: number) {
		const source = fixtureGit(origin);
		await source("init", "-q", "-b", "main");
		await Bun.write(path.join(origin, "packages/foo/package.json"), '{ "name": "foo", "version": "1.0.0" }\n');
		await Bun.write(path.join(origin, FOO), fooChangelog(["Fixed", ["- A."]]));
		await source("add", "-A");
		await source("commit", "-qm", "1.0.0");
		await source("tag", "v1.0.0");
		const ids: string[] = [(await source("rev-parse", "HEAD")).text().trim()];
		for (let index = 1; index <= commits; index++) {
			await Bun.write(path.join(origin, `note-${index}.md`), `note ${index}\n`);
			await source("add", "-A");
			await source("commit", "-qm", `note ${index}`);
			ids.push((await source("rev-parse", "HEAD")).text().trim());
		}
		return ids;
	}

	it("bun scripts/release.ts refuses a shallow checkout in its preflight, before it changes the working tree (GPT's case)", async () => {
		const origin = await fs.mkdtemp(path.join(os.tmpdir(), "clog-release-origin-"));
		const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-release-shallow-"));
		try {
			await releaseOrigin(origin, 1);
			await fixtureGit(origin)("tag", "v1.1.0");
			// A tagged depth-one checkout: describe still answers v1.1.0, so the old preflight passed it.
			await fixtureGit(clone)("clone", "--quiet", "--depth=1", `file://${origin}`, ".");

			const run = await releasePatch(clone);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain("is a shallow clone");
			expect(run.wrote).toBe(false);
			expect((await fixtureGit(clone)("status", "--porcelain")).text()).toBe("");
		} finally {
			for (const directory of [origin, clone]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	/**
	 * A copy of `releaseOrigin(origin, 2)` at `clone`, its objects loose, fetching from the origin; then the middle
	 * commit's object removed and a graft that makes the head's parent v1.0.0. Returns the missing commit.
	 */
	async function graftedClone(origin: string, clone: string): Promise<string> {
		const [tagged = "", missing = "", head = ""] = await releaseOrigin(origin, 2);
		await fs.cp(origin, clone, { recursive: true });
		const git = fixtureGit(clone);
		await git("remote", "add", "origin", `file://${origin}`);
		await git("fetch", "--quiet", "origin");
		const object = path.join(clone, ".git", "objects", missing.slice(0, 2), missing.slice(2));
		expect(await Bun.file(object).exists()).toBe(true);
		await fs.rm(object);
		await Bun.write(path.join(clone, ".git", "info", "grafts"), `${head} ${tagged}\n`);
		// The control: not shallow, and git's own describe, which reads the graft, still answers v1.0.0.
		expect((await git("rev-parse", "--is-shallow-repository")).text().trim()).toBe("false");
		expect((await git("describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD")).text().trim()).toBe("v1.0.0");
		return missing;
	}

	for (const bump of ["patch", "canary"]) {
		it(`bun scripts/release.ts ${bump} refuses, before it changes the working tree, a clone whose graft hides a missing parent (GPT's case)`, async () => {
			const origin = await fs.mkdtemp(path.join(os.tmpdir(), "clog-release-origin-"));
			const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-release-graft-"));
			try {
				const missing = await graftedClone(origin, clone);

				const run = await releasePatch(clone, bump);

				expect(run.exitCode).toBe(1);
				expect(run.stderr).toContain("git describe");
				expect(run.stderr).toContain(`Could not read ${missing}`);
				expect(run.wrote).toBe(false);
				expect((await fixtureGit(clone)("status", "--porcelain")).text()).toBe("");
			} finally {
				for (const directory of [origin, clone]) await fs.rm(directory, { recursive: true, force: true });
			}
		});

		it(`bun scripts/release.ts ${bump} names a history with no v* tag, before it changes the working tree`, async () => {
			const origin = await fs.mkdtemp(path.join(os.tmpdir(), "clog-release-origin-"));
			const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-release-untagged-"));
			try {
				await releaseOrigin(origin, 1);
				await fixtureGit(origin)("tag", "-d", "v1.0.0");
				await fixtureGit(clone)("clone", "--quiet", `file://${origin}`, ".");

				const run = await releasePatch(clone, bump);

				expect(run.exitCode).toBe(1);
				expect(run.stderr).toContain("no v* tag below HEAD in");
				expect(run.stderr).not.toContain("shallow");
				expect(run.wrote).toBe(false);
			} finally {
				for (const directory of [origin, clone]) await fs.rm(directory, { recursive: true, force: true });
			}
		});
	}

	it("bun scripts/release.ts canary in a shallow clone goes on when the tag lies inside the shallow history (the control)", async () => {
		const origin = await fs.mkdtemp(path.join(os.tmpdir(), "clog-release-origin-"));
		const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-release-shallow-"));
		try {
			await releaseOrigin(origin, 1);
			await fixtureGit(origin)("tag", "v1.1.0");
			await fixtureGit(clone)("clone", "--quiet", "--depth=1", `file://${origin}`, ".");

			const run = await releasePatch(clone, "canary");

			// Past the preflight: the release reaches step 2's first write, which the shim stops.
			expect(run.wrote).toBe(true);
		} finally {
			for (const directory of [origin, clone]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it("bun scripts/release.ts canary in a shallow clone whose tag lies below the boundary names the shallow history (Claude's case)", async () => {
		const origin = await fs.mkdtemp(path.join(os.tmpdir(), "clog-release-origin-"));
		const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-release-shallow-"));
		try {
			await releaseOrigin(origin, 1);
			await fixtureGit(clone)("clone", "--quiet", "--depth=1", `file://${origin}`, ".");

			const run = await releasePatch(clone, "canary");

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain("no v* tag below HEAD in the shallow history of");
			expect(run.stderr).toContain("git fetch --unshallow");
			expect(run.wrote).toBe(false);
		} finally {
			for (const directory of [origin, clone]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it("bun scripts/release.ts runs step 5 from the baseline commit its preflight read, though the tag is pruned in between (GPT's case)", async () => {
		const origin = await fs.mkdtemp(path.join(os.tmpdir(), "clog-release-origin-"));
		const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-release-pruned-"));
		const shims = await fs.mkdtemp(path.join(os.tmpdir(), "clog-shim-"));
		try {
			// A repository that carries the release scripts under test, so that steps 2-4 write only inside it.
			const scripts = ["scripts/release.ts", "scripts/fix-changelogs.ts", "scripts/gen-nix-bun.ts"];
			const utils = ["version.ts", "which.ts", "path.ts"].map(name => `packages/utils/src/${name}`);
			const root = path.join(import.meta.dir, "..");
			for (const file of [...scripts, ...utils]) await fs.cp(path.join(root, file), path.join(origin, file));
			await Bun.write(path.join(origin, "package.json"), '{ "name": "root", "private": true }\n');
			await Bun.write(path.join(origin, "bun.lock"), '{\n  "lockfileVersion": 1,\n  "workspaces": {}\n}\n');
			await Bun.write(path.join(origin, "Cargo.toml"), '[workspace.package]\nversion = "1.1.0"\n');
			await Bun.write(path.join(origin, "packages/foo/package.json"), '{ "name": "foo", "version": "1.1.0" }\n');
			// v1.0.0, then v1.1.0 adds `- Late.` to the released [1.0.0] section, then one more commit. From v1.1.0 the
			// CHANGELOG step changes nothing; from v1.0.0 it moves `- Late.` into the new release's section.
			const released = fooChangelog();
			const late = released.replace("- Old.", "- Old.\n- Late.");
			const source = fixtureGit(origin);
			await source("init", "-q", "-b", "main");
			await Bun.write(path.join(origin, FOO), released);
			await source("add", "-A");
			await source("commit", "-qm", "1.0.0");
			await source("tag", "v1.0.0");
			await Bun.write(path.join(origin, FOO), late);
			await source("commit", "-qam", "1.1.0");
			await source("tag", "v1.1.0");
			const tagged = (await source("rev-parse", "HEAD")).text().trim();
			await Bun.write(path.join(origin, "note.md"), "note\n");
			await source("add", "-A");
			await source("commit", "-qm", "a later commit");
			const git = fixtureGit(clone);
			await git("clone", "--quiet", `file://${origin}`, ".");
			// Step 2's `sd` prunes v1.1.0, as a concurrent `git fetch --prune --prune-tags` would; steps 3-4 do nothing;
			// step 6's `bun run check` stops the release.
			const steps = path.join(shims, "steps");
			const script = (body: string) => `#!/bin/sh\n${body}\n`;
			await Bun.write(path.join(shims, "bazelisk"), script("exit 0"));
			await Bun.write(path.join(shims, "cargo"), script("exit 0"));
			await Bun.write(path.join(shims, "bun2nix"), script("mkdir -p nix && printf '{ }\\n' > nix/bun.nix"));
			await Bun.write(path.join(shims, "sd"), script(`git tag -d v1.1.0 >/dev/null 2>&1; echo sd >> "${steps}"`));
			await Bun.write(
				path.join(shims, "bun"),
				script(`if [ "$1" = run ] && [ "$2" = check ]; then echo check >> "${steps}"; exit 1; fi\nexit 0`),
			);
			for (const tool of ["bazelisk", "cargo", "bun2nix", "sd", "bun"])
				await fs.chmod(path.join(shims, tool), 0o755);

			const run = await $`${process.execPath} ${path.join(clone, "scripts", "release.ts")} patch`
				.cwd(clone)
				.env({
					...process.env,
					PATH: `${shims}:${process.env.PATH}`,
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_SYSTEM: "/dev/null",
				})
				.quiet()
				.nothrow();

			// The release went through step 5 to step 6, and v1.1.0 was gone before step 5 read anything.
			expect((await Bun.file(steps).text()).split("\n")).toContain("check");
			expect((await git("tag", "-l", "v1.1.0").nothrow()).text().trim()).toBe("");
			// From v1.1.0's commit: the changelog is as it was (from v1.0.0 the step moves `- Late.` into [1.1.1]).
			expect(await Bun.file(path.join(clone, FOO)).text()).toBe(late);
			expect(run.stdout.toString()).toContain(`the CHANGELOG step's baseline: v1.1.0 (${tagged.slice(0, 12)})`);
		} finally {
			for (const directory of [origin, clone, shims]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	/**
	 * Commits c0 (v1.0.0), c1, c2 (v1.1.0) and c3 (HEAD), a branch named v1.1.0 at c1 (a bare `v1.1.0` resolves to
	 * it once the tag is gone), and, when `clog`, refs/clog at c3 (newer than the tag, so it is the baseline).
	 */
	async function refRaceRepo(clog: boolean) {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-ref-race-"));
		const git = fixtureGit(repoRoot);
		await git("init", "-q", "-b", "main");
		const ids: string[] = [];
		for (let index = 0; index <= 3; index++) {
			await Bun.write(path.join(repoRoot, `note-${index}.md`), `note ${index}\n`);
			await git("add", "-A");
			await git("commit", "-qm", `c${index}`);
			ids.push((await git("rev-parse", "HEAD")).text().trim());
			if (index === 0) await git("tag", "v1.0.0");
			if (index === 2) await git("tag", "v1.1.0");
		}
		const [, c1 = "", c2 = "", c3 = ""] = ids;
		await git("branch", "v1.1.0", c1);
		if (clog) await git("update-ref", "refs/clog", c3);
		return { repoRoot, c1, c2, c3 };
	}

	/**
	 * Runs `run` with a `git` on PATH that, right after the first call in `repoRoot` whose arguments hold `trigger`,
	 * runs `mutation` in the repository: a ref changing in the middle of a read. Returns the value or the error message.
	 */
	async function withGitShim<T>(repoRoot: string, trigger: string, mutation: string, run: () => Promise<T>) {
		const shims = await fs.mkdtemp(path.join(os.tmpdir(), "clog-shim-"));
		const savedPath = process.env.PATH;
		try {
			const realGit = Bun.which("git");
			const done = path.join(shims, "done");
			await Bun.write(
				path.join(shims, "git"),
				`#!/bin/sh\nhit=\nfor a in "$@"; do [ "$a" = "${trigger}" ] && hit=1; done\nif [ -z "$hit" ] || [ -e "${done}" ]; then exec "${realGit}" "$@"; fi\n"${realGit}" "$@"\nrc=$?\n: > "${done}"\n(cd "${repoRoot}" && ${mutation}) >/dev/null 2>&1\nexit $rc\n`,
			);
			await fs.chmod(path.join(shims, "git"), 0o755);
			process.env.PATH = `${shims}:${savedPath}`;
			const result = await run().then(
				value => ({ value, error: undefined }),
				(error: unknown) => ({ value: undefined, error: error instanceof Error ? error.message : String(error) }),
			);
			return { ...result, triggered: await Bun.file(done).exists() };
		} finally {
			process.env.PATH = savedPath;
			await fs.rm(shims, { recursive: true, force: true });
		}
	}

	/** `releaseBaseline` (non-canary) in `repoRoot`, under {@link withGitShim}. */
	async function releaseBaselineWith(repoRoot: string, trigger: string, mutation: string) {
		return withGitShim(repoRoot, trigger, mutation, () => releaseBaseline(repoRoot, { canary: false }));
	}

	it("releaseBaseline takes the tag describe names as refs/tags/<name> (the control: nothing moves)", async () => {
		const { repoRoot, c2 } = await refRaceRepo(false);
		try {
			const run = await releaseBaselineWith(repoRoot, "describe", ":");

			expect(run.triggered).toBe(true);
			expect(run.error).toBeUndefined();
			expect(run.value?.versionTag).toBe("v1.1.0");
			expect((run.value as { baseline?: unknown } | undefined)?.baseline).toEqual({ name: "v1.1.0", commit: c2 });
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("releaseBaseline stops when the tag describe named is pruned before it is resolved, not taking a same-named branch (GPT's case)", async () => {
		const { repoRoot } = await refRaceRepo(false);
		try {
			const run = await releaseBaselineWith(repoRoot, "describe", `"${Bun.which("git")}" tag -d v1.1.0`);

			expect(run.triggered).toBe(true);
			expect(run.value).toBeUndefined();
			expect(run.error).toContain("git describe named v1.1.0, but refs/tags/v1.1.0 names no commit now");
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("releaseBaseline takes refs/clog as the commit its ancestry check read (the control: nothing moves)", async () => {
		const { repoRoot, c3 } = await refRaceRepo(true);
		try {
			const run = await releaseBaselineWith(repoRoot, "merge-base", ":");

			expect(run.triggered).toBe(true);
			expect(run.error).toBeUndefined();
			expect((run.value as { baseline?: unknown } | undefined)?.baseline).toEqual({ name: "refs/clog", commit: c3 });
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("releaseBaseline stops when refs/clog moves after its ancestry check, not taking the commit it moved to (GPT's case)", async () => {
		const { repoRoot, c1, c3 } = await refRaceRepo(true);
		try {
			const run = await releaseBaselineWith(
				repoRoot,
				"merge-base",
				`"${Bun.which("git")}" update-ref refs/clog ${c1}`,
			);

			expect(run.triggered).toBe(true);
			expect(run.value).toBeUndefined();
			expect(run.error).toContain(`refs/clog was ${c3}, then ${c1}`);
			expect(run.error).toContain("a ref changed while the release read its CHANGELOG baseline");
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("releaseBaseline returns the commit it checked, not what the tag's name answers when refs/<name> also exists (pins the ID return)", async () => {
		const { repoRoot, c1, c2 } = await refRaceRepo(false);
		try {
			// A bare `v1.1.0` now answers refs/v1.1.0 (c1) before refs/tags/v1.1.0 (c2).
			await fixtureGit(repoRoot)("update-ref", "refs/v1.1.0", c1);

			const history = await releaseBaseline(repoRoot, { canary: false });

			expect(history).toEqual({ kind: "release", versionTag: "v1.1.0", baseline: { name: "v1.1.0", commit: c2 } });
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("releaseBaseline takes refs/clog's commit when refs/clog names an annotated tag", async () => {
		const { repoRoot, c3 } = await refRaceRepo(true);
		try {
			const git = fixtureGit(repoRoot);
			await git("tag", "-a", "clog-object", "-m", "a tag object", c3);
			const tagObject = (await git("rev-parse", "refs/tags/clog-object")).text().trim();
			expect(tagObject).not.toBe(c3);
			await git("update-ref", "refs/clog", tagObject);

			const history = await releaseBaseline(repoRoot, { canary: false });

			expect(history).toEqual({
				kind: "release",
				versionTag: "v1.1.0",
				baseline: { name: "refs/clog", commit: c3 },
			});
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	/**
	 * v1.0.0 (c0) with FOO's released [1.0.0] section, c1 with the same changelog, v1.1.0 (c2) with `- Late.` added to
	 * that section, and HEAD (c3) as v1.1.0 left it: from v1.1.0's commit the plain run changes nothing; from c1 it
	 * promotes `- Late.`. Options: refs/clog at c2 (GPT's probe), refs/v1.1.0 at c1 (a bare `v1.1.0` then answers c1).
	 */
	async function plainBaselineRepo(options: { clog: boolean; refV: boolean }) {
		const released = fooChangelog();
		const late = released.replace("- Old.", "- Old.\n- Late.");
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "clog-plain-baseline-"));
		const git = fixtureGit(repoRoot);
		await git("init", "-q", "-b", "main");
		const ids: string[] = [];
		for (const [index, text] of [released, released, late, late].entries()) {
			await Bun.write(path.join(repoRoot, FOO), text);
			await Bun.write(path.join(repoRoot, `note-${index}.md`), `note ${index}\n`);
			await git("add", "-A");
			await git("commit", "-qm", `c${index}`);
			ids.push((await git("rev-parse", "HEAD")).text().trim());
			if (index === 0) await git("tag", "v1.0.0");
			if (index === 2) await git("tag", "v1.1.0");
		}
		const [, c1 = "", c2 = ""] = ids;
		if (options.clog) await git("update-ref", "refs/clog", c2);
		if (options.refV) await git("update-ref", "refs/v1.1.0", c1);
		return { repoRoot, c1, c2 };
	}

	for (const refV of [false, true]) {
		it(`the plain run diffs from the commit its baseline choice checked${refV ? ", though refs/v1.1.0 names an older commit (GPT's probe)" : " (the control)"}`, async () => {
			const { repoRoot } = await plainBaselineRepo({ clog: true, refV });
			try {
				const result = await runChangelogFixer({ repoRoot, write: false });

				expect(result.since).toBe("v1.1.0");
				expect(result.changedFiles).toEqual([]);
			} finally {
				await fs.rm(repoRoot, { recursive: true, force: true });
			}
		});
	}

	it("the plain run reads the exact ref refs/tags/<name>, not a branch named refs/tags/<name> once the tag is gone", async () => {
		const { repoRoot, c1 } = await plainBaselineRepo({ clog: false, refV: false });
		try {
			const git = `"${Bun.which("git")}"`;
			const run = await withGitShim(
				repoRoot,
				"describe",
				`${git} tag -d v1.1.0 && ${git} update-ref refs/heads/refs/tags/v1.1.0 ${c1}`,
				() => runChangelogFixer({ repoRoot, write: false }),
			);

			expect(run.triggered).toBe(true);
			expect(run.value).toBeUndefined();
			expect(run.error).toContain("git describe named v1.1.0, but refs/tags/v1.1.0 names no commit now");
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	/**
	 * GPT's probe as both reviewers built it: refs/clog holds an ID with no object behind it (written to the ref file,
	 * since `update-ref` refuses it). A missing ref is absent; this ref is present and unreadable, so every reader of
	 * the baseline stops naming refs/clog instead of taking the version tag alone. The control: a real refs/clog.
	 */
	for (const damaged of [false, true]) {
		it(`a refs/clog whose object is missing stops the plain run and releaseBaseline${damaged ? "" : " (the control: refs/clog at a commit)"}`, async () => {
			const { repoRoot, c2 } = await plainBaselineRepo({ clog: true, refV: false });
			try {
				if (damaged) await Bun.write(path.join(repoRoot, ".git", "refs", "clog"), `${"1".repeat(40)}\n`);
				const plain = await runChangelogFixer({ repoRoot, write: false }).then(
					value => ({ value, error: undefined }),
					(error: unknown) => ({
						value: undefined,
						error: error instanceof Error ? error.message : String(error),
					}),
				);
				const release = await releaseBaseline(repoRoot, { canary: false }).then(
					value => ({ value, error: undefined }),
					(error: unknown) => ({
						value: undefined,
						error: error instanceof Error ? error.message : String(error),
					}),
				);

				if (damaged) {
					for (const run of [plain, release]) {
						expect(run.value).toBeUndefined();
						expect(run.error).toContain(
							`refs/clog cannot be read: git show-ref --verify --hash refs/clog exited`,
						);
						expect(run.error).toContain("bad ref refs/clog");
					}
				} else {
					expect(plain.error).toBeUndefined();
					expect(plain.value?.since).toBe("v1.1.0");
					expect(release.error).toBeUndefined();
					expect(release.value).toEqual({
						kind: "release",
						versionTag: "v1.1.0",
						baseline: { name: "v1.1.0", commit: c2 },
					});
				}
			} finally {
				await fs.rm(repoRoot, { recursive: true, force: true });
			}
		});
	}

	it("passes a clone whose commit-graph is broken but whose commits are all there (GPT's case), beside the missing-commit rows that fail", async () => {
		const repoRoot = await changelogRepo(FOO, fooChangelog(["Fixed", ["- A."]]));
		try {
			const git = fixtureGit(repoRoot);
			await Bun.write(path.join(repoRoot, "README.md"), "readme\n");
			await git("add", "README.md");
			await git("commit", "-qm", "a later commit");
			expect((await runCheck(repoRoot)).exitCode).toBe(0);
			await git("commit-graph", "write", "--reachable");
			const graph = path.join(repoRoot, ".git", "objects", "info", "commit-graph");
			await fs.chmod(graph, 0o644);
			await Bun.write(graph, "CGPH");
			// The control: git reads the broken cache, says so on an `error:` line, and still finds the tag.
			const describe = await git("describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD").nothrow();
			expect(describe.stderr.toString()).toContain("error: commit-graph file is too small");
			expect(describe.stdout.toString().trim()).toBe("v1.0.0");

			const check = await runCheck(repoRoot);

			expect(check.stdout).toContain("already clean since v1.0.0");
			expect(check.exitCode).toBe(0);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("--recover reads a tag's changelog, also in a partial clone (Claude's case)", () => {
	it("--recover --check drops the released duplicate whether the clone holds the tag's blob or fetches it", async () => {
		const tagged =
			"# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2025-01-01\n\n### Fixed\n\n- Old.\n- Released fix.\n";
		const head =
			"# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- Released fix.\n\n## [1.0.0] - 2025-01-01\n\n### Fixed\n\n- Old.\n";
		const repoRoot = await changelogRepo(FOO, tagged);
		const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-partial-"));
		try {
			const source = fixtureGit(repoRoot);
			await Bun.write(path.join(repoRoot, FOO), head);
			await source("commit", "-qam", "the released bullet copied back into [Unreleased]");
			await source("config", "uploadpack.allowFilter", "true");
			const full = await runRelease(repoRoot, "--recover", "--check");
			expect(full.exitCode).toBe(1);
			expect(full.stdout).toContain("1 dropped released duplicate(s)");
			// The checkout fetches HEAD's blob; v1.0.0's stays out of the clone until a read fetches it.
			await fixtureGit(clone)("clone", "--quiet", "--filter=blob:none", `file://${repoRoot}`, ".");

			const partial = await runRelease(clone, "--recover", "--check");

			expect(partial.stdout).toContain("1 dropped released duplicate(s)");
			expect(partial.exitCode).toBe(1);
		} finally {
			for (const directory of [repoRoot, clone]) await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it("--recover --check reads a version tag of a tree as a release snapshot (GPT's tree tag)", async () => {
		const tagged =
			"# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2025-01-01\n\n### Fixed\n\n- Old.\n- Released fix.\n";
		const head =
			"# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- Released fix.\n\n## [1.0.0] - 2025-01-01\n\n### Fixed\n\n- Old.\n";
		const repoRoot = await changelogRepo(FOO, tagged);
		try {
			const git = fixtureGit(repoRoot);
			await git("tag", "-d", "v1.0.0");
			await git("tag", "-a", "v1.0.0", "-m", "1.0.0, a tree", "HEAD^{tree}");
			await Bun.write(path.join(repoRoot, FOO), head);
			await git("commit", "-qam", "the released bullet copied back into [Unreleased]");

			const run = await runRelease(repoRoot, "--recover", "--check");

			expect(run.stdout).toContain("1 dropped released duplicate(s)");
			expect(run.exitCode).toBe(1);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("--recover --check in a clone that lacks the tag's tree stops on the failed read, not \"already clean\" (GPT's tree:0 case)", async () => {
		const tagged =
			"# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2025-01-01\n\n### Fixed\n\n- Old.\n- Released fix.\n";
		const head =
			"# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- Released fix.\n\n## [1.0.0] - 2025-01-01\n\n### Fixed\n\n- Old.\n";
		const repoRoot = await changelogRepo(FOO, tagged);
		const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-partial-"));
		try {
			const source = fixtureGit(repoRoot);
			await Bun.write(path.join(repoRoot, FOO), head);
			await source("commit", "-qam", "the released bullet copied back into [Unreleased]");
			await source("config", "uploadpack.allowFilter", "true");
			const git = fixtureGit(clone);
			// The checkout fetches HEAD's trees; v1.0.0's tree stays out, and the promisor remote is then gone.
			await git("clone", "--quiet", "--filter=tree:0", `file://${repoRoot}`, ".");
			await git("remote", "set-url", "origin", path.join(clone, "no-such-remote"));

			const partial = await runRelease(clone, "--recover", "--check");

			expect(partial.stdout).not.toContain("already clean");
			expect(partial.exitCode).toBe(1);
			expect(partial.stderr).toContain("git ls-tree");
		} finally {
			for (const directory of [repoRoot, clone]) await fs.rm(directory, { recursive: true, force: true });
		}
	});
});

describe("the fixer reads a commit's changelogs as it reads the working tree's", () => {
	type Run = (options: { repoRoot: string; commit?: string }) => Promise<{ output: ReadonlyMap<string, string> }>;
	const plain: Run = options => runChangelogFixer(options);
	/** Each fixture: a repository at a clean checkout, and the run whose output both sources must give. */
	const fixtures: [name: string, make: () => Promise<{ repoRoot: string; run: Run }>][] = [
		[
			"the plain run promoting a bullet added to a released section, in a path git quotes",
			async () => {
				const repoRoot = await changelogRepo(CAFE, fooChangelog());
				await Bun.write(path.join(repoRoot, CAFE), fooChangelog().replace("- Old.", "- Old.\n- Late."));
				await fixtureGit(repoRoot)("commit", "-qam", "a late bullet in the released section");
				return { repoRoot, run: plain };
			},
		],
		[
			"the plain run's collapse behind a link to HEAD",
			async () => ({ repoRoot: await changelogRepo(FOO, seventyKilobyteReleases(4)), run: plain }),
		],
		[
			"the plain run on a changelog that starts with a UTF-8 byte-order mark",
			async () => ({ repoRoot: await changelogRepo(FOO, MARKED_FOO), run: plain }),
		],
		[
			"the plain run keeping coding-agent's four newest releases",
			async () => ({
				repoRoot: await changelogRepo("packages/coding-agent/CHANGELOG.md", seventyKilobyteReleases(6)),
				run: plain,
			}),
		],
		[
			"--release",
			async () => {
				const { repoRoot, released } = await releaseRepo(CANDIDATE);
				return {
					repoRoot,
					run: options =>
						runChangelogFixer({ ...options, release: { version: RELEASE_VERSION, commit: released } }),
				};
			},
		],
		[
			"--release of a moved changelog",
			async () => {
				const { repoRoot, released } = await changelogGoneRepo(true);
				const renames = [{ from: FOO, to: FOO2 }];
				return {
					repoRoot,
					run: options =>
						runChangelogFixer({ ...options, release: { version: RELEASE_VERSION, commit: released, renames } }),
				};
			},
		],
		[
			"the backfill",
			async () => ({ repoRoot: await backfillRepo(), run: options => runSamiSectionBackfill(options) }),
		],
		[
			"the collapse after the backfill's commit",
			async () => {
				const repoRoot = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
				expect((await runRelease(repoRoot, "--backfill-sami-sections")).exitCode).toBe(0);
				await fixtureGit(repoRoot)("commit", "-qam", "backfill");
				return {
					repoRoot,
					run: options => runChangelogFixer({ ...options, maxBytes: 400, archiveRepo: FORK_REPO }),
				};
			},
		],
	];
	for (const [name, make] of fixtures) {
		it(`${name}: the commit gives the bytes the working-tree run writes`, async () => {
			const { repoRoot, run } = await make();
			try {
				const git = fixtureGit(repoRoot);
				const fromCommit = await run({ repoRoot, commit: (await git("rev-parse", "HEAD")).text().trim() });
				const fromTree = await run({ repoRoot });
				const written = new Map<string, string>();
				for (const changelogPath of fromTree.output.keys()) {
					// The bytes as written, decoded with a byte-order mark kept (`Bun.file().text()` drops one).
					const bytes = Buffer.from(await Bun.file(path.join(repoRoot, changelogPath)).arrayBuffer());
					written.set(changelogPath, bytes.toString("utf8"));
				}
				// The run changed a file, so the sources agree on a change, not on nothing.
				expect((await git("status", "--porcelain")).text()).not.toBe("");
				expect(fromTree.output).toEqual(written);
				expect(fromCommit.output).toEqual(written);
			} finally {
				await fs.rm(repoRoot, { recursive: true, force: true });
			}
		});
	}
});

describe("a standalone paragraph is not a bullet's text", () => {
	it("parseItems ends a bullet at an unindented line after a blank line; an indented or lazy line continues it", () => {
		const lines = [
			"- A.",
			"",
			"Between.",
			"",
			"- B.",
			"lazy line of B.",
			"",
			"  indented paragraph of B.",
			"",
			"After.",
		];

		const items = parseItems(lines.map((text, index) => ({ text, lineNumber: index + 1 })));

		expect(items.map(item => item.lines)).toEqual([
			["- A."],
			["- B.", "lazy line of B.", "", "  indented paragraph of B."],
		]);
		expect(items.map(item => [item.startLine, item.endLine])).toEqual([
			[1, 1],
			[5, 8],
		]);
	});

	it("--release moves the bullets and leaves a paragraph between them and one after the last in [Unreleased]", async () => {
		const released = ["- A.", "", "Between.", "", "- B.", "", "After."];
		const { repoRoot, released: commit } = await releaseRepo(
			{ foo: fooChangelog(["Fixed", ["- Newer.", ...released]]), bar: barChangelog("- C.") },
			{ foo: fooChangelog(["Fixed", released]), bar: barChangelog("- C.") },
		);
		try {
			const merge = (await fixtureGit(repoRoot)("rev-parse", "HEAD")).text().trim();
			const release = ["--release", RELEASE_VERSION, "--released-at", commit];
			const run = await runRelease(repoRoot, ...release);
			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();
			const section = `## [${RELEASE_TITLE}] - 2026-01-06\n\n### Fixed\n\n- A.\n- B.\n`;
			expect(foo).toContain(`## [Unreleased]\n\n### Fixed\n\n- Newer.\n\nBetween.\n\nAfter.\n\n${section}`);
			const control = await runVerify(repoRoot, merge, ...release);
			expect(control.stderr).toBe("");
			expect(control.exitCode).toBe(0);

			// What 2cb5279d's --release wrote: each paragraph moved with the bullet above it.
			await Bun.write(
				path.join(repoRoot, FOO),
				foo
					.replace("- Newer.\n\nBetween.\n\nAfter.\n", "- Newer.\n")
					.replace(section, section.replace("- A.\n- B.\n", "- A.\n\nBetween.\n\n- B.\n\nAfter.\n")),
			);
			const moved = await runVerify(repoRoot, merge, ...release);
			expect(moved.exitCode).toBe(1);
			expect(moved.stderr).toContain(REPRODUCED);
			for (const line of ["Between.", "After."]) {
				expect(moved.stderr).toContain(notABullet(RELEASE_TITLE, line));
				expect(moved.stderr).toContain(
					`${FOO}: [Unreleased] holds "${line}" under ### Fixed, a line that is not a bullet, 0 time(s); the merge's [Unreleased] holds it 1 time(s)`,
				);
			}
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("the backfill places the bullet and leaves the paragraph after it in [Unreleased]", async () => {
		const carried = ["### Fixed", "", "- A.", "", "Note after A."];
		const repoRoot = await taggedChangelogRepo(FOO, [
			[samiChangelog(), "v1.0.0", "v1.0.0-sami.20260101-000000"],
			[samiChangelog(...carried), "v1.0.0-sami.20260102-010000"],
			[samiChangelog("### Fixed", "", "- Newer.", "- A.", "", "Note after A.")],
		]);
		try {
			const verify = await backfillOnly(repoRoot);
			const foo = await Bun.file(path.join(repoRoot, FOO)).text();
			const section = "## [1.0.0-sami.20260102-010000] - 2026-01-02\n\n### Fixed\n\n- A.\n";
			expect(foo).toContain(`## [Unreleased]\n\n### Fixed\n\n- Newer.\n\nNote after A.\n\n${section}`);
			const control = await runVerify(repoRoot, ...verify);
			expect(control.stderr).toBe("");
			expect(control.exitCode).toBe(0);

			await Bun.write(
				path.join(repoRoot, FOO),
				foo.replace("- Newer.\n\nNote after A.\n", "- Newer.\n").replace(section, `${section}\nNote after A.\n`),
			);
			const moved = await runVerify(repoRoot, ...verify);
			expect(moved.exitCode).toBe(1);
			expect(moved.stderr).toContain(REPRODUCED);
			expect(moved.stderr).toContain(notABullet("1.0.0-sami.20260102-010000", "Note after A."));
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("--verify-compose reads the step's inputs as the step read them", () => {
	it("takes a remote whose URL is relative to the clone", async () => {
		const remote = await backfillRepo();
		const clone = await fs.mkdtemp(path.join(os.tmpdir(), "clog-clone-"));
		try {
			const git = fixtureGit(clone);
			await git("clone", "--quiet", remote, ".");
			await git("remote", "set-url", "origin", path.relative(clone, remote));
			const merge = (await git("rev-parse", "HEAD")).text().trim();
			const step = ["--backfill-sami-sections", "--tags-remote", "origin"];
			const backfill = await runRelease(clone, ...step);
			expect(backfill.stderr).toBe("");
			expect(backfill.exitCode).toBe(0);

			const run = await runVerify(clone, merge, ...step);

			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
		} finally {
			await fs.rm(remote, { recursive: true, force: true });
			await fs.rm(clone, { recursive: true, force: true });
		}
	});

	it("takes a --released-at that names the commit relative to HEAD", async () => {
		const { repoRoot, released } = await releaseRepo(CANDIDATE);
		const git = fixtureGit(repoRoot);
		try {
			const merge = (await git("rev-parse", "HEAD")).text().trim();
			expect((await git("rev-parse", "HEAD~1")).text().trim()).toBe(released);
			expect((await runRelease(repoRoot, "--release", RELEASE_VERSION, "--released-at", "HEAD~1")).exitCode).toBe(0);
			await git("commit", "-am", "release");

			const run = await runVerifyAsIs(repoRoot, merge, "--release", RELEASE_VERSION, "--released-at", "HEAD~2");

			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

/**
 * backfillCompose's composed repository (with `tool.sh` committed at the merge), made once for a describe block: each
 * test starts from the composed commit, clean, and runs one verify, so no test nears bun's 5 s timeout.
 */
function composedFixture() {
	const fixture = { repoRoot: "", composed: "", verify: [] as string[], git: fixtureGit("") };
	beforeAll(async () => {
		fixture.repoRoot = await backfillRepo(COMPOSED.replace("- Old.", `- Old. ${"x".repeat(400)}`));
		fixture.git = fixtureGit(fixture.repoRoot);
		await Bun.write(path.join(fixture.repoRoot, "tool.sh"), "echo tool\n");
		await fixture.git("add", "tool.sh");
		await fixture.git("commit", "-m", "tool");
		fixture.verify = await backfillCompose(fixture.repoRoot);
		fixture.composed = (await fixture.git("rev-parse", "HEAD")).text().trim();
	});
	beforeEach(async () => {
		await fixture.git("reset", "--quiet", "--hard", fixture.composed);
		await fixture.git("clean", "--quiet", "-fdx", "--", "packages");
	});
	afterAll(async () => {
		await fs.rm(fixture.repoRoot, { recursive: true, force: true });
	});
	return fixture;
}

describe("--verify-compose compares each changelog's mode and type", () => {
	const fixture = composedFixture();
	const verify = () => runVerifyAsIs(fixture.repoRoot, ...(fixture.verify as [string, ...string[]]));

	it("passes the composed commit", async () => {
		const control = await verify();
		expect(control.stderr).toBe("");
		expect(control.exitCode).toBe(0);
	});

	it("refuses a changelog made executable", async () => {
		await fs.chmod(path.join(fixture.repoRoot, FOO), 0o755);
		await fixture.git("commit", "-am", "FOO executable");
		const executable = await verify();
		expect(executable.exitCode).toBe(1);
		expect(executable.stderr).toContain(
			`${FOO}: mode 100644 at the merge, 100755 in the commit checked; the step changes no file's mode`,
		);
		expect(executable.stderr).toContain(
			`${FOO}: a 100755 blob in the commit checked, not the regular file (100644 blob) the fixer writes`,
		);
	});

	it("refuses a changelog made a symlink whose target is its own bytes, so its blob is the same (GPT's case)", async () => {
		const blob = (await fixture.git("rev-parse", `HEAD:${FOO}`)).text().trim();
		await fixture.git("update-index", "--cacheinfo", `120000,${blob},${FOO}`);
		await fixture.git("commit", "-m", "FOO a symlink");
		await fixture.git("reset", "--quiet", "--hard");
		const symlink = await verify();
		expect(symlink.exitCode).toBe(1);
		expect(symlink.stderr).toContain(
			`${FOO}: mode 100644 at the merge, 120000 in the commit checked; the step changes no file's mode`,
		);
		expect(symlink.stderr).toContain(
			`${FOO}: a 120000 blob in the commit checked, not the regular file (100644 blob) the fixer writes`,
		);
	});

	it("refuses another file's mode change", async () => {
		await fs.chmod(path.join(fixture.repoRoot, "tool.sh"), 0o755);
		await fixture.git("commit", "-am", "tool.sh executable");
		const other = await verify();
		expect(other.exitCode).toBe(1);
		expect(other.stderr).toContain(
			"tool.sh: mode 100644 at the merge, 100755 in the commit checked; the step changes no file's mode",
		);
	});
});

describe("--verify-compose names a changelog the merge already has as another mode", () => {
	it("says to fix the merge's mode in a commit of its own, not that the fixer writes 100644", async () => {
		const repoRoot = await changelogRepo(FOO, fooChangelog(["Fixed", ["- A."]]));
		const git = fixtureGit(repoRoot);
		try {
			await fs.chmod(path.join(repoRoot, FOO), 0o755);
			await git("commit", "-am", "FOO executable at the merge");
			const run = await runVerify(repoRoot, "HEAD", "--plain");
			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				`${FOO}: a 100755 blob at the merge and in the commit checked; the compose takes a package CHANGELOG.md only as a 100644 regular file: make it one in a commit of its own (for 100755: git update-index --chmod=-x -- ${FOO}), and take that commit as the merge`,
			);
			expect(run.stderr).not.toContain("the regular file (100644 blob) the fixer writes");
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("--verify-compose shows what git config would hide", () => {
	const fixture = composedFixture();
	const verify = (env: Record<string, string> = {}) =>
		runFixer(fixture.repoRoot, { OMP_REPO: FORK_REPO, ...env }, ["--verify-compose", ...fixture.verify]);
	/** A config file holding `key = value`, for GIT_CONFIG_GLOBAL or GIT_CONFIG_SYSTEM. */
	const configFile = async (key: string, value: string) => {
		const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "clog-config-")), "config");
		await fixtureGit(fixture.repoRoot)("config", "--file", file, key, value);
		return file;
	};
	const cases: [name: string, setUp: () => Promise<{ env?: Record<string, string>; repo?: [string, string] }>][] = [
		["the repository's diff.ignoreSubmodules=all", async () => ({ repo: ["diff.ignoreSubmodules", "all"] })],
		[
			"the repository's submodule.<name>.ignore=all",
			async () => ({ repo: ["submodule.new-submodule.ignore", "all"] }),
		],
		[
			"the global diff.ignoreSubmodules=all",
			async () => ({ env: { GIT_CONFIG_GLOBAL: await configFile("diff.ignoreSubmodules", "all") } }),
		],
		[
			// The test preload sets GIT_CONFIG_NOSYSTEM=1 for every test process; a release owner's shell does not.
			"the system diff.ignoreSubmodules=all",
			async () => ({
				env: { GIT_CONFIG_NOSYSTEM: "0", GIT_CONFIG_SYSTEM: await configFile("diff.ignoreSubmodules", "all") },
			}),
		],
		[
			"GIT_CONFIG_COUNT's diff.ignoreSubmodules=all",
			async () => ({
				env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "diff.ignoreSubmodules", GIT_CONFIG_VALUE_0: "all" },
			}),
		],
		[
			"GIT_CONFIG_PARAMETERS' diff.ignoreSubmodules=all",
			async () => ({ env: { GIT_CONFIG_PARAMETERS: "'diff.ignoreSubmodules'='all'" } }),
		],
		["the repository's status.showUntrackedFiles=no", async () => ({ repo: ["status.showUntrackedFiles", "no"] })],
		["the repository's core.fileMode=false", async () => ({ repo: ["core.fileMode", "false"] })],
		["the repository's core.ignoreCase=true", async () => ({ repo: ["core.ignoreCase", "true"] })],
		["the repository's core.autocrlf=true", async () => ({ repo: ["core.autocrlf", "true"] })],
		["the repository's diff.renames=true", async () => ({ repo: ["diff.renames", "true"] })],
	];
	for (const [name, setUp] of cases) {
		it(`refuses an added gitlink with ${name}`, async () => {
			// As `git submodule add` makes it: the gitlink and its .gitmodules entry, which names it for submodule.<name>.*.
			const head = (await fixture.git("rev-parse", "HEAD")).text().trim();
			await fixture.git("update-index", "--add", "--cacheinfo", `160000,${head},new-submodule`);
			await Bun.write(
				path.join(fixture.repoRoot, ".gitmodules"),
				'[submodule "new-submodule"]\n\tpath = new-submodule\n\turl = ./new-submodule\n',
			);
			await fixture.git("add", ".gitmodules");
			await fixture.git("commit", "-m", "a gitlink");
			const { env, repo } = await setUp();
			if (repo) await fixture.git("config", ...repo);
			try {
				const run = await verify(env);
				expect(run.stderr).toContain("new-submodule: changed, and is not a package CHANGELOG.md");
				expect(run.exitCode).toBe(1);
			} finally {
				if (repo) await fixture.git("config", "--unset", repo[0]);
				for (const file of [env?.GIT_CONFIG_GLOBAL, env?.GIT_CONFIG_SYSTEM]) {
					if (file) await fs.rm(path.dirname(file), { recursive: true, force: true });
				}
			}
		});
	}

	it("reads the commit's own objects, not a replacement (refs/replace) that shows the clean compose", async () => {
		await Bun.write(path.join(fixture.repoRoot, "tool.sh"), "echo changed\n");
		await fixture.git("commit", "-am", "tool.sh changed");
		const changed = (await fixture.git("rev-parse", "HEAD")).text().trim();
		await fixture.git("replace", changed, fixture.composed);
		try {
			await fixture.git("reset", "--quiet", "--hard", changed);
			const run = await verify();
			expect(run.stderr).toContain("tool.sh: changed, and is not a package CHANGELOG.md");
			expect(run.exitCode).toBe(1);
		} finally {
			await fixture.git("replace", "-d", changed);
		}
	});
});

describe("--verify-compose passes the fixer's own output whatever the repository's git config", () => {
	const fixture = composedFixture();
	const verify = () => runVerifyAsIs(fixture.repoRoot, ...(fixture.verify as [string, ...string[]]));
	// Each a repository setting a porcelain git command reads that changes what it shows or whether it runs.
	const cases: [key: string, value: string][] = [
		// GPT's round-9 case: an order file relative to the top.
		["diff.orderFile", "tool.sh"],
		["diff.renames", "copies"],
		["diff.algorithm", "patience"],
		["diff.indentHeuristic", "false"],
		["diff.interHunkContext", "10"],
		["diff.noprefix", "true"],
		["diff.mnemonicPrefix", "true"],
		["diff.relative", "true"],
		["diff.external", "false"],
		["color.ui", "always"],
		["core.bigFileThreshold", "1k"],
		["status.showUntrackedFiles", "no"],
		["core.ignoreCase", "true"],
		// Gemini's round-10 case: porcelain `git tag -l` printed several tags a line, so the backfill lost tags.
		["column.ui", "always"],
		["column.tag", "always"],
	];
	for (const [key, value] of cases) {
		it(`with ${key}=${value}`, async () => {
			await fixture.git("config", key, value);
			try {
				const run = await verify();
				expect(run.stderr).toBe("");
				expect(run.exitCode).toBe(0);
			} finally {
				await fixture.git("config", "--unset", key);
			}
		});
	}

	it("with a textconv driver the repository's own attributes name for the changelogs", async () => {
		const attributes = path.join(fixture.repoRoot, ".git", "info", "attributes");
		await Bun.write(attributes, "CHANGELOG.md diff=hide\n");
		await fixture.git("config", "diff.hide.textconv", "grep -v Dup");
		try {
			const run = await verify();
			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
		} finally {
			await fixture.git("config", "--remove-section", "diff.hide");
			await fs.rm(attributes, { force: true });
		}
	});
});

describe("the backfill and --recover read every tag whatever the repository's column config", () => {
	/** The changelog `args` write in a fresh `make()` repository, with `config` set there first. */
	const written = async (make: () => Promise<string>, args: string[], config?: [key: string, value: string]) => {
		const repoRoot = await make();
		try {
			if (config) await fixtureGit(repoRoot)("config", ...config);
			const run = await runRelease(repoRoot, ...args);
			expect({ stderr: run.stderr, exitCode: run.exitCode }).toEqual({ stderr: "", exitCode: 0 });
			return await Bun.file(path.join(repoRoot, FOO)).text();
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	};
	/** v1.0.0 and v1.0.1 release `- Old.` and `- Dropped.`; a later commit moved `- Dropped.` back into [Unreleased]. */
	const recoverRepo = async () => {
		const released = fooChangelog().replace("- Old.", "- Old.\n- Dropped.");
		const repoRoot = await changelogRepo(FOO, released);
		const git = fixtureGit(repoRoot);
		await git("tag", "v1.0.1");
		await Bun.write(path.join(repoRoot, FOO), fooChangelog(["Fixed", ["- Dropped."]]));
		await git("commit", "-qam", "a member moved a released bullet back");
		return repoRoot;
	};

	for (const config of [
		["column.ui", "always"],
		["column.tag", "always"],
	] as [string, string][]) {
		it(`the backfill places each bullet by every sami tag with ${config.join("=")}`, async () => {
			const plain = await written(backfillRepo, ["--backfill-sami-sections"]);
			expect(plain).toContain("## [1.0.0-sami.20260102-010000]");
			expect(await written(backfillRepo, ["--backfill-sami-sections"], config)).toBe(plain);
		});

		it(`--recover reads every release tag with ${config.join("=")}`, async () => {
			const plain = await written(recoverRepo, ["--recover"]);
			expect(await written(recoverRepo, ["--recover"], config)).toBe(plain);
		});
	}
});

describe("the plain fixer writes the same changelog whatever the repository's diff config", () => {
	// v1.0.0's [1.0.0] lost `- Old A.` and gained `- Late.` two bullets lower: two hunks, so `- Late.` is no edit of
	// `- Old A.`, and the plain run promotes it. A file over 1 KiB, so that core.bigFileThreshold=1k could take it
	// as binary.
	const released = fooChangelog().replace(
		"- Old.",
		["- Old A.", "- Keep 1.", `- Keep 2. ${"x".repeat(2000)}`, "- Old B."].join("\n"),
	);
	const tree = released.replace("- Old A.\n", "").replace("- Old B.", "- Late.\n- Old B.");
	/** The changelog the plain run writes from `tree` over v1.0.0's `released`, with `config` set and `attributes` in .git/info. */
	const written = async (config?: [key: string, value: string], attributes?: string) => {
		const repoRoot = await changelogRepo(FOO, released);
		const git = fixtureGit(repoRoot);
		try {
			await Bun.write(path.join(repoRoot, FOO), tree);
			await git("commit", "-qam", "later members");
			if (config) await git("config", ...config);
			if (attributes) await Bun.write(path.join(repoRoot, ".git", "info", "attributes"), attributes);
			const run = await runRelease(repoRoot);
			expect({ stderr: run.stderr, exitCode: run.exitCode }).toEqual({ stderr: "", exitCode: 0 });
			return await Bun.file(path.join(repoRoot, FOO)).text();
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	};
	const cases: [config: [key: string, value: string], attributes?: string][] = [
		[["diff.interHunkContext", "10"]],
		[["core.bigFileThreshold", "1k"]],
		[["diff.orderFile", "no-such-file"]],
		[["diff.algorithm", "patience"]],
		[["diff.indentHeuristic", "false"]],
		// A textconv driver the repository's own attributes name for the changelogs.
		[["diff.hide.textconv", "grep -v Late"], "CHANGELOG.md diff=hide\n"],
	];

	it("promotes the new bullet with no config (the control)", async () => {
		expect(await written()).toContain("## [Unreleased]\n\n### Fixed\n\n- Late.\n");
	});

	for (const [config, attributes] of cases) {
		it(`with ${config.join("=")}${attributes ? ` and the attribute ${attributes.trim()}` : ""}`, async () => {
			expect(await written(config, attributes)).toBe(await written());
		});
	}
});

describe("a missing option value", () => {
	it("exits 2 with the usage, also when the next argument is one of the fixer's options", async () => {
		const repoRoot = await changelogRepo(FOO, fooChangelog(["Fixed", ["- A."]]));
		try {
			for (const args of [
				["--verify-compose", "HEAD", "--plain", "--commit", "--layout-only"],
				["--verify-compose", "HEAD", "--plain", "--commit", "--bogus"],
				["--verify-compose", "HEAD", "--plain", "--commit"],
				["--verify-compose", "--plain"],
				["--backfill-sami-sections", "--tags-remote", "--dry-run"],
				["--release", "--released-at", "HEAD"],
				["--since", "--check"],
				["--release", "v1.0.0", "--released-at", "HEAD", "--renamed", FOO, "--dry-run"],
				["--release", "v1.0.0", "--released-at", "HEAD", "--edit", FOO, "Fixed", "- A.", "Fixed", "--dry-run"],
			]) {
				const run = await runRelease(repoRoot, ...args);
				expect({ args, exitCode: run.exitCode }).toEqual({ args, exitCode: 2 });
				expect(run.stderr).toContain("requires");
				expect(run.stderr).toContain("Usage: bun scripts/fix-changelogs.ts");
			}
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("--verify-compose replays only the release owner's documented steps", () => {
	it("refuses --released-on with exit 2, naming why", async () => {
		const repoRoot = await changelogRepo(FOO, fooChangelog(["Fixed", ["- A."]]));
		try {
			const run = await runRelease(
				repoRoot,
				"--verify-compose",
				"HEAD",
				"--release",
				"v1.0.0",
				"--released-at",
				"HEAD",
				"--released-on",
				"2000-01-01",
			);
			expect(run.stderr).toContain("--released-on is outside the release owner's documented compose");
			expect(run.stderr).toContain("Usage: bun scripts/fix-changelogs.ts");
			expect(run.exitCode).toBe(2);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});

describe("the step prints each paragraph it leaves in [Unreleased]", () => {
	it("--release names a paragraph whose bullets all moved, and one beside a bullet that stayed", async () => {
		const breaking = ["- Dropped the v1 API.", "", "Migrate with the v2 guide."];
		const fixed = ["- A.", "", "Between."];
		const { repoRoot, released } = await releaseRepo(
			{
				foo: fooChangelog(["Breaking Changes", breaking], ["Fixed", ["- Newer.", ...fixed]]),
				bar: barChangelog("- C."),
			},
			{ foo: fooChangelog(["Breaking Changes", breaking], ["Fixed", fixed]), bar: barChangelog("- C.") },
		);
		try {
			const run = await runRelease(repoRoot, "--release", RELEASE_VERSION, "--released-at", released);
			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
			expect(run.stdout).toContain(
				`    left in [Unreleased], no bullet's text, under ### Breaking Changes, which holds no bullet now: "Migrate with the v2 guide."`,
			);
			expect(run.stdout).toContain(`    left in [Unreleased], no bullet's text, under ### Fixed: "Between."`);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});

	it("the backfill names the paragraph it leaves after the bullet it placed", async () => {
		const carried = ["### Fixed", "", "- A.", "", "Note after A."];
		const repoRoot = await taggedChangelogRepo(FOO, [
			[samiChangelog(), "v1.0.0", "v1.0.0-sami.20260101-000000"],
			[samiChangelog(...carried), "v1.0.0-sami.20260102-010000"],
			[samiChangelog("### Added", "", "- Newer.", "", ...carried)],
		]);
		try {
			const run = await runRelease(repoRoot, "--backfill-sami-sections");
			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
			expect(run.stdout).toContain(
				`    left in [Unreleased], no bullet's text, under ### Fixed, which holds no bullet now: "Note after A."`,
			);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	});
});
