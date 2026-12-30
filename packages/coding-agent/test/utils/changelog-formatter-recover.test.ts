/**
 * The release formatter's `--recover` (scripts/fix-changelogs.ts) rebuilds a changelog's releases
 * from the release tags in HEAD's history only: a tag on another line of history (another branch,
 * an `evidence/*` tag) brings back no release. A changelog with an archive footer keeps the
 * releases behind that footer collapsed, and gets back only a release missing from the part it
 * keeps; a changelog that misses nothing does not change. No git setting changes which tags it
 * reads or the order it reads them in.
 * These rows run in the gate (the coding-agent suite); the formatter's own tests
 * (scripts/fix-changelogs.test.ts) do not.
 */

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { runChangelogFixer } from "../../../../scripts/fix-changelogs";

const changelogPath = "packages/coding-agent/CHANGELOG.md";
const footer =
	"Older entries are archived in [packages/coding-agent/CHANGELOG.md@0123456789ab](https://github.com/cybermonklabs/oh-my-pi/blob/0123456789abcdef0123456789abcdef01234567/packages/coding-agent/CHANGELOG.md).";

type Git = (...args: string[]) => Promise<{ text(): string }>;

/** A changelog holding `versions` as releases, newest first, each with one note; `archiveLink` is its footer. */
function changelog(versions: readonly string[], archiveLink?: string): string {
	const body = [
		"# Changelog",
		"",
		"## [Unreleased]",
		"",
		...versions.flatMap(version => [`## [${version}]`, "", "### Fixed", "", `- Fix in ${version}.`, ""]),
	].join("\n");
	return archiveLink === undefined ? body : `${body}\n${archiveLink}\n`;
}

/** A repository whose main branch holds `tagged` at release tag `tag`. */
async function withRepo(tag: string, tagged: string, run: (repoRoot: string, file: string, git: Git) => Promise<void>) {
	const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "changelog-recover-"));
	try {
		const git: Git = (...args: string[]) =>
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
		await Bun.write(file, tagged);
		await git("add", "-A");
		await git("commit", "-m", "release");
		await git("tag", tag);
		await run(repoRoot, file, git);
	} finally {
		await fs.rm(repoRoot, { recursive: true, force: true });
	}
}

describe("the release formatter's --recover", () => {
	test("a release only a tag on another line of history holds stays out", async () => {
		const released = changelog(["1.0.0"]);
		await withRepo("v1.0.0", released, async (repoRoot, file, git) => {
			await git("checkout", "-b", "side");
			await Bun.write(file, changelog(["9.9.9", "1.0.0"]));
			await git("commit", "-am", "a release on another line of history");
			await git("tag", "evidence/side");
			await git("checkout", "main");

			const result = await runChangelogFixer({ repoRoot, recover: true });

			expect(result.changedFiles).toEqual([]);
			expect(await Bun.file(file).text()).toBe(released);
		});
	});

	test("a footer keeps its collapsed releases collapsed and a release missing above them comes back", async () => {
		await withRepo("v1.0.0", changelog(["1.0.0", "0.9.0"]), async (repoRoot, file, git) => {
			await Bun.write(file, changelog(["1.1.0", "1.0.0", "0.9.0"]));
			await git("commit", "-am", "release 1.1.0");
			await git("tag", "v1.1.0");
			// 0.9.0 went behind the footer; 1.1.0 was lost by a bad edit.
			await Bun.write(file, changelog(["1.2.0", "1.0.0"], footer));
			await git("commit", "-am", "release 1.2.0");

			const result = await runChangelogFixer({ repoRoot, recover: true });

			expect(result.changedFiles.map(changed => changed.collapsedReleases)).toEqual([0]);
			expect(await Bun.file(file).text()).toBe(changelog(["1.2.0", "1.1.0", "1.0.0"], footer));
		});
	});

	test("a footer changelog that misses no release does not change", async () => {
		const current = changelog(["1.2.0", "1.1.0", "1.0.0"], footer);
		await withRepo("v1.0.0", changelog(["1.0.0", "0.9.0", "0.8.0"]), async (repoRoot, file, git) => {
			await Bun.write(file, changelog(["1.1.0", "1.0.0", "0.9.0", "0.8.0"]));
			await git("commit", "-am", "release 1.1.0");
			await git("tag", "v1.1.0");
			await Bun.write(file, current);
			await git("commit", "-am", "release 1.2.0");

			const result = await runChangelogFixer({ repoRoot, recover: true });

			expect(result.changedFiles).toEqual([]);
			expect(await Bun.file(file).text()).toBe(current);
		});
	});

	test("the repository's tag settings change no recovery", async () => {
		// [1.0.0] as a release candidate tagged it, then as released, then a released note copied into [Unreleased].
		const released = changelog(["1.0.0"]);
		const candidate = released.replace("- Fix in 1.0.0.", "- Fix in 1.0.0, as a candidate.");
		const current = released.replace("## [Unreleased]\n", "## [Unreleased]\n\n### Fixed\n\n- Fix in 1.0.0.\n");
		const recover = async (config: readonly (readonly [string, string])[]) => {
			const outcome = { changed: [] as unknown[], text: "", tags: "" };
			await withRepo("v1.0.0-rc", candidate, async (repoRoot, file, git) => {
				await Bun.write(file, released);
				await git("commit", "-am", "release 1.0.0");
				await git("tag", "v1.0.0");
				await Bun.write(file, current);
				await git("commit", "-am", "copy a released note into [Unreleased]");
				for (const [key, value] of config) await git("config", key, value);
				outcome.tags = (await git("tag", "--sort=v:refname")).text();
				outcome.changed = (await runChangelogFixer({ repoRoot, recover: true })).changedFiles;
				outcome.text = await Bun.file(file).text();
			});
			return outcome;
		};
		const plain = await recover([]);
		expect(plain.tags).toBe("v1.0.0\nv1.0.0-rc\n");
		expect(plain.text).toBe(released);

		for (const config of [[["versionsort.suffix", "-rc"]], [["column.ui", "always"]]] as const) {
			const configured = await recover(config);
			// The control: the setting changes the order or the form of git's own tag list.
			expect(configured.tags).not.toBe(plain.tags);
			expect({ changed: configured.changed, text: configured.text }).toEqual({
				changed: plain.changed,
				text: plain.text,
			});
		}
	});
});
