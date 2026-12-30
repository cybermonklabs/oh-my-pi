/**
 * The release's changelog step (scripts/release.ts): the formatter's write mode, then
 * `updateChangelogsForRelease`, which renames a populated `[Unreleased]` to the new version and adds
 * a new, empty `[Unreleased]` heading above it. Write mode keeps a changelog's CRLF line breaks, so
 * the step adds that heading with the file's own line break. A changelog the formatter could not
 * read (one it names UNKNOWN), or one whose bytes are not UTF-8 text when the step reads it, the
 * step leaves as it is, byte for byte, with a warning.
 */
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { runChangelogFixer } from "../../../../scripts/fix-changelogs";
import { updateChangelogsForRelease } from "../../../../scripts/release";

const changelogPath = "packages/ai/CHANGELOG.md";
const released = "# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2025-03-01\n\n### Fixed\n\n- Shipped item.\n";
const prepared = released.replace("## [Unreleased]\n\n", "## [Unreleased]\n\n### Fixed\n\n- Unreleased item.\n\n");

/** Whether each line break of `text` is `lineBreak`. */
function onlyLineBreak(text: string, lineBreak: "\n" | "\r\n"): boolean {
	return lineBreak === "\r\n" ? !/\r(?!\n)|(?<!\r)\n/.test(text) : !text.includes("\r");
}

/** Git in `repoRoot`, with no user or system config. */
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

for (const [name, lineBreak] of [
	["LF (the control)", "\n"],
	["CRLF", "\r\n"],
] as const) {
	test(`the release step adds a new [Unreleased] heading above the release it cuts: ${name}`, async () => {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "changelog-release-step-"));
		const file = path.join(repoRoot, changelogPath);
		const cwd = process.cwd();
		const git = gitIn(repoRoot);
		try {
			await git("init", "-b", "main");
			await Bun.write(file, released);
			await git("add", "-A");
			await git("commit", "-m", "release 1.0.0");
			await git("tag", "v1.0.0");
			await Bun.write(file, prepared.replaceAll("\n", lineBreak));

			const fixed = await runChangelogFixer({ repoRoot });
			// The instrument: write mode read the file and kept its line breaks.
			expect(fixed.unreadChangelogs).toEqual([]);
			expect(onlyLineBreak(await Bun.file(file).text(), lineBreak)).toBe(true);
			process.chdir(repoRoot);
			await updateChangelogsForRelease("1.1.0", fixed.unreadChangelogs);

			const text = await Bun.file(file).text();
			expect(text.match(/^## \[[^\]]+\]/gm)).toEqual(["## [Unreleased]", "## [1.1.0]", "## [1.0.0]"]);
			const [, cut = "", older = ""] = text.split(/^## \[1\.[01]\.0\].*$/m);
			expect({ cut: cut.includes("- Unreleased item."), older: older.includes("- Shipped item.") }).toEqual({
				cut: true,
				older: true,
			});
			expect(onlyLineBreak(text, lineBreak)).toBe(true);
		} finally {
			process.chdir(cwd);
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	}, 60_000);
}

for (const [name, marker] of [
	["UTF-8 é (the control)", Buffer.from("é")],
	["a Latin-1 é byte (not UTF-8)", Buffer.from([0xe9])],
] as const) {
	test(`the release step leaves a changelog the formatter could not read as it is: ${name}`, async () => {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "changelog-release-step-"));
		const file = path.join(repoRoot, changelogPath);
		const cwd = process.cwd();
		const git = gitIn(repoRoot);
		const note = Buffer.concat([Buffer.from("- A caf"), marker, Buffer.from(" feature.")]);
		const shipped = "## [1.4.0] - 2026-01-01\n\n### Fixed\n\n- Shipped.\n";
		const before = Buffer.concat([
			Buffer.from("# Changelog\n\n## [Unreleased]\n\n### Added\n\n"),
			note,
			Buffer.from(`\n\n${shipped}`),
		]);
		const warned: string[] = [];
		try {
			await git("init", "-b", "main");
			await Bun.write(file, `# Changelog\n\n## [Unreleased]\n\n${shipped}`);
			await git("add", "-A");
			await git("commit", "-m", "release");
			await git("tag", "v1.5.0");
			await Bun.write(file, before);
			await git("commit", "-am", "a new feature");

			const fixed = await runChangelogFixer({ repoRoot });
			process.chdir(repoRoot);
			const spy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
				warned.push(args.map(String).join(" "));
			});
			try {
				await updateChangelogsForRelease("1.6.0", fixed.unreadChangelogs);
			} finally {
				spy.mockRestore();
			}

			const after = Buffer.from(await Bun.file(file).bytes());
			// The instrument: the formatter names the Latin-1 file UNKNOWN, and leaves it as it is.
			expect(fixed.unreadChangelogs.map(({ path }) => path)).toEqual(
				name.includes("control") ? [] : [changelogPath],
			);
			expect(after.includes(note)).toBe(true);
			if (name.includes("control")) {
				expect(after.toString("latin1")).toContain("## [1.6.0] - ");
				expect(warned).toEqual([]);
			} else {
				expect(after.equals(before)).toBe(true);
				expect(warned).toEqual([
					`  WARNING: skipping ${changelogPath}: the changelog fixer could not read it (${fixed.unreadChangelogs[0]?.reason}), so the release leaves it as it is; release its [Unreleased] notes by hand`,
				]);
			}
		} finally {
			process.chdir(cwd);
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	}, 60_000);
}

