import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as journalModule from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { applyEligibleNestedPatches, mergeIsolatedChanges } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import * as worktreeModule from "@oh-my-pi/pi-coding-agent/task/worktree";
import { logger, removeWithRetries } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

const tempDirs: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(tempDirs.splice(0).map(dir => removeWithRetries(dir)));
});

/** A repo with `filename` committed as `content`; `patch(edited, name)` writes the diff of an edit and reverts it. */
async function repoWith(filename: string, content: string) {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-merge-"));
	tempDirs.push(repo);
	const file = path.join(repo, filename);
	await Bun.write(file, content);
	await $`git init -q -b main && git config core.autocrlf false && git add -- ${filename} && git -c user.email=t@t -c user.name=t commit -qm base`
		.cwd(repo)
		.quiet();
	const patch = async (edited: string, index: number): Promise<SingleResult> => {
		await Bun.write(file, edited);
		const patchPath = path.join(repo, `.git/p${index}.patch`);
		await Bun.write(patchPath, await $`git diff --no-ext-diff --no-textconv`.cwd(repo).quiet().text());
		await $`git checkout -q -- ${filename}`.cwd(repo).quiet();
		return {
			index,
			id: `t${index}`,
			agent: "task",
			agentSource: "bundled",
			task: "edit one line",
			exitCode: 0,
			output: "",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 1,
			requests: 1,
			patchPath,
		};
	};
	return { repo, file, patch };
}

describe("mergeIsolatedChanges patch mode", () => {
	// #18483: concurrent merge-backs touching one file each rewrote it from the same preimage, so the
	// last writer dropped the others' hunks while every caller still reported "Applied patches: yes".
	it("lands every same-file patch when parallel tasks merge back concurrently", async () => {
		const workers = 16;
		const lines = Array.from({ length: workers * 10 }, (_, i) => `line ${i}`);
		const { repo, file, patch } = await repoWith("shared.txt", `${lines.join("\n")}\n`);
		const results: SingleResult[] = [];
		for (let i = 0; i < workers; i++)
			results.push(await patch(`${lines.with(i * 10 + 5, `edited by worker ${i}`).join("\n")}\n`, i));

		const outcomes = await Promise.all(
			results.map(result => mergeIsolatedChanges({ result, repoRoot: repo, mergeMode: "patch" })),
		);

		const landed = (await Bun.file(file).text()).split("\n").filter(line => line.startsWith("edited by worker"));
		expect(landed).toHaveLength(workers);
		expect(outcomes.every(o => o.changesApplied && o.hadAnyChanges)).toBe(true);
	});

	it.skipIf(process.platform === "win32")("records task edits for quoted diff paths", async () => {
		const { repo, file, patch } = await repoWith('has"quote.txt', "before\n");
		const changes: Array<{ path: string; before: string | null; after: string | null }> = [];
		const outcome = await mergeIsolatedChanges({
			result: await patch("after\n", 1),
			repoRoot: repo,
			mergeMode: "patch",
			recordFileChange: ({ path, before, after }) => changes.push({ path, before, after }),
		});

		expect(outcome.changesApplied).toBe(true);
		expect(outcome.hadAnyChanges).toBe(true);
		expect(changes).toEqual([{ path: file, before: "before\n", after: "after\n" }]);
	});

	it("keeps the applied patch as the outcome when the file-change record throws", async () => {
		const { repo, file, patch } = await repoWith("a.txt", "before\n");
		const warn = vi.spyOn(logger, "warn");
		const record = vi.fn(() => {
			throw new Error("journal down");
		});
		const outcome = await mergeIsolatedChanges({
			result: await patch("after\n", 1),
			repoRoot: repo,
			mergeMode: "patch",
			recordFileChange: record,
		});

		expect(record).toHaveBeenCalledTimes(1);
		expect(outcome).toMatchObject({ changesApplied: true, hadAnyChanges: true });
		expect(outcome.summary).toBe("\n\nApplied patches: yes");
		expect(await Bun.file(file).text()).toBe("after\n");
		expect(warn).toHaveBeenCalledWith("Isolated run's file-change record failed", {
			step: "record",
			path: file,
			error: "Error: journal down",
		});
	});

	it("applies the patch without its record when the file snapshot before the apply fails", async () => {
		const { repo, file, patch } = await repoWith("a.txt", "before\n");
		const result = await patch("after\n", 1);
		const warn = vi.spyOn(logger, "warn");
		const snapshot = vi.spyOn(journalModule, "readSnapshot").mockRejectedValueOnce(new Error("snapshot read failed"));
		const record = vi.fn();
		const outcome = await mergeIsolatedChanges({
			result,
			repoRoot: repo,
			mergeMode: "patch",
			recordFileChange: record,
		});

		expect(snapshot).toHaveBeenCalledTimes(2);
		expect(outcome).toMatchObject({ changesApplied: true, hadAnyChanges: true });
		expect(await Bun.file(file).text()).toBe("after\n");
		expect(record).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith("Isolated run's file-change record failed", {
			step: "snapshot",
			path: file,
			error: "Error: snapshot read failed",
		});
	});
});

