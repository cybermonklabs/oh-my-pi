import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { GitModel } from "../src/cli/git-tui/state";

describe("GitModel.loadChangeStats", () => {
	test("from a subdirectory counts the staged lines of a file outside it", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-git-tui-change-stats-"));
		const previousCwd = process.cwd();
		try {
			await $`git init --initial-branch=main`.cwd(repo).quiet();
			await $`git config user.name "Test User"`.cwd(repo).quiet();
			await $`git config user.email "test@example.com"`.cwd(repo).quiet();
			await Bun.write(path.join(repo, "root.ts"), "export const r = 1;\n");
			await Bun.write(path.join(repo, "sub/app.ts"), "export const v = 1;\n");
			await $`git add -A && git commit -m base`.cwd(repo).quiet();
			await Bun.write(path.join(repo, "root.ts"), "export const r = 2;\nexport const s = 2;\n");
			await $`git add root.ts`.cwd(repo).quiet();
			process.chdir(path.join(repo, "sub"));
			const model = new GitModel(repo);
			await model.refresh();

			await model.loadChangeStats();

			expect(model.staged).toEqual([expect.objectContaining({ path: "root.ts", additions: 2, deletions: 1 })]);
		} finally {
			process.chdir(previousCwd);
			await fs.rm(repo, { recursive: true, force: true });
		}
	});
});
