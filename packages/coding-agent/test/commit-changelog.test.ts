import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { $ } from "bun";
import { applyChangelogProposals, runChangelogFlow } from "../src/commit/changelog";
import * as generate from "../src/commit/changelog/generate";
import { detectChangelogBoundaries } from "../src/commit/changelog/detect";

const CHANGELOG = "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- Earlier fix\n";

afterEach(() => {
	vi.restoreAllMocks();
});

/**
 * Repository with a root and a sub/ changelog, a staged edit of sub/app.ts and
 * an unstaged edit of the root changelog; runs `run` with the process directory in sub/.
 */
async function inPackageSubdirectory(run: (repo: string, sub: string) => Promise<void>): Promise<void> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-commit-changelog-"));
	const previousCwd = process.cwd();
	try {
		await $`git init --initial-branch=main`.cwd(repo).quiet();
		await $`git config user.name "Test User"`.cwd(repo).quiet();
		await $`git config user.email "test@example.com"`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "CHANGELOG.md"), CHANGELOG);
		await Bun.write(path.join(repo, "sub/CHANGELOG.md"), CHANGELOG);
		await Bun.write(path.join(repo, "sub/app.ts"), "export const v = 1;\n");
		await $`git add -A && git commit -m base`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "sub/app.ts"), "export const v = 2;\n");
		await $`git add sub/app.ts`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "CHANGELOG.md"), `${CHANGELOG}- A line the user has not staged\n`);
		const sub = path.join(repo, "sub");
		process.chdir(sub);
		await run(repo, sub);
	} finally {
		process.chdir(previousCwd);
		await fs.rm(repo, { recursive: true, force: true });
	}
}

describe("changelog flow from a package subdirectory", () => {
	it("generates entries from the package's staged diff and stages the package changelog", async () => {
		await inPackageSubdirectory(async (repo, sub) => {
			const generateEntries = vi
				.spyOn(generate, "generateChangelogEntries")
				.mockResolvedValue({ entries: { Fixed: ["Fixed v"] } });

			const updated = await runChangelogFlow({
				cwd: sub,
				model: {} as Model<Api>,
				apiKey: "",
				stagedFiles: await vcs.requireGit(sub).changedFiles({ cached: true }),
				dryRun: false,
			});

			expect(updated).toEqual([path.join(sub, "CHANGELOG.md")]);
			const input = generateEntries.mock.calls[0]?.[0];
			expect(input?.diff).toContain("+export const v = 2;");
			expect(input?.stat).toContain("sub/app.ts");
			expect(await Bun.file(path.join(sub, "CHANGELOG.md")).text()).toContain("- Fixed v");
			expect((await $`git diff --cached --name-only`.cwd(repo).text()).trim()).toBe("sub/CHANGELOG.md\nsub/app.ts");
		});
	});

	it("stages the package changelog the commit agent proposed", async () => {
		await inPackageSubdirectory(async (repo, sub) => {
			const changelogPath = path.join(sub, "CHANGELOG.md");

			await applyChangelogProposals({
				cwd: sub,
				proposals: [{ path: changelogPath, entries: { Fixed: ["Fixed v"] } }],
				dryRun: false,
			});

			expect(await Bun.file(changelogPath).text()).toContain("- Fixed v");
			expect((await $`git diff --cached --name-only`.cwd(repo).text()).trim()).toBe("sub/CHANGELOG.md\nsub/app.ts");
		});
	});

	it("generates the root changelog as the project's and the subdirectory's as a package changelog", async () => {
		await inPackageSubdirectory(async (repo, sub) => {
			await Bun.write(path.join(repo, "app/x.ts"), "export const x = 1;\n");
			await $`git add app/x.ts`.cwd(repo).quiet();
			const generateEntries = vi.spyOn(generate, "generateChangelogEntries").mockResolvedValue({ entries: {} });

			await runChangelogFlow({
				cwd: sub,
				model: {} as Model<Api>,
				apiKey: "",
				stagedFiles: (await $`git diff --cached --name-only`.cwd(repo).text()).trim().split("\n"),
				dryRun: true,
			});

			expect(generateEntries.mock.calls.map(([input]) => [input.changelogPath, input.isPackageChangelog])).toEqual([
				[path.join(repo, "CHANGELOG.md"), false],
				[path.join(sub, "CHANGELOG.md"), true],
			]);
		});
	});
});

describe("changelog detection from a subdirectory", () => {
	it("maps each staged file to its nearest changelog up to the repository root", async () => {
		await inPackageSubdirectory(async (repo, sub) => {
			await Bun.write(path.join(repo, "app/x.ts"), "export const x = 1;\n");
			await $`git add app/x.ts`.cwd(repo).quiet();
			const stagedFiles = (await $`git diff --cached --name-only`.cwd(repo).text()).trim().split("\n");

			const boundaries = await detectChangelogBoundaries(sub, stagedFiles);

			expect(boundaries).toEqual([
				{ changelogPath: path.join(repo, "CHANGELOG.md"), files: ["app/x.ts"] },
				{ changelogPath: path.join(sub, "CHANGELOG.md"), files: ["sub/app.ts"] },
			]);
		});
	});
});
