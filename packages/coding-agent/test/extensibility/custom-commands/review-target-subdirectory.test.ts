import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { readUncommittedReviewTarget } from "../../../src/extensibility/custom-commands/bundled/review/target";

describe("uncommitted review target from a subdirectory", () => {
	it("includes the staged and unstaged changes outside the subdirectory", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-review-target-"));
		const previousCwd = process.cwd();
		try {
			await $`git init --initial-branch=main`.cwd(repo).quiet();
			await $`git config user.name "Test User"`.cwd(repo).quiet();
			await $`git config user.email "test@example.com"`.cwd(repo).quiet();
			await Bun.write(path.join(repo, "staged.ts"), "export const s = 1;\n");
			await Bun.write(path.join(repo, "unstaged.ts"), "export const u = 1;\n");
			await Bun.write(path.join(repo, "sub/app.ts"), "export const v = 1;\n");
			await $`git add -A && git commit -m base`.cwd(repo).quiet();
			await Bun.write(path.join(repo, "staged.ts"), "export const s = 2;\n");
			await $`git add staged.ts`.cwd(repo).quiet();
			await Bun.write(path.join(repo, "unstaged.ts"), "export const u = 2;\n");
			const sub = path.join(repo, "sub");
			process.chdir(sub);

			const target = await readUncommittedReviewTarget(sub);

			expect(target.rawDiff).toContain("+export const s = 2;");
			expect(target.rawDiff).toContain("+export const u = 2;");
		} finally {
			process.chdir(previousCwd);
			await fs.rm(repo, { recursive: true, force: true });
		}
	});
});
