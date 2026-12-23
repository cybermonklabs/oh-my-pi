import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { createGitFileDiffTool } from "../src/commit/agentic/tools/git-file-diff";
import { createGitHunkTool } from "../src/commit/agentic/tools/git-hunk";
import { createGitOverviewTool } from "../src/commit/agentic/tools/git-overview";

/** Repository with a staged edit of sub/app.ts; runs `run` with the process directory in sub/. */
async function inStagedSubdirectory(run: (sub: string, repo: string) => Promise<void>): Promise<void> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-commit-diff-tools-"));
	const previousCwd = process.cwd();
	try {
		await $`git init --initial-branch=main`.cwd(repo).quiet();
		await $`git config user.name "Test User"`.cwd(repo).quiet();
		await $`git config user.email "test@example.com"`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "sub/app.ts"), "export const v = 1;\n");
		await $`git add -A && git commit -m base`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "sub/app.ts"), "export const v = 2;\n");
		await $`git add sub/app.ts`.cwd(repo).quiet();
		const sub = path.join(repo, "sub");
		process.chdir(sub);
		await run(sub, repo);
	} finally {
		process.chdir(previousCwd);
		await fs.rm(repo, { recursive: true, force: true });
	}
}

describe("commit agent diff tools from a subdirectory", () => {
	it("git_file_diff returns the staged diff of a repository-relative path", async () => {
		await inStagedSubdirectory(async sub => {
			const tool = createGitFileDiffTool(sub, {});
			const result = await tool.execute("diff", { files: ["sub/app.ts"] }, undefined, {} as never);
			expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("+export const v = 2;") }]);
		});
	});

	it("git_hunk returns the staged hunk of a repository-relative path", async () => {
		await inStagedSubdirectory(async sub => {
			const tool = createGitHunkTool(sub);
			const result = await tool.execute("hunk", { file: "sub/app.ts" }, undefined, {} as never);
			expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("+export const v = 2;") }]);
		});
	});

	it("git_overview lists the staged files outside the subdirectory", async () => {
		await inStagedSubdirectory(async (sub, repo) => {
			await Bun.write(path.join(repo, "root.ts"), "export const r = 1;\n");
			await $`git add root.ts`.cwd(repo).quiet();
			const tool = createGitOverviewTool(sub, {});
			const result = await tool.execute("overview", {}, undefined, {} as never);
			expect(result.details).toMatchObject({
				files: ["root.ts", "sub/app.ts"],
				numstat: [expect.objectContaining({ path: "root.ts" }), expect.objectContaining({ path: "sub/app.ts" })],
			});
		});
	});
});

/**
 * Repository whose root files `_x.ts` and `!x.ts` start with pathspec magic
 * characters, both staged with an edit; runs `run` with the process directory
 * in `processDir(repo)`.
 */
async function inRepositoryWithMagicNames(
	processDir: (repo: string) => string,
	run: (dir: string) => Promise<void>,
): Promise<void> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-commit-magic-names-"));
	const previousCwd = process.cwd();
	try {
		await $`git init --initial-branch=main`.cwd(repo).quiet();
		await $`git config user.name "Test User"`.cwd(repo).quiet();
		await $`git config user.email "test@example.com"`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "_x.ts"), "export const u = 1;\n");
		await Bun.write(path.join(repo, "!x.ts"), "export const b = 1;\n");
		await Bun.write(path.join(repo, "sub/app.ts"), "export const v = 1;\n");
		await $`git add -A && git commit -m base`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "_x.ts"), "export const u = 2;\n");
		await Bun.write(path.join(repo, "!x.ts"), "export const b = 2;\n");
		await $`git add -A`.cwd(repo).quiet();
		const dir = processDir(repo);
		process.chdir(dir);
		await run(dir);
	} finally {
		process.chdir(previousCwd);
		await fs.rm(repo, { recursive: true, force: true });
	}
}

describe("commit agent diff tools with file names that start with a pathspec magic character", () => {
	for (const [where, processDir] of [
		["the repository root", (repo: string) => repo],
		["a subdirectory", (repo: string) => path.join(repo, "sub")],
	] as const) {
		for (const file of ["_x.ts", "!x.ts"]) {
			it(`git_file_diff returns only ${file}'s staged diff from ${where}`, async () => {
				await inRepositoryWithMagicNames(processDir, async dir => {
					const tool = createGitFileDiffTool(dir, {});
					const headers = await tool.execute("diff", { files: [file] }, undefined, {} as never).then(
						result =>
							result.content.flatMap(block =>
								block.type === "text" ? (block.text.match(/^diff --git .*$/gm) ?? []) : [],
							),
						(error: unknown) => error,
					);
					expect(headers).toEqual([`diff --git a/${file} b/${file}`]);
				});
			});
		}
	}

	it("git_overview lists them from a subdirectory", async () => {
		await inRepositoryWithMagicNames(
			repo => path.join(repo, "sub"),
			async dir => {
				const result = await createGitOverviewTool(dir, {}).execute("overview", {}, undefined, {} as never);
				expect(result.details).toMatchObject({ files: ["!x.ts", "_x.ts"] });
			},
		);
	});
});
