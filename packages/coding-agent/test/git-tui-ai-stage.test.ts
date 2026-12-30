<<<<<<< HEAD
import { describe, expect, test } from "bun:test";
import { needQuestions } from "../src/cli/git-tui/ai-stage";

describe("needQuestions", () => {
	test("asks about rejected units that share a name with accepted ones", () => {
		const changes = ["+redirect(next_url)", "+let next_url = home();", "-fn old() {}", undefined];
		expect(needQuestions(changes, [true, false, false, false])).toEqual([{ index: 1, context: [0] }]);
	});

	test("a name every unit holds links nothing", () => {
		expect(needQuestions(["use alpha_mod;", "use beta_mod;"], [true, false])).toEqual([]);
	});

	test("nothing is asked once the verification rejected every unit", () => {
		expect(needQuestions(["+redirect(next_url)", "+let next_url = home();"], [false, false])).toEqual([]);
||||||| 571236a1085b
=======
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { aiStage } from "../src/cli/git-tui/ai-stage";
import * as standalone from "../src/judgment/standalone";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("aiStage", () => {
	test("stages a tracked change under the subdirectory the process runs in", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-git-tui-ai-stage-"));
		const previousCwd = process.cwd();
		try {
			await $`git init --initial-branch=main`.cwd(repo).quiet();
			await $`git config user.name "Test User"`.cwd(repo).quiet();
			await $`git config user.email "test@example.com"`.cwd(repo).quiet();
			await Bun.write(path.join(repo, "sub/app.ts"), "export const v = 1;\n");
			await $`git add -A && git commit -m base`.cwd(repo).quiet();
			await Bun.write(path.join(repo, "sub/app.ts"), "export const v = 2;\n");
			// Every unit belongs to the instruction, and the verification pick rejects `none`.
			vi.spyOn(standalone, "openStandaloneJudge").mockResolvedValue({
				judge: {
					judge: async () => ({
						answers: { belongs: { probabilities: { "2": 1 } }, pick: { probabilities: { none: 0 } } },
					}),
				},
				close: () => {},
			} as unknown as standalone.StandaloneJudge);
			process.chdir(path.join(repo, "sub"));

			const outcome = await aiStage({
				cwd: repo,
				instruction: "bump v",
				files: [{ path: "sub/app.ts", kind: "modified" }],
			});

			expect((await $`git diff --cached --name-only`.cwd(repo).text()).trim()).toBe("sub/app.ts");
			expect(outcome.stagedHunks).toBe(1);
		} finally {
			process.chdir(previousCwd);
			await fs.rm(repo, { recursive: true, force: true });
		}
>>>>>>> 899836acd5f0
	});
});