describe("applyEligibleNestedPatches", () => {
	const nestedRel = "sub";
	const PATCH = "diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-v1\n+v2\n";

	/** A parent directory; with `withNested`, it holds a git repo at `sub` with `file.txt` committed as `v1`. */
	async function parentDir(withNested: boolean): Promise<string> {
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-nested-"));
		tempDirs.push(parent);
		if (withNested) {
			const nested = path.join(parent, nestedRel);
			await Bun.write(path.join(nested, "file.txt"), "v1\n");
			await $`git init -q -b main && git config core.autocrlf false && git add -- file.txt`.cwd(nested).quiet();
			// The nested apply commits with the repository's own identity.
			await $`git config user.email t@t && git config user.name t`.cwd(nested).quiet();
			await $`git -c user.email=t@t -c user.name=t commit -qm base`.cwd(nested).quiet();
		}
		return parent;
	}

	function nestedResult(parent: string): SingleResult {
		return {
			index: 0,
			id: "nested-task",
			agent: "task",
			agentSource: "bundled",
			task: "edit a nested repo",
			exitCode: 0,
			output: "",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 1,
			requests: 1,
			nestedPatches: [{ relativePath: nestedRel, patch: PATCH }],
			nestedPatchPaths: [path.join(parent, "kept", "sub.patch")],
		};
	}

	const applyTo = (parent: string) =>
		applyEligibleNestedPatches({
			result: nestedResult(parent),
			repoRoot: parent,
			mergeMode: "patch",
			changesApplied: true,
			mergedBranchForNestedPatches: false,
		});

	it("applies and commits the nested patch when its target is a git repository", async () => {
		const parent = await parentDir(true);

		expect(await applyTo(parent)).toEqual({ summary: "", failed: false });
		expect(await Bun.file(path.join(parent, nestedRel, "file.txt")).text()).toBe("v2\n");
	});

	it("reports a nested target that is not a git repository as a failed apply naming the kept patch", async () => {
		const parent = await parentDir(false);

		const { summary, failed } = await applyTo(parent);

		expect(failed).toBe(true);
		expect(summary).toContain("<system-notification>Some nested repository patches failed to apply: ");
		expect(summary).toContain(`Nested repo \`${nestedRel}\` is not a git repository`);
		expect(summary).toContain(path.join(parent, "kept", "sub.patch"));
	});

	it("reports a nested apply failure whose thrown value cannot be printed, naming the kept patch", async () => {
		const parent = await parentDir(true);
		const apply = vi.spyOn(worktreeModule, "applyNestedPatches").mockRejectedValueOnce(Object.create(null));

		const { summary, failed } = await applyTo(parent);

		expect(failed).toBe(true);
		expect(summary).toContain("failed to apply: [unprintable thrown value]");
		expect(summary).toContain(path.join(parent, "kept", "sub.patch"));
		expect(apply).toHaveBeenCalledTimes(1);
	});

	it("reports a stash-restore warning after the nested commit landed as applied, with the warning", async () => {
		const parent = await parentDir(true);
		const warning = "Pre-existing dirty state in nested repo `sub` could not be auto-restored.";
		vi.spyOn(worktreeModule, "applyNestedPatches").mockResolvedValueOnce([warning]);

		expect(await applyTo(parent)).toEqual({
			summary: `\n\n<system-notification>${warning}</system-notification>`,
			failed: false,
		});
	});
});
