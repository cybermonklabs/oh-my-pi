import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { $ } from "bun";
import type { CommitAgentState } from "../src/commit/agentic/state";
import { createSplitCommitTool } from "../src/commit/agentic/tools/split-commit";

const STAGED_DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,3 @@
 export function a() {
-	return 1;
+	return 2;
 }
diff --git a/src/b.ts b/src/b.ts
index 3333333..4444444 100644
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,3 +1,3 @@
 export function b() {
-	return 1;
+	return 2;
 }
`;

describe("split_commit hunk selector validation", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("rejects hunk index selectors that match no parsed hunk", async () => {
		vi.spyOn(vcs, "requireGit").mockReturnValue({
			diffText: async () => STAGED_DIFF,
		} as unknown as VcsGitRepo);
		const state: CommitAgentState = {
			overview: { files: ["src/a.ts", "src/b.ts"], stat: "", numstat: [], scopeCandidates: "", isWideScope: false },
		};
		const tool = createSplitCommitTool("/repo", state, []);

		const result = await tool.execute(
			"split-commit",
			{
				commits: [
					{
						changes: [{ path: "src/a.ts", kind: "indices", indices: [2] }],
						type: "fix",
						scope: null,
						summary: "Fixed invalid selector handling",
					},
					{
						changes: [{ path: "src/b.ts", kind: "all" }],
						type: "fix",
						scope: null,
						summary: "Fixed split commit coverage",
					},
				],
			},
			undefined,
			{} as never,
		);

		expect(result.details.valid).toBe(false);
		expect(result.details.errors).toContain("Commit 1: No hunks selected for src/a.ts");
		expect(state.splitProposal).toBeUndefined();
	});

	it("rejects line selectors that overlap no parsed hunk", async () => {
		vi.spyOn(vcs, "requireGit").mockReturnValue({
			diffText: async () => STAGED_DIFF,
		} as unknown as VcsGitRepo);
		const state: CommitAgentState = {
			overview: { files: ["src/a.ts", "src/b.ts"], stat: "", numstat: [], scopeCandidates: "", isWideScope: false },
		};
		const tool = createSplitCommitTool("/repo", state, []);

		const result = await tool.execute(
			"split-commit",
			{
				commits: [
					{
						changes: [{ path: "src/a.ts", kind: "lines", start: 50, end: 60 }],
						type: "fix",
						scope: null,
						summary: "Fixed invalid line selectors",
					},
					{
						changes: [{ path: "src/b.ts", kind: "all" }],
						type: "fix",
						scope: null,
						summary: "Fixed split commit coverage",
					},
				],
			},
			undefined,
			{} as never,
		);

		expect(result.details.valid).toBe(false);
		expect(result.details.errors).toContain("Commit 1: No hunks selected for src/a.ts");
		expect(state.splitProposal).toBeUndefined();
	});

	it("allows deferred changelog targets that are not in the staged diff yet", async () => {
		vi.spyOn(vcs, "requireGit").mockReturnValue({
			diffText: async () => STAGED_DIFF,
			info: () => ({ repoRoot: "/repo" }),
		} as unknown as VcsGitRepo);
		const state: CommitAgentState = {
			overview: { files: ["src/a.ts", "src/b.ts"], stat: "", numstat: [], scopeCandidates: "", isWideScope: false },
		};
		const tool = createSplitCommitTool("/repo", state, ["/repo/packages/coding-agent/CHANGELOG.md"]);

		const result = await tool.execute(
			"split-commit",
			{
				commits: [
					{
						changes: [
							{ path: "src/a.ts", kind: "all" },
							{ path: "src/b.ts", kind: "all" },
							{ path: "packages/coding-agent/CHANGELOG.md", kind: "all" },
						],
						type: "fix",
						scope: null,
						summary: "Fixed deferred changelog validation",
					},
				],
			},
			undefined,
			{} as never,
		);

		expect(result.details.valid).toBe(true);
		expect(result.details.errors).not.toContain("Commit 1: No diff found for packages/coding-agent/CHANGELOG.md");
		expect(state.splitProposal?.commits[0]?.changes.map(change => change.path)).toContain(
			"packages/coding-agent/CHANGELOG.md",
		);
	});
});

/**
 * Repository with a staged edit of sub/app.ts and a committed, unstaged
 * sub/CHANGELOG.md; runs `run` with the process directory in `processDir(repo)`.
 */
async function withStagedApp(
	processDir: (repo: string) => string,
	run: (repo: string, dir: string) => Promise<void>,
): Promise<void> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-split-changelog-"));
	const previousCwd = process.cwd();
	try {
		await $`git init --initial-branch=main`.cwd(repo).quiet();
		await $`git config user.name "Test User"`.cwd(repo).quiet();
		await $`git config user.email "test@example.com"`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "sub/CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n");
		await Bun.write(path.join(repo, "sub/app.ts"), "export const v = 1;\n");
		await $`git add -A && git commit -m base`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "sub/app.ts"), "export const v = 2;\n");
		await $`git add sub/app.ts`.cwd(repo).quiet();
		const dir = processDir(repo);
		process.chdir(dir);
		await run(repo, dir);
	} finally {
		process.chdir(previousCwd);
		await fs.rm(repo, { recursive: true, force: true });
	}
}

function planWith(changelogPath: string) {
	return {
		commits: [
			{
				changes: [
					{ path: "sub/app.ts", kind: "all" as const },
					{ path: changelogPath, kind: "all" as const },
				],
				type: "fix" as const,
				scope: null,
				summary: "Fixed deferred changelog validation",
			},
		],
	};
}

describe("split_commit with a changelog target that is not staged yet", () => {
	for (const [where, processDir] of [
		["the repository root", (repo: string) => repo],
		["a subdirectory", (repo: string) => path.join(repo, "sub")],
	] as const) {
		it(`accepts a plan listing sub/CHANGELOG.md from ${where}`, async () => {
			await withStagedApp(processDir, async (repo, dir) => {
				const tool = createSplitCommitTool(dir, {}, [path.join(repo, "sub", "CHANGELOG.md")]);

				const result = await tool.execute("split-commit", planWith("sub/CHANGELOG.md"), undefined, {} as never);

				expect(result.details.errors).toEqual([]);
			});
		});
	}

	it("refuses a plan entry with an absolute path outside the repository", async () => {
		await withStagedApp(
			repo => repo,
			async (repo, dir) => {
				const outside = path.join(path.dirname(repo), "elsewhere", "CHANGELOG.md");
				const tool = createSplitCommitTool(dir, {}, [path.join(repo, "sub", "CHANGELOG.md")]);

				const result = await tool.execute("split-commit", planWith(outside), undefined, {} as never);

				expect(result.details.errors).toContain(`File outside the repository: ${outside}`);
			},
		);
	});
});
