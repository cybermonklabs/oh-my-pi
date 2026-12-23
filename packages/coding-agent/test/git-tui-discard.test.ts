import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { GitModel } from "../src/cli/git-tui/state";

const NEW_FILES = ["build/out.txt", "lib/new.ts", "notes.txt", "sub/build/out.txt", "sub/gen.txt", "sub/scratch.txt"];
const DISCARDED = ["build/out.txt", "lib/new.ts", "sub/gen.txt"];

/**
 * In a repository where every file of NEW_FILES is untracked except lib/new.ts,
 * which is staged as added, discard DISCARDED through a GitModel of the
 * repository root with the process directory at `processDir(repo)`, and split
 * NEW_FILES into the ones deleted and the ones kept.
 */
async function discardFrom(processDir: (repo: string) => string): Promise<{ deleted: string[]; kept: string[] }> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-git-tui-discard-"));
	const previousCwd = process.cwd();
	try {
		await $`git init --initial-branch=main`.cwd(repo).quiet();
		await $`git config user.name "Test User"`.cwd(repo).quiet();
		await $`git config user.email "test@example.com"`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "seed.txt"), "seed\n");
		await $`git add seed.txt && git commit -m base`.cwd(repo).quiet();
		for (const file of NEW_FILES) await Bun.write(path.join(repo, file), `${file}\n`);
		await $`git add lib/new.ts`.cwd(repo).quiet();
		process.chdir(processDir(repo));
		const model = new GitModel(repo);
		await model.refresh();

		await model.discard([...model.unstaged, ...model.staged].filter(file => DISCARDED.includes(file.path)));

		const result = { deleted: [] as string[], kept: [] as string[] };
		for (const file of NEW_FILES) {
			((await Bun.file(path.join(repo, file)).exists()) ? result.kept : result.deleted).push(file);
		}
		return result;
	} finally {
		process.chdir(previousCwd);
		await fs.rm(repo, { recursive: true, force: true });
	}
}

describe("GitModel.discard", () => {
	const expected = {
		deleted: ["build/out.txt", "lib/new.ts", "sub/gen.txt"],
		kept: ["notes.txt", "sub/build/out.txt", "sub/scratch.txt"],
	};

	test("from the repository root deletes exactly the discarded new files", async () => {
		expect(await discardFrom(repo => repo)).toEqual(expected);
	});

	test("from a subdirectory deletes exactly the discarded new files", async () => {
		expect(await discardFrom(repo => path.join(repo, "sub"))).toEqual(expected);
	});

	test("from outside the repository deletes exactly the discarded new files", async () => {
		expect(await discardFrom(repo => path.dirname(repo))).toEqual(expected);
	});
});
