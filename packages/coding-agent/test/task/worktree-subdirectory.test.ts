import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { captureBaseline, captureDeltaPatch, captureIsolationBaseline } from "../../src/task/worktree";

/** Repository with committed root.ts and sub/app.ts; restores the process directory after `run`. */
async function withRepository(run: (repo: string) => Promise<void>): Promise<void> {
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-worktree-subdir-"));
	const repo = path.join(scratch, "repo");
	const previousCwd = process.cwd();
	try {
		await fs.mkdir(repo);
		await $`git init -q --initial-branch=main`.cwd(repo).quiet();
		await $`git config user.name "Test User"`.cwd(repo).quiet();
		await $`git config user.email "test@example.com"`.cwd(repo).quiet();
		await $`git config commit.gpgsign false`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "root.ts"), "export const r = 1;\n");
		await Bun.write(path.join(repo, "sub/app.ts"), "export const v = 1;\n");
		await $`git add -A && git commit -q -m base`.cwd(repo).quiet();
		await run(repo);
	} finally {
		process.chdir(previousCwd);
		await fs.rm(scratch, { recursive: true, force: true });
	}
}

describe("task isolation from a subdirectory", () => {
	it("captures the parent's staged changes outside the subdirectory in the baseline", async () => {
		await withRepository(async repo => {
			await Bun.write(path.join(repo, "root.ts"), "export const r = 2;\n");
			await $`git add root.ts`.cwd(repo).quiet();
			process.chdir(path.join(repo, "sub"));

			const baseline = await captureBaseline(repo);

			expect(baseline.root.staged).toContain("+export const r = 2;");
		});
	});

	it("keeps the task's staged changes outside the subdirectory in the delta patch", async () => {
		await withRepository(async repo => {
			const iso = path.join(path.dirname(repo), "iso");
			await $`git clone -q ${repo} ${iso}`.quiet();
			await $`git config user.name "Test User"`.cwd(iso).quiet();
			await $`git config user.email "test@example.com"`.cwd(iso).quiet();
			const baseline = await captureIsolationBaseline(iso, repo);
			await Bun.write(path.join(iso, "root.ts"), "export const r = 2;\n");
			await $`git add root.ts`.cwd(iso).quiet();
			process.chdir(path.join(repo, "sub"));

			const delta = await captureDeltaPatch(iso, baseline);

			expect(delta.rootPatch).toContain("+export const r = 2;");
		});
	});
});