for (const [name, marker] of [
	["UTF-8 ñ (the control)", Buffer.from("ñ")],
	["a 0xff byte (not UTF-8)", Buffer.from([0xff])],
] as const) {
	test(`the release step leaves a changelog whose bytes are not UTF-8 text as it is, unnamed: ${name}`, async () => {
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "changelog-release-step-"));
		const file = path.join(repoRoot, changelogPath);
		const cwd = process.cwd();
		const git = gitIn(repoRoot);
		const before = Buffer.concat([
			Buffer.from("# Changelog\n\n## [Unreleased]\n\n### Added\n\n- New "),
			marker,
			Buffer.from(".\n\n## [2.0.0] - 2025-01-01\n\n### Fixed\n\n- Existing.\n"),
		]);
		const warned: string[] = [];
		try {
			await git("init", "-b", "main");
			await Bun.write(
				file,
				"# Changelog\n\n## [Unreleased]\n\n## [2.0.0] - 2025-01-01\n\n### Fixed\n\n- Current.\n",
			);
			await git("add", "-A");
			await git("commit", "-m", "release");
			await git("tag", "v2.0.0");
			await Bun.write(file, before);
			const fixed = await runChangelogFixer({ repoRoot });
			// The instrument: the formatter names the file UNKNOWN only when it is not UTF-8 text, and
			// leaves it as it is.
			expect(fixed.unreadChangelogs.length).toBe(name.includes("control") ? 0 : 1);
			if (!name.includes("control")) expect(Buffer.from(await Bun.file(file).bytes()).equals(before)).toBe(true);

			// The step without the formatter's list: what it reads now is all it has.
			process.chdir(repoRoot);
			const spy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
				warned.push(args.map(String).join(" "));
			});
			try {
				await updateChangelogsForRelease("2.1.0");
			} finally {
				spy.mockRestore();
			}

			const after = Buffer.from(await Bun.file(file).bytes());
			if (name.includes("control")) {
				expect([after.includes("## [2.1.0] - "), after.includes("- New ñ."), warned]).toEqual([true, true, []]);
			} else {
				expect([
					after.equals(before),
					after.includes(Buffer.from([0xef, 0xbf, 0xbd])),
					after.includes("## [2.1.0]"),
				]).toEqual([true, false, false]);
				expect(warned).toEqual([
					`  WARNING: skipping ${changelogPath}: its bytes are not UTF-8 text, so the release leaves it as it is; release its [Unreleased] notes by hand`,
				]);
			}
		} finally {
			process.chdir(cwd);
			await fs.rm(repoRoot, { recursive: true, force: true });
		}
	}, 60_000);
}
