/**
 * The commit agent's changelog writer (src/commit/changelog) after the release formatter
 * (scripts/fix-changelogs.ts) wrote the file. Write mode keeps a changelog's CRLF line breaks, so the
 * writer reads the [Unreleased] section with the formatter's line rule, keeps each bullet already
 * there, and writes and stages the file with its own line break.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { runChangelogFixer } from "../../../../scripts/fix-changelogs";
import { applyChangelogProposals } from "../../src/commit/changelog";
import { parseUnreleasedSection } from "../../src/commit/changelog/parse";

const changelogPath = "packages/ai/CHANGELOG.md";
const intro = "# Changelog\n\n## [Unreleased]\n\n";
const release = "## [2.0.0] - 2025-01-01\n\n### Fixed\n\n- existing\n";

/** Whether each line break of `text` is `lineBreak`. */
function onlyLineBreak(text: string, lineBreak: "\n" | "\r\n"): boolean {
	return lineBreak === "\r\n" ? !/\r(?!\n)|(?<!\r)\n/.test(text) : !text.includes("\r");
}

for (const [name, lineBreak] of [
	["LF (the control)", "\n"],
	["CRLF", "\r\n"],
] as const) {
	test(`the commit agent keeps the [Unreleased] bullets the formatter wrote: ${name}`, async () => {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "changelog-commit-proposals-"));
		const file = path.join(repoRoot, changelogPath);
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
			await git("init", "-b", "main");
			await Bun.write(file, `${intro}${release}`);
			await git("add", "-A");
			await git("commit", "-m", "release 2.0.0");
			await git("tag", "v2.0.0");
			// An empty heading makes the formatter write the file.
			const prepared = `${intro}### Changed\n\n### Added\n\n- New façade.\n\n${release}`;
			await Bun.write(file, prepared.replaceAll("\n", lineBreak));

			const fixed = await runChangelogFixer({ repoRoot });
			const before = await Bun.file(file).text();
			// The instrument: the formatter wrote the file, kept the bullet and the line breaks.
			expect([fixed.unreadChangelogs, fixed.changedFiles.length]).toEqual([[], 1]);
			expect([
				before.includes("### Changed"),
				before.includes("- New façade."),
				onlyLineBreak(before, lineBreak),
			]).toEqual([false, true, true]);

			const parsed = parseUnreleasedSection(before);
			const updated = await applyChangelogProposals({
				cwd: repoRoot,
				proposals: [{ path: file, entries: { Fixed: ["Second thing"] } }],
				dryRun: false,
			});

			const after = await Bun.file(file).text();
			const staged = (await git("show", `:${changelogPath}`)).text();
			expect(updated).toEqual([file]);
			expect(after).toBe(staged);
			expect([
				parsed.entries.Added,
				after.includes("- New façade."),
				after.includes("- Second thing"),
				after.includes("- existing"),
				onlyLineBreak(after, lineBreak),
			]).toEqual([["New façade."], true, true, true, true]);
		} finally {
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	}, 60_000);
}
